import * as pdfjs from "./vendor/pdf.min.mjs";
import { itemsToLines, findRefs, rangeBox, parseRecipeIndex } from "./parse.js";

pdfjs.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdf.worker.min.mjs", import.meta.url).href;

const CACHE_VERSION = 4; // bump when parsing logic changes
const $ = (s) => document.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const k of kids) n.append(k);
  return n;
};

/* ---------------- Storage (IndexedDB, this device only) ---------------- */
const db = (() => {
  let p;
  const open = () =>
    (p ||= new Promise((res, rej) => {
      const r = indexedDB.open("bake-reader", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("kv");
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
  const tx = async (mode, fn) => {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction("kv", mode);
      const req = fn(t.objectStore("kv"));
      t.oncomplete = () => res(req && req.result);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error);
    });
  };
  return {
    get: (k) => tx("readonly", (s) => s.get(k)),
    set: (k, v) => tx("readwrite", (s) => s.put(v, k)),
    del: (k) => tx("readwrite", (s) => s.delete(k)),
  };
})();
const local = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

/* ---------------- State ---------------- */
const S = {
  doc: null,
  fp: "",
  labels: [],            // pdf index -> book page label
  labelToIndex: new Map(),
  baseSize: { w: 612, h: 792 },
  sizes: new Map(),      // index -> {w,h} in PDF units when known
  lines: new Map(),      // index -> text lines (cache)
  zoom: 1,
  pages: [],             // main viewer page elements
  backStack: [],
  recipes: [],
  pageText: null,        // array of strings for search
  current: 0,
};

/* ---------------- Boot ---------------- */
queueMicrotask(init); // after the whole module has loaded

async function init() {
  applySizes();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  $("#file").addEventListener("change", (e) => e.target.files[0] && loadFile(e.target.files[0]));
  let stored = null;
  try { stored = await db.get("book"); } catch {}
  if (stored) {
    try { await openBook(stored); return; } catch (e) { console.error(e); }
  }
  showWelcome();
}

function showWelcome(msg = "", isErr = false) {
  $("#app").hidden = true;
  $("#welcome").hidden = false;
  const s = $("#welcome-status");
  s.textContent = msg;
  s.classList.toggle("err", isErr);
}

async function loadFile(file) {
  if (!/pdf$/i.test(file.type) && !/\.pdf$/i.test(file.name)) {
    showWelcome("That file isn't a PDF. Pick the book's .pdf file.", true);
    return;
  }
  loading(true, "Saving the book on this device…");
  try {
    try { await navigator.storage?.persist?.(); } catch {}
    const blob = file.slice(0, file.size, "application/pdf");
    await db.set("book", blob);
    await db.set("bookName", file.name);
    await openBook(blob);
  } catch (e) {
    console.error(e);
    loading(false);
    showWelcome("Couldn't open that PDF: " + (e.message || e), true);
  }
}

async function openBook(blob) {
  loading(true, "Opening book…");
  const data = new Uint8Array(await blob.arrayBuffer());
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false }).promise;
  S.doc = doc;
  S.fp = (doc.fingerprints && doc.fingerprints[0]) || String(doc.numPages);
  const labels = (await doc.getPageLabels().catch(() => null)) || [];
  S.labels = Array.from({ length: doc.numPages }, (_, i) => labels[i] || String(i + 1));
  S.labelToIndex = new Map();
  S.labels.forEach((l, i) => { if (!S.labelToIndex.has(l)) S.labelToIndex.set(l, i); });

  const sample = await doc.getPage(Math.min(doc.numPages, 40));
  const v = sample.getViewport({ scale: 1 });
  S.baseSize = { w: v.width, h: v.height };

  const meta = await doc.getMetadata().catch(() => null);
  const name = (await db.get("bookName").catch(() => "")) || "";
  const title = (meta?.info?.Title || "").trim() || name.replace(/\.pdf$/i, "") || "Your book";
  $("#book-title").textContent = title;
  document.title = title + " · Bake Reader";

  S.zoom = local.get("zoom") || 1;
  $("#welcome").hidden = true;
  $("#app").hidden = false;
  buildViewer();
  wireUi();
  await buildRecipes();
  buildToc();

  const fromHash = parseHash();
  const last = local.get("last:" + S.fp);
  const start = fromHash ?? (last != null ? last : firstContentPage());
  goTo(start, { record: false, instant: true });
  loading(false);
  if (window.innerWidth >= 1100) $("#app").classList.add("nav-pinned"), $("#nav").classList.add("open");
}

