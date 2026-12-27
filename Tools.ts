import * as fs from "node:fs";
import * as path from "node:path";
import type { Block, Media } from "./AskAI.ts";
import type { Out } from "./Agent.ts";
import { Agy, type Hook } from "./Agy.ts";
import { ClaudeSub } from "./ClaudeSub.ts";
import * as config from "./Config.ts";
import { INT, JOB, STR, TOOLS, spec, type Bg, type Job, type Skill, type Spec } from "./Machine.ts";
import { CAP } from "./Clip.ts";
import { Mcp, NAME_MOST, type Held, type Servers } from "./Mcp.ts";
import { Memory, type Room, type SearchKind } from "./Memory.ts";
import { Pick as Picks } from "./Pick.ts";
import * as Prompts from "./Prompts.ts";
import { Team } from "./Team.ts";
import * as Timer from "./Timer.ts";
import { bytes_label, codex_media, media_name, media_resolve, openrouter_media, PING, type BgJob, type Slash } from "./View.ts";
import { err_why } from "./Err.ts";
import { get, list as items, rec, text_of } from "./Json.ts";
import { Limit } from "./Limit.ts";

type Device = {
  who    : string;
  host   : string;
  terms  : Map<string, Link>;
  jobs   : Map<string, Running>;
  skills : Skill[];
  mcp    : config.McpServer[];
  why    : string;
  clash  : string;
  bg     : { term: string; jobs: Bg[] };
};

type Running = { term: string; job: Job; out: Promise<Out>; end: (out: Out) => void };

type Link = { send: (msg: object) => void; live: () => boolean; scratch: string; shell: string | null };

export type Seat = {
  mem    : Memory;
  note   : (text: string) => void;
  report : (text: string) => void;
  timed  : () => void;
  cancel : (id: string) => void;
  message: (to: string, text: string) => Promise<Out>;
  agent  : (args: Record<string, unknown>) => Promise<Out>;
  working: () => string[];
  mcp    : boolean;
};

// what the agents share: their notes on devices and MCP servers go to the
// oldest active agent
type Hub = {
  note    : (text: string) => void;
  change  : () => void;
  devices : (names: string[]) => void;
  online  : (device: string) => void;
  off     : () => string[];
};

export type Tools = {
  devices : Map<string, Device>;
  seats   : Map<string, Seat>;
  mcp     : Servers;
  held    : Map<string, Held>;
  left    : boolean;
  key     : string;
  url     : string;
  hub     : Hub;
  // the tools last left out of an agent's list for their names' length
  short   : Map<string, string>;
  views   : Map<string, Set<string>>;
};

type ViewSlot = { tools: Tools; who: string; accept: string[]; max_bytes: number | null; route: string; open: boolean; media: Media | null; busy: boolean; cancel: (() => void) | null };

const GRACE = 3 * PING;

const CHATS = new Map<string, Tools>();
let HTTP: ReturnType<typeof Bun.serve> | null = null;

const RUNNING = new Map<string, Set<AbortController>>();
const VIEW_DIR = config.DIR + "/tmp/view";
const VIEW_SLOTS = new Map<string, ViewSlot>();
const SESSION = "mcp-session-id";



const LOOK = 3000;
const AGY_LIST_MS = 500;

const DEVICE = { device: STR };

const BOOL = { type: "boolean" };

const OWN: Spec[] = [
  spec("stop_job", "Stop a background job owned by you or a descendant, by device and id (e.g. \"j12\"), killing its process tree.", { ...DEVICE, job: STR }, ["device", "job"]),
  spec("zoom", "Inspect memory: omit `id` with `agent` (name or ID) for a compact <=16 KB memory overview of that agent (including retained archived temporary agents by ID); pass `id` (+ optional `n`, `depth`, `at`, `agent`) to expand node id+n by `depth` levels (default 1) or leaf n=1 into verbatim text and model-supported media.", { id: INT, n: INT, depth: INT, at: INT, agent: STR }, []),
  spec("search_memory", "Regex search over raw memory leaves (newest-first, case-insensitive) returning matching leaf IDs, timestamps, and snippets ready for `zoom`. Output caps at " + CAP + " chars; pass `to=<oldest_shown_id>` to continue. Set `agent` (active name or exact ID) to search another agent's memory.", {
    pattern : STR,
    kind    : { type: "string", enum: ["all", "chat", "user", "reply", "work"] },
    from    : INT,
    to      : INT,
    agent   : STR,
  }, ["pattern"]),
  spec("schedule", "Manage schedules. action: \"add\" (needs zone, at or cron, and one of: message to self; to + message to message another agent at 0 tokens; or device + command for a 0-token-when-silent shell check), \"list\", or \"cancel\" (needs id).", {
    action  : { type: "string", enum: ["add", "list", "cancel"] },
    id      : { type: "string", description: "For cancel: schedule id." },
    message : { type: "string", description: "For add: task/message (required for self or to; optional context included only on wake for device+command)." },
    at      : { type: "string", description: "For add (once): YYYY-MM-DD HH:MM in zone." },
    cron    : { type: "string", description: "For add (recurring): 5-field cron in zone." },
    zone    : { type: "string", description: "For add: IANA time zone (e.g. Europe/Amsterdam, UTC)." },
    to      : { type: "string", description: "For add: target agent name/ID (or agent@peer) to message instead of prompting yourself (0 tokens on you)." },
    device  : { type: "string", description: "For add (with command): device name to run a shell command on." },
    command : { type: "string", description: "For add (with device): shell command to run (0 tokens when silent)." },
    when    : { type: "string", enum: ["fail", "output"], description: "For device+command: wake on non-zero exit only (\"fail\", default) or also non-empty trimmed output (\"output\")." },
    offline : { type: "string", enum: ["fail", "defer", "skip"], description: "For device+command when device is offline: \"fail\" (~60s grace then wake, default), \"defer\" (run once on reconnect), or \"skip\"." },
    timeout : { type: "integer", minimum: 1, description: "For device+command: hard timeout in seconds (default 60; kills process tree instead of backgrounding)." },
  }, ["action"]),
  spec("message", "Message any active agent by name or ID, or a remote agent as agent@peer: starts an idle agent, queues/steers a busy agent, or wakes a limit-parked agent (no ack-only messages).", { agent: STR, text: STR }, ["agent", "text"]),
];

