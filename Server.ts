#!/usr/bin/env bun

import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import type { ServerWebSocket } from "bun";
import type { Out as Done } from "./Agent.ts";
import { Agy } from "./Agy.ts";
import { AskAI, type Asked, type Block, type End, type Event, type Img, type Kind, type Media, type Parked, type Provider, type Said, type Warm } from "./AskAI.ts";
import { Audio } from "./Audio.ts";
import { call_parse, call_text, report_read, tool_name } from "./Call.ts";
import { Disk } from "./Disk.ts";
import * as Import from "./Import.ts";
import * as Md from "./Md.ts";
import { media_dims } from "./Media.ts";
import { Memory, type Msg as Log, type Pair, type Room } from "./Memory.ts";
import { OpenAI, SpeechLimitError } from "./OpenAI.ts";
import { Owner } from "./Owner.ts";
import { Peers, type RemoteAgent } from "./Peers.ts";
import { Catalog } from "./Catalog.ts";
import { Pick } from "./Pick.ts";
import { ACTIVE_MS, Push } from "./Push.ts";
import { Reap } from "./Reap.ts";
import { Senders, type Sender } from "./Senders.ts";
import { Settings } from "./Settings.ts";
import { Team, type Agent } from "./Team.ts";
import * as Prompts from "./Prompts.ts";
import { install_cmd } from "./Update.ts";
import { move_over, write_whole } from "./Write.ts";
import { LIMIT, Limit } from "./Limit.ts";
import { Run, type Heard } from "./Run.ts";
import * as Service from "./Service.ts";
import * as Timer from "./Timer.ts";
import { Tools, type Seat } from "./Tools.ts";
import { JOB, Machine } from "./Machine.ts";
import { HEADS } from "./Heads.ts";
import { ACTIVE, ENTRIES_MAX, FOCUSED, FRAME, IDLE, IMAGES, limit_note, live_push, MEDIA, media_kind, media_name, media_query_name, media_refs, media_url, moved_job, PING, QUIT, slash_tokens, SUMMARIES, TICK, TURN, WIRE, type Answer, type Aside, type Dims, type Entry, type Live, type Part, type Pending, type Queued, type Server as Out, type Stub, type Sums, type Talk as Meter, TOKEN, type Wait, type Mate } from "./View.ts";
import * as config from "./Config.ts";
import { err_code, err_redact, err_stack, err_why, read_bytes } from "./Err.ts";
import { get, rec, text_of } from "./Json.ts";
import hello_md from "./prompts/hello.md" with { type: "text" };
import app_js from "./web/app.js" with { type: "file" };
import model_js from "./web/model.js" with { type: "file" };
import index_html from "./web/index.html" with { type: "file" };
import mark_svg from "./web/mark.svg" with { type: "file" };
import style_css from "./web/style.css" with { type: "file" };
import manifest from "./web/manifest.webmanifest" with { type: "file" };
import sw_js from "./web/sw.js" with { type: "file" };
import icon_192 from "./web/icon-192.png" with { type: "file" };
import icon_512 from "./web/icon-512.png" with { type: "file" };
import icon_mask_192 from "./web/icon-maskable-192.png" with { type: "file" };
import icon_mask from "./web/icon-maskable-512.png" with { type: "file" };
import icon_apple from "./web/apple-touch-icon.png" with { type: "file" };
import badge from "./web/badge.png" with { type: "file" };

// agent: the chat a browser shows, by its agent's id
type OutParts = { job: string; parts: number; got: number; chunks: Array<string | undefined> };
type AgentCache = { seen: Set<string>; nodes: Map<string, string>; notes: Map<number, Aside[]>; dims: Set<string> };
type OpeningSeed = { who: string; agent: string; cache: AgentCache; at: number };
type Sock = ServerWebSocket<{ who: string; tab: string; wire: string | null; host: string | null; scratch: string; shell: string | null; device: string | null; seen: Set<string>; nodes: Map<string, string>; notes: Map<number, Aside[]>; caches: Map<string, AgentCache>; dims: Set<string>; seed: string | null; parts: Map<string, OutParts>; active: number; focused: number; agent: string }>;

// where a chat's messages go: a link, or a page being made (#185)
type To = { data: AgentCache; send: (text: string) => unknown };

const SOCK_CACHE_MAX = 12;
const OPENINGS_MAX   = 64;
const OPENING_TTL    = 60_000;
const TEACH_CHUNK    = Math.floor(FRAME / 2);
const TEACH_OVERHEAD = 64;

type Body = { fh: fs.promises.FileHandle; size: number };

// note: the app's own message that starts a turn (go-on, restarted),
// which only that turn's requests say, never kept (#223)
type Msg = { id: number; end: number; note?: string; date?: string };

type Talk = Run<Pending, Msg>;

type Eye = { parts: Part[]; from: number };

type Kept  = { a: number; b: number; said: number; spent: number };
// from: the leaf the import's first page is
type Batch = Kept & { from: number; micros: number[][]; open: number[]; left: number; all: number };

// id: its agent's, also its name at the tools and its scratch folder's
// (who)
type Parts = {
  id    : string;
  who   : string;
  mem   : Memory;
  tools : Tools;
  socks : Set<Sock>;
  main  : Run<Pending, Msg>;
  pick  : Pick;
  eye   : Eye;
  batch : Batch | null;
};

// says: the user's messages, each taken after the one before it (#203)
type Doing = {
  acts        : Map<string, Promise<Answer>>;
  says        : Promise<unknown>;
  writes      : Promise<unknown>;
  held        : Array<() => void> | null;
  after       : Promise<void>;
  bell        : ReturnType<typeof setTimeout> | undefined;
  running_timers : Set<string>;
  timer_aborts   : Map<string, AbortController>;
  draft_rev   : number;
  draft_save  : ReturnType<typeof setTimeout> | null;
  recording   : Set<Sock>;
  transcribing: number;
};

// noted: a note of the app's came in this turn
type Turn = {
  model : string;
  asked : boolean;
  sums  : { from: number; total: number } | null;
  resume: AbortController | null;
  limits: { provider: Provider; n: number } | null;
  fresh : boolean;
  told  : boolean;
  gist  : number;
  stopped: boolean;
  noted : boolean;
  failed_at: number | null;
  report_why       : string | null;
  report_suppressed: boolean;
  partial_reply    : string;
  closing          : boolean;
  report_task      : Promise<void> | null;
  talk_id      : number;
  talk_was_id  : number;
  turn_talk    : number | null;
  turn_tail    : boolean;
  tail_settle  : boolean;
  call_count   : number;
  call_from    : number;
  long_retries : number;
  long_at      : number;
  cut_after    : boolean;
  cut_disabled : boolean;
  cut          : string[] | null;
  resumed_turn : boolean;
};

type Chat = Parts & Doing & Turn;

const LOCK       = config.DIR + "/lock";
const LOCK_PID   = LOCK + ".pid";
const LOCK_BEAT  = 5000;
const LOCK_DEAD  = 30000;
const WIN        = process.platform === "win32";
const PID        = config.DIR + "/server.pid";
const DEVICES    = config.DIR + "/devices.json";
const RECONNECT_WAIT = 5000;
const SETTLE     = 200;
const DRAFT_SAVE = 1000;
// how long a stop waits for an agent or device halt to finish
const HALT       = 5000;

// how long a skill the user starts may take to read from its device
const SKILL_WAIT = 10e3;
// the order of the calls and of what waits for them (Chat.behind)
const SEQ        = { n: 0 };
const SAVING     = new WeakMap<Talk, Promise<void>>();

// archived temporary agents (rows, memory, device scratch folders) are
// retained this long, then swept and pruned
const TEMP_KEPT     = 7 * 24 * 3600e3;
const SCRATCH_SWEEP = 24 * 3600e3;

const AGENTS     = config.DIR + "/agents";
const TALK_FULL  = "Conversation mode switched itself off: it was full.";
const TALK_SMALL = "Conversation mode switched itself off: too long for {model}.";
const TALK_LONG  = "Conversation mode switched itself off: {model} refused the turn as too long.";
const TALK_BIG   = "Conversation mode can't start: the messages since message {id} already fill its space in the agent's view.";
const TALK_IMP   = "Conversation mode switched itself off: the import filled it.";
const TALK_OFF_AT = 0.9;
const CUT_AT = 0.82;
const CUT_FLOOR = 0.72;
const LONG_RETRIES = 3;
// the user's Stop: no note in the chat; the next turn starts with it
const STOPPED    = "Stopped by the user.";
const STOPPED_TOLD = "(Your last turn was stopped by the user.)";
const FULL       = "Ki's disk is full; try again soon.";
const BATCH      = "/import.json";
const SPARE      = 2 ** 30;

const LAST       = 120;
const RING          = 60000;
const WAKE          = 60000;
const OFFLINE_GRACE = 60000;
const CMD_TIMEOUT   = 60;

const QUEUED_TEXT = 4000;

const BODIES     = ["say", "import", "voice"];

const PAIR       = 200;

const PAGE_CSP   = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts allow-popups";
const PAGE_BASE  = `<!doctype html><meta charset="utf-8"><base target="_blank"><style>:root { color-scheme: light dark; } body { margin: 10px 12px; font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif; color: #111111; background: #ffffff; } a { color: inherit; } @media (prefers-color-scheme: dark) { body { color: #e3e3e6; background: #171719; } }</style><script>(()=>{const w=window,p=w.parent;if(p===w)return;const post=p.postMessage.bind(p),d=document,RO=w.ResizeObserver,MO=w.MutationObserver,raf=w.requestAnimationFrame.bind(w),cs=w.getComputedStyle.bind(w),ceil=Math.ceil,max=Math.max,min=Math.min,now=Date.now,seen=new Set(),clip=/^(hidden|clip|scroll|auto)$/;let h=-1,lastRaw=-1,lastW=w.innerWidth,lastH=w.innerHeight,lastAt=0,burst=0,queued=false;const reset=()=>{seen.clear();burst=0};const measure=(r)=>{const b=r.getBoundingClientRect().height,sh=r.scrollHeight,ih=w.innerHeight;if(sh>ih)return max(b,sh);if(b<sh){let mb=b;const body=d.body;if(body){const sy=w.scrollY||0,st=[];for(let c=body.firstElementChild;c;c=c.nextElementSibling)st.push(c);while(st.length){const el=st.pop(),s=cs(el);if(s.display==="none")continue;const bt=el.getBoundingClientRect().bottom+sy;if(bt>mb)mb=bt;if(el.tagName==="DETAILS"&&!el.open)continue;if(!clip.test(s.overflowY)){for(let c=el.firstElementChild;c;c=c.nextElementSibling)st.push(c)}}}return min(sh,max(b,mb))}return b};const send=()=>{const r=d.documentElement;if(!r)return;const iw=w.innerWidth,ih=w.innerHeight,raw=measure(r);if(iw!==lastW){lastW=iw;lastH=ih;h=-1;lastRaw=-1;reset()}else if(ih!==lastH){lastH=ih;h=-1;lastRaw=-1;seen.clear()}else if(lastRaw>=0&&Math.abs(raw-lastRaw)<1)return;const n=ceil(raw);if(n===h)return;const t=now();if(t-lastAt>250)reset();else if(seen.has(n)||burst>=6)return;seen.add(n);burst++;lastAt=t;h=n;lastRaw=raw;post({ki_page:true,height:n,fill:Math.abs(raw-ih)<=1},"*")};const sched=()=>{if(queued)return;queued=true;raf(()=>{queued=false;send()})};const watch=()=>{const r=d.documentElement;if(typeof RO==="function"&&r){const o=new RO(send);o.observe(r);if(d.body)o.observe(d.body)}if(typeof MO==="function"&&r){new MO(sched).observe(r,{subtree:true,childList:true,attributes:true,characterData:true})}send()};for(const ev of["pointerdown","keydown","click","input","change"])w.addEventListener(ev,reset,true);w.addEventListener("transitionend",sched,true);w.addEventListener("animationend",sched,true);w.addEventListener("resize",sched);d.readyState==="loading"?w.addEventListener("DOMContentLoaded",watch):watch();w.addEventListener("load",send)})()</script>\n`;

const READ        = 2 ** 20;
const INBOUND_MAX     = 2 ** 20;
const INBOUND_TIMEOUT = 15_000;
const PEER_TIMEOUT    = 15_000;
const PEERS_REFRESH   = 60 * 60 * 1000;

// what a socket may hold unsent (Bun's default, 16 MiB, drops the rest)
const BUFFER     = 2 ** 31 - 1;

const OWN        = ["/ws"];

const HELLO      = hello_md.trim().replace("{install}", install_cmd(false));
const HELLO_LINE = "reply: hello: Ki, one endless chat kept in a memory tree, recent days in more detail; build anything for years; recalls the past (ad2cat.py); a chatbot with a memory system; past ChatGPT and Claude chats importable in its settings; ki device on the user's computers.";

// the site's page, index.html: imported as a file, a path (Bun's types
// take any .html for an HTML bundle)
const PAGE       = file_path(index_html);

const WEB: Record<string, string> = {
  "/"               : PAGE,
  "/account"        : PAGE,
  "/app.js"         : app_js,
  "/model.js"       : model_js,
  "/apple-touch-icon.png": icon_apple,
  "/badge.png"      : badge,
  "/favicon.svg"    : mark_svg,
  "/icon-192.png"   : icon_192,
  "/icon-512.png"   : icon_512,
  "/icon-maskable-192.png": icon_mask_192,
  "/icon-maskable-512.png": icon_mask,
  "/manifest.webmanifest": manifest,
  "/mark.svg"       : mark_svg,
  "/style.css"      : style_css,
  "/sw.js"          : sw_js,
};

WEB["/settings"] = WEB["/"];
WEB["/tree"]     = WEB["/"];
WEB["/new"]      = WEB["/"];
Object.assign(WEB, HEADS);

// an agent's pages: /a/<id>, /a/<id>/edit
const AGENT_PAGE = /^\/a\/[a-z0-9]{1,16}(\/edit)?$/;

const HASHED_INTO_BUILD = [app_js, model_js, style_css, PAGE, sw_js, manifest];
const BUILD      = Bun.hash(HASHED_INTO_BUILD.map((f) => fs.readFileSync(f, "utf8")).join("\0")).toString(36);
const INDEX      = fs.readFileSync(PAGE, "utf8").replace("<html ", `<html data-build="${BUILD}" `);
const WORKER     = fs.readFileSync(sw_js, "utf8").replace("{build}", BUILD);
const STAMPED_WITH_BUILD = new Map([[sw_js, WORKER]]);

let held = 0;

function stream_after(head: Uint8Array, tail: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = tail.getReader();
  let first = true;
  return new ReadableStream({
    async pull(out) {
      if (first) {
        first = false;
        return out.enqueue(head);
      }
      const got = await reader.read();
      return got.done ? out.close() : out.enqueue(got.value);
    },
    cancel() {
      return reader.cancel();
    },
  });
}

function file_path(x: unknown): string {
  if (typeof x !== "string") {
    throw new Error("an imported file is no path: " + String(x));
  }
  return x;
}

namespace Chat {

  // hello: the first agent of a new install, which says hello in its empty chat
  export function open(id: string, tools: Tools, hello = false, defer = false): Chat {
    const a_row = Team.get(id);
    const mem = Memory.load(AGENTS + "/" + id, () => ({ chat: id, system: Prompts.prompt("compact"), searches: false, server: "" }), Owner.act_put, (a_row?.temp ?? 0) !== 0);
    const cut = mem.work;
    const main = Run.make<Pending, Msg>(id, {
      pick   : () => chat.pick,
      begin  : () => Chat.begin(chat),
      log    : (_, post) => Chat.writing(chat, () => Promise.try(() => Chat.posted(chat, post))),
      say    : (_, m) => Chat.told(chat.mem, m, m.id),
      peek   : (post) => Chat.peek(chat, post),
      ask    : (_, take) => Chat.call(chat, take),
      queued : (run) => Chat.queued(chat, run),
      again  : (post) => post.kind === "user",
      ended  : (_, end) => Chat.ended(chat, end),
      failed : (_, why) => Chat.failed(chat, why),
      ending : () => Chat.ending(chat),
      finish : () => Chat.finish(chat),
      parked : () => chat.resume !== null,
      closed : () => chat.closing || Chat.archived(chat),
      on     : (run, ev) => Chat.on(chat, run, ev),
      drain  : (run) => Chat.drain(run),
      change : () => Chat.change(chat),
    });
    const pick = Pick.load(mem.pick, config.OFFER, Pick.default_pick(config.OFFER));
    const chat: Chat = {
      id, who: id, mem, tools, pick, socks: new Set(), acts: new Map(), main, model: "", asked: false,
      eye: { parts: [], from: 0 }, after: Promise.resolve(), batch: null, says: Promise.resolve(), writes: Promise.resolve(), held: null, sums: null, resume: null, limits: null, bell: undefined, running_timers: new Set(), timer_aborts: new Map(), draft_rev: 0, draft_save: null, recording: new Set(), transcribing: 0, fresh: true, told: false, gist: -1, stopped: false, noted: false, failed_at: null, report_why: null, partial_reply: "",
      report_suppressed: false, closing: false, report_task: null,
      talk_id: mem.talk !== null ? ++SEQ.n : 0, talk_was_id: mem.talk_was !== null ? ++SEQ.n : 0, turn_talk: null, turn_tail: false, tail_settle: false, call_count: 0, call_from: 0, long_retries: 0, long_at: -1, cut_after: false, cut_disabled: false, cut: defer ? cut : null, resumed_turn: false,
    };
    if ((a_row?.temp ?? 0) === 0 && (mem.report_to !== null || mem.report_pending !== null)) {
      mem.report_to = null;
      mem.report_from = mem.count;
      mem.report_hop = 0;
      mem.report_origin = null;
      mem.report_id = null;
      mem.report_pending = null;
      Memory.save(mem);
    }
    const seat: Seat = {
      mem,
      note    : (text) => Chat.note(chat, text),
      report  : (text) => Chat.report(chat, text),
      timed   : () => Chat.timed(chat),
      cancel  : (id) => Chat.timer_abort(chat, id),
      message : (to, text) => Chat.message(chat, to, text),
      agent   : (args) => Chat.agent_act(chat, args),
      working : () => Chat.working_reports(chat),
      mcp     : a_row === null ? true : a_row.mcp !== 0,
    };
    tools.seats.set(id, seat);
    Main.chats.set(id, chat);
    const was = mem.pick === null ? null : mem.pick as Pick & { vendor?: string };
    const saved = was === null ? null : Chat.pick_key(was);
    const moved = saved !== null && saved !== Chat.pick_key(pick);
    const upgraded = was !== null && ((was.provider === undefined && typeof was.vendor === "string") || (was.effort !== "" && was.effort !== Pick.normalize_effort(was.effort)) || "speed" in was);
    if (pick.model !== "" && (saved === null || moved || upgraded)) {
      mem.pick = pick;
      Memory.save(mem);
    }
    Main.keep_picks();
    if (pick.model !== "" && moved && was !== null) {
      Chat.note(chat, Chat.pick_name(was) + " isn't offered here, so the chat now runs on " + Chat.pick_name(pick) + ".");
    }
    if (mem.count === 0 && hello) {
      Memory.push(mem, [{ kind: "reply", text: HELLO, line: HELLO_LINE }]);
      Memory.close(mem);
    }
    Chat.talked(chat, TALK_SMALL);
    chat.eye = Chat.eye(mem, Memory.turn(mem));
    chat.gist = Chat.gist(chat);
    mem.made = (l, i) => Chat.made(chat, l, i);
    mem.wait.add(() => Chat.progress(chat));
    chat.batch = Chat.resumed(chat);
    Memory.pump(mem);
    Chat.progress(chat);
    if (!defer) {
      Chat.timed(chat);
      Main.event("resuming the chat", () => Chat.resume(chat, cut));
      Chat.change(chat);
    }
    return chat;
  }

  export function pick_key(pick: Pick & { vendor?: string }): string {
    const norm = { ...pick, provider: pick.provider ?? pick.vendor ?? "", effort: pick.effort === "" ? "" : Pick.normalize_effort(pick.effort) };
    return norm.profile ?? Pick.label(norm);
  }

  export function pick_name(pick: Pick & { vendor?: string }): string {
    if (pick.profile === undefined) {
      const norm = pick.provider !== undefined ? pick : { ...pick, provider: pick.vendor ?? "" };
      return Pick.label(norm);
    }
    return Pick.profile_of(pick.profile, config.OFFER)?.name ?? config.PROFILE_NAMES.get(pick.profile) ?? "The previous profile";
  }

  export function name(chat: Chat): string {
    return Team.get(chat.id)?.name ?? "";
  }

  // what every agent shares: the fixed base and the team; then its own:
  // who it is, its prompt
  export function you(chat: Chat, agent: Agent | null): string {
    const name = agent?.name ?? "";
    const parts: string[] = [];
    if (agent !== null && agent.temp !== 0) {
      const mgr = agent.parent === null ? null : Team.get(agent.parent);
      const who = mgr === null ? "your manager" : mgr.name;
      parts.push(Prompts.prompt("temp", { who }));
    }
    if (agent !== null && agent.prompt !== "") {
      parts.push(agent.prompt);
    }
    return Prompts.prompt("you", { Name: name, who: chat.who, prompt: parts.join("\n\n") }).trimEnd();
  }

  export function team_tree(): string {
    const walk = (parent: string | null, depth: number, seen: Set<string>): string[] =>
      Team.children(parent).flatMap((a) => {
        if (seen.has(a.id)) {
          return [];
        }
        seen.add(a.id);
        if (a.temp !== 0) {
          return walk(a.id, depth, seen);
        }
        return [
          "  ".repeat(depth) + "- " + a.name + ": " + a.about,
          ...walk(a.id, depth + 1, seen),
        ];
      });
    return walk(null, 0, new Set()).join("\n");
  }

  export function peers_tree(): string {
    return Peers.all()
      .filter((p) => p.agents.length > 0)
      .map((p) => "## " + p.name + "\n" + p.agents.map((a) => "  ".repeat(a.depth) + "- " + a.name + (a.about === "" ? "" : ": " + a.about)).join("\n"))
      .join("\n\n");
  }

  export function system(chat: Chat): { system: string; own: string } {
    const agent = Team.get(chat.id);
    const name = agent?.name ?? "";
    const permanent = Team.active().filter((a) => a.temp === 0);
    const shared = [Prompts.prompt("prompt", { Name: name })];
    if (permanent.length > 1) {
      shared.push(Prompts.prompt("team", { Name: name, tree: Chat.team_tree() }));
    }
    const peers = Chat.peers_tree();
    if (peers !== "") {
      shared.push(Prompts.prompt("peers", { peers }));
    }
    return { system: shared.join("\n\n"), own: Chat.you(chat, agent) };
  }

  // in the order they came, a message whose skill is read from its device
  // no later than the next; cmd: the command or skill the page took its
  // first word for (#203)
  export function say(chat: Chat, id: string, sizes: number[], body: Body, cmd: string | null): Promise<Answer> {
    const run = chat.says.then(() => Chat.say_one(chat, id, sizes, body, cmd));
    chat.says = run.catch(() => {});
    return run;
  }

  export function has_act(chat: Chat, id: string): boolean {
    return chat.main.queue.some((x) => x.q.act === id)
      || chat.main.logging?.act === id
      || chat.main.sent.some((s) => s.q.act === id)
      || chat.mem.held.some((q) => q.act === id)
      || Owner.act_get(id) !== null;
  }

  export async function say_one(chat: Chat, id: string, sizes: number[], body: Body, cmd: string | null): Promise<Answer> {
    if (Main.resuming !== null) {
      await Main.resuming;
      if (Main.chats.get(chat.id) !== chat) {
        return { error: "No agent " + chat.id + "." };
      }
    }
    if (Chat.has_act(chat, id)) {
      return {};
    }
    if (chat.closing) {
      return { error: Chat.name(chat) + " is being archived." };
    }
    if (Chat.archived(chat)) {
      return { error: Chat.name(chat) + " is archived: restore it in Settings to message it." };
    }
    const images: string[] = [];
    let at = 0;
    for (const size of sizes) {
      const name = await Memory.image_add(chat.mem, await Chat.read(body, at, size));
      if (name === null) {
        return { error: IMAGES };
      }
      images.push(name);
      at += size;
    }
    const text = (await Chat.read(body, at, body.size - at)).toString("utf8");
    const pics = [...images, ...await Chat.pictured(chat, text, images)];
    const led = await Chat.led(chat, text, cmd);
    if (Main.chats.get(chat.id) !== chat) {
      return { error: "No agent " + chat.id + "." };
    }
    if (chat.closing) {
      return { error: Chat.name(chat) + " is being archived." };
    }
    if (Chat.archived(chat)) {
      return { error: Chat.name(chat) + " is archived: restore it in Settings to message it." };
    }
    const why = await Run.take(chat.main, { kind: "user", text: led.text, images: pics, act: id, ...(led.lead === undefined ? {} : { lead: led.lead }), ...(led.cmds === undefined ? {} : { cmds: led.cmds }) });
    if (why === null && chat.mem.draft !== "") {
      Chat.draft_set(chat, "", "", true);
    }
    return why === null ? {} : { error: why };
  }

  // skills named in cmd that appear as standalone /name tokens (#203, #238)
  // go with their SKILL.md before the message; one not found gets a note
  export async function led(chat: Chat, text: string, cmd: string | null): Promise<{ text: string; lead?: number; cmds?: string[] }> {
    const wanted = cmd === null ? [] : [...new Set(cmd.split(" ").filter(Boolean))];
    if (wanted.length === 0) {
      return { text };
    }
    const present = new Set(slash_tokens(text));
    const names = wanted.filter((n) => present.has(n));
    if (names.length === 0) {
      return { text };
    }
    await Tools.look(chat.tools);
    const reads = await Promise.all(names.map((name) => Tools.skill_read(chat.tools, name, AbortSignal.timeout(SKILL_WAIT))));
    let head = "";
    const cmds: string[] = [];
    for (const [k, found] of reads.entries()) {
      const name = names[k];
      if (typeof found === "string") {
        Chat.note(chat, found + ", so the message went as written.");
        continue;
      }
      head += Prompts.prompt("skill-used", { name, device: found.device, file: found.file }) + "\n\n" + found.text.trim() + "\n\n";
      cmds.push(name);
    }
    return cmds.length === 0 ? { text } : { text: head + text, lead: head.length, cmds };
  }

  export async function read(body: Body, at: number, n: number): Promise<Buffer<ArrayBuffer>> {
    const buf = Buffer.alloc(n);
    const got = await body.fh.read(buf, 0, n, at);
    return buf.subarray(0, got.bytesRead);
  }

