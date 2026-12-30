import type { Provider, SubProvider } from "../../AskAI.ts";
import * as Call from "../../Call.ts";
import * as Md from "../../Md.ts";
import { Pick, type Catalog } from "../../Pick.ts";
import type { Peer } from "../../Peers.ts";
import type { Sender } from "../../Senders.ts";
import type { ApiProviderView, Page, Row } from "../../Settings.ts";
import * as Timer from "../../Timer.ts";
import * as View from "../../View.ts";

// this browser's notifications (main.ts notify_state): off, on, blocked
// in its settings, or only once on the Home Screen (an iPhone's Safari)
export type Notify = "off" | "on" | "blocked" | "home";

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

const TALL = 4000;


export const SHEETS = `<svg viewBox="0 0 16 16" width="15" height="15"><rect x="5.5" y="5.5" width="8" height="8" rx="1.8"/><path d="M10.5 3.5v-.2A1.8 1.8 0 0 0 8.7 1.5H4.3A1.8 1.8 0 0 0 2.5 3.3v4.4a1.8 1.8 0 0 0 1.8 1.8h.2"/></svg>`;
export const CHECK  = `<svg viewBox="0 0 16 16" width="15" height="15"><path d="M3 8.5l3.2 3L13 4.5"/></svg>`;
const REMOVE = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>`;
const CHEV = `<svg class="wk-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>`;
const BRAIN_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5.5a3 3 0 0 0-5.4-1.8A3 3 0 0 0 4.2 8 3 3 0 0 0 4 13a3 3 0 0 0 3 4.6A3 3 0 0 0 12 19.5zM12 5.5a3 3 0 0 1 5.4-1.8A3 3 0 0 1 19.8 8a3 3 0 0 1 .2 5 3 3 0 0 1-3 4.6 3 3 0 0 1-5 1.9M12 5.5v14M8.5 10.5a2.5 2.5 0 0 0 3.5 0M15.5 13.5a2.5 2.5 0 0 0-3.5 0"/></svg>`;
const MEDIA_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.5"/><path d="M20.5 16l-5-5-6 6.5"/></svg>`;
const MESSAGE_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 4.5h11a3 3 0 0 1 3 3v6.5a3 3 0 0 1-3 3H11.5L7 20.5V17h-.5a3 3 0 0 1-3-3V7.5a3 3 0 0 1 3-3z"/></svg>`;
const AGENT_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="7" r="3"/><circle cx="6.5" cy="17.5" r="2.5"/><circle cx="17.5" cy="17.5" r="2.5"/><path d="M12 10v3m0 0l-4 2.5m4-2.5l4 2.5"/></svg>`;
const CLOCK_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3.2 2"/></svg>`;
const STOP_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>`;
const FILE_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 3.5h8l4 4v13h-12z"/><path d="M14.5 3.5v4h4M9.5 12.5h5M9.5 16h3.5"/></svg>`;
const TOOL_SVGS: Record<string, string> = {
  shell         : `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 17l6-5-6-5"/><path d="M12 19h8"/></svg>`,
  "shell result": `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5v9a2 2 0 0 0 2 2h10"/><path d="M15 12l4 4-4 4"/></svg>`,
  view_media    : MEDIA_SVG,
  view_image    : MEDIA_SVG,
  view_video    : MEDIA_SVG,
  search_memory : BRAIN_SVG,
  zoom          : BRAIN_SVG,
  message       : MESSAGE_SVG,
  tell          : MESSAGE_SVG,
  agent         : AGENT_SVG,
  spawn         : AGENT_SVG,
  schedule      : CLOCK_SVG,
  schedules     : CLOCK_SVG,
  unschedule    : CLOCK_SVG,
  stop_job      : STOP_SVG,
  stop          : STOP_SVG,
  web_search    : `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5a13 13 0 0 1 0 17M12 3.5a13 13 0 0 0 0 17"/></svg>`,
  upload        : `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V5m0 0l-4.5 4.5M12 5l4.5 4.5M5 19h14"/></svg>`,
  download      : `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m0 0l-4.5-4.5M12 15l4.5-4.5M5 19h14"/></svg>`,
  read          : FILE_SVG,
  write         : FILE_SVG,
  edit          : FILE_SVG,
  host          : FILE_SVG,
};
const TOOL_PLUG_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0V8zM12 17v4"/></svg>`;

function tool_svg(name: string): string {
  return TOOL_SVGS[name] ?? TOOL_PLUG_SVG;
}

const WORK_SECS = new Map<string, number>();

export function work_secs_set(key: string, secs: number): void {
  WORK_SECS.set(key, secs);
}

export function work_secs_move(from: string, to: string): void {
  const prev = WORK_SECS.get(from);
  if (prev !== undefined) {
    WORK_SECS.delete(from);
    if (!WORK_SECS.has(to)) {
      WORK_SECS.set(to, prev);
    }
  }
}

function fmt_dur(secs: number): string {
  const s = Math.max(1, Math.round(secs));
  if (s < 60) return s + "s";
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem === 0 ? m + "m" : m + "m " + rem + "s";
}
const TTS_CTRLS_SVG = (id: number) => `<div class="tts-ctrls" data-state="idle"><button type="button" class="play-btn" data-play="${id}" title="Play" aria-label="Play"><svg class="ic-play" viewBox="0 0 24 24"><path d="M6.5 4.5v15L19 12z"/></svg><svg class="ic-pause" viewBox="0 0 24 24"><rect x="6" y="4.5" width="4" height="15" rx="1.2"/><rect x="14" y="4.5" width="4" height="15" rx="1.2"/></svg><svg class="prog" viewBox="0 0 30 30"><path pathLength="100" d="M15 1.5 H20 A8.5 8.5 0 0 1 28.5 10 V20 A8.5 8.5 0 0 1 20 28.5 H10 A8.5 8.5 0 0 1 1.5 20 V10 A8.5 8.5 0 0 1 10 1.5 Z"/></svg></button><button type="button" class="restart-btn" data-restart="${id}" title="Restart" aria-label="Restart" tabindex="-1" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg></button></div>`;

const MARKS: Record<Md.Line["s"], string> = { " ": "", "-": "del", "+": "add" };

export function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ESC[c]);
}

function act_html(act: View.Act): string {
  return ` data-act="${esc(JSON.stringify(act))}"`;
}

function copy_html(text: string): string {
  return `<button class="copy" data-copy="${esc(text)}" title="Copy">${SHEETS}</button>`;
}

export function face_src(picture: string): string {
  if (picture === "logo") {
    return "";
  }
  return /^head-\d\d$/.test(picture) ? "/heads/" + picture + ".svg" : picture;
}

// an agent's picture: the logo, a premade head, or an upload
export function face_html(picture: string): string {
  if (picture === "logo") {
    return `<span class="pic logo"><i class="mark"></i></span>`;
  }
  const src = face_src(picture);
  return src === "" ? `<span class="pic"></span>` : `<img class="pic" src="${esc(src)}" alt="">`;
}

const TEAM = new Map<string, View.Mate>();

export function team_set(team: View.Mate[]): void {
  TEAM.clear();
  team.forEach((m) => TEAM.set(m.id, m));
}

const MADE = new WeakMap<View.Row, { html: string; row: string; dims: number; miss: boolean; tts: boolean }>();
let TTS_ON = false;

export function tts_set(on: boolean): boolean {
  if (on === TTS_ON) {
    return false;
  }
  TTS_ON = on;
  return true;
}

let DIMS: ReadonlyMap<string, View.Dims> = new Map();
let DIMS_GEN = 0;
let DIM_MISS = false;

export function dims_set(dims: ReadonlyMap<string, View.Dims>, gen: number): boolean {
  if (gen === DIMS_GEN) {
    return false;
  }
  DIMS = dims;
  DIMS_GEN = gen;
  return true;
}

function dim_attrs(url: string): string {
  const d = DIMS.get(url);
  if (d === undefined) {
    DIM_MISS = true;
    return "";
  }
  return ` width="${d[0]}" height="${d[1]}" style="--mw:${d[0]};--mh:${d[1]}"`;
}

// the names that link to their chat (#141): every active agent in the team.
// Every name is matched, so
// one inside a longer one ("Ki" in "Ki Dev") stays part of it. here: the
// agent shown, whose store its pictures are in (#169). key: mention and block
// cache key; row: also includes team pictures for row HTML (#302)
const NAMES: { key: string; row: string; re: RegExp | null; to: Map<string, string>; here: string } = { key: "", row: "", re: null, to: new Map(), here: "" };

const WORD_END = /[\p{L}\p{N}_]$/u;
const WORD_START = /^[\p{L}\p{N}_]/u;

export function names_set(team: View.Mate[], here: string): boolean {
  const to = new Map<string, string>();
  for (const m of team.filter((m) => m.archived === 0)) {
    to.set(m.name, "/a/" + m.id);
  }
  const own = team.find((m) => m.id === here)?.name ?? "";
  to.delete(own);
  const names = [...new Set([...team.filter((m) => m.archived === 0).map((m) => m.name), own])].filter((n) => n !== "").sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
  const cmp = ([a]: [string, string], [b]: [string, string]) => (a < b ? -1 : a > b ? 1 : 0);
  const key = JSON.stringify([[...to].sort(cmp), names, here]);
  const row = JSON.stringify([key, team.map((m): [string, string] => [m.id, m.picture]).sort(cmp)]);
  if (row === NAMES.row) {
    return false;
  }
  NAMES.row = row;
  if (key !== NAMES.key) {
    NAMES.key = key;
    NAMES.to = to;
    NAMES.here = here;
    NAMES.re = names.length === 0 ? null : new RegExp("(?<![\\p{L}\\p{N}_])(" + names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + ")(?![\\p{L}\\p{N}_])", "u");
  }
  return true;
}

