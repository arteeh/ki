const RATE = 16000;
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
      const n = ins[0].length;
      const chs = ins.length;
      for (let i = 0; i < n; i++) {
        let s = ins[0][i];
        if (chs > 1) {
          for (let c = 1; c < chs; c++) s += ins[c][i];
          s /= chs;
        }
        this.buf[this.pos++] = s;
        if (this.pos === this.buf.length) this.flush();
      }
    }
    return true;
  }
}
registerProcessor("ki-mic", KiMic);
`;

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

function resample_fallback(samples: Float32Array, from: number, to: number, len: number): Float32Array {
  const out = new Float32Array(len);
  const ratio = from / to;
  if (ratio > 1) {
    for (let i = 0; i < len; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(samples.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j++) {
        sum += samples[j];
      }
      out[i] = sum / (end - start);
    }
  } else {
    for (let i = 0; i < len; i++) {
      const pos = i * ratio;
      const lo = Math.floor(pos);
      const hi = Math.min(samples.length - 1, lo + 1);
      const t = pos - lo;
      out[i] = samples[lo] * (1 - t) + samples[hi] * t;
    }
  }
  return out;
}

async function resample(samples: Float32Array, from: number, to: number): Promise<Float32Array> {
  if (from === to) {
    return samples;
  }
  const len = Math.max(1, Math.round(samples.length * to / from));
  try {
    const ctx = new OfflineAudioContext(1, len, to);
    const buf = ctx.createBuffer(1, samples.length, from);
    buf.getChannelData(0).set(samples);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.start(0);
    const rendered = await ctx.startRendering();
    return rendered.getChannelData(0);
  } catch {
    return resample_fallback(samples, from, to, len);
  }
}

function write_ascii(view: DataView, at: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(at + i, text.charCodeAt(i));
  }
}

function encode_wav(samples: Float32Array, rate: number): Blob {
  const bytes = samples.length * 2;
  const buf = new ArrayBuffer(44 + bytes);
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
  for (let i = 0; i < samples.length; i++) {
    const raw = samples[i];
    const s = Math.max(-1, Math.min(1, Number.isFinite(raw) ? raw : 0));
    view.setInt16(44 + i * 2, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
  }
  return new Blob([buf], { type: "audio/wav" });
}

async function build_wav(chunks: Float32Array[], rate: number): Promise<Blob | null> {
  let total = 0;
  for (const c of chunks) {
    total += c.length;
  }
  if (total === 0) {
    return null;
  }
  const mono = new Float32Array(total);
  let at = 0;
  for (const c of chunks) {
    mono.set(c, at);
    at += c.length;
  }
  return encode_wav(await resample(mono, rate, RATE), RATE);
}

export async function start(signal: AbortSignal, on_end: () => void): Promise<Recorder | null> {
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
  let stopped = false;

  const ended = () => {
    if (!stopped) {
      on_end();
    }
  };

  const teardown = () => {
    stopped = true;
    if (worklet !== null) {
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

  const on_abort = () => teardown();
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

    const chunks: Float32Array[] = [];
    let flushed: (() => void) | null = null;
    worklet = new AudioWorkletNode(audio, "ki-mic", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: "explicit",
    });
    worklet.port.onmessage = (ev: MessageEvent<unknown>) => {
      if (ev.data === null) {
        flushed?.();
        flushed = null;
      } else if (ev.data instanceof ArrayBuffer && ev.data.byteLength > 0) {
        chunks.push(new Float32Array(ev.data));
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
      return null;
    }

    signal.removeEventListener("abort", on_abort);
    const tracks = stream.getAudioTracks();
    if (tracks.length === 0 || tracks.every((t) => t.readyState === "ended")) {
      teardown();
      throw new Error("no mic");
    }
    for (const track of tracks) {
      track.addEventListener("ended", ended, { once: true });
    }
    const analyser = probe;
    const node = worklet;

    return {
      probe: analyser,
      cancel: teardown,
      stop: async () => {
        if (stopped) {
          return null;
        }
        stopped = true;
        const rate = audio.sampleRate;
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
        teardown();
        return build_wav(chunks, rate);
      },
    };
  } catch (err) {
    signal.removeEventListener("abort", on_abort);
    teardown();
    if (signal.aborted) {
      return null;
    }
    throw err;
  }
}
