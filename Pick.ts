import type { Provider, SubProvider } from "./AskAI.ts";
import { get } from "./Json.ts";

export type Pick = {
  provider : Provider;
  model    : string;
  effort   : string;
  speed    : string;
  profile? : string;
};

export type Move = "model" | "effort" | "speed";

export type Modality = "audio" | "video" | "file";

// efforts: its own levels, as its provider names them, in its order; effort:
// the one its provider uses when a request names none; input: the most
// tokens a request's input may hold, the room the context meter measures;
// known: a list has it (else what it offers is UNKNOWN's or API_DEFAULT's)
type Model = { label: string; id: string; speeds: string[]; efforts: string[]; effort: string; input: number; known: boolean; modalities?: Modality[] };

// what each provider offers of the models the user has on, in configured order
export type Catalog = Partial<Record<Provider, Model[]>>;

// efforts: the effort last used with each model (#229, #250); a string is a
// legacy Beta 5 entry of unknown provenance, an object is an explicit choice
export type Efforts = Record<string, string | { effort: string }>;

export type Profile = { id: string; name: string; falls: Fall[] };

export type Offer = {
  providers       : Provider[];
  provider_names? : Record<Provider, string>;
  profiles?       : Profile[];
  catalog         : Catalog;
  efforts?        : Efforts;
};

export type Fall = { provider: Provider; model: Model; effort?: string; speed?: string };

export type Listed = { label: string; id: string; efforts: string[]; effort: string; input: number; zdr?: boolean; modalities?: Modality[] };

export type Stt = { id: string; zdr?: boolean };

export type ApiProvider = {
  id      : string;
  name    : string;
  url     : string;
  enabled : boolean;
  models  : string[];
  zdr?    : boolean;
  fast?   : boolean;
};

// static subscription model lists and in-memory API provider lists (null until fetched)
export type Lists = {
  own : Partial<Record<SubProvider, Listed[]>>;
  api : Record<string, Listed[] | null>;
  stt : Record<string, Stt[] | null>;
};

type ParsedPick = { provider: Provider; model: string; effort?: string; speed?: string };

export const SUB_PROVIDERS: readonly SubProvider[] = ["claude-sub", "openai-sub", "google-sub"];

export function is_sub(id: string): id is SubProvider {
  return (SUB_PROVIDERS as readonly string[]).includes(id);
}

export function is_openrouter_url(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/\.$/, "");
    return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
  } catch {
    return false;
  }
}

export function normalize_provider_url(raw: string): string | null {
  const s = raw.trim();
  if (s === "" || /[\s\x00-\x1f\x7f]/.test(s)) {
    return null;
  }
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.hostname === "" || u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "") {
    return null;
  }
  const p = u.pathname.replace(/\/+$/, "");
  return u.origin + (p === "" ? "/v1" : p);
}

const PLAN_EFFORTS     = ["low", "medium", "high", "xhigh", "max"];
const GOOGLE_EFFORTS_4 = ["low", "medium", "high", "xhigh"];
const GOOGLE_EFFORTS_3 = ["low", "medium", "high"];
const GEMINI_MODS: Modality[] = ["audio", "video", "file"];

