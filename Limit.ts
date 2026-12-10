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
export const AGY_ITEM_MAX = 20 * MB;

// Verified first-party Messages API limits for claude-sub:
// https://platform.claude.com/docs/en/build-with-claude/vision
// https://platform.claude.com/docs/en/api/overview#request-size-limits
export const CLAUDE_MEDIA = { images_200k: 100, images: 600, image_b64: 10 * MB, request: 128 * MB, side: 8000, side_many: 3000, many: 20 };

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

  export function media_max_bytes(vendor: string): number | null {
    return vendor === "google-sub" ? AGY_ITEM_MAX : null;
  }

  export function media_note(vendor: string): string {
    if (vendor === "google-sub") {
      return " google-sub limit: up to " + (AGY_ITEM_MAX / MB) + " MB per media item.";
    }
    if (vendor !== "claude-sub") {
      return "";
    }
    const c = CLAUDE_MEDIA;
    return " claude-sub limits: up to " + (c.image_b64 / MB) + " MB/image (base64), " + c.side + "x" + c.side + " px (" + c.side_many + "x" + c.side_many + " px with >" + c.many + " images), " + c.images_200k + " images on 200K-context models (" + c.images + " on larger context), " + (c.request / MB) + " MB/request.";
  }

  export function claude_max_images(input_tokens: number): number {
    return input_tokens <= 200_000 ? CLAUDE_MEDIA.images_200k : CLAUDE_MEDIA.images;
  }

  export async function fit_claude_image(img: Img, max_side: number): Promise<Img> {
    const buf = Buffer.from(img.data, "base64");
    const size = await new Bun.Image(buf).metadata().catch(() => null);
    if (size === null || (size.width <= max_side && size.height <= max_side && img.data.length <= CLAUDE_MEDIA.image_b64)) {
      return img;
    }
    const k = Math.min(1, max_side / Math.max(size.width, size.height));
    let w = Math.max(1, Math.round(size.width * k));
    let h = Math.max(1, Math.round(size.height * k));
    const encode = async (rw: number, rh: number, fmt: "png" | "jpeg" | "webp", q = 85): Promise<Img | null> => {
      const im = new Bun.Image(buf).resize(rw, rh);
      const out = await (fmt === "png" ? im.png() : fmt === "webp" ? im.webp({ quality: q }) : im.jpeg({ quality: q })).bytes().catch(() => null);
      return out === null ? null : { type: "image/" + fmt, data: Buffer.from(out).toString("base64") };
    };
    const orig = img.type === "image/jpeg" ? "jpeg" : img.type === "image/webp" ? "webp" : "png";
    const first = await encode(w, h, orig, 85);
    if (first !== null && first.data.length <= CLAUDE_MEDIA.image_b64) {
      return first;
    }
    for (let step = 0; step < 12; step++) {
      for (const q of step === 0 ? [85, 75, 60] : [75, 60]) {
        if (step === 0 && orig === "jpeg" && q === 85) {
          continue;
        }
        const out = await encode(w, h, "jpeg", q);
        if (out !== null && out.data.length <= CLAUDE_MEDIA.image_b64) {
          return out;
        }
      }
      if (Math.max(w, h) <= 64) {
        break;
      }
      w = Math.max(1, Math.round(w * 0.75));
      h = Math.max(1, Math.round(h * 0.75));
    }
    return img;
  }

  export async function claude_image_ok(img: Img, max_side: number): Promise<boolean> {
    if (img.data.length > CLAUDE_MEDIA.image_b64) {
      return false;
    }
    const size = await new Bun.Image(Buffer.from(img.data, "base64")).metadata().catch(() => null);
    return size !== null && size.width <= max_side && size.height <= max_side;
  }

  export async function fit_claude_images(imgs: Img[], prior = 0): Promise<Img[]> {
    const total = prior + imgs.length;
    const max_side = total > CLAUDE_MEDIA.many ? CLAUDE_MEDIA.side_many : CLAUDE_MEDIA.side;
    return Promise.all(imgs.map((img) => Limit.fit_claude_image(img, max_side)));
  }

  export async function fit_claude_parts<T extends { text: string; imgs?: Img[]; past?: boolean }>(input_tokens: number, parts: T[], text_bytes: number): Promise<T[] | string> {
    const max_imgs = Limit.claude_max_images(input_tokens);
    const cur_imgs = parts.reduce((n, p) => n + (p.past === true ? 0 : p.imgs?.length ?? 0), 0);
    if (cur_imgs > max_imgs) {
      return (await Limit.check_media("claude-sub", input_tokens, parts.flatMap((p) => (p.past === true ? [] : p.imgs ?? [])), text_bytes)) ?? "";
    }
    const total_raw = parts.reduce((n, p) => n + (p.imgs?.length ?? 0), 0);
    let drop = Math.max(0, total_raw - max_imgs);
    const trimmed: T[] = parts.map((part) => {
      const imgs = part.imgs;
      if (drop <= 0 || part.past !== true || imgs === undefined || imgs.length === 0) {
        return part;
      }
      if (drop >= imgs.length) {
        drop -= imgs.length;
        return { ...part, imgs: [] };
      }
      const kept = imgs.slice(drop);
      drop = 0;
      return { ...part, imgs: kept };
    });
    const total_imgs = trimmed.reduce((n, p) => n + (p.imgs?.length ?? 0), 0);
    const max_side = total_imgs > CLAUDE_MEDIA.many ? CLAUDE_MEDIA.side_many : CLAUDE_MEDIA.side;
    const out: T[] = [];
    for (const part of trimmed) {
      const imgs = part.imgs;
      if (imgs === undefined || imgs.length === 0) {
        out.push(part);
        continue;
      }
      const fitted = await Promise.all(imgs.map((img) => Limit.fit_claude_image(img, max_side)));
      if (part.past !== true) {
        out.push({ ...part, imgs: fitted });
        continue;
      }
      const kept: Img[] = [];
      for (const img of fitted) {
        if (await Limit.claude_image_ok(img, max_side)) {
          kept.push(img);
        }
      }
      out.push({ ...part, imgs: kept });
    }
    let bytes = text_bytes + out.reduce((n, p) => n + (p.imgs ?? []).reduce((s, img) => s + img.data.length, 0), 0);
    for (let k = 0; k < out.length && bytes > CLAUDE_MEDIA.request; k++) {
      const part = out[k];
      const imgs = part.imgs;
      if (part.past !== true || imgs === undefined || imgs.length === 0) {
        continue;
      }
      let cut = 0;
      while (cut < imgs.length && bytes > CLAUDE_MEDIA.request) {
        bytes -= imgs[cut].data.length;
        cut += 1;
      }
      out[k] = { ...part, imgs: imgs.slice(cut) };
    }
    const bad = await Limit.check_media("claude-sub", input_tokens, out.flatMap((p) => p.imgs ?? []), text_bytes);
    return bad ?? out;
  }

  export async function check_media(vendor: string, input_tokens: number, imgs: Img[], text_bytes: number, prior_imgs = 0): Promise<string | null> {
    if (vendor !== "claude-sub") {
      return null;
    }
    const c = CLAUDE_MEDIA;
    const max_imgs = Limit.claude_max_images(input_tokens);
    const total_imgs = prior_imgs + imgs.length;
    if (total_imgs > max_imgs) {
      return "claude-sub allows at most " + max_imgs + " images per request" + (input_tokens <= 200_000 ? " on 200K-context models" : "") + " (got " + total_imgs + ").";
    }
    const max_side = total_imgs > c.many ? c.side_many : c.side;
    let total = text_bytes;
    for (const img of imgs) {
      if (img.data.length > c.image_b64) {
        return "claude-sub allows at most " + (c.image_b64 / MB) + " MB per base64 image (got " + (img.data.length / MB).toFixed(1) + " MB).";
      }
      total += img.data.length;
      const size = await new Bun.Image(Buffer.from(img.data, "base64")).metadata().catch(() => null);
      if (size !== null && (size.width > max_side || size.height > max_side)) {
        return "claude-sub allows at most " + max_side + "x" + max_side + " px per image" + (total_imgs > c.many ? " when a request has more than " + c.many + " images" : "") + " (got " + size.width + "x" + size.height + ").";
      }
    }
    if (total > c.request) {
      return "claude-sub allows at most " + (c.request / MB) + " MB per request (got " + (total / MB).toFixed(1) + " MB).";
    }
    return null;
  }

  export function check_tool_images(vendor: string, input_tokens: number, imgs: Img[], prior_imgs = 0, prior_bytes = 0): Promise<string | null> {
    return Limit.check_media(vendor, input_tokens, imgs, prior_bytes, prior_imgs);
  }

}
