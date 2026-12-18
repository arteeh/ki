import * as fs from "node:fs";
import * as path from "node:path";
import type { Subprocess } from "bun";
import { AskAI, type Ask, type Block, type End, type Event, type Img, type Media, type Say, type Try } from "./AskAI.ts";
import { Agent, BUSY, TOO_LONG, type Emit } from "./Agent.ts";
import { Harness } from "./Harness.ts";
import { AGY_ITEM_MAX, Limit } from "./Limit.ts";
import { OpenAI } from "./OpenAI.ts";
import { Pick, type Listed, type Modality } from "./Pick.ts";
import { read_media_file } from "./Media.ts";
import { agy_media, bytes_label, bytes_over, live_push, media_resolve, type Live } from "./View.ts";
import * as config from "./Config.ts";
import { err_why } from "./Err.ts";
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
export type Hand = (tool: string, imgs: Img[], media: Media[], signal: AbortSignal) => Promise<{ note?: string; skip?: string } | { error: string } | null>;
const HANDS = new Map<string, { route: string; hand: Hand }>();
const PRELOADED = new Map<string, { route: string; listed: boolean }>();

class Preload extends Error {}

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

const QUOTA = /quota|rate.?limit|resource.?exhausted|usage.?limit|too many requests/i;

const WS = "[ \\t\\u00A0]";
const SPAN_PART = "\\d+(?:\\.\\d+)?(?:" + WS + "*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|[dhms]))(?![a-z])";
const SPAN = SPAN_PART + "(?:(?:" + WS + "*," + WS + "*(?:and" + WS + "+)?|" + WS + "+and" + WS + "+|" + WS + "*)" + SPAN_PART + "){0,4}";
const ISO = "\\d{4}-\\d\\d-\\d\\dT[\\d:.]+(?:Z|[+-]\\d\\d:?\\d\\d)?";