export const STATIC_MODELS: Partial<Record<SubProvider, Listed[]>> = {
  "claude-sub": [
    { label: "opus-5.6",   id: "claude-opus-5-6",   efforts: PLAN_EFFORTS, effort: "medium", input: 1_000_000 },
    { label: "fable-5.2",  id: "claude-fable-5-2",  efforts: PLAN_EFFORTS, effort: "high",   input: 1_000_000 },
    { label: "sonnet-5.6", id: "claude-sonnet-5-6", efforts: PLAN_EFFORTS, effort: "medium", input: 1_000_000 },
    { label: "haiku-5.5",  id: "claude-haiku-5-5",  efforts: PLAN_EFFORTS, effort: "medium", input: 1_000_000 },
  ],
  "openai-sub": [
    { label: "gpt-6.3-astra", id: "gpt-6.3-astra", efforts: PLAN_EFFORTS, effort: "low",    input: 872_000, modalities: ["audio"] },
    { label: "gpt-6.2-astra", id: "gpt-6.2-astra", efforts: PLAN_EFFORTS, effort: "low",    input: 872_000 },
    { label: "gpt-6.2-sol",   id: "gpt-6.2-sol",   efforts: PLAN_EFFORTS, effort: "low",    input: 872_000 },
    { label: "gpt-6.1-terra", id: "gpt-6.1-terra", efforts: PLAN_EFFORTS, effort: "low",    input: 872_000 },
    { label: "gpt-6.1-sol",   id: "gpt-6.1-sol",   efforts: PLAN_EFFORTS, effort: "low",    input: 872_000 },
    { label: "gpt-6-astra",   id: "gpt-6-astra",   efforts: PLAN_EFFORTS, effort: "low",    input: 872_000 },
    { label: "gpt-6-sol",     id: "gpt-6-sol",     efforts: PLAN_EFFORTS, effort: "medium", input: 872_000 },
    { label: "gpt-6-luna",    id: "gpt-6-luna",    efforts: PLAN_EFFORTS, effort: "medium", input: 872_000 },
    { label: "gpt-5.6-luna",  id: "gpt-5.6-luna",  efforts: PLAN_EFFORTS, effort: "medium", input: 872_000 },
  ],
  "google-sub": [
    { label: "gemini-4-neon",     id: "gemini-4-neon",     efforts: GOOGLE_EFFORTS_4, effort: "high",   input: 1_048_576, modalities: GEMINI_MODS },
    { label: "gemini-4-carbon",   id: "gemini-4-carbon",   efforts: GOOGLE_EFFORTS_3, effort: "high",   input: 1_048_576, modalities: GEMINI_MODS },
    { label: "gemini-helium",     id: "gemini-helium",     efforts: GOOGLE_EFFORTS_4, effort: "high",   input: 1_048_576, modalities: GEMINI_MODS },
    { label: "gemini-4-hydrogen", id: "gemini-4-hydrogen", efforts: GOOGLE_EFFORTS_4, effort: "high",   input: 1_048_576, modalities: GEMINI_MODS },
    { label: "claude-opus-5-5",   id: "claude-opus-5-5",   efforts: GOOGLE_EFFORTS_3, effort: "medium", input: 1_000_000, modalities: ["file"] },
    { label: "claude-sonnet-5-5", id: "claude-sonnet-5-5", efforts: GOOGLE_EFFORTS_3, effort: "medium", input: 1_000_000, modalities: ["file"] },
  ],
};

// what an OpenRouter model is taken to offer before OpenRouter's list loads
const UNKNOWN = { efforts: ["low", "medium", "high", "xhigh", "max"], effort: "medium", input: 272e3 };

// defaults for generic OpenAI-compatible API providers when /models omits metadata
export const API_DEFAULT = { efforts: ["low", "medium", "high"], effort: "medium", input: 128_000 };

const SPEEDS = ["slow", "fast"];

// every model's efforts, from least to most thought
const LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORT_WORDS = new Set([...LEVELS, "extra"]);
const SPEED_WORDS = new Set(SPEEDS);

export namespace Pick {

  export function normalize_effort(effort: string): string {
    const low = effort.trim().toLowerCase();
    return low === "extra" ? "xhigh" : low;
  }

  // parse provider:model[:effort[:speed]] safely when model IDs contain colons (e.g. qwen3.5:35b)
  export function parse(text: string, known?: readonly string[]): ParsedPick | null {
    const first = text.indexOf(":");
    if (first <= 0) {
      return null;
    }
    const provider = text.slice(0, first).trim();
    let rest = text.slice(first + 1).trim();
    if (provider === "" || rest === "") {
      return null;
    }
    if (known?.includes(rest)) {
      return { provider, model: rest };
    }
    let speed: string | undefined;
    let effort: string | undefined;
    const last_sp = rest.lastIndexOf(":");
    if (last_sp > 0) {
      const tail = rest.slice(last_sp + 1);
      if (SPEED_WORDS.has(tail)) {
        const before = rest.slice(0, last_sp);
        if (known?.includes(before)) {
          return { provider, model: before, speed: tail };
        }
        speed = tail;
        rest = before;
      }
    }
    const last_ef = rest.lastIndexOf(":");
    if (last_ef > 0) {
      const tail = rest.slice(last_ef + 1);
      if (tail === "" || EFFORT_WORDS.has(tail.toLowerCase())) {
        const before = rest.slice(0, last_ef);
        if (before !== "") {
          effort = tail === "" ? "" : Pick.normalize_effort(tail);
          rest = before;
        }
      }
    }
    return { provider, model: rest, ...(effort === undefined ? {} : { effort }), ...(speed === undefined ? {} : { speed }) };
  }

