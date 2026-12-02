import { err_why } from "../../Err.ts";
import * as Import from "../../Import.ts";
import { name_face } from "../../Names.ts";
import { get, text_of } from "../../Json.ts";
import type { Vendor } from "../../AskAI.ts";
import { Pick, type Company } from "../../Pick.ts";
import type { Page, Row } from "../../Settings.ts";
import { theme_css } from "../../Theme.ts";
import * as View from "../../View.ts";
import * as Box from "./Box.ts";
import { find, must } from "./Dom.ts";
import * as Html from "./Html.ts";
import * as Tree from "./Tree.ts";
import * as Viewer from "./Viewer.ts";

type Read = { sessions: Import.Session[]; moved: number };

// this browser's notifications, and what turning them on or off takes:
// nothing, while they're blocked or only on the Home Screen
type Push = { reg: ServiceWorkerRegistration; key: string };
type Bell = { state: Html.Notify; push: Push | null };

type Back = { at: { a: number; top: number } | null; y: number | null; away: { y: number; end: boolean; chat: string } | null; caret: [number, number]; focus: boolean };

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
// team, and each chat's last screenful, by agent, a subagent's page's by
// agent/s/name; a chat bigger than COPY_MOST characters has none
const SIGNED = "ki.signed";
const TEAM_COPY = "ki.team";
const COPY = "ki.copy.";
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
const first = () => v.team.find((m) => m.archived === 0)?.id ?? FIRST;

// the last chat opened, in this browser (#184)
const LAST = "ki.chat";

const AGENT = /^\/a\/([a-z0-9]{1,16})(\/edit)?$/;

// a subagent's page, under its spawner's chat (#116)
const SUB = /^\/a\/([a-z0-9]{1,16})\/s\/([A-Za-z]{2,40})$/;

const PAGES = ["/settings", "/account"];

const TREE = "/tree";

// a screen starts on its own agent's chat, else on the last one opened
const v = View.view_new(AGENT.exec(location.pathname)?.[1] ?? SUB.exec(location.pathname)?.[1] ?? (location.pathname === TREE ? new URLSearchParams(location.search).get("a") : null) ?? localStorage.getItem(LAST) ?? FIRST);

const BOX = $(".composer .field", HTMLElement);

const UPS = new Map<HTMLElement, XMLHttpRequest>();

const BACK = $("#import [name=back]", HTMLInputElement);

const P = {
  rec   : null as MediaRecorder | null,
  shown : "",
  frame : 0,
  rows  : true,
  toast : 0,
  kept  : 0,
  used  : { ws: null as WebSocket | null, on: false, at: 0, agent: "" },
  after : false,
  at    : "",
  copy  : 0,
  // the chat or subagent page whose rows #log holds (shown_key)
  drawn : "",
  // the rows' last calls drawn in the tail, its calls going on from them
  joins : false,
};

const SCROLL = {
  end   : true,
  stick : true,
  y     : 0,
  still : false,
  away  : null as Back["away"],
  at    : null as Spot | null,
  wide  : innerWidth,
  under : 0,
};

