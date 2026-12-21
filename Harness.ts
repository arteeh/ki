import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import PINS from "./harnesses.json";
import * as config from "./Config.ts";
import { err_why } from "./Err.ts";
import { get, rec, str } from "./Json.ts";
import { Machine } from "./Machine.ts";
import { VERSION } from "./Update.ts";

// the vendors' own programs the plan vendors run (#216): each in
// harnesses/<name>/<version>/, its sign-in and state in harnesses/<name>/home,
// downloaded from the vendor the first time it's needed, at the version
// harnesses.json pins (release/harnesses.js), checked against the sha256
// pinned there and against the vendor's own checksum or signature (Codex
// signs only its Linux builds: on macOS and Windows the pinned sha256 is
// all). A version is run only while all its files are as checked then

type Name = "claude" | "codex" | "agy";

// out: the sha256 of the program as installed (unpacked); as: a program
// beside the harness's own, under this name
type File = { url: string; sha256: string; out: string; sha512?: string; sigstore?: string; as?: string };

type Pin = { version: string; files: Partial<Record<string, File[]>> };

type Got = { raw: string; sha512: string; out: string; verify: crypto.Verify | null };

const ABOUT: Record<Name, { title: string; exe: string; member?: string }> = {
  claude : { title: "Claude Code", exe: "claude" },
  codex  : { title: "Codex", exe: "codex-app-server" },
  agy    : { title: "Antigravity CLI", exe: "agy", member: "antigravity" },
};

const WIN = process.platform === "win32";

// a version this young, or one a running ki uses (users/<pid>), stays
const FRESH = 60e3;

// a download that failed is tried again this much later, a stalled one
// given up after IDLE
const AGAIN = 600e3;
const IDLE = 60e3;

// what each version's install checked its files to be
const SUMS = "ki.json";

const LOADING = new Map<Name, Promise<string>>();
const FAILED = new Map<Name, { at: number; err: Error }>();
const PRUNED = new Set<Name>();

// the sha256 of files read already, while they stay the same file
const HASHED = new Map<string, { at: string; sum: string }>();

export namespace Harness {

  export function title(name: Name): string {
    return ABOUT[name].title;
  }