  export function parse_profile(text: string): { id: string; effort?: string; speed?: string } | null {
    const parts = text.split(":");
    if (parts.length === 0 || parts.length > 3 || parts[0] === "") {
      return null;
    }
    const effort = parts[1] === undefined ? undefined : parts[1] === "" ? "" : Pick.normalize_effort(parts[1]);
    return { id: parts[0], ...(effort === undefined ? {} : { effort }), ...(parts[2] === undefined ? {} : { speed: parts[2] }) };
  }

  export function closest(model: Model, effort: string): string {
    if (model.efforts.length === 0) {
      return "";
    }
    const low = Pick.normalize_effort(effort);
    const exact = model.efforts.find((e) => e.toLowerCase() === low);
    if (exact !== undefined) {
      return exact;
    }
    const at = LEVELS.indexOf(low);
    const known = model.efforts.filter((e) => LEVELS.includes(e.toLowerCase()));
    if (at === -1 || known.length === 0) {
      return model.effort;
    }
    const off = (e: string) => Math.abs(LEVELS.indexOf(e.toLowerCase()) - at);
    return known.reduce((best, e) => {
      const [d, b] = [off(e), off(best)];
      return d < b || (d === b && LEVELS.indexOf(e.toLowerCase()) < LEVELS.indexOf(best.toLowerCase())) ? e : best;
    });
  }

  export function levels(efforts: string[]): string[] {
    return LEVELS.filter((e) => efforts.includes(e));
  }

  // subscription provider that owns a subscription model label
  export function sub_of(label: string, lists: Lists): SubProvider {
    const has = (v: SubProvider) => lists.own[v]?.some((m) => m.label === label) === true;
    return has("claude-sub") ? "claude-sub" : has("openai-sub") ? "openai-sub" : has("google-sub") ? "google-sub"
      : /^(gpt|o\d|codex|chatgpt)/.test(label) ? "openai-sub" : /^(gemini|claude-)/.test(label) ? "google-sub" : "claude-sub";
  }

  export function build(lists: Lists, sub_models: string[], sub_providers: SubProvider[], api_providers: ApiProvider[]): Catalog {
    const out: Catalog = {};
    for (const v of sub_providers) {
      out[v] = sub_models.flatMap((label): Model[] => {
        const mine = lists.own[v]?.find((m) => m.label === label);
        if (mine === undefined) {
          return [];
        }
        const speeds = v === "openai-sub" ? SPEEDS : ["slow"];
        const modalities = (mine.modalities?.length ?? 0) > 0 ? mine.modalities : undefined;
        return [{ label, id: mine.id, speeds, efforts: mine.efforts, effort: mine.effort, input: mine.input, known: true, ...(modalities === undefined ? {} : { modalities }) }];
      });
    }
    for (const p of api_providers) {
      if (!p.enabled) {
        continue;
      }
      const or = is_openrouter_url(p.url);
      const list = lists.api[p.id] ?? null;
      const zdr = or && p.zdr !== false;
      out[p.id] = p.models.flatMap((label): Model[] => {
        if (or) {
          if (list === null) {
            return [{ label, id: label, speeds: ["slow"], efforts: UNKNOWN.efforts, effort: UNKNOWN.effort, input: UNKNOWN.input, known: false }];
          }
          const listed = list.find((m) => m.label === label || m.id === label);
          if (listed === undefined || (zdr && listed.zdr !== true)) {
            return [];
          }
          const modalities = (listed.modalities?.length ?? 0) > 0 ? listed.modalities : undefined;
          return [{ label, id: listed.id, speeds: ["slow"], efforts: listed.efforts, effort: listed.effort, input: listed.input || UNKNOWN.input, known: true, ...(modalities === undefined ? {} : { modalities }) }];
        }
        const listed = list?.find((m) => m.label === label || m.id === label);
        if (listed !== undefined) {
          return [{ label, id: listed.id, speeds: ["slow"], efforts: listed.efforts, effort: listed.effort, input: listed.input || API_DEFAULT.input, known: true }];
        }
        return [{ label, id: label, speeds: ["slow"], efforts: API_DEFAULT.efforts, effort: API_DEFAULT.effort, input: API_DEFAULT.input, known: false }];
      });
    }
    return out;
  }

