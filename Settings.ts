import * as fs from "node:fs";
import type { Provider } from "./AskAI.ts";
import { Catalog } from "./Catalog.ts";
import * as config from "./Config.ts";
import { err_code, err_why, read_bytes } from "./Err.ts";
import { get, rec } from "./Json.ts";
import { is_openrouter_url, is_sub, normalize_provider_url, Pick, SUB_PROVIDERS, type ApiProvider, type Lists } from "./Pick.ts";
import { VERSION } from "./Update.ts";
import { write_whole } from "./Write.ts";

export type Row = {
  key     : string;
  value   : string;
  def     : string;
  from    : config.From;
  env     : string;
  web     : boolean;
};

export type ApiProviderView = ApiProvider & {
  openrouter : boolean;
  has_key    : boolean;
  key_tail   : string;
  key_from   : config.From;
  key_env?   : string;
};

export type Page = {
  version       : string;
  ki            : string;
  settings      : Row[];
  api_providers : ApiProviderView[];
  profiles      : config.ProfileEntry[];
  profiles_env  : boolean;
  error         : string | null;
  none          : string | null;
  lists         : Lists;
  usable        : Provider[];
};

type Out = { status: number; body: object; saved: string[]; wrote: boolean };

const BODY  = 2 ** 16;
const VALUE = 4096;
const KEY   = 16384;

const PROFILES = 50;
const RANKS    = 20;
const NAME     = 60;
const API_MAX  = 50;
const MODELS_MAX = 200;

const TAIL = 4;
const MASK = 20;

function provider_view(p: ApiProvider, keys: Record<string, string>): ApiProviderView {
  const openrouter = is_openrouter_url(p.url);
  const from = config.provider_key_from(p.id, keys, p.url);
  const raw_key = from === "env" ? config.provider_key(p.id) : (keys[p.id] ?? (p.id === config.OPENROUTER_ID && openrouter ? keys.openrouter ?? "" : ""));
  return {
    ...p,
    openrouter,
    has_key    : raw_key !== "",
    key_tail   : Settings.tail(raw_key),
    key_from   : from,
    ...(p.id === config.OPENROUTER_ID && openrouter ? { key_env: "OPENROUTER_API_KEY" } : {}),
  };
}

function same_origin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function write_config_and_keys(file: Record<string, unknown>, keys: Record<string, string> | null, prev_keys_text: string | null = null): void {
  const mode = fs.existsSync(config.FILE_PATH) ? fs.statSync(config.FILE_PATH).mode & 0o777 : 0o600;
  if (keys !== null) {
    const out = config.keys_text(keys);
    if (out === null) {
      fs.rmSync(config.KEYS_PATH, { force: true });
    } else {
      write_whole(config.KEYS_PATH, out, 0o600);
    }
  }
  try {
    write_whole(config.FILE_PATH, JSON.stringify(file, null, 2) + "\n", mode);
  } catch (err) {
    if (keys !== null) {
      try {
        if (prev_keys_text === null) {
          fs.rmSync(config.KEYS_PATH, { force: true });
        } else {
          write_whole(config.KEYS_PATH, prev_keys_text, 0o600);
        }
      } catch {}
    }
    throw err;
  }
}

function list_str(x: unknown): string[] {
  if (Array.isArray(x)) {
    return x.map((v) => String(v).trim()).filter((v) => v !== "");
  }
  if (typeof x === "string") {
    return x.split(",").map((v) => v.trim()).filter((v) => v !== "");
  }
  return [];
}

// materialize migrated Ki 58 fields onto config.json when writing api_providers
function materialize_api(file: Record<string, unknown>, apis: ApiProvider[], orig: Record<string, unknown> = file, changed: Set<string> = new Set()): Record<string, unknown> {
  const next: Record<string, unknown> = { ...file, api_providers: apis };
  if (orig.api_providers === undefined) {
    if (!changed.has("models") && next.models !== undefined) {
      next.models = list_str(next.models).filter((m) => !m.includes("/")).join(",");
    }
    if (!changed.has("providers") && (orig.providers !== undefined || orig.vendors !== undefined)) {
      const raw = orig.providers !== undefined ? orig.providers : orig.vendors;
      next.providers = list_str(raw).filter(is_sub).join(",");
    }
    delete next.vendors;
    delete next.zdr;
  }
  return next;
}

