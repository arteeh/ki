import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { Out } from "./Agent.ts";
import { CAP, clip, clip_end } from "./Clip.ts";
import { err_code, err_why } from "./Err.ts";
import { get, list as listed, text_of } from "./Json.ts";
import { FIT, HEAD, IMAGE, image_kind, MOVED, PIXELS } from "./View.ts";
import { command } from "./Service.ts";
import { Win, type WinJob } from "./Win.ts";
import { write_whole } from "./Write.ts";

export type Job = { name: string; input: Record<string, unknown>; cwd: string };

type Stream = NonNullable<Probe["streams"]>[number];

type Probe = {
  streams? : { index?: number; codec_name?: string; width?: number; height?: number; sample_aspect_ratio?: string; avg_frame_rate?: string; r_frame_rate?: string; nb_frames?: string; duration?: string; side_data_list?: { rotation?: number }[] }[];
  format?  : { duration?: string; format_name?: string; start_time?: string };
};

export type Spec = { name: string; info: string; schema: object };

// a skill on a device (#203): its SKILL.md, modified at; hint: its
// argument-hint; model: the agent may use it on its own (no
// disable-model-invocation); user: the user may start it (no
// user-invocable: false)
export type Skill = { name: string; description: string; file: string; at: number; hint?: string; model: boolean; user: boolean };

type Op = { s: " " | "-" | "+"; x: string };

type Box = [number, number, number, number];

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
type Group = { pid: number; proc: Bun.Subprocess | null; mark: string; win: WinJob | null };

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
type Kept = { mark: string; agent: string; command: string; pid: number; began: number; win: boolean; job?: Bg; named?: boolean; report?: { id: string; text: string }; reported?: true };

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

// the biggest SKILL.md the server puts before a message
const SKILL_MOST = 256 * 1024;

const CONTEXT = 3;

export const STR = { type: "string" };
export const INT = { type: "integer" };

const SHEET = 100;

const GAP = 4;

// the containers (ffprobe's names) a seek lands exactly in; in others
// (MPEG-TS...) it may land a keyframe late, so they decode from the start
const INDEXED = /\b(mov|mp4|matroska|webm|avi)\b/;

const SPARSE = 2;

// the packets read past a range's end: a frame shows after those decoded
// before it, at most this many later
const REORDER = 16;

const CELL = 16;

const TIMEOUT = [1, 3600];

const WAIT = 60;

const EDIT = { type: "object", properties: { path: STR, old: STR, new: STR, all: { type: "boolean" } }, required: ["path", "old", "new"] };

