import { err_why } from "../../Err.ts";
import * as Import from "../../Import.ts";
import { get, text_of } from "../../Json.ts";
import type { Provider, SubProvider } from "../../AskAI.ts";
import { is_sub, Pick, SUB_PROVIDERS, type Listed, type Stt, type TtsModel } from "../../Pick.ts";
import type { Peer } from "../../Peers.ts";
import type { Sender } from "../../Senders.ts";
import type { ApiProviderView, Page } from "../../Settings.ts";
import { theme_css } from "../../Theme.ts";
import * as View from "../../View.ts";
import * as Box from "./Box.ts";
import { find, must } from "./Dom.ts";
import * as Html from "./Html.ts";
import * as ListTree from "./ListTree.ts";
import * as Tree from "./Tree.ts";
import * as Viewer from "./Viewer.ts";
import * as Tts from "./Tts.ts";
import * as Voice from "./Voice.ts";

type Read = { sessions: Import.Session[]; moved: number };

// this browser's notifications, and what turning them on or off takes:
// nothing, while they're blocked or only on the Home Screen
type Push = { reg: ServiceWorkerRegistration; key: string };
type Bell = { state: Html.Notify; push: Push | null };

type Anchor = { a: string; top: number; wk?: string };
type Away = { a: string | null; wk?: string; top: number; y: number; end: boolean; chat: string };
type Back = { at: Anchor | null; y: number | null; away: Away | null; caret: [number, number]; focus: boolean };

const DESK = matchMedia("(hover: hover)");
// the kind of pointer that pressed last
let POINTER = "mouse";
// Chrome's VirtualKeyboard API (#226)
const KEYS = (navigator as Navigator & { virtualKeyboard?: EventTarget & { overlaysContent: boolean; boundingRect: DOMRect } }).virtualKeyboard;
// the keyboard as Ki keeps it (#226): its height over the chat, as the API
// last told it, and whether it is up. Without the API it is up while the
// screen is more than a toolbar shorter than the tallest seen at this width.
// high: how high it was last, up; rose: when it last came up, down before
// (#230). It rises for RISE after that; a change later (a toolbar shown or
// hidden, the keyboard told again or resized) is no rise
const KEYBOARD = { up: false, over: 0, tall: 0, wide: 0, high: 0, rose: 0 };
const TOOLBAR = 120;
const RISE = 1000;

const ME_WAIT = 4000;
// "on" or "off": notifications as the user last had them on this device
const NOTIFY = "ki.notify";
const BLOCKED = "they're blocked in this browser's settings for this site.";
const KEEP_EVERY = 60 * 60 * 1000;
// this browser's copies of the server's (#185): that it is signed in, the
// team, and each chat's last screenful, by agent; a chat bigger than
// COPY_MOST characters has none
const SIGNED = "ki.signed";
const TEAM_COPY = "ki.team";
const COPY = "ki.copy.";
const FACES_CACHE = "ki-faces";
const COPY_MOST = 2 ** 19;
// the parts (a page's entries) kept of a chat not on screen
const COPY_PARTS = 30;
// kept this long after the server last said something, as a page may be
// closed with no word
const COPY_AFTER = 2000;
const TRAVEL = 1000;

const NONE   = "No Claude or ChatGPT chats in that folder. Choose ~/.claude or ~/.codex.";

const SCENES = `
  <div class="scene"><p>Your entire life.</p><p>One single chat.</p></div>
  <div class="scene"><i class="mark"></i><h1>Ki</h1></div>`;

const WIDE = matchMedia("(min-width: 640px)");

const TOUCH = matchMedia("(pointer: coarse)");

const STILL = matchMedia("(prefers-reduced-motion: reduce)");

// the screens a history.go is taking the stack back to, laid on its popstate
let LAY: string[] | null = null;

// opened at /: with one agent, its chat once the team is known (#130)
let START = false;
const START_SHOWN = 2000;
let TRIP = 0;

// the first active agent in the list: as Server stamped it till the team
// comes, then the team's
const FIRST = document.documentElement.dataset.first ?? "";
const first = () => v.team.find((m) => m.archived === 0 && !m.temp && m.parent === null)?.id ?? v.team.find((m) => m.archived === 0 && !m.temp)?.id ?? v.team.find((m) => m.archived === 0)?.id ?? FIRST;

// the last chat opened, in this browser (#184)
const LAST = "ki.chat";

const AGENT = /^\/a\/([a-z0-9]{1,16})(\/edit)?$/;

const PAGES = ["/settings", "/account"];

const TREE = "/tree";

// a screen starts on its own agent's chat, else on the last one opened
const v = View.view_new(AGENT.exec(location.pathname)?.[1] ?? (location.pathname === TREE ? new URLSearchParams(location.search).get("a") : null) ?? localStorage.getItem(LAST) ?? FIRST);

const LOG = $("#log");
const ROWS_EL = $("#log .rows");
const TAIL_EL = $("#log .tail");
const PIN_END = $("#log > .pin-end");

const COMP = $(".composer", HTMLFormElement);
const BAR = $(".composer .bar", HTMLElement);
const RING = must(COMP.querySelector<SVGSVGElement>(".ring"), ".ring");
const BOX = $(".composer .field", HTMLElement);

const UPS = new Map<HTMLElement, XMLHttpRequest>();

const BACK = $("#import [name=back]", HTMLInputElement);
const SCHED_DLG = $("#schedules", HTMLDialogElement);
const SCHED_BODY = $("#schedules .sched-body", HTMLElement);
const SCHED_COUNT = $("#schedules .sched-count", HTMLElement);
const SCHED_CONFIRM = $("#sched-confirm", HTMLDialogElement);
const SCHED_OPEN_TOOLS = new Set<string>();
const SCHED_EXPANDED = new Set<string>();
let SCHED_CANCEL_ID: string | null = null;
let SCHED_CANCEL_AGENT: string | null = null;
let SCHED_BODY_SIG = "";

const P = {
  rec     : null as { rec: Voice.Recorder; agent: string; at: number; base: string } | null,
  // the microphone setup in flight
  asking  : null as AbortController | null,
  encoding: new Set<string>(),
  shown   : "",
  frame   : 0,
  rows    : true,
  toast   : 0,
  kept    : 0,
  used    : { ws: null as WebSocket | null, state: View.IDLE as Use, at: 0, agent: "" },
  retried : null as WebSocket | null,
  after   : null as string | null,
  at      : "",
  copy    : 0,
  // the chat page whose rows #log holds (shown_key)
  drawn   : "",
  composer: "",
};

const DRAFT_DEBOUNCE = 200;

const DRAFT = {
  rev  : new Map<string, number>(),
  dirty: new Map<string, string>(),
  sent : new Map<string, string>(),
  timer: null as ReturnType<typeof setTimeout> | null,
  agent: "",
};

function mic_waiting(agent = v.agent): boolean {
  return P.encoding.has(agent) || v.out.some((p) => p.msg.$ === "voice" && p.msg.agent === agent) || (agent === v.agent && v.transcribing);
}

function composer_locked(): boolean {
  return v.recording.some((t) => t !== v.tab) || mic_waiting();
}

function draft_cancel(agent: string): void {
  if (DRAFT.timer !== null && DRAFT.agent === agent) {
    clearTimeout(DRAFT.timer);
    DRAFT.timer = null;
    DRAFT.agent = "";
  }
}

function draft_flush(agent: string): void {
  if (agent === "") {
    return;
  }
  draft_cancel(agent);
  const text = DRAFT.dirty.get(agent);
  if (text === undefined) {
    return;
  }
  if (agent === v.agent && v.draft === text && DRAFT.sent.get(agent) === text) {
    DRAFT.dirty.delete(agent);
    return;
  }
  if (View.link_fire(v, { $: "draft", agent, text })) {
    DRAFT.sent.set(agent, text);
  }
}

function draft_soon(agent: string): void {
  if (DRAFT.agent !== "" && DRAFT.agent !== agent) {
    draft_flush(DRAFT.agent);
  }
  draft_cancel(agent);
  DRAFT.agent = agent;
  DRAFT.timer = setTimeout(() => {
    DRAFT.timer = null;
    DRAFT.agent = "";
    draft_flush(agent);
  }, DRAFT_DEBOUNCE);
}

function draft_apply_box(agent: string, text: string, caret?: number): void {
  sessionStorage.setItem(kept("draft." + agent), text);
  if (agent !== (P.composer || v.agent) || Box.box_composing() || UPS.size > 0) {
    return;
  }
  if (Box.box_text() !== text) {
    Box.box_set(text, true);
    if (caret !== undefined && Box.box_focused()) {
      Box.box_place(caret, caret);
      Box.box_reveal();
    }
    slash_draw();
  }
}

function draft_from_state(agent: string, text: string, rev: number): void {
  const prev = DRAFT.rev.get(agent);
  DRAFT.rev.set(agent, rev);
  const dirty = DRAFT.dirty.get(agent);
  if (dirty !== undefined) {
    if (prev !== undefined && rev > prev) {
      draft_cancel(agent);
      DRAFT.dirty.delete(agent);
      DRAFT.sent.set(agent, text);
      draft_apply_box(agent, text);
    } else if (dirty === text) {
      DRAFT.dirty.delete(agent);
      DRAFT.sent.set(agent, text);
    } else if (v.up) {
      draft_flush(agent);
    }
    return;
  }
  DRAFT.sent.set(agent, text);
  draft_apply_box(agent, text);
}

function draft_from_server(agent: string, text: string, rev: number, by?: string, caret?: number): void {
  const prev = DRAFT.rev.get(agent);
  if (prev !== undefined && rev < prev) {
    return;
  }
  DRAFT.rev.set(agent, rev);
  if (by === v.tab) {
    if (DRAFT.dirty.get(agent) === text) {
      DRAFT.dirty.delete(agent);
    }
    return;
  }
  draft_cancel(agent);
  DRAFT.dirty.delete(agent);
  DRAFT.sent.set(agent, text);
  draft_apply_box(agent, text, caret);
}

let LAST_LOG_W = 0;
let HEADER_AGENT = "";
const OPENED_WORK = new Set<string>();
const WORK_TIMERS = new Map<string, number>();
const LAST_TAIL_WORK = new Map<string, { key: string; ofs: string[]; known: Set<string> }>();
const MEM_OPENING = new Set<string>();

type FoldSnap = { h: number; pt: number; pb: number; op: number; kind: "open" | "close" };
type FoldAnim = {
  kind       : "open" | "close";
  body       : HTMLElement;
  inside_log : boolean;
  cancel     : () => void;
};

const FOLD_ANIMS = new WeakMap<HTMLElement, FoldAnim>();
const ACTIVE_FOLDS = new Set<FoldAnim>();
const FOLD_BODIES = new WeakSet<HTMLElement>();
let FOLD_ANIMATING = 0;

function fold_clear_style(body: HTMLElement): void {
  body.style.height = "";
  body.style.maxHeight = "";
  body.style.overflowY = "";
  body.style.opacity = "";
  body.style.paddingTop = "";
  body.style.paddingBottom = "";
}

function fold_settled(inside_log: boolean): void {
  if (!inside_log || LOG.hidden) {
    return;
  }
  if (FOLD_ANIMATING === 0 && at_end()) {
    if (HELD.pending) {
      flush_in_place();
    }
    if (FOLD_ANIMATING === 0 && at_end() && !HELD.pending) {
      end_set(true);
      SCROLL.flushDist = 250;
    }
  }
  SCROLL.y = LOG.scrollTop;
  spot_sync();
  mine_show();
}

function fold_cancel(details: HTMLElement): FoldSnap | null {
  const cur = FOLD_ANIMS.get(details);
  if (cur === undefined) {
    return null;
  }
  const cs = getComputedStyle(cur.body);
  const h = cur.body.getBoundingClientRect().height;
  const pt = parseFloat(cs.paddingTop) || 0;
  const pb = parseFloat(cs.paddingBottom) || 0;
  const op = Number(cs.opacity);
  cur.cancel();
  return { h, pt, pb, op: Number.isFinite(op) ? op : 1, kind: cur.kind };
}

function fold_cancel_all(only_log = true): void {
  for (const rec of [...ACTIVE_FOLDS]) {
    if (!only_log || rec.inside_log) {
      rec.cancel();
    }
  }
}

function fold_run(
  details: HTMLDetailsElement,
  body: HTMLElement,
  kind: "open" | "close",
  frames: Keyframe[],
  duration: number,
  inside_log: boolean,
  on_finish: () => void,
  on_cancel?: () => void,
): void {
  const origin_agent = v.agent;
  if (inside_log) {
    FOLD_ANIMATING++;
  }
  FOLD_BODIES.add(body);
  let alive = true;
  const anim = body.animate(frames, { duration, easing: "cubic-bezier(0.3, 0.1, 0.1, 1)" });
  const cleanup = (canceled: boolean) => {
    if (!alive) return;
    alive = false;
    if (inside_log) {
      FOLD_ANIMATING = Math.max(0, FOLD_ANIMATING - 1);
    }
    FOLD_ANIMS.delete(details);
    ACTIVE_FOLDS.delete(rec);
    FOLD_BODIES.delete(body);
    fold_clear_style(body);
    if (canceled) {
      on_cancel?.();
    }
  };
  const rec: FoldAnim = {
    kind,
    body,
    inside_log,
    cancel : () => {
      cleanup(true);
      anim.cancel();
    },
  };
  FOLD_ANIMS.set(details, rec);
  ACTIVE_FOLDS.add(rec);
  anim.onfinish = () => {
    if (!alive) return;
    cleanup(false);
    if (!details.isConnected || (inside_log && v.agent !== origin_agent)) {
      on_cancel?.();
      return;
    }
    on_finish();
    fold_settled(inside_log);
  };
  anim.oncancel = () => cleanup(true);
}

function fold_animate(
  details: HTMLDetailsElement,
  body: HTMLElement,
  opening: boolean,
  inside_log: boolean,
  on_done?: () => void,
  on_cancel?: () => void,
): void {
  if (inside_log) {
    glide_stop();
    if (opening) {
      end_set(false);
      SCROLL.flushDist = 250;
    }
  }
  const prev = fold_cancel(details);
  if (STILL.matches) {
    details.classList.remove("closing");
    details.open = opening;
    fold_clear_style(body);
    on_done?.();
    fold_settled(inside_log);
    return;
  }
  if (opening) {
    details.classList.remove("closing");
    details.open = true;
    fold_clear_style(body);
    body.style.overflowY = "clip";
    const cs = getComputedStyle(body);
    const pt = parseFloat(cs.paddingTop) || 0;
    const pb = parseFloat(cs.paddingBottom) || 0;
    const target_h = body.getBoundingClientRect().height;
    const start_h = prev !== null ? prev.h : 0;
    const start_pt = prev !== null ? prev.pt : 0;
    const start_pb = prev !== null ? prev.pb : 0;
    const start_op = prev !== null ? prev.op : 0;
    if (target_h <= 0 || Math.abs(target_h - start_h) < 0.5) {
      fold_clear_style(body);
      on_done?.();
      fold_settled(inside_log);
      return;
    }
    fold_run(
      details,
      body,
      "open",
      [
        { height: start_h.toFixed(2) + "px", paddingTop: start_pt.toFixed(2) + "px", paddingBottom: start_pb.toFixed(2) + "px", opacity: start_op },
        { height: target_h.toFixed(2) + "px", paddingTop: pt.toFixed(2) + "px", paddingBottom: pb.toFixed(2) + "px", opacity: 1 },
      ],
      220,
      inside_log,
      () => on_done?.(),
    );
    return;
  }
  const cs = getComputedStyle(body);
  const start_h = prev !== null ? prev.h : body.getBoundingClientRect().height;
  const start_pt = prev !== null ? prev.pt : (parseFloat(cs.paddingTop) || 0);
  const start_pb = prev !== null ? prev.pb : (parseFloat(cs.paddingBottom) || 0);
  const start_op = prev !== null ? prev.op : 1;
  details.open = true;
  details.classList.add("closing");
  if (start_h <= 0) {
    details.classList.remove("closing");
    details.open = false;
    fold_clear_style(body);
    on_done?.();
    fold_settled(inside_log);
    return;
  }
  body.style.overflowY = "clip";
  fold_run(
    details,
    body,
    "close",
    [
      { height: start_h.toFixed(2) + "px", paddingTop: start_pt.toFixed(2) + "px", paddingBottom: start_pb.toFixed(2) + "px", opacity: start_op },
      { height: "0px", paddingTop: "0px", paddingBottom: "0px", opacity: 0 },
    ],
    210,
    inside_log,
    () => {
      details.classList.remove("closing");
      details.open = false;
      on_done?.();
    },
    on_cancel,
  );
}

function fold_grow(details: HTMLDetailsElement, body: HTMLElement, from_h: number): void {
  if (!details.open || details.classList.contains("closing")) {
    fold_settled(true);
    return;
  }
  if (STILL.matches) {
    fold_clear_style(body);
    fold_settled(true);
    return;
  }
  const prev = fold_cancel(details);
  fold_clear_style(body);
  body.style.overflowY = "clip";
  const cs = getComputedStyle(body);
  const pt = parseFloat(cs.paddingTop) || 0;
  const pb = parseFloat(cs.paddingBottom) || 0;
  const target_h = body.getBoundingClientRect().height;
  const start_h = prev !== null ? prev.h : from_h;
  if (Math.abs(target_h - start_h) < 1) {
    fold_clear_style(body);
    fold_settled(true);
    return;
  }
  const from_zero = start_h <= 1;
  const start_pt = prev !== null ? prev.pt : (from_zero ? 0 : pt);
  const start_pb = prev !== null ? prev.pb : (from_zero ? 0 : pb);
  const start_op = prev !== null ? prev.op : (from_zero ? 0 : 1);
  fold_run(
    details,
    body,
    "open",
    [
      { height: start_h.toFixed(2) + "px", paddingTop: start_pt.toFixed(2) + "px", paddingBottom: start_pb.toFixed(2) + "px", opacity: start_op },
      { height: target_h.toFixed(2) + "px", paddingTop: pt.toFixed(2) + "px", paddingBottom: pb.toFixed(2) + "px", opacity: 1 },
    ],
    220,
    true,
    () => {},
  );
}

function fold_animate_more(details: HTMLDetailsElement, clip: HTMLElement, opening: boolean): void {
  glide_stop();
  if (opening) {
    end_set(false);
    SCROLL.flushDist = 250;
  }
  const prev = fold_cancel(details);
  if (STILL.matches) {
    details.classList.remove("closing");
    details.open = opening;
    fold_clear_style(clip);
    fold_settled(true);
    return;
  }
  if (opening) {
    const start_h = prev !== null ? prev.h : clip.getBoundingClientRect().height;
    details.classList.remove("closing");
    details.open = true;
    clip.style.maxHeight = "none";
    clip.style.overflowY = "clip";
    const target_h = clip.scrollHeight;
    if (Math.abs(target_h - start_h) < 1) {
      fold_clear_style(clip);
      fold_settled(true);
      return;
    }
    fold_run(
      details,
      clip,
      "open",
      [{ height: start_h.toFixed(2) + "px" }, { height: target_h.toFixed(2) + "px" }],
      220,
      true,
      () => {},
    );
    return;
  }
  const start_h = prev !== null ? prev.h : clip.getBoundingClientRect().height;
  details.open = true;
  details.classList.add("closing");
  clip.style.maxHeight = "none";
  clip.style.overflowY = "clip";
  const target_h = Math.min(320, start_h);
  fold_run(
    details,
    clip,
    "close",
    [{ height: start_h.toFixed(2) + "px" }, { height: target_h.toFixed(2) + "px" }],
    210,
    true,
    () => {
      details.classList.remove("closing");
      details.open = false;
    },
  );
}

function glide_stop(): void {
  for (const target of [ROWS_EL, TAIL_EL, ...TAIL_EL.children]) {
    for (const a of target.getAnimations()) {
      if (a.id === "glide") {
        a.cancel();
      }
    }
  }
}

function header_spinner_resync(): void {
  const header = $("header");
  const busy = header.querySelector<HTMLElement>(".pic-wrap.busy");
  if (busy === null) {
    return;
  }
  header.classList.add("spin-reset");
  void header.offsetWidth;
  busy.style.setProperty("--spin-delay", ListTree.busy_phase_delay());
  header.classList.remove("spin-reset");
}

const SCROLL = {
  end       : true,
  stick     : true,
  jump      : false,
  y         : 0,
  flushDist : 250,
  settle    : 0,
  away      : null as Away | null,
  at        : null as Spot | null,
  wide      : innerWidth,
};

const HELD = {
  pending  : false,
  rows     : false,
  body_sig : "",
  sig      : "",
};

const RENEW = {
  build : document.documentElement.dataset.build ?? "",
  due   : false,
  going : false,
  dirty : new Set<HTMLFormElement>(),
  saving: 0,
  gave  : null as WebSocket | null,
  back  : null as Anchor | null,
};

const IMPORT = {
  found : new Map<string, Read>(),
  done  : {} as Import.Done,
  off   : new Set<string>(),
  step  : "" as "" | "send" | "run" | "seen" | "done",
  // the agent it goes into: the one whose settings opened it
  agent : "",
  asks  : 0,
};

function $(sel: string): HTMLElement;
function $<T extends HTMLElement>(sel: string, type: { new (): T; prototype: T }): T;
function $(sel: string, type: { new (): HTMLElement; prototype: HTMLElement } = HTMLElement): HTMLElement {
  return find(document, sel, type);
}

function kept(fact: string): string {
  return "ki." + fact;
}

async function boot(): Promise<void> {
  // the app keeps every screen's scroll itself: the browser's own restore
  // on back and forward came after or before route() and fought it (#122)
  history.scrollRestoration = "manual";
  document.head.insertAdjacentHTML("beforeend", `<style>${theme_css()}</style>`);
  navigator.serviceWorker?.register("/sw.js").catch(() => {});
  navigator.serviceWorker?.addEventListener("message", (ev: MessageEvent) => {
    const url: unknown = get(ev.data, "go");
    if (typeof url === "string" && url.startsWith("/")) {
      go(url);
    }
  });
  navigator.serviceWorker?.startMessages();
  notes_close();
  const tree = location.pathname === TREE ? TREE + location.search : null;
  const own = AGENT.test(location.pathname) || location.pathname === "/new" ? location.pathname : null;
  const state: unknown = history.state;
  const pic = get(state, "pic") != null;
  let path = PAGES.includes(location.pathname) ? "/settings" : tree ?? own ?? "/";
  if (pic) {
    history.back();
  }
  START = path === "/" && !pic;
  document.body.classList.toggle("start", START);
  setTimeout(() => document.body.classList.remove("start"), START_SHOWN);
  // signed in as the page or this browser knows, else as /api/me says
  const stamp = document.documentElement.dataset.signed;
  if (stamp === "out" || (stamp === undefined && localStorage.getItem(SIGNED) === null && await boot_me() === null)) {
    void copies_drop();
    solo("Sign in", View.SIGN_IN, View.sign_in_form(location.pathname + location.search));
    return;
  }
  localStorage.setItem(SIGNED, "1");
  copy_draw();
  const edit_id = FORM.exec(path)?.[2];
  if (edit_id !== undefined) {
    const mate = v.team.find((m) => m.id === edit_id);
    if (mate !== undefined && mate.temp && mate.archived === 0) {
      path = "/a/" + edit_id;
    }
  }
  if (!pic && String(get(state, "chain")) !== String(depth(path))) {
    lay(depth(path), 0, true);
  }
  chat();
  signed();
  route();
  connect();
  if (v.team.length > 0) {
    start(v.team);
  }
  void notify_keep();
  for (const ev of ["keydown", "pointerdown", "pointermove", "wheel", "touchstart"]) {
    addEventListener(ev, () => in_use(), { capture: true, passive: true });
  }
  // a chat watched without a touch is still in front: the server doesn't
  // push to it, a push the phone would only drop (#152)
  setInterval(() => in_use(), View.USE_PING);
  addEventListener("focus", () => {
    in_use();
    notes_close();
  });
  const awake = () => {
    v.wake();
    account_recover();
  };
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      header_spinner_resync();
      awake();
    } else {
      draft_flush(P.composer || v.agent);
      copy_keep();
      mic_cancel();
    }
    if (!document.hidden && Date.now() - P.kept >= KEEP_EVERY) {
      void notify_keep();
    }
    in_use();
    notes_close();
    if (document.hidden && RENEW.due && !RENEW.going && renew_free(true)) {
      RENEW.going = true;
      void renew(true);
    }
  });
  addEventListener("pageshow", awake);
  addEventListener("online", () => {
    awake();
    images_retry();
    FACES_KEY = "";
    FACES_ACTIVE = "";
    if (v.team.length > 0) {
      faces_sync(v.team);
    }
  });
  window.addEventListener("storage", (ev) => {
    if (ev.key === null || (ev.key === SIGNED && ev.newValue === null)) {
      FACES_SEQ++;
      FACES_KEY = "";
      FACES_ACTIVE = "";
      FACES_NEXT = null;
      if (localStorage.getItem(SIGNED) === null) {
        void cache_store()?.delete(FACES_CACHE).catch(() => false);
      }
    }
  });
  navigator.serviceWorker?.addEventListener("controllerchange", () => {
    if (v.team.length > 0) {
      faces_sync(v.team);
    }
  });
  (navigator as Navigator & { connection?: EventTarget }).connection?.addEventListener("change", awake);
  // a phone freezes a page in the background: suspend its link now and
  // reconnect on resume (#114, #244)
  document.addEventListener("freeze", () => v.freeze());
  document.addEventListener("resume", awake);
  addEventListener("blur", () => in_use(true));
  addEventListener("pagehide", () => {
    draft_flush(P.composer || v.agent);
    in_use(true);
    copy_keep();
  });
}

// "Can't reach Ki" once it has failed for the grace offline has (#114)
async function boot_me(): Promise<unknown> {
  const from = Date.now();
  for (let told = false; ;) {
    const res = await me();
    const got: unknown = res?.status === 200 ? await res.json().catch(() => undefined) : res?.status === 401 ? null : undefined;
    if (got !== undefined) {
      if (told) {
        $("#toast").hidden = true;
      }
      return got;
    }
    if (!told && Date.now() - from >= View.GRACE) {
      told = true;
      toast("Can't reach Ki. Reconnecting…", true);
    }
    await new Promise((ok) => setTimeout(ok, View.RETRY));
  }
}

// the chat drawn before its link is up: the page's first messages, else
// this browser's copy, with the team it kept
function copy_draw(): void {
  const opening = parsed(document.getElementById("opening")?.textContent ?? "null");
  const team = copy_read(TEAM_COPY);
  View.view_adopt(v, Array.isArray(opening) ? (opening as View.Server[]) : []);
  if (v.held === v.agent) {
    v.seed = document.documentElement.dataset.seed ?? "";
  }
  if (v.team.length === 0 && get(team, "wire") === View.WIRE && Array.isArray(get(team, "team"))) {
    v.team = get(team, "team") as View.Mate[];
  }
  Html.team_set(v.team);
}

// the wanted chat's copy, while the view holds none of it
function copy_take(): void {
  const copy = copy_read(COPY + v.agent);
  const msgs = get(copy, "msgs");
  if (get(copy, "wire") !== View.WIRE || !Array.isArray(msgs)) {
    return;
  }
  View.view_adopt(v, msgs as View.Server[]);
}

function copy_read(key: string): unknown {
  return parsed(localStorage.getItem(key) ?? "null");
}

// a copy that doesn't parse is none
function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// the chat held, from its last screenful's
// first row (on screen, its rows drawn; all of it when that is its
// first), else its last COPY_PARTS; its first rows go while it is too big.
// The team is kept whether the chat has a copy or not
function copy_save_chat(agent: string, measure: boolean): void {
  if (localStorage.getItem(SIGNED) === null) {
    return;
  }
  if (v.team.length > 0) {
    const team = JSON.stringify({ wire: View.WIRE, team: v.team });
    copy_put(TEAM_COPY, team, () => team);
  }
  const ids = View.view_copy_ids(v, agent);
  if (ids.length === 0) {
    return;
  }
  const rows = !measure || $("#log").hidden || P.drawn !== agent ? [] : [...document.querySelectorAll<HTMLElement>("#log .rows > :is([data-a], [data-from])")];
  const end = rows.at(-1)?.getBoundingClientRect().bottom ?? 0;
  const top = rows.findLast((r) => r.getBoundingClientRect().top <= end - LOG.clientHeight) ?? rows.at(0);
  let from = top === undefined ? ids.at(-COPY_PARTS) ?? ids[0] : top === rows[0] ? ids[0] : Number(top.dataset.a ?? top.dataset.from);
  const key = COPY + agent;
  let msgs: View.Server[] = [];
  let said: string;
  for (;;) {
    msgs = View.view_copy(v, from, agent);
    said = JSON.stringify(msgs);
    const next = ids.find((id) => id > from);
    if (said.length <= COPY_MOST || next === undefined) {
      break;
    }
    from = next;
  }
  if (said.length > COPY_MOST) {
    localStorage.removeItem(key);
    return;
  }
  copy_put(key, said, () => JSON.stringify({ wire: View.WIRE, at: Date.now(), msgs }));
}

function copy_keep(): void {
  copy_save_chat(v.agent, true);
}

function copy_keep_soon(agent: string): void {
  const run = () => copy_save_chat(agent, false);
  const win = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number };
  if (typeof win.requestIdleCallback === "function") {
    win.requestIdleCallback(run, { timeout: 500 });
  } else {
    setTimeout(run, 0);
  }
}

// what this page last kept under each key, but for when
const COPIED = new Map<string, string>();

// a copy that changed, or isn't there; full storage makes room: the other
// chats' copies go, the oldest first
function copy_put(key: string, said: string, text: () => string): void {
  if (COPIED.get(key) === said && localStorage.getItem(key) !== null) {
    return;
  }
  let olds: string[] | null = null;
  for (;;) {
    try {
      localStorage.setItem(key, text());
      COPIED.set(key, said);
      return;
    } catch {
      olds ??= copy_keys().filter((k) => k !== key).map((k) => ({ k, at: Number(get(copy_read(k), "at") ?? 0) })).sort((a, b) => a.at - b.at).map(({ k }) => k);
      const old = olds.shift();
      if (old === undefined) {
        return;
      }
      localStorage.removeItem(old);
    }
  }
}

function copy_keys(): string[] {
  return Object.keys(localStorage).filter((k) => k.startsWith(COPY));
}

let FACES_SEQ = 0;
let FACES_IN = false;
let FACES_ACTIVE = "";
let FACES_NEXT: View.Mate[] | null = null;
let FACES_KEY = "";

const BROKEN = new WeakSet<HTMLImageElement>();
document.addEventListener("error", (ev) => {
  if (ev.target instanceof HTMLImageElement) {
    BROKEN.add(ev.target);
  }
}, true);
document.addEventListener("load", (ev) => {
  if (ev.target instanceof HTMLImageElement) {
    BROKEN.delete(ev.target);
  }
}, true);

function cache_store(): CacheStorage | null {
  try {
    return isSecureContext && "caches" in window ? window.caches : null;
  } catch {
    return null;
  }
}

function faces_allowed(seq: number): boolean {
  return seq === FACES_SEQ && localStorage.getItem(SIGNED) !== null;
}

function faces_plan(team: View.Mate[]): { heads: string[]; want: string[]; key: string } {
  const srcs = team.map((m) => Html.face_src(m.picture));
  const heads = [...new Set(srcs.filter((s) => s.startsWith("/heads/")))].sort();
  const want = [...new Set(srcs.filter((s) => s.startsWith("/media/")))].sort();
  return { heads, want, key: JSON.stringify([RENEW.build, Boolean(navigator.serviceWorker?.controller), heads, want]) };
}

// signed out: nothing of the session stays in this browser
function copies_drop(): Promise<void> {
  FACES_SEQ++;
  FACES_KEY = "";
  FACES_ACTIVE = "";
  FACES_NEXT = null;
  [SIGNED, TEAM_COPY, ...copy_keys()].forEach((k) => localStorage.removeItem(k));
  return cache_store()?.delete(FACES_CACHE).then(() => {}, () => {}) ?? Promise.resolve();
}

function faces_sync(team: View.Mate[]): void {
  if (localStorage.getItem(SIGNED) === null) {
    return;
  }
  const key = faces_plan(team).key;
  if (FACES_IN) {
    if (key === FACES_ACTIVE) {
      FACES_NEXT = null;
      return;
    }
    FACES_NEXT = team;
    return;
  }
  if (key === FACES_KEY && FACES_NEXT === null) {
    return;
  }
  FACES_NEXT = team;
  void faces_drain();
}

async function faces_drain(): Promise<void> {
  if (FACES_IN) {
    return;
  }
  FACES_IN = true;
  try {
    while (FACES_NEXT !== null) {
      const team = FACES_NEXT;
      FACES_NEXT = null;
      const seq = FACES_SEQ;
      if (!faces_allowed(seq)) {
        return;
      }
      const store = cache_store();
      if (store === null) {
        return;
      }
      const { heads, want, key } = faces_plan(team);
      if (key === FACES_KEY) {
        continue;
      }
      FACES_ACTIVE = key;
      const done = await faces_pass(store, heads, want, seq);
      const fresh = FACES_ACTIVE === key;
      if (fresh) {
        FACES_ACTIVE = "";
      }
      if (done && fresh && faces_allowed(seq)) {
        FACES_KEY = key;
      }
    }
  } finally {
    FACES_IN = false;
    FACES_ACTIVE = "";
  }
}

async function faces_pass(store: CacheStorage, heads: string[], want: string[], seq: number): Promise<boolean> {
  let added = false;
  let unauth = false;
  try {
    const shell_name = RENEW.build === "" ? "" : "ki-shell-" + RENEW.build;
    if (heads.length > 0 && shell_name !== "" && navigator.serviceWorker?.controller != null && await store.has(shell_name)) {
      if (!faces_allowed(seq)) {
        return false;
      }
      const shell = await store.open(shell_name);
      await Promise.all(heads.map(async (url) => {
        if (!faces_allowed(seq) || await shell.match(url) !== undefined) {
          return;
        }
        const res = await fetch(url).catch(() => null);
        if (res !== null && res.status === 200 && faces_allowed(seq)) {
          await shell.put(url, res);
          added = true;
        }
      }));
    }
    if (!faces_allowed(seq)) {
      return false;
    }
    if (want.length === 0) {
      await store.delete(FACES_CACHE);
    } else {
      const cache = await store.open(FACES_CACHE);
      if (!faces_allowed(seq)) {
        if (localStorage.getItem(SIGNED) === null) {
          await store.delete(FACES_CACHE).catch(() => false);
        }
        return false;
      }
      const want_set = new Set(want);
      const keys = await cache.keys();
      if (!faces_allowed(seq)) {
        if (localStorage.getItem(SIGNED) === null) {
          await store.delete(FACES_CACHE).catch(() => false);
        }
        return false;
      }
      await Promise.all(keys.filter((req) => !want_set.has(new URL(req.url).pathname)).map((req) => cache.delete(req)));
      if (!faces_allowed(seq)) {
        if (localStorage.getItem(SIGNED) === null) {
          await store.delete(FACES_CACHE).catch(() => false);
        }
        return false;
      }
      await Promise.all(want.map(async (url) => {
        if (unauth || !faces_allowed(seq) || await cache.match(url) !== undefined) {
          return;
        }
        const res = await fetch(url).catch(() => null);
        if (res !== null && res.status === 401) {
          if (faces_allowed(seq) && !unauth) {
            unauth = true;
            signed_out();
          }
          return;
        }
        if (res !== null && res.status === 200 && faces_allowed(seq) && !unauth) {
          await cache.put(url, res);
          if (!faces_allowed(seq)) {
            if (localStorage.getItem(SIGNED) === null) {
              await store.delete(FACES_CACHE).catch(() => false);
            }
            return;
          }
          added = true;
        }
      }));
    }
  } catch {
    return false;
  }
  if (unauth || !faces_allowed(seq)) {
    if (localStorage.getItem(SIGNED) === null) {
      await store.delete(FACES_CACHE).catch(() => false);
    }
    return false;
  }
  if (added) {
    images_retry();
  }
  return true;
}

function images_retry(): void {
  for (const img of document.querySelectorAll<HTMLImageElement>("#list img, header img, #log img, #account img")) {
    const src = img.getAttribute("src");
    if (src === null || src === "" || !BROKEN.has(img)) {
      continue;
    }
    const fresh = img.cloneNode(false) as HTMLImageElement;
    const html = MARKUP.get(img);
    if (html !== undefined) {
      MARKUP.set(fresh, html);
    }
    img.replaceWith(fresh);
  }
}


const FORM = /^\/(new|a\/([a-z0-9]{1,16})\/edit)$/;

const OLDER = "This page is older than the server: reload it.";

function solo(title: string, sub: string, more = ""): void {
  document.body.className = "solo";
  document.body.innerHTML = `<main><h1>${title}</h1><p class="sub">${sub}</p>${more}</main>`;
}

// a press as on a phone's touchscreen: a finger's or a pen's, or any on a
// screen that can't hover (#221)
function tapped(): boolean {
  return !DESK.matches || POINTER !== "mouse";
}

// a tap that keeps the composer's focus keeps a phone's keyboard up only
// while it is up, or on a screen that hovers, with a keyboard of its own
// (#226)
function typing(): boolean {
  return tapped() && Box.box_focused() && (DESK.matches || KEYBOARD.up);
}

