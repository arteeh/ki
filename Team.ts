import type { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as config from "./Config.ts";
import { Owner } from "./Owner.ts";
import { get as field, rec } from "./Json.ts";

export type Agent = {
  id       : string;
  name     : string;
  about    : string;
  picture  : string;
  prompt   : string;
  archived : number;
  made     : number;
  unread   : number;
  parent   : string | null;
  ord      : number;
  temp      : number;
  mcp       : number;
  tts_voice : string;
  tts_speed : number | null;
};

type Fields = { name: string; about: string; picture: string; prompt: string; tts_voice: string; tts_speed: number | null };

const SCHEMA = "create table if not exists agents (id text primary key, name text not null, about text not null, picture text not null, prompt text not null default '', archived integer not null default 0, made integer not null, unread integer not null default 0, parent text, ord integer not null default 0, temp integer not null default 0, mcp integer not null default 1, tts_voice text not null default '', tts_speed real)";

const USER_VERSION = 3;

const NAME  = 24;
const ABOUT = 120;
const HEADS = 24;

const LOGO = "logo";
const FIRST_ABOUT = "The user's assistant and first point of contact.";

function esc_re(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function strip_identity(name: string, prompt: string): string {
  let pat = "";
  for (const ch of name.normalize("NFC")) {
    const low = ch.toLowerCase();
    pat += low.length === ch.length ? esc_re(ch) : "(?:" + esc_re(ch) + "|" + esc_re(low) + ")";
  }
  const m = new RegExp("^you are " + pat + "\\.(?:\\s+|$)", "iu").exec(prompt);
  return m === null ? prompt : prompt.slice(m[0].length);
}

function add_v2_columns(db: Database): void {
  const cols = new Set((db.query("pragma table_info(agents)").all() as Array<{ name: string }>).map((c) => c.name));
  if (!cols.has("parent")) {
    db.run("alter table agents add column parent text");
  }
  if (!cols.has("ord")) {
    db.run("alter table agents add column ord integer not null default 0");
  }
  if (!cols.has("temp")) {
    db.run("alter table agents add column temp integer not null default 0");
  }
  if (!cols.has("mcp")) {
    db.run("alter table agents add column mcp integer not null default 1");
  }
}

function add_v3_columns(db: Database): void {
  const cols = new Set((db.query("pragma table_info(agents)").all() as Array<{ name: string }>).map((c) => c.name));
  if (!cols.has("tts_voice")) {
    db.run("alter table agents add column tts_voice text not null default ''");
  }
  if (!cols.has("tts_speed")) {
    db.run("alter table agents add column tts_speed real");
  }
}

function legacy_leader(id: string): boolean {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(config.DIR + "/agents/" + id + "/view.json", "utf8"));
    return rec(raw) && raw.leader === true;
  } catch {
    return false;
  }
}

function reindex_siblings(db: Database, parent: string | null, ids: string[]): void {
  const set_row = db.query("update agents set parent = ?, ord = ? where id = ?");
  for (const [k, cid] of ids.entries()) {
    set_row.run(parent, k, cid);
  }
}

export namespace Team {

  // a new install's one agent, made now (null: there are agents already)
  export function open(): string | null {
    const db = Owner.open();
    db.run(SCHEMA);
    const ver = (db.query("pragma user_version").get() as { user_version: number } | null)?.user_version ?? 0;
    if (db.query("select 1 from agents").get() === null) {
      const id = Team.new_id();
      db.transaction(() => {
        if (ver < USER_VERSION) {
          add_v2_columns(db);
          add_v3_columns(db);
        }
        db.query("insert into agents (id, name, about, picture, prompt, made, parent, ord, temp, mcp, tts_voice, tts_speed) values (?, ?, ?, ?, '', 0, null, 0, 0, 1, '', null)").run(id, "Ki", FIRST_ABOUT, LOGO);
        if (ver < USER_VERSION) {
          db.run("pragma user_version = " + USER_VERSION);
        }
      })();
      return id;
    }
    if (ver < 1) {
      Team.migrate_prompts(db);
    }
    if (ver < 2) {
      Team.migrate_hierarchy(db);
    }
    if (ver < 3) {
      Team.migrate_tts(db);
    }
    return null;
  }

