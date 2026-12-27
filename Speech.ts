// Deterministic markdown/code-to-prose cleaner and block-aware chunker for TTS.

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

// replace ![alt](url) and [text](url) while balancing nested parentheses in URLs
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
  // preserve <https://...> autolinks before stripping HTML tags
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

function has_unclosed_inline(s: string): boolean {
  const ticks = (s.match(/`/g) ?? []).length;
  if (ticks % 2 === 1) return true;
  const bold = (s.match(/\*\*/g) ?? []).length;
  if (bold % 2 === 1) return true;
  const under = (s.match(/__/g) ?? []).length;
  if (under % 2 === 1) return true;
  const strike = (s.match(/~~/g) ?? []).length;
  if (strike % 2 === 1) return true;
  let brackets = 0;
  let angles = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "[") brackets++;
    else if (s[i] === "]" && brackets > 0) brackets--;
    else if (s[i] === "<") angles++;
    else if (s[i] === ">" && angles > 0) angles--;
  }
  return brackets > 0 || angles > 0;
}

function find_boundary(text: string, min_len: number, max_len: number, allow_end: boolean): number {
  const limit = Math.min(text.length, max_len);
  const para = text.indexOf("\n\n");
  if (para >= 20 && para <= limit) {
    return para + 2;
  }
  let best = -1;
  const re = allow_end ? /[.!?…]["')\]»”’]?(?=\s|$)/g : /[.!?…]["')\]»”’]?(?=\s)/g;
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

  export function extract_stream(raw: string, from: number, final: boolean, prev_cue = ""): { text: string; next: number; cue: string } {
    const out: string[] = [];
    let pos = from;
    let last_cue = prev_cue;

    const push_cue = (cue: string) => {
      if (last_cue !== cue) {
        out.push("", cue, "");
        last_cue = cue;
      }
    };

    while (pos < raw.length) {
      const nl = raw.indexOf("\n", pos);
      const line_complete = nl !== -1;
      const line_end = line_complete ? nl + 1 : raw.length;
      const line = raw.slice(pos, line_complete ? nl : raw.length).replace(/\r$/, "");
      const trimmed = line.trim();

      // hold back a partial line that could still become a fence opener
      if (!line_complete && !final && /^[`~]{1,2}$/.test(trimmed)) {
        break;
      }

      const fence = /^(`{3,}|~{3,})/.exec(trimmed);
      if (fence !== null) {
        const ch = fence[1][0];
        const len = fence[1].length;
        let scan = line_end;
        let closed = false;
        while (scan < raw.length) {
          const snl = raw.indexOf("\n", scan);
          const s_complete = snl !== -1;
          const s_end = s_complete ? snl + 1 : raw.length;
          const s_line = raw.slice(scan, s_complete ? snl : raw.length).replace(/\r$/, "").trim();
          scan = s_end;
          if ((s_complete || final) && closing_fence(s_line, ch, len)) {
            closed = true;
            break;
          }
        }
        if (closed) {
          push_cue(CODE_CUE);
          pos = scan;
          continue;
        }
        if (final) {
          push_cue(CODE_CUE);
          pos = raw.length;
          break;
        }
        break;
      }

      if (is_table_row(line)) {
        if (!line_complete && !final) {
          break;
        }
        if (line_end >= raw.length) {
          if (!final) {
            break;
          }
        } else {
          const nl2 = raw.indexOf("\n", line_end);
          const next_raw = raw.slice(line_end, nl2 === -1 ? raw.length : nl2).replace(/\r$/, "");
          if (nl2 === -1 && !final && /^[\s|:-]*$/.test(next_raw)) {
            break;
          }
          if (is_table_sep(next_raw)) {
            let scan = nl2 === -1 ? raw.length : nl2 + 1;
            let incomplete = nl2 === -1 && !final;
            while (!incomplete && scan < raw.length) {
              const tnl = raw.indexOf("\n", scan);
              if (tnl === -1 && !final) {
                incomplete = true;
                break;
              }
              const t_line = raw.slice(scan, tnl === -1 ? raw.length : tnl).replace(/\r$/, "");
              if (is_table_row(t_line)) {
                scan = tnl === -1 ? raw.length : tnl + 1;
              } else {
                break;
              }
            }
            if (!final && (incomplete || scan >= raw.length)) {
              break;
            }
            push_cue(TABLE_CUE);
            pos = scan;
            continue;
          }
        }
      }

      if (/^[-*_]{3,}\s*$/.test(trimmed)) {
        if (!line_complete && !final) {
          break;
        }
        out.push("");
        pos = line_end;
        continue;
      }

      if (trimmed === "") {
        if (!line_complete && !final) {
          break;
        }
        out.push("");
        pos = line_end;
        continue;
      }

      if (line_complete || final) {
        const cleaned = clean_line(line);
        if (cleaned !== "") {
          last_cue = "";
          out.push(cleaned);
        }
        pos = line_end;
        continue;
      }

      // streaming incomplete prose line: emit only up to a settled sentence followed by whitespace
      if (trimmed.startsWith("|") || trimmed.startsWith("`") || trimmed.startsWith("~")) {
        break;
      }
      const cut = find_boundary(line, 40, line.length, false);
      if (cut > 0) {
        const prefix = line.slice(0, cut);
        if (!has_unclosed_inline(prefix)) {
          const cleaned = clean_line(prefix);
          if (cleaned !== "") {
            last_cue = "";
            out.push(cleaned);
          }
          let adv = cut;
          while (adv < line.length && line[adv] === " ") adv++;
          pos += adv;
        }
      }
      break;
    }

    const text = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    return { text, next: pos, cue: last_cue };
  }

  export function clean(raw: string): string {
    if (raw.trim() === "") {
      return "";
    }
    const norm = raw.replace(/\r\n?/g, "\n");
    return Speech.extract_stream(norm, 0, true).text;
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
      const cut = find_boundary(rest, Math.floor(max * 0.45), max, true);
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