  export function known(lists: Lists, provider: Provider, openrouter: boolean, zdr: boolean): Listed[] {
    if (is_sub(provider)) {
      return lists.own[provider] ?? [];
    }
    const list = lists.api[provider] ?? [];
    return openrouter && zdr ? list.filter((m) => m.zdr === true) : list;
  }

  export function model(catalog: Catalog, provider: Provider, label: string): Model | undefined {
    return catalog[provider]?.find((m) => m.label === label);
  }

  export function modalities(run: Pick, catalog: Catalog): Modality[] {
    return catalog[run.provider]?.find((m) => m.id === run.model || m.label === run.model)?.modalities ?? [];
  }

  export function saved(model: Model, efforts: Efforts, catalog?: Catalog, provider?: Provider): string | undefined {
    const key = provider !== undefined && Object.hasOwn(efforts, provider + ":" + model.label)
      ? provider + ":" + model.label
      : Object.hasOwn(efforts, model.label) ? model.label : null;
    if (key === null) {
      return undefined;
    }
    const raw = efforts[key];
    const explicit = typeof raw !== "string";
    const value = Pick.normalize_effort(explicit ? raw.effort : raw);
    const hit = model.efforts.find((e) => e.toLowerCase() === value);
    if (hit === undefined) {
      return undefined;
    }
    if (explicit) {
      return hit;
    }
    if (!model.known) {
      return undefined;
    }
    const low = hit.toLowerCase();
    const defaults = [model.effort, ...(catalog === undefined ? [] : Object.values(catalog).flatMap((ms) => ms?.filter((m) => m.label === model.label && m.known).map((m) => m.effort) ?? []))];
    return defaults.some((d) => d.toLowerCase() === low) ? undefined : hit;
  }

  export function take(model: Model, effort: string): string | null {
    if (model.efforts.length === 0) {
      return effort === "" ? "" : null;
    }
    const low = Pick.normalize_effort(effort);
    const hit = model.efforts.find((e) => e.toLowerCase() === low);
    if (hit !== undefined) {
      return hit;
    }
    return !model.known && (effort === "" || LEVELS.includes(low)) ? (effort === "" ? "" : low) : null;
  }

  export function on(pick: Pick, provider: Provider, model: Model, efforts: Efforts = {}, catalog?: Catalog): Pick {
    const below = SPEEDS.slice(0, SPEEDS.indexOf(pick.speed) + 1);
    const speed = below.filter((s) => model.speeds.includes(s)).pop() ?? "slow";
    const saved = Pick.saved(model, efforts, catalog, provider);
    const effort = model.efforts.length === 0 ? ""
      : pick.provider === provider && pick.model === model.label && pick.effort !== "" ? Pick.closest(model, pick.effort)
      : saved !== undefined ? saved
      : pick.effort !== "" ? Pick.closest(model, pick.effort)
      : model.effort;
    return { ...pick, provider, model: model.label, effort, speed };
  }

  export function offers(model: Model, effort: string): boolean {
    return model.efforts.length === 0 ? effort === "" : model.efforts.includes(effort);
  }

  export function no_effort(model: Model, effort: string): string {
    return model.efforts.length === 0 ? model.label + " takes no effort" : model.label + " has no effort " + effort + "; one of " + model.efforts.join(", ");
  }

  export function models(catalog: Catalog, providers: Provider[]): [Provider, Model][] {
    return providers.flatMap((p) => (catalog[p] ?? []).map((m): [Provider, Model] => [p, m]));
  }

