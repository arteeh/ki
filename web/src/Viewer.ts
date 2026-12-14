import { get } from "../../Json.ts";
import { find } from "./Dom.ts";

export type Pic = { src: string; name: string; log: boolean };

const MAX = 8;
const EASE_MS = 200;

const SLOP = 10;
const DOUBLE = 320;
const NEAR = 32;

const PICS = "#log .pics a > img, #log a.media > img";
const SOFT_GL = /swiftshader|llvmpipe|softpipe|software|microsoft basic render driver|mesa offscreen|lavapipe/i;
const VECTOR_OR_ANIM = /\.(svg|gif|apng)$/i;
const SNIFF_BYTES = 65536;

const VERT = `#version 300 es
const vec2 P[4] = vec2[4](vec2(0.0, 0.0), vec2(1.0, 0.0), vec2(0.0, 1.0), vec2(1.0, 1.0));
uniform vec4 u_rect;
out vec2 v_uv;
void main() {
  vec2 a = P[gl_VertexID];
  v_uv = a;
  vec2 p = u_rect.xy + a * u_rect.zw;
  gl_Position = vec4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
}`;

const FRAG = `#version 300 es
precision mediump float;
uniform sampler2D u_tex;
in vec2 v_uv;
out vec4 o_col;
void main() {
  o_col = texture(u_tex, v_uv);
}`;

let D = document.createElement("dialog");
let STAGE: HTMLElement = D;
let CANVAS = document.createElement("canvas");
let IMG = document.createElement("img");
let NAME: HTMLElement = D;
let ZOOM: HTMLElement = D;
let GET = document.createElement("a");
let SHUT: HTMLElement = D;
let PREV: HTMLElement = D;
let NEXT: HTMLElement = D;
let WHY: HTMLElement = D;

const REDUCED = window.matchMedia("(prefers-reduced-motion: reduce)");
const RECT = { left: 0, top: 0, width: 0, height: 0 };

const V = {
  pic   : null as Pic | null,
  n     : -1,
  w     : 0,
  h     : 0,
  s     : 1,
  x     : 0,
  y     : 0,
  fit   : 1,
  swipe : 0,
  theme : [] as string[],
};

const PTS = new Map<number, { x: number; y: number }>();
let G: { x: number; y: number; t: number; moved: boolean; many: boolean; on: boolean; mouse: boolean; swipe: boolean } | null = null;
let TAP: { x: number; y: number; t: number } | null = null;

let LOAD = 0;
let SNIFF_ABORT: AbortController | null = null;
let MODE: "dom" | "gl" = "dom";
let DOM_ONLY = false;
let LAST_ZOOM = "";
let LAST_BIG = false;

let RAF = 0;
let WHEEL: { x: number; y: number; k: number } | null = null;
let EASE_TIMER: ReturnType<typeof setTimeout> | null = null;
let ANIM: { start: number; from: Pose; to: Pose } | null = null;
type Pose = { x: number; y: number; s: number; swipe: number };

let GL: WebGL2RenderingContext | null = null;
let GL_PROG: WebGLProgram | null = null;
let GL_RECT: WebGLUniformLocation | null = null;
let GL_TEX: WebGLTexture | null = null;
let GL_MAX = 0;
let GL_ANISO: EXT_texture_filter_anisotropic | null = null;
let GL_MAX_ANISO = 1;
let GL_DISABLED = false;
let GL_LOST = false;

