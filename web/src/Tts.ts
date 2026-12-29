// Browser TTS playback engine: on-demand single-reply chunked pipelining,
// Play / Pause / Resume / Restart, loading states, browser playbackRate,
// tts_key-scoped chunk + reply caches, and mobile unlock.

import { Speech } from "../../Speech.ts";

const CACHE_MAX       = 20;
const CHUNK_CACHE_MAX = 64;
const CACHE_MAX_BYTES = 24 * 1024 * 1024;
const FIRST_MAX       = 260;
const CHUNK_MAX       = 650;

// 48-byte silent mono 44.1 kHz 16-bit PCM WAV for synchronous mobile audio unlock
const SILENT_WAV = "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

type PlayState = "idle" | "loading" | "playing" | "paused";

type Slot = {
  text    : string;
  weight  : number;
  blob    : Blob | null;
  pending : Promise<Blob | null> | null;
  done    : boolean;
};

type Session = {
  agent          : string;
  tts_key        : string;
  msg_id         : number;
  cache_key      : string | null;
  epoch          : number;
  gen            : number;
  play_token     : number;
  slots          : Slot[];
  at             : number;
  state          : "loading" | "playing" | "paused";
  loading        : boolean;
  started        : boolean;
  abort          : AbortController;
  playing        : boolean;
  url            : string | null;
  raf            : number;
  el             : HTMLElement | null;
  wake_wait      : (() => void) | null;
  resume_wait    : (() => void) | null;
  interrupt_play : (() => void) | null;
  on_change      : () => void;
  on_error       : (msg: string) => void;
};

type CacheEntry = { blobs: Blob[]; bytes: number };

const CACHE = new Map<string, CacheEntry>();
let CACHE_BYTES = 0;

const CHUNK_CACHE = new Map<string, Blob>();
let CHUNK_CACHE_BYTES = 0;
let CACHE_EPOCH = 0;

let ACTIVE: Session | null = null;
let AUDIO: HTMLAudioElement | null = null;
let UNLOCKED = false;
let PLAY_RATE = 1;

function clamp_rate(rate: number): number {
  if (!Number.isFinite(rate)) {
    return 1;
  }
  return Math.min(2, Math.max(0.5, rate));
}

function apply_rate(el: HTMLAudioElement, rate: number): void {
  const r = clamp_rate(rate);
  const media = el as HTMLAudioElement & { preservesPitch?: boolean; webkitPreservesPitch?: boolean };
  if ("preservesPitch" in media) {
    media.preservesPitch = true;
  }
  if ("webkitPreservesPitch" in media) {
    media.webkitPreservesPitch = true;
  }
  el.defaultPlaybackRate = r;
  el.playbackRate = r;
}

export function tts_set_rate(rate: number): void {
  PLAY_RATE = clamp_rate(rate);
  if (AUDIO !== null) {
    apply_rate(AUDIO, PLAY_RATE);
  }
}

function audio_el(): HTMLAudioElement {
  if (AUDIO === null) {
    AUDIO = document.createElement("audio");
    AUDIO.preload = "auto";
    apply_rate(AUDIO, PLAY_RATE);
  }
  return AUDIO;
}

function tts_unlock(): void {
  if (UNLOCKED || ACTIVE !== null) {
    return;
  }
  const el = audio_el();
  try {
    el.src = SILENT_WAV;
    const p = el.play();
    if (p !== undefined) {
      void p.then(() => {
        UNLOCKED = true;
        if (ACTIVE === null) {
          el.pause();
        }
      }).catch(() => {});
    }
  } catch {}
}

export function tts_speaking(): boolean {
  return ACTIVE !== null;
}

export function tts_active_info(): { agent: string; tts_key: string } | null {
  return ACTIVE === null ? null : { agent: ACTIVE.agent, tts_key: ACTIVE.tts_key };
}

function cache_get(key: string): Blob[] | null {
  const hit = CACHE.get(key);
  if (hit === undefined) {
    return null;
  }
  CACHE.delete(key);
  CACHE.set(key, hit);
  return hit.blobs;
}

