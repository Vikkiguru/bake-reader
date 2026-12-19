// Difficulty estimate for a recipe. All thresholds and weights live here so they
// are easy to adjust. This is an estimate of complexity, not an objective fact.

export const RULES = {
  version: 1,
  factors: {
    ingredients: { label: "Distinct ingredients", weight: 0.35, bands: [7, 14], unit: "", describe: ["1–7", "8–14", "15+"] },
    time: { label: "Stated total time", weight: 0.25, bands: [30, 90], unit: "min", describe: ["30 min or less", "31–90 min", "over 90 min"] },
    steps: { label: "Procedure steps", weight: 0.40, bands: [5, 10], unit: "", describe: ["1–5", "6–10", "11+"] },
  },
  labels: [
    { max: 33, label: "Easy" },
    { max: 66, label: "Moderate" },
    { max: 100, label: "Challenging" },
  ],
};

const level = (v, [a, b]) => (v <= a ? 1 : v <= b ? 2 : 3);

// "1 hour 30 minutes", "about 45 min", "1½ hrs", "20–25 minutes", "2-3 hours".
// Ranges use the upper end. Returns minutes, or null when no duration is stated.
export function parseMinutes(text) {
  if (!text) return null;
  const t = String(text).toLowerCase().replace(/½/g, ".5").replace(/¼/g, ".25").replace(/¾/g, ".75").replace(/(\d)\s+\.(\d)/g, "$1.$2");
  let total = 0, found = false;
  const re = /(\d+(?:\.\d+)?)(?:\s*(?:-|–|to)\s*(\d+(?:\.\d+)?))?\s*(h(?:ou)?rs?|hours?|h\b|min(?:ute)?s?|m\b|days?|overnight)/g;
  let m;
  while ((m = re.exec(t))) {
    const v = parseFloat(m[2] || m[1]);
    const u = m[3];
    total += u.startsWith("h") ? v * 60 : u.startsWith("d") ? v * 1440 : v;
    found = true;
  }
  if (/overnight/.test(t)) { total += 8 * 60; found = true; }
  return found ? Math.round(total) : null;
}

// rec: { ingredients: [{name, group}], steps: [...], totalTime, prepTime, cookTime }
// stepsUncertain: true when step boundaries were not confirmed by a person.
export function rateRecipe(rec, { stepsUncertain = false } = {}) {
  const F = RULES.factors;
  const seen = new Set();
  for (const i of rec.ingredients || []) {
    if (i.group) continue; // sub-headings such as "Filling" are not ingredients
    const k = String(i.name || "").toLowerCase().replace(/\(.*?\)/g, "").replace(/[^a-z]+/g, " ").trim();
    if (k) seen.add(k);
  }
  const values = {};
  const missing = [];
  if (seen.size) values.ingredients = seen.size; else missing.push(F.ingredients.label);
  const steps = (rec.steps || []).filter((s) => String(s.text || "").trim()).length;
  if (steps) values.steps = steps; else missing.push(F.steps.label);

  let timeNote = null;
  const total = parseMinutes(field(rec.totalTime));
  if (total != null) values.time = total;
  else {
    const prep = parseMinutes(field(rec.prepTime)), cook = parseMinutes(field(rec.cookTime));
    if (prep != null && cook != null) { values.time = prep + cook; timeNote = "prep + cook time as stated"; }
    else missing.push(F.time.label);
  }

  const factors = {};
  let wsum = 0, score = 0;
  for (const [k, f] of Object.entries(F)) {
    if (values[k] == null) continue;
    const lv = level(values[k], f.bands);
    factors[k] = { label: f.label, value: values[k], unit: f.unit, level: lv, band: f.describe[lv - 1], weight: f.weight };
    wsum += f.weight;
    score += f.weight * lv;
  }
  if (!wsum) return { label: null, score: null, provisional: true, factors, missing, note: "Not enough recipe details to estimate." };
  const weighted = score / wsum; // renormalised to the available factors
  const pct = Math.round(((weighted - 1) / 2) * 100);
  const label = RULES.labels.find((l) => pct <= l.max).label;
  for (const k of Object.keys(factors)) factors[k].effectiveWeight = factors[k].weight / wsum;
  const provisional = missing.length > 0 || stepsUncertain;
  return { label, score: pct, provisional, factors, missing, timeNote, stepsUncertain, rulesVersion: RULES.version };
}

function field(v) { return v && typeof v === "object" ? v.text : v; }

export function explainRating(d) {
  if (!d || d.label == null) return "No estimate yet: the recipe needs ingredients or steps first.";
  const parts = Object.values(d.factors).map((f) => `${f.label}: ${f.value}${f.unit ? " " + f.unit : ""} (${f.band}, weight ${Math.round(f.effectiveWeight * 100)}%)`);
  let s = `${d.label}, score ${d.score} of 100 (an estimate). ` + parts.join("; ") + ".";
  if (d.missing.length) s += ` Not stated in the book: ${d.missing.join(", ").toLowerCase()}, so this rating is provisional.`;
  if (d.stepsUncertain) s += " Step count isn't confirmed yet, so this rating is provisional.";
  return s;
}