  // the turn's hop and origin, kept with the memory, so a turn cut and
  // continued (a restart, a usage limit) keeps them: the message
  // that starts a turn sets them, another agent's to its own, a timer's or
  // job's to 0 and this chat (null), the app's own note leaves them;
  // mid-turn only the user's sets them, to 0 and this chat. The app's note
  // is for its turn only: no message of the memory
  export function posted(chat: Chat, post: Pending): Msg {
    const fresh = chat.fresh;
    const keep = post.kind !== "user" && (!fresh || post.kind === "note");
    if (post.kind === "user") {
      chat.cut_after = false;
      chat.cut_disabled = false;
    }
    const hop = post.kind === "user" ? 0 : keep ? Math.max(chat.mem.hop, post.hop ?? 0) : post.hop ?? 0;
    const origin = post.kind === "user" ? null : keep ? chat.mem.origin : post.origin === undefined || post.origin === chat.id ? null : post.origin;
    chat.fresh = false;
    let save = hop !== chat.mem.hop || origin !== chat.mem.origin;
    if (save) {
      [chat.mem.hop, chat.mem.origin] = [hop, origin];
    }
    if (post.kind === "note") {
      if (fresh && chat.main.wait.length === 0 && chat.mem.turn_at !== chat.mem.count) {
        chat.mem.turn_at = chat.mem.count;
        save = true;
      }
      if (save) {
        Memory.save(chat.mem);
      }
      return { id: chat.mem.count, end: chat.mem.count, note: post.starter === undefined ? post.text : Prompts.prompt(post.starter), date: new Date().toISOString() };
    }
    const msg = Chat.push(chat, chat.main, post.kind, post.text, post.images, false, post.act, { ...(post.from === undefined ? {} : { from: post.from }), ...(post.lead === undefined ? {} : { lead: post.lead }), ...(post.cmds === undefined ? {} : { cmds: post.cmds }) }, true);
    if (fresh && chat.mem.turn_at !== msg.id) {
      chat.mem.turn_at = msg.id;
      save = true;
    }
    if (save) {
      Memory.save(chat.mem);
    }
    return msg;
  }

  export function queued(chat: Chat, run: Run<Pending, Msg>): void {
    chat.mem.queue = run.queue.map((x) => x.q);
    Memory.save_queue(chat.mem);
    Chat.all(chat, Chat.state(chat));
  }

  export async function pictured(chat: Chat, text: string, had: string[]): Promise<string[]> {
    const urls = Md.md_pasted(text).map(([, , , url]) => url).filter((url) => /\.(?:png|jpeg|gif|webp)$/.test(url));
    const out: string[] = [];
    for (const url of [...new Set(urls)].filter((u) => !had.includes(u.slice(u.lastIndexOf("/") + 1)))) {
      const file = Main.stored(url);
      const added = file === null ? null : await Memory.image_add(chat.mem, fs.readFileSync(file));
      out.push(...(added === null ? [] : [added]));
    }
    return out;
  }

  export function writing<T>(chat: Chat, write: () => Promise<T>): Promise<T> {
    const run = chat.writes.then(async () => {
      chat.held = [];
      try {
        return await write();
      } finally {
        const held = chat.held ?? [];
        chat.held = null;
        chat.mem.open = 0;
        held.forEach((step) => step());
      }
    });
    chat.writes = run.catch(() => {});
    return run;
  }

  export function hold(chat: Chat, step: () => void): void {
    if (chat.held === null) {
      step();
    } else {
      chat.held.push(step);
    }
  }

  export async function* pieces(body: Body, at: number, cut: (text: string) => string[]): AsyncGenerator<[string[], boolean]> {
    const dec = new TextDecoder();
    let rest = "";
    do {
      const buf = await Chat.read(body, at, READ);
      at += buf.length;
      const all = cut(rest + dec.decode(buf, { stream: at < body.size }));
      rest = at < body.size ? all.pop() ?? "" : "";
      if (rest.length > READ) {
        throw new Error("A line over " + READ + " characters: no import sends it.");
      }
      yield [all, at < body.size];
    } while (at < body.size);
  }

  export function draft_flush(chat: Chat): void {
    if (chat.draft_save !== null) {
      clearTimeout(chat.draft_save);
      chat.draft_save = null;
      Memory.save(chat.mem);
    }
  }

  export function draft_set(chat: Chat, text: string, by: string, immediate = false, caret?: number, echo?: Sock): void {
    if (text === chat.mem.draft) {
      if (echo !== undefined && by !== "") {
        Chat.send(echo, { $: "draft", agent: chat.id, text, rev: chat.draft_rev, by });
      }
      return;
    }
    chat.mem.draft = text;
    chat.draft_rev += 1;
    if (immediate) {
      if (chat.draft_save !== null) {
        clearTimeout(chat.draft_save);
        chat.draft_save = null;
      }
      Memory.save(chat.mem);
    } else if (chat.draft_save === null) {
      chat.draft_save = setTimeout(() => {
        chat.draft_save = null;
        if (Main.chats.get(chat.id) === chat) {
          Memory.save(chat.mem);
        }
      }, DRAFT_SAVE);
    }
    Chat.all(chat, { $: "draft", agent: chat.id, text, rev: chat.draft_rev, ...(by === "" ? {} : { by }), ...(caret === undefined ? {} : { caret }) });
  }

  export function draft_combine(cur: string, text: string, at: number | null, rev: number | null, cur_rev: number): { next: string; caret: number } {
    if (at !== null && rev !== null && rev === cur_rev && at >= 0 && at <= cur.length) {
      const before = cur.slice(0, at);
      const after = cur.slice(at);
      const pre = /\S$/.test(before) ? " " : "";
      const post = /^\S/.test(after) ? " " : "";
      return { next: before + pre + text + post + after, caret: before.length + pre.length + text.length };
    }
    const pre = /\S$/.test(cur) ? " " : "";
    const next = cur + pre + text;
    return { next, caret: next.length };
  }

  export function draft_insert(chat: Chat, text: string, at: number | null, rev: number | null): void {
    const { next, caret } = Chat.draft_combine(chat.mem.draft, text, at, rev, chat.draft_rev);
    Chat.draft_set(chat, next, "", true, caret);
  }

  export function recording_drop(chat: Chat, sock: Sock): void {
    if (chat.recording.delete(sock)) {
      Chat.change(chat);
    }
  }

  export async function voice(chat: Chat, id: string, type: string, body: Body, msg: Record<string, unknown>): Promise<Answer> {
    const vp = config.config_voice_provider();
    if (vp === null) {
      await body.fh.close().catch(() => {});
      return { error: "STT needs a configured API provider" };
    }
    if (config.is_openrouter_provider(vp.id) && config.provider_key(vp.id) === "") {
      await body.fh.close().catch(() => {});
      return { error: "STT needs an API key for " + vp.name };
    }
    if (config.VOICE === "") {
      await body.fh.close().catch(() => {});
      return { error: "STT needs a model" };
    }
    if (body.size === 0) {
      await body.fh.close().catch(() => {});
      return { error: "No words heard." };
    }
    const at = typeof msg.at === "string" && /^\d+$/.test(msg.at) ? Number(msg.at) : null;
    const rev = typeof msg.rev === "string" && /^\d+$/.test(msg.rev) ? Number(msg.rev) : null;
    const tab = typeof msg.tab === "string" ? msg.tab : "";
    const send = msg.send === "true" || msg.send === "1" || msg.send === true;
    if (tab !== "") {
      for (const s of [...chat.recording]) {
        if (s.data.tab === tab) {
          chat.recording.delete(s);
        }
      }
    }
    chat.transcribing += 1;
    Chat.mark(chat, id, { ans: { going: true } });
    Chat.change(chat);
    void Chat.transcribe_bg(chat, type, body, at, rev, send);
    return { going: true };
  }

  export async function transcribe_bg(chat: Chat, type: string, body: Body, at: number | null, rev: number | null, send = false): Promise<void> {
    try {
      const text = await Audio.transcribe(body, type, OpenAI.transcribe);
      if (Main.chats.get(chat.id) !== chat) {
        return;
      }
      if (text === "") {
        Chat.all(chat, { $: "note", text: "No words heard." });
      } else if (send) {
        if (rev === null || rev !== chat.draft_rev) {
          Chat.draft_insert(chat, text, at, rev);
          Chat.all(chat, { $: "note", text: "Draft changed while transcribing; inserted text instead of sending." });
        } else {
          const { next } = Chat.draft_combine(chat.mem.draft, text, at, rev, chat.draft_rev);
          const trimmed = next.trim();
          if (trimmed === "") {
            Chat.all(chat, { $: "note", text: "No words heard." });
          } else if (chat.closing) {
            Chat.draft_set(chat, next, "", true, next.length);
            Chat.all(chat, { $: "note", text: Chat.name(chat) + " is being archived." });
          } else if (Chat.archived(chat)) {
            Chat.draft_set(chat, next, "", true, next.length);
            Chat.all(chat, { $: "note", text: Chat.name(chat) + " is archived: restore it in Settings to message it." });
          } else {
            const pics = await Chat.pictured(chat, trimmed, []);
            const known_skills = new Set(Tools.slashes(chat.tools).map((s) => s.name));
            const cmds = [...new Set(slash_tokens(trimmed).filter((n) => known_skills.has(n)))];
            const led = await Chat.led(chat, trimmed, cmds.length > 0 ? cmds.join(" ") : null);
            if (Main.chats.get(chat.id) !== chat) {
              return;
            }
            if (chat.closing) {
              Chat.draft_set(chat, next, "", true, next.length);
              Chat.all(chat, { $: "note", text: Chat.name(chat) + " is being archived." });
            } else if (Chat.archived(chat)) {
              Chat.draft_set(chat, next, "", true, next.length);
              Chat.all(chat, { $: "note", text: Chat.name(chat) + " is archived: restore it in Settings to message it." });
            } else if (chat.draft_rev !== rev) {
              Chat.draft_insert(chat, text, at, rev);
              Chat.all(chat, { $: "note", text: "Draft changed while transcribing; inserted text instead of sending." });
            } else {
              const why = await Run.take(chat.main, { kind: "user", text: led.text, images: pics, ...(led.lead === undefined ? {} : { lead: led.lead }), ...(led.cmds === undefined ? {} : { cmds: led.cmds }) });
              if (why === null) {
                if (chat.draft_rev === rev) {
                  Chat.draft_set(chat, "", "", true, 0);
                }
              } else {
                Chat.draft_set(chat, next, "", true, next.length);
                Chat.all(chat, { $: "note", text: why });
              }
            }
          }
        }
      } else {
        Chat.draft_insert(chat, text, at, rev);
      }
    } catch (err) {
      if (Main.chats.get(chat.id) === chat) {
        Chat.all(chat, { $: "note", text: err_redact(err_why(err), config.all_provider_keys()) });
      }
    } finally {
      await body.fh.close().catch(() => {});
      chat.transcribing = Math.max(0, chat.transcribing - 1);
      if (Main.chats.get(chat.id) === chat) {
        Chat.change(chat);
      }
    }
  }

  export function begin(chat: Chat): void {
    Tools.left(chat.tools);
    Tools.hold(chat.tools, chat.who);
    chat.noted = false;
    chat.failed_at = null;
    chat.report_why = null;
    chat.partial_reply = "";
    chat.long_retries = 0;
    chat.long_at = -1;
    chat.cut_after = false;
    chat.cut_disabled = false;
  }

  export function has_acted(chat: Chat): boolean {
    const start = Math.max(0, chat.mem.report_from);
    for (let i = chat.mem.count - 1; i >= start; i--) {
      const m = Memory.at(chat.mem, i);
      if (m.imported !== true && (m.kind === "tool" || m.kind === "reply")) {
        return true;
      }
    }
    return false;
  }

  export function ending(chat: Chat): void {
    Tools.free(chat.tools, chat.who);
    const halt = chat.main.halt.signal;
    const reason: unknown = halt.reason;
    const why = halt.aborted && typeof reason === "string" ? reason : null;
    if (why !== null && chat.report_why === null && !chat.report_suppressed) {
      chat.report_why = why;
    }
    Chat.capture_partial(chat);
    Chat.halted(chat, why);
    chat.sums = null;
    chat.turn_talk = null;
    chat.turn_tail = false;
  }

  export function capture_partial(chat: Chat): void {
    const live_reply = chat.main.live.filter((l) => l.kind === "reply").map((l) => l.text).join("").trim();
    if (live_reply !== "") {
      chat.partial_reply = live_reply;
    }
  }

  export function finish(chat: Chat): void {
    Memory.close(chat.mem);
    chat.fresh = true;
    Chat.live(chat, chat.main, []);
    Chat.phone(chat, true);
    Chat.maybe_report(chat);
    Chat.after(chat);
    Chat.change(chat);
  }

  export function maybe_report(chat: Chat): void {
    if (chat.report_task !== null) {
      return;
    }
    const agent = Team.get(chat.id);
    if (agent === null || agent.archived !== 0) {
      return;
    }
    if (agent.temp === 0 || chat.report_suppressed) {
      if (chat.mem.report_to !== null || chat.mem.report_pending !== null || chat.report_why !== null) {
        Chat.clear_report(chat);
      }
      return;
    }
    if (chat.resume !== null) {
      return;
    }
    const abnormal = chat.report_why !== null;
    if (!abnormal) {
      if (chat.main.queue.length > 0 || chat.main.wait.length > 0) {
        return;
      }
      if (Tools.bg(chat.tools, (a) => a === chat.who).length > 0) {
        return;
      }
    }
    void Chat.deliver_report(chat, chat.report_why);
  }

  export function collect_replies(chat: Chat, from: number): string[] {
    const out: string[] = [];
    for (let i = Math.max(0, from); i < chat.mem.count; ) {
      const m = Memory.at(chat.mem, i);
      const [a, b] = Memory.pages_of(chat.mem, i);
      if (m.kind === "reply" && m.imported !== true) {
        const joined = Array.from({ length: b - a }, (_, k) => Memory.at(chat.mem, a + k).text).join("").trim();
        if (joined !== "") {
          out.push(joined);
        }
      }
      i = b;
    }
    return out;
  }

  export function clear_report(chat: Chat): void {
    chat.mem.report_to = null;
    chat.mem.report_from = chat.mem.count;
    chat.mem.report_hop = 0;
    chat.mem.report_origin = null;
    chat.mem.report_id = null;
    chat.mem.report_pending = null;
    chat.report_why = null;
    chat.partial_reply = "";
    Memory.save(chat.mem);
  }

  export function report_target(chat: Chat, agent: Agent): string | null {
    if (agent.temp === 0) {
      return null;
    }
    if (chat.mem.report_pending !== null) {
      return chat.mem.report_pending.to || null;
    }
    return chat.mem.report_to ?? agent.parent;
  }

  export function flush_report(chat: Chat): Promise<void> {
    if (chat.report_task !== null) {
      return chat.report_task;
    }
    const agent = Team.get(chat.id);
    if (agent === null || agent.temp === 0 || chat.report_suppressed) {
      if (chat.mem.report_to !== null || chat.mem.report_pending !== null || chat.report_why !== null) {
        Chat.clear_report(chat);
      }
      return Promise.resolve();
    }
    const outbox = chat.mem.report_pending;
    if (outbox === null) {
      return Promise.resolve();
    }
    const run = (async () => {
      if (outbox.to !== "") {
        const parent_chat = Main.chats.get(outbox.to);
        if (parent_chat !== undefined && !Chat.has_act(parent_chat, outbox.id)) {
          const post: Pending = {
            kind   : "work",
            text   : outbox.text,
            images : [],
            from   : chat.id,
            act    : outbox.id,
            hop    : outbox.hop,
            ...(outbox.origin === null ? {} : { origin: outbox.origin }),
          };
          if (Chat.archived(parent_chat)) {
            Chat.held(parent_chat, post);
          } else {
            const err = await Run.take(parent_chat.main, post);
            Chat.change(parent_chat);
            if (err !== null) {
              console.error("ki: report delivery to " + outbox.to + " failed: " + err);
              return;
            }
          }
        }
      }
      Chat.clear_report(chat);
      const latest = Team.get(chat.id) ?? agent;
      if (latest !== null && latest.temp !== 0 && latest.archived === 0) {
        Memory.quiesce(chat.mem);
        Agy.drop_chat(chat.id);
        Chat.timers_abort(chat);
        const err = Team.archive(chat.id, true);
        if (err !== null) {
          console.error("ki: could not archive temporary agent " + chat.id + ": " + err);
        }
        Main.chats.forEach((c) => Chat.change(c));
        Main.team_soon();
      }
    })();
    const tracked = run.finally(() => {
      if (chat.report_task === tracked) {
        chat.report_task = null;
      }
    });
    chat.report_task = tracked;
    return tracked;
  }

  export async function deliver_report(chat: Chat, why: string | null): Promise<void> {
    if (chat.report_task !== null) {
      await chat.report_task;
      return;
    }
    const agent = Team.get(chat.id);
    if (agent === null || agent.archived !== 0 || agent.temp === 0 || chat.report_suppressed) {
      if (chat.mem.report_to !== null || chat.mem.report_pending !== null || chat.report_why !== null) {
        Chat.clear_report(chat);
      }
      return;
    }
    if (chat.mem.report_pending !== null) {
      await Chat.flush_report(chat);
      return;
    }
    const target_id = chat.mem.report_to ?? agent.parent;
    const from = chat.mem.report_from;
    const partial = chat.partial_reply.trim();
    const replies = Chat.collect_replies(chat, from);
    let body: string;
    if (why === null) {
      body = replies.at(-1) ?? (partial || "(no reply)");
    } else {
      const parts = [...replies];
      if (partial !== "" && parts.at(-1) !== partial) {
        parts.push(partial);
      }
      parts.push(why);
      body = parts.join("\n\n");
    }
    const report_text = "[" + agent.name + " (" + agent.id + ")]\n" + body;
    const id = chat.mem.report_id ?? ("report " + chat.id + " " + crypto.randomUUID());
    const origin = chat.mem.report_origin ?? chat.mem.origin;
    chat.mem.report_pending = {
      id,
      to     : target_id ?? "",
      text   : report_text,
      hop    : chat.mem.report_hop,
      origin,
    };
    chat.report_why = null;
    chat.partial_reply = "";
    Memory.save(chat.mem);
    await Chat.flush_report(chat);
  }

  export function run_context(chat: Chat): { hop?: number; origin?: string } {
    const agent = Team.get(chat.id);
    if (agent === null || agent.temp === 0) {
      return {};
    }
    const hop = chat.mem.report_to !== null ? Math.min(config.HOPS, chat.mem.report_hop + 1) : chat.mem.hop;
    const origin = chat.mem.report_origin ?? chat.mem.origin ?? chat.mem.report_to ?? agent.parent ?? null;
    return { hop, ...(origin === null ? {} : { origin }) };
  }

  // the first message the turn tells whole, at a leaf's start, so the
  // view's leaves hold none of what it tells (#252)
  export function from(chat: Chat): number {
    const e = Memory.edge(chat.mem, Memory.whole(chat.mem, chat.main.wait[0].id));
    const last = chat.main.wait.findLast((m) => m.note === undefined);
    return last !== undefined && e >= last.end ? last.id : e;
  }

  export async function call(chat: Chat, take: () => Msg[]): Promise<Asked | null> {
    const mem = chat.mem;
    const halt = chat.main.halt;
    const resumed = chat.resumed_turn;
    chat.resumed_turn = false;
    const note = chat.main.wait.at(-1)?.note;
    if (note !== Prompts.prompt("go-on") && note !== Prompts.prompt("compacted")) {
      chat.limits = null;
    }
    const limits = Chat.limits(chat);
    const snap = mem.talk === null
      ? { id: null as number | null, talk: null as number | null, cuts: [] as number[], head: null as string | null }
      : { id: chat.talk_id, talk: mem.talk, cuts: [...mem.talk_cuts], head: mem.talk_head };
    chat.turn_talk = snap.id;
    Chat.unpark(chat);
    if (halt.signal.aborted) {
      chat.turn_talk = null;
      return null;
    }
    Main.follow();
    const none = config.config_none();
    if (none !== null) {
      chat.turn_talk = null;
      Chat.failed(chat, none);
      return null;
    }
    Chat.change(chat);
    if (!resumed) {
      await Tools.look(chat.tools);
    }
    if (halt.signal.aborted) {
      chat.turn_talk = null;
      return null;
    }
    let tail: { pin: number; lines: Array<{ j: number; text: string }> } | null = null;
    const settle_once = snap.talk === null && chat.tail_settle;
    let from = -1;
    while (from !== Chat.from(chat)) {
      from = Chat.from(chat);
      tail = null;
      if (snap.talk === null) {
        if (mem.talk === null && mem.talk_was !== null) {
          mem.talk_was = null;
          chat.talk_was_id = 0;
          Memory.fit(mem, true);
          Memory.save(mem);
        }
        if (!settle_once) {
          const end = Memory.leaf_at(mem, from);
          if (Memory.built_to(mem, from)) {
            if (mem.tail_at !== null) {
              mem.tail_at = null;
              if (mem.talk === null && mem.talk_was === null) {
                Memory.fit(mem, true);
              }
            }
            continue;
          }
          const room = Chat.tail_room(chat);
          const pin = mem.tail_at;
          const kept_tail = pin !== null && pin < end ? Memory.tail_lines(mem, pin, end, room) : null;
          if (pin !== null && kept_tail !== null) {
            tail = { pin, lines: kept_tail };
            continue;
          }
          mem.tail_at = null;
          if (mem.talk === null && mem.talk_was === null) {
            Memory.fit(mem, true);
          }
          const first = Memory.first(mem);
          if (first >= end) {
            continue;
          }
          const fresh_tail = Memory.tail_lines(mem, first, end, room);
          if (fresh_tail !== null) {
            mem.tail_at = first;
            tail = { pin: first, lines: fresh_tail };
            continue;
          }
        }
      }
      const upto = snap.talk === null ? from : snap.head !== null ? 0 : Math.min(from, snap.talk);
      chat.sums = { from: upto, total: (chat.sums?.total ?? 0) + Memory.unbuilt(mem, upto) };
      if (chat.sums.total > 0 || Memory.merging(mem)) {
        Chat.all(chat, Chat.state(chat));
      }
      const why = await Memory.settle(mem, upto, halt.signal);
      if (why !== null) {
        chat.sums = null;
        chat.turn_talk = null;
        chat.turn_tail = false;
        if (!halt.signal.aborted) {
          Chat.failed(chat, why);
        }
        return null;
      }
    }
    chat.sums = null;
    if (settle_once) {
      chat.tail_settle = false;
    }
    chat.turn_tail = tail !== null;
    const start = chat.main.wait[0].id;
    let save = mem.turn_at !== start;
    mem.turn_at = start;
    let head = snap.head;
    let cuts = snap.cuts;
    if (snap.talk === null) {
      if (mem.talk === null && mem.talk_was !== null) {
        mem.talk_was = null;
        chat.talk_was_id = 0;
        Memory.fit(mem, true);
        save = true;
      }
    } else {
      head ??= Memory.talk_prefix(mem, from, mem.view.parts, snap.talk);
      if (from > (cuts.at(-1) ?? snap.talk)) {
        cuts = [...cuts, from];
      }
      if (mem.talk !== null && chat.talk_id === snap.id) {
        if (mem.talk_head !== head) {
          mem.talk_head = head;
          save = true;
        }
        if (cuts.length > mem.talk_cuts.length) {
          mem.talk_cuts = [...cuts];
          save = true;
        }
      } else if (mem.talk_was !== null && chat.talk_was_id === snap.id) {
        if (mem.talk_was.head !== head) {
          mem.talk_was.head = head;
          save = true;
        }
        if (cuts.length > mem.talk_was.cuts.length) {
          mem.talk_was.cuts = [...cuts];
          save = true;
        }
      }
    }
    if (save) {
      Memory.save(mem);
    }
    const msgs = take();
    chat.call_count = mem.count;
    chat.call_from = from;
    // a turn carried on after a limit or a failure took its own note again
    const kept = msgs.filter((m, k) => (m.note === undefined ? m.end > from : msgs.findIndex((x) => x.note === m.note) === k));
    const says = kept.map((m) => Chat.told(mem, m, from));
    const view = snap.talk === null ? (tail !== null ? Memory.blocks(mem, tail.pin, mem.view.parts, tail.lines) : Memory.view(mem, from, Memory.fitted(mem))) : Memory.view(mem, from, mem.view.parts, snap.talk, cuts, head, true, Main.media_in);
    const was_stopped = chat.stopped;
    const text = (was_stopped ? STOPPED_TOLD + "\n\n" : "") + says.map((say) => AskAI.labeled(say)).join("\n\n");
    const turn_date = kept.reduce<string | null>((d, m) => (m.note === undefined ? Memory.at(mem, m.end - 1).date : m.date ?? d), null) ?? (mem.count > 0 ? Memory.at(mem, mem.count - 1).date : null);
    const turn = Prompts.prompt("turn") + (turn_date === null ? "" : " " + Memory.clock(turn_date));
    chat.stopped = false;
    const server = Tools.at(chat.tools, chat.who);
    chat.eye = Chat.eye(mem, from);
    chat.socks.forEach((sock) => Chat.show(chat, sock));
    const media = says.flatMap((say) => say.media ?? []);
    const devices = Tools.devices(chat.tools);
    const skills = Tools.skills(chat.tools);
    const at_work = Tools.at_work(chat.tools, chat.who);
    const turn_block: Block = { text: turn + "\n\n" + text, mark: true, imgs: says.flatMap((say) => say.imgs), ...(media.length > 0 ? { media } : {}) };
    const blocks = [...view, devices, skills, at_work, turn_block];
    const warm: Warm = {
      env   : [devices.text, skills.text],
      delta : [turn_block],
      from  : start,
      at    : () => chat.mem.count,
      drain : () => Chat.drain(chat.main),
      clean : !was_stopped && from === start && kept.every((m) => m.note === undefined),
    };
    const model = chat.pick.model;
    const talking = snap.talk !== null;
    const session = snap.id;
    const cut_was_after = chat.cut_after;
    let first_used = false;
    let cut_by: string | null = null;
    const used = (tokens: number, by: Pick, at?: number) => {
      if (talking && session !== null) {
        Chat.used(chat, tokens, session, by, at);
      } else if (!talking && Number.isFinite(tokens) && tokens > 0) {
        Chat.used_std(chat, tokens, by, at);
        const limit = Pick.input(by, config.OFFER.catalog);
        if (limit > 0) {
          const floor = Math.floor(limit * CUT_FLOOR);
          if (!first_used) {
            first_used = true;
            if (cut_was_after) {
              chat.cut_after = false;
              chat.cut_disabled = tokens >= floor;
            } else if (chat.cut_disabled && tokens < floor) {
              chat.cut_disabled = false;
            }
          } else if (chat.cut_disabled && tokens < floor) {
            chat.cut_disabled = false;
          }
          if (!chat.cut_disabled && tokens >= Math.floor(limit * CUT_AT)) {
            cut_by = Chat.used_key(by);
          }
        }
      }
    };
    const cut = talking ? undefined : (by: Pick) => cut_by === Chat.used_key(by);
    const context = talking ? { at: () => chat.mem.count, bytes: (from: number, to: number) => Memory.talk_size(chat.mem, to, from) } : undefined;
    const is_temp = (Team.get(chat.id)?.temp ?? 0) !== 0;
    const fresh = is_temp && !Chat.has_acted(chat);
    const ask = { ...Pick.ask(chat.pick, config.OFFER.catalog), ...Chat.system(chat), chat: chat.id, searches: true, server, blocks, talk: talking, no_wait: true, fresh, limits, who: chat.who, warm, used, cut, context };
    chat.model = model;
    chat.asked = true;
    return ask;
  }

