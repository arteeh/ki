import type * as View from "../../View.ts";
import * as Html from "./Html.ts";

const ROW_H = [60, 48, 42, 38];
const ROWS_PAD = 24;
const OVERRIDES_KEY = "ki.tree.overrides";
const TOUCH_MOVE_PX = 8;
const BUSY_PERIOD_MS = 3000;
const MOVE_HOLD_MS = 5000;
const BUSY_SEL = ".pic-wrap.busy, .mini.busy, .more-count.busy";

type PendingMove = {
  id        : string;
  parent_id : string | null;
  index     : number;
  settled   : boolean;
  timer     : ReturnType<typeof setTimeout> | null;
};

type DropTarget =
  | { kind: "into"; parent_id: string }
  | { kind: "first_child"; parent_id: string }
  | { kind: "before"; ref_id: string; parent_id: string | null }
  | { kind: "after"; ref_id: string; parent_id: string | null }
  | { kind: "root_end"; parent_id: null };

type DragState = {
  id           : string;
  pointer_id   : number;
  pointer_type : string;
  start_x      : number;
  start_y      : number;
  active_x     : number;
  active_y     : number;
  x            : number;
  y            : number;
  offset_x     : number;
  offset_y     : number;
  active       : boolean;
  moved        : boolean;
  ghost        : HTMLElement | null;
  target       : DropTarget | null;
  hold_timer   : ReturnType<typeof setTimeout> | null;
  spring_timer : ReturnType<typeof setTimeout> | null;
  spring_id    : string | null;
};

type OnMove = (id: string, parent: string | null, index: number) => Promise<boolean>;

let rows_el: HTMLElement | null = null;
let rows_inner_el: HTMLElement | null = null;
let drop_line_el: HTMLElement | null = null;
let on_move: OnMove = () => Promise.resolve(true);

let active_agents: View.Mate[] = [];
let last_server_team: View.Mate[] = [];
let pending_moves: PendingMove[] = [];
let move_chain: Promise<void> = Promise.resolve();
let selected_id: string | null = null;
let overrides = new Map<string, boolean>();
let auto_expanded = new Set<string>();
let last_struct_key = "";
let last_render_key = "";
let drag: DragState | null = null;
let pending_draw: { team: View.Mate[]; here: string | null } | null = null;
let suppress_click_until = 0;
let was_visible = false;

export function busy_phase_delay(phase_ms = performance.now() % BUSY_PERIOD_MS): string {
  return "-" + phase_ms.toFixed(1) + "ms";
}

function sync_spinner(el: HTMLElement, phase_ms = performance.now() % BUSY_PERIOD_MS): void {
  el.style.setProperty("--spin-delay", busy_phase_delay(phase_ms));
}

function sync_spinners_in(container: HTMLElement): void {
  const phase_ms = performance.now() % BUSY_PERIOD_MS;
  for (const el of container.querySelectorAll<HTMLElement>(BUSY_SEL)) {
    sync_spinner(el, phase_ms);
  }
}

function resync_spinners(container: HTMLElement): void {
  const busy = [...container.querySelectorAll<HTMLElement>(BUSY_SEL)];
  if (busy.length === 0) {
    return;
  }
  container.classList.add("spin-reset");
  void container.offsetWidth;
  const phase_ms = performance.now() % BUSY_PERIOD_MS;
  for (const el of busy) {
    sync_spinner(el, phase_ms);
  }
  container.classList.remove("spin-reset");
}

function set_busy_state(el: HTMLElement, busy: boolean): void {
  const was = el.classList.contains("busy");
  el.classList.toggle("busy", busy);
  if (busy && !was) {
    sync_spinner(el);
  } else if (!busy && was) {
    el.style.removeProperty("--spin-delay");
  }
}

function load_overrides(): void {
  try {
    const raw = localStorage.getItem(OVERRIDES_KEY);
    if (raw === null) {
      return;
    }
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      overrides = new Map(Object.entries(parsed as Record<string, unknown>).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"));
    }
  } catch {}
}

function save_overrides(): void {
  try {
    if (overrides.size === 0) {
      localStorage.removeItem(OVERRIDES_KEY);
    } else {
      localStorage.setItem(OVERRIDES_KEY, JSON.stringify(Object.fromEntries(overrides)));
    }
  } catch {}
}

function by_id(id: string | null): View.Mate | undefined {
  return id === null ? undefined : active_agents.find((a) => a.id === id);
}

