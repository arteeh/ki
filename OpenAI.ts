import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import type { Ask, Img, Media } from "./AskAI.ts";
import { Agent, type Emit, type Entry, type Item, type Step, type Tool, type Use, type Wire } from "./Agent.ts";
import * as config from "./Config.ts";
import { get, str, text_of } from "./Json.ts";
import { Pick, type Modality } from "./Pick.ts";
import * as Prompts from "./Prompts.ts";
import { media_by_type } from "./View.ts";

export type MediaCache = Map<string, string | null>;

type MediaState = { paths: Set<string>; cache: MediaCache };

type Content = { type: string; text?: string; refusal?: string };

type Output = { type: string; call_id?: string; name?: string; arguments?: string; summary?: { text: string }[]; content?: Content[] };

type Fail = { code?: string; message?: string } | null;

type Usage = { input_tokens?: unknown; input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: unknown } };

type Res = { status?: string; error?: Fail; output?: Output[]; usage?: Usage; incomplete_details?: { reason?: string } };

type Event = { type: string; delta?: string; item?: Output; response?: Res; error?: Fail; code?: string; message?: string; summary_index?: number };

type State = { res: Res | null; error: Fail };

// Ki's tools whose optional arguments stay optional: OpenAI's Responses
// schema makes a tool with no strict strict, every argument required, and a
// model then fills one it would leave out (#207)
const LOOSE = ["zoom", "search_memory", "spawn", "schedule", "view_media", "download"];
const MEDIA_CHUNK = 256 * 1024;

export namespace OpenAI {

  // OpenRouter's Responses API (#229): no speeds, no search; the most it
  // writes is its provider's own; its cache an hour where the model's
  // provider keeps one that long; one session for a conversation and role,
  // which OpenRouter routes to the provider that has its cache, unless that
  // one fails; with Zero Data Retention on, only endpoints that keep nothing
  export async function body(ask: Ask, items: Item[], tools: Tool[], cache: MediaCache) {
    const defs: object[] = tools.map((t) => ({ type: "function", name: t.name, description: t.info, parameters: t.schema, ...(LOOSE.includes(t.name) ? { strict: false } : {}) }));
    const system = { role: "developer", content: [{ type: "input_text", text: OpenAI.system(ask) }] };
    const reasoning = ask.effort === "" && ask.minds !== true ? undefined : { effort: ask.effort === "" ? undefined : ask.effort, summary: ask.minds === true ? "auto" : undefined };
    const sid = OpenAI.session(ask);
    const modalities = ask.vendor === "openrouter-api" ? Pick.modalities(ask, config.OFFER.catalog) : [];
    const state: MediaState = { paths: new Set(), cache };
    const input: unknown[] = [system];
    for (const item of items) {
      input.push(...await OpenAI.input(item, modalities, state));
    }
    return {
      model            : ask.model,
      stream           : true,
      store            : false,
      tools            : defs,
      reasoning,
      session_id       : sid,
      prompt_cache_key : sid,
      cache_control    : { type: "ephemeral", ttl: "1h" },
      provider         : config.ZDR ? { zdr: true } : undefined,
      input,
    };
  }

  export function system(ask: Ask): string {
    return [ask.system, ask.own ?? ""].filter((part) => part !== "").join("\n\n");
  }

  export function session(ask: Ask): string {
    return "ki-" + Bun.hash(JSON.stringify([ask.chat, ask.agent === true, ask.who])).toString(36);
  }

  export async function input(item: Item, modalities: Modality[], state: MediaState): Promise<unknown[]> {
    switch (item.$) {
      case "User": {
        const content: unknown[] = [];
        for (const p of item.parts) {
          content.push({ type: "input_text", text: p.text });
          for (const img of p.imgs ?? []) {
            content.push(OpenAI.image(img));
          }
          for (const m of p.media ?? []) {
            content.push(...await OpenAI.media(m, modalities, state));
          }
        }
        return [{ role: "user", content }];
      }
      case "Turn": {
        return item.out;
      }
      case "Back": {
        const out: unknown[] = [];
        const extra: Array<{ tool: string; parts: unknown[] }> = [];
        for (const b of item.backs) {
          const got: unknown[] = [];
          let dropped = 0;
          for (const m of b.out.media ?? []) {
            const seen = state.paths.has(m.path);
            const parts = await OpenAI.media(m, modalities, state);
            if (parts.length > 0) {
              got.push(...parts);
            } else if (!seen) {
              dropped += 1;
            }
          }
          if (got.length > 0) {
            extra.push({ tool: b.name, parts: got });
          }
          const text = dropped > 0 && got.length === 0 ? b.out.text + "\n" + Prompts.prompt("view-media-omitted", { tool: b.name }) : b.out.text;
          const output = [{ type: "input_text", text }, ...(b.out.imgs ?? []).map(OpenAI.image)];
          out.push({ type: "function_call_output", call_id: b.id, output });
        }
        if (extra.length > 0) {
          const content = extra.flatMap((e) => [{ type: "input_text", text: Prompts.prompt("view-media", { tool: e.tool }) }, ...e.parts]);
          out.push({ role: "user", content });
        }
        return out;
      }
    }
  }

