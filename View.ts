import type { Again, Kind, Parked, Provider } from "./AskAI.ts";
import * as Call from "./Call.ts";
import * as Md from "./Md.ts";
import { type Catalog, type Efforts, type Modality, type Move, Pick, type Profile } from "./Pick.ts";
import { WHO } from "./Theme.ts";
import type { Timer } from "./Timer.ts";
import type { Bg, Job } from "./Machine.ts";
import { rec } from "./Json.ts";

// the pages [id, id + n) of the chat, a part of the memory tree by its
// ref (id+n of the tree's leaves) when it holds that ref
export type Part = [number, number, string?];

// pages: a message split in memory comes whole, under its first page's id
// (#151); echo: a tool call's result, logged in the call's message (#188);
// mind: the reasoning that came before it (#204); cmds: skills invoked
// anywhere in the message (#203, #238)
export type Stub = { name?: string; head?: string; device?: string; has_echo?: true; failed?: true; bg?: string };

export type Entry = { kind: Kind; text: string; echo?: string; date?: string; images?: string[]; media?: string[]; of?: string; tool?: string; from?: string; pages?: number; mind?: string; cmds?: string[]; stub?: Stub };

export type Queued = { kind: Kind; text: string; from?: string };

// hop and from: another agent's message, the hop it is on and whose it is;
// origin: the chat its chain of messages started in
export type Pending = Queued & { images: string[]; act?: string; hop?: number; origin?: string; lead?: number; cmds?: string[]; starter?: "go-on" | "restarted" | "compacted" };

type Of = { tool: string; apart: boolean };

type Node = { text: string; when?: string };

// of: a tool call's id, while it waits for its result; at: the vendor's
// output item it streams, by its id, done once that item ended (#205)
export type Live = { kind: Kind; text: string; of?: string; at?: At };

export type At = { item: string; done?: boolean };

// an agent as the chat list shows it: last, its last message's gist
export type Mate = { id: string; name: string; about: string; picture: string; unread: number; last: string; busy: boolean; archived: number; parent: string | null; ord: number; temp: boolean };

export type Progress = { done: number; total: number; why: string | null; msgs: number; open: number[] };

const PACE = 1e-4;

export const SUMMARIES = "summaries";
export type Wait = string;

export type Sums = { done: number; total: number };

type Turning = {
  busy      : boolean;
  wait      : Wait;
  sums      : Sums | null;
  again     : Again | null;
  importing : Progress | null;
};

type ByRun = {
  limit     : Parked | null;
  queue     : Queued[];
  sent      : number[];
};

type Offered = {
  pick            : Pick | null;
  providers       : Provider[];
  provider_names? : Record<Provider, string>;
  profiles?       : Profile[];
  catalog         : Catalog;
  efforts?        : Efforts;
};

type ChatSet = {
  timers      : Timer[];
  mcp         : Plug[];
  talk        : Talk | null;
  bg          : BgJob[];
  draft       : string;
  draft_rev   : number;
  recording   : string[];
  transcribing: boolean;
};

type ServerSays = {
  agent?    : string;
  voice?    : boolean;
  tts?      : boolean;
  tts_max?  : number;
  tts_key?      : string;
  tts_speed?    : number;
  tts_speed_own?: boolean;
  build?    : string;
  skills?   : Slash[];
};

type State = Turning & ByRun & Offered & ChatSet & ServerSays;

export type Talk = { talk: boolean; from?: number; used: number; tokens: number; input: number; model: string; guess: boolean };

export type Plug = { name: string; on: boolean };

// what the composer's / list offers (#203): a skill on the devices open
// now; hint: its argument-hint
export type Slash = { name: string; about: string; hint?: string };

// a shell call's command that outlasted its call and still runs on its
// device, as job id (#198)
export type BgJob = { device: string; id: string };

// its call's result says so (Machine.ts)
export const MOVED = "(moved to the background after ";
const MOVED_AS = new RegExp("\\" + MOVED + "\\d+ s as job (\\w+), pid ", "g");

export function moved_job(text: string): string | undefined {
  return [...text.matchAll(MOVED_AS)].at(-1)?.[1];
}

// what the view holds of one agent's chat
const CHAT = ["busy", "wait", "importing", "limit", "queue", "sent", "sums", "again", "timers", "talk", "bg", "draft", "draft_rev", "recording", "transcribing", "pick", "mcp", "tts_key", "tts_speed", "tts_speed_own", "parts", "turn", "nodes", "whole", "firsts", "open", "kids", "live", "minds", "asides"] as const;
type Chat = { [K in (typeof CHAT)[number]]: View[K] };

// agent: the agent whose chat is wanted; on: whose chat the server sends
// the link now, as its last state said ("" before its first); held: whose
// chat the view holds, "" for none yet, kept over a reconnect (#114); kept:
// the one it held before the last switch, shown again on a switch back
export type View = Omit<State, "tts_key" | "tts_speed" | "tts_speed_own"> & {
  tts_key      : string | undefined;
  tts_speed    : number | undefined;
  tts_speed_own: boolean;
  agent : string;
  on    : string;
  held  : string;
  kept  : Map<string, Chat>;
  synced: Set<string>;
  seed  : string;
  team  : Mate[];
  parts : Part[];
  turn  : number;
  nodes : Map<string, Node>;
  whole : Map<number, Entry>;
  firsts: Map<number, number>;
  open  : Map<string, boolean>;
  kids  : Map<string, Part[]>;
  live  : Live[];
  minds : Map<number, string[]>;
  asides: Map<number, Aside[]>;
  dims  : Map<string, Dims>;
  dims_gen: number;
  notes : string[];
  refused : { text: string; old: boolean } | null;
  tab   : string;
  out   : Post[];
  ws    : WebSocket | null;
  up    : boolean;
  down  : number;
  tries : number;
  woke  : number;
  retry : ReturnType<typeof setTimeout> | null;
  flush : () => void;
  wake  : () => void;
  freeze: () => void;
  reopen: () => void;
};

// an app note or unclaimed thinking stored beside the tree by the message it
// came before (#223, #277)
export type Dims = [number, number];

export type Aside = { kind: "note" | "mind"; text: string };

// notes: side records (app notes and unclaimed thinking), by the message they
// came before (#223, #277)
type Pack = { nodes?: Record<string, Node>; whole?: Record<string, Entry>; notes?: Record<string, Aside[]>; dims?: Record<string, Dims> };

export type Server =
  | ({ $: "know" } & Pack)
  | { $: "view"; parts: Part[]; turn: number }
  | { $: "zoom"; ref: string; parts: Part[] }
  | ({ $: "entry"; id?: number; sent?: boolean; dims?: Record<string, Dims> } & Entry)
  | { $: "delta"; kind: Kind; text: string; fresh?: boolean; at?: At }
  | { $: "live"; live: Live[]; dims?: Record<string, Dims> }
  | ({ $: "state"; replaced?: string } & State)
  | { $: "draft"; agent?: string; text: string; rev: number; by?: string; caret?: number }
  | { $: "note"; text: string }
  | { $: "team"; agents: Mate[] }
  | { $: "error"; text: string; build?: string; wire?: number }
  | ({ $: "ack"; id: string } & Answer)
  | { $: "jobs"; ids: string[] }
  | { $: "job"; id: string; job: Job };

// picked: skills the composer picked from the / list, though the list may
// have lost one since (#203, #238)
export type Sent = { text: string; images?: Blob[]; picked?: string[] };

export type Answer = { error?: string; status?: number; text?: string; going?: boolean };
type Upload = BodyInit | AsyncIterable<string>;
type Body   = () => Upload | Promise<Upload>;

export type Client =
  | { $: "say"; sizes: number[]; body: Body; cmd?: string }
  | { $: "import"; body: Body; agent: string }
  | { $: "voice"; type: string; body: Body; agent: string; at?: number; rev?: number; tab?: string; send?: boolean }
  | { $: "draft"; text: string; agent: string }
  | { $: "recording"; on: boolean; agent: string }
  | { $: "stop" }
  | { $: "go"; on: boolean }
  | { $: "pick"; to: Pick; move?: Move }
  | { $: "mcp"; name: string; on: boolean }
  | { $: "talk"; on: boolean }
  | { $: "out"; job: string; out: object }
  | { $: "out_part"; job: string; part: number; parts: number; data: string }
  | { $: "done"; agent: string; text: string }
  | { $: "running"; jobs: Bg[] }
  | { $: "unschedule"; id: string }
  | { $: "zoom"; ref: string }
  | { $: "entries"; ids: number[] }
  | { $: "open"; agent: string; warm?: boolean };

type Post = { msg: Client & { id: string; agent: string }; ws: WebSocket | null; done: (a: Answer) => void; said: string };

export type Link = {
  open : (query: string) => WebSocket;
  post : (path: string, body: Upload) => Promise<Response>;
  hear : (msg: Server) => void;
  lost : (up: boolean) => void;
};

export type Act =
  | ({ $: "Send" } & Sent)
  | { $: "Move"; move: Move; to: string }
  | { $: "Open"; ref: string }
  | { $: "Shut"; ref: string }
  | { $: "Unschedule"; id: string }
  | { $: "Plug"; name: string }
  | { $: "Talk"; on: boolean }

type JobMeta = { meta: string; cmd?: string; of: string; qof?: string };

export type Row =
  | { $: "Sum"; id: number; ref: string; level: number | null; meta: string; text: string; full: string; rows: Row[] | null }
  | { $: "Msg"; id: number | null; kind: Kind; who: string; text: string; body: Md.Block[]; call: Call.Call | null; images: string[]; media?: string[]; queued?: boolean; from?: string; of?: string; writing?: true; cmds?: string[]; stub?: Stub }
  | { $: "Line"; id: number | null; call: Call.Call; echo: string | null; rows: Row[]; phase?: Phase; stub_ids?: number[]; failed?: true; bg?: string; job?: JobMeta; queued?: true }
  | { $: "Work"; key: string; rows: Row[]; live: boolean; active: Extract<Row, { $: "Line" }> | null; tools: number; failed: boolean; secs?: number }
  | { $: "Cap"; text: string }

// a tool call while it's written, then while it runs (#129)
type Phase = "typing" | "running";

export type Knob = { text: string; move: Move; hint: string; choices: Choice[] };

export type Choice = { text: string; to: string; move: Move; here: boolean; provider: string | null };

export const TURN = "the main turn";

export const WIRE = 18;

export const PING  = 10000;
export const RETRY = 1000;
export const SLOW  = 30000;
export const TICK  = "+";
export const QUIT  = 4000;

export const ACTIVE   = "active";
export const FOCUSED  = "focused";
export const IDLE     = "idle";
export const USE_PING = 20000;

export const FRAME = 2 ** 22;
export const ENTRIES_MAX = 64;

export const HINT = "Message Ki";