export function viewer_new(): void {
  D = find(document, "#viewer", HTMLDialogElement);
  STAGE = find(D, ".stage", HTMLElement);
  CANVAS = find(STAGE, "canvas", HTMLCanvasElement);
  IMG = find(STAGE, "img", HTMLImageElement);
  NAME = find(D, ".name", HTMLElement);
  ZOOM = find(D, ".zoom", HTMLElement);
  GET = find(D, ".get", HTMLAnchorElement);
  SHUT = find(D, ".shut", HTMLElement);
  PREV = find(D, ".prev", HTMLElement);
  NEXT = find(D, ".next", HTMLElement);
  WHY = find(D, ".why", HTMLElement);
  D.addEventListener("close", closed);
  SHUT.onclick = () => D.close();
  PREV.onclick = () => step(-1);
  NEXT.onclick = () => step(1);
  D.addEventListener("keydown", key);
  D.addEventListener("wheel", wheel, { passive: false });
  STAGE.addEventListener("pointerdown", down);
  STAGE.addEventListener("pointermove", move);
  STAGE.addEventListener("pointerup", up);
  STAGE.addEventListener("pointercancel", up);
  IMG.addEventListener("dragstart", (ev) => ev.preventDefault());
  D.addEventListener("gesturestart", (ev) => ev.preventDefault());
  CANVAS.addEventListener("webglcontextlost", (ev) => {
    ev.preventDefault();
    GL_LOST = true;
    GL_TEX = null;
    GL_PROG = null;
    GL_RECT = null;
    if (MODE === "gl" && V.w > 0) {
      use_dom();
    }
  });
  CANVAS.addEventListener("webglcontextrestored", () => {
    GL_LOST = false;
    if (D.open && V.pic !== null && V.w > 0 && !DOM_ONLY) {
      void try_gl(V.pic, LOAD);
    }
  });
  new ResizeObserver(refit).observe(STAGE);
}

export function viewer_on(): boolean {
  return D.open;
}

export function viewer_pic(el: Element): Pic | null {
  const link = el.closest<HTMLAnchorElement>("#log a.media, #log .pics a");
  const img = link?.querySelector("img");
  if (link != null && img != null) {
    const src = link.getAttribute("href") ?? img.src;
    return { src, name: img.alt.trim() || base(src), log: true };
  }
  const item = el.closest<HTMLElement>(".composer .item");
  const pic = item?.querySelector("img");
  if (item != null && pic != null) {
    return { src: pic.src, name: item.dataset.name ?? base(pic.src), log: false };
  }
  return null;
}

export function viewer_open(pic: Pic, push = true, el: Element | null = null): void {
  if (push) {
    history.pushState({ chain: get(history.state, "chain"), pic }, "", location.href);
  }
  const opening = !D.open;
  if (opening) {
    const metas = [...document.querySelectorAll<HTMLMetaElement>("meta[name=theme-color]")];
    V.theme = metas.map((m) => m.content);
    D.showModal();
    metas.forEach((m) => (m.content = getComputedStyle(D).backgroundColor));
    measure();
  }
  if (V.pic?.src !== pic.src) {
    const img = el?.closest("a")?.querySelector("img");
    V.n = img == null ? -1 : [...document.querySelectorAll(PICS)].indexOf(img);
    show(pic);
  }
}

export function viewer_sync(): void {
  const state: unknown = history.state;
  const pic = get(state, "pic");
  const [src, name] = [get(pic, "src"), get(pic, "name")];
  if (typeof src === "string" && typeof name === "string") {
    viewer_open({ src, name, log: get(pic, "log") === true }, false);
  } else if (D.open) {
    D.close();
  }
}

function measure(): void {
  const r = STAGE.getBoundingClientRect();
  RECT.left = r.left;
  RECT.top = r.top;
  RECT.width = r.width;
  RECT.height = r.height;
}

function closed(): void {
  LOAD++;
  SNIFF_ABORT?.abort();
  SNIFF_ABORT = null;
  cancel_frame();
  stop_ease(false);
  clear_tex();
  if (CANVAS.width !== 0 || CANVAS.height !== 0) {
    CANVAS.width = 0;
    CANVAS.height = 0;
  }
  CANVAS.hidden = true;
  IMG.hidden = false;
  MODE = "dom";
  DOM_ONLY = false;
  const metas = [...document.querySelectorAll<HTMLMetaElement>("meta[name=theme-color]")];
  metas.forEach((m, k) => (m.content = V.theme[k] ?? m.content));
  V.pic = null;
  V.w = V.h = V.swipe = 0;
  PTS.clear();
  G = TAP = null;
  IMG.removeAttribute("src");
  set_zoom("");
  set_big(false);
  const state: unknown = history.state;
  if (get(state, "pic") != null) {
    history.back();
  }
}

