import * as crypto from "node:crypto";
import * as path from "node:path";
import { get, list, rec, str } from "../../Json.ts";
import { CASES, type Kind, type Vendor } from "./cases.ts";

export type UsageMode = "none" | "zero" | "late" | "dup" | "after";

type DbStepSpec = { step_type: number; status?: number; payload: string; raw_blob_b64?: string };

export type Order =
  | { what: "reply"; text: string; think?: string; pace?: number; usage?: UsageMode; no_db?: boolean }
  | { what: "tool"; calls: Array<[string, unknown]>; pace?: number; usage?: UsageMode; no_db?: boolean }
  | { what: "error"; kind: Kind; reset: number; prefix?: string; meta?: "update" | "result"; meta_extra?: Record<string, unknown>; split?: boolean; text?: string; think?: string; stop_reason?: string; db_step?: DbStepSpec; no_db?: boolean; once?: boolean }
  | { what: "stall"; ms: number }
  | { what: "cut" };

type Said = { role: string; text: string; marked: boolean };

type Seen = { n: number; at: string; vendor: string; path: string; model: string; answer: string; system: string; tools: string[]; said: Said[]; latest: string; headers: Record<string, string>; body: unknown };

type Used = { input: number; read: number; write: number };

// pace: ms between one block's end and the next's start; minds: the
// request asked for reasoning text, which a vendor otherwise leaves out;
// search: OpenAI's own web search, of that action; server: Anthropic's own
// tool call, its result the block after it; sources: the request asked for
// the pages a search consulted; code: Codex's code mode's call of its exec
// tool, its tool calls in JavaScript
type Sent = { blocks: Array<{ text: string } | { id: string; name: string; json: string } | { think: string } | { search: Record<string, unknown> } | { code: { id: string; js: string } }>; stall: number; cut: boolean; pace: number; minds: boolean; sources: boolean };

export const CONTROL = 9999;
const GENERIC = 9998;
const GENERIC_MODELS = ["qwen3.5:35b", "google/gemma-4-26b-a4b-qat", "llama3.3:latest"];

const MIRROR = "/mirror";

// the compactor's task, as Memory.ts words it, past its view
const TASK = /^Compaction: (?:summarize leaf \d+ |merge lines \d+(?:\+\d+)? and \d+(?:\+\d+)?, )/m;

const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

const QUEUE: Array<Order & { match: string }> = [];
const LOG: Seen[] = [];
const CACHED = new Set<string>();
const LIMITED: Partial<Record<Vendor | "google-sub", number>> = {};
const REFUSE = new Set<string>();
const EMAIL = "tester@example.com";
const ACCOUNT = crypto.randomUUID();
const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

const id = (prefix: string, n = 24, abc = B62) => prefix + Array.from(crypto.randomBytes(n), (b) => abc[b % abc.length]).join("");
const hex = (prefix: string) => prefix + crypto.randomBytes(25).toString("hex");
const tokens = (s: string) => Math.ceil(s.length / 4);
const secs = () => Math.floor(Date.now() / 1e3);

function text_of(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  return list(content).map((b) => str(get(b, "text")) ?? text_of(get(b, "content")) ?? str(get(b, "output")) ?? "").join("\n");
}

function said(vendor: Vendor, body: unknown): { system: string; said: Said[]; segs: string[]; marks: number[] } {
  const segs: string[] = [];
  const marks: number[] = [];
  const add = (x: unknown, marked: boolean) => {
    segs.push(JSON.stringify(x, (k, v: unknown) => (k === "cache_control" ? undefined : v)));
    if (marked) {
      marks.push(segs.length - 1);
    }
  };
  const out: Said[] = [];
  if (vendor.startsWith("claude")) {
    add(get(body, "tools") ?? [], false);
    const system = list(get(body, "system"));
    // (Claude Code's billing block changes every request; the API doesn't cache it)
    system.filter((b) => !text_of([b]).startsWith("x-anthropic-billing-header:")).forEach((b) => add(b, get(b, "cache_control") !== undefined));
    for (const m of list(get(body, "messages"))) {
      const blocks = typeof get(m, "content") === "string" ? [{ type: "text", text: get(m, "content") }] : list(get(m, "content"));
      blocks.forEach((b) => add(b, get(b, "cache_control") !== undefined));
      out.push({ role: String(get(m, "role")), text: text_of(blocks), marked: blocks.some((b) => get(b, "cache_control") !== undefined) });
    }
    if (get(body, "cache_control") !== undefined && segs.length > 0) {
      marks.push(segs.length - 1);
    }
    return { system: text_of(system), said: out, segs, marks };
  }
  const items = list(get(body, "input"));
  // OpenRouter's one mark, at the top, caches all of it
  add([get(body, "instructions") ?? "", get(body, "tools") ?? []], true);
  for (const i of items) {
    if (vendor === "openai-sub") {
      // Codex gives each request's items fresh ids and times: a request reads
      // from the cache what of the one before it repeats, part by part
      const { id: _, internal_chat_message_metadata_passthrough: __, content, ...rest } = rec(i) ? i : {};
      add(rest, true);
      list(content).forEach((part) => add(part, true));
    } else {
      add(i, true);
    }
    const role = str(get(i, "role")) ?? str(get(i, "type")) ?? "item";
    out.push({ role, text: text_of(get(i, "content")) || str(get(i, "arguments")) || text_of(get(i, "output")), marked: false });
  }
  const system = str(get(body, "instructions")) ?? (out[0]?.role === "developer" || out[0]?.role === "system" ? out.shift()?.text ?? "" : "");
  return { system, said: out, segs, marks };
}

// a prompt cache by prefix: each mark caches the request up to it; a later
// request reads its longest cached prefix, and writes from there to its last mark
function cache(segs: string[], marks: number[], scope = ""): Used {
  const at: number[] = [];
  const keys: string[] = [];
  let h = scope;
  let chars = 0;
  for (const s of segs) {
    h = crypto.createHash("sha1").update(h + s).digest("hex");
    chars += s.length;
    keys.push(h);
    at.push(Math.ceil(chars / 4));
  }
  const total = at.at(-1) ?? 0;
  const read = Math.max(0, ...keys.map((k, i) => (CACHED.has(k) ? at[i] : 0)));
  const last = marks.at(-1);
  const write = last === undefined || CACHED.has(keys[last]) ? 0 : at[last] - read;
  marks.forEach((m) => CACHED.add(keys[m]));
  return { input: Math.max(1, total - read - write), read, write };
}

