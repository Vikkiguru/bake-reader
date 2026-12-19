import * as pdfjs from "./vendor/pdf.min.mjs";
import { itemsToLines, findRefs, rangeBox, parseRecipeIndex } from "./parse.js";
import { db, local, isQuotaError } from "./store.js";
import { detectRecipesOnPage } from "./recipe-extract.js";
import { sha256 } from "./zip-import.js";
import * as H from "./home.js";
import * as K from "./kitchen.js";

pdfjs.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdf.worker.min.mjs", import.meta.url).href;

const CACHE_VERSION = 4; // search text cache; bump when text extraction changes
const RECIPES_VERSION = 5; // recipe list cache; bump when recipe discovery changes
const $ = (s) => document.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const k of kids) n.append(k);
  return n;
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
  $("#file").addEventListener("change", (e) => {
    const files = [...e.target.files];
    e.target.value = "";
    if (files.length) addFiles(files);
  });
  K.initKitchen({
    S, goTo, getLines, closeNavOnSmall, invalidateFinder: () => H.invalidate(), library, updateBook, openBook, loading, addOne, renderLibrary, bookText,
    setStatus: (m, e) => setStatus(m, e),
    renderRecipeList: () => renderRecipeList($("#recipe-filter").value),
  });
  $("#lib-close").addEventListener("click", () => { if (S.doc) showReader(); });
  H.initHome({ view, library, showLibrary, allRecipeLists,
    continueReading: async () => { if (S.doc) return showReader(); const id = local.get("currentBook"); if (id) await openBook(id).catch((e) => { console.error(e); H.showHome(); }); },
    openRecipeInBook: async (r) => {
      if (S.doc && S.bookId === r.bookId) {
        showReader();
        const entry = S.recipes.find((e) => e.key === r.key && e.main === r.main) || S.recipes.find((e) => e.key === r.key);
        if (entry) { goTo(S.labelToIndex.get(entry.main), { highlightText: entry.name }); K.noteRecipeVisited(entry); closeNavOnSmall(); K.openRecipe(entry); }
        return;
      }
      await openBook(r.bookId, { recipe: { key: r.key, main: r.main } }).catch((e) => { alert(e.message); });
    } });
  document.querySelectorAll("[data-go-finder]").forEach((b) => b.addEventListener("click", () => H.showFinder("")));
  setupAppearance();
  await migrateSingleBook();
  const books = await library();
  setTimeout(() => K.scanCoverage(), 4000); // check pages of books added before this version
  // A link to a book page (or a reload while reading) opens the book; otherwise start at Home.
  const hashId = (location.hash.match(/b=([\w-]+)/) || [])[1];
  const wanted = books.find((b) => b.id === hashId);
  if (wanted) {
    try { await openBook(wanted.id); return; } catch (e) { console.error(e); }
  }
  H.showHome();
}

/* ---------------- Library (all books on this device) ---------------- */
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2)).replace(/-/g, "").slice(0, 12);
async function library() {
  try { return (await db.get("library")) || []; } catch { return []; }
}
async function saveLibrary(list) { await db.set("library", list); }
async function updateBook(id, patch) {
  const list = await library();
  const b = list.find((x) => x.id === id);
  if (b) { Object.assign(b, patch); await saveLibrary(list); }
  return b;
}

// Earlier versions kept a single book under "book"; move it into the library.
async function migrateSingleBook() {
  let old = null;
  try { old = await db.get("book"); } catch { return; }
  if (!old) return;
  const id = newId();
  const name = (await db.get("bookName").catch(() => "")) || "Book.pdf";
  const list = await library();
  await db.set("book:" + id, old);
  list.push({ id, fileName: name, title: name.replace(/\.pdf$/i, ""), size: old.size, added: Date.now(), opened: Date.now() });
  await saveLibrary(list);
  local.set("currentBook", id);
  await db.del("book");
  await db.del("bookName");
}

function setStatus(msg = "", isErr = false) {
  const st = $("#lib-status");
  st.textContent = msg;
  st.classList.toggle("err", isErr);
}

