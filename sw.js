/* =====================================================================
   Service Worker pre Jack's Burger Admin PWA (iPhone Safari + notifikácie)
   ===================================================================== */

const CACHE_NAME = "jacks-admin-v41";
const PRECACHE = [
  "./admin.html",
  "./admin-prices.html",
  "./css/style.css",
  "./css/admin.css?v=41",
  "./js/data.js?v=27",
  "./js/firebase-config.js?v=40",
  "./js/prices-sync.js?v=40",
  "./js/printer.js?v=37",
  "./js/admin.js?v=41",
  "./js/admin-prices.js?v=40",
  "./assets/logo.png",
  "./assets/icon-192.png",
  "./assets/icon-512.png",
  "./manifest.json"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE).catch(() => {}))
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
        if (client.url.includes("admin.html") && "focus" in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow("./admin.html");
      }
    })
  );
});
