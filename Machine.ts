import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { Out } from "./Agent.ts";
import { CAP, clip } from "./Clip.ts";
import { err_code, err_why } from "./Err.ts";
import { get, list as listed, text_of } from "./Json.ts";
import { FIT, MOVED, PIXELS } from "./View.ts";
import { command } from "./Service.ts";
import { Win, type WinJob } from "./Win.ts";
import { write_whole } from "./Write.ts";

export type Job = { name: string; input: Record<string, unknown>; cwd: string };

export type Spec = { name: string; info: string; schema: object };

// a skill on a device (#203): its SKILL.md, modified at; hint: its
// argument-hint; model: the agent may use it on its own (no
// disable-model-invocation); user: the user may start it (no
// user-invocable: false)
export type Skill = { name: string; description: string; file: string; at: number; hint?: string; model: boolean; user: boolean };

// on Windows, PowerShell (pwsh, else Windows PowerShell): its output in
// UTF-8, without progress bars, its stderr read with stdout (PowerShell's
// `2>&1` wraps a program's stderr lines as errors)
export const WIN = process.platform === "win32";
const SHELL = WIN ? Bun.which("pwsh") ?? "powershell.exe" : process.env.SHELL ?? "/bin/sh";
const PWSH  = "$ProgressPreference = 'SilentlyContinue'; $OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ";
const SYSTEMD_ENV = ["INVOCATION_ID", "JOURNAL_STREAM", "SYSTEMD_EXEC_PID", "NOTIFY_SOCKET", "MANAGERPID", "MEMORY_PRESSURE_WATCH", "MEMORY_PRESSURE_WRITE"];
const SCOPE_ARGS  = ["systemd-run", "--user", "--scope", "--quiet", "-p", "Delegate=yes", "-p", "CollectMode=inactive-or-failed", "--"];
let SCOPED: boolean | null = null;

export const SCRATCH = (process.env.KI_DIR ?? "~/.ki").replace(/[\\/]+$/, "") + "/scratch";

const UID = String(process.getuid?.() ?? "");
const PS  = process.platform === "darwin" ? ["ps", "-wwE", "-U", UID, "-o", "pid=,pgid=,command="] : ["ps", "-wwe", "-u", UID, "-o", "pid=,pgid=,args=", "e"];

export type Bg = { id: string; agent: string; command: string; since: number };

export const JOB = "[Job ";

// the shells that outlasted their call, by job id, and what the device does
// when one changes or ends (Device.ts): its report, under an id it keeps
// till the server has it, and the mark of the job's record
export const JOBS = { running: new Map<string, Bg>(), n: 0, changed: () => {}, ended: (_job: Bg, _text: string, _id: string, _mark: string) => {} };

// jobs ended with their agent: nothing is left to tell
const KILLED = new Set<string>();

// a call's shell on Unix (#228): it runs its command ($1 -c $2) only once
// the device says its record is kept; its output goes straight to its log
// file ($3) and, once that output closes, its exit code to its exit file
// ($4), so neither needs the device that started it
const WRAP = 'read -r go; [ "$go" = go ] || exit 1; exec < /dev/null; { "$1" -c "$2"; echo "$?" > "$4.part"; } 2>&1 | cat >> "$3"; mv -f "$4.part" "$4"';
const GO = "go\n";

// how often a log is read as it grows, an adopted job's end looked for,
// and, every LIST looks, its processes listed
const TAIL = 50;
const LOOK = 500;
const LIST = 60;

// a shell's processes, proven its own (#212): on Unix its process group,
// while its shell runs or a process in it still has the shell's mark in
// its environment; on Windows the job object it was in before its command
// ran (win: null if Windows gave none). pid: its group's (on Windows its
// relay's); proc: while this device runs it, null for one a restarted
// device took up again (#228)
type Group = { pid: number; proc: Bun.Subprocess | null; mark: string; win: WinJob | null; keep_log?: boolean; busy?: boolean };

// ours: a process of it runs; none: none does; unknown: what runs can't
// be told to be its own
type Held = "ours" | "none" | "unknown";

// every job by its id while it may still hold processes, its shell gone or
// not: stop_job stops it by that id; stopping: till its stop_job ends,
// whether that stopped it, which its report then says; stopped: once it did
type Tracked = { g: Group; job: Bg; kept: Kept; stopping?: Promise<boolean>; stopped?: true };

// a call's record on disk (#228), by its shell's mark, kept from before its
// command runs till nothing of it runs and its report, if any, reached the
// server: what a restarted device takes it up again by. win: Windows gave it
// a job object; job: once it moved to the background, named: its log renamed
// for that; report: once it ended, till the server has it; reported: the
// server had it while what the job started still ran
type Kept = { mark: string; agent: string; command: string; pid: number; began: number; win: boolean; deadline?: number; job?: Bg; named?: boolean; report?: { id: string; text: string }; reported?: true };

// every shell's group, by its agent, while it may hold processes
const SHELLS = new Map<Group, string>();
const TRACKED = new Map<string, Tracked>();
const FINISHED = new Map<string, string>();
const RECENT = 256;

// the records' folder, one for each server and device name (adopt), and
// the lock that keeps it this device's
const RECORDS = { dir: "", lock: null as net.Server | null };
const MARK = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const GONE = 3000;

export const STR = { type: "string" };
export const INT = { type: "integer" };

const TIMEOUT_MIN = 1;
const MAX_TIMER = 2 ** 31 - 1;

const WAIT = 60;

