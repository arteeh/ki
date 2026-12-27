import { AskAI, type Ask, type Block, type Flight, type Try, type End, type Event, type Img, type Kind, type Media } from "./AskAI.ts";
import { OpenAI, type MediaCache } from "./OpenAI.ts";
import { Limit } from "./Limit.ts";
import { live_push, type At, type Live } from "./View.ts";
import { Machine, type Spec } from "./Machine.ts";
import { err_redact, err_why } from "./Err.ts";
import { get } from "./Json.ts";

export type Out = { text: string; fail: boolean; imgs?: Img[]; media?: Media[]; empty?: boolean };

export type Tool = Spec;

type Doing = {
  ask   : Ask;
  on    : (ev: Event) => void;
  abort : AbortController;
  end   : End;
  limit : Limit;
};

type Back = { id: string; name: string; out: Out };

type Room = { holders: number; retrying: number; wait: Array<() => void> };

type Seat = { model: string; yields: boolean; held: boolean };

export type Item =
  | { $: "User"; parts: Block[] }
  | { $: "Turn"; out: unknown[] }
  | { $: "Back"; backs: Back[] };

export type Use = { id: string; name: string; input: unknown };

export type Entry = { kind: Kind; text: string; of?: string };

export type Step = {
  out      : unknown[];
  uses     : Use[];
  entries  : Entry[];
  stop     : "done" | "tools" | "busy" | "limit" | "down" | "lost" | "fail";
  why      : string;
  off?     : boolean;
  refusal? : Refusal;
  limits?  : number;
  quota?   : boolean;
};

type Refusal = { why: string; say: string; until?: number };

export type Emit = (kind: Kind, text: string, fresh?: boolean, at?: At) => void;

type Part = { type: string; text?: string; mimeType?: string; data?: string };

type Listed = { tools: { name: string; description: string; inputSchema: object }[] };

type Called = { content: Part[]; isError?: boolean; _meta?: { media?: Media[] } };

type Rpc = { "tools/list": Listed; "tools/call": Called };

export type WireTarget = { url: string; key: string; openrouter: boolean };

export type Wire<S, E> = {
  idle    : number;
  resolve : (ask: Ask) => WireTarget;
  headers : (key: string, ask: Ask, openrouter: boolean) => Record<string, string>;
  body    : (ask: Ask, items: Item[], tools: Tool[], cache: MediaCache) => Promise<unknown>;
  start   : (ask: Ask, items: Item[]) => S;
  read    : (st: S, ev: E, on: Emit) => boolean;
  begun   : (ev: E) => boolean;
  step    : (st: S, ask: Ask) => Step;
};

export const TRIES = 8;

// a request refused for the vendor account, not for what it asks: by its
// status (a bad key, billing, no access, no such model) or its error
const OFF   = [401, 402, 403, 404];
const SPENT = /insufficient_quota|billing_hard_limit_reached|credit balance is too low/i;

export const BUSY  = "the AI service is busy or unavailable right now";

export const TOO_LONG = /prompt is too long|context.length|context (limit|window)|model_context_window_exceeded|too many (input )?tokens/i;

const ROOMS = new Map<string, Room>();

export namespace Agent {

  export function log_cache(ask: Ask, read: number, write: number | null, input: number): void {
    console.error("cache " + ask.provider + " " + ask.model + " " + (ask.who ?? "main") + ": read " + read + (write === null ? "" : ", write " + write) + ", uncached " + input);
  }

  export function cached(ask: Ask, read: number, write: number | null, input: number): void {
    Agent.log_cache(ask, read, write, input);
    ask.used?.(read + (write ?? 0) + input);
  }

  export function ask(ask: Ask, on: (ev: Event) => void): Try {
    const end = AskAI.end("");
    const abort = new AbortController();
    const run: Doing = { ask, on, abort, end, limit: Limit.make(ask, on, abort.signal) };
    const wake = () => run.limit.poke();
    const stop = () => {
      end.text = "stopped";
      run.abort.abort();
    };
    const done = (async () => {
      try {
        await Agent.loop(OpenAI.router, run);
      } catch (err) {
        end.text ||= err_why(err);
      }
      end.ok = end.ok && !run.abort.signal.aborted;
      if (!end.ok) {
        end.cut = undefined;
      }
      return end;
    })();
    return { wake, stop, done };
  }

