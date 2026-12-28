// Deterministic markdown/code-to-prose cleaner and chunker for TTS.

const CODE_CUE  = "I included a code snippet.";
const TABLE_CUE = "I included a table.";

const URL_RE = /^(?:https?:\/\/|file:\/\/|mailto:|www\.)/i;
const BARE_URL_RE = /(?:https?:\/\/|file:\/\/|mailto:)[^\s<>)\]]+/gi;
const AUTOLINK_RE = /<(?:https?:\/\/|file:\/\/|mailto:)[^>\s]+>/gi;
const REF_DEF_RE = /^\s*\[[^\]]+\]:\s*(?:<[^>]+>|(?:https?:\/\/|file:\/\/|mailto:|\/|\.{1,2}\/|#)\S*)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*$/i;

function is_table_sep(line: string): boolean {
  const s = line.trim();
  return s.includes("|") && /^\|?(?:\s*:?-+:?\s*\|)+\s*(?::?-+:?\s*\|?)?$/.test(s);
}

function is_table_row(line: string): boolean {
  const s = line.trim();
  return s.includes("|") && s.replace(/[|\s:-]/g, "").length > 0;
}

function is_sha(s: string): boolean {
  return /^[0-9a-f]{7,40}$/.test(s) && /[0-9]/.test(s) && /[a-f]/.test(s);
}

// Find matching `]` for `[` at `open`, balancing nested brackets and skipping inline code.
function match_bracket(s: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < s.length) {
    if (s[i] === "\\") {
      i += 2;
      continue;
    }
    if (s[i] === "`") {
      let ticks = 0;
      while (i + ticks < s.length && s[i + ticks] === "`") ticks++;
      const end = s.indexOf("`".repeat(ticks), i + ticks);
      if (end !== -1) {
        i = end + ticks;
        continue;
      }
    }
    if (s[i] === "[") depth++;
    else if (s[i] === "]") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

// Find matching `)` for `(` at `open`, balancing nested parentheses.
function match_paren(s: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < s.length) {
    if (s[i] === "\\") {
      i += 2;
      continue;
    }
    if (s[i] === "(") depth++;
    else if (s[i] === ")") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function strip_md_links(s: string, state: { stripped_url: boolean }): string {
  let out = "";
  let i = 0;
  while (i < s.length) {
    // Preserve inline code spans untouched during link scanning
    if (s[i] === "`") {
      let ticks = 0;
      while (i + ticks < s.length && s[i + ticks] === "`") ticks++;
      const end = s.indexOf("`".repeat(ticks), i + ticks);
      if (end !== -1) {
        out += s.slice(i, end + ticks);
        i = end + ticks;
        continue;
      }
    }

    const bang = s[i] === "!" && s[i + 1] === "[";
    if (bang || s[i] === "[") {
      const open = bang ? i + 1 : i;
      const close = match_bracket(s, open);
      if (close !== -1) {
        const next = s[close + 1];
        // Inline link/embed: ![alt](url) or [label](url)
        if (next === "(") {
          const end = match_paren(s, close + 1);
          if (end !== -1) {
            state.stripped_url = true;
            if (!bang) {
              const inner = strip_md_links(s.slice(open + 1, close), state).trim();
              const plain = inner.replace(/^`+|`+$/g, "").trim();
              if (plain !== "" && !URL_RE.test(plain)) {
                out += inner;
              }
            }
            i = end + 1;
            continue;
          }
        }
        // Reference link/embed: ![alt][ref], [label][ref], [label][]
        const prev_ch = i > 0 ? s[i - 1] : "";
        const word_before = /[A-Za-z0-9_]/.test(prev_ch);
        if (next === "[" && (bang || !word_before)) {
          const ref_end = s.indexOf("]", close + 2);
          if (ref_end !== -1 && !s.slice(close + 2, ref_end).includes("[")) {
            state.stripped_url = true;
            if (!bang) {
              const inner = strip_md_links(s.slice(open + 1, close), state).trim();
              const plain = inner.replace(/^`+|`+$/g, "").trim();
              if (plain !== "" && !URL_RE.test(plain)) {
                out += inner;
              }
            }
            i = ref_end + 1;
            continue;
          }
        }
      }
    }

    out += s[i];
    i++;
  }
  return out;
}

// Strip raw HTML tags outside inline code, and neutralize tag brackets inside inline code
// before unwrapping backticks so Speech.clean() stays strictly idempotent.
function strip_html_and_unwrap_code(s: string, state: { stripped_url: boolean }): string {
  let out = "";
  let i = 0;
  while (i < s.length) {
    if (s[i] === "`") {
      let ticks = 0;
      while (i + ticks < s.length && s[i + ticks] === "`") ticks++;
      const close = s.indexOf("`".repeat(ticks), i + ticks);
      if (close !== -1) {
        let code = s.slice(i + ticks, close);
        code = code.replace(AUTOLINK_RE, () => { state.stripped_url = true; return ""; });
        code = code.replace(BARE_URL_RE, () => { state.stripped_url = true; return ""; });
        code = code.replace(/<\/?([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^<>]*)?\/?>/g, "$1");
        out += code;
        i = close + ticks;
        continue;
      }
    }
    const next_tick = s.indexOf("`", i);
    const end = next_tick === -1 ? s.length : next_tick;
    let plain = s.slice(i, end);
    plain = plain.replace(AUTOLINK_RE, () => { state.stripped_url = true; return ""; });
    plain = plain.replace(BARE_URL_RE, () => { state.stripped_url = true; return ""; });
    plain = plain.replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?\/?>/g, "");
    out += plain;
    i = end;
  }
  return out;
}

function shorten_path(raw: string): string {
  const trimmed = raw.replace(/[\\/]+$/, "");
  if (trimmed === "" || trimmed === "~" || trimmed === "." || trimmed === "..") {
    return "";
  }
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? raw;
}

function clean_line(line: string): string {
  let s = line;
  s = s.replace(/^\s*(?:>\s*)+/, "");
  const is_heading = /^\s*#{1,6}\s+/.test(s);
  s = s.replace(/^\s*#{1,6}\s+/, "");
  const is_bullet = /^\s*(?:[-*+]|\d+[.)])\s+/.test(s);
  s = s.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "");

  const state = { stripped_url: false };
  s = strip_md_links(s, state);
  s = strip_html_and_unwrap_code(s, state);

  // Markdown emphasis (before symbol cleanup)
  s = s.replace(/(\*\*|__|~~)(.*?)\1/g, "$2");
  s = s.replace(/(^|[\s(])(\*|_)([^*_\s][^*_]*?)\2(?=$|[\s.,;:!?)\]])/g, "$1$3");

  // Issue / PR references before path shortening
  s = s.replace(/(?<![\w/.-])[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#(\d+)\b/g, "issue $1");

  // Line/column suffixes attached to filenames (e.g. Tts.ts:486-491, Server.ts#L10-L25)
  s = s.replace(/([A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8})(?::\d+(?:-\d+)?(?::\d+)?|#L\d+(?:-L?\d+)?)\b/g, "$1");

  // File paths -> basename (preserve trailing sentence punctuation)
  const keep_punct = (p: string, fn: (clean: string) => string): string => {
    const m = /([.,;:!?]+)$/.exec(p);
    const tail = m ? m[1] : "";
    const core = tail ? p.slice(0, -tail.length) : p;
    return fn(core) + tail;
  };
  s = s.replace(/(?<![\w])(?:~\/|\.\.?\/|\/[\w.-]+\/)[\w./-]*/g, (p) => keep_punct(p, shorten_path));
  s = s.replace(/[A-Za-z]:\\(?:[^\\\s]+\\)+([^\\\s]*)/g, (p) => keep_punct(p, shorten_path));
  s = s.replace(/(?<![\w/.])(?:[\w.-]+\/){2,}[\w.-]*\/?/g, (p) => keep_punct(p, (core) => {
    const segs = core.replace(/\/+$/, "").split("/");
    const has_ext = /\.[A-Za-z0-9]{1,8}$/.test(segs[segs.length - 1] ?? "");
    const trailing = core.endsWith("/");
    const all_caps_words = segs.every((seg) => /^[A-Z][a-z]+$/.test(seg));
    if (!has_ext && !trailing && all_caps_words) return core;
    return shorten_path(core);
  }));
  s = s.replace(/(?<![\w/.])[\w.-]+\/([\w.-]+\.[A-Za-z0-9]{1,8})\b/g, "$1");

  // Standalone issue/PR numbers (#123 -> number 123)
  s = s.replace(/(?<![\w/])#(\d+)\b/g, "number $1");

  // Standalone git commit SHAs and ranges (7-40 lowercase hex with both digit and a-f)
  s = s.replace(/(?<![A-Za-z0-9_/-])([0-9a-f]{7,40})(?:\.{2,3}([0-9a-f]{7,40}))?(?![A-Za-z0-9_/-])/g, (m, a: string, b?: string) => {
    if (b !== undefined) {
      return is_sha(a) && is_sha(b) ? "" : m;
    }
    return is_sha(a) ? "" : m;
  });

  // Natural symbols
  s = s.replace(/(^|[\s(])~(?=\d)/g, "$1about ");
  s = s.replace(/(?<=\S)\s*(?:→|->|=>)\s*(?=\S)/g, " to ");

  // Remaining markdown punctuation (preserve # and ordinary brackets)
  s = s.replace(/[*_~`>|]+/g, " ");

  // Collapse empty/punctuation-only parens and brackets left by stripped URLs/embeds/SHAs
  let prev = "";
  while (prev !== s) {
    prev = s;
    s = s.replace(/\(\s*(?:[,;·•–—-]\s*)*\)/g, "");
    s = s.replace(/\[\s*(?:[,;·•–—-]\s*)*\]/g, "");
  }

  // Normalize punctuation and whitespace
  s = s.replace(/\(\s+/g, "(");
  s = s.replace(/\[\s+/g, "[");
  s = s.replace(/(?:^|\s),(?=\s|$|[.;:!?)\]])/g, " ");
  s = s.replace(/\s+([,.;:!?)\]])/g, "$1");
  s = s.replace(/(?:,\s*){2,}/g, ", ");
  s = s.replace(/,\s*([.;:!?)\]])/g, "$1");
  s = s.replace(/\s+/g, " ").trim();
  s = s.replace(/^[-–—:,;·•]+\s*/, "").trim();

  if (s === "") {
    return "";
  }

  // Drop orphaned short label lines when a URL/embed was stripped (e.g. "- Release: https://...")
  if (state.stripped_url && /^[^.!?\n]{1,40}:$/.test(s)) {
    return "";
  }

  // Append spoken pause period on headings and bullet items lacking terminal punctuation
  if ((is_heading || is_bullet) && !/[.!?:;…]["')\]»”’]*$/.test(s)) {
    s += ".";
  }

  return s;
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

      if (REF_DEF_RE.test(line)) {
        i += 1;
        continue;
      }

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