function kids_in(list: View.Mate[], parent_id: string | null): View.Mate[] {
  return list
    .filter((a) => a.parent === parent_id)
    .sort((a, b) => a.ord - b.ord || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function kids_of(parent_id: string | null): View.Mate[] {
  return kids_in(active_agents, parent_id);
}

function depth_of(id: string): number {
  let d = 0;
  const seen = new Set<string>([id]);
  let cur = by_id(id);
  while (cur !== undefined && cur.parent !== null && !seen.has(cur.parent)) {
    seen.add(cur.parent);
    d++;
    cur = by_id(cur.parent);
  }
  return d;
}

function is_descendant(node_id: string, maybe_ancestor_id: string): boolean {
  const seen = new Set<string>([node_id]);
  let cur = by_id(node_id);
  while (cur !== undefined && cur.parent !== null && !seen.has(cur.parent)) {
    if (cur.parent === maybe_ancestor_id) {
      return true;
    }
    seen.add(cur.parent);
    cur = by_id(cur.parent);
  }
  return false;
}

function subtree_stats(id: string): { busy: boolean; unread: number } {
  let busy = false;
  let unread = 0;
  const stack = [...kids_of(id)];
  const seen = new Set<string>([id]);
  while (stack.length > 0) {
    const a = stack.pop() as View.Mate;
    if (seen.has(a.id)) {
      continue;
    }
    seen.add(a.id);
    if (a.busy) {
      busy = true;
    }
    unread += a.unread;
    stack.push(...kids_of(a.id));
  }
  return { busy, unread };
}

function forced_open_height(id: string, depth: number, seen: Set<string>): number {
  const kids = kids_of(id);
  if (kids.length === 0 || seen.has(id)) {
    return 0;
  }
  seen.add(id);
  const child_h = ROW_H[Math.min(depth + 1, ROW_H.length - 1)];
  let total = kids.length * child_h;
  for (const k of kids) {
    if (overrides.get(k.id) === true) {
      total += forced_open_height(k.id, depth + 1, seen);
    }
  }
  return total;
}

function compute_auto_expanded(avail_height: number): Set<string> {
  const open = new Set<string>();
  const roots = kids_of(null);
  if (roots.length === 0) {
    return open;
  }
  const counted = new Set<string>();
  let used = roots.length * ROW_H[0];
  for (const r of roots) {
    if (overrides.get(r.id) === true) {
      used += forced_open_height(r.id, 0, counted);
    }
  }
  const queue = roots.map((r) => ({ id: r.id, depth: 0 }));
  while (queue.length > 0) {
    const item = queue.shift() as { id: string; depth: number };
    const kids = kids_of(item.id);
    if (kids.length === 0) {
      continue;
    }
    const ov = overrides.get(item.id);
    if (ov === false) {
      continue;
    }
    if (ov === true) {
      if (!counted.has(item.id)) {
        used += forced_open_height(item.id, item.depth, counted);
      }
      for (const k of kids) {
        queue.push({ id: k.id, depth: item.depth + 1 });
      }
      continue;
    }
    const probe = new Set(counted);
    const need = forced_open_height(item.id, item.depth, probe);
    if (used + need <= avail_height) {
      open.add(item.id);
      used += need;
      probe.forEach((pid) => counted.add(pid));
      for (const k of kids) {
        queue.push({ id: k.id, depth: item.depth + 1 });
      }
    }
  }
  return open;
}

function is_expanded(id: string): boolean {
  const ov = overrides.get(id);
  return ov !== undefined ? ov : auto_expanded.has(id);
}

function toggle_node(id: string): void {
  const next_open = !is_expanded(id);
  overrides.delete(id);
  const avail = rows_el === null ? 0 : Math.max(0, rows_el.clientHeight - ROWS_PAD);
  const auto_without = avail > 0 ? compute_auto_expanded(avail) : auto_expanded;
  if (auto_without.has(id) !== next_open) {
    overrides.set(id, next_open);
  }
  save_overrides();
  last_render_key = "";
  render(true);
}

function depth_class(depth: number): string {
  return depth === 0 ? "" : depth === 1 ? "d1" : depth === 2 ? "d2" : "d3";
}

function mini_face_html(picture: string): string {
  if (picture === "logo") {
    return `<span class="pic logo"><i class="mark"></i></span>`;
  }
  const src = Html.face_src(picture);
  return src === "" ? `<span class="pic"></span>` : `<img src="${Html.esc(src)}" alt="" draggable="false">`;
}

function sync_pic_wrap(pic_wrap: HTMLElement, a: View.Mate): void {
  set_busy_state(pic_wrap, a.busy);
  if (pic_wrap.dataset.pic !== a.picture) {
    pic_wrap.dataset.pic = a.picture;
    pic_wrap.innerHTML = Html.face_html(a.picture);
    const img = pic_wrap.querySelector("img");
    if (img !== null) {
      img.draggable = false;
    }
  }
}

function sync_mini(m: HTMLElement, kid: View.Mate): void {
  const k_busy = kid.busy || subtree_stats(kid.id).busy;
  set_busy_state(m, k_busy);
  if (m.dataset.pic !== kid.picture) {
    m.dataset.pic = kid.picture;
    m.innerHTML = mini_face_html(kid.picture);
  }
}

function sync_pill(end: HTMLElement, a: View.Mate, is_open: boolean, unread_sub: number): void {
  const pill_want = a.unread > 0
    ? { cls: "pill", text: String(a.unread) }
    : !is_open && unread_sub > 0
      ? { cls: "pill soft", text: String(unread_sub) }
      : null;
  const pill = end.querySelector<HTMLElement>(":scope > .pill");
  if (pill_want === null) {
    pill?.remove();
  } else if (pill !== null) {
    if (pill.className !== pill_want.cls) {
      pill.className = pill_want.cls;
    }
    if (pill.textContent !== pill_want.text) {
      pill.textContent = pill_want.text;
    }
  } else {
    const made = document.createElement("span");
    made.className = pill_want.cls;
    made.textContent = pill_want.text;
    end.prepend(made);
  }
}

function sync_cluster(btn: HTMLElement, a: View.Mate, kids: View.Mate[], is_open: boolean, busy_sub: boolean): void {
  btn.classList.toggle("open", is_open);
  btn.classList.toggle("busy-inside", !is_open && busy_sub);
  btn.setAttribute("aria-expanded", String(is_open));
  btn.setAttribute("aria-label", is_open ? "Collapse " + a.name : "Expand " + a.name);
  if (!is_open) {
    const minis = btn.querySelectorAll<HTMLElement>(":scope > .minis > .mini");
    for (let k = 0; k < Math.min(3, kids.length); k++) {
      sync_mini(minis[k], kids[k]);
    }
    const more = btn.querySelector<HTMLElement>(":scope > .more-count");
    if (more !== null) {
      const overflow_busy = kids.slice(3).some((k) => k.busy || subtree_stats(k.id).busy);
      set_busy_state(more, overflow_busy);
      const txt = "+" + (kids.length - 3);
      if (more.textContent !== txt) {
        more.textContent = txt;
      }
    }
  }
}

function sync_row(row: HTMLElement, a: View.Mate, kids: View.Mate[], is_open: boolean, stats: { busy: boolean; unread: number }): void {
  if (a.id === selected_id) {
    row.setAttribute("aria-current", "page");
  } else {
    row.removeAttribute("aria-current");
  }
  const pic_wrap = row.querySelector<HTMLElement>(":scope > .pic-wrap");
  if (pic_wrap !== null) {
    sync_pic_wrap(pic_wrap, a);
  }
  const name_row = row.querySelector<HTMLElement>(":scope > .text > .name-row");
  if (name_row !== null) {
    const b = name_row.querySelector<HTMLElement>(":scope > b");
    if (b !== null && b.textContent !== a.name) {
      b.textContent = a.name;
    }
    const pill = name_row.querySelector<HTMLElement>(":scope > .temp-pill");
    if (a.temp) {
      if (pill === null) {
        const made = document.createElement("span");
        made.className = "temp-pill";
        made.textContent = "temp";
        name_row.appendChild(made);
      }
    } else {
      pill?.remove();
    }
  }
  const sm = row.querySelector<HTMLElement>(":scope > .text > small");
  if (sm !== null && sm.textContent !== a.last) {
    sm.textContent = a.last;
  }
  const end = row.querySelector<HTMLElement>(":scope > .end");
  if (end !== null) {
    sync_pill(end, a, is_open, stats.unread);
    const btn = end.querySelector<HTMLElement>(":scope > .cluster");
    if (btn !== null) {
      sync_cluster(btn, a, kids, is_open, stats.busy);
    }
  }
}

function render_node(a: View.Mate, depth: number): HTMLElement {
  const kids = kids_of(a.id);
  const is_open = kids.length > 0 && is_expanded(a.id);
  const stats = kids.length > 0 ? subtree_stats(a.id) : { busy: false, unread: 0 };

  const node_el = document.createElement("div");
  node_el.className = "node";
  node_el.dataset.id = a.id;
  node_el.dataset.depth = String(depth);

  const row = document.createElement("a");
  row.className = ("mate " + depth_class(depth)).trim();
  row.href = "/a/" + a.id;
  row.dataset.go = "/a/" + a.id;
  row.dataset.id = a.id;
  row.dataset.depth = String(depth);
  row.draggable = false;

  const pic_wrap = document.createElement("span");
  pic_wrap.className = "pic-wrap";

  const text = document.createElement("span");
  text.className = "text";
  const name_row = document.createElement("span");
  name_row.className = "name-row";
  name_row.append(document.createElement("b"));
  text.append(name_row, document.createElement("small"));

  const end = document.createElement("span");
  end.className = "end";

  if (kids.length > 0) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cluster";
    if (!is_open) {
      const minis = document.createElement("span");
      minis.className = "minis";
      for (let k = 0; k < Math.min(3, kids.length); k++) {
        const m = document.createElement("span");
        m.className = "mini";
        minis.appendChild(m);
      }
      btn.appendChild(minis);
      if (kids.length > 3) {
        const more = document.createElement("span");
        more.className = "more-count";
        btn.appendChild(more);
      }
    }
    btn.insertAdjacentHTML("beforeend", `<svg class="chev" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>`);
    btn.addEventListener("pointerdown", (e) => e.stopPropagation());
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggle_node(a.id);
    });
    end.appendChild(btn);
  }

  row.append(pic_wrap, text, end);
  sync_row(row, a, kids, is_open, stats);
  node_el.appendChild(row);

  if (is_open) {
    const kids_el = document.createElement("div");
    kids_el.className = ("kids " + depth_class(depth + 1)).trim();

    const stem = document.createElement("button");
    stem.type = "button";
    stem.className = "stem";
    stem.setAttribute("aria-label", "Collapse " + a.name);
    stem.addEventListener("pointerdown", (e) => e.stopPropagation());
    stem.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggle_node(a.id);
    });
    kids_el.appendChild(stem);

    for (const k of kids) {
      kids_el.appendChild(render_node(k, depth + 1));
    }
    node_el.appendChild(kids_el);
  }

  return node_el;
}

