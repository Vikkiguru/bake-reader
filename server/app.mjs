// HTTP API for recipe videos. No dependencies; Node 18+.
// The provider API key stays here, on the server. The browser only ever sees
// a family access code and finished picture clips.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Jobs } from "./jobs.mjs";

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json", ".json": "application/json", ".md": "text/markdown; charset=utf-8" };
const STATIC_ALLOW = /^\/(?:$|index\.html|[\w-]+\.(?:js|css|svg|png|webmanifest)|vendor\/[\w.-]+\.(?:mjs|js))$/;

export async function createApp(env, provider, { log = console.log } = {}) {
  const code = env.FAMILY_ACCESS_CODE || "";
  const origins = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const appDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const limits = {
    costPerSecondUSD: num(env.VIDEO_COST_PER_SECOND_USD),
    perVideoUSD: num(env.MAX_SPEND_PER_VIDEO_USD),
    monthlyUSD: num(env.MONTHLY_SPEND_LIMIT_USD),
    maxScenes: num(env.MAX_SCENES_PER_VIDEO) || 40,
  };
  const jobs = provider ? new Jobs({ provider, dataDir: path.resolve(env.DATA_DIR || path.join(appDir, "server", "data")), limits, log, pollMs: num(env.JOB_POLL_MS) || undefined }) : null;
  await jobs?.init();
  const failures = new Map(); // ip -> { n, until } (slows down code guessing)

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const origin = req.headers.origin;
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (origin && origins.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Headers", "content-type, x-family-code");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader("Access-Control-Max-Age", "600");
    }
    if (req.method === "OPTIONS") return end(res, 204);

    if (!url.pathname.startsWith("/api/")) {
      if (env.SERVE_APP !== "1" || req.method !== "GET" || !STATIC_ALLOW.test(url.pathname)) return json(res, 404, { error: "Not found." });
      const file = path.join(appDir, url.pathname === "/" ? "index.html" : url.pathname);
      return fs.createReadStream(file).on("error", () => json(res, 404, { error: "Not found." }))
        .once("open", () => res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream", "cache-control": "no-cache" })).pipe(res);
    }
    res.setHeader("Cache-Control", "no-store");
    if (url.pathname === "/api/health") return json(res, 200, { ok: true });

    // Everything else needs the family access code.
    if (!code) return json(res, 503, { error: "The server has no FAMILY_ACCESS_CODE set, so video features are off." });
    const ip = req.socket.remoteAddress || "";
    const f = failures.get(ip);
    if (f && f.until > Date.now()) return json(res, 429, { error: "Too many wrong codes. Wait a few minutes." });
    if (!safeEqual(String(req.headers["x-family-code"] || ""), code)) {
      const n = (f?.n || 0) + 1;
      failures.set(ip, { n, until: n >= 5 ? Date.now() + 10 * 60_000 : 0 });
      return json(res, 401, { error: "That family access code isn't right." });
    }
    failures.delete(ip);

    try {
      if (url.pathname === "/api/config" && req.method === "GET") {
        if (!provider) return json(res, 200, { configured: false, reason: "No video provider is set up on the server (VIDEO_PROVIDER and its API key)." });
        return json(res, 200, {
          configured: true,
          provider: { id: provider.id, name: provider.name, model: provider.model, resolution: provider.resolution, aspectRatio: provider.aspectRatio, clipSeconds: provider.clipSeconds, fps: provider.fps, audio: provider.audio, canCancel: provider.canCancel },
          pricing: { costPerSecondUSD: limits.costPerSecondUSD, note: limits.costPerSecondUSD ? "Estimate from the price per second set on your server. Check your provider's current pricing." : "No price is configured on the server, so the cost can't be estimated. Check your provider's pricing page." },
          limits: { perVideoUSD: limits.perVideoUSD, monthlyUSD: limits.monthlyUSD, spentThisMonthUSD: jobs.monthSpent(), maxScenes: limits.maxScenes },
        });
      }
      if (!provider) return json(res, 503, { error: "No video provider is set up on the server." });
      const m = url.pathname.match(/^\/api\/jobs(?:\/([\w-]{36}))?(?:\/clips\/([\w-]{1,40}))?$/);
      if (!m) return json(res, 404, { error: "Not found." });
      const [, id, sceneId] = m;
      if (!id && req.method === "POST") {
        if (url.searchParams.has("estimate")) {
          const body = await readJson(req);
          const bad = jobs.validate(body);
          return bad ? json(res, 400, { error: bad }) : json(res, 200, { estimate: jobs.estimate(body.scenes.length) });
        }
        const r = await jobs.create(await readJson(req));
        return r.error ? json(res, r.status, r) : json(res, 201, r.job);
      }
      const job = id && jobs.get(id);
      if (!job) return json(res, 404, { error: "That job isn't on the server (it may have finished and been cleared)." });
      if (sceneId && req.method === "GET") {
        const s = job.scenes.find((x) => x.id === sceneId);
        const file = s && jobs.clipPath(job, s);
        if (!file) return json(res, 404, { error: "That clip isn't ready." });
        res.writeHead(200, { "content-type": file.endsWith(".webm") ? "video/webm" : "video/mp4" });
        return fs.createReadStream(file).pipe(res);
      }
      if (req.method === "GET") return json(res, 200, jobs.view(job));
      if (req.method === "DELETE") {
        if (url.searchParams.get("mode") === "cancel") return json(res, 200, await jobs.cancel(id));
        await jobs.remove(id);
        return end(res, 204);
      }
      return json(res, 405, { error: "Method not allowed." });
    } catch (e) {
      log("error:", e.message);
      return json(res, e.status || 500, { error: e.status ? e.message : "Something went wrong on the server." });
    }
  });
  return { server, jobs };
}

function num(v) { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; }
function end(res, status) { res.writeHead(status); res.end(); }
function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}
function safeEqual(a, b) {
  const x = crypto.createHash("sha256").update(a).digest(), y = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(x, y);
}
async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 512 * 1024) throw Object.assign(new Error("Request too large."), { status: 413 });
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "null"); }
  catch { throw Object.assign(new Error("Request isn't valid JSON."), { status: 400 }); }
}