// whether the keyboard rose
function keyboard(): boolean {
  const vv = must(visualViewport, "visualViewport");
  if (KEYBOARD.wide !== innerWidth) {
    KEYBOARD.wide = innerWidth;
    KEYBOARD.tall = 0;
  }
  KEYBOARD.tall = Math.max(KEYBOARD.tall, innerHeight);
  const high = KEYS === undefined ? KEYBOARD.tall - vv.height * vv.scale : KEYBOARD.over;
  const up = KEYBOARD.up;
  KEYBOARD.up = KEYS === undefined ? high > TOOLBAR : high > 0;
  const over = KEYS !== undefined ? KEYBOARD.over : KEYBOARD.up ? Math.max(0, document.documentElement.clientHeight - vv.height * vv.scale - vv.offsetTop) : 0;
  document.body.style.setProperty("--keys", Math.round(over) + "px");
  if (up && !KEYBOARD.up && !DESK.matches && document.hasFocus() && !document.hidden && Box.box_focused()) {
    BOX.blur();
  }
  const was = KEYBOARD.high;
  KEYBOARD.high = KEYBOARD.up ? high : 0;
  if (was === 0 && KEYBOARD.up) {
    KEYBOARD.rose = performance.now();
  }
  return KEYBOARD.high > was && performance.now() - KEYBOARD.rose < RISE;
}

function chat(): void {
  const file = $("input[type=file]", HTMLInputElement);
  Box.box_new(BOX, { input: typed, files: attach, caret: slash_draw });
  BOX.addEventListener("blur", () => {
    draft_flush(P.composer || v.agent);
    draw();
  });
  // never the Enter that ends a composition (Japanese, Chinese: Safari
  // ends it first, so only its keyCode, 229, says so)
  BOX.onkeydown = (ev) => {
    if (slash_key(ev)) {
      ev.preventDefault();
      return;
    }
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing && ev.keyCode !== 229 && DESK.matches) {
      ev.preventDefault();
      submit();
    }
  };
  // a press on the / list keeps the composer's focus, its click picks
  $("#slash").onpointerdown = (ev) => ev.preventDefault();
  document.addEventListener("pointerdown", (ev) => (POINTER = ev.pointerType), { capture: true, passive: true });
  // a phone's keyboard stays up for a tap anywhere on the chat but a field
  // (#221): the tap that lands takes no focus, its click still acts
  document.addEventListener("mousedown", (ev) => {
    const field = ev.target instanceof Element && ev.target.closest("input, textarea, [contenteditable]") !== null;
    if (typing() && !$("#log").hidden && !field) {
      ev.preventDefault();
    }
  });
  $("#slash").onclick = (ev) => {
    const name = ev.target instanceof Element ? ev.target.closest<HTMLElement>("[data-name]")?.dataset.name : undefined;
    if (name !== undefined) {
      slash_pick(name);
    }
  };
  COMP.onsubmit = (ev) => {
    ev.preventDefault();
    if (P.rec !== null && P.rec.agent === v.agent) {
      if (Box.box_items().some((item) => item.dataset.state === "bad")) {
        P.after = null;
        toast(FAILED);
        return;
      }
      if (UPS.size > 0) {
        P.after = v.agent;
        mic_stop(false);
        toast("Sends once uploaded.");
        draw();
        return;
      }
      mic_stop(true);
      draw();
      return;
    }
    submit();
  };
  $(".attach").onclick = () => {
    if (P.rec !== null && P.rec.agent === v.agent) {
      mic_discard();
      return;
    }
    file.click();
  };
  window.addEventListener("keydown", (ev: KeyboardEvent) => {
    if (ev.key === "Escape" && !document.querySelector(":popover-open") && !document.querySelector("dialog[open]") && $("#slash").hidden) {
      if (P.rec !== null) {
        ev.preventDefault();
        mic_discard();
      } else if (Tts.tts_speaking()) {
        ev.preventDefault();
        Tts.tts_stop();
      }
    }
  });
  $("#pick").onkeydown = roam;
  $("#pick").addEventListener("focusout", left);
  // nor does a menu of it take the focus then
  $("#pick").addEventListener("beforetoggle", (ev) => {
    const menu = ev.target as HTMLElement;
    const here = menu.querySelector("[autofocus]");
    if (here !== null && ev.newState === "open" && typing()) {
      here.removeAttribute("autofocus");
      menu.addEventListener("toggle", () => here.setAttribute("autofocus", ""), { once: true });
    }
  }, true);
  $("#pick").addEventListener("toggle", (ev) => {
    const menu = ev.target as HTMLElement;
    if (menu.classList.contains("choices") && ev.newState === "open") {
      place(menu.previousElementSibling as HTMLElement);
    }
  }, true);
  COMP.addEventListener("click", (ev) => {
    if ((ev.target === COMP || ev.target === BAR) && !composer_locked() && P.rec === null) {
      Box.box_focus();
      const s = getSelection();
      if (s !== null) {
        s.selectAllChildren(BOX);
        s.collapseToEnd();
      }
      BOX.scrollTop = BOX.scrollHeight;
    }
  });
  BOX.addEventListener("scroll", field_edges, { passive: true });
  void document.fonts?.ready.then(() => ring_fit());
  $("header button.who").onclick = () => go("/a/" + v.agent + "/edit");
  $("header .brain").onclick = () => go("/tree?a=" + v.agent);
  $("header .back").onclick = () => go(up_to());
  const bind_backdrop = (dlg: HTMLDialogElement, on_close: () => void) => {
    let down = false;
    dlg.addEventListener("pointerdown", (ev) => { down = outside_dialog(dlg, ev); });
    dlg.addEventListener("pointercancel", () => { down = false; });
    dlg.addEventListener("cancel", () => { down = false; });
    dlg.addEventListener("click", (ev) => {
      const from = down;
      down = false;
      if (from && outside_dialog(dlg, ev)) {
        on_close();
      }
    });
  };
  $("header .timers").onclick = () => {
    sched_draw(true);
    if (!SCHED_DLG.open) SCHED_DLG.showModal();
  };
  $("#schedules .sched-close").onclick = () => sched_close();
  bind_backdrop(SCHED_DLG, () => sched_close());
  SCHED_BODY.addEventListener("click", (ev) => {
    const t = ev.target as HTMLElement;
    const sched_sum = t.closest<HTMLElement>("details.msg.tool.line[data-tool] > summary");
    if (sched_sum !== null && sched_sum.parentElement instanceof HTMLDetailsElement) {
      ev.preventDefault();
      const det = sched_sum.parentElement;
      const tool_id = det.dataset.tool ?? "";
      const full = det.querySelector<HTMLElement>(":scope > .full");
      const opening = !det.open || det.classList.contains("closing");
      if (full !== null) {
        if (opening) {
          SCHED_OPEN_TOOLS.add(tool_id);
          fold_animate(det, full, true, false);
        } else {
          fold_animate(det, full, false, false, () => {
            SCHED_OPEN_TOOLS.delete(tool_id);
          });
        }
      }
      return;
    }
    const more = t.closest<HTMLElement>("[data-more]");
    if (more !== null && more.dataset.more !== undefined) {
      const id = more.dataset.more;
      if (SCHED_EXPANDED.has(id)) SCHED_EXPANDED.delete(id);
      else SCHED_EXPANDED.add(id);
      sched_draw(true);
      SCHED_BODY.querySelector<HTMLElement>(`[data-more="${CSS.escape(id)}"]`)?.focus();
      return;
    }
    const cancel = t.closest<HTMLElement>("[data-cancel]");
    if (cancel !== null && cancel.dataset.cancel !== undefined) {
      const id = cancel.dataset.cancel;
      const item = v.timers.find((x) => x.id === id);
      if (item === undefined) return;
      SCHED_CANCEL_ID = id;
      SCHED_CANCEL_AGENT = v.agent;
      const label = Html.schedule_label(item);
      const detail = item.device !== undefined ? label + " on " + item.device : item.to !== undefined ? label + " to " + item.to : label;
      $("#sched-confirm-desc").textContent = detail + ". This cannot be undone.";
      if (!SCHED_CONFIRM.open) SCHED_CONFIRM.showModal();
      $("#sched-confirm .keep").focus();
    }
  });
  const close_sched_confirm = () => {
    SCHED_CANCEL_ID = null;
    SCHED_CANCEL_AGENT = null;
    if (SCHED_CONFIRM.open) SCHED_CONFIRM.close();
  };
  bind_backdrop(SCHED_CONFIRM, close_sched_confirm);
  SCHED_CONFIRM.addEventListener("cancel", () => {
    SCHED_CANCEL_ID = null;
    SCHED_CANCEL_AGENT = null;
  });
  $("#sched-confirm .keep").onclick = close_sched_confirm;
  $("#sched-confirm .danger").onclick = () => {
    const id = SCHED_CANCEL_ID;
    const agent = SCHED_CANCEL_AGENT;
    close_sched_confirm();
    if (id !== null && agent === v.agent && v.timers.some((x) => x.id === id)) {
      SCHED_OPEN_TOOLS.delete(id);
      SCHED_EXPANDED.delete(id);
      act({ $: "Unschedule", id });
    }
  };
  WIDE.onchange = () => route();
  $(".mic").onclick = mic;
  file.onchange = () => {
    attach([...(file.files ?? [])]);
    file.value = "";
  };
  window.onpopstate = popped;
  document.addEventListener("contextmenu", (ev) => {
    if (TOUCH.matches && ev.target instanceof Element && ev.target.closest("[data-go]") !== null) {
      ev.preventDefault();
    }
  });
  Viewer.viewer_new();
  importer();
  document.ondragover = (ev) => ev.preventDefault();
  document.ondrop = (ev) => {
    ev.preventDefault();
    if (!composer_locked() && (ev.dataTransfer?.files.length ?? 0) > 0) {
      attach([...(ev.dataTransfer?.files ?? [])]);
    }
  };
  document.addEventListener("pointerdown", (ev: PointerEvent) => {
    if (ev.pointerType === "mouse" && (ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey)) {
      return;
    }
    const target = ev.target instanceof Element ? ev.target : null;
    if (target === null) {
      return;
    }
    const go_el = target.closest<HTMLElement>("[data-go]");
    const path = go_el?.dataset.go ?? (target.closest("header button.who") !== null && v.agent !== "" ? "/a/" + v.agent + "/edit" : null);
    if (path === null) {
      return;
    }
    if (PAGES.includes(path)) {
      void prefetch_settings();
    } else if (FORM.test(path)) {
      void prefetch_agent();
    }
  }, { passive: true });
  document.onclick = click;
  // the composer keeps its scroll as the screen changes, the caret in sight
  // only as the keyboard rises over it (#230)
  const fit = () => {
    if (keyboard() && Box.box_focused()) {
      Box.box_reveal();
    }
    pages_fit();
    pick_place();
    if (SCROLL.end && !LOG.hidden && FOLD_ANIMATING === 0) {
      follow_snap();
    }
    draw();
  };
  addEventListener("resize", pages_fit);
  const vv = must(visualViewport, "visualViewport");
  vv.onresize = fit;
  if (KEYS === undefined) {
    vv.onscroll = () => {
      if (KEYBOARD.up) {
        fit();
      }
    };
  }
  KEYS?.addEventListener("geometrychange", () => {
    KEYBOARD.over = KEYS.overlaysContent ? KEYS.boundingRect.height : 0;
    fit();
  });
  end_set(SCROLL.end);
  const scroll_settle = () => {
    clearTimeout(SCROLL.settle);
    SCROLL.settle = 0;
    if (LOG.hidden) {
      return;
    }
    const dist = dist_from_bottom();
    if (HELD.pending && dist <= 4) {
      flush_in_place();
    } else if (!HELD.pending && dist <= 2 && FOLD_ANIMATING === 0) {
      end_set(true);
      SCROLL.flushDist = 250;
      SCROLL.at = null;
    }
    mine_show();
  };
  LOG.onscroll = () => {
    if (LOG.hidden) {
      return;
    }
    const curY = LOG.scrollTop;
    const delta = curY - SCROLL.y;
    const scrollingUp = delta < -0.5;
    const scrollingDown = delta > 0.5;
    const dist = dist_from_bottom();
    SCROLL.y = curY;
    if (scrollingUp) {
      glide_stop();
      if (SCROLL.end && dist > 2) {
        end_set(false);
        SCROLL.flushDist = 250;
      }
    }
    if (dist > 2 && SCROLL.end) {
      end_set(false);
    }
    if (HELD.pending && ((scrollingDown && dist <= SCROLL.flushDist) || dist <= 4)) {
      flush_in_place();
    } else if (!HELD.pending && dist <= 2 && FOLD_ANIMATING === 0) {
      end_set(true);
      SCROLL.flushDist = 250;
    }
    if (SCROLL.end) {
      SCROLL.at = null;
    } else if (Math.abs(delta) >= 1 || SCROLL.at === null || !SCROLL.at.el.isConnected) {
      spot_track();
    }
    mine_show();
    clearTimeout(SCROLL.settle);
    SCROLL.settle = window.setTimeout(scroll_settle, 120);
  };
  LOG.addEventListener("scrollend", scroll_settle);
  $(".mine").onclick = mine;
  $(".down").onclick = down;
  const keep = new ResizeObserver(() => {
    ring_fit();
    pick_place();
    const lw = LOG.clientWidth;
    if (lw !== LAST_LOG_W) {
      LAST_LOG_W = lw;
      classify_wraps(true);
    }
    if (SCROLL.end && !LOG.hidden && FOLD_ANIMATING === 0) {
      follow_snap();
    }
  });
  keep.observe(LOG);
  keep.observe($("#log > .flow"));
  keep.observe($("footer"), { box: "border-box" });
  keep.observe(COMP, { box: "border-box" });
  keep.observe(BOX);
  // Handle every collapsible <summary> and .wk-stem in #log with smooth animations
  LOG.addEventListener("click", (ev) => {
    if (!(ev.target instanceof Element)) {
      return;
    }
    const stem = ev.target.closest<HTMLButtonElement>("button.wk-stem");
    if (stem !== null) {
      ev.preventDefault();
      const details = stem.closest<HTMLDetailsElement>("details.work-fold");
      if (details === null || !details.open || details.classList.contains("closing")) {
        return;
      }
      const clip = details.querySelector<HTMLElement>(":scope > .wk-clip");
      const sum = details.querySelector<HTMLElement>(":scope > summary");
      const wk = details.dataset.wk ?? null;
      if (wk !== null) {
        OPENED_WORK.delete(wk);
      }
      if (document.activeElement === stem && sum !== null) {
        sum.focus({ preventScroll: true });
      }
      if (clip === null) {
        glide_stop();
        details.open = false;
        fold_settled(true);
        return;
      }
      const logRect = LOG.getBoundingClientRect();
      const sumRect = sum?.getBoundingClientRect() ?? null;
      if (sumRect === null || sumRect.top >= logRect.top) {
        fold_animate(details, clip, false, true);
        return;
      }
      const start_top = LOG.scrollTop;
      const sum_y = start_top + (sumRect.top - logRect.top);
      const target_top = Math.max(0, sum_y - 16);
      const start_h = clip.getBoundingClientRect().height;
      if (STILL.matches || start_h <= 0) {
        fold_animate(details, clip, false, true, () => {
          LOG.scrollTop = target_top;
          SCROLL.y = LOG.scrollTop;
        });
        return;
      }
      let raf_id = 0;
      let interrupted = false;
      let last_top = start_top;
      const scroll_keys = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
      const diverged = () => {
        const expected = Math.min(last_top, Math.max(0, LOG.scrollHeight - LOG.clientHeight));
        return Math.abs(LOG.scrollTop - expected) > 2;
      };
      const on_key = (kev: KeyboardEvent) => {
        if (scroll_keys.has(kev.key)) {
          stop_sync();
        }
      };
      const on_pointer = (pev: PointerEvent) => {
        if (pev.target instanceof Element && pev.target.closest(".wk-stem") === stem) {
          return;
        }
        stop_sync();
      };
      const stop_sync = () => {
        interrupted = true;
        if (raf_id !== 0) {
          cancelAnimationFrame(raf_id);
          raf_id = 0;
        }
        LOG.removeEventListener("wheel", stop_sync);
        LOG.removeEventListener("touchstart", stop_sync);
        LOG.removeEventListener("pointerdown", on_pointer);
        window.removeEventListener("keydown", on_key, { capture: true });
      };
      LOG.addEventListener("wheel", stop_sync, { passive: true });
      LOG.addEventListener("touchstart", stop_sync, { passive: true });
      LOG.addEventListener("pointerdown", on_pointer, { passive: true });
      window.addEventListener("keydown", on_key, { capture: true, passive: true });
      const need = start_top - target_top;
      const tick = () => {
        raf_id = 0;
        if (interrupted || !details.isConnected || FOLD_ANIMS.get(details)?.kind !== "close" || diverged()) {
          stop_sync();
          return;
        }
        const cur_h = clip.getBoundingClientRect().height;
        const shrunk = Math.max(0, start_h - cur_h);
        const next_top = need <= start_h
          ? Math.max(target_top, start_top - shrunk)
          : start_top - (shrunk / start_h) * need;
        LOG.scrollTop = next_top;
        last_top = LOG.scrollTop;
        SCROLL.y = last_top;
        raf_id = requestAnimationFrame(tick);
      };
      fold_animate(
        details,
        clip,
        false,
        true,
        () => {
          const was_interrupted = interrupted || diverged();
          stop_sync();
          if (!was_interrupted) {
            LOG.scrollTop = target_top;
            SCROLL.y = LOG.scrollTop;
          }
        },
        stop_sync,
      );
      if (!interrupted && FOLD_ANIMS.get(details)?.kind === "close") {
        raf_id = requestAnimationFrame(tick);
      }
      return;
    }
    if (ev.target.closest("a, button") !== null) {
      return;
    }
    const sum = ev.target.closest<HTMLElement>("details.work-fold > summary, details.line > summary, details.more > summary");
    const details = sum?.parentElement;
    if (sum === null || !(details instanceof HTMLDetailsElement)) {
      return;
    }
    const sel = getSelection();
    if (sel !== null && !sel.isCollapsed && sum.contains(sel.focusNode)) {
      ev.preventDefault();
      return;
    }
    if (details.classList.contains("work-fold")) {
      ev.preventDefault();
      const clip = details.querySelector<HTMLElement>(":scope > .wk-clip");
      const opening = !details.open || details.classList.contains("closing");
      const wk = details.dataset.wk ?? null;
      if (wk !== null) {
        if (opening) OPENED_WORK.add(wk);
        else OPENED_WORK.delete(wk);
      }
      if (clip !== null) {
        fold_animate(details, clip, opening, true);
      }
      return;
    }
    if (details.classList.contains("mem") && sum.dataset.act !== undefined) {
      ev.preventDefault();
      ev.stopPropagation();
      glide_stop();
      if (details.classList.contains("closing") || FOLD_ANIMS.get(details)?.kind === "close") {
        const full = details.querySelector<HTMLElement>(":scope > .full");
        if (full !== null) {
          fold_animate(details, full, true, true);
        } else {
          fold_cancel(details);
          details.classList.remove("closing");
          details.open = true;
          fold_settled(true);
        }
        return;
      }
      const action = JSON.parse(sum.dataset.act) as View.Act;
      const opening = action.$ === "Open";
      if (opening) {
        end_set(false);
        SCROLL.flushDist = 250;
        MEM_OPENING.add(action.ref);
        act(action);
        if (!LOG.hidden && shown_key() === P.shown && P.drawn === P.shown) {
          hydrate_mem_in_place(action.ref);
        }
      } else if (action.$ === "Shut") {
        const ref = action.ref;
        const full = details.querySelector<HTMLElement>(":scope > .full");
        if (full !== null) {
          fold_animate(details, full, false, true, () => {
            act({ $: "Shut", ref });
            if (!SCROLL.end || HELD.pending) {
              hydrate_mem_in_place(ref);
            }
          });
        } else {
          act(action);
          if (!SCROLL.end || HELD.pending) {
            hydrate_mem_in_place(ref);
          }
          fold_settled(true);
        }
      }
      return;
    }
    if (details.classList.contains("more")) {
      ev.preventDefault();
      const opening = !details.open || details.classList.contains("closing");
      const clip = details.previousElementSibling;
      if (clip instanceof HTMLElement && clip.classList.contains("clip")) {
        fold_animate_more(details, clip, opening);
      } else {
        glide_stop();
        if (opening) {
          end_set(false);
          SCROLL.flushDist = 250;
        }
        details.open = opening;
        fold_settled(true);
      }
      return;
    }
    if (details.classList.contains("line")) {
      ev.preventDefault();
      const opening = !details.open || details.classList.contains("closing");
      const of = details.dataset.of ?? null;
      if (of !== null) {
        if (opening) OPENED.add(of);
        else OPENED.delete(of);
        opened_keep();
      }
      if (opening) {
        let target_det = details;
        if (details.dataset.stub !== undefined) {
          target_det = stub_fill(details);
        } else {
          lazy_open(details);
        }
        const full = target_det.querySelector<HTMLElement>(":scope > .full");
        if (full !== null) {
          fold_animate(target_det, full, true, true);
        } else {
          glide_stop();
          end_set(false);
          SCROLL.flushDist = 250;
          target_det.open = true;
          fold_settled(true);
        }
      } else {
        const full = details.querySelector<HTMLElement>(":scope > .full");
        if (full !== null) {
          fold_animate(details, full, false, true, () => {
            if (details.dataset.stub !== undefined) {
              details.querySelector(":scope > .full")?.remove();
            }
          });
        } else {
          glide_stop();
          details.open = false;
          fold_settled(true);
        }
      }
    }
  }, true);
  addEventListener("resize", resized);
  ListTree.list_init($("#list .rows"), async (id, parent, index) => {
    const out = await View.post("/api/agents/" + id + "/move", { parent, index });
    if (out.ok !== true || out.error !== undefined) {
      toast(text_of(out.error) || "Couldn't move agent.");
      return false;
    }
    prefetch_invalidate();
    return true;
  });
  draw();
}

// an open menu goes with its knob, as the keyboard or a turn moves it
function pick_place(): void {
  const menu = document.querySelector<HTMLElement>("#pick .choices:popover-open");
  if (menu !== null) {
    place(menu.previousElementSibling as HTMLElement);
  }
}

function signed(): void {
  document.body.className = "";
  BOX.dataset.placeholder = View.HINT;
  P.composer = v.agent;
  if (v.held === v.agent) {
    DRAFT.rev.set(v.agent, v.draft_rev);
    DRAFT.sent.set(v.agent, v.draft);
    sessionStorage.setItem(kept("draft." + v.agent), v.draft);
    Box.box_set(v.draft, true);
  } else {
    Box.box_set(sessionStorage.getItem(kept("draft." + v.agent)) ?? "", true);
  }
  renewed();
}

function typed(): void {
  const agent = P.composer || v.agent;
  const text = Box.box_text();
  sessionStorage.setItem(kept("draft." + agent), text);
  DRAFT.dirty.set(agent, text);
  draft_soon(agent);
  for (const [item, xhr] of UPS) {
    if (!item.isConnected) {
      UPS.delete(item);
      xhr.abort();
      P.after = null;
    }
  }
  slash_draw();
  draw();
}

// the / list over the composer (#203, #238): at, the entry the arrow keys
// are on; shut, the draft+caret key Escape closed it on; picked, skills
// picked from the list in this draft, kept if the list loses them
const SLASH: { at: number; key: string; shut: string; picked: Set<string> } = { at: 0, key: "", shut: "", picked: new Set() };

function slash_now(): { text: string; caret: [number, number]; key: string } {
  const text = Box.box_text();
  if (!text.includes("/")) {
    return { text, caret: [0, 0], key: text };
  }
  const caret = Box.box_caret();
  return { text, caret, key: text + "\0" + caret[0] + ":" + caret[1] };
}

function slash_items(): View.Slash[] {
  const { text, caret, key } = slash_now();
  return !text.includes("/") || key === SLASH.shut ? [] : View.view_slash(v, text, caret);
}

function slash_draw(): void {
  const el = $("#slash");
  const raw = Box.box_text();
  if (!raw.includes("/")) {
    if (SLASH.key !== raw) {
      [SLASH.at, SLASH.key, SLASH.shut] = [0, raw, ""];
    }
    SLASH.picked.clear();
    if (!el.hidden) {
      el.hidden = true;
      markup(el, []);
      BOX.removeAttribute("aria-activedescendant");
    }
    return;
  }
  const { text, key } = slash_now();
  if (key !== SLASH.key) {
    [SLASH.at, SLASH.key, SLASH.shut] = [0, key, ""];
  }
  if (SLASH.picked.size > 0) {
    const present = new Set(View.slash_tokens(text));
    for (const name of [...SLASH.picked]) {
      if (!present.has(name)) {
        SLASH.picked.delete(name);
      }
    }
  }
  const items = slash_items();
  SLASH.at = Math.min(SLASH.at, Math.max(0, items.length - 1));
  el.hidden = items.length === 0;
  markup(el, items.map((s, k) => Html.slash_html(s, k, k === SLASH.at)));
  if (items.length === 0) {
    BOX.removeAttribute("aria-activedescendant");
  } else {
    BOX.setAttribute("aria-activedescendant", Html.slash_id(SLASH.at));
  }
  el.querySelector(".on")?.scrollIntoView({ block: "nearest" });
}