// Add one PDF to the library. Exact copies (same bytes) are added only once.
async function addOne(file) {
  const sha = await sha256(file);
  let list = await library();
  const same = list.find((b) => b.sha === sha);
  if (same) return { dup: same.id, note: `“${file.name}” is already in your library as “${same.title}”.` };
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false }).promise;
  let fp = (doc.fingerprints && doc.fingerprints[0]) || "";
  const meta = await doc.getMetadata().catch(() => null);
  const pages = doc.numPages;
  await doc.destroy();
  list = await library();
  const fpTwin = fp && list.find((b) => b.fp === fp);
  if (fpTwin && (!fpTwin.sha || fpTwin.size === file.size)) return { dup: fpTwin.id, note: `“${file.name}” is already in your library as “${fpTwin.title}”.` };
  // Different files can share a PDF id; key this book by its content so recipes and videos never mix.
  if (fpTwin || !fp) fp = "sha:" + sha.slice(0, 32);
  const id = newId();
  const metaTitle = (meta?.info?.Title || "").trim();
  const fileTitle = file.name.replace(/\.pdf$/i, "").replace(/[_]+/g, " ").trim();
  // PDF metadata titles are often leftovers ("Copy of …", "file.cdr"); use the file name then.
  const junk = /^(untitled|microsoft word|document\d*|copy of\b)|\.(cdr|docx?|indd|pdf|pptx?|qxp|ai|psd|pub)$|_|^\d+$/i;
  const title = metaTitle && metaTitle.length > 3 && !junk.test(metaTitle) ? metaTitle : fileTitle;
  await db.set("book:" + id, file.slice(0, file.size, "application/pdf"));
  list = await library();
  list.push({ id, fp, sha, title, fileName: file.name, size: file.size, pages, added: Date.now(), opened: 0 });
  await saveLibrary(list);
  return { added: true, id };
}

async function addFiles(files) {
  H.invalidate();
  showLibrary();
  try { await navigator.storage?.persist?.(); } catch {}
  let lastAdded = null, added = 0, failed = false;
  const notes = [];
  for (const file of files) {
    if (/\.zip$/i.test(file.name) || /zip/.test(file.type)) { await K.importZip(file); continue; }
    if (!/pdf$/i.test(file.type) && !/\.pdf$/i.test(file.name)) { notes.push(`“${file.name}” isn't a PDF or a ZIP of PDFs.`); failed = true; continue; }
    loading(true, `Adding “${file.name}”…`);
    try {
      const r = await addOne(file);
      if (r.added) { lastAdded = r.id; added++; } else { notes.push(r.note); lastAdded = r.dup; }
    } catch (e) {
      console.error(e);
      failed = true;
      notes.push(isQuotaError(e) ? `Not enough storage on this device for “${file.name}”. Remove a book and try again.` : `Couldn't open “${file.name}”: ${e.message || e}`);
    }
  }
  loading(false);
  await renderLibrary();
  if (notes.length) setStatus(notes.join(" "), failed && !added);
  if (files.length === 1 && lastAdded && !failed) await openBook(lastAdded);
  K.scanCoverage();
}

async function removeBook(id) {
  const list = await library();
  const b = list.find((x) => x.id === id);
  if (!b) return;
  if (!confirm(`Remove “${b.title}” from this device?\n\nYour PDF file itself isn't touched. Checked recipes and videos for this book are kept (delete videos in Settings), and come back if you add the same PDF again.`)) return;
  if (S.bookId === id) closeBook();
  H.invalidate();
  await db.del("book:" + id).catch(() => {});
  if (b.fp) {
    await db.del("recipes:" + b.fp).catch(() => {});
    await db.del("text:" + b.fp).catch(() => {});
    try { localStorage.removeItem("last:" + b.fp); } catch {}
  }
  await saveLibrary(list.filter((x) => x.id !== id));
  if (local.get("currentBook") === id) local.set("currentBook", null);
  await renderLibrary();
  setStatus(`Removed “${b.title}”.`);
}

function closeBook() {
  if (!S.doc) return;
  if (!$("#ref").hidden) closeRef();
  renderObserverFor.get($("#viewer"))?.disconnect();
  S.pages.forEach(releasePage);
  $("#viewer").textContent = "";
  S.doc.destroy();
  S.doc = null;
  S.bookId = null;
}

