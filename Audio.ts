import type * as fs from "node:fs";
import { Application, createEncoder, Signal, type SampleRate } from "libopus-wasm";

const OPUS_RATES = new Set<number>([8000, 12000, 16000, 24000, 48000]);
const FRAME_MS = 20;
const GRANULE_STEP = 960;
const BITRATE = 32000;
const COMPLEXITY = 5;
const PACKETS_PER_PAGE = 50;
const MAX_SEGMENTS = 255;

// Split recordings longer than CHUNK_SECS + SLACK_SECS around each CHUNK_SECS
// boundary at the quietest RMS window within +/- WINDOW_SECS
const CHUNK_SECS = 600;
const SLACK_SECS = 60;
const WINDOW_SECS = 30;
const RMS_MS = 100;
const CONCURRENCY = 3;
const RETRY_MS = 500;
const SCAN_BYTES = 64 * 1024;
const HEADER_LIMIT = 64 * 1024;

type WavInfo = {
  rate    : SampleRate;
  channels: 1 | 2;
  offset  : number;
  frames  : number;
};

type Body = { fh: fs.promises.FileHandle; size: number };

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) {
      r = (r & 0x80000000) !== 0 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0;
    }
    table[i] = r >>> 0;
  }
  return table;
})();

function ogg_crc(page: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < page.length; i++) {
    crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ page[i]) & 0xff]) >>> 0;
  }
  return crc;
}

function ogg_page(packets: Uint8Array[], flags: number, granule: bigint, serial: number, seq: number): Uint8Array<ArrayBuffer> {
  const segments: number[] = [];
  let body_len = 0;
  for (const pkt of packets) {
    let left = pkt.length;
    while (left >= 255) {
      segments.push(255);
      left -= 255;
    }
    segments.push(left);
    body_len += pkt.length;
  }
  const head_len = 27 + segments.length;
  const page = new Uint8Array(head_len + body_len);
  const view = new DataView(page.buffer);
  page[0] = 0x4f; // O
  page[1] = 0x67; // g
  page[2] = 0x67; // g
  page[3] = 0x53; // S
  page[4] = 0;
  page[5] = flags;
  view.setBigInt64(6, granule, true);
  view.setUint32(14, serial >>> 0, true);
  view.setUint32(18, seq >>> 0, true);
  view.setUint32(22, 0, true);
  page[26] = segments.length;
  for (let i = 0; i < segments.length; i++) {
    page[27 + i] = segments[i];
  }
  let at = head_len;
  for (const pkt of packets) {
    page.set(pkt, at);
    at += pkt.length;
  }
  view.setUint32(22, ogg_crc(page), true);
  return page;
}

function opus_head(channels: 1 | 2, pre_skip: number, rate: number): Uint8Array {
  const buf = new Uint8Array(19);
  const view = new DataView(buf.buffer);
  buf.set(Buffer.from("OpusHead", "ascii"), 0);
  buf[8] = 1;
  buf[9] = channels;
  view.setUint16(10, pre_skip, true);
  view.setUint32(12, rate, true);
  view.setInt16(16, 0, true);
  buf[18] = 0;
  return buf;
}

function opus_tags(): Uint8Array {
  const vendor = Buffer.from("Ki", "utf8");
  const buf = new Uint8Array(8 + 4 + vendor.length + 4);
  const view = new DataView(buf.buffer);
  buf.set(Buffer.from("OpusTags", "ascii"), 0);
  view.setUint32(8, vendor.length, true);
  buf.set(vendor, 12);
  view.setUint32(12 + vendor.length, 0, true);
  return buf;
}

async function read_at(fh: fs.promises.FileHandle, at: number, n: number): Promise<Buffer<ArrayBuffer>> {
  const buf = Buffer.alloc(n);
  let total = 0;
  while (total < n) {
    const got = await fh.read(buf, total, n - total, at + total);
    if (got.bytesRead === 0) {
      break;
    }
    total += got.bytesRead;
  }
  return buf.subarray(0, total);
}