export const TOOLS: Spec[] = [
  spec("shell", "Run command via $SHELL -c (fresh shell; merged stdout+stderr; >" + CAP + " chars truncated to head+tail with log path). Waits `timeout` s (set higher for long builds/tests), else moves to background job (returns partial output, pid, log path; reports back as \"[Job id]\"). Detach (& with own log) only daemons that never exit.", { command: STR, timeout: { type: "integer", minimum: TIMEOUT_MIN, description: "Seconds to wait (default " + WAIT + ") before backgrounding." } }, ["command"]),
  spec("view_media", "Inspect an image (png, jpeg, gif first frame, webp), or a video, audio, or PDF file supported by your model.", { path: STR, max_side: { ...INT, description: "Max side in px (images only; default " + FIT + ")." } }, ["path"]),
  spec("upload", "Upload device files (images, video, audio, HTML, 3D models .glb/.stl, or other files) to the chat media store. Include the returned markdown line(s) in your reply: keep the leading `!` (`![...](/media/...)`) to embed images, video, audio, HTML, and 3D models inline (omitting `!` renders a plain download/external link).", { paths: { type: "array", items: STR, minItems: 1 } }, ["paths"]),
  spec("download", "Download a file from the chat media store (/media/... URL) to a device (defaults to the agent's scratch folder).", { url: STR, path: STR }, ["url"]),
];

export function spec(name: string, info: string, fields: object, need: string[]): Spec {
  const schema = { type: "object", properties: fields, required: need };
  return { name, info, schema };
}

export namespace Machine {

  // a leading ~ is the home folder, as in a shell; ~user is left alone
  export function home(p: string): string {
    return p.replace(/^~(?=[\\/]|$)/, os.homedir());
  }

  export function at(cwd: string, p: string): string {
    return path.resolve(cwd, Machine.home(p));
  }

  export function agent_dir(agent: string): string {
    return path.join(Machine.home(SCRATCH), path.basename(agent));
  }

  export async function run(job: Job, signal: AbortSignal): Promise<Out> {
    const cwd = Machine.agent_dir(job.cwd);
    const input = job.input;
    try {
      fs.mkdirSync(cwd, { recursive: true });
      switch (job.name) {
        case "shell": {
          const t = input.timeout ?? WAIT;
          const secs = typeof t === "number" || (typeof t === "string" && t.trim() !== "") ? Number(t) : NaN;
          if (!(Number.isInteger(secs) && secs >= TIMEOUT_MIN)) {
            return { text: "shell's timeout is the seconds to wait for the command, a whole number >= " + TIMEOUT_MIN + " (then it moves to the background). Nothing was run.", fail: true };
          }
          return await Machine.shell(cwd, String(input.command), secs * 1e3, signal, input.hard === true);
        }
        case "stop_job": {
          return await Machine.stop_job(String(input.id), listed(input.agents).map(String));
        }
        case "skills": {
          return { text: JSON.stringify(Machine.skills(os.homedir())), fail: false };
        }
        case "skill_file": {
          return Machine.skill_file(String(input.file));
        }
        case "drop": {
          const agent = path.basename(String(input.agent));
          if (agent === "main" || agent === "jobs" || agent === "") {
            return { text: "Not an agent's folder: " + agent, fail: true };
          }
          await Machine.halt(agent);
          fs.rmSync(Machine.agent_dir(agent), { recursive: true, force: true });
          return { text: "Removed " + Machine.agent_dir(agent) + ".", fail: false };
        }
        case "halt": {
          const left = await Machine.halt(String(input.agent));
          return { text: left + " left", fail: left > 0 };
        }
        default: {
          return { text: "No tool " + job.name + ".", fail: true };
        }
      }
    } catch (err) {
      return { text: err_why(err), fail: true };
    }
  }

  export async function shell(cwd: string, command: string, ms: number, signal: AbortSignal, hard = false): Promise<Out> {
    Machine.tidy();
    return Machine.shell_run(cwd, command, ms, signal, performance.now(), !WIN && Machine.scoped(), hard);
  }

