import * as fs from "node:fs";
import * as path from "node:path";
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

type Session = { peer: Peer; proc: { kill: () => void }; id: string; dir: string; size: number; models: unknown; tier: string };

// Antigravity's names of its thinking levels, as its model ids end in them
const LEVELS = ["low", "medium", "high", "xhigh", "max"];

// Ki's MCP server, whose tools agy names mcp_ki_<name>
const MCP = "ki";

// agy adds this to an MCP tool's arguments: why it calls it; Ki's MCP
// server leaves it out (Tools.ts drop)
const SUMMARY = "toolSummary";

const AGENT = "ki";

// agy's tools Ki's agent keeps: web search only (#182); the three it may
// keep anyway are harmless (#202 Decision 1)
const TOOLS = ["search_web"];
const OFF_TOOLS = ["manage_task", "list_resources", "read_resource"];

// a call agy says nothing of in this long is stuck: its agent file may name a
// tool it doesn't have; one quiet after that for IDLE is given up
const FIRST = 180e3;
const IDLE = 1200e3;

const SIGN_IN = "google-sub is not signed in, or its sign-in expired: run `ki serve google login` on the server";

const SIGNED = ".ki-signed-in";

// the agent's prompt when Ki only reads agy's models or sign-in
const KI = "You are Ki.";

const QUOTA = /quota|rate.?limit|resource.?exhausted|usage limit|too many requests/i;

const CLEANED = { done: false };

const OLD = 86400e3;