// the keys the open list takes: Up and Down move, Enter (where it sends)
// and Tab pick, Escape closes it; none of a composition's
function slash_key(ev: KeyboardEvent): boolean {
  const items = slash_items();
  if (items.length === 0 || ev.isComposing || ev.keyCode === 229) {
    return false;
  }
  if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
    SLASH.at = (SLASH.at + (ev.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
  } else if (ev.key === "Tab" || (ev.key === "Enter" && !ev.shiftKey && DESK.matches)) {
    slash_pick(items[SLASH.at].name);
  } else if (ev.key === "Escape") {
    SLASH.shut = slash_now().key;
  } else {
    return false;
  }
  slash_draw();
  return true;
}

function slash_pick(name: string): void {
  const text = Box.box_text();
  const hit = View.slash_at(text, Box.box_caret());
  if (hit === null) {
    return;
  }
  const gap = text[hit.end] === " " ? "" : " ";
  Box.box_focus();
  Box.box_place(hit.start, hit.end);
  Box.box_insert("/" + name + gap);
  if (gap === "") {
    const after = hit.start + name.length + 2;
    Box.box_place(after, after);
  }
  if (v.skills?.some((s) => s.name === name) === true) {
    SLASH.picked.add(name);
  }
  slash_draw();
}

function submit(): void {
  const stop = View.view_stoppable(v) && Box.box_blank();
  if (composer_locked() && !stop) {
    return;
  }
  if (Box.box_items().some((item) => item.dataset.state === "bad")) {
    P.after = null;
    toast(FAILED);
    return;
  }
  if (UPS.size > 0) {
    P.after = v.agent;
    toast("Sends once uploaded.");
    return;
  }
  P.after = null;
  const picked = [...SLASH.picked];
  SLASH.picked.clear();
  const agent = P.composer || v.agent;
  act({ $: "Send", text: Box.box_text(), ...(picked.length === 0 ? {} : { picked }) });
  if (!stop) {
    draft_cancel(agent);
    DRAFT.dirty.delete(agent);
    DRAFT.sent.delete(agent);
    sessionStorage.setItem(kept("draft." + agent), "");
    Box.box_set("", true);
    slash_draw();
    draw();
  }
}

function back(agent: string, sent: View.Sent, out: View.Answer): void {
  if (out.error === undefined) {
    return;
  }
  if (v.agent === agent) {
    if (Box.box_blank()) {
      Box.box_set(sent.text);
    }
  } else if ((sessionStorage.getItem(kept("draft." + agent)) ?? "").trim() === "") {
    sessionStorage.setItem(kept("draft." + agent), sent.text);
  }
  toast(out.error);
}

const FAILED = "A file in the message didn't upload: delete it (Backspace after it), then send.";

function attach(files: File[]): void {
  if (composer_locked()) {
    return;
  }
  for (const file of files) {
    const name = file.name.replace(/[[\]\\\n]/g, "") || "file";
    const ext = View.media_ext(file.name);
    const kind = ext !== "" ? View.ext_kind(ext) ?? "file" : file.type.startsWith("image/") ? "image" : "file";
    const item = Box.item_new(name, kind === "image" || kind === "video" ? URL.createObjectURL(file) : "", "up", kind, file.size);
    Box.box_put(item);
    upload(item, file);
  }
}

function upload(item: HTMLElement, file: File): void {
  const xhr = new XMLHttpRequest();
  UPS.set(item, xhr);
  Box.item_state(item, "up", "0%");
  item.style.setProperty("--part", "0%");
  xhr.open("POST", "/api/media?agent=" + encodeURIComponent(v.agent) + "&name=" + encodeURIComponent(file.name));
  xhr.upload.onprogress = (ev) => {
    const part = Math.round((ev.lengthComputable ? ev.loaded / ev.total : 0) * 100) + "%";
    Box.item_state(item, "up", part);
    item.style.setProperty("--part", part);
  };
  xhr.onloadend = () => {
    const out = upload_answer(xhr);
    if (UPS.get(item) !== xhr) {
      return;
    }
    UPS.delete(item);
    if ("url" in out) {
      if (out.w !== undefined && out.h !== undefined) {
        View.view_dim(v, out.url, out.w, out.h);
      }
      Box.item_state(item, "ok", "", out.url);
    } else {
      Box.item_state(item, "bad", "Failed");
      toast(out.error);
    }
    typed();
    if (P.after !== null && UPS.size === 0 && !composer_locked() && P.rec === null) {
      const target = P.after;
      P.after = null;
      if (target === v.agent) {
        submit();
      }
    }
  };
  xhr.send(file);
}

function upload_answer(xhr: XMLHttpRequest): { url: string; w?: number; h?: number } | { error: string } {
  let out: unknown = null;
  try {
    out = JSON.parse(xhr.responseText);
  } catch {}
  if (typeof out === "object" && out !== null && "url" in out && typeof out.url === "string") {
    const w = "w" in out && typeof out.w === "number" ? out.w : undefined;
    const h = "h" in out && typeof out.h === "number" ? out.h : undefined;
    return { url: out.url, ...(w !== undefined && h !== undefined ? { w, h } : {}) };
  }
  const why = typeof out === "object" && out !== null && "error" in out && typeof out.error === "string" ? out.error : xhr.status === 0 ? "Can't reach Ki." : "HTTP " + xhr.status;
  return { error: "Could not upload: " + why };
}

function act(a: View.Act): void {
  const agent = v.agent;
  const said = a.$ === "Send" ? a.text.trim() : "";
  if (a.$ === "Send") {
    clearTimeout(SCROLL.settle);
    SCROLL.settle = 0;
    HELD.pending = false;
    HELD.rows = false;
    SCROLL.flushDist = 250;
    end_set(true);
    SCROLL.jump = true;
  }
  P.rows = true;
  for (const msg of View.view_act(v, a)) {
    View.link_send(v, msg, a.$ === "Send" ? (out) => back(agent, a, out) : undefined, said);
  }
  draw(a.$ !== "Open" && a.$ !== "Shut");
}

function click(ev: MouseEvent): void {
  const target = ev.target as HTMLElement;
  const el = target.closest<HTMLElement>("[data-act], [data-copy], [data-go], [data-knob], [data-play], [data-restart], .choices button, .imp");
  const sel = getSelection();
  const pic = Viewer.viewer_pic(target);
  if (pic !== null && !(ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) && (sel === null || sel.isCollapsed)) {
    ev.preventDefault();
    if (!DESK.matches) {
      BOX.blur();
    }
    Viewer.viewer_open(pic, true, target);
    return;
  }
  if (el === null || (sel !== null && !sel.isCollapsed && el.contains(sel.focusNode))) {
    return;
  }
  if (el.dataset.play !== undefined) {
    if (v.tts !== true || !v.tts_key || v.agent === "") return;
    const id = Number(el.dataset.play);
    const wrap = el.closest<HTMLElement>(".reply-wrap");
    if (wrap !== null) classify_wrap(wrap);
    const raw = v.whole.get(id)?.text ?? "";
    if (raw.trim() !== "") {
      if (v.tts_speed !== undefined) Tts.tts_set_rate(v.tts_speed);
      Tts.tts_play(v.agent, v.tts_key, id, raw, v.tts_max ?? 4000, wrap, () => draw(), (msg) => toast(msg));
    }
    return;
  }
  if (el.dataset.restart !== undefined) {
    if (v.tts !== true || !v.tts_key || v.agent === "") return;
    const id = Number(el.dataset.restart);
    const wrap = el.closest<HTMLElement>(".reply-wrap");
    if (wrap !== null) classify_wrap(wrap);
    const raw = v.whole.get(id)?.text ?? "";
    if (raw.trim() !== "") {
      if (v.tts_speed !== undefined) Tts.tts_set_rate(v.tts_speed);
      Tts.tts_restart(v.agent, v.tts_key, id, raw, v.tts_max ?? 4000, wrap, () => draw(), (msg) => toast(msg));
    }
    return;
  }
  if (el.dataset.knob !== undefined) {
    place(el);
    return;
  }
  el.closest<HTMLElement>(".choices")?.hidePopover();
  const { act: a, go: path } = el.dataset;
  const text = el.dataset.copy;
  if (el.classList.contains("imp")) {
    void import_open(FORM.exec(location.pathname)?.[2] ?? v.agent);
    return;
  }
  if (path !== undefined) {
    ev.preventDefault();
    go(path);
  }
  if (a !== undefined) {
    act(JSON.parse(a) as View.Act);
  }
  if (text !== undefined) {
    navigator.clipboard.writeText(text).then(() => copied(el), () => toast("Could not copy."));
  }
}

const MENU_MIN: Record<string, number> = { "pick-mode": 148, "pick-model": 196, "pick-effort": 110 };

function place(knob: HTMLElement): void {
  const menu = document.getElementById("pick-" + (knob.dataset.knob ?? ""));
  if (menu === null || !menu.matches(":popover-open")) {
    return;
  }
  const b = knob.getBoundingClientRect();
  const pane = $("footer").getBoundingClientRect();
  const edge = 8;
  const gap = 4;
  const left = Math.max(0, pane.left) + edge;
  const right = Math.min(window.innerWidth, pane.right) - edge;
  const top = edge;
  menu.style.minWidth = Math.round(Math.max(b.width, MENU_MIN[menu.id] ?? 140)) + "px";
  menu.style.maxHeight = Math.max(100, b.top - gap - top) + "px";
  menu.style.maxWidth = Math.min(300, Math.max(140, right - left)) + "px";
  const w = menu.offsetWidth;
  const right_side = knob.dataset.knob === "model" || knob.dataset.knob === "effort";
  const ideal = b.width <= 42 ? b.left + b.width / 2 - w / 2 : right_side ? b.right - w : b.left;
  const x = Math.max(left, Math.min(ideal, right - w));
  menu.style.left = Math.round(x) + "px";
  menu.style.right = "auto";
  menu.style.top = Math.round(Math.max(top, b.top - menu.offsetHeight - gap)) + "px";
  menu.style.bottom = "auto";
  const rel = Math.max(12, Math.min(w - 12, b.left + b.width / 2 - x));
  menu.style.setProperty("--ox", Math.round(rel) + "px");
}

const RING_MS = 500;
const RING_STATE = { agent: "", w: 0, h: 0, r: 0, len: 0, s: 0, p0: 0, p1: 0, m0: 0, t0: 0, raf: 0, ready: false };

function ring_reduced(): boolean {
  return matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function ring_paint(s: number): void {
  RING_STATE.s = s;
  const shown = s > 0.15;
  RING.classList.toggle("none", !shown);
  const gap = (RING_STATE.len + 100).toFixed(2);
  const dash = shown ? `${s.toFixed(2)} ${gap}` : `0 ${gap}`;
  for (const p of RING.children) {
    (p as SVGPathElement).style.strokeDasharray = dash;
  }
}

function ring_vel(now: number): number {
  if (RING_STATE.raf === 0) return 0;
  const u = Math.max(0, Math.min(1, (now - RING_STATE.t0) / RING_MS));
  if (u >= 1) return 0;
  return (6 * u * u - 6 * u) * (RING_STATE.p0 - RING_STATE.p1) + (3 * u * u - 4 * u + 1) * RING_STATE.m0;
}

function ring_step(now: number): void {
  const u = Math.max(0, Math.min(1, (now - RING_STATE.t0) / RING_MS));
  const u2 = u * u;
  const u3 = u2 * u;
  const s = (2 * u3 - 3 * u2 + 1) * RING_STATE.p0 + (u3 - 2 * u2 + u) * RING_STATE.m0 + (-2 * u3 + 3 * u2) * RING_STATE.p1;
  ring_paint(s);
  if (u < 1) {
    RING_STATE.raf = requestAnimationFrame(ring_step);
  } else {
    RING_STATE.raf = 0;
    ring_paint(RING_STATE.p1);
  }
}

function ring_go(from: number, to: number, v_in: number, snap: boolean): void {
  if (snap || ring_reduced() || Math.abs(to - from) < 0.05) {
    if (RING_STATE.raf !== 0) {
      cancelAnimationFrame(RING_STATE.raf);
      RING_STATE.raf = 0;
    }
    RING_STATE.p0 = RING_STATE.p1 = to;
    RING_STATE.m0 = 0;
    ring_paint(to);
    return;
  }
  const delta = to - from;
  const m0 = v_in * delta > 0 ? Math.sign(delta) * Math.min(Math.abs(v_in), Math.abs(delta) * 2.4) : 0;
  RING_STATE.p0 = from;
  RING_STATE.p1 = to;
  RING_STATE.m0 = m0;
  RING_STATE.t0 = performance.now();
  ring_paint(from);
  if (RING_STATE.raf === 0) {
    RING_STATE.raf = requestAnimationFrame(ring_step);
  }
}

function ring_update(snap = false): void {
  if (LOG.hidden || !document.body.classList.contains("chat")) {
    RING_STATE.ready = false;
    return;
  }
  const { width: w, height: h } = COMP.getBoundingClientRect();
  if (w <= 0 || h <= 0) {
    RING_STATE.ready = false;
    return;
  }
  if (RING_STATE.agent !== v.agent) {
    RING_STATE.agent = v.agent;
    RING_STATE.ready = false;
  }
  const pct = v.talk === null ? 0 : View.talk_percent(v.talk);
  const ratio = v.talk === null ? 0 : v.talk.input > 0 ? v.talk.tokens / v.talk.input : v.talk.used;
  RING.classList.toggle("warm", ratio >= 0.5 && ratio < 0.8);
  RING.classList.toggle("hot", ratio >= 0.8);
  RING.setAttribute("aria-valuenow", String(pct));

  const i = 1;
  const x = w - i;
  const y = h - i;
  const rad = parseFloat(getComputedStyle(COMP).borderTopLeftRadius) || 17;
  const r = Math.max(0, Math.min(rad - i, y / 2, x / 2));
  const c = w / 2;
  const arc = (ax: number, ay: number, sweep: number) => `A${r} ${r} 0 0 ${sweep} ${ax} ${ay}`;
  const paths = [
    `M${c} ${y}H${x - r}${arc(x, y - r, 0)}V${i + r}${arc(x - r, i, 0)}H${c}`,
    `M${c} ${y}H${i + r}${arc(i, y - r, 1)}V${i + r}${arc(i + r, i, 1)}H${c}`,
  ];
  const resized = Math.abs(w - RING_STATE.w) >= 0.5 || Math.abs(h - RING_STATE.h) >= 0.5 || Math.abs(r - RING_STATE.r) >= 0.5;
  let len = RING_STATE.len;
  if (resized || !RING_STATE.ready) {
    const kids = RING.children;
    kids[0].setAttribute("d", paths[0]);
    kids[1].setAttribute("d", paths[1]);
    len = (kids[0] as SVGPathElement).getTotalLength();
  }
  const target = pct <= 0 ? 0 : pct >= 100 ? len + 1 : len * (pct / 100);
  if (!RING_STATE.ready) {
    RING_STATE.w = w;
    RING_STATE.h = h;
    RING_STATE.r = r;
    RING_STATE.len = len;
    RING_STATE.ready = true;
    ring_go(target, target, 0, true);
    return;
  }
  let cur = RING_STATE.s;
  let vel = ring_vel(performance.now());
  if (resized) {
    const dw = w - RING_STATE.w;
    const dh = h - RING_STATE.h;
    if (Math.abs(dw) < 0.5 && Math.abs(dh) >= 0.5) {
      if (pct >= 100 && cur >= RING_STATE.len - 0.5) {
        cur = len + 1;
      } else {
        const q = (Math.PI / 2) * RING_STATE.r;
        const side_end = Math.max(0, RING_STATE.w / 2 - i - RING_STATE.r) + q + Math.max(0, RING_STATE.h - 2 * i - 2 * RING_STATE.r);
        if (cur >= side_end + q) {
          cur = Math.max(0, Math.min(len, cur + dh));
        } else if (cur > side_end && q > 0) {
          cur = Math.max(0, Math.min(len, cur + ((cur - side_end) / q) * dh));
        } else {
          cur = Math.max(0, Math.min(len, cur));
        }
      }
    } else if (RING_STATE.len > 0) {
      cur = Math.max(0, Math.min(len + 1, cur * (len / RING_STATE.len)));
      vel = 0;
    }
    RING_STATE.w = w;
    RING_STATE.h = h;
    RING_STATE.r = r;
    RING_STATE.len = len;
  }
  if (!resized && Math.abs(target - RING_STATE.p1) < 0.05 && (RING_STATE.raf !== 0 || Math.abs(target - RING_STATE.s) < 0.05)) {
    return;
  }
  ring_go(cur, target, vel, snap);
}

function field_edges(): void {
  BOX.classList.toggle("above", BOX.scrollTop > 1);
  BOX.classList.toggle("below", BOX.scrollTop + BOX.clientHeight < BOX.scrollHeight - 1);
}

function ring_fit(): void {
  ring_update();
  field_edges();
}

function roam(ev: KeyboardEvent): void {
  const menu = (ev.target as HTMLElement).closest<HTMLElement>(".choices");
  if (menu !== null && ev.key === "Tab" && ev.shiftKey && ev.target === menu.querySelector("button")) {
    ev.preventDefault();
    menu.hidePopover();
    (menu.previousElementSibling as HTMLElement).focus();
    return;
  }
  if (menu === null || !["ArrowDown", "ArrowUp", "Home", "End"].includes(ev.key)) {
    return;
  }
  ev.preventDefault();
  const rows = [...menu.querySelectorAll<HTMLElement>("button")];
  const n = rows.length;
  const at = rows.indexOf(document.activeElement as HTMLElement);
  const to: Record<string, number> = { ArrowDown: at + 1, ArrowUp: at - 1 + n, Home: 0, End: n - 1 };
  rows[to[ev.key] % n].focus();
}

function left(ev: FocusEvent): void {
  const menu = (ev.target as HTMLElement).closest<HTMLElement>(".choices:popover-open");
  const to = ev.relatedTarget as Node | null;
  if (menu !== null && to !== null && !menu.contains(to) && to !== menu.previousElementSibling) {
    menu.hidePopover();
  }
}


type ModelMod = typeof import("./model.ts");
let MODEL_MOD: Promise<ModelMod> | null = null;
let MODEL_ON = false;

function models(): void {
  const has = document.querySelector("#log .media.model") !== null;
  if (!has && !MODEL_ON) {
    return;
  }
  MODEL_ON = true;
  const url = "/model.js";
  MODEL_MOD ??= (import(url) as Promise<ModelMod>).catch((err: unknown) => {
    MODEL_MOD = null;
    throw err;
  });
  void MODEL_MOD.then((mod) => mod.sync(LOG)).catch(() => {
    for (const el of document.querySelectorAll<HTMLElement>("#log .media.model")) {
      el.classList.add("err");
      const reset = el.querySelector<HTMLButtonElement>(".model-reset");
      if (reset !== null) {
        reset.hidden = true;
      }
      const note = el.querySelector<HTMLElement>(".model-note");
      if (note !== null) {
        note.textContent = "Could not load 3D viewer.";
        note.hidden = false;
      }
    }
  });
}

const PAGE_MAX = 100_000;

window.addEventListener("message", (e: MessageEvent) => {
  if (e.origin !== "null" || e.source === null) {
    return;
  }
  const d: unknown = e.data;
  if (typeof d !== "object" || d === null || !("ki_page" in d) || d.ki_page !== true || !("height" in d) || typeof d.height !== "number" || !Number.isFinite(d.height) || d.height < 0) {
    return;
  }
  const fill = "fill" in d && d.fill === true;
  for (const f of document.querySelectorAll<HTMLIFrameElement>("#log iframe.page")) {
    if (f.contentWindow === e.source) {
      if (!fill) {
        page_apply(f, Math.ceil(Math.min(d.height, PAGE_MAX)));
      }
      return;
    }
  }
});

const PENDING_PAGES = new Map<HTMLIFrameElement, number>();

function page_apply_now(f: HTMLIFrameElement, h: number): void {
  const cap = parseFloat(getComputedStyle(f).maxHeight);
  if (Number.isFinite(cap) && cap > 0 && h >= cap - 1) {
    if (f.style.height !== "") {
      f.style.height = "";
    }
  } else {
    const next = h + "px";
    if (f.style.height !== next) {
      f.style.height = next;
    }
  }
}

function page_apply(f: HTMLIFrameElement, h: number): void {
  if (!SCROLL.end && !LOG.hidden) {
    PENDING_PAGES.set(f, h);
    return;
  }
  PENDING_PAGES.delete(f);
  page_apply_now(f, h);
}

function pages_flush(): void {
  if (PENDING_PAGES.size === 0) return;
  const todo = [...PENDING_PAGES.entries()];
  PENDING_PAGES.clear();
  for (const [f, h] of todo) {
    if (f.isConnected) {
      page_apply_now(f, h);
    }
  }
}

function pages_fit(): void {
  for (const f of document.querySelectorAll<HTMLIFrameElement>("#log iframe.page")) {
    const cap = parseFloat(getComputedStyle(f).maxHeight);
    const cur = parseFloat(f.style.height);
    if (f.style.height !== "" && Number.isFinite(cap) && cap > 0 && Number.isFinite(cur) && cur >= cap - 1) {
      f.style.height = "";
    }
  }
}

// where the reader is: the innermost block at the viewport's vertical center,
// its px offset from that center, and the share of its height (#127, #317)
type Spot = { el: Element; offset: number; share: number };

const BLOCK_TAGS = new Set(["DIV", "P", "DETAILS", "SUMMARY", "BLOCKQUOTE", "UL", "OL", "LI", "PRE", "H1", "H2", "H3", "H4", "H5", "H6", "TABLE", "IFRAME", "VIDEO"]);
const LEAF_BLOCKS = new Set(["PRE", "TABLE", "IFRAME", "VIDEO"]);

function find_at(count: number, at: (i: number) => Element, mid: number): Element | null {
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    let r = m;
    let box = at(r).getBoundingClientRect();
    while (box.height <= 0 && ++r < hi) {
      box = at(r).getBoundingClientRect();
    }
    if (r >= hi || box.bottom > mid) {
      hi = m;
    } else {
      lo = r + 1;
    }
  }
  for (let i = lo; i < count; i++) {
    const el = at(i);
    if (el.getBoundingClientRect().height > 0) {
      return el;
    }
  }
  for (let i = Math.min(lo, count) - 1; i >= 0; i--) {
    const el = at(i);
    if (el.getBoundingClientRect().height > 0) {
      return el;
    }
  }
  return null;
}

function spot(mid?: number): Spot | null {
  const rect = LOG.getBoundingClientRect();
  const line = mid ?? rect.top + rect.height / 2;
  const rc = ROWS_EL.children;
  const tc = TAIL_EL.children;
  const n = rc.length + tc.length;
  if (n === 0) {
    return null;
  }
  let el: Element | null = find_at(n, (i) => (i < rc.length ? rc[i] : tc[i - rc.length]), line);
  if (el === null) {
    return null;
  }
  for (;;) {
    if (LEAF_BLOCKS.has(el.tagName) || el.classList.contains("pics") || el.classList.contains("media")) {
      break;
    }
    const kids: HTMLCollection = el.children;
    if (kids.length === 0) {
      break;
    }
    let kid: Element | null = null;
    if (kids.length > 8) {
      const cand = find_at(kids.length, (i) => kids[i], line);
      if (cand !== null && (BLOCK_TAGS.has(cand.tagName) || cand.classList.contains("media"))) {
        const b = cand.getBoundingClientRect();
        if (b.bottom > line) {
          kid = cand;
        }
      }
    } else {
      for (let i = 0; i < kids.length; i++) {
        const k = kids[i];
        if (!BLOCK_TAGS.has(k.tagName) && !k.classList.contains("media")) {
          continue;
        }
        const b = k.getBoundingClientRect();
        if (b.height > 0 && b.bottom > line) {
          kid = k;
          break;
        }
      }
    }
    if (kid === null) {
      break;
    }
    el = kid;
  }
  const box = el.getBoundingClientRect();
  if (box.height <= 0) {
    return null;
  }
  const offset = line - box.top;
  return { el, offset, share: Math.max(0, Math.min(1, offset / box.height)) };
}

function spot_track(): void {
  const rect = LOG.getBoundingClientRect();
  const mid = rect.top + rect.height / 2;
  const at = SCROLL.at;
  if (at !== null && at.el.isConnected) {
    const box = at.el.getBoundingClientRect();
    if (box.height > 0 && box.top <= mid && box.bottom > mid) {
      at.offset = mid - box.top;
      at.share = Math.max(0, Math.min(1, at.offset / box.height));
      return;
    }
  }
  SCROLL.at = spot(mid);
}

function dist_from_bottom(): number {
  return Math.max(0, PIN_END.getBoundingClientRect().bottom - LOG.getBoundingClientRect().bottom);
}

function end_set(on: boolean): void {
  SCROLL.end = on;
  LOG.classList.toggle("follow", on);
  if (on && PENDING_PAGES.size > 0) {
    pages_flush();
  }
}

function follow_snap(): void {
  if ((LOG.scrollTop < 1 && LOG.scrollHeight > LOG.clientHeight) || dist_from_bottom() > 2) {
    to_end();
  }
}

function spot_sync(): void {
  SCROLL.at = SCROLL.end || LOG.hidden ? null : spot();
}

function find_row_by_ref(rows: View.Row[], ref: string): View.Row | null {
  for (const r of rows) {
    if (r.$ === "Sum") {
      if (r.ref === ref) return r;
      if (r.rows !== null) {
        const hit = find_row_by_ref(r.rows, ref);
        if (hit !== null) return hit;
      }
    }
  }
  return null;
}

function find_row_by_line(rows: View.Row[], id: number | null, of: string | null): View.Row | null {
  for (const r of rows) {
    if (r.$ === "Line") {
      const call = r.rows[0];
      const r_of = call.$ === "Msg" ? (call.of ?? null) : null;
      if ((id !== null && r.id === id) || (of !== null && r_of === of)) {
        return r;
      }
    } else if (r.$ === "Work") {
      const hit = find_row_by_line(r.rows, id, of);
      if (hit !== null) return hit;
    } else if (r.$ === "Sum" && r.rows !== null) {
      const hit = find_row_by_line(r.rows, id, of);
      if (hit !== null) return hit;
    }
  }
  return null;
}

function held_sig_sync(): void {
  const body_sig = [...ROWS_EL.children].map((c) => MARKUP.get(c) ?? "").join("\0");
  const tail_sig = [...TAIL_EL.children].map((c) => MARKUP.get(c) ?? "").join("\0");
  HELD.body_sig = body_sig;
  HELD.sig = body_sig + "\x01" + tail_sig;
}

function escape_re(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function patch_stub_markup(top: Element, raw_stub: string, id: string | undefined, new_sub_html: string): void {
  const cur = MARKUP.get(top);
  if (cur === undefined) return;
  const id_pat = id !== undefined ? `(?=[^>]*\\bdata-a="${escape_re(id)}")` : "";
  const re = new RegExp(`<details\\b${id_pat}[^>]*\\bdata-stub="${escape_re(raw_stub)}"[^>]*>[\\s\\S]*?<\\/details>`);
  const patched = cur.replace(re, () => new_sub_html);
  if (patched !== cur) {
    MARKUP.set(top, patched);
  }
}

function top_child_of(container: Element, el: Element): Element | null {
  let cur: Element | null = el;
  while (cur !== null && cur.parentElement !== container) {
    cur = cur.parentElement;
  }
  return cur;
}

function hydrate_mem_in_place(ref: string): void {
  const body = View.view_body(v);
  const row = find_row_by_ref(body, ref);
  if (row === null) return;
  for (const s of ROWS_EL.querySelectorAll<HTMLElement>("details.mem > summary[data-act]")) {
    try {
      const parsed = JSON.parse(s.dataset.act ?? "") as { ref?: string };
      if (parsed.ref === ref && s.parentElement instanceof HTMLDetailsElement) {
        const det = s.parentElement;
        const prev_full = det.open ? det.querySelector<HTMLElement>(":scope > .full") : null;
        const from_h = prev_full?.getBoundingClientRect().height ?? 0;
        const new_html = Html.row_html(row);
        const top_before = top_child_of(ROWS_EL, det);
        const next = morph(det, new_html);
        if (next !== det) {
          det.replaceWith(next);
        }
        const top = top_before === det ? next : top_before;
        if (top !== null && top !== next && top instanceof HTMLDetailsElement && top.classList.contains("mem")) {
          const top_sum = top.querySelector<HTMLElement>(":scope > summary[data-act]");
          if (top_sum?.dataset.act !== undefined) {
            try {
              const top_ref = (JSON.parse(top_sum.dataset.act) as { ref?: string }).ref;
              if (top_ref !== undefined) {
                const top_row = find_row_by_ref(body, top_ref);
                if (top_row !== null) {
                  MARKUP.set(top, Html.row_html(top_row));
                }
              }
            } catch {}
          }
        }
        held_sig_sync();
        Box.box_sizes(next);
        tts_rebind();
        if (next instanceof HTMLDetailsElement && next.open) {
          const full = next.querySelector<HTMLElement>(":scope > .full");
          if (full !== null) {
            const first_open = MEM_OPENING.delete(ref);
            fold_grow(next, full, first_open ? 0 : from_h);
          } else {
            MEM_OPENING.delete(ref);
            fold_settled(true);
          }
        } else {
          MEM_OPENING.delete(ref);
          fold_settled(true);
        }
        SCROLL.y = LOG.scrollTop;
        return;
      }
    } catch {}
  }
}

function hydrate_one_stub(d: HTMLDetailsElement, snap: { body: View.Row[]; tail: View.Row[] }, animate_grow: boolean): HTMLDetailsElement {
  const raw_stub = d.dataset.stub;
  const ids = stub_ids_of(d);
  if (raw_stub === undefined || ids.length === 0 || !ids.every((id) => v.whole.get(id)?.stub === undefined)) {
    return d;
  }
  const in_tail = TAIL_EL.contains(d);
  const container = in_tail ? TAIL_EL : ROWS_EL;
  const id_str = d.dataset.a;
  const id = id_str !== undefined ? Number(id_str) : null;
  const of = d.dataset.of ?? null;
  const row = in_tail
    ? (find_row_by_line(snap.tail, id, of) ?? find_row_by_line(snap.body, id, of))
    : (find_row_by_line(snap.body, id, of) ?? find_row_by_line(snap.tail, id, of));
  if (row === null) {
    return d;
  }
  const prev_full = d.querySelector<HTMLElement>(":scope > .full");
  const from_h = prev_full?.getBoundingClientRect().height ?? 0;
  const new_html = Html.row_html(row);
  const top_before = top_child_of(container, d);
  const next = morph(d, new_html);
  if (next !== d) {
    d.replaceWith(next);
  }
  if (top_before !== null && top_before !== d) {
    patch_stub_markup(top_before, raw_stub, id_str, new_html);
  }
  held_sig_sync();
  Box.box_sizes(next);
  if (animate_grow && next instanceof HTMLDetailsElement && next.open) {
    const full = next.querySelector<HTMLElement>(":scope > .full");
    if (full !== null) {
      fold_grow(next, full, from_h);
    }
  }
  SCROLL.y = LOG.scrollTop;
  return next instanceof HTMLDetailsElement ? next : d;
}

function hydrate_stubs_in_place(): void {
  const open_stubs = [
    ...ROWS_EL.querySelectorAll<HTMLDetailsElement>("details.line[open][data-stub]"),
    ...TAIL_EL.querySelectorAll<HTMLDetailsElement>("details.line[open][data-stub]"),
  ];
  if (open_stubs.length === 0) return;
  let snap: { body: View.Row[]; tail: View.Row[] } | null = null;
  for (const d of open_stubs) {
    const ids = stub_ids_of(d);
    if (ids.length === 0 || !ids.every((id) => v.whole.get(id)?.stub === undefined)) {
      continue;
    }
    snap ??= View.view_snapshot(v);
    hydrate_one_stub(d, snap, true);
  }
}

function down_sync(): void {
  const btn = $(".down");
  btn.hidden = SCROLL.end && !HELD.pending;
  btn.classList.toggle("has-held", HELD.pending);
  const label = HELD.pending ? "New messages — jump to bottom" : "Down to the end";
  if (btn.title !== label) btn.title = label;
  if (btn.getAttribute("aria-label") !== label) btn.setAttribute("aria-label", label);
}

// a narrower window wraps text into more lines; hold the reader's fractional
// spot steady when scrolled up (#127)
function resized(): void {
  const at = SCROLL.at;
  const turned = innerWidth !== SCROLL.wide;
  SCROLL.wide = innerWidth;
  if (turned) {
    glide_stop();
  }
  if (!turned || at === null || !at.el.isConnected || SCROLL.end || LOG.hidden) {
    return;
  }
  // route() sets body.wide only on WIDE.onchange, after this; until then
  // a .wide body that isn't wide has the list in the flow above the chat
  document.body.classList.toggle("wide", WIDE.matches);
  const rect = LOG.getBoundingClientRect();
  const mid = rect.top + rect.height / 2;
  const box = at.el.getBoundingClientRect();
  LOG.scrollTop += box.top + at.share * box.height - mid;
  SCROLL.y = LOG.scrollTop;
  spot_sync();
}

function copied(button: HTMLElement): void {
  button.innerHTML = Html.CHECK;
  setTimeout(() => (button.innerHTML = Html.SHEETS), 1200);
}

function mic_cancel(): void {
  if (P.asking === null) {
    return;
  }
  const ask = P.asking;
  P.asking = null;
  ask.abort();
}

function mic_discard(): void {
  mic_cancel();
  if (P.rec === null) {
    return;
  }
  const { rec, agent } = P.rec;
  P.rec = null;
  rec.cancel();
  View.link_fire(v, { $: "recording", agent, on: false });
  draw();
}

function mic_stop(send = false): void {
  mic_cancel();
  if (P.rec === null) {
    return;
  }
  const { rec, agent, at, base } = P.rec;
  P.rec = null;
  P.encoding.add(agent);
  const rev = agent === v.agent && v.draft === base ? (DRAFT.rev.get(agent) ?? v.draft_rev) : -1;
  void rec.stop().then((wav) => {
    if (wav === null) {
      View.link_fire(v, { $: "recording", agent, on: false });
      toast("No words heard.");
    } else {
      words(wav, agent, at, rev, send);
    }
  }).catch(() => {
    View.link_fire(v, { $: "recording", agent, on: false });
    toast("Couldn't encode the recording.");
  }).finally(() => {
    P.encoding.delete(agent);
    draw();
  });
}

async function mic(): Promise<void> {
  Tts.tts_stop();
  if (composer_locked() && P.rec?.agent !== v.agent) {
    return;
  }
  if (P.rec !== null || P.asking !== null) {
    mic_stop();
    draw();
    return;
  }
  const agent = v.agent;
  draft_flush(agent);
  const at = Box.box_caret()[0];
  const base = Box.box_text();
  const ask = new AbortController();
  P.asking = ask;
  let rec: Voice.Recorder | null = null;
  try {
    rec = await Voice.start(ask.signal, (why) => {
      if (rec === null || P.rec?.rec !== rec) {
        return;
      }
      if (why === "error") {
        P.rec = null;
        View.link_fire(v, { $: "recording", agent, on: false });
        rec.cancel();
        draw();
        toast("Ki can't use the microphone.");
        return;
      }
      mic_stop();
      draw();
    });
  } catch {
    if (P.asking === ask) {
      P.asking = null;
    }
    if (!ask.signal.aborted) {
      toast("Ki can't use the microphone.");
    }
    return;
  }
  if (P.asking === ask) {
    P.asking = null;
  }
  if (rec === null) {
    return;
  }
  // (it may have gone while the browser asked)
  const button = $(".mic", HTMLButtonElement);
  if (ask.signal.aborted || P.rec !== null || v.agent !== agent || v.voice === false || document.hidden || composer_locked() || !button.checkVisibility()) {
    rec.cancel();
    return;
  }
  P.rec = { rec, agent, at, base };
  View.link_fire(v, { $: "recording", agent, on: true });
  draw();
  meter(rec);
}

function meter(rec: Voice.Recorder): void {
  const probe = rec.probe;
  const buf = new Uint8Array(probe.fftSize);
  const canvas = $(".voice canvas", HTMLCanvasElement);
  const pen = must(canvas.getContext("2d"), "a 2d canvas");
  const levels: number[] = [];
  const start = performance.now();
  $(".voice span").textContent = "0:00";
  const frame = (now: number): void => {
    if (P.rec?.rec !== rec) {
      return;
    }
    probe.getByteTimeDomainData(buf);
    const power = buf.reduce((sum, b) => sum + ((b - 128) / 128) ** 2, 0) / buf.length;
    const level = Math.min(1, Math.sqrt(power) * 5);
    const elapsed = Math.max(0, now - start);
    const slot = Math.floor(elapsed / 50);
    levels[slot] = Math.max(levels[slot] ?? 0, level);
    const secs = Math.floor(elapsed / 1000);
    $(".voice span").textContent = Math.floor(secs / 60) + ":" + String(secs % 60).padStart(2, "0");
    const dpr = devicePixelRatio;
    const w = (canvas.width = canvas.clientWidth * dpr);
    const h = (canvas.height = canvas.clientHeight * dpr);
    pen.fillStyle = getComputedStyle(canvas).color;
    const step = 5 * dpr;
    for (let i = 0; i * step < w && slot - i >= 0; i++) {
      const bar = Math.max(2 * dpr, (levels[slot - i] ?? 0) * h);
      pen.fillRect(w - (i + 1) * step, (h - bar) / 2, 3 * dpr, bar);
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

function words(audio: Blob, agent: string, at: number, rev: number, send = false): void {
  const act: View.Client = { $: "voice", type: audio.type, body: () => audio, agent, ...(rev >= 0 ? { at, rev } : {}), tab: v.tab, ...(send ? { send: true } : {}) };
  View.link_send(v, act, (out) => heard(agent, out));
  draw();
}

function heard(agent: string, out: View.Answer): void {
  if (out.going !== true) {
    View.link_fire(v, { $: "recording", agent, on: false });
  }
  if (out.error !== undefined) {
    toast(out.error);
  }
  draw();
}

function connect(): void {
  // offline counts from the link's first try, not from the page's load
  // (#178): a slow sign-in check on a waking phone came first; and an app
  // opened is a phone woken, its network maybe not back yet (#185)
  v.down = Date.now();
  v.woke = Date.now();
  View.link_open(v, {
    open : (query) => new WebSocket(location.origin.replace(/^http/, "ws") + "/ws" + query),
    post : (path, body) => fetch(path, { method: "POST", body: body as BodyInit }),
    hear : hear,
    lost : lost,
  });
  setTimeout(() => {
    stub_refresh();
    draw();
  }, View.GRACE + 100);
}

// the agent whose chat is on screen, if one is: not the list, Settings or
// a memory page
function on_screen(): string | null {
  return document.visibilityState === "visible" && !$("#log").hidden ? v.agent : null;
}

// all of Ki's notifications, once the app is in view on any page (#178)
function notes_close(): void {
  if (document.visibilityState === "visible") {
    navigator.serviceWorker?.ready.then((reg) => reg.getNotifications()).then((notes) => notes.forEach((n) => n.close())).catch(() => {});
  }
}

type Use = typeof View.ACTIVE | typeof View.FOCUSED | typeof View.IDLE;

function in_use(off = false): void {
  const focused = !off && document.visibilityState === "visible" && document.hasFocus();
  const state: Use = !focused ? View.IDLE : on_screen() !== null ? View.ACTIVE : View.FOCUSED;
  const ws = v.ws;
  if (ws === null || !v.up || ws.readyState !== WebSocket.OPEN || (ws === P.used.ws && state === P.used.state && v.agent === P.used.agent && (state === View.IDLE || Date.now() - P.used.at < View.USE_PING))) {
    return;
  }
  ws.send(state);
  P.used = { ws, state, at: Date.now(), agent: v.agent };
}

// after a sleep a request can hang on a dead connection: one that takes
// longer counts as unanswered
function me(): Promise<Response | null> {
  return fetch("/api/me", { signal: AbortSignal.timeout(ME_WAIT) }).catch(() => null);
}

const ME_BACKOFF = { at: 0, step: 0, in: false, gen: 0 };

// a sign-in that ended sends to the start, with nothing of the session
// left on screen or in the browser (#185); the link tries again meanwhile
function lost(up: boolean): void {
  BODY.asked.clear();
  BODY.want.clear();
  stub_refresh();
  draw();
  setTimeout(() => {
    stub_refresh();
    draw();
  }, View.GRACE + 100);
  if (up) {
    ME_BACKOFF.at = 0;
    ME_BACKOFF.step = 0;
    ME_BACKOFF.gen++;
    return;
  }
  if (ME_BACKOFF.in || Date.now() < ME_BACKOFF.at) {
    return;
  }
  const gen = ME_BACKOFF.gen;
  ME_BACKOFF.in = true;
  void me().then((res) => {
    ME_BACKOFF.in = false;
    if (res !== null && res.status === 401) {
      signed_out();
      return;
    }
    if (gen === ME_BACKOFF.gen) {
      ME_BACKOFF.step++;
      ME_BACKOFF.at = Date.now() + Math.min(30000, View.RETRY * 2 ** (ME_BACKOFF.step - 1));
    }
  });
}

function hear(msg: View.Server): void {
  if (SLIDE_HOLD) {
    DEFERRED.push(msg);
    return;
  }
  hear_now(msg);
}

function hear_now(msg: View.Server): void {
  if (msg.$ === "error" && v.refused !== null) {
    const old = v.refused.old;
    if (old && msg.build !== undefined) {
      unsent_back();
      v.build = msg.build;
      renew_due(msg.build);
    }
    if (!RENEW.due || !renew_free()) {
      toast(old ? OLDER : msg.text, true, old ? ["Reload", () => {
        unsent_back(true);
        location.reload();
      }] : undefined);
    }
    draw();
    return;
  }
  if (msg.$ === "view") {
    ME_BACKOFF.at = 0;
    ME_BACKOFF.step = 0;
    ME_BACKOFF.gen++;
    if (v.refused !== null) {
      $("#toast").hidden = true;
    }
    if (v.ws !== null && v.ws !== P.retried) {
      const again = P.retried !== null;
      P.retried = v.ws;
      images_retry();
      FACES_KEY = "";
      if (again) {
        FACES_ACTIVE = "";
        prefetch_invalidate();
      }
      if (v.team.length > 0) {
        faces_sync(v.team);
      }
    }
  }
  if (v.ws !== P.used.ws) {
    in_use();
  }
  const sent = JSON.stringify(v.sent);
  const bg = JSON.stringify(v.bg);
  const was_busy = v.busy;
  const was_split = v.busy || v.live.length > 0;
  const agent = v.agent;
  for (const out of View.view_hear(v, msg)) {
    View.link_send(v, out);
  }
  if (msg.$ === "view") {
    body_sync();
    if (P.rec !== null) {
      View.link_fire(v, { $: "recording", agent: P.rec.agent, on: true });
    }
  }
  const switched = v.agent !== agent;
  if (switched) {
    composer_switch(P.composer || agent, v.agent);
  }
  if (msg.$ === "team") {
    Html.team_set(v.team);
    faces_sync(v.team);
    copy_keys().filter((k) => !v.team.some((m) => k.slice(COPY.length).split("/")[0] === m.id)).forEach((k) => localStorage.removeItem(k));
    start(v.team);
    if (location.pathname === "/" && WIDE.matches && !v.team.some((m) => m.id === v.agent && m.archived === 0)) {
      route();
    }
    if (location.pathname === "/settings") {
      archived_draw();
    }
  }
  // the server's own pick for an agent it doesn't have; not a chat that
  // was asked for and hasn't come yet, while the screen is going to it
  if (switched) {
    if (AGENT.test(location.pathname) && !FORM.test(location.pathname)) {
      history.replaceState({ chain: depth("/a/" + v.agent) }, "", "/a/" + v.agent);
    }
    in_use();
  }
  const split_changed = (v.busy || v.live.length > 0) !== was_split;
  P.rows ||= msg.$ === "state"
    ? JSON.stringify(v.sent) !== sent || v.busy !== was_busy || split_changed || JSON.stringify(v.bg) !== bg
    : msg.$ === "live" || msg.$ === "delta"
      ? split_changed
      : msg.$ !== "draft";
  if (msg.$ === "state") {
    if (msg.agent === undefined || msg.agent === v.agent) {
      if (v.tts_speed !== undefined) {
        Tts.tts_set_rate(v.tts_speed);
      }
      const active = Tts.tts_active_info();
      if (v.tts !== true) {
        if (active !== null) Tts.tts_stop();
      } else if (active !== null && active.agent === v.agent && (!v.tts_key || active.tts_key !== v.tts_key)) {
        Tts.tts_stop();
      }
      draft_from_state(v.agent, v.draft, v.draft_rev);
    }
    renew_due(msg.build);
  } else if (msg.$ === "draft") {
    const target = msg.agent ?? v.on;
    if (target !== "") {
      draft_from_server(target, msg.text, msg.rev, msg.by, msg.caret);
    }
  }
  const active = !switched && v.on === v.agent;
  if (active && (msg.$ === "state" || msg.$ === "view" || msg.$ === "entry" || msg.$ === "live" || (msg.$ === "delta" && msg.fresh))) {
    const snap = View.view_snapshot(v);
    track_work_times(v.agent, snap.body, snap.tail);
  }
  if (active && (!SCROLL.end || HELD.pending) && !LOG.hidden && shown_key() === P.shown && P.drawn === P.shown) {
    if (msg.$ === "zoom") {
      hydrate_mem_in_place(msg.ref);
    } else if (msg.$ === "entry" || (msg.$ === "know" && msg.whole !== undefined && Object.keys(msg.whole).length > 0)) {
      hydrate_stubs_in_place();
    }
  }
  draw(msg.$ !== "zoom");
  clearTimeout(P.copy);
  P.copy = setTimeout(copy_keep, COPY_AFTER) as unknown as number;
}

// the link is shut for good: messages it holds go back to each chat's
// draft, before what was typed since, for the user to send again after the reload
function unsent_back(force = false): void {
  const says = v.out.filter((p) => p.msg.$ === "say" && (force || p.msg.agent !== v.agent || UPS.size === 0));
  v.out = v.out.filter((p) => p.msg.$ === "voice" || p.msg.$ === "import" || (p.msg.$ === "say" && !says.includes(p)));
  const by = new Map<string, string[]>();
  for (const p of says) {
    const list = by.get(p.msg.agent) ?? [];
    list.push(p.said);
    by.set(p.msg.agent, list);
  }
  for (const [agent, texts] of by) {
    if (agent === v.agent) {
      Box.box_set([...texts, Box.box_text()].filter((t) => t.trim() !== "").join("\n\n"));
    } else {
      const key = kept("draft." + agent);
      const draft = sessionStorage.getItem(key) ?? "";
      sessionStorage.setItem(key, [...texts, draft].filter((t) => t.trim() !== "").join("\n\n"));
    }
  }
}

function importer(): void {
  const form = $("#import form", HTMLFormElement);
  const dir  = $("#import [name=dir]", HTMLInputElement);
  const zip  = $("#import [name=zip]", HTMLInputElement);
  $(".pickdir").onclick = () => dir.click();
  for (const src of import_srcs()) {
    const pick = find(src, ".pickzip", HTMLButtonElement);
    pick.onclick = () => zip.click();
    pick.title = "From the website: " + Import.EXPORTS[src.dataset.app ?? ""] + ", which emails you a zip.";
  }
  $("#import").onclick = (ev) => (ev.target as HTMLElement).closest(".skip") && $("#import").hidePopover();
  $("#import .prog .sub").textContent = Import.MIDWAY;
  $("#import .flow").onclick = import_flow;
  $("#import").ontoggle = (ev) => {
    if (ev.newState === "closed") {
      IMPORT.step = IMPORT.step === "done" ? "" : IMPORT.step;
    }
    import_draw("");
  };
  form.oninput = (ev) => {
    const box = ev.target as HTMLInputElement;
    if (box.name === "session") {
      box.checked ? IMPORT.off.delete(box.value) : IMPORT.off.add(box.value);
    }
    import_draw("");
  };
  dir.onchange = async () => {
    const all = [...(dir.files ?? [])];
    const into = IMPORT.found;
    const files = all.filter((f) => Import.import_file(f.webkitRelativePath));
    const found: Import.Session[] = [];
    let moved = 0;
    const reading = (k: number) => "Reading " + k + " of " + files.length + " files…";
    import_draw(reading(1));
    for (const [k, f] of files.entries()) {
      if (into === IMPORT.found) {
        $("#import .guess").textContent = reading(k + 1);
      }
      const s = await import_copy(f).then((b) => Import.import_session(b, "log"), () => undefined);
      moved += s === undefined ? 1 : 0;
      found.push(...(s ? [s] : []));
    }
    dir.value = "";
    import_took(into, all[0]?.webkitRelativePath.split("/")[0] ?? "", { sessions: found, moved }, found.length > 0 ? "" : NONE);
  };
  zip.onchange = async () => {
    const into = IMPORT.found;
    for (const f of zip.files ?? []) {
      if (into === IMPORT.found) {
        import_draw("Reading " + f.name + "…");
      }
      try {
        const found = await Import.import_export(await import_copy(f));
        import_took(into, f.name, { sessions: found, moved: 0 }, found.length > 0 ? "" : "No chats in " + f.name + ".");
      } catch (e) {
        import_took(into, f.name, { sessions: [], moved: 0 }, f.name + ": " + (e as Error).message);
      }
    }
    zip.value = "";
  };
  form.onsubmit = (ev) => {
    ev.preventDefault();
    import_send();
  };
}

function import_flow(): void {
  View.link_send(v, { $: "go", on: Boolean(v.importing?.why) }, (out) => out.error && toast(out.error));
}

// only the last asked opens, and only while its agent's page is open; for
// another agent than the last, afresh
async function import_open(agent: string): Promise<void> {
  const ask = ++IMPORT.asks;
  const done = (await fetch("/api/imported?agent=" + encodeURIComponent(agent)).then((res) => res.json()).catch(() => ({}))) as Import.Done;
  if (ask !== IMPORT.asks || agent !== v.agent) {
    return;
  }
  if (agent !== IMPORT.agent) {
    IMPORT.found = new Map();
    IMPORT.off = new Set();
    $("#import form", HTMLFormElement).reset();
    BACK.min = "0";
    BACK.value = "0";
  }
  IMPORT.done = done;
  IMPORT.step = IMPORT.step === "done" || IMPORT.agent !== agent ? "" : IMPORT.step;
  IMPORT.agent = agent;
  import_draw("");
  $("#import").showPopover();
}

// into: the window's picks when the files were chosen, gone if it opened
// afresh since
function import_took(into: Map<string, Read>, name: string, read: Read, status: string): void {
  if (into !== IMPORT.found) {
    return;
  }
  IMPORT.found.set(name, read);
  BACK.min = "0";
  BACK.value = "0";
  import_draw(status);
}

function import_send(): void {
  const picked = import_plan().picked;
  const [agent, found] = [IMPORT.agent, IMPORT.found];
  IMPORT.step = "send";
  import_draw("");
  const body = async () => new Blob(await Array.fromAsync(Import.import_body(picked), (part) => new Blob([part])));
  View.link_send(v, { $: "import", body, agent }, (out) => import_sent(agent, found, out));
}

// the answer shows in the window it was sent from while its agent's page
// is open; else an error is a toast
function import_sent(agent: string, found: Map<string, Read>, out: View.Answer): void {
  if (out.error === undefined) {
    found.clear();
  }
  if (found !== IMPORT.found || agent !== v.agent) {
    IMPORT.step = found === IMPORT.found ? "" : IMPORT.step;
    if (out.error !== undefined) {
      toast("Not imported into " + (v.team.find((m) => m.id === agent)?.name ?? agent) + ": " + out.error, true);
    }
    return;
  }
  IMPORT.step = out.error !== undefined ? "" : out.going ? "run" : "done";
  import_draw(out.error === undefined ? "" : "Not imported: " + out.error);
  $("#import").showPopover();
}

function import_plan(): Import.Plan {
  const form = new FormData($("#import form", HTMLFormElement));
  const want = { off: [...IMPORT.off], since: import_since(), tools: form.has("tools") };
  const found = [...IMPORT.found.values()].flatMap((read) => read.sessions);
  return Import.import_plan(found, want, IMPORT.done);
}

function import_since(): string {
  return BACK.valueAsNumber > Number(BACK.min) ? new Date(BACK.valueAsNumber * 864e5).toISOString().slice(0, 10) : "";
}

function import_bar(): boolean {
  const run = v.importing;
  IMPORT.step = run !== null ? "seen" : IMPORT.step === "seen" ? "done" : IMPORT.step;
  const done  = IMPORT.step === "done";
  const going = ["send", "run", "seen", "done"].includes(IMPORT.step);
  const part  = run === null ? Number(done) : run.done / Math.max(1, run.total);
  const why   = Boolean(run?.why);
  const said  = run !== null ? View.progress_show(run) : done ? Import.DONE : IMPORT.step === "send" ? "Sending…" : "Starting…";
  $("#import form").hidden = going;
  $("#import .prog").hidden = !going;
  $("#import .prog .title").textContent = done ? "Memory tree built" : "Building your memory tree";
  $("#import progress", HTMLProgressElement).value = part;
  $(".imping progress", HTMLProgressElement).value = part;
  $(".imping").hidden = run === null;
  $(".imping").classList.toggle("why", why);
  $(".imping span").textContent = why ? "Import paused" : "Building memory";
  $(".imping").title = $("#import .pct").textContent = said;
  $("#import .prog .sub").hidden = why || done;
  $("#import .flow").textContent = why ? "Resume" : "Pause";
  $("#import .flow", HTMLButtonElement).hidden = run === null;
  return going;
}

function import_draw(status: string): void {
  if (import_bar()) {
    return;
  }
  const reads    = [...IMPORT.found.values()];
  const sessions = reads.flatMap((read) => read.sessions);
  const plan     = import_plan();
  const msgs     = plan.msgs;
  const left     = reads.reduce((n, read) => n + read.moved, 0);
  const moved    = left === 0 ? "" : " (" + left + (left === 1 ? " file" : " files") + " changed while read: choose the folder again to add them)";
  const found    = sessions.length === 0 ? "" : plan.first === "" ? Import.OLD : Import.import_count(msgs, "new ");
  const day = (at: string | number) => new Date(at).getUTCDate() + " " + new Date(at).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
  BACK.min = String(Math.floor(Date.parse(plan.first || new Date().toISOString()) / 864e5));
  BACK.max = String(Math.floor(Date.now() / 864e5));
  $("#import .since .from").textContent = day(import_since() || plan.first || Date.now());
  $("#import .since .to").textContent = day(Date.now());
  BACK.style.setProperty("--at", (100 * (BACK.valueAsNumber - Number(BACK.min))) / Math.max(1, Number(BACK.max) - Number(BACK.min)) + "%");
  $("#import .want").hidden = plan.first === "";
  $("#import .tools").hidden = !sessions.some((s) => s.heads.some((m) => m.kind === "tool" || m.kind === "echo"));
  $("#import .found").textContent = found + moved;
  for (const src of import_srcs()) {
    const list  = must(src.querySelector(".sessions"), "#import .sessions");
    const shown = plan.sessions.filter((s) => s.app === src.dataset.app);
    markup(list, shown.map((s) => `<label title="${Html.esc(s.where + ", " + Import.import_count(s.heads.length, ""))}"><input type="checkbox" name="session" value="${Html.esc(Import.import_id(s))}">${Import.import_cells(s).map((c) => `<span>${Html.esc(c)}</span>`).join("")}</label>`));
    list.querySelectorAll("input").forEach((box) => (box.checked = !IMPORT.off.has(box.value)));
    const on = shown.filter((s) => !IMPORT.off.has(Import.import_id(s))).length;
    find(src, ".pick", HTMLElement).hidden = shown.length === 0;
    must(src.querySelector(".pick summary"), "#import .pick summary").textContent = (on < shown.length ? on + " of " : shown.length > 1 ? "All " : "") + shown.length + (shown.length === 1 ? " session" : " sessions") + " picked · choose";
  }
  $("#import .guess").textContent = status;
  const [go, dir] = [$("#import .go", HTMLButtonElement), $(".pickdir", HTMLButtonElement)];
  go.hidden = msgs === 0;
  go.disabled = status.startsWith("Reading");
  dir.textContent = msgs > 0 ? "Add a folder" : "Choose folder";
  dir.classList.toggle("alt", msgs > 0);
  dir.disabled = go.disabled;
  import_srcs().forEach((src) => (find(src, ".pickzip", HTMLButtonElement).disabled = dir.disabled));
}

function import_srcs(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>("#import .src")];
}

async function import_copy(file: File): Promise<Blob> {
  const reader = file.stream().getReader();
  const parts: Blob[] = [];
  for (let got = await reader.read(); !got.done; got = await reader.read()) {
    parts.push(new Blob([got.value]));
  }
  return new Blob(parts);
}

const MARKUP = new WeakMap<Element, string>();

// the tool rows opened, by their call, the latest KEPT_OPEN kept through a
// reload (#231)
const OPENED = new Set<string>(opened_read());
const KEPT_OPEN = 500;

function opened_read(): string[] {
  try {
    const got: unknown = JSON.parse(sessionStorage.getItem(kept("opened")) ?? "[]");
    return Array.isArray(got) ? got.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function opened_keep(): void {
  sessionStorage.setItem(kept("opened"), JSON.stringify([...OPENED].slice(-KEPT_OPEN)));
}

// classes a row's state turns on and off, not what row it is
const PASSING = new Set(["writing", "queued", "typing", "running", "live", "closing"]);

// a markup's opening tag, and what row it is: its work key, message id, or kind
function open_of(html: string): string {
  return html.slice(0, html.indexOf(">") + 1);
}

function key_of(open: string, own = true): string {
  const wk = own ? / data-wk="([^"]*)"/.exec(open) : null;
  if (wk !== null) {
    return "#wk:" + wk[1];
  }
  const sid = own ? / data-id="([^"]*)"/.exec(open) : null;
  if (sid !== null) {
    return "#id:" + sid[1];
  }
  const id = own ? / data-a="([^"]*)"/.exec(open) : null;
  const tag = /^<([a-z0-9]+)/.exec(open)?.[1] ?? "";
  const kind = (/ class="([^"]*)"/.exec(open)?.[1] ?? "").split(" ").filter((c) => !PASSING.has(c)).join(" ");
  return id !== null ? "#" + id[1] : tag + "." + kind;
}