function list_sync_margin(): void {
  if (rows_el === null) {
    return;
  }
  const gutter = Math.max(0, Math.round((rows_el.offsetWidth - rows_el.clientWidth) / 2));
  const side_pad = Math.max(2, 12 - gutter);
  rows_el.style.setProperty("--side-pad", side_pad + "px");
}

function tree_matches(container: HTMLElement, list: View.Mate[], depth: number): boolean {
  const nodes = [...container.children].filter((el): el is HTMLElement => el instanceof HTMLElement && el.classList.contains("node"));
  if (nodes.length !== list.length) {
    return false;
  }
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    const node_el = nodes[i];
    if (node_el.dataset.id !== a.id || node_el.dataset.depth !== String(depth)) {
      return false;
    }
    const kids = kids_of(a.id);
    const is_open = kids.length > 0 && is_expanded(a.id);
    const kids_el = node_el.querySelector<HTMLElement>(":scope > .kids");
    if (is_open !== (kids_el !== null)) {
      return false;
    }
    const end = node_el.querySelector<HTMLElement>(":scope > .mate > .end");
    const cluster = end?.querySelector<HTMLElement>(":scope > .cluster") ?? null;
    if ((kids.length > 0) !== (cluster !== null)) {
      return false;
    }
    if (kids.length > 0 && !is_open && cluster !== null) {
      const minis = cluster.querySelectorAll<HTMLElement>(":scope > .minis > .mini");
      if (minis.length !== Math.min(3, kids.length)) {
        return false;
      }
      const more = cluster.querySelector<HTMLElement>(":scope > .more-count");
      if ((kids.length > 3) !== (more !== null)) {
        return false;
      }
    }
    if (is_open && kids_el !== null && !tree_matches(kids_el, kids, depth + 1)) {
      return false;
    }
  }
  return true;
}

