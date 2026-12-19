// Scaling a recipe's quantities (e.g. half, double, or "I have 500 g of flour").
//
// Only amounts are multiplied, in the units the book uses: grams stay grams,
// cups stay cups, nothing is converted to another system. "1 lb 6 oz" stays in
// pounds and ounces. Baker's percentages "(59%)" don't change, because the
// proportions don't. Amounts inside method text are left alone (the app says so).

const GLYPH = { "½": 1 / 2, "¼": 1 / 4, "¾": 3 / 4, "⅓": 1 / 3, "⅔": 2 / 3, "⅛": 1 / 8, "⅜": 3 / 8, "⅝": 5 / 8, "⅞": 7 / 8 };
const G = "½¼¾⅓⅔⅛⅜⅝⅞";
// A number as books print it: 2, 2.5, 1/2, 1 1/2, ½, 1½, 1 ½
const NUM = `(?:\\d+(?:[.,]\\d+)?(?:\\s*[${G}]|\\s+\\d+\\/\\d+)?|\\d+\\/\\d+|[${G}])`;
const UNIT = "(?:kg|g|grams?|mg|ml|mL|l|L|litres?|liters?|lb|lbs|pounds?|oz|ounces?|fl\\.? ?oz|cups?|c\\.|tbsp|Tbsp|TBSP|tablespoons?|tsp|teaspoons?|qt|quarts?|pt|pints?|gal|gallons?|cloves?|pinch(?:es)?|dash(?:es)?|cans?|sticks?|slices?|large|medium|small|whole|pieces?|sprigs?|bunch(?:es)?|stalks?|heads?|packets?|pkgs?|sachets?|handfuls?)\\b";

export function parseNumber(s) {
  s = String(s).trim().replace(",", ".");
  let m;
  if ((m = s.match(/^(\d+)\s+(\d+)\/(\d+)$/))) return +m[1] + m[2] / m[3];
  if ((m = s.match(/^(\d+)\/(\d+)$/))) return m[1] / m[2];
  if ((m = s.match(new RegExp(`^(\\d+(?:\\.\\d+)?)?\\s*([${G}])$`)))) return (m[1] ? +m[1] : 0) + GLYPH[m[2]];
  return +s;
}

// Kitchen-friendly rounding, by unit.
function fmt(n, unit = "") {
  const u = unit.toLowerCase();
  if (/^(g|grams?|ml|mg)$/.test(u)) return n >= 100 ? String(Math.round(n)) : n >= 10 ? String(Math.round(n)) : trim(n.toFixed(1));
  if (/^(kg|l|litres?|liters?)$/.test(u)) return trim(n.toFixed(n >= 10 ? 1 : 2));
  if (/^(oz|ounces?)$/.test(u)) return trim(n.toFixed(n >= 0.25 ? 1 : 2));
  if (n >= 20) return String(Math.round(n));
  // Nearest quarter or third (eighths for teaspoons), whichever is closer.
  const steps = /^(tsp|teaspoons?|pinch|pinches|dash|dashes)$/.test(u) ? [8, 3] : [4, 3];
  const best = steps.map((k) => Math.max(1 / k, Math.round(n * k) / k)).sort((a, b) => Math.abs(a - n) - Math.abs(b - n))[0];
  return fraction(best);
}
function trim(s) { return s.includes(".") ? s.replace(/\.?0+$/, "") : s; }
function fraction(n) {
  const whole = Math.floor(n + 1e-9), rest = n - whole;
  const glyph = Object.entries(GLYPH).find(([, v]) => Math.abs(v - rest) < 0.02)?.[0];
  if (rest < 0.02) return String(whole);
  if (!glyph) return trim(n.toFixed(2));
  return whole ? `${whole} ${glyph}` : glyph;
}

