import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";

const MAX_ACTIVE = 6;
const MAX_INFLIGHT = 3;
const MAX_PREVIEW_BYTES = 50 * 1024 * 1024;
const MAX_STL_FACES = 2_000_000;
const MAX_GLB_ACCESSOR_ELEMENTS = 20_000_000;
const MAX_GLB_ACCESSOR_BYTES = 100 * 1024 * 1024;

const GLB_MAGIC = 0x46546c67;
const GLB_CHUNK_JSON = 0x4e4f534a;
const GLB_CHUNK_BIN = 0x004e4942;

const GLTF_TYPE_SIZES: Record<string, number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};

const GLTF_COMP_BYTES: Record<number, number> = {
  5120: 1,
  5121: 1,
  5122: 2,
  5123: 2,
  5125: 4,
  5126: 4,
};

const GLTF_SPARSE_INDEX_BYTES: Record<number, number> = {
  5121: 1,
  5123: 2,
  5125: 4,
};

const CAM_DIR = new THREE.Vector3(0.65, 0.45, 0.95).normalize();

class PreviewLimitError extends Error {
  constructor() {
    super("exceeds the 50 MB preview limit");
  }
}

type State = "idle" | "loading" | "live" | "frozen" | "error";

type SavedCam = {
  pos: THREE.Vector3;
  target: THREE.Vector3;
};

type Gpu = {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  env: THREE.WebGLRenderTarget;
  raf: number;
  settling: number;
  dragging: boolean;
  schedule: (frames?: number) => void;
  on_lost: (ev: Event) => void;
};

type Viewer = {
  el: HTMLElement;
  stage: HTMLElement;
  reset_btn: HTMLButtonElement;
  note: HTMLElement;
  src: string;
  name: string;
  state: State;
  visible: boolean;
  seq: number;
  abort: AbortController | null;
  gpu: Gpu | null;
  saved: SavedCam | null;
  ro: ResizeObserver;
  on_interact: () => void;
  on_reset: () => void;
};

const VIEWERS = new Map<HTMLElement, Viewer>();
const ACTIVE: Viewer[] = [];

let OBS: IntersectionObserver | null = null;
let OBS_ROOT: Element | null = null;
let INFLIGHT = 0;
const WAITERS: Array<() => void> = [];

function acquire(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new Error("Aborted"));
  }
  if (INFLIGHT < MAX_INFLIGHT) {
    INFLIGHT++;
    return Promise.resolve();
  }
  return new Promise<void>((ok, no) => {
    const wake = () => {
      signal.removeEventListener("abort", on_abort);
      INFLIGHT++;
      ok();
    };
    const on_abort = () => {
      const idx = WAITERS.indexOf(wake);
      if (idx >= 0) {
        WAITERS.splice(idx, 1);
      }
      no(new Error("Aborted"));
    };
    WAITERS.push(wake);
    signal.addEventListener("abort", on_abort, { once: true });
  });
}

function release(): void {
  INFLIGHT--;
  while (INFLIGHT < MAX_INFLIGHT && WAITERS.length > 0) {
    WAITERS.shift()?.();
  }
}

function observer(root: Element): IntersectionObserver {
  if (OBS !== null && OBS_ROOT === root) {
    return OBS;
  }
  OBS?.disconnect();
  OBS_ROOT = root;
  OBS = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const viewer = VIEWERS.get(entry.target as HTMLElement);
      if (viewer === undefined) {
        continue;
      }
      viewer.visible = entry.isIntersecting;
      if (viewer.visible) {
        if (viewer.state === "idle") {
          void activate(viewer);
        } else if (viewer.state === "frozen" && ACTIVE.length < MAX_ACTIVE) {
          void activate(viewer);
        }
      } else if (viewer.state === "loading") {
        viewer.seq++;
        viewer.abort?.abort();
        viewer.abort = null;
        viewer.state = viewer.stage.querySelector(".model-snap") !== null ? "frozen" : "idle";
        viewer.note.hidden = true;
        viewer.note.textContent = "";
      }
    }
  }, { root, rootMargin: "200px 0px" });
  for (const el of VIEWERS.keys()) {
    OBS.observe(el);
  }
  return OBS;
}