async function read_json_body(req: Request): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  if (!(req.headers.get("content-type") ?? "").startsWith("application/json")) {
    return { ok: false, status: 415, error: "Request body must be JSON." };
  }
  const bytes = await read_bytes(req.body, req.headers.get("content-length"), BODY);
  if (bytes === null) {
    return { ok: false, status: 413, error: "Too large." };
  }
  const text = new TextDecoder().decode(bytes);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON." };
  }
  if (!rec(body)) {
    return { ok: false, status: 400, error: "Expected a JSON object." };
  }
  return { ok: true, body };
}

export namespace Settings {

  export function page(): Page {
    let file: Record<string, unknown> = {};
    let keys: Record<string, string> = {};
    let error: string | null = null;
    let snap: config.Snapshot = { file: null, keys: null, version: "" };
    try {
      snap = config.config_snapshot();
      file = config.config_file_of(snap.file);
    } catch (err) {
      error = "config.json can't be read (" + err_why(err).replace(/^config: (config\.json )?/, "") + "): fix it on the server; nothing can be saved here till then.";
    }
    try {
      keys = config.keys_of(snap.keys);
    } catch {
      error ??= "keys.json can't be read: fix it on the server (or remove it); nothing can be saved here till then.";
    }
    let apis: ApiProvider[] = [];
    try {
      apis = config.config_api_providers(file);
    } catch (err) {
      error ??= err_why(err);
    }
    const settings = config.SETTINGS.map((s): Row => {
      const env = config.setting_env_name(s.key);
      const from = config.setting_from(file, s.key);
      const value = config.config_value(file, s.key);
      return { key: s.key, value, def: config.config_default(file, s.key), from, env, web: !s.server_only };
    });
    const profiles = Settings.shown(config.config_profiles_set(file));
    return {
      version       : snap.version,
      ki            : VERSION,
      settings,
      api_providers : apis.map((p) => provider_view(p, keys)),
      profiles,
      profiles_env  : process.env.KI_PROFILES !== undefined,
      error,
      none          : config.config_none(),
      lists         : config.LISTS,
      usable        : config.config_usable(file),
    };
  }

  export function shown(x: unknown): config.ProfileEntry[] {
    if (!Array.isArray(x)) {
      return [];
    }
    return x.flatMap((p) => {
      if (!rec(p) || typeof p.id !== "string" || !config.PROFILE_ID.test(p.id) || typeof p.name !== "string" || !Array.isArray(p.models)) {
        return [];
      }
      return [{ id: p.id, name: p.name.trim(), models: p.models.filter((m): m is string => typeof m === "string").map((m) => m.trim()) }];
    });
  }

  export function tail(key: string): string {
    const plain = key.replace(/[^A-Za-z0-9]/g, "");
    return plain.length >= MASK ? plain.slice(-TAIL) : "";
  }

