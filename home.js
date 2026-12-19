// Home page (SV Royale) and the recipe search across every book on this device.
import { recipesDb, videosDb, local } from "./store.js";
import { recipeId } from "./kitchen.js";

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
const norm = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

// "The Big Book of Baking: Master Baking Cakes…" → "The Big Book of Baking".
export function shortTitle(t) {
  const full = String(t || "").trim();
  let s = full.split(/\s*[:–—|]\s+|\s+--\s+|\s+\(/)[0].trim();
  if (s.length < 12) s = full; // "BAKING: Baking Recipes…" needs more than its first word
  return s.length > 42 ? s.slice(0, 40).replace(/\s+\S*$/, "") + "…" : s;
}

const PAGE = 200; // results shown at a time
let all = null;    // every recipe of every book: { name, main, bookId, bookTitle, fp, key, ... }
let shown = PAGE;

export function initHome(ctx) {
  C = ctx;
  $("#home-search").addEventListener("submit", (e) => { e.preventDefault(); showFinder($("#home-q").value); });
  $("#home-browse").addEventListener("click", () => showFinder(""));
  $("#home-books").addEventListener("click", () => C.showLibrary());
  $("#home-continue").addEventListener("click", () => C.continueReading());
  $("#finder-home").addEventListener("click", showHome);
  $("#finder-q").addEventListener("input", () => { shown = PAGE; draw(); });
  $("#finder-book").addEventListener("change", () => { shown = PAGE; draw(); });
  $("#finder-diff").addEventListener("change", () => { shown = PAGE; draw(); });
  $("#finder-more").addEventListener("click", () => { shown += PAGE; draw(); });
  document.querySelectorAll("[data-go-home]").forEach((b) => b.addEventListener("click", showHome));
}

export async function showHome() {
  C.view("home");
  document.title = "SV Royale";
  const books = await C.library();
  $("#home-empty").hidden = books.length > 0;
  $("#home-main").hidden = books.length === 0;
  $("#home-books-n").textContent = books.length ? `${books.length} ${books.length === 1 ? "book" : "books"}` : "";
  const cur = books.find((b) => b.id === local.get("currentBook"));
  $("#home-continue").hidden = !cur;
  if (cur) $("#home-continue-t").textContent = cur.title;
  if (all) $("#home-browse-n").textContent = `${all.length.toLocaleString()} recipes`;
  if (books.length && matchMedia("(hover: hover) and (pointer: fine)").matches) $("#home-q").focus({ preventScroll: true });
}

// Forget the cached list (books were added or removed, or recipes added by hand).
export function invalidate() { all = null; }

export async function showFinder(q = "") {
  C.view("finder");
  document.title = "Recipes · SV Royale";
  $("#finder-q").value = q;
  shown = PAGE;
  const books = await C.library();
  const sel = $("#finder-book"), keep = sel.value;
  sel.textContent = "";
  sel.append(el("option", { value: "", textContent: "All books" }), ...books.slice().sort((a, b) => a.title.localeCompare(b.title)).map((b) => el("option", { value: b.id, textContent: shortTitle(b.title) })));
  sel.value = books.some((b) => b.id === keep) ? keep : "";
  if (matchMedia("(hover: hover) and (pointer: fine)").matches) $("#finder-q").focus({ preventScroll: true });
  if (all) { await decorate(); draw(); return; }
  $("#finder-list").textContent = "";
  const status = $("#finder-status");
  status.textContent = "Getting the recipe lists ready…";
  all = await C.allRecipeLists((p) => {
    if (!p) return;
    status.textContent = `Getting recipe lists ready (first time only): “${p.book.title}”, book ${p.n + 1} of ${p.total}` + (p.f ? ` · ${Math.round(p.f * 100)}%` : "") + "…";
  });
  // One row per recipe per book.
  const seen = new Set();
  all = all.filter((r) => { const k = r.bookId + "|" + r.key + "|" + r.main; if (seen.has(k)) return false; seen.add(k); return true; });
  await decorate();
  $("#home-browse-n").textContent = `${all.length.toLocaleString()} recipes`;
  draw();
}

// Checked status, difficulty and videos for the chips.
async function decorate() {
  const recs = new Map((await recipesDb.all().catch(() => [])).map((r) => [r.key, r]));
  const vids = new Set((await videosDb.all().catch(() => [])).map((v) => v.key));
  for (const r of all) {
    const key = r.fp + "|" + recipeId(r);
    const rec = recs.get(key);
    r.difficulty = rec?.difficulty || null;
    r.checked = rec?.status === "confirmed";
    r.video = vids.has(key);
  }
}

function draw() {
  const ul = $("#finder-list");
  ul.textContent = "";
  if (!all) return;
  const words = norm($("#finder-q").value).split(" ").filter(Boolean);
  const book = $("#finder-book").value, diff = $("#finder-diff").value;
  let list = all.filter((r) => (!book || r.bookId === book) &&
    (!diff || (diff === "unrated" ? !r.difficulty : r.difficulty?.label === diff)) &&
    words.every((w) => r.key.includes(w) || norm(r.bookTitle).includes(w)));
  // Names that start with the search come first, then A–Z.
  const q = words.join(" ");
  list.sort((a, b) => (q ? (b.key.startsWith(q) - a.key.startsWith(q)) || (b.key.includes(q) - a.key.includes(q)) : 0) || a.name.localeCompare(b.name) || a.bookTitle.localeCompare(b.bookTitle));
  const frag = document.createDocumentFragment();
  for (const r of list.slice(0, shown)) {
    const chips = [];
    if (r.difficulty?.label) chips.push(el("span", { className: "chip d-" + r.difficulty.label.toLowerCase(), textContent: r.difficulty.label + (r.difficulty.provisional ? "*" : ""), title: "Difficulty" + (r.difficulty.provisional ? " (provisional)" : "") }));
    if (r.checked) chips.push(el("span", { className: "chip ok", textContent: "✓", title: "Checked against the book" }));
    if (r.video) chips.push(el("span", { className: "chip vid", textContent: "▶", title: "Has a saved video" }));
    const btn = el("button", { on: { click: () => C.openRecipeInBook(r) } },
      el("span", { className: "name" }, r.name, " ", el("span", { className: "book-name", textContent: `(${shortTitle(r.bookTitle)})`, title: r.bookTitle }), chips.length ? " " : null, ...chips),
      el("span", { className: "pg", textContent: "p. " + r.main }));
    frag.append(el("li", {}, btn));
  }
  if (!list.length) frag.append(el("li", { className: "empty", textContent: all.length ? "No recipe matches that. Try fewer words, or another book or difficulty." : "No recipes found yet. Add cookbook PDFs from the home page." }));
  ul.append(frag);
  $("#finder-status").textContent = `${list.length.toLocaleString()} of ${all.length.toLocaleString()} recipes` + (book ? "" : ` in ${new Set(all.map((r) => r.bookId)).size} books`) + (list.length > shown ? ` · showing ${shown}` : "");
  $("#finder-more").hidden = list.length <= shown;
}