  // the work of the call that ended goes into memory (#252)
  export function ended(chat: Chat, end: End): boolean {
    Memory.close(chat.mem);
    const main = chat.main;
    const halt = main.halt;
    const turn_talk = chat.turn_talk;
    const turn_tail = chat.turn_tail;
    chat.turn_talk = null;
    chat.turn_tail = false;
    if (end.ok) {
      chat.limits = null;
      chat.long_retries = 0;
      chat.long_at = -1;
      if (end.cut !== true) {
        chat.cut_after = false;
      }
    }
    const prepare_compact = () => {
      Agy.drop(chat.id, chat.who);
      chat.mem.tail_at = null;
      chat.mem.std_used = {};
      chat.tail_settle = true;
      if (chat.mem.talk === null && chat.mem.talk_was === null) {
        Memory.fit(chat.mem, true);
      }
    };
    const exit_talk = () => {
      if (turn_talk === null) {
        return;
      }
      if (chat.mem.talk !== null && chat.talk_id === turn_talk) {
        Chat.talk_off(chat, TALK_LONG);
      } else if (chat.mem.talk_was !== null && chat.talk_was_id === turn_talk) {
        chat.mem.talk_was = null;
        chat.talk_was_id = 0;
        Memory.fit(chat.mem, true);
        Memory.save(chat.mem);
        Chat.change(chat);
      }
    };
    const requeue = (continue_turn: boolean) => {
      if (main.sent.length > 0) {
        main.sent.forEach((s) => (s.taken = false));
        main.wait.unshift(...main.sent.map((s) => s.m));
      }
      if ((continue_turn || main.wait.length === 0) && !main.wait.some((m) => m.note === Prompts.prompt("compacted"))) {
        main.queue.unshift({ q: { kind: "note", text: "", starter: "compacted", images: [] }, done: () => {} });
      }
    };
    if (end.ok && end.cut === true && !halt.signal.aborted) {
      chat.cut_after = true;
      prepare_compact();
      requeue(true);
      return true;
    }
    if (!end.ok && !halt.signal.aborted && end.long === true) {
      const can_shrink = turn_talk !== null
        || turn_tail
        || end.acted === true
        || chat.mem.count > chat.call_count
        || !Memory.built_to(chat.mem, chat.call_from)
        || (chat.mem.talk === null && chat.mem.talk_was === null && chat.mem.tail_at === null && chat.mem.view.size > chat.mem.view.high);
      if (can_shrink && chat.mem.count !== chat.long_at && chat.long_retries < LONG_RETRIES) {
        chat.long_retries += 1;
        chat.long_at = chat.mem.count;
        exit_talk();
        prepare_compact();
        requeue(end.acted === true);
        return true;
      }
    }
    if (!end.ok && !halt.signal.aborted) {
      const is_temp = (Team.get(chat.id)?.temp ?? 0) !== 0;
      const first_call_limit = is_temp && end.limits !== undefined && end.acted !== true && !Chat.has_acted(chat);
      if (end.limits === undefined || first_call_limit) {
        Chat.failed(chat, end.text);
        const on = end.limits === undefined ? "" : " on " + chat.pick.model;
        chat.report_why = "failed" + on + ": " + (end.long === true ? end.why ?? end.text : end.text);
      } else {
        Chat.park(chat, end);
      }
    }
    if (end.long && turn_talk !== null) {
      exit_talk();
    } else if (end.long && turn_tail) {
      chat.mem.tail_at = null;
      chat.tail_settle = true;
      if (chat.mem.talk === null && chat.mem.talk_was === null) {
        Memory.fit(chat.mem, true);
      }
    }
    if (end.ok) {
      Chat.phone(chat, false);
    }
    return !halt.signal.aborted;
  }

  export function from_of(kind: Kind, text: string, sender?: string): string {
    return kind === "user" ? Prompts.sender("user") : kind !== "work" ? Prompts.sender("ki") : sender !== undefined ? Team.get(sender)?.name ?? Prompts.sender("agent") : text.startsWith(JOB) ? Prompts.sender("job") : text.startsWith("[Timer ") ? Prompts.sender("timer") : report_read(text)?.name ?? Prompts.sender("timer");
  }

  export function peek(chat: Chat, post: Pending): Said {
    if (post.kind === "note") {
      return { text: post.starter === undefined ? post.text : Prompts.prompt(post.starter), imgs: [], from: Prompts.sender("ki") };
    }
    const imgs = Memory.image_list(chat.mem, post.images);
    const media = Main.media_in(post.text);
    return { text: post.text, imgs, ...(media.length > 0 ? { media } : {}), from: Chat.from_of(post.kind, post.text, post.from) };
  }

  // messages a to b, sent by who their kind says: a report or a timer's
  // message is work, the app's own (a go-on, a restart) a note
  export function said(mem: Memory, a: number, b: number): Said {
    const { kind, text, from: sender } = Memory.at(mem, a);
    const from = Chat.from_of(kind, text, sender);
    const say = Memory.say(mem, a, b);
    const media = Main.media_in(say.text);
    return { ...say, ...(media.length > 0 ? { media } : {}), from };
  }

  export function told(mem: Memory, m: Msg, from: number): Said {
    if (m.note !== undefined) {
      return { text: m.note, imgs: [], from: Prompts.sender("ki") };
    }
    const start = Math.max(m.id, from);
    const said = Chat.said(mem, start, m.end);
    if (start > m.id) {
      const lead = Memory.lead_text(mem, m.id, start);
      if (lead !== "") {
        return { ...said, text: lead + said.text };
      }
    }
    return said;
  }

  // another agent's message, as it lands in that one's chat: a turn there,
  // one hop on from this turn's
  export async function message(chat: Chat, to: string, text: string, base_hop = chat.mem.hop, origin = chat.mem.origin ?? chat.id): Promise<Done> {
    if (to.includes("@")) {
      return await Chat.message_peer(chat, to, text, base_hop);
    }
    const name = Chat.name(chat);
    const them = Team.resolve(to, true) ?? Team.by_name(to);
    const hop = base_hop + 1;
    if (them === null || them.id === chat.id) {
      const others = Team.active().filter((a) => a.id !== chat.id).map((a) => a.name);
      return { text: (them === null ? "No agent " + to + "." : "That's you.") + " The others: " + (others.join(", ") || "none") + ".", fail: true };
    }
    if (them.archived !== 0) {
      return { text: them.temp !== 0 ? them.name + " (" + them.id + ") has finished and been archived." : them.name + " is archived.", fail: true };
    }
    if (hop > config.HOPS) {
      return { text: "hop limit reached, wait for the user", fail: true };
    }
    const there = Main.chats.get(them.id);
    if (there === undefined) {
      return { text: "No chat for " + them.name + ".", fail: true };
    }
    if (there.closing) {
      return { text: them.name + " is being archived.", fail: true };
    }
    const should_report = them.temp !== 0 ? them.parent : null;
    const prev_report = { to: there.mem.report_to, from: there.mem.report_from, hop: there.mem.report_hop, origin: there.mem.report_origin, id: there.mem.report_id };
    let set_report = false;
    if (should_report !== null && there.mem.report_to === null) {
      there.mem.report_to = should_report;
      there.mem.report_from = there.mem.count;
      there.mem.report_hop = base_hop;
      there.mem.report_origin = origin;
      there.mem.report_id = "report " + there.id + " " + crypto.randomUUID();
      Memory.save(there.mem);
      set_report = true;
    }
    const why = await Run.take(there.main, { kind: "work", text: "[" + name + "] " + text, images: [], hop, from: chat.id, origin });
    if (why !== null) {
      if (set_report) {
        there.mem.report_to = prev_report.to;
        there.mem.report_from = prev_report.from;
        there.mem.report_hop = prev_report.hop;
        there.mem.report_origin = prev_report.origin;
        there.mem.report_id = prev_report.id;
        Memory.save(there.mem);
      }
      return { text: why, fail: true };
    }
    const parent = them.temp !== 0 && them.parent !== null && them.parent !== chat.id ? Team.get(them.parent) : null;
    const note = them.temp !== 0 && them.parent === chat.id
      ? "Sent to " + them.name + " (" + them.id + "). It will report back when done."
      : parent !== null
        ? "Sent to " + them.name + " (" + them.id + "). It reports back to " + parent.name + ", not you: a reply to you comes only if it messages you."
        : "Sent to " + them.name + " (" + them.id + "). It doesn't answer by itself: a reply comes only if it messages you.";
    return { text: note, fail: false };
  }

  export async function message_peer(chat: Chat, to: string, text: string, base_hop: number): Promise<Done> {
    const at = to.indexOf("@");
    const remote = to.slice(0, at).trim();
    const peer_name = to.slice(at + 1).trim();
    if (!Team.peer_name_ok(remote) || peer_name === "" || peer_name.includes("@")) {
      return { text: "Invalid remote agent address " + to + ": use agent@peer.", fail: true };
    }
    const hop = base_hop + 1;
    if (hop > config.HOPS) {
      return { text: "hop limit reached, wait for the user", fail: true };
    }
    const peer = Peers.by_name(peer_name);
    if (peer === null) {
      const known = Peers.list().map((p) => p.name);
      return { text: "No peer " + peer_name + "." + (known.length === 0 ? " No outbound peers are configured." : " Peers: " + known.join(", ") + "."), fail: true };
    }
    const local_name = Chat.name(chat);
    const from = Team.peer_name_ok(local_name) ? local_name : chat.id;
    const redact = (s: string): string => {
      let out = s.replace(/\bBearer\s+\S+/gi, "Bearer [redacted]");
      if (peer.token !== "") {
        out = out.split(peer.token).join("[redacted]");
      }
      return out;
    };
    let res: Response;
    try {
      res = await fetch(peer.url + "/api/message/" + encodeURIComponent(remote), {
        method   : "POST",
        headers  : { authorization: "Bearer " + peer.token, "content-type": "application/json" },
        body     : JSON.stringify({ text, from, hop }),
        signal   : AbortSignal.timeout(PEER_TIMEOUT),
        redirect : "error",
      });
    } catch (err) {
      return { text: "Couldn't reach peer " + peer.name + ": " + redact(err_why(err)), fail: true };
    }
    await res.body?.cancel().catch(() => {});
    if (!res.ok) {
      const why = res.status === 401 ? "unauthorized"
        : res.status === 404 ? "remote agent not found or not allowed"
        : res.status === 413 ? "message too long"
        : res.status === 429 ? "rate limit exceeded"
        : res.status === 400 ? "bad request or hop limit reached"
        : res.status === 507 ? "remote disk full"
        : "";
      return { text: "Peer " + peer.name + " rejected the message (HTTP " + res.status + (why === "" ? "" : ": " + why) + ").", fail: true };
    }
    return { text: "Sent to " + remote + "@" + peer.name + ".", fail: false };
  }

  export function failed(chat: Chat, why: string): void {
    if (chat.report_why === null) {
      chat.report_why = "failed: " + why;
    }
    Chat.note(chat, "No reply: " + why.replace(/\.$/, "") + ". Send a message to try again.", true);
  }

  export function limits(chat: Chat): number {
    return chat.limits?.provider === chat.pick.provider ? chat.limits.n : 0;
  }

  export function park(chat: Chat, end: End): void {
    const n = end.limits ?? 0;
    const provider = end.provider ?? chat.pick.provider;
    const { ms, known } = Limit.wait_for(end.until ?? null, n, LIMIT);
    const until = Date.now() + ms;
    const first = chat.limits?.provider !== provider;
    Chat.unpark(chat);
    const wake = new AbortController();
    chat.resume = wake;
    chat.limits = { provider, n };
    chat.main.limit = { until, known, provider, why: Limit.reason(end.why) };
    void Machine.nap(ms, wake.signal).then(() => Chat.go_on(chat, wake));
    Chat.change(chat);
    if (first) {
      Chat.ring(chat, limit_note(chat.main.limit, known ? "resumes" : "tries again"), true);
    }
  }

  export function go_on(chat: Chat, wake: AbortController): void {
    if (wake.signal.aborted || chat.closing || Chat.archived(chat)) {
      return;
    }
    Chat.unpark(chat);
    void Run.take(chat.main, { kind: "note", text: "", starter: "go-on", images: [] });
    Chat.change(chat);
  }

  export function unpark(chat: Chat): boolean {
    const parked = chat.resume;
    if (parked === null) {
      return false;
    }
    chat.resume = null;
    chat.main.limit = null;
    parked.abort();
    return true;
  }

  export function note(chat: Chat, text: string, fail = false): void {
    Chat.hold(chat, () => Chat.noted(chat, chat.main, text, fail));
  }

  // the app's notes are for the chat page only (#223)
  export function noted(chat: Chat, run: Talk, text: string, fail = false): void {
    Chat.behind(chat, run, () => Chat.aside(chat, text, "note", fail), { kind: "note", text });
  }

  export function aside(chat: Chat, text: string, kind: "note" | "mind" = "note", fail = false): void {
    const at = Memory.note(chat.mem, text, kind);
    if (kind === "note") {
      chat.noted = true;
      if (fail) {
        chat.failed_at = at;
      }
    }
    chat.socks.forEach((sock) => Chat.noted_to(chat, sock, [at]));
  }

  export function minded(chat: Chat, run: Talk, text: string): void {
    Chat.behind(chat, run, () => Chat.aside(chat, text, "mind"), { kind: "mind", text });
  }

  export function mind_keep(chat: Chat, run: Talk): void {
    const mind = Chat.mind_take(run).mind;
    if (mind !== undefined) {
      Chat.hold(chat, () => Chat.minded(chat, run, mind));
    }
  }

  // a message that comes while calls written before it have no result
  // yet waits till each is logged with its result, so a call and its result
  // take the call's place (#188); live: what the chat shows of it meanwhile
  export function behind(chat: Chat, run: Talk, step: () => void, live: Live | null = null): void {
    const before = [...run.calls].filter(([, call]) => !call.logged).map(([of]) => of);
    if (before.length === 0 && run.later.length === 0) {
      step();
      return;
    }
    run.later.push({ before, step, live, n: SEQ.n++ });
    if (live !== null) {
      Chat.live(chat, run, Chat.waiting(run));
    }
  }

  // sent: a message the run takes from its queue, shown queued till answered (Run.sent)
  // a result is logged in its call's message (#188)
  export function push(chat: Chat, run: Talk, kind: Kind, text: string, images: string[] = [], more = false, act?: string, pair: Pair & { from?: string; lead?: number; cmds?: string[]; media?: string[] } = {}, sent = false): Msg {
    const call = kind === "echo" && pair.of !== undefined ? run.calls.get(pair.of) : undefined;
    if (call !== undefined && !call.logged && !Chat.mid_message(chat)) {
      call.logged = true;
      const msg = Chat.put(chat, { kind: "tool", text: call.text + "\n" + text, of: pair.of, tool: pair.tool, result: call.text.length, line: Chat.line_of(call.text), mind: call.mind, ...(pair.media?.length ? { media: pair.media } : {}) }, sent);
      Chat.later(chat, run);
      return msg;
    }
    Chat.flush(chat, run);
    return Chat.put(chat, { kind, text, images, more, act, ...pair }, sent);
  }

  // the reasoning since the run's last reply or tool call, for the one that
  // comes now to keep (#204)
  export function mind_take(run: Talk): { mind?: string } {
    const mind = run.mind.join("\n\n");
    run.mind = [];
    return mind === "" ? {} : { mind };
  }

  // a zoom's line is the call as the chat shows it: its result is what
  // the memory holds already (#188)
  export function line_of(text: string): string | undefined {
    const call = call_parse(text);
    return call.name === "zoom" || call.name === "search_memory" ? "tool: " + call_text(call) : undefined;
  }

  // what waited (behind), in order, once the calls before it are logged
  export function later(chat: Chat, run: Talk): void {
    const ran = run.later.length;
    while (run.later.length > 0 && run.later[0].before.every((of) => run.calls.get(of)?.logged !== false)) {
      run.later.shift()?.step();
    }
    if (run.later.length !== ran) {
      Chat.live(chat, run, Chat.waiting(run));
    }
  }

  export function put(chat: Chat, msg: Log, sent = false): Msg {
    const queued = sent ? { sent } : {};
    const first = chat.mem.open === 0;
    const roots = Memory.push(chat.mem, [msg]);
    if (msg.kind === "reply" && chat.mem.origin === null && msg.imported !== true && (Team.get(chat.id)?.temp ?? 0) === 0 && !Chat.seen(chat)) {
      Team.unread(chat.id, null);
      chat.told = true;
    }
    const { i, kind, date, of, tool, from, result, mind, cmds } = roots[0];
    const pages = roots.length > 1 ? { pages: roots.length } : {};
    const media = roots.flatMap((r) => r.media ?? []);
    const said = Memory.shown_of({ text: roots.map((r) => r.text).join(""), result, lead: Memory.lead_of(roots), cmds });
    const images = roots.flatMap((r) => r.images ?? []);
    const dims = Chat.entry_dims(chat, [{ ...said, images, media }]);
    Chat.all(chat, { $: "entry", id: i, kind, ...said, date, images, ...(media.length > 0 ? { media } : {}), ...(Object.keys(dims).length > 0 ? { dims } : {}), of, tool, from, mind, ...pages, ...queued });
    for (const sock of chat.socks) {
      sock.data.seen.add("whole " + i);
      for (let k = 0; k < roots.length; k++) {
        sock.data.seen.add((i + k) + "+1");
      }
      for (const url of Object.keys(dims)) {
        sock.data.dims.add(url);
      }
    }
    if (first && Chat.real(roots[0])) {
      chat.gist = roots[0].i;
    }
    Chat.talked(chat);
    Main.team_soon();
    return { id: roots[0].i, end: chat.mem.count };
  }

  export function started_unlogged(run: Talk) {
    return [...run.calls].filter(([, call]) => !call.logged && call.started);
  }

  export function mid_message(chat: Chat): boolean {
    return chat.mem.open > 0;
  }

  // calls logged with no result: one never got it, or a message came
  // before it did
  export function flush(chat: Chat, run: Talk): void {
    const left = Chat.started_unlogged(run);
    if (left.length === 0 || Chat.mid_message(chat)) {
      return;
    }
    for (const [of, call] of left) {
      call.logged = true;
      Chat.put(chat, { kind: "tool", text: call.text, of, tool: call.tool, mind: call.mind }, false);
    }
    Chat.live(chat, run, Chat.waiting(run));
    Chat.later(chat, run);
  }

  export function talked(chat: Chat, why = TALK_FULL): void {
    const mem = chat.mem;
    if (mem.talk === null) {
      return;
    }
    const meter = Chat.meter(chat);
    if (meter === null || meter.tokens < meter.input * TALK_OFF_AT) {
      return Chat.all(chat, Chat.state(chat));
    }
    Chat.talk_off(chat, why);
  }

  export function talk_off(chat: Chat, why: string): void {
    Agy.drop(chat.id, chat.who);
    const from = chat.mem.talk;
    chat.mem.talk = null;
    chat.mem.talk_cuts = [];
    chat.mem.talk_head = null;
    chat.mem.talk_was = null;
    chat.mem.used = {};
    chat.mem.std_used = {};
    chat.talk_id = 0;
    chat.talk_was_id = 0;
    chat.mem.talked.clear();
    Memory.fit(chat.mem, true);
    Memory.save(chat.mem);
    Chat.change(chat);
    Chat.note(chat, why.replace("{id}", String(from)).replace("{model}", Chat.model_name(chat)));
  }

  export function used_key(pick: { provider: Provider; model: string }): string {
    return pick.provider + ":" + pick.model;
  }

  export function used(chat: Chat, tokens: number, session: number, by: Pick, at = chat.mem.count): void {
    if (!Number.isFinite(tokens) || tokens <= 0) {
      return;
    }
    const key = Chat.used_key(by);
    const bound = Math.min(Math.max(0, at), chat.mem.count);
    const entry = { tokens: Math.round(tokens), at: bound };
    if (chat.mem.talk !== null && chat.talk_id === session) {
      if (bound < chat.mem.talk) {
        return;
      }
      chat.mem.used[key] = entry;
      Memory.save(chat.mem);
      if (key === Chat.used_key(chat.pick)) {
        Chat.talked(chat);
      }
    } else if (chat.mem.talk_was !== null && chat.talk_was_id === session) {
      if (bound < chat.mem.talk_was.talk) {
        return;
      }
      chat.mem.talk_was.used[key] = entry;
      Memory.save(chat.mem);
    }
  }

  export function used_std(chat: Chat, tokens: number, by: Pick, at = chat.mem.count): void {
    if (!Number.isFinite(tokens) || tokens <= 0) {
      return;
    }
    const key = Chat.used_key(by);
    const bound = Math.min(Math.max(0, at), chat.mem.count);
    chat.mem.std_used[key] = { tokens: Math.round(tokens), at: bound };
    Memory.save(chat.mem);
    if (key === Chat.used_key(chat.pick)) {
      Chat.all(chat, Chat.state(chat));
    }
  }

  export function meter(chat: Chat): Meter | null {
    const mem = chat.mem;
    if (chat.pick.model === "") {
      return null;
    }
    const input = Pick.input(chat.pick, config.OFFER.catalog);
    if (mem.talk !== null) {
      const kept = mem.used[Chat.used_key(chat.pick)];
      const valid = kept !== undefined && kept.at >= mem.talk && kept.at <= mem.count ? kept : null;
      const tokens = valid === null ? Chat.guess(chat) : valid.tokens + Math.ceil(Memory.talk_size(mem, mem.count, valid.at) / TOKEN);
      return { talk: true, from: mem.talk, used: Math.min(1, tokens / input), tokens, input, model: Chat.model_name(chat), guess: valid === null };
    }
    const kept = mem.std_used[Chat.used_key(chat.pick)];
    const valid = kept !== undefined && kept.at >= 0 && kept.at <= mem.count ? kept : null;
    const tokens = valid === null ? Chat.guess(chat) : valid.tokens + Math.ceil(Memory.talk_size(mem, mem.count, valid.at) / TOKEN);
    return { talk: false, used: Math.min(1, tokens / input), tokens, input, model: Chat.model_name(chat), guess: valid === null };
  }

  export function guess(chat: Chat): number {
    const mem = chat.mem;
    const blocks = [...Memory.view(mem, mem.count, mem.view.parts, mem.talk, mem.talk_cuts, mem.talk_head), Tools.devices(chat.tools), Tools.skills(chat.tools), Tools.at_work(chat.tools, chat.who)];
    const texts = [...Object.values(Chat.system(chat)), JSON.stringify(Tools.list()), ...blocks.map((b) => b.text)];
    return Math.ceil(texts.reduce((n, text) => n + Memory.bytes(text), 0) / TOKEN);
  }

  export function room(chat: Chat): number {
    return Memory.talk_room(Pick.input(chat.pick, config.OFFER.catalog));
  }

  export function tail_room(chat: Chat): number {
    return Memory.tail_room(Pick.input(chat.pick, config.OFFER.catalog));
  }

  export async function media_save(chat: Chat, body: ReadableStream<Uint8Array>, file: string, size: number | null, display = file): Promise<string | null> {
    const room = Main.room(file, size);
    if (typeof room === "string") {
      return null;
    }
    const out = await Memory.media_add(chat.mem, body, file, room).catch(() => null);
    if (out === null || "error" in out) {
      return null;
    }
    const ext = out.name.slice(out.name.lastIndexOf(".") + 1);
    const clean = media_name(display);
    const suffix = !MEDIA.has(ext) && clean !== "" ? "?name=" + media_query_name(clean) : "";
    return "/media/" + chat.id + "/" + out.name + suffix;
  }

  export async function view_media(chat: Chat, imgs?: Img[], media?: Media[]): Promise<string[]> {
    const urls: string[] = [];
    for (const img of imgs ?? []) {
      const bytes = Buffer.from(img.data, "base64");
      const ext = img.type.split("/")[1] || "png";
      const url = await Chat.media_save(chat, new Blob([bytes]).stream(), "image." + ext, bytes.length);
      if (url !== null) {
        urls.push(url);
      }
    }
    for (const m of media ?? []) {
      const file = m.type === "audio/webm" ? "audio.weba" : m.path;
      const stat = fs.statSync(m.path, { throwIfNoEntry: false });
      if (stat === undefined) {
        continue;
      }
      const url = await Chat.media_save(chat, Bun.file(m.path).stream(), file, stat.size, m.name);
      if (url !== null) {
        urls.push(url);
      }
    }
    return urls;
  }

  export function model_name(chat: Chat): string {
    return chat.pick.profile === undefined ? chat.pick.model : Pick.profile_name(chat.pick.profile, config.OFFER);
  }

  export async function drain(run: Talk): Promise<void> {
    while (SAVING.has(run)) {
      await SAVING.get(run)?.catch(() => {});
    }
  }

  export function on(chat: Chat, run: Talk, ev: Heard, after?: () => void): void {
    const queued = SAVING.get(run);
    if (queued !== undefined) {
      const next = queued.then(async () => {
        await Chat.on_one(chat, run, ev);
        after?.();
      });
      SAVING.set(run, next);
      void next.finally(() => {
        if (SAVING.get(run) === next) {
          SAVING.delete(run);
        }
      });
      return;
    }
    const pending = Chat.on_one(chat, run, ev);
    if (pending !== undefined) {
      const next = pending.then(() => {
        after?.();
      });
      SAVING.set(run, next);
      void next.finally(() => {
        if (SAVING.get(run) === next) {
          SAVING.delete(run);
        }
      });
      return;
    }
    after?.();
  }

  export function on_one(chat: Chat, run: Talk, ev: Heard): Promise<void> | void {
    if (ev.$ === "Ended") {
      Chat.capture_partial(chat);
      run.limit = null;
      Chat.unanswered(chat, run);
      Chat.mind_keep(chat, run);
      Chat.live(chat, run, []);
      return;
    }
    if (ev.$ === "Limit") {
      return Chat.limit(chat, run, ev.limit);
    }
    if (ev.$ === "Again") {
      return;
    }
    if (ev.$ === "Run") {
      Chat.ran(chat, run, ev);
      return;
    }
    if (ev.$ === "Clear") {
      const kept = run.live.filter((l) => l.kind !== ev.kind);
      if (kept.length !== run.live.length) {
        Chat.live(chat, run, kept);
      }
      return;
    }
    const answered = ev.$ === "Entry" && ev.kind === "echo" && ev.of !== undefined ? run.calls.get(ev.of) : undefined;
    if (answered !== undefined) {
      answered.answered = true;
    }
    Chat.asks(chat, ev);
    if (ev.$ === "Delta") {
      live_push(run.live, ev.kind, ev.text, ev.fresh, ev.at);
      Chat.all(chat, { $: "delta", kind: ev.kind, text: ev.text, fresh: ev.fresh, at: ev.at });
      return;
    }
    if (ev.$ === "Start") {
      const call = run.calls.get(ev.of);
      if (call !== undefined) {
        call.started = true;
      }
      return;
    }
    if (ev.kind === "tool" && ev.of !== undefined) {
      const text = ev.text;
      run.calls.set(ev.of, { text, tool: text.split(" ", 1)[0], logged: false, started: ev.queued !== true, answered: false, n: SEQ.n++, ...Chat.mind_take(run) });
    } else if (ev.kind === "mind") {
      if (ev.text.trim() !== "") {
        run.mind.push(ev.text);
      }
      Chat.all(chat, { $: "entry", kind: ev.kind, text: ev.text });
    } else if (ev.kind !== "user") {
      const { kind, of } = ev;
      const text = ev.text;
      const mind = kind === "reply" ? Chat.mind_take(run) : {};
      const call = of === undefined ? undefined : run.calls.get(of);
      if (call !== undefined) {
        call.started = true;
      }
      const commit = (media: string[]) => {
        Chat.hold(chat, () => {
          const pair = { ...(of === undefined ? {} : { of, tool: run.calls.get(of)?.tool }), ...(media.length > 0 ? { media } : {}) };
          if (kind === "echo" && run.calls.get(of ?? "")?.logged === false) {
            Chat.push(chat, run, kind, text, [], false, undefined, pair);
          } else {
            Chat.behind(chat, run, () => Chat.put(chat, { kind, text, ...pair, ...mind }, false), { kind, text });
          }
          if (of !== undefined && run.calls.delete(of)) {
            Chat.live(chat, run, Chat.waiting(run));
            Chat.later(chat, run);
          }
        });
        Chat.live(chat, run, Chat.waiting(run));
      };
      const has_media = (ev.imgs?.length ?? 0) > 0 || (ev.media?.length ?? 0) > 0;
      if (kind === "echo" && tool_name(call?.tool ?? "") === "view_media" && !text.startsWith("error: ") && has_media) {
        return Chat.view_media(chat, ev.imgs, ev.media).catch(() => [] as string[]).then(commit);
      }
      commit([]);
      return;
    }
    Chat.live(chat, run, Chat.waiting(run));
  }

