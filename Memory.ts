import * as fs from "node:fs";
import { basename } from "node:path";
import { AskAI, type Again, type Asked, type Block, type Call, type End as Answered, type Event, type Img, type Kind, type Media, type Picked, type Say } from "./AskAI.ts";
import { call_parse, report_read, tool_name } from "./Call.ts";
import { CAP, clip_page, text_pages } from "./Clip.ts";
import * as config from "./Config.ts";
import { Disk } from "./Disk.ts";
import { err_why } from "./Err.ts";
import { get, rec } from "./Json.ts";
import { JOB } from "./Machine.ts";
import * as Md from "./Md.ts";
import { Pick } from "./Pick.ts";
import * as Prompts from "./Prompts.ts";
import type { Timer } from "./Timer.ts";
import { webm_file } from "./Media.ts";
import { HEAD, image_kind, MEDIA, media_by_ext, media_by_type, media_ext, media_name, STORED, TOKEN, type Aside, type Pending } from "./View.ts";
import { move_over } from "./Write.ts";

type Root = Msg & { i: number; size: number; date: string };

// from: the agent whose message it is, by id; copy: a team line's
// message there (a copy made before 41); mind: the reasoning that came
// before a reply or tool call, for the chat page only: nothing shows it the
// model, nor counts it in a size (#204); lead: characters of inserted skill
// text before the message as written (#203, #238, #240); cmds: skills
// invoked in the message
export type Msg = { kind: Kind; text: string; date?: string; images?: string[]; media?: string[]; imported?: boolean; line?: string; more?: boolean; page?: boolean; act?: string; from?: string; copy?: number; mind?: string; lead?: number; cmds?: string[] } & Pair;

// result: a tool call's message holds its result too, after the newline
// at result in its whole text (#188)
export type Pair = { of?: string; tool?: string; result?: number };

type Part = { l: number; i: number };

// a leaf of the tree (#252): a single message page (team or legacy), or
// a chunked stretch from character x of message a's source on to where
// the next leaf starts
type Leaf = { a: number; x: number; work: boolean };

// a message's source in a leaf of work: its text, and each run of it up
// to its end with the units a character weighs
type Source = { text: string; runs: Array<[number, number]> };

type View = { parts: Part[]; size: number; batch: boolean; high: number };

type Sum = Part & { kind: Served };
type Served = "compactor" | "import";

type Share = Omit<Asked, "blocks">;

export type Room = { take: (n: number) => string | null; wrote: (n: number) => void; end: () => void };

export type SearchKind = "all" | "chat" | "user" | "reply" | "work";

type Stream = "main" | "tree";

type End = [number, number];

type Kept = { parts: Array<[number, number]>; batch: boolean };

type Used = { tokens: number; at: number };

type TalkWas = { talk: number; cuts: number[]; head: string | null; used: Record<string, Used> };
type Talked = { bytes: number; day: string; weekday: string; zone: string };

type ReportPending = { id: string; to: string; text: string; hop: number; origin: string | null };

type Saved = Kept & { seen?: Kept; main: End; tree: End; pick: object | null; work?: string[]; timers?: Timer[]; talk?: number | null; talk_cuts?: number[]; talk_head?: string | null; talk_head_tag?: string; talk_was?: { talk?: unknown; cuts?: unknown; head?: unknown; head_tag?: unknown; used?: unknown } | null; turn_at?: number; used?: unknown; std_used?: unknown; hop?: number; origin?: string | null; draft?: string; report_to?: string | null; report_from?: number; report_hop?: number; report_origin?: string | null; report_id?: string | null; report_pending?: ReportPending | null; dropped?: string[] };

// main: the run's inbox, as it was last; held: what came for an archived
// agent, delivered on its restore
type Queues = { main: Pending[]; held: Pending[]; interrupted?: boolean };

type Rec = { i?: number; l?: number; act?: string; ans?: object; text?: string; size?: number };

type Recs = { main: Root; tree: { text: string } };

const READ_CACHE_MAX   = 4096;
const READ_CACHE_BYTES = 16 * 1024 * 1024;
const READS = { map: new Map<string, { rec: Rec; bytes: number }>(), bytes: 0 };

// notes: the app's notes, by the message they came before, for the chat
// page only: no summary, view or size holds them (#223)
type Logs = {
  dir    : string;
  fds    : Map<string, number>;
  count  : number;
  open   : number;
  ends   : Record<Stream, End>;
  notes  : Map<number, Aside[]>;
};

type Chosen = {
  pick       : object | null;
  talk       : number | null;
  talk_cuts  : number[];
  talk_head  : string | null;
  talk_was   : TalkWas | null;
  turn_at       : number;
  talked        : Map<number, Talked>;
  used          : Record<string, Used>;
  std_used      : Record<string, Used>;
  work          : string[];
  timers        : Timer[];
  hop           : number;
  origin        : string | null;
  draft         : string;
  report_to     : string | null;
  report_from   : number;
  report_hop    : number;
  report_origin : string | null;
  report_id     : string | null;
  report_pending: ReportPending | null;
  dropped       : string[];
};

type Unlogged = {
  queue  : Pending[];
  held   : Pending[];
  interrupted: boolean;
};

// leaves: the tree's leaves, in order; grouped: the message the next
// leaf starts at, all before it in a leaf; pend: the work after it as
// leaves for now, made at count
type Tree = {
  leaves : Leaf[];
  grouped: number;
  pend   : { count: number; grouped: number; leaves: Leaf[] } | null;
  nodes  : Map<number, string>;
  view   : View;
  seen   : View;
  ready  : number[][][];
  busy   : boolean;
  sides  : Map<number, number>;
  calls  : Map<Call, Sum>;
  whole  : Map<number, boolean>;
  hold   : Array<string | null>;
  done   : boolean;
  wait   : Set<() => void>;
  again  : Again | null;
  burst  : (Picked & { reload: number }) | null;
  pauses : number;
  quiesces: number;
  lazy   : boolean;
  demand : number;
  settlers: Map<() => void, { need: number; cancel: () => void }>;
  waking : boolean;
  pumping: boolean;
  tail_at: number | null;
};

type Hooks = {
  share  : () => Omit<Share, keyof Pick>;
  made?  : (l: number, i: number) => void;
  acted  : (id: string, ans: object) => void;
};

export type Memory = Logs & Chosen & Unlogged & Tree & Hooks;

const LEAF = 4000;
const USER = 2;
const HALF = 1 / 2;
const RESULT = 1 / 4;
const LEAVES = "/leaves.jsonl";

