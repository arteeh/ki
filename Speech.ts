// Deterministic markdown/code-to-prose cleaner run on every TTS request.

const CODE_CUE  = "I included a code snippet.";
const TABLE_CUE = "I included a table.";

function is_table_sep(line: string): boolean {
  const s = line.trim();
  return /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(s);
}

function is_table_row(line: string): boolean {
  const s = line.trim();
  return s.includes("|") && s.replace(/[|\s:-]/g, "").length > 0;
}

function clean_url(raw: string): string {
  try {
    const host = new URL(raw).hostname.replace(/^www\./, "");
    return host;
  } catch {
    return "";
  }
}

export namespace Speech {

  export function clean(raw: string): string {
    if (raw.trim() === "") {
      return "";
    }
    const text = raw.replace(/\r\n?/g, "\n");
    const lines = text.split("\n");
    const out: string[] = [];
    let in_fence = false;
    let fence_char = "";
    let last_cue = "";

    const push_cue = (cue: string) => {
      if (last_cue !== cue) {
        out.push("", cue, "");
        last_cue = cue;
      }
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      const fence = /^(`{3,}|~{3,})/.exec(trimmed);
      if (fence !== null) {
        if (!in_fence) {
          in_fence = true;
          fence_char = fence[1][0];
          push_cue(CODE_CUE);
        } else if (fence[1][0] === fence_char && trimmed.replace(new RegExp(fence_char, "g"), "").trim() === "") {
          in_fence = false;
          fence_char = "";
        }
        continue;
      }
      if (in_fence) {
        continue;
      }
      if (i + 1 < lines.length && is_table_row(line) && is_table_sep(lines[i + 1])) {
        push_cue(TABLE_CUE);
        i += 1;
        while (i + 1 < lines.length && is_table_row(lines[i + 1])) {
          i += 1;
        }
        continue;
      }
      if (/^[-*_]{3,}\s*$/.test(trimmed)) {
        out.push("");
        continue;
      }
      if (trimmed === "") {
        out.push("");
        continue;
      }
      last_cue = "";
      let s = line;
      // strip blockquote markers, heading hashes, list bullets/numbers, task checkboxes
      s = s.replace(/^\s*(?:>\s*)+/, "");
      s = s.replace(/^\s*#{1,6}\s+/, "");
      s = s.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "");
      // markdown images and links
      s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => alt.trim());
      s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
      // inline code ticks
      s = s.replace(/`([^`]+)`/g, "$1");
      // bare URLs -> hostname
      s = s.replace(/https?:\/\/[^\s<>)\]]+/g, (u) => clean_url(u.replace(/[.,;:!?]+$/, "")));
      // HTML tags
      s = s.replace(/<\/?[a-zA-Z][^>]*>/g, "");
      // bold, italic, strikethrough markers
      s = s.replace(/(\*\*|__|~~)(.*?)\1/g, "$2");
      s = s.replace(/(^|[\s(])(\*|_)([^*_\s][^*_]*?)\2(?=$|[\s.,;:!?)\]])/g, "$1$3");
      // long absolute Unix or Windows file paths -> basename
      s = s.replace(/(?:~?\/[\w.-]+){3,}/g, (p) => p.split("/").pop() ?? p);
      s = s.replace(/[A-Za-z]:\\(?:[^\\\s]+\\){2,}([^\\\s]+)/g, "$1");
      // collapse noisy repeated symbols and whitespace
      s = s.replace(/[*_~`#>|]+/g, " ");
      s = s.replace(/\s+/g, " ").trim();
      if (s !== "") {
        out.push(s);
      }
    }

    return out
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

}
