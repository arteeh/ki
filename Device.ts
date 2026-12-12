import * as child from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Out } from "./Agent.ts";
import * as Client from "./Client.ts";
import { JOB, JOBS, Machine, SCRATCH, WIN, type Job } from "./Machine.ts";
import { Mcp } from "./Mcp.ts";
import { err_code, err_why } from "./Err.ts";
import { get, text_of } from "./Json.ts";
import * as Service from "./Service.ts";
import { detect_media_file } from "./Media.ts";
import { bytes_label, bytes_over, FRAME, image_kind, MEDIA_HEAD, media_kind, media_resolve, media_unsupported, media_url, PING, QUIT, RETRY, SLOW, TICK, WIRE, type Server } from "./View.ts";
import { move_over } from "./Write.ts";

const LOCAL = process.platform === "darwin" ? child.spawnSync("scutil", ["--get", "LocalHostName"]).stdout?.toString().trim() : "";
const HOST  = LOCAL || os.hostname();
const FILE  = Machine.home(process.env.KI_DIR ?? "~/.ki") + "/config.json";

const LOOK = 2000;

const FAST = 250;

const BYE = 2000;

const SENDABLE = FRAME - 1024;
const CHUNK    = FRAME / 2;

export async function signin(given: string | undefined): Promise<{ url: string; token: string; name: string }> {
  const conf = Client.read("device");
  const url = Client.server(given, conf);
  const name = text_of(conf.name, HOST);
  const saved = conf.url === url && typeof conf.token === "string" ? conf.token : undefined;
  const token = saved !== undefined && await Client.signed(url, saved) ? saved : await Client.login(url, "the device " + name);
  Client.write("device", { ...conf, url, token, name });
  return { url, token, name };
}