const RENEW = {
  build : document.documentElement.dataset.build ?? "",
  due   : false,
  going : false,
  dirty : new Set<HTMLFormElement>(),
  saving: 0,
  gave  : null as WebSocket | null,
  back  : null as { a: number; top: number } | null,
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
  const tree = location.pathname === TREE ? TREE + location.search + (tree_view() ? "#view" : "") : null;
  const own = AGENT.test(location.pathname) || SUB.test(location.pathname) || location.pathname === "/new" ? location.pathname : null;
  const state: unknown = history.state;
  const pic = get(state, "pic") != null;
  const path = PAGES.includes(location.pathname) ? "/settings" : tree ?? own ?? "/";
  if (pic) {
    history.back();
  } else if (String(get(state, "chain")) !== String(depth(path))) {
    lay(depth(path), 0, true);
  }
  START = path === "/" && !pic;
  document.body.classList.toggle("start", START);
  setTimeout(() => document.body.classList.remove("start"), START_SHOWN);
  // signed in as the page or this browser knows, else as /api/me says
  const stamp = document.documentElement.dataset.signed;
  if (stamp === "out" || (stamp === undefined && localStorage.getItem(SIGNED) === null && await boot_me() === null)) {
    copies_drop();
    solo("Sign in", View.SIGN_IN, View.sign_in_form(location.pathname + location.search));
    return;
  }
  localStorage.setItem(SIGNED, "1");
  copy_draw();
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
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      v.wake();
    } else {
      copy_keep();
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
  addEventListener("pageshow", () => v.wake());
  addEventListener("online", () => v.wake());
  (navigator as Navigator & { connection?: EventTarget }).connection?.addEventListener("change", () => v.wake());
  // a phone freezes a page in the background, its links dead: the server
  // hears it leave now, and it comes back at once (#114)
  document.addEventListener("freeze", () => v.ws?.close());
  document.addEventListener("resume", () => v.wake());
  addEventListener("blur", () => in_use(true));
  addEventListener("pagehide", () => {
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
  if (v.team.length === 0 && get(team, "wire") === View.WIRE && Array.isArray(get(team, "team"))) {
    v.team = get(team, "team") as View.Mate[];
  }
  Html.team_set(v.team);
}

// the wanted chat's or subagent page's copy, while the view holds none of it
function copy_take(): void {
  const copy = copy_read(COPY + shown_key());
  const msgs = get(copy, "msgs");
  if (get(copy, "wire") !== View.WIRE || !Array.isArray(msgs)) {
    return;
  }
  if (v.page === null) {
    View.view_adopt(v, msgs as View.Server[]);
  } else {
    View.view_page_adopt(v, msgs as View.Server[]);
  }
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

// the chat held, or the subagent page open, from its last screenful's
// first row (on screen, its rows drawn; all of it when that is its
// first), else its last COPY_PARTS; its first rows go while it is too big.
// The team is kept whether the chat has a copy or not
function copy_keep(): void {
  if (localStorage.getItem(SIGNED) === null) {
    return;
  }
  if (v.team.length > 0) {
    const team = JSON.stringify({ wire: View.WIRE, team: v.team });
    copy_put(TEAM_COPY, team, () => team);
  }
  const page = v.page;
  const ids = page === null ? (v.held === v.agent ? v.parts.map(([id]) => id) : []) : (page.log ?? []).flatMap((e) => (e.id === undefined ? [] : [e.id]));
  if (ids.length === 0) {
    return;
  }
  const rows = $("#log").hidden || P.drawn !== shown_key() ? [] : [...document.querySelectorAll<HTMLElement>("#log .rows > [data-a]")];
  const end = rows.at(-1)?.getBoundingClientRect().bottom ?? 0;
  const top = rows.findLast((r) => r.getBoundingClientRect().top <= end - innerHeight) ?? rows.at(0);
  let from = top === undefined ? ids.at(-COPY_PARTS) ?? ids[0] : top === rows[0] ? ids[0] : Number(top.dataset.a);
  const key = COPY + shown_key();
  let msgs: View.Server[] = [];
  let said = "";
  for (;;) {
    msgs = page === null ? View.view_copy(v, from) : View.view_page_copy(page, from, v.thinking !== false);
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

// signed out: nothing of the session stays in this browser
function copies_drop(): void {
  [SIGNED, TEAM_COPY, ...copy_keys()].forEach((k) => localStorage.removeItem(k));
}


const FORM = /^\/(new|a\/([a-z0-9]{1,16})\/edit)$/;

const OLDER = "This page is older than the server: reload it.";

function tree_view(): boolean {
  return location.hash.toLowerCase() === "#view";
}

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
  KEYBOARD.up = KEYS === undefined ? high > TOOLBAR : high > 0;
  document.body.style.setProperty("--keys", KEYBOARD.over + "px");
  const was = KEYBOARD.high;
  KEYBOARD.high = KEYBOARD.up ? high : 0;
  if (was === 0 && KEYBOARD.up) {
    KEYBOARD.rose = performance.now();
  }
  return KEYBOARD.high > was && performance.now() - KEYBOARD.rose < RISE;
}

function chat(): void {
  const file = $("input[type=file]", HTMLInputElement);
  Box.box_new(BOX, { input: typed, files: attach });
  BOX.addEventListener("blur", () => draw(false));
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
    const field = ev.target instanceof Element && ev.target.closest("input, textarea, select, [contenteditable]") !== null;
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
  $("form").onsubmit = (ev) => {
    ev.preventDefault();
    submit();
  };
  $(".attach").onclick = () => file.click();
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
  $("header .who").onclick = () => go("/a/" + v.agent + "/edit");
  $("header .brain").onclick = () => go("/tree?a=" + v.agent);
  $("header .back").onclick = () => go(up_to());
  WIDE.onchange = () => route();
  $(".mic").onclick = mic;
  file.onchange = () => {
    attach([...(file.files ?? [])]);
    file.value = "";
  };
  onpopstate = popped;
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
    if ((ev.dataTransfer?.files.length ?? 0) > 0) {
      attach([...(ev.dataTransfer?.files ?? [])]);
    }
  };
  document.onclick = click;
  // the composer keeps its scroll as the screen changes, the caret in sight
  // only as the keyboard rises over it (#230)
  const fit = () => {
    if (keyboard() && Box.box_focused()) {
      Box.box_reveal();
    }
    under();
    draw(true);
  };
  must(visualViewport, "visualViewport").onresize = fit;
  must(visualViewport, "visualViewport").onscroll = under;
  KEYS?.addEventListener("geometrychange", () => {
    KEYBOARD.over = KEYS.overlaysContent ? KEYS.boundingRect.height : 0;
    fit();
  });
  document.onscroll = () => {
    if (at_end()) {
      SCROLL.end = true;
    } else if (scrollY < SCROLL.y) {
      SCROLL.end = false;
    } else if (SCROLL.end && !$("#log").hidden) {
      // short of the end Ki went to, the reader not moving up: Firefox
      // stopped it short before under() could tell, which going again lets
      // it do
      to_end();
    }
    SCROLL.y = scrollY;
    SCROLL.at = SCROLL.end || $("#log").hidden ? null : spot();
    mine_show();
  };
  $(".mine").onclick = mine;
  $(".down").onclick = down;
  // the chat's rows, not #log, whose room for the footer this sets: one
  // that changed size here would be seen only after this frame, which the
  // browser says as a ResizeObserver loop error
  const keep = new ResizeObserver(() => {
    foot();
    if (SCROLL.still) {
      SCROLL.still = false;
    } else if (SCROLL.end && !$("#log").hidden && !at_end()) {
      to_end();
    }
  });
  keep.observe($("#log .rows"));
  keep.observe($("#log .tail"));
  keep.observe($("footer"), { box: "border-box" });
  // a tool line opened at the chat's end grows down, its line staying put;
  // a group of them stays open by its calls, which a group made anew of
  // more calls, or moved from the tail into the chat, still has (#210)
  $("#log").addEventListener("toggle", (ev) => {
    if (ev.target instanceof HTMLDetailsElement && ev.target.matches(".line")) {
      SCROLL.still = true;
      const group = ev.target.dataset.ofs !== undefined;
      const set = group ? GROUPED : OPENED;
      for (const of of group ? ev.target.dataset.ofs?.split(" ") ?? [] : [ev.target.dataset.of ?? []].flat()) {
        if (ev.target.open) {
          set.add(of);
        } else {
          set.delete(of);
        }
      }
      opened_keep();
    }
  }, true);
  addEventListener("resize", resized);
  // a subagent's row says how long it has been at its tool
  setInterval(() => v.team.some((m) => (m.subs ?? []).length > 0) && draw(false), 30e3);
  draw(true);
}

// the footer's height, which the chat leaves room for (#180); and, while
// it is at its end, the chat a whole number of pixels high, as the page
// scrolls by whole pixels: its end stays put as rows come above it, a
// copy's or not (#185); above the end, what is read stays put instead
function foot(): void {
  document.documentElement.style.setProperty("--foot", $("footer").getBoundingClientRect().height + "px");
  // an open menu goes with its knob, as the keyboard or a turn moves it
  const menu = document.querySelector<HTMLElement>("#pick .choices:popover-open");
  if (menu !== null) {
    place(menu.previousElementSibling as HTMLElement);
  }
  const log = $("#log");
  if (!log.hidden && SCROLL.end) {
    // within a layout unit (1/64 px) of whole is whole: at a fractional
    // zoom the height measures back a little off each time (#225)
    const high = log.getBoundingClientRect().height;
    const off = Math.ceil(high) - high;
    if (off > 1 / 64 && off < 1 - 1 / 64) {
      const whole = (parseFloat(log.style.getPropertyValue("--whole")) || 0) + off;
      log.style.setProperty("--whole", (whole < 1 ? whole : whole - 1) + "px");
    }
  }
}

function signed(): void {
  document.body.className = "";
  BOX.dataset.placeholder = View.HINT;
  Box.box_set(sessionStorage.getItem(kept("draft." + v.agent)) ?? "");
  renewed();
}

function typed(): void {
  sessionStorage.setItem(kept("draft." + v.agent), Box.box_text());
  for (const [item, xhr] of UPS) {
    if (!item.isConnected) {
      UPS.delete(item);
      xhr.abort();
    }
  }
  draw(true);
}

// the / list over the composer (#203): at, the entry the arrow keys are
// on, for the text typed; shut, the text Escape closed it on, until the
// text changes; picked, the skill the text's first word last matched,
// kept when the list loses it
const SLASH: { at: number; text: string; shut: string; picked?: string } = { at: 0, text: "", shut: "" };

function slash_items(): View.Slash[] {
  const text = Box.box_text();
  return text === SLASH.shut ? [] : View.view_slash(v, text);
}

function slash_draw(): void {
  const text = Box.box_text();
  if (text !== SLASH.text) {
    [SLASH.at, SLASH.text] = [0, text];
  }
  const word = /^\/(\S+)(?:\s|$)/.exec(text)?.[1];
  SLASH.picked = word !== undefined && (word === SLASH.picked || v.skills?.some((s) => s.name === word) === true) ? word : undefined;
  const items = slash_items();
  SLASH.at = Math.min(SLASH.at, Math.max(0, items.length - 1));
  const el = $("#slash");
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
    SLASH.shut = Box.box_text();
  } else {
    return false;
  }
  slash_draw();
  return true;
}

function slash_pick(name: string): void {
  Box.box_focus();
  Box.box_set("/" + name + " ");
}

function submit(): void {
  if (Box.box_items().some((item) => item.dataset.state === "bad")) {
    P.after = false;
    toast(FAILED);
    return;
  }
  if (UPS.size > 0) {
    P.after = true;
    toast("Sends once uploaded.");
    return;
  }
  P.after = false;
  act({ $: "Send", text: Box.box_text(), ...(SLASH.picked === undefined ? {} : { picked: SLASH.picked }) });
  Box.box_set("");
}

function back(sent: View.Sent, out: View.Answer): void {
  if (out.error === undefined) {
    return;
  }
  if (Box.box_blank()) {
    Box.box_set(sent.text);
  }
  toast(out.error);
}

const FAILED = "A file in the message didn't upload: delete it (Backspace after it), then send.";

function attach(files: File[]): void {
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
      Box.item_state(item, "ok", "", out.url);
    } else {
      Box.item_state(item, "bad", "Failed");
      toast(out.error);
    }
    typed();
    if (P.after && UPS.size === 0) {
      submit();
    }
  };
  xhr.send(file);
}

function upload_answer(xhr: XMLHttpRequest): { url: string } | { error: string } {
  let out: unknown = null;
  try {
    out = JSON.parse(xhr.responseText);
  } catch {}
  if (typeof out === "object" && out !== null && "url" in out && typeof out.url === "string") {
    return { url: out.url };
  }
  const why = typeof out === "object" && out !== null && "error" in out && typeof out.error === "string" ? out.error : xhr.status === 0 ? "Can't reach Ki." : "HTTP " + xhr.status;
  return { error: "Could not upload: " + why };
}

function act(a: View.Act): void {
  const said = a.$ === "Send" ? a.text.trim() : "";
  SCROLL.end = SCROLL.end || a.$ === "Send";
  P.rows = true;
  for (const msg of View.view_act(v, a)) {
    View.link_send(v, msg, a.$ === "Send" ? (out) => back(a, out) : undefined, said);
  }
  draw(a.$ === "Send");
}