export function sync(root: Element): void {
  for (const [el] of [...VIEWERS]) {
    if (!el.isConnected) {
      unmount(el);
    }
  }
  const obs = observer(root);
  for (const el of root.querySelectorAll<HTMLElement>(".media.model")) {
    if (!VIEWERS.has(el)) {
      mount(el, obs);
    }
  }
}

function mount(el: HTMLElement, obs: IntersectionObserver): void {
  const stage = el.querySelector<HTMLElement>(".model-stage");
  const reset_btn = el.querySelector<HTMLButtonElement>(".model-reset");
  const note = el.querySelector<HTMLElement>(".model-note");
  const src = el.dataset.src ?? "";
  const name = el.dataset.name ?? "";
  if (stage === null || reset_btn === null || note === null || src === "") {
    return;
  }
  el.classList.remove("err");
  note.hidden = true;
  note.textContent = "";
  const viewer: Viewer = {
    el,
    stage,
    reset_btn,
    note,
    src,
    name,
    state: "idle",
    visible: false,
    seq: 0,
    abort: null,
    gpu: null,
    saved: null,
    ro: new ResizeObserver(() => resize(viewer)),
    on_interact: () => {
      if (viewer.state === "frozen" || viewer.state === "idle") {
        void activate(viewer);
      } else if (viewer.state === "live") {
        touch(viewer);
      }
    },
    on_reset: () => {
      if (viewer.state === "live" && viewer.gpu !== null) {
        touch(viewer);
        viewer.gpu.controls.reset();
        viewer.gpu.schedule(4);
      } else if (viewer.state === "frozen") {
        viewer.saved = null;
        void activate(viewer);
      }
    },
  };
  stage.addEventListener("pointerdown", viewer.on_interact);
  stage.addEventListener("wheel", viewer.on_interact, { passive: true });
  reset_btn.addEventListener("click", viewer.on_reset);
  viewer.ro.observe(stage);
  VIEWERS.set(el, viewer);
  obs.observe(el);
}

function unmount(el: HTMLElement): void {
  const viewer = VIEWERS.get(el);
  if (viewer === undefined) {
    return;
  }
  viewer.seq++;
  viewer.abort?.abort();
  viewer.abort = null;
  dispose_gpu(viewer);
  viewer.ro.disconnect();
  OBS?.unobserve(el);
  viewer.stage.removeEventListener("pointerdown", viewer.on_interact);
  viewer.stage.removeEventListener("wheel", viewer.on_interact);
  viewer.reset_btn.removeEventListener("click", viewer.on_reset);
  VIEWERS.delete(el);
}

function touch(viewer: Viewer): void {
  const idx = ACTIVE.indexOf(viewer);
  if (idx >= 0) {
    ACTIVE.splice(idx, 1);
    ACTIVE.push(viewer);
  }
}

function evict_if_full(except: Viewer): void {
  while (ACTIVE.length >= MAX_ACTIVE) {
    const victim = ACTIVE.find((v) => v !== except && !v.visible) ?? ACTIVE.find((v) => v !== except);
    if (victim === undefined) {
      break;
    }
    freeze(victim);
  }
}

function freeze(viewer: Viewer): void {
  const gpu = viewer.gpu;
  if (gpu === null) {
    remove_active(viewer);
    return;
  }
  viewer.saved = {
    pos: gpu.camera.position.clone(),
    target: gpu.controls.target.clone(),
  };
  let snap = "";
  try {
    gpu.controls.update();
    gpu.renderer.render(gpu.scene, gpu.camera);
    snap = gpu.renderer.domElement.toDataURL("image/png");
  } catch {
    snap = "";
  }
  dispose_gpu(viewer);
  if (snap !== "") {
    const img = document.createElement("img");
    img.className = "model-snap";
    img.src = snap;
    img.alt = viewer.name;
    img.draggable = false;
    viewer.stage.replaceChildren(img);
    viewer.state = "frozen";
  } else {
    viewer.stage.replaceChildren();
    viewer.state = "idle";
  }
}

function remove_active(viewer: Viewer): void {
  const idx = ACTIVE.indexOf(viewer);
  if (idx >= 0) {
    ACTIVE.splice(idx, 1);
  }
}