  export function options(pick: Pick, move: Move, offer: Offer): [string, Pick][] {
    const model = Pick.model(offer.catalog, pick.provider, pick.model);
    const { profile: _, ...plain } = pick;
    const all = Pick.models(offer.catalog, offer.providers).map(([p, m]): [string, Pick] => [m.label, Pick.on(plain, p, m, offer.efforts, offer.catalog)]);
    const profiles = (offer.profiles ?? []).flatMap((p): [string, Pick][] => {
      const on = Pick.to_profile(plain, p.id, offer);
      return on === null ? [] : [[p.id, on]];
    });
    switch (move) {
      case "model": {
        return [...profiles, ...all];
      }
      case "effort": {
        return (model?.efforts ?? []).map((effort) => [effort, { ...pick, effort }]);
      }
      case "speed": {
        return (model?.speeds ?? []).map((speed) => [speed, { ...pick, speed }]);
      }
    }
  }

  export function move(pick: Pick, move: Move, offer: Offer, to: string): Pick | null {
    const list = Pick.options(pick, move, offer);
    const mine = ([, p]: [string, Pick]) => p.profile === undefined && p.provider === pick.provider;
    const low = to.toLowerCase();
    const same = list.filter(([part, p]) => part === to || (p.profile === undefined && p.provider + ":" + part === to));
    const exact = list.filter(([part, p]) => part.toLowerCase() === low || (p.profile === undefined && (p.provider + ":" + part).toLowerCase() === low));
    const like = list.filter(([part]) => part.toLowerCase().includes(low));
    const one  = like.length === 1 ? like[0] : like.filter(mine).length === 1 ? like.find(mine) : undefined;
    const hit  = same.find(mine) ?? same[0] ?? exact.find(mine) ?? exact[0] ?? one;
    return hit === undefined ? null : hit[1];
  }

  export function label(pick: Pick): string {
    return [pick.provider, pick.model, pick.effort, pick.speed].join(":");
  }

  export function ask(pick: Pick, catalog: Catalog): Pick {
    const model = Pick.model(catalog, pick.provider, pick.model);
    return { ...pick, model: model?.id ?? pick.model };
  }

  export function named(run: Pick, catalog: Catalog): Pick {
    const model = catalog[run.provider]?.find((m) => m.id === run.model);
    return { ...run, model: model?.label ?? run.model };
  }

  export function falls(run: Pick, falls: Fall[], catalog: Catalog, efforts: Efforts = {}): Pick[] {
    const own = { provider: run.provider, model: run.model, effort: run.effort, speed: run.speed };
    const named = Pick.named(own, catalog);
    const list = falls.map((f) => {
      const on = Pick.on(named, f.provider, f.model, efforts, catalog);
      return Pick.ask({ ...on, effort: f.effort ?? on.effort, speed: f.speed ?? on.speed }, catalog);
    });
    return [own, ...list].filter((p, k, all) => all.findIndex((q) => q.provider === p.provider && q.model === p.model) === k);
  }

  export function profile_of(id: string, offer: Offer): Profile | undefined {
    return offer.profiles?.find((p) => p.id === id);
  }

  export function profile_name(id: string, offer: Offer): string {
    return Pick.profile_of(id, offer)?.name ?? id;
  }

  export function to_profile(pick: Pick, id: string, offer: Offer): Pick | null {
    const first = Pick.first(id, offer);
    if (first === undefined) {
      return null;
    }
    const on = Pick.on(pick, first.provider, first.model, offer.efforts, offer.catalog);
    return { ...on, effort: first.effort ?? on.effort, speed: first.speed ?? on.speed, profile: id };
  }

  export function profile(id: string, offer: Offer, effort: string, speed: string): Pick | null {
    const first = Pick.first(id, offer);
    if (first === undefined) {
      return null;
    }
    const on = Pick.on({ provider: first.provider, model: first.model.label, effort, speed }, first.provider, first.model);
    return { ...on, effort: first.effort ?? on.effort, speed: first.speed ?? on.speed, profile: id };
  }

  export function read(x: unknown, offer: Offer): Pick | null {
    const [profile, raw_effort, speed, label] = [get(x, "profile"), get(x, "effort"), get(x, "speed"), get(x, "model")];
    const effort = typeof raw_effort === "string" ? (raw_effort === "" ? "" : Pick.normalize_effort(raw_effort)) : raw_effort;
    if (profile !== undefined) {
      const first = typeof profile === "string" ? Pick.first(profile, offer) : undefined;
      return typeof profile === "string" && first !== undefined && typeof effort === "string" && Pick.takes(first.model, effort) ? Pick.profile(profile, offer, effort, String(speed)) : null;
    }
    const raw_p = get(x, "provider") ?? get(x, "vendor");
    const provider = offer.providers.find((v) => v === raw_p);
    if (provider === undefined || typeof label !== "string") {
      return null;
    }
    const model = Pick.model(offer.catalog, provider, label);
    if (model === undefined) {
      return null;
    }
    const ok = typeof effort === "string" && Pick.takes(model, effort) && typeof speed === "string" && Pick.takes_speed(model, speed);
    return ok ? { provider, model: label, effort, speed } : null;
  }

