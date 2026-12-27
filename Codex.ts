import * as fs from "node:fs";
import * as path from "node:path";
import type { AccountLoginCompletedNotification, AccountRateLimitsUpdatedNotification, AgentMessageDeltaNotification, DynamicToolCallOutputContentItem, DynamicToolCallParams, DynamicToolCallResponse, ErrorNotification, GetAccountRateLimitsResponse, GetAccountResponse, InitializeParams, ItemCompletedNotification, ItemStartedNotification, LoginAccountResponse, RateLimitReachedType, RateLimitSnapshot, ReasoningSummaryPartAddedNotification, ReasoningSummaryTextDeltaNotification, ThreadItem, ThreadStartParams, ThreadStartResponse, ThreadTokenUsageUpdatedNotification, Turn, TurnCompletedNotification, TurnStartParams, TurnStartResponse, UserInput } from "./CodexTypes.ts";
import { AskAI, type Ask, type Block, type End, type Event, type Img, type Media, type Try } from "./AskAI.ts";
import { Agent, BUSY, type Emit, type Tool } from "./Agent.ts";
import { Harness } from "./Harness.ts";
import * as config from "./Config.ts";
import { CODEX_AUDIO_MAX, CODEX_AUDIO_TOTAL_MAX, Limit, type Off } from "./Limit.ts";
import { read_media_file, type ReadMediaResult } from "./Media.ts";
import { OpenAI } from "./OpenAI.ts";
import { Pick, STATIC_MODELS, type Modality } from "./Pick.ts";
import * as Prompts from "./Prompts.ts";
import { bytes_label, bytes_over, codex_media, live_push, media_by_type, media_unsupported, type Live } from "./View.ts";
import { err_why } from "./Err.ts";
import { Gone, json_rpc, type Msg } from "./JsonRpc.ts";
import { get, list, str } from "./Json.ts";
import { VERSION } from "./Update.ts";

// the ChatGPT plan (openai-sub, #197): OpenAI's own Codex app server, one
// for all of Ki's calls, over JSON-RPC on its stdio; each agent's thread
// holds only Ki's system prompt and tools: a call sends Ki's view as one
// turn, then reverts it, so the next reads the same start from the cache

// a thread's: its notifications, and the tool calls it asks Ki to run
type Hear = { note: (m: Msg) => void; call: (p: DynamicToolCallParams) => Promise<DynamicToolCallResponse> };

// pool: its threads; threads: those in a turn, by id; turns: how many run
// now; retired: a sign-in changed, so it ends once they did
type App = {
  call    : <T>(method: string, params: unknown) => Promise<T>;
  pool    : Thread[];
  threads : Map<string, Hear>;
  notes   : Set<(m: Msg) => void>;
  exited  : Promise<void>;
  kill    : () => void;
  auth    : number;
  turns   : number;
  retired : boolean;
};

// key: what the thread was started with; who: the agent (of its chat, in
// its role) it's for, the only one it serves; turns: how many it ran
type Thread = { id: string; key: string; who: string; busy: boolean; turns: number; had_audio: boolean };

type Out = Partial<End> & { limit?: { usage: boolean; why: string; kind: string; reached: RateLimitReachedType | null } };

// what Codex runs with: its update check, analytics, its own tools beyond
// web search (shell, apps, plugins, browser, computer use, goals, images,
// memories, skills, hooks, subagents), and the texts it tells the model of
// them, all off; its sign-in in its home's auth.json, not a keychain
const CONFIG = {
  check_for_update_on_startup : false,
  cli_auth_credentials_store  : "file",
  web_search                  : "live",
  analytics                   : { enabled: false },
  feedback                    : { enabled: false },
  history                     : { persistence: "none" },
  agents                      : { enabled: false },
  skills                      : { include_instructions: false },
  memories                    : { use_memories: false, generate_memories: false },
  tools                       : { experimental_request_user_input: { enabled: false }, update_plan: { enabled: false } },
  features                    : {
    shell_tool: false, unified_exec: false, apps: false, plugins: false, browser_use: false, computer_use: false, in_app_browser: false,
    goals: false, image_generation: false, memories: false, hooks: false, skill_search: false, tool_suggest: false, tool_search: false,
    multi_agent: false, multi_agent_v2: false, js_repl: false, view_image: false, request_permissions_tool: false, sleep_tool: false,
    send_message_to_user_async: false, default_mode_request_user_input: false, remote_control: false, current_time_reminder: false,
    omit_app_server_notification_media: true,
  },
  include_apps_instructions               : false,
  include_collaboration_mode_instructions : false,
  include_permissions_instructions        : false,
  include_environment_context             : false,
};

// a thread can't change the files of the server nor run anything there, and
// asks nobody first; every approval or question it asks anyway is declined
const THREAD: Partial<ThreadStartParams> = { approvalPolicy: "never", sandbox: "read-only", ephemeral: false };

const DECLINE: Record<string, unknown> = {
  "item/commandExecution/requestApproval" : { decision: "decline" },
  "item/fileChange/requestApproval"       : { decision: "decline" },
  "item/tool/requestUserInput"            : { answers: {} },
  "mcpServer/elicitation/request"         : { action: "decline", content: null, _meta: null },
  applyPatchApproval                      : { decision: { denied: { rejection: "Ki runs no changes here" } } },
  execCommandApproval                     : { decision: { denied: { rejection: "Ki runs no commands here" } } },
};

