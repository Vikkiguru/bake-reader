import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.mjs";

// A stub provider: finishes each clip on the first poll. No network, no cost.
function stubProvider({ fail = false } = {}) {
  let n = 0;
  return {
    id: "stub", name: "Stub", model: "stub-1", resolution: "1080p", aspectRatio: "16:9", clipSeconds: 8, fps: "24", audio: "none", canCancel: false,
    started: 0,
    async start() { this.started++; return { op: "op" + ++n }; },
    async poll(op) { return fail && op === "op2" ? { state: "failed", error: "declined" } : { state: "done", uri: "https://example/" + op }; },
    async download() { return new Response(new Uint8Array(4000), { headers: { "content-type": "video/mp4" } }); },
  };
}

const servers = [];
after(async () => { for (const s of servers) s.server.close(); });

async function start(env, provider) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "br-"));
  const app = await createApp({ FAMILY_ACCESS_CODE: "secret-code", DATA_DIR: dir, JOB_POLL_MS: "50", ALLOWED_ORIGINS: "https://family.example", ...env }, provider, { log: () => {} });
  await new Promise((r) => app.server.listen(0, r));
  servers.push(app);
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = (p, opts = {}) => fetch(base + p, { ...opts, headers: { "content-type": "application/json", "x-family-code": "secret-code", ...(opts.headers || {}) } });
  return { ...app, base, call };
}
const body = (n = 2, extra = {}) => JSON.stringify({ recipeId: "fp|rabc123", scenes: Array.from({ length: n }, (_, i) => ({ id: "sc" + (i + 1), prompt: "A calm kitchen scene number " + i })), negative: "text", ...extra });

test("health is public; everything else needs the family code", async () => {
  const s = await start({}, stubProvider());
  assert.equal((await fetch(s.base + "/api/health")).status, 200);
  assert.equal((await fetch(s.base + "/api/config")).status, 401);
  assert.equal((await s.call("/api/config", { headers: { "x-family-code": "wrong" } })).status, 401);
  const cfg = await (await s.call("/api/config")).json();
  assert.equal(cfg.configured, true);
  assert.equal(JSON.stringify(cfg).includes("KEY"), false);
});

test("no provider: config says so, jobs are refused", async () => {
  const s = await start({}, null);
  assert.equal((await (await s.call("/api/config")).json()).configured, false);
  assert.equal((await s.call("/api/jobs", { method: "POST", body: body() })).status, 503);
});

test("CORS only for allowed origins", async () => {
  const s = await start({}, stubProvider());
  const ok = await fetch(s.base + "/api/health", { headers: { origin: "https://family.example" } });
  assert.equal(ok.headers.get("access-control-allow-origin"), "https://family.example");
  const no = await fetch(s.base + "/api/health", { headers: { origin: "https://evil.example" } });
  assert.equal(no.headers.get("access-control-allow-origin"), null);
});

test("unknown cost must be explicitly accepted; validation rejects bad input", async () => {
  const s = await start({}, stubProvider());
  assert.equal((await s.call("/api/jobs", { method: "POST", body: body() })).status, 402);
  assert.equal((await s.call("/api/jobs", { method: "POST", body: JSON.stringify({ recipeId: "x", scenes: [] }) })).status, 400);
  assert.equal((await s.call("/api/jobs", { method: "POST", body: "{nope" })).status, 400);
});

test("cost estimate, confirmation and per-video limit", async () => {
  const s = await start({ VIDEO_COST_PER_SECOND_USD: "0.5", MAX_SPEND_PER_VIDEO_USD: "10" }, stubProvider());
  const est = await (await s.call("/api/jobs?estimate", { method: "POST", body: body(2) })).json();
  assert.deepEqual(est.estimate, { clips: 2, seconds: 16, costUSD: 8 });
  assert.equal((await s.call("/api/jobs", { method: "POST", body: body(2, { acceptCostUSD: 5 }) })).status, 402);
  assert.equal((await s.call("/api/jobs", { method: "POST", body: body(3, { acceptCostUSD: 12 }) })).status, 402); // over limit
});

test("a job runs, clips download, duplicates are refused, removal cleans up", async (t) => {
  const p = stubProvider();
  const s = await start({ VIDEO_COST_PER_SECOND_USD: "0.1" }, p);
  const r = await s.call("/api/jobs", { method: "POST", body: body(2, { acceptCostUSD: 1.6 }) });
  assert.equal(r.status, 201);
  const job = await r.json();
  const dup = await s.call("/api/jobs", { method: "POST", body: body(2, { acceptCostUSD: 1.6 }) });
  assert.equal(dup.status, 409);
  // Wait for the stub to finish (the test server polls every 50 ms).
  let v;
  for (let i = 0; i < 40; i++) { v = await (await s.call(`/api/jobs/${job.id}`)).json(); if (v.state !== "running") break; await new Promise((res) => setTimeout(res, 500)); }
  assert.equal(v.state, "done");
  assert.equal(p.started, 2);
  const clip = await s.call(`/api/jobs/${job.id}/clips/sc1`);
  assert.equal(clip.status, 200);
  assert.equal((await clip.arrayBuffer()).byteLength, 4000);
  assert.equal((await (await s.call("/api/config")).json()).limits.spentThisMonthUSD, 1.6);
  assert.equal((await s.call(`/api/jobs/${job.id}`, { method: "DELETE" })).status, 204);
  assert.equal((await s.call(`/api/jobs/${job.id}`)).status, 404);
});
