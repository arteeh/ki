import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { bytes_label, bytes_over, EBML_CLUSTER, EBML_ID, EBML_SEGMENT, EBML_TRACKS, ebml_is_webm, ebml_tracks_dims, ebml_tracks_kind, ebml_vint, media_detect, WEBM_MAX_READ, WEBM_MAX_STEPS, type Dims, type MediaInfo, type WebmResult } from "./View.ts";

const MEDIA_CHUNK = 256 * 1024;
const VINT_HEAD   = 12;

export type ReadMediaResult =
  | { ok: true; data: string; size: number }
  | { ok: false; reason: "oversized" | "budget" | "aborted" | "empty" | "unreadable"; error: string; size?: number };

export type ReadMediaOpts = {
  max_bytes?       : number;
  remaining_bytes? : number;
  total_budget?    : number;
  provider?        : string;
  signal?          : AbortSignal;
};

function open_flags(follow = false): number {
  return fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (follow ? 0 : (fs.constants.O_NOFOLLOW ?? 0));
}

export async function read_media_file(m: { path: string; name: string }, opts: ReadMediaOpts = {}): Promise<ReadMediaResult> {
  if (opts.signal?.aborted) {
    return { ok: false, reason: "aborted", error: m.name + ": stopped." };
  }
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(m.path, open_flags(false));
    const st = await fh.stat();
    if (!st.isFile()) {
      return { ok: false, reason: "unreadable", error: m.name + ": missing or unreadable media file." };
    }
    if (st.size <= 0) {
      return { ok: false, reason: "empty", error: m.name + ": empty media file." };
    }
    const who = opts.provider ?? "provider";
    if (opts.max_bytes !== undefined && st.size > opts.max_bytes) {
      return {
        ok     : false,
        reason : "oversized",
        size   : st.size,
        error  : m.name + " is " + bytes_over(st.size, opts.max_bytes) + ", over " + who + "'s " + bytes_label(opts.max_bytes) + " per-item limit.",
      };
    }
    if (opts.remaining_bytes !== undefined && st.size > opts.remaining_bytes) {
      const limit = opts.total_budget ?? opts.remaining_bytes;
      return {
        ok     : false,
        reason : "budget",
        size   : st.size,
        error  : m.name + " (" + bytes_label(st.size) + ") exceeds " + who + "'s " + bytes_label(limit) + " combined audio limit.",
      };
    }
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < buf.length) {
      if (opts.signal?.aborted) {
        return { ok: false, reason: "aborted", error: m.name + ": stopped." };
      }
      const want = Math.min(MEDIA_CHUNK, buf.length - offset);
      const { bytesRead } = await fh.read(buf, offset, want, null);
      if (bytesRead === 0) {
        break;
      }
      offset += bytesRead;
    }
    let total = offset;
    let extras: Buffer[] | null = null;
    if (offset === buf.length) {
      const tail = Buffer.allocUnsafe(MEDIA_CHUNK);
      for (;;) {
        if (opts.signal?.aborted) {
          return { ok: false, reason: "aborted", error: m.name + ": stopped." };
        }
        const { bytesRead } = await fh.read(tail, 0, tail.length, null);
        if (bytesRead === 0) {
          break;
        }
        total += bytesRead;
        if (opts.max_bytes !== undefined && total > opts.max_bytes) {
          return {
            ok     : false,
            reason : "oversized",
            size   : total,
            error  : m.name + " is over " + who + "'s " + bytes_label(opts.max_bytes) + " per-item limit.",
          };
        }
        if (opts.remaining_bytes !== undefined && total > opts.remaining_bytes) {
          const limit = opts.total_budget ?? opts.remaining_bytes;
          return {
            ok     : false,
            reason : "budget",
            size   : total,
            error  : m.name + " exceeds " + who + "'s " + bytes_label(limit) + " combined audio limit.",
          };
        }
        extras ??= [buf];
        extras.push(Buffer.from(tail.subarray(0, bytesRead)));
      }
    }
    if (total === 0) {
      return { ok: false, reason: "empty", error: m.name + ": empty media file." };
    }
    const raw = extras !== null ? Buffer.concat(extras, total) : total === buf.length ? buf : buf.subarray(0, total);
    return { ok: true, data: raw.toString("base64"), size: total };
  } catch {
    return { ok: false, reason: "unreadable", error: m.name + ": missing or unreadable media file." };
  } finally {
    await fh?.close().catch(() => {});
  }
}

