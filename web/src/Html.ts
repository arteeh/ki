import type { Vendor } from "../../AskAI.ts";
import * as Call from "../../Call.ts";
import * as Md from "../../Md.ts";
import { Pick, VENDORS, type Catalog, type Company } from "../../Pick.ts";
import type { Key, Page, Row } from "../../Settings.ts";
import * as Theme from "../../Theme.ts";
import * as Timer from "../../Timer.ts";
import * as View from "../../View.ts";

// this browser's notifications (main.ts notify_state): off, on, blocked
// in its settings, or only once on the Home Screen (an iPhone's Safari)
export type Notify = "off" | "on" | "blocked" | "home";

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

const TALL = 4000;


export const SHEETS = `<svg viewBox="0 0 16 16" width="15" height="15"><rect x="5.5" y="5.5" width="8" height="8" rx="1.8"/><path d="M10.5 3.5v-.2A1.8 1.8 0 0 0 8.7 1.5H4.3A1.8 1.8 0 0 0 2.5 3.3v4.4a1.8 1.8 0 0 0 1.8 1.8h.2"/></svg>`;
export const CHECK  = `<svg viewBox="0 0 16 16" width="15" height="15"><path d="M3 8.5l3.2 3L13 4.5"/></svg>`;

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

// an agent's picture: the logo, a premade head, or an upload
export function face_html(picture: string): string {
  if (picture === "logo") {
    return `<span class="pic logo"><i class="mark"></i></span>`;
  }
  const src = /^head-\d\d$/.test(picture) ? "/heads/" + picture + ".svg" : picture;
  return src === "" ? `<span class="pic"></span>` : `<img class="pic" src="${esc(src)}" alt="">`;
}

const TEAM = new Map<string, View.Mate>();

export function team_set(team: View.Mate[]): void {
  TEAM.clear();
  team.forEach((m) => TEAM.set(m.id, m));
}

// each agent, its subagents under it (#116): their face, name and the start
// of their task, their model and what they do now, and how long
export function list_html(team: View.Mate[], here: string | null, sub: string | null = null, now = Date.now()): string[] {
  return team.filter((m) => m.archived === 0).flatMap((m) => {
    const pill = m.unread > 0 ? `<span class="pill">${m.unread}</span>` : "";
    const on = m.id === here && sub === null ? ` aria-current="page"` : "";
    const subs = (m.subs ?? []).map((s) => {
      const to = "/a/" + esc(m.id) + "/s/" + esc(s.name);
      const mins = Math.round((now - s.at) / 60e3);
      const what = [s.model, s.effort, s.doing + (mins > 0 ? ", " + mins + " min" : "")].filter((x) => x !== "").join(" · ");
      const at = m.id === here && s.name === sub ? ` aria-current="page"` : "";
      return `<a class="mate kid" href="${to}" data-go="${to}"${at}><span class="face">${esc(s.face)}</span><span class="text"><span class="line"><b>${esc(s.name)}</b><small>${esc(s.task)}</small></span><small>${esc(what)}</small></span></a>`;
    });
    return [`<a class="mate" href="/a/${esc(m.id)}" data-go="/a/${esc(m.id)}"${on}>${face_html(m.picture)}<span class="text"><b>${esc(m.name)}</b><small>${esc(m.last)}</small></span>${pill}</a>`, ...subs];
  });
}

const MADE = new WeakMap<View.Row, { html: string; names: string }>();

// the names that link to their chat (#141): the team's, and the running
// subagents' of the chat shown, but not its own. Every name is matched, so
// one inside a longer one ("Ki" in "Ki Dev") stays part of it. here: the
// agent shown, whose store its pictures are in (#169)
const NAMES: { key: string; re: RegExp | null; to: Map<string, string>; here: string } = { key: "", re: null, to: new Map(), here: "" };

const WORD_END = /[\p{L}\p{N}_]$/u;
const WORD_START = /^[\p{L}\p{N}_]/u;

