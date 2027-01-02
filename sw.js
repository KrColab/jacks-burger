/* =====================================================================
   Service Worker pre Jack's Burger Admin PWA (iPhone Safari + notifikácie)
   ===================================================================== */

const CACHE_NAME = "jacks-admin-v82";
const PRECACHE = [
  "/admin/",
  "/admin-prices/",
  "/css/style.css?v=33",
  "/css/admin.css?v=63",
  "/js/data.js?v=59",
  "/js/firebase-config.js?v=48",
  "/js/prices-sync.js?v=41",
  "/js/schedule-sync.js?v=56",
  "/js/printer.js?v=53",
  "/js/admin.js?v=66",
  "/js/admin-prices.js?v=63",
  "/assets/fonts/inter-latin-ext.woff2",
  "/assets/fonts/inter-latin.woff2",
  "/assets/fonts/oswald-latin-ext.woff2",
  "/assets/fonts/oswald-latin.woff2",
  "/assets/logo.webp",
  "/assets/logo.png",
  "/assets/icon-192.png",
  "/assets/icon-512.png",
  "/manifest.json"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(PRECACHE.map((u) => cache.add(u).catch(() => {})))
    )
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  // Nikdy nezasahuj do externých API (Firebase Auth, Firestore, Google Fonts…)
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(req, { cache: "no-cache" })
      .then((res) => {
        if (res && res.status === 200 && res.type === "basic") {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (/\/admin(\.html)?(\/|$|[?#])/.test(client.url) && "focus" in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow("/admin/");
      }
    })
  );
});
