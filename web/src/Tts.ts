// Browser TTS playback engine: chunked pipelining, block-aware streaming Auto-Play,
// bounded ephemeral audio cache, and mobile audio unlock.

import { Speech } from "../../Speech.ts";

const ALOUD_KEY       = "ki:aloud";
const CACHE_MAX       = 20;
const CACHE_MAX_BYTES = 24 * 1024 * 1024;
const FIRST_MAX       = 260;
const CHUNK_MAX       = 650;

// 48-byte silent mono 44.1 kHz 16-bit PCM WAV for synchronous mobile audio unlock
const SILENT_WAV = "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

type Slot = {
  msg_id    : number | null;
  cache_key : string | null;
  text      : string;
  weight    : number;
  blob      : Blob | null;
  pending   : Promise<Blob | null> | null;
  done      : boolean;
};

type Session = {
  agent     : string;
  msg_id    : number | null;
  slots     : Slot[];
  at        : number;
  streaming : boolean;
  closed    : boolean;
  abort     : AbortController;
  playing   : boolean;
  url       : string | null;
  raf       : number;
  el        : HTMLElement | null;
  on_change : () => void;
  on_error  : (msg: string) => void;
};

type ActiveTurn = {
  agent         : string;
  min_user_id   : number;
  user_id       : number | null;
  seen_busy     : boolean;
  seen_replies  : Set<number>;
  stream_cursor : number;
  stream_cue    : string;
  stream_prefix : string;
};

type QueuedTurn = {
  agent       : string;
  min_user_id : number;
  skip_users  : number;
  seen_users  : Set<number>;
};

type CacheEntry = { blobs: Blob[]; bytes: number };

const CACHE = new Map<string, CacheEntry>();
let CACHE_BYTES = 0;

let ACTIVE: Session | null = null;
let AUDIO: HTMLAudioElement | null = null;
let UNLOCKED = false;
let AUTO = localStorage.getItem(ALOUD_KEY) === "1";

let TURN: ActiveTurn | null = null;
const QUEUED: QueuedTurn[] = [];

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
    tts_disarm();
  }
}

export function tts_speaking(): boolean {
  return ACTIVE !== null;
}

function active_msg_id(s: Session): number | null {
  return s.slots[s.at]?.msg_id ?? s.msg_id;
}


export function tts_arm(agent: string, min_user_id: number, skip_users = 0, queue_it = false): void {
  if (!AUTO) {
    return;
  }
  if (!queue_it && TURN === null && QUEUED.length === 0 && skip_users === 0) {
    TURN = {
      agent,
      min_user_id,
      user_id       : null,
      seen_busy     : false,
      seen_replies  : new Set(),
      stream_cursor : 0,
      stream_cue    : "",
      stream_prefix : "",
    };
    return;
  }
  QUEUED.push({ agent, min_user_id, skip_users, seen_users: new Set() });
}