// built at each listing: agent names the configured models offered now
const agent_spec = (): Spec => {
  const providers = Picks.offered_providers(config.OFFER);
  return spec(
    "agent",
    "Manage agents. action: \"create\" (needs name, about; optional instructions, temp, clone_memory, task, parent, provider, model, effort, mcp; returns immediately and starts task asynchronously), \"read\" (inspect any active agent by name or ID, or an archived agent by exact ID), \"update\" (target strict descendant `agent` plus any fields), \"stop\" (halt strict descendant `agent` and its device jobs—also archives it if temporary; optional `why`), or \"archive\" (stop and archive strict descendant `agent`, promoting its children). Temporary agents auto-report back to their parent and auto-archive when done." + Picks.catalog_text(config.OFFER),
    {
      action       : { type: "string", enum: ["create", "read", "update", "stop", "archive"] },
      agent        : { type: "string", description: "For read: any active agent name or ID, or archived agent exact ID. For update/stop/archive: target strict descendant name or ID." },
      name         : { type: "string", description: "Agent display name (1-24 chars, no @)." },
      about        : { type: "string", description: "One-line public description (1-120 chars)." },
      instructions : { type: "string", description: "Agent instructions (default empty)." },
      temp         : { ...BOOL, description: "For create: temporary worker that reports back and auto-archives when done (default false)." },
      clone_memory : { ...BOOL, description: "For create: snapshot your memory into the new agent (default false)." },
      task         : { type: "string", description: "For create: optional initial task to kick off immediately asynchronously." },
      parent       : { type: "string", description: "Manager name or ID in your subtree (defaults to you on create)." },
      provider     : { type: "string", ...(providers.length > 0 ? { enum: providers } : {}), description: "Provider from Configured models (optional if model is unique or on your provider)." },
      model        : { type: "string", description: "Model from Configured models (default: yours)." },
      effort       : { type: "string", description: "Effort level (default: yours or model default)." },
      mcp          : { ...BOOL, description: "Include device MCP tools (default false for temp, true for permanent)." },
      why          : { type: "string", description: "For stop: optional reason." },
    },
    ["action"],
  );
};
const KIT: Spec[] = TOOLS.map((t) => {
  const schema = t.schema as { properties: object; required: string[] };
  return spec(t.name, t.info, { ...DEVICE, ...schema.properties }, ["device", ...schema.required]);
});

export namespace Tools {

  export function serve(hub: Hub): Tools {
    const key = crypto.randomUUID();
    const url = Tools.base() + key + "/";
    const run = (device: string, job: Job, signal: AbortSignal) => Tools.job(tools, device, job, signal, crypto.randomUUID());
    const mcp = Mcp.servers((text) => hub.note(text), run, (device) => Tools.live(tools.devices.get(device)), () => hub.off());
    const tools: Tools = { devices: new Map(), seats: new Map(), mcp, held: new Map(), left: false, key, url, hub, short: new Map(), views: new Map() };
    CHATS.set(key, tools);
    return tools;
  }