  export function migrate_prompts(db: Database): void {
    db.transaction(() => {
      const rows = db.query("select id, name, prompt from agents").all() as Array<{ id: string; name: string; prompt: string | null }>;
      const update = db.query("update agents set prompt = ? where id = ?");
      for (const row of rows) {
        const next = row.prompt === null ? "" : strip_identity(row.name, row.prompt);
        if (row.prompt === null || next !== row.prompt) {
          update.run(next, row.id);
        }
      }
      db.run("pragma user_version = 1");
    })();
  }

  export function migrate_hierarchy(db: Database): void {
    db.transaction(() => {
      add_v2_columns(db);
      const rows = db.query("select id, archived, made from agents order by made, id").all() as Array<{ id: string; archived: number; made: number }>;
      const active = rows.filter((r) => r.archived === 0);
      const archived = rows.filter((r) => r.archived !== 0);
      const leaders = active.filter((r) => legacy_leader(r.id));
      const set_pos = db.query("update agents set parent = ?, ord = ? where id = ?");
      if (leaders.length === 1) {
        const sole = leaders[0];
        set_pos.run(null, 0, sole.id);
        const others = active.filter((r) => r.id !== sole.id);
        for (const [k, row] of others.entries()) {
          set_pos.run(sole.id, k, row.id);
        }
      } else {
        for (const [k, row] of active.entries()) {
          set_pos.run(null, k, row.id);
        }
      }
      for (const row of archived) {
        set_pos.run(null, 0, row.id);
      }
      db.run("pragma user_version = 2");
    })();
  }

  export function migrate_tts(db: Database): void {
    db.transaction(() => {
      add_v3_columns(db);
      db.run("pragma user_version = " + USER_VERSION);
    })();
  }

  export function all(): Agent[] {
    return Owner.open().query("select * from agents order by ord, id").all() as Agent[];
  }

  export function active(): Agent[] {
    return Team.all().filter((a) => a.archived === 0);
  }

  export function children(parent: string | null): Agent[] {
    return Team.active().filter((a) => a.parent === parent);
  }

  // the first permanent root active agent in manual order
  export function first(): Agent {
    const roots = Team.children(null);
    const active = Team.active();
    return roots.find((a) => a.temp === 0) ?? active.find((a) => a.temp === 0) ?? roots[0] ?? active[0] ?? Team.all()[0];
  }

  export function get(id: string): Agent | null {
    return (Owner.open().query("select * from agents where id = ?").get(id) as Agent | null) ?? null;
  }

  // archived temp agents do not reserve display names
  export function by_name(name: string): Agent | null {
    const low = name.trim().toLowerCase();
    if (low === "") {
      return null;
    }
    const all = Team.all();
    return all.find((a) => a.archived === 0 && a.name.toLowerCase() === low)
      ?? all.find((a) => a.archived !== 0 && a.temp === 0 && a.name.toLowerCase() === low)
      ?? null;
  }

  // active case-insensitive name first, then exact agent ID
  export function resolve(query: string, include_archived = false): Agent | null {
    const q = query.trim();
    if (q === "") {
      return null;
    }
    const low = q.toLowerCase();
    const hit = Team.active().find((a) => a.name.toLowerCase() === low);
    if (hit !== undefined) {
      return hit;
    }
    const by_id = Team.get(q);
    if (by_id === null) {
      return null;
    }
    return include_archived || by_id.archived === 0 ? by_id : null;
  }

  export function is_descendant(id: string, ancestor: string): boolean {
    if (id === ancestor) {
      return false;
    }
    const by_id = new Map(Team.all().map((a) => [a.id, a]));
    const seen = new Set<string>();
    let cur = by_id.get(id)?.parent ?? null;
    while (cur !== null && !seen.has(cur)) {
      if (cur === ancestor) {
        return true;
      }
      seen.add(cur);
      cur = by_id.get(cur)?.parent ?? null;
    }
    return false;
  }

  export function descendants(ancestor: string): Agent[] {
    const by_parent = new Map<string | null, Agent[]>();
    for (const a of Team.active()) {
      const list = by_parent.get(a.parent) ?? [];
      list.push(a);
      by_parent.set(a.parent, list);
    }
    const out: Agent[] = [];
    const stack = [...(by_parent.get(ancestor) ?? [])];
    const seen = new Set<string>([ancestor]);
    while (stack.length > 0) {
      const cur = stack.shift() as Agent;
      if (seen.has(cur.id)) {
        continue;
      }
      seen.add(cur.id);
      out.push(cur);
      stack.push(...(by_parent.get(cur.id) ?? []));
    }
    return out;
  }

