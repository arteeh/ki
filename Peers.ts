import * as crypto from "node:crypto";
import { Owner } from "./Owner.ts";
import { Settings } from "./Settings.ts";
import { Team } from "./Team.ts";
import { get, rec } from "./Json.ts";

export type RemoteAgent = {
  name  : string;
  about : string;
  depth : number;
};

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
  agents  : RemoteAgent[];
};

type PingResult =
  | { ok: true; agents: RemoteAgent[] }
  | { ok: false; status: number | null; error: string };

type PeerRow = {
  id      : string;
  name    : string;
  url     : string;
  token   : string;
  created : number;
  agents  : string;
};

const NAME_MAX     = 40;
const TOKEN_MAX    = 4096;
const AGENTS_MAX   = 200;
const ABOUT_MAX    = 120;
const DEPTH_MAX    = 16;
const PING_TIMEOUT = 10_000;
const PING_MAX     = 256 * 1024;

const SCHEMA = `
create table if not exists peers (
  id text primary key,
  name text not null unique collate nocase,
  url text not null,
  token text not null,
  created integer not null,
  agents text not null default '[]'
);
`;

let READY = false;

function db() {
  const conn = Owner.open();
  if (!READY) {
    conn.run(SCHEMA);
    const cols = conn.query("pragma table_info(peers)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "agents")) {
      conn.run("alter table peers add column agents text not null default '[]'");
    }
    READY = true;
  }
  return conn;
}

function view_of(r: { id: string; name: string; url: string; token: string; created: number }): Peer {
  return { id: r.id, name: r.name, url: r.url, tail: Settings.tail(r.token), created: r.created };
}

function full_of(r: PeerRow): FullPeer {
  return { id: r.id, name: r.name, url: r.url, token: r.token, created: r.created, agents: parse_agents(r.agents) };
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

function sanitize_agents(raw: unknown): RemoteAgent[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const out: RemoteAgent[] = [];
  for (const item of raw) {
    if (out.length >= AGENTS_MAX) {
      break;
    }
    if (!rec(item)) {
      continue;
    }
    const raw_name = get(item, "name");
    if (typeof raw_name !== "string") {
      continue;
    }
    const name = raw_name.trim();
    if (!Team.peer_name_ok(name)) {
      continue;
    }
    const raw_about = get(item, "about");
    const about = typeof raw_about === "string"
      ? raw_about.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, ABOUT_MAX)
      : "";
    const raw_depth = get(item, "depth");
    const depth = typeof raw_depth === "number" && Number.isInteger(raw_depth)
      ? Math.max(0, Math.min(DEPTH_MAX, raw_depth))
      : 0;
    out.push({ name, about, depth });
  }
  return out;
}

function parse_agents(raw: string): RemoteAgent[] {
  try {
    return sanitize_agents(JSON.parse(raw)) ?? [];
  } catch {
    return [];
  }
}

function redact(s: string, token: string): string {
  let out = s.replace(/\bBearer\s+\S+/gi, "Bearer [redacted]");
  if (token !== "") {
    out = out.split(token).join("[redacted]");
  }
  return out;
}