function fmtSize(n) {
  return n >= 1e9 ? (n / 1e9).toFixed(1) + " GB" : n >= 1e6 ? Math.round(n / 1e6) + " MB" : Math.max(1, Math.round(n / 1e3)) + " KB";
}
function fmtWhen(t) {
  if (!t) return "not opened yet";
  const d = (Date.now() - t) / 864e5;
  return d < 1 ? "opened today" : d < 2 ? "opened yesterday" : d < 30 ? `opened ${Math.floor(d)} days ago` : "opened " + new Date(t).toLocaleDateString();
}

async function renderLibrary() {
  const list = (await library()).sort((a, b) => (b.opened || b.added) - (a.opened || a.added));
  const ul = $("#book-list");
  ul.textContent = "";
  $("#lib-intro").hidden = list.length > 0;
  $("#lib-heading").textContent = "My books";
  $("#add-label").textContent = list.length ? "Add another book" : "Open book PDF";
  for (const b of list) {
    const open = el("button", { className: "book-open" },
      el("span", { className: "book-title", textContent: b.title }),
      el("span", { className: "book-meta", textContent: [b.pages ? b.pages + " pages" : "", fmtSize(b.size || 0), S.bookId === b.id ? "reading now" : fmtWhen(b.opened)].filter(Boolean).join(" · ") }),
      b.fileName && b.fileName.replace(/\.pdf$/i, "") !== b.title ? el("span", { className: "book-meta file", textContent: b.fileName }) : "",
      el("span", { className: "book-meta cov" + (b.coverage && b.coverage.none.length ? " warn" : ""), textContent: K.coverageText(b.coverage) }));
    open.addEventListener("click", () => (S.bookId === b.id ? showReader() : openBook(b.id)));
    const del = el("button", { className: "icon-btn book-del", title: "Remove from this device" });
    del.setAttribute("aria-label", `Remove ${b.title} from this device`);
    del.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    del.addEventListener("click", () => removeBook(b.id));
    ul.append(el("li", { className: S.bookId === b.id ? "current" : "" }, el("span", { className: "book-icon", textContent: (b.title.trim()[0] || "B").toUpperCase() }), open, del));
  }
  $("#lib-close").hidden = !S.doc;
  const st = $("#lib-storage");
  st.textContent = "";
  try {
    const e = await navigator.storage?.estimate?.();
    const used = list.reduce((n, b) => n + (b.size || 0), 0);
    if (list.length) st.textContent = `${list.length} ${list.length === 1 ? "book" : "books"} · ${fmtSize(used)} on this device` + (e && e.quota ? ` · room for about ${fmtSize(Math.max(0, e.quota - (e.usage || 0)))} more` : "") + ".";
  } catch {}
}

// One screen at a time: home, finder (recipe search), library or reader.
function view(name) {
  for (const [id, n] of [["home", "home"], ["finder", "finder"], ["welcome", "library"], ["app", "reader"]]) $("#" + id).hidden = n !== name;
  if (name === "reader" && S.title) document.title = S.title + " · SV Royale";
  if (name === "library") document.title = "My books · SV Royale";
  // Home and search have no book in the address, so a reload comes back to them.
  if ((name === "home" || name === "finder") && location.hash) history.replaceState(null, "", location.pathname + location.search);
}
async function showLibrary() {
  view("library");
  setStatus("");
  await renderLibrary();
}
function showReader() {
  view("reader");
  relayoutIfWidthChanged();
}

