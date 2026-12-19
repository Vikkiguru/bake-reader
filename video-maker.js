import { drawStopMotion, actionFor, kindFor } from "./stopmotion.js";
// Recipe → storyboard → finished video.
//
// The storyboard is built only from the person-confirmed recipe record. A video
// provider (via the family's own server) may supply picture-only clips; every word,
// quantity, temperature and time on screen is drawn here from the confirmed record
// with normal fonts, never by the generative model.

export const STORYBOARD_VERSION = 1;

export const STYLE_GUIDE = [
  "Original hand-drawn 2D animation for a calm home-cooking film.",
  "Soft watercolour and gouache textures, warm natural window light, gentle morning palette of cream, sage green, soft amber and warm wood.",
  "One consistent cosy home kitchen: pale wooden counter, cream tiles, a window with plants, simple ceramic bowls, a well-used wooden spoon, enamel pots.",
  "Only a pair of calm, careful hands is shown (no faces), same sleeves (rolled oatmeal-coloured cotton) in every shot.",
  "Slow, restrained camera: still or very gentle push-in; no fast cuts, no shaking, no zoom bursts.",
  "Appetising, realistic food detail; quiet, unhurried pacing.",
  "Absolutely no text, letters, numbers, labels, logos, captions or watermarks anywhere in the picture.",
].join(" ");

const NEGATIVE = "text, letters, words, numbers, captions, subtitles, labels, logos, watermark, signature, faces, fast motion, cluttered background";

const READ_CPS = 14;          // reading speed used for caption timing (characters per second)
const MIN_CAPTION = 3.5;      // seconds
const MAX_CAPTION_CHARS = 120;

export function chunkText(text) {
  const t = String(text).replace(/\s+/g, " ").trim();
  if (!t) return [];
  const sentences = t.match(/[^.!?;]+(?:[.!?;]+|$)\s*/g) || [t];
  const out = [];
  let cur = "";
  const push = () => { if (cur.trim()) out.push(cur.trim()); cur = ""; };
  for (const s of sentences) {
    if ((cur + s).length <= MAX_CAPTION_CHARS) { cur += s; continue; }
    push();
    if (s.length <= MAX_CAPTION_CHARS) { cur = s; continue; }
    // A very long sentence: split at commas, then at spaces.
    let part = "";
    for (const w of s.split(/(?<=,)\s+|\s+/)) {
      if ((part + " " + w).trim().length > MAX_CAPTION_CHARS && part) { out.push(part.trim()); part = w; }
      else part = (part + " " + w).trim();
    }
    cur = part + " ";
  }
  push();
  return out;
}
const capSeconds = (t) => Math.max(MIN_CAPTION, t.length / READ_CPS);
export const ingredientLine = (i) => [i.quantity, i.name].filter(Boolean).join("  ") + (i.preparation ? ", " + i.preparation : "");

