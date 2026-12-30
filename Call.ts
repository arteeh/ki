import { get, list, rec, text_of } from "./Json.ts";
import type * as Md from "./Md.ts";

export type Call = { name: string; head: string; device: string; blocks: Md.Code[] };

type Input = Record<string, unknown>;

type Shown = { head: string; blocks: Md.Code[] };

const SHORT = 60;

const CALL = /^(\S+) (\{[\s\S]*)$/;

const MCP = /^mcp__.+?__/;

const THEIRS = /^(?:([A-Za-z0-9-]+)_)?([A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*)__(.+)$/;

const READS = new Map<string, (x: Input) => Shown>([
  ["shell",      (x) => ({ head: text_of(x.command), blocks: [] })],
  ["view_media", (x) => ({ head: text_of(x.path), blocks: [] })],
  ["upload",     (x) => ({ head: list(x.paths).map((p) => text_of(p)).join(" "), blocks: [] })],
  ["download",   (x) => ({ head: text_of(x.url) + (typeof x.path === "string" && x.path !== "" ? " -> " + x.path : ""), blocks: [] })],
  ["zoom",       (x) => ({ head: [(typeof x.agent === "string" && x.agent.trim() !== "" ? x.agent.trim() : ""), x.id === undefined ? "" : msg_show(x.id, x.n), x.depth === undefined ? "" : "depth " + text_of(x.depth, "null"), x.at === undefined ? "" : "from char " + text_of(x.at, "null")].filter((s) => s !== "").join(" "), blocks: [] })],
  ["search_memory", (x) => {
    const parts: string[] = [];
    if (typeof x.agent === "string" && x.agent.trim() !== "") {
      parts.push(x.agent.trim());
    }
    parts.push("/" + text_of(x.pattern) + "/");
    if (typeof x.kind === "string" && x.kind !== "" && x.kind !== "all") {
      parts.push(x.kind);
    }
    if (x.from !== undefined || x.to !== undefined) {
      parts.push((x.from === undefined ? "" : text_of(x.from, "null")) + ".." + (x.to === undefined ? "" : text_of(x.to, "null")));
    }
    return { head: parts.join(" "), blocks: [] };
  }],
  ["message",    (x) => said_show(x.agent, x.text)],
  ["agent",      agent_shown],
  ["stop_job",   (x) => ({ head: text_of(x.job), blocks: [] })],
  ["web_search", (x) => (typeof x.type === "string" ? search_shown(x) : input_shown(x))],
  ["schedule",   schedule_shown],
  // history-only renderers for removed tools
  ["spawn",      (x) => ({ head: tasks_show(x.tasks), blocks: list(x.tasks).flatMap(task_block) })],
  ["tell",       (x) => said_show(x.name, x.message)],
  ["stop",       (x) => ({ head: text_of(x.name), blocks: text_block(x.why) })],
  ["host",       (x) => ({ head: list(x.paths).map((p) => text_of(p)).join(" "), blocks: [] })],
  ["view_image", (x) => ({ head: text_of(x.path), blocks: [] })],
  ["read",       (x) => ({ head: text_of(x.path) + lines_show(x.offset, x.limit), blocks: [] })],
  ["write",      (x) => ({ head: text_of(x.path), blocks: text_block(x.content) })],
  ["view_video", (x) => ({ head: text_of(x.path) + range_show(x.start, x.end, x.unit) + (x.step === undefined ? "" : " every " + text_of(x.step, "null")), blocks: [] })],
  ["edit",       (x) => (Array.isArray(x.edits) ? { head: edits_files(x.edits), blocks: x.edits.flatMap(edit_blocks) } : input_shown(x))],
  ["schedules",  () => ({ head: "", blocks: [] })],
  ["unschedule", (x) => ({ head: text_of(x.id), blocks: [] })],
]);

export type Report = { name: string; text: string };

export function report_read(text: string): Report | null {
  const m = /^\[([^\]\n]+)\]\s*([\s\S]*?)\s*$/.exec(text);
  return m === null ? null : { name: m[1], text: m[2] };
}

export type JobReport = { id: string; device: string; who: string; status: string; meta: string; body: string; failed: boolean };

export function job_read(text: string): JobReport | null {
  const m = /^\[Job\s+([^\]\n]+)\]\s*([\s\S]*)$/.exec(text);
  if (m === null) {
    return null;
  }
  const id = m[1].trim();
  const rest = m[2];
  const nl = rest.indexOf("\n");
  const first = (nl < 0 ? rest : rest.slice(0, nl)).trim();
  const body = nl < 0 ? "" : rest.slice(nl + 1).replace(/^\n+/, "").trimEnd();
  const owners: string[] = [];
  let rest_first = first;
  for (;;) {
    const fwd = /^([^:\n]+?)'s job,\s*(.*)$/.exec(rest_first);
    if (fwd === null) {
      break;
    }
    const owner = fwd[1].trim();
    if (owner !== "") {
      owners.push(owner);
    }
    rest_first = fwd[2].trim();
  }
  const who = owners.join(" → ");
  const std = /^([^:\n]+):\s*(.*)$/.exec(rest_first);
  const device = std !== null ? std[1].trim() : "";
  const detail = std !== null ? std[2].trim() : rest_first;
  const ok_code = /^exit 0\b/i.test(detail) || /^stopped by stop_job\b/i.test(detail);
  const no_word = /^no word on it\b/i.test(detail);
  const failed = !ok_code && (no_word || /^exit\s+-?\d+\b/i.test(detail) || /^killed by\b/i.test(detail) || /^ended with no exit code\b/i.test(detail));
  const sm = /^(exit\s+-?\d+|stopped by stop_job|killed by \S+|ended with no exit code)(?:\s*\([^)]*\))?(?:\s+in\s+(\d+)\s*s)?/i.exec(detail);
  const status = no_word
    ? "no word"
    : sm !== null
      ? sm[1].trim() + (sm[2] !== undefined ? " in " + sm[2] + "s" : "")
      : detail;
  const meta = who === "" ? detail : detail === "" ? who + "'s job" : who + "'s job · " + detail;
  return { id, device, who, status, meta, body, failed };
}

