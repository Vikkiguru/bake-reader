// Stop-motion style scenes drawn on the device (no AI, no network).
//
// Paper-cutout shapes with soft shadows, moving "on threes" (8 drawings a second)
// with a little hand-made wobble. The picture only suggests the action of a step
// (stirring, kneading, baking…); every recipe fact is in the typeset captions.

export const W = 1920, H = 1080;
const FPS_DRAWN = 8;

/* ---------------- Choosing what to draw ---------------- */

// The action named earliest in the step's own words wins ("Mix, then let rise" → mix).
const ACTIONS = [
  ["serve", /\b(serve|serving|garnish|plate|enjoy|dust with|top with)(?:s|es|d|[a-z]?ed|[a-z]?ing)?\b/i],
  ["rise", /\b(proof|proofing|rise|rising|ferment|fermentation|rest|let stand|cover and|refrigerat|chill|cool|freeze|set aside|overnight)(?:s|es|d|[a-z]?ed|[a-z]?ing)?\b/i],
  ["bake", /\b(bake|baking|oven|preheat|roast|broil|toast)(?:s|es|d|[a-z]?ed|[a-z]?ing)?\b/i],
  ["roll", /\b(roll out|rolling pin|roll the dough|roll dough|flatten|sheet the)(?:s|es|d|[a-z]?ed|[a-z]?ing)?\b/i],
  ["knead", /\b(knead|dough|shape|makeup|make up|divide|round|scale the|form into|ball)(?:s|es|d|[a-z]?ed|[a-z]?ing)?\b/i],
  ["chop", /\b(chop|cut|slice|dice|mince|trim|peel|grate|julienne|stamp out)(?:s|es|d|[a-z]?ed|[a-z]?ing)?\b/i],
  ["fry", /\b(fry|saut[eé]|brown|sear|skillet|pan|griddle)(?:s|es|d|[a-z]?ed|[a-z]?ing)?\b/i],
  ["simmer", /\b(boil|simmer|cook|heat|melt|stove|saucepan|pot|steam|poach|reduce)(?:s|es|d|[a-z]?ed|[a-z]?ing)?\b/i],
  ["whisk", /\b(whisk|beat|whip|cream the|cream together)(?:s|es|d|[a-z]?ed|[a-z]?ing)?\b/i],
  ["pour", /\b(pour|drain|sprinkle|drizzle|spoon into|fill|grease|line)(?:s|es|d|[a-z]?ed|[a-z]?ing)?\b/i],
  ["mix", /\b(mix|stir|combine|blend|fold|toss|incorporate)(?:s|es|d|[a-z]?ed|[a-z]?ing)?\b/i],
];
export function actionFor(text) {
  let best = "counter", at = Infinity;
  for (const [name, re] of ACTIONS) { const m = re.exec(text || ""); if (m && m.index < at) { at = m.index; best = name; } }
  // "Add …" on its own only means something is going into the bowl.
  if (best === "counter" && /\badd/i.test(text || "")) best = "mix";
  return best;
}

const KINDS = [
  ["egg", /\begg/i],
  ["butter", /\b(butter|margarine|shortening|lard|ghee)\b/i],
  ["bottle", /\b(oil|vinegar|vanilla|extract|sauce|syrup|honey|molasses|wine|liquor|rum|essence)\b/i],
  ["jug", /\b(milk|cream|water|broth|stock|buttermilk|juice|yogurt|yoghurt|curd)\b/i],
  ["packet", /\b(yeast|baking powder|baking soda|soda|cream of tartar|gelatin|leavening)\b/i],
  ["sack", /\b(flour|sugar|salt|cornstarch|starch|semolina|rawa|meal|cocoa powder|powder|spice|cinnamon|nutmeg|pepper|paprika|cumin|jeera|turmeric)\b/i],
  ["block", /\b(chocolate|cocoa|cheese|tofu|paneer)\b/i],
  ["bulb", /\b(onion|garlic|shallot|leek)\b/i],
  ["carrot", /\b(carrot)\b/i],
  ["potato", /\b(potato|sweet potato|yam)\b/i],
  ["leaves", /\b(herb|thyme|rosemary|basil|parsley|cilantro|coriander|mint|kale|spinach|lettuce|leaves|celery|chilli|chili)\b/i],
  ["meat", /\b(ham|bacon|chicken|beef|pork|lamb|sausage|turkey|fish|salmon|meat)\b/i],
  ["grains", /\b(rice|beans|lentil|dal|oat|millet|barley|quinoa|corn|peas|nuts|almond|walnut|pecan|seed|raisin|flakes)\b/i],
  ["fruit", /\b(apple|berr|date|cherry|lemon|orange|lime|banana|fruit|peach|pear|plum|apricot|jam)\b/i],
];
export function kindFor(name) {
  for (const [k, re] of KINDS) if (re.test(name || "")) return k;
  return "jar";
}

