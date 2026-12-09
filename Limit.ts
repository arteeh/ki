import { AGAIN, type Ask, type Event, type Img, type Vendor } from "./AskAI.ts";
import { TRIES } from "./Agent.ts";
import { Machine } from "./Machine.ts";
import { limit_note } from "./View.ts";

export type Limit = {
  ask    : Ask;
  on     : (ev: Event) => void;
  signal : AbortSignal;
  n      : number;
  poke   : () => void;
};

export type Off = { why: string; say: string; until?: number; limits: number };

const LONG  = 60e3;
export const LIMIT = 1800e3;

// the most of a limit's reason a note shows
const REASON = 200;

const STAGGER      = 60e3;
const STAGGER_LOOK = 1e3;

const MB = 1024 * 1024;

// Documented per-vendor media/request limits:
// - claude-sub: first-party Messages API
//   https://platform.claude.com/docs/en/build-with-claude/vision
//   https://platform.claude.com/docs/en/api/overview#request-size-limits
//   100 images on <=200K-context models, 600 on larger context; 10 MB per
//   base64 image; 8000x8000 px (3000x3000 px with >20 images); 128 MB request.
// - openai-sub: OpenAI API figures (Codex app-server may enforce tighter
//   limits; its own errors pass through)
//   https://developers.openai.com/api/docs/guides/images-vision
//   https://developers.openai.com/api/docs/guides/pdf-files
//   1500 images, 20 MB per image, 512 MB total payload.
// - google-sub: Gemini API image limits do not apply to agy ACP (#261, #264);
//   no published image ceiling (10240-byte inline MCP threshold is an offload
//   boundary, not a model max).
// - openrouter-api: provider/model dependent; no verified universal ceiling
//   (https://openrouter.ai/docs/guides/overview/multimodal/images).
const CLAUDE_MEDIA = { images_200k: 100, images: 600, image_b64: 10 * MB, request: 128 * MB, side: 8000, side_many: 3000, many: 20 };
const OPENAI_MEDIA = { images: 1500, image_raw: 20 * MB, request: 512 * MB };

let ANSWERING: () => { queued: boolean; busy: boolean } = () => ({ queued: false, busy: false });

export namespace Limit {

  export function make(ask: Ask, on: (ev: Event) => void, signal: AbortSignal): Limit {
    return { ask, on, signal, n: ask.limits ?? 0, poke: () => {} };
  }

  export async function hit(l: Limit, told: number | null, acted: boolean, why: string, usage = false): Promise<Off | null> {
    const { ms, known } = Limit.wait_for(told, l.n, l.ask.patient ? AGAIN : LIMIT);
    if ((usage && (l.ask.fallback === true || (l.ask.fresh === true && !acted))) || Limit.ends(l.ask, acted, ms)) {
      return Limit.off(why, told, l.ask, l.n);
    }
    await Limit.park(l, ms, known, Limit.reason(why), usage && l.ask.agent === true);
    return null;
  }

  export function wait_for(told: number | null, n: number, pace: number, now = Date.now()): { ms: number; known: boolean } {
    const back = Math.min(2 ** n * 1e3, pace);
    const left = told === null ? 0 : told - now;
    const ms = Math.min(2 ** 31 - 1, left <= 0 ? back : n < TRIES ? left : Math.max(left, back));
    return { ms, known: left > 0 && ms === left };
  }

  export function ends(ask: { fallback?: boolean; repick?: unknown; no_wait?: boolean; fresh?: boolean }, acted: boolean, ms: number): boolean {
    return ms >= LONG && (ask.no_wait === true || ask.fallback === true || ((ask.repick !== undefined || ask.fresh === true) && !acted));
  }

  // the reason a limit came with, for its note (#201): one line, no HTTP
  // status; none for Ki's own word for it
  export function reason(why: string | undefined): string | undefined {
    const text = (why ?? "").replace(/^HTTP \d+: /, "").replace(/\s+/g, " ").trim();
    return text === "" || text === "usage limit" ? undefined : text.length > REASON ? text.slice(0, REASON) + "…" : text;
  }

  export function answering(turn: () => { queued: boolean; busy: boolean }): void {
    ANSWERING = turn;
  }

  export function off(why: string, until: number | null, ask: { vendor: Vendor }, n: number): Off {
    const say = limit_note({ vendor: ask.vendor, until, why: Limit.reason(why) }, "resets");
    return { why, say, until: until ?? undefined, limits: n };
  }