export function names_set(team: View.Mate[], here: string, sub: string | null): boolean {
  const to = new Map<string, string>();
  for (const m of team.filter((m) => m.archived === 0)) {
    to.set(m.name, "/a/" + m.id);
  }
  const subs = team.find((m) => m.id === here)?.subs ?? [];
  for (const s of subs) {
    to.set(s.name, "/a/" + here + "/s/" + s.name);
  }
  const own = sub ?? team.find((m) => m.id === here)?.name ?? "";
  to.delete(own);
  const names = [...new Set([...team.map((m) => m.name), ...subs.map((s) => s.name), own])].filter((n) => n !== "").sort((a, b) => b.length - a.length);
  const key = JSON.stringify([[...to], names, here]);
  if (key === NAMES.key) {
    return false;
  }
  NAMES.key = key;
  NAMES.to = to;
  NAMES.here = here;
  NAMES.re = names.length === 0 ? null : new RegExp("(?<![\\p{L}\\p{N}_])(" + names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + ")(?![\\p{L}\\p{N}_])", "u");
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
const BLOCKS = new WeakMap<Md.Block, { html: string; names: string }>();

// one entry of the composer's / list (#203): its name, its argument-hint
// dimmed, what it does cut to a line
export function slash_id(k: number): string {
  return "slash-" + k;
}

export function slash_html(s: View.Slash, k: number, on: boolean): string {
  const hint = s.hint === undefined ? "" : `<span class="hint">${esc(s.hint)}</span>`;
  return `<button type="button" role="option" id="${slash_id(k)}" tabindex="-1" class="${on ? "on" : ""}" aria-selected="${String(on)}" data-name="${esc(s.name)}"><b>/${esc(s.name)}</b>${hint}<span class="about">${esc(s.about.replace(/\s+/g, " "))}</span></button>`;
}

// matched commands or skills in a user message, in the accent (#203, #238):
// leading /goal only at the start; skills as standalone /name tokens
function cmd_blocks(blocks: Md.Block[], cmds: string[]): string[] {
  if (cmds.length === 1 && cmds[0] === "goal") {
    const rendered = blocks.map(block_kept);
    const at = "<p>/goal";
    return rendered.length === 0 || !rendered[0].startsWith(at) ? rendered : [`<p><span class="cmd">/goal</span>` + rendered[0].slice(at.length), ...rendered.slice(1)];
  }
  const set = new Set(cmds);
  return blocks.map((b) => block_html(b, set));
}

function block_kept(b: Md.Block): string {
  const made = BLOCKS.get(b);
  if (made !== undefined && made.names === NAMES.key) {
    return made.html;
  }
  const html = block_html(b);
  BLOCKS.set(b, { html, names: NAMES.key });
  return html;
}

export function row_html(row: View.Row): string {
  const made = MADE.get(row);
  if (made !== undefined && made.names === NAMES.key) {
    return made.html;
  }
  const html = row_make(row);
  MADE.set(row, { html, names: NAMES.key });
  return html;
}

function row_make(row: View.Row): string {
  switch (row.$) {
    case "Sum": {
      // a fold is a tool call's line and opens as one (#209, #231): its
      // whole summary, then its halves; one message's line (a team copy)
      // opens nothing
      if (row.n === 1) {
        return `<div class="block one" data-a="${row.id}"><div>${esc(row.text)}</div></div>`;
      }
      const act = act_html({ $: row.rows === null ? "Open" : "Shut", id: row.id, n: row.n });
      const head = `<summary${act}><span class="ic" aria-hidden="true">🧠</span><b title="${row.msgs} messages">${row.msgs}x</b><span class="arg">${esc(row.text)}</span></summary>`;
      const rows = (row.rows ?? []).map(row_html).join("");
      return `<details class="msg tool line mem"${row.rows === null ? "" : " open"} data-a="${row.id}">${head}<div class="full"><p class="call">${esc(row.full)}</p>${rows}</div></details>`;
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
        return `<details class="msg tool line said${queued}"${at}>${head}<div class="full">${body}${pics}</div></details>`;
      }
      const open = `<div class="msg ${row.kind}${queued}"${at}${who}>`;
      const html = `${open}${fold}${pics}</div>`;
      return tall || row.call !== null ? html : parts_keep(html, open + "</div>", [...blocks, ...(pics === "" ? [] : [pics])]);
    }
    case "Cap": {
      if (row.wait === true) {
        return `<p class="cap wait" role="status" aria-label="Working"><i></i><i></i><i></i></p>`;
      }
      return `<p class="cap${row.think === true ? " think" : ""}${row.earlier === true ? " earlier" : ""}">${esc(row.text)}</p>`;
    }
    case "Line": {
      return line_html(row);
    }
    case "Group": {
      return group_html(row);
    }
  }
}

// a tool call as one line: shell's command, write's or edit's path (cut
// on the left) with +N −M, else the tool and its main argument, and the
// device on the right; opened, the same row holds the whole input and
// then the whole result (#121)
function line_html(row: Extract<View.Row, { $: "Line" }>): string {
  const c = row.call;
  const at = row.id === null ? "" : ` data-a="${row.id}"`;
  const call = row.rows[0];
  const of = call.$ === "Msg" && call.of !== undefined ? ` data-of="${esc(call.of)}"` : "";
  const fail = row.echo?.startsWith("error") === true ? `<span class="bad" title="Failed">✕</span>` : "";
  const files = c.name === "write" || c.name === "edit";
  const lines = (row.echo ?? "").split("\n");
  const [adds, dels] = [lines.filter((l) => /^\+(?!\+\+)/.test(l)).length, lines.filter((l) => /^-(?!--)/.test(l)).length];
  const diff = files && row.echo !== null && fail === "" ? ` <b class="add">+${adds}</b> <b class="del">−${dels}</b>` : "";
  const arg = c.head.trim().replace(/\s*\n\s*/g, " ");
  const what = files ? `<span class="arg path"><bdi>${esc(c.head)}</bdi></span>` : arg === "" ? "" : `<span class="arg">${esc(arg)}</span>`;
  const name = c.name === "" ? "" : `<b>${esc(c.name)}</b>`;
  const where = c.device === "" ? "" : `<span class="on">· ${esc(c.device)}</span>`;
  const head = `<summary><span class="ic">${Theme.tool_glyph(c.name)}</span>${name}${what}${diff}${fail}${where}</summary>`;
  const phase = row.phase === undefined ? "" : " " + row.phase;
  return `<details class="msg tool line${phase}"${at}${of}>${head}<div class="full">${row.rows.map(line_part).join("")}</div></details>`;
}