const CODEX_MEDIA_NOTE = " In Code Mode, forward any data:image/... or data:audio/... lines returned by this tool with image() or audio().";
const AUDIO_LIMIT_ERR = /audio_too_long|audio_too_large|audio input is too (?:long|large)|combined audio input is too large|exceeds maximum duration/i;

const SIGN_IN = "openai-sub is not signed in, or its sign-in expired: run `ki serve chatgpt login` on the server";

const DIED = "Codex ended early";

// Codex keeps each turn's rollout, reverted or not: a thread this many turns
// old is deleted with them, and the next call starts a new one
const TURNS = 50;

// no word on a turn this long, while none of Ki's tools runs for it: it's
// given up
const IDLE = 1200e3;
const INTERRUPT_WAIT = 10e3;

const DEVICE = 15 * 60e3;

const OFF = ["modelNotFound", "badRequest"];
const BUSY_ERRORS = ["serverOverloaded", "internalServerError", "httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected", "responseTooManyFailedAttempts"];

const STATE = { app: null as Promise<App> | null, cleaned: false };

export namespace Codex {

  // its version's settings as -c key=value (TOML) arguments
  export function flags(obj: object, at = ""): string[] {
    return Object.entries(obj).flatMap(([k, v]: [string, unknown]) => (typeof v === "object" && v !== null ? Codex.flags(v, at + k + ".") : ["-c", at + k + "=" + JSON.stringify(v)]));
  }

  export function auth_file(): string {
    return path.join(Harness.home("codex"), "auth.json");
  }

