// Video provider registry. A provider turns a picture-only prompt into one short clip.
//
// Interface:
//   { id, name, model, resolution, aspectRatio, clipSeconds, fps, audio, canCancel,
//     start({ prompt, negative }) -> { op },
//     poll(op) -> { state: "running" | "done" | "failed", uri?, error? },
//     download(uri) -> Response (video bytes),
//     cancel?(op) }
//
// To add another service, write a module with the same shape and register it here.

import { createVeo } from "./veo.mjs";

const FACTORIES = { veo: createVeo };

export function loadProvider(env) {
  const id = (env.VIDEO_PROVIDER || "none").toLowerCase();
  if (id === "none") return null;
  const make = FACTORIES[id];
  if (!make) throw new Error(`Unknown VIDEO_PROVIDER "${id}". Known: ${Object.keys(FACTORIES).join(", ")}, none.`);
  return make(env); // null when its key is missing
}