async function wav_info(body: Body): Promise<WavInfo | null> {
  if (body.size < 44) {
    return null;
  }
  const head = await read_at(body.fh, 0, Math.min(body.size, HEADER_LIMIT));
  if (head.length < 44 || head.toString("ascii", 0, 4) !== "RIFF" || head.toString("ascii", 8, 12) !== "WAVE") {
    return null;
  }
  let rate = 0;
  let channels = 0;
  let bits = 0;
  let format = 0;
  let offset = -1;
  let data_bytes = 0;
  let pos = 12;
  while (pos + 8 <= head.length) {
    const id = head.toString("ascii", pos, pos + 4);
    const len = head.readUInt32LE(pos + 4);
    const start = pos + 8;
    if (id === "fmt " && len >= 16 && start + 16 <= head.length) {
      format = head.readUInt16LE(start);
      channels = head.readUInt16LE(start + 2);
      rate = head.readUInt32LE(start + 4);
      bits = head.readUInt16LE(start + 14);
    } else if (id === "data") {
      offset = start;
      data_bytes = Math.min(len, Math.max(0, body.size - start));
      break;
    }
    pos = start + len + (len & 1);
  }
  if (offset < 0 || format !== 1 || bits !== 16 || (channels !== 1 && channels !== 2) || !OPUS_RATES.has(rate)) {
    return null;
  }
  const frame_bytes = channels * 2;
  return {
    rate    : rate as SampleRate,
    channels: channels,
    offset  : offset,
    frames  : Math.floor(data_bytes / frame_bytes),
  };
}

async function quietest_frame(fh: fs.promises.FileHandle, info: WavInfo, lo: number, hi: number, target: number): Promise<number> {
  const win_frames = Math.max(1, Math.round((info.rate * RMS_MS) / 1000));
  const frame_bytes = info.channels * 2;
  const stride = Math.max(1, Math.floor(SCAN_BYTES / (win_frames * frame_bytes))) * win_frames;
  let best = target;
  let best_energy = Infinity;
  let best_dist = Infinity;
  for (let at = lo; at < hi; at += stride) {
    const count = Math.min(stride, hi - at);
    const raw = await read_at(fh, info.offset + at * frame_bytes, count * frame_bytes);
    const got_frames = Math.floor(raw.length / frame_bytes);
    for (let f = 0; f + win_frames <= got_frames; f += win_frames) {
      let sum = 0;
      const base = f * frame_bytes;
      const samples = win_frames * info.channels;
      for (let s = 0; s < samples; s++) {
        const v = raw.readInt16LE(base + s * 2);
        sum += v * v;
      }
      const center = at + f + Math.floor(win_frames / 2);
      const dist = Math.abs(center - target);
      if (sum < best_energy || (sum === best_energy && dist < best_dist)) {
        best_energy = sum;
        best_dist = dist;
        best = center;
      }
    }
  }
  return best;
}

async function split_ranges(fh: fs.promises.FileHandle, info: WavInfo): Promise<Array<[number, number]>> {
  const chunk = CHUNK_SECS * info.rate;
  const max_single = (CHUNK_SECS + SLACK_SECS) * info.rate;
  const slack = SLACK_SECS * info.rate;
  const win = WINDOW_SECS * info.rate;
  const ranges: Array<[number, number]> = [];
  let cursor = 0;
  while (info.frames - cursor > max_single) {
    const target = cursor + chunk;
    const lo = Math.max(cursor + Math.floor(chunk / 2), target - win);
    const hi = Math.min(info.frames - slack, target + win);
    const cut = hi > lo ? await quietest_frame(fh, info, lo, hi, target) : target;
    ranges.push([cursor, cut]);
    cursor = cut;
  }
  ranges.push([cursor, info.frames]);
  return ranges;
}

