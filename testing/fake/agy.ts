import * as fs from "node:fs";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { get, list, rec, str } from "../../Json.ts";
import { agy_quota_warning } from "./cases.ts";
import { CONTROL, type Order } from "./server.ts";

// the rig's Antigravity CLI (google-sub, #202): `agy acp` as Ki runs it,
// answering as the fake server says (server.ts agy), Ki's tools called
// through Ki's MCP server as agy calls them; `agy acp --login` takes any
// code. Its shapes are agy 1.5.13's (seen 2026-11-20 on a real Google AI
// Pro plan), agy 1.5.21's quota warning text + end_turn shape (seen
// 2026-12-03, #249) and its tool result images (seen 2026-12-06, #264):
// one over about 10 KB is put in a file, the model given only its path;
// other errors' words are the fake's own

type Rpc = { jsonrpc: "2.0"; id?: number; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string } };

const HOME = process.env.HOME ?? "/tmp";
const SIGNED = path.join(HOME, ".gemini", "fake-sign-in.json");
const STATE = path.join(HOME, ".gemini", "antigravity-cli");

// each model and the thinking levels agy offers it
const MODELS: Array<[string, string, string[]]> = [
  ["gemini-4-neon", "Gemini 4 Neon", ["low", "medium", "high", "xhigh"]],
  ["gemini-4-carbon", "Gemini 4 Carbon", ["low", "medium", "high"]],
  ["gemini-helium", "Gemini Helium", ["low", "medium", "high", "xhigh"]],
  ["gemini-4-hydrogen", "Gemini 4 Hydrogen", ["low", "medium", "high", "xhigh"]],
  ["claude-opus-5-5", "Claude Opus 5.5", ["low", "medium", "high"]],
  ["claude-sonnet-5-5", "Claude Sonnet 5.5", ["low", "medium", "high"]],
];
const LEVEL: Record<string, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra" };
const ROOM = 1048576;
const INLINE = 10240;
const ITEM_MAX = 20 * 1024 * 1024;

type Live = { id: number; steers: unknown[]; cancel: () => void; signal: AbortSignal };

const sessions = new Map<string, { cwd: string; mcp: string; eager: string[]; tools: string[]; model: string; level: string; live: Live | null; history: string[]; prompts: number; step_idx: number }>();

function proto_varint(n: number): number[] {
  const out: number[] = [];
  let v = n >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}

function proto_bytes(field: number, data: Uint8Array): Uint8Array {
  const head = [...proto_varint((field << 3) | 2), ...proto_varint(data.length)];
  const out = new Uint8Array(head.length + data.length);
  out.set(head, 0);
  out.set(data, head.length);
  return out;
}

function proto_str(field: number, s: string): Uint8Array {
  return proto_bytes(field, Buffer.from(s, "utf8"));
}

function proto_concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// realistic Antigravity step_type 17 protobuf BLOB with framing bytes,
// generic wrapper, doubled error, and Go stack trace (#385)
function encode_proto_error(payload: string): Uint8Array {
  const stack = "\ngoroutine 1 [running]:\nruntime/debug.Stack()\n\t/usr/local/go/src/runtime/debug/stack.go:24 +0x5e\ngoogle.golang.org/antigravity/internal/agent.(*Runner).Run(0xc0001a2000)\n\t/workspace/internal/agent/runner.go:412 +0x1b4\n";
  const inner = proto_concat(
    proto_str(1, payload),
    proto_str(2, "Agent execution terminated due to error."),
    proto_str(3, payload + "\n" + payload + stack),
  );
  return proto_concat(
    new Uint8Array([0x08, 0x01, 0x10, 0x04]),
    proto_str(3, "Agent execution terminated due to error."),
    proto_bytes(4, inner),
  );
}

function write_step(sessionId: string, step_type: number, status: number, payload: string, raw_blob_b64?: string): void {
  const s = sessions.get(sessionId);
  if (s === undefined) {
    return;
  }
  const dir = path.join(STATE, "conversations");
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(path.join(dir, sessionId + ".db"));
  try {
    db.run("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL, step_payload BLOB NOT NULL)");
    s.step_idx += 1;
    const blob = raw_blob_b64 !== undefined
      ? Buffer.from(raw_blob_b64, "base64")
      : step_type === 17
        ? encode_proto_error(payload)
        : proto_str(1, payload);
    db.query("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)").run(s.step_idx, step_type, status, blob);
  } finally {
    db.close();
  }
}
const PRELOAD_MS = 5000;

