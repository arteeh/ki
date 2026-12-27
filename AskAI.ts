import { Agent } from "./Agent.ts";
import { Agy } from "./Agy.ts";
import { ClaudeSub } from "./ClaudeSub.ts";
import { Codex } from "./Codex.ts";
import { stream_lines } from "./Clip.ts";
import { Machine } from "./Machine.ts";
import { OpenAI } from "./OpenAI.ts";
import { Pick, type Modality } from "./Pick.ts";
import * as Prompts from "./Prompts.ts";
import * as config from "./Config.ts";
import { err_why } from "./Err.ts";
import { get, text_of } from "./Json.ts";
import type { At } from "./View.ts";

export type Kind = "user" | "work" | "mind" | "reply" | "tool" | "echo" | "note" | "team";

export type SubProvider = "claude-sub" | "openai-sub" | "google-sub";

export type Provider = string;

export type Img = { type: string; data: string };

export type Media = { path: string; name: string; type: string; kind: Modality; missing?: true };

export type Say = { text: string; imgs: Img[]; media?: Media[] };

// a message with who sent it, as the prompts name them (prompts/prompt.md)
export type Said = Say & { from: string };

export type Block = { text: string; mark: boolean; imgs?: Img[]; media?: Media[]; past?: boolean; dynamic?: true };

export type Warm = {
  env   : string[];
  delta : Block[];
  from  : number;
  at    : () => number;
  drain : () => Promise<void>;
  clean : boolean;
};

type Context = {
  at    : () => number;
  bytes : (from: number, to: number) => number;
};

// system: the part every agent shares, which ends a cache entry; own:
// the agent's own part after it; handoff: the turn's progress before this
// call, after its blocks (AskAI.handoff); taken: the messages steered into
// this call so far, for a new Claude Code to start with
export type Ask = Pick & {
  system    : string;
  own?      : string;
  blocks    : Block[];
  handoff?  : Block[];
  searches  : boolean;
  server    : string;
  patient?  : boolean;
  yields?   : boolean;
  fallback? : boolean;
  no_wait?  : boolean;
  // a temporary agent that has done nothing yet: a long usage limit ends its
  // call immediately so its manager can try another model (#201)
  fresh?    : boolean;
  talk?     : boolean;
  repick?   : () => Pick;
  used?     : (tokens: number, at?: number) => void;
  cut?      : () => boolean;
  context?  : Context;
  steer?    : Steer;
  taken?    : Say[];
  limits?   : number;
  who?      : string;
  chat?     : string;
  warm?     : Warm;
  // ask for the model's reasoning text, to show it (Show thinking as the
  // run starts); else the model reasons all the same, its text left out
  minds?    : boolean;
};

export type Picked = { sig: string; k: number };

export type Asked = Omit<Ask, "used" | "cut"> & { used?: (tokens: number, by: Pick, at?: number) => void; cut?: (by: Pick) => boolean; start?: Picked };

type Prefix = { warm_until: number; writing: Promise<void> | null };

export type Flight = { begun: () => void; end: () => void };

export type Staged = { says: Said[]; commit: () => Promise<void>; release: () => void };

// the messages that come in while a call works, which it puts in its next
// request: pending says one waits, take logs and hands them over, stage peeks
// for two-phase injection and commits after preceding tool echoes are logged
export type Steer = { pending: () => boolean; take: () => Promise<Said[]>; stage?: () => Staged | null };

// why: the reason the vendor or Claude Code gave, if any (#201)
export type Parked = { until: number; known: boolean; provider: Provider; why?: string };

export type Again = { why: string; until: number; limit: boolean };

// why a model refused the call for a while: its usage limit, its credit
// gone, or a rate limit
export type Cap = "usage" | "credit" | "rate";

export type Event =
  | { $: "Delta"; kind: Kind; text: string; fresh?: boolean; at?: At }
  | { $: "Entry"; kind: Kind; text: string; of?: string; queued?: boolean; imgs?: Img[]; media?: Media[] }
  | { $: "Start"; of: string }
  | { $: "Limit"; limit: Parked | null }
  | { $: "Again"; again: Again | null }
  | { $: "Run"; run: Pick; from: Pick | null };