  export async function loop<S, E>(wire: Wire<S, E>, run: Doing): Promise<void> {
    const { ask, on, end } = run;
    const signal = run.abort.signal;
    const target = wire.resolve(ask);
    const tools = await Agent.server(run);
    const parts = [...ask.blocks, ...(ask.handoff ?? [])].filter((b) => b.text !== "" || (b.imgs?.length ?? 0) > 0 || (b.media?.length ?? 0) > 0);
    const items: Item[] = [{ $: "User", parts }];
    const media: MediaCache = new Map();
    try {
      while (!signal.aborted) {
        const step = await Agent.step(wire, run, target, () => wire.body(ask, items, tools, media), items);
        Agent.entries_queued_till_started(step).forEach(on);
        if (step.stop === "down" || step.stop === "lost" || step.stop === "fail") {
          end.text ||= step.refusal?.say ?? Agent.said(step.why);
          end.why = step.why;
          end.long = step.stop !== "lost" && TOO_LONG.test(step.why);
          end.stop = step.stop;
          end.off = step.off;
          end.cap = step.quota === true ? "credit" : step.limits === undefined ? undefined : "rate";
          end.until = step.refusal?.until;
          end.limits = step.limits;
          return;
        }
        items.push({ $: "Turn", out: step.out });
        const backs: Back[] = [];
        for (const use of step.uses) {
          if (signal.aborted) {
            return;
          }
          end.acted = true;
          on({ $: "Start", of: use.id });
          const out = await Agent.use(run, tools, use);
          on({ $: "Entry", kind: "echo", text: (out.fail ? "error: " : "") + out.text, of: use.id, imgs: out.imgs, ...(out.media && out.media.length > 0 ? { media: out.media } : {}) });
          backs.push({ id: use.id, name: use.name, out });
        }
        if (signal.aborted) {
          return;
        }
        if (backs.length === 0) {
          end.ok   = true;
          end.text = step.entries.filter((e) => e.kind === "reply").map((e) => e.text).join("\n\n");
          return;
        }
        if (ask.cut?.() === true) {
          end.ok = true;
          end.cut = true;
          return;
        }
        items.push({ $: "Back", backs });
      }
    } finally {
      media.clear();
    }
  }

  export async function step<S, E>(wire: Wire<S, E>, run: Doing, target: WireTarget, make: () => Promise<unknown>, items: Item[]): Promise<Step> {
    const signal = run.abort.signal;
    const model = run.ask.model;
    const seat = Agent.seat(run.ask);
    try {
      run.limit.n = run.ask.limits ?? 0;
      for (let k = 0; !signal.aborted; ) {
        await Agent.give_way(seat, signal);
        const seen: Live[] = [];
        await Agent.steered(run.ask, items);
        const body = await Agent.unless_stopped(make(), signal);
        if (body === null) {
          return Agent.fail("stopped", seen);
        }
        const got = await Agent.unless_stopped(Agent.request(wire, run, target, body, items, seen), signal);
        if (got === null) {
          return Agent.fail("stopped", seen);
        }
        const { res, step } = got;
        const limit = step.stop === "limit";
        k += step.stop === "busy" ? 1 : 0;
        run.limit.n += limit ? 1 : 0;
        if (step.stop === "down" && run.ask.patient !== true) {
          console.error(model + ": " + step.why.slice(0, 300));
        }
        if (!limit && (step.stop !== "busy" || k >= TRIES)) {
          return step.stop === "busy" ? { ...step, stop: "down", off: true, refusal: { why: step.why, say: BUSY } } : step;
        }
        Agent.take_seat(seat, step.why);
        if (limit) {
          const off = await Limit.hit(run.limit, Agent.reset(res, Date.now()), run.end.acted === true, step.why, false);
          if (off !== null) {
            return { ...step, stop: "down", off: true, refusal: { why: off.why, say: off.say, until: off.until }, limits: off.limits };
          }
          continue;
        }
        const after = Number(res?.headers.get("retry-after") ?? "");
        const ms = (after > 0 ? after : 2 ** k) * 1e3;
        Limit.busy(run.on, ms);
        await Machine.nap(ms, signal);
      }
      return Agent.fail("stopped", []);
    } finally {
      Agent.leave_seat(seat);
    }
  }

