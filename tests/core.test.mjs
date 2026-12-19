import { test } from "node:test";
import assert from "node:assert/strict";
import { rateRecipe, parseMinutes } from "../difficulty.js";
import { extractRecipe, detectRecipesOnPage, pageCoverage } from "../recipe-extract.js";
import { buildStoryboard, auditStoryboard, chunkText, ingredientLine } from "../video-maker.js";
import { listZip, readEntry, ZipError } from "../zip-import.js";

/* ---------- difficulty ---------- */
test("parseMinutes reads stated durations, ranges use the upper end", () => {
  assert.equal(parseMinutes("Total time: 1 hour 30 minutes"), 90);
  assert.equal(parseMinutes("20–25 minutes"), 25);
  assert.equal(parseMinutes("about 1½ hrs"), 90);
  assert.equal(parseMinutes("Serves 4"), null);
});

const ings = (n) => Array.from({ length: n }, (_, i) => ({ name: "thing " + String.fromCharCode(97 + (i % 26)) + i }));
const steps = (n) => Array.from({ length: n }, (_, i) => ({ text: "Do step " + i }));

test("all-low recipe is Easy with score 0", () => {
  const d = rateRecipe({ ingredients: ings(5), steps: steps(3), totalTime: "20 minutes" });
  assert.equal(d.label, "Easy"); assert.equal(d.score, 0); assert.equal(d.provisional, false);
});
test("all-high recipe is Challenging with score 100", () => {
  const d = rateRecipe({ ingredients: ings(16), steps: steps(12), totalTime: "3 hours" });
  assert.equal(d.label, "Challenging"); assert.equal(d.score, 100);
});
test("missing time is left out, weights renormalised, rating provisional (not treated as zero)", () => {
  const d = rateRecipe({ ingredients: ings(16), steps: steps(12) });
  assert.equal(d.score, 100);
  assert.equal(d.provisional, true);
  assert.deepEqual(d.missing, ["Stated total time"]);
  assert.ok(Math.abs(d.factors.steps.effectiveWeight - 0.4 / 0.75) < 1e-9);
});
test("mixed factors give the documented weighted score", () => {
  // ingredients 10 -> 2 (35%), time 45 -> 2 (25%), steps 3 -> 1 (40%): 1.6 -> 30
  const d = rateRecipe({ ingredients: ings(10), steps: steps(3), totalTime: "45 min" });
  assert.equal(d.score, 30); assert.equal(d.label, "Easy");
});
test("group headings and duplicate ingredients are not double counted", () => {
  const d = rateRecipe({ ingredients: [{ name: "Filling", group: true }, { name: "Sugar" }, { name: "sugar" }, { name: "Butter" }], steps: steps(1) });
  assert.equal(d.factors.ingredients.value, 2);
});
test("prep + cook are summed only when both are stated", () => {
  assert.equal(rateRecipe({ ingredients: ings(2), steps: steps(2), prepTime: "Prep: 10 min", cookTime: "Cook: 25 min" }).factors.time.value, 35);
  assert.equal(rateRecipe({ ingredients: ings(2), steps: steps(2), cookTime: "Cook: 25 min" }).factors.time, undefined);
});

