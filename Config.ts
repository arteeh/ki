import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Vendor } from "./AskAI.ts";
import { err_code, err_why } from "./Err.ts";
import { get, list as items, rec, text_of } from "./Json.ts";
import { VENDORS, Pick, type Efforts, type Fall, type Lists, type Offer, type Profile } from "./Pick.ts";
import { install_cmd } from "./Update.ts";
import { write_whole } from "./Write.ts";

export type Setting = { key: string; def: string; server_only: boolean };

export type ProfileEntry = { id: string; name: string; models: string[] };

export type From = "env" | "file" | "default";

type Made = {
  offer             : Offer;
  known             : Map<string, string>;
  zdr               : boolean;
  voice             : string;
  voice_zdr         : boolean;
  compactor         : Pick;
  compactor_why     : string | null;
  context           : number;
  summary_bytes     : number;
  summary_max_bytes : number;
  memory_context    : number;
  after             : string;
  hops              : number;
  thinking          : boolean;
  off               : string[];
};

export type McpServer = {
  name    : string;
  device  : string;
  command : string;
  args    : string[];
  env     : Record<string, string>;
  cwd     : string;
  url     : string;
  headers : Record<string, string>;
  timeout : number;
};

export const DIR = config_path(process.env.KI_DIR ?? "~/.ki");

export const FILE_PATH = DIR + "/config.json";

// the data's layout, as release/upgrade.js writes it
export const LAYOUT     = DIR + "/layout";
export const LAYOUT_NOW = 53;

// the fixed prompts' files, which the installer writes
export const SHARE = process.platform === "win32" ? (process.env.LOCALAPPDATA ?? os.homedir() + "\\AppData\\Local") + "\\ki" : (process.env.XDG_DATA_HOME || os.homedir() + "/.local/share") + "/ki";
export const KEYS_PATH = DIR + "/keys.json";

export const SETTINGS: Setting[] = [
  { key: "vendors",   def: "openrouter-api",                    server_only: false },
  { key: "models",    def: "",                                  server_only: false },
  { key: "zdr",       def: "on",                                server_only: false },
  { key: "voice",     def: "microsoft/mai-transcribe-2.5",      server_only: false },
  { key: "voice_zdr", def: "on",                                server_only: false },
  { key: "compactor",         def: "",                          server_only: false },
  { key: "compactor_context", def: "4",                         server_only: true },
  { key: "summary_bytes",     def: "512",                       server_only: true },
  { key: "summary_max_bytes", def: "768",                       server_only: true },
  { key: "memory_context",    def: "128",                       server_only: true },
  { key: "hops",              def: "4",                         server_only: true },
  { key: "thinking",  def: "off",                               server_only: false },
  { key: "after",     def: "",                                  server_only: true },
];

const NONE = "Not signed in and no API key: sign in with `ki serve claude login` (or `ki serve chatgpt login`, `ki serve google login`) on the server, or set an OpenRouter key in Settings";

export const VARS: Record<string, string> = {
  openrouter : "OPENROUTER_API_KEY",
};

// stripped from process.env so Codex and agy never inherit them
for (const name of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) {
  delete process.env[name];
}

export const PROFILE_ID = /^p[a-z0-9]{7}$/;
const PROFILE_ALPHA = "0123456789abcdefghijklmnopqrstuvwxyz";
const PROFILES_MIGRATE = DIR + "/.profiles-migrate.json";
const PROFILES_LOCK = DIR + "/.profiles-migrate.lock";
const PROFILES_LOCK_WAIT = 30_000;
const PROFILES_LOCK_STALE = 30_000;

export function profile_id(taken: Set<string>): string {
  for (;;) {
    let id = "p";
    while (id.length < 8) {
      for (const b of crypto.randomBytes(8)) {
        if (b < 252 && id.length < 8) {
          id += PROFILE_ALPHA[b % PROFILE_ALPHA.length];
        }
      }
    }
    if (!taken.has(id)) {
      return id;
    }
  }
}

function map_to_json(map: Map<string, string>): string {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [k, v] of map) {
    out[k] = v;
  }
  return JSON.stringify(out);
}

