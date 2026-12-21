import type * as View from "../../View.ts";
import * as Html from "./Html.ts";

const ROW_H = [60, 48, 42, 38];
const ROWS_PAD = 24;
const OVERRIDES_KEY = "ki.tree.overrides";

type DropTarget =
  | { kind: "into"; parentId: string }
  | { kind: "firstChild"; parentId: string }
  | { kind: "before"; refId: string; parentId: string | null }
  | { kind: "after"; refId: string; parentId: string | null }
  | { kind: "rootEnd"; parentId: null };

type DragState = {
  id          : string;
  pointerId   : number;
  pointerType : string;
  startX      : number;
  startY      : number;
  x           : number;
  y           : number;
  offsetX     : number;
  offsetY     : number;
  active      : boolean;
  ghost       : HTMLElement | null;
  target      : DropTarget | null;
  holdTimer   : ReturnType<typeof setTimeout> | null;
  springTimer : ReturnType<typeof setTimeout> | null;
  springId    : string | null;
};

type OnMove = (id: string, parent: string | null, index: number) => Promise<boolean>;

let rowsEl: HTMLElement | null = null;
let rowsInnerEl: HTMLElement | null = null;
let dropLineEl: HTMLElement | null = null;
let onMove: OnMove = () => Promise.resolve(true);

let activeAgents: View.Mate[] = [];
let selectedId: string | null = null;
let overrides = new Map<string, boolean>();
let autoExpanded = new Set<string>();
let lastStructKey = "";
let lastRenderKey = "";
let drag: DragState | null = null;
let suppressClickUntil = 0;