  export async function save(req: Request): Promise<Out> {
    const refuse = (status: number, error: string, key?: string): Out => ({ status, body: { error, key }, saved: [], wrote: false });
    const parsed = await read_json_body(req);
    if (!parsed.ok) {
      return refuse(parsed.status, parsed.error);
    }
    const body = parsed.body;
    const version = get(body, "version");
    const settings = get(body, "set");
    const profiles = get(body, "profiles");
    if (typeof version !== "string" || (settings !== undefined && !rec(settings))) {
      return refuse(400, "Wrong settings format.");
    }
    let snap: config.Snapshot;
    let file: Record<string, unknown>;
    try {
      snap = config.config_snapshot();
      file = config.config_file_of(snap.file);
    } catch (err) {
      return refuse(500, "Can't read config.json: " + err_why(err));
    }
    if (snap.version !== version) {
      return { status: 409, body: { error: "Settings changed elsewhere; reloaded.", page: Settings.page() }, saved: [], wrote: false };
    }
    let next: Record<string, unknown> = { ...file };
    const saved: string[] = [];
    const changed = new Set<string>();
    const web = new Set(config.SETTINGS.filter((s) => !s.server_only).map((s) => s.key));
    const saved_profiles = Settings.shown(file.profiles);
    const apis = config.config_api_providers(file);
    for (const [raw_key, raw] of Object.entries(Settings.record(settings))) {
      const key = raw_key === "vendors" ? "providers" : raw_key;
      if (!web.has(key)) {
        return refuse(400, "Setting " + key + " can't be changed here.", key);
      }
      if (config.setting_from(file, key) === "env") {
        return refuse(400, key + " is set by " + config.setting_env_name(key) + " on the server.", key);
      }
      if (key === "tts_speed") {
        const parsed = config.tts_speed_parse(raw);
        if (parsed === "invalid") {
          return refuse(400, "TTS speed must be between 0.5 and 2 in 0.25 steps.", key);
        }
        if (parsed === null) {
          delete next[key];
        } else {
          next[key] = String(parsed);
        }
      } else if (raw === null) {
        delete next[key];
        if (key === "providers") {
          delete next.vendors;
        }
      } else if (typeof raw === "string" && raw.length <= VALUE && !/[\x00-\x1f\x7f]/.test(raw)) {
        if ((key === "voice_provider" || key === "tts_provider") && raw.trim() !== "" && !apis.some((p) => p.id === raw.trim())) {
          return refuse(400, key === "voice_provider" ? "Unknown STT provider." : "Unknown TTS provider.", key);
        }
        next[key] = raw;
        if (key === "providers") {
          delete next.vendors;
        }
      } else {
        return refuse(400, "Wrong value for " + key + ".", key);
      }
      saved.push(key);
      changed.add(key);
    }
    if (profiles !== undefined) {
      if (process.env.KI_PROFILES !== undefined) {
        return refuse(400, "profiles is set by KI_PROFILES on the server.", "profiles");
      }
      const checked = Settings.profiles(profiles, saved_profiles);
      if (typeof checked === "string") {
        return refuse(400, checked, "profiles");
      }
      if (checked.length === 0) {
        delete next.profiles;
      } else {
        next.profiles = checked;
      }
      saved.push("profiles");
      changed.add("profiles");
    }
    if (saved.length > 0 && file.api_providers === undefined) {
      next = materialize_api(next, apis, file, changed);
    }
    if (changed.has("models") || changed.has("profiles")) {
      next = config.config_repair(next, changed.has("models"), changed.has("models"));
    }
    const bad = Settings.check(next, changed, saved_profiles);
    if (bad !== null) {
      return refuse(400, bad.error, bad.key);
    }
    if (saved.length === 0) {
      return { status: 200, body: Settings.page(), saved: [], wrote: false };
    }
    try {
      write_config_and_keys(next, null);
    } catch (err) {
      return refuse(500, "Couldn't write settings: " + (err_code(err) ?? err_why(err)));
    }
    config.config_reload();
    return { status: 200, body: Settings.page(), saved, wrote: true };
  }

  export async function provider_test(req: Request): Promise<Out> {
    const refuse = (status: number, error: string): Out => ({ status, body: { ok: false, error }, saved: [], wrote: false });
    const parsed = await read_json_body(req);
    if (!parsed.ok) {
      return refuse(parsed.status, parsed.error);
    }
    const id = typeof parsed.body.id === "string" ? parsed.body.id.trim() : "";
    const raw_url = typeof parsed.body.url === "string" ? parsed.body.url.trim() : "";
    const raw_key = typeof parsed.body.key === "string" ? parsed.body.key.trim() : "";
    const url = normalize_provider_url(raw_url);
    if (url === null) {
      return refuse(400, "Enter a valid http:// or https:// URL.");
    }
    let key = raw_key;
    if (key === "" && id !== "") {
      const existing = config.api_provider(id);
      if (existing !== undefined) {
        const stored = config.provider_key(id);
        if (stored !== "") {
          if (!same_origin(url, existing.url)) {
            return refuse(400, "Enter the API key to test a different host.");
          }
          key = stored;
        }
      }
    }
    const result = await Catalog.test(url, key);
    return { status: 200, body: result, saved: [], wrote: false };
  }