/* ---------------- Drawing helpers ---------------- */

const SKIN = "#f0c9a2", SLEEVE = "#e8dcc3";
function hash(n) { const x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); }

// Draw a filled shape like a paper cut-out: drop shadow, fill, soft edge.
function cut(ctx, path, fill, { shadow = true, edge = true } = {}) {
  ctx.save();
  if (shadow) { ctx.shadowColor = "rgba(70, 48, 20, 0.28)"; ctx.shadowOffsetX = 7; ctx.shadowOffsetY = 9; ctx.shadowBlur = 4; }
  ctx.fillStyle = fill;
  ctx.beginPath(); path(ctx); ctx.fill();
  ctx.restore();
  if (edge) { ctx.save(); ctx.strokeStyle = "rgba(60, 40, 20, 0.22)"; ctx.lineWidth = 3; ctx.beginPath(); path(ctx); ctx.stroke(); ctx.restore(); }
}
const ell = (x, y, rx, ry, rot = 0) => (c) => c.ellipse(x, y, rx, ry, rot, 0, Math.PI * 2);
const rect = (x, y, w, h, r = 12) => (c) => { c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath(); };

function backdrop(ctx, q, warm = 0) {
  // Wall
  const g = ctx.createLinearGradient(0, 0, 0, 640);
  g.addColorStop(0, "#f6ecd8"); g.addColorStop(1, "#efe1c4");
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, 660);
  // Tiles (cut paper squares)
  ctx.fillStyle = "rgba(255, 255, 255, 0.35)";
  for (let y = 420; y < 650; y += 58) for (let x = (y / 58) % 2 ? 0 : 29; x < W; x += 58) ctx.fillRect(x + 3, y + 3, 52, 52);
  // Window with soft light
  cut(ctx, rect(1300, 90, 460, 300, 10), "#cfe0e4");
  ctx.fillStyle = "rgba(255, 248, 225, 0.7)"; ctx.fillRect(1318, 108, 424, 264);
  ctx.fillStyle = "#e9dcc0"; ctx.fillRect(1525, 90, 10, 300); ctx.fillRect(1300, 236, 460, 10);
  const lg = ctx.createRadialGradient(1530, 240, 30, 1530, 240, 760);
  lg.addColorStop(0, `rgba(255, 238, 200, ${0.45 + warm * 0.2})`); lg.addColorStop(1, "rgba(255, 238, 200, 0)");
  ctx.fillStyle = lg; ctx.fillRect(0, 0, W, H);
  // Plant on the sill, leaves nodding a little
  cut(ctx, rect(1340, 330, 90, 70, 8), "#c27c4e");
  for (let k = 0; k < 6; k++) cut(ctx, ell(1360 + k * 10, 300 - (k % 3) * 18, 14, 44, -0.7 + k * 0.28 + Math.sin(q * 1.3 + k) * 0.05), k % 2 ? "#7f9561" : "#6b8150", { edge: false });
  // Counter
  const wood = ctx.createLinearGradient(0, 640, 0, H);
  wood.addColorStop(0, "#caa274"); wood.addColorStop(1, "#b48b5d");
  ctx.fillStyle = wood; ctx.fillRect(0, 640, W, H - 640);
  ctx.fillStyle = "#a57d52"; ctx.fillRect(0, 640, W, 14);
  ctx.strokeStyle = "rgba(120, 85, 45, 0.18)"; ctx.lineWidth = 3;
  for (let k = 0; k < 6; k++) { ctx.beginPath(); ctx.moveTo(0, 700 + k * 64); ctx.bezierCurveTo(500, 690 + k * 64, 1300, 716 + k * 64, W, 700 + k * 64); ctx.stroke(); }
}