function dispose_gpu(viewer: Viewer): void {
  remove_active(viewer);
  const gpu = viewer.gpu;
  if (gpu === null) {
    return;
  }
  viewer.gpu = null;
  if (gpu.raf !== 0) {
    cancelAnimationFrame(gpu.raf);
  }
  gpu.renderer.domElement.removeEventListener("webglcontextlost", gpu.on_lost);
  gpu.controls.dispose();
  dispose_object(gpu.scene);
  gpu.env.dispose();
  gpu.renderer.dispose();
  gpu.renderer.forceContextLoss();
}

function fail_viewer(viewer: Viewer, message: string): void {
  dispose_gpu(viewer);
  viewer.state = "error";
  viewer.el.classList.add("err");
  viewer.stage.replaceChildren();
  viewer.reset_btn.hidden = true;
  viewer.note.textContent = message;
  viewer.note.hidden = false;
}

function resize(viewer: Viewer): void {
  const gpu = viewer.gpu;
  if (gpu === null) {
    return;
  }
  const rect = viewer.stage.getBoundingClientRect();
  const w = Math.floor(rect.width);
  const h = Math.floor(rect.height);
  if (w <= 0 || h <= 0) {
    return;
  }
  gpu.camera.aspect = w / h;
  gpu.camera.updateProjectionMatrix();
  gpu.renderer.setSize(w, h, false);
  gpu.schedule(1);
}

function is_rec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function is_uint(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

function is_data_uri(v: unknown): v is string {
  return typeof v === "string" && /^data:[^,\s]*,/i.test(v);
}

async function fetch_bounded(src: string, signal: AbortSignal): Promise<ArrayBuffer> {
  const res = await fetch(src, { signal });
  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    throw new Error("Could not load 3D model (HTTP " + res.status + ").");
  }
  const len_hdr = res.headers.get("content-length");
  if (len_hdr !== null) {
    const declared = Number(len_hdr);
    if (Number.isFinite(declared) && declared > MAX_PREVIEW_BYTES) {
      void res.body?.cancel().catch(() => {});
      throw new PreviewLimitError();
    }
  }
  if (res.body === null) {
    const buf = await res.arrayBuffer();
    if (buf.byteLength > MAX_PREVIEW_BYTES) {
      throw new PreviewLimitError();
    }
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > MAX_PREVIEW_BYTES) {
        await reader.cancel().catch(() => {});
        throw new PreviewLimitError();
      }
      chunks.push(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const chunk of chunks) {
    out.set(chunk, off);
    off += chunk.byteLength;
  }
  return out.buffer;
}

function validate_stl(buf: ArrayBuffer): void {
  if (buf.byteLength < 84) {
    throw new Error("Invalid STL file.");
  }
  const view = new DataView(buf);
  const faces = view.getUint32(80, true);
  const matches_size = 84 + faces * 50 === buf.byteLength;
  let ascii = false;
  if (!matches_size) {
    const solid = [115, 111, 108, 105, 100];
    for (let off = 0; off < 5; off++) {
      if (solid.every((b, i) => view.getUint8(off + i) === b)) {
        ascii = true;
        break;
      }
    }
  }
  if (!ascii) {
    if (faces === 0 || !matches_size) {
      throw new Error("Invalid binary STL file.");
    }
    if (faces > MAX_STL_FACES) {
      throw new Error("3D model has too many faces to preview.");
    }
  }
}