// the compactor's calls take only what's matched to their task, "Compaction:"
function pick(latest: string, compaction: boolean): Order {
  const k = QUEUE.findIndex((o) => (compaction ? o.match.startsWith("Compaction:") && latest.includes(o.match) : o.match === "" || latest.includes(o.match)));
  if (k >= 0) {
    return QUEUE.splice(k, 1)[0];
  }
  return { what: "reply", text: compaction ? "Summary: " + (latest.split("<input>").pop() ?? "").slice(0, 80).replace(/\s+/g, " ").trim() : "ok" };
}

function chunks(text: string): string[] {
  return text.match(/(\S+\s*){1,3}|\s+/g) ?? [""];
}

function sse(events: Array<[string, object]>, stall: number, cut: boolean, headers: Record<string, string>): Response {
  const keep = cut ? Math.ceil(events.length / 2) : events.length;
  const stream = new ReadableStream<string>({
    async pull(c) {
      for (const [k, [name, data]] of events.slice(0, keep).entries()) {
        if (name === "pause") {
          await Bun.sleep(Number(get(data, "ms")));
          continue;
        }
        c.enqueue("event: " + name + "\ndata: " + JSON.stringify(data) + "\n\n");
        await Bun.sleep(k === 1 && stall > 0 ? stall : 15);
      }
      if (cut) {
        c.error(new Error("cut"));
        return;
      }
      c.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", ...headers } });
}

function limits(vendor: Vendor): Record<string, string> {
  const hours = String(secs() + 3 * 3600);
  const days = String(secs() + 4 * 86400);
  switch (vendor) {
    case "claude-sub":
      return {
        "anthropic-ratelimit-unified-status": "allowed", "anthropic-ratelimit-unified-reset": hours, "anthropic-ratelimit-unified-representative-claim": "five_hour",
        "anthropic-ratelimit-unified-5h-status": "allowed", "anthropic-ratelimit-unified-5h-reset": hours, "anthropic-ratelimit-unified-5h-utilization": "0.12",
        "anthropic-ratelimit-unified-7d-status": "allowed", "anthropic-ratelimit-unified-7d-reset": days, "anthropic-ratelimit-unified-7d-utilization": "0.31",
        "anthropic-ratelimit-unified-fallback-percentage": "0.5", "anthropic-ratelimit-unified-overage-status": "rejected", "anthropic-ratelimit-unified-overage-disabled-reason": "org_level_disabled",
      };
    case "openai-sub":
      return {
        "x-codex-primary-used-percent": "12", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-after-seconds": String(3 * 3600),
        "x-codex-secondary-used-percent": "31", "x-codex-secondary-window-minutes": "10080", "x-codex-secondary-reset-after-seconds": String(4 * 86400),
      };
    case "openrouter-api":
      return {};
  }
}

function json(status: number, body: object, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers });
}

function anthropic_ttl(body: unknown): "5m" | "1h" {
  const seen: string[] = [];
  const check = (x: unknown) => {
    const t = str(get(get(x, "cache_control"), "ttl"));
    if (t !== undefined) {
      seen.push(t);
    }
  };
  check(body);
  list(get(body, "tools")).forEach(check);
  list(get(body, "system")).forEach(check);
  for (const m of list(get(body, "messages"))) {
    if (Array.isArray(get(m, "content"))) {
      list(get(m, "content")).forEach(check);
    }
  }
  return seen.includes("1h") ? "1h" : "5m";
}

function anthropic(vendor: Vendor, model: string, sent: Sent, used: Used, ttl: "5m" | "1h"): Response {
  const events: Array<[string, object]> = [];
  const cache_creation = ttl === "1h" ? { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: used.write } : { ephemeral_5m_input_tokens: used.write, ephemeral_1h_input_tokens: 0 };
  const usage = { input_tokens: used.input, cache_creation_input_tokens: used.write, cache_read_input_tokens: used.read, cache_creation, output_tokens: 1, service_tier: "standard" };
  events.push(["message_start", { type: "message_start", message: { model, id: id("msg_01"), type: "message", role: "assistant", content: [], stop_reason: null, stop_sequence: null, usage } }]);
  let out = 0;
  sent.blocks.forEach((b, index) => {
    if ("think" in b) {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } }]);
      if (sent.pace === 0) {
        events.push(["pause", { ms: 5000 }]);
      }
      (!sent.minds ? [""] : b.think === "" ? [] : chunks(b.think)).forEach((thinking) => events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking } }]));
      if (sent.pace > 0) {
        events.push(["pause", { ms: sent.pace }]);
      }
      events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "signature_delta", signature: "fake-signature" } }]);
    } else if ("text" in b) {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } }]);
      events.push(["ping", { type: "ping" }]);
      chunks(b.text).forEach((text) => events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text } }]));
      out += tokens(b.text);
    } else if ("id" in b) {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {}, caller: { type: "direct" } } }]);
      events.push(["ping", { type: "ping" }]);
      (b.json.match(/.{1,12}/gs) ?? [""]).forEach((partial_json) => events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } }]));
      out += tokens(b.json);
    }
    events.push(["content_block_stop", { type: "content_block_stop", index }]);
    if (sent.pace > 0 && index < sent.blocks.length - 1) {
      events.push(["pause", { ms: sent.pace }]);
    }
  });
  const stop_reason = sent.blocks.some((b) => "id" in b) ? "tool_use" : "end_turn";
  events.push(["message_delta", { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { input_tokens: used.input, cache_creation_input_tokens: used.write, cache_read_input_tokens: used.read, output_tokens: out + 1 } }]);
  events.push(["message_stop", { type: "message_stop" }]);
  return sse(events, sent.stall, sent.cut, { "request-id": id("req_011C"), ...limits(vendor) });
}

