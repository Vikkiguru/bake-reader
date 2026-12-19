// Google Veo through the Gemini API (long-running video generation).
// Untested without a real key: check the request shape against Google's current
// "Generate videos with Veo" documentation before relying on it.

const BASE = "https://generativelanguage.googleapis.com/v1beta";

export function createVeo(env) {
  const key = env.GEMINI_API_KEY;
  const model = env.VEO_MODEL || "veo-3.0-generate-001";
  const resolution = env.VIDEO_RESOLUTION || "1080p";
  const clipSeconds = Number(env.VEO_CLIP_SECONDS || 8);
  if (!key) return null;
  const headers = { "x-goog-api-key": key, "content-type": "application/json" };

  return {
    id: "veo",
    name: "Google Veo (Gemini API)",
    model,
    resolution,
    aspectRatio: "16:9",
    clipSeconds,
    fps: "provider default (about 24 fps)",
    audio: "may include ambient sound",
    canCancel: false, // a started clip can't be stopped; it may still be billed

    async start({ prompt, negative }) {
      const r = await fetch(`${BASE}/models/${encodeURIComponent(model)}:predictLongRunning`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          instances: [{ prompt }],
          parameters: { aspectRatio: "16:9", resolution, negativePrompt: negative },
        }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw providerError(r.status, body);
      if (!body.name) throw new Error("The provider didn't return an operation id.");
      return { op: body.name };
    },

    async poll(op) {
      if (!/^[\w./-]+$/.test(op)) throw new Error("Bad operation id.");
      const r = await fetch(`${BASE}/${op}`, { headers });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw providerError(r.status, body);
      if (!body.done) return { state: "running" };
      if (body.error) return { state: "failed", error: body.error.message || "The provider reported an error." };
      const uri = findUri(body.response);
      if (!uri) {
        const filtered = JSON.stringify(body.response || {}).match(/raiMediaFilteredReasons"?:\s*\[\s*"([^"]+)/);
        return { state: "failed", error: filtered ? "The provider's safety filter declined this scene: " + filtered[1] : "The provider finished without a video." };
      }
      return { state: "done", uri };
    },

    async download(uri) {
      const u = new URL(uri);
      if (u.protocol !== "https:" || !/(^|\.)googleapis\.com$|(^|\.)googleusercontent\.com$/.test(u.hostname)) throw new Error("Unexpected download address from the provider.");
      const r = await fetch(uri, { headers: { "x-goog-api-key": key }, redirect: "follow" });
      if (!r.ok) throw new Error(`Couldn't download the clip (HTTP ${r.status}).`);
      return r;
    },
  };
}

function findUri(o) {
  if (!o || typeof o !== "object") return null;
  if (o.video && typeof o.video.uri === "string") return o.video.uri;
  for (const v of Object.values(o)) {
    const f = Array.isArray(v) ? v.map(findUri).find(Boolean) : findUri(v);
    if (f) return f;
  }
  return null;
}

function providerError(status, body) {
  const msg = body?.error?.message || "";
  if (status === 401 || status === 403) return new Error("The provider rejected the API key. Check GEMINI_API_KEY on the server.");
  if (status === 429) return new Error("The provider's rate or quota limit was reached. Try again later.");
  if (status === 400) return new Error("The provider couldn't accept this request: " + msg.slice(0, 200));
  return new Error(`The provider returned an error (HTTP ${status}). ${msg.slice(0, 200)}`);
}
