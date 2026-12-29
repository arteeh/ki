import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Provider, SubProvider } from "./AskAI.ts";
import { err_code, err_why } from "./Err.ts";
import { get, list as items, rec, text_of } from "./Json.ts";
import { is_openrouter_url, is_sub, normalize_provider_url, Pick, STATIC_MODELS, SUB_PROVIDERS, type ApiProvider, type Efforts, type Fall, type Listed, type Lists, type Offer, type Pick as Picked, type Profile, type Stt, type TtsModel } from "./Pick.ts";
import { install_cmd } from "./Update.ts";
import { write_whole } from "./Write.ts";

export type Setting = { key: string; def: string; server_only: boolean };

export type ProfileEntry = { id: string; name: string; models: string[] };

export type From = "env" | "file" | "default";

type Made = {
  offer             : Offer;
  known             : Map<string, string>;
  api_providers     : ApiProvider[];
  openai_fast       : boolean;
  voice_provider    : string;
  voice             : string;
  voice_zdr         : boolean;
  tts_provider      : string;
  tts               : string;
  tts_voice         : string;
  tts_speed         : number;
  tts_zdr           : boolean;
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

export const LAYOUT     = DIR + "/layout";
export const LAYOUT_NOW = 53;

export const SHARE = process.platform === "win32" ? (process.env.LOCALAPPDATA ?? os.homedir() + "\\AppData\\Local") + "\\ki" : (process.env.XDG_DATA_HOME || os.homedir() + "/.local/share") + "/ki";
export const KEYS_PATH = DIR + "/keys.json";

export const OPENROUTER_ID = "openrouter-api";
const OPENROUTER_URL = "https://openrouter.ai/api/v1";
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export const SETTINGS: Setting[] = [
  { key: "providers",         def: "",                             server_only: false },
  { key: "models",            def: "",                             server_only: false },
  { key: "openai_fast",       def: "off",                          server_only: false },
  { key: "voice_provider",    def: "",                             server_only: false },
  { key: "voice",             def: "microsoft/mai-transcribe-2.5", server_only: false },
  { key: "voice_zdr",         def: "on",                           server_only: false },
  { key: "tts_provider",      def: "",                             server_only: false },
  { key: "tts",               def: "",                             server_only: false },
  { key: "tts_voice",         def: "",                             server_only: false },
  { key: "tts_speed",         def: "1",                            server_only: false },
  { key: "tts_zdr",           def: "off",                          server_only: false },
  { key: "compactor",         def: "",                             server_only: false },
  { key: "compactor_context", def: "4",                            server_only: true },
  { key: "summary_bytes",     def: "512",                          server_only: true },
  { key: "summary_max_bytes", def: "768",                          server_only: true },
  { key: "memory_context",    def: "128",                          server_only: true },
  { key: "hops",              def: "4",                            server_only: true },
  { key: "thinking",          def: "off",                          server_only: false },
  { key: "after",             def: "",                             server_only: true },
];

const NONE = "Not signed in and no API provider ready: sign in with `ki serve claude login` (or `ki serve chatgpt login`, `ki serve google login`) on the server, or configure an API provider in Settings";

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

function migrate_pick_file(file: string, lookup: (name: string) => string | undefined): void {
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
  if (rec(parsed.pick) && typeof parsed.pick.profile === "string") {
    const mapped = lookup(parsed.pick.profile);
    if (mapped !== undefined) {
      parsed.pick = { ...parsed.pick, profile: mapped };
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
    migrate_pick_file(path.join(agents, entry.name, "view.json"), lookup);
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

export function provider_id(taken: Set<string>): string {
  for (;;) {
    let id = "api-";
    while (id.length < 12) {
      for (const b of crypto.randomBytes(8)) {
        if (b < 252 && id.length < 12) {
          id += PROFILE_ALPHA[b % PROFILE_ALPHA.length];
        }
      }
    }
    if (!taken.has(id) && !is_sub(id)) {
      return id;
    }
  }
}

const FILE: Record<string, unknown> = config_migrate_profiles(config_file());

export const HARNESSES  = DIR + "/harnesses";
export const CLAUDE     = config_path(config_get("claude", ""));

const ENV_OPENROUTER_KEY = config_key("OPENROUTER_API_KEY");
let INIT_APIS: ApiProvider[] = [];
try {
  INIT_APIS = config_api_providers(FILE);
} catch {}
const KEYS: Record<string, string> = config_keys(keys_read(), INIT_APIS);

// static subscription model lists + in-memory API provider lists
export const LISTS: Lists = { own: STATIC_MODELS, api: Object.create(null) as Record<string, Listed[] | null>, stt: Object.create(null) as Record<string, Stt[] | null>, tts: Object.create(null) as Record<string, TtsModel[] | null> };
const EFFORTS_PATH = DIR + "/efforts.json";
const EFFORTS: Efforts = config_efforts_read();

let KEPT: string[] = [];

export const RELOADED = new Set<() => void>();
export let RELOAD = 0;

const SAID = new Set<string>();

export const PROFILE_NAMES = new Map<string, string>();

const MADE = config_start();
for (const [id, name] of MADE.known) {
  PROFILE_NAMES.set(id, name);
}

export const OFFER: Offer = MADE.offer;
export let API_PROVIDERS: ApiProvider[] = MADE.api_providers;
let OPENAI_FAST = MADE.openai_fast;

let FOLLOWED = config_usable().join();

let   VOICE_PROVIDER = MADE.voice_provider;
export let   VOICE          = MADE.voice;
export let   VOICE_ZDR      = MADE.voice_zdr;
let   TTS_PROVIDER   = MADE.tts_provider;
export let   TTS            = MADE.tts;
export let   TTS_VOICE      = MADE.tts_voice;
export let   TTS_SPEED      = MADE.tts_speed;
export let   TTS_ZDR        = MADE.tts_zdr;
export let   AFTER          = MADE.after;
export let   HOPS           = MADE.hops;
export let   THINKING       = MADE.thinking;

export let   COMPACTOR         = MADE.compactor;
export let   COMPACTOR_WHY     = MADE.compactor_why;
export let   COMPACTOR_CONTEXT = MADE.context;
export let   SUMMARY_BYTES     = MADE.summary_bytes;
export let   SUMMARY_MAX_BYTES = MADE.summary_max_bytes;
export let   MEMORY_CONTEXT    = MADE.memory_context;
export let   MCP_OFF           = MADE.off;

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

export function api_provider(id: Provider): ApiProvider | undefined {
  return API_PROVIDERS.find((p) => p.id === id);
}

export function is_openrouter_provider(id: Provider): boolean {
  const p = api_provider(id);
  return p !== undefined && is_openrouter_url(p.url);
}

export function provider_fast(id: Provider): boolean {
  if (id === "openai-sub") {
    return OPENAI_FAST;
  }
  const p = api_provider(id);
  return p !== undefined && is_openrouter_url(p.url) && p.fast === true;
}

export function has_env_openrouter_key(): boolean {
  return ENV_OPENROUTER_KEY !== "";
}

export function provider_key(id: Provider): string {
  return KEYS[id] ?? "";
}

export function all_provider_keys(): string[] {
  return Object.values(KEYS);
}

export function provider_key_from(id: Provider, kept: Record<string, string>, url?: string): From {
  const effective_url = url ?? api_provider(id)?.url;
  const is_or = id === OPENROUTER_ID && (effective_url === undefined || is_openrouter_url(effective_url));
  if (is_or && ENV_OPENROUTER_KEY !== "") {
    return "env";
  }
  if ((kept[id] ?? "") !== "" || (is_or && (kept.openrouter ?? "") !== "")) {
    return "file";
  }
  return "default";
}

export function provider_gen(id: Provider): string | null {
  const p = api_provider(id);
  if (p === undefined) {
    return null;
  }
  const key = provider_key(id);
  return p.url + "\0" + (key === "" ? "" : String(Bun.hash(key)));
}

export function provider_name(id: Provider): string {
  return api_provider(id)?.name ?? id;
}

function raw_providers_env(): string | undefined {
  return config_env_value("providers") ?? config_env_value("vendors");
}

function raw_providers_file(file: Record<string, unknown>): string | undefined {
  return config_str(file.providers) ?? config_str(file.vendors);
}

export function setting_from(file: Record<string, unknown>, key: string): From {
  if (key === "providers") {
    return raw_providers_env() !== undefined ? "env" : raw_providers_file(file) !== undefined ? "file" : "default";
  }
  return config_env_value(key) !== undefined ? "env" : file[key] !== undefined && file[key] !== null ? "file" : "default";
}

export function setting_env_name(key: string): string {
  if (key === "providers" && config_env_value("providers") === undefined && config_env_value("vendors") !== undefined) {
    return "KI_VENDORS";
  }
  return "KI_" + key.toUpperCase();
}

export function config_api_providers(file: Record<string, unknown>): ApiProvider[] {
  if (file.api_providers === undefined) {
    const raw_p = raw_providers_env() ?? raw_providers_file(file);
    const enabled = raw_p === undefined ? true : raw_p.split(",").map((s) => s.trim()).includes(OPENROUTER_ID);
    const zdr = (config_env_value("zdr") ?? config_str(file.zdr)) !== "off";
    const raw_m = config_env_value("models") ?? config_str(file.models);
    const models = raw_m === undefined ? [] : [...new Set(config_models(raw_m).filter((m) => m.includes("/")))];
    return [{ id: OPENROUTER_ID, name: "OpenRouter", url: OPENROUTER_URL, enabled, models, zdr }];
  }
  if (!Array.isArray(file.api_providers)) {
    throw new Error("config: api_providers must be an array");
  }
  const seen = new Set<string>();
  const out: ApiProvider[] = [];
  for (const raw of file.api_providers) {
    if (!rec(raw)) {
      throw new Error("config: each api_provider must be an object");
    }
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!PROVIDER_ID_RE.test(id) || is_sub(id) || PROFILE_ID.test(id)) {
      throw new Error("config: api_provider has invalid id " + JSON.stringify(raw.id));
    }
    if (seen.has(id)) {
      throw new Error("config: duplicate api_provider id " + JSON.stringify(id));
    }
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (name === "" || name.length > 60 || /[\x00-\x1f\x7f]/.test(name)) {
      throw new Error("config: api_provider " + JSON.stringify(id) + " needs a name of 1 to 60 characters");
    }
    const url = typeof raw.url === "string" ? normalize_provider_url(raw.url) : null;
    if (url === null) {
      throw new Error("config: api_provider " + JSON.stringify(name) + " has invalid url " + JSON.stringify(raw.url));
    }
    const enabled = raw.enabled === undefined ? true : Boolean(raw.enabled);
    if (raw.models !== undefined && (!Array.isArray(raw.models) || raw.models.some((m) => typeof m !== "string"))) {
      throw new Error("config: api_provider " + JSON.stringify(name) + " models must be strings");
    }
    const models = [...new Set(items(raw.models).map((m) => String(m).trim()).filter((m) => m !== ""))];
    const openrouter = is_openrouter_url(url);
    const zdr = openrouter ? (raw.zdr === undefined ? true : Boolean(raw.zdr)) : undefined;
    const fast = openrouter && raw.fast === true ? true : undefined;
    seen.add(id);
    out.push({ id, name, url, enabled, models, ...(zdr === undefined ? {} : { zdr }), ...(fast === undefined ? {} : { fast }) });
  }
  return out;
}

function default_api_provider(providers: ApiProvider[]): ApiProvider | null {
  return providers.find((p) => p.id === OPENROUTER_ID) ?? providers.find((p) => is_openrouter_url(p.url)) ?? providers[0] ?? null;
}

export function config_voice_provider(providers: ApiProvider[] = API_PROVIDERS, raw: string = VOICE_PROVIDER): ApiProvider | null {
  const id = raw.trim();
  const hit = id !== "" ? (providers.find((p) => p.id === id) ?? null) : default_api_provider(providers);
  return hit !== null && hit.enabled ? hit : null;
}

export function config_tts_provider(providers: ApiProvider[] = API_PROVIDERS, raw: string = TTS_PROVIDER): ApiProvider | null {
  return config_voice_provider(providers, raw);
}

export function config_value(file: Record<string, unknown>, key: string): string {
  if (key === "providers") {
    return raw_providers_env() ?? raw_providers_file(file) ?? config_default(file, "providers");
  }
  if (key === "models") {
    const raw = config_env_value("models") ?? config_str(file.models);
    if (raw !== undefined) {
      return file.api_providers === undefined ? config_models(raw).filter((m) => !m.includes("/")).join(",") : raw;
    }
    return config_default(file, "models");
  }
  return config_env_value(key) ?? config_str(file[key]) ?? config_default(file, key);
}

export function config_default(file: Record<string, unknown>, key: string): string {
  const def = SETTINGS.find((s) => s.key === key)?.def ?? "";
  if (key === "models") {
    return config_default_models(file);
  }
  if (key === "providers") {
    return config_default_providers(file, config_usable(file));
  }
  if (key === "voice_provider" || key === "tts_provider") {
    return config_voice_provider(config_api_providers(file), "")?.id ?? "";
  }
  if (key === "voice") {
    const vp = config_voice_provider(config_api_providers(file), config_env_value("voice_provider") ?? config_str(file.voice_provider) ?? "");
    return vp !== null && is_openrouter_url(vp.url) ? def : "";
  }
  if (key === "compactor") {
    return config_default_compactor(file, def, config_usable(file));
  }
  return def;
}

function config_default_providers(file: Record<string, unknown>, usable: Provider[]): string {
  const sub_usable = usable.filter(is_sub);
  const named = config_named_subs(file).filter((v) => !sub_usable.includes(v));
  return [...sub_usable, ...named].join();
}

function config_default_compactor(file: Record<string, unknown>, def: string, usable: Provider[]): string {
  const apis = config_api_providers(file);
  const sub_on = config_sub_providers(config_value(file, "providers"), apis);
  const sub_models = config_models(config_value(file, "models"));
  const catalog = Pick.build(LISTS, sub_models, sub_on, apis);
  const offered: Provider[] = [...sub_on, ...apis.filter((p) => p.enabled).map((p) => p.id)];
  const order = [...usable, ...offered.filter((v) => !usable.includes(v))].filter((v) => offered.includes(v));
  const provider = order.find((v) => (catalog[v] ?? []).length > 0);
  const model = provider === undefined ? undefined : catalog[provider]?.[0];
  if (provider === undefined || model === undefined) {
    return def;
  }
  const known = is_sub(provider) ? sub_models : apis.find((p) => p.id === provider)?.models;
  return Pick.format(provider, model.label, model.effort, known);
}

function config_default_models(file: Record<string, unknown>): string {
  const usable = config_usable(file).filter(is_sub);
  const named = config_named_subs(file);
  return [...new Set(SUB_PROVIDERS.filter((v) => usable.includes(v) || named.includes(v)).flatMap((v) => LISTS.own[v] ?? []).map((m) => m.label))].join();
}

function config_models(text: string): string[] {
  return text.split(",").map((m) => m.trim()).filter((m) => m !== "");
}

function config_named_subs(file: Record<string, unknown>): SubProvider[] {
  const set = [config_env_value("compactor") ?? config_str(file.compactor) ?? ""];
  const profiles = config_profiles_set(file);
  const lists = Array.isArray(profiles) ? profiles.map((p) => (rec(p) ? p.models : [])) : [];
  const falls = lists.flatMap((list: unknown) => (Array.isArray(list) ? list.map(String) : []));
  const named = [...set, ...falls].map((text) => {
    const i = text.indexOf(":");
    return (i < 0 ? text : text.slice(0, i)).trim();
  });
  return SUB_PROVIDERS.filter((v) => named.includes(v) || KEPT.includes(v));
}

export function config_keep(providers: string[]): void {
  if (providers.join() === KEPT.join()) {
    return;
  }
  KEPT = providers;
  try {
    config_reload();
  } catch (err) {
    console.error("ki: " + (err instanceof Error ? err.message : String(err)));
  }
}

export function config_usable(file?: Record<string, unknown>): Provider[] {
  const field = (p: string, ...keys: string[]): unknown => {
    let at: unknown;
    try {
      at = JSON.parse(fs.readFileSync(p, "utf8"));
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
  const out: Provider[] = [];
  if (claude) out.push("claude-sub");
  if (chatgpt) out.push("openai-sub");
  if (google) out.push("google-sub");
  const apis = file === undefined ? API_PROVIDERS : config_api_providers(file);
  for (const p of apis) {
    if (p.enabled && (!is_openrouter_url(p.url) || provider_key(p.id) !== "")) {
      out.push(p.id);
    }
  }
  return out;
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

function config_path(p: string): string {
  return p.startsWith("~/") ? os.homedir() + p.slice(1) : p;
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

function config_start(): Made {
  try {
    return config_make(FILE);
  } catch (err) {
    const older = config_older();
    throw older === null ? err : new Error(err_why(err) + ". " + older);
  }
}

export function config_older(): string | null {
  const old = fs.existsSync(DIR + "/users") || fs.existsSync(DIR + "/chat");
  const agents = fs.existsSync(DIR + "/agents");
  const layout = Number((fs.existsSync(LAYOUT) ? fs.readFileSync(LAYOUT, "utf8") : "").trim()) || 0;
  const due = (old && !agents) || (agents && layout < LAYOUT_NOW) || fs.existsSync(DIR + "/.migrating");
  return due ? DIR + " holds an older ki's data, not yet (or not all) moved to this version's layout: run the installer (" + install_cmd(process.platform === "win32") + ") with no ki server running, then start again" : null;
}

function known_models_map(sub_models: string[], apis: ApiProvider[]): Map<Provider, string[]> {
  const m = new Map<Provider, string[]>();
  for (const v of SUB_PROVIDERS) {
    m.set(v, sub_models);
  }
  for (const p of apis) {
    m.set(p.id, p.models);
  }
  return m;
}

export function config_make(file: Record<string, unknown>): Made {
  const api_providers = config_api_providers(file);
  const sub_providers = config_sub_providers(config_value(file, "providers"), api_providers);
  const sub_models = config_models(config_value(file, "models"));
  const providers: Provider[] = [...sub_providers, ...api_providers.filter((p) => p.enabled).map((p) => p.id)];
  const provider_names: Record<Provider, string> = Object.fromEntries(api_providers.map((p) => [p.id, p.name]));
  const catalog = Pick.build(LISTS, sub_models, sub_providers, api_providers);
  const offer: Offer = { providers, provider_names, catalog, efforts: EFFORTS };
  const all_apis_on = api_providers.map((p) => ({ ...p, enabled: true, zdr: false }));
  const full = Pick.build(LISTS, sub_models, [...SUB_PROVIDERS], all_apis_on);
  const configured = known_models_map(sub_models, api_providers);
  const { active, known } = config_profiles(file, offer, full, configured);
  offer.profiles = active;
  const comp_env = config_env_value("compactor");
  const comp = config_compactor(comp_env ?? config_str(file.compactor) ?? config_default(file, "compactor"), offer, known, configured, api_providers, comp_env !== undefined);
  const summary_bytes = config_int("summary_bytes", config_value(file, "summary_bytes"), 128, 4096);
  const summary_max_bytes = config_int("summary_max_bytes", config_value(file, "summary_max_bytes"), 128, 8192);
  if (summary_max_bytes < summary_bytes) {
    throw new Error("config: summary_max_bytes must be at least summary_bytes (" + summary_bytes + "), not " + summary_max_bytes);
  }
  const voice_provider = config_value(file, "voice_provider").trim();
  const voice = config_value(file, "voice").trim();
  return {
    offer,
    known,
    api_providers,
    openai_fast       : config_value(file, "openai_fast") === "on",
    voice_provider,
    voice,
    voice_zdr         : config_value(file, "voice_zdr") !== "off",
    tts_provider      : config_value(file, "tts_provider").trim(),
    tts               : config_value(file, "tts").trim(),
    tts_voice         : config_value(file, "tts_voice").trim(),
    tts_speed         : tts_speed_clamp(config_value(file, "tts_speed")),
    tts_zdr           : config_value(file, "tts_zdr") === "on",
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

function config_compactor(text: string, offer: Offer, known: Map<string, string>, configured: Map<Provider, string[]>, apis: ApiProvider[], from_env = false): { pick: Pick; why: string | null } {
  const empty: Pick = { provider: offer.providers[0] ?? SUB_PROVIDERS[0], model: "", effort: "" };
  if (text === "") {
    return { pick: empty, why: null };
  }
  const first_colon = text.indexOf(":");
  const head = first_colon < 0 ? text : text.slice(0, first_colon);
  const is_provider = configured.has(head);
  if (!is_provider) {
    const pp = Pick.parse_profile(text);
    if (pp !== null) {
      const by_id = known.get(pp.id);
      const hit: [string, string] | undefined = by_id !== undefined ? [pp.id, by_id]
        : from_env ? [...known].find(([, name]) => name === pp.id || name === pp.id.trim()) : undefined;
      if (hit !== undefined) {
        const [id, name] = hit;
        const norm = pp.effort === undefined ? id : id + ":" + pp.effort;
        const exact = Pick.profile_read(norm, offer);
        if (exact !== null) {
          return { pick: exact, why: null };
        }
        const mended = Pick.profile(id, offer, pp.effort ?? "medium");
        if (mended !== null) {
          config_said("ki: config compactor " + text + " isn't offered as it is: it runs as " + Pick.label(mended));
          return { pick: mended, why: null };
        }
        return { pick: { ...empty, profile: id }, why: "Compactor profile " + JSON.stringify(name) + " has no available models: re-enable a provider or pick another in Settings" };
      }
    }
    throw new Error("config: compactor is no provider:model[:effort] or profile" + (from_env ? " (ID or name)" : "") + " offered here: " + text);
  }
  const parsed = Pick.parse(text, configured.get(head));
  if (parsed === null) {
    throw new Error("config: compactor is no provider:model[:effort] or profile offered here: " + text);
  }
  const { provider, model, effort = "" } = parsed;
  const pick = Pick.read({ provider, model, effort }, offer);
  if (pick !== null) {
    return { pick, why: null };
  }
  const mended = Pick.mend({ provider, model, effort }, offer);
  if (mended !== null) {
    config_said("ki: config compactor " + text + " isn't offered as it is: it runs as " + Pick.label(mended));
    return { pick: mended, why: null };
  }
  const api = apis.find((p) => p.id === provider);
  const offered = is_sub(provider)
    ? Pick.model(Pick.build(LISTS, [model], [provider], []), provider, model) !== undefined
    : api !== undefined && Pick.model(Pick.build(LISTS, [], [], [{ ...api, enabled: true, models: [model], zdr: false }]), provider, model) !== undefined;
  const in_configured = (configured.get(provider) ?? []).includes(model);
  const why = !offer.providers.includes(provider)
    ? (api?.name ?? provider) + " is disabled"
    : !offered
      ? "not offered by " + (api?.name ?? provider)
      : !in_configured
        ? "not in configured models"
        : "no Zero Data Retention";
  return { pick: { provider, model: "", effort: "" }, why: "Compactor model " + (api?.name ?? provider) + ":" + model + " is unavailable (" + why + "): re-enable it or pick another in Settings" };
}

function config_said(text: string): void {
  if (!SAID.has(text)) {
    SAID.add(text);
    console.error(text);
  }
}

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

function config_profiles(file: Record<string, unknown>, offer: Offer, full: Offer["catalog"], configured: Map<Provider, string[]>): { active: Profile[]; known: Map<string, string> } {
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
      const fall = config_fall(name, f.trim(), offer, full, configured);
      return fall === null ? [] : [fall];
    });
    if (falls.length > 0) {
      active.push({ id, name, falls });
    }
  }
  return { active, known };
}

function config_fall(name: string, f: string, offer: Offer, full: Offer["catalog"], configured: Map<Provider, string[]>): Fall | null {
  const first_colon = f.indexOf(":");
  const head = first_colon < 0 ? "" : f.slice(0, first_colon).trim();
  const known = configured.get(head);
  const parsed = Pick.parse(f, known);
  if (parsed === null || known === undefined) {
    throw new Error("config: profile " + JSON.stringify(name) + " has no provider:model[:effort] offered here: " + f);
  }
  const { provider, model: label, effort } = parsed;
  const in_models = known.includes(label);
  const model = in_models && offer.providers.includes(provider) ? Pick.model(offer.catalog, provider, label) : undefined;
  if (model === undefined) {
    if (!in_models) {
      config_said("ki: config profile " + JSON.stringify(name) + "'s " + f + " isn't in configured models: skipped");
    } else if (Pick.model(full, provider, label) === undefined) {
      config_said("ki: config profile " + JSON.stringify(name) + "'s " + f + " isn't offered by " + provider + ": skipped");
    }
    return null;
  }
  const pin_effort = effort === undefined ? undefined : Pick.take(model, effort);
  const bad_effort = effort !== undefined && pin_effort === null;
  if (bad_effort) {
    config_said("ki: config profile " + JSON.stringify(name) + "'s " + f + " isn't offered as it is: it runs at " + label + "'s own effort");
  }
  return {
    provider,
    model,
    ...(pin_effort !== null && pin_effort !== undefined ? { effort: pin_effort } : {}),
  };
}

function config_sub_providers(text: string, apis: ApiProvider[]): SubProvider[] {
  const api_ids = new Set([OPENROUTER_ID, ...apis.map((p) => p.id)]);
  const list = text.split(",").map((v) => v.trim()).filter((v) => v !== "");
  const bad = list.find((v) => !is_sub(v) && !api_ids.has(v));
  if (bad !== undefined) {
    throw new Error("config: providers can't offer " + bad);
  }
  return [...new Set(list.filter(is_sub))];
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

function config_keys(kept: Record<string, string>, apis: ApiProvider[]): Record<string, string> {
  const out: Record<string, string> = { ...kept };
  const or_prov = apis.find((p) => p.id === OPENROUTER_ID);
  const or_is_or = or_prov !== undefined && is_openrouter_url(or_prov.url);
  if (or_is_or) {
    if ((out[OPENROUTER_ID] ?? "") === "" && (kept.openrouter ?? "") !== "") {
      out[OPENROUTER_ID] = kept.openrouter;
    }
    if (ENV_OPENROUTER_KEY !== "") {
      out[OPENROUTER_ID] = ENV_OPENROUTER_KEY;
    }
  } else {
    delete out.openrouter;
  }
  return out;
}

export function voice_ready(): boolean {
  const prov = config_voice_provider();
  if (prov === null || VOICE === "") {
    return false;
  }
  if (is_openrouter_url(prov.url)) {
    if (provider_key(prov.id) === "") {
      return false;
    }
    const stt = LISTS.stt[prov.id] ?? null;
    if (stt === null) {
      return true;
    }
    const hit = stt.find((m) => m.id === VOICE);
    return hit !== undefined && (!VOICE_ZDR || hit.zdr === true);
  }
  return true;
}

export function tts_ready(): boolean {
  const prov = config_tts_provider();
  if (prov === null || TTS === "") {
    return false;
  }
  if (is_openrouter_url(prov.url)) {
    if (provider_key(prov.id) === "") {
      return false;
    }
    const list = LISTS.tts[prov.id] ?? null;
    if (list === null) {
      return true;
    }
    const hit = list.find((m) => m.id === TTS);
    return hit !== undefined && (!TTS_ZDR || hit.zdr === true);
  }
  return true;
}

export function tts_format(prov: ApiProvider, model: string): string {
  if (is_openrouter_url(prov.url)) {
    const hit = LISTS.tts[prov.id]?.find((m) => m.id === model);
    if (hit !== undefined && hit.formats.length > 0) {
      if (hit.formats.includes("mp3")) return "mp3";
      if (hit.formats.includes("wav")) return "wav";
      return hit.formats[0];
    }
  }
  return "mp3";
}

export function tts_max_chars(prov: ApiProvider, model: string): number {
  if (is_openrouter_url(prov.url)) {
    const hit = LISTS.tts[prov.id]?.find((m) => m.id === model);
    if (hit !== undefined && hit.max_chars > 0) {
      return hit.max_chars;
    }
  }
  return 4000;
}

export function tts_max_chars_active(): number {
  const prov = config_tts_provider();
  return prov === null || TTS === "" ? 4000 : tts_max_chars(prov, TTS);
}

function tts_speed_clamp(raw: string): number {
  const n = Number(raw.trim());
  if (!Number.isFinite(n)) {
    return 1;
  }
  const clamped = Math.min(2, Math.max(0.5, n));
  return Math.round(clamped * 4) / 4;
}

export function tts_speed_parse(raw: unknown): number | null | "invalid" {
  if (raw === null || raw === "") {
    return null;
  }
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw.trim()) : Number.NaN;
  if (!Number.isFinite(n) || n < 0.5 || n > 2 || Math.abs(Math.round(n * 4) - n * 4) > 1e-9) {
    return "invalid";
  }
  return Math.round(n * 4) / 4;
}

export function tts_fingerprint(voice_override?: string): string {
  const prov = config_tts_provider();
  const ready = tts_ready();
  const fmt = prov === null || TTS === "" ? "" : tts_format(prov, TTS);
  const voice = (voice_override !== undefined && voice_override.trim() !== "" ? voice_override : TTS_VOICE).trim();
  const raw = JSON.stringify([ready ? 1 : 0, prov?.id ?? "", prov?.url ?? "", TTS, voice, fmt, TTS_ZDR ? 1 : 0, tts_max_chars_active()]);
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

export function config_reload(): void {
  const file = config_file();
  const keys = config_keys(keys_read(), config_api_providers(file));
  for (const k of Object.keys(KEYS)) {
    delete KEYS[k];
  }
  Object.assign(KEYS, keys);
  const made = config_make(file);
  OFFER.providers = made.offer.providers;
  OFFER.provider_names = made.offer.provider_names;
  OFFER.profiles = made.offer.profiles;
  for (const [id, name] of made.known) {
    PROFILE_NAMES.set(id, name);
  }
  OFFER.catalog = made.offer.catalog;
  API_PROVIDERS = made.api_providers;
  OPENAI_FAST = made.openai_fast;
  VOICE_PROVIDER = made.voice_provider;
  VOICE = made.voice;
  VOICE_ZDR = made.voice_zdr;
  TTS_PROVIDER = made.tts_provider;
  TTS = made.tts;
  TTS_VOICE = made.tts_voice;
  TTS_SPEED = made.tts_speed;
  TTS_ZDR = made.tts_zdr;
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
  FOLLOWED = config_usable().join();
  RELOAD++;
  RELOADED.forEach((f) => f());
}

export function config_provider_models(id: Provider, got: { models: Listed[]; stt?: Stt[]; tts?: TtsModel[] }, expected_gen?: string | null): boolean {
  if (expected_gen !== undefined && provider_gen(id) !== expected_gen) {
    return false;
  }
  LISTS.api[id] = got.models;
  if (got.stt !== undefined) {
    LISTS.stt[id] = got.stt;
  } else {
    delete LISTS.stt[id];
  }
  if (got.tts !== undefined) {
    LISTS.tts[id] = got.tts;
  } else {
    delete LISTS.tts[id];
  }
  try {
    config_reload();
  } catch (err) {
    console.error("ki: provider models changed, but " + err_why(err));
  }
  return true;
}

export function config_clear_provider_lists(id: Provider): void {
  delete LISTS.api[id];
  delete LISTS.stt[id];
  delete LISTS.tts[id];
}

export function config_effort_used(pick: Picked): void {
  const key = pick.provider + ":" + pick.model;
  const prev = EFFORTS[key];
  if (pick.profile !== undefined || pick.effort === "" || (typeof prev === "object" && prev !== null && prev.effort === pick.effort)) {
    return;
  }
  EFFORTS[key] = { effort: pick.effort };
  write_whole(EFFORTS_PATH, JSON.stringify(EFFORTS, null, 2) + "\n");
}

export function config_repair(file: Record<string, unknown>, repair_models = true, repair_profiles = repair_models, deleted_id?: string, prev_apis?: ApiProvider[]): Record<string, unknown> {
  const next = { ...file };
  const apis = config_api_providers(next);
  const sub_models = config_models(config_value(next, "models"));
  const configured = known_models_map(sub_models, apis);
  const has = (text: string): boolean => {
    const i = text.indexOf(":");
    if (i <= 0) return false;
    const p = text.slice(0, i).trim();
    const list = configured.get(p);
    if (list === undefined) return false;
    const parsed = Pick.parse(text, list);
    return parsed !== null && list.includes(parsed.model);
  };
  if (repair_profiles && process.env.KI_PROFILES === undefined) {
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
  if (text !== "") {
    const i = text.indexOf(":");
    const head = i < 0 ? text : text.slice(0, i);
    const is_prov = configured.has(head);
    const ok = is_prov ? (!repair_models || has(text)) : ids.has(head);
    if (!ok) {
      delete next.compactor;
    }
  }
  const prev_def = prev_apis === undefined ? null : default_api_provider(prev_apis);
  const vp = (config_str(next.voice_provider) ?? "").trim();
  if ((vp !== "" && !apis.some((p) => p.id === vp)) || (vp === "" && deleted_id !== undefined && prev_def?.id === deleted_id)) {
    delete next.voice_provider;
    delete next.voice;
  }
  const tp = (config_str(next.tts_provider) ?? "").trim();
  if ((tp !== "" && !apis.some((p) => p.id === tp)) || (tp === "" && deleted_id !== undefined && prev_def?.id === deleted_id)) {
    delete next.tts_provider;
    delete next.tts;
    delete next.tts_voice;
  }
  return next;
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
        out[k] = Pick.normalize_effort(v);
      } else if (rec(v) && typeof v.effort === "string" && v.effort !== "") {
        out[k] = { effort: Pick.normalize_effort(v.effort) };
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