// a browser's sign-in, on the app's page and the server's own
export const SIGN_IN = "This Ki server is private. On the computer it runs on, run <code>ki serve login</code> and type the code it prints here.";
// to: the path of this server the browser goes to once signed in
export function sign_in_form(to: string): string {
  const value = to.replace(/[&<>"]/g, (c) => "&#" + c.charCodeAt(0) + ";");
  return `<form class="code" method="post" action="/auth"><input type="hidden" name="to" value="${value}"><input name="code" inputmode="numeric" autocomplete="one-time-code" autofocus aria-label="Sign-in code"><button type="submit">Sign in</button></form>`;
}

const WAIT = "compressing…";
const SUMS = "compressing earlier messages…";

const UNSENT = "Sends once connected.";
const OLDER  = "This ki is older than the server: run `ki update`.";
const NEWER  = "The server runs an older ki than this one: run `ki update` there. Trying again every " + SLOW / 1000 + " s.";

const MARKS: Array<[string, number, string]> = [
  ["image/png", 0, "\x89PNG"],
  ["image/jpeg", 0, "\xFF\xD8\xFF"],
  ["image/gif", 0, "GIF8"],
  ["image/webp", 8, "WEBP"],
];
export const HEAD       = 12;
export const MEDIA_HEAD = 16384;
export const IMAGES     = "Images are png, jpeg, gif or webp.";

export type MediaInfo = { kind: Modality; type: string; ext: string };

export type MediaSpec = MediaInfo & {
  exts        : readonly string[];
  openrouter? : { format?: string; mime?: string };
  agy?        : boolean;
  codex?      : boolean;
};

const MEDIA_SPECS: readonly MediaSpec[] = [
  { kind: "video", type: "video/mp4",       ext: "mp4",  exts: ["mp4", "m4v"],   openrouter: { mime: "video/mp4" },  agy: true },
  { kind: "video", type: "video/webm",      ext: "webm", exts: ["webm"],         openrouter: { mime: "video/webm" }, agy: true },
  { kind: "video", type: "video/mpeg",      ext: "mpeg", exts: ["mpeg", "mpg"],  openrouter: { mime: "video/mpeg" } },
  { kind: "video", type: "video/quicktime", ext: "mov",  exts: ["mov"],          openrouter: { mime: "video/mov" } },
  { kind: "audio", type: "audio/wav",       ext: "wav",  exts: ["wav"],          openrouter: { format: "wav" },      agy: true, codex: true },
  { kind: "audio", type: "audio/mpeg",      ext: "mp3",  exts: ["mp3"],          openrouter: { format: "mp3" },      agy: true, codex: true },
  { kind: "audio", type: "audio/ogg",       ext: "ogg",  exts: ["ogg", "oga"],                                       agy: true, codex: true },
  { kind: "audio", type: "audio/mp4",       ext: "m4a",  exts: ["m4a"],                                              agy: true, codex: true },
  { kind: "audio", type: "audio/webm",      ext: "webm", exts: ["weba"],                                                        codex: true },
  { kind: "file",  type: "application/pdf", ext: "pdf",  exts: ["pdf"],          openrouter: {},                     agy: true },
];

const MEDIA_BY_TYPE: ReadonlyMap<string, MediaSpec> = new Map(MEDIA_SPECS.map((m) => [m.type, m]));
const MEDIA_BY_EXT: ReadonlyMap<string, MediaSpec> = new Map(MEDIA_SPECS.flatMap((m) => m.exts.map((ext) => [ext, m] as const)));

const MP4_BRANDS = new Set([
  "mp41", "mp42", "isom", "iso2", "iso3", "iso4", "iso5", "iso6",
  "avc1", "mp4v", "M4V ", "3gp4", "3gp5", "3gp6", "3gp7", "3g2a",
  "dash", "f4v ", "msnv", "mmp4",
]);

export function media_by_type(type: string): MediaSpec | undefined {
  return MEDIA_BY_TYPE.get(type);
}

export function media_by_ext(ext: string): MediaSpec | undefined {
  return MEDIA_BY_EXT.get(ext.toLowerCase());
}

export function openrouter_media(modalities: readonly Modality[]): MediaSpec[] {
  return MEDIA_SPECS.filter((m) => m.openrouter !== undefined && modalities.includes(m.kind));
}

export function agy_media(modalities: readonly Modality[]): MediaSpec[] {
  return MEDIA_SPECS.filter((m) => m.agy === true && modalities.includes(m.kind));
}

export function codex_media(modalities: readonly Modality[]): MediaSpec[] {
  return MEDIA_SPECS.filter((m) => m.codex === true && modalities.includes(m.kind));
}

export function media_resolve(type: string, accept: readonly string[]): MediaSpec | undefined {
  const spec = MEDIA_BY_TYPE.get(type);
  if (spec === undefined) {
    return undefined;
  }
  if (accept.includes(spec.type)) {
    return spec;
  }
  if (spec.type === "audio/webm" && accept.includes("video/webm")) {
    return MEDIA_BY_TYPE.get("video/webm");
  }
  return undefined;
}

const DETECT_PREFIX = 128;

export const EBML_ID          = 0x1a45dfa3;
const        EBML_DOCTYPE     = 0x4282;
export const EBML_SEGMENT     = 0x18538067;
export const EBML_TRACKS      = 0x1654ae6b;
const        EBML_TRACK_ENTRY = 0xae;
const        EBML_TRACK_TYPE  = 0x83;
const        EBML_VIDEO       = 0xe0;
const        EBML_PIX_W       = 0xb0;
const        EBML_PIX_H       = 0xba;
const        EBML_DISP_W      = 0x54b0;
const        EBML_DISP_H      = 0x54ba;
const        EBML_DISP_UNIT   = 0x54b2;
export const EBML_CLUSTER     = 0x1f43b675;
export const WEBM_MAX_STEPS   = 64;
export const WEBM_MAX_READ    = 64 * 1024;

export type WebmResult = "not-webm" | "audio" | "video" | "unknown";

export function ebml_vint(buf: Uint8Array, pos: number, limit: number, keep_marker: boolean): { value: number; next: number; unknown: boolean } | null {
  if (pos >= limit) {
    return null;
  }
  const first = buf[pos];
  if (first === 0) {
    return null;
  }
  let mask = 0x80;
  let len = 1;
  while (len <= 8 && (first & mask) === 0) {
    mask >>= 1;
    len += 1;
  }
  if (len > 8 || pos + len > limit || (keep_marker && len > 4)) {
    return null;
  }
  let value = keep_marker ? first : first & (mask - 1);
  let all_ones = !keep_marker && value === mask - 1;
  for (let k = 1; k < len; k++) {
    const byte = buf[pos + k];
    value = value * 256 + byte;
    if (byte !== 0xff) {
      all_ones = false;
    }
  }
  const unknown = !keep_marker && all_ones;
  if (!unknown && !Number.isSafeInteger(value)) {
    return null;
  }
  return { value, next: pos + len, unknown };
}

export function ebml_is_webm(buf: Uint8Array): { ok: true; next: number } | { ok: false } {
  const ebml_id = ebml_vint(buf, 0, buf.length, true);
  if (ebml_id === null || ebml_id.value !== EBML_ID) {
    return { ok: false };
  }
  const ebml_size = ebml_vint(buf, ebml_id.next, buf.length, false);
  if (ebml_size === null || ebml_size.unknown) {
    return { ok: false };
  }
  const end = ebml_size.next + ebml_size.value;
  if (end > buf.length) {
    return { ok: false };
  }
  let doc: string | null = null;
  let pos = ebml_size.next;
  while (pos < end) {
    const cid = ebml_vint(buf, pos, end, true);
    const csize = cid === null ? null : ebml_vint(buf, cid.next, end, false);
    if (cid === null || csize === null || csize.unknown || csize.next + csize.value > end) {
      return { ok: false };
    }
    if (cid.value === EBML_DOCTYPE) {
      let d_end = csize.next + csize.value;
      while (d_end > csize.next && buf[d_end - 1] === 0) {
        d_end -= 1;
      }
      doc = String.fromCharCode(...buf.subarray(csize.next, d_end));
    }
    pos = csize.next + csize.value;
  }
  return doc === "webm" ? { ok: true, next: end } : { ok: false };
}

export function ebml_tracks_kind(buf: Uint8Array, start: number, end: number, complete_outer: boolean): "audio" | "video" | "unknown" {
  let complete = complete_outer;
  let has_video = false;
  let has_audio = false;
  let tpos = start;
  while (tpos < end) {
    const tid = ebml_vint(buf, tpos, end, true);
    const tsize = tid === null ? null : ebml_vint(buf, tid.next, end, false);
    if (tid === null || tsize === null || tsize.unknown || tsize.next + tsize.value > end) {
      complete = false;
      break;
    }
    const entry_end = tsize.next + tsize.value;
    if (tid.value === EBML_TRACK_ENTRY) {
      let epos = tsize.next;
      let saw_type = false;
      while (epos < entry_end) {
        const fid = ebml_vint(buf, epos, entry_end, true);
        const fsize = fid === null ? null : ebml_vint(buf, fid.next, entry_end, false);
        if (fid === null || fsize === null || fsize.unknown || fsize.next + fsize.value > entry_end) {
          complete = false;
          break;
        }
        if (fid.value === EBML_TRACK_TYPE) {
          if (fsize.value < 1 || fsize.value > 4) {
            complete = false;
          } else {
            saw_type = true;
            let tt = 0;
            for (let k = 0; k < fsize.value; k++) {
              tt = tt * 256 + buf[fsize.next + k];
            }
            if (tt === 1) {
              has_video = true;
            } else if (tt === 2) {
              has_audio = true;
            }
          }
        }
        epos = fsize.next + fsize.value;
      }
      if (!saw_type) {
        complete = false;
      }
    }
    tpos = entry_end;
  }
  return has_video ? "video" : has_audio && complete ? "audio" : "unknown";
}

function ebml_uint(buf: Uint8Array, pos: number, len: number): number {
  let n = 0;
  for (let k = 0; k < len; k++) {
    n = n * 256 + buf[pos + k];
  }
  return n;
}

export function ebml_tracks_dims(buf: Uint8Array, pos: number, end: number): Dims | null {
  let tpos = pos;
  while (tpos < end) {
    const tid = ebml_vint(buf, tpos, end, true);
    const tsize = tid === null ? null : ebml_vint(buf, tid.next, end, false);
    if (tid === null || tsize === null || tsize.unknown) {
      break;
    }
    const entry_end = Math.min(end, tsize.next + tsize.value);
    if (tid.value === EBML_TRACK_ENTRY) {
      let epos = tsize.next;
      let track_type = 0;
      let dims: Dims | null = null;
      while (epos < entry_end) {
        const fid = ebml_vint(buf, epos, entry_end, true);
        const fsize = fid === null ? null : ebml_vint(buf, fid.next, entry_end, false);
        if (fid === null || fsize === null || fsize.unknown || fsize.next + fsize.value > entry_end) {
          break;
        }
        if (fid.value === EBML_TRACK_TYPE && fsize.value >= 1 && fsize.value <= 4) {
          track_type = ebml_uint(buf, fsize.next, fsize.value);
        } else if (fid.value === EBML_VIDEO) {
          let vpos = fsize.next;
          const vend = fsize.next + fsize.value;
          let pw = 0, ph = 0, dw = 0, dh = 0, unit = 0;
          while (vpos < vend) {
            const vid = ebml_vint(buf, vpos, vend, true);
            const vsize = vid === null ? null : ebml_vint(buf, vid.next, vend, false);
            if (vid === null || vsize === null || vsize.unknown || vsize.next + vsize.value > vend) {
              break;
            }
            if (vsize.value >= 1 && vsize.value <= 4) {
              const val = ebml_uint(buf, vsize.next, vsize.value);
              if (vid.value === EBML_PIX_W) pw = val;
              else if (vid.value === EBML_PIX_H) ph = val;
              else if (vid.value === EBML_DISP_W) dw = val;
              else if (vid.value === EBML_DISP_H) dh = val;
              else if (vid.value === EBML_DISP_UNIT) unit = val;
            }
            vpos = vsize.next + vsize.value;
          }
          if (unit === 0 && dw > 0 && dh > 0) {
            dims = [dw, dh];
          } else if (unit === 3 && dw > 0 && dh > 0 && pw > 0 && ph > 0) {
            dims = [Math.round(ph * dw / dh), ph];
          } else if (pw > 0 && ph > 0) {
            dims = [pw, ph];
          }
        }
        epos = fsize.next + fsize.value;
      }
      if (dims !== null && (track_type === 1 || track_type === 0)) {
        return dims;
      }
    }
    tpos = entry_end;
  }
  return null;
}

function webm_classify(buf: Uint8Array): WebmResult {
  const hdr = ebml_is_webm(buf);
  if (!hdr.ok) {
    return "not-webm";
  }
  let pos = hdr.next;
  let seg_end = -1;
  let steps = 0;
  while (pos < buf.length && steps < WEBM_MAX_STEPS) {
    steps += 1;
    const id = ebml_vint(buf, pos, buf.length, true);
    const size = id === null ? null : ebml_vint(buf, id.next, buf.length, false);
    if (id === null || size === null) {
      return "unknown";
    }
    if (id.value === EBML_SEGMENT) {
      pos = size.next;
      seg_end = size.unknown ? buf.length : Math.min(buf.length, size.next + size.value);
      break;
    }
    if (size.unknown) {
      return "unknown";
    }
    pos = size.next + size.value;
  }
  if (seg_end < 0) {
    return "unknown";
  }
  while (pos < seg_end && steps < WEBM_MAX_STEPS) {
    steps += 1;
    const id = ebml_vint(buf, pos, seg_end, true);
    const size = id === null ? null : ebml_vint(buf, id.next, seg_end, false);
    if (id === null || size === null) {
      return "unknown";
    }
    if (id.value === EBML_TRACKS) {
      const complete = !size.unknown && size.next + size.value <= seg_end;
      const tracks_end = size.unknown ? seg_end : Math.min(seg_end, size.next + size.value);
      return ebml_tracks_kind(buf, size.next, tracks_end, complete);
    }
    if (id.value === EBML_CLUSTER || size.unknown) {
      return "unknown";
    }
    pos = size.next + size.value;
  }
  return "unknown";
}

function mime_kind(type: string): Modality | null {
  return MEDIA_BY_TYPE.get(type)?.kind ?? (type === "application/pdf" ? "file" : type.startsWith("video/") ? "video" : type.startsWith("audio/") ? "audio" : null);
}

export function media_detect(head: Uint8Array, file: string): MediaInfo | null {
  const text = String.fromCharCode(...head.subarray(0, DETECT_PREFIX));
  const dot = file.lastIndexOf(".");
  const ext = dot < 0 ? "" : file.slice(dot + 1).toLowerCase();
  if (text.startsWith("%PDF-")) {
    return { kind: "file", type: "application/pdf", ext: "pdf" };
  }
  if (text.startsWith("RIFF") && text.slice(8, 12) === "WAVE") {
    return { kind: "audio", type: "audio/wav", ext: "wav" };
  }
  if (text.startsWith("OggS")) {
    return { kind: "audio", type: "audio/ogg", ext: "ogg" };
  }
  if (text.startsWith("fLaC")) {
    return { kind: "audio", type: "audio/flac", ext: "flac" };
  }
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
    const kind = webm_classify(head);
    if (kind === "not-webm") {
      return null;
    }
    return kind === "audio" ? { kind: "audio", type: "audio/webm", ext: "webm" } : { kind: "video", type: "video/webm", ext: "webm" };
  }
  if (head.length >= 12 && text.slice(4, 8) === "ftyp") {
    const brand = text.slice(8, 12);
    if (brand === "qt  ") {
      return { kind: "video", type: "video/quicktime", ext: "mov" };
    }
    if (brand === "M4A " || brand === "M4B ") {
      return { kind: "audio", type: "audio/mp4", ext: "m4a" };
    }
    if (MP4_BRANDS.has(brand)) {
      if (ext === "mov") {
        return { kind: "video", type: "video/quicktime", ext: "mov" };
      }
      if (ext === "m4a") {
        return { kind: "audio", type: "audio/mp4", ext: "m4a" };
      }
      return { kind: "video", type: "video/mp4", ext: "mp4" };
    }
    return null;
  }
  if (text.startsWith("ID3") || (head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0 && (head[1] & 0x06) === 0x02 && (head[1] & 0x18) !== 0x08)) {
    return { kind: "audio", type: "audio/mpeg", ext: "mp3" };
  }
  if (head.length >= 4 && head[0] === 0x00 && head[1] === 0x00 && head[2] === 0x01 && (head[3] === 0xba || head[3] === 0xb3)) {
    return { kind: "video", type: "video/mpeg", ext: "mpeg" };
  }
  return null;
}

export function media_unsupported(kind: Modality, type: string, accept: string[], route: string): string {
  const same = accept.filter((t) => mime_kind(t) === kind);
  if (same.length > 0) {
    const list = same.map((t) => MEDIA_BY_TYPE.get(t)?.ext ?? t).join(", ");
    const how = kind === "video" ? "Convert it with ffmpeg via shell, or extract frames with ffmpeg and inspect them with view_media." : "Convert it via shell (e.g. ffmpeg) or inspect/transcribe it via shell.";
    return "The active model (" + route + ") does not accept " + type + " natively (supported " + kind + ": " + list + "). " + how;
  }
  if (kind === "video") {
    return "The active model (" + route + ") does not accept video natively. Inspect it via shell instead (e.g. extract frames with ffmpeg and inspect them with view_media).";
  }
  if (kind === "audio") {
    return "The active model (" + route + ") does not accept audio natively. Inspect or transcribe it via shell instead.";
  }
  return "The active model (" + route + ") does not accept PDF files natively. Extract text or render pages via shell instead (e.g. pdftotext or pdftoppm + view_media).";
}

export function bytes_label(n: number): string {
  return n >= 2 ** 20 ? (n / 2 ** 20).toFixed(1) + " MiB" : n >= 1024 ? (n / 1024).toFixed(1) + " KiB" : n + " B";
}

export function bytes_over(actual: number, limit: number): string {
  const a = bytes_label(actual);
  return a === bytes_label(limit) ? a + " (" + actual.toLocaleString("en-US") + " bytes)" : a;
}

export const MEDIA = Md.MEDIA;
const MEDIA_AS = Md.MEDIA_AS;

export const STORED = /^[0-9a-f]{16}\.([a-z0-9]{1,10})$/;

const MEDIA_REF = /\/(?:media|image)\/(?:[a-z0-9]{1,16}\/)?[0-9a-f]{16}\.[a-z0-9]{1,10}/g;

export function media_kind(url: string): string | null {
  const m = /^\/(?:media|image)\/(?:[a-z0-9]{1,16}\/)?[0-9a-f]{16}\.([a-z0-9]{1,10})$/.exec(url);
  return m === null ? null : ext_kind(m[1]);
}

export function media_refs(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(MEDIA_REF)) {
    const kind = media_kind(m[0]);
    if (kind === "image" || kind === "video") {
      out.push(m[0]);
    }
  }
  return out;
}