function hand(ctx, x, y, rot = 0, flip = 1) {
  ctx.save(); ctx.translate(x, y); ctx.rotate(rot); ctx.scale(flip, 1);
  cut(ctx, rect(-150, -30, 120, 64, 26), SLEEVE);                      // sleeve cuff
  cut(ctx, (c) => { c.moveTo(-40, -28); c.quadraticCurveTo(30, -46, 52, -10); c.quadraticCurveTo(62, 22, 28, 30); c.quadraticCurveTo(-20, 40, -42, 26); c.closePath(); }, SKIN);
  cut(ctx, ell(30, -26, 16, 10, -0.5), SKIN, { shadow: false });     // thumb
  ctx.restore();
}

function bowl(ctx, x, y, s, content = "#efe3c8") {
  cut(ctx, (c) => { c.moveTo(x - 190 * s, y); c.quadraticCurveTo(x, y + 230 * s, x + 190 * s, y); c.closePath(); }, "#f8f2e6");
  cut(ctx, ell(x, y, 190 * s, 46 * s), "#9fb184", { shadow: false });
  cut(ctx, ell(x, y + 4 * s, 170 * s, 36 * s), content, { shadow: false, edge: false });
}
function steam(ctx, x, y, q, n = 3, h = 160) {
  ctx.save(); ctx.strokeStyle = "rgba(255, 255, 255, 0.7)"; ctx.lineWidth = 10; ctx.lineCap = "round";
  for (let k = 0; k < n; k++) {
    const p = (q * 0.45 + k / n) % 1, xx = x + (k - (n - 1) / 2) * 46;
    ctx.globalAlpha = 0.85 * (1 - p);
    ctx.beginPath(); ctx.moveTo(xx, y - p * h); ctx.bezierCurveTo(xx - 26, y - 40 - p * h, xx + 26, y - 80 - p * h, xx, y - 120 - p * h); ctx.stroke();
  }
  ctx.restore();
}
function flame(ctx, x, y, q) {
  for (let k = -2; k <= 2; k++) {
    const h = 26 + hash(Math.floor(q * FPS_DRAWN) + k * 9) * 18;
    cut(ctx, (c) => { c.moveTo(x + k * 34 - 13, y); c.quadraticCurveTo(x + k * 34, y - h * 2, x + k * 34 + 13, y); c.closePath(); }, k % 2 ? "#f2a33a" : "#e7752c", { shadow: false, edge: false });
  }
}

