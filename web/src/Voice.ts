const RATE = 16000;
const MAX_SECS = 540;
const MAX_SAMPLES = RATE * MAX_SECS;
const FLUSH_MS = 150;

const WORKLET = `
class KiMic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.alive = true;
    this.buf = new Float32Array(2048);
    this.pos = 0;
    this.port.onmessage = (e) => {
      if (e.data === "stop") {
        this.alive = false;
        this.flush();
        this.port.postMessage(null);
      }
    };
  }
  flush() {
    if (this.pos > 0) {
      const chunk = this.buf.slice(0, this.pos);
      this.pos = 0;
      this.port.postMessage(chunk.buffer, [chunk.buffer]);
    }
  }
  process(inputs) {
    if (!this.alive) return false;
    const ins = inputs[0];
    if (ins && ins.length > 0 && ins[0].length > 0) {
      const ch = ins[0];
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.pos++] = ch[i];
        if (this.pos === this.buf.length) this.flush();
      }
    }
    return true;
  }
}
registerProcessor("ki-mic", KiMic);
`;

type Encoder = {
  push  : (chunk: Float32Array) => boolean;
  finish: () => Blob | null;
  clear : () => void;
};

export type Recorder = {
  probe : AnalyserNode;
  stop  : () => Promise<Blob | null>;
  cancel: () => void;
};

function make_context(rate?: number): AudioContext {
  if (rate !== undefined) {
    try {
      return new AudioContext({ sampleRate: rate });
    } catch {}
  }
  return new AudioContext();
}