async function openBook(id, { start = null, highlightText = null, recipe = null } = {}) {
  const meta = (await library()).find((b) => b.id === id);
  if (!meta) throw new Error("Book not found");
  loading(true, `Opening “${meta.title}”…`);
  try {
    const blob = await db.get("book:" + id);
    if (!blob) throw new Error("This book's file is missing on this device. Remove it and add it again.");
    const doc = await pdfjs.getDocument({ data: new Uint8Array(await blob.arrayBuffer()), isEvalSupported: false }).promise;
    closeBook();
    Object.assign(S, { doc, bookId: id, sizes: new Map(), lines: new Map(), pageText: null, backStack: [], recipes: [], current: 0 });
    indexing = null;
    S.fp = meta.fp || (doc.fingerprints && doc.fingerprints[0]) || id;
    const labels = (await doc.getPageLabels().catch(() => null)) || [];
    S.labels = Array.from({ length: doc.numPages }, (_, i) => labels[i] || String(i + 1));
    S.labelToIndex = new Map();
    S.labels.forEach((l, i) => { if (!S.labelToIndex.has(l)) S.labelToIndex.set(l, i); });
    const sample = await doc.getPage(Math.min(doc.numPages, 40));
    const v = sample.getViewport({ scale: 1 });
    S.baseSize = { w: v.width, h: v.height };

    // Books migrated from the single-book version were named after the file; prefer the PDF's own title.
    if (meta.fileName && meta.title === meta.fileName.replace(/\.pdf$/i, "")) {
      const info = await doc.getMetadata().catch(() => null);
      const t = (info?.info?.Title || "").trim();
      if (t) meta.title = t;
    }
    S.title = meta.title;
    K.hidePill();
    $("#book-title").textContent = meta.title;
    document.title = meta.title + " · SV Royale";
    await updateBook(id, { opened: Date.now(), fp: S.fp, pages: doc.numPages, title: meta.title });
    local.set("currentBook", id);

    // Reset per-book UI.
    $("#back-btn").disabled = true;
    $("#recipe-filter").value = "";
    $("#search-input").value = "";
    $("#search-results").textContent = "";
    $("#search-status").textContent = "";
    $('[data-tab="recipes"]').hidden = false;
    selectTab("recipes");

    S.zoom = local.get("zoom") || 1;
    view("reader");
    buildViewer();
    wireUi();
    await buildRecipes();
    await K.loadBookState();
    renderRecipeList("");
    await buildToc();
    await updateAllBooksToggle();

    const fromHash = start == null ? parseHash() : null;
    const last = local.get("last:" + S.fp);
    const first = start ?? fromHash ?? (last != null && last < doc.numPages ? last : firstContentPage());
    goTo(first, { record: false, instant: true, highlightText });
    if (window.innerWidth >= 1100) $("#app").classList.add("nav-pinned"), $("#nav").classList.add("open");
    if (recipe) {
      // Came from the recipe search: show its page and open its card.
      const entry = S.recipes.find((e) => e.key === recipe.key && e.main === recipe.main) || S.recipes.find((e) => e.key === recipe.key);
      if (entry) {
        goTo(S.labelToIndex.get(entry.main), { record: false, instant: true, highlightText: entry.name });
        K.noteRecipeVisited(entry);
        closeNavOnSmall();
        K.openRecipe(entry);
      }
    } else if (S.recipes.length) {
      // Start with the recipe menu so people can search for a recipe first.
      openNav("recipes");
      if (matchMedia("(hover: hover) and (pointer: fine)").matches) setTimeout(() => $("#recipe-filter").focus({ preventScroll: true }), 50);
    }
  } finally {
    loading(false);
  }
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
  const h = "#b=" + S.bookId + "&p=" + encodeURIComponent(label);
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
  const m = location.hash.match(/(?:^#|&)p=([^&]+)/);
  if (!m) return null;
  const b = (location.hash.match(/b=([\w-]+)/) || [])[1];
  if (b && b !== S.bookId) return null;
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
  S.recipes = await recipeList(S.doc, S.labels, S.fp, (f, what) => loading(true, what === "index" ? "Reading the recipe index…" : `Finding recipes in this book (first time only)… ${Math.round(f * 100)}%`));
}

// The recipe list of any book (open or not): from its recipe index, else found page by page.
// Cached per book; hand-added recipes are included.
async function recipeList(doc, labels, fp, progress = () => {}) {
  const key = "recipes:" + fp;
  const labelToIndex = new Map();
  labels.forEach((l, i) => { if (!labelToIndex.has(l)) labelToIndex.set(l, i); });
  let cached = null, list;
  try { cached = await db.get(key); } catch {}
  if (cached && cached.v === RECIPES_VERSION) list = cached.list;
  else {
    list = [];
    const range = await findIndexPages(doc);
    if (range) {
      progress(0, "index");
      const pages = [];
      for (let i = range[0]; i < range[1]; i++) pages.push(itemsToLines((await (await doc.getPage(i + 1)).getTextContent()).items));
      list = parseRecipeIndex(pages).filter((r) => r.pages.some((p) => labelToIndex.has(p)));
    }
    if (!list.length) list = await detectRecipes(doc, labels, fp, progress);
  }
  // Main page: the first one outside the large-quantity appendix. Saved with the list so
  // the all-books search doesn't have to open every PDF again.
  const appendixStart = await findAppendixLabel(doc, labels);
  const mains = list.map((r) => r.pages.find((p) => !(appendixStart && +p >= appendixStart)) || r.pages[0]);
  if (!cached || cached.v !== RECIPES_VERSION || !cached.mains) { try { await db.set(key, { v: RECIPES_VERSION, list, mains }); } catch {} }
  // Recipes the family added by hand (e.g. from scanned pages).
  let custom = [];
  try { custom = (await db.get("custom:" + fp)) || []; } catch {}
  return list.concat(custom).map((r, i) => {
    const main = mains[i] || r.pages[0];
    return Object.assign(r, { main, extra: r.pages.filter((p) => p !== main), key: norm(r.name) });
  });
}

// Books without a recipe index: find recipe titles page by page (once; the result is cached).
// The search text is saved from the same pass.
async function detectRecipes(doc, labels, fp, progress) {
  const out = [], text = new Array(doc.numPages);
  const seen = new Set();
  for (let i = 0; i < doc.numPages; i++) {
    if (i % 10 === 0) progress(i / doc.numPages, "pages");
    const page = await doc.getPage(i + 1);
    const [, , w, h] = page.view;
    const lines = itemsToLines((await page.getTextContent()).items);
    text[i] = lines.map((l) => l.text).join("\n");
    for (const r of detectRecipesOnPage(lines, { w, h })) {
      const k = norm(r.title);
      if (!k || seen.has(k + "|" + (i - 1))) { seen.add(k + "|" + i); continue; }
      seen.add(k + "|" + i);
      out.push({ name: r.title, pages: [labels[i]], detected: true });
    }
  }
  try { await db.set("text:" + fp, { v: CACHE_VERSION, pages: text, labels }); } catch {}
  return out;
}

// Recipe lists for every book on this device, building any that are missing (slow the first time).
let allListsJob = null;
async function allRecipeLists(onProgress = () => {}) {
  if (allListsJob) return allListsJob;
  allListsJob = (async () => {
    const out = [];
    const books = await library();
    for (const [n, b] of books.entries()) {
      try {
        let list;
        if (S.doc && S.bookId === b.id) list = S.recipes;
        else {
          const cached = b.fp ? await db.get("recipes:" + b.fp).catch(() => null) : null;
          if (cached && cached.v === RECIPES_VERSION && cached.mains) {
            const custom = (await db.get("custom:" + b.fp).catch(() => null)) || [];
            list = cached.list.concat(custom).map((r, i) => ({ ...r, main: cached.mains[i] || r.pages[0], key: norm(r.name) }));
          } else {
            onProgress({ book: b, n, total: books.length, f: 0 });
            const blob = await db.get("book:" + b.id);
            if (!blob) continue;
            const doc = await pdfjs.getDocument({ data: new Uint8Array(await blob.arrayBuffer()), isEvalSupported: false }).promise;
            try {
              const pl = (await doc.getPageLabels().catch(() => null)) || [];
              const labels = Array.from({ length: doc.numPages }, (_, i) => pl[i] || String(i + 1));
              const fp = b.fp || doc.fingerprints?.[0] || b.id;
              list = await recipeList(doc, labels, fp, (f) => onProgress({ book: b, n, total: books.length, f }));
              if (!b.fp) await updateBook(b.id, { fp });
              b.fp = fp;
            } finally { doc.destroy(); }
          }
        }
        for (const r of list) out.push({ ...r, bookId: b.id, bookTitle: b.title, fp: b.fp });
      } catch (e) { console.warn("Couldn't list recipes of", b.title, e); }
    }
    onProgress(null);
    return out;
  })();
  try { return await allListsJob; } finally { allListsJob = null; }
}

const outlines = new WeakMap();
async function outlineFlat(doc = S.doc) {
  if (outlines.has(doc)) return outlines.get(doc);
  const out = [];
  const walk = (items, depth) => {
    for (const it of items || []) {
      out.push({ title: it.title.replace(/[\s\u0000-\u001f]+/g, " ").trim(), dest: it.dest, depth });
      if (depth < 1) walk(it.items, depth + 1);
    }
  };
  walk(await doc.getOutline().catch(() => []), 0);
  outlines.set(doc, out);
  return out;
}
async function destIndex(dest, doc = S.doc) {
  try {
    const d = typeof dest === "string" ? await doc.getDestination(dest) : dest;
    if (!d) return null;
    return typeof d[0] === "number" ? d[0] : await doc.getPageIndex(d[0]);
  } catch { return null; }
}
async function findIndexPages(doc = S.doc) {
  const ol = await outlineFlat(doc);
  const k = ol.findIndex((o) => /^recipe index$/i.test(o.title));
  if (k < 0) return null;
  const a = await destIndex(ol[k].dest, doc);
  let b = null;
  for (let j = k + 1; j < ol.length && b == null; j++) if (ol[j].depth === ol[k].depth) b = await destIndex(ol[j].dest, doc);
  if (a == null) return null;
  return [a, b && b > a ? b : Math.min(a + 12, doc.numPages)];
}
async function findAppendixLabel(doc = S.doc, labels = S.labels) {
  const ol = await outlineFlat(doc);
  const ap = ol.find((o) => /^appendix\b/i.test(o.title) && /large.quantity/i.test(o.title));
  if (!ap) return null;
  const i = await destIndex(ap.dest, doc);
  return i != null ? +labels[i] || null : null;
}

function renderRecipeList(q) {
  const ul = $("#recipe-list");
  ul.textContent = "";
  const words = norm(q).split(" ").filter(Boolean);
  const found = words.length ? S.recipes.filter((r) => words.every((w) => r.key.includes(w))) : S.recipes;
  const list = K.filterRecipes(found);
  const frag = document.createDocumentFragment();
  for (const r of list.slice(0, 1500)) {
    const btn = el("button", {}, el("span", { className: "name", textContent: r.name }), el("span", { className: "pg", textContent: "p. " + r.main }));
    // Opens the recipe card (with its video next), with the book page behind it.
    btn.addEventListener("click", () => { goTo(S.labelToIndex.get(r.main), { highlightText: r.name }); K.noteRecipeVisited(r); closeNavOnSmall(); K.openRecipe(r); });
    const li = el("li", {}, btn);
    K.decorateRow(li, r);
    if (r.custom) li.querySelector(".name").append(" ", el("span", { className: "chip", textContent: "added", title: "Added by hand" }));
    frag.append(li);
  }
  if (!list.length) frag.append(el("li", { className: "empty", textContent: S.recipes.length ? "No recipe matches that." : "No recipes were found automatically (scanned books have no readable text). Go to a recipe's page and use “＋ Recipe from the page you're on”." }));
  $("#recipe-count").textContent = S.recipes.length ? `${list.length} of ${S.recipes.length} recipes` : "";
  ul.append(frag);
}

/* ---------------- Contents ---------------- */
async function buildToc() {
  const ul = $("#toc");
  ul.textContent = "";
  const ol = await outlineFlat(S.doc);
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
async function extractText(doc, onProgress) {
  const out = new Array(doc.numPages);
  for (let i = 0; i < doc.numPages; i++) {
    const tc = await (await doc.getPage(i + 1)).getTextContent();
    out[i] = itemsToLines(tc.items).map((l) => l.text).join("\n");
    if (i % 20 === 0) onProgress?.(i / doc.numPages);
  }
  return out;
}

let indexing = null;
async function ensureText() {
  if (S.pageText) return S.pageText;
  if (indexing) return indexing;
  const doc = S.doc;
  indexing = (async () => {
    const key = "text:" + S.fp;
    let cached = null;
    try { cached = await db.get(key); } catch {}
    if (cached && cached.v === CACHE_VERSION && cached.pages.length === doc.numPages) return (S.pageText = cached.pages);
    const out = await extractText(doc, (f) => { $("#search-status").textContent = `Preparing search (first time only)… ${Math.round(f * 100)}%`; });
    try { await db.set(key, { v: CACHE_VERSION, pages: out, labels: S.labels }); } catch {}
    if (S.doc === doc) S.pageText = out;
    return out;
  })();
  return indexing;
}

// Text + page labels of a book that isn't the open one (prepared once, then cached).
async function bookText(meta, onProgress) {
  if (meta.id === S.bookId) return { pages: await ensureText(), labels: S.labels };
  if (meta.fp) {
    try {
      const c = await db.get("text:" + meta.fp);
      if (c && c.v === CACHE_VERSION && c.labels) return c;
    } catch {}
  }
  const blob = await db.get("book:" + meta.id);
  if (!blob) return null;
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await blob.arrayBuffer()), isEvalSupported: false }).promise;
  try {
    const fp = meta.fp || (doc.fingerprints && doc.fingerprints[0]) || meta.id;
    const raw = (await doc.getPageLabels().catch(() => null)) || [];
    const labels = Array.from({ length: doc.numPages }, (_, i) => raw[i] || String(i + 1));
    const pages = await extractText(doc, onProgress || ((f) => { $("#search-status").textContent = `Preparing “${meta.title}” for search (first time only)… ${Math.round(f * 100)}%`; }));
    const entry = { v: CACHE_VERSION, pages, labels };
    try { await db.set("text:" + fp, entry); } catch {}
    await updateBook(meta.id, { fp, pages: doc.numPages });
    return entry;
  } finally {
    doc.destroy();
  }
}