function with_profiles_lock<T>(fn: () => T): T {
  fs.mkdirSync(DIR, { recursive: true });
  const deadline = Date.now() + PROFILES_LOCK_WAIT;
  for (;;) {
    try {
      const fd = fs.openSync(PROFILES_LOCK, "wx", 0o600);
      try {
        fs.writeSync(fd, String(process.pid) + "\n");
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (err) {
      if (err_code(err) !== "EEXIST") {
        throw err;
      }
      const stat = fs.statSync(PROFILES_LOCK, { throwIfNoEntry: false });
      if (stat !== undefined && Date.now() - stat.mtimeMs > PROFILES_LOCK_STALE) {
        fs.rmSync(PROFILES_LOCK, { force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error("config: timed out waiting for profile migration lock " + PROFILES_LOCK, { cause: err });
      }
      Bun.sleepSync(15 + (crypto.randomBytes(1)[0] % 25));
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(PROFILES_LOCK, { force: true });
  }
}

function read_profiles_journal(): Map<string, string> | null {
  let text: string;
  try {
    text = fs.readFileSync(PROFILES_MIGRATE, "utf8");
  } catch (err) {
    if (err_code(err) === "ENOENT") {
      return null;
    }
    throw new Error("config: " + path.basename(PROFILES_MIGRATE) + " can't be read (" + (err_code(err) ?? String(err)) + ")", { cause: err });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (err) {
    throw new Error("config: corrupt profile migration journal " + PROFILES_MIGRATE + " (" + err_why(err) + ")", { cause: err });
  }
  if (!rec(raw)) {
    throw new Error("config: corrupt profile migration journal " + PROFILES_MIGRATE + " (expected JSON object)");
  }
  const map = new Map<string, string>();
  const ids = new Set<string>();
  for (const [name, id] of Object.entries(raw)) {
    if (typeof id !== "string" || !PROFILE_ID.test(id)) {
      throw new Error("config: corrupt profile migration journal " + PROFILES_MIGRATE + " (invalid id for " + JSON.stringify(name) + ")");
    }
    if (ids.has(id)) {
      throw new Error("config: corrupt profile migration journal " + PROFILES_MIGRATE + " (duplicate id " + JSON.stringify(id) + ")");
    }
    ids.add(id);
    map.set(name, id);
  }
  return map;
}

function preflight_legacy_profiles(raw: Record<string, unknown>): Array<[string, string, string[]]> {
  const names = new Set<string>();
  const out: Array<[string, string, string[]]> = [];
  for (const [key, list] of Object.entries(raw)) {
    const name = key.trim();
    if (name === "" || name.length > 60 || name.includes(":") || /[\x00-\x1f\x7f]/.test(name)) {
      throw new Error("config: legacy profile " + JSON.stringify(key) + " can't be migrated: needs a name of 1 to 60 characters with no \":\" or control characters");
    }
    if (names.has(name)) {
      throw new Error("config: legacy profile " + JSON.stringify(key) + " collides with another profile name after trimming (" + JSON.stringify(name) + ")");
    }
    if (!Array.isArray(list) || list.length === 0) {
      throw new Error("config: legacy profile " + JSON.stringify(key) + " needs at least one model");
    }
    if (!list.every((f): f is string => typeof f === "string")) {
      throw new Error("config: legacy profile " + JSON.stringify(key) + " models must be strings");
    }
    names.add(name);
    out.push([key, name, list]);
  }
  return out;
}

function migrate_pick_file(file: string, nested: boolean, lookup: (name: string) => string | undefined): void {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err_code(err) === "ENOENT") {
      return;
    }
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (err) {
    if (err instanceof SyntaxError) {
      return;
    }
    throw err;
  }
  if (!rec(parsed)) {
    return;
  }
  if (nested) {
    if (rec(parsed.pick) && typeof parsed.pick.profile === "string") {
      const mapped = lookup(parsed.pick.profile);
      if (mapped !== undefined) {
        parsed.pick = { ...parsed.pick, profile: mapped };
        write_whole(file, JSON.stringify(parsed) + "\n");
      }
    }
  } else if (typeof parsed.profile === "string") {
    const mapped = lookup(parsed.profile);
    if (mapped !== undefined) {
      parsed.profile = mapped;
      write_whole(file, JSON.stringify(parsed) + "\n");
    }
  }
}

function migrate_agent_picks(map: Map<string, string>): void {
  const trimmed = new Map<string, string>();
  for (const [k, v] of map) {
    const t = k.trim();
    if (!trimmed.has(t)) {
      trimmed.set(t, v);
    }
  }
  const lookup = (name: string): string | undefined => map.get(name) ?? trimmed.get(name.trim());
  const agents = DIR + "/agents";
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(agents, { withFileTypes: true });
  } catch (err) {
    if (err_code(err) !== "ENOENT") {
      throw err;
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const dir = path.join(agents, entry.name);
    migrate_pick_file(path.join(dir, "view.json"), true, lookup);
    const subs = path.join(dir, "docs", "agent");
    let sub_files: string[] = [];
    try {
      sub_files = fs.readdirSync(subs);
    } catch (err) {
      if (err_code(err) !== "ENOENT") {
        throw err;
      }
    }
    for (const sub of sub_files) {
      if (sub.endsWith(".pick.json")) {
        migrate_pick_file(path.join(subs, sub), false, lookup);
      }
    }
  }
}

function config_migrate_profiles(file: Record<string, unknown>): Record<string, unknown> {
  if (config_older() !== null) {
    return file;
  }
  if (!rec(file.profiles) && !fs.existsSync(PROFILES_MIGRATE)) {
    return file;
  }
  return with_profiles_lock(() => {
    let cur = config_file();
    let map = read_profiles_journal();
    const has_legacy = rec(cur.profiles);
    if (!has_legacy && map === null) {
      return cur;
    }
    if (has_legacy) {
      const legacy = preflight_legacy_profiles(cur.profiles as Record<string, unknown>);
      let dirty = map === null;
      if (map === null) {
        map = new Map<string, string>();
      }
      const taken = new Set<string>([...map.keys(), ...map.values(), ...legacy.map(([k]) => k)]);
      const entries: ProfileEntry[] = [];
      for (const [key, name, list] of legacy) {
        let id = map.get(key);
        if (id === undefined) {
          id = profile_id(taken);
          taken.add(id);
          map.set(key, id);
          dirty = true;
        }
        entries.push({ id, name, models: list });
      }
      if (dirty) {
        write_whole(PROFILES_MIGRATE, map_to_json(map) + "\n", 0o600);
      }
      const next: Record<string, unknown> = { ...cur, profiles: entries };
      if (typeof next.compactor === "string") {
        const comp = next.compactor;
        const comp_id = map.get(comp) ?? map.get(comp.trim()) ?? entries.find((e) => e.name === comp.trim())?.id;
        if (comp_id !== undefined) {
          next.compactor = comp_id;
        }
      }
      const mode = fs.existsSync(FILE_PATH) ? fs.statSync(FILE_PATH).mode & 0o777 : 0o600;
      write_whole(FILE_PATH, JSON.stringify(next, null, 2) + "\n", mode);
      cur = next;
    }
    if (map !== null) {
      migrate_agent_picks(map);
    }
    fs.rmSync(PROFILES_MIGRATE, { force: true });
    return cur;
  });
}

const FILE: Record<string, unknown> = config_migrate_profiles(config_file());

// the plan vendors' programs and their sign-ins (Harness.ts); claude: a
// Claude Code of the user's own to run instead of the one there
export const HARNESSES  = DIR + "/harnesses";
export const CLAUDE     = config_path(config_get("claude", ""));

const ENV_KEYS: Record<string, string> = Object.fromEntries(Object.entries(VARS).map(([name, v]) => [name, config_key(v)]));
export const KEYS: Record<string, string> = config_keys(keys_read());

let FOLLOWED = config_usable().join();

// the vendors' lists of models as last read (Catalog.ts), and the effort
// last used with each model (#229)
const LISTS_PATH = DIR + "/models.json";
export const LISTS: Lists = config_lists_read();
export const EFFORTS_PATH = DIR + "/efforts.json";
export const EFFORTS: Efforts = config_efforts_read();

let KEPT: string[] = [];

export const RELOADED = new Set<() => void>();
export let RELOAD = 0;

// what config_said told already
const SAID = new Set<string>();

export const PROFILE_NAMES = new Map<string, string>();

const MADE = config_start();
for (const [id, name] of MADE.known) {
  PROFILE_NAMES.set(id, name);
}

export const OFFER: Offer = MADE.offer;

export let   ZDR        = MADE.zdr;
export let   VOICE      = MADE.voice;
export let   VOICE_ZDR  = MADE.voice_zdr;
export let   AFTER      = MADE.after;
export let   HOPS       = MADE.hops;
export let   THINKING   = MADE.thinking;

export let   COMPACTOR         = MADE.compactor;
export let   COMPACTOR_WHY     = MADE.compactor_why;
export let   COMPACTOR_CONTEXT = MADE.context;
export let   SUMMARY_BYTES     = MADE.summary_bytes;
export let   SUMMARY_MAX_BYTES = MADE.summary_max_bytes;
export let   MEMORY_CONTEXT    = MADE.memory_context;
// the MCP servers switched off in Settings, for every agent (config.json's mcp_off)
export let   MCP_OFF    = MADE.off;


export const MEDIA_MAX  = (Number(config_get("media_mb", "")) || 1024) * 2 ** 20;

const MCP_VAR = config_env_taken("KI_MCP");
export const MCP_ENV_NOTE: string | null = config_mcp_some(MCP_VAR)
  ? "KI_MCP is set, but ki serve runs no MCP servers, so they are left out: put them in the mcp of a device's own ~/.ki/config.json (for this computer, run ki device beside the server)."
  : null;
export const MCP_FILE_STARTUP_NOTE: string | null = config_mcp_some(FILE.mcp)
  ? "ki serve runs no MCP servers: the mcp in " + FILE_PATH + " runs only on a ki device that reads this file (ki device beside the server)."
  : null;

function config_env_taken(name: string): string | undefined {
  const value = process.env[name];
  delete process.env[name];
  return value;
}

export function config_value(file: Record<string, unknown>, key: string): string {
  return config_env_value(key) ?? config_str(file[key]) ?? config_default(file, key);
}

export function config_default(file: Record<string, unknown>, key: string): string {
  const def = SETTINGS.find((s) => s.key === key)?.def ?? "";
  if (key === "models") {
    return config_default_models(file);
  }
  if (key !== "vendors" && key !== "compactor") {
    return def;
  }
  return key === "vendors" ? config_default_vendors(file, def, config_usable()) : config_default_compactor(file, def, config_usable());
}

function config_default_vendors(file: Record<string, unknown>, def: string, usable: Vendor[]): string {
  const named = config_named(file).filter((v) => !usable.includes(v));
  return usable.length + named.length === 0 ? def : [...usable, ...named].join();
}

// the first model the first vendor that can be asked here offers, at
// its default effort
function config_default_compactor(file: Record<string, unknown>, def: string, usable: Vendor[]): string {
  const offered = config_vendors(config_value(file, "vendors"));
  const models = config_models(config_value(file, "models"));
  const catalog = Pick.build(LISTS, models, offered, config_value(file, "zdr") !== "off");
  const order = [...usable, ...VENDORS.filter((v) => !usable.includes(v))].filter((v) => offered.includes(v));
  const vendor = order.find((v) => (catalog[v] ?? []).length > 0);
  const model = vendor === undefined ? undefined : catalog[vendor]?.[0];
  if (vendor === undefined || model === undefined) {
    return def;
  }
  return [vendor, model.label, model.effort, "slow"].join(":");
}

// the models of the lists of the plans signed in to here, the APIs with a
// key set, and any vendor already named, till the user picks their own
function config_default_models(file: Record<string, unknown>): string {
  const usable = config_usable();
  const named = config_named(file);
  return [...new Set(VENDORS.filter((v) => usable.includes(v) || named.includes(v)).flatMap((v) => LISTS.own[v] ?? []).map((m) => m.label))].join();
}

function config_models(text: string): string[] {
  return text.split(",").map((m) => m.trim()).filter((m) => m !== "");
}

function config_named(file: Record<string, unknown>): Vendor[] {
  const set = [config_env_value("compactor") ?? config_str(file.compactor) ?? ""];
  const profiles = config_profiles_set(file);
  const lists = Array.isArray(profiles) ? profiles.map((p) => (rec(p) ? p.models : [])) : [];
  const falls = lists.flatMap((list: unknown) => (Array.isArray(list) ? list.map(String) : []));
  const named = [...set, ...falls].map((text) => text.split(":")[0].trim());
  return VENDORS.filter((v) => named.includes(v) || KEPT.includes(v));
}

export function config_keep(vendors: string[]): void {
  if (vendors.join() === KEPT.join()) {
    return;
  }
  KEPT = vendors;
  try {
    config_reload();
  } catch (err) {
    console.error("ki: " + (err instanceof Error ? err.message : String(err)));
  }
}

// the vendors that can be asked here, in the order a default takes
// them: claude-sub signed in, openai-sub signed in, google-sub signed in,
// openrouter-api with a key. Claude Code keeps its sign-in in its config dir:
// .credentials.json, or (macOS, in the keychain) only its account in
// .claude.json; Codex in its home's auth.json; Antigravity CLI where Ki
// can't tell, so Ki marks it signed in as it last saw (Agy.signed)
export function config_usable(): Vendor[] {
  const field = (file: string, ...keys: string[]): unknown => {
    let at: unknown;
    try {
      at = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return undefined;
    }
    for (const key of keys) {
      at = typeof at === "object" && at !== null ? (at as Record<string, unknown>)[key] : undefined;
    }
    return at;
  };
  const home = HARNESSES + "/claude/home";
  const claude = config_claude_usable(home, field);
  const chatgpt = field(HARNESSES + "/codex/home/auth.json", "tokens") != null;
  const google = fs.existsSync(HARNESSES + "/agy/home/.ki-signed-in");
  const has: Record<Vendor, boolean> = { "claude-sub": claude, "openai-sub": chatgpt, "google-sub": google, "openrouter-api": KEYS.openrouter !== "" };
  return (Object.keys(has) as Vendor[]).filter((v) => has[v]);
}

function config_claude_usable(home: string, field: (file: string, ...keys: string[]) => unknown): boolean {
  const creds = home + "/.credentials.json";
  if (!fs.existsSync(creds)) {
    return process.platform === "darwin" && field(home + "/.claude.json", "oauthAccount") != null;
  }
  const oauth = field(creds, "claudeAiOauth");
  if (!rec(oauth) || Boolean(oauth.loginEnded)) {
    return false;
  }
  const now = Date.now();
  const valid = (tok: unknown, exp: unknown): boolean =>
    typeof tok === "string" && tok !== "" && (exp === undefined || exp === null || (typeof exp === "number" && Number.isFinite(exp) && exp > now));
  return valid(oauth.accessToken, oauth.expiresAt) || valid(oauth.refreshToken, oauth.refreshTokenExpiresAt);
}

export function config_none(): string | null {
  return config_usable().length === 0 ? NONE : null;
}

export function config_follow(): boolean {
  const now = config_usable().join();
  if (now === FOLLOWED) {
    return false;
  }
  FOLLOWED = now;
  try {
    config_reload();
    return true;
  } catch (err) {
    console.error("ki: the sign-ins changed, but " + err_why(err));
    return false;
  }
}

function config_env_value(key: string): string | undefined {
  return process.env["KI_" + key.toUpperCase()];
}

function config_str(x: unknown): string | undefined {
  return x === undefined || x === null ? undefined : text_of(x);
}

export function config_key_from(name: string, kept: Record<string, string>): From {
  return ENV_KEYS[name] ? "env" : kept[name] ? "file" : "default";
}

function config_path(path: string): string {
  return path.startsWith("~/") ? os.homedir() + path.slice(1) : path;
}

function config_get(key: string, def: string): string {
  return config_env_value(key) ?? config_str(FILE[key]) ?? def;
}

function config_file(): Record<string, unknown> {
  return config_file_of(config_text(FILE_PATH));
}

export function config_file_of(text: string | null): Record<string, unknown> {
  if (text === null) {
    return {};
  }
  const json = config_json(FILE_PATH, text);
  if (!rec(json)) {
    throw new Error("config: config.json is no JSON object");
  }
  return json;
}

function config_text(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err_code(err) === "ENOENT") {
      return null;
    }
    throw new Error("config: " + path.basename(file) + " can't be read (" + (err_code(err) ?? String(err)) + ")", { cause: err });
  }
}

// a file's JSON, of its text; an Error names the file (keys.json's,
// nothing more: a parser's message may quote what it read)
function config_json(file: string, text: string): unknown {
  if (file === KEYS_PATH) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error("config: " + path.basename(file) + " is no JSON");
    }
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    throw new Error("config: " + path.basename(file) + " is no JSON (" + err_why(err) + ")", { cause: err });
  }
}

// a config an older ki wrote fails here, before ki serve can tell that the
// installer hasn't brought DIR to this version: the failure says so
function config_start(): Made {
  try {
    return config_make(FILE);
  } catch (err) {
    const older = config_older();
    throw older === null ? err : new Error(err_why(err) + ". " + older);
  }
}

// why ki can't use the data in DIR before the installer runs, if so
export function config_older(): string | null {
  const old = fs.existsSync(DIR + "/users") || fs.existsSync(DIR + "/chat");
  const agents = fs.existsSync(DIR + "/agents");
  const layout = Number((fs.existsSync(LAYOUT) ? fs.readFileSync(LAYOUT, "utf8") : "").trim()) || 0;
  const due = (old && !agents) || (agents && layout < LAYOUT_NOW) || fs.existsSync(DIR + "/.migrating");
  return due ? DIR + " holds an older ki's data, not yet (or not all) moved to this version's layout: run the installer (" + install_cmd(process.platform === "win32") + ") with no ki server running, then start again" : null;
}

export function config_make(file: Record<string, unknown>): Made {
  const vendors = config_vendors(config_value(file, "vendors"));
  const models = config_models(config_value(file, "models"));
  const zdr = config_value(file, "zdr") !== "off";
  const offer: Offer = { vendors, models, catalog: Pick.build(LISTS, models, vendors, zdr), efforts: EFFORTS };
  const full = Pick.build(LISTS, models, VENDORS, false);
  const { active, known } = config_profiles(file, offer, full);
  offer.profiles = active;
  const comp_env = config_env_value("compactor");
  const comp = config_compactor(comp_env ?? config_str(file.compactor) ?? config_default(file, "compactor"), offer, full, known, comp_env !== undefined);
  const summary_bytes = config_int("summary_bytes", config_value(file, "summary_bytes"), 128, 4096);
  const summary_max_bytes = config_int("summary_max_bytes", config_value(file, "summary_max_bytes"), 128, 8192);
  if (summary_max_bytes < summary_bytes) {
    throw new Error("config: summary_max_bytes must be at least summary_bytes (" + summary_bytes + "), not " + summary_max_bytes);
  }
  return {
    offer,
    known,
    zdr,
    voice             : config_value(file, "voice").trim(),
    voice_zdr         : config_value(file, "voice_zdr") !== "off",
    compactor         : comp.pick,
    compactor_why     : comp.why,
    context           : config_context(config_value(file, "compactor_context")),
    summary_bytes,
    summary_max_bytes,
    memory_context    : config_int("memory_context", config_value(file, "memory_context"), 16, 1024) * 1000,
    after             : config_value(file, "after"),
    hops              : config_hops(config_value(file, "hops")),
    thinking          : config_value(file, "thinking") === "on",
    off               : items(file.mcp_off).filter((name): name is string => typeof name === "string"),
  };
}

export function config_mcp_off(off: string[]): void {
  const next = { ...config_file() };
  if (off.length === 0) {
    delete next.mcp_off;
  } else {
    next.mcp_off = off;
  }
  const mode = fs.existsSync(FILE_PATH) ? fs.statSync(FILE_PATH).mode & 0o777 : 0o600;
  write_whole(FILE_PATH, JSON.stringify(next, null, 2) + "\n", mode);
  config_reload();
}

function config_hops(text: string): number {
  const n = Number(text.trim());
  if (!Number.isInteger(n) || n < 0 || n > 100) {
    throw new Error("config: hops is a whole number from 0 to 100, not " + text);
  }
  return n;
}

function config_context(text: string): number {
  const kb = Number(text.trim());
  if (!/^\d+$/.test(text.trim()) || kb < 1 || kb > 128) {
    throw new Error("config: compactor_context is no whole number of KB from 1 to 128: " + text);
  }
  return kb * 1000;
}

function config_int(key: string, text: string, min: number, max: number): number {
  const s = text.trim();
  const n = Number(s);
  if (!/^\d+$/.test(s) || n < min || n > max) {
    throw new Error("config: " + key + " must be a whole number from " + min + " to " + max + ", not " + text);
  }
  return n;
}

// none, with no model offered anywhere or its configured model/profile
// unavailable (provider disabled or filtered by ZDR): AskAI reports why
function config_compactor(text: string, offer: Offer, full: Offer["catalog"], known: Map<string, string>, from_env = false): { pick: Pick; why: string | null } {
  const empty: Pick = { vendor: offer.vendors[0] ?? VENDORS[0], model: "", effort: "", speed: "slow" };
  if (text === "") {
    return { pick: empty, why: null };
  }
  const parts = text.split(":");
  const is_vendor = (VENDORS as string[]).includes(parts[0]);
  const maybe_profile = !is_vendor || parts.length === 1 || (parts.length <= 3 && Pick.model(full, parts[0] as Vendor, parts[1] ?? "") === undefined);
  if (maybe_profile && parts.length <= 3) {
    const [raw_id, raw_effort, raw_speed] = parts;
    const by_id = known.get(raw_id);
    const hit: [string, string] | undefined = by_id !== undefined ? [raw_id, by_id]
      : from_env ? [...known].find(([, name]) => name === raw_id || name === raw_id.trim()) : undefined;
    if (hit !== undefined) {
      const [id, name] = hit;
      const norm = [id, ...parts.slice(1)].join(":");
      const exact = Pick.profile_read(norm, offer);
      if (exact !== null) {
        return { pick: exact, why: null };
      }
      const mended = Pick.profile(id, offer, raw_effort ?? "medium", raw_speed ?? "slow");
      if (mended !== null) {
        config_said("ki: config compactor " + text + " isn't offered as it is: it runs as " + Pick.label(mended));
        return { pick: mended, why: null };
      }
      return { pick: { ...empty, profile: id }, why: "Compactor profile " + JSON.stringify(name) + " has no available models: re-enable a provider or pick another in Settings" };
    }
  }
  if (!is_vendor) {
    throw new Error("config: compactor is no vendor:model:effort:speed or profile" + (from_env ? " (ID or name)" : "") + " offered here: " + text);
  }
  const [vendor, model, effort, speed] = parts;
  const pick = Pick.read({ vendor, model, effort, speed }, offer);
  if (pick !== null) {
    return { pick, why: null };
  }
  // one an older Ki or a list since made, at an effort or speed its model
  // no longer has (#229): at the closest it has
  const mended = Pick.mend({ vendor, model, effort: effort ?? "", speed: speed ?? "" }, offer);
  if (mended !== null) {
    config_said("ki: config compactor " + text + " isn't offered as it is: it runs as " + Pick.label(mended));
    return { pick: mended, why: null };
  }
  const v = parts.length <= 4 ? VENDORS.find((x) => x === vendor) : undefined;
  if (v !== undefined && offer.models.includes(model) && Pick.model(full, v, model) !== undefined) {
    const why = !offer.vendors.includes(v) ? v + " is disabled" : "no Zero Data Retention";
    return { pick: { vendor: v, model: "", effort: "", speed: "slow" }, why: "Compactor model " + v + ":" + model + " is unavailable (" + why + "): re-enable it or pick another in Settings" };
  }
  throw new Error("config: compactor is no vendor:model:effort:speed or profile offered here: " + text);
}

function config_said(text: string): void {
  if (!SAID.has(text)) {
    SAID.add(text);
    console.error(text);
  }
}

// the profiles as given: KI_PROFILES's, if set, else config.json's; null:
// KI_PROFILES is no JSON
export function config_profiles_set(file: Record<string, unknown>): unknown {
  const env = process.env.KI_PROFILES;
  if (env === undefined) {
    return file.profiles;
  }
  try {
    return JSON.parse(env) as unknown;
  } catch {
    return null;
  }
}

function config_profiles(file: Record<string, unknown>, offer: Offer, full: Offer["catalog"]): { active: Profile[]; known: Map<string, string> } {
  const env = process.env.KI_PROFILES;
  let all: unknown;
  if (env === undefined) {
    all = file.profiles ?? [];
  } else {
    try {
      all = JSON.parse(env);
    } catch {
      throw new Error("config: KI_PROFILES is no JSON array of { id, name, models }");
    }
  }
  if (!Array.isArray(all)) {
    throw new Error("config: profiles is no array of { id, name, models }");
  }
  const known = new Map<string, string>();
  const names = new Set<string>();
  const active: Profile[] = [];
  for (const entry of all) {
    if (!rec(entry) || typeof entry.id !== "string" || typeof entry.name !== "string" || !Array.isArray(entry.models)) {
      throw new Error("config: profiles must be an array of { id, name, models }");
    }
    const id = entry.id;
    const name = entry.name.trim();
    const list = entry.models;
    if (!PROFILE_ID.test(id)) {
      throw new Error("config: profile has invalid id " + JSON.stringify(id));
    }
    if (known.has(id)) {
      throw new Error("config: duplicate profile id " + JSON.stringify(id));
    }
    if (name === "" || name.length > 60 || name.includes(":") || /[\x00-\x1f\x7f]/.test(name)) {
      throw new Error("config: profile " + JSON.stringify(name) + " needs a name of 1 to 60 characters with no \":\"");
    }
    if (names.has(name)) {
      throw new Error("config: duplicate profile name " + JSON.stringify(name));
    }
    if (list.length === 0) {
      throw new Error("config: profile " + JSON.stringify(name) + " needs at least one model");
    }
    known.set(id, name);
    names.add(name);
    const falls = list.flatMap((f) => {
      if (typeof f !== "string") {
        throw new Error("config: profile " + JSON.stringify(name) + " models must be strings");
      }
      const fall = config_fall(name, f.trim(), offer, full);
      return fall === null ? [] : [fall];
    });
    if (falls.length > 0) {
      active.push({ id, name, falls });
    }
  }
  return { active, known };
}

function config_fall(name: string, f: string, offer: Offer, full: Offer["catalog"]): Fall | null {
  const parts = f.split(":");
  const [vendor, label, effort, speed] = parts as [Vendor, string, string?, string?];
  if (parts.length < 2 || parts.length > 4 || !VENDORS.includes(vendor) || !offer.models.includes(label)) {
    throw new Error("config: profile " + JSON.stringify(name) + " has no vendor:model[:effort[:speed]] offered here: " + f);
  }
  const model = offer.vendors.includes(vendor) ? Pick.model(offer.catalog, vendor, label) : undefined;
  if (model === undefined) {
    if (Pick.model(full, vendor, label) !== undefined) {
      return null;
    }
    throw new Error("config: profile " + JSON.stringify(name) + " has no vendor:model[:effort[:speed]] offered here: " + f);
  }
  // an effort or speed its model no longer has: its own (#229, #250)
  const pin_effort = effort === undefined ? undefined : Pick.take(model, effort);
  const bad_effort = effort !== undefined && pin_effort === null;
  const bad_speed = speed !== undefined && !(model.speeds.includes(speed) || !model.known);
  if (bad_effort || bad_speed) {
    config_said("ki: config profile " + JSON.stringify(name) + "'s " + f + " isn't offered as it is: it runs at " + label + "'s own " + (bad_effort && bad_speed ? "effort and speed" : bad_effort ? "effort" : "speed"));
  }
  return {
    vendor,
    model,
    ...(pin_effort !== null && pin_effort !== undefined ? { effort: pin_effort } : {}),
    ...(!bad_speed && speed !== undefined ? { speed } : {}),
  };
}

function config_vendors(text: string): Vendor[] {
  const list = text.split(",").map((v) => v.trim()).filter((v) => v !== "") as Vendor[];
  const bad = list.find((v) => !VENDORS.includes(v));
  if (bad !== undefined) {
    throw new Error("config: vendors can't offer " + bad);
  }
  return list;
}

export function config_mcp_prefix(device: string): string {
  return device.replace(/[^A-Za-z0-9-]/g, "-");
}

function config_mcp_some(raw: unknown): boolean {
  if (typeof raw === "string") {
    try {
      return raw.trim() !== "" && config_mcp_some(JSON.parse(raw));
    } catch {
      return true;
    }
  }
  const all = get(raw, "mcpServers") ?? raw;
  return typeof all === "object" && all !== null && Object.keys(all).length > 0;
}

export function config_mcp(raw: unknown, device: string, notes: string[] = []): McpServer[] {
  const all = get(raw, "mcpServers") ?? raw;
  if (!rec(all)) {
    throw new Error("config: mcp must be an object of servers by name");
  }
  return Object.entries(all).flatMap(([name, server]) => {
    try {
      return [config_server(name, server, device)];
    } catch (err) {
      notes.push(err_why(err).replace(/^config: /, "") + ", so it is left out");
      return [];
    }
  });
}

function config_server(name: string, s: unknown, device: string): McpServer {
  const bad = (why: string) => new Error("config: mcp server " + JSON.stringify(name) + " " + why);
  const strs = (list: unknown, what: string): string[] => {
    if (list !== undefined && (!Array.isArray(list) || list.some((x) => typeof x !== "string"))) {
      throw bad("needs " + what + " as a list of strings");
    }
    return items(list).map(String);
  };
  const map = (obj: unknown, what: string): Record<string, string> => {
    if (obj !== undefined && (typeof obj !== "object" || obj === null || Array.isArray(obj) || Object.values(obj).some((x) => typeof x !== "string"))) {
      throw bad("needs " + what + " as an object of strings");
    }
    return Object.fromEntries(Object.entries(rec(obj) ? obj : {}).map(([k, v]) => [k, String(v)]));
  };
  if (!/^[A-Za-z0-9-]+(_[A-Za-z0-9-]+)*$/.test(name)) {
    throw bad("needs a name of letters, digits, - and single _s inside (its tools are named <server>__<tool>)");
  }
  if (!rec(s)) {
    throw bad("must be an object");
  }
  const type = s.type ?? (s.url === undefined ? "stdio" : "http");
  const timeout = s.timeout ?? 600;
  if (typeof timeout !== "number" || !(timeout > 0)) {
    throw bad("needs timeout as seconds, more than 0");
  }
  if (s.device !== undefined) {
    throw bad("has \"device\", which a device's own config.json doesn't take (its servers run on it)");
  }
  const server = { name: config_mcp_prefix(device) + "_" + name, device, command: "", args: [], env: {}, cwd: "", url: "", headers: {}, timeout };
  if (type === "stdio") {
    if (typeof s.command !== "string" || s.command === "" || (s.cwd !== undefined && typeof s.cwd !== "string")) {
      throw bad("needs a command (and cwd, if any, as a string)");
    }
    return { ...server, command: s.command, args: strs(s.args, "args"), env: map(s.env, "env"), cwd: typeof s.cwd === "string" ? s.cwd : "" };
  }
  if (type === "http") {
    if (typeof s.url !== "string" || s.url === "") {
      throw bad("needs a url");
    }
    return { ...server, url: s.url, headers: map(s.headers, "headers") };
  }
  throw bad("has type " + JSON.stringify(type) + "; ki runs stdio and http (streamable HTTP) servers");
}

function config_key(name: string): string {
  const key = (process.env[name] ?? "").trim();
  delete process.env[name];
  return key;
}

function config_keys(kept: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.keys(VARS).map((name) => [name, ENV_KEYS[name] || kept[name] || ""]));
}

