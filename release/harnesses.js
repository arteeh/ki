// bun release/harnesses.js: pins each harness (the vendors' programs the plan
// vendors run, Harness.ts) at the vendor's current version and writes
// harnesses.json, which the next build ships: Claude Code at the version the
// installed claude-agent-sdk is made for, Codex's app server and Antigravity
// CLI at their latest. Run in every version's release work, with network.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "..");
const OUT = path.join(ROOT, "harnesses.json");
const CLAUDE = "https://downloads.claude.ai/claude-code-releases";
const CODEX = "https://api.github.com/repos/openai/codex/releases/latest";
const AGY = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
const TRUST = "https://raw.githubusercontent.com/sigstore/root-signing/main/targets/trusted_root.json";
const REKOR = "https://rekor.sigstore.dev";
const FULCIO = "https://fulcio.sigstore.dev";

// Ki's platform names (Harness.ts platform) and each vendor's
const KEYS = ["linux-x64", "linux-arm64", "linux-x64-musl", "linux-arm64-musl", "darwin-x64", "darwin-arm64", "win32-x64", "win32-arm64"];
const RUST = { "linux-x64": "x86_64-unknown-linux-musl", "linux-arm64": "aarch64-unknown-linux-musl", "linux-x64-musl": "x86_64-unknown-linux-musl", "linux-arm64-musl": "aarch64-unknown-linux-musl", "darwin-x64": "x86_64-apple-darwin", "darwin-arm64": "aarch64-apple-darwin", "win32-x64": "x86_64-pc-windows-msvc.exe", "win32-arm64": "aarch64-pc-windows-msvc.exe" };
const GOOGLE = { "linux-x64": "linux_amd64", "linux-arm64": "linux_arm64", "linux-x64-musl": "linux_amd64_musl", "linux-arm64-musl": "linux_arm64_musl", "darwin-x64": "darwin_amd64", "darwin-arm64": "darwin_arm64", "win32-x64": "windows_amd64", "win32-arm64": "windows_arm64" };

async function json(url) {
  const res = await fetch(url, { headers: { "user-agent": "ki-release" } });
  if (!res.ok) throw new Error(url + ": HTTP " + res.status);
  return res.json();
}

async function claude() {
  const sdk = JSON.parse(fs.readFileSync(path.join(ROOT, "node_modules/@anthropic-ai/claude-agent-sdk/package.json"), "utf8"));
  const version = sdk.claudeCodeVersion;
  const zst = await json(CLAUDE + "/" + version + "/manifest.zst.json");
  const files = {};
  for (const key of KEYS) {
    const p = zst.platforms[key];
    if (p !== undefined) files[key] = { url: CLAUDE + "/" + version + "/" + key + "/" + p.binary, sha256: p.checksum };
  }
  return { version, files };
}

async function codex() {
  const rel = await json(CODEX);
  const version = rel.tag_name.replace(/^rust-v/, "");
  const asset = (name) => rel.assets.find((a) => a.name === name);
  const files = {};
  for (const key of KEYS) {
    const bin = asset("codex-app-server-" + RUST[key] + ".zst");
    const sig = asset("codex-app-server-" + RUST[key].replace(/\.exe$/, "") + ".sigstore");
    if (bin === undefined) continue;
    files[key] = { url: bin.browser_download_url, sha256: bin.digest.replace(/^sha256:/, ""), ...(sig === undefined ? {} : { sigstore: sig.browser_download_url }) };
  }
  return { version, files };
}

// Google's manifest names only its latest; each download is checked against
// its sha512 there, and its sha256 pinned
async function agy() {
  const files = {};
  let version = null;
  for (const key of KEYS) {
    const res = await fetch(AGY + "/" + GOOGLE[key] + ".json");
    if (res.status === 404) continue;
    if (!res.ok) throw new Error(GOOGLE[key] + ": HTTP " + res.status);
    const m = await res.json();
    if (version !== null && m.version !== version) throw new Error("Antigravity CLI is " + version + " on one platform and " + m.version + " on " + GOOGLE[key] + ": run this again later");
    version = m.version;
    const body = await fetch(m.url);
    if (!body.ok) throw new Error(m.url + ": HTTP " + body.status);
    const [h256, h512] = [crypto.createHash("sha256"), crypto.createHash("sha512")];
    for await (const chunk of body.body) {
      h256.update(chunk);
      h512.update(chunk);
    }
    if (h512.digest("hex") !== m.sha512) throw new Error(m.url + " doesn't match the sha512 in Google's manifest");
    files[key] = { url: m.url, sha256: h256.digest("hex"), sha512: m.sha512 };
  }
  return { version, files };
}

// what checks Codex's sigstore bundles: Sigstore's public Fulcio CA and
// Rekor log key, from its trusted root
async function sigstore() {
  const root = await json(TRUST);
  const pem = (der, kind) => "-----BEGIN " + kind + "-----\n" + der.match(/.{1,64}/g).join("\n") + "\n-----END " + kind + "-----\n";
  const ca = root.certificateAuthorities.find((c) => c.uri === FULCIO && c.validFor.end === undefined);
  const log = root.tlogs.find((t) => t.baseUrl === REKOR);
  return { fulcio: ca.certChain.certificates.map((c) => pem(c.rawBytes, "CERTIFICATE")), rekor: pem(log.publicKey.rawBytes, "PUBLIC KEY") };
}

const pins = { claude: await claude(), codex: await codex(), agy: await agy(), sigstore: await sigstore() };
fs.writeFileSync(OUT, JSON.stringify(pins, null, 2) + "\n");
console.log("harnesses.json: Claude Code " + pins.claude.version + ", Codex " + pins.codex.version + ", Antigravity CLI " + pins.agy.version);