  // messages that came in go in before each request: the first, one after
  // tool results, one asked again after a wait
  export async function steered(ask: Ask, items: Item[]): Promise<void> {
    const say = await AskAI.steered(ask);
    if (say !== null) {
      items.push({ $: "User", parts: [{ text: say.text, mark: false, imgs: say.imgs, ...(say.media ? { media: say.media } : {}) }] });
    }
  }

  export function entries_queued_till_started(step: Step): Event[] {
    const ours = new Set(step.uses.map((use) => use.id));
    return step.entries.map((entry) => ({ $: "Entry", ...entry, ...(entry.kind === "tool" && entry.of !== undefined && ours.has(entry.of) ? { queued: true } : {}) }));
  }

  export function unless_stopped<T>(go: Promise<T>, signal: AbortSignal): Promise<T | null> {
    go.catch(() => {});
    let drop = () => {};
    const stopped = new Promise<null>((done) => {
      const stop = () => done(null);
      signal.aborted ? stop() : signal.addEventListener("abort", stop, { once: true });
      drop = () => signal.removeEventListener("abort", stop);
    });
    return Promise.race([go, stopped]).finally(drop);
  }

  // when a rate limit resets, as the vendor tells it (ms since the epoch;
  // null: not told, past, or too far for a timer): its retry-after
  // (seconds or a date), else the latest of its x-ratelimit-reset-* headers
  export function reset(res: Response | null, now: number): number | null {
    const UNIT: Record<string, number> = { h: 3600e3, m: 60e3, s: 1e3, ms: 1 };
    const at = (name: string, v: string): number =>
      name.startsWith("x-") ? now + [...v.matchAll(/([\d.]+)(ms|h|m|s)/g)].reduce((t, m) => t + Number(m[1]) * UNIT[m[2]], 0)
      : /^\d+(\.\d+)?$/.test(v.trim()) ? (name === "retry-after" ? now : 0) + Number(v) * 1e3
      : Date.parse(v);
    const ok = (t: number) => t > now && t - now < 2 ** 31;
    const told = [...(res?.headers ?? [])].filter(([name]) => /^(retry-after|x-ratelimit-reset-.+)$/.test(name)).map(([name, v]) => [name, at(name, v)] as const).filter(([, t]) => ok(t));
    const after = told.find(([name]) => name === "retry-after");
    return after?.[1] ?? (told.length > 0 ? Math.max(...told.map(([, t]) => t)) : null);
  }

  export function room(key: string): Room {
    const room = ROOMS.get(key) ?? { holders: 0, retrying: 0, wait: [] };
    ROOMS.set(key, room);
    return room;
  }

  export function seat(ask: Ask): Seat {
    return { model: ask.provider + ":" + ask.model, yields: ask.yields === true, held: false };
  }

  export function take_seat(seat: Seat, why: string): void {
    if (seat.held) {
      return;
    }
    seat.held = true;
    const room = Agent.room(seat.model);
    if (room.retrying++ === 0) {
      console.error(seat.model + ": " + why.slice(0, 300) + ": its requests ask again");
    }
    if (!seat.yields) {
      room.holders += 1;
    }
  }

  export function leave_seat(seat: Seat): void {
    if (!seat.held) {
      return;
    }
    seat.held = false;
    const room = Agent.room(seat.model);
    if (!seat.yields && --room.holders === 0) {
      room.wait.splice(0).forEach((ok) => ok());
    }
    if (--room.retrying === 0) {
      console.error(seat.model + ": none asks again");
    }
    if (room.holders === 0 && room.retrying === 0) {
      ROOMS.delete(seat.model);
    }
  }

