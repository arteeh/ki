import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";

const MAX_ACTIVE = 6;
const CAM_DIR = new THREE.Vector3(0.65, 0.45, 0.95).normalize();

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
  env: THREE.Texture;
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

function dispose_material(mat: { dispose: () => void }): void {
  for (const val of Object.values(mat)) {
    if (val instanceof THREE.Texture) {
      val.dispose();
    }
  }
  mat.dispose();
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

async function load_object(src: string, signal: AbortSignal): Promise<THREE.Object3D> {
  const res = await fetch(src, { signal });
  if (!res.ok) {
    throw new Error("Could not load 3D model (HTTP " + res.status + ").");
  }
  const buf = await res.arrayBuffer();
  if (buf.byteLength === 0) {
    throw new Error("3D model file is empty.");
  }
  const ext = src.split("?")[0].split(".").pop()?.toLowerCase() ?? "";
  if (ext === "glb") {
    const loader = new GLTFLoader();
    const gltf = await new Promise<{ scene: THREE.Group }>((ok, no) => {
      loader.parse(buf, "", ok, (err: unknown) => no(err instanceof Error ? err : new Error(typeof err === "string" ? err : "Invalid GLB file.")));
    });
    return gltf.scene;
  }
  if (ext === "stl") {
    const geo = new STLLoader().parse(buf);
    const pos = geo.getAttribute("position");
    if (pos === undefined || pos.count === 0) {
      geo.dispose();
      throw new Error("Invalid or empty STL mesh.");
    }
    if (!geo.hasAttribute("normal")) {
      geo.computeVertexNormals();
    }
    const has_colors = geo.hasAttribute("color");
    const mat = new THREE.MeshStandardMaterial({
      color: has_colors ? 0xffffff : 0xa4acb8,
      roughness: 0.62,
      metalness: 0.1,
      vertexColors: has_colors,
    });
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
  viewer.abort?.abort();
  const abort = new AbortController();
  viewer.abort = abort;
  if (!had_snap) {
    viewer.note.textContent = "Loading 3D model…";
    viewer.note.hidden = false;
  }

  let object: THREE.Object3D;
  try {
    object = await load_object(viewer.src, abort.signal);
  } catch (err) {
    if (abort.signal.aborted || viewer.seq !== token || !viewer.el.isConnected) {
      return;
    }
    fail_viewer(viewer, "Could not display " + (viewer.name || "3D model") + ": " + (err instanceof Error ? err.message : String(err)));
    return;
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
  const aspect = rect.width > 1 && rect.height > 1 ? rect.width / rect.height : 4 / 3;
  renderer.setSize(w, h, false);

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  const env_scene = new RoomEnvironment();
  const env = pmrem.fromScene(env_scene, 0.04).texture;
  env_scene.dispose();
  pmrem.dispose();
  scene.environment = env;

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
    controls.update();
    renderer.render(scene, camera);
    const moved = prev_pos.distanceToSquared(camera.position) > 1e-10 || prev_target.distanceToSquared(controls.target) > 1e-10;
    if (gpu.dragging || (moved && gpu.settling > 0)) {
      if (!gpu.dragging) {
        gpu.settling--;
      }
      gpu.raf = requestAnimationFrame(tick);
    }
  };

  controls.addEventListener("start", () => {
    touch(viewer);
    gpu.dragging = true;
    gpu.schedule(2);
  });
  controls.addEventListener("change", () => gpu.schedule(2));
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
          dispose_material(mat);
        }
      }
    }
  });
}
