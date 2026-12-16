// SPDX-License-Identifier: MIT
// Starts, watches and reads benchmark runs on Cloudflare (bench/README.md, "On Cloudflare")
// through Wrangler, without shell quoting: params are key=value pairs.
//
//   npm run bench:cloud -- start <id> [key=value ...] [--beam]
//   npm run bench:cloud -- status <id> [--beam]
//   npm run bench:cloud -- results <id> [file] [--beam]
//   npm run bench:cloud -- stop <id> [--beam]
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CONFIG = "wrangler.bench.jsonc";
const BUCKET = "rhizome-bench";
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export const USAGE = `npm run bench:cloud -- start <id> [key=value ...] [--beam]   start a run; the id names it
npm run bench:cloud -- status <id> [--beam]                   steps, retries and errors of a run
npm run bench:cloud -- results <id> [file] [--beam]           print a file of the run (default summary.md, with --beam beam.md)
npm run bench:cloud -- stop <id> [--beam]                     stop a run

--beam selects the BEAM workflow instead of LongMemEval. Params are the ones in bench/README.md,
e.g. sample=10 features=none extraction=true conversations=[1,2] vars.DREAMING=off`;

/** key=value pairs as run params: values are JSON where they parse (10, true, [1,2]), text otherwise; a.b=c nests. */
export function params(pairs) {
  const out = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at < 1) throw new Error(`expected key=value, got "${pair}"`);
    const path = pair.slice(0, at).split(".");
    const text = pair.slice(at + 1);
    let value = text;
    try {
      value = JSON.parse(text);
    } catch {
      // plain text, e.g. features=none
    }
    let target = out;
    for (const key of path.slice(0, -1)) target = target[key] ??= {};
    target[path.at(-1)] = value;
  }
  return out;
}

/** The Wrangler arguments for one command line. */
export function plan(argv) {
  const beam = argv.includes("--beam");
  const [command, id, ...rest] = argv.filter((a) => a !== "--beam");
  const workflow = beam ? "rhizome-bench-beam" : "rhizome-bench";
  if (!command || !id) throw new Error(USAGE);
  if (!RUN_ID.test(id)) throw new Error(`a run id is letters, digits, "-" and "_" (at most 64), got "${id}"`);
  switch (command) {
    case "start":
      return ["workflows", "trigger", workflow, JSON.stringify(params(rest)), "--id", id, "-c", CONFIG];
    case "status":
      return ["workflows", "instances", "describe", workflow, id, "-c", CONFIG];
    case "stop":
      return ["workflows", "instances", "terminate", workflow, id, "-c", CONFIG];
    case "results": {
      const file = rest[0] ?? (beam ? "beam.md" : "summary.md");
      if (file.includes("..")) throw new Error(`not a file of the run: "${file}"`);
      return ["r2", "object", "get", `${BUCKET}/runs/${id}/${file}`, "--remote", "--pipe", "-c", CONFIG];
    }
    default:
      throw new Error(USAGE);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let args;
  try {
    args = plan(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const pkg = createRequire(import.meta.url).resolve("wrangler/package.json");
  const wrangler = join(dirname(pkg), "bin", "wrangler.js");
  process.exit(spawnSync(process.execPath, [wrangler, ...args], { stdio: "inherit" }).status ?? 1);
}