function loadOverrides(): void {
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

function saveOverrides(): void {
  try {
    if (overrides.size === 0) {
      localStorage.removeItem(OVERRIDES_KEY);
    } else {
      localStorage.setItem(OVERRIDES_KEY, JSON.stringify(Object.fromEntries(overrides)));
    }
  } catch {}
}

function byId(id: string | null): View.Mate | undefined {
  return id === null ? undefined : activeAgents.find((a) => a.id === id);
}

function kidsOf(parentId: string | null): View.Mate[] {
  return activeAgents
    .filter((a) => a.parent === parentId)
    .sort((a, b) => a.ord - b.ord || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function depthOf(id: string): number {
  let d = 0;
  const seen = new Set<string>([id]);
  let cur = byId(id);
  while (cur !== undefined && cur.parent !== null && !seen.has(cur.parent)) {
    seen.add(cur.parent);
    d++;
    cur = byId(cur.parent);
  }
  return d;
}

function isDescendant(nodeId: string, maybeAncestorId: string): boolean {
  const seen = new Set<string>([nodeId]);
  let cur = byId(nodeId);
  while (cur !== undefined && cur.parent !== null && !seen.has(cur.parent)) {
    if (cur.parent === maybeAncestorId) {
      return true;
    }
    seen.add(cur.parent);
    cur = byId(cur.parent);
  }
  return false;
}

function subtreeStats(id: string): { busy: boolean; unread: number } {
  let busy = false;
  let unread = 0;
  const stack = [...kidsOf(id)];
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
    stack.push(...kidsOf(a.id));
  }
  return { busy, unread };
}

function computeAutoExpanded(availHeight: number): Set<string> {
  const open = new Set<string>();
  const roots = kidsOf(null);
  if (roots.length === 0) {
    return open;
  }
  let used = roots.length * ROW_H[0];
  const queue = roots.map((r) => ({ id: r.id, depth: 0 }));
  while (queue.length > 0) {
    const item = queue.shift() as { id: string; depth: number };
    const kids = kidsOf(item.id);
    if (kids.length === 0) {
      continue;
    }
    const childH = ROW_H[Math.min(item.depth + 1, ROW_H.length - 1)];
    const need = kids.length * childH;
    if (used + need <= availHeight) {
      open.add(item.id);
      used += need;
      for (const k of kids) {
        queue.push({ id: k.id, depth: item.depth + 1 });
      }
    }
  }
  return open;
}

function isExpanded(id: string): boolean {
  const ov = overrides.get(id);
  return ov !== undefined ? ov : autoExpanded.has(id);
}

function toggleNode(id: string): void {
  const autoOpen = autoExpanded.has(id);
  const nextOpen = !isExpanded(id);
  if (nextOpen === autoOpen) {
    overrides.delete(id);
  } else {
    overrides.set(id, nextOpen);
  }
  saveOverrides();
  lastRenderKey = "";
  render(false);
}

function depthClass(depth: number): string {
  return depth === 0 ? "" : depth === 1 ? "d1" : depth === 2 ? "d2" : "d3";
}

function miniFaceHtml(picture: string): string {
  if (picture === "logo") {
    return `<span class="pic logo"><i class="mark"></i></span>`;
  }
  const src = Html.face_src(picture);
  return src === "" ? `<span class="pic"></span>` : `<img src="${Html.esc(src)}" alt="" draggable="false">`;
}

function renderNode(a: View.Mate, depth: number): HTMLElement {
  const kids = kidsOf(a.id);
  const isOpen = kids.length > 0 && isExpanded(a.id);
  const stats = kids.length > 0 ? subtreeStats(a.id) : { busy: false, unread: 0 };

  const nodeEl = document.createElement("div");
  nodeEl.className = "node";
  nodeEl.dataset.id = a.id;
  nodeEl.dataset.depth = String(depth);

  const row = document.createElement("a");
  row.className = ("mate " + depthClass(depth)).trim();
  row.href = "/a/" + a.id;
  row.dataset.go = "/a/" + a.id;
  row.dataset.id = a.id;
  row.dataset.depth = String(depth);
  row.draggable = false;
  if (a.id === selectedId) {
    row.setAttribute("aria-current", "page");
  }

  const picWrap = document.createElement("span");
  picWrap.className = "pic-wrap" + (a.busy ? " busy" : "");
  picWrap.innerHTML = Html.face_html(a.picture, a.temp);
  const img = picWrap.querySelector("img");
  if (img !== null) {
    img.draggable = false;
  }

  const text = document.createElement("span");
  text.className = "text";
  const b = document.createElement("b");
  b.textContent = a.name;
  const sm = document.createElement("small");
  sm.textContent = a.last;
  text.append(b, sm);

  const end = document.createElement("span");
  end.className = "end";

  if (a.unread > 0) {
    const pill = document.createElement("span");
    pill.className = "pill";
    pill.textContent = String(a.unread);
    end.appendChild(pill);
  } else if (!isOpen && stats.unread > 0) {
    const pill = document.createElement("span");
    pill.className = "pill soft";
    pill.textContent = String(stats.unread);
    end.appendChild(pill);
  }

  if (kids.length > 0) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cluster" + (isOpen ? " open" : "") + (!isOpen && stats.busy ? " busy-inside" : "");
    btn.setAttribute("aria-expanded", String(isOpen));
    btn.setAttribute("aria-label", isOpen ? "Collapse " + a.name : "Expand " + a.name);

    if (!isOpen) {
      const minis = document.createElement("span");
      minis.className = "minis";
      for (const k of kids.slice(0, 3)) {
        const kStats = subtreeStats(k.id);
        const m = document.createElement("span");
        m.className = "mini" + (k.temp ? " temp" : "") + (k.busy || kStats.busy ? " busy" : "");
        m.innerHTML = miniFaceHtml(k.picture);
        minis.appendChild(m);
      }
      btn.appendChild(minis);
      if (kids.length > 3) {
        const more = document.createElement("span");
        more.className = "more-count";
        more.textContent = "+" + (kids.length - 3);
        btn.appendChild(more);
      }
    }

    btn.insertAdjacentHTML("beforeend", `<svg class="chev" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>`);
    btn.addEventListener("pointerdown", (e) => e.stopPropagation());
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleNode(a.id);
    });
    end.appendChild(btn);
  }

  row.append(picWrap, text, end);
  nodeEl.appendChild(row);

  if (isOpen) {
    const kidsEl = document.createElement("div");
    kidsEl.className = ("kids " + depthClass(depth + 1)).trim();

    const stem = document.createElement("button");
    stem.type = "button";
    stem.className = "stem";
    stem.setAttribute("aria-label", "Collapse " + a.name);
    stem.addEventListener("pointerdown", (e) => e.stopPropagation());
    stem.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleNode(a.id);
    });
    kidsEl.appendChild(stem);

    for (const k of kids) {
      kidsEl.appendChild(renderNode(k, depth + 1));
    }
    nodeEl.appendChild(kidsEl);
  }

  return nodeEl;
}