/* ---------------- Ingredient cut-outs ---------------- */
function item(ctx, kind, x, y, s, seed) {
  ctx.save(); ctx.translate(x, y); ctx.scale(s, s);
  switch (kind) {
    case "egg":
      cut(ctx, ell(-28, 0, 34, 44, -0.2), "#f7efe0"); cut(ctx, ell(34, 8, 32, 41, 0.25), "#f2e2c6"); break;
    case "butter":
      cut(ctx, rect(-80, -20, 160, 64, 6), "#f6dc8a"); cut(ctx, rect(-90, 34, 180, 18, 6), "#d9d2c2"); break;
    case "bottle":
      cut(ctx, rect(-38, -70, 76, 130, 22), seed % 2 ? "#b9a24a" : "#7a4a2a"); cut(ctx, rect(-14, -110, 28, 46, 6), "#5b6e45"); break;
    case "jug":
      cut(ctx, (c) => { c.moveTo(-50, 60); c.lineTo(-60, -50); c.quadraticCurveTo(-70, -80, -40, -80); c.lineTo(50, -80); c.lineTo(55, 60); c.closePath(); }, "#e9eef0");
      cut(ctx, rect(-54, -30, 106, 86, 10), seed % 3 ? "#f8f6ee" : "#d8b88a", { shadow: false }); break;
    case "packet":
      cut(ctx, rect(-50, -60, 100, 120, 8), "#e3b55c"); cut(ctx, rect(-50, -60, 100, 24, 6), "#c9963f", { shadow: false }); break;
    case "sack":
      cut(ctx, (c) => { c.moveTo(-70, 70); c.lineTo(-60, -40); c.quadraticCurveTo(-30, -70, 0, -56); c.quadraticCurveTo(30, -74, 62, -40); c.lineTo(72, 70); c.closePath(); }, "#efe4cf");
      cut(ctx, ell(0, -50, 46, 14), seed % 2 ? "#ffffff" : "#f4e7c8", { shadow: false }); break;
    case "block":
      cut(ctx, rect(-80, -30, 160, 72, 6), seed % 2 ? "#6b4128" : "#f1c45b");
      ctx.strokeStyle = "rgba(0,0,0,0.15)"; ctx.lineWidth = 3; for (let k = -40; k <= 40; k += 40) { ctx.beginPath(); ctx.moveTo(k, -30); ctx.lineTo(k, 42); ctx.stroke(); } break;
    case "bulb":
      cut(ctx, ell(0, 10, 56, 52), seed % 2 ? "#c98f86" : "#f2e6d0"); cut(ctx, (c) => { c.moveTo(-8, -38); c.quadraticCurveTo(0, -80, 10, -38); c.closePath(); }, "#8a9a63", { shadow: false }); break;
    case "carrot":
      cut(ctx, (c) => { c.moveTo(-90, -14); c.quadraticCurveTo(40, -24, 96, 0); c.quadraticCurveTo(40, 24, -90, 16); c.closePath(); }, "#e8843a");
      for (let k = 0; k < 3; k++) cut(ctx, ell(-104, -6 + k * 8, 26, 8, -0.4 + k * 0.4), "#6b8150", { shadow: false }); break;
    case "potato":
      cut(ctx, ell(-20, 6, 58, 42, 0.2), "#c9a26a"); cut(ctx, ell(48, 16, 40, 32, -0.3), "#b98f5b"); break;
    case "leaves":
      for (let k = 0; k < 5; k++) cut(ctx, ell(-50 + k * 25, Math.sin(k) * 10, 22, 50, -0.9 + k * 0.45), k % 2 ? "#7f9561" : "#5f7a44"); break;
    case "meat":
      cut(ctx, ell(0, 0, 90, 52, 0.1), "#d98a83"); cut(ctx, ell(-10, -6, 60, 30, 0.1), "#e9a49b", { shadow: false }); cut(ctx, ell(48, 0, 16, 12), "#f6e6dc", { shadow: false }); break;
    case "grains":
      bowl(ctx, 0, 0, 0.42, seed % 2 ? "#e9dcc0" : "#b8865a");
      ctx.fillStyle = "rgba(90, 60, 30, 0.35)"; for (let k = 0; k < 14; k++) ctx.fillRect(-60 + hash(seed + k) * 120, -8 + hash(seed * 3 + k) * 14, 6, 4); break;
    case "fruit":
      for (let k = 0; k < 4; k++) cut(ctx, ell(-45 + k * 30, (k % 2) * 16, 30, 28), ["#c0463a", "#8d3b5d", "#e7a33c", "#a8453c"][(seed + k) % 4]); break;
    default:
      cut(ctx, rect(-46, -64, 92, 128, 16), "#e9dfcf"); cut(ctx, rect(-50, -80, 100, 26, 8), "#9fb184", { shadow: false });
  }
  ctx.restore();
}

