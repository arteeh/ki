import * as crypto from "node:crypto";
import { Owner } from "./Owner.ts";
import { Team } from "./Team.ts";
import { get, rec } from "./Json.ts";

export type Sender = {
  id      : string;
  name    : string;
  agents  : string[];
  created : number;
  used    : number;
};

type Row = {
  id      : string;
  name    : string;
  agents  : string;
  created : number;
  used    : number;
};

const NAME_MAX    = 40;
const TOKEN_MIN   = 32;
const TOKEN_MAX   = 4096;
const RATE_MAX    = 30;
const RATE_WINDOW = 60_000;

const SCHEMA = `
create table if not exists senders (
  id text primary key,
  name text not null unique collate nocase,
  hash text not null unique,
  agents text not null,
  created integer not null,
  used integer not null default 0
);
`;

const HITS = new Map<string, number[]>();
let READY = false;

function db() {
  const conn = Owner.open();
  if (!READY) {
    conn.run(SCHEMA);
    READY = true;
  }
  return conn;
}

function parse_agents(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function row_of(r: Row): Sender {
  return { id: r.id, name: r.name, agents: parse_agents(r.agents), created: r.created, used: r.used };
}

function name_ok(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const name = raw.trim();
  if (name === "" || name.length > NAME_MAX || /[@/\s\]\x00-\x1f\x7f]/.test(name)) {
    return null;
  }
  return name;
}

function token_ok(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length < TOKEN_MIN || raw.length > TOKEN_MAX || /[\s\x00-\x1f\x7f]/.test(raw)) {
    return null;
  }
  return raw;
}

function agents_read(raw: unknown): string[] | string {
  if (!Array.isArray(raw)) {
    return "agents must be a list of agent IDs.";
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      return "Each agent ID must be a string.";
    }
    const id = item.trim();
    if (seen.has(id)) {
      continue;
    }
    const a = Team.get(id);
    if (a === null || a.archived !== 0 || a.temp !== 0) {
      return "Unknown or inactive agent: " + id + ".";
    }
    seen.add(id);
    out.push(id);
  }
  return out;
}

function new_id(): string {
  const conn = db();
  for (;;) {
    const id = "s" + crypto.randomBytes(4).toString("hex").slice(0, 7);
    if (conn.query("select 1 from senders where id = ?").get(id) === null) {
      return id;
    }
  }
}

export namespace Senders {

  export function list(): Sender[] {
    const rows = db().query("select id, name, agents, created, used from senders order by created, id").all() as Row[];
    return rows.map(row_of);
  }

  export function auth(token: string): Sender | null {
    if (token === "") {
      return null;
    }
    const row = db().query("select id, name, agents, created, used from senders where hash = ?").get(Owner.hash(token)) as Row | null;
    return row === null ? null : row_of(row);
  }

  export function create(x: unknown): { sender: Sender; token: string } | string {
    if (!rec(x)) {
      return "Invalid request body.";
    }
    const name = name_ok(get(x, "name"));
    if (name === null) {
      return "A sender name is 1 to " + NAME_MAX + " characters with no spaces, @, /, or ].";
    }
    const agents = agents_read(get(x, "agents") ?? []);
    if (typeof agents === "string") {
      return agents;
    }
    const raw_token = get(x, "token");
    const token = raw_token === undefined ? Owner.random() : token_ok(raw_token);
    if (token === null) {
      return "Token must be " + TOKEN_MIN + " to " + TOKEN_MAX + " characters with no whitespace or control characters.";
    }
    const conn = db();
    if (conn.query("select 1 from senders where name = ?").get(name) !== null) {
      return "A sender named " + name + " already exists.";
    }
    const hash = Owner.hash(token);
    if (conn.query("select 1 from senders where hash = ?").get(hash) !== null) {
      return "That token is already in use.";
    }
    const id = new_id();
    const created = Date.now();
    conn.query("insert into senders (id, name, hash, agents, created, used) values (?, ?, ?, ?, ?, 0)").run(id, name, hash, JSON.stringify(agents), created);
    return { sender: { id, name, agents, created, used: 0 }, token };
  }

  export function remove(id: string): boolean {
    HITS.delete(id);
    return db().query("delete from senders where id = ?").run(id).changes > 0;
  }

  export function touch(id: string): void {
    db().query("update senders set used = ? where id = ?").run(Date.now(), id);
  }

  export function drop_agent(agent_id: string): void {
    const conn = db();
    const rows = conn.query("select id, agents from senders").all() as { id: string; agents: string }[];
    for (const r of rows) {
      const list = parse_agents(r.agents);
      const next = list.filter((a) => a !== agent_id);
      if (next.length !== list.length) {
        conn.query("update senders set agents = ? where id = ?").run(JSON.stringify(next), r.id);
      }
    }
  }

  export function rate_ok(id: string, now = Date.now()): boolean {
    const cutoff = now - RATE_WINDOW;
    const prev = HITS.get(id) ?? [];
    const kept = prev.filter((t) => t > cutoff);
    if (kept.length >= RATE_MAX) {
      HITS.set(id, kept);
      return false;
    }
    kept.push(now);
    HITS.set(id, kept);
    return true;
  }

}
