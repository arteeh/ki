// Browser TTS playback engine: on-demand single-reply chunked pipelining,
// Play / Pause / Resume / Restart, immediate chunk + reply caches, and mobile unlock.

import { Speech } from "../../Speech.ts";

const CACHE_MAX       = 20;
const CHUNK_CACHE_MAX = 64;
const CACHE_MAX_BYTES = 24 * 1024 * 1024;
const FIRST_MAX       = 260;
const CHUNK_MAX       = 650;

// 48-byte silent mono 44.1 kHz 16-bit PCM WAV for synchronous mobile audio unlock
const SILENT_WAV = "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

type PlayState = "idle" | "playing" | "paused";

type Slot = {
  text    : string;
  weight  : number;
  blob    : Blob | null;
  pending : Promise<Blob | null> | null;
  done    : boolean;
};

type Session = {
  agent          : string;
  msg_id         : number;
  cache_key      : string | null;
  epoch          : number;
  gen            : number;
  play_token     : number;
  slots          : Slot[];
  at             : number;
  state          : "playing" | "paused";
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

function audio_el(): HTMLAudioElement {
  if (AUDIO === null) {
    AUDIO = document.createElement("audio");
    AUDIO.preload = "auto";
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

function chunk_cache_get(text: string): Blob | null {
  const hit = CHUNK_CACHE.get(text);
  if (hit === undefined) {
    return null;
  }
  CHUNK_CACHE.delete(text);
  CHUNK_CACHE.set(text, hit);
  return hit;
}

function chunk_cache_put(text: string, blob: Blob, epoch: number): void {
  if (epoch !== CACHE_EPOCH || blob.size === 0 || blob.size > CACHE_MAX_BYTES) {
    return;
  }
  const prev = CHUNK_CACHE.get(text);
  if (prev !== undefined) {
    CHUNK_CACHE_BYTES -= prev.size;
    CHUNK_CACHE.delete(text);
  }
  CHUNK_CACHE.set(text, blob);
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

async function fetch_chunk(text: string, signal: AbortSignal): Promise<Blob | null> {
  const res = await fetch("/api/tts", {
    method  : "POST",
    headers : { "content-type": "application/json" },
    body    : JSON.stringify({ text }),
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
  const hit = chunk_cache_get(slot.text);
  if (hit !== null) {
    slot.blob = hit;
    slot.done = true;
    cache_completed(s);
    return;
  }
  const epoch = s.epoch;
  slot.pending = fetch_chunk(slot.text, s.abort.signal)
    .then((blob) => {
      slot.pending = null;
      if (s.abort.signal.aborted) {
        return null;
      }
      if (blob !== null) {
        chunk_cache_put(slot.text, blob, epoch);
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

function apply_el(el: HTMLElement | null, state: PlayState, pct: number): void {
  if (el === null) return;
  const ctrls = el.querySelector<HTMLElement>(".tts-ctrls");
  const play_btn = el.querySelector<HTMLButtonElement>(".play-btn");
  const state_changed = ctrls !== null && ctrls.dataset.state !== state;
  if (state_changed) {
    ctrls.dataset.state = state;
    if (play_btn !== null) {
      const label = state === "playing" ? "Pause" : state === "paused" ? "Resume" : "Play";
      play_btn.title = label;
      play_btn.setAttribute("aria-label", label);
    }
    const restart_btn = el.querySelector<HTMLButtonElement>(".restart-btn");
    if (restart_btn !== null) {
      if (state === "idle") {
        restart_btn.tabIndex = -1;
        restart_btn.setAttribute("aria-hidden", "true");
      } else {
        restart_btn.tabIndex = 0;
        restart_btn.removeAttribute("aria-hidden");
      }
    }
  }
  if (play_btn !== null) {
    const path = play_btn.querySelector<SVGPathElement>("svg.prog path");
    if (path !== null) {
      if (state === "idle") {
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
    apply_el(ACTIVE.el, "idle", 0);
    ACTIVE.el = el;
  }
  if (el !== null) {
    apply_el(el, ACTIVE.state, progress_of(ACTIVE));
  }
}

function progress_of(s: Session): number {
  let total = 0;
  let done = 0;
  for (let i = 0; i < s.slots.length; i++) {
    const slot = s.slots[i];
    total += slot.weight;
    if (i < s.at) {
      done += slot.weight;
    } else if (i === s.at && AUDIO !== null && s.url !== null && Number.isFinite(AUDIO.duration) && AUDIO.duration > 0) {
      done += slot.weight * Math.min(1, AUDIO.currentTime / AUDIO.duration);
    }
  }
  if (total <= 0) return 0;
  return Math.min(100, Math.max(0, (done / total) * 100));
}

function tick_progress(s: Session): void {
  if (ACTIVE !== s || s.state !== "playing") {
    s.raf = 0;
    return;
  }
  apply_el(s.el, "playing", progress_of(s));
  s.raf = requestAnimationFrame(() => tick_progress(s));
}

function cache_completed(s: Session): void {
  if (s.cache_key === null || s.abort.signal.aborted || s.epoch !== CACHE_EPOCH) {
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
  return new Promise<Blob | null>((resolve) => {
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
        const p = el.play();
        if (p !== undefined) {
          void p.then(
            () => {
              UNLOCKED = true;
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
        }
      });
      if (ACTIVE !== s) {
        return;
      }
      if (!play_res.ok) {
        tts_stop();
        s.on_error(play_res.error);
        return;
      }
      if (play_res.interrupted === true || s.gen !== gen) {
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
  cancelAnimationFrame(s.raf);
  s.raf = 0;
  apply_el(s.el, "idle", 0);
  if (s.url !== null) {
    URL.revokeObjectURL(s.url);
    s.url = null;
  }
  ACTIVE = null;
  s.on_change();
}

export function tts_stop(): void {
  if (ACTIVE === null) {
    return;
  }
  const s = ACTIVE;
  ACTIVE = null;
  s.play_token += 1;
  s.abort.abort();
  cancelAnimationFrame(s.raf);
  s.raf = 0;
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
  apply_el(s.el, "idle", 0);
  s.on_change();
}

function pause_session(s: Session): void {
  if (ACTIVE !== s || s.state !== "playing") {
    return;
  }
  s.state = "paused";
  cancelAnimationFrame(s.raf);
  s.raf = 0;
  if (AUDIO !== null && s.url !== null) {
    AUDIO.pause();
  }
  apply_el(s.el, "paused", progress_of(s));
  s.on_change();
}

function resume_session(s: Session): void {
  if (ACTIVE !== s || s.state !== "paused") {
    return;
  }
  s.state = "playing";
  apply_el(s.el, "playing", progress_of(s));
  if (s.resume_wait !== null) {
    const w = s.resume_wait;
    s.resume_wait = null;
    w();
  } else if (AUDIO !== null && s.url !== null) {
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
  msg_id: number,
  text: string,
  max_chars: number,
  el: HTMLElement | null,
  on_change: () => void,
  on_error: (msg: string) => void,
): void {
  if (ACTIVE !== null && ACTIVE.agent === agent && ACTIVE.msg_id === msg_id) {
    const s = ACTIVE;
    s.el = el;
    s.state = "playing";
    s.at = 0;
    s.gen += 1;
    s.play_token += 1;
    cancelAnimationFrame(s.raf);
    s.raf = 0;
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
    apply_el(s.el, "playing", 0);
    s.raf = requestAnimationFrame(() => tick_progress(s));
    s.on_change();
    void pump(s);
    return;
  }
  tts_play(agent, msg_id, text, max_chars, el, on_change, on_error);
}

export function tts_play(
  agent: string,
  msg_id: number,
  text: string,
  max_chars: number,
  el: HTMLElement | null,
  on_change: () => void,
  on_error: (msg: string) => void,
): void {
  if (ACTIVE !== null && ACTIVE.agent === agent && ACTIVE.msg_id === msg_id) {
    ACTIVE.el = el;
    if (ACTIVE.state === "playing") {
      pause_session(ACTIVE);
    } else {
      resume_session(ACTIVE);
    }
    return;
  }
  tts_stop();
  const key = agent + ":" + msg_id + ":" + text.length;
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
      const hit = chunk_cache_get(chunk);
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
  const s: Session = {
    agent,
    msg_id,
    cache_key,
    epoch          : CACHE_EPOCH,
    gen            : 0,
    play_token     : 0,
    slots,
    at             : 0,
    state          : "playing",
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
  apply_el(el, "playing", 0);
  s.on_change();
  s.raf = requestAnimationFrame(() => tick_progress(s));
  void pump(s);
}