function validate_glb(buf: ArrayBuffer): void {
  if (buf.byteLength < 20) {
    throw new Error("Invalid GLB header.");
  }
  const view = new DataView(buf);
  const magic = view.getUint32(0, true);
  const version = view.getUint32(4, true);
  const length = view.getUint32(8, true);
  if (magic !== GLB_MAGIC || version !== 2 || length < 20 || length > buf.byteLength) {
    throw new Error("Invalid GLB header.");
  }
  const json_len = view.getUint32(12, true);
  const json_type = view.getUint32(16, true);
  if (json_type !== GLB_CHUNK_JSON || 20 + json_len > length) {
    throw new Error("Invalid GLB JSON chunk.");
  }
  let bin_len: number | null = null;
  let off = 20 + json_len;
  while (off < length) {
    if (off + 8 > length) {
      throw new Error("Truncated GLB chunk.");
    }
    const chunk_len = view.getUint32(off, true);
    const chunk_type = view.getUint32(off + 4, true);
    off += 8;
    if (off + chunk_len > length) {
      throw new Error("GLB chunk exceeds file length.");
    }
    if (chunk_type === GLB_CHUNK_BIN) {
      bin_len = chunk_len;
    }
    off += chunk_len;
  }
  let gltf: unknown;
  try {
    gltf = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 20, json_len)));
  } catch {
    throw new Error("Invalid GLB JSON.");
  }
  if (!is_rec(gltf)) {
    throw new Error("Invalid GLB JSON.");
  }

  const buffer_lens: number[] = [];
  if (gltf.buffers !== undefined) {
    if (!Array.isArray(gltf.buffers)) {
      throw new Error("Invalid GLB buffers.");
    }
    for (let i = 0; i < gltf.buffers.length; i++) {
      const b: unknown = gltf.buffers[i];
      if (!is_rec(b) || !is_uint(b.byteLength)) {
        throw new Error("Invalid GLB buffer.");
      }
      if (b.uri !== undefined) {
        if (!is_data_uri(b.uri)) {
          throw new Error("External buffer URIs are not allowed in GLB previews.");
        }
        if (b.byteLength > MAX_PREVIEW_BYTES) {
          throw new Error("GLB buffer is too large to preview.");
        }
      } else {
        if (i !== 0 || bin_len === null || b.byteLength > bin_len) {
          throw new Error("GLB buffer exceeds binary chunk size.");
        }
      }
      buffer_lens.push(b.byteLength);
    }
  }

  const bv_lens: number[] = [];
  const bv_strides: Array<number | undefined> = [];
  if (gltf.bufferViews !== undefined) {
    if (!Array.isArray(gltf.bufferViews)) {
      throw new Error("Invalid GLB bufferViews.");
    }
    for (const bv of gltf.bufferViews) {
      if (!is_rec(bv) || !is_uint(bv.buffer) || bv.buffer >= buffer_lens.length || !is_uint(bv.byteLength)) {
        throw new Error("Invalid GLB bufferView.");
      }
      const byte_offset = bv.byteOffset === undefined ? 0 : bv.byteOffset;
      if (!is_uint(byte_offset) || byte_offset + bv.byteLength > buffer_lens[bv.buffer]) {
        throw new Error("GLB bufferView exceeds buffer bounds.");
      }
      let stride: number | undefined;
      if (bv.byteStride !== undefined) {
        if (!is_uint(bv.byteStride) || bv.byteStride < 4 || bv.byteStride > 252) {
          throw new Error("Invalid GLB bufferView stride.");
        }
        stride = bv.byteStride;
      }
      bv_lens.push(bv.byteLength);
      bv_strides.push(stride);
    }
  }

  if (gltf.images !== undefined) {
    if (!Array.isArray(gltf.images)) {
      throw new Error("Invalid GLB images.");
    }
    for (const img of gltf.images) {
      if (!is_rec(img)) {
        throw new Error("Invalid GLB image.");
      }
      if (img.uri !== undefined && !is_data_uri(img.uri)) {
        throw new Error("External image URIs are not allowed in GLB previews.");
      }
      if (img.bufferView !== undefined && (!is_uint(img.bufferView) || img.bufferView >= bv_lens.length)) {
        throw new Error("Invalid GLB image bufferView.");
      }
    }
  }

  if (gltf.accessors !== undefined) {
    if (!Array.isArray(gltf.accessors)) {
      throw new Error("Invalid GLB accessors.");
    }
    let total_elements = 0;
    let total_bytes = 0;
    for (const acc of gltf.accessors) {
      if (!is_rec(acc) || typeof acc.type !== "string" || typeof acc.componentType !== "number" || !is_uint(acc.count)) {
        throw new Error("Invalid GLB accessor.");
      }
      const item_size = GLTF_TYPE_SIZES[acc.type];
      const elem_bytes = GLTF_COMP_BYTES[acc.componentType];
      if (item_size === undefined || elem_bytes === undefined) {
        throw new Error("Invalid GLB accessor type.");
      }
      const elems = acc.count * item_size;
      const bytes = elems * elem_bytes;
      total_elements += elems;
      total_bytes += bytes;
      if (!Number.isSafeInteger(total_elements) || total_elements > MAX_GLB_ACCESSOR_ELEMENTS || !Number.isSafeInteger(total_bytes) || total_bytes > MAX_GLB_ACCESSOR_BYTES) {
        throw new Error("3D model geometry is too large to preview.");
      }
      if (acc.bufferView !== undefined) {
        if (!is_uint(acc.bufferView) || acc.bufferView >= bv_lens.length) {
          throw new Error("Invalid GLB accessor bufferView.");
        }
        const byte_offset = acc.byteOffset === undefined ? 0 : acc.byteOffset;
        if (!is_uint(byte_offset)) {
          throw new Error("Invalid GLB accessor offset.");
        }
        const bv_len = bv_lens[acc.bufferView];
        const stride = bv_strides[acc.bufferView];
        const item_bytes = item_size * elem_bytes;
        if (stride !== undefined && stride !== item_bytes) {
          if (acc.count > 0 && byte_offset + (acc.count - 1) * stride + item_bytes > bv_len) {
            throw new Error("GLB accessor exceeds bufferView bounds.");
          }
        } else if (byte_offset + bytes > bv_len) {
          throw new Error("GLB accessor exceeds bufferView bounds.");
        }
      }
      if (acc.sparse !== undefined) {
        if (!is_rec(acc.sparse) || !is_uint(acc.sparse.count) || acc.sparse.count > acc.count || !is_rec(acc.sparse.indices) || !is_rec(acc.sparse.values)) {
          throw new Error("Invalid GLB sparse accessor.");
        }
        const idx = acc.sparse.indices;
        const val = acc.sparse.values;
        if (!is_uint(idx.bufferView) || idx.bufferView >= bv_lens.length || typeof idx.componentType !== "number") {
          throw new Error("Invalid GLB sparse indices.");
        }
        const idx_bytes = GLTF_SPARSE_INDEX_BYTES[idx.componentType];
        const idx_off = idx.byteOffset === undefined ? 0 : idx.byteOffset;
        if (idx_bytes === undefined || !is_uint(idx_off) || idx_off + acc.sparse.count * idx_bytes > bv_lens[idx.bufferView]) {
          throw new Error("GLB sparse indices exceed bufferView bounds.");
        }
        const val_off = val.byteOffset === undefined ? 0 : val.byteOffset;
        if (!is_uint(val.bufferView) || val.bufferView >= bv_lens.length || !is_uint(val_off) || val_off + acc.sparse.count * item_size * elem_bytes > bv_lens[val.bufferView]) {
          throw new Error("GLB sparse values exceed bufferView bounds.");
        }
      }
    }
  }
}

