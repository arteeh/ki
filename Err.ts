export function err_why(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function err_stack(err: unknown): string {
  return err instanceof Error ? err.stack ?? String(err) : String(err);
}

export function err_code(err: unknown): string | undefined {
  return err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : undefined;
}

export function err_redact(text: string, keys: readonly string[] = [], max = 500): string {
  let out = text;
  const sorted = [...new Set(keys.filter((k) => k !== ""))].sort((a, b) => b.length - a.length);
  for (const key of sorted) {
    out = out.replaceAll(key, "[redacted]");
    const enc = encodeURIComponent(key);
    if (enc !== key) {
      out = out.replaceAll(enc, "[redacted]");
    }
  }
  out = out.replace(/\b(Bearer\s+)[^\s"',;}\]]+/gi, "$1[redacted]");
  out = out.replace(/\bsk-(?:or-v\d+-|proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g, "[redacted]");
  if (max > 0 && out.length > max) {
    out = out.slice(0, max).trimEnd() + "…";
  }
  return out;
}

export async function read_bytes(stream: ReadableStream<Uint8Array> | null, content_length: string | null, max: number): Promise<Uint8Array | null> {
  if (content_length !== null) {
    const cl = Number(content_length);
    if (Number.isFinite(cl) && cl > max) {
      await stream?.cancel().catch(() => {});
      return null;
    }
  }
  if (stream === null) {
    return new Uint8Array(0);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}