function reconcile_nodes(container: HTMLElement, list: View.Mate[], depth: number): void {
  const nodes = [...container.children].filter((el): el is HTMLElement => el instanceof HTMLElement && el.classList.contains("node"));
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    const node_el = nodes[i];
    const kids = kids_of(a.id);
    const is_open = kids.length > 0 && is_expanded(a.id);
    const stats = kids.length > 0 ? subtree_stats(a.id) : { busy: false, unread: 0 };

    const row = node_el.querySelector<HTMLElement>(":scope > .mate");
    if (row !== null) {
      sync_row(row, a, kids, is_open, stats);
    }
    if (is_open) {
      const kids_el = node_el.querySelector<HTMLElement>(":scope > .kids");
      if (kids_el !== null) {
        const stem = kids_el.querySelector<HTMLElement>(":scope > .stem");
        if (stem !== null) {
          stem.setAttribute("aria-label", "Collapse " + a.name);
        }
        reconcile_nodes(kids_el, kids, depth + 1);
      }
    }
  }
}

function reconcile_in_place(): boolean {
  if (rows_inner_el === null) {
    return false;
  }
  const roots = kids_of(null);
  if (!tree_matches(rows_inner_el, roots, 0)) {
    return false;
  }
  reconcile_nodes(rows_inner_el, roots, 0);
  return true;
}

function render(recalc_auto: boolean): void {
  if (rows_el === null || rows_inner_el === null || drop_line_el === null) {
    return;
  }
  if (recalc_auto) {
    const avail = Math.max(0, rows_el.clientHeight - ROWS_PAD);
    if (avail > 0) {
      auto_expanded = compute_auto_expanded(avail);
    }
  }
  const focused = document.activeElement instanceof HTMLElement && rows_el.contains(document.activeElement)
    ? document.activeElement.closest<HTMLElement>("[data-go]")?.dataset.go
    : undefined;
  const prev_scroll = rows_el.scrollTop;
  const frag = document.createDocumentFragment();
  for (const root of kids_of(null)) {
    frag.appendChild(render_node(root, 0));
  }
  rows_inner_el.replaceChildren(frag, drop_line_el);
  rows_el.scrollTop = prev_scroll;
  if (focused !== undefined) {
    const again = [...rows_el.querySelectorAll<HTMLElement>("[data-go]")].find((el) => el.dataset.go === focused);
    if (again !== undefined && document.activeElement !== again) {
      again.focus({ preventScroll: true });
    }
  }
}

function clear_drop_visuals(): void {
  if (drop_line_el !== null) {
    drop_line_el.style.display = "none";
  }
  rows_el?.querySelectorAll(".mate.drop-into").forEach((el) => el.classList.remove("drop-into"));
  rows_el?.querySelectorAll(".node.is-dragging").forEach((el) => el.classList.remove("is-dragging"));
}

function cancel_spring(): void {
  if (drag !== null && drag.spring_timer !== null) {
    clearTimeout(drag.spring_timer);
    drag.spring_timer = null;
    drag.spring_id = null;
  }
}

function indent_px(depth: number): number {
  const narrow = (rows_el?.parentElement?.clientWidth ?? 999) <= 260;
  return (narrow ? [2, 18, 32, 45] : [2, 36, 64, 88])[Math.min(depth, 3)];
}