function firstContentPage() {
  return S.labelToIndex.get("1") ?? 0;
}

function loading(on, text) {
  $("#loading").hidden = !on;
  if (text) $("#loading-text").textContent = text;
}

/* ---------------- Page geometry ---------------- */
function viewerWidth(container) {
  const avail = container.clientWidth - 16;
  return Math.max(260, Math.min(avail, 900)) * (container === $("#viewer") ? S.zoom : 1);
}
function sizeFor(i) { return S.sizes.get(i) || S.baseSize; }

function makePage(i, container) {
  const div = el("div", { className: "page" });
  div.dataset.i = i;
  const pn = el("div", { className: "pnum", textContent: "Page " + S.labels[i] });
  div.append(pn);
  layoutPage(div, container);
  return div;
}
function layoutPage(div, container) {
  const i = +div.dataset.i;
  const { w, h } = sizeFor(i);
  const cw = viewerWidth(container);
  div.style.width = cw + "px";
  div.style.height = (cw * h) / w + "px";
}

/* ---------------- Rendering ---------------- */
const renderObserverFor = new WeakMap();

function observe(container, pageEls) {
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) renderPage(e.target, container);
        else releasePage(e.target);
      }
    },
    { root: container, rootMargin: "1200px 0px" }
  );
  pageEls.forEach((p) => io.observe(p));
  renderObserverFor.set(container, io);
}

async function renderPage(div, container) {
  if (div.dataset.state === "rendering" || div.dataset.state === "done") return;
  const token = (div._token = (div._token || 0) + 1);
  div.dataset.state = "rendering";
  const i = +div.dataset.i;
  try {
    const page = await S.doc.getPage(i + 1);
    const v1 = page.getViewport({ scale: 1 });
    const known = S.sizes.get(i);
    if (!known || known.w !== v1.width || known.h !== v1.height) {
      S.sizes.set(i, { w: v1.width, h: v1.height });
      const before = div.offsetTop;
      const oldH = div.offsetHeight;
      layoutPage(div, container);
      const delta = div.offsetHeight - oldH;
      if (delta && before < container.scrollTop) container.scrollTop += delta;
    }
    const cssW = parseFloat(div.style.width);
    const scale = cssW / v1.width;
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const vp = page.getViewport({ scale: scale * dpr });
    const canvas = el("canvas");
    canvas.width = Math.floor(vp.width);
    canvas.height = Math.floor(vp.height);
    await page.render({ canvasContext: canvas.getContext("2d", { alpha: false }), viewport: vp }).promise;
    if (div._token !== token) { canvas.width = canvas.height = 0; return; }
    div.querySelector("canvas")?.remove();
    div.prepend(canvas);
    div.dataset.state = "done";
    await addLinks(div, i, page, scale);
    if (div._pendingHighlight) { highlight(div, div._pendingHighlight); div._pendingHighlight = null; }
  } catch (e) {
    if (div._token === token) div.dataset.state = "";
    console.warn("render failed", i, e);
  }
}

function releasePage(div) {
  div._token = (div._token || 0) + 1;
  const c = div.querySelector("canvas");
  if (c) { c.width = c.height = 0; c.remove(); }
  div.querySelector(".links")?.remove();
  div.dataset.state = "";
}

async function getLines(i, page) {
  if (S.lines.has(i)) return S.lines.get(i);
  page ||= await S.doc.getPage(i + 1);
  const tc = await page.getTextContent();
  const lines = itemsToLines(tc.items);
  S.lines.set(i, lines);
  if (S.lines.size > 60) S.lines.delete(S.lines.keys().next().value);
  return lines;
}