// tool calls in a row as one line (#210): their tools by count, in the
// order each first came, and the devices they ran on; the dots while one is
// written, else the ring while one runs, else 🛠️; opened, each call's own
// line. ofs: its calls, by which it stays open as it changes
function group_html(row: Extract<View.Row, { $: "Group" }>): string {
  const at = row.id === null ? "" : ` data-a="${row.id}"`;
  const counts = new Map<string, number>();
  row.lines.map(View.line_tool).forEach((name) => counts.set(name, (counts.get(name) ?? 0) + 1));
  const what = [...counts].map(([name, n]) => n + "x " + name).join(", ");
  const devices = [...new Set(row.lines.map((l) => l.call.device).filter((d) => d !== ""))];
  const where = devices.length === 0 ? "" : `<span class="on">· ${esc(devices.join(", "))}</span>`;
  const ofs = row.lines.flatMap((l) => (l.rows[0].$ === "Msg" && l.rows[0].of !== undefined ? [l.rows[0].of] : []));
  const of = ofs.length === 0 ? "" : ` data-ofs="${esc(ofs.join(" "))}"`;
  const phase = row.phase === undefined ? "" : " " + row.phase;
  const head = `<summary><span class="ic">${Theme.TOOLS}</span><span class="arg">${esc(what)}</span>${where}</summary>`;
  return `<details class="msg tool line group${phase}"${at}${of}>${head}<div class="full">${row.lines.map(line_html).join("")}</div></details>`;
}

// an opened line's part: the call's whole input, or the result as it is
function line_part(row: View.Row): string {
  if (row.$ !== "Msg") {
    return row_html(row);
  }
  const input = row.call === null ? "" : `<p class="call">${esc(row.call.head)}</p>` + row.call.blocks.map((b) => block_html(b)).join("");
  const out = row.call === null ? row.body.map((b) => block_html(b)).join("") : "";
  return input + out + images_html(row.images);
}

function call_html(c: Call.Call): string {
  const where = c.device === "" ? "" : `<span class="on">· ${esc(c.device)}</span>`;
  const verb  = c.name === "" ? "" : `<b>${esc(c.name)}</b> `;
  return `<p class="call">${where}<span class="ic">${Theme.tool_glyph(c.name)}</span>${verb}${esc(c.head)}</p>` + c.blocks.map((b) => block_html(b)).join("");
}

function images_html(names: string[]): string {
  const pics = names.map((name) => {
    const url = "/image/" + esc(NAMES.here) + "/" + esc(name);
    return `<a href="${url}" target="_blank"><img src="${url}" alt="${esc(name)}" loading="lazy"></a>`;
  });
  return names.length === 0 ? "" : `<div class="pics">${pics.join("")}</div>`;
}

const MODES: Array<[string, string]> = [
  ["standard", "Each message is summarized for the agent's memory. Cheapest, good for long working sessions."],
  ["conversation", "Every message, including tool calls and outputs, stays word-for-word in the agent's view until you switch back. Use it for discussions. It costs more per turn."],
];

// modes: the standard/conversation button; talk: the context meter
export function pick_html(knobs: View.Knob[], talk: View.Talk | null, modes: boolean): string[] {
  const knob = (move: string, hint: string, text: string, rows: string) => [
    `<button title="${esc(hint)}" data-knob="${move}" popovertarget="pick-${move}" aria-haspopup="menu">${esc(text)}</button>`,
    `<div id="pick-${move}" class="choices" popover role="menu" aria-label="${move[0].toUpperCase() + move.slice(1)}">${rows}</div>`,
  ];
  const parts = knobs.map((k) => k.choices.length === 0 ? [`<span class="knob" title="${esc(k.hint)}">${esc(k.text)}</span>`] : knob(k.move, k.hint, k.text, k.choices.map(choice_html).join("")));
  const mode = ([name, hint]: [string, string], k: number) => {
    const here = (talk !== null) === (k === 1);
    return `<button role="menuitemradio" aria-checked="${here}" title="${esc(hint)}"${here ? " autofocus" : act_html({ $: "Talk", on: k === 1 })}>${name}</button>`;
  };
  const [now, about] = MODES[talk === null ? 0 : 1];
  const mode_knob = modes ? knob("mode", about, now, MODES.map(mode).join("")) : [];
  const used = talk === null ? 0 : View.talk_percent(talk);
  const heat = used >= 80 ? " hot" : used >= 50 ? " warm" : "";
  const rule = talk === null ? `<span class="rule"></span>` : `<span class="rule meter${heat}" style="--used:${used}%" title="Context: ${used}% used (${esc(View.talk_tokens(talk))})" role="meter" aria-valuenow="${used}" aria-valuemin="0" aria-valuemax="100" aria-label="Context used"></span>`;
  const dot = `<span class="dot">·</span>`;
  const join = (groups: string[][]) => groups.filter((g) => g.length > 0).flatMap((g, i) => (i === 0 ? g : [dot, ...g]));
  return [...join([mode_knob]), rule, ...join(parts)];
}