async function updateAllBooksToggle() {
  const many = (await library()).length > 1;
  $("#search-all-wrap").hidden = !many;
  if (!many) $("#search-all").checked = false;
}

function findHits(pages, needle, limit) {
  const hits = [];
  for (let i = 0; i < pages.length && hits.length < limit; i++) {
    const t = pages[i];
    const at = t.toLowerCase().indexOf(needle);
    if (at < 0) continue;
    const s = Math.max(0, at - 50), e = Math.min(t.length, at + needle.length + 70);
    hits.push({ i, before: (s ? "…" : "") + t.slice(s, at).replace(/\n/g, " "), hit: t.slice(at, at + needle.length), after: t.slice(at + needle.length, e).replace(/\n/g, " ") + "…" });
  }
  return hits;
}

let searchTimer = 0;
let searchRun = 0;
async function runSearch(q) {
  const run = ++searchRun;
  const status = $("#search-status");
  const ul = $("#search-results");
  ul.textContent = "";
  q = q.trim();
  if (q.length < 2) { status.textContent = q ? "Type at least 2 letters." : ""; return; }
  const needle = q.toLowerCase();
  const all = $("#search-all").checked;
  const books = all ? (await library()).sort((a, b) => (a.id === S.bookId ? -1 : b.id === S.bookId ? 1 : a.title.localeCompare(b.title))) : [{ id: S.bookId, title: S.title }];
  const groups = [];
  for (const meta of books) {
    const t = await bookText(meta).catch((e) => { console.warn(e); return null; });
    if (run !== searchRun) return;
    if (!t) continue;
    const hits = findHits(t.pages, needle, all ? 100 : 300);
    if (hits.length) groups.push({ meta, labels: t.labels, hits });
  }
  const total = groups.reduce((n, g) => n + g.hits.length, 0);
  const pl = (n) => (n === 1 ? "page mentions" : "pages mention");
  status.textContent = !total ? `Nothing found for “${q}”${all ? " in any book" : ""}.`
    : all ? `${total} ${pl(total)} “${q}” across ${groups.length} ${groups.length === 1 ? "book" : "books"}.`
    : `${total}${total === 300 ? "+" : ""} ${pl(total)} “${q}”.`;
  const frag = document.createDocumentFragment();
  for (const g of groups) {
    if (all) frag.append(el("li", { className: "group", textContent: `${g.meta.title} (${g.hits.length})` }));
    for (const r of g.hits) {
      const snip = el("span", { className: "snip" }, r.before, el("mark", { textContent: r.hit }), r.after);
      const btn = el("button", {}, el("span", { className: "name" }, snip), el("span", { className: "pg", textContent: "p. " + g.labels[r.i] }));
      btn.addEventListener("click", async () => {
        closeNavOnSmall();
        if (g.meta.id === S.bookId) goTo(r.i);
        else {
          const keepQ = $("#search-input").value;
          await openBook(g.meta.id, { start: r.i });
          $("#search-all").checked = true;
          $("#search-input").value = keepQ;
          selectTab("search");
          runSearch(keepQ);
        }
      });
      frag.append(el("li", {}, btn));
    }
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

  $("#open-library").addEventListener("click", showLibrary);
  $("#add-book").addEventListener("click", () => $("#file").click());
  $("#book-title").addEventListener("click", showLibrary);
  $("#search-all").addEventListener("change", () => runSearch($("#search-input").value));
  setupResizer($("#nav-resizer"), "nav");
  setupResizer($("#ref-resizer"), "ref");

  window.addEventListener("hashchange", async () => {
    const b = (location.hash.match(/b=([\w-]+)/) || [])[1];
    if (b && b !== S.bookId && (await library()).some((x) => x.id === b)) { openBook(b); return; }
    const i = parseHash();
    if (i != null && i !== S.current) goTo(i);
  });
  let rt = 0;
  window.addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(relayoutIfWidthChanged, 150); });
  document.addEventListener("keydown", (e) => {
    if (e.target.closest("input, textarea, select, [contenteditable]") || $("#app").hidden || document.querySelector("dialog[open]")) return;
    if (e.key === "Escape" && !$("#ref").hidden) closeRef();
    else if (e.key === "Backspace" || (e.altKey && e.key === "ArrowLeft")) { e.preventDefault(); goBack(); }
    else if (e.key === "/") { e.preventDefault(); openNav("search"); $("#search-input").focus(); }
  });
}