// a call's: what streamed of the reply (words) and was logged of it, the
// tool calls open (searches: true), whether it thinks, whether agy spoke
type Turn = {
  ask     : Ask;
  emit    : Emit;
  on      : (ev: Event) => void;
  acted   : { v: boolean };
  fresh   : () => void;
  tools   : Map<string, boolean>;
  words   : string;
  logged  : number;
  replies : string[];
  thought : boolean;
  spoke   : boolean;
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

  // agy's state is all in its home; on Windows its profile is too
  export function env(): Record<string, string | undefined> {
    const home = Agy.home();
    return { ...process.env, HOME: home, ...(process.platform === "win32" ? { USERPROFILE: home } : {}) };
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
  export function agent(system: string): string {
    const yaml = (list: string[]) => list.map((t) => "\n  - " + t).join("");
    return "---\nname: " + AGENT + "\ndescription: Ki\nmainAgent: true\nsubagent: false\ntools:" + yaml(TOOLS) + "\ndisabledTools:" + yaml(OFF_TOOLS) + "\n---\n" + system + "\n";
  }

  // agy for one call, started in a folder of its own with Ki's agent
  export async function start(system: string, heard: (m: Msg) => void, say?: (text: string) => void): Promise<Session> {
    const bin = await Harness.bin("agy", say);
    Agy.clean();
    const dir = path.join(Agy.home(), "calls", process.pid + "-" + crypto.randomUUID());
    fs.mkdirSync(path.join(dir, ".agents", "agents"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, ".agents", "agents", AGENT + ".md"), Agy.agent(system));
    const proc = Bun.spawn([bin, "acp", "--process-per-session", "--dangerously-skip-permissions", "--disable-telemetry", "--agent", AGENT], { cwd: dir, env: Agy.env(), stdin: "pipe", stdout: "pipe", stderr: "ignore", windowsHide: true });
    const s: Session = { peer: json_rpc(proc, (m) => {
      const u = get(m.params, "update");
      if (get(u, "sessionUpdate") === "usage_update") {
        s.size = Number(get(u, "size")) || s.size;
      }
      heard(m);
    }, (m) => Agy.answer(m), { jsonrpc: "2.0" }), proc, id: "", dir, size: 0, models: null, tier: "" };
    try {
      await s.peer.call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "ki", title: "Ki", version: VERSION } });
      return s;
    } catch (err) {
      await Agy.close(s);
      throw err;
    }
  }

  // and its session, with Ki's tools if it has a server
  export async function open(system: string, server: string, heard: (m: Msg) => void, say?: (text: string) => void): Promise<Session> {
    const s = await Agy.start(system, heard, say);
    try {
      const mcpServers = server === "" ? [] : [{ type: "http", name: MCP, url: server + "?" + new URLSearchParams({ prefix: "mcp_" + MCP + "_", drop: SUMMARY }).toString(), headers: [] }];
      const made = await s.peer.call<unknown>("session/new", { cwd: s.dir, mcpServers });
      return Object.assign(s, { id: str(get(made, "sessionId")) ?? "", models: made, tier: text_of(get(get(get(get(made, "_meta"), "antigravity"), "tier"), "name")) });
    } catch (err) {
      await Agy.close(s);
      throw err instanceof Refused && /auth/i.test(err.message) ? new Refused(SIGN_IN) : err;
    }
  }

  // the session closed, agy ended, and what it kept of the session deleted,
  // with the logs and other leavings of its runs a day old
  export async function close(s: Session): Promise<void> {
    if (s.id !== "") {
      await Promise.race([s.peer.call("session/close", { sessionId: s.id }).catch(() => {}), Bun.sleep(5e3)]);
    }
    s.proc.kill();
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
        const got = await Agy.call(ask, blocks, emit, on, signal, acted, () => (seen = []));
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

  // one session: Ki's view as its prompt, at the model and thinking level picked
  export async function call(ask: Ask, blocks: Block[], emit: Emit, on: (ev: Event) => void, signal: AbortSignal, acted: { v: boolean }, fresh: () => void): Promise<Partial<End> & { limit?: { until: number | null; why: string } }> {
    const t: Turn = { ask, emit, on, acted, fresh, tools: new Map(), words: "", logged: 0, replies: [], thought: false, spoke: false };
    let heard = (_: Msg) => {};
    let s: Session;
    try {
      s = await Agy.open(OpenAI.system(ask), ask.server, (m) => heard(m));
    } catch (err) {
      return Agy.failed(ask, err);
    }
    let timer: Timer | undefined;
    const quiet = new Promise<"quiet">((ok) => {
      const arm = (ms: number) => {
        clearTimeout(timer);
        timer = setTimeout(() => ok("quiet"), ms);
      };
      arm(FIRST);
      heard = (m) => {
        arm(IDLE);
        Agy.update(t, m);
      };
    });
    const stopped = new Promise<"stop">((ok) => (signal.aborted ? ok("stop") : signal.addEventListener("abort", () => ok("stop"), { once: true })));
    try {
      await s.peer.call("session/set_config_option", { sessionId: s.id, configId: "model", value: ask.model });
      if (ask.effort !== "") {
        await s.peer.call("session/set_config_option", { sessionId: s.id, configId: "thought_level", value: ask.effort });
      }
      const prompt = s.peer.call<unknown>("session/prompt", { sessionId: s.id, prompt: Agy.prompt(blocks) });
      prompt.catch(() => {});
      const got = await Promise.race([prompt, quiet, stopped]);
      if (got === "stop" || got === "quiet") {
        s.peer.notify("session/cancel", { sessionId: s.id });
        await Promise.race([prompt.catch(() => {}), Bun.sleep(5e3)]);
        return got === "stop" ? {} : { text: t.spoke ? BUSY : "Antigravity CLI gave no word in " + FIRST / 60e3 + " minutes: Ki's agent file may name a tool it doesn't have", why: "agy was quiet", stop: "down", off: true };
      }
      Agy.used(ask, got);
      const stop = str(get(got, "stopReason"));
      if (stop === "end_turn") {
        Agy.flush(t);
        return { ok: true, text: t.replies.join("\n\n") };
      }
      return stop === "cancelled" ? {} : { text: "Antigravity CLI stopped: " + text_of(stop, "no reason given"), why: "stopReason " + text_of(stop), stop: "down" };
    } catch (err) {
      return Agy.failed(ask, err);
    } finally {
      clearTimeout(timer);
      await Agy.close(s);
    }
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
    if (err instanceof Refused && (why === SIGN_IN || /auth|sign.?in|log.?in|credential/i.test(why))) {
      Agy.signed(false);
      return { text: SIGN_IN, why, stop: "down", off: true };
    }
    return { text: err instanceof Gone ? BUSY : Agent.said(why), why, stop: "down", long: TOO_LONG.test(why) };
  }

  // when a limit's message says it resets (ms since 1970): after a span
  // (1h2m3s) or at a time; null: it doesn't say
  export function reset(why: string, now = Date.now()): number | null {
    const at_reset = why.search(/reset/i);
    const span = at_reset < 0 ? "" : /(?:\d+(?:\.\d+)?[hms](?![a-z]))+/i.exec(why.slice(at_reset))?.[0] ?? "";
    const UNIT: Record<string, number> = { h: 3600e3, m: 60e3, s: 1e3 };
    const ms = [...span.toLowerCase().matchAll(/([\d.]+)([hms])/g)].reduce((sum, m) => sum + Number(m[1]) * UNIT[m[2]], 0);
    if (ms > 0) {
      return now + ms;
    }
    const at = Date.parse(/\d{4}-\d\d-\d\dT[\d:.]+Z?/.exec(why)?.[0] ?? "");
    return at > now && at - now < 2 ** 31 ? at : null;
  }

  export function prompt(blocks: Block[]): unknown[] {
    return blocks.flatMap((b) => [{ type: "text", text: b.text }, ...(b.imgs ?? []).map((img) => ({ type: "image", mimeType: img.type, data: img.data }))]);
  }

  // inputTokens leaves out what it read from the cache
  export function used(ask: Ask, result: unknown): void {
    const u = get(result, "usage");
    if (rec(u)) {
      Agent.cached(ask, Number(u.cachedReadTokens) || 0, Number(u.cachedWriteTokens) || 0, Number(u.inputTokens) || 0);
    }
  }

  // the reply since the last tool call, logged as one entry
  export function flush(t: Turn): void {
    const text = t.words.slice(t.logged).trim();
    t.logged = t.words.length;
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
    t.spoke = true;
    switch (get(u, "sessionUpdate")) {
      case "agent_message_chunk": {
        const text = text_of(get(content, "text"));
        t.words += text;
        t.emit("reply", text);
        return;
      }
      case "agent_thought_chunk": {
        if (!t.thought) {
          t.thought = true;
          t.emit("mind", "", true);
        }
        if (t.ask.minds === true) {
          t.emit("mind", text_of(get(content, "text")));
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
        t.thought = false;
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
  // one's thinking levels as its model ids end in them, its room as agy
  // tells it
  export async function models(): Promise<Listed[]> {
    const s = await Agy.open(KI, "", () => {});
    try {
      // (it tells the room right after it made the session)
      for (const end = Date.now() + 5e3; s.size === 0 && Date.now() < end; ) {
        await Bun.sleep(100);
      }
      const options = list(get(s.models, "configOptions"));
      const values = (id: string) => list(get(options.find((o) => get(o, "id") === id), "options")).map((o) => text_of(get(o, "value")));
      const level = text_of(get(options.find((o) => get(o, "id") === "thought_level"), "currentValue"));
      const ids = list(get(get(s.models, "models"), "availableModels")).map((m) => text_of(get(m, "modelId")));
      return values("model").map((model) => {
        const efforts = LEVELS.filter((l) => ids.includes(model + "-" + l));
        return { label: model, id: model, efforts, effort: efforts.includes(level) ? level : efforts[Math.floor(efforts.length / 2)] ?? "", input: s.size };
      });
    } finally {
      await Agy.close(s);
    }
  }

  export async function cli(args: string[]): Promise<void> {
    const out = (text: string) => console.log(text.charAt(0).toUpperCase() + text.slice(1));
    if (args.includes("logout")) {
      const s = await Agy.start(KI, () => {}, out);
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
    const s = await Agy.open(KI, "", () => {}, out).catch((err: unknown) => {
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
