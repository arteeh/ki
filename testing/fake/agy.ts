import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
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
  ["gemini-4-argon", "Gemini 4 Argon", ["low", "medium", "high"]],
  ["gemini-3.8-flash", "Gemini 3.8 Flash", ["low", "medium", "high"]],
  ["gpt-oss-120b-medium", "GPT-OSS 120B (Medium)", []],
];
const LEVEL: Record<string, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra" };
const ROOM = 1048576;
const INLINE = 10240;

type Live = { id: number; steers: unknown[]; cancel: () => void };

const sessions = new Map<string, { cwd: string; mcp: string; model: string; level: string; live: Live | null }>();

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

async function mcp(url: string, method: string, params: object): Promise<unknown> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return get(await res.json(), "result");
}

function chunks(text: string): string[] {
  return text.match(/(\S+\s*){1,3}|\s+/g) ?? [""];
}

type HookMedia = { mimeType: string; uri: string; size: number; sha256: string };
type HookStep = { systemMessage: string; media: HookMedia[] };

async function run_hooks(cwd: string, sessionId: string, model: string, lastUserInput: string, invocationNum: number, alive_uris: Set<string>): Promise<{ steps: HookStep[]; missing: string[] }> {
  const missing: string[] = [];
  for (const uri of alive_uris) {
    try {
      const p = fileURLToPath(uri);
      if (!fs.statSync(p).isFile()) {
        missing.push(uri);
      }
    } catch {
      missing.push(uri);
    }
  }
  const hooks_dir = path.join(cwd, ".agents");
  const hooks_file = path.join(hooks_dir, "hooks.json");
  if (!fs.existsSync(hooks_file)) {
    return { steps: [], missing };
  }
  const raw: unknown = JSON.parse(fs.readFileSync(hooks_file, "utf8"));
  if (!rec(raw)) {
    return { steps: [], missing };
  }
  const payload = JSON.stringify({
    conversationId : sessionId,
    workspacePaths : [cwd],
    modelName      : model,
    lastUserInput,
    hookEventName  : "PreInvocation",
    cwd,
    invocationNum,
  });
  const steps: HookStep[] = [];
  for (const cfg of Object.values(raw)) {
    if (!rec(cfg) || cfg.enabled === false) {
      continue;
    }
    for (const h of list(cfg.PreInvocation)) {
      const cmd = str(get(h, "command"));
      if (cmd === undefined || cmd === "") {
        continue;
      }
      const proc = Bun.spawn(["sh", "-c", cmd], { cwd: hooks_dir, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      await proc.stdin.write(payload);
      await proc.stdin.end();
      const out = await new Response(proc.stdout).text();
      await proc.exited;
      let parsed: unknown = {};
      try {
        parsed = JSON.parse(out.trim() || "{}");
      } catch {}
      for (const step of list(get(parsed, "injectSteps"))) {
        const sm = get(step, "systemMessage");
        if (!rec(sm)) {
          continue;
        }
        const media: HookMedia[] = [];
        for (const m of list(sm.media)) {
          const mimeType = str(get(m, "mimeType")) ?? "";
          const uri = str(get(m, "uri")) ?? "";
          const p = fileURLToPath(uri);
          const buf = fs.readFileSync(p);
          const sha256 = new Bun.CryptoHasher("sha256").update(buf).digest("hex");
          alive_uris.add(uri);
          media.push({ mimeType, uri, size: buf.length, sha256 });
        }
        steps.push({ systemMessage: str(sm.systemMessage) ?? "", media });
      }
    }
  }
  return { steps, missing };
}

async function prompt(id: number, sessionId: string, parts: unknown[]): Promise<void> {
  const s = sessions.get(sessionId);
  if (s === undefined) {
    send({ id, error: { code: -32602, message: "session not found" } });
    return;
  }
  const texts = parts.map((p) => str(get(p, "text")) ?? "").filter((t) => t !== "");
  if (s.live !== null) {
    // real agy 1.5.21 resolves the superseded session/prompt immediately with
    // end_turn and hands the rest of the turn to the latest prompt id
    send({ id: s.live.id, result: { stopReason: "end_turn" } });
    s.live.id = id;
    s.live.steers.push(...parts);
    return;
  }
  const stop = new AbortController();
  const live: Live = { id, steers: [], cancel: () => stop.abort() };
  s.live = live;
  const agent = fs.readFileSync(path.join(s.cwd, ".agents", "agents", "ki.md"), "utf8");
  const system = agent.replace(/^---[\s\S]*?\n---\n/, "");
  // (its own tools, as the agent file names them: search_web, or none)
  const own = /^tools:((?:\n {2}- .*)*)/m.exec(agent)?.[1].split("\n  - ").slice(1) ?? [];
  const tools = s.mcp === "" ? [] : list(get(await mcp(s.mcp, "tools/list", {}), "tools")).map((t) => str(get(t, "name")) ?? "");
  const history: string[] = parts.map((p) => str(get(p, "text")) ?? JSON.stringify(p));
  let step_parts = parts;
  let latest = (texts.at(-1)?.replace(/<chat>[\s\S]*<\/chat>/, "").split(/^A new message from [^:\n]+:$/m).pop() ?? "").trim();
  let last_user_input = texts.join("\n");
  let invocation_num = 0;
  const alive_uris = new Set<string>();
  const usage = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 0 };
  const take_steers = () => {
    const got = live.steers.splice(0);
    history.push(...got.map((p) => str(get(p, "text")) ?? JSON.stringify(p)));
    return { parts: got, texts: got.map((p) => str(get(p, "text")) ?? "").filter((t) => t !== "") };
  };
  try {
    for (;;) {
      invocation_num += 1;
      const hooked = await run_hooks(s.cwd, sessionId, s.model, last_user_input, invocation_num, alive_uris);
      if (hooked.missing.length > 0) {
        send({ id: live.id, error: { code: -32000, message: "Previously injected media URI missing: " + hooked.missing.join(", ") } });
        return;
      }
      const res = await fetch("http://127.0.0.1:" + CONTROL + "/agy", { method: "POST", body: JSON.stringify({ model: s.model, level: s.level, system, tools, latest, first: texts[0] ?? "", parts: step_parts, hook_steps: hooked.steps, alive_uris: alive_uris.size, segs: [system, tools.join(), ...history] }) });
      const { order, used } = (await res.json()) as { order: Order; used: { input: number; read: number; write: number } };
      if (order.what === "error") {
        if (order.think !== undefined) {
          chunks(order.think || "Thinking it over.").forEach((text) => update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } }));
          await Bun.sleep(30);
        }
        if (order.kind === "usage-limit") {
          // real agy 1.5.21 sends the quota warning as normal text chunks and
          // ends with end_turn (no JSON-RPC error), keeping prior step usage if any
          const warning = order.text ?? agy_quota_warning(order.reset);
          const prefix = order.prefix ?? "";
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
            send({ id: live.id, result: { stopReason: "end_turn", ...(had ? { usage } : {}), _meta: { code: 429, message: warning.trim() } } });
            return;
          }
          if (order.meta === "update") {
            if (prefix !== "") {
              for (const text of chunks(prefix)) {
                update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
                await Bun.sleep(15);
              }
            }
            update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: warning }, _meta: { code: 429, message: warning.trim() } });
            const had = usage.inputTokens + usage.cachedReadTokens > 0;
            if (had) {
              usage.totalTokens = usage.inputTokens + usage.cachedReadTokens + usage.outputTokens;
            }
            send({ id: live.id, result: { stopReason: "end_turn", ...(had ? { usage } : {}) } });
            return;
          }
          const parts_out = order.split
            ? [...(prefix === "" ? [] : [prefix]), ...warning.match(/[\r\n]|⚠|[\uFE0E\uFE0F]|[^\r\n⚠\uFE0E\uFE0F]{1,8}/g) ?? [warning]]
            : prefix !== ""
              ? [prefix + warning]
              : chunks(warning);
          for (const text of parts_out) {
            update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
            await Bun.sleep(15);
          }
          const had = usage.inputTokens + usage.cachedReadTokens > 0;
          if (had) {
            usage.totalTokens = usage.inputTokens + usage.cachedReadTokens + usage.outputTokens;
          }
          send({ id: live.id, result: { stopReason: "end_turn", ...(had ? { usage } : {}) } });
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
        if (mode === "after") {
          update(sessionId, { sessionUpdate: "usage_update", used: step_used + Math.ceil(reply_text.length / 4), size: ROOM });
        }
        const steered = take_steers();
        if (steered.parts.length > 0 && !stop.signal.aborted) {
          step_parts = steered.parts;
          latest = steered.texts.join("\n\n");
          last_user_input = steered.texts.join("\n");
          continue;
        }
        usage.totalTokens = usage.inputTokens + usage.cachedReadTokens + usage.outputTokens;
        send({ id: live.id, result: { stopReason: stop.signal.aborted ? "cancelled" : "end_turn", usage } });
        return;
      }
      const results: string[] = [];
      const seen: unknown[] = [];
      for (const [name, input] of order.calls) {
        if (stop.signal.aborted) {
          send({ id: live.id, result: { stopReason: "cancelled", usage } });
          return;
        }
        const callId = "call_" + String(Math.floor(Math.random() * 1e18));
        const args = rec(input) ? input : {};
        if (name === "web_search" && !own.includes("search_web")) {
          results.push("search_web: no such tool");
          continue;
        }
        if (name === "web_search") {
          const query = str(args.query) ?? "";
          const call = { toolCallId: callId, name: "search_web", args: { query }, kind: "search", title: JSON.stringify(query) + " on Web", rawInput: { query } };
          update(sessionId, { sessionUpdate: "tool_call", status: "in_progress", ...call });
          await Bun.sleep(1000);
          update(sessionId, { sessionUpdate: "tool_call_update", status: "completed", ...call });
          history.push("search_web " + JSON.stringify({ query }), "searched " + query);
          results.push("searched " + query);
          continue;
        }
        const raw = { ...args, toolSummary: "Calling " + name };
        const call = { toolCallId: callId, name: "mcp_ki_" + name, args: raw, kind: "other", title: "Run mcp_ki_" + name, rawInput: raw };
        update(sessionId, { sessionUpdate: "tool_call", status: "in_progress", ...call });
        const out = await mcp(s.mcp, "tools/call", { name, arguments: raw });
        const parts = list(get(out, "content"));
        const kept = parts.filter((c) => get(c, "type") === "image" && (str(get(c, "data")) ?? "").length * 0.75 <= INLINE);
        const files = parts.filter((c) => get(c, "type") === "image" && !kept.includes(c)).map((_, k) => "[Resource offloaded to file://" + s.cwd + "/.system_generated/steps/" + callId + "/media_" + k + ".png]");
        const text = [...parts.filter((c) => get(c, "type") === "text").map((c) => str(get(c, "text")) ?? ""), ...files].join("\n");
        seen.push(...kept);
        update(sessionId, { sessionUpdate: "tool_call_update", status: get(out, "isError") === true ? "failed" : "completed", ...call, content: [{ type: "content", content: { type: "text", text } }] });
        history.push(name + " " + JSON.stringify(args), text);
        results.push(text);
        await Bun.sleep(order.pace ?? 0);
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
      if (steered.texts.length > 0) {
        last_user_input = steered.texts.join("\n");
      }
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
      send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true, audio: false, embeddedContext: true }, sessionCapabilities: { close: {} }, mcpCapabilities: { http: true }, auth: { logout: {} } }, agentInfo: { name: "Antigravity ACP Server", version: "fake" }, authMethods: [{ id: "oauth-personal", name: "Log in with Google" }] } });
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
      sessions.set(sid, { cwd, mcp: str(get(http, "url")) ?? "", model: "gemini-3.8-flash", level: "high", live: null });
      fs.mkdirSync(path.join(STATE, "conversations"), { recursive: true });
      fs.writeFileSync(path.join(STATE, "conversations", sid + ".db"), "");
      fs.mkdirSync(path.join(STATE, "brain", sid), { recursive: true });
      const available = MODELS.flatMap(([model, name, levels]) => (levels.length === 0 ? [{ modelId: model, name }] : levels.map((l) => ({ modelId: model + "-" + l, name: name + " (" + LEVEL[l] + ")" }))));
      send({ id, result: { sessionId: sid, models: { availableModels: available, currentModelId: "gemini-3.8-flash-high" }, configOptions: options("gemini-3.8-flash", "high"), _meta: { antigravity: { tier: { name: "Google AI Pro", id: "g1-pro-tier" } } } } });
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