export async function run(given: string | undefined): Promise<void> {
  const { url, token, name } = await signin(given);
  console.log("ki device " + name + " on " + url);
  const query = "?tab=" + crypto.randomUUID() + "&wire=" + WIRE + "&device=" + encodeURIComponent(name) + "&scratch=" + encodeURIComponent(SCRATCH) + (WIN ? "&shell=PowerShell" : "");
  const jobs = new Map<string, AbortController>();
  const outs = new Map<string, { $: "out"; id: string; job: string; out: object } | { $: "done"; id: string; agent: string; text: string }>();
  // each report's job record (Machine.ts), by the report's id
  const marks = new Map<string, string>();
  let ws: WebSocket | null = null;
  let quitting = false;
  let refused: boolean | null = null;
  const send_on = (sock: WebSocket | null, msg: object) => {
    if (sock?.readyState !== WebSocket.OPEN) {
      return;
    }
    const raw = JSON.stringify(msg);
    if ("$" in msg && msg.$ === "out" && "id" in msg && "job" in msg && "out" in msg && Buffer.byteLength(raw) > SENDABLE) {
      const b64 = Buffer.from(JSON.stringify(msg.out), "utf8").toString("base64");
      const parts = Math.max(1, Math.ceil(b64.length / CHUNK));
      for (let part = 0; part < parts; part++) {
        sock.send(JSON.stringify({ $: "out_part", id: msg.id, job: msg.job, part, parts, data: b64.slice(part * CHUNK, (part + 1) * CHUNK) }));
      }
      return;
    }
    sock.send(raw);
  };
  const send = (msg: object) => send_on(ws, msg);
  let told = "";
  const tell = () => {
    const mcp = servers();
    if (mcp !== null && mcp !== told && ws?.readyState === WebSocket.OPEN) {
      told = mcp;
      send({ $: "servers", id: crypto.randomUUID(), mcp: JSON.parse(mcp) as unknown });
    }
  };
  setInterval(tell, LOOK);
  const open = () => {
    const sock = (ws = new Client.Socket(url.replace(/^http/, "ws") + "/ws" + query, { headers: Client.auth(token) }));
    let heard = Date.now();
    let up = false;
    let opened = 0;
    let joined = false;
    let next: number | null = RETRY;
    const tick = setInterval(() => Date.now() - heard > PING && sock.close(), PING / 2);
    sock.onopen = () => {
      up = true;
      opened = Date.now();
      Service.ready("device");
      outs.forEach((msg) => send_on(sock, msg));
      told = "";
      tell();
      JOBS.changed();
    };
    sock.onmessage = (ev) => {
      heard = Date.now();
      if (ev.data === TICK) {
        return;
      }
      const msg = JSON.parse(String(ev.data)) as Server;
      if (msg.$ === "job" && !jobs.has(msg.id) && ![...outs.values()].some((o) => o.$ === "out" && o.job === msg.id)) {
        void job(msg.id, msg.job);
      } else if (msg.$ === "jobs") {
        jobs.forEach((abort, id) => msg.ids.includes(id) || abort.abort());
      } else if (msg.$ === "ack") {
        const out = outs.get(msg.id);
        // a report the server couldn't take goes again, under its id
        const mark = marks.get(msg.id);
        if (out?.$ === "done" && msg.error !== undefined) {
          console.error("ki: the server couldn't take a job's report (" + msg.error + "): it goes again in " + SLOW / 1000 + " s");
          setTimeout(() => outs.get(out.id) === out && send(out), SLOW);
        } else {
          outs.delete(msg.id);
          marks.delete(msg.id);
          if (mark !== undefined) {
            Machine.reported(mark);
          }
        }
      } else if (msg.$ === "error" && !joined) {
        const old = (msg.wire ?? 0) > WIRE;
        if (refused !== old) {
          console.error("ki: " + (old ? "this device's ki is older than the server: run `ki update`; it stops trying till then" : "the server runs an older ki than this device: run `ki update` there; trying again every " + SLOW / 1000 + " s"));
        }
        [refused, next] = [old, old ? null : SLOW];
        sock.close();
      } else if (msg.$ === "note" || msg.$ === "error") {
        console.error("ki: " + msg.text);
      }
      if (msg.$ !== "error") {
        [joined, refused] = [true, null];
      }
    };
    sock.onclose = async () => {
      if (quitting) {
        process.exit(0);
      }
      clearInterval(tick);
      ws = null;
      Mcp.lost();
      if (!up && !await Client.signed(url, token)) {
        Client.fail("this device is signed out: run ki device to sign it in again");
      }
      const delay = next === RETRY && joined && Date.now() - opened >= RETRY ? FAST : next;
      if (delay !== null) {
        setTimeout(open, delay);
      }
    };
  };
  const job = async (id: string, job: Job) => {
    const abort = new AbortController();
    jobs.set(id, abort);
    let out: Out;
    try {
      out = await run_job(job, url, token, abort.signal);
    } catch (err) {
      out = { text: err_why(err), fail: true };
    } finally {
      jobs.delete(id);
    }
    const act = { $: "out" as const, id: crypto.randomUUID(), job: id, out };
    outs.set(act.id, act);
    send(act);
  };
  JOBS.changed = () => send({ $: "running", id: crypto.randomUUID(), jobs: [...JOBS.running.values()] });
  JOBS.ended = (job, text, id, mark) => {
    const done = { $: "done" as const, id, agent: job.agent, text: JOB + job.id + "] " + name + ": " + text };
    outs.set(done.id, done);
    marks.set(done.id, mark);
    send(done);
  };
  await Machine.adopt(Bun.hash(url + "\n" + name).toString(36));
  on_stop(() => {
    if (quitting) {
      return;
    }
    quitting = true;
    if (ws?.readyState !== WebSocket.OPEN) {
      process.exit(0);
    }
    ws.close(QUIT);
    setTimeout(() => process.exit(0), BYE);
  });
  open();
}

function run_job(job: Job, url: string, token: string, signal: AbortSignal): Promise<Out> {
  if (job.name === "upload") {
    return upload(job, url, token, signal);
  }
  if (job.name === "download") {
    return download(job, url, token, signal);
  }
  if (job.name === "view_media") {
    return view_media(job, url, token, signal);
  }
  if (job.name === "mcp") {
    return Mcp.here(job.input, signal).catch((err: unknown) => ({ text: err_why(err), fail: true }));
  }
  return Machine.run(job, signal);
}

function on_stop(stop: () => void): void {
  for (const sig of Service.STOP_SIGNALS) {
    process.on(sig, stop);
  }
}