  export function takes(model: Model, effort: string): boolean {
    return Pick.offers(model, effort) || (!model.known && (effort === "" || LEVELS.includes(effort)));
  }

  export function takes_speed(model: Model, speed: string): boolean {
    return model.speeds.includes(speed) || (!model.known && SPEEDS.includes(speed));
  }

  export function profile_read(text: string, offer: Offer): Pick | null {
    const parsed = Pick.parse_profile(text);
    if (parsed === null) {
      return null;
    }
    const first = Pick.first(parsed.id, offer);
    if (first === undefined) {
      return null;
    }
    if (parsed.effort === undefined) {
      return Pick.profile(parsed.id, offer, "medium", "slow");
    }
    const effort_ok = first.effort !== undefined ? parsed.effort === first.effort : Pick.takes(first.model, parsed.effort);
    const speed_ok = parsed.speed === undefined || (first.speed !== undefined ? parsed.speed === first.speed : Pick.takes_speed(first.model, parsed.speed));
    return effort_ok && speed_ok ? Pick.profile(parsed.id, offer, parsed.effort, parsed.speed ?? "slow") : null;
  }

  export function mend(x: { provider: string; model: string; effort: string; speed: string }, offer: Offer): Pick | null {
    const provider = offer.providers.find((v) => v === x.provider);
    const model = provider === undefined ? undefined : Pick.model(offer.catalog, provider, x.model);
    if (provider === undefined || model === undefined) {
      return null;
    }
    const on = Pick.on({ provider, model: model.label, effort: x.effort, speed: SPEEDS.includes(x.speed) ? x.speed : "slow" }, provider, model);
    return { ...on, effort: Pick.closest(model, x.effort) };
  }

  export function input(pick: Pick, catalog: Catalog): number {
    return Pick.model(catalog, pick.provider, pick.model)?.input ?? UNKNOWN.input;
  }

  export function first(id: string, offer: Offer): Fall | undefined {
    return Pick.profile_of(id, offer)?.falls[0];
  }

  export function named_model(x: unknown, offer: Offer): Model | undefined {
    const [profile, label] = [get(x, "profile"), get(x, "model")];
    const raw_p = get(x, "provider") ?? get(x, "vendor");
    const provider = offer.providers.find((v) => v === raw_p);
    if (profile !== undefined) {
      return typeof profile === "string" ? Pick.first(profile, offer)?.model : undefined;
    }
    return provider === undefined || typeof label !== "string" ? undefined : Pick.model(offer.catalog, provider, label);
  }

  export function refused(x: unknown, offer: Offer): string | null {
    const model = Pick.named_model(x, offer);
    const raw = get(x, "effort");
    const effort = typeof raw === "string" ? (raw === "" ? "" : Pick.normalize_effort(raw)) : raw;
    return model !== undefined && typeof effort === "string" && !Pick.takes(model, effort) ? Pick.no_effort(model, effort) : null;
  }

  export function default_pick(offer: Offer): Pick {
    const provider = offer.providers.find((v) => (offer.catalog[v] ?? []).length > 0);
    const model = provider === undefined ? undefined : offer.catalog[provider]?.[0];
    if (provider === undefined || model === undefined) {
      return { provider: offer.providers[0] ?? SUB_PROVIDERS[0], model: "", effort: "", speed: "slow" };
    }
    return { provider, model: model.label, effort: model.effort, speed: "slow" };
  }

  export function load(saved: object | null, offer: Offer, def: Pick): Pick {
    const x = saved ?? def;
    const model = Pick.named_model(x, offer);
    const raw = get(x, "effort");
    const effort = model === undefined ? "" : typeof raw === "string" && raw !== "" ? Pick.closest(model, raw) : model.effort;
    return Pick.read(x, offer) ?? (model === undefined ? null : Pick.read({ ...x, effort }, offer)) ?? def;
  }