/* ---------- extraction ---------- */
// Lines in PDF space (y up). Layout copied from a typical two-column ingredient list.
const L = (x, y, h, text) => ({ x, y, h, x2: x + text.length * h * 0.5, text });
const soupPage = {
  index: 0, label: "9", w: 792, h: 612,
  lines: [
    L(469, 534, 23, "Ham and Bean Soup"), L(671, 519, 9, "Makes 6 Servings"), L(450, 455, 9, "INGREDIENTS"),
    L(450, 442, 8.8, "•"), L(468, 442, 8.8, "1 Tbsp olive oil"), L(598, 442, 8.8, "•"), L(616, 442, 8.8, "1/2 tsp red chili flakes"),
    L(450, 432, 8.8, "•"), L(468, 432, 8.8, "1 lb cooked ham, diced"), L(616, 432, 8.8, "(optional)"),
    L(450, 421, 8.8, "•"), L(468, 421, 8.8, "1 medium yellow"), L(598, 421, 8.8, "•"), L(616, 421, 8.8, "Salt and pepper, to taste"),
    L(468, 411, 8.8, "onion, chopped"),
    L(450, 325, 9, "DIRECTIONS"),
    L(450, 312, 8.8, "1. Heat oil over medium heat in a 6 quart Dutch oven. Sauté"), L(468, 301, 8.8, "ham until browned."),
    L(450, 286, 8.8, "2. Simmer for about 20 minutes at 350°F."),
  ],
};
test("extracts title, yield, two-column ingredients and numbered steps with page provenance", () => {
  const r = extractRecipe([soupPage], "Ham and Bean Soup");
  assert.equal(r.title, "Ham and Bean Soup");
  assert.equal(r.yield.text, "Makes 6 Servings");
  assert.deepEqual(r.ingredients.map((i) => [i.quantity, i.name, i.preparation]), [
    ["1 Tbsp", "olive oil", null], ["1 lb", "cooked ham", "diced"], ["1 medium", "yellow onion", "chopped"],
    ["1/2 tsp", "red chili flakes (optional)", null], [null, "Salt and pepper", "to taste"],
  ]);
  assert.equal(r.steps.length, 2);
  assert.equal(r.steps[0].text, "Heat oil over medium heat in a 6 quart Dutch oven. Sauté ham until browned.");
  assert.ok(r.ingredients.every((i) => i.source.page === "9" && i.source.rect.length === 4));
});
test("high-risk values are flagged, never changed", () => {
  const r = extractRecipe([soupPage], "Ham and Bean Soup");
  const chili = r.ingredients.find((i) => i.name.startsWith("red chili"));
  assert.equal(chili.quantity, "1/2 tsp");
  assert.ok(chili.flags.includes("fraction"));
  assert.ok(r.ingredients.find((i) => i.name === "Salt and pepper").flags.includes("no quantity found"));
  assert.ok(r.steps[1].flags.includes("temperature") && r.steps[1].flags.includes("time"));
});
test("recipe detection finds the title on a page without an index", () => {
  assert.deepEqual(detectRecipesOnPage(soupPage.lines, soupPage).map((x) => x.title), ["Ham and Bean Soup"]);
});
test("a page with no text is reported, and confidence is low", () => {
  assert.equal(pageCoverage(""), "none");
  const r = extractRecipe([{ index: 0, label: "3", w: 600, h: 800, lines: [] }], "Mystery Cake");
  assert.equal(r.extractionConfidence, "low");
  assert.ok(r.issues.length > 0);
});