// a message's markup by its parts, the chat changing only those that
// changed (main.ts markup, #192): each block, its pictures
const PARTS = new Map<string, { shell: string; kids: string[] }>();
const PARTS_KEPT = 64;

export function parts_of(html: string): { shell: string; kids: string[] } | undefined {
  return PARTS.get(html);
}

function parts_keep(html: string, shell: string, kids: string[]): string {
  PARTS.delete(html);
  PARTS.set(html, { shell, kids });
  for (const old of PARTS.keys()) {
    if (PARTS.size <= PARTS_KEPT) {
      break;
    }
    PARTS.delete(old);
  }
  return html;
}

// a block's markup made once: a reply being written keeps its blocks before
// the last, the same objects (Md.md_parse)
const BLOCKS = new WeakMap<Md.Block, { html: string; names: string; dims: number; miss: boolean }>();

// one entry of the composer's / list (#203): its name, its argument-hint
// dimmed, what it does cut to a line
export function slash_id(k: number): string {
  return "slash-" + k;
}

export function slash_html(s: View.Slash, k: number, on: boolean): string {
  const hint = s.hint === undefined ? "" : `<span class="hint">${esc(s.hint)}</span>`;
  return `<button type="button" role="option" id="${slash_id(k)}" tabindex="-1" class="${on ? "on" : ""}" aria-selected="${String(on)}" data-name="${esc(s.name)}"><b>/${esc(s.name)}</b>${hint}<span class="about">${esc(s.about.replace(/\s+/g, " "))}</span></button>`;
}

// matched skills in a user message, in the accent (#203, #238), as
// standalone /name tokens
function cmd_blocks(blocks: Md.Block[], cmds: string[]): string[] {
  const set = new Set(cmds);
  return blocks.map((b) => block_html(b, set));
}

function block_kept(b: Md.Block): string {
  const made = BLOCKS.get(b);
  if (made !== undefined && made.names === NAMES.key && (!made.miss || made.dims === DIMS_GEN)) {
    if (made.miss) {
      DIM_MISS = true;
    }
    return made.html;
  }
  const prev = DIM_MISS;
  DIM_MISS = false;
  const html = block_html(b);
  const miss = DIM_MISS;
  DIM_MISS = prev || miss;
  BLOCKS.set(b, { html, names: NAMES.key, dims: DIMS_GEN, miss });
  return html;
}

export function row_html(row: View.Row): string {
  const made = MADE.get(row);
  if (made !== undefined && made.row === NAMES.row && made.tts === TTS_ON && (!made.miss || made.dims === DIMS_GEN)) {
    if (made.miss) {
      DIM_MISS = true;
    }
    return made.html;
  }
  const prev = DIM_MISS;
  DIM_MISS = false;
  const html = row_make(row);
  const miss = DIM_MISS;
  DIM_MISS = prev || miss;
  MADE.set(row, { html, row: NAMES.row, dims: DIMS_GEN, miss, tts: TTS_ON });
  return html;
}

function row_make(row: View.Row): string {
  switch (row.$) {
    case "Sum": {
      // a fold is a tool call's line and opens as one (#209, #231, #262): its
      // metadata, whole summary, then its children; a legacy team copy opens
      // nothing
      if (row.level === null) {
        return `<div class="block one" data-a="${row.id}"><div>${esc(row.text)}</div></div>`;
      }
      const act = act_html({ $: row.rows === null ? "Open" : "Shut", ref: row.ref });
      const head = `<summary${act}><span class="ic" aria-hidden="true">${BRAIN_SVG}</span><b>LVL${row.level}</b><span class="arg">${esc(row.text)}</span></summary>`;
      const meta = row.meta === "" ? "" : `<p class="meta">${esc(row.meta)}</p>`;
      const rows = (row.rows ?? []).map(row_html).join("");
      return `<details class="msg tool line mem"${row.rows === null ? "" : " open"} data-a="${row.id}">${head}<div class="full">${meta}<p class="call">${esc(row.full)}</p>${rows}</div></details>`;
    }
    case "Msg": {
      const at = row.id === null ? "" : ` data-a="${row.id}"`;
      const blocks = row.call === null ? (row.cmds === undefined ? row.body.map(block_kept) : cmd_blocks(row.body, row.cmds)) : [];
      const body = row.call === null ? blocks.join("") : call_html(row.call);
      const pics = images_html(row.images);
      const tall = ["user", "work"].includes(row.kind) && row.text.length + 80 * row.text.split("\n").length > TALL && !row.text.includes("](/media/");
      const fold = tall ? `<div class="clip">${body}</div><details class="more"><summary></summary></details>` : body;
      const who = row.who === "" ? "" : ` data-who="${esc(row.who)}"`;
      const queued = (row.queued === true ? " queued" : "") + (row.writing === true ? " writing" : "");
      if (row.from !== undefined) {
        const mate = TEAM.get(row.from);
        const gist = Md.md_flat(Call.report_read(row.text)?.text ?? row.text);
        const head = `<summary><span class="ic">${face_html(mate?.picture ?? "")}</span><b>${esc(mate?.name ?? row.who)}</b><span class="arg">${esc(gist)}</span></summary>`;
        return `<details class="msg tool line agent${queued}"${at}>${head}<div class="full">${body}${pics}</div></details>`;
      }
      if (row.kind === "reply") {
        const tts_ctrls = TTS_ON && row.id !== null ? TTS_CTRLS_SVG(row.id) : "";
        const msg_open = `<div class="msg reply${queued}"${who}>`;
        const msg_html = `${msg_open}${fold}${pics}</div>`;
        if (!tall && row.call === null) {
          parts_keep(msg_html, msg_open + "</div>", [...blocks, ...(pics === "" ? [] : [pics])]);
        }
        const wrap_open = `<div class="reply-wrap"${at}>`;
        const html = `${wrap_open}${msg_html}${tts_ctrls}</div>`;
        return parts_keep(html, wrap_open + "</div>", [msg_html, ...(tts_ctrls === "" ? [] : [tts_ctrls])]);
      }
      const open = `<div class="msg ${row.kind}${queued}"${at}${who}>`;
      const html = `${open}${fold}${pics}</div>`;
      return tall || row.call !== null ? html : parts_keep(html, open + "</div>", [...blocks, ...(pics === "" ? [] : [pics])]);
    }
    case "Cap": {
      return `<p class="cap">${esc(row.text)}</p>`;
    }
    case "Line": {
      return line_html(row);
    }
    case "Work": {
      return work_html(row);
    }
  }
}

// a tool call as one line: the tool and its main argument, and the
// device on the right; opened, the same row holds the whole input and
// then the whole result (#121)
function line_html(row: Extract<View.Row, { $: "Line" }>): string {
  const c = row.call;
  const at = row.id === null ? "" : ` data-a="${row.id}"`;
  const call = row.rows[0];
  const of_val = row.job !== undefined ? row.job.of : call.$ === "Msg" ? call.of : undefined;
  const of = of_val !== undefined ? ` data-of="${esc(of_val)}"` : "";
  const fail = row.failed === true || row.echo?.startsWith("error") === true ? `<span class="bad" title="Failed">✕</span>` : "";
  const arg = c.head.trim().replace(/\s*\n\s*/g, " ");
  let what: string;
  if (row.job !== undefined) {
    const cmd_head = row.job.cmd === undefined ? "" : row.job.cmd.trim().replace(/\s*\n\s*/g, " ");
    const dim = cmd_head === "" ? "" : `<span class="dim"> · ${esc(cmd_head)}</span>`;
    what = arg === "" && dim === "" ? "" : `<span class="arg">${esc(arg)}${dim}</span>`;
  } else {
    what = arg === "" ? "" : c.name === "view_media" || c.name === "view_image" ? `<span class="arg path"><bdi>${esc(arg)}</bdi></span>` : `<span class="arg">${esc(arg)}</span>`;
  }
  const name = c.name === "" ? "" : `<b>${esc(c.name)}</b>`;
  const where = c.device === "" ? "" : `<span class="on">· ${esc(c.device)}</span>`;
  const head = `<summary><span class="ic">${tool_svg(c.name)}</span>${name}${what}${fail}${where}</summary>`;
  const phase = (row.phase === undefined ? "" : " " + row.phase) + (row.queued === true ? " queued" : "");
  if (row.stub_ids !== undefined && row.stub_ids.length > 0) {
    return `<details class="msg tool line${phase}"${at}${of} data-stub="${row.stub_ids.join(",")}">${head}</details>`;
  }
  if (row.job !== undefined) {
    const call_cmd = row.job.cmd !== undefined && row.job.cmd.trim() !== "" ? `<p class="call">${esc(row.job.cmd)}</p>` : "";
    const meta = row.job.meta === "" ? "" : `<p class="meta">${esc(row.job.meta)}</p>`;
    const body = row.rows.map((r) => line_part(r, "")).join("");
    return `<details class="msg tool line${phase}"${at}${of}>${head}<div class="full">${call_cmd}${meta}${body}</div></details>`;
  }
  const label = call.$ === "Msg" && call.call === null ? "" : View.media_name(c.head);
  return `<details class="msg tool line${phase}"${at}${of}>${head}<div class="full">${row.rows.map((r) => line_part(r, label)).join("")}</div></details>`;
}