// dictation can run: a key, and a model set that keeps nothing if it must
export function voice_ready(): boolean {
  const stt = LISTS.stt ?? [];
  return KEYS.openrouter !== "" && VOICE !== "" && (!VOICE_ZDR || stt.length === 0 || stt.some((m) => m.id === VOICE && m.zdr === true));
}

export function config_reload(): void {
  const file = config_file();
  const made = config_make(file);
  const keys = config_keys(keys_read());
  OFFER.vendors = made.offer.vendors;
  OFFER.models = made.offer.models;
  OFFER.profiles = made.offer.profiles;
  for (const [id, name] of made.known) {
    PROFILE_NAMES.set(id, name);
  }
  OFFER.catalog = made.offer.catalog;
  ZDR = made.zdr;
  VOICE = made.voice;
  VOICE_ZDR = made.voice_zdr;
  COMPACTOR = made.compactor;
  COMPACTOR_WHY = made.compactor_why;
  COMPACTOR_CONTEXT = made.context;
  SUMMARY_BYTES = made.summary_bytes;
  SUMMARY_MAX_BYTES = made.summary_max_bytes;
  MEMORY_CONTEXT = made.memory_context;
  AFTER = made.after;
  HOPS = made.hops;
  THINKING = made.thinking;
  MCP_OFF = made.off;
  Object.assign(KEYS, keys);
  RELOAD++;
  RELOADED.forEach((f) => f());
}