/* ---------- storyboard ---------- */
const confirmed = {
  id: "fp|r1", title: "Ham and Bean Soup", sourcePages: ["9"], yield: "Makes 6 Servings", prepTime: null, cookTime: null, totalTime: null,
  ingredients: [{ id: "i1", quantity: "1 Tbsp", name: "olive oil" }, { id: "g", name: "Topping", group: true }, { id: "i2", quantity: "1/2 tsp", name: "chili flakes", preparation: "optional" }],
  steps: [{ id: "s1", number: 1, text: "Heat oil. " + "Stir gently and keep stirring until everything is glossy, fragrant and just starting to colour at the edges. ".repeat(3) }, { id: "s2", number: 2, text: "Bake at 350°F for 20 minutes." }],
  notes: [{ id: "n1", text: "Keeps for 3 days." }],
};
test("storyboard covers every ingredient, step and note with exact caption text", () => {
  const sb = buildStoryboard(confirmed, { title: "Winter Soups" });
  assert.deepEqual(auditStoryboard(confirmed, sb), []);
  const caps = sb.scenes.flatMap((s) => s.captions);
  assert.ok(caps.some((c) => c.text === "1/2 tsp  chili flakes, optional"));
  assert.ok(caps.some((c) => c.text === "Bake at 350°F for 20 minutes."));
  assert.ok(sb.scenes.every((s) => /no text, letters, numbers/i.test(s.prompt)));
  assert.ok(sb.scenes.find((s) => s.kind === "intro").captions.some((c) => c.text === "From Winter Soups, page 9"));
});
test("audit catches a changed or missing step", () => {
  const sb = buildStoryboard(confirmed, { title: "B" });
  const altered = structuredClone(confirmed);
  altered.steps[1].text = "Bake at 375°F for 20 minutes.";
  assert.ok(auditStoryboard(altered, sb).some((p) => /Step 2/.test(p)));
  altered.steps.push({ id: "s3", number: 3, text: "Serve." });
  assert.ok(auditStoryboard(altered, sb).some((p) => /Step 3 has no scene/.test(p)));
});
test("caption chunks keep every character and stay readable", () => {
  const t = confirmed.steps[0].text;
  const parts = chunkText(t);
  assert.equal(parts.join(" ").replace(/\s+/g, " "), t.replace(/\s+/g, " ").trim());
  assert.ok(parts.every((p) => p.length <= 120));
  assert.equal(ingredientLine({ quantity: "2", name: "eggs" }), "2  eggs");
});