export function ext_kind(ext: string): string | null {
  const type = MEDIA.get(ext);
  return type === undefined ? null : type === "text/html" ? "html" : type.split("/")[0];
}

const STORE_URL = /^(\/media\/(?:[a-z0-9]{1,16}\/)?([0-9a-f]{16}\.([a-z0-9]{1,10})))(?:\?name=([A-Za-z0-9._~%-]+))?$/;

export type StoreUrl = { file: string; ext: string; name: string };

export function media_name(raw: string): string {
  const clean = raw.replace(/^.*[/\\]/, "").replace(/[\x00-\x1f\x7f]/g, "").trim();
  return clean === "." || clean === ".." ? "" : clean;
}

export function media_query_name(name: string): string {
  return encodeURIComponent(name).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

export function media_url(raw: string): { path: string; name: string } | null {
  const hash = raw.indexOf("#");
  const clean = hash >= 0 ? raw.slice(0, hash) : raw;
  const q = clean.indexOf("?");
  const pathname = q >= 0 ? clean.slice(0, q) : clean;
  const query = q >= 0 ? clean.slice(q + 1) : "";
  const m = /^\/(?:media|image)\/(?:[a-z0-9]{1,16}\/)?([^/?#\\]+)$/.exec(pathname);
  if (m === null || !STORED.test(m[1])) {
    return null;
  }
  const base = m[1];
  let qname = "";
  if (query !== "") {
    const raw_name = new URLSearchParams(query).get("name");
    if (raw_name !== null) {
      if (raw_name.includes("/") || raw_name.includes("\\") || raw_name === "." || raw_name === ".." || /[\x00-\x1f\x7f]/.test(raw_name)) {
        return null;
      }
      qname = media_name(raw_name);
    }
  }
  return { path: pathname, name: qname || base };
}

export function store_file(url: string): StoreUrl | null {
  const m = STORE_URL.exec(url);
  if (m === null || media_kind(m[1]) !== null) {
    return null;
  }
  let raw = "";
  if (m[4] !== undefined) {
    try {
      raw = decodeURIComponent(m[4]);
    } catch {}
  }
  return { file: m[2], ext: m[3], name: media_name(raw) };
}

export function store_name(store: StoreUrl, label: string): string {
  if (store.name !== "") {
    return store.name;
  }
  const clean = label.trim();
  if (clean === "") {
    return store.file;
  }
  return clean.toLowerCase().endsWith("." + store.ext.toLowerCase()) ? clean : clean + "." + store.ext;
}

export function media_ext(file: string): string {
  const dot = file.lastIndexOf(".");
  const ext = dot < 0 ? "" : file.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10);
  return MEDIA_AS.get(ext) ?? ext;
}

export function size_show(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"];
  const k = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log(Math.max(bytes, 1)) / Math.log(1024))));
  const n = bytes / 1024 ** k;
  return (k === 0 ? String(bytes) : n >= 100 ? n.toFixed(0) : n.toFixed(1)) + " " + units[k];
}

export const FIT    = 1568;
export const PIXELS = 2 ** 28;


function Cap(text: string): Row {
  return { $: "Cap", text };
}

export const TOKEN = 3;

export function talk_percent(talk: Talk): number {
  return Math.min(100, Math.max(0, Math.ceil(talk.used * 100)));
}

export function view_new(agent: string): View {
  return {
    agent     : agent,
    on        : "",
    team      : [],
    busy      : false,
    wait      : "",
    pick      : null,
    providers : [],
    catalog   : {},
    importing : null,
    limit     : null,
    queue     : [],
    sent      : [],
    sums      : null,
    again     : null,
    timers    : [],
    mcp       : [],
    tts_key   : undefined,
    tts_speed : undefined,
    tts_speed_own: false,
    talk      : null,
    bg        : [],
    draft     : "",
    draft_rev : 0,
    recording : [],
    transcribing: false,
    held      : "",
    kept      : new Map(),
    synced    : new Set(),
    seed      : "",
    parts     : [],
    turn      : Infinity,
    nodes     : new Map(),
    whole     : new Map(),
    firsts    : new Map(),
    open      : new Map(),
    kids      : new Map(),
    live      : [],
    minds     : new Map(),
    asides    : new Map(),
    dims      : new Map(),
    dims_gen  : 0,
    notes     : [],
    refused   : null,
    tab       : uuid(),
    out       : [],
    ws        : null,
    up        : false,
    down      : Date.now(),
    tries     : 0,
    woke      : 0,
    retry     : null,
    flush     : () => {},
    wake      : () => {},
    freeze    : () => {},
    reopen    : () => {},
  };
}

// to another agent's chat: what the view holds of the one before goes at
// once (#178), kept for a switch back, and the server is asked for it: by
// a link that's up; a link on its way up opens again for it, and one down
// opens for it when it next tries
const KEPT_MAX = 12;

export function view_switch(v: View, agent: string): Client[] {
  if (v.agent === agent) {
    return [];
  }
  const warm = view_to(v, agent);
  if (v.up) {
    return [warm ? { $: "open", agent, warm: true } : { $: "open", agent }];
  }
  v.reopen();
  return [];
}

function view_to(v: View, agent: string): boolean {
  const back = v.kept.get(agent) ?? null;
  if (back !== null) {
    v.kept.delete(agent);
  }
  if (v.held !== "") {
    v.kept.delete(v.held);
    v.kept.set(v.held, Object.fromEntries(CHAT.map((k) => [k, v[k]])) as Chat);
    for (const old of v.kept.keys()) {
      if (v.kept.size <= KEPT_MAX) {
        break;
      }
      v.kept.delete(old);
      v.synced.delete(old);
    }
  }
  view_chat(v);
  Object.assign(v, back ?? {});
  [v.agent, v.held] = [agent, back === null ? "" : agent];
  // the open of a chat no longer wanted would take the link back to it
  v.out = v.out.filter((p) => p.msg.$ !== "open" && p.msg.$ !== "entries");
  return back !== null && v.synced.has(agent);
}

function view_chat(v: View): void {
  const fresh = view_new(v.agent);
  for (const k of CHAT) {
    Object.assign(v, { [k]: fresh[k] });
  }
}

const OWN = ["team", "ack", "error", "note", "jobs", "job"];

