import { ClaudeSub } from "./ClaudeSub.ts";
import { Codex } from "./Codex.ts";
import { Agy } from "./Agy.ts";
import * as config from "./Config.ts";
import { get, list, str } from "./Json.ts";
import { COMPANY, Pick, type Company, type Listed, type Lists, type Pick as Picked } from "./Pick.ts";
import type { Vendor } from "./AskAI.ts";
import { write_whole } from "./Write.ts";

// the vendors' lists of models (#229), read again once they are this old,
// or a while after one couldn't be read
const HOUR = 3600e3;
const AGAIN = 600e3;
const WAIT = 20e3;

const ROUTER = "https://openrouter.ai/api/v1";
const ANTHROPIC = "https://api.anthropic.com/v1/models?limit=1000";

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
    const router = await got(Catalog.router());
    const routed: Lists = { own: was.own, router: router ?? was.router };
    const [api, plan, codex, agy] = await Promise.all([got(Catalog.anthropic(routed)), got(Catalog.claude_code(routed)), got(Catalog.codex(routed)), got(Catalog.agy())]);
    const own = { ...was.own, ...(api === null ? {} : { "claude-api": api }), ...(plan === null ? {} : { "claude-sub": plan }), ...(codex === null ? {} : { "openai-sub": codex }), ...(agy === null ? {} : { "google-sub": agy }) };
    const now: Lists = { own, router: routed.router };
    const gone = Catalog.gone(was, now, { "claude-api": api !== null, "claude-sub": plan !== null, "openai-sub": codex !== null, "google-sub": agy !== null }, router !== null);
    STATE.due = Date.now() + (failed ? AGAIN : HOUR);
    config.config_lists(now, gone);
    if (gone.length > 0) {
      STATE.told(gone.join(", ") + (gone.length === 1 ? " left its vendor's list of models: Ki no longer offers it." : " left their vendors' lists of models: Ki no longer offers them."));
    }
  }

  // the models the user has on that a list read now no longer has, though
  // it had them, nor any other list of their company read now
  export function gone(was: Lists, now: Lists, read: Partial<Record<Vendor, boolean>>, router: boolean): string[] {
    const models = config.OFFER.models;
    return models.filter((label) => {
      const c = Pick.company(label, was);
      const lists = (Object.keys(read) as Vendor[]).filter((v) => read[v] === true && COMPANY[v] === c);
      const had = (l: Lists) => [...lists.map((v) => l.own[v]?.some((m) => m.label === label) === true), router && (c === "openrouter" ? l.router.some((m) => m.label === label) : Pick.routed(c, label, l) !== undefined)];
      const before = had(was);
      const after = had(now);
      return before.some((x, k) => x && !after[k]) && !after.some(Boolean);
    });
  }

  async function json(url: string, headers: Record<string, string> = {}): Promise<unknown> {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(WAIT) });
    if (!res.ok) {
      throw new Error(url + ": HTTP " + res.status);
    }
    return res.json();
  }

  // OpenRouter's public list: the models that take tools, no :free or
  // :batch variants, with whether one has a Zero Data Retention endpoint
  export async function router(): Promise<Listed[]> {
    const [models, zdr] = await Promise.all([json(ROUTER + "/models"), json(ROUTER + "/endpoints/zdr")]);
    const kept = new Set(list(get(zdr, "data")).map((e) => str(get(e, "model_id")) ?? ""));
    return list(get(models, "data")).flatMap((m): Listed[] => {
      const id = str(get(m, "id")) ?? "";
      if (id === "" || /:(free|batch)$/.test(id) || !list(get(m, "supported_parameters")).includes("tools")) {
        return [];
      }
      const efforts = Pick.levels(list(get(get(m, "reasoning"), "supported_efforts")).map(String));
      const def = str(get(get(m, "reasoning"), "default_effort"));
      const effort = efforts.length === 0 ? "" : def !== undefined && efforts.includes(def) ? def : efforts[Math.floor(efforts.length / 2)];
      return [{ label: id, id, efforts, effort, input: Number(get(m, "context_length")) || 0, zdr: kept.has(id) }];
    });
  }

  // Anthropic's own, with an Anthropic key
  export async function anthropic(lists: Lists): Promise<Listed[] | null> {
    const key = config.KEYS.anthropic;
    if (key === "") {
      return null;
    }
    const out = await json(ANTHROPIC, { "x-api-key": key, "anthropic-version": "2023-06-01" });
    return list(get(out, "data")).flatMap((m): Listed[] => {
      const id = str(get(m, "id")) ?? "";
      const caps = get(get(m, "capabilities"), "effort");
      const efforts = get(caps, "supported") === true ? Pick.levels(Object.keys(caps as object).filter((e) => get(get(caps, e), "supported") === true)) : [];
      const label = Pick.claude_label(id);
      return id === "" ? [] : [Catalog.meta("anthropic", { label, id, efforts, effort: "", input: Number(get(m, "max_input_tokens")) || 0 }, lists)];
    });
  }

  // Claude Code's, signed in to a Claude plan
  export async function claude_code(lists: Lists): Promise<Listed[] | null> {
    if (!config.config_usable().includes("claude-sub")) {
      return null;
    }
    const models = await Promise.race([ClaudeSub.models(), Bun.sleep(WAIT * 3).then(() => { throw new Error("Claude Code gave no models list"); })]);
    // (its aliases name a model twice: "default" and "opus", say)
    return models.flatMap((m): Listed[] => {
      const id = m.resolvedModel ?? m.value;
      if (!id.startsWith("claude-") || models.find((x) => (x.resolvedModel ?? x.value) === id) !== m) {
        return [];
      }
      const label = Pick.claude_label(id.replace(/\[1m\]$/, ""));
      const own = lists.own["claude-api"]?.find((x) => x.label === label);
      return [Catalog.meta("anthropic", { label, id: id.replace(/\[1m\]$/, ""), efforts: Pick.levels(m.supportedEffortLevels ?? []), effort: "", input: own?.input ?? 0, fast: m.supportsFastMode === true }, lists)];
    });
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
  export async function agy(): Promise<Listed[] | null> {
    if (!config.config_usable().includes("google-sub")) {
      return null;
    }
    return Promise.race([Agy.models(), Bun.sleep(WAIT * 3).then(() => { throw new Error("Antigravity CLI gave no models list"); })]);
  }

  // what a vendor's list leaves out, from OpenRouter's entry for it: its
  // default effort, its input
  export function meta(company: Company, m: Listed, lists: Lists): Listed {
    const r = Pick.routed(company, m.label, lists);
    const effort = m.efforts.length === 0 ? "" : m.efforts.includes(m.effort) ? m.effort : r !== undefined && m.efforts.includes(r.effort) ? r.effort : m.efforts.includes(DEFAULT[company] ?? "") ? DEFAULT[company] ?? "" : m.efforts[0];
    return { ...m, effort, input: m.input || r?.input || 0 };
  }

  // the effort last used with a model, kept for its next pick (#229)
  export function used(pick: Picked): void {
    if (pick.profile !== undefined || pick.effort === "" || config.EFFORTS[pick.model] === pick.effort) {
      return;
    }
    config.EFFORTS[pick.model] = pick.effort;
    write_whole(config.EFFORTS_PATH, JSON.stringify(config.EFFORTS, null, 2) + "\n");
  }

}
