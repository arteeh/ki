import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { is_compactor, type Ask, type Img, type Media } from "./AskAI.ts";
import { Agent, type Emit, type Entry, type Item, type Step, type Tool, type Use, type Wire, type WireTarget } from "./Agent.ts";
import * as config from "./Config.ts";
import { err_redact, err_why, read_bytes } from "./Err.ts";
import { get, str, text_of } from "./Json.ts";
import { is_openrouter_url, Pick, type Modality } from "./Pick.ts";
import * as Prompts from "./Prompts.ts";
import { read_media_file } from "./Media.ts";
import { Speech } from "./Speech.ts";
import { media_resolve, openrouter_media } from "./View.ts";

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
const LOOSE = ["zoom", "search_memory", "agent", "schedule", "view_media", "download"];
const TTS_AUDIO_MAX = 20 * 1024 * 1024;
const TTS_CACHE_MAX = 128 * 1024 * 1024;
const TTS_TMP_TTL   = 5 * 60 * 1000;

const TTS_ERR_MAX   = 16 * 1024;
const O_NOFOLLOW    = fs.constants.O_NOFOLLOW ?? 0;

const TTS_EXT_TYPES: Record<string, string> = {
  mp3  : "audio/mpeg",
  wav  : "audio/wav",
  ogg  : "audio/ogg",
  opus : "audio/opus",
  aac  : "audio/aac",
  flac : "audio/flac",
  webm : "audio/webm",
  m4a  : "audio/mp4",
};

const TTS_TYPE_EXTS: Record<string, string> = Object.fromEntries(
  Object.entries(TTS_EXT_TYPES).map(([ext, type]) => [type, ext]),
);

const TTS_HASH_RE       = /^[0-9a-f]{64}$/;
const TTS_CACHE_FILE_RE = /^[0-9a-f]{64}\.(mp3|wav|ogg|opus|aac|flac|webm|m4a)$/;
const TTS_TMP_FILE_RE   = /^\.ki-tts-[0-9a-f]{16}\.tmp$/;

type TtsOut = { audio: ArrayBuffer; type: string };

const TTS_INFLIGHT = new Map<string, Promise<TtsOut>>();

function ensure_private_dir(dir: string, create: boolean): boolean {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return false;
    }
    if ((st.mode & 0o777) !== 0o700) {
      try { fs.chmodSync(dir, 0o700); } catch {}
    }
    return true;
  } catch {
    if (!create) {
      return false;
    }
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return false;
      }
      try { fs.chmodSync(dir, 0o700); } catch {}
      return true;
    } catch {
      return false;
    }
  }
}

function tts_cache_dir_safe(create: boolean): string | null {
  const root = path.join(config.DIR, "cache");
  if (!ensure_private_dir(root, create)) {
    return null;
  }
  const dir = path.join(root, "tts");
  return ensure_private_dir(dir, create) ? dir : null;
}

function tts_cache_read(hash: string): TtsOut | null {
  if (!TTS_HASH_RE.test(hash)) {
    return null;
  }
  const dir = tts_cache_dir_safe(false);
  if (dir === null) {
    return null;
  }
  for (const [ext, type] of Object.entries(TTS_EXT_TYPES)) {
    const file = path.join(dir, hash + "." + ext);
    let fd = -1;
    try {
      const lst = fs.lstatSync(file);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0 || lst.size > TTS_AUDIO_MAX) {
        continue;
      }
      fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW);
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size <= 0 || st.size > TTS_AUDIO_MAX) {
        continue;
      }
      const buf = fs.readFileSync(fd);
      if (buf.length === 0 || buf.length > TTS_AUDIO_MAX) {
        continue;
      }
      const now = new Date();
      try { fs.futimesSync(fd, now, now); } catch {}
      return { audio: new Uint8Array(buf).buffer, type };
    } catch {
      // Cache miss or unreadable entry
    } finally {
      if (fd !== -1) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }
  return null;
}

