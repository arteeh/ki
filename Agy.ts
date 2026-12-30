import * as fs from "node:fs";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import type { Subprocess } from "bun";
import { AskAI, is_compactor, type Ask, type Block, type End, type Event, type Img, type Media, type Say, type Try } from "./AskAI.ts";
import { Agent, BUSY, TOO_LONG, type Emit } from "./Agent.ts";
import { Harness } from "./Harness.ts";
import { AGY_ITEM_MAX, Limit } from "./Limit.ts";
import { OpenAI } from "./OpenAI.ts";
import { Pick, type Modality } from "./Pick.ts";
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
// ACP server (agy acp), in a folder of its own that holds Ki's custom agent:
// Ki's system prompt, and of agy's tools only its web search; Ki's tools come
// in as Ki's MCP server. Active chat sessions stay warm across
// consecutive turns for prompt caching (#331)

type Session = {
  peer        : Peer;
  proc        : Subprocess;
  id          : string;
  dir         : string;
  size        : number;
  tier        : string;
  heard       : (m: Msg) => void;
  hand_key    : string;
  media_seq   : number;
  used        : number;
  turns       : number;
  key         : string;
  who         : string;
  chat        : string;
  at          : number;
  busy        : boolean;
  exited      : boolean;
  closing     : Promise<void> | null;
  removed     : boolean;
  invalidated : boolean;
  tools_sig   : string;
  idle        : Timer | undefined;
};

type ActiveCall = { chat: string; who: string; invalidated: boolean };

const IDLE_EVICT = 5 * 60e3;
const MAX_TURNS = 20;
const NORMAL_CAP = 200_000;

const POOL = new Map<string, Session>();
const LIVE_SESSIONS = new Set<Session>();
const LIVE_DIRS = new Set<string>();
const LIVE_IDS = new Set<string>();
const ACTIVE_CALLS = new Set<ActiveCall>();

function kill_tree(proc: Subprocess, sig: NodeJS.Signals = "SIGTERM"): void {
  if (process.platform !== "win32" && typeof proc.pid === "number" && proc.pid > 0) {
    try {
      process.kill(-proc.pid, sig);
      return;
    } catch {}
  }
  try {
    proc.kill(sig);
  } catch {}
}

function pool_who(chat: string | undefined, who: string | undefined): string {
  return JSON.stringify([chat ?? "", who ?? ""]);
}

function over_ceiling(s: Session, talk: boolean, turns = s.turns): boolean {
  if (talk) {
    return s.size > 0 && s.used >= Math.floor(s.size * 0.9);
  }
  const cap = Math.min(NORMAL_CAP, Math.floor((s.size || 1_000_000) * 0.5));
  return turns >= MAX_TURNS || s.used > cap;
}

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
type Hand = (tool: string, imgs: Img[], media: Media[], signal: AbortSignal) => Promise<{ note?: string; skip?: string } | { error: string } | null>;
export type Hook = { hand: Hand; start: () => void; end: (can_steer: boolean, signal: AbortSignal) => Promise<void> };
const HOOKS = new Map<string, { route: string; hook: Hook }>();
const PRELOADED = new Map<string, { route: string; sig?: string }>();

class Preload extends Error {}

// safety ceiling waiting for agy to accept a concurrent session/prompt steer
const STEER_ACK_WAIT = 10e3;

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
const STEER_ACK_MEDIA_WAIT = FIRST;

const SIGN_IN = "google-sub is not signed in, or its sign-in expired: run `ki serve google login` on the server";

const SIGNED = ".ki-signed-in";

// the agent's prompt when Ki only checks agy's sign-in
const KI = "You are Ki.";

const QUOTA = /quota|rate.?limit|resource.?exhausted|usage.?limit|too many requests/i;

const WS = "[ \\t\\u00A0]";
const SPAN_PART = "\\d+(?:\\.\\d+)?(?:" + WS + "*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|[dhms]))(?![a-z])";
const SPAN = SPAN_PART + "(?:(?:" + WS + "*," + WS + "*(?:and" + WS + "+)?|" + WS + "+and" + WS + "+|" + WS + "*)" + SPAN_PART + "){0,4}";
const ISO = "\\d{4}-\\d\\d-\\d\\dT[\\d:.]+(?:Z|[+-]\\d\\d:?\\d\\d)?";