// el's children as htmls say: one whose markup is the same stays. In the
// chat (spares not null) one that changed keeps its element, the one of its
// message, else the next of its kind with no message yet, spares too (a row
// moving from the live tail into the chat), and only what changed in it
// changes, so a selection in it holds (#192)
function markup(el: Element, htmls: string[], spares: Element[] | null = null): Element[] {
  const had = new Map<string | undefined, Element[]>();
  for (const child of el.children) {
    const html = MARKUP.get(child);
    const same = had.get(html) ?? [];
    same.push(child);
    had.set(html, same);
  }
  const kept = htmls.map((html) => had.get(html)?.shift() ?? null);
  const left = [...had.values()].flat();
  const free = spares === null ? [] : [...left, ...spares];
  const kids = htmls.map((html, k) => {
    const same = kept[k];
    if (same !== null) {
      return same;
    }
    const open = open_of(html);
    const key = key_of(open);
    const mark = (x: Element) => open_of(MARKUP.get(x) ?? "");
    const of = (o: string) => / data-of="([^"]*)"/.exec(o)?.[1];
    const bare = free.filter((x) => !mark(x).includes(" data-a=") && key_of(mark(x), false) === key_of(open, false));
    const was = (key.startsWith("#") ? free.find((x) => key_of(mark(x)) === key) : undefined) ?? bare.find((x) => of(mark(x)) === of(open)) ?? bare.find((x) => of(mark(x)) === undefined);
    if (was === undefined) {
      return html_parse(html);
    }
    const now = morph(was, html);
    // (one of another tag is made anew, the old one left to go)
    if (now === was) {
      free.splice(free.indexOf(was), 1);
    }
    return now;
  });
  for (const child of left.filter((x) => spares === null || free.includes(x))) {
    child.remove();
  }
  const created = kids.filter((k) => !k.isConnected);
  // a tool row or work block the user opened stays open when made anew (#121, #382, #387)
  for (const kid of created) {
    restore_opened(kid);
  }
  let at = el.firstElementChild;
  for (let i = 0; i < kids.length; i++) {
    const kid = kids[i];
    if (kid === at) {
      at = at.nextElementSibling;
    } else if (!kid.isConnected) {
      let j = i + 1;
      while (j < kids.length && !kids[j].isConnected) {
        j++;
      }
      if (j - i > 1) {
        const frag = document.createDocumentFragment();
        for (let k = i; k < j; k++) {
          frag.appendChild(kids[k]);
        }
        el.insertBefore(frag, at);
        i = j - 1;
      } else {
        el.insertBefore(kid, at);
      }
    } else {
      put(el, kid, at);
    }
  }
  return created;
}

// an element put in place; moved, a selection or focus in it is too
function put(el: Element, kid: Element, at: Element | null): void {
  if (!kid.isConnected) {
    el.insertBefore(kid, at);
    return;
  }
  const sel = getSelection();
  const kept = sel !== null && sel.rangeCount > 0 && sel.anchorNode !== null && sel.focusNode !== null && kid.contains(sel.anchorNode) && kid.contains(sel.focusNode) ? [sel.anchorNode, sel.anchorOffset, sel.focusNode, sel.focusOffset] as const : null;
  const focused = document.activeElement instanceof HTMLElement && kid.contains(document.activeElement) ? document.activeElement : null;
  el.insertBefore(kid, at);
  if (focused !== null && document.activeElement !== focused) {
    focused.focus({ preventScroll: true });
  }
  if (kept !== null) {
    sel?.setBaseAndExtent(...kept);
  }
}

// the element was made as html says now, changing only what differs
function morph(was: Element, html: string): Element {
  const parts = Html.parts_of(html);
  const now = html_parse(parts?.shell ?? html);
  if (now.tagName !== was.tagName) {
    return parts === undefined ? now : html_parse(html);
  }
  attrs_set(was, now);
  if (parts === undefined) {
    nodes_set(was, now);
  } else {
    markup(was, parts.kids, []);
    // (a part that isn't one element: all of it anew)
    if (was.children.length !== parts.kids.length) {
      nodes_set(was, html_parse(html));
    }
  }
  for (const w of [was, ...was.querySelectorAll("details.work-fold[data-wk]")]) {
    if (w instanceof HTMLDetailsElement && w.dataset.wk !== undefined && OPENED_WORK.has(w.dataset.wk) && !w.open && !FOLD_ANIMS.has(w)) {
      w.open = true;
    }
  }
  for (const d of [was, ...was.querySelectorAll("details.line[data-of]")]) {
    if (d instanceof HTMLDetailsElement && d.dataset.of !== undefined && OPENED.has(d.dataset.of) && !d.open && !FOLD_ANIMS.has(d)) {
      d.open = true;
    }
  }
  for (const d of [was, ...was.querySelectorAll("details.line[open]")]) {
    if (d instanceof HTMLDetailsElement && d.open) {
      if (d.dataset.stub !== undefined) {
        stub_fill(d);
      } else {
        lazy_open(d);
      }
    }
  }
  MARKUP.set(was, html);
  return was;
}

const BODY = { want: new Set<number>(), asked: new Set<number>(), queued: false, agent: "" };

function stub_ids_of(el: HTMLDetailsElement): number[] {
  const raw = el.dataset.stub;
  if (raw === undefined || raw === "") {
    return [];
  }
  return raw.split(",").map(Number).filter((n) => Number.isInteger(n) && n >= 0);
}

function stub_note(el: HTMLDetailsElement, text: string): void {
  let full = el.querySelector<HTMLElement>(":scope > .full");
  const next_html = `<p class="cap">${Html.esc(text)}</p>`;
  if (full !== null && full.innerHTML === next_html) {
    return;
  }
  if (full === null) {
    full = document.createElement("div");
    full.className = "full";
    el.appendChild(full);
  }
  full.innerHTML = next_html;
}

function stub_fill(el: HTMLDetailsElement): HTMLDetailsElement {
  const ids = stub_ids_of(el);
  if (ids.length === 0) {
    return el;
  }
  if (ids.every((id) => v.whole.get(id)?.stub === undefined)) {
    return hydrate_one_stub(el, View.view_snapshot(v), false);
  }
  if (!v.up && (View.view_offline(v) || v.tries > 0)) {
    stub_note(el, "Offline — tool details load once connected.");
    return el;
  }
  stub_note(el, "Loading…");
  if (v.up && v.on === v.agent) {
    body_ask(ids);
  }
  return el;
}

function stub_refresh(): void {
  for (const d of document.querySelectorAll<HTMLDetailsElement>("#log details.line[open][data-stub]")) {
    stub_fill(d);
  }
}

function body_sync(): void {
  if (BODY.agent !== v.agent) {
    BODY.agent = v.agent;
    BODY.want.clear();
    BODY.asked.clear();
  }
  stub_refresh();
}

function body_ask(ids: number[]): void {
  if (BODY.agent !== v.agent) {
    BODY.agent = v.agent;
    BODY.want.clear();
    BODY.asked.clear();
  }
  let added = false;
  for (const id of ids) {
    if (!BODY.asked.has(id) && v.whole.get(id)?.stub !== undefined) {
      BODY.want.add(id);
      added = true;
    }
  }
  if (added && !BODY.queued) {
    BODY.queued = true;
    queueMicrotask(body_flush);
  }
}

function body_flush(): void {
  BODY.queued = false;
  if (!v.up || v.on !== v.agent || BODY.want.size === 0) {
    return;
  }
  const agent = v.agent;
  const all = [...BODY.want].filter((id) => v.whole.get(id)?.stub !== undefined);
  BODY.want.clear();
  if (all.length === 0) {
    return;
  }
  for (let i = 0; i < all.length; i += View.ENTRIES_MAX) {
    const ids = all.slice(i, i + View.ENTRIES_MAX);
    for (const id of ids) {
      BODY.asked.add(id);
    }
    View.link_send(v, { $: "entries", ids }, (out) => {
      if (BODY.agent === agent) {
        for (const id of ids) {
          BODY.asked.delete(id);
        }
      }
      if (out.error !== undefined && v.agent === agent) {
        for (const d of document.querySelectorAll<HTMLDetailsElement>("#log details.line[open][data-stub]")) {
          if (stub_ids_of(d).some((id) => ids.includes(id))) {
            stub_note(d, "Could not load: " + out.error);
          }
        }
      }
    });
  }
}

function lazy_open(el: HTMLDetailsElement): void {
  const templates = [...el.querySelectorAll<HTMLTemplateElement>("template.lazy")].filter((t) => t.closest("details") === el);
  if (templates.length === 0) {
    return;
  }
  for (const tpl of templates) {
    tpl.replaceWith(tpl.content.cloneNode(true));
  }
  Box.box_sizes(el);
}

// the user's own: an opened row stays open while it is the same call's;
// a shown page keeps the height it posted
function attrs_set(was: Element, now: Element): void {
  const was_of = was.getAttribute("data-of");
  const now_of = now.getAttribute("data-of");
  const was_wk = was.getAttribute("data-wk");
  const now_wk = now.getAttribute("data-wk");
  const was_tool = was.getAttribute("data-tool");
  const now_tool = now.getAttribute("data-tool");
  const promoted = was instanceof HTMLDetailsElement && was.matches("details.line:not(.agent)") && was.open && was_of === null && now_of !== null;
  if (promoted) {
    OPENED.add(now_of);
    opened_keep();
  }
  const anim_det = was instanceof HTMLDetailsElement ? FOLD_ANIMS.get(was) : undefined;
  const keep_style = was instanceof HTMLElement && FOLD_BODIES.has(was);
  const is_mem = was.classList.contains("mem") || now.classList.contains("mem");
  const is_wk = was.classList.contains("work-fold") || now.classList.contains("work-fold");
  const is_more = was.classList.contains("more") || now.classList.contains("more");
  const reopened = !is_mem && (is_wk ? now_wk !== null && OPENED_WORK.has(now_wk) : now_of !== null && OPENED.has(now_of));
  const keep_open = anim_det !== undefined || (!is_mem && (is_wk ? was_wk === now_wk : was_tool !== null ? was_tool === now_tool : is_more || was_of === now_of || promoted || reopened));
  const was_lbl = was.getAttribute("data-lbl");
  const now_lbl = now.getAttribute("data-lbl");
  const same_typing = was_lbl !== null && now_lbl !== null && was_lbl.startsWith("typing:") && was_lbl.length > 7 && now_lbl.startsWith("tool:" + was_lbl.slice(7) + ":");
  const label_swapped = !STILL.matches && was.classList.contains("wk-label") && was_lbl !== now_lbl && !same_typing && was.closest(".work-fold.live") !== null;
  const mine = (a: Attr) => (a.name === "open" && keep_open) || (a.name === "style" && (was.matches("iframe.page") || keep_style));
  for (const a of [...was.attributes].filter((a) => !mine(a) && !now.hasAttribute(a.name))) {
    was.removeAttribute(a.name);
  }
  for (const a of [...now.attributes].filter((a) => !mine(a) && was.getAttribute(a.name) !== a.value)) {
    was.setAttribute(a.name, a.value);
  }
  if (anim_det !== undefined && was instanceof HTMLDetailsElement) {
    was.open = true;
    was.classList.toggle("closing", anim_det.kind === "close");
  } else if (was instanceof HTMLDetailsElement && is_mem) {
    was.open = now.hasAttribute("open");
  } else if (was instanceof HTMLDetailsElement && reopened && !was.open) {
    was.open = true;
    if (was.dataset.stub !== undefined) {
      stub_fill(was);
    } else {
      lazy_open(was);
    }
  }
  if (label_swapped) {
    was.animate([{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "translateY(0)" }], { duration: 200, easing: "ease-out" });
  }
}

function restore_opened(el: Element): void {
  if (OPENED_WORK.size > 0) {
    for (const w of [el, ...el.querySelectorAll("details.work-fold[data-wk]")]) {
      if (w instanceof HTMLDetailsElement && w.dataset.wk !== undefined && OPENED_WORK.has(w.dataset.wk)) {
        w.open = true;
      }
    }
  }
  if (OPENED.size > 0) {
    for (const d of [el, ...el.querySelectorAll("details.line[data-of]")]) {
      if (d instanceof HTMLDetailsElement && d.dataset.of !== undefined && OPENED.has(d.dataset.of)) {
        d.open = true;
        if (d.dataset.stub !== undefined) {
          stub_fill(d);
        } else {
          lazy_open(d);
        }
      }
    }
  }
}

// migrate an opened queued job key to its committed entry key (and open its
// enclosing Work fold) when promoted from queue to memory (#387)
function migrate_opened_jobs(body: View.Row[], tail: View.Row[]): void {
  if (OPENED.size === 0) {
    return;
  }
  const queued_ofs = new Set<string>();
  const latest = new Map<string, { of: string; wk: string | null }>();
  const scan = (rows: View.Row[], wk: string | null) => {
    for (const r of rows) {
      if (r.$ === "Work") {
        scan(r.rows, r.key);
      } else if (r.$ === "Sum" && r.rows !== null) {
        scan(r.rows, wk);
      } else if (r.$ === "Line" && r.job !== undefined) {
        if (r.id === null) {
          queued_ofs.add(r.job.of);
        } else if (r.job.qof !== undefined) {
          latest.set(r.job.qof, { of: r.job.of, wk });
        }
      }
    }
  };
  scan(body, null);
  scan(tail, null);
  let changed = false;
  for (const [qof, hit] of latest) {
    if (!OPENED.has(qof) || queued_ofs.has(qof)) {
      continue;
    }
    OPENED.delete(qof);
    OPENED.add(hit.of);
    if (hit.wk !== null) {
      OPENED_WORK.add(hit.wk);
    }
    changed = true;
  }
  if (changed) {
    opened_keep();
  }
}

// text that goes on is added to, so a selection in it holds
function nodes_set(was: Element, now: Element): void {
  const [olds, news] = [[...was.childNodes], [...now.childNodes]];
  news.forEach((y, k) => {
    const x = olds.at(k);
    if (x === undefined) {
      was.append(y);
      if (y instanceof Element) {
        restore_opened(y);
      }
    } else if (x instanceof Text && y instanceof Text) {
      if (x.data !== y.data) {
        y.data.startsWith(x.data) ? x.appendData(y.data.slice(x.data.length)) : (x.data = y.data);
      }
    } else if (x instanceof HTMLTemplateElement && y instanceof HTMLTemplateElement) {
      if (x.innerHTML !== y.innerHTML) {
        x.replaceWith(y);
      }
    } else if (x instanceof Element && y instanceof Element && x.tagName === y.tagName) {
      if (x.matches(".media.model") || y.matches(".media.model")) {
        if (x.matches(".media.model") && y.matches(".media.model") && x.getAttribute("data-src") === y.getAttribute("data-src") && x.getAttribute("data-name") === y.getAttribute("data-name")) {
          return;
        }
        x.replaceWith(y);
        return;
      }
      if (x.matches(".view-media") && y.matches(".view-media") && x.getAttribute("data-lazy") === y.getAttribute("data-lazy") && x.querySelector("template.lazy") === null) {
        return;
      }
      attrs_set(x, y);
      nodes_set(x, y);
      if (x instanceof HTMLDetailsElement && x.open && x.matches("details.line[data-of]")) {
        lazy_open(x);
      }
      MARKUP.delete(x);
    } else {
      x.replaceWith(y);
      if (y instanceof Element) {
        restore_opened(y);
      }
    }
  });
  olds.slice(news.length).forEach((x) => x.remove());
}

// a message made by its parts has each part's markup known, so its first
// change changes only the part that changed (#192)
function markup_seed(el: Element, html: string): void {
  MARKUP.set(el, html);
  const kids = Html.parts_of(html)?.kids;
  if (kids !== undefined && kids.length === el.children.length) {
    [...el.children].forEach((kid, k) => markup_seed(kid, kids[k]));
  }
}

function html_parse(html: string): Element {
  const made = document.createElement("template");
  made.innerHTML = html;
  const child = must(made.content.firstElementChild, "an element in " + html.slice(0, 40));
  markup_seed(child, html);
  return child;
}

let HOLD_SEQ = 0;
let HOLD_ID  = 0;

function draw(stick = true): void {
  SCROLL.stick = SCROLL.stick && stick;
  if (HOLD_ID !== 0) {
    return;
  }
  if (P.frame === 0) {
    P.frame = requestAnimationFrame(() => {
      P.frame = 0;
      if (HOLD_ID !== 0) {
        return;
      }
      paint();
      mine_show();
    });
  }
}

function paint_now(): void {
  if (P.frame !== 0) {
    cancelAnimationFrame(P.frame);
    P.frame = 0;
  }
  SCROLL.stick = true;
  paint();
  mine_show();
}

function work_ofs(r: Extract<View.Row, { $: "Work" }>): string[] {
  const out: string[] = [];
  for (const x of r.rows) {
    if (x.$ === "Line") {
      if (x.job !== undefined) {
        out.push(x.job.of);
      } else {
        const c = x.rows[0];
        if (c.$ === "Msg" && c.of !== undefined) out.push(c.of);
      }
    }
  }
  return out;
}

function track_work_times(agent: string, body: View.Row[], tail: View.Row[]): void {
  if (agent === "") return;
  const now = Date.now();
  const works: Array<Extract<View.Row, { $: "Work" }>> = [];
  for (const r of body) if (r.$ === "Work") works.push(r);
  for (const r of tail) if (r.$ === "Work") works.push(r);
  const all_keys = new Set(works.map((w) => w.key));
  const prev_tail = LAST_TAIL_WORK.get(agent);
  if (prev_tail !== undefined && !all_keys.has(prev_tail.key)) {
    const fresh = works.filter((w) => !prev_tail.known.has(w.key));
    const hit = (prev_tail.ofs.length > 0 ? fresh.find((w) => work_ofs(w).some((o) => prev_tail.ofs.includes(o))) : undefined)
      ?? fresh.at(-1);
    if (hit !== undefined && hit.key !== prev_tail.key) {
      if (OPENED_WORK.delete(prev_tail.key)) {
        OPENED_WORK.add(hit.key);
      }
      const t = WORK_TIMERS.get(prev_tail.key);
      if (t !== undefined) {
        WORK_TIMERS.delete(prev_tail.key);
        if (!WORK_TIMERS.has(hit.key)) {
          WORK_TIMERS.set(hit.key, t);
        }
      }
      Html.work_secs_move(prev_tail.key, hit.key);
    }
  }
  const tail_prefix = agent + ":tail:";
  const cur_tail = [...tail].reverse().find((r): r is Extract<View.Row, { $: "Work" }> => r.$ === "Work" && r.key.startsWith(tail_prefix));
  if (cur_tail !== undefined) {
    LAST_TAIL_WORK.set(agent, { key: cur_tail.key, ofs: work_ofs(cur_tail), known: all_keys });
  } else {
    LAST_TAIL_WORK.delete(agent);
  }
  for (const r of works) {
    if (r.live) {
      if (!WORK_TIMERS.has(r.key)) {
        WORK_TIMERS.set(r.key, now);
      }
    } else {
      const started = WORK_TIMERS.get(r.key);
      if (started !== undefined) {
        WORK_TIMERS.delete(r.key);
        if (r.secs === undefined) {
          Html.work_secs_set(r.key, Math.max(1, Math.round((now - started) / 1000)));
        }
      }
    }
  }
}

function render_log_dom(shown: string, redraw_rows: boolean): { rows_created: Element[]; tail_created: Element[] } {
  const stub_heights = new Map<HTMLDetailsElement, number>();
  if (redraw_rows) {
    for (const d of ROWS_EL.querySelectorAll<HTMLDetailsElement>("details.line[open][data-stub]")) {
      const full = d.querySelector<HTMLElement>(":scope > .full");
      if (full !== null) stub_heights.set(d, full.getBoundingClientRect().height);
    }
  }
  const spares = P.drawn === shown ? [...TAIL_EL.children] : null;
  let body_sig = HELD.body_sig;
  let rows_created: Element[] = [];
  const snap = View.view_snapshot(v);
  migrate_opened_jobs(snap.body, snap.tail);
  const body_rows = redraw_rows ? snap.body : null;
  const tail_rows = snap.tail;
  if (body_rows !== null) {
    const body_html = body_rows.map(Html.row_html);
    body_sig = body_html.join("\0");
    rows_created = markup(ROWS_EL, body_html, spares);
    Box.box_sizes(ROWS_EL);
    P.rows = false;
    P.drawn = shown;
    for (const [d, from_h] of stub_heights) {
      if (d.isConnected && d.open && d.dataset.stub === undefined) {
        const full = d.querySelector<HTMLElement>(":scope > .full");
        if (full !== null) fold_grow(d, full, from_h);
      }
    }
    if (MEM_OPENING.size > 0) {
      for (const s of ROWS_EL.querySelectorAll<HTMLElement>("details.mem[open] > summary[data-act]")) {
        try {
          const parsed = JSON.parse(s.dataset.act ?? "") as { ref?: string };
          if (parsed.ref !== undefined && MEM_OPENING.delete(parsed.ref) && s.parentElement instanceof HTMLDetailsElement) {
            const full = s.parentElement.querySelector<HTMLElement>(":scope > .full");
            if (full !== null) fold_grow(s.parentElement, full, 0);
          }
        } catch {}
      }
    }
  }
  const tail_html = tail_rows.map(Html.row_html);
  const tail_created = markup(TAIL_EL, tail_html, spares === null ? null : []);
  Box.box_sizes(TAIL_EL);
  HELD.body_sig = body_sig;
  HELD.sig = body_sig + "\x01" + tail_html.join("\0");
  tts_rebind();
  return { rows_created, tail_created };
}

function flush_in_place(): void {
  if (LOG.hidden) {
    return;
  }
  const log_rect = LOG.getBoundingClientRect();
  const log_top = log_rect.top + 1;
  let anchor_el: Element | null = null;
  for (const child of ROWS_EL.children) {
    const r = child.getBoundingClientRect();
    if (r.bottom > log_top && r.top < log_rect.bottom) {
      anchor_el = child;
      break;
    }
  }
  const beforeTop = anchor_el?.getBoundingClientRect().top ?? 0;
  const shown = shown_key();
  const redraw_rows = HELD.rows || P.rows || P.drawn !== shown;
  render_log_dom(shown, redraw_rows);
  pages_flush();
  if (anchor_el !== null && anchor_el.isConnected) {
    const afterTop = anchor_el.getBoundingClientRect().top;
    if (Math.abs(afterTop - beforeTop) >= 0.5) {
      LOG.scrollTop += afterTop - beforeTop;
      SCROLL.y = LOG.scrollTop;
    }
  }
  HELD.pending = false;
  HELD.rows = false;
  P.rows = false;
  SCROLL.flushDist = Math.max(16, Math.min(250, dist_from_bottom() - 120));
  if (FOLD_ANIMATING === 0 && at_end() && !HELD.pending) {
    end_set(true);
    SCROLL.flushDist = 250;
  } else {
    end_set(false);
  }
  spot_sync();
  mine_show();
}

function jump_to_live(): void {
  clearTimeout(SCROLL.settle);
  SCROLL.settle = 0;
  glide_stop();
  HELD.pending = false;
  const redraw_rows = HELD.rows || P.rows || P.drawn !== shown_key();
  HELD.rows = false;
  SCROLL.flushDist = 250;
  if (!LOG.hidden) {
    render_log_dom(shown_key(), redraw_rows);
    pages_flush();
    to_end();
  }
  end_set(true);
  SCROLL.at = null;
  mine_show();
}

function paint(force_flush = false): void {
  if ($("#log").hidden) {
    glide_stop();
    P.frame = 0;
    SCROLL.stick = true;
    bars();
    return;
  }
  const shown = shown_key();
  const follow = SCROLL.stick && SCROLL.end && !HELD.pending;
  P.frame = 0;
  SCROLL.stick = true;
  bars();
  const names_changed = Html.names_set(v.team, v.agent);
  const dims_changed = Html.dims_set(v.dims, v.dims_gen);
  const tts_changed = Html.tts_set(v.tts === true);
  if (names_changed || dims_changed || tts_changed) {
    P.rows = true;
  }
  $("#log").classList.toggle("still", v.on !== v.agent);
  models();
  pick_place();

  const same_live = shown === P.shown && P.drawn === shown;
  const paused = same_live && (!SCROLL.end || HELD.pending) && !force_flush && RENEW.back === null && !SCROLL.jump;
  if (paused) {
    const snap = View.view_snapshot(v);
    const body_sig = P.rows ? snap.body.map(Html.row_html).join("\0") : HELD.body_sig;
    const tail_sig = snap.tail.map(Html.row_html).join("\0");
    const next_sig = body_sig + "\x01" + tail_sig;
    if (next_sig !== HELD.sig) {
      HELD.pending = true;
      if (P.rows) {
        HELD.rows = true;
      }
    }
    P.rows = false;
    mine_show();
    return;
  }

  const switching = shown !== P.shown || P.drawn !== shown;
  if (switching || force_flush || RENEW.back !== null || SCROLL.jump) {
    glide_stop();
  }
  if (switching) {
    clearTimeout(SCROLL.settle);
    SCROLL.settle = 0;
    HELD.pending = false;
    HELD.rows = false;
    SCROLL.flushDist = 250;
  }
  const animate_live = same_live && v.on === v.agent && !force_flush && RENEW.back === null && !SCROLL.jump;
  const want_glide = animate_live && follow && !STILL.matches && FOLD_ANIMATING === 0;
  const old_rows = animate_live ? new Set<Element>(ROWS_EL.children) : null;
  const ref = want_glide ? (ROWS_EL.lastElementChild ?? TAIL_EL.firstElementChild) : null;
  const ref_top = ref?.getBoundingClientRect().top ?? 0;
  const tail_tops = want_glide ? new Map<Element, number>([...TAIL_EL.children].map((c) => [c, c.getBoundingClientRect().top])) : null;

  if (RENEW.back?.wk !== undefined) {
    OPENED_WORK.add(RENEW.back.wk);
  }
  const redraw_rows = P.rows || HELD.rows || P.drawn !== shown;
  HELD.pending = false;
  HELD.rows = false;
  const { rows_created, tail_created } = render_log_dom(shown, redraw_rows);

  try {
    if (RENEW.back !== null) {
      const back = anchor_find(RENEW.back.a);
      if (back !== null && back.getBoundingClientRect().height > 0) {
        P.shown = shown;
        LOG.scrollTop += back.getBoundingClientRect().top - RENEW.back.top;
        SCROLL.y = LOG.scrollTop;
        RENEW.back = null;
        end_set(at_end());
        return;
      }
      if (v.on === v.agent && v.synced.has(v.agent)) {
        RENEW.back = null;
      }
    }
    if (shown !== P.shown) {
      P.shown = shown;
      end_set(true);
      SCROLL.jump = false;
      to_end();
      return;
    }
    if (SCROLL.jump) {
      SCROLL.jump = false;
      to_end();
      end_set(true);
      return;
    }
    if (follow) {
      follow_snap();
    }
    if (animate_live) {
      const fade_opts: KeyframeAnimationOptions = { duration: STILL.matches ? 120 : 320, easing: "ease-out", id: "fade" };
      if (rows_created.length > 0 && old_rows !== null) {
        const kids = [...ROWS_EL.children];
        let last_old = -1;
        for (let i = kids.length - 1; i >= 0; i--) {
          if (old_rows.has(kids[i])) {
            last_old = i;
            break;
          }
        }
        const created_set = new Set(rows_created);
        for (let i = last_old + 1; i < kids.length; i++) {
          if (created_set.has(kids[i])) {
            kids[i].animate({ opacity: [0, 1] }, fade_opts);
          }
        }
      }
      for (const el of tail_created) {
        el.animate({ opacity: [0, 1] }, fade_opts);
      }
    }
    if (want_glide && ref !== null && ref.isConnected) {
      let up = ref_top - ref.getBoundingClientRect().top;
      if (Math.abs(up) >= 0.5) {
        const cap = 0.85 * LOG.clientHeight;
        up = Math.max(-cap, Math.min(cap, up));
        const counters: Array<[Element, number]> = [];
        if (tail_tops !== null) {
          for (const [child, was_top] of tail_tops) {
            if (child.isConnected && child.parentElement === TAIL_EL) {
              const px = was_top - child.getBoundingClientRect().top - up;
              if (Math.abs(px) >= 0.5) {
                counters.push([child, px]);
              }
            }
          }
        }
        const glide_opts: KeyframeAnimationOptions = { duration: 320, easing: "cubic-bezier(0.3, 0.1, 0.1, 1)", composite: "add", id: "glide" };
        ROWS_EL.animate([{ transform: `translateY(${up.toFixed(2)}px)` }, { transform: "translateY(0px)" }], glide_opts);
        TAIL_EL.animate([{ transform: `translateY(${up.toFixed(2)}px)` }, { transform: "translateY(0px)" }], glide_opts);
        for (const [child, px] of counters) {
          child.animate([{ translate: `0px ${px.toFixed(2)}px` }, { translate: "0px 0px" }], glide_opts);
        }
      }
    }
  } finally {
    spot_sync();
    mine_show();
  }
}