function failure(vendor: Vendor, model: string, kind: Kind, reset: number, text?: string): Response {
  const c = CASES[kind][vendor];
  const at = { model, reset };
  const claude = vendor.startsWith("claude");
  const request = claude ? id("req_011C") : id("req_", 32, "0123456789abcdef");
  const headers: Record<string, string> = { [claude ? "request-id" : "x-request-id"]: request, ...limits(vendor), ...c.headers?.(at) };
  const tag = text === undefined ? null : /^([a-z_]+):/.exec(text);
  if (!claude && text !== undefined && tag !== null) {
    return json(400, { error: { message: text, type: "invalid_request_error", param: null, code: tag[1] } }, headers);
  }
  const body = c.body(at);
  if (c.stream !== undefined) {
    const said = c.stream === "error" && typeof body !== "string" ? [["error", { type: "error", sequence_number: 1, error: { message: get(body, "message"), type: "invalid_request_error", param: "input", code: get(body, "code") } }] as [string, object]] : [];
    return sse([
      ["response.created", { type: "response.created", sequence_number: 0, response: response(model, "in_progress", [], null) }],
      ...said,
      ["response.failed", { type: "response.failed", sequence_number: 1 + said.length, response: { ...response(model, "failed", [], null), error: body } }],
    ], 0, false, headers);
  }
  return typeof body === "string" ? new Response(body, { status: c.status, headers }) : json(c.status, claude ? { ...body, request_id: request } : body, headers);
}

function response(model: string, status: string, output: object[], usage: object | null): object {
  return { id: hex("resp_"), object: "response", created_at: secs(), status, background: false, error: null, incomplete_details: null, model, output, parallel_tool_calls: true, service_tier: "default", store: false, usage };
}

function openai(vendor: Vendor, model: string, sent: Sent, used: Used, raw_reasoning = false): Response {
  const events: Array<[string, object]> = [];
  const ev = (type: string, data: object) => events.push([type, { type, sequence_number: events.length, ...data }]);
  ev("response.created", { response: response(model, "in_progress", [], null) });
  ev("response.in_progress", { response: response(model, "in_progress", [], null) });
  const done: object[] = [];
  let out = 0;
  let end: unknown;
  sent.blocks.forEach((b, output_index) => {
    if ("think" in b) {
      const item = { id: hex("rs_"), type: "reasoning", summary: [], encrypted_content: "gAAAAB" + id("", 64) };
      const think = sent.minds ? b.think : "";
      ev("response.output_item.added", { output_index, item });
      if (sent.pace === 0) {
        events.push(["pause", { ms: 5000 }]);
      }
      if (think !== "") {
        if (raw_reasoning) {
          chunks(think).forEach((delta) => ev("response.reasoning_text.delta", { item_id: item.id, output_index, content_index: 0, delta }));
        } else {
          const part = { type: "summary_text", text: "" };
          ev("response.reasoning_summary_part.added", { item_id: item.id, output_index, summary_index: 0, part });
          chunks(think).forEach((delta) => ev("response.reasoning_summary_text.delta", { item_id: item.id, output_index, summary_index: 0, delta }));
        }
      }
      if (sent.pace > 0) {
        events.push(["pause", { ms: sent.pace }]);
      }
      const whole = raw_reasoning
        ? { ...item, summary: [], content: think === "" ? [] : [{ type: "reasoning_text", text: think }] }
        : { ...item, summary: think === "" ? [] : [{ type: "summary_text", text: think }] };
      ev("response.output_item.done", { output_index, item: whole });
      done.push(whole);
      return;
    }
    if ("search" in b) {
      // as chatgpt.com streamed gpt-6-luna's, 2026-11-24; its "status",
      // "quiet" (no web_search_call events) and "end" (how the response
      // ends after it) are the fake's, not the action's
      const { status = "completed", quiet, end: ends, ...act } = b.search;
      end ??= ends;
      const action = sent.sources ? act : { ...act, sources: undefined };
      const item = { id: hex("ws_"), type: "web_search_call", status: "in_progress" };
      const step = (type: string) => {
        if (quiet !== true) {
          ev("response.web_search_call." + type, { item_id: item.id, output_index });
        }
      };
      ev("response.output_item.added", { output_index, item });
      step("in_progress");
      step("searching");
      events.push(["pause", { ms: 1000 }]);
      if (status === "completed") {
        step("completed");
      }
      const whole = { ...item, status, action };
      ev("response.output_item.done", { output_index, item: whole });
      done.push(whole);
    } else if ("text" in b) {
      const item_id = hex("msg_");
      // its links cited, as OpenAI's answers after a search have them
      const annotations = [...b.text.matchAll(/\[([^\]]*)\]\(([^)]*)\)/g)].map((m) => ({ type: "url_citation", start_index: m.index, end_index: m.index + m[0].length, title: m[1], url: m[2] }));
      const part = { type: "output_text", annotations: [] as object[], logprobs: [], text: "" };
      ev("response.output_item.added", { output_index, item: { id: item_id, type: "message", status: "in_progress", content: [], role: "assistant" } });
      ev("response.content_part.added", { item_id, output_index, content_index: 0, part });
      chunks(b.text).forEach((delta) => ev("response.output_text.delta", { item_id, output_index, content_index: 0, delta, logprobs: [], obfuscation: id("", 8) }));
      ev("response.output_text.done", { item_id, output_index, content_index: 0, text: b.text, logprobs: [] });
      ev("response.content_part.done", { item_id, output_index, content_index: 0, part: { ...part, text: b.text, annotations } });
      const item = { id: item_id, type: "message", status: "completed", content: [{ ...part, text: b.text, annotations }], role: "assistant" };
      ev("response.output_item.done", { output_index, item });
      done.push(item);
      out += tokens(b.text);
    } else if ("code" in b) {
      const item_id = hex("ctc_");
      const item = { id: item_id, type: "custom_tool_call", status: "in_progress", call_id: b.code.id, name: "exec", input: "" };
      ev("response.output_item.added", { output_index, item });
      (b.code.js.match(/.{1,12}/gs) ?? [""]).forEach((delta) => ev("response.custom_tool_call_input.delta", { item_id, output_index, delta }));
      ev("response.custom_tool_call_input.done", { item_id, output_index, input: b.code.js });
      const whole = { ...item, status: "completed", input: b.code.js };
      ev("response.output_item.done", { output_index, item: whole });
      done.push(whole);
      out += tokens(b.code.js);
    } else if ("id" in b) {
      const item_id = hex("fc_");
      const item = { id: item_id, type: "function_call", status: "in_progress", arguments: "", call_id: b.id, name: b.name };
      ev("response.output_item.added", { output_index, item });
      (b.json.match(/.{1,12}/gs) ?? [""]).forEach((delta) => ev("response.function_call_arguments.delta", { item_id, output_index, delta, obfuscation: id("", 8) }));
      ev("response.function_call_arguments.done", { item_id, output_index, arguments: b.json });
      const whole = { ...item, status: "completed", arguments: b.json };
      ev("response.output_item.done", { output_index, item: whole });
      done.push(whole);
      out += tokens(b.json);
    }
    if (sent.pace > 0 && output_index < sent.blocks.length - 1) {
      events.push(["pause", { ms: sent.pace }]);
    }
  });
  const details = vendor === "openai-sub" ? { cached_tokens: used.read } : { cached_tokens: used.read, cache_write_tokens: used.write };
  const input = used.input + used.read + used.write;
  const usage = { input_tokens: input, input_tokens_details: details, output_tokens: out, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: input + out };
  const output = vendor === "openai-sub" ? [] : done;
  if (end === "failed") {
    ev("response.failed", { response: { ...response(model, "failed", output, usage), error: { code: "invalid_prompt", message: "The fake's response failed after its search." } } });
  } else if (end === "incomplete") {
    ev("response.incomplete", { response: { ...response(model, "incomplete", output, usage), incomplete_details: { reason: "max_output_tokens" } } });
  } else {
    ev("response.completed", { response: response(model, "completed", output, usage) });
  }
  return sse(events, sent.stall, sent.cut, limits(vendor));
}

