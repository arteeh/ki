export type Vendor = "claude-sub" | "openai-sub" | "openrouter-api";

export type Kind = "prompt-too-long" | "overloaded" | "rate-limit" | "usage-limit" | "auth-expired";

type At = { model: string; reset: number };

// a failure as the vendor sends it: an HTTP error, or (stream) an SSE stream
// whose events fail the response, an error event before them if "error";
// `source` says where its text comes from
type Case = { status: number; body: (at: At) => object | string; headers?: (at: At) => Record<string, string>; stream?: true | "error"; source: string };

const LOG = "Ki's own server log";
const CODE = "how Ki reads it (";

const wait = (at: At) => Math.max(1, Math.ceil((at.reset - Date.now()) / 1e3));

const anthropic = (type: string, message: string) => ({ type: "error", error: { type, message } });

const openai = (type: string | null, code: string | null, message: string) => ({ error: { message, type, param: null, code } });

const failed = (code: string, message: string) => (at: At) => ({ code, message, model: at.model });

// agy 1.6.4, 2026-12-29 (59.beta2, #385, gemini-4-neon): HTTP 429
// ResourceExhausted wrote step_type 17 to conversations/<sessionId>.db,
// streamed "\n⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).\n",
// and resolved session/prompt with stopReason "end_turn".
// agy 1.5.21, 2026-12-03 (52.beta5, #249) and 2026-12-09 (53.beta5, #284,
// claude-sonnet-5-5: "\n⚠ 5-hour third-party usage limit reached. Switch to
// Gemini models or wait for your limit to reset. Resets in 3h47m44s.\n"):
// HTTP 429 ResourceExhausted arrives on ACP as normal agent_message_chunk text
// with leading/trailing newline, followed by stopReason "end_turn" (no
// JSON-RPC error), even after tool calls with a usage record
export function agy_quota_warning(reset: number, now = Date.now()): string {
  const s = Math.max(1, Math.ceil((reset - now) / 1e3));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const span = (h > 0 ? h + "h" : "") + (m > 0 || (h > 0 && sec > 0) ? m + "m" : "") + (sec > 0 || (h === 0 && m === 0) ? sec + "s" : "");
  return "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in " + span + ".\n";
}

// agy 1.5.21, 2026-12-06 (53.beta3, #260, gemini-4-hydrogen Low/Medium): a
// concurrent session/prompt sent mid-stream resolves the superseded prompt
// immediately (~5 ms) with stopReason "end_turn" (no usage) while step 1's
// remaining agent_message_chunk updates still stream to completion, followed
// by step 1's end-of-step usage_update, then step 2's optional
// agent_thought_chunk and agent_message_chunk (prefixed with "\n\n"), then
// step 2's end-of-step usage_update and final end_turn with usage.