  export async function shell_run(cwd: string, command: string, ms: number, signal: AbortSignal, start: number, scoped: boolean, hard = false): Promise<Out> {
    const agent = path.basename(cwd);
    const mark = crypto.randomUUID();
    const jobs = Machine.jobs_dir();
    const log = { file: path.join(jobs, "." + mark + ".log"), ok: true };
    const exit = Machine.exit_of(mark);
    try {
      fs.mkdirSync(Machine.records(), { recursive: true });
      fs.writeFileSync(log.file, "");
    } catch (err) {
      return { text: "The call's output can't be written to " + jobs + " (" + err_why(err) + "): nothing was run.", fail: true };
    }
    const proc = Machine.spawn_in_group_marked(cwd, command, mark, log.file, exit, scoped);
    const group: Group = { pid: proc.pid, proc, mark, win: WIN ? Win.job(proc.pid, mark) : null, busy: true };
    const began = Date.now();
    let kept: Kept = { mark, agent, command, pid: proc.pid, began, win: group.win !== null, ...(hard ? { deadline: began + ms } : {}) };
    try {
      Machine.keep(kept);
    } catch (err) {
      try {
        void Promise.resolve(proc.stdin.end()).catch(() => {});
      } catch {}
      if (group.win !== null) {
        Win.close(group.win);
      }
      fs.rm(log.file, { force: true }, () => {});
      return { text: "The call's record can't be written to " + Machine.records() + " (" + err_why(err) + "): nothing was run.", fail: true };
    }
    try {
      void Promise.resolve(proc.stdin.write(GO)).catch(() => {});
      void Promise.resolve(proc.stdin.end()).catch(() => {});
    } catch {}
    const out = clip();
    SHELLS.set(group, agent);
    const kill = () => Machine.end_own(group);
    signal.addEventListener("abort", kill, { once: true });
    // (on Windows the relay stays on while what the command started runs)
    const read = Machine.tail(log.file, out, WIN ? Machine.closed(exit, proc) : proc.exited);
    const ended = await Machine.within(read, ms);
    signal.removeEventListener("abort", kill);
    const took = () => (performance.now() - start) / 1000;
    let timed_out = false;
    if (ended === "late" && !signal.aborted) {
      if (hard) {
        timed_out = true;
        const until = Date.now() + GONE;
        while (Date.now() <= until && Machine.end_own(group)) {
          if (await Machine.within(read, 100) !== "late") {
            break;
          }
        }
        await Machine.within(read, GONE);
      } else {
        const job: Bg = { id: Machine.job_id(jobs), agent, command, since: Date.now() };
        const file = path.join(jobs, job.id + ".log");
        try {
          fs.renameSync(log.file, file);
          log.file = file;
        } catch {
          log.ok = false;
        }
        const where = "output in " + log.file + (log.ok ? "" : " (in a file of its own: it couldn't be named for the job)");
        kept = { ...kept, job, named: log.ok };
        try {
          Machine.keep(kept);
        } catch (err) {
          console.error("ki: job " + job.id + "'s record can't be written (" + err_why(err) + "): a restart of this device loses it");
        }
        const t: Tracked = { g: group, job, kept };
        JOBS.running.set(job.id, job);
        TRACKED.set(job.id, t);
        group.busy = false;
        JOBS.changed();
        void read.then(() => Machine.job_end(t, out));
        return { text: Machine.shown(out) + MOVED + Math.round(took()) + " s as job " + job.id + ", pid " + proc.pid + ", " + where + "; it reports back when it ends)", fail: false, empty: out.empty() };
      }
    }
    try {
      if (!WIN) {
        if (timed_out) {
          await Machine.within(proc.exited, GONE);
        } else {
          await proc.exited;
        }
      }
      if (scoped && !signal.aborted && !timed_out && proc.signalCode === null && proc.exitCode !== 0 && !fs.existsSync(exit) && !fs.existsSync(exit + ".part") && out.text() === "") {
        fs.rmSync(log.file, { force: true });
        group.busy = false;
        Machine.let_go(group);
        SCOPED = null;
        console.error("ki: systemd-run failed (exit " + String(proc.exitCode) + "), retrying shell directly");
        return await Machine.shell_run(cwd, command, ms, signal, start, false, hard);
      }
      const code = signal.aborted ? "stopped" : timed_out ? "timed out" : Machine.exit(exit, proc) ?? "ended";
      let saved: string | null = null;
      if (out.cut()) {
        const kept_log = path.join(jobs, "out-" + mark + ".log");
        try {
          fs.renameSync(log.file, kept_log);
          saved = kept_log;
        } catch {
          saved = log.file;
          group.keep_log = true;
        }
      } else {
        fs.rm(log.file, { force: true }, () => {});
      }
      await Machine.settle(group);
      return { text: Machine.shown(out) + "(" + code + " in " + took().toFixed(1) + " s" + (saved === null ? "" : "; full output in " + saved) + ")", fail: timed_out || code !== "exit 0", empty: out.empty() };
    } finally {
      group.busy = false;
      if (SHELLS.has(group) && (Machine.held(group) === "none" || (WIN && group.win === null && Machine.gone(group)))) {
        Machine.let_go(group);
      }
    }
  }

  // the shells nothing of runs any more, and the jobs among them, let go
  export function tidy(): void {
    for (const [id, t] of TRACKED) {
      if (!JOBS.running.has(id) && t.stopping === undefined && t.g.busy !== true && Machine.gone(t.g)) {
        Machine.untrack(id);
      }
    }
    for (const g of SHELLS.keys()) {
      if (g.busy !== true && Machine.gone(g) && ![...TRACKED.values()].some((t) => t.g === g)) {
        Machine.let_go(g);
      }
    }
  }

  // a shell of which nothing runs: its job object closed, its record gone
  // but for a report the server doesn't have yet
  export function let_go(g: Group): void {
    SHELLS.delete(g);
    if (g.win !== null) {
      Win.close(g.win);
      g.win = null;
    }
    Machine.release(g.mark, g.keep_log === true);
  }

  export function shown(out: { text: () => string }): string {
    const text = (WIN ? out.text().replace(/\r\n/g, "\n") : out.text()).replace(/\n$/, "");
    return text === "" ? "" : text + "\n";
  }

  export function jobs_dir(): string {
    return path.join(Machine.home(SCRATCH), "jobs");
  }

  export function records(): string {
    return RECORDS.dir || Machine.jobs_dir();
  }

  export function exit_of(mark: string): string {
    return path.join(Machine.jobs_dir(), "." + mark + ".exit");
  }

  // a call's log: its job's, once renamed for it
  export function log_of(kept: Kept): string {
    return path.join(Machine.jobs_dir(), kept.job !== undefined && kept.named === true ? kept.job.id + ".log" : "." + kept.mark + ".log");
  }

  export function keep(kept: Kept): void {
    write_whole(path.join(Machine.records(), kept.mark + ".json"), JSON.stringify(kept));
  }