function vendor_of(url: URL): Vendor | null {
  if (url.hostname === "api.anthropic.com" && url.pathname === "/v1/messages") {
    return "claude-sub";
  }
  if (url.hostname === "openrouter.ai" && url.pathname === "/api/v1/responses") {
    return "openrouter-api";
  }
  return url.hostname === "chatgpt.com" && url.pathname === "/backend-api/codex/responses" ? "openai-sub" : null;
}

// OpenRouter's public lists (#229, #263): chat models (a model without tools,
// a :free variant, and models with and without a Zero Data Retention endpoint
// among them), Speech-to-Text models, and ZDR endpoints
const ROUTED: Array<[string, number, string[], boolean, string[]]> = [
  ["anthropic/claude-fable-5.2", 1e6, ["low", "medium", "high", "xhigh", "max"], true, ["text", "image", "file"]],
  ["anthropic/claude-opus-5.6", 1e6, ["low", "medium", "high", "xhigh", "max"], true, ["text", "image", "file"]],
  ["anthropic/claude-sonnet-5.6", 1e6, ["low", "medium", "high", "xhigh", "max"], true, ["text", "image", "file"]],
  ["anthropic/claude-haiku-5.5", 1e6, ["low", "medium", "high", "xhigh", "max"], true, ["text", "image", "file"]],
  ["anthropic/claude-opus-4.1", 2e5, ["low", "medium", "high"], true, ["text", "image"]],
  ["openai/gpt-6.3-astra", 1.05e6, ["low", "medium", "high", "xhigh", "max"], true, ["text", "image", "audio", "file"]],
  ["openai/gpt-6.2-astra", 1.05e6, ["low", "medium", "high", "xhigh", "max"], true, ["text", "image", "file"]],
  ["openai/gpt-6.2-sol", 1.05e6, ["low", "medium", "high", "xhigh", "max"], true, ["text", "image", "file"]],
  ["openai/gpt-6.1-terra", 1.05e6, ["none", "low", "medium", "high", "xhigh", "max"], true, ["text", "image", "file"]],
  ["openai/gpt-6-luna", 1.05e6, ["none", "low", "medium", "high", "xhigh", "max"], true, ["text", "image"]],
  ["google/gemini-4-neon", 1048576, ["low", "medium", "high", "xhigh"], true, ["text", "image", "audio", "video", "file"]],
  ["google/gemini-4-carbon", 1048576, ["low", "medium", "high"], true, ["text", "image", "audio", "video", "file"]],
  ["google/gemini-helium", 1048576, ["low", "medium", "high", "xhigh"], true, ["text", "image", "audio", "video", "file"]],
  ["deepseek/deepseek-v4", 163840, [], true, ["text"]],
  ["x-ai/grok-5", 2e6, ["low", "high"], false, ["text", "image"]],
  ["qwen/qwen4-coder:free", 262144, [], true, ["text"]],
];

const STT: Array<[string, boolean]> = [
  ["microsoft/mai-transcribe-2.5", true],
  ["openai/gpt-transcribe", false],
  ["openai/gpt-transcribe-mini", false],
  ["google/gemini-3-flash-stt", true],
  ["mistralai/voxtral-mini", true],
];

const TTS_MODELS: Array<{
  id: string;
  provider_slug: string;
  voices: string[] | "unknown";
  formats: string[];
  top_max?: number;
  ep_max: number;
}> = [
  { id: "openai/tts-1", provider_slug: "openai", voices: ["alloy", "nova", "echo"], formats: ["mp3", "wav"], top_max: 4096, ep_max: 4096 },
  { id: "google/gemini-tts", provider_slug: "google-vertex", voices: ["Kore", "Puck"], formats: ["pcm", "wav"], top_max: 4000, ep_max: 4000 },
  { id: "qwen/qwen-audio-3.1-tts-next", provider_slug: "alibaba", voices: "unknown", formats: ["mp3", "wav"], top_max: 4000, ep_max: 4000 },
  { id: "mistralai/voxtral-mini-tts-3-1", provider_slug: "mistral/zdr", voices: ["en_female", "en_male"], formats: ["mp3"], top_max: 3000, ep_max: 3000 },
  { id: "sesame/csm-1b", provider_slug: "deepinfra", voices: ["alloy"], formats: ["wav"], top_max: 500, ep_max: 200 },
];