type Progress = Extract<Event, { $: "Entry" }> | Say;

export type End = {
  ok     : boolean;
  text   : string;
  why?   : string;
  stop?  : "fail" | "lost" | "down";
  off?   : boolean;
  acted? : boolean;
  cap?   : Cap;
  until? : number;
  long?  : boolean;
  cut?   : boolean;
  limits?: number;
  provider?: Provider;
  picked?: Picked;
};

export type Try = {
  wake : () => void;
  stop : () => void;
  done : Promise<End>;
};

export type Call = Try;

export const AGAIN = 60e3;


// the longest a patient call waits for a refusal to lift (a ChatGPT
// plan's limits last a week at most)
const WEEK = 7 * 86400e3;

// how long OpenRouter keeps a cache entry unused, in ms, as single flight
// counts it (the plans' harnesses cache on their own): an hour for
// Anthropic's models on chat calls (5m for compactor/import,
// OpenAI.ts body), five minutes at least for others
const OPENROUTER_TTL = 300e3;
const ROUTED_HOUR = /^anthropic\//;

const PREFIXES = new Map<string, Prefix>();

const UNLED: Flight = { begun: () => {}, end: () => {} };
export const is_compactor = (who?: string): boolean => who === "compactor" || who === "import";

// a limit a model refused with: when it lifts, the vendor's reason, and how
// many in a row
type Reset = { until?: number; why?: string; limits: number };

export namespace AskAI {