  export async function give_way(seat: Seat, signal: AbortSignal): Promise<void> {
    if (!seat.yields) {
      return;
    }
    for (;;) {
      const room = ROOMS.get(seat.model);
      if (room === undefined || room.holders === 0 || signal.aborted) {
        return;
      }
      await Agent.unless_stopped(new Promise<void>((ok) => room.wait.push(ok)), signal);
    }
  }

  export async function request<S, E>(wire: Wire<S, E>, run: Doing, target: WireTarget, body: unknown, items: Item[], seen: Live[]): Promise<{ res: Response | null; step: Step }> {
    const flight = await AskAI.single_flight(run.ask);
    if (run.abort.signal.aborted) {
      flight.end();
      return { res: null, step: Agent.fail("stopped", []) };
    }
    return Agent.send(wire, run, target, body, items, flight, seen);
  }

  export async function send<S, E>(wire: Wire<S, E>, run: Doing, target: WireTarget, body: unknown, items: Item[], flight: Flight, seen: Live[]): Promise<{ res: Response | null; step: Step }> {
    const idle = new AbortController();
    const timer = setTimeout(() => idle.abort(new Error("no word from the API in " + wire.idle / 1e3 + " s")), wire.idle);
    const st = wire.start(run.ask, items);
    const json = JSON.stringify(body);
    let res: Response | null = null;
    let step: Step;
    try {
      res = await fetch(target.url, {
        method  : "POST",
        headers : wire.headers(target.key, run.ask, target.openrouter),
        body    : json,
        signal  : AbortSignal.any([run.abort.signal, idle.signal]),
        timeout : false,
      } as RequestInit);
      const text = res.ok && res.body ? null : await res.text();
      const spent = text !== null && SPENT.test(text);
      const why = err_redact("HTTP " + res.status + ": " + Agent.reason(text ?? ""), [target.key], 2000);
      const off = spent || OFF.includes(res.status);
      const stop = text !== null && Agent.limited(res, text) && !spent ? "limit" : text !== null && Agent.passing(res) && !spent ? "busy" : "down";
      step = text !== null || res.body === null ? { ...Agent.fail(why, [], stop), off, quota: spent } : await Agent.stream(wire, run, res.body, timer, seen, st, flight.begun);
    } catch (err) {
      step = Agent.fail(err_redact(err_why(err), [target.key]), [], "busy");
    }
    clearTimeout(timer);
    flight.end();
    return { res, step };
  }

  // a failed request's why: the API's message (Anthropic's, OpenAI's and
  // OpenRouter's errors are {error: {message}}), else the start of its body
  export function reason(body: string): string {
    try {
      const json: unknown = JSON.parse(body);
      const why = get(get(json, "error"), "message");
      return typeof why === "string" ? why : body.slice(0, 2000);
    } catch {
      return body.slice(0, 2000);
    }
  }

  // a refusal a rate limit's reset ends: a 429, except insufficient_quota
  export function limited(res: Response, body: string): boolean {
    return res.status === 429 && !body.includes("insufficient_quota");
  }

  export function passing(res: Response): boolean {
    const should = res.headers.get("x-should-retry");
    const busy = [408, 409, 429].includes(res.status) || res.status >= 500;
    return should === "true" || (should !== "false" && busy);
  }

  export async function stream<S, E>(wire: Wire<S, E>, run: Doing, body: ReadableStream<Uint8Array>, timer: Timer, seen: Live[], st: S, begun: () => void): Promise<Step> {
    const ask = run.ask;
    const on: Emit = (kind, text, fresh, at) => {
      if (!run.abort.signal.aborted) {
        live_push(seen, kind, text, fresh, at);
        run.on({ $: "Delta", kind, text, fresh, at });
      }
    };
    try {
      for await (const data of Agent.events(body)) {
        const ev = JSON.parse(data) as E;
        timer.refresh();
        if (wire.begun(ev)) {
          begun();
        }
        if (wire.read(st, ev, on)) {
          const step = wire.step(st, ask);
          return step.stop === "fail" || step.stop === "busy" || step.stop === "limit" ? Agent.fail(step.why, seen, step.stop, step.entries) : step;
        }
      }
      return Agent.fail("the stream ended early", seen, "busy");
    } catch (err) {
      return Agent.fail(err_why(err), seen, "busy");
    }
  }