  // archived temp descendants whose parent chain starts at id (for parent-delete pruning)
  export function archived_temps_under(parent_id: string): Agent[] {
    const all = Team.all();
    const out: Agent[] = [];
    const queue = [parent_id];
    const seen = new Set<string>([parent_id]);
    while (queue.length > 0) {
      const cur = queue.shift() as string;
      for (const a of all) {
        if (a.parent === cur && a.temp !== 0 && a.archived !== 0 && !seen.has(a.id)) {
          seen.add(a.id);
          out.push(a);
          queue.push(a.id);
        }
      }
    }
    return out;
  }

  // the fields a form sent, checked: a text saying what's wrong, or the fields to keep
  export function fields(x: unknown, id: string | null): Fields | string {
    const was = id === null ? null : Team.get(id);
    const given = (k: string) => field(x, k) !== undefined;
    const text = (k: string) => (typeof field(x, k) === "string" ? String(field(x, k)) : "");
    const name = !given("name") && was !== null ? was.name : text("name").trim();
    const about = !given("about") && was !== null ? was.about : text("about").trim();
    const picture = !given("picture") && was !== null ? was.picture : text("picture").trim() || Team.head_random();
    const prompt = given("instructions") ? text("instructions").trim() : !given("prompt") && was !== null ? was.prompt : text("prompt").trim();
    const taken = Team.by_name(name);
    if (name === "" || name.length > NAME) {
      return "A name is 1 to " + NAME + " characters.";
    }
    if (name.includes("@")) {
      return "A name has no @.";
    }
    if (taken !== null && taken.id !== id) {
      return taken.name + " is taken" + (taken.archived === 0 ? "." : ", by an archived agent.");
    }
    if (about === "" || about.length > ABOUT || /[\r\n]/.test(about)) {
      return "A description is one line of 1 to " + ABOUT + " characters.";
    }
    if (!Team.picture_ok(picture)) {
      return "No picture " + picture + ".";
    }
    let tts_voice = was !== null ? was.tts_voice : "";
    if (given("tts_voice")) {
      const raw_v = field(x, "tts_voice");
      if (raw_v === null) {
        tts_voice = "";
      } else if (typeof raw_v === "string") {
        if (/[\x00-\x1f\x7f]/.test(raw_v)) {
          return "TTS voice must be at most 200 printable characters.";
        }
        const trimmed = raw_v.trim();
        if (trimmed.length > 200) {
          return "TTS voice must be at most 200 printable characters.";
        }
        tts_voice = trimmed;
      } else {
        return "Invalid TTS voice.";
      }
    }
    let tts_speed: number | null = was !== null ? was.tts_speed : null;
    if (given("tts_speed")) {
      const parsed = config.tts_speed_parse(field(x, "tts_speed"));
      if (parsed === "invalid") {
        return "TTS speed must be between 0.5 and 2 in 0.25 steps.";
      }
      tts_speed = parsed;
    }
    return { name, about, picture, prompt, tts_voice, tts_speed };
  }

