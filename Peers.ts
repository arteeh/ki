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
  | { ok: true; agents: RemoteAgent[]; skipped: number }
  | { ok: false; status: number | null; unauthorized: boolean; error: string };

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
const CTRL_CHARS   = /[\p{Cc}\u2028\u2029]+/gu;
const INVIS_CHARS  = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\uFEFF\u200B\u200C]+/gu;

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
let DISCOVERY_GEN = 0;
const PEER_GEN = new Map<string, number>();

function bump_gen(id: string): number {
  const next = ++DISCOVERY_GEN;
  PEER_GEN.set(id, next);
  return next;
}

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
  return { id: r.id, name: r.name, url: r.url, token: r.token, created: r.created, agents: parse_agents(r.agents, r.token) };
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

function redact(s: string, token: string): string {
  let out = s.replace(/\bBearer\s+\S+/gi, "Bearer [redacted]");
  if (token !== "") {
    out = out.split(token).join("[redacted]");
  }
  return out;
}

function redact_token(s: string, token: string): string {
  return token === "" ? s : s.split(token).join("[redacted]");
}

function clean_text(raw: string, token: string): string {
  const well = raw.toWellFormed();
  const once = redact_token(well, token)
    .replace(INVIS_CHARS, "")
    .replace(CTRL_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim();
  return redact_token(once, token);
}

function sanitize_agents(raw: unknown, token = ""): { agents: RemoteAgent[]; skipped: number } | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const agents: RemoteAgent[] = [];
  let skipped = 0;
  for (const item of raw) {
    if (agents.length >= AGENTS_MAX) {
      break;
    }
    if (!rec(item)) {
      continue;
    }
    const raw_name = get(item, "name");
    if (typeof raw_name !== "string") {
      continue;
    }
    const well_name = raw_name.toWellFormed();
    const name = clean_text(well_name, token);
    if ((token !== "" && well_name.includes(token)) || !Team.peer_name_ok(name)) {
      skipped++;
      continue;
    }
    const raw_about = get(item, "about");
    const about = typeof raw_about === "string"
      ? Array.from(clean_text(raw_about, token)).slice(0, ABOUT_MAX).join("").trim()
      : "";
    const raw_depth = get(item, "depth");
    const depth = typeof raw_depth === "number" && Number.isInteger(raw_depth)
      ? Math.max(0, Math.min(DEPTH_MAX, raw_depth))
      : 0;
    agents.push({ name, about, depth });
  }
  return { agents, skipped };
}

function parse_agents(raw: string, token = ""): RemoteAgent[] {
  try {
    return sanitize_agents(JSON.parse(raw), token)?.agents ?? [];
  } catch {
    return [];
  }
}