function ancestor_at_depth(id: string, target_depth: number): View.Mate | undefined {
  let cur = by_id(id);
  let d = depth_of(id);
  while (cur !== undefined && d > target_depth) {
    cur = by_id(cur.parent);
    d--;
  }
  return cur;
}

function outdent_depth(local_x: number, ref_depth: number): number {
  if (ref_depth <= 0) {
    return 0;
  }
  let d = ref_depth;
  while (d > 0 && local_x < indent_px(d) - 4) {
    d--;
  }
  return d;
}

function show_line(y: number, depth: number): void {
  if (drop_line_el === null) {
    return;
  }
  drop_line_el.style.top = y + "px";
  drop_line_el.style.left = indent_px(depth) + "px";
  drop_line_el.style.right = "2px";
  drop_line_el.style.display = "block";
}

function begin_drag(): void {
  if (drag === null || drag.active || rows_el === null) {
    return;
  }
  const node_el = rows_el.querySelector<HTMLElement>(`.node[data-id="${CSS.escape(drag.id)}"]`);
  const row_el = node_el?.querySelector<HTMLElement>(":scope > .mate") ?? null;
  if (node_el === null || row_el === null) {
    cleanup_drag(false);
    return;
  }
  drag.active = true;
  drag.active_x = drag.x;
  drag.active_y = drag.y;
  drag.moved = drag.pointer_type === "mouse";
  drag.target = null;
  rows_el.classList.add("dragging");

  const rect = row_el.getBoundingClientRect();
  drag.offset_x = drag.x - rect.left;
  drag.offset_y = drag.y - rect.top;

  const ghost = row_el.cloneNode(true) as HTMLElement;
  ghost.className = row_el.className + " ghost" + (kids_of(drag.id).length > 0 ? " has-team" : "");
  ghost.style.width = rect.width + "px";
  ghost.style.left = rect.left + "px";
  ghost.style.top = rect.top + "px";
  sync_spinners_in(ghost);
  document.body.appendChild(ghost);
  drag.ghost = ghost;

  node_el.classList.add("is-dragging");
  try {
    rows_el.setPointerCapture(drag.pointer_id);
  } catch {}
  if (drag.moved) {
    update_drop_target(drag.x, drag.y);
  }
}