function show(pic: Pic): void {
  const token = ++LOAD;
  SNIFF_ABORT?.abort();
  SNIFF_ABORT = null;
  cancel_frame();
  stop_ease(false);
  clear_tex();
  V.pic = pic;
  V.w = V.h = V.swipe = 0;
  MODE = "dom";
  DOM_ONLY = false;
  NAME.textContent = pic.name;
  set_zoom("");
  set_big(false);
  GET.href = pic.src;
  GET.download = file_name(pic);
  const [list, k] = place();
  const focused = D.contains(document.activeElement);
  PREV.hidden = k <= 0;
  NEXT.hidden = k < 0 || k >= list.length - 1;
  if (focused && !D.contains(document.activeElement)) {
    SHUT.focus();
  }
  WHY.hidden = true;
  CANVAS.hidden = true;
  CANVAS.classList.add("wait");
  IMG.hidden = false;
  IMG.classList.add("wait");
  IMG.alt = pic.name;
  IMG.src = pic.src;
  const loaded = () => {
    if (token !== LOAD || V.pic !== pic) {
      return;
    }
    if (RECT.width === 0 || RECT.height === 0) {
      measure();
    }
    V.w = IMG.naturalWidth || RECT.width;
    V.h = IMG.naturalHeight || RECT.height;
    IMG.style.width = V.w + "px";
    IMG.style.height = V.h + "px";
    fit();
    use_dom();
    void activate(pic, token);
  };
  IMG.decode().then(loaded, () => {
    if (token !== LOAD || V.pic !== pic) {
      return;
    }
    if (IMG.complete && IMG.naturalWidth > 0) {
      loaded();
    } else {
      IMG.hidden = true;
      CANVAS.hidden = true;
      WHY.hidden = false;
    }
  });
}

async function activate(pic: Pic, token: number): Promise<void> {
  if (quick_dom_only(pic) || GL_DISABLED || GL_LOST) {
    DOM_ONLY = true;
    return;
  }
  const gl = ensure_gl();
  if (gl === null || V.w <= 0 || V.h <= 0 || V.w > GL_MAX || V.h > GL_MAX) {
    DOM_ONLY = true;
    return;
  }
  const ac = new AbortController();
  SNIFF_ABORT = ac;
  const dom_only = await sniff_dom_only(pic.src, ac.signal).finally(() => {
    if (SNIFF_ABORT === ac) {
      SNIFF_ABORT = null;
    }
  });
  if (token !== LOAD || V.pic !== pic) {
    return;
  }
  if (dom_only) {
    DOM_ONLY = true;
    return;
  }
  await try_gl(pic, token);
}

async function try_gl(pic: Pic, token: number): Promise<void> {
  const gl = ensure_gl();
  if (gl === null || gl.isContextLost() || V.w <= 0 || V.h <= 0 || V.w > GL_MAX || V.h > GL_MAX) {
    use_dom();
    return;
  }
  let bitmap: ImageBitmap | null = null;
  try {
    if (typeof createImageBitmap === "function") {
      bitmap = await createImageBitmap(IMG, { premultiplyAlpha: "premultiply" });
    }
  } catch {
    bitmap = null;
  }
  if (token !== LOAD || V.pic !== pic) {
    bitmap?.close();
    return;
  }
  if (bitmap !== null && (bitmap.width <= 0 || bitmap.height <= 0 || bitmap.width > GL_MAX || bitmap.height > GL_MAX)) {
    bitmap.close();
    use_dom();
    return;
  }
  if (gl.isContextLost()) {
    bitmap?.close();
    use_dom();
    return;
  }
  let tex: WebGLTexture | null = null;
  try {
    while (gl.getError() !== gl.NO_ERROR) {}
    tex = gl.createTexture();
    if (tex === null) {
      bitmap?.close();
      use_dom();
      return;
    }
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, bitmap === null ? 1 : 0);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap ?? IMG);
    bitmap?.close();
    bitmap = null;
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (GL_ANISO !== null && GL_MAX_ANISO > 1) {
      gl.texParameterf(gl.TEXTURE_2D, GL_ANISO.TEXTURE_MAX_ANISOTROPY_EXT, GL_MAX_ANISO);
    }
    if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) {
      if (!gl.isContextLost()) {
        gl.deleteTexture(tex);
        while (gl.getError() !== gl.NO_ERROR) {}
      }
      use_dom();
      return;
    }
    clear_tex();
    GL_TEX = tex;
    tex = null;
    MODE = "gl";
    IMG.hidden = true;
    IMG.classList.remove("wait");
    CANVAS.hidden = false;
    CANVAS.classList.remove("wait");
    draw();
  } catch {
    bitmap?.close();
    if (tex !== null && !gl.isContextLost()) {
      gl.deleteTexture(tex);
    }
    clear_tex();
    use_dom();
  }
}