  export function home(name: Name): string {
    const dir = path.join(config.HARNESSES, name, "home");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!WIN) {
      fs.chmodSync(dir, 0o700);
    }
    return dir;
  }

  export function platform(): string {
    const musl = process.platform === "linux" && fs.existsSync("/lib") && fs.readdirSync("/lib").some((f) => f.startsWith("ld-musl-"));
    return process.platform + "-" + process.arch + (musl ? "-musl" : "");
  }

  export function pin(name: Name): Pin {
    return PINS[name];
  }

  export function exe(name: Name, version: string): string {
    return path.join(config.HARNESSES, name, version, ABOUT[name].exe + (WIN ? ".exe" : ""));
  }

  // the program at the version pinned, downloaded first if missing; one it
  // can't be had at while an older one is here, that one
  export function bin(name: Name, say: (text: string) => void = (text) => console.error("ki: " + text)): Promise<string> {
    const loading = LOADING.get(name) ?? Harness.load(name, say).finally(() => LOADING.delete(name));
    LOADING.set(name, loading);
    return loading;
  }

  export async function load(name: Name, say: (text: string) => void): Promise<string> {
    const { version } = Harness.pin(name);
    const bin = Harness.exe(name, version);
    const failed = await Harness.intact(name, version) ? null : await Harness.fetched(name, say);
    const old = failed === null ? null : await Harness.older(name);
    if (failed !== null && old === null) {
      throw failed.err;
    }
    if (failed?.fresh === true && old !== null) {
      say(failed.err.message + " Ki goes on with " + Harness.title(name) + " " + path.basename(path.dirname(old)) + ", the one it has.");
    }
    Harness.claim(path.dirname(old ?? bin));
    if (old === null && !PRUNED.has(name)) {
      PRUNED.add(name);
      Harness.prune(name, version);
    }
    return old ?? bin;
  }

  // why it couldn't be installed now (fresh), or a while ago (it's tried
  // again AGAIN later); null: it's installed
  export async function fetched(name: Name, say: (text: string) => void): Promise<{ err: Error; fresh: boolean } | null> {
    const failed = FAILED.get(name);
    if (failed !== undefined && Date.now() - failed.at < AGAIN) {
      return { err: failed.err, fresh: false };
    }
    try {
      await Harness.install(name, say);
      FAILED.delete(name);
      return null;
    } catch (err) {
      const why = err instanceof Error ? err : new Error(String(err));
      FAILED.set(name, { at: Date.now(), err: why });
      return { err: why, fresh: true };
    }
  }

  // the newest other version here whose files are as its install checked
  export async function older(name: Name): Promise<string | null> {
    const dir = path.join(config.HARNESSES, name);
    const all = fs.existsSync(dir) ? fs.readdirSync(dir).filter((v) => v !== "home" && v !== Harness.pin(name).version && /^\d+(\.\d+)*$/.test(v)) : [];
    const parts = (v: string) => v.split(".").map(Number);
    all.sort((a, b) => {
      const [x, y] = [parts(a), parts(b)];
      const k = x.findIndex((n, i) => n !== (y[i] ?? -1));
      return k === -1 ? y.length - x.length : (y[k] ?? -1) - x[k];
    });
    for (const v of all) {
      if (await Harness.intact(name, v)) {
        return Harness.exe(name, v);
      }
    }
    return null;
  }

  // whether a version's files are all here as checked: the pinned one's
  // as harnesses.json has them, another's as its install kept them (SUMS)
  export async function intact(name: Name, version: string): Promise<boolean> {
    const dir = path.join(config.HARNESSES, name, version);
    let kept: unknown = null;
    try {
      kept = JSON.parse(fs.readFileSync(path.join(dir, SUMS), "utf8"));
    } catch {}
    const pinned = version === Harness.pin(name).version ? Harness.sums(name) : null;
    const want = pinned ?? Object.fromEntries(Object.entries(rec(get(kept, "files")) ? get(kept, "files") as object : {}).filter((e): e is [string, string] => typeof e[1] === "string"));
    if (want === null || !Object.hasOwn(want, path.basename(Harness.exe(name, version))) || Object.keys(want).some((f) => f !== path.basename(f))) {
      return false;
    }
    for (const [f, sum] of Object.entries(want)) {
      if (await Harness.sha256(path.join(dir, f)) !== sum) {
        return false;
      }
    }
    return true;
  }

  // the pinned version's files for this computer, by name, and the sha256
  // of each installed; null if it has none
  export function sums(name: Name): Record<string, string> | null {
    const all = Harness.pin(name).files[Harness.platform()];
    return all === undefined ? null : Object.fromEntries(all.map((f) => [Harness.file_name(name, f), f.out]));
  }

  export function file_name(name: Name, file: File): string {
    return (file.as ?? ABOUT[name].exe) + (WIN ? ".exe" : "");
  }

  // a file's sha256, "" if it can't be read; read again once it changed
  export async function sha256(file: string): Promise<string> {
    const st = fs.statSync(file, { throwIfNoEntry: false, bigint: true });
    if (st === undefined || !st.isFile()) {
      return "";
    }
    const at = [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
    const was = HASHED.get(file);
    if (was?.at === at) {
      return was.sum;
    }
    const hash = new Bun.CryptoHasher("sha256");
    for await (const chunk of Bun.file(file).stream()) {
      hash.update(chunk);
    }
    const sum = hash.digest("hex");
    HASHED.set(file, { at, sum });
    return sum;
  }

  export async function install(name: Name, say: (text: string) => void): Promise<void> {
    const { version, files } = Harness.pin(name);
    const title = Harness.title(name) + " " + version;
    const all = files[Harness.platform()];
    if (all === undefined) {
      throw new Error("Ki " + VERSION + " has no " + title + " for " + Harness.platform() + ".");
    }
    const bin = Harness.exe(name, version);
    const dir = path.dirname(bin);
    const tmp = dir + ".part-" + process.pid;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
    try {
      const sums: Record<string, string> = {};
      for (const file of all) {
        const host = new URL(file.url).host;
        const to = path.join(tmp, Harness.file_name(name, file));
        const member = file.as === undefined && file.url.endsWith(".tar.gz") ? ABOUT[name].member : undefined;
        const got_to = member === undefined ? to : path.join(tmp, "download.tar.gz");
        const got = await Harness.download(file, got_to, (size) => say("downloading " + title + (size > 0 ? " (" + Math.round(size / 1e6) + " MB)" : "") + " from " + host + "…")).catch((err: unknown) => {
          throw new Error("Couldn't download " + title + " from " + host + " (" + err_why(err) + "): check this computer's network, then try again.");
        });
        const refused = Harness.refused(file, got) ?? (await Harness.vendor(name, version, file, got));
        if (refused !== null) {
          throw new Error("Refused " + title + " from " + host + ": " + refused + ". Nothing was installed.");
        }
        if (member !== undefined) {
          await Harness.untar(got_to, member, to);
        }
        const out = member === undefined ? got.out : await Harness.sha256(to);
        if (out !== file.out) {
          throw new Error("Refused " + title + " from " + host + ": the program in it is not the one Ki " + VERSION + " pins. Nothing was installed.");
        }
        sums[path.basename(to)] = out;
        if (!WIN) {
          fs.chmodSync(to, 0o755);
        }
      }
      fs.writeFileSync(path.join(tmp, SUMS), JSON.stringify({ files: sums }) + "\n");
      // (another ki may have installed it meanwhile)
      if (!await Harness.intact(name, version)) {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.renameSync(tmp, dir);
      }
      say(title + " is downloaded and checked, in " + dir);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // the file as it comes (raw: its sha256 and sha512) to `to`, a .zst's
  // unpacked (out: its sha256, and what checks a signature of it, if the
  // vendor signed it)
  export async function download(file: File, to: string, start: (size: number) => void): Promise<Got> {
    const idle = new AbortController();
    const stalled = () => setTimeout(() => idle.abort(new Error("no data for " + IDLE / 1e3 + " s")), IDLE);
    let timer = stalled();
    const fd = fs.openSync(to, "w", 0o700);
    try {
      const res = await fetch(file.url, { signal: idle.signal, timeout: false } as RequestInit);
      if (!res.ok || res.body === null) {
        throw new Error("HTTP " + res.status);
      }
      start(Number(res.headers.get("content-length")) || 0);
      const [raw, raw512, out] = [new Bun.CryptoHasher("sha256"), file.sha512 === undefined ? null : new Bun.CryptoHasher("sha512"), new Bun.CryptoHasher("sha256")];
      const verify = file.sigstore === undefined ? null : crypto.createVerify("sha256");
      const seen = res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, c) {
        raw.update(chunk);
        raw512?.update(chunk);
        clearTimeout(timer);
        timer = stalled();
        c.enqueue(chunk);
      } }));
      const body = file.url.endsWith(".zst") ? seen.pipeThrough(new DecompressionStream("zstd" as CompressionFormat) as ReadableWritablePair<Uint8Array, Uint8Array>) : seen;
      for await (const chunk of body) {
        out.update(chunk);
        verify?.update(chunk);
        fs.writeSync(fd, chunk);
      }
      return { raw: raw.digest("hex"), sha512: raw512?.digest("hex") ?? "", out: out.digest("hex"), verify };
    } finally {
      clearTimeout(timer);
      fs.closeSync(fd);
    }
  }

  // why a download isn't the one pinned
  export function refused(file: File, got: Got): string | null {
    if (got.raw !== file.sha256) {
      return "its sha256 is not the one Ki " + VERSION + " pins";
    }
    return file.sha512 !== undefined && got.sha512 !== file.sha512 ? "its sha512 is not the one in its vendor's manifest" : null;
  }

  // why the vendor's own check refuses it: Anthropic's manifest of the
  // version (the .zst's checksum and the program's), Codex's sigstore bundle
  export async function vendor(name: Name, version: string, file: File, got: Got): Promise<string | null> {
    if (name === "claude" && file.as === undefined) {
      const [zst, bin] = await Promise.all(["manifest.zst.json", "manifest.json"].map((m) => Harness.json(new URL("../" + m, file.url).href)));
      const sum = (m: unknown) => str(get(get(get(m, "platforms"), Harness.platform()), "checksum"));
      return sum(zst) !== got.raw || sum(bin) !== got.out ? "it doesn't match Anthropic's manifest of " + version : null;
    }
    if (name === "codex" && file.sigstore !== undefined && got.verify !== null) {
      return Harness.sigstore(await Harness.json(file.sigstore), got.out, got.verify, "https://github.com/openai/codex/.github/workflows/rust-release.yml@refs/tags/rust-v" + version);
    }
    return null;
  }

  export async function json(url: string): Promise<unknown> {
    const res = await fetch(url, { signal: AbortSignal.timeout(IDLE) });
    if (!res.ok) {
      throw new Error(url + ": HTTP " + res.status);
    }
    return res.json();
  }

  // why a cosign bundle doesn't sign the program of this sha256 as the
  // workflow `identity`: its certificate issued by Sigstore's Fulcio to
  // that workflow, its signature of the program by that certificate, and
  // its entry in Sigstore's Rekor log (signed by the log, while the
  // certificate held, for this program and signature)
  export function sigstore(bundle: unknown, sha256: string, verify: crypto.Verify, identity: string): string | null {
    try {
      const sig = str(get(bundle, "base64Signature")) ?? "";
      const pem = str(get(bundle, "cert")) ?? "";
      const cert = new crypto.X509Certificate(Buffer.from(pem, "base64"));
      const chain = [cert, ...PINS.sigstore.fulcio.map((c) => new crypto.X509Certificate(c))];
      const root = chain[chain.length - 1];
      const issued = chain.every((c, k) => k === chain.length - 1 ? c.verify(c.publicKey) : c.checkIssued(chain[k + 1]) && c.verify(chain[k + 1].publicKey));
      if (!issued) {
        return "its signing certificate isn't Sigstore's (" + root.subject.replace(/\n/g, ", ") + ")";
      }
      if (!(cert.subjectAltName ?? "").split(", ").includes("URI:" + identity)) {
        return "it wasn't signed by " + identity;
      }
      if (!verify.verify(cert.publicKey, Buffer.from(sig, "base64"))) {
        return "its signature doesn't match it";
      }
      const entry = get(get(bundle, "rekorBundle"), "Payload");
      const body: unknown = JSON.parse(Buffer.from(str(get(entry, "body")) ?? "", "base64").toString());
      const spec = get(get(body, "spec"), "signature");
      const logged = get(get(get(get(body, "spec"), "data"), "hash"), "value") === sha256 && get(spec, "content") === sig && get(get(spec, "publicKey"), "content") === pem;
      const at = Number(get(entry, "integratedTime")) * 1e3;
      const canonical = JSON.stringify({ body: get(entry, "body"), integratedTime: get(entry, "integratedTime"), logID: get(entry, "logID"), logIndex: get(entry, "logIndex") });
      const set = Buffer.from(str(get(get(bundle, "rekorBundle"), "SignedEntryTimestamp")) ?? "", "base64");
      if (!logged || !crypto.verify("sha256", Buffer.from(canonical), PINS.sigstore.rekor, set) || at < Date.parse(cert.validFrom) || at > Date.parse(cert.validTo)) {
        return "Sigstore's log has no entry of its signature";
      }
      return null;
    } catch (err) {
      return "its sigstore bundle can't be read (" + err_why(err) + ")";
    }
  }

  export async function untar(archive: string, member: string, to: string): Promise<void> {
    const files = await new Bun.Archive(Bun.file(archive)).files(member);
    const entry = files.get(member) ?? files.get("./" + member);
    if (entry === undefined) {
      throw new Error("archive has no " + member);
    }
    await Bun.write(to, entry);
    if (!WIN) {
      fs.chmodSync(to, 0o755);
    }
    fs.rmSync(archive, { force: true });
  }

  export function claim(dir: string): void {
    const mine = path.join(dir, "users", String(process.pid));
    if (fs.existsSync(mine)) {
      return;
    }
    fs.mkdirSync(path.dirname(mine), { recursive: true, mode: 0o700 });
    fs.writeFileSync(mine, "");
    process.once("exit", () => fs.rmSync(mine, { force: true }));
  }

  // the versions nothing uses, and downloads a ki that ended left
  export function prune(name: Name, keep: string): void {
    const dir = path.join(config.HARNESSES, name);
    for (const old of fs.readdirSync(dir)) {
      const part = /\.part-(\d+)$/.exec(old);
      const gone = part !== null ? !Machine.alive(Number(part[1])) : old !== keep && old !== "home" && !Harness.used(path.join(dir, old));
      if (gone) {
        fs.rmSync(path.join(dir, old), { recursive: true, force: true });
      }
    }
  }

  export function used(dir: string): boolean {
    const users = path.join(dir, "users");
    const times = [dir, users].map((p) => fs.statSync(p, { throwIfNoEntry: false })?.mtimeMs ?? 0);
    if (Date.now() - Math.max(...times) < FRESH) {
      return true;
    }
    const pids = fs.existsSync(users) ? fs.readdirSync(users).map(Number) : [];
    return pids.some((pid) => pid > 0 && pid !== process.pid && Machine.alive(pid));
  }

}