  export async function provider_create(req: Request): Promise<Out> {
    const refuse = (status: number, error: string): Out => ({ status, body: { error }, saved: [], wrote: false });
    const parsed = await read_json_body(req);
    if (!parsed.ok) {
      return refuse(parsed.status, parsed.error);
    }
    const name = typeof parsed.body.name === "string" ? parsed.body.name.trim() : "";
    const raw_url = typeof parsed.body.url === "string" ? parsed.body.url.trim() : "";
    const raw_key = typeof parsed.body.key === "string" ? parsed.body.key.trim() : "";
    if (name === "" || name.length > NAME || /[\x00-\x1f\x7f]/.test(name)) {
      return refuse(400, "Name must be 1 to 60 characters.");
    }
    const url = normalize_provider_url(raw_url);
    if (url === null) {
      return refuse(400, "Enter a valid http:// or https:// URL.");
    }
    if (raw_key.length > KEY || /[\x00-\x1f\x7f]/.test(raw_key)) {
      return refuse(400, "Invalid API key.");
    }
    let snap: config.Snapshot;
    let file: Record<string, unknown>;
    let keys: Record<string, string>;
    try {
      snap = config.config_snapshot();
      file = config.config_file_of(snap.file);
      keys = config.keys_of(snap.keys);
    } catch (err) {
      return refuse(500, "Can't read config: " + err_why(err));
    }
    const apis = config.config_api_providers(file);
    if (apis.length >= API_MAX) {
      return refuse(400, "Too many API providers.");
    }
    const taken = new Set(apis.map((p) => p.id));
    const id = config.provider_id(taken);
    const openrouter = is_openrouter_url(url);
    const entry: ApiProvider = { id, name, url, enabled: true, models: [], ...(openrouter ? { zdr: true } : {}) };
    const next_apis = [...apis, entry];
    const next_file = materialize_api(file, next_apis, file);
    const bad = Settings.check(next_file, new Set());
    if (bad !== null) {
      return refuse(400, bad.error);
    }
    const next_keys = raw_key === "" ? null : { ...keys, [id]: raw_key };
    try {
      write_config_and_keys(next_file, next_keys, snap.keys);
    } catch (err) {
      return refuse(500, "Couldn't write settings: " + (err_code(err) ?? err_why(err)));
    }
    config.config_reload();
    const page = Settings.page();
    const created = page.api_providers.find((p) => p.id === id);
    return { status: 201, body: { provider: created, page }, saved: ["api_providers"], wrote: true };
  }

