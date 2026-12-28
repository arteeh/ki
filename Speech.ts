// Deterministic markdown/code-to-prose cleaner and chunker for TTS.

const CODE_CUE  = "I included a code snippet.";
const TABLE_CUE = "I included a table.";

const URL_RE      = /^(?:https?:\/\/|file:\/\/|mailto:|www\.)/i;
const AUTOLINK_RE = /<(?:https?:\/\/|file:\/\/|mailto:)[^>\s]+>/gi;
const SCHEME_RE   = /(?:https?:\/\/|file:\/\/|mailto:)/gi;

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

// Match Markdown link reference definitions (`[ref]: target "title"`), including relative paths.
function is_ref_def(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[")) {
    return false;
  }
  const close = trimmed.indexOf("]:");
  if (close <= 1 || trimmed.slice(1, close).includes("]")) {
    return false;
  }
  const rest = trimmed.slice(close + 2).trim();
  if (rest === "") {
    return false;
  }
  let after: string;
  if (rest.startsWith("<")) {
    const gt = rest.indexOf(">");
    if (gt <= 1) {
      return false;
    }
    after = rest.slice(gt + 1).trim();
  } else {
    const sp = rest.search(/\s/);
    const dest = sp === -1 ? rest : rest.slice(0, sp);
    after = sp === -1 ? "" : rest.slice(sp).trim();
    const target = /^(?:https?:\/\/|file:\/\/|mailto:|\/|\.{1,2}\/|#)/i.test(dest)
      || dest.includes("/")
      || /\.[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]{0,7}(?:[?#].*)?$/.test(dest);
    if (!target) {
      return false;
    }
  }
  if (after === "") {
    return true;
  }
  return /^"[^"]*"$/.test(after) || /^'[^']*'$/.test(after) || /^\([^)]*\)$/.test(after);
}

// Precompute matched CommonMark inline code spans (open_index -> exclusive_end_index) in O(n).
function build_code_spans(s: string): Map<number, number> {
  const spans = new Map<number, number>();
  if (!s.includes("`")) {
    return spans;
  }
  const by_len = new Map<number, number[]>();
  let i = 0;
  while (i < s.length) {
    if (s[i] === "`") {
      const start = i;
      while (i < s.length && s[i] === "`") i++;
      const len = i - start;
      let list = by_len.get(len);
      if (list === undefined) {
        list = [];
        by_len.set(len, list);
      }
      list.push(start);
    } else {
      i++;
    }
  }
  const cursor = new Map<number, number>();
  i = 0;
  while (i < s.length) {
    if (s[i] === "`") {
      const start = i;
      while (i < s.length && s[i] === "`") i++;
      const len = i - start;
      const list = by_len.get(len);
      if (list !== undefined) {
        let c = cursor.get(len) ?? 0;
        while (c < list.length && list[c] <= start) c++;
        cursor.set(len, c);
        if (c < list.length) {
          const close = list[c];
          spans.set(start, close + len);
          cursor.set(len, c + 1);
          i = close + len;
        }
      }
    } else {
      i++;
    }
  }
  return spans;
}

// Strip bare URLs in O(n), balancing nested parentheses/brackets and preserving trailing sentence punctuation.
function strip_bare_urls(s: string, state: { stripped_url: boolean }): string {
  if (!s.includes(":")) {
    return s;
  }
  SCHEME_RE.lastIndex = 0;
  let out = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = SCHEME_RE.exec(s)) !== null) {
    const start = m.index;
    let end = start + m[0].length;
    let paren = 0;
    let bracket = 0;
    while (end < s.length) {
      const ch = s[end];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "<" || ch === ">") {
        break;
      }
      if (ch === "(") {
        paren++;
      } else if (ch === ")") {
        if (paren > 0) paren--;
        else break;
      } else if (ch === "[") {
        bracket++;
      } else if (ch === "]") {
        if (bracket > 0) bracket--;
        else break;
      }
      end++;
    }
    while (end > start && /[.,;:!?'"’”»]/.test(s[end - 1])) {
      end--;
    }
    if (end > start) {
      out += s.slice(last, start);
      last = end;
      state.stripped_url = true;
      SCHEME_RE.lastIndex = end;
    }
  }
  if (last === 0) {
    return s;
  }
  return out + s.slice(last);
}

