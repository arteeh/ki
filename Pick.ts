import type { Vendor } from "./AskAI.ts";
import { get } from "./Json.ts";

export type Pick = {
  vendor   : Vendor;
  model    : string;
  effort   : string;
  speed    : string;
  profile? : string;
};

export type Move = "model" | "effort" | "speed";

export type Modality = "audio" | "video" | "file";

// efforts: its own levels, as its vendor names them, in its order; effort:
// the one its vendor uses when a request names none; input: the most
// tokens a request's input may hold, the room the context meter measures;
// known: a list has it (else what it offers is UNKNOWN's, till one does)
type Model = { label: string; id: string; speeds: string[]; efforts: string[]; effort: string; input: number; known: boolean; modalities?: Modality[] };

// what each vendor offers of the models the user has on, as its lists say
// (#229): built by build, in the order of the user's models
export type Catalog = Partial<Record<Vendor, Model[]>>;

// efforts: the effort last used with each model (#229, #250); a string is a
// legacy Beta 5 entry of unknown provenance, an object is an explicit choice
export type Efforts = Record<string, string | { effort: string }>;

export type Profile = { id: string; name: string; falls: Fall[] };

export type Offer = { vendors: Vendor[]; models: string[]; profiles?: Profile[]; catalog: Catalog; efforts?: Efforts };

export type Fall = { vendor: Vendor; model: Model; effort?: string; speed?: string };

// a model as a vendor's list has it (Catalog.ts): label: Ki's name for it;
// zdr: whether an OpenRouter model has a Zero Data Retention endpoint
export type Listed = { label: string; id: string; efforts: string[]; effort: string; input: number; zdr?: boolean; modalities?: Modality[] };

export type Stt = { id: string; zdr?: boolean };

// the lists as last read: each route's own, where it has one, and
// OpenRouter's public ones (chat models and STT models)
export type Lists = { own: Partial<Record<Vendor, Listed[]>>; router: Listed[]; stt?: Stt[] };

export type Company = "anthropic" | "openai" | "google" | "openrouter";

export const VENDORS: Vendor[] = ["claude-sub", "openai-sub", "google-sub", "openrouter-api"];

const COMPANY: Record<Vendor, Company> = {
  "claude-sub"     : "anthropic",
  "openai-sub"     : "openai",
  "google-sub"     : "google",
  "openrouter-api" : "openrouter",
};

// a plan's route offers only what its own list has
const PLANS: Vendor[] = ["claude-sub", "openai-sub", "google-sub"];

// each company's models on OpenRouter, by id: anthropic/claude-opus-5.5 is
// Anthropic's opus-5.5; Google's plan has only its own (#202: Gemini paid
// per token is OpenRouter's)
const ROUTED: Partial<Record<Company, string>> = { anthropic: "anthropic/claude-", openai: "openai/", openrouter: "" };

// what a model nobody's list has yet is taken to offer, till one loads
const UNKNOWN = { efforts: ["low", "medium", "high", "xhigh", "max"], effort: "medium", input: 272e3 };

const SPEEDS = ["slow", "fast"];

// every model's efforts, from least to most thought: a profile's fallback
// without the picked one goes on at its closest (#219)
const LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

// ultra delegates to Codex's own agents (#197); persistent enables Codex's 24h mode targeting disabled built-in tools (#301)
const CODEX_SKIP_EFFORTS = new Set(["ultra", "persistent"]);

export namespace Pick {

  export function codex_efforts(raw: readonly string[], def: string): { efforts: string[]; effort: string } {
    const efforts = raw.filter((e) => !CODEX_SKIP_EFFORTS.has(e));
    return { efforts, effort: efforts.includes(def) ? def : efforts[0] ?? "" };
  }

