import * as fs from "node:fs";
import * as config from "./Config.ts";
import type { Vendor } from "./AskAI.ts";
import { Pick, VENDORS, type Lists } from "./Pick.ts";
import { write_whole } from "./Write.ts";
import { err_code, err_why } from "./Err.ts";
import { get, rec } from "./Json.ts";
import { VERSION } from "./Update.ts";

export type Row = {
  key     : string;
  value   : string;
  def     : string;
  from    : config.From;
  env     : string;
  web     : boolean;
};

export type Key = { name: string; env: string; from: config.From; tail: string };

// profiles_env: KI_PROFILES sets the profiles; lists: the vendors' lists of
// models (#229); usable: the routes signed in to or with a key
export type Page = { version: string; ki: string; settings: Row[]; keys: Key[]; profiles: config.ProfileEntry[]; profiles_env: boolean; error: string | null; none: string | null; lists: Lists; usable: Vendor[] };

type Out = { status: number; body: object; saved: string[]; wrote: boolean };

const BODY  = 2 ** 16;
const VALUE = 4096;
const KEY   = 16384;

const PROFILES = 50;
const RANKS    = 20;
const NAME     = 60;

const TAIL = 4;
const MASK = 20;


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
    const settings = config.SETTINGS.map((s): Row => {
      const env = "KI_" + s.key.toUpperCase();
      const from: config.From = process.env[env] !== undefined ? "env" : file[s.key] !== undefined && file[s.key] !== null ? "file" : "default";
      const value = config.config_value(file, s.key);
      return { key: s.key, value, def: config.config_default(file, s.key), from, env, web: !s.server_only };
    });
    const shown = Object.entries(config.VARS).map(([name, env]): Key => {
      const from = config.config_key_from(name, keys);
      const key = from === "env" ? config.KEYS[name] : keys[name] ?? "";
      return { name, env, from, tail: Settings.tail(key) };
    });
    const profiles = Settings.shown(config.config_profiles_set(file));
    return { version: snap.version, ki: VERSION, settings, keys: shown, profiles, profiles_env: process.env.KI_PROFILES !== undefined, error, none: config.config_none(), lists: config.LISTS, usable: config.config_usable() };
  }

  // the profiles as ki runs them (Config.ts config_profiles), not as this
  // page may save them (Settings.profiles)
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
    if (!(req.headers.get("content-type") ?? "").startsWith("application/json")) {
      return refuse(415, "Settings are saved as JSON.");
    }
    if (Number(req.headers.get("content-length") ?? 0) > BODY) {
      return refuse(413, "Too large.");
    }
    const text = await req.text();
    if (text.length > BODY) {
      return refuse(413, "Too large.");
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return refuse(400, "Not JSON.");
    }
    const set = Settings.record(get(body, "set"));
    const keys = Settings.record(get(body, "keys"));
    const given = get(body, "profiles");
    let snap: config.Snapshot;
    try {
      snap = config.config_snapshot();
    } catch (err) {
      return refuse(409, err_why(err).replace(/^config: /, "") + ": fix it on the server first.");
    }
    if (get(body, "version") !== snap.version) {
      return refuse(409, "The settings changed since this page read them (another tab, or config.json edited by hand). Reload to see them, then save again.");
    }
    let file: Record<string, unknown>;
    let kept: Record<string, string>;
    try {
      file = config.config_file_of(snap.file);
    } catch {
      return refuse(409, "config.json can't be read: fix it on the server first.");
    }
    try {
      kept = config.keys_of(snap.keys);
    } catch {
      return refuse(409, "keys.json can't be read: fix it on the server (or remove it) first.");
    }
    const next = { ...file };
    for (const [key, value] of Object.entries(set)) {
      const s = config.SETTINGS.find((s) => s.key === key);
      const env = "KI_" + key.toUpperCase();
      if (s === undefined) {
        return refuse(400, "No setting " + JSON.stringify(key) + ".");
      }
      if (s.server_only) {
        return refuse(403, key + " is changed in config.json on the server only.", key);
      }
      if (process.env[env] !== undefined) {
        return refuse(409, env + " sets " + key + ": unset it on the server to change it here.", key);
      }
      if (value === null) {
        delete next[key];
        continue;
      }
      if (typeof value !== "string" || value.length > VALUE || /[\x00-\x1f\x7f]/.test(value)) {
        return refuse(400, "That " + key + " isn't one line of text.", key);
      }
      next[key] = value.trim();
    }
    const saved_profiles = Settings.shown(file.profiles);
    const profiles = given === undefined ? undefined : given === null ? null : Settings.profiles(given, saved_profiles);
    if (profiles !== undefined) {
      if (process.env.KI_PROFILES !== undefined) {
        return refuse(409, "KI_PROFILES sets the profiles: unset it on the server to change them here.", "profiles");
      }
      if (typeof profiles === "string") {
        return refuse(400, profiles, "profiles");
      }
      if (profiles === null || profiles.length === 0) {
        delete next.profiles;
      } else {
        next.profiles = profiles;
      }
    }
    for (const [name, value] of Object.entries(keys)) {
      if (!Object.hasOwn(config.VARS, name)) {
        return refuse(400, "No key " + JSON.stringify(name) + ".");
      }
      const env = config.VARS[name];
      if (config.config_key_from(name, kept) === "env") {
        return refuse(409, env + " sets the " + name + " key: unset it on the server to change it here.", "key." + name);
      }
      if (value === null) {
        delete kept[name];
        continue;
      }
      const key = typeof value === "string" ? value.trim() : "";
      if (key.length === 0 || key.length > KEY || !/^[\x21-\x7e]+$/.test(key)) {
        return refuse(400, "That doesn't look like a " + name + " key (one word, no spaces).", "key." + name);
      }
      kept[name] = key;
    }
    // a model removed, or a profile deleted, leaves no compactor or profile naming it
    const repair_models = Object.hasOwn(set, "models");
    const repaired = repair_models || profiles !== undefined ? config.config_repair(next, repair_models, repair_models && profiles === undefined) : next;
    const why = Settings.check(repaired, new Set([...Object.keys(set), ...(profiles === undefined ? [] : ["profiles"])]), saved_profiles);
    if (why !== null) {
      return refuse(400, why.error, why.key);
    }
    try {
      if (Object.keys(keys).length > 0) {
        write_whole(config.KEYS_PATH, config.keys_text(kept), 0o600);
      }
      if (Object.keys(set).length > 0 || profiles !== undefined) {
        const mode = snap.file === null ? 0o600 : fs.statSync(config.FILE_PATH).mode & 0o777;
        write_whole(config.FILE_PATH, JSON.stringify(repaired, null, 2) + "\n", mode);
      }
      config.config_reload();
    } catch (err) {
      const out = refuse(500, "The settings couldn't be saved (" + (err_code(err) ?? err_why(err).replace(/^config: /, "")) + "). Reload to see what is saved.");
      return { ...out, wrote: true };
    }
    const saved = [...Object.keys(set), ...(profiles === undefined ? [] : ["profiles"]), ...Object.keys(keys).map((name) => "key." + name)];
    return { status: 200, body: { ...Settings.page(), saved }, saved, wrote: saved.length > 0 };
  }

  export function profiles(x: unknown, existing: config.ProfileEntry[]): config.ProfileEntry[] | string {
    const bad = "Each profile needs a name (up to " + NAME + " characters, no \":\") and one to " + RANKS + " models.";
    if (!Array.isArray(x) || x.length > PROFILES) {
      return bad;
    }
    const line = (t: unknown): t is string => typeof t === "string" && t.trim() !== "" && t.length <= VALUE && !/[\x00-\x1f\x7f]/.test(t);
    const known_ids = new Set<string>(existing.map((p) => p.id));
    const taken = new Set<string>(known_ids);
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
    // a model no list names can't be added; one the user has stays (#229)
    const models = config.config_value(file, "models").split(",").map((m) => m.trim()).filter((m) => m !== "");
    const lists = config.LISTS;
    const unknown = models.find((m) => !config.OFFER.models.includes(m) && !Pick.known(lists, Pick.company(m, lists), false).some((x) => x.label === m));
    if (changed.has("models") && unknown !== undefined) {
      return { error: "No list of models has " + unknown + ".", key: "models" };
    }
    try {
      const { offer } = config.config_make(file);
      if (changed.has("profiles")) {
        const full = Pick.build(lists, offer.models, VENDORS, false);
        const prev_by_id = new Map(saved_profiles.map((p) => [p.id, new Set(p.models)]));
        for (const p of Settings.shown(file.profiles)) {
          const kept_entries = prev_by_id.get(p.id);
          for (const entry of p.models) {
            if (kept_entries?.has(entry)) {
              continue;
            }
            const parts = entry.split(":");
            const [vendor = "", label = ""] = parts;
            if (parts.length < 2 || parts.length > 4 || !(VENDORS as string[]).includes(vendor) || label === "" || !offer.models.includes(label) || Pick.model(full, vendor as Vendor, label) === undefined) {
              throw new Error("config: profile " + JSON.stringify(p.name) + " has no vendor:model[:effort[:speed]] offered here: " + entry);
            }
          }
        }
      }
      if (changed.has("compactor")) {
        const text = config.config_value(file, "compactor");
        const [vendor, model, effort, speed] = text.split(":");
        if (text !== "" && Pick.profile_read(text, offer) === null && Pick.read({ vendor, model, effort, speed }, offer) === null) {
          throw new Error("config: compactor is not offered as it is");
        }
      }
    } catch (err) {
      const text = err_why(err).replace(/^config: /, "");
      const key = text.startsWith("profile") ? "profiles" : config.SETTINGS.find((s) => text.startsWith(s.key + " "))?.key;
      const comp = key === "compactor";
      const comp_val = config.config_value(file, "compactor");
      const comp_first = comp_val.split(":")[0];
      const comp_label = !(VENDORS as string[]).includes(comp_first)
        ? Settings.shown(config.config_profiles_set(file)).find((p) => p.id === comp_first || p.name === comp_first.trim())?.name ?? config.PROFILE_NAMES.get(comp_first) ?? comp_first
        : comp_val;
      const error = comp && process.env.KI_COMPACTOR !== undefined ? "KI_COMPACTOR names " + comp_label + ", which this leaves out: change KI_COMPACTOR on the server first."
        : comp ? comp_label + " isn't offered by the vendors and models checked: pick another." : key === "vendors" ? "There is no vendor " + text.replace(/^vendors can't offer /, "") + "." : text + ".";
      return { error, key };
    }
    return null;
  }

}