// an opened line's part: the call's whole input, or the result as it is
function line_part(row: View.Row, label: string): string {
  if (row.$ !== "Msg") {
    return row_html(row);
  }
  const input = row.call === null ? "" : `<p class="call">${esc(row.call.head)}</p>` + row.call.blocks.map(block_kept).join("");
  const out = row.call === null ? row.body.map(block_kept).join("") : "";
  const media = row.call === null ? view_media_html(row.media, label) : "";
  return input + out + images_html(row.images) + media;
}

function view_media_html(urls: string[] | undefined, label: string): string {
  if (urls === undefined || urls.length === 0) {
    return "";
  }
  const items = urls.map((url) => span_html({ $: "Pict", x: label, k: url, t: "" }, false, [false, false], null, [false, false], true)).join("");
  return `<div class="view-media" data-lazy="${esc(label + "\n" + urls.join("\n"))}"><template class="lazy">${items}</template></div>`;
}

function work_html(row: Extract<View.Row, { $: "Work" }>): string {
  let label_html: string;
  let label_sig: string;
  if (row.live) {
    if (row.active !== null) {
      const c = row.active.call;
      const arg = c.head.trim().replace(/\s*\n\s*/g, " ");
      const is_path = c.name === "view_media" || c.name === "view_image";
      const arg_html = arg === "" ? "" : is_path ? `<span class="wk-arg path"><bdi>${esc(arg)}</bdi></span>` : `<span class="wk-arg">${esc(arg)}</span>`;
      label_html = `<span class="wk-ic">${tool_svg(c.name)}</span><span class="wk-mono"><b>${esc(c.name)}</b></span>${arg_html}`;
      const tool_key = Call.tool_name(c.name || arg.split(" ", 1)[0]);
      label_sig = row.active.phase === "typing" ? "typing:" + tool_key : "tool:" + c.name + ":" + arg;
    } else {
      label_html = `<span>Thinking</span>`;
      label_sig = "thinking";
    }
  } else {
    const secs = row.secs ?? WORK_SECS.get(row.key);
    const dur = secs !== undefined && secs >= 1 ? fmt_dur(secs) : "";
    const text = row.tools > 0
      ? (dur !== "" ? "Worked for " + dur : "Worked") + " · " + row.tools + (row.tools === 1 ? " tool" : " tools")
      : dur !== "" ? "Thought for " + dur : "Thought";
    label_html = `<span>${esc(text)}</span>`;
    label_sig = "done:" + text;
  }
  const bad = row.failed ? `<span class="wk-bad" title="A tool failed">✕</span>` : "";
  const inner = row.rows
    .filter((r) => !(r.$ === "Msg" && r.kind === "mind" && r.text === ""))
    .map((r) => {
      if (r.$ === "Msg" && r.kind === "mind") {
        const at = r.id === null ? "" : ` data-a="${r.id}"`;
        const blocks = r.body.map(block_kept).join("");
        return `<div class="msg mind wk-mind"${at}>${blocks}</div>`;
      }
      return row_html(r);
    })
    .join("");
  const first_id = row.rows.find((r) => (r.$ === "Msg" || r.$ === "Line") && r.id !== null);
  const from = first_id !== undefined && (first_id.$ === "Msg" || first_id.$ === "Line") && first_id.id !== null ? ` data-from="${first_id.id}"` : "";
  return `<details class="work-fold${row.live ? " live" : ""}" data-wk="${esc(row.key)}"${from}><summary><span class="wk-label-box"><span class="wk-label" data-lbl="${esc(label_sig)}">${label_html}</span></span>${bad}${CHEV}</summary><div class="wk-clip"><div class="wk-body"><button type="button" class="wk-stem" aria-label="Collapse work"></button>${inner}</div></div></details>`;
}

function call_html(c: Call.Call): string {
  const where = c.device === "" ? "" : `<span class="on">· ${esc(c.device)}</span>`;
  const verb  = c.name === "" ? "" : `<b>${esc(c.name)}</b> `;
  return `<p class="call">${where}<span class="ic">${tool_svg(c.name)}</span>${verb}${esc(c.head)}</p>` + c.blocks.map(block_kept).join("");
}

function images_html(names: string[]): string {
  const pics = names.map((name) => {
    const raw = "/image/" + NAMES.here + "/" + name;
    const url = "/image/" + esc(NAMES.here) + "/" + esc(name);
    return `<a href="${url}" target="_blank"><img src="${url}" alt="${esc(name)}"${dim_attrs(raw)} loading="lazy"></a>`;
  });
  return names.length === 0 ? "" : `<div class="pics">${pics.join("")}</div>`;
}

const MODES = ["standard", "conversation"] as const;
const MODE_ONE_PATHS = `<path d="M6.5 4.5h11a3 3 0 0 1 3 3v6.5a3 3 0 0 1-3 3H11.5L7 20.5V17h-.5a3 3 0 0 1-3-3V7.5a3 3 0 0 1 3-3z"/>`;
const MODE_TWO_PATHS = `<path d="M5 3.5h8.5A2.5 2.5 0 0 1 16 6v4.5a2.5 2.5 0 0 1-2.5 2.5H9l-3.5 3v-3H5a2.5 2.5 0 0 1-2.5-2.5V6A2.5 2.5 0 0 1 5 3.5z"/><path d="M19.5 9a2.5 2.5 0 0 1 2 2.45V15.5A2.5 2.5 0 0 1 19 18h-.5v3L15 18h-2.5a2.5 2.5 0 0 1-2.2-1.3"/>`;
const mode_svg = (cls: string, paths: string) => `<svg class="${cls}" viewBox="0 0 24 24">${paths}</svg>`;
const MODE_ONE_SVG = mode_svg("one", MODE_ONE_PATHS);
const MODE_TWO_SVG = mode_svg("two", MODE_TWO_PATHS);
const MODE_IC_ONE  = mode_svg("ic", MODE_ONE_PATHS);
const MODE_IC_TWO  = mode_svg("ic", MODE_TWO_PATHS);
const MENU_CHK = `<svg class="chk" viewBox="0 0 24 24"><path d="M5 13l4.5 4.5L19 7.5"/></svg>`;

function choice_groups_html(choices: View.Choice[]): string {
  const groups: Array<{ head: string | null; items: View.Choice[] }> = [];
  for (const c of choices) {
    if (c.provider !== null || groups.length === 0) {
      groups.push({ head: c.provider, items: [c] });
    } else {
      groups[groups.length - 1].items.push(c);
    }
  }
  return groups.map((g) => {
    const head = g.head === null ? "" : `<div class="head">${esc(g.head)}</div>`;
    const items = g.items.map((c) => {
      const act = c.here ? " autofocus" : act_html({ $: "Move", move: c.move, to: c.to });
      return `<button type="button" role="menuitemradio" aria-checked="${c.here}"${act}><span class="lbl">${esc(c.text)}</span>${MENU_CHK}</button>`;
    }).join("");
    return `<div class="group">${head}${items}</div>`;
  }).join("");
}

export function pick_html(knobs: View.Knob[], talk: View.Talk | null): string[] {
  const is_talk = talk?.talk === true;
  const mode_name = MODES[is_talk ? 1 : 0];
  const mode_items = MODES.map((name, k) => {
    const here = is_talk === (k === 1);
    const ic = k === 0 ? MODE_IC_ONE : MODE_IC_TWO;
    return `<button type="button" role="menuitemradio" aria-checked="${here}"${here ? " autofocus" : act_html({ $: "Talk", on: k === 1 })}>${ic}<span class="lbl">${name}</span>${MENU_CHK}</button>`;
  }).join("");
  const out: string[] = [
    `<button type="button" class="chip knob" data-knob="mode" data-mode="${mode_name}" popovertarget="pick-mode" aria-haspopup="menu" aria-label="Mode: ${mode_name}" title="Mode: ${mode_name}">${MODE_ONE_SVG}${MODE_TWO_SVG}<span class="slot"><span class="reserve" aria-hidden="true">conversation</span><span class="val">${mode_name}</span></span></button>`,
    `<div id="pick-mode" class="choices" popover role="menu" aria-label="Mode"><div class="group">${mode_items}</div></div>`,
  ];
  for (const k of knobs) {
    const inner = k.move === "effort"
      ? `<span class="slot"><span class="reserve" aria-hidden="true">medium</span><span class="val">${esc(k.text)}</span></span><span class="abbr" aria-hidden="true">${esc(k.text.slice(0, 1))}</span>`
      : `<span class="val">${esc(k.text)}</span>`;
    const label = (k.move === "model" ? "Model: " : "Effort: ") + k.text;
    const hint = k.hint === "" ? label : k.hint;
    if (k.choices.length === 0) {
      out.push(`<span class="chip knob static" data-knob="${k.move}" title="${esc(hint)}">${inner}</span>`);
    } else {
      out.push(`<button type="button" class="chip knob" data-knob="${k.move}" popovertarget="pick-${k.move}" aria-haspopup="menu" title="${esc(hint)}" aria-label="${esc(label)}">${inner}</button>`);
      out.push(`<div id="pick-${k.move}" class="choices" popover role="menu" aria-label="${k.move[0].toUpperCase() + k.move.slice(1)}">${choice_groups_html(k.choices)}</div>`);
    }
  }
  return out;
}

