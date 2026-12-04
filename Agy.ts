import * as fs from "node:fs";
import * as path from "node:path";
import type { Subprocess } from "bun";
import { AskAI, type Ask, type Block, type End, type Event, type Try } from "./AskAI.ts";
import { Agent, BUSY, TOO_LONG, type Emit } from "./Agent.ts";
import { Harness } from "./Harness.ts";
import { LIMIT, Limit } from "./Limit.ts";
import { OpenAI } from "./OpenAI.ts";
import type { Listed } from "./Pick.ts";
import { live_push, type Live } from "./View.ts";
import * as config from "./Config.ts";
import { err_why } from "./Err.ts";
import { get, list, rec, str, text_of } from "./Json.ts";
import { Gone, json_rpc, Refused, type Msg, type Peer } from "./JsonRpc.ts";
import { Machine } from "./Machine.ts";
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

// agy 1.5.21 delivers HTTP 429 ResourceExhausted as normal assistant text
// followed by end_turn (#249); match only its standalone single-line warning
const QUOTA_LINE = /^⚠\uFE0F?[ \t]+(?:(?:individual|model|account|daily|weekly|hourly|monthly|usage|plan|subscription)[ \t]+)?(?:quota[ \t]+(?:reached|exceeded|exhausted)|usage[ \t]+limit[ \t]+reached)\.(?:[ \t]+please[ \t]+upgrade\b[^.\n]*\.)?(?:[ \t]+(?:(?:your[ \t]+quota[ \t]+will[ \t]+|it[ \t]+will[ \t]+)?reset(?:s|ting)?[ \t]+(?:(?:in|after)[ \t]+(?:\d+(?:\.\d+)?[dhms][ \t]*)+|at[ \t]+\d{4}-\d\d-\d\dT[\d:.]+Z?|[a-z0-9: ,/-]{1,40})\.?|please[ \t]+try[ \t]+again[ \t]+(?:in[ \t]+(?:\d+(?:\.\d+)?[dhms][ \t]*)+|later)\.?))?$/i;
const QUOTA_CLAUSE = /(?:please[ \t]+upgrade|reset(?:s|ting)?|try[ \t]+again)/i;
const QUOTA_MAX = 300;

// agy's words for a sign-in it doesn't have, or has no longer
const SIGNED_OUT = /authentication required|unauthenticated|not (signed|logged) in|please (sign|log) in|(sign|log).?in (has )?expired|invalid_grant/i;

// what a call that went quiet or was stopped ends as
class Halted extends Error {}

const CLEANED = { done: false };

const OLD = 86400e3;