  export function alone({ provider, model, effort, speed }: Pick): Pick {
    return { provider, model, effort, speed };
  }

  export function offered_providers(offer: Offer): Provider[] {
    const offered = new Set(Pick.models(offer.catalog, offer.providers).map(([v]) => v));
    return offer.providers.filter((v) => offered.has(v));
  }

  export function catalog_text(offer: Offer): string {
    const by_provider = new Map<Provider, Map<string, string[]>>();
    for (const [v, m] of Pick.models(offer.catalog, offer.providers)) {
      const levels = m.efforts.length === 0 ? "none" : m.efforts.join(", ");
      const groups = by_provider.get(v) ?? new Map<string, string[]>();
      by_provider.set(v, groups);
      const list = groups.get(levels) ?? [];
      if (!list.includes(m.label)) {
        list.push(m.label);
      }
      groups.set(levels, list);
    }
    const lines: string[] = [];
    for (const v of offer.providers) {
      const groups = by_provider.get(v);
      if (groups === undefined || groups.size === 0) {
        continue;
      }
      const parts = [...groups.entries()]
        .map(([levels, labels]): [string, string] => {
          const sorted = [...labels].sort();
          return [sorted[0], sorted.join(", ") + " (" + levels + ")"];
        })
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([, text]) => text);
      lines.push("- " + v + ": " + parts.join("; "));
    }
    return lines.length === 0 ? "" : "\n\nConfigured models:\n" + lines.join("\n");
  }

  export function resolve(base: Pick, spec: { provider: string | null; model: string | null; effort: string | null }, offer: Offer): Pick | string {
    if (spec.provider !== null && spec.model === null) {
      return "provider requires model";
    }
    if (spec.provider === null && spec.model === null && spec.effort === null) {
      return base;
    }
    const offered = Pick.models(offer.catalog, offer.providers);
    const valid_providers = Pick.offered_providers(offer);
    let given: Pick = base;
    let target = Pick.model(offer.catalog, base.provider, base.model);
    if (spec.provider !== null && spec.model !== null) {
      const provider = valid_providers.find((v) => v === spec.provider);
      if (provider === undefined) {
        return "no configured provider " + spec.provider + (valid_providers.length > 0 ? "; one of " + valid_providers.join(", ") : " (no models configured)");
      }
      const hit = offered.find(([v, m]) => v === provider && m.label === spec.model);
      if (hit === undefined) {
        const theirs = [...new Set(offered.filter(([v]) => v === provider).map(([, m]) => m.label))].sort();
        return "provider " + provider + " does not offer model " + spec.model + "; offered: " + theirs.join(", ");
      }
      target = hit[1];
      given = Pick.on(Pick.alone(base), hit[0], hit[1], offer.efforts, offer.catalog);
    } else if (spec.model !== null) {
      const matches = valid_providers.flatMap((v) => {
        const hit = offered.find(([ov, m]) => ov === v && m.label === spec.model);
        return hit === undefined ? [] : [hit];
      });
      if (matches.length === 0) {
        const all = valid_providers.map((v) => v + ": " + [...new Set(offered.filter(([ov]) => ov === v).map(([, m]) => m.label))].sort().join(", ")).join("; ");
        return "no configured model " + spec.model + (all === "" ? " (no models configured)" : "; configured: " + all);
      }
      const hit = matches.length === 1 ? matches[0] : matches.find(([v]) => v === base.provider);
      if (hit === undefined) {
        return "model " + spec.model + " is offered by multiple providers (" + matches.map(([v]) => v).join(", ") + "); specify provider";
      }
      target = hit[1];
      given = Pick.on(Pick.alone(base), hit[0], hit[1], offer.efforts, offer.catalog);
    }
    if (spec.effort !== null) {
      const norm_e = spec.effort === "" ? "" : Pick.normalize_effort(spec.effort);
      if (target === undefined || !Pick.offers(target, norm_e)) {
        return target === undefined ? "unknown model for effort " + spec.effort : Pick.no_effort(target, spec.effort);
      }
      return Pick.on({ ...given, effort: norm_e }, given.provider, target);
    }
    return given;
  }

}
