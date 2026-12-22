import { get, list, str } from "./Json.ts";
import { Pick, type Listed, type Modality, type Stt } from "./Pick.ts";

const WAIT       = 20e3;
const ROUTER     = "https://openrouter.ai/api/v1";
const MODALITIES: readonly Modality[] = ["audio", "video", "file"];

type OpenRouterLists = { router: Listed[]; stt: Stt[] };

let IN_FLIGHT: Promise<OpenRouterLists> | null = null;

async function json(url: string): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(WAIT) });
  if (!res.ok) {
    throw new Error("HTTP " + res.status);
  }
  return res.json();
}

// OpenRouter's public lists: chat models that take tools (no :free or :batch
// variants) and Speech-to-Text models, each tagged with ZDR support
async function fetch_openrouter(): Promise<OpenRouterLists> {
  const [models, zdr, audio] = await Promise.all([
    json(ROUTER + "/models?sort=top-weekly"),
    json(ROUTER + "/endpoints/zdr"),
    json(ROUTER + "/audio/transcriptions/models"),
  ]);
  const array_data = (raw: unknown, name: string, non_empty: boolean): unknown[] => {
    const data = get(raw, "data");
    if (!Array.isArray(data)) {
      throw new Error("OpenRouter " + name + " response missing data array");
    }
    if (non_empty && data.length === 0) {
      throw new Error("OpenRouter " + name + " response returned an empty list");
    }
    return data;
  };
  const zdr_data = array_data(zdr, "ZDR", true);
  const models_data = array_data(models, "models", true);
  const audio_data = array_data(audio, "audio", false);
  const kept = new Set(zdr_data.map((e) => str(get(e, "model_id")) ?? ""));
  const router = models_data.flatMap((m): Listed[] => {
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
  const stt = audio_data.flatMap((m): Stt[] => {
    const id = str(get(m, "id")) ?? "";
    return id === "" ? [] : [{ id, zdr: kept.has(id) }];
  });
  return { router, stt };
}

export namespace Catalog {

  // fetch fresh OpenRouter chat + STT lists, coalescing concurrent requests
  export function openrouter(): Promise<OpenRouterLists> {
    if (IN_FLIGHT === null) {
      IN_FLIGHT = fetch_openrouter().finally(() => (IN_FLIGHT = null));
    }
    return IN_FLIGHT;
  }

}