  export function base(): string {
    HTTP ??= Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: Tools.fetch });
    return "http://127.0.0.1:" + HTTP.port + "/";
  }

  export function at(tools: Tools, who: string): string {
    return tools.url + who;
  }

  export function devices(tools: Tools): Block {
    const temp  = (d: Device) => [...d.terms.values()][0]?.scratch ?? "~/.ki/scratch";
    const shell = (d: Device) => [...d.terms.values()][0]?.shell;
    const line  = ([name, d]: [string, Device]) => Prompts.prompt("device", { name, scratch: temp(d) }) + (shell(d) ? Prompts.prompt("device-shell", { shell: shell(d) ?? "" }) : "");
    const lines = Tools.opened(tools).map(line);
    return { text: Prompts.prompt("devices", { devices: lines.length === 0 ? Prompts.prompt("devices-none") : lines.join("\n") }) + "\n\n", mark: false };
  }

  // each skill name once over the devices open now: the newest SKILL.md's,
  // the first device by name's on a tie, so the user's / list and the skill
  // the server puts before a message mean one file (#203)
  export function skills_found(tools: Tools): Array<{ device: string; skill: Skill }> {
    const found = new Map<string, { device: string; skill: Skill }>();
    for (const [device, d] of Tools.opened(tools)) {
      for (const skill of d.skills) {
        if ((found.get(skill.name)?.skill.at ?? -1) < skill.at) {
          found.set(skill.name, { device, skill });
        }
      }
    }
    return [...found.values()].sort((a, b) => Mcp.by_name(a.skill.name, b.skill.name));
  }

  // the agent's: every open device that has the skill (in name order), its
  // description from the newest copy, none with disable-model-invocation
  export function skills(tools: Tools): Block {
    const found = new Map<string, { name: string; description: string; at: number; places: Array<{ device: string; file: string }> }>();
    for (const [device, d] of Tools.opened(tools)) {
      for (const skill of d.skills) {
        if (!skill.model) {
          continue;
        }
        const cur = found.get(skill.name);
        if (cur === undefined) {
          found.set(skill.name, { name: skill.name, description: skill.description, at: skill.at, places: [{ device, file: skill.file }] });
        } else {
          cur.places.push({ device, file: skill.file });
          if (cur.at < skill.at) {
            cur.description = skill.description;
            cur.at = skill.at;
          }
        }
      }
    }
    const lines = [...found.values()]
      .sort((a, b) => Mcp.by_name(a.name, b.name))
      .map((s) => "- " + s.name + ": " + s.description.replace(/\s+/g, " ") + " (" + s.places.map((p) => p.device + ": " + p.file).join("; ") + ")");
    return { text: lines.length === 0 ? "" : Prompts.prompt("skills") + "\n" + lines.join("\n") + "\n\n", mark: false };
  }

  // the user's, for the / list: no device shown
  export function slashes(tools: Tools): Slash[] {
    return Tools.skills_found(tools).filter(({ skill }) => skill.user).map(({ skill }) => ({ name: skill.name, about: skill.description, ...(skill.hint === undefined ? {} : { hint: skill.hint }) }));
  }

  // a skill the user starts: its SKILL.md, read from its device, or why not
  export async function skill_read(tools: Tools, name: string, signal: AbortSignal): Promise<{ device: string; file: string; text: string } | string> {
    const found = Tools.skills_found(tools).find(({ skill }) => skill.user && skill.name === name);
    if (found === undefined) {
      return "No skill " + name + " was found on the devices open now";
    }
    const out = await Tools.job(tools, found.device, { name: "skill_file", input: { file: found.skill.file }, cwd: "main" }, signal, crypto.randomUUID());
    return out.fail ? "The skill " + name + " couldn't be read: " + out.text.replace(/\.$/, "") : { device: found.device, file: found.skill.file, text: out.text };
  }

  // a device's skills as it said them; any it got wrong left out
  export function skills_read(text: string): Skill[] {
    const all: unknown = JSON.parse(text);
    return items(all).flatMap((x) => {
      const [name, description, file, at, hint] = [get(x, "name"), get(x, "description"), get(x, "file"), get(x, "at"), get(x, "hint")];
      const ok = typeof name === "string" && typeof description === "string" && typeof file === "string" && typeof at === "number";
      return ok ? [{ name, description, file, at, ...(typeof hint === "string" ? { hint } : {}), model: get(x, "model") !== false, user: get(x, "user") !== false }] : [];
    });
  }

  export async function look(tools: Tools, only: string | null = null): Promise<void> {
    const live = Tools.opened(tools).filter(([name, d]) => (only === null || name === only) && Tools.live(d));
    await Promise.all(live.map(async ([name, d]) => {
      const run = Tools.start_job(tools, name, { name: "skills", input: {}, cwd: "main" }, crypto.randomUUID());
      if (typeof run === "string") {
        return;
      }
      let late = false;
      const timer = setTimeout(() => {
        late = true;
        run.end({ text: "Late.", fail: true });
      }, LOOK);
      const out = await run.out;
      clearTimeout(timer);
      if (!late) {
        const was = JSON.stringify(d.skills);
        try {
          d.skills = out.fail ? [] : Tools.skills_read(out.text);
        } catch {
          d.skills = [];
        }
        if (JSON.stringify(d.skills) !== was) {
          tools.hub.change();
        }
      }
    }));
  }

  export function at_work(tools: Tools, who: string): Block {
    const working = tools.seats.get(who)?.working() ?? [];
    const allowed = new Set([who, ...Team.descendants(who).map((a) => a.id)]);
    const label = (id: string) => {
      const a = Team.get(id);
      return a === null ? id : a.name + " (" + a.id + ")";
    };
    const jobs = [...tools.devices].flatMap(([device, d]) => d.bg.jobs.filter((j) => allowed.has(j.agent)).map((j) => j.id + " (" + [device, ...(d.bg.term === "" ? ["offline"] : []), ...(j.agent === who ? [] : [label(j.agent)]), j.command.replace(/\s+/g, " ").trim().slice(0, 60), Math.round((Date.now() - j.since) / 60e3) + " min"].join(", ") + ")"));
    const text = (working.length === 0 ? "" : Prompts.prompt("working", { working: working.join(", ") }) + "\n") + (jobs.length === 0 ? "" : Prompts.prompt("jobs", { jobs: jobs.join(", ") }) + "\n");
    return { text: text === "" ? "" : text + "\n", mark: false, dynamic: true };
  }

  export async function fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const [, key, who, ...rest] = url.pathname.split("/");
    const prefix = url.searchParams.get("prefix") ?? "";
    const drop = url.searchParams.get("drop") ?? "";
    const provider = url.searchParams.get("provider") ?? url.searchParams.get("vendor") ?? "";
    const model = url.searchParams.get("model") ?? "";
    const input = Number(url.searchParams.get("input")) || Infinity;
    const hand_key = url.searchParams.get("hand") ?? "";
    const warm = url.searchParams.get("warm") === "1";
    const hook = Agy.hook(hand_key, url.pathname);
    const claude = ClaudeSub.budget(url.searchParams.get("claude") ?? "", url.pathname);
    const tools = CHATS.get(key);
    const caller = tools?.seats.has(who) === true;
    const msg: unknown = await req.json().catch(() => ({}));
    const [asked, method, params] = [get(msg, "id"), get(msg, "method"), get(msg, "params")];
    const id = crypto.randomUUID();
    const session = req.headers.get(SESSION) ?? "";
    const scope = [key, who, session].join("/") + "/";
    if (asked === undefined && method === "notifications/cancelled" && get(params, "requestId") !== undefined) {
      RUNNING.get(scope + JSON.stringify(get(params, "requestId")))?.forEach((c) => c.abort());
    }
    const cancel = new AbortController();
    const signal = AbortSignal.any([req.signal, cancel.signal]);
    const name = scope + JSON.stringify(asked);
    if (asked !== undefined) {
      RUNNING.set(name, (RUNNING.get(name) ?? new Set()).add(cancel));
    }
    try {
      if (tools === undefined || rest.length > 0 || !caller) {
        return new Response(null, { status: 404 });
      }
      if (req.method !== "POST") {
        return new Response(null, { status: 405 });
      }
      if (asked === undefined) {
        return new Response(null, { status: 202 });
      }
      const no = { error: { code: -32601, message: "no method " + String(method) } };
      const out = await Tools.answer(tools, who, String(method), rec(params) ? params : {}, signal, id, prefix, drop, hook, provider, model, input, claude, warm, hand_key, url.pathname).then(
        (result) => (result === null ? no : { result }),
        (err: unknown) => ({ error: { code: -32603, message: err_why(err) } }),
      );
      return Response.json({ jsonrpc: "2.0", id: asked, ...out });
    } finally {
      const set = RUNNING.get(name);
      if (set?.delete(cancel) && set.size === 0) {
        RUNNING.delete(name);
      }
    }
  }

  // prefix: what the caller puts before each tool's name for the model,
  // in the same NAME_MOST characters (#190); drop: an argument the caller
  // adds to every call of its own (Antigravity's toolSummary); hook: tool
  // start/end steer hooks and where tool media goes instead of its result
  // (Antigravity's, #264, #330)
  export async function answer(tools: Tools, who: string, method: string, params: Record<string, unknown>, signal: AbortSignal, id: string, prefix = "", drop = "", hook?: Hook, provider = "", model = "", input = Infinity, claude: { imgs: number; bytes: number } = { imgs: 0, bytes: 0 }, warm = false, hand_key = "", route = ""): Promise<object | null> {
    switch (method) {
      case "initialize": {
        const protocolVersion = params.protocolVersion ?? "2025-06-18";
        return { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "ki", version: "1" } };
      }
      case "tools/list": {
        const bare = tools.seats.get(who)?.mcp === false;
        const wait_ms = !warm && provider === "google-sub" ? AGY_LIST_MS : undefined;
        const all = bare ? [] : await Mcp.list(tools.mcp, Tools.held(tools, who), wait_ms, signal);
        const theirs = all.filter((t) => t.name.length <= NAME_MOST - prefix.length);
        const list = [...Tools.list(), ...theirs].map((t) => ({ name: t.name, description: t.info, inputSchema: t.schema }));
        if (!bare && !warm) {
          Tools.shortened(tools, who, all.filter((t) => !theirs.includes(t)).map((t) => t.name), prefix);
        }
        if (!warm && hand_key !== "" && !signal.aborted) {
          Agy.listed(hand_key, route, String(Bun.hash(JSON.stringify(list))));
        }
        return { tools: list };
      }
      case "tools/call": {
        const name = String(params.name);
        const args = rec(params.arguments) ? { ...params.arguments } : {};
        delete args[drop];
        const has = Tools.list().some((t) => t.name === name);
        const mcp = has || tools.seats.get(who)?.mcp === false ? null : Mcp.find(Tools.held(tools, who), name);
        Mcp.used(tools.mcp);
        const no: Out = { text: "No tool " + name + ".", fail: true };
        hook?.start();
        let ended = false;
        const finish = async (can_steer: boolean) => {
          if (ended) {
            return;
          }
          ended = true;
          try {
            await hook?.end(can_steer, signal);
          } catch (err) {
            if (!signal.aborted) {
              console.error("tools: hook.end failed: " + err_why(err));
            }
          }
        };
        try {
          const out = has ? await Tools.call(tools, who, name, args, signal, id, provider, model) : mcp !== null ? await Mcp.call(tools.mcp, mcp, name, args, signal) : no;
          let imgs = out.imgs ?? [];
          if (imgs.length > 0 && provider === "claude-sub") {
            if (name === "zoom" || name === "view_media") {
              imgs = await Limit.fit_claude_images(imgs, claude.imgs);
            }
            const bad = await Limit.check_tool_images(provider, input, imgs, claude.imgs, claude.bytes);
            if (bad !== null) {
              return { content: [{ type: "text", text: bad }], isError: true };
            }
          }
          const media = out.media ?? [];
          let hand_note: string | null = null;
          let hand_skip: string | null = null;
          let result: object | null = null;
          if (provider === "google-sub" && (imgs.length > 0 || media.length > 0)) {
            const handed = hook === undefined ? null : await hook.hand(name, imgs, media, signal);
            if (handed === null) {
              if (name === "view_media" && media.length > 0) {
                result = { content: [{ type: "text", text: "google-sub session is not accepting media." }], isError: true };
              }
            } else if ("error" in handed) {
              result = { content: [{ type: "text", text: handed.error }], isError: true };
            } else {
              hand_note = handed.note ?? null;
              hand_skip = handed.skip ?? null;
            }
          }
          if (result === null) {
            const text = [out.text, hand_skip ?? "", hand_note ?? ""].filter((s) => s !== "").join("\n");
            const parts = hand_note === null && !(provider === "google-sub" && hand_skip !== null) ? imgs.map((img) => ({ type: "image", data: img.data, mimeType: img.type })) : [];
            const meta = (config.is_openrouter_provider(provider) || provider === "openai-sub") && media.length > 0 ? { _meta: { media } } : {};
            result = { content: [{ type: "text", text }, ...parts], isError: out.fail, ...meta };
          }
          await finish(true);
          return result;
        } finally {
          await finish(false);
        }
      }
      case "ping": {
        return {};
      }
    }
    return null;
  }

  // the chat shows which tool names are too long with the caller's prefix
  export function shortened(tools: Tools, who: string, names: string[], prefix: string): void {
    const now = names.join(", ");
    if (now === (tools.short.get(who) ?? "")) {
      return;
    }
    tools.short.set(who, now);
    if (now === "") {
      return;
    }
    const note = "MCP tools left out, their names over the " + (NAME_MOST - prefix.length) + " characters this model takes (" + NAME_MOST + ", with " + prefix + " before each): " + now + ".";
    tools.seats.get(who)?.note(note);
  }

  // an agent gone: its seat, and what it was told
  export function unseat(tools: Tools, who: string): void {
    tools.seats.delete(who);
    tools.short.delete(who);
    Tools.views_clear(tools, who);
  }

  export function list(): Spec[] {
    return [...OWN, agent_spec(), ...KIT];
  }

  export function stored_media(tools: Tools, pref: Memory, url: string): string | null {
    const m = /^\/media\/(?:([a-z0-9]{1,16})\/)?([^/]+)$/.exec(url);
    if (m === null) {
      return null;
    }
    const [, id, name] = m;
    const mems = [
      ...(id === undefined ? [] : [tools.seats.get(id)?.mem].filter((x): x is Memory => x !== undefined)),
      pref,
      ...[...tools.seats.values()].map((s) => s.mem),
    ];
    for (const mem of mems) {
      const file = Memory.media_file(mem, name);
      if (file !== null) {
        return file;
      }
    }
    return null;
  }

  export function media_accept(provider: string, model: string): string[] {
    if (config.is_openrouter_provider(provider)) {
      const mods = Picks.modalities({ provider, model, effort: "", speed: "" }, config.OFFER.catalog);
      return openrouter_media(mods).map((m) => m.type);
    }
    if (provider === "openai-sub") {
      const mods = Picks.modalities({ provider: "openai-sub", model, effort: "", speed: "" }, config.OFFER.catalog);
      return codex_media(mods).map((m) => m.type);
    }
    if (provider === "google-sub") {
      return Agy.media_accept(model);
    }
    return [];
  }

  export function sweep_views(): void {
    fs.rmSync(VIEW_DIR, { recursive: true, force: true });
  }

  export function views_clear(tools: Tools, who: string): void {
    const files = tools.views.get(who);
    tools.views.delete(who);
    if (files !== undefined) {
      for (const file of files) {
        fs.rmSync(file, { force: true });
      }
    }
  }

  export function view_open(tools: Tools, who: string, accept: string[], max_bytes: number | null = null, route = "current model"): { token: string; slot: ViewSlot } {
    const token = crypto.randomUUID();
    const slot: ViewSlot = { tools, who, accept, max_bytes, route, open: true, media: null, busy: false, cancel: null };
    VIEW_SLOTS.set(token, slot);
    return { token, slot };
  }

  export function view_close(token: string): void {
    const slot = VIEW_SLOTS.get(token);
    if (slot !== undefined) {
      slot.open = false;
      VIEW_SLOTS.delete(token);
      slot.cancel?.();
    }
  }

  export async function view_save(token: string, body: ReadableStream<Uint8Array>, file: string, type: string, kind: string, ext: string, room: Room): Promise<{ ok: true; size: number } | { error: string }> {
    const slot = VIEW_SLOTS.get(token);
    if (slot === undefined || !slot.open || slot.busy || slot.media !== null) {
      room.end();
      return { error: "Upload slot closed." };
    }
    if ((kind !== "video" && kind !== "audio" && kind !== "file") || !slot.accept.includes(type) || !/^[a-z0-9]{1,10}$/.test(ext)) {
      room.end();
      return { error: "Unsupported media type." };
    }
    slot.busy = true;
    const tmp = VIEW_DIR + "/" + crypto.randomUUID() + "." + ext;
    let out: fs.promises.FileHandle | null = null;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let [size, done] = [0, false];
    try {
      fs.mkdirSync(VIEW_DIR, { recursive: true, mode: 0o700 });
      out = await fs.promises.open(tmp, "wx");
      reader = body.getReader();
      slot.cancel = () => {
        void reader?.cancel().catch(() => {});
      };
      if (!slot.open) {
        return { error: "Turn ended." };
      }
      for (let got = await reader.read(); !got.done; got = await reader.read()) {
        if (!slot.open) {
          return { error: "Turn ended." };
        }
        const piece = got.value;
        size += piece.length;
        if (slot.max_bytes !== null && size > slot.max_bytes) {
          return { error: file + " is over " + slot.route + "'s " + bytes_label(slot.max_bytes) + " per-item limit." };
        }
        const why = room.take(piece.length);
        if (why !== null) {
          return { error: why };
        }
        let off = 0;
        while (off < piece.length) {
          const { bytesWritten } = await out.write(piece, off, piece.length - off);
          if (bytesWritten <= 0) {
            throw new Error("Short write saving " + file + ".");
          }
          room.wrote(bytesWritten);
          off += bytesWritten;
        }
      }
      await out.close();
      out = null;
      if (size === 0) {
        return { error: "File is empty." };
      }
      if (!slot.open || !slot.tools.held.has(slot.who)) {
        return { error: "Turn ended." };
      }
      const held = slot.tools.views.get(slot.who) ?? new Set<string>();
      held.add(tmp);
      slot.tools.views.set(slot.who, held);
      slot.media = { path: tmp, name: media_name(file) || path.basename(tmp), type, kind };
      done = true;
      return { ok: true, size };
    } catch (err) {
      return { error: err_why(err) };
    } finally {
      slot.cancel = null;
      slot.busy = false;
      room.end();
      await out?.close().catch(() => {});
      await reader?.cancel().catch(() => {});
      if (!done) {
        fs.rmSync(tmp, { force: true });
      }
    }
  }

  export function off(tools: Tools): string[] {
    return tools.hub.off();
  }

  export function unplug(tools: Tools, name: string): void {
    const s = tools.mcp.all.get(name);
    if (s !== undefined) {
      Mcp.done(tools.mcp, s);
    }
  }

  export async function call(tools: Tools, who: string, name: string, args: Record<string, unknown>, signal: AbortSignal, id: string, provider = "", model = ""): Promise<Out> {
    const seat = tools.seats.get(who);
    if (seat === undefined) {
      return { text: "No agent " + who + ".", fail: true };
    }
    const mem = seat.mem;
    switch (name) {
      case "zoom": {
        const raw_depth = args.depth;
        const depth = raw_depth === undefined ? 1 : typeof raw_depth === "number" ? raw_depth : NaN;
        if (!Number.isInteger(depth) || depth < 1) {
          return { text: "depth must be a positive integer.", fail: true };
        }
        const name = args.agent === undefined || args.agent === null ? "" : text_of(args.agent).trim();
        const has_id = args.id !== undefined && args.id !== null;
        if (!has_id && name === "") {
          return { text: "Give `id` to zoom your own memory, or `agent` for another agent's memory overview.", fail: true };
        }
        const them = name === "" ? null : Team.resolve(name, true);
        const there = name === "" ? seat : them === null ? undefined : Tools.seat(tools, them.id);
        if (there === undefined) {
          return { text: "No agent " + name + " in the team.", fail: true };
        }
        const at = Number(args.at ?? 0);
        if (!has_id) {
          return { text: Memory.overview(there.mem, Number.isInteger(at) && at >= 0 ? at : 0), fail: false };
        }
        const id = Number(args.id);
        const n = Number(args.n ?? 1);
        const accept = n === 1 && at === 0 ? Tools.media_accept(provider, model) : [];
        const route = model !== "" ? model : provider !== "" ? provider : "current model";
        const filter_media = (found: Media[]): { media: Media[]; notes: string[] } => {
          const media: Media[] = [];
          const notes: string[] = [];
          for (const m of found) {
            if (m.missing === true) {
              notes.push("[" + m.name + " was not attached because the stored file is missing.]");
              continue;
            }
            const spec = media_resolve(m.type, accept);
            if (spec !== undefined) {
              media.push({ ...m, type: spec.type, kind: spec.kind });
            } else {
              notes.push("[" + m.name + " (" + m.type + ") was not attached because " + route + " does not accept " + m.type + " natively; use download to fetch it to a device.]");
            }
          }
          return { media, notes };
        };
        const copy = n === 1 ? Memory.leaf_root(there.mem, id) : null;
        const from = copy?.kind === "team" && copy.from !== undefined && copy.copy !== undefined ? Tools.seat(tools, copy.from) : undefined;
        if (copy !== null && from !== undefined && copy.copy !== undefined) {
          const imgs = at === 0 ? Memory.images(from.mem, copy.copy) : [];
          const got = at === 0 ? filter_media(Memory.media(from.mem, copy.copy, (u) => Tools.stored_media(tools, from.mem, u))) : { media: [], notes: [] };
          const base = (Team.get(copy.from ?? "")?.name ?? "") + "'s message " + copy.copy + ":\n" + Memory.zoom(from.mem, Memory.leaf_of(from.mem, copy.copy), 1, at, depth);
          const text = got.notes.length > 0 ? base + "\n" + got.notes.join("\n") : base;
          return { text, fail: false, imgs, ...(got.media.length > 0 ? { media: got.media } : {}) };
        }
        const line = copy?.kind === "team" ? Memory.node(there.mem, { l: 0, i: id }) : null;
        if (copy !== null && line !== null) {
          // a deleted agent's message: its line is all that's left
          return { text: id + "+1 · " + Memory.when(copy.date) + "|" + line, fail: false };
        }
        const ok_leaf = n === 1 && at === 0 && Number.isInteger(id) && Memory.leaf(there.mem, id) !== undefined;
        const imgs = ok_leaf ? Memory.leaf_images(there.mem, id) : [];
        const got = ok_leaf ? filter_media(Memory.leaf_media(there.mem, id, (u) => Tools.stored_media(tools, there.mem, u))) : { media: [], notes: [] };
        const base = Memory.zoom(there.mem, id, n, at, depth);
        const text = got.notes.length > 0 ? base + "\n" + got.notes.join("\n") : base;
        return { text, fail: false, imgs, ...(got.media.length > 0 ? { media: got.media } : {}) };
      }
      case "search_memory": {
        const pattern = typeof args.pattern === "string" ? args.pattern : "";
        if (pattern === "") {
          return { text: "pattern must be a non-empty string.", fail: true };
        }
        try {
          new RegExp(pattern, "i");
        } catch (err) {
          return { text: "Invalid regex: " + err_why(err), fail: true };
        }
        const kinds: readonly SearchKind[] = ["all", "chat", "user", "reply", "work"];
        const raw_kind = args.kind;
        let kind: SearchKind = "all";
        if (raw_kind !== undefined) {
          if (typeof raw_kind !== "string" || !(kinds as readonly string[]).includes(raw_kind)) {
            return { text: "kind must be one of: all, chat, user, reply, work.", fail: true };
          }
          kind = raw_kind as SearchKind;
        }
        const bound = (v: unknown, label: string): number | undefined | string => {
          if (v === undefined) {
            return undefined;
          }
          if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
            return label + " must be a non-negative integer.";
          }
          return v;
        };
        const from = bound(args.from, "from");
        if (typeof from === "string") {
          return { text: from, fail: true };
        }
        const to = bound(args.to, "to");
        if (typeof to === "string") {
          return { text: to, fail: true };
        }
        const name = args.agent === undefined || args.agent === null ? "" : text_of(args.agent).trim();
        const them = name === "" ? null : Team.resolve(name, true);
        const there = name === "" ? seat : them === null ? undefined : Tools.seat(tools, them.id);
        if (there === undefined) {
          return { text: "No agent " + name + " in the team.", fail: true };
        }
        return await Memory.search(there.mem, pattern, kind, from, to, signal);
      }
      case "stop_job": {
        const agents = [who, ...Team.descendants(who).map((a) => a.id)];
        return Tools.job(tools, text_of(args.device), { name, input: { id: text_of(args.job).trim(), agents }, cwd: "main" }, signal, id);
      }
      case "schedule": {
        const action = text_of(args.action).trim();
        if (action === "list") {
          const lines = mem.timers.map(Timer.timer_line);
          return { text: lines.length === 0 ? "No schedules." : lines.join("\n"), fail: false };
        }
        if (action === "cancel") {
          const id = text_of(args.id).trim();
          if (id === "") {
            return { text: "Give the schedule id to cancel.", fail: true };
          }
          return Tools.unschedule(seat, id) ? { text: "Cancelled " + id + ".", fail: false } : { text: "No schedule " + id + ".", fail: true };
        }
        if (action === "add") {
          return Tools.schedule(tools, seat, Timer.timer_new(args, Date.now()));
        }
        return { text: 'schedule action must be "add", "list", or "cancel".', fail: true };
      }
      case "message": {
        return await seat.message(text_of(args.agent), text_of(args.text));
      }
      case "agent": {
        return await seat.agent(args);
      }
      case "view_media": {
        const accept = Tools.media_accept(provider, model);
        const max_bytes = Limit.media_max_bytes(provider);
        const route = model === "" ? provider || "current model" : model + (provider === "" ? "" : " on " + provider);
        const opened = accept.length === 0 ? null : Tools.view_open(tools, who, accept, max_bytes, route);
        try {
          const { device, ...rest } = args;
          const input = { ...rest, accept, route, ...(max_bytes === null ? {} : { max_bytes }), ...(opened === null ? {} : { upload: opened.token }) };
          const out = await Tools.job(tools, String(device), { name, input, cwd: who }, signal, id);
          if (opened !== null) {
            opened.slot.open = false;
            if (!out.fail && opened.slot.media !== null) {
              return { ...out, media: [opened.slot.media] };
            }
            if (opened.slot.media !== null) {
              tools.views.get(who)?.delete(opened.slot.media.path);
              fs.rmSync(opened.slot.media.path, { force: true });
            }
          }
          return out;
        } finally {
          if (opened !== null) {
            Tools.view_close(opened.token);
          }
        }
      }
      default: {
        const { device, ...rest } = args;
        const input = name === "shell" ? (({ hard: _hard, ...clean }) => clean)(rest) : rest;
        return Tools.job(tools, String(device), { name, input, cwd: who }, signal, id);
      }
    }
  }

  export function seat(tools: Tools, id: string): Seat | undefined {
    return tools.seats.get(id);
  }

  export function schedule(tools: Tools, seat: Seat, timer: Timer.Timer | string): Out {
    const mem = seat.mem;
    if (typeof timer === "string") {
      return { text: timer, fail: true };
    }
    mem.timers = [...mem.timers, timer];
    Memory.save(mem);
    seat.timed();
    const offline = timer.device !== undefined && !Tools.live(tools.devices.get(timer.device))
      ? " Note: device " + timer.device + " is currently offline."
      : "";
    return { text: "Scheduled " + timer.id + ": " + Timer.timer_when(timer) + "." + offline, fail: false };
  }

  export function unschedule(seat: Pick<Seat, "mem" | "timed" | "cancel">, id: string): boolean {
    const mem = seat.mem;
    const left = mem.timers.filter((t) => t.id !== id);
    if (left.length === mem.timers.length) {
      return false;
    }
    mem.timers = left;
    Memory.save(mem);
    seat.cancel(id);
    seat.timed();
    return true;
  }

  export function device_name(tools: Tools, host: string, who: string, kept: Set<string>): { name: string; rejoined: boolean } {
    const own = [...tools.devices].find(([, d]) => d.who === who && d.host === host)?.[0];
    if (own !== undefined) {
      return { name: own, rejoined: true };
    }
    const held = (d: Device | undefined) => d !== undefined && (d.who === who || kept.has(d.who) || [...d.terms.values()].some((t) => t.live()));
    let name = host;
    for (let k = 2; held(tools.devices.get(name)); k++) {
      name = host + "-" + k;
    }
    return { name, rejoined: false };
  }

  export function attach(tools: Tools, term: string, host: string, who: string, link: Link, kept: Set<string>): string {
    const { name, rejoined } = Tools.device_name(tools, host, who, kept);
    if (!rejoined) {
      Tools.forget(tools, name);
    }
    const d: Device = tools.devices.get(name) ?? { who, host, terms: new Map(), jobs: new Map(), skills: [], mcp: [], why: "", clash: "", bg: { term: "", jobs: [] } };
    d.terms.set(term, link);
    tools.devices.set(name, d);
    for (const old of [...d.terms.keys()]) {
      if (old !== term) {
        Tools.detach(tools, old, name, "restarted");
        Mcp.drop(tools.mcp, name);
      }
    }
    Tools.sync(d, term, () => true);
    void Tools.look(tools, name);
    Tools.plug(tools);
    tools.hub.online(name);
    return name;
  }

  export function sync(d: Device, term: string, fresh: (id: string) => boolean): void {
    const send = d.terms.get(term)?.send ?? (() => {});
    const mine = [...d.jobs].filter(([, j]) => j.term === term);
    send({ $: "jobs", ids: mine.map(([id]) => id) });
    mine.filter(([id]) => fresh(id)).forEach(([id, j]) => send({ $: "job", id, job: j.job }));
  }

  export function detach(tools: Tools, term: string, device: string, how = "stopped"): void {
    const d = tools.devices.get(device);
    if (d === undefined || !d.terms.delete(term)) {
      return;
    }
    if (d.terms.size === 0 && d.skills.length > 0) {
      tools.hub.change();
    }
    for (const job of d.jobs.values()) {
      if (job.term === term) {
        job.end({ text: "The device " + device + " that ran this " + how + ".", fail: true });
      }
    }
    // its jobs go on, and it reports them once back (#228)
    if (d.bg.term === term) {
      d.bg.term = "";
    }
    Tools.plug(tools);
  }

  // a device signed out reports its jobs no more
  export function jobs_gone(tools: Tools, device: string, d: Device): void {
    const jobs = d.bg.jobs;
    d.bg = { term: "", jobs: [] };
    for (const job of jobs) {
      Tools.report(tools, job.agent, JOB + job.id + "] " + device + ": no word on it: the device was signed out while it ran");
    }
  }

  export function running(tools: Tools, device: string, term: string, jobs: unknown): void {
    const d = tools.devices.get(device);
    if (d !== undefined && d.terms.has(term)) {
      d.bg = { term, jobs: items(jobs).map((j) => ({ id: text_of(get(j, "id")), agent: text_of(get(j, "agent")), command: text_of(get(j, "command")), since: Number(get(j, "since")) })) };
      tools.hub.change();
    }
  }

  // the jobs of the agents mine names that run on their devices now
  export function bg(tools: Tools, mine: (agent: string) => boolean): BgJob[] {
    return [...tools.devices].flatMap(([device, d]) => d.bg.jobs.filter((j) => mine(j.agent)).map((j) => ({ device, id: j.id })));
  }

  export function detach_unless_back(tools: Tools, term: string, device: string, link: Link): void {
    if (tools.devices.get(device)?.terms.get(term) === link && !link.live()) {
      Tools.detach(tools, term, device, "went away");
    }
  }

  export function lost(tools: Tools, term: string, device: string): void {
    const link = tools.devices.get(device)?.terms.get(term);
    if (link === undefined || link.live()) {
      return;
    }
    Mcp.drop(tools.mcp, device);
    setTimeout(() => Tools.detach_unless_back(tools, term, device, link), GRACE).unref?.();
    Tools.plug(tools);
  }

  export function forget(tools: Tools, device: string): void {
    const d = tools.devices.get(device);
    if (d === undefined) {
      return;
    }
    tools.devices.delete(device);
    d.terms.clear();
    for (const job of [...d.jobs.values()]) {
      job.end({ text: "The device " + device + " that ran this was signed out.", fail: true });
    }
    Tools.jobs_gone(tools, device, d);
    Tools.plug(tools);
  }

  export function servers(tools: Tools, device: string, mcp: unknown): void {
    const d = tools.devices.get(device);
    if (d === undefined) {
      return;
    }
    const notes: string[] = [];
    try {
      d.mcp = config.config_mcp(mcp, device, notes);
    } catch (err) {
      d.mcp = [];
      notes.push(err_why(err).replace(/^config: /, ""));
    }
    const why = notes.join("; ");
    if (why !== d.why) {
      d.why = why;
      if (why !== "") {
        console.error("ki: device " + device + ": " + why);
        tools.hub.note("The device " + device + "'s MCP servers: " + why + ".");
      }
    }
    Tools.plug(tools);
  }

  export function same_prefix_note(name: string, prefix: string, other: string): string {
    return "The device " + name + "'s MCP servers are left out: their tools would be named " + prefix + "_…, as the device " + other + "'s are. Rename one of the two (name in its ~/.config/ki/device.json).";
  }

  export function plug(tools: Tools): void {
    const prefix_owner = new Map<string, string>();
    const next: config.McpServer[] = [];
    const opened = Tools.opened(tools);
    for (const [name, d] of opened) {
      const prefix = config.config_mcp_prefix(name);
      const other = d.mcp.length === 0 ? undefined : prefix_owner.get(prefix);
      const clash = other === undefined ? "" : Tools.same_prefix_note(name, prefix, other);
      if (clash !== d.clash) {
        d.clash = clash;
        if (clash !== "") {
          console.error("ki: " + clash);
          tools.hub.note(clash);
        }
      }
      if (d.mcp.length > 0 && other === undefined) {
        prefix_owner.set(prefix, name);
        next.push(...d.mcp);
      }
    }
    for (const d of tools.devices.values()) {
      if (d.terms.size === 0) {
        d.clash = "";
      }
    }
    Mcp.sync(tools.mcp, next);
    tools.hub.devices(Tools.live_devices(tools));
    tools.hub.change();
  }

  export function left(tools: Tools): void {
    if (!tools.left && config.MCP_ENV_NOTE !== null) {
      tools.left = true;
      tools.hub.note(config.MCP_ENV_NOTE);
    }
  }

  export function live(d: Device | undefined): boolean {
    return d !== undefined && [...d.terms.values()].some((t) => t.live());
  }

  // a turn of who's starts, and ends
  export function hold(tools: Tools, who: string): void {
    Tools.free(tools, who);
    tools.held.set(who, Mcp.hold(tools.mcp));
  }

  export function free(tools: Tools, who: string): void {
    const all = tools.held.get(who);
    tools.held.delete(who);
    if (all !== undefined) {
      Mcp.free(tools.mcp, all);
    }
    Tools.views_clear(tools, who);
  }

  // the servers who's turn holds, else the ones on now
  export function held(tools: Tools, who: string): Held {
    return tools.held.get(who) ?? Mcp.on(tools.mcp);
  }

  export function prune(tools: Tools, kept: Set<string>): void {
    for (const [name, d] of [...tools.devices]) {
      if (!kept.has(d.who)) {
        Tools.forget(tools, name);
      }
    }
  }

  export function opened(tools: Tools): [string, Device][] {
    return [...tools.devices].filter(([, d]) => d.terms.size > 0).sort(([a], [b]) => Mcp.by_name(a, b));
  }

  export function live_devices(tools: Tools): string[] {
    return Tools.opened(tools).filter(([, d]) => Tools.live(d)).map(([name]) => name);
  }

  export function open(tools: Tools, device: string): Device | string {
    const d = tools.devices.get(device);
    const open = Tools.opened(tools).map(([name]) => name).join(", ") || "none";
    if (d === undefined || d.terms.size === 0) {
      return "No device " + device + " is open (its ki device isn't running). Open: " + open + ". Only the user starts it, so don't retry or wait: end your turn, saying what is left.";
    }
    return d;
  }

  export function job(tools: Tools, device: string, job: Job, signal: AbortSignal, id: string): Promise<Out> {
    const run = tools.devices.get(device)?.jobs.get(id) ?? Tools.start_job(tools, device, job, id);
    if (typeof run === "string") {
      return Promise.resolve({ text: run, fail: true });
    }
    const stop = () => run.end({ text: "Stopped.", fail: true });
    signal.aborted ? stop() : signal.addEventListener("abort", stop, { once: true });
    return run.out;
  }

  export function start_job(tools: Tools, device: string, job: Job, id: string): Running | string {
    const d = Tools.open(tools, device);
    if (typeof d === "string") {
      return d;
    }
    const terms = [...d.terms];
    const [term] = terms.filter(([, t]) => t.live()).at(-1) ?? terms[terms.length - 1];
    const run = Tools.track(d, id, term, job);
    Tools.sync(d, term, (x) => x === id);
    return run;
  }

  export function track(d: Device, id: string, term: string, job: Job): Running {
    const { promise, resolve } = Promise.withResolvers<Out>();
    const end = (out: Out) => {
      if (d.jobs.delete(id)) {
        Tools.sync(d, term, () => false);
        resolve(out);
      }
    };
    const run = { term, job, out: promise, end };
    d.jobs.set(id, run);
    return run;
  }

  export function out(x: unknown): Out {
    const imgs = items(get(x, "imgs")).flatMap((img) => {
      const [type, data] = [get(img, "type"), get(img, "data")];
      return typeof type === "string" && typeof data === "string" ? [{ type, data }] : [];
    });
    const empty = get(x, "empty");
    return { text: text_of(get(x, "text")), fail: get(x, "fail") === true, ...(get(x, "imgs") === undefined ? {} : { imgs }), ...(typeof empty === "boolean" ? { empty } : {}) };
  }

  export function done(tools: Tools, device: string, id: string, out: Out): void {
    tools.devices.get(device)?.jobs.get(id)?.end(out);
  }

  export function report(tools: Tools, who: string, text: string): void {
    const a = Team.get(who);
    if (a !== null && a.temp !== 0 && a.archived !== 0) {
      const to = (a.parent === null ? undefined : tools.seats.get(a.parent)) ?? tools.seats.get(Team.first().id);
      to?.report(text.replace("] ", "] " + a.name + " (" + a.id + ")'s job, "));
      return;
    }
    const seat = tools.seats.get(who);
    (seat ?? tools.seats.get(Team.first().id))?.report(seat === undefined ? text.replace("] ", "] " + who + "'s job, ") : text);
  }

}