// a state says whose chat the server sends the link from now on (#178):
// what comes after it is the wanted chat's only when it is the wanted
// agent's. A link opens for the wanted chat: its first state is another's
// only when the server had no such agent (one deleted) and gave its own pick
export function view_hear(v: View, msg: Server): Client[] {
  if (msg.$ !== "state" || msg.agent === undefined) {
    return view_heard(v, msg);
  }
  const was = v.on;
  v.on = msg.agent;
  if (msg.agent !== v.agent && (was === "" || msg.replaced === v.agent)) {
    view_to(v, msg.agent);
  }
  if (msg.agent !== v.agent) {
    if (v.on !== "") {
      v.synced.delete(v.on);
    }
    return [];
  }
  if (msg.agent !== v.held) {
    view_chat(v);
    v.held = msg.agent;
  }
  return view_heard(v, msg);
}

function view_heard(v: View, msg: Server): Client[] {
  if (!OWN.includes(msg.$) && v.on !== v.agent) {
    if (v.on !== "") {
      v.synced.delete(v.on);
    }
    return [];
  }
  switch (msg.$) {
    case "team": {
      v.team = msg.agents;
      const alive = new Set(msg.agents.map((m) => m.id));
      for (const id of [...v.kept.keys()]) {
        if (!alive.has(id)) {
          v.kept.delete(id);
          v.synced.delete(id);
        }
      }
      return [];
    }
    case "know": {
      view_learn(v, msg);
      return [];
    }
    case "view": {
      v.parts = msg.parts;
      v.turn  = msg.turn;
      if (v.up && v.on === v.agent) {
        v.synced.add(v.agent);
      }
      return [];
    }
    case "zoom": {
      v.kids.set(msg.ref, msg.parts);
      return [];
    }
    case "jobs":
    case "job": {
      return [];
    }
    case "entry": {
      view_dims(v, msg.dims);
      view_entry(v, msg);
      return [];
    }
    case "delta": {
      live_push(v.live, msg.kind, msg.text, msg.fresh, msg.at);
      return [];
    }
    case "live": {
      view_dims(v, msg.dims);
      live_set(v.live, msg.live);
      return [];
    }
    case "state": {
      const { $, agent, replaced, ...state } = msg;
      Object.assign(v, state);
      if (msg.tts_key === undefined) {
        v.tts_key = undefined;
      }
      if (msg.tts_speed === undefined) {
        v.tts_speed = undefined;
      }
      if (msg.tts_speed_own === undefined) {
        v.tts_speed_own = false;
      }
      // what came live that no message kept, once the turn is done (#204)
      if (!v.busy) {
        v.minds.clear();
      }
      return [];
    }
    case "draft": {
      const target = msg.agent ?? v.on;
      if (target === v.agent) {
        if (msg.rev >= v.draft_rev) {
          v.draft = msg.text;
          v.draft_rev = msg.rev;
        }
      } else {
        const kept = v.kept.get(target);
        if (kept !== undefined && msg.rev >= kept.draft_rev) {
          kept.draft = msg.text;
          kept.draft_rev = msg.rev;
        }
      }
      return [];
    }
    case "note":
    case "error": {
      v.notes.push(msg.text);
      return [];
    }
    case "ack": {
      const post = v.out.find((p) => p.msg.id === msg.id);
      v.out = v.out.filter((p) => p !== post);
      post?.done(msg);
      // the server had no agent it was asked for (one deleted) and gave its
      // own pick, whose chat came while it wasn't wanted
      if (post?.msg.$ === "open" && post.msg.agent === v.agent && v.on !== v.agent) {
        view_to(v, v.on);
        return [{ $: "open", agent: v.agent }];
      }
      return [];
    }
    default: {
      return [];
    }
  }
}

// a copy of the chat the view holds, as the messages a link sends for it,
// its parts from the one at from on, the entry before them, and what
// streams in (#185)
export function view_copy(v: View, from: number, agent = v.agent): Server[] {
  const c: Chat | undefined = agent === v.agent ? v : v.kept.get(agent);
  if (c === undefined) {
    return [];
  }
  const parts = c.parts.filter(([id, n]) => id + n > from);
  const nodes: Record<string, Node> = {};
  const whole: Record<string, Entry> = {};
  const before = parts.length === 0 ? undefined : parts[0][0] - 1;
  for (const at of [...(before === undefined ? [] : [c.firsts.get(before) ?? before]), ...parts.flatMap(([id, n, ref]) => (ref === undefined && n === 1 ? [c.firsts.get(id) ?? id] : []))]) {
    const entry = c.whole.get(at);
    if (entry !== undefined) {
      whole[at] = entry;
    }
  }
  for (const [id, n, ref] of parts) {
    const key = ref ?? id + "+" + n;
    const node = c.nodes.get(key);
    if (node !== undefined) {
      nodes[key] = node;
    }
  }
  const last = parts.at(-1);
  const end = last === undefined ? 0 : last[0] + last[1];
  const notes = Object.fromEntries([...c.asides].flatMap(([at, items]) => {
    if (at !== end && !Object.hasOwn(whole, at)) {
      return [];
    }
    return items.length > 0 ? [[at, items]] : [];
  }));
  const dims = copy_dims(v.dims, agent, Object.values(whole), c.live);
  const { busy, wait, sums, again, importing, limit, queue, sent, pick, timers, mcp, talk, bg, draft, draft_rev, tts_key, tts_speed, tts_speed_own } = c;
  const { providers, provider_names, profiles, catalog, efforts, voice, tts, tts_max, skills } = v;
  const state = { busy, wait, sums, again, importing, limit, queue, sent, pick, providers, provider_names, profiles, catalog, efforts, timers, mcp, talk, bg, draft, draft_rev, recording: [], transcribing: false, voice, tts, tts_max, ...(tts_key === undefined ? {} : { tts_key }), ...(tts_speed === undefined ? {} : { tts_speed }), ...(tts_speed_own === undefined ? {} : { tts_speed_own }), skills };
  return [{ $: "state", agent, ...state }, { $: "know", nodes, whole, notes, ...(Object.keys(dims).length > 0 ? { dims } : {}) }, { $: "view", parts, turn: c.turn }, { $: "live", live: c.live }];
}

export function view_copy_ids(v: View, agent: string): number[] {
  const c: Chat | undefined = agent === v.agent ? (v.held === agent ? v : undefined) : v.kept.get(agent);
  return c === undefined ? [] : c.parts.map(([id]) => id);
}

function copy_dims(all: ReadonlyMap<string, Dims>, agent: string, entries: Entry[], live: Live[]): Record<string, Dims> {
  if (all.size === 0) {
    return {};
  }
  const out: Record<string, Dims> = {};
  const take = (url: string) => {
    const d = all.get(url);
    if (d !== undefined) {
      out[url] = d;
    }
  };
  for (const e of entries) {
    media_refs(e.text).forEach(take);
    if (e.echo !== undefined) {
      media_refs(e.echo).forEach(take);
    }
    e.media?.forEach(take);
    if (agent !== "") {
      e.images?.forEach((name) => take("/image/" + agent + "/" + name));
    }
  }
  for (const l of live) {
    media_refs(l.text).forEach(take);
  }
  return out;
}

// a copy of the wanted chat, or a page's first messages, while the view
// holds none of it: held as a link's chat is over a reconnect (#114), so
// the link's own replaces it in place (#185)
export function view_adopt(v: View, copy: Server[]): void {
  const made = view_new(v.agent);
  copy.forEach((msg) => view_hear(made, msg));
  v.team = v.team.length === 0 ? made.team : v.team;
  for (const [url, d] of made.dims) {
    view_dim(v, url, d[0], d[1]);
  }
  if (v.held !== "" || made.held !== v.agent) {
    return;
  }
  for (const k of [...CHAT, "providers", "provider_names", "profiles", "catalog", "efforts", "voice", "tts", "tts_max", "skills"] as const) {
    Object.assign(v, { [k]: made[k] });
  }
  v.held = v.agent;
}

export function view_act(v: View, act: Act): Client[] {
  switch (act.$) {
    case "Send": {
      const text   = act.text.trim();
      const images = act.images ?? [];
      if (text === "" && images.length === 0) {
        return view_stoppable(v) ? [{ $: "stop" }] : [];
      }
      const picked = new Set(act.picked ?? []);
      const skills = [...new Set(slash_tokens(text)
        .filter((n) => picked.has(n) || v.skills?.some((s) => s.name === n) === true))];
      const cmd = skills.length > 0 ? skills.join(" ") : undefined;
      const blob = new Blob([...images, text]);
      return [{ $: "say", sizes: images.map((b) => b.size), body: () => blob, ...(cmd === undefined ? {} : { cmd }) }];
    }
    case "Move": {
      const from = v.out.flatMap((p) => (p.msg.$ === "pick" && p.msg.agent === v.agent ? [p.msg.to] : [])).at(-1) ?? v.pick;
      if (from === null) {
        return [];
      }
      const to = Pick.move(from, act.move, v, act.to);
      if (act.move === "effort" && Pick.options(from, "effort", v).length === 0) {
        v.notes.push(from.model + " has no effort to set.");
        return [];
      }
      if (to === null) {
        const parts = Pick.options(from, act.move, v).map(([part]) => part);
        v.notes.push("No " + act.move + " " + act.to + (act.move === "effort" ? " on " + from.model : "") + "; one of: " + [...new Set(parts)].join(", ") + ".");
        return [];
      }
      return [{ $: "pick", to, move: act.move }];
    }
    case "Open": {
      v.open.set(act.ref, true);
      return [{ $: "zoom", ref: act.ref }];
    }
    case "Shut": {
      v.open.set(act.ref, false);
      return [];
    }
    case "Unschedule": {
      return [{ $: "unschedule", id: act.id }];
    }
    case "Talk": {
      return [{ $: "talk", on: act.on }];
    }
    case "Plug": {
      const asked = v.out.flatMap((p) => (p.msg.$ === "mcp" && p.msg.agent === v.agent && p.msg.name === act.name ? [p.msg.on] : [])).at(-1);
      const on = asked ?? v.mcp.find((p) => p.name === act.name)?.on;
      if (on === undefined) {
        const names = v.mcp.map((p) => p.name).join(", ");
        v.notes.push("No MCP server " + act.name + (names === "" ? "; none is set up." : "; one of: " + names + "."));
        return [];
      }
      return [{ $: "mcp", name: act.name, on: !on }];
    }
  }
}

function is_work_row(r: Row): boolean {
  if (r.$ === "Line") {
    return r.queued !== true;
  }
  if (r.$ === "Msg") {
    if (r.from !== undefined || r.queued === true) {
      return false;
    }
    return r.kind === "mind" || r.kind === "tool" || r.kind === "echo";
  }
  return false;
}

function row_id(r: Row): number | null {
  return r.$ === "Sum" || r.$ === "Msg" || r.$ === "Line" ? r.id : null;
}

function entry_ms(v: View, id: number | null): number {
  if (id === null) return Number.NaN;
  const d = v.whole.get(id)?.date;
  return d === undefined ? Number.NaN : Date.parse(d);
}

function work_secs(v: View, run: Row[], next: Row | undefined): number | undefined {
  let first = Number.NaN;
  let last = Number.NaN;
  const seen_ids = new Set<number>();
  const add = (id: number | null) => {
    if (id === null || seen_ids.has(id)) return;
    const t = entry_ms(v, id);
    if (Number.isFinite(t)) {
      seen_ids.add(id);
      if (!Number.isFinite(first) || t < first) first = t;
      if (!Number.isFinite(last) || t > last) last = t;
    }
  };
  for (const r of run) {
    if (r.$ === "Line") {
      add(r.id);
      for (const inner of r.rows) {
        add(row_id(inner));
      }
    } else if (r.$ === "Msg") {
      add(r.id);
    }
  }
  if (next !== undefined && next.$ === "Msg" && next.kind === "reply" && next.id !== null) {
    add(next.id);
  }
  if (seen_ids.size >= 2 && Number.isFinite(first) && Number.isFinite(last) && last >= first) {
    return Math.round((last - first) / 1000);
  }
  return undefined;
}

function make_work(v: View, key: string, run: Row[], live: boolean, next?: Row): Extract<Row, { $: "Work" }> {
  let tools = 0;
  let active: Extract<Row, { $: "Line" }> | null = null;
  let last_tool: Extract<Row, { $: "Line" }> | null = null;
  for (const r of run) {
    if (r.$ === "Line") {
      tools += 1;
      last_tool = r;
      if (live && (r.phase === "running" || r.phase === "typing")) {
        active = r;
      }
    } else if (r.$ === "Msg" && r.kind === "tool") {
      tools += 1;
    }
  }
  const failed = !live && last_tool !== null && (last_tool.failed === true || last_tool.echo?.startsWith("error") === true);
  const secs = live ? undefined : work_secs(v, run, next);
  return { $: "Work", key, rows: run, live, active, tools, failed, ...(secs === undefined ? {} : { secs }) };
}

