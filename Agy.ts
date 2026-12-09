import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { Subprocess } from "bun";
import { HOOK_NAME, type QueueBatch } from "./AgyHook.ts";
import { AskAI, type Ask, type Block, type End, type Event, type Img, type Media, type Say, type Try } from "./AskAI.ts";
import { Agent, BUSY, TOO_LONG, type Emit } from "./Agent.ts";
import { Harness } from "./Harness.ts";
import { Limit } from "./Limit.ts";
import { OpenAI } from "./OpenAI.ts";
import type { Listed } from "./Pick.ts";
import { live_push, type Live } from "./View.ts";
import * as config from "./Config.ts";
import { err_code, err_why } from "./Err.ts";
import { get, list, rec, str, text_of } from "./Json.ts";
import { Gone, json_rpc, Refused, type Msg, type Peer } from "./JsonRpc.ts";
import { Machine } from "./Machine.ts";
import * as Prompts from "./Prompts.ts";
import { VERSION } from "./Update.ts";

// the Google AI plan (google-sub, #202): Google's own Antigravity CLI as an
// ACP server (agy acp), one for each call, in a folder of its own that holds
// Ki's custom agent: Ki's system prompt, and of agy's tools only its web
// search; Ki's tools come in as Ki's MCP server. Its session is closed and
// its files deleted after the call

type Session = { peer: Peer; proc: Subprocess; id: string; dir: string; size: number; models: unknown; tier: string };

// Ki's MCP server, whose tools agy names mcp_ki_<name>
const MCP = "ki";

// agy adds this to an MCP tool's arguments: why it calls it; Ki's MCP
// server leaves it out (Tools.ts drop)
const SUMMARY = "toolSummary";

const AGENT = "ki";

// the images a tool returns, handed by Ki's MCP server to the live call its
// URL names (hand=, on that call's route only) and sent as a prompt of their
// own: agy keeps a tool result's image only up to about 10 KB, and puts a
// bigger one in a file the model never sees (#264); null: the call took none
export type Hand = {
  imgs  : (tool: string, imgs: Img[], signal: AbortSignal) => Promise<string | null>;
  media : (tool: string, media: Media[], signal: AbortSignal) => Promise<{ note: string } | { error: string } | null>;
};
const HANDS = new Map<string, { route: string; hand: Hand }>();

const AGY_MEDIA: ReadonlyMap<string, string> = new Map([
  ["video/mp4",       "mp4"],
  ["video/webm",      "webm"],
  ["audio/wav",       "wav"],
  ["audio/mpeg",      "mp3"],
  ["audio/ogg",       "ogg"],
  ["audio/mp4",       "m4a"],
  ["application/pdf", "pdf"],
]);

type Staged = { id: string; name: string; mimeType: string; path: string };

type Stage = {
  enqueue : (kind: "init" | "steer" | "tool", media: Media[], marker: string | null) => { items: Staged[]; failed: string[] };
  problem : () => string | null;
};

// how long the tool's result waits for agy to queue that prompt, so the
// model sees the images before it answers
const HAND_WAIT = 100;

// agy's tools Ki's agent keeps: web search only (#182), none for a call
// without searches; the three it may keep anyway are harmless (#202
// Decision 1)
const SEARCH = "search_web";
const OFF_TOOLS = ["manage_task", "list_resources", "read_resource"];

// a call agy says nothing of in this long is stuck: its agent file may name a
// tool it doesn't have; one quiet after that for IDLE, while none of Ki's
// tools runs for it, is given up
const FIRST = 180e3;
const IDLE = 1200e3;

const SIGN_IN = "google-sub is not signed in, or its sign-in expired: run `ki serve google login` on the server";

const SIGNED = ".ki-signed-in";

// the agent's prompt when Ki only reads agy's models or sign-in
const KI = "You are Ki.";

const QUOTA = /quota|rate.?limit|resource.?exhausted|usage limit|too many requests/i;

const WS = "[ \\t\\u00A0]";
const SPAN_PART = "\\d+(?:\\.\\d+)?(?:" + WS + "*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|[dhms]))(?![a-z])";
const SPAN = SPAN_PART + "(?:(?:" + WS + "*," + WS + "*|" + WS + "+and" + WS + "+|" + WS + "*)" + SPAN_PART + "){0,4}";
const ISO = "\\d{4}-\\d\\d-\\d\\dT[\\d:.]+(?:Z|[+-]\\d\\d:?\\d\\d)?";

// agy 1.5.21 delivers HTTP 429 ResourceExhausted as normal assistant text
// followed by end_turn (#249); match only its standalone single-line warning
const QUOTA_LINE = new RegExp(
  "^⚠[\\uFE0E\\uFE0F]?" + WS + "+"
  + "(?:(?:individual|model|account|daily|weekly|hourly|monthly|usage|plan|subscription)" + WS + "+)?"
  + "(?:quota" + WS + "+(?:reached|exceeded|exhausted)|usage" + WS + "+limit" + WS + "+reached)\\."
  + "(?:" + WS + "+please" + WS + "+upgrade\\b[^.\\n]*\\.)?"
  + "(?:" + WS + "+(?:"
  + "(?:(?:your" + WS + "+quota" + WS + "+will" + WS + "+|it" + WS + "+will" + WS + "+)?reset(?:s|ting)?" + WS + "+(?:(?:in|after)" + WS + "+" + SPAN + "|at" + WS + "+" + ISO + ")\\.?)"
  + "|(?:please" + WS + "+try" + WS + "+again" + WS + "+(?:in" + WS + "+" + SPAN + "|later)\\.?)"
  + "))?$",
  "i",
);
const QUOTA_CLAUSE = new RegExp("(?:please" + WS + "+upgrade|reset(?:s|ting)?|try" + WS + "+again)", "i");
const QUOTA_RESET_SPAN = new RegExp("(?:reset(?:s|ting)?|try" + WS + "+again)(?:" + WS + "+(?:in|after))?[: \\t\\u00A0]+(" + SPAN + ")", "i");
const QUOTA_ISO = new RegExp(ISO);
const QUOTA_MAX = 300;
const QUOTA_SCOPES = ["individual", "model", "account", "daily", "weekly", "hourly", "monthly", "usage", "plan", "subscription"];
const QUOTA_HEADS = [...QUOTA_SCOPES, "quota"];
const QUOTA_ENDINGS = ["reached.", "exceeded.", "exhausted."];
const QUOTA_CLAUSES = ["please upgrade", "your quota will reset", "it will reset", "reset", "please try again"];
const QUOTA_FIRST = /^(?:(?:individual|model|account|daily|weekly|hourly|monthly|usage|plan|subscription) )?(?:quota (?:reached|exceeded|exhausted)|usage limit reached)\.$/;