function send(m: Omit<Rpc, "jsonrpc">): void {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
}

function update(sessionId: string, u: object): void {
  send({ method: "session/update", params: { sessionId, update: u } });
}

function options(model: string, level: string): object[] {
  const levels = MODELS.find(([id]) => id === model)?.[2] ?? [];
  return [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: MODELS.map(([value, name]) => ({ value, name })) },
    { id: "thought_level", name: "Thinking Level", category: "thought_level", type: "select", currentValue: level, options: levels.map((value) => ({ value, name: LEVEL[value] })) },
  ];
}

async function mcp(url: string, method: string, params: object, signal?: AbortSignal): Promise<unknown> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal });
  return get(await res.json(), "result");
}

function chunks(text: string): string[] {
  return text.match(/(\S+\s*){1,3}|\s+/g) ?? [""];
}

type MediaSummary = { type: string; mimeType: string; uri?: string; size: number; sha256: string };

function inspect_media(parts: unknown[]): { items: MediaSummary[]; error: string | null } {
  const items: MediaSummary[] = [];
  for (const part of parts) {
    const kind = str(get(part, "type"));
    if (kind === "image" || kind === "audio") {
      const mimeType = str(get(part, "mimeType")) ?? "";
      const data = str(get(part, "data")) ?? "";
      const buf = Buffer.from(data, "base64");
      if (buf.length > ITEM_MAX) {
        return { items, error: "media exceeds 20MB limit" };
      }
      items.push({ type: kind, mimeType, size: buf.length, sha256: new Bun.CryptoHasher("sha256").update(buf).digest("hex") });
    } else if (kind === "resource") {
      const r = get(part, "resource");
      const mimeType = str(get(r, "mimeType")) ?? "";
      const uri = str(get(r, "uri")) ?? "";
      const blob = str(get(r, "blob")) ?? "";
      const buf = Buffer.from(blob, "base64");
      if (buf.length > ITEM_MAX) {
        return { items, error: "media exceeds 20MB limit" };
      }
      items.push({ type: "resource", mimeType, uri, size: buf.length, sha256: new Bun.CryptoHasher("sha256").update(buf).digest("hex") });
    }
  }
  return { items, error: null };
}

