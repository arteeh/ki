import type { Ask, Img } from "./AskAI.ts";
import { Agent, type Emit, type Entry, type Item, type Step, type Tool, type Use, type Wire } from "./Agent.ts";
import * as config from "./Config.ts";
import { get, list, rec, str, text_of } from "./Json.ts";

type Content = { type: string; text?: string; refusal?: string };

type Output = { type: string; id?: string; status?: string; call_id?: string; name?: string; arguments?: string; summary?: { text: string }[]; content?: Content[]; action?: unknown };

type Fail = { code?: string; message?: string } | null;

type Usage = { input_tokens?: unknown; input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: unknown } };

type Res = { status?: string; error?: Fail; output?: Output[]; usage?: Usage; service_tier?: string; incomplete_details?: { reason?: string } };

type Event = { type: string; delta?: string; item?: Output; item_id?: string; response?: Res; error?: Fail; code?: string; message?: string; summary_index?: number; output_index?: number };

type State = { res: Res | null; error: Fail };

const TIERS: Record<string, string> = { slow: "default", fast: "fast", ultrafast: "ultrafast" };

const MARK = { mode: "explicit" };

const TRANSCRIBER = "gpt-transcribe";

// the pages a web search consulted, its result (#205)
const SOURCES = "web_search_call.action.sources";

// Ki's tools whose optional arguments stay optional: OpenAI makes a tool
// with no strict strict, every argument required, and a model then fills
// one it would leave out (#207)
const LOOSE = ["zoom", "spawn"];

export namespace OpenAI {

  export function body(ask: Ask, items: Item[], tools: Tool[], max: number) {
    const tier = TIERS[ask.speed];
    if (!tier) {
      throw new Error("OpenAI has no speed " + ask.speed);
    }
    const defs: object[] = tools.map((t) => ({ type: "function", name: t.name, description: t.info, parameters: t.schema, ...(LOOSE.includes(t.name) ? { strict: false } : {}) }));
    if (ask.searches > 0) {
      defs.push({ type: "web_search" });
    }
    const system = { role: "developer", content: [{ type: "input_text", text: OpenAI.system(ask) }] };
    const cache = ask.blocks[ask.blocks.length - 1]?.mark ? undefined : { mode: "explicit" };
    return {
      model                : ask.model,
      stream               : true,
      store                : false,
      tools                : defs,
      reasoning            : { effort: ask.effort === "" ? undefined : ask.effort, summary: ask.minds === true ? "auto" : undefined, context: "all_turns" },
      max_output_tokens    : max,
      max_tool_calls       : ask.searches || undefined,
      include              : ask.searches > 0 ? [SOURCES] : undefined,
      service_tier         : tier,
      prompt_cache_options : cache,
      prompt_cache_key     : OpenAI.session(ask),
      input                : [system, ...items.flatMap(OpenAI.input)],
    };
  }

  // one block: OpenAI caches prefixes on its own
  export function system(ask: Ask): string {
    return [ask.system, ask.own ?? ""].filter((part) => part !== "").join("\n\n");
  }

  export function session(ask: Ask): string {
    const key = ask.vendor === "openrouter-api" ? [ask.chat, ask.agent === true, ask.who] : [OpenAI.sharer(ask), ask.model, OpenAI.system(ask)];
    return "ki-" + Bun.hash(JSON.stringify(key)).toString(36);
  }

  export function sharer(ask: Ask): string {
    return ask.agent === true ? "sub" : ask.who ?? "main";
  }

  export function input(item: Item): unknown[] {
    switch (item.$) {
      case "User": {
        const content = item.parts.flatMap((p) => [{ type: "input_text", text: p.text, prompt_cache_breakpoint: p.mark ? MARK : undefined }, ...(p.imgs ?? []).map(OpenAI.image)]);
        return [{ role: "user", content }];
      }
      case "Turn": {
        return item.out;
      }
      case "Back": {
        return item.backs.map((b) => {
          const output = [{ type: "input_text", text: b.out.text }, ...(b.out.imgs ?? []).map(OpenAI.image)];
          return { type: "function_call_output", call_id: b.id, output };
        });
      }
    }
  }