function click(ev: MouseEvent): void {
  const target = ev.target as HTMLElement;
  const el = target.closest<HTMLElement>("[data-act], [data-copy], [data-go], [data-knob], .choices > button, .imp");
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

function place(knob: HTMLElement): void {
  const menu = $("#pick-" + knob.dataset.knob);
  const box = knob.getBoundingClientRect();
  const { clientWidth: w, clientHeight: h } = document.documentElement;
  const left = box.left + box.width / 2 < w / 2 ? Math.max(8, box.left) : null;
  const right = Math.max(8, w - box.right);
  menu.style.left = left === null ? "auto" : left + "px";
  menu.style.right = left === null ? right + "px" : "auto";
  menu.style.bottom = h - box.top + 4 + "px";
  menu.style.maxWidth = (left === null ? w - right : w - left) - 8 + "px";
  menu.style.maxHeight = box.top - 12 + "px";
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


const FRAMED = new WeakSet<HTMLIFrameElement>();

function frames(all = false): void {
  for (const f of document.querySelectorAll<HTMLIFrameElement>("#log iframe.page")) {
    const fit = () => {
      const root = f.contentDocument?.documentElement;
      if (root !== undefined && f.contentDocument?.URL !== "about:blank") {
        f.style.height = Math.ceil(root.getBoundingClientRect().height) + 2 + "px";
      }
    };
    if (!FRAMED.has(f)) {
      FRAMED.add(f);
      f.addEventListener("load", fit);
    } else if (all) {
      fit();
    }
  }
}

// where the reader is: the innermost block under the header's bottom
// edge, and how far down it that edge falls, a share of its height
type Spot = { el: Element; share: number };

function spot(): Spot | null {
  const line = $("header").getBoundingClientRect().bottom;
  const under = (el: Element): boolean => {
    const box = el.getBoundingClientRect();
    return box.height > 0 && box.bottom > line;
  };
  let el = [...$("#log").querySelectorAll(".rows > *, .tail > *")].find(under);
  if (el === undefined) {
    return null;
  }
  for (;;) {
    const kid: Element | undefined = [...el.children].find((k) => getComputedStyle(k).display !== "inline" && under(k));
    if (kid === undefined) {
      break;
    }
    el = kid;
  }
  const box = el.getBoundingClientRect();
  return { el, share: Math.max(0, line - box.top) / box.height };
}

// a narrower window wraps the text above into more lines, and the page
// keeps scrollY (html has overflow-anchor: none), so the reader's spot
// goes back under the header (#127); at the end, keep sticks to it
function resized(): void {
  frames(true);
  const at = SCROLL.at;
  const turned = innerWidth !== SCROLL.wide;
  SCROLL.wide = innerWidth;
  if (!turned || at === null || !at.el.isConnected || SCROLL.end || $("#log").hidden) {
    return;
  }
  // route() sets body.wide only on WIDE.onchange, after this; until then
  // a .wide body that isn't wide has the list in the flow above the chat
  document.body.classList.toggle("wide", WIDE.matches);
  const line = $("header").getBoundingClientRect().bottom;
  const box = at.el.getBoundingClientRect();
  scrollBy(0, box.top + at.share * box.height - line);
}

function copied(button: HTMLElement): void {
  button.innerHTML = Html.CHECK;
  setTimeout(() => (button.innerHTML = Html.SHEETS), 1200);
}

async function mic(): Promise<void> {
  if (P.rec !== null) {
    P.rec.stop();
    return;
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true }).catch(() => null);
  if (stream === null) {
    toast("Ki can't use the microphone.");
    return;
  }
  const mimeType = ["audio/webm", "audio/mp4"].find((type) => MediaRecorder.isTypeSupported(type));
  const rec = new MediaRecorder(stream, { mimeType });
  const parts: Blob[] = [];
  rec.ondataavailable = (ev) => parts.push(ev.data);
  rec.onstop = () => {
    stream.getTracks().forEach((track) => track.stop());
    P.rec = null;
    words(new Blob(parts, { type: rec.mimeType }));
  };
  rec.start();
  P.rec = rec;
  draw(false);
  meter(stream, rec);
}

function meter(stream: MediaStream, rec: MediaRecorder): void {
  const audio = new AudioContext();
  const probe = audio.createAnalyser();
  audio.createMediaStreamSource(stream).connect(probe);
  const buf = new Uint8Array(probe.fftSize);
  const canvas = $(".voice canvas", HTMLCanvasElement);
  const pen = must(canvas.getContext("2d"), "a 2d canvas");
  const levels: number[] = [];
  const start = performance.now();
  const frame = (now: number): void => {
    if (P.rec !== rec) {
      void audio.close();
      return;
    }
    probe.getByteTimeDomainData(buf);
    const power = buf.reduce((sum, b) => sum + ((b - 128) / 128) ** 2, 0) / buf.length;
    const level = Math.min(1, Math.sqrt(power) * 5);
    const slot = Math.floor((now - start) / 50);
    levels[slot] = Math.max(levels[slot] ?? 0, level);
    const secs = Math.floor((now - start) / 1000);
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

function words(audio: Blob): void {
  const act: View.Client = { $: "voice", type: audio.type, body: () => audio };
  View.link_send(v, act, heard);
  draw(false);
}

function heard(out: View.Answer): void {
  draw(false);
  const text = out.text?.trim() ?? "";
  if (text === "") {
    toast(out.error ?? "No words heard.");
    return;
  }
  const gap = /\S$/.test(Box.box_text().slice(0, Box.box_caret()[0])) ? " " : "";
  Box.box_insert(gap + text);
  Box.box_focus();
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
}

// the agent whose chat is on screen, if one is: not the list, Settings or
// a memory page
// a subagent's page isn't its spawner's chat (#152)
function on_screen(): string | null {
  return document.visibilityState === "visible" && !$("#log").hidden && v.page === null ? v.agent : null;
}

// all of Ki's notifications, once the app is in view on any page (#178)
function notes_close(): void {
  if (document.visibilityState === "visible") {
    navigator.serviceWorker?.ready.then((reg) => reg.getNotifications()).then((notes) => notes.forEach((n) => n.close())).catch(() => {});
  }
}

// the server counts a chat read, and pushes none for it, while it's on
// screen in a focused window
function in_use(off = false): void {
  const on = !off && on_screen() !== null && document.hasFocus();
  const ws = v.ws;
  if (ws === null || !v.up || ws.readyState !== WebSocket.OPEN || (ws === P.used.ws && on === P.used.on && v.agent === P.used.agent && (!on || Date.now() - P.used.at < View.USE_PING))) {
    return;
  }
  ws.send(on ? View.ACTIVE : View.IDLE);
  P.used = { ws, on, at: Date.now(), agent: v.agent };
}

// after a sleep a request can hang on a dead connection: one that takes
// longer counts as unanswered
function me(): Promise<Response | null> {
  return fetch("/api/me", { signal: AbortSignal.timeout(ME_WAIT) }).catch(() => null);
}

// a sign-in that ended sends to the start, with nothing of the session
// left on screen or in the browser (#185); the link tries again meanwhile
function lost(up: boolean): void {
  draw(true);
  setTimeout(() => draw(false), View.GRACE + 100);
  if (!up) {
    void me().then((res) => {
      if (res !== null && res.status === 401) {
        copies_drop();
        document.body.hidden = true;
        location.href = "/";
      }
    });
  }
}

function hear(msg: View.Server): void {
  if (msg.$ === "error" && v.refused !== null) {
    const old = v.refused.old;
    if (old && msg.build !== undefined) {
      unsent_back();
      v.build = msg.build;
      renew_due(msg.build);
    }
    if (!RENEW.due || !renew_free()) {
      toast(old ? OLDER : msg.text, true, old ? ["Reload", () => {
        unsent_back();
        location.reload();
      }] : undefined);
    }
    draw(false);
    return;
  }
  if (msg.$ === "view" && v.refused !== null) {
    $("#toast").hidden = true;
  }
  if (v.ws !== P.used.ws) {
    in_use();
  }
  const sent = JSON.stringify(v.sent);
  const agent = v.agent;
  for (const out of View.view_hear(v, msg)) {
    View.link_send(v, out);
  }
  // a subagent the server has none of keeps no copy here
  if (msg.$ === "agent" && !msg.found) {
    localStorage.removeItem(COPY + v.on + "/s/" + msg.name);
  }
  if (msg.$ === "team") {
    Html.team_set(v.team);
    copy_keys().filter((k) => !v.team.some((m) => k.slice(COPY.length).split("/")[0] === m.id)).forEach((k) => localStorage.removeItem(k));
    start(v.team);
    if (location.pathname === "/" && v.agent !== home()) {
      route();
    }
    if (location.pathname === "/settings") {
      archived_draw();
    }
    const form = document.querySelector<HTMLFormElement>("#account form.agent");
    if (form !== null && (FORM.test(location.pathname) || location.pathname === "/new")) {
      leader_draw(form, FORM.exec(location.pathname)?.[2] ?? null);
    }
  }
  // the server's own pick for an agent it doesn't have; not a chat that
  // was asked for and hasn't come yet, while the screen is going to it
  if (v.agent !== agent && AGENT.test(location.pathname) && !FORM.test(location.pathname)) {
    history.replaceState({ chain: depth("/a/" + v.agent) }, "", "/a/" + v.agent);
  }
  P.rows ||= msg.$ === "state" ? JSON.stringify(v.sent) !== sent : msg.$ !== "delta" && msg.$ !== "live";
  if (msg.$ === "state") {
    renew_due(msg.build);
  }
  draw(true);
  clearTimeout(P.copy);
  P.copy = setTimeout(copy_keep, COPY_AFTER) as unknown as number;
}

// the link is shut for good: messages it holds go back to the box, before
// what was typed since, for the user to send again after the reload
function unsent_back(): void {
  const says = UPS.size === 0 ? v.out.filter((p) => p.msg.$ === "say") : [];
  v.out = v.out.filter((p) => p.msg.$ === "voice" || p.msg.$ === "import" || (p.msg.$ === "say" && !says.includes(p)));
  if (says.length > 0) {
    Box.box_set([...says.map((p) => p.said), Box.box_text()].filter((t) => t.trim() !== "").join("\n\n"));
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

// the tool rows opened, by their call; the calls of groups opened (#210);
// the latest KEPT_OPEN of each kept through a reload (#231)
const OPENED = new Set<string>(opened_read("opened"));
const GROUPED = new Set<string>(opened_read("grouped"));
const KEPT_OPEN = 500;

function opened_read(which: string): string[] {
  try {
    const got: unknown = JSON.parse(sessionStorage.getItem(kept(which)) ?? "[]");
    return Array.isArray(got) ? got.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function opened_keep(): void {
  for (const [which, set] of [["opened", OPENED], ["grouped", GROUPED]] as const) {
    sessionStorage.setItem(kept(which), JSON.stringify([...set].slice(-KEPT_OPEN)));
  }
}

// classes a row's state turns on and off, not what row it is
const PASSING = new Set(["writing", "queued", "typing", "running"]);

// a markup's opening tag, and what row it is: its message's id, or its kind
function open_of(html: string): string {
  return html.slice(0, html.indexOf(">") + 1);
}

function key_of(open: string, own = true): string {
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
function markup(el: Element, htmls: string[], spares: Element[] | null = null): void {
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
  // a tool row the user opened stays open when it is made anew (#121), a
  // group as long as one of its calls was open (#210)
  for (const kid of kids.filter((k) => !k.isConnected && OPENED.size + GROUPED.size > 0)) {
    for (const d of [kid, ...kid.querySelectorAll("details.line")]) {
      const of = d instanceof HTMLElement ? d.dataset.of : undefined;
      const ofs = d instanceof HTMLElement ? d.dataset.ofs?.split(" ") ?? [] : [];
      if (d instanceof HTMLDetailsElement && ((of !== undefined && OPENED.has(of)) || ofs.some((x) => GROUPED.has(x) || OPENED.has(x)))) {
        d.open = true;
      }
    }
  }
  let at = el.firstElementChild;
  for (const kid of kids) {
    if (kid === at) {
      at = at.nextElementSibling;
    } else {
      put(el, kid, at);
    }
  }
}

// an element put in place; moved, a selection in it is too
function put(el: Element, kid: Element, at: Element | null): void {
  const sel = getSelection();
  const kept = sel !== null && sel.rangeCount > 0 && kid.isConnected && sel.anchorNode !== null && sel.focusNode !== null && kid.contains(sel.anchorNode) && kid.contains(sel.focusNode) ? [sel.anchorNode, sel.anchorOffset, sel.focusNode, sel.focusOffset] as const : null;
  el.insertBefore(kid, at);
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
  MARKUP.set(was, html);
  return was;
}

// the user's own: an opened row stays open while it is the same call's;
// a shown page keeps the height it was given on loading (frames)
function attrs_set(was: Element, now: Element): void {
  const mine = (a: Attr) => (a.name === "open" && was.getAttribute("data-of") === now.getAttribute("data-of")) || (a.name === "style" && was.matches("iframe.page"));
  for (const a of [...was.attributes].filter((a) => !mine(a) && !now.hasAttribute(a.name))) {
    was.removeAttribute(a.name);
  }
  for (const a of [...now.attributes].filter((a) => was.getAttribute(a.name) !== a.value)) {
    was.setAttribute(a.name, a.value);
  }
}

// text that goes on is added to, so a selection in it holds
function nodes_set(was: Element, now: Element): void {
  const [olds, news] = [[...was.childNodes], [...now.childNodes]];
  news.forEach((y, k) => {
    const x = olds.at(k);
    if (x === undefined) {
      was.append(y);
    } else if (x instanceof Text && y instanceof Text) {
      if (x.data !== y.data) {
        y.data.startsWith(x.data) ? x.appendData(y.data.slice(x.data.length)) : (x.data = y.data);
      }
    } else if (x instanceof Element && y instanceof Element && x.tagName === y.tagName) {
      attrs_set(x, y);
      nodes_set(x, y);
      MARKUP.delete(x);
    } else {
      x.replaceWith(y);
    }
  });
  olds.slice(news.length).forEach((x) => x.remove());
}

// a message made by its parts has each part's markup known, so its first
// change changes only the part that changed (#192)
function html_parse(html: string): Element {
  const made = document.createElement("template");
  made.innerHTML = html;
  const child = must(made.content.firstElementChild, "an element in " + html.slice(0, 40));
  MARKUP.set(child, html);
  const kids = Html.parts_of(html)?.kids;
  if (kids !== undefined && kids.length === child.children.length) {
    [...child.children].forEach((kid, k) => MARKUP.set(kid, kids[k]));
  }
  return child;
}

// a screen before the top of a subagent page's loaded entries, the next
// ones load (#143)
const EARLIER = new IntersectionObserver((seen) => {
  if (seen.some((e) => e.isIntersecting)) {
    View.view_earlier(v).forEach((out) => View.link_send(v, out));
    P.rows = true;
    draw(false);
  }
}, { rootMargin: "100% 0px 0px 0px" });

const WATCHED: { el: Element | null; from: number } = { el: null, from: 0 };

function earlier_watch(): void {
  const el = document.querySelector("#log .earlier");
  const from = v.page?.from ?? 0;
  if (el !== WATCHED.el || from !== WATCHED.from) {
    EARLIER.disconnect();
    if (el !== null) {
      EARLIER.observe(el);
    }
    [WATCHED.el, WATCHED.from] = [el, from];
  }
}

function draw(stick: boolean): void {
  SCROLL.stick = SCROLL.stick && stick;
  if (P.frame === 0) {
    P.frame = requestAnimationFrame(() => {
      paint();
      mine_show();
    });
  }
}

function paint(): void {
  if ($("#log").hidden) {
    P.frame = 0;
    SCROLL.stick = true;
    bars();
    return;
  }
  const follow = SCROLL.stick && SCROLL.end;
  const at = P.rows && !follow ? anchor() : null;
  const shown = shown_key();
  P.frame = 0;
  SCROLL.stick = true;
  bars();
  if (Html.names_set(v.team, v.agent, v.page?.name ?? null)) {
    P.rows = true;
  }
  // another chat's or page's rows are no row of this one's
  const spares = P.drawn === shown ? [...$("#log .tail").children] : null;
  if (View.view_joins(v) !== P.joins) {
    P.joins = !P.joins;
    P.rows = true;
  }
  if (P.rows) {
    markup($("#log .rows"), View.view_body(v).map(Html.row_html), spares);
    Box.box_sizes($("#log .rows"));
    P.rows = false;
    P.drawn = shown_key();
    earlier_watch();
  }
  markup($("#log .tail"), View.view_tail(v).map(Html.row_html), spares === null ? null : []);
  Box.box_sizes($("#log .tail"));
  // an open group's calls as it is now: those that came since it was opened
  // keep it open too (#210)
  const grouped = GROUPED.size;
  document.querySelectorAll<HTMLElement>("#log details.group[open][data-ofs]").forEach((d) => d.dataset.ofs?.split(" ").forEach((of) => GROUPED.add(of)));
  if (GROUPED.size !== grouped) {
    opened_keep();
  }
  $("#log").classList.toggle("still", v.on !== v.agent);
  frames();
  foot();
  const back = RENEW.back === null ? null : document.querySelector<HTMLElement>(`#log [data-a="${RENEW.back.a}"]`);
  if (back !== null && RENEW.back !== null) {
    P.shown = shown;
    scrollBy(0, back.getBoundingClientRect().top - RENEW.back.top);
    RENEW.back = null;
    SCROLL.end = at_end();
    return;
  }
  if (shown !== P.shown) {
    P.shown = shown;
    SCROLL.end = true;
    to_end();
    return;
  }
  if (follow) {
    to_end();
    return;
  }
  if (at === null) {
    return;
  }
  // the row read stays put, or, gone, the fold that held it, which closed
  const [held, top] = at.held.find(([el]) => el.isConnected) ?? [undefined, at.top];
  const rows = [...document.querySelectorAll<HTMLElement>("#log [data-a]")];
  const el = held ?? rows.filter((r) => Number(r.dataset.a) <= at.a).pop();
  if (el !== undefined) {
    scrollBy(0, el.getBoundingClientRect().top - top);
    SCROLL.end = at_end();
  }
}

function shown_key(): string {
  return v.agent + (v.page === null ? "" : "/s/" + v.page.name);
}

function at_end(): boolean {
  return innerHeight + scrollY + SCROLL.under >= document.documentElement.scrollHeight - 1;
}

function to_end(): void {
  scrollTo(0, document.documentElement.scrollHeight - innerHeight - SCROLL.under);
}

// Firefox for Android shows a page no further than its toolbar's height
// short of its end while that toolbar is up: scrolled further, its visual
// viewport stops above the layout's, the sticky header out of sight. The
// chat leaves that much more room below, and its end is that much higher
function under(): void {
  const vv = must(visualViewport, "visualViewport");
  const doc = document.documentElement;
  if ($("#log").hidden || vv.offsetTop >= 0 || innerHeight + scrollY < doc.scrollHeight - 1) {
    return;
  }
  const hid = Math.max(0, Math.ceil(doc.scrollHeight - vv.pageTop - vv.height));
  if (hid !== SCROLL.under) {
    SCROLL.under = hid;
    $("#log").style.setProperty("--under", hid + "px");
    if (SCROLL.end) {
      to_end();
    }
  }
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
  BOX.dataset.placeholder = "Message " + (mate?.name ?? "");
  markup($("#list .rows"), Html.list_html(v.team, WIDE.matches || location.pathname !== "/" ? v.agent : null, v.page?.name ?? null));
  $("header .who .name").textContent = mate?.name ?? "";
  markup($("header .who .face"), [Html.face_html(mate?.picture ?? "")]);
  const stop = View.view_stoppable(v) && Box.box_blank();
  const send = $(".send", HTMLButtonElement);
  $(".net").hidden = !View.view_offline(v);
  $(".timers").hidden = v.timers.length === 0;
  $(".timers span").textContent = String(v.timers.length);
  markup($("#timers ul"), Html.timers_html(v.timers));
  if (v.timers.length === 0 && $("#timers").matches(":popover-open")) {
    $("#timers").hidePopover();
  }
  send.classList.toggle("stop", stop);
  $(".mic", HTMLButtonElement).disabled = v.out.some((p) => p.msg.$ === "voice");
  $(".mic").classList.toggle("rec", P.rec !== null);
  $(".composer").classList.toggle("rec", P.rec !== null);
  const knob = (document.activeElement as HTMLElement | null)?.dataset?.knob;
  markup($("#pick"), v.page === null ? Html.pick_html(View.view_pick(v), v.talk, true) : Html.pick_html(View.view_pick(v), View.view_sub(v)?.meter ?? null, false));
  if (knob !== undefined) {
    $("#pick [data-knob=" + knob + "]").focus();
  }
  mcp_draw();
  import_bar();
}

// the first row under the header; with the rows that hold it (an opened
// fold, #231), innermost first, each with its top
function anchor(): { a: number; top: number; held: Array<[HTMLElement, number]> } | null {
  for (const r of document.querySelectorAll<HTMLElement>("#log [data-a]")) {
    const box = r.getBoundingClientRect();
    if (box.bottom > 60 && r.querySelector("[data-a]") === null) {
      const held: Array<[HTMLElement, number]> = [];
      for (let el: HTMLElement | null = r; el !== null; el = el.parentElement?.closest<HTMLElement>("#log [data-a]") ?? null) {
        held.push([el, el.getBoundingClientRect().top]);
      }
      return box.top < innerHeight ? { a: Number(r.dataset.a), top: box.top, held } : null;
    }
  }
  return null;
}

function mine(): void {
  const rows = [...document.querySelectorAll<HTMLElement>("#log .msg.user")];
  const el = rows.findLast(mine_above);
  if (el !== undefined) {
    SCROLL.end = false;
    el.scrollIntoView();
  }
  mine_show();
}

function mine_show(): void {
  const first = document.querySelector<HTMLElement>("#log .msg.user");
  $(".mine").hidden = first === null || !mine_above(first);
  $(".down").hidden = SCROLL.end || at_end();
}

function down(): void {
  to_end();
  SCROLL.end = true;
  mine_show();
}

function mine_above(el: HTMLElement): boolean {
  return el.getBoundingClientRect().top < $("header").getBoundingClientRect().bottom;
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
function go(path: string): void {
  const want = depth(path);
  if (LAY !== null) {
    LAY = want;
    return;
  }
  const now = stack();
  const k = shared(now, want);
  if (now.length > k) {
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
      route();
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

// a change of screen, in a short slide on a phone (in going down a level,
// out going up) or a fade when wide, where the browser has view
// transitions and motion isn't reduced
function moved(levels: number, change: () => void): void {
  if (document.startViewTransition === undefined || STILL.matches) {
    change();
    return;
  }
  document.documentElement.dataset.move = WIDE.matches || levels === 0 ? "fade" : levels > 0 ? "in" : "out";
  const move = document.startViewTransition(change);
  // a transition another one skips rejects these
  move.ready.catch(() => {});
  move.finished.catch(() => {});
}

// to another agent's chat: the server sends it, the box holds its draft
function chat_to(agent: string): void {
  if (agent === v.agent) {
    return;
  }
  if (agent !== IMPORT.agent && $("#import").matches(":popover-open")) {
    $("#import").hidePopover();
  }
  sessionStorage.setItem(kept("draft." + v.agent), Box.box_text());
  for (const msg of View.view_switch(v, agent)) {
    View.link_send(v, msg);
  }
  Box.box_set(sessionStorage.getItem(kept("draft." + agent)) ?? "");
  SCROLL.end = true;
  P.rows = true;
}

function route(): void {
  const p = location.pathname;
  const form = FORM.test(p);
  const page = PAGES.includes(p) || form;
  const tree = p === TREE;
  const list = p === "/" && !WIDE.matches;
  const chat = !page && !tree && !list;
  const sub = SUB.exec(p);
  const left = !$("#log").hidden && v.page === null;
  const was = $("#log").hidden ? null : shown_key();
  // the chat left, as it was: read before chat_to() sets the next chat to
  // open at its end, and before the list hides this one, whose page is
  // then too short to keep its place
  if ((!chat || sub !== null) && left && SCROLL.away === null) {
    SCROLL.away = { y: scrollY, end: SCROLL.end, chat: shown_key() };
  }
  const agent = AGENT.exec(p)?.[1] ?? sub?.[1] ?? (tree ? new URLSearchParams(location.search).get("a") ?? home() : p === "/" ? home() : v.agent);
  // the chat or subagent page left, none at the start, is kept as it was
  // last seen
  if (P.at !== "" && (agent !== v.agent || (sub?.[2] ?? null) !== (v.page?.name ?? null))) {
    copy_keep();
  }
  chat_to(agent);
  if (chat) {
    localStorage.setItem(LAST, v.agent);
  }
  for (const out of View.view_act(v, { $: "Goto", name: sub?.[2] ?? null })) {
    View.link_send(v, out);
  }
  copy_take();
  P.rows = true;
  document.body.classList.toggle("subpage", sub !== null);
  document.body.classList.toggle("wide", WIDE.matches);
  document.body.classList.toggle("list", list);
  document.querySelectorAll<HTMLAnchorElement>("#tree .tab").forEach((a) => {
    const to = TREE + "?a=" + v.agent + (a.dataset.tab === "VIEW" ? "#view" : "");
    a.dataset.go = to;
    a.href = to;
  });
  $("#log").hidden = !chat;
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
  if (!chat && at !== P.at) {
    scrollTo(0, 0);
  }
  P.at = at;
  // another chat than the one left opens at its end, not where that was
  if (chat && sub === null && SCROLL.away !== null && SCROLL.away.chat !== shown_key()) {
    SCROLL.away = null;
  }
  // a chat already in view stays where it is: crossing the 900px line
  // (WIDE.onchange) routes again and used to jump it to the end (#127)
  if (!chat || sub !== null) {
    P.shown = location.pathname;
  } else if (SCROLL.away !== null) {
    P.shown = shown_key();
  }
  if (chat && sub === null && SCROLL.away !== null) {
    SCROLL.end = SCROLL.away.end;
    P.rows = true;
    paint();
    if (SCROLL.end) {
      to_end();
    } else {
      scrollTo(0, SCROLL.away.y);
    }
    SCROLL.y = scrollY;
    SCROLL.away = null;
  }
  const edit = FORM.exec(p)?.[2];
  const face = sub === null ? "" : name_face(sub[2]);
  $("header .title").textContent = sub !== null ? (face + " " + sub[2]).trim() : !page ? "" : !form ? "Settings" : edit === undefined ? "New agent" : v.team.find((m) => m.id === edit)?.name ?? "";
  if (page && form) {
    void agent_page(edit ?? null);
  } else if (page) {
    void account();
  }
  if (tree) {
    Tree.tree_show(tree_view() ? "VIEW" : "TREE", v.agent);
  } else {
    Tree.tree_hide();
  }
  in_use();
  notes_close();
  draw(chat && SCROLL.end);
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
    const levels = stack().length - depth(P.at).length;
    if (get(ev, "hasUAVisualTransition") === true) {
      route();
    } else {
      moved(levels, route);
    }
  }
  Viewer.viewer_sync();
  draw(true);
}

// the agents, and a new one's default prompt
async function agents(): Promise<{ agents: Html.Agent[]; template: string } | null> {
  const res = await fetch("/api/agents").catch(() => null);
  return res?.ok ? ((await res.json().catch(() => null)) as { agents: Html.Agent[]; template: string } | null) : null;
}

// new agent (id null) or an agent's settings
async function agent_page(id: string | null): Promise<void> {
  const el = $("#account");
  const all = await agents();
  const a = id === null ? null : all?.agents.find((x) => x.id === id) ?? null;
  if (all === null || (id !== null && a === null)) {
    $("header .title").textContent = "";
    el.innerHTML = `<p class="sub">${all === null ? "Could not read the agents. Try again in a moment." : "No such agent."}</p>`;
    if (all !== null && LAY === null && FORM.exec(location.pathname)?.[2] === id && stack().includes("/a/" + id)) {
      // no chat above: the list is, for < and the phone's back alike
      LAY = ["/", location.pathname];
      travel(1 - stack().length);
    }
    return;
  }
  $("header .title").textContent = a?.name ?? "New agent";
  el.innerHTML = Html.agent_html(a, leader_others(id));
  const form = find(el, "form", HTMLFormElement);
  const [name, prompt] = [find(form, "[name=name]", HTMLInputElement), find(form, "[name=prompt]", HTMLTextAreaElement)];
  const was = { prompt: a?.own === true ? null : a?.template ?? all.template };
  const follow = () => {
    if (was.prompt !== null) {
      prompt.value = was.prompt.replaceAll("{Name}", name.value.trim() || a?.name || "");
    }
  };
  if (a === null) {
    const heads = form.querySelectorAll<HTMLInputElement>("[name=picture][value^='head-']");
    heads[Math.floor(Math.random() * heads.length)].checked = true;
    follow();
  }
  RENEW.dirty.clear();
  form.oninput = (ev) => {
    RENEW.dirty.add(form);
    const t = ev.target as HTMLElement;
    if (t === prompt) {
      was.prompt = null;
    } else if (t === name) {
      follow();
    }
    leader_draw(form, id);
  };
  form.onsubmit = (ev) => {
    ev.preventDefault();
    void agent_save(form, a, ev.target as Element);
  };
  // an agent's settings save as they change; a new one waits for Create
  if (a !== null) {
    form.onchange = (ev) => void agent_save(form, a, ev.target as Element);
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
  el.querySelector<HTMLButtonElement>(".archive")?.addEventListener("click", () => {
    if (a !== null && confirm("Archive " + a.name + "? It leaves the chat list and the team. A running turn and its jobs finish; its timers pause. You can restore it in Settings.")) {
      void View.post("/api/agents/" + a.id + "/archive", {}).then((out) => (out.error === undefined ? go("/") : toast(text_of(out.error))));
    }
  });
}

// the active agents but this one, whose lines Leader mode would show
function leader_others(id: string | null): number {
  return v.team.filter((m) => m.archived === 0 && m.id !== id).length;
}

// Lines per agent shows while Leader mode is on, with what it costs
function leader_draw(form: HTMLFormElement, id: string | null): void {
  const on = find(form, "[name=leader]", HTMLInputElement).checked;
  const lines = find(form, "[name=lines]", HTMLInputElement);
  find(form, ".set.lines", HTMLElement).hidden = !on;
  const n = Number(lines.value);
  find(form, ".cost", HTMLElement).textContent = Number.isInteger(n) && n >= 1 ? Html.leader_cost(n, leader_others(id)) : "";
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
    form.dispatchEvent(new Event("change"));
  } catch (err) {
    why.textContent = "Could not upload it: " + err_why(err);
  }
}

// one save at a time, each of the whole form as it is then; an error
// shows under the field that was changed, the form left as typed
let AGENT_SAVES = Promise.resolve();

function agent_save(form: HTMLFormElement, a: Html.Agent | null, at: Element): Promise<void> {
  AGENT_SAVES = AGENT_SAVES.then(() => agent_save_now(form, a, at));
  return AGENT_SAVES;
}

async function agent_save_now(form: HTMLFormElement, a: Html.Agent | null, at: Element): Promise<void> {
  if (!form.isConnected) {
    return;
  }
  const data = new FormData(form);
  const text = (k: string) => text_of(data.get(k));
  const body = { name: text("name"), about: text("about"), picture: text("picture"), prompt: text("prompt"), lines: text("lines"), leader: data.get("leader") === "on" };
  const why = at.closest(".set")?.querySelector(".err") ?? form.querySelector(".save .why") ?? form.querySelector(".up .why");
  form.querySelectorAll(".err").forEach((e) => (e.textContent = ""));
  RENEW.saving++;
  const out = await View.post("/api/agents" + (a === null ? "" : "/" + a.id), body);
  RENEW.saving--;
  if (out.error !== undefined) {
    if (why === null) {
      toast(text_of(out.error));
    } else {
      why.textContent = text_of(out.error);
    }
    return;
  }
  RENEW.dirty.delete(form);
  if (a === null) {
    go("/a/" + text_of(get(out.agent, "id")));
    return;
  }
  $("header .title").textContent = body.name;
}

function archived_draw(): void {
  const box = document.querySelector<HTMLElement>("#account .archived");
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
      toast(out.error === undefined ? m.name + " is back in the chat list." : text_of(out.error));
      return;
    }
    const left = (await fetch("/api/agents/" + m.id + "/left").then((r) => r.json()).catch(() => ({ left: [] }))) as { left: string[] };
    const folders = left.left.length === 0 ? "" : "\n\nThese scratch folders stay, on devices not open now: " + left.left.join(", ") + ".";
    if (!confirm("Delete " + m.name + " for good? Its memory is deleted and can't be brought back, and so are its scratch folders on the open devices." + folders)) {
      return;
    }
    const res = await fetch("/api/agents/" + m.id, { method: "DELETE" }).catch(() => null);
    const out = ((await res?.json().catch(() => null)) ?? { error: "Can't reach Ki." }) as { error?: string };
    toast(out.error ?? m.name + " is deleted.");
  };
}

async function account(): Promise<void> {
  const el = $("#account");
  const set = await fetch("/api/settings").catch(() => null);
  const bell = await notify_state().catch(() => null);
  el.innerHTML = Html.account_html(bell?.state ?? null);
  archived_draw();
  RENEW.dirty.clear();
  el.oninput = (ev) => {
    const form = (ev.target as Element).closest("form");
    if (form !== null) {
      RENEW.dirty.add(form);
    }
  };
  mcp_draw();
  el.querySelectorAll<HTMLButtonElement>(".retry").forEach((retry) => (retry.onclick = () => void account()));
  $("#account .out").onclick = () => void signout();
  const button = document.querySelector<HTMLButtonElement>("#account .notify");
  const push = bell?.push ?? null;
  if (button !== null && push !== null) {
    button.onclick = () => {
      button.disabled = true;
      void notify(bell?.state !== "on", push);
    };
  }
  const page = set?.ok ? ((await set.json().catch(() => null)) as Page | null) : null;
  if (page === null) {
    $("#account .owned").innerHTML = `<p class="sub">Could not read the server's settings. Try again in a moment.</p>`;
    return;
  }
  SET.bad.clear();
  settings_draw(page);
}

function mcp_draw(): void {
  const box = document.querySelector("#account .mcp");
  if (box === null || v.pick === null) {
    return;
  }
  const active = document.activeElement;
  const on = active !== null && box.contains(active) ? active.getAttribute("aria-label") : null;
  markup(box, Html.mcp_html(v.mcp));
  [...box.querySelectorAll<HTMLElement>("[role=switch]")].find((b) => b.getAttribute("aria-label") === on)?.focus();
}

async function signout(): Promise<void> {
  await notify_sub().then((sub) => sub?.unsubscribe()).catch(() => {});
  await View.post("/api/logout", {});
  copies_drop();
  location.href = "/";
}

async function notify_state(): Promise<Bell | null> {
  if (navigator.serviceWorker === undefined || !("PushManager" in window) || !("Notification" in window)) {
    return /iPhone|iPad/.test(navigator.userAgent) ? { state: "home", push: null } : null;
  }
  if (Notification.permission === "denied") {
    return { state: "blocked", push: null };
  }
  const wait = new Promise<undefined>((ok) => setTimeout(ok, 3000, undefined));
  const reg = (await navigator.serviceWorker.getRegistration()) ?? (await Promise.race([navigator.serviceWorker.ready, wait]));
  const sub = await notify_sub();
  const query = sub === null ? "" : "?endpoint=" + encodeURIComponent(sub.endpoint);
  const res = await fetch("/api/webpush" + query).catch(() => null);
  const out = res?.ok ? ((await res.json()) as { key: string | null; on: boolean }) : null;
  if (reg === undefined || out === null || out.key === null) {
    return null;
  }
  return { state: out.on && notify_keyed(sub, out.key) ? "on" : "off", push: { reg, key: out.key } };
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

async function notify(on: boolean, push: Push): Promise<void> {
  const what = on ? "on" : "off";
  const failed = (why: string) => "Could not turn notifications " + what + ": " + why;
  try {
    const out = on ? await notify_on(push.reg, push.key) : await notify_off(push.reg);
    if (out.error === undefined) {
      localStorage.setItem(NOTIFY, what);
    }
    toast(out.error === undefined ? "Notifications are " + what + "." : failed(text_of(out.error)));
  } catch (err) {
    toast(failed(err_why(err)));
  }
  void account();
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

// the settings save as they're changed, one save at a time, each from
// the form as it is then (#125)
// a setting the server refused stays out of the saves after it, its
// error under it, till it's changed again
const SET = { page: null as Page | null, queued: 0, chain: Promise.resolve(), run: null as (() => Promise<void>) | null, bad: new Map<string, string>(), blocks: null as Map<Company, string[]> | null };

// the fields the user may have changed and not saved yet, and a profile
// still being made, kept over a redraw
type Keep = { fields: Map<string, string>; profs: Array<[string, string[]]> | null; blocks?: Map<Company, string[]> };

function settings_soon(): void {
  SET.queued++;
  SET.chain = SET.chain.then(async () => {
    SET.queued--;
    await SET.run?.();
  }).catch((err: unknown) => {
    toast(err_why(err));
  });
}

function settings_fields(form: HTMLFormElement): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input[name], textarea[name], select[name]")) {
    if (f.closest(".four, .profiles, .madd") !== null) {
      continue;
    }
    const box = f instanceof HTMLInputElement && ["checkbox", "radio"].includes(f.type);
    out.set(f.name + (box ? "=" + f.value : ""), box ? String(f.checked) : f.value);
  }
  return out;
}

function settings_keep(form: HTMLFormElement, keep: Keep): void {
  for (const f of form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input[name], textarea[name], select[name]")) {
    const box = f instanceof HTMLInputElement && ["checkbox", "radio"].includes(f.type);
    const was = keep.fields.get(f.name + (box ? "=" + f.value : ""));
    if (was !== undefined && f instanceof HTMLInputElement && box) {
      f.checked = was === "true";
    } else if (was !== undefined) {
      f.value = was;
    }
  }
}

// drawn again after a save, the field being typed in kept as it is
function settings_redraw(page: Page, keep: Keep | null = null): void {
  const a = document.activeElement;
  const field = a instanceof HTMLInputElement || a instanceof HTMLTextAreaElement || a instanceof HTMLSelectElement ? a : null;
  const sel = field === null || !$("#account").contains(field) ? null : field.name !== "" ? `[name="${CSS.escape(field.name)}"]` + (field instanceof HTMLInputElement && ["checkbox", "radio"].includes(field.type) ? `[value="${CSS.escape(field.value)}"]` : "") : field.dataset.i !== undefined ? `.${field.classList[0]}[data-i="${field.dataset.i}"]` : null;
  const was = field === null ? null : { value: field.value, at: field instanceof HTMLSelectElement ? null : [field.selectionStart, field.selectionEnd] };
  settings_draw(page, keep);
  const now = sel === null ? null : document.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("#account form.settings " + sel);
  if (now === null || was === null) {
    return;
  }
  if (!(now instanceof HTMLInputElement && ["checkbox", "radio", "password"].includes(now.type)) && now.value !== was.value) {
    now.value = was.value;
    now.dispatchEvent(new Event("input", { bubbles: true }));
  }
  now.focus({ preventScroll: true });
  if (was.at !== null && !(now instanceof HTMLSelectElement)) {
    try {
      now.setSelectionRange(was.at[0], was.at[1]);
    } catch {
      // a number field has no selection
    }
  }
}

function settings_draw(page: Page, keep: Keep | null = null): void {
  SET.page = page;
  $("#account .owned").innerHTML = Html.settings_html(page);
  const form = $("#account form.settings", HTMLFormElement);
  if (keep !== null) {
    settings_keep(form, keep);
  }
  for (const [key, why] of SET.bad) {
    const err = form.querySelector(`.set[data-key~="${CSS.escape(key)}"] .err`);
    if (err !== null) {
      err.textContent = why;
    }
  }
  const rows = new Map<string, Row>(page.settings.map((r) => [r.key, r]));
  const unset = new Set<string>();
  const profs = keep?.profs ?? Object.entries(page.profiles ?? {}).map(([name, list]): [string, string[]] => [name, [...list]]);
  // each company's models, in the order the picker shows them (#229)
  const blocks = keep?.blocks ?? new Map(Html.COMPANIES.map((c) => [c.company, Html.list(rows.get("models")?.value ?? "").filter((m) => Pick.company(m, page.lists) === c.company)]));
  const box = form.querySelector<HTMLElement>(".profiles .field");
  const names = () => profs.map(([name]) => name.trim()).filter((name) => name !== "");
  const zdr = () => form.querySelector<HTMLInputElement>(`input[name="zdr"]`)?.checked ?? rows.get("zdr")?.value !== "off";
  const listed = (key: string) => {
    if (key === "models") {
      return Html.COMPANIES.flatMap((c) => blocks.get(c.company) ?? []);
    }
    const boxes = [...form.querySelectorAll<HTMLInputElement>(`input[name="${key}"]`)];
    return boxes.length === 0 ? Html.list(rows.get(key)?.value ?? "") : boxes.filter((b) => b.checked).map((b) => b.value);
  };
  const catalog = () => Pick.build(page.lists, listed("models"), listed("vendors") as Vendor[], zdr());
  const picks = () => {
    const vendors = listed("vendors");
    for (const key of Html.PICKS) {
      const value = form.querySelector<HTMLInputElement>(`input[name="${key}"]`);
      const four = value?.parentElement?.querySelector<HTMLElement>(".four");
      if (value && four) {
        const focus = (document.activeElement as HTMLSelectElement | null)?.name;
        four.innerHTML = Html.picks_html(key, catalog(), vendors, listed("models"), value.value, null, names());
        four.querySelector<HTMLSelectElement>(`select[name="${focus}"]`)?.focus();
      }
    }
    const keyless = vendors.filter((v) => {
      const name = Html.VENDOR_KEY[v];
      const key = page.keys.find((k) => k.name === name);
      const typed = form.querySelector<HTMLInputElement>(`[name="key.${name}"]`)?.value.trim() ?? "";
      return key !== undefined && (key.from === "default" || unset.has("key." + name)) && typed === "";
    });
    const warn = form.querySelector(".warn");
    if (warn !== null) {
      warn.textContent = keyless.length === 0 ? "" : keyless.join(" and ") + (keyless.length === 1 ? " has" : " have") + " no key set: its calls will fail till one is.";
    }
  };
  // a block's models, OpenRouter's without a Zero Data Retention endpoint
  // greyed out while it is on (#229)
  const blocks_draw = (focus?: string) => {
    for (const c of Html.COMPANIES) {
      const wrap = form.querySelector<HTMLElement>(`.mwrap[data-l="m:${c.company}"]`);
      const models = blocks.get(c.company) ?? [];
      const off = (m: string) => c.company === "openrouter" && zdr() && page.lists.router.find((r) => r.label === m)?.zdr !== true;
      if (wrap !== null) {
        wrap.innerHTML = Html.mlist_html("m:" + c.company, models.map((m) => ({ value: m, text: m, off: off(m) })), Html.block_add(page.lists, c.company, zdr(), models), rows.get("models")?.from === "env");
      }
    }
    (focus === undefined ? null : form.querySelector<HTMLElement>(focus))?.focus();
  };
  form.oninput = (ev) => {
    if ((ev.target as HTMLElement).closest(".madd") !== null) {
      return;
    }
    const el = (ev.target as HTMLElement).closest<HTMLElement>(".set");
    if (el === null) {
      return;
    }
    RENEW.dirty.add(form);
    const picker = ev.target instanceof HTMLSelectElement && ev.target.closest(".four") !== null;
    const keys = (el.dataset.key ?? "").split(" ");
    keys.forEach((k) => {
      unset.delete(k);
      SET.bad.delete(k);
    });
    must(el.querySelector(".err"), "the setting's err").textContent = "";
    const value = el.querySelector<HTMLInputElement>("input[type=hidden]");
    if (value !== null) {
      const part = (name: string) => el.querySelector<HTMLSelectElement>(`select[name$=".${name}"]`)?.value ?? "";
      value.value = Html.pick_mend(["vendor", "model", "effort", "speed"].map(part), catalog(), listed("models"), names());
    }
    picks();
    if (keys.includes("vendors") || keys.includes("models")) {
      profs_draw();
    }
    if (keys.includes("zdr")) {
      blocks_draw();
    }
    // a model picker is drawn again on its input, so its change never
    // reaches the form: it saves now
    if (picker) {
      settings_soon();
    }
  };
  form.onchange = (ev) => {
    if (!(ev.target instanceof HTMLSelectElement && ev.target.closest(".four") !== null) && (ev.target as HTMLElement).closest(".madd") === null) {
      settings_soon();
    }
  };
  form.onsubmit = (ev) => {
    ev.preventDefault();
    settings_soon();
  };
  SET.run = () => settings_save(form, unset, listed, profs);
  const profs_draw = (focus?: string) => {
    if (box !== null) {
      box.innerHTML = Html.profiles_html(profs, Html.offered(catalog(), listed("vendors"), listed("models")));
      (focus === undefined ? null : box.querySelector<HTMLElement>(focus) ?? box.querySelector<HTMLElement>(".pnew"))?.focus();
    }
  };
  // a list changed, a block's or a profile's: drawn again, saved
  const changed = (key: string, focus: string) => {
    const err = form.querySelector(key.startsWith("m:") ? `.block[data-company="${key.slice(2)}"] > .err` : ".profiles .err");
    if (err !== null) {
      err.textContent = "";
    }
    if (key.startsWith("m:")) {
      SET.bad.delete("models");
      blocks_draw(focus);
      profs_draw();
    } else {
      profs_draw(focus);
    }
    picks();
    RENEW.dirty.add(form);
    settings_soon();
  };
  const list_of = (key: string): string[] => (key.startsWith("m:") ? blocks.get(key.slice(2) as Company) ?? [] : profs[Number(key.slice(2))]?.[1] ?? []);
  const at = (key: string, j: number) => `[data-l="${CSS.escape(key)}"]` + (j < 0 ? "" : `[data-j="${j}"]`);
  const renamed = (was: string, now: string) => {
    for (const key of Html.PICKS) {
      const value = form.querySelector<HTMLInputElement>(`input[name="${key}"]`);
      if (value !== null && was.trim() !== "" && now !== "" && value.value === was.trim()) {
        value.value = now;
      }
    }
  };
  form.onclick = (ev) => {
    const b = (ev.target as HTMLElement).closest<HTMLButtonElement>("button");
    const [i, j, key] = [Number(b?.dataset.i), Number(b?.dataset.j), b?.dataset.l ?? ""];
    if (b?.classList.contains("pnew")) {
      profs.push(["", []]);
      changed("p:" + (profs.length - 1), `.pname[data-i="${profs.length - 1}"]`);
    } else if (b?.classList.contains("pdel")) {
      profs.splice(i, 1);
      changed("p:" + i, ".pnew");
    } else if (b?.classList.contains("out")) {
      list_of(key).splice(j, 1);
      changed(key, ".madd" + at(key, -1));
    } else if (b?.classList.contains("reset")) {
      const el = must(b.closest<HTMLElement>(".set"), "the reset's setting");
      for (const k of (el.dataset.key ?? "").split(" ")) {
        el.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(`:is(input:not([type=checkbox]), textarea)[name="${k}"]`).forEach((f) => (f.value = rows.get(k)?.def ?? ""));
        unset.add(k);
      }
      picks();
      b.hidden = true;
      settings_soon();
    }
  };
  // an Add model field takes a model it offers, on Enter or once picked
  const add = (field: HTMLInputElement, typed: boolean) => {
    const key = field.dataset.l ?? "";
    const offers = [...(field.list?.options ?? [])].map((o) => o.value);
    const value = field.value.trim();
    if (value === "") {
      return;
    }
    if (!offers.includes(value)) {
      if (typed) {
        const err = form.querySelector(key.startsWith("m:") ? `.block[data-company="${key.slice(2)}"] > .err` : ".profiles .err");
        if (err !== null) {
          err.textContent = value + " isn't a model this list offers: pick one it suggests.";
        }
      }
      return;
    }
    list_of(key).push(value);
    changed(key, ".madd" + at(key, -1));
  };
  form.addEventListener("keydown", (ev) => {
    const field = (ev.target as HTMLElement).closest<HTMLInputElement>("input.madd");
    if (field !== null && ev.key === "Enter") {
      ev.preventDefault();
      add(field, true);
      return;
    }
    const grip = (ev.target as HTMLElement).closest<HTMLButtonElement>(".grip");
    if (grip === null || (ev.key !== "ArrowUp" && ev.key !== "ArrowDown")) {
      return;
    }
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
    const field = (ev.target as HTMLElement).closest<HTMLInputElement>("input.madd");
    // a datalist's pick comes as an input of its whole value
    if (field !== null && (!(ev instanceof InputEvent) || ev.inputType === "insertReplacementText")) {
      add(field, false);
    }
    const name = (ev.target as HTMLElement).closest<HTMLInputElement>("input.pname");
    if (name !== null) {
      const i = Number(name.dataset.i);
      renamed(profs[i][0], name.value.trim());
      profs[i][0] = name.value;
    }
  });
  form.addEventListener("pointerdown", (ev) => {
    const grip = (ev.target as HTMLElement).closest<HTMLButtonElement>(".grip");
    if (grip === null || ev.button !== 0) {
      return;
    }
    ev.preventDefault();
    const li = must(grip.closest("li"), "the grip's row");
    const ol = must(li.parentElement, "the grip's list");
    const [key, from] = [grip.dataset.l ?? "", Number(grip.dataset.j)];
    li.classList.add("drag");
    const move = (e: PointerEvent) => {
      const below = [...ol.children].find((c) => c !== li && e.clientY < c.getBoundingClientRect().top + c.getBoundingClientRect().height / 2);
      if (below !== li.nextElementSibling || below === undefined) {
        ol.insertBefore(li, below ?? null);
      }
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
  SET.blocks = blocks;
  blocks_draw();
  profs_draw();
  picks();
}

async function settings_save(form: HTMLFormElement, unset: Set<string>, listed: (key: string) => string[], profs: Array<[string, string[]]>): Promise<void> {
  const page = SET.page;
  if (page === null || !form.isConnected) {
    return;
  }
  const set: Record<string, string | null> = {};
  const keys: Record<string, string | null> = {};
  const sent = settings_fields(form);
  for (const r of page.settings) {
    if ((r.key !== "models" && form.querySelector(`[name="${r.key}"]`) === null) || SET.bad.has(r.key)) {
      continue;
    }
    const field = form.querySelector<HTMLInputElement | HTMLTextAreaElement>(`:is(input, textarea)[name="${r.key}"]`);
    const flag = field instanceof HTMLInputElement && field.type === "checkbox" ? (field.checked ? "on" : "off") : null;
    const now = r.key === "models" ? listed(r.key).join(",") : r.key === "vendors" ? Html.list_changed(Html.list(r.value), listed(r.key))?.join(",") ?? r.value : flag ?? field?.value.trim() ?? r.value;
    if (unset.has(r.key)) {
      set[r.key] = null;
    } else if (now !== (r.key === "models" ? Html.list(r.value).join(",") : r.value)) {
      set[r.key] = now;
    }
  }
  for (const k of page.keys) {
    const typed = form.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="key.${k.name}"]`)?.value.trim() ?? "";
    if (SET.bad.has("key." + k.name)) {
      continue;
    } else if (unset.has("key." + k.name)) {
      keys[k.name] = null;
    } else if (typed !== "") {
      keys[k.name] = typed;
    }
  }
  form.querySelectorAll(".set").forEach((s) => {
    const err = s.querySelector(".err");
    if (err !== null && !(s instanceof HTMLElement && (s.dataset.key ?? "").split(" ").some((k) => SET.bad.has(k)))) {
      err.textContent = "";
    }
  });
  // a profile still being made (no name or no model yet) waits
  let profiles: Record<string, string[]> | undefined;
  let held = false;
  if (page.profiles != null) {
    const now = profs.map(([name, list]): [string, string[]] => [name.trim(), list]);
    const all = now.map(([name]) => name);
    const making = all.includes("") || now.some(([, list]) => list.length === 0);
    const twice = all.some((name, k) => name !== "" && all.indexOf(name) !== k);
    if (twice) {
      must(find(form, ".profiles", HTMLElement).querySelector(".err"), "the profiles' err").textContent = "Two profiles have the same name.";
    }
    const was = JSON.stringify(page.profiles);
    profiles = making || twice || JSON.stringify(Object.fromEntries(now)) === was ? undefined : Object.fromEntries(now);
    held = making || twice;
  }
  const many = Object.keys(set).length + Object.keys(keys).length + (profiles === undefined ? 0 : 1);
  if (many === 0) {
    if (SET.queued === 0 && SET.bad.size === 0 && !held) {
      RENEW.dirty.delete(form);
    }
    return;
  }
  RENEW.saving++;
  const out = await View.post("/api/settings", { version: page.version, set, keys, ...(profiles === undefined ? {} : { profiles }) }).finally(() => RENEW.saving--);
  // the user went to another page meanwhile: nothing here to draw
  if (!form.isConnected) {
    return;
  }
  if (!out.ok) {
    const key = out.key === undefined ? null : text_of(out.key, "null");
    const at = key === null ? null : form.querySelector<HTMLElement>(`.set[data-key~="${CSS.escape(key)}"]`);
    if (key === null || at === null) {
      toast(text_of(out.error, "Could not save."));
      return;
    }
    must(at.querySelector(".err"), "the setting's err").textContent = text_of(out.error, "Could not save.");
    // the others go on without it
    SET.bad.set(key, text_of(out.error, "Could not save."));
    if (many > 1) {
      settings_soon();
    }
    return;
  }
  const done = out as Page & { saved: string[] };
  SET.page = done;
  unset.clear();
  if (SET.queued === 0) {
    // what changed since this save was sent, a refused setting and a
    // profile still being made stay as the user left them
    const now = settings_fields(form);
    const bad = (k: string) => [...SET.bad.keys()].some((b) => k === b || k.startsWith(b + "="));
    const fields = new Map([...now].filter(([k, x]) => x !== sent.get(k) || bad(k)));
    if (SET.bad.size === 0 && !held) {
      RENEW.dirty.delete(form);
    }
    settings_redraw(done, { fields, profs: held ? profs : null, blocks: SET.blocks ?? undefined });
  }
  draw(false);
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
  draw(false);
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
  const quiet = P.rec === null && UPS.size === 0 && v.out.length === 0 && !$("#import").matches(":popover-open") && !Viewer.viewer_on();
  const typing = !DESK.matches && Box.box_focused() && !hidden;
  const editing = page && document.activeElement !== null && $("#account").contains(document.activeElement) && document.activeElement.matches("input, textarea, select");
  return quiet && !typing && (!page || (!editing && RENEW.dirty.size === 0 && RENEW.saving === 0));
}

async function renew(hidden = false): Promise<void> {
  const [was, n] = (sessionStorage.getItem(kept("build")) ?? "").split(" ");
  const tries = was === v.build ? Number(n) : 0;
  const store = isSecureContext && "caches" in window ? window.caches : null;
  const keys = (await store?.keys().catch(() => [])) ?? [];
  await Promise.all(store === null ? [] : keys.filter((k) => k.startsWith("ki-shell")).map((k) => store.delete(k)));
  if (tries > 0) {
    await Promise.all(["/", "/app.js", "/style.css", "/sw.js"].map((path) => fetch(path, { cache: "reload" }).catch(() => null)));
  }
  if (!RENEW.due || !renew_free(hidden)) {
    RENEW.going = false;
    return;
  }
  const chat = !$("#log").hidden;
  const at = chat && !SCROLL.end ? anchor() : null;
  const back: Back = { at: at === null ? null : { a: at.a, top: at.top }, y: chat ? null : scrollY, away: SCROLL.away, caret: Box.box_caret(), focus: Box.box_focused() };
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