// valid tiny 8kHz mono 16-bit PCM WAV (~120ms silence) so Chromium <audio> decodes and fires ended
function fake_wav(): ArrayBuffer {
  const samples = 960;
  const buf = new ArrayBuffer(44 + samples * 2);
  const v = new DataView(buf);
  const w = (off: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  w(0, "RIFF"); v.setUint32(4, 36 + samples * 2, true); w(8, "WAVE");
  w(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 16000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, "data"); v.setUint32(40, samples * 2, true);
  return buf;
}

function lists(url: URL): Response | null {
  if (url.hostname === "openrouter.ai" && url.pathname === "/api/v1/models") {
    const data = [...ROUTED.map(([id, context_length, efforts, , input_modalities]) => ({ id, name: id, context_length, architecture: { input_modalities }, supported_parameters: ["tools", "tool_choice", ...(efforts.length > 0 ? ["reasoning"] : [])], ...(efforts.length > 0 ? { reasoning: { supported_efforts: [...efforts].reverse(), default_effort: efforts.includes("medium") ? "medium" : efforts[0] } } : {}) })), { id: "mistralai/no-tools-7b", name: "no tools", context_length: 32768, architecture: { input_modalities: ["text"] }, supported_parameters: ["temperature"] }];
    return json(200, { data });
  }
  if (url.hostname === "openrouter.ai" && url.pathname === "/api/v1/audio/transcriptions/models") {
    return json(200, { data: STT.map(([id]) => ({ id, name: id })) });
  }
  if (url.hostname === "openrouter.ai" && url.pathname === "/api/v1/audio/speech/models") {
    const data = TTS_MODELS.map((m) => {
      const voice = m.voices === "unknown" ? { type: "unknown" } : { type: "enum", values: m.voices };
      const out_mod = { type: "audio", supported_parameters: { voice, response_format: { type: "enum", values: m.formats } } };
      return {
        id: m.id,
        name: m.id,
        input_modalities: [{ type: "text", ...(m.top_max === undefined ? {} : { max_characters: m.top_max }) }],
        output_modalities: [out_mod],
        endpoints: [{
          provider_slug: m.provider_slug,
          input_modalities: [{ type: "text", max_characters: m.ep_max }],
          output_modalities: [out_mod],
        }],
      };
    });
    return json(200, { data });
  }
  if (url.hostname === "openrouter.ai" && url.pathname === "/api/v1/endpoints/zdr") {
    const ids = [...ROUTED.filter(([, , , zdr]) => zdr).map(([id]) => id), ...STT.filter(([, zdr]) => zdr).map(([id]) => id)];
    return json(200, { data: ids.map((id) => ({ model_id: id, provider_name: "Fake", name: "Fake | " + id })) });
  }
  return null;
}

async function speech_req(req: Request, vendor: string, path_str: string, require_auth: boolean): Promise<Response> {
  if (require_auth && req.headers.get("authorization") === null) {
    return json(401, { error: { message: "No auth credentials found" } });
  }
  const body: unknown = await req.json().catch(() => ({}));
  const model = str(get(body, "model")) ?? "";
  const input = str(get(body, "input")) ?? "";
  const fmt = str(get(body, "response_format")) ?? "mp3";
  const latest = "tts " + model + " " + input;
  LOG.push({ n: LOG.length + 1, at: new Date().toISOString(), vendor, path: path_str, model, answer: fmt, system: "", tools: [], said: [], latest, headers: Object.fromEntries(req.headers), body });
  LOG.splice(0, LOG.length - 200);
  return new Response(fake_wav(), { status: 200, headers: { "content-type": "audio/wav" } });
}

async function transcribe(req: Request): Promise<Response> {
  if (req.headers.get("authorization") === null) {
    return json(401, { error: { message: "No auth credentials found" } });
  }
  const body: unknown = await req.json().catch(() => ({}));
  const model = str(get(body, "model")) ?? "";
  const format = str(get(get(body, "input_audio"), "format")) ?? "";
  const latest = "transcribe " + model + " " + format;
  const k = QUEUE.findIndex((o) => o.match === "" || latest.includes(o.match));
  const picked = k >= 0 ? QUEUE.splice(k, 1)[0] : null;
  const text = picked?.what === "reply" ? picked.text : "transcribed " + model + " " + format;
  LOG.push({ n: LOG.length + 1, at: new Date().toISOString(), vendor: "openrouter-api", path: "/api/v1/audio/transcriptions", model, answer: text, system: "", tools: [], said: [], latest, headers: Object.fromEntries(req.headers), body });
  LOG.splice(0, LOG.length - 200);
  if (picked?.what === "error") {
    return json(400, { error: { message: "fake transcription error: " + picked.kind } });
  }
  return json(200, { text });
}

function jwt(claims: object): string {
  const b64 = (x: object) => Buffer.from(JSON.stringify(x)).toString("base64url");
  return b64({ alg: "RS256", typ: "JWT" }) + "." + b64({ exp: secs() + 10 * 86400, iat: secs(), ...claims }) + ".fake";
}

function chatgpt_tokens(): object {
  const auth = { "https://api.openai.com/auth": { chatgpt_account_id: ACCOUNT, chatgpt_plan_type: "plus" } };
  return { id_token: jwt({ email: EMAIL, ...auth }), access_token: jwt(auth), refresh_token: id("rt_", 40), token_type: "Bearer", expires_in: 864000 };
}

async function sign_in(url: URL, req: Request): Promise<Response | null> {
  const text = await req.clone().text();
  const field = (k: string) => str(get(JSON.parse(text.startsWith("{") ? text : "{}"), k)) ?? new URLSearchParams(text).get(k);
  switch (url.pathname) {
    case "/api/accounts/deviceauth/usercode":
      return json(200, { device_auth_id: id("deviceauth_", 32), user_code: "FAKE-" + id("", 5, "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"), interval: "1" });
    case "/api/accounts/deviceauth/token":
      return json(200, { authorization_code: id("ac_", 40), code_challenge: id("", 43), code_verifier: id("", 43) });
    case "/oauth/revoke":
      return json(200, {});
    case "/oauth/token":
    case "/v1/oauth/token": {
      const claude = url.pathname === "/v1/oauth/token";
      if (field("grant_type") === "refresh_token" && REFUSE.delete(claude ? "claude-sub" : "openai-sub")) {
        return claude
          ? json(400, { error: "invalid_grant", error_description: "Refresh token not found or invalid" })
          : json(401, { error: { message: "Your refresh token has expired. Please log out and sign in again.", type: "invalid_request_error", code: "refresh_token_expired", param: null } });
      }
      return json(200, claude ? { token_type: "Bearer", access_token: id("sk-ant-oat01-", 80), refresh_token: id("sk-ant-ort01-", 80), expires_in: 28800, scope: "user:inference user:profile user:sessions:claude_code", account: { uuid: ACCOUNT, email_address: EMAIL }, organization: { uuid: ACCOUNT, name: EMAIL + "'s Organization" } } : chatgpt_tokens());
    }
    case "/cai/oauth/authorize": {
      const back = new URL(url.searchParams.get("redirect_uri") ?? "");
      back.search = new URLSearchParams({ code: id("", 40), state: url.searchParams.get("state") ?? "" }).toString();
      return Response.redirect(back.toString(), 302);
    }
    case "/oauth/code/callback":
      return new Response("<!doctype html><title>Authentication code</title><p>Paste this into Claude Code:</p><code>" + (url.searchParams.get("code") ?? "") + "#" + (url.searchParams.get("state") ?? "") + "</code>", { headers: { "content-type": "text/html" } });
    case "/api/oauth/profile":
      return json(200, { account: { uuid: ACCOUNT, email: EMAIL, full_name: "Tester", display_name: "Tester", has_claude_max: true, has_claude_pro: false }, organization: { uuid: ACCOUNT, name: EMAIL + "'s Organization", organization_type: "claude_max", rate_limit_tier: "default_claude_max_20x", billing_type: "stripe_subscription" } });
    case "/backend-api/wham/accounts/check":
      return json(200, { accounts: [{ id: req.headers.get("chatgpt-account-id") ?? ACCOUNT, workspace_backend_origin: "https://chatgpt.com", account_routing_override: "NO_CONSTRAINT" }] });
    case "/backend-api/codex/models":
      return json(404, { detail: "Not Found" });
    case "/backend-api/wham/usage": {
      const until = LIMITED["openai-sub"] ?? 0;
      const window = (used: number, seconds: number, after: number) => ({ used_percent: used, limit_window_seconds: seconds, reset_after_seconds: after, reset_at: secs() + after });
      return json(200, { plan_type: "plus", rate_limit: { allowed: until <= Date.now(), limit_reached: until > Date.now(), primary_window: window(until > Date.now() ? 100 : 12, 18000, until > Date.now() ? Math.ceil((until - Date.now()) / 1e3) : 3 * 3600), secondary_window: window(31, 604800, 4 * 86400) }, credits: null });
    }
  }
  return null;
}

async function model(req: Request, vendor: Vendor, url: URL): Promise<Response> {
  // Codex sends its requests zstd-compressed
  const bytes = new Uint8Array(await req.arrayBuffer());
  const raw = new TextDecoder().decode(req.headers.get("content-encoding") === "zstd" ? Bun.zstdDecompressSync(bytes) : bytes);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return json(400, { error: { message: "body is not JSON" } });
  }
  const name = str(get(body, "model")) ?? "";
  const got = said(vendor, body);
  const last = (got.said.findLast((m) => m.role !== "system" && m.text !== "")?.text ?? "").replace(REMINDER, "");
  const latest = (last.replace(/<chat>[\s\S]*<\/chat>/, "").split(/^A new message from [^:\n]+:$/m).pop() ?? "").trim();
  const first = got.said.find((m) => m.role === "user")?.text.replace(REMINDER, "") ?? "";
  const compaction = TASK.test(first.replace(/<chat>[\s\S]*<\/chat>/, ""));
  const until = LIMITED[vendor] ?? 0;
  const order: Order = until > Date.now() ? { what: "error", kind: "usage-limit", reset: until } : pick(latest, compaction);
  const tools = list(get(body, "tools")).map((t) => str(get(t, "name")) ?? str(get(t, "type")) ?? "");
  LOG.push({ n: LOG.length + 1, at: new Date().toISOString(), vendor, path: url.pathname, model: name, answer: JSON.stringify(order), system: got.system, tools, said: got.said, latest, headers: Object.fromEntries(req.headers), body });
  LOG.splice(0, LOG.length - 200);
  const claude = vendor.startsWith("claude");
  if (order.what === "error") {
    if (order.kind === "usage-limit") {
      LIMITED[vendor] = order.reset;
    }
    if (order.kind === "auth-expired") {
      REFUSE.add(vendor);
    }
    if (order.think !== undefined) {
      const minds = claude ? get(get(body, "thinking"), "display") === "summarized" : get(get(body, "reasoning"), "summary") !== undefined;
      const think = minds ? order.think : "";
      const c = CASES[order.kind][vendor];
      const headers: Record<string, string> = { [claude ? "request-id" : "x-request-id"]: id("req_"), ...limits(vendor), ...c.headers?.({ model: name, reset: order.reset }) };
      if (claude) {
        const events: Array<[string, object]> = [
          ["message_start", { type: "message_start", message: { model: name, id: id("msg_01"), type: "message", role: "assistant", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
          ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }],
          ...(think === "" ? [] : chunks(think).map((thinking): [string, object] => ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking } }])),
          ["error", { type: "error", error: { type: order.kind === "overloaded" ? "overloaded_error" : order.kind === "rate-limit" ? "rate_limit_error" : "invalid_request_error", message: "Mid-thinking " + order.kind } }],
        ];
        return sse(events, 0, false, headers);
      }
      const item = { id: hex("rs_"), type: "reasoning", summary: [], encrypted_content: "gAAAAB" + id("", 64) };
      const events: Array<[string, object]> = [
        ["response.created", { type: "response.created", sequence_number: 0, response: response(name, "in_progress", [], null) }],
        ["response.output_item.added", { type: "response.output_item.added", sequence_number: 1, output_index: 0, item }],
        ...(think === "" ? [] : [
          ["response.reasoning_summary_part.added", { type: "response.reasoning_summary_part.added", sequence_number: 2, item_id: item.id, output_index: 0, summary_index: 0, part: { type: "summary_text", text: "" } }] as [string, object],
          ...chunks(think).map((delta, k): [string, object] => ["response.reasoning_summary_text.delta", { type: "response.reasoning_summary_text.delta", sequence_number: 3 + k, item_id: item.id, output_index: 0, summary_index: 0, delta }]),
        ]),
        ["response.failed", { type: "response.failed", sequence_number: 99, response: { ...response(name, "failed", [], null), error: { code: order.kind === "rate-limit" ? "rate_limit_exceeded" : order.kind === "overloaded" ? "server_error" : "invalid_prompt", message: "Mid-thinking " + order.kind } } }],
      ];
      return sse(events, 0, false, headers);
    }
    return failure(vendor, name, order.kind, order.reset, order.text);
  }
  const named = (n: string) => tools.find((t) => t === n || t.endsWith("__" + n)) ?? n;
  const think = order.what === "reply" && order.think !== undefined ? [{ think: order.think }] : [];
  const hosted = (n: string) => !claude && n === "web_search" && tools.includes("web_search");
  // Codex's code mode, for the GPT-6 models: every call the model makes but
  // a search is its exec tool's JavaScript, which calls Ki's tools
  const code = list(get(body, "input")).some((i) => get(i, "type") === "additional_tools" && JSON.stringify(i).includes('"name":"exec"'));
  const coded = order.what === "tool" && code ? order.calls.filter(([n]) => n !== "web_search") : [];
  const one_js = ([n, input]: [string, unknown]) => "(async () => { const r = await tools[" + JSON.stringify(n) + "](" + JSON.stringify(input) + "); if (typeof r === \"string\" && /(?:^|\\n)data:(?:image|audio)\\//.test(r)) { for (const line of r.split(\"\\n\")) { if (line.startsWith(\"data:image/\")) image(line); else if (line.startsWith(\"data:audio/\")) audio(line); else if (line !== \"\") text(line); } } else { text(JSON.stringify(r)); } })()";
  const paced = order.what === "tool" && (order.pace ?? 0) > 0;
  const code_blocks: Sent["blocks"] = coded.length === 0 ? [] : paced ? coded.map((c) => ({ code: { id: id("call_"), js: "await " + one_js(c) + ";" } })) : [{ code: { id: id("call_"), js: coded.length === 1 ? "await " + one_js(coded[0]) + ";" : "await Promise.all([" + coded.map(one_js).join(", ") + "]);" } }];
  const calls: Sent["blocks"] = order.what === "tool" ? [...code_blocks, ...order.calls.filter((c) => !coded.includes(c)).flatMap(([n, input]): Sent["blocks"] => (hosted(n) ? [{ search: rec(input) ? input : {} }] : [{ id: claude ? id("toolu_01") : id("call_"), name: named(n), json: JSON.stringify(input) }]))] : [];
  // a response of hosted calls only goes on to its answer, as the vendors' do
  const answer = calls.length > 0 && calls.every((b) => "search" in b) ? [{ text: "ok" }] : [];
  const blocks: Sent["blocks"] = order.what === "tool" ? [...calls, ...answer] : [...think, { text: order.what === "reply" ? order.text : "ok" }];
  const minds = claude ? get(get(body, "thinking"), "display") === "summarized" : get(get(body, "reasoning"), "summary") !== undefined;
  const sources = list(get(body, "include")).includes("web_search_call.action.sources");
  const sent: Sent = { blocks, stall: order.what === "stall" ? order.ms : 0, cut: order.what === "cut", pace: order.what === "tool" || order.what === "reply" ? order.pace ?? 0 : 0, minds, sources };
  const used = cache(got.segs, got.marks);
  return claude ? anthropic(vendor, name, sent, used, anthropic_ttl(body)) : openai(vendor, name, sent, used);
}