function cache_put(key: string, blobs: Blob[], epoch: number): void {
  if (epoch !== CACHE_EPOCH || blobs.length === 0) {
    return;
  }
  const bytes = blobs.reduce((sum, b) => sum + b.size, 0);
  if (bytes > CACHE_MAX_BYTES) {
    return;
  }
  const prev = CACHE.get(key);
  if (prev !== undefined) {
    CACHE_BYTES -= prev.bytes;
    CACHE.delete(key);
  }
  CACHE.set(key, { blobs, bytes });
  CACHE_BYTES += bytes;
  while (CACHE.size > CACHE_MAX || CACHE_BYTES > CACHE_MAX_BYTES) {
    const first = CACHE.keys().next().value;
    if (first === undefined) break;
    const evicted = CACHE.get(first);
    if (evicted !== undefined) {
      CACHE_BYTES -= evicted.bytes;
    }
    CACHE.delete(first);
  }
}

function chunk_cache_key(tts_key: string, text: string): string {
  return tts_key + "\0" + text;
}

function chunk_cache_get(tts_key: string, text: string): Blob | null {
  const key = chunk_cache_key(tts_key, text);
  const hit = CHUNK_CACHE.get(key);
  if (hit === undefined) {
    return null;
  }
  CHUNK_CACHE.delete(key);
  CHUNK_CACHE.set(key, hit);
  return hit;
}

function chunk_cache_put(tts_key: string, text: string, blob: Blob, epoch: number): void {
  if (epoch !== CACHE_EPOCH || blob.size === 0 || blob.size > CACHE_MAX_BYTES) {
    return;
  }
  const key = chunk_cache_key(tts_key, text);
  const prev = CHUNK_CACHE.get(key);
  if (prev !== undefined) {
    CHUNK_CACHE_BYTES -= prev.size;
    CHUNK_CACHE.delete(key);
  }
  CHUNK_CACHE.set(key, blob);
  CHUNK_CACHE_BYTES += blob.size;
  while (CHUNK_CACHE.size > CHUNK_CACHE_MAX || CHUNK_CACHE_BYTES > CACHE_MAX_BYTES) {
    const first = CHUNK_CACHE.keys().next().value;
    if (first === undefined) break;
    const evicted = CHUNK_CACHE.get(first);
    if (evicted !== undefined) {
      CHUNK_CACHE_BYTES -= evicted.size;
    }
    CHUNK_CACHE.delete(first);
  }
}

export function tts_cache_clear(): void {
  CACHE_EPOCH += 1;
  CACHE.clear();
  CACHE_BYTES = 0;
  CHUNK_CACHE.clear();
  CHUNK_CACHE_BYTES = 0;
}

async function fetch_chunk(agent: string, text: string, signal: AbortSignal): Promise<Blob | null> {
  const res = await fetch("/api/tts", {
    method  : "POST",
    headers : { "content-type": "application/json" },
    body    : JSON.stringify({ text, agent }),
    signal,
  });
  if (res.status === 204) {
    return null;
  }
  if (!res.ok) {
    const out = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(out.error ?? "HTTP " + res.status);
  }
  const blob = await res.blob();
  return blob.size > 0 ? blob : null;
}

function start_fetch(s: Session, slot: Slot): void {
  if (slot.done || slot.pending !== null) {
    return;
  }
  const hit = chunk_cache_get(s.tts_key, slot.text);
  if (hit !== null) {
    slot.blob = hit;
    slot.done = true;
    cache_completed(s);
    return;
  }
  const epoch = s.epoch;
  slot.pending = fetch_chunk(s.agent, slot.text, s.abort.signal)
    .then((blob) => {
      slot.pending = null;
      if (s.abort.signal.aborted) {
        return null;
      }
      if (blob !== null) {
        chunk_cache_put(s.tts_key, slot.text, blob, epoch);
      }
      slot.blob = blob;
      slot.done = true;
      cache_completed(s);
      return blob;
    })
    .catch((err: unknown) => {
      slot.pending = null;
      if (s.abort.signal.aborted || ACTIVE !== s) {
        return null;
      }
      const msg = err instanceof Error ? err.message : String(err);
      tts_stop();
      s.on_error(msg);
      return null;
    });
}

