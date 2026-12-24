// SPDX-License-Identifier: MIT
// Fills the <PLACEHOLDERS> in wrangler.jsonc from environment variables (or a local .env.deploy file)
// and writes wrangler.deploy.jsonc. Keeps installation-specific values out of the repository.
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const KEYS = {
  RHIZOME_HOSTNAME: "Hostname of the API, e.g. memory.example.com",
  RHIZOME_D1_DATABASE_ID: "ID of the rhizome-control D1 database (wrangler d1 list)",
};

const env = { ...process.env };
if (existsSync(".env.deploy")) {
  for (const line of readFileSync(".env.deploy", "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const missing = Object.keys(KEYS).filter((k) => !env[k]);
if (missing.length) {
  console.error("Missing deploy settings:\n" + missing.map((k) => `  ${k}: ${KEYS[k]}`).join("\n"));
  console.error("Set them as environment variables (Workers Builds: Settings > Build > Variables) or in .env.deploy.");
  process.exit(1);
}

let config = readFileSync("wrangler.jsonc", "utf8");
for (const k of Object.keys(KEYS)) config = config.replaceAll(`<${k}>`, JSON.stringify(env[k]).slice(1, -1));
// Optional settings (<NAME?>): sign-in with stem, operator details for the legal pages.
if (env.STEM_ISSUER) {
  let ok = false;
  try {
    const u = new URL(env.STEM_ISSUER);
    ok = u.protocol === "https:" && u.origin === env.STEM_ISSUER.replace(/\/$/, "");
  } catch {}
  if (!ok) {
    console.error("STEM_ISSUER must be stem's https origin, e.g. https://stem.example.com");
    process.exit(1);
  }
}
if (env.STEM_APP && !/^[a-z][a-z0-9-]{1,39}$/.test(env.STEM_APP)) {
  console.error("STEM_APP must be an app id: lowercase letters, digits and dashes");
  process.exit(1);
}
// A typo here would quietly leave what comes in to Workers AI.
if (env.INGESTION && env.INGESTION !== "dreamer") {
  console.error('INGESTION must be "dreamer" or empty');
  process.exit(1);
}
// Conversations go to this server: no plain http, and no half a setting, which would leave the work undone.
if (env.AI_BASE_URL || env.AI_MODEL || env.AI_EMBEDDING_MODEL) {
  let ok = false;
  try {
    ok = new URL(env.AI_BASE_URL ?? "").protocol === "https:";
  } catch {}
  if (!ok || !env.AI_MODEL) {
    console.error("AI_BASE_URL must be the https address of an OpenAI-compatible server, e.g. https://ai.example.com/v1, and AI_MODEL the name of its chat model");
    process.exit(1);
  }
}
config = config.replace(/<([A-Z0-9_]+)\?>/g, (_m, k) => JSON.stringify(env[k] ?? "").slice(1, -1));
// STEM_SERVICE: name of the stem Worker on the same account. Adds the AppGateway binding STEM.
if (env.STEM_SERVICE) {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(env.STEM_SERVICE)) {
    console.error("STEM_SERVICE must be the name of the stem Worker, e.g. stem");
    process.exit(1);
  }
  const binding = { binding: "STEM", service: env.STEM_SERVICE, entrypoint: "AppGateway", props: { app: env.STEM_APP || "rhizome" } };
  if (!config.includes('"services": [],')) {
    console.error('wrangler.jsonc has no "services": [] to fill in');
    process.exit(1);
  }
  config = config.replace('"services": [],', `"services": [${JSON.stringify(binding)}],`);
}
const left = config.replace(/^\s*\/\/.*$/gm, "").match(/<[A-Z0-9_]+>/);
if (left) {
  console.error(`Unfilled placeholder ${left[0]} in wrangler.jsonc`);
  process.exit(1);
}
writeFileSync("wrangler.deploy.jsonc", config);
console.log("wrote wrangler.deploy.jsonc");