// Iterative O(n) markdown link and embed stripper (no recursion, precomputed bracket/paren pairs).
function strip_md_links(s: string, state: { stripped_url: boolean }): string {
  if (!s.includes("[")) {
    return s;
  }
  const code_spans = build_code_spans(s);
  const b_match = new Map<number, number>();
  const p_match = new Map<number, number>();
  const b_stack: number[] = [];
  const p_stack: number[] = [];
  for (let i = 0; i < s.length; ) {
    if (s[i] === "\\") {
      i += 2;
      continue;
    }
    if (s[i] === "`") {
      const close_end = code_spans.get(i);
      if (close_end !== undefined) {
        i = close_end;
        continue;
      }
      while (i < s.length && s[i] === "`") i++;
      continue;
    }
    if (s[i] === "[") {
      b_stack.push(i);
    } else if (s[i] === "]") {
      const open = b_stack.pop();
      if (open !== undefined) b_match.set(open, i);
    } else if (s[i] === "(") {
      p_stack.push(i);
    } else if (s[i] === ")") {
      const open = p_stack.pop();
      if (open !== undefined) p_match.set(open, i);
    }
    i++;
  }

  type Frame = { end: number; after: number; is_link: boolean; buf: string };
  const stack: Frame[] = [{ end: s.length, after: s.length, is_link: false, buf: "" }];
  let i = 0;

  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    if (i >= top.end) {
      if (!top.is_link) {
        return top.buf;
      }
      stack.pop();
      const parent = stack[stack.length - 1];
      const inner = top.buf.trim();
      const plain = inner.replace(/^`+|`+$/g, "").trim();
      if (plain !== "" && !URL_RE.test(plain)) {
        parent.buf += inner;
      } else {
        state.stripped_url = true;
      }
      i = top.after;
      continue;
    }

    if (s[i] === "`") {
      const close_end = code_spans.get(i);
      if (close_end !== undefined && close_end <= top.end) {
        top.buf += s.slice(i, close_end);
        i = close_end;
        continue;
      }
      let q = i;
      while (q < top.end && s[q] === "`") q++;
      top.buf += s.slice(i, q);
      i = q;
      continue;
    }

    const bang = s[i] === "!" && i + 1 < top.end && s[i + 1] === "[";
    if (bang || s[i] === "[") {
      const open = bang ? i + 1 : i;
      const close = b_match.get(open);
      if (close !== undefined && close < top.end) {
        const next = close + 1 < top.end ? s[close + 1] : "";
        // Inline link/embed: ![alt](url) or [label](url)
        if (next === "(") {
          const end = p_match.get(close + 1);
          if (end !== undefined && end < top.end) {
            if (bang) {
              state.stripped_url = true;
              i = end + 1;
              continue;
            }
            stack.push({ end: close, after: end + 1, is_link: true, buf: "" });
            i = open + 1;
            continue;
          }
        }
        // Reference link/embed: ![alt][ref], [label][ref], [label][]
        const prev_ch = i > 0 ? s[i - 1] : "";
        const word_before = /[A-Za-z0-9_]/.test(prev_ch);
        if (next === "[" && (bang || !word_before)) {
          const ref_end = b_match.get(close + 1);
          if (ref_end !== undefined && ref_end < top.end) {
            const inner_open = s.indexOf("[", close + 2);
            if (inner_open === -1 || inner_open > ref_end) {
              if (bang) {
                state.stripped_url = true;
                i = ref_end + 1;
                continue;
              }
              stack.push({ end: close, after: ref_end + 1, is_link: true, buf: "" });
              i = open + 1;
              continue;
            }
          }
        }
      }
    }

    top.buf += s[i];
    i++;
  }

  return "";
}