// the lists read now (Catalog.ts), kept for a start with no network; the
// models gone from them off the user's models, picks and profiles
export function config_lists(now: Lists, gone: string[]): void {
  Object.assign(LISTS, now);
  write_whole(LISTS_PATH, JSON.stringify(LISTS) + "\n");
  if (gone.length > 0) {
    const file = config_file();
    const next = config_repair({ ...file, models: config_models(config_value(file, "models")).filter((m) => !gone.includes(m)).join() });
    try {
      config_make(next);
      write_whole(FILE_PATH, JSON.stringify(next, null, 2) + "\n", fs.existsSync(FILE_PATH) ? fs.statSync(FILE_PATH).mode & 0o777 : 0o600);
    } catch (err) {
      console.error("ki: " + gone.join(", ") + " left the lists of models, but config.json keeps naming them: " + err_why(err));
    }
  }
  try {
    config_reload();
  } catch (err) {
    console.error("ki: the lists of models changed, but " + err_why(err));
  }
}

// what names a model the user no longer has, or a profile no longer there,
// goes: from each profile and the compactor, which then falls back to its
// default (#229). While KI_PROFILES sets the profiles, config.json's,
// hidden by it, stay as they are, and compactor may name one of theirs
export function config_repair(file: Record<string, unknown>): Record<string, unknown> {
  const next = { ...file };
  const models = config_models(config_value(next, "models"));
  const has = (text: string) => models.includes(text.split(":")[1]?.trim() ?? "");
  if (process.env.KI_PROFILES === undefined) {
    if (Array.isArray(next.profiles)) {
      const kept = next.profiles.flatMap((p): ProfileEntry[] => {
        if (!rec(p) || typeof p.id !== "string" || !PROFILE_ID.test(p.id) || typeof p.name !== "string") {
          return [];
        }
        const list = items(p.models).filter((f): f is string => typeof f === "string").filter(has);
        return list.length > 0 ? [{ id: p.id, name: p.name, models: list }] : [];
      });
      if (kept.length > 0) {
        next.profiles = kept;
      } else {
        delete next.profiles;
      }
    } else {
      delete next.profiles;
    }
  }
  const set = config_profiles_set(next);
  const ids = new Set(Array.isArray(set) ? set.flatMap((p) => (rec(p) && typeof p.id === "string" && PROFILE_ID.test(p.id) ? [p.id] : [])) : []);
  const text = (config_str(next.compactor) ?? "").trim();
  const first = text.split(":")[0];
  const ok = (VENDORS as string[]).includes(first) ? has(text) : ids.has(first);
  if (text !== "" && !ok) {
    delete next.compactor;
  }
  return next;
}