// agy's words for a sign-in it doesn't have, or has no longer
const SIGNED_OUT = /authentication required|unauthenticated|not (signed|logged) in|please (sign|log) in|(sign|log).?in (has )?expired|invalid_grant/i;

// what a call that went quiet or was stopped ends as
class Halted extends Error {}

const CLEANED = { done: false };

const OLD = 86400e3;

type Fence = { ch: string; len: number };

// a call's: released reply text (words), current line and markdown fence state,
// held tail that may still be a standalone terminal quota warning, open tool
// calls (searches: true), reasoning text (mind), whether it thinks, whether agy
// spoke, whether session/prompt is in flight, structured quota meta,
// per-step context-boundary tracking for untagged ACP usage_update events,
// and the notes put in tool results whose images were handed (Hand), each
// till the result that has it is shown
type Turn = {
  ask           : Ask;
  emit          : Emit;
  on            : (ev: Event) => void;
  acted         : { v: boolean };
  fresh         : () => void;
  tools         : Map<string, boolean>;
  words         : string;
  line          : string;
  fence         : Fence | null;
  held          : string;
  quota         : string | null;
  quota_say     : string;
  replies       : string[];
  mind          : string;
  thought       : boolean;
  spoke         : boolean;
  prompting     : boolean;
  step_at       : number;
  step_updates  : number;
  step_streamed : boolean;
  pending_used  : { used: number; len: number } | null;
  last_used     : number | null;
  last_at       : number;
  missed_step   : boolean;
  steered_at    : number | null;
  handed        : Set<string>;
};

function fence_open(line: string): Fence | null {
  const m = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line.replace(/\r$/, ""));
  if (m === null || (m[1][0] === "`" && m[2].includes("`"))) {
    return null;
  }
  return { ch: m[1][0], len: m[1].length };
}

function fence_close(line: string, fence: Fence): boolean {
  const m = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line.replace(/\r$/, ""));
  return m !== null && m[1][0] === fence.ch && m[1].length >= fence.len;
}

export namespace Agy {

  export function home(): string {
    return Harness.home("agy");
  }

  // the sign-in Ki saw last (ki serve google login, a call refused)
  export function signed(yes: boolean): void {
    const file = path.join(Agy.home(), SIGNED);
    if (yes) {
      fs.writeFileSync(file, "");
    } else {
      fs.rmSync(file, { force: true });
    }
  }

  // agy's state is all in its home; on Windows its profile and app data
  // are too, never the user's own Antigravity's
  export function env(): Record<string, string | undefined> {
    const home = Agy.home();
    if (process.platform !== "win32") {
      return { ...process.env, HOME: home };
    }
    const [local, roaming] = [path.join(home, "AppData", "Local"), path.join(home, "AppData", "Roaming")];
    fs.mkdirSync(local, { recursive: true });
    fs.mkdirSync(roaming, { recursive: true });
    return { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: local, APPDATA: roaming };
  }

  // a self-update agy put in its home's ~/.local/bin, which Ki never runs,
  // and the folders of calls a ki that ended left
  export function clean(): void {
    const home = Agy.home();
    fs.rmSync(path.join(home, ".local", "bin", process.platform === "win32" ? "agy.exe" : "agy"), { force: true });
    if (CLEANED.done) {
      return;
    }
    CLEANED.done = true;
    const calls = path.join(home, "calls");
    for (const dir of fs.existsSync(calls) ? fs.readdirSync(calls) : []) {
      const pid = Number(dir.split("-")[0]);
      if (!(pid > 0 && pid !== process.pid && Machine.alive(pid))) {
        fs.rmSync(path.join(calls, dir), { recursive: true, force: true });
      }
    }
  }

  // Ki's custom agent: agy's system prompt replaced by Ki's
  export function agent(system: string, search: boolean): string {
    const yaml = (list: string[]) => (list.length === 0 ? " []" : list.map((t) => "\n  - " + t).join(""));
    const tools = search ? [SEARCH] : [];
    const off = search ? OFF_TOOLS : [SEARCH, ...OFF_TOOLS];
    return "---\nname: " + AGENT + "\ndescription: Ki\nmainAgent: true\nsubagent: false\ntools:" + yaml(tools) + "\ndisabledTools:" + yaml(off) + "\n---\n" + system + "\n";
  }

  export function supports_media(model: string): boolean {
    return /^gemini-/i.test(model);
  }

  export function media_accept(model: string): string[] {
    return Agy.supports_media(model) ? [...AGY_MEDIA.keys()] : [];
  }

  export function hook_cmd(): string {
    const bun = /^bun(\.exe)?$/i.test(path.basename(process.execPath));
    const args = bun ? [process.execPath, path.join(import.meta.dir, "Cli.ts"), "agy-hook"] : [process.execPath, "agy-hook"];
    return process.platform === "win32"
      ? args.map((a) => '"' + a.replaceAll('"', '""') + '"').join(" ")
      : args.map((a) => "'" + a.replaceAll("'", "'\\''") + "'").join(" ");
  }