async function prompt(id: number, sessionId: string, parts: unknown[]): Promise<void> {
  const s = sessions.get(sessionId);
  if (s === undefined) {
    send({ id, error: { code: -32602, message: "session not found" } });
    return;
  }
  const checked = inspect_media(parts);
  if (checked.error !== null) {
    send({ id, error: { code: -32602, message: checked.error } });
    return;
  }
  const texts = parts.map((p) => str(get(p, "text")) ?? "").filter((t) => t !== "");
  if (s.live !== null) {
    const live = s.live;
    const cfg_file = path.join(HOME, ".gemini", "steer-ack.json");
    let cfg: { delay_ms?: number; wedge?: boolean; media_only?: boolean } | null = null;
    if (fs.existsSync(cfg_file)) {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(cfg_file, "utf8"));
        if (rec(parsed)) {
          cfg = {
            delay_ms: typeof parsed.delay_ms === "number" ? parsed.delay_ms : undefined,
            wedge: parsed.wedge === true,
            media_only: parsed.media_only === true,
          };
        }
      } catch {}
    }
    if (cfg !== null && (cfg.media_only !== true || checked.items.length > 0)) {
      if (cfg.wedge === true) {
        return;
      }
      if ((cfg.delay_ms ?? 0) > 0) {
        const ms = cfg.delay_ms ?? 0;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          live.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
        if (live.signal.aborted || s.live !== live) {
          send({ id, result: { stopReason: "cancelled" } });
          return;
        }
      }
    }
    // real agy 1.5.21+ resolves the superseded session/prompt immediately with
    // end_turn and hands the rest of the turn to the latest prompt id
    send({ id: live.id, result: { stopReason: "end_turn" } });
    live.id = id;
    live.steers.push(...parts);
    return;
  }
  const stop = new AbortController();
  const live: Live = { id, steers: [], cancel: () => stop.abort(), signal: stop.signal };
  s.live = live;
  const agent = fs.readFileSync(path.join(s.cwd, ".agents", "agents", "ki.md"), "utf8");
  const system = agent.replace(/^---[\s\S]*?\n---\n/, "");
  // (its own tools, as the agent file names them: search_web, or none)
  const own = /^tools:((?:\n {2}- .*)*)/m.exec(agent)?.[1].split("\n  - ").slice(1) ?? [];
  const tools = s.tools;
  s.prompts += 1;
  const history = s.history;
  history.push(...parts.map((p) => str(get(p, "text")) ?? JSON.stringify(p)));
  let step_parts = parts;
  let latest = (texts.at(-1)?.replace(/<chat>[\s\S]*<\/chat>/, "").split(/^A new message from [^:\n]+:$/m).pop() ?? "").trim();
  const usage = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 0 };
  const take_steers = () => {
    const got = live.steers.splice(0);
    history.push(...got.map((p) => str(get(p, "text")) ?? JSON.stringify(p)));
    return { parts: got, texts: got.map((p) => str(get(p, "text")) ?? "").filter((t) => t !== "") };
  };
  try {
    for (;;) {
      const media = inspect_media(step_parts).items;
      const hooks_present = fs.existsSync(path.join(s.cwd, ".agents", "hooks.json"));
      const res = await fetch("http://127.0.0.1:" + CONTROL + "/agy", { method: "POST", body: JSON.stringify({ pid: process.pid, sessionId, prompts: s.prompts, model: s.model, level: s.level, system, tools, eager_mcp: s.eager, hooks_present, latest, first: texts[0] ?? "", parts: step_parts, media, segs: [system, tools.join(), ...history] }) });
      const { order, used } = (await res.json()) as { order: Order; used: { input: number; read: number; write: number } };
      if (order.what === "error") {
        if (order.think !== undefined) {
          chunks(order.think || "Thinking it over.").forEach((text) => update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } }));
          await Bun.sleep(30);
        }
        if (order.kind === "usage-limit" || order.db_step !== undefined || order.stop_reason !== undefined) {
          const warning = order.text ?? (order.kind === "usage-limit" ? agy_quota_warning(order.reset) : "");
          const prefix = order.prefix ?? "";
          const stop_reason = order.stop_reason ?? "end_turn";
          if (order.no_db !== true) {
            const step = order.db_step ?? { step_type: 17, status: 4, payload: warning.trim().replace(/^⚠[\uFE0E\uFE0F]?\s*/, "") || "RESOURCE_EXHAUSTED (code 429): quota reached" };
            write_step(sessionId, step.step_type, step.status ?? 4, step.payload, step.raw_blob_b64);
          }
          const meta_obj = { code: 429, message: warning.trim(), ...(order.meta_extra ?? {}) };
          if (order.meta === "result") {
            if (prefix !== "") {
              for (const text of chunks(prefix)) {
                update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
                await Bun.sleep(15);
              }
            }
            const had = usage.inputTokens + usage.cachedReadTokens > 0;
            if (had) {
              usage.totalTokens = usage.inputTokens + usage.cachedReadTokens + usage.outputTokens;
            }
            send({ id: live.id, result: { stopReason: stop_reason, ...(had ? { usage } : {}), _meta: meta_obj } });
            return;
          }
          if (order.meta === "update") {
            if (prefix !== "") {
              for (const text of chunks(prefix)) {
                update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
                await Bun.sleep(15);
              }
            }
            update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: warning }, _meta: meta_obj });
            const had = usage.inputTokens + usage.cachedReadTokens > 0;
            if (had) {
              usage.totalTokens = usage.inputTokens + usage.cachedReadTokens + usage.outputTokens;
            }
            send({ id: live.id, result: { stopReason: stop_reason, ...(had ? { usage } : {}) } });
            return;
          }
          if (prefix !== "" || warning !== "") {
            const parts_out = order.split
              ? [...(prefix === "" ? [] : [prefix]), ...(warning === "" ? [] : warning.match(/[\r\n]|⚠|[\uFE0E\uFE0F]|[^\uFE0E\uFE0F\r\n⚠]{1,8}/g) ?? [warning])]
              : [prefix + warning];
            for (const text of parts_out) {
              update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
              await Bun.sleep(15);
            }
          }
          const had = usage.inputTokens + usage.cachedReadTokens > 0;
          if (had) {
            usage.totalTokens = usage.inputTokens + usage.cachedReadTokens + usage.outputTokens;
          }
          send({ id: live.id, result: { stopReason: stop_reason, ...(had ? { usage } : {}) } });
          return;
        }
        const words: Record<string, string> = {
          "rate-limit"      : "Resource exhausted: too many requests, please retry later.",
          "prompt-too-long" : "The request has too many input tokens for this model.",
          overloaded        : "The model is overloaded. Please try again later.",
          "auth-expired"    : "Authentication required",
        };
        send({ id: live.id, error: { code: -32000, message: words[order.kind] } });
        return;
      }
      usage.inputTokens += used.input;
      usage.cachedReadTokens += used.read;
      usage.cachedWriteTokens += used.write;
      const step_used = used.input + used.read + used.write;
      const mode = order.what === "reply" || order.what === "tool" ? order.usage : undefined;
      if (mode === undefined || mode === "dup") {
        update(sessionId, { sessionUpdate: "usage_update", used: step_used, size: ROOM });
      } else if (mode === "zero") {
        update(sessionId, { sessionUpdate: "usage_update", used: 0, size: ROOM });
      }
      if (order.what === "stall") {
        await new Promise((ok) => {
          setTimeout(ok, order.ms);
          stop.signal.addEventListener("abort", ok);
        });
      }
      if (stop.signal.aborted) {
        send({ id: live.id, result: { stopReason: "cancelled", usage } });
        return;
      }
      const think = order.what === "reply" ? order.think : undefined;
      if (think !== undefined) {
        const pace = order.what === "reply" ? order.pace ?? 0 : 0;
        if (pace === 0) {
          await Bun.sleep(3000);
        }
        chunks(think || "Thinking it over.").forEach((text) => update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } }));
        if (pace > 0) {
          await new Promise((ok) => {
            setTimeout(ok, pace);
            stop.signal.addEventListener("abort", ok);
          });
        }
        if (stop.signal.aborted) {
          send({ id: live.id, result: { stopReason: "cancelled", usage } });
          return;
        }
      }
      if (order.what !== "tool") {
        const reply_text = order.what === "reply" ? order.text : "ok";
        const pace = order.what === "reply" ? order.pace ?? 15 : 15;
        for (const text of chunks(reply_text)) {
          if (stop.signal.aborted) {
            send({ id: live.id, result: { stopReason: "cancelled", usage } });
            return;
          }
          update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
          await Bun.sleep(pace);
        }
        if ((order.what === "reply" ? order.no_db : undefined) !== true) {
          write_step(sessionId, 15, 3, JSON.stringify({ response: reply_text }));
        }
        history.push(reply_text);
        if (mode === "after") {
          update(sessionId, { sessionUpdate: "usage_update", used: step_used + Math.ceil(reply_text.length / 4), size: ROOM });
        }
        const steered = take_steers();
        if (steered.parts.length > 0 && !stop.signal.aborted) {
          step_parts = steered.parts;
          latest = steered.texts.join("\n\n");
          continue;
        }
        usage.totalTokens = usage.inputTokens + usage.cachedReadTokens + usage.outputTokens;
        send({ id: live.id, result: { stopReason: stop.signal.aborted ? "cancelled" : "end_turn", usage } });
        return;
      }
      if (order.no_db !== true) {
        write_step(sessionId, 14, 3, JSON.stringify({ calls: order.calls.map(([name]) => name) }));
      }
      const results: string[] = [];
      const seen: unknown[] = [];
      const run_one = async ([name, input]: [string, unknown]) => {
        const callId = "call_" + String(Math.floor(Math.random() * 1e18));
        const args = rec(input) ? input : {};
        if (name === "web_search" && !own.includes("search_web")) {
          results.push("search_web: no such tool");
          return;
        }
        if (name === "web_search") {
          const fake_status = str(args._fake_status);
          const query = str(args.query) ?? "";
          const call = { toolCallId: callId, name: "search_web", args: { query }, kind: "search", title: JSON.stringify(query) + " on Web", rawInput: { query } };
          update(sessionId, { sessionUpdate: "tool_call", status: "in_progress", ...call });
          await Bun.sleep(fake_status === undefined ? 1000 : 50);
          if (fake_status !== "orphan") {
            update(sessionId, { sessionUpdate: "tool_call_update", status: fake_status ?? "completed", ...call });
          }
          history.push("search_web " + JSON.stringify({ query }), fake_status ?? "searched " + query);
          results.push(fake_status ?? "searched " + query);
          return;
        }
        const fake_status = str(args._fake_status);
        const clean_args = fake_status === undefined ? args : Object.fromEntries(Object.entries(args).filter(([k]) => k !== "_fake_status"));
        const raw = { ...clean_args, toolSummary: "Calling " + name };
        const call = { toolCallId: callId, name: "mcp_ki_" + name, args: raw, kind: "other", title: "Run mcp_ki_" + name, rawInput: raw };
        update(sessionId, { sessionUpdate: "tool_call", status: "in_progress", ...call });
        if (fake_status !== undefined) {
          if (fake_status !== "orphan") {
            update(sessionId, { sessionUpdate: "tool_call_update", status: fake_status, ...call });
          }
          history.push(name + " " + JSON.stringify(clean_args), fake_status);
          results.push(fake_status);
          return;
        }
        if (!s.tools.includes(name)) {
          const text = "Tool not found: " + call.name;
          update(sessionId, { sessionUpdate: "tool_call_update", status: "failed", ...call, content: [{ type: "content", content: { type: "text", text } }] });
          history.push(name + " " + JSON.stringify(clean_args), text);
          results.push(text);
          return;
        }
        const out = await mcp(s.mcp, "tools/call", { name, arguments: raw });
        const parts = list(get(out, "content"));
        const kept = parts.filter((c) => get(c, "type") === "image" && (str(get(c, "data")) ?? "").length * 0.75 <= INLINE);
        const files = parts.filter((c) => get(c, "type") === "image" && !kept.includes(c)).map((_, k) => "[Resource offloaded to file://" + s.cwd + "/.system_generated/steps/" + callId + "/media_" + k + ".png]");
        const text = [...parts.filter((c) => get(c, "type") === "text").map((c) => str(get(c, "text")) ?? ""), ...files].join("\n");
        seen.push(...kept);
        update(sessionId, { sessionUpdate: "tool_call_update", status: get(out, "isError") === true ? "failed" : "completed", ...call, content: [{ type: "content", content: { type: "text", text } }] });
        history.push(name + " " + JSON.stringify(args), text);
        results.push(text);
      };
      if ((order.pace ?? 0) === 0 && order.calls.length > 1) {
        if (stop.signal.aborted) {
          send({ id: live.id, result: { stopReason: "cancelled", usage } });
          return;
        }
        await Promise.all(order.calls.map(run_one));
      } else {
        for (const one of order.calls) {
          if (stop.signal.aborted) {
            send({ id: live.id, result: { stopReason: "cancelled", usage } });
            return;
          }
          await run_one(one);
          await Bun.sleep(order.pace ?? 0);
        }
      }
      if (mode === "late" || mode === "dup") {
        update(sessionId, { sessionUpdate: "usage_update", used: step_used, size: ROOM });
      }
      if (stop.signal.aborted) {
        send({ id: live.id, result: { stopReason: "cancelled", usage } });
        return;
      }
      const steered = take_steers();
      step_parts = [...seen, ...steered.parts];
      latest = [...results, ...steered.texts].join("\n");
    }
  } finally {
    if (s.live === live) {
      s.live = null;
    }
  }
}

