// Turns the text lines of a cookbook page into a DRAFT structured recipe.
// Pure functions (no DOM), so they can be tested in Node.
//
// Nothing here invents recipe facts: every value is text copied from the page,
// with the page and the rectangle it came from. Anything the parser is unsure
// about is flagged so a person confirms it against the page before use.

export const PARSER_VERSION = 3;

const HEAD = {
  ingredients: /^\s*(ingredients?|you will need|what you(?:'|’)ll need|what you need)\b\s*[:\-–]?\s*/i,
  method: /^\s*(directions?|method|preparation method|preparation|procedure|instructions?|steps|how to make( it)?|to make)\b\s*[:\-–]?\s*/i,
  notes: /^\s*(notes?|tips?|variations?|chef(?:'|’)?s? (?:notes?|tips?)|to serve|serving suggestions?)\b\s*[:\-–]?\s*/i,
};
const YIELD = /^\s*(makes|yields?|serves|servings?|portions?|quantity)\b/i;
const YIELD_ANY = /\b(makes|yield[s]?|serves|servings?)\b[^.]{0,40}\d/i;
const TIME = /\b(prep(?:aration)?|cook(?:ing)?|bak(?:e|ing)|total|ready in|active)\s*(?:time)?\s*[:\-–]\s*/i;
const BULLET_ONLY = /^\s*[•·▪●◦○■□✓✔*]\s*$/;
const BULLET = /^\s*[•·▪●◦○■□✓✔*\-–]\s+/;
const NUM_STEP = /^\s*(?:step\s*)?(\d{1,2})\s*[.):](?!\d)\s*/i;
const FRACTION = /[½¼¾⅓⅔⅛⅜⅝⅞]|\d\s*\/\s*\d/;
const QTY_START = /^\s*(?:\d|[½¼¾⅓⅔⅛⅜⅝⅞]|a\s+(?:pinch|dash|handful|few|little)|pinch|dash|handful|one\b|two\b|three\b|half\b)/i;
const UNIT = String.raw`(?:cups?|c\.|tbsps?|tbs\.?|tbsp\.?|tablespoons?|tsps?\.?|teaspoons?|oz\.?|ounces?|lbs?\.?|pounds?|g|gm|grams?|kg|kilograms?|ml|millilit(?:er|re)s?|l|lit(?:er|re)s?|qt\.?|quarts?|pt\.?|pints?|fl\.?\s*oz\.?|sticks?|cloves?|pinch(?:es)?|dash(?:es)?|cans?|packages?|pkgs?\.?|slices?|pieces?|bunch(?:es)?|sprigs?|heads?|ribs?|stalks?|large|medium|small|whole|nos?\.?|numbers?)`;
const QTY_RE = new RegExp(String.raw`^\s*((?:about\s+|approx\.?\s+)?(?:\d+(?:[.,]\d+)?(?:\s+\d+\s*\/\s*\d+|\s*\/\s*\d+)?|[½¼¾⅓⅔⅛⅜⅝⅞]|\d+\s*[½¼¾⅓⅔⅛⅜⅝⅞])(?:\s*(?:-|–|to)\s*(?:\d+(?:[.,]\d+)?(?:\s*\/\s*\d+)?|[½¼¾⅓⅔⅛⅜⅝⅞]))?(?:\s*${UNIT}\b\.?)?(?:\s*\((?:[^)]{1,30})\))?(?:\s+\d+(?:[.,]\d+)?\s*${UNIT}\b\.?)?)\s*(.*)$`, "i");
// Characters that often come from a bad text layer or OCR and hide a wrong number.
const SUSPECT = /�|[^\x00-\x7F°½¼¾⅓⅔⅛⅜⅝⅞–—’‘“”•·éèêëàâäçîïôöûüñ×…]|\b[Ol]\d|\d[Ol]\b|\d\s{2,}\d/;
const TEMP = /\d\s*°\s*[CF]?|\b\d{2,3}\s*(?:degrees|deg\.?)\b|\bgas mark\s*\d/i;
const DURATION = /\b\d+(?:[.,]\d+)?(?:\s*(?:-|–|to)\s*\d+(?:[.,]\d+)?)?\s*(?:min(?:ute)?s?|hrs?|hours?|seconds?|secs?)\b/i;

const norm = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

function median(arr) {
  if (!arr.length) return 10;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
export function bodyHeight(lines) {
  return median(lines.filter((l) => l.text.trim().length > 3).map((l) => l.h));
}
const isRunningHeader = (l, page) => page && (l.y > page.h * 0.93 || l.y < page.h * 0.05) && l.text.length < 90;
const isPageNumber = (t) => /^[\divxlc\s]{1,8}$/i.test(t.trim());
// A bare number counts as a page number only in the top or bottom margin; elsewhere it's data.
const isFolio = (l, page) => isPageNumber(l.text) && (!page || l.y > page.h * 0.9 || l.y < page.h * 0.08);
const box = (l) => [l.x, l.y - l.h * 0.25, l.x2, l.y + l.h];
const unionRect = (a, b) => (a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : b);

/* ---------------- Finding recipe titles on a page ---------------- */

// Lines that look like a recipe title: noticeably larger than body text, short, not a sentence.
function titleCandidates(lines, page) {
  const body = bodyHeight(lines);
  return lines.filter((l) => {
    const t = l.text.trim();
    return l.h >= body * 1.35 && t.length >= 3 && t.length <= 70 && !/[.:;]$/.test(t) && !isPageNumber(t) && /[a-z]/i.test(t) && !isRunningHeader(l, page)
      && !HEAD.ingredients.test(t) && !HEAD.method.test(t) && !HEAD.notes.test(t) && !YIELD.test(t) && !TIME.test(t);
  });
}

// For books with no recipe index: guess where recipes start on one page.
// A recipe is a title-like line followed (within its region) by an ingredients header,
// or by several quantity/bullet lines.
export function detectRecipesOnPage(lines, page) {
  const out = [];
  const titles = titleCandidates(lines, page).sort((a, b) => b.y - a.y || a.x - b.x);
  for (const t of titles) {
    const region = regionFor(lines, t, titles, page);
    const hasHead = region.some((l) => HEAD.ingredients.test(l.text));
    const qtyLines = region.filter((l) => QTY_START.test(l.text.replace(BULLET, "")) || BULLET_ONLY.test(l.text)).length;
    const hasMethod = region.some((l) => HEAD.method.test(l.text) || NUM_STEP.test(l.text));
    if (hasHead || (qtyLines >= 3 && hasMethod)) out.push({ title: cleanTitle(t.text), y: t.y, x: t.x });
  }
  return out;
}

function cleanTitle(t) {
  t = t.replace(/\s+/g, " ").trim();
  // ALL-CAPS titles read better in title case, but keep the printed wording.
  if (t === t.toUpperCase() && /[A-Z]{3}/.test(t)) {
    t = t.toLowerCase().replace(/(^|[\s(\-–/])([a-z])/g, (m, a, b) => a + b.toUpperCase())
      .replace(/(?!^)\b(And|Or|Of|With|The|A|An|In|On|For|To|De|Au|En)\b/g, (w) => w.toLowerCase());
  }
  return t;
}

// The part of the page that belongs to the recipe titled `t`:
// below the title, above the next title in the same column band.
function regionFor(lines, t, titles, page) {
  const w = page ? page.w : 612;
  const landscape = page && page.w > page.h * 1.15;
  // On a two-page spread, keep to the half the title is on.
  let minX = -Infinity, maxX = Infinity;
  if (landscape) {
    const mid = w / 2;
    if (t.x >= mid - 10) minX = mid - 10; else maxX = mid + 10;
  }
  // Titles in other columns (side by side) bound the region horizontally.
  const sideBySide = titles.filter((o) => o !== t && Math.abs(o.y - t.y) < t.h * 4 && Math.abs(o.x - t.x) > 120);
  for (const o of sideBySide) {
    if (o.x > t.x) maxX = Math.min(maxX, o.x - 5);
    else minX = Math.max(minX, (t.x + o.x2) / 2);
  }
  const below = titles.filter((o) => o !== t && o.y < t.y - 1 && o.x2 > Math.max(minX, t.x - 40) && o.x < Math.min(maxX, t.x2 + 200));
  const nextY = below.length ? Math.max(...below.map((o) => o.y)) : -Infinity;
  // Allow lines slightly above the title on the same band (e.g. "Makes 6 servings" set beside it).
  return lines.filter((l) => l !== t && l.y <= t.y + t.h * 0.5 && l.y > nextY + 0.5 && l.x >= minX && l.x < maxX && !isRunningHeader(l, page) && !isFolio(l, page));
}

// Find the line for a known title (from a recipe index) on a page.
export function findTitleLine(lines, title) {
  const want = norm(title);
  if (!want) return null;
  const body = bodyHeight(lines);
  const cands = lines.filter((l) => l.h >= body * 1.15);
  return cands.find((l) => norm(l.text) === want)
    || cands.find((l) => norm(l.text).startsWith(want) || want.startsWith(norm(l.text)) && norm(l.text).length > 5)
    || lines.find((l) => norm(l.text) === want)
    || null;
}

/* ---------------- Extracting one recipe ---------------- */

// pages: [{ index, label, w, h, lines }] — the recipe's page first, then following pages.
// title: the expected title (from the index or detection).
export function extractRecipe(pages, title) {
  const first = pages[0];
  title = title || "";
  const issues = [];
  const titleLine = findTitleLine(first.lines, title);
  if (!titleLine) issues.push("The recipe title wasn't found on its page; the whole page was read. Check the recipe's start and end.");
  const titles = titleCandidates(first.lines, first);
  const anchor = titleLine || { x: 0, x2: first.w, y: first.h, h: 0 };
  let region = titleLine ? regionFor(first.lines, titleLine, titles.includes(titleLine) ? titles : [...titles, titleLine], first) : first.lines.filter((l) => !isRunningHeader(l, first));
  let regions = [{ page: first, lines: region }];

  // Continue onto the next page when the recipe seems to run past the bottom
  // (no next title below it, and the method hasn't clearly ended).
  const reachedBottom = !titles.some((o) => o !== titleLine && o.y < anchor.y - 1);
  if (pages[1] && reachedBottom) {
    const next = pages[1];
    const nextTitles = titleCandidates(next.lines, next).sort((a, b) => b.y - a.y);
    const top = nextTitles[0];
    const cont = next.lines.filter((l) => (!top || l.y > top.y + 0.5) && !isRunningHeader(l, next) && !isFolio(l, next));
    if (cont.length >= 2 && cont.length < 80) {
      regions.push({ page: next, lines: cont });
      issues.push(`The recipe may continue on page ${next.label}; those lines were included. Check where it ends.`);
    }
  }

  const table = regions[0].lines.find((l) => /^ingredients$/i.test(l.text.trim()) && regions[0].lines.some((o) => o !== l && Math.abs(o.y - l.y) < 2 && /^(u\.?s\.?|metric|%|weight|volume|quantity)$/i.test(o.text.trim())));
  const rec = table ? parseTableRecipe(regions, table) : parseFlowRecipe(regions);
  rec.title = titleLine ? cleanTitle(titleLine.text) : title;
  rec.titleSource = titleLine ? { page: first.label, rect: box(titleLine) } : null;
  rec.issues = [...issues, ...rec.issues];
  finishFlags(rec);
  return rec;
}

function emptyRecord() {
  return { yield: null, prepTime: null, cookTime: null, totalTime: null, ingredients: [], steps: [], notes: [], intro: [], issues: [] };
}

function takeMeta(rec, text, src) {
  const t = text.trim();
  if (!rec.yield && (YIELD.test(t) || (YIELD_ANY.test(t) && t.length < 60))) { rec.yield = { text: t, source: src }; return true; }
  const m = t.match(TIME);
  if (m && t.length < 90) {
    const kind = /prep/i.test(m[1]) ? "prepTime" : /total|ready/i.test(m[1]) ? "totalTime" : "cookTime";
    if (!rec[kind]) { rec[kind] = { text: t, source: src }; return true; }
  }
  return false;
}

// Recipes printed as headings + lists/paragraphs (most books).
function parseFlowRecipe(regions) {
  const rec = emptyRecord();
  let mode = "pre";
  let sawIngHead = false, sawMethodHead = false;
  let cur = null; // current ingredient or step being built
  const flush = () => { cur = null; };
  for (const { page, lines } of regions) {
    const ordered = mergeBullets(readingOrder(lines));
    for (const l of ordered) {
      // A bullet glyph from the neighbouring column can trail a line; it isn't recipe text.
      let text = l.text.replace(/\s+/g, " ").replace(/\s+[•·▪●◦○■□]$/, "").trim();
      if (!text) continue;
      const src = { page: page.label, rect: box(l) };
      if (HEAD.ingredients.test(text)) { mode = "ing"; sawIngHead = true; flush(); text = text.replace(HEAD.ingredients, ""); if (!text) continue; }
      else if (HEAD.method.test(text) && (text.length < 40 || /[:\-–]/.test(text.slice(0, 30)))) { mode = "steps"; sawMethodHead = true; flush(); text = text.replace(HEAD.method, ""); if (!text) continue; }
      else if (HEAD.notes.test(text) && text.length < 40) { mode = "notes"; flush(); text = text.replace(HEAD.notes, ""); if (!text) continue; }
      if (takeMeta(rec, text, src)) continue;

      // Without an ingredients header, a run of bullet/quantity lines is the ingredient list.
      if (mode === "pre" && !sawIngHead && (l.bullet || QTY_RE.test(text)) && QTY_START.test(text.replace(BULLET, ""))) mode = "ing";
      // Without a method header, the first numbered line or prose after ingredients starts the method.
      if (mode === "ing" && cur && !l.bullet && NUM_STEP.test(text) && text.length > 30) { mode = "steps"; flush(); }
      if (mode === "ing" && !sawMethodHead && cur && !l.bullet && ( (!QTY_START.test(text) && /^[A-Z]/.test(text) && text.length > 45 && !/,$/.test(cur.text)))) { mode = "steps"; flush(); }

      if (mode === "ing") {
        const starts = l.bullet || !cur || QTY_START.test(text) || (l.x <= cur.x + 2 && /^[A-Z]/.test(text) && !/[,(]$/.test(cur.text));
        if (starts) { cur = { text, x: l.x, source: { ...src } }; rec.ingredients.push(cur); }
        else { cur.text += " " + text; cur.source.rect = unionRect(cur.source.rect, src.rect); }
      } else if (mode === "steps") {
        const n = text.match(NUM_STEP);
        const starts = n || l.bullet || !cur;
        if (starts) { cur = { text: n ? text.replace(NUM_STEP, "") : text, printedNumber: n ? +n[1] : null, x: l.x, source: { ...src } }; rec.steps.push(cur); }
        else { cur.text += " " + text; cur.source.rect = unionRect(cur.source.rect, src.rect); }
      } else if (mode === "notes") {
        if (!cur) { cur = { text, source: { ...src } }; rec.notes.push(cur); }
        else { cur.text += " " + text; cur.source.rect = unionRect(cur.source.rect, src.rect); }
      } else {
        rec.intro.push({ text, source: src });
      }
    }
  }
  rec.ingredients = rec.ingredients.map(splitIngredient);
  if (!rec.ingredients.length) rec.issues.push("No ingredient list was recognised. Add the ingredients from the page.");
  if (!rec.steps.length) rec.issues.push("No method steps were recognised. Add the steps from the page.");
  if (rec.steps.length && rec.steps.every((s) => s.printedNumber == null) && !rec.steps.some((s, i) => i > 0)) rec.stepBoundariesUncertain = true;
  if (rec.steps.length === 1 && rec.steps[0].text.length > 220) rec.stepBoundariesUncertain = true;
  return rec;
}

// Recipes printed as an ingredient table with a procedure column (e.g. professional baking texts).
function parseTableRecipe(regions, header) {
  const rec = emptyRecord();
  const { page, lines } = regions[0];
  const sameRow = (a, b) => Math.abs(a.y - b.y) < Math.max(2, a.h * 0.45);
  const headerCells = lines.filter((l) => sameRow(l, header)).sort((a, b) => a.x - b.x);
  const procHead = headerCells.find((l) => /^(procedure|method|directions?|instructions?)$/i.test(l.text.trim()));
  const colHeads = headerCells.filter((l) => l !== header && l !== procHead);
  const procX = procHead ? procHead.x - 6 : Math.max(...colHeads.map((c) => c.x2)) + 20;
  const qtyX = colHeads.length ? colHeads[0].x - 30 : header.x2 + 60;

  // Ingredient rows: left of the procedure column, below the header.
  const tableLines = lines.filter((l) => l.y < header.y - 1 && l.x < procX - 2);
  const rows = [];
  for (const l of tableLines.sort((a, b) => b.y - a.y || a.x - b.x)) {
    const row = rows.find((r) => sameRow(r.cells[0], l));
    if (row) row.cells.push(l); else rows.push({ cells: [l] });
  }
  let stop = false;
  for (const r of rows) {
    if (stop) break;
    r.cells.sort((a, b) => a.x - b.x);
    const nameCells = r.cells.filter((c) => c.x < qtyX);
    const qtyCells = r.cells.filter((c) => c.x >= qtyX);
    const name = nameCells.map((c) => c.text.trim()).join(" ");
    const src = { page: page.label, rect: r.cells.map(box).reduce(unionRect, null) };
    if (/^variations?$/i.test(name.trim()) || /^v\s*a\s*r\s*i\s*a\s*t\s*i\s*o\s*n\s*s$/i.test(name.trim())) { stop = true; break; }
    if (/^total (weight|yield)/i.test(name)) { rec.notes.push({ text: [name, ...qtyCells.map((c) => c.text.trim())].join(" "), source: src }); continue; }
    if (!qtyCells.length && rec.ingredients.length && /^[a-z(]/.test(name)) {
      const prev = rec.ingredients[rec.ingredients.length - 1];
      prev.name += " " + name; prev.sourceText += " " + name; prev.source.rect = unionRect(prev.source.rect, src.rect);
      continue;
    }
    const columns = {};
    for (const c of qtyCells) {
      // Assign each value to the nearest column heading.
      const h = colHeads.reduce((best, hd) => (Math.abs((hd.x + hd.x2) / 2 - (c.x + c.x2) / 2) < Math.abs((best.x + best.x2) / 2 - (c.x + c.x2) / 2) ? hd : best), colHeads[0] || c);
      const key = h ? h.text.trim() : "Quantity";
      columns[key] = columns[key] ? columns[key] + " " + c.text.trim() : c.text.trim();
    }
    const keys = Object.keys(columns);
    // Keep every printed column (e.g. U.S. / Metric / baker's %), in the book's order.
    const qty = keys.filter((k) => k !== "%").map((k) => columns[k]).join(" / ") + (columns["%"] ? ` (${columns["%"]}${/%$/.test(columns["%"]) ? "" : "%"})` : "");
    const item = { quantity: qty || null, name, preparation: null, columns: keys.length ? columns : null, sourceText: [name, ...qtyCells.map((c) => c.text.trim())].join("  "), source: src };
    if (!qtyCells.length) item.group = true; // a sub-heading such as "Filling"
    rec.ingredients.push(item);
  }

  // Procedure: lines right of the table, under the header.
  const procLines = lines.filter((l) => l.x >= procX - 2 && l.y < header.y - 1);
  const body = bodyHeight(procLines);
  let cur = null;
  let afterVariations = false;
  for (const l of procLines.sort((a, b) => b.y - a.y || a.x - b.x)) {
    const text = l.text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    const src = { page: page.label, rect: box(l) };
    const isSub = text === text.toUpperCase() && /[A-Z]{3}/.test(text) && text.length < 45 && l.h <= body + 0.5;
    const n = text.match(NUM_STEP);
    if (/^variations?$/i.test(text)) { afterVariations = true; cur = null; continue; }
    if (afterVariations) { if (!cur) { cur = { text, source: src }; rec.notes.push(cur); } else { cur.text += " " + text; cur.source.rect = unionRect(cur.source.rect, src.rect); } continue; }
    if (isSub || n || !cur) {
      cur = { heading: isSub ? cleanTitle(text) : null, text: isSub ? "" : n ? text.replace(NUM_STEP, "") : text, printedNumber: n ? +n[1] : null, source: src };
      rec.steps.push(cur);
    } else {
      cur.text = (cur.text ? cur.text + " " : "") + text;
      cur.source.rect = unionRect(cur.source.rect, src.rect);
    }
  }
  // Sub-heading blocks are separate procedures; numbered lines are separate steps.
  rec.steps = rec.steps.filter((s) => s.heading || s.text);
  if (rec.steps.some((s) => s.heading) && !rec.steps.some((s) => s.printedNumber != null)) rec.stepBoundariesUncertain = true;
  // Lines above the table (e.g. "For large-quantity measurements, see page 708.") and below.
  for (const l of lines.filter((l) => l.y > header.y + 1)) {
    const t = l.text.trim();
    if (!t || takeMeta(rec, t, { page: page.label, rect: box(l) })) continue;
    rec.notes.push({ text: t, source: { page: page.label, rect: box(l) } });
  }
  for (const { page: p, lines: more } of regions.slice(1)) for (const l of more) rec.notes.push({ text: l.text.trim(), source: { page: p.label, rect: box(l) } });
  if (!rec.ingredients.length) rec.issues.push("No ingredient rows were recognised. Add the ingredients from the page.");
  return rec;
}

// Split "1 1/2 cups flour, sifted" into quantity / name / preparation, keeping the printed wording.
function splitIngredient(it) {
  const raw = it.text.replace(BULLET, "").trim();
  const out = { quantity: null, name: raw, preparation: null, sourceText: it.text, source: it.source };
  const m = raw.match(QTY_RE);
  if (m && m[1].trim()) {
    out.quantity = m[1].trim();
    out.name = m[2].trim();
  } else {
    // "Sugar - 1 cup", "Salt: 1 tsp", "Flour ........ 200 g"
    const tail = raw.match(new RegExp(String.raw`^(.*?)\s*(?:[-–:]|\.{2,})\s*((?:\d|[½¼¾⅓⅔⅛⅜⅝⅞])[^,;]*?)$`));
    if (tail && tail[1]) { out.name = tail[1].trim(); out.quantity = tail[2].trim(); }
  }
  const prep = out.name.match(/^(.*?),\s*(.+)$/);
  if (prep && prep[1].length >= 2 && !/\d/.test(prep[2].slice(0, 2))) { out.name = prep[1].trim(); out.preparation = prep[2].trim(); }
  if (/\b(and|or)\b.*,.*,/.test(raw) && raw.length > 60) out.multi = true; // looks like several ingredients on one line
  return out;
}

// Reading order inside a recipe region. Section headers (Ingredients / Method …)
// split the region into horizontal bands; inside a band, read columns left to right.
function readingOrder(lines) {
  const heads = lines.filter((l) => (HEAD.ingredients.test(l.text) || HEAD.method.test(l.text) || HEAD.notes.test(l.text)) && l.text.trim().length < 40)
    .map((l) => l.y).sort((a, b) => b - a);
  const bands = [];
  for (const y of heads) if (!bands.length || bands[bands.length - 1] - y > 14) bands.push(y);
  const bandOf = (l) => bands.filter((y) => y >= l.y - 2).length;
  const xs = [...new Set(lines.map((l) => Math.round(l.x)))].sort((a, b) => a - b);
  const cols = [];
  for (const x of xs) if (!cols.length || x - cols[cols.length - 1].last > 90) cols.push({ first: x, last: x }); else cols[cols.length - 1].last = x;
  const colOf = (l) => cols.findIndex((c) => Math.round(l.x) >= c.first && Math.round(l.x) <= c.last);
  // Side-by-side sections (headers on one band in different columns) keep column order.
  return [...lines].sort((a, b) => bandOf(a) - bandOf(b) || colOf(a) - colOf(b) || b.y - a.y || a.x - b.x);
}

// A bullet glyph printed as its own text item marks the line just to its right.
function mergeBullets(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (BULLET_ONLY.test(l.text)) {
      const target = lines.find((o) => o !== l && Math.abs(o.y - l.y) < l.h * 0.6 && o.x > l.x && o.x - l.x2 < 40);
      if (target) { target.bullet = true; continue; }
    }
    if (BULLET.test(l.text)) { l.bullet = true; }
    out.push(l);
  }
  return out.map((l) => (l.bullet ? Object.assign(l, { text: l.text.replace(BULLET, "") }) : l));
}

/* ---------------- Flags for human review ---------------- */

function finishFlags(rec) {
  rec.ingredients.forEach((it, i) => {
    const why = [];
    if (!it.group && !it.quantity) why.push("no quantity found");
    if (it.quantity && FRACTION.test(it.quantity)) why.push("fraction");
    if (it.quantity && /[-–]|\bto\b/.test(it.quantity)) why.push("range");
    if (it.quantity && /\d[.,]\d/.test(it.quantity)) why.push("decimal");
    if (SUSPECT.test(it.sourceText)) why.push("unusual characters");
    if (it.multi) why.push("may be several ingredients");
    it.id = "i" + (i + 1);
    it.flags = why;
  });
  rec.steps.forEach((s, i) => {
    const why = [];
    if (TEMP.test(s.text)) why.push("temperature");
    if (DURATION.test(s.text)) why.push("time");
    if (FRACTION.test(s.text)) why.push("fraction");
    if (SUSPECT.test(s.text)) why.push("unusual characters");
    if (rec.stepBoundariesUncertain) why.push("step boundary");
    s.id = "s" + (i + 1);
    s.number = i + 1;
    s.flags = why;
    s.text = s.text.trim();
  });
  rec.notes.forEach((n, i) => { n.id = "n" + (i + 1); n.flags = SUSPECT.test(n.text) ? ["unusual characters"] : []; });
  const flagged = rec.ingredients.filter((i) => i.flags.length).length + rec.steps.filter((s) => s.flags.length).length;
  rec.extractionConfidence = rec.issues.length || !rec.ingredients.length || !rec.steps.length ? "low" : flagged > (rec.ingredients.length + rec.steps.length) / 2 ? "medium" : "high";
}

/* ---------------- Text coverage of a page ---------------- */

// How much usable text a page has; used to flag scanned pages that need OCR.
export function pageCoverage(text) {
  const t = (text || "").trim();
  const letters = (t.match(/[A-Za-z]/g) || []).length;
  const odd = (t.match(/�|[\u0000-\u0008\u000E-\u001F]/g) || []).length;
  if (letters < 20) return "none";
  if (odd > letters * 0.05) return "garbled";
  if (letters < 120) return "low";
  return "ok";
}