async function addLinks(div, i, page, scale) {
  const lines = await getLines(i, page);
  const v = page.getViewport({ scale });
  const layer = el("div", { className: "links" });
  for (const line of lines) {
    for (const r of findRefs(line)) {
      const target = S.labelToIndex.get(r.from);
      if (target == null || target === i) continue;
      const b = rangeBox(line, r.start, r.end);
      const [x1, y1, x2, y2] = v.convertToViewportRectangle([b.x, b.y, b.x + b.w, b.y + b.h]);
      const a = el("a", { href: "#p=" + r.from, title: "Open page " + r.from + (r.to ? "–" + r.to : "") + " beside this one" });
      a.setAttribute("aria-label", "Open " + r.label);
      Object.assign(a.style, {
        left: Math.min(x1, x2) - 2 + "px", top: Math.min(y1, y2) - 1 + "px",
        width: Math.abs(x2 - x1) + 4 + "px", height: Math.abs(y2 - y1) + 2 + "px",
      });
      a.addEventListener("click", (e) => { e.preventDefault(); openRef(r.from, r.to); });
      layer.append(a);
    }
  }
  div.querySelector(".links")?.remove();
  div.append(layer);
}

/* ---------------- Main viewer ---------------- */
function buildViewer() {
  const viewer = $("#viewer");
  renderObserverFor.get(viewer)?.disconnect();
  viewer.textContent = "";
  S.pages = [];
  const frag = document.createDocumentFragment();
  for (let i = 0; i < S.doc.numPages; i++) {
    const p = makePage(i, viewer);
    S.pages.push(p);
    frag.append(p);
  }
  viewer.append(frag);
  observe(viewer, S.pages);
}

function relayout() {
  const viewer = $("#viewer");
  const keep = S.current;
  const frac = currentOffsetFraction();
  for (const p of S.pages) { releasePage(p); layoutPage(p, viewer); }
  scrollToIndex(keep, frac);
  // Force the observer to re-evaluate.
  renderObserverFor.get(viewer)?.disconnect();
  observe(viewer, S.pages);
  if (!$("#ref").hidden) refreshRefLayout();
}

function currentOffsetFraction() {
  const p = S.pages[S.current];
  if (!p) return 0;
  return ($("#viewer").scrollTop - p.offsetTop) / p.offsetHeight;
}
function scrollToIndex(i, frac = 0) {
  const p = S.pages[i];
  if (!p) return;
  $("#viewer").scrollTop = p.offsetTop - 8 + frac * p.offsetHeight;
}

function goTo(i, { record = true, highlightText = null, instant = false } = {}) {
  i = Math.max(0, Math.min(S.doc.numPages - 1, i));
  if (record) pushBack();
  scrollToIndex(i);
  S.current = i;
  updateIndicator();
  if (highlightText) {
    const div = S.pages[i];
    if (div.dataset.state === "done") highlight(div, highlightText);
    else div._pendingHighlight = highlightText;
  }
  if (!instant) $("#viewer").focus({ preventScroll: true });
}

function pushBack() {
  S.backStack.push({ i: S.current, frac: currentOffsetFraction() });
  if (S.backStack.length > 50) S.backStack.shift();
  $("#back-btn").disabled = false;
}
function goBack() {
  const b = S.backStack.pop();
  if (b) { scrollToIndex(b.i, b.frac); S.current = b.i; updateIndicator(); }
  $("#back-btn").disabled = !S.backStack.length;
}

function updateIndicator() {
  const label = S.labels[S.current];
  $("#page-indicator").textContent = "p. " + label;
  local.set("last:" + S.fp, S.current);
  const h = "#p=" + encodeURIComponent(label);
  if (location.hash !== h) history.replaceState(null, "", h);
}

function trackScroll() {
  const viewer = $("#viewer");
  let raf = 0;
  viewer.addEventListener("scroll", () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      const y = viewer.scrollTop + viewer.clientHeight * 0.3;
      let lo = 0, hi = S.pages.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (S.pages[mid].offsetTop <= y) lo = mid; else hi = mid - 1;
      }
      if (lo !== S.current) { S.current = lo; updateIndicator(); }
    });
  }, { passive: true });
}

function parseHash() {
  const m = location.hash.match(/p=([^&]+)/);
  if (!m) return null;
  const label = decodeURIComponent(m[1]);
  return S.labelToIndex.get(label) ?? null;
}

