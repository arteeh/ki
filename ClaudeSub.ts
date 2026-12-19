import * as child from "node:child_process";
import * as path from "node:path";
import type { ModelInfo, Options, Query, SDKMessage, SDKRateLimitInfo, SDKUserMessage, SpawnOptions, SyncHookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import * as Prompts from "./Prompts.ts";
import { AskAI, is_compactor, type Ask, type Cap, type End, type Event, type Img, type Say, type Try } from "./AskAI.ts";
import { Agent, BUSY, TOO_LONG, type Emit, type Entry } from "./Agent.ts";
import { Harness } from "./Harness.ts";
import { CLAUDE_MEDIA, Limit, type Off } from "./Limit.ts";
import { Pick } from "./Pick.ts";
import { live_push, type Live } from "./View.ts";
import * as config from "./Config.ts";
import { err_why } from "./Err.ts";
import { get, text_of } from "./Json.ts";

const DIR = path.join(config.HARNESSES, "claude", "home");

const SUMS = 4;

// not WebFetch: except on a few docs sites, it hands Claude a second
// model's answer about the page (fetched by this computer), not the page
const WEB = ["WebSearch"];

const MORE = ["Task", "DesignSync"];

// what turns off what Claude Code does beyond calling the model; cache TTL
// is set per call in env() (CLAUDE_CODE_PROMPT_CACHE_TTL overrides Claude
// Code's own default of 1h on a plan vs 5m under extra usage: 5m for
// compactor/import, 1h otherwise) to match ClaudeSub.inbox: the API refuses
// a 1h mark after a 5m one
const ENV = {
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC : "1", // updates, telemetry, error reports
  DISABLE_AUTOUPDATER                      : "1", // Ki's release pins its version (Harness.ts)
  CLAUDE_CODE_DISABLE_AUTO_MEMORY          : "1",
  CLAUDE_CODE_DISABLE_ATTACHMENTS          : "1", // "@path" in a message stays text
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS     : "1",
  DISABLE_AUTO_COMPACT                     : "1",
  CLAUDE_CODE_NO_MODEL_FALLBACK            : "1",
  CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK     : "1",
  CLAUDE_CODE_MAX_OUTPUT_TOKENS            : "128000",
  CLAUDE_CODE_THINKING_DISPLAY_UPDATES     : "0", // omitted thinking asks for no progress updates in its place
  MCP_TIMEOUT                              : "60000", // connecting to ki's tools, whose list takes up to 5 s
  CLAUDE_AGENT_SDK_CLIENT_APP              : "ki",
};

// Claude Code's model slots, its side jobs' too: all the picked model
const MODEL_SLOTS = ["ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"];

const cache_ttl = (who?: string): "5m" | "1h" => (is_compactor(who) ? "5m" : "1h");

const OUTLASTS_CLAUDE_CODES_MCP_TIMEOUT = 2 ** 31 - 1;

// Ki's one MCP server in Claude Code, which names each of its tools for
// the model mcp__ki__<name> (#190)
const MCP = "ki";

const SIGN_IN = "claude-sub is not signed in, or its sign-in expired: run `ki serve claude login` on the server";

const OFF = ["server_error", "overloaded", "billing_error", "account_on_hold", "oauth_org_not_allowed", "verification_required", "model_not_found"];

const BUSY_ERRORS = ["server_error", "overloaded"];

const DIED = "Claude Code ended early";

const STEERING = "new messages came in; they follow, each saying who sent it";



type Sdk = typeof import("@anthropic-ai/claude-agent-sdk");

type Code = {
  q       : Query;
  box     : ReturnType<typeof ClaudeSub.inbox>;
  proc    : child.ChildProcess | null;
  exit    : Promise<void>;
  gone    : () => void;
  steered : boolean;
  imgs    : number;
  bytes   : number;
  key     : string;
};

const BUDGETS = new Map<string, { route: string; imgs: () => number; bytes: () => number }>();

type Out = Partial<End> & { limit?: { until: number | null; text: string; usage: boolean }; steered?: boolean };

type Wait = { imp: boolean; n: number; go: () => void };

class Died extends Error {}

const LOADED = { sdk: null as Promise<Sdk> | null };

const SLOTS = { busy: 0, waits: [] as Wait[], n: 0 };

export namespace ClaudeSub {

  // the user's own Claude Code (config claude), else Ki's
  export async function bin(say?: (text: string) => void): Promise<string> {
    return config.CLAUDE || Harness.bin("claude", say);
  }

  export function sdk(): Promise<Sdk> {
    LOADED.sdk ??= import("@anthropic-ai/claude-agent-sdk").catch((err: unknown) => {
      LOADED.sdk = null;
      throw err;
    });
    return LOADED.sdk;
  }

  export function env(ttl: "5m" | "1h" = "1h"): Record<string, string | undefined> {
    Harness.home("claude");
    const ours = Object.entries(process.env).filter(([k]) => !/^(ANTHROPIC_|CLAUDE_|FORCE_PROMPT_CACHING)/.test(k));
    return { ...Object.fromEntries(ours), ...ENV, CLAUDE_CODE_PROMPT_CACHE_TTL: ttl, CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: ttl, CLAUDE_CONFIG_DIR: DIR };
  }


  export async function cli(args: string[]): Promise<void> {
    const bin = await ClaudeSub.bin((text) => console.log(text.charAt(0).toUpperCase() + text.slice(1)));
    if (args.includes("status")) {
      const run = Bun.spawn([bin, "auth", "status"], { env: ClaudeSub.env(), stdio: ["ignore", "pipe", "inherit"] });
      const out = await new Response(run.stdout).text();
      await run.exited;
      let st: unknown = null;
      try {
        st = JSON.parse(out);
      } catch {
        console.log(out.trim());
        process.exitCode = run.exitCode ?? 1;
        return;
      }
      const type = get(st, "subscriptionType");
      const plan = type ? " (" + text_of(type) + " plan)" : "";
      console.log(get(st, "loggedIn") ? "Signed in to Claude as " + text_of(get(st, "email"), "an account") + plan + "; sign-in in " + DIR + "." : "Not signed in to Claude.");
      process.exitCode = get(st, "loggedIn") ? 0 : 1;
      return;
    }
    const cmd = args.includes("logout") ? ["logout"] : ["login", "--claudeai"];
    const run = Bun.spawn([bin, "auth", ...cmd], { env: ClaudeSub.env(), stdio: ["inherit", "inherit", "inherit"] });
    process.exitCode = await run.exited;
  }

  // Claude Code's list of models, as the Claude plan signed in has them (#229)
  export async function models(): Promise<ModelInfo[]> {
    const [sdk, bin] = await Promise.all([ClaudeSub.sdk(), ClaudeSub.bin()]);
    const box = ClaudeSub.inbox();
    const abort = new AbortController();
    const q = sdk.query({ prompt: box.read(), options: { abortController: abort, env: ClaudeSub.env(), cwd: DIR, pathToClaudeCodeExecutable: bin, settingSources: [], persistSession: false, mcpServers: {}, strictMcpConfig: true, tools: [] } });
    try {
      return await q.supportedModels();
    } finally {
      box.close();
      q.close();
      abort.abort();
    }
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
    const done = ClaudeSub.run(ask, on, abort.signal, limit).then(
      (out) => abort.signal.aborted || Object.assign(end, out),
      (err: unknown) => (end.text ||= err_why(err)),
    ).then(() => {
      end.ok = end.ok && !abort.signal.aborted;
      return end;
    });
    return { wake, stop, done };
  }

  export function options(ask: Ask, abort: AbortController, builtin: readonly string[], boundary: string): Options {
    const tools = ask.searches ? WEB : [];
    const deny = [...new Set([...builtin, ...MORE, ...WEB])].filter((t) => !tools.includes(t));
    return {
      abortController        : abort,
      env                    : { ...ClaudeSub.env(cache_ttl(ask.who)), ...Object.fromEntries(MODEL_SLOTS.map((slot) => [slot, ask.model])) },
      cwd                    : DIR,
      model                  : ask.model,
      effort                 : ask.effort === "" ? undefined : ask.effort as Options["effort"],
      thinking               : { type: "adaptive", display: ask.minds === true ? "summarized" : "omitted" },
      systemPrompt           : [ask.system, boundary, ...(ask.own === undefined || ask.own === "" ? [] : [ask.own])],
      tools,
      allowedTools           : [...tools, ...(ask.server === "" ? [] : ["mcp__" + MCP])],
      disallowedTools        : deny,
      permissionMode         : "dontAsk",
      mcpServers             : {},
      strictMcpConfig        : true,
      settingSources         : [],
      plugins                : [],
      skills                 : [],
      persistSession         : false,
      includePartialMessages : true,
      settingsDelivery       : "initialize",
      settings               : {
        disableBundledSkills      : true,
        disableWorkflows          : true,
        disableRemoteControl      : true,
        disableClaudeAiConnectors : true,
        enableArtifact            : false,
        permissions               : { deny },
      },
    };
  }

  export function mcp(server: string, input: number, model: string, key = ""): Parameters<Query["setMcpServers"]>[0] {
    return server ? { [MCP]: { type: "http", url: ClaudeSub.url(server, input, model, key), alwaysLoad: true, timeout: OUTLASTS_CLAUDE_CODES_MCP_TIMEOUT } } : {};
  }

  export function url(server: string, input: number, model: string, key = ""): string {
    return server + "?prefix=mcp__" + MCP + "__&vendor=claude-sub&model=" + encodeURIComponent(model) + "&input=" + input + (key === "" ? "" : "&claude=" + encodeURIComponent(key));
  }

  export function budget(key: string, route: string): { imgs: number; bytes: number } {
    const b = BUDGETS.get(key);
    return b?.route === route ? { imgs: b.imgs(), bytes: b.bytes() } : { imgs: 0, bytes: 0 };
  }


  export function slot(ask: Ask, signal: AbortSignal): Promise<boolean> {
    return new Promise((ok) => {
      if (signal.aborted) {
        return ok(false);
      }
      const off = () => {
        SLOTS.waits = SLOTS.waits.filter((w) => w !== wait);
        ok(false);
      };
      const wait: Wait = { imp: ask.yields === true, n: SLOTS.n++, go: () => (signal.removeEventListener("abort", off), ok(true)) };
      signal.addEventListener("abort", off, { once: true });
      SLOTS.waits.push(wait);
      ClaudeSub.grant();
    });
  }

  export function grant(): void {
    SLOTS.waits.sort((a, b) => Number(a.imp) - Number(b.imp) || a.n - b.n);
    while (SLOTS.busy < SUMS) {
      const wait = SLOTS.waits.shift();
      if (wait === undefined) {
        return;
      }
      SLOTS.busy += 1;
      wait.go();
    }
  }

  export function free(): void {
    SLOTS.busy -= 1;
    ClaudeSub.grant();
  }

  export function start(sdk: Sdk, bin: string, ask: Ask, held: boolean): Code {
    const box = ClaudeSub.inbox(cache_ttl(ask.who));
    let gone = () => {};
    const exit = new Promise<void>((ok) => (gone = ok));
    if (held) {
      void exit.then(ClaudeSub.free);
    }
    const code = { box, proc: null, exit, gone, steered: false, imgs: 0, bytes: 0, key: crypto.randomUUID() } as Omit<Code, "q"> as Code;
    const spawn = (o: SpawnOptions) => {
      const proc = child.spawn(o.command, o.args, { cwd: o.cwd, env: o.env, signal: o.signal, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
      code.proc = proc;
      proc.once("exit", gone);
      proc.once("error", () => proc.pid === undefined && gone());
      return proc;
    };
    const hooks = {
      PostToolBatch : [{ hooks: [() => Promise.resolve(ClaudeSub.after_tools(code, ask))] }],
    };
    const options = { ...ClaudeSub.options(ask, new AbortController(), sdk.BUILTIN_TOOL_NAMES, sdk.SYSTEM_PROMPT_DYNAMIC_BOUNDARY), pathToClaudeCodeExecutable: bin, spawnClaudeCodeProcess: spawn, hooks };
    try {
      code.q = sdk.query({ prompt: box.read(), options });
    } catch (err) {
      gone();
      throw err;
    }
    return code;
  }

  export function close(code: Code): Promise<void> {
    BUDGETS.delete(code.key);
    code.box.close();
    try {
      code.q.close();
    } catch {}
    if (code.proc === null || code.proc.exitCode !== null || code.proc.signalCode !== null) {
      code.gone();
    }
    return code.exit;
  }

  export function read(code: Code): Promise<IteratorResult<SDKMessage>> {
    const next = code.q.next().catch((err: unknown) => {
      throw new Died(err_why(err));
    });
    next.catch(() => {});
    return next;
  }

  export async function connect(code: Code, server: string, input: number, model: string, signal: AbortSignal): Promise<string | null> {
    if (server === "") {
      return null;
    }
    BUDGETS.set(code.key, { route: new URL(server).pathname, imgs: () => code.imgs, bytes: () => code.bytes });
    const out = await Agent.unless_stopped(code.q.setMcpServers(ClaudeSub.mcp(server, input, model, code.key)), signal);
    const err = out?.errors?.ki;
    return err === undefined ? null : "claude-sub couldn't reach Ki's tools: " + err;
  }

  // when a limit Claude Code told resets (ms since 1970; null: not told).
  // It tells seconds
  export function reset(info: SDKRateLimitInfo): number | null {
    const at = info.resetsAt;
    return typeof at === "number" && at > 0 ? (at < 1e12 ? at * 1e3 : at) : null;
  }

  export function off(ask: Ask, off: Off, acted: boolean, cap: Cap): Partial<End> {
    if (ask.patient !== true) {
      console.error(ask.model + ": " + off.say.slice(0, 300));
    }
    return { text: off.say, why: off.why, stop: "down", off: true, acted, until: off.until, limits: off.limits, cap };
  }

  export async function run(ask: Ask, on: (ev: Event) => void, signal: AbortSignal, limit: Limit): Promise<Partial<End>> {
    if (!config.config_usable().includes("claude-sub")) {
      return { text: SIGN_IN, stop: "down", off: true };
    }
    const bin = await ClaudeSub.bin();
    const sdk = await ClaudeSub.sdk();
    let seen: Live[] = [];
    let said = false;
    const emit: Emit = (kind, text, fresh) => {
      if (signal.aborted) {
        return;
      }
      said = true;
      live_push(seen, kind, text, fresh);
      on({ $: "Delta", kind, text, fresh });
    };
    const done: Array<Extract<Event, { $: "Entry" }> | Say> = [];
    const started = new Set<string>();
    const turn = ask.steer !== undefined;
    const init_steers: Say[] = [...(ask.taken ?? [])];
    const log = (ev: Event) => {
      said = true;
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
    let code: Code | null = null;
    let lead: string[] = [];
    let ended_ok = false;
    let fail_why = "";
    try {
      for (let tries = 0; !signal.aborted; ) {
        const input_tokens = Pick.input(Pick.named(ask, config.OFFER.catalog), config.OFFER.catalog);
        if (code === null) {
          const pre = await AskAI.steered(ask);
          if (pre !== null) {
            if (done.length === 0) {
              init_steers.push(pre);
            } else {
              steered(pre);
            }
          }
          const blocks = ask.blocks.filter((b) => b.text !== "");
          const extra = done.length > 0 ? AskAI.handoff(done, started).filter((b) => b.text !== "") : [];
          const parts = [...blocks, ...(ask.handoff ?? []), ...init_steers, ...extra];
          const mark = blocks.slice(0, -1).findLastIndex((b) => b.mark);
          const text_bytes = Buffer.byteLength(ask.system) + Buffer.byteLength(ask.own ?? "") + parts.reduce((n, p) => n + Buffer.byteLength(p.text), 0);
          const fit = await Limit.fit_claude_parts(input_tokens, parts, text_bytes);
          if (typeof fit === "string") {
            return { text: fit, stop: "fail" };
          }
          const held = ask.patient === true;
          if (held && !(await ClaudeSub.slot(ask, signal))) {
            return {};
          }
          code = ClaudeSub.start(sdk, bin, ask, held);
          const fail = await ClaudeSub.connect(code, ask.server, input_tokens, ask.model, signal);
          if (fail !== null) {
            return { text: fail, stop: "down" };
          }
          if (signal.aborted) {
            return {};
          }
          code.imgs = fit.reduce((n, p) => n + (p.imgs?.length ?? 0), 0);
          code.bytes = text_bytes + fit.reduce((n, p) => n + (p.imgs ?? []).reduce((s, img) => s + img.data.length, 0), 0);
          code.box.put(fit, mark);
        } else {
          const res = await ClaudeSub.go_on(code, ask, lead, input_tokens, steered);
          if (res === "rebuild") {
            void ClaudeSub.close(code);
            code = null;
            lead = [];
            continue;
          }
          if (res !== null) {
            return { text: res.error, stop: "fail" };
          }
        }
        let got: Out | null;
        try {
          got = await ClaudeSub.turn(code, ask, emit, log, signal, acted, () => (seen = []));
        } catch (err) {
          if (!ClaudeSub.died_before_saying(err, said, signal) || tries > 0) {
            throw err;
          }
          tries += 1;
          void ClaudeSub.close(code);
          code = null;
          continue;
        }
        if (got?.steered === true) {
          lead = [];
          continue;
        }
        if (got === null || got.limit === undefined) {
          ended_ok = got?.ok === true;
          fail_why = got?.text ?? got?.why ?? "";
          return got === null ? {} : { ...got, acted: acted.v };
        }
        lead = [Prompts.prompt("go-on")];
        limit.n += 1;
        const keep_code_across_limit = acted.v;
        if (!keep_code_across_limit) {
          void ClaudeSub.close(code);
          code = null;
        }
        const off = await Limit.hit(limit, got.limit.until, acted.v, got.limit.text, got.limit.usage);
        if (off !== null) {
          fail_why = off.say;
          return ClaudeSub.off(ask, off, acted.v, got.limit.usage ? "usage" : "rate");
        }
        if (signal.aborted) {
          return {};
        }
        if (seen.length > 0) {
          Agent.fail(got.limit.text || "limit", seen, "limit").entries.forEach((e) => on({ $: "Entry", ...e }));
          seen = [];
        }
      }
      return {};
    } catch (err) {
      fail_why = err_why(err);
      throw err;
    } finally {
      if (code !== null) {
        void ClaudeSub.close(code);
      }
      if (signal.aborted) {
        Agent.fail("stopped", seen).entries.forEach((e) => on({ $: "Entry", ...e }));
      } else if (!ended_ok && seen.length > 0) {
        Agent.fail(fail_why || "failed", seen).entries.forEach((e) => on({ $: "Entry", ...e }));
      }
    }
  }

  // a kept Claude Code's turn goes on (after a limit's reset: lead), with
  // the messages steered in since, in one message: two would start two turns;
  // returns "rebuild" when adding steered images requires evicting past images
  export async function go_on(code: Code, ask: Ask, lead: string[], input_tokens: number, on_steer: (say: Say) => void): Promise<"rebuild" | { error: string } | null> {
    const say = await AskAI.steered(ask);
    if (say !== null) {
      on_steer(say);
    }
    const lead_parts = lead.map((text) => ({ text: AskAI.labeled({ text, imgs: [], from: Prompts.sender("ki") }) }));
    const added_text = lead_parts.reduce((n, p) => n + Buffer.byteLength(p.text), 0) + (say === null ? 0 : Buffer.byteLength(say.text));
    const max_imgs = Limit.claude_max_images(input_tokens);
    let steered = say;
    if (say !== null && say.imgs.length > 0) {
      const next_count = code.imgs + say.imgs.length;
      if (next_count > max_imgs) {
        return "rebuild";
      }
      const crossing_many = code.imgs <= CLAUDE_MEDIA.many && next_count > CLAUDE_MEDIA.many;
      const fitted = await Limit.fit_claude_images(say.imgs, code.imgs);
      const added_imgs = fitted.reduce((s, img) => s + img.data.length, 0);
      if (crossing_many || code.bytes + added_text + added_imgs > CLAUDE_MEDIA.request) {
        return "rebuild";
      }
      const bad = await Limit.check_media("claude-sub", input_tokens, fitted, code.bytes + added_text, code.imgs);
      if (bad !== null) {
        return { error: bad };
      }
      code.imgs += fitted.length;
      code.bytes += added_text + added_imgs;
      steered = { ...say, imgs: fitted };
    } else {
      code.bytes += added_text;
    }
    const parts = [...lead_parts, ...(steered === null ? [] : [steered])];
    code.box.put(parts.length === 0 ? [{ text: AskAI.labeled({ text: Prompts.prompt("continue"), imgs: [], from: Prompts.sender("ki") }) }] : parts);
    return null;
  }

  export function died_before_saying(err: unknown, said: boolean, signal: AbortSignal): boolean {
    return err instanceof Died && !said && !signal.aborted;
  }

  // after a batch of tool calls, before the next request, the turn stops,
  // the tools' results in, for steered messages, which go on it in our words
  // (go_on), not Claude Code's
  export function after_tools(code: Code, ask: Ask): SyncHookJSONOutput {
    code.steered = ask.steer?.pending() === true;
    return code.steered ? { continue: false, stopReason: STEERING } : {};
  }

  export function limit_ended(whole: boolean, hit: boolean, info: SDKRateLimitInfo | null): boolean {
    return !whole && (hit || info?.status === "rejected");
  }

  export async function turn(code: Code, ask: Ask, emit: Emit, log: (ev: Event) => void, signal: AbortSignal, acted: { v: boolean }, fresh: () => void): Promise<Out | null> {
    const stopped = new Promise<"stop">((ok) => (signal.aborted ? ok("stop") : signal.addEventListener("abort", () => ok("stop"), { once: true })));
    let info: SDKRateLimitInfo | null = null;
    let hit = false;
    let err: string | undefined;
    code.steered = false;
    for (;;) {
      const r = await Promise.race([ClaudeSub.read(code), stopped]);
      if (r === "stop") {
        return null;
      }
      if (r.done) {
        throw new Died(DIED);
      }
      const msg = r.value;
      if (msg.type === "stream_event" && msg.parent_tool_use_id === null) {
        ClaudeSub.live(msg.event, emit);
        const used = msg.event.type === "message_start" ? ClaudeSub.used(msg.event.message.usage ?? {}) : null;
        if (used !== null) {
          Agent.cached(ask, used.read, used.write, used.input);
        }
      }
      if (msg.type === "rate_limit_event") {
        info = msg.rate_limit_info;
      }
      if (msg.type === "assistant" && msg.error === undefined) {
        ClaudeSub.entries(msg.message.content).forEach((e) => log({ $: "Entry", ...e }));
        acted.v ||= msg.message.content.some((b) => b.type === "tool_use" && !WEB.includes(b.name));
        fresh();
      }
      if (msg.type === "assistant" && msg.error === "authentication_failed") {
        await ClaudeSub.settle(code);
        return { text: SIGN_IN };
      }
      hit ||= msg.type === "assistant" && msg.error === "rate_limit";
      err = msg.type === "assistant" ? msg.error ?? err : err;
      if (msg.type === "user" && Array.isArray(msg.message.content)) {
        for (const e of ClaudeSub.backs(msg.message.content)) {
          code.imgs += e.imgs?.length ?? 0;
          code.bytes += (e.imgs ?? []).reduce((s, img) => s + img.data.length, 0);
          log({ $: "Entry", ...e });
        }
      }
      if (msg.type !== "result") {
        continue;
      }
      const ok = msg.subtype === "success" && !msg.is_error;
      const why = msg.subtype === "success" ? msg.result : msg.errors.join("; ");
      if (ClaudeSub.limit_ended(ok, hit, info)) {
        return { limit: { until: info && ClaudeSub.reset(info), text: why, usage: info?.status === "rejected" } };
      }
      if (ok && code.steered) {
        return { steered: true };
      }
      if (!ok) {
        const said = (err ? err + ": " : "") + (why || msg.subtype);
        if (ask.patient !== true) {
          console.error("claude-sub: " + said.slice(0, 300));
        }
        return { text: BUSY_ERRORS.includes(err ?? "") ? BUSY : Agent.said(said), why: said, stop: "down", off: err !== undefined && OFF.includes(err), long: TOO_LONG.test(why) };
      }
      return { ok: true, text: msg.result.trim() };
    }
  }

  export async function settle(code: Code): Promise<void> {
    for (;;) {
      const r = await ClaudeSub.read(code);
      if (r.done || r.value.type === "result") {
        return;
      }
    }
  }

  export function backs(content: unknown[]): Array<{ kind: "echo"; text: string; of: string; imgs: Img[] }> {
    const results = content.filter((b) => get(b, "type") === "tool_result");
    return results.map((b) => {
      const body = get(b, "content");
      const imgs = (Array.isArray(body) ? body : []).flatMap((part: unknown) => {
        const img = get(part, "source");
        const type = get(img, "media_type");
        const data = get(img, "data");
        return get(part, "type") === "image" && get(img, "type") === "base64" && typeof type === "string" && typeof data === "string" ? [{ type, data }] : [];
      });
      return { kind: "echo", text: (get(b, "is_error") ? "error: " : "") + (AskAI.show(body) || "(no output)"), of: text_of(get(b, "tool_use_id")), imgs };
    });
  }

  // the messages Claude Code reads, as they come; closed: it ends. A put's
  // text `mark` (-1: none) ends a cache entry, matching env's TTL: the view's
  // last whole block (Memory.view), so a turn reads the view the turn
  // before cached. One only: a request takes four, and Claude Code marks
  // three of its own: our system prompt's shared part, before the
  // boundary, its own part (ClaudeSub.options), and its last message
  export function inbox(ttl: "5m" | "1h" = "1h") {
    const mark_ctl = { type: "ephemeral", ttl };
    const queue: SDKUserMessage[] = [];
    let wake = () => {};
    let shut = false;
    const push = (content: unknown[]) => {
      queue.push({ type: "user", message: { role: "user", content: content as Exclude<SDKUserMessage["message"]["content"], string> }, parent_tool_use_id: null });
      wake();
    };
    const put = (parts: Array<{ text: string; imgs?: Img[] }>, mark = -1) => push(parts.flatMap((p, k) => {
      const imgs = (p.imgs ?? []).map(ClaudeSub.image);
      if (k !== mark) {
        return [{ type: "text", text: p.text }, ...imgs];
      }
      if (imgs.length > 0) {
        return [{ type: "text", text: p.text }, ...imgs.slice(0, -1), { ...imgs[imgs.length - 1], cache_control: mark_ctl }];
      }
      return [{ type: "text", text: p.text, cache_control: mark_ctl }];
    }));
    const close = () => {
      shut = true;
      wake();
    };
    async function* read(): AsyncGenerator<SDKUserMessage> {
      for (;;) {
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
          yield next;
        }
        if (shut) {
          return;
        }
        await new Promise<void>((ok) => (wake = ok));
      }
    }
    return { put, close, read };
  }

  export function image(img: Img): object {
    return { type: "image", source: { type: "base64", media_type: img.type, data: img.data } };
  }

  export function used(u: { input_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown }): { read: number; write: number; input: number } | null {
    const n = (x: unknown) => (typeof x === "number" ? x : 0);
    return typeof u.input_tokens === "number" ? { read: n(u.cache_read_input_tokens), write: n(u.cache_creation_input_tokens), input: u.input_tokens } : null;
  }

  export function live(ev: { type: string; content_block?: { type: string; name?: string }; delta?: { type?: string; text?: string; thinking?: string; partial_json?: string; stop_reason?: unknown } }, on: Emit): void {
    const block = ev.content_block;
    const delta = ev.delta;
    if (ev.type === "content_block_start" && block?.type.endsWith("tool_use") === true) {
      on("tool", (block.name ?? "") + " ", true);
    }
    if (ev.type === "content_block_start" && block?.type.endsWith("thinking") === true) {
      on("mind", "", true);
    }
    if (delta?.type === "thinking_delta") {
      on("mind", delta.thinking ?? "");
    }
    if (delta?.type === "text_delta") {
      on("reply", delta.text ?? "");
    }
    if (delta?.type === "input_json_delta") {
      on("tool", delta.partial_json ?? "");
    }
  }

  export function entries(out: Array<{ type: string; text?: string; thinking?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown; citations?: unknown }>): Entry[] {
    const entries: Entry[] = [];
    for (const b of out) {
      const entry = ClaudeSub.entry(b);
      const top = entries[entries.length - 1];
      if (entry?.kind === "reply" && top?.kind === "reply") {
        top.text += entry.text;
      } else if (entry !== null) {
        entries.push(entry);
      }
    }
    const cited = out.flatMap((b) => (b.type === "text" && Array.isArray(b.citations) ? (b.citations as unknown[]) : [])).map((c) => {
      const url = get(c, "url");
      return typeof url === "string" ? [text_of(get(c, "title")), url].filter(Boolean).join(" ") : text_of(get(c, "document_title"));
    });
    const lines = [...new Set(cited)].filter(Boolean);
    const sources: Entry[] = lines.length > 0 ? [{ kind: "echo", text: "sources:\n" + lines.join("\n") }] : [];
    return [...entries, ...sources].map((e) => ({ ...e, text: e.text.trim() })).filter((e) => e.text);
  }

  export function entry(b: { type: string; text?: string; thinking?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown }): Entry | null {
    switch (b.type) {
      case "text": {
        return { kind: "reply", text: b.text ?? "" };
      }
      case "thinking": {
        return { kind: "mind", text: b.thinking ?? "" };
      }
      case "tool_use":
      case "server_tool_use": {
        return { kind: "tool", text: (b.name ?? "") + " " + JSON.stringify(b.input), of: b.id };
      }
    }
    if (!b.type.endsWith("_tool_result")) {
      return null;
    }
    return { kind: "echo", text: ClaudeSub.result_text(b.content) || "(no output)", of: b.tool_use_id };
  }

  export function result_text(c: unknown): string {
    if (Array.isArray(c)) {
      return c.map((r: unknown) => String(get(r, "title")) + " " + String(get(r, "url"))).join("\n");
    }
    const code = get(c, "error_code");
    if (typeof code === "string") {
      return "error: " + code;
    }
    if (get(c, "type") === "web_fetch_result") {
      return text_of(get(get(c, "content"), "title")) + " " + text_of(get(c, "url"));
    }
    const stderr = get(c, "stderr");
    const err = typeof stderr === "string" ? stderr : "";
    if (String(get(c, "type")).startsWith("encrypted")) {
      return ("(output encrypted by the API)\n" + err).trim();
    }
    const stdout = get(c, "stdout");
    if (typeof stdout === "string") {
      return (stdout + err).trim();
    }
    return JSON.stringify(c);
  }

}