  // a failure's reason as the chat shows it: its first line, cut short
  export function said(why: string): string {
    const line = why.trim().split("\n")[0];
    return line.length > 300 ? line.slice(0, 300) + "…" : line;
  }

  // what streamed before it failed, cut off; a hosted call it streamed
  // that its end still holds, ended, as that tells it (#205)
  export function fail(why: string, seen: Live[], stop: Step["stop"] = "lost", ended: Entry[] = []): Step {
    const mark = "\n[cut off: " + (stop === "busy" || stop === "limit" ? BUSY : why).slice(0, 300) + "]";
    const entries = seen.flatMap((e): Entry[] => {
      const done = e.at === undefined ? [] : ended.filter((x) => x.of === e.at?.item);
      return done.length > 0 ? done : e.text.trim() ? [{ kind: e.kind, text: e.text.trim() + mark }] : [];
    });
    return { out: [], uses: [], entries, stop, why };
  }

  export async function* events(stream: ReadableStream<Uint8Array>) {
    for await (const line of AskAI.lines(stream)) {
      if (line.startsWith("data:") && line.slice(5).trim() !== "[DONE]") {
        yield line.slice(5);
      }
    }
  }

  export function parse(json: string): unknown {
    try {
      return JSON.parse(json || "{}") as unknown;
    } catch {
      return null;
    }
  }

  export async function use(run: Doing, tools: Tool[], use: Use): Promise<Out> {
    if (!tools.some((t) => t.name === use.name)) {
      return { text: "No tool " + use.name + ".", fail: true };
    }
    if (use.input === null || typeof use.input !== "object") {
      return { text: "The input is not a JSON object.", fail: true };
    }
    try {
      const out = await Agent.call(run.ask.server + "?provider=" + encodeURIComponent(run.ask.provider) + "&model=" + encodeURIComponent(run.ask.model), run.abort.signal, use.name, use.input);
      return { ...out, text: out.text || "(no output)" };
    } catch (err) {
      const why = run.abort.signal.aborted ? "(stopped)" : err_why(err);
      return { text: why, fail: true };
    }
  }

  export async function server(run: Doing): Promise<Tool[]> {
    if (run.ask.server === "") {
      return [];
    }
    const list = await Agent.rpc(run.ask.server + "?provider=" + encodeURIComponent(run.ask.provider) + "&model=" + encodeURIComponent(run.ask.model), run.abort.signal, "tools/list", {});
    return list.tools.map((t) => ({ name: t.name, info: t.description, schema: t.inputSchema }));
  }

  export async function call(server: string, signal: AbortSignal, name: string, input: unknown): Promise<Out> {
    const res = await Agent.rpc(server, signal, "tools/call", { name, arguments: input });
    const imgs = res.content.flatMap((part) => (part.type === "image" ? [{ type: part.mimeType ?? "", data: part.data ?? "" }] : []));
    const media = res._meta?.media ?? [];
    return { text: AskAI.show(res.content), fail: res.isError === true, imgs, ...(media.length > 0 ? { media } : {}) };
  }

  export async function rpc<M extends keyof Rpc>(server: string, signal: AbortSignal, method: M, params: unknown): Promise<Rpc[M]> {
    const res = await fetch(server, {
      method  : "POST",
      headers : { "content-type": "application/json" },
      body    : JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal,
      timeout : false,
    } as RequestInit);
    const msg = (await res.json()) as { result: Rpc[M]; error?: { message: string } };
    if (msg.error) {
      throw new Error(method + ": " + msg.error.message);
    }
    return msg.result;
  }

}