function tts_cache_evict(dir: string): void {
  try {
    const dir_st = fs.lstatSync(dir);
    if (dir_st.isSymbolicLink() || !dir_st.isDirectory()) {
      return;
    }
    const now = Date.now();
    const kept: Array<{ file: string; size: number; mtime: number }> = [];
    let total = 0;
    for (const name of fs.readdirSync(dir)) {
      const is_tmp = TTS_TMP_FILE_RE.test(name);
      const is_cache = !is_tmp && TTS_CACHE_FILE_RE.test(name);
      if (!is_tmp && !is_cache) {
        continue;
      }
      const file = path.join(dir, name);
      try {
        const st = fs.lstatSync(file);
        if (st.isSymbolicLink() || !st.isFile()) {
          continue;
        }
        if (is_tmp) {
          if (now - st.mtimeMs > TTS_TMP_TTL) {
            try { fs.unlinkSync(file); } catch {}
          }
          continue;
        }
        total += st.size;
        kept.push({ file, size: st.size, mtime: st.mtimeMs });
      } catch {}
    }
    if (total <= TTS_CACHE_MAX) {
      return;
    }
    kept.sort((a, b) => a.mtime - b.mtime);
    for (const item of kept) {
      if (total <= TTS_CACHE_MAX) break;
      try {
        const st = fs.lstatSync(item.file);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        fs.unlinkSync(item.file);
        total -= item.size;
      } catch {}
    }
  } catch {}
}

function tts_cache_write(hash: string, ext: string, bytes: Uint8Array): void {
  if (!TTS_HASH_RE.test(hash) || !Object.hasOwn(TTS_EXT_TYPES, ext)) {
    return;
  }
  if (bytes.byteLength === 0 || bytes.byteLength > TTS_AUDIO_MAX || bytes.byteLength > TTS_CACHE_MAX) {
    return;
  }
  const dir = tts_cache_dir_safe(true);
  if (dir === null) {
    return;
  }
  const dest = path.join(dir, hash + "." + ext);
  try {
    const existing = fs.lstatSync(dest);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      return;
    }
  } catch {}
  let tmp = "";
  let fd = -1;
  try {
    const rand = crypto.randomBytes(8).toString("hex");
    tmp = path.join(dir, ".ki-tts-" + rand + ".tmp");
    fd = fs.openSync(tmp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | O_NOFOLLOW, 0o600);
    fs.writeFileSync(fd, bytes);
    try { fs.fchmodSync(fd, 0o600); } catch {}
    fs.closeSync(fd);
    fd = -1;
    fs.renameSync(tmp, dest);
    tmp = "";
    tts_cache_evict(dir);
  } catch {
    if (fd !== -1) {
      try { fs.closeSync(fd); } catch {}
    }
    if (tmp !== "") {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }
}

function race_abort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const on_abort = () => {
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", on_abort, { once: true });
    promise.then(
      (val) => { signal.removeEventListener("abort", on_abort); resolve(val); },
      (err: unknown) => { signal.removeEventListener("abort", on_abort); reject(err instanceof Error ? err : new Error(String(err))); },
    );
  });
}

export class SpeechLimitError extends Error {
  readonly max_chars: number;
  constructor(max_chars: number) {
    super("Text exceeds the TTS model limit of " + max_chars + " characters.");
    this.max_chars = max_chars;
  }
}

export namespace OpenAI {

  export async function body(ask: Ask, items: Item[], tools: Tool[], cache: MediaCache) {
    const prov = config.api_provider(ask.provider);
    const openrouter = prov !== undefined && is_openrouter_url(prov.url);
    const defs: object[] = tools.map((t) => ({ type: "function", name: t.name, description: t.info, parameters: t.schema, ...(LOOSE.includes(t.name) ? { strict: false } : {}) }));
    const system = { role: openrouter ? "developer" : "system", content: [{ type: "input_text", text: OpenAI.system(ask) }] };
    const reasoning = ask.effort === "none"
      ? { effort: "none" }
      : ask.effort !== ""
        ? { effort: ask.effort, summary: "auto" }
        : openrouter
          ? { summary: "auto" }
          : undefined;
    const modalities = openrouter ? Pick.modalities(ask, config.OFFER.catalog) : [];
    const state: MediaState = { paths: new Set(), cache };
    const input: unknown[] = [system];
    for (const item of items) {
      input.push(...await OpenAI.input(item, modalities, state));
    }
    if (openrouter) {
      const sid = OpenAI.session(ask);
      return {
        model            : ask.model,
        stream           : true,
        store            : false,
        tools            : defs,
        ...(reasoning === undefined ? {} : { reasoning }),
        session_id       : sid,
        prompt_cache_key : sid,
        cache_control    : { type: "ephemeral", ttl: is_compactor(ask.who) ? "5m" : "1h" },
        ...(prov.zdr !== false ? { provider: { zdr: true } } : {}),
        ...(prov.fast === true ? { service_tier: "priority" } : {}),
        input,
      };
    }
    return {
      model  : ask.model,
      stream : true,
      store  : false,
      tools  : defs,
      ...(reasoning === undefined ? {} : { reasoning }),
      input,
    };
  }

