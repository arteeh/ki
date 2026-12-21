import type { Database } from "bun:sqlite";
import { Owner } from "./Owner.ts";
import { get as field } from "./Json.ts";

export type Agent = { id: string; name: string; about: string; picture: string; prompt: string; archived: number; made: number; unread: number };

type Fields = { name: string; about: string; picture: string; prompt: string };

const SCHEMA = "create table if not exists agents (id text primary key, name text not null, about text not null, picture text not null, prompt text not null default '', archived integer not null default 0, made integer not null, unread integer not null default 0)";

const USER_VERSION = 1;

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

export namespace Team {

  // a new install's one agent, made now (null: there are agents already)
  export function open(): string | null {
    const db = Owner.open();
    db.run(SCHEMA);
    const ver = (db.query("pragma user_version").get() as { user_version: number } | null)?.user_version ?? 0;
    if (db.query("select 1 from agents").get() === null) {
      const id = Team.new_id();
      db.transaction(() => {
        db.query("insert into agents (id, name, about, picture, prompt, made) values (?, ?, ?, ?, '', 0)").run(id, "Ki", FIRST_ABOUT, LOGO);
        if (ver < USER_VERSION) {
          db.run("pragma user_version = " + USER_VERSION);
        }
      })();
      return id;
    }
    if (ver < USER_VERSION) {
      Team.migrate_prompts(db);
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
      db.run("pragma user_version = " + USER_VERSION);
    })();
  }

  export function all(): Agent[] {
    return Owner.open().query("select * from agents order by made, id").all() as Agent[];
  }

  export function active(): Agent[] {
    return Team.all().filter((a) => a.archived === 0);
  }

  // the oldest active agent, whose chat takes what belongs to no agent
  export function first(): Agent {
    return Team.active()[0] ?? Team.all()[0];
  }

  export function get(id: string): Agent | null {
    return (Owner.open().query("select * from agents where id = ?").get(id) as Agent | null) ?? null;
  }

  export function by_name(name: string): Agent | null {
    return Team.all().find((a) => a.name.toLowerCase() === name.trim().toLowerCase()) ?? null;
  }

  // the fields a form sent, checked: a text saying what's wrong, or the fields to keep
  export function fields(x: unknown, id: string | null): Fields | string {
    const was = id === null ? null : Team.get(id);
    const given = (k: string) => field(x, k) !== undefined;
    const text = (k: string) => (typeof field(x, k) === "string" ? String(field(x, k)) : "");
    const name = !given("name") && was !== null ? was.name : text("name").trim();
    const about = !given("about") && was !== null ? was.about : text("about").trim();
    const picture = !given("picture") && was !== null ? was.picture : text("picture").trim() || Team.head_random();
    const prompt = !given("prompt") && was !== null ? was.prompt : text("prompt").trim();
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
    return { name, about, picture, prompt };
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

  export function add(f: Fields): Agent {
    const id = Team.new_id();
    Owner.open().query("insert into agents (id, name, about, picture, prompt, made) values (?, ?, ?, ?, ?, ?)").run(id, f.name, f.about, f.picture, f.prompt, Date.now());
    return Team.get(id) as Agent;
  }

  export function set(id: string, f: Fields): Agent | null {
    Owner.open().query("update agents set name = ?, about = ?, picture = ?, prompt = ? where id = ?").run(f.name, f.about, f.picture, f.prompt, id);
    return Team.get(id);
  }

  export function archive(id: string, on: boolean): void {
    Owner.open().query("update agents set archived = ? where id = ?").run(on ? Date.now() : 0, id);
  }

  export function drop(id: string): void {
    Owner.open().query("delete from agents where id = ?").run(id);
  }

  export function unread(id: string, n: number | null): void {
    const sql = n === null ? "update agents set unread = unread + 1 where id = ?" : "update agents set unread = ? where id = ?";
    Owner.open().query(sql).run(...(n === null ? [id] : [n, id]));
  }

}