// rec: the confirmed recipe (current version). book: { title }.
export function buildStoryboard(rec, book, { clipSeconds = 8 } = {}) {
  const scenes = [];
  const add = (s) => scenes.push({ id: "sc" + (scenes.length + 1), stepIds: [], ingredientIds: [], ...s });
  const pages = rec.sourcePages.join(", ");

  const introCaps = [{ text: rec.title, kind: "title" }];
  if (rec.yield) introCaps.push({ text: rec.yield, kind: "meta" });
  for (const k of ["prepTime", "cookTime", "totalTime"]) if (rec[k]) introCaps.push({ text: rec[k], kind: "meta" });
  introCaps.push({ text: `From ${book.title}, page ${pages}`, kind: "meta" });
  add({ kind: "intro", chapter: "Introduction", captions: introCaps, seconds: Math.max(6, clipSeconds),
    prompt: `${STYLE_GUIDE} Opening shot: a quiet kitchen in soft morning light, ready for cooking. A clean counter, a bowl and a folded linen towel.` });

  const ings = rec.ingredients.filter((i) => !i.group || i.name);
  for (let k = 0; k < ings.length; ) {
    // Up to 5 ingredients per card; a group heading starts a new card.
    const card = [];
    while (k < ings.length && card.length < 5 && !(card.length && ings[k].group)) card.push(ings[k++]);
    const items = card.filter((i) => !i.group);
    const caps = card.map((i) => ({ text: i.group ? i.name : ingredientLine(i), kind: i.group ? "group" : "ingredient", ref: i.id }));
    const secs = Math.max(clipSeconds, caps.reduce((n, c) => n + 1.6 + c.text.length / 24, 2));
    add({ kind: "ingredients", chapter: scenes.some((s) => s.kind === "ingredients") ? null : "Ingredients", captions: caps,
      ingredientIds: items.map((i) => i.id), items: items.map((i) => kindFor(i.name)), seconds: Math.round(secs * 10) / 10,
      prompt: `${STYLE_GUIDE} Calm overhead shot of ingredients set out in simple bowls on the wooden counter: ${items.map((i) => i.name).join("; ")}.` });
  }

  rec.steps.forEach((s, idx) => {
    const chunks = chunkText(s.text);
    const caps = chunks.map((text, j) => ({ text, kind: "step", ref: s.id, part: j }));
    if (s.heading) caps.unshift({ text: s.heading, kind: "heading", ref: s.id });
    const secs = Math.max(clipSeconds, caps.reduce((n, c) => n + capSeconds(c.text), 0));
    add({ kind: "step", chapter: `Step ${idx + 1}` + (s.heading ? ` · ${s.heading}` : ""), captions: caps, stepIds: [s.id], stepNumber: idx + 1,
      action: actionFor((s.heading || "") + " " + s.text), seconds: Math.round(secs * 10) / 10,
      prompt: `${STYLE_GUIDE} Close view of careful hands doing this cooking step in the kitchen: ${s.heading ? s.heading + ". " : ""}${s.text}` });
  });

  if (rec.notes.length) {
    const caps = rec.notes.flatMap((n) => chunkText(n.text).map((text) => ({ text, kind: "note", ref: n.id })));
    add({ kind: "notes", chapter: "Notes from the book", captions: caps, seconds: Math.max(clipSeconds, caps.reduce((n, c) => n + capSeconds(c.text), 0)),
      prompt: `${STYLE_GUIDE} The finished dish resting on the counter in warm light, steam rising gently.` });
  }
  add({ kind: "closing", chapter: "Serve", captions: [{ text: rec.title, kind: "title" }, { text: "Made for your kitchen", kind: "meta" }], seconds: Math.max(6, clipSeconds),
    prompt: `${STYLE_GUIDE} The finished dish served simply on a plate by the window, calm and inviting.` });

  return { version: STORYBOARD_VERSION, recipeId: rec.id, title: rec.title, style: STYLE_GUIDE, negative: NEGATIVE, scenes,
    estimatedSeconds: Math.round(scenes.reduce((n, s) => n + s.seconds, 0)) };
}

// Checks that nothing from the confirmed recipe is missing from the storyboard.
export function auditStoryboard(rec, sb) {
  const problems = [];
  const stepIds = new Set(sb.scenes.flatMap((s) => s.stepIds));
  for (const s of rec.steps) if (!stepIds.has(s.id)) problems.push(`Step ${s.number} has no scene.`);
  const ingIds = new Set(sb.scenes.flatMap((s) => s.ingredientIds));
  for (const i of rec.ingredients) if (!i.group && !ingIds.has(i.id)) problems.push(`Ingredient “${i.name}” has no scene.`);
  const sq = (t) => String(t).replace(/\s+/g, " ").trim();
  for (const s of rec.steps) {
    const shown = sb.scenes.flatMap((sc) => sc.captions).filter((c) => c.kind === "step" && c.ref === s.id).map((c) => c.text).join(" ");
    if (sq(shown) !== sq(s.text)) problems.push(`Step ${s.number}'s captions don't match its text exactly.`);
  }
  for (const i of rec.ingredients) {
    if (i.group) continue;
    const c = sb.scenes.flatMap((sc) => sc.captions).find((c) => c.ref === i.id);
    if (!c || c.text !== ingredientLine(i)) problems.push(`Ingredient “${i.name}” caption doesn't match.`);
  }
  for (const n of rec.notes) {
    const shown = sb.scenes.flatMap((sc) => sc.captions).filter((c) => c.ref === n.id).map((c) => c.text).join(" ");
    if (sq(shown) !== sq(n.text)) problems.push("A recipe note is missing from the captions.");
  }
  return problems;
}