function selectTab(name) {
  document.querySelectorAll(".tabs button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === name)));
  document.querySelectorAll(".tab-body").forEach((d) => (d.hidden = d.dataset.body !== name));
  if (name === "search" && S.doc) ensureText().then(() => { if (!$("#search-input").value) $("#search-status").textContent = "Search is ready."; });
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

/* ---------------- Appearance: light / dark / auto ---------------- */
const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
const themePref = () => local.get("theme") || "system";
const isDarkNow = () => themePref() === "dark" || (themePref() === "system" && darkQuery.matches);
function applyTheme() {
  const t = themePref();
  const root = document.documentElement;
  if (t === "system") delete root.dataset.theme; else root.dataset.theme = t;
  const dark = isDarkNow();
  root.classList.toggle("dark-pages", dark && !!local.get("darkPages"));
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#211f18" : "#f6f1e6");
  document.querySelectorAll("[data-theme-opt]").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.themeOpt === t)));
  const cb = $("#dark-pages");
  cb.checked = !!local.get("darkPages");
  cb.disabled = !dark;
  $("#dark-pages-wrap").classList.toggle("off", !dark);
  $("#dark-pages-hint").textContent = dark ? "Turns white pages dark for reading at night. Photos look inverted." : "Available while the dark theme is on.";
}
function setupAppearance() {
  const pop = $("#appearance");
  let opener = null;
  const close = () => { pop.hidden = true; opener?.setAttribute("aria-expanded", "false"); };
  document.querySelectorAll("[data-theme-btn]").forEach((btn) => {
    btn.setAttribute("aria-haspopup", "dialog");
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!pop.hidden && opener === btn) return close();
      opener = btn;
      const r = btn.getBoundingClientRect();
      pop.hidden = false;
      const w = pop.offsetWidth;
      pop.style.top = r.bottom + 6 + "px";
      pop.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w)) + "px";
      btn.setAttribute("aria-expanded", "true");
      pop.querySelector('[aria-checked="true"]')?.focus();
    });
  });
  pop.addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", () => { if (!pop.hidden) close(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !pop.hidden) { close(); opener?.focus(); } });
  document.querySelectorAll("[data-theme-opt]").forEach((b) => b.addEventListener("click", () => { local.set("theme", b.dataset.themeOpt); applyTheme(); }));
  $("#dark-pages").addEventListener("change", (e) => { local.set("darkPages", e.target.checked); applyTheme(); });
  darkQuery.addEventListener?.("change", applyTheme);
  applyTheme();
}