function apply_el(el: HTMLElement | null, state: PlayState, pct: number, loading = false): void {
  if (el === null) return;
  const ctrls = el.querySelector<HTMLElement>(".tts-ctrls");
  const play_btn = el.querySelector<HTMLButtonElement>(".play-btn");
  const mid_loading = state === "playing" && loading;
  const is_busy = state === "loading" || mid_loading;
  if (ctrls !== null) {
    if (ctrls.dataset.state !== state) {
      ctrls.dataset.state = state;
    }
    if (mid_loading) {
      if (ctrls.dataset.loading !== "true") {
        ctrls.dataset.loading = "true";
      }
    } else if (ctrls.dataset.loading !== undefined) {
      delete ctrls.dataset.loading;
    }
  }
  if (play_btn !== null) {
    const label = state === "loading" ? "Cancel" : state === "playing" ? "Pause" : state === "paused" ? "Resume" : "Play";
    if (play_btn.title !== label) {
      play_btn.title = label;
    }
    if (play_btn.getAttribute("aria-label") !== label) {
      play_btn.setAttribute("aria-label", label);
    }
    if (is_busy) {
      if (play_btn.getAttribute("aria-busy") !== "true") {
        play_btn.setAttribute("aria-busy", "true");
      }
    } else if (play_btn.hasAttribute("aria-busy")) {
      play_btn.removeAttribute("aria-busy");
    }
  }
  const restart_btn = el.querySelector<HTMLButtonElement>(".restart-btn");
  if (restart_btn !== null) {
    if (state === "idle" || state === "loading") {
      if (restart_btn.tabIndex !== -1) restart_btn.tabIndex = -1;
      if (restart_btn.getAttribute("aria-hidden") !== "true") restart_btn.setAttribute("aria-hidden", "true");
    } else {
      if (restart_btn.tabIndex !== 0) restart_btn.tabIndex = 0;
      if (restart_btn.hasAttribute("aria-hidden")) restart_btn.removeAttribute("aria-hidden");
    }
  }
  if (play_btn !== null) {
    const path = play_btn.querySelector<SVGPathElement>("svg.prog path");
    if (path !== null) {
      if (state === "idle" || state === "loading") {
        if (path.style.strokeDashoffset !== "") {
          path.style.removeProperty("stroke-dashoffset");
        }
      } else {
        const clamped = Math.min(100, Math.max(0, pct));
        const next_off = (100 - clamped).toFixed(2);
        if (path.style.strokeDashoffset !== next_off) {
          path.style.strokeDashoffset = next_off;
        }
      }
    }
  }
}

export function tts_rebind(agent: string, find_el: (msg_id: number) => HTMLElement | null): void {
  if (ACTIVE === null || ACTIVE.agent !== agent) {
    return;
  }
  const el = find_el(ACTIVE.msg_id);
  if (ACTIVE.el !== el) {
    apply_el(ACTIVE.el, "idle", 0, false);
    ACTIVE.el = el;
  }
  if (el !== null) {
    apply_el(el, ACTIVE.state, progress_of(ACTIVE), ACTIVE.loading);
  }
}

function progress_of(s: Session): number {
  let total = 0;
  let done = 0;
  for (let i = 0; i < s.slots.length; i++) {
    const w = s.slots[i].weight;
    total += w;
    if (i < s.at) {
      done += w;
    } else if (i === s.at && s.url !== null && AUDIO !== null && Number.isFinite(AUDIO.duration) && AUDIO.duration > 0) {
      done += w * Math.min(1, Math.max(0, AUDIO.currentTime / AUDIO.duration));
    }
  }
  return total > 0 ? Math.min(100, (done / total) * 100) : 0;
}

function tick_progress(s: Session): void {
  if (ACTIVE !== s) return;
  if (s.state === "playing") {
    apply_el(s.el, "playing", progress_of(s), s.loading);
    s.raf = requestAnimationFrame(() => tick_progress(s));
  } else {
    s.raf = 0;
  }
}