async function load_worklet(audio: AudioContext): Promise<void> {
  const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
  try {
    await audio.audioWorklet.addModule(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function write_ascii(view: DataView, at: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(at + i, text.charCodeAt(i));
  }
}

function wav_header(samples: number, rate: number): ArrayBuffer {
  const bytes = samples * 2;
  const buf = new ArrayBuffer(44);
  const view = new DataView(buf);
  write_ascii(view, 0, "RIFF");
  view.setUint32(4, 36 + bytes, true);
  write_ascii(view, 8, "WAVE");
  write_ascii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write_ascii(view, 36, "data");
  view.setUint32(40, bytes, true);
  return buf;
}

function sample_i16(raw: number): number {
  const s = Math.max(-1, Math.min(1, Number.isFinite(raw) ? raw : 0));
  return s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
}

function pack_pcm(samples: ArrayLike<number>, count: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(count * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < count; i++) {
    view.setInt16(i * 2, sample_i16(samples[i]), true);
  }
  return bytes;
}

function make_encoder(from: number): Encoder {
  const pcm: Uint8Array<ArrayBuffer>[] = [];
  let out_count = 0;

  if (from === RATE) {
    return {
      push(chunk) {
        const room = MAX_SAMPLES - out_count;
        if (room <= 0) {
          return true;
        }
        const n = Math.min(chunk.length, room);
        if (n > 0) {
          pcm.push(pack_pcm(chunk, n));
          out_count += n;
        }
        return out_count >= MAX_SAMPLES;
      },
      finish() {
        const blob = out_count === 0 ? null : new Blob([wav_header(out_count, RATE), ...pcm], { type: "audio/wav" });
        pcm.length = 0;
        return blob;
      },
      clear() {
        pcm.length = 0;
      },
    };
  }

  let in_total = 0;
  const step = from / RATE;
  const fc = from > RATE ? 0.45 * (RATE / from) : 0.45;
  const half = Math.ceil(12 * Math.max(1, step));
  const two_pi_fc = 2 * Math.PI * fc;
  const pi_over_half = Math.PI / half;
  // pre-seed with `half` leading zeros so sample 0 starts at padded index `half`
  let buf = new Float32Array(half);
  let base = 0;

  const append = (extra: Float32Array): void => {
    const next = new Float32Array(buf.length + extra.length);
    next.set(buf, 0);
    next.set(extra, buf.length);
    buf = next;
  };

  const emit = (limit: number): void => {
    const max_end = base + buf.length - 1;
    const batch: number[] = [];
    while (out_count < limit) {
      const center = half + out_count * step;
      const hi = Math.floor(center + half);
      if (hi > max_end) {
        break;
      }
      const lo = Math.ceil(center - half);
      let acc = 0;
      let wsum = 0;
      for (let j = lo; j <= hi; j++) {
        const d = j - center;
        const x = two_pi_fc * d;
        const sinc = x === 0 ? 1 : Math.sin(x) / x;
        const c = Math.cos(pi_over_half * d);
        const win = 0.42 + 0.5 * c + 0.08 * (2 * c * c - 1);
        const w = sinc * win;
        acc += buf[j - base] * w;
        wsum += w;
      }
      batch.push(wsum === 0 ? 0 : acc / wsum);
      out_count++;
    }
    if (batch.length > 0) {
      pcm.push(pack_pcm(batch, batch.length));
    }
    const next_center = half + out_count * step;
    const next_lo = Math.ceil(next_center - half);
    const drop = Math.max(0, Math.min(buf.length, next_lo - base));
    if (drop > 0) {
      buf = buf.slice(drop);
      base += drop;
    }
  };

  return {
    push(chunk) {
      if (out_count >= MAX_SAMPLES) {
        return true;
      }
      if (chunk.length === 0) {
        return false;
      }
      in_total += chunk.length;
      append(chunk);
      emit(MAX_SAMPLES);
      return out_count >= MAX_SAMPLES;
    },
    finish() {
      if (in_total === 0) {
        pcm.length = 0;
        buf = new Float32Array(0);
        return null;
      }
      const target = Math.min(MAX_SAMPLES, Math.max(1, Math.round(in_total * RATE / from)));
      if (out_count < target) {
        append(new Float32Array(half));
        emit(target);
      }
      const blob = out_count === 0 ? null : new Blob([wav_header(out_count, RATE), ...pcm], { type: "audio/wav" });
      pcm.length = 0;
      buf = new Float32Array(0);
      return blob;
    },
    clear() {
      pcm.length = 0;
      buf = new Float32Array(0);
    },
  };
}

export async function start(signal: AbortSignal, on_end: (why: "ended" | "limit" | "error") => void): Promise<Recorder | null> {
  if (signal.aborted) {
    return null;
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === "undefined") {
    throw new Error("no mic");
  }
  // created inside the click gesture so Safari/iOS keeps it unlocked across getUserMedia
  let audio = make_context(RATE);
  if (audio.state === "suspended") {
    void audio.resume().catch(() => {});
  }
  let stream: MediaStream | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let probe: AnalyserNode | null = null;
  let worklet: AudioWorkletNode | null = null;
  let mute: GainNode | null = null;
  let encoder: Encoder | null = null;
  let stopped = false;
  let limited = false;

  const ended = () => {
    if (!stopped && !limited) {
      on_end("ended");
    }
  };

  const teardown = () => {
    stopped = true;
    if (worklet !== null) {
      worklet.onprocessorerror = null;
      worklet.port.onmessage = null;
      worklet.port.close();
      worklet.disconnect();
      worklet = null;
    }
    if (source !== null) {
      source.disconnect();
      source = null;
    }
    if (probe !== null) {
      probe.disconnect();
      probe = null;
    }
    if (mute !== null) {
      mute.disconnect();
      mute = null;
    }
    if (stream !== null) {
      for (const track of stream.getTracks()) {
        track.removeEventListener("ended", ended);
        track.stop();
      }
      stream = null;
    }
    if (audio.state !== "closed") {
      void audio.close().catch(() => {});
    }
  };

  const on_abort = () => {
    teardown();
    encoder?.clear();
  };
  signal.addEventListener("abort", on_abort, { once: true });

  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (signal.aborted) {
      teardown();
      return null;
    }

    try {
      source = audio.createMediaStreamSource(stream);
    } catch {
      // Firefox rejects a MediaStream whose hardware rate differs from a requested 16 kHz context
      if (audio.state !== "closed") {
        void audio.close().catch(() => {});
      }
      audio = make_context();
      source = audio.createMediaStreamSource(stream);
    }

    await load_worklet(audio);
    if (signal.aborted) {
      teardown();
      return null;
    }

    encoder = make_encoder(audio.sampleRate);
    let flushed: (() => void) | null = null;
    worklet = new AudioWorkletNode(audio, "ki-mic", {
      channelCount    : 1,
      channelCountMode: "explicit",
    });
    worklet.onprocessorerror = () => {
      if (stopped) {
        return;
      }
      teardown();
      encoder?.clear();
      on_end("error");
    };
    worklet.port.onmessage = (ev: MessageEvent<unknown>) => {
      if (ev.data === null) {
        flushed?.();
        flushed = null;
      } else if (!limited && ev.data instanceof ArrayBuffer && ev.data.byteLength > 0) {
        if (encoder?.push(new Float32Array(ev.data)) === true) {
          limited = true;
          if (!stopped) {
            on_end("limit");
          }
        }
      }
    };

    probe = audio.createAnalyser();
    // zero-gain sink so browsers pull worklet frames without mic echo
    mute = audio.createGain();
    mute.gain.value = 0;
    source.connect(probe);
    source.connect(worklet);
    worklet.connect(mute);
    mute.connect(audio.destination);

    if (audio.state === "suspended") {
      await audio.resume();
    }
    if (signal.aborted) {
      teardown();
      encoder.clear();
      return null;
    }
    if (stopped || stream === null) {
      teardown();
      encoder.clear();
      throw new Error("no mic");
    }

    signal.removeEventListener("abort", on_abort);
    const tracks = stream.getAudioTracks();
    if (tracks.length === 0 || tracks.every((t) => t.readyState === "ended")) {
      teardown();
      encoder.clear();
      throw new Error("no mic");
    }
    for (const track of tracks) {
      track.addEventListener("ended", ended, { once: true });
    }
    const analyser = probe;
    const node = worklet;
    const enc = encoder;

    return {
      probe : analyser,
      cancel: () => {
        teardown();
        enc.clear();
      },
      stop: async () => {
        if (stopped) {
          return null;
        }
        stopped = true;
        if (!limited) {
          await new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(timer);
              flushed = null;
              resolve();
            };
            const timer = setTimeout(done, FLUSH_MS);
            flushed = done;
            try {
              node.port.postMessage("stop");
            } catch {
              done();
            }
          });
        }
        teardown();
        return enc.finish();
      },
    };
  } catch (err) {
    signal.removeEventListener("abort", on_abort);
    teardown();
    encoder?.clear();
    if (signal.aborted) {
      return null;
    }
    throw err;
  }
}