async function view_media(job: Job, url: string, token: string, signal: AbortSignal): Promise<Out> {
  if (signal.aborted) {
    return { text: "Stopped.", fail: true };
  }
  const cwd = Machine.agent_dir(job.cwd);
  const shown = text_of(job.input.path);
  const file = Machine.at(cwd, shown);
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(file, { throwIfNoEntry: false });
  } catch (err) {
    return { text: err_why(err), fail: true };
  }
  if (stat === undefined || !stat.isFile()) {
    return { text: stat === undefined ? "No file " + shown + "." : shown + " is not a file.", fail: true };
  }
  if (stat.size === 0) {
    return { text: shown + " is empty (0 bytes).", fail: true };
  }
  let head: Buffer;
  try {
    head = Machine.head(file, MEDIA_HEAD);
  } catch (err) {
    return { text: err_why(err), fail: true };
  }
  const route = text_of(job.input.route, "current model");
  const max_bytes = typeof job.input.max_bytes === "number" && job.input.max_bytes > 0 ? job.input.max_bytes : null;
  const img = image_kind(head);
  if (img !== null) {
    try {
      const data = fs.readFileSync(file);
      const out = await Machine.image(data, img, Machine.side(job.input.max_side));
      if (out === null) {
        return { text: "Not a readable " + img + " (" + data.length + " bytes).", fail: true };
      }
      const raw_bytes = out.imgs?.[0] === undefined ? 0 : Buffer.from(out.imgs[0].data, "base64").length;
      if (max_bytes !== null && raw_bytes > max_bytes) {
        return { text: shown + " is " + bytes_over(raw_bytes, max_bytes) + ", over " + route + "'s " + bytes_label(max_bytes) + " per-item limit.", fail: true };
      }
      return out;
    } catch (err) {
      return { text: err_why(err), fail: true };
    }
  }
  const info = detect_media_file(file, head, { follow: true });
  if (info === null) {
    return { text: "Not a supported image or media file (images: png, jpeg, gif, webp; video: mp4, webm, mpeg, mov; audio: wav, mp3, ogg, m4a, webm; file: pdf).", fail: true };
  }
  const accept = Array.isArray(job.input.accept) ? job.input.accept.map(String) : [];
  const resolved = media_resolve(info.type, accept);
  if (resolved === undefined) {
    return { text: media_unsupported(info.kind, info.type, accept, route), fail: true };
  }
  if (max_bytes !== null && stat.size > max_bytes) {
    return { text: shown + " is " + bytes_over(stat.size, max_bytes) + ", over " + route + "'s " + bytes_label(max_bytes) + " per-item limit.", fail: true };
  }
  const upload = text_of(job.input.upload);
  if (upload === "") {
    return { text: "No upload slot for view_media.", fail: true };
  }
  const q = new URLSearchParams({ token: upload, name: path.basename(file), type: resolved.type, kind: resolved.kind, ext: resolved.ext });
  try {
    const res = await fetch(url + "/api/view?" + q.toString(), { method: "POST", headers: Client.auth(token), body: Bun.file(file), signal });
    const out: unknown = await res.json().catch(() => null);
    if (res.ok && typeof out === "object" && out !== null && "ok" in out && out.ok === true) {
      const size = "size" in out && typeof out.size === "number" ? out.size : stat.size;
      return { text: "[" + resolved.kind + " " + resolved.type + ", " + bytes_label(size) + "]", fail: false };
    }
    const err = typeof out === "object" && out !== null && "error" in out && typeof out.error === "string" ? out.error : "HTTP " + res.status;
    return { text: err, fail: true };
  } catch (err) {
    return { text: signal.aborted ? "Stopped." : "Can't reach the server: " + err_why(err), fail: true };
  }
}

async function upload(job: Job, url: string, token: string, signal: AbortSignal): Promise<{ text: string; fail: boolean }> {
  const cwd = Machine.agent_dir(job.cwd);
  const lines: string[] = [];
  let fail = false;
  for (const p of [job.input.paths ?? []].flat().map(String)) {
    const out = await upload_one(Machine.at(cwd, p), p, url + "/api/media?who=" + encodeURIComponent(job.cwd) + "&name=", token, signal);
    fail ||= "error" in out;
    const stored = "error" in out ? "" : out.url;
    lines.push("error" in out ? out.error : (media_kind(stored) === null ? "" : "!") + "[" + path.basename(p).replace(/[[\]\\\n]/g, "") + "](" + stored + ")");
  }
  return { text: lines.join("\n"), fail };
}

async function upload_one(file: string, shown: string, url: string, token: string, signal: AbortSignal): Promise<{ url: string } | { error: string }> {
  if (signal.aborted) {
    return { error: "Stopped." };
  }
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isFile()) {
    return { error: stat === undefined ? "No file " + shown + "." : shown + " is not a file." };
  }
  try {
    const res = await fetch(url + encodeURIComponent(path.basename(file)), { method: "POST", headers: Client.auth(token), body: Bun.file(file), signal });
    const out: unknown = await res.json().catch(() => null);
    if (typeof out === "object" && out !== null && "name" in out && typeof out.name === "string") {
      return { url: "url" in out && typeof out.url === "string" ? out.url : "/media/" + out.name };
    }
    return { error: typeof out === "object" && out !== null && "error" in out && typeof out.error === "string" ? out.error : "HTTP " + res.status };
  } catch (err) {
    return { error: signal.aborted ? "Stopped." : "Can't reach the server: " + (err instanceof Error ? err.message : String(err)) };
  }
}

