import { ClaudeSub } from "./ClaudeSub.ts";
import { Codex } from "./Codex.ts";
import { Agy } from "./Agy.ts";
import * as config from "./Config.ts";
import { get, list, str } from "./Json.ts";
import { Pick, type Company, type Listed, type Lists, type Modality, type Pick as Picked, type Stt } from "./Pick.ts";
import type { Vendor } from "./AskAI.ts";
import { write_whole } from "./Write.ts";

// the vendors' lists of models (#229), read again once they are this old,
// or a while after one couldn't be read
const HOUR = 3600e3;
const AGAIN = 600e3;
const WAIT = 20e3;

const ROUTER = "https://openrouter.ai/api/v1";
const MODALITIES: readonly Modality[] = ["audio", "video", "file"];

// a vendor's default effort where its list names none: Anthropic's is high
// (its effort docs), OpenAI's medium (its reasoning docs)
const DEFAULT: Partial<Record<Company, string>> = { anthropic: "high", openai: "medium" };

// when the lists are due to be read again, the one reading now, the
// routes usable as they were read, and who is told of a model gone
const STATE = { due: 0, reading: null as Promise<void> | null, usable: "", told: (_: string) => {} };

export namespace Catalog {

  // what the user is told, once, of a model gone from its vendor's list
  export function on_gone(tell: (text: string) => void): void {
    STATE.told = tell;
  }

  // read again when due, or as soon as a route signs in or out; one
  // reading at a time
  export function fresh(): Promise<void> {
    if (STATE.reading === null && (Date.now() >= STATE.due || config.config_usable().join() !== STATE.usable)) {
      STATE.reading = Catalog.read().finally(() => (STATE.reading = null));
    }
    return STATE.reading ?? Promise.resolve();
  }

  // every list Ki can read now; each that can't be read keeps what it had
  // last, and is tried again AGAIN later
  export async function read(): Promise<void> {
    STATE.usable = config.config_usable().join();
    const was = config.LISTS;
    let failed = false;
    const got = <T>(p: Promise<T>) => p.catch(() => ((failed = true), null));
    const router = await Catalog.router();
    failed ||= router.failed;
    const routed: Lists = { own: was.own, router: router.models ?? was.router, stt: router.stt ?? was.stt };
    const [plan, codex, agy] = await Promise.all([got(Catalog.claude_code(routed)), got(Catalog.codex(routed)), got(Catalog.agy(routed))]);
    const own = { ...was.own, ...(plan === null ? {} : { "claude-sub": plan }), ...(codex === null ? {} : { "openai-sub": codex }), ...(agy === null ? {} : { "google-sub": agy }) };
    const now: Lists = { own, router: routed.router, stt: routed.stt };
    const gone = Catalog.gone(was, now);
    STATE.due = Date.now() + (failed ? AGAIN : HOUR);
    config.config_lists(now, gone);
    if (gone.length > 0) {
      STATE.told(gone.join(", ") + (gone.length === 1 ? " left its vendor's list of models: Ki no longer offers it." : " left their vendors' lists of models: Ki no longer offers them."));
    }
  }

  // A list that failed to refresh still counts: `now` keeps its last good copy.
  export function gone(was: Lists, now: Lists): string[] {
    const has = (l: Lists, label: string) => label.includes("/")
      ? l.router.some((m) => m.label === label)
      : (Object.keys(l.own) as Vendor[]).some((v) => l.own[v]?.some((m) => m.label === label)) || (["anthropic", "openai", "google"] as const).some((c) => Pick.routed(c, label, l) !== undefined);
    return config.OFFER.models.filter((label) => has(was, label) && !has(now, label));
  }