  export async function provider_update(req: Request, id: string): Promise<Out> {
    const refuse = (status: number, error: string): Out => ({ status, body: { error }, saved: [], wrote: false });
    const parsed = await read_json_body(req);
    if (!parsed.ok) {
      return refuse(parsed.status, parsed.error);
    }
    let snap: config.Snapshot;
    let file: Record<string, unknown>;
    let keys: Record<string, string>;
    try {
      snap = config.config_snapshot();
      file = config.config_file_of(snap.file);
      keys = config.keys_of(snap.keys);
    } catch (err) {
      return refuse(500, "Can't read config: " + err_why(err));
    }
    const apis = config.config_api_providers(file);
    const idx = apis.findIndex((p) => p.id === id);
    if (idx === -1) {
      return refuse(404, "Provider not found.");
    }
    const prev = apis[idx];
    const body = parsed.body;
    let name = prev.name;
    let url = prev.url;
    let enabled = prev.enabled;
    let models = prev.models;
    let zdr = prev.zdr;
    let fast = prev.fast;
    let key_changed = false;
    const next_keys = { ...keys };

    if (body.name !== undefined) {
      if (typeof body.name !== "string") {
        return refuse(400, "Invalid name.");
      }
      name = body.name.trim();
      if (name === "" || name.length > NAME || /[\x00-\x1f\x7f]/.test(name)) {
        return refuse(400, "Name must be 1 to 60 characters.");
      }
    }
    if (body.url !== undefined) {
      if (typeof body.url !== "string") {
        return refuse(400, "Invalid URL.");
      }
      const norm = normalize_provider_url(body.url);
      if (norm === null) {
        return refuse(400, "Enter a valid http:// or https:// URL.");
      }
      url = norm;
    }
    if (body.key !== undefined && typeof body.key !== "string") {
      return refuse(400, "Invalid API key.");
    }
    const trimmed_key = typeof body.key === "string" ? body.key.trim() : "";
    const url_changed = url !== prev.url;
    const origin_changed = !same_origin(url, prev.url);
    const prev_key_from = config.provider_key_from(id, keys, prev.url);
    const has_effective_key = prev_key_from === "env" || (keys[id] ?? "") !== "" || (id === config.OPENROUTER_ID && is_openrouter_url(prev.url) && (keys.openrouter ?? "") !== "");
    if (origin_changed && has_effective_key && trimmed_key === "" && body.clear_key !== true) {
      return refuse(400, "Re-enter or clear the API key when changing the URL host.");
    }
    const next_key_env = id === config.OPENROUTER_ID && is_openrouter_url(url) && config.has_env_openrouter_key();
    if (body.clear_key === true) {
      if (next_key_env) {
        return refuse(400, "API key is set by OPENROUTER_API_KEY on the server.");
      }
      delete next_keys[id];
      if (id === config.OPENROUTER_ID) {
        delete next_keys.openrouter;
      }
      key_changed = true;
    } else if (trimmed_key !== "") {
      if (next_key_env) {
        return refuse(400, "API key is set by OPENROUTER_API_KEY on the server.");
      }
      if (trimmed_key.length > KEY || /[\x00-\x1f\x7f]/.test(trimmed_key)) {
        return refuse(400, "Invalid API key.");
      }
      next_keys[id] = trimmed_key;
      if (id === config.OPENROUTER_ID) {
        delete next_keys.openrouter;
      }
      key_changed = true;
    } else if (origin_changed && id === config.OPENROUTER_ID && "openrouter" in next_keys) {
      delete next_keys.openrouter;
      key_changed = true;
    }
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== "boolean") {
        return refuse(400, "Invalid enabled flag.");
      }
      enabled = body.enabled;
    }
    let models_changed = false;
    if (body.models !== undefined) {
      if (!Array.isArray(body.models) || body.models.length > MODELS_MAX || body.models.some((m) => typeof m !== "string")) {
        return refuse(400, "Invalid models list.");
      }
      const clean: string[] = [];
      for (const raw of body.models) {
        const m = String(raw).trim();
        if (m === "" || m.length > 200 || /[\x00-\x1f\x7f]/.test(m)) {
          return refuse(400, "Invalid model ID.");
        }
        if (!clean.includes(m)) {
          clean.push(m);
        }
      }
      models = clean;
      models_changed = true;
    }
    const openrouter = is_openrouter_url(url);
    if (openrouter) {
      if (body.zdr !== undefined) {
        if (typeof body.zdr !== "boolean") {
          return refuse(400, "Invalid ZDR flag.");
        }
        zdr = body.zdr;
      } else if (zdr === undefined) {
        zdr = true;
      }
      if (body.fast !== undefined) {
        if (typeof body.fast !== "boolean") {
          return refuse(400, "Invalid fast flag.");
        }
        fast = body.fast ? true : undefined;
      }
    } else {
      zdr = undefined;
      fast = undefined;
    }
    const updated: ApiProvider = {
      id,
      name,
      url,
      enabled,
      models,
      ...(zdr === undefined ? {} : { zdr }),
      ...(fast === undefined ? {} : { fast }),
    };
    const next_apis = apis.map((p, k) => (k === idx ? updated : p));
    let next_file = materialize_api(file, next_apis, file);
    if (models_changed) {
      next_file = config.config_repair(next_file, true, true);
    }
    const bad = Settings.check(next_file, new Set());
    if (bad !== null) {
      return refuse(400, bad.error);
    }
    try {
      write_config_and_keys(next_file, key_changed ? next_keys : null, snap.keys);
    } catch (err) {
      return refuse(500, "Couldn't write settings: " + (err_code(err) ?? err_why(err)));
    }
    if (url_changed || key_changed) {
      config.config_clear_provider_lists(id);
    }
    config.config_reload();
    const page = Settings.page();
    const view = page.api_providers.find((p) => p.id === id);
    return { status: 200, body: { provider: view, page }, saved: ["api_providers"], wrote: true };
  }

  export function provider_delete(id: string): Out {
    const refuse = (status: number, error: string): Out => ({ status, body: { error }, saved: [], wrote: false });
    let snap: config.Snapshot;
    let file: Record<string, unknown>;
    let keys: Record<string, string>;
    try {
      snap = config.config_snapshot();
      file = config.config_file_of(snap.file);
      keys = config.keys_of(snap.keys);
    } catch (err) {
      return refuse(500, "Can't read config: " + err_why(err));
    }
    const apis = config.config_api_providers(file);
    if (!apis.some((p) => p.id === id)) {
      return refuse(404, "Provider not found.");
    }
    const next_apis = apis.filter((p) => p.id !== id);
    let next_file = materialize_api(file, next_apis, file);
    next_file = config.config_repair(next_file, true, true, id, apis);
    const bad = Settings.check(next_file, new Set());
    if (bad !== null) {
      return refuse(400, bad.error);
    }
    const next_keys = { ...keys };
    let key_changed = false;
    if (id in next_keys) {
      delete next_keys[id];
      key_changed = true;
    }
    if (id === config.OPENROUTER_ID && "openrouter" in next_keys) {
      delete next_keys.openrouter;
      key_changed = true;
    }
    try {
      write_config_and_keys(next_file, key_changed ? next_keys : null, snap.keys);
    } catch (err) {
      return refuse(500, "Couldn't write settings: " + (err_code(err) ?? err_why(err)));
    }
    config.config_clear_provider_lists(id);
    config.config_reload();
    return { status: 200, body: { ok: true, page: Settings.page() }, saved: ["api_providers"], wrote: true };
  }

  export function profiles(x: unknown, saved: config.ProfileEntry[] = []): config.ProfileEntry[] | string {
    const bad = "Each profile needs a name (1 to 60 characters, no \":\") and 1 to 20 models.";
    if (!Array.isArray(x) || x.length > PROFILES) {
      return bad;
    }
    const line = (s: unknown): s is string => typeof s === "string" && s.trim() !== "" && s.length <= VALUE && !/[\x00-\x1f\x7f]/.test(s);
    const known_ids = new Set(saved.map((p) => p.id));
    const taken = new Set(known_ids);
    const seen_ids = new Set<string>();
    const seen_names = new Set<string>();
    const out: config.ProfileEntry[] = [];
    for (const item of x) {
      if (!rec(item)) {
        return bad;
      }
      const raw_id = item.id;
      let id: string;
      if (raw_id === undefined || raw_id === "") {
        id = config.profile_id(taken);
      } else if (typeof raw_id === "string" && config.PROFILE_ID.test(raw_id)) {
        if (!known_ids.has(raw_id)) {
          return "Unknown profile ID.";
        }
        id = raw_id;
        if (seen_ids.has(id)) {
          return "Duplicate profile ID.";
        }
      } else {
        return "Invalid profile ID.";
      }
      const name = typeof item.name === "string" ? item.name.trim() : "";
      const list = item.models;
      if (!line(name) || name.length > NAME || name.includes(":") || !Array.isArray(list) || list.length === 0 || list.length > RANKS || !list.every(line)) {
        return bad;
      }
      if (seen_names.has(name)) {
        return "Two profiles have the same name.";
      }
      taken.add(id);
      seen_ids.add(id);
      seen_names.add(name);
      out.push({ id, name, models: list.map((m) => m.trim()) });
    }
    return out;
  }

  export function record(x: unknown): Record<string, unknown> {
    return rec(x) ? x : {};
  }

  export function check(file: Record<string, unknown>, changed: Set<string>, saved_profiles: config.ProfileEntry[] = []): { error: string; key?: string } | null {
    const models = config.config_value(file, "models").split(",").map((m) => m.trim()).filter((m) => m !== "");
    const lists = config.LISTS;
    const prev_sub_models = new Set(SUB_PROVIDERS.flatMap((v) => config.OFFER.catalog[v]?.map((m) => m.label) ?? []));
    const unknown = models.find((m) => !prev_sub_models.has(m) && !SUB_PROVIDERS.some((v) => (lists.own[v] ?? []).some((x) => x.label === m)));
    if (changed.has("models") && unknown !== undefined) {
      return { error: "No list of models has " + unknown + ".", key: "models" };
    }
    try {
      const { offer, api_providers } = config.config_make(file);
      if (changed.has("profiles")) {
        const all_apis_on = api_providers.map((p) => ({ ...p, enabled: true, zdr: false }));
        const full = Pick.build(lists, models, [...SUB_PROVIDERS], all_apis_on);
        const configured = new Map<Provider, string[]>([
          ...SUB_PROVIDERS.map((v): [Provider, string[]] => [v, models]),
          ...api_providers.map((p): [Provider, string[]] => [p.id, p.models]),
        ]);
        const prev_by_id = new Map(saved_profiles.map((p) => [p.id, new Set(p.models)]));
        for (const p of Settings.shown(file.profiles)) {
          const kept_entries = prev_by_id.get(p.id);
          for (const entry of p.models) {
            if (kept_entries?.has(entry)) {
              continue;
            }
            const first_colon = entry.indexOf(":");
            const head = first_colon < 0 ? "" : entry.slice(0, first_colon).trim();
            const known = configured.get(head);
            const parsed = Pick.parse(entry, known);
            if (parsed === null || known === undefined || !known.includes(parsed.model) || Pick.model(full, parsed.provider, parsed.model) === undefined) {
              throw new Error("config: profile " + JSON.stringify(p.name) + " has no provider:model[:effort] offered here: " + entry);
            }
          }
        }
      }
      if (changed.has("compactor")) {
        const text = config.config_value(file, "compactor");
        if (text !== "") {
          const first_colon = text.indexOf(":");
          const head = first_colon < 0 ? text : text.slice(0, first_colon).trim();
          const api = api_providers.find((p) => p.id === head);
          const known = is_sub(head) ? models : api?.models;
          const parsed = Pick.parse(text, known);
          const ok = Pick.profile_read(text, offer) !== null
            || (parsed !== null && Pick.read({ provider: parsed.provider, model: parsed.model, effort: parsed.effort ?? "" }, offer) !== null);
          if (!ok) {
            throw new Error("config: compactor is not offered as it is");
          }
        }
      }
    } catch (err) {
      const text = err_why(err).replace(/^config: /, "");
      const key = text.startsWith("profile") ? "profiles" : config.SETTINGS.find((s) => text.startsWith(s.key + " "))?.key;
      const comp = key === "compactor";
      const comp_val = config.config_value(file, "compactor");
      const first_colon = comp_val.indexOf(":");
      const comp_first = first_colon < 0 ? comp_val : comp_val.slice(0, first_colon);
      const is_known_prov = is_sub(comp_first) || config.API_PROVIDERS.some((p) => p.id === comp_first);
      const comp_label = !is_known_prov
        ? Settings.shown(config.config_profiles_set(file)).find((p) => p.id === comp_first || p.name === comp_first.trim())?.name ?? config.PROFILE_NAMES.get(comp_first) ?? comp_first
        : comp_val;
      const error = comp && process.env.KI_COMPACTOR !== undefined ? "KI_COMPACTOR names " + comp_label + ", which this leaves out: change KI_COMPACTOR on the server first."
        : key === "profiles" && process.env.KI_PROFILES !== undefined ? "KI_PROFILES references a removed provider or model: change KI_PROFILES on the server first."
        : comp ? comp_label + " isn't offered by the providers and models checked: pick another." : key === "providers" ? "There is no provider " + text.replace(/^providers can't offer /, "") + "." : text + ".";
      return { error, key };
    }
    return null;
  }

}
