import { err_redact, err_why } from "./Err.ts";
import { get, list, str } from "./Json.ts";
import { API_DEFAULT, is_openrouter_url, normalize_provider_url, Pick, type Listed, type Modality, type Stt, type TtsModel } from "./Pick.ts";

const WAIT_OR  = 20e3;
const WAIT_API = 8e3;
const MODALITIES: readonly Modality[] = ["audio", "video", "file"];

type ProviderCatalog = { models: Listed[]; stt?: Stt[]; tts?: TtsModel[]; openrouter: boolean };
type TestResult = { ok: true; count: number; models: string[]; openrouter: boolean } | { ok: false; error: string };

const IN_FLIGHT = new Map<string, Promise<ProviderCatalog>>();

async function fetch_json(url: string, key: string, wait: number): Promise<unknown> {
  const headers: Record<string, string> = {};
  if (key !== "") {
    headers.authorization = "Bearer " + key;
  }
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(wait) });
  if (!res.ok) {
    throw new Error("HTTP " + res.status);
  }
  return res.json();
}

function array_data(raw: unknown, name: string, non_empty: boolean): unknown[] {
  const data = Array.isArray(raw) ? raw : get(raw, "data");
  if (!Array.isArray(data)) {
    throw new Error(name + " response missing data array");
  }
  if (non_empty && data.length === 0) {
    throw new Error(name + " response returned an empty list");
  }
  return data;
}

function str_list(x: unknown): string[] {
  if (Array.isArray(x)) {
    return x.flatMap((v) => (typeof v === "string" && v.trim() !== "" ? [v.trim()] : typeof get(v, "id") === "string" ? [String(get(v, "id")).trim()] : []));
  }
  if (typeof x !== "object" || x === null) {
    return [];
  }
  const inner = get(x, "enum") ?? get(x, "values") ?? get(x, "options");
  return inner === undefined ? [] : str_list(inner);
}

function voice_enum(v: unknown): string[] {
  return str(get(v, "type")) === "unknown" ? [] : str_list(v);
}

function parse_tts(raw: unknown, kept: Set<string>): TtsModel[] {
  const data = Array.isArray(raw) ? raw : get(raw, "data");
  if (!Array.isArray(data)) {
    return [];
  }
  return data.flatMap((m): TtsModel[] => {
    const id = str(get(m, "id")) ?? "";
    if (id === "") {
      return [];
    }
    const eps = list(get(m, "endpoints"));
    const out_mods = [...list(get(m, "output_modalities")), ...eps.flatMap((ep) => list(get(ep, "output_modalities")))];
    const in_mods = [...list(get(m, "input_modalities")), ...eps.flatMap((ep) => list(get(ep, "input_modalities")))];
    const voices = [...new Set([
      ...out_mods.flatMap((om) => voice_enum(get(get(om, "supported_parameters"), "voice"))),
      ...voice_enum(get(m, "voice")),
      ...str_list(get(m, "voices")),
      ...eps.flatMap((ep) => [...voice_enum(get(ep, "voice")), ...str_list(get(ep, "voices")), ...str_list(get(ep, "supported_voices"))]),
    ])];
    const raw_fmt = [
      ...out_mods.flatMap((om) => str_list(get(get(om, "supported_parameters"), "response_format"))),
      ...str_list(get(m, "response_format")),
      ...str_list(get(m, "supported_formats")),
      ...str_list(get(m, "output_formats")),
      ...eps.flatMap((ep) => [...str_list(get(ep, "response_format")), ...str_list(get(ep, "supported_formats"))]),
    ].map((f) => f.toLowerCase());
    const formats = [...new Set(raw_fmt)];
    const limits = [
      pos_int(get(m, "max_characters")),
      pos_int(get(m, "max_input_length")),
      ...in_mods.map((im) => pos_int(get(im, "max_characters"))),
      ...eps.map((ep) => pos_int(get(ep, "max_characters"))),
    ].filter((n) => n > 0);
    const max_chars = limits.length > 0 ? Math.min(...limits) : 4000;
    const ep_zdr = eps.some((ep) => (str(get(ep, "provider_slug")) ?? "").toLowerCase().split("/").includes("zdr"));
    return [{ id, zdr: kept.has(id) || ep_zdr, voices, formats, max_chars }];
  });
}