export function call_parse(text: string): Call {
  const m     = CALL.exec(text);
  const input = m === null ? null : input_parse(m[2]);
  if (m === null || input === null) {
    return { name: "", head: text, device: "", blocks: [] };
  }
  const name = m[1].replace(MCP, "");
  const theirs = THEIRS.exec(name);
  if (theirs !== null) {
    return { name: tool_name(name), device: theirs[1] ?? "", ...input_shown(input) };
  }
  const { device, ...rest } = input;
  const shown = (READS.get(name) ?? input_shown)(rest);
  return { name, device: typeof device === "string" ? device : "", ...shown };
}

export function tool_name(logged: string): string {
  const name = logged.replace(MCP, "");
  const theirs = THEIRS.exec(name);
  return theirs === null ? name : theirs[2] + ": " + theirs[3];
}

export function call_text(c: Call): string {
  const where = c.name.includes(": ") && c.device !== "" ? " · " + c.device : "";
  return [(c.name + " " + c.head).trim() + where, ...c.blocks.map((b) => b.x)].join("\n");
}

function input_shown(input: Input): Shown {
  const keys   = Object.keys(input);
  const args   : string[] = [];
  const blocks : Md.Code[] = [];
  for (const k of keys) {
    const v    = input[k];
    const json = JSON.stringify(v);
    const word = typeof v !== "string" || /^[^\s"\\]*$/.test(v);
    if (json.length <= SHORT && word) {
      args.push(json);
    } else {
      const x = typeof v === "string" ? v : JSON.stringify(v, null, 2);
      blocks.push({ $: "Code", k: keys.length > 1 ? k : "", x });
    }
  }
  return { head: args.join(" "), blocks };
}

// an OpenAI web search's action (#205): its query, and each other distinct
// one in order, the page it opened, what it found in one
function search_shown(x: Input): Shown {
  const url = typeof x.url === "string" ? x.url : "";
  if (x.type === "open_page") {
    return { head: url, blocks: [] };
  }
  if (x.type === "find_in_page") {
    return { head: text_of(x.pattern) + (url === "" ? "" : " in " + url), blocks: [] };
  }
  const queries = [...new Set([...list(x.queries), x.query].filter((q): q is string => typeof q === "string" && q.trim() !== ""))];
  const [first = "", ...more] = queries;
  return { head: first, blocks: more.length > 0 ? [{ $: "Code", k: "also", x: more.join("\n") }] : [] };
}

function text_block(x: unknown): Md.Code[] {
  return typeof x === "string" && x !== "" ? [{ $: "Code", k: "", x: x.replace(/\n$/, "") }] : [];
}

function said_show(name: unknown, message: unknown): Shown {
  const [first, ...rest] = typeof message === "string" ? message.trim().split("\n") : [""];
  return { head: text_of(name) + (first === "" ? "" : ": " + first), blocks: text_block(rest.join("\n").replace(/^\s*\n/, "")) };
}

function tasks_show(tasks: unknown): string {
  const all = list(tasks);
  const knobs = [...new Set(all.map((t) => knobs_show(get(t, "provider") ?? get(t, "vendor"), get(t, "model"), get(t, "effort"), get(t, "memory"))))].filter((k) => k !== "").map((k) => " · " + k).join("");
  return all.length + (all.length === 1 ? " subagent" : " subagents") + knobs;
}

function knobs_show(provider: unknown, model: unknown, effort: unknown, memory: unknown): string {
  const chosen = typeof model === "string" ? (typeof provider === "string" ? provider + ":" + model : model) : typeof provider === "string" ? provider : null;
  return [chosen, effort, memory === false ? "memory: false" : null].filter((k) => typeof k === "string").join(" ");
}

function task_block(t: unknown): Md.Code[] {
  return typeof t === "string" ? text_block(t) : text_block(get(t, "task")).map((b) => ({ ...b, k: knobs_show(get(t, "provider") ?? get(t, "vendor"), get(t, "model"), get(t, "effort"), get(t, "memory")) }));
}

function agent_shown(x: Input): Shown {
  const action = typeof x.action === "string" ? x.action.trim() : "";
  if (action === "create") {
    const bits = [
      "create",
      text_of(x.name),
      x.temp === true ? "(temp)" : "",
      knobs_show(x.provider ?? x.vendor, x.model, x.effort, undefined),
      x.clone_memory === true ? "clone" : "",
    ].filter((s) => s !== "");
    const blocks: Md.Code[] = [
      ...(typeof x.about === "string" && x.about !== "" ? [{ $: "Code" as const, k: "about", x: x.about }] : []),
      ...(typeof x.instructions === "string" && x.instructions !== "" ? [{ $: "Code" as const, k: "instructions", x: x.instructions }] : []),
      ...(typeof x.task === "string" && x.task !== "" ? [{ $: "Code" as const, k: "task", x: x.task }] : []),
    ];
    return { head: bits.join(" "), blocks };
  }
  if (action === "read" || action === "update" || action === "edit" || action === "stop" || action === "archive") {
    const blocks: Md.Code[] = [
      ...text_block(x.why),
      ...(typeof x.instructions === "string" && x.instructions !== "" ? [{ $: "Code" as const, k: "instructions", x: x.instructions }] : []),
    ];
    return { head: [action, text_of(x.agent)].filter((s) => s !== "").join(" "), blocks };
  }
  return input_shown(x);
}

function schedule_shown(x: Input): Shown {
  const action = typeof x.action === "string" ? x.action.trim() : null;
  if (action === "list") {
    return { head: "list", blocks: [] };
  }
  if (action === "cancel") {
    return { head: "cancel " + text_of(x.id), blocks: [] };
  }
  if (action === "add" || (x.action === undefined && (x.at !== undefined || x.cron !== undefined || x.message !== undefined || x.command !== undefined || x.to !== undefined))) {
    const when = (x.cron === undefined ? text_of(x.at) : "cron " + text_of(x.cron, "null")) + " " + text_of(x.zone);
    const target = typeof x.to === "string" && x.to !== "" ? " -> " + x.to : typeof x.command === "string" && x.command !== "" ? " $ " + x.command.replace(/\s+/g, " ") : "";
    const blocks: Md.Code[] = [
      ...(typeof x.command === "string" && x.command !== "" ? [{ $: "Code" as const, k: "command", x: x.command }] : []),
      ...text_block(x.message),
    ];
    return { head: when + target, blocks };
  }
  return input_shown(x);
}

function msg_show(id: unknown, n: unknown): string {
  const many = typeof n === "number" && n > 1 ? "+" + n : "";
  return typeof id === "number" ? "#" + id + many : text_of(id);
}

function lines_show(offset: unknown, limit: unknown): string {
  const from = typeof offset === "number" ? offset : 1;
  const to   = typeof limit === "number" ? String(from + limit - 1) : "";
  return offset === undefined && limit === undefined ? "" : ":" + from + "-" + to;
}

function range_show(start: unknown, end: unknown, unit: unknown): string {
  const s = unit === "second" ? "s" : "";
  return start === undefined && end === undefined ? "" : " " + text_of(start, "0") + s + "-" + text_of(end) + (end === undefined ? "" : s);
}

function edit_blocks(e: unknown): Md.Code[] {
  const path = text_of(get(e, "path"));
  const all = get(e, "all") === true ? " (every match)" : "";
  return [...text_block(get(e, "old")).map((b) => ({ ...b, k: path + all + ": old" })), ...text_block(get(e, "new")).map((b) => ({ ...b, k: path + ": new" }))];
}

function edits_files(edits: unknown[]): string {
  const paths = edits.map((e) => get(e, "path")).filter((p) => typeof p === "string");
  return [...new Set(paths)].join(", ");
}

function input_parse(text: string): Record<string, unknown> | null {
  const shut: string[] = [];
  let quote = false;
  let esc   = false;
  let field = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      quote = esc || c !== '"';
      esc   = !esc && c === "\\";
    } else if (c === '"') {
      quote = true;
    } else if (c === "{" || c === "[") {
      shut.push(c === "{" ? "}" : "]");
      field = shut.length === 1 ? i + 1 : field;
    } else if (c === "}" || c === "]") {
      shut.pop();
    } else if (c === "," && shut.length === 1) {
      field = i;
    }
  }
  const open = quote ? (esc ? text.slice(0, -1) : text) + '"' : text;
  const full = open.replace(/[\s,]*$/, "") + shut.reverse().join("");
  return object_parse(full) ?? object_parse(text.slice(0, field) + "}");
}

function object_parse(text: string): Record<string, unknown> | null {
  try {
    const x: unknown = JSON.parse(text);
    return rec(x) ? x : null;
  } catch {
    return null;
  }
}