function choice_html(c: View.Choice): string {
  const head = c.vendor === null ? "" : `<p>${esc(c.vendor)}</p>`;
  const act  = c.here ? " autofocus" : act_html({ $: "Move", move: c.move, to: c.to });
  return `${head}<button role="menuitemradio" aria-checked="${c.here}"${act}>${esc(c.text)}</button>`;
}

export function mcp_html(plugs: View.Plug[]): string[] {
  const one = (p: View.Plug, k: number) => {
    const act = act_html({ $: "Plug", name: p.name });
    const id = "mcp-" + k;
    const button = `<button id="${id}" type="button" class="switch" role="switch" aria-checked="${p.on}" aria-label="${esc(p.name)}"${act}></button>`;
    return `<div class="item"><label for="${id}">${esc(p.name)}</label>${button}</div>`;
  };
  const none = `<p class="sub">None set up. Add them as <code>mcp</code> in a device's own config.json: they run on that device.</p>`;
  return plugs.length === 0 ? [none] : plugs.map(one);
}

export function timers_html(timers: Timer.Timer[]): string[] {
  return timers.map((t) => {
    const cancel = `<button class="cancel"${act_html({ $: "Unschedule", id: t.id })}>Cancel</button>`;
    return `<li data-id="${esc(t.id)}"><span class="when">${esc(Timer.timer_when(t))}</span><span class="text">${esc(t.text)}</span>${cancel}</li>`;
  });
}

// an agent as its settings page reads and saves it
export type Agent = { id: string; name: string; about: string; picture: string; prompt: string; own: boolean; template: string; archived: number; leader: boolean; lines: number };

// what Leader mode adds to each request: about 400 B a line (#168)
export function leader_cost(lines: number, agents: number): string {
  if (agents === 0) {
    return "Adds nothing now: there are no other agents.";
  }
  const kb = (lines * agents * 400) / 1000;
  const size = kb < 10 ? String(Math.round(kb * 10) / 10) : String(Math.round(kb));
  return "Adds about " + size + " KB to every request (" + lines + (lines === 1 ? " line" : " lines") + " × " + agents + (agents === 1 ? " agent" : " agents") + ").";
}

export function agent_html(a: Agent | null, others: number): string {
  const heads = Array.from({ length: 24 }, (_, k) => "head-" + String(k + 1).padStart(2, "0"));
  const [leader, lines] = [a?.leader ?? false, a?.lines ?? View.LINES];
  const own = a !== null && a.picture.startsWith("/media/") ? [a.picture] : [];
  const faces = ["logo"].concat(own, heads).map((f) => face_pick_html(f, f === a?.picture));
  const upload = `<button type="button" class="chip upload">Upload a picture</button><input type="file" class="upfile" accept="image/png,image/jpeg,image/webp,image/gif" hidden>`;
  const set = (key: string, name: string, about: string, control: string) => `<div class="set" data-key="${key}"><label for="ag-${key}">${esc(name)}${about === "" ? "" : `<small>${esc(about)}</small>`}</label><div class="field">${control}</div><p class="err"></p></div>`;
  const history = a === null ? "" : section_html("History", `<div class="item"><p>Import history<small>Past Claude and ChatGPT chats, into its memory.</small></p><button type="button" class="chip imp">Import</button></div>`);
  const archive = a === null ? "" : section_html("Archive", `<div class="item"><p>Archive ${esc(a.name)}<small>Settings can restore it.</small></p><button type="button" class="chip red archive">Archive</button></div>`);
  // an agent saves as it's edited (#125); a new one is made with Create
  const create = a === null ? `<div class="save"><p class="why"></p><button class="chip go">Create</button></div>` : "";
  return `<form class="settings agent" autocomplete="off">`
    + section_html("Picture", `<div class="faces">${faces.join("")}</div><p class="up">${upload}<span class="why"></span></p>`)
    + section_html("Agent",
      set("name", "Name", "", `<input id="ag-name" name="name" maxlength="24" value="${esc(a?.name ?? "")}" spellcheck="false">`)
      + set("about", "Description", "For the chat list and the other agents.", `<input id="ag-about" name="about" maxlength="120" value="${esc(a?.about ?? "")}">`)
      + set("prompt", "System prompt", "Who it is and what it does.", `<textarea id="ag-prompt" name="prompt" rows="6" spellcheck="true">${esc(a?.prompt ?? "")}</textarea>`)
      + `<div class="set" data-key="leader"><div class="row"><label for="ag-leader">Leader mode<small>Each turn, the newest lines of every other agent's memory, to zoom into.</small></label><input type="checkbox" role="switch" class="switch" id="ag-leader" name="leader"${leader ? " checked" : ""}></div><p class="err"></p></div>`
      + `<div class="set lines" data-key="lines"${leader ? "" : " hidden"}><label for="ag-lines">Lines per agent<small class="cost">${esc(leader_cost(lines, others))}</small></label><div class="field"><input id="ag-lines" name="lines" type="number" min="1" max="${View.LINES_MOST}" step="1" value="${lines}"></div><p class="err"></p></div>`)
    + create + `</form>` + history + archive;
}

