// Start: node server/index.mjs   (reads settings from the environment or a .env file)
import fs from "node:fs";
import path from "node:path";
import { createApp } from "./app.mjs";
import { loadProvider } from "./providers/index.mjs";

// Minimal .env loader (KEY=value lines). Real environment variables win.
const envFile = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", ".env");
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
}

const env = process.env;
const provider = loadProvider(env);
const { server } = await createApp(env, provider);
const port = Number(env.PORT || 8787);
server.listen(port, () => {
  console.log(`Bake Reader video server on port ${port}`);
  console.log(provider ? `Video provider: ${provider.name} (${provider.model})` : "No video provider configured: video generation is off.");
  if (!env.FAMILY_ACCESS_CODE) console.log("FAMILY_ACCESS_CODE is not set: the API will refuse requests.");
  if (env.SERVE_APP === "1") console.log(`Also serving the app at http://localhost:${port}/`);
});