/* ---------------- Highlight a recipe title on its page ---------------- */
const norm = (s) => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

async function highlight(div, text) {
  const i = +div.dataset.i;
  const lines = await getLines(i);
  const want = norm(text);
  if (!want) return;
  let best = lines.find((l) => norm(l.text) === want)
    || lines.find((l) => norm(l.text).startsWith(want))
    || lines.find((l) => want.startsWith(norm(l.text)) && norm(l.text).length > 6);
  if (!best) return;
  const page = await S.doc.getPage(i + 1);
  const scale = parseFloat(div.style.width) / page.getViewport({ scale: 1 }).width;
  const v = page.getViewport({ scale });
  const [x1, y1, x2, y2] = v.convertToViewportRectangle([best.x - 4, best.y - best.h * 0.35, best.x2 + 4, best.y + best.h * 1.05]);
  const hl = el("div", { className: "hl" });
  Object.assign(hl.style, { left: Math.min(x1, x2) + "px", top: Math.min(y1, y2) + "px", width: Math.abs(x2 - x1) + "px", height: Math.abs(y2 - y1) + "px" });
  div.append(hl);
  setTimeout(() => hl.remove(), 3600);
  // Bring the title into view if it's far down the page.
  const viewer = $("#viewer");
  const top = div.offsetTop + Math.min(y1, y2) - 70;
  if (top > viewer.scrollTop + viewer.clientHeight * 0.5) viewer.scrollTop = top;
}

/* ---------------- Reference panel ---------------- */
let refPages = [];
let refTarget = null;

function openRef(from, to) {
  const a = S.labelToIndex.get(from);
  if (a == null) return;
  let b = to != null ? S.labelToIndex.get(to) : a;
  if (b == null || b < a || b - a > 12) b = a;
  refTarget = a;
  const box = $("#ref-pages");
  renderObserverFor.get(box)?.disconnect();
  box.textContent = "";
  $("#ref").hidden = false;
  $("#app").classList.add("ref-open");
  $("#ref-title").textContent = to ? `Pages ${from}–${to}` : `Page ${from}`;
  refPages = [];
  for (let i = a; i <= b; i++) {
    const p = makePage(i, box);
    refPages.push(p);
    box.append(p);
  }
  box.scrollTop = 0;
  observe(box, refPages);
  // Keep the main page width in sync with the narrower space.
  requestAnimationFrame(() => relayoutIfWidthChanged());
}
function closeRef() {
  $("#ref").hidden = true;
  $("#app").classList.remove("ref-open");
  renderObserverFor.get($("#ref-pages"))?.disconnect();
  refPages.forEach(releasePage);
  $("#ref-pages").textContent = "";
  relayoutIfWidthChanged();
}
function refreshRefLayout() {
  const box = $("#ref-pages");
  refPages.forEach((p) => { releasePage(p); layoutPage(p, box); });
  renderObserverFor.get(box)?.disconnect();
  observe(box, refPages);
}
let lastWidth = 0;
function relayoutIfWidthChanged() {
  const w = $("#viewer").clientWidth;
  if (w !== lastWidth) { lastWidth = w; relayout(); }
}

/* ---------------- Recipes ---------------- */
async function buildRecipes() {
  const key = "recipes:" + S.fp;
  let cached = null;
  try { cached = await db.get(key); } catch {}
  if (cached && cached.v === CACHE_VERSION) S.recipes = cached.list;
  else {
    S.recipes = [];
    const range = await findIndexPages();
    if (range) {
      loading(true, "Reading the recipe index…");
      const pages = [];
      for (let i = range[0]; i < range[1]; i++) pages.push(itemsToLines((await (await S.doc.getPage(i + 1)).getTextContent()).items));
      S.recipes = parseRecipeIndex(pages).filter((r) => r.pages.some((p) => S.labelToIndex.has(p)));
    }
    try { await db.set(key, { v: CACHE_VERSION, list: S.recipes }); } catch {}
  }
  const appendixStart = await findAppendixLabel();
  S.recipes.forEach((r) => {
    r.main = r.pages.find((p) => !(appendixStart && +p >= appendixStart)) || r.pages[0];
    r.extra = r.pages.filter((p) => p !== r.main);
    r.key = norm(r.name);
  });
  if (!S.recipes.length) {
    $('[data-tab="recipes"]').hidden = true;
    selectTab("contents");
  }
  renderRecipeList("");
}