/* ---------------- Step actions ---------------- */
function act(ctx, action, q, cx, cy) {
  const f = Math.floor(q * FPS_DRAWN);
  switch (action) {
    case "mix": case "counter": {
      bowl(ctx, cx, cy, 1);
      const a = action === "mix" ? (f % 8) / 8 * Math.PI * 2 : 0.6;
      const sx = cx + Math.cos(a) * 90, sy = cy + 4 + Math.sin(a) * 20;
      ctx.save(); ctx.strokeStyle = "rgba(150, 120, 80, 0.45)"; ctx.lineWidth = 6; ctx.beginPath(); ctx.ellipse(cx, cy + 4, 100, 22, 0, a - 1.4, a); ctx.stroke(); ctx.restore();
      cut(ctx, (c) => { c.moveTo(sx - 8, sy); c.lineTo(sx + 70, sy - 220); c.lineTo(sx + 86, sy - 214); c.lineTo(sx + 10, sy + 6); c.closePath(); }, "#b8875a");
      cut(ctx, ell(sx, sy + 4, 22, 12), "#b8875a", { shadow: false });
      hand(ctx, sx + 112, sy - 238, -1.1);
      break;
    }
    case "whisk": {
      bowl(ctx, cx, cy, 1, "#f4e3a1");
      const dx = (f % 2 ? 40 : -40);
      ctx.save(); ctx.translate(cx + dx, cy - 20); ctx.rotate(0.5);
      ctx.strokeStyle = "#c9c7c0"; ctx.lineWidth = 6;
      for (let k = -2; k <= 2; k++) { ctx.beginPath(); ctx.moveTo(0, -140); ctx.bezierCurveTo(k * 26, -60, k * 26, 20, 0, 30); ctx.stroke(); }
      cut(ctx, rect(-12, -260, 24, 130, 10), "#8a6a45");
      hand(ctx, 30, -270, -1.4);
      ctx.restore();
      for (let k = 0; k < 4; k++) cut(ctx, ell(cx - 60 + hash(f + k) * 120, cy - 20 - hash(f * 2 + k) * 40, 8, 8), "#f8edc0", { shadow: false, edge: false });
      break;
    }
    case "knead": {
      const squash = [1, 0.86, 0.74, 0.86][f % 4];
      cut(ctx, rect(cx - 330, cy + 30, 660, 40, 14), "#d9b98c");
      cut(ctx, ell(cx, cy - 10 + (1 - squash) * 60, 150 / Math.sqrt(squash), 90 * squash), "#f3e3c2");
      ctx.fillStyle = "rgba(255, 255, 255, 0.6)"; for (let k = 0; k < 10; k++) ctx.fillRect(cx - 250 + hash(k) * 500, cy + 36 + hash(k + 9) * 20, 5, 5);
      hand(ctx, cx - 40, cy - 110 + (1 - squash) * 70, 0.3, -1);
      hand(ctx, cx + 40, cy - 110 + (1 - squash) * 70, -0.3);
      break;
    }
    case "roll": {
      const off = [0, 50, 90, 50, 0, -50, -90, -50][f % 8];
      cut(ctx, rect(cx - 360, cy + 30, 720, 40, 14), "#d9b98c");
      cut(ctx, ell(cx, cy + 24, 260, 34), "#f3e3c2");
      cut(ctx, rect(cx - 220 + off, cy - 40, 440, 56, 28), "#c99a62");
      cut(ctx, rect(cx - 290 + off, cy - 28, 80, 32, 14), "#a97c4b"); cut(ctx, rect(cx + 210 + off, cy - 28, 80, 32, 14), "#a97c4b");
      hand(ctx, cx - 250 + off, cy - 30, 0.2, -1); hand(ctx, cx + 250 + off, cy - 30, -0.2);
      break;
    }
    case "chop": {
      const lift = f % 2 ? 70 : 0;
      cut(ctx, rect(cx - 300, cy - 10, 600, 90, 18), "#d6ae7a");
      for (let k = 0; k < Math.min(9, 3 + (f % 7)); k++) cut(ctx, ell(cx - 220 + k * 34, cy + 18 + (k % 2) * 10, 14, 10), k % 3 ? "#8fae5e" : "#e9a24a", { edge: false });
      ctx.save(); ctx.translate(cx + 60, cy - 30 - lift);
      cut(ctx, (c) => { c.moveTo(-170, 30); c.lineTo(60, 30); c.lineTo(60, -40); c.quadraticCurveTo(-60, -40, -170, 30); c.closePath(); }, "#dfe3e6");
      cut(ctx, rect(60, -14, 120, 36, 10), "#6d4b30");
      hand(ctx, 230, 0, -0.1);
      ctx.restore();
      break;
    }
    case "simmer": case "fry": {
      cut(ctx, rect(cx - 280, cy + 70, 560, 50, 10), "#4c4b48");
      flame(ctx, cx, cy + 70, q);
      if (action === "fry") {
        cut(ctx, ell(cx, cy + 40, 230, 46), "#3d3b39"); cut(ctx, rect(cx + 220, cy + 26, 230, 30, 14), "#2f2d2b");
        for (let k = 0; k < 6; k++) cut(ctx, ell(cx - 130 + k * 52, cy + 32 + ((f + k) % 2) * -6, 26, 14), "#c98a4e", { shadow: false });
      } else {
        cut(ctx, rect(cx - 200, cy - 110, 400, 190, 26), "#c4553f");
        cut(ctx, ell(cx, cy - 110, 200, 34), "#8f3d2e", { shadow: false });
        cut(ctx, ell(cx, cy - 106, 180, 26), "#e2b06b", { shadow: false, edge: false });
        for (let k = 0; k < 5; k++) { const p = hash(f * 7 + k); cut(ctx, ell(cx - 140 + k * 70, cy - 108 - p * 6, 9 + p * 8, 6 + p * 5), "#f3d39a", { shadow: false, edge: false }); }
        cut(ctx, rect(cx - 250, cy - 90, 52, 22, 10), "#8f3d2e"); cut(ctx, rect(cx + 198, cy - 90, 52, 22, 10), "#8f3d2e");
      }
      steam(ctx, cx, cy - 140, q);
      break;
    }
    case "bake": {
      cut(ctx, rect(cx - 300, cy - 260, 600, 380, 26), "#e8e1d4");
      for (let k = 0; k < 3; k++) cut(ctx, ell(cx - 200 + k * 70, cy - 228, 18, 18), "#6d6a64", { shadow: false });
      const glow = 0.55 + 0.15 * Math.sin(f * 0.9);
      cut(ctx, rect(cx - 230, cy - 180, 460, 250, 18), "#2f2a26", { shadow: false });
      ctx.fillStyle = `rgba(255, 170, 70, ${glow})`; ctx.fillRect(cx - 218, cy - 168, 436, 226);
      const rise = Math.min(1, q / 6);
      cut(ctx, rect(cx - 140, cy - 10, 280, 30, 6), "#6d6a64", { shadow: false });
      cut(ctx, ell(cx, cy - 12, 120, 34 + rise * 34), "#d39a55", { shadow: false });
      cut(ctx, rect(cx - 160, cy + 90, 320, 16, 8), "#a9a39a", { shadow: false });
      break;
    }
    case "rise": {
      bowl(ctx, cx, cy, 1, "#f3e3c2");
      const grow = Math.min(1, q / 8);
      cut(ctx, (c) => { c.moveTo(cx - 200, cy); c.quadraticCurveTo(cx, cy - 120 - grow * 90, cx + 200, cy); c.lineTo(cx + 210, cy + 40); c.quadraticCurveTo(cx, cy + 20, cx - 210, cy + 40); c.closePath(); }, "#e7d6b0");
      ctx.strokeStyle = "rgba(160, 120, 70, 0.4)"; ctx.lineWidth = 4;
      for (let k = -3; k <= 3; k++) { ctx.beginPath(); ctx.moveTo(cx + k * 50, cy - 50 - grow * 50 + Math.abs(k) * 18); ctx.lineTo(cx + k * 54, cy + 28); ctx.stroke(); }
      // A little clock: the hand jumps forward each drawing.
      const kx = cx - 470, ky = cy - 190;
      cut(ctx, ell(kx, ky, 80, 80), "#fbf6ea");
      ctx.strokeStyle = "#5c5a48"; ctx.lineWidth = 7; ctx.lineCap = "round";
      const ang = (f % 12) / 12 * Math.PI * 2 - Math.PI / 2;
      ctx.beginPath(); ctx.moveTo(kx, ky); ctx.lineTo(kx + Math.cos(ang) * 58, ky + Math.sin(ang) * 58); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(kx, ky); ctx.lineTo(kx + 30, ky); ctx.stroke();
      break;
    }
    case "pour": {
      bowl(ctx, cx - 60, cy + 40, 0.9);
      const tilt = 0.5 + (f % 4) * 0.08;
      ctx.save(); ctx.translate(cx + 200, cy - 230); ctx.rotate(-tilt);
      item(ctx, "jug", 0, 0, 1.3, 1);
      hand(ctx, 110, -30, 0.4);
      ctx.restore();
      ctx.strokeStyle = "rgba(245, 240, 228, 0.95)"; ctx.lineWidth = 16; ctx.lineCap = "round";
      ctx.beginPath(); ctx.moveTo(cx + 92, cy - 236); ctx.quadraticCurveTo(cx + 10, cy - 150, cx - 30, cy + 10 + (f % 2) * 6); ctx.stroke();
      break;
    }
    case "serve": {
      cut(ctx, ell(cx, cy + 40, 290, 70), "#fbf7ee");
      cut(ctx, ell(cx, cy + 34, 230, 52), "#f1ebdf", { shadow: false });
      cut(ctx, ell(cx - 40, cy + 6, 120, 52), "#d39a55");
      cut(ctx, ell(cx + 80, cy + 16, 90, 40), "#c98546");
      for (let k = 0; k < 3; k++) cut(ctx, ell(cx - 100 + k * 50, cy - 20 + (k % 2) * 8, 16, 26, 0.6), "#7f9561", { shadow: false });
      steam(ctx, cx, cy - 40, q);
      cut(ctx, rect(cx + 320, cy - 10, 26, 150, 10), "#c9c7c0");
      break;
    }
  }
}