// Strip raw HTML tags and bare URLs outside inline code, and neutralize exposed markdown/HTML
// syntax inside inline code before unwrapping backticks so Speech.clean() stays idempotent and O(n).
function strip_html_and_unwrap_code(s: string, state: { stripped_url: boolean }): string {
  const code_spans = build_code_spans(s);
  let out = "";
  let i = 0;
  while (i < s.length) {
    if (s[i] === "`") {
      let q = i;
      while (q < s.length && s[q] === "`") q++;
      const ticks = q - i;
      const close_end = code_spans.get(i);
      if (close_end !== undefined) {
        let code = s.slice(i + ticks, close_end - ticks);
        code = code.replace(AUTOLINK_RE, () => { state.stripped_url = true; return ""; });
        code = strip_bare_urls(code, state);
        code = code.replace(/<\/?([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^<>]*)?\/?>/g, "$1");
        code = code.replace(/\]\(/g, "] (").replace(/\]\[/g, "] [");
        out += code;
        i = close_end;
        continue;
      }
      // Unmatched backtick run: consume it to guarantee strict forward progress
      out += " ";
      i = q;
      continue;
    }
    const next_tick = s.indexOf("`", i);
    const end = next_tick === -1 ? s.length : next_tick;
    let plain = s.slice(i, end);
    plain = plain.replace(AUTOLINK_RE, () => { state.stripped_url = true; return ""; });
    plain = strip_bare_urls(plain, state);
    if (plain.includes("<")) {
      plain = plain.replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?\/?>/g, "");
    }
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

function shorten_if_path(core: string): string {
  if (/^[A-Za-z]:\\(?:[^\\\s]+\\)+[^\\\s]*$/.test(core)) {
    return shorten_path(core);
  }
  if (!core.includes("/") || !/^[~./\w-]+$/.test(core)) {
    return core;
  }
  const stripped = core.replace(/^(?:~\/|\.\.?\/|\/+)/, "").replace(/\/+$/, "");
  const segs = stripped.split("/").filter(Boolean);
  if (segs.length === 0) {
    return core === "~/" || core === "./" || core === "../" ? "" : core;
  }
  // Never shorten all-numeric segments (e.g. dates like 2026/12/28)
  if (segs.every((seg) => /^\d+$/.test(seg))) {
    return core;
  }
  const leading = core.startsWith("~/") || core.startsWith("./") || core.startsWith("../")
    || (core.startsWith("/") && segs.length >= 2);
  const trailing = core.endsWith("/");
  const last = segs[segs.length - 1] ?? "";
  const has_ext = segs.length >= 2 && /\.[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]{0,7}$/.test(last);
  if (leading || trailing || has_ext) {
    return shorten_path(core);
  }
  return core;
}

// Single O(n) pass over non-whitespace tokens for issue refs, filename line suffixes, paths, and SHAs.
function clean_tokens(s: string): string {
  return s.replace(/[^\s<>()[\]"']+/g, (tok) => {
    const pm = /([.,;:!?]+)$/.exec(tok);
    const tail = pm !== null ? pm[1] : "";
    let core = tail !== "" ? tok.slice(0, -tail.length) : tok;
    if (core === "") {
      return tok;
    }

    // Repo issue / PR references (owner/repo#123 -> issue 123)
    const repo_issue = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#(\d+)$/.exec(core);
    if (repo_issue !== null) {
      return "issue " + repo_issue[1] + tail;
    }

    // Filename line/column suffixes (e.g. Tts.ts:486-491, Server.ts#L10-L25)
    const loc = /^([~./\\A-Za-z0-9_:-]*\.[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]{0,7})(?::\d+(?:-\d+)?(?::\d+)?|#L\d+(?:-L?\d+)?)$/.exec(core);
    if (loc !== null) {
      core = loc[1];
    }

    // File paths -> basename
    if (core.includes("/") || core.includes("\\")) {
      core = shorten_if_path(core);
      const pm2 = /([.,;:!?]+)$/.exec(core);
      if (pm2 !== null) {
        core = core.slice(0, -pm2[1].length);
        return clean_tokens(core) + pm2[1] + tail;
      }
    }

    // Standalone issue / PR numbers (#123 -> number 123)
    const issue = /^#(\d+)$/.exec(core);
    if (issue !== null) {
      return "number " + issue[1] + tail;
    }

    // Standalone git commit SHAs and SHA ranges (7-40 lowercase hex with both digit and a-f)
    const sha = /^([0-9a-f]{7,40})(?:\.{2,3}([0-9a-f]{7,40}))?$/.exec(core);
    if (sha !== null && is_sha(sha[1]) && (sha[2] === undefined || is_sha(sha[2]))) {
      return tail;
    }

    return core + tail;
  });
}

// Single O(n) stack pass removing empty or punctuation-only (...) and [...] pairs.
function strip_empty_pairs(s: string): string {
  if (!s.includes("(") && !s.includes("[")) {
    return s;
  }
  const out: string[] = [];
  const opens: Array<{ kind: "(" | "["; idx: number; has_content: boolean }> = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "(" || ch === "[") {
      opens.push({ kind: ch, idx: out.length, has_content: false });
      out.push(ch);
    } else if (ch === ")" || ch === "]") {
      const want = ch === ")" ? "(" : "[";
      const top = opens.length > 0 ? opens[opens.length - 1] : undefined;
      if (top !== undefined && top.kind === want) {
        opens.pop();
        if (!top.has_content) {
          out.length = top.idx;
          const prev = out.length > 0 ? out[out.length - 1] : "";
          const next = i + 1 < s.length ? s[i + 1] : "";
          if (prev !== "" && next !== "" && !/\s/.test(prev) && !/\s/.test(next)) {
            out.push(" ");
          }
        } else {
          out.push(ch);
          if (opens.length > 0) {
            opens[opens.length - 1].has_content = true;
          }
        }
      } else {
        out.push(ch);
        if (opens.length > 0) {
          opens[opens.length - 1].has_content = true;
        }
      }
    } else {
      out.push(ch);
      if (opens.length > 0 && !/[\s,;·•–—-]/.test(ch)) {
        opens[opens.length - 1].has_content = true;
      }
    }
  }
  return out.join("");
}