async function outlineFlat() {
  if (S._outline) return S._outline;
  const out = [];
  const walk = (items, depth) => {
    for (const it of items || []) {
      out.push({ title: it.title.replace(/[\s\u0000-\u001f]+/g, " ").trim(), dest: it.dest, depth });
      if (depth < 1) walk(it.items, depth + 1);
    }
  };
  walk(await S.doc.getOutline().catch(() => []), 0);
  return (S._outline = out);
}
async function destIndex(dest) {
  try {
    const d = typeof dest === "string" ? await S.doc.getDestination(dest) : dest;
    if (!d) return null;
    return typeof d[0] === "number" ? d[0] : await S.doc.getPageIndex(d[0]);
  } catch { return null; }
}
async function findIndexPages() {
  const ol = await outlineFlat();
  const k = ol.findIndex((o) => /^recipe index$/i.test(o.title));
  if (k < 0) return null;
  const a = await destIndex(ol[k].dest);
  let b = null;
  for (let j = k + 1; j < ol.length && b == null; j++) if (ol[j].depth === ol[k].depth) b = await destIndex(ol[j].dest);
  if (a == null) return null;
  return [a, b && b > a ? b : Math.min(a + 12, S.doc.numPages)];
}
async function findAppendixLabel() {
  const ol = await outlineFlat();
  const ap = ol.find((o) => /^appendix\b/i.test(o.title) && /large.quantity/i.test(o.title));
  if (!ap) return null;
  const i = await destIndex(ap.dest);
  return i != null ? +S.labels[i] || null : null;
}

function renderRecipeList(q) {
  const ul = $("#recipe-list");
  ul.textContent = "";
  const words = norm(q).split(" ").filter(Boolean);
  const list = words.length ? S.recipes.filter((r) => words.every((w) => r.key.includes(w))) : S.recipes;
  const frag = document.createDocumentFragment();
  for (const r of list.slice(0, 1000)) {
    const btn = el("button", {}, el("span", { className: "name", textContent: r.name }), el("span", { className: "pg", textContent: "p. " + r.main }));
    btn.addEventListener("click", () => { goTo(S.labelToIndex.get(r.main), { highlightText: r.name }); closeNavOnSmall(); });
    const li = el("li", {}, btn);
    frag.append(li);
  }
  if (!list.length) frag.append(el("li", { className: "empty", textContent: "No recipe matches that." }));
  ul.append(frag);
}

/* ---------------- Contents ---------------- */
async function buildToc() {
  const ul = $("#toc");
  ul.textContent = "";
  const ol = await outlineFlat();
  if (!ol.length) {
    ul.append(el("li", { className: "empty", textContent: "This PDF has no table of contents." }));
    return;
  }
  for (const o of ol) {
    const btn = el("button", {}, el("span", { className: "name", textContent: o.title }));
    btn.addEventListener("click", async () => {
      const i = await destIndex(o.dest);
      if (i != null) { goTo(i); closeNavOnSmall(); }
    });
    ul.append(el("li", { className: "l" + o.depth }, btn));
  }
}

/* ---------------- Search ---------------- */
let indexing = null;
async function ensureText() {
  if (S.pageText) return S.pageText;
  if (indexing) return indexing;
  indexing = (async () => {
    const key = "text:" + S.fp;
    let cached = null;
    try { cached = await db.get(key); } catch {}
    if (cached && cached.v === CACHE_VERSION && cached.pages.length === S.doc.numPages) return (S.pageText = cached.pages);
    const out = new Array(S.doc.numPages);
    for (let i = 0; i < S.doc.numPages; i++) {
      const tc = await (await S.doc.getPage(i + 1)).getTextContent();
      out[i] = itemsToLines(tc.items).map((l) => l.text).join("\n");
      if (i % 20 === 0) $("#search-status").textContent = `Preparing search (first time only)… ${Math.round((i / S.doc.numPages) * 100)}%`;
    }
    try { await db.set(key, { v: CACHE_VERSION, pages: out }); } catch {}
    S.pageText = out;
    return out;
  })();
  return indexing;
}