/* ---------------- Compositor (runs in the browser) ---------------- */

const W = 1920, H = 1080;
const FPS = 24;
const pickMime = () => ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm", "video/mp4;codecs=avc1,mp4a.40.2", "video/mp4"]
  .find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || "";

export function canComposite() {
  const c = document.createElement("canvas");
  return !!(c.captureStream && window.MediaRecorder && pickMime());
}

// clips: Map(sceneId -> Blob) of picture clips from the provider; missing = drawn illustration.
// Returns { blob, mime, chapters, cues, width, height, poster }.
export async function composite(sb, { clips = new Map(), preview = false, onProgress, signal } = {}) {
  const mime = pickMime();
  if (!mime) throw new Error("This browser can't record video. Try Chrome, Edge, Firefox or Safari 16.4 or newer.");
  const canvas = Object.assign(document.createElement("canvas"), { width: W, height: H });
  const ctx = canvas.getContext("2d");
  const stream = canvas.captureStream(FPS);
  let audio = null, audioDest = null;
  if (clips.size) {
    try {
      audio = new AudioContext();
      audioDest = audio.createMediaStreamDestination();
      // A silent source keeps the audio track continuous between clips.
      const g = audio.createGain(); g.gain.value = 0; const o = audio.createOscillator(); o.connect(g).connect(audioDest); o.start();
      for (const t of audioDest.stream.getAudioTracks()) stream.addTrack(t);
    } catch { audio = null; }
  }
  // Calm footage compresses well; keep files phone-friendly (about 20–45 MB per minute).
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: preview ? 2_500_000 : 6_000_000 });
  const parts = [];
  rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
  const stopped = new Promise((r) => (rec.onstop = r));

  // Recorded time excludes pauses (the tab going to the background pauses recording).
  let recMs = 0, lastTick = 0, paused = false;
  const now = () => recMs + (paused || !lastTick ? 0 : performance.now() - lastTick);
  const pause = () => { if (paused) return; recMs = now(); paused = true; if (rec.state === "recording") rec.pause(); };
  const resume = () => { if (!paused) return; paused = false; lastTick = performance.now(); if (rec.state === "paused") rec.resume(); };
  const onVis = () => (document.hidden ? pause() : resume());
  document.addEventListener("visibilitychange", onVis);

  const chapters = [], cues = [];
  let poster = null, posterPending = false;
  const total = sb.scenes.reduce((n, s) => n + s.seconds, 0);
  let done = 0;
  rec.start(1000);
  lastTick = performance.now();
  try {
    for (const scene of sb.scenes) {
      if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
      const clipBlob = clips.get(scene.id);
      let video = null, url = null, srcNode = null;
      if (clipBlob) {
        url = URL.createObjectURL(clipBlob);
        video = Object.assign(document.createElement("video"), { src: url, muted: !audio, playsInline: true, loop: true, preload: "auto" });
        await new Promise((res, rej) => { video.onloadeddata = res; video.onerror = () => rej(new Error("A video clip from the provider couldn't be read.")); });
        if (audio) { srcNode = audio.createMediaElementSource(video); srcNode.connect(audioDest); }
        await video.play().catch(() => {});
      }
      const start = now() / 1000;
      const plan = captionPlan(scene);
      await new Promise((resolve, reject) => {
        const step = () => {
          if (signal?.aborted) return reject(new DOMException("Cancelled", "AbortError"));
          const t = now() / 1000 - start;
          if (paused) { video?.pause(); return setTimeout(step, 200); }
          if (video && video.paused) video.play().catch(() => {});
          drawScene(ctx, scene, t, video, plan, { preview, sb });
          // Poster: the title card at full strength, halfway through the opening scene.
          if (!poster && !posterPending && scene.kind === "intro" && t >= scene.seconds / 2) {
            posterPending = true;
            canvas.toBlob((b) => { poster = b; }, "image/jpeg", 0.86);
          }
          onProgress?.(Math.min(1, (done + Math.min(t, scene.seconds)) / total));
          if (t >= scene.seconds) return resolve();
          requestAnimationFrame(step);
        };
        step();
      });
      const end = now() / 1000;
      if (scene.chapter) chapters.push({ title: scene.chapter, start, sceneId: scene.id });
      for (const c of plan) cues.push({ start: start + c.from, end: Math.min(end, start + c.to), text: c.text, kind: c.kind, ref: c.ref || null, sceneId: scene.id });
      scene.actual = { start, end };
      if (video) { video.pause(); srcNode?.disconnect(); video.removeAttribute("src"); video.load(); }
      if (url) URL.revokeObjectURL(url);
      done += scene.seconds;
    }
  } finally {
    document.removeEventListener("visibilitychange", onVis);
    if (rec.state !== "inactive") rec.stop();
    await stopped;
    stream.getTracks().forEach((t) => t.stop());
    audio?.close();
  }
  const endTime = now() / 1000;
  chapters.forEach((c, i) => (c.end = i + 1 < chapters.length ? chapters[i + 1].start : endTime));
  const blob = new Blob(parts, { type: mime.split(";")[0] });
  return { blob, mime: mime.split(";")[0], chapters, cues, width: W, height: H, poster, recordedSeconds: endTime };
}