function shown_key(): string {
  return v.agent;
}

function at_end(): boolean {
  return dist_from_bottom() <= 2;
}

function to_end(): void {
  LOG.scrollTop = LOG.scrollHeight;
  SCROLL.y = LOG.scrollTop;
}

function bars(): void {
  for (const note of v.notes.splice(0)) {
    toast(note);
  }
  slash_draw();
  if (RENEW.due && !RENEW.going && renew_free()) {
    RENEW.going = true;
    setTimeout(() => void renew());
  }
  const mate = v.team.find((m) => m.id === v.agent);
  ListTree.list_draw(v.team, WIDE.matches || location.pathname !== "/" ? v.agent : null);
  const is_temp = mate?.temp ?? false;
  const who_btn = $("header button.who", HTMLButtonElement);
  const who_tmp = $("header .who.temp");
  who_btn.hidden = is_temp;
  who_tmp.hidden = !is_temp;
  const who = is_temp ? who_tmp : who_btn;
  const other = is_temp ? who_btn : who_tmp;
  find(who, ".name", HTMLElement).textContent = mate?.name ?? "";
  const face = find(who, ".face", HTMLElement);
  const other_face = find(other, ".face", HTMLElement);
  markup(face, [Html.face_html(mate?.picture ?? "")]);
  const is_busy = v.on === v.agent ? v.busy : (mate?.busy ?? false);
  const agent_changed = v.agent !== HEADER_AGENT;
  HEADER_AGENT = v.agent;
  other_face.classList.remove("busy");
  if (agent_changed) {
    const was_busy = face.classList.contains("busy");
    face.classList.add("no-fade");
    if (is_busy && was_busy) {
      $("header").classList.add("spin-reset");
      void face.offsetWidth;
      face.style.setProperty("--spin-delay", ListTree.busy_phase_delay());
      $("header").classList.remove("spin-reset");
    } else {
      if (is_busy) {
        face.style.setProperty("--spin-delay", ListTree.busy_phase_delay());
      }
      face.classList.toggle("busy", is_busy);
      void face.offsetWidth;
    }
    face.classList.remove("no-fade");
  } else {
    const was_busy = face.classList.contains("busy");
    if (is_busy && !was_busy) {
      face.style.setProperty("--spin-delay", ListTree.busy_phase_delay());
    }
    face.classList.toggle("busy", is_busy);
  }
  const sr = $("header > .sr");
  const sr_text = is_busy ? (mate?.name ? mate.name + " is working" : "Working") : "";
  if (sr.textContent !== sr_text) {
    sr.textContent = sr_text;
  }
  const stop = View.view_stoppable(v) && Box.box_blank();
  const send = $(".send", HTMLButtonElement);
  const hidden = !View.view_offline(v);
  for (const el of document.querySelectorAll<HTMLElement>(".net")) {
    el.hidden = hidden;
  }
  sched_draw();
  const rec_here = P.rec !== null && P.rec.agent === v.agent;
  const mic_wait = mic_waiting();
  const locked = composer_locked();
  const mic_why = locked && !rec_here ? (mic_wait ? "Transcribing" : "Another device is dictating") : null;
  const show_stop = stop && !rec_here;
  const send_ready = show_stop || rec_here || (!Box.box_blank() && !locked);
  send.classList.toggle("stop", show_stop);
  send.classList.toggle("ready", send_ready);
  send.classList.toggle("idle", !send_ready);
  send.disabled = locked && !show_stop && !rec_here;
  send.setAttribute("aria-disabled", String(!send_ready));
  const send_label = show_stop ? "Stop" : rec_here ? "Stop and send" : "Send";
  send.setAttribute("aria-label", send_label);
  send.title = send_label;
  const attach_btn = $(".attach", HTMLButtonElement);
  attach_btn.disabled = locked && !rec_here;
  const attach_label = rec_here ? "Discard recording" : "Attach files";
  attach_btn.setAttribute("aria-label", attach_label);
  attach_btn.title = attach_label;
  const mic_btn = $(".mic", HTMLButtonElement);
  mic_btn.hidden = v.voice === false && !rec_here && !mic_wait;
  if (mic_why !== null) {
    mic_btn.setAttribute("aria-disabled", "true");
    mic_btn.title = mic_why;
  } else {
    mic_btn.removeAttribute("aria-disabled");
    mic_btn.title = rec_here ? "Stop and edit" : "Dictate";
  }
  mic_btn.setAttribute("aria-label", rec_here ? "Stop and edit" : mic_why ?? "Dictate");
  mic_btn.classList.toggle("rec", rec_here);
  mic_btn.classList.toggle("busy", mic_wait);
  mic_btn.setAttribute("aria-busy", mic_wait ? "true" : "false");
  const idle_hint = mate?.name ? "Message " + mate.name : View.HINT;
  BOX.dataset.placeholder = mic_wait ? "Transcribing…" : idle_hint;
  if (P.after === v.agent && UPS.size === 0 && !locked && P.rec === null) {
    P.after = null;
    queueMicrotask(() => submit());
  }
  COMP.classList.toggle("rec", rec_here);
  COMP.classList.toggle("locked", locked && !rec_here);
  Box.box_editable(!locked && !rec_here);
  ring_fit();
  const knob = (document.activeElement as HTMLElement | null)?.dataset?.knob;
  markup($("#pick"), Html.pick_html(View.view_pick(v), v.talk));
  if (knob !== undefined) {
    $("#pick [data-knob=" + knob + "]").focus();
  }
  mcp_draw();
  import_bar();
}

function anchor_find(key: string | number | null): HTMLElement | null {
  if (key === null) return null;
  if (typeof key === "number") {
    return document.querySelector<HTMLElement>(`#log [data-a="${key}"]`);
  }
  if (key.startsWith("wk:")) {
    return document.querySelector<HTMLElement>(`#log details.work-fold[data-wk="${CSS.escape(key.slice(3))}"]`);
  }
  if (key.startsWith("a:")) {
    return document.querySelector<HTMLElement>(`#log [data-a="${CSS.escape(key.slice(2))}"]`);
  }
  return document.querySelector<HTMLElement>(`#log [data-a="${CSS.escape(key)}"]`);
}

// the first visible row under the header, distinguishing Work containers from inner rows (#231, #382)
function anchor(): Anchor | null {
  const rect = LOG.getBoundingClientRect();
  for (const r of document.querySelectorAll<HTMLElement>("#log :is([data-a], details.work-fold[data-wk])")) {
    const closed_parent = r.parentElement?.closest("details:not([open])");
    if (closed_parent !== null && closed_parent !== undefined) {
      continue;
    }
    const box = r.getBoundingClientRect();
    if (box.height <= 0 || box.bottom <= rect.top) {
      continue;
    }
    if (box.top >= rect.bottom) {
      return null;
    }
    if (r instanceof HTMLDetailsElement && r.open) {
      const sum = r.querySelector<HTMLElement>(":scope > summary");
      if (sum !== null && sum.getBoundingClientRect().bottom <= rect.top && r.querySelector("[data-a]") !== null) {
        continue;
      }
    } else if (r.querySelector("[data-a]") !== null && !(r instanceof HTMLDetailsElement && !r.open)) {
      continue;
    }
    if (r.dataset.wk !== undefined && r.classList.contains("work-fold")) {
      return { a: "wk:" + r.dataset.wk, top: box.top };
    }
    const outer_wk = r.parentElement?.closest<HTMLElement>("details.work-fold[data-wk]")?.dataset.wk;
    return { a: "a:" + (r.dataset.a ?? ""), top: box.top, ...(outer_wk === undefined ? {} : { wk: outer_wk }) };
  }
  return null;
}

function mine(): void {
  const rows = [...document.querySelectorAll<HTMLElement>("#log .msg.user")];
  const el = rows.findLast(mine_above);
  if (el !== undefined) {
    end_set(false);
    SCROLL.flushDist = 250;
    el.scrollIntoView();
    SCROLL.y = LOG.scrollTop;
    spot_sync();
  }
  mine_show();
}

function mine_show(): void {
  const first = document.querySelector<HTMLElement>("#log .msg.user");
  $(".mine").hidden = first === null || !mine_above(first);
  down_sync();
}

function down(): void {
  jump_to_live();
}

function mine_above(el: HTMLElement): boolean {
  return el.getBoundingClientRect().top < LOG.getBoundingClientRect().top;
}

function start(team: View.Mate[]): void {
  const on = team.filter((m) => m.archived === 0);
  if (START && location.pathname === "/" && on.length === 1) {
    lay(depth("/a/" + on[0].id), 0, true);
    route();
  }
  START = false;
  document.body.classList.remove("start");
}

// the history holds the screens above this one, the list first, so the
// phone's back and the header's < both go up a level (up_to): to a
// screen, the history goes back to where the two part (popped), then
// pushes the rest, which drops the screens forward of there; the history
// changes at once, only the drawing waits for the slide
function open_early(path: string): void {
  const p = new URL(path, location.origin).pathname;
  if (FORM.test(p) || PAGES.includes(p) || p === TREE) {
    return;
  }
  const agent = AGENT.exec(p)?.[1] ?? (p === "/" && WIDE.matches ? home() : null);
  if (agent === null || agent === v.agent) {
    return;
  }
  if (P.at !== "") {
    copy_keep_soon(v.agent);
  }
  for (const msg of View.view_switch(v, agent)) {
    View.link_send(v, msg);
  }
  BODY.want.clear();
  BODY.asked.clear();
  BODY.agent = agent;
  P.rows = true;
}

function go(path: string): void {
  const want = depth(path);
  const target = want.at(-1) ?? "/";
  if (NAV_PENDING_PATH !== null && target === NAV_PENDING_PATH) {
    return;
  }
  open_early(path);
  if (LAY !== null) {
    LAY = want;
    return;
  }
  const now = stack();
  const k = shared(now, want);
  if (now.length > k && k === now.length - 1 && want.length >= now.length) {
    lay(want, k, true);
    moved(want.length - now.length, route);
  } else if (now.length > k) {
    LAY = want;
    travel(k - now.length);
  } else if (k < want.length) {
    lay(want, k, false);
    moved(want.length - now.length, route);
  } else {
    route();
  }
}

// back n entries, on to LAY (popped); a history shorter than its chain
// says (one from before this version) never answers: then LAY is laid
// over this entry
function travel(n: number): void {
  const trip = ++TRIP;
  history.go(n);
  setTimeout(() => {
    const want = LAY;
    if (want !== null && trip === TRIP) {
      LAY = null;
      lay(want, 0, true);
      moved(want.length - depth(P.at).length, route);
    }
  }, TRAVEL);
}

// how many screens two chains start with alike
function shared(a: string[], b: string[]): number {
  let k = 0;
  while (k < a.length && k < b.length && a[k] === b[k]) {
    k++;
  }
  return k;
}

// want's screens from k on, after the entries before: the first in this
// entry (over) or pushed after it
function lay(want: string[], k: number, over: boolean): void {
  for (let j = k; j < want.length; j++) {
    const state = { chain: want.slice(0, j + 1) };
    if (j === k && over) {
      history.replaceState(state, "", want[j]);
    } else {
      history.pushState(state, "", want[j]);
    }
  }
}

// the history the app laid, the list first: this entry's chain
function stack(): string[] {
  const chain = get(history.state, "chain");
  const here = location.pathname + location.search + location.hash;
  return Array.isArray(chain) && chain.at(-1) === here ? chain.map(String) : depth(here);
}

// a screen and the ones above it, the list first
function depth(path: string): string[] {
  const up = up_from(path);
  return up === null ? [path] : [...depth(up), path];
}

// the header's <: the screen above this one, the list from any chat
// (#184)
function up_to(): string {
  return up_from(location.pathname + location.search + location.hash) ?? "/";
}

// the screen above: from the memory or an agent's settings to its chat;
// from anything else to /, which is the list on a phone and the last chat
// opened when wide
function up_from(path: string): string | null {
  const url = new URL(path, location.origin);
  const edit = FORM.exec(url.pathname)?.[2];
  if (url.pathname === TREE) {
    return "/a/" + (url.searchParams.get("a") ?? home());
  }
  if (edit !== undefined) {
    return "/a/" + edit;
  }
  return url.pathname === "/" ? null : "/";
}

// the chat / opens when wide: the last one opened while it is in the list,
// else the first (#184)
function home(): string {
  const last = localStorage.getItem(LAST);
  return last !== null && (v.team.length === 0 || v.team.some((m) => m.id === last && m.archived === 0)) ? last : first();
}

const VEIL = Object.assign(document.createElement("div"), { id: "veil", hidden: true });
document.body.append(VEIL);
const SLIDE: KeyframeAnimationOptions = { duration: 160, easing: "cubic-bezier(.2, .8, .2, 1)" };
const DEFERRED: View.Server[] = [];
let SLIDING: Animation[] = [];
let SLIDE_HOLD = false;
let SLIDE_END = 0;

function slide_done(): void {
  clearTimeout(SLIDE_END);
  SLIDE_END = 0;
  SLIDING.splice(0).forEach((a) => a.cancel());
  VEIL.hidden = true;
  if (!SLIDE_HOLD) {
    return;
  }
  SLIDE_HOLD = false;
  for (const msg of DEFERRED.splice(0)) {
    hear_now(msg);
  }
}

let NAV_SEQ = 0;
let NAV_PENDING_PATH: string | null = null;
const NAV_HOLD_MS = 380;
const PREFETCH_TTL = 4000;

type SettingsBundle = {
  unauth        : boolean;
  settings      : Page | null;
  senders       : Sender[] | null;
  peers         : Peer[] | null;
  bell          : Bell | null;
  loaded_agents : Array<{ id: string; name: string; archived: number; parent: string | null; ord: number; temp: number }> | undefined;
};

type AgentBundle = {
  unauth   : boolean;
  agents   : { agents: Html.Agent[] } | null;
  settings : Page | null;
};

type PagePrep =
  | { kind: "settings"; promise: Promise<SettingsBundle> }
  | { kind: "agent"; id: string | null; promise: Promise<AgentBundle> };

type RoutePreload =
  | { kind: "settings"; ready: true; data: SettingsBundle }
  | { kind: "settings"; ready: false; promise: Promise<SettingsBundle> }
  | { kind: "agent"; id: string | null; ready: true; data: AgentBundle }
  | { kind: "agent"; id: string | null; ready: false; promise: Promise<AgentBundle> };

let PREFETCH_SETTINGS: { at: number; promise: Promise<SettingsBundle> } | null = null;
let PREFETCH_AGENT: { at: number; promise: Promise<AgentBundle> } | null = null;

function prefetch_invalidate(): void {
  PREFETCH_SETTINGS = null;
  PREFETCH_AGENT = null;
}

async function load_settings_bundle(): Promise<SettingsBundle> {
  const [set_r, send_r, peer_r, bell_r, ag_r] = await Promise.allSettled([
    fetch("/api/settings", { signal: AbortSignal.timeout(PAGE_WAIT) }),
    fetch("/api/senders", { signal: AbortSignal.timeout(PAGE_WAIT) }),
    fetch("/api/peers", { signal: AbortSignal.timeout(PAGE_WAIT) }),
    notify_state(),
    v.team.length > 0 ? Promise.resolve(null) : fetch("/api/agents", { signal: AbortSignal.timeout(PAGE_WAIT) }),
  ]);
  const set_res = set_r.status === "fulfilled" ? set_r.value : null;
  const send_res = send_r.status === "fulfilled" ? send_r.value : null;
  const peer_res = peer_r.status === "fulfilled" ? peer_r.value : null;
  const ag_res = ag_r.status === "fulfilled" ? ag_r.value : null;
  const bell_val = bell_r.status === "fulfilled" ? bell_r.value : null;
  const unauth = set_res?.status === 401 || send_res?.status === 401 || peer_res?.status === 401 || ag_res?.status === 401 || bell_val === 401;
  const [settings, send_data, peer_data, ag_data] = await Promise.all([
    set_res?.ok ? (set_res.json().catch(() => null) as Promise<Page | null>) : Promise.resolve(null),
    send_res?.ok ? (send_res.json().catch(() => null) as Promise<{ senders?: Sender[] } | null>) : Promise.resolve(null),
    peer_res?.ok ? (peer_res.json().catch(() => null) as Promise<{ peers?: Peer[] } | null>) : Promise.resolve(null),
    ag_res?.ok ? (ag_res.json().catch(() => null) as Promise<{ agents?: Array<{ id: string; name: string; archived: number; parent: string | null; ord: number; temp: number }> } | null>) : Promise.resolve(null),
  ]);
  return {
    unauth,
    settings,
    senders       : send_data?.senders ?? null,
    peers         : peer_data?.peers ?? null,
    bell          : bell_val === 401 ? null : bell_val,
    loaded_agents : ag_data?.agents,
  };
}

async function load_agent_bundle(): Promise<AgentBundle> {
  const [ag_r, cfg_r] = await Promise.allSettled([
    agents(),
    fetch("/api/settings", { signal: AbortSignal.timeout(PAGE_WAIT) }),
  ]);
  const ag_val = ag_r.status === "fulfilled" ? ag_r.value : null;
  const cfg_res = cfg_r.status === "fulfilled" ? cfg_r.value : null;
  const unauth = ag_val === 401 || cfg_res?.status === 401;
  const settings = cfg_res?.ok ? ((await cfg_res.json().catch(() => null)) as Page | null) : null;
  return {
    unauth,
    agents   : ag_val === 401 ? null : ag_val,
    settings,
  };
}

function prefetch_settings(): Promise<SettingsBundle> {
  if (PREFETCH_SETTINGS !== null && Date.now() - PREFETCH_SETTINGS.at <= PREFETCH_TTL) {
    return PREFETCH_SETTINGS.promise;
  }
  const promise = load_settings_bundle();
  PREFETCH_SETTINGS = { at: Date.now(), promise };
  return promise;
}

function consume_settings_bundle(): Promise<SettingsBundle> {
  if (PREFETCH_SETTINGS !== null && Date.now() - PREFETCH_SETTINGS.at <= PREFETCH_TTL) {
    const p = PREFETCH_SETTINGS.promise;
    PREFETCH_SETTINGS = null;
    return p;
  }
  PREFETCH_SETTINGS = null;
  return load_settings_bundle();
}

function prefetch_agent(): Promise<AgentBundle> {
  if (PREFETCH_AGENT !== null && Date.now() - PREFETCH_AGENT.at <= PREFETCH_TTL) {
    return PREFETCH_AGENT.promise;
  }
  const promise = load_agent_bundle();
  PREFETCH_AGENT = { at: Date.now(), promise };
  return promise;
}

function consume_agent_bundle(): Promise<AgentBundle> {
  if (PREFETCH_AGENT !== null && Date.now() - PREFETCH_AGENT.at <= PREFETCH_TTL) {
    const p = PREFETCH_AGENT.promise;
    PREFETCH_AGENT = null;
    return p;
  }
  PREFETCH_AGENT = null;
  return load_agent_bundle();
}

function prepare_page(path: string): PagePrep | null {
  if (PAGES.includes(path)) {
    return { kind: "settings", promise: consume_settings_bundle() };
  }
  if (FORM.test(path)) {
    return { kind: "agent", id: FORM.exec(path)?.[2] ?? null, promise: consume_agent_bundle() };
  }
  return null;
}

function wait_bounded(p: Promise<SettingsBundle | AgentBundle>, ms: number): Promise<{ ready: true; data: SettingsBundle | AgentBundle } | { ready: false }> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ ready: false });
    }, ms);
    void p.then((data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ready: true, data });
    });
  });
}

function run_mobile_slide(levels: number): void {
  if (levels === 0) {
    const pane = $("main:not([hidden])");
    if (pane.getClientRects().length > 0) {
      SLIDING = [pane.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 140, easing: "ease-out" })];
    }
    return;
  }
  const body = document.body.classList;
  const ready = body.contains("list") || (!body.contains("account") && !body.contains("tree") && $("#log .rows").childElementCount > 0);
  const parts = body.contains("list") ? [$("#list")] : [$("header"), $("main:not([hidden])"), ...(body.contains("account") || body.contains("tree") ? [] : [$("footer")])];
  const from = (Math.sign(levels) * 24) + "px 0";
  VEIL.hidden = false;
  SLIDE_HOLD = ready;
  const veil = VEIL.animate([{ opacity: 0.65 }, { opacity: 0 }], SLIDE);
  veil.onfinish = () => {
    if (SLIDING.includes(veil)) {
      SLIDING = [];
      slide_done();
    }
  };
  SLIDE_END = window.setTimeout(() => {
    if (SLIDING.includes(veil)) {
      slide_done();
    }
  }, 200);
  SLIDING = [veil, ...parts.filter((el) => el.getClientRects().length > 0).map((el) => el.animate([{ translate: from }, { translate: "0" }], SLIDE))];
}

// a change of screen, in a short slide on a phone (in going down a level,
// out going up) or a fade when wide, where the browser has view
// transitions and motion isn't reduced
function moved(levels: number, change: (preload?: RoutePreload) => void): void {
  slide_done();
  const nav = ++NAV_SEQ;
  const prep = prepare_page(location.pathname);
  NAV_PENDING_PATH = prep === null ? null : location.pathname;
  const finish_with = (res: { ready: true; data: SettingsBundle | AgentBundle } | { ready: false }): RoutePreload | undefined => {
    if (prep === null) return undefined;
    if (prep.kind === "settings") {
      return res.ready ? { kind: "settings", ready: true, data: res.data as SettingsBundle } : { kind: "settings", ready: false, promise: prep.promise };
    }
    return res.ready ? { kind: "agent", id: prep.id, ready: true, data: res.data as AgentBundle } : { kind: "agent", id: prep.id, ready: false, promise: prep.promise };
  };
  if (STILL.matches) {
    if (prep === null) {
      change();
      return;
    }
    void wait_bounded(prep.promise, NAV_HOLD_MS).then((res) => {
      if (nav !== NAV_SEQ) return;
      NAV_PENDING_PATH = null;
      change(finish_with(res));
    });
    return;
  }
  if (!WIDE.matches) {
    if (prep === null) {
      change();
      run_mobile_slide(levels);
      return;
    }
    void wait_bounded(prep.promise, NAV_HOLD_MS).then((res) => {
      if (nav !== NAV_SEQ) return;
      NAV_PENDING_PATH = null;
      change(finish_with(res));
      run_mobile_slide(levels);
    });
    return;
  }
  if (!document.startViewTransition) {
    if (prep === null) {
      change();
      return;
    }
    void wait_bounded(prep.promise, NAV_HOLD_MS).then((res) => {
      if (nav !== NAV_SEQ) return;
      NAV_PENDING_PATH = null;
      change(finish_with(res));
    });
    return;
  }
  const gen = ++HOLD_SEQ;
  HOLD_ID = gen;
  if (P.frame !== 0) {
    cancelAnimationFrame(P.frame);
    P.frame = 0;
  }
  let done = false;
  const fallback = setTimeout(() => release(true), 1000 + (prep === null ? 0 : NAV_HOLD_MS));
  const release = (redraw: boolean) => {
    if (done) {
      return;
    }
    done = true;
    clearTimeout(fallback);
    if (nav === NAV_SEQ) {
      NAV_PENDING_PATH = null;
    }
    if (HOLD_ID === gen) {
      HOLD_ID = 0;
      if (redraw) {
        draw();
      }
    }
  };
  const ready_p = prep === null ? null : wait_bounded(prep.promise, NAV_HOLD_MS);
  const move = document.startViewTransition(ready_p === null
    ? () => {
        if (nav !== NAV_SEQ) {
          release(false);
          return;
        }
        release(false);
        change();
      }
    : async () => {
        const res = await ready_p;
        if (nav !== NAV_SEQ) {
          release(false);
          return;
        }
        release(false);
        change(finish_with(res));
      });
  // a transition another one skips rejects these
  move.ready.catch(() => release(true));
  move.finished.catch(() => {});
}

function composer_switch(from: string, to: string): void {
  BODY.want.clear();
  BODY.asked.clear();
  BODY.agent = to;
  if (to !== IMPORT.agent && $("#import").matches(":popover-open")) {
    $("#import").hidePopover();
  }
  if (from !== "") {
    sessionStorage.setItem(kept("draft." + from), Box.box_text());
    draft_flush(from);
  }
  if (from !== "" && from !== to) {
    Tts.tts_stop();
    sched_close();
    fold_cancel_all(true);
    PENDING_PAGES.clear();
    RENEW.back = null;
    LAST_TAIL_WORK.delete(from);
    const pref = from + ":";
    for (const k of [...WORK_TIMERS.keys()]) {
      if (k.startsWith(pref)) WORK_TIMERS.delete(k);
    }
  }
  P.composer = to;
  mic_stop();
  P.after = null;
  SLASH.picked.clear();
  for (const [item, xhr] of UPS) {
    UPS.delete(item);
    xhr.abort();
  }
  const next_draft = DRAFT.dirty.get(to) ?? (to === v.agent && v.held === to ? v.draft : v.kept.get(to)?.draft) ?? sessionStorage.getItem(kept("draft." + to)) ?? "";
  Box.box_set(next_draft, true);
  clearTimeout(SCROLL.settle);
  SCROLL.settle = 0;
  glide_stop();
  HELD.pending = false;
  HELD.rows = false;
  SCROLL.flushDist = 250;
  end_set(true);
  P.rows = true;
}

function sched_close(): void {
  SCHED_CANCEL_ID = null;
  SCHED_CANCEL_AGENT = null;
  if (SCHED_CONFIRM.open) SCHED_CONFIRM.close();
  if (SCHED_DLG.open) SCHED_DLG.close();
}

function sched_draw(force = false): void {
  const n = v.timers.length;
  const has = n > 0;
  const btn = $("header .timers");
  const cnt = $("header .timers .cnt");
  btn.classList.toggle("with-count", has);
  cnt.hidden = !has;
  cnt.textContent = has ? String(n) : "";
  btn.setAttribute("aria-label", has ? `Schedules (${n})` : "Schedules");
  SCHED_COUNT.hidden = !has;
  SCHED_COUNT.textContent = has ? String(n) : "";
  const live_ids = new Set(v.timers.map((t) => t.id));
  for (const id of SCHED_OPEN_TOOLS) if (!live_ids.has(id)) SCHED_OPEN_TOOLS.delete(id);
  for (const id of SCHED_EXPANDED) if (!live_ids.has(id)) SCHED_EXPANDED.delete(id);
  if (!force && !SCHED_DLG.open) {
    return;
  }
  const sig = JSON.stringify([v.agent, v.timers, [...SCHED_OPEN_TOOLS], [...SCHED_EXPANDED]]);
  if (!force && sig === SCHED_BODY_SIG) {
    return;
  }
  SCHED_BODY_SIG = sig;
  markup(SCHED_BODY, Html.timers_html(v.timers, SCHED_OPEN_TOOLS, SCHED_EXPANDED), []);
}

const OBSERVED_REPLIES = new WeakSet<Element>();
const REPLY_RO = new ResizeObserver((entries) => {
  const wraps: HTMLElement[] = [];
  for (const entry of entries) {
    const wrap = entry.target.closest<HTMLElement>(".reply-wrap");
    if (wrap !== null) wraps.push(wrap);
  }
  classify_batch(wraps);
});

function classify_batch(wraps: readonly HTMLElement[]): void {
  if (wraps.length === 0) return;
  const log_w = LOG.clientWidth;
  const need = log_w < 560 ? 62 : 70;
  const measurements: Array<{ wrap: HTMLElement; is_short: boolean; is_tight: boolean }> = [];
  for (const wrap of wraps) {
    const bubble = wrap.querySelector<HTMLElement>(":scope > .msg.reply");
    if (bubble === null) continue;
    if (!OBSERVED_REPLIES.has(bubble)) {
      OBSERVED_REPLIES.add(bubble);
      REPLY_RO.observe(bubble);
    }
    const h = bubble.offsetHeight;
    const is_short = h > 0 && h < 64;
    const is_tight = is_short && wrap.clientWidth - bubble.offsetWidth < need;
    measurements.push({ wrap, is_short, is_tight });
  }
  for (const m of measurements) {
    m.wrap.classList.toggle("short", m.is_short);
    m.wrap.classList.toggle("tight", m.is_tight);
  }
}

function classify_wrap(wrap: HTMLElement): void {
  classify_batch([wrap]);
}

function classify_wraps(all = false): void {
  const list: HTMLElement[] = [];
  for (const wrap of LOG.querySelectorAll<HTMLElement>(".reply-wrap")) {
    if (all) {
      list.push(wrap);
    } else {
      const bubble = wrap.querySelector<HTMLElement>(":scope > .msg.reply");
      if (bubble !== null && !OBSERVED_REPLIES.has(bubble)) {
        list.push(wrap);
      }
    }
  }
  classify_batch(list);
}

function tts_rebind(): void {
  classify_wraps(false);
  Tts.tts_rebind(v.agent, (msg_id) => ROWS_EL.querySelector<HTMLElement>(`.reply-wrap[data-a="${msg_id}"]`));
}

// to another agent's chat: the server sends it, the box holds its draft
function chat_to(agent: string): void {
  const from = P.composer || v.agent;
  if (agent !== v.agent) {
    Tts.tts_stop();
    for (const msg of View.view_switch(v, agent)) {
      View.link_send(v, msg);
    }
  }
  if (P.composer !== agent) {
    composer_switch(from, agent);
  }
}

function temp_edit_leave(id: string): boolean {
  const to = "/a/" + id;
  const now = stack();
  if (LAY === null && now.length >= 2 && now.at(-1) === "/a/" + id + "/edit" && now.at(-2) === to) {
    LAY = depth(to);
    travel(-1);
    return true;
  }
  history.replaceState({ chain: depth(to) }, "", to);
  return false;
}

function route(preload?: RoutePreload): void {
  NAV_PENDING_PATH = null;
  if (preload === undefined) {
    NAV_SEQ++;
  }
  const edit_id = FORM.exec(location.pathname)?.[2];
  if (edit_id !== undefined) {
    const mate = v.team.find((m) => m.id === edit_id);
    if (mate !== undefined && mate.temp && mate.archived === 0 && temp_edit_leave(edit_id)) {
      return;
    }
  }
  const p = location.pathname;
  const form = FORM.test(p);
  const page = PAGES.includes(p) || form;
  const tree = p === TREE;
  const list = p === "/" && !WIDE.matches;
  const chat = !page && !tree && !list;
  const left = !$("#log").hidden;
  const was = $("#log").hidden ? null : shown_key();
  // the chat left, as it was: read before chat_to() sets the next chat to
  // open at its end, and before hiding #log resets its scroll position
  if (!chat && left) {
    fold_cancel_all(true);
    if (SCROLL.away === null) {
      const at = SCROLL.end ? null : anchor();
      SCROLL.away = {
        a   : at === null ? null : at.a,
        ...(at?.wk === undefined ? {} : { wk: at.wk }),
        top : at === null ? 0 : at.top,
        y   : LOG.scrollTop,
        end : SCROLL.end,
        chat: shown_key(),
      };
    }
  }
  const agent = AGENT.exec(p)?.[1] ?? (tree ? new URLSearchParams(location.search).get("a") ?? home() : p === "/" ? home() : v.agent);
  // the chat left, none at the start, is kept as it was last seen
  if (P.at !== "" && agent !== v.agent) {
    copy_keep_soon(v.agent);
  }
  chat_to(agent);
  if (!chat) {
    mic_stop();
  }
  if (chat) {
    localStorage.setItem(LAST, v.agent);
  }
  copy_take();
  P.rows = true;
  document.body.classList.toggle("chat", chat);
  document.body.classList.toggle("wide", WIDE.matches);
  document.body.classList.toggle("list", list);
  LOG.hidden = !chat;
  // leaving the chat puts a phone's keyboard down (#221)
  if (tapped() && was !== (chat ? shown_key() : null)) {
    BOX.blur();
  }
  // the keyboard goes over the chat, its footer rising above it; on a page
  // of fields it shrinks the page, as without the API; Chrome tells its
  // height only while it goes over the page, and reads the last one told
  // until it tells it again (#226)
  if (KEYS !== undefined && KEYS.overlaysContent !== chat) {
    KEYS.overlaysContent = chat;
    KEYBOARD.over = 0;
  }
  keyboard();
  document.body.classList.toggle("account", page);
  document.body.classList.toggle("tree", tree);
  $("#account").hidden = !page;
  $("#tree").hidden = !tree;
  const at = location.pathname + location.search + location.hash;
  const same = at === P.at;
  if (!same || !page) {
    document.querySelectorAll<HTMLDialogElement>(".models-dialog[open]").forEach((d) => d.close());
  }
  if (!same || !chat) {
    sched_close();
  }
  if (!same) {
    if (page) {
      $("#account").innerHTML = "";
    }
    scrollTo(0, 0);
  }
  P.at = at;
  // another chat than the one left opens at its end, not where that was
  if (chat && SCROLL.away !== null && SCROLL.away.chat !== shown_key()) {
    SCROLL.away = null;
  }
  // a chat already in view stays where it is: crossing the 900px line
  // (WIDE.onchange) routes again and used to jump it to the end (#127)
  if (!chat) {
    P.shown = location.pathname;
  } else if (SCROLL.away !== null) {
    P.shown = shown_key();
  }
  if (chat && SCROLL.away !== null) {
    const away = SCROLL.away;
    SCROLL.away = null;
    if (away.wk !== undefined) {
      OPENED_WORK.add(away.wk);
    }
    HELD.pending = false;
    HELD.rows = false;
    SCROLL.flushDist = 250;
    end_set(away.end);
    P.rows = true;
    paint(true);
    if (away.end) {
      to_end();
    } else {
      const row = anchor_find(away.a);
      if (row !== null && row.getBoundingClientRect().height > 0) {
        LOG.scrollTop += row.getBoundingClientRect().top - away.top;
      } else {
        LOG.scrollTop = away.y;
      }
      end_set(at_end());
    }
    SCROLL.y = LOG.scrollTop;
    spot_sync();
    mine_show();
  }
  const edit = FORM.exec(p)?.[2];
  $("header .title").textContent = !page ? "" : !form ? "Settings" : edit === undefined ? "New agent" : v.team.find((m) => m.id === edit)?.name ?? "";
  if (!page) {
    PAGE_SEQ++;
  } else if (!same || $("#account").childElementCount === 0) {
    if (form) {
      const target_id = edit ?? null;
      if (preload?.kind === "agent" && preload.id === target_id) {
        if (preload.ready) {
          agent_page_commit(target_id, preload.data, ++PAGE_SEQ);
        } else {
          void agent_page(target_id, preload.promise, true);
        }
      } else {
        void agent_page(target_id, consume_agent_bundle(), false);
      }
    } else {
      if (preload?.kind === "settings") {
        if (preload.ready) {
          account_commit(preload.data, ++PAGE_SEQ);
        } else {
          void account(preload.promise, true);
        }
      } else {
        void account(consume_settings_bundle(), false);
      }
    }
  }
  for (const f of [...RENEW.dirty]) {
    if (!f.isConnected) {
      RENEW.dirty.delete(f);
    }
  }
  if (tree) {
    Tree.tree_show(v.agent);
  } else {
    Tree.tree_hide();
  }
  in_use();
  notes_close();
  paint_now();
}

function popped(ev: PopStateEvent): void {
  const want = LAY;
  const now = stack();
  const k = want === null ? 0 : shared(now, want);
  if (want !== null && now.length > k) {
    travel(k - now.length);
    return;
  }
  LAY = null;
  if (want !== null) {
    lay(want, k, false);
    moved(want.length - depth(P.at).length, route);
  } else if (location.pathname + location.search + location.hash !== P.at) {
    open_early(location.pathname + location.search);
    const levels = stack().length - depth(P.at).length;
    if (get(ev, "hasUAVisualTransition") === true) {
      route();
    } else {
      moved(levels, route);
    }
  }
  Viewer.viewer_sync();
  draw();
}

const PAGE_WAIT = 10000;
const NOTIFY_WAIT = 3000;
let PAGE_SEQ = 0;

function with_timeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([p.catch(() => fallback), new Promise<T>((ok) => setTimeout(ok, ms, fallback))]);
}