let searchTimer = 0;
async function runSearch(q) {
  const status = $("#search-status");
  const ul = $("#search-results");
  ul.textContent = "";
  q = q.trim();
  if (q.length < 2) { status.textContent = q ? "Type at least 2 letters." : ""; return; }
  const text = await ensureText();
  if ($("#search-input").value.trim() !== q) return;
  const needle = q.toLowerCase();
  const results = [];
  for (let i = 0; i < text.length && results.length < 300; i++) {
    const t = text[i];
    const lower = t.toLowerCase();
    let at = lower.indexOf(needle);
    if (at < 0) continue;
    const s = Math.max(0, at - 50), e = Math.min(t.length, at + needle.length + 70);
    results.push({ i, before: (s ? "…" : "") + t.slice(s, at).replace(/\n/g, " "), hit: t.slice(at, at + needle.length), after: t.slice(at + needle.length, e).replace(/\n/g, " ") + "…" });
  }
  status.textContent = results.length ? `${results.length}${results.length === 300 ? "+" : ""} ${results.length === 1 ? "page mentions" : "pages mention"} “${q}”.` : `Nothing found for “${q}”.`;
  const frag = document.createDocumentFragment();
  for (const r of results) {
    const snip = el("span", { className: "snip" }, r.before, el("mark", { textContent: r.hit }), r.after);
    const name = el("span", { className: "name" }, snip);
    const btn = el("button", {}, name, el("span", { className: "pg", textContent: "p. " + S.labels[r.i] }));
    btn.addEventListener("click", () => { goTo(r.i); closeNavOnSmall(); });
    frag.append(el("li", {}, btn));
  }
  ul.append(frag);
}

/* ---------------- UI wiring ---------------- */
let wired = false;
function wireUi() {
  if (wired) return;
  wired = true;
  trackScroll();
  lastWidth = $("#viewer").clientWidth;

  $("#nav-toggle").addEventListener("click", () => {
    const app = $("#app"), nav = $("#nav");
    if (window.innerWidth >= 1100) {
      const pinned = app.classList.toggle("nav-pinned");
      nav.classList.toggle("open", pinned);
      requestAnimationFrame(relayoutIfWidthChanged);
    } else {
      const open = nav.classList.toggle("open");
      $("#scrim").hidden = !open;
    }
  });
  $("#scrim").addEventListener("click", closeNavOnSmall);

  document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => selectTab(b.dataset.tab)));
  $("#recipe-filter").addEventListener("input", (e) => renderRecipeList(e.target.value));
  $("#search-input").addEventListener("input", (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runSearch(e.target.value), 250);
  });

  $("#goto").addEventListener("submit", (e) => {
    e.preventDefault();
    const v = $("#goto-input").value.trim();
    const i = S.labelToIndex.get(v) ?? S.labelToIndex.get(v.toLowerCase());
    if (i != null) { goTo(i); $("#goto-input").value = ""; $("#goto-input").blur(); }
    else $("#goto-input").select();
  });

  $("#zoom-in").addEventListener("click", () => setZoom(S.zoom + 0.25));
  $("#zoom-out").addEventListener("click", () => setZoom(S.zoom - 0.25));
  $("#back-btn").addEventListener("click", goBack);
  $("#ref-close").addEventListener("click", closeRef);
  $("#ref-open").addEventListener("click", () => { const t = refTarget; closeRef(); if (t != null) goTo(t); });

  $("#replace-book").addEventListener("click", () => $("#file").click());
  setupResizer($("#nav-resizer"), "nav");
  setupResizer($("#ref-resizer"), "ref");

  window.addEventListener("hashchange", () => {
    const i = parseHash();
    if (i != null && i !== S.current) goTo(i);
  });
  let rt = 0;
  window.addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(relayoutIfWidthChanged, 150); });
  document.addEventListener("keydown", (e) => {
    if (e.target.matches("input")) return;
    if (e.key === "Escape" && !$("#ref").hidden) closeRef();
    else if (e.key === "Backspace" || (e.altKey && e.key === "ArrowLeft")) { e.preventDefault(); goBack(); }
    else if (e.key === "/") { e.preventDefault(); openNav("search"); $("#search-input").focus(); }
  });
}