// a call of agy's (agy.ts), which asks the fake for its next answer here,
// for the text its prompt or its last tool results end in
function agy(asked: unknown): Response {
  const [model, system, latest, first] = ["model", "system", "latest", "first"].map((k) => str(get(asked, k)) ?? "");
  const segs = list(get(asked, "segs")).map(String);
  const until = LIMITED["google-sub"] ?? 0;
  const order: Order = until > Date.now() ? { what: "error", kind: "usage-limit", reset: until } : pick(latest, TASK.test(first.replace(/<chat>[\s\S]*<\/chat>/, "")));
  if (order.what === "error" && order.kind === "usage-limit" && order.once !== true && order.reset > Date.now()) {
    LIMITED["google-sub"] = order.reset;
  }
  LOG.push({ n: LOG.length + 1, at: new Date().toISOString(), vendor: "google-sub", path: "agy acp", model, answer: JSON.stringify(order), system, tools: list(get(asked, "tools")).map(String), said: [], latest, headers: {}, body: asked });
  LOG.splice(0, LOG.length - 200);
  return json(200, { order, used: cache(segs, segs.map((_, k) => k), str(get(asked, "sessionId")) ?? "") });
}

async function control(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === "POST" && url.pathname === "/agy") {
    return agy(await req.json());
  }
  if (req.method === "POST" && url.pathname === "/queue") {
    QUEUE.push((await req.json()) as Order & { match: string });
    return json(200, { queued: QUEUE.length });
  }
  if (url.pathname === "/clear") {
    QUEUE.length = 0;
    REFUSE.clear();
    Object.keys(LIMITED).forEach((k) => delete LIMITED[k as Vendor | "google-sub"]);
    return json(200, {});
  }
  const match = url.searchParams.get("match") ?? "";
  const seen = LOG.filter((s) => s.latest.includes(match));
  const brief = (s: Seen) => ({ ...s, body: undefined, said: undefined, system: undefined, headers: undefined, latest: s.latest.slice(0, 120) });
  return json(200, { queue: QUEUE, log: url.pathname === "/last" ? seen.slice(-1) : seen.map(brief) });
}