function signed_out(): void {
  document.body.hidden = true;
  void with_timeout(copies_drop(), NOTIFY_WAIT, undefined).finally(() => {
    location.href = "/";
  });
}

function retry_note(box: Element, text: string, on_retry: () => void): void {
  const p = document.createElement("p");
  p.className = "sub";
  p.textContent = text + " ";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "chip retry";
  button.textContent = "Try again";
  button.onclick = on_retry;
  p.append(button);
  box.replaceChildren(p);
}

function account_recover(): void {
  const p = location.pathname;
  const el = $("#account");
  if (PAGES.includes(p) && (el.childElementCount === 0 || el.querySelector(".owned .retry") !== null)) {
    void account();
  } else if (FORM.test(p) && (el.childElementCount === 0 || el.querySelector(".retry") !== null)) {
    void agent_page(FORM.exec(p)?.[2] ?? null);
  }
}

// the agents
async function agents(): Promise<{ agents: Html.Agent[] } | 401 | null> {
  const res = await fetch("/api/agents", { signal: AbortSignal.timeout(PAGE_WAIT) }).catch(() => null);
  if (res?.status === 401) {
    return 401;
  }
  return res?.ok ? ((await res.json().catch(() => null)) as { agents: Html.Agent[] } | null) : null;
}

type ChooserItem = { value: string; text: string; small?: string; taken?: string };
type ChooserSource = ChooserItem[] | (() => Promise<{ ok: true; items: ChooserItem[] } | { ok: false; error: string }>);

function open_chooser_modal(
  form: HTMLFormElement,
  is_active: () => boolean,
  title: string,
  source: ChooserSource,
  empty: string,
  done: (value: string) => void,
  allow_manual = false,
  taken_set?: Set<string>,
): void {
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const fallback_sel = opener?.classList.contains("madd") && opener.dataset.l
    ? `.madd[data-l="${CSS.escape(opener.dataset.l)}"]`
    : opener?.classList.contains("one-pick") && opener.dataset.one
      ? `.one-pick[data-one="${CSS.escape(opener.dataset.one)}"]`
      : null;
  let picked = false;
  const dialog = document.createElement("dialog");
  dialog.className = "models-dialog";
  dialog.setAttribute("aria-labelledby", "add-title");
  const kind = title.startsWith("Choose provider") ? "providers" : title.startsWith("Choose voice") ? "voices" : "models";
  const ph = kind === "providers" ? "Filter providers" : kind === "voices" ? "Search or enter voice ID" : allow_manual ? "Search or enter model ID" : "Filter models";
  dialog.innerHTML = `<div class="bar"><h2 id="add-title">${Html.esc(title)}</h2><button class="chip" autofocus>Close</button></div><input type="search" placeholder="${ph}" aria-label="${ph}" enterkeyhint="done"><div class="model-results"></div>`;
  form.after(dialog);
  const search = find(dialog, "input", HTMLInputElement);
  const choices = find(dialog, ".model-results", HTMLElement);
  let items: ChooserItem[] = Array.isArray(source) ? source : [];
  let state: "ready" | "loading" | "error" = Array.isArray(source) ? "ready" : "loading";
  let err_text = "";
  const manual_btn = (): string => {
    if (!allow_manual) return "";
    const raw = search.value.trim();
    if (raw === "" || (taken_set?.has(raw) ?? false)) return "";
    if (items.some((m) => m.value === raw)) return "";
    return `<button type="button" class="manual-add" data-model="${Html.esc(raw)}">Add “${Html.esc(raw)}”</button>`;
  };
  const show = () => {
    if (state === "loading") {
      choices.innerHTML = `<p class="muted" role="status" aria-live="polite">Loading ${kind}…</p>` + manual_btn();
      return;
    }
    if (state === "error") {
      choices.innerHTML = `<p class="err" role="alert">${Html.esc(err_text)}</p>` + manual_btn();
      return;
    }
    const want = search.value.trim().toLowerCase();
    const match = items.filter((m) => (m.text + " " + (m.small ?? "")).toLowerCase().includes(want));
    const rows = match.map((m) => `<button type="button" data-model="${Html.esc(m.value)}"${m.taken ? " disabled" : ""}>${Html.esc(m.text)}${m.small ? ` <small>${Html.esc(m.small)}</small>` : ""}${m.taken ? " · " + m.taken : ""}</button>`).join("");
    const manual = manual_btn();
    choices.innerHTML = (rows + manual) || `<p>${items.length ? "No matching " + kind + "." : empty}</p>`;
    choices.scrollTop = 0;
  };
  search.oninput = show;
  search.onkeydown = (ev) => {
    if (ev.key === "Enter" && !ev.isComposing) {
      ev.preventDefault();
      if (allow_manual) {
        const btn = choices.querySelector<HTMLButtonElement>("button.manual-add");
        if (btn !== null && !btn.disabled) {
          btn.click();
          return;
        }
      }
      search.blur();
    }
  };
  let backdrop_down = false;
  dialog.onpointerdown = (ev) => { backdrop_down = outside_dialog(dialog, ev); };
  dialog.onpointercancel = () => { backdrop_down = false; };
  dialog.addEventListener("cancel", () => { backdrop_down = false; });
  dialog.onclick = (ev) => {
    const from_backdrop = backdrop_down;
    backdrop_down = false;
    const b = (ev.target as HTMLElement).closest("button");
    if (b) {
      if (b.disabled) return;
      if (b.dataset.model) {
        picked = true;
        dialog.close();
        done(b.dataset.model);
      } else {
        dialog.close();
      }
      return;
    }
    if (from_backdrop && ev.detail !== 0 && outside_dialog(dialog, ev)) dialog.close();
  };
  dialog.onclose = () => {
    backdrop_down = false;
    dialog.remove();
    if (picked || !is_active()) return;
    if (opener !== null && opener.isConnected) opener.focus();
    else if (fallback_sel !== null) form.querySelector<HTMLElement>(fallback_sel)?.focus();
  };
  show();
  dialog.showModal();
  if (DESK.matches) search.focus();
  if (!Array.isArray(source)) {
    void source().then((res) => {
      if (!dialog.open || !is_active()) return;
      if (res.ok) {
        items = res.items;
        state = "ready";
      } else {
        err_text = res.error;
        state = "error";
      }
      show();
    });
  }
}

function speed_pct(val: number): string {
  return (((val - 0.5) / 1.5) * 100).toFixed(2) + "%";
}

function snap_speed(raw: string | number | undefined): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1;
  return Math.round(Math.min(2, Math.max(0.5, n)) * 4) / 4;
}

// new agent (id null) or an agent's settings
async function agent_page(id: string | null, pending_bundle?: Promise<AgentBundle>, show_loading = false): Promise<void> {
  const seq = ++PAGE_SEQ;
  const want_path = id === null ? "/new" : "/a/" + id + "/edit";
  const el = $("#account");
  let slow_timer = 0;
  if (show_loading) {
    el.innerHTML = `<p class="sub">Loading…</p>`;
  } else {
    slow_timer = window.setTimeout(() => {
      if (seq === PAGE_SEQ && location.pathname === want_path && el.childElementCount === 0) {
        el.innerHTML = `<p class="sub">Loading…</p>`;
      }
    }, NAV_HOLD_MS);
  }
  const bundle = await (pending_bundle ?? load_agent_bundle());
  clearTimeout(slow_timer);
  if (seq !== PAGE_SEQ || location.pathname !== want_path) {
    return;
  }
  agent_page_commit(id, bundle, seq);
}

function agent_page_commit(id: string | null, bundle: AgentBundle, seq: number): void {
  const el = $("#account");
  if (bundle.unauth) {
    signed_out();
    return;
  }
  const all = bundle.agents;
  const cfg_page = bundle.settings;
  const a = id === null ? null : all?.agents.find((x) => x.id === id) ?? null;
  if (all === null || (id !== null && a === null)) {
    $("header .title").textContent = "";
    if (all === null) {
      retry_note(el, "Could not read the agents. Try again in a moment.", () => void agent_page(id, undefined, true));
    } else {
      const mate = id === null ? undefined : v.team.find((m) => m.id === id);
      el.innerHTML = mate !== undefined && mate.temp && mate.archived !== 0
        ? `<p class="sub">${Html.esc(mate.name)} is a temporary agent that has finished and been archived.</p>`
        : `<p class="sub">No such agent.</p>`;
    }
    if (all !== null && LAY === null && FORM.exec(location.pathname)?.[2] === id && stack().includes("/a/" + id)) {
      // no chat above: the list is, for < and the phone's back alike
      LAY = ["/", location.pathname];
      travel(1 - stack().length);
    }
    return;
  }
  if (a !== null && (a.temp ?? 0) !== 0) {
    if (!temp_edit_leave(a.id)) {
      route();
    }
    return;
  }
  const cfg_val = (k: string) => (cfg_page?.settings.find((r) => r.key === k)?.value ?? "").trim();
  const tp_id = cfg_val("tts_provider");
  const tp = cfg_page === null
    ? null
    : tp_id !== ""
      ? (cfg_page.api_providers.find((p) => p.id === tp_id) ?? null)
      : (cfg_page.api_providers.find((p) => p.id === "openrouter-api") ?? cfg_page.api_providers.find((p) => p.openrouter) ?? cfg_page.api_providers[0] ?? null);
  const tts_model = cfg_val("tts");
  const tts_info: Html.AgentTtsInfo = {
    openrouter   : tp !== null && tp.enabled && tp.openrouter,
    has_model    : tts_model !== "",
    global_voice : cfg_val("tts_voice"),
    global_speed : snap_speed(cfg_val("tts_speed") || "1"),
  };
  $("header .title").textContent = a?.name ?? "New agent";
  const stage = document.createElement("div");
  stage.innerHTML = Html.agent_html(a, tts_info);
  const form = find(stage, "form", HTMLFormElement);
  const [name, prompt, head] = [find(form, "[name=name]", HTMLInputElement), find(form, "[name=prompt]", HTMLTextAreaElement), find(form, ".prompt-head", HTMLElement)];
  const speed_range = form.querySelector<HTMLInputElement>("input[name=tts_speed]");
  const speed_val = form.querySelector<HTMLElement>(".set.speed .speed-val");
  const speed_draw = (val: number) => {
    const is_def = Math.abs(val - tts_info.global_speed) < 1e-9;
    const label = Html.format_speed(val) + (is_def ? " (default)" : "");
    if (speed_val !== null) speed_val.textContent = label;
    if (speed_range !== null) {
      speed_range.style.setProperty("--at", speed_pct(val));
      speed_range.setAttribute("aria-valuetext", label);
    }
  };
  const prefix_draw = () => {
    const trimmed = name.value.trim();
    head.textContent = trimmed === "" ? "You are …" : "You are " + trimmed + ".";
    head.classList.toggle("empty", trimmed === "");
  };
  head.onclick = () => prompt.focus();
  if (a === null) {
    const heads = form.querySelectorAll<HTMLInputElement>("[name=picture][value^='head-']");
    heads[Math.floor(Math.random() * heads.length)].checked = true;
  }
  RENEW.dirty.clear();
  const pending = { n: 0 };
  form.oninput = (ev) => {
    RENEW.dirty.add(form);
    if (ev.target === name) {
      prefix_draw();
    } else if (ev.target === speed_range && speed_range !== null) {
      speed_draw(snap_speed(speed_range.value));
    }
  };
  form.onsubmit = (ev) => {
    ev.preventDefault();
    if (a === null) {
      void agent_save(form, null, seq, pending, undefined, tts_info.global_speed);
    } else if (document.activeElement instanceof HTMLElement && form.contains(document.activeElement)) {
      document.activeElement.blur();
    }
  };
  // OpenRouter voice chooser on agent page
  form.addEventListener("click", (ev) => {
    const pick = (ev.target as HTMLElement).closest<HTMLButtonElement>(".one-pick[data-one='agent_tts_voice']");
    if (pick === null || tp === null || !tts_info.openrouter || !tts_info.has_model) {
      return;
    }
    const hidden = form.querySelector<HTMLInputElement>("input[name=tts_voice]");
    if (hidden === null) return;
    const now = hidden.value.trim();
    const def_label = tts_info.global_voice !== "" ? "Default (" + tts_info.global_voice + ")" : "Default (none)";
    const source: ChooserSource = async () => {
      try {
        const res = await fetch("/api/providers/" + encodeURIComponent(tp.id) + "/models", { signal: AbortSignal.timeout(PAGE_WAIT) });
        if (res.ok) {
          const got = (await res.json()) as { tts?: Array<{ id: string; voices?: string[] }> };
          const hit = (got.tts ?? []).find((m) => m.id === tts_model);
          const voices = hit?.voices ?? [];
          const items: ChooserItem[] = [
            { value: "__clear__", text: def_label, taken: now === "" ? "Chosen" : "" },
            ...voices.map((v_id): ChooserItem => ({ value: v_id, text: v_id, taken: v_id === now ? "Chosen" : "" })),
          ];
          return { ok: true, items };
        }
      } catch {}
      const cached = cfg_page?.lists.tts[tp.id] ?? [];
      const hit = cached.find((m) => m.id === tts_model);
      const voices = hit?.voices ?? [];
      const items: ChooserItem[] = [
        { value: "__clear__", text: def_label, taken: now === "" ? "Chosen" : "" },
        ...voices.map((v_id): ChooserItem => ({ value: v_id, text: v_id, taken: v_id === now ? "Chosen" : "" })),
      ];
      return { ok: true, items };
    };
    open_chooser_modal(
      form,
      () => seq === PAGE_SEQ && form.isConnected,
      "Choose voice · TTS",
      source,
      "Type a custom voice ID or leave default.",
      (value) => {
        const next_val = value === "__clear__" ? "" : value.trim();
        hidden.value = next_val;
        const wrap = form.querySelector<HTMLElement>(".set[data-key='tts_voice'] .onewrap");
        if (wrap !== null) {
          wrap.innerHTML = Html.agent_voice_pick_html(next_val, tts_info.global_voice);
        }
        RENEW.dirty.add(form);
        if (a !== null) {
          void agent_save(form, a, seq, pending, hidden, tts_info.global_speed);
        }
        form.querySelector<HTMLElement>(".one-pick[data-one='agent_tts_voice']")?.focus();
      },
      true,
    );
  });
  // an agent's settings save as they change; a new one waits for Create
  if (a !== null) {
    form.onchange = (ev) => {
      const target = ev.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        void agent_save(form, a, seq, pending, target, tts_info.global_speed);
      }
    };
  }
  const file = find(form, ".upfile", HTMLInputElement);
  find(form, ".upload", HTMLButtonElement).onclick = () => file.click();
  file.onchange = () => {
    const got = file.files?.[0];
    file.value = "";
    if (got !== undefined) {
      void picture_up(form, got);
    }
  };
  stage.querySelector<HTMLButtonElement>(".archive")?.addEventListener("click", () => {
    if (a === null) {
      return;
    }
    const msg = "Archive " + a.name + "? It leaves the chat list and the team. A running turn and its jobs finish; its timers pause. You can restore it in Settings.";
    if (confirm(msg)) {
      void View.post("/api/agents/" + a.id + "/archive", {}).then((out) => {
        prefetch_invalidate();
        if (out.error === undefined) {
          go("/");
        } else {
          toast(text_of(out.error));
        }
      });
    }
  });
  el.replaceChildren(...stage.childNodes);
}

// an upload, cropped square to 256 px, into the media store, picked
async function picture_up(form: HTMLFormElement, file: File): Promise<void> {
  const why = must(form.querySelector(".up .why"), "the upload's why");
  why.textContent = "Uploading…";
  try {
    const img = await createImageBitmap(file);
    const side = Math.min(img.width, img.height);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = Math.min(256, side);
    must(canvas.getContext("2d"), "a 2d canvas").drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((ok) => canvas.toBlob(ok, "image/png"));
    // a new agent's goes to the open chat's agent till it is made, then to its own
    const res = await fetch("/api/media?name=picture.png&agent=" + encodeURIComponent(FORM.exec(location.pathname)?.[2] ?? v.agent), { method: "POST", body: blob });
    const out = (await res.json()) as { url?: string; error?: string };
    if (out.url === undefined) {
      throw new Error(out.error ?? "HTTP " + res.status);
    }
    const faces = must(form.querySelector(".faces"), "the faces");
    faces.querySelector(`[value^="/media/"]`)?.closest("label")?.remove();
    faces.insertAdjacentHTML("afterbegin", Html.face_pick_html(out.url, true));
    RENEW.dirty.add(form);
    why.textContent = "";
    faces.querySelector("input")?.dispatchEvent(new Event("change", { bubbles: true }));
  } catch (err) {
    why.textContent = "Could not upload it: " + err_why(err);
  }
}

type AgentSave = {
  id: string | null;
  seq: number;
  key: string;
  body: Record<string, string | number | boolean | null>;
  form: HTMLFormElement;
  pending: { n: number };
};

const AGENT_FIELDS = new Set(["name", "about", "picture", "prompt", "tts_voice", "tts_speed"]);

// one save at a time: new agents post the whole form, existing agents
// snapshot only the changed field so queued edits survive navigation and
// never clobber concurrent edits or another page's DOM
let AGENT_SAVES = Promise.resolve();

function agent_save(form: HTMLFormElement, a: Html.Agent | null, seq: number, pending: { n: number }, target?: HTMLInputElement | HTMLTextAreaElement, global_speed = 1): Promise<void> {
  let key = "";
  let body: Record<string, string | number | boolean | null>;
  if (a === null) {
    const data = new FormData(form);
    const text = (k: string) => text_of(data.get(k));
    const raw_spd = data.get("tts_speed");
    const spd = typeof raw_spd === "string" ? snap_speed(raw_spd) : global_speed;
    const tts_speed = Math.abs(spd - global_speed) < 1e-9 ? null : spd;
    body = { name: text("name"), about: text("about"), picture: text("picture"), prompt: text("prompt"), tts_voice: text("tts_voice").trim(), tts_speed };
    form.querySelectorAll(".err, .save .why").forEach((e) => (e.textContent = ""));
  } else {
    key = target?.name ?? "";
    if (!AGENT_FIELDS.has(key) || target === undefined) {
      return AGENT_SAVES;
    }
    if (key === "tts_speed") {
      const spd = snap_speed(target.value);
      const is_def = Math.abs(spd - global_speed) < 1e-9;
      body = { tts_speed: is_def ? null : spd };
      if (a.id === v.agent) {
        Tts.tts_set_rate(spd);
      }
    } else if (key === "tts_voice") {
      body = { tts_voice: target.value.trim() };
    } else {
      body = { [key]: target.value };
    }
    const err = form.querySelector(`.set[data-key="${key}"] .err`) ?? (key === "picture" ? form.querySelector(".up .why") : null);
    if (err !== null) {
      err.textContent = "";
    }
  }
  pending.n++;
  RENEW.dirty.add(form);
  const job: AgentSave = { id: a?.id ?? null, seq, key, body, form, pending };
  AGENT_SAVES = AGENT_SAVES.then(() => agent_save_now(job));
  return AGENT_SAVES;
}

async function agent_save_now(job: AgentSave): Promise<void> {
  RENEW.saving++;
  const out = await View.post("/api/agents" + (job.id === null ? "" : "/" + job.id), job.body).finally(() => {
    RENEW.saving--;
    prefetch_invalidate();
  });
  job.pending.n = Math.max(0, job.pending.n - 1);
  const still = job.seq === PAGE_SEQ && job.form.isConnected && (job.id === null ? location.pathname === "/new" : FORM.exec(location.pathname)?.[2] === job.id);
  if (out.error !== undefined) {
    if (job.key === "tts_speed" && job.id === v.agent && v.tts_speed !== undefined) {
      Tts.tts_set_rate(v.tts_speed);
    }
    if (!job.form.isConnected) {
      RENEW.dirty.delete(job.form);
    }
    if (still) {
      const why = job.key === "picture" ? job.form.querySelector(".up .why") : job.form.querySelector(`.set[data-key="${job.key}"] .err`) ?? job.form.querySelector(".save .why");
      if (why === null) {
        toast(text_of(out.error));
      } else {
        why.textContent = text_of(out.error);
      }
    } else {
      toast(text_of(out.error));
    }
    return;
  }
  if (job.pending.n === 0 || !job.form.isConnected) {
    RENEW.dirty.delete(job.form);
  }
  if (job.id === null) {
    if (still) {
      go("/a/" + text_of(get(out.agent, "id")));
    }
    return;
  }
  if (still && typeof job.body.name === "string") {
    const title = job.body.name.trim();
    if (title !== "") {
      $("header .title").textContent = title;
    }
  }
}

function archived_draw(root: ParentNode = $("#account")): void {
  const box = root.querySelector<HTMLElement>(".archived");
  if (box === null) {
    return;
  }
  box.innerHTML = Html.archived_html(v.team);
  box.onclick = async (ev) => {
    const b = (ev.target as HTMLElement).closest<HTMLButtonElement>("button");
    const id = b?.closest<HTMLElement>("[data-id]")?.dataset.id;
    const m = v.team.find((x) => x.id === id);
    if (b === null || m === undefined) {
      return;
    }
    if (b.classList.contains("restore")) {
      const out = await View.post("/api/agents/" + m.id + "/restore", {});
      prefetch_invalidate();
      toast(out.error === undefined ? m.name + " is back in the chat list." : text_of(out.error));
      return;
    }
    const left = (await fetch("/api/agents/" + m.id + "/left").then((r) => r.json()).catch(() => ({ left: [] }))) as { left: string[] };
    const folders = left.left.length === 0 ? "" : "\n\nThese scratch folders stay, on devices not open now: " + left.left.join(", ") + ".";
    if (!confirm("Delete " + m.name + " for good? Its memory is deleted and can't be brought back, and so are its scratch folders on the open devices." + folders)) {
      return;
    }
    const res = await fetch("/api/agents/" + m.id, { method: "DELETE" }).catch(() => null);
    prefetch_invalidate();
    const out = ((await res?.json().catch(() => null)) ?? { error: "Can't reach Ki." }) as { error?: string };
    toast(out.error ?? m.name + " is deleted.");
  };
}

async function account(pending_bundle?: Promise<SettingsBundle>, show_loading = false): Promise<void> {
  const seq = ++PAGE_SEQ;
  const el = $("#account");
  let slow_timer = 0;
  if (show_loading) {
    el.innerHTML = `<p class="sub">Loading…</p>`;
  } else {
    slow_timer = window.setTimeout(() => {
      if (seq === PAGE_SEQ && PAGES.includes(location.pathname) && el.childElementCount === 0) {
        el.innerHTML = `<p class="sub">Loading…</p>`;
      }
    }, NAV_HOLD_MS);
  }
  const bundle = await (pending_bundle ?? load_settings_bundle());
  clearTimeout(slow_timer);
  if (seq !== PAGE_SEQ || !PAGES.includes(location.pathname)) {
    return;
  }
  account_commit(bundle, seq);
}

function account_commit(bundle: SettingsBundle, seq: number): void {
  if (bundle.unauth) {
    signed_out();
    return;
  }
  const el = $("#account");
  const stage = document.createElement("div");
  stage.innerHTML = Html.account_html();
  archived_draw(stage);
  RENEW.dirty.clear();
  el.oninput = (ev) => {
    const form = (ev.target as Element).closest("form");
    if (form !== null) {
      RENEW.dirty.add(form);
    }
  };
  mcp_draw(stage);
  find(stage, ".out", HTMLElement).onclick = () => void signout();
  const owned = find(stage, ".owned", HTMLElement);
  if (bundle.settings === null) {
    retry_note(owned, "Could not read the server's settings. Try again in a moment.", () => void account(undefined, true));
  } else {
    try {
      settings_draw(bundle.settings, seq, stage);
    } catch (err) {
      console.error(err);
      retry_note(owned, "Could not display the server's settings.", () => void account(undefined, true));
    }
  }
  notify_render(stage, bundle.bell, seq, false);
  senders_mount(find(stage, ".senders", HTMLElement), bundle.senders, bundle.loaded_agents, seq);
  peers_mount(find(stage, ".peers", HTMLElement), bundle.peers, seq);
  el.replaceChildren(...stage.childNodes);
}

function notify_render(root: ParentNode, bell: Bell | null, seq: number, refocus: boolean): void {
  const slot = root.querySelector(".general .notify-slot") ?? root.querySelector(".notify-slot");
  if (slot === null) {
    return;
  }
  const prev = slot.querySelector<HTMLButtonElement>("#set-notify");
  const had = prev !== null && document.activeElement === prev;
  const nowhere = document.activeElement === null || document.activeElement === document.body;
  slot.querySelector(".notify-row")?.remove();
  if (bell === null) {
    return;
  }
  slot.insertAdjacentHTML("beforeend", Html.notify_html(bell.state));
  const button = slot.querySelector<HTMLButtonElement>(".notify");
  const push = bell.push;
  if (button !== null && push !== null) {
    button.onclick = () => {
      const owned = document.activeElement === button;
      button.disabled = true;
      void notify(bell.state !== "on", push, seq, owned);
    };
  }
  if (button !== null && !button.disabled && (had || (refocus && nowhere))) {
    button.focus();
  }
}

async function notify_draw(seq: number, refocus = false): Promise<void> {
  const bell = await notify_state().catch(() => null);
  if (bell === 401) {
    signed_out();
    return;
  }
  if (seq !== PAGE_SEQ || !PAGES.includes(location.pathname)) {
    return;
  }
  notify_render($("#account"), bell, seq, refocus);
}

type FormResult = { ok: true } | { ok: false; error: string };

function api_key_error(msg: string | undefined, fallback: string): string {
  if (msg === undefined || msg === "") {
    return fallback;
  }
  return msg
    .replace(/\bA sender\b/g, "An API key")
    .replace(/\ba sender\b/g, "an API key")
    .replace(/\bSender\b/g, "API key")
    .replace(/\bsender\b/g, "API key");
}

function server_error(msg: string | undefined, fallback: string): string {
  if (msg === undefined || msg === "") {
    return fallback;
  }
  return msg
    .replace(/\bPeer\b/g, "Server")
    .replace(/\bpeer\b/g, "server");
}

function outside_dialog(dialog: HTMLDialogElement, ev: MouseEvent): boolean {
  if (ev.target !== dialog) {
    return false;
  }
  const box = dialog.getBoundingClientRect();
  return ev.clientX < box.left || ev.clientX > box.right || ev.clientY < box.top || ev.clientY > box.bottom;
}

function random_key(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let bin = "";
  for (const b of bytes) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function ordered_active_agents(
  list: Array<{ id: string; name: string; archived: number; parent: string | null; ord: number; temp: boolean | number }>,
): Array<{ id: string; name: string }> {
  const active = list.filter((a) => a.archived === 0);
  const by_ord = (a: { ord: number; id: string }, b: { ord: number; id: string }) => a.ord - b.ord || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const kids = (parent: string | null) => active.filter((a) => a.parent === parent).sort(by_ord);
  const out: Array<{ id: string; name: string }> = [];
  const seen = new Set<string>();
  const walk = (parent: string | null) => {
    for (const a of kids(parent)) {
      if (seen.has(a.id)) {
        continue;
      }
      seen.add(a.id);
      if (!a.temp) {
        out.push({ id: a.id, name: a.name });
      }
      walk(a.id);
    }
  };
  walk(null);
  for (const a of active.filter((x) => !seen.has(x.id) && !x.temp).sort(by_ord)) {
    out.push({ id: a.id, name: a.name });
  }
  return out;
}

function open_form_dialog(
  markup_html: string,
  on_submit: (form: HTMLFormElement) => Promise<FormResult>,
  on_saved: () => void,
  on_open?: (dialog: HTMLDialogElement, form: HTMLFormElement) => (() => void) | void,
): void {
  const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const dialog = document.createElement("dialog");
  dialog.className = "models-dialog";
  dialog.setAttribute("aria-labelledby", "dlg-title");
  dialog.innerHTML = markup_html;
  $("#account").appendChild(dialog);

  let submitting = false;
  let closed = false;
  let handled_focus = false;
  let backdrop_down = false;
  let cleanup: (() => void) | undefined;

  const form = dialog.querySelector<HTMLFormElement>("form");
  const set_busy = (busy: boolean) => {
    submitting = busy;
    for (const btn of dialog.querySelectorAll<HTMLButtonElement>("button[type=submit], .close-dlg, .test-peer, .test-prov")) {
      btn.disabled = busy;
    }
  };

  dialog.onpointerdown = (ev) => {
    backdrop_down = outside_dialog(dialog, ev);
  };
  dialog.onpointercancel = () => {
    backdrop_down = false;
  };
  dialog.addEventListener("cancel", (ev) => {
    backdrop_down = false;
    if (submitting) {
      ev.preventDefault();
    }
  });

  dialog.onclick = (ev) => {
    const from_backdrop = backdrop_down;
    backdrop_down = false;
    if (submitting) {
      return;
    }
    const target = ev.target as HTMLElement;
    if (target.closest(".close-dlg") !== null) {
      dialog.close();
      return;
    }
    if (from_backdrop && ev.detail !== 0 && outside_dialog(dialog, ev)) {
      dialog.close();
    }
  };

  if (form !== null) {
    cleanup = on_open?.(dialog, form) ?? undefined;
    form.onsubmit = async (ev) => {
      ev.preventDefault();
      if (submitting || form.querySelector<HTMLButtonElement>("button[type=submit]")?.disabled) {
        return;
      }
      const note = form.querySelector<HTMLElement>(".test-note");
      if (note !== null) {
        note.textContent = "";
        note.classList.remove("fail");
      }
      const err = form.querySelector<HTMLElement>(".err");
      if (err !== null) {
        err.textContent = "";
      }
      set_busy(true);
      RENEW.saving++;
      let res: FormResult;
      try {
        res = await on_submit(form);
      } finally {
        RENEW.saving--;
      }
      set_busy(false);
      if (res.ok) {
        if (!closed && dialog.open) {
          handled_focus = true;
          dialog.close();
        }
        on_saved();
      } else if (!closed && dialog.open && err !== null) {
        err.textContent = res.error;
      } else if (res.error !== "") {
        toast(res.error);
      }
    };
  }

  dialog.onclose = () => {
    closed = true;
    backdrop_down = false;
    cleanup?.();
    if (form !== null) {
      RENEW.dirty.delete(form);
    }
    dialog.remove();
    if (!handled_focus && trigger !== null && trigger.isConnected) {
      trigger.focus();
    }
  };

  dialog.showModal();
  if (DESK.matches) {
    dialog.querySelector<HTMLInputElement>("form input:not([type=checkbox]):not([readonly])")?.focus();
  }
}

function senders_mount(
  box: HTMLElement,
  initial: Sender[] | null,
  loaded_agents: Array<{ id: string; name: string; archived: number; parent: string | null; ord: number; temp: number }> | undefined,
  seq: number,
): void {
  if (initial === null) {
    box.innerHTML = `<p class="muted">Could not load API keys.</p>`;
    return;
  }
  const active_agents = () => ordered_active_agents(v.team.length > 0 ? v.team : loaded_agents ?? []);
  let senders = initial;
  const deleting = new Set<string>();
  const still_here = () => seq === PAGE_SEQ && PAGES.includes(location.pathname);

  const open_sender_modal = () => {
    const token = random_key();
    open_form_dialog(
      Html.sender_dialog_html(token, active_agents()),
      async (form): Promise<FormResult> => {
        const name = (form.elements.namedItem("name") as HTMLInputElement).value.trim();
        const agents = [...form.querySelectorAll<HTMLInputElement>('input[name="agents"]:checked')].map((el) => el.value);
        const r = await fetch("/api/senders", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, agents, token }) }).catch(() => null);
        if (r?.status === 401) {
          signed_out();
          return { ok: false, error: "" };
        }
        const out = r === null ? null : ((await r.json().catch(() => null)) as { sender?: Sender; error?: string } | null);
        if (r?.ok && out?.sender !== undefined) {
          prefetch_invalidate();
          if (!still_here()) {
            toast("API key " + out.sender.name + " created; open Settings to manage it.");
            return { ok: true };
          }
          senders = [...senders, out.sender];
          return { ok: true };
        }
        return { ok: false, error: api_key_error(out?.error, "Could not create API key.") };
      },
      () => {
        if (!still_here()) {
          return;
        }
        draw();
        document.querySelector<HTMLButtonElement>("#account .senders .sender-add-btn")?.focus();
      },
      (dialog, form) => {
        const tok_input = form.querySelector<HTMLInputElement>("#api-key-token");
        const copy_btn = form.querySelector<HTMLButtonElement>(".copy-tok");
        let closed = false;
        let timer = 0;
        const show_copy_err = () => {
          tok_input?.focus();
          tok_input?.select();
          const err = form.querySelector<HTMLElement>(".err");
          if (err !== null) {
            err.textContent = "Could not copy automatically — the API key is selected so you can copy it manually.";
          }
        };
        if (tok_input !== null) {
          tok_input.onclick = () => tok_input.select();
        }
        if (copy_btn !== null) {
          copy_btn.onclick = () => {
            const write = navigator.clipboard?.writeText?.bind(navigator.clipboard);
            if (write === undefined) {
              show_copy_err();
              return;
            }
            let p: Promise<void>;
            try {
              p = write(token);
            } catch {
              show_copy_err();
              return;
            }
            void p.then(
              () => {
                if (closed || !dialog.open) {
                  return;
                }
                const err = form.querySelector<HTMLElement>(".err");
                if (err !== null) {
                  err.textContent = "";
                }
                copy_btn.textContent = "Copied";
                clearTimeout(timer);
                timer = window.setTimeout(() => {
                  if (!closed && dialog.open) {
                    copy_btn.textContent = "Copy";
                  }
                }, 1500);
              },
              () => {
                if (!closed && dialog.open) {
                  show_copy_err();
                }
              },
            );
          };
        }
        return () => {
          closed = true;
          clearTimeout(timer);
        };
      },
    );
  };

  const draw = () => {
    if (!still_here()) {
      return;
    }
    const slot = box;
    slot.innerHTML = Html.senders_html(senders, active_agents());
    const add_btn = slot.querySelector<HTMLButtonElement>(".sender-add-btn");
    if (add_btn !== null) {
      add_btn.onclick = () => open_sender_modal();
    }
    for (const btn of slot.querySelectorAll<HTMLButtonElement>("[data-revoke]")) {
      const id = btn.dataset.revoke ?? "";
      if (deleting.has(id)) {
        btn.disabled = true;
      }
      btn.onclick = async () => {
        if (btn.disabled || deleting.has(id)) {
          return;
        }
        deleting.add(id);
        btn.disabled = true;
        try {
          const r = await fetch("/api/senders/" + encodeURIComponent(id), { method: "DELETE" }).catch(() => null);
          if (r?.status === 401) {
            signed_out();
            return;
          }
          if (r?.ok) {
            prefetch_invalidate();
            deleting.delete(id);
            if (!still_here()) {
              return;
            }
            senders = senders.filter((x) => x.id !== id);
            draw();
            document.querySelector<HTMLButtonElement>("#account .senders .sender-add-btn")?.focus();
          } else {
            const out = r === null ? null : ((await r.json().catch(() => null)) as { error?: string } | null);
            deleting.delete(id);
            if (still_here()) {
              draw();
            }
            toast(api_key_error(out?.error, "Could not remove API key."));
          }
        } finally {
          deleting.delete(id);
        }
      };
    }
  };
  draw();
}