function work_key_maker(agent: string, prefix = ""): (last_non_work_id: number) => string {
  const seen = new Map<string, number>();
  const scope = agent === "" ? "" : agent + ":";
  return (last_non_work_id: number) => {
    const base = scope + prefix + "w-" + last_non_work_id;
    const ord = seen.get(base) ?? 0;
    seen.set(base, ord + 1);
    return ord === 0 ? base : base + "-" + ord;
  };
}

function has_active_live(run: Row[]): boolean {
  return run.some((r) => (r.$ === "Line" && (r.phase === "running" || r.phase === "typing")) || (r.$ === "Msg" && r.kind === "mind"));
}

function group_work_rows(
  v: View,
  rows: Row[],
  next_key: (last_non_work_id: number) => string,
  state: { last_non_work_id: number },
  tail_live = false,
): Row[] {
  const out: Row[] = [];
  let i = 0;
  while (i < rows.length) {
    const r = rows[i];
    if (r.$ === "Sum" && r.rows !== null) {
      const grouped = group_work_rows(v, r.rows, work_key_maker(v.agent, r.ref + ":"), { last_non_work_id: 0 }, false);
      out.push({ ...r, rows: grouped });
      state.last_non_work_id = r.id;
      i++;
      continue;
    }
    if (!is_work_row(r)) {
      out.push(r);
      const id = row_id(r);
      if (id !== null) {
        state.last_non_work_id = id;
      }
      i++;
      continue;
    }
    let j = i + 1;
    while (j < rows.length && is_work_row(rows[j])) {
      j++;
    }
    const run = rows.slice(i, j);
    const live = tail_live && j === rows.length && v.limit === null && ((v.busy && v.wait !== SUMMARIES) || has_active_live(run));
    out.push(make_work(v, next_key(state.last_non_work_id), run, live, rows[j]));
    i = j;
  }
  return out;
}

function raw_body_rows(v: View): { raw: Row[]; shells: Map<string, string> } {
  const last = v.parts.at(-1);
  const shells = new Map<string, string>();
  const rows = view_lines([...view_rows(v, v.parts).flat(), ...aside_rows(v, last === undefined ? 0 : last[0] + last[1])], v.agent, shells);
  return { raw: backgrounded(v.busy ? running(rows, v.turn) : rows, v.bg), shells };
}

function split_trailing_idx(rows: Row[]): number {
  let k = rows.length;
  while (k > 0 && is_work_row(rows[k - 1])) {
    k--;
  }
  return k;
}

export function view_body(v: View): Row[] {
  const { raw } = raw_body_rows(v);
  const next_key = work_key_maker(v.agent);
  const state = { last_non_work_id: 0 };
  if (v.busy || v.live.length > 0) {
    return group_work_rows(v, raw.slice(0, split_trailing_idx(raw)), next_key, state, false);
  }
  return group_work_rows(v, raw, next_key, state, false);
}

// each tool call and its result are one line that opens in place (#121);
// a result whose call is in a fold is one line of its own
const LINE_SOLO = new WeakMap<Row, Row>();
const LINE_PAIR = new WeakMap<Row, WeakMap<Row, Row>>();
const RUNNING   = new WeakMap<Row, Row>();
const JOB_LINE  = new WeakMap<Row, { agent: string; cmd: string | undefined; queued: boolean; row: Extract<Row, { $: "Line" }> }>();

function line_of(tool: Extract<Row, { $: "Msg" }>, echo: Extract<Row, { $: "Msg" }> | undefined): Row {
  if (echo === undefined) {
    let made = LINE_SOLO.get(tool);
    if (made === undefined) {
      const stub_ids = tool.stub !== undefined && tool.id !== null ? [tool.id] : undefined;
      made = { $: "Line", id: tool.id, call: tool.call as Call.Call, echo: null, rows: [tool], ...(stub_ids === undefined ? {} : { stub_ids }) };
      LINE_SOLO.set(tool, made);
    }
    return made;
  }
  let map = LINE_PAIR.get(tool);
  if (map === undefined) {
    map = new WeakMap();
    LINE_PAIR.set(tool, map);
  }
  let made = map.get(echo);
  if (made === undefined) {
    const ids: number[] = [];
    if (tool.stub !== undefined && tool.id !== null) ids.push(tool.id);
    if (echo.stub !== undefined && echo.id !== null) ids.push(echo.id);
    const failed = echo.stub?.failed === true || echo.text.startsWith("error");
    const bg = echo.stub?.bg;
    made = { $: "Line", id: tool.id, call: tool.call as Call.Call, echo: echo.text, rows: [tool, echo], ...(ids.length > 0 ? { stub_ids: ids } : {}), ...(failed ? { failed: true } : {}), ...(bg === undefined ? {} : { bg }) };
    map.set(echo, made);
  }
  return made;
}

function echo_line(echo: Extract<Row, { $: "Msg" }>): Row {
  let made = LINE_SOLO.get(echo);
  if (made === undefined) {
    const stub_ids = echo.stub !== undefined && echo.id !== null ? [echo.id] : undefined;
    const failed = echo.stub?.failed === true || echo.text.startsWith("error");
    const bg = echo.stub?.bg;
    made = { $: "Line", id: echo.id, call: { name: "", head: echo.who === "" ? "result" : echo.who, device: "", blocks: [] }, echo: echo.text, rows: [echo], ...(stub_ids === undefined ? {} : { stub_ids }), ...(failed ? { failed: true } : {}), ...(bg === undefined ? {} : { bg }) };
    LINE_SOLO.set(echo, made);
  }
  return made;
}

function running_row(r: Extract<Row, { $: "Line" }>): Row {
  let made = RUNNING.get(r);
  if (made === undefined) {
    made = { ...r, phase: "running" };
    RUNNING.set(r, made);
  }
  return made;
}

const JOB_REPORT = new WeakMap<Row, Call.JobReport | null>();

function job_report_of(r: Extract<Row, { $: "Msg" }>): Call.JobReport | null {
  let rep = JOB_REPORT.get(r);
  if (rep === undefined) {
    rep = r.text.startsWith("[Job ") ? Call.job_read(r.text) : null;
    JOB_REPORT.set(r, rep);
  }
  return rep;
}

function register_shell(shells: Map<string, string>, r: Extract<Row, { $: "Line" }>): void {
  if (r.call.name === "shell" && r.call.device !== "" && r.call.head.trim() !== "") {
    const jid = r.bg ?? (r.echo !== null ? moved_job(r.echo) : undefined);
    if (jid !== undefined) {
      shells.set(r.call.device + "\0" + jid, r.call.head);
    }
  }
}

function make_job_line(id: number | null, rep: Call.JobReport, agent: string, cmd: string | undefined, queued: boolean, images: string[] = [], parsed_body?: Md.Block[]): Extract<Row, { $: "Line" }> {
  const head = [rep.id, ...(rep.who === "" ? [] : [rep.who + "'s job"]), ...(rep.status === "" ? [] : [rep.status])].join(" · ");
  const qof = "job:" + agent + ":q:" + rep.device + ":" + rep.id;
  const of = id !== null ? "job:" + agent + ":" + id : qof;
  const body_blocks = parsed_body ?? (rep.body === "" ? [] : Md.md_parse(rep.body, true));
  const body_row: Extract<Row, { $: "Msg" }> = { $: "Msg", id, kind: "work", who: "", text: rep.body, body: body_blocks, call: null, images };
  const job: JobMeta = { meta: rep.meta, ...(cmd === undefined ? {} : { cmd }), of, ...(id !== null ? { qof } : {}) };
  return {
    $: "Line",
    id,
    call: { name: "shell result", head, device: rep.device, blocks: [] },
    echo: "",
    rows: [body_row],
    ...(rep.failed ? { failed: true as const } : {}),
    job,
    ...(queued ? { queued: true as const } : {}),
  };
}

function job_line_for(r: Extract<Row, { $: "Msg" }>, rep: Call.JobReport, agent: string, cmd: string | undefined, queued: boolean): Extract<Row, { $: "Line" }> {
  const had = JOB_LINE.get(r);
  if (had !== undefined && had.agent === agent && had.cmd === cmd && had.queued === queued) {
    return had.row;
  }
  const row = make_job_line(r.id, rep, agent, cmd, queued, r.images, r.body);
  JOB_LINE.set(r, { agent, cmd, queued, row });
  return row;
}

function view_lines(rows: Row[], agent = "", shells = new Map<string, string>()): Row[] {
  const echos = new Map<string, Array<{ row: Extract<Row, { $: "Msg" }>; idx: number }>>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.$ === "Msg" && r.kind === "echo" && r.of !== undefined) {
      let list = echos.get(r.of);
      if (list === undefined) {
        list = [];
        echos.set(r.of, list);
      }
      list.push({ row: r, idx: i });
    }
  }
  const paired = new Set<string>();
  const out: Row[] = [];
  for (let k = 0; k < rows.length; k++) {
    const r = rows[k];
    if (r.$ === "Sum" && r.rows !== null) {
      const next = view_lines(r.rows, agent, shells);
      const same = next.length === r.rows.length && next.every((x, i) => x === r.rows?.[i]);
      out.push(same ? r : { ...r, rows: next });
    } else if (r.$ === "Line") {
      register_shell(shells, r);
      out.push(r);
    } else if (r.$ === "Msg" && r.kind === "tool" && r.call !== null) {
      const list = r.of === undefined ? undefined : echos.get(r.of);
      const echo = list?.find((x) => x.idx > k)?.row;
      if (echo !== undefined && r.of !== undefined) {
        paired.add(r.of);
      }
      const made = line_of(r, echo);
      if (made.$ === "Line") {
        register_shell(shells, made);
      }
      out.push(made);
    } else if (r.$ === "Msg" && r.kind === "echo" && r.of !== undefined && paired.has(r.of)) {
      continue;
    } else if (r.$ === "Msg" && r.kind === "echo") {
      out.push(echo_line(r));
    } else if (r.$ === "Msg" && r.kind === "work" && r.from === undefined) {
      const rep = job_report_of(r);
      if (rep !== null) {
        const cmd = rep.who === "" && rep.device !== "" ? shells.get(rep.device + "\0" + rep.id) : undefined;
        // committed job reports (id !== null) enter Work immediately even while in v.sent (#387)
        out.push(job_line_for(r, rep, agent, cmd, r.id === null && r.queued === true));
      } else {
        out.push(r);
      }
    } else {
      out.push(r);
    }
  }
  return out;
}

function view_rows(v: View, parts: Part[]): Row[][] {
  const drawn = new Set<number>();
  return parts.map((part) => part_rows(v, part, drawn));
}

// thinking starts with no text yet (#154): placeholder until its text comes,
// nothing once the model goes on without any
function thinks(live: Live[], k: number): boolean {
  return live[k].kind === "mind" && (live[k].text !== "" || k === live.length - 1);
}

const EMPTY_MIND: Row = { $: "Msg", id: null, kind: "mind", who: "", text: "", body: [], call: null, images: [] };

// what streams in now: the text being written, a tool call being written
// or waiting to run
function live_rows(live: Live[], writing: boolean): Row[] {
  return live.flatMap((l, k) => l.kind === "mind" && l.text === "" ? (thinks(live, k) ? [EMPTY_MIND] : []) : view_lines(entry_rows(null, l.kind, l.text, [], undefined, undefined, l.of)).map((r): Row => {
    if (r.$ === "Line") {
      return l.of === undefined && l.at?.done === true ? r : { ...r, phase: l.of === undefined ? "typing" : "running" };
    }
    return r.$ === "Msg" && l.kind === "reply" && writing && k === live.length - 1 ? { ...r, writing: true } : r;
  }));
}

// a tool call of the turn going on with no result yet runs
function running(rows: Row[], from: number): Row[] {
  return rows.map((r) => (r.$ === "Line" && r.echo === null && r.id !== null && r.id >= from ? running_row(r) : r));
}

