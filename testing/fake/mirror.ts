import * as fs from "node:fs";
import * as path from "node:path";

// bun mirror.ts harnesses.json DIR: what Ki downloads of Claude Code and
// Codex (Harness.ts) for this computer, with the vendors' manifest and
// signature, kept as DIR/<host>/<path> for the fake to serve the rig, which
// has no network

const [pins, dir] = process.argv.slice(2);
const all = JSON.parse(fs.readFileSync(pins, "utf8")) as Record<string, { files: Partial<Record<string, Array<{ url: string; sigstore?: string }>>> } | undefined>;
const platform = "linux-" + process.arch;

async function keep(url: string): Promise<void> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(url + ": HTTP " + res.status);
  }
  const u = new URL(url);
  const to = path.join(dir, u.hostname, u.pathname);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  await Bun.write(to, res);
}

for (const name of ["claude", "codex"]) {
  const files = all[name]?.files[platform];
  if (files === undefined) {
    throw new Error("harnesses.json has no " + name + " for " + platform);
  }
  for (const file of files) {
    const more = name === "claude" ? ["../manifest.json", "../manifest.zst.json"].map((m) => new URL(m, file.url).href) : file.sigstore === undefined ? [] : [file.sigstore];
    for (const u of [file.url, ...more]) {
      await keep(u);
    }
  }
}
console.log("mirrored Claude Code and Codex for " + platform + " in " + dir);