function peers_mount(box: HTMLElement, initial: Peer[] | null, seq: number): void {
  if (initial === null) {
    box.innerHTML = `<p class="muted">Could not load servers.</p>`;
    return;
  }
  let peers = initial;
  const deleting = new Set<string>();
  const still_here = () => seq === PAGE_SEQ && PAGES.includes(location.pathname);

  const open_peer_modal = (existing: Peer | null) => {
    let cancel_test = () => {};
    open_form_dialog(
      Html.peer_dialog_html(existing),
      async (form): Promise<FormResult> => {
        cancel_test();
        const name = (form.elements.namedItem("name") as HTMLInputElement).value.trim();
        const url = (form.elements.namedItem("url") as HTMLInputElement).value.trim();
        const token = (form.elements.namedItem("token") as HTMLInputElement).value.trim();
        if (existing === null) {
          const r = await fetch("/api/peers", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, url, token }) }).catch(() => null);
          if (r?.status === 401) {
            signed_out();
            return { ok: false, error: "" };
          }
          const out = r === null ? null : ((await r.json().catch(() => null)) as { peer?: Peer; error?: string } | null);
          if (r?.ok && out?.peer !== undefined) {
            prefetch_invalidate();
            if (still_here()) {
              peers = [...peers, out.peer];
            }
            return { ok: true };
          }
          return { ok: false, error: server_error(out?.error, "Could not add server.") };
        }
        const body = token === "" ? { name, url } : { name, url, token };
        const r = await fetch("/api/peers/" + encodeURIComponent(existing.id), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
        if (r?.status === 401) {
          signed_out();
          return { ok: false, error: "" };
        }
        const out = r === null ? null : ((await r.json().catch(() => null)) as { peer?: Peer; error?: string } | null);
        if (r?.ok && out?.peer !== undefined) {
          prefetch_invalidate();
          if (still_here()) {
            const saved = out.peer;
            peers = peers.map((x) => (x.id === existing.id ? saved : x));
          }
          return { ok: true };
        }
        return { ok: false, error: server_error(out?.error, "Could not save server.") };
      },
      () => {
        if (!still_here()) {
          return;
        }
        draw();
        const fresh = document.querySelector<HTMLElement>("#account .peers");
        if (existing === null) {
          fresh?.querySelector<HTMLButtonElement>(".peer-add-btn")?.focus();
        } else {
          fresh?.querySelector<HTMLButtonElement>(`[data-edit="${CSS.escape(existing.id)}"]`)?.focus();
        }
      },
      (dialog, form) => {
        const test_btn = form.querySelector<HTMLButtonElement>(".test-peer");
        const submit_btn = form.querySelector<HTMLButtonElement>("button[type=submit]");
        const close_btn = dialog.querySelector<HTMLButtonElement>(".close-dlg");
        const note = form.querySelector<HTMLElement>(".test-note");
        const err = form.querySelector<HTMLElement>(".err");
        const url_input = form.elements.namedItem("url") as HTMLInputElement | null;
        const tok_input = form.elements.namedItem("token") as HTMLInputElement | null;
        let test_seq = 0;
        let test_abort: AbortController | null = null;

        cancel_test = () => {
          test_seq++;
          test_abort?.abort();
          test_abort = null;
        };

        const clear_test = () => {
          cancel_test();
          if (note !== null) {
            note.textContent = "";
            note.classList.remove("fail");
          }
          if (test_btn !== null) {
            test_btn.textContent = "Test connection";
            if (!close_btn?.disabled) {
              test_btn.disabled = false;
            }
          }
          if (submit_btn !== null && !close_btn?.disabled) {
            submit_btn.disabled = false;
          }
        };

        url_input?.addEventListener("input", clear_test);
        tok_input?.addEventListener("input", clear_test);

        if (test_btn !== null) {
          test_btn.onclick = async () => {
            if (test_btn.disabled || submit_btn?.disabled || close_btn?.disabled) {
              return;
            }
            const my_seq = ++test_seq;
            test_abort?.abort();
            const ac = new AbortController();
            test_abort = ac;
            if (err !== null) {
              err.textContent = "";
            }
            if (note !== null) {
              note.textContent = "";
              note.classList.remove("fail");
            }
            test_btn.textContent = "Testing…";
            test_btn.disabled = true;
            if (submit_btn !== null) {
              submit_btn.disabled = true;
            }
            const url = url_input?.value.trim() ?? "";
            const token = tok_input?.value.trim() ?? "";
            const payload: { id?: string; url: string; token?: string } = { url };
            if (existing !== null) {
              payload.id = existing.id;
            }
            if (token !== "") {
              payload.token = token;
            }
            try {
              const r = await fetch("/api/peers/test", {
                method  : "POST",
                headers : { "content-type": "application/json" },
                body    : JSON.stringify(payload),
                signal  : ac.signal,
              }).catch(() => null);
              if (my_seq !== test_seq || !dialog.open) {
                return;
              }
              if (r?.status === 401) {
                signed_out();
                return;
              }
              const out = r === null ? null : ((await r.json().catch(() => null)) as { ok?: boolean; agents?: Array<{ name: string }>; skipped?: number; error?: string } | null);
              if (my_seq !== test_seq || !dialog.open) {
                return;
              }
              if (note === null) {
                return;
              }
              if (r?.ok && out?.ok === true && Array.isArray(out.agents)) {
                note.classList.remove("fail");
                const skipped = typeof out.skipped === "number" && out.skipped > 0 ? out.skipped : 0;
                const skip_note = skipped === 1
                  ? "1 allowed agent was skipped because its name cannot be addressed remotely."
                  : skipped + " allowed agents were skipped because their names cannot be addressed remotely.";
                note.textContent = out.agents.length === 0
                  ? (skipped > 0 ? "Connected — " + skip_note : "Connected — this API key has no allowed agents.")
                  : "Connected — allowed agents: " + out.agents.map((a) => a.name).join(", ") + (skipped > 0 ? " (" + skip_note + ")" : "");
              } else {
                note.classList.add("fail");
                note.textContent = server_error(out?.error, "Could not connect to server.");
              }
            } finally {
              if (test_abort === ac) {
                test_abort = null;
              }
              if (my_seq === test_seq && dialog.open) {
                test_btn.textContent = "Test connection";
                if (!close_btn?.disabled) {
                  test_btn.disabled = false;
                  if (submit_btn !== null) {
                    submit_btn.disabled = false;
                  }
                }
              }
            }
          };
        }

        return () => cancel_test();
      },
    );
  };

  const draw = () => {
    if (!still_here()) {
      return;
    }
    const slot = box;
    slot.innerHTML = Html.peers_html(peers);
    const add_btn = slot.querySelector<HTMLButtonElement>(".peer-add-btn");
    if (add_btn !== null) {
      add_btn.onclick = () => open_peer_modal(null);
    }
    for (const btn of slot.querySelectorAll<HTMLButtonElement>("[data-edit]")) {
      btn.onclick = () => {
        const hit = peers.find((x) => x.id === btn.dataset.edit);
        if (hit !== undefined) {
          open_peer_modal(hit);
        }
      };
    }
    for (const btn of slot.querySelectorAll<HTMLButtonElement>("[data-remove]")) {
      const id = btn.dataset.remove ?? "";
      if (deleting.has(id)) {
        btn.disabled = true;
      }
      btn.onclick = async () => {
        if (btn.disabled || deleting.has(id)) {
          return;
        }
        deleting.add(id);
        btn.disabled = true;
        try {
          const r = await fetch("/api/peers/" + encodeURIComponent(id), { method: "DELETE" }).catch(() => null);
          if (r?.status === 401) {
            signed_out();
            return;
          }
          if (r?.ok) {
            prefetch_invalidate();
            deleting.delete(id);
            if (!still_here()) {
              return;
            }
            peers = peers.filter((x) => x.id !== id);
            draw();
            document.querySelector<HTMLButtonElement>("#account .peers .peer-add-btn")?.focus();
          } else {
            const out = r === null ? null : ((await r.json().catch(() => null)) as { error?: string } | null);
            deleting.delete(id);
            if (still_here()) {
              draw();
            }
            toast(server_error(out?.error, "Could not remove server."));
          }
        } finally {
          deleting.delete(id);
        }
      };
    }
  };
  draw();
}

function mcp_draw(root: ParentNode = $("#account")): void {
  const box = root.querySelector(".mcp");
  if (box === null || v.pick === null) {
    return;
  }
  const active = document.activeElement;
  const on = active !== null && box.contains(active) ? active.getAttribute("aria-label") : null;
  markup(box, Html.mcp_html(v.mcp));
  [...box.querySelectorAll<HTMLElement>("[role=switch]")].find((b) => b.getAttribute("aria-label") === on)?.focus();
}

async function signout(): Promise<void> {
  await with_timeout(notify_sub().then((sub) => sub?.unsubscribe()), NOTIFY_WAIT, undefined);
  await View.post("/api/logout", {});
  await with_timeout(copies_drop(), NOTIFY_WAIT, undefined);
  location.href = "/";
}

async function notify_state(): Promise<Bell | 401 | null> {
  if (navigator.serviceWorker === undefined || !("PushManager" in window) || !("Notification" in window)) {
    return /iPhone|iPad/.test(navigator.userAgent) ? { state: "home", push: null } : null;
  }
  if (Notification.permission === "denied") {
    return { state: "blocked", push: null };
  }
  return with_timeout((async (): Promise<Bell | 401 | null> => {
    const reg = (await navigator.serviceWorker.getRegistration()) ?? (await navigator.serviceWorker.ready);
    const sub = (await reg.pushManager.getSubscription()) ?? null;
    const query = sub === null ? "" : "?endpoint=" + encodeURIComponent(sub.endpoint);
    const res = await fetch("/api/webpush" + query, { signal: AbortSignal.timeout(NOTIFY_WAIT) }).catch(() => null);
    if (res?.status === 401) {
      return 401;
    }
    const out = res?.ok ? ((await res.json().catch(() => null)) as { key: string | null; on: boolean } | null) : null;
    if (out === null || out.key === null) {
      return null;
    }
    return { state: out.on && notify_keyed(sub, out.key) ? "on" : "off", push: { reg, key: out.key } };
  })(), NOTIFY_WAIT, null);
}

// whether a subscription was made for the server's key (one made for a
// key it had before gets no push)
function notify_keyed(sub: PushSubscription | null, key: string): boolean {
  const had = sub?.options.applicationServerKey;
  return had != null && notify_bytes(key).join() === new Uint8Array(had).join();
}

function notify_bytes(key: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

async function notify_sub(): Promise<PushSubscription | null> {
  const reg = await navigator.serviceWorker?.getRegistration();
  return (await reg?.pushManager.getSubscription()) ?? null;
}

// notifications this device had on stay on (#152): when the app opens, and
// when it comes back in view an hour or more after (a browser renews a
// subscription without a word, and an installed app may stay open for days),
// with the permission granted, a subscription the server or the browser lost
// is made again, without a word; if that or the look at it failed (the
// server or the push service out of reach), again when it next comes back
// in view. Off is only what the user turned off here
async function notify_keep(): Promise<void> {
  P.kept = Date.now();
  const bell = await notify_state().catch(() => null);
  if (bell === 401) {
    return;
  }
  const push = bell?.push ?? null;
  if (localStorage.getItem(NOTIFY) === "off" || (bell !== null && (push === null || Notification.permission !== "granted"))) {
    return;
  }
  const out = push === null ? null : bell?.state === "off" ? await notify_on(push.reg, push.key).catch(() => null) : {};
  if (out === null || out.error !== undefined) {
    P.kept = 0;
    return;
  }
  localStorage.setItem(NOTIFY, "on");
}

async function notify(on: boolean, push: Push, seq: number, refocus = false): Promise<void> {
  const what = on ? "on" : "off";
  const failed = (why: string) => "Could not turn notifications " + what + ": " + why;
  try {
    const out = on ? await notify_on(push.reg, push.key) : await notify_off(push.reg);
    if (out.error === undefined) {
      prefetch_invalidate();
      localStorage.setItem(NOTIFY, what);
    }
    toast(out.error === undefined ? "Notifications are " + what + "." : failed(text_of(out.error)));
  } catch (err) {
    toast(failed(err_why(err)));
  }
  void notify_draw(seq, refocus);
}

// the browser asks first, while the tap that turned them on still counts
async function notify_on(reg: ServiceWorkerRegistration, key: string): Promise<Record<string, unknown>> {
  const asked = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
  if (asked !== "granted") {
    return { error: asked === "denied" ? BLOCKED : "they weren't allowed when the browser asked." };
  }
  const bytes = notify_bytes(key);
  const ask = () => reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes });
  const sub = await ask().catch(async (err: unknown) => {
    const old = await reg.pushManager.getSubscription();
    if (old === null || get(err, "name") !== "InvalidStateError") {
      throw err;
    }
    await old.unsubscribe();
    return ask();
  });
  return View.post("/api/webpush", sub.toJSON());
}

async function notify_off(reg: ServiceWorkerRegistration): Promise<Record<string, unknown>> {
  const sub = await reg.pushManager.getSubscription();
  if (sub !== null) {
    const headers = { "content-type": "application/json" };
    await fetch("/api/webpush", { method: "DELETE", headers, body: JSON.stringify({ endpoint: sub.endpoint }) });
    await sub.unsubscribe();
  }
  return {};
}