export function webm_file(file: string, opts?: { follow?: boolean; head?: Uint8Array }): WebmResult | "unreadable" {
  let fd: number | null = null;
  try {
    const handle = fs.openSync(file, open_flags(opts?.follow === true));
    fd = handle;
    const st = fs.fstatSync(handle);
    if (!st.isFile()) {
      return "unreadable";
    }
    const file_size = st.size;
    if (file_size <= 0) {
      return "not-webm";
    }
    const initial = opts?.head;
    let bytes_read = 0;
    const peek = (offset: number, len: number): Uint8Array | null => {
      if (offset < 0 || offset >= file_size || len <= 0) {
        return null;
      }
      const clamped = Math.min(len, file_size - offset);
      if (initial !== undefined && offset + clamped <= initial.length) {
        return initial.subarray(offset, offset + clamped);
      }
      const want = Math.min(clamped, WEBM_MAX_READ - bytes_read);
      if (want <= 0) {
        return null;
      }
      const buf = Buffer.allocUnsafe(want);
      let got = 0;
      while (got < want) {
        const n = fs.readSync(handle, buf, got, want - got, offset + got);
        if (n === 0) {
          break;
        }
        got += n;
      }
      bytes_read += got;
      return got === 0 ? null : buf.subarray(0, got);
    };

    const lead = peek(0, VINT_HEAD);
    if (lead === null) {
      return "not-webm";
    }
    const ebml_id = ebml_vint(lead, 0, lead.length, true);
    const ebml_size = ebml_id === null || ebml_id.value !== EBML_ID ? null : ebml_vint(lead, ebml_id.next, lead.length, false);
    if (ebml_id === null || ebml_size === null || ebml_size.unknown) {
      return "not-webm";
    }
    const ebml_end = ebml_size.next + ebml_size.value;
    if (!Number.isSafeInteger(ebml_end) || ebml_end > file_size || ebml_end > WEBM_MAX_READ) {
      return "not-webm";
    }
    const hdr_buf = peek(0, ebml_end);
    if (hdr_buf === null || hdr_buf.length < ebml_end || !ebml_is_webm(hdr_buf).ok) {
      return "not-webm";
    }

    let pos = ebml_end;
    let seg_end = -1;
    let steps = 0;
    while (pos < file_size && steps < WEBM_MAX_STEPS) {
      steps += 1;
      const chunk = peek(pos, VINT_HEAD);
      if (chunk === null) {
        return "unknown";
      }
      const id = ebml_vint(chunk, 0, chunk.length, true);
      const size = id === null ? null : ebml_vint(chunk, id.next, chunk.length, false);
      if (id === null || size === null) {
        return "unknown";
      }
      if (id.value === EBML_SEGMENT) {
        const seg_start = pos + size.next;
        seg_end = size.unknown ? file_size : Math.min(file_size, seg_start + size.value);
        pos = seg_start;
        break;
      }
      if (size.unknown) {
        return "unknown";
      }
      const next = pos + size.next + size.value;
      if (!Number.isSafeInteger(next) || next <= pos) {
        return "unknown";
      }
      pos = next;
    }
    if (seg_end < 0) {
      return "unknown";
    }

    while (pos < seg_end && steps < WEBM_MAX_STEPS) {
      steps += 1;
      const chunk = peek(pos, Math.min(VINT_HEAD, seg_end - pos));
      if (chunk === null) {
        return "unknown";
      }
      const id = ebml_vint(chunk, 0, chunk.length, true);
      const size = id === null ? null : ebml_vint(chunk, id.next, chunk.length, false);
      if (id === null || size === null) {
        return "unknown";
      }
      if (id.value === EBML_TRACKS) {
        const data_pos = pos + size.next;
        const complete = !size.unknown && data_pos + size.value <= seg_end;
        const tracks_len = size.unknown ? seg_end - data_pos : Math.min(seg_end - data_pos, size.value);
        if (tracks_len <= 0) {
          return "unknown";
        }
        const raw = peek(data_pos, tracks_len);
        if (raw === null) {
          return "unknown";
        }
        return ebml_tracks_kind(raw, 0, raw.length, complete && raw.length === tracks_len);
      }
      if (id.value === EBML_CLUSTER || size.unknown) {
        return "unknown";
      }
      const next = pos + size.next + size.value;
      if (!Number.isSafeInteger(next) || next <= pos) {
        return "unknown";
      }
      pos = next;
    }
    return "unknown";
  } catch {
    return "unreadable";
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function detect_media_file(file: string, head: Uint8Array, opts?: { follow?: boolean }): MediaInfo | null {
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
    const kind = webm_file(file, { follow: opts?.follow, head });
    if (kind === "not-webm" || kind === "unreadable") {
      return null;
    }
    return kind === "audio" ? { kind: "audio", type: "audio/webm", ext: "webm" } : { kind: "video", type: "video/webm", ext: "webm" };
  }
  return media_detect(head, file);
}

const DIMS_CACHE = new Map<string, Dims | null>();
const DIMS_MAX   = 4096;
const PROBE_READ = 256 * 1024;
const PROBE_HEAD = 4096;
const MP4_TOP    = new Set(["ftyp", "moov", "mdat", "wide", "free", "skip", "pnot", "uuid"]);
const SVG_UNITS: Record<string, number> = { "": 1, px: 1, pt: 96 / 72, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4 };

type Peek = (offset: number, len: number) => Uint8Array | null;

function dims_ok(w: number, h: number): Dims | null {
  if (!Number.isFinite(w) || !Number.isFinite(h)) {
    return null;
  }
  const rw = Math.round(w);
  const rh = Math.round(h);
  return rw >= 1 && rh >= 1 && rw <= 65535 && rh <= 65535 ? [rw, rh] : null;
}

function u16be(b: Uint8Array, i: number): number { return (b[i] << 8) | b[i + 1]; }
function u16le(b: Uint8Array, i: number): number { return b[i] | (b[i + 1] << 8); }
function u32be(b: Uint8Array, i: number): number { return (b[i] * 0x1000000) + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]); }
function i32be(b: Uint8Array, i: number): number { return (b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]; }
function u32le(b: Uint8Array, i: number): number { return b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] * 0x1000000); }
function fourcc(b: Uint8Array, i: number): string { return String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]); }