// a line after a message's first that reads as a line of the view or a
// zoom ("12|", "8+4|", "12 · 2026-11-24 10:47 +01:00|")
const LISTED = /\n\s*(?:\d+(?:\+\d+)?(?: · [^|\n]*)?\||## \d{4}-\d{2}-\d{2}\b)/;

const LOGGED = 60e3;

const FAILED = new Map<string, number>();
const TRIES = 5;

const TALK_SHARE = 3 / 4;
const TAIL_SHARE = 1 / 4;

const BLOCK = 4;

const SLOT  = 16;
const DAY   = 864e5;

const FDS   = 8;

const PIECE = 2 ** 20;


const IMAGES = "/docs/images/";

const MEDIA_DIR = "/docs/media/";

const NOTES = "/notes.jsonl";
const OVERVIEW_BUDGET = 16 * 1024;
const OVERVIEW_PENDING = 4 * 1024;

const PAGE_MAX = 4 * 2 ** 20;


export namespace Memory {

  export function load(dir: string, share: Memory["share"], acted: Memory["acted"] = () => {}, lazy = false): Memory {
    fs.mkdirSync(dir, { recursive: true });
    Memory.cache_drop(dir + "\0");
    const mem: Memory = {
      dir, fds: new Map(), count: 0, open: 0, notes: new Map(), pick: null, talk: null, talk_cuts: [], talk_head: null, talk_was: null, turn_at: 0, talked: new Map(), used: {}, std_used: {}, work: [], timers: [], hop: 0, origin: null, draft: "", report_to: null, report_from: 0, report_hop: 0, report_origin: null, report_id: null, report_pending: null, dropped: [], queue: [], held: [], interrupted: false, nodes: new Map(), ready: [[], []], ends: { main: [0, 0], tree: [0, 0] },
      view: { parts: [], size: 0, batch: false, high: config.MEMORY_CONTEXT }, seen: { parts: [], size: 0, batch: false, high: config.COMPACTOR_CONTEXT },
      leaves: [], grouped: 0, pend: null, busy: false, sides: new Map(), calls: new Map(), whole: new Map(), hold: [null, "paused"], done: false, wait: new Set(), share, acted, again: null, burst: null, pauses: 0, quiesces: 0, lazy, demand: 0, settlers: new Map(), waking: false, pumping: false, tail_at: null,
    };
    const saved = Memory.saved(dir);
    mem.pick = saved?.pick ?? null;
    mem.talk = saved?.talk ?? null;
    mem.talk_cuts = Array.isArray(saved?.talk_cuts) ? saved.talk_cuts.filter((n) => typeof n === "number") : [];
    const tag = head_tag();
    mem.talk_head = typeof saved?.talk_head === "string" && saved.talk_head_tag === tag ? saved.talk_head : null;
    mem.work = saved?.work ?? [];
    mem.timers = saved?.timers ?? [];
    mem.hop = saved?.hop ?? 0;
    // a memory from before origin was kept: its turn counts as the user's (#178)
    mem.origin = saved?.origin ?? null;
    mem.draft = typeof saved?.draft === "string" ? saved.draft : "";
    mem.report_to = typeof saved?.report_to === "string" && saved.report_to !== "" ? saved.report_to : null;
    mem.report_from = typeof saved?.report_from === "number" && Number.isInteger(saved.report_from) && saved.report_from >= 0 ? saved.report_from : 0;
    mem.report_hop = typeof saved?.report_hop === "number" && Number.isInteger(saved.report_hop) && saved.report_hop >= 0 ? saved.report_hop : 0;
    mem.report_origin = typeof saved?.report_origin === "string" && saved.report_origin !== "" ? saved.report_origin : null;
    mem.report_id = typeof saved?.report_id === "string" && saved.report_id !== "" ? saved.report_id : null;
    const rp = saved?.report_pending;
    mem.report_pending = rec(rp) && typeof rp.id === "string" && rp.id !== "" && typeof rp.to === "string" && rp.to !== "" && typeof rp.text === "string"
      ? { id: rp.id, to: rp.to, text: rp.text, hop: typeof rp.hop === "number" && Number.isInteger(rp.hop) && rp.hop >= 0 ? rp.hop : 0, origin: typeof rp.origin === "string" && rp.origin !== "" ? rp.origin : null }
      : null;
    mem.dropped = Array.isArray(saved?.dropped) ? saved.dropped.filter((d): d is string => typeof d === "string") : [];
    const queues = Memory.queues(dir);
    mem.queue = queues.main;
    mem.held = queues.held;
    mem.interrupted = queues.interrupted === true;
    mem.ends.main = Memory.index(mem, "main", saved?.main ?? [0, 0]);
    mem.ends.tree = Memory.index(mem, "tree", saved?.tree ?? [0, 0]);
    mem.count = fs.statSync(dir + "/main.index").size / SLOT;
    while (Memory.message(mem, mem.count - 1)?.more) {
      mem.count -= 1;
    }
    Memory.leaves_load(mem);
    mem.used = saved?.talk != null && saved.talk_cuts === undefined ? {} : Memory.read_used(saved?.used, mem.talk, mem.count);
    mem.std_used = Memory.read_used(saved?.std_used, 0, mem.count);
    mem.talk_was = saved?.talk_was != null && typeof saved.talk_was.talk === "number"
      ? { talk: saved.talk_was.talk, cuts: Array.isArray(saved.talk_was.cuts) ? saved.talk_was.cuts.filter((n) => typeof n === "number") : [], head: typeof saved.talk_was.head === "string" && saved.talk_was.head_tag === tag ? saved.talk_was.head : null, used: Memory.read_used(saved.talk_was.used, saved.talk_was.talk, mem.count) }
      : null;
    mem.turn_at = typeof saved?.turn_at === "number" ? Math.min(Math.max(0, saved.turn_at), mem.count) : Memory.last_turn(mem);
    if (fs.existsSync(dir + NOTES)) {
      for (const note of Memory.lines(dir + NOTES)) {
        const [at, text, kind] = [get(note, "at"), get(note, "text"), get(note, "kind")];
        if (typeof at === "number" && typeof text === "string") {
          mem.notes.set(at, [...(mem.notes.get(at) ?? []), { kind: kind === "mind" ? "mind" : "note", text }]);
        }
      }
    }
    Memory.open(mem, mem.view, saved);
    Memory.open(mem, mem.seen, saved?.seen ?? saved);
    Memory.roots(mem.leaves.length).flatMap((part) => Memory.todo(mem, part)).forEach((part) => Memory.ready(mem, part, true));
    Memory.fit(mem);
    Memory.save(mem);
    return mem;
  }

  // the leaves laid so far; a memory from before they were kept (52) has
  // a leaf for each of its messages' pages, as it was summarized
  export function leaves_load(mem: Memory): void {
    const file = mem.dir + LEAVES;
    if (!fs.existsSync(file)) {
      Memory.append(file, [JSON.stringify({ base: mem.count })]);
    }
    for (const line of Memory.lines(file)) {
      const [base, laid, grouped] = [get(line, "base"), get(line, "l"), get(line, "g")];
      if (typeof base === "number") {
        mem.leaves = Array.from({ length: base }, (_, a) => ({ a, x: 0, work: false }));
        mem.grouped = base;
      } else if (Array.isArray(laid) && typeof grouped === "number") {
        mem.leaves.push(...(laid as Array<[number, number, number]>).map(([a, x, w]) => ({ a, x, work: w === 1 })));
        mem.grouped = grouped;
      }
    }
    while ((mem.leaves.at(-1)?.a ?? -1) >= mem.count) {
      mem.leaves.pop();
    }
    mem.grouped = Math.min(mem.grouped, mem.count);
    // what a stop left in no leaf (a run it cut, or a message logged
    // just before it): incoming messages laid first, remaining work closed
    Memory.laid(mem, Array.from({ length: mem.count - mem.grouped }, (_, k) => mem.grouped + k));
    if (mem.grouped < mem.count) {
      Memory.lay(mem, Memory.chunks(mem, mem.grouped, mem.count), mem.count);
    }
  }

  export function lay(mem: Memory, leaves: Leaf[], grouped: number): void {
    const j = mem.leaves.length;
    Memory.append(mem.dir + LEAVES, [JSON.stringify({ g: grouped, l: leaves.map((leaf) => [leaf.a, leaf.x, leaf.work ? 1 : 0]) })]);
    [...mem.talked.keys()].filter((i) => i >= mem.grouped).forEach((i) => mem.talked.delete(i));
    mem.leaves.push(...leaves);
    mem.grouped = grouped;
    leaves.forEach((_, k) => Memory.ready(mem, { l: 0, i: j + k }, true));
  }

  // the work since the last leaf as it would be laid now, while the agent
  // works on: leaves after the last, for now (#252)
  export function pending(mem: Memory): Leaf[] {
    if (mem.pend?.count !== mem.count || mem.pend.grouped !== mem.grouped) {
      mem.pend = { count: mem.count, grouped: mem.grouped, leaves: Memory.chunks(mem, mem.grouped, mem.count) };
    }
    return mem.pend.leaves;
  }

  // leaf j, laid or for now
  export function leaf(mem: Memory, j: number): Leaf | undefined {
    return mem.leaves[j] ?? (j >= mem.leaves.length ? Memory.pending(mem)[j - mem.leaves.length] : undefined);
  }

  // a leaf's line before it is summarized: its source, whole or its start
  export function raw_line(mem: Memory, j: number, text = Memory.cut(Memory.flat(Memory.leaf_text(mem, j))), at = ""): string {
    return Memory.line({ l: 0, i: j }, text, at).replace(/<\/chat>/gi, "<\\/chat>");
  }

  // trim str to at most max_bytes UTF-8 bytes without splitting code points
  function cut_utf8(str: string, max_bytes: number): string {
    if (Memory.bytes(str) <= max_bytes) {
      return str;
    }
    let bytes = 0;
    let i = 0;
    while (i < str.length) {
      const cp = str.codePointAt(i) as number;
      const step = cp > 0xffff ? 2 : 1;
      const add = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
      if (bytes + add > max_bytes) {
        break;
      }
      bytes += add;
      i += step;
    }
    return str.slice(0, i);
  }

  // paginate str starting at UTF-16 offset `at`, fitting within max_bytes UTF-8 bytes
  function page_utf8(str: string, at: number, max_bytes: number): { text: string; done: boolean } {
    const start = Math.max(0, Math.min(at, str.length));
    const rest = str.slice(start);
    if (Memory.bytes(rest) <= max_bytes) {
      return { text: rest, done: true };
    }
    const reserve = 64;
    const limit = Math.max(16, max_bytes - reserve);
    let end = start;
    let bytes = 0;
    let last_nl = -1;
    while (end < str.length) {
      const cp = str.codePointAt(end) as number;
      const step = cp > 0xffff ? 2 : 1;
      const add = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
      if (bytes + add > limit) {
        break;
      }
      bytes += add;
      end += step;
      if (cp === 0x0a) {
        last_nl = end;
      }
    }
    if (last_nl > start) {
      end = last_nl;
    } else if (end === start && start < str.length) {
      const cp = str.codePointAt(start) as number;
      end = start + (cp > 0xffff ? 2 : 1);
    }
    const footer = "\n[... truncated; pass at=" + end + " to continue]";
    return { text: str.slice(start, end).replace(/\n$/, "") + footer, done: false };
  }

  // format pending unlaid leaves within max_bytes UTF-8 bytes, newest first
  function pending_block(mem: Memory, max_bytes: number, prev_day: Day | null): string {
    const pend_all = Memory.pending(mem);
    if (pend_all.length === 0 || max_bytes <= 0) {
      return "";
    }
    const first_j = mem.leaves.length;
    const last_j = first_j + pend_all.length - 1;
    const kept: Array<{ j: number; text?: string; trimmed?: string }> = [];
    let used = 0;
    let omitted_end = -1;
    for (let j = last_j; j >= first_j; j--) {
      const omit_note = j > first_j ? "[... " + (j - first_j) + " older pending leaves: ids " + first_j + "-" + (j - 1) + "]\n" : "";
      const reserve = Memory.bytes(omit_note);
      const sep = kept.length > 0 ? 1 : 0;
      const day_pad = 36;
      const whole = Memory.flat(Memory.leaf_text(mem, j));
      const full_line = Memory.raw_line(mem, j, whole, "00:00");
      const full_cost = sep + day_pad + Memory.bytes(full_line);
      if (used + full_cost + reserve <= max_bytes) {
        kept.push({ j, text: whole });
        used += full_cost;
        continue;
      }
      const short_line = Memory.raw_line(mem, j, undefined, "00:00");
      const short_cost = sep + day_pad + Memory.bytes(short_line);
      if (used + short_cost + reserve <= max_bytes) {
        kept.push({ j, text: undefined });
        used += short_cost;
        continue;
      }
      if (kept.length === 0) {
        const room = Math.max(32, max_bytes - reserve - day_pad);
        kept.push({ j, trimmed: cut_utf8(short_line, room) });
        if (j > first_j) {
          omitted_end = j - 1;
        }
        break;
      }
      omitted_end = j;
      break;
    }
    kept.reverse();
    let prev = prev_day;
    const lines: string[] = [];
    if (omitted_end >= first_j) {
      lines.push("[... " + (omitted_end - first_j + 1) + " older pending leaves: ids " + first_j + "-" + omitted_end + "]");
    }
    for (const item of kept) {
      const [head, time_at, next] = day_step(Memory.leaf_date(mem, item.j), prev);
      prev = next;
      lines.push(head + (item.trimmed ?? Memory.raw_line(mem, item.j, item.text, time_at)));
    }
    const text = lines.join("\n");
    return Memory.bytes(text) <= max_bytes ? text : cut_utf8(text, max_bytes);
  }

  export function laid(mem: Memory, ids: number[]): void {
    const fresh: Leaf[] = [];
    let grouped = mem.grouped;
    for (const i of ids) {
      if (i < grouped) {
        continue;
      }
      const root = Memory.at(mem, i);
      if (!Memory.incoming(root)) {
        continue;
      }
      if (root.kind === "team") {
        fresh.push(...Memory.chunks(mem, grouped, i), { a: i, x: 0, work: false });
        grouped = i + 1;
      } else {
        const [, b] = Memory.pages_of(mem, i);
        fresh.push(...Memory.chunks(mem, grouped, i), ...Memory.chunks(mem, i, b));
        grouped = b;
      }
    }
    if (fresh.length > 0) {
      Memory.lay(mem, fresh, grouped);
    }
  }

  // the work since the last leaf, as the agent's call that did it ends
  export function close(mem: Memory): void {
    if (mem.grouped < mem.count) {
      Memory.lay(mem, Memory.chunks(mem, mem.grouped, mem.count), mem.count);
      Memory.fit(mem);
      Memory.pump(mem);
    }
  }

  // the user's message, another agent's, a timer's, a job's, a report, the
  // app's, an import's: none of the agent's own work
  export function incoming(root: Root): boolean {
    return root.imported === true || !["reply", "tool", "echo"].includes(root.kind);
  }

  // the work of messages s to e as leaves: one, or as few as hold at most
  // LEAF units each, preferring a message boundary in the feasible range
  // (nearest the target share), else a literal newline, escaped \n,
  // whitespace, or character cut within a quarter share of it
  export function chunks(mem: Memory, s: number, e: number): Leaf[] {
    const starts: number[] = [];
    const srcs: Source[] = [];
    for (let q = s; q < e; q = Memory.pages_of(mem, q)[1]) {
      starts.push(q);
      srcs.push(Memory.work(mem, q));
    }
    if (srcs.length === 0) {
      return [];
    }
    const text = srcs.map((src) => src.text).join("\n");
    const at: number[] = [];
    const ends: number[] = [];
    const sums: number[] = [];
    const units: number[] = [];
    const run = (end: number, unit: number) => {
      const from = ends.at(-1) ?? 0;
      if (end > from) {
        sums.push((sums.at(-1) ?? 0) + (end - from) * unit);
        ends.push(end);
        units.push(unit);
      }
    };
    srcs.forEach((src, k) => {
      at.push(k === 0 ? 0 : (ends.at(-1) ?? 0) + 1);
      run(at[k], 0);
      src.runs.forEach(([end, unit]) => run(at[k] + end, unit));
    });
    const find = (list: number[], x: number) => {
      let [lo, hi] = [0, list.length];
      while (lo < hi) {
        const m = (lo + hi) >> 1;
        [lo, hi] = list[m] < x ? [m + 1, hi] : [lo, m];
      }
      return lo;
    };
    const weight = (pos: number) => {
      const r = find(ends, pos);
      return r === ends.length ? sums.at(-1) ?? 0 : sums[r] - (ends[r] - pos) * units[r];
    };
    const place = (w: number) => {
      const r = Math.min(find(sums, w), sums.length - 1);
      const from = ends[r - 1] ?? 0;
      return units[r] === 0 ? ends[r] : Math.min(ends[r], from + Math.max(0, Math.ceil((w - (sums[r - 1] ?? 0)) / units[r] - 1e-9)));
    };
    const total = weight(text.length);
    const pref = [...at.map(weight), total];
    const fits_whole = pref.slice(1).every((w, k) => w - pref[k] <= LEAF + 1e-9);
    const pack = (): number[] => {
      let n = 1;
      let cur = 0;
      for (let k = 0; k < srcs.length; k++) {
        const w = pref[k + 1] - pref[k];
        if (cur > 0 && cur + w > LEAF + 1e-9) {
          n += 1;
          cur = w;
        } else {
          cur += w;
        }
      }
      const m = srcs.length;
      const target = total / n;
      const cost: number[][] = Array.from({ length: n + 1 }, () => Array<number>(m + 1).fill(Infinity));
      const prev: number[][] = Array.from({ length: n + 1 }, () => Array<number>(m + 1).fill(-1));
      cost[0][0] = 0;
      for (let k = 1; k <= n; k++) {
        for (let i = k; i <= m; i++) {
          for (let j = i - 1; j >= k - 1; j--) {
            const w = pref[i] - pref[j];
            if (w > LEAF + 1e-9) {
              break;
            }
            if (w <= 0 || cost[k - 1][j] === Infinity) {
              continue;
            }
            const c = cost[k - 1][j] + (w - target) ** 2;
            if (c < cost[k][i]) {
              cost[k][i] = c;
              prev[k][i] = j;
            }
          }
        }
      }
      const out: number[] = [];
      for (let k = n, i = m; k > 1; k--) {
        i = prev[k][i];
        out.push(at[i]);
      }
      return out.reverse();
    };
    const pasted = Md.md_pasted(text);
    const span_at = (pos: number): [number, number] | null => {
      let [lo, hi] = [0, pasted.length];
      while (lo < hi) {
        const m = (lo + hi) >> 1;
        [lo, hi] = pasted[m][1] <= pos ? [m + 1, hi] : [lo, m];
      }
      return lo < pasted.length && pasted[lo][0] < pos ? [pasted[lo][0], pasted[lo][1]] : null;
    };
    const edges = at.slice(1);
    const cuts = (n: number): number[] | null => {
      const out: number[] = [];
      let from = 0;
      for (let left = n; left > 1; left--) {
        const share = (total - weight(from)) / left;
        const want = weight(from) + share;
        const fl = total - (left - 1) * LEAF;
        const fh = weight(from) + LEAF;
        const lo = Math.max(want - share / 4, fl);
        const hi = Math.min(want + share / 4, fh);
        const in_range = (a: number, b: number) => (pos: number) => pos > from && pos < text.length && weight(pos) >= a - 1e-9 && weight(pos) <= b + 1e-9;
        const nearest = (list: number[], ok: (pos: number) => boolean) => list.filter(ok).sort((x, y) => Math.abs(weight(x) - want) - Math.abs(weight(y) - want))[0];
        const fits = in_range(lo, hi);
        let min_pos = Math.max(from + 1, place(lo));
        while (min_pos > from + 1 && weight(min_pos - 1) >= lo - 1e-9) {
          min_pos--;
        }
        let max_pos = Math.min(text.length - 1, place(hi));
        while (max_pos > from && weight(max_pos) > hi + 1e-9) {
          max_pos--;
        }
        while (max_pos + 1 < text.length && weight(max_pos + 1) <= hi + 1e-9) {
          max_pos++;
        }
        const p = place(Math.min(hi, Math.max(lo, want)));
        const win_start = Math.max(0, min_pos - 2);
        const win = min_pos <= max_pos ? text.slice(win_start, max_pos) : "";
        const nl_cut = () => {
          if (min_pos > max_pos) {
            return undefined;
          }
          const found: number[] = [];
          const left_end = Math.min(p - 2, max_pos - 1) - win_start;
          if (left_end >= 0) {
            const back = win.lastIndexOf("\n", left_end);
            if (back >= 0) {
              found.push(win_start + back + 1);
            }
          }
          const right_start = Math.max(p - 1, min_pos - 1) - win_start;
          if (right_start < win.length) {
            const on = win.indexOf("\n", right_start);
            if (on >= 0) {
              found.push(win_start + on + 1);
            }
          }
          return nearest(found, fits);
        };
        const esc_cut = () => {
          if (min_pos > max_pos) {
            return undefined;
          }
          const odd_slashes = (idx: number) => {
            let slashes = 1;
            while (idx - slashes >= 0 && text[idx - slashes] === "\\") {
              slashes++;
            }
            return (slashes & 1) === 1;
          };
          const found: number[] = [];
          for (let i = Math.min(p - 3, max_pos - 2) - win_start; i >= 0; ) {
            const hit = win.lastIndexOf("\\n", i);
            if (hit < 0) {
              break;
            }
            const at = win_start + hit;
            if (fits(at + 2) && odd_slashes(at) && span_at(at + 2) === null) {
              found.push(at + 2);
              break;
            }
            i = hit - 1;
          }
          for (let i = Math.max(0, Math.max(p - 2, min_pos - 2) - win_start); i <= win.length - 2; ) {
            const hit = win.indexOf("\\n", i);
            if (hit < 0) {
              break;
            }
            const at = win_start + hit;
            if (fits(at + 2) && odd_slashes(at) && span_at(at + 2) === null) {
              found.push(at + 2);
              break;
            }
            i = hit + 2;
          }
          return nearest(found, fits);
        };
        const ws_cut = () => {
          if (min_pos > max_pos) {
            return undefined;
          }
          const found: number[] = [];
          for (let i = Math.min(p - 2, max_pos - 1); i >= min_pos - 1; i--) {
            if (/\s/.test(text[i]) && span_at(i + 1) === null) {
              found.push(i + 1);
              break;
            }
          }
          for (let i = Math.max(p - 1, min_pos - 1); i <= max_pos - 1; i++) {
            if (/\s/.test(text[i]) && span_at(i + 1) === null) {
              found.push(i + 1);
              break;
            }
          }
          return nearest(found, fits);
        };
        const hard = () => nearest([p, p - 1, p + 1], (x) => fits(x) && !(text.charCodeAt(x) >> 10 === 0x37 && text.charCodeAt(x - 1) >> 10 === 0x36));
        const feasible = in_range(fl, fh);
        const raw_cut = nearest(edges, feasible) ?? nl_cut() ?? esc_cut() ?? ws_cut() ?? hard();
        const span = raw_cut === undefined ? null : span_at(raw_cut);
        const cut = span === null ? raw_cut : nearest(span, fits) ?? nearest(span, feasible) ?? raw_cut;
        if (lo > hi || cut === undefined) {
          return null;
        }
        out.push(cut);
        from = cut;
      }
      return total - weight(from) <= LEAF + 1e-9 ? out : null;
    };
    let found: number[] | null = total <= LEAF ? [] : fits_whole ? pack() : null;
    for (let n = Math.ceil(total / LEAF); found === null && n <= Math.ceil(total) + 1; n++) {
      found = cuts(n);
    }
    const leaves: Leaf[] = [{ a: s, x: 0, work: true }];
    for (const pos of found ?? []) {
      const k = find(at, pos + 1) - 1;
      const leaf = pos - at[k] < srcs[k].text.length ? { a: starts[k], x: pos - at[k], work: true } : { a: starts[k + 1], x: 0, work: true };
      const last = leaves[leaves.length - 1];
      if (leaf.a !== last.a || leaf.x !== last.x) {
        leaves.push(leaf);
      }
    }
    return leaves;
  }

  // a message as a chunked leaf holds it: as the view would show it, a
  // zoom by its call alone (its line, #188), a zoom's result logged apart
  // from its call not at all; its kind and images weigh nothing. whole:
  // as zoom gives it, another line (the welcome's) the message it stands for
  export function work(mem: Memory, q: number, whole = false): Source {
    const [a, b] = Memory.pages_of(mem, q);
    const pages = Array.from({ length: b - a }, (_, k) => Memory.at(mem, a + k));
    const m = pages[0];
    const head = kind_label(m) + ": ";
    if (m.line !== undefined && (m.kind === "tool" || !whole)) {
      const label = m.line.startsWith(head) ? head.length : 0;
      return { text: m.line, runs: [[label, 0], [m.line.length, m.kind === "tool" ? HALF : 1]] };
    }
    if (m.kind === "echo" && (tool_name(m.tool ?? "") === "zoom" || tool_name(m.tool ?? "") === "search_memory")) {
      return { text: "", runs: [] };
    }
    const body = pages.map((p, k) => (k === 0 ? Memory.without_lead(p).text : p.text)).join("");
    const pics = pages.flatMap((p) => p.images ?? []).map((name) => "\n[image docs/images/" + name + "]").join("");
    const own = m.kind === "echo" ? 0 : m.result !== undefined ? m.result + 1 : is_job(m) ? job_own(body) : body.length;
    return { text: head + body + pics, runs: [[head.length, 0], [head.length + own, own_weight(m)], [head.length + body.length, RESULT], [head.length + body.length + pics.length, 0]] };
  }

  // where leaf j ends: where the next one starts (the work after the last
  // laid starts where it ends), or the end of the chat
  export function leaf_end(mem: Memory, j: number): Leaf {
    const next = j + 1 === mem.leaves.length ? { a: mem.grouped, x: 0, work: true } : Memory.leaf(mem, j + 1);
    return next ?? { a: mem.count, x: 0, work: false };
  }

  // a leaf of work's source: its messages', from where it starts to where
  // the next leaf does, a line each. whole: as zoom gives it (Memory.work)
  export function worked(mem: Memory, j: number, whole = false): string {
    const leaf = Memory.leaf(mem, j);
    if (leaf === undefined) {
      return "";
    }
    const { a, x } = leaf;
    const end = Memory.leaf_end(mem, j);
    const pieces: string[] = [];
    for (let q = a; q < end.a || (q === end.a && end.x > 0); q = Memory.pages_of(mem, q)[1]) {
      const cut = (q === a && x > 0) || (q === end.a && end.x > 0);
      const text = Memory.work(mem, q, whole && !cut).text;
      const piece = text.slice(q === a ? x : 0, q === end.a ? end.x : text.length);
      if (piece !== "") {
        const m = q === a && x > 0 ? Memory.at(mem, q) : null;
        const head = m === null ? "" : kind_label(m) + ": ";
        pieces.push(m !== null && x >= head.length ? kind_label(m) + " (cont.): " + piece : piece);
      }
    }
    return pieces.join("\n");
  }

  // the message a leaf is, if it is one, whole: a single-page leaf, or a
  // chunked leaf covering one whole single-page message
  export function leaf_root(mem: Memory, j: number): Root | null {
    const leaf = Memory.leaf(mem, j);
    if (leaf === undefined) {
      return null;
    }
    const end = Memory.leaf_end(mem, j);
    return !leaf.work || (leaf.x === 0 && end.x === 0 && end.a === leaf.a + 1) ? Memory.message(mem, leaf.a) : null;
  }

  // a leaf's source as a message shows it, with no word of its page
  export function leaf_text(mem: Memory, j: number): string {
    const leaf = Memory.leaf(mem, j);
    return leaf === undefined ? "" : leaf.work ? Memory.worked(mem, j) : Memory.show(Memory.without_lead(Memory.at(mem, leaf.a)));
  }

  export function leaf_sizes(mem: Memory, from: number, to: number): number[] {
    const out: number[] = [];
    let held: { q: number; pb: number; text: string; head_len: number; cont_bytes: number } | null = null;
    const load = (q: number) => {
      if (held !== null && held.q === q) {
        return held;
      }
      const [, pb] = Memory.pages_of(mem, q);
      const label = kind_label(Memory.at(mem, q));
      held = { q, pb, text: Memory.work(mem, q).text, head_len: label.length + 2, cont_bytes: Memory.bytes(label + " (cont.): ") };
      return held;
    };
    for (let j = from; j < to; j++) {
      const leaf = Memory.leaf(mem, j);
      if (leaf === undefined) {
        out.push(0);
        continue;
      }
      if (!leaf.work) {
        out.push(Memory.bytes(Memory.show(Memory.without_lead(Memory.at(mem, leaf.a)))));
        continue;
      }
      const { a, x } = leaf;
      const end = Memory.leaf_end(mem, j);
      let bytes = 0;
      let count = 0;
      for (let q = a; q < end.a || (q === end.a && end.x > 0); ) {
        const msg = load(q);
        const lo = q === a ? Math.min(x, msg.text.length) : 0;
        const hi = q === end.a ? Math.min(end.x, msg.text.length) : msg.text.length;
        if (lo < hi) {
          if (count > 0) {
            bytes += 1;
          }
          if (q === a && x > 0 && x >= msg.head_len) {
            bytes += msg.cont_bytes;
          }
          bytes += Memory.bytes(msg.text.slice(lo, hi));
          count += 1;
        }
        q = msg.pb;
      }
      out.push(bytes);
    }
    return out;
  }

  // the pages [a, b) a leaf holds some of
  export function leaf_pages(mem: Memory, j: number): [number, number] {
    const end = Memory.leaf_end(mem, j);
    return [Memory.leaf(mem, j)?.a ?? end.a, end.x > 0 ? Memory.pages_of(mem, end.a)[1] : end.a];
  }

  export function leaf_images(mem: Memory, j: number): Img[] {
    const [a, b] = Memory.leaf_pages(mem, j);
    return Array.from({ length: b - a }, (_, k) => Memory.images(mem, a + k)).flat();
  }

  export function stored(mem: Memory, url: string): string | null {
    const m = /^\/media\/(?:[a-z0-9]{1,16}\/)?([^/]+)$/.exec(url);
    return m === null ? null : Memory.media_file(mem, m[1]);
  }

  export function media_in(text: string, stored: (url: string) => string | null): Media[] {
    return media_from(Md.md_pasted(text), stored);
  }

  export function media(mem: Memory, id: number, stored?: (url: string) => string | null): Media[] {
    if (Memory.message(mem, id) === null) {
      return [];
    }
    const [a, b] = Memory.pages_of(mem, id);
    const text = Array.from({ length: b - a }, (_, k) => Memory.at(mem, a + k).text).join("");
    return Memory.media_in(text, stored ?? ((url) => Memory.stored(mem, url)));
  }

  export function leaf_media(mem: Memory, j: number, stored?: (url: string) => string | null): Media[] {
    const leaf = Memory.leaf(mem, j);
    if (leaf === undefined) {
      return [];
    }
    const resolve = stored ?? ((url) => Memory.stored(mem, url));
    if (!leaf.work) {
      return Memory.media_in(Memory.at(mem, leaf.a).text, resolve);
    }
    const { a, x } = leaf;
    const end = Memory.leaf_end(mem, j);
    const hits: Array<[number, number, string, string]> = [];
    for (let q = a; q < end.a || (q === end.a && end.x > 0); q = Memory.pages_of(mem, q)[1]) {
      const full = Memory.work(mem, q, true).text;
      const lo = q === a ? x : 0;
      const hi = q === end.a ? end.x : full.length;
      for (const hit of Md.md_pasted(full)) {
        if (hit[0] < hi && hit[1] > lo) {
          hits.push(hit);
        }
      }
    }
    return media_from(hits, resolve);
  }

  // the leaves that hold all before message i: those that start before it
  export function leaf_at(mem: Memory, i: number): number {
    let [lo, hi] = [0, mem.leaves.length];
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      [lo, hi] = mem.leaves[m].a < i ? [m + 1, hi] : [lo, m];
    }
    return lo;
  }

  // the leaf message i starts in, laid or for now
  export function leaf_of(mem: Memory, i: number): number {
    if (i >= mem.grouped) {
      const k = Memory.pending(mem).findLastIndex((leaf) => leaf.a < i || (leaf.a === i && leaf.x === 0));
      return mem.leaves.length + Math.max(0, k);
    }
    const j = Memory.leaf_at(mem, i);
    return mem.leaves[j]?.a === i && mem.leaves[j].x === 0 ? j : j - 1;
  }

  // the first page of the messages that start in leaf j on: the chat page
  // shows a message under the leaf it starts in
  export function leaf_page(mem: Memory, j: number): number {
    const leaf = mem.leaves[j] as Leaf | undefined;
    return leaf === undefined ? mem.grouped : leaf.x === 0 ? leaf.a : Memory.pages_of(mem, leaf.a)[1];
  }

  // the pages [a, b) of the messages that start in a part
  export function part_pages(mem: Memory, part: Part): [number, number] {
    const [a, z] = Memory.span(part);
    return [Memory.leaf_page(mem, a), Memory.leaf_page(mem, z + 1)];
  }

  export function read_used(raw: unknown, talk: number | null, count: number): Record<string, Used> {
    if (talk === null || !rec(raw)) {
      return {};
    }
    const out: Record<string, Used> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (rec(v) && typeof v.tokens === "number" && Number.isFinite(v.tokens) && v.tokens > 0 && typeof v.at === "number" && Number.isInteger(v.at) && v.at >= talk && v.at <= count) {
        out[k] = { tokens: v.tokens, at: v.at };
      }
    }
    return out;
  }

  export function saved(dir: string): Saved | null {
    try {
      return JSON.parse(fs.readFileSync(dir + "/view.json", "utf8")) as Saved;
    } catch {
      return null;
    }
  }

  export function open(mem: Memory, view: View, kept: Kept | null): void {
    const keys = kept === null ? null : new Set(kept.parts.map(([l, i]) => Memory.slot(l, i)));
    view.parts = Memory.roots(mem.leaves.length).flatMap((part) => Memory.down(mem, part, keys));
    view.size = view.parts.reduce((n, part) => n + Memory.size(mem, part), 0);
    view.batch = kept?.batch ?? false;
  }

  export function save(mem: Memory): void {
    const file = mem.dir + "/view.json";
    const [chat, seen] = [mem.view, mem.seen].map((view): Kept => ({ parts: view.parts.map((part) => [part.l, part.i]), batch: view.batch }));
    const tag = head_tag();
    const talk_was = mem.talk_was === null ? null : { ...mem.talk_was, ...(mem.talk_was.head === null ? {} : { head_tag: tag }) };
    fs.writeFileSync(file + ".new", JSON.stringify({ ...chat, seen, pick: mem.pick, talk: mem.talk, talk_cuts: mem.talk_cuts, talk_head: mem.talk_head, ...(mem.talk_head === null ? {} : { talk_head_tag: tag }), talk_was, turn_at: mem.turn_at, used: mem.used, ...(Object.keys(mem.std_used).length === 0 ? {} : { std_used: mem.std_used }), work: mem.work, timers: mem.timers, hop: mem.hop, origin: mem.origin, ...(mem.draft === "" ? {} : { draft: mem.draft }), ...(mem.report_from > 0 ? { report_from: mem.report_from } : {}), ...(mem.report_to === null ? {} : { report_to: mem.report_to, report_hop: mem.report_hop, ...(mem.report_origin === null ? {} : { report_origin: mem.report_origin }), ...(mem.report_id === null ? {} : { report_id: mem.report_id }) }), ...(mem.report_pending === null ? {} : { report_pending: mem.report_pending }), ...(mem.dropped.length === 0 ? {} : { dropped: mem.dropped }), ...mem.ends }));
    move_over(file + ".new", file);
    void Disk.wrote(file);
  }

  export function clone(src: Memory, dst_dir: string): void {
    fs.mkdirSync(dst_dir, { recursive: true });
    const copy_file = (rel: string) => {
      const from = src.dir + rel;
      if (fs.existsSync(from)) {
        fs.copyFileSync(from, dst_dir + rel);
      }
    };
    const copy_dir = (rel: string, hardlink: boolean) => {
      const from = src.dir + rel;
      if (!fs.existsSync(from)) {
        return;
      }
      const to = dst_dir + rel;
      fs.mkdirSync(to, { recursive: true });
      for (const name of fs.readdirSync(from)) {
        const s = from + "/" + name;
        const d = to + "/" + name;
        if (!fs.statSync(s).isFile()) {
          continue;
        }
        if (hardlink) {
          try {
            fs.linkSync(s, d);
            continue;
          } catch {}
        }
        fs.copyFileSync(s, d);
      }
    };
    copy_dir("/main", false);
    copy_file("/main.index");
    copy_dir("/tree", false);
    copy_file("/tree.index");
    copy_file(LEAVES);
    copy_file(NOTES);
    copy_dir("/docs/images", true);
    copy_dir("/docs/media", true);
    const [chat, seen] = [src.view, src.seen].map((view): Kept => ({ parts: view.parts.map((part) => [part.l, part.i]), batch: view.batch }));
    const clean = {
      ...chat,
      seen,
      pick: null,
      talk: null,
      talk_cuts: [],
      talk_head: null,
      talk_was: null,
      turn_at: src.turn_at,
      report_from: src.count,
      used: {},
      work: [],
      timers: [],
      hop: 0,
      origin: null,
      ...src.ends,
    };
    fs.writeFileSync(dst_dir + "/view.json", JSON.stringify(clean));
  }

  export function queues(dir: string): Queues {
    try {
      const got = JSON.parse(fs.readFileSync(dir + "/queue.json", "utf8")) as Partial<Queues>;
      const [main, held] = [got.main ?? [], got.held ?? []];
      const interrupted = got.interrupted === true || [...main, ...held].some((post) => post.kind === "note" && (post.starter === "restarted" || post.text === Prompts.prompt("restarted")));
      return { main: main.filter((post) => post.kind !== "note"), held: held.filter((post) => post.kind !== "note"), interrupted };
    } catch {
      return { main: [], held: [] };
    }
  }

  export function save_queue(mem: Memory): void {
    const file = mem.dir + "/queue.json";
    const posts = (queue: Pending[]) => queue.filter((post) => post.kind !== "note");
    const state: Queues = { main: posts(mem.queue), held: posts(mem.held), ...(mem.interrupted ? { interrupted: true } : {}) };
    fs.writeFileSync(file + ".new", JSON.stringify(state));
    move_over(file + ".new", file);
    void Disk.wrote(file);
  }

  export function index(mem: Memory, stream: Stream, from: End): End {
    const file = mem.dir + "/" + stream + ".index";
    let end: End = fs.existsSync(file) ? from : [0, 0];
    if (end[0] === 0) {
      Memory.cache_drop(mem.dir + "\0" + stream + ":");
    }
    fs.mkdirSync(mem.dir + "/" + stream, { recursive: true });
    const fd = fs.openSync(file, end[0] === 0 ? "w+" : "r+");
    const days = fs.readdirSync(mem.dir + "/" + stream).map((f) => Date.parse(f.slice(0, 10)) / DAY);
    try {
      for (const day of days.filter((day) => day >= end[0]).sort((a, b) => a - b)) {
        end = [day, Memory.scan(mem, stream, day, day === end[0] ? end[1] : 0, fd)];
      }
    } finally {
      fs.closeSync(fd);
    }
    return end;
  }

  export function scan(mem: Memory, stream: Stream, day: number, at: number, fd: number): number {
    const file = Memory.path(mem, stream, day);
    const data = Memory.slice(file, at, fs.statSync(file).size - at);
    let k = 0;
    for (let nl = data.indexOf(10); nl >= 0; nl = data.indexOf(10, k)) {
      const rec = Memory.parse(data.subarray(k, nl).toString("utf8"), file) as Rec | null;
      if (rec !== null) {
        Memory.place(mem, fd, stream, rec, day, at + k, nl - k);
      }
      k = nl + 1;
    }
    if (k < data.length) {
      console.error("skipped the last line of " + file + ": cut short");
      fs.appendFileSync(file, "\n");
      return at + data.length + 1;
    }
    return at + k;
  }

  export function slot(l: number, i: number): number {
    return (2 * i + 1) * 2 ** l - 1;
  }

  export function place(mem: Memory, fd: number, stream: Stream, rec: Rec, day: number, at: number, length: number): void {
    const buf = Buffer.alloc(SLOT);
    if (rec.act !== undefined) {
      mem.acted(rec.act, rec.ans ?? {});
    }
    if (rec.i === undefined) {
      return;
    }
    buf.writeDoubleLE(at, 0);
    buf.writeUInt32LE(day, 8);
    buf.writeUInt32LE(length, 12);
    const slot = stream === "main" ? rec.i : Memory.slot(rec.l ?? 0, rec.i);
    fs.writeSync(fd, buf, 0, SLOT, slot * SLOT);
    Memory.cache_put(mem.dir + "\0" + stream + ":" + slot, rec, length);
  }

  export function cache_put(key: string, rec: Rec, bytes: number): void {
    const prev = READS.map.get(key);
    if (prev !== undefined) {
      READS.bytes -= prev.bytes;
      READS.map.delete(key);
    }
    if (bytes > READ_CACHE_BYTES / 4) {
      return;
    }
    READS.map.set(key, { rec, bytes });
    READS.bytes += bytes;
    for (const [old, item] of READS.map) {
      if (READS.map.size <= READ_CACHE_MAX && READS.bytes <= READ_CACHE_BYTES) {
        break;
      }
      READS.bytes -= item.bytes;
      READS.map.delete(old);
    }
  }

  export function cache_drop(prefix: string): void {
    for (const [k, item] of READS.map) {
      if (k.startsWith(prefix)) {
        READS.bytes -= item.bytes;
        READS.map.delete(k);
      }
    }
  }

  export function read<S extends Stream>(mem: Memory, stream: S, slot: number): Recs[S] | null {
    const key = mem.dir + "\0" + stream + ":" + slot;
    const hit = READS.map.get(key);
    if (hit !== undefined) {
      READS.map.delete(key);
      READS.map.set(key, hit);
      return hit.rec as Recs[S];
    }
    const rec = Memory.pread(Memory.fd(mem, mem.dir + "/" + stream + ".index"), slot * SLOT, SLOT);
    const day = rec.length < SLOT ? 0 : rec.readUInt32LE(8);
    if (day === 0) {
      return null;
    }
    const line = Memory.pread(Memory.fd(mem, Memory.path(mem, stream, day)), rec.readDoubleLE(0), rec.readUInt32LE(12));
    const parsed = JSON.parse(line.toString("utf8")) as Recs[S];
    Memory.cache_put(key, parsed, line.length);
    return parsed;
  }

  export function fd(mem: Memory, file: string): number {
    const fd = mem.fds.get(file) ?? fs.openSync(file, "r");
    mem.fds.delete(file);
    mem.fds.set(file, fd);
    for (const [old, gone] of mem.fds) {
      if (mem.fds.size <= FDS) {
        break;
      }
      fs.closeSync(gone);
      mem.fds.delete(old);
    }
    return fd;
  }

  export function pread(fd: number, at: number, n: number): Buffer {
    const buf = Buffer.alloc(n);
    return buf.subarray(0, fs.readSync(fd, buf, 0, n, at));
  }

  export function slice(file: string, at: number, n: number): Buffer {
    const fd = fs.openSync(file, "r");
    try {
      return Memory.pread(fd, at, n);
    } finally {
      fs.closeSync(fd);
    }
  }

  export function path(mem: Memory, stream: Stream, day: number): string {
    return mem.dir + "/" + stream + "/" + new Date(day * DAY).toISOString().slice(0, 10) + ".jsonl";
  }

  export function lines(file: string): unknown[] {
    const data = fs.readFileSync(file, "utf8");
    if (data !== "" && !data.endsWith("\n")) {
      Memory.append(file, [""]);
    }
    return data.split("\n").flatMap((line) => Memory.parse(line, file) ?? []);
  }

  export function parse(line: string, file: string): unknown {
    try {
      return JSON.parse(line) as unknown;
    } catch {
      if (line !== "") {
        console.error("skipped a line of " + file + ": not JSON");
      }
      return null;
    }
  }

  export function log(mem: Memory, stream: Stream, recs: Rec[]): void {
    const day = Date.parse(new Date().toLocaleDateString("sv-SE")) / DAY;
    const lines = recs.map((rec) => JSON.stringify(rec));
    let at = Memory.append(Memory.path(mem, stream, day), lines);
    const fd = fs.openSync(mem.dir + "/" + stream + ".index", "r+");
    try {
      for (const [k, line] of lines.entries()) {
        Memory.place(mem, fd, stream, recs[k], day, at, Memory.bytes(line));
        at += Memory.bytes(line) + 1;
      }
    } finally {
      fs.closeSync(fd);
    }
    mem.ends[stream] = [day, at];
  }

  export function append(file: string, lines: string[]): number {
    const fd = fs.openSync(file, "a");
    try {
      const at = fs.fstatSync(fd).size;
      fs.writeSync(fd, lines.map((line) => line + "\n").join(""));
      return at;
    } finally {
      fs.closeSync(fd);
      void Disk.wrote(file);
    }
  }

  export function bytes(text: string): number {
    return Buffer.byteLength(text, "utf8");
  }

  export function root(i: number, msg: Msg): Root {
    const date   = msg.date ?? new Date().toISOString();
    const images = msg.images?.length ? msg.images : undefined;
    const media  = msg.media?.length ? msg.media : undefined;
    const root: Root = { ...msg, text: msg.text.toWellFormed(), i, size: 0, date, images, media };
    root.size = Memory.bytes(Memory.show(root));
    return root;
  }

  export function show(root: Root): string {
    const pics = (root.images ?? []).map((name) => "\n[image docs/images/" + name + "]");
    const who  = kind_label(root);
    return who + ": " + root.text + pics.join("");
  }

  // a message as the chat page shows it: a call's as its call, and its
  // result when it holds one (#188); a user's as written (#203, #238)
  export function shown_of(m: { text: string; result?: number; lead?: number; cmds?: string[] }): { text: string; echo?: string; cmds?: string[] } {
    if (m.lead !== undefined || (m.cmds !== undefined && m.cmds.length > 0)) {
      const text = m.lead !== undefined ? m.text.slice(m.lead) : m.text;
      const first = /^\/([^\s/]+)/.exec(text)?.[1];
      const cmds = m.cmds !== undefined && m.cmds.length > 0 ? m.cmds : first === undefined ? undefined : [first];
      return { text, ...(cmds === undefined ? {} : { cmds }) };
    }
    return m.result === undefined ? { text: m.text } : { text: m.text.slice(0, m.result), echo: m.text.slice(m.result + 1) };
  }

  // a message as compaction sees it: without the inserted skill prefix (#240)
  export function without_lead(root: Root): Root {
    return root.lead !== undefined && root.lead > 0 ? { ...root, text: root.text.slice(root.lead) } : root;
  }

  export function lead_of(pages: Array<{ lead?: number }>): number | undefined {
    return pages.find((p) => p.lead !== undefined)?.lead;
  }

  export function lead_text(mem: Memory, a: number, b: number): string {
    for (let k = a; k < b; k++) {
      const root = Memory.at(mem, k);
      if (root.lead !== undefined && root.lead > 0) {
        return root.text.slice(0, root.lead);
      }
    }
    return "";
  }

  // an app note or unclaimed thinking for the chat page, before the message to come
  export function note(mem: Memory, text: string, kind: "note" | "mind" = "note"): number {
    const at = mem.count;
    Memory.append(mem.dir + NOTES, [JSON.stringify(kind === "mind" ? { at, kind, text } : { at, text })]);
    mem.notes.set(at, [...(mem.notes.get(at) ?? []), { kind, text }]);
    return at;
  }

  export function message(mem: Memory, i: number): Root | null {
    return Number.isInteger(i) && i >= 0 && i < mem.count ? Memory.read(mem, "main", i) : null;
  }

  export function at(mem: Memory, i: number): Root {
    const root = Memory.message(mem, i);
    if (root === null) {
      throw new Error("the chat has no message #" + i);
    }
    return root;
  }

  export function push(mem: Memory, msgs: Msg[]): Root[] {
    const roots = msgs.flatMap(Memory.pages).map((msg, k) => Memory.root(mem.count + mem.open + k, msg));
    const done = roots.findLastIndex((root) => !root.more) + 1;
    const ids = Array.from({ length: done === 0 ? 0 : mem.open + done }, (_, k) => mem.count + k);
    Memory.log(mem, "main", roots);
    mem.open += roots.length - ids.length;
    mem.count += ids.length;
    Memory.laid(mem, ids);
    Memory.fit(mem, true);
    Memory.pump(mem);
    return roots;
  }

  // a message's pages, all of its date
  export function pages(msg: Msg): Msg[] {
    const date = msg.date ?? new Date().toISOString();
    const nl = msg.result === undefined && is_job(msg) ? msg.text.indexOf("\n") : -1;
    const texts = text_pages(msg.text, msg.kind, msg.result ?? (nl >= 0 ? nl : undefined), msg.lead);
    const pics = msg.images ?? [];
    return texts.map((text, k) => {
      const images = k === texts.length - 1 ? pics : [];
      const more = k < texts.length - 1 || msg.more === true ? true : undefined;
      const act = k === texts.length - 1 ? msg.act : undefined;
      const page = k > 0 || msg.page === true ? true : undefined;
      return { ...msg, date, text, images, media: k === 0 ? msg.media : undefined, line: k === 0 ? msg.line : undefined, result: k === 0 ? msg.result : undefined, mind: k === 0 ? msg.mind : undefined, lead: k === 0 ? msg.lead : undefined, cmds: k === 0 ? msg.cmds : undefined, more, page, act };
    });
  }

  export function whole(mem: Memory, from: number): number {
    let [k, size] = [mem.count, 0];
    for (; k > from; k--) {
      const root = Memory.at(mem, k - 1);
      size += root.lead !== undefined && root.lead > 0 ? Memory.bytes(Memory.show(Memory.without_lead(root))) : root.size;
      if (k < mem.count && size > config.MEMORY_CONTEXT) {
        return k;
      }
    }
    return k;
  }

  // the first message from i on that starts a leaf, or isn't in one: the
  // leaves before it, in a view, hold nothing of it or what comes after
  export function edge(mem: Memory, i: number): number {
    if (i >= mem.grouped) {
      return i;
    }
    for (let j = Memory.leaf_at(mem, i); j < mem.leaves.length; j++) {
      if (mem.leaves[j].x === 0) {
        return mem.leaves[j].a;
      }
    }
    return mem.grouped;
  }

  export function say(mem: Memory, a: number, b: number): Say {
    const ids = Array.from({ length: b - a }, (_, k) => a + k);
    return { text: Memory.joined(mem, a, b), imgs: ids.flatMap((id) => Memory.images(mem, id)) };
  }

  // the text of pages [a, b) of a message, its images left unread
  export function joined(mem: Memory, a: number, b: number): string {
    return Array.from({ length: b - a }, (_, k) => Memory.at(mem, a + k).text).join("");
  }

  export async function image_add(mem: Memory, bytes: Buffer): Promise<string | null> {
    const kind = image_kind(bytes);
    if (kind === null) {
      return null;
    }
    const img = new Bun.Image(bytes);
    const size = await img.metadata().catch(() => null);
    if (size === null) {
      return null;
    }
    const hash = new Bun.CryptoHasher("sha256");
    for (let at = 0; at < bytes.length; at += PIECE) {
      hash.update(bytes.subarray(at, at + PIECE));
      await new Promise((ok) => setImmediate(ok));
    }
    const name = hash.digest("hex").slice(0, 16) + "." + kind.split("/")[1];
    fs.mkdirSync(mem.dir + IMAGES, { recursive: true });
    await Bun.write(mem.dir + IMAGES + name, bytes);
    void Disk.wrote(mem.dir + IMAGES + name);
    return name;
  }

  export async function media_add(mem: Memory, body: ReadableStream<Uint8Array>, file: string, room: Room): Promise<{ name: string } | { error: string }> {
    const named = media_ext(file);
    const tmp = mem.dir + MEDIA_DIR + ".up-" + crypto.randomUUID();
    const hash = new Bun.CryptoHasher("sha256");
    let out: fs.promises.FileHandle | null = null;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let [size, head, done] = [0, Buffer.alloc(0), false];
    try {
      fs.mkdirSync(mem.dir + MEDIA_DIR, { recursive: true });
      out = await fs.promises.open(tmp, "wx");
      reader = body.getReader();
      for (let got = await reader.read(); !got.done; got = await reader.read()) {
        const piece = got.value;
        size += piece.length;
        const why = named === "html" && size > PAGE_MAX ? file + " is over the " + PAGE_MAX / 2 ** 20 + " MB a page may be." : room.take(piece.length);
        if (why !== null) {
          return { error: why };
        }
        head = head.length < HEAD ? Buffer.concat([head, piece]).subarray(0, HEAD) : head;
        hash.update(piece);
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
      done = true;
      const sniffed = image_kind(head)?.split("/")[1] ?? null;
      const picture = (MEDIA.get(named) ?? "").startsWith("image/") && named !== "svg";
      if (picture && sniffed === null) {
        return { error: file + " isn't the image its name says." };
      }
      const ext = picture || named === "" ? sniffed ?? "bin" : named;
      await out.close();
      out = null;
      const name = hash.digest("hex").slice(0, 16) + "." + ext;
      fs.renameSync(tmp, mem.dir + MEDIA_DIR + name);
      await Disk.wrote(mem.dir + MEDIA_DIR + name);
      return { name };
    } finally {
      room.end();
      if (!done && reader !== null) {
        reader.cancel().catch(() => {});
      }
      if (out !== null) {
        await out.close().catch(() => {});
      }
      try {
        fs.rmSync(tmp, { force: true });
      } catch {}
    }
  }

  export function media_file(mem: Memory, name: string): string | null {
    const file = mem.dir + MEDIA_DIR + name;
    return STORED.test(name) && fs.existsSync(file) ? file : Memory.image_file(mem, name);
  }

  // another agent's stored file, kept in this one's store too (#169)
  export function media_keep(mem: Memory, file: string, name: string): void {
    const to = mem.dir + MEDIA_DIR + name;
    if (!fs.existsSync(to)) {
      fs.mkdirSync(mem.dir + MEDIA_DIR, { recursive: true });
      try {
        fs.linkSync(file, to);
      } catch {
        fs.copyFileSync(file, to);
      }
    }
  }

  export function image_file(mem: Memory, name: string): string | null {
    const file = mem.dir + IMAGES + name;
    return /^[0-9a-f]{16}\.(png|jpeg|gif|webp)$/.test(name) && fs.existsSync(file) ? file : null;
  }

  export function image_list(mem: Memory, raw: string[]): Img[] {
    const names = raw.filter((name) => Memory.image_file(mem, name) !== null);
    return names.map((name) => {
      const data = fs.readFileSync(mem.dir + IMAGES + name).toString("base64");
      return { type: "image/" + name.split(".")[1], data };
    });
  }

  export function images(mem: Memory, id: number): Img[] {
    return Memory.image_list(mem, Memory.message(mem, id)?.images ?? []);
  }

  export function built(mem: Memory, l: number, i: number): boolean {
    return mem.nodes.has(Memory.slot(l, i));
  }

  export function node(mem: Memory, part: Part): string | null {
    const slot = Memory.slot(part.l, part.i);
    return mem.nodes.get(slot) ?? Memory.read(mem, "tree", slot)?.text ?? null;
  }

  export function roots(count: number): Part[] {
    const out: Part[] = [];
    for (let l = 30, id = 0; l >= 0; l--) {
      if (id + 2 ** l <= count) {
        out.push({ l, i: id / 2 ** l });
        id += 2 ** l;
      }
    }
    return out;
  }

  export function down(mem: Memory, part: Part, keys: Set<number> | null): Part[] {
    const key = Memory.slot(part.l, part.i);
    const text = Memory.node(mem, part);
    if (text !== null) {
      mem.nodes.set(key, text);
    }
    if (part.l === 0 || (text !== null && (keys === null || keys.has(key)))) {
      return [part];
    }
    return Memory.halves(part).flatMap((half) => Memory.down(mem, half, keys));
  }

  export function halves(part: Part): Part[] {
    return part.l === 0 ? [] : [{ l: part.l - 1, i: 2 * part.i }, { l: part.l - 1, i: 2 * part.i + 1 }];
  }

  // a team message waits for its line from the agent's memory (fill)
  export function source(mem: Memory, l: number, i: number): string | null {
    if (l === 0) {
      const leaf = mem.leaves[i] as Leaf | undefined;
      const root = leaf === undefined || leaf.work ? null : Memory.message(mem, leaf.a);
      return leaf?.work === true ? Memory.worked(mem, i) : root === null ? null : root.line ?? (root.kind === "team" ? null : Memory.show(Memory.without_lead(root)));
    }
    const [a, b] = Memory.halves({ l, i }).map((half) => Memory.node(mem, half));
    return a === null || b === null ? null : Memory.flat(a) + "\n" + Memory.flat(b);
  }

  // the pages [a, b) of the message page i is one of
  export function pages_of(mem: Memory, i: number): [number, number] {
    let [a, b] = [i, i + 1];
    while (a > 0 && Memory.page_of(Memory.at(mem, a - 1), Memory.at(mem, a))) {
      a--;
    }
    while (b < mem.count && Memory.page_of(Memory.at(mem, b - 1), Memory.at(mem, b))) {
      b++;
    }
    return [a, b];
  }

  // a later page is marked (Memory.pages); one logged before that mark is
  // after a "more" page of the same kind and date, but an import marks every
  // message "more", so an unmarked import is a message of its own
  export function page_of(up: Msg, m: Msg): boolean {
    if (m.page !== undefined) {
      return m.page;
    }
    return m.imported !== true && up.more === true && up.kind === m.kind && up.date === m.date;
  }

  export function ctx(l: number, i: number): number {
    return l === 0 ? i : (i + 1) * 2 ** l;
  }

  export function first(mem: Memory, side = 0): number {
    return (mem.ready[side][0] ?? [])[0] ?? mem.leaves.length;
  }

  // whether the leaves before message end are summarized
  export function built_to(mem: Memory, end: number): boolean {
    return Memory.first(mem) >= Memory.leaf_at(mem, end);
  }

  // the leaves before message end not summarized yet
  export function unbuilt(mem: Memory, end: number): number {
    const queue = mem.ready[0][0] ?? [];
    const leaves = Memory.leaf_at(mem, end);
    const k = queue.findIndex((i) => i >= leaves);
    return k < 0 ? queue.length : k;
  }

  export function ready(mem: Memory, { l, i }: Part, on: boolean): void {
    const queue = (mem.ready[Memory.side(mem, l, i)][l] ??= []);
    let [a, z] = [0, queue.length];
    while (a < z) {
      const m = (a + z) >> 1;
      [a, z] = queue[m] < i ? [m + 1, z] : [a, m];
    }
    if (on !== (queue[a] === i)) {
      queue.splice(a, on ? 0 : 1, ...(on ? [i] : []));
    }
  }

  export function side(mem: Memory, l: number, i: number): number {
    const last = (i + 1) * 2 ** l - 1;
    const side = mem.sides.get(last) ?? (Memory.message(mem, mem.leaves[last]?.a ?? -1)?.imported === true ? 1 : 0);
    mem.sides.set(last, side);
    return side;
  }

  export function wake(mem: Memory): void {
    if (mem.waking || mem.wait.size === 0) {
      return;
    }
    mem.waking = true;
    queueMicrotask(() => {
      mem.waking = false;
      [...mem.wait].forEach((check) => check());
    });
  }

  export function pump(mem: Memory): void {
    if (mem.done || mem.busy || mem.pumping) {
      return;
    }
    mem.pumping = true;
    let stored = false;
    try {
      while (!mem.done && !mem.busy) {
        const one = Memory.next(mem);
        if (one === null) {
          mem.burst = null;
          if (mem.lazy && mem.settlers.size === 0) {
            mem.demand = 0;
          }
          if (stored) {
            Memory.fit(mem);
          }
          return;
        }
        if (Memory.bytes(one.text) <= config.SUMMARY_BYTES) {
          Memory.store(mem, one);
          stored = true;
        } else {
          const upto = Math.min(Memory.ctx(one.l, one.i), Memory.first(mem, Memory.side(mem, one.l, one.i)));
          mem.busy = true;
          try {
            if (stored || Memory.end(mem.seen) < upto) {
              Memory.fit(mem, false, upto);
            }
            Memory.job(mem, one.l, one.i, one.text);
          } catch (err) {
            mem.busy = false;
            throw err;
          }
          return;
        }
      }
    } finally {
      mem.pumping = false;
    }
  }

  export function needed(mem: Memory, view: View, side: number, limit?: number): (Part & { text: string }) | null {
    if (!(view.size > view.high || view.batch)) {
      return null;
    }
    const end = Memory.end(view);
    let best: { d: number; part: Part & { text: string } } | null = null;
    for (let k = 0; k + 1 < view.parts.length; k++) {
      const [a, b] = [view.parts[k], view.parts[k + 1]];
      if (a.i % 2 !== 0 || b.l !== a.l || b.i !== a.i + 1) {
        continue;
      }
      if (!Memory.built(mem, a.l, a.i) || !Memory.built(mem, b.l, b.i)) {
        continue;
      }
      const up = { l: a.l + 1, i: a.i / 2 };
      if (limit !== undefined && Memory.span(up)[1] >= limit) {
        continue;
      }
      if (Memory.built(mem, up.l, up.i) || Memory.side(mem, up.l, up.i) !== side) {
        continue;
      }
      const text = Memory.source(mem, up.l, up.i);
      if (text === null) {
        continue;
      }
      const d = Memory.due(end, a);
      if (best === null || d > best.d) {
        best = { d, part: { ...up, text } };
      }
    }
    return best?.part ?? null;
  }

  export function next(mem: Memory): (Part & { text: string }) | null {
    for (const side of [0, 1]) {
      if (mem.hold[side] !== null) {
        continue;
      }
      const lazy = side === 0 && mem.lazy;
      if (lazy && mem.demand <= 0) {
        continue;
      }
      for (const i of mem.ready[side][0] ?? []) {
        if (lazy && i >= mem.demand) {
          break;
        }
        const text = Memory.source(mem, 0, i);
        if (text !== null) {
          return { l: 0, i, text };
        }
      }
      const limit = lazy ? mem.demand : undefined;
      const view = Memory.needed(mem, mem.view, side, limit);
      if (view !== null) {
        return view;
      }
      if (lazy) {
        continue;
      }
      const seen = Memory.needed(mem, mem.seen, side, limit);
      if (seen !== null) {
        return seen;
      }
      const list: Array<Part & { text: string }> = [];
      for (let l = 1; l < mem.ready[side].length; l++) {
        for (const i of mem.ready[side][l] ?? []) {
          const text = Memory.source(mem, l, i);
          if (text !== null) {
            list.push({ l, i, text });
            break;
          }
        }
      }
      list.sort((a, b) => Memory.ctx(a.l, a.i) - Memory.ctx(b.l, b.i));
      if (list.length > 0) {
        return list[0];
      }
    }
    return null;
  }

  export function pause(mem: Memory): void {
    mem.burst = null;
    mem.pauses += 1;
    mem.hold[1] = "paused";
    mem.calls.forEach((sum, call) => sum.kind === "import" && call.stop());
  }

  export function quiesce(mem: Memory): void {
    mem.demand = 0;
    mem.burst = null;
    mem.quiesces += 1;
    if (mem.again !== null) {
      mem.again = null;
      Memory.wake(mem);
    }
    mem.calls.forEach((sum, call) => sum.kind === "compactor" && call.stop());
    for (const s of [...mem.settlers.values()]) {
      s.cancel();
    }
  }

  export function todo(mem: Memory, part: Part): Part[] {
    if (Memory.built(mem, part.l, part.i)) {
      return [];
    }
    const halves = Memory.halves(part);
    const here = halves.every((half) => Memory.built(mem, half.l, half.i)) ? [part] : [];
    return [...here, ...halves.flatMap((half) => Memory.todo(mem, half))];
  }

  export function job(mem: Memory, l: number, i: number, text: string): void {
    mem.busy = true;
    Memory.build(mem, l, i, text).finally(() => {
      mem.busy = false;
      if (mem.done) {
        return;
      }
      Memory.fit(mem);
      if (mem.lazy) {
        queueMicrotask(() => {
          if (!mem.done && !mem.busy) {
            Memory.pump(mem);
          }
        });
      } else {
        Memory.pump(mem);
      }
    }).catch((err: unknown) => {
      console.error("compactor: node " + l + "/" + i + ": " + err_why(err));
    });
  }

  // a message's line, made in another memory
  export function fill(mem: Memory, i: number, text: string): void {
    if (mem.done || Memory.built(mem, 0, i) || Memory.leaf_root(mem, i) === null) {
      return;
    }
    Memory.store(mem, { l: 0, i, text: Memory.cut(text) });
    Memory.fit(mem);
    Memory.pump(mem);
  }

  export function stop(mem: Memory): void {
    mem.done = true;
    mem.burst = null;
    mem.calls.forEach((_, call) => call.stop());
    for (const s of [...mem.settlers.values()]) {
      s.cancel();
    }
    mem.fds.forEach((fd) => fs.closeSync(fd));
    mem.fds.clear();
    Memory.cache_drop(mem.dir + "\0");
  }

  export async function build(mem: Memory, l: number, i: number, text: string): Promise<void> {
    const own = Memory.served(mem, l, i) === "compactor";
    const quiesces = mem.quiesces;
    const task = { text: Memory.task(mem, l, i) + text + "\n</input>", mark: false };
    const upto = Math.min(Memory.ctx(l, i), Memory.first(mem, Memory.side(mem, l, i)));
    const blocks = [...Memory.blocks(mem, upto, Memory.last(mem, Memory.before(mem.seen.parts, upto), config.COMPACTOR_CONTEXT), [], false), task];
    const { lines, end } = await Memory.ask_till_fits(mem, l, i, blocks, own ? quiesces : null);
    if (mem.done || (own && mem.quiesces !== quiesces)) {
      return;
    }
    if (lines.length === 0 && Memory.cut_short(end)) {
      throw new Error(end.text);
    }
    if (lines.length === 0) {
      console.error("compactor: node " + l + "/" + i + ": " + (end.ok ? "an empty line" : end.text) + "; clipped");
    }
    const line = Memory.cut(lines.length === 0 ? Memory.flat(text) : Memory.shortest(lines));
    Memory.store(mem, { l, i, text: line });
  }

  export async function ask_till_fits(mem: Memory, l: number, i: number, blocks: Block[], quiesces: number | null): Promise<{ lines: string[]; end: Answered }> {
    const lines: string[] = [];
    let end = await Memory.compact(mem, l, i, Memory.ask(mem, l, i, blocks));
    while (end.ok && end.text.trim() !== "") {
      const line = end.text.trim();
      lines.push(line);
      if (Memory.bytes(line) <= config.SUMMARY_MAX_BYTES || lines.length === TRIES || mem.done || (quiesces !== null && mem.quiesces !== quiesces)) {
        break;
      }
      const note = { text: Memory.over(line), mark: false };
      end = await Memory.compact(mem, l, i, Memory.ask(mem, l, i, [...blocks, note]));
    }
    return { lines, end };
  }

  export function cut_short(end: Answered): boolean {
    return !end.ok && end.stop !== "fail";
  }

  export function shortest(lines: string[]): string {
    return lines.reduce((a, b) => (Memory.bytes(b) < Memory.bytes(a) ? b : a));
  }

  export function served(mem: Memory, l: number, i: number): Served {
    return Memory.side(mem, l, i) === 1 ? "import" : "compactor";
  }

  export function store(mem: Memory, { l, i, text }: Part & { text: string }): void {
    const size = Memory.bytes(text);
    Memory.log(mem, "tree", [{ l, i, text, size }]);
    Memory.ready(mem, { l, i }, false);
    mem.nodes.set(Memory.slot(l, i), text);
    mem.sides.delete((i + 1) * 2 ** l - 1);
    [mem.view, mem.seen].forEach((view) => (view.size += l === 0 && i < Memory.end(view) ? size : 0));
    const up = { l: l + 1, i: i >> 1 };
    if (Memory.built(mem, l, i ^ 1) && !Memory.built(mem, up.l, up.i)) {
      Memory.ready(mem, up, true);
    }
    mem.made?.(l, i);
  }

  export function ask(mem: Memory, l: number, i: number, blocks: Block[]): Call {
    const own = Memory.served(mem, l, i) === "compactor";
    const who = own ? "compactor" : "import";
    const repick = () => Pick.ask(config.COMPACTOR, config.OFFER.catalog);
    const pick = repick();
    const reload = config.RELOAD;
    const pauses = mem.pauses;
    const quiesces = mem.quiesces;
    const start = mem.burst !== null && mem.burst.reload === reload ? { sig: mem.burst.sig, k: mem.burst.k } : undefined;
    mem.burst = null;
    const told: { again: Again | null } = { again: null };
    const call = AskAI.ask({ ...mem.share(), ...pick, blocks, patient: true, repick, start, yields: !own, who }, (ev) => Memory.heard(mem, own, ev, told));
    const done = call.done.then((end) => {
      const picked = end.ok && !mem.done && mem.pauses === pauses && (!own || mem.quiesces === quiesces) && config.RELOAD === reload ? end.picked : undefined;
      mem.burst = picked !== undefined && picked.k > 0 ? { sig: picked.sig, k: picked.k, reload } : null;
      return end;
    });
    return { ...call, done };
  }

  export function heard(mem: Memory, own: boolean, ev: Event, told: { again: Again | null }): void {
    const failed = ev.$ === "Again" ? ev.again : null;
    if (failed !== null) {
      const now = Date.now();
      const line = (own ? "compactor: " : "compactor (import): ") + failed.why.slice(0, 300).replace(/\.$/, "");
      FAILED.forEach((at, seen) => now - at >= LOGGED && FAILED.delete(seen));
      if (!FAILED.has(line)) {
        FAILED.set(line, now);
        console.error(line + "; asking again " + (failed.limit ? "at " + new Date(failed.until).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "in " + Math.ceil((failed.until - now) / 60e3) + " min"));
      }
    }
    const answered = AskAI.answers(ev);
    const asks = ev.$ === "Again" && failed === null && mem.again === told.again;
    const again = failed ?? (asks || answered ? null : mem.again);
    if (ev.$ === "Again") {
      told.again = failed;
    }
    if (own && again !== mem.again) {
      mem.again = again;
      Memory.wake(mem);
    }
  }

  export function compact(mem: Memory, l: number, i: number, call: Call): Call["done"] {
    mem.calls.set(call, { l, i, kind: Memory.served(mem, l, i) });
    return call.done.finally(() => mem.calls.delete(call));
  }

  export function span_duration(mem: Memory, part: Part): string | null {
    const [first, last] = Memory.span_pages(mem, part);
    const a = Date.parse(Memory.message(mem, first)?.date ?? "");
    const b = Date.parse(Memory.message(mem, last)?.date ?? "");
    if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) {
      return null;
    }
    const ms = b - a;
    if (ms < 60e3) {
      return "<1 min";
    }
    const mins = Math.round(ms / 60e3);
    if (mins < 60) {
      return mins + " min";
    }
    const hours = Math.round(mins / 60);
    if (hours < 24) {
      return hours + (hours === 1 ? " hour" : " hours");
    }
    const days = Math.round(hours / 24);
    if (days < 14) {
      return days + (days === 1 ? " day" : " days");
    }
    const weeks = Math.round(days / 7);
    if (days < 60) {
      return weeks + (weeks === 1 ? " week" : " weeks");
    }
    const months = Math.round(days / 30);
    if (days < 365) {
      return months + (months === 1 ? " month" : " months");
    }
    const years = Math.round(days / 365);
    return years + (years === 1 ? " year" : " years");
  }

  // the lines merged named as <chat> shows them
  export function task(mem: Memory, l: number, i: number): string {
    const [a, z] = Memory.span({ l, i });
    const [x, y] = Memory.halves({ l, i }).map((half) => {
      const node = half.l === 0 ? Memory.node(mem, half) : null;
      return node !== null && Memory.is_whole(mem, half.i, node) ? String(half.i) : Memory.ref(half);
    });
    const dur = l > 0 ? Memory.span_duration(mem, { l, i }) : null;
    const scope = String(2 ** l) + " leaves" + (dur === null ? "" : ", " + dur);
    const vars = { a: x, b: y, id: String(a), end: String(z), scope, limit: String(config.SUMMARY_BYTES) };
    return Prompts.prompt(l === 0 ? "leaf" : "merge", vars) + "\n";
  }

  export function split_bytes(text: string, max: number): [string, string] {
    const buf = Buffer.from(text, "utf8");
    if (buf.length <= max) {
      return [text, ""];
    }
    let at = max;
    while (at > 0 && (buf[at] & 0xc0) === 0x80) {
      at--;
    }
    return [buf.subarray(0, at).toString("utf8"), buf.subarray(at).toString("utf8")];
  }

  export function cut(text: string, max = config.SUMMARY_MAX_BYTES): string {
    const [head, rest] = Memory.split_bytes(text, max);
    if (rest === "") {
      return head;
    }
    if (/^\s/.test(rest) || /\s$/.test(head)) {
      return head.trimEnd();
    }
    const space = head.search(/\s+\S+$/);
    return space > 0 && Memory.bytes(head.slice(0, space)) >= Math.floor(max * 3 / 4) ? head.slice(0, space) : head;
  }

  export function over(line: string): string {
    const [cut, rest] = Memory.split_bytes(line, config.SUMMARY_MAX_BYTES);
    return Prompts.prompt("over", { bytes: String(Memory.bytes(line)), limit: String(config.SUMMARY_MAX_BYTES), cut, rest });
  }

  export function text(mem: Memory, part: Part): string {
    return mem.nodes.get(Memory.slot(part.l, part.i)) ?? Prompts.prompt("not-summarized");
  }

  export function size(mem: Memory, part: Part): number {
    return Memory.built(mem, part.l, part.i) ? Memory.bytes(Memory.text(mem, part)) : 0;
  }

  export function fit(mem: Memory, next = false, upto?: number): void {
    const gone: Part[] = [];
    let changed = false;
    const shrink = (view: View): void => {
      const [parts, batch] = [view.parts.length, view.batch];
      if (view.size > view.high || (next && view.batch)) {
        const merged = Memory.merge(mem, view);
        if (next || merged.size <= Math.max(view.high / 2, view.size - view.high)) {
          [view.parts, view.size] = [merged.parts, merged.size];
          gone.push(...merged.gone);
        }
        view.batch = view.size > view.high / 2;
      }
      changed ||= view.parts.length !== parts || view.batch !== batch;
    };
    mem.view.high = config.MEMORY_CONTEXT;
    mem.seen.high = config.COMPACTOR_CONTEXT;
    Memory.reach(mem, mem.view, mem.leaves.length);
    if (mem.talk === null && mem.talk_was === null && mem.tail_at === null) {
      const before = mem.view.parts.length;
      shrink(mem.view);
      if (mem.view.parts.length !== before) {
        mem.std_used = {};
      }
    }
    const seen_to = upto ?? (() => {
      const upcoming = Memory.next(mem);
      return upcoming === null ? mem.leaves.length : Math.min(Memory.ctx(upcoming.l, upcoming.i), Memory.first(mem, Memory.side(mem, upcoming.l, upcoming.i)));
    })();
    Memory.reach(mem, mem.seen, Math.min(mem.leaves.length, seen_to));
    shrink(mem.seen);
    gone.filter((part) => !Memory.held(mem, part)).forEach((part) => mem.nodes.delete(Memory.slot(part.l, part.i)));
    if (changed) {
      Memory.save(mem);
    }
    Memory.wake(mem);
  }

  export function reach(mem: Memory, view: View, end: number): void {
    for (const part of view.parts.splice(Memory.cover(view, end))) {
      view.size -= Memory.size(mem, part);
    }
    for (let i = Memory.end(view); i < end; i++) {
      view.parts.push({ l: 0, i });
      view.size += Memory.size(mem, { l: 0, i });
    }
  }

  export function fitted(mem: Memory): Part[] {
    return (mem.talk === null && mem.talk_was === null && mem.tail_at === null) || mem.view.size <= mem.view.high ? mem.view.parts : Memory.merge(mem, mem.view).parts;
  }

  export function end({ parts }: View): number {
    return parts.length === 0 ? 0 : Memory.span(parts[parts.length - 1])[1] + 1;
  }

  export function cover({ parts }: View, id: number): number {
    let [a, z] = [0, parts.length];
    while (a < z) {
      const m = (a + z) >> 1;
      [a, z] = Memory.span(parts[m])[1] < id ? [m + 1, z] : [a, m];
    }
    return a;
  }

  export function held(mem: Memory, part: Part): boolean {
    return [mem.view, mem.seen].some((view) => {
      const k = Memory.cover(view, Memory.span(part)[0]);
      return k === view.parts.length || view.parts[k].l <= part.l;
    });
  }

  export function due(end: number, pair: Part): number {
    const age_in_its_halves = (end + 1) / 2 ** pair.l;
    return age_in_its_halves - pair.i;
  }

  export function merge(mem: Memory, from: View): { parts: Part[]; size: number; gone: Part[] } {
    const [t, low] = [Memory.end(from), from.high / 2];
    const view: Array<Part | null> = [...from.parts];
    const gone: Part[] = [];
    const next = view.map((_, k) => k + 1);
    const prev = view.map((_, k) => k - 1);
    const heap: Array<{ d: number; k: number; a: Part; b: Part }> = [];
    const over = (x: (typeof heap)[0], y: (typeof heap)[0]) => x.d > y.d || (x.d === y.d && x.k < y.k);
    const swap = (x: number, y: number) => ([heap[x], heap[y]] = [heap[y], heap[x]]);
    const offer = (k: number) => {
      const [a, b] = [view[k], view[next[k]]];
      if (k < 0 || !a || !b || a.i % 2 !== 0 || b.l !== a.l || b.i !== a.i + 1 || !Memory.built(mem, a.l + 1, a.i / 2)) {
        return;
      }
      heap.push({ d: Memory.due(t, a), k, a, b });
      for (let x = heap.length - 1; x > 0 && over(heap[x], heap[(x - 1) >> 1]); x = (x - 1) >> 1) {
        swap(x, (x - 1) >> 1);
      }
    };
    const take = () => {
      const top = heap[0];
      const last = heap.pop();
      if (last !== undefined && heap.length > 0) {
        heap[0] = last;
        for (let x = 0; ; ) {
          const m = [x, 2 * x + 1, 2 * x + 2].reduce((m, c) => (c < heap.length && over(heap[c], heap[m]) ? c : m));
          if (m === x) {
            break;
          }
          swap(x, m);
          x = m;
        }
      }
      return top;
    };
    let size = from.size;
    view.forEach((_, k) => offer(k));
    while (heap.length > 0 && size > low) {
      const { k, a, b } = take();
      const j = next[k];
      if (view[k] !== a || view[j] !== b) {
        continue;
      }
      const up = { l: a.l + 1, i: a.i / 2 };
      size += Memory.size(mem, up) - Memory.size(mem, a) - Memory.size(mem, b);
      [view[k], view[j]] = [up, null];
      next[k] = next[j];
      prev[next[j]] = k;
      gone.push(a, b);
      offer(prev[k]);
      offer(k);
    }
    return { parts: view.filter((part) => part !== null), size, gone };
  }

  export function merging(mem: Memory): boolean {
    return mem.talk === null && mem.talk_was === null && mem.tail_at === null && mem.view.size > mem.view.high && Memory.needed(mem, mem.view, 0, mem.lazy ? mem.demand : undefined) !== null;
  }

  export function settle(mem: Memory, end: number, signal: AbortSignal): Promise<string | null> {
    return new Promise((resolve) => {
      const need = Memory.leaf_at(mem, end);
      let done = false;
      let checking = false;
      const finish = (why: string | null, from_quiesce = false) => {
        if (done) {
          return;
        }
        done = true;
        mem.wait.delete(check);
        mem.settlers.delete(check);
        signal.removeEventListener("abort", on_abort);
        if (mem.lazy && !from_quiesce) {
          if (mem.settlers.size === 0) {
            Memory.quiesce(mem);
          } else {
            mem.demand = Math.max(...[...mem.settlers.values()].map((s) => s.need));
          }
        }
        resolve(why);
      };
      const on_abort = () => finish("Stopped.");
      const check = () => {
        if (done || checking) {
          return;
        }
        checking = true;
        try {
          for (;;) {
            if (signal.aborted || mem.done) {
              return finish("Stopped.");
            }
            if (!Memory.built_to(mem, end)) {
              if (mem.hold[0] !== null) {
                return finish(mem.hold[0]);
              }
              if (mem.busy) {
                return;
              }
              const before_first = Memory.first(mem);
              Memory.pump(mem);
              if (mem.done) {
                return finish("Stopped.");
              }
              if (mem.hold[0] !== null) {
                return finish(mem.hold[0]);
              }
              if (mem.busy) {
                return;
              }
              if (Memory.first(mem) <= before_first) {
                return;
              }
              continue;
            }
            if (mem.talk === null && mem.talk_was === null && mem.tail_at === null) {
              const limit = mem.lazy ? mem.demand : undefined;
              let progressed = false;
              while (mem.view.size > mem.view.high) {
                const need_part = Memory.needed(mem, mem.view, 0, limit);
                if (need_part !== null) {
                  if (mem.hold[0] !== null) {
                    return finish(mem.hold[0]);
                  }
                  if (mem.busy) {
                    return;
                  }
                  Memory.pump(mem);
                  if (mem.done) {
                    return finish("Stopped.");
                  }
                  if (mem.hold[0] !== null) {
                    return finish(mem.hold[0]);
                  }
                  if (mem.busy) {
                    return;
                  }
                  const after_part = Memory.needed(mem, mem.view, 0, limit);
                  if (after_part !== null && after_part.l === need_part.l && after_part.i === need_part.i) {
                    return;
                  }
                  progressed = true;
                  continue;
                }
                const before = mem.view.parts.length;
                Memory.fit(mem, true);
                if (mem.view.parts.length >= before) {
                  break;
                }
                progressed = true;
              }
              if (progressed) {
                continue;
              }
            }
            return finish(null);
          }
        } finally {
          checking = false;
        }
      };
      mem.wait.add(check);
      mem.settlers.set(check, { need: mem.lazy ? need : 0, cancel: () => finish("Stopped.", true) });
      if (mem.lazy && need > mem.demand) {
        mem.demand = need;
      }
      signal.addEventListener("abort", on_abort);
      check();
    });
  }

  export function span(part: Part): [number, number] {
    const a = part.i * 2 ** part.l;
    return [a, a + 2 ** part.l - 1];
  }

  export function flat(text: string): string {
    if (!text.includes("\n")) {
      return text;
    }
    return text.replace(/\s*\n\s*/g, " ");
  }

  export function ref(part: Part): string {
    return part.i * 2 ** part.l + "+" + 2 ** part.l;
  }

  // at: what goes between the id and the text, a zoom's dates (#217)
  export function line(part: Part, text: string, at = ""): string {
    return Memory.ref(part) + at + "|" + Memory.flat(text);
  }

  // a line of the view from its node: a message that is its own line,
  // nothing left out (no image, page or line of its own), is shown word
  // for word under its bare id, as zooming it would add nothing (#207),
  // unless a line of it would read as a line of the view; a </chat> in it
  // never ends the view's
  export function entry(mem: Memory, part: Part, node: string, at = ""): string {
    const line = part.l === 0 && Memory.is_whole(mem, part.i, node) ? part.i + at + "|" + node : Memory.line(part, node, at);
    return line.replace(/<\/chat>/gi, "<\\/chat>");
  }

  export function is_whole(mem: Memory, i: number, node: string): boolean {
    let whole = mem.whole.get(i);
    if (whole === undefined) {
      const root = Memory.leaf_root(mem, i);
      const leaf = Memory.leaf(mem, i);
      const shown = root === null ? "" : Memory.show(leaf?.work === true ? Memory.without_lead(root) : root);
      whole = root !== null && Memory.alone(mem, root) && root.line === undefined && node === shown && !LISTED.test(node);
      mem.whole.set(i, whole);
    }
    return whole;
  }

  // a message that is all there is to it: no images, not a page of one
  export function alone(mem: Memory, root: Root): boolean {
    if ((root.images ?? []).length > 0) {
      return false;
    }
    const [pa, pb] = Memory.pages_of(mem, root.i);
    return pa === root.i && pb === root.i + 1;
  }

  // compact <=16 KiB mini-<chat> overview of a memory (plus <=4 KiB pending),
  // enforcing UTF-8 byte ceilings on both laid history and pending suffix
  export function overview(mem: Memory, at = 0): string {
    const has_pend = Memory.pending(mem).length > 0;
    if (mem.leaves.length === 0 && !has_pend) {
      return "No messages yet.";
    }
    const base: Part[] = [...mem.view.parts];
    for (let i = Memory.end(mem.view); i < mem.leaves.length; i++) {
      base.push({ l: 0, i });
    }
    const format = (parts: Part[]): { lines: string[]; prev: Day | null; bytes: number } => {
      let prev: Day | null = null;
      const lines: string[] = [];
      for (const part of parts) {
        const node = Memory.node(mem, part);
        const date = node === null ? Memory.leaf_date(mem, part.i) : Memory.part_date(mem, part);
        const [head, time_at, next] = day_step(date, prev);
        prev = next;
        lines.push(head + (node === null ? Memory.raw_line(mem, part.i, undefined, time_at) : Memory.entry(mem, part, node, time_at)));
      }
      return { lines, prev, bytes: Memory.bytes(lines.join("\n")) };
    };
    const total = base.reduce((n, part) => n + Memory.size(mem, part), 0);
    let cur = { parts: base, size: total };
    let shown = format(cur.parts);
    if (shown.bytes > OVERVIEW_BUDGET) {
      for (let high = OVERVIEW_BUDGET * 2; shown.bytes > OVERVIEW_BUDGET; ) {
        const merged = Memory.merge(mem, { parts: cur.parts, size: cur.size, high, batch: false });
        if (merged.parts.length >= cur.parts.length) {
          break;
        }
        cur = { parts: merged.parts, size: merged.size };
        shown = format(cur.parts);
        if (shown.bytes <= OVERVIEW_BUDGET) {
          break;
        }
        const excess = shown.bytes - OVERVIEW_BUDGET;
        const next_high = Math.max(1024, Math.min(high - 1, (cur.size - excess) * 2));
        if (next_high >= high) {
          break;
        }
        high = next_high;
      }
    }
    const laid = shown.lines.join("\n");
    const pend = pending_block(mem, OVERVIEW_PENDING - (laid === "" ? 0 : 1), shown.prev);
    if (laid === "") {
      return pend === "" ? "No messages yet." : pend;
    }
    const laid_budget = OVERVIEW_BUDGET;
    const paged = page_utf8(laid, at, laid_budget);
    if (pend !== "" && (at === 0 || paged.done)) {
      return paged.text === "" ? pend : paged.text + "\n" + pend;
    }
    return paged.text === "" ? "No messages yet." : paged.text;
  }

  export function before(view: Part[], end: number): Part[] {
    return view.filter((part) => Memory.span(part)[1] < end);
  }

  export function last(mem: Memory, parts: Part[], most: number): Part[] {
    let [k, size] = [parts.length, 0];
    for (; k > 0; k--) {
      const part = parts[k - 1];
      const n = Memory.built(mem, part.l, part.i) ? Memory.bytes(Memory.entry(mem, part, Memory.text(mem, part))) + 1 : 0;
      if (size + n > most) {
        break;
      }
      size += n;
    }
    return parts.slice(k);
  }

  // the view before message end
  export function view(mem: Memory, end = mem.count, parts = mem.view.parts, talk: number | null = null, cuts: number[] = [], head: string | null = null, attach = false, media_of?: (text: string) => Media[]): Block[] {
    return talk !== null ? Memory.talking(mem, end, parts, talk, cuts, head, attach, media_of) : Memory.blocks(mem, Memory.leaf_at(mem, end), parts);
  }

  // the view of the parts before leaf end, and lines after them
  export function blocks(mem: Memory, end: number, parts: Part[], more: Array<{ j: number; text?: string }> = [], dated = true): Block[] {
    let prev: Day | null = null;
    const lines: string[] = [];
    for (const part of parts.flatMap((part) => Memory.upto(mem, part, end))) {
      const node = Memory.node(mem, part);
      if (node === null) {
        continue;
      }
      if (dated) {
        const [head, at, next] = day_step(Memory.part_date(mem, part), prev);
        prev = next;
        lines.push(head + Memory.entry(mem, part, node, at) + "\n");
      } else {
        lines.push(Memory.entry(mem, part, node) + "\n");
      }
    }
    for (const item of more) {
      const [head, at, next] = day_step(Memory.leaf_date(mem, item.j), prev);
      prev = next;
      lines.push(head + Memory.raw_line(mem, item.j, item.text, at) + "\n");
    }
    const whole = Math.floor(lines.length / BLOCK);
    const blocks: Block[] = [{ text: "<chat>\n", mark: whole === 0 }];
    for (let k = 0; k < whole; k++) {
      blocks.push({ text: lines.slice(k * BLOCK, (k + 1) * BLOCK).join(""), mark: k === whole - 1 });
    }
    blocks.push({ text: lines.slice(whole * BLOCK).join("") + "</chat>\n", mark: false });
    return blocks;
  }

  export function talk_prefix(mem: Memory, end: number, parts: Part[], talk: number): string {
    const before = parts.flatMap((part) => Memory.upto(mem, part, Memory.leaf_at(mem, Math.min(talk, end))));
    let prev: Day | null = null;
    const lines = before.flatMap((part) => {
      const text = Memory.node(mem, part);
      if (text === null) {
        return [];
      }
      const [head, at, next] = day_step(Memory.part_date(mem, part), prev);
      prev = next;
      return [head + Memory.entry(mem, part, text, at) + "\n"];
    });
    return "<chat>\n" + lines.join("") + Prompts.prompt("talking", { id: String(Memory.leaf_of(mem, talk)) }) + "\n";
  }

  export function talking(mem: Memory, end: number, parts: Part[], talk: number, cuts: number[], head: string | null = null, attach = false, media_of?: (text: string) => Media[]): Block[] {
    const prefix = head ?? Memory.talk_prefix(mem, end, parts, talk);
    const segs: Array<{ text: string; imgs?: Img[]; media?: Media[]; past?: boolean }> = [{ text: prefix }];
    const stops = [...new Set(cuts.filter((c) => c > talk && c < end))].sort((a, b) => a - b);
    if (end > talk) {
      stops.push(end);
    }
    let prev = last_day(prefix);
    let at = talk;
    const seen = new Set<string>();
    for (const to of stops) {
      let text = "";
      const imgs: Img[] = [];
      const media: Media[] = [];
      for (let i = at; i < to; i++) {
        const msg = Memory.at(mem, i);
        const [day_head, time_at, next] = day_step(msg.date, prev);
        prev = next;
        text += day_head + Memory.talk_line(mem, i, time_at) + "\n";
        if (attach && (msg.kind === "user" || msg.kind === "work" || msg.kind === "team")) {
          imgs.push(...Memory.images(mem, i));
          if (media_of !== undefined) {
            for (const m of media_of(msg.text)) {
              if (!seen.has(m.path)) {
                seen.add(m.path);
                media.push(m);
              }
            }
          }
        }
      }
      segs.push({ text, ...(imgs.length > 0 ? { imgs } : {}), ...(media.length > 0 ? { media } : {}), ...(imgs.length > 0 || media.length > 0 ? { past: true } : {}) });
      at = to;
    }
    const last = segs.length - 1;
    const blocks: Block[] = segs.map((s, k) => ({ ...s, mark: k === last }));
    blocks.push({ text: "</chat>\n", mark: false });
    return blocks;
  }

  export function upto(mem: Memory, part: Part, end: number): Part[] {
    const [a, z] = Memory.span(part);
    if (a >= end) {
      return [];
    }
    if (z < end && (part.l === 0 || Memory.node(mem, part) !== null)) {
      return [part];
    }
    return Memory.halves(part).flatMap((half) => Memory.upto(mem, half, end));
  }

  // a message whole, under the id of the leaf it starts in: bare if it is
  // that leaf, whole (unless a line of it would read as a line of the view)
  export function talk_line(mem: Memory, i: number, at: string): string {
    const root = Memory.at(mem, i);
    const j = Memory.leaf_of(mem, i);
    const shown = Memory.show(root);
    if (LISTED.test(shown)) {
      return Memory.line({ l: 0, i: j }, shown, at).replace(/<\/chat>/gi, "<\\/chat>");
    }
    const whole = Memory.alone(mem, root) && Memory.leaf_root(mem, j)?.i === i;
    return (whole ? String(j) : Memory.ref({ l: 0, i: j })) + at + "|" + shown.replace(/<\/chat>/gi, "<\\/chat>");
  }

  export function talk_room(input: number): number {
    return input * TOKEN * TALK_SHARE - config.MEMORY_CONTEXT;
  }

  export function tail_room(input: number): number {
    return Math.floor(input * TOKEN * TAIL_SHARE);
  }

  export function tail_lines(mem: Memory, from: number, end: number, room: number): Array<{ j: number; text: string }> | null {
    let size = 0;
    let prev: Day | null = from > 0 ? stamp(Memory.leaf_date(mem, from - 1)) : null;
    const out: Array<{ j: number; text: string }> = [];
    for (let j = from; j < end; j++) {
      const text = Memory.flat(Memory.leaf_text(mem, j));
      const [head, at, next] = day_step(Memory.leaf_date(mem, j), prev);
      prev = next;
      size += Memory.bytes(head + Memory.raw_line(mem, j, text, at) + "\n");
      if (size > room) {
        return null;
      }
      out.push({ j, text });
    }
    return out;
  }

  export function talk_size(mem: Memory, end = mem.count, from = mem.talk ?? end): number {
    let size = 0;
    let prev: Day | null = from > (mem.talk ?? 0) ? stamp(Memory.at(mem, from - 1).date) : mem.talk_head === null ? null : last_day(mem.talk_head);
    for (let i = from; i < end; i++) {
      let info = mem.talked.get(i);
      if (info === undefined) {
        const d = stamp(Memory.at(mem, i).date);
        info = { bytes: Memory.bytes(Memory.talk_line(mem, i, " · " + d.time)) + 1, day: d.day, weekday: d.weekday, zone: d.zone };
        mem.talked.set(i, info);
      }
      if (prev === null || info.day !== prev.day || info.zone !== prev.zone) {
        const need_zone = prev === null || info.zone !== prev.zone;
        size += Memory.bytes("## " + info.day + " " + info.weekday + (need_zone ? " " + info.zone : "") + "\n");
      }
      prev = info;
      size += info.bytes;
    }
    return size;
  }

  export function last_turn(mem: Memory): number {
    for (let i = mem.count - 1; i >= 0; i--) {
      const root = Memory.at(mem, i);
      if ((root.kind === "user" || root.kind === "work") && !root.imported) {
        while (i > 0 && Memory.at(mem, i - 1).more) {
          i--;
        }
        return i;
      }
    }
    return mem.count;
  }

  export function part(mem: Memory, id: number, n: number): Part | null {
    const l = Math.log2(n);
    const ok = Number.isInteger(id) && Number.isInteger(l) && id >= 0 && id % n === 0 && id + n <= mem.leaves.length;
    return ok ? { l, i: id / n } : null;
  }

  // the part a ref (id+n) names
  export function part_of_ref(mem: Memory, ref: string): Part | null {
    const [id, n] = ref.split("+").map(Number);
    return Memory.part(mem, id, n);
  }

  // a leaf whole, as it was summarized (a message a line stands for
  // whole): a single-page leaf or a chunked leaf, laid or for now
  export function zoom(mem: Memory, id: number, n: number, at: number, depth = 1): string {
    const now = n === 1 && Number.isInteger(id) && Memory.leaf(mem, id) !== undefined;
    const part = Memory.part(mem, id, n) ?? (now ? { l: 0, i: id } : null);
    const leaf = part === null || n !== 1 ? null : Memory.leaf(mem, id) ?? null;
    if (part === null) {
      const roots = Memory.roots(mem.leaves.length).map((root) => Memory.ref(root)).join(", ");
      return "No line " + id + "+" + n + ": n is a power of 2, id a multiple of n. The tree's roots: " + roots + ".";
    }
    if (leaf?.work === true) {
      return id + " · " + Memory.span_when(mem, part) + "|" + clip_page(Memory.worked(mem, id, true), at);
    }
    const root = leaf === null ? null : Memory.at(mem, leaf.a);
    if (root !== null) {
      const images = at === 0 ? root.images : undefined;
      return id + " · " + Memory.when(root.date) + "|" + Memory.show({ ...root, text: clip_page(root.text, at), images });
    }
    const down = Math.min(depth, part.l);
    const count = 2 ** down;
    const l = part.l - down;
    const start = part.i * count;
    const lines = Array.from({ length: count }, (_, k) => {
      const child = { l, i: start + k };
      const node = Memory.node(mem, child);
      const when = " · " + Memory.span_when(mem, child);
      return node === null ? Memory.line(child, Prompts.prompt("not-summarized"), when) : Memory.entry(mem, child, node, when);
    });
    return clip_page(lines.join("\n"), at);
  }

  export async function search(mem: Memory, pattern: string, kind: SearchKind = "all", from?: number, to?: number, signal?: AbortSignal): Promise<{ text: string; fail: boolean }> {
    if (signal?.aborted) {
      return { text: "search_memory aborted.", fail: true };
    }
    const laid = mem.leaves.length;
    const grouped = mem.grouped;
    const count = mem.count;
    const leaves = [...mem.leaves, ...Memory.pending(mem)];
    const total = leaves.length;
    const lo = Math.max(0, from ?? 0);
    const hi = Math.min(total, to ?? total);
    if (lo >= hi) {
      return { text: "No matches.", fail: false };
    }
    const leaf_of_j = (j: number): Leaf => leaves[j];
    const end_of_j = (j: number): Leaf => {
      if (j + 1 === laid) {
        return { a: grouped, x: 0, work: true };
      }
      return j + 1 < total ? leaves[j + 1] : { a: count, x: 0, work: false };
    };
    const want = (k: Kind): boolean => kind === "all"
      || (kind === "user" && k === "user")
      || (kind === "reply" && k === "reply")
      || (kind === "chat" && (k === "user" || k === "reply"))
      || (kind === "work" && (k === "tool" || k === "echo" || k === "work"));
    const skip = (m: Root): boolean => {
      if (m.kind === "tool") {
        const call = m.result === undefined ? m.text : m.text.slice(0, m.result);
        const name = m.tool !== undefined && m.tool !== "" ? tool_name(m.tool) : call_parse(call).name;
        return name === "zoom" || name === "search_memory";
      }
      if (m.kind === "echo") {
        const name = tool_name(m.tool ?? "");
        return name === "zoom" || name === "search_memory";
      }
      return false;
    };
    const footer = (oldest: number) => "\n[output capped at " + CAP + " chars; older matches exist — pass to=" + oldest + " to continue, or narrow pattern/range]";

    type WorkMsg = { pb: number; m: Root; body: string | null };
    const held: { at: { q: number; msg: WorkMsg } | null } = { at: null };
    const load_work = (q: number, keep: boolean): WorkMsg => {
      if (held.at !== null && held.at.q === q) {
        return held.at.msg;
      }
      const [pa, pb] = Memory.pages_of(mem, q);
      const m = Memory.at(mem, pa);
      const need = !skip(m) && want(m.kind);
      let body: string | null = null;
      if (need) {
        const parts = [Memory.without_lead(m).text];
        for (let k = pa + 1; k < pb; k++) {
          parts.push(Memory.at(mem, k).text);
        }
        body = parts.join("");
      }
      const msg: WorkMsg = { pb, m, body };
      if (keep) {
        held.at = { q, msg };
      }
      return msg;
    };

    const deadline = Date.now() + SEARCH_TIMEOUT;
    const run: { worker: Worker | null; url: string | null; seq: number } = { worker: null, url: null, seq: 0 };
    const match_batch = (texts: string[]): Promise<Array<[number, number, number]>> => {
      if (signal?.aborted) {
        return Promise.reject(new SearchStop("abort"));
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        return Promise.reject(new SearchStop("timeout"));
      }
      if (run.worker === null) {
        run.url = URL.createObjectURL(new Blob([SEARCH_WORKER], { type: "application/javascript" }));
        run.worker = new Worker(run.url);
        run.worker.postMessage({ pattern });
      }
      const w = run.worker;
      const id = ++run.seq;
      return new Promise((resolve, reject) => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", on_abort);
          w.onmessage = null;
          w.onerror = null;
        };
        const kill = (err: Error) => {
          done();
          w.terminate();
          run.worker = null;
          reject(err);
        };
        const on_abort = () => kill(new SearchStop("abort"));
        const timer = setTimeout(() => kill(new SearchStop("timeout")), left);
        signal?.addEventListener("abort", on_abort, { once: true });
        w.onmessage = (ev: MessageEvent<{ id: number; hits: Array<[number, number, number]> }>) => {
          if (ev.data.id !== id) {
            return;
          }
          done();
          resolve(ev.data.hits);
        };
        w.onerror = (ev: ErrorEvent) => kill(new Error(ev.message || "search worker failed"));
        w.postMessage({ id, texts });
      });
    };

    type Candidate = { id: number; date: string; label: string; text: string };
    const hits: Array<{ id: number; line: string }> = [];
    let batch: Candidate[] = [];
    let batch_chars = 0;
    let last_hit_id = -1;
    let chars = 0;
    let capped = false;
    const flush = async (): Promise<boolean> => {
      if (batch.length === 0) {
        return false;
      }
      const items = batch;
      batch = [];
      batch_chars = 0;
      const found_hits = await match_batch(items.map((c) => c.text));
      for (const [idx, index, len] of found_hits) {
        const c = items[idx];
        if (c.id === last_hit_id) {
          continue;
        }
        last_hit_id = c.id;
        const found = c.id + " · " + Memory.when(c.date) + " · " + c.label + " | " + search_snippet(c.text, index, len);
        const sep = hits.length === 0 ? 0 : 1;
        if (hits.length === 0 || chars + sep + found.length <= CAP) {
          hits.push({ id: c.id, line: found });
          chars += sep + found.length;
        } else {
          capped = true;
          while (hits.length > 1 && chars + footer(hits[hits.length - 1].id).length > CAP) {
            const dropped = hits.pop();
            if (dropped !== undefined) {
              chars -= 1 + dropped.line.length;
            }
          }
          return true;
        }
      }
      return false;
    };

    try {
      for (let j = hi - 1; j >= lo; j--) {
        if (signal?.aborted) {
          return { text: "search_memory aborted.", fail: true };
        }
        if (Date.now() >= deadline) {
          return { text: "search_memory timed out (pattern may be too complex or backtracking).", fail: true };
        }
        const leaf = leaf_of_j(j);
        if (!leaf.work) {
          const m = Memory.at(mem, leaf.a);
          if (!skip(m) && want(m.kind)) {
            const text = Memory.without_lead(m).text;
            batch.push({ id: j, date: m.date, label: kind_label(m), text });
            batch_chars += text.length;
          }
        } else {
          const end = end_of_j(j);
          for (let q = leaf.a; q < end.a || (q === end.a && end.x > 0); ) {
            const msg = load_work(q, q === leaf.a && leaf.x > 0);
            if (msg.body !== null) {
              const { m, body } = msg;
              const cut = (q === leaf.a && leaf.x > 0) || (q === end.a && end.x > 0);
              const head = kind_label(m) + ": ";
              let text: string;
              if (m.line !== undefined && (m.kind === "tool" || cut)) {
                const label = m.line.startsWith(head) ? head.length : 0;
                const start = q === leaf.a ? Math.max(label, leaf.x) : label;
                const stop = q === end.a ? Math.max(label, end.x) : m.line.length;
                text = start < stop ? m.line.slice(start, stop) : "";
              } else {
                const start = Math.max(0, q === leaf.a ? leaf.x - head.length : 0);
                const stop = Math.min(body.length, q === end.a ? Math.max(0, end.x - head.length) : body.length);
                text = start < stop ? body.slice(start, stop) : "";
              }
              if (text !== "" || (body.length === 0 && !cut)) {
                batch.push({ id: j, date: m.date, label: kind_label(m), text });
                batch_chars += text.length;
              }
            }
            q = msg.pb;
          }
        }
        if (held.at !== null && held.at.q > leaf.a) {
          held.at = null;
        }
        if (batch.length >= SEARCH_BATCH_ITEMS || batch_chars >= SEARCH_BATCH_CHARS || (batch.length > 0 && chars >= CAP - 300)) {
          if (await flush()) {
            break;
          }
        }
      }
      if (!capped) {
        await flush();
      }
    } catch (err) {
      if (err instanceof SearchStop) {
        return { text: err.why === "abort" ? "search_memory aborted." : "search_memory timed out (pattern may be too complex or backtracking).", fail: true };
      }
      return { text: "search_memory failed: " + err_why(err), fail: true };
    } finally {
      run.worker?.terminate();
      if (run.url !== null) {
        URL.revokeObjectURL(run.url);
      }
    }
    if (hits.length === 0) {
      return { text: "No matches.", fail: false };
    }
    const body = hits.map((h) => h.line).join("\n");
    return { text: capped ? body + footer(hits[hits.length - 1].id) : body, fail: false };
  }

  export function span_when(mem: Memory, part: Part): string {
    const [a, b] = Memory.span_pages(mem, part);
    const single = a === b || Memory.pages_of(mem, a)[1] > b;
    return Memory.when(Memory.at(mem, a).date, single ? undefined : Memory.at(mem, b).date);
  }

  export function leaf_date(mem: Memory, j: number): string {
    return Memory.at(mem, Memory.leaf_pages(mem, j)[0]).date;
  }

  export function part_date(mem: Memory, part: Part): string {
    return Memory.leaf_date(mem, Memory.span(part)[0]);
  }

  export function clock(iso: string): string {
    const x = stamp(iso);
    return x.day + " " + x.weekday + " " + x.time + " " + x.zone;
  }

  // the first and last page a part holds some of
  export function span_pages(mem: Memory, part: Part): [number, number] {
    const [a, z] = Memory.span(part);
    return [Memory.leaf_pages(mem, a)[0], Memory.leaf_pages(mem, z)[1] - 1];
  }

  // when messages were sent: one's minute, or the first's and the last's,
  // in the server's time zone and its offset from UTC, as Ki keeps no
  // user's zone (#217)
  export function when(a: string, b?: string, card = false): string {
    const x = stamp(a);
    const y = b === undefined ? null : stamp(b);
    if (card) {
      const full = (d: ReturnType<typeof stamp>) => d.day + " " + d.time + ":" + d.seconds;
      return y === null ? full(x) : full(x) + " – " + full(y);
    }
    if (y === null) {
      return x.day + " " + x.time + " " + x.zone;
    }
    const end = (x.day === y.day ? "" : y.day + " ") + y.time + " " + y.zone;
    return x.day + " " + x.time + (x.zone === y.zone ? "" : " " + x.zone) + " – " + end;
  }

  // the page the turn on view starts at: its last user's or work message
  // whole in the view, else its first, else the first in no leaf
  export function turn(mem: Memory): number {
    const whole = mem.view.parts.slice(mem.view.parts.findLastIndex((part) => part.l > 0) + 1);
    const user = whole.findLast((part) => mem.leaves[part.i].x === 0 && ["user", "work"].includes(Memory.message(mem, mem.leaves[part.i].a)?.kind ?? ""));
    const part = user ?? whole[0];
    return part === undefined ? mem.grouped : Memory.leaf_page(mem, part.i);
  }

  export function levels(mem: Memory): number[] {
    return Array.from({ length: mem.leaves.length.toString(2).length }, (_, l) => l);
  }

  export function meta(mem: Memory): { count: number; has: string[]; parts: [number, number][] } {
    const count = mem.leaves.length;
    const index = Memory.pread(Memory.fd(mem, mem.dir + "/tree.index"), 0, 2 * count * SLOT);
    const built = (at: number) => at + SLOT <= index.length && index.readUInt32LE(at + 8) !== 0;
    const has = Memory.levels(mem).map((l) => Array.from({ length: Math.floor(count / 2 ** l) }, (_, i) => (built(Memory.slot(l, i) * SLOT) ? 1 : 0)).join(""));
    return { count, has, parts: mem.view.parts.map((part) => [part.l, part.i]) };
  }

  // a node of the tree, or (l -1) a leaf's source, as the tree page shows it
  export function card(mem: Memory, l: number, i: number): { h: string; t: string } | null {
    const root = l === -1 && Number.isInteger(i) && i >= 0 && i < mem.leaves.length;
    const part = Number.isInteger(l) && l >= 0 ? Memory.part(mem, i * 2 ** l, 2 ** l) : root ? { l: 0, i } : null;
    const text = root ? Memory.leaf_text(mem, i) : part && Memory.node(mem, part);
    if (part === null || typeof text !== "string") {
      return null;
    }
    const [a, b] = Memory.span(part);
    const [x, y] = Memory.span_pages(mem, part);
    const single = x === y || Memory.pages_of(mem, x)[1] > y;
    const when = Memory.when(Memory.at(mem, x).date, single ? undefined : Memory.at(mem, y).date, true);
    const head = [root ? "ROOT #" + i : "LVL" + l + " #" + a + (a === b ? "" : "-" + b), when, Memory.bytes(text) + " B"];
    return { h: head.join(" · "), t: text };
  }

}

