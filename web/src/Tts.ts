// Browser TTS playback engine: chunked pipelining, streaming Auto-Play,
// ephemeral in-memory audio cache, and mobile audio unlock.

const ALOUD_KEY = "ki:aloud";
const CACHE_MAX = 20;
const FIRST_MAX = 260;
const CHUNK_MAX = 650;
const HARD_MAX  = 3500;

// 44-byte silent mono 8kHz 8-bit PCM WAV for synchronous mobile audio unlock
const SILENT_WAV = "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

type Slot = {
  text    : string;
  weight  : number;
  blob    : Blob | null;
  pending : Promise<Blob | null> | null;
  done    : boolean;
};

type Session = {
  id        : number;
  agent     : string;
  msg_id    : number | null;
  cache_key : string | null;
  slots     : Slot[];
  at        : number;
  streaming : boolean;
  closed    : boolean;
  spoken    : number; // chars consumed from live streaming text
  abort     : AbortController;
  playing   : boolean;
  url       : string | null;
  raf       : number;
  el        : HTMLElement | null;
  on_change : () => void;
  on_error  : (msg: string) => void;
};

const CACHE = new Map<string, Blob[]>();
let SEQ = 0;
let ACTIVE: Session | null = null;
let AUDIO: HTMLAudioElement | null = null;
let UNLOCKED = false;
let AUTO = localStorage.getItem(ALOUD_KEY) === "1";

// armed Auto-Play for an in-flight turn on a specific agent
let ARMED: { agent: string; baseline: number } | null = null;

function audio_el(): HTMLAudioElement {
  if (AUDIO === null) {
    AUDIO = document.createElement("audio");
    AUDIO.preload = "auto";
  }
  return AUDIO;
}

export function tts_unlock(): void {
  if (UNLOCKED) {
    return;
  }
  const el = audio_el();
  try {
    el.src = SILENT_WAV;
    const p = el.play();
    if (p !== undefined) {
      void p.then(() => {
        if (ACTIVE === null) {
          el.pause();
        }
        UNLOCKED = true;
      }).catch(() => {});
    }
  } catch {}
}

export function tts_auto(): boolean {
  return AUTO;
}

export function tts_set_auto(on: boolean): void {
  AUTO = on;
  try {
    if (on) {
      localStorage.setItem(ALOUD_KEY, "1");
    } else {
      localStorage.removeItem(ALOUD_KEY);
    }
  } catch {}
  if (!on) {
    ARMED = null;
  }
}

export function tts_speaking(): boolean {
  return ACTIVE !== null;
}

export function tts_reading_id(agent: string): number | null {
  return ACTIVE !== null && ACTIVE.agent === agent ? ACTIVE.msg_id : null;
}

export function tts_reading_live(agent: string): boolean {
  return ACTIVE !== null && ACTIVE.agent === agent && ACTIVE.msg_id === null;
}

export function tts_arm(agent: string, baseline: number): void {
  if (!AUTO) {
    ARMED = null;
    return;
  }
  ARMED = { agent, baseline };
}

export function tts_disarm(agent?: string): void {
  if (agent === undefined || ARMED?.agent === agent) {
    ARMED = null;
  }
}

export function tts_armed(agent: string): { agent: string; baseline: number } | null {
  return ARMED !== null && ARMED.agent === agent ? ARMED : null;
}

function cache_get(key: string): Blob[] | null {
  const hit = CACHE.get(key);
  if (hit === undefined) {
    return null;
  }
  CACHE.delete(key);
  CACHE.set(key, hit);
  return hit;
}

function cache_put(key: string, blobs: Blob[]): void {
  if (blobs.length === 0) {
    return;
  }
  CACHE.delete(key);
  CACHE.set(key, blobs);
  while (CACHE.size > CACHE_MAX) {
    const first = CACHE.keys().next().value;
    if (first === undefined) break;
    CACHE.delete(first);
  }
}

export function tts_cache_clear(): void {
  CACHE.clear();
}