function cache_completed(s: Session): void {
  if (s.cache_key === null || s.slots.length === 0) {
    return;
  }
  if (!s.slots.every((slot) => slot.done)) {
    return;
  }
  const blobs = s.slots.map((slot) => slot.blob).filter((b): b is Blob => b !== null);
  if (blobs.length > 0) {
    cache_put(s.cache_key, blobs, s.epoch);
  }
  s.cache_key = null;
}

function wait_for_slot(s: Session, pending: Promise<Blob | null>): Promise<Blob | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (blob: Blob | null) => {
      if (settled) return;
      settled = true;
      if (s.wake_wait === on_wake) s.wake_wait = null;
      resolve(blob);
    };
    const on_wake = () => finish(null);
    s.wake_wait = on_wake;
    void pending.then(finish, () => finish(null));
  });
}

async function pump(s: Session): Promise<void> {
  if (s.playing) {
    return;
  }
  s.playing = true;
  const el = audio_el();
  try {
    while (ACTIVE === s) {
      const gen = s.gen;
      if (s.state === "paused") {
        await new Promise<void>((resolve) => { s.resume_wait = resolve; });
        s.resume_wait = null;
        if (ACTIVE !== s) return;
        if (s.gen !== gen) continue;
      }
      if (s.at >= s.slots.length) {
        cache_completed(s);
        finish_session(s);
        return;
      }
      const cur = s.slots[s.at];
      if (!cur.done && cur.pending === null) {
        start_fetch(s, cur);
      }
      const next = s.slots[s.at + 1];
      if (next !== undefined && !next.done && next.pending === null) {
        start_fetch(s, next);
      }
      if (!cur.done) {
        if (s.started) {
          if (!s.loading) {
            s.loading = true;
            apply_el(s.el, s.state, progress_of(s), true);
          }
        } else if (s.state !== "loading" || !s.loading) {
          s.state = "loading";
          s.loading = true;
          apply_el(s.el, "loading", 0, true);
        }
      }
      const blob = cur.done ? cur.blob : cur.pending !== null ? await wait_for_slot(s, cur.pending) : null;
      if (ACTIVE !== s) {
        return;
      }
      if (s.gen !== gen || s.slots[s.at] !== cur) {
        continue;
      }
      if (s.state === "paused") {
        await new Promise<void>((resolve) => { s.resume_wait = resolve; });
        s.resume_wait = null;
        if (ACTIVE !== s) return;
        if (s.gen !== gen || s.slots[s.at] !== cur) continue;
      }
      if (!cur.done) {
        continue;
      }
      if (blob === null) {
        s.at += 1;
        continue;
      }
      const ahead = s.slots[s.at + 1];
      if (ahead !== undefined && !ahead.done && ahead.pending === null) {
        start_fetch(s, ahead);
      }
      const url = URL.createObjectURL(blob);
      s.url = url;
      const token = ++s.play_token;
      const mark_started = () => {
        if (ACTIVE !== s || token !== s.play_token || s.state === "paused") {
          return;
        }
        const was_loading = s.state === "loading" || s.loading;
        s.started = true;
        s.state = "playing";
        s.loading = false;
        if (was_loading) {
          apply_el(s.el, "playing", progress_of(s), false);
          if (s.raf === 0) {
            s.raf = requestAnimationFrame(() => tick_progress(s));
          }
          s.on_change();
        }
      };
      const play_res = await new Promise<{ ok: true; interrupted?: true } | { ok: false; error: string }>((resolve) => {
        let settled = false;
        const cleanup = () => {
          s.interrupt_play = null;
          if (el.onended === on_end) el.onended = null;
          if (el.onerror === on_err) el.onerror = null;
          if (s.url === url) {
            URL.revokeObjectURL(url);
            s.url = null;
          }
        };
        const on_end = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({ ok: true });
        };
        const on_err = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(ACTIVE === s ? { ok: false, error: "Could not play audio." } : { ok: true });
        };
        s.interrupt_play = () => {
          if (settled) return;
          settled = true;
          el.onended = null;
          el.onerror = null;
          el.pause();
          el.removeAttribute("src");
          cleanup();
          resolve({ ok: true, interrupted: true });
        };
        el.onended = on_end;
        el.onerror = on_err;
        el.src = url;
        apply_rate(el, PLAY_RATE);
        const p = el.play();
        if (p !== undefined) {
          void p.then(
            () => {
              UNLOCKED = true;
              mark_started();
            },
            (err: unknown) => {
              if (settled) return;
              if (ACTIVE !== s) {
                settled = true;
                cleanup();
                resolve({ ok: true });
                return;
              }
              if (token !== s.play_token) {
                return;
              }
              const name = err instanceof Error ? err.name : "";
              if (name === "AbortError") {
                return;
              }
              settled = true;
              cleanup();
              const msg = name === "NotAllowedError"
                ? "Audio playback was blocked by the browser. Tap Play to listen."
                : "Could not play audio.";
              resolve({ ok: false, error: msg });
            },
          );
        } else {
          mark_started();
        }
      });
      if (ACTIVE !== s) {
        return;
      }
      if (!play_res.ok) {
        const msg = play_res.error;
        tts_stop();
        s.on_error(msg);
        return;
      }
      if (play_res.interrupted || s.gen !== gen || s.slots[s.at] !== cur) {
        continue;
      }
      s.at += 1;
    }
  } finally {
    s.playing = false;
  }
}