function update_drop_target(client_x: number, client_y: number): void {
  if (drag === null || !drag.active || rows_el === null || rows_inner_el === null || drop_line_el === null) {
    return;
  }
  if (drag.ghost !== null) {
    drag.ghost.style.left = (client_x - drag.offset_x) + "px";
    drag.ghost.style.top = (client_y - drag.offset_y) + "px";
  }

  const inner_rect = rows_inner_el.getBoundingClientRect();
  const local_x = client_x - inner_rect.left;

  const all_rows: Array<{ el: HTMLElement; r: DOMRect }> = [];
  const candidates: Array<{ el: HTMLElement; id: string; depth: number; r: DOMRect }> = [];
  for (const el of rows_el.querySelectorAll<HTMLElement>(".mate")) {
    const id = el.dataset.id ?? "";
    const r = el.getBoundingClientRect();
    all_rows.push({ el, r });
    if (id === "" || id === drag.id || is_descendant(id, drag.id)) {
      continue;
    }
    candidates.push({ el, id, depth: Number(el.dataset.depth ?? 0), r });
  }

  const row_index = new Map<HTMLElement, number>();
  all_rows.forEach((row, i) => row_index.set(row.el, i));
  const seam_above = (el: HTMLElement): number => {
    const idx = row_index.get(el);
    if (idx === undefined) {
      return el.getBoundingClientRect().top - inner_rect.top;
    }
    return idx > 0
      ? (all_rows[idx - 1].r.bottom + all_rows[idx].r.top) / 2 - inner_rect.top
      : all_rows[0].r.top - inner_rect.top;
  };
  const seam_below = (el: HTMLElement): number => {
    const idx = row_index.get(el);
    if (idx === undefined) {
      return el.getBoundingClientRect().bottom - inner_rect.top;
    }
    return idx + 1 < all_rows.length
      ? (all_rows[idx].r.bottom + all_rows[idx + 1].r.top) / 2 - inner_rect.top
      : all_rows[idx].r.bottom - inner_rect.top;
  };
  const seam_before_node = (node_id: string, fallback: HTMLElement): number => {
    const row = rows_el?.querySelector<HTMLElement>(`.node[data-id="${CSS.escape(node_id)}"] > .mate`) ?? null;
    return seam_above(row ?? fallback);
  };
  const seam_after_node = (node_id: string, fallback: HTMLElement): number => {
    const node = rows_el?.querySelector<HTMLElement>(`.node[data-id="${CSS.escape(node_id)}"]`) ?? null;
    const mates = node?.querySelectorAll<HTMLElement>(".mate");
    const tail = mates !== undefined && mates.length > 0 ? mates[mates.length - 1] : fallback;
    return seam_below(tail);
  };

  rows_el.querySelectorAll(".mate.drop-into").forEach((el) => el.classList.remove("drop-into"));
  drop_line_el.style.display = "none";

  if (candidates.length === 0) {
    drag.target = { kind: "root_end", parent_id: null };
    return;
  }

  const first = candidates[0];
  if (client_y < first.r.top + 4) {
    cancel_spring();
    drag.target = { kind: "before", ref_id: first.id, parent_id: null };
    show_line(seam_above(first.el), 0);
    return;
  }

  const last = candidates[candidates.length - 1];
  if (client_y > last.r.bottom + 4) {
    cancel_spring();
    const target_depth = outdent_depth(local_x, last.depth);
    if (target_depth < last.depth) {
      const anc = ancestor_at_depth(last.id, target_depth);
      if (anc !== undefined) {
        drag.target = { kind: "after", ref_id: anc.id, parent_id: anc.parent };
        show_line(seam_after_node(anc.id, last.el), target_depth);
        return;
      }
    }
    drag.target = { kind: "root_end", parent_id: null };
    show_line(seam_below(last.el), 0);
    return;
  }

  let hit = candidates[0];
  let best_dist = Infinity;
  for (const c of candidates) {
    if (client_y >= c.r.top && client_y <= c.r.bottom) {
      hit = c;
      break;
    }
    const mid = (c.r.top + c.r.bottom) / 2;
    const d = Math.abs(client_y - mid);
    if (d < best_dist) {
      best_dist = d;
      hit = c;
    }
  }

  const ref_id = hit.id;
  const ref = by_id(ref_id);
  if (ref === undefined) {
    return;
  }
  const ref_depth = hit.depth;
  const frac = (client_y - hit.r.top) / Math.max(1, hit.r.height);
  const out_depth = outdent_depth(local_x, ref_depth);
  const pulled_out = out_depth < ref_depth;

  if (!pulled_out && frac >= 0.22 && frac <= 0.78) {
    hit.el.classList.add("drop-into");
    drag.target = { kind: "into", parent_id: ref_id };
    if (kids_of(ref_id).length > 0 && !is_expanded(ref_id)) {
      if (drag.spring_id !== ref_id) {
        cancel_spring();
        drag.spring_id = ref_id;
        const active_drag = drag;
        drag.spring_timer = setTimeout(() => {
          if (drag !== active_drag) {
            return;
          }
          overrides.set(ref_id, true);
          save_overrides();
          render(false);
          const n = rows_el?.querySelector<HTMLElement>(`.node[data-id="${CSS.escape(active_drag.id)}"]`);
          n?.classList.add("is-dragging");
          update_drop_target(active_drag.x, active_drag.y);
        }, 500);
      }
    } else {
      cancel_spring();
    }
    return;
  }

  cancel_spring();

  if (frac < 0.22) {
    if (pulled_out) {
      const anc = ancestor_at_depth(ref_id, out_depth);
      if (anc !== undefined) {
        drag.target = { kind: "before", ref_id: anc.id, parent_id: anc.parent };
        show_line(seam_before_node(anc.id, hit.el), out_depth);
        return;
      }
    }
    drag.target = { kind: "before", ref_id, parent_id: ref.parent };
    show_line(seam_above(hit.el), ref_depth);
    return;
  }

  const ref_open = is_expanded(ref_id) && kids_of(ref_id).length > 0;
  if (ref_open && !pulled_out) {
    drag.target = { kind: "first_child", parent_id: ref_id };
    show_line(seam_below(hit.el), ref_depth + 1);
  } else if (pulled_out) {
    const anc = ancestor_at_depth(ref_id, out_depth);
    if (anc !== undefined) {
      drag.target = { kind: "after", ref_id: anc.id, parent_id: anc.parent };
      show_line(seam_after_node(anc.id, hit.el), out_depth);
      return;
    }
  } else {
    drag.target = { kind: "after", ref_id, parent_id: ref.parent };
    show_line(seam_below(hit.el), ref_depth);
  }
}

function struct_of(list: View.Mate[]): string {
  return list.map((m) => m.id + ":" + (m.parent ?? "") + ":" + m.ord).join("|");
}

function apply_move_in(list: View.Mate[], item_id: string, parent_id: string | null, index: number): void {
  const item = list.find((a) => a.id === item_id);
  if (item === undefined) {
    return;
  }
  if (parent_id !== null) {
    if (parent_id === item.id || list.find((a) => a.id === parent_id) === undefined) {
      return;
    }
    let cur = list.find((a) => a.id === parent_id);
    const seen = new Set<string>([parent_id]);
    while (cur !== undefined && cur.parent !== null && !seen.has(cur.parent)) {
      if (cur.parent === item.id) {
        return;
      }
      seen.add(cur.parent);
      cur = list.find((a) => a.id === cur?.parent);
    }
  }
  const sibs = kids_in(list, parent_id).filter((a) => a.id !== item.id);
  const old_parent = item.parent;
  item.parent = parent_id;
  const next_sibs = [...sibs];
  next_sibs.splice(Math.max(0, Math.min(next_sibs.length, index)), 0, item);
  next_sibs.forEach((a, k) => (a.ord = k));
  if (old_parent !== parent_id) {
    kids_in(list, old_parent).filter((a) => a.id !== item.id).forEach((a, k) => (a.ord = k));
  }
}

function matches_move(list: View.Mate[], m: PendingMove): boolean {
  const item = list.find((a) => a.id === m.id);
  if (item === undefined || item.parent !== m.parent_id) {
    return false;
  }
  const sibs = kids_in(list, m.parent_id);
  const clamped = Math.max(0, Math.min(sibs.length - 1, m.index));
  return sibs[clamped]?.id === m.id;
}

