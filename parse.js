// Pure text helpers shared by the app (and testable in Node).
// Input: pdf.js textContent.items. Coordinates are PDF user space (origin bottom-left).

export function itemsToLines(items) {
  const spans = [];
  for (const it of items) {
    if (!it.str || !it.str.trim()) continue;
    const [a, b, , d, x, y] = it.transform;
    const h = Math.hypot(b, d) || Math.abs(d) || 10;
    spans.push({ str: it.str, x, y, w: it.width, h });
  }
  // Group spans whose baselines are within a fraction of their height.
  spans.sort((p, q) => q.y - p.y || p.x - q.x);
  const lines = [];
  for (const s of spans) {
    let line = null;
    for (let i = lines.length - 1; i >= 0 && i >= lines.length - 4; i--) {
      const l = lines[i];
      if (Math.abs(l.y - s.y) < Math.min(l.h, s.h) * 0.45) { line = l; break; }
    }
    if (!line) { line = { y: s.y, h: s.h, spans: [] }; lines.push(line); }
    line.spans.push(s);
  }
  // Split one baseline into separate lines when there is a big horizontal gap (columns).
  const out = [];
  for (const l of lines) {
    l.spans.sort((p, q) => p.x - q.x);
    let cur = null;
    for (const s of l.spans) {
      const gap = cur ? s.x - (cur.x2) : 0;
      if (!cur || gap > s.h * 1.5) {
        cur = { y: l.y, h: l.h, x: s.x, x2: s.x + s.w, spans: [] };
        out.push(cur);
      }
      cur.spans.push(s);
      cur.x2 = Math.max(cur.x2, s.x + s.w);
    }
  }
  for (const l of out) buildText(l);
  out.sort((p, q) => q.y - p.y || p.x - q.x);
  return out;
}

function buildText(line) {
  let text = "";
  const map = []; // per char: [spanIndex, offsetInSpan]
  line.spans.forEach((s, si) => {
    if (text) {
      const prev = line.spans[si - 1];
      const gap = s.x - (prev.x + prev.w);
      if (gap > s.h * 0.15 && !text.endsWith(" ") && !s.str.startsWith(" ")) {
        text += " ";
        map.push([si, 0]);
      }
    }
    for (let k = 0; k < s.str.length; k++) map.push([si, k]);
    text += s.str;
  });
  line.text = text;
  line.map = map;
}

// Page references like "p. 118", "pp. 120–121", "page 708", "pages 141–142".
const REF_RE = /(?<![A-Za-z])(pp?\.|pages?)\s*(\d{1,3})(?:\s*(?:[–—-]|to|and)\s*(\d{1,3}))?/gi;

export function findRefs(line) {
  const refs = [];
  REF_RE.lastIndex = 0;
  let m;
  while ((m = REF_RE.exec(line.text))) {
    const from = m[2];
    const to = m[3] && +m[3] > +m[2] && +m[3] - +m[2] < 15 ? m[3] : null;
    refs.push({ from, to, start: m.index, end: m.index + m[0].length, label: m[0] });
  }
  return refs;
}

// Bounding box (PDF space) of a character range within a line.
export function rangeBox(line, start, end) {
  const pos = (ci, edge) => {
    const [si, k] = line.map[Math.min(ci, line.map.length - 1)];
    const s = line.spans[si];
    const len = s.str.length || 1;
    return s.x + s.w * ((k + (edge ? 1 : 0)) / len);
  };
  const x1 = pos(start, false);
  const x2 = pos(end - 1, true);
  return { x: x1, y: line.y - line.h * 0.25, w: Math.max(x2 - x1, 8), h: line.h * 1.25 };
}

// Reorder one page's lines into reading order for multi-column layouts.
// Adds l.col (column number) and l.colX (column's left edge) to each line.
export function columnOrder(lines) {
  const xs = [...new Set(lines.map((l) => Math.round(l.x)))].sort((a, b) => a - b);
  const starts = [];
  for (const x of xs) if (!starts.length || x - starts[starts.length - 1].last > 60) starts.push({ first: x, last: x }); else starts[starts.length - 1].last = x;
  for (const l of lines) {
    l.col = Math.max(0, starts.findIndex((s) => Math.round(l.x) >= s.first && Math.round(l.x) <= s.last));
    l.colX = starts[l.col].first;
  }
  return [...lines].sort((p, q) => p.col - q.col || q.y - p.y);
}

function colWidth(lines, col) {
  let w = 0;
  for (const l of lines) if (l.col === col) w = Math.max(w, l.x2 - l.colX);
  return w || 1;
}

// Parse the book's "Recipe Index" pages: "Name, 126, 708" (entries may wrap onto indented lines).
export function parseRecipeIndex(pagesOfLines) {
  const entries = [];
  const seen = new Set();
  const PG = String.raw`\d{1,3}(?:\s*[–-]\s*\d{1,3})?`;
  const ENTRY_RE = new RegExp(String.raw`^(.*?),([”"’]?)\s*((?:${PG}\s*,\s*)*${PG})\s*$`);
  let pending = null; // { text, x, col, page }
  pagesOfLines.forEach((pageLines, pi) => {
    for (const l of columnOrder(pageLines)) {
      const t = l.text.replace(/\s+/g, " ").trim();
      const pageList = /^[\d,–\- ]+$/.test(t);
      if (!t || /recipe index/i.test(t) || /^[A-Z]$/.test(t)) continue;
      if (pageList && !(pending && /,$/.test(pending.text))) continue;
      let full = t;
      if (pending) {
        const sameCol = pending.page === pi && pending.col === l.col;
        // A wrapped name fills its line; a short unfinished line is a category heading.
        const full_ = pending.fill > 0.6;
        const isWrap = (pageList && /,$/.test(pending.text)) || (full_ && (sameCol ? l.x > pending.x + 4 : l.x > l.colX + 4));
        if (isWrap) full = pending.text + " " + t;
      }
      const m = full.match(ENTRY_RE);
      if (m && m[1].trim() && !/see also/i.test(m[1])) {
        const name = (m[1] + m[2]).trim();
        const pages = m[3].split(/\s*,\s*/).map((p) => p.split(/\s*[–-]\s*/)[0]);
        const key = name + "|" + pages.join(",");
        if (!seen.has(key)) { seen.add(key); entries.push({ name, pages }); }
        pending = null;
      } else {
        pending = full === t
          ? { text: full, x: l.x, col: l.col, page: pi, fill: (l.x2 - l.colX) / colWidth(pageLines, l.col) }
          : { ...pending, text: full, fill: (l.x2 - l.colX) / colWidth(pageLines, l.col) };
      }
    }
  });
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}