  export function limit(chat: Chat, run: Talk, limit: Parked | null): void {
    run.limit = limit;
    Chat.change(chat);
  }

  export function ran(chat: Chat, run: Talk, ev: Extract<Event, { $: "Run" }>): void {
    if (ev.from !== null) {
      Chat.unanswered(chat, run);
      Chat.mind_keep(chat, run);
    }
    chat.model = ev.run.model;
    if (ev.from === null) {
      return;
    }
    const name = ev.from.model === ev.run.model ? config.provider_name(ev.run.provider) + ":" + ev.run.model : ev.run.model;
    Chat.hold(chat, () => Chat.noted(chat, run, "Continuing with " + name + "."));
  }

  // the calls with no result yet, and what waits for them, in order
  export function waiting(run: Talk): Live[] {
    const calls = [...run.calls].filter(([, call]) => !call.logged).map(([of, call]) => ({ n: call.n, live: { kind: "tool" as const, text: call.text, of } }));
    const later = run.later.flatMap(({ n, live }) => (live === null ? [] : [{ n, live }]));
    return [...calls, ...later].sort((a, b) => a.n - b.n).map((x) => x.live);
  }

  export function unanswered(chat: Chat, run: Talk): void {
    const ids = [...run.calls.keys()];
    Chat.hold(chat, () => {
      Chat.flush(chat, run);
      ids.forEach((id) => run.calls.delete(id));
      Chat.later(chat, run);
    });
    Chat.live(chat, run, Chat.waiting(run));
  }

  // the model is asked again once each call of its answer has its result
  // (#193)
  export function asks(chat: Chat, ev: Event): void {
    const asked = ev.$ === "Entry" && ev.kind === "echo" && ev.of !== undefined && [...chat.main.calls.values()].every((call) => call.answered);
    if (asked !== chat.asked) {
      chat.asked = asked;
      Chat.change(chat);
    }
  }

  export function live(chat: Chat, run: Talk, live: Live[]): void {
    run.live = live;
    for (const sock of chat.socks) {
      const dims = Chat.entry_dims(chat, live, sock.data.dims);
      Chat.send(sock, { $: "live", live, ...(Object.keys(dims).length > 0 ? { dims } : {}) });
    }
  }

  export function live_status(chat: Chat): string {
    const bg = Tools.bg(chat.tools, (a) => a === chat.id);
    const parked = chat.main.limit;
    if (parked !== null) {
      return limit_note({ ...parked, until: parked.known ? parked.until : null }, "resets");
    }
    if (chat.main.busy) {
      return "working";
    }
    if (bg.length > 0) {
      return "waiting on " + bg.map((j) => j.id).join(", ");
    }
    if (Chat.has_deferred_turn(chat)) {
      return "starting";
    }
    return "idle";
  }

  export function working_reports(chat: Chat): string[] {
    const out: string[] = [];
    for (const child of Team.children(chat.id)) {
      const c = Main.chats.get(child.id);
      if (c === undefined) {
        continue;
      }
      const status = Chat.live_status(c);
      if (status === "idle" && child.temp === 0) {
        continue;
      }
      out.push(child.name + " (" + child.id + ": " + status + ")");
    }
    return out;
  }

  export async function halt_jobs(chat: Chat): Promise<string[]> {
    const opened = Tools.opened(chat.tools);
    const opened_names = new Set(opened.map(([device]) => device));
    const offline = new Map<string, string[]>();
    for (const j of Tools.bg(chat.tools, (a) => a === chat.who)) {
      if (!opened_names.has(j.device)) {
        const ids = offline.get(j.device) ?? [];
        ids.push(j.id);
        offline.set(j.device, ids);
      }
    }
    const outs = await Promise.all(opened.map(async ([device]) => {
      const job = Tools.start_job(chat.tools, device, { name: "halt", input: { agent: chat.who }, cwd: "main" }, crypto.randomUUID());
      if (typeof job === "string") {
        const ids = Tools.bg(chat.tools, (a) => a === chat.who).filter((j) => j.device === device).map((j) => j.id);
        return ids.length > 0 ? device + ": offline (" + ids.join(", ") + ")" : null;
      }
      const timer = setTimeout(() => job.end({ text: "no answer", fail: true }), HALT);
      const out = await job.out;
      clearTimeout(timer);
      return out.fail ? device + ": " + out.text : null;
    }));
    const left = outs.filter((o) => o !== null);
    for (const [device, ids] of [...offline].sort(([a], [b]) => a.localeCompare(b))) {
      left.push(device + ": offline (" + ids.join(", ") + ")");
    }
    return left;
  }

  export async function agent_act(chat: Chat, args: Record<string, unknown>): Promise<Done> {
    const action = typeof args.action === "string" ? args.action.trim() : "";
    const opt_str = (k: string): string | null => {
      const v = args[k];
      return v === undefined || v === null ? null : typeof v === "string" ? v.trim() : text_of(v).trim();
    };
    const opt_model_field = (k: string): string | null => {
      const s = opt_str(k);
      return s === null || s === "" ? null : s;
    };
    const resolve_parent = (raw: string | null): Agent | string => {
      if (raw === null || raw === "") {
        const self = Team.get(chat.id);
        return self ?? "Caller agent not found.";
      }
      const hit = Team.resolve(raw, false);
      if (hit === null) {
        return "No active agent " + raw + ".";
      }
      if (hit.id !== chat.id && !Team.is_descendant(hit.id, chat.id)) {
        return "You can only assign a manager within your own subtree (yourself or a descendant).";
      }
      return hit;
    };
    const resolve_descendant = (raw: string | null): { agent: Agent; chat: Chat } | string => {
      if (raw === null || raw === "") {
        return "Specify target `agent` (name or ID).";
      }
      const hit = Team.resolve(raw, true) ?? Team.by_name(raw);
      if (hit === null) {
        return "No agent " + raw + ".";
      }
      if (hit.archived !== 0) {
        return hit.name + " is archived.";
      }
      if (!Team.is_descendant(hit.id, chat.id)) {
        return "You can only manage strict descendants of yourself (not " + hit.name + ").";
      }
      const target = Main.chats.get(hit.id);
      if (target === undefined) {
        return "No chat for " + hit.name + ".";
      }
      return { agent: hit, chat: target };
    };

    switch (action) {
      case "create": {
        const parent = resolve_parent(opt_str("parent"));
        if (typeof parent === "string") {
          return { text: parent, fail: true };
        }
        const temp = args.temp === true;
        const clone_memory = args.clone_memory === true;
        const mcp = typeof args.mcp === "boolean" ? args.mcp : !temp;
        const task = typeof args.task === "string" ? args.task.trim() : "";
        if (task !== "" && chat.mem.hop + 1 > config.HOPS) {
          return { text: "hop limit reached, wait for the user", fail: true };
        }
        const fields = Team.fields(
          {
            name         : args.name,
            about        : args.about,
            instructions : args.instructions ?? "",
            picture      : Team.head_random(),
          },
          null,
        );
        if (typeof fields === "string") {
          return { text: fields, fail: true };
        }
        const resolved = Pick.resolve(
          chat.pick,
          { provider: opt_model_field("provider") ?? opt_model_field("vendor"), model: opt_model_field("model"), effort: opt_model_field("effort") },
          config.OFFER,
        );
        if (typeof resolved === "string") {
          return { text: resolved, fail: true };
        }
        let stage: string | null = null;
        if (clone_memory) {
          stage = AGENTS + "/.clone-" + crypto.randomUUID();
          try {
            await Chat.writing(chat, () => Promise.try(() => {
              Memory.clone(chat.mem, stage as string);
            }));
          } catch (err) {
            fs.rmSync(stage, { recursive: true, force: true });
            return { text: "Couldn't clone memory: " + err_why(err), fail: true };
          }
          const parent_again = resolve_parent(opt_str("parent"));
          const fields_again = Team.fields(
            { name: args.name, about: args.about, instructions: args.instructions ?? "", picture: fields.picture },
            null,
          );
          if (typeof parent_again === "string" || typeof fields_again === "string") {
            fs.rmSync(stage, { recursive: true, force: true });
            return { text: typeof parent_again === "string" ? parent_again : fields_again as string, fail: true };
          }
        }
        if (Main.chats.get(parent.id)?.closing === true) {
          if (stage !== null) {
            fs.rmSync(stage, { recursive: true, force: true });
          }
          return { text: parent.name + " is being archived.", fail: true };
        }
        const created = Team.add(fields, { parent: parent.id, temp, mcp, prepend: false });
        let child: Chat | null = null;
        try {
          if (stage !== null) {
            fs.renameSync(stage, AGENTS + "/" + created.id);
            stage = null;
          }
          child = Chat.open(created.id, Main.tools, false, false);
          if (clone_memory) {
            Memory.close(child.mem);
          }
          child.pick = child.mem.pick = resolved;
          child.mem.report_from = child.mem.count;
          const will_report = task !== "" && temp;
          if (will_report) {
            child.mem.report_to = parent.id;
            child.mem.report_hop = chat.mem.hop;
            child.mem.report_origin = chat.mem.origin ?? chat.id;
            child.mem.report_id = "report " + child.id + " " + crypto.randomUUID();
          }
          Memory.save(child.mem);
          Main.keep_picks();
          if (task !== "") {
            const caller_name = Chat.name(chat);
            const why = await Run.take(child.main, {
              kind   : "work",
              text   : "[" + caller_name + "] " + task,
              images : [],
              hop    : chat.mem.hop + 1,
              from   : chat.id,
              origin : chat.mem.origin ?? chat.id,
            });
            if (why !== null) {
              if (will_report) {
                child.mem.report_to = null;
                child.mem.report_hop = 0;
                child.mem.report_origin = null;
                child.mem.report_id = null;
                Memory.save(child.mem);
              }
              Main.chats.forEach((c) => Chat.change(c));
              Main.team_soon();
              return { text: "Created " + created.name + " (" + created.id + "), but couldn't start its task: " + why, fail: true };
            }
          }
        } catch (err) {
          if (stage !== null) {
            fs.rmSync(stage, { recursive: true, force: true });
          }
          if (child !== null) {
            Main.chats.delete(created.id);
            Tools.unseat(Main.tools, created.id);
            Memory.stop(child.mem);
          }
          Team.drop(created.id);
          fs.rmSync(AGENTS + "/" + created.id, { recursive: true, force: true });
          return { text: "Couldn't create agent: " + err_why(err), fail: true };
        }
        Main.chats.forEach((c) => Chat.change(c));
        Main.team_soon();
        return { text: "Created " + created.name + " (" + created.id + ")" + (task !== "" ? " and started its task." : "."), fail: false };
      }

      case "read": {
        const raw = opt_str("agent");
        if (raw === null || raw === "") {
          return { text: "Specify target `agent` (name or ID).", fail: true };
        }
        const hit = Team.resolve(raw, true);
        if (hit === null) {
          return { text: "No agent " + raw + ".", fail: true };
        }
        const parent = hit.parent === null ? null : Team.get(hit.parent);
        const parent_line = hit.parent === null ? "none" : parent !== null ? parent.name + " (" + parent.id + ")" : hit.parent;
        const target_chat = Main.chats.get(hit.id);
        let model_line = "unavailable";
        if (hit.archived === 0 && target_chat !== undefined && target_chat.pick.model !== "") {
          const p = target_chat.pick;
          const base = [p.provider, p.model, p.effort].filter((x) => x !== "").join(" / ");
          const prof = p.profile === undefined ? undefined : (Pick.profile_of(p.profile, config.OFFER)?.name ?? config.PROFILE_NAMES.get(p.profile) ?? p.profile);
          model_line = prof !== undefined ? base + " (profile: " + prof + ")" : base;
        }
        const status = hit.archived !== 0 ? "archived" : target_chat === undefined ? "idle" : Chat.live_status(target_chat);
        const lines = [
          "Name: " + hit.name,
          "ID: " + hit.id,
          "About: " + hit.about,
          "Parent: " + parent_line,
          "Temp: " + (hit.temp !== 0 ? "true" : "false"),
          "Archived: " + (hit.archived !== 0 ? "true" : "false"),
          "MCP: " + (hit.mcp !== 0 ? "true" : "false"),
          "Model: " + model_line,
          "Status: " + status,
          hit.prompt === "" ? "Instructions: (empty)" : "Instructions:\n" + hit.prompt,
        ];
        return { text: lines.join("\n"), fail: false };
      }

      case "update": {
        const target = resolve_descendant(opt_str("agent"));
        if (typeof target === "string") {
          return { text: target, fail: true };
        }
        const { agent: was, chat: there } = target;
        const fields_in: Record<string, unknown> = {};
        if (args.name !== undefined) {
          fields_in.name = args.name;
        }
        if (args.about !== undefined) {
          fields_in.about = args.about;
        }
        if (args.instructions !== undefined) {
          fields_in.instructions = args.instructions;
        }
        const fields = Team.fields(fields_in, was.id);
        if (typeof fields === "string") {
          return { text: fields, fail: true };
        }
        let next_parent: string | undefined;
        if (args.parent !== undefined && args.parent !== null) {
          const p = resolve_parent(opt_str("parent"));
          if (typeof p === "string") {
            return { text: p, fail: true };
          }
          if (p.id === was.id || Team.is_descendant(p.id, was.id)) {
            return { text: "Cannot reparent " + was.name + " under itself or its descendant.", fail: true };
          }
          next_parent = p.id;
        }
        const p_in = opt_model_field("provider") ?? opt_model_field("vendor");
        const m_in = opt_model_field("model");
        const e_in = opt_model_field("effort");
        let next_pick: Pick | null = null;
        if (p_in !== null || m_in !== null || e_in !== null) {
          const resolved = Pick.resolve(there.pick, { provider: p_in, model: m_in, effort: e_in }, config.OFFER);
          if (typeof resolved === "string") {
            return { text: resolved, fail: true };
          }
          next_pick = resolved;
        }
        if (next_parent !== undefined && next_parent !== was.parent) {
          if (there.closing || Main.chats.get(next_parent)?.closing === true) {
            return { text: "Cannot reparent an agent while it or its target manager is being archived.", fail: true };
          }
          const err = Team.move(was.id, next_parent);
          if (err !== null) {
            return { text: err, fail: true };
          }
        }
        const updated = Team.set(was.id, fields) ?? was;
        if (typeof args.mcp === "boolean") {
          Team.set_mcp(was.id, args.mcp);
          const seat = Main.tools.seats.get(was.id);
          if (seat !== undefined) {
            seat.mcp = args.mcp;
          }
          Agy.drop_chat(was.id);
        }
        if (next_pick !== null) {
          there.pick = there.mem.pick = next_pick;
          Memory.save(there.mem);
          Main.keep_picks();
          Agy.drop_chat(was.id);
          Chat.talked(there, TALK_SMALL);
        }
        Main.chats.forEach((c) => Chat.change(c));
        Main.team_soon();
        return { text: "Updated " + updated.name + " (" + updated.id + ").", fail: false };
      }

      case "stop": {
        const target = resolve_descendant(opt_str("agent"));
        if (typeof target === "string") {
          return { text: target, fail: true };
        }
        const { agent: target_agent, chat: there } = target;
        const why_in = opt_str("why") ?? "";
        const by = Chat.name(chat) || "Ki";
        const reason = "Stopped by " + by + (why_in === "" ? "." : ": " + why_in.replace(/\.?$/, "."));
        if (target_agent.temp === 0) {
          return await Chat.stop_descendant(there, target_agent, reason);
        }
        return await Chat.archive_descendant(chat, there, target_agent, reason, "Stopped and archived ");
      }

      case "archive": {
        const target = resolve_descendant(opt_str("agent"));
        if (typeof target === "string") {
          return { text: target, fail: true };
        }
        const { agent: target_agent, chat: there } = target;
        const by = Chat.name(chat) || "Ki";
        return await Chat.archive_descendant(chat, there, target_agent, "Archived by " + by + ".", "Archived ");
      }

      default: {
        return { text: 'agent action must be "create", "read", "update", "stop", or "archive".', fail: true };
      }
    }
  }

  export async function archive_descendant(caller: Chat, there: Chat, target_agent: Agent, reason: string, verb: string): Promise<Done> {
    if (there.closing) {
      return { text: target_agent.name + " is already being archived.", fail: true };
    }
    if (target_agent.temp === 0 && Team.active().filter((a) => a.temp === 0).length <= 1) {
      return { text: target_agent.name + " is the last active agent, so it can't be archived.", fail: true };
    }
    there.closing = true;
    try {
      Chat.timers_abort(there);
      if (target_agent.temp !== 0) {
        const suppress = Chat.report_target(there, target_agent) === caller.id;
        const { ended, report_failed } = await Chat.stop_turn(there, target_agent, reason, suppress);
        if (report_failed) {
          return { text: "Could not deliver report for " + target_agent.name + " (" + target_agent.id + ").", fail: true };
        }
        const latest = Team.get(target_agent.id);
        if (latest === null) {
          return { text: "No agent " + target_agent.id + ".", fail: true };
        }
        if (latest.archived === 0) {
          if (!Team.is_descendant(latest.id, caller.id)) {
            return { text: "You can only manage strict descendants of yourself (not " + latest.name + ").", fail: true };
          }
          const ans = Main.shelve(there, true);
          if (ans.error !== undefined) {
            return { text: ans.error, fail: true };
          }
        }
        const left = await Chat.halt_jobs(there);
        const runs = left.length === 0 ? "" : " Still running: " + left.join("; ") + ".";
        return {
          text: (ended ? verb + latest.name + " (" + latest.id + ")." : verb + latest.name + " (" + latest.id + "); its turn hasn't ended yet.") + runs,
          fail: !ended || left.length > 0,
        };
      }
      if (there.main.busy || there.resume !== null || Chat.has_deferred_turn(there) || Tools.bg(there.tools, (a) => a === there.who).length > 0) {
        const stopped = await Chat.stop_descendant(there, target_agent, reason);
        if (stopped.fail) {
          return stopped;
        }
      }
      const latest = Team.get(target_agent.id);
      if (latest === null) {
        return { text: "No agent " + target_agent.id + ".", fail: true };
      }
      if (latest.archived !== 0) {
        return { text: verb + latest.name + " (" + latest.id + ").", fail: false };
      }
      if (!Team.is_descendant(latest.id, caller.id)) {
        return { text: "You can only manage strict descendants of yourself (not " + latest.name + ").", fail: true };
      }
      const ans = Main.shelve(there, true);
      if (ans.error !== undefined) {
        return { text: ans.error, fail: true };
      }
      return { text: verb + latest.name + " (" + latest.id + ").", fail: false };
    } finally {
      there.closing = false;
      if (!Chat.archived(there)) {
        if (there.report_suppressed) {
          if (!there.main.busy) {
            there.report_suppressed = false;
          } else {
            void there.main.going.finally(() => {
              if (!there.closing && !Chat.archived(there)) {
                there.report_suppressed = false;
              }
            });
          }
        }
        Chat.timed(there);
      }
    }
  }

  export async function stop_turn(there: Chat, agent: Agent, reason: string, suppress_report = false): Promise<{ ended: boolean; report_failed: boolean }> {
    const was_busy = there.main.busy;
    const was_parked = there.resume !== null;
    const was_deferred = Chat.has_deferred_turn(there);
    if (suppress_report) {
      there.report_suppressed = true;
      Chat.clear_report(there);
    } else {
      Chat.capture_partial(there);
      there.report_why = reason;
    }
    there.main.queue.splice(0).forEach((x) => x.done(null));
    Chat.queued(there, there.main);
    if (there.closing) {
      Run.drop(there.main);
    }
    const stop_why = suppress_report ? null : reason;
    if (was_deferred) {
      Chat.cancel_deferred(there, stop_why);
    } else if (was_busy || was_parked) {
      Chat.interrupt(there, stop_why);
    }
    let ended = true;
    if (was_busy) {
      ended = await Promise.race([there.main.going.then(() => true, () => true), Bun.sleep(HALT).then(() => false)]);
    }
    if (there.report_task !== null) {
      await there.report_task;
    }
    let report_failed = false;
    if (suppress_report) {
      Chat.clear_report(there);
    } else {
      const latest = Team.get(agent.id);
      if (latest !== null && latest.temp === 0 && (there.mem.report_to !== null || there.mem.report_pending !== null)) {
        Chat.clear_report(there);
      } else if (latest !== null && latest.archived === 0 && latest.temp !== 0) {
        await Chat.deliver_report(there, reason);
        report_failed = there.mem.report_pending !== null;
      }
    }
    return { ended, report_failed };
  }

  export async function stop_descendant(there: Chat, agent: Agent, reason: string): Promise<Done> {
    const { ended } = await Chat.stop_turn(there, agent, reason, false);
    const left = await Chat.halt_jobs(there);
    const runs = left.length === 0 ? "" : " Still running: " + left.join("; ") + ".";
    return {
      text: (ended ? "Stopped " + agent.name + " (" + agent.id + ")." : "Stopping " + agent.name + " (" + agent.id + "): it hasn't ended yet.") + runs,
      fail: !ended || left.length > 0,
    };
  }

  export function archived(chat: Chat): boolean {
    return (Team.get(chat.id)?.archived ?? 0) !== 0;
  }

  // what comes for an archived agent waits for its restore
  export function held(chat: Chat, post: Pending): void {
    chat.mem.held.push(post);
    Memory.save_queue(chat.mem);
  }

  export function report(chat: Chat, text: string): void {
    const post: Pending = { kind: "work", text, images: [], ...Chat.run_context(chat) };
    if (Chat.archived(chat)) {
      return Chat.held(chat, post);
    }
    if (chat.closing) {
      if ((Team.get(chat.id)?.temp ?? 0) === 0) {
        Chat.held(chat, post);
      }
      return;
    }
    void Run.take(chat.main, post);
    Chat.change(chat);
  }

  // a device's job report, acked once it's queued, and taken once: a device
  // sends it again until acked
  export async function job_done(chat: Chat, id: string, agent: string, text: string): Promise<Answer> {
    if (Main.resuming !== null) {
      await Main.resuming;
      if (Main.chats.get(chat.id) !== chat) {
        return {};
      }
    }
    const row = Team.get(agent);
    if (row !== null && row.temp !== 0 && row.archived !== 0) {
      const parent = row.parent === null ? undefined : Main.chats.get(row.parent);
      const dest = parent ?? Main.first();
      if (Chat.has_act(dest, id)) {
        return {};
      }
      const note = text.replace("] ", "] " + row.name + " (" + row.id + ")'s job, ");
      const post: Pending = { kind: "work", text: note, images: [], act: id, ...Chat.run_context(dest) };
      if (dest.closing) {
        return { error: Chat.name(dest) + " is being archived." };
      }
      if (Chat.archived(dest)) {
        Chat.held(dest, post);
        return {};
      }
      const why = await Run.take(dest.main, post);
      Chat.change(dest);
      return why === null ? {} : { error: why };
    }
    if (Chat.has_act(chat, id)) {
      return {};
    }
    if (chat.closing) {
      return { error: Chat.name(chat) + " is being archived." };
    }
    text = agent === chat.who ? text : text.replace("] ", "] " + agent + "'s job, ");
    const post: Pending = { kind: "work", text, images: [], act: id, ...Chat.run_context(chat) };
    if (Chat.archived(chat)) {
      Chat.held(chat, post);
      return {};
    }
    const why = await Run.take(chat.main, post);
    Chat.change(chat);
    return why === null ? {} : { error: why };
  }

  // whether someone has this chat in front of them now
  export function seen(chat: Chat): boolean {
    return [...chat.socks].some((sock) => sock.data.host === null && Date.now() - sock.data.active < ACTIVE_MS);
  }

  export function opened(chat: Chat): void {
    if ((Team.get(chat.id)?.unread ?? 0) > 0) {
      Team.unread(chat.id, 0);
      Main.team_soon();
    }
  }

  // a push for a reply that counts as unread, in a turn the user, a timer
  // or a job started here, or that came back here from other agents: as
  // the call that wrote it ends (#152); at the turn's end, a note it ended
  // in (no reply); a usage limit as the chat parks on it (Chat.park)
  export function phone(chat: Chat, done: boolean): void {
    const told = chat.told;
    chat.told = false;
    const k = chat.mem.count - 1;
    const last = Memory.message(chat.mem, k);
    const note = chat.noted ? chat.mem.notes.get(chat.mem.count)?.findLast((a) => a.kind === "note")?.text : undefined;
    if (done && note !== undefined) {
      return Chat.ring(chat, note, true);
    }
    if (done || last?.kind !== "reply") {
      if (done && last?.kind !== "reply") {
        console.log("push " + (Team.get(chat.id)?.name ?? chat.id) + ": skipped (last is " + (last?.kind ?? "nothing") + ")");
      }
      return;
    }
    const [a, b] = Memory.pages_of(chat.mem, k);
    const text = Array.from({ length: b - a }, (_, n) => Memory.at(chat.mem, a + n).text).join("");
    Chat.ring(chat, text, told);
  }

  export function ring(chat: Chat, text: string, unread: boolean): void {
    const agent = Team.get(chat.id);
    const not = agent === null ? "not a team agent" : agent.temp !== 0 ? "temporary agent" : chat.mem.origin !== null ? "a turn from " + (Team.get(chat.mem.origin)?.name ?? "another agent") : Chat.seen(chat) ? "seen" : Main.focused() ? "focused" : !unread ? "not unread" : null;
    if (agent === null || not !== null) {
      console.log("push " + (agent?.name ?? chat.id) + ": skipped (" + not + ")");
      return;
    }
    const icon = agent.picture === "logo"
      ? "/icon-maskable-192.png"
      : /^head-\d\d$/.test(agent.picture)
        ? "/heads/" + agent.picture + ".svg"
        : /^\/media\/(?:[a-z0-9]{1,16}\/)?[0-9a-f]{16}\.(png|jpeg|webp)$/.test(agent.picture)
          ? agent.picture
          : "/icon-maskable-192.png";
    Push.notify(Owner.open(), text, { title: agent.name, url: "/a/" + agent.id, tag: "ki-" + agent.id, icon });
  }

  export function after(chat: Chat): void {
    if (!config.AFTER) {
      return;
    }
    chat.after = chat.after.then(async () => {
      const shell = WIN ? [Bun.which("pwsh") ?? "powershell.exe", "-NoProfile", "-NonInteractive", "-Command"] : ["/bin/sh", "-c"];
      const proc = Bun.spawn([...shell, config.AFTER], { stdout: "ignore", stderr: "pipe", windowsHide: true });
      const err = await new Response(proc.stderr).text();
      if ((await proc.exited) !== 0) {
        Chat.all(chat, { $: "note", text: "after: " + err.trim() });
      }
    }).catch((err: unknown) => console.error("after: " + err_why(err)));
  }

  export async function ingest(chat: Chat, id: string, body: Body): Promise<Answer> {
    if (chat.main.busy || chat.batch !== null) {
      return { error: (chat.main.busy ? "The agent is answering" : "An import is under way") + ": import again once it ends." };
    }
    const done = Chat.done(chat);
    let said = 0;
    let found = 0;
    for await (const msgs of Chat.fresh(body, done)) {
      found += msgs.length;
      said += msgs.filter((m) => m.kind !== "note").length;
    }
    const a = chat.mem.count;
    if (found === 0) {
      return { error: "Nothing to import: no new messages found." };
    }
    chat.mem.hold[1] = null;
    const tag = (m: Log, of: boolean): Log => ({ ...m, imported: true, ...(of ? { more: true } : { more: false, act: id }) });
    let held: Log[] = [];
    for await (const msgs of Chat.fresh(body, done)) {
      const all = [...held, ...msgs];
      held = all.splice(-1);
      Memory.push(chat.mem, all.map((m) => tag(m, true)));
    }
    Memory.push(chat.mem, held.map((m) => tag(m, false)));
    chat.batch = Chat.batch(chat, { a, b: chat.mem.count, said, spent: 0 });
    Chat.talked(chat, TALK_IMP);
    chat.socks.forEach((sock) => Chat.show(chat, sock));
    Chat.progress(chat);
    return { going: chat.batch !== null };
  }