function login(): void {
  process.stdout.write("Open this link in a browser to log in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?client_id=fake\n\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\n");
  const code = fs.readFileSync(0, "utf8").split("\n")[0].trim();
  if (code === "") {
    console.log("login cancelled: no authorization code was entered");
    return;
  }
  fs.mkdirSync(path.dirname(SIGNED), { recursive: true });
  fs.writeFileSync(SIGNED, JSON.stringify({ email: "tester@example.com" }));
  console.log("Logged in.");
}

async function call(m: Rpc): Promise<void> {
  const id = m.id ?? 0;
  const p = m.params;
  const sessionId = str(get(p, "sessionId")) ?? "";
  switch (m.method) {
    case "initialize": {
      send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true, audio: true, embeddedContext: true }, sessionCapabilities: { close: {} }, mcpCapabilities: { http: true }, auth: { logout: {} } }, agentInfo: { name: "Antigravity ACP Server", version: "fake" }, authMethods: [{ id: "oauth-personal", name: "Log in with Google" }] } });
      return;
    }
    case "session/new": {
      if (!fs.existsSync(SIGNED)) {
        send({ id, error: { code: -32000, message: "Authentication required" } });
        return;
      }
      const sid = crypto.randomUUID();
      const cwd = str(get(p, "cwd")) ?? process.cwd();
      const http = list(get(p, "mcpServers")).find((s) => get(s, "type") === "http");
      const mcp_url = str(get(http, "url")) ?? "";
      const eager = list(get(get(get(p, "_meta"), "antigravity"), "eagerMcpServers")).map((v) => str(v) ?? "").filter((v) => v !== "");
      let preloaded: string[] = [];
      // test toggle: touch ~/.gemini/skip-preload to simulate session/new skipping MCP preload
      if (mcp_url !== "" && !fs.existsSync(path.join(HOME, ".gemini", "skip-preload"))) {
        try {
          const timeout = AbortSignal.timeout(PRELOAD_MS);
          await mcp(mcp_url, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agy", version: "fake" } }, timeout);
          preloaded = list(get(await mcp(mcp_url, "tools/list", {}, timeout), "tools")).map((t) => str(get(t, "name")) ?? "");
        } catch {}
      }
      sessions.set(sid, { cwd, mcp: mcp_url, eager, tools: preloaded, model: "gemini-4-neon", level: "high", live: null, history: [], prompts: 0, step_idx: 0 });
      fs.mkdirSync(path.join(STATE, "brain", sid), { recursive: true });
      fs.mkdirSync(path.join(STATE, "annotations"), { recursive: true });
      fs.writeFileSync(path.join(STATE, "annotations", sid + ".pbtxt"), "");
      const available = MODELS.flatMap(([model, name, levels]) => (levels.length === 0 ? [{ modelId: model, name }] : levels.map((l) => ({ modelId: model + "-" + l, name: name + " (" + LEVEL[l] + ")" }))));
      send({ id, result: { sessionId: sid, models: { availableModels: available, currentModelId: "gemini-4-neon-high" }, configOptions: options("gemini-4-neon", "high"), _meta: { antigravity: { tier: { name: "Google AI Pro", id: "g1-pro-tier" } } } } });
      update(sid, { sessionUpdate: "usage_update", used: 0, size: ROOM });
      return;
    }
    case "session/set_config_option": {
      const s = sessions.get(sessionId);
      const value = str(get(p, "value")) ?? "";
      const model = MODELS.find(([m]) => m === (get(p, "configId") === "model" ? value : s?.model));
      if (s === undefined || model === undefined) {
        send({ id, error: { code: -32602, message: "Unknown model " + JSON.stringify(value) } });
        return;
      }
      if (get(p, "configId") === "thought_level" && !model[2].includes(value)) {
        send({ id, error: { code: -32602, message: "Thinking level " + JSON.stringify(value) + " is not offered for model " + JSON.stringify(model[1]) } });
        return;
      }
      if (get(p, "configId") === "model") {
        s.model = value;
      } else {
        s.level = value;
      }
      send({ id, result: { configOptions: options(s.model, s.level) } });
      return;
    }
    case "session/prompt": {
      await prompt(id, sessionId, list(get(p, "prompt")));
      return;
    }
    case "session/cancel": {
      sessions.get(sessionId)?.live?.cancel();
      return;
    }
    case "session/close": {
      sessions.delete(sessionId);
      send({ id, result: {} });
      return;
    }
    case "logout": {
      fs.rmSync(SIGNED, { force: true });
      send({ id, result: {} });
      return;
    }
  }
  if (m.id !== undefined) {
    send({ id, error: { code: -32601, message: "Method not found: " + String(m.method) } });
  }
}

if (process.argv.includes("--login")) {
  login();
} else if (process.argv[2] === "acp") {
  let buf = "";
  for await (const chunk of process.stdin) {
    buf += new TextDecoder().decode(chunk as Uint8Array);
    for (let k = buf.indexOf("\n"); k >= 0; k = buf.indexOf("\n")) {
      const line = buf.slice(0, k);
      buf = buf.slice(k + 1);
      void call(JSON.parse(line) as Rpc);
    }
  }
}