function png_dims(b: Uint8Array): Dims | null {
  if (b.length < 24 || fourcc(b, 12) !== "IHDR") {
    return null;
  }
  return dims_ok(u32be(b, 16), u32be(b, 20));
}

function gif_dims(b: Uint8Array): Dims | null {
  if (b.length < 10) {
    return null;
  }
  const sig = String.fromCharCode(...b.subarray(0, 6));
  return sig === "GIF87a" || sig === "GIF89a" ? dims_ok(u16le(b, 6), u16le(b, 8)) : null;
}

function webp_dims(b: Uint8Array): Dims | null {
  if (b.length < 30 || fourcc(b, 0) !== "RIFF" || fourcc(b, 8) !== "WEBP") {
    return null;
  }
  const chunk = fourcc(b, 12);
  if (chunk === "VP8 ") {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) {
      return null;
    }
    return dims_ok(u16le(b, 26) & 0x3fff, u16le(b, 28) & 0x3fff);
  }
  if (chunk === "VP8L") {
    if (b[20] !== 0x2f) {
      return null;
    }
    const bits = u32le(b, 21);
    return dims_ok((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  if (chunk === "VP8X") {
    const w = (b[24] | (b[25] << 8) | (b[26] << 16)) + 1;
    const h = (b[27] | (b[28] << 8) | (b[29] << 16)) + 1;
    return dims_ok(w, h);
  }
  return null;
}

function exif_orientation(b: Uint8Array): number {
  if (b.length < 14 || b[0] !== 0x45 || b[1] !== 0x78 || b[2] !== 0x69 || b[3] !== 0x66 || b[4] !== 0 || b[5] !== 0) {
    return 0;
  }
  const tiff = 6;
  const le = b[tiff] === 0x49 && b[tiff + 1] === 0x49;
  const be = b[tiff] === 0x4d && b[tiff + 1] === 0x4d;
  if (!le && !be) {
    return 0;
  }
  const r16 = (i: number) => (le ? u16le(b, i) : u16be(b, i));
  const r32 = (i: number) => (le ? u32le(b, i) : u32be(b, i));
  if (r16(tiff + 2) !== 42) {
    return 0;
  }
  const ifd0 = tiff + r32(tiff + 4);
  if (ifd0 < tiff || ifd0 + 2 > b.length) {
    return 0;
  }
  const count = Math.min(r16(ifd0), 256);
  for (let k = 0; k < count; k++) {
    const e = ifd0 + 2 + k * 12;
    if (e + 12 > b.length) {
      break;
    }
    if (r16(e) === 0x0112 && r16(e + 2) === 3 && r32(e + 4) === 1) {
      return r16(e + 8);
    }
  }
  return 0;
}

function jpeg_dims(peek: Peek, file_size: number): Dims | null {
  let pos = 2;
  let w = 0;
  let h = 0;
  let orient = 0;
  for (let steps = 0; pos < file_size && steps < 128; steps++) {
    const hdr = peek(pos, 4);
    if (hdr === null || hdr.length < 2 || hdr[0] !== 0xff) {
      break;
    }
    let m = hdr[1];
    let p = pos + 2;
    while (m === 0xff && p < file_size) {
      const fill = peek(p, Math.min(4096, file_size - p));
      if (fill === null) {
        return dims_ok(orient >= 5 && orient <= 8 ? h : w, orient >= 5 && orient <= 8 ? w : h);
      }
      let k = 0;
      while (k < fill.length && fill[k] === 0xff) {
        k += 1;
      }
      if (k < fill.length) {
        m = fill[k];
        p += k + 1;
        break;
      }
      p += fill.length;
    }
    if (m === 0xff || m === 0xd9 || m === 0xda) {
      break;
    }
    if (m === 0x00 || m === 0x01 || (m >= 0xd0 && m <= 0xd8)) {
      pos = p;
      continue;
    }
    const len_b = peek(p, 2);
    if (len_b === null || len_b.length < 2) {
      break;
    }
    const seg_len = u16be(len_b, 0);
    if (seg_len < 2 || p + seg_len > file_size) {
      break;
    }
    if (m === 0xe1 && orient === 0 && seg_len > 16) {
      const app1 = peek(p + 2, Math.min(seg_len - 2, 65536));
      if (app1 !== null) {
        orient = exif_orientation(app1);
      }
    } else if ((m >= 0xc0 && m <= 0xc3) || (m >= 0xc5 && m <= 0xc7) || (m >= 0xc9 && m <= 0xcb) || (m >= 0xcd && m <= 0xcf)) {
      if (seg_len >= 9) {
        const sof = peek(p + 2, 7);
        if (sof !== null && sof.length >= 7) {
          h = u16be(sof, 1);
          w = u16be(sof, 3);
        }
      }
    }
    if (w > 0 && h > 0 && orient !== 0) {
      break;
    }
    pos = p + seg_len;
  }
  return orient >= 5 && orient <= 8 ? dims_ok(h, w) : dims_ok(w, h);
}

function svg_len(raw: string | undefined): number | null {
  if (raw === undefined) {
    return null;
  }
  const m = /^\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*([a-z%]*)\s*$/i.exec(raw);
  if (m === null) {
    return null;
  }
  const unit = SVG_UNITS[m[2].toLowerCase()];
  if (unit === undefined) {
    return null;
  }
  const n = Number(m[1]) * unit;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function svg_dims(peek: Peek, file_size: number): Dims | null {
  const raw = peek(0, Math.min(file_size, 16384));
  if (raw === null) {
    return null;
  }
  const text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8")
    .replace(/^\ufeff/, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!DOCTYPE[\s\S]*?>/gi, "");
  const tag = /<svg\b([^>]*)>/i.exec(text)?.[1];
  if (tag === undefined) {
    return null;
  }
  const attr = (name: string) => new RegExp(`(?:^|[\\s])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag);
  const w_m = attr("width");
  const h_m = attr("height");
  const vb_m = attr("viewBox");
  const w = svg_len(w_m?.[1] ?? w_m?.[2]);
  const h = svg_len(h_m?.[1] ?? h_m?.[2]);
  if (w !== null && h !== null) {
    return dims_ok(w, h);
  }
  const vb_raw = vb_m?.[1] ?? vb_m?.[2];
  if (vb_raw !== undefined) {
    const nums = vb_raw.trim().split(/[\s,]+/).map(Number);
    if (nums.length === 4 && nums.every(Number.isFinite) && nums[2] > 0 && nums[3] > 0) {
      if (w !== null) {
        return dims_ok(w, w * nums[3] / nums[2]);
      }
      if (h !== null) {
        return dims_ok(h * nums[2] / nums[3], h);
      }
      return dims_ok(nums[2], nums[3]);
    }
  }
  return null;
}

type Box = { type: string; data: number; end: number };

function mp4_box(peek: Peek, pos: number, limit: number): Box | null {
  if (pos + 8 > limit) {
    return null;
  }
  const hdr = peek(pos, 8);
  if (hdr === null || hdr.length < 8) {
    return null;
  }
  let size = u32be(hdr, 0);
  const type = fourcc(hdr, 4);
  let header_len = 8;
  if (size === 1) {
    if (pos + 16 > limit) {
      return null;
    }
    const ext = peek(pos + 8, 8);
    if (ext === null || ext.length < 8) {
      return null;
    }
    size = u32be(ext, 0) * 0x100000000 + u32be(ext, 4);
    header_len = 16;
  } else if (size === 0) {
    size = limit - pos;
  }
  if (!Number.isSafeInteger(size) || size < header_len || pos + size > limit) {
    return null;
  }
  return { type, data: pos + header_len, end: pos + size };
}

function mp4_tkhd_dims(peek: Peek, box: Box): Dims | null {
  const len = Math.min(box.end - box.data, 96);
  const b = peek(box.data, len);
  if (b === null || b.length < 84) {
    return null;
  }
  const ver = b[0];
  const p = ver === 1 ? 36 : ver === 0 ? 24 : -1;
  if (p < 0 || b.length < p + 60) {
    return null;
  }
  const a = i32be(b, p + 16);
  const mb = i32be(b, p + 20);
  const c = i32be(b, p + 28);
  const d = i32be(b, p + 32);
  const w = u32be(b, p + 52) / 65536;
  const h = u32be(b, p + 56) / 65536;
  const rot = Math.abs(mb) > Math.abs(a) && Math.abs(c) > Math.abs(d);
  return rot ? dims_ok(h, w) : dims_ok(w, h);
}

function mp4_mdia_video(peek: Peek, mdia: Box): boolean {
  let pos = mdia.data;
  for (let steps = 0; pos < mdia.end && steps < 64; steps++) {
    const box = mp4_box(peek, pos, mdia.end);
    if (box === null) {
      break;
    }
    if (box.type === "hdlr") {
      if (box.end - box.data < 12) {
        return false;
      }
      const h = peek(box.data, 12);
      return h !== null && h.length >= 12 && fourcc(h, 8) === "vide";
    }
    pos = box.end;
  }
  return false;
}

function mp4_dims(peek: Peek, file_size: number): Dims | null {
  let pos = 0;
  let moov: Box | null = null;
  for (let steps = 0; pos < file_size && steps < 128; steps++) {
    const box = mp4_box(peek, pos, file_size);
    if (box === null) {
      break;
    }
    if (box.type === "moov") {
      moov = box;
      break;
    }
    pos = box.end;
  }
  if (moov === null) {
    return null;
  }
  let fallback: Dims | null = null;
  let mpos = moov.data;
  for (let steps = 0; mpos < moov.end && steps < 128; steps++) {
    const child = mp4_box(peek, mpos, moov.end);
    if (child === null) {
      break;
    }
    if (child.type === "trak") {
      let tpos = child.data;
      let dims: Dims | null = null;
      let is_video = false;
      for (let tsteps = 0; tpos < child.end && tsteps < 64; tsteps++) {
        const sub = mp4_box(peek, tpos, child.end);
        if (sub === null) {
          break;
        }
        if (sub.type === "tkhd") {
          dims = mp4_tkhd_dims(peek, sub);
        } else if (sub.type === "mdia") {
          is_video = mp4_mdia_video(peek, sub);
        }
        tpos = sub.end;
      }
      if (dims !== null) {
        if (is_video) {
          return dims;
        }
        fallback ??= dims;
      }
    }
    mpos = child.end;
  }
  return fallback;
}

function webm_dims(peek: Peek, file_size: number): Dims | null {
  const lead = peek(0, VINT_HEAD);
  if (lead === null) {
    return null;
  }
  const ebml_id = ebml_vint(lead, 0, lead.length, true);
  const ebml_size = ebml_id === null || ebml_id.value !== EBML_ID ? null : ebml_vint(lead, ebml_id.next, lead.length, false);
  if (ebml_id === null || ebml_size === null || ebml_size.unknown) {
    return null;
  }
  const ebml_end = ebml_size.next + ebml_size.value;
  if (!Number.isSafeInteger(ebml_end) || ebml_end > file_size || ebml_end > WEBM_MAX_READ) {
    return null;
  }
  const hdr_buf = peek(0, ebml_end);
  if (hdr_buf === null || hdr_buf.length < ebml_end || !ebml_is_webm(hdr_buf).ok) {
    return null;
  }
  let pos = ebml_end;
  let seg_end = -1;
  let steps = 0;
  while (pos < file_size && steps < WEBM_MAX_STEPS) {
    steps += 1;
    const chunk = peek(pos, VINT_HEAD);
    if (chunk === null) {
      return null;
    }
    const id = ebml_vint(chunk, 0, chunk.length, true);
    const size = id === null ? null : ebml_vint(chunk, id.next, chunk.length, false);
    if (id === null || size === null) {
      return null;
    }
    if (id.value === EBML_SEGMENT) {
      const seg_start = pos + size.next;
      seg_end = size.unknown ? file_size : Math.min(file_size, seg_start + size.value);
      pos = seg_start;
      break;
    }
    if (size.unknown) {
      return null;
    }
    const next = pos + size.next + size.value;
    if (!Number.isSafeInteger(next) || next <= pos) {
      return null;
    }
    pos = next;
  }
  if (seg_end < 0) {
    return null;
  }
  while (pos < seg_end && steps < WEBM_MAX_STEPS) {
    steps += 1;
    const chunk = peek(pos, Math.min(VINT_HEAD, seg_end - pos));
    if (chunk === null) {
      return null;
    }
    const id = ebml_vint(chunk, 0, chunk.length, true);
    const size = id === null ? null : ebml_vint(chunk, id.next, chunk.length, false);
    if (id === null || size === null) {
      return null;
    }
    if (id.value === EBML_TRACKS) {
      const data_pos = pos + size.next;
      const tracks_len = size.unknown ? Math.min(seg_end - data_pos, WEBM_MAX_READ) : Math.min(seg_end - data_pos, size.value, WEBM_MAX_READ);
      if (tracks_len <= 0) {
        return null;
      }
      const raw = peek(data_pos, tracks_len);
      const d = raw === null ? null : ebml_tracks_dims(raw, 0, raw.length);
      return d === null ? null : dims_ok(d[0], d[1]);
    }
    if (id.value === EBML_CLUSTER || size.unknown) {
      return null;
    }
    const next = pos + size.next + size.value;
    if (!Number.isSafeInteger(next) || next <= pos) {
      return null;
    }
    pos = next;
  }
  return null;
}

function mpeg_dims(peek: Peek, file_size: number): Dims | null {
  const b = peek(0, Math.min(file_size, 65536));
  if (b === null || b.length < 8) {
    return null;
  }
  for (let i = 0; i <= b.length - 8; i++) {
    if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1 && b[i + 3] === 0xb3) {
      const w = (b[i + 4] << 4) | (b[i + 5] >>> 4);
      const h = ((b[i + 5] & 0x0f) << 8) | b[i + 6];
      const ar = b[i + 7] >>> 4;
      const fr = b[i + 7] & 0x0f;
      if (ar >= 1 && ar <= 14 && fr >= 1 && fr <= 8) {
        const d = dims_ok(w, h);
        if (d !== null) {
          return d;
        }
      }
    }
  }
  return null;
}

function probe_dims(file: string): Dims | null {
  let fd: number | null = null;
  try {
    const handle = fs.openSync(file, open_flags(false));
    fd = handle;
    const st = fs.fstatSync(handle);
    if (!st.isFile() || st.size <= 0) {
      return null;
    }
    const file_size = st.size;
    let initial: Buffer | null = null;
    let bytes_read = 0;
    const peek: Peek = (offset, len) => {
      if (offset < 0 || offset >= file_size || len <= 0) {
        return null;
      }
      const clamped = Math.min(len, file_size - offset);
      if (initial !== null && offset + clamped <= initial.length) {
        return initial.subarray(offset, offset + clamped);
      }
      const want = Math.min(clamped, PROBE_READ - bytes_read);
      if (want <= 0) {
        return null;
      }
      const buf = Buffer.allocUnsafe(want);
      let got = 0;
      while (got < want) {
        const n = fs.readSync(handle, buf, got, want - got, offset + got);
        if (n === 0) {
          break;
        }
        got += n;
      }
      bytes_read += got;
      return got === 0 ? null : buf.subarray(0, got);
    };
    const first = peek(0, Math.min(file_size, PROBE_HEAD));
    if (first === null || first.length < 4) {
      return null;
    }
    initial = Buffer.from(first.buffer, first.byteOffset, first.byteLength);
    if (first.length >= 8 && first[0] === 0x89 && first[1] === 0x50 && first[2] === 0x4e && first[3] === 0x47 && first[4] === 0x0d && first[5] === 0x0a && first[6] === 0x1a && first[7] === 0x0a) {
      return png_dims(first);
    }
    if (first[0] === 0xff && first[1] === 0xd8) {
      return jpeg_dims(peek, file_size);
    }
    if (first[0] === 0x47 && first[1] === 0x49 && first[2] === 0x46 && first[3] === 0x38) {
      return gif_dims(first);
    }
    if (first.length >= 12 && fourcc(first, 0) === "RIFF" && fourcc(first, 8) === "WEBP") {
      return webp_dims(first);
    }
    if (first[0] === 0x1a && first[1] === 0x45 && first[2] === 0xdf && first[3] === 0xa3) {
      return webm_dims(peek, file_size);
    }
    if (first.length >= 8 && MP4_TOP.has(fourcc(first, 4))) {
      return mp4_dims(peek, file_size);
    }
    const lower = file.toLowerCase();
    if (lower.endsWith(".svg") || first[0] === 0x3c || first[0] === 0x20 || first[0] === 0x09 || first[0] === 0x0a || first[0] === 0x0d || (first[0] === 0xef && first[1] === 0xbb && first[2] === 0xbf)) {
      const d = svg_dims(peek, file_size);
      if (d !== null) {
        return d;
      }
    }
    if (lower.endsWith(".mpg") || lower.endsWith(".mpeg") || (first[0] === 0 && first[1] === 0 && first[2] === 1)) {
      return mpeg_dims(peek, file_size);
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function media_dims(file: string): Dims | null {
  if (file === "") {
    return null;
  }
  if (DIMS_CACHE.has(file)) {
    const hit = DIMS_CACHE.get(file) ?? null;
    DIMS_CACHE.delete(file);
    DIMS_CACHE.set(file, hit);
    return hit;
  }
  const dims = probe_dims(file);
  DIMS_CACHE.set(file, dims);
  if (DIMS_CACHE.size > DIMS_MAX) {
    const oldest = DIMS_CACHE.keys().next().value;
    if (oldest !== undefined) {
      DIMS_CACHE.delete(oldest);
    }
  }
  return dims;
}