function config_lists_read(): Lists {
  let got: unknown = null;
  try {
    got = JSON.parse(fs.readFileSync(LISTS_PATH, "utf8"));
  } catch {}
  if (!rec(got) || !rec(got.own) || !Array.isArray(got.router)) {
    return { own: {}, router: [], stt: [] };
  }
  const lists = got as Lists;
  if (Array.isArray(lists.own["openai-sub"])) {
    lists.own["openai-sub"] = lists.own["openai-sub"].map((m) => ({ ...m, ...Pick.codex_efforts(m.efforts, m.effort) }));
  }
  return lists;
}

function config_efforts_read(): Efforts {
  try {
    const got: unknown = JSON.parse(fs.readFileSync(EFFORTS_PATH, "utf8"));
    if (!rec(got)) {
      return {};
    }
    const out: Efforts = Object.create(null) as Efforts;
    for (const [k, v] of Object.entries(got)) {
      if (typeof v === "string" && v !== "") {
        out[k] = v;
      } else if (rec(v) && typeof v.effort === "string" && v.effort !== "") {
        out[k] = { effort: v.effort };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export type Snapshot = { file: string | null; keys: string | null; version: string };

export function config_snapshot(): Snapshot {
  const file = config_text(FILE_PATH);
  const keys = config_text(KEYS_PATH);
  const hash = crypto.createHash("sha256").update((file ?? "\u0001none") + "\0" + (keys ?? "\u0001none"));
  return { file, keys, version: hash.digest("hex").slice(0, 32) };
}

function keys_read(): Record<string, string> {
  return keys_of(config_text(KEYS_PATH));
}

export function keys_of(text: string | null): Record<string, string> {
  if (text === null) {
    return {};
  }
  const json = config_json(KEYS_PATH, text);
  const keys = rec(json) ? json : {};
  return Object.fromEntries(Object.entries(keys).flatMap(([name, key]) => (typeof key === "string" && key !== "" ? [[name, key]] : [])));
}

export function keys_text(keys: Record<string, string>): string | null {
  const kept = Object.fromEntries(Object.entries(keys).filter(([, key]) => key !== ""));
  return Object.keys(kept).length === 0 ? null : JSON.stringify(kept, null, 2) + "\n";
}
