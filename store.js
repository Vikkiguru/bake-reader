// IndexedDB storage, on this device only.
//
// Schema history (never delete data in an upgrade):
//   v1  kv: library list, book PDFs, recipe-index cache, search text cache
//   v2  + recipes: checked recipe records, keyed "<book fingerprint>|<recipe id>"
//       + videos:  finished videos (blob, chapters, captions, quality review)
//       + clips:   picture clips from a video provider, kept so a retry never pays twice
export const DB_VERSION = 2;

let opening;
// While an older copy of the app is open elsewhere (another tab, window or the home-screen app),
// the browser holds this upgrade until that copy closes. Older versions don't close themselves,
// so tell the person, keep waiting, and carry on by itself once it's closed.
function blockedBanner(show) {
  if (typeof document === "undefined") return;
  let b = document.getElementById("db-blocked");
  if (!show) { b?.remove(); return; }
  if (b) return;
  b = document.createElement("div");
  b.id = "db-blocked";
  b.setAttribute("role", "alert");
  b.style.cssText = "position:fixed;left:12px;right:12px;bottom:12px;z-index:2147483647;max-width:640px;margin:0 auto;padding:14px 16px;border-radius:14px;background:#7a3b14;color:#fff8ef;font:15px/1.45 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.3)";
  b.innerHTML = "<strong>One step to finish updating:</strong> an older copy of this app is still open in another tab, window or the home-screen app. Close it (fully close the home-screen app too). This page will then carry on by itself; nothing you added is lost.";
  document.body.append(b);
}
function open() {
  return (opening ||= new Promise((res, rej) => {
    const r = indexedDB.open("bake-reader", DB_VERSION);
    r.onupgradeneeded = (e) => {
      const d = r.result;
      const from = e.oldVersion;
      if (from < 1) d.createObjectStore("kv");
      if (from < 2) {
        d.createObjectStore("recipes", { keyPath: "key" }).createIndex("fp", "fp");
        d.createObjectStore("videos", { keyPath: "key" }).createIndex("fp", "fp");
        d.createObjectStore("clips", { keyPath: "key" }).createIndex("owner", "owner");
      }
    };
    r.onsuccess = () => {
      blockedBanner(false);
      // A newer version opened elsewhere: step aside so it can upgrade, then reload into it.
      r.result.onversionchange = () => { r.result.close(); location.reload(); };
      res(r.result);
    };
    r.onerror = () => { blockedBanner(false); opening = null; rej(r.error); };
    // Not an error: the request stays open and succeeds once the older copy closes.
    r.onblocked = () => blockedBanner(true);
  }));
}

function tx(store, mode, fn) {
  return open().then((d) => new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => res(req && req.result);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error("Storage transaction aborted"));
  }));
}

export const db = {
  get: (k) => tx("kv", "readonly", (s) => s.get(k)),
  set: (k, v) => tx("kv", "readwrite", (s) => s.put(v, k)),
  del: (k) => tx("kv", "readwrite", (s) => s.delete(k)),
  keys: (prefix) => tx("kv", "readonly", (s) => s.getAllKeys(IDBKeyRange.bound(prefix, prefix + "￿"))),
};

const table = (name, indexName) => ({
  get: (key) => tx(name, "readonly", (s) => s.get(key)),
  put: (rec) => tx(name, "readwrite", (s) => s.put(rec)),
  del: (key) => tx(name, "readwrite", (s) => s.delete(key)),
  by: (value) => tx(name, "readonly", (s) => s.index(indexName).getAll(value)),
  keysBy: (value) => tx(name, "readonly", (s) => s.index(indexName).getAllKeys(value)),
  all: () => tx(name, "readonly", (s) => s.getAll()),
  delBy: async (value) => {
    const keys = await tx(name, "readonly", (s) => s.index(indexName).getAllKeys(value));
    for (const k of keys) await tx(name, "readwrite", (s) => s.delete(k));
    return keys.length;
  },
});
export const recipesDb = table("recipes", "fp");
export const videosDb = table("videos", "fp");
export const clipsDb = table("clips", "owner");

export const local = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};

export const isQuotaError = (e) => e && (e.name === "QuotaExceededError" || /quota/i.test(e.message || ""));

// Short, stable id from text (FNV-1a, 52 bits).
export function hashId(s) {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ c, 2246822519) >>> 0;
  }
  return (h1.toString(36) + (h2 & 0xfffff).toString(36)).padStart(10, "0");
}
