// bun release/harnesses.js: pins each harness (the vendors' programs the plan
// vendors run, Harness.ts) at the vendor's current version and writes
// harnesses.json, which the next build ships (each download's sha256, and
// out, its program's as installed, which Ki checks before it runs one):
// Claude Code at the version the
// installed claude-agent-sdk is made for, Codex's app server (with the host
// its code mode runs in) and Antigravity CLI at their latest; and
// CodexTypes.ts, the protocol types of that Codex that Codex.ts uses. Run in
// every version's release work, on Linux x64, with network.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "..");
const OUT = path.join(ROOT, "harnesses.json");
const TYPES = path.join(ROOT, "CodexTypes.ts");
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
  const [zst, bin] = await Promise.all(["manifest.zst.json", "manifest.json"].map((m) => json(CLAUDE + "/" + version + "/" + m)));
  const files = {};
  for (const key of KEYS) {
    const p = zst.platforms[key];
    if (p !== undefined) files[key] = [{ url: CLAUDE + "/" + version + "/" + key + "/" + p.binary, sha256: p.checksum, out: bin.platforms[key].checksum }];
  }
  return { version, files };
}

// the app server, and the code-mode host beside it, which the GPT-6 models
// call tools through; each program's sha256 as its sigstore bundle signs it,
// or, with none (macOS, Windows), as its .zst unpacks
async function codex() {
  const rel = await json(CODEX);
  const version = rel.tag_name.replace(/^rust-v/, "");
  const asset = (name) => rel.assets.find((a) => a.name === name);
  const files = {};
  for (const key of KEYS) {
    const one = async (program) => {
      const bin = asset(program + "-" + RUST[key] + ".zst");
      const sig = asset(program + "-" + RUST[key].replace(/\.exe$/, "") + ".sigstore");
      if (bin === undefined) throw new Error("Codex " + version + " has no " + program + " for " + key);
      const sha256 = bin.digest.replace(/^sha256:/, "");
      return { url: bin.browser_download_url, sha256, out: await codex_out(bin.browser_download_url, sha256, sig), ...(sig === undefined ? {} : { sigstore: sig.browser_download_url }) };
    };
    files[key] = [await one("codex-app-server"), { ...(await one("codex-code-mode-host")), as: "codex-code-mode-host" }];
  }
  await codex_types(rel, version);
  return { version, files };
}

async function codex_out(url, sha256, sig) {
  if (sig !== undefined) {
    const bundle = await json(sig.browser_download_url);
    return JSON.parse(Buffer.from(bundle.rekorBundle.Payload.body, "base64").toString()).spec.data.hash.value;
  }
  const zst = new Uint8Array(await (await fetch(url)).arrayBuffer());
  if (crypto.createHash("sha256").update(zst).digest("hex") !== sha256) throw new Error(url + "'s sha256 isn't GitHub's");
  return crypto.createHash("sha256").update(Bun.zstdDecompressSync(zst)).digest("hex");
}

// the types of these, from Codex's own `codex app-server generate-ts`, and
// of every type they name
const ROOTS = ["InitializeParams", "AccountRateLimitsUpdatedNotification", "ThreadStartParams", "ThreadStartResponse", "TurnStartParams", "TurnStartResponse", "TurnCompletedNotification", "Turn", "ThreadItem", "ItemStartedNotification", "ItemCompletedNotification", "AgentMessageDeltaNotification", "ReasoningSummaryTextDeltaNotification", "ReasoningSummaryPartAddedNotification", "ThreadTokenUsageUpdatedNotification", "ErrorNotification", "DynamicToolCallParams", "DynamicToolCallResponse", "UserInput", "RateLimitSnapshot", "GetAccountRateLimitsResponse", "GetAccountResponse", "LoginAccountResponse", "AccountLoginCompletedNotification", "ModelListResponse"];

async function codex_types(rel, version) {
  if (process.platform !== "linux" || process.arch !== "x64") throw new Error("CodexTypes.ts is made on Linux x64");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ki-codex-"));
  try {
    const cli = rel.assets.find((a) => a.name === "codex-x86_64-unknown-linux-musl.zst");
    const zst = new Uint8Array(await (await fetch(cli.browser_download_url)).arrayBuffer());
    if (crypto.createHash("sha256").update(zst).digest("hex") !== cli.digest.replace(/^sha256:/, "")) throw new Error("the codex CLI's sha256 isn't GitHub's");
    fs.writeFileSync(path.join(tmp, "codex"), Bun.zstdDecompressSync(zst), { mode: 0o755 });
    fs.mkdirSync(path.join(tmp, "home"));
    const gen = Bun.spawnSync([path.join(tmp, "codex"), "app-server", "generate-ts", "--experimental", "--out", path.join(tmp, "ts")], { env: { ...process.env, CODEX_HOME: path.join(tmp, "home") } });
    if (gen.exitCode !== 0) throw new Error("codex app-server generate-ts: " + gen.stderr.toString());
    const at = new Map();
    const parts = [];
    const visit = (file) => {
      const name = path.basename(file, ".ts");
      const text = fs.readFileSync(file, "utf8");
      if (at.has(name)) {
        if (at.get(name) !== text) throw new Error("two types named " + name);
        return;
      }
      at.set(name, text);
      for (const m of text.matchAll(/^import type \{ \w+ \} from "([^"]+)";$/gm)) visit(path.join(path.dirname(file), m[1] + ".ts"));
      parts.push(text.replace(/^\/\/.*$/gm, "").replace(/^import type .*$/gm, "").replace(/\/\*\*[\s\S]*?\*\/\s*/g, "").replace(/\n{2,}/g, "\n").trim());
    };
    ROOTS.forEach((name) => visit(path.join(tmp, "ts", fs.existsSync(path.join(tmp, "ts", "v2", name + ".ts")) ? "v2" : "", name + ".ts")));
    fs.writeFileSync(TYPES, "// Codex " + version + "'s app server protocol, the types Codex.ts uses: made by release/harnesses.js from `codex app-server generate-ts --experimental`\n" + parts.join("\n") + "\n");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Google's manifest names only its latest; each download is checked against
// its sha512 there, and its sha256 pinned, with the program's in it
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
    const got = new Uint8Array(await body.arrayBuffer());
    if (crypto.createHash("sha512").update(got).digest("hex") !== m.sha512) throw new Error(m.url + " doesn't match the sha512 in Google's manifest");
    const sha256 = crypto.createHash("sha256").update(got).digest("hex");
    files[key] = [{ url: m.url, sha256, sha512: m.sha512, out: m.url.endsWith(".tar.gz") ? agy_out(got) : sha256 }];
  }
  return { version, files };
}

// the program in an Antigravity CLI tar.gz (Harness.ts unpacks the same)
function agy_out(tgz) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ki-agy-"));
  try {
    fs.writeFileSync(path.join(tmp, "cli.tar.gz"), tgz);
    const tar = Bun.spawnSync(["tar", "-xzf", path.join(tmp, "cli.tar.gz"), "-C", tmp, "antigravity"]);
    if (tar.exitCode !== 0) throw new Error("tar: " + tar.stderr.toString());
    return crypto.createHash("sha256").update(fs.readFileSync(path.join(tmp, "antigravity"))).digest("hex");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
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