  export function batch(chat: Chat, { a, b, said, spent }: Kept): Batch {
    const from = Memory.leaf_at(chat.mem, a);
    const to = Memory.leaf_at(chat.mem, b);
    const sizes = Memory.leaf_sizes(chat.mem, from, to);
    const micros = Import.import_guess(from, sizes, config.SUMMARY_BYTES);
    const batch = { a, b, said, spent, from, micros, open: micros.map((level) => level.length), left: micros.flat().reduce((x, y) => x + y, 0), all: 0 };
    batch.all = Chat.time(batch);
    micros.forEach((level, l) => level.forEach((_, j) => Memory.node(chat.mem, { l, i: Math.floor(from / 2 ** l) + j }) !== null && Chat.built(batch, l, j)));
    return batch;
  }

  export function built(batch: Batch, l: number, j: number): void {
    const cost = batch.micros[l]?.[j];
    if (cost !== undefined) {
      batch.left -= cost;
      batch.open[l] -= 1;
    }
  }

  export function time(batch: Batch): number {
    return batch.left;
  }

  export function keep(batch: Batch, chat: Chat): void {
    const file = chat.mem.dir + BATCH;
    const { a, b, said, spent } = batch;
    fs.writeFileSync(file + ".new", JSON.stringify({ a, b, said, spent, why: chat.mem.hold[1] }));
    move_over(file + ".new", file);
    void Disk.wrote(file);
  }

  export function resumed(chat: Chat): Batch | null {
    const file = chat.mem.dir + BATCH;
    if (!fs.existsSync(file)) {
      return null;
    }
    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as Kept & { why?: string };
    chat.mem.hold[1] = saved.why === "paused" ? "paused" : null;
    return Chat.batch(chat, saved);
  }

  // an import's messages, each joined again from its pages, a line each:
  // memory pages it as a chat's (Memory.pages)
  export async function* reads(body: Body): AsyncGenerator<Log[]> {
    let open: Log | null = null;
    for await (const [lines] of Chat.pieces(body, 0, (text) => text.split("\n"))) {
      const out: Log[] = [];
      for (const m of lines.filter((line) => line !== "").map((line) => Chat.imported(JSON.parse(line)))) {
        if (open !== null && m.page === true && m.kind === open.kind) {
          open.text += m.text;
          continue;
        }
        out.push(...(open === null ? [] : [open]));
        open = { ...m, page: undefined };
      }
      yield out;
    }
    yield open === null ? [] : [open];
  }

  export async function* fresh(body: Body, done: Import.Done): AsyncGenerator<Log[]> {
    let note: Log | null = null;
    let last: string | undefined;
    for await (const msgs of Chat.reads(body)) {
      const out: Log[] = [];
      for (const m of msgs) {
        if (m.kind === "note") {
          [note, last] = [m, done[Import.import_key(m)]];
        } else if (Import.import_new(m, last)) {
          out.push(...(note === null ? [] : [note]), m);
          note = null;
        }
      }
      yield out;
    }
  }

  export function done(chat: Chat): Import.Done {
    const done: Import.Done = {};
    let key = "";
    for (let i = 0; i < chat.mem.count; i++) {
      const m = Memory.at(chat.mem, i);
      if (m.imported && m.kind === "note") {
        key = Import.import_key(m);
      } else if (m.imported && m.date > (done[key] ?? "")) {
        done[key] = m.date;
      }
    }
    return done;
  }

  export function imported(x: unknown): Log {
    const kinds: Kind[] = ["user", "reply", "tool", "echo", "note"];
    const kind = kinds.find((k) => k === get(x, "kind"));
    if (kind === undefined) {
      throw new Error("An import has no kind " + String(get(x, "kind")) + ".");
    }
    const [text, when, of, tool] = [get(x, "text"), String(get(x, "date")), get(x, "of"), get(x, "tool")];
    if (typeof text !== "string") {
      throw new Error("An import has a " + kind + " message with no text.");
    }
    const date = Number.isNaN(Date.parse(when)) ? undefined : new Date(when).toISOString();
    const pair = (y: unknown) => (typeof y === "string" && y.length <= PAIR ? y : undefined);
    const result = get(x, "result");
    const call = kind === "tool" && typeof result === "number" && Number.isInteger(result) && result >= 0 ? { result } : {};
    return { kind, text, date, more: get(x, "more") === true, ...(get(x, "page") === true ? { page: true } : {}), of: pair(of), tool: pair(tool), ...call };
  }

  export function made(chat: Chat, l: number, i: number): void {
    if (chat.batch !== null) {
      Chat.built(chat.batch, l, i - Math.floor(chat.batch.from / 2 ** l));
    }
    // a team copy's line goes under its page (teach)
    const page = l === 0 && i < chat.mem.leaves.length && !chat.mem.leaves[i].work ? chat.mem.leaves[i].a + "+1" : null;
    for (const sock of chat.socks) {
      if (sock.data.seen.has("leaves " + Memory.ref({ l, i }))) {
        Chat.know(chat, sock, { l, i });
      } else if (page !== null && sock.data.seen.has(page) && Memory.message(chat.mem, chat.mem.leaves[i].a)?.kind === "team") {
        Chat.know(chat, sock, { l, i }, page);
      }
    }
  }

  // a team line from before 41 (#168) still waiting for its line at a
  // restart: that message's line, or its start
  export function copies(): void {
    for (const chat of Main.chats.values()) {
      for (const at of chat.mem.ready.flatMap((side) => side[0] ?? [])) {
        const m = Memory.leaf_root(chat.mem, at);
        if (m?.kind !== "team") {
          continue;
        }
        const from = m.from === undefined ? undefined : Main.chats.get(m.from);
        const root = from === undefined || m.copy === undefined ? null : Memory.message(from.mem, m.copy);
        const line = from === undefined || root === null ? null : Memory.node(from.mem, { l: 0, i: Memory.leaf_of(from.mem, root.i) }) ?? Memory.cut(Memory.show(root));
        Memory.fill(chat.mem, at, Memory.flat(line === null ? m.text : m.text + " " + line));
      }
    }
  }

  export function progress(chat: Chat): void {
    const batch = chat.batch;
    if (batch === null || chat.mem.done) {
      if (!chat.mem.done && Chat.waits(chat) === SUMMARIES) {
        Chat.all(chat, Chat.state(chat));
      }
      return;
    }
    if (batch.open.every((n) => n === 0)) {
      return Chat.digest(chat, batch);
    }
    Chat.keep(batch, chat);
    Chat.all(chat, Chat.state(chat));
  }

  export function digest(chat: Chat, batch: Batch): void {
    chat.batch = null;
    fs.rmSync(chat.mem.dir + BATCH, { force: true });
    chat.eye = Chat.eye(chat.mem, Math.max(chat.eye.from, batch.b));
    chat.socks.forEach((sock) => Chat.show(chat, sock));
    const said = "Imported " + Import.import_count(batch.said, "") + ".";
    Chat.all(chat, { $: "note", text: said });
    Chat.change(chat);
  }

  export function go(chat: Chat, on: boolean): Answer {
    if (chat.batch === null) {
      return { error: "No import is running." };
    }
    if (on) {
      chat.mem.hold[1] = null;
    } else {
      Memory.pause(chat.mem);
    }
    Chat.keep(chat.batch, chat);
    Chat.all(chat, Chat.state(chat));
    Memory.pump(chat.mem);
    Chat.change(chat);
    return {};
  }

  export function pending_resume(chat: Chat, work: string[]): { turn: boolean; queued: Pending[] } {
    return {
      turn   : chat.mem.interrupted || work.includes(TURN),
      queued : chat.mem.queue.filter((post) => post.act === undefined || Owner.act_get(post.act) === null),
    };
  }

  export function has_resume(chat: Chat, work: string[]): boolean {
    const p = Chat.pending_resume(chat, work);
    const temp = (Team.get(chat.id)?.temp ?? 0) !== 0;
    return !Chat.archived(chat) && (p.turn || p.queued.length > 0 || chat.mem.held.length > 0 || (temp && (chat.mem.report_to !== null || chat.mem.report_pending !== null)));
  }

  export function has_deferred_turn(chat: Chat): boolean {
    if (chat.cut === null || Chat.archived(chat)) {
      return false;
    }
    const p = Chat.pending_resume(chat, chat.cut);
    const temp = (Team.get(chat.id)?.temp ?? 0) !== 0;
    return p.turn || p.queued.length > 0 || chat.mem.held.length > 0 || (temp && chat.mem.report_pending !== null);
  }

  export function cancel_deferred(chat: Chat, why: string | null): void {
    if (chat.cut === null) {
      return;
    }
    chat.cut = chat.cut.filter((w) => w !== TURN);
    chat.mem.work = [...chat.cut];
    chat.mem.interrupted = false;
    chat.mem.queue = [];
    chat.mem.held = [];
    Memory.save_queue(chat.mem);
    Memory.save(chat.mem);
    Chat.halted(chat, why);
    const agent = Team.get(chat.id);
    if (agent !== null && agent.temp !== 0 && agent.archived === 0 && !chat.report_suppressed) {
      void Chat.deliver_report(chat, why ?? "Stopped.");
    } else if (chat.mem.report_pending !== null || chat.mem.report_to !== null || chat.report_why !== null) {
      Chat.clear_report(chat);
    }
    Chat.change(chat);
  }

  // an archived agent's cut turn and inbox wait with what it holds, for
  // its restore
  export function resume(chat: Chat, work: string[]): void {
    const p = Chat.pending_resume(chat, work);
    chat.mem.interrupted = p.turn;
    if (Chat.archived(chat)) {
      chat.mem.held = [...p.queued, ...chat.mem.held];
      chat.mem.queue = [];
      Memory.save_queue(chat.mem);
      return;
    }
    const posts = [...p.queued, ...chat.mem.held.splice(0)];
    if (chat.mem.interrupted || posts.length > 0) {
      chat.resumed_turn = true;
    }
    Chat.resume_main(chat, posts);
  }

  export function resume_main(chat: Chat, posts: Pending[]): void {
    const start = chat.mem.interrupted;
    chat.mem.interrupted = false;
    chat.mem.queue = [...chat.main.queue.map((x) => x.q), ...posts];
    if (start || posts.length > 0) {
      void Run.takes(chat.main, [...(start ? [{ kind: "note" as const, text: "", starter: "restarted" as const, images: [] }] : []), ...posts]);
    } else if (chat.mem.report_pending !== null) {
      if ((Team.get(chat.id)?.temp ?? 0) !== 0) {
        void Chat.flush_report(chat);
      } else {
        Chat.clear_report(chat);
      }
    }
    Memory.save_queue(chat.mem);
  }

  export function timer_abort(chat: Chat, id: string): void {
    const abort = chat.timer_aborts.get(id);
    if (abort !== undefined) {
      chat.timer_aborts.delete(id);
      abort.abort();
    }
  }

  export function timers_abort(chat: Chat): void {
    clearTimeout(chat.bell);
    chat.bell = undefined;
    for (const abort of chat.timer_aborts.values()) {
      abort.abort();
    }
    chat.timer_aborts.clear();
  }

  export function timer_last(chat: Chat, id: string, last: Timer.TimerLast): void {
    const idx = chat.mem.timers.findIndex((t) => t.id === id);
    if (idx < 0) {
      return;
    }
    chat.mem.timers = chat.mem.timers.map((t, k) => (k === idx ? { ...t, last } : t));
    Memory.save(chat.mem);
    Chat.change(chat);
  }

  export function timed(chat: Chat, retry = false): void {
    clearTimeout(chat.bell);
    chat.bell = undefined;
    if (Chat.archived(chat) || chat.closing) {
      return;
    }
    const due = chat.mem.timers.filter((t) => !(t.cron === null && t.pending === true));
    const first = retry ? Date.now() + RING : Math.min(...due.map((t) => Date.parse(t.at)));
    if (first < Infinity) {
      chat.bell = setTimeout(() => Chat.fire(chat, Date.now()), Math.min(WAKE, Math.max(0, first - Date.now())));
    }
    Chat.change(chat);
  }

  export function fire(chat: Chat, now: number): void {
    if (Chat.archived(chat) || chat.closing) {
      return;
    }
    Chat.hold(chat, () => {
      if (Chat.archived(chat) || chat.closing || Main.chats.get(chat.id) !== chat) {
        return;
      }
      const mem = chat.mem;
      const at = Math.max(now, Date.now());
      const dues = mem.timers.filter((t) => !(t.cron === null && t.pending === true) && Date.parse(t.at) <= at);
      const prev_timers = mem.timers;
      const launches: Array<() => void> = [];
      const seen_ticks: Array<{ id: string; at: string }> = [];
      try {
        if (dues.length > 0 && Chat.full()) {
          console.error("ki: the schedules wait: " + FULL);
          return Chat.timed(chat, true);
        }
        if (dues.length > 0) {
          const tick_seen = (t: Timer.Timer) => {
            const prev = Owner.act_get("timer " + t.id);
            return rec(prev) && prev.at === t.at;
          };
          const due_set = new Set(dues);
          const next_timers: Timer.Timer[] = [];
          for (const t of mem.timers) {
            if (!due_set.has(t)) {
              next_timers.push(t);
              continue;
            }
            const next = Timer.timer_after(t, at);
            if (t.device !== undefined && t.command !== undefined) {
              if (chat.running_timers.has(t.id)) {
                if (next !== null) {
                  next_timers.push(next);
                }
                continue;
              }
              if (!Tools.live(chat.tools.devices.get(t.device))) {
                const offline = t.offline ?? "fail";
                if (offline === "skip") {
                  const last: Timer.TimerLast = { at: new Date(at).toISOString(), ok: true, woke: false, note: "offline (skipped)" };
                  if (next !== null) {
                    next_timers.push({ ...next, last });
                  }
                  continue;
                }
                if (offline === "defer") {
                  next_timers.push(next === null ? { ...t, pending: true } : { ...next, pending: true });
                  continue;
                }
                if (next !== null) {
                  next_timers.push(next);
                }
                if (!tick_seen(t)) {
                  seen_ticks.push({ id: t.id, at: t.at });
                  launches.push(() => void Chat.fire_cmd(chat, t, true));
                }
                continue;
              }
              if (next !== null) {
                const { pending: _, ...clean } = next;
                next_timers.push(clean);
              }
              if (!tick_seen(t)) {
                seen_ticks.push({ id: t.id, at: t.at });
                launches.push(() => void Chat.fire_cmd(chat, t, false));
              }
              continue;
            }
            if (t.to !== undefined) {
              if (next !== null) {
                next_timers.push(next);
              }
              if (!chat.running_timers.has(t.id) && !tick_seen(t)) {
                seen_ticks.push({ id: t.id, at: t.at });
                launches.push(() => void Chat.fire_to(chat, t));
              }
              continue;
            }
            if (next !== null) {
              next_timers.push(next);
            }
            const key = "timer " + t.id + " " + t.at;
            if (Owner.act_get(key) === null && !chat.main.queue.some((x) => x.q.act === key)) {
              void Run.take(chat.main, { kind: "work", text: Timer.timer_say(t, at), images: [], act: key });
            }
          }
          mem.timers = next_timers;
          mem.queue = chat.main.queue.map((x) => x.q);
          Memory.save_queue(mem);
          Memory.save(mem);
          for (const tick of seen_ticks) {
            Owner.act_set("timer " + tick.id, { at: tick.at });
          }
        }
        Chat.timed(chat);
        launches.forEach((fn) => fn());
      } catch (err) {
        mem.timers = prev_timers;
        console.error("ki: the schedules failed: " + err_stack(err));
        Chat.timed(chat, true);
      }
    });
  }

  export function fire_pending(chat: Chat, device: string): void {
    if (Chat.archived(chat) || chat.closing || chat.cut !== null) {
      return;
    }
    const ready = chat.mem.timers.filter((t) => t.device === device && t.command !== undefined && t.pending === true && !chat.running_timers.has(t.id));
    if (ready.length === 0) {
      return;
    }
    const ready_set = new Set(ready);
    chat.mem.timers = chat.mem.timers.flatMap((t) => {
      if (!ready_set.has(t)) {
        return [t];
      }
      if (t.cron === null) {
        return [];
      }
      const { pending: _, ...clean } = t;
      return [clean];
    });
    Memory.save(chat.mem);
    Chat.timed(chat);
    ready.forEach((t) => void Chat.fire_cmd(chat, t, false));
  }

  export async function fire_to(chat: Chat, t: Timer.Timer): Promise<void> {
    const target = t.to ?? "";
    chat.running_timers.add(t.id);
    try {
      const out = await Chat.message(chat, target, t.text, 0, chat.id);
      if (chat.closing || Chat.archived(chat) || Main.chats.get(chat.id) !== chat) {
        return;
      }
      const last: Timer.TimerLast = { at: new Date().toISOString(), ok: !out.fail, woke: out.fail, ...(out.fail ? { note: out.text.slice(0, 120) } : {}) };
      Chat.timer_last(chat, t.id, last);
      if (out.fail) {
        void Run.take(chat.main, { kind: "work", text: "[Timer " + t.id + "] to " + target + " (failed)\n" + out.text, images: [] });
      }
    } finally {
      chat.running_timers.delete(t.id);
    }
  }

  export async function fire_cmd(chat: Chat, t: Timer.Timer, grace: boolean): Promise<void> {
    const device = t.device ?? "";
    const command = t.command ?? "";
    const when = t.when ?? "fail";
    const secs = t.timeout ?? CMD_TIMEOUT;
    const abort = new AbortController();
    chat.running_timers.add(t.id);
    chat.timer_aborts.set(t.id, abort);
    const start = performance.now();
    const elapsed = () => ((performance.now() - start) / 1000).toFixed(1) + " s";
    const format = (status: string, body: string) => {
      const head = "[Timer " + t.id + "] on " + device + " (" + status + ", " + elapsed() + ")";
      const note = t.text === "" ? "" : "\n" + t.text;
      const out = body === "" ? "" : "\n" + body;
      return head + note + "\n\n$ " + command + out;
    };
    try {
      if (grace && !Tools.live(chat.tools.devices.get(device))) {
        const ok = await Main.wait_device(device, OFFLINE_GRACE, abort.signal);
        if (abort.signal.aborted || chat.closing || Chat.archived(chat) || Main.chats.get(chat.id) !== chat) {
          return;
        }
        if (!ok && !Tools.live(chat.tools.devices.get(device))) {
          Chat.timer_last(chat, t.id, { at: new Date().toISOString(), ok: false, woke: true, note: "offline" });
          void Run.take(chat.main, { kind: "work", text: format("offline", "Device " + device + " is offline."), images: [] });
          return;
        }
      }
      if (abort.signal.aborted || chat.closing || Chat.archived(chat) || Main.chats.get(chat.id) !== chat) {
        return;
      }
      const out = await Tools.job(chat.tools, device, { name: "shell", input: { command, timeout: secs, hard: true }, cwd: chat.who }, abort.signal, crypto.randomUUID());
      if (abort.signal.aborted || chat.closing || Chat.archived(chat) || Main.chats.get(chat.id) !== chat) {
        return;
      }
      const m = /\((exit \d+|timed out|killed by [A-Z0-9]+|stopped|ended) in [0-9.]+ s(?:; (full output in .+))?\)$/.exec(out.text);
      const status = m !== null ? m[1] : out.fail ? "error" : "exit 0";
      const raw_body = m !== null ? out.text.slice(0, m.index).trimEnd() : out.text.trimEnd();
      const body = m?.[2] === undefined ? raw_body : (raw_body === "" ? "" : raw_body + "\n") + "(" + m[2] + ")";
      const has_output = out.empty === undefined ? raw_body.trim() !== "" : !out.empty;
      const woke = out.fail || (when === "output" && has_output);
      const note = out.fail ? status : woke ? "output" : undefined;
      Chat.timer_last(chat, t.id, { at: new Date().toISOString(), ok: !out.fail, woke, ...(note === undefined ? {} : { note }) });
      if (woke) {
        void Run.take(chat.main, { kind: "work", text: format(status, body), images: [] });
      }
    } finally {
      chat.running_timers.delete(t.id);
      if (chat.timer_aborts.get(t.id) === abort) {
        chat.timer_aborts.delete(t.id);
      }
    }
  }

  export function full(): boolean {
    const disk = fs.statfsSync(config.DIR);
    return disk.bavail * disk.bsize < SPARE;
  }

  export function running(chat: Chat): string[] {
    return chat.main.busy || chat.resume !== null ? [TURN] : [];
  }

  export function interrupt(chat: Chat, why: string | null): void {
    const parked = Chat.unpark(chat);
    chat.limits = null;
    if (why !== null && chat.report_why === null && !chat.report_suppressed) {
      chat.report_why = why;
    }
    Chat.capture_partial(chat);
    if (chat.main.busy) {
      Run.stop(chat.main, why);
    } else if (parked) {
      Run.drop(chat.main);
      Chat.halted(chat, why);
      if ((Team.get(chat.id)?.temp ?? 0) !== 0 && !chat.report_suppressed) {
        void Chat.deliver_report(chat, chat.report_why ?? why ?? "Stopped.");
      } else if (chat.mem.report_to !== null || chat.mem.report_pending !== null || chat.report_why !== null) {
        Chat.clear_report(chat);
      }
      Chat.change(chat);
    }
  }

  export function stop(chat: Chat, why: string | null): void {
    const turn = chat.main.busy && !chat.main.halt.signal.aborted;
    Run.stop(chat.main, turn ? why : null);
    if (!turn) {
      Chat.halted(chat, why);
    }
  }

  // the user's Stop is for the agent's next turn
  export function halted(chat: Chat, why: string | null): void {
    if (why === STOPPED) {
      chat.stopped = true;
    }
  }

  export function all(chat: Chat, msg: Out): void {
    chat.socks.forEach((sock) => Chat.send(sock, msg));
  }

  export function send(to: To, msg: object): void {
    to.send(JSON.stringify(msg));
  }

  export function state(chat: Chat): Out {
    const batch = chat.batch;
    const why = chat.mem.hold[1];
    const importing = batch && { done: batch.all - Chat.time(batch), total: batch.all, why, msgs: batch.micros[0]?.length ?? 0, open: batch.open };
    const timers = chat.mem.timers;
    const off = Tools.off(chat.tools);
    const mcp = [...chat.tools.mcp.all.keys()].map((name) => ({ name, on: !off.includes(name) }));
    const talk = Chat.meter(chat);
    const shown = (text: string): string => (text.length > QUEUED_TEXT ? text.slice(0, QUEUED_TEXT) + "…" : text);
    const run = chat.main;
    // the app's own note that starts a turn shows nowhere (#223)
    const queue: Queued[] = run.queue.filter(({ q }) => q.kind !== "note").map(({ q }) => ({ kind: q.kind, text: shown(q.text.slice(q.lead ?? 0)), ...(q.from === undefined ? {} : { from: q.from }) }));
    const sent = run.sent.flatMap(({ m }) => Array.from({ length: m.end - m.id }, (_, k) => m.id + k));
    const bg = Tools.bg(chat.tools, (agent) => agent === chat.who);
    const ag = Team.get(chat.id);
    return { $: "state", agent: chat.id, busy: run.busy || Chat.has_deferred_turn(chat), wait: Chat.waits(chat), pick: chat.pick, ...config.OFFER, importing, limit: run.limit, queue, sent, sums: Chat.sums(chat), again: chat.mem.again, timers, mcp, talk, bg, draft: chat.mem.draft, draft_rev: chat.draft_rev, recording: [...chat.recording].map((s) => s.data.tab), transcribing: chat.transcribing > 0, build: BUILD, voice: config.voice_ready(), tts: config.tts_ready(), tts_max: config.tts_max_chars_active(), tts_key: config.tts_fingerprint(ag?.tts_voice), tts_speed: ag?.tts_speed ?? config.TTS_SPEED, tts_speed_own: ag !== null && ag.tts_speed !== null, skills: Tools.slashes(chat.tools) };
  }

  export function sums(chat: Chat): Sums | null {
    const sums = chat.sums;
    return sums === null || sums.total === 0 ? null : { done: sums.total - Memory.unbuilt(chat.mem, sums.from), total: sums.total };
  }

  export function waits(chat: Chat): Wait {
    if (chat.main.call !== null) {
      return chat.asked ? chat.model : "";
    }
    if (!chat.main.busy || chat.main.wait.length === 0) {
      return "";
    }
    return chat.sums !== null && (!Memory.built_to(chat.mem, chat.sums.from) || Memory.merging(chat.mem)) ? SUMMARIES : "";
  }

  export function offer(chat: Chat): void {
    const pick = Pick.load(chat.mem.pick, config.OFFER, Pick.default_pick(config.OFFER));
    const was = chat.mem.pick === null ? null : chat.mem.pick as Pick;
    const saved = was === null ? null : Chat.pick_key(was);
    const moved = saved !== null && saved !== Chat.pick_key(pick);
    chat.pick = pick;
    if (pick.model !== "" && (saved === null || moved)) {
      chat.mem.pick = pick;
      Memory.save(chat.mem);
      Main.keep_picks();
      if (moved && was !== null) {
        Chat.note(chat, Chat.pick_name(was) + " isn't offered here, so the chat now runs on " + Chat.pick_name(pick) + ".");
      }
    }
    Chat.change(chat);
    Chat.talked(chat, TALK_SMALL);
  }

  export function change(chat: Chat): void {
    if (chat.cut === null) {
      const work = Chat.running(chat);
      if (String(work) !== String(chat.mem.work)) {
        chat.mem.work = work;
        Memory.save(chat.mem);
      }
    }
    Chat.all(chat, Chat.state(chat));
    Main.team_soon();
  }