function list_sync_margin(): void {
  if (rowsEl === null) {
    return;
  }
  const gutter = Math.max(0, Math.round((rowsEl.offsetWidth - rowsEl.clientWidth) / 2));
  const sidePad = Math.max(2, 12 - gutter);
  rowsEl.style.setProperty("--side-pad", sidePad + "px");
}

function render(recalcAuto: boolean): void {
  if (rowsEl === null || rowsInnerEl === null || dropLineEl === null) {
    return;
  }
  if (recalcAuto) {
    const avail = Math.max(0, rowsEl.clientHeight - ROWS_PAD);
    if (avail > 0) {
      autoExpanded = computeAutoExpanded(avail);
    }
  }
  const focused = document.activeElement instanceof HTMLElement && rowsEl.contains(document.activeElement)
    ? document.activeElement.closest<HTMLElement>("[data-go]")?.dataset.go
    : undefined;
  const prevScroll = rowsEl.scrollTop;
  const frag = document.createDocumentFragment();
  for (const root of kidsOf(null)) {
    frag.appendChild(renderNode(root, 0));
  }
  rowsInnerEl.replaceChildren(frag, dropLineEl);
  rowsEl.scrollTop = prevScroll;
  if (focused !== undefined) {
    const again = [...rowsEl.querySelectorAll<HTMLElement>("[data-go]")].find((el) => el.dataset.go === focused);
    if (again !== undefined && document.activeElement !== again) {
      again.focus({ preventScroll: true });
    }
  }
}

function clearDropVisuals(): void {
  if (dropLineEl !== null) {
    dropLineEl.style.display = "none";
  }
  rowsEl?.querySelectorAll(".mate.drop-into").forEach((el) => el.classList.remove("drop-into"));
  rowsEl?.querySelectorAll(".node.is-dragging").forEach((el) => el.classList.remove("is-dragging"));
}

function cancelSpring(): void {
  if (drag !== null && drag.springTimer !== null) {
    clearTimeout(drag.springTimer);
    drag.springTimer = null;
    drag.springId = null;
  }
}

function indentPx(depth: number): number {
  return [2, 36, 64, 88][Math.min(depth, 3)];
}

function ancestorAtDepth(id: string, targetDepth: number): View.Mate | undefined {
  let cur = byId(id);
  let d = depthOf(id);
  while (cur !== undefined && d > targetDepth) {
    cur = byId(cur.parent);
    d--;
  }
  return cur;
}

function outdentDepth(localX: number, refDepth: number): number {
  if (refDepth <= 0) {
    return 0;
  }
  let d = refDepth;
  while (d > 0 && localX < indentPx(d) - 4) {
    d--;
  }
  return d;
}

function showLine(y: number, depth: number): void {
  if (dropLineEl === null) {
    return;
  }
  dropLineEl.style.top = y + "px";
  dropLineEl.style.left = indentPx(depth) + "px";
  dropLineEl.style.right = "2px";
  dropLineEl.style.display = "block";
}

function beginDrag(): void {
  if (drag === null || drag.active || rowsEl === null) {
    return;
  }
  drag.active = true;
  rowsEl.classList.add("dragging");

  const nodeEl = rowsEl.querySelector<HTMLElement>(`.node[data-id="${CSS.escape(drag.id)}"]`);
  const rowEl = nodeEl?.querySelector<HTMLElement>(":scope > .mate") ?? null;
  if (nodeEl === null || rowEl === null) {
    cleanupDrag();
    return;
  }

  const rect = rowEl.getBoundingClientRect();
  drag.offsetX = drag.x - rect.left;
  drag.offsetY = drag.y - rect.top;

  const ghost = rowEl.cloneNode(true) as HTMLElement;
  ghost.className = rowEl.className + " ghost" + (kidsOf(drag.id).length > 0 ? " has-team" : "");
  ghost.style.width = rect.width + "px";
  ghost.style.left = rect.left + "px";
  ghost.style.top = rect.top + "px";
  document.body.appendChild(ghost);
  drag.ghost = ghost;

  nodeEl.classList.add("is-dragging");
  try {
    rowsEl.setPointerCapture(drag.pointerId);
  } catch {}
  updateDropTarget(drag.x, drag.y);
}