  export function auth_time(): number {
    return fs.statSync(Codex.auth_file(), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  }

  // the server's app server, started again if it ended or the sign-in
  // changed (the one before ends once its turns did); its first start
  // deletes the threads an earlier one left
  export async function app(): Promise<App> {
    const was = STATE.app === null ? null : await STATE.app.catch(() => null);
    if (was !== null && was.auth !== Codex.auth_time()) {
      STATE.app = null;
      was.retired = true;
      Codex.done_with(was);
    }
    if (STATE.app === null) {
      const clean = !STATE.cleaned;
      STATE.cleaned = true;
      const started = Codex.spawn(clean);
      STATE.app = started;
      const gone = () => (STATE.app === started ? (STATE.app = null) : null);
      started.then((a) => a.exited.then(gone), gone);
    }
    return STATE.app;
  }

  export async function spawn(clean: boolean, say?: (text: string) => void): Promise<App> {
    const bin = await Harness.bin("codex", say);
    const home = Harness.home("codex");
    if (clean) {
      for (const dir of ["sessions", "archived_sessions"]) {
        fs.rmSync(path.join(home, dir), { recursive: true, force: true });
      }
    }
    const auth = Codex.auth_time();
    const proc = Bun.spawn([bin, ...Codex.flags(CONFIG)], { cwd: home, env: { ...process.env, CODEX_HOME: home }, stdin: "pipe", stdout: "pipe", stderr: "ignore", windowsHide: true });
    const threads = new Map<string, Hear>();
    const notes = new Set<(m: Msg) => void>();
    const heard = (m: Msg) => {
      threads.get(str(get(m.params, "threadId")) ?? "")?.note(m);
      notes.forEach((hear) => hear(m));
    };
    const { call, notify, exited } = json_rpc(proc, heard, (m) => Codex.answer(threads, m));
    void exited.then(() => threads.forEach((t) => t.note({ method: "ki/exited" })));
    const app: App = { call, pool: [], threads, notes, exited, kill: () => proc.kill(), auth, turns: 0, retired: false };
    try {
      const init: InitializeParams = { clientInfo: { name: "ki", title: "Ki", version: VERSION }, capabilities: { experimentalApi: true, requestAttestation: false } };
      await call("initialize", init);
      notify("initialized", {});
    } catch (err) {
      proc.kill();
      throw err;
    }
    return app;
  }

  // a retired app server with no turn left: its threads deleted, ended
  export function done_with(app: App): void {
    if (!app.retired || app.turns > 0) {
      return;
    }
    const deleted = Promise.all(app.pool.map((t) => app.call("thread/delete", { threadId: t.id }).catch(() => {})));
    void Promise.race([deleted, Bun.sleep(5e3)]).then(app.kill);
  }

  // what Ki answers Codex's requests: a thread's tool call runs; every
  // approval or question is declined
  export async function answer(threads: Map<string, Hear>, m: Msg): Promise<unknown> {
    if (m.method === "item/tool/call") {
      const p = m.params as DynamicToolCallParams;
      const hear = threads.get(p.threadId);
      return hear === undefined ? { contentItems: [{ type: "inputText", text: "No such call." }], success: false } : hear.call(p);
    }
    if (m.method !== undefined && Object.hasOwn(DECLINE, m.method)) {
      return DECLINE[m.method];
    }
    throw new Error("Ki declines " + String(m.method));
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
    const done = Codex.run(ask, on, abort.signal, limit).then(
      (out) => abort.signal.aborted || Object.assign(end, out),
      (err: unknown) => (end.text ||= err_why(err)),
    ).then(() => {
      end.ok = end.ok && !abort.signal.aborted;
      if (!end.ok) {
        end.cut = undefined;
      }
      return end;
    });
    return { wake, stop, done };
  }

  export async function run(ask: Ask, on: (ev: Event) => void, signal: AbortSignal, limit: Limit): Promise<Partial<End>> {
    let seen: Live[] = [];
    let said = false;
    const emit: Emit = (kind, text, fresh, at) => {
      if (signal.aborted) {
        return;
      }
      said = true;
      live_push(seen, kind, text, fresh, at);
      on({ $: "Delta", kind, text, fresh, at });
    };
    const log = (ev: Event) => {
      said = true;
      on(ev);
    };
    const acted = { v: false };
    let ended_ok = false;
    let fail_why = "";
    try {
      for (let tries = 0; ; tries++) {
        try {
          const out = await Codex.thread_run(ask, emit, log, signal, limit, acted, (why?: string) => {
            if (why !== undefined && seen.length > 0) {
              Agent.fail(why, seen, "limit").entries.forEach((e) => on({ $: "Entry", ...e }));
            }
            seen = [];
          });
          ended_ok = out.ok === true;
          fail_why = out.text ?? out.why ?? "";
          return out;
        } catch (err) {
          if (!(err instanceof Gone) || said || signal.aborted || tries > 0) {
            fail_why = err_why(err);
            throw err;
          }
        }
      }
    } finally {
      if (signal.aborted) {
        Agent.fail("stopped", seen).entries.forEach((e) => on({ $: "Entry", ...e }));
      } else if (!ended_ok && seen.length > 0) {
        Agent.fail(fail_why || "failed", seen).entries.forEach((e) => on({ $: "Entry", ...e }));
      }
    }
  }

  // the call on one of its agent's threads: a turn of Ki's view; after a
  // usage limit's wait, the same again, or one that goes on from where the
  // first stopped if that ran a tool; at the end, back to the thread's start
  export async function thread_run(ask: Ask, emit: Emit, log: (ev: Event) => void, signal: AbortSignal, limit: Limit, acted: { v: boolean }, fresh: (why?: string) => void): Promise<Partial<End>> {
    if (!config.config_usable().includes("openai-sub")) {
      return { text: SIGN_IN, stop: "down", off: true };
    }
    const app = await Codex.app();
    const tools = await Codex.tools(ask, signal);
    if (signal.aborted) {
      return {};
    }
    app.turns += 1;
    try {
      return await Codex.on_thread(app, ask, tools, emit, log, signal, limit, acted, fresh);
    } finally {
      app.turns -= 1;
      Codex.done_with(app);
    }
  }

  // a thread that isn't back at its start cleanly (a turn that hung, ended
  // with its app server, or whose revert failed) is deleted, never used again
  export async function on_thread(app: App, ask: Ask, tools: Tool[], emit: Emit, log: (ev: Event) => void, signal: AbortSignal, limit: Limit, acted: { v: boolean }, fresh: (why?: string) => void): Promise<Partial<End>> {
    const modalities = Pick.modalities(ask, config.OFFER.catalog);
    const say = await AskAI.steered(ask);
    const keep = (b: Block) => b.text !== "" || (b.imgs?.length ?? 0) > 0 || (b.media?.length ?? 0) > 0;
    const whole = [...ask.blocks, ...(ask.handoff ?? []), ...(say === null ? [] : [{ text: say.text, mark: false, imgs: say.imgs, ...(say.media === undefined ? {} : { media: say.media }) }])].filter(keep);
    let thread = await Codex.thread(app, ask, tools);
    let input = await Codex.input(whole, modalities, ask.model, signal);
    let first: string | null = null;
    let clean = true;
    let drop_thread = false;
    let audio_retried = false;
    try {
      for (;;) {
        if (signal.aborted) {
          return {};
        }
        if (has_audio(input)) {
          thread.had_audio = true;
        }
        const got = await Codex.turn(app, thread, ask, tools, input, emit, log, signal, acted, fresh).catch((err: unknown) => {
          clean = false;
          throw err;
        });
        first ??= got.turn;
        if (
          got.out.ok !== true
          && got.out.limit === undefined
          && !audio_retried
          && !acted.v
          && !got.replied
          && has_audio(input)
          && AUDIO_LIMIT_ERR.test(got.out.why ?? got.out.text ?? "")
        ) {
          audio_retried = true;
          fresh();
          Codex.drop(app, thread);
          first = null;
          thread = await Codex.thread(app, ask, tools);
          input = await Codex.input(whole, modalities, ask.model, signal, true);
          continue;
        }
        if (got.out.cut === true || got.drop === true) {
          drop_thread = true;
        }
        if (got.out.limit === undefined) {
          return { ...got.out, acted: acted.v };
        }
        const snap = await Codex.rate_limits(app);
        const reached = snap?.rateLimitReachedType ?? got.out.limit.reached;
        if (/^workspace_/.test(reached ?? "")) {
          if (ask.patient !== true) {
            console.error("openai-sub: " + got.out.limit.kind + ": " + got.out.limit.why.slice(0, 300));
          }
          return { text: Agent.said(got.out.limit.why), why: got.out.limit.why, stop: "down", off: true, acted: acted.v };
        }
        limit.n += 1;
        const until = Codex.until(snap);
        const off = await Limit.hit(limit, until, acted.v, got.out.limit.why, got.out.limit.usage);
        if (off !== null) {
          return Codex.off(ask, off, acted.v);
        }
        if (signal.aborted) {
          return {};
        }
        fresh(got.out.limit.why || "limit");
        if (acted.v) {
          input = await Codex.input([{ text: AskAI.labeled({ text: Prompts.prompt("go-on"), imgs: [], from: Prompts.sender("ki") }), mark: false }], modalities, ask.model, signal);
        } else {
          const back = await Codex.revert(app, thread, first);
          first = null;
          if (!back) {
            throw new Gone(DIED);
          }
        }
      }
    } finally {
      if (thread.had_audio || drop_thread) {
        Codex.drop(app, thread);
      } else if (first !== null) {
        await Codex.revert(app, thread, first);
      } else if (!clean) {
        Codex.drop(app, thread);
      }
      thread.busy = false;
      thread.turns += 1;
      if (thread.turns >= TURNS) {
        Codex.drop(app, thread);
      }
    }
  }

  export function off(ask: Ask, off: Off, acted: boolean): Partial<End> {
    if (ask.patient !== true) {
      console.error(ask.model + ": " + off.say.slice(0, 300));
    }
    return { text: off.say, why: off.why, stop: "down", off: true, acted, until: off.until, limits: off.limits, cap: "usage" };
  }

  // Ki's tools for the model, as Codex's dynamic tools
  export async function tools(ask: Ask, signal: AbortSignal): Promise<Tool[]> {
    if (ask.server === "") {
      return [];
    }
    const listed = await Agent.rpc(ask.server + "?provider=openai-sub&model=" + encodeURIComponent(ask.model), signal, "tools/list", {});
    return listed.tools.map((t) => ({ name: t.name, info: t.description, schema: t.inputSchema }));
  }

  // an idle thread of the agent's, in its chat and role, started as this
  // call's would be, else a new one; its others, started otherwise, deleted.
  // A call without searches has no web search
  export async function thread(app: App, ask: Ask, tools: Tool[]): Promise<Thread> {
    const who = JSON.stringify([ask.chat, ask.who]);
    const context = STATIC_MODELS["openai-sub"]?.find((m) => m.id === ask.model || m.label === ask.model)?.input ?? 0;
    const cfg: Record<string, number | string> = {};
    if (context > 0) {
      cfg.model_context_window = context;
      cfg.model_auto_compact_token_limit = context;
    }
    if (!ask.searches) {
      cfg.web_search = "disabled";
    }
    const key = JSON.stringify([who, ask.model, OpenAI.system(ask), tools, ask.searches, context]);
    const idle = app.pool.find((t) => t.key === key && !t.busy);
    if (idle !== undefined) {
      idle.busy = true;
      return idle;
    }
    for (const old of app.pool.filter((t) => t.who === who && t.key !== key && !t.busy)) {
      Codex.drop(app, old);
    }
    const params: ThreadStartParams = {
      ...THREAD,
      model            : ask.model,
      cwd              : Harness.home("codex"),
      baseInstructions : OpenAI.system(ask),
      dynamicTools     : tools.map((t) => ({ type: "function", name: t.name, description: t.name === "view_media" || t.name === "zoom" ? t.info + CODEX_MEDIA_NOTE : t.info, inputSchema: t.schema })),
      config           : Object.keys(cfg).length > 0 ? cfg : null,
    };
    const started = await app.call<ThreadStartResponse>("thread/start", params);
    const thread = { id: started.thread.id, key, who, busy: true, turns: 0, had_audio: false };
    app.pool.push(thread);
    return thread;
  }

  export function drop(app: App, thread: Thread): void {
    if (!app.pool.includes(thread)) {
      return;
    }
    app.pool = app.pool.filter((t) => t !== thread);
    app.call("thread/delete", { threadId: thread.id }).catch(() => {});
  }

  // back to before the turn; a thread that can't be is deleted (false)
  export async function revert(app: App, thread: Thread, turn: string): Promise<boolean> {
    try {
      await app.call("thread/revert", { threadId: thread.id, beforeTurnId: turn });
      return true;
    } catch {
      Codex.drop(app, thread);
      return false;
    }
  }

  function has_audio(items: readonly UserInput[]): boolean {
    return items.some((i) => i.type === "audio");
  }

  function media_note(m: Media, fail: Extract<ReadMediaResult, { ok: false }>): string {
    if (fail.reason === "oversized") {
      const size = fail.size === undefined ? "" : " (" + bytes_over(fail.size, CODEX_AUDIO_MAX) + ")";
      return "[" + m.name + size + " was not attached because it exceeds openai-sub's " + bytes_label(CODEX_AUDIO_MAX) + " inline limit; use download to fetch it to a device.]";
    }
    if (fail.reason === "budget") {
      const size = fail.size === undefined ? "" : " (" + bytes_label(fail.size) + ")";
      return "[" + m.name + size + " was not attached because this turn reached openai-sub's " + bytes_label(CODEX_AUDIO_TOTAL_MAX) + " combined audio limit; use download to fetch it to a device.]";
    }
    return "[Could not attach " + fail.error + "]";
  }

  export async function input(blocks: Block[], modalities: readonly Modality[], model: string, signal?: AbortSignal, omit_audio = false): Promise<UserInput[]> {
    const out: UserInput[] = [];
    const seen = new Set<string>();
    let audio_bytes = 0;
    for (const b of blocks) {
      const text_item: Extract<UserInput, { type: "text" }> | null = b.text !== "" ? { type: "text", text: b.text, text_elements: [] } : null;
      if (text_item !== null) {
        out.push(text_item);
      }
      for (const img of b.imgs ?? []) {
        out.push(Codex.image(img));
      }
      const notes: string[] = [];
      for (const m of b.media ?? []) {
        if (signal?.aborted) {
          break;
        }
        if (seen.has(m.path)) {
          continue;
        }
        seen.add(m.path);
        if (m.missing === true) {
          notes.push("[" + m.name + " was not attached because the stored file is missing.]");
          continue;
        }
        const spec = media_by_type(m.type);
        if (spec?.codex !== true || !modalities.includes(spec.kind)) {
          notes.push("[" + m.name + " (" + m.type + ") was not attached because " + model + " does not accept " + m.type + " natively; use download to fetch it to a device.]");
          continue;
        }
        if (omit_audio) {
          notes.push("[" + m.name + " was not attached because openai-sub rejected the audio for length or combined size; use download and shell to inspect, split, or transcribe it.]");
          continue;
        }
        const got = await read_media_file(m, {
          max_bytes       : CODEX_AUDIO_MAX,
          remaining_bytes : CODEX_AUDIO_TOTAL_MAX - audio_bytes,
          total_budget    : CODEX_AUDIO_TOTAL_MAX,
          provider        : "openai-sub",
          signal,
        });
        if (!got.ok) {
          if (got.reason === "aborted") {
            break;
          }
          notes.push(media_note(m, got));
          continue;
        }
        if (spec.kind === "audio") {
          audio_bytes += got.size;
          out.push({ type: "audio", url: "data:" + spec.type + ";base64," + got.data });
        }
      }
      if (notes.length > 0) {
        if (text_item !== null) {
          text_item.text += "\n" + notes.join("\n");
        } else {
          out.push({ type: "text", text: notes.join("\n"), text_elements: [] });
        }
      }
    }
    return out;
  }

  export function image(img: Img): UserInput {
    return { type: "image", url: "data:" + img.type + ";base64," + img.data };
  }

  // one turn, as it streams: its replies, reasoning, searches and tool
  // calls (Ki's, which it runs, and Codex's own, which it only shows). Only
  // the tools it was given run, for this turn only: one still running as
  // the turn ends is stopped, its result logged before the turn's end
  export async function turn(app: App, thread: Thread, ask: Ask, tools: Tool[], input: UserInput[], emit: Emit, log: (ev: Event) => void, signal: AbortSignal, acted: { v: boolean }, fresh: () => void): Promise<{ turn: string; out: Out; replied: boolean; drop?: boolean }> {
    let done = (_: Turn | null) => {};
    const ended = new Promise<Turn | null>((ok) => (done = ok));
    const replies: string[] = [];
    let failed: string | null = null;
    let id = "";
    const calls = new AbortController();
    const running = new Set<Promise<unknown>>();
    let pending = 0;
    let steering = false;
    let cut = false;
    let compacted = false;
    let batch_done = false;
    let interrupted = false;
    let dirty = false;
    let idle: Timer | undefined;
    let cut_timer: Timer | undefined;
    const interrupt = () => {
      if (interrupted || id === "") {
        return;
      }
      interrupted = true;
      clearTimeout(cut_timer);
      cut_timer = setTimeout(() => {
        dirty = true;
        done(null);
      }, INTERRUPT_WAIT);
      void app.call("turn/interrupt", { threadId: thread.id, turnId: id }).catch(() => {
        dirty = true;
        done(null);
      });
    };
    const quiet = () => {
      clearTimeout(idle);
      idle = running.size === 0 ? setTimeout(() => done(null), IDLE) : undefined;
    };
    quiet();
    const hear: Hear = {
      note: (m) => {
        quiet();
        if (m.method === "ki/exited") {
          done(null);
          return;
        }
        if (m.method === "turn/completed") {
          const turn = (m.params as TurnCompletedNotification).turn;
          if (turn.id === id || id === "") {
            done(turn);
          }
          return;
        }
        if (m.method === "error" && !(m.params as ErrorNotification).willRetry) {
          failed = (m.params as ErrorNotification).error.message;
        }
        if (m.method === "item/started" && (m.params as ItemStartedNotification).item.type === "contextCompaction" && ask.cut !== undefined && !cut && !calls.signal.aborted && !signal.aborted) {
          cut = true;
          compacted = true;
          batch_done = false;
          interrupt();
          return;
        }
        if (cut) {
          return;
        }
        if (m.method === "item/agentMessage/delta" || ((m.method === "item/started" || m.method === "item/completed") && (m.params as ItemStartedNotification).item.type !== "dynamicToolCall")) {
          batch_done = false;
        }
        Codex.heard(ask, m, emit, log, replies, fresh);
        if (m.method === "thread/tokenUsage/updated" && batch_done && !steering && !cut && pending === 0 && !calls.signal.aborted && !signal.aborted && ask.cut?.() === true) {
          cut = true;
          batch_done = false;
          interrupt();
        }
      },
      call: (p) => {
        if (p.turnId !== id || calls.signal.aborted || cut || !tools.some((t) => t.name === p.tool)) {
          return Promise.resolve({ contentItems: [{ type: "inputText", text: p.turnId !== id || calls.signal.aborted || cut ? "This turn is over: the tool didn't run." : "No tool " + p.tool + "." }], success: false });
        }
        pending += 1;
        let open = true;
        const done_call = () => {
          if (open) {
            open = false;
            pending -= 1;
          }
        };
        const job = (async (): Promise<DynamicToolCallResponse> => {
          try {
            acted.v = true;
            const args = p.arguments !== null && typeof p.arguments === "object" ? p.arguments : {};
            log({ $: "Entry", kind: "tool", text: p.tool + " " + JSON.stringify(args), of: p.callId });
            log({ $: "Start", of: p.callId });
            fresh();
            const stop = AbortSignal.any([signal, calls.signal]);
            const out = await Agent.call(ask.server + "?provider=openai-sub&model=" + encodeURIComponent(ask.model), stop, p.tool, args).catch((err: unknown) => ({ text: stop.aborted ? "(stopped)" : err_why(err), fail: true, imgs: [], media: [] }));
            const modalities = Pick.modalities(ask, config.OFFER.catalog);
            const raw_media = out.fail || stop.aborted ? [] : out.media ?? [];
            const attached: Media[] = [];
            const audio_items: DynamicToolCallOutputContentItem[] = [];
            const notes: string[] = [];
            const seen = new Set<string>();
            const strict = p.tool === "view_media";
            let audio_bytes = 0;
            let media_error: string | null = null;
            for (const m of raw_media) {
              if (stop.aborted) {
                break;
              }
              if (seen.has(m.path)) {
                continue;
              }
              seen.add(m.path);
              if (m.missing === true) {
                if (strict) {
                  media_error = m.name + ": missing or unreadable media file.";
                  break;
                }
                notes.push("[" + m.name + " was not attached because the stored file is missing.]");
                continue;
              }
              const spec = media_by_type(m.type);
              if (spec?.codex !== true || !modalities.includes(spec.kind)) {
                if (strict) {
                  media_error = media_unsupported(m.kind, m.type, codex_media(modalities).map((s) => s.type), ask.model);
                  break;
                }
                notes.push("[" + m.name + " (" + m.type + ") was not attached because " + ask.model + " does not accept " + m.type + " natively; use download to fetch it to a device.]");
                continue;
              }
              const got = await read_media_file(m, {
                max_bytes       : CODEX_AUDIO_MAX,
                remaining_bytes : CODEX_AUDIO_TOTAL_MAX - audio_bytes,
                total_budget    : CODEX_AUDIO_TOTAL_MAX,
                provider        : "openai-sub",
                signal          : stop,
              });
              if (!got.ok) {
                if (got.reason === "aborted") {
                  break;
                }
                if (strict) {
                  media_error = got.error;
                  break;
                }
                notes.push(media_note(m, got));
                continue;
              }
              if (spec.kind === "audio") {
                audio_bytes += got.size;
                attached.push(m);
                audio_items.push({ type: "inputAudio", audioUrl: "data:" + spec.type + ";base64," + got.data });
              }
            }
            if (audio_items.length > 0) {
              thread.had_audio = true;
            }
            const fail = out.fail || media_error !== null;
            const base = media_error ?? (out.text || "(no output)");
            const text = !fail && notes.length > 0 ? base + "\n" + notes.join("\n") : base;
            log({ $: "Entry", kind: "echo", text: (fail ? "error: " : "") + text, of: p.callId, imgs: media_error !== null ? undefined : out.imgs, ...(!fail && attached.length > 0 ? { media: attached } : {}) });
            done_call();
            if (!stop.aborted && !cut && pending === 0 && ask.cut?.() === true) {
              cut = true;
              batch_done = false;
              interrupt();
            } else if (!stop.aborted && !cut && pending === 0) {
              batch_done = true;
              if (!steering && ask.steer?.pending() === true) {
                steering = true;
                try {
                  while (!stop.aborted && !cut && pending === 0 && ask.cut?.() !== true && ask.steer.pending()) {
                    const staged = AskAI.stage_steer(ask);
                    if (staged === null) {
                      break;
                    }
                    let committed = false;
                    try {
                      const steer = await Codex.input([{ text: staged.say.text, mark: false, imgs: staged.say.imgs, ...(staged.say.media === undefined ? {} : { media: staged.say.media }) }], modalities, ask.model, stop);
                      if (stop.aborted || cut || pending > 0 || ask.cut?.() === true || steer.length === 0) {
                        break;
                      }
                      const steered_audio = has_audio(steer);
                      await new Promise<unknown>((ok, fail) => {
                        const on_abort = () => fail(new Error("stopped"));
                        stop.addEventListener("abort", on_abort, { once: true });
                        app.call("turn/steer", { threadId: thread.id, expectedTurnId: id, input: steer }).then(ok, fail).finally(() => stop.removeEventListener("abort", on_abort));
                      });
                      if (steered_audio) {
                        thread.had_audio = true;
                      }
                      await staged.commit();
                      committed = true;
                    } catch (err: unknown) {
                      if (!stop.aborted) {
                        console.error("openai-sub: turn/steer failed: " + err_why(err));
                      }
                      break;
                    } finally {
                      if (!committed) {
                        staged.release();
                      }
                    }
                  }
                } finally {
                  steering = false;
                }
                if (!stop.aborted && !cut && batch_done && pending === 0 && ask.cut?.() === true) {
                  cut = true;
                  batch_done = false;
                  interrupt();
                }
              }
            }
            if (media_error !== null) {
              return { contentItems: [{ type: "inputText", text: media_error }], success: false };
            }
            return {
              contentItems: [
                { type: "inputText", text },
                ...(out.imgs ?? []).map((img): DynamicToolCallOutputContentItem => ({ type: "inputImage", imageUrl: "data:" + img.type + ";base64," + img.data })),
                ...audio_items,
              ],
              success: !out.fail,
            };
          } finally {
            done_call();
          }
        })();
        running.add(job);
        quiet();
        return job.finally(() => {
          running.delete(job);
          quiet();
        });
      },
    };
    let reached: RateLimitReachedType | null = null;
    const note = (m: Msg) => {
      if (m.method === "account/rateLimits/updated") {
        const r = (m.params as AccountRateLimitsUpdatedNotification).rateLimits.rateLimitReachedType;
        if (r !== null) {
          reached = r;
        }
      }
    };
    app.notes.add(note);
    app.threads.set(thread.id, hear);
    try {
      const params: TurnStartParams = {
        threadId    : thread.id,
        input,
        effort      : ask.effort === "" ? null : ask.effort,
        summary     : ask.minds === true ? "auto" : "none",
        serviceTier : config.provider_fast("openai-sub") ? "priority" : null,
      };
      id = (await app.call<TurnStartResponse>("turn/start", params)).turn.id;
      signal.addEventListener("abort", interrupt, { once: true });
      if (signal.aborted) {
        interrupt();
      }
      const turn = await ended;
      const cut_out = (): Out => (compacted && !acted.v ? { text: "The request was too long for the model.", why: "context compaction triggered", long: true } : { ok: true, cut: true });
      if (turn === null) {
        interrupt();
        if (signal.aborted) {
          return { turn: id, out: {}, replied: replies.length > 0, drop: true };
        }
        if (cut) {
          return { turn: id, out: cut_out(), replied: replies.length > 0, drop: true };
        }
        throw new Gone(DIED);
      }
      const out = signal.aborted ? {} : cut && (turn.status === "interrupted" || turn.status === "completed") ? cut_out() : Codex.outcome(ask, turn, replies, failed, reached);
      return { turn: id, out, replied: replies.length > 0, drop: dirty || cut };
    } finally {
      calls.abort();
      await Promise.allSettled(running);
      clearTimeout(idle);
      clearTimeout(cut_timer);
      signal.removeEventListener("abort", interrupt);
      app.notes.delete(note);
      app.threads.delete(thread.id);
    }
  }

  // what a notification of the turn shows
  export function heard(ask: Ask, m: Msg, emit: Emit, log: (ev: Event) => void, replies: string[], fresh: () => void): void {
    switch (m.method) {
      case "item/agentMessage/delta": {
        emit("reply", (m.params as AgentMessageDeltaNotification).delta);
        return;
      }
      case "item/reasoning/summaryTextDelta": {
        emit("mind", (m.params as ReasoningSummaryTextDeltaNotification).delta);
        return;
      }
      case "item/reasoning/summaryPartAdded": {
        if ((m.params as ReasoningSummaryPartAddedNotification).summaryIndex > 0) {
          emit("mind", "\n\n");
        }
        return;
      }
      case "item/started": {
        const item = (m.params as ItemStartedNotification).item;
        if (item.type === "reasoning") {
          emit("mind", "", true);
        }
        if (item.type === "webSearch") {
          emit("tool", "web_search ", true, { item: item.id });
        }
        return;
      }
      case "item/completed": {
        const item = (m.params as ItemCompletedNotification).item;
        const entries = Codex.entries(item);
        if (item.type === "agentMessage" && item.text.trim() !== "") {
          replies.push(item.text.trim());
        }
        entries.forEach((e) => log({ $: "Entry", ...e }));
        if (entries.length > 0) {
          fresh();
        }
        return;
      }
      case "thread/tokenUsage/updated": {
        const last = (m.params as ThreadTokenUsageUpdatedNotification).tokenUsage.last;
        Agent.cached(ask, last.cachedInputTokens, last.cacheWriteInputTokens, Math.max(0, last.inputTokens - last.cachedInputTokens - last.cacheWriteInputTokens));
        return;
      }
    }
  }

  // an item as the chat shows it; Ki's own tool calls are shown as Ki runs them
  export function entries(item: ThreadItem): Array<{ kind: "reply" | "mind" | "tool" | "echo"; text: string; of?: string }> {
    switch (item.type) {
      case "agentMessage": {
        return item.text.trim() === "" ? [] : [{ kind: "reply", text: item.text.trim() }];
      }
      case "reasoning": {
        const text = item.summary.join("\n\n").trim();
        return text === "" ? [] : [{ kind: "mind", text }];
      }
      case "webSearch": {
        const urls = list(item.results).map((r) => str(get(r, "url"))).filter((u) => u !== undefined);
        const action = item.action ?? { type: "search", query: item.query };
        return [{ kind: "tool", text: "web_search " + JSON.stringify(action), of: item.id }, { kind: "echo", text: urls.length > 0 ? "sources:\n" + [...new Set(urls)].join("\n") : "Done. OpenAI gives no details of what it found.", of: item.id }];
      }
      case "userMessage":
      case "dynamicToolCall":
      case "contextCompaction":
      case "hookPrompt":
      case "plan":
      case "enteredReviewMode":
      case "exitedReviewMode": {
        return [];
      }
    }
    // Codex's own, which its settings turn off or make fail: shown as they ran
    const { type, id, ...rest } = item as { type: string; id: string };
    return [{ kind: "tool", text: type + " " + JSON.stringify(rest), of: id }, { kind: "echo", text: "(Codex's own tool, run by Codex)", of: id }];
  }

  // a turn's end, as Ki's call's
  export function outcome(ask: Ask, turn: Turn, replies: string[], failed: string | null, reached: RateLimitReachedType | null): Out {
    if (turn.status === "completed") {
      return { ok: true, text: replies.join("\n\n") };
    }
    if (turn.status === "interrupted") {
      return { text: "stopped" };
    }
    const why = turn.error?.message ?? failed ?? "Codex's turn failed";
    const info = turn.error?.codexErrorInfo;
    const kind = typeof info === "string" ? info : info === null || info === undefined ? "" : Object.keys(info)[0] ?? "";
    const status = typeof info === "object" && info !== null ? get(Object.values(info)[0], "httpStatusCode") : undefined;
    if (kind === "usageLimitExceeded" || kind === "rateLimitExceeded") {
      return { limit: { usage: kind === "usageLimitExceeded", why, kind, reached } };
    }
    if (kind === "unauthorized" || status === 401) {
      return { text: SIGN_IN, why, stop: "down", off: true };
    }
    if (ask.patient !== true) {
      console.error("openai-sub: " + (kind === "" ? "" : kind + ": ") + why.slice(0, 300));
    }
    if (kind === "contextWindowExceeded") {
      return { text: Agent.said(why), why: "context window exceeded: " + why, stop: "down", long: true };
    }
    return { text: BUSY_ERRORS.includes(kind) ? BUSY : Agent.said(why), why, stop: "down", off: OFF.includes(kind) || BUSY_ERRORS.includes(kind) };
  }

  export async function rate_limits(app: App): Promise<RateLimitSnapshot | null> {
    const read = await app.call<GetAccountRateLimitsResponse>("account/rateLimits/read", {}).catch(() => null);
    return read?.rateLimits ?? null;
  }

  // when the plan's limit resets, as Codex reads it now: the latest reset
  // of a window used up (ms since 1970); null: not told
  export function until(limits: RateLimitSnapshot | null): number | null {
    const windows = [limits?.primary, limits?.secondary].filter((w) => w !== null && w !== undefined);
    const resets = windows.filter((w) => w.usedPercent >= 100 && w.resetsAt !== null).map((w) => (w.resetsAt ?? 0) * 1e3);
    const at = resets.length > 0 ? Math.max(...resets) : 0;
    return at > Date.now() && at - Date.now() < 2 ** 31 ? at : null;
  }

  export async function cli(args: string[]): Promise<void> {
    const app = await Codex.spawn(false, (text) => console.log(text.charAt(0).toUpperCase() + text.slice(1)));
    try {
      if (args.includes("logout")) {
        await app.call("account/logout", {});
        console.log("Signed out of ChatGPT.");
        return;
      }
      if (args.includes("status")) {
        const who = await Codex.who(app);
        console.log(who === null ? "Not signed in to ChatGPT." : "Signed in to ChatGPT as " + who + "; sign-in in " + Harness.home("codex") + ".");
        process.exitCode = who === null ? 1 : 0;
        return;
      }
      let done = (_: AccountLoginCompletedNotification) => {};
      const completed = new Promise<AccountLoginCompletedNotification>((ok) => (done = ok));
      app.notes.add((m) => m.method === "account/login/completed" && done(m.params as AccountLoginCompletedNotification));
      const start = await app.call<LoginAccountResponse>("account/login/start", { type: "chatgptDeviceCode" });
      if (start.type !== "chatgptDeviceCode") {
        throw new Error("Codex offered no device code sign-in");
      }
      console.log("To sign this server in to ChatGPT, open\n\n  " + start.verificationUrl + "\n\nand enter the code\n\n  " + start.userCode + "\n\n(it expires in 15 minutes; enter it only if you started this sign-in)");
      let timer: Timer | undefined;
      const got = await Promise.race([completed, new Promise<null>((ok) => (timer = setTimeout(() => ok(null), DEVICE)))]).finally(() => clearTimeout(timer));
      if (got === null || !got.success) {
        throw new Error("ChatGPT sign-in " + (got === null ? "timed out after " + DEVICE / 60e3 + " minutes" : "failed: " + (got.error ?? "no reason given")));
      }
      console.log("\nSigned in to ChatGPT as " + ((await Codex.who(app)) ?? "an account") + "; sign-in in " + Harness.home("codex") + ".\nOffer it with the config providers=openai-sub (README).");
    } finally {
      app.kill();
    }
  }

  export async function who(app: App): Promise<string | null> {
    const read = await app.call<GetAccountResponse>("account/read", {});
    const account = read.account;
    if (account?.type !== "chatgpt") {
      return null;
    }
    return (account.email ?? "an account") + " (" + account.planType + " plan)";
  }

}
