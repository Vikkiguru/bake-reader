// Offline support: cache the app's own files only. Books, recipes and videos live in
// IndexedDB, never here; the video API (/api/) is never cached.
const CACHE = "bake-reader-v10";
const FILES = ["./", "index.html", "style.css", "app.js", "parse.js", "store.js", "kitchen.js", "recipe-extract.js", "difficulty.js", "video-maker.js", "stopmotion.js", "scale.js", "home.js", "logo.jpg", "zip-import.js", "manifest.webmanifest", "icon.svg", "icon-180.png", "icon-512.png", "vendor/pdf.min.mjs", "vendor/pdf.worker.min.mjs"];
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
// Network first (so updates arrive), falling back to the cache when offline.
self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin || url.pathname.includes("/api/")) return;
  e.respondWith(
    fetch(req, { cache: "no-cache" }).then((res) => { // revalidate so updates arrive promptly
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match("index.html")))
  );
});