  export async function park(l: Limit, ms: number, known: boolean, why: string | undefined, report = false): Promise<void> {
    const wake = new AbortController();
    l.poke = () => wake.abort();
    const parked = report || ms >= LONG;
    const vendor = l.ask.vendor;
    if (parked) {
      l.on({ $: "Limit", limit: { until: Date.now() + ms, known, vendor, why } });
    }
    if (!parked) {
      Limit.busy(l.on, ms);
    }
    const until = AbortSignal.any([l.signal, wake.signal]);
    try {
      await Machine.nap(ms, until);
      if (parked && l.ask.agent === true && !until.aborted && ANSWERING().queued) {
        await Limit.let_lead_answer_first(l, until);
      }
    } finally {
      l.poke = () => {};
      if (parked) {
        l.on({ $: "Limit", limit: null });
      }
    }
  }

  export function busy(on: (ev: Event) => void, ms: number): void {
    on({ $: "Entry", kind: "mind", text: "The AI service is busy: asking again in " + Math.ceil(ms / 1e3) + " s." });
  }

  export async function let_lead_answer_first(l: Limit, until: AbortSignal): Promise<void> {
    const end = Date.now() + STAGGER;
    const answering = () => ANSWERING().queued || ANSWERING().busy;
    l.on({ $: "Limit", limit: { until: end, known: false, vendor: l.ask.vendor } });
    while (!until.aborted && answering() && Date.now() < end) {
      await Machine.nap(STAGGER_LOOK, until);
    }
  }

  export function media_note(vendor: string): string {
    if (vendor === "claude-sub") {
      return " claude-sub limits: up to 10 MB/image (base64), 8000x8000 px (3000x3000 px with >20 images), 100 images on 200K-context models (600 on larger context), 128 MB/request.";
    }
    if (vendor === "openai-sub") {
      return " openai-sub API limits: up to 20 MB/image, 1500 images and 512 MB/request.";
    }
    return "";
  }

  export async function check_media(vendor: string, input_tokens: number, imgs: Img[], text_bytes: number): Promise<string | null> {
    if (vendor === "claude-sub") {
      const max_imgs = input_tokens <= 200_000 ? CLAUDE_MEDIA.images_200k : CLAUDE_MEDIA.images;
      if (imgs.length > max_imgs) {
        return "claude-sub allows at most " + max_imgs + " images per request" + (input_tokens <= 200_000 ? " on 200K-context models" : "") + " (got " + imgs.length + ").";
      }
      const max_side = imgs.length > CLAUDE_MEDIA.many ? CLAUDE_MEDIA.side_many : CLAUDE_MEDIA.side;
      let total = text_bytes;
      for (const img of imgs) {
        if (img.data.length > CLAUDE_MEDIA.image_b64) {
          return "claude-sub allows at most 10 MB per base64 image (got " + (img.data.length / MB).toFixed(1) + " MB).";
        }
        total += img.data.length;
        const size = await new Bun.Image(Buffer.from(img.data, "base64")).metadata().catch(() => null);
        if (size !== null && (size.width > max_side || size.height > max_side)) {
          return "claude-sub allows at most " + max_side + "x" + max_side + " px per image" + (imgs.length > CLAUDE_MEDIA.many ? " when a request has more than 20 images" : "") + " (got " + size.width + "x" + size.height + ").";
        }
      }
      if (total > CLAUDE_MEDIA.request) {
        return "claude-sub allows at most 128 MB per request (got " + (total / MB).toFixed(1) + " MB).";
      }
      return null;
    }
    if (vendor === "openai-sub") {
      if (imgs.length > OPENAI_MEDIA.images) {
        return "openai-sub allows at most " + OPENAI_MEDIA.images + " images per request (got " + imgs.length + ").";
      }
      let total = text_bytes;
      for (const img of imgs) {
        const raw = Math.floor(img.data.length * 3 / 4);
        if (raw > OPENAI_MEDIA.image_raw) {
          return "openai-sub allows at most 20 MB per image (got " + (raw / MB).toFixed(1) + " MB).";
        }
        total += img.data.length;
      }
      if (total > OPENAI_MEDIA.request) {
        return "openai-sub allows at most 512 MB per request (got " + (total / MB).toFixed(1) + " MB).";
      }
      return null;
    }
    return null;
  }

  export function check_tool_images(vendor: string, imgs: Img[]): Promise<string | null> {
    return Limit.check_media(vendor, Infinity, imgs, 0);
  }

}