  async function json(url: string, headers: Record<string, string> = {}): Promise<unknown> {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(WAIT) });
    if (!res.ok) {
      throw new Error(url + ": HTTP " + res.status);
    }
    return res.json();
  }

  // OpenRouter's public lists: chat models that take tools (no :free or
  // :batch variants) and Speech-to-Text models, each tagged with whether
  // it has a Zero Data Retention endpoint
  export async function router(): Promise<{ models: Listed[] | null; stt: Stt[] | null; failed: boolean }> {
    const [models, zdr, audio] = await Promise.allSettled([json(ROUTER + "/models?sort=top-weekly"), json(ROUTER + "/endpoints/zdr"), json(ROUTER + "/audio/transcriptions/models")]);
    if (zdr.status === "rejected") {
      return { models: null, stt: null, failed: true };
    }
    const kept = new Set(list(get(zdr.value, "data")).map((e) => str(get(e, "model_id")) ?? ""));
    const chat = models.status === "rejected" ? null : list(get(models.value, "data")).flatMap((m): Listed[] => {
      const id = str(get(m, "id")) ?? "";
      if (id === "" || /:(free|batch)$/.test(id) || !list(get(m, "supported_parameters")).includes("tools")) {
        return [];
      }
      const efforts = Pick.levels(list(get(get(m, "reasoning"), "supported_efforts")).map(String));
      const def = str(get(get(m, "reasoning"), "default_effort"));
      const effort = efforts.length === 0 ? "" : def !== undefined && efforts.includes(def) ? def : efforts[Math.floor(efforts.length / 2)];
      const raw = list(get(get(m, "architecture"), "input_modalities")).map(String);
      const modalities = MODALITIES.filter((k) => raw.includes(k));
      return [{ label: id, id, efforts, effort, input: Number(get(m, "context_length")) || 0, zdr: kept.has(id), ...(modalities.length > 0 ? { modalities } : {}) }];
    });
    const stt = audio.status === "rejected" ? null : list(get(audio.value, "data")).flatMap((m): Stt[] => {
      const id = str(get(m, "id")) ?? "";
      return id === "" ? [] : [{ id, zdr: kept.has(id) }];
    });
    return { models: chat, stt, failed: chat === null || stt === null };
  }

  // Claude Code's, signed in to a Claude plan
  export async function claude_code(lists: Lists): Promise<Listed[] | null> {
    if (!config.config_usable().includes("claude-sub")) {
      return null;
    }
    const models = await Promise.race([ClaudeSub.models(), Bun.sleep(WAIT * 3).then(() => { throw new Error("Claude Code gave no models list"); })]);
    // (its aliases name a model twice: "default" and "opus", say; prefer [1m] over base)
    const by_base = new Map<string, { id: string; base: string; efforts: string[]; input: number }>();
    for (const m of models) {
      const id = m.resolvedModel ?? m.value;
      if (!id.startsWith("claude-")) {
        continue;
      }
      const base = id.replace(/\[1m\]$/, "");
      const input = id !== base ? 1e6 : 0;
      const efforts = Pick.levels(m.supportedEffortLevels ?? []);
      const prev = by_base.get(base);
      if (prev === undefined || input > prev.input) {
        by_base.set(base, { id, base, efforts: efforts.length > 0 ? efforts : (prev?.efforts ?? []), input });
      } else if (prev.efforts.length === 0 && efforts.length > 0) {
        prev.efforts = efforts;
      }
    }
    return [...by_base.values()].map((m) => Catalog.meta("anthropic", { label: Pick.claude_label(m.base), id: m.id, efforts: m.efforts, effort: "", input: m.input }, lists));
  }

  // Codex's, signed in to a ChatGPT plan
  export async function codex(lists: Lists): Promise<Listed[] | null> {
    if (!config.config_usable().includes("openai-sub")) {
      return null;
    }
    const models = await Promise.race([Codex.models(), Bun.sleep(WAIT * 3).then(() => { throw new Error("Codex gave no models list"); })]);
    // (OpenRouter's room for a model is the API's, more than a plan's)
    return models.map((m) => ({ ...Catalog.meta("openai", m, lists), input: m.input }));
  }

  // Antigravity CLI's, signed in to a Google AI plan
  export async function agy(lists: Lists): Promise<Listed[] | null> {
    if (!config.config_usable().includes("google-sub")) {
      return null;
    }
    const models = await Promise.race([Agy.models(), Bun.sleep(WAIT * 3).then(() => { throw new Error("Antigravity CLI gave no models list"); })]);
    return models.map((m) => {
      const r = Pick.google_routed(m.id, lists);
      const modalities = r?.modalities;
      return { ...m, input: m.input || r?.input || 0, ...(modalities !== undefined && modalities.length > 0 ? { modalities } : {}) };
    });
  }

  // what a vendor's list leaves out, from OpenRouter's entry for it: its
  // default effort, its input
  export function meta(company: Company, m: Listed, lists: Lists): Listed {
    const r = Pick.routed(company, m.label, lists);
    const effort = m.efforts.length === 0 ? "" : m.efforts.includes(m.effort) ? m.effort : r !== undefined && m.efforts.includes(r.effort) ? r.effort : m.efforts.includes(DEFAULT[company] ?? "") ? DEFAULT[company] ?? "" : m.efforts[0];
    return { ...m, effort, input: m.input || r?.input || 0 };
  }

  // the effort explicitly picked for a model, kept for its next pick (#229, #250)
  export function used(pick: Picked): void {
    const prev = config.EFFORTS[pick.model];
    if (pick.profile !== undefined || pick.effort === "" || (typeof prev === "object" && prev !== null && prev.effort === pick.effort)) {
      return;
    }
    config.EFFORTS[pick.model] = { effort: pick.effort };
    write_whole(config.EFFORTS_PATH, JSON.stringify(config.EFFORTS, null, 2) + "\n");
  }

}