export function face_pick_html(picture: string, on: boolean): string {
  return `<label class="face"><input type="radio" name="picture" value="${esc(picture)}"${on ? " checked" : ""}>${face_html(picture)}</label>`;
}

export function archived_html(team: View.Mate[]): string {
  const gone = team.filter((m) => m.archived !== 0);
  const one = (m: View.Mate) => `<div class="item" data-id="${esc(m.id)}">${face_html(m.picture)}<p>${esc(m.name)}<small>${esc(m.about)}</small></p><button class="chip restore">Restore</button><button class="chip red delete">Delete</button></div>`;
  return gone.length === 0 ? "" : section_html("Archived agents", gone.map(one).join(""));
}

export function account_html(notify: Notify | null = null): string {
  const item    = (what: string, note: string, act: string) => `<div class="item"><p>${what}${note === "" ? "" : `<small>${note}</small>`}</p>${act}</div>`;
  const acts    = [
    item("This browser", "Signed in to this server.", `<button class="chip out">Sign out</button>`),
    ...(notify === null ? [] : [notify_html(notify)]),
  ];
  const mcp     = section_html("MCP servers", `<div class="mcp"></div>`);
  return `<section class="browser"><h2>This browser</h2>${acts.join("")}</section>` + `<div class="archived"></div>` + mcp + `<div class="owned"></div>`;
}

export function notify_html(notify: Notify): string {
  const note = {
    off     : "Replies on this device, when Ki isn't open.",
    on      : "Replies on this device, when Ki isn't open.",
    blocked : "Blocked in this browser's settings for this site.",
    home    : "On iPhone and iPad: Share, then Add to Home Screen, and open it from there.",
  }[notify];
  if (notify === "home") {
    return `<div class="item notify-row"><p>Notifications<small>${note}</small></p></div>`;
  }
  const button = `<button id="set-notify" type="button" class="switch notify" role="switch" aria-checked="${notify === "on"}"${notify === "blocked" ? " disabled" : ""}></button>`;
  return `<div class="item notify-row"><label for="set-notify">Notifications<small>${note}</small></label>${button}</div>`;
}

const SETTING: Record<string, [string, string]> = {
  pick      : ["Default model", "For chats that haven't picked one."],
  compactor : ["Compactor model", "Writes the memory's summaries."],
  thinking  : ["Show thinking", ""],
};

// Models: a block per company (#229), its routes each on or off with its
// sign-in or key, its models in the order the chat picker shows them
export const COMPANIES: Array<{ company: Company; title: string; routes: Array<[Vendor, string]> }> = [
  { company: "anthropic", title: "Anthropic", routes: [["claude-sub", "Claude plan"], ["claude-api", "API"]] },
  { company: "openai", title: "OpenAI", routes: [["openai-sub", "ChatGPT plan"], ["openai-api", "API"]] },
  { company: "google", title: "Google", routes: [["google-sub", "Google AI plan"]] },
  { company: "openrouter", title: "OpenRouter", routes: [["openrouter-api", "API"]] },
];

const SIGN_IN: Partial<Record<Vendor, string>> = { "claude-sub": "ki serve claude login", "openai-sub": "ki serve chatgpt login", "google-sub": "ki serve google login" };

const KEY: Record<string, [string, string]> = {
  anthropic  : ["Anthropic key", "For claude-api."],
  openai     : ["OpenAI key", "For openai-api and dictation."],
  openrouter : ["OpenRouter key", "For openrouter-api."],
};

export const VENDOR_KEY: Record<string, string> = { "claude-api": "anthropic", "openai-api": "openai", "openrouter-api": "openrouter" };

export const PICKS = ["pick", "compactor"];

const GROUPS: Array<[string, string[]]> = [
  ["Chat", ["thinking"]],
  ["Models", ["pick", "compactor"]],
];