function selectTab(name) {
  document.querySelectorAll(".tabs button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === name)));
  document.querySelectorAll(".tab-body").forEach((d) => (d.hidden = d.dataset.body !== name));
  if (name === "search") ensureText().then(() => { if (!$("#search-input").value) $("#search-status").textContent = "Search is ready."; });
}
function openNav(tab) {
  if (tab) selectTab(tab);
  $("#nav").classList.add("open");
  if (window.innerWidth < 1100) $("#scrim").hidden = false;
}
function closeNavOnSmall() {
  if (window.innerWidth >= 1100 && $("#app").classList.contains("nav-pinned")) return;
  $("#nav").classList.remove("open");
  $("#scrim").hidden = true;
}
function setZoom(z) {
  z = Math.max(0.5, Math.min(3, Math.round(z * 4) / 4));
  if (z === S.zoom) return;
  S.zoom = z;
  local.set("zoom", z);
  relayout();
}

/* ---------------- Adjustable column widths ---------------- */
const SIZE_VARS = { nav: "--nav-w", ref: "--ref-w", refH: "--ref-h" };
function applySizes() {
  const sizes = local.get("sizes") || {};
  for (const [k, v] of Object.entries(SIZE_VARS)) {
    if (sizes[k]) document.documentElement.style.setProperty(v, sizes[k] + "px");
    else document.documentElement.style.removeProperty(v);
  }
}
function saveSize(kind, px) {
  const sizes = local.get("sizes") || {};
  if (px == null) delete sizes[kind]; else sizes[kind] = Math.round(px);
  local.set("sizes", sizes);
  applySizes();
}
const isSheet = () => window.matchMedia("(max-width: 820px)").matches;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
function navOffset() {
  return $("#app").classList.contains("nav-pinned") && window.innerWidth >= 1100 ? $("#nav").getBoundingClientRect().width : 0;
}
function sizeFromPointer(kind, x, y) {
  if (kind === "nav") return ["nav", clamp(x, 240, Math.min(640, window.innerWidth - 520))];
  if (isSheet()) return ["refH", clamp(window.innerHeight - y, 160, window.innerHeight - 110)];
  return ["ref", clamp(window.innerWidth - x, 280, window.innerWidth - navOffset() - 300)];
}
function finishResize() {
  relayoutIfWidthChanged();
}
function setupResizer(handle, kind) {
  let dragging = false;
  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    dragging = true;
    handle.setPointerCapture(e.pointerId);
    handle.classList.add("active");
    document.body.classList.add("resizing", kind === "ref" && isSheet() ? "row" : "col");
  });
  handle.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const [k, v] = sizeFromPointer(kind, e.clientX, e.clientY);
    document.documentElement.style.setProperty(SIZE_VARS[k], v + "px");
  });
  const end = (e) => {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove("active");
    document.body.classList.remove("resizing", "row", "col");
    const [k, v] = sizeFromPointer(kind, e.clientX, e.clientY);
    saveSize(k, v);
    finishResize();
  };
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
  handle.addEventListener("dblclick", () => {
    saveSize(kind === "ref" && isSheet() ? "refH" : kind, null);
    finishResize();
  });
  handle.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 96 : 32;
    const sheet = kind === "ref" && isSheet();
    const keys = sheet ? { ArrowUp: step, ArrowDown: -step } : kind === "nav" ? { ArrowRight: step, ArrowLeft: -step } : { ArrowLeft: step, ArrowRight: -step };
    if (!(e.key in keys)) return;
    e.preventDefault();
    const box = (kind === "nav" ? $("#nav") : $("#ref")).getBoundingClientRect();
    const cur = sheet ? box.height : box.width;
    const target = cur + keys[e.key];
    const [k, v] = kind === "nav" ? sizeFromPointer("nav", target, 0)
      : sheet ? sizeFromPointer("ref", 0, window.innerHeight - target)
      : sizeFromPointer("ref", window.innerWidth - target, 0);
    saveSize(k, v);
    finishResize();
  });
}