function needs_normals(geo: THREE.BufferGeometry): boolean {
  const norm = geo.getAttribute("normal");
  if (norm === undefined || norm.count === 0) {
    return true;
  }
  for (let i = 0; i < norm.count; i++) {
    const x = norm.getX(i);
    const y = norm.getY(i);
    const z = norm.getZ(i);
    const len2 = x * x + y * y + z * z;
    if (!Number.isFinite(len2) || len2 < 1e-12) {
      return true;
    }
  }
  return false;
}

async function load_object(src: string, signal: AbortSignal): Promise<THREE.Object3D> {
  const buf = await fetch_bounded(src, signal);
  if (buf.byteLength === 0) {
    throw new Error("3D model file is empty.");
  }
  const ext = src.split("?")[0].split(".").pop()?.toLowerCase() ?? "";
  if (ext === "glb") {
    validate_glb(buf);
    const manager = new THREE.LoadingManager();
    manager.setURLModifier((url) => {
      if (!/^(?:blob:|data:[^,\s]*,)/i.test(url)) {
        throw new Error("External resource URLs are not allowed in GLB previews.");
      }
      return url;
    });
    const loader = new GLTFLoader(manager);
    const gltf = await new Promise<{ scene: THREE.Group }>((ok, no) => {
      loader.parse(buf, "", ok, (err: unknown) => no(err instanceof Error ? err : new Error(typeof err === "string" ? err : "Invalid GLB file.")));
    });
    return gltf.scene;
  }
  if (ext === "stl") {
    validate_stl(buf);
    const geo = new STLLoader().parse(buf);
    const pos = geo.getAttribute("position");
    if (pos === undefined || pos.count === 0) {
      geo.dispose();
      throw new Error("Invalid or empty STL mesh.");
    }
    const recompute_normals = needs_normals(geo);
    geo.rotateX(-Math.PI / 2);
    if (recompute_normals) {
      geo.computeVertexNormals();
    }
    const has_colors = geo.hasAttribute("color");
    const mat = new THREE.MeshStandardMaterial(
      has_colors
        ? { color: 0xffffff, roughness: 0.62, metalness: 0.1, vertexColors: true }
        : { color: 0x565e6b, roughness: 0.72, metalness: 0.08, envMapIntensity: 0.25 },
    );
    return new THREE.Mesh(geo, mat);
  }
  throw new Error("Unsupported 3D model format.");
}