async function read_capped(res: Response, max: number): Promise<string | null> {
  const len = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(len) && len > max) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (res.body === null) {
    return "";
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const got = await reader.read();
      if (got.done) {
        break;
      }
      total += got.value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(got.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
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

  export function url_ok(raw: unknown): string | null {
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

  export function token_ok(raw: unknown): string | null {
    if (typeof raw !== "string") {
      return null;
    }
    const token = raw.trim();
    if (token === "" || token.length > TOKEN_MAX || /[\x00-\x1f\x7f]/.test(token)) {
      return null;
    }
    return token;
  }

  export function list(): Peer[] {
    const rows = db().query("select id, name, url, token, created from peers order by created, id").all() as Array<Omit<PeerRow, "agents">>;
    return rows.map(view_of);
  }

  export function all(): FullPeer[] {
    const rows = db().query("select id, name, url, token, created, agents from peers order by created, id").all() as PeerRow[];
    return rows.map(full_of);
  }

  export function by_id(id: string): FullPeer | null {
    const row = db().query("select id, name, url, token, created, agents from peers where id = ?").get(id) as PeerRow | null;
    return row === null ? null : full_of(row);
  }

  export function by_name(name: string): FullPeer | null {
    const clean = name.trim();
    if (clean === "") {
      return null;
    }
    const row = db().query("select id, name, url, token, created, agents from peers where name = ?").get(clean) as PeerRow | null;
    return row === null ? null : full_of(row);
  }

  export function set_agents(id: string, agents: RemoteAgent[]): void {
    const clean = sanitize_agents(agents) ?? [];
    db().query("update peers set agents = ? where id = ?").run(JSON.stringify(clean), id);
  }

  export function create(x: unknown): Peer | string {
    if (!rec(x)) {
      return "Invalid request body.";
    }
    const name = name_ok(get(x, "name"));
    if (name === null) {
      return "A peer name is 1 to " + NAME_MAX + " characters with no spaces, @, /, or ].";
    }
    const url = Peers.url_ok(get(x, "url"));
    if (url === null) {
      return "Peer URL must be a valid https:// URL (without query, fragment, or embedded credentials).";
    }
    const token = Peers.token_ok(get(x, "token"));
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
    const cur = conn.query("select id, name, url, token, created from peers where id = ?").get(id) as Omit<PeerRow, "agents"> | null;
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
    const url = raw_url === undefined ? cur.url : Peers.url_ok(raw_url);
    if (url === null) {
      return "Peer URL must be a valid https:// URL (without query, fragment, or embedded credentials).";
    }
    const raw_token = get(x, "token");
    const token = raw_token === undefined || raw_token === "" ? cur.token : Peers.token_ok(raw_token);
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

  export async function ping(url: string, token: string): Promise<PingResult> {
    let res: Response;
    try {
      res = await fetch(url + "/api/ping", {
        method   : "GET",
        headers  : { authorization: "Bearer " + token },
        signal   : AbortSignal.timeout(PING_TIMEOUT),
        redirect : "error",
      });
    } catch (err) {
      const timed_out = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      const why = timed_out
        ? "Connection timed out."
        : "Could not reach server: " + redact(err instanceof Error ? err.message : String(err), token);
      return { ok: false, status: null, error: why };
    }
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, status: 401, error: "Unauthorized: check the API key." };
    }
    if (res.status === 429) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, status: 429, error: "Rate limit exceeded on remote server; try again shortly." };
    }
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, status: 404, error: "Not a Ki server (or an older Ki version without /api/ping)." };
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, status: res.status, error: "Remote server returned HTTP " + res.status + "." };
    }
    let text: string | null;
    try {
      text = await read_capped(res, PING_MAX);
    } catch (err) {
      return { ok: false, status: null, error: "Could not read server response: " + redact(err instanceof Error ? err.message : String(err), token) };
    }
    if (text === null) {
      return { ok: false, status: res.status, error: "Unexpected response from remote server." };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, status: res.status, error: "Not a Ki server (or an older Ki version)." };
    }
    if (!rec(parsed) || get(parsed, "ok") !== true) {
      return { ok: false, status: res.status, error: "Not a Ki server (or an older Ki version)." };
    }
    const agents = sanitize_agents(get(parsed, "agents"));
    if (agents === null) {
      return { ok: false, status: res.status, error: "Unexpected response from remote server." };
    }
    return { ok: true, agents };
  }

  export async function refresh_one(id: string): Promise<void> {
    const peer = Peers.by_id(id);
    if (peer === null) {
      return;
    }
    const url = peer.url;
    const token = peer.token;
    const res = await Peers.ping(url, token);
    const cur = Peers.by_id(id);
    if (cur === null || cur.url !== url || cur.token !== token) {
      return;
    }
    if (res.ok) {
      Peers.set_agents(id, res.agents);
    } else if (res.status === 401) {
      Peers.set_agents(id, []);
    }
  }

  export async function refresh_all(): Promise<void> {
    const peers = Peers.all();
    if (peers.length === 0) {
      return;
    }
    await Promise.allSettled(peers.map((p) => Peers.refresh_one(p.id)));
  }

}