function updateDropTarget(clientX: number, clientY: number): void {
  if (drag === null || !drag.active || rowsEl === null || rowsInnerEl === null || dropLineEl === null) {
    return;
  }
  if (drag.ghost !== null) {
    drag.ghost.style.left = (clientX - drag.offsetX) + "px";
    drag.ghost.style.top = (clientY - drag.offsetY) + "px";
  }

  const innerRect = rowsInnerEl.getBoundingClientRect();
  const localX = clientX - innerRect.left;

  const candidates: Array<{ el: HTMLElement; id: string; depth: number; r: DOMRect }> = [];
  for (const el of rowsEl.querySelectorAll<HTMLElement>(".mate")) {
    const id = el.dataset.id ?? "";
    if (id === "" || id === drag.id || isDescendant(id, drag.id)) {
      continue;
    }
    candidates.push({ el, id, depth: Number(el.dataset.depth ?? 0), r: el.getBoundingClientRect() });
  }

  rowsEl.querySelectorAll(".mate.drop-into").forEach((el) => el.classList.remove("drop-into"));
  dropLineEl.style.display = "none";

  if (candidates.length === 0) {
    drag.target = { kind: "rootEnd", parentId: null };
    return;
  }

  const first = candidates[0];
  if (clientY < first.r.top + 4) {
    cancelSpring();
    drag.target = { kind: "before", refId: first.id, parentId: null };
    showLine(first.r.top - innerRect.top - 1, 0);
    return;
  }

  const last = candidates[candidates.length - 1];
  if (clientY > last.r.bottom + 4) {
    cancelSpring();
    const targetDepth = outdentDepth(localX, last.depth);
    if (targetDepth < last.depth) {
      const anc = ancestorAtDepth(last.id, targetDepth);
      if (anc !== undefined) {
        const ancNode = rowsEl.querySelector<HTMLElement>(`.node[data-id="${CSS.escape(anc.id)}"]`);
        const y = (ancNode ? ancNode.getBoundingClientRect().bottom : last.r.bottom) - innerRect.top + 1;
        drag.target = { kind: "after", refId: anc.id, parentId: anc.parent };
        showLine(y, targetDepth);
        return;
      }
    }
    drag.target = { kind: "rootEnd", parentId: null };
    showLine(last.r.bottom - innerRect.top + 4, 0);
    return;
  }

  let hit = candidates[0];
  let bestDist = Infinity;
  for (const c of candidates) {
    if (clientY >= c.r.top && clientY <= c.r.bottom) {
      hit = c;
      break;
    }
    const mid = (c.r.top + c.r.bottom) / 2;
    const d = Math.abs(clientY - mid);
    if (d < bestDist) {
      bestDist = d;
      hit = c;
    }
  }

  const refId = hit.id;
  const ref = byId(refId);
  if (ref === undefined) {
    return;
  }
  const refDepth = hit.depth;
  const frac = (clientY - hit.r.top) / Math.max(1, hit.r.height);
  const outDepth = outdentDepth(localX, refDepth);
  const pulledOut = outDepth < refDepth;

  if (!pulledOut && frac >= 0.22 && frac <= 0.78) {
    hit.el.classList.add("drop-into");
    drag.target = { kind: "into", parentId: refId };
    if (kidsOf(refId).length > 0 && !isExpanded(refId)) {
      if (drag.springId !== refId) {
        cancelSpring();
        drag.springId = refId;
        const activeDrag = drag;
        drag.springTimer = setTimeout(() => {
          if (drag !== activeDrag) {
            return;
          }
          overrides.set(refId, true);
          saveOverrides();
          render(false);
          const n = rowsEl?.querySelector<HTMLElement>(`.node[data-id="${CSS.escape(activeDrag.id)}"]`);
          n?.classList.add("is-dragging");
          updateDropTarget(activeDrag.x, activeDrag.y);
        }, 500);
      }
    } else {
      cancelSpring();
    }
    return;
  }

  cancelSpring();

  if (frac < 0.22) {
    if (pulledOut) {
      const anc = ancestorAtDepth(refId, outDepth);
      if (anc !== undefined) {
        const ancNode = rowsEl.querySelector<HTMLElement>(`.node[data-id="${CSS.escape(anc.id)}"]`);
        const y = (ancNode ? ancNode.getBoundingClientRect().top : hit.r.top) - innerRect.top - 1;
        drag.target = { kind: "before", refId: anc.id, parentId: anc.parent };
        showLine(y, outDepth);
        return;
      }
    }
    drag.target = { kind: "before", refId, parentId: ref.parent };
    showLine(hit.r.top - innerRect.top - 1, refDepth);
    return;
  }

  const refOpen = isExpanded(refId) && kidsOf(refId).length > 0;
  if (refOpen && !pulledOut) {
    drag.target = { kind: "firstChild", parentId: refId };
    showLine(hit.r.bottom - innerRect.top, refDepth + 1);
  } else if (pulledOut) {
    const anc = ancestorAtDepth(refId, outDepth);
    if (anc !== undefined) {
      const ancNode = rowsEl.querySelector<HTMLElement>(`.node[data-id="${CSS.escape(anc.id)}"]`);
      const y = (ancNode ? ancNode.getBoundingClientRect().bottom : hit.r.bottom) - innerRect.top + 1;
      drag.target = { kind: "after", refId: anc.id, parentId: anc.parent };
      showLine(y, outDepth);
      return;
    }
  } else {
    drag.target = { kind: "after", refId, parentId: ref.parent };
    showLine(hit.r.bottom - innerRect.top + 1, refDepth);
  }
}

