import * as crypto from "node:crypto";
import { Owner } from "./Owner.ts";
import { Settings } from "./Settings.ts";
import { get, rec } from "./Json.ts";

export type Peer = {
  id      : string;
  name    : string;
  url     : string;
  tail    : string;
  created : number;
};

type FullPeer = {
  id      : string;
  name    : string;
  url     : string;
  token   : string;
  created : number;
};

const NAME_MAX  = 40;
const TOKEN_MAX = 4096;

const SCHEMA = `
create table if not exists peers (
  id text primary key,
  name text not null unique collate nocase,
  url text not null,
  token text not null,
  created integer not null
);
`;

let READY = false;

function db() {
  const conn = Owner.open();
  if (!READY) {
    conn.run(SCHEMA);
    READY = true;
  }
  return conn;
}

function view_of(r: FullPeer): Peer {
  return { id: r.id, name: r.name, url: r.url, tail: Settings.tail(r.token), created: r.created };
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

function url_ok(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const text = raw.trim();
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return null;
  }
  if (u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "") {
    return null;
  }
  const local = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1" || u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) {
    return null;
  }
  return u.href.replace(/\/+$/, "");
}

function token_ok(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const token = raw.trim();
  if (token === "" || token.length > TOKEN_MAX || /[\x00-\x1f\x7f]/.test(token)) {
    return null;
  }
  return token;
}

function new_id(): string {
  const conn = db();
  for (;;) {
    const id = "r" + crypto.randomBytes(4).toString("hex").slice(0, 7);
    if (conn.query("select 1 from peers where id = ?").get(id) === null) {
      return id;
    }
  }
}

export namespace Peers {

  export function list(): Peer[] {
    const rows = db().query("select id, name, url, token, created from peers order by created, id").all() as FullPeer[];
    return rows.map(view_of);
  }

  export function by_name(name: string): FullPeer | null {
    const clean = name.trim();
    if (clean === "") {
      return null;
    }
    return (db().query("select id, name, url, token, created from peers where name = ?").get(clean) as FullPeer | null) ?? null;
  }

  export function create(x: unknown): Peer | string {
    if (!rec(x)) {
      return "Invalid request body.";
    }
    const name = name_ok(get(x, "name"));
    if (name === null) {
      return "A peer name is 1 to " + NAME_MAX + " characters with no spaces, @, /, or ].";
    }
    const url = url_ok(get(x, "url"));
    if (url === null) {
      return "Peer URL must be a valid https:// URL (without query, fragment, or embedded credentials).";
    }
    const token = token_ok(get(x, "token"));
    if (token === null) {
      return "A peer needs a token.";
    }
    const conn = db();
    if (conn.query("select 1 from peers where name = ?").get(name) !== null) {
      return "A peer named " + name + " already exists.";
    }
    const id = new_id();
    const created = Date.now();
    conn.query("insert into peers (id, name, url, token, created) values (?, ?, ?, ?, ?)").run(id, name, url, token, created);
    return view_of({ id, name, url, token, created });
  }

  export function update(id: string, x: unknown): Peer | string | null {
    const conn = db();
    const cur = conn.query("select id, name, url, token, created from peers where id = ?").get(id) as FullPeer | null;
    if (cur === null) {
      return null;
    }
    if (!rec(x)) {
      return "Invalid request body.";
    }
    const raw_name = get(x, "name");
    const name = raw_name === undefined ? cur.name : name_ok(raw_name);
    if (name === null) {
      return "A peer name is 1 to " + NAME_MAX + " characters with no spaces, @, /, or ].";
    }
    const raw_url = get(x, "url");
    const url = raw_url === undefined ? cur.url : url_ok(raw_url);
    if (url === null) {
      return "Peer URL must be a valid https:// URL (without query, fragment, or embedded credentials).";
    }
    const raw_token = get(x, "token");
    const token = raw_token === undefined || raw_token === "" ? cur.token : token_ok(raw_token);
    if (token === null) {
      return "Invalid peer token.";
    }
    const clash = conn.query("select id from peers where name = ?").get(name) as { id: string } | null;
    if (clash !== null && clash.id !== id) {
      return "A peer named " + name + " already exists.";
    }
    conn.query("update peers set name = ?, url = ?, token = ? where id = ?").run(name, url, token, id);
    return view_of({ id: cur.id, name, url, token, created: cur.created });
  }

  export function remove(id: string): boolean {
    return db().query("delete from peers where id = ?").run(id).changes > 0;
  }

}