async function fetch_openrouter(base: string, key: string): Promise<ProviderCatalog> {
  const [models, zdr, audio, speech] = await Promise.all([
    fetch_json(base + "/models?sort=top-weekly", key, WAIT_OR),
    fetch_json(base + "/endpoints/zdr", key, WAIT_OR),
    fetch_json(base + "/audio/transcriptions/models", key, WAIT_OR),
    fetch_json(base + "/audio/speech/models", key, WAIT_OR).catch(() => ({ data: [] })),
  ]);
  const zdr_data = array_data(zdr, "OpenRouter ZDR", true);
  const models_data = array_data(models, "OpenRouter models", true);
  const audio_data = array_data(audio, "OpenRouter audio", false);
  const kept = new Set(zdr_data.map((e) => str(get(e, "model_id")) ?? ""));
  const router = models_data.flatMap((m): Listed[] => {
    const id = str(get(m, "id")) ?? "";
    if (id === "" || /:(free|batch)$/.test(id) || !list(get(m, "supported_parameters")).includes("tools")) {
      return [];
    }
    const efforts = Pick.levels(list(get(get(m, "reasoning"), "supported_efforts")).map((e) => Pick.normalize_effort(String(e))));
    const raw_def = str(get(get(m, "reasoning"), "default_effort"));
    const def = raw_def === undefined ? undefined : Pick.normalize_effort(raw_def);
    const effort = efforts.length === 0 ? "" : def !== undefined && efforts.includes(def) ? def : efforts[Math.floor(efforts.length / 2)];
    const raw = list(get(get(m, "architecture"), "input_modalities")).map(String);
    const modalities = MODALITIES.filter((k) => raw.includes(k));
    return [{ label: id, id, efforts, effort, input: Number(get(m, "context_length")) || 0, zdr: kept.has(id), ...(modalities.length > 0 ? { modalities } : {}) }];
  });
  const stt = audio_data.flatMap((m): Stt[] => {
    const id = str(get(m, "id")) ?? "";
    return id === "" ? [] : [{ id, zdr: kept.has(id) }];
  });
  const tts = parse_tts(speech, kept);
  return { models: router, stt, tts, openrouter: true };
}

function pos_int(x: unknown): number {
  const n = Number(x);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

async function fetch_generic(base: string, key: string): Promise<ProviderCatalog> {
  const raw = await fetch_json(base + "/models", key, WAIT_API);
  const rows = array_data(raw, "Models", false);
  const seen = new Set<string>();
  const models: Listed[] = [];
  for (const m of rows) {
    const id = (str(get(m, "id")) ?? "").trim();
    if (id === "" || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const input = pos_int(get(m, "loaded_context_length")) || pos_int(get(m, "context_length")) || pos_int(get(m, "max_context_length")) || API_DEFAULT.input;
    models.push({ label: id, id, efforts: API_DEFAULT.efforts, effort: API_DEFAULT.effort, input });
  }
  return { models, openrouter: false };
}

export namespace Catalog {

  export function provider(raw_url: string, key = ""): Promise<ProviderCatalog> {
    const url = normalize_provider_url(raw_url) ?? raw_url.replace(/\/+$/, "");
    const flight_key = url + "\0" + (key === "" ? "" : String(Bun.hash(key)));
    const existing = IN_FLIGHT.get(flight_key);
    if (existing !== undefined) {
      return existing;
    }
    const run = (is_openrouter_url(url) ? fetch_openrouter(url, key) : fetch_generic(url, key))
      .catch((err: unknown) => {
        throw new Error(err_redact(err_why(err), [key]));
      })
      .finally(() => {
        IN_FLIGHT.delete(flight_key);
      });
    IN_FLIGHT.set(flight_key, run);
    return run;
  }

  export async function test(raw_url: string, key = ""): Promise<TestResult> {
    const url = normalize_provider_url(raw_url);
    if (url === null) {
      return { ok: false, error: "Enter a valid http:// or https:// URL." };
    }
    const openrouter = is_openrouter_url(url);
    try {
      const raw = await fetch_json(url + "/models", key, WAIT_API);
      const rows = array_data(raw, "Models", false);
      const seen = new Set<string>();
      const models: string[] = [];
      for (const m of rows) {
        const id = (str(get(m, "id")) ?? "").trim();
        if (id !== "" && !seen.has(id)) {
          seen.add(id);
          models.push(id);
        }
      }
      return { ok: true, count: models.length, models, openrouter };
    } catch (err) {
      const why = err_redact(err_why(err), [key]);
      if (why === "HTTP 401") {
        return { ok: false, error: "Unauthorized (HTTP 401): check the API key." };
      }
      if (why === "HTTP 403") {
        return { ok: false, error: "Forbidden (HTTP 403): check the API key." };
      }
      return { ok: false, error: "Could not reach provider (" + why + ")." };
    }
  }

}