function drop_pending(m: PendingMove): void {
  if (m.timer !== null) {
    clearTimeout(m.timer);
    m.timer = null;
  }
  pending_moves = pending_moves.filter((x) => x !== m);
}

function prune_settled(raw_active: View.Mate[]): boolean {
  let last_matched = -1;
  for (let i = 0; i < pending_moves.length; i++) {
    if (!pending_moves[i].settled) {
      break;
    }
    if (matches_move(raw_active, pending_moves[i])) {
      last_matched = i;
    }
  }
  if (last_matched < 0) {
    return false;
  }
  for (let i = 0; i <= last_matched; i++) {
    const m = pending_moves[i];
    if (m.timer !== null) {
      clearTimeout(m.timer);
      m.timer = null;
    }
  }
  pending_moves.splice(0, last_matched + 1);
  return true;
}

function reconcile_after_move(): void {
  const team = pending_draw !== null ? pending_draw.team : last_server_team;
  const here = pending_draw !== null ? pending_draw.here : selected_id;
  if (drag === null || !drag.active) {
    last_struct_key = "";
    last_render_key = "";
  }
  list_draw(team, here);
}

function commit_drop(): boolean {
  if (drag === null || !drag.active || !drag.moved || drag.target === null) {
    return false;
  }
  const item = by_id(drag.id);
  if (item === undefined) {
    return false;
  }
  const t = drag.target;
  if (t.parent_id !== null && (t.parent_id === item.id || is_descendant(t.parent_id, item.id))) {
    return false;
  }

  const sibs = kids_of(t.parent_id).filter((a) => a.id !== item.id);
  let index = sibs.length;
  let ensure_open: string | null = null;
  if (t.kind === "into") {
    index = sibs.length;
    ensure_open = t.parent_id;
  } else if (t.kind === "first_child") {
    index = 0;
    ensure_open = t.parent_id;
  } else if (t.kind === "before") {
    const at = sibs.findIndex((a) => a.id === t.ref_id);
    index = at < 0 ? 0 : at;
  } else if (t.kind === "after") {
    const at = sibs.findIndex((a) => a.id === t.ref_id);
    index = at < 0 ? sibs.length : at + 1;
  } else if (t.kind === "root_end") {
    index = sibs.length;
  }

  const prev_sibs = kids_of(item.parent);
  const prev_idx = prev_sibs.findIndex((a) => a.id === item.id);
  if (item.parent === t.parent_id && prev_idx === index) {
    return false;
  }

  const move: PendingMove = { id: item.id, parent_id: t.parent_id, index, settled: false, timer: null };
  pending_moves.push(move);
  apply_move_in(active_agents, item.id, t.parent_id, index);

  if (rows_el !== null) {
    const avail = Math.max(0, rows_el.clientHeight - ROWS_PAD);
    if (avail > 0) {
      auto_expanded = compute_auto_expanded(avail);
    }
  }
  if (ensure_open !== null && !is_expanded(ensure_open)) {
    overrides.set(ensure_open, true);
    save_overrides();
  }
  last_struct_key = struct_of(active_agents);
  last_render_key = "";

  move_chain = move_chain.then(async () => {
    const ok = await on_move(move.id, move.parent_id, move.index).catch(() => false);
    if (!ok) {
      drop_pending(move);
      reconcile_after_move();
      return;
    }
    move.settled = true;
    const latest = (pending_draw !== null ? pending_draw.team : last_server_team).filter((a) => a.archived === 0);
    if (prune_settled(latest)) {
      reconcile_after_move();
      return;
    }
    move.timer = setTimeout(() => {
      drop_pending(move);
      reconcile_after_move();
    }, MOVE_HOLD_MS);
  });
  return true;
}

function cleanup_drag(committed: boolean): void {
  cancel_spring();
  if (drag !== null && drag.hold_timer !== null) {
    clearTimeout(drag.hold_timer);
  }
  if (drag !== null && drag.ghost !== null) {
    drag.ghost.remove();
  }
  clear_drop_visuals();
  rows_el?.classList.remove("dragging");
  const was_active = drag !== null && drag.active;
  drag = null;
  if (was_active) {
    suppress_click_until = Date.now() + 300;
  }
  if (pending_draw !== null) {
    const queued = pending_draw;
    pending_draw = null;
    if (committed) {
      last_struct_key = "";
      last_render_key = "";
    }
    apply_team(queued.team, queued.here);
    return;
  }
  if (committed) {
    render(false);
  }
}

function apply_team(team: View.Mate[], here: string | null): void {
  last_server_team = team.map((m) => ({ ...m }));
  const raw_active = team.filter((m) => m.archived === 0).map((m) => ({ ...m }));

  prune_settled(raw_active);

  const active = raw_active;
  for (const m of pending_moves) {
    apply_move_in(active, m.id, m.parent_id, m.index);
  }

  const alive_ids = new Set(active.map((m) => m.id));
  let pruned_overrides = false;
  for (const id of [...overrides.keys()]) {
    if (!alive_ids.has(id)) {
      overrides.delete(id);
      pruned_overrides = true;
    }
  }
  if (pruned_overrides) {
    save_overrides();
  }

  const struct_key = struct_of(active);
  const render_key = struct_key + "#" + (here ?? "") + "#" + active.map((m) => [m.name, m.picture, m.last, m.unread, m.busy ? 1 : 0, m.temp ? 1 : 0].join(",")).join("|");
  if (render_key === last_render_key) {
    return;
  }
  active_agents = active;
  selected_id = here;
  const struct_changed = struct_key !== last_struct_key;
  last_struct_key = struct_key;
  last_render_key = render_key;
  if (!struct_changed && reconcile_in_place()) {
    return;
  }
  render(struct_changed);
}