function use_dom(): void {
  MODE = "dom";
  CANVAS.hidden = true;
  CANVAS.classList.add("wait");
  IMG.hidden = false;
  IMG.classList.remove("wait");
  draw();
}

function quick_dom_only(pic: Pic): boolean {
  const s = pic.src.toLowerCase();
  return s.startsWith("data:image/svg") || s.startsWith("data:image/gif") || VECTOR_OR_ANIM.test(base(pic.src));
}

async function sniff_dom_only(src: string, signal: AbortSignal): Promise<boolean> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    const res = await fetch(src, { cache: "force-cache", signal });
    if (!res.ok) {
      return true;
    }
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    if (ct.includes("svg") || ct.includes("gif") || ct.includes("apng")) {
      void res.body?.cancel().catch(() => {});
      return true;
    }
    if (res.body === null) {
      return true;
    }
    reader = res.body.getReader();
    const parts: Uint8Array[] = [];
    let got = 0;
    let truncated = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done || value === undefined) {
        break;
      }
      const need = SNIFF_BYTES - got;
      if (value.byteLength >= need) {
        parts.push(value.subarray(0, need));
        got += need;
        truncated = true;
        break;
      }
      parts.push(value);
      got += value.byteLength;
    }
    const buf = new Uint8Array(got);
    let at = 0;
    for (const p of parts) {
      buf.set(p, at);
      at += p.byteLength;
    }
    return is_animated_or_svg_bytes(buf, truncated);
  } catch {
    return true;
  } finally {
    if (reader !== null) {
      void reader.cancel().catch(() => {});
    }
  }
}

function is_animated_or_svg_bytes(b: Uint8Array, truncated: boolean): boolean {
  if (b.length === 0) {
    return true;
  }
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) {
    return true;
  }
  if ((b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) || (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d)) {
    return false;
  }
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    for (let off = 8; off + 12 <= b.length;) {
      const len = ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0;
      const tag = String.fromCharCode(b[off + 4], b[off + 5], b[off + 6], b[off + 7]);
      if (tag === "acTL") {
        return true;
      }
      if (tag === "IDAT" || tag === "IEND") {
        return false;
      }
      off += 12 + len;
    }
    return truncated;
  }
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
    for (let off = 12; off + 8 <= b.length;) {
      const tag = String.fromCharCode(b[off], b[off + 1], b[off + 2], b[off + 3]);
      const len = (b[off + 4] | (b[off + 5] << 8) | (b[off + 6] << 16) | (b[off + 7] << 24)) >>> 0;
      if (tag === "ANIM") {
        return true;
      }
      if (tag === "VP8X") {
        return off + 8 < b.length ? (b[off + 8] & 0x02) !== 0 : true;
      }
      if (tag === "VP8 " || tag === "VP8L") {
        return false;
      }
      off += 8 + len + (len & 1);
    }
    return truncated;
  }
  if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    const size = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
    const end = Math.min(b.length, size >= 12 ? size : b.length);
    for (let off = 8; off + 4 <= end; off += 4) {
      if (off === 12) {
        continue;
      }
      if (String.fromCharCode(b[off], b[off + 1], b[off + 2], b[off + 3]) === "avis") {
        return true;
      }
    }
    return false;
  }
  let i = b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0;
  while (i < b.length && (b[i] === 0x20 || b[i] === 0x09 || b[i] === 0x0a || b[i] === 0x0d)) {
    i++;
  }
  if (i < b.length && b[i] === 0x3c) {
    const head = new TextDecoder().decode(b.subarray(i, Math.min(b.length, i + 256))).toLowerCase();
    if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) {
      return true;
    }
  }
  return false;
}