  // a record as it was kept, if it is one: a restarted device signals and
  // deletes by it, so its ids and names are checked
  export function kept_of(mark: string): Kept | null {
    let x: unknown = null;
    try {
      x = MARK.test(mark) ? JSON.parse(fs.readFileSync(path.join(Machine.records(), mark + ".json"), "utf8")) : null;
    } catch {}
    const [agent, command, pid, began, win, job, report, raw_deadline] = ["agent", "command", "pid", "began", "win", "job", "report", "deadline"].map((k) => get(x, k));
    const named = (s: unknown) => typeof s === "string" && s !== "" && s !== "." && s !== ".." && s === path.basename(s);
    const bg = job === undefined ? undefined : { id: text_of(get(job, "id")), agent: text_of(get(job, "agent")), command: text_of(get(job, "command")), since: Number(get(job, "since")) };
    const told = report === undefined ? undefined : { id: text_of(get(report, "id")), text: text_of(get(report, "text")) };
    const deadline = typeof raw_deadline === "number" && Number.isFinite(raw_deadline) && raw_deadline > 0 ? raw_deadline : undefined;
    const ok = get(x, "mark") === mark && named(agent) && typeof command === "string" && typeof pid === "number" && Number.isInteger(pid) && pid > 0 && typeof began === "number" && typeof win === "boolean"
      && (bg === undefined || (/^j\d+$/.test(bg.id) && bg.agent === agent && bg.command === command && Number.isFinite(bg.since)))
      && (told === undefined || (MARK.test(told.id) && typeof get(report, "text") === "string"));
    if (!ok || typeof agent !== "string" || typeof command !== "string" || typeof pid !== "number" || typeof began !== "number" || typeof win !== "boolean") {
      return null;
    }
    return { mark, agent, command, pid, began, win, ...(deadline === undefined ? {} : { deadline }), ...(bg === undefined ? {} : { job: bg, named: get(x, "named") === true }), ...(told === undefined ? {} : { report: told }), ...(get(x, "reported") === true ? { reported: true as const } : {}) };
  }

  // a record gone, with its exit file, and a call's log no job named
  export function forget(mark: string, keep_log = false): void {
    const kept = Machine.kept_of(mark);
    fs.rmSync(path.join(Machine.records(), mark + ".json"), { force: true });
    fs.rmSync(Machine.exit_of(mark), { force: true });
    if (!keep_log && kept !== null && kept.job === undefined) {
      fs.rmSync(Machine.log_of(kept), { force: true });
    }
  }

  // a record no longer needed, unless it holds a report the server doesn't
  // have yet
  export function release(mark: string, keep_log = false): void {
    if (Machine.kept_of(mark)?.report === undefined) {
      Machine.forget(mark, keep_log);
    }
  }