export function list_init(rows: HTMLElement, move: OnMove): void {
  rows_el = rows;
  on_move = move;
  load_overrides();

  rows_inner_el = rows.querySelector<HTMLElement>(".rows-inner");
  if (rows_inner_el === null) {
    rows_inner_el = document.createElement("div");
    rows_inner_el.className = "rows-inner";
    rows.appendChild(rows_inner_el);
  }
  drop_line_el = rows_inner_el.querySelector<HTMLElement>(".drop-line");
  if (drop_line_el === null) {
    drop_line_el = document.createElement("div");
    drop_line_el.className = "drop-line";
    rows_inner_el.appendChild(drop_line_el);
  }

  was_visible = rows.clientWidth > 0 && rows.clientHeight > 0;
  list_sync_margin();

  const ro = new ResizeObserver(() => {
    const visible = rows.clientWidth > 0 && rows.clientHeight > 0;
    if (!visible) {
      was_visible = false;
      return;
    }
    const became_visible = !was_visible;
    was_visible = true;
    if (drag !== null && drag.active) {
      return;
    }
    list_sync_margin();
    const avail = Math.max(0, rows.clientHeight - ROWS_PAD);
    if (avail > 0) {
      auto_expanded = compute_auto_expanded(avail);
    }
    if (!reconcile_in_place()) {
      render(false);
    }
    if (became_visible) {
      resync_spinners(rows);
    }
  });
  ro.observe(rows);

  rows.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 && e.pointerType === "mouse") {
      return;
    }
    const target = e.target instanceof Element ? e.target : null;
    if (target === null || target.closest(".cluster") !== null || target.closest(".stem") !== null) {
      return;
    }
    const row = target.closest<HTMLElement>(".mate");
    const id = row?.dataset.id;
    if (id === undefined || id === "") {
      return;
    }
    drag = {
      id,
      pointer_id   : e.pointerId,
      pointer_type : e.pointerType,
      start_x      : e.clientX,
      start_y      : e.clientY,
      active_x     : e.clientX,
      active_y     : e.clientY,
      x            : e.clientX,
      y            : e.clientY,
      offset_x     : 0,
      offset_y     : 0,
      active       : false,
      moved        : false,
      ghost        : null,
      target       : null,
      hold_timer   : null,
      spring_timer : null,
      spring_id    : null,
    };
    if (e.pointerType !== "mouse") {
      const current = drag;
      drag.hold_timer = setTimeout(() => {
        if (drag === current) {
          begin_drag();
        }
      }, 220);
    }
  });

  rows.addEventListener("contextmenu", (e) => {
    if (drag !== null) {
      e.preventDefault();
    }
  });

  rows.addEventListener("click", (e) => {
    if (Date.now() < suppress_click_until) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  window.addEventListener("touchmove", (e) => {
    if (drag !== null && drag.active) {
      e.preventDefault();
    }
  }, { passive: false });

  window.addEventListener("pointermove", (e) => {
    if (drag === null || e.pointerId !== drag.pointer_id) {
      return;
    }
    drag.x = e.clientX;
    drag.y = e.clientY;
    if (!drag.active) {
      const dist = Math.hypot(e.clientX - drag.start_x, e.clientY - drag.start_y);
      if (drag.pointer_type === "mouse") {
        if (dist > 6) {
          begin_drag();
        }
      } else if (dist > 10) {
        cleanup_drag(false);
      }
      return;
    }
    e.preventDefault();
    if (!drag.moved) {
      const moved_dist = Math.hypot(e.clientX - drag.active_x, e.clientY - drag.active_y);
      if (moved_dist <= TOUCH_MOVE_PX) {
        if (drag.ghost !== null) {
          drag.ghost.style.left = (e.clientX - drag.offset_x) + "px";
          drag.ghost.style.top = (e.clientY - drag.offset_y) + "px";
        }
        return;
      }
      drag.moved = true;
    }
    update_drop_target(e.clientX, e.clientY);
  }, { passive: false });

  window.addEventListener("pointerup", (e) => {
    if (drag === null || e.pointerId !== drag.pointer_id) {
      return;
    }
    const committed = drag.active ? commit_drop() : false;
    cleanup_drag(committed);
  });

  window.addEventListener("pointercancel", (e) => {
    if (drag === null || e.pointerId !== drag.pointer_id) {
      return;
    }
    cleanup_drag(false);
  });
}

export function list_draw(team: View.Mate[], here: string | null): void {
  if (drag !== null && drag.active) {
    pending_draw = { team: team.map((m) => ({ ...m })), here };
    return;
  }
  apply_team(team, here);
}