// a shell call whose command still runs in the background runs too, the
// agent busy or not (#198)
function backgrounded(rows: Row[], bg: BgJob[]): Row[] {
  if (bg.length === 0) {
    return rows;
  }
  return rows.map((r) => {
    if (r.$ === "Sum" && r.rows !== null) {
      const next = backgrounded(r.rows, bg);
      const same = next.length === r.rows.length && next.every((x, i) => x === r.rows?.[i]);
      return same ? r : { ...r, rows: next };
    }
    const id = r.$ === "Line" && r.call.name === "shell" ? (r.bg ?? (r.echo !== null ? moved_job(r.echo) : undefined)) : undefined;
    return r.$ === "Line" && id !== undefined && bg.some((j) => j.device === r.call.device && j.id === id) ? running_row(r) : r;
  });
}

// the rows of the messages that wait in the tail, queued or unsent, made
// once while they wait, so each is parsed and drawn once, not at each paint
let WAITS = new Map<string, Row[]>();
let WAIT_REPS = new Map<string, Call.JobReport | null>();

export function view_snapshot(v: View): { body: Row[]; tail: Row[] } {
  const { raw, shells } = raw_body_rows(v);
  const next_key = work_key_maker(v.agent);
  const state = { last_non_work_id: 0 };
  const was = WAITS;
  const was_reps = WAIT_REPS;
  WAITS = new Map();
  WAIT_REPS = new Map();
  const waits = (kind: Kind, text: string, sent: boolean, from?: string) => {
    let rep: Call.JobReport | null = null;
    if (kind === "work" && from === undefined && text.startsWith("[Job ")) {
      const cached = WAIT_REPS.get(text) ?? was_reps.get(text);
      rep = cached !== undefined ? cached : Call.job_read(text);
      WAIT_REPS.set(text, rep);
    }
    const cmd = rep !== null && rep.who === "" && rep.device !== "" ? shells.get(rep.device + "\0" + rep.id) : undefined;
    const key = (rep === null ? "" : v.agent + "\n" + (cmd ?? "") + "\n") + kind + "\n" + String(sent) + "\n" + (from ?? "") + "\n" + text;
    const rows = WAITS.get(key) ?? was.get(key) ?? (
      rep !== null
        ? [make_job_line(null, rep, v.agent, cmd, sent)]
        : sent_rows(sent, entry_rows(null, kind, text, [], undefined, from))
    );
    WAITS.set(key, rows);
    return rows;
  };
  let body: Row[];
  let rows: Row[];
  if (v.busy || v.live.length > 0) {
    const k = split_trailing_idx(raw);
    const before = raw.slice(0, k);
    const trailing = raw.slice(k);
    body = group_work_rows(v, before, next_key, state, false);
    const live_all = live_rows(v.live, v.busy && v.wait === "");
    let lead = 0;
    while (lead < live_all.length && is_work_row(live_all[lead])) {
      lead++;
    }
    const merged = [...trailing, ...live_all.slice(0, lead)];
    const rest = live_all.slice(lead);
    const tail_key = work_key_maker(v.agent, "tail:");
    const tail_state = { last_non_work_id: state.last_non_work_id };
    if (merged.length > 0) {
      const live = rest.length === 0 && v.limit === null && ((v.busy && v.wait !== SUMMARIES) || lead > 0);
      const work = make_work(v, next_key(state.last_non_work_id), merged, live, rest[0]);
      rows = [work, ...group_work_rows(v, rest, tail_key, tail_state, true)];
    } else {
      rows = group_work_rows(v, rest, tail_key, tail_state, true);
    }
  } else {
    body = group_work_rows(v, raw, next_key, state, false);
    rows = [];
  }
  const load = v.importing !== null ? [Cap(progress_show(v.importing))] : [];
  const said = !v.up ? v.out.flatMap((p) => (p.msg.agent === v.agent ? waits("user", p.said, false) : [])) : [];
  const kept = said.length > 0 ? [...said, Cap(UNSENT)] : [];
  const queued = v.queue.flatMap((q) => waits(q.kind, q.text, true, q.from));
  const after = [...queued, ...kept, ...load];
  let tail: Row[];
  if (v.limit !== null) {
    tail = [...rows, ...limit_rows(v.limit), ...after];
  } else if (v.wait === SUMMARIES) {
    tail = [...rows, ...(rows.length > 0 ? [] : [Cap(sums_show(v.sums, v.again))]), ...after];
  } else {
    tail = [...rows, ...after];
  }
  return { body, tail };
}

function sums_show(sums: Sums | null, again: Again | null, now = Date.now()): string {
  const head = sums === null ? SUMS : SUMS.replace(/…$/, "") + ": " + sums.done + " of " + sums.total;
  if (again === null) {
    return head;
  }
  const when = again.limit ? "at " + clock(again.until, now) : "in " + Math.max(1, Math.ceil((again.until - now) / 60e3)) + " min";
  const why  = again.why.length > 120 ? again.why.slice(0, 120) + "…" : again.why.replace(/\.$/, "");
  return head + " · compactor: " + why + ", asking again " + when;
}

// a parked wait's note (#222)
function limit_rows(limit: Parked): Row[] {
  return entry_rows(null, "note", limit_note(limit, limit.known ? "resumes" : "tries again"));
}

// the one usage-limit note: the parked wait's row, a call ended by one
// (Limit.off); with the reason
// its vendor gave (#201)
export function limit_note(limit: { provider: Provider; until: number | null; why?: string }, does: string, now = Date.now()): string {
  const { provider, until, why } = limit;
  return "Usage limit on " + provider + ", " + (until === null ? "reset time unknown" : does + " at " + clock(until, now)) + (why === undefined ? "" : " (" + why + ")");
}