  // an agent name (or id) that can legally travel as the local part of agent@peer
  export function peer_name_ok(s: string): boolean {
    return s !== "" && s.length <= 64 && !/[@/\s\]\x00-\x1f\x7f]/.test(s);
  }

  export function picture_ok(picture: string): boolean {
    const head = /^head-(\d\d)$/.exec(picture);
    return (head !== null && Number(head[1]) >= 1 && Number(head[1]) <= HEADS) || /^\/media\/(?:[a-z0-9]{1,16}\/)?[0-9a-f]{16}\.(png|jpeg|webp)$/.test(picture) || picture === LOGO;
  }

  export function head_random(): string {
    return "head-" + String(1 + Math.floor(Math.random() * HEADS)).padStart(2, "0");
  }

  export function new_id(): string {
    let id: string;
    do {
      id = "a" + Math.random().toString(36).slice(2, 9);
    } while (Team.get(id) !== null);
    return id;
  }

  export function add(f: Fields, opts: { parent?: string | null; temp?: boolean; mcp?: boolean; prepend?: boolean } = {}): Agent {
    const id = Team.new_id();
    const parent = opts.parent ?? null;
    const temp = opts.temp === true ? 1 : 0;
    const mcp = (opts.mcp ?? !opts.temp) ? 1 : 0;
    const prepend = opts.prepend === true;
    const db = Owner.open();
    db.transaction(() => {
      const sibs = Team.children(parent).map((a) => a.id);
      const ord = prepend ? 0 : sibs.length;
      db.query("insert into agents (id, name, about, picture, prompt, made, parent, ord, temp, mcp, tts_voice, tts_speed) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(id, f.name, f.about, f.picture, f.prompt, Date.now(), parent, ord, temp, mcp, f.tts_voice, f.tts_speed);
      const next = prepend ? [id, ...sibs] : [...sibs, id];
      reindex_siblings(db, parent, next);
    })();
    return Team.get(id) as Agent;
  }

  export function set(id: string, f: Fields): Agent | null {
    Owner.open().query("update agents set name = ?, about = ?, picture = ?, prompt = ?, tts_voice = ?, tts_speed = ? where id = ?").run(f.name, f.about, f.picture, f.prompt, f.tts_voice, f.tts_speed, id);
    return Team.get(id);
  }

  export function set_mcp(id: string, on: boolean): void {
    Owner.open().query("update agents set mcp = ? where id = ?").run(on ? 1 : 0, id);
  }

  export function move(id: string, parent: string | null, index?: number): string | null {
    const agent = Team.get(id);
    if (agent === null || agent.archived !== 0) {
      return "No active agent " + id + ".";
    }
    if (parent !== null) {
      if (parent === id) {
        return "An agent cannot be its own manager.";
      }
      const manager = Team.get(parent);
      if (manager === null || manager.archived !== 0) {
        return "No active manager " + parent + ".";
      }
      if (Team.is_descendant(parent, id)) {
        return "Cannot move an agent under its own descendant.";
      }
    }
    const db = Owner.open();
    db.transaction(() => {
      const old_parent = agent.parent;
      const target_sibs = Team.children(parent).map((a) => a.id).filter((cid) => cid !== id);
      const at = index === undefined || !Number.isFinite(index) ? target_sibs.length : Math.max(0, Math.min(target_sibs.length, Math.trunc(index)));
      target_sibs.splice(at, 0, id);
      reindex_siblings(db, parent, target_sibs);
      if (old_parent !== parent) {
        const left_sibs = Team.children(old_parent).map((a) => a.id).filter((cid) => cid !== id);
        reindex_siblings(db, old_parent, left_sibs);
      }
    })();
    return null;
  }

  export function archive(id: string, on: boolean): string | null {
    const agent = Team.get(id);
    if (agent === null) {
      return "No agent " + id + ".";
    }
    const db = Owner.open();
    if (on) {
      if (agent.archived !== 0) {
        return null;
      }
      if (agent.temp === 0 && Team.active().filter((a) => a.temp === 0).length <= 1) {
        return "You can't archive the last active agent.";
      }
      db.transaction(() => {
        const kids = Team.children(id).map((a) => a.id);
        const sibs = Team.children(agent.parent).map((a) => a.id);
        const idx = sibs.indexOf(id);
        const promoted = idx >= 0 ? [...sibs.slice(0, idx), ...kids, ...sibs.slice(idx + 1)] : [...sibs, ...kids];
        db.query("update agents set archived = ? where id = ?").run(Date.now(), id);
        reindex_siblings(db, agent.parent, promoted);
      })();
      return null;
    }
    if (agent.archived === 0) {
      return null;
    }
    if (agent.temp !== 0) {
      return "Temporary agents can't be restored.";
    }
    db.transaction(() => {
      const parent = agent.parent !== null && Team.get(agent.parent)?.archived === 0 ? agent.parent : null;
      const sibs = Team.children(parent).map((a) => a.id);
      db.query("update agents set archived = 0, parent = ?, ord = ? where id = ?").run(parent, sibs.length, id);
      reindex_siblings(db, parent, [...sibs, id]);
    })();
    return null;
  }

  export function drop(id: string): void {
    Owner.open().query("delete from agents where id = ?").run(id);
  }

  export function unread(id: string, n: number | null): void {
    const sql = n === null ? "update agents set unread = unread + 1 where id = ?" : "update agents set unread = ? where id = ?";
    Owner.open().query(sql).run(...(n === null ? [id] : [n, id]));
  }

}