function ensure_gl(): WebGL2RenderingContext | null {
  if (GL_DISABLED || GL_LOST) {
    return null;
  }
  if (GL === null) {
    const gl = CANVAS.getContext("webgl2", { alpha: true, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false, powerPreference: "high-performance" });
    if (gl === null) {
      GL_DISABLED = true;
      return null;
    }
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = String(dbg !== null ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    if (SOFT_GL.test(renderer)) {
      GL_DISABLED = true;
      gl.getExtension("WEBGL_lose_context")?.loseContext();
      return null;
    }
    GL = gl;
  }
  if (GL_PROG === null) {
    GL_MAX = Number(GL.getParameter(GL.MAX_TEXTURE_SIZE)) || 0;
    GL_ANISO = (GL.getExtension("EXT_texture_filter_anisotropic")
      ?? GL.getExtension("MOZ_EXT_texture_filter_anisotropic")
      ?? GL.getExtension("WEBKIT_EXT_texture_filter_anisotropic")) as EXT_texture_filter_anisotropic | null;
    GL_MAX_ANISO = GL_ANISO !== null ? Math.min(8, Number(GL.getParameter(GL_ANISO.MAX_TEXTURE_MAX_ANISOTROPY_EXT)) || 1) : 1;
    const vs = compile(GL, GL.VERTEX_SHADER, VERT);
    const fs = compile(GL, GL.FRAGMENT_SHADER, FRAG);
    const prog = vs !== null && fs !== null ? GL.createProgram() : null;
    if (vs === null || fs === null || prog === null) {
      if (vs !== null) GL.deleteShader(vs);
      if (fs !== null) GL.deleteShader(fs);
      if (prog !== null) GL.deleteProgram(prog);
      GL_DISABLED = true;
      return null;
    }
    GL.attachShader(prog, vs);
    GL.attachShader(prog, fs);
    GL.linkProgram(prog);
    GL.deleteShader(vs);
    GL.deleteShader(fs);
    if (!GL.getProgramParameter(prog, GL.LINK_STATUS)) {
      GL.deleteProgram(prog);
      GL_DISABLED = true;
      return null;
    }
    GL_PROG = prog;
    GL_RECT = GL.getUniformLocation(prog, "u_rect");
    GL.useProgram(prog);
    GL.uniform1i(GL.getUniformLocation(prog, "u_tex"), 0);
    GL.enable(GL.BLEND);
    GL.blendFunc(GL.ONE, GL.ONE_MINUS_SRC_ALPHA);
    GL.clearColor(0, 0, 0, 0);
  }
  return GL;
}

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
  const s = gl.createShader(type);
  if (s === null) {
    return null;
  }
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    gl.deleteShader(s);
    return null;
  }
  return s;
}

function clear_tex(): void {
  if (GL !== null && GL_TEX !== null && !GL_LOST) {
    GL.deleteTexture(GL_TEX);
    GL.clear(GL.COLOR_BUFFER_BIT);
  }
  GL_TEX = null;
}

function render_gl(p: Pose): void {
  if (GL === null || GL_PROG === null || GL_TEX === null || GL_LOST || RECT.width <= 0 || RECT.height <= 0) {
    return;
  }
  const dpr = window.devicePixelRatio || 1;
  const cw = Math.max(1, Math.round(RECT.width * dpr));
  const ch = Math.max(1, Math.round(RECT.height * dpr));
  if (CANVAS.width !== cw || CANVAS.height !== ch) {
    CANVAS.width = cw;
    CANVAS.height = ch;
    GL.viewport(0, 0, cw, ch);
  }
  GL.clear(GL.COLOR_BUFFER_BIT);
  GL.useProgram(GL_PROG);
  GL.activeTexture(GL.TEXTURE0);
  GL.bindTexture(GL.TEXTURE_2D, GL_TEX);
  GL.uniform4f(GL_RECT, (p.x + p.swipe) / RECT.width, p.y / RECT.height, (V.w * p.s) / RECT.width, (V.h * p.s) / RECT.height);
  GL.drawArrays(GL.TRIANGLE_STRIP, 0, 4);
}