// OpenRouter's failures aren't seen live yet: the fake answers them with
// OpenAI-compatible shapes.
export const CASES: Record<Kind, Record<Vendor, Case>> = {
  "prompt-too-long": {
    "claude-sub": { status: 400, body: () => anthropic("invalid_request_error", "prompt is too long: 1048123 tokens > 1000000 maximum"), source: "Claude Code turns it into \"invalid_request: Prompt is too long\", seen 13 times in " + LOG + ", 2026-10-31" },
    "openai-sub": { status: 200, stream: "error", body: failed("context_length_exceeded", "Your input exceeds the context window of this model. Please adjust your input and try again."), source: "chatgpt.com/backend-api/codex/responses, 2026-11-23, gpt-6-luna with 940K tokens of input: response.created, in_progress, metadata, then an error event of type invalid_request_error, param input, and response.failed" },
    "openrouter-api": { status: 400, body: () => openai("invalid_request_error", "context_length_exceeded", "Your input exceeds the context window of this model. Please adjust your input and try again."), source: CODE + "Agent.ts TOO_LONG) and OpenRouter's OpenAI-compatible error shape" },
  },
  overloaded: {
    "claude-sub": { status: 529, body: () => anthropic("overloaded_error", "Overloaded"), headers: () => ({ "x-should-retry": "true" }), source: CODE + "ClaudeSub.ts BUSY_ERRORS) and Anthropic's documented 529" },
    "openai-sub": { status: 200, stream: true, body: failed("server_error", "An error occurred while processing your request. You can retry your request, or contact us through our help center at help.openai.com if the error persists."), source: CODE + "OpenAI.ts step: server_error is busy)" },
    "openrouter-api": { status: 500, body: () => openai("server_error", null, "The server had an error while processing your request. Sorry about that!"), source: CODE + "Agent.ts passing) and OpenRouter's OpenAI-compatible error shape" },
  },
  "rate-limit": {
    "claude-sub": { status: 429, body: () => anthropic("rate_limit_error", "Number of concurrent requests across all models has exceeded your organization's limit. Wait for in-flight requests to complete and retry. Limits increase automatically as your organization moves up usage tiers."), headers: (at) => ({ "retry-after": String(wait(at)), "anthropic-ratelimit-unified-reset": String(Math.ceil(at.reset / 1e3)) }), source: LOG + ", haiku-5.5 and sonnet-5.5, 2026-10-08 to 10-14 (277 times)" },
    "openai-sub": { status: 429, body: (at) => openai("rate_limit_exceeded", "rate_limit_exceeded", "Rate limit reached for " + at.model + ". Please try again in " + wait(at) + "s."), headers: (at) => ({ "retry-after": String(wait(at)) }), source: CODE + "Agent.ts limited and reset)" },
    "openrouter-api": { status: 429, body: (at) => openai("requests", "rate_limit_exceeded", "Rate limit reached for " + at.model + " on requests per min (RPM): Limit 10000, Used 10000, Requested 1. Please try again in " + wait(at) + "s."), headers: (at) => ({ "retry-after": String(wait(at)), "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": Math.floor(wait(at) / 60) + "m" + (wait(at) % 60) + "s" }), source: CODE + "Agent.ts reset: x-ratelimit-reset-*) and OpenRouter's OpenAI-compatible error shape" },
  },
  "usage-limit": {
    "claude-sub": { status: 429, body: () => anthropic("rate_limit_error", "This request would exceed your account's rate limit. Please try again later."), headers: (at) => ({ "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(Math.ceil(at.reset / 1e3)), "anthropic-ratelimit-unified-5h-status": "rejected", "anthropic-ratelimit-unified-5h-reset": String(Math.ceil(at.reset / 1e3)), "anthropic-ratelimit-unified-5h-utilization": "1.0", "anthropic-ratelimit-unified-representative-claim": "five_hour", "anthropic-ratelimit-unified-overage-status": "rejected" }), source: CODE + "ClaudeSub.ts note and reset, from Claude Code's rate_limit_event); it ends in \"usage limit; resets ...\" as in " + LOG + ", 2026-10-30" },
    "openai-sub": { status: 429, body: (at) => ({ error: { type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "plus", resets_at: Math.ceil(at.reset / 1e3), resets_in_seconds: wait(at) } }), source: LOG + ", Astra, 2026-10-22 to 11-02; Codex reads it as usageLimitExceeded, its reset from wham/usage" },
    "openrouter-api": { status: 429, body: () => openai("insufficient_quota", "insufficient_quota", "You exceeded your current quota, please check your plan and billing details."), source: CODE + "Agent.ts SPENT and limited)" },
  },
  "auth-expired": {
    "claude-sub": { status: 401, body: () => anthropic("authentication_error", "OAuth token has expired. Please obtain a new token or refresh your existing token."), source: "claude-sub's sign-in that expired on 2026-10-27 (API 401); ClaudeSub.ts authentication_failed" },
    "openai-sub": { status: 401, body: () => ({ error: { message: "Provided authentication token is expired. Please try signing in again.", type: null, code: "token_expired", param: null }, status: 401 }), source: CODE + "Codex.ts: Codex renews its sign-in, else ends the turn unauthorized)" },
    "openrouter-api": { status: 401, body: () => openai("invalid_request_error", "invalid_api_key", "Incorrect API key provided."), source: "OpenRouter's OpenAI-compatible 401 error shape" },
  },
};