/* ---------- zip ---------- */
async function makeZip(files) {
  // Minimal ZIP writer (stored + deflated entries) for tests.
  const { deflateRawSync, crc32 } = await import("node:zlib");
  const parts = [], central = [];
  let off = 0;
  for (const f of files) {
    const data = Buffer.from(f.data);
    const comp = f.deflate ? deflateRawSync(data) : data;
    const name = Buffer.from(f.name);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(f.deflate ? 8 : 0, 8);
    h.writeUInt32LE(crc32(data), 14); h.writeUInt32LE(comp.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 6); c.writeUInt16LE(f.deflate ? 8 : 0, 10);
    c.writeUInt32LE(crc32(data), 16); c.writeUInt32LE(comp.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(name.length, 28); c.writeUInt32LE(off, 42);
    parts.push(h, name, comp); central.push(c, name);
    off += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return new Blob([Buffer.concat([...parts, cd, e])]);
}
test("zip: lists PDFs, skips macOS metadata and other files, unpacks deflated PDFs", async () => {
  const pdf = "%PDF-1.4\n" + "x".repeat(5000);
  const zip = await makeZip([
    { name: "Books/a.pdf", data: pdf, deflate: true }, { name: "Books/b.pdf", data: pdf }, { name: "__MACOSX/Books/._a.pdf", data: "junk" },
    { name: "Books/app.dmg", data: "dmg" }, { name: "Books/fake.pdf", data: "not a pdf at all" },
  ]);
  const es = await listZip(zip);
  assert.deepEqual(es.filter((e) => e.isPdf).map((e) => e.name), ["a.pdf", "b.pdf", "fake.pdf"]);
  assert.deepEqual(es.filter((e) => !e.isPdf).map((e) => e.skipReason), ["macOS metadata", "not a PDF"]);
  const a = await readEntry(zip, es[0]);
  assert.equal(a.size, pdf.length);
  await assert.rejects(readEntry(zip, es.find((e) => e.name === "fake.pdf")), /isn't a valid PDF/);
});
test("zip: malformed archives are rejected", async () => {
  await assert.rejects(listZip(new Blob([new Uint8Array(200)])), ZipError);
});

test("bare numbers inside a recipe table are kept (only margin numbers are page numbers)", () => {
  const page = { index: 0, label: "126", w: 645, h: 825, lines: [
    L(75, 760, 17, "HARD ROLLS"), L(75, 724, 9, "Ingredients"), L(213, 724, 9, "U.S."), L(272, 724, 9, "Metric"), L(340, 724, 9, "%"), L(388, 724, 9, "PROCEDURE"),
    L(75, 702, 9, "Bread flour"), L(199, 702, 9, "1 lb 6 oz"), L(277, 702, 9, "625 g"), L(330, 702, 9, "100"),
    L(388, 691, 9, "Mix well."), L(69, 796, 9, "126"),
  ] };
  const r = extractRecipe([page], "Hard Rolls");
  assert.equal(r.ingredients[0].quantity, "1 lb 6 oz / 625 g (100%)");
  assert.ok(!r.notes.some((n) => n.text === "126"));
});

import { actionFor, kindFor } from "../stopmotion.js";
test("stop-motion picks a picture from the step's own words", () => {
  assert.equal(actionFor("Knead the dough until smooth"), "knead");
  assert.equal(actionFor("Bake at 425°F for 20 minutes"), "bake");
  assert.equal(actionFor("Cover and let rise until doubled"), "rise");
  assert.equal(actionFor("Whisk the eggs and sugar"), "whisk");
  assert.equal(actionFor("Bring the broth to a simmer"), "simmer");
  assert.equal(actionFor("Something unusual"), "counter");
  assert.equal(kindFor("Bread flour"), "sack");
  assert.equal(kindFor("Eggs"), "egg");
  assert.equal(kindFor("Whole milk"), "jug");
  assert.equal(kindFor("Mystery thing"), "jar");
});
test("stop-motion understands word endings and order", () => {
  assert.equal(actionFor("Mixing and Fermentation. Intensive mix"), "mix");
  assert.equal(actionFor("Kneading: knead the dough for 10 minutes"), "knead");
  assert.equal(actionFor("Chopped onions are sautéed"), "chop");
});
test("'add' alone doesn't outrank the real action", () => {
  assert.equal(actionFor("Add rice and water to a pot. Bring to a boil."), "simmer");
  assert.equal(actionFor("Add the vanilla."), "mix");
});

import { scaleText, scaleRecipe, measures } from "../scale.js";
test("scaling keeps the book's units and baker's percentages", () => {
  assert.equal(scaleText("1 lb 6 oz / 625 g (100%)", 2), "2 lb 12 oz / 1250 g (100%)");
  assert.equal(scaleText("0.4 oz / 11 g (1.8%)", 2), "0.8 oz / 22 g (1.8%)");
  assert.equal(scaleText("1 kg", 0.5), "0.5 kg");
  assert.equal(scaleText("¾ cup", 2), "1 ½ cup");
  assert.equal(scaleText("1 cup", 1 / 3), "⅓ cup");
  assert.equal(scaleText("3 Tbsp", 0.5), "1 ½ Tbsp");
  assert.equal(scaleText("10-15 g", 2), "20-30 g");
  assert.equal(scaleText("Bake at 425°F", 2), "Bake at 425°F");
  assert.deepEqual(measures("1 lb 6 oz / 625 g (100%)"), [{ value: 22, unit: "oz" }, { value: 625, unit: "g" }]);
  const r = scaleRecipe({ yield: "Makes 6 Servings", ingredients: [{ id: "i1", quantity: "2", name: "eggs" }, { id: "i2", quantity: null, name: "Salt, to taste" }], steps: [{ id: "s1", text: "Add 1 cup water" }] }, 2);
  assert.equal(r.yield, "Makes 12 Servings");
  assert.equal(r.ingredients[0].quantity, "4");
  assert.equal(r.ingredients[1].quantity, null);
  assert.equal(r.steps[0].text, "Add 1 cup water"); // method text is never changed
});
test("ounces past a pound become lb + oz", () => {
  assert.equal(scaleText("13 oz / 370 g (59%)", 1.6), "1 lb 4.8 oz / 592 g (59%)");
  assert.equal(scaleText("0.4 oz / 11 g (1.8%)", 1.6), "0.6 oz / 18 g (1.8%)");
  assert.equal(scaleText("8 oz", 2), "1 lb");
});