function center_and_fit(object: THREE.Object3D, camera: THREE.PerspectiveCamera, controls: OrbitControls): THREE.Group {
  const box = new THREE.Box3().setFromObject(object);
  if (box.isEmpty() || !is_finite_vec(box.min) || !is_finite_vec(box.max)) {
    throw new Error("3D model has no valid geometry.");
  }
  const center = box.getCenter(new THREE.Vector3());
  const sphere = box.getBoundingSphere(new THREE.Sphere());
  const radius = Math.max(sphere.radius, 1e-6);

  const root = new THREE.Group();
  object.position.sub(center);
  root.add(object);

  const vfov = THREE.MathUtils.degToRad(camera.fov);
  const hfov = 2 * Math.atan(Math.tan(vfov / 2) * Math.max(camera.aspect, 0.5));
  const dist = (radius / Math.sin(Math.min(vfov, hfov) / 2)) * 1.15;

  camera.near = Math.max(radius * 0.005, dist * 0.001);
  camera.far = Math.max(dist * 25, radius * 100);
  camera.position.copy(CAM_DIR).multiplyScalar(dist);
  camera.lookAt(0, 0, 0);
  camera.updateProjectionMatrix();

  controls.target.set(0, 0, 0);
  controls.minDistance = radius * 0.35;
  controls.maxDistance = dist * 8;
  controls.update();
  controls.saveState();
  return root;
}

function is_finite_vec(v: THREE.Vector3): boolean {
  return Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
}