function place(): [Pic[], number] {
  if (V.pic === null || !V.pic.log) {
    return [[], -1];
  }
  const list = [...document.querySelectorAll<HTMLImageElement>(PICS)].flatMap((img) => viewer_pic(img) ?? []);
  const src = V.pic.src;
  const at = list.flatMap((p, k) => (p.src === src ? [k] : []));
  const k = at.reduce((best, k) => (best < 0 || Math.abs(k - V.n) < Math.abs(best - V.n) ? k : best), -1);
  V.n = k;
  return [list, k];
}

function step(d: number): boolean {
  const [list, k] = place();
  const to = k < 0 ? undefined : list[k + d];
  if (to === undefined) {
    return false;
  }
  history.replaceState({ chain: get(history.state, "chain"), pic: to }, "", location.href);
  V.n = k + d;
  show(to);
  return true;
}

function fit(): void {
  V.fit = fit_scale();
  V.s = V.fit;
  hold();
  draw();
}

function fit_scale(): number {
  return V.w === 0 || RECT.width === 0 || RECT.height === 0 ? 1 : Math.min(1, RECT.width / V.w, RECT.height / V.h);
}

function refit(): void {
  if (!D.open) {
    return;
  }
  measure();
  if (V.w === 0) {
    return;
  }
  stop_ease(false);
  const was = fitted();
  V.fit = fit_scale();
  V.s = was ? V.fit : Math.max(V.fit, V.s);
  hold();
  draw();
}

function fitted(): boolean {
  return V.s <= V.fit * 1.001;
}

function zoom_at(x: number, y: number, s: number): void {
  if (V.swipe !== 0) {
    V.x += V.swipe;
    V.swipe = 0;
  }
  const to = Math.min(Math.max(s, V.fit), Math.max(MAX, V.fit));
  V.x = x - ((x - V.x) * to) / V.s;
  V.y = y - ((y - V.y) * to) / V.s;
  V.s = to;
  hold();
}

function hold(): void {
  const [w, h] = [V.w * V.s, V.h * V.s];
  const [sw, sh] = [RECT.width, RECT.height];
  V.x = w <= sw ? (sw - w) / 2 : Math.min(0, Math.max(sw - w, V.x));
  V.y = h <= sh ? (sh - h) / 2 : Math.min(0, Math.max(sh - h, V.y));
}

function set_zoom(txt: string): void {
  if (txt !== LAST_ZOOM) {
    LAST_ZOOM = txt;
    ZOOM.textContent = txt;
  }
}

function set_big(big: boolean): void {
  if (big !== LAST_BIG) {
    LAST_BIG = big;
    D.classList.toggle("big", big);
  }
}

function draw(pose: Pose = V): void {
  if (MODE === "gl") {
    render_gl(pose);
  } else {
    IMG.style.transform = `translate3d(${pose.x + pose.swipe}px, ${pose.y}px, 0) scale(${pose.s})`;
  }
  set_big(!fitted());
  set_zoom(V.w === 0 ? "" : Math.round(pose.s * 100) + "%");
}

function schedule(): void {
  if (RAF === 0) {
    RAF = requestAnimationFrame(flush);
  }
}

function cancel_frame(): void {
  if (RAF !== 0) {
    cancelAnimationFrame(RAF);
    RAF = 0;
  }
  WHEEL = null;
}

function apply_wheel(): void {
  if (WHEEL !== null) {
    const w = WHEEL;
    WHEEL = null;
    zoom_at(w.x, w.y, V.s * w.k);
  }
}