function clock(at: number, now = Date.now()): string {
  const day = new Date(at).toDateString() === new Date(now).toDateString() ? {} : { weekday: "short", day: "numeric", month: "short" } as const;
  return new Date(at).toLocaleString(undefined, { ...day, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}

export function progress_show(p: Progress): string {
  const n = (k: number) => k.toLocaleString("en-US");
  const merges = p.open.reduce((x, y) => x + y, 0);
  const phase = p.open[0] > 0 ? "Summarizing messages: " + n(p.msgs - p.open[0]) + " of " + n(p.msgs) : "Merging the top of the tree: " + merges + (merges === 1 ? " merge" : " merges") + " left · about " + Math.ceil((p.total - p.done) * PACE) + " min";
  return phase + (p.why === null ? "" : " · paused");
}

// the user's Stop ends the agent's own turn (and its direct reports go on)
export function view_stoppable(v: View): boolean {
  return v.busy || v.limit !== null;
}

export function view_pick(v: View): Knob[] {
  return v.pick === null ? [] : view_knobs(v, v.pick);
}

function view_knobs(v: View, pick: Pick): Knob[] {
  const { model, effort, profile } = pick;
  if (model === "" && profile === undefined) {
    return [];
  }
  const prof = profile === undefined ? undefined : Pick.profile_of(profile, v);
  const name = prof?.name;
  const ranks = (prof?.falls ?? []).map((f) => f.model.label).join(", ");
  const choices = (move: Move) => view_choices(pick, move, v);
  const short_model = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  return [
    { text: name ?? short_model, move: "model", hint: name === undefined ? model : name + ": " + ranks, choices: choices("model") },
    ...(effort === "" ? [] : [{ text: effort, move: "effort" as const, hint: effort + " effort", choices: choices("effort") }]),
  ];
}

function view_choices(pick: Pick, move: Move, v: View): Choice[] {
  return Pick.options(pick, move, v).map(([text, to], i, all) => {
    const head = (p: Pick) => p.profile !== undefined ? "profiles" : (v.provider_names?.[p.provider] ?? p.provider);
    const provider = move === "model" && (i === 0 || head(all[i - 1][1]) !== head(to)) ? head(to) : null;
    const here = move !== "model" ? Pick.label(to) === Pick.label(pick) : to.profile !== undefined ? to.profile === pick.profile : pick.profile === undefined && Pick.label(to) === Pick.label(pick);
    const by = move === "model" && to.profile === undefined ? to.provider + ":" + text : text;
    return { text: move === "model" ? (to.profile === undefined ? to.model : Pick.profile_name(to.profile, v)) : text, to: by, move, here, provider };
  });
}

export function view_dim(v: View, url: string, w: number, h: number): void {
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1) {
    return;
  }
  const prev = v.dims.get(url);
  if (prev !== undefined && prev[0] === w && prev[1] === h) {
    return;
  }
  v.dims.set(url, [w, h]);
  v.dims_gen++;
}

function view_dims(v: View, dims: Record<string, Dims> | undefined): void {
  if (dims === undefined) {
    return;
  }
  for (const [url, d] of Object.entries(dims)) {
    if (Array.isArray(d) && d.length === 2) {
      view_dim(v, url, d[0], d[1]);
    }
  }
}

function view_learn(v: View, pack: Pack): void {
  view_dims(v, pack.dims);
  for (const [key, node] of Object.entries(pack.nodes ?? {})) {
    v.nodes.set(key, node);
  }
  for (const [id, entry] of Object.entries(pack.whole ?? {})) {
    view_whole(v, Number(id), entry);
  }
  for (const [at, items] of Object.entries(pack.notes ?? {})) {
    const n = Number(at);
    v.asides.set(n, items);
    if (items.some((a) => a.kind === "mind")) {
      v.minds.delete(n - 1);
    }
  }
}

function view_whole(v: View, id: number, entry: Entry): void {
  const prev = v.whole.get(id);
  if (entry.stub !== undefined && prev !== undefined && prev.stub === undefined) {
    return;
  }
  v.whole.set(id, entry);
  for (let k = 1; k < (entry.pages ?? 1); k++) {
    v.firsts.set(id + k, id);
  }
}

function view_entry(v: View, msg: Server & { $: "entry" }): void {
  const { $, id, sent, dims, ...entry } = msg;
  if (sent === true && id !== undefined) {
    v.sent = [...v.sent, id];
  }
  const last = v.parts.at(-1);
  if (id !== undefined) {
    // the reasoning that came live before it is its own or no one's (#204)
    if (last !== undefined) {
      v.minds.delete(last[0] + last[1] - 1);
    }
    view_whole(v, id, entry);
    for (let k = 0; k < (entry.pages ?? 1); k++) {
      v.parts.push([id + k, 1]);
    }
  } else if (msg.kind === "mind" && last !== undefined) {
    const at = last[0] + last[1] - 1;
    v.minds.set(at, [...(v.minds.get(at) ?? []), msg.text]);
  }
}

// offline shows only once this long has gone, or a reconnect has failed
export const GRACE = 3000;
const BACKOFF = 30000;
const WOKE = 30000;
const RACE_WAIT = 1500;
const OPEN_WAIT = 2000;
const PROBE_WAIT = 1500;
const WAKE_RETRY = 500;

// a link that answered is no offline one, however long the chat it sends
// takes to come (#178); just after a wake, a phone's first tries may fail
// while its network comes back, so only the time counts then
export function view_offline(v: View): boolean {
  return v.on === "" && (Date.now() - v.down >= GRACE || (v.tries > 1 && !woken(v)));
}

// a link that drops is opened again at once, then after 1, 2, 4… s; while
// waking, a staggered racer bypasses a blackholed SYN/TLS handshake while
// the first slot still stays alive up to PING for genuinely slow links
export function link_open(v: View, link: Link): void {
  type Try = { ws: WebSocket; at: number; fast: boolean; race: ReturnType<typeof setTimeout> | null; give: ReturnType<typeof setTimeout> | null };
  const opening: Try[] = [];
  let live: WebSocket | null = null;
  let heard = 0;
  let tick: ReturnType<typeof setInterval> | null = null;
  let probe: ReturnType<typeof setTimeout> | null = null;
  let frozen = false;
  let froze_up = false;

  function close_try(t: Try): void {
    if (t.race !== null) {
      clearTimeout(t.race);
      t.race = null;
    }
    if (t.give !== null) {
      clearTimeout(t.give);
      t.give = null;
    }
    const at = opening.indexOf(t);
    if (at >= 0) {
      opening.splice(at, 1);
    }
    t.ws.onmessage = null;
    t.ws.onclose = null;
    t.ws.close();
    v.ws = live ?? opening[0]?.ws ?? null;
  }

  function close_all(): void {
    while (opening.length > 0) {
      close_try(opening[0]);
    }
    if (live !== null) {
      live.onmessage = null;
      live.onclose = null;
      live.close();
      live = null;
    }
    if (tick !== null) {
      clearInterval(tick);
      tick = null;
    }
    if (probe !== null) {
      clearTimeout(probe);
      probe = null;
    }
    if (v.retry !== null) {
      clearTimeout(v.retry);
      v.retry = null;
    }
    [v.ws, v.up, v.on] = [null, false, ""];
  }

  function schedule(wait: number): void {
    if (frozen || live !== null || opening.length > 0 || v.retry !== null) {
      return;
    }
    v.retry = setTimeout(() => {
      v.retry = null;
      start(false);
    }, wait);
  }

  function drop(wait?: number): void {
    const up = v.up;
    v.synced.clear();
    v.out = v.out.filter((p) => p.msg.$ !== "entries");
    close_all();
    if (up) {
      v.down = Date.now();
    }
    link.lost(up);
    const delay = wait ?? (v.tries === 0 ? 0 : woken(v) ? WAKE_RETRY : Math.min(BACKOFF, RETRY * 2 ** (v.tries - 1)));
    v.tries++;
    schedule(delay);
  }

  function arm_race(t: Try, wait = Math.max(0, RACE_WAIT - (Date.now() - t.at))): void {
    if (t.race !== null || opening.length >= 2 || live !== null || frozen || !woken(v)) {
      return;
    }
    t.race = setTimeout(() => {
      t.race = null;
      if (!frozen && live === null && opening.includes(t) && opening.length < 2 && woken(v)) {
        start(true);
      }
    }, wait);
  }

  function arm_give(t: Try): void {
    if (t.give !== null) {
      clearTimeout(t.give);
    }
    const max = t.fast && woken(v) ? OPEN_WAIT : PING;
    const left = Math.max(0, max - (Date.now() - t.at));
    t.give = setTimeout(() => {
      t.give = null;
      if (!opening.includes(t)) {
        return;
      }
      close_try(t);
      if (live !== null || frozen) {
        return;
      }
      if (opening.length === 0) {
        drop(0);
      } else if (t.fast && woken(v)) {
        start(true);
      } else if (!t.fast) {
        opening[0].fast = false;
        arm_give(opening[0]);
        arm_race(opening[0]);
      }
    }, left);
  }

  function start(fast: boolean): void {
    if (frozen || live !== null || opening.length >= 2) {
      return;
    }
    if (v.retry !== null) {
      clearTimeout(v.retry);
      v.retry = null;
    }
    // the link opens for the wanted chat: an open sent before is spent
    v.out = v.out.filter((p) => p.msg.$ !== "open");
    const seed = v.seed !== "" && v.held === v.agent ? "&seed=" + encodeURIComponent(v.seed) : "";
    v.seed = "";
    const ws = link.open("?tab=" + v.tab + "&wire=" + WIRE + "&agent=" + v.agent + seed);
    const t: Try = { ws, at: Date.now(), fast, race: null, give: null };
    opening.push(t);
    v.ws = opening[0].ws;
    arm_give(t);
    if (!fast) {
      arm_race(t);
    }
    ws.onmessage = (ev) => {
      if (!opening.includes(t)) {
        return;
      }
      if (t.race !== null) {
        clearTimeout(t.race);
        t.race = null;
      }
      if (t.give !== null) {
        clearTimeout(t.give);
        t.give = null;
      }
      opening.splice(opening.indexOf(t), 1);
      while (opening.length > 0) {
        close_try(opening[0]);
      }
      live = ws;
      v.ws = ws;
      heard = Date.now();
      tick = setInterval(() => {
        if (Date.now() - heard > PING) {
          drop();
        }
      }, PING / 2);
      ws.onmessage = on_live_message;
      ws.onclose = () => drop();
      on_live_message(ev);
    };
    ws.onclose = () => {
      if (!opening.includes(t)) {
        return;
      }
      close_try(t);
      if (live !== null || frozen) {
        return;
      }
      if (opening.length === 0) {
        drop();
      } else if (t.fast) {
        arm_race(opening[0], WAKE_RETRY);
      } else {
        opening[0].fast = false;
        arm_give(opening[0]);
        arm_race(opening[0]);
      }
    };
  }

  function on_live_message(ev: MessageEvent): void {
    heard = Date.now();
    if (probe !== null) {
      clearTimeout(probe);
      probe = null;
    }
    if (ev.data === TICK) {
      return;
    }
    const msg = JSON.parse(String(ev.data)) as Server;
    if (msg.$ === "error" && !v.up) {
      refused(msg);
      return;
    }
    const join = msg.$ === "view" && !v.up;
    if (join) {
      v.up = true;
      v.tries = 0;
    }
    link.hear(msg);
    if (join) {
      v.refused = null;
      flush();
    }
  }

  function flush(): void {
    const ws = live;
    if (!v.up || ws === null) {
      return;
    }
    for (const post of v.out.filter((p) => p.ws !== ws)) {
      post.ws = ws;
      if ("body" in post.msg) {
        void upload(post, post.msg);
      } else {
        ws.send(JSON.stringify(post.msg));
      }
    }
  }

  async function upload(post: Post, msg: Extract<Post["msg"], { body: Body }>): Promise<void> {
    const { body, ...rest } = msg;
    const query = Object.entries(rest).map(([k, x]) => k + "=" + encodeURIComponent(String(x)));
    const res = await link.post("/api/act?" + query.join("&"), await body()).catch(() => null);
    const out = (await res?.json().catch(() => null)) as Answer | null | undefined;
    if (out != null) {
      link.hear({ $: "ack", id: post.msg.id, ...out });
    } else if (post.ws === live && live !== null) {
      drop();
    }
  }

  function wake(): void {
    const again = woken(v);
    v.woke = Date.now();
    let reset = false;
    if (!v.up && !again) {
      v.down = Date.now();
      reset = true;
    }
    if (frozen) {
      frozen = false;
      if (froze_up) {
        v.down = Date.now();
      }
      v.tries = 0;
      start(false);
      link.lost(true);
      return;
    }
    if (live !== null) {
      if (Date.now() - heard > PING / 2 + RETRY) {
        v.tries = 0;
        drop(0);
      } else if (live.readyState === WebSocket.OPEN && probe === null) {
        live.send(TICK);
        probe = setTimeout(() => {
          probe = null;
          if (live !== null && !frozen) {
            v.tries = 0;
            drop(0);
          }
        }, PROBE_WAIT);
      }
      if (reset) {
        link.lost(true);
      }
      return;
    }
    if (opening.length === 0) {
      if (v.retry !== null) {
        clearTimeout(v.retry);
        v.retry = null;
        v.tries = 0;
        start(false);
        link.lost(true);
        return;
      }
      if (reset) {
        link.lost(true);
      }
      return;
    }
    if (opening.length === 1) {
      arm_race(opening[0]);
    }
    if (reset) {
      link.lost(true);
    }
  }

  function freeze(): void {
    if (frozen) {
      return;
    }
    froze_up = v.up;
    frozen = true;
    close_all();
  }

  // the server took no part in this link: its wire is not ours. An older
  // client stops, a newer one tries again slowly till the server is updated
  function refused(msg: Extract<Server, { $: "error" }>): void {
    const old = (msg.wire ?? 0) > WIRE;
    close_all();
    if (!old) {
      schedule(SLOW);
    }
    const text = old ? OLDER : NEWER;
    if (v.refused?.text !== text) {
      v.refused = { text, old };
      link.hear({ $: "error", text, ...(old && msg.build !== undefined ? { build: msg.build } : {}) });
    }
  }

  // a link not yet up, opened for a chat no longer wanted, opens again for
  // the wanted one rather than be sent all of the other first (#178)
  function reopen(): void {
    if (!frozen && !v.up && (opening.length > 0 || live !== null)) {
      close_all();
      start(false);
    }
  }

  [v.flush, v.wake, v.freeze, v.reopen] = [flush, wake, freeze, reopen];
  start(false);
}

function woken(v: View): boolean {
  return Date.now() - v.woke < WOKE;
}

export function link_send(v: View, msg: Client, done = (a: Answer) => link_note(v, a), said = ""): void {
  const agent = "agent" in msg ? msg.agent : v.agent;
  v.out.push({ msg: { id: uuid(), ...msg, agent }, ws: null, done, said });
  v.flush();
}

// best-effort WS message that doesn't queue in v.out (draft sync, recording lock)
export function link_fire(v: View, msg: { $: "draft"; text: string; agent: string } | { $: "recording"; on: boolean; agent: string }): boolean {
  if (!v.up || v.ws === null || v.ws.readyState !== WebSocket.OPEN) {
    return false;
  }
  v.ws.send(JSON.stringify({ id: uuid(), ...msg }));
  return true;
}

// a random id, as crypto.randomUUID makes one: that is only in a secure
// context, and a page on a LAN's plain http is none
function uuid(): string {
  const hex = [...crypto.getRandomValues(new Uint8Array(16))].map((b, k) => (k === 6 ? (b & 15) | 64 : k === 8 ? (b & 63) | 128 : b).toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function link_note(v: View, a: Answer): void {
  if (a.error !== undefined) {
    v.notes.push(a.error);
  }
}

export async function post(url: string, body: object, auth: Record<string, string> = {}): Promise<Record<string, unknown>> {
  const headers = { ...auth, "content-type": "application/json" };
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) }).catch(() => null);
  const out: unknown = res === null ? { error: "Can't reach the server." } : await res.json().catch(() => (res.ok ? {} : { error: "HTTP " + res.status }));
  return { ...(rec(out) ? out : {}), ok: res?.ok === true, status: res?.status ?? 0 };
}

// a part without a ref is a message shown whole (a team copy from before 41
// as its line); one with a ref is a tree fold (LVL0+) till opened, showing
// its metadata, summary and children (kids, #252, #262). A message split in
// memory shows whole once, at its first page shown whole (drawn); inside an
// opened fold (inside) reasoning and app notes stay omitted (#231)
function part_rows(v: View, [id, n, ref]: Part, drawn: Set<number>, inside = false): Row[] {
  if (ref === undefined) {
    const key = id + "+" + n;
    const at = n === 1 ? v.firsts.get(id) ?? id : id;
    const entry = v.whole.get(at);
    if (n === 1 && entry?.kind === "team") {
      return sum_rows(id, key, v.nodes.get(key), true);
    }
    if (n === 1 && entry !== undefined) {
      const shown = !inside;
      const after = shown ? (v.minds.get(id) ?? []).flatMap((x) => entry_rows(null, "mind", x)) : [];
      if (drawn.has(at)) {
        return after;
      }
      drawn.add(at);
      const before = v.firsts.get(at - 1) ?? at - 1;
      const rows = whole_rows(at, entry, v.whole.get(before));
      return [...(inside ? [] : aside_rows(v, at)), ...(shown ? mind_rows(entry) : []), ...sent_rows(v.sent.includes(at), inside ? rows.filter((r) => r.$ !== "Msg" || r.kind !== "note") : rows), ...after];
    }
    return sum_rows(id, key, v.nodes.get(key), true);
  }
  const kids = v.kids.get(ref);
  const node = v.nodes.get(ref) ?? { text: WAIT };
  if (v.open.get(ref) !== true) {
    return sum_rows(id, ref, v.nodes.get(ref));
  }
  if (kids === undefined) {
    return [sum_row(id, ref, node, [])];
  }
  const rows = kids.flatMap((kid) => part_rows(v, kid, drawn, true));
  return [sum_row(id, ref, node, rows)];
}

const ROWS          = new WeakMap<Entry | Node, Row[]>();
const APART         = new WeakMap<Entry, Row[]>();
const MINDS         = new WeakMap<Entry, Row[]>();
const ASIDES        = new WeakMap<Aside[], Row[]>();