// agy delivers HTTP 429 ResourceExhausted as normal assistant text followed by
// end_turn (#249, #284); match only standalone trailing warning lines
const QUOTA_PREFIX = new RegExp("^⚠[\\uFE0E\\uFE0F]?" + WS + "+");
const QUOTA_NOUN = "(?:quota(?:" + WS + "+limit)?|(?:usage|rate|request|api|plan|subscription|account|model|daily|weekly|hourly|monthly|third[ \\t\\u00A0-]+party)[ \\t\\u00A0_-]+limit)";
const QUOTA_END = "(?:(?:" + WS + "+(?:has" + WS + "+been|is|was))?" + WS + "+(?:reached|exceeded|exhausted)(?:" + WS + "+for" + WS + "+[^:\"'\\u201C\\u201D\\u2018\\u2019,;!?()\\[\\]]{1,60})?)";
const QUOTA_HEAD_BAD = /^(?:["'\u201C\u201D\u2018\u2019(\[]|(?:if|when|whenever|unless|once|before|after|while|suppose|assuming|the[ \t\u00A0]+user|a[ \t\u00A0]+user|users?|someone|we|they|he|she)\b)/i;
const QUOTA_FIRST = new RegExp(
  "^(?:"
  + "[^:\"'\\u201C\\u201D\\u2018\\u2019,;!?()\\[\\]]{0,100}\\b" + QUOTA_NOUN + QUOTA_END
  + "|you(?:'ve|" + WS + "+have)?" + WS + "+(?:reached|exceeded|exhausted)" + WS + "+[^:\"'\\u201C\\u201D\\u2018\\u2019,;!?()\\[\\]]{0,60}\\b" + QUOTA_NOUN
  + "|(?:[a-z0-9_-]+" + WS + "+){0,3}(?:resource[ \\t\\u00A0_-]+exhausted|too" + WS + "+many" + WS + "+requests|(?:out" + WS + "+of|insufficient)" + WS + "+(?:[a-z0-9_-]+" + WS + "+){0,2}quota)"
  + ")$",
  "i",
);
const QUOTA_CUE = new RegExp(
  "\\b(?:reset(?:s|ting)?|try" + WS + "+again|retr(?:y|ying)|wait(?:ing)?|upgrad(?:e|ing)|switch(?:ing)?)\\b",
  "i",
);
const QUOTA_RESET_SPAN = new RegExp(
  "\\b(?:reset(?:s|ting)?|try" + WS + "+again|retr(?:y|ying))(?::?" + WS + "+(?:in|after))?[: \\t\\u00A0]+(" + SPAN + ")",
  "i",
);
const QUOTA_RESET_ISO = new RegExp(
  "\\b(?:reset(?:s|ting)?|try" + WS + "+again|retr(?:y|ying))(?::?" + WS + "+(?:at|after|until))?[: \\t\\u00A0]+(" + ISO + ")",
  "i",
);
const QUOTA_ISO = new RegExp(ISO);
const QUOTA_MAX = 500;

// agy's words for a sign-in it doesn't have, or has no longer
const SIGNED_OUT = /authentication required|unauthenticated|not (signed|logged) in|please (sign|log) in|(sign|log).?in (has )?expired|invalid_grant/i;

// what a call that went quiet or was stopped ends as
class Halted extends Error {}

const CLEANED = { done: false };

const OLD = 86400e3;

type Fence = { ch: string; len: number };

type LinkFilter = {
  buf       : string;
  mode      : "none" | "tick" | "link";
  ticks     : number;
  bs_odd    : boolean;
  after_bang: boolean;
};

const LINK_MAX = 4096;

function link_filter(): LinkFilter {
  return { buf: "", mode: "none", ticks: 0, bs_odd: false, after_bang: false };
}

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
  link          : LinkFilter;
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
  handed        : Map<string, { imgs: Img[]; media: Media[] }>;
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

function unwrap_code(label: string): { ticks: string; inner: string } | null {
  let n = 0;
  while (n < label.length && label[n] === "`") {
    n++;
  }
  if (n === 0 || label.length <= 2 * n) {
    return null;
  }
  const ticks = label.slice(0, n);
  if (!label.endsWith(ticks)) {
    return null;
  }
  const inner = label.slice(n, -n);
  if (inner.startsWith("`") || inner.endsWith("`")) {
    return null;
  }
  for (let i = 0; i < inner.length; ) {
    if (inner[i] !== "`") {
      i++;
      continue;
    }
    let j = i;
    while (j < inner.length && inner[j] === "`") {
      j++;
    }
    if (j - i === n) {
      return null;
    }
    i = j;
  }
  return { ticks, inner };
}

function has_line_ref(core: string, start: string, end: string | undefined): boolean {
  const range = end === undefined ? start + "(?:-L?\d+)?" : start + "(?:[-\u2013\u2014]L?" + end + ")?";
  return new RegExp("(?::|#L)" + range + "$", "i").test(core)
    || new RegExp("\blines?[ \t]+" + (end === undefined ? start : start + "[ \t]*[-\u2013\u2014][ \t]*L?" + end) + "\b", "i").test(core);
}

function rewrite_file_link(label: string, url: string): string {
  const m = /#L(\d+)(?:-L?(\d+))?$/i.exec(url);
  if (m === null) {
    return label;
  }
  const [, start, end] = m;
  const suffix = ":" + (end === undefined ? start : start + "-" + end);
  const code = unwrap_code(label);
  if (code !== null) {
    return has_line_ref(code.inner.trim(), start, end) ? label : code.ticks + code.inner + suffix + code.ticks;
  }
  return has_line_ref(label.trim(), start, end) ? label : label + suffix;
}

function classify_link(buf: string): { status: "partial" } | { status: "fail" } | { status: "match"; label: string; url: string } {
  let depth = 1;
  let code_ticks = 0;
  let close = -1;
  for (let i = 1; i < buf.length; ) {
    const c = buf[i];
    if (c === "\n" || c === "\r") {
      return { status: "fail" };
    }
    if (code_ticks > 0) {
      if (c === "`") {
        let j = i;
        while (j < buf.length && buf[j] === "`") {
          j++;
        }
        if (j === buf.length) {
          return { status: "partial" };
        }
        if (j - i === code_ticks) {
          code_ticks = 0;
        }
        i = j;
      } else {
        i++;
      }
      continue;
    }
    if (c === "\\") {
      if (i + 1 === buf.length) {
        return { status: "partial" };
      }
      if (buf[i + 1] === "\n" || buf[i + 1] === "\r") {
        return { status: "fail" };
      }
      i += 2;
    } else if (c === "`") {
      let j = i;
      while (j < buf.length && buf[j] === "`") {
        j++;
      }
      if (j === buf.length) {
        return { status: "partial" };
      }
      code_ticks = j - i;
      i = j;
    } else if (c === "[") {
      depth++;
      i++;
    } else if (c === "]") {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
      i++;
    } else {
      i++;
    }
  }
  if (close < 0) {
    return buf.length >= LINK_MAX ? { status: "fail" } : { status: "partial" };
  }
  const label = buf.slice(1, close);
  if (label === "") {
    return { status: "fail" };
  }
  const open = close + 1;
  if (open === buf.length) {
    return { status: "partial" };
  }
  if (buf[open] !== "(") {
    return { status: "fail" };
  }
  const u_start = open + 1;
  const rest = buf.slice(u_start);
  if (rest.length < 7) {
    return "file://".startsWith(rest.toLowerCase()) ? { status: "partial" } : { status: "fail" };
  }
  if (!rest.toLowerCase().startsWith("file://")) {
    return { status: "fail" };
  }
  let parens = 1;
  for (let k = u_start + 7; k < buf.length; ) {
    const c = buf[k];
    if (/[\s\x00-\x1f]/.test(c)) {
      return { status: "fail" };
    }
    if (c === "\\") {
      if (k + 1 === buf.length) {
        return { status: "partial" };
      }
      if (/[\s\x00-\x1f]/.test(buf[k + 1])) {
        return { status: "fail" };
      }
      k += 2;
    } else if (c === "(") {
      parens++;
      k++;
    } else if (c === ")") {
      parens--;
      if (parens === 0) {
        const url = buf.slice(u_start, k);
        return url.length > 7 ? { status: "match", label, url } : { status: "fail" };
      }
      k++;
    } else {
      k++;
    }
  }
  return buf.length >= LINK_MAX ? { status: "fail" } : { status: "partial" };
}

function b64_bytes(data: string): number {
  const pad = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - pad);
}

function hand_label(imgs: Img[], media: Media[]): string {
  const parts: string[] = [];
  if (imgs.length > 0) {
    parts.push(imgs.length === 1 ? "an image" : imgs.length + " images");
  }
  if (media.length > 0) {
    parts.push(media.length === 1 ? (media[0].kind === "video" ? "a video" : media[0].kind === "audio" ? "an audio clip" : "a PDF") : media.length + " media files");
  }
  return parts.join(" and ");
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
    const base = { ...process.env, HOME: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" };
    if (process.platform !== "win32") {
      return base;
    }
    const [local, roaming] = [path.join(home, "AppData", "Local"), path.join(home, "AppData", "Roaming")];
    fs.mkdirSync(local, { recursive: true });
    fs.mkdirSync(roaming, { recursive: true });
    return { ...base, USERPROFILE: home, LOCALAPPDATA: local, APPDATA: roaming };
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

  // agy 1.5.27 omits application/pdf resource blocks on Claude models as unsupported
  export function modalities(model: string): Modality[] {
    const mods = Pick.modalities({ vendor: "google-sub", model, effort: "", speed: "" }, config.OFFER.catalog);
    return /^claude-/i.test(model) ? mods.filter((m) => m !== "file") : mods;
  }

  export function media_accept(model: string): string[] {
    return agy_media(Agy.modalities(model)).map((m) => m.type);
  }

  export async function encode(
    blocks: Block[],
    modalities: readonly Modality[],
    next_id: () => string,
    mode: "prompt" | "tool" | "strict" = "prompt",
    signal?: AbortSignal,
  ): Promise<{ parts: unknown[]; imgs: Img[]; media: Media[]; notes: string[]; error?: string }> {
    const parts: unknown[] = [];
    const imgs: Img[] = [];
    const media: Media[] = [];
    const all_notes: string[] = [];
    const seen = new Set<string>();
    const accept = agy_media(modalities).map((s) => s.type);
    const fail = (error: string) => ({ parts: [], imgs: [], media: [], notes: [], error });
    for (const b of blocks) {
      const notes: string[] = [];
      const text_part = b.text !== "" ? { type: "text", text: b.text } : null;
      if (text_part !== null) {
        parts.push(text_part);
      }
      for (const img of b.imgs ?? []) {
        const raw = b64_bytes(img.data);
        if (raw > AGY_ITEM_MAX) {
          if (mode === "strict") {
            return fail("An image is " + bytes_over(raw, AGY_ITEM_MAX) + ", over google-sub's " + bytes_label(AGY_ITEM_MAX) + " per-item limit.");
          }
          notes.push("[An image (" + bytes_over(raw, AGY_ITEM_MAX) + ") was not attached because it exceeds google-sub's " + bytes_label(AGY_ITEM_MAX) + " inline limit.]");
          continue;
        }
        imgs.push(img);
        parts.push({ type: "image", mimeType: img.type, data: img.data });
      }
      for (const m of b.media ?? []) {
        if (m.missing === true || seen.has(m.path)) {
          continue;
        }
        const spec = media_resolve(m.type, accept);
        if (spec === undefined) {
          continue;
        }
        const got = await read_media_file(m, { max_bytes: AGY_ITEM_MAX, vendor: "google-sub", signal });
        if (!got.ok) {
          if (mode === "strict") {
            return fail(got.error);
          }
          if (got.reason === "oversized") {
            seen.add(m.path);
            const size = got.size === undefined ? "" : " (" + bytes_over(got.size, AGY_ITEM_MAX) + ")";
            notes.push("[" + m.name + size + " was not attached because it exceeds google-sub's " + bytes_label(AGY_ITEM_MAX) + " inline limit; use download to fetch it to a device.]");
          }
          continue;
        }
        seen.add(m.path);
        media.push(m);
        if (spec.kind === "audio") {
          parts.push({ type: "audio", mimeType: spec.type, data: got.data });
        } else {
          parts.push({ type: "resource", resource: { uri: "ki://media/" + next_id() + "." + spec.ext, mimeType: spec.type, blob: got.data } });
        }
      }
      if (notes.length > 0) {
        all_notes.push(...notes);
        if (mode === "prompt") {
          if (text_part !== null) {
            text_part.text += "\n" + notes.join("\n");
          } else {
            parts.push({ type: "text", text: notes.join("\n") });
          }
        }
      }
    }
    return { parts, imgs, media, notes: all_notes };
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

  // Ki's MCP server for a call: its tools named as agy names them, agy's
  // toolSummary left out, their images handed to the call (Hand)
  export function mcp(server: string, hand: string, model: string): string {
    return server + "?" + new URLSearchParams({ prefix: "mcp_" + MCP + "_", drop: SUMMARY, hand, vendor: "google-sub", model }).toString();
  }

  export function hand(key: string, route: string): Hand | undefined {
    const h = HANDS.get(key);
    return h?.route === route ? h.hand : undefined;
  }

  export function listed(key: string, route: string): void {
    const p = PRELOADED.get(key);
    if (p !== undefined && p.route === route) {
      p.listed = true;
    }
  }

  export async function warm(server: string, signal: AbortSignal, halted: Promise<never>): Promise<void> {
    const stop = new AbortController();
    const on_abort = () => stop.abort();
    signal.addEventListener("abort", on_abort, { once: true });
    if (signal.aborted) {
      stop.abort();
    }
    try {
      const req = fetch(server + "?warm=1", {
        method  : "POST",
        headers : { "content-type": "application/json" },
        body    : JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        signal  : stop.signal,
      }).then((r) => r.text()).catch(() => {});
      await Promise.race([req, halted]);
    } finally {
      signal.removeEventListener("abort", on_abort);
      stop.abort();
    }
  }

  // and its session, with Ki's tools if it has a server (Agy.mcp)
  export async function open(system: string, server: string, search: boolean, heard: (m: Msg) => void, say?: (text: string) => void, halt?: Promise<never>, verify?: string): Promise<Session> {
    const s = await Agy.start(system, search, heard, say, halt);
    try {
      const mcpServers = server === "" ? [] : [{ type: "http", name: MCP, url: server, headers: [] }];
      const meta = mcpServers.length > 0 ? { _meta: { antigravity: { eagerMcpServers: [MCP] } } } : {};
      const made = await Promise.race([s.peer.call<unknown>("session/new", { cwd: s.dir, mcpServers, ...meta }), halt ?? new Promise<never>(() => {})]);
      Object.assign(s, { id: str(get(made, "sessionId")) ?? "", models: made, tier: text_of(get(get(get(get(made, "_meta"), "antigravity"), "tier"), "name")) });
      if (server !== "" && verify !== undefined && PRELOADED.get(verify)?.listed !== true) {
        throw new Preload("Antigravity CLI did not attach Ki's MCP server during session/new");
      }
      return s;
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
    let preload_retried = false;
    try {
      for (;;) {
        if (signal.aborted) {
          return {};
        }
        const extra = [...extra_init, ...AskAI.handoff(done, started).filter(keep)];
        const got = await Agy.call(ask, base, extra, emit, log, signal, acted, () => (seen = []), steer, steered);
        if (got.preload === true && !preload_retried && !acted.v && !signal.aborted) {
          preload_retried = true;
          continue;
        }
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
        if (signal.aborted) {
          return {};
        }
        if (seen.length > 0) {
          Agent.fail(got.limit.why || "limit", seen, "limit").entries.forEach((e) => on({ $: "Entry", ...e }));
          seen = [];
        }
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
  export async function call(ask: Ask, blocks: Block[], extra: Block[], emit: Emit, on: (ev: Event) => void, signal: AbortSignal, acted: { v: boolean }, fresh: () => void, steer: { wake: () => void }, steered: (say: Say) => void): Promise<Partial<End> & { limit?: { until: number | null; why: string }; preload?: boolean }> {
    const start_at = ask.context?.at() ?? 0;
    const t: Turn = { ask, emit, on, acted, fresh, tools: new Map(), words: "", line: "", fence: null, link: link_filter(), held: "", quota: null, quota_say: "", replies: [], mind: "", thought: false, spoke: false, prompting: false, step_at: start_at, step_updates: 0, step_streamed: false, pending_used: null, last_used: null, last_at: start_at, missed_step: false, steered_at: null, handed: new Map() };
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
    const modalities = Agy.modalities(ask.model);
    const accept = agy_media(modalities).map((s) => s.type);
    const eligible = (m: Media) => m.missing !== true && media_resolve(m.type, accept) !== undefined;
    const max = Math.max(0, blocks.length - 1);
    const img = blocks.findIndex((b) => (b.imgs?.length ?? 0) > 0 || (b.media ?? []).some(eligible));
    const split = img < 0 ? max : Math.min(img, max);
    const prefix = blocks.slice(0, split).map((b) => b.text).join("");
    const tail = [...blocks.slice(split), ...extra];
    const system = prefix === "" ? OpenAI.system(ask) : OpenAI.system(ask) + "\n\n" + prefix;
    let media_seq = 0;
    const next_id = () => "m" + (++media_seq);
    const init_encoded = await Agy.encode(tail, modalities, next_id, "prompt", signal);
    const key = crypto.randomUUID();
    let s: Session | null = null;
    try {
      if (ask.server !== "") {
        await Agy.warm(ask.server, signal, halted);
        PRELOADED.set(key, { route: new URL(ask.server).pathname, listed: false });
      }
      s = await Agy.open(system, ask.server === "" ? "" : Agy.mcp(ask.server, key, ask.model), ask.searches, (m) => {
        Agy.update(t, m);
        arm(IDLE);
      }, undefined, halted, ask.server === "" ? undefined : key);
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
      const send = (prompt: unknown[]) => {
        if (latest_got !== null) {
          supersede(latest_got.got);
          latest_got = null;
        }
        const my = ++seq;
        const p = peer.call<unknown>("session/prompt", { sessionId: id, prompt });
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
            const enc = await Agy.encode([{ text: say.text, mark: false, imgs: say.imgs, media: say.media }], modalities, next_id, "prompt", signal);
            if (closed || why !== null) {
              break;
            }
            send(enc.parts);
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
      const hand: Hand = async (tool, imgs, media, call_signal) => {
        const strict = tool === "view_media";
        if (closed || why !== null || call_signal.aborted) {
          return strict && media.length > 0 ? { error: "google-sub session is not accepting media." } : null;
        }
        const ok_media = media.filter(eligible);
        if (strict && ok_media.length < media.length) {
          return { error: "This google-sub model does not accept media attachments." };
        }
        if (imgs.length === 0 && ok_media.length === 0) {
          return null;
        }
        const enc = await Agy.encode([{ text: "", mark: false, imgs, media: ok_media }], modalities, next_id, strict ? "strict" : "tool", call_signal);
        if (enc.error !== undefined) {
          return { error: enc.error };
        }
        if (enc.imgs.length === 0 && enc.media.length === 0) {
          return enc.notes.length > 0 ? { skip: enc.notes.join("\n") } : null;
        }
        if (closed || why !== null || call_signal.aborted) {
          return strict && ok_media.length > 0 ? { error: "google-sub session is not accepting media." } : null;
        }
        const items = hand_label(enc.imgs, enc.media);
        const mark = crypto.randomUUID().slice(0, 8);
        send([{ type: "text", text: Prompts.prompt("tool-media", { tool, items, mark }) }, ...enc.parts]);
        await Promise.race([Machine.nap(HAND_WAIT, call_signal), finished, halted]).catch(() => {});
        const note = Prompts.prompt("tool-media-next", { items, mark });
        t.handed.set(note, { imgs: enc.imgs, media: enc.media });
        return { note, ...(enc.notes.length > 0 ? { skip: enc.notes.join("\n") } : {}) };
      };
      if (ask.server !== "") {
        HANDS.set(key, { route: new URL(ask.server).pathname, hand });
      }
      send(init_encoded.parts);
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
            Agy.filter_links(t, held);
          }
          Agy.flush_links(t);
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
          Agy.filter_links(t, held);
        }
        Agy.flush_links(t);
        Agy.close_tools(t, "tool call did not complete before turn ended");
        Agy.flush_mind(t);
        Agy.flush(t);
        return { ok: true, text: t.replies.join("\n\n") };
      }
      return stopped === "cancelled" && (why === "stop" || signal.aborted) ? {} : { text: "Antigravity CLI stopped: " + text_of(stopped, "no reason given"), why: "stopReason " + text_of(stopped), stop: "down" };
    } catch (err) {
      if (why === "stop") {
        return {};
      }
      if (why === "quiet") {
        return { text: t.spoke ? BUSY : "Antigravity CLI gave no word in " + FIRST / 60e3 + " minutes: Ki's agent file may name a tool it doesn't have", why: "agy was quiet", stop: "down", off: true };
      }
      return Agy.failed(ask, err);
    } finally {
      PRELOADED.delete(key);
      HANDS.delete(key);
      closed = true;
      t.prompting = false;
      steer.wake = () => {};
      if (draining_job.p !== null) {
        await draining_job.p;
      }
      if (t.tools.size > 0) {
        Agy.close_tools(t, why === "stop" || signal.aborted ? "tool call cancelled (turn stopped)" : why === "quiet" ? "tool call did not complete (timed out)" : "tool call did not complete before turn ended");
      }
      if (!signal.aborted && why !== "stop" && t.quota === null) {
        if (t.held !== "" && Agy.quota_warning(t.held) === null) {
          const held = t.held;
          t.held = "";
          Agy.filter_links(t, held);
        }
        Agy.flush_links(t);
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
  export function failed(ask: Ask, err: unknown): Partial<End> & { limit?: { until: number | null; why: string }; preload?: boolean } {
    const why = err_why(err);
    if (ask.patient !== true) {
      console.error("google-sub: " + why.slice(0, 300));
    }
    if (err instanceof Preload) {
      return { text: why, why, stop: "down", off: true, preload: true };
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
    const at = Date.parse(QUOTA_RESET_ISO.exec(why)?.[1] ?? QUOTA_ISO.exec(why)?.[0] ?? "");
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
    if (text.length > QUOTA_MAX || /[\r\n]/.test(text) || !QUOTA_PREFIX.test(text)) {
      return null;
    }
    const body = text.replace(QUOTA_PREFIX, "").trimEnd();
    const split = /^([^.!?;]+)[.!?;]+(?:[ \t\u00A0]+(.*))?$/.exec(body);
    if (split === null) {
      return null;
    }
    const first = split[1].trim();
    const rest = (split[2] ?? "").trim();
    if (first === "" || rest === "" || QUOTA_HEAD_BAD.test(first)) {
      return null;
    }
    return QUOTA_FIRST.test(first) && QUOTA_CUE.test(rest) ? body : null;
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
    if (body !== "" && (body[0] === "\uFE0E" || body[0] === "\uFE0F")) {
      body = body.slice(1);
    }
    return body === "" || /^[ \t\u00A0]/.test(body);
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
      const was = t.fence;
      t.fence = t.fence === null ? fence_open(full) : fence_close(full, t.fence) ? null : t.fence;
      if (t.fence !== was) {
        t.link.ticks = 0;
        t.link.bs_odd = false;
        t.link.after_bang = false;
      }
      rest = rest.slice(nl + 1);
    }
    t.line += rest;
    t.emit("reply", s);
  }

  export function filter_links(t: Turn, input: string): void {
    let out = "";
    const flush_out = () => {
      if (out !== "") {
        Agy.emit_text(t, out);
        out = "";
      }
    };
    const f = t.link;
    for (let i = 0; i < input.length; ) {
      if (t.fence !== null) {
        flush_out();
        const nl = input.indexOf("\n", i);
        const end = nl < 0 ? input.length : nl + 1;
        Agy.emit_text(t, input.slice(i, end));
        i = end;
        continue;
      }
      const c = input[i];
      if (f.mode === "tick") {
        if (c === "`") {
          f.buf += "`";
          i++;
          continue;
        }
        const run = f.buf;
        f.buf = "";
        f.mode = "none";
        f.ticks = f.ticks === 0 ? run.length : f.ticks === run.length ? 0 : f.ticks;
        f.bs_odd = false;
        f.after_bang = false;
        out += run;
        continue;
      }
      if (f.mode === "link") {
        f.buf += c;
        i++;
        const res = classify_link(f.buf);
        if (res.status === "partial") {
          continue;
        }
        if (res.status === "match") {
          f.buf = "";
          f.mode = "none";
          f.bs_odd = false;
          f.after_bang = false;
          out += rewrite_file_link(res.label, res.url);
          continue;
        }
        const failed = f.buf;
        f.buf = "";
        f.mode = "none";
        f.bs_odd = false;
        f.after_bang = false;
        out += "[";
        flush_out();
        Agy.filter_links(t, failed.slice(1));
        continue;
      }
      if (f.ticks > 0) {
        if (c === "`") {
          f.mode = "tick";
          f.buf = "`";
          i++;
        } else if (c === "\n") {
          if ((t.line + out).trim() === "") {
            f.ticks = 0;
          }
          f.bs_odd = false;
          f.after_bang = false;
          out += "\n";
          flush_out();
          i++;
        } else {
          let j = i + 1;
          while (j < input.length && input[j] !== "`" && input[j] !== "\n") {
            j++;
          }
          f.bs_odd = false;
          f.after_bang = false;
          out += input.slice(i, j);
          i = j;
        }
        continue;
      }
      if (c === "`") {
        if (f.bs_odd) {
          out += "`";
          f.bs_odd = false;
          f.after_bang = false;
        } else {
          f.mode = "tick";
          f.buf = "`";
          f.after_bang = false;
        }
        i++;
      } else if (c === "[") {
        if (f.bs_odd || f.after_bang) {
          out += "[";
          f.bs_odd = false;
          f.after_bang = false;
        } else {
          f.mode = "link";
          f.buf = "[";
        }
        i++;
      } else if (c === "\\") {
        out += "\\";
        f.bs_odd = !f.bs_odd;
        f.after_bang = false;
        i++;
      } else if (c === "!") {
        out += "!";
        f.after_bang = !f.bs_odd;
        f.bs_odd = false;
        i++;
      } else if (c === "\n") {
        out += "\n";
        f.bs_odd = false;
        f.after_bang = false;
        flush_out();
        i++;
      } else {
        let j = i + 1;
        while (j < input.length) {
          const ch = input[j];
          if (ch === "`" || ch === "[" || ch === "\\" || ch === "!" || ch === "\n") {
            break;
          }
          j++;
        }
        out += input.slice(i, j);
        f.bs_odd = false;
        f.after_bang = false;
        i = j;
      }
    }
    flush_out();
  }

  export function flush_links(t: Turn): void {
    while (t.link.buf !== "") {
      if (t.link.mode === "tick") {
        const run = t.link.buf;
        t.link.buf = "";
        t.link.mode = "none";
        t.link.ticks = t.link.ticks === 0 ? run.length : t.link.ticks === run.length ? 0 : t.link.ticks;
        t.link.bs_odd = false;
        t.link.after_bang = false;
        Agy.emit_text(t, run);
      } else {
        const failed = t.link.buf;
        t.link.buf = "";
        t.link.mode = "none";
        t.link.bs_odd = false;
        t.link.after_bang = false;
        Agy.emit_text(t, "[");
        Agy.filter_links(t, failed.slice(1));
      }
    }
  }

  export function feed(t: Turn, chunk: string): void {
    let rest = t.held + chunk;
    t.held = "";
    while (rest.length > 0) {
      const cur = t.line + t.link.buf;
      const can_hold = t.fence === null && (
        cur === ""
          ? Agy.may_be_quota_tail(rest)
          : fence_open(cur) === null && /^[\r\n]/.test(rest) && Agy.may_be_quota_tail(rest)
      );
      if (can_hold) {
        t.held = rest;
        return;
      }
      if (t.fence !== null || (cur !== "" && fence_open(cur) !== null) || /^[\r\n]/.test(rest)) {
        const nl = rest.indexOf("\n");
        const take = nl < 0 ? rest.length : nl + 1;
        Agy.filter_links(t, rest.slice(0, take));
        rest = rest.slice(take);
        continue;
      }
      const br = rest.search(/[\r\n]/);
      const take = br < 0 ? rest.length : br;
      Agy.filter_links(t, rest.slice(0, take));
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

  export function close_tools(t: Turn, why: string): void {
    for (const id of [...t.tools.keys()]) {
      t.tools.delete(id);
      t.on({ $: "Entry", kind: "echo", text: "error: " + why, of: id });
    }
  }

  // the reply since the last tool call, logged as one entry
  export function flush(t: Turn): void {
    Agy.flush_links(t);
    const raw = t.words;
    const text = raw.trim();
    t.words = "";
    t.line = "";
    t.fence = null;
    t.link = link_filter();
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
      Agy.filter_links(t, held);
    }
    Agy.flush_links(t);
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
            t.pending_used = { used, len: t.words.length + t.held.length + t.link.buf.length };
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
        if (t.words !== "" || t.held !== "" || t.link.buf !== "") {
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
        if (search === undefined || typeof status !== "string" || status === "" || status === "pending" || status === "in_progress") {
          return;
        }
        t.tools.delete(id);
        const said = list(content).map((c) => text_of(get(get(c, "content"), "text"))).join("\n").trim() || text_of(get(u, "rawOutput")).trim();
        const handed = Agy.unhanded(t, said);
        const ok = status === "completed";
        const fallback = search && ok ? "Done. Google gives no details of what it found." : ok || status === "failed" ? "(no output shown)" : "tool call " + status;
        const text = handed.text !== "" ? handed.text : fallback;
        t.on({ $: "Entry", kind: "echo", text: (ok ? "" : "error: ") + text, of: id, ...(ok && handed.imgs.length > 0 ? { imgs: handed.imgs } : {}), ...(ok && handed.media.length > 0 ? { media: handed.media } : {}) });
        if (t.tools.size === 0) {
          Agy.reset_step(t, true);
        }
        return;
      }
    }
  }

  // a tool's result as the tool gave it: without the note Ki put at its end
  // that its images/media were handed (Hand), returning any handed attachments
  // transiently for retry/fallback handoff
  export function unhanded(t: Turn, said: string): { text: string; imgs: Img[]; media: Media[] } {
    const entry = [...t.handed.entries()].find(([n]) => said === n || said.endsWith("\n" + n));
    if (entry === undefined) {
      return { text: said, imgs: [], media: [] };
    }
    const [note, handed] = entry;
    t.handed.delete(note);
    return { text: said.slice(0, -note.length).trimEnd(), ...handed };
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