function finish_session(s: Session): void {
  if (ACTIVE !== s) return;
  ACTIVE = null;
  cancelAnimationFrame(s.raf);
  s.raf = 0;
  s.loading = false;
  s.abort.abort();
  if (s.url !== null) {
    URL.revokeObjectURL(s.url);
    s.url = null;
  }
  apply_el(s.el, "idle", 0, false);
  s.on_change();
}

export function tts_stop(): void {
  const s = ACTIVE;
  if (s === null) {
    return;
  }
  ACTIVE = null;
  cancelAnimationFrame(s.raf);
  s.raf = 0;
  s.loading = false;
  s.abort.abort();
  if (s.wake_wait !== null) {
    const w = s.wake_wait;
    s.wake_wait = null;
    w();
  }
  if (s.resume_wait !== null) {
    const w = s.resume_wait;
    s.resume_wait = null;
    w();
  }
  if (s.interrupt_play !== null) {
    s.interrupt_play();
  } else if (AUDIO !== null) {
    AUDIO.onended = null;
    AUDIO.onerror = null;
    AUDIO.pause();
    AUDIO.removeAttribute("src");
  }
  if (s.url !== null) {
    URL.revokeObjectURL(s.url);
    s.url = null;
  }
  apply_el(s.el, "idle", 0, false);
  s.on_change();
}

function pause_session(s: Session): void {
  if (ACTIVE !== s || s.state !== "playing") {
    return;
  }
  s.state = "paused";
  s.loading = false;
  s.play_token += 1;
  cancelAnimationFrame(s.raf);
  s.raf = 0;
  if (AUDIO !== null) {
    AUDIO.pause();
  }
  apply_el(s.el, "paused", progress_of(s), false);
  s.on_change();
}

function resume_session(s: Session): void {
  if (ACTIVE !== s || s.state !== "paused") {
    return;
  }
  s.state = "playing";
  const cur = s.slots[s.at];
  s.loading = cur !== undefined && !cur.done;
  apply_el(s.el, "playing", progress_of(s), s.loading);
  if (s.resume_wait !== null) {
    const w = s.resume_wait;
    s.resume_wait = null;
    w();
  } else if (AUDIO !== null && s.url !== null) {
    apply_rate(AUDIO, PLAY_RATE);
    const token = ++s.play_token;
    const p = AUDIO.play();
    if (p !== undefined) {
      void p.then(
        () => {
          UNLOCKED = true;
        },
        (err: unknown) => {
          if (ACTIVE !== s || token !== s.play_token) return;
          const name = err instanceof Error ? err.name : "";
          if (name === "AbortError") return;
          const msg = name === "NotAllowedError"
            ? "Audio playback was blocked by the browser. Tap Play to listen."
            : "Could not play audio.";
          tts_stop();
          s.on_error(msg);
        },
      );
    }
  }
  if (s.raf === 0) {
    s.raf = requestAnimationFrame(() => tick_progress(s));
  }
  s.on_change();
}