// the reasoning a message keeps, before it (#204), made once
function mind_rows(entry: Entry): Row[] {
  const rows = entry.mind === undefined ? [] : MINDS.get(entry) ?? entry_rows(null, "mind", entry.mind);
  if (entry.mind !== undefined) {
    MINDS.set(entry, rows);
  }
  return rows;
}

// the app's notes and unclaimed thinking that came before message at (#223, #277)
function aside_rows(v: View, at: number): Row[] {
  const items = v.asides.get(at);
  if (items === undefined) {
    return [];
  }
  const cached = ASIDES.get(items);
  if (cached !== undefined) {
    return cached;
  }
  const rows = items.flatMap((a) => entry_rows(null, a.kind, a.text));
  ASIDES.set(items, rows);
  return rows;
}

function stub_rows(id: number | null, entry: Entry, of: Of): Row[] {
  const stub = entry.stub as Stub;
  if (entry.kind === "tool") {
    const call: Call.Call = { name: stub.name ?? "", head: stub.head ?? "", device: stub.device ?? "", blocks: [] };
    const msg: Extract<Row, { $: "Msg" }> = { $: "Msg", id, kind: "tool", who: "", text: "", body: [], call, images: [], ...(entry.from === undefined ? {} : { from: entry.from }), ...(entry.of === undefined ? {} : { of: entry.of }), stub };
    if (stub.has_echo === true) {
      return [{ $: "Line", id, call, echo: "", rows: [msg], ...(id === null ? {} : { stub_ids: [id] }), ...(stub.failed === true ? { failed: true } : {}), ...(stub.bg === undefined ? {} : { bg: stub.bg }) }];
    }
    return [msg];
  }
  if (entry.kind === "echo") {
    const label = of.apart ? "↳ " + (of.tool === "" ? "" : Call.tool_name(of.tool) + " ") + "result" : "result";
    const who = of.apart ? label : "";
    return [{ $: "Msg", id, kind: "echo", who, text: "", body: [], call: null, images: [], ...(entry.of === undefined ? {} : { of: entry.of }), stub }];
  }
  return [];
}

function whole_rows(id: number | null, entry: Entry, before: Entry | undefined): Row[] {
  const of = entry_of(entry, before);
  const made = of.apart ? APART : ROWS;
  const rows = made.get(entry) ?? (entry.stub !== undefined ? stub_rows(id, entry, of) : entry.echo === undefined ? cmd_rows(entry, entry_rows(id, entry.kind, entry.text, entry.images, of, entry.from, entry.of, entry.media)) : pair_rows(id, entry, entry.echo));
  made.set(entry, rows);
  return rows;
}

function cmd_rows(entry: Entry, rows: Row[]): Row[] {
  const cmds = entry.cmds;
  return cmds === undefined || cmds.length === 0 ? rows : rows.map((r) => (r.$ === "Msg" ? { ...r, cmds } : r));
}

export type SlashAt = { start: number; end: number; query: string };

// active /token at a collapsed caret: preceded by start or whitespace,
// holding no second / (#238)
export function slash_at(text: string, [a, b]: [number, number]): SlashAt | null {
  if (a !== b) {
    return null;
  }
  let start = a;
  while (start > 0 && !/\s/.test(text[start - 1])) {
    start--;
  }
  if (start === a || text[start] !== "/") {
    return null;
  }
  let end = a;
  while (end < text.length && !/\s/.test(text[end])) {
    end++;
  }
  if (text.slice(start + 1, end).includes("/")) {
    return null;
  }
  return { start, end, query: text.slice(start + 1, a) };
}

const TIGHT_END = /\S$/;
const TIGHT_START = /^\S/;

export function span_tight(spans: Md.Span[], tight: [boolean, boolean]): Array<[boolean, boolean]> {
  const before = [tight[0]];
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i];
    before.push(s.$ === "Brk" ? false : s.$ === "Text" ? (s.x === "" ? before[i] : TIGHT_END.test(s.x)) : true);
  }
  const after = [tight[1]];
  for (let i = spans.length - 1; i >= 0; i--) {
    const s = spans[i];
    const prev = after[after.length - 1];
    after.push(s.$ === "Brk" ? false : s.$ === "Text" ? (s.x === "" ? prev : TIGHT_START.test(s.x)) : true);
  }
  return spans.map((_, i) => [before[i], after[spans.length - 1 - i]]);
}

// standalone /name tokens in a plain text span (preceded by start or
// whitespace, followed by end or whitespace, no / inside)
export function slash_words(text: string): Array<{ name: string; start: number; end: number }> {
  const out: Array<{ name: string; start: number; end: number }> = [];
  for (const m of text.matchAll(/(?:^|\s)(\/([^\s/]+))(?=$|\s)/g)) {
    const token = m[1];
    const name = m[2];
    const start = m.index + m[0].length - token.length;
    out.push({ name, start, end: start + token.length });
  }
  return out;
}

function slash_spans(spans: Md.Span[], tight: [boolean, boolean], out: string[]): void {
  const edge = span_tight(spans, tight);
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i];
    if (s.$ === "Text") {
      for (const t of slash_words(s.x)) {
        if ((t.start === 0 && edge[i][0]) || (t.end === s.x.length && edge[i][1])) {
          continue;
        }
        out.push(t.name);
      }
    } else if (s.$ === "Bold" || s.$ === "Ital" || s.$ === "Strk") {
      slash_spans(s.x, [true, true], out);
    }
  }
}

function slash_blocks(blocks: Md.Block[], out: string[]): void {
  for (const b of blocks) {
    if (b.$ === "Para" || b.$ === "Head") {
      slash_spans(b.x, [false, false], out);
    } else if (b.$ === "Quot") {
      slash_blocks(b.x, out);
    } else if (b.$ === "List") {
      for (const item of b.x) {
        slash_blocks(item, out);
      }
    } else if (b.$ === "Tabl") {
      for (const row of b.x) {
        for (const cell of row) {
          slash_spans(cell, [false, false], out);
        }
      }
    }
  }
}

// standalone /name tokens in markdown text, skipping code, links, and
// tokens touching formatting punctuation (#238)
export function slash_tokens(text: string): string[] {
  const out: string[] = [];
  slash_blocks(Md.md_parse(text, true), out);
  return out;
}

// the / list for the composer's text at its caret (#203, #238): skills
// anywhere a standalone /token is typed, those starting with the query first
export function view_slash(v: View, text: string, caret: [number, number] = [text.length, text.length]): Slash[] {
  const hit = slash_at(text, caret);
  if (hit === null) {
    return [];
  }
  const typed = hit.query.toLowerCase();
  const all = v.skills ?? [];
  const name = (s: Slash) => s.name.toLowerCase();
  return [...all.filter((s) => name(s).startsWith(typed)), ...all.filter((s) => !name(s).startsWith(typed) && name(s).includes(typed))];
}

// a call logged with its result: the one line they make (view_lines)
function pair_rows(id: number | null, entry: Entry, echo: string): Row[] {
  const call = entry_rows(id, "tool", entry.text, entry.images, undefined, entry.from, entry.of);
  const out = entry_rows(id, "echo", echo, [], { tool: entry.tool ?? "", apart: false }, undefined, undefined, entry.media);
  return call.map((r) => (r.$ === "Msg" && r.call !== null ? { $: "Line", id, call: r.call, echo, rows: [r, ...out] } : r));
}

function sum_info(ref: string, when?: string): { level: number; meta: string } {
  const [a, span] = ref.split("+").map(Number);
  const level = Math.round(Math.log2(span));
  const b = a + span - 1;
  const leaves = a === b ? "#" + a : "#" + a + "-" + b;
  return { level, meta: when === undefined || when === "" ? leaves : leaves + " · " + when };
}

function sum_row(id: number, ref: string, node: Node, rows: Row[] | null, one = false): Row {
  const { level, meta } = one ? { level: null, meta: "" } : sum_info(ref, node.when);
  return { $: "Sum", id, ref, level, meta, text: Md.md_flat(node.text), full: node.text, rows };
}

function sum_rows(id: number, ref: string, node: Node = { text: WAIT }, one = false): Row[] {
  const had = ROWS.get(node);
  const want = one ? null : sum_info(ref, node.when).level;
  const rows = had?.[0]?.$ === "Sum" && had[0].id === id && had[0].ref === ref && had[0].level === want ? had : [sum_row(id, ref, node, null, one)];
  ROWS.set(node, rows);
  return rows;
}

// a message's rows while it is queued, each made once (Html.row_html)
const SENT = new WeakMap<Row, Row>();

function sent_rows(sent: boolean, rows: Row[]): Row[] {
  return sent ? rows.map((row) => {
    let made = SENT.get(row);
    if (made === undefined) {
      made = row.$ === "Msg" ? { ...row, queued: true } : row;
      const rep = JOB_REPORT.get(row);
      if (rep !== undefined) {
        JOB_REPORT.set(made, rep);
      }
      SENT.set(row, made);
    }
    return made;
  }) : rows;
}

// a delta of an output item (at) goes to that item's own entry, and may
// end it
export function live_push(live: Live[], kind: Kind, text: string, fresh = false, at?: At): void {
  const top = at === undefined ? live[live.length - 1] : live.findLast((l) => l.at?.item === at.item);
  if (top !== undefined && top.kind === kind && !fresh) {
    top.text += text;
    top.at = at === undefined || top.at?.done === true ? top.at : at;
  } else if (at === undefined || fresh || text !== "") {
    live.push({ kind, text, ...(at === undefined ? {} : { at }) });
  }
}

function live_set(live: Live[], now: Live[]): void {
  const goes = live.every((l, k) => now[k]?.kind === l.kind && now[k].text.startsWith(l.text));
  const held = goes ? live : [];
  const next = now.map((l, k) => (k < held.length ? Object.assign(held[k], l) : l));
  live.splice(0, live.length, ...next);
}

export function image_kind(head: Uint8Array): string | null {
  const text = String.fromCharCode(...head.subarray(0, HEAD));
  return MARKS.find(([, at, mark]) => text.slice(at, at + mark.length) === mark)?.[0] ?? null;
}

function entry_of(entry: Entry, before: Entry | undefined): Of {
  return { tool: entry.tool ?? "", apart: entry.kind === "echo" && entry.of !== undefined && before?.of !== entry.of };
}

function entry_rows(id: number | null, kind: Kind, text: string, images: string[] = [], of: Of = { tool: "", apart: false }, from?: string, pair?: string, media?: string[]): Row[] {
  const pics = images.filter((name) => !text.includes("/" + name));
  const urls = media !== undefined && media.length > 0 ? media : undefined;
  const sent = { ...(from === undefined ? {} : { from }), ...(pair === undefined ? {} : { of: pair }), ...(urls === undefined ? {} : { media: urls }) };
  if (kind === "work" && from === undefined && text.startsWith("[Job ")) {
    const rep = Call.job_read(text);
    if (rep !== null) {
      const body = rep.body === "" ? [] : Md.md_parse(rep.body, true);
      const row: Row = { $: "Msg", id, kind, who: "", text, body, call: null, images: pics, ...sent };
      JOB_REPORT.set(row, rep);
      return [row];
    }
  }
  const call = kind === "tool" ? Call.call_parse(text) : null;
  const report = kind === "work" ? Call.report_read(text) : null;
  const label = of.apart ? "↳ " + (of.tool === "" ? "" : Call.tool_name(of.tool) + " ") + "result" : "result";
  const body = call === null ? entry_body(kind, report?.text ?? text, label, of.tool) : [];
  const named = body.some((b) => b.$ === "File" && b.k.startsWith(label));
  const who = report?.name ?? WHO[kind] ?? (kind === "echo" && of.apart && !named ? label : "");
  if (call === null && body.length === 0 && pics.length === 0 && urls === undefined) {
    return [];
  }
  const row: Row = { $: "Msg", id, kind, who, text, body, call, images: pics, ...sent };
  if (kind === "work" && from === undefined) {
    JOB_REPORT.set(row, null);
  }
  return [row];
}

function entry_body(kind: Kind, text: string, label: string, tool: string): Md.Block[] {
  if (kind !== "echo") {
    return Md.md_parse(text, kind === "user" || kind === "work");
  }
  const name = Call.tool_name(tool);
  return name === "show" ? Md.md_shown(text, label) : Md.md_output(text, label);
}