function clean_line(line: string): string {
  let s = line;
  let is_heading = false;
  let is_bullet = false;
  for (;;) {
    const before = s;
    s = s.replace(/^\s*(?:>\s*)+/, "");
    if (/^\s*#{1,6}\s+/.test(s)) {
      is_heading = true;
      s = s.replace(/^\s*#{1,6}\s+/, "");
    }
    if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(s)) {
      is_bullet = true;
      s = s.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "");
    }
    if (s === before) {
      break;
    }
  }

  const state = { stripped_url: false };
  s = strip_md_links(s, state);
  s = strip_html_and_unwrap_code(s, state);

  // Markdown emphasis (before symbol cleanup)
  s = s.replace(/(\*\*|__|~~)([^\n]*?)\1/g, "$2");
  s = s.replace(/(^|[\s(])(\*|_)([^*_\s][^*_]*?)\2(?=$|[\s.,;:!?)\]])/g, "$1$3");

  // Natural symbols (before stripping ~ and >)
  s = s.replace(/(^|[\s(])~(?=\d)/g, "$1about ");
  s = s.replace(/(?<=\S)\s*(?:→+|->|=>)\s*(?=[^\s.,;:!?)\]→])/g, " to ");

  // Remaining markdown punctuation (preserve # and ordinary brackets)
  s = s.replace(/[*_~`>|]+/g, " ");

  // Re-check URLs / raw HTML that emphasis, punctuation, or code unwrapping exposed
  s = strip_bare_urls(s, state);
  if (s.includes("<")) {
    s = s.replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?\/?>/g, "");
  }

  s = s.replace(/(?<=\S)\s*→+\s*(?=[^\s.,;:!?)\]→])/g, " to ");

  // Strip leading line punctuation and empty pairs before token cleanup so exposed tokens clean on pass 1
  s = strip_empty_pairs(s);
  s = s.replace(/\s+/g, " ").trim();
  s = s.replace(/^(?:[:;,·•–—]+ ?|-(?!\d|\.\d) ?)+/, "").trim();

  // Token-level cleanup: issue refs, filename line suffixes, paths, and SHAs
  s = clean_tokens(s);

  // Collapse empty/punctuation-only parens and brackets left by stripped URLs/embeds/SHAs
  s = strip_empty_pairs(s);

  // Normalize whitespace first (keeps subsequent punctuation regexes O(n)), preserving negative numbers
  s = s.replace(/\s+/g, " ").trim();
  s = s.replace(/\( /g, "(");
  s = s.replace(/\[ /g, "[");
  s = s.replace(/(?:^| ),(?= |$|[.;:!?)\]])/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  s = s.replace(/ ([,;!?)\]]|[:.](?=$|[\s.,;:!?)\]]))/g, "$1");
  s = s.replace(/(?:, ?){2,}/g, ", ");
  s = s.replace(/, ?([.;:!?)\]])/g, "$1");
  s = s.replace(/\s+/g, " ").trim();
  const before_lead = s;
  s = s.replace(/^(?:[:;,·•–—]+ ?|-(?!\d|\.\d) ?)+/, "").trim();

  // Neutralize any markdown line/link/ref syntax exposed by unwrapping code or stripping elements
  s = s.replace(/\]\(/g, "] (").replace(/\]\[/g, "] [");
  if (is_ref_def(s)) {
    s = s.replace(/^\[([^\]]+)\]:/, "$1:");
  }
  for (;;) {
    const before = s;
    s = s.replace(/^(?:#{1,6}|\+)\s+/, "");
    s = s.replace(/^(\d+)[.)]\s+/, "$1 ");
    s = s.replace(/^(?:[:;,·•–—]+ ?|-(?!\d|\.\d) ?)+/, "").trim();
    if (s === before) {
      break;
    }
  }
  if (s !== before_lead) {
    s = clean_tokens(s).replace(/\s+/g, " ").trim();
    s = s.replace(/^(?:[:;,·•–—]+ ?|-(?!\d|\.\d) ?)+/, "").trim();
  }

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

      if (is_ref_def(line)) {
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