export function mcp_html(plugs: View.Plug[]): string[] {
  const one = (p: View.Plug, k: number) => {
    const act = act_html({ $: "Plug", name: p.name });
    const id = "mcp-" + k;
    const button = `<button id="${id}" type="button" class="switch" role="switch" aria-checked="${p.on}" aria-label="${esc(p.name)}"${act}></button>`;
    return `<div class="item"><label for="${id}">${esc(p.name)}</label>${button}</div>`;
  };
  const none = `<p class="muted">None</p>`;
  return plugs.length === 0 ? [none] : plugs.map(one);
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function ordinal(n: number): string {
  const v = n % 100;
  if (v >= 11 && v <= 13) return n + "th";
  return n + (["th", "st", "nd", "rd"][n % 10] ?? "th");
}

function join_list(arr: string[]): string {
  if (arr.length <= 1) return arr[0] ?? "";
  if (arr.length === 2) return arr[0] + " & " + arr[1];
  return arr.slice(0, -1).join(", ") + " & " + arr[arr.length - 1];
}

function parse_dow(field: string): string | null {
  if (field === "1-5") return "Weekdays";
  if (field === "0,6" || field === "6,0" || field === "6,7" || field === "7,6") return "Weekends";
  const single = /^([0-7])$/.exec(field);
  if (single !== null) return "Every " + DAYS[Number(single[1]) % 7];
  if (/^[0-7](,[0-7])+$/.test(field)) {
    const names = [...new Set(field.split(",").map((d) => SHORT_DAYS[Number(d) % 7]))];
    return "Every " + join_list(names);
  }
  const range = /^([0-7])-([0-7])$/.exec(field);
  if (range !== null) return SHORT_DAYS[Number(range[1]) % 7] + "–" + SHORT_DAYS[Number(range[2]) % 7];
  return null;
}

function humanize_cron(expr: string): string {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return expr;
  const [min, hr, dom, mon, dow] = parts;
  if (min === "*" && hr === "*" && dom === "*" && mon === "*" && dow === "*") {
    return "Every minute";
  }
  const every_min = /^\*\/(\d+)$/.exec(min);
  if (every_min !== null && hr === "*" && dom === "*" && mon === "*" && dow === "*") {
    const n = Number(every_min[1]);
    if (n >= 1 && 60 % n === 0) {
      return n === 1 ? "Every minute" : "Every " + n + " minutes";
    }
    return expr;
  }
  if (/^\d+$/.test(min)) {
    const m = Number(min);
    if (m < 0 || m > 59) return expr;
    if (hr === "*" && dom === "*" && mon === "*" && dow === "*") {
      return m === 0 ? "Every hour" : "Every hour at :" + pad2(m);
    }
    const every_hr = /^\*\/(\d+)$/.exec(hr);
    if (every_hr !== null && dom === "*" && mon === "*" && dow === "*") {
      const n = Number(every_hr[1]);
      if (n >= 1 && 24 % n === 0) {
        const base = n === 1 ? "Every hour" : "Every " + n + " hours";
        return m === 0 ? base : base + " at :" + pad2(m);
      }
      return expr;
    }
    if (mon === "*") {
      const prefix = dom === "*" && dow === "*"
        ? "Daily"
        : dom === "*" && dow !== "*"
          ? parse_dow(dow)
          : /^\d+$/.test(dom) && dow === "*" && Number(dom) >= 1 && Number(dom) <= 31
            ? "Monthly on the " + ordinal(Number(dom))
            : null;
      if (prefix !== null) {
        if (/^\d+$/.test(hr)) {
          const h = Number(hr);
          if (h >= 0 && h <= 23) {
            return prefix + " at " + pad2(h) + ":" + pad2(m);
          }
        }
        if (/^\d+(?:,\d+)+$/.test(hr)) {
          const hrs = hr.split(",").map(Number);
          if (hrs.every((h) => h >= 0 && h <= 23)) {
            const times = hrs.map((h) => pad2(h) + ":" + pad2(m));
            return prefix + " at " + join_list(times);
          }
        }
        const hr_range = /^(\d+)-(\d+)$/.exec(hr);
        if (hr_range !== null) {
          const h1 = Number(hr_range[1]);
          const h2 = Number(hr_range[2]);
          if (h1 >= 0 && h2 <= 23 && h1 < h2) {
            const span = pad2(h1) + ":" + pad2(m) + "–" + pad2(h2) + ":" + pad2(m);
            return prefix + ", hourly " + span;
          }
        }
      }
    }
  }
  return expr;
}

function local_at_text(at: string, zone: string): string {
  const w = Timer.timer_wall(Date.parse(at), zone);
  if (w === null) return at;
  return w.y + "-" + pad2(w.mo) + "-" + pad2(w.d) + " " + pad2(w.h) + ":" + pad2(w.mi);
}

function humanize_at(at: string, zone: string): string {
  const w = Timer.timer_wall(Date.parse(at), zone);
  if (w === null) return "Once · " + at;
  const month = MONTHS[w.mo - 1] ?? String(w.mo);
  const now_year = Timer.timer_wall(Date.now(), zone)?.y ?? new Date().getFullYear();
  const date_part = w.y === now_year ? month + " " + w.d : month + " " + w.d + ", " + w.y;
  return "Once · " + date_part + " at " + pad2(w.h) + ":" + pad2(w.mi);
}

export function schedule_label(t: Timer.Timer): string {
  return t.cron === null ? humanize_at(t.at, t.zone) : humanize_cron(t.cron);
}

function humanize_timeout(sec: number | undefined): string {
  const s = sec ?? 60;
  if (s < 60) return s + " s timeout";
  if (s % 60 === 0) return s / 60 + " min timeout";
  return Math.floor(s / 60) + "m " + (s % 60) + "s timeout";
}

function humanize_condition(t: Timer.Timer): string {
  const when = t.when ?? "fail";
  const offline = t.offline ?? "fail";
  const has_prompt = t.text.trim() !== "";
  const verb = t.to !== undefined ? "Message " + t.to : has_prompt ? "Prompt agent" : "Wake agent";
  const bits: string[] = [];
  if (when === "output" && offline === "fail") {
    bits.push(verb + " on error, output, or if offline");
  } else if (when === "fail" && offline === "fail") {
    bits.push(verb + " on error or if offline");
  } else {
    bits.push(when === "output" ? verb + " on error or output" : verb + " on error");
    if (offline === "defer") bits.push("retry when back online");
    if (offline === "skip") bits.push("skip if offline");
  }
  bits.push(humanize_timeout(t.timeout));
  return bits.join(" · ");
}

export function timers_html(timers: Timer.Timer[], open_tools: Set<string>, expanded: Set<string>): string[] {
  if (timers.length === 0) {
    return [`<p class="sched-empty">You can ask your agent to schedule future tasks, and they will show up here!</p>`];
  }
  return timers.map((t) => {
    const when_text = schedule_label(t);
    const raw_when = t.cron === null ? local_at_text(t.at, t.zone) : t.cron;
    const tooltip = raw_when + " (" + t.zone + ")";
    const is_shell = t.device !== undefined && t.command !== undefined;
    const is_to = t.to !== undefined;
    const tool_block = is_shell
      ? `<details class="msg tool line" data-tool="${esc(t.id)}"${open_tools.has(t.id) ? " open" : ""}><summary><span class="ic" aria-hidden="true">${tool_svg("shell")}</span><b>shell</b><span class="arg">${esc(t.command ?? "")}</span><span class="on">· ${esc(t.device ?? "")}</span></summary><div class="full"><pre>${esc(t.command ?? "")}</pre></div></details>`
      : is_to
        ? `<div class="msg tool line"><div class="sum"><span class="ic" aria-hidden="true">${tool_svg("message")}</span><b>message</b><span class="arg">${esc(t.to ?? "")}</span></div></div>`
        : "";
    const cond_block = is_shell ? `<p class="sched-cond">${esc(humanize_condition(t))}</p>` : "";
    const is_long = t.text !== "" && (t.text.length > 220 || t.text.split("\n").length > 4);
    const is_open = expanded.has(t.id);
    const text_block = t.text === ""
      ? ""
      : `<div class="sched-text-wrap"><p class="sched-text${is_long && !is_open ? " clamped" : ""}">${esc(t.text)}</p>${is_long ? `<button type="button" class="sched-more" data-more="${esc(t.id)}">${is_open ? "Show less" : "Show more"}</button>` : ""}</div>`;
    return `<article class="sched-card" data-id="${esc(t.id)}"><div class="sched-head"><span class="sched-when" title="${esc(tooltip)}">${esc(when_text)}</span><button type="button" class="sched-cancel" data-cancel="${esc(t.id)}">Cancel</button></div>${tool_block}${cond_block}${text_block}</article>`;
  });
}

export function format_speed(rate: number): string {
  return String(rate) + "×";
}

// an agent as its settings page reads and saves it
export type Agent = { id: string; name: string; about: string; picture: string; prompt: string; archived: number; temp?: number; tts_voice?: string; tts_speed?: number | null };

export type AgentTtsInfo = {
  openrouter   : boolean;
  has_model    : boolean;
  global_voice : string;
  global_speed : number;
};

export function agent_voice_pick_html(voice: string, global_voice: string): string {
  const def = global_voice !== "" ? "Default (" + global_voice + ")" : "Default (none)";
  const shown = voice === "" ? `<span class="none">${esc(def)}</span>` : `<span>${esc(voice)}</span>`;
  const said = "TTS voice: " + (voice === "" ? def : voice);
  return `<button type="button" class="one-pick" data-one="agent_tts_voice" aria-label="${esc(said)}">${shown}<svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg></button>`;
}

export function agent_html(a: Agent | null, tts: AgentTtsInfo): string {
  const heads = Array.from({ length: 24 }, (_, k) => "head-" + String(k + 1).padStart(2, "0"));
  const own = a !== null && a.picture.startsWith("/media/") ? [a.picture] : [];
  const faces = ["logo"].concat(own, heads).map((f) => face_pick_html(f, f === a?.picture));
  const upload = `<button type="button" class="chip upload">Upload a picture</button><input type="file" class="upfile" accept="image/png,image/jpeg,image/webp,image/gif" hidden>`;
  const set = (key: string, name: string, about: string, control: string) => `<div class="set" data-key="${key}"><label for="ag-${key}">${esc(name)}${about === "" ? "" : `<small>${esc(about)}</small>`}</label><div class="field">${control}</div><p class="err"></p></div>`;
  const def_voice = tts.global_voice !== "" ? "Default (" + tts.global_voice + ")" : "Default (none)";
  const cur_voice = (a?.tts_voice ?? "").trim();
  const voice_ctrl = tts.openrouter && tts.has_model
    ? `<input type="hidden" name="tts_voice" value="${esc(cur_voice)}"><div class="onewrap">${agent_voice_pick_html(cur_voice, tts.global_voice)}</div>`
    : `<input id="ag-tts_voice" name="tts_voice" maxlength="200" value="${esc(cur_voice)}" placeholder="${esc(def_voice)}" spellcheck="false" autocapitalize="off">`;
  const voice_row = tts.openrouter && tts.has_model
    ? `<div class="set one" data-key="tts_voice"><div class="one-head"><span>Voice</span></div>${voice_ctrl}<p class="err"></p></div>`
    : set("tts_voice", "Voice", "", voice_ctrl);
  const inheriting = a === null || a.tts_speed === null || a.tts_speed === undefined;
  const eff_speed = inheriting ? tts.global_speed : (a.tts_speed as number);
  const speed_label = format_speed(eff_speed) + (inheriting ? " (default)" : "");
  const speed_pct = (((eff_speed - 0.5) / 1.5) * 100).toFixed(2) + "%";
  const speed_row = `<div class="set speed" data-key="tts_speed"><div class="one-head"><label for="ag-tts_speed">Speed</label><span class="speed-val">${esc(speed_label)}</span></div><div class="field"><input id="ag-tts_speed" class="speed-range" type="range" name="tts_speed" min="0.5" max="2" step="0.25" value="${eff_speed}" style="--at:${speed_pct}" aria-valuetext="${esc(speed_label)}"></div><p class="err"></p></div>`;
  const tts_sec = section_html("Text to speech", voice_row + speed_row);
  const history = a === null ? "" : section_html("History", `<div class="item"><p>Import history<small>Past Claude and ChatGPT chats, into its memory.</small></p><button type="button" class="chip imp">Import</button></div>`);
  const archive = a === null ? "" : section_html("Archive", `<div class="item"><p>Archive ${esc(a.name)}<small>Settings can restore it.</small></p><button type="button" class="chip red archive">Archive</button></div>`);
  // an agent saves as it's edited (#125); a new one is made with Create
  const create = a === null ? `<div class="save"><p class="why"></p><button class="chip go">Create</button></div>` : "";
  return `<form class="settings agent" autocomplete="off">`
    + section_html("Picture", `<div class="faces">${faces.join("")}</div><p class="up">${upload}<span class="why"></span></p>`)
    + section_html("Agent",
      set("name", "Name", "", `<input id="ag-name" name="name" maxlength="24" value="${esc(a?.name ?? "")}" spellcheck="false">`)
      + set("about", "Description", "For the chat list and the other agents.", `<input id="ag-about" name="about" maxlength="120" value="${esc(a?.about ?? "")}">`)
      + set("prompt", "Instructions", "Who it is and what it does.", `<div class="prompt-box"><div class="prompt-head${a === null || a.name.trim() === "" ? " empty" : ""}">${esc(a === null || a.name.trim() === "" ? "You are …" : "You are " + a.name.trim() + ".")}</div><textarea id="ag-prompt" name="prompt" rows="6" spellcheck="true">${esc(a?.prompt ?? "")}</textarea></div>`))
    + tts_sec
    + create + `</form>` + history + archive;
}

export function face_pick_html(picture: string, on: boolean): string {
  return `<label class="face"><input type="radio" name="picture" value="${esc(picture)}"${on ? " checked" : ""}>${face_html(picture)}</label>`;
}

export function archived_html(team: View.Mate[]): string {
  const gone = team.filter((m) => m.archived !== 0 && !m.temp);
  const one = (m: View.Mate) => `<div class="item" data-id="${esc(m.id)}">${face_html(m.picture)}<p>${esc(m.name)}<small>${esc(m.about)}</small></p><button class="chip restore">Restore</button><button class="chip red delete">Delete</button></div>`;
  return gone.length === 0 ? "" : section_html("Archived agents", gone.map(one).join(""));
}

// the account page: the server's settings come into .owned, the
// notifications switch into General's slot, or the page's own while there
// are no settings to show
export function account_html(): string {
  const foot = `<div class="foot"><button class="chip out">Sign out</button><span class="ver"></span></div>`;
  return `<div class="owned"></div><div class="notify-slot"></div>`
    + section_html("MCP servers", `<div class="mcp"></div>`)
    + section_html("API", `<div class="senders"></div>`, "Let other software, including other Ki instances, send messages to your agents.")
    + section_html("Other Ki servers", `<div class="peers"></div>`, "Add a server to let your agents message the other server's agents.")
    + `<div class="archived"></div>` + foot;
}

export function senders_html(senders: Sender[], agents: Array<{ id: string; name: string }>): string {
  const names = new Map(agents.map((a) => [a.id, a.name]));
  const row = (x: Sender) => {
    const allowed = x.agents.map((id) => names.get(id)).filter((n): n is string => n !== undefined);
    const used = x.used === 0 ? "Never used" : "Last used " + new Date(x.used).toLocaleString();
    const summary = (allowed.length === 0 ? "No agents" : allowed.join(", ")) + " · " + used;
    return `<li data-id="${esc(x.id)}"><span class="row-info">${esc(x.name)}<small>${esc(summary)}</small></span><button type="button" class="out" data-revoke="${esc(x.id)}" aria-label="Remove ${esc(x.name)}">${REMOVE}</button></li>`;
  };
  const rows = senders.length === 0 ? "" : `<ol class="mlist">${senders.map(row).join("")}</ol>`;
  const add = `<button type="button" class="madd sender-add-btn">Add API key</button>`;
  return rows + add;
}

export function sender_dialog_html(token: string, agents: Array<{ id: string; name: string }>): string {
  const picked = agents.length === 1 ? [agents[0].id] : [];
  const checks = agents.length === 0
    ? `<p class="muted">No active agents.</p>`
    : `<div class="checks">${agents.map((a) => `<label class="check"><input type="checkbox" name="agents" value="${esc(a.id)}"${picked.includes(a.id) ? " checked" : ""}><span>${esc(a.name)}</span></label>`).join("")}</div>`;
  return `<div class="bar"><h2 id="dlg-title">Add API key</h2><button type="button" class="chip close-dlg">Close</button></div><form><div class="set"><label for="api-key-name">Name</label><div class="field"><input id="api-key-name" name="name" placeholder="unattended-upgrades" required></div></div><div class="set"><label for="api-key-token">API key<small>Becomes active once you click Create API key, and won't be shown again after closing.</small></label><div class="field token-field"><input id="api-key-token" name="token" value="${esc(token)}" readonly spellcheck="false"><button type="button" class="chip copy-tok">Copy</button></div></div><fieldset class="set checks-group"><legend>Allow messages to these agents</legend>${checks}</fieldset><p class="err" role="alert"></p><div class="actions"><button type="submit" class="chip primary">Create API key</button></div></form>`;
}

export function peers_html(peers: Peer[]): string {
  const row = (x: Peer) => {
    const tok = x.tail === "" ? "Token set" : "Token …" + x.tail;
    return `<li data-id="${esc(x.id)}"><button type="button" class="edit-row" data-edit="${esc(x.id)}"><span>${esc(x.name)}<small>${esc(x.url)} · ${esc(tok)}</small></span></button><button type="button" class="out" data-remove="${esc(x.id)}" aria-label="Remove ${esc(x.name)}">${REMOVE}</button></li>`;
  };
  const rows = peers.length === 0 ? "" : `<ol class="mlist">${peers.map(row).join("")}</ol>`;
  const add = `<button type="button" class="madd peer-add-btn">Add server</button>`;
  return rows + add;
}

export function peer_dialog_html(peer: Peer | null): string {
  const title = peer === null ? "Add server" : "Edit server";
  const submit = peer === null ? "Add server" : "Save";
  const tok_ph = peer === null ? "API key from the other Ki server" : "Leave blank to keep current token";
  return `<div class="bar"><h2 id="dlg-title">${title}</h2><button type="button" class="chip close-dlg">Close</button></div><form><div class="set"><label for="peer-name">Name</label><div class="field"><input id="peer-name" name="name" value="${esc(peer?.name ?? "")}" placeholder="work" required></div></div><div class="set"><label for="peer-url">URL</label><div class="field"><input id="peer-url" name="url" value="${esc(peer?.url ?? "")}" placeholder="https://ki.example.ts.net" required></div></div><div class="set"><label for="peer-token">Token</label><div class="field"><input id="peer-token" name="token" type="password" autocomplete="new-password" placeholder="${tok_ph}"${peer === null ? " required" : ""}></div></div><p class="test-note" role="status"></p><p class="err" role="alert"></p><div class="actions"><button type="button" class="chip test-peer">Test connection</button><button type="submit" class="chip primary">${submit}</button></div></form>`;
}

export function notify_html(notify: Notify): string {
  if (notify === "home") {
    return `<div class="item notify-row"><p>Notifications<small>Add to Home Screen to enable</small></p></div>`;
  }
  const note = notify === "blocked" ? `<small>Blocked in browser settings</small>` : "";
  const button = `<button id="set-notify" type="button" class="switch notify" role="switch" aria-checked="${notify === "on"}"${notify === "blocked" ? " disabled" : ""}></button>`;
  return `<div class="item notify-row"><label for="set-notify">Notifications${note}</label>${button}</div>`;
}

// the title of a card that holds one model, and what it's for (its
// controls' names, its modal's title)
const ONE: Record<string, string> = {
  compactor      : "Model",
  voice_provider : "Provider",
  voice          : "Model",
  tts_provider   : "Provider",
  tts            : "Model",
  tts_voice      : "Voice",
};
export const ONE_FOR: Record<string, string> = {
  compactor      : "Compactor",
  voice_provider : "STT",
  voice          : "STT",
  tts_provider   : "TTS",
  tts            : "TTS",
  tts_voice      : "TTS voice",
};

export const SUBS: Array<{ title: string; provider: SubProvider }> = [
  { title: "Anthropic", provider: "claude-sub" },
  { title: "OpenAI",    provider: "openai-sub" },
  { title: "Google",    provider: "google-sub" },
];

const SIGN_IN: Record<SubProvider, string> = {
  "claude-sub" : "ki serve claude login",
  "openai-sub" : "ki serve chatgpt login",
  "google-sub" : "ki serve google login",
};

export function sign_in_html(v: SubProvider, signed: boolean): string {
  return signed ? "Signed in" : "<code>" + esc(SIGN_IN[v]) + "</code>";
}

function key_status_html(p: ApiProviderView): string {
  if (p.key_from === "env") {
    return "Key set by <code>" + esc(p.key_env ?? "env") + "</code>";
  }
  if (p.has_key) {
    return p.key_tail === "" ? "Key set" : "Key <code>…" + esc(p.key_tail) + "</code>";
  }
  return p.openrouter ? "No key" : "No key (optional)";
}

function provider_cards_html(page: Page, all: Map<string, Row>): string {
  return SUBS.map((s) => sub_html(s, page, all)).join("") + page.api_providers.map((p) => api_provider_html(p)).join("");
}

export function api_provider_html(p: ApiProviderView): string {
  const head = `<div class="card-head-row"><span class="card-head" title="${esc(p.id)}">${esc(p.name)}</span><div class="card-actions"><button type="button" class="chip prov-edit" data-p="${esc(p.id)}">Edit</button><button type="button" class="out prov-del" data-p="${esc(p.id)}" aria-label="Delete ${esc(p.name)}">${REMOVE}</button><input type="checkbox" role="switch" class="switch prov-on" data-p="${esc(p.id)}" aria-label="Enable ${esc(p.name)}"${p.enabled ? " checked" : ""}></div></div>`;
  const meta = `<p class="meta card-url">${esc(p.url)} · ${key_status_html(p)}</p>`;
  const zdr_box = !p.openrouter ? "" : `<div class="set zdr"><label class="opt"><span>Zero Data Retention</span><input type="checkbox" role="switch" class="switch prov-zdr" data-p="${esc(p.id)}"${p.zdr !== false ? " checked" : ""}></label></div>`;
  const fast_box = !p.openrouter ? "" : `<div class="set zdr"><label class="opt"><span>Fast mode</span><input type="checkbox" role="switch" class="switch prov-fast" data-p="${esc(p.id)}"${p.fast === true ? " checked" : ""}></label></div>`;
  return `<div class="card set block api-block" data-provider="${esc(p.id)}">${head}${meta}${zdr_box}${fast_box}<div class="mwrap" data-l="m:${esc(p.id)}"></div><p class="warn" role="status"></p><p class="err"></p></div>`;
}

export function provider_dialog_html(p: ApiProviderView | null): string {
  const title = p === null ? "Add provider" : "Edit provider";
  const submit = p === null ? "Add provider" : "Save";
  const key_env = p !== null && p.key_from === "env";
  const key_ph = p === null ? "Optional (required for OpenRouter)" : p.has_key ? "Leave blank to keep current key" : "Optional (required for OpenRouter)";
  const key_row = key_env
    ? `<div class="set"><label>API key</label><p class="meta">Set by <code>${esc(p.key_env ?? "env")}</code> on the server.</p></div>`
    : `<div class="set"><label for="prov-key">API key</label><div class="field"><input id="prov-key" name="key" type="password" autocomplete="new-password" placeholder="${key_ph}" spellcheck="false" autocapitalize="off"></div>${p !== null && p.has_key && p.key_from === "file" ? `<label class="check clear-key"><input id="prov-clear-key" type="checkbox" name="clear_key">Remove stored key</label>` : ""}</div>`;
  return `<div class="bar"><h2 id="dlg-title">${title}</h2><button type="button" class="chip close-dlg">Close</button></div><form><div class="set"><label for="prov-name">Name</label><div class="field"><input id="prov-name" name="name" value="${esc(p?.name ?? "")}" placeholder="LM Studio" maxlength="60" required></div></div><div class="set"><label for="prov-url">Base URL</label><div class="field"><input id="prov-url" name="url" value="${esc(p?.url ?? "")}" placeholder="http://localhost:1234/v1" spellcheck="false" autocapitalize="off" required></div></div>${key_row}<p class="test-note" role="status"></p><p class="err" role="alert"></p><div class="actions"><button type="button" class="chip test-prov">Test connection</button><button type="submit" class="chip primary">${submit}</button></div></form>`;
}

export function settings_html(page: Page): string {
  const all = new Map(page.settings.filter((r) => r.web).map((r) => [r.key, r]));
  const error = page.error === null ? "" : `<p class="why bad">${esc(page.error)}</p>`;
  const none = page.none === null ? "" : `<p class="why bad">${esc(page.none).replace(/`([^`]+)`/g, "<code>$1</code>")}.</p>`;
  const general = `<section class="general"><h2>General</h2><div class="notify-slot"></div></section>`;
  const providers = `<h3>Providers</h3><div class="cards providers-cards">${provider_cards_html(page, all)}</div><button type="button" class="madd prov-add">Add provider</button>`;
  const profiles = `<h3>Profiles</h3>${page.profiles_env ? `<p class="meta">Set by KI_PROFILES</p>` : ""}<div class="set profiles" data-key="profiles"><div class="field"></div><p class="err"></p></div>`;
  const comp = all.get("compactor");
  const compactor = comp === undefined ? "" : `<h3>Compactor</h3><div class="card">${one_html(comp)}</div>`;
  return error + none + `<form class="settings" autocomplete="off">` + general + section_html("Models", providers + profiles + compactor) + stt_html(all) + tts_html(all) + `</form>`;
}

function stt_html(all: Map<string, Row>): string {
  const vp = all.get("voice_provider");
  const voice = all.get("voice");
  const zdr = all.get("voice_zdr");
  const card = (vp === undefined ? "" : one_html(vp)) + (voice === undefined ? "" : one_html(voice)) + (zdr === undefined ? "" : switch_html(zdr, "Zero Data Retention", zdr.value !== "off"));
  return `<section class="stt"><h2>Speech to text</h2><div class="card">${card}</div></section>`;
}

function tts_speed_html(r: Row): string {
  const raw = Number(r.value);
  const val = Number.isFinite(raw) ? Math.round(Math.min(2, Math.max(0.5, raw)) * 4) / 4 : 1;
  const label = format_speed(val);
  const pct = (((val - 0.5) / 1.5) * 100).toFixed(2) + "%";
  const env = r.from === "env" ? `<span class="meta">Set by ${esc(r.env)}</span>` : "";
  const dis = r.from === "env" ? " disabled" : "";
  return `<div class="set speed" data-key="${esc(r.key)}"><div class="one-head"><label for="set-${esc(r.key)}">Speed</label><span class="speed-val">${esc(label)}</span>${env}</div><div class="field"><input id="set-${esc(r.key)}" class="speed-range" type="range" name="${esc(r.key)}" min="0.5" max="2" step="0.25" value="${val}" style="--at:${pct}" aria-valuetext="${esc(label)}"${dis}></div><p class="err"></p></div>`;
}

function tts_html(all: Map<string, Row>): string {
  const tp = all.get("tts_provider");
  const tts = all.get("tts");
  const tv = all.get("tts_voice");
  const spd = all.get("tts_speed");
  const zdr = all.get("tts_zdr");
  const card = (tp === undefined ? "" : one_html(tp)) + (tts === undefined ? "" : one_html(tts)) + (tv === undefined ? "" : one_html(tv)) + (spd === undefined ? "" : tts_speed_html(spd)) + (zdr === undefined ? "" : switch_html(zdr, "Zero Data Retention", zdr.value === "on"));
  return `<section class="tts"><h2>Text to speech</h2><div class="card">${card}</div></section>`;
}

function one_html(r: Row): string {
  const end = r.from === "env" ? `<span class="meta">Set by ${esc(r.env)}</span>` : from_html(r);
  return `<div class="set one" data-key="${esc(r.key)}"><div class="one-head"><span>${esc(ONE[r.key] ?? r.key)}</span>${end}</div><input type="hidden" name="${esc(r.key)}" value="${esc(r.value)}"><div class="onewrap"></div><p class="warn" role="status"></p><p class="err"></p></div>`;
}

export type One = { text: string; small: string; off: boolean; efforts: string[]; effort: string; effort_locked?: boolean };

export function one_field_html(key: string, o: One | null, locked: boolean, empty_label = "Not set"): string {
  const name = ONE_FOR[key] ?? key;
  const noun = key === "voice_provider" || key === "tts_provider" ? "provider" : key === "tts_voice" ? "voice" : "model";
  const shown = o === null ? `<span class="none">${esc(empty_label)}</span>` : `<span${o.off ? ` class="off"` : ""}>${esc(o.text)}${o.small === "" ? "" : ` <small>${esc(o.small)}</small>`}</span>`;
  const label = name.toLowerCase().endsWith(" " + noun) ? name : name + " " + noun;
  const said = label + ": " + (o === null ? empty_label : o.text + (o.small === "" ? "" : " " + o.small));
  const field = `<button type="button" class="one-pick" data-one="${esc(key)}" aria-label="${esc(said)}"${locked ? " disabled" : ""}>${shown}<svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg></button>`;
  const seg = (part: string, all: string[], on: string, off: boolean) => (all.length < 2 ? "" : `<div class="seg" role="radiogroup" aria-label="${esc(name + " " + part.toLowerCase())}">${all.map((x) => `<label><input type="radio" name="${esc(key)}.${part.toLowerCase()}" value="${esc(x)}"${x === on ? " checked" : ""}${off ? " disabled" : ""}><span>${esc(x)}</span></label>`).join("")}</div>`);
  return field + (o === null ? "" : seg("Effort", o.efforts, o.effort, locked || o.effort_locked === true));
}

function sub_html(b: (typeof SUBS)[number], page: Page, all: Map<string, Row>): string {
  const providers = all.get("providers");
  const on = list(providers?.value ?? "");
  const locked = (r: Row | undefined) => (r?.from === "env" ? " disabled" : "");
  const set_by = (r: Row | undefined) => (r?.from === "env" ? `<p class="meta">Set by ${esc(r.env)}</p>` : "");
  const v = b.provider;
  const head = `<label class="opt card-head" title="${v}"><span>${esc(b.title)}</span><input type="checkbox" role="switch" class="switch" name="providers" value="${v}"${on.includes(v) ? " checked" : ""}${locked(providers)}></label>`;
  const how = `<p class="meta" data-sign-in="${v}">${sign_in_html(v, page.usable.includes(v))}</p>`;
  const fast = v === "openai-sub" ? all.get("openai_fast") : undefined;
  const fast_box = fast === undefined ? "" : `<div class="set zdr" data-key="openai_fast"><label class="opt"><span>Fast mode</span><input type="checkbox" role="switch" class="switch" name="openai_fast" value="on"${fast.value === "on" ? " checked" : ""}${locked(fast)}></label>${set_by(fast)}<p class="err"></p></div>`;
  return `<div class="card set block sub-block" data-key="providers models" data-provider="${v}">${head}${set_by(providers)}${how}${fast_box}<div class="mwrap" data-l="m:${v}"></div>${set_by(all.get("models"))}<p class="err"></p></div>`;
}

export function mlist_html(key: string, items: Array<{ value: string; text: string; small?: string; off?: string }>, locked = false): string {
  const grip = (m: (typeof items)[number], j: number) => (locked ? "" : `<button type="button" class="grip" data-l="${esc(key)}" data-j="${j}" aria-label="Move ${esc(m.text)}">⠿</button>`);
  const out = (m: (typeof items)[number], j: number) => (locked ? "" : `<button type="button" class="out" data-l="${esc(key)}" data-j="${j}" aria-label="Remove ${esc(m.text)}">${REMOVE}</button>`);
  const one = (m: (typeof items)[number], j: number) => `<li data-j="${j}"${m.off ? ` class="off" title="${esc(m.off)}"` : ""}>${grip(m, j)}<span>${esc(m.text)}${m.small === undefined ? "" : ` <small>${esc(m.small)}</small>`}</span>${out(m, j)}</li>`;
  const rows = items.length === 0 ? "" : `<ol class="mlist">${items.map(one).join("")}</ol>`;
  return rows + (locked ? "" : `<button type="button" class="madd" data-l="${esc(key)}">Add model</button>`);
}

export function offered(catalog: Catalog, providers: Provider[]): string[] {
  return Pick.models(catalog, providers).map(([p, m]) => p + ":" + m.label);
}

export function profiles_html(profiles: Array<{ name: string; items: Array<{ value: string; text: string; small?: string; off?: string }>; warn: string }>, locked: boolean): string {
  const del = (i: number) => (locked ? "" : `<button type="button" class="chip red pdel" data-i="${i}">Delete</button>`);
  const one = (p: (typeof profiles)[number], i: number) =>
    `<div class="card prof" data-i="${i}"><div class="name"><input class="pname" enterkeyhint="done" data-i="${i}" value="${esc(p.name)}" aria-label="Name" placeholder="Profile name" maxlength="60" spellcheck="false" autocapitalize="off"${locked ? " disabled" : ""}>${del(i)}</div>${mlist_html("p:" + i, p.items, locked)}<p class="warn" role="status">${esc(p.warn)}</p></div>`;
  const cards = profiles.length === 0 ? "" : `<div class="cards">${profiles.map(one).join("")}</div>`;
  return cards + (locked ? "" : `<button type="button" class="madd pnew">Add profile</button>`);
}

function switch_html(r: Row, name: string, on: boolean): string {
  const env = r.from === "env";
  const box = `<input id="set-${r.key}" class="switch" type="checkbox" role="switch" name="${r.key}" value="on"${on ? " checked" : ""}${env ? " disabled" : ""}>`;
  return `<div class="set" data-key="${r.key}"><div class="row"><label for="set-${r.key}">${esc(name)}${env ? `<small>Set by ${esc(r.env)}</small>` : ""}</label>${box}</div><p class="err"></p></div>`;
}

export function list(text: string): string[] {
  return text.split(",").map((x) => x.trim()).filter((x) => x !== "");
}

export function from_html(r: Row): string {
  return `<span class="from">${r.from === "file" ? `<button type="button" class="reset">Reset</button>` : ""}</span>`;
}

export function profile_first(entries: string[], catalog: Catalog, configured: Map<Provider, string[]>): { provider: Provider; model: NonNullable<ReturnType<typeof Pick.model>>; effort?: string } | undefined {
  for (const entry of entries) {
    const i = entry.indexOf(":");
    const head = i < 0 ? "" : entry.slice(0, i).trim();
    const parsed = Pick.parse(entry, configured.get(head));
    if (parsed === null) {
      continue;
    }
    const model = Pick.model(catalog, parsed.provider, parsed.model);
    if (model === undefined) {
      continue;
    }
    const effort = parsed.effort === undefined ? undefined : Pick.take(model, parsed.effort) ?? undefined;
    return { provider: parsed.provider, model, ...(effort === undefined ? {} : { effort }) };
  }
  return undefined;
}

export function pick_mend(text: string, catalog: Catalog, providers: Provider[], profiles: Array<{ id: string; list: string[] }>, configured: Map<Provider, string[]>): string {
  const i = text.indexOf(":");
  const head = i < 0 ? text : text.slice(0, i);
  const prof = profiles.find((p) => p.id === head);
  if (prof !== undefined && !configured.has(head)) {
    const pp = Pick.parse_profile(text);
    const hit = profile_first(prof.list, catalog, configured);
    if (hit === undefined) {
      return head;
    }
    const m = hit.model;
    const raw_e = pp?.effort ?? "";
    const effort = hit.effort ?? (m.efforts.length === 0 ? "" : Pick.closest(m, raw_e !== "" ? raw_e : "medium"));
    return effort !== "" ? [head, effort].join(":") : head;
  }
  const parsed = Pick.parse(text, configured.get(head));
  if (parsed === null || !providers.includes(parsed.provider)) {
    return text;
  }
  const m = Pick.model(catalog, parsed.provider, parsed.model) ?? Pick.models(catalog, [parsed.provider])[0]?.[1];
  if (m === undefined) {
    return text;
  }
  const raw_e = parsed.effort ?? "";
  const effort = raw_e !== "" ? Pick.closest(m, raw_e) : m.effort;
  return Pick.format(parsed.provider, m.label, effort, configured.get(parsed.provider));
}

function section_html(title: string, body: string, sub = ""): string {
  return `<section><h2>${esc(title)}</h2>${sub === "" ? "" : `<p class="sub">${esc(sub)}</p>`}${body}</section>`;
}

function block_html(b: Md.Block, cmds: Set<string> | null = null): string {
  switch (b.$) {
    case "Para": {
      return `<p>${spans_html(b.x, true, [false, false], cmds)}</p>`;
    }
    case "Head": {
      const tag = "h" + Math.min(4, b.k + 1);
      return `<${tag}>${spans_html(b.x, true, [false, false], cmds)}</${tag}>`;
    }
    case "Code": {
      const lang = b.k === "" ? "" : `<span class="lang">${esc(b.k)}</span>`;
      return `<pre>${copy_html(b.x)}${lang}<code>${esc(b.x)}</code></pre>`;
    }
    case "Rule": {
      return "<hr>";
    }
    case "Quot": {
      return `<blockquote>${b.x.map((x) => block_html(x, cmds)).join("")}</blockquote>`;
    }
    case "List": {
      const tag = b.k ? "ol" : "ul";
      const start = b.k && b.n !== 1 ? ` start="${b.n}"` : "";
      const box = (c: boolean | null) => (c === null ? "" : `<input type="checkbox" disabled${c ? " checked" : ""}> `);
      const items = b.x.map((item, k) => `<li${b.c[k] == null ? "" : ` class="task"`}>${box(b.c[k] ?? null)}${item_html(item, b.t, cmds)}</li>`);
      return `<${tag}${start}>${items.join("")}</${tag}>`;
    }
    case "Tabl": {
      const rows = b.x.map((row, i) => {
        const tag = i === 0 ? "th" : "td";
        const cells = row.map((cell, c) => `<${tag}${b.a[c] ? ` style="text-align:${b.a[c]}"` : ""}>${spans_html(cell, true, [false, false], cmds)}</${tag}>`);
        return `<tr>${cells.join("")}</tr>`;
      });
      return `<div class="table"><table>${rows.join("")}</table></div>`;
    }
    case "Diff": {
      return diff_html(b.k, b.x);
    }
    case "File": {
      return file_html(b.k, b.n, b.x);
    }
  }
}

function item_html(blocks: Md.Block[], tight: boolean, cmds: Set<string> | null = null): string {
  return blocks.map((b) => (tight && b.$ === "Para" ? spans_html(b.x, true, [false, false], cmds) : block_html(b, cmds))).join("");
}

function diff_html(file: string, hunks: Md.Line[][]): string {
  const all   = hunks.flat();
  const nw    = all.reduce((w, l) => Math.max(w, String(l.n).length), 0);
  const adds  = all.filter((l) => l.s === "+").length;
  const dels  = all.filter((l) => l.s === "-").length;
  const head  = `<span class="lang">${esc(file)} <b class="add">+${adds}</b> <b class="del">-${dels}</b></span>`;
  const line  = (l: Md.Line) => `<span class="${MARKS[l.s]}"><i>${l.n}</i>${l.s} ${esc(l.x)}</span>`;
  const lines = hunks.map((h) => h.map(line).join("")).join(`<span class="gap">⋯</span>`);
  return `<pre class="diff" style="--nw:${nw}ch">${head}<code>${lines}</code></pre>`;
}

function file_html(shown: string, from: number, lines: string[]): string {
  const nw   = String(from + lines.length - 1).length;
  const head = `<span class="lang">${esc(shown)}</span>`;
  const body = lines.map((x, k) => `<span class="file"><i>${from + k}</i>${esc(x)}</span>`).join("");
  return `<pre class="diff" style="--nw:${nw}ch">${head}<code>${body}</code></pre>`;
}

function chip_html(url: string, name: string, store: View.StoreUrl): string {
  const file  = View.store_name(store, name);
  const shown = name.trim() || file;
  return `<a class="file" href="${esc(url)}" download="${esc(file)}" title="Download ${esc(file)}"><span class="ic">📎</span><span class="fname">${esc(shown)}</span><small data-of="${esc(url)}"></small></a>`;
}

function model_html(url: string, label: string, title: string): string {
  const fallback = url.slice(url.lastIndexOf("/") + 1);
  const name = View.media_name(label) || fallback;
  const tip = title === "" ? "" : ` title="${esc(title)}"`;
  const k = esc(url);
  return `<span class="media model" data-src="${k}" data-name="${esc(name)}"${tip}><span class="model-stage" role="img" aria-label="${esc(name)}"></span><span class="model-bar"><button class="model-btn model-reset" type="button" title="Reset view" aria-label="Reset view" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg></button><a class="model-btn model-dl" href="${k}" download="${esc(name)}" title="Download ${esc(name)}" aria-label="Download ${esc(name)}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/></svg></a></span><span class="model-note" hidden></span></span>`;
}

// linked: whether names may become links, not in a link already; glued:
// whether a letter is shown right before and after the spans, so a name
// in "x**Coder**" or "**Coder**s" is no whole word
function spans_html(spans: Md.Span[], linked = true, glued: [boolean, boolean] = [false, false], cmds: Set<string> | null = null, tight: [boolean, boolean] = [false, false]): string {
  const texts = spans.map((s) => (s.$ === "Brk" ? "\n" : Md.spans_text([s])));
  const before = [glued[0]];
  texts.forEach((t, i) => {
    before.push(t === "" ? before[i] : WORD_END.test(t));
  });
  const after = [glued[1]];
  [...texts].reverse().forEach((t, i) => {
    after.push(t === "" ? after[i] : WORD_START.test(t));
  });
  const edge = View.span_tight(spans, tight);
  return spans.map((s, i) => span_html(s, linked, [before[i], after[spans.length - 1 - i]], cmds, edge[i])).join("");
}

function text_html(x: string, linked: boolean, glued: [boolean, boolean], cmds: Set<string> | null = null, tight: [boolean, boolean] = [false, false]): string {
  if (cmds !== null && cmds.size > 0) {
    const out: string[] = [];
    let at = 0;
    for (const t of View.slash_words(x)) {
      if (!cmds.has(t.name) || (t.start === 0 && tight[0]) || (t.end === x.length && tight[1])) {
        continue;
      }
      if (t.start > at) {
        out.push(text_html(x.slice(at, t.start), linked, [at === 0 ? glued[0] : false, false]));
      }
      out.push(`<span class="cmd">/${esc(t.name)}</span>`);
      at = t.end;
    }
    if (at > 0) {
      if (at < x.length) {
        out.push(text_html(x.slice(at), linked, [false, glued[1]]));
      }
      return out.join("");
    }
  }
  const parts = linked && NAMES.re !== null ? x.split(NAMES.re) : [x];
  const last = parts.length - 2;
  return parts.map((p, k) => {
    const cut = (k === 1 && parts[0] === "" && glued[0]) || (k === last && parts[k + 1] === "" && glued[1]);
    const to = k % 2 === 1 && !cut ? NAMES.to.get(p) : undefined;
    return to === undefined ? esc(p).replace(/\bKi\b/g, `<span class="brand">Ki</span>`) : `<a class="name" href="${esc(to)}" data-go="${esc(to)}">${esc(p)}</a>`;
  }).join("");
}

function span_html(s: Md.Span, linked: boolean, glued: [boolean, boolean], cmds: Set<string> | null = null, tight: [boolean, boolean] = [false, false], lazy = false): string {
  switch (s.$) {
    case "Text": {
      return text_html(s.x, linked, glued, cmds, tight);
    }
    case "Code": {
      return `<code>${esc(s.x)}</code>`;
    }
    case "Bold": {
      return `<strong>${spans_html(s.x, linked, glued, cmds, [true, true])}</strong>`;
    }
    case "Ital": {
      return `<em>${spans_html(s.x, linked, glued, cmds, [true, true])}</em>`;
    }
    case "Strk": {
      return `<del>${spans_html(s.x, linked, glued, cmds, [true, true])}</del>`;
    }
    case "Link": {
      const store = View.store_file(s.k);
      if (store !== null) {
        return chip_html(s.k, Md.spans_text(s.x), store);
      }
      return `<a href="${esc(s.k)}"${s.t === "" ? "" : ` title="${esc(s.t)}"`} target="_blank" rel="noopener">${spans_html(s.x, false)}</a>`;
    }
    case "Pict": {
      const [k, title, kind] = [esc(s.k), s.t === "" ? "" : ` title="${esc(s.t)}"`, View.media_kind(s.k)];
      const store = kind === null ? View.store_file(s.k) : null;
      const pre = lazy ? "none" : "metadata";
      const dims = kind === "image" || kind === "video" ? dim_attrs(s.k) : "";
      return kind === "image" ? `<a class="media" href="${k}" target="_blank"><img src="${k}" alt="${esc(s.x)}"${title}${dims} loading="lazy"></a>`
        : kind === "video" ? `<video class="media" src="${k}"${title}${dims} controls preload="${pre}"></video>`
        : kind === "audio" ? `<audio class="media" src="${k}"${title} controls preload="${pre}"></audio>`
        : kind === "html" ? `<iframe class="media page" src="${esc(s.k + (s.k.includes("?") ? "&" : "?") + "page=1")}" title="${esc(s.t || s.x)}" sandbox="allow-scripts allow-popups" loading="lazy"></iframe>`
        : kind === "model" ? model_html(s.k, s.x, s.t)
        : store !== null ? chip_html(s.k, s.x, store)
        : `<a href="${k}"${title} target="_blank" rel="noopener">${esc(s.x || s.k)}</a>`;
    }
    case "Brk": {
      return "<br>";
    }
  }
}