  // a job ended, its output read to its end: its report, kept with its
  // record till the server has it (reported)
  export async function job_end(t: Tracked, out: { text: () => string }): Promise<void> {
    const id = t.job.id;
    t.g.busy = true;
    const drop_killed = () => {
      JOBS.running.delete(id);
      JOBS.changed();
      Machine.untrack(id);
      Machine.let_go(t.g);
    };
    try {
      if (KILLED.delete(id)) {
        drop_killed();
        return;
      }
      let stopped = t.stopped === true || await (t.stopping ?? false);
      if (KILLED.delete(id)) {
        drop_killed();
        return;
      }
      if (!stopped) {
        await Machine.settle(t.g);
        if (KILLED.delete(id)) {
          drop_killed();
          return;
        }
        stopped = t.stopped === true || await (t.stopping ?? false);
        if (KILLED.delete(id)) {
          drop_killed();
          return;
        }
      }
      const left = stopped ? "none" : Machine.held(t.g);
      const still = left === "ours" ? " (its shell ended, but what it started still runs: stop_job " + id + " ends it)" : left === "unknown" ? " (Ki can't verify that all its processes ended)" : "";
      const exit = Machine.exit_of(t.g.mark);
      const code = stopped ? "stopped by stop_job" : Machine.exit(exit, t.g.proc) ?? "ended with no exit code (ended from outside its shell)";
      // (its exit file was written as its command ended, maybe while no device ran)
      const end = stopped ? Date.now() : fs.statSync(exit, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
      const text = code + " in " + Math.round(Math.max(0, end - t.kept.began) / 1000) + " s" + still + ", output in " + Machine.log_of(t.kept) + Machine.fenced(Machine.shown(out));
      const report = { id: crypto.randomUUID(), text };
      t.kept = { ...t.kept, report };
      try {
        Machine.keep(t.kept);
      } catch (err) {
        console.error("ki: job " + id + "'s report can't be kept (" + err_why(err) + "): a restart of this device before the server has it loses it");
      }
      JOBS.running.delete(id);
      if (left === "none" || (WIN && t.g.win === null)) {
        Machine.untrack(id, left === "none");
        Machine.let_go(t.g);
      }
      JOBS.ended(t.job, text, report.id, t.g.mark);
      JOBS.changed();
    } finally {
      t.g.busy = false;
    }
  }

  // the server has a job's report: its record goes, its log stays; while
  // what the job started still runs the record stays, without the report,
  // so a restarted device can still stop it
  export function reported(mark: string): void {
    const kept = Machine.kept_of(mark);
    if (kept?.report === undefined) {
      return;
    }
    const t = [...TRACKED.values()].find((x) => x.g.mark === mark);
    if (t === undefined) {
      Machine.forget(mark);
      return;
    }
    const { report: _, ...rest } = kept;
    t.kept = { ...rest, reported: true };
    try {
      Machine.keep(t.kept);
    } catch {}
  }

  // the calls a device of this server and name left (#228), at its start:
  // a job that still runs is running again, one that ended meanwhile
  // reports, a report the server never confirmed is sent again under its
  // id; whatever still runs of them is this device's to stop again. One
  // device at a time takes them up
  export async function adopt(ns: string): Promise<void> {
    Machine.scoped();
    RECORDS.dir = path.join(Machine.jobs_dir(), ns);
    fs.mkdirSync(RECORDS.dir, { recursive: true, mode: 0o700 });
    if (!await Machine.lock()) {
      throw new Error("another ki device of this server and name holds " + RECORDS.dir);
    }
    for (const f of fs.readdirSync(RECORDS.dir)) {
      const kept = f.endsWith(".json") ? Machine.kept_of(f.slice(0, -".json".length)) : null;
      if (kept !== null) {
        Machine.take_up(kept);
      }
    }
  }

  // this device's hold on its records, for as long as it runs: false if
  // another device holds them
  export async function lock(): Promise<boolean> {
    const at = WIN ? "\\\\.\\pipe\\ki-jobs-" + Bun.hash(RECORDS.dir).toString(36) : path.join(RECORDS.dir, ".lock");
    const listen = () => new Promise<net.Server>((ok, fail) => {
      const server = net.createServer((c) => c.destroy());
      server.once("error", fail);
      server.listen(at, () => ok(server));
    });
    try {
      RECORDS.lock = await listen();
    } catch (err) {
      if (err_code(err) !== "EADDRINUSE") {
        throw err;
      }
      const held = WIN || await new Promise<boolean>((ok) => {
        const c = net.connect(at);
        c.once("connect", () => (c.destroy(), ok(true)));
        c.once("error", () => ok(false));
      });
      if (held) {
        return false;
      }
      fs.rmSync(at, { force: true });
      RECORDS.lock = await listen().catch(() => null);
      if (RECORDS.lock === null) {
        return false;
      }
    }
    RECORDS.lock.unref();
    return true;
  }

  // a call taken up again: a job that runs, running again; else what is
  // left of a call or job, kept while it still runs, and its report sent
  // again if the server never had it
  export function take_up(kept: Kept): void {
    // (a relay holds its job object while a process of it runs: one that
    // can't be opened again has none)
    const win = WIN && kept.win ? Win.open(kept.mark) : null;
    const g: Group = { pid: kept.pid, proc: null, mark: kept.mark, win };
    const none = WIN && kept.win && win === null;
    if (kept.job !== undefined && kept.report === undefined && kept.reported !== true) {
      const t: Tracked = { g, job: kept.job, kept };
      SHELLS.set(g, kept.agent);
      TRACKED.set(kept.job.id, t);
      JOBS.running.set(kept.job.id, kept.job);
      const out = clip();
      void Machine.tail(Machine.log_of(kept), out, none ? Promise.resolve() : Machine.watch(g)).then(() => Machine.job_end(t, out));
      return;
    }
    if (!none && Machine.held(g) !== "none") {
      SHELLS.set(g, kept.agent);
      if (kept.job !== undefined) {
        TRACKED.set(kept.job.id, { g, job: kept.job, kept });
      } else {
        g.busy = true;
        const done = Machine.watch(g);
        const run = async () => {
          if (kept.deadline !== undefined) {
            const rem = Math.max(0, kept.deadline - Date.now());
            const res = rem === 0 ? "late" : await Machine.within(done, rem);
            if (res === "late") {
              const until = Date.now() + GONE;
              while (Date.now() <= until && Machine.end_own(g)) {
                if (await Machine.within(done, 100) !== "late") {
                  break;
                }
              }
              await Machine.within(done, GONE);
            }
          } else {
            await done;
          }
          await Machine.settle(g);
        };
        void run().finally(() => {
          g.busy = false;
          if (Machine.held(g) === "none" || (WIN && g.win === null && Machine.gone(g))) {
            Machine.let_go(g);
          }
        });
      }
    } else {
      Machine.release(kept.mark);
    }
    if (kept.job !== undefined && kept.report !== undefined) {
      JOBS.ended(kept.job, kept.report.text, kept.report.id, kept.mark);
    }
  }

  // an adopted job's end: its exit file, else none of its processes left
  // (on Windows, without a job object, only its exit file tells)
  export async function watch(g: Group): Promise<void> {
    const exit = Machine.exit_of(g.mark);
    for (let n = 1; !fs.existsSync(exit); n++) {
      if (WIN ? g.win !== null && Win.running(g.win) === 0 : !Machine.alive(-g.pid) || (n % LIST === 0 && Machine.held(g) === "unknown")) {
        return;
      }
      await Bun.sleep(LOOK);
    }
  }

  // a relay's output closed: its exit file is there, or it ended
  export async function closed(exit: string, proc: Bun.Subprocess): Promise<void> {
    while (!Machine.ended(proc) && !fs.existsSync(exit)) {
      await Promise.race([Bun.sleep(TAIL), proc.exited]);
    }
  }

  // a log as it grows, into out, till done and read to its end
  export async function tail(file: string, out: { add: (str: string) => void }, done: Promise<unknown>): Promise<void> {
    let fd: number;
    try {
      fd = fs.openSync(file, "r");
    } catch {
      await done.catch(() => {});
      return;
    }
    const text = new TextDecoder();
    const buf = Buffer.alloc(64 * 1024);
    let at = 0;
    let over = false;
    void done.then(() => (over = true), () => (over = true));
    try {
      for (;;) {
        const last = over;
        for (let n = fs.readSync(fd, buf, 0, buf.length, at); n > 0; n = fs.readSync(fd, buf, 0, buf.length, at)) {
          at += n;
          out.add(text.decode(buf.subarray(0, n), { stream: true }));
        }
        if (last) {
          out.add(text.decode());
          return;
        }
        await Promise.race([Bun.sleep(TAIL), done]).catch(() => {});
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  // the next job id on this device: one no log in jobs has, across restarts
  export function job_id(jobs: string): string {
    JOBS.n ||= Math.max(0, ...fs.readdirSync(jobs).map((f) => Number(/^j(\d+)\.log$/.exec(f)?.[1] ?? 0)));
    for (;;) {
      const id = "j" + ++JOBS.n;
      try {
        fs.writeFileSync(path.join(jobs, id + ".log"), "", { flag: "wx" });
        return id;
      } catch (err) {
        if (err_code(err) !== "EEXIST") {
          return id;
        }
      }
    }
  }

  export function fenced(text: string): string {
    const fence = "`".repeat(Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length)) + 1);
    return text === "" ? "" : "\n" + fence + "\n" + text + fence;
  }

  // how a call's shell ended: by its exit file, a signal's code as its
  // name; else, a shell of this device's that ended, by how; null if unknown
  export function exit(file: string, proc: Bun.Subprocess | null): string | null {
    let code = NaN;
    try {
      code = Number(fs.readFileSync(file, "utf8").trim());
    } catch {}
    if (Number.isInteger(code)) {
      const sig = WIN || code <= 128 ? undefined : Object.entries(os.constants.signals).find(([, n]) => n === code - 128)?.[0];
      return sig === undefined ? "exit " + code : "killed by " + sig;
    }
    if (proc === null || !Machine.ended(proc)) {
      return null;
    }
    return proc.signalCode ? "killed by " + proc.signalCode : "exit " + String(proc.exitCode);
  }

  export function shell_env(mark?: string): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = mark === undefined ? { ...process.env } : { ...process.env, KI_SHELL: mark };
    if (process.platform === "linux") {
      for (const k of SYSTEMD_ENV) {
        delete env[k];
      }
    }
    return env;
  }

  export function scoped(): boolean {
    if (SCOPED !== null) {
      return SCOPED;
    }
    if (process.platform !== "linux" || Bun.which("systemd-run") === null) {
      return (SCOPED = false);
    }
    const res = Bun.spawnSync([...SCOPE_ARGS, "/bin/sh", "-c", ":"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: Machine.shell_env(), timeout: 5000 });
    return (SCOPED = res.exitCode === 0);
  }

  // mark: the shell's own, in its environment; on Unix it runs in WRAP, on
  // Windows its relay, ki itself (relay): each waits for the device's word
  // on its stdin, in its job object by then
  export function spawn_in_group_marked(cwd: string, cmd: string, mark: string, log: string, exit: string, scoped = false): Bun.Subprocess<"pipe", "ignore", "ignore"> {
    const env = Machine.shell_env(mark);
    const args = WIN ? command() : [...(scoped ? SCOPE_ARGS : []), "/bin/sh", "-c", WRAP, "ki", SHELL, cmd, log, exit];
    return Bun.spawn(args, {
      cwd         : cwd,
      env         : WIN ? { ...env, KI_RELAY: JSON.stringify([cmd, log, exit, mark]) } : env,
      stdin       : "pipe",
      stdout      : "ignore",
      stderr      : "ignore",
      detached    : true,
      windowsHide : true,
    });
  }

  // a call's relay on Windows (#228): runs its shell once the device's word
  // comes, its output to its log as it comes and, once that output closes,
  // its exit code to its exit file; it holds its job object, so a device
  // started again finds it, till nothing else of it runs. ki with KI_RELAY
  // set is this (Cli.ts)
  export async function relay(given: string): Promise<never> {
    const [cmd, log, exit, mark] = JSON.parse(given) as string[];
    delete process.env.KI_RELAY;
    if (await Bun.stdin.text() !== GO) {
      process.exit(1);
    }
    const job = Win.open(mark);
    const fd = fs.openSync(log, "a");
    let code: number;
    try {
      const env = { ...process.env };
      delete env.KI_RELAY;
      const proc = Bun.spawn([SHELL, "-NoProfile", "-NonInteractive", "-Command", PWSH + cmd], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
      await Promise.all([proc.stdout, proc.stderr].map(async (s) => {
        for await (const chunk of s) {
          fs.writeSync(fd, chunk);
        }
      }));
      await proc.exited;
      code = proc.exitCode ?? 1;
    } finally {
      fs.closeSync(fd);
    }
    fs.writeFileSync(exit + ".part", String(code));
    fs.renameSync(exit + ".part", exit);
    for (let n = 0; job !== null && (Win.running(job) ?? 0) > 1; n++) {
      await Bun.sleep(n < 10 ? TAIL : LOOK);
    }
    if (job !== null) {
      Win.close(job);
    }
    process.exit(0);
  }

  export async function settle(g: Group): Promise<void> {
    if (!WIN || g.win === null) {
      return;
    }
    if (g.proc !== null) {
      if (!Machine.ended(g.proc)) {
        await Machine.within(g.proc.exited, LOOK);
        if (!Machine.ended(g.proc) && Win.running(g.win) === 1) {
          await Machine.within(g.proc.exited, GONE);
        }
      }
      return;
    }
    const until = Date.now() + LOOK;
    while ((Win.running(g.win) ?? 0) > 0 && Date.now() < until) {
      await Bun.sleep(TAIL);
    }
  }

  export async function within<T>(go: Promise<T>, ms: number): Promise<T | "late"> {
    let timer: Timer | undefined;
    const late = new Promise<"late">((ok) => {
      const wait = (left: number) => {
        if (left <= 0) {
          return ok("late");
        }
        const step = Math.min(left, MAX_TIMER);
        timer = setTimeout(() => wait(left - step), step);
      };
      wait(ms);
    });
    try {
      return await Promise.race([go, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  export function ended(proc: Bun.Subprocess): boolean {
    return proc.exitCode !== null || proc.signalCode !== null;
  }

  export function alive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err_code(err) === "EPERM";
    }
  }

  export function kill(pid: number): void {
    try {
      if (WIN) {
        Bun.spawnSync(["taskkill", "/T", "/F", "/PID", String(Math.abs(pid))], { windowsHide: true });
      } else {
        process.kill(pid, "SIGKILL");
      }
    } catch {}
  }

  // a job of the agents': all of its processes, its shell gone or not, and
  // Stopped only once none is left; none that can't be told its own
  export async function stop_job(id: string, agents: string[]): Promise<Out> {
    const t = TRACKED.get(id);
    const ended = { text: "Job " + id + " had already ended: nothing was left to stop.", fail: false };
    const owner = t?.job.agent ?? FINISHED.get(id);
    if (owner !== undefined && !agents.includes(owner)) {
      return { text: "Job " + id + " isn't yours: nothing was stopped.", fail: true };
    }
    if (t === undefined) {
      const logged = /^j\d+$/.test(id) && fs.existsSync(path.join(Machine.jobs_dir(), id + ".log"));
      if (owner !== undefined) {
        return ended;
      }
      return { text: logged ? "Job " + id + " is no longer tracked on this device: nothing was stopped." : "No job " + id + " on this device.", fail: true };
    }
    if (t.stopping !== undefined) {
      return { text: "Job " + id + " is being stopped already.", fail: true };
    }
    const now = Machine.held(t.g);
    if (now === "none") {
      Machine.untrack(id);
      return ended;
    }
    if (now === "unknown") {
      const why = WIN ? "Windows gave it no job object" : "its shell ended and no process left in its group has its mark";
      return { text: "Ki can't tell which processes are job " + id + "'s (" + why + "): nothing was stopped.", fail: true };
    }
    let done = (_: boolean) => {};
    t.stopping = new Promise<boolean>((ok) => (done = ok));
    const until = Date.now() + GONE;
    let left: Held = now;
    for (; left !== "none" && Date.now() <= until; left = Machine.held(t.g)) {
      if (left === "ours") {
        Machine.end_group(t.g);
      }
      await Bun.sleep(100);
    }
    t.stopping = undefined;
    done(left === "none");
    if (left !== "none") {
      return { text: "Job " + id + " didn't stop: some of its processes still run.", fail: true };
    }
    t.stopped = true;
    Machine.untrack(id);
    return { text: "Stopped job " + id + ": " + t.job.command.replace(/\s+/g, " ").trim().slice(0, 100), fail: false };
  }

  // this user's processes: pid, group and command line with environment
  export function ps(): string[][] {
    return Bun.spawnSync(PS).stdout.toString().split("\n").map((line) => line.trim().split(/\s+/));
  }

  // whether processes of a shell still run: on Unix its group while its
  // shell runs, or while a process in it has its mark (rows: ps, listed
  // already); once its shell ended an empty group's id may be another's, a
  // marked process never is
  export function held(g: Group, rows?: string[][]): Held {
    if (WIN) {
      const n = g.win === null ? null : Win.running(g.win);
      return n === null ? "unknown" : n > 0 ? "ours" : "none";
    }
    if (g.proc !== null && !Machine.ended(g.proc)) {
      return "ours";
    }
    if (!Machine.alive(-g.pid)) {
      return "none";
    }
    return (rows ?? Machine.ps()).some((words) => words[1] === String(g.pid) && words.includes("KI_SHELL=" + g.mark)) ? "ours" : "unknown";
  }

  // nothing of it runs, as far as is known without listing processes
  export function gone(g: Group): boolean {
    if (WIN) {
      return g.win !== null ? Win.running(g.win) === 0 : g.proc !== null ? Machine.ended(g.proc) : fs.existsSync(Machine.exit_of(g.mark));
    }
    return (g.proc === null || Machine.ended(g.proc)) && !Machine.alive(-g.pid);
  }

  export function end_group(g: Group): void {
    if (g.win !== null) {
      Win.end(g.win);
    } else if (!WIN) {
      Machine.kill(-g.pid);
    }
  }

  // a shell's processes ended, only once proven its own: never a group id
  // another's may be by now; on Windows without a job object, its relay's
  // tree while it runs
  export function end_own(g: Group, rows?: string[][]): boolean {
    if (Machine.held(g, rows) === "ours") {
      Machine.end_group(g);
      return true;
    }
    if (WIN && g.win === null && g.proc !== null && !Machine.ended(g.proc)) {
      Machine.kill(g.proc.pid);
      return true;
    }
    return false;
  }

  export function untrack(id: string, finished = true): void {
    const t = TRACKED.get(id);
    if (t === undefined) {
      return;
    }
    TRACKED.delete(id);
    if (!JOBS.running.has(id)) {
      Machine.let_go(t.g);
    }
    if (finished) {
      FINISHED.set(id, t.job.agent);
      if (FINISHED.size > RECENT) {
        const first = FINISHED.keys().next().value;
        if (first !== undefined) {
          FINISHED.delete(first);
        }
      }
    }
  }

  export async function halt(agent: string): Promise<number> {
    const until = Date.now() + GONE;
    let left = Machine.sweep(agent);
    while (left > 0 && Date.now() < until) {
      await Bun.sleep(100);
      left = Machine.sweep(agent);
    }
    return left;
  }

  export function sweep(agent: string): number {
    for (const t of TRACKED.values()) {
      if (t.job.agent === agent && JOBS.running.has(t.job.id)) {
        KILLED.add(t.job.id);
      }
    }
    const rows = WIN ? undefined : Machine.ps();
    let left = 0;
    for (const [g, who] of SHELLS) {
      if (who === agent && Machine.end_own(g, rows)) {
        left++;
      }
    }
    return left;
  }

  export function head(file: string, len: number): Buffer {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(len);
      return buf.subarray(0, fs.readSync(fd, buf, 0, len, 0));
    } finally {
      fs.closeSync(fd);
    }
  }

  export function side(max: unknown): number {
    const n = Math.floor(Number(max));
    return n >= 1 ? n : FIT;
  }

  export async function image(data: Buffer, kind: string, side: number): Promise<Out | null> {
    const size = await new Bun.Image(data).metadata().catch(() => null);
    if (size === null) {
      return null;
    }
    const { width: w0, height: h0 } = size;
    if (w0 * h0 > PIXELS) {
      return { text: "An image of " + w0 + "x" + h0 + ": too many pixels to open.", fail: true };
    }
    const k = Math.min(1, side / Math.max(w0, h0));
    if (k === 1 && kind !== "image/gif") {
      return Machine.image_as_is(data, kind, w0, h0);
    }
    const [w, h] = [Math.max(1, Math.round(w0 * k)), Math.max(1, Math.round(h0 * k))];
    const as = kind === "image/jpeg" ? "jpeg" : kind === "image/webp" ? "webp" : "png";
    const out = await Machine.encoded(data, w, h, as);
    return out === null ? null : Machine.image_scaled(out, as, [w, h], [w0, h0]);
  }

  export function encoded(data: Buffer, w: number, h: number, as: string): Promise<Uint8Array | null> {
    const fit = new Bun.Image(data).resize(w, h);
    return (as === "png" ? fit.png() : as === "webp" ? fit.webp({ quality: 85 }) : fit.jpeg({ quality: 85 })).bytes().catch(() => null);
  }

  export function image_as_is(data: Buffer, kind: string, w0: number, h0: number): Out {
    return { text: "[image " + w0 + "x" + h0 + "]", fail: false, imgs: [{ type: kind, data: data.toString("base64") }] };
  }

  export function image_scaled(out: Uint8Array, as: string, [w, h]: [number, number], [w0, h0]: [number, number]): Out {
    const how = w === w0 && h === h0 ? "" : ", scaled from " + w0 + "x" + h0;
    return { text: "[image " + w + "x" + h + how + "]", fail: false, imgs: [{ type: "image/" + as, data: Buffer.from(out).toString("base64") }] };
  }

  // the skills in ~/.agents/skills, one per name, the newest SKILL.md's;
  // read as leniently as the Agent Skills guide asks (#203): a description
  // is all a skill needs, its name as written or else its folder's
  export function skills(home: string): Skill[] {
    const found = new Map<string, Skill>();
    const root = path.join(home, ".agents", "skills");
    let names: string[] = [];
    try {
      names = fs.readdirSync(root).sort();
    } catch {}
    for (const folder of names) {
      const file = path.join(root, folder, "SKILL.md");
      let head: unknown = null;
      let at = 0;
      try {
        head = skill_head(file);
        at = fs.statSync(file).mtimeMs;
      } catch {}
      const [named, description, hint] = [get(head, "name"), get(head, "description"), get(head, "argument-hint")];
      if (typeof description !== "string" || description.trim() === "") {
        continue;
      }
      const name = typeof named === "string" && named !== "" && !/[\s/]/.test(named) ? named : folder;
      const shown = typeof hint === "string" ? hint.trim() : Array.isArray(hint) ? hint.map((h) => "[" + String(h) + "]").join(" ") : "";
      const skill: Skill = { name, description: description.trim().slice(0, 1024), file, at, ...(shown === "" ? {} : { hint: shown }), model: get(head, "disable-model-invocation") !== true, user: get(head, "user-invocable") !== false };
      if ((found.get(name)?.at ?? -1) < at) {
        found.set(name, skill);
      }
    }
    return [...found.values()];
  }

  // a SKILL.md's whole text, for the server to put before the message
  // that starts it
  export function skill_file(file: string): Out {
    if (path.basename(file) !== "SKILL.md" || !fs.statSync(file).isFile()) {
      return { text: file + " is no SKILL.md.", fail: true };
    }
    return { text: fs.readFileSync(file, "utf8"), fail: false };
  }

  export function nap(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((ok) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        ok();
      };
      const timer = setTimeout(done, signal.aborted ? 0 : ms);
      signal.addEventListener("abort", done, { once: true });
    });
  }

}

// a SKILL.md's YAML frontmatter, from its first 64 KB; a regular file only,
// so a FIFO or device can't hang the device. One that isn't YAML is read
// again with each top-level value that holds ": " a plain string, the
// unquoted colon of skills written for other tools, and so an
// argument-hint ("[file] [pages]")
function skill_head(file: string): unknown {
  if (!fs.statSync(file).isFile()) {
    return null;
  }
  const buf = Buffer.alloc(65536);
  const fd = fs.openSync(file, "r");
  const size = fs.readSync(fd, buf, 0, buf.length, 0);
  fs.closeSync(fd);
  const text = buf.toString("utf8", 0, size).replace(/^\uFEFF/, "");
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?(\n|$)/);
  if (m === null) {
    return null;
  }
  try {
    return Bun.YAML.parse(m[1]);
  } catch {
    const plain = m[1].replace(/^([A-Za-z0-9_-]+):[ \t]+(.*?)[ \t]*$/gm, (line, key: string, value: string) => (/^["']/.test(value) || !(value.includes(": ") || key === "argument-hint") ? line : key + ": " + JSON.stringify(value)));
    return Bun.YAML.parse(plain);
  }
}