type Day = { day: string; zone: string };

function head_tag(): string {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const jan = new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset();
  const jul = new Date(Date.UTC(2026, 6, 1)).getTimezoneOffset();
  return "v1|" + tz + "|" + jan + "|" + jul;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const SEARCH_TIMEOUT = 5000;
const SEARCH_BATCH_ITEMS = 64;
const SEARCH_BATCH_CHARS = 256 * 1024;
const SEARCH_WORKER = `
let re = null;
self.onmessage = (ev) => {
  const d = ev.data;
  if (d.pattern !== undefined) {
    re = new RegExp(d.pattern, "i");
    return;
  }
  const hits = [];
  const texts = d.texts;
  for (let i = 0; i < texts.length; i++) {
    re.lastIndex = 0;
    const m = re.exec(texts[i]);
    if (m !== null) hits.push([i, m.index, m[0].length]);
  }
  self.postMessage({ id: d.id, hits });
};
`;

class SearchStop extends Error {
  constructor(readonly why: "abort" | "timeout") {
    super(why);
  }
}

function search_snippet(text: string, at: number, len: number): string {
  const SNIP = 160;
  const PAD = 320;
  const pre = Math.max(0, at - PAD);
  const post = Math.min(text.length, at + len + PAD);
  const lo = pre > 0 && (text.charCodeAt(pre) >> 10) === 0x37 ? pre - 1 : pre;
  const hi = post < text.length && (text.charCodeAt(post) >> 10) === 0x37 ? post + 1 : post;
  const flat = (s: string) => s.replace(/\s+/g, " ");
  const before = flat(text.slice(lo, at));
  let matched = flat(text.slice(at, at + len));
  if (before.endsWith(" ") && matched.startsWith(" ")) {
    matched = matched.slice(1);
  }
  let after = flat(text.slice(at + len, hi));
  if ((matched !== "" ? matched : before).endsWith(" ") && after.startsWith(" ")) {
    after = after.slice(1);
  }
  const full = (before + matched + after).trim();
  if (lo === 0 && hi === text.length && full.length <= SNIP) {
    return full;
  }
  const lead_trim = before.length - before.trimStart().length;
  const raw = before + matched + after;
  const mid = Math.floor((before.length + before.length + matched.length) / 2);
  let start = Math.max(lo === 0 ? lead_trim : 0, mid - Math.floor(SNIP / 2));
  let end = Math.min(raw.length, start + SNIP);
  if (end - start < SNIP) {
    start = Math.max(lo === 0 ? lead_trim : 0, end - SNIP);
  }
  if (start > 0 && (raw.charCodeAt(start) >> 10) === 0x37) {
    start++;
  }
  if (end < raw.length && (raw.charCodeAt(end) >> 10) === 0x37) {
    end--;
  }
  const left_cut = lo > 0 || start > lead_trim;
  const right_cut = hi < text.length || end < raw.trimEnd().length;
  return (left_cut ? "…" : "") + raw.slice(start, end).trim() + (right_cut ? "…" : "");
}

function day_step(iso: string, prev: Day | null): [string, string, Day] {
  const d = stamp(iso);
  const need_day = prev === null || d.day !== prev.day || d.zone !== prev.zone;
  const need_zone = prev === null || d.zone !== prev.zone;
  const head = need_day ? "## " + d.day + " " + d.weekday + (need_zone ? " " + d.zone : "") + "\n" : "";
  return [head, " · " + d.time, { day: d.day, zone: d.zone }];
}

function last_day(prefix: string): Day | null {
  let day: string | null = null;
  let zone: string | null = null;
  for (const m of prefix.matchAll(/^## (\d{4}-\d{2}-\d{2}) [A-Za-z]+(?: ([+-]\d{2}:\d{2}))?$/gm)) {
    day = m[1];
    if (m[2] !== undefined) {
      zone = m[2];
    }
  }
  return day !== null && zone !== null ? { day, zone } : null;
}

function stamp(iso: string): { day: string; weekday: string; time: string; seconds: string; zone: string } {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const zone = (off < 0 ? "-" : "+") + two(Math.floor(Math.abs(off) / 60)) + ":" + two(Math.abs(off) % 60);
  return { day: d.getFullYear() + "-" + two(d.getMonth() + 1) + "-" + two(d.getDate()), weekday: WEEKDAYS[d.getDay()], time: two(d.getHours()) + ":" + two(d.getMinutes()), seconds: two(d.getSeconds()), zone };
}

function is_job(msg: Msg): boolean {
  return msg.kind === "work" && msg.from === undefined && msg.text.startsWith(JOB);
}

function own_weight(m: Msg): number {
  if (m.kind === "user") {
    return USER;
  }
  if (m.kind === "mind" || m.kind === "note") {
    return 0;
  }
  if (m.kind === "tool") {
    return HALF;
  }
  if (m.kind === "work" && (m.from !== undefined || (!is_job(m) && !m.text.startsWith("[Timer ") && report_read(m.text) !== null))) {
    return HALF;
  }
  return 1;
}

function job_own(text: string): number {
  const nl = text.indexOf("\n");
  return nl >= 0 ? nl + 1 : text.length;
}

function kind_label(m: { kind: Kind; imported?: boolean }): string {
  return m.imported && (m.kind === "reply" || m.kind === "tool") ? "ai" : m.kind;
}

function media_from(hits: Array<[number, number, string, string]>, stored: (url: string) => string | null): Media[] {
  const out: Media[] = [];
  const seen = new Set<string>();
  for (const [, , label, url] of hits) {
    const [base, query = ""] = url.split("?");
    const ext = base.slice(base.lastIndexOf(".") + 1).toLowerCase();
    const base_info = media_by_ext(ext);
    if (base_info === undefined) {
      continue;
    }
    const qname = query === "" ? "" : media_name(new URLSearchParams(query).get("name") ?? "");
    const file = stored(base);
    if (file === null) {
      if (seen.has(base)) {
        continue;
      }
      seen.add(base);
      const name = qname || label.trim() || basename(base);
      out.push({ path: base, name, type: base_info.type, kind: base_info.kind, missing: true });
      continue;
    }
    if (seen.has(file)) {
      continue;
    }
    seen.add(file);
    let info = base_info;
    if (ext === "webm" || ext === "weba") {
      const got = webm_file(file);
      if (got === "not-webm") {
        continue;
      }
      if (got !== "unreadable") {
        info = media_by_type(got === "audio" ? "audio/webm" : "video/webm") ?? base_info;
      }
    }
    const name = qname || label.trim() || basename(file);
    out.push({ path: file, name, type: info.type, kind: info.kind });
  }
  return out;
}