  export async function media(m: Media, modalities: Modality[], state: MediaState): Promise<unknown[]> {
    const spec = media_by_type(m.type);
    const or = spec?.openrouter;
    if (spec === undefined || or === undefined || !modalities.includes(spec.kind)) {
      return [];
    }
    const format = spec.kind === "audio" ? or.format ?? null : null;
    const video = spec.kind === "video" ? or.mime ?? null : null;
    if (state.paths.has(m.path)) {
      return [];
    }
    state.paths.add(m.path);
    let b64: string | null;
    if (state.cache.has(m.path)) {
      b64 = state.cache.get(m.path) ?? null;
    } else {
      b64 = await OpenAI.read_media(m.path);
      state.cache.set(m.path, b64);
    }
    if (b64 === null) {
      return [];
    }
    if (m.kind === "audio" && format !== null) {
      return [{ type: "input_audio", input_audio: { data: b64, format } }];
    }
    if (m.kind === "video" && video !== null) {
      return [{ type: "input_video", video_url: "data:" + video + ";base64," + b64 }];
    }
    return [{ type: "input_file", filename: m.name, file_data: "data:application/pdf;base64," + b64 }];
  }

  export async function read_media(file: string): Promise<string | null> {
    let fh: fsp.FileHandle | null = null;
    try {
      const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
      fh = await fsp.open(file, flags);
      const st = await fh.stat();
      if (!st.isFile() || st.size <= 0) {
        return null;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      const buf = Buffer.allocUnsafe(MEDIA_CHUNK);
      for (;;) {
        const { bytesRead } = await fh.read(buf, 0, buf.length, null);
        if (bytesRead === 0) {
          break;
        }
        total += bytesRead;
        chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      }
      if (total === 0) {
        return null;
      }
      const raw = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
      return raw.toString("base64");
    } catch {
      return null;
    } finally {
      await fh?.close().catch(() => {});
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
    const step: Step = { out, uses, entries: out.flatMap(OpenAI.entries), stop: "done", why: "" };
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
    }
    return [];
  }

  export async function transcribe(audio: Blob): Promise<{ text: string | undefined }> {
    if (!config.KEYS.openrouter) {
      throw new Error("Voice needs an OpenRouter key");
    }
    if (config.VOICE === "") {
      throw new Error("Voice needs a dictation model");
    }
    const raw = (audio.type.split(/[/;]/)[1] ?? "webm").replace(/^x-/, "").toLowerCase();
    const format = raw === "mp4" ? "m4a" : raw === "mpeg" ? "mp3" : raw;
    const data = Buffer.from(await audio.arrayBuffer()).toString("base64");
    const body = {
      model       : config.VOICE,
      input_audio : { data, format },
      ...(config.VOICE_ZDR ? { provider: { zdr: true } } : {}),
    };
    const res = await fetch("https://openrouter.ai/api/v1/audio/transcriptions", {
      method  : "POST",
      headers : { authorization: "Bearer " + config.KEYS.openrouter, "content-type": "application/json", "x-title": "Ki" },
      body    : JSON.stringify(body),
    });
    const out: unknown = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error("Transcription failed: " + text_of(get(get(out, "error"), "message"), "HTTP " + res.status));
    }
    return { text: str(get(out, "text")) };
  }

  export const router: Wire<State, Event> = {
    key     : "openrouter",
    idle    : 1200e3,
    url     : "https://openrouter.ai/api/v1/responses",
    headers : (key) => ({ authorization: "Bearer " + key, "content-type": "application/json", "x-title": "Ki" }),
    body    : OpenAI.body,
    start   : () => ({ res: null, error: null }),
    read    : OpenAI.read,
    begun   : (ev) => ev.type === "response.output_item.added",
    step    : OpenAI.step,
  };

}