function flush(now: number): void {
  RAF = 0;
  apply_wheel();
  if (ANIM !== null) {
    const t = Math.min(1, (now - ANIM.start) / EASE_MS);
    const k = 1 - (1 - t) ** 3;
    const pose = lerp(ANIM.from, ANIM.to, k);
    draw(pose);
    if (t < 1) {
      schedule();
    } else {
      ANIM = null;
    }
    return;
  }
  draw();
}

function lerp(a: Pose, b: Pose, k: number): Pose {
  return {
    x     : a.x + (b.x - a.x) * k,
    y     : a.y + (b.y - a.y) * k,
    s     : a.s + (b.s - a.s) * k,
    swipe : a.swipe + (b.swipe - a.swipe) * k,
  };
}

function current_pose(): Pose {
  if (ANIM === null) {
    return { x: V.x, y: V.y, s: V.s, swipe: V.swipe };
  }
  const t = Math.min(1, (performance.now() - ANIM.start) / EASE_MS);
  return lerp(ANIM.from, ANIM.to, 1 - (1 - t) ** 3);
}

function stop_ease(commit: boolean): void {
  if (EASE_TIMER !== null) {
    clearTimeout(EASE_TIMER);
    EASE_TIMER = null;
  }
  D.classList.remove("ease");
  if (ANIM !== null) {
    if (commit) {
      const p = current_pose();
      V.x = p.x + p.swipe;
      V.y = p.y;
      V.s = p.s;
      V.swipe = 0;
      hold();
      schedule();
    }
    ANIM = null;
  }
}

function ease_action(mutate: () => void): void {
  apply_wheel();
  if (MODE === "gl") {
    const from = current_pose();
    ANIM = null;
    mutate();
    if (REDUCED.matches) {
      draw();
    } else {
      ANIM = { start: performance.now(), from, to: { x: V.x, y: V.y, s: V.s, swipe: V.swipe } };
      schedule();
    }
    return;
  }
  stop_ease(false);
  D.classList.add("ease");
  mutate();
  draw();
  EASE_TIMER = setTimeout(() => {
    EASE_TIMER = null;
    D.classList.remove("ease");
  }, EASE_MS + 20);
}

function toggle(x: number, y: number): void {
  const big = V.fit < 0.999 ? 1 : V.fit * 2.5;
  ease_action(() => zoom_at(x, y, fitted() ? big : V.fit));
}

function at(x: number, y: number): [number, number] {
  return [x - RECT.left, y - RECT.top];
}

function hit_image(cx: number, cy: number): boolean {
  if (V.w === 0) {
    return false;
  }
  const [px, py] = at(cx, cy);
  const left = V.x + V.swipe;
  return px >= left && px <= left + V.w * V.s && py >= V.y && py <= V.y + V.h * V.s;
}

function down(ev: PointerEvent): void {
  if ((ev.pointerType === "mouse" && ev.button !== 0) || (ev.target as Element).closest("button") !== null) {
    return;
  }
  ev.preventDefault();
  STAGE.setPointerCapture(ev.pointerId);
  PTS.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
  apply_wheel();
  stop_ease(true);
  if (PTS.size === 1) {
    const [list, k] = fitted() ? place() : [[], -1];
    G = { x: ev.clientX, y: ev.clientY, t: ev.timeStamp, moved: false, many: false, on: hit_image(ev.clientX, ev.clientY), mouse: ev.pointerType === "mouse", swipe: k >= 0 && list.length > 1 };
  } else if (G !== null) {
    G.many = true;
    G.swipe = false;
  }
}

function move(ev: PointerEvent): void {
  const was = PTS.get(ev.pointerId);
  if (was === undefined || G === null) {
    return;
  }
  const now = { x: ev.clientX, y: ev.clientY };
  if (Math.hypot(now.x - G.x, now.y - G.y) > SLOP) {
    G.moved = true;
  }
  if (PTS.size === 1) {
    PTS.set(ev.pointerId, now);
    if (!G.moved) {
      return;
    }
    if (G.swipe && fitted() && !G.many) {
      V.swipe += now.x - was.x;
    } else {
      V.x += now.x - was.x;
      V.y += now.y - was.y;
      hold();
    }
    schedule();
    return;
  }
  const [a, b] = [...PTS.values()];
  const [mx, my] = at((a.x + b.x) / 2, (a.y + b.y) / 2);
  const span = Math.hypot(a.x - b.x, a.y - b.y);
  PTS.set(ev.pointerId, now);
  const [c, d] = [...PTS.values()];
  const [nx, ny] = at((c.x + d.x) / 2, (c.y + d.y) / 2);
  V.x += V.swipe + nx - mx;
  V.swipe = 0;
  V.y += ny - my;
  zoom_at(nx, ny, span === 0 ? V.s : (V.s * Math.hypot(c.x - d.x, c.y - d.y)) / span);
  schedule();
}