  export function ask(ask: Asked, on: (ev: Event) => void): Call {
    const halt = new AbortController();
    const wake = () => call.wake();
    const stop = () => {
      halt.abort();
      call.stop();
    };
    const { promise, resolve } = Promise.withResolvers<End>();
    const out: Call = { wake, stop, done: promise };
    const { start, used: on_used, cut: on_cut, ...base } = ask;
    let picks = AskAI.falls(ask, ask.who);
    let whys: (string | null)[] = picks.map(() => null);
    let served: Pick | null = null;
    const progress: Progress[] = [];
    const started = new Set<string>();
    const taken: Say[] = [];
    let handoff: Block[] = [];
    let seen_steers = 0;
    let acted = false;
    const remember_steers = () => {
      progress.push(...taken.slice(seen_steers));
      seen_steers = taken.length;
    };
    // what a turn (Run's) did so far goes into the next call's request; a
    // summary starts over
    const turn = ask.steer !== undefined;
    const carry = () => {
      remember_steers();
      handoff = AskAI.handoff(progress, started);
      taken.splice(0);
      seen_steers = 0;
    };
    // the refusal of this round whose limit lifts first
    let held: (Reset & { pick: Pick; provider: Provider }) | undefined;
    const hold = (pick: Pick, reset: Reset) => {
      if (held === undefined || (reset.until ?? Infinity) < (held.until ?? Infinity)) {
        held = { ...reset, pick, provider: pick.provider };
      }
    };
    const order_of = (len: number, offset = 0): number[] => Array.from({ length: len }, (_, i) => (offset + i) % len);
    const offset = start !== undefined && start.sig === AskAI.sig(picks) && Number.isInteger(start.k) && start.k > 0 && start.k < picks.length ? start.k : 0;
    let order = order_of(picks.length, offset);
    let step = 0;
    let limits = ask.limits ?? 0;
    const go = (): Try => {
      const k = order[step];
      const run = picks[k];
      const named = Pick.named(run, config.OFFER.catalog);
      const first = Pick.named(picks[0], config.OFFER.catalog);
      const from = served !== null ? (Pick.label(served) === Pick.label(named) ? null : served) : k > 0 ? first : null;
      let heard = picks.length === 1;
      const hear = (ev: Event) => {
        remember_steers();
        if (ev.$ === "Start") {
          started.add(ev.of);
        } else if (turn && ev.$ === "Entry" && (ev.kind === "reply" || ev.kind === "tool" || ev.kind === "echo")) {
          progress.push(ev);
        }
        if (!heard && (ev.$ === "Delta" || (ev.$ === "Entry" && ev.kind !== "mind"))) {
          heard = true;
          served = named;
          on({ $: "Run", run: named, from });
        }
        on(ev);
      };
      const fallback = step < order.length - 1;
      const used = on_used === undefined ? undefined : (tokens: number, at?: number) => on_used(tokens, named, at);
      const cut = on_cut === undefined ? undefined : () => on_cut(named);
      return AskAI.start({ ...base, ...run, handoff, taken, fallback, limits, fresh: ask.fresh && !acted, used, cut }, hear);
    };
    let call = go();
    const run = async (): Promise<End> => {
      let end = await call.done;
      for (;;) {
        const k = order[step];
        const failed = !end.ok && end.stop !== "fail" && end.stop !== "lost" && !halt.signal.aborted;
        const off = failed && end.off === true;
        const unset = failed && end.stop === undefined;
        const cap = off ? end.cap ?? null : null;
        const reset = failed && end.limits !== undefined ? { until: end.until, why: end.why, limits: end.limits } : undefined;
        whys[k] = failed ? end.text : null;
        acted ||= end.acted === true;
        const left = picks[k];
        if (reset !== undefined) {
          hold(left, reset);
        }
        const moved = failed && ask.patient === true && ask.repick !== undefined ? AskAI.falls(ask.repick(), ask.who) : picks;
        const repicked = !AskAI.same(moved, picks);
        const next = !repicked && (off || unset) && (cap !== null || end.acted !== true) && step < order.length - 1;
        const wait = failed && !repicked && !next && ask.patient === true;
        if (repicked || next || wait) {
          carry();
        }
        if (repicked) {
          picks = moved;
          whys = picks.map(() => null);
          held = undefined;
        }
        const limited = reset !== undefined;
        if (wait) {
          const ms = Math.min(WEEK, Math.max(AGAIN, limited ? (held?.until ?? 0) - Date.now() : 0));
          const by = limited ? held?.pick ?? left : left;
          const label = Pick.named(by, config.OFFER.catalog).model;
          const why = (label === "" ? "" : by.provider + ":" + label + ": ") + (limited ? "usage limit" : end.why ?? end.text);
          on({ $: "Again", again: { why, until: Date.now() + ms, limit: limited } });
          await AskAI.nap_till_woken(ask, picks, ms, halt.signal);
          const now = ask.repick === undefined || halt.signal.aborted ? picks : AskAI.falls(ask.repick(), ask.who);
          if (!AskAI.same(now, picks)) {
            picks = now;
            whys = picks.map(() => null);
          }
          if (!halt.signal.aborted) {
            on({ $: "Again", again: null });
          }
        }
        if (halt.signal.aborted || (!repicked && !next && !wait)) {
          const all = whys.flatMap((why, i) => (why === null ? [] : [picks[i].provider + ":" + Pick.named(picks[i], config.OFFER.catalog).model + ": " + why]));
          const limit = failed && limited && held !== undefined ? { until: held.until, provider: held.provider, why: held.why, limits: held.limits } : {};
          const picked = end.ok ? { sig: AskAI.sig(picks), k } : undefined;
          return failed && all.length > 1
            ? { ...end, ...limit, text: "no model answered; " + all.join("; ") }
            : { ...end, ...limit, ...(picked === undefined ? {} : { picked }) };
        }
        const was = held;
        if (wait) {
          held = undefined;
        }
        if (next) {
          step += 1;
        } else {
          order = order_of(picks.length);
          step = 0;
        }
        limits = wait && limited && was !== undefined && picks[order[step]] === was.pick ? was.limits : 0;
        call = go();
        end = await call.done;
      }
    };
    run().then(resolve, (err: unknown) => resolve(AskAI.end(err_why(err))));
    return out;
  }