// agy masks upstream errors behind end_turn/refusal and writes step_type 17
// to conversations/<sessionId>.db (#385); hold trailing banner lines until turn end
const QUOTA_PREFIX = new RegExp("^⚠[\\uFE0E\\uFE0F]?" + WS + "+");
const QUOTA_HOLD_MAX = 2048;
const SESSION_ID_RE = /^[\w-]+$/;
const STEP_ERROR = 17;
const QUOTA_FALLBACK = /\b(?:RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED|code\s+429|HTTP\s+429|too\s+many\s+requests|(?:(?:quota|usage|rate|daily|third[\s-]+party(?:\s+usage)?)\s+limit|quota)\s+(?:has\s+been\s+|is\s+|was\s+)?(?:reached|exceeded|exhausted)|(?:reached|exceeded|exhausted)\s+(?:your\s+)?(?:(?:quota|usage|rate|daily|third[\s-]+party(?:\s+usage)?)\s+limit|quota))\b/i;
const NETWORK_BANNER = /^There was a network issue connecting to the server\b/i;
const AGENT_ERR_BANNER = /^Agent execution terminated due to error\.?$/i;
const HOLD_BANNERS = [
  "there was a network issue connecting to the server",
  "agent execution terminated due to error",
  "eof",
];
const TRANSPORT_ERR = /stream idle timeout|network issue connecting to the server|unexpected eof|(?:stream|transport|read|write|http|rpc|conn)[^.\n]*\beof\b|:\s*eof\b|^eof$|connection reset|broken pipe|i\/o timeout|tls handshake timeout|context deadline exceeded|transport error|dial tcp|no such host/im;
const GO_DUR_PART = /(\d+(?:\.\d+)?)\s*(ns|us|µs|μs|ms|[dhms])(?![a-zµμ])/gi;
const RESETS_IN_GO = /\bResets?\s+in\s+((?:\d+(?:\.\d+)?[ \t]*(?:ns|us|µs|μs|ms|[dhms])(?![a-zµμ]))(?:[ \t]*\d+(?:\.\d+)?[ \t]*(?:ns|us|µs|μs|ms|[dhms])(?![a-zµμ]))*)(?![ \t]*(?:\d|and\b)|[a-zµμ])/i;
const ISO_EXACT = new RegExp("^" + ISO + "$");
const QUOTA_RESET_TS = /quotaResetTimeStamp["']?\s*[:=]\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s,"'}\]);\r\n]+))/gi;
const QUOTA_RESET_DELAY = /quotaResetDelay["']?\s*[:=]\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s,"'}\]);\r\n]+))/gi;
const RETRY_DELAY = /retryDelay["']?\s*[:=]\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s,"'}\]);\r\n]+))/gi;
const QUOTA_RESET_SPAN = new RegExp(
  "\\b(?:reset(?:s|ting)?|try" + WS + "+again|retr(?:y|ying))(?::?" + WS + "+(?:in|after))?[: \\t\\u00A0]+(" + SPAN + ")",
  "i",
);
const QUOTA_RESET_ISO = new RegExp(
  "\\b(?:reset(?:s|ting)?|try" + WS + "+again|retr(?:y|ying))(?::?" + WS + "+(?:at|after|until))?[: \\t\\u00A0]+(" + ISO + ")",
  "i",
);
const QUOTA_ISO = new RegExp(ISO);

type QuotaMeta = { why: string; sources: string[] };
type DbMark = { idx: number; dev: number | null; ino: number | null } | null;
type DbStep = { step_type: number; payload: Uint8Array | string };
type CallEnd = Partial<End> & { limit?: { until: number | null; why: string }; preload?: boolean; stale?: boolean };

// agy's words for a sign-in it doesn't have, or has no longer
const SIGNED_OUT = /authentication required|unauthenticated|not (signed|logged) in|please (sign|log) in|(sign|log).?in (has )?expired|invalid_grant/i;

// what a call that went quiet or was stopped ends as
class Halted extends Error {}

const CLEANED = { done: false };

const OLD = 86400e3;

type Fence = { ch: string; len: number; quote: number };

type DestPhase = "none" | "lead" | "angle" | "url" | "gap" | "title" | "after_title";

type DestState = {
  dest       : DestPhase;
  dest_parens: number;
  dest_quote : "" | '"' | "'" | ")";
  dest_bs    : boolean;
};

type CandPhase = "none" | "label" | "after_close" | "scheme" | "url";

type TickLine = "same" | "check" | "body";

type LinkFilter = DestState & {
  buf           : string;
  phase         : CandPhase;
  depth         : number;
  label_ticks   : number;
  label_tick_run: number;
  label_esc     : boolean;
  close         : number;
  scheme_pos    : number;
  url_parens    : number;
  url_esc       : boolean;
  ticks         : number;
  tick_run      : number;
  tick_quote    : number;
  tick_line     : TickLine;
  bs_odd        : boolean;
  after_bang    : boolean;
};

const LINK_MAX = 4096;
const FILE_SCHEME = "file://";
const FILE_LINK_MARKER = /\]\(file:\/\//i;

function link_filter(): LinkFilter {
  return {
    buf: "",
    phase: "none",
    depth: 0,
    label_ticks: 0,
    label_tick_run: 0,
    label_esc: false,
    close: -1,
    scheme_pos: 0,
    url_parens: 0,
    url_esc: false,
    ticks: 0,
    tick_run: 0,
    tick_quote: 0,
    tick_line: "same",
    bs_odd: false,
    after_bang: false,
    dest: "none",
    dest_parens: 0,
    dest_quote: "",
    dest_bs: false,
  };
}

function reset_candidate(f: LinkFilter): void {
  f.buf = "";
  f.phase = "none";
  f.depth = 0;
  f.label_ticks = 0;
  f.label_tick_run = 0;
  f.label_esc = false;
  f.close = -1;
  f.scheme_pos = 0;
  f.url_parens = 0;
  f.url_esc = false;
}

function reset_dest(d: DestState): void {
  d.dest = "none";
  d.dest_parens = 0;
  d.dest_quote = "";
  d.dest_bs = false;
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
  raw_len       : number;
  raw_trim      : number;
  held          : string;
  quota         : QuotaMeta | null;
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
  handed        : Map<string, { imgs: Img[]; media: Media[] }>;
};

function strip_quotes(line: string): { quote: number; rest: string } {
  let quote = 0;
  let pos = 0;
  for (;;) {
    let p = pos;
    let spaces = 0;
    while (p < line.length && (line[p] === " " || line[p] === "\t") && spaces < 3) {
      p++;
      spaces++;
    }
    if (p >= line.length || line[p] !== ">") {
      break;
    }
    p++;
    if (p < line.length && (line[p] === " " || line[p] === "\t")) {
      p++;
    }
    quote++;
    pos = p;
  }
  const end = line.endsWith("\r") ? line.length - 1 : line.length;
  return { quote, rest: line.slice(pos, end) };
}

function quote_prefix_ok(line: string, needed: number): boolean {
  let pos = 0;
  for (let q = 0; q < needed; q++) {
    let spaces = 0;
    while (pos < line.length && (line[pos] === " " || line[pos] === "\t") && spaces < 3) {
      pos++;
      spaces++;
    }
    if (pos === line.length) {
      return true;
    }
    if (line[pos] !== ">") {
      return false;
    }
    pos++;
    if (pos < line.length && (line[pos] === " " || line[pos] === "\t")) {
      pos++;
    }
  }
  return true;
}

function fence_open(line: string): Fence | null {
  const { quote, rest } = strip_quotes(line);
  const m = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(rest);
  if (m === null || (m[1][0] === "`" && m[2].includes("`"))) {
    return null;
  }
  return { ch: m[1][0], len: m[1].length, quote };
}

function fence_close(line: string, fence: Fence): boolean {
  const { quote, rest } = strip_quotes(line);
  if (quote < fence.quote) {
    return true;
  }
  if (quote > fence.quote) {
    return false;
  }
  const m = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(rest);
  return m !== null && m[1][0] === fence.ch && m[1].length >= fence.len;
}

function is_rule(rest: string): boolean {
  return /^[ \t]{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(rest);
}

function atx_head(rest: string): boolean {
  return /^[ \t]{0,3}#{1,6}(?:[ \t].*)?$/.test(rest);
}

function block_boundary_prefix(line: string, tick_quote: number): boolean {
  let rest = line;
  let q = 0;
  for (; q < tick_quote; q++) {
    const m = /^[ \t]{0,3}>[ \t]?/.exec(rest);
    if (m === null) {
      break;
    }
    rest = rest.slice(m[0].length);
  }
  if (q === tick_quote && /^[ \t]{0,3}>/.test(rest)) {
    return true;
  }
  return /^[ \t]{0,3}#{1,6}[ \t]/.test(rest) || /^[ \t]{0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+\S/.test(rest);
}

function can_be_block_prefix(line: string, tick_quote: number): boolean {
  let rest = line;
  for (let q = 0; q < tick_quote; q++) {
    const m = /^[ \t]{0,3}>[ \t]?/.exec(rest);
    if (m === null) {
      return /^[ \t]{0,3}$/.test(rest) || /^[ \t]{0,3}(?:#{1,6}|[-*+]|\d{1,9}[.)]?)[ \t]*$/.test(rest);
    }
    rest = rest.slice(m[0].length);
  }
  return /^[ \t]{0,3}$/.test(rest) || /^[ \t]{0,3}(?:#{1,6}|[-*+]|\d{1,9}[.)]?)[ \t]*$/.test(rest);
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
  const range = end === undefined ? start + "(?:[-\u2013\u2014]L?\\d+)?" : start + "(?:[-\u2013\u2014]L?" + end + ")?";
  return new RegExp("(?::|#L)" + range + "$", "i").test(core)
    || new RegExp("\\blines?[ \t]+" + (end === undefined ? start : start + "[ \t]*[-\u2013\u2014][ \t]*L?" + end) + "\\b", "i").test(core);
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

function finish_ticks(f: LinkFilter, cur_line: string): void {
  if (f.tick_run === 0) {
    return;
  }
  const run = f.tick_run;
  f.tick_run = 0;
  if (f.ticks === 0) {
    f.ticks = run;
    f.tick_quote = strip_quotes(cur_line).quote;
    f.tick_line = "same";
  } else if (f.ticks === run) {
    f.ticks = 0;
    f.tick_line = "same";
  }
}

function step_dest(d: DestState, c: string): "consume" | "reprocess" {
  if (c === "\n" || c === "\r") {
    reset_dest(d);
    return "reprocess";
  }
  switch (d.dest) {
    case "lead": {
      if (c === " " || c === "\t") {
        return "consume";
      }
      if (c === ")") {
        reset_dest(d);
        return "consume";
      }
      if (c === "<") {
        d.dest = "angle";
        d.dest_bs = false;
        return "consume";
      }
      if (/[\s\x00-\x1f]/.test(c)) {
        reset_dest(d);
        return "reprocess";
      }
      d.dest = "url";
      d.dest_parens = 0;
      d.dest_bs = false;
      return step_dest(d, c);
    }
    case "angle": {
      if (d.dest_bs) {
        d.dest_bs = false;
        return "consume";
      }
      if (c === "\\") {
        d.dest_bs = true;
        return "consume";
      }
      if (c === ">") {
        d.dest = "gap";
        return "consume";
      }
      if (c === "<") {
        reset_dest(d);
        return "reprocess";
      }
      return "consume";
    }
    case "url": {
      if (d.dest_bs) {
        d.dest_bs = false;
        if (/[\s\x00-\x1f]/.test(c)) {
          reset_dest(d);
          return "reprocess";
        }
        return "consume";
      }
      if (c === "\\") {
        d.dest_bs = true;
        return "consume";
      }
      if (c === "(") {
        d.dest_parens++;
        return "consume";
      }
      if (c === ")") {
        if (d.dest_parens === 0) {
          reset_dest(d);
          return "consume";
        }
        d.dest_parens--;
        return "consume";
      }
      if (c === " " || c === "\t") {
        if (d.dest_parens > 0) {
          reset_dest(d);
          return "reprocess";
        }
        d.dest = "gap";
        return "consume";
      }
      if (/[\s\x00-\x1f]/.test(c)) {
        reset_dest(d);
        return "reprocess";
      }
      return "consume";
    }
    case "gap": {
      if (c === " " || c === "\t") {
        return "consume";
      }
      if (c === ")") {
        reset_dest(d);
        return "consume";
      }
      if (c === '"' || c === "'" || c === "(") {
        d.dest = "title";
        d.dest_quote = c === "(" ? ")" : c;
        d.dest_bs = false;
        return "consume";
      }
      reset_dest(d);
      return "reprocess";
    }
    case "title": {
      if (d.dest_bs) {
        d.dest_bs = false;
        return "consume";
      }
      if (c === "\\") {
        d.dest_bs = true;
        return "consume";
      }
      if (c === d.dest_quote) {
        d.dest = "after_title";
        d.dest_quote = "";
        return "consume";
      }
      if (d.dest_quote === ")" && c === "(") {
        reset_dest(d);
        return "reprocess";
      }
      return "consume";
    }
    case "after_title": {
      if (c === " " || c === "\t") {
        return "consume";
      }
      if (c === ")") {
        reset_dest(d);
        return "consume";
      }
      reset_dest(d);
      return "reprocess";
    }
    default:
      return "reprocess";
  }
}

type CandStep = "partial" | "match" | "fail_nl" | "fail_cap" | "fail_dest" | "fail" | "fail_keep";

function step_candidate(f: LinkFilter, c: string): CandStep {
  if (f.phase === "after_close") {
    if (c === "\n" || c === "\r") {
      f.buf += c;
      return "fail_nl";
    }
    if (c !== "(") {
      return "fail_keep";
    }
    f.buf += c;
    f.phase = "scheme";
    f.scheme_pos = 0;
    return f.buf.length >= LINK_MAX ? "fail_cap" : "partial";
  }
  f.buf += c;
  if (c === "\n" || c === "\r") {
    return "fail_nl";
  }
  if (f.phase === "label") {
    if (f.label_tick_run > 0) {
      if (c === "`") {
        f.label_tick_run++;
        return f.buf.length >= LINK_MAX ? "fail_cap" : "partial";
      }
      f.label_ticks = f.label_ticks === 0 ? f.label_tick_run : f.label_ticks === f.label_tick_run ? 0 : f.label_ticks;
      f.label_tick_run = 0;
    }
    if (f.label_ticks > 0) {
      if (c === "`") {
        f.label_tick_run = 1;
      }
    } else if (f.label_esc) {
      f.label_esc = false;
    } else if (c === "\\") {
      f.label_esc = true;
    } else if (c === "`") {
      f.label_tick_run = 1;
    } else if (c === "[") {
      f.depth++;
    } else if (c === "]") {
      f.depth--;
      if (f.depth === 0) {
        f.close = f.buf.length - 1;
        if (f.close === 1) {
          return "fail";
        }
        f.phase = "after_close";
      }
    }
  } else if (f.phase === "scheme") {
    if (c.toLowerCase() !== FILE_SCHEME[f.scheme_pos]) {
      return "fail_dest";
    }
    f.scheme_pos++;
    if (f.scheme_pos === FILE_SCHEME.length) {
      f.phase = "url";
      f.url_parens = 1;
      f.url_esc = false;
    }
  } else if (f.phase === "url") {
    if (c === " " || c === "\t") {
      return "fail_dest";
    }
    if (/[\s\x00-\x1f]/.test(c)) {
      return "fail";
    }
    if (f.url_esc) {
      f.url_esc = false;
    } else if (c === "\\") {
      f.url_esc = true;
    } else if (c === "(") {
      f.url_parens++;
    } else if (c === ")") {
      f.url_parens--;
      if (f.url_parens === 0) {
        return (f.buf.length - 1) - (f.close + 2) > FILE_SCHEME.length ? "match" : "fail";
      }
    }
  }
  return f.buf.length >= LINK_MAX ? "fail_cap" : "partial";
}

type ResolvedLine = DestState & {
  links     : Array<{ start: number; end: number; text: string }>;
  ticks     : number;
  tick_run  : number;
  bs_odd    : boolean;
  after_bang: boolean;
};

function resolve_line(body: string): ResolvedLine {
  const match_paren = new Int32Array(body.length).fill(-1);
  const pstack: number[] = [];
  for (let k = 0; k < body.length; k++) {
    const ch = body[k];
    if (/[\s\x00-\x1f]/.test(ch)) {
      pstack.length = 0;
    } else if (ch === "\\") {
      if (k + 1 < body.length && /[\s\x00-\x1f]/.test(body[k + 1])) {
        pstack.length = 0;
      }
      k++;
    } else if (ch === "(") {
      pstack.push(k);
    } else if (ch === ")") {
      const open_p = pstack.pop();
      if (open_p !== undefined) {
        match_paren[open_p] = k;
      }
    }
  }
  const d: DestState = { dest: "none", dest_parens: 0, dest_quote: "", dest_bs: false };
  const opens: Array<{ at: number; bang: boolean }> = [];
  const links: Array<{ start: number; end: number; text: string }> = [];
  let ticks = 0;
  let tick_run = 0;
  let bs_odd = false;
  let after_bang = false;
  for (let k = 0; k < body.length; ) {
    const ch = body[k];
    if (d.dest !== "none") {
      if (step_dest(d, ch) === "consume") {
        k++;
      }
      continue;
    }
    if (tick_run > 0) {
      if (ch === "`") {
        tick_run++;
        bs_odd = false;
        after_bang = false;
        k++;
        continue;
      }
      ticks = ticks === 0 ? tick_run : ticks === tick_run ? 0 : ticks;
      tick_run = 0;
    }
    if (ticks > 0) {
      if (ch === "`") {
        tick_run = 1;
      }
      bs_odd = false;
      after_bang = false;
      k++;
      continue;
    }
    if (ch === "`") {
      if (bs_odd) {
        bs_odd = false;
        after_bang = false;
      } else {
        tick_run = 1;
        after_bang = false;
      }
      k++;
    } else if (ch === "\\") {
      bs_odd = !bs_odd;
      after_bang = false;
      k++;
    } else if (ch === "!") {
      after_bang = !bs_odd;
      bs_odd = false;
      k++;
    } else if (ch === "[") {
      if (!bs_odd) {
        opens.push({ at: k, bang: after_bang });
      }
      bs_odd = false;
      after_bang = false;
      k++;
    } else if (ch === "]") {
      if (!bs_odd && opens.length > 0) {
        const open = opens.pop();
        bs_odd = false;
        after_bang = false;
        if (open !== undefined && k + 1 < body.length && body[k + 1] === "(") {
          const open_p = k + 1;
          const label = body.slice(open.at + 1, k);
          if (!open.bang && label !== "" && body.slice(open_p + 1, open_p + 1 + FILE_SCHEME.length).toLowerCase() === FILE_SCHEME) {
            const close_p = match_paren[open_p];
            if (close_p > open_p + 1 + FILE_SCHEME.length && (links.length === 0 || links[links.length - 1].end <= open.at)) {
              const url = body.slice(open_p + 1, close_p);
              links.push({ start: open.at, end: close_p + 1, text: rewrite_file_link(label, url) });
              k = close_p + 1;
              continue;
            }
          }
          d.dest = "lead";
          d.dest_parens = 0;
          d.dest_quote = "";
          d.dest_bs = false;
          k = open_p + 1;
          continue;
        }
      }
      bs_odd = false;
      after_bang = false;
      k++;
    } else {
      bs_odd = false;
      after_bang = false;
      k++;
    }
  }
  return { ...d, links, ticks, tick_run, bs_odd, after_bang };
}

function emit_newline(t: Turn, out: string): void {
  const f = t.link;
  finish_ticks(f, t.line + out);
  if (f.ticks > 0) {
    const { rest } = strip_quotes(t.line + out);
    if (atx_head(rest) || (f.tick_line !== "same" && (rest.trim() === "" || is_rule(rest) || /^[ \t]{0,3}=+[ \t]*$/.test(rest)))) {
      f.ticks = 0;
      f.tick_line = "same";
    } else {
      f.tick_line = "check";
    }
  }
  f.bs_odd = false;
  f.after_bang = false;
  reset_dest(f);
  Agy.emit_text(t, out + "\n");
}

function resolve_failed(t: Turn, s: string, pre?: ResolvedLine): void {
  const f = t.link;
  const has_nl = s.endsWith("\n");
  const body = has_nl ? s.slice(0, -1) : s;
  let out = "";
  if (pre !== undefined || body.includes("](")) {
    const r = pre ?? resolve_line(body);
    const quote = strip_quotes(t.line + out).quote;
    let pos = 0;
    for (const l of r.links) {
      out += body.slice(pos, l.start) + l.text;
      pos = l.end;
    }
    out += body.slice(pos);
    f.ticks = r.ticks;
    f.tick_run = r.tick_run;
    f.tick_quote = r.ticks > 0 ? quote : 0;
    f.tick_line = "same";
    f.bs_odd = r.bs_odd;
    f.after_bang = r.after_bang;
    f.dest = r.dest;
    f.dest_parens = r.dest_parens;
    f.dest_quote = r.dest_quote;
    f.dest_bs = r.dest_bs;
  } else {
    for (let i = 0; i < body.length; ) {
      const c = body[i];
      if (f.tick_run > 0) {
        if (c === "`") {
          f.tick_run++;
          f.bs_odd = false;
          f.after_bang = false;
          out += "`";
          i++;
          continue;
        }
        finish_ticks(f, t.line + out);
      }
      if (f.ticks > 0) {
        if (c === "`") {
          f.tick_run = 1;
          f.bs_odd = false;
          f.after_bang = false;
          out += "`";
          i++;
        } else {
          let j = i + 1;
          while (j < body.length && body[j] !== "`") {
            j++;
          }
          f.bs_odd = false;
          f.after_bang = false;
          out += body.slice(i, j);
          i = j;
        }
        continue;
      }
      if (c === "`") {
        if (f.bs_odd) {
          f.bs_odd = false;
          f.after_bang = false;
        } else {
          f.tick_run = 1;
          f.after_bang = false;
        }
        out += "`";
        i++;
      } else if (c === "\\") {
        f.bs_odd = !f.bs_odd;
        f.after_bang = false;
        out += "\\";
        i++;
      } else if (c === "!") {
        f.after_bang = !f.bs_odd;
        f.bs_odd = false;
        out += "!";
        i++;
      } else {
        let j = i + 1;
        while (j < body.length) {
          const ch = body[j];
          if (ch === "`" || ch === "\\" || ch === "!") {
            break;
          }
          j++;
        }
        out += body.slice(i, j);
        f.bs_odd = false;
        f.after_bang = false;
        i = j;
      }
    }
  }
  if (has_nl) {
    emit_newline(t, out);
  } else if (out !== "") {
    Agy.emit_text(t, out);
  }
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
      fs.writeFileSync(file, crypto.randomUUID() + "\n");
    } else {
      fs.rmSync(file, { force: true });
    }
    Agy.drop_all();
  }

  export function auth_sig(): string {
    const file = path.join(Agy.home(), SIGNED);
    try {
      const st = fs.statSync(file);
      return fs.readFileSync(file, "utf8").trim() + ":" + st.mtimeMs;
    } catch {
      return "";
    }
  }

  // agy's state is all in its home; on Windows its profile and app data
  // are too, never the user's own Antigravity's
  export function env(): Record<string, string | undefined> {
    const home = Agy.home();
    const base = { ...process.env, HOME: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", AGY_CLI_AUTO_COMPACT_OVERRIDE: "100%" };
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
      if (!LIVE_DIRS.has(dir) && !(pid > 0 && pid !== process.pid && Machine.alive(pid))) {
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
    const mods = Pick.modalities({ provider: "google-sub", model, effort: "" }, config.OFFER.catalog);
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
        const got = await read_media_file(m, { max_bytes: AGY_ITEM_MAX, provider: "google-sub", signal });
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
    const name = process.pid + "-" + crypto.randomUUID();
    const dir = path.join(Agy.home(), "calls", name);
    LIVE_DIRS.add(name);
    Agy.clean();
    try {
      fs.mkdirSync(path.join(dir, ".agents", "agents"), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, ".agents", "agents", AGENT + ".md"), Agy.agent(system, search));
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      LIVE_DIRS.delete(name);
      throw err;
    }
    let proc: Subprocess;
    try {
      proc = Bun.spawn([bin, "acp", "--process-per-session", "--dangerously-skip-permissions", "--disable-telemetry", "--agent", AGENT], { cwd: dir, env: Agy.env(), stdin: "pipe", stdout: "pipe", stderr: "ignore", detached: process.platform !== "win32", windowsHide: true });
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      LIVE_DIRS.delete(name);
      throw err;
    }
    const s: Session = {
      peer: json_rpc(proc, (m) => {
        const u = get(m.params, "update");
        if (get(u, "sessionUpdate") === "usage_update") {
          s.size = Number(get(u, "size")) || s.size;
          const used = get(u, "used");
          if (typeof used === "number" && Number.isFinite(used) && used > 0) {
            s.used = used;
          }
        }
        s.heard(m);
      }, (m) => Agy.answer(m), { jsonrpc: "2.0" }),
      proc, id: "", dir, size: 0, tier: "", heard,
      hand_key: "", media_seq: 0, used: 0, turns: 0, key: "", who: "", chat: "", at: 0,
      busy: false, exited: false, closing: null, removed: false, invalidated: false, tools_sig: "", idle: undefined,
    };
    LIVE_SESSIONS.add(s);
    void proc.exited.then(() => {
      s.exited = true;
      if (s.who !== "" && POOL.get(s.who) === s && !s.busy) {
        clearTimeout(s.idle);
        s.idle = undefined;
        POOL.delete(s.who);
        void Agy.close(s);
      }
    });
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
    return server + "?" + new URLSearchParams({ prefix: "mcp_" + MCP + "_", drop: SUMMARY, hand, provider: "google-sub", model }).toString();
  }

  export function hook(key: string, route: string): Hook | undefined {
    const h = HOOKS.get(key);
    return h?.route === route ? h.hook : undefined;
  }

  export function listed(key: string, route: string, sig: string): void {
    const p = PRELOADED.get(key);
    if (p !== undefined && p.route === route) {
      p.sig = sig;
    }
  }

  export async function warm(server: string, signal: AbortSignal, halted: Promise<never>): Promise<string | null> {
    const stop = new AbortController();
    const on_abort = () => stop.abort();
    signal.addEventListener("abort", on_abort, { once: true });
    if (signal.aborted) {
      stop.abort();
    }
    try {
      const req = fetch(server + "?warm=1&prefix=mcp_" + MCP + "_", {
        method  : "POST",
        headers : { "content-type": "application/json" },
        body    : JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        signal  : stop.signal,
      }).then(async (r) => {
        if (!r.ok) {
          return null;
        }
        const body: unknown = await r.json().catch(() => null);
        if (get(body, "error") !== undefined) {
          return null;
        }
        const tools = get(get(body, "result"), "tools");
        return Array.isArray(tools) ? String(Bun.hash(JSON.stringify(tools))) : null;
      }).catch(() => null);
      return await Promise.race([req, halted]);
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
      const sid = str(get(made, "sessionId")) ?? "";
      Object.assign(s, { id: sid, tier: text_of(get(get(get(get(made, "_meta"), "antigravity"), "tier"), "name")), hand_key: verify ?? "" });
      if (sid !== "") {
        LIVE_IDS.add(sid);
      }
      const preloaded = verify === undefined ? undefined : PRELOADED.get(verify);
      if (server !== "" && verify !== undefined && preloaded?.sig === undefined) {
        throw new Preload("Antigravity CLI did not attach Ki's MCP server during session/new");
      }
      s.tools_sig = preloaded?.sig ?? "";
      return s;
    } catch (err) {
      await Agy.close(s);
      throw err instanceof Refused && SIGNED_OUT.test(err.message) ? new Refused(SIGN_IN) : err;
    }
  }

  export function remove_files(s: Session): void {
    if (s.removed) {
      LIVE_SESSIONS.delete(s);
      return;
    }
    s.removed = true;
    try {
      if (s.id !== "") {
        LIVE_IDS.delete(s.id);
      }
      const safe_home = Agy.verified_home();
      if (safe_home !== null) {
        const state = Agy.verified_dir(safe_home, [".gemini", "antigravity-cli"]);
        const kept = [...LIVE_IDS];
        if (state !== null) {
          for (const sub of ["conversations", "brain", "annotations", "implicit", "log", "crashes"]) {
            const at = Agy.verified_dir(state, [sub]);
            if (at === null) {
              continue;
            }
            let entries: string[] = [];
            try {
              entries = fs.readdirSync(at);
            } catch {
              continue;
            }
            for (const f of entries) {
              if (kept.some((id) => f.startsWith(id))) {
                continue;
              }
              const target = path.join(at, f);
              let st: fs.Stats | undefined;
              try {
                st = fs.lstatSync(target, { throwIfNoEntry: false });
              } catch {
                continue;
              }
              if (st === undefined || st.isSymbolicLink()) {
                continue;
              }
              const old = st.mtimeMs < Date.now() - OLD;
              if ((s.id !== "" && f.startsWith(s.id)) || old) {
                Agy.rm_no_follow(target);
              }
            }
          }
        }
        const calls_dir = Agy.verified_dir(safe_home, ["calls"]);
        if (calls_dir !== null) {
          const base = path.basename(s.dir);
          if (base !== "" && base !== "." && base !== ".." && path.join(calls_dir, base) === path.resolve(calls_dir, path.relative(path.join(Agy.home(), "calls"), s.dir))) {
            Agy.rm_no_follow(path.join(calls_dir, base));
          }
        }
      }
    } finally {
      if (s.id !== "") {
        LIVE_IDS.delete(s.id);
      }
      LIVE_DIRS.delete(path.basename(s.dir));
      LIVE_SESSIONS.delete(s);
    }
  }

  // the session closed, agy ended (killed, if it won't end), and what it
  // kept of the session deleted, with the logs and other leavings of its
  // runs a day old
  export function close(s: Session): Promise<void> {
    if (s.closing !== null) {
      return s.closing;
    }
    s.closing = (async () => {
      clearTimeout(s.idle);
      s.idle = undefined;
      if (s.who !== "" && POOL.get(s.who) === s) {
        POOL.delete(s.who);
      }
      try {
        if (s.id !== "" && !s.exited) {
          await Promise.race([s.peer.call("session/close", { sessionId: s.id }).catch(() => {}), Bun.sleep(5e3)]);
        }
        if (!s.exited) {
          kill_tree(s.proc, "SIGTERM");
          if (!await Promise.race([s.proc.exited.then(() => true), Bun.sleep(5e3).then(() => false)])) {
            kill_tree(s.proc, "SIGKILL");
            await Promise.race([s.proc.exited, Bun.sleep(5e3)]);
          }
        }
        await Promise.race([s.peer.exited, Bun.sleep(5e3)]);
      } catch (err) {
        console.error("google-sub: close failed: " + err_why(err));
      } finally {
        Agy.remove_files(s);
      }
    })();
    return s.closing;
  }

  export function drop(chat: string | undefined, who: string | undefined): void {
    if (who === undefined || who === "") {
      return;
    }
    const id = pool_who(chat, who);
    const cached = POOL.get(id);
    if (cached !== undefined && !cached.busy) {
      POOL.delete(id);
      clearTimeout(cached.idle);
      cached.idle = undefined;
      void Agy.close(cached);
    }
    for (const s of LIVE_SESSIONS) {
      if (s.who === id && s.busy) {
        s.invalidated = true;
      }
    }
    for (const c of ACTIVE_CALLS) {
      if (c.who === id) {
        c.invalidated = true;
      }
    }
  }

  export function drop_chat(chat: string): void {
    for (const [id, s] of [...POOL]) {
      if (s.chat === chat && !s.busy) {
        POOL.delete(id);
        clearTimeout(s.idle);
        s.idle = undefined;
        void Agy.close(s);
      }
    }
    for (const s of LIVE_SESSIONS) {
      if (s.chat === chat && s.busy) {
        s.invalidated = true;
      }
    }
    for (const c of ACTIVE_CALLS) {
      if (c.chat === chat) {
        c.invalidated = true;
      }
    }
  }

  export function drop_all(): void {
    for (const [id, s] of [...POOL]) {
      if (!s.busy) {
        POOL.delete(id);
        clearTimeout(s.idle);
        s.idle = undefined;
        void Agy.close(s);
      }
    }
    for (const s of LIVE_SESSIONS) {
      if (s.busy) {
        s.invalidated = true;
      }
    }
    for (const c of ACTIVE_CALLS) {
      c.invalidated = true;
    }
  }

  export function close_all(): void {
    for (const s of [...LIVE_SESSIONS]) {
      if (s.removed) {
        LIVE_SESSIONS.delete(s);
        continue;
      }
      s.closing = Promise.resolve();
      clearTimeout(s.idle);
      s.idle = undefined;
      if (s.who !== "" && POOL.get(s.who) === s) {
        POOL.delete(s.who);
      }
      try {
        if (!s.exited) {
          kill_tree(s.proc, "SIGTERM");
        }
      } catch {}
      try {
        Agy.remove_files(s);
      } catch (err) {
        console.error("google-sub: shutdown cleanup failed: " + err_why(err));
        LIVE_SESSIONS.delete(s);
      }
    }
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
      if (!end.ok) {
        end.cut = undefined;
      }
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
      if (signal.aborted) {
        return;
      }
      live_push(seen, kind, text, fresh, at);
      on({ $: "Delta", kind, text, fresh, at });
    };
    const push_seen: Emit = (kind, text, fresh, at) => {
      live_push(seen, kind, text, fresh, at);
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
    const keep = (b: Block) => b.text !== "" || (b.imgs?.length ?? 0) > 0 || (b.media?.length ?? 0) > 0;
    const base = ask.blocks.filter(keep);
    const ask_handoff = (ask.handoff ?? []).filter(keep);
    const init_steers: Block[] = [];
    let ended_ok = false;
    let fail_why = "";
    let preload_retried = false;
    let stale_retried = false;
    try {
      for (;;) {
        if (signal.aborted) {
          return {};
        }
        const pre = await AskAI.steered(ask);
        if (pre !== null) {
          if (done.length === 0) {
            const b: Block = { text: pre.text, mark: false, imgs: pre.imgs, ...(pre.media === undefined ? {} : { media: pre.media }) };
            if (keep(b)) {
              init_steers.push(b);
            }
          } else {
            steered(pre);
          }
        }
        const done_handoff = done.length > 0 ? AskAI.handoff(done, started).filter(keep) : [];
        const got = await Agy.call(ask, base, ask_handoff, init_steers, done_handoff, emit, push_seen, log, signal, acted, () => (seen = []), steered);
        if (got.stale === true && !stale_retried && !acted.v && !signal.aborted) {
          stale_retried = true;
          continue;
        }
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
  export async function call(ask: Ask, blocks: Block[], ask_handoff: Block[], init_steers: Block[], done_handoff: Block[], emit: Emit, push_seen: Emit, on: (ev: Event) => void, signal: AbortSignal, acted: { v: boolean }, fresh: () => void, steered: (say: Say) => void): Promise<CallEnd> {
    const start_at = ask.context?.at() ?? 0;
    const t: Turn = { ask, emit, on, acted, fresh, tools: new Map(), words: "", line: "", fence: null, link: link_filter(), raw_len: 0, raw_trim: 0, held: "", quota: null, quota_say: "", replies: [], mind: "", thought: false, spoke: false, prompting: false, step_at: start_at, step_updates: 0, step_streamed: false, pending_used: null, last_used: null, last_at: start_at, missed_step: false, handed: new Map() };
    let timer: Timer | undefined;
    let why: "quiet" | "stop" | "steer" | "steer_abort" | "cut" | null = null;
    let closed = false;
    let after_tool = false;
    let mcp_in_flight = 0;
    let mcp_returning = 0;
    const pending_steers: Array<{ say: Say; commit: () => Promise<void>; release: () => void }> = [];
    let committing: Promise<void> | null = null;
    const wait_commit = async () => {
      while (committing !== null) {
        const cur = committing;
        await cur.catch(() => {});
        if (committing === cur) {
          committing = null;
        }
      }
    };
    let halt = (_: "quiet" | "stop" | "steer" | "steer_abort" | "cut") => {};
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
    const keep = (b: Block) => b.text !== "" || (b.imgs?.length ?? 0) > 0 || (b.media?.length ?? 0) > 0;
    const poolable = ask.who !== undefined && ask.who !== "" && !is_compactor(ask.who) && ask.server !== "" && ask.warm !== undefined;
    const pool_id = poolable ? pool_who(ask.chat, ask.who) : null;
    const token: ActiveCall = { chat: ask.chat ?? "", who: pool_id ?? "", invalidated: false };
    ACTIVE_CALLS.add(token);
    let key = "";
    let s: Session | null = null;
    let reused = false;
    let parked = false;
    let media_seq = 0;
    const next_id = () => {
      media_seq += 1;
      if (s !== null) {
        s.media_seq = media_seq;
      }
      return "m" + media_seq;
    };
    try {
      const auth = Agy.auth_sig();
      const tools_sig = ask.server !== "" ? await Agy.warm(ask.server, signal, halted) : null;
      const make_key = (sig: string) => poolable && pool_id !== null && ask.warm !== undefined && auth !== ""
        ? JSON.stringify([pool_id, ask.model, ask.effort, ask.searches, ask.server, ask.talk === true, OpenAI.system(ask), ask.warm.env, sig, auth])
        : null;
      const session_key = tools_sig !== null ? make_key(tools_sig) : null;
      if (pool_id !== null) {
        const cached = POOL.get(pool_id);
        if (cached !== undefined && !cached.busy) {
          const can_reuse = !cached.exited
            && !cached.invalidated
            && !token.invalidated
            && cached.proc.exitCode === null
            && cached.proc.signalCode === null
            && ask_handoff.length === 0
            && done_handoff.length === 0
            && ask.warm?.clean === true
            && session_key !== null
            && cached.key === session_key
            && ask.warm.from === cached.at
            && !over_ceiling(cached, ask.talk === true);
          POOL.delete(pool_id);
          clearTimeout(cached.idle);
          cached.idle = undefined;
          if (can_reuse) {
            cached.busy = true;
            s = cached;
            reused = true;
            media_seq = cached.media_seq;
            key = cached.hand_key;
          } else {
            void Agy.close(cached);
          }
        }
      }
      const work_blocks = blocks.filter((b) => b.dynamic === true && b.text !== "");
      const static_blocks = blocks.filter((b) => b.dynamic !== true);
      const commit_steers_now = async () => {
        const batch = pending_steers.splice(0);
        for (const item of batch) {
          if (signal.aborted || why !== null) {
            item.release();
            continue;
          }
          try {
            await item.commit();
            steered(item.say);
          } catch (err) {
            console.error("google-sub: " + err_why(err));
            item.release();
          }
        }
        t.step_at = ask.context?.at() ?? t.step_at;
      };
      const trigger_cut = () => {
        if (s !== null) {
          s.invalidated = true;
        }
        token.invalidated = true;
        closed = true;
        t.prompting = false;
        if (s !== null) {
          s.peer.notify("session/cancel", { sessionId: s.id });
          void Agy.close(s);
        }
        halt("cut");
      };
      const handle_update = (m: Msg) => {
        if (closed || why !== null || signal.aborted) {
          return;
        }
        const u = get(m.params, "update");
        const kind = get(u, "sessionUpdate");
        const boundary = kind === "usage_update" || kind === "agent_thought_chunk" || kind === "agent_message_chunk";
        if (kind === "tool_call") {
          after_tool = false;
        }
        if (boundary && after_tool && t.tools.size === 0 && mcp_in_flight === 0) {
          if (kind === "usage_update") {
            Agy.update(t, m);
            if (!closed && why === null && !signal.aborted && ask.cut?.() === true) {
              trigger_cut();
              return;
            }
            arm(IDLE);
            return;
          }
          if (ask.cut?.() === true) {
            trigger_cut();
            return;
          }
          after_tool = false;
        }
        const had_tools = t.tools.size > 0;
        if (kind === "tool_call_update") {
          const cid = text_of(get(u, "toolCallId"));
          const status = get(u, "status");
          if (t.tools.get(cid) === false && typeof status === "string" && status !== "" && status !== "pending" && status !== "in_progress") {
            mcp_returning = Math.max(0, mcp_returning - 1);
          }
        }
        Agy.update(t, m);
        if (kind === "tool_call_update" && had_tools && t.tools.size === 0) {
          after_tool = true;
        }
        arm(IDLE);
      };
      const on_msg = (m: Msg) => {
        if (closed || why !== null || signal.aborted) {
          return;
        }
        const kind = get(get(m.params, "update"), "sessionUpdate");
        const boundary = kind === "usage_update" || kind === "agent_thought_chunk" || kind === "agent_message_chunk";
        if (committing !== null) {
          const chain = committing
            .then(() => (boundary && t.tools.size === 0 && pending_steers.length > 0 ? commit_steers_now() : undefined))
            .then(() => handle_update(m))
            .catch((err: unknown) => {
              console.error("google-sub: " + err_why(err));
            });
          committing = chain;
          void chain.finally(() => {
            if (committing === chain) {
              committing = null;
            }
          });
          return;
        }
        if (boundary && t.tools.size === 0 && pending_steers.length > 0) {
          const chain = commit_steers_now()
            .then(() => handle_update(m))
            .catch((err: unknown) => {
              console.error("google-sub: " + err_why(err));
            });
          committing = chain;
          void chain.finally(() => {
            if (committing === chain) {
              committing = null;
            }
          });
          return;
        }
        handle_update(m);
      };
      let init_encoded: Awaited<ReturnType<typeof Agy.encode>>;
      if (reused && s !== null) {
        const delta_blocks = [...work_blocks, ...(ask.warm?.delta ?? []), ...init_steers].filter(keep);
        init_encoded = await Agy.encode(delta_blocks, modalities, next_id, "prompt", signal);
        s.heard = on_msg;
      } else {
        const max = Math.max(0, static_blocks.length - 1);
        const img = static_blocks.findIndex((b) => (b.imgs?.length ?? 0) > 0 || (b.media ?? []).some(eligible));
        const split = img < 0 ? max : Math.min(img, max);
        const prefix = static_blocks.slice(0, split).map((b) => b.text).join("");
        const rest = static_blocks.slice(split);
        const tail = rest.length > 0
          ? [...rest.slice(0, -1), ...work_blocks, rest[rest.length - 1], ...ask_handoff, ...init_steers, ...done_handoff]
          : [...work_blocks, ...ask_handoff, ...init_steers, ...done_handoff];
        const system = prefix === "" ? OpenAI.system(ask) : OpenAI.system(ask) + "\n\n" + prefix;
        init_encoded = await Agy.encode(tail, modalities, next_id, "prompt", signal);
        key = crypto.randomUUID();
        if (ask.server !== "") {
          PRELOADED.set(key, { route: new URL(ask.server).pathname });
        }
        s = await Agy.open(system, ask.server === "" ? "" : Agy.mcp(ask.server, key, ask.model), ask.searches, on_msg, undefined, halted, ask.server === "" ? undefined : key);
        s.media_seq = media_seq;
        s.chat = ask.chat ?? "";
        s.who = pool_id ?? "";
        s.busy = true;
        const opened = s;
        const set = (configId: string, value: string) => Promise.race([opened.peer.call<unknown>("session/set_config_option", { sessionId: opened.id, configId, value }), halted]);
        const options = await set("model", ask.model);
        if (ask.effort !== "") {
          await set("thought_level", Agy.level(options, ask.effort));
        }
      }
      const id = s.id;
      const peer = s.peer;
      t.prompting = true;
      let seq = 0;
      let current: Promise<unknown> | null = null;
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
        resolve_turn(got);
      };
      const fail_with = (err: unknown) => {
        if (closed) {
          return;
        }
        closed = true;
        t.prompting = false;
        reject_turn(err);
      };
      const supersede = (got: unknown) => {
        Agy.used(ask, got);
        t.quota ??= Agy.quota_meta(got);
      };
      const finish_turn = (got: unknown) => {
        if (closed || why !== null) {
          return;
        }
        if (committing !== null) {
          void committing.finally(() => finish_turn(got));
          return;
        }
        done_with(got);
      };
      const send = (prompt: unknown[]): Promise<boolean> => {
        const my = ++seq;
        const prev = current;
        const p = peer.call<unknown>("session/prompt", { sessionId: id, prompt });
        current = p;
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
            finish_turn(got);
          },
          (err: unknown) => {
            active.delete(p);
            if (closed || why !== null) {
              return;
            }
            fail_with(err);
          },
        );
        return prev === null ? Promise.resolve(true) : prev.then(() => true, () => false);
      };
      type Ack = "ok" | "closed" | "aborted" | "timeout";
      const wait_ack = async (ack: Promise<boolean>, call_signal: AbortSignal, ms: number): Promise<Ack> => {
        if (closed || why !== null || signal.aborted) {
          return "closed";
        }
        if (call_signal.aborted) {
          return "aborted";
        }
        const timer_stop = new AbortController();
        const on_abort = new Promise<Ack>((resolve) => {
          call_signal.addEventListener("abort", () => resolve(closed || why !== null || signal.aborted ? "closed" : "aborted"), { once: true, signal: timer_stop.signal });
        });
        try {
          return await Promise.race<Ack>([
            ack.then((ok): Ack => (ok ? "ok" : "closed")),
            on_abort,
            Machine.nap(ms, timer_stop.signal).then((): Ack => (closed || why !== null || signal.aborted ? "closed" : call_signal.aborted ? "aborted" : "timeout")),
            finished.then((): Ack => "closed", (): Ack => "closed"),
            halted.then((): Ack => "closed", (): Ack => "closed"),
          ]);
        } finally {
          timer_stop.abort();
        }
      };
      const steer_fail = (reason: "steer" | "steer_abort") => {
        if (s !== null) {
          s.invalidated = true;
        }
        token.invalidated = true;
        closed = true;
        t.prompting = false;
        peer.notify("session/cancel", { sessionId: id });
        halt(reason);
        if (s !== null) {
          void Agy.close(s);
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
        const ack = send([{ type: "text", text: Prompts.prompt("tool-media", { tool, items, mark }) }, ...enc.parts]);
        arm(IDLE);
        const res = await wait_ack(ack, call_signal, enc.media.length > 0 || enc.imgs.length > 0 ? STEER_ACK_MEDIA_WAIT : STEER_ACK_WAIT);
        if (res === "timeout") {
          steer_fail("steer");
        } else if (res === "aborted") {
          steer_fail("steer_abort");
        }
        if (res !== "ok" || closed || why !== null || call_signal.aborted) {
          return strict && ok_media.length > 0 ? { error: "google-sub session did not accept media." } : null;
        }
        const note = Prompts.prompt("tool-media-next", { items, mark });
        t.handed.set(note, { imgs: enc.imgs, media: enc.media });
        return { note, ...(enc.notes.length > 0 ? { skip: enc.notes.join("\n") } : {}) };
      };
      const start_tool = () => {
        mcp_in_flight += 1;
      };
      const end_tool = async (can_steer: boolean, call_signal: AbortSignal) => {
        mcp_in_flight = Math.max(0, mcp_in_flight - 1);
        try {
          if (!can_steer || closed || why !== null || call_signal.aborted || mcp_in_flight > 0) {
            return;
          }
          let search_open = 0;
          for (const is_search of t.tools.values()) {
            if (is_search) {
              search_open += 1;
            }
          }
          const mcp_tools_open = t.tools.size - search_open;
          if (search_open > 0 || mcp_tools_open > mcp_returning + 1 || ask.cut?.() === true || ask.steer?.pending() !== true) {
            return;
          }
          const staged = AskAI.stage_steer(ask);
          if (staged === null) {
            return;
          }
          let sent = false;
          try {
            const enc = await Agy.encode([{ text: staged.say.text, mark: false, imgs: staged.say.imgs, media: staged.say.media }], modalities, next_id, "prompt", call_signal);
            if (closed || why !== null || call_signal.aborted) {
              return;
            }
            const ack = send(enc.parts);
            arm(IDLE);
            const res = await wait_ack(ack, call_signal, enc.media.length > 0 || enc.imgs.length > 0 ? STEER_ACK_MEDIA_WAIT : STEER_ACK_WAIT);
            if (res === "timeout") {
              steer_fail("steer");
            } else if (res === "aborted") {
              steer_fail("steer_abort");
            }
            if (res === "ok" && !closed && why === null && !call_signal.aborted) {
              sent = true;
              pending_steers.push({ say: staged.say, commit: staged.commit, release: staged.release });
            }
          } finally {
            if (!sent) {
              staged.release();
            }
          }
        } catch (err) {
          if (!call_signal.aborted && !signal.aborted) {
            console.error("google-sub: steer failed: " + err_why(err));
          }
        } finally {
          mcp_returning += 1;
        }
      };
      if (ask.server !== "") {
        HOOKS.set(key, { route: new URL(ask.server).pathname, hook: { hand, start: start_tool, end: end_tool } });
      }
      const db_mark = Agy.snapshot_db(id);
      void send(init_encoded.parts);
      const got = await Promise.race([finished, halted]).catch(async (err: unknown) => {
        closed = true;
        t.prompting = false;
        if (err instanceof Halted && why !== "steer" && why !== "steer_abort" && why !== "cut") {
          peer.notify("session/cancel", { sessionId: id });
          await Promise.race([Promise.allSettled([...active]), Bun.sleep(5e3)]);
        }
        throw err;
      });
      await wait_commit();
      t.prompting = false;
      Agy.used(ask, got);
      const stopped = str(get(got, "stopReason"));
      if (stopped === "end_turn" || stopped === "refusal") {
        const held = t.held;
        const result_meta = Agy.quota_meta(got);
        const meta_quota: QuotaMeta | null = t.quota === null
          ? result_meta
          : result_meta === null
            ? t.quota
            : { why: t.quota.why, sources: [...new Set([...t.quota.sources, ...result_meta.sources])] };
        const db_res = Agy.read_db_step(id, db_mark);
        const err_step = db_res.ok && db_res.step !== null && db_res.step.step_type === STEP_ERROR ? db_res.step : null;
        if (err_step !== null) {
          s.invalidated = true;
          t.held = "";
          const { end: out, banners } = Agy.classify_step_error_detail(err_step.payload, held, t.quota_say, meta_quota, stopped);
          const err_why_str = out.limit?.why ?? out.why ?? out.text ?? "";
          Agy.finish_error_words(t, [err_why_str, ...banners]);
          if (ask.patient !== true && err_why_str !== "") {
            console.error("google-sub: " + err_why_str.slice(0, 300));
          }
          return out;
        }
        if (stopped === "refusal" || meta_quota !== null) {
          const warned = Agy.quota_warning(held) ?? (t.quota !== null && held !== "" ? Agy.quota_warning(held + t.quota_say) : null);
          const why_str = meta_quota?.why ?? warned ?? Agy.quota_warning(t.quota_say) ?? (held.trim().replace(QUOTA_PREFIX, "") || "usage limit reached");
          const cands = [why_str, ...(warned === null ? [] : [warned]), t.quota_say.trim()].filter((v) => v !== "");
          if (held !== "" && stopped !== "refusal" && !Agy.is_banner_text(held, cands)) {
            t.held = "";
            Agy.filter_links(t, held);
          }
          return Agy.finish_limit(ask, s, t, why_str, [...(meta_quota?.sources ?? []), why_str, t.quota_say, held], cands);
        }
        const db_ok_non_err = db_res.ok && db_res.step !== null;
        if (!db_ok_non_err) {
          const warned = Agy.quota_warning(held);
          if (warned !== null) {
            return Agy.finish_limit(ask, s, t, warned, [warned, t.quota_say, held], [warned]);
          }
        }
        if (held !== "") {
          t.held = "";
          Agy.filter_links(t, held);
        }
        Agy.flush_links(t);
        const had_open_tools = t.tools.size > 0;
        Agy.close_tools(t, "tool call did not complete before turn ended");
        Agy.flush_mind(t);
        Agy.flush(t);
        if (pending_steers.length > 0 && !signal.aborted && why === null) {
          await commit_steers_now();
        }
        const park_key = s.tools_sig !== "" ? make_key(s.tools_sig) : null;
        if (
          pool_id !== null
          && park_key !== null
          && ask.warm !== undefined
          && !had_open_tools
          && !signal.aborted
          && why === null
          && s.id !== ""
          && !s.exited
          && !s.invalidated
          && !token.invalidated
          && Agy.auth_sig() === auth
          && s.proc.exitCode === null
          && s.proc.signalCode === null
          && !over_ceiling(s, ask.talk === true, s.turns + 1)
        ) {
          await ask.warm.drain();
          if (!signal.aborted && why === null && !s.exited && !s.invalidated && !token.invalidated && Agy.auth_sig() === auth && s.proc.exitCode === null && s.proc.signalCode === null) {
            s.heard = () => {};
            s.turns += 1;
            s.key = park_key;
            s.who = pool_id;
            s.chat = ask.chat ?? "";
            s.at = ask.warm.at();
            s.busy = false;
            const prev = POOL.get(pool_id);
            if (prev !== undefined && prev !== s) {
              clearTimeout(prev.idle);
              prev.idle = undefined;
              POOL.delete(pool_id);
              void Agy.close(prev);
            }
            const parked_s = s;
            parked_s.idle = setTimeout(() => {
              if (POOL.get(pool_id) === parked_s && !parked_s.busy) {
                POOL.delete(pool_id);
                void Agy.close(parked_s);
              }
            }, IDLE_EVICT);
            parked_s.idle.unref();
            POOL.set(pool_id, parked_s);
            parked = true;
          }
        }
        return { ok: true, text: t.replies.join("\n\n") };
      }
      return stopped === "cancelled" && (why === "stop" || signal.aborted) ? {} : { text: "Antigravity CLI stopped: " + text_of(stopped, "no reason given"), why: "stopReason " + text_of(stopped), stop: "down" };
    } catch (err) {
      if (why === "stop") {
        return {};
      }
      if (why === "cut") {
        Agy.flush_mind(t);
        Agy.flush(t);
        return { ok: true, cut: true };
      }
      if (why === "quiet") {
        return { text: t.spoke ? BUSY : "Antigravity CLI gave no word in " + FIRST / 60e3 + " minutes: Ki's agent file may name a tool it doesn't have", why: "agy was quiet", stop: "down", off: true };
      }
      if (why === "steer") {
        return { text: "Antigravity CLI did not accept a mid-turn update in time.", why: "agy steer timed out", stop: "down" };
      }
      if (why === "steer_abort") {
        return { text: "Antigravity CLI cancelled a tool call while sending a mid-turn update.", why: "agy steer cancelled", stop: "down" };
      }
      if (reused && !t.spoke && !t.acted.v && !signal.aborted) {
        const msg = err_why(err);
        if (err instanceof Gone || (err instanceof Refused && !QUOTA.test(msg) && msg !== SIGN_IN && !SIGNED_OUT.test(msg))) {
          return { stale: true };
        }
      }
      return Agy.failed(ask, err);
    } finally {
      ACTIVE_CALLS.delete(token);
      if (key !== "") {
        PRELOADED.delete(key);
        HOOKS.delete(key);
      }
      closed = true;
      t.prompting = false;
      await wait_commit();
      for (const item of pending_steers.splice(0)) {
        item.release();
      }
      if (t.tools.size > 0) {
        Agy.close_tools(t, why === "stop" || signal.aborted ? "tool call cancelled (turn stopped)" : why === "quiet" || why === "steer" ? "tool call did not complete (timed out)" : why === "steer_abort" ? "tool call cancelled" : "tool call did not complete before turn ended");
      }
      const warned = Agy.quota_warning(t.held);
      const combined = t.quota !== null && t.held !== "" ? Agy.quota_warning(t.held + t.quota_say) : null;
      if (signal.aborted || why === "stop") {
        t.emit = push_seen;
      }
      if (t.held !== "" && warned === null && combined === null && !Agy.is_banner_text(t.held, [])) {
        const held = t.held;
        t.held = "";
        Agy.filter_links(t, held);
      }
      Agy.flush_links(t);
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (s !== null && !parked) {
        await Agy.close(s);
      }
    }
  }

  // map Ki's lowercase effort name to Antigravity's thought_level wire value
  const AGY_LEVEL_NAME: Record<string, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra" };

  export function level(options: unknown, effort: string): string {
    const levels = list(get(list(get(options, "configOptions")).find((o) => get(o, "id") === "thought_level"), "options"));
    const low = effort.toLowerCase();
    const agy_name = AGY_LEVEL_NAME[low] ?? effort;
    const hit = levels.find((o) => {
      const name = text_of(get(o, "name"), "").toLowerCase();
      const val = text_of(get(o, "value"), "").toLowerCase();
      return name === agy_name.toLowerCase() || val === low || name === low;
    });
    return text_of(get(hit, "value"), agy_name);
  }

  // what a call that failed ends as: a quota or rate limit's wait, a sign-in
  // gone, a prompt too long
  export function failed(ask: Ask, err: unknown): CallEnd {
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

  export function meta_reset_sources(x: unknown, depth = 0, out: string[] = []): string[] {
    if (depth > 6 || x === null || x === undefined) {
      return out;
    }
    if (Array.isArray(x)) {
      for (const item of x) {
        Agy.meta_reset_sources(item, depth + 1, out);
      }
      return out;
    }
    if (!rec(x)) {
      return out;
    }
    const push_val = (k: string, v: unknown) => {
      if (typeof v === "string" && v.trim() !== "") {
        out.push(k + '="' + v.trim() + '"');
      } else if (typeof v === "number" && Number.isFinite(v) && v > 0) {
        if (k === "quotaResetTimeStamp") {
          const ms = v > 1e12 ? v : v * 1e3;
          out.push(k + '="' + new Date(ms).toISOString() + '"');
        } else {
          out.push(k + '="' + v + 's"');
        }
      }
    };
    push_val("quotaResetTimeStamp", x.quotaResetTimeStamp ?? x.resetAt ?? x.reset_at ?? x.resetsAt ?? x.resets_at);
    push_val("quotaResetDelay", x.quotaResetDelay ?? x.resetDelay ?? x.reset_delay);
    push_val("retryDelay", x.retryDelay ?? x.retry_delay ?? x.retryAfter ?? x.retry_after);
    for (const v of Object.values(x)) {
      if (rec(v) || Array.isArray(v)) {
        Agy.meta_reset_sources(v, depth + 1, out);
      }
    }
    return out;
  }

  export function quota_meta(x: unknown): QuotaMeta | null {
    const meta = get(x, "_meta");
    const bags = [meta, get(meta, "antigravity"), get(meta, "error"), get(x, "error")].filter(rec);
    for (const bag of bags) {
      const code = bag.code ?? bag.status ?? bag.statusCode ?? bag.httpStatus;
      const reason = [bag.message, bag.reason, bag.error, bag.status, bag.code, bag.type].map((v) => text_of(v)).filter((v) => v !== "");
      const flagged = code === 429 || bag.quotaReached === true || bag.resourceExhausted === true || reason.some((v) => QUOTA.test(v));
      if (flagged) {
        const why = reason.find((v) => QUOTA.test(v)) ?? reason[0] ?? "quota reached";
        const sources = Agy.meta_reset_sources(bag);
        if (rec(meta) && meta !== bag) {
          Agy.meta_reset_sources(meta, 0, sources);
        }
        return { why, sources };
      }
    }
    return null;
  }

  export function parse_go_duration(raw: string): number | null {
    const s = raw.trim();
    if (s === "" || s.startsWith("-")) {
      return null;
    }
    const UNIT: Record<string, number> = { d: 86400e3, h: 3600e3, m: 60e3, s: 1e3, ms: 1, us: 1e-3, "µs": 1e-3, "μs": 1e-3, ns: 1e-6 };
    let total = 0;
    let pos = 0;
    let count = 0;
    GO_DUR_PART.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = GO_DUR_PART.exec(s)) !== null) {
      if (s.slice(pos, m.index).trim() !== "") {
        return null;
      }
      const n = Number(m[1]);
      const u = UNIT[m[2].toLowerCase()];
      if (!Number.isFinite(n) || u === undefined) {
        return null;
      }
      total += n * u;
      pos = m.index + m[0].length;
      count += 1;
    }
    if (count === 0 || s.slice(pos).trim() !== "" || !(total > 0) || !Number.isFinite(total)) {
      return null;
    }
    return Math.max(1, Math.ceil(total));
  }

  export function parse_reset(sources: string[], now = Date.now()): number | null {
    const list_src = sources.filter((s) => s !== "");
    for (const src of list_src) {
      QUOTA_RESET_TS.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = QUOTA_RESET_TS.exec(src)) !== null) {
        const raw = (m[1] ?? m[2] ?? m[3] ?? "").trim();
        if (!ISO_EXACT.test(raw)) {
          continue;
        }
        const at = Date.parse(raw);
        if (Number.isFinite(at) && at > now) {
          return at;
        }
      }
    }
    for (const src of list_src) {
      QUOTA_RESET_DELAY.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = QUOTA_RESET_DELAY.exec(src)) !== null) {
        const raw = (m[1] ?? m[2] ?? m[3] ?? "").trim();
        const ms = Agy.parse_go_duration(raw);
        if (ms !== null && Number.isSafeInteger(now + ms)) {
          return now + ms;
        }
      }
    }
    for (const src of list_src) {
      RETRY_DELAY.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = RETRY_DELAY.exec(src)) !== null) {
        const raw = (m[1] ?? m[2] ?? m[3] ?? "").trim();
        const ms = Agy.parse_go_duration(raw);
        if (ms !== null && Number.isSafeInteger(now + ms)) {
          return now + ms;
        }
      }
    }
    for (const src of list_src) {
      const m = RESETS_IN_GO.exec(src);
      if (m !== null) {
        const ms = Agy.parse_go_duration(m[1]);
        if (ms !== null && Number.isSafeInteger(now + ms)) {
          return now + ms;
        }
      }
    }
    for (const src of list_src) {
      const at = Agy.reset(src, now);
      if (at !== null) {
        return at;
      }
    }
    return null;
  }

  // canonicalize above Ki's home (so /home -> /var/home on Linux or /tmp -> /private/tmp
  // on macOS stays valid) while verifying every component from Ki's home down to
  // Agy.home() is a real directory, never a symlink
  export function verified_home(): string | null {
    const raw_home = Agy.home();
    const dir_parent = path.dirname(config.DIR);
    let base: string;
    let parts: string[];
    const rel = path.relative(dir_parent, raw_home);
    if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      try {
        base = fs.realpathSync(dir_parent);
      } catch {
        return null;
      }
      parts = rel.split(path.sep).filter((p) => p !== "" && p !== ".");
    } else {
      try {
        base = fs.realpathSync(path.dirname(raw_home));
      } catch {
        return null;
      }
      parts = [path.basename(raw_home)];
    }
    return Agy.verified_dir(base, parts);
  }

  export function verified_dir(base: string, parts: string[]): string | null {
    let cur = base;
    for (const part of parts) {
      cur = path.join(cur, part);
      let st: fs.Stats | undefined;
      try {
        st = fs.lstatSync(cur, { throwIfNoEntry: false });
      } catch {
        return null;
      }
      if (st === undefined || st.isSymbolicLink() || !st.isDirectory()) {
        return null;
      }
    }
    return cur;
  }

  export function rm_no_follow(target: string): void {
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(target, { throwIfNoEntry: false });
    } catch {
      return;
    }
    if (st === undefined || st.isSymbolicLink()) {
      return;
    }
    if (!st.isDirectory()) {
      try {
        fs.unlinkSync(target);
      } catch {}
      return;
    }
    let names: string[];
    try {
      names = fs.readdirSync(target);
    } catch {
      return;
    }
    for (const name of names) {
      Agy.rm_no_follow(path.join(target, name));
    }
    try {
      fs.rmdirSync(target);
    } catch {}
  }

  export function check_regular_nofollow(file: string): fs.Stats | null | "invalid" {
    let lst: fs.Stats | undefined;
    try {
      lst = fs.lstatSync(file, { throwIfNoEntry: false });
    } catch {
      return "invalid";
    }
    if (lst === undefined) {
      return null;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return "invalid";
    }
    let fd: number | null = null;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const fst = fs.fstatSync(fd);
      if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino) {
        return "invalid";
      }
      return fst;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return code === "ENOENT" ? null : "invalid";
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }
  }

  export function session_db_path(session_id: string): { path: string; stat: fs.Stats | null } | null {
    if (!SESSION_ID_RE.test(session_id)) {
      return null;
    }
    const home = Agy.verified_home();
    if (home === null) {
      return null;
    }
    let cur = home;
    const parts = [".gemini", "antigravity-cli", "conversations"];
    const db_file = path.join(cur, ...parts, session_id + ".db");
    for (const part of parts) {
      cur = path.join(cur, part);
      let st: fs.Stats | undefined;
      try {
        st = fs.lstatSync(cur, { throwIfNoEntry: false });
      } catch {
        return null;
      }
      if (st === undefined) {
        return { path: db_file, stat: null };
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return null;
      }
    }
    for (const ext of ["-wal", "-shm"]) {
      if (Agy.check_regular_nofollow(db_file + ext) === "invalid") {
        return null;
      }
    }
    const db_st = Agy.check_regular_nofollow(db_file);
    if (db_st === "invalid") {
      return null;
    }
    return { path: db_file, stat: db_st };
  }

  // bind SQLite read to an O_NOFOLLOW-opened fd whose (dev, ino) is verified both
  // before and after the query while held open, failing closed on any swap or sidecar symlink
  export function with_verified_db<T>(session_id: string, expected: { dev: number | null; ino: number | null } | null, fn: (db: Database) => T): { ok: true; value: T; stat: fs.Stats } | { ok: false; absent?: true } {
    const found = Agy.session_db_path(session_id);
    if (found === null) {
      return { ok: false };
    }
    if (found.stat === null) {
      return { ok: false, absent: true };
    }
    if (expected !== null && expected.dev !== null && expected.ino !== null && (found.stat.dev !== expected.dev || found.stat.ino !== expected.ino)) {
      return { ok: false };
    }
    let fd1: number | null = null;
    let db: Database | null = null;
    try {
      fd1 = fs.openSync(found.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const st1 = fs.fstatSync(fd1);
      if (!st1.isFile() || st1.dev !== found.stat.dev || st1.ino !== found.stat.ino) {
        return { ok: false };
      }
      if (expected !== null && expected.dev !== null && expected.ino !== null && (st1.dev !== expected.dev || st1.ino !== expected.ino)) {
        return { ok: false };
      }
      db = new Database(found.path, { readonly: true });
      db.run("PRAGMA busy_timeout = 100");
      const value = fn(db);
      const after = Agy.session_db_path(session_id);
      if (after === null || after.stat === null || after.stat.dev !== st1.dev || after.stat.ino !== st1.ino) {
        return { ok: false };
      }
      return { ok: true, value, stat: st1 };
    } catch {
      return { ok: false };
    } finally {
      try {
        db?.close();
      } catch {}
      if (fd1 !== null) {
        try {
          fs.closeSync(fd1);
        } catch {}
      }
    }
  }

  export function snapshot_db(session_id: string): DbMark {
    const res = Agy.with_verified_db(session_id, null, (db) => {
      const has = db.query("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get();
      if (has === null) {
        return -1;
      }
      const row = db.query("SELECT max(idx) AS max_idx FROM steps").get() as { max_idx?: unknown } | null;
      if (row === null || row.max_idx === null) {
        return -1;
      }
      if (typeof row.max_idx === "number" && Number.isFinite(row.max_idx)) {
        return row.max_idx;
      }
      throw new Error("unexpected max_idx");
    });
    if (!res.ok) {
      return res.absent === true ? { idx: -1, dev: null, ino: null } : null;
    }
    return { idx: res.value, dev: res.stat.dev, ino: res.stat.ino };
  }

  export function read_db_step(session_id: string, mark: DbMark): { ok: true; step: DbStep | null } | { ok: false } {
    if (mark === null) {
      return { ok: false };
    }
    const res = Agy.with_verified_db(session_id, mark, (db) => {
      const row = db.query("SELECT step_type, substr(step_payload, 1, 16384) AS payload FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1").get(mark.idx) as { step_type?: unknown; payload?: unknown } | null;
      if (row === null || typeof row.step_type !== "number") {
        return null;
      }
      const payload: Uint8Array | string = row.payload instanceof Uint8Array
        ? new Uint8Array(row.payload)
        : typeof row.payload === "string"
          ? row.payload
          : typeof row.payload === "number" || typeof row.payload === "bigint" || typeof row.payload === "boolean"
            ? String(row.payload)
            : "";
      return { step_type: row.step_type, payload };
    });
    return res.ok ? { ok: true, step: res.value } : { ok: false };
  }

  // extract UTF-8 string fields from a protobuf-encoded step_payload BLOB,
  // recursing into nested messages and handling truncated trailing slices cleanly
  export function extract_proto_strings(buf: Uint8Array, depth = 0): string[] {
    if (depth > 6 || buf.length === 0) {
      return [];
    }
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const decode_clean = (slice: Uint8Array): string | null => {
      try {
        const s = decoder.decode(slice);
        if (s.trim() === "" || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uFFFD]/.test(s)) {
          return null;
        }
        return s;
      } catch {
        return null;
      }
    };
    const parse_msg = (data: Uint8Array, d: number, strict: boolean): { ok: boolean; strings: string[] } => {
      const strings: string[] = [];
      let pos = 0;
      let fields = 0;
      const read_varint = (allow64: boolean): { val: number | null; eof: boolean } => {
        let val = 0;
        let shift = 0;
        const limit = allow64 ? 10 : 5;
        for (let i = 0; i < limit; i++) {
          if (pos >= data.length) {
            return { val: null, eof: true };
          }
          const b = data[pos++];
          if (shift < 49) {
            val += (b & 0x7f) * (2 ** shift);
          }
          if ((b & 0x80) === 0) {
            if (i === 9 && b > 1) {
              return { val: null, eof: false };
            }
            return { val, eof: false };
          }
          shift += 7;
        }
        return { val: null, eof: false };
      };
      while (pos < data.length) {
        const tag_res = read_varint(false);
        if (tag_res.val === null) {
          return { ok: !strict && fields > 0 && tag_res.eof, strings };
        }
        const tag = tag_res.val;
        if (tag <= 0) {
          return { ok: false, strings };
        }
        const field = Math.floor(tag / 8);
        const wire = tag & 7;
        if (field < 1 || field > 1_000_000) {
          return { ok: false, strings };
        }
        fields += 1;
        if (wire === 0) {
          const v_res = read_varint(true);
          if (v_res.val === null) {
            return { ok: !strict && fields > 1 && v_res.eof, strings };
          }
        } else if (wire === 1) {
          if (pos + 8 > data.length) {
            return { ok: !strict && fields > 1, strings };
          }
          pos += 8;
        } else if (wire === 5) {
          if (pos + 4 > data.length) {
            return { ok: !strict && fields > 1, strings };
          }
          pos += 4;
        } else if (wire === 2) {
          const len_res = read_varint(false);
          if (len_res.val === null) {
            return { ok: !strict && fields > 1 && len_res.eof, strings };
          }
          const len = len_res.val;
          if (len < 0) {
            return { ok: false, strings };
          }
          const truncated = pos + len > data.length;
          if (truncated && strict) {
            return { ok: false, strings };
          }
          const slice = data.subarray(pos, truncated ? data.length : pos + len);
          pos = truncated ? data.length : pos + len;
          if (slice.length === 0) {
            continue;
          }
          const plain = decode_clean(slice);
          const has_ctrl = plain === null;
          if (d < 6 && slice.length >= 2 && (has_ctrl || slice[0] < 0x20 || !/^[A-Za-z0-9\s]/.test(plain))) {
            const nested = parse_msg(slice, d + 1, !truncated);
            if (nested.ok && nested.strings.length > 0) {
              strings.push(...nested.strings);
              continue;
            }
          }
          if (plain !== null) {
            strings.push(plain);
          } else if (truncated) {
            // drop incomplete trailing UTF-8 sequence on a 16 KiB-truncated BLOB
            for (let drop = 1; drop <= 4 && slice.length > drop; drop++) {
              const trimmed = decode_clean(slice.subarray(0, slice.length - drop));
              if (trimmed !== null) {
                strings.push(trimmed);
                break;
              }
            }
          }
        } else {
          return { ok: false, strings };
        }
      }
      return { ok: fields > 0 && pos === data.length, strings };
    };
    const top = parse_msg(buf, depth, false);
    return top.strings;
  }

  export function extract_json_objects(text: string): unknown[] {
    const out: unknown[] = [];
    let attempts = 0;
    for (let i = 0; i < text.length && attempts < 32; i++) {
      if (text[i] !== "{") {
        continue;
      }
      attempts += 1;
      let depth = 0;
      let in_str = false;
      let esc = false;
      let end = -1;
      for (let j = i; j < text.length; j++) {
        const ch = text[j];
        if (in_str) {
          if (esc) {
            esc = false;
          } else if (ch === "\\") {
            esc = true;
          } else if (ch === '"') {
            in_str = false;
          }
        } else if (ch === '"') {
          in_str = true;
        } else if (ch === "{") {
          depth += 1;
        } else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            end = j;
            break;
          }
        }
      }
      if (end > i) {
        try {
          const parsed: unknown = JSON.parse(text.slice(i, end + 1));
          if (rec(parsed)) {
            out.push(parsed);
            i = end;
          }
        } catch {}
      }
    }
    return out;
  }

  export function strip_stack_trace(s: string): string {
    const lines = s.split(/\r\n|[\r\n]/);
    const kept: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trim = line.trim();
      if (
        /^goroutine \d+\b/.test(trim)
        || /^runtime\/debug\./.test(trim)
        || /^stack trace:/i.test(trim)
        || (/^\t/.test(line) && /\.go:\d+/.test(trim))
        || /^at\s+\S+\s*\(.*:\d+:\d+\)/.test(trim)
      ) {
        break;
      }
      if (/^[\w./*-]+\(.*\)$/.test(trim) && i + 1 < lines.length && /\.go:\d+/.test(lines[i + 1])) {
        break;
      }
      kept.push(line);
    }
    return kept.join("\n").trim();
  }

  export function classify_step_error(payload: Uint8Array | string, held: string, quota_say: string, meta_quota: QuotaMeta | null, stopped: string): CallEnd {
    return Agy.classify_step_error_detail(payload, held, quota_say, meta_quota, stopped).end;
  }

  export function classify_step_error_detail(payload: Uint8Array | string, held: string, quota_say: string, meta_quota: QuotaMeta | null, stopped: string): { end: CallEnd; banners: string[] } {
    const clean_re = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uFFFD]/;
    const is_clean = (s: string) => s.trim() !== "" && !clean_re.test(s);
    const raw_segments: string[] = [];
    let trusted_text: boolean;
    const add_seg = (s: string) => {
      const stripped = Agy.strip_stack_trace(s);
      if (stripped !== "" && !raw_segments.includes(stripped)) {
        raw_segments.push(stripped);
      }
    };
    if (payload instanceof Uint8Array) {
      const proto = Agy.extract_proto_strings(payload);
      if (proto.length > 0) {
        trusted_text = true;
        for (const s of proto) {
          add_seg(s);
        }
      } else {
        const decoded = Buffer.from(payload).toString("utf8");
        trusted_text = !clean_re.test(decoded);
        for (const run of decoded.split(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uFFFD]+/)) {
          add_seg(run);
        }
      }
    } else {
      trusted_text = !clean_re.test(payload);
      for (const run of payload.split(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uFFFD]+/)) {
        add_seg(run);
      }
    }

    const reset_texts: string[] = [...raw_segments];
    const extracted_msgs: string[] = [];
    let code: number | null = null;
    let rpc_status: string | null = null;
    let reason: string | null = null;
    let validation_url: string | null = null;
    let best_msg = "";
    const add_msg = (v: unknown) => {
      if (typeof v !== "string") {
        return;
      }
      const trimmed = Agy.strip_stack_trace(v).trim();
      if (!is_clean(trimmed) || AGENT_ERR_BANNER.test(trimmed)) {
        return;
      }
      if (!extracted_msgs.includes(trimmed)) {
        extracted_msgs.push(trimmed);
      }
      if (best_msg === "" && !trimmed.startsWith("{")) {
        best_msg = trimmed;
      }
    };
    const walk = (x: unknown, depth: number) => {
      if (depth > 10 || x === null || x === undefined) {
        return;
      }
      if (typeof x === "string") {
        const cleaned = Agy.strip_stack_trace(x);
        if (cleaned !== "" && !reset_texts.includes(cleaned)) {
          reset_texts.push(cleaned);
        }
        for (const obj of Agy.extract_json_objects(cleaned)) {
          walk(obj, depth + 1);
        }
        return;
      }
      if (Array.isArray(x)) {
        for (const item of x) {
          walk(item, depth + 1);
        }
        return;
      }
      if (rec(x)) {
        const c = x.code ?? x.httpStatus ?? x.statusCode;
        if (code === null && typeof c === "number" && c >= 400 && c < 600) {
          code = c;
        }
        if (rpc_status === null && typeof x.status === "string" && /^[A-Z][A-Z0-9_]{2,}$/.test(x.status)) {
          rpc_status = x.status;
        }
        if (reason === null && typeof x.reason === "string" && x.reason !== "") {
          reason = x.reason;
        }
        if (validation_url === null && typeof x.validation_url === "string" && /^https?:\/\/\S+$/.test(x.validation_url.trim())) {
          validation_url = x.validation_url.trim();
        }
        add_msg(x.userErrorMessage);
        add_msg(x.shortError);
        add_msg(x.message);
        for (const v of Object.values(x)) {
          walk(v, depth + 1);
        }
      }
    };
    for (const seg of raw_segments) {
      for (const obj of Agy.extract_json_objects(seg)) {
        try {
          const s = JSON.stringify(obj);
          if (!reset_texts.includes(s)) {
            reset_texts.push(s);
          }
        } catch {}
        walk(obj, 0);
      }
    }

    // structural extraction from clean (non-stack) segments
    const structural_msgs: string[] = [];
    const add_struct = (s: string) => {
      const t = s.trim();
      if (is_clean(t) && !AGENT_ERR_BANNER.test(t) && !t.startsWith("{") && !structural_msgs.includes(t)) {
        structural_msgs.push(t);
      }
    };
    for (const seg of raw_segments) {
      const em = /(?<!\d)Error\s+([45]\d\d),\s*Message:\s*(.+?)(?:,\s*Status:\s*([A-Z][A-Z0-9_]{2,})|,\s*Details:|\r?\n|$)/i.exec(seg);
      if (em !== null) {
        if (code === null) {
          code = Number(em[1]);
        }
        if (rpc_status === null && em[3] !== undefined) {
          rpc_status = em[3];
        }
        add_struct(em[2]);
      }
      const sm = /([A-Z][A-Z0-9_]{2,})\s*\(code\s+([45]\d\d)\):\s*([^\p{Cc}\r\n]+)/u.exec(seg);
      if (sm !== null) {
        if (rpc_status === null) {
          rpc_status = sm[1];
        }
        if (code === null) {
          code = Number(sm[2]);
        }
        add_struct(sm[3]);
      }
      const nm = /There was a network issue connecting to the server[^\p{Cc}\r\n]*/iu.exec(seg);
      if (nm !== null) {
        add_struct(nm[0]);
      }
    }

    const clean_all = [...raw_segments, ...extracted_msgs, ...structural_msgs].join("\n");
    if (code === null) {
      const cm = /(?<!\d)Error\s+([45]\d\d)\b|\(code\s+([45]\d\d)\)|\bHTTP\s+([45]\d\d)\b|\b([45]\d\d)\s+(?:Bad Gateway|Service Unavailable|Gateway Timeout|Internal Server Error|Too Many Requests|Forbidden|Unauthorized|Bad Request|Not Found|Conflict|Request Timeout|Payload Too Large|Unprocessable|Overloaded)\b/i.exec(clean_all)
        ?? /^(?:HTTP\/[\d.]+\s+)?([45]\d\d)\b/m.exec(clean_all);
      const raw_c = cm?.slice(1).find((v) => v !== undefined);
      if (raw_c !== undefined) {
        code = Number(raw_c);
      }
    }
    if (rpc_status === null) {
      const sm = /\bStatus:\s*([A-Z][A-Z0-9_]{2,})|\b([A-Z][A-Z0-9_]{2,})\s*\(code\s+\d{3}\)/.exec(clean_all);
      rpc_status = sm?.[1] ?? sm?.[2] ?? null;
    }
    if (reason === null) {
      const rm = /\breason["']?\s*[:=]\s*["']?([A-Z][A-Z0-9_]+)/.exec(clean_all);
      reason = rm?.[1] ?? null;
    }
    if (validation_url === null) {
      const vm = /validation_url["']?\s*[:=]\s*["']?(https?:\/\/[^\s"'}\],]+)/.exec(clean_all);
      if (vm !== null && /^https?:\/\/\S+$/.test(vm[1])) {
        validation_url = vm[1];
      }
    }

    // fallback to clean non-wrapper lines only when text was cleanly decoded (never raw binary fragments)
    const is_opaque_id = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s) || /^[0-9a-f]{16,}$/i.test(s);
    const fallback_lines = trusted_text
      ? [...new Set(raw_segments
        .flatMap((seg) => seg.split(/\r?\n/))
        .map((l) => l.trim())
        .filter((l) => is_clean(l) && !AGENT_ERR_BANNER.test(l) && !l.startsWith("{") && !l.includes('{"error"') && !/^[\d\W]+$/.test(l) && !is_opaque_id(l) && l.length <= 500))]
      : [];
    const fallback_line = fallback_lines[0] ?? "";
    const clean_held = held.trim().replace(QUOTA_PREFIX, "").trim();
    const msg = (best_msg
      || structural_msgs[0]
      || fallback_line
      || (is_clean(clean_held) ? clean_held : "")
      || (rpc_status !== null && code !== null ? rpc_status + " (code " + code + ")" : code !== null ? "HTTP " + code : "Antigravity CLI error")).slice(0, 500);

    const banners = [...new Set([msg, ...extracted_msgs, ...structural_msgs, ...fallback_lines].filter((v) => v !== ""))];
    const classify_text = [msg, ...extracted_msgs, ...structural_msgs, ...fallback_lines, rpc_status ?? "", reason ?? ""].filter((v) => v !== "").join("\n");

    const is_quota = stopped === "refusal"
      || meta_quota !== null
      || reason === "QUOTA_EXHAUSTED"
      || code === 429
      || rpc_status === "RESOURCE_EXHAUSTED"
      || /\b(?:QUOTA_EXHAUSTED|RESOURCE_EXHAUSTED)\b/.test(classify_text)
      || (code === null && Agy.quota_warning(held) !== null);
    if (is_quota) {
      const why = meta_quota?.why ?? msg;
      const until = Agy.parse_reset([...reset_texts, ...(meta_quota?.sources ?? []), why, quota_say, held]);
      return { end: { limit: { until, why } }, banners };
    }
    if ((code === 403 || rpc_status === "PERMISSION_DENIED") && (reason === "VALIDATION_REQUIRED" || /\bVALIDATION_REQUIRED\b/.test(classify_text))) {
      const text = validation_url !== null
        ? "Verify your Google account, then retry: " + validation_url
        : "Verify your Google account, then retry";
      return { end: { text, why: msg, stop: "down", off: true }, banners };
    }
    if (code === 401 || rpc_status === "UNAUTHENTICATED" || SIGNED_OUT.test(classify_text)) {
      Agy.signed(false);
      return { end: { text: SIGN_IN, why: msg, stop: "down", off: true }, banners };
    }
    if (TOO_LONG.test(classify_text)) {
      return { end: { text: Agent.said(msg), why: msg, stop: "down", long: true }, banners };
    }
    if (
      (code !== null && code >= 500 && code < 600)
      || rpc_status === "INTERNAL"
      || rpc_status === "UNAVAILABLE"
      || rpc_status === "DEADLINE_EXCEEDED"
      || (code === null && TRANSPORT_ERR.test(classify_text))
    ) {
      return { end: { text: Agent.said(msg) || BUSY, why: msg, stop: "down", off: true }, banners };
    }
    return { end: { text: Agent.said(msg), why: msg, stop: "down" }, banners };
  }

  export function is_banner_line(raw: string, candidates: string[]): boolean {
    const trimmed = raw.trim();
    if (trimmed === "") {
      return false;
    }
    if (NETWORK_BANNER.test(trimmed) || AGENT_ERR_BANNER.test(trimmed) || QUOTA_PREFIX.test(trimmed)) {
      return true;
    }
    const norm = (s: string) => s.trim().replace(QUOTA_PREFIX, "").replace(/^(?:(?:[A-Z][A-Z0-9_]{2,}\s*\(code\s+\d{3}\)|Error\s+\d{3}(?:,\s*Message)?):\s*)+/i, "").replace(/\s+/g, " ").trim().toLowerCase();
    const n_line = norm(trimmed);
    if (n_line === "") {
      return false;
    }
    for (const cand of candidates) {
      for (const cl of cand.split(/\r\n|[\r\n]/)) {
        const n_cand = norm(cl);
        if (n_cand === "") {
          continue;
        }
        if (n_line === n_cand) {
          return true;
        }
        if (n_line.endsWith(": " + n_cand) || (n_line.length >= 3 && n_cand.endsWith(": " + n_line))) {
          return true;
        }
      }
    }
    return false;
  }

  export function is_banner_text(text: string, candidates: string[]): boolean {
    const lines = text.trimEnd().split(/\r\n|[\r\n]/).map((l) => l.trim()).filter(Boolean);
    return lines.length > 0 && lines.every((l) => Agy.is_banner_line(l, candidates));
  }

  export function strip_error_banner(words: string, candidates: string[]): string {
    const lines = words.trimEnd().split(/\r\n|[\r\n]/);
    const fenced: boolean[] = [];
    let fence: Fence | null = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (fence === null) {
        const opened = fence_open(line);
        fenced.push(opened !== null);
        fence = opened;
      } else {
        fenced.push(true);
        if (fence_close(line, fence)) {
          fence = null;
        }
      }
    }
    while (lines.length > 0) {
      const idx = lines.length - 1;
      const raw = lines[idx].trim();
      if (raw === "") {
        lines.pop();
        continue;
      }
      if (fenced[idx] || !Agy.is_banner_line(raw, candidates)) {
        break;
      }
      lines.pop();
    }
    return lines.join("\n");
  }

  export function finish_error_words(t: Turn, candidates: string[]): void {
    Agy.flush_links(t);
    if (t.words !== "") {
      const cleaned = Agy.strip_error_banner(t.words, candidates);
      if (cleaned.trim() !== "") {
        t.words = cleaned;
        Agy.flush_mind(t);
        Agy.flush(t);
      } else {
        Agy.flush_mind(t);
        Agy.discard_words(t);
      }
    } else {
      Agy.flush_mind(t);
    }
  }

  export function finish_limit(ask: Ask, s: Session, t: Turn, why_str: string, reset_sources: string[], candidates: string[]): CallEnd {
    s.invalidated = true;
    t.held = "";
    Agy.finish_error_words(t, candidates);
    const until = Agy.parse_reset(reset_sources);
    if (ask.patient !== true) {
      console.error("google-sub: " + why_str.slice(0, 300));
    }
    return { limit: { until, why: why_str } };
  }

  export function discard_words(t: Turn): void {
    t.words = "";
    t.line = "";
    t.fence = null;
    t.link = link_filter();
    t.raw_len = 0;
    t.raw_trim = 0;
    t.pending_used = null;
    t.step_streamed = false;
    t.fresh();
    t.on({ $: "Clear", kind: "reply" });
  }

  // concise DB-absent fallback when conversations/<sessionId>.db is unavailable
  export function quota_warning(text: string): string | null {
    const lines = text.trimEnd().split(/\r\n|[\r\n]/).map((line) => line.trimEnd()).filter(Boolean);
    if (lines.length === 0) {
      return null;
    }
    let hit: string | null = null;
    for (const line of lines) {
      if (line.length > QUOTA_HOLD_MAX || !QUOTA_PREFIX.test(line)) {
        return null;
      }
      const body = line.replace(QUOTA_PREFIX, "").trimEnd();
      if (QUOTA_FALLBACK.test(body)) {
        hit = body;
      }
    }
    return hit;
  }

  export function may_be_quota_tail(tail: string): boolean {
    if (tail.length > QUOTA_HOLD_MAX) {
      return false;
    }
    const is_hold_complete = (s: string) => {
      const t = s.trim();
      return QUOTA_PREFIX.test(t) || NETWORK_BANNER.test(t) || AGENT_ERR_BANNER.test(t) || t.toLowerCase() === "eof";
    };
    const lines = tail.split(/\r\n|[\r\n]/);
    const line = lines.pop() ?? "";
    const complete = lines.map((s) => s.trimEnd()).filter(Boolean);
    if (complete.some((s) => !is_hold_complete(s))) {
      return false;
    }
    if (line === "" || (complete.length > 0 && line.trim() === "")) {
      return true;
    }
    if (line.startsWith("⚠")) {
      let body = line.slice(1);
      if (body !== "" && (body[0] === "\uFE0E" || body[0] === "\uFE0F")) {
        body = body.slice(1);
      }
      return body === "" || /^[ \t\u00A0]/.test(body);
    }
    const low = line.toLowerCase();
    return HOLD_BANNERS.some((b) => b.startsWith(low) || (b !== "eof" && low.startsWith(b)));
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
        t.link.tick_run = 0;
        t.link.tick_line = "same";
        t.link.bs_odd = false;
        t.link.after_bang = false;
        reset_dest(t.link);
      }
      rest = rest.slice(nl + 1);
    }
    t.line += rest;
    t.emit("reply", s);
  }

  export function filter_links(t: Turn, input: string): void {
    const trimmed = input.trimEnd();
    if (trimmed !== "") {
      t.raw_trim = t.raw_len + trimmed.length;
    }
    t.raw_len += input.length;
    let out = "";
    const flush_out = () => {
      if (out !== "") {
        Agy.emit_text(t, out);
        out = "";
      }
    };
    const f = t.link;
    const emit_nl = () => {
      emit_newline(t, out);
      out = "";
    };
    const pending: string[] = input === "" ? [] : [input];
    while (pending.length > 0) {
      let cur = pending.pop() ?? "";
      for (let i = 0; i < cur.length; ) {
        if (t.fence !== null) {
          flush_out();
          if (t.fence.quote === 0 || strip_quotes(t.line).quote >= t.fence.quote) {
            const nl = cur.indexOf("\n", i);
            const end = nl < 0 ? cur.length : nl + 1;
            Agy.emit_text(t, cur.slice(i, end));
            i = end;
            continue;
          }
          const c = cur[i];
          if (c === "\n" || c === "\r" || quote_prefix_ok(t.line + c, t.fence.quote)) {
            Agy.emit_text(t, c);
            i++;
            continue;
          }
          t.fence = null;
          f.ticks = 0;
          f.tick_run = 0;
          f.tick_line = "same";
          f.bs_odd = false;
          f.after_bang = false;
          reset_dest(f);
          continue;
        }
        const c = cur[i];
        if (f.phase !== "none") {
          const step = step_candidate(f, c);
          if (step !== "fail_keep") {
            i++;
          }
          if (step === "partial") {
            continue;
          }
          if (step === "match") {
            const label = f.buf.slice(1, f.close);
            const url = f.buf.slice(f.close + 2, -1);
            reset_candidate(f);
            f.bs_odd = false;
            f.after_bang = false;
            out += rewrite_file_link(label, url);
            continue;
          }
          if (step === "fail_dest") {
            const prefix = f.buf.slice(0, f.close + 2);
            const tail = f.buf.slice(f.close + 2);
            reset_candidate(f);
            f.bs_odd = false;
            f.after_bang = false;
            out += prefix;
            f.dest = "lead";
            f.dest_parens = 0;
            f.dest_quote = "";
            f.dest_bs = false;
            if (i < cur.length) {
              pending.push(cur.slice(i));
            }
            cur = tail;
            i = 0;
            continue;
          }
          const failed = f.buf;
          reset_candidate(f);
          flush_out();
          if (step === "fail_cap") {
            const half = LINK_MAX >> 1;
            let cut = failed.indexOf("[", half);
            if (cut < 0) {
              cut = failed.length;
            }
            let pre: ResolvedLine | undefined;
            if (FILE_LINK_MARKER.test(failed.slice(1))) {
              const r = resolve_line(failed);
              if (r.links.length > 0 && r.links[r.links.length - 1].end > cut) {
                const next = failed.indexOf("[", r.links[r.links.length - 1].end);
                cut = next < 0 ? failed.length : next;
              }
              if (cut === failed.length) {
                pre = r;
              }
            }
            resolve_failed(t, failed.slice(0, cut), pre);
            const keep = failed.slice(cut);
            if (keep !== "") {
              if (i < cur.length) {
                pending.push(cur.slice(i));
              }
              cur = keep;
              i = 0;
            }
            continue;
          }
          resolve_failed(t, failed);
          continue;
        }
        if (f.dest !== "none") {
          if (step_dest(f, c) === "consume") {
            out += c;
            i++;
          } else {
            f.bs_odd = false;
            f.after_bang = false;
          }
          continue;
        }
        if (f.tick_run > 0) {
          if (c === "`") {
            f.tick_run++;
            f.bs_odd = false;
            f.after_bang = false;
            out += "`";
            i++;
            continue;
          }
          finish_ticks(f, t.line + out);
        }
        if (f.ticks > 0) {
          if (c === "`") {
            f.tick_run = 1;
            f.bs_odd = false;
            f.after_bang = false;
            out += "`";
            i++;
          } else if (c === "\n") {
            emit_nl();
            i++;
          } else if (f.tick_line === "check") {
            if (c !== "\r") {
              const probe = t.line + out + c;
              if (block_boundary_prefix(probe, f.tick_quote)) {
                f.ticks = 0;
                f.tick_line = "same";
                continue;
              }
              if (!can_be_block_prefix(probe, f.tick_quote)) {
                f.tick_line = "body";
              }
            }
            f.bs_odd = false;
            f.after_bang = false;
            out += c;
            i++;
          } else {
            let j = i + 1;
            while (j < cur.length && cur[j] !== "`" && cur[j] !== "\n") {
              j++;
            }
            f.bs_odd = false;
            f.after_bang = false;
            out += cur.slice(i, j);
            i = j;
          }
          continue;
        }
        if (c === "`") {
          if (f.bs_odd) {
            f.bs_odd = false;
            f.after_bang = false;
          } else {
            f.tick_run = 1;
            f.after_bang = false;
          }
          out += "`";
          i++;
        } else if (c === "[") {
          if (f.bs_odd || f.after_bang) {
            out += "[";
            f.bs_odd = false;
            f.after_bang = false;
          } else {
            f.phase = "label";
            f.buf = "[";
            f.depth = 1;
            t.step_streamed = true;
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
          emit_nl();
          i++;
        } else {
          let j = i + 1;
          while (j < cur.length) {
            const ch = cur[j];
            if (ch === "`" || ch === "[" || ch === "\\" || ch === "!" || ch === "\n") {
              break;
            }
            j++;
          }
          out += cur.slice(i, j);
          f.bs_odd = false;
          f.after_bang = false;
          i = j;
        }
      }
    }
    flush_out();
  }

  export function flush_links(t: Turn): void {
    finish_ticks(t.link, t.line);
    if (t.link.buf !== "") {
      const failed = t.link.buf;
      reset_candidate(t.link);
      resolve_failed(t, failed);
      finish_ticks(t.link, t.line);
    }
  }

  export function feed(t: Turn, chunk: string): void {
    let rest = t.held + chunk;
    t.held = "";
    while (rest.length > 0) {
      if (/^[\r\n]/.test(rest)) {
        if (t.link.buf !== "") {
          Agy.flush_links(t);
        } else if (t.link.tick_run > 0) {
          finish_ticks(t.link, t.line);
        }
      }
      if (t.fence !== null && t.fence.quote > 0 && rest[0] !== "\n" && rest[0] !== "\r" && !quote_prefix_ok(t.line + rest[0], t.fence.quote)) {
        t.fence = null;
        t.link.ticks = 0;
        t.link.tick_run = 0;
        t.link.tick_line = "same";
        t.link.bs_odd = false;
        t.link.after_bang = false;
        reset_dest(t.link);
      }
      const starts_nl = rest[0] === "\n" || rest[0] === "\r";
      const has_cur = t.line !== "" || t.link.buf !== "";
      const can_hold = t.fence === null && (
        !has_cur
          ? Agy.may_be_quota_tail(rest)
          : starts_nl && fence_open(t.line) === null && Agy.may_be_quota_tail(rest)
      );
      if (can_hold) {
        t.held = rest;
        return;
      }
      if (t.fence !== null || starts_nl) {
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
  // the chat once thinking finishes (#206, #382)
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
    const text = t.words.trim();
    const raw_trim = t.raw_trim;
    t.words = "";
    t.line = "";
    t.fence = null;
    t.link = link_filter();
    t.raw_len = 0;
    t.raw_trim = 0;
    if (text !== "") {
      t.replies.push(text);
      t.on({ $: "Entry", kind: "reply", text });
      t.fresh();
    }
    const after = t.ask.context?.at() ?? t.step_at;
    const pending = t.pending_used;
    t.pending_used = null;
    t.step_streamed = false;
    if (pending !== null && raw_trim <= pending.len) {
      Agy.record_used(t, pending.used, after);
    }
  }

  export function release_held(t: Turn): void {
    if (t.held !== "") {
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
  }

  // what a session update shows: replies and thoughts as they stream (#206,
  // #382), searches and Ki's tool calls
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
          if (t.ask.talk !== true) {
            t.ask.used?.(used);
          } else if (t.step_streamed) {
            t.pending_used = { used, len: t.raw_len + t.held.length };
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
          if (t.quota === null) {
            t.quota = meta;
          } else if (meta !== null) {
            for (const src of meta.sources) {
              if (!t.quota.sources.includes(src)) {
                t.quota.sources.push(src);
              }
            }
          }
          t.quota_say += text;
          return;
        }
        Agy.feed(t, text);
        return;
      }
      case "agent_thought_chunk": {
        if (t.words !== "" || t.held !== "" || t.link.buf !== "") {
          Agy.release_held(t);
          Agy.flush(t);
          Agy.reset_step(t, true);
        }
        if (!t.thought) {
          t.thought = true;
          t.emit("mind", "", true);
        }
        const text = text_of(get(content, "text"));
        t.mind += text;
        t.emit("mind", text);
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