  export function system(ask: Ask): string {
    return [ask.system, ask.own ?? ""].filter((part) => part !== "").join("\n\n");
  }

  export function session(ask: Ask): string {
    return "ki-" + Bun.hash(JSON.stringify([ask.chat, ask.who])).toString(36);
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
    if (m.missing === true) {
      return [];
    }
    const spec = media_resolve(m.type, openrouter_media(modalities).map((s) => s.type));
    const or = spec?.openrouter;
    if (spec === undefined || or === undefined) {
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
      const got = await read_media_file(m);
      b64 = got.ok ? got.data : null;
      state.cache.set(m.path, b64);
    }
    if (b64 === null) {
      return [];
    }
    if (spec.kind === "audio" && format !== null) {
      return [{ type: "input_audio", input_audio: { data: b64, format } }];
    }
    if (spec.kind === "video" && video !== null) {
      return [{ type: "input_video", video_url: "data:" + video + ";base64," + b64 }];
    }
    return [{ type: "input_file", filename: m.name, file_data: "data:application/pdf;base64," + b64 }];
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
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta": {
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
        const summary = (o.summary ?? []).map((s) => s.text).join("\n\n").trim();
        const text = summary !== ""
          ? summary
          : (o.content ?? []).filter((c) => c.type === "reasoning_text").map((c) => c.text ?? "").join("\n\n").trim();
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
    const fail = (message: string, retry: boolean): Error => Object.assign(new Error(message), { retry });
    const prov = config.config_voice_provider();
    if (prov === null) {
      throw fail("STT needs a configured API provider", false);
    }
    if (config.VOICE === "") {
      throw fail("STT needs a model", false);
    }
    const key = config.provider_key(prov.id);
    const openrouter = is_openrouter_url(prov.url);
    const raw = (audio.type.split(/[/;]/)[1] ?? "wav").replace(/^x-/, "").toLowerCase();
    const format = raw === "mp4" ? "m4a" : raw === "mpeg" ? "mp3" : raw === "wave" ? "wav" : raw;
    let res: Response;
    try {
      if (openrouter) {
        if (key === "") {
          throw fail("STT needs an API key for " + prov.name, false);
        }
        const data = Buffer.from(await audio.arrayBuffer()).toString("base64");
        const body = {
          model       : config.VOICE,
          input_audio : { data, format },
          ...(config.VOICE_ZDR ? { provider: { zdr: true } } : {}),
        };
        res = await fetch(prov.url + "/audio/transcriptions", {
          method  : "POST",
          headers : { authorization: "Bearer " + key, "content-type": "application/json", "x-title": "Ki" },
          body    : JSON.stringify(body),
        });
      } else {
        const form = new FormData();
        form.append("file", audio, "audio." + format);
        form.append("model", config.VOICE);
        const headers: Record<string, string> = {};
        if (key !== "") {
          headers.authorization = "Bearer " + key;
        }
        res = await fetch(prov.url + "/audio/transcriptions", {
          method : "POST",
          headers,
          body   : form,
        });
      }
    } catch (err) {
      if (err instanceof Error && "retry" in err) {
        throw err;
      }
      throw fail("Transcription failed: " + err_redact(err_why(err), [key]), true);
    }
    const ct = res.headers.get("content-type") ?? "";
    if (res.ok && ct.startsWith("text/plain")) {
      return { text: (await res.text()).trim() };
    }
    const out: unknown = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = err_redact(text_of(get(get(out, "error"), "message"), "HTTP " + res.status), [key]);
      throw fail("Transcription failed: " + msg, res.status >= 500 || res.status === 429);
    }
    return { text: str(get(out, "text")) };
  }

  export async function speak(raw_text: string, signal?: AbortSignal, voice_override?: string): Promise<TtsOut | null> {
    const cleaned = Speech.clean(raw_text);
    if (cleaned === "") {
      return null;
    }
    const prov = config.config_tts_provider();
    if (prov === null) {
      throw new Error("TTS needs a configured API provider");
    }
    if (config.TTS === "") {
      throw new Error("TTS needs a model");
    }
    const openrouter = is_openrouter_url(prov.url);
    const key = config.provider_key(prov.id);
    if (openrouter && key === "") {
      throw new Error("TTS needs an API key for " + prov.name);
    }
    const format = config.tts_format(prov, config.TTS);
    const max_chars = config.tts_max_chars(prov, config.TTS);
    if (cleaned.length > max_chars) {
      throw new SpeechLimitError(max_chars);
    }
    const voice = (voice_override !== undefined && voice_override.trim() !== "" ? voice_override : config.TTS_VOICE).trim();
    const zdr = openrouter && config.TTS_ZDR;
    const hash = crypto.createHash("sha256")
      .update(JSON.stringify([prov.url, config.TTS, voice, format, zdr ? 1 : 0, cleaned]))
      .digest("hex");

    const cached = tts_cache_read(hash);
    if (cached !== null) {
      return cached;
    }

    let job = TTS_INFLIGHT.get(hash);
    if (job === undefined) {
      const body = {
        model           : config.TTS,
        input           : cleaned,
        ...(voice === "" ? {} : { voice }),
        response_format : format,
        ...(zdr ? { provider: { zdr: true } } : {}),
      };
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (key !== "") {
        headers.authorization = "Bearer " + key;
      }
      if (openrouter) {
        headers["x-title"] = "Ki";
      }
      job = (async (): Promise<TtsOut> => {
        let res: Response;
        try {
          res = await fetch(prov.url + "/audio/speech", {
            method : "POST",
            headers,
            body   : JSON.stringify(body),
            signal : AbortSignal.timeout(45e3),
          });
        } catch (err) {
          throw new Error("TTS failed: " + err_redact(err_why(err), [key]), { cause: err });
        }
        if (!res.ok) {
          const err_bytes = await read_bytes(res.body, res.headers.get("content-length"), TTS_ERR_MAX).catch(() => null);
          const raw = err_bytes === null ? "" : new TextDecoder().decode(err_bytes);
          let msg = "HTTP " + res.status;
          try {
            const parsed: unknown = JSON.parse(raw);
            msg = text_of(get(get(parsed, "error"), "message"), msg);
          } catch {
            if (raw.trim() !== "") msg = raw.trim().slice(0, 200);
          }
          throw new Error("TTS failed: " + err_redact(msg, [key]));
        }
        const ct = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
        if (!ct.startsWith("audio/") && ct !== "application/octet-stream") {
          await res.body?.cancel().catch(() => {});
          throw new Error("TTS failed: unexpected content-type " + (ct || "(none)"));
        }
        const bytes = await read_bytes(res.body, res.headers.get("content-length"), TTS_AUDIO_MAX);
        if (bytes === null) {
          throw new Error("TTS audio exceeded maximum size.");
        }
        const copy = new Uint8Array(bytes);
        let type: string;
        let cache_ext: string | null = null;
        if (ct === "application/octet-stream") {
          if (Object.hasOwn(TTS_EXT_TYPES, format)) {
            cache_ext = format;
            type = TTS_EXT_TYPES[format];
          } else {
            type = ct;
          }
        } else {
          type = ct;
          cache_ext = Object.hasOwn(TTS_TYPE_EXTS, ct) ? TTS_TYPE_EXTS[ct] : null;
        }
        if (cache_ext !== null) {
          tts_cache_write(hash, cache_ext, copy);
        }
        return { audio: copy.buffer, type };
      })();
      const cleanup = () => {
        if (TTS_INFLIGHT.get(hash) === job) {
          TTS_INFLIGHT.delete(hash);
        }
      };
      TTS_INFLIGHT.set(hash, job);
      job.then(cleanup, cleanup);
    }

    return await race_abort(job, signal);
  }

  export function resolve_wire(ask: Ask): WireTarget {
    const prov = config.api_provider(ask.provider);
    if (prov === undefined) {
      throw new Error("Provider " + ask.provider + " is not configured");
    }
    const openrouter = is_openrouter_url(prov.url);
    const key = config.provider_key(prov.id);
    if (openrouter && key === "") {
      throw new Error("No API key set for " + prov.name);
    }
    return { url: prov.url + "/responses", key, openrouter };
  }

  export const router: Wire<State, Event> = {
    idle    : 1200e3,
    resolve : OpenAI.resolve_wire,
    headers : (key, _ask, openrouter) => ({
      "content-type": "application/json",
      ...(key === "" ? {} : { authorization: "Bearer " + key }),
      ...(openrouter ? { "x-title": "Ki" } : {}),
    }),
    body    : OpenAI.body,
    start   : () => ({ res: null, error: null }),
    read    : OpenAI.read,
    begun   : (ev) => ev.type === "response.output_item.added",
    step    : OpenAI.step,
  };

}