// When each caption appears inside a scene.
function captionPlan(scene) {
  if (scene.kind === "intro" || scene.kind === "closing") return scene.captions.map((c) => ({ ...c, from: 0, to: scene.seconds }));
  if (scene.kind === "ingredients") {
    // Ingredients appear one after another and stay on the card.
    const step = Math.max(1.2, (scene.seconds - 2) / Math.max(1, scene.captions.length));
    return scene.captions.map((c, i) => ({ ...c, from: i * step * 0.6, to: scene.seconds }));
  }
  const heads = scene.captions.filter((c) => c.kind === "heading");
  const body = scene.captions.filter((c) => c.kind !== "heading");
  const need = body.reduce((n, c) => n + capSeconds(c.text), 0);
  const k = scene.seconds / Math.max(need, 0.001);
  let t = 0;
  const out = heads.map((c) => ({ ...c, from: 0, to: scene.seconds }));
  for (const c of body) { const d = capSeconds(c.text) * k; out.push({ ...c, from: t, to: t + d }); t += d; }
  return out;
}

const SERIF = '"Iowan Old Style", "Palatino Linotype", Palatino, Georgia, "Times New Roman", serif';
const SANS = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

function wrap(ctx, text, maxW) {
  const words = String(text).split(/\s+/);
  const lines = [];
  let cur = "";
  for (const w of words) {
    const t = cur ? cur + " " + w : w;
    if (ctx.measureText(t).width > maxW && cur) { lines.push(cur); cur = w; } else cur = t;
  }
  if (cur) lines.push(cur);
  return lines;
}
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
const ease = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));