  // the turn's progress, one JSON line each, a line's images right after it
  export function handoff(progress: Progress[], started: Set<string>): Block[] {
    const results = new Set(progress.flatMap((event) => ("$" in event && event.kind === "echo" && event.of !== undefined ? [event.of] : [])));
    const lines = progress.flatMap((event): Say[] => {
      const imgs = event.imgs ?? [];
      const images = imgs.length > 0 ? { images: imgs.length } : {};
      if (!("$" in event)) {
        return [{ text: JSON.stringify({ kind: "steering message", text: event.text, ...images }), imgs, ...(event.media && event.media.length > 0 ? { media: event.media } : {}) }];
      }
      if (event.kind === "tool" && event.queued === true && (event.of === undefined || !started.has(event.of))) {
        return [];
      }
      const kind = event.kind === "tool" ? "tool call" : event.kind === "echo" ? "tool result" : "assistant reply";
      const no_result = event.kind === "tool" && event.of !== undefined && !results.has(event.of);
      const media = event.media ?? [];
      return [{ text: JSON.stringify({ kind, id: event.of, text: event.text, ...(no_result ? { status: "no recorded result; may have run" } : {}), ...images }), imgs, ...(media.length > 0 ? { media } : {}) }];
    });
    if (lines.length === 0) {
      return [];
    }
    const blocks: Array<{ text: string; mark: boolean; imgs: Img[]; media: Media[] }> = [{ text: AskAI.labeled({ text: Prompts.prompt("handoff"), imgs: [], from: Prompts.sender("ki") }), mark: false, imgs: [], media: [] }];
    for (const line of lines) {
      const top = blocks[blocks.length - 1];
      const media = line.media ?? [];
      if (top.imgs.length > 0 || top.media.length > 0) {
        blocks.push({ text: line.text, mark: false, imgs: line.imgs, media });
      } else {
        top.text += "\n" + line.text;
        top.imgs = line.imgs;
        top.media = media;
      }
    }
    return blocks;
  }

  export function labeled(said: Said, working = false): string {
    return Prompts.prompt(working ? "message-working" : "message", { from: said.from }) + (working ? "\n" : "\n\n") + said.text;
  }

  export function say_of(says: Said[]): Say {
    const media = says.flatMap((s) => s.media ?? []);
    return {
      text: says.map((s) => AskAI.labeled(s, true)).join("\n\n"),
      imgs: says.flatMap((s) => s.imgs),
      ...(media.length > 0 ? { media } : {}),
    };
  }

  export async function steered(ask: Ask): Promise<Say | null> {
    const says = (await ask.steer?.take()) ?? [];
    if (says.length === 0) {
      return null;
    }
    const say = AskAI.say_of(says);
    ask.taken?.push(say);
    return say;
  }

  export function stage_steer(ask: Ask): { say: Say; commit: () => Promise<void>; release: () => void } | null {
    const staged = ask.steer?.stage?.();
    if (staged === null || staged === undefined || staged.says.length === 0) {
      return null;
    }
    const say = AskAI.say_of(staged.says);
    return {
      say,
      commit: async () => {
        await staged.commit();
        ask.taken?.push(say);
      },
      release: staged.release,
    };
  }

  // output of the model's: a message it answered is no longer queued
  export function answers(ev: Event): boolean {
    return ev.$ === "Delta" || (ev.$ === "Entry" && (ev.kind === "reply" || ev.kind === "tool"));
  }

  export function falls(pick: Pick, who?: string): Pick[] {
    const list = pick.profile === undefined ? [] : Pick.profile_of(pick.profile, config.OFFER)?.falls ?? [];
    return Pick.falls(pick, list, config.OFFER.catalog, is_compactor(who) ? {} : config.OFFER.efforts);
  }

  export function sig(picks: Pick[]): string {
    return picks.map(Pick.label).join();
  }

  export function same(a: Pick[], b: Pick[]): boolean {
    return AskAI.sig(a) === AskAI.sig(b);
  }

  export async function nap_till_woken(ask: { repick?: () => Pick; who?: string }, picks: Pick[], ms: number, stopped: AbortSignal): Promise<void> {
    const repicked = AskAI.repicked(ask, picks);
    try {
      if (!stopped.aborted && !repicked.signal.aborted) {
        await Machine.nap(ms, AbortSignal.any([stopped, repicked.signal]));
      }
    } finally {
      repicked.done();
    }
  }

  export function repicked(ask: { repick?: () => Pick; who?: string }, picks: Pick[]): { signal: AbortSignal; done: () => void } {
    const moved = new AbortController();
    const reread = () => {
      if (ask.repick !== undefined && !AskAI.same(AskAI.falls(ask.repick(), ask.who), picks)) {
        moved.abort();
      }
    };
    config.RELOADED.add(reread);
    reread();
    return { signal: moved.signal, done: () => config.RELOADED.delete(reread) };
  }