export function tts_restart(
  agent: string,
  tts_key: string,
  msg_id: number,
  text: string,
  max_chars: number,
  el: HTMLElement | null,
  on_change: () => void,
  on_error: (msg: string) => void,
): void {
  if (ACTIVE !== null && ACTIVE.agent === agent && ACTIVE.msg_id === msg_id && ACTIVE.tts_key === tts_key) {
    const s = ACTIVE;
    s.el = el;
    s.at = 0;
    s.gen += 1;
    s.play_token += 1;
    cancelAnimationFrame(s.raf);
    s.raf = 0;
    const instant = s.slots[0]?.done === true && s.slots[0].blob !== null;
    s.state = s.started || instant ? "playing" : "loading";
    s.loading = !instant;
    if (instant) s.started = true;
    if (s.wake_wait !== null) {
      const w = s.wake_wait;
      s.wake_wait = null;
      w();
    }
    if (s.resume_wait !== null) {
      const w = s.resume_wait;
      s.resume_wait = null;
      w();
    }
    if (s.interrupt_play !== null) {
      s.interrupt_play();
    }
    apply_el(s.el, s.state, 0, s.loading);
    if (s.state === "playing") {
      s.raf = requestAnimationFrame(() => tick_progress(s));
    }
    s.on_change();
    void pump(s);
    return;
  }
  tts_play(agent, tts_key, msg_id, text, max_chars, el, on_change, on_error);
}

export function tts_play(
  agent: string,
  tts_key: string,
  msg_id: number,
  text: string,
  max_chars: number,
  el: HTMLElement | null,
  on_change: () => void,
  on_error: (msg: string) => void,
): void {
  if (ACTIVE !== null && ACTIVE.agent === agent && ACTIVE.msg_id === msg_id && ACTIVE.tts_key === tts_key) {
    ACTIVE.el = el;
    if (ACTIVE.state === "loading") {
      tts_stop();
    } else if (ACTIVE.state === "playing") {
      pause_session(ACTIVE);
    } else {
      resume_session(ACTIVE);
    }
    return;
  }
  tts_stop();
  const key = tts_key + ":" + agent + ":" + msg_id + ":" + text.length;
  const cached = cache_get(key);
  let slots: Slot[];
  let cache_key: string | null = null;
  if (cached !== null) {
    slots = cached.map((blob) => ({ text: "", weight: Math.max(1, blob.size), blob, pending: null, done: true }));
  } else {
    const cleaned = Speech.clean(text);
    if (cleaned === "") {
      return;
    }
    cache_key = key;
    slots = Speech.chunk(cleaned, FIRST_MAX, CHUNK_MAX, max_chars).map((chunk) => {
      const hit = chunk_cache_get(tts_key, chunk);
      return {
        text    : chunk,
        weight  : Math.max(1, chunk.length),
        blob    : hit,
        pending : null,
        done    : hit !== null,
      };
    });
  }
  if (slots.length === 0) {
    return;
  }
  tts_unlock();
  const instant = slots[0].done && slots[0].blob !== null;
  const s: Session = {
    agent,
    tts_key,
    msg_id,
    cache_key,
    epoch          : CACHE_EPOCH,
    gen            : 0,
    play_token     : 0,
    slots,
    at             : 0,
    state          : instant ? "playing" : "loading",
    loading        : !instant,
    started        : instant,
    abort          : new AbortController(),
    playing        : false,
    url            : null,
    raf            : 0,
    el,
    wake_wait      : null,
    resume_wait    : null,
    interrupt_play : null,
    on_change,
    on_error,
  };
  cache_completed(s);
  ACTIVE = s;
  apply_el(el, s.state, 0, s.loading);
  s.on_change();
  if (s.state === "playing") {
    s.raf = requestAnimationFrame(() => tick_progress(s));
  }
  void pump(s);
}
