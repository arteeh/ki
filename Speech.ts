// Deterministic markdown/code-to-prose cleaner and chunker for TTS.

const CODE_CUE  = "I included a code snippet.";
const TABLE_CUE = "I included a table.";

function is_table_sep(line: string): boolean {
  const s = line.trim();
  return s.includes("|") && /^\|?(?:\s*:?-+:?\s*\|)+\s*(?::?-+:?\s*\|?)?$/.test(s);
}

function is_table_row(line: string): boolean {
  const s = line.trim();
  return s.includes("|") && s.replace(/[|\s:-]/g, "").length > 0;
}

function clean_url(raw: string): string {
  try {
    return new URL(raw).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function strip_md_links(s: string): string {
  let out = "";
  let i = 0;
  while (i < s.length) {
    const bang = s[i] === "!" && s[i + 1] === "[";
    if (bang || s[i] === "[") {
      const start = bang ? i + 2 : i + 1;
      const close = s.indexOf("]", start);
      if (close !== -1 && s[close + 1] === "(") {
        let j = close + 2;
        let depth = 1;
        while (j < s.length && depth > 0) {
          if (s[j] === "\\") {
            j += 2;
            continue;
          }
          if (s[j] === "(") depth++;
          else if (s[j] === ")") depth--;
          j++;
        }
        if (depth === 0) {
          const label = s.slice(start, close);
          out += bang ? label.trim() : label;
          i = j;
          continue;
        }
      }
    }
    out += s[i];
    i++;
  }
  return out;
}

function clean_line(line: string): string {
  let s = line;
  s = s.replace(/^\s*(?:>\s*)+/, "");
  s = s.replace(/^\s*#{1,6}\s+/, "");
  s = s.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "");
  s = strip_md_links(s);
  s = s.replace(/`([^`]+)`/g, "$1");
  s = s.replace(/<(https?:\/\/[^>\s]+)>/g, (_m, u: string) => clean_url(u));
  s = s.replace(/https?:\/\/[^\s<>)\]]+/g, (u) => clean_url(u.replace(/[.,;:!?]+$/, "")));
  s = s.replace(/<\/?[a-zA-Z][^>]*>/g, "");
  s = s.replace(/(\*\*|__|~~)(.*?)\1/g, "$2");
  s = s.replace(/(^|[\s(])(\*|_)([^*_\s][^*_]*?)\2(?=$|[\s.,;:!?)\]])/g, "$1$3");
  s = s.replace(/(?:~?\/[\w.-]+){3,}/g, (p) => p.split("/").pop() ?? p);
  s = s.replace(/[A-Za-z]:\\(?:[^\\\s]+\\){2,}([^\\\s]+)/g, "$1");
  s = s.replace(/[*_~`#>|]+/g, " ");
  return s.replace(/\s+/g, " ").trim();
}

function closing_fence(trimmed: string, ch: string, len: number): boolean {
  let n = 0;
  while (n < trimmed.length && trimmed[n] === ch) n++;
  return n >= len && trimmed.slice(n).trim() === "";
}

function find_boundary(text: string, min_len: number, max_len: number): number {
  const limit = Math.min(text.length, max_len);
  const para = text.indexOf("\n\n");
  if (para >= 20 && para <= limit) {
    return para + 2;
  }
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
  const sp = text.lastIndexOf(" ", max_len);
  return sp > 20 ? sp + 1 : max_len;
}

export namespace Speech {

  export function clean(raw: string): string {
    if (raw.trim() === "") {
      return "";
    }
    const lines = raw.replace(/\r\n?/g, "\n").split("\n");
    const out: string[] = [];
    let last_cue = "";

    const push_cue = (cue: string) => {
      if (last_cue !== cue) {
        out.push("", cue, "");
        last_cue = cue;
      }
    };

    for (let i = 0; i < lines.length; ) {
      const line = lines[i];
      const trimmed = line.trim();

      const fence = /^(`{3,}|~{3,})/.exec(trimmed);
      if (fence !== null) {
        const ch = fence[1][0];
        const len = fence[1].length;
        i += 1;
        while (i < lines.length && !closing_fence(lines[i].trim(), ch, len)) {
          i += 1;
        }
        if (i < lines.length) {
          i += 1;
        }
        push_cue(CODE_CUE);
        continue;
      }

      if (is_table_row(line) && i + 1 < lines.length && is_table_sep(lines[i + 1])) {
        i += 2;
        while (i < lines.length && is_table_row(lines[i])) {
          i += 1;
        }
        push_cue(TABLE_CUE);
        continue;
      }

      if (trimmed === "" || /^[-*_]{3,}\s*$/.test(trimmed)) {
        out.push("");
        i += 1;
        continue;
      }

      const cleaned = clean_line(line);
      if (cleaned !== "") {
        last_cue = "";
        out.push(cleaned);
      }
      i += 1;
    }

    return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  export function chunk(cleaned: string, first_max: number, chunk_max: number, limit: number): string[] {
    const cap = Math.max(40, Math.floor(limit));
    const out: string[] = [];
    let rest = cleaned.trim();
    while (rest !== "") {
      const max = Math.min(cap, out.length === 0 ? first_max : chunk_max);
      if (rest.length <= max) {
        out.push(rest);
        break;
      }
      const cut = find_boundary(rest, Math.min(40, Math.floor(max / 2)), max);
      if (cut <= 0) {
        const piece = rest.slice(0, max).trim();
        if (piece !== "") out.push(piece);
        rest = rest.slice(max).trim();
      } else {
        const piece = rest.slice(0, cut).trim();
        if (piece !== "") out.push(piece);
        rest = rest.slice(cut).trim();
      }
    }
    return out;
  }

}
