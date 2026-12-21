const CACHE = "ki-shell-{build}";
const FACES = "ki-faces";
const SHELL = ["/", "/app.js", "/style.css", "/favicon.svg", "/mark.svg", "/manifest.webmanifest", "/icon-192.png", "/icon-512.png", "/icon-maskable-192.png", "/icon-maskable-512.png"];
const PAGES = ["/", "/settings", "/account", "/tree", "/new"];
const HEAD  = /^\/heads\/head-\d\d\.svg$/;
// an agent's replies in its one notification, newest first (#178)
const SHOWN = 5;

let warming = null;

function warm() {
  if (warming !== null) {
    return warming;
  }
  warming = (async () => {
    try {
      const cache = await caches.open(CACHE);
      const have = new Set((await cache.keys()).map((req) => {
        const u = new URL(req.url);
        return u.pathname + u.search;
      }));
      const missing = SHELL.filter((path) => !have.has(path));
      if (missing.length === 0) {
        return;
      }
      await Promise.allSettled(missing.map(async (path) => {
        const res = await fetch(path, { cache: "no-cache" });
        if (res.ok) {
          await cache.put(path, res);
        }
      }));
    } catch {}
  })().finally(() => {
    warming = null;
  });
  return warming;
}

self.addEventListener("install", (ev) => {
  ev.waitUntil(warm().then(() => self.skipWaiting()));
});

self.addEventListener("activate", (ev) => {
  ev.waitUntil(
    Promise.all([
      caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE && key !== FACES).map((key) => caches.delete(key)))),
      warm(),
    ]).then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (ev) => {
  const req = ev.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin) {
    return;
  }
  const page = req.mode === "navigate" && (PAGES.includes(url.pathname) || /^\/a\/[a-z0-9]+(\/edit|\/s\/[A-Za-z]+)?$/.test(url.pathname));
  if (page || SHELL.includes(url.pathname) || HEAD.test(url.pathname)) {
    ev.respondWith(kept(req, page ? "/" : url.pathname));
    if (page) {
      ev.waitUntil(warm());
    }
    return;
  }
  if (req.destination === "image" && url.pathname.startsWith("/media/") && url.search === "" && !req.headers.has("range")) {
    ev.respondWith(face(req, url.pathname));
  }
});

// a page or shell file comes from the cache at once, as it is this build's
// (#185): a new build is a new worker, which caches its own; one the cache
// lacks comes from the network, and is kept
async function kept(req, key) {
  let cache = null;
  try {
    cache = await caches.open(CACHE);
    const had = await cache.match(key);
    if (had !== undefined) {
      return had;
    }
  } catch {}
  const res = await fetch(req.mode === "navigate" ? req.url : req, { cache: "no-cache" });
  if (res.ok && cache !== null) {
    try {
      await cache.put(key, res.clone());
    } catch {}
  }
  return res;
}

async function face(req, key) {
  try {
    const had = await caches.match(key, { cacheName: FACES });
    if (had !== undefined) {
      return had;
    }
  } catch {}
  return fetch(req);
}

// a reply of an agent: its name, chat, and picture, with Ki's mark in the
// status bar
self.addEventListener("push", (ev) => {
  let msg = {};
  try {
    msg = ev.data?.json() ?? {};
  } catch {}
  ev.waitUntil(notify(msg));
});

// every push shows: the server pushes none for a chat in view (#178).
// Pushes show one after another, each after the one before, failed or not:
// one that read an agent's notification while another was shown lost the
// other's line, even of another agent's
let showing = Promise.resolve();

function notify(msg) {
  showing = showing.catch(() => {}).then(() => show(msg));
  return showing;
}

function icon_url(raw) {
  if (typeof raw !== "string") {
    return "/icon-maskable-192.png";
  }
  try {
    const u = new URL(raw, self.location.origin);
    if (u.origin !== self.location.origin) {
      return "/icon-maskable-192.png";
    }
    if (u.pathname === "/icon-maskable-192.png" || u.pathname.startsWith("/heads/") || u.pathname.startsWith("/media/")) {
      return u.pathname;
    }
  } catch {}
  return "/icon-maskable-192.png";
}

// a push sent again (its first answer timed out) shows its line once
async function show(msg) {
  const url = typeof msg.url === "string" ? msg.url : "/";
  const tag = String(msg.tag ?? "ki");
  const text = String(msg.text ?? "");
  const icon = icon_url(msg.icon);
  const had = (await self.registration.getNotifications({ tag })).flatMap((n) => n.body.split("\n")).filter((line) => line !== text);
  const body = [text, ...had].slice(0, SHOWN).join("\n");
  await self.registration.showNotification(String(msg.title ?? "Ki"), { body, tag, renotify: true, icon, badge: "/badge.png", data: { url } });
}

// the push service renewed the subscription: the server gets the new one
// (#152)
self.addEventListener("pushsubscriptionchange", (ev) => {
  ev.waitUntil((async () => {
    const options = ev.oldSubscription?.options;
    const sub = ev.newSubscription ?? (options === undefined ? null : await self.registration.pushManager.subscribe(options));
    if (sub !== null) {
      await fetch("/api/webpush", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sub.toJSON()) });
    }
  })());
});

self.addEventListener("notificationclick", (ev) => {
  ev.notification.close();
  ev.waitUntil(open_chat(ev.notification.data?.url ?? "/"));
});

// an open app goes there itself, so its history stays one stack
async function open_chat(url) {
  const [tab] = await self.clients.matchAll({ type: "window" });
  if (tab === undefined) {
    return self.clients.openWindow(url);
  }
  await tab.focus();
  return tab.postMessage({ go: url });
}