async function activate(viewer: Viewer): Promise<void> {
  if (viewer.state === "live" || viewer.state === "loading" || viewer.state === "error") {
    return;
  }
  const had_snap = viewer.state === "frozen";
  const token = ++viewer.seq;
  viewer.state = "loading";
  viewer.el.classList.remove("err");
  viewer.abort?.abort();
  const abort = new AbortController();
  viewer.abort = abort;
  if (!had_snap) {
    viewer.note.textContent = "Loading 3D model…";
    viewer.note.hidden = false;
  }

  let object: THREE.Object3D;
  let acquired = false;
  try {
    await acquire(abort.signal);
    acquired = true;
    object = await load_object(viewer.src, abort.signal);
  } catch (err) {
    if (abort.signal.aborted || viewer.seq !== token || !viewer.el.isConnected) {
      return;
    }
    const label = viewer.name || "this 3D model";
    const msg = err instanceof PreviewLimitError
      ? "Preview skipped: " + label + " " + err.message + ". Use the download button to save it."
      : "Could not display " + (viewer.name || "3D model") + ": " + (err instanceof Error ? err.message : String(err));
    fail_viewer(viewer, msg);
    return;
  } finally {
    if (acquired) {
      release();
    }
  }
  if (abort.signal.aborted || viewer.seq !== token || !viewer.el.isConnected) {
    dispose_object(object);
    return;
  }

  evict_if_full(viewer);

  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "default" });
  } catch {
    dispose_object(object);
    fail_viewer(viewer, "WebGL is unavailable to display " + (viewer.name || "this 3D model") + ".");
    return;
  }

  renderer.setClearColor(0x000000, 0);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.92;

  const rect = viewer.stage.getBoundingClientRect();
  const w = Math.max(1, Math.floor(rect.width));
  const h = Math.max(1, Math.floor(rect.height));
  const aspect = rect.width > 1 && rect.height > 1 ? rect.width / rect.height : 1;
  renderer.setSize(w, h, false);

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  const env_scene = new RoomEnvironment();
  const env = pmrem.fromScene(env_scene, 0.04);
  env_scene.dispose();
  pmrem.dispose();
  scene.environment = env.texture;

  const hemi = new THREE.HemisphereLight(0xffffff, 0x555566, 0.35);
  const key = new THREE.DirectionalLight(0xffffff, 0.75);
  key.position.set(1.5, 2.5, 2);
  const fill = new THREE.DirectionalLight(0xc8d8f0, 0.25);
  fill.position.set(-2, -1, -1.5);
  scene.add(hemi, key, fill);

  const camera = new THREE.PerspectiveCamera(40, aspect, 0.01, 1000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;

  let group: THREE.Group;
  try {
    group = center_and_fit(object, camera, controls);
  } catch (err) {
    dispose_object(object);
    controls.dispose();
    env.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    fail_viewer(viewer, "Could not display " + (viewer.name || "3D model") + ": " + (err instanceof Error ? err.message : String(err)));
    return;
  }
  scene.add(group);

  if (viewer.saved !== null) {
    camera.position.copy(viewer.saved.pos);
    controls.target.copy(viewer.saved.target);
    controls.update();
    viewer.saved = null;
  }

  const prev_pos = new THREE.Vector3();
  const prev_target = new THREE.Vector3();
  const on_lost = (ev: Event) => {
    ev.preventDefault();
    if (viewer.gpu?.renderer === renderer) {
      dispose_gpu(viewer);
      viewer.stage.replaceChildren();
      viewer.state = "idle";
    }
  };
  renderer.domElement.addEventListener("webglcontextlost", on_lost);

  let updating = false;
  const gpu: Gpu = {
    renderer,
    scene,
    camera,
    controls,
    env,
    raf: 0,
    settling: 0,
    dragging: false,
    schedule: (frames = 1) => {
      gpu.settling = Math.max(gpu.settling, frames);
      if (gpu.raf === 0 && viewer.gpu === gpu) {
        gpu.raf = requestAnimationFrame(tick);
      }
    },
    on_lost,
  };

  const tick = () => {
    gpu.raf = 0;
    if (viewer.gpu !== gpu) {
      return;
    }
    prev_pos.copy(camera.position);
    prev_target.copy(controls.target);
    updating = true;
    try {
      controls.update();
    } finally {
      updating = false;
    }
    renderer.render(scene, camera);
    const moved = prev_pos.distanceToSquared(camera.position) > 1e-10 || prev_target.distanceToSquared(controls.target) > 1e-10;
    if (gpu.dragging) {
      gpu.schedule(0);
    } else if (moved && gpu.settling > 0) {
      gpu.settling--;
      if (gpu.settling > 0) {
        gpu.schedule(0);
      }
    } else {
      gpu.settling = 0;
    }
  };

  controls.addEventListener("start", () => {
    touch(viewer);
    gpu.dragging = true;
    gpu.schedule(2);
  });
  controls.addEventListener("change", () => {
    if (!updating) {
      gpu.schedule(2);
    }
  });
  controls.addEventListener("end", () => {
    gpu.dragging = false;
    gpu.schedule(45);
  });

  viewer.gpu = gpu;
  ACTIVE.push(viewer);
  viewer.state = "live";
  viewer.abort = null;
  viewer.el.classList.remove("err");
  viewer.note.hidden = true;
  viewer.note.textContent = "";
  viewer.reset_btn.hidden = false;

  renderer.render(scene, camera);
  viewer.stage.replaceChildren(renderer.domElement);
}

function dispose_object(object: THREE.Object3D): void {
  const materials = new Set<{ dispose: () => void }>();
  const textures = new Set<{ image?: unknown; dispose: () => void }>();
  const bitmaps = new Set<ImageBitmap>();
  object.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.Line || obj instanceof THREE.Points) {
      const geo: unknown = obj.geometry;
      if (geo instanceof THREE.BufferGeometry) {
        geo.dispose();
      }
      const raw: unknown = obj.material;
      const mats: unknown[] = Array.isArray(raw) ? raw : [raw];
      for (const mat of mats) {
        if (mat instanceof THREE.Material) {
          materials.add(mat);
        }
      }
    }
  });
  for (const mat of materials) {
    for (const val of Object.values(mat)) {
      if (val instanceof THREE.Texture) {
        textures.add(val);
      }
    }
    mat.dispose();
  }
  for (const tex of textures) {
    const img: unknown = tex.image;
    if (typeof ImageBitmap !== "undefined" && img instanceof ImageBitmap) {
      bitmaps.add(img);
    }
    tex.dispose();
  }
  for (const bmp of bitmaps) {
    bmp.close();
  }
}
