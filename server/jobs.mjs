// Generation jobs: one job = a set of picture-only clips for one recipe.
// Jobs are saved to disk so a server restart resumes polling instead of paying again.

import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

const POLL_MS = 10_000;
const CONCURRENCY = 2;

export class Jobs {
  constructor({ provider, dataDir, limits, log = () => {}, pollMs = POLL_MS }) {
    this.provider = provider;
    this.pollMs = pollMs;
    this.dir = dataDir;
    this.limits = limits; // { perVideoUSD, monthlyUSD, costPerSecondUSD, maxScenes }
    this.log = log;
    this.jobs = new Map();
    this.ledger = { month: "", spentUSD: 0 };
  }

  async init() {
    await fs.mkdir(path.join(this.dir, "clips"), { recursive: true });
    try {
      const saved = JSON.parse(await fs.readFile(path.join(this.dir, "jobs.json"), "utf8"));
      for (const j of saved.jobs || []) this.jobs.set(j.id, j);
      this.ledger = saved.ledger || this.ledger;
    } catch {}
    for (const j of this.jobs.values()) if (j.state === "running") this.#run(j);
    this.#sweep();
    this.sweeper = setInterval(() => this.#sweep(), 3600_000);
    this.sweeper.unref?.();
  }

  // Saves run one after another so two writers never race on the temp file.
  #saving = Promise.resolve();
  #save() {
    this.#saving = this.#saving.catch(() => {}).then(async () => {
      const tmp = path.join(this.dir, "jobs.json.tmp");
      const data = JSON.stringify({ jobs: [...this.jobs.values()], ledger: this.ledger }, (k, v) => (k.startsWith("_") ? undefined : v));
      await fs.writeFile(tmp, data);
      await fs.rename(tmp, path.join(this.dir, "jobs.json"));
    });
    return this.#saving;
  }

  #month() { return new Date().toISOString().slice(0, 7); }
  monthSpent() { return this.ledger.month === this.#month() ? this.ledger.spentUSD : 0; }

  estimate(sceneCount) {
    const p = this.provider;
    const seconds = sceneCount * p.clipSeconds;
    const rate = this.limits.costPerSecondUSD;
    return { clips: sceneCount, seconds, costUSD: rate ? Math.round(seconds * rate * 100) / 100 : null };
  }

  validate(body) {
    if (!body || typeof body !== "object") return "Missing request body.";
    if (typeof body.recipeId !== "string" || !/^[\w:.|-]{4,200}$/.test(body.recipeId)) return "Bad recipe id.";
    if (!Array.isArray(body.scenes) || !body.scenes.length) return "No scenes to generate.";
    if (body.scenes.length > this.limits.maxScenes) return `Too many scenes (${body.scenes.length}); the limit is ${this.limits.maxScenes}.`;
    for (const s of body.scenes) {
      if (!s || typeof s.id !== "string" || !/^[\w-]{1,40}$/.test(s.id)) return "Bad scene id.";
      if (typeof s.prompt !== "string" || s.prompt.length < 10 || s.prompt.length > 4000) return "Each scene needs a prompt of 10–4000 characters.";
    }
    if (body.negative != null && (typeof body.negative !== "string" || body.negative.length > 1000)) return "Bad negative prompt.";
    return null;
  }

  // Returns { job } or { error, status }.
  async create(body) {
    const bad = this.validate(body);
    if (bad) return { status: 400, error: bad };
    const active = [...this.jobs.values()].find((j) => j.recipeId === body.recipeId && j.state === "running");
    if (active) return { status: 409, error: "A video for this recipe is already being made.", job: this.view(active) };
    const est = this.estimate(body.scenes.length);
    const { perVideoUSD, monthlyUSD } = this.limits;
    if (est.costUSD != null) {
      if (typeof body.acceptCostUSD !== "number" || body.acceptCostUSD + 1e-9 < est.costUSD) return { status: 402, error: "Please confirm the estimated cost first.", estimate: est };
      if (perVideoUSD && est.costUSD > perVideoUSD) return { status: 402, error: `This video's estimate (US$${est.costUSD.toFixed(2)}) is over the per-video limit of US$${perVideoUSD.toFixed(2)}.`, estimate: est };
      if (monthlyUSD && this.monthSpent() + est.costUSD > monthlyUSD) return { status: 402, error: `This would go over this month's limit of US$${monthlyUSD.toFixed(2)} (US$${this.monthSpent().toFixed(2)} used).`, estimate: est };
    } else if (perVideoUSD || monthlyUSD) {
      return { status: 402, error: "A spend limit is set, but no price per second is configured (VIDEO_COST_PER_SECOND_USD), so the cost can't be checked against it." };
    } else if (body.acceptUnknownCost !== true) {
      return { status: 402, error: "The cost of this video is unknown. Please confirm you accept that first.", estimate: est };
    }
    const job = {
      id: crypto.randomUUID(),
      recipeId: body.recipeId,
      created: Date.now(),
      state: "running",
      negative: body.negative || "",
      estimate: est,
      scenes: body.scenes.map((s) => ({ id: s.id, prompt: s.prompt, state: "queued", op: null, error: null, file: null, started: null })),
      cancelRequested: false,
      error: null,
    };
    this.jobs.set(job.id, job);
    if (est.costUSD != null) {
      if (this.ledger.month !== this.#month()) this.ledger = { month: this.#month(), spentUSD: 0 };
      this.ledger.spentUSD = Math.round((this.ledger.spentUSD + est.costUSD) * 100) / 100; // reserved up front
    }
    await this.#save();
    this.#run(job);
    return { job: this.view(job) };
  }

  view(j) {
    return {
      id: j.id, recipeId: j.recipeId, state: j.state, error: j.error, created: j.created, estimate: j.estimate,
      cancelRequested: j.cancelRequested,
      scenes: j.scenes.map((s) => ({ id: s.id, state: s.state, error: s.error, ready: !!s.file })),
    };
  }
  get(id) { return this.jobs.get(id); }

  async cancel(id) {
    const j = this.jobs.get(id);
    if (!j) return null;
    j.cancelRequested = true;
    for (const s of j.scenes) if (s.state === "queued") s.state = "cancelled";
    if (j.state === "running" && !j.scenes.some((s) => s.state === "running")) j.state = "cancelled";
    await this.#save();
    return this.view(j);
  }

  // The browser has saved the clips: delete them here.
  async remove(id) {
    const j = this.jobs.get(id);
    if (!j) return false;
    await this.cancel(id);
    await fs.rm(path.join(this.dir, "clips", id), { recursive: true, force: true });
    this.jobs.delete(id);
    await this.#save();
    return true;
  }

  clipPath(j, s) { return s.file ? path.join(this.dir, "clips", j.id, s.file) : null; }

  async #run(job) {
    if (job._running) return;
    job._running = true;
    const p = this.provider;
    const work = async () => {
      for (;;) {
        const s = job.scenes.find((x) => x.state === "queued" || (x.state === "running" && !x._polling));
        if (!s || job.cancelRequested && s.state === "queued") return;
        try {
          if (s.state === "queued") {
            s.state = "running"; s.started = Date.now();
            const { op } = await p.start({ prompt: s.prompt, negative: job.negative });
            s.op = op;
            await this.#save();
          }
          s._polling = true;
          for (;;) {
            await sleep(this.pollMs);
            const r = await retryOnce(() => p.poll(s.op));
            if (r.state === "running") {
              if (Date.now() - s.started > 30 * 60_000) throw new Error("The provider took too long for this scene.");
              continue;
            }
            if (r.state === "failed") throw new Error(r.error);
            const res = await retryOnce(() => p.download(r.uri));
            const type = res.headers.get("content-type") || "";
            if (type && !/^video\/|octet-stream/.test(type)) throw new Error("The provider returned something that isn't a video.");
            const buf = Buffer.from(await res.arrayBuffer());
            if (buf.length < 1000 || buf.length > 300e6) throw new Error("The clip from the provider has an unexpected size.");
            const dir = path.join(this.dir, "clips", job.id);
            await fs.mkdir(dir, { recursive: true });
            s.file = s.id + (/webm/.test(type) ? ".webm" : ".mp4");
            await fs.writeFile(path.join(dir, s.file), buf);
            s.state = "done";
            break;
          }
        } catch (e) {
          s.state = "failed";
          s.error = String(e.message || e).slice(0, 300);
          this.log(`job ${job.id} scene ${s.id} failed: ${s.error}`);
          job.cancelRequested = true; // don't keep spending once something failed
          for (const q of job.scenes) if (q.state === "queued") q.state = "cancelled";
        } finally {
          s._polling = false;
          await this.#save();
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, work));
    job._running = false;
    const failed = job.scenes.find((s) => s.state === "failed");
    job.state = failed ? "failed" : job.scenes.every((s) => s.state === "done") ? "done" : "cancelled";
    if (failed) job.error = failed.error;
    await this.#save();
  }

  // Remove clips the browser never collected (after a day).
  async #sweep() {
    for (const j of [...this.jobs.values()]) if (j.state !== "running" && Date.now() - j.created > 24 * 3600_000) await this.remove(j.id);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function retryOnce(fn) {
  try { return await fn(); } catch (e) { await sleep(5000); return fn(); }
}