function commitDrop(): void {
  if (drag === null || drag.target === null) {
    return;
  }
  const item = byId(drag.id);
  if (item === undefined) {
    return;
  }
  const t = drag.target;
  if (t.parentId !== null && (t.parentId === item.id || isDescendant(t.parentId, item.id))) {
    return;
  }

  const sibs = kidsOf(t.parentId).filter((a) => a.id !== item.id);
  let index = sibs.length;
  let ensureOpen: string | null = null;
  if (t.kind === "into") {
    index = sibs.length;
    ensureOpen = t.parentId;
  } else if (t.kind === "firstChild") {
    index = 0;
    ensureOpen = t.parentId;
  } else if (t.kind === "before") {
    const at = sibs.findIndex((a) => a.id === t.refId);
    index = at < 0 ? 0 : at;
  } else if (t.kind === "after") {
    const at = sibs.findIndex((a) => a.id === t.refId);
    index = at < 0 ? sibs.length : at + 1;
  } else if (t.kind === "rootEnd") {
    index = sibs.length;
  }

  const prevSibs = kidsOf(item.parent);
  const prevIdx = prevSibs.findIndex((a) => a.id === item.id);
  if (item.parent === t.parentId && prevIdx === index) {
    return;
  }

  // Optimistic local update for zero flicker
  const snapshot = activeAgents.map((a) => ({ ...a }));
  const oldParent = item.parent;
  item.parent = t.parentId;
  const nextSibs = [...sibs];
  nextSibs.splice(index, 0, item);
  nextSibs.forEach((a, k) => (a.ord = k));
  if (oldParent !== t.parentId) {
    kidsOf(oldParent).filter((a) => a.id !== item.id).forEach((a, k) => (a.ord = k));
  }

  if (rowsEl !== null) {
    const avail = Math.max(0, rowsEl.clientHeight - ROWS_PAD);
    if (avail > 0) {
      autoExpanded = computeAutoExpanded(avail);
    }
  }
  if (ensureOpen !== null && !isExpanded(ensureOpen)) {
    overrides.set(ensureOpen, true);
    saveOverrides();
  }
  lastStructKey = "";
  lastRenderKey = "";

  void onMove(item.id, t.parentId, index).then((ok) => {
    if (!ok) {
      activeAgents = snapshot;
      lastStructKey = "";
      lastRenderKey = "";
      render(true);
    }
  });
}