  export function authorized_path(file: string): string | null {
    try {
      const real = fs.realpathSync(file);
      const root = fs.realpathSync(config.DIR);
      const rel = path.relative(root, real);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        return null;
      }
      const segs = rel.split(path.sep);
      const ok = (segs[0] === "tmp" && segs[1] === "view" && segs.length === 3)
        || (segs[0] === "agents" && segs[2] === "docs" && segs[3] === "media" && segs.length === 5);
      if (!ok) {
        return null;
      }
      const stat = fs.statSync(real);
      return stat.isFile() && stat.size > 0 ? real : null;
    } catch {
      return null;
    }
  }

  export function stage(dir: string): Stage {
    const media_dir = path.join(dir, ".agents", "media");
    const files_dir = path.join(media_dir, "files");
    const queue_dir = path.join(media_dir, "queue");
    const error_log = path.join(media_dir, "error.log");
    let seq = 0;
    let next_id = 0;
    const enqueue: Stage["enqueue"] = (kind, media, marker) => {
      const seen = new Set<string>();
      const items: Staged[] = [];
      const failed: string[] = [];
      const batch_items: QueueBatch["items"] = [];
      for (const m of media) {
        const ext = AGY_MEDIA.get(m.type);
        if (ext === undefined || seen.has(m.path)) {
          continue;
        }
        seen.add(m.path);
        const real = Agy.authorized_path(m.path);
        if (real === null) {
          failed.push(m.name + ": unreadable or unauthorized media file");
          continue;
        }
        const id = "m" + (++next_id);
        const dst = path.join(files_dir, id + "." + ext);
        try {
          fs.mkdirSync(files_dir, { recursive: true, mode: 0o700 });
          try {
            fs.linkSync(real, dst);
          } catch (err) {
            const code = err_code(err);
            if (code === "EXDEV" || code === "EPERM" || code === "EACCES" || code === "ENOTSUP") {
              fs.copyFileSync(real, dst);
            } else {
              throw err;
            }
          }
          const uri = pathToFileURL(dst).href;
          items.push({ id, name: m.name, mimeType: m.type, path: m.path });
          batch_items.push({ id, mimeType: m.type, uri });
        } catch (err) {
          failed.push(m.name + ": " + err_why(err));
        }
      }
      if (batch_items.length > 0) {
        fs.mkdirSync(queue_dir, { recursive: true, mode: 0o700 });
        seq += 1;
        const batch: QueueBatch = { seq, kind, marker, items: batch_items };
        const tmp = path.join(queue_dir, ".tmp-" + crypto.randomUUID());
        fs.writeFileSync(tmp, JSON.stringify(batch));
        fs.renameSync(tmp, path.join(queue_dir, String(seq).padStart(6, "0") + ".json"));
      }
      return { items, failed };
    };
    const problem: Stage["problem"] = () => {
      const errs = fs.existsSync(error_log) ? fs.readFileSync(error_log, "utf8").trim() : "";
      if (errs !== "") {
        return errs.split("\n")[0];
      }
      const left = fs.existsSync(queue_dir) ? fs.readdirSync(queue_dir).filter((f) => /^\d+\.json$/.test(f)) : [];
      return left.length > 0 ? "PreInvocation hook did not claim " + left.length + " staged media batch" + (left.length === 1 ? "" : "es") : null;
    };
    return { enqueue, problem };
  }

  // agy for one call, started in a folder of its own with Ki's agent; till
  // it's up, halt (going quiet, a stop) ends it
  export async function start(system: string, search: boolean, heard: (m: Msg) => void, say?: (text: string) => void, halt: Promise<never> = new Promise(() => {}), hooks = false): Promise<Session> {
    const bin = await Harness.bin("agy", say);
    Agy.clean();
    const dir = path.join(Agy.home(), "calls", process.pid + "-" + crypto.randomUUID());
    fs.mkdirSync(path.join(dir, ".agents", "agents"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, ".agents", "agents", AGENT + ".md"), Agy.agent(system, search));
    if (hooks) {
      fs.writeFileSync(path.join(dir, ".agents", "hooks.json"), JSON.stringify({
        [HOOK_NAME]: {
          PreInvocation: [{ type: "command", command: Agy.hook_cmd(), timeout: 10 }],
        },
      }, null, 2));
    }
    const proc = Bun.spawn([bin, "acp", "--process-per-session", "--dangerously-skip-permissions", "--disable-telemetry", "--agent", AGENT], { cwd: dir, env: Agy.env(), stdin: "pipe", stdout: "pipe", stderr: "ignore", windowsHide: true });
    const s: Session = { peer: json_rpc(proc, (m) => {
      const u = get(m.params, "update");
      if (get(u, "sessionUpdate") === "usage_update") {
        s.size = Number(get(u, "size")) || s.size;
      }
      heard(m);
    }, (m) => Agy.answer(m), { jsonrpc: "2.0" }), proc, id: "", dir, size: 0, models: null, tier: "" };
    try {
      await Promise.race([s.peer.call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "ki", title: "Ki", version: VERSION } }), halt]);
      return s;
    } catch (err) {
      await Agy.close(s);
      throw err;
    }
  }

  // Ki's MCP server for a call: its tools named as agy names them, agy's
  // toolSummary left out, their images handed to the call (Hand)
  export function mcp(server: string, hand: string, model: string): string {
    return server + "?" + new URLSearchParams({ prefix: "mcp_" + MCP + "_", drop: SUMMARY, hand, vendor: "google-sub", model }).toString();
  }

  export function hand(key: string, route: string): Hand | undefined {
    const h = HANDS.get(key);
    return h?.route === route ? h.hand : undefined;
  }

  // and its session, with Ki's tools if it has a server (Agy.mcp)
  export async function open(system: string, server: string, search: boolean, heard: (m: Msg) => void, say?: (text: string) => void, halt?: Promise<never>, hooks = false): Promise<Session> {
    const s = await Agy.start(system, search, heard, say, halt, hooks);
    try {
      const mcpServers = server === "" ? [] : [{ type: "http", name: MCP, url: server, headers: [] }];
      const made = await Promise.race([s.peer.call<unknown>("session/new", { cwd: s.dir, mcpServers }), halt ?? new Promise<never>(() => {})]);
      return Object.assign(s, { id: str(get(made, "sessionId")) ?? "", models: made, tier: text_of(get(get(get(get(made, "_meta"), "antigravity"), "tier"), "name")) });
    } catch (err) {
      await Agy.close(s);
      throw err instanceof Refused && SIGNED_OUT.test(err.message) ? new Refused(SIGN_IN) : err;
    }
  }

  // the session closed, agy ended (killed, if it won't end), and what it
  // kept of the session deleted, with the logs and other leavings of its
  // runs a day old
  export async function close(s: Session): Promise<void> {
    if (s.id !== "") {
      await Promise.race([s.peer.call("session/close", { sessionId: s.id }).catch(() => {}), Bun.sleep(5e3)]);
    }
    s.proc.kill();
    if (!await Promise.race([s.proc.exited.then(() => true), Bun.sleep(5e3).then(() => false)])) {
      s.proc.kill("SIGKILL");
      await Promise.race([s.proc.exited, Bun.sleep(5e3)]);
    }
    await Promise.race([s.peer.exited, Bun.sleep(5e3)]);
    const state = path.join(Agy.home(), ".gemini", "antigravity-cli");
    for (const sub of ["conversations", "brain", "implicit", "log", "crashes"]) {
      const at = path.join(state, sub);
      for (const f of fs.existsSync(at) ? fs.readdirSync(at) : []) {
        const old = (fs.statSync(path.join(at, f), { throwIfNoEntry: false })?.mtimeMs ?? Infinity) < Date.now() - OLD;
        if ((s.id !== "" && f.startsWith(s.id)) || old) {
          fs.rmSync(path.join(at, f), { recursive: true, force: true });
        }
      }
    }
    fs.rmSync(s.dir, { recursive: true, force: true });
  }

  // agy asks Ki for no permission (--dangerously-skip-permissions) and may
  // use none of the client's own tools; anything it asks is declined
  export function answer(m: Msg): Promise<unknown> {
    return Promise.reject(new Error("Ki declines " + String(m.method)));
  }

  export function ask(ask: Ask, on: (ev: Event) => void): Try {
    const end = AskAI.end("");
    const abort = new AbortController();
    const limit = Limit.make(ask, on, abort.signal);
    const steer = { wake: () => {} };
    const wake = () => {
      limit.poke();
      steer.wake();
    };
    const stop = () => {
      end.text = "stopped";
      abort.abort();
    };
    const done = Agy.run(ask, on, abort.signal, limit, steer).then(
      (out) => abort.signal.aborted || Object.assign(end, out),
      (err: unknown) => (end.text ||= err_why(err)),
    ).then(() => {
      end.ok = end.ok && !abort.signal.aborted;
      return end;
    });
    return { wake, stop, done };
  }

  export async function run(ask: Ask, on: (ev: Event) => void, signal: AbortSignal, limit: Limit, steer: { wake: () => void }): Promise<Partial<End>> {
    if (!config.config_usable().includes("google-sub")) {
      return { text: SIGN_IN, stop: "down", off: true };
    }
    let seen: Live[] = [];
    const emit: Emit = (kind, text, fresh, at) => {
      if (signal.aborted) {
        return;
      }
      live_push(seen, kind, text, fresh, at);
      on({ $: "Delta", kind, text, fresh, at });
    };
    // what a session did, for the next one after a limit's wait: it goes on
    // from there, and runs no tool again (AskAI.handoff)
    const done: Array<Extract<Event, { $: "Entry" }> | Say> = [];
    const started = new Set<string>();
    const turn = ask.steer !== undefined;
    const log = (ev: Event) => {
      if (ev.$ === "Start") {
        started.add(ev.of);
      } else if (turn && ev.$ === "Entry" && (ev.kind === "reply" || ev.kind === "tool" || ev.kind === "echo")) {
        done.push(ev);
      }
      on(ev);
    };
    const steered = (say: Say) => {
      if (turn) {
        done.push(say);
      }
    };
    const acted = { v: false };
    const say = await AskAI.steered(ask);
    const keep = (b: Block) => b.text !== "" || (b.imgs?.length ?? 0) > 0 || (b.media?.length ?? 0) > 0;
    const base = ask.blocks.filter(keep);
    const extra_init = [...(ask.handoff ?? []), ...(say === null ? [] : [{ text: say.text, mark: false, imgs: say.imgs, ...(say.media === undefined ? {} : { media: say.media }) }])].filter(keep);
    let ended_ok = false;
    let fail_why = "";
    try {
      for (;;) {
        if (signal.aborted) {
          return {};
        }
        const extra = [...extra_init, ...AskAI.handoff(done, started).filter(keep)];
        const got = await Agy.call(ask, base, extra, emit, log, signal, acted, () => (seen = []), steer, steered);
        if (got.limit === undefined) {
          ended_ok = got.ok === true;
          fail_why = got.text ?? got.why ?? "";
          return { ...got, acted: acted.v };
        }
        limit.n += 1;
        const off = await Limit.hit(limit, got.limit.until, acted.v, got.limit.why, true);
        if (off !== null) {
          fail_why = off.say;
          return { text: off.say, why: off.why, stop: "down", off: true, acted: acted.v, until: off.until, limits: off.limits, cap: "usage" };
        }
        seen = [];
      }
    } catch (err) {
      fail_why = err_why(err);
      throw err;
    } finally {
      if (signal.aborted) {
        Agent.fail("stopped", seen).entries.forEach((e) => on({ $: "Entry", ...e }));
      } else if (!ended_ok && seen.length > 0) {
        Agent.fail(fail_why || "failed", seen).entries.forEach((e) => on({ $: "Entry", ...e }));
      }
    }
  }

  // one session: Ki's view as its prompt, at the model and thinking level
  // picked; quiet too long (Ki's tools running aside) or stopped, at any
  // step from agy's start on, it ends
  export async function call(ask: Ask, blocks: Block[], extra: Block[], emit: Emit, on: (ev: Event) => void, signal: AbortSignal, acted: { v: boolean }, fresh: () => void, steer: { wake: () => void }, steered: (say: Say) => void): Promise<Partial<End> & { limit?: { until: number | null; why: string } }> {
    const start_at = ask.context?.at() ?? 0;
    const t: Turn = { ask, emit, on, acted, fresh, tools: new Map(), words: "", line: "", fence: null, held: "", quota: null, quota_say: "", replies: [], mind: "", thought: false, spoke: false, prompting: false, step_at: start_at, step_updates: 0, step_streamed: false, pending_used: null, last_used: null, last_at: start_at, missed_step: false, steered_at: null, handed: new Set() };
    let timer: Timer | undefined;
    let why: "quiet" | "stop" | null = null;
    let closed = false;
    const draining_job: { p: Promise<void> | null } = { p: null };
    let halt = (_: "quiet" | "stop") => {};
    const halted = new Promise<never>((_, fail) => (halt = (w) => {
      why ??= w;
      fail(new Halted(w));
    }));
    halted.catch(() => {});
    const arm = (ms: number) => {
      clearTimeout(timer);
      // (agy says nothing while one of Ki's tools runs for it)
      const running = [...t.tools.values()].some((search) => !search);
      timer = running ? undefined : setTimeout(() => halt("quiet"), ms);
    };
    arm(FIRST);
    const stop = () => halt("stop");
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) {
      stop();
    }
    const media_ok = Agy.supports_media(ask.model);
    const eligible = (m: Media) => media_ok && AGY_MEDIA.has(m.type);
    const max = Math.max(0, blocks.length - 1);
    const img = blocks.findIndex((b) => (b.imgs?.length ?? 0) > 0 || (b.media ?? []).some(eligible));
    const split = img < 0 ? max : Math.min(img, max);
    const prefix = blocks.slice(0, split).map((b) => b.text).join("");
    const tail = [...blocks.slice(split), ...extra];
    const system = prefix === "" ? OpenAI.system(ask) : OpenAI.system(ask) + "\n\n" + prefix;
    const key = crypto.randomUUID();
    let s: Session | null = null;
    try {
      s = await Agy.open(system, ask.server === "" ? "" : Agy.mcp(ask.server, key, ask.model), ask.searches, (m) => {
        Agy.update(t, m);
        arm(IDLE);
      }, undefined, halted, media_ok);
      const stage = media_ok ? Agy.stage(s.dir) : null;
      const id = s.id;
      const peer = s.peer;
      const set = (configId: string, value: string) => Promise.race([peer.call<unknown>("session/set_config_option", { sessionId: id, configId, value }), halted]);
      const options = await set("model", ask.model);
      if (ask.effort !== "") {
        await set("thought_level", Agy.level(options, ask.effort));
      }
      t.prompting = true;
      let seq = 0;
      let draining = false;
      let again = false;
      let latest_got: { seq: number; got: unknown } | null = null;
      const active = new Set<Promise<unknown>>();
      let resolve_turn = (_: unknown) => {};
      let reject_turn = (_: unknown) => {};
      const finished = new Promise<unknown>((ok, fail) => {
        resolve_turn = ok;
        reject_turn = fail;
      });
      finished.catch(() => {});
      const done_with = (got: unknown) => {
        if (closed) {
          return;
        }
        closed = true;
        t.prompting = false;
        steer.wake = () => {};
        resolve_turn(got);
      };
      const fail_with = (err: unknown) => {
        if (closed) {
          return;
        }
        closed = true;
        t.prompting = false;
        steer.wake = () => {};
        reject_turn(err);
      };
      const supersede = (got: unknown) => {
        Agy.used(ask, got);
        t.quota ??= Agy.quota_meta(got);
      };
      const send = (payload: Block[]) => {
        if (latest_got !== null) {
          supersede(latest_got.got);
          latest_got = null;
        }
        const my = ++seq;
        const p = peer.call<unknown>("session/prompt", { sessionId: id, prompt: Agy.prompt(payload) });
        active.add(p);
        p.then(
          (got) => {
            active.delete(p);
            if (closed) {
              return;
            }
            if (my < seq) {
              supersede(got);
              return;
            }
            if (draining) {
              latest_got = { seq: my, got };
              return;
            }
            done_with(got);
          },
          (err: unknown) => {
            active.delete(p);
            if (closed || why !== null) {
              return;
            }
            fail_with(err);
          },
        );
      };
      const drain = async () => {
        const steer_in = ask.steer;
        if (draining || closed || why !== null || steer_in === undefined || !steer_in.pending()) {
          return;
        }
        draining = true;
        try {
          while (!closed && why === null && steer_in.pending()) {
            again = false;
            const say = await AskAI.steered(ask);
            if (say === null) {
              if (!again) {
                break;
              }
              continue;
            }
            steered(say);
            if (closed || why !== null) {
              break;
            }
            t.steered_at = ask.context?.at() ?? t.step_at;
            const steer_media = (say.media ?? []).filter(eligible);
            let steer_text = say.text;
            if (stage !== null && steer_media.length > 0) {
              const marker = "ki-media-" + crypto.randomUUID().slice(0, 12);
              const staged = stage.enqueue("steer", steer_media, marker);
              if (staged.failed.length > 0) {
                console.error("google-sub: steer media stage failed: " + staged.failed.join("; "));
              }
              if (staged.items.length > 0) {
                const ref = "[Attached media (" + marker + "): " + staged.items.map((i) => i.id + " (" + i.name + ", " + i.mimeType + ")").join(", ") + "]";
                steer_text = steer_text === "" ? ref : steer_text + "\n" + ref;
              }
            }
            send([{ text: steer_text, mark: false, imgs: say.imgs }]);
            arm(IDLE);
          }
        } catch (err) {
          fail_with(err);
        } finally {
          draining = false;
          if (!closed && why === null) {
            if (latest_got !== null && latest_got.seq === seq) {
              const got = latest_got.got;
              latest_got = null;
              done_with(got);
            } else if (again || steer_in.pending()) {
              run_drain();
            }
          }
        }
      };
      const run_drain = () => {
        const p = drain().finally(() => {
          if (draining_job.p === p) {
            draining_job.p = null;
          }
        });
        draining_job.p = p;
      };
      const kick = () => {
        if (closed || why !== null) {
          return;
        }
        if (draining) {
          again = true;
        } else {
          run_drain();
        }
      };
      // (sent alongside the prompt as a steer is: agy takes it before the
      // model's next step)
      const hand: Hand = {
        imgs: async (tool, imgs, call_signal) => {
          if (closed || why !== null || call_signal.aborted) {
            return null;
          }
          const images = imgs.length === 1 ? "an image" : imgs.length + " images";
          const mark = crypto.randomUUID().slice(0, 8);
          send([{ text: Prompts.prompt("tool-images", { tool, images, mark }), mark: false, imgs }]);
          await Promise.race([Machine.nap(HAND_WAIT, call_signal), finished, halted]).catch(() => {});
          const note = Prompts.prompt("tool-images-next", { images, mark });
          t.handed.add(note);
          return note;
        },
        media: (_tool, items, call_signal) => {
          if (closed || why !== null || call_signal.aborted || stage === null) {
            return Promise.resolve({ error: "google-sub session is not accepting media." });
          }
          const staged = stage.enqueue("tool", items, null);
          if (staged.failed.length > 0 || staged.items.length === 0) {
            return Promise.resolve({ error: "Failed to stage media: " + (staged.failed.join("; ") || "unsupported media format") });
          }
          const note = "Attached media: " + staged.items.map((i) => i.id + " (" + i.name + ", " + i.mimeType + ")").join(", ") + ".";
          t.handed.add(note);
          return Promise.resolve({ note });
        },
      };
      if (ask.server !== "") {
        HANDS.set(key, { route: new URL(ask.server).pathname, hand });
      }
      const init_media = stage === null ? [] : tail.flatMap((b) => (b.media ?? []).filter(eligible));
      let init_tail = tail;
      if (stage !== null && init_media.length > 0) {
        const staged = stage.enqueue("init", init_media, null);
        if (staged.failed.length > 0) {
          console.error("google-sub: init media stage failed: " + staged.failed.join("; "));
        }
        const by_path = new Map(staged.items.map((i) => [i.path, i]));
        const used_paths = new Set<string>();
        init_tail = tail.map((b) => {
          const mine = (b.media ?? []).flatMap((m) => {
            if (used_paths.has(m.path)) {
              return [];
            }
            const hit = by_path.get(m.path);
            if (hit === undefined) {
              return [];
            }
            used_paths.add(m.path);
            return [hit];
          });
          if (mine.length === 0) {
            return b;
          }
          const ref = "[Attached media: " + mine.map((i) => i.id + " (" + i.name + ", " + i.mimeType + ")").join(", ") + "]";
          return { ...b, text: b.text === "" ? ref : b.text + "\n" + ref };
        });
      }
      send(init_tail);
      steer.wake = kick;
      if (ask.steer?.pending() === true) {
        kick();
      }
      const got = await Promise.race([finished, halted]).catch(async (err: unknown) => {
        closed = true;
        t.prompting = false;
        steer.wake = () => {};
        if (err instanceof Halted) {
          peer.notify("session/cancel", { sessionId: id });
          await Promise.race([Promise.allSettled([...active]), Bun.sleep(5e3)]);
        }
        throw err;
      });
      t.prompting = false;
      steer.wake = () => {};
      Agy.used(ask, got);
      const stopped = str(get(got, "stopReason"));
      if (stopped === "end_turn") {
        const held = t.held;
        const warned = Agy.quota_warning(held);
        const combined = t.quota !== null && held !== "" ? Agy.quota_warning(held + t.quota_say) : null;
        const quota = t.quota ?? Agy.quota_meta(got) ?? warned;
        if (quota !== null) {
          t.held = "";
          if (held !== "" && warned === null && combined === null) {
            Agy.emit_text(t, held);
          }
          if (t.words.trim() !== "") {
            Agy.flush_mind(t);
            Agy.flush(t);
          }
          const why = warned ?? combined ?? Agy.quota_warning(t.quota_say) ?? quota;
          const until = Agy.reset(why) ?? Agy.reset(t.quota_say) ?? Agy.reset(held);
          if (ask.patient !== true) {
            console.error("google-sub: " + why.slice(0, 300));
          }
          return { limit: { until, why } };
        }
        if (held !== "") {
          t.held = "";
          Agy.emit_text(t, held);
        }
        Agy.flush_mind(t);
        Agy.flush(t);
        const problem = stage?.problem() ?? null;
        if (problem !== null) {
          console.error("google-sub: " + problem);
          return { text: "google-sub media delivery failed: " + problem, why: problem, stop: "fail" };
        }
        return { ok: true, text: t.replies.join("\n\n") };
      }
      return stopped === "cancelled" ? {} : { text: "Antigravity CLI stopped: " + text_of(stopped, "no reason given"), why: "stopReason " + text_of(stopped), stop: "down" };
    } catch (err) {
      if (why === "stop") {
        return {};
      }
      if (why === "quiet") {
        return { text: t.spoke ? BUSY : "Antigravity CLI gave no word in " + FIRST / 60e3 + " minutes: Ki's agent file may name a tool it doesn't have", why: "agy was quiet", stop: "down", off: true };
      }
      return Agy.failed(ask, err);
    } finally {
      HANDS.delete(key);
      closed = true;
      t.prompting = false;
      steer.wake = () => {};
      if (draining_job.p !== null) {
        await draining_job.p;
      }
      if (t.held !== "" && t.quota === null && Agy.quota_warning(t.held) === null) {
        const held = t.held;
        t.held = "";
        Agy.emit_text(t, held);
      }
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (s !== null) {
        await Agy.close(s);
      }
    }
  }

  // the value of a thinking level the model offers, by agy's name for it
  // (Agy.models) or its value
  export function level(options: unknown, effort: string): string {
    const levels = list(get(list(get(options, "configOptions")).find((o) => get(o, "id") === "thought_level"), "options"));
    return text_of(get(levels.find((o) => get(o, "name") === effort), "value"), effort);
  }

  // what a call that failed ends as: a quota or rate limit's wait, a sign-in
  // gone, a prompt too long
  export function failed(ask: Ask, err: unknown): Partial<End> & { limit?: { until: number | null; why: string } } {
    const why = err_why(err);
    if (ask.patient !== true) {
      console.error("google-sub: " + why.slice(0, 300));
    }
    if (err instanceof Refused && QUOTA.test(why)) {
      return { limit: { until: Agy.reset(why), why } };
    }
    if (err instanceof Refused && (why === SIGN_IN || SIGNED_OUT.test(why))) {
      Agy.signed(false);
      return { text: SIGN_IN, why, stop: "down", off: true };
    }
    return { text: err instanceof Gone ? BUSY : Agent.said(why), why, stop: "down", long: TOO_LONG.test(why) };
  }

  // when a limit's message says it resets (ms since 1970): after a span
  // (1h2m3s, 30s, 5 minutes) or at a time; null: it doesn't say
  export function reset(why: string, now = Date.now()): number | null {
    const span = QUOTA_RESET_SPAN.exec(why)?.[1] ?? "";
    const UNIT: Record<string, number> = { d: 86400e3, h: 3600e3, m: 60e3, s: 1e3 };
    const ms = [...span.toLowerCase().matchAll(/([\d.]+)[ \t\u00A0]*([dhms])/g)].reduce((sum, m) => sum + Number(m[1]) * UNIT[m[2]], 0);
    if (ms > 0 && Number.isSafeInteger(Math.round(now + ms))) {
      return now + ms;
    }
    const at = Date.parse(QUOTA_ISO.exec(why)?.[0] ?? "");
    return at > now ? at : null;
  }

  export function quota_meta(x: unknown): string | null {
    const meta = get(x, "_meta");
    const bags = [meta, get(meta, "antigravity"), get(meta, "error"), get(x, "error")].filter(rec);
    for (const bag of bags) {
      const code = bag.code ?? bag.status ?? bag.statusCode ?? bag.httpStatus;
      const reason = [bag.message, bag.reason, bag.error, bag.status, bag.code, bag.type].map((v) => text_of(v)).filter((v) => v !== "");
      const flagged = code === 429 || bag.quotaReached === true || bag.resourceExhausted === true || reason.some((v) => QUOTA.test(v));
      if (flagged) {
        return reason.find((v) => QUOTA.test(v)) ?? reason[0] ?? "quota reached";
      }
    }
    return null;
  }

  export function quota_line(text: string): string | null {
    if (text.length > QUOTA_MAX || !QUOTA_LINE.test(text) || !QUOTA_CLAUSE.test(text)) {
      return null;
    }
    return text.replace(/^⚠[\uFE0E\uFE0F]?[ \t\u00A0]+/, "");
  }

  export function quota_warning(text: string): string | null {
    const lines = text.trimEnd().split(/\r\n|[\r\n]/).map((line) => line.trimEnd()).filter(Boolean);
    const warnings = lines.map(Agy.quota_line);
    return warnings.includes(null) ? null : warnings.at(-1) ?? null;
  }

  export function may_be_quota_tail(tail: string): boolean {
    const lines = tail.split(/\r\n|[\r\n]/);
    const line = lines.pop() ?? "";
    const complete = lines.map((s) => s.trimEnd()).filter(Boolean);
    if (complete.some((s) => Agy.quota_line(s) === null)) {
      return false;
    }
    if (line === "" || (complete.length > 0 && line.trim() === "")) {
      return true;
    }
    if (!line.startsWith("⚠") || line.length > QUOTA_MAX) {
      return false;
    }
    let body = line.slice(1);
    if (body === "") {
      return true;
    }
    if (body[0] === "\uFE0E" || body[0] === "\uFE0F") {
      body = body.slice(1);
      if (body === "") {
        return true;
      }
    }
    if (!/^[ \t\u00A0]/.test(body)) {
      return false;
    }
    body = body.replace(/^[ \t\u00A0]+/, "");
    if (body === "") {
      return true;
    }
    const low = body.toLowerCase();
    const dot = low.indexOf(".");
    const head = (dot < 0 ? low : low.slice(0, dot + 1)).replace(/[ \t\u00A0]+/g, " ");
    if (dot < 0) {
      const words = head.split(" ");
      if (words.length === 1) {
        return QUOTA_HEADS.some((w) => w.startsWith(words[0]));
      }
      const has_scope = QUOTA_SCOPES.includes(words[0]) && !(words[0] === "usage" && (words[1] === "" || "limit".startsWith(words[1])));
      if (!has_scope && !QUOTA_HEADS.includes(words[0])) {
        return false;
      }
      const r = has_scope ? words.slice(1) : words;
      if (r[0] === "quota") {
        return r.length === 2 ? QUOTA_ENDINGS.some((e) => e.startsWith(r[1])) : r.length === 3 && r[2] === "" && QUOTA_ENDINGS.includes(r[1]);
      }
      if (r[0] === "usage") {
        if (r.length === 2) {
          return "limit".startsWith(r[1]);
        }
        return r[1] === "limit" && (r.length === 3 ? "reached.".startsWith(r[2]) : r.length === 4 && r[3] === "" && r[2] === "reached.");
      }
      return r.length === 1 && ("quota".startsWith(r[0]) || "usage".startsWith(r[0]));
    }
    if (!QUOTA_FIRST.test(head.trimEnd())) {
      return false;
    }
    const rest = low.slice(dot + 1).replace(/^[ \t\u00A0]+/, "").replace(/[ \t\u00A0]+/g, " ");
    return rest === "" || QUOTA_CLAUSES.some((c) => rest.startsWith(c) || c.startsWith(rest));
  }

  export function prompt(blocks: Block[]): unknown[] {
    return blocks.flatMap((b) => [
      ...(b.text === "" ? [] : [{ type: "text", text: b.text }]),
      ...(b.imgs ?? []).map((img) => ({ type: "image", mimeType: img.type, data: img.data })),
    ]);
  }

  // prompt-result usage aggregates across the turn's tool loop, not live
  // context occupancy: log it for diagnostics only (#248)
  export function used(ask: Ask, result: unknown): void {
    const u = get(result, "usage");
    if (rec(u)) {
      Agent.log_cache(ask, Number(u.cachedReadTokens) || 0, Number(u.cachedWriteTokens) || 0, Number(u.inputTokens) || 0);
    }
  }

  export function min_growth(bytes: number): number {
    return bytes <= 0 ? 0 : bytes < 4096 ? 1 : Math.floor(bytes / 16);
  }

  export function record_used(t: Turn, used: number, at: number): boolean {
    if (t.missed_step) {
      return false;
    }
    if (t.last_used !== null) {
      if (at < t.last_at) {
        return false;
      }
      if (at === t.last_at) {
        if (used <= t.last_used) {
          return false;
        }
      } else {
        const delta = t.ask.context?.bytes(t.last_at, at) ?? 0;
        if (used <= t.last_used || used - t.last_used < Agy.min_growth(delta)) {
          return false;
        }
      }
    } else if (at > t.step_at) {
      const delta = t.ask.context?.bytes(t.step_at, at) ?? 0;
      if (used < Agy.min_growth(delta)) {
        return false;
      }
    }
    t.last_used = used;
    t.last_at = at;
    t.step_updates += 1;
    t.ask.used?.(used, at);
    return true;
  }

  export function emit_text(t: Turn, s: string): void {
    if (t.words === "") {
      s = s.replace(/^[\r\n]+/, "");
    }
    if (s === "") {
      return;
    }
    if (t.thought) {
      Agy.flush_mind(t);
    }
    t.words += s;
    t.step_streamed = true;
    let rest = s;
    for (let nl = rest.indexOf("\n"); nl >= 0; nl = rest.indexOf("\n")) {
      const full = t.line + rest.slice(0, nl);
      t.line = "";
      t.fence = t.fence === null ? fence_open(full) : fence_close(full, t.fence) ? null : t.fence;
      rest = rest.slice(nl + 1);
    }
    t.line += rest;
    t.emit("reply", s);
  }

  export function feed(t: Turn, chunk: string): void {
    let rest = t.held + chunk;
    t.held = "";
    while (rest.length > 0) {
      const can_hold = t.fence === null && (
        t.line === ""
          ? Agy.may_be_quota_tail(rest)
          : fence_open(t.line) === null && /^[\r\n]/.test(rest) && Agy.may_be_quota_tail(rest)
      );
      if (can_hold) {
        t.held = rest;
        return;
      }
      if (t.fence !== null || (t.line !== "" && fence_open(t.line) !== null) || /^[\r\n]/.test(rest)) {
        const nl = rest.indexOf("\n");
        const take = nl < 0 ? rest.length : nl + 1;
        Agy.emit_text(t, rest.slice(0, take));
        rest = rest.slice(take);
        continue;
      }
      const br = rest.search(/[\r\n]/);
      const take = br < 0 ? rest.length : br;
      Agy.emit_text(t, rest.slice(0, take));
      rest = rest.slice(take);
    }
  }

  // the reasoning since the last reply or tool call, logged so it stays in
  // the chat once thinking finishes (only when Show thinking is on, #206)
  export function flush_mind(t: Turn): void {
    const text = t.mind.trim();
    t.mind = "";
    t.thought = false;
    if (text !== "") {
      t.on({ $: "Entry", kind: "mind", text });
      t.fresh();
    }
  }

  // the reply since the last tool call, logged as one entry
  export function flush(t: Turn): void {
    const raw = t.words;
    const text = raw.trim();
    t.words = "";
    t.line = "";
    t.fence = null;
    if (text !== "") {
      t.replies.push(text);
      t.on({ $: "Entry", kind: "reply", text });
      t.fresh();
    }
    const after = t.ask.context?.at() ?? t.step_at;
    const pending = t.pending_used;
    t.pending_used = null;
    t.step_streamed = false;
    if (pending !== null && raw.trimEnd().length <= pending.len) {
      Agy.record_used(t, pending.used, after);
    }
  }

  export function release_held(t: Turn): void {
    if (t.held !== "" && Agy.quota_warning(t.held) === null) {
      const held = t.held;
      t.held = "";
      Agy.emit_text(t, held);
    }
  }

  export function reset_step(t: Turn, missed: boolean): void {
    if (missed && t.step_updates === 0) {
      t.missed_step = true;
    }
    t.step_at = t.ask.context?.at() ?? t.step_at;
    t.step_updates = 0;
    t.step_streamed = false;
    t.pending_used = null;
    t.steered_at = null;
  }

  // what a session update shows: replies and thoughts as they stream (the
  // thoughts' text only with Show thinking on: agy sends them all the same,
  // its only sign that it thinks, #206), searches and Ki's tool calls
  export function update(t: Turn, m: Msg): void {
    const u = get(m.params, "update");
    const content = get(u, "content");
    t.spoke = true;
    switch (get(u, "sessionUpdate")) {
      case "usage_update": {
        if (!t.prompting) {
          return;
        }
        const used = get(u, "used");
        if (typeof used === "number" && Number.isFinite(used) && used > 0) {
          if (t.step_streamed && t.steered_at !== null) {
            if (t.step_updates === 0) {
              Agy.record_used(t, used, t.step_at);
              Agy.release_held(t);
              t.pending_used = null;
              Agy.flush(t);
              Agy.reset_step(t, false);
            } else {
              Agy.release_held(t);
              t.pending_used = null;
              Agy.flush(t);
              Agy.reset_step(t, false);
              Agy.record_used(t, used, t.step_at);
            }
          } else if (t.step_streamed) {
            t.pending_used = { used, len: t.words.length + t.held.length };
          } else {
            Agy.record_used(t, used, t.step_at);
          }
        }
        return;
      }
      case "agent_message_chunk": {
        const meta = Agy.quota_meta(u) ?? Agy.quota_meta(content) ?? Agy.quota_meta(m.params);
        const text = text_of(get(content, "text"));
        if (meta !== null || t.quota !== null) {
          t.quota ??= meta;
          t.quota_say += text;
          return;
        }
        Agy.feed(t, text);
        return;
      }
      case "agent_thought_chunk": {
        if (t.words !== "" || t.held !== "") {
          Agy.release_held(t);
          if (t.steered_at !== null) {
            const pending = t.pending_used;
            t.pending_used = null;
            if (pending !== null && t.step_updates === 0) {
              Agy.record_used(t, pending.used, t.step_at);
            }
          }
          Agy.flush(t);
          Agy.reset_step(t, true);
        }
        if (!t.thought) {
          t.thought = true;
          t.emit("mind", "", true);
        }
        if (t.ask.minds === true) {
          const text = text_of(get(content, "text"));
          t.mind += text;
          t.emit("mind", text);
        }
        return;
      }
      case "tool_call": {
        const id = text_of(get(u, "toolCallId"));
        const name = text_of(get(u, "name"));
        const search = get(u, "kind") === "search" || name === "search_web";
        const raw = get(u, "rawInput");
        const input: Record<string, unknown> = rec(raw) ? { ...raw } : {};
        delete input[SUMMARY];
        const shown = search ? "web_search" : name.replace(new RegExp("^mcp_" + MCP + "_"), "");
        Agy.release_held(t);
        if (t.steered_at !== null) {
          const pending = t.pending_used;
          t.pending_used = null;
          if (pending !== null && t.step_updates === 0) {
            Agy.record_used(t, pending.used, t.step_at);
          }
        }
        Agy.flush(t);
        Agy.flush_mind(t);
        t.acted.v ||= !search;
        t.tools.set(id, search);
        t.on({ $: "Entry", kind: "tool", text: shown + " " + JSON.stringify(search ? { type: "search", query: input.query } : input), of: id });
        t.on({ $: "Start", of: id });
        t.fresh();
        return;
      }
      case "tool_call_update": {
        const id = text_of(get(u, "toolCallId"));
        const status = get(u, "status");
        const search = t.tools.get(id);
        if (search === undefined || (status !== "completed" && status !== "failed")) {
          return;
        }
        t.tools.delete(id);
        const said = list(content).map((c) => text_of(get(get(c, "content"), "text"))).join("\n").trim() || text_of(get(u, "rawOutput")).trim();
        const shown = Agy.unhanded(t, said);
        const text = shown !== "" ? shown : search ? "Done. Google gives no details of what it found." : "(no output shown)";
        t.on({ $: "Entry", kind: "echo", text: (status === "failed" ? "error: " : "") + text, of: id });
        t.fresh();
        if (t.tools.size === 0) {
          Agy.reset_step(t, true);
        }
        return;
      }
    }
  }

  // a tool's result as the tool gave it: without the note Ki put at its end
  // that its images were handed (Hand), as no later turn sees them
  export function unhanded(t: Turn, said: string): string {
    const note = [...t.handed].find((n) => said === n || said.endsWith("\n" + n));
    if (note === undefined) {
      return said;
    }
    t.handed.delete(note);
    return said.slice(0, -note.length).trimEnd();
  }

  // agy's list of models, as the Google AI plan signed in has them: each
  // one's thinking levels by agy's names for them, the one it starts at, and
  // its room, as agy tells them once the model is set
  export async function models(): Promise<Listed[]> {
    const s = await Agy.open(KI, "", false, () => {});
    try {
      // (it tells the room of the model a session starts on right after it made it)
      for (const end = Date.now() + 5e3; s.size === 0 && Date.now() < end; ) {
        await Bun.sleep(50);
      }
      const first = { model: text_of(get(list(get(s.models, "configOptions")).find((o) => get(o, "id") === "model"), "currentValue")), size: s.size };
      const out: Listed[] = [];
      for (const model of Agy.values(s.models, "model")) {
        s.size = model === first.model ? first.size : 0;
        const options = await s.peer.call<unknown>("session/set_config_option", { sessionId: s.id, configId: "model", value: model });
        // (another's room it tells as the model is set, if at all)
        for (const end = Date.now() + 2e3; s.size === 0 && Date.now() < end; ) {
          await Bun.sleep(50);
        }
        const levels = list(get(list(get(options, "configOptions")).find((o) => get(o, "id") === "thought_level"), "options"));
        const names = levels.map((o) => text_of(get(o, "name"), text_of(get(o, "value"))));
        const at = text_of(get(list(get(options, "configOptions")).find((o) => get(o, "id") === "thought_level"), "currentValue"));
        const effort = text_of(get(levels.find((o) => get(o, "value") === at), "name"), names[0] ?? "");
        out.push({ label: model, id: model, efforts: names, effort: names.includes(effort) ? effort : names[0] ?? "", input: s.size });
      }
      return out;
    } finally {
      await Agy.close(s);
    }
  }

  // the values a session's option (model, thought_level) offers
  export function values(made: unknown, id: string): string[] {
    return list(get(list(get(made, "configOptions")).find((o) => get(o, "id") === id), "options")).map((o) => text_of(get(o, "value"))).filter((v) => v !== "");
  }

  export async function cli(args: string[]): Promise<void> {
    const out = (text: string) => console.log(text.charAt(0).toUpperCase() + text.slice(1));
    if (args.includes("logout")) {
      const s = await Agy.start(KI, false, () => {}, out);
      Agy.signed(false);
      await s.peer.call("logout", {}).finally(() => Agy.close(s));
      console.log("Signed out of Google.");
      return;
    }
    if (!args.includes("status")) {
      const bin = await Harness.bin("agy", out);
      Agy.clean();
      const login = Bun.spawn([bin, "acp", "--login", "--disable-telemetry"], { cwd: Agy.home(), env: Agy.env(), stdio: ["inherit", "inherit", "inherit"] });
      await login.exited;
    }
    const s = await Agy.open(KI, "", false, () => {}, out).catch((err: unknown) => {
      if (err_why(err) !== SIGN_IN) {
        throw err;
      }
      return null;
    });
    Agy.signed(s !== null);
    if (s !== null) {
      await Agy.close(s);
    }
    console.log(s === null ? "Not signed in to Google." : "Signed in to Google" + (s.tier === "" ? "" : " (" + s.tier + ")") + "; sign-in in " + Agy.home() + ".");
    process.exitCode = s === null ? 1 : 0;
  }

}