async function encode_ogg(fh: fs.promises.FileHandle, info: WavInfo, start: number, end: number): Promise<Blob> {
  const frame_samples = (info.rate * FRAME_MS) / 1000;
  const frame_ints = frame_samples * info.channels;
  const frame_bytes = info.channels * 2;
  const total_frames = end - start;
  const enc = await createEncoder({
    sampleRate : info.rate,
    channels   : info.channels,
    application: Application.Voip,
    signal     : Signal.Voice,
    bitrate    : BITRATE,
    vbr        : true,
    complexity : COMPLEXITY,
  });
  try {
    const lookahead = enc.getLookahead();
    const pre_skip = Math.round((lookahead * 48000) / info.rate);
    const flush_frames = Math.max(1, Math.ceil(lookahead / frame_samples));
    const serial = (Math.random() * 0xffffffff) >>> 0;
    const pages: Uint8Array<ArrayBuffer>[] = [];
    let seq = 0;
    pages.push(ogg_page([opus_head(info.channels, pre_skip, info.rate)], 0x02, 0n, serial, seq++));
    pages.push(ogg_page([opus_tags()], 0x00, 0n, serial, seq++));

    let granule = 0n;
    const queued: Uint8Array[] = [];
    let queued_segs = 0;
    const flush_page = (eos: boolean, final_granule?: bigint): void => {
      if (queued.length === 0) {
        return;
      }
      pages.push(ogg_page(queued, eos ? 0x04 : 0x00, final_granule ?? granule, serial, seq++));
      queued.length = 0;
      queued_segs = 0;
    };
    const push_packet = (pkt: Uint8Array): void => {
      const segs = Math.floor(pkt.length / 255) + 1;
      if (queued.length > 0 && (queued.length >= PACKETS_PER_PAGE || queued_segs + segs > MAX_SEGMENTS)) {
        flush_page(false);
      }
      queued.push(pkt);
      queued_segs += segs;
      granule += BigInt(GRANULE_STEP);
    };

    const pcm = new Int16Array(frame_ints);
    const batch_frames = frame_samples * 50;
    let cursor = start;
    while (cursor < end) {
      const take = Math.min(batch_frames, end - cursor);
      const raw = await read_at(fh, info.offset + cursor * frame_bytes, take * frame_bytes);
      const got = Math.floor(raw.length / frame_bytes);
      if (got === 0) {
        break;
      }
      for (let at = 0; at < got; at += frame_samples) {
        const have = Math.min(frame_samples, got - at);
        const ints = have * info.channels;
        const base = at * frame_bytes;
        for (let i = 0; i < ints; i++) {
          pcm[i] = raw.readInt16LE(base + i * 2);
        }
        if (ints < frame_ints) {
          pcm.fill(0, ints);
        }
        push_packet(enc.encode(pcm, { frameSize: frame_samples }));
      }
      cursor += got;
    }

    pcm.fill(0);
    for (let k = 0; k < flush_frames; k++) {
      push_packet(enc.encode(pcm, { frameSize: frame_samples }));
    }
    const exact_granule = BigInt(pre_skip) + BigInt(Math.round((total_frames * 48000) / info.rate));
    flush_page(true, exact_granule);
    return new Blob(pages, { type: "audio/ogg" });
  } finally {
    enc.free();
  }
}

function retryable(err: unknown): boolean {
  return !(err instanceof Error && "retry" in err && (err as { retry?: unknown }).retry === false);
}

async function ask_once(blob: Blob, ask: (audio: Blob) => Promise<{ text: string | undefined }>): Promise<string> {
  try {
    return (await ask(blob)).text?.trim() ?? "";
  } catch (err) {
    if (!retryable(err)) {
      throw err;
    }
    await Bun.sleep(RETRY_MS);
    return (await ask(blob)).text?.trim() ?? "";
  }
}

export namespace Audio {

  export async function transcribe(body: Body, type: string, ask: (audio: Blob) => Promise<{ text: string | undefined }>): Promise<string> {
    if (body.size === 0) {
      return "";
    }
    const info = await wav_info(body);
    if (info === null) {
      const raw = await read_at(body.fh, 0, body.size);
      return (await ask(new Blob([raw], { type }))).text?.trim() ?? "";
    }
    if (info.frames === 0) {
      return "";
    }
    const ranges = await split_ranges(body.fh, info);
    if (ranges.length === 1) {
      const [a, b] = ranges[0];
      const ogg = await encode_ogg(body.fh, info, a, b);
      return await ask_once(ogg, ask);
    }
    const parts = new Array<string>(ranges.length).fill("");
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < ranges.length) {
        const k = next++;
        const [a, b] = ranges[k];
        const ogg = await encode_ogg(body.fh, info, a, b);
        parts[k] = await ask_once(ogg, ask);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ranges.length) }, worker));
    return parts.filter(Boolean).join(" ");
  }

}