export const TOOLS: Spec[] = [
  spec("shell", "Run a command with the device's shell ($SHELL -c), stdout and stderr together, and return its output, then its exit code and time, as (exit 0 in 0.4 s); output past " + CAP + " characters keeps its head and tail. Each call is a new shell. The call waits until the command and everything holding its output end, up to timeout seconds. A command still running then moves to the background as a job: the call returns its output so far, its pid and its log file, and when it ends, its exit code and output reach you as a new message from a job, starting \"[Job id]\" (Jobs running lists those at work, and stop_job ends one by its id, all its processes; stopping your turn leaves them running). So run builds and tests in the call, however long they take, and never sleep a fixed time to wait for something. Start only a server that never ends detached (&, with its own output file).", { command: STR, timeout: { type: "integer", minimum: TIMEOUT[0], maximum: TIMEOUT[1], description: "Seconds to wait here, " + TIMEOUT[0] + " to " + TIMEOUT[1] + " (default " + WAIT + "): then the command moves to the background and reports back when it ends." } }, ["command"]),
  spec("read", "Read a text file. offset: the first line to show (from 1); limit: how many lines; at: the character of the first line to start from. It ends saying the lines shown, as [lines 4-7 of 15]; output past " + CAP + " characters comes in pages, saying where to go on. An image file (png, jpeg, gif, webp) comes as the picture, scaled to fit " + FIT + " px, or max_side px if given (a GIF shows its first frame; view_video plays it).", { path: STR, offset: INT, limit: INT, at: INT, max_side: INT }, ["path"]),
  spec("write", "Write a whole file, making its directories. Answers a unified diff of what changed (a new file: all its lines added).", { path: STR, content: STR }, ["path", "content"]),
  spec("view_video", "See part of a video (any file ffmpeg opens: mp4, mkv, webm, mov, avi, gif...) as ONE image: a grid of its frames, row by row, each stamped with its frame number (top) and time (bottom), fitting " + FIT + " px, or max_side px. It also answers a line on the whole video (duration, fps, frames, size). start and end: the range, ends included, in frames from 0 (or seconds, with unit \"second\"); by default the whole video. step: take every step-th frame; by default the one that gives at most 16. Each frame gets smaller as more share the sheet: past about 25 they get hard to read, and " + SHEET + " is the most. For a long stretch, raise step, narrow the range, or call again on the next range. Needs ffmpeg and ffprobe on the device.", { path: STR, start: { type: "number" }, end: { type: "number" }, unit: { type: "string", enum: ["frame", "second"] }, step: INT, max_side: INT }, ["path"]),
  spec("host", "Put files of this device in the chat's media store and answer a markdown line per file: ![name](/media/…) for images (png, jpeg, gif, webp, svg), video (mp4, webm, mov), audio (mp3, m4a, aac, ogg, opus, wav) and small HTML/CSS pages (html; no scripts: none run), [name](/media/…) for any other file (a pdf, a zip), a link to download. Nothing shows until you put that line in your reply, where the user should see it.", { paths: { type: "array", items: STR, minItems: 1 } }, ["paths"]),
  spec("edit", "Replace text in files: the edits in order, each on its file as the edits before it left it. old must match exactly, whitespace included, and only once, unless all is true, which replaces every match. If any edit fails, no file is changed. Answers a unified diff of each file.", { edits: { type: "array", items: EDIT, minItems: 1 } }, ["edits"]),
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
    const file = Machine.at(cwd, String(input.path));
    try {
      fs.mkdirSync(cwd, { recursive: true });
      switch (job.name) {
        case "shell": {
          const t = input.timeout ?? WAIT;
          const secs = typeof t === "number" || (typeof t === "string" && t.trim() !== "") ? Number(t) : NaN;
          if (!(Number.isInteger(secs) && secs >= TIMEOUT[0] && secs <= TIMEOUT[1])) {
            return { text: "shell's timeout is the seconds to wait for the command, a whole number from " + TIMEOUT[0] + " to " + TIMEOUT[1] + " (then it moves to the background). Nothing was run.", fail: true };
          }
          return await Machine.shell(cwd, String(input.command), secs * 1e3, signal);
        }
        case "read": {
          const kind = image_kind(Machine.head(file));
          const data = kind === null ? null : fs.readFileSync(file);
          const shown = data === null || kind === null ? null : await Machine.image(data, kind, Machine.side(input.max_side));
          if (shown !== null) {
            return shown;
          }
          if (data?.includes(0)) {
            return { text: "Not a readable " + String(kind) + " (" + data.length + " bytes).", fail: true };
          }
          return Machine.read(file, Number(input.offset ?? 1), Number(input.limit ?? Infinity), Number(input.at ?? 0));
        }
        case "view_video": {
          return await Machine.video(file, input, signal);
        }
        case "write": {
          return Machine.write(file, String(input.path), String(input.content));
        }
        case "edit": {
          return Machine.edit(cwd, input.edits);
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

  export async function shell(cwd: string, command: string, ms: number, signal: AbortSignal): Promise<Out> {
    Machine.tidy();
    return Machine.shell_run(cwd, command, ms, signal, performance.now(), !WIN && Machine.scoped());
  }

  export async function shell_run(cwd: string, command: string, ms: number, signal: AbortSignal, start: number, scoped: boolean): Promise<Out> {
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
    const group: Group = { pid: proc.pid, proc, mark, win: WIN ? Win.job(proc.pid, mark) : null };
    let kept: Kept = { mark, agent, command, pid: proc.pid, began: Date.now(), win: group.win !== null };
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
    if (ended === "late" && !signal.aborted) {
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
      JOBS.changed();
      void read.then(() => Machine.job_end(t, out));
      return { text: Machine.shown(out) + MOVED + Math.round(took()) + " s as job " + job.id + ", pid " + proc.pid + ", " + where + "; it reports back when it ends)", fail: false };
    }
    if (!WIN) {
      await proc.exited;
    }
    if (scoped && !signal.aborted && proc.signalCode === null && proc.exitCode !== 0 && !fs.existsSync(exit) && !fs.existsSync(exit + ".part") && out.text() === "") {
      fs.rmSync(log.file, { force: true });
      Machine.let_go(group);
      SCOPED = null;
      console.error("ki: systemd-run failed (exit " + String(proc.exitCode) + "), retrying shell directly");
      return Machine.shell_run(cwd, command, ms, signal, start, false);
    }
    const code = signal.aborted ? "stopped" : Machine.exit(exit, proc) ?? "ended";
    fs.rm(log.file, { force: true }, () => {});
    if (Machine.held(group) === "none") {
      Machine.let_go(group);
    }
    return { text: Machine.shown(out) + "(" + code + " in " + took().toFixed(1) + " s)", fail: code !== "exit 0" };
  }

  // the shells nothing of runs any more, and the jobs among them, let go
  export function tidy(): void {
    for (const [id, t] of TRACKED) {
      if (!JOBS.running.has(id) && t.stopping === undefined && Machine.gone(t.g)) {
        Machine.untrack(id);
      }
    }
    for (const g of SHELLS.keys()) {
      if (Machine.gone(g) && ![...TRACKED.values()].some((t) => t.g === g)) {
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
    }
    Machine.release(g.mark);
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
    const [agent, command, pid, began, win, job, report] = ["agent", "command", "pid", "began", "win", "job", "report"].map((k) => get(x, k));
    const named = (s: unknown) => typeof s === "string" && s !== "" && s !== "." && s !== ".." && s === path.basename(s);
    const bg = job === undefined ? undefined : { id: text_of(get(job, "id")), agent: text_of(get(job, "agent")), command: text_of(get(job, "command")), since: Number(get(job, "since")) };
    const told = report === undefined ? undefined : { id: text_of(get(report, "id")), text: text_of(get(report, "text")) };
    const ok = get(x, "mark") === mark && named(agent) && typeof command === "string" && typeof pid === "number" && Number.isInteger(pid) && pid > 0 && typeof began === "number" && typeof win === "boolean"
      && (bg === undefined || (/^j\d+$/.test(bg.id) && bg.agent === agent && bg.command === command && Number.isFinite(bg.since)))
      && (told === undefined || (MARK.test(told.id) && typeof get(report, "text") === "string"));
    if (!ok || typeof agent !== "string" || typeof command !== "string" || typeof pid !== "number" || typeof began !== "number" || typeof win !== "boolean") {
      return null;
    }
    return { mark, agent, command, pid, began, win, ...(bg === undefined ? {} : { job: bg, named: get(x, "named") === true }), ...(told === undefined ? {} : { report: told }), ...(get(x, "reported") === true ? { reported: true as const } : {}) };
  }

  // a record gone, with its exit file, and a call's log no job named
  export function forget(mark: string): void {
    const kept = Machine.kept_of(mark);
    fs.rmSync(path.join(Machine.records(), mark + ".json"), { force: true });
    fs.rmSync(Machine.exit_of(mark), { force: true });
    if (kept !== null && kept.job === undefined) {
      fs.rmSync(Machine.log_of(kept), { force: true });
    }
  }

  // a record no longer needed, unless it holds a report the server doesn't
  // have yet
  export function release(mark: string): void {
    if (Machine.kept_of(mark)?.report === undefined) {
      Machine.forget(mark);
    }
  }

  // a job ended, its output read to its end: its report, kept with its
  // record till the server has it (reported)
  export async function job_end(t: Tracked, out: { text: () => string }): Promise<void> {
    const id = t.job.id;
    JOBS.running.delete(id);
    JOBS.changed();
    if (KILLED.delete(id)) {
      Machine.untrack(id);
      return;
    }
    const stopped = t.stopped ?? await (t.stopping ?? false);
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
    if (left === "none" || (WIN && t.g.win === null)) {
      Machine.untrack(id, left === "none");
    }
    JOBS.ended(t.job, text, report.id, t.g.mark);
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
        void Machine.watch(g).then(() => Machine.held(g) === "none" && Machine.let_go(g));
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
      detached    : !WIN,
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
    const proc = Bun.spawn([SHELL, "-NoProfile", "-NonInteractive", "-Command", PWSH + cmd], { stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
    await Promise.all([proc.stdout, proc.stderr].map(async (s) => {
      for await (const chunk of s) {
        fs.writeSync(fd, chunk);
      }
    }));
    await proc.exited;
    fs.writeFileSync(exit + ".part", String(proc.exitCode ?? 1));
    fs.renameSync(exit + ".part", exit);
    while (job !== null && (Win.running(job) ?? 0) > 1) {
      await Bun.sleep(LOOK);
    }
    process.exit(0);
  }

  export async function within<T>(go: Promise<T>, ms: number): Promise<T | "late"> {
    let timer: Timer | undefined;
    const late = new Promise<"late">((ok) => (timer = setTimeout(() => ok("late"), ms)));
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
      return g.win !== null ? Win.running(g.win) === 0 : g.proc !== null && Machine.ended(g.proc);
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
      Machine.release(t.g.mark);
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

  export function read(file: string, offset: number, limit: number, at: number): Out {
    const data = fs.readFileSync(file);
    if (data.includes(0)) {
      return { text: "A binary file of " + data.length + " bytes.", fail: true };
    }
    const lines = data.toString("utf8").replace(/\n$/, "").split("\n");
    const from  = Math.max(1, offset);
    const rows  = lines.slice(from - 1, from - 1 + limit);
    if (rows.length === 0) {
      return { text: "No lines from line " + from + ": the file has " + lines.length + ".", fail: true };
    }
    const text  = rows.join("\n");
    const end   = clip_end(text, at);
    const whole = end === text.length;
    const head  = text.slice(0, end).split("\n");
    const next  = from + head.length - 1;
    const col   = head[head.length - 1].length;
    const last  = whole ? from + rows.length - 1 : col === 0 ? next - 1 : next;
    const go    = whole ? "" : "; go on with offset " + next + (col === 0 ? "" : ", at " + col);
    const shown = "\n[lines " + from + "-" + last + " of " + lines.length + go + "]";
    return { text: text.slice(at, end).replace(/\n$/, "") + shown, fail: false };
  }

  export function head(file: string): Buffer {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(HEAD);
      return buf.subarray(0, fs.readSync(fd, buf, 0, HEAD, 0));
    } finally {
      fs.closeSync(fd);
    }
  }

  export function side(max: unknown): number {
    const n = Math.floor(Number(max));
    return n >= 1 && n < FIT ? n : FIT;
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
    const kinds = kind === "image/jpeg" ? ["jpeg"] : ["png", "webp", "jpeg"];
    const smaller = ([w, h]: [number, number]): [number, number] => [Math.max(1, Math.round(w * 0.75)), Math.max(1, Math.round(h * 0.75))];
    for (let [w, h] = [Math.max(1, Math.round(w0 * k)), Math.max(1, Math.round(h0 * k))]; ; [w, h] = smaller([w, h])) {
      for (const as of kinds) {
        const out = await Machine.encoded(data, w, h, as);
        if (out === null) {
          return null;
        }
        if (k === 1 && w === w0 && kind !== "image/gif" && data.length <= IMAGE) {
          return Machine.image_as_is(data, kind, w0, h0);
        }
        if (out.length <= IMAGE || w * h <= 64) {
          return Machine.image_scaled(out, as, [w, h], [w0, h0]);
        }
      }
    }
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

  export async function video(file: string, input: Record<string, unknown>, signal: AbortSignal): Promise<Out> {
    const [ffmpeg, ffprobe] = ["ffmpeg", "ffprobe"].map((bin) => Bun.which(bin, { PATH: process.env.PATH ?? "" }));
    if (ffmpeg === null || ffprobe === null) {
      return { text: "view_video needs ffmpeg and ffprobe, which aren't installed on this device. Install ffmpeg (e.g. apt install ffmpeg / brew install ffmpeg / winget install ffmpeg) and try again.", fail: true };
    }
    const probed = await Machine.video_probe(ffprobe, file, String(input.path), signal);
    if ("text" in probed) {
      return probed;
    }
    const { json, stream } = probed;
    const sec    = input.unit === "second";
    const given  = (x: unknown) => x !== undefined && x !== null;
    const [s0, s1] = [given(input.start) ? Number(input.start) : 0, given(input.end) ? Number(input.end) : Infinity];
    const { times, whole } = await Machine.frame_times(ffprobe, file, stream.index, Number(json.format?.start_time) || 0, sec, s1, signal);
    const fps    = Machine.rate(stream.avg_frame_rate) || Machine.rate(stream.r_frame_rate);
    const secs   = Number(stream.duration ?? json.format?.duration);
    const nb     = Number(stream.nb_frames) > 0 ? Number(stream.nb_frames) : times !== null && whole ? times.length : 0;
    const total  = nb > 0 ? nb + " frames (0-" + (nb - 1) + ")" : secs > 0 && fps > 0 ? "about " + Math.round(secs * fps) + " frames" : "frame count unknown";
    const turned = Math.abs(Number(stream.side_data_list?.find((d) => d.rotation !== undefined)?.rotation) || 0) % 180 === 90;
    const [sa, sb] = (stream.sample_aspect_ratio ?? "").split(":").map(Number);
    const wide   = Number(stream.width) * (sa > 0 && sb > 0 ? sa / sb : 1);
    const [w0, h0] = turned ? [Number(stream.height), wide] : [wide, Number(stream.height)];
    const about  = String(input.path) + ": " + (secs > 0 ? +secs.toFixed(3) + " s, " : "") + +fps.toFixed(3) + " fps, " + total + ", " + Math.round(w0) + "x" + Math.round(h0) + ", " + String(stream.codec_name);
    if (sec && times === null && !(fps > 0)) {
      return { text: about + "\nIts frame times are unknown: give start and end in frames.", fail: true };
    }
    const frame  = (t: number, last: boolean) => (!sec ? Math.round(t) : times === null ? Math.round(t * fps) : last ? times.filter((x) => x <= t + 1e-6).length - 1 : times.filter((x) => x < t - 1e-6).length);
    const start  = frame(s0, false);
    const most   = nb > 0 ? nb - 1 : times !== null ? times.length - 1 : Infinity;
    const end    = Math.min(given(input.end) ? frame(s1, true) : most === Infinity ? start + 15 * (Number(input.step) || 1) : most, most);
    const step   = given(input.step) ? Math.floor(Number(input.step)) : Math.max(1, Math.ceil((end - start + 1) / 16));
    const why    = !(s0 >= 0) ? "start must be 0 or more" : start > most ? "start is past the last frame" : !(end >= start) ? "end must not be before start" : !(step >= 1) ? "step must be 1 or more" : "";
    if (why !== "") {
      return { text: about + "\n" + why + ".", fail: true };
    }
    const count = Math.floor((end - start) / step) + 1;
    if (count > SHEET) {
      return { text: about + "\n" + count + " frames: at most " + SHEET + " fit one sheet. Raise step, narrow the range, or call again on consecutive ranges.", fail: true };
    }
    const layout = Machine.sheet_layout(count, w0, h0, Machine.side(input.max_side));
    if (typeof layout === "string") {
      return { text: about + "\n" + layout, fail: true };
    }
    const { cols, rows, w, h } = layout;
    const font  = Math.max(10, Math.round(Math.min(h / 10, w / 8)));
    const label = ":fontsize=" + font + ":fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=2:x=2";
    const takes = Array.from({ length: count }, (_, i) => start + i * step);
    const { seeks, at, apart } = Machine.seek_plan(times, json.format?.format_name ?? "", takes);
    const known = times ?? [];
    const from  = (f: number) => (at(f) > 0 ? ["-ss", at(f).toFixed(6)] : []);
    const hms   = (t: number) => new Date(Math.max(0, t) * 1000).toISOString().slice(11, 23);
    const out   = ["-frames:v", "1", "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "3", "pipe:1"];
    const fit   = "scale=" + w + ":" + h + ",setsar=1";
    const grid  = "tile=" + cols + "x" + rows + ":nb_frames=" + count + ":padding=" + GAP + ":margin=" + GAP + ":color=white";
    const sheet = async (stamp: boolean) => {
      const marks = (n: string, t: string) => (stamp ? ",drawtext=text='" + n + "'" + label + ":y=2,drawtext=text='" + t + "'" + label + ":y=h-th-4" : "");
      if (apart) {
        const shots: Buffer[] = [];
        for (const f of takes) {
          const one = await Machine.exec([ffmpeg, "-v", "error", ...from(f), "-i", file, "-map", "0:" + stream.index, "-vf", fit + marks(String(f), hms(known[f]).replaceAll(":", "\\:")), ...out], signal);
          if (one.code !== 0 || one.out.length === 0) {
            return one;
          }
          shots.push(one.out);
        }
        return Machine.exec([ffmpeg, "-v", "error", "-f", "image2pipe", "-c:v", "mjpeg", "-i", "pipe:0", "-vf", grid, ...out], signal, Buffer.concat(shots));
      }
      const first = seeks ? 0 : start;
      const which = "select='between(n," + first + "," + (end - start + first) + ")*not(mod(n-" + first + "," + step + "))',";
      const marked = marks("%{eif\\:n*" + step + "+" + start + "\\:d}", "%{pts\\:hms\\:" + at(start) + "}");
      return Machine.exec([ffmpeg, "-v", "error", ...from(start), "-i", file, "-map", "0:" + stream.index, "-vf", which + fit + marked + "," + grid, ...out], signal);
    };
    let made    = await sheet(true);
    let note    = "";
    if (made.code !== 0 && /drawtext|font/i.test(made.err)) {
      made = await sheet(false);
      note = "; this ffmpeg can't draw text, so they are unstamped: " + takes.map((f) => f + (times === null ? "" : " (" + hms(times[f]) + ")")).join(", ");
    }
    if (made.code !== 0 || made.out.length === 0) {
      return { text: about + "\nffmpeg: " + (made.err.trim() || "no frame in that range"), fail: true };
    }
    const range = "frames " + start + "-" + takes[count - 1] + (step > 1 ? " every " + step : "");
    const text  = about + "\nSheet: " + range + ", " + count + " frames in " + cols + "x" + rows + ", row by row" + note + ".";
    return { text, fail: false, imgs: [{ type: "image/jpeg", data: made.out.toString("base64") }] };
  }

  export async function video_probe(ffprobe: string, file: string, shown: string, signal: AbortSignal): Promise<{ json: Probe; stream: Stream } | Out> {
    const entries = "stream=index,codec_name,width,height,sample_aspect_ratio,avg_frame_rate,r_frame_rate,nb_frames,duration:stream_side_data=rotation:format=duration,format_name,start_time";
    const probe = await Machine.exec([ffprobe, "-v", "error", "-select_streams", "V:0", "-show_entries", entries, "-of", "json", file], signal);
    if (probe.code !== 0) {
      return { text: "ffprobe: " + probe.err.trim(), fail: true };
    }
    const json   = JSON.parse(probe.out.toString()) as Probe;
    const stream = json.streams?.[0];
    if (stream === undefined || !((stream.width ?? 0) > 0 && (stream.height ?? 0) > 0)) {
      return { text: "No video stream in " + shown + ".", fail: true };
    }
    return { json, stream };
  }

  export async function frame_times(ffprobe: string, file: string, index: number | undefined, zero: number, sec: boolean, s1: number, signal: AbortSignal): Promise<{ times: number[] | null; whole: boolean }> {
    const upto   = s1 === Infinity ? [] : ["-read_intervals", sec ? "%+" + (s1 + 1) : "%+#" + (Math.round(s1) + 1 + REORDER)];
    const packs  = await Machine.exec([ffprobe, "-v", "error", "-select_streams", String(index), ...upto, "-show_entries", "packet=pts_time", "-of", "csv=p=0", file], signal);
    const lines  = packs.out.toString().split("\n").filter((l) => l.trim() !== "");
    const read   = packs.code === 0 && lines.length > 0 && lines.every((l) => Number.isFinite(parseFloat(l)));
    const sorted = read ? lines.map((l) => parseFloat(l) - zero).sort((a, b) => a - b) : null;
    const whole  = upto.length === 0 || (sec ? sorted !== null && sorted[sorted.length - 1] < s1 + 0.5 : lines.length < Math.round(s1) + 1 + REORDER);
    const times  = sorted === null || whole ? sorted : sec ? sorted.filter((t) => t <= s1 + 0.5) : sorted.slice(0, sorted.length - REORDER);
    return { times, whole };
  }

  export function sheet_layout(count: number, w0: number, h0: number, side: number): { cols: number; rows: number; w: number; h: number } | string {
    const fits  = (c: number) => Math.min((side - GAP * (c + 1)) / (c * w0), (side - GAP * (Math.ceil(count / c) + 1)) / (Math.ceil(count / c) * h0));
    let cols    = 1;
    for (let c = 2; c <= count; c++) {
      cols = fits(c) > fits(cols) ? c : cols;
    }
    const rows  = Math.ceil(count / cols);
    const k     = Math.min(1, fits(cols));
    const [w, h] = [2 * Math.floor((w0 * k) / 2), 2 * Math.floor((h0 * k) / 2)];
    if (Math.min(w, h) < CELL) {
      return "max_side " + side + " is too small for " + count + " frames (each under " + CELL + " px): raise max_side or take fewer frames.";
    }
    return { cols, rows, w, h };
  }

  export function seek_plan(times: number[] | null, format: string, takes: number[]): { seeks: boolean; at: (f: number) => number; apart: boolean } {
    const seeks = times !== null && INDEXED.test(format);
    const known = times ?? [];
    const at    = (f: number) => (seeks && f > 0 ? (known[f - 1] + known[f]) / 2 : 0);
    const count = takes.length;
    const apart = seeks && count > 1 && (known[takes[count - 1]] - known[takes[0]]) / (count - 1) > SPARSE;
    return { seeks, at, apart };
  }

  // a frame rate as ffprobe gives it ("30000/1001"); 0 if none
  export function rate(text: unknown): number {
    const [a, b = 1] = String(text).split("/").map(Number);
    return a > 0 && b > 0 ? a / b : 0;
  }

  export async function exec(argv: string[], signal: AbortSignal, stdin?: Buffer): Promise<{ out: Buffer; err: string; code: number }> {
    const proc = Bun.spawn(argv, { stdin: stdin ?? "ignore", stdout: "pipe", stderr: "pipe", signal });
    const [out, err] = await Promise.all([new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text()]);
    return { out: Buffer.from(out), err, code: await proc.exited };
  }

  export function write(file: string, shown: string, content: string): Out {
    const was = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return { text: text_diff(shown, was, content), fail: false };
  }

  export function edit(cwd: string, edits: unknown): Out {
    const files = new Map<string, { shown: string; was: string; text: string }>();
    for (const [k, e] of listed(edits).entries()) {
      const file  = Machine.at(cwd, String(get(e, "path")));
      const known = files.get(file);
      const was   = known?.was ?? (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);
      const text  = known?.text ?? was ?? "";
      const old   = text_of(get(e, "old"));
      const count = old === "" ? 0 : text.split(old).length - 1;
      const why   = was === null ? "no such file" : count === 0 ? "old was not found" : count > 1 && get(e, "all") !== true ? "old matches " + count + " times; give more context, or all" : "";
      if (why !== "" || was === null) {
        return { text: "Edit " + (k + 1) + " (" + String(get(e, "path")) + "): " + why + ". No file was changed.", fail: true };
      }
      files.set(file, { shown: known?.shown ?? String(get(e, "path")), was, text: text.split(old).join(String(get(e, "new"))) });
    }
    if (files.size === 0) {
      return { text: "edits is empty: give a list of {path, old, new}.", fail: true };
    }
    for (const [file, f] of files) {
      fs.writeFileSync(file, f.text);
    }
    const diffs = [...files.values()].map((f) => text_diff(f.shown, f.was, f.text));
    return { text: diffs.join("\n"), fail: false };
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
    if (fs.statSync(file).size > SKILL_MOST) {
      return { text: file + " is over " + SKILL_MOST / 1024 + " KB.", fail: true };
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

function text_diff(file: string, was: string, now: string): string {
  const [a, b] = [text_lines(was), text_lines(now)];
  const ops = lines_diff(a, b);
  const at  : [number, number][] = [];
  let [i, j] = [0, 0];
  for (const op of ops) {
    at.push([i, j]);
    i += op.s === "+" ? 0 : 1;
    j += op.s === "-" ? 0 : 1;
  }
  const keys  = ops.flatMap((op, k) => (op.s === " " ? [] : [k]));
  const hunks : [number, number][] = [];
  for (const k of keys) {
    const top = hunks[hunks.length - 1];
    if (top !== undefined && k - top[1] <= 2 * CONTEXT) {
      top[1] = k + 1;
    } else {
      hunks.push([k, k + 1]);
    }
  }
  if (hunks.length === 0) {
    return file + " is unchanged.";
  }
  const out = clip();
  out.add("--- " + file + "\n+++ " + file);
  for (const [lo, hi] of hunks) {
    const a    = Math.max(0, lo - CONTEXT);
    const b    = Math.min(ops.length, hi + CONTEXT);
    const run  = ops.slice(a, b);
    const olds = run.filter((op) => op.s !== "+").length;
    const news = run.filter((op) => op.s !== "-").length;
    const head = "@@ -" + (at[a][0] + (olds === 0 ? 0 : 1)) + "," + olds + " +" + (at[a][1] + (news === 0 ? 0 : 1)) + "," + news + " @@";
    out.add("\n" + head + run.map((op) => "\n" + op.s + op.x.replace(/\n$/, "")).join(""));
  }
  return out.text();
}

function lines_diff(a: string[], b: string[]): Op[] {
  const [in_a, in_b] = [new Set(a), new Set(b)];
  const ia    = a.flatMap((x, i) => (in_b.has(x) ? [i] : []));
  const ib    = b.flatMap((x, j) => (in_a.has(x) ? [j] : []));
  const pairs = lines_match(ia.map((i) => a[i]), ib.map((j) => b[j]), [0, ia.length, 0, ib.length], []);
  const ops   : Op[] = [];
  let [i, j] = [0, 0];
  for (const [p, q] of pairs) {
    ops_push(ops, "-", a, i, ia[p]);
    ops_push(ops, "+", b, j, ib[q]);
    ops.push({ s: " ", x: a[ia[p]] });
    [i, j] = [ia[p] + 1, ib[q] + 1];
  }
  ops_push(ops, "-", a, i, a.length);
  return ops_push(ops, "+", b, j, b.length);
}

function ops_push(ops: Op[], s: Op["s"], xs: string[], i: number, j: number): Op[] {
  for (let k = i; k < j; k++) {
    ops.push({ s, x: xs[k] });
  }
  return ops;
}

function lines_match(a: string[], b: string[], box: Box, pairs: [number, number][]): [number, number][] {
  let [a0, a1, b0, b1] = box;
  let tail = 0;
  for (; a0 < a1 && b0 < b1 && a[a0] === b[b0]; a0++, b0++) {
    pairs.push([a0, b0]);
  }
  for (; a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]; a1--, b1--) {
    tail++;
  }
  if (a0 < a1 && b0 < b1) {
    const [x, u, y, v] = box_snake(a, b, [a0, a1, b0, b1]);
    lines_match(a, b, [a0, x, b0, y], pairs);
    for (let k = 0; k < u - x; k++) {
      pairs.push([x + k, y + k]);
    }
    lines_match(a, b, [u, a1, v, b1], pairs);
  }
  for (let k = 0; k < tail; k++) {
    pairs.push([a1 + k, b1 + k]);
  }
  return pairs;
}

function text_lines(text: string): string[] {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  return lines.map((l) => (l.endsWith("\n") ? l : l + "\n\\ No newline at end of file"));
}

function box_snake(a: string[], b: string[], [a0, a1, b0, b1]: Box): Box {
  const [n, m] = [a1 - a0, b1 - b0];
  const delta = n - m;
  const off   = n + m + 1;
  const vf    = new Int32Array(2 * off + 1);
  const vb    = new Int32Array(2 * off + 1);
  for (let d = 0; ; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && vf[off + k - 1] < vf[off + k + 1]) ? vf[off + k + 1] : vf[off + k - 1] + 1;
      const x0 = x;
      while (x < n && x - k < m && a[a0 + x] === b[b0 + x - k]) {
        x++;
      }
      vf[off + k] = x;
      const c = delta - k;
      if (delta % 2 !== 0 && Math.abs(c) < d && x + vb[off + c] >= n) {
        return [a0 + x0, a0 + x, b0 + x0 - k, b0 + x - k];
      }
    }
    for (let c = -d; c <= d; c += 2) {
      let x = c === -d || (c !== d && vb[off + c - 1] < vb[off + c + 1]) ? vb[off + c + 1] : vb[off + c - 1] + 1;
      const x0 = x;
      while (x < n && x - c < m && a[a1 - 1 - x] === b[b1 - 1 - x + c]) {
        x++;
      }
      vb[off + c] = x;
      const k = delta - c;
      if (delta % 2 === 0 && Math.abs(k) <= d && x + vf[off + k] >= n) {
        return [a1 - x, a1 - x0, b1 - x + c, b1 - x0 + c];
      }
    }
  }
}