  // exact match ignoring case, else closest on LEVELS (tie to the lesser),
  // else the model's default; always returns the destination's advertised
  // spelling (#219, #250)
  export function closest(model: Model, effort: string): string {
    if (model.efforts.length === 0) {
      return "";
    }
    const low = effort.toLowerCase();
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

  // Claude's ids: claude-opus-5-5 (or claude-opus-5-5-20260921) is
  // opus-5.5, claude-3-5-sonnet is 3.5-sonnet
  export function claude_label(id: string): string {
    return id.replace(/^claude-/, "").replace(/\[1m\]$/, "").replace(/-\d{8}$/, "").replace(/(\d)-(?=\d)/g, "$1.");
  }

  // its efforts in LEVELS's order
  export function levels(efforts: string[]): string[] {
    return LEVELS.filter((e) => efforts.includes(e));
  }

  // the company whose block a model the user has on is in: an OpenRouter
  // id has a /; else the one whose list has it; else by its name
  export function company(label: string, lists: Lists): Company {
    if (label.includes("/")) {
      return "openrouter";
    }
    const has = (c: Company) => VENDORS.some((v) => COMPANY[v] === c && lists.own[v]?.some((m) => m.label === label)) || Pick.routed(c, label, lists) !== undefined;
    return has("anthropic") ? "anthropic" : has("openai") ? "openai" : has("google") ? "google" : /^(gpt|o\d|codex|chatgpt)/.test(label) ? "openai" : /^gemini/.test(label) ? "google" : "anthropic";
  }

  // OpenRouter's entry for a company's model, as that company names it
  export function routed(company: Company, label: string, lists: Lists): Listed | undefined {
    const prefix = ROUTED[company];
    const m = prefix === undefined ? undefined : lists.router.find((r) => r.label === prefix + label);
    return m === undefined ? undefined : { ...m, label };
  }

  export function google_routed(id: string, lists: Lists): Listed | undefined {
    const target = id.startsWith("claude-")
      ? "anthropic/claude-" + Pick.claude_label(id)
      : id.startsWith("gpt-")
        ? "openai/" + id.replace(/-(?:low|medium|high)$/, "")
        : "google/" + id;
    return lists.router.find((r) => r.label === target);
  }

  // what each vendor offers of models, as lists say: a plan only what its
  // own list has, once it has one; OpenRouter, with zdr on, only models
  // with a Zero Data Retention endpoint
  export function build(lists: Lists, models: string[], vendors: Vendor[], zdr: boolean): Catalog {
    return Object.fromEntries(vendors.map((v) => [v, models.flatMap((label): Model[] => {
      const own = lists.own[v];
      const mine = own?.find((m) => m.label === label);
      if (PLANS.includes(v)) {
        if (own !== undefined) {
          if (mine === undefined) {
            return [];
          }
        } else if (label.includes("/") || (Pick.routed(COMPANY[v], label, lists) === undefined && Pick.company(label, lists) !== COMPANY[v])) {
          return [];
        }
      } else if (v === "openrouter-api" && !label.includes("/")) {
        return [];
      }
      const listed = mine ?? (v === "openrouter-api" ? lists.router.find((m) => m.label === label) : Pick.routed(COMPANY[v], label, lists));
      const meta = listed ?? { label, id: label, ...UNKNOWN };
      // (a model not known to have a Zero Data Retention endpoint has none)
      if (v === "openrouter-api" && zdr && meta.zdr !== true) {
        return [];
      }
      const speeds = v === "openai-sub" ? SPEEDS : ["slow"];
      const id = mine?.id ?? (COMPANY[v] === "anthropic" ? "claude-" + label.replace(/\./g, "-") : label);
      const fallback = v === "google-sub" ? Pick.google_routed(id, lists) : undefined;
      const raw_mods = v === "openrouter-api" ? meta.modalities : v === "google-sub" ? (meta.modalities ?? fallback?.modalities) : v === "openai-sub" ? mine?.modalities : undefined;
      const modalities = (raw_mods?.length ?? 0) > 0 ? raw_mods : undefined;
      const input = meta.input || fallback?.input || UNKNOWN.input;
      const { efforts, effort } = v === "openai-sub" ? Pick.codex_efforts(meta.efforts, meta.effort) : { efforts: meta.efforts, effort: meta.effort };
      return [{ label, id, speeds, efforts, effort, input, known: listed !== undefined, ...(modalities === undefined ? {} : { modalities }) }];
    })]));
  }

  // the models a company's lists name (#229): its routes' own and
  // OpenRouter's of it; OpenRouter's all, those with a Zero Data Retention
  // endpoint while zdr is on
  export function known(lists: Lists, company: Company, zdr: boolean): Listed[] {
    if (company === "openrouter") {
      return lists.router.filter((m) => !zdr || m.zdr === true);
    }
    const own = VENDORS.filter((v) => COMPANY[v] === company).flatMap((v) => lists.own[v] ?? []);
    const prefix = ROUTED[company];
    const routed = prefix === undefined ? [] : lists.router.filter((m) => m.label.startsWith(prefix)).map((m) => ({ ...m, label: m.label.slice(prefix.length) }));
    return [...own, ...routed].filter((m, k, all) => all.findIndex((x) => x.label === m.label) === k);
  }

  export function model(catalog: Catalog, vendor: Vendor, label: string): Model | undefined {
    return catalog[vendor]?.find((m) => m.label === label);
  }

  export function modalities(run: Pick, catalog: Catalog): Modality[] {
    return catalog[run.vendor]?.find((m) => m.id === run.model || m.label === run.model)?.modalities ?? [];
  }

  // remembered effort for model: explicit choices always win when supported;
  // legacy Beta 5 string entries equal to any known vendor default for this
  // model (or on an unlisted model) are ignored so autosaves don't trump carry (#250)
  export function saved(model: Model, efforts: Efforts, catalog?: Catalog): string | undefined {
    if (!Object.hasOwn(efforts, model.label)) {
      return undefined;
    }
    const raw = efforts[model.label];
    const explicit = typeof raw !== "string";
    const value = explicit ? raw.effort : raw;
    const hit = model.efforts.find((e) => e.toLowerCase() === value.toLowerCase());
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

  // case-insensitive resolution of a configured effort pin to the model's
  // advertised wire spelling (or as-is for an unlisted model)
  export function take(model: Model, effort: string): string | null {
    if (model.efforts.length === 0) {
      return effort === "" ? "" : null;
    }
    const low = effort.toLowerCase();
    const hit = model.efforts.find((e) => e.toLowerCase() === low);
    if (hit !== undefined) {
      return hit;
    }
    return !model.known && (effort === "" || LEVELS.includes(low)) ? (effort === "" ? "" : low) : null;
  }

  // on another model: keep an explicit remembered effort for it, else carry
  // the current effort to its exact or closest supported level, else its
  // vendor default (#229, #250)
  export function on(pick: Pick, vendor: Vendor, model: Model, efforts: Efforts = {}, catalog?: Catalog): Pick {
    const below = SPEEDS.slice(0, SPEEDS.indexOf(pick.speed) + 1);
    const speed = below.filter((s) => model.speeds.includes(s)).pop() ?? "slow";
    const saved = Pick.saved(model, efforts, catalog);
    const effort = model.efforts.length === 0 ? ""
      : pick.vendor === vendor && pick.model === model.label && pick.effort !== "" ? Pick.closest(model, pick.effort)
      : saved !== undefined ? saved
      : pick.effort !== "" ? Pick.closest(model, pick.effort)
      : model.effort;
    return { ...pick, vendor, model: model.label, effort, speed };
  }

  // a model without effort control has none: its effort is ""
  export function offers(model: Model, effort: string): boolean {
    return model.efforts.length === 0 ? effort === "" : model.efforts.includes(effort);
  }

  export function no_effort(model: Model, effort: string): string {
    return model.label + " has no effort " + effort + (model.efforts.length === 0 ? ", nor any other" : "; one of " + model.efforts.join(", "));
  }

  // in the order of labels, the user's
  export function models(catalog: Catalog, vendors: Vendor[], labels: string[]): Array<[Vendor, Model]> {
    return vendors.flatMap((v) => labels.flatMap((l): Array<[Vendor, Model]> => {
      const m = Pick.model(catalog, v, l);
      return m === undefined ? [] : [[v, m]];
    }));
  }

  export function options(pick: Pick, move: Move, offer: Offer): Array<[string, Pick]> {
    const model = Pick.model(offer.catalog, pick.vendor, pick.model);
    const { profile: _, ...plain } = pick;
    const all = Pick.models(offer.catalog, offer.vendors, offer.models).map(([v, m]): [string, Pick] => [m.label, Pick.on(plain, v, m, offer.efforts, offer.catalog)]);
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
    const mine = ([, p]: [string, Pick]) => p.profile === undefined && p.vendor === pick.vendor;
    const low = to.toLowerCase();
    const same = list.filter(([part, p]) => part === to || (p.profile === undefined && p.vendor + ":" + part === to));
    const exact = list.filter(([part, p]) => part.toLowerCase() === low || (p.profile === undefined && (p.vendor + ":" + part).toLowerCase() === low));
    const like = list.filter(([part]) => part.toLowerCase().includes(low));
    const one  = like.length === 1 ? like[0] : like.filter(mine).length === 1 ? like.find(mine) : undefined;
    const hit  = same.find(mine) ?? same[0] ?? exact.find(mine) ?? exact[0] ?? one;
    return hit === undefined ? null : hit[1];
  }

  export function label(pick: Pick): string {
    return [pick.vendor, pick.model, pick.effort, pick.speed].join(":");
  }

  // as the vendor names its model
  export function ask(pick: Pick, catalog: Catalog): Pick {
    const model = Pick.model(catalog, pick.vendor, pick.model);
    return { ...pick, model: model?.id ?? pick.model };
  }

  export function named(run: Pick, catalog: Catalog): Pick {
    const model = catalog[run.vendor]?.find((m) => m.id === run.model);
    return { ...run, model: model?.label ?? run.model };
  }

  export function falls(run: Pick, falls: Fall[], catalog: Catalog, efforts: Efforts = {}): Pick[] {
    const own = { vendor: run.vendor, model: run.model, effort: run.effort, speed: run.speed };
    const named = Pick.named(own, catalog);
    const list = falls.map((f) => {
      const on = Pick.on(named, f.vendor, f.model, efforts, catalog);
      return Pick.ask({ ...on, effort: f.effort ?? on.effort, speed: f.speed ?? on.speed }, catalog);
    });
    return [own, ...list].filter((p, k, all) => all.findIndex((q) => q.vendor === p.vendor && q.model === p.model) === k);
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
    const on = Pick.on(pick, first.vendor, first.model, offer.efforts, offer.catalog);
    return { ...on, effort: first.effort ?? on.effort, speed: first.speed ?? on.speed, profile: id };
  }

  export function profile(id: string, offer: Offer, effort: string, speed: string): Pick | null {
    const first = Pick.first(id, offer);
    if (first === undefined) {
      return null;
    }
    const on = Pick.on({ vendor: first.vendor, model: first.model.label, effort, speed }, first.vendor, first.model);
    return { ...on, effort: first.effort ?? on.effort, speed: first.speed ?? on.speed, profile: id };
  }

  export function read(x: unknown, offer: Offer): Pick | null {
    const [profile, effort, speed, label] = [get(x, "profile"), get(x, "effort"), get(x, "speed"), get(x, "model")];
    if (profile !== undefined) {
      const first = typeof profile === "string" ? Pick.first(profile, offer) : undefined;
      return typeof profile === "string" && first !== undefined && typeof effort === "string" && Pick.takes(first.model, effort) ? Pick.profile(profile, offer, effort, String(speed)) : null;
    }
    const vendor = offer.vendors.find((v) => v === get(x, "vendor"));
    if (vendor === undefined || typeof label !== "string" || !offer.models.includes(label)) {
      return null;
    }
    const model = Pick.model(offer.catalog, vendor, label);
    if (model === undefined || typeof effort !== "string" || !Pick.takes(model, effort) || typeof speed !== "string" || !Pick.takes_speed(model, speed)) {
      return null;
    }
    return { vendor, model: label, effort, speed };
  }

  // an effort a pick of it keeps: one it offers; for one no list has yet,
  // any effort, kept as it was picked till a list says (#229)
  export function takes(model: Model, effort: string): boolean {
    return Pick.offers(model, effort) || (!model.known && (effort === "" || LEVELS.includes(effort)));
  }

  export function takes_speed(model: Model, speed: string): boolean {
    return model.speeds.includes(speed) || (!model.known && SPEEDS.includes(speed));
  }

  export function profile_read(text: string, offer: Offer): Pick | null {
    const parts = text.split(":");
    if (parts.length > 3) {
      return null;
    }
    const [id, effort, speed] = parts;
    const first = Pick.first(id, offer);
    if (first === undefined) {
      return null;
    }
    if (effort === undefined) {
      return Pick.profile(id, offer, "medium", "slow");
    }
    const effort_ok = first.effort !== undefined ? effort === first.effort : Pick.takes(first.model, effort);
    const speed_ok = speed === undefined || (first.speed !== undefined ? speed === first.speed : Pick.takes_speed(first.model, speed));
    return effort_ok && speed_ok ? Pick.profile(id, offer, effort, speed ?? "slow") : null;
  }

  // a pick its model no longer takes as it is, at the closest effort and
  // the fastest speed up to its own that the model offers
  export function mend(x: { vendor: string; model: string; effort: string; speed: string }, offer: Offer): Pick | null {
    const vendor = offer.vendors.find((v) => v === x.vendor);
    const model = vendor === undefined || !offer.models.includes(x.model) ? undefined : Pick.model(offer.catalog, vendor, x.model);
    if (vendor === undefined || model === undefined) {
      return null;
    }
    const on = Pick.on({ vendor, model: model.label, effort: x.effort, speed: SPEEDS.includes(x.speed) ? x.speed : "slow" }, vendor, model);
    return { ...on, effort: Pick.closest(model, x.effort) };
  }

  // a profile's is its first model's, which its pick names, as if that
  // were picked alone: a fallback that refuses a turn as too long says so
  // then (#213); a model no list has, UNKNOWN's
  export function input(pick: Pick, catalog: Catalog): number {
    return Pick.model(catalog, pick.vendor, pick.model)?.input ?? UNKNOWN.input;
  }

  export function first(id: string, offer: Offer): Fall | undefined {
    return Pick.profile_of(id, offer)?.falls[0];
  }

  // the offered model a pick names
  export function named_model(x: unknown, offer: Offer): Model | undefined {
    const [profile, label] = [get(x, "profile"), get(x, "model")];
    const vendor = offer.vendors.find((v) => v === get(x, "vendor"));
    if (profile !== undefined) {
      return typeof profile === "string" ? Pick.first(profile, offer)?.model : undefined;
    }
    return vendor === undefined || typeof label !== "string" || !offer.models.includes(label) ? undefined : Pick.model(offer.catalog, vendor, label);
  }

  // why read refuses a pick, when for its effort
  export function refused(x: unknown, offer: Offer): string | null {
    const model = Pick.named_model(x, offer);
    const effort = get(x, "effort");
    return model !== undefined && typeof effort === "string" && !Pick.takes(model, effort) ? Pick.no_effort(model, effort) : null;
  }

  export function default_pick(offer: Offer): Pick {
    const vendor = offer.vendors.find((v) => (offer.catalog[v] ?? []).length > 0);
    const model = vendor === undefined ? undefined : offer.catalog[vendor]?.[0];
    if (vendor === undefined || model === undefined) {
      return { vendor: offer.vendors[0] ?? VENDORS[0], model: "", effort: "", speed: "slow" };
    }
    return { vendor, model: model.label, effort: model.effort, speed: "slow" };
  }

  // one saved by an older Ki at an effort its model doesn't have loads at
  // the closest supported effort, else the model's default
  export function load(saved: object | null, offer: Offer, def: Pick): Pick {
    const x = saved ?? def;
    const model = Pick.named_model(x, offer);
    const raw = get(x, "effort");
    const effort = model === undefined ? "" : typeof raw === "string" && raw !== "" ? Pick.closest(model, raw) : model.effort;
    return Pick.read(x, offer) ?? (model === undefined ? null : Pick.read({ ...x, effort }, offer)) ?? def;
  }

  export function alone({ vendor, model, effort, speed }: Pick): Pick {
    return { vendor, model, effort, speed };
  }

  export function offered_vendors(offer: Offer): Vendor[] {
    const offered = new Set(Pick.models(offer.catalog, offer.vendors, offer.models).map(([v]) => v));
    return VENDORS.filter((v) => offered.has(v));
  }

  export function catalog_text(offer: Offer): string {
    const by_vendor = new Map<Vendor, Map<string, string[]>>();
    for (const [v, m] of Pick.models(offer.catalog, offer.vendors, offer.models)) {
      const levels = m.efforts.length === 0 ? "none" : m.efforts.join(", ");
      const groups = by_vendor.get(v) ?? new Map<string, string[]>();
      by_vendor.set(v, groups);
      const list = groups.get(levels) ?? [];
      if (!list.includes(m.label)) {
        list.push(m.label);
      }
      groups.set(levels, list);
    }
    const lines: string[] = [];
    for (const v of VENDORS) {
      const groups = by_vendor.get(v);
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

  export function resolve(base: Pick, spec: { vendor: string | null; model: string | null; effort: string | null }, offer: Offer): Pick | string {
    if (spec.vendor !== null && spec.model === null) {
      return "vendor requires model";
    }
    if (spec.vendor === null && spec.model === null && spec.effort === null) {
      return base;
    }
    const offered = Pick.models(offer.catalog, offer.vendors, offer.models);
    const valid_vendors = Pick.offered_vendors(offer);
    let given: Pick = base;
    let target = Pick.model(offer.catalog, base.vendor, base.model);
    if (spec.vendor !== null && spec.model !== null) {
      const vendor = valid_vendors.find((v) => v === spec.vendor);
      if (vendor === undefined) {
        return "no configured vendor " + spec.vendor + (valid_vendors.length > 0 ? "; one of " + valid_vendors.join(", ") : " (no models configured)");
      }
      const hit = offered.find(([v, m]) => v === vendor && m.label === spec.model);
      if (hit === undefined) {
        const theirs = [...new Set(offered.filter(([v]) => v === vendor).map(([, m]) => m.label))].sort();
        return "vendor " + vendor + " does not offer model " + spec.model + "; offered: " + theirs.join(", ");
      }
      target = hit[1];
      given = Pick.on(Pick.alone(base), hit[0], hit[1], offer.efforts, offer.catalog);
    } else if (spec.model !== null) {
      const matches = valid_vendors.flatMap((v) => {
        const hit = offered.find(([ov, m]) => ov === v && m.label === spec.model);
        return hit === undefined ? [] : [hit];
      });
      if (matches.length === 0) {
        const all = valid_vendors.map((v) => v + ": " + [...new Set(offered.filter(([ov]) => ov === v).map(([, m]) => m.label))].sort().join(", ")).join("; ");
        return "no configured model " + spec.model + (all === "" ? " (no models configured)" : "; configured: " + all);
      }
      const hit = matches.length === 1 ? matches[0] : matches.find(([v]) => v === base.vendor);
      if (hit === undefined) {
        return "model " + spec.model + " is offered by multiple vendors (" + matches.map(([v]) => v).join(", ") + "); specify vendor";
      }
      target = hit[1];
      given = Pick.on(Pick.alone(base), hit[0], hit[1], offer.efforts, offer.catalog);
    }
    if (spec.effort !== null) {
      if (target === undefined || !Pick.offers(target, spec.effort)) {
        return target === undefined ? "unknown model for effort " + spec.effort : Pick.no_effort(target, spec.effort);
      }
      return Pick.on({ ...given, effort: spec.effort }, given.vendor, target);
    }
    return given;
  }

}