async function download(job: Job, url: string, token: string, signal: AbortSignal): Promise<{ text: string; fail: boolean }> {
  if (signal.aborted) {
    return { text: "Stopped.", fail: true };
  }
  const raw = text_of(job.input.url).trim();
  const parsed = media_url(raw);
  if (parsed === null) {
    return { text: "Invalid media URL: " + raw + " (expected a /media/... or /image/... path from the chat media store).", fail: true };
  }
  const cwd = Machine.agent_dir(job.cwd);
  const given = typeof job.input.path === "string" ? job.input.path.trim() : "";
  let dest = given === "" ? path.join(cwd, parsed.name) : Machine.at(cwd, given);
  const stat = fs.statSync(dest, { throwIfNoEntry: false });
  if (given !== "" && (stat?.isDirectory() || /[/\\]$/.test(given))) {
    dest = path.join(dest, parsed.name);
  }
  let res: Response;
  try {
    res = await fetch(url + "/api/media?url=" + encodeURIComponent(parsed.path), { headers: Client.auth(token), signal });
  } catch (err) {
    return { text: signal.aborted ? "Stopped." : "Can't reach the server: " + err_why(err), fail: true };
  }
  if (!res.ok) {
    const out: unknown = await res.json().catch(() => null);
    const err = typeof out === "object" && out !== null && "error" in out && typeof out.error === "string" ? out.error : "HTTP " + res.status;
    return { text: err, fail: true };
  }
  if (res.body === null) {
    return { text: "Empty response from server.", fail: true };
  }
  const dir = path.dirname(dest);
  let tmp = "";
  let fh: fs.promises.FileHandle | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let drained = false;
  let bytes = 0;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp_path = path.join(dir, ".ki-dl-" + crypto.randomUUID() + ".tmp");
    fh = await fs.promises.open(tmp_path, "wx", 0o600);
    tmp = tmp_path;
    reader = res.body.getReader();
    for (;;) {
      if (signal.aborted) {
        throw new Error("Stopped.");
      }
      const { done, value } = await reader.read();
      if (done) {
        drained = true;
        break;
      }
      for (let off = 0; off < value.byteLength; ) {
        const { bytesWritten } = await fh.write(value, off, value.byteLength - off);
        off += bytesWritten;
      }
      bytes += value.byteLength;
    }
    reader.releaseLock();
    reader = null;
    await fh.close();
    fh = null;
    if (signal.aborted) {
      throw new Error("Stopped.");
    }
    if (!WIN) {
      const existing = fs.lstatSync(dest, { throwIfNoEntry: false });
      if (existing !== undefined && existing.isFile()) {
        fs.chmodSync(tmp, existing.mode & 0o777);
      }
    }
    move_over(tmp, dest);
    tmp = "";
    return { text: "Saved " + dest + " (" + bytes_label(bytes) + ")", fail: false };
  } catch (err) {
    if (reader !== null) {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    } else if (!drained) {
      await res.body.cancel().catch(() => {});
    }
    if (fh !== null) {
      await fh.close().catch(() => {});
    }
    if (tmp !== "") {
      fs.rmSync(tmp, { force: true });
    }
    return { text: signal.aborted ? "Stopped." : err_why(err), fail: true };
  }
}

let said = "";
function servers(): string | null {
  try {
    const file: unknown = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, "utf8")) : {};
    let mcp: unknown = get(file, "mcp") || {};
    if (typeof mcp === "string") {
      mcp = JSON.parse(mcp.trim().startsWith("{") ? mcp : fs.readFileSync(Machine.home(mcp.trim()), "utf8"));
    }
    said = "";
    return JSON.stringify(mcp);
  } catch (err) {
    // not the parser's why: it may quote a secret
    const why = err instanceof SyntaxError ? "isn't JSON" : "can't be read (" + (err_code(err) ?? String(err)) + ")";
    if (why !== said) {
      said = why;
      console.error("ki: " + FILE + " or its mcp " + why + ": the MCP servers told stay as they were");
    }
    return null;
  }
}