// a call's: what streamed of the reply (words) and was logged of it, held
// text that might still be a standalone quota warning, the tool calls open
// (searches: true), reasoning text (mind), whether it thinks, whether agy
// spoke, whether session/prompt is in flight, and any structured quota meta
type Turn = {
  ask       : Ask;
  emit      : Emit;
  on        : (ev: Event) => void;
  acted     : { v: boolean };
  fresh     : () => void;
  tools     : Map<string, boolean>;
  words     : string;
  logged    : number;
  held      : string;
  holding   : boolean;
  quota     : string | null;
  quota_say : string;
  replies   : string[];
  mind      : string;
  thought   : boolean;
  spoke     : boolean;
  prompting : boolean;
};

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

  // agy for one call, started in a folder of its own with Ki's agent; till
  // it's up, halt (going quiet, a stop) ends it
  export async function start(system: string, search: boolean, heard: (m: Msg) => void, say?: (text: string) => void, halt: Promise<never> = new Promise(() => {})): Promise<Session> {
    const bin = await Harness.bin("agy", say);
    Agy.clean();
    const dir = path.join(Agy.home(), "calls", process.pid + "-" + crypto.randomUUID());
    fs.mkdirSync(path.join(dir, ".agents", "agents"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, ".agents", "agents", AGENT + ".md"), Agy.agent(system, search));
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

  // and its session, with Ki's tools if it has a server
  export async function open(system: string, server: string, search: boolean, heard: (m: Msg) => void, say?: (text: string) => void, halt?: Promise<never>): Promise<Session> {
    const s = await Agy.start(system, search, heard, say, halt);
    try {
      const mcpServers = server === "" ? [] : [{ type: "http", name: MCP, url: server + "?" + new URLSearchParams({ prefix: "mcp_" + MCP + "_", drop: SUMMARY }).toString(), headers: [] }];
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
    const wake = () => limit.poke();
    const stop = () => {
      end.text = "stopped";
      abort.abort();
    };
    const done = Agy.run(ask, on, abort.signal, limit).then(
      (out) => abort.signal.aborted || Object.assign(end, out),
      (err: unknown) => (end.text ||= err_why(err)),
    ).then(() => {
      end.ok = end.ok && !abort.signal.aborted;
      return end;
    });
    return { wake, stop, done };
  }

  export async function run(ask: Ask, on: (ev: Event) => void, signal: AbortSignal, limit: Limit): Promise<Partial<End>> {
    if (!config.config_usable().includes("google-sub")) {
      return { text: SIGN_IN, stop: "down", off: true };
    }
    let seen: Live[] = [];
    const emit: Emit = (kind, text, fresh, at) => {
      live_push(seen, kind, text, fresh, at);
      on({ $: "Delta", kind, text, fresh, at });
    };
    // what a session did, for the next one after a limit's wait: it goes on
    // from there, and runs no tool again (AskAI.handoff)
    const done: Array<Extract<Event, { $: "Entry" }>> = [];
    const started = new Set<string>();
    const log = (ev: Event) => {
      if (ev.$ === "Start") {
        started.add(ev.of);
      } else if (ev.$ === "Entry" && (ev.kind === "reply" || ev.kind === "tool" || ev.kind === "echo")) {
        done.push(ev);
      }
      on(ev);
    };
    const acted = { v: false };
    const say = await AskAI.steered(ask);
    const blocks = [...ask.blocks, ...(ask.handoff ?? []), ...(say === null ? [] : [{ text: say.text, mark: false, imgs: say.imgs }])].filter((b) => b.text !== "");
    try {
      for (;;) {
        const guarded = await Limit.guard(limit, "google-sub", acted.v);
        if (guarded !== null) {
          return { text: guarded.say, why: guarded.why, stop: "down", off: true, acted: acted.v, until: guarded.until, limits: guarded.limits, cap: "usage" };
        }
        if (signal.aborted) {
          return {};
        }
        const got = await Agy.call(ask, [...blocks, ...AskAI.handoff(done, started)], emit, log, signal, acted, () => (seen = []));
        if (got.limit === undefined) {
          return { ...got, acted: acted.v };
        }
        limit.n += 1;
        Limit.note("google-sub", got.limit.until ?? Date.now() + LIMIT);
        const off = await Limit.hit(limit, got.limit.until, acted.v, got.limit.why, true);
        if (off !== null) {
          return { text: off.say, why: off.why, stop: "down", off: true, acted: acted.v, until: off.until, limits: off.limits, cap: "usage" };
        }
      }
    } finally {
      if (signal.aborted) {
        Agent.fail("stopped", seen).entries.forEach((e) => on({ $: "Entry", ...e }));
      }
    }
  }

  // one session: Ki's view as its prompt, at the model and thinking level
  // picked; quiet too long (Ki's tools running aside) or stopped, at any
  // step from agy's start on, it ends
  export async function call(ask: Ask, blocks: Block[], emit: Emit, on: (ev: Event) => void, signal: AbortSignal, acted: { v: boolean }, fresh: () => void): Promise<Partial<End> & { limit?: { until: number | null; why: string } }> {
    const t: Turn = { ask, emit, on, acted, fresh, tools: new Map(), words: "", logged: 0, held: "", holding: true, quota: null, quota_say: "", replies: [], mind: "", thought: false, spoke: false, prompting: false };
    let timer: Timer | undefined;
    let why: "quiet" | "stop" | null = null;
    let halt = (_: "quiet" | "stop") => {};
    const halted = new Promise<never>((_, fail) => (halt = (w) => {
      why ??= w;
      fail(new Halted(w));
    }));
    halted.catch(() => {});
    const arm = (ms: number) => {
      clearTimeout(timer);
      // (agy says nothing while one of Ki's tools runs for it, up to an hour)
      const running = [...t.tools.values()].some((search) => !search);
      timer = running ? undefined : setTimeout(() => halt("quiet"), ms);
    };
    arm(FIRST);
    const stop = () => halt("stop");
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) {
      stop();
    }
    let s: Session | null = null;
    try {
      s = await Agy.open(OpenAI.system(ask), ask.server, ask.searches > 0, (m) => {
        Agy.update(t, m);
        arm(IDLE);
      }, undefined, halted);
      const id = s.id;
      const peer = s.peer;
      const set = (configId: string, value: string) => Promise.race([peer.call<unknown>("session/set_config_option", { sessionId: id, configId, value }), halted]);
      const options = await set("model", ask.model);
      if (ask.effort !== "") {
        await set("thought_level", Agy.level(options, ask.effort));
      }
      t.prompting = true;
      const prompt = peer.call<unknown>("session/prompt", { sessionId: id, prompt: Agy.prompt(blocks) });
      prompt.catch(() => {});
      const got = await Promise.race([prompt, halted]).catch(async (err: unknown) => {
        if (err instanceof Halted) {
          peer.notify("session/cancel", { sessionId: id });
          await Promise.race([prompt.catch(() => {}), Bun.sleep(5e3)]);
        }
        throw err;
      });
      t.prompting = false;
      Agy.used(ask, got);
      const stopped = str(get(got, "stopReason"));
      if (stopped === "end_turn") {
        const pending = t.words.slice(t.logged);
        const warned = Agy.quota_warning(pending);
        const quota = t.quota ?? Agy.quota_meta(got) ?? warned;
        if (quota !== null) {
          if (t.quota !== null && warned === null && pending.trim() !== "") {
            Agy.flush_mind(t);
            Agy.flush(t);
          }
          const why = warned ?? Agy.quota_warning(t.quota_say) ?? quota;
          const until = Agy.reset(why) ?? Agy.reset(t.quota_say) ?? Agy.reset(pending);
          if (ask.patient !== true) {
            console.error("google-sub: " + why.slice(0, 300));
          }
          return { limit: { until, why } };
        }
        Agy.flush_mind(t);
        Agy.flush(t);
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
      t.prompting = false;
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
  // (1h2m3s) or at a time; null: it doesn't say
  export function reset(why: string, now = Date.now()): number | null {
    const at_reset = why.search(/reset/i);
    const span = at_reset < 0 ? "" : /(?:\d+(?:\.\d+)?[dhms](?![a-z])[ \t]*)+/i.exec(why.slice(at_reset))?.[0] ?? "";
    const UNIT: Record<string, number> = { d: 86400e3, h: 3600e3, m: 60e3, s: 1e3 };
    const ms = [...span.toLowerCase().matchAll(/([\d.]+)([dhms])/g)].reduce((sum, m) => sum + Number(m[1]) * UNIT[m[2]], 0);
    if (ms > 0) {
      return now + ms;
    }
    const at = Date.parse(/\d{4}-\d\d-\d\dT[\d:.]+Z?/.exec(why)?.[0] ?? "");
    return at > now && at - now < 2 ** 31 ? at : null;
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

  export function quota_warning(text: string): string | null {
    const trimmed = text.trim();
    if (trimmed.length === 0 || trimmed.length > QUOTA_MAX || trimmed.includes("\n")) {
      return null;
    }
    if (!QUOTA_LINE.test(trimmed) || !QUOTA_CLAUSE.test(trimmed)) {
      return null;
    }
    return trimmed.replace(/^⚠\uFE0F?[ \t]+/, "");
  }

  export function may_be_quota(pending: string): boolean {
    const s = pending.trimStart();
    if (s === "") {
      return true;
    }
    if (!s.startsWith("⚠")) {
      return false;
    }
    const body = s.trimEnd();
    return body.length <= QUOTA_MAX && !body.includes("\n");
  }

  export function prompt(blocks: Block[]): unknown[] {
    return blocks.flatMap((b) => [{ type: "text", text: b.text }, ...(b.imgs ?? []).map((img) => ({ type: "image", mimeType: img.type, data: img.data }))]);
  }

  // prompt-result usage is cumulative across the whole turn (and may include
  // internal calls): log it for diagnostics, never as live context (#248)
  export function used(ask: Ask, result: unknown): void {
    const u = get(result, "usage");
    if (rec(u)) {
      Agent.cached(ask, Number(u.cachedReadTokens) || 0, Number(u.cachedWriteTokens) || 0, Number(u.inputTokens) || 0, false);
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
    const text = t.words.slice(t.logged).trim();
    t.logged = t.words.length;
    if (t.held !== "") {
      if (text !== "") {
        if (t.thought) {
          Agy.flush_mind(t);
        }
        t.emit("reply", t.held);
      }
      t.held = "";
    }
    t.holding = true;
    if (text !== "") {
      t.replies.push(text);
      t.on({ $: "Entry", kind: "reply", text });
    }
  }

  // what a session update shows: replies and thoughts as they stream (the
  // thoughts' text only with Show thinking on: agy sends them all the same,
  // its only sign that it thinks, #206), searches and Ki's tool calls
  export function update(t: Turn, m: Msg): void {
    const u = get(m.params, "update");
    const content = get(u, "content");
    if (t.prompting) {
      t.spoke = true;
    }
    switch (get(u, "sessionUpdate")) {
      case "usage_update": {
        if (!t.prompting) {
          return;
        }
        const used = get(u, "used");
        if (typeof used === "number" && Number.isFinite(used) && used > 0) {
          t.ask.used?.(used, t.ask);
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
        t.words += text;
        if (t.holding) {
          t.held += text;
          if (Agy.may_be_quota(t.held)) {
            return;
          }
          t.holding = false;
          const release = t.held;
          t.held = "";
          if (t.thought) {
            Agy.flush_mind(t);
          }
          t.emit("reply", release);
          return;
        }
        if (t.thought) {
          Agy.flush_mind(t);
        }
        t.emit("reply", text);
        return;
      }
      case "agent_thought_chunk": {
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
        const shown = list(content).map((c) => text_of(get(get(c, "content"), "text"))).join("\n").trim() || text_of(get(u, "rawOutput"));
        const text = shown !== "" ? shown : search ? "Done. Google gives no details of what it found." : "(no output shown)";
        t.on({ $: "Entry", kind: "echo", text: (status === "failed" ? "error: " : "") + text, of: id });
        t.fresh();
        return;
      }
    }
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