function up(ev: PointerEvent): void {
  if (!PTS.delete(ev.pointerId) || PTS.size > 0) {
    return;
  }
  const g = G;
  G = null;
  if (V.swipe !== 0) {
    const swipe = V.swipe;
    if (ev.type === "pointerup" && Math.abs(swipe) > Math.min(80, RECT.width / 5)) {
      V.swipe = 0;
      if (step(swipe < 0 ? 1 : -1)) {
        return;
      }
      V.swipe = swipe;
    }
    ease_action(() => {
      V.swipe = 0;
    });
    return;
  }
  if (ev.type !== "pointerup" || g === null || g.moved || g.many || ev.timeStamp - g.t > 500) {
    return;
  }
  const tap = { x: ev.clientX, y: ev.clientY, t: ev.timeStamp };
  if (TAP !== null && tap.t - TAP.t < DOUBLE && Math.hypot(tap.x - TAP.x, tap.y - TAP.y) < NEAR) {
    TAP = null;
    toggle(...at(tap.x, tap.y));
    return;
  }
  TAP = tap;
  if (g.mouse && !g.on) {
    D.close();
  }
}

function wheel(ev: WheelEvent): void {
  ev.preventDefault();
  if (V.w === 0 || !STAGE.contains(ev.target as Node)) {
    return;
  }
  stop_ease(true);
  const px = ev.deltaY * (ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? RECT.height : 1);
  const k = Math.exp(-px * (ev.ctrlKey ? 0.01 : 0.002));
  const [x, y] = at(ev.clientX, ev.clientY);
  if (WHEEL === null) {
    WHEEL = { x, y, k };
  } else {
    WHEEL.x = x;
    WHEEL.y = y;
    WHEEL.k *= k;
  }
  schedule();
}

function key(ev: KeyboardEvent): void {
  if (ev.ctrlKey || ev.metaKey || ev.altKey) {
    return;
  }
  const [x, y] = [RECT.width / 2, RECT.height / 2];
  const on = (ev.target as Element).closest("a, button") !== null;
  switch (ev.key) {
    case "ArrowLeft":
    case "ArrowRight": {
      step(ev.key === "ArrowLeft" ? -1 : 1);
      break;
    }
    case "+":
    case "=": {
      if (V.w > 0) ease_action(() => zoom_at(x, y, V.s * 1.5));
      break;
    }
    case "-": {
      if (V.w > 0) ease_action(() => zoom_at(x, y, V.s / 1.5));
      break;
    }
    case "0": {
      if (V.w > 0) ease_action(() => {
        V.swipe = 0;
        V.fit = fit_scale();
        V.s = V.fit;
        hold();
      });
      break;
    }
    case "ArrowUp":
    case "ArrowDown":
    case "PageUp":
    case "PageDown":
    case "Home":
    case "End": {
      break;
    }
    case " ": {
      if (on) {
        return;
      }
      break;
    }
    default: {
      return;
    }
  }
  ev.preventDefault();
}

function base(src: string): string {
  const last = src.split(/[?#]/)[0].split("/").pop() ?? "";
  try {
    return decodeURIComponent(last) || "picture";
  } catch {
    return last;
  }
}

function file_name(pic: Pic): string {
  const ext = /\.([a-z0-9]{1,10})$/i.exec(base(pic.src))?.[1];
  return ext === undefined || /\.[a-z0-9]{1,10}$/i.test(pic.name) ? pic.name : pic.name + "." + ext;
}