export function tts_disarm(agent?: string): void {
  if (agent === undefined) {
    TURN = null;
    QUEUED.length = 0;
    return;
  }
  if (TURN?.agent === agent) {
    TURN = null;
  }
  for (let i = QUEUED.length - 1; i >= 0; i--) {
    if (QUEUED[i].agent === agent) {
      QUEUED.splice(i, 1);
    }
  }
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

function cache_put(key: string, blobs: Blob[]): void {
  if (blobs.length === 0) {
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

export function tts_cache_clear(): void {
  CACHE.clear();
  CACHE_BYTES = 0;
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
      tts_stop(true);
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

function tts_bind(el: HTMLElement | null): void {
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
  const cur_id = active_msg_id(s);
  let total = 0;
  let done = 0;
  let has_more_for_id = false;
  for (let i = 0; i < s.slots.length; i++) {
    const slot = s.slots[i];
    if (slot.msg_id !== cur_id) continue;
    total += slot.weight;
    if (i < s.at) {
      done += slot.weight;
    } else if (i === s.at && AUDIO !== null && Number.isFinite(AUDIO.duration) && AUDIO.duration > 0) {
      done += slot.weight * Math.min(1, AUDIO.currentTime / AUDIO.duration);
    }
    if (i > s.at) {
      has_more_for_id = true;
    }
  }
  if (total <= 0) return 0;
  const open_id = !s.closed && cur_id === null && !has_more_for_id;
  const cap = open_id ? 96 : 100;
  return Math.min(cap, Math.max(0, (done / total) * 100));
}

function tick_progress(s: Session): void {
  if (ACTIVE !== s) return;
  if (s.el !== null && s.el.isConnected) {
    apply_el(s.el, progress_of(s));
  }
  s.raf = requestAnimationFrame(() => tick_progress(s));
}

function cache_completed_groups(s: Session): void {
  const by_key = new Map<string, Blob[]>();
  const incomplete = new Set<string>();
  for (const slot of s.slots) {
    if (slot.cache_key === null) continue;
    if (!slot.done) {
      incomplete.add(slot.cache_key);
      continue;
    }
    if (slot.blob !== null) {
      const list = by_key.get(slot.cache_key);
      if (list === undefined) by_key.set(slot.cache_key, [slot.blob]);
      else list.push(slot.blob);
    }
  }
  for (const [key, blobs] of by_key) {
    if (!incomplete.has(key)) {
      cache_put(key, blobs);
    }
  }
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
          cache_completed_groups(s);
          finish_session(s);
          return;
        }
        s.playing = false;
        return;
      }
      const cur = s.slots[s.at];
      if (cur.msg_id !== s.msg_id) {
        s.msg_id = cur.msg_id;
        s.on_change();
      }
      if (!cur.done) {
        start_fetch(s, cur);
      }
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
      const ahead = s.slots[s.at + 1];
      if (ahead !== undefined && !ahead.done && ahead.pending === null) {
        start_fetch(s, ahead);
      }
      const url = URL.createObjectURL(blob);
      s.url = url;
      const play_res = await new Promise<{ ok: true } | { ok: false; error: string }>((resolve) => {
        let settled = false;
        const cleanup = () => {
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
        el.onended = on_end;
        el.onerror = on_err;
        el.src = url;
        const p = el.play();
        if (p !== undefined) {
          void p.catch((err: unknown) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (ACTIVE !== s) {
              resolve({ ok: true });
              return;
            }
            const name = err instanceof Error ? err.name : "";
            const msg = name === "NotAllowedError"
              ? "Audio playback was blocked by the browser. Tap Play to listen."
              : "Could not play audio.";
            resolve({ ok: false, error: msg });
          });
        }
      });
      if (ACTIVE !== s) {
        return;
      }
      if (!play_res.ok) {
        tts_stop(true);
        s.on_error(play_res.error);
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

function stop_session_only(): void {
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

export function tts_stop(disarm = true): void {
  if (disarm) {
    tts_disarm();
  }
  stop_session_only();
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
  tts_unlock();
  if (ACTIVE !== null && ACTIVE.agent === agent && active_msg_id(ACTIVE) === msg_id && !ACTIVE.streaming) {
    tts_stop(true);
    return;
  }
  // manual Play always disarms streaming Auto-Play for the current turn
  tts_stop(true);
  const key = agent + ":" + msg_id + ":" + text.length;
  const cached = cache_get(key);
  let slots: Slot[];
  if (cached !== null) {
    slots = cached.map((blob) => ({ msg_id, cache_key: null, text: "", weight: Math.max(1, blob.size), blob, pending: null, done: true }));
  } else {
    const cleaned = Speech.clean(text);
    if (cleaned === "") {
      return;
    }
    slots = Speech.chunk(cleaned, FIRST_MAX, CHUNK_MAX, max_chars).map((chunk) => ({
      msg_id,
      cache_key : key,
      text      : chunk,
      weight    : Math.max(1, chunk.length),
      blob      : null,
      pending   : null,
      done      : false,
    }));
  }
  if (slots.length === 0) {
    return;
  }
  const s: Session = {
    agent,
    msg_id,
    slots,
    at        : 0,
    streaming : false,
    closed    : true,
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

function ensure_stream_session(
  agent: string,
  msg_id: number | null,
  el: HTMLElement | null,
  on_change: () => void,
  on_error: (msg: string) => void,
): Session {
  if (ACTIVE !== null && ACTIVE.agent === agent && ACTIVE.streaming && !ACTIVE.closed) {
    return ACTIVE;
  }
  stop_session_only();
  const s: Session = {
    agent,
    msg_id,
    slots     : [],
    at        : 0,
    streaming : true,
    closed    : false,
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
  return s;
}

export type SyncEntry = { kind: string; text: string };

export function tts_sync(
  agent: string,
  whole: Map<number, SyncEntry>,
  live: readonly SyncEntry[],
  busy: boolean,
  waiting_send: boolean,
  has_queued: boolean,
  max_chars: number,
  find_el: (msg_id: number | null) => HTMLElement | null,
  on_change: () => void,
  on_error: (msg: string) => void,
): void {
  if (ACTIVE !== null && ACTIVE.agent === agent) {
    tts_bind(find_el(active_msg_id(ACTIVE)));
  }

  const user_ids: number[] = [];
  for (const [id, entry] of whole) {
    if (entry.kind === "user") {
      user_ids.push(id);
    }
  }
  user_ids.sort((a, b) => a - b);

  // activate next queued turn if no active turn is running
  const try_activate_queued = (): boolean => {
    if (TURN !== null || QUEUED.length === 0 || QUEUED[0].agent !== agent) {
      return false;
    }
    const q = QUEUED[0];
    for (const u of user_ids) {
      if (u <= q.min_user_id || q.seen_users.has(u)) continue;
      q.seen_users.add(u);
      if (q.skip_users > 0) {
        q.skip_users--;
      } else {
        QUEUED.shift();
        TURN = {
          agent,
          min_user_id   : q.min_user_id,
          user_id       : u,
          seen_busy     : busy,
          seen_replies  : new Set(),
          stream_cursor : 0,
          stream_cue    : "",
          stream_prefix : "",
        };
        return true;
      }
    }
    if (!busy && !waiting_send && !has_queued) {
      QUEUED.shift();
    }
    return false;
  };

  try_activate_queued();

  for (let guard = 0; guard < 4; guard++) {
    if (TURN === null || TURN.agent !== agent) {
      break;
    }
    if (!AUTO) {
      tts_disarm(agent);
      break;
    }
    if (TURN.user_id === null) {
      const min_uid = TURN.min_user_id;
      const hit = user_ids.find((u) => u > min_uid);
      if (hit !== undefined) {
        TURN.user_id = hit;
      } else {
        if (busy) TURN.seen_busy = true;
        if (!busy && !waiting_send && TURN.seen_busy) {
          TURN = null;
          if (try_activate_queued()) continue;
        }
        break;
      }
    }

    const turn_uid = TURN.user_id;
    const next_uid = user_ids.find((u) => u > turn_uid) ?? null;

    // enqueue any newly committed replies belonging to this turn in ascending ID order
    const replies: Array<[number, string]> = [];
    for (const [id, entry] of whole) {
      if (entry.kind === "reply" && id > turn_uid && (next_uid === null || id < next_uid) && !TURN.seen_replies.has(id)) {
        replies.push([id, entry.text]);
      }
    }
    replies.sort((a, b) => a[0] - b[0]);

    for (const [id, raw_text] of replies) {
      TURN.seen_replies.add(id);
      const norm = raw_text.replace(/\r\n?/g, "\n");
      const cache_key = agent + ":" + id + ":" + raw_text.length;
      const streamed_this = TURN.stream_cursor > 0 && norm.startsWith(TURN.stream_prefix);
      let cleaned: string;
      if (streamed_this) {
        if (ACTIVE !== null && ACTIVE.agent === agent && ACTIVE.streaming) {
          for (const slot of ACTIVE.slots) {
            if (slot.msg_id === null) {
              slot.msg_id = id;
              slot.cache_key = cache_key;
            }
          }
          if (ACTIVE.msg_id === null && ACTIVE.slots[ACTIVE.at]?.msg_id === id) {
            ACTIVE.msg_id = id;
            tts_bind(find_el(id));
          }
        }
        cleaned = Speech.extract_stream(norm, TURN.stream_cursor, true, TURN.stream_cue).text;
      } else {
        cleaned = Speech.clean(norm);
      }
      TURN.stream_cursor = 0;
      TURN.stream_cue = "";
      TURN.stream_prefix = "";
      if (cleaned !== "") {
        const s = ensure_stream_session(agent, id, find_el(id), on_change, on_error);
        const chunks = Speech.chunk(cleaned, FIRST_MAX, CHUNK_MAX, max_chars);
        for (const chunk of chunks) {
          s.slots.push({ msg_id: id, cache_key, text: chunk, weight: Math.max(1, chunk.length), blob: null, pending: null, done: false });
        }
        void pump(s);
      }
    }

    if (next_uid !== null) {
      // a subsequent user turn has started; close this turn's session and advance if queued
      if (ACTIVE !== null && ACTIVE.agent === agent && ACTIVE.streaming && !ACTIVE.closed) {
        ACTIVE.closed = true;
        void pump(ACTIVE);
      }
      TURN = null;
      if (try_activate_queued()) continue;
      break;
    }

    if (busy) {
      TURN.seen_busy = true;
    }

    // stream only from the active tail live reply
    const tail = live.length > 0 ? live[live.length - 1] : undefined;
    if (tail !== undefined && tail.kind === "reply") {
      const raw = tail.text.replace(/\r\n?/g, "\n");
      if (TURN.stream_cursor > 0 && !raw.startsWith(TURN.stream_prefix)) {
        TURN.stream_cursor = 0;
        TURN.stream_cue = "";
        TURN.stream_prefix = "";
      }
      const extracted = Speech.extract_stream(raw, TURN.stream_cursor, false, TURN.stream_cue);
      if (extracted.text !== "") {
        TURN.stream_cursor = extracted.next;
        TURN.stream_cue = extracted.cue;
        TURN.stream_prefix = raw.slice(0, extracted.next);
        const s = ensure_stream_session(agent, null, find_el(null), on_change, on_error);
        const chunks = Speech.chunk(extracted.text, FIRST_MAX, CHUNK_MAX, max_chars);
        for (const chunk of chunks) {
          s.slots.push({ msg_id: null, cache_key: null, text: chunk, weight: Math.max(1, chunk.length), blob: null, pending: null, done: false });
        }
        void pump(s);
      }
    }

    if (!busy && !waiting_send && (TURN.seen_busy || TURN.seen_replies.size > 0)) {
      if (ACTIVE !== null && ACTIVE.agent === agent && ACTIVE.streaming && !ACTIVE.closed) {
        ACTIVE.closed = true;
        void pump(ACTIVE);
      }
      TURN = null;
      if (try_activate_queued()) continue;
    }
    break;
  }
}