/* ---------------- One frame ---------------- */
// plan: the scene's caption timings (ingredients pop in with their caption).
export function drawStopMotion(ctx, scene, t, plan = [], fps = FPS_DRAWN) {
  // Hold each drawing for a few video frames (8 a second; 1 a second with reduced motion).
  const f = Math.floor(t * fps);
  const q = f / fps;
  const seed = (scene.stepNumber || 0) * 13 + scene.id.length;
  backdrop(ctx, q, scene.action === "bake" ? 1 : 0);
  ctx.save();
  // Hand-made wobble: the whole set shifts a pixel or two between drawings.
  ctx.translate((hash(f + seed) - 0.5) * 4, (hash(f * 3 + seed) - 0.5) * 4);
  const big = (fn, x, y, s) => { ctx.save(); ctx.translate(x, y); ctx.scale(s, s); fn(); ctx.restore(); };
  if (scene.kind === "ingredients") {
    const items = scene.items || plan.filter((c) => c.kind === "ingredient").map((c) => kindFor(c.text.replace(/^[\d\s\/½¼¾⅓⅔.,-]+/, "")));
    const shown = plan.filter((c) => c.kind === "ingredient");
    const cols = Math.min(3, Math.max(1, items.length));
    items.forEach((kind, i) => {
      const cap = shown[i];
      if (cap && t < cap.from) return;
      const age = cap ? t - cap.from : 9;
      const pop = age < 0.25 ? 0.6 : age < 0.5 ? 1.12 : 1; // stop-motion "pop" on arrival
      const x = 1110 + (i % cols) * 280 + (Math.floor(i / cols) % 2) * 130;
      const y = 700 + Math.floor(i / cols) * 210 - (i % cols) * 14;
      item(ctx, kind, x, y, pop * 1.45, i + seed);
    });
  } else if (scene.kind === "intro") {
    bowl(ctx, 560, 880, 0.9);
    cut(ctx, rect(1380, 840, 220, 140, 14), "#e6dcc6");
    cut(ctx, rect(1380, 886, 220, 18, 4), "#9fb184", { shadow: false });
    item(ctx, "sack", 1700, 900, 1.2, seed); item(ctx, "egg", 300, 930, 1.1, seed);
  } else if (scene.kind === "notes") {
    big(() => act(ctx, "serve", q, 0, 0), 1240, 560, 1.3);
  } else if (scene.kind === "closing") {
    big(() => act(ctx, "serve", q, 0, 0), 960, 860, 1.05);
  } else {
    big(() => act(ctx, scene.action || actionFor(plan.map((c) => c.text).join(" ")), q, 0, 0), 1240, 520, 1.3);
  }
  ctx.restore();
}