// the harnesses' downloads (mirror.ts), as their vendors serve them
async function mirrored(url: URL): Promise<Response | null> {
  const file = Bun.file(path.join(MIRROR, url.hostname, url.pathname));
  return url.pathname.includes("..") || !(await file.exists()) ? null : new Response(file);
}

if (import.meta.main) {
  const dir = process.argv[2] ?? "/rig/certs";
  Bun.serve({
    port: 443, idleTimeout: 0, tls: { cert: Bun.file(dir + "/server.pem"), key: Bun.file(dir + "/server.key") },
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST" && url.hostname === "openrouter.ai" && url.pathname === "/api/v1/audio/transcriptions") {
        return transcribe(req);
      }
      if (req.method === "POST" && url.hostname === "openrouter.ai" && url.pathname === "/api/v1/audio/speech") {
        return speech_req(req, "openrouter-api", url.pathname, true);
      }
      const vendor = vendor_of(url);
      // Codex asks for a WebSocket first; 426 sends it to HTTPS for the session
      if (vendor !== null && req.headers.get("upgrade") === "websocket") {
        return new Response(null, { status: 426 });
      }
      // as Codex signed out asks, with no key or sign-in
      if (vendor !== null && req.headers.get("authorization") === null && req.headers.get("x-api-key") === null) {
        return json(401, { error: { message: "You didn't provide an API key.", type: "invalid_request_error", code: null, param: null } });
      }
      if (vendor !== null && req.method === "POST") {
        return model(req, vendor, url);
      }
      const listed = req.method === "GET" ? lists(url) ?? (await mirrored(url)) : null;
      if (listed !== null) {
        return listed;
      }
      if (url.pathname === "/v1/messages/count_tokens") {
        return json(200, { input_tokens: tokens(await req.text()) });
      }
      const answer = await sign_in(url, req);
      LOG.push({ n: LOG.length + 1, at: new Date().toISOString(), vendor: url.hostname, path: url.pathname, model: "", answer: answer === null ? "{}" : String(answer.status), system: "", tools: [], said: [], latest: "", headers: Object.fromEntries(req.headers), body: null });
      return answer ?? json(200, {});
    },
  });
  Bun.serve({
    port: GENERIC, hostname: "127.0.0.1", idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/v1/models") {
        return json(200, { object: "list", data: GENERIC_MODELS.map((id) => ({ id, object: "model", context_length: 131072 })) });
      }
      if (req.method === "POST" && url.pathname === "/v1/audio/transcriptions") {
        const fd = await req.formData().catch(() => null);
        const raw_m = fd?.get("model");
        const model = typeof raw_m === "string" ? raw_m : "";
        const file = fd?.get("file");
        const fname = file instanceof File ? file.name : "";
        const size = file instanceof File ? file.size : 0;
        const latest = "generic-stt " + model + " " + fname;
        const k = QUEUE.findIndex((o) => o.match === "" || latest.includes(o.match));
        const picked = k >= 0 ? QUEUE.splice(k, 1)[0] : null;
        const text = picked?.what === "reply" ? picked.text : "multipart " + model + " " + fname;
        LOG.push({ n: LOG.length + 1, at: new Date().toISOString(), vendor: "generic-api", path: url.pathname, model, answer: text, system: "", tools: [], said: [], latest, headers: Object.fromEntries(req.headers), body: { model, file: fname, size } });
        LOG.splice(0, LOG.length - 200);
        if (picked?.what === "error") {
          return json(400, { error: { message: "fake generic stt error: " + picked.kind } });
        }
        return json(200, { text });
      }
      if (req.method === "POST" && url.pathname === "/v1/audio/speech") {
        return speech_req(req, "generic-api", url.pathname, false);
      }
      if (req.method === "POST" && url.pathname === "/v1/responses") {
        const body: unknown = await req.json();
        const name = str(get(body, "model")) ?? "";
        const got = said("openrouter-api", body);
        const latest = [...got.said].reverse().find((m) => m.text !== "")?.text ?? "";
        const first = got.said[0]?.text ?? "";
        const order = pick(latest, TASK.test(first.replace(/<chat>[\s\S]*<\/chat>/, "")));
        const tools = list(get(body, "tools")).map((t) => str(get(t, "name")) ?? str(get(t, "type")) ?? "");
        LOG.push({ n: LOG.length + 1, at: new Date().toISOString(), vendor: "generic-api", path: url.pathname, model: name, answer: JSON.stringify(order), system: got.system, tools, said: got.said, latest, headers: Object.fromEntries(req.headers), body });
        LOG.splice(0, LOG.length - 200);
        if (order.what === "error") {
          return failure("openrouter-api", name, order.kind, order.reset, order.text);
        }
        const named = (n: string) => tools.find((t) => t === n || t.endsWith("__" + n) || t.endsWith("_" + n)) ?? n;
        const think = order.what === "reply" && order.think !== undefined ? [{ think: order.think }] : [];
        const calls: Sent["blocks"] = order.what === "tool" ? order.calls.map(([n, input]) => ({ id: id("call_"), name: named(n), json: JSON.stringify(input) })) : [];
        const blocks: Sent["blocks"] = order.what === "tool" ? calls : [...think, { text: order.what === "reply" ? order.text : "ok" }];
        const minds = get(get(body, "reasoning"), "summary") !== undefined;
        const sent: Sent = { blocks, stall: order.what === "stall" ? order.ms : 0, cut: order.what === "cut", pace: order.what === "tool" || order.what === "reply" ? order.pace ?? 0 : 0, minds, sources: false };
        const used = cache(got.segs, got.marks);
        return openai("openrouter-api", name, sent, used, true);
      }
      return json(404, { error: { message: "not found" } });
    },
  });
  Bun.serve({ port: CONTROL, hostname: "127.0.0.1", fetch: control });
  console.log("fake up: https :443, generic http://127.0.0.1:" + GENERIC + ", control http://127.0.0.1:" + CONTROL);
}