  export function image(img: Img): unknown {
    return { type: "input_image", image_url: "data:" + img.type + ";base64," + img.data };
  }

  export function read(st: State, ev: Event, on: Emit): boolean {
    switch (ev.type) {
      case "response.output_text.delta": {
        on("reply", ev.delta ?? "");
        return false;
      }
      case "response.output_item.added": {
        OpenAI.live(ev.item ?? { type: "" }, on);
        return false;
      }
      // a search's query comes only with its item done, which ends its row
      case "response.output_item.done": {
        if (ev.item?.type === "web_search_call") {
          on("tool", JSON.stringify(OpenAI.action(ev.item)), false, { item: ev.item.id ?? "", done: true });
        }
        return false;
      }
      case "response.web_search_call.completed": {
        on("tool", "", false, { item: ev.item_id ?? "", done: true });
        return false;
      }
      case "response.function_call_arguments.delta": {
        on("tool", ev.delta ?? "");
        return false;
      }
      case "response.reasoning_summary_text.delta": {
        on("mind", ev.delta ?? "");
        return false;
      }
      case "response.reasoning_summary_part.added": {
        if ((ev.summary_index ?? 0) > 0) {
          on("mind", "\n\n");
        }
        return false;
      }
      case "response.completed":
      case "response.incomplete":
      case "response.failed": {
        st.res = ev.response ?? null;
        return true;
      }
      case "error": {
        st.error = ev.error ?? ev;
        return true;
      }
    }
    return false;
  }

  export function live(item: Output, on: Emit): void {
    if (item.type === "function_call") {
      on("tool", (item.name ?? "") + " ", true);
    }
    if (item.type === "web_search_call") {
      on("tool", "web_search ", true, { item: item.id ?? "" });
    }
    if (item.type === "reasoning") {
      on("mind", "", true);
    }
  }

  export function step(st: State, ask: Ask): Step {
    const res: Res = st.res ?? { status: "failed", error: st.error, output: [] };
    const u = res.usage;
    if (typeof u?.input_tokens === "number") {
      const read = u.input_tokens_details?.cached_tokens ?? 0;
      const told = u.input_tokens_details?.cache_write_tokens;
      const write = typeof told === "number" ? told : null;
      Agent.cached(ask, read, write, Math.max(0, u.input_tokens - read - (write ?? 0)));
    }
    const out = res.output ?? [];
    const calls = out.filter((o) => o.type === "function_call");
    const uses: Use[] = calls.map((o) => ({ id: o.call_id ?? "", name: o.name ?? "", input: Agent.parse(o.arguments ?? "") }));
    const refusals = out.flatMap((o) => (o.type === "message" ? o.content ?? [] : [])).filter((c) => c.type === "refusal");
    const ran = res.service_tier === "priority" ? "fast" : Object.keys(TIERS).find((speed) => TIERS[speed] === res.service_tier);
    const served_speed = ask.vendor === "openai-api" && ran !== ask.speed ? ran : undefined;
    const step: Step = { out, uses, entries: out.flatMap(OpenAI.entries), stop: "done", why: "", served_speed };
    if (res.status === "failed") {
      const stop = res.error?.code === "server_error" ? "busy" : res.error?.code === "rate_limit_exceeded" ? "limit" : "fail";
      return { ...step, stop, why: res.error?.message ?? "failed" };
    }
    if (res.status === "incomplete") {
      return { ...step, stop: "fail", why: "incomplete: " + String(res.incomplete_details?.reason) };
    }
    if (refusals.length > 0) {
      return { ...step, stop: "fail", why: "refused: " + refusals.map((c) => c.refusal).join(" ") };
    }
    return { ...step, stop: uses.length > 0 ? "tools" : "done" };
  }

  export function entries(o: Output): Entry[] {
    switch (o.type) {
      case "reasoning": {
        const text = (o.summary ?? []).map((s) => s.text).join("\n\n").trim();
        return text ? [{ kind: "mind", text }] : [];
      }
      case "message": {
        const content = o.content ?? [];
        const text = content.map((c) => c.text ?? "").join("").trim();
        return text ? [{ kind: "reply", text }] : [];
      }
      case "function_call": {
        return [{ kind: "tool", text: String(o.name) + " " + String(o.arguments), of: o.call_id }];
      }
      case "web_search_call": {
        const of = o.id ?? "ki-" + crypto.randomUUID();
        return [{ kind: "tool", text: "web_search " + JSON.stringify(OpenAI.action(o)), of }, { kind: "echo", text: OpenAI.searched(o), of }];
      }
    }
    return [];
  }