function cleanupDrag(): void {
  cancelSpring();
  if (drag !== null && drag.holdTimer !== null) {
    clearTimeout(drag.holdTimer);
  }
  if (drag !== null && drag.ghost !== null) {
    drag.ghost.remove();
  }
  clearDropVisuals();
  rowsEl?.classList.remove("dragging");
  const wasActive = drag !== null && drag.active;
  drag = null;
  if (wasActive) {
    suppressClickUntil = Date.now() + 300;
    render(false);
  }
}

export function list_init(rows: HTMLElement, move: OnMove): void {
  rowsEl = rows;
  onMove = move;
  loadOverrides();

  rowsInnerEl = rows.querySelector<HTMLElement>(".rows-inner");
  if (rowsInnerEl === null) {
    rowsInnerEl = document.createElement("div");
    rowsInnerEl.className = "rows-inner";
    rows.appendChild(rowsInnerEl);
  }
  dropLineEl = rowsInnerEl.querySelector<HTMLElement>(".drop-line");
  if (dropLineEl === null) {
    dropLineEl = document.createElement("div");
    dropLineEl.className = "drop-line";
    rowsInnerEl.appendChild(dropLineEl);
  }

  list_sync_margin();

  const ro = new ResizeObserver(() => {
    if (drag !== null && drag.active) {
      return;
    }
    list_sync_margin();
    render(true);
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
      pointerId   : e.pointerId,
      pointerType : e.pointerType,
      startX      : e.clientX,
      startY      : e.clientY,
      x           : e.clientX,
      y           : e.clientY,
      offsetX     : 0,
      offsetY     : 0,
      active      : false,
      ghost       : null,
      target      : null,
      holdTimer   : null,
      springTimer : null,
      springId    : null,
    };
    if (e.pointerType !== "mouse") {
      const current = drag;
      drag.holdTimer = setTimeout(() => {
        if (drag === current) {
          beginDrag();
        }
      }, 220);
    }
  });

  rows.addEventListener("click", (e) => {
    if (Date.now() < suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  window.addEventListener("pointermove", (e) => {
    if (drag === null || e.pointerId !== drag.pointerId) {
      return;
    }
    drag.x = e.clientX;
    drag.y = e.clientY;
    const dist = Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY);
    if (!drag.active) {
      if (drag.pointerType === "mouse") {
        if (dist > 6) {
          beginDrag();
        }
      } else if (dist > 10) {
        cleanupDrag();
      }
      return;
    }
    e.preventDefault();
    updateDropTarget(e.clientX, e.clientY);
  }, { passive: false });

  window.addEventListener("pointerup", (e) => {
    if (drag === null || e.pointerId !== drag.pointerId) {
      return;
    }
    if (drag.active) {
      commitDrop();
    }
    cleanupDrag();
  });

  window.addEventListener("pointercancel", (e) => {
    if (drag === null || e.pointerId !== drag.pointerId) {
      return;
    }
    cleanupDrag();
  });
}

export function list_draw(team: View.Mate[], here: string | null): void {
  if (drag !== null && drag.active) {
    return;
  }
  const active = team.filter((m) => m.archived === 0);
  const aliveIds = new Set(active.map((m) => m.id));
  let prunedOverrides = false;
  for (const id of [...overrides.keys()]) {
    if (!aliveIds.has(id)) {
      overrides.delete(id);
      prunedOverrides = true;
    }
  }
  if (prunedOverrides) {
    saveOverrides();
  }

  const structKey = active.map((m) => m.id + ":" + (m.parent ?? "") + ":" + m.ord).join("|");
  const renderKey = structKey + "#" + (here ?? "") + "#" + active.map((m) => [m.name, m.picture, m.last, m.unread, m.busy ? 1 : 0, m.temp ? 1 : 0].join(",")).join("|");
  if (renderKey === lastRenderKey) {
    return;
  }
  activeAgents = active.map((m) => ({ ...m }));
  selectedId = here;
  const structChanged = structKey !== lastStructKey;
  lastStructKey = structKey;
  lastRenderKey = renderKey;
  render(structChanged);
}