function drawScene(ctx, scene, t, video, plan, { preview, label, motionFps }) {
  if (video && video.readyState >= 2) {
    // Cover the frame; a very slow push-in keeps still shots alive.
    const vw = video.videoWidth || W, vh = video.videoHeight || H;
    const s = Math.max(W / vw, H / vh) * (1 + 0.02 * Math.min(1, t / scene.seconds));
    ctx.drawImage(video, (W - vw * s) / 2, (H - vh * s) / 2, vw * s, vh * s);
  } else drawStopMotion(ctx, scene, t, plan, motionFps);

  const fadeIn = ease(t / 0.8), fadeOut = ease((scene.seconds - t) / 0.8);
  const a = Math.min(fadeIn, fadeOut);
  ctx.save();
  if (scene.kind === "intro" || scene.kind === "closing") {
    ctx.fillStyle = `rgba(250, 245, 234, ${0.82 * a})`;
    roundRect(ctx, 360, 300, 1200, 480, 36); ctx.fill();
    ctx.globalAlpha = a;
    ctx.fillStyle = "#2b2a24"; ctx.textAlign = "center";
    let y = 430;
    for (const c of plan) {
      if (c.kind === "title") {
        ctx.font = `600 76px ${SERIF}`;
        for (const l of wrap(ctx, c.text, 1080)) { ctx.fillText(l, W / 2, y); y += 86; }
        y += 10;
      } else {
        ctx.font = `400 36px ${SERIF}`; ctx.fillStyle = "#5c5a48";
        for (const l of wrap(ctx, c.text, 1080)) { ctx.fillText(l, W / 2, y); y += 48; }
      }
    }
  } else if (scene.kind === "ingredients") {
    const shown = plan.filter((c) => t >= c.from);
    ctx.font = `500 44px ${SERIF}`;
    const rows = shown.map((c) => ({ c, lines: wrap(ctx, c.text, 640) }));
    const h = 120 + rows.reduce((n, r) => n + r.lines.length * 54 + 18, 0);
    ctx.fillStyle = `rgba(250, 245, 234, ${0.9 * a})`;
    roundRect(ctx, 96, 120, 760, Math.max(200, h), 30); ctx.fill();
    ctx.globalAlpha = a;
    ctx.fillStyle = "#6b7b4f"; ctx.font = `600 30px ${SANS}`; ctx.fillText("INGREDIENTS", 146, 190);
    let y = 260;
    for (const r of rows) {
      const appear = ease((t - r.c.from) / 0.6);
      ctx.globalAlpha = a * appear;
      ctx.fillStyle = r.c.kind === "group" ? "#6b7b4f" : "#2b2a24";
      ctx.font = r.c.kind === "group" ? `600 40px ${SERIF}` : `500 44px ${SERIF}`;
      for (const l of r.lines) { ctx.fillText(l, 146, y); y += 54; }
      y += 18;
    }
  } else {
    const head = plan.find((c) => c.kind === "heading");
    const cur = plan.find((c) => c.kind !== "heading" && t >= c.from && t < c.to) || plan.filter((c) => c.kind !== "heading").at(-1);
    if (scene.stepNumber || head) {
      ctx.globalAlpha = a;
      ctx.fillStyle = "rgba(250, 245, 234, 0.9)"; roundRect(ctx, 96, 80, 760, 84, 24); ctx.fill();
      ctx.fillStyle = "#6b7b4f"; ctx.font = `600 38px ${SANS}`;
      ctx.fillText([scene.stepNumber ? `Step ${scene.stepNumber}` : scene.kind === "notes" ? "Notes" : "", head?.text].filter(Boolean).join(" · ").slice(0, 44), 132, 136);
    }
    if (cur) {
      const ca = Math.min(a, ease((t - cur.from) / 0.4), ease((cur.to - t) / 0.4) || (cur === plan.at(-1) ? 1 : 0));
      ctx.font = `500 50px ${SERIF}`;
      const lines = wrap(ctx, cur.text, 1560);
      const bh = 60 + lines.length * 64;
      ctx.globalAlpha = Math.max(ca, 0.001);
      ctx.fillStyle = "rgba(32, 31, 26, 0.72)"; roundRect(ctx, 150, H - 90 - bh, W - 300, bh, 28); ctx.fill();
      ctx.fillStyle = "#fbf7ee"; ctx.textAlign = "center";
      lines.forEach((l, i) => ctx.fillText(l, W / 2, H - 90 - bh + 76 + i * 64));
    }
  }
  ctx.restore();
  if (preview) {
    ctx.save();
    const text = label || "STOP-MOTION PREVIEW · drawn on this device, not an AI video";
    ctx.font = `600 28px ${SANS}`;
    ctx.fillStyle = "rgba(255, 250, 238, 0.92)"; roundRect(ctx, 40, 1000, ctx.measureText(text).width + 48, 56, 16); ctx.fill();
    ctx.fillStyle = "#8a4b12";
    ctx.fillText(text, 64, 1038);
    ctx.restore();
  }
}

/* ---------------- Quality review of a finished render ---------------- */

export async function reviewRender(rec, sb, out) {
  const checks = [];
  const ok = (name, pass, detail = "") => checks.push({ name, ok: !!pass, detail });
  const problems = auditStoryboard(rec, sb);
  ok("Every confirmed ingredient and step has a scene, and captions match the confirmed text exactly", !problems.length, problems.join(" "));
  ok("Every scene was rendered", sb.scenes.every((s) => s.actual && s.actual.end > s.actual.start));
  const mono = out.chapters.every((c, i) => c.end > c.start && (i === 0 || c.start >= out.chapters[i - 1].start));
  ok("Chapters use the recorded times and are in order", mono && out.chapters.length > 0);
  const stepCues = new Set(out.cues.filter((c) => c.kind === "step").map((c) => c.ref));
  ok("Every step appears in the captions file", rec.steps.every((s) => stepCues.has(s.id)));
  // Does the file actually play?
  const meta = await probe(out.blob);
  ok("The video file opens and has a picture", meta.ok && meta.width > 0, meta.error || `${meta.width}×${meta.height}`);
  const dur = meta.duration;
  ok("The video's length matches the recording", meta.ok && Math.abs(dur - out.recordedSeconds) < Math.max(2, out.recordedSeconds * 0.04), `${dur?.toFixed?.(1)} s recorded ${out.recordedSeconds.toFixed(1)} s`);
  return { passed: checks.every((c) => c.ok), checks, duration: dur, width: meta.width, height: meta.height };
}