  // a web search's action, its sources left for its result
  export function action(o: Output): unknown {
    const rest: Record<string, unknown> = { ...(rec(o.action) ? o.action : {}) };
    delete rest.sources;
    return rest;
  }

  // a web search's result: the pages it consulted, as far as OpenAI says
  export function searched(o: Output): string {
    if (o.status !== "completed") {
      return "error: OpenAI says it " + (o.status === "failed" ? "failed" : "is " + (o.status ?? "of no status"));
    }
    const urls = [...new Set(list(get(o.action, "sources")).map((x) => get(x, "url")).filter((u) => typeof u === "string"))];
    return urls.length > 0 ? "sources:\n" + urls.join("\n") : "Done. OpenAI gives no details of what it found.";
  }

  export async function transcribe(audio: Blob): Promise<{ text: string | undefined }> {
    if (!config.KEYS.openai) {
      throw new Error("Voice needs an OpenAI key");
    }
    const form = new FormData();
    form.append("model", TRANSCRIBER);
    form.append("file", audio, "voice." + audio.type.split(/[/;]/)[1]);
    const init = { method: "POST", headers: { authorization: "Bearer " + config.KEYS.openai }, body: form };
    const res = await fetch("https://api.openai.com/v1/audio/transcriptions", init);
    const out: unknown = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error("Transcription failed: " + text_of(get(get(out, "error"), "message"), "HTTP " + res.status));
    }
    return { text: str(get(out, "text")) };
  }

  // OpenRouter's Responses API (#229): no speeds, no search; the most it
  // writes its provider's own (Ki's MAX may be more than a small model's
  // whole context); its cache an hour where the model's provider keeps one
  // that long; one session for a conversation and role, which OpenRouter
  // routes to the provider that has its cache, unless that one fails; with
  // Zero Data Retention on, only endpoints that keep nothing
  export function router_body(ask: Ask, items: Item[], tools: Tool[], max: number) {
    const { service_tier: _, prompt_cache_options: __, include: ___, max_tool_calls: ____, reasoning: _____, max_output_tokens: ______, input, ...rest } = OpenAI.body({ ...ask, speed: "slow", searches: 0 }, items, tools, max);
    const unmarked = JSON.parse(JSON.stringify(input, (k, v: unknown) => (k === "prompt_cache_breakpoint" ? undefined : v))) as unknown[];
    const reasoning = ask.effort === "" && ask.minds !== true ? undefined : { effort: ask.effort === "" ? undefined : ask.effort, summary: ask.minds === true ? "auto" : undefined };
    return { ...rest, input: unmarked, reasoning, session_id: OpenAI.session(ask), cache_control: { type: "ephemeral", ttl: "1h" }, provider: config.ZDR ? { zdr: true } : undefined };
  }

  export const router: Wire<State, Event> = {
    key     : "openrouter",
    idle    : 1200e3,
    url     : "https://openrouter.ai/api/v1/responses",
    headers : (key) => ({ authorization: "Bearer " + key, "content-type": "application/json", "x-title": "Ki" }),
    body    : OpenAI.router_body,
    start   : () => ({ res: null, error: null }),
    read    : OpenAI.read,
    begun   : (ev) => ev.type === "response.output_item.added",
    step    : OpenAI.step,
  };

  export const wire: Wire<State, Event> = {
    key     : "openai",
    idle    : 1200e3,
    url     : "https://api.openai.com/v1/responses",
    headers : (key) => ({ authorization: "Bearer " + key, "content-type": "application/json" }),
    body    : OpenAI.body,
    start   : () => ({ res: null, error: null }),
    read    : OpenAI.read,
    begun   : (ev) => ev.type === "response.output_item.added",
    step    : OpenAI.step,
  };

}