function split_sentence_boundary(text: string, min_len: number, max_len: number): number {
  const limit = Math.min(text.length, max_len);
  // prefer paragraph break
  const para = text.indexOf("\n\n");
  if (para >= 20 && para <= limit) {
    return para + 2;
  }
  // look for sentence-ending punctuation followed by whitespace or end
  let best = -1;
  const re = /[.!?…]["')\]»”’]?(?=\s|$)/g;
  for (const m of text.slice(0, limit).matchAll(re)) {
    const end = (m.index ?? 0) + m[0].length;
    if (end >= min_len) {
      best = end;
      if (end >= min_len * 1.4) {
        break;
      }
    }
  }
  if (best > 0) {
    return best;
  }
  if (text.length <= max_len) {
    return -1;
  }
  // fallback: split on last whitespace before max_len
  const sp = text.lastIndexOf(" ", max_len);
  return sp > 20 ? sp + 1 : max_len;
}

function chunk_full(text: string): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest !== "") {
    const max = out.length === 0 ? FIRST_MAX : CHUNK_MAX;
    if (rest.length <= max) {
      out.push(rest);
      break;
    }
    const cut = split_sentence_boundary(rest, Math.floor(max * 0.45), Math.min(max, HARD_MAX));
    if (cut <= 0) {
      out.push(rest.slice(0, HARD_MAX).trim());
      rest = rest.slice(HARD_MAX).trim();
    } else {
      const piece = rest.slice(0, cut).trim();
      if (piece !== "") {
        out.push(piece);
      }
      rest = rest.slice(cut).trim();
    }
  }
  return out;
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
  slot.pending = fetch_chunk(slot.text, s.abort.signal)
    .then((blob) => {
      slot.blob = blob;
      slot.done = true;
      slot.pending = null;
      return blob;
    })
    .catch((err: unknown) => {
      slot.done = true;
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

function clear_el(el: HTMLElement | null): void {
  if (el === null) return;
  el.classList.remove("reading");
  el.style.removeProperty("--read");
  const btn = el.querySelector<HTMLButtonElement>(".play");
  if (btn !== null) {
    btn.title = "Play";
    btn.setAttribute("aria-label", "Play");
  }
}

function apply_el(el: HTMLElement | null, pct: number): void {
  if (el === null) return;
  el.classList.add("reading");
  el.style.setProperty("--read", pct.toFixed(1) + "%");
  const btn = el.querySelector<HTMLButtonElement>(".play");
  if (btn !== null) {
    btn.title = "Stop";
    btn.setAttribute("aria-label", "Stop");
  }
}

export function tts_bind(el: HTMLElement | null): void {
  if (ACTIVE === null) {
    return;
  }
  if (ACTIVE.el !== el) {
    clear_el(ACTIVE.el);
    ACTIVE.el = el;
    if (el !== null) {
      apply_el(el, progress_of(ACTIVE));
    }
  }
}

function progress_of(s: Session): number {
  const total = s.slots.reduce((sum, x) => sum + x.weight, 0);
  if (total <= 0) return 0;
  let done = 0;
  for (let i = 0; i < s.at && i < s.slots.length; i++) {
    done += s.slots[i].weight;
  }
  const cur = s.slots[s.at];
  if (cur !== undefined && AUDIO !== null && Number.isFinite(AUDIO.duration) && AUDIO.duration > 0) {
    done += cur.weight * Math.min(1, AUDIO.currentTime / AUDIO.duration);
  }
  const cap = s.closed ? 100 : 96;
  return Math.min(cap, Math.max(0, (done / total) * 100));
}

function tick_progress(s: Session): void {
  if (ACTIVE !== s) return;
  if (s.el !== null && s.el.isConnected) {
    apply_el(s.el, progress_of(s));
  }
  s.raf = requestAnimationFrame(() => tick_progress(s));
}

async function pump(s: Session): Promise<void> {
  if (ACTIVE !== s || s.playing) {
    return;
  }
  s.playing = true;
  const el = audio_el();
  try {
    while (ACTIVE === s) {
      if (s.at >= s.slots.length) {
        if (s.closed) {
          if (s.cache_key !== null) {
            const blobs = s.slots.flatMap((x) => (x.blob === null ? [] : [x.blob]));
            cache_put(s.cache_key, blobs);
          }
          finish_session(s);
          return;
        }
        s.playing = false;
        return;
      }
      const cur = s.slots[s.at];
      if (!cur.done) {
        start_fetch(s, cur);
      }
      // pipeline: prefetch the next chunk while current fetches/plays
      const next = s.slots[s.at + 1];
      if (next !== undefined && !next.done && next.pending === null) {
        start_fetch(s, next);
      }
      const blob = cur.done ? cur.blob : await cur.pending;
      if (ACTIVE !== s) {
        return;
      }
      if (blob === null) {
        s.at += 1;
        continue;
      }
      // kick off prefetch of next chunk if newly added
      const ahead = s.slots[s.at + 1];
      if (ahead !== undefined && !ahead.done && ahead.pending === null) {
        start_fetch(s, ahead);
      }
      const url = URL.createObjectURL(blob);
      s.url = url;
      await new Promise<void>((resolve) => {
        const done = () => {
          el.onended = null;
          el.onerror = null;
          if (s.url === url) {
            URL.revokeObjectURL(url);
            s.url = null;
          }
          resolve();
        };
        el.onended = done;
        el.onerror = done;
        el.src = url;
        const p = el.play();
        if (p !== undefined) {
          void p.catch(() => {
            done();
          });
        }
      });
      if (ACTIVE !== s) {
        return;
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
  clear_el(s.el);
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
  s.abort.abort();
  cancelAnimationFrame(s.raf);
  clear_el(s.el);
  if (AUDIO !== null) {
    AUDIO.onended = null;
    AUDIO.onerror = null;
    AUDIO.pause();
    AUDIO.removeAttribute("src");
  }
  if (s.url !== null) {
    URL.revokeObjectURL(s.url);
    s.url = null;
  }
  s.on_change();
}

export function tts_play(
  agent: string,
  msg_id: number,
  text: string,
  el: HTMLElement | null,
  on_change: () => void,
  on_error: (msg: string) => void,
): void {
  tts_unlock();
  if (ACTIVE !== null && ACTIVE.agent === agent && ACTIVE.msg_id === msg_id) {
    tts_stop();
    return;
  }
  tts_stop();
  const key = agent + ":" + msg_id + ":" + text.length;
  const cached = cache_get(key);
  const slots: Slot[] = cached !== null
    ? cached.map((blob) => ({ text: "", weight: Math.max(1, blob.size), blob, pending: null, done: true }))
    : chunk_full(text).map((chunk) => ({ text: chunk, weight: Math.max(1, chunk.length), blob: null, pending: null, done: false }));
  if (slots.length === 0) {
    return;
  }
  const s: Session = {
    id        : ++SEQ,
    agent,
    msg_id,
    cache_key : cached !== null ? null : key,
    slots,
    at        : 0,
    streaming : false,
    closed    : true,
    spoken    : text.length,
    abort     : new AbortController(),
    playing   : false,
    url       : null,
    raf       : 0,
    el,
    on_change,
    on_error,
  };
  ACTIVE = s;
  apply_el(el, 0);
  s.raf = requestAnimationFrame(() => tick_progress(s));
  on_change();
  void pump(s);
}

export function tts_stream(
  agent: string,
  live_text: string,
  el: HTMLElement | null,
  on_change: () => void,
  on_error: (msg: string) => void,
): void {
  if (!AUTO || ARMED === null || ARMED.agent !== agent) {
    return;
  }
  // do not split inside an unclosed fenced code block while streaming
  const fences = (live_text.match(/^(`{3,}|~{3,})/gm) ?? []).length;
  if (fences % 2 === 1) {
    return;
  }
  let s = ACTIVE !== null && ACTIVE.agent === agent && ACTIVE.streaming && !ACTIVE.closed ? ACTIVE : null;
  const from = s?.spoken ?? 0;
  const fresh = live_text.slice(from);
  const min = s === null ? 60 : 140;
  const max = s === null ? FIRST_MAX : CHUNK_MAX;
  const cut = split_sentence_boundary(fresh, min, max);
  if (cut <= 0) {
    if (s !== null && el !== null) {
      tts_bind(el);
    }
    return;
  }
  const piece = fresh.slice(0, cut).trim();
  if (piece === "") {
    return;
  }
  if (s === null) {
    tts_stop();
    s = {
      id        : ++SEQ,
      agent,
      msg_id    : null,
      cache_key : null,
      slots     : [],
      at        : 0,
      streaming : true,
      closed    : false,
      spoken    : 0,
      abort     : new AbortController(),
      playing   : false,
      url       : null,
      raf       : 0,
      el,
      on_change,
      on_error,
    };
    ACTIVE = s;
    apply_el(el, 0);
    const cur_s = s;
    s.raf = requestAnimationFrame(() => tick_progress(cur_s));
    on_change();
  } else if (el !== null) {
    tts_bind(el);
  }
  s.spoken = from + cut;
  s.slots.push({ text: piece, weight: Math.max(1, piece.length), blob: null, pending: null, done: false });
  void pump(s);
}

export function tts_finish(
  agent: string,
  msg_id: number,
  final_text: string,
  el: HTMLElement | null,
  on_change: () => void,
  on_error: (msg: string) => void,
): void {
  if (ARMED === null || ARMED.agent !== agent) {
    return;
  }
  ARMED = null;
  if (!AUTO || final_text.trim() === "") {
    if (ACTIVE !== null && ACTIVE.streaming && ACTIVE.agent === agent) {
      ACTIVE.closed = true;
      void pump(ACTIVE);
    }
    return;
  }
  const key = agent + ":" + msg_id + ":" + final_text.length;
  if (ACTIVE !== null && ACTIVE.streaming && ACTIVE.agent === agent && !ACTIVE.closed) {
    const s = ACTIVE;
    s.msg_id = msg_id;
    s.cache_key = key;
    tts_bind(el);
    const tail = final_text.slice(s.spoken).trim();
    if (tail !== "") {
      for (const chunk of chunk_full(tail)) {
        s.slots.push({ text: chunk, weight: Math.max(1, chunk.length), blob: null, pending: null, done: false });
      }
    }
    s.spoken = final_text.length;
    s.closed = true;
    void pump(s);
    return;
  }
  tts_play(agent, msg_id, final_text, el, on_change, on_error);
}