  export function start(ask: Ask, on: (ev: Event) => void): Try {
    try {
      if (ask.provider !== "google-sub" && ask.who !== undefined) {
        Agy.drop(ask.chat, ask.who);
      }
      if (ask.model === "") {
        const why = is_compactor(ask.who) && config.COMPACTOR_WHY !== null ? config.COMPACTOR_WHY : "No model is offered here: add one in Settings, under Models";
        throw new Error(why);
      }
      return ask.provider === "claude-sub" ? ClaudeSub.ask(ask, on) : ask.provider === "openai-sub" ? Codex.ask(ask, on) : ask.provider === "google-sub" ? Agy.ask(ask, on) : Agent.ask(ask, on);
    } catch (err) {
      return { wake: () => {}, stop: () => {}, done: Promise.resolve(AskAI.end(err_why(err))) };
    }
  }

  export function end(text: string): End {
    return { ok: false, text };
  }

  export function prefix_keys(ask: Ask): string[] {
    const last = ask.blocks.slice(0, -1).findLastIndex((b) => b.mark);
    const head = [ask.provider, ask.model, ask.effort, ask.speed, OpenAI.system(ask), ask.searches, config.is_openrouter_provider(ask.provider) ? OpenAI.session(ask) : null];
    let key = Bun.hash(JSON.stringify(head));
    return ask.blocks.slice(0, last + 1).map((b) => String((key = Bun.hash(b.text, key))));
  }

  export async function single_flight(ask: Ask): Promise<Flight> {
    const keys = AskAI.prefix_keys(ask);
    const openrouter = config.is_openrouter_provider(ask.provider);
    const ttl = openrouter && ROUTED_HOUR.test(ask.model) && !is_compactor(ask.who) ? 3600e3 : openrouter ? OPENROUTER_TTL : 0;
    for (;;) {
      const now = Date.now();
      const k = keys.findLastIndex((key) => AskAI.warm_or_writing(key, now));
      const got = k < 0 ? null : PREFIXES.get(keys[k]) ?? null;
      if (got !== null && got.writing !== null) {
        await got.writing;
        continue;
      }
      if (got !== null) {
        AskAI.rewarm(keys[k], got, now + ttl);
      }
      return k === keys.length - 1 ? UNLED : AskAI.lead_flight(keys[keys.length - 1], ttl, now);
    }
  }

  export function warm_or_writing(key: string, now: number): boolean {
    const got = PREFIXES.get(key);
    return got !== undefined && (got.writing !== null || got.warm_until > now);
  }

  export function rewarm(key: string, prefix: Prefix, until: number): void {
    prefix.warm_until = until;
    PREFIXES.delete(key);
    PREFIXES.set(key, prefix);
  }

  export function drop_cold(now: number): void {
    for (const [k, c] of PREFIXES) {
      if (c.writing !== null || c.warm_until >= now) {
        break;
      }
      PREFIXES.delete(k);
    }
  }

  export function lead_flight(key: string, ttl: number, now: number): Flight {
    AskAI.drop_cold(now);
    let written = () => {};
    const own: Prefix = { warm_until: 0, writing: new Promise((ok) => (written = ok)) };
    PREFIXES.set(key, own);
    const begun = () => {
      if (own.writing !== null) {
        own.writing = null;
        own.warm_until = Date.now() + ttl;
        written();
      }
    };
    const end = () => {
      if (own.writing !== null) {
        PREFIXES.delete(key);
        own.writing = null;
        written();
      }
    };
    return { begun, end };
  }

  export async function* lines(stream: ReadableStream<Uint8Array>) {
    for await (const lines of stream_lines(stream)) {
      yield* lines.map((line) => line.trim()).filter((line) => line !== "");
    }
  }

  export function show(content: unknown): string {
    if (typeof content === "string") {
      return content;
    }
    return (Array.isArray(content) ? content : []).map((part: unknown) => text_of(get(part, "text"), "[" + text_of(get(part, "type"), "undefined") + "]")).join("\n");
  }

}
