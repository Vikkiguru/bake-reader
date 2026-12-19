// Recipe cards, checking a recipe against the book, difficulty, and recipe videos.
// Everything here stays on this device except a video request the family
// explicitly confirms, which goes to their own server (see server/).

import { extractRecipe, pageCoverage, PARSER_VERSION } from "./recipe-extract.js";
import { rateRecipe, explainRating, RULES } from "./difficulty.js";
import { scaleRecipe, scaleText, measures, hasAmount, factorLabel } from "./scale.js";
import { buildStoryboard, auditStoryboard, composite, reviewRender, toVtt, canComposite, ingredientLine, livePreview } from "./video-maker.js";
import { listZip, readEntry, ZipError } from "./zip-import.js";
import { db, recipesDb, videosDb, clipsDb, local, hashId, isQuotaError } from "./store.js";

let C; // context from app.js
const $ = (s, root = document) => root.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "on") for (const [ev, f] of Object.entries(v)) n.addEventListener(ev, f);
    else if (k === "attrs") for (const [a, x] of Object.entries(v)) x != null && n.setAttribute(a, x);
    else n[k] = v;
  }
  for (const k of kids.flat()) if (k != null && k !== false) n.append(k);
  return n;
};
// Like append(), but skips null/false so optional parts never print as "null".
const put = (parent, ...kids) => { for (const k of kids.flat()) if (k != null && k !== false) parent.append(k); };
const norm = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const fmtSize = (n) => (n >= 1e9 ? (n / 1e9).toFixed(1) + " GB" : n >= 1e6 ? (n / 1e6).toFixed(n >= 1e8 ? 0 : 1) + " MB" : Math.max(1, Math.round(n / 1e3)) + " KB");
const fmtTime = (s) => { s = Math.max(0, Math.floor(s || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const fmtDate = (t) => new Date(t).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const reduceMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

export function initKitchen(ctx) {
  C = ctx;
  setupDialogs();
  $("#recipe-diff").addEventListener("change", () => C.renderRecipeList());
  $("#recipe-sort").addEventListener("change", () => C.renderRecipeList());
  $("#rate-all").addEventListener("click", rateAll);
  $("#diff-help").addEventListener("click", showRules);
  $("#add-recipe").addEventListener("click", addRecipeFromPage);
  document.querySelectorAll("[data-open-settings]").forEach((b) => b.addEventListener("click", openSettings));
  document.querySelectorAll("[data-open-collection]").forEach((b) => b.addEventListener("click", openCollection));
  $("#card-pill").addEventListener("click", () => current.entry && openRecipe(current.entry));
  window.addEventListener("online", () => document.body.classList.remove("offline"));
  window.addEventListener("offline", () => document.body.classList.add("offline"));
  if (!navigator.onLine) document.body.classList.add("offline");
  resumeJobs();
}

/* ======================= Recipe records ======================= */

export const recipeId = (entry) => "r" + hashId(norm(entry.name) + "|" + entry.main);
const keyOf = (fp, entry) => fp + "|" + recipeId(entry);

let ratings = new Map(); // rid -> { label, provisional, status }
let videoSet = new Set(); // rid with a saved video
export async function loadBookState() {
  ratings = new Map();
  videoSet = new Set();
  try {
    for (const r of await recipesDb.by(C.S.fp)) ratings.set(r.rid, { label: r.difficulty?.label || null, score: r.difficulty?.score ?? null, provisional: r.difficulty?.provisional !== false || r.status !== "confirmed", status: r.status });
    for (const k of await videosDb.keysBy(C.S.fp)) videoSet.add(k.split("|")[1]);
  } catch (e) { console.warn(e); }
}

// Filter + sort the recipe list using the difficulty controls (search keeps working).
export function filterRecipes(list) {
  const want = $("#recipe-diff").value;
  const sort = $("#recipe-sort").value;
  let out = list.map((r) => ({ r, d: ratings.get(recipeId(r)) }));
  if (want === "unrated") out = out.filter((x) => !x.d?.label);
  else if (want) out = out.filter((x) => x.d?.label === want);
  if (sort !== "book") {
    const dir = sort === "hard" ? -1 : 1;
    out.sort((a, b) => (a.d?.score == null) - (b.d?.score == null) || dir * ((a.d?.score ?? 0) - (b.d?.score ?? 0)));
  }
  return out.map((x) => x.r);
}

// Extra bits on each row of the recipe list.
export function decorateRow(li, entry) {
  const rid = recipeId(entry);
  const d = ratings.get(rid);
  const btn = li.querySelector("button");
  if (d?.label) btn.querySelector(".name").append(" ", el("span", { className: "chip d-" + d.label.toLowerCase(), textContent: d.label + (d.provisional ? "*" : ""), title: d.provisional ? "Estimate from an unchecked or incomplete recipe" : "Estimate from the checked recipe" }));
  if (d?.status === "confirmed") btn.querySelector(".name").append(" ", el("span", { className: "chip ok", textContent: "✓", title: "Checked against the book" }));
  if (videoSet.has(rid)) btn.querySelector(".name").append(" ", el("span", { className: "chip vid", textContent: "▶", title: "Has a video" }));
  const card = el("button", { className: "icon-btn card-btn", title: "Recipe card & video", attrs: { "aria-label": `Recipe card and video for ${entry.name}` }, on: { click: () => { openRecipe(entry); C.closeNavOnSmall(); } } });
  card.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><rect x="4" y="3.5" width="16" height="17" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M8 8.5h8M8 12h8M8 15.5h5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>';
  li.classList.add("has-card");
  li.append(card);
}

// The recipe last opened from the list: a pill over the page offers its card.
const current = { entry: null };
export function noteRecipeVisited(entry) {
  current.entry = entry;
  const p = $("#card-pill");
  p.hidden = false;
  $("#card-pill-name").textContent = entry.name;
}
export function hidePill() { current.entry = null; $("#card-pill").hidden = true; }

async function pageInfo(index) {
  const page = await C.S.doc.getPage(index + 1);
  const [x0, y0, x1, y1] = page.view;
  return { index, label: C.S.labels[index], w: x1, h: y1, x0, y0, lines: await C.getLines(index, page) };
}

// The stored record for a recipe, extracting a draft from the page if needed.
async function getRecord(entry, { extract = true } = {}) {
  const key = keyOf(C.S.fp, entry);
  let rec = await recipesDb.get(key).catch(() => null);
  if (rec && !(rec.status === "draft" && rec.parserVersion < PARSER_VERSION && !rec.history.length)) return rec;
  if (!extract) return rec;
  const start = C.S.labelToIndex.get(entry.main);
  if (start == null) throw new Error("This recipe's page isn't in the PDF.");
  const pages = [await pageInfo(start)];
  if (start + 1 < C.S.doc.numPages) pages.push(await pageInfo(start + 1));
  const ex = extractRecipe(pages, entry.name);
  const scanned = pages[0].lines.map((l) => l.text).join(" ");
  const cov = pageCoverage(scanned);
  if (cov === "none") ex.issues = ["This page has no readable text (it's a scanned image), so nothing could be read automatically. Type the title, ingredients and steps exactly as shown in the page image. Automatic text recognition (OCR) isn't built into this app yet; nothing is sent anywhere to read it."];
  else if (cov === "garbled") ex.issues.unshift("The text on this page looks garbled (bad encoding). Compare every value with the page image carefully.");
  if (cov === "none" || cov === "garbled") ex.extractionConfidence = "low";
  const draft = toRecord(ex, entry, pages);
  rec = {
    key, fp: C.S.fp, rid: recipeId(entry), bookId: C.S.bookId, bookTitle: C.S.title, indexName: entry.name, page: entry.main,
    status: "draft", parserVersion: PARSER_VERSION, coverage: cov,
    original: structuredClone(draft), current: draft, checks: {}, history: [], created: Date.now(), updated: Date.now(),
  };
  rec.difficulty = rateRecipe(draft, { stepsUncertain: true });
  await saveRecord(rec);
  return rec;
}

function toRecord(ex, entry, pages) {
  const t = (f) => (f ? f.text : null);
  const r = {
    title: ex.title || entry.name,
    yield: t(ex.yield), prepTime: t(ex.prepTime), cookTime: t(ex.cookTime), totalTime: t(ex.totalTime),
    metaSources: { yield: ex.yield?.source || null, prepTime: ex.prepTime?.source || null, cookTime: ex.cookTime?.source || null, totalTime: ex.totalTime?.source || null, title: ex.titleSource },
    ingredients: ex.ingredients.map((i) => ({ id: i.id, quantity: i.quantity, name: i.name, preparation: i.preparation, group: !!i.group, sourceText: i.sourceText, source: i.source, flags: i.flags })),
    steps: ex.steps.map((s) => ({ id: s.id, number: s.number, heading: s.heading || null, text: s.text, source: s.source, flags: s.flags })),
    notes: ex.notes.map((n) => ({ id: n.id, text: n.text, source: n.source, flags: n.flags })),
    issues: ex.issues, extractionConfidence: ex.extractionConfidence, stepBoundariesUncertain: !!ex.stepBoundariesUncertain,
  };
  const pagesUsed = new Set([entry.main]);
  for (const x of [...r.ingredients, ...r.steps, ...r.notes]) if (x.source?.page) pagesUsed.add(x.source.page);
  r.sourcePages = pages.map((p) => p.label).filter((l) => pagesUsed.has(l));
  return r;
}

async function saveRecord(rec) {
  rec.updated = Date.now();
  try { await recipesDb.put(rec); }
  catch (e) { throw isQuotaError(e) ? new Error("This device is out of storage. Delete some videos (Settings) and try again.") : e; }
  ratings.set(rec.rid, { label: rec.difficulty?.label || null, score: rec.difficulty?.score ?? null, provisional: rec.difficulty?.provisional !== false || rec.status !== "confirmed", status: rec.status });
}

// The structured record handed to the storyboard (only from a confirmed recipe).
function confirmedRecipe(rec) {
  const c = rec.current;
  return {
    id: rec.key, bookFingerprint: rec.fp, title: c.title, sourcePages: c.sourcePages,
    yield: c.yield || null, prepTime: c.prepTime || null, cookTime: c.cookTime || null, totalTime: c.totalTime || null,
    ingredients: c.ingredients.map((i) => ({ id: i.id, quantity: i.quantity || null, name: i.name, preparation: i.preparation || null, group: !!i.group, sourceText: i.sourceText || null })),
    steps: c.steps.map((s, k) => ({ id: s.id, number: k + 1, heading: s.heading || null, text: s.text, sourcePage: s.source?.page || null })),
    notes: c.notes.map((n) => ({ id: n.id, text: n.text })),
    extractionConfidence: c.extractionConfidence, uncertainFields: [], difficulty: rec.difficulty,
  };
}

// Add a recipe the list doesn't have (scanned page, or missed by detection).
async function addRecipeFromPage() {
  const label = C.S.labels[C.S.current];
  const name = prompt(`Name of the recipe on page ${label}, as printed in the book:`);
  if (!name || !name.trim()) return;
  const entry = { name: name.trim(), pages: [label], custom: true };
  const list = (await db.get("custom:" + C.S.fp).catch(() => null)) || [];
  if (!list.some((e) => norm(e.name) === norm(entry.name) && e.pages[0] === label)) list.push(entry);
  await db.set("custom:" + C.S.fp, list);
  C.invalidateFinder?.();
  entry.main = label; entry.extra = []; entry.key = norm(entry.name);
  if (!C.S.recipes.some((e) => e.key === entry.key && e.main === label)) C.S.recipes.push(entry);
  C.renderRecipeList();
  $('[data-tab="recipes"]').hidden = false;
  noteRecipeVisited(entry);
  openRecipe(entry, "review");
}

/* ======================= Rate all recipes (local only) ======================= */
let rating = null;
async function rateAll() {
  const btn = $("#rate-all");
  if (rating) { rating.stop = true; return; }
  const list = C.S.recipes;
  if (!list.length) return;
  rating = { stop: false };
  btn.textContent = "Stop";
  const status = $("#rate-status");
  let n = 0;
  try {
    for (const entry of list) {
      if (rating.stop) break;
      if (!ratings.has(recipeId(entry))) {
        try { await getRecord(entry); } catch (e) { console.warn(entry.name, e); }
      }
      if (++n % 10 === 0) { status.textContent = `Reading recipes on this device… ${n} of ${list.length}`; await new Promise((r) => setTimeout(r)); }
    }
    status.textContent = rating.stop ? `Stopped after ${n} recipes.` : `Rated ${list.length} recipes from their pages. * = draft estimate; open a recipe card to check it against the book.`;
  } finally {
    rating = null;
    btn.textContent = "Rate recipes";
    C.renderRecipeList();
  }
}

function showRules() {
  const F = RULES.factors;
  const body = el("div", {},
    el("p", { textContent: "Difficulty is an estimate of how involved a recipe is, worked out from what the book states. It isn't an objective fact." }),
    el("table", { className: "rules" },
      el("thead", {}, el("tr", {}, ...["Factor", "Low (1)", "Medium (2)", "High (3)", "Weight"].map((t) => el("th", { textContent: t })))),
      el("tbody", {}, ...Object.values(F).map((f) => el("tr", {}, el("td", { textContent: f.label }), ...f.describe.map((d) => el("td", { textContent: d })), el("td", { textContent: Math.round(f.weight * 100) + "%" }))))),
    el("p", { textContent: "The weighted 1–3 score becomes 0–100: Easy 0–33, Moderate 34–66, Challenging 67–100. If the book doesn't state a factor (often the total time), it's left out, the other weights are scaled up, and the rating is marked provisional (*). A rating from a recipe nobody has checked yet is also marked *." }),
    el("p", { textContent: "“Rate recipes” reads every recipe page in this book on this device to make draft ratings. Nothing is sent anywhere." }));
  modal("How difficulty is estimated", body);
}

/* ======================= Recipe card dialog ======================= */
const dlg = () => $("#recipe-dlg");
let open = null; // { entry, rec, tab, work, ... }

export async function openRecipe(entry, tab = "card") {
  const d = dlg();
  d.querySelector(".dlg-title").textContent = entry.name;
  d.querySelector(".dlg-sub").textContent = `${C.S.title} · page ${entry.main}`;
  const body = $("#recipe-body");
  body.textContent = "";
  put(body, el("p", { className: "muted pad", textContent: "Reading the recipe from its page…" }));
  if (!d.open) d.showModal();
  try {
    const rec = await getRecord(entry);
    open = { entry, rec, tab };
    d.querySelector(".dlg-title").textContent = rec.current.title;
    showTab(tab);
  } catch (e) {
    body.textContent = "";
    put(body, el("p", { className: "err pad", textContent: "Couldn't read this recipe: " + (e.message || e) }));
  }
}

function showTab(tab) {
  open.tab = tab;
  dlg().querySelectorAll(".dlg-tabs [data-t]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.t === tab)));
  stopPlayer();
  const body = $("#recipe-body");
  body.textContent = "";
  body.className = "dlg-body t-" + tab;
  if (tab === "card") renderCard(body);
  else if (tab === "review") renderReview(body);
  else renderVideoTab(body);
  body.scrollTop = 0;
}

function statusBadge(rec) {
  const s = rec.status;
  const t = s === "confirmed" ? "Checked against the book" : s === "skipped" ? "Skipped" : "Not checked yet";
  return el("span", { className: "badge s-" + s, textContent: t });
}
const notStated = (v) => v || el("span", { className: "muted", textContent: "not stated" });

function difficultyBlock(rec) {
  const d = rec.difficulty;
  const wrap = el("section", { className: "diff" }, el("h3", { textContent: "Difficulty (estimate)" }));
  if (!d || !d.label) { put(wrap, el("p", { className: "muted", textContent: explainRating(d) })); return wrap; }
  put(wrap, el("p", {}, el("span", { className: "chip big d-" + d.label.toLowerCase(), textContent: d.label + (d.provisional ? " · provisional" : "") }), ` score ${d.score}/100`));
  const ul = el("ul", { className: "factors" });
  for (const [k, f] of Object.entries(RULES.factors)) {
    const v = d.factors[k];
    ul.append(el("li", {}, el("strong", { textContent: f.label + ": " }),
      v ? `${v.value}${v.unit ? " " + v.unit : ""} → ${["low", "medium", "high"][v.level - 1]} (${v.band}; weight ${Math.round(v.effectiveWeight * 100)}%)` : el("span", { className: "muted", textContent: "not stated in the book, left out" })));
  }
  put(wrap, ul);
  if (d.timeNote) put(wrap, el("p", { className: "muted small", textContent: "Time used: " + d.timeNote + "." }));
  if (d.provisional) put(wrap, el("p", { className: "muted small", textContent: rec.status !== "confirmed" ? "Provisional: worked out from the unchecked first reading." : "Provisional: " + d.missing.join(", ").toLowerCase() + " not stated." }));
  put(wrap, el("button", { className: "link-btn small", textContent: "How is this worked out?", on: { click: showRules } }));
  return wrap;
}

function pageLinks(rec) {
  return rec.current.sourcePages.map((p, i) => [i ? ", " : "", el("button", { className: "link-btn", textContent: "p. " + p, on: { click: () => { dlg().close(); const ix = C.S.labelToIndex.get(p); if (ix != null) C.goTo(ix, { highlightText: rec.current.title }); } } })]);
}

async function renderCard(body) {
  const { rec } = open;
  const c = rec.current;
  const vid = await videosDb.get(rec.key).catch(() => null);
  const top = el("div", { className: "card-top" },
    statusBadge(rec),
    el("span", { className: "muted small", textContent: rec.status === "confirmed" ? `Checked ${fmtDate(rec.confirmedAt)}` : `First reading: ${c.extractionConfidence} confidence` }));
  const actions = el("div", { className: "card-actions" });
  put(actions, el("button", { className: "btn primary big", textContent: "▶ Watch the recipe video", on: { click: () => (vid && vid.kind !== "preview" ? showTab("video") : askScaleThenPlay(body, rec)) } }));
  if (rec.status !== "confirmed") {
    put(actions, el("button", { className: "btn", textContent: "Check against the book", on: { click: () => showTab("review") } }));
    put(actions, el("p", { className: "muted small", textContent: "Not checked yet: the video is a marked draft until every quantity, time, temperature and step is checked against the page." }));
  }
  const meta = el("dl", { className: "meta" },
    el("dt", { textContent: "Makes" }), el("dd", {}, notStated(c.yield)),
    el("dt", { textContent: "Prep time" }), el("dd", {}, notStated(c.prepTime)),
    el("dt", { textContent: "Cook time" }), el("dd", {}, notStated(c.cookTime)),
    el("dt", { textContent: "Total time" }), el("dd", {}, notStated(c.totalTime)),
    el("dt", { textContent: "From" }), el("dd", {}, `${C.S.title}, `, ...pageLinks(rec).flat()));
  const issues = rec.status !== "confirmed" && c.issues?.length ? el("div", { className: "note warn" }, el("strong", { textContent: "Needs attention: " }), c.issues.join(" ")) : null;
  put(body, el("div", { className: "card" }, top, issues, actions, meta, recipeText(c), difficultyBlock(rec)));
}

function recipeText(c) {
  const ing = el("ul", { className: "ings" }, ...c.ingredients.map((i) => i.group
    ? el("li", { className: "group", textContent: i.name })
    : el("li", {}, el("span", { className: "qty", textContent: i.quantity || "" }), " ", el("span", { textContent: i.name }), i.preparation ? el("span", { className: "muted", textContent: ", " + i.preparation }) : null)));
  const steps = el("ol", { className: "steps" }, ...c.steps.map((s) => el("li", {}, s.heading ? el("strong", { textContent: s.heading + (s.text ? ". " : "") }) : null, s.text)));
  const notes = c.notes.length ? [el("h3", { textContent: "Notes from the book" }), el("ul", { className: "notes" }, ...c.notes.map((n) => el("li", { textContent: n.text })))] : [];
  return el("div", { className: "recipe-text" },
    el("h3", { textContent: "Ingredients" }), c.ingredients.length ? ing : el("p", { className: "muted", textContent: "None recognised yet." }),
    el("h3", { textContent: "Method" }), c.steps.length ? steps : el("p", { className: "muted", textContent: "None recognised yet." }), ...notes);
}

/* ======================= Review: compare with the page ======================= */
function renderReview(body) {
  const { rec } = open;
  const W = structuredClone(rec.current);
  const checks = structuredClone(rec.checks || {});
  open.work = { W, checks, dirty: false };
  const pagesPane = el("div", { className: "rv-pages", attrs: { "aria-label": "Book pages" } });
  const form = el("div", { className: "rv-form" });
  put(body, el("div", { className: "review" }, pagesPane, form));
  renderPages(pagesPane, W.sourcePages.length ? W.sourcePages : [rec.page]);
  drawForm(form);
}

async function renderPages(pane, labels) {
  pane.textContent = "";
  const main = C.S.labelToIndex.get(labels[0]);
  const all = new Set(labels);
  if (main != null && main + 1 < C.S.doc.numPages) all.add(C.S.labels[main + 1]);
  for (const label of all) {
    const ix = C.S.labelToIndex.get(label);
    if (ix == null) continue;
    const holder = el("div", { className: "rv-page", attrs: { "data-page": label } }, el("div", { className: "rv-pnum", textContent: "Page " + label }));
    pane.append(holder);
    const page = await C.S.doc.getPage(ix + 1);
    const w = Math.max(240, pane.clientWidth - 24);
    const vp = page.getViewport({ scale: w / page.getViewport({ scale: 1 }).width });
    const dpr = Math.min(2.5, window.devicePixelRatio || 1);
    const canvas = el("canvas", { width: Math.round(vp.width * dpr), height: Math.round(vp.height * dpr) });
    canvas.style.width = vp.width + "px"; canvas.style.height = vp.height + "px";
    holder.style.width = vp.width + "px";
    holder.append(canvas, el("div", { className: "rv-hl", hidden: true }));
    holder._vp = vp;
    await page.render({ canvasContext: canvas.getContext("2d"), viewport: page.getViewport({ scale: vp.scale * dpr }) }).promise.catch(() => {});
  }
}

function showSource(src) {
  const pane = $(".rv-pages");
  if (!pane || !src) return;
  pane.querySelectorAll(".rv-hl").forEach((h) => (h.hidden = true));
  const holder = pane.querySelector(`[data-page="${CSS.escape(src.page)}"]`);
  if (!holder || !holder._vp || !src.rect) return;
  const [x1, y1, x2, y2] = holder._vp.convertToViewportRectangle(src.rect);
  const hl = holder.querySelector(".rv-hl");
  Object.assign(hl.style, { left: Math.min(x1, x2) - 4 + "px", top: Math.min(y1, y2) - 3 + "px", width: Math.abs(x2 - x1) + 8 + "px", height: Math.abs(y2 - y1) + 6 + "px" });
  hl.hidden = false;
  const top = holder.offsetTop + Math.min(y1, y2) - pane.clientHeight / 3;
  pane.scrollTo({ top, behavior: reduceMotion() ? "auto" : "smooth" });
}

const FLAG_TEXT = { fraction: "fraction", range: "range", decimal: "decimal", "no quantity found": "no quantity", "unusual characters": "odd characters", "may be several ingredients": "several items?", temperature: "temperature", time: "time", "step boundary": "step split?" };

function drawForm(form) {
  const { rec, work } = open;
  const { W, checks } = work;
  form.textContent = "";
  const changed = () => { work.dirty = true; updateConfirm(); };
  const origOf = (kind, id) => (rec.original[kind] || []).find((x) => x.id === id);

  put(form, el("div", { className: "note" },
    el("strong", { textContent: "Compare each line with the page. " }),
    "Tap a field to highlight where it came from. Fix anything that differs, then tick it. Leave a time or yield empty if the book doesn't state it. Values are never filled in or converted for you."));
  if (W.issues?.length) put(form, el("div", { className: "note warn" }, W.issues.join(" ")));

  // Title, yield, times
  const metaBox = el("fieldset", { className: "rv-meta" }, el("legend", { textContent: "Recipe details" }));
  for (const [k, label] of [["title", "Title"], ["yield", "Makes / serves"], ["prepTime", "Prep time"], ["cookTime", "Cook time"], ["totalTime", "Total time"]]) {
    const id = "m-" + k;
    const input = el("input", { value: W[k] || "", placeholder: k === "title" ? "" : "not stated in the book", attrs: { id, "aria-label": label },
      on: { input: (e) => { W[k] = e.target.value.trim() || null; changed(); }, focus: () => showSource(W.metaSources?.[k]) } });
    metaBox.append(el("div", { className: "rv-row" }, el("label", { htmlFor: id, textContent: label }), input, tick("meta:" + k, label)));
  }
  put(form, metaBox);

  // Ingredients
  const ingBox = el("fieldset", {}, el("legend", { textContent: `Ingredients (${W.ingredients.filter((i) => !i.group).length})` }));
  W.ingredients.forEach((it, idx) => {
    const o = origOf("ingredients", it.id);
    const row = el("div", { className: "rv-item" + (it.flags?.length ? " flagged" : "") });
    const q = el("input", { className: "q", value: it.quantity || "", placeholder: it.group ? "—" : "quantity", attrs: { "aria-label": `Quantity, ingredient ${idx + 1}` }, on: { input: (e) => { it.quantity = e.target.value.trim() || null; changed(); } } });
    const n = el("input", { className: "n", value: it.name || "", placeholder: "ingredient", attrs: { "aria-label": `Ingredient ${idx + 1}` }, on: { input: (e) => { it.name = e.target.value.trim(); changed(); } } });
    const p = el("input", { className: "p", value: it.preparation || "", placeholder: "preparation (as printed)", attrs: { "aria-label": `Preparation, ingredient ${idx + 1}` }, on: { input: (e) => { it.preparation = e.target.value.trim() || null; changed(); } } });
    row.addEventListener("focusin", () => showSource(it.source));
    const grp = el("label", { className: "mini" }, el("input", { type: "checkbox", checked: !!it.group, on: { change: (e) => { it.group = e.target.checked; changed(); drawForm(form); } } }), " sub-heading");
    put(row, el("div", { className: "rv-fields" }, q, n, p),
      el("div", { className: "rv-tools" }, flagChips(it.flags), grp, ...itemTools(W.ingredients, idx, form, changed), tick("ing:" + it.id, `ingredient ${idx + 1}`)),
      o && (o.quantity !== it.quantity || o.name !== it.name || o.preparation !== it.preparation) ? el("p", { className: "orig", textContent: "First reading: " + (o.sourceText || [o.quantity, o.name, o.preparation].filter(Boolean).join(" ")) }) : null);
    ingBox.append(row);
  });
  ingBox.append(el("button", { className: "btn small", textContent: "+ Add ingredient", on: { click: () => { W.ingredients.push({ id: newItemId(W.ingredients, "i"), quantity: null, name: "", preparation: null, flags: [], source: null }); changed(); drawForm(form); } } }));
  put(form, ingBox);

  // Steps
  const stepBox = el("fieldset", {}, el("legend", { textContent: `Method (${W.steps.length} steps)` }));
  W.steps.forEach((s, idx) => {
    const o = origOf("steps", s.id);
    const row = el("div", { className: "rv-item" + (s.flags?.length ? " flagged" : "") });
    const head = el("input", { className: "h", value: s.heading || "", placeholder: "heading (if the book has one)", attrs: { "aria-label": `Heading, step ${idx + 1}` }, on: { input: (e) => { s.heading = e.target.value.trim() || null; changed(); } } });
    const ta = el("textarea", { value: s.text, rows: Math.min(8, Math.max(2, Math.ceil(s.text.length / 70))), attrs: { "aria-label": `Step ${idx + 1}` }, on: { input: (e) => { s.text = e.target.value; changed(); } } });
    row.addEventListener("focusin", () => showSource(s.source));
    const split = el("button", { className: "btn small", textContent: "Split at cursor", title: "Split this step in two where the cursor is", on: { click: () => {
      const at = ta.selectionStart;
      if (!at || at >= s.text.length) return;
      const rest = s.text.slice(at).trim();
      s.text = s.text.slice(0, at).trim();
      W.steps.splice(idx + 1, 0, { id: newItemId(W.steps, "s"), heading: null, text: rest, source: s.source, flags: [] });
      delete checks["step:" + s.id];
      changed(); drawForm(form);
    } } });
    const merge = idx > 0 ? el("button", { className: "btn small", textContent: "Join with previous", on: { click: () => {
      const prev = W.steps[idx - 1];
      prev.text = (prev.text + " " + (s.heading ? s.heading + ". " : "") + s.text).trim();
      W.steps.splice(idx, 1);
      delete checks["step:" + prev.id];
      changed(); drawForm(form);
    } } }) : null;
    put(row, el("div", { className: "rv-step-n", textContent: `Step ${idx + 1}` }), head, ta,
      el("div", { className: "rv-tools" }, flagChips(s.flags), split, merge, ...itemTools(W.steps, idx, form, changed), tick("step:" + s.id, `step ${idx + 1}`)),
      o && o.text !== s.text ? el("details", { className: "orig" }, el("summary", { textContent: "First reading" }), o.text) : null);
    stepBox.append(row);
  });
  stepBox.append(el("button", { className: "btn small", textContent: "+ Add step", on: { click: () => { W.steps.push({ id: newItemId(W.steps, "s"), heading: null, text: "", flags: [], source: null }); changed(); drawForm(form); } } }));
  stepBox.append(el("div", { className: "rv-row" }, el("span", { textContent: "The steps are split and ordered the way the book has them." }), tick("meta:steps", "step order and splits")));
  put(form, stepBox);

  // Notes
  const noteBox = el("fieldset", {}, el("legend", { textContent: `Notes from the book (${W.notes.length})` }));
  W.notes.forEach((nt, idx) => {
    const row = el("div", { className: "rv-item" });
    row.addEventListener("focusin", () => showSource(nt.source));
    put(row, el("textarea", { value: nt.text, rows: 2, attrs: { "aria-label": `Note ${idx + 1}` }, on: { input: (e) => { nt.text = e.target.value; changed(); } } }),
      el("div", { className: "rv-tools" }, flagChips(nt.flags), ...itemTools(W.notes, idx, form, changed), tick("note:" + nt.id, `note ${idx + 1}`)));
    noteBox.append(row);
  });
  noteBox.append(el("button", { className: "btn small", textContent: "+ Add note", on: { click: () => { W.notes.push({ id: newItemId(W.notes, "n"), text: "", flags: [], source: null }); changed(); drawForm(form); } } }));
  put(form, noteBox);

  // History of edits
  if (rec.history?.length) {
    put(form, el("details", { className: "history" }, el("summary", { textContent: `Changes made by the family (${rec.history.length})` }),
      el("ul", {}, ...rec.history.slice().reverse().map((h) => el("li", {}, el("strong", { textContent: fmtDate(h.at) + ": " }), h.changes.join("; "))))));
  }

  const bar = el("div", { className: "rv-bar" },
    el("button", { className: "btn", textContent: "Tick all unflagged", title: "Tick every row without a warning that you have compared with the page", on: { click: () => {
      for (const i of W.ingredients) if (!i.flags?.length) checks["ing:" + i.id] = true;
      for (const s of W.steps) if (!s.flags?.length) checks["step:" + s.id] = true;
      for (const n of W.notes) if (!n.flags?.length) checks["note:" + n.id] = true;
      drawForm(form);
    } } }),
    el("button", { className: "btn", textContent: "Save draft", on: { click: () => saveReview(false) } }),
    el("button", { className: "btn primary", attrs: { id: "rv-confirm" }, textContent: "Confirm recipe", on: { click: () => saveReview(true) } }),
    el("span", { className: "rv-left muted small", attrs: { id: "rv-left", "aria-live": "polite" } }),
    el("span", { className: "spacer" }),
    el("button", { className: "link-btn small", textContent: "Start again from the page", on: { click: async () => {
      if (!confirm("Throw away your edits and read the recipe from the page again? Your change history is kept.")) return;
      open.rec.current = structuredClone(open.rec.original);
      open.rec.checks = {};
      showTab("review");
    } } }),
    el("button", { className: "link-btn small danger", textContent: rec.status === "skipped" ? "Un-skip" : "Skip this recipe", on: { click: skipRecipe } }));
  put(form, bar);
  updateConfirm();

  function tick(key, label) {
    return el("label", { className: "tick", title: "I compared this with the page" },
      el("input", { type: "checkbox", checked: !!checks[key], attrs: { "aria-label": `Checked against the page: ${label}` }, on: { change: (e) => { checks[key] = e.target.checked; work.dirty = true; updateConfirm(); } } }), el("span", { textContent: "checked" }));
  }
}
function flagChips(flags) {
  return (flags || []).length ? el("span", { className: "flags" }, ...flags.map((f) => el("span", { className: "flag", textContent: FLAG_TEXT[f] || f, title: "Check this carefully against the page" }))) : null;
}
function itemTools(arr, idx, form, changed) {
  const mk = (label, aria, fn, dis) => el("button", { className: "icon-btn tiny", textContent: label, disabled: !!dis, attrs: { "aria-label": aria }, on: { click: () => { fn(); changed(); drawForm(form); } } });
  return [
    mk("↑", "Move up", () => arr.splice(idx - 1, 0, arr.splice(idx, 1)[0]), idx === 0),
    mk("↓", "Move down", () => arr.splice(idx + 1, 0, arr.splice(idx, 1)[0]), idx === arr.length - 1),
    mk("✕", "Delete", () => arr.splice(idx, 1)),
  ];
}
function newItemId(arr, p) { let n = arr.length + 1; while (arr.some((x) => x.id === p + n)) n++; return p + n; }

function missingChecks() {
  const { W, checks } = open.work;
  const left = [];
  if (!W.title?.trim()) left.push("a title");
  if (!W.ingredients.some((i) => !i.group && i.name)) left.push("at least one ingredient");
  if (!W.steps.some((s) => s.text.trim())) left.push("at least one step");
  const count = (arr, p) => arr.filter((x) => !checks[p + x.id]).length;
  const ni = count(W.ingredients, "ing:"), ns = count(W.steps, "step:"), nn = count(W.notes, "note:");
  const nm = ["title", "yield", "prepTime", "cookTime", "totalTime", "steps"].filter((k) => !checks["meta:" + k]).length;
  if (ni) left.push(`${ni} ingredient${ni > 1 ? "s" : ""}`);
  if (ns) left.push(`${ns} step${ns > 1 ? "s" : ""}`);
  if (nn) left.push(`${nn} note${nn > 1 ? "s" : ""}`);
  if (nm) left.push(`${nm} detail${nm > 1 ? "s" : ""}`);
  if (W.ingredients.some((i) => !i.group && !i.name)) left.push("an ingredient with no name");
  return left;
}
function updateConfirm() {
  const left = missingChecks();
  const b = $("#rv-confirm");
  if (!b) return;
  b.disabled = left.length > 0;
  $("#rv-left").textContent = left.length ? "To confirm, check: " + left.join(", ") + "." : "Everything is checked.";
}

function diffSummary(a, b) {
  const ch = [];
  for (const k of ["title", "yield", "prepTime", "cookTime", "totalTime"]) if ((a[k] || null) !== (b[k] || null)) ch.push(`${k}: “${a[k] || "not stated"}” → “${b[k] || "not stated"}”`);
  const line = (i) => [i.quantity, i.name, i.preparation].filter(Boolean).join(" ");
  const ai = new Map(a.ingredients.map((i) => [i.id, i])), bi = new Map(b.ingredients.map((i) => [i.id, i]));
  for (const [id, i] of bi) { const o = ai.get(id); if (!o) ch.push(`added ingredient “${line(i)}”`); else if (line(o) !== line(i) || !!o.group !== !!i.group) ch.push(`ingredient “${line(o)}” → “${line(i)}”`); }
  for (const [id, o] of ai) if (!bi.has(id)) ch.push(`removed ingredient “${line(o)}”`);
  const as = new Map(a.steps.map((s) => [s.id, s])), bs = new Map(b.steps.map((s) => [s.id, s]));
  b.steps.forEach((s, k) => { const o = as.get(s.id); if (!o) ch.push(`added step ${k + 1}`); else if (o.text !== s.text || (o.heading || null) !== (s.heading || null)) ch.push(`edited step ${k + 1}`); });
  for (const [id] of as) if (!bs.has(id)) ch.push("removed a step");
  if (a.steps.map((s) => s.id).join() !== b.steps.filter((s) => as.has(s.id)).map((s) => s.id).join() && a.steps.length === b.steps.length) ch.push("reordered steps");
  if (JSON.stringify(a.notes.map((n) => n.text)) !== JSON.stringify(b.notes.map((n) => n.text))) ch.push("edited notes");
  return ch;
}

async function saveReview(confirmIt) {
  const { rec, work } = open;
  const W = work.W;
  W.ingredients = W.ingredients.filter((i) => i.name || i.quantity);
  W.steps = W.steps.filter((s) => s.text.trim() || s.heading);
  W.steps.forEach((s, k) => (s.number = k + 1));
  W.notes = W.notes.filter((n) => n.text.trim());
  if (confirmIt && missingChecks().length) return updateConfirm();
  const changes = diffSummary(rec.current, W);
  if (changes.length) rec.history.push({ at: Date.now(), changes });
  const pagesUsed = new Set([rec.page]);
  for (const x of [...W.ingredients, ...W.steps, ...W.notes]) if (x.source?.page) pagesUsed.add(x.source.page);
  W.sourcePages = [...pagesUsed].sort((a, b) => (C.S.labelToIndex.get(a) ?? 0) - (C.S.labelToIndex.get(b) ?? 0));
  const wasConfirmed = rec.status === "confirmed";
  rec.current = W;
  rec.checks = work.checks;
  if (confirmIt) {
    rec.status = "confirmed";
    rec.confirmedAt = Date.now();
    rec.current.extractionConfidence = "high"; // a person checked every field
    rec.current.issues = [];
  } else if (wasConfirmed && changes.length) {
    rec.status = "draft"; // edits after confirming need checking again
  }
  rec.difficulty = rateRecipe(rec.current, { stepsUncertain: rec.status !== "confirmed" });
  try { await saveRecord(rec); } catch (e) { alert(e.message); return; }
  work.dirty = false;
  C.renderRecipeList();
  if (confirmIt) showTab("card"); else { drawForm($(".rv-form")); toast("Draft saved."); }
}

async function skipRecipe() {
  const { rec } = open;
  if (rec.status === "skipped") { rec.status = "draft"; delete rec.skipReason; }
  else {
    const why = prompt("Why skip this recipe? (for example: page unreadable, recipe cut off)", rec.coverage === "none" ? "Page is a scan with no readable text" : "");
    if (why == null) return;
    rec.status = "skipped";
    rec.skipReason = why.trim() || "No reason given";
  }
  await saveRecord(rec);
  C.renderRecipeList();
  showTab("card");
}

/* ======================= Video tab ======================= */
const server = () => local.get("videoServer") || { url: "", code: "" };
const consent = () => local.get("videoConsent");
const activeJobs = new Map(); // recipe key -> { stage, progress, abort, error, kind }
let compositing = false;

async function api(path, opts = {}) {
  const s = server();
  if (!s.url) throw new Error("No video server is set up. Open Settings to add it.");
  if (!navigator.onLine) throw new Error("You're offline. Making a video needs an internet connection.");
  const r = await fetch(s.url.replace(/\/$/, "") + path, { ...opts, headers: { "content-type": "application/json", "x-family-code": s.code || "", ...(opts.headers || {}) } })
    .catch(() => { throw new Error("Couldn't reach the video server. Check the address in Settings and your connection."); });
  if (r.status === 204) return null;
  const ct = r.headers.get("content-type") || "";
  if (!ct.includes("json")) { if (!r.ok) throw new Error(`The video server answered with an error (HTTP ${r.status}).`); return r; }
  const body = await r.json();
  if (!r.ok) throw Object.assign(new Error(body.error || `Server error (HTTP ${r.status})`), { status: r.status, body });
  return body;
}

async function renderVideoTab(body) {
  const { rec } = open;
  const vid = await videosDb.get(rec.key).catch(() => null);
  const job = activeJobs.get(rec.key);
  if (job) return renderProgress(body, rec, job);
  if (vid) return renderPlayer(body, rec, vid);
  const box = el("div", { className: "video-start" });
  put(body, box, commentsBlock(rec));
  const playBtn = el("button", { className: "btn primary big", textContent: "▶ Play stop-motion preview", on: { click: () => askScaleThenPlay(body, rec) } });
  if (rec.status !== "confirmed") {
    put(box, el("h3", { textContent: "Stop-motion preview" }),
      el("p", { textContent: "See the recipe come to life as a paper-cutout animation drawn on this device. Free, instant, and nothing is sent anywhere." }),
      playBtn,
      el("p", { className: "muted small", textContent: "This recipe isn't checked against the book yet, so the preview is marked “unchecked draft” and its amounts may not match the page." }),
      el("hr"),
      el("h4", { textContent: "Save a recipe video" }),
      el("p", { textContent: "A saved video shows exact quantities, times and temperatures, so every one of them must be checked against the book page first." }),
      el("button", { className: "btn", textContent: "Check this recipe", on: { click: () => showTab("review") } }));
    return;
  }
  put(box, el("h3", { textContent: "Stop-motion preview" }),
    el("p", { textContent: "A paper-cutout animation of this recipe drawn on this device. Free, instant, and nothing is sent anywhere." }),
    playBtn, el("hr"));
  const saved = await savedJob(rec.key);
  put(box, el("h3", { textContent: "Create a recipe video" }),
    el("p", { textContent: "A calm, hand-drawn-style cooking film made only from the recipe you checked. Every ingredient, quantity, step, time and note is shown as on-screen text typeset by this app, never drawn by the AI." }));
  if (saved?.clipsReady) put(box, el("div", { className: "note" }, "The picture clips for this recipe were already made, but the video wasn't finished (the page was closed). ",
    el("button", { className: "btn small primary", textContent: "Finish the video (no new cost)", on: { click: () => startVideo(rec, { resumeOnly: true }) } })));
  const cfgNote = el("p", { className: "muted small", textContent: "Checking the video server…" });
  const makeBtn = el("button", { className: "btn primary big", textContent: "Create recipe video", disabled: true, on: { click: () => startVideo(rec) } });
  put(box, makeBtn, cfgNote);
  put(box, el("hr"), el("h4", { textContent: "Or: save the stop-motion preview as a video file" }),
    el("p", { className: "small", textContent: "Records the animation in real time (as long as the video) so you can keep, download or share it. Nothing is sent anywhere." }),
    el("button", { className: "btn", textContent: "Save preview as video", disabled: !canComposite(), on: { click: () => startVideo(rec, { preview: true }) } }),
    canComposite() ? null : el("p", { className: "muted small", textContent: "This browser can't record video, so previews and videos can't be made here." }));
  try {
    if (!server().url) { cfgNote.textContent = "No video server is set up yet. "; cfgNote.append(el("button", { className: "link-btn", textContent: "Open Settings", on: { click: openSettings } }), " (see README: “Video server”)."); return; }
    const cfg = await api("/api/config");
    if (!cfg.configured) { cfgNote.textContent = cfg.reason; return; }
    open.cfg = cfg;
    makeBtn.disabled = !canComposite();
    cfgNote.textContent = `${cfg.provider.name} · ${cfg.provider.model} · ${cfg.provider.resolution} · ${cfg.pricing.costPerSecondUSD ? "about US$" + cfg.pricing.costPerSecondUSD + " per second of clip" : "cost not configured"}.`;
  } catch (e) { cfgNote.textContent = e.message; }
}

async function savedJob(key) { return db.get("job:" + key).catch(() => null); }

// Show the consent dialog the first time; returns true if allowed.
async function ensureConsent(cfg) {
  const c = consent();
  if (c?.allowed && c.provider === cfg.provider.id) return true;
  const ok = await confirmDialog("Send this recipe to a video service?", el("div", {},
    el("p", { textContent: `To make the moving pictures, your video server sends picture descriptions to ${cfg.provider.name} (model ${cfg.provider.model}). Their terms and privacy policy apply.` }),
    el("p", {}, el("strong", { textContent: "What is sent: " }), "the recipe title, ingredient names, and the full text of each checked method step (which can include times and temperatures), written as scene descriptions, plus a fixed style description."),
    el("p", {}, el("strong", { textContent: "Not sent: " }), "the PDF, page images, the ingredient quantities, other recipes, or anything about you. All on-screen text is typeset by this app on your device."),
    el("p", { className: "muted small", textContent: "You can turn this off any time in Settings." })), "Allow and continue");
  if (ok) local.set("videoConsent", { allowed: true, provider: cfg.provider.id, at: Date.now() });
  return ok;
}

async function startVideo(rec, { preview = false, resumeOnly = false } = {}) {
  if (activeJobs.has(rec.key)) return toast("This recipe's video is already being made.");
  if (compositing) return toast("Another video is being put together. Please wait for it to finish.");
  const recipe = confirmedRecipe(rec);
  const cfg = preview ? null : open?.cfg || (resumeOnly ? null : await api("/api/config").catch((e) => (toast(e.message), null)));
  if (!preview && !resumeOnly && !cfg?.configured) { if (cfg) alert(cfg.reason || "No video provider is set up on the video server yet. See the README section “Video server”."); return; }
  const sb = buildStoryboard(recipe, { title: C.S.title }, { clipSeconds: cfg?.provider?.clipSeconds || 8 });
  const problems = auditStoryboard(recipe, sb);
  if (problems.length) return alert("The storyboard doesn't cover the recipe exactly, so no video was made:\n\n" + problems.join("\n"));

  // Clips already saved on this device (from an earlier, interrupted or failed try).
  const owner = rec.key;
  const have = new Map();
  for (const c of await clipsDb.by(owner).catch(() => [])) have.set(c.promptHash, c);
  const need = preview ? [] : sb.scenes.filter((s) => !have.has(hashId(s.prompt)));

  if (!preview && need.length && !resumeOnly) {
    if (!(await ensureConsent(cfg))) return;
    let est;
    try { est = (await api("/api/jobs?estimate", { method: "POST", body: JSON.stringify({ recipeId: rec.key, scenes: need.map((s) => ({ id: s.id, prompt: s.prompt })), negative: sb.negative }) })).estimate; }
    catch (e) { return alert(e.message); }
    const limit = local.get("perVideoLimitUSD");
    if (limit && est.costUSD != null && est.costUSD > limit) return alert(`The estimate (US$${est.costUSD.toFixed(2)}) is over your per-video limit of US$${limit.toFixed(2)} (Settings).`);
    if (limit && est.costUSD == null) return alert("You set a per-video limit, but the server can't estimate the cost, so the video wasn't started.");
    const P = cfg.provider;
    const ok = await confirmDialog("Confirm this paid video", el("div", {},
      el("dl", { className: "meta" },
        el("dt", { textContent: "Service" }), el("dd", { textContent: `${P.name}, model ${P.model}` }),
        el("dt", { textContent: "Requested quality" }), el("dd", { textContent: `${P.resolution}, ${P.aspectRatio}, ${P.fps}` }),
        el("dt", { textContent: "Clips to make" }), el("dd", { textContent: `${est.clips} clips of about ${P.clipSeconds} s (${est.seconds} s of footage)` + (have.size ? `, ${have.size} already saved` : "") }),
        el("dt", { textContent: "Video length" }), el("dd", { textContent: `about ${fmtTime(sb.estimatedSeconds)} (captions set the pace)` }),
        el("dt", { textContent: "Estimated cost" }), el("dd", { textContent: est.costUSD != null ? `about US$${est.costUSD.toFixed(2)}` : "unknown" })),
      el("p", { className: "muted small", textContent: cfg.pricing.note }),
      cfg.limits.monthlyUSD ? el("p", { className: "muted small", textContent: `Monthly limit US$${cfg.limits.monthlyUSD.toFixed(2)}; used so far US$${(cfg.limits.spentThisMonthUSD || 0).toFixed(2)}.` }) : null,
      P.canCancel ? null : el("p", { className: "small", textContent: "Note: once a clip has started, the service can't stop it, so cancelling stops further clips but may not avoid charges for ones already started." }),
      el("p", { className: "small", textContent: "Nothing is retried automatically. Keep this page open while the video is put together at the end." })), est.costUSD != null ? `Start (about US$${est.costUSD.toFixed(2)})` : "Start (cost unknown)");
    if (!ok) return;
    need._accept = est.costUSD != null ? { acceptCostUSD: est.costUSD } : { acceptUnknownCost: true };
  }
  runJob(rec, recipe, sb, { preview, need, have });
}

async function runJob(rec, recipe, sb, { preview, need, have, serverJob = null }) {
  const ac = new AbortController();
  const job = { stage: "Preparing recipe", progress: 0, abort: ac, error: null, preview, detail: "" };
  activeJobs.set(rec.key, job);
  const refresh = () => { if (open?.rec.key === rec.key && open.tab === "video") { const b = $("#recipe-body"); b.textContent = ""; renderProgress(b, rec, job); } };
  const set = (stage, progress = job.progress, detail = "") => { Object.assign(job, { stage, progress, detail }); refresh(); };
  set("Preparing recipe", 0.02);
  try {
    const clips = new Map();
    if (!preview) {
      for (const s of sb.scenes) { const c = have.get(hashId(s.prompt)); if (c) clips.set(s.id, c.blob); }
      if (need.length || serverJob) {
        let j = serverJob;
        if (!j) {
          set("Creating scenes", 0.05, "Sending the scene descriptions…");
          try {
            j = await api("/api/jobs", { method: "POST", body: JSON.stringify({ recipeId: rec.key, scenes: need.map((s) => ({ id: s.id, prompt: s.prompt })), negative: sb.negative, ...need._accept }) });
          } catch (e) { if (e.status === 409 && e.body?.job) j = e.body.job; else throw e; }
          await db.set("job:" + rec.key, { serverJob: j.id, started: Date.now(), sceneIds: need.map((s) => s.id) });
        }
        job.serverJob = j.id;
        for (;;) {
          if (ac.signal.aborted) throw new DOMException("Cancelled", "AbortError");
          const done = j.scenes.filter((s) => s.state === "done").length;
          set("Creating scenes", 0.05 + 0.6 * (done / j.scenes.length), `${done} of ${j.scenes.length} scenes ready`);
          // Save every finished clip on this device right away (a retry won't pay for it again).
          for (const s of j.scenes) {
            const scene = sb.scenes.find((x) => x.id === s.id);
            if (s.state !== "done" || !scene || clips.has(s.id)) continue;
            const r = await api(`/api/jobs/${j.id}/clips/${s.id}`);
            const blob = await r.blob();
            clips.set(s.id, blob);
            await clipsDb.put({ key: rec.key + "|" + hashId(scene.prompt), owner: rec.key, fp: rec.fp, promptHash: hashId(scene.prompt), blob, size: blob.size, at: Date.now() });
          }
          if (j.state === "done") break;
          if (j.state === "failed") throw new Error("A scene couldn't be made: " + (j.error || "unknown error") + " Clips that were finished are saved, so trying again only makes the missing ones.");
          if (j.state === "cancelled") throw new DOMException("Cancelled", "AbortError");
          await sleep(8000, ac.signal);
          j = await api(`/api/jobs/${j.id}`);
        }
        await api(`/api/jobs/${j.id}`, { method: "DELETE" }).catch(() => {});
        await db.set("job:" + rec.key, { clipsReady: true, at: Date.now() });
      }
      if (sb.scenes.some((s) => !clips.has(s.id))) throw new Error("Some picture clips are missing. Try again to make only the missing ones.");
    }
    set("Rendering video", 0.66, "Keep this page open and visible; it records in real time.");
    compositing = true;
    let out;
    try {
      await navigator.wakeLock?.request?.("screen").then((l) => (job.lock = l)).catch(() => {});
      out = await composite(sb, { clips, preview, signal: ac.signal, onProgress: (f) => { job.progress = 0.66 + 0.26 * f; const p = $("#job-progress"); if (p) p.value = job.progress; } });
    } finally { compositing = false; job.lock?.release?.().catch(() => {}); }
    set("Checking video", 0.93);
    const qa = await reviewRender(recipe, sb, out);
    set("Saving video", 0.97);
    const vid = {
      key: rec.key, fp: rec.fp, rid: rec.rid, bookId: rec.bookId, bookTitle: C.S.title, title: recipe.title,
      kind: preview ? "preview" : "video", blob: out.blob, mime: out.mime, poster: out.poster, size: out.blob.size + (out.poster?.size || 0),
      chapters: out.chapters, cues: out.cues, vtt: toVtt(out.cues), recipe, storyboard: sb, recipeConfirmedAt: rec.confirmedAt,
      provider: preview ? null : open?.cfg?.provider || null, qa, state: qa.passed ? "ready" : "needs-review", created: Date.now(),
    };
    try { await videosDb.put(vid); }
    catch (e) { throw isQuotaError(e) ? new Error("Not enough storage on this device to save the video. Delete other videos in Settings and try “Finish the video” again.") : e; }
    if (!preview) { await clipsDb.delBy(rec.key).catch(() => {}); await db.del("job:" + rec.key).catch(() => {}); }
    videoSet.add(rec.rid);
    activeJobs.delete(rec.key);
    C.renderRecipeList();
    if (open?.rec.key === rec.key) showTab("video");
    toast(qa.passed ? "Your recipe video is ready." : "The video was made but failed a check. Please review it.");
  } catch (e) {
    const cancelled = e.name === "AbortError";
    if (cancelled && job.serverJob) await api(`/api/jobs/${job.serverJob}?mode=cancel`, { method: "DELETE" }).catch(() => {});
    if (cancelled && job.serverJob) await db.del("job:" + rec.key).catch(() => {});
    job.error = cancelled ? null : e.message || String(e);
    job.cancelled = cancelled;
    job.stage = cancelled ? "Cancelled" : "Something went wrong";
    refresh();
    if (cancelled) { activeJobs.delete(rec.key); if (open?.rec.key === rec.key) showTab("video"); }
  }
}
const sleep = (ms, signal) => new Promise((res, rej) => { const t = setTimeout(res, ms); signal?.addEventListener("abort", () => { clearTimeout(t); rej(new DOMException("Cancelled", "AbortError")); }, { once: true }); });

function renderProgress(body, rec, job) {
  const stages = job.preview ? ["Preparing recipe", "Rendering video", "Checking video", "Saving video"] : ["Preparing recipe", "Creating scenes", "Rendering video", "Checking video", "Saving video"];
  const at = stages.indexOf(job.stage);
  put(body, el("div", { className: "progress-card", attrs: { role: "status", "aria-live": "polite" } },
    el("h3", { textContent: job.error ? "The video couldn't be finished" : job.preview ? "Saving the stop-motion preview as a video" : "Making your recipe video" }),
    el("ol", { className: "stages" }, ...stages.map((s, i) => el("li", { className: i < at ? "done" : i === at ? "now" : "", textContent: s }))),
    job.error ? null : el("progress", { attrs: { id: "job-progress", max: 1 }, value: job.progress }),
    job.detail ? el("p", { className: "muted small", textContent: job.detail }) : null,
    job.error ? el("p", { className: "err", textContent: job.error }) : null,
    el("div", { className: "card-actions" },
      job.error ? el("button", { className: "btn primary", textContent: "Try again", on: { click: () => { activeJobs.delete(rec.key); startVideo(rec, { preview: job.preview }); } } }) : null,
      job.error ? el("button", { className: "btn", textContent: "Close", on: { click: () => { activeJobs.delete(rec.key); showTab("video"); } } })
        : el("button", { className: "btn", textContent: "Cancel", on: { click: () => job.abort.abort() } }))));
}

// After a reload: pick up server jobs that were still running.
async function resumeJobs() {
  try {
    for (const k of await db.keys("job:")) {
      const saved = await db.get(k);
      if (!saved?.serverJob) continue;
      const key = k.slice(4);
      const rec = await recipesDb.get(key);
      if (!rec || rec.status !== "confirmed") continue;
      const j = await api(`/api/jobs/${saved.serverJob}`).catch(() => null);
      if (!j) { await db.del(k); continue; }
      const recipe = confirmedRecipe(rec);
      const sb = buildStoryboard(recipe, { title: rec.bookTitle }, { clipSeconds: 8 });
      const have = new Map((await clipsDb.by(key)).map((c) => [c.promptHash, c]));
      if (!(C.S.fp === rec.fp)) continue; // finish it when that book is open
      runJob(rec, recipe, sb, { preview: false, need: [], have, serverJob: j });
    }
  } catch (e) { console.warn("resume", e); }
}

/* ======================= Player ======================= */
let player = null;
let live = null;

// Instant stop-motion preview: drawn frame by frame from the recipe, nothing recorded or stored.
/* ---------------- Comments (end of the video page) ---------------- */
// The family's own notes on a recipe ("used less sugar", "bake 5 min longer").
// Saved on this device per recipe; the text being typed is kept as a draft so nothing is lost.
function commentsBlock(rec) {
  const key = "comments:" + rec.key, draftKey = "commentDraft:" + rec.key;
  const list = el("ul", { className: "comments-list" });
  const status = el("span", { className: "muted small", attrs: { role: "status" } });
  const box = el("textarea", { rows: 3, placeholder: "Add a comment about this recipe or video…", value: local.get(draftKey) || "", attrs: { "aria-label": "New comment" },
    on: { input: (e) => { local.set(draftKey, e.target.value); status.textContent = e.target.value.trim() ? "Draft kept on this device" : ""; } } });
  let items = [];
  const save = async () => { await db.set(key, items); };
  const draw = () => {
    list.textContent = "";
    if (!items.length) list.append(el("li", { className: "muted small empty", textContent: "No comments yet." }));
    for (const c of items.slice().sort((a, b) => b.at - a.at)) {
      const text = el("p", { className: "c-text", textContent: c.text });
      const meta = el("span", { className: "muted small", textContent: fmtDate(c.at) + (c.edited ? ` · edited ${fmtDate(c.edited)}` : "") });
      const edit = el("button", { className: "link-btn small", textContent: "Edit", on: { click: () => {
        const ta = el("textarea", { rows: 3, value: c.text, attrs: { "aria-label": "Edit comment" } });
        const done = el("button", { className: "btn small primary", textContent: "Save", on: { click: async () => {
          if (!ta.value.trim()) return;
          c.text = ta.value.trim(); c.edited = Date.now();
          await save(); draw(); toast("Comment saved.");
        } } });
        li.replaceChildren(ta, el("div", { className: "c-actions" }, done, el("button", { className: "btn small", textContent: "Cancel", on: { click: draw } })));
        ta.focus();
      } } });
      const del = el("button", { className: "link-btn small danger-link", textContent: "Delete", on: { click: async () => {
        if (!confirm("Delete this comment? This can't be undone.")) return;
        items = items.filter((x) => x !== c);
        await save(); draw();
      } } });
      const li = el("li", { className: "comment" }, text, el("div", { className: "c-actions" }, meta, edit, del));
      list.append(li);
    }
  };
  const add = el("button", { className: "btn primary", textContent: "Save comment", on: { click: async () => {
    const t = box.value.trim();
    if (!t) { box.focus(); return; }
    items.push({ id: Date.now().toString(36), text: t, at: Date.now() });
    try { await save(); } catch (e) { items.pop(); return toast(isQuotaError(e) ? "This device is out of storage space." : "Couldn't save the comment."); }
    box.value = ""; local.set(draftKey, ""); status.textContent = "";
    draw(); toast("Comment saved.");
  } } });
  db.get(key).then((x) => { items = Array.isArray(x) ? x : []; draw(); }).catch(() => draw());
  if (box.value.trim()) status.textContent = "Draft kept on this device";
  return el("section", { className: "comments", attrs: { "aria-label": "Comments" } },
    el("h3", { textContent: "Comments" }),
    el("p", { className: "muted small", textContent: "Your own notes on this recipe, saved on this device." }),
    box, el("div", { className: "c-actions" }, add, status), list);
}

/* ---------------- "How much do you want to make?" ---------------- */
// A floating page before the video: pick a multiplier, a target amount of one ingredient,
// or a number of servings. Returns the factor, or null if cancelled.
function scaleDialog(rec) {
  const c = rec.current;
  const last = local.get("scale:" + rec.key) || 1;
  let f = last;
  const presets = [0.5, 1, 1.5, 2, 3];
  const presetRow = el("div", { className: "scale-presets", attrs: { role: "group", "aria-label": "Multiply the recipe" } });
  const custom = el("input", { type: "number", min: 0.05, max: 20, step: 0.05, value: f, className: "scale-num", attrs: { "aria-label": "Custom multiplier" }, on: { input: (e) => set(+e.target.value, "custom") } });

  // By ingredient: every printed measure of every ingredient with an amount.
  const opts = [];
  c.ingredients.forEach((i) => { if (!i.group && i.quantity) measures(i.quantity).forEach((m) => opts.push({ name: i.name, ...m })); });
  const ingSel = el("select", { attrs: { "aria-label": "Ingredient" }, on: { change: () => { want.value = ""; wantUnit.textContent = opts[+ingSel.value]?.unit || ""; } } },
    ...opts.map((o, k) => el("option", { value: k, textContent: `${o.name} (book: ${+o.value.toFixed(2)} ${o.unit})`.trim() })));
  const want = el("input", { type: "number", min: 0, step: "any", className: "scale-num", attrs: { "aria-label": "Amount you want" }, on: { input: () => { const o = opts[+ingSel.value]; if (o && +want.value > 0) set(+want.value / o.value, "ing"); } } });
  const wantUnit = el("span", { textContent: opts[0]?.unit || "" });

  // By yield: the first number in "Makes 6 servings".
  const yNum = c.yield && hasAmount(c.yield) ? measures(c.yield)[0] : null;
  const yIn = el("input", { type: "number", min: 0, step: "any", className: "scale-num", attrs: { "aria-label": "Amount the recipe should make" }, on: { input: (e) => { if (yNum && +e.target.value > 0) set(+e.target.value / yNum.value, "yield"); } } });

  const factorOut = el("strong", { className: "scale-factor" });
  const table = el("table", { className: "scale-table" });
  const set = (x, from) => {
    if (!(x > 0)) return;
    f = Math.min(20, Math.max(0.05, Math.round(x * 1000) / 1000));
    if (from !== "custom") custom.value = +f.toFixed(3);
    if (from !== "yield" && yNum) yIn.value = +(yNum.value * f).toFixed(2);
    [...presetRow.children].forEach((b) => b.setAttribute("aria-pressed", String(Math.abs(+b.dataset.f - f) < 1e-6)));
    factorOut.textContent = f === 1 ? "As in the book" : `${factorLabel(f)} the book`;
    table.textContent = "";
    table.append(el("thead", {}, el("tr", {}, el("th", { textContent: "Ingredient" }), el("th", { textContent: "Book" }), el("th", { textContent: f === 1 ? "You" : `You (${factorLabel(f)})` }))));
    const tb = el("tbody");
    if (c.yield) tb.append(el("tr", { className: "yield" }, el("td", { textContent: "Makes" }), el("td", { textContent: c.yield }), el("td", { textContent: scaleText(c.yield, f) })));
    for (const i of c.ingredients) {
      if (i.group) { tb.append(el("tr", { className: "group" }, el("td", { attrs: { colspan: 3 }, textContent: i.name }))); continue; }
      tb.append(el("tr", {}, el("td", { textContent: i.name }), el("td", { textContent: i.quantity || "—" }),
        el("td", { className: i.quantity && hasAmount(i.quantity) ? "" : "muted", textContent: i.quantity ? scaleText(i.quantity, f) : "as the book says" })));
    }
    table.append(tb);
  };
  presets.forEach((p) => presetRow.append(el("button", { className: "btn", textContent: p === 1 ? "1× (book)" : factorLabel(p), on: { click: () => set(p, "preset") } })));
  [...presetRow.children].forEach((b, k) => (b.dataset.f = presets[k]));
  set(f, "init");

  const content = el("div", { className: "scale-dlg" },
    el("p", {}, "The book makes ", el("strong", { textContent: c.yield || "an amount it doesn't state" }), ". Choose how much you want; the video's ingredient amounts change to match."),
    el("h4", { textContent: "Multiply" }), presetRow,
    el("label", { className: "scale-line" }, "Or exactly ", custom, " ×"),
    opts.length ? el("h4", { textContent: "Or by one ingredient" }) : null,
    opts.length ? el("div", { className: "scale-line" }, ingSel, el("label", {}, "I want ", want, " ", wantUnit)) : null,
    yNum ? el("h4", { textContent: "Or by how much it makes" }) : null,
    yNum ? el("label", { className: "scale-line" }, "Makes ", yIn, " ", el("span", { textContent: c.yield.replace(/^.*?\d[\d.,/½¼¾⅓⅔ ]*/, "").trim() || yNum.unit })) : null,
    el("p", { className: "scale-sum" }, factorOut),
    el("div", { className: "scale-wrap" }, table),
    el("p", { className: "muted small", textContent: "Rounded to kitchen-friendly amounts, in the same units as the book (nothing is converted). Baker's percentages stay the same. Amounts written inside the method steps, and times, temperatures and pan sizes, are not changed, so adjust those yourself." }));
  return confirmDialog("How much do you want to make?", content, "▶ Play video").then((ok) => {
    if (!ok) return null;
    local.set("scale:" + rec.key, f);
    return f;
  });
}

async function askScaleThenPlay(body, rec) {
  const f = await scaleDialog(rec);
  if (f == null) return;
  // Show the Video tab with the player.
  open.tab = "video";
  dlg().querySelectorAll(".dlg-tabs [data-t]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.t === "video")));
  body = $("#recipe-body");
  body.className = "dlg-body t-video";
  playLive(body, rec, f);
  body.scrollTop = 0;
}

function playLive(body, rec, factor = 1) {
  stopPlayer();
  const draft = rec.status !== "confirmed";
  const recipe = scaleRecipe(confirmedRecipe(rec), factor);
  const sb = buildStoryboard(recipe, { title: C.S.title }, { clipSeconds: 6 });
  if (factor !== 1) {
    // Say on the opening card that amounts were changed, and what stays as printed.
    const intro = sb.scenes[0];
    intro.captions.splice(1, 0, { text: `Ingredient amounts ${factorLabel(factor)} the book`, kind: "meta" });
    sb.scenes.filter((x) => x.kind === "ingredients")[0]?.captions.unshift({ text: `Amounts ${factorLabel(factor)} the book`, kind: "group" });
  }
  const canvas = el("canvas", { className: "live-canvas", attrs: { role: "img", "aria-label": `Stop-motion preview of ${recipe.title}` } });
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const ctl = livePreview(sb, canvas, { reducedMotion: reduced,
    label: (draft ? "STOP-MOTION PREVIEW · UNCHECKED DRAFT" : "STOP-MOTION PREVIEW") + (factor !== 1 ? ` · AMOUNTS ${factorLabel(factor)}` : "") + " · not an AI video" });
  const music = gentleMusic();
  live = { ctl, music, onVis: () => { if (document.hidden) ctl.pause(); } };
  document.addEventListener("visibilitychange", live.onVis);

  const playBtn = el("button", { className: "btn primary", textContent: "▶ Play", attrs: { "aria-label": "Play" }, on: { click: () => (ctl.playing ? ctl.pause() : ctl.play()) } });
  const seek = el("input", { type: "range", min: 0, max: ctl.duration, step: 0.1, value: 0, className: "live-seek", attrs: { "aria-label": "Position" }, on: { input: (e) => ctl.seek(+e.target.value) } });
  const time = el("span", { className: "muted small live-time" });
  const speed = el("select", { attrs: { "aria-label": "Playback speed" }, on: { change: (e) => ctl.setRate(+e.target.value) } }, ...[0.75, 1, 1.25, 1.5, 2].map((v) => el("option", { value: v, textContent: v + "×", selected: v === 1 })));
  const musicVol = el("input", { type: "range", min: 0, max: 1, step: 0.05, value: local.get("musicVol") ?? 0.35, attrs: { "aria-label": "Music volume" }, on: { input: (e) => { music.volume(+e.target.value); local.set("musicVol", +e.target.value); } } });
  const musicOn = el("input", { type: "checkbox", checked: local.get("musicOn") !== false, on: { change: (e) => { local.set("musicOn", e.target.checked); e.target.checked && ctl.playing ? music.start(+musicVol.value) : music.stop(); } } });
  const full = el("button", { className: "btn small", textContent: "Full screen", on: { click: () => (canvas.requestFullscreen || canvas.webkitRequestFullscreen)?.call(canvas) } });
  const chapters = el("ol", { className: "chapters" }, ...ctl.chapters.map((c) => el("li", {}, el("button", { on: { click: () => { ctl.seek(c.start + 0.01); ctl.play(); } } }, el("span", { className: "t", textContent: fmtTime(c.start) }), " ", c.title))));
  const transcript = el("ol", { className: "transcript" }, ...ctl.cues.map((c) => el("li", { className: "k-" + c.kind }, el("button", { on: { click: () => ctl.seek(c.start + 0.01) } }, el("span", { className: "t", textContent: fmtTime(c.start) }), " ", c.text))));
  let wasPlaying = false;
  ctl.onUpdate((t, playing) => {
    if (playing !== wasPlaying) {
      playBtn.textContent = playing ? "❚❚ Pause" : "▶ Play"; playBtn.setAttribute("aria-label", playing ? "Pause" : "Play");
      playing && musicOn.checked ? music.start(+musicVol.value) : music.stop();
      wasPlaying = playing;
    }
    seek.value = t;
    time.textContent = `${fmtTime(t)} / ${fmtTime(ctl.duration)}`;
    [...chapters.children].forEach((li, i) => li.classList.toggle("now", t >= ctl.chapters[i].start && t < ctl.chapters[i].end));
    [...transcript.children].forEach((li, i) => li.classList.toggle("now", t >= ctl.cues[i].start && t < ctl.cues[i].end && ctl.cues[i].kind !== "title"));
  });
  canvas.addEventListener("click", () => (ctl.playing ? ctl.pause() : ctl.play()));
  ctl.seek(0);

  body.textContent = "";
  const banner = draft
    ? el("div", { className: "note warn" }, el("strong", { textContent: "Unchecked draft. " }), "Amounts and steps come from the first automatic reading and may differ from the book. ", el("button", { className: "link-btn", textContent: "Check this recipe", on: { click: () => showTab("review") } }))
    : el("div", { className: "note" }, el("strong", { textContent: "Stop-motion preview. " }), "Drawn on this device from your checked recipe. It isn't an AI video and isn't saved.");
  put(body, el("div", { className: "player" },
    el("div", { className: "player-main" }, banner,
      el("div", { className: "frame" }, canvas),
      el("div", { className: "live-bar" }, playBtn, seek, time),
      el("div", { className: "player-extras" }, el("label", {}, "Speed ", speed), el("label", {}, musicOn, " Gentle music "), musicVol, full),
      factor !== 1 ? el("div", { className: "note" }, el("strong", { textContent: `Amounts ${factorLabel(factor)} the book. ` }), "Amounts inside the method steps, times and temperatures are as printed; adjust them yourself.") : null,
      el("div", { className: "card-actions" },
        el("button", { className: "btn", textContent: "Change amounts", on: { click: () => askScaleThenPlay(body, rec) } }),
        el("button", { className: "btn", textContent: "← Back", on: { click: () => showTab("video") } }))),
    el("div", { className: "player-side" },
      el("h3", { textContent: "Chapters" }), chapters,
      el("h3", { textContent: "Transcript" }), transcript)),
    commentsBlock(rec));
  ctl.play();
}
function stopPlayer() {
  if (live) { live.ctl.destroy(); live.music.stop(); document.removeEventListener("visibilitychange", live.onVis); live = null; }
  if (!player) return;
  player.video.pause();
  player.music?.stop();
  player.video.removeAttribute("src");
  player.video.load();
  URL.revokeObjectURL(player.url);
  if (player.posterUrl) URL.revokeObjectURL(player.posterUrl);
  if (player.vttUrl) URL.revokeObjectURL(player.vttUrl);
  document.removeEventListener("visibilitychange", player.onVis);
  player = null;
}

function renderPlayer(body, rec, vid) {
  if (!vid.blob || !vid.blob.size) {
    put(body, el("p", { className: "err pad", textContent: "This video's file is missing or incomplete on this device." }),
      el("button", { className: "btn", textContent: "Delete it", on: { click: () => deleteVideo(rec) } }));
    return;
  }
  const url = URL.createObjectURL(vid.blob);
  const posterUrl = vid.poster ? URL.createObjectURL(vid.poster) : null;
  const vttUrl = URL.createObjectURL(new Blob([vid.vtt || "WEBVTT\n"], { type: "text/vtt" }));
  const video = el("video", { controls: true, playsInline: true, preload: "metadata", src: url, attrs: { poster: posterUrl, "aria-label": `Recipe video: ${vid.title}` } });
  video.append(el("track", { kind: "captions", src: vttUrl, srclang: "en", label: "Recipe captions" }));
  player = { video, url, posterUrl, vttUrl, onVis: () => { if (document.hidden) video.pause(); } };
  document.addEventListener("visibilitychange", player.onVis);

  const stale = vid.recipeConfirmedAt && rec.confirmedAt && rec.confirmedAt !== vid.recipeConfirmedAt;
  const banners = [];
  if (vid.kind === "preview") banners.push(el("div", { className: "note" }, el("strong", { textContent: "Stop-motion preview. " }), "Drawn on this device to show the recipe's scenes and captions. It is not an AI-generated video."));
  if (vid.state !== "ready") banners.push(el("div", { className: "note warn" }, el("strong", { textContent: "This video failed a quality check. " }), "See “Quality check” below before relying on it."));
  if (stale) banners.push(el("div", { className: "note warn" }, "The recipe was changed after this video was made. Make it again to match."));

  // Extra controls beside the native ones.
  const speed = el("select", { attrs: { "aria-label": "Playback speed" }, on: { change: (e) => (video.playbackRate = +e.target.value) } }, ...[0.75, 1, 1.25, 1.5].map((v) => el("option", { value: v, textContent: v + "×", selected: v === 1 })));
  const music = gentleMusic();
  player.music = music;
  const musicVol = el("input", { type: "range", min: 0, max: 1, step: 0.05, value: local.get("musicVol") ?? 0.35, attrs: { "aria-label": "Music volume" }, on: { input: (e) => { music.volume(+e.target.value); local.set("musicVol", +e.target.value); } } });
  const musicOn = el("input", { type: "checkbox", checked: local.get("musicOn") !== false, on: { change: (e) => { local.set("musicOn", e.target.checked); e.target.checked && !video.paused ? music.start(+musicVol.value) : music.stop(); } } });
  video.addEventListener("play", () => { if (musicOn.checked) music.start(+musicVol.value); });
  video.addEventListener("pause", () => music.stop());
  video.addEventListener("ended", () => music.stop());
  const extras = el("div", { className: "player-extras" },
    el("label", {}, "Speed ", speed),
    el("label", {}, musicOn, " Gentle music "), musicVol,
    document.pictureInPictureEnabled ? el("button", { className: "btn small", textContent: "Picture-in-picture", on: { click: () => video.requestPictureInPicture().catch(() => {}) } }) : null,
    el("button", { className: "btn small", textContent: "Captions on/off", on: { click: () => { const t = video.textTracks[0]; if (t) t.mode = t.mode === "showing" ? "hidden" : "showing"; } } }));

  const chapters = el("ol", { className: "chapters" }, ...vid.chapters.map((c) => el("li", {}, el("button", { on: { click: () => { video.currentTime = c.start + 0.01; video.play().catch(() => {}); } } }, el("span", { className: "t", textContent: fmtTime(c.start) }), " ", c.title))));
  const transcript = el("ol", { className: "transcript" }, ...vid.cues.map((c) => el("li", { className: "k-" + c.kind }, el("button", { on: { click: () => { video.currentTime = c.start + 0.01; } } }, el("span", { className: "t", textContent: fmtTime(c.start) }), " ", c.text))));
  video.addEventListener("timeupdate", () => {
    const t = video.currentTime;
    [...chapters.children].forEach((li, i) => li.classList.toggle("now", t >= vid.chapters[i].start && t < vid.chapters[i].end));
    let cur = null;
    [...transcript.children].forEach((li, i) => { const on = t >= vid.cues[i].start && t < vid.cues[i].end; li.classList.toggle("now", on); if (on && vid.cues[i].kind !== "title") cur = li; });
    if (cur && !transcript._hover) cur.scrollIntoView({ block: "nearest" });
  });
  transcript.addEventListener("pointerenter", () => (transcript._hover = true));
  transcript.addEventListener("pointerleave", () => (transcript._hover = false));

  const qa = el("details", { className: "qa" }, el("summary", { textContent: vid.qa.passed ? "Quality check: passed" : "Quality check: needs review" }),
    el("ul", {}, ...vid.qa.checks.map((c) => el("li", { className: c.ok ? "ok" : "bad", textContent: (c.ok ? "✓ " : "✗ ") + c.name + (c.detail ? ` (${c.detail})` : "") }))),
    el("p", { className: "muted small", textContent: `${vid.qa.width}×${vid.qa.height}, ${fmtTime(vid.qa.duration)}, ${fmtSize(vid.size)}` + (vid.provider ? ` · pictures by ${vid.provider.name} (${vid.provider.model}); output size is what this device recorded.` : "") }));

  const file = (vid.title.replace(/[^\w\- ]+/g, "").trim() || "recipe") + (vid.kind === "preview" ? " (preview)" : "") + (vid.mime.includes("mp4") ? ".mp4" : ".webm");
  const actions = el("div", { className: "card-actions" },
    el("a", { className: "btn", href: url, download: file, textContent: "Download video" }),
    el("button", { className: "btn", textContent: "▶ Stop-motion preview", on: { click: () => askScaleThenPlay(body, rec) } }),
    el("button", { className: "btn", textContent: "Make it again", on: { click: async () => { if (confirm("Make this video again? The current one is kept until the new one is saved." + (vid.kind === "preview" ? "" : " A new paid video will need your confirmation."))) startVideo(rec, { preview: vid.kind === "preview" }); } } }),
    vid.kind === "preview" ? el("button", { className: "btn primary", textContent: "Create the real video", on: { click: () => startVideo(rec) } }) : null,
    el("button", { className: "btn danger", textContent: "Delete video", on: { click: () => deleteVideo(rec) } }));

  put(body, el("div", { className: "player" },
    el("div", { className: "player-main" }, ...banners, el("div", { className: "frame" }, video), extras, actions, qa),
    el("div", { className: "player-side" },
      el("h3", { textContent: "Chapters" }), chapters,
      el("h3", { textContent: "Transcript" }), transcript,
      el("h3", { textContent: "Full recipe" }), recipeText(vid.recipe), el("p", { className: "muted small" }, `From ${vid.bookTitle}, page ${vid.recipe.sourcePages.join(", ")}.`))),
    commentsBlock(rec));
}

async function deleteVideo(rec) {
  if (!confirm("Delete this video from this device? This can't be undone. The checked recipe is kept.")) return;
  stopPlayer();
  await videosDb.del(rec.key);
  videoSet.delete(rec.rid);
  C.renderRecipeList();
  showTab("video");
}

// Soft, slow chords made on the device (original; no samples). Independent volume.
function gentleMusic() {
  let ctx = null, gain = null, timer = 0;
  const chords = [[261.63, 329.63, 392.0, 493.88], [220.0, 261.63, 329.63, 392.0], [174.61, 220.0, 261.63, 329.63], [196.0, 246.94, 293.66, 349.23]];
  let k = 0;
  const play = () => {
    const now = ctx.currentTime;
    for (const f of chords[k++ % chords.length]) {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = "sine"; o.frequency.value = f / 2;
      g.gain.setValueAtTime(0, now); g.gain.linearRampToValueAtTime(0.06, now + 2.5); g.gain.linearRampToValueAtTime(0, now + 7.8);
      o.connect(g).connect(gain); o.start(now); o.stop(now + 8);
    }
  };
  return {
    start(v) {
      if (timer) return;
      ctx ||= new AudioContext();
      ctx.resume();
      if (!gain) { gain = ctx.createGain(); const lp = ctx.createBiquadFilter(); lp.frequency.value = 900; gain.connect(lp).connect(ctx.destination); }
      gain.gain.value = v;
      play();
      timer = setInterval(play, 6000);
    },
    stop() { clearInterval(timer); timer = 0; gain?.gain.setTargetAtTime(0, ctx.currentTime, 0.3); setTimeout(() => { if (!timer && gain) gain.gain.value = 0; }, 900); },
    volume(v) { if (gain && timer) gain.gain.value = v; },
  };
}

/* ======================= Whole collection & starter set ======================= */
async function openCollection() {
  const all = await recipesDb.all().catch(() => []);
  const books = await C.library();
  const byFp = new Map(books.map((b) => [b.fp, b]));
  const vids = new Set((await videosDb.all().catch(() => [])).map((v) => v.key));
  const confirmed = all.filter((r) => r.status === "confirmed" && r.difficulty?.label && byFp.has(r.fp));
  // Starter set: one checked recipe per difficulty, preferring a full (non-provisional) rating.
  const pick = (label) => confirmed.filter((r) => r.difficulty.label === label).sort((a, b) => (a.difficulty.provisional - b.difficulty.provisional) || (label === "Easy" ? a.difficulty.score - b.difficulty.score : label === "Challenging" ? b.difficulty.score - a.difficulty.score : Math.abs(a.difficulty.score - 50) - Math.abs(b.difficulty.score - 50)))[0];
  const starters = ["Easy", "Moderate", "Challenging"].map(pick).filter(Boolean);
  const row = (r) => el("li", {}, el("button", { on: { click: () => goToRecipe(r) } },
    el("span", { className: "name" }, r.current.title, " ", el("span", { className: "chip d-" + r.difficulty.label.toLowerCase(), textContent: r.difficulty.label + (r.difficulty.provisional ? "*" : "") }), vids.has(r.key) ? el("span", { className: "chip vid", textContent: "▶" }) : null),
    el("span", { className: "pg", textContent: `${byFp.get(r.fp)?.title || r.bookTitle} · p. ${r.page}` })));
  const filter = el("select", { attrs: { "aria-label": "Difficulty" } }, ...["", "Easy", "Moderate", "Challenging"].map((v) => el("option", { value: v, textContent: v || "All difficulties" })));
  const list = el("ul", { className: "list coll" });
  const draw = () => {
    list.textContent = "";
    const rows = confirmed.filter((r) => !filter.value || r.difficulty.label === filter.value).sort((a, b) => a.difficulty.score - b.difficulty.score);
    list.append(...rows.map(row));
    if (!rows.length) list.append(el("li", { className: "empty", textContent: "No checked recipes yet." }));
  };
  filter.addEventListener("change", draw);
  draw();
  const drafts = all.filter((r) => r.status !== "confirmed").length;
  modal("Recipes across all your books", el("div", {},
    el("h3", { textContent: "Suggested first videos" }),
    starters.length ? el("p", { className: "small", textContent: "One checked recipe for each difficulty, so you can start with just a few. Nothing is made until you choose." }) : null,
    starters.length ? el("ul", { className: "list" }, ...starters.map(row)) : el("p", { className: "muted", textContent: "Check a few recipes against their pages first (open a recipe card, then “Check this recipe”). Suggestions come only from checked recipes." }),
    el("h3", {}, "All checked recipes, easiest first ", filter), list,
    el("p", { className: "muted small", textContent: `${confirmed.length} checked · ${drafts} not checked yet. Each book's recipes and videos are kept separate.` })));
}

async function goToRecipe(r) {
  $("#modal").close();
  const book = (await C.library()).find((b) => b.fp === r.fp);
  if (!book) return;
  if (C.S.bookId !== book.id) await C.openBook(book.id);
  const entry = C.S.recipes.find((e) => recipeId(e) === r.rid) || { name: r.indexName, main: r.page, pages: [r.page] };
  noteRecipeVisited(entry);
  openRecipe(entry);
}

/* ======================= Settings ======================= */
async function openSettings() {
  const s = server();
  const urlIn = el("input", { type: "url", value: s.url, placeholder: "https://your-video-server.example", attrs: { id: "set-url" } });
  const codeIn = el("input", { type: "password", value: s.code, autocomplete: "off", attrs: { id: "set-code" } });
  const limitIn = el("input", { type: "number", min: 0, step: 0.5, value: local.get("perVideoLimitUSD") ?? "", placeholder: "no limit", attrs: { id: "set-limit" } });
  const test = el("p", { className: "muted small", attrs: { "aria-live": "polite" } });
  const c = consent();
  const consentBox = el("div", { className: "note" },
    c?.allowed ? [el("strong", { textContent: "Sending recipes to a video service is allowed" }), ` (since ${fmtDate(c.at)}, provider “${c.provider}”). Only the checked recipe's title, ingredient names and method steps are sent, through your own video server, when you confirm a video. `,
      el("button", { className: "btn small", textContent: "Turn off", on: { click: () => { local.del("videoConsent"); $("#modal").close(); openSettings(); } } })]
      : "Sending recipes to a video service is off. You'll be asked before the first video.");
  const storage = el("div", {}, el("p", { className: "muted", textContent: "Measuring…" }));
  modal("Settings", el("div", { className: "settings" },
    el("h3", { textContent: "Video server" }),
    el("p", { className: "small", textContent: "Videos are made through your family's own small server, which keeps the video service's API key secret. Reading books doesn't need it." }),
    el("label", { htmlFor: "set-url", textContent: "Server address" }), urlIn,
    el("label", { htmlFor: "set-code", textContent: "Family access code" }), codeIn,
    el("label", { htmlFor: "set-limit", textContent: "Per-video spend limit on this device (US$)" }), limitIn,
    el("div", { className: "card-actions" },
      el("button", { className: "btn primary", textContent: "Save", on: { click: () => {
        const url = urlIn.value.trim();
        if (url && !/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(url)) { test.textContent = "Use an https:// address (http only works for localhost)."; return; }
        local.set("videoServer", { url, code: codeIn.value });
        const lim = parseFloat(limitIn.value);
        lim > 0 ? local.set("perVideoLimitUSD", lim) : local.del("perVideoLimitUSD");
        test.textContent = "Saved.";
      } } }),
      el("button", { className: "btn", textContent: "Test connection", on: { click: async () => {
        local.set("videoServer", { url: urlIn.value.trim(), code: codeIn.value });
        test.textContent = "Testing…";
        try { const cfg = await api("/api/config"); test.textContent = cfg.configured ? `Connected: ${cfg.provider.name}, ${cfg.provider.model}.` : "Connected, but " + cfg.reason; }
        catch (e) { test.textContent = e.message; }
      } } })),
    test, consentBox,
    el("h3", { textContent: "Storage on this device" }), storage,
    el("h3", { textContent: "Phones and other devices" }),
    el("p", { className: "small", textContent: "Each phone, tablet or computer keeps its own books, checked recipes and videos. Nothing syncs between devices. Download a video to share it." })));
  drawStorage(storage);
}

async function drawStorage(box) {
  const vids = await videosDb.all().catch(() => []);
  const clips = await clipsDb.all().catch(() => []);
  const books = await C.library();
  const est = await navigator.storage?.estimate?.().catch(() => null);
  box.textContent = "";
  const total = vids.reduce((n, v) => n + (v.size || 0), 0);
  put(box, el("p", { className: "small", textContent: `${vids.length} video${vids.length === 1 ? "" : "s"} (${fmtSize(total)})` + (clips.length ? `, ${clips.length} saved clips (${fmtSize(clips.reduce((n, c) => n + c.size, 0))})` : "") + (est?.quota ? `. This browser lets SV Royale use about ${fmtSize(est.quota)}; ${fmtSize(est.usage || 0)} used in total.` : ".") }));
  const byBook = new Map();
  for (const v of vids) (byBook.get(v.fp) || byBook.set(v.fp, []).get(v.fp)).push(v);
  for (const [fp, list] of byBook) {
    const b = books.find((x) => x.fp === fp);
    put(box, el("h4", { textContent: b ? b.title : "A removed book" }), el("ul", { className: "vids" }, ...list.map((v) => el("li", {},
      `${v.title}${v.kind === "preview" ? " (preview)" : ""} · ${fmtSize(v.size)} `,
      el("button", { className: "link-btn small danger", textContent: "Delete", on: { click: async () => { if (!confirm(`Delete the video for “${v.title}”? This can't be undone.`)) return; await videosDb.del(v.key); videoSet.delete(v.rid); C.renderRecipeList(); drawStorage(box); } } })))));
  }
  if (vids.length || clips.length) put(box, el("button", { className: "btn danger small", textContent: "Delete all videos and saved clips", on: { click: async () => {
    if (!confirm(`Delete all ${vids.length} videos and ${clips.length} saved clips from this device? Books and checked recipes are kept. This can't be undone.`)) return;
    for (const v of vids) await videosDb.del(v.key);
    for (const c of clips) await clipsDb.del(c.key);
    videoSet = new Set(); C.renderRecipeList(); drawStorage(box);
  } } }));
}

/* ======================= Importing a ZIP of PDFs ======================= */
export async function importZip(file) {
  let entries;
  try { entries = await listZip(file); }
  catch (e) { C.setStatus(e instanceof ZipError ? e.message : `Couldn't read “${file.name}”: ${e.message}`, true); return; }
  const pdfs = entries.filter((e) => e.isPdf);
  const skipped = entries.filter((e) => !e.isPdf);
  if (!pdfs.length) { C.setStatus(`“${file.name}” has no PDF files in it.`, true); return; }
  const boxes = pdfs.map((e) => el("input", { type: "checkbox", checked: true, attrs: { "aria-label": e.name } }));
  const ok = await confirmDialog(`Import from “${file.name}”`, el("div", {},
    el("p", { textContent: `Found ${pdfs.length} PDF${pdfs.length > 1 ? "s" : ""}. Only PDFs are imported; exact copies are added only once. Everything stays on this device.` }),
    el("ul", { className: "zip-list" }, ...pdfs.map((e, i) => el("li", {}, el("label", {}, boxes[i], " ", e.name, el("span", { className: "muted small", textContent: " " + fmtSize(e.size) }))))),
    skipped.length ? el("details", {}, el("summary", { textContent: `${skipped.length} other item${skipped.length > 1 ? "s" : ""} will be skipped` }),
      el("ul", { className: "zip-list muted small" }, ...skipped.map((e) => el("li", { textContent: `${e.name} (${e.skipReason})` })))) : null), "Import selected");
  if (!ok) return;
  const chosen = pdfs.filter((_, i) => boxes[i].checked);
  const notes = [];
  let added = 0;
  for (let i = 0; i < chosen.length; i++) {
    const e = chosen[i];
    C.loading(true, `Unpacking ${i + 1} of ${chosen.length}: “${e.name}”…`);
    try {
      const pdf = await readEntry(file, e);
      const r = await C.addOne(pdf);
      if (r.added) added++; else if (r.note) notes.push(r.note);
    } catch (err) {
      const m = err.message || String(err);
      if (!notes.includes(m)) notes.push(m);
      if (isQuotaError(err) || /storage|IndexedDB|transaction/i.test(m + (err.name || ""))) break;
    }
  }
  C.loading(false);
  await C.renderLibrary();
  C.setStatus(`Imported ${added} book${added === 1 ? "" : "s"} from the ZIP.` + (notes.length ? " " + notes.join(" ") : ""), !added && notes.length > 0);
  scanCoverage();
}

/* ======================= Text coverage (which pages are scans) ======================= */
let scanning = false;
export async function scanCoverage() {
  if (scanning) return;
  scanning = true;
  try {
    for (;;) {
      const b = (await C.library()).find((x) => !x.coverage);
      if (!b) break;
      const t = await C.bookText(b, (f) => ($("#lib-scan").textContent = `Checking which pages of “${b.title}” have readable text… ${Math.round(f * 100)}%`)).catch(() => null);
      const cov = { none: [], low: [], garbled: [], pages: 0 };
      if (t) {
        t.pages.forEach((p, i) => { const c = pageCoverage(p); if (c !== "ok") cov[c].push(t.labels[i]); });
        cov.pages = t.pages.length;
      }
      cov.checked = Date.now();
      await C.updateBook(b.id, { coverage: cov });
      await C.renderLibrary();
    }
    $("#lib-scan").textContent = "";
  } finally { scanning = false; }
}
export function coverageText(cov) {
  if (!cov) return "checking pages…";
  if (!cov.pages) return "couldn't check pages";
  const n = cov.none.length, g = cov.garbled.length;
  if (n === cov.pages) return "scanned images only: no readable text";
  const parts = [];
  if (n) parts.push(`${n} page${n > 1 ? "s" : ""} without text`);
  if (g) parts.push(`${g} with garbled text`);
  return parts.length ? parts.join(", ") + " (need typing in review)" : "all pages have text";
}

/* ======================= Small dialog helpers ======================= */
function setupDialogs() {
  const d = dlg();
  d.querySelectorAll(".dlg-tabs [data-t]").forEach((b) => b.addEventListener("click", () => open && showTab(b.dataset.t)));
  d.querySelector(".dlg-close").addEventListener("click", () => d.close());
  d.addEventListener("cancel", (e) => { if (open?.work?.dirty && open.tab === "review" && !confirm("Close without saving your changes?")) e.preventDefault(); });
  d.addEventListener("close", () => { stopPlayer(); open = null; });
  $("#modal").querySelector(".dlg-close").addEventListener("click", () => $("#modal").close());
}
function modal(title, content) {
  const m = $("#modal");
  m.querySelector(".dlg-title").textContent = title;
  const b = m.querySelector(".modal-body");
  b.textContent = "";
  b.append(content);
  if (!m.open) m.showModal();
  return m;
}
function confirmDialog(title, content, okLabel) {
  return new Promise((resolve) => {
    const m = modal(title, el("div", {}, content, el("div", { className: "card-actions" },
      el("button", { className: "btn primary", textContent: okLabel, on: { click: () => { m.close(); resolve(true); } } }),
      el("button", { className: "btn", textContent: "Cancel", on: { click: () => { m.close(); } } }))));
    m.addEventListener("close", () => resolve(false), { once: true });
  });
}
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(t._h);
  t._h = setTimeout(() => (t.hidden = true), 4000);
}