function settings_draw(page: Page, seq: number, root: ParentNode = $("#account")): void {
  find(root, ".owned", HTMLElement).innerHTML = Html.settings_html(page);
  find(root, ".foot .ver", HTMLElement).textContent = "Ki " + page.ki;
  const form = find(root, "form.settings", HTMLFormElement);
  const active_page = () => form.isConnected && seq === PAGE_SEQ && PAGES.includes(location.pathname);
  for (const input of form.querySelectorAll("input")) input.enterKeyHint = "done";
  const row = (key: string) => page.settings.find((r) => r.key === key);
  const api_of = (id: string) => page.api_providers.find((p) => p.id === id);
  type Prof = { id: string; name: string; list: string[] };
  type ProfSave = { ref: Prof; id: string; name: string; list: string[] };
  const profs_of = (list: Page["profiles"]): Prof[] => list.map((p) => ({ id: p.id, name: p.name, list: [...p.models] }));
  const profs: Prof[] = profs_of(page.profiles);
  const prof_names = new Map<string, string>();
  const remember_profiles = () => {
    for (const p of page.profiles) {
      if (p.id !== "" && p.name.trim() !== "") prof_names.set(p.id, p.name.trim());
    }
    for (const p of profs) {
      if (p.id !== "" && p.name.trim() !== "") prof_names.set(p.id, p.name.trim());
    }
  };
  remember_profiles();
  const sub_blocks_of = () => new Map<SubProvider, string[]>(
    Html.SUBS.map((s) => [s.provider, Html.list(row("models")?.value ?? "").filter((m) => Pick.sub_of(m, page.lists) === s.provider)]),
  );
  const sub_blocks = sub_blocks_of();
  const box = form.querySelector<HTMLElement>(".profiles .field");
  const provider_errs = new Map<string, string>();
  const deleting_providers = new Set<string>();

  const voice_zdr = () => form.querySelector<HTMLInputElement>(`input[name="voice_zdr"]`)?.checked ?? row("voice_zdr")?.value !== "off";
  const tts_zdr = () => form.querySelector<HTMLInputElement>(`input[name="tts_zdr"]`)?.checked ?? row("tts_zdr")?.value === "on";
  const default_api_provider = (): ApiProviderView | null =>
    page.api_providers.find((p) => p.id === "openrouter-api") ?? page.api_providers.find((p) => p.openrouter) ?? page.api_providers[0] ?? null;
  const selected_voice_provider = (): ApiProviderView | null => {
    const sel = field("voice_provider")?.value ?? row("voice_provider")?.value ?? "";
    return sel !== "" ? (api_of(sel) ?? null) : default_api_provider();
  };
  const selected_tts_provider = (): ApiProviderView | null => {
    const sel = field("tts_provider")?.value ?? row("tts_provider")?.value ?? "";
    return sel !== "" ? (api_of(sel) ?? null) : default_api_provider();
  };
  const sub_off = (provider: SubProvider, m: string): string | undefined =>
    (page.lists.own[provider] ?? []).some((x) => x.label === m) ? undefined : "Not offered by " + provider;
  const api_model_why = (p: ApiProviderView, m: string): string | undefined => {
    if (!p.openrouter) {
      return undefined;
    }
    const list = page.lists.api[p.id] ?? null;
    if (list === null) {
      return undefined;
    }
    const hit = list.find((r) => r.label === m || r.id === m);
    if (hit === undefined) {
      return "Not offered: no valid provider on " + p.name;
    }
    return p.zdr !== false && hit.zdr !== true ? "Not offered: it has no Zero Data Retention endpoint" : undefined;
  };
  const voice_why = (vp: ApiProviderView | null, id: string): string | undefined => {
    if (vp === null) return "No STT provider configured";
    if (!vp.openrouter) return undefined;
    const stt = page.lists.stt[vp.id] ?? null;
    if (stt === null) return undefined;
    const hit = stt.find((m) => m.id === id);
    if (hit === undefined) return "Not offered: no valid provider on " + vp.name;
    return voice_zdr() && hit.zdr !== true ? "Not offered: it has no Zero Data Retention endpoint" : undefined;
  };
  const tts_why = (tp: ApiProviderView | null, id: string): string | undefined => {
    if (tp === null) return "No TTS provider configured";
    if (!tp.openrouter) return undefined;
    const list = page.lists.tts[tp.id] ?? null;
    if (list === null) return undefined;
    const hit = list.find((m) => m.id === id);
    if (hit === undefined) return "Not offered: no valid provider on " + tp.name;
    return tts_zdr() && hit.zdr !== true ? "Not offered: it has no Zero Data Retention endpoint" : undefined;
  };
  const sub_on = (): SubProvider[] => {
    const boxes = [...form.querySelectorAll<HTMLInputElement>(`input[name="providers"]`)];
    const raw = boxes.length === 0 ? Html.list(row("providers")?.value ?? "") : boxes.filter((b) => b.checked).map((b) => b.value);
    return raw.filter(is_sub);
  };
  const sub_models = (): string[] => Html.SUBS.flatMap((s) => sub_blocks.get(s.provider) ?? []);
  const enabled_providers = (): Provider[] => [...sub_on(), ...page.api_providers.filter((p) => p.enabled).map((p) => p.id)];
  const configured_map = (): Map<Provider, string[]> => {
    const m = new Map<Provider, string[]>();
    const sm = sub_models();
    for (const v of SUB_PROVIDERS) m.set(v, sm);
    for (const p of page.api_providers) m.set(p.id, p.models);
    return m;
  };
  const catalog = () => Pick.build(page.lists, sub_models(), sub_on(), page.api_providers);
  const provider_title = (v: string) => Html.SUBS.find((s) => s.provider === v)?.title ?? api_of(v)?.name ?? v;
  const entry_why = (m: string, cat = catalog(), on = enabled_providers(), conf = configured_map()): string | undefined => {
    const i = m.indexOf(":");
    const head = i < 0 ? "" : m.slice(0, i).trim();
    const parsed = Pick.parse(m, conf.get(head));
    if (parsed === null) {
      return "Not available.";
    }
    const { provider, model: label } = parsed;
    if (Pick.model(cat, provider, label) !== undefined) {
      return undefined;
    }
    if (!on.includes(provider)) {
      return provider_title(provider) + " is disabled.";
    }
    if (is_sub(provider)) {
      const why = sub_off(provider, label);
      return why === undefined ? "Not available." : why + ".";
    }
    const ap = api_of(provider);
    if (ap === undefined) {
      return "Provider removed.";
    }
    const why = api_model_why(ap, label);
    return why === undefined ? "Not available." : why + ".";
  };
  const avail_profiles = () => {
    const cat = catalog();
    const on = enabled_providers();
    const conf = configured_map();
    return profs.filter((p) => p.id !== "" && p.name.trim() !== "" && p.list.some((m) => entry_why(m, cat, on, conf) === undefined)).map((p) => ({ id: p.id, name: p.name.trim(), list: p.list }));
  };

  const one_of = (key: string, value: string): [Html.One | null, string] => {
    const none = { small: "", off: false, efforts: [], effort: "" };
    if (key === "voice_provider" || key === "tts_provider") {
      if (page.api_providers.length === 0) {
        return [null, ""];
      }
      const ap = value !== "" ? (api_of(value) ?? null) : default_api_provider();
      if (ap === null) {
        return [{ ...none, text: value, off: true }, "Provider not found."];
      }
      return [{ ...none, text: ap.name, small: ap.enabled ? "" : "Disabled", off: !ap.enabled }, ""];
    }
    if (key === "voice") {
      const vp = selected_voice_provider();
      if (vp === null) {
        return [null, "Add an API provider to use speech to text."];
      }
      if (value === "") {
        return [null, "No STT model set."];
      }
      if (!vp.enabled) {
        return [{ ...none, text: value, off: true }, vp.name + " is disabled."];
      }
      if (vp.openrouter) {
        const why = voice_why(vp, value);
        return [{ ...none, text: value, off: why !== undefined }, !vp.has_key ? "No API key set for " + vp.name + "." : why === undefined ? "" : why + "."];
      }
      return [{ ...none, text: value, off: false }, ""];
    }
    if (key === "tts") {
      const tp = selected_tts_provider();
      if (tp === null) return [null, "Add an API provider to use text to speech."];
      if (value === "") return [null, ""];
      if (!tp.enabled) {
        return [{ ...none, text: value, off: true }, tp.name + " is disabled."];
      }
      if (tp.openrouter) {
        const why = tts_why(tp, value);
        return [{ ...none, text: value, off: why !== undefined }, !tp.has_key ? "No API key set for " + tp.name + "." : why === undefined ? "" : why + "."];
      }
      return [{ ...none, text: value, off: false }, ""];
    }
    if (key === "tts_voice") {
      return value === "" ? [null, ""] : [{ ...none, text: value, off: false }, ""];
    }
    if (value === "") {
      return [null, ""];
    }
    const cat = catalog();
    const on = enabled_providers();
    const conf = configured_map();
    const first_colon = value.indexOf(":");
    const head = first_colon < 0 ? value : value.slice(0, first_colon);
    const is_prov = conf.has(head);
    remember_profiles();
    const match_profile = () => profs.find((p) => p.id === head && p.list.length > 0)
      ?? (row(key)?.from === "env" ? profs.find((p) => p.name.trim() === head.trim() && p.list.length > 0) : undefined);
    const prof = !is_prov ? match_profile() : undefined;
    if (!is_prov || prof !== undefined) {
      if (prof === undefined) {
        const label = prof_names.get(head) ?? "Unavailable profile";
        return [{ ...none, text: label, small: "Profile", off: true }, "No such profile."];
      }
      const pp = Pick.parse_profile(value);
      const hit = Html.profile_first(prof.list, cat, conf);
      const label = prof.name.trim() || prof_names.get(prof.id) || "Unavailable profile";
      if (hit === undefined) {
        return [{ ...none, text: label, small: "Profile", off: true }, "No available models in profile."];
      }
      const m = hit.model;
      const effort = hit.effort ?? (m.efforts.length === 0 ? "" : Pick.closest(m, pp?.effort !== undefined ? pp.effort : "medium"));
      const ap = api_of(hit.provider);
      const why = ap !== undefined && ap.openrouter && !ap.has_key ? "No API key set for " + ap.name + "." : "";
      return [{ text: label, small: "Profile", off: false, efforts: m.efforts, effort, effort_locked: hit.effort !== undefined }, why];
    }
    const parsed = Pick.parse(value, conf.get(head));
    if (parsed === null) {
      return [{ ...none, text: value, off: true }, "Not available."];
    }
    const { provider, model: label, effort = "" } = parsed;
    const m = Pick.model(cat, provider, label);
    const ap = api_of(provider);
    const why = m === undefined
      ? (entry_why(value, cat, on, conf) ?? "Not available.")
      : ap !== undefined && ap.openrouter && !ap.has_key ? "No API key set for " + ap.name + "." : "";
    return [{ text: label, small: provider_title(provider), off: m === undefined, efforts: m?.efforts ?? [], effort }, why];
  };

  const drawn = new Map<string, string>();
  const ones_draw = () => {
    const at = document.activeElement;
    const was = at instanceof HTMLInputElement && at.type === "radio"
      ? `input[name="${CSS.escape(at.name)}"]:checked`
      : at instanceof HTMLElement && at.classList.contains("one-pick")
        ? `.one-pick[data-one="${CSS.escape(at.dataset.one ?? "")}"]`
        : null;
    const vp = selected_voice_provider();
    const tp = selected_tts_provider();
    const zdr_set = form.querySelector<HTMLElement>(`.stt .set[data-key="voice_zdr"]`);
    if (zdr_set !== null) zdr_set.hidden = vp === null || !vp.openrouter;
    const tts_zdr_set = form.querySelector<HTMLElement>(`.tts .set[data-key="tts_zdr"]`);
    if (tts_zdr_set !== null) tts_zdr_set.hidden = tp === null || !tp.openrouter;
    const plain_one = (el: HTMLElement, key: string, val: string, cls: string, label: string, ph: string, warn_empty: string) => {
      const locked = row(key)?.from === "env";
      const marker = "plain:" + cls + ":" + (locked ? "1" : "0");
      const wrap = find(el, ".onewrap", HTMLElement);
      if (drawn.get(key) !== marker) {
        drawn.set(key, marker);
        wrap.innerHTML = `<div class="field"><input type="text" class="${cls}" aria-label="${label}" placeholder="${ph}" value="${Html.esc(val)}" spellcheck="false" autocapitalize="off"${locked ? " disabled" : ""}></div>`;
      } else {
        const inp = wrap.querySelector<HTMLInputElement>("input." + cls);
        if (inp !== null && document.activeElement !== inp && inp.value !== val) inp.value = val;
      }
      find(el, ":scope > .warn", HTMLElement).textContent = val === "" ? warn_empty : "";
    };
    for (const el of form.querySelectorAll<HTMLElement>(".set.one")) {
      const key = el.dataset.key ?? "";
      const val = field(key)?.value ?? "";
      if (key === "voice" && vp !== null && !vp.openrouter) {
        plain_one(el, key, val, "voice-text", "STT model", "whisper-1", "No STT model set.");
        continue;
      }
      if (key === "tts" && tp !== null && !tp.openrouter) {
        plain_one(el, key, val, "tts-text", "TTS model", "tts-1", "");
        continue;
      }
      if (key === "tts_voice" && tp !== null && !tp.openrouter) {
        plain_one(el, key, val, "tts-voice-text", "TTS voice", "Optional (e.g. alloy)", "");
        continue;
      }
      const [one, why] = one_of(key, val);
      const is_prov_key = key === "voice_provider" || key === "tts_provider";
      const empty_label = is_prov_key && page.api_providers.length === 0 ? "No API providers configured" : "Not set";
      const locked_one = row(key)?.from === "env"
        || (is_prov_key && page.api_providers.length === 0)
        || (key === "voice" && vp === null)
        || ((key === "tts" || key === "tts_voice") && tp === null);
      const html = Html.one_field_html(key, one, locked_one, empty_label);
      if (drawn.get(key) !== html) {
        drawn.set(key, html);
        find(el, ".onewrap", HTMLElement).innerHTML = html;
      }
      find(el, ":scope > .warn", HTMLElement).textContent = why;
    }
    if (was !== null && !at?.isConnected) form.querySelector<HTMLElement>(was)?.focus();
  };

  const warning = () => {
    for (const p of page.api_providers) {
      const warn = form.querySelector(`.api-block[data-provider="${CSS.escape(p.id)}"] > .warn`);
      if (warn === null) continue;
      if (!p.enabled) {
        warn.textContent = "";
        continue;
      }
      const err = provider_errs.get(p.id);
      if (p.openrouter && !p.has_key) {
        warn.textContent = "No API key set.";
      } else if (err !== undefined) {
        warn.textContent = err;
      } else if (p.openrouter && p.models.length > 0 && page.lists.api[p.id] !== null && page.lists.api[p.id] !== undefined && p.models.every((m) => api_model_why(p, m) !== undefined)) {
        const list = page.lists.api[p.id] ?? [];
        warn.textContent = p.models.every((m) => list.some((r) => r.label === m || r.id === m))
          ? "No valid model with Zero Data Retention."
          : "No valid model available on " + p.name + ".";
      } else {
        warn.textContent = "";
      }
    }
    ones_draw();
  };

  const blocks_drawn = new Map<string, string>();
  const blocks_draw = (focus?: string, only?: string) => {
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const draw_one = (id: string, html: string) => {
      if (only !== undefined && id !== only) return;
      const wrap = form.querySelector<HTMLElement>(`.mwrap[data-l="m:${CSS.escape(id)}"]`);
      if (wrap === null) return;
      if (blocks_drawn.get(id) === html) return;
      let restore: string | null = null;
      if (focus === undefined && active !== null && wrap.contains(active)) {
        const l = active.dataset.l;
        const j = active.dataset.j;
        if (active.classList.contains("madd") && l) restore = `.madd[data-l="${CSS.escape(l)}"]`;
        else if (active.classList.contains("out") && l && j !== undefined) restore = `.out[data-l="${CSS.escape(l)}"][data-j="${CSS.escape(j)}"]`;
        else if (active.classList.contains("grip") && l && j !== undefined) restore = `.grip[data-l="${CSS.escape(l)}"][data-j="${CSS.escape(j)}"]`;
      }
      blocks_drawn.set(id, html);
      wrap.innerHTML = html;
      if (restore !== null && active !== null && !active.isConnected) {
        (wrap.querySelector<HTMLElement>(restore) ?? wrap.querySelector<HTMLElement>(".madd"))?.focus();
      }
    };
    const sub_locked = row("models")?.from === "env";
    for (const s of Html.SUBS) {
      const items = (sub_blocks.get(s.provider) ?? []).map((m) => ({ value: m, text: m, off: sub_off(s.provider, m) }));
      draw_one(s.provider, Html.mlist_html("m:" + s.provider, items, sub_locked));
    }
    for (const p of page.api_providers) {
      const items = p.models.map((m) => ({ value: m, text: m, off: api_model_why(p, m) }));
      draw_one(p.id, Html.mlist_html("m:" + p.id, items, false));
    }
    (focus === undefined ? null : form.querySelector<HTMLElement>(focus))?.focus();
  };

  const rebuild_api_cards = () => {
    const cards = form.querySelector<HTMLElement>(".providers-cards");
    if (cards === null) return;
    cards.querySelectorAll(".api-block").forEach((el) => el.remove());
    const tmp = document.createElement("div");
    tmp.innerHTML = page.api_providers.map((p) => Html.api_provider_html(p)).join("");
    while (tmp.firstChild !== null) {
      cards.append(tmp.firstChild);
    }
    for (const p of page.api_providers) {
      blocks_drawn.delete(p.id);
    }
    blocks_draw();
    profs_draw();
    warning();
  };

  let chain = Promise.resolve();
  let conflict = 0;
  const dirty = new Set<string>();
  const dirty_at = new Map<string, number>();
  const revisions = new Map<string, number>();
  const bump = (key: string): number => {
    const rev = (revisions.get(key) ?? 0) + 1;
    revisions.set(key, rev);
    return rev;
  };
  const field = (key: string) => form.querySelector<HTMLInputElement>(`input[name="${CSS.escape(key)}"]`);
  const section_of = (key: string) => form.querySelector<HTMLElement>(`.set[data-key~="${CSS.escape(key)}"]`);
  const error = (key: string, why: string, area?: HTMLElement) => {
    const where = area ?? section_of(key);
    const el = where?.querySelector(":scope > .err");
    if (el) el.textContent = why;
  };
  const prov_gen = (p: ApiProviderView): string => [p.url, p.has_key ? "1" : "0", p.key_tail, p.key_from].join("\0");
  const same_provider = (previous: Page, next: Page, id: string): boolean => {
    const a = previous.api_providers.find((p) => p.id === id);
    const b = next.api_providers.find((p) => p.id === id);
    return a !== undefined && b !== undefined && prov_gen(a) === prov_gen(b);
  };
  const preserve_lists = (previous: Page, next: Page) => {
    for (const [id, list] of Object.entries(previous.lists.api)) {
      if ((next.lists.api[id] === undefined || next.lists.api[id] === null) && list !== null && same_provider(previous, next, id)) {
        next.lists.api[id] = list;
      }
    }
    for (const [id, list] of Object.entries(previous.lists.stt)) {
      if ((next.lists.stt[id] === undefined || next.lists.stt[id] === null) && list !== null && same_provider(previous, next, id)) {
        next.lists.stt[id] = list;
      }
    }
    for (const [id, list] of Object.entries(previous.lists.tts)) {
      if ((next.lists.tts[id] === undefined || next.lists.tts[id] === null) && list !== null && same_provider(previous, next, id)) {
        next.lists.tts[id] = list;
      }
    }
  };
  const sync = (previous: Page, skip_key = "") => {
    if (!dirty.has("openai_fast")) {
      const box_el = form.querySelector<HTMLInputElement>(`input[name="openai_fast"]`);
      if (box_el !== null) box_el.checked = row("openai_fast")?.value === "on";
    }
    if (!dirty.has("voice_zdr")) {
      const box_el = form.querySelector<HTMLInputElement>(`input[name="voice_zdr"]`);
      if (box_el !== null) box_el.checked = row("voice_zdr")?.value !== "off";
    }
    if (!dirty.has("tts_zdr")) {
      const box_el = form.querySelector<HTMLInputElement>(`input[name="tts_zdr"]`);
      if (box_el !== null) box_el.checked = row("tts_zdr")?.value === "on";
    }
    if (!dirty.has("tts_speed")) {
      const spd_el = form.querySelector<HTMLInputElement>(`input[name="tts_speed"]`);
      const r = row("tts_speed");
      if (spd_el !== null && r !== undefined) {
        const val = snap_speed(r.value);
        const label = Html.format_speed(val);
        spd_el.value = String(val);
        spd_el.disabled = r.from === "env";
        spd_el.style.setProperty("--at", speed_pct(val));
        spd_el.setAttribute("aria-valuetext", label);
        const out = form.querySelector<HTMLElement>(`.set[data-key="tts_speed"] .speed-val`);
        if (out !== null) out.textContent = label;
      }
    }
    if (!dirty.has("providers")) {
      const on = Html.list(row("providers")?.value ?? "");
      for (const b of form.querySelectorAll<HTMLInputElement>(`input[name="providers"]`)) b.checked = on.includes(b.value);
    }
    for (const k of ["compactor", "voice_provider", "voice", "tts_provider", "tts", "tts_voice"] as const) {
      const input = field(k);
      const r = row(k);
      if (input !== null && r !== undefined && !dirty.has(k)) {
        input.value = r.value;
        const from = form.querySelector(`.set.one[data-key="${k}"] > .one-head > .from`);
        if (from !== null) from.outerHTML = Html.from_html(r);
      }
    }
    if (previous.usable.join() !== page.usable.join()) {
      for (const s of Html.SUBS) {
        const el = form.querySelector<HTMLElement>(`[data-sign-in="${s.provider}"]`);
        if (el !== null) el.innerHTML = Html.sign_in_html(s.provider, page.usable.includes(s.provider));
      }
    }
    const apis_changed = JSON.stringify(previous.api_providers) !== JSON.stringify(page.api_providers);
    if (apis_changed) {
      rebuild_api_cards();
    }
    const now = sub_blocks_of();
    const models_changed = [...now].some(([c, models]) => models.join() !== (sub_blocks.get(c) ?? []).join());
    if (!dirty.has("models") && models_changed) {
      for (const [c, models] of now) sub_blocks.set(c, models);
      blocks_draw();
    }
    if (skip_key !== "profiles" && !dirty.has("profiles")) {
      const profs_changed = JSON.stringify(previous.profiles) !== JSON.stringify(page.profiles);
      if (profs_changed) {
        profs.splice(0, profs.length, ...profs_of(page.profiles));
      }
      const provs_changed = previous.settings.find((r) => r.key === "providers")?.value !== row("providers")?.value;
      if (profs_changed || models_changed || provs_changed || apis_changed) {
        profs_draw();
      }
    }
    warning();
  };
  const revert = (key: string) => {
    if (key === "providers") {
      const on = Html.list(row("providers")?.value ?? "");
      for (const b of form.querySelectorAll<HTMLInputElement>(`input[name="providers"]`)) b.checked = on.includes(b.value);
      if (!dirty.has("profiles")) profs_draw();
    } else if (key === "voice_zdr") {
      const box_el = form.querySelector<HTMLInputElement>(`input[name="voice_zdr"]`);
      if (box_el !== null) box_el.checked = row("voice_zdr")?.value !== "off";
    } else if (key === "tts_zdr") {
      const box_el = form.querySelector<HTMLInputElement>(`input[name="tts_zdr"]`);
      if (box_el !== null) box_el.checked = row("tts_zdr")?.value === "on";
    } else if (key === "openai_fast") {
      const box_el = form.querySelector<HTMLInputElement>(`input[name="openai_fast"]`);
      if (box_el !== null) box_el.checked = row("openai_fast")?.value === "on";
    } else if (key === "models") {
      for (const [c, models] of sub_blocks_of()) sub_blocks.set(c, models);
      blocks_draw();
      if (!dirty.has("profiles")) profs_draw();
    } else if (key === "profiles") {
      profs.splice(0, profs.length, ...profs_of(page.profiles));
      profs_draw();
    } else if (key === "tts_speed") {
      const spd_el = form.querySelector<HTMLInputElement>(`input[name="tts_speed"]`);
      const val = snap_speed(row("tts_speed")?.value);
      if (spd_el !== null) {
        const label = Html.format_speed(val);
        spd_el.value = String(val);
        spd_el.style.setProperty("--at", speed_pct(val));
        spd_el.setAttribute("aria-valuetext", label);
        const out = form.querySelector<HTMLElement>(`.set[data-key="tts_speed"] .speed-val`);
        if (out !== null) out.textContent = label;
      }
      if (v.tts_speed_own !== true) {
        Tts.tts_set_rate(v.tts_speed ?? val);
      }
    } else if (key === "compactor" || key === "voice_provider" || key === "voice" || key === "tts_provider" || key === "tts" || key === "tts_voice") {
      const input = field(key);
      if (input !== null) input.value = row(key)?.value ?? "";
    }
    warning();
  };
  const apply_page = (next: Page, skip_key = "") => {
    const previous = page;
    preserve_lists(previous, next);
    page = next;
    remember_profiles();
    sync(previous, skip_key);
  };
  const save = (key: string, value: string | null | ProfSave[], area?: HTMLElement) => {
    const at = conflict;
    dirty.add(key);
    dirty_at.set(key, at);
    RENEW.dirty.add(form);
    const rev = bump(key);
    for (const el of form.querySelectorAll(".err")) el.textContent = "";
    chain = chain.then(async () => {
      if (at !== conflict || revisions.get(key) !== rev) return;
      let body: object;
      if (Array.isArray(value)) {
        body = {
          profiles: value.map((p) => {
            const id = p.id || p.ref.id;
            return { ...(id === "" ? {} : { id }), name: p.name, models: p.list };
          }),
        };
      } else {
        body = { set: { [key]: value } };
      }
      RENEW.saving++;
      const out = await View.post("/api/settings", { version: page.version, ...body }).finally(() => {
        RENEW.saving--;
        prefetch_invalidate();
      });
      if (!out.ok) {
        if (out.status === 409) {
          conflict++;
          const stale: string[] = [];
          for (const [k, gen] of dirty_at) {
            if (gen < conflict) {
              stale.push(k);
              dirty.delete(k);
              dirty_at.delete(k);
            }
          }
          if (!dirty.size) RENEW.dirty.delete(form);
          const fresh = await fetch("/api/settings").then((r) => (r.ok ? r.json() as Promise<Page> : null)).catch(() => null);
          if (!active_page()) return;
          if (fresh !== null) {
            apply_page(fresh);
          }
          for (const k of stale) {
            if (!dirty.has(k)) revert(k);
          }
          const target = typeof out.key === "string" && out.key !== "" ? out.key : key;
          const where = target === key ? area ?? section_of(key) : section_of(target) ?? area ?? section_of(key);
          error(target, text_of(out.error, "Could not save."), where ?? undefined);
          return;
        }
        if (revisions.get(key) === rev) {
          dirty.delete(key);
          dirty_at.delete(key);
          if (!dirty.size) RENEW.dirty.delete(form);
        }
        if (!active_page()) return;
        if (revisions.get(key) === rev) {
          revert(key);
          const target = typeof out.key === "string" && out.key !== "" ? out.key : key;
          const where = target === key ? area ?? section_of(key) : section_of(target) ?? area ?? section_of(key);
          error(target, text_of(out.error, "Could not save."), where ?? undefined);
        }
        return;
      }
      const next = out as Page;
      const previous = page;
      preserve_lists(previous, next);
      page = next;
      remember_profiles();
      if (Array.isArray(value)) {
        for (const p of value) {
          if (p.ref.id === "") {
            const saved_p = page.profiles.find((s) => s.name === p.name);
            if (saved_p !== undefined) p.ref.id = saved_p.id;
          }
        }
      }
      if (revisions.get(key) === rev) {
        dirty.delete(key);
        dirty_at.delete(key);
      }
      if (!dirty.size) RENEW.dirty.delete(form);
      if (!active_page()) return;
      if (revisions.get(key) === rev) {
        const section = area ?? section_of(key);
        const from = section?.querySelector(".from");
        const r = row(key);
        if (from && r && section?.dataset.key === key) {
          from.outerHTML = Html.from_html(r);
        }
      }
      sync(previous, key);
    }).catch((e: unknown) => {
      if (revisions.get(key) === rev) {
        dirty.delete(key);
        dirty_at.delete(key);
        if (!dirty.size) RENEW.dirty.delete(form);
      }
      if (!active_page()) return;
      if (revisions.get(key) === rev) {
        revert(key);
        error(key, err_why(e), area);
      }
    });
  };
  const update_api_provider = (id: string, patch: Record<string, unknown>, focus?: string) => {
    const card = form.querySelector<HTMLElement>(`.api-block[data-provider="${CSS.escape(id)}"]`);
    const err_el = card?.querySelector(":scope > .err");
    if (err_el) err_el.textContent = "";
    chain = chain.then(async () => {
      RENEW.saving++;
      const r = await fetch("/api/providers/" + encodeURIComponent(id), {
        method  : "PUT",
        headers : { "content-type": "application/json" },
        body    : JSON.stringify(patch),
      }).finally(() => {
        RENEW.saving--;
        prefetch_invalidate();
      });
      if (r.status === 401) {
        signed_out();
        return;
      }
      const out = (await r.json().catch(() => ({}))) as { error?: string; page?: Page };
      if (!active_page()) return;
      if (!r.ok) {
        if (err_el) err_el.textContent = out.error ?? "Could not save provider.";
        rebuild_api_cards();
        return;
      }
      if (out.page !== undefined) {
        apply_page(out.page);
      }
      if (focus !== undefined) {
        form.querySelector<HTMLElement>(focus)?.focus();
      }
    }).catch((e: unknown) => {
      if (!active_page()) return;
      if (err_el) err_el.textContent = err_why(e);
      rebuild_api_cards();
    });
  };

  const open_provider_modal = (editing: ApiProviderView | null) => {
    let test_seq = 0;
    let test_ac: AbortController | null = null;
    const cancel_test = () => {
      test_seq++;
      test_ac?.abort();
      test_ac = null;
    };
    let saved_res: { provider?: ApiProviderView; page?: Page } | null = null;
    open_form_dialog(Html.provider_dialog_html(editing), async (f) => {
      cancel_test();
      const name = find(f, "#prov-name", HTMLInputElement).value.trim();
      const url = find(f, "#prov-url", HTMLInputElement).value.trim();
      const key_in = f.querySelector<HTMLInputElement>("#prov-key");
      const key = key_in?.value.trim() ?? "";
      const clear_key = f.querySelector<HTMLInputElement>("#prov-clear-key")?.checked === true;
      const body: Record<string, unknown> = { name, url };
      if (clear_key) {
        body.clear_key = true;
      } else if (key !== "") {
        body.key = key;
      }
      const path = editing === null ? "/api/providers" : "/api/providers/" + encodeURIComponent(editing.id);
      const r = await fetch(path, {
        method  : editing === null ? "POST" : "PUT",
        headers : { "content-type": "application/json" },
        body    : JSON.stringify(body),
      }).catch(() => null);
      if (r === null) {
        return { ok: false, error: "Could not reach Ki server." };
      }
      if (r.status === 401) {
        return { ok: false, error: "", signed_out: true };
      }
      const out = (await r.json().catch(() => ({}))) as { error?: string; provider?: ApiProviderView; page?: Page };
      if (!r.ok) {
        return { ok: false, error: out.error ?? "Could not save provider." };
      }
      prefetch_invalidate();
      saved_res = out;
      return { ok: true };
    }, () => {
      if (active_page() && saved_res?.page !== undefined) {
        if (saved_res.provider !== undefined) {
          provider_errs.delete(saved_res.provider.id);
        }
        apply_page(saved_res.page);
        if (saved_res.provider !== undefined) {
          void fetch_provider_models(saved_res.provider.id);
        }
      }
    }, (dlg, f) => {
      const test_btn = find(f, ".test-prov", HTMLButtonElement);
      const note = find(f, ".test-note", HTMLElement);
      const url_in = find(f, "#prov-url", HTMLInputElement);
      const key_in = f.querySelector<HTMLInputElement>("#prov-key");
      const clear_in = f.querySelector<HTMLInputElement>("#prov-clear-key");
      const clear_note = () => {
        cancel_test();
        note.textContent = "";
        note.classList.remove("fail");
        test_btn.disabled = false;
      };
      url_in.addEventListener("input", clear_note);
      key_in?.addEventListener("input", () => {
        if (clear_in !== null && key_in.value.trim() !== "") clear_in.checked = false;
        clear_note();
      });
      clear_in?.addEventListener("change", () => {
        if (clear_in.checked && key_in !== null) key_in.value = "";
        clear_note();
      });
      test_btn.onclick = async () => {
        const url = url_in.value.trim();
        const key = clear_in?.checked ? "" : (key_in?.value.trim() ?? "");
        if (url === "") {
          note.textContent = "Enter a base URL first.";
          note.classList.add("fail");
          return;
        }
        cancel_test();
        const my_seq = test_seq;
        const ac = new AbortController();
        test_ac = ac;
        test_btn.disabled = true;
        note.textContent = "Testing connection…";
        note.classList.remove("fail");
        try {
          const payload: Record<string, unknown> = { url };
          if (key !== "") payload.key = key;
          if (editing !== null && !clear_in?.checked) payload.id = editing.id;
          const r = await fetch("/api/providers/test", {
            method  : "POST",
            headers : { "content-type": "application/json" },
            body    : JSON.stringify(payload),
            signal  : ac.signal,
          });
          if (my_seq !== test_seq || !dlg.open) return;
          if (r.status === 401) {
            dlg.close();
            signed_out();
            return;
          }
          const out = (await r.json().catch(() => ({}))) as { ok?: boolean; count?: number; error?: string };
          if (my_seq !== test_seq || !dlg.open) return;
          if (out.ok === true) {
            const n = out.count ?? 0;
            note.textContent = "Connected — " + n + (n === 1 ? " model" : " models") + " available.";
            note.classList.remove("fail");
          } else {
            note.textContent = out.error ?? "Connection test failed.";
            note.classList.add("fail");
          }
        } catch (e) {
          if (ac.signal.aborted || my_seq !== test_seq || !dlg.open) return;
          note.textContent = "Could not test connection (" + err_why(e) + ").";
          note.classList.add("fail");
        } finally {
          if (my_seq === test_seq && dlg.open) {
            test_ac = null;
            test_btn.disabled = false;
          }
        }
      };
      return cancel_test;
    });
  };

  const save_profiles = () => {
    const all = profs.map((p) => p.name.trim()).filter((name) => name !== "");
    const twice = new Set(all).size !== all.length;
    if (twice || all.length !== profs.length || profs.some((p) => !p.list.length)) {
      dirty.add("profiles");
      dirty_at.set("profiles", conflict);
      RENEW.dirty.add(form);
      bump("profiles");
      error("profiles", twice ? "Two profiles have the same name." : "");
      return;
    }
    save("profiles", profs.map((p) => ({ ref: p, id: p.id, name: p.name.trim(), list: [...p.list] })));
  };

  form.onsubmit = (ev) => ev.preventDefault();
  form.oninput = (ev) => {
    const target = ev.target;
    if (target instanceof HTMLInputElement && target.name === "tts_speed") {
      const val = snap_speed(target.value);
      const label = Html.format_speed(val);
      target.style.setProperty("--at", speed_pct(val));
      target.setAttribute("aria-valuetext", label);
      const out = form.querySelector<HTMLElement>(`.set[data-key="tts_speed"] .speed-val`);
      if (out !== null) out.textContent = label;
    }
  };
  form.onchange = (ev) => {
    const target = ev.target;
    if (!(target instanceof HTMLInputElement)) return;
    if (target.classList.contains("voice-text") || target.classList.contains("tts-text") || target.classList.contains("tts-voice-text")) {
      const k = target.classList.contains("voice-text") ? "voice" : target.classList.contains("tts-text") ? "tts" : "tts_voice";
      const hidden = field(k);
      if (hidden !== null) {
        hidden.value = target.value.trim();
        save(k, hidden.value, target.closest<HTMLElement>(".set") ?? undefined);
        warning();
      }
      return;
    }
    if (target.classList.contains("prov-on")) {
      const id = target.dataset.p ?? "";
      const p = api_of(id);
      if (p !== undefined) {
        p.enabled = target.checked;
        update_api_provider(id, { enabled: target.checked });
        profs_draw();
        warning();
      }
      return;
    }
    if (target.classList.contains("prov-zdr")) {
      const id = target.dataset.p ?? "";
      const p = api_of(id);
      if (p !== undefined) {
        p.zdr = target.checked;
        update_api_provider(id, { zdr: target.checked });
        blocks_draw(undefined, id);
        profs_draw();
        warning();
      }
      return;
    }
    if (target.classList.contains("prov-fast")) {
      const id = target.dataset.p ?? "";
      const p = api_of(id);
      if (p !== undefined) {
        p.fast = target.checked ? true : undefined;
        update_api_provider(id, { fast: target.checked });
      }
      return;
    }
    if (target.classList.contains("pname")) {
      save_profiles();
      ones_draw();
      return;
    }
    if (target.type === "radio") {
      const [key = ""] = target.name.split(".");
      const value = must(field(key), "pick");
      const conf = configured_map();
      const first_colon = value.value.indexOf(":");
      const head = first_colon < 0 ? value.value : value.value.slice(0, first_colon);
      let next_val: string;
      if (conf.has(head)) {
        const parsed = Pick.parse(value.value, conf.get(head));
        next_val = parsed !== null ? Pick.format(parsed.provider, parsed.model, target.value, conf.get(parsed.provider)) : value.value;
      } else {
        next_val = [head, target.value].join(":");
      }
      value.value = Html.pick_mend(next_val, catalog(), enabled_providers(), avail_profiles(), conf);
      save(key, value.value);
      ones_draw();
      return;
    }
    const key = target.name;
    if (!key) return;
    if (key === "tts_speed") {
      const val = snap_speed(target.value);
      const label = Html.format_speed(val);
      target.value = String(val);
      target.style.setProperty("--at", speed_pct(val));
      target.setAttribute("aria-valuetext", label);
      const out = form.querySelector<HTMLElement>(`.set[data-key="tts_speed"] .speed-val`);
      if (out !== null) out.textContent = label;
      if (v.tts_speed_own !== true) {
        Tts.tts_set_rate(val);
      }
      save("tts_speed", String(val), target.closest<HTMLElement>(".set") ?? undefined);
      return;
    }
    save(key, key === "providers" ? sub_on().join(",") : target.type === "checkbox" ? target.checked ? "on" : "off" : target.value.trim(), target.closest<HTMLElement>(".set") ?? undefined);
    if (key === "providers") profs_draw();
    warning();
  };

  let profs_stale = false;
  const profs_draw = (focus?: string) => {
    profs_stale = false;
    if (box !== null) {
      const cat = catalog();
      const on = enabled_providers();
      const conf = configured_map();
      box.innerHTML = Html.profiles_html(profs.map((p) => {
        const items = p.list.map((m) => {
          const i = m.indexOf(":");
          const head = i < 0 ? "" : m.slice(0, i).trim();
          const parsed = Pick.parse(m, conf.get(head));
          const label = parsed?.model ?? m;
          const rest = [parsed?.effort].filter((x): x is string => x !== undefined && x !== "");
          const why = entry_why(m, cat, on, conf);
          return {
            value : m,
            text  : label,
            small : [...rest, parsed ? provider_title(parsed.provider) : ""].filter((x) => x !== "").join(" · "),
            off   : why === undefined ? undefined : why.startsWith("Not offered") ? why.replace(/\.$/, "") : "Not offered: " + why.replace(/\.$/, ""),
          };
        });
        const warn = items.length > 0 && items.every((m) => m.off !== undefined) ? "No available models." : "";
        return { name: p.name, items, warn };
      }), page.profiles_env);
      (focus === undefined ? null : box.querySelector<HTMLElement>(focus) ?? box.querySelector<HTMLElement>(".pnew"))?.focus();
    }
  };
  box?.addEventListener("focusout", (ev) => {
    if (!profs_stale || !active_page()) return;
    const next = ev.relatedTarget;
    if (next instanceof Node && box.contains(next)) return;
    profs_draw();
  });

  const changed = (key: string, focus: string) => {
    if (key.startsWith("m:")) {
      const id = key.slice(2);
      const err = form.querySelector(`.block[data-provider="${CSS.escape(id)}"] > .err`);
      if (err !== null) err.textContent = "";
      if (is_sub(id)) {
        save("models", sub_models().join(","), form.querySelector<HTMLElement>(`.sub-block[data-provider="${CSS.escape(id)}"]`) ?? undefined);
        blocks_draw(focus, id);
        profs_draw();
      } else {
        const ap = api_of(id);
        if (ap !== undefined) {
          blocks_draw(focus, id);
          profs_draw();
          update_api_provider(id, { models: ap.models }, focus);
        }
      }
    } else {
      const err = form.querySelector(".profiles .err");
      if (err !== null) err.textContent = "";
      save_profiles();
      profs_draw(focus);
    }
    warning();
    RENEW.dirty.add(form);
  };
  const list_of = (key: string): string[] => {
    if (key.startsWith("m:")) {
      const id = key.slice(2);
      return is_sub(id) ? (sub_blocks.get(id) ?? []) : (api_of(id)?.models ?? []);
    }
    return profs[Number(key.slice(2))]?.list ?? [];
  };
  const at = (key: string, j: number) => `[data-l="${CSS.escape(key)}"]` + (j < 0 ? "" : `[data-j="${j}"]`);

  form.onclick = (ev) => {
    const b = (ev.target as HTMLElement).closest<HTMLButtonElement>("button");
    const [i, j, key] = [Number(b?.dataset.i), Number(b?.dataset.j), b?.dataset.l ?? ""];
    if (b?.classList.contains("prov-add")) {
      open_provider_modal(null);
    } else if (b?.classList.contains("prov-edit")) {
      const ap = api_of(b.dataset.p ?? "");
      if (ap !== undefined) open_provider_modal(ap);
    } else if (b?.classList.contains("prov-del")) {
      const id = b.dataset.p ?? "";
      if (id === "" || deleting_providers.has(id)) return;
      const ap = api_of(id);
      if (!confirm("Delete provider " + (ap?.name ?? id) + "? Its API key and any profile entries using it will be removed.")) return;
      deleting_providers.add(id);
      b.disabled = true;
      void fetch("/api/providers/" + encodeURIComponent(id), { method: "DELETE" })
        .then(async (r) => {
          prefetch_invalidate();
          if (r.status === 401) {
            signed_out();
            return;
          }
          const out = (await r.json().catch(() => ({}))) as { error?: string; page?: Page };
          if (!active_page()) return;
          if (!r.ok) {
            const card = form.querySelector<HTMLElement>(`.api-block[data-provider="${CSS.escape(id)}"]`);
            const err_el = card?.querySelector(":scope > .err");
            if (err_el) err_el.textContent = out.error ?? "Could not delete provider.";
            return;
          }
          provider_errs.delete(id);
          if (out.page !== undefined) apply_page(out.page);
        })
        .catch((e: unknown) => {
          if (!active_page()) return;
          const card = form.querySelector<HTMLElement>(`.api-block[data-provider="${CSS.escape(id)}"]`);
          const err_el = card?.querySelector(":scope > .err");
          if (err_el) err_el.textContent = err_why(e);
        })
        .finally(() => {
          deleting_providers.delete(id);
          if (b.isConnected) b.disabled = false;
        });
    } else if (b?.classList.contains("pnew")) {
      profs.push({ id: "", name: "", list: [] });
      changed("p:" + (profs.length - 1), `.pname[data-i="${profs.length - 1}"]`);
    } else if (b?.classList.contains("madd") && key !== "") {
      choose(key);
    } else if (b?.classList.contains("one-pick")) {
      choose_one(b.dataset.one ?? "");
    } else if (b?.classList.contains("pdel")) {
      profs.splice(i, 1);
      changed("p:" + i, ".pnew");
    } else if (b?.classList.contains("out")) {
      list_of(key).splice(j, 1);
      changed(key, ".madd" + at(key, -1));
    } else if (b?.classList.contains("reset")) {
      const el = must(b.closest<HTMLElement>(".set"), "the reset's setting");
      const k = el.dataset.key ?? "";
      const f = field(k);
      if (f !== null) f.value = row(k)?.def ?? "";
      save(k, null, el);
      warning();
    }
  };

  type ProvResult = { ok: true; models: Listed[]; stt?: Stt[]; tts?: TtsModel[]; openrouter: boolean } | { ok: false; error: string };
  const prov_flights = new Map<string, Promise<ProvResult>>();
  const default_compactor = (): string => {
    const offered = enabled_providers();
    const cat = catalog();
    const order = [...page.usable, ...offered.filter((v) => !page.usable.includes(v))].filter((v) => offered.includes(v));
    const provider = order.find((v) => (cat[v] ?? []).length > 0);
    const model = provider === undefined ? undefined : cat[provider]?.[0];
    return provider === undefined || model === undefined ? (row("compactor")?.def ?? "") : Pick.format(provider, model.label, model.effort, configured_map().get(provider));
  };
  const refresh_default_compactor = () => {
    const comp_row = row("compactor");
    if (comp_row === undefined) return;
    const next_def = default_compactor();
    if (next_def !== "") {
      comp_row.def = next_def;
      if (comp_row.from === "default" && !dirty.has("compactor")) {
        comp_row.value = next_def;
        const comp_input = field("compactor");
        if (comp_input !== null) comp_input.value = next_def;
      }
    }
  };
  const fetch_provider_models = (id: string): Promise<ProvResult> => {
    const start_prov = api_of(id);
    if (start_prov === undefined) return Promise.resolve({ ok: false, error: "Provider not found." });
    const gen = prov_gen(start_prov);
    const flight_key = id + "\0" + gen;
    const existing = prov_flights.get(flight_key);
    if (existing !== undefined) return existing;
    const still_matches = () => {
      const cur = api_of(id);
      return cur !== undefined && prov_gen(cur) === gen;
    };
    const run = (async (): Promise<ProvResult> => {
      const r = await fetch("/api/providers/" + encodeURIComponent(id) + "/models", { signal: AbortSignal.timeout(25_000) }).catch(() => null);
      if (r?.status === 401) {
        signed_out();
        return { ok: false, error: "Signed out." };
      }
      const out = r === null ? null : ((await r.json().catch(() => null)) as { models?: Listed[]; stt?: Stt[]; tts?: TtsModel[]; openrouter?: boolean; error?: string } | null);
      if (r?.ok && Array.isArray(out?.models)) {
        if (active_page() && still_matches()) {
          page.lists.api[id] = out.models;
          if (Array.isArray(out.stt)) page.lists.stt[id] = out.stt;
          else delete page.lists.stt[id];
          if (Array.isArray(out.tts)) page.lists.tts[id] = out.tts;
          else delete page.lists.tts[id];
          provider_errs.delete(id);
          refresh_default_compactor();
          blocks_draw(undefined, id);
          if (box !== null && box.contains(document.activeElement)) {
            profs_stale = true;
          } else {
            profs_draw();
          }
          warning();
        }
        return { ok: true, models: out.models, stt: out.stt, tts: out.tts, openrouter: out.openrouter === true };
      }
      const msg = out?.error ?? "Could not load models.";
      if (active_page() && still_matches()) {
        provider_errs.set(id, msg);
        warning();
      }
      return { ok: false, error: msg };
    })().finally(() => {
      prov_flights.delete(flight_key);
    });
    prov_flights.set(flight_key, run);
    return run;
  };

  type Item = ChooserItem;
  type ModalSource = ChooserSource;
  const modal = (title: string, source: ModalSource, empty: string, done: (value: string) => void, allow_manual = false, taken_set?: Set<string>) =>
    open_chooser_modal(form, active_page, title, source, empty, done, allow_manual, taken_set);

  const NONE = "No models available. Check the provider connection or enabled models.";
  const NO_ZDR = "No models available with Zero Data Retention.";
  const item = (m: string): Item => {
    const i = m.indexOf(":");
    const prov = i < 0 ? "" : m.slice(0, i);
    const model = i < 0 ? m : m.slice(i + 1);
    return { value: m, text: model, small: provider_title(prov) };
  };
  const choose = (key: string) => {
    const list = list_of(key);
    if (key.startsWith("m:")) {
      const id = key.slice(2);
      const taken = new Set(list);
      if (is_sub(id)) {
        const sub = Html.SUBS.find((s) => s.provider === id);
        const items = Pick.known(page.lists, id, false, false).map((m): Item => ({ value: m.label, text: m.label, taken: taken.has(m.label) ? "Added" : "" }));
        modal("Add model · " + (sub?.title ?? id), items, NONE, (value) => {
          list.push(value);
          changed(key, ".madd" + at(key, -1));
        });
        return;
      }
      const ap = api_of(id);
      if (ap === undefined) return;
      const source: ModalSource = async () => {
        const res = await fetch_provider_models(ap.id);
        if (!res.ok) return res;
        const fresh = res.models
          .filter((m) => !ap.openrouter || ap.zdr === false || m.zdr === true)
          .map((m): Item => ({ value: m.label, text: m.label, taken: taken.has(m.label) ? "Added" : "" }));
        return { ok: true, items: fresh };
      };
      modal("Add model · " + ap.name, source, ap.openrouter && ap.zdr !== false ? NO_ZDR : NONE, (value) => {
        if (!list.includes(value)) {
          list.push(value);
          changed(key, ".madd" + at(key, -1));
        }
      }, !ap.openrouter, taken);
      return;
    }
    const conf = configured_map();
    const taken = new Set(list.map((m) => {
      const i = m.indexOf(":");
      const head = i < 0 ? "" : m.slice(0, i).trim();
      const parsed = Pick.parse(m, conf.get(head));
      return parsed === null ? m : parsed.provider + ":" + parsed.model;
    }));
    const title = profs[Number(key.slice(2))]?.name || "Profile";
    const items = Html.offered(catalog(), enabled_providers()).map(item).map((m) => ({ ...m, taken: taken.has(m.value) ? "Added" : "" }));
    modal("Add model · " + title, items, NONE, (value) => {
      list.push(value);
      changed(key, ".madd" + at(key, -1));
    });
  };
  const choose_one = (key: string) => {
    const input = must(field(key), "one");
    if (key === "voice_provider" || key === "tts_provider") {
      if (page.api_providers.length === 0) return;
      const cur_ap = key === "voice_provider" ? selected_voice_provider() : selected_tts_provider();
      const items: Item[] = page.api_providers.map((p) => ({
        value : p.id,
        text  : p.name,
        small : p.enabled ? p.url : p.url + " · Disabled",
        taken : p.id === cur_ap?.id ? "Chosen" : "",
      }));
      modal("Choose provider · " + (Html.ONE_FOR[key] ?? key), items, "No API providers configured.", (value) => {
        input.value = value;
        save(key, value, input.closest<HTMLElement>(".set") ?? undefined);
        const ap = api_of(value);
        if (ap !== undefined && ap.openrouter) void fetch_provider_models(ap.id);
        warning();
        form.querySelector<HTMLElement>(`.one-pick[data-one="${key}"]`)?.focus();
      });
      return;
    }
    if (key === "voice") {
      const vp = selected_voice_provider();
      if (vp === null || !vp.openrouter) return;
      const now = input.value;
      const source: ModalSource = async () => {
        const res = await fetch_provider_models(vp.id);
        if (!res.ok) return res;
        const fresh = (res.stt ?? [])
          .filter((m) => !voice_zdr() || m.zdr === true)
          .map((m): Item => ({ value: m.id, text: m.id, taken: m.id === now ? "Chosen" : "" }));
        return { ok: true, items: fresh };
      };
      modal("Choose model · " + (Html.ONE_FOR[key] ?? key), source, voice_zdr() ? NO_ZDR : NONE, (value) => {
        input.value = value;
        save(key, input.value, input.closest<HTMLElement>(".set") ?? undefined);
        ones_draw();
        form.querySelector<HTMLElement>(`.one-pick[data-one="${key}"]`)?.focus();
      });
      return;
    }
    if (key === "tts") {
      const tp = selected_tts_provider();
      if (tp === null || !tp.openrouter) return;
      const now = input.value;
      const source: ModalSource = async () => {
        const res = await fetch_provider_models(tp.id);
        if (!res.ok) return res;
        const fresh = (res.tts ?? [])
          .filter((m) => !tts_zdr() || m.zdr === true)
          .map((m): Item => ({ value: m.id, text: m.id, taken: m.id === now ? "Chosen" : "" }));
        return { ok: true, items: fresh };
      };
      modal("Choose model · TTS", source, tts_zdr() ? NO_ZDR : NONE, (value) => {
        input.value = value;
        save("tts", input.value, input.closest<HTMLElement>(".set") ?? undefined);
        ones_draw();
        form.querySelector<HTMLElement>(`.one-pick[data-one="tts"]`)?.focus();
      });
      return;
    }
    if (key === "tts_voice") {
      const tp = selected_tts_provider();
      if (tp === null || !tp.openrouter) return;
      const now = input.value;
      const cur_model = field("tts")?.value ?? "";
      const source: ModalSource = async () => {
        const res = await fetch_provider_models(tp.id);
        if (!res.ok) return res;
        const hit = (res.tts ?? []).find((m) => m.id === cur_model);
        const voices = hit?.voices ?? [];
        const items: Item[] = [
          { value: "__clear__", text: "Default (none)", taken: now === "" ? "Chosen" : "" },
          ...voices.map((v_id): Item => ({ value: v_id, text: v_id, taken: v_id === now ? "Chosen" : "" })),
        ];
        return { ok: true, items };
      };
      modal("Choose voice · TTS", source, "Type a custom voice ID or leave default.", (value) => {
        input.value = value === "__clear__" ? "" : value;
        save("tts_voice", input.value, input.closest<HTMLElement>(".set") ?? undefined);
        ones_draw();
        form.querySelector<HTMLElement>(`.one-pick[data-one="tts_voice"]`)?.focus();
      }, true);
      return;
    }
    const conf = configured_map();
    const first_colon = input.value.indexOf(":");
    const head = first_colon < 0 ? input.value : input.value.slice(0, first_colon);
    const parsed = conf.has(head) ? Pick.parse(input.value, conf.get(head)) : null;
    const now = parsed !== null ? parsed.provider + ":" + parsed.model : head;
    const prof_list = avail_profiles();
    const items = [
      ...prof_list.map((p) => ({ value: p.id, text: p.name, small: "Profile" })),
      ...Html.offered(catalog(), enabled_providers()).map(item),
    ].map((m) => ({ ...m, taken: m.value === now ? "Chosen" : "" }));
    modal("Choose model · " + (Html.ONE_FOR[key] ?? key), items, NONE, (value) => {
      const [cur_one] = one_of(key, input.value);
      const effort = cur_one?.effort ?? "";
      const ci = value.indexOf(":");
      const raw_next = ci > 0 ? Pick.format(value.slice(0, ci), value.slice(ci + 1), effort, conf.get(value.slice(0, ci))) : value + (effort !== "" ? ":" + effort : "");
      input.value = Html.pick_mend(raw_next, catalog(), enabled_providers(), avail_profiles(), conf);
      save(key, input.value, input.closest<HTMLElement>(".set") ?? undefined);
      ones_draw();
      form.querySelector<HTMLElement>(`.one-pick[data-one="${key}"]`)?.focus();
    });
  };

  form.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.isComposing && ev.target instanceof HTMLInputElement) {
      ev.preventDefault();
      if (ev.target.type === "checkbox" && ev.target.getAttribute("role") === "switch") {
        ev.target.click();
      } else if (ev.target.type !== "checkbox") {
        ev.target.blur();
      }
      return;
    }
    const grip = (ev.target as HTMLElement).closest<HTMLButtonElement>(".grip");
    if (grip === null || (ev.key !== "ArrowUp" && ev.key !== "ArrowDown")) return;
    ev.preventDefault();
    const [key, j] = [grip.dataset.l ?? "", Number(grip.dataset.j)];
    const k = j + (ev.key === "ArrowUp" ? -1 : 1);
    const list = list_of(key);
    if (k >= 0 && k < list.length) {
      [list[j], list[k]] = [list[k], list[j]];
      changed(key, ".grip" + at(key, k));
    }
  });
  form.addEventListener("input", (ev) => {
    const name = (ev.target as HTMLElement).closest<HTMLInputElement>("input.pname");
    if (name !== null) {
      const i = Number(name.dataset.i);
      dirty.add("profiles");
      RENEW.dirty.add(form);
      bump("profiles");
      profs[i].name = name.value;
      return;
    }
    if (ev.target instanceof HTMLInputElement && (ev.target.classList.contains("voice-text") || ev.target.classList.contains("tts-text") || ev.target.classList.contains("tts-voice-text"))) {
      const k = ev.target.classList.contains("voice-text") ? "voice" : ev.target.classList.contains("tts-text") ? "tts" : "tts_voice";
      dirty.add(k);
      RENEW.dirty.add(form);
      bump(k);
      return;
    }
    if (ev.target instanceof HTMLInputElement && ev.target.type !== "checkbox" && ev.target.type !== "radio" && ev.target.name !== "") {
      dirty.add(ev.target.name);
      RENEW.dirty.add(form);
      bump(ev.target.name);
    }
  });
  form.addEventListener("pointerdown", (ev) => {
    const grip = (ev.target as HTMLElement).closest<HTMLButtonElement>(".grip");
    if (grip === null || ev.button !== 0) return;
    ev.preventDefault();
    const li = must(grip.closest("li"), "the grip's row");
    const ol = must(li.parentElement, "the grip's list");
    const [key, from] = [grip.dataset.l ?? "", Number(grip.dataset.j)];
    li.classList.add("drag");
    const move = (e: PointerEvent) => {
      const below = [...ol.children].find((c) => c !== li && e.clientY < c.getBoundingClientRect().top + c.getBoundingClientRect().height / 2);
      if (below !== li.nextElementSibling || below === undefined) ol.insertBefore(li, below ?? null);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      const to = [...ol.children].indexOf(li);
      const list = list_of(key);
      list.splice(to, 0, ...list.splice(from, 1));
      changed(key, ".grip" + at(key, to));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  });

  blocks_draw();
  profs_draw();
  warning();
  for (const p of page.api_providers) {
    if (p.enabled || (p.openrouter && (selected_voice_provider()?.id === p.id || selected_tts_provider()?.id === p.id))) {
      void fetch_provider_models(p.id);
    }
  }
  const gen_slot = root.querySelector(".general .notify-slot");
  const outer_slot = root.querySelector(":scope > .notify-slot");
  if (gen_slot !== null && outer_slot !== null) {
    gen_slot.replaceWith(outer_slot);
  }
}
function renew_due(build: string | undefined): void {
  if (build === undefined || build_same(build)) {
    RENEW.build ||= build ?? "";
    RENEW.due = false;
    return;
  }
  if (reloads_spent_on(build)) {
    RENEW.gave = v.ws;
    return;
  }
  RENEW.due = true;
  draw();
}

function build_same(build: string): boolean {
  return RENEW.build === "" || build === RENEW.build;
}

function reloads_spent_on(build: string): boolean {
  const [was, n] = (sessionStorage.getItem(kept("build")) ?? "").split(" ");
  return was === build && Number(n) >= 2 && (RENEW.gave === null || RENEW.gave === v.ws);
}

function renew_free(hidden = false): boolean {
  const page = location.pathname !== "/" && location.pathname !== TREE;
  const quiet = P.rec === null && P.asking === null && P.encoding.size === 0 && UPS.size === 0 && v.out.length === 0 && !$("#import").matches(":popover-open") && !Viewer.viewer_on();
  const typing = !DESK.matches && Box.box_focused() && !hidden;
  const editing = page && document.activeElement !== null && $("#account").contains(document.activeElement) && document.activeElement.matches("input, textarea");
  return quiet && !typing && (!page || (!editing && RENEW.dirty.size === 0 && RENEW.saving === 0));
}

async function renew(hidden = false): Promise<void> {
  const [was, n] = (sessionStorage.getItem(kept("build")) ?? "").split(" ");
  const tries = was === v.build ? Number(n) : 0;
  const store = cache_store();
  const keys = (await store?.keys().catch(() => [])) ?? [];
  const keep = tries === 0 && v.build ? "ki-shell-" + v.build : "";
  await Promise.all(store === null ? [] : keys.filter((k) => k.startsWith("ki-shell-") && k !== keep).map((k) => store.delete(k).catch(() => false)));
  if (tries > 0) {
    await Promise.all(["/", "/app.js", "/style.css", "/sw.js"].map((path) => fetch(path, { cache: "reload" }).catch(() => null)));
  }
  if (!RENEW.due || !renew_free(hidden)) {
    RENEW.going = false;
    return;
  }
  const chat = !$("#log").hidden;
  const at = chat && !SCROLL.end ? anchor() : null;
  const back: Back = { at, y: chat ? null : scrollY, away: SCROLL.away, caret: Box.box_caret(), focus: Box.box_focused() };
  draft_flush(P.composer || v.agent);
  sessionStorage.setItem(kept("back"), JSON.stringify(back));
  sessionStorage.setItem(kept("build"), (v.build ?? "") + " " + (tries + 1));
  location.reload();
}

function renewed(): void {
  const text = sessionStorage.getItem(kept("back"));
  sessionStorage.removeItem(kept("back"));
  const back = text === null ? null : (JSON.parse(text) as Back | null);
  if (back === null) {
    return;
  }
  if (back.focus && DESK.matches) {
    Box.box_focus();
  }
  Box.box_place(back.caret[0], back.caret[1]);
  RENEW.back = back.at;
  SCROLL.away = back.away;
  const end = Date.now() + 3000;
  const y = () => {
    const to = back.y;
    if (to !== null) {
      if (document.documentElement.scrollHeight >= to + innerHeight || Date.now() > end) {
        scrollTo(0, to);
      } else {
        setTimeout(y, 100);
      }
    }
  };
  y();
}

function toast(text: string, stay = false, act?: [string, () => void]): void {
  const el = $("#toast");
  el.textContent = text;
  if (act !== undefined) {
    const button = document.createElement("button");
    button.textContent = act[0];
    button.onclick = act[1];
    el.append(button);
  }
  el.hidden = false;
  clearTimeout(P.toast);
  P.toast = stay ? 0 : (setTimeout(() => (el.hidden = true), 7000) as unknown as number);
}

function intro_play(): void {
  const skip = new URLSearchParams(location.search).has("skip");
  if (localStorage.getItem("ki.intro") !== null || skip) {
    return;
  }
  localStorage.setItem("ki.intro", "1");
  const el = document.createElement("div");
  function end(): void {
    removeEventListener("keydown", end);
    el.classList.add("out");
    el.ontransitionend = () => el.remove();
    if (DESK.matches) {
      BOX.focus();
    }
  }
  el.id = "intro";
  el.innerHTML = SCENES;
  el.onclick = end;
  el.onanimationend = (ev) => {
    if (ev.target === el) {
      end();
    }
  };
  addEventListener("keydown", end);
  document.documentElement.append(el);
}

intro_play();
void boot();
