import * as crypto from "node:crypto";
import KEY from "./release/ki.pub" with { type: "text" };

export const VERSION = "54.beta1";

const PRE = /\.beta[1-9][0-9]*$/;
export const PRERELEASE = PRE.test(VERSION);

const RELEASES = "https://github.com/arteeh/ki/releases/";
export const BASE = RELEASES + (PRERELEASE ? "download/" + VERSION : "latest/download");
// the releases, a page of them: each page up to the last, which has fewer
export const LIST = "https://api.github.com/repos/arteeh/ki/releases?per_page=";
export const PAGE = 100;

export function release_base(ver: string): string {
  return RELEASES + "download/" + ver;
}

export function install_cmd(win: boolean): string {
  return win ? "irm " + BASE + "/install.ps1 | iex" : "curl -fsSL " + BASE + "/install.sh | sh";
}

// each release file is signed with `ssh-keygen -Y sign -n ki-<its name>`
// (PROTOCOL.sshsig) by the key in release/ki.pub, so one file's
// signature doesn't pass for another's
function namespace(file: string): string {
  return "ki-" + file;
}
const ED = "ssh-ed25519";

function strings(b: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let at = 0; at < b.length;) {
    const n = at + 4 <= b.length ? new DataView(b.buffer, b.byteOffset + at, 4).getUint32(0) : Infinity;
    if (at + 4 + n > b.length) {
      throw new Error("cut short");
    }
    out.push(b.subarray(at + 4, at + 4 + n));
    at += 4 + n;
  }
  return out;
}

function string(b: Uint8Array | string): Buffer {
  const s = Buffer.from(b);
  const n = Buffer.alloc(4);
  n.writeUInt32BE(s.length);
  return Buffer.concat([n, s]);
}

// why `data` isn't the release file `file` signed by the release key
// (an ssh-ed25519 line), or null if it is
export function unsigned(data: Uint8Array, sig: string, file: string): string | null {
  const [type, b64] = KEY.trim().split(/\s+/);
  const pub = Buffer.from(b64 ?? "", "base64");
  let raw: Uint8Array[];
  try {
    raw = strings(pub);
  } catch {
    raw = [];
  }
  if (type !== ED || raw.length !== 2 || Buffer.from(raw[0]).toString() !== ED || raw[1].length !== 32) {
    return "this ki has no release key built in";
  }
  const armor = /-----BEGIN SSH SIGNATURE-----([^-]*)-----END SSH SIGNATURE-----/.exec(sig);
  if (armor === null) {
    return "no SSH signature";
  }
  const blob = Buffer.from(armor[1].replace(/\s/g, ""), "base64");
  if (blob.subarray(0, 6).toString() !== "SSHSIG" || blob.length < 10 || blob.readUInt32BE(6) !== 1) {
    return "not an SSH signature";
  }
  let parts: Uint8Array[];
  let inner: Uint8Array[];
  try {
    parts = strings(blob.subarray(10));
    inner = parts.length === 5 ? strings(parts[4]) : [];
  } catch {
    return "the signature is cut short";
  }
  if (inner.length !== 2 || Buffer.from(inner[0]).toString() !== ED) {
    return "not an ssh-ed25519 signature";
  }
  const [signer, space, reserved, hash] = parts;
  if (!pub.equals(signer)) {
    return "signed by another key";
  }
  if (Buffer.from(space).toString() !== namespace(file)) {
    return "not signed as ki's " + file;
  }
  const algo = Buffer.from(hash).toString();
  if (algo !== "sha512" && algo !== "sha256") {
    return "unknown hash " + algo;
  }
  const signed = Buffer.concat([Buffer.from("SSHSIG"), string(space), string(reserved), string(hash), string(crypto.createHash(algo).update(data).digest())]);
  const verifier = crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(raw[1]).toString("base64url") }, format: "jwk" });
  return crypto.verify(null, signed, verifier, inner[1]) ? null : "the signature doesn't match";
}

// a version's place in the order of releases, its numbers and then its
// beta's, a release after all its betas (52.beta6 < 52 < 52.1 < 53.beta1)
function rank(ver: string): number[] | null {
  const m = /^([1-9][0-9]*(?:\.[0-9]+)*)(?:\.beta([1-9][0-9]*))?$/.exec(ver);
  return m === null ? null : [...m[1].split(".").map(Number), Number(m[2] ?? Infinity)];
}

// <0, 0 or >0 as a comes before, with or after b; null for one that is no
// version
export function compare(a: string, b: string): number | null {
  const [x, y] = [rank(a), rank(b)];
  if (x === null || y === null) {
    return null;
  }
  const [xs, ys] = [x.slice(0, -1), y.slice(0, -1)];
  for (let k = 0; k < Math.max(xs.length, ys.length); k++) {
    if ((xs[k] ?? 0) !== (ys[k] ?? 0)) {
      return (xs[k] ?? 0) - (ys[k] ?? 0);
    }
  }
  return x[x.length - 1] === y[y.length - 1] ? 0 : x[x.length - 1] < y[y.length - 1] ? -1 : 1;
}

// Reject downgrades, and a release's move to a beta; a beta moves to any
// newer release, beta or not (#253)
export function refused(ver: string): string | null {
  const order = compare(ver, VERSION);
  if (order === null) {
    return "it installs no known version (" + ver + ")";
  }
  if (!PRERELEASE && PRE.test(ver)) {
    return ver + " is a pre-release";
  }
  return order < 0 ? ver + " is older than this ki " + VERSION : null;
}

// the newest of the releases GitHub lists, betas too (its releases/latest
// is the newest that isn't one); a beta's `ki update` installs it
export function newest(list: unknown): string | null {
  const tags = (Array.isArray(list) ? list : []).flatMap((r: unknown) => {
    const tag = typeof r === "object" && r !== null && !("draft" in r && r.draft === true) && "tag_name" in r ? r.tag_name : null;
    return typeof tag === "string" && rank(tag) !== null ? [tag] : [];
  });
  return tags.reduce<string | null>((top, tag) => (top === null || (compare(tag, top) ?? 0) > 0 ? tag : top), null);
}

// the version an installer (install.sh or install.ps1) installs
export function installs(script: string): string | null {
  return (/^VER="([^"]+)"$/m.exec(script) ?? /^\s*\$Ver = '([^']+)'\s*$/m.exec(script))?.[1] ?? null;
}
