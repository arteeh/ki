import type { Subprocess } from "bun";
import { AskAI } from "./AskAI.ts";
import { err_why } from "./Err.ts";

// JSON-RPC over a harness's stdio, a message a line (Codex's app server,
// Antigravity's ACP server): Ki's calls, the harness's notifications, and
// its requests, which `asked` answers

export type Msg = { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { message?: string } };

export type Peer = {
  call   : <T>(method: string, params: unknown) => Promise<T>;
  notify : (method: string, params: unknown) => void;
  exited : Promise<void>;
};

// an error the harness answered a call with; Gone: it ended first
export class Refused extends Error {}
export class Gone extends Error {}

export function json_rpc(proc: Subprocess<"pipe", "pipe", "ignore">, heard: (m: Msg) => void, asked: (m: Msg) => Promise<unknown>, tag: object = {}): Peer {
  const waits = new Map<number, { ok: (x: unknown) => void; fail: (err: Error) => void }>();
  let n = 0;
  let gone = false;
  const send = (msg: object) => {
    if (!gone) {
      void proc.stdin.write(JSON.stringify({ ...tag, ...msg }) + "\n");
      void proc.stdin.flush();
    }
  };
  const call = <T>(method: string, params: unknown): Promise<T> => {
    if (gone) {
      return Promise.reject(new Gone(method + ": the program ended"));
    }
    const id = ++n;
    send({ id, method, params });
    return new Promise<T>((ok, fail) => waits.set(id, { ok: ok as (x: unknown) => void, fail }));
  };
  const exited = (async () => {
    for await (const line of AskAI.lines(proc.stdout)) {
      let m: Msg;
      try {
        m = JSON.parse(line) as Msg;
      } catch {
        continue;
      }
      if (m.method !== undefined && m.id !== undefined) {
        const id = m.id;
        void asked(m).then((result) => send({ id, result }), (err: unknown) => send({ id, error: { code: -32603, message: err_why(err) } }));
      } else if (m.method !== undefined) {
        heard(m);
      } else if (typeof m.id === "number") {
        const wait = waits.get(m.id);
        waits.delete(m.id);
        if (m.error !== undefined) {
          wait?.fail(new Refused(m.error.message ?? "refused"));
        } else {
          wait?.ok(m.result);
        }
      }
    }
  })().catch(() => {}).finally(() => {
    gone = true;
    waits.forEach((w) => w.fail(new Gone("the program ended")));
    waits.clear();
  });
  return { call, notify: (method, params) => send({ method, params }), exited };
}