// the server's settings, each saved as it's changed (#125)
export function settings_html(page: Page): string {
  const rows = new Map(page.settings.filter((r) => r.web && r.from !== "env").map((r) => [r.key, r]));
  // the blocks show what the server's environment sets too, unchangeable
  const all = new Map(page.settings.filter((r) => r.web).map((r) => [r.key, r]));
  const group = ([title, keys]: [string, string[]]) => {
    const shown = keys.flatMap((k) => rows.get(k) ?? []);
    const blocks = title === "Models" && all.has("vendors") && all.has("models") ? `<div class="blocks">${COMPANIES.map((b) => company_html(b, page, all)).join("")}</div><p class="warn" role="status"></p>` : "";
    return shown.length === 0 && blocks === "" ? "" : section_html(title, blocks + shown.map(setting_html).join(""));
  };
  const placed = Object.values(VENDOR_KEY);
  const shown = page.keys.filter((k) => k.from !== "env" && !placed.includes(k.name));
  const keys = shown.length === 0 ? "" : section_html("Keys", shown.map(key_html).join(""));
  const error = page.error === null ? "" : `<p class="why bad">${esc(page.error)}</p>`;
  const none = page.none === null ? "" : `<p class="why bad">${esc(page.none).replace(/`([^`]+)`/g, "<code>$1</code>")}.</p>`;
  const profiles = page.profiles === null ? "" : section_html("Profiles", `<p class="sub">Falls back to the next model when one is out.</p><div class="set profiles" data-key="profiles"><div class="field"></div><p class="err"></p></div>`);
  return error + none + `<form class="settings" autocomplete="off">` + GROUPS.map(group).join("") + profiles + keys + `</form><p class="sub">Ki version ${esc(page.ki)}</p>`;
}

// a company's block: each route's box, a plan's sign-in, an API's key;
// OpenRouter's Zero Data Retention; its list of models (main.ts fills it).
// What the server's environment sets shows, and can't be changed here
function company_html(b: (typeof COMPANIES)[number], page: Page, all: Map<string, Row>): string {
  const vendors = all.get("vendors");
  const zdr = all.get("zdr") ?? null;
  const on = list(vendors?.value ?? "");
  const locked = (r: Row | null | undefined) => (r?.from === "env" ? " disabled" : "");
  const route = ([v, name]: [Vendor, string]) => {
    const box = `<label class="opt" title="${v}"><span>${esc(name)}</span><input type="checkbox" role="switch" class="switch" name="vendors" value="${v}"${on.includes(v) ? " checked" : ""}${locked(vendors)}></label>`;
    const key = page.keys.find((k) => k.name === VENDOR_KEY[v]);
    const login = SIGN_IN[v];
    const how = key !== undefined ? (key.from === "env" ? `<p class="from">Set by ${esc(key.env)} on the server</p>` : key_html(key)) : login === undefined ? "" : `<p class="from">${page.usable.includes(v) ? "Signed in" : "Sign in: <code>" + esc(login) + "</code> on the server"}</p>`;
    return `<div class="route">${box}${how}</div>`;
  };
  const zdr_box = b.company !== "openrouter" || zdr === null ? "" : `<div class="set zdr" data-key="zdr"><label class="opt"><span>Zero Data Retention</span><input type="checkbox" role="switch" class="switch" name="zdr" value="on"${zdr.value === "off" ? "" : " checked"}${locked(zdr)}></label><p class="from">${zdr.from === "env" ? "Set by " + esc(zdr.env) + " on the server. " : ""}Only providers that keep nothing of a request; models with none are greyed out.</p><p class="err"></p></div>`;
  const set_by = (r: Row | undefined) => (r?.from === "env" ? `<p class="from">${esc(r.key === "vendors" ? "Routes" : "Models")} set by ${esc(r.env)} on the server</p>` : "");
  return `<div class="set block" data-key="vendors models" data-company="${b.company}"><p class="label">${esc(b.title)}</p>${set_by(vendors)}${b.routes.map(route).join("")}${zdr_box}<div class="mwrap" data-l="m:${b.company}"></div>${set_by(all.get("models"))}<p class="err"></p></div>`;
}

export function mlist_html(key: string, items: Array<{ value: string; text: string; small?: string; off?: boolean }>, locked = false): string {
  const grip = (m: (typeof items)[number], j: number) => (locked ? "" : `<button type="button" class="grip" data-l="${esc(key)}" data-j="${j}" aria-label="Move ${esc(m.text)}">⠿</button>`);
  const out = (m: (typeof items)[number], j: number) => (locked ? "" : `<button type="button" class="out" data-l="${esc(key)}" data-j="${j}" aria-label="Remove ${esc(m.text)}">×</button>`);
  const one = (m: (typeof items)[number], j: number) => `<li data-j="${j}"${m.off === true ? ` class="off" title="Not offered: it has no Zero Data Retention endpoint"` : ""}>${grip(m, j)}<span>${esc(m.text)}${m.small === undefined ? "" : ` <small>${esc(m.small)}</small>`}</span>${out(m, j)}</li>`;
  return `<ol class="mlist">${items.map(one).join("")}</ol>` + (locked ? "" : `<button type="button" class="chip madd" data-l="${esc(key)}">Add model</button>`);
}

export function offered(catalog: Catalog, vendors: string[], models: string[]): string[] {
  return Pick.models(catalog, VENDORS.filter((v) => vendors.includes(v)), models).map(([v, m]) => v + ":" + m.label);
}

export function profiles_html(profiles: Array<[string, string[]]>): string {
  const model = (m: string) => {
    const [vendor = "", label = m, ...rest] = m.split(":");
    return { value: m, text: label, small: [...rest, vendor].join(" · ") };
  };
  const one = ([name, list]: [string, string[]], i: number) =>
    `<div class="prof" data-i="${i}"><div class="name"><input class="pname" enterkeyhint="done" data-i="${i}" value="${esc(name)}" aria-label="Name" placeholder="Enter the profile name here" maxlength="60" spellcheck="false" autocapitalize="off"><button type="button" class="chip red pdel" data-i="${i}">Delete</button></div>${mlist_html("p:" + i, list.map(model))}</div>`;
  return profiles.map(one).join("") + `<button type="button" class="chip pnew">Add profile</button>`;
}

function setting_html(r: Row): string {
  const [name, about] = SETTING[r.key] ?? [r.key, ""];
  if (r.key === "thinking") {
    const box = `<input id="set-${r.key}" class="switch" type="checkbox" role="switch" name="${r.key}" value="on"${r.value === "on" ? " checked" : ""}>`;
    return `<div class="set" data-key="${esc(r.key)}"><div class="row"><label for="set-${r.key}">${esc(name)}${about === "" ? "" : `<small>${esc(about)}</small>`}</label>${box}</div>${from_html(r)}<p class="err"></p></div>`;
  }
  const id = "set-" + r.key + (PICKS.includes(r.key) ? "-vendor" : "");
  const label = `<label for="${id}">${esc(name)}${about === "" ? "" : `<small>${esc(about)}</small>`}</label>`;
  return `<div class="set" data-key="${esc(r.key)}">${label}<div class="field">${control_html(r)}</div>${from_html(r)}<p class="err"></p></div>`;
}

function control_html(r: Row): string {
  switch (r.key) {
    case "pick":
    case "compactor": {
      return `<input type="hidden" name="${r.key}" value="${esc(r.value)}"><div class="four"></div>`;
    }
  }
  return `<input id="set-${r.key}" name="${r.key}" value="${esc(r.value)}" placeholder="${esc(r.def)}" spellcheck="false" autocapitalize="off">`;
}

export function list(text: string): string[] {
  return text.split(",").map((x) => x.trim()).filter((x) => x !== "");
}

export function from_html(r: Row): string {
  return `<p class="from">${r.from === "file" ? '<button type="button" class="reset">Reset</button>' : ""}</p>`;
}

function key_html(k: Key): string {
  const [name, about] = KEY[k.name] ?? [k.name, ""];
  const id = "set-key-" + k.name;
  const field = `<input id="${id}" type="password" name="key.${k.name}" autocomplete="new-password" placeholder="Paste a new key to set it" spellcheck="false" autocapitalize="off">`;
  return `<div class="set key" data-key="key.${esc(k.name)}"><label for="${id}">${esc(name)}<small>${esc(about)}</small></label><div class="field">${field}</div>${key_from(k)}<p class="err"></p></div>`;
}

export function key_from(k: Key): string {
  const tail = k.tail === "" ? "" : `, ending in <code>${esc(k.tail)}</code>`;
  const from = k.from === "file" ? `Set${tail}` : "Not set";
  const reset = k.from === "file" ? ` <button type="button" class="reset">Remove</button>` : "";
  return `<p class="from">${from}${reset}</p>`;
}

export function picks_html(key: string, catalog: Catalog, vendors: string[], models: string[], value: string, none: string | null, profiles: string[] = []): string {
  const [vendor = "", model = "", effort = "", speed = ""] = value === "" ? [] : value.split(":");
  const known = (VENDORS as string[]).includes(vendor);
  const offered = (VENDORS as string[]).filter((v) => vendors.includes(v));
  const labels = known ? Pick.models(catalog, [vendor as Vendor], models).map(([, m]) => m.label) : [];
  const speeds = known ? Pick.model(catalog, vendor as Vendor, model)?.speeds ?? [] : [];
  const efforts = known ? Pick.model(catalog, vendor as Vendor, model)?.efforts ?? [] : [];
  const select = (part: string, name: string, all: string[], on: string, first: string | null) => {
    const opts: Array<[string, string]> = [...(first === null ? [] : [["", first] as [string, string]]), ...(all.includes(on) || (on === "" && first !== null) ? [] : [[on, on + " (not offered)"] as [string, string]]), ...all.map((x): [string, string] => [x, x])];
    const items = opts.map(([v, text]) => `<option value="${esc(v)}"${v === on ? " selected" : ""}>${esc(text)}</option>`).join("");
    return `<select id="set-${key}-${part}" name="${key}.${part}" aria-label="${name}">${items}</select>`;
  };
  const head = select("vendor", "Vendor", [...offered, ...profiles], vendor, none);
  return vendor === "" || profiles.includes(vendor) ? head : head + select("model", "Model", labels, model, null) + (efforts.length === 0 ? "" : select("effort", "Effort", efforts, effort, null)) + select("speed", "Speed", speeds, speed, null);
}

export function pick_mend(parts: string[], catalog: Catalog, models: string[], profiles: string[] = []): string {
  const [vendor = "", model = "", effort = "", speed = ""] = parts;
  if (profiles.includes(vendor)) {
    return vendor;
  }
  if (!(VENDORS as string[]).includes(vendor)) {
    return vendor === "" ? "" : parts.join(":");
  }
  const m = Pick.model(catalog, vendor as Vendor, model) ?? Pick.models(catalog, [vendor as Vendor], models)[0]?.[1];
  if (m === undefined) {
    return parts.join(":");
  }
  return [vendor, m.label, Pick.offers(m, effort) ? effort : m.effort, m.speeds.includes(speed) ? speed : m.speeds[0]].join(":");
}

function section_html(title: string, body: string): string {
  return `<section><h2>${esc(title)}</h2>${body}</section>`;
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

function chip_html(url: string, name: string): string {
  const shown = name.trim() || (url.split("/").pop() ?? "");
  return `<a class="file" href="${esc(url)}" download="${esc(shown)}" title="Download ${esc(shown)}"><span class="ic">📎</span><span class="fname">${esc(shown)}</span><small data-of="${esc(url)}"></small></a>`;
}

const TIGHT_END = /\S$/;
const TIGHT_START = /^\S/;

// linked: whether names may become links, not in a link already; glued:
// whether a letter is shown right before and after the spans, so a name
// in "x**Coder**" or "**Coder**s" is no whole word
function spans_html(spans: Md.Span[], linked = true, glued: [boolean, boolean] = [false, false], cmds: Set<string> | null = null, tight: [boolean, boolean] = [false, false]): string {
  const texts = spans.map((s) => (s.$ === "Brk" ? "\n" : Md.spans_text([s])));
  const before = [glued[0]];
  const tbefore = [tight[0]];
  texts.forEach((t, i) => {
    before.push(t === "" ? before[i] : WORD_END.test(t));
    tbefore.push(t === "" ? tbefore[i] : TIGHT_END.test(t));
  });
  const after = [glued[1]];
  const tafter = [tight[1]];
  [...texts].reverse().forEach((t, i) => {
    after.push(t === "" ? after[i] : WORD_START.test(t));
    tafter.push(t === "" ? tafter[i] : TIGHT_START.test(t));
  });
  return spans.map((s, i) => span_html(s, linked, [before[i], after[spans.length - 1 - i]], cmds, [tbefore[i], tafter[spans.length - 1 - i]])).join("");
}

function text_html(x: string, linked: boolean, glued: [boolean, boolean], cmds: Set<string> | null = null, tight: [boolean, boolean] = [false, false]): string {
  if (cmds !== null && cmds.size > 0) {
    const out: string[] = [];
    let at = 0;
    for (const t of View.slash_tokens(x)) {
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

function span_html(s: Md.Span, linked: boolean, glued: [boolean, boolean], cmds: Set<string> | null = null, tight: [boolean, boolean] = [false, false]): string {
  switch (s.$) {
    case "Text": {
      return text_html(s.x, linked, glued, cmds, tight);
    }
    case "Code": {
      return `<code>${esc(s.x)}</code>`;
    }
    case "Bold": {
      return `<strong>${spans_html(s.x, linked, glued, cmds, tight)}</strong>`;
    }
    case "Ital": {
      return `<em>${spans_html(s.x, linked, glued, cmds, tight)}</em>`;
    }
    case "Strk": {
      return `<del>${spans_html(s.x, linked, glued, cmds, tight)}</del>`;
    }
    case "Link": {
      if (View.store_file(s.k)) {
        return chip_html(s.k, Md.spans_text(s.x));
      }
      return `<a href="${esc(s.k)}"${s.t === "" ? "" : ` title="${esc(s.t)}"`} target="_blank" rel="noopener">${spans_html(s.x, false)}</a>`;
    }
    case "Pict": {
      const [k, title, kind] = [esc(s.k), s.t === "" ? "" : ` title="${esc(s.t)}"`, View.media_kind(s.k)];
      return kind === "image" ? `<a class="media" href="${k}" target="_blank"><img src="${k}" alt="${esc(s.x)}"${title} loading="lazy"></a>`
        : kind === "video" ? `<video class="media" src="${k}"${title} controls preload="metadata"></video>`
        : kind === "audio" ? `<audio class="media" src="${k}"${title} controls preload="metadata"></audio>`
        : kind === "html" ? `<iframe class="media page" src="${k}" title="${esc(s.t || s.x)}" sandbox="allow-same-origin allow-popups" loading="lazy"></iframe>`
        : View.store_file(s.k) ? chip_html(s.k, s.x)
        : `<a href="${k}"${title} target="_blank" rel="noopener">${esc(s.x || s.k)}</a>`;
    }
    case "Brk": {
      return "<br>";
    }
  }
}