// Scale every amount in one piece of text, e.g. "1 lb 6 oz / 625 g (100%)".
export function scaleText(text, factor) {
  if (!text || factor === 1) return text;
  // Finished pieces are swapped for placeholders (no digits), so nothing is scaled twice.
  const keep = [];
  const hold = (m) => String.fromCharCode(0xe000 + keep.push(m) - 1);
  // Percentages, temperatures and "(59%)" notes stay exactly as printed.
  let s = String(text).replace(/\([^)]*%[^)]*\)|\d+(?:\.\d+)?\s*%|\d+\s*°\s*[CF]?/g, hold);
  // Pounds and ounces together: work in ounces, then write as lb + oz.
  s = s.replace(new RegExp(`(${NUM})\\s*(lb|lbs)\\.?\\s+(${NUM})\\s*oz\\b`, "g"), (_, lb, lu, oz) => {
    const total = (parseNumber(lb) * 16 + parseNumber(oz)) * factor;
    let L = Math.floor(total / 16), O = fmt(total - L * 16, "oz");
    if (+O >= 16) { L += 1; O = "0"; }
    return hold(L ? (+O ? `${L} ${lu} ${O} oz` : `${L} ${lu}`) : `${fmt(total, "oz")} oz`);
  });
  // Ranges like "10-15 g".
  s = s.replace(new RegExp(`(${NUM})(\\s*[-–]\\s*)(${NUM})(\\s*)(${UNIT})?`, "g"), (m, a, dash, b, sp, unit = "") =>
    hold(`${fmt(parseNumber(a) * factor, unit)}${dash}${fmt(parseNumber(b) * factor, unit)}${sp}${unit}`));
  // Ounces that grow past a pound are written as lb + oz, as books print them.
  s = s.replace(new RegExp(`(?<![\\d./])(${NUM})\\s*oz\\b`, "g"), (m, a) => {
    const total = parseNumber(a) * factor;
    if (total < 16 || parseNumber(a) >= 16) return hold(`${fmt(total, "oz")} oz`);
    const L = Math.floor(total / 16), O = fmt(total - L * 16, "oz");
    return hold(+O ? `${L} lb ${O} oz` : `${L} lb`);
  });
  // Single amounts.
  s = s.replace(new RegExp(`(?<![\\d./])(${NUM})(?![\\d/])(\\s*)(${UNIT})?`, "g"), (m, a, sp, unit = "") =>
    hold(`${fmt(parseNumber(a) * factor, unit)}${sp}${unit}`));
  for (let i = 0; i < 3; i++) s = s.replace(/[\ue000-\uefff]/g, (c) => keep[c.charCodeAt(0) - 0xe000]);
  return s;
}

// Does this text contain an amount we can scale?
export function hasAmount(text) { return new RegExp(NUM).test(String(text || "").replace(/\([^)]*%[^)]*\)/g, "")); }

// The first amount + unit in a quantity, e.g. "625 g" → { value: 625, unit: "g" }.
// Pounds-and-ounces become ounces ("1 lb 6 oz" → 22 oz) so a target can be typed simply.
export function measures(text) {
  const out = [];
  for (const part of String(text || "").replace(/\([^)]*\)/g, "").split(/\s+\/\s+/)) {
    const lbOz = part.match(new RegExp(`(${NUM})\\s*(?:lb|lbs)\\.?\\s+(${NUM})\\s*oz\\b`));
    if (lbOz) { out.push({ value: parseNumber(lbOz[1]) * 16 + parseNumber(lbOz[2]), unit: "oz" }); continue; }
    const m = part.match(new RegExp(`(${NUM})(?:\\s*[-–]\\s*${NUM})?\\s*(${UNIT})?`));
    if (m) out.push({ value: parseNumber(m[1]), unit: (m[2] || "").trim() });
  }
  return out.filter((x) => x.value > 0);
}

// A copy of the recipe with its ingredient amounts (and yield) scaled.
export function scaleRecipe(recipe, factor) {
  if (!factor || factor === 1) return recipe;
  return {
    ...recipe,
    yield: recipe.yield ? scaleText(recipe.yield, factor) : recipe.yield,
    ingredients: recipe.ingredients.map((i) => (i.group || !i.quantity ? i : { ...i, quantity: scaleText(i.quantity, factor) })),
    scale: factor,
  };
}

export function factorLabel(f) {
  const fr = fraction(Math.round(f * 100) / 100);
  return (/[^\d .]/.test(fr) || Math.abs(f - Math.round(f * 4) / 4) < 0.005 ? fr : trim(f.toFixed(2))) + "×";
}