function set_agents_raw(id: string, agents: RemoteAgent[], token: string): void {
  const clean = sanitize_agents(agents, token)?.agents ?? [];
  db().query("update peers set agents = ? where id = ?").run(JSON.stringify(clean), id);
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

  export const URL_ERR = "Peer URL must be a valid HTTPS (or http://localhost / 127.0.0.1 / [::1]) URL without query, fragment, or embedded credentials.";

  export function url_ok(raw: unknown): string | null {
    if (typeof raw !== "string") {
      return null;
    }
    const text = raw.trim();
    if (text === "" || text.includes("?") || text.includes("#")) {
      return null;
    }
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

  export function same_origin(a: string, b: string): boolean {
    try {
      return new URL(a).origin === new URL(b).origin;
    } catch {
      return false;
    }
  }

  export function token_ok(raw: unknown): string | null {
    if (typeof raw !== "string") {
      return null;
    }
    const token = raw.trim();
    if (token === "" || token.length > TOKEN_MAX || !/^[\x21-\x7e]+$/.test(token)) {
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
      return Peers.URL_ERR;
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
      return Peers.URL_ERR;
    }
    const raw_token = get(x, "token");
    const blank_token = raw_token === undefined || raw_token === null || raw_token === "";
    if (blank_token && !Peers.same_origin(cur.url, url)) {
      return "Enter the API key for the new server URL.";
    }
    const token = blank_token ? cur.token : Peers.token_ok(raw_token);
    if (token === null) {
      return "Invalid peer token.";
    }
    const clash = conn.query("select id from peers where name = ?").get(name) as { id: string } | null;
    if (clash !== null && clash.id !== id) {
      return "A peer named " + name + " already exists.";
    }
    if (url !== cur.url || token !== cur.token) {
      conn.query("update peers set name = ?, url = ?, token = ?, agents = '[]' where id = ?").run(name, url, token, id);
      bump_gen(id);
    } else {
      conn.query("update peers set name = ?, url = ?, token = ? where id = ?").run(name, url, token, id);
    }
    return view_of({ id: cur.id, name, url, token, created: cur.created });
  }

  export function remove(id: string): boolean {
    PEER_GEN.delete(id);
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
      return { ok: false, status: null, unauthorized: false, error: why };
    }
    if (res.status === 401) {
      const text = await read_capped(res, PING_MAX).catch(() => null);
      if (text !== null) {
        try {
          const parsed: unknown = JSON.parse(text);
          if (rec(parsed) && typeof get(parsed, "error") === "string") {
            return { ok: false, status: 401, unauthorized: true, error: "Unauthorized: check the API key." };
          }
        } catch {}
      }
      return { ok: false, status: 401, unauthorized: false, error: "This server appears to be running an older Ki version without /api/ping." };
    }
    if (res.status === 429) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, status: 429, unauthorized: false, error: "Rate limit exceeded on remote server; try again shortly." };
    }
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, status: 404, unauthorized: false, error: "Not a Ki server (or an older Ki version without /api/ping)." };
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, status: res.status, unauthorized: false, error: "Remote server returned HTTP " + res.status + "." };
    }
    let text: string | null;
    try {
      text = await read_capped(res, PING_MAX);
    } catch (err) {
      return { ok: false, status: null, unauthorized: false, error: "Could not read server response: " + redact(err instanceof Error ? err.message : String(err), token) };
    }
    if (text === null) {
      return { ok: false, status: res.status, unauthorized: false, error: "Unexpected response from remote server." };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, status: res.status, unauthorized: false, error: "Not a Ki server (or an older Ki version)." };
    }
    if (!rec(parsed) || get(parsed, "ok") !== true) {
      return { ok: false, status: res.status, unauthorized: false, error: "Not a Ki server (or an older Ki version)." };
    }
    const sanitized = sanitize_agents(get(parsed, "agents"), token);
    if (sanitized === null) {
      return { ok: false, status: res.status, unauthorized: false, error: "Unexpected response from remote server." };
    }
    const raw_skipped = get(parsed, "skipped");
    const server_skipped = typeof raw_skipped === "number" && Number.isSafeInteger(raw_skipped) && raw_skipped > 0 ? raw_skipped : 0;
    return { ok: true, agents: sanitized.agents, skipped: server_skipped + sanitized.skipped };
  }

  // ping a peer and, if id still matches url/token and discovery generation,
  // update or clear its cached remote agent list
  export async function probe(id: string | null, url: string, token: string): Promise<PingResult> {
    let gen: number | null = null;
    if (id !== null) {
      const cur = Peers.by_id(id);
      if (cur !== null && cur.url === url && cur.token === token) {
        gen = bump_gen(id);
      }
    }
    const res = await Peers.ping(url, token);
    if (id !== null && gen !== null && PEER_GEN.get(id) === gen) {
      const cur = Peers.by_id(id);
      if (cur !== null && cur.url === url && cur.token === token) {
        if (res.ok) {
          set_agents_raw(id, res.agents, token);
        } else if (res.unauthorized) {
          set_agents_raw(id, [], token);
        }
      }
    }
    return res;
  }

  export async function refresh_one(id: string): Promise<void> {
    const peer = Peers.by_id(id);
    if (peer === null) {
      return;
    }
    await Peers.probe(id, peer.url, peer.token);
  }

  export async function refresh_all(): Promise<void> {
    const peers = Peers.all();
    if (peers.length === 0) {
      return;
    }
    await Promise.allSettled(peers.map((p) => Peers.refresh_one(p.id)));
  }

}
