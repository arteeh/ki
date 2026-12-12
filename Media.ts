import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { bytes_label, bytes_over, EBML_CLUSTER, EBML_ID, EBML_SEGMENT, EBML_TRACKS, ebml_is_webm, ebml_tracks_kind, ebml_vint, media_detect, WEBM_MAX_READ, WEBM_MAX_STEPS, type MediaInfo, type WebmResult } from "./View.ts";

const MEDIA_CHUNK = 256 * 1024;
const VINT_HEAD   = 12;

export type ReadMediaResult =
  | { ok: true; data: string; size: number }
  | { ok: false; reason: "oversized" | "budget" | "aborted" | "empty" | "unreadable"; error: string; size?: number };

export type ReadMediaOpts = {
  max_bytes?       : number;
  remaining_bytes? : number;
  total_budget?    : number;
  vendor?          : string;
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
    const who = opts.vendor ?? "provider";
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