export function probe(blob) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const v = Object.assign(document.createElement("video"), { muted: true, preload: "metadata", src: url });
    const done = (r) => { URL.revokeObjectURL(url); v.removeAttribute("src"); v.load(); resolve(r); };
    const timer = setTimeout(() => done({ ok: false, error: "timed out reading the file" }), 20000);
    v.onerror = () => { clearTimeout(timer); done({ ok: false, error: "the browser couldn't decode the file" }); };
    v.onloadedmetadata = () => {
      const finish = () => { clearTimeout(timer); done({ ok: true, duration: v.duration, width: v.videoWidth, height: v.videoHeight }); };
      if (Number.isFinite(v.duration)) return finish();
      // Recorded WebM files often lack a duration until the end is seeked.
      v.ontimeupdate = () => { if (Number.isFinite(v.duration)) { v.ontimeupdate = null; finish(); } };
      v.currentTime = 1e7;
    };
  });
}

export function toVtt(cues) {
  const ts = (s) => {
    const ms = Math.max(0, Math.round(s * 1000));
    const h = Math.floor(ms / 3.6e6), m = Math.floor((ms % 3.6e6) / 6e4), sec = Math.floor((ms % 6e4) / 1000);
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
  };
  return "WEBVTT\n\n" + cues.filter((c) => c.end > c.start).map((c, i) => `${i + 1}\n${ts(c.start)} --> ${ts(c.end)}\n${c.text.replace(/-->/g, "→")}\n`).join("\n");
}

/* ---------------- Live stop-motion preview (plays instantly, nothing recorded) ---------------- */
// Every frame is drawn from the time alone, so seeking is exact and nothing is stored.
export function livePreview(sb, canvas, { label, reducedMotion = false } = {}) {
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d");
  let at = 0;
  const scenes = sb.scenes.map((sc) => { const s = { scene: sc, start: at, plan: captionPlan(sc) }; at += sc.seconds; return s; });
  const duration = at;
  const chapters = scenes.filter((s) => s.scene.chapter).map((s) => ({ title: s.scene.chapter, start: s.start }));
  chapters.forEach((c, i) => (c.end = i + 1 < chapters.length ? chapters[i + 1].start : duration));
  const cues = scenes.flatMap((s) => s.plan.map((c) => ({ start: s.start + c.from, end: s.start + Math.min(s.scene.seconds, c.to), text: c.text, kind: c.kind })));
  let t = 0, playing = false, raf = 0, last = 0, rate = 1;
  const listeners = new Set();
  const draw = () => {
    const s = scenes.findLast((x) => x.start <= t) || scenes[0];
    drawScene(ctx, s.scene, Math.min(t - s.start, s.scene.seconds - 0.001), null, s.plan, { preview: true, label, motionFps: reducedMotion ? 1 : undefined });
    listeners.forEach((f) => f(t, playing));
  };
  const tick = (now) => {
    if (!playing) return;
    t = Math.min(duration, t + ((now - last) / 1000) * rate); last = now;
    draw();
    if (t >= duration) { playing = false; draw(); return; }
    raf = requestAnimationFrame(tick);
  };
  const ctl = {
    duration, chapters, cues,
    get time() { return t; }, get playing() { return playing; },
    play() { if (playing) return; if (t >= duration) t = 0; playing = true; last = performance.now(); raf = requestAnimationFrame(tick); listeners.forEach((f) => f(t, playing)); },
    pause() { playing = false; cancelAnimationFrame(raf); draw(); },
    seek(x) { t = Math.max(0, Math.min(duration, x)); draw(); },
    setRate(r) { rate = r; },
    onUpdate(f) { listeners.add(f); },
    destroy() { playing = false; cancelAnimationFrame(raf); listeners.clear(); },
  };
  draw();
  return ctl;
}