  // the chat list's preview: the start of the last message the user, the
  // agent or another agent sent, never its tool calls, reports or notes
  export function last(chat: Chat): string {
    const m = Memory.message(chat.mem, chat.gist);
    if (m === null) {
      return "";
    }
    const [a, b] = Memory.pages_of(chat.mem, m.i);
    const pages = Array.from({ length: b - a }, (_, k) => Memory.at(chat.mem, a + k));
    const lead = Memory.lead_of(pages);
    const joined = pages.map((p) => p.text).join("");
    const said = lead === undefined ? joined : joined.slice(lead);
    const text = Memory.flat(said).replace(/[*_`#>]+/g, "").trim();
    return (m.kind === "user" ? "You: " : "") + (text.length > LAST ? text.slice(0, LAST) + "…" : text);
  }

  export function real(m: Log): boolean {
    return (m.kind === "user" || m.kind === "reply" || (m.kind === "work" && (m.from !== undefined || m.text.startsWith("[Sender ")))) && m.imported !== true;
  }

  // the first page of the last real message, imports aside
  export function gist(chat: Chat): number {
    for (let i = chat.mem.count - 1; i >= 0; i--) {
      if (Chat.real(Memory.at(chat.mem, i))) {
        return Memory.pages_of(chat.mem, i)[0];
      }
    }
    return -1;
  }

  export function join(chat: Chat, sock: Sock, replaced?: string, warm = false): void {
    sock.data.agent = chat.id;
    const hit = warm && replaced === undefined ? sock.data.caches.get(chat.id) : undefined;
    const cache: AgentCache = hit ?? { seen: new Set(), nodes: new Map(), notes: new Map(), dims: new Set() };
    sock.data.caches.delete(chat.id);
    sock.data.caches.set(chat.id, cache);
    for (const old of sock.data.caches.keys()) {
      if (sock.data.caches.size <= SOCK_CACHE_MAX) {
        break;
      }
      sock.data.caches.delete(old);
    }
    sock.data.seen = cache.seen;
    sock.data.nodes = cache.nodes;
    sock.data.notes = cache.notes;
    sock.data.dims = cache.dims;
    chat.socks.add(sock);
    Chat.greet(chat, sock, replaced);
  }

  // what a link that opens on a chat is sent first
  export function greet(chat: Chat, to: To, replaced?: string): void {
    Chat.send(to, { ...Chat.state(chat), ...(replaced === undefined ? {} : { replaced }) });
    Chat.show(chat, to);
    const live_dims = Chat.entry_dims(chat, chat.main.live, to.data.dims);
    Chat.send(to, { $: "live", live: chat.main.live, ...(Object.keys(live_dims).length > 0 ? { dims: live_dims } : {}) });
  }

  // a page's first messages, as its link would be sent them, so it draws
  // its chat before the link is up (#185); \u003c for <, which could end
  // the script element they are in
  export function opening(chat: Chat): { json: string; cache: AgentCache } {
    const texts: string[] = [];
    const cache: AgentCache = { seen: new Set(), nodes: new Map(), notes: new Map(), dims: new Set() };
    const to: To = { data: cache, send: (text: string) => texts.push(text) };
    Chat.send(to, { $: "team", agents: Main.mates() });
    Chat.greet(chat, to);
    return { json: "[" + texts.join(",").replaceAll("<", "\\u003c") + "]", cache };
  }

  export async function answer(chat: Chat, sock: Sock, msg: Record<string, unknown>): Promise<void> {
    const out = await Promise.try(() => Chat.ask(chat, sock, msg) ?? Chat.apply(chat, msg, sock.data.device ?? "")).catch(Chat.fail);
    Chat.send(sock, { $: "ack", id: text_of(msg.id), ...out });
  }

  export function fail(err: unknown): Answer {
    return { error: err_why(err) };
  }

  export function ask(chat: Chat, sock: Sock, msg: Record<string, unknown>): Answer | null {
    switch (msg.$) {
      case "servers": {
        if (sock.data.device !== null) {
          Tools.servers(chat.tools, sock.data.device, msg.mcp);
        }
        return {};
      }
      case "running": {
        if (sock.data.device !== null) {
          Tools.running(chat.tools, sock.data.device, sock.data.tab, msg.jobs);
        }
        return {};
      }
      // what an opened fold holds: its two halves as folds, or (LVL0) its messages
      case "zoom": {
        const ref = text_of(msg.ref);
        const part = Memory.part_of_ref(chat.mem, ref);
        if (part === null) {
          throw new Error("No fold " + ref + ".");
        }
        const parts: Part[] = part.l > 0
          ? Memory.halves(part).flatMap((half): Part[] => {
              const [a, b] = Memory.part_pages(chat.mem, half);
              return b > a ? [[a, b - a, Memory.ref(half)]] : [];
            })
          : Chat.web_part(chat.mem, part);
        Chat.teach(chat, sock, parts);
        Chat.send(sock, { $: "zoom", ref, parts });
        return {};
      }
      case "entries": {
        const raw = Array.isArray(msg.ids) ? msg.ids : [];
        const ids: number[] = [];
        const seen_ids = new Set<number>();
        for (const x of raw) {
          if (typeof x === "number" && Number.isInteger(x) && x >= 0 && x < chat.mem.count && !seen_ids.has(x)) {
            seen_ids.add(x);
            if (ids.length >= ENTRIES_MAX) {
              throw new Error("Too many entries requested (max " + ENTRIES_MAX + ").");
            }
            ids.push(x);
          }
        }
        Chat.send_entries(chat, sock, ids);
        return {};
      }
      case "draft": {
        if (typeof msg.text !== "string") {
          return {};
        }
        const other_rec = [...chat.recording].some((s) => s !== sock);
        if (chat.transcribing > 0 || other_rec) {
          return {};
        }
        Chat.draft_set(chat, msg.text, sock.data.tab, false, undefined, sock);
        return {};
      }
      case "recording": {
        if (msg.on === true) {
          if (chat.socks.has(sock) && !chat.recording.has(sock)) {
            chat.recording.add(sock);
            Chat.change(chat);
          }
        } else {
          Chat.recording_drop(chat, sock);
        }
        return {};
      }
    }
    return null;
  }

  export function apply(chat: Chat, msg: Record<string, unknown>, device: string): Promise<Answer> {
    const id = String(msg.id);
    const was = chat.acts.get(id) ?? (Owner.act_get(id) as Answer | null);
    if (was !== null) {
      return Promise.resolve(was);
    }
    const run = Chat.act(chat, id, msg, device).catch(Chat.fail).then(async (out) => {
      await Disk.synced();
      chat.acts.delete(id);
      return out;
    });
    chat.acts.set(id, run);
    return run;
  }

  export async function act(chat: Chat, id: string, msg: Record<string, unknown>, device: string): Promise<Answer> {
    if (msg.req instanceof Request && typeof msg.$ === "string" && BODIES.includes(msg.$)) {
      return Chat.post(chat, id, msg.$, msg.req, msg);
    }
    if (msg.$ === "stop") {
      return Chat.stop_recorded(chat, id);
    }
    return Chat.set_state(chat, msg, device);
  }

  export function stop_recorded(chat: Chat, id: string): Answer {
    if (Chat.has_deferred_turn(chat)) {
      Chat.mark(chat, id, {});
      Chat.cancel_deferred(chat, STOPPED);
      return {};
    }
    if (!Chat.running(chat).includes(TURN)) {
      return {};
    }
    Chat.mark(chat, id, {});
    Chat.interrupt(chat, STOPPED);
    return {};
  }

  export function set_state(chat: Chat, msg: Record<string, unknown>, device: string): Answer | Promise<Answer> {
    switch (msg.$) {
      case "go": {
        return Chat.go(chat, msg.on === true || msg.on === "true");
      }
      case "pick": {
        const pick = Pick.read(msg.to, config.OFFER);
        if (pick === null) {
          return { error: (Pick.refused(msg.to, config.OFFER) ?? "No pick " + JSON.stringify(msg.to)) + "." };
        }
        const explicit = msg.move === "effort" || (msg.move === undefined && pick.model === chat.pick.model && pick.effort !== chat.pick.effort);
        chat.pick = chat.mem.pick = pick;
        if (explicit) {
          config.config_effort_used(pick);
        }
        Memory.save(chat.mem);
        Main.keep_picks();
        Chat.change(chat);
        Chat.talked(chat, TALK_SMALL);
        return {};
      }
      case "out": {
        Tools.done(chat.tools, device, String(msg.job), Tools.out(msg.out));
        return {};
      }
      case "done": {
        return device === "" ? { error: "Only a device reports jobs." } : Chat.job_done(chat, String(msg.id), typeof msg.agent === "string" ? msg.agent : chat.who, String(msg.text));
      }
      case "unschedule": {
        Tools.unschedule({ mem: chat.mem, timed: () => Chat.timed(chat), cancel: (id) => Chat.timer_abort(chat, id) }, String(msg.id));
        return {};
      }
      case "talk": {
        const on = msg.on === true || msg.on === "true";
        const mem = chat.mem;
        if (!on) {
          if (mem.talk === null) {
            return {};
          }
          Agy.drop(chat.id, chat.who);
          mem.talk_was = { talk: mem.talk, cuts: [...mem.talk_cuts], head: mem.talk_head, used: { ...mem.used } };
          chat.talk_was_id = chat.talk_id;
          mem.talk = null;
          mem.talk_cuts = [];
          mem.talk_head = null;
          mem.used = {};
          chat.talk_id = 0;
          mem.talked.clear();
          Memory.save(mem);
          Chat.change(chat);
          return {};
        }
        if (mem.talk !== null) {
          return {};
        }
        Agy.drop(chat.id, chat.who);
        if (mem.talk_was !== null) {
          mem.tail_at = null;
          chat.tail_settle = false;
          mem.talk = mem.talk_was.talk;
          mem.talk_cuts = mem.talk_was.cuts;
          mem.talk_head = mem.talk_was.head;
          mem.used = { ...mem.talk_was.used };
          chat.talk_id = chat.talk_was_id;
          mem.talk_was = null;
          chat.talk_was_id = 0;
          mem.talked.clear();
          Memory.save(mem);
          Chat.change(chat);
          const meter = Chat.meter(chat);
          if (meter !== null && meter.tokens >= meter.input * TALK_OFF_AT) {
            Chat.talk_off(chat, TALK_SMALL);
          }
          return {};
        }
        const from = mem.turn_at;
        if (Memory.talk_size(mem, mem.count, from) > Chat.room(chat)) {
          return { error: TALK_BIG.replace("{id}", String(from)) };
        }
        mem.tail_at = null;
        chat.tail_settle = false;
        mem.talk = from;
        mem.talk_cuts = [];
        mem.talk_head = null;
        mem.used = {};
        chat.talk_id = ++SEQ.n;
        mem.talked.clear();
        Memory.save(mem);
        Chat.change(chat);
        return {};
      }
      case "mcp": {
        const name = String(msg.name);
        const on = msg.on === true || msg.on === "true";
        if (!chat.tools.mcp.all.has(name)) {
          return { error: "No MCP server " + name + "." };
        }
        const off = config.MCP_OFF;
        if (off.includes(name) !== on) {
          return {};
        }
        try {
          config.config_mcp_off(on ? off.filter((n) => n !== name) : [...off, name]);
        } catch (err) {
          return { error: "Could not save it: " + err_why(err).replace(/^config: /, "") + "." };
        }
        if (!on) {
          Tools.unplug(chat.tools, name);
        }
        Main.chats.forEach((c) => Chat.change(c));
        return {};
      }
    }
    return { error: "No act " + String(msg.$) + "." };
  }

  export async function post(chat: Chat, id: string, what: string, req: Request, msg: Record<string, unknown>): Promise<Answer> {
    if (Chat.full()) {
      return { error: FULL, status: 507 };
    }
    const file = chat.mem.dir + "/up/" + crypto.randomUUID();
    fs.mkdirSync(chat.mem.dir + "/up", { recursive: true });
    const body = { fh: await fs.promises.open(file, "w+"), size: 0 };
    fs.rmSync(file);
    let owned = false;
    try {
      const reader = req.body?.getReader();
      for (let got = await reader?.read(); got !== undefined && !got.done; got = await reader?.read()) {
        await body.fh.write(got.value);
        body.size += got.value.length;
      }
      switch (what) {
        case "say": {
          if (typeof msg.sizes !== "string") {
            throw new Error("A say has no sizes.");
          }
          return await Chat.say(chat, id, msg.sizes.split(",").filter(Boolean).map(Number), body, typeof msg.cmd === "string" ? msg.cmd : null);
        }
        case "import": {
          Agy.drop(chat.id, chat.who);
          return await Chat.writing(chat, () => Chat.ingest(chat, id, body));
        }
        case "voice": {
          owned = true;
          return await Chat.voice(chat, id, String(msg.type), body, msg);
        }
      }
      return { error: "No act " + what + "." };
    } finally {
      if (!owned) {
        await body.fh.close();
      }
    }
  }

  export function mark(chat: Chat, id: string, rec: object): void {
    Memory.log(chat.mem, "main", [{ act: id, ...rec }]);
  }

  // a part of the tree as the chat page has it (#252): a leaf as the pages
  // of the messages that start in it, each whole, a merged one as those
  // pages under its ref, a fold; none if no message starts in it
  export function web_part(mem: Memory, part: { l: number; i: number }): Part[] {
    const [a, b] = Memory.part_pages(mem, part);
    return part.l === 0 ? Array.from({ length: b - a }, (_, k): Part => [a + k, 1]) : b > a ? [[a, b - a, Memory.ref(part)]] : [];
  }

  export function eye(mem: Memory, from: number): Eye {
    const parts = Memory.before(mem.view.parts, Memory.leaf_at(mem, from)).flatMap((part) => Chat.web_part(mem, part));
    return { parts, from };
  }

  export function import_cover(chat: Chat): [number, number] {
    const mem = chat.mem;
    const [a, hi] = chat.batch === null ? [0, 0] : [chat.batch.a, chat.batch.b];
    const root = Memory.roots(mem.leaves.length).find((part) => Memory.part_pages(mem, part)[1] > a);
    const lo = root === undefined ? a : Memory.part_pages(mem, root)[0];
    const near = chat.eye.parts.filter(([id, n]) => id < hi && id + n > lo);
    return [Math.min(lo, ...near.map(([id]) => id)), Math.max(hi, ...near.map(([id, n]) => id + n))];
  }

  export function show(chat: Chat, sock: To): void {
    const [from, count] = [chat.eye.from, chat.mem.count];
    const cover = Chat.import_cover(chat);
    const eye = chat.eye.parts.filter(([id, n]) => id + n <= cover[0] || id >= cover[1]);
    const tree = Memory.roots(chat.mem.leaves.length).flatMap((part) => Chat.blocks(chat.mem, part, cover));
    const ids = (a: number, b: number) => Array.from({ length: Math.max(0, b - a) }, (_, k): Part => [a + k, 1]);
    const raw = [...ids(from, cover[0]), ...ids(Math.max(from, cover[1]), count)];
    const parts = [...eye, ...tree, ...raw].sort((x, y) => x[0] - y[0]);
    Chat.teach(chat, sock, parts);
    Chat.noted_to(chat, sock, [count]);
    Chat.send(sock, { $: "view", parts, turn: from });
  }

  export function blocks(mem: Memory, part: { l: number; i: number }, [a, b]: [number, number]): Part[] {
    const [first, end] = Memory.part_pages(mem, part);
    if (end <= a || first >= b) {
      return [];
    }
    if ((first >= a && end <= b) || part.l === 0) {
      return Chat.web_part(mem, part);
    }
    return Memory.halves(part).flatMap((half) => Chat.blocks(mem, half, [a, b]));
  }

  export function full_entry(chat: Chat, a: number, b: number): Entry {
    const pages = Array.from({ length: b - a }, (_, k) => Memory.at(chat.mem, a + k));
    const m = pages[0];
    const said = Memory.shown_of({ text: pages.map((p) => p.text).join(""), result: m.result, lead: Memory.lead_of(pages), cmds: m.cmds });
    const images = pages.flatMap((p) => p.images ?? []);
    const media = pages.flatMap((p) => p.media ?? []);
    return { kind: m.kind, ...said, date: m.date, images, ...(media.length > 0 ? { media } : {}), of: m.of, tool: m.tool, from: m.from, mind: m.mind, ...(b - a > 1 ? { pages: b - a } : {}) };
  }

  export function stub_entry(chat: Chat, a: number, b: number): Entry {
    const pages = Array.from({ length: b - a }, (_, k) => Memory.at(chat.mem, a + k));
    const m = pages[0];
    const said = Memory.shown_of({ text: pages.map((p) => p.text).join(""), result: m.result, lead: Memory.lead_of(pages), cmds: m.cmds });
    if (m.kind === "tool") {
      const c = call_parse(said.text);
      const head = c.head.trim().replace(/\s*\n\s*/g, " ").slice(0, 300);
      const has_echo = said.echo !== undefined;
      const failed = said.echo?.startsWith("error") === true;
      const bg = c.name === "shell" && said.echo !== undefined ? moved_job(said.echo) : undefined;
      const stub: Stub = { ...(c.name === "" ? {} : { name: c.name }), ...(head === "" ? {} : { head }), ...(c.device === "" ? {} : { device: c.device }), ...(has_echo ? { has_echo: true } : {}), ...(failed ? { failed: true } : {}), ...(bg === undefined ? {} : { bg }) };
      return { kind: "tool", text: "", date: m.date, of: m.of, tool: m.tool, from: m.from, mind: m.mind, ...(b - a > 1 ? { pages: b - a } : {}), stub };
    }
    const failed = said.text.startsWith("error");
    const bg = m.tool !== undefined && tool_name(m.tool) === "shell" ? moved_job(said.text) : undefined;
    const stub: Stub = { ...(failed ? { failed: true } : {}), ...(bg === undefined ? {} : { bg }) };
    return { kind: "echo", text: "", date: m.date, of: m.of, tool: m.tool, from: m.from, mind: m.mind, ...(b - a > 1 ? { pages: b - a } : {}), stub };
  }

  export function know_batch(sock: To) {
    let whole: string[] = [];
    let nodes: string[] = [];
    let notes: string[] = [];
    let dims: string[]  = [];
    let bytes = TEACH_OVERHEAD;
    const flush = () => {
      if (whole.length === 0 && nodes.length === 0 && notes.length === 0 && dims.length === 0) {
        return;
      }
      const parts = ['{"$":"know"'];
      if (whole.length > 0) parts.push(',"whole":{', whole.join(","), "}");
      if (nodes.length > 0) parts.push(',"nodes":{', nodes.join(","), "}");
      if (notes.length > 0) parts.push(',"notes":{', notes.join(","), "}");
      if (dims.length > 0)  parts.push(',"dims":{', dims.join(","), "}");
      parts.push("}");
      sock.send(parts.join(""));
      whole = [];
      nodes = [];
      notes = [];
      dims  = [];
      bytes = TEACH_OVERHEAD;
    };
    const put = (to: "whole" | "nodes" | "notes" | "dims", key: string, val: unknown) => {
      const piece = JSON.stringify(key) + ":" + JSON.stringify(val);
      const size = Buffer.byteLength(piece) + 1;
      if (bytes > TEACH_OVERHEAD && bytes + size > TEACH_CHUNK) {
        flush();
      }
      (to === "whole" ? whole : to === "nodes" ? nodes : to === "notes" ? notes : dims).push(piece);
      bytes += size;
      if (bytes >= TEACH_CHUNK) {
        flush();
      }
    };
    return { put, flush };
  }

  export function send_entries(chat: Chat, sock: To, ids: number[]): void {
    const batch = Chat.know_batch(sock);
    const done = new Set<number>();
    for (const id of ids) {
      const [a, b] = Memory.pages_of(chat.mem, id);
      if (done.has(a)) {
        continue;
      }
      done.add(a);
      sock.data.seen.add("whole " + a);
      const entry = Chat.full_entry(chat, a, b);
      batch.put("whole", String(a), entry);
      const edims = Chat.entry_dims(chat, [entry], sock.data.dims);
      for (const [url, d] of Object.entries(edims)) {
        batch.put("dims", url, d);
      }
    }
    batch.flush();
  }

  // a page of a message split in memory goes as the whole message, under
  // its first page's id, with how many pages it has (#151)
  export function teach(chat: Chat, sock: To, parts: Part[]): void {
    const batch = Chat.know_batch(sock);
    const key = ([id, n, ref]: Part) => (ref === undefined ? id + "+" + n : "leaves " + ref);
    for (const [id, n, ref] of parts) {
      const pkey = key([id, n, ref]);
      if (!sock.data.seen.has(pkey)) {
        sock.data.seen.add(pkey);
      }
      if (ref === undefined && n === 1) {
        const [a, b] = Memory.pages_of(chat.mem, id);
        if (!sock.data.seen.has("whole " + a) && !sock.data.seen.has("stub " + a)) {
          const kind = Memory.at(chat.mem, a).kind;
          const is_stub = kind === "tool" || kind === "echo";
          sock.data.seen.add((is_stub ? "stub " : "whole ") + a);
          const entry = is_stub ? Chat.stub_entry(chat, a, b) : Chat.full_entry(chat, a, b);
          batch.put("whole", String(a), entry);
          if (!is_stub) {
            const edims = Chat.entry_dims(chat, [entry], sock.data.dims);
            for (const [url, d] of Object.entries(edims)) {
              batch.put("dims", url, d);
            }
          }
        }
        const texts = chat.mem.notes.get(a);
        if (texts !== undefined && texts !== sock.data.notes.get(a)) {
          sock.data.notes.set(a, texts);
          batch.put("notes", String(a), texts);
        }
      }
      // a fold's summary, or a team copy's line under its page
      const team = ref === undefined && Memory.message(chat.mem, id)?.kind === "team" ? { l: 0, i: Memory.leaf_of(chat.mem, id) } : null;
      const part = ref === undefined ? team : Memory.part_of_ref(chat.mem, ref);
      if (part !== null) {
        const nkey = ref ?? id + "+" + n;
        const text = Memory.node(chat.mem, part);
        if (text !== null && sock.data.nodes.get(nkey) !== text) {
          sock.data.nodes.set(nkey, text);
          const [x, y] = Memory.span_pages(chat.mem, part);
          const when = Memory.when(Memory.at(chat.mem, x).date, x === y ? undefined : Memory.at(chat.mem, y).date, true);
          batch.put("nodes", nkey, { text, when });
        }
      }
    }
    batch.flush();
  }

  // the app's notes before messages the page shows whole (#223)
  export function noted_to(chat: Chat, sock: To, ids: number[]): void {
    const notes = Object.fromEntries(ids.flatMap((id) => {
      const texts = chat.mem.notes.get(id);
      if (texts === undefined || texts === sock.data.notes.get(id)) {
        return [];
      }
      sock.data.notes.set(id, texts);
      return [[id, texts]];
    }));
    if (Object.keys(notes).length > 0) {
      Chat.send(sock, { $: "know", notes });
    }
  }


  export function entry_dims(chat: Chat, items: Array<{ text?: string; echo?: string; media?: string[]; images?: string[] }>, sent?: Set<string>): Record<string, Dims> {
    const out: Record<string, Dims> = {};
    const add = (url: string) => {
      if (Object.hasOwn(out, url) || sent?.has(url) === true) {
        return;
      }
      const file = Main.stored(url);
      if (file === null) {
        return;
      }
      const d = media_dims(file);
      if (d !== null) {
        out[url] = d;
        sent?.add(url);
      }
    };
    for (const item of items) {
      if (item.text !== undefined) {
        media_refs(item.text).forEach(add);
      }
      if (item.echo !== undefined) {
        media_refs(item.echo).forEach(add);
      }
      if (item.media !== undefined) {
        for (const url of item.media) {
          const kind = media_kind(url);
          if (kind === "image" || kind === "video") {
            add(url);
          }
        }
      }
      if (item.images !== undefined) {
        for (const name of item.images) {
          add("/image/" + chat.id + "/" + name);
        }
      }
    }
    return out;
  }

  export function know(chat: Chat, sock: To, part: { l: number; i: number }, key = Memory.ref(part)): void {
    const text = Memory.node(chat.mem, part);
    if (text !== null) {
      sock.data.nodes.set(key, text);
      const [x, y] = Memory.span_pages(chat.mem, part);
      const when = Memory.when(Memory.at(chat.mem, x).date, x === y ? undefined : Memory.at(chat.mem, y).date, true);
      Chat.send(sock, { $: "know", nodes: { [key]: { text, when } } });
    }
  }

}

namespace Main {

  export const chats = new Map<string, Chat>();
  export const socks = new Set<Sock>();
  export const openings = new Map<string, OpeningSeed>();
  const device_waiters = new Map<string, Set<() => void>>();
  export let tools: Tools;
  export let server: Bun.Server<Sock["data"]>;
  export let resuming: Promise<void> | null = null;
  let devices_expected: Set<string> | null = null;
  let devices_done = () => {};
  let devices_timer: ReturnType<typeof setTimeout> | undefined;
  let devices_saved = "";
  let google_auth = Agy.auth_sig();

  export function load_devices(): Set<string> {
    try {
      const got: unknown = JSON.parse(fs.readFileSync(DEVICES, "utf8"));
      return new Set(Array.isArray(got) ? got.filter((x): x is string => typeof x === "string" && x !== "") : []);
    } catch {
      return new Set();
    }
  }

  export function save_devices(names = Tools.live_devices(Main.tools)): void {
    const json = JSON.stringify([...names].sort());
    if (json === devices_saved) {
      return;
    }
    devices_saved = json;
    try {
      write_whole(DEVICES, json);
    } catch (err) {
      devices_saved = "";
      console.error("ki: open devices can't be saved: " + err_why(err));
    }
  }

  export function devices_begin(expected: Set<string>): Promise<void> {
    devices_expected = expected;
    const wait = new Promise<void>((ok) => (devices_done = ok));
    devices_timer = setTimeout(() => Main.devices_finish(), RECONNECT_WAIT);
    devices_timer.unref?.();
    return wait;
  }

  export function devices_finish(): void {
    clearTimeout(devices_timer);
    devices_timer = undefined;
    if (devices_expected === null) {
      return;
    }
    devices_expected = null;
    Main.save_devices();
    const done = devices_done;
    devices_done = () => {};
    done();
  }

  export function devices_changed(names: string[]): void {
    if (devices_expected !== null) {
      const open = new Set(names);
      if ([...devices_expected].every((d) => open.has(d))) {
        Main.devices_finish();
        return;
      }
      Main.save_devices([...new Set([...devices_expected, ...names])]);
      return;
    }
    Main.save_devices(names);
  }

  export function wait_device(device: string, ms: number, signal: AbortSignal): Promise<boolean> {
    if (Tools.live(Main.tools.devices.get(device))) {
      return Promise.resolve(true);
    }
    if (signal.aborted) {
      return Promise.resolve(false);
    }
    return new Promise((ok) => {
      let set = device_waiters.get(device);
      if (set === undefined) {
        set = new Set();
        device_waiters.set(device, set);
      }
      const finish = (live: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", on_abort);
        set.delete(on_live);
        if (set.size === 0) {
          device_waiters.delete(device);
        }
        ok(live);
      };
      const on_live = () => finish(true);
      const on_abort = () => finish(false);
      const timer = setTimeout(() => finish(Tools.live(Main.tools.devices.get(device))), ms);
      set.add(on_live);
      signal.addEventListener("abort", on_abort, { once: true });
    });
  }

  export function device_online(device: string): void {
    const waiters = device_waiters.get(device);
    if (waiters !== undefined) {
      device_waiters.delete(device);
      waiters.forEach((fn) => fn());
    }
    for (const chat of [...Main.chats.values()]) {
      Chat.fire_pending(chat, device);
    }
  }

  export function resume_chats(): void {
    const live = Tools.live_devices(Main.tools);
    for (const chat of [...Main.chats.values()]) {
      const cut = chat.cut;
      if (cut === null) {
        continue;
      }
      chat.cut = null;
      Main.event("resuming the chat", () => {
        Chat.timed(chat);
        live.forEach((device) => Chat.fire_pending(chat, device));
        Chat.resume(chat, cut);
        Chat.change(chat);
      });
    }
  }

  // where what has no agent of its own goes: the first permanent active root agent's chat
  export function first(): Chat {
    return Main.chats.get(Team.first().id) as Chat;
  }

  export function by_who(who: string): Chat | undefined {
    return Main.chats.get(who);
  }

  // /media/<agent>/<name> and /image/<agent>/<name>: a file in that agent's
  // store, else in any agent's (that agent deleted, or the file is with the
  // agent whose memory has the link, #174), as a name is its file's hash;
  // without the agent (links from before 41): in any agent's (#169)
  export function stored(url: string): string | null {
    const m = /^\/(media|image)\/(?:([a-z0-9]{1,16})\/)?([^/]+)$/.exec(url);
    if (m === null) {
      return null;
    }
    const [, kind, id, name] = m;
    const chats = [...(id === undefined ? [] : [Main.chats.get(id) ?? []].flat()), ...Team.all().flatMap((a) => Main.chats.get(a.id) ?? [])];
    for (const chat of chats) {
      const file = kind === "media" ? Memory.media_file(chat.mem, name) : Memory.image_file(chat.mem, name);
      if (file !== null) {
        return file;
      }
    }
    return null;
  }

  export function media_in(text: string): Media[] {
    return Memory.media_in(text, Main.stored);
  }

  // an uploaded picture, kept in the agent's own store: /media/<id>/<name>
  export function own_picture(chat: Chat, picture: string): string {
    const name = /^\/media\/(?:[a-z0-9]{1,16}\/)?([^/]+)$/.exec(picture)?.[1];
    const file = name === undefined ? null : Main.stored(picture);
    if (name === undefined || file === null) {
      return picture;
    }
    Memory.media_keep(chat.mem, file, name);
    return "/media/" + chat.id + "/" + name;
  }

  export function chat_of(id: string | null): Chat {
    return (id === null ? undefined : Main.chats.get(id)) ?? Main.first();
  }

  export function keep_picks(): void {
    const providers = [...Main.chats.values()].flatMap((chat) => {
      const raw = chat.mem.pick === null ? undefined : (chat.mem.pick as Partial<Pick> & { vendor?: string });
      const provider = raw?.provider ?? raw?.vendor;
      return typeof provider === "string" ? [provider] : [];
    });
    config.config_keep([...new Set(providers)]);
  }

  export function focused(): boolean {
    return [...Main.socks].some((sock) => sock.data.host === null && Date.now() - sock.data.focused < ACTIVE_MS);
  }

  export function offer(): void {
    Main.chats.forEach((chat) => Chat.offer(chat));
  }

  let teamed: ReturnType<typeof setTimeout> | undefined;

  export function mates(): Mate[] {
    return Team.all().map((a) => {
      const chat = Main.chats.get(a.id);
      return {
        id       : a.id,
        name     : a.name,
        about    : a.about,
        picture  : a.picture,
        unread   : a.unread,
        last     : chat === undefined ? "" : Chat.last(chat),
        busy     : chat?.main.busy === true || (chat !== undefined && Chat.has_deferred_turn(chat)),
        archived : a.archived,
        parent   : a.parent,
        ord      : a.ord,
        temp     : a.temp !== 0,
      };
    });
  }

  // the chat list to every browser, once things settle
  export function team_soon(): void {
    if (teamed === undefined) {
      teamed = setTimeout(() => {
        teamed = undefined;
        const msg = { $: "team", agents: Main.mates() };
        Main.socks.forEach((sock) => sock.data.host === null && Chat.send(sock, msg));
      }, 100);
    }
  }

  export function attach(sock: Sock): void {
    const { tab, host, scratch, shell } = sock.data;
    if (host === null) {
      return;
    }
    const link = { send: (msg: object) => Chat.send(sock, msg), live: () => Main.socks.has(sock), scratch, shell };
    sock.data.device = Tools.attach(Main.tools, tab, host, sock.data.who, link, Owner.kept());
    Owner.device_seen(sock.data.device);
    void Main.scratch_sweep(sock.data.device);
    if (sock.data.device !== host) {
      Chat.send(sock, { $: "note", text: host + " was taken: the server calls this computer " + sock.data.device + "." });
    }
  }

  export function leave(sock: Sock, quit: boolean): void {
    sock.data.parts.clear();
    Main.socks.delete(sock);
    const left = Main.chats.get(sock.data.agent);
    if (left !== undefined) {
      left.socks.delete(sock);
      Chat.recording_drop(left, sock);
    }
    if (quit && sock.data.device !== null) {
      Tools.detach(Main.tools, sock.data.tab, sock.data.device);
    } else if (sock.data.device !== null) {
      Tools.lost(Main.tools, sock.data.tab, sock.data.device);
    }
  }

  // a device's acts go to the chat of the agent that ran them (else the
  // first active agent's); a browser's to the chat it was made in (else the
  // one it shows), or open another
  export function out_part(sock: Sock, msg: Record<string, unknown>): Record<string, unknown> | { error: string } | null {
    const [id, job, part, parts, data] = [text_of(msg.id), text_of(msg.job), msg.part, msg.parts, msg.data];
    if (id === "" || job === "" || typeof part !== "number" || typeof parts !== "number" || !Number.isInteger(part) || !Number.isInteger(parts) || parts < 1 || part < 0 || part >= parts || typeof data !== "string") {
      if (id !== "") {
        sock.data.parts.delete(id);
      }
      return { error: "bad out_part" };
    }
    let buf = sock.data.parts.get(id);
    if (buf === undefined) {
      buf = { job, parts, got: 0, chunks: new Array<string | undefined>(parts) };
      sock.data.parts.set(id, buf);
    } else if (buf.job !== job || buf.parts !== parts) {
      sock.data.parts.delete(id);
      return { error: "mismatched out_part" };
    }
    if (buf.chunks[part] === undefined) {
      buf.got += 1;
    }
    buf.chunks[part] = data;
    if (buf.got < buf.parts) {
      return null;
    }
    sock.data.parts.delete(id);
    try {
      const out: unknown = JSON.parse(Buffer.from(buf.chunks.join(""), "base64").toString("utf8"));
      return { $: "out", id, job, out };
    } catch (err) {
      return { error: err_why(err) };
    }
  }

  export function heard(sock: Sock, text: string): void {
    let msg: Record<string, unknown>;
    try {
      const got: unknown = JSON.parse(text);
      msg = rec(got) ? got : {};
    } catch (err) {
      return Chat.send(sock, { $: "ack", id: "", ...Chat.fail(err) });
    }
    if (sock.data.device !== null) {
      if (msg.$ === "out_part") {
        const assembled = Main.out_part(sock, msg);
        if (assembled === null) {
          return;
        }
        if ("error" in assembled) {
          return Chat.send(sock, { $: "ack", id: text_of(msg.id), error: assembled.error });
        }
        return void Chat.answer(Main.first(), sock, assembled);
      }
      const who = msg.$ === "done" ? text_of(msg.agent) : "";
      const chat = (who === "" ? undefined : Main.by_who(who)) ?? Main.first();
      return void Chat.answer(chat, sock, msg);
    }
    const shown = Main.chats.get(sock.data.agent);
    if (msg.$ === "open") {
      if (shown !== undefined) {
        shown.socks.delete(sock);
        Chat.recording_drop(shown, sock);
      }
      Chat.join(Main.chat_of(text_of(msg.agent)), sock, undefined, msg.warm === true);
      sock.data.active = 0;
      return Chat.send(sock, { $: "ack", id: text_of(msg.id) });
    }
    // the link may have left the chat an act was made in since (#178); what
    // the link would be sent of a chat, only its own
    const id = typeof msg.agent === "string" ? msg.agent : sock.data.agent;
    const chat = Main.chats.get(id);
    if (chat === undefined) {
      return Chat.send(sock, { $: "ack", id: text_of(msg.id), error: "No agent " + id + "." });
    }
    if (chat !== shown && (msg.$ === "zoom" || msg.$ === "entries")) {
      return Chat.send(sock, { $: "ack", id: text_of(msg.id) });
    }
    void Chat.answer(chat, sock, msg);
  }

  export function made(x: unknown): Answer & { agent?: Agent } {
    const fields = Team.fields(x, null);
    if (typeof fields === "string") {
      return { error: fields };
    }
    const made = Team.add(fields, { parent: null, temp: false, mcp: true, prepend: true });
    const chat = Chat.open(made.id, Main.tools);
    const agent = Team.set(made.id, { ...fields, picture: Main.own_picture(chat, fields.picture) }) ?? made;
    Main.chats.forEach((c) => Chat.change(c));
    Main.team_soon();
    return { agent };
  }

  export async function team(req: Request): Promise<Response> {
    if (req.method === "POST") {
      const out = Main.made(await req.json().catch(() => null));
      return Response.json(out, { status: out.error === undefined ? 200 : 400 });
    }
    const agents = Team.all().filter((a) => a.archived === 0 || a.temp === 0);
    return Response.json({ agents });
  }

  // /api/agents/<id>: edit; /archive, /restore, /move; DELETE: delete
  // (archived only); GET /api/agents/<id>/left: the folders a delete leaves
  export async function agent(req: Request, id: string, what: string): Promise<Response> {
    const chat = Main.chats.get(id);
    const agent = Team.get(id);
    const out = (body: Answer & object) => Response.json(body, { status: body.error === undefined ? 200 : 400 });
    if (chat === undefined || agent === null) {
      return out({ error: "No agent " + id + "." });
    }
    if (req.method === "GET" && what === "left") {
      return Response.json({ left: Main.left(chat) });
    }
    if (req.method === "DELETE" && what === "") {
      return out(await Main.forget(chat));
    }
    if (req.method !== "POST") {
      return new Response("an agent is edited with a POST", { status: 405 });
    }
    if (what === "archive" || what === "restore") {
      const on = what === "archive";
      if (on) {
        if (chat.closing) {
          return out({ error: Chat.name(chat) + " is already being archived." });
        }
        if (agent.temp === 0 && Team.active().filter((a) => a.temp === 0).length <= 1) {
          return out({ error: Chat.name(chat) + " is the last active agent, so it can't be archived." });
        }
        chat.closing = true;
        try {
          Chat.timers_abort(chat);
          if (agent.temp !== 0) {
            const { ended, report_failed } = await Chat.stop_turn(chat, agent, "Archived.", false);
            if (report_failed) {
              return out({ error: "Could not deliver report for " + agent.name + " (" + agent.id + ")." });
            }
            if (!Chat.archived(chat)) {
              const ans = Main.shelve(chat, true);
              if (ans.error !== undefined) {
                return out(ans);
              }
            }
            const left = await Chat.halt_jobs(chat);
            if (!ended || left.length > 0) {
              const runs = left.length === 0 ? "" : " Still running: " + left.join("; ") + ".";
              return out({ error: (ended ? "Archived " + agent.name + " (" + agent.id + ")." : "Archived " + agent.name + " (" + agent.id + "); its turn hasn't ended yet.") + runs });
            }
            return out({});
          }
          if (chat.main.busy || chat.resume !== null || Chat.has_deferred_turn(chat) || Tools.bg(chat.tools, (a) => a === chat.who).length > 0) {
            const stopped = await Chat.stop_descendant(chat, agent, "Archived.");
            if (stopped.fail) {
              return out({ error: stopped.text });
            }
          }
          if (Chat.archived(chat)) {
            return out({});
          }
          return out(Main.shelve(chat, true));
        } finally {
          chat.closing = false;
          if (!Chat.archived(chat)) {
            Chat.timed(chat);
          }
        }
      }
      return out(Main.shelve(chat, false));
    }
    if (what === "move") {
      if (chat.closing) {
        return out({ error: Chat.name(chat) + " is being archived." });
      }
      const x: unknown = await req.json().catch(() => null);
      if (!rec(x) || !Object.hasOwn(x, "parent")) {
        return out({ error: "Request body must be a JSON object with a parent field (agent id or null)." });
      }
      const raw_parent = x.parent;
      if (raw_parent !== null && (typeof raw_parent !== "string" || raw_parent.trim() === "")) {
        return out({ error: "parent must be an agent id or null." });
      }
      const parent = raw_parent;
      if (parent !== null && Main.chats.get(parent)?.closing === true) {
        return out({ error: "Target manager is being archived." });
      }
      const raw_index = x.index;
      if (raw_index !== undefined && (typeof raw_index !== "number" || !Number.isInteger(raw_index) || raw_index < 0)) {
        return out({ error: "index must be a non-negative integer." });
      }
      const err = Team.move(id, parent, raw_index);
      if (err !== null) {
        return out({ error: err });
      }
      Main.chats.forEach((c) => Chat.change(c));
      Main.team_soon();
      return out({});
    }
    if (agent.temp !== 0) {
      return out({ error: "Temporary agents can't be edited." });
    }
    const x: unknown = await req.json().catch(() => null);
    const fields = Team.fields(x, id);
    if (typeof fields === "string") {
      return out({ error: fields });
    }
    Team.set(id, { ...fields, picture: Main.own_picture(chat, fields.picture) });
    Main.chats.forEach((c) => Chat.change(c));
    Main.team_soon();
    return out({});
  }

  export function shelve(chat: Chat, on: boolean): Answer {
    const err = Team.archive(chat.id, on);
    if (err !== null) {
      return { error: err };
    }
    if (on) {
      if ((Team.get(chat.id)?.temp ?? 0) !== 0) {
        Memory.quiesce(chat.mem);
      }
      Chat.timers_abort(chat);
      Agy.drop_chat(chat.id);
    } else if (chat.cut === null) {
      Chat.resume_main(chat, chat.mem.held.splice(0));
      Chat.timed(chat);
      Tools.live_devices(Main.tools).forEach((device) => Chat.fire_pending(chat, device));
    }
    Main.chats.forEach((c) => Chat.change(c));
    Main.team_soon();
    return {};
  }

  // the scratch folders a delete can't reach: on devices not open now
  export function left(chat: Chat): string[] {
    return [...Main.tools.devices].filter(([, d]) => ![...d.terms.values()].some((t) => t.live())).map(([name, d]) => name + ": " + ([...d.terms.values()][0]?.scratch ?? "~/.ki/scratch") + "/" + chat.who);
  }

  export async function prune_chat(chat: Chat): Promise<void> {
    Chat.stop(chat, null);
    Chat.timers_abort(chat);
    Agy.drop_chat(chat.id);
    if (chat.draft_save !== null) {
      clearTimeout(chat.draft_save);
      chat.draft_save = null;
    }
    chat.recording.clear();
    Main.chats.delete(chat.id);
    Tools.unseat(Main.tools, chat.who);
    Team.drop(chat.id);
    Senders.drop_agent(chat.id);
    chat.socks.forEach((sock) => Chat.join(Main.first(), sock, chat.id));
    Main.enqueue_drops(chat.who, chat.mem.dropped);
    await Promise.all([chat.main.going, chat.writes]);
    Memory.stop(chat.mem);
    fs.rmSync(chat.mem.dir, { recursive: true, force: true });
    void Main.drain_drops(null);
  }

  export async function forget(chat: Chat): Promise<Answer> {
    if (!Chat.archived(chat)) {
      return { error: "Archive " + Chat.name(chat) + " before deleting it." };
    }
    if (chat.main.busy) {
      return { error: Chat.name(chat) + " is still finishing a turn: delete it once that ends." };
    }
    const temps = Team.archived_temps_under(chat.id);
    await Main.prune_chat(chat);
    for (const t of temps) {
      const tc = Main.chats.get(t.id);
      if (tc !== undefined) {
        await Main.prune_chat(tc);
      } else {
        Main.enqueue_drops(t.id, []);
        Team.drop(t.id);
        fs.rmSync(AGENTS + "/" + t.id, { recursive: true, force: true });
      }
    }
    void Main.drain_drops(null);
    Main.team_soon();
    return {};
  }

  export async function lock(): Promise<void> {
    fs.mkdirSync(config.DIR, { recursive: true });
    while (WIN) {
      try {
        fs.writeFileSync(LOCK_PID, String(process.pid), { flag: "wx" });
        setInterval(() => {
          try {
            fs.utimesSync(LOCK_PID, new Date(), new Date());
          } catch {}
        }, LOCK_BEAT).unref();
        process.on("exit", () => fs.rmSync(LOCK_PID, { force: true }));
        return;
      } catch (err) {
        if (err_code(err) !== "EEXIST") {
          throw err;
        }
      }
      if (!Main.locked()) {
        fs.rmSync(LOCK_PID, { force: true });
        continue;
      }
      await Bun.sleep(1000);
    }
    while (true) {
      try {
        Bun.listen({ unix: LOCK, socket: { data() {} } });
        return;
      } catch (err) {
        if (err_code(err) !== "EADDRINUSE") {
          throw err;
        }
      }
      const live = await new Promise<boolean>((done) => {
        const sock = net.connect(LOCK);
        sock.on("connect", () => sock.on("close", () => done(true)));
        sock.on("error", () => done(false));
      });
      if (!live) {
        fs.rmSync(LOCK, { force: true });
      }
    }
  }

  export function locked(): boolean {
    try {
      const text = fs.readFileSync(LOCK_PID, "utf8");
      if (Date.now() - fs.statSync(LOCK_PID).mtimeMs > LOCK_DEAD || text === String(process.pid)) {
        return false;
      }
      if (text !== "") {
        process.kill(Number(text), 0);
      }
      return true;
    } catch (err) {
      return err_code(err) === "EPERM";
    }
  }

  export function file(pathname: string, req: Request): Response {
    const file = WEB[pathname];
    if (file === undefined) {
      return new Response("not found", { status: 404 });
    }
    if (!HASHED_INTO_BUILD.includes(file)) {
      return new Response(Bun.file(file), pathname.startsWith("/heads/") ? { headers: { "cache-control": "public, max-age=86400" } } : undefined);
    }
    // the page also names the first agent in the list, so a page cached for another goes
    const first = file === PAGE ? Team.first().id : "";
    if (file === PAGE && req.headers.get("sec-fetch-mode") === "navigate") {
      return Main.navigated(req, first);
    }
    const headers = new Headers({ "cache-control": "no-cache", etag: `"${BUILD}${first === "" ? "" : "-" + first}"` });
    if (req.headers.get("if-none-match") === headers.get("etag")) {
      return new Response(null, { status: 304, headers });
    }
    const made = file === PAGE ? INDEX.replace("<html ", `<html data-first="${first}" `) : STAMPED_WITH_BUILD.get(file) ?? null;
    if (made === null) {
      return new Response(Bun.file(file), { headers });
    }
    headers.set("content-type", file === PAGE ? "text/html;charset=utf-8" : "text/javascript;charset=utf-8");
    return new Response(made, { headers });
  }

  // a page the browser opens itself, not one the service worker keeps,
  // says whether it is signed in, and brings its chat's first messages
  // (#185): /a/<id>'s, the tree's, else the first agent's
  export function opening_put(who: string, agent: string, cache: AgentCache): string {
    const now = Date.now();
    for (const [k, item] of Main.openings) {
      if (now - item.at > OPENING_TTL || Main.openings.size >= OPENINGS_MAX) {
        Main.openings.delete(k);
      }
    }
    const seed = crypto.randomUUID();
    Main.openings.set(seed, { who, agent, cache, at: now });
    return seed;
  }

  export function opening_take(seed: string | null, who: string, agent: string): OpeningSeed | null {
    if (seed === null || seed === "") {
      return null;
    }
    const item = Main.openings.get(seed);
    Main.openings.delete(seed);
    if (item === undefined || item.who !== who || item.agent !== agent || Date.now() - item.at > OPENING_TTL) {
      return null;
    }
    return item;
  }

  export function navigated(req: Request, first: string): Response {
    const url = new URL(req.url);
    const signed = Owner.is(req);
    const id = /^\/a\/([a-z0-9]{1,16})/.exec(url.pathname)?.[1] ?? (url.pathname === "/tree" ? url.searchParams.get("a") : null);
    let seed = "";
    let opening_json = "";
    if (signed) {
      const target = Main.chat_of(id);
      const out = Chat.opening(target);
      opening_json = out.json;
      seed = Main.opening_put(Owner.hash(Owner.token(req)), target.id, out.cache);
    }
    const page = INDEX.replace("<html ", `<html data-first="${first}" data-signed="${signed ? "in" : "out"}"${seed === "" ? "" : ` data-seed="${seed}"`} `);
    const made = signed ? page.replace("</body>", () => `<script type="application/json" id="opening">${opening_json}</script>\n</body>`) : page;
    return new Response(made, { headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-store" } });
  }

  export async function page(p: string, req: Request): Promise<Response> {
    const chat = Main.chat_of(new URL(req.url).searchParams.get("agent"));
    const mem = chat.mem;
    switch (p) {
      case "/api/tree": {
        const q = new URL(req.url).searchParams.get("get");
        if (q === null) {
          return Response.json(Memory.meta(mem));
        }
        const get = q.split(",").slice(0, 200);
        return Response.json(get.map((key) => Memory.card(mem, ...(key.split(".").map(Number) as [number, number]))));
      }
      case "/api/act": {
        const refused = Main.post_only(req);
        if (refused !== null) {
          return refused;
        }
        const msg = { ...Object.fromEntries(new URL(req.url).searchParams), req };
        // not another agent's chat for one that is gone (#178)
        const asked = new URL(req.url).searchParams.get("agent");
        if (asked !== null && asked !== chat.id) {
          return Response.json({ error: "No agent " + asked + "." }, { status: 404 });
        }
        const out = await Chat.apply(chat, msg, "");
        return Response.json(out, { status: out.status ?? (out.error === undefined ? 200 : 400) });
      }
      case "/api/imported": {
        return Response.json(Chat.done(chat));
      }
      case "/api/agents": {
        return await Main.team(req);
      }
    }
    const one = /^\/api\/agents\/([a-z0-9]{1,16})(?:\/(archive|restore|left|move))?$/.exec(p);
    if (one !== null) {
      return await Main.agent(req, one[1], one[2] ?? "");
    }
    if (p === "/api/senders") {
      return await Main.senders(req, null);
    }
    const sender_one = /^\/api\/senders\/(s[a-z0-9]{7})$/.exec(p);
    if (sender_one !== null) {
      return await Main.senders(req, sender_one[1]);
    }
    if (p === "/api/peers/test") {
      return await Main.peer_test(req);
    }
    if (p === "/api/peers") {
      return await Main.peers(req, null);
    }
    const peer_one = /^\/api\/peers\/(r[a-z0-9]{7})$/.exec(p);
    if (peer_one !== null) {
      return await Main.peers(req, peer_one[1]);
    }
    if (p === "/api/providers/test") {
      return await Main.provider_test(req);
    }
    if (p === "/api/providers") {
      return await Main.providers(req, null);
    }
    const prov_models = /^\/api\/providers\/([a-z0-9][a-z0-9_-]{0,39})\/models$/.exec(p);
    if (prov_models !== null) {
      return await Main.provider_models(req, prov_models[1]);
    }
    const prov_one = /^\/api\/providers\/([a-z0-9][a-z0-9_-]{0,39})$/.exec(p);
    if (prov_one !== null) {
      return await Main.providers(req, prov_one[1]);
    }
    switch (p) {
      case "/api/settings": {
        return await Main.settings(req);
      }
      case "/api/tts": {
        return await Main.tts(req);
      }
      case "/api/media": {
        if (req.method === "GET") {
          const raw = new URL(req.url).searchParams.get("url") ?? "";
          const parsed = media_url(raw);
          if (parsed === null) {
            return Response.json({ error: "Invalid media URL: " + raw }, { status: 400 });
          }
          const file = Main.stored(parsed.path);
          if (file === null) {
            return Response.json({ error: "Media file not found." }, { status: 404 });
          }
          return new Response(Bun.file(file), {
            headers: {
              "content-type": "application/octet-stream",
              "x-content-type-options": "nosniff",
              "cache-control": "private, max-age=31536000, immutable",
            },
          });
        }
        if (req.method !== "POST" || req.body === null) {
          return new Response("a file is posted or fetched", { status: 405 });
        }
        // a device's upload names the agent it is for (#169)
        const q = new URL(req.url).searchParams;
        const who = q.get("who");
        const to = (who === null ? undefined : Main.by_who(who)) ?? chat;
        const file = q.get("name") ?? "";
        const size = req.headers.get("content-length");
        const room = Main.room(file, size === null ? null : Number(size));
        const out = typeof room === "string" ? { error: room } : await Memory.media_add(to.mem, req.body, file, room);
        if ("error" in out) {
          return Response.json(out, { status: 400 });
        }
        const ext = out.name.slice(out.name.lastIndexOf(".") + 1);
        const clean = media_name(file);
        const suffix = !MEDIA.has(ext) && clean !== "" ? "?name=" + media_query_name(clean) : "";
        const saved = Memory.media_file(to.mem, out.name);
        const dims = saved === null ? null : media_dims(saved);
        return Response.json({ ...out, url: "/media/" + to.id + "/" + out.name + suffix, ...(dims === null ? {} : { w: dims[0], h: dims[1] }) });
      }
      case "/api/view": {
        if (req.method !== "POST" || req.body === null) {
          return new Response("a file is posted", { status: 405 });
        }
        const q = new URL(req.url).searchParams;
        const file = q.get("name") ?? "";
        const size = req.headers.get("content-length");
        const room = Main.room(file, size === null ? null : Number(size), null);
        const out = typeof room === "string" ? { error: room } : await Tools.view_save(q.get("token") ?? "", req.body, file, q.get("type") ?? "", q.get("kind") ?? "", q.get("ext") ?? "", room);
        return Response.json(out, { status: "error" in out ? 400 : 200 });
      }
    }
    if (p.startsWith("/media/")) {
      return Main.media(Main.stored(p), req);
    }
    const file = Main.stored(p);
    const keep = { "cache-control": "private, max-age=31536000, immutable" };
    return file === null ? new Response("not found", { status: 404 }) : new Response(Bun.file(file), { headers: keep });
  }

  export function room(file: string, size: number | null, max: number | null = config.MEDIA_MAX): Room | string {
    const free = () => {
      const disk = fs.statfsSync(config.DIR);
      return disk.bavail * disk.bsize - SPARE - held;
    };
    const cap = max === null ? "" : file + " is over the media store's " + Math.round(max / 2 ** 20) + " MB (config media_mb).";
    if (size !== null && !(size >= 0)) {
      return "An upload says no size it can have.";
    }
    if (max !== null && size !== null && size > max) {
      return cap;
    }
    if (size !== null && size > free()) {
      return FULL;
    }
    let [mine, got] = [size ?? 0, 0];
    held += mine;
    return {
      take(n) {
        const lim = size ?? max;
        if (lim !== null && got + n > lim) {
          return size === null ? cap : file + " is longer than its upload said.";
        }
        if (size === null && n > free()) {
          return FULL;
        }
        held += size === null ? n : 0;
        mine += size === null ? n : 0;
        got += n;
        return null;
      },
      wrote(n) {
        held -= n;
        mine -= n;
      },
      end() {
        held -= mine;
        mine = 0;
      },
    };
  }

  export function disposition(name: string): string {
    const ascii = name.replace(/["\\\r\n]/g, "_").replace(/[^\x20-\x7e]/g, "_");
    return `attachment; filename="${ascii}"; filename*=UTF-8''${media_query_name(name)}`;
  }

  export function media(file: string | null, req: Request): Response {
    if (file === null) {
      return new Response("not found", { status: 404 });
    }
    const type = MEDIA.get(file.split(".").pop() ?? "");
    const size = fs.statSync(file).size;
    const headers: Record<string, string> = { "content-type": type ?? "application/octet-stream", "cache-control": "private, max-age=31536000, immutable", "x-content-type-options": "nosniff" };
    if (type === undefined) {
      const named = media_name(new URL(req.url).searchParams.get("name") ?? "");
      headers["content-disposition"] = named === "" ? "attachment" : Main.disposition(named);
      headers["content-security-policy"] = "default-src 'none'; sandbox";
    }
    if (type === "image/svg+xml") {
      headers["content-security-policy"] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
    }
    if (type === "model/gltf-binary" || type === "model/stl") {
      headers["content-security-policy"] = "default-src 'none'; sandbox";
    }
    if (type === "text/html") {
      headers["cache-control"] = "private, no-cache";
      headers["content-security-policy"] = PAGE_CSP;
      return new Response(stream_after(new TextEncoder().encode(PAGE_BASE), Bun.file(file).stream()), { headers });
    }
    headers["accept-ranges"] = "bytes";
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range") ?? "");
    if (range === null || range[1] + range[2] === "") {
      return new Response(Bun.file(file), { headers });
    }
    const [a, b] = range[1] === "" ? [Math.max(0, size - Number(range[2])), size - 1] : [Number(range[1]), Math.min(size - 1, range[2] === "" ? Infinity : Number(range[2]))];
    if (a > b) {
      return new Response(null, { status: 416, headers: { ...headers, "content-range": "bytes */" + size } });
    }
    return new Response(Bun.file(file).slice(a, b + 1), { status: 206, headers: { ...headers, "content-range": "bytes " + a + "-" + b + "/" + size } });
  }

  export async function http(req: Request, server: Bun.Server<Sock["data"]>): Promise<Response | undefined> {
    const p = new URL(req.url).pathname;
    if (p === "/api/ping") {
      return await Main.ping(req);
    }
    if (p.startsWith("/api/message/")) {
      return await Main.inbound(req, p.slice("/api/message/".length));
    }
    const away = /^(cross|same)-site$/.test(req.headers.get("sec-fetch-site") ?? "");
    if (away && (req.method !== "GET" || p.startsWith("/api/") || p === "/ws")) {
      return new Response("not from another site", { status: 403 });
    }
    try {
      const own = await Owner.http(req);
      if (own !== null) {
        return own;
      }
      if (!OWN.includes(p) && !p.startsWith("/image/") && !p.startsWith("/media/") && !p.startsWith("/api/")) {
        return Main.file(AGENT_PAGE.test(p) ? "/" : p, req);
      }
      if (!Owner.is(req)) {
        return new Response("sign in first", { status: 401 });
      }
      if (p === "/ws") {
        const q    = new URL(req.url).searchParams;
        const who  = Owner.hash(Owner.token(req));
        const data = { who, tab: q.get("tab") ?? "", wire: q.get("wire"), host: q.get("device"), scratch: q.get("scratch") ?? "~/.ki/scratch", shell: q.get("shell") === "PowerShell" ? "PowerShell" : null, device: null, seen: new Set<string>(), nodes: new Map<string, string>(), notes: new Map<number, Aside[]>(), caches: new Map<string, AgentCache>(), dims: new Set<string>(), seed: q.get("seed"), parts: new Map<string, OutParts>(), active: 0, focused: 0, agent: Main.chat_of(q.get("agent")).id };
        return server.upgrade(req, { data }) ? undefined : new Response("upgrade failed", { status: 400 });
      }
      return await Main.page(p, req);
    } catch (err) {
      return Response.json({ error: err_why(err) }, { status: 500 });
    }
  }

  export function post_only(req: Request): Response | null {
    return req.method === "POST" ? null : new Response("an act is a POST", { status: 405 });
  }

  export function event(what: string, run: () => void, fail: () => void = () => {}): void {
    try {
      run();
    } catch (err) {
      console.error("ki: " + what + " failed: " + err_stack(err));
      fail();
    }
  }

  export async function start(port: number): Promise<void> {
    Reap.start();
    await Main.lock();
    Tools.sweep_views();
    const older = config.config_older();
    if (older !== null) {
      throw new Error(older);
    }
    if (!fs.existsSync(AGENTS)) {
      fs.writeFileSync(config.LAYOUT, config.LAYOUT_NOW + "\n");
    }
    fs.writeFileSync(PID, String(process.pid));
    Owner.open();
    const hello = Team.open();
    Push.keys();
    Main.tools = Tools.serve({
      note    : (text) => Chat.note(Main.first(), text),
      change  : () => Main.chats.forEach((chat) => Chat.change(chat)),
      devices : (names) => Main.devices_changed(names),
      online  : (device) => Main.device_online(device),
      off     : () => config.MCP_OFF,
    });

    const expected = Main.load_devices();
    Team.all().forEach((agent) => Chat.open(agent.id, Main.tools, agent.id === hello, true));
    Chat.copies();
    Main.watch();
    setInterval(() => void Main.scratch_sweep(null), SCRATCH_SWEEP).unref();
    void Peers.refresh_all().catch(() => {});
    setInterval(() => void Peers.refresh_all().catch(() => {}), PEERS_REFRESH).unref();
    for (const ap of config.API_PROVIDERS) {
      if (ap.enabled && (config.is_openrouter_provider(ap.id) || ap.models.length > 0)) {
        const gen = config.provider_gen(ap.id);
        const key = config.provider_key(ap.id);
        void Catalog.provider(ap.url, key).then((got) => {
          if (config.config_provider_models(ap.id, got, gen)) {
            Main.offer();
          }
        }, (err: unknown) => console.error("ki: " + ap.name + " models: " + err_redact(err_why(err), [key])));
      }
    }
    process.on("unhandledRejection", Main.unowned);
    Main.server = Bun.serve<Sock["data"]>({
      port               : port,
      hostname           : "127.0.0.1",
      idleTimeout        : 0,
      maxRequestBodySize : Infinity,
      fetch              : Main.http,
      websocket          : {
        maxPayloadLength         : FRAME,
        backpressureLimit        : BUFFER,
        closeOnBackpressureLimit : true,
        idleTimeout              : PING / 1000,
        open(ws: Sock) {
          Main.event("a socket", () => {
            if (ws.data.wire !== String(WIRE)) {
              ws.send(JSON.stringify({ $: "error", text: "This page or ki is older than the server: reload or reopen it (`ki update` for the latest).", build: BUILD, wire: WIRE }));
              return;
            }
            Main.socks.add(ws);
            if (ws.data.host === null) {
              const target = Main.chat_of(ws.data.agent);
              const seeded = Main.opening_take(ws.data.seed, ws.data.who, target.id);
              ws.data.seed = null;
              if (seeded !== null) {
                ws.data.caches.set(target.id, seeded.cache);
              }
              Chat.send(ws, { $: "team", agents: Main.mates() });
              Chat.join(target, ws, undefined, seeded !== null);
            } else {
              Main.attach(ws);
            }
          }, () => ws.close(1011));
        },
        message(ws: Sock, data) {
          const text = String(data);
          if (text === TICK) {
            ws.send(TICK);
            return;
          }
          if (text === ACTIVE || text === FOCUSED || text === IDLE) {
            if (ws.data.host !== null) {
              return;
            }
            const now = Date.now();
            ws.data.focused = text === IDLE ? 0 : now;
            ws.data.active = text === ACTIVE ? now : 0;
            const chat = Main.chats.get(ws.data.agent);
            if (text === ACTIVE && chat !== undefined && chat.socks.has(ws)) {
              Chat.opened(chat);
            }
          } else if (Main.socks.has(ws)) {
            Main.heard(ws, text);
          }
        },
        close(ws: Sock, code) {
          Main.event("a socket", () => Main.leave(ws, code === QUIT));
        },
      },
    });
    setInterval(() => {
      const kept = Owner.kept();
      Tools.prune(Main.tools, kept);
      Main.socks.forEach((sock) => {
        if (kept.has(sock.data.who)) {
          sock.send(TICK);
          return;
        }
        Main.leave(sock, true);
        sock.close(QUIT, "signed out");
      });
      Main.follow();
    }, PING / 2);
    for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
      process.on(sig, () => process.exit(0));
    }
    process.on("exit", () => {
      fs.rmSync(PID, { force: true });
      Main.chats.forEach((chat) => {
        // a call cut by the restart is logged, with no result, and what
        // waited for it after it (#188)
        try {
          Chat.flush(chat, chat.main);
          chat.main.later.splice(0).forEach((l) => l.step());
        } catch (err) {
          console.error("ki: " + err_stack(err));
        }
        Chat.draft_flush(chat);
        Run.stop(chat.main, null);
        Memory.stop(chat.mem);
      });
      Agy.close_all();
    });
    console.log("ki: serving on port " + port + " (127.0.0.1), data in " + config.DIR);
    Service.ready("serve");
    const pending = [...Main.chats.values()].some((c) => Chat.has_resume(c, c.cut ?? []));
    if (expected.size === 0 || !pending) {
      Main.resume_chats();
      void Main.scratch_sweep(null);
    } else {
      resuming = Main.devices_begin(expected).then(() => {
        Main.resume_chats();
        resuming = null;
        void Main.scratch_sweep(null);
      });
    }
    for (const note of [config.MCP_ENV_NOTE, config.MCP_FILE_STARTUP_NOTE]) {
      if (note !== null) {
        console.error("ki: " + note);
      }
    }
  }

  export async function read_limited(req: Request, max: number, ms = INBOUND_TIMEOUT): Promise<{ text: string } | { err: "large" | "timeout" }> {
    const len = req.headers.get("content-length");
    if (len !== null && Number(len) > max) {
      return { err: "large" };
    }
    if (req.body === null) {
      return { text: "" };
    }
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let expired = false;
    let wake_timeout = () => {};
    const timed_out = new Promise<"timeout">((ok) => {
      wake_timeout = () => ok("timeout");
    });
    const timer = setTimeout(() => {
      expired = true;
      wake_timeout();
      void reader.cancel().catch(() => {});
    }, ms);
    try {
      while (true) {
        const got = await Promise.race([reader.read(), timed_out]);
        if (got === "timeout" || expired) {
          return { err: "timeout" };
        }
        if (got.done) {
          break;
        }
        total += got.value.byteLength;
        if (total > max) {
          await reader.cancel().catch(() => {});
          return { err: "large" };
        }
        chunks.push(got.value);
      }
    } catch {
      return expired ? { err: "timeout" } : { text: "" };
    } finally {
      clearTimeout(timer);
      reader.releaseLock();
    }
    return { text: Buffer.concat(chunks, total).toString("utf8") };
  }

  export function sender_auth(req: Request): { sender: Sender; token: string } | { status: 401 | 429; error: string } {
    const q = new URL(req.url).searchParams;
    if (["token", "access_token", "key", "auth", "bearer", "authorization"].some((k) => q.has(k))) {
      return { status: 401, error: "Tokens in URL query strings are not accepted; use Authorization: Bearer." };
    }
    const auth = req.headers.get("authorization") ?? "";
    const m = /^Bearer\s+(\S+)$/i.exec(auth.trim());
    const token = m === null ? null : m[1];
    const sender = token === null ? null : Senders.auth(token);
    if (sender === null || token === null) {
      return { status: 401, error: "Unauthorized." };
    }
    if (!Senders.rate_ok(sender.id)) {
      return { status: 429, error: "Rate limit exceeded." };
    }
    return { sender, token };
  }

  export async function ping(req: Request): Promise<Response> {
    const fresh = { "cache-control": "no-store" };
    if (req.method !== "GET") {
      return new Response("method not allowed", { status: 405 });
    }
    const checked = Main.sender_auth(req);
    if ("error" in checked) {
      return Response.json({ error: checked.error }, { status: checked.status, headers: fresh });
    }
    if (Main.resuming !== null) {
      await Main.resuming;
    }
    const cur_sender = Senders.auth(checked.token);
    if (cur_sender === null) {
      return Response.json({ error: "Unauthorized." }, { status: 401, headers: fresh });
    }
    const allowed = new Set(cur_sender.agents);
    const agents: RemoteAgent[] = [];
    let skipped = 0;
    const walk = (parent: string | null, depth: number, seen: Set<string>): void => {
      for (const a of Team.children(parent)) {
        if (seen.has(a.id)) {
          continue;
        }
        seen.add(a.id);
        const chat = Main.chats.get(a.id);
        if (a.temp === 0 && allowed.has(a.id) && chat !== undefined && !Chat.archived(chat) && !chat.closing) {
          if (Team.peer_name_ok(a.name)) {
            agents.push({ name: a.name, about: a.about, depth });
            walk(a.id, depth + 1, seen);
          } else {
            skipped++;
            walk(a.id, depth, seen);
          }
        } else {
          walk(a.id, depth, seen);
        }
      }
    };
    walk(null, 0, new Set());
    return Response.json(skipped > 0 ? { ok: true, agents, skipped } : { ok: true, agents }, { headers: fresh });
  }

  export async function inbound(req: Request, raw_target: string): Promise<Response> {
    if (req.method !== "POST") {
      return new Response("method not allowed", { status: 405 });
    }
    const checked = Main.sender_auth(req);
    if ("error" in checked) {
      return Response.json({ error: checked.error }, { status: checked.status });
    }
    const { token } = checked;
    let target: string;
    try {
      target = raw_target.includes("/") ? "" : decodeURIComponent(raw_target).trim();
    } catch {
      target = "";
    }
    if (Main.resuming !== null) {
      await Main.resuming;
    }
    const check_access = () => {
      const cur_sender = Senders.auth(token);
      if (cur_sender === null) {
        return { status: 401 as const, error: "Unauthorized." };
      }
      const cur_agent = target === "" ? null : Team.resolve(target, false);
      const cur_chat = cur_agent !== null && cur_agent.temp === 0 && cur_sender.agents.includes(cur_agent.id) ? Main.chats.get(cur_agent.id) : undefined;
      if (cur_chat === undefined || Chat.archived(cur_chat) || cur_chat.closing) {
        return { status: 404 as const, error: "Not found." };
      }
      return { sender: cur_sender, chat: cur_chat };
    };
    const first_check = check_access();
    if ("error" in first_check) {
      return Response.json({ error: first_check.error }, { status: first_check.status });
    }
    const read = await Main.read_limited(req, INBOUND_MAX);
    if ("err" in read) {
      return Response.json(
        { error: read.err === "large" ? "Message too long." : "Request body timed out." },
        { status: read.err === "large" ? 413 : 408 },
      );
    }
    const raw = read.text;
    const ctype = (req.headers.get("content-type") ?? "").toLowerCase().split(";")[0].trim();
    let text: string;
    let from = "";
    let hop = 1;
    if (ctype === "application/json") {
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        return Response.json({ error: "Invalid JSON." }, { status: 400 });
      }
      if (!rec(body)) {
        return Response.json({ error: "JSON body must be an object." }, { status: 400 });
      }
      if (typeof body.text !== "string" || body.text.trim() === "") {
        return Response.json({ error: "text must be a non-empty string." }, { status: 400 });
      }
      text = body.text;
      if (body.from !== undefined && body.from !== null && body.from !== "") {
        if (typeof body.from !== "string" || !Team.peer_name_ok(body.from)) {
          return Response.json({ error: "from must be a plain agent name with no @, /, or whitespace." }, { status: 400 });
        }
        from = body.from;
      }
      if (body.hop !== undefined && body.hop !== null) {
        if (typeof body.hop !== "number" || !Number.isInteger(body.hop) || body.hop < 0) {
          return Response.json({ error: "hop must be a non-negative integer." }, { status: 400 });
        }
        hop = Math.max(body.hop, 1);
      }
    } else {
      if (raw.trim() === "") {
        return Response.json({ error: "Empty message." }, { status: 400 });
      }
      text = raw;
    }
    if (hop > config.HOPS) {
      return Response.json({ error: "Hop limit reached." }, { status: 400 });
    }
    if (Chat.full()) {
      return Response.json({ error: FULL }, { status: 507 });
    }
    const final_check = check_access();
    if ("error" in final_check) {
      return Response.json({ error: final_check.error }, { status: final_check.status });
    }
    const label = from === "" ? "[Sender " + final_check.sender.name + "]" : "[Sender " + from + "@" + final_check.sender.name + "]";
    const why = await Run.take(final_check.chat.main, { kind: "work", text: label + "\n" + text, images: [], hop });
    if (why !== null) {
      return Response.json({ error: why }, { status: 500 });
    }
    Senders.touch(final_check.sender.id);
    return Response.json({ ok: true }, { status: 202 });
  }

  export async function senders(req: Request, id: string | null): Promise<Response> {
    const fresh = { "cache-control": "no-store" };
    if (id === null) {
      if (req.method === "GET") {
        return Response.json({ senders: Senders.list() }, { headers: fresh });
      }
      if (req.method !== "POST") {
        return new Response("senders are listed or created", { status: 405 });
      }
      const out = Senders.create(await req.json().catch(() => null));
      if (typeof out === "string") {
        return Response.json({ error: out }, { status: 400, headers: fresh });
      }
      return Response.json(out, { status: 201, headers: fresh });
    }
    if (req.method !== "DELETE") {
      return new Response("a sender is revoked with DELETE", { status: 405 });
    }
    return Senders.remove(id)
      ? Response.json({ ok: true }, { headers: fresh })
      : Response.json({ error: "No sender " + id + "." }, { status: 404, headers: fresh });
  }

  export async function peer_test(req: Request): Promise<Response> {
    const fresh = { "cache-control": "no-store" };
    if (req.method !== "POST") {
      return new Response("peers are tested with POST", { status: 405 });
    }
    const body: unknown = await req.json().catch(() => null);
    if (!rec(body)) {
      return Response.json({ ok: false, error: "Invalid request body." }, { status: 400, headers: fresh });
    }
    const raw_id = get(body, "id");
    let existing = null;
    if (raw_id !== undefined && raw_id !== null && raw_id !== "") {
      if (typeof raw_id !== "string") {
        return Response.json({ ok: false, error: "Invalid peer id." }, { status: 400, headers: fresh });
      }
      existing = Peers.by_id(raw_id);
      if (existing === null) {
        return Response.json({ ok: false, error: "No peer " + raw_id + "." }, { status: 404, headers: fresh });
      }
    }
    const url = Peers.url_ok(get(body, "url"));
    if (url === null) {
      return Response.json({ ok: false, error: Peers.URL_ERR }, { status: 400, headers: fresh });
    }
    const raw_token = get(body, "token");
    const blank_token = raw_token === undefined || raw_token === null || raw_token === "";
    if (blank_token && existing !== null && !Peers.same_origin(existing.url, url)) {
      return Response.json({ ok: false, error: "Enter the API key for the new server URL." }, { status: 400, headers: fresh });
    }
    const token = blank_token
      ? (existing === null ? null : existing.token)
      : Peers.token_ok(raw_token);
    if (token === null) {
      return Response.json({ ok: false, error: blank_token ? "A peer needs a token." : "Invalid peer token." }, { status: 400, headers: fresh });
    }
    const res = await Peers.probe(existing === null ? null : existing.id, url, token);
    if (!res.ok) {
      return Response.json({ ok: false, error: res.error }, { headers: fresh });
    }
    return Response.json(res.skipped > 0 ? { ok: true, agents: res.agents, skipped: res.skipped } : { ok: true, agents: res.agents }, { headers: fresh });
  }

  export async function peers(req: Request, id: string | null): Promise<Response> {
    const fresh = { "cache-control": "no-store" };
    if (id === null) {
      if (req.method === "GET") {
        return Response.json({ peers: Peers.list() }, { headers: fresh });
      }
      if (req.method !== "POST") {
        return new Response("peers are listed or created", { status: 405 });
      }
      const out = Peers.create(await req.json().catch(() => null));
      if (typeof out === "string") {
        return Response.json({ error: out }, { status: 400, headers: fresh });
      }
      void Peers.refresh_one(out.id).catch(() => {});
      return Response.json({ peer: out }, { status: 201, headers: fresh });
    }
    if (req.method === "DELETE") {
      return Peers.remove(id)
        ? Response.json({ ok: true }, { headers: fresh })
        : Response.json({ error: "No peer " + id + "." }, { status: 404, headers: fresh });
    }
    if (req.method !== "POST") {
      return new Response("a peer is edited with POST or removed with DELETE", { status: 405 });
    }
    const before = Peers.by_id(id);
    const out = Peers.update(id, await req.json().catch(() => null));
    if (out === null) {
      return Response.json({ error: "No peer " + id + "." }, { status: 404, headers: fresh });
    }
    if (typeof out === "string") {
      return Response.json({ error: out }, { status: 400, headers: fresh });
    }
    const after = Peers.by_id(id);
    if (before !== null && after !== null && (before.url !== after.url || before.token !== after.token)) {
      void Peers.refresh_one(id).catch(() => {});
    }
    return Response.json({ peer: out }, { headers: fresh });
  }

  export async function provider_test(req: Request): Promise<Response> {
    const fresh = { "cache-control": "no-store" };
    if (req.method !== "POST") {
      return new Response("provider test requires POST", { status: 405 });
    }
    const out = await Settings.provider_test(req);
    return Response.json(out.body, { status: out.status, headers: fresh });
  }

  export async function providers(req: Request, id: string | null): Promise<Response> {
    const fresh = { "cache-control": "no-store" };
    if (id === null) {
      if (req.method !== "POST") {
        return new Response("providers are created with POST", { status: 405 });
      }
      const out = await Settings.provider_create(req);
      if (out.wrote) {
        Main.offer();
      }
      return Response.json(out.body, { status: out.status, headers: fresh });
    }
    if (req.method === "PUT") {
      const out = await Settings.provider_update(req, id);
      if (out.wrote) {
        Main.offer();
      }
      return Response.json(out.body, { status: out.status, headers: fresh });
    }
    if (req.method === "DELETE") {
      const out = Settings.provider_delete(id);
      if (out.wrote) {
        Main.offer();
      }
      return Response.json(out.body, { status: out.status, headers: fresh });
    }
    return new Response("provider supports PUT or DELETE", { status: 405 });
  }

  export async function provider_models(req: Request, id: string): Promise<Response> {
    const fresh = { "cache-control": "no-store" };
    if (req.method !== "GET") {
      return new Response("provider models are read with GET", { status: 405 });
    }
    const ap = config.api_provider(id);
    if (ap === undefined) {
      return Response.json({ error: "Provider not found." }, { status: 404, headers: fresh });
    }
    const gen = config.provider_gen(ap.id);
    const key = config.provider_key(ap.id);
    try {
      const got = await Catalog.provider(ap.url, key);
      if (!config.config_provider_models(ap.id, got, gen)) {
        return Response.json({ error: "Provider changed while loading models." }, { status: 409, headers: fresh });
      }
      Main.offer();
      return Response.json(got, { headers: fresh });
    } catch (err) {
      return Response.json({ error: "Could not reach " + ap.name + " (" + err_redact(err_why(err), [key]) + ")." }, { status: 502, headers: fresh });
    }
  }

  export async function tts(req: Request): Promise<Response> {
    const fresh = { "cache-control": "no-store" };
    if (req.method !== "POST") {
      return new Response("tts requires POST", { status: 405 });
    }
    const bytes = await read_bytes(req.body, req.headers.get("content-length"), 65536).catch(() => null);
    if (bytes === null) {
      return Response.json({ error: "Text too large." }, { status: 413, headers: fresh });
    }
    const raw = new TextDecoder().decode(bytes);
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return Response.json({ error: "Invalid JSON." }, { status: 400, headers: fresh });
    }
    const text = typeof get(body, "text") === "string" ? String(get(body, "text")) : "";
    if (text.trim() === "") {
      return new Response(null, { status: 204, headers: fresh });
    }
    const raw_agent = get(body, "agent");
    let voice_override: string | undefined;
    if (raw_agent !== undefined) {
      if (typeof raw_agent !== "string") {
        return Response.json({ error: "Invalid agent." }, { status: 400, headers: fresh });
      }
      const agent_id = raw_agent.trim();
      if (raw_agent !== "" && agent_id === "") {
        return Response.json({ error: "Invalid agent." }, { status: 400, headers: fresh });
      }
      if (agent_id !== "") {
        const ag = Team.get(agent_id);
        if (ag === null) {
          return Response.json({ error: "Unknown agent." }, { status: 400, headers: fresh });
        }
        voice_override = ag.tts_voice;
      }
    }
    try {
      const out = await OpenAI.speak(text, req.signal, voice_override);
      if (out === null) {
        return new Response(null, { status: 204, headers: fresh });
      }
      return new Response(out.audio, { status: 200, headers: { "content-type": out.type, ...fresh } });
    } catch (err) {
      if (req.signal.aborted) {
        return new Response(null, { status: 499, headers: fresh });
      }
      if (err instanceof SpeechLimitError) {
        return Response.json({ error: err.message, max_chars: err.max_chars }, { status: 400, headers: fresh });
      }
      return Response.json({ error: err_redact(err_why(err), config.all_provider_keys()) }, { status: 502, headers: fresh });
    }
  }

  export async function settings(req: Request): Promise<Response> {
    const fresh = { "cache-control": "no-store" };
    if (req.method === "GET") {
      Main.follow();
      return Response.json(Settings.page(), { headers: fresh });
    }
    if (req.method !== "POST") {
      return new Response("settings are read or saved", { status: 405 });
    }
    const out = await Settings.save(req);
    if (out.saved.length > 0) {
      console.log("ki: settings saved: " + out.saved.join(", "));
    }
    if (out.wrote) {
      Main.offer();
      Main.chats.forEach((chat) => Chat.change(chat));
    }
    return Response.json(out.body, { status: out.status, headers: fresh });
  }

  const DROPPING = new Set<string>();

  export function enqueue_drops(who: string, already: string[]): void {
    const done = new Set(already);
    const known = new Set([...Owner.devices_seen(), ...Main.tools.devices.keys(), ...Main.load_devices()]);
    for (const device of known) {
      if (!done.has(device)) {
        Owner.drop_add(device, who);
      }
    }
  }

  export async function drain_drops(only: string | null): Promise<void> {
    const devices = Tools.opened(Main.tools).map(([device]) => device).filter((device) => only === null || device === only);
    await Promise.all(devices.map(async (device) => {
      for (const agent of Owner.drops_for(device)) {
        const key = device + "\0" + agent;
        if (DROPPING.has(key)) {
          continue;
        }
        DROPPING.add(key);
        try {
          const out = await Tools.job(Main.tools, device, { name: "drop", input: { agent }, cwd: "main" }, AbortSignal.timeout(60e3), crypto.randomUUID());
          if (!out.fail) {
            Owner.drop_done(device, agent);
          }
        } finally {
          DROPPING.delete(key);
        }
      }
    }));
  }

  // prune archived temp agents past the retention window and drain durable
  // per-device scratch drops for online/reconnected devices
  export async function scratch_sweep(only: string | null): Promise<void> {
    const before = Date.now() - TEMP_KEPT;
    const expired = Team.all().filter((a) => a.temp !== 0 && a.archived !== 0 && a.archived <= before);
    let pruned = false;
    for (const a of expired) {
      const chat = Main.chats.get(a.id);
      if (chat === undefined) {
        Main.enqueue_drops(a.id, []);
        Team.drop(a.id);
        fs.rmSync(AGENTS + "/" + a.id, { recursive: true, force: true });
        pruned = true;
      } else if (!chat.main.busy) {
        await Main.prune_chat(chat);
        pruned = true;
      }
    }
    if (pruned) {
      Main.team_soon();
    }
    await Main.drain_drops(only);
  }

  // an editor or Settings saves by moving a new file over the old one,
  // which a watch on the file itself stops seeing
  export function watch(): void {
    const names = [config.FILE_PATH, config.KEYS_PATH].map((f) => path.basename(f));
    const off = (err: unknown) => console.error("ki: settings saved by hand apply after a restart: " + err_why(err));
    let settle: Timer | undefined;
    const reload = () => {
      try {
        config.config_reload();
        Main.offer();
      } catch (err) {
        console.error("ki: the settings changed on disk, but " + err_why(err) + "; the ones before stay");
      }
    };
    try {
      fs.watch(config.DIR, (_, name) => {
        if (name === null || names.includes(path.basename(name))) {
          clearTimeout(settle);
          settle = setTimeout(reload, SETTLE);
        }
      }).on("error", off);
    } catch (err) {
      off(err);
    }
  }

  export function follow(): void {
    const auth = Agy.auth_sig();
    if (auth !== google_auth) {
      google_auth = auth;
      Agy.drop_all();
    }
    if (config.config_follow()) {
      Main.offer();
    }
  }

  export function unowned(err: unknown): void {
    console.error("ki: a failure no one owned: " + err_stack(err));
  }

}

export async function serve(port: number): Promise<void> {
  await Main.start(port);
}

if (import.meta.main) {
  await serve(Number(process.argv[2] ?? 8788));
}
