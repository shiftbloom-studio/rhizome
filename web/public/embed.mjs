#!/usr/bin/env node
// SPDX-License-Identifier: MIT
//
// Makes the vectors that texts in a rhizome memory still lack, on this machine:
//
//   RHIZOME_KEY=<ticket or key> node embed.mjs https://rhizome.example.com
//
// The answer of save_conversation names the full command with a ticket, which is good for an hour and
// only for what that connection wrote. With a dreamer's key the script works through everything that waits.
//
// It downloads a pinned build of llama.cpp and the open model bge-m3 (MIT), checks both against the
// checksums below and keeps them in the cache directory of the user. The server it starts listens on
// 127.0.0.1 only and ends with the script. Texts are embedded here; vectors are all that is sent.
//
// To use a server that runs already (OpenAI-compatible, with bge-m3):
//   RHIZOME_EMBED_URL=http://127.0.0.1:11434/v1 RHIZOME_EMBED_MODEL=bge-m3 [RHIZOME_EMBED_KEY=...]
//
// Needs Node.js 22 or newer, curl and tar, and no packages.

import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

const BUILD = "b12977";
const LLAMA = {
  "darwin-arm64": ["macos-arm64.tar.gz", "3eca6041c3a4e1a42c56136c34b88c55f5dc52028b8947f3e688548de1d7b1c9"],
  "darwin-x64": ["macos-x64.tar.gz", "3c8fd1a9910907f13bb47481499222bad2ad47d23772347cb1c16663ace83a0f"],
  "linux-arm64": ["ubuntu-arm64.tar.gz", "529eec8ca95e3efda5bfe0adc5d9b14ea034dfeb43d6916028f75e74aa071b8d"],
  "linux-x64": ["ubuntu-x64.tar.gz", "59087e9af2e630a53bc41949c297b69a34d8c2b5aa6b60e1aa1fe11804d0a76b"],
  "win32-arm64": ["win-cpu-arm64.zip", "623c2062368a14660c16d837c6b9c71e36981f21ed0bb80e226ac631552f0782"],
  "win32-x64": ["win-cpu-x64.zip", "1c61e1b217253870cd32b1f8b066c8d9873776b30a3f26720f33468361dd78f8"],
};
const MODEL = {
  file: "bge-m3-Q8_0.gguf",
  url: "https://huggingface.co/gpustack/bge-m3-GGUF/resolve/2d48f1737679ad900d5c26c5aad5410e9c70fdca/bge-m3-Q8_0.gguf",
  sha256: "950f4a8e5e19477a6d3c26d2f162233c20002c601f75e4b002e3239997821167",
};

const say = (line) => console.error(line);
const origin = new URL(process.argv[2] ?? "").origin;
const key = process.env.RHIZOME_KEY ?? "";
if (!key) throw new Error("RHIZOME_KEY is not set");
const tmp = await mkdtemp(join(tmpdir(), "rhizome-embed-"));
const cache = join(process.env.XDG_CACHE_HOME || process.env.LOCALAPPDATA || join(homedir(), ".cache"), "rhizome-embed");

const run = (command, args, opts = {}) =>
  new Promise((resolve, reject) => {
    const child = execFile(command, args, { maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => (err ? reject(new Error(`${command}: ${String(stderr || err.message).trim().slice(-400)}`)) : resolve(stdout)));
    if (opts.stdin !== undefined) child.stdin.end(opts.stdin);
  });

/** curl, because it knows the proxy and the certificates of this machine. The key goes in by stdin, so no process list shows it. */
async function ask(body) {
  const file = join(tmp, "body.json");
  await writeFile(file, JSON.stringify(body));
  const out = await run("curl", ["-sS", "--retry", "4", "--retry-connrefused", "--max-time", "120", "-K", "-", "-w", "\n%{http_code}", "--data-binary", `@${file}`, `${origin}/v1/compute/vectors`], {
    stdin: `header = "authorization: Bearer ${key}"\nheader = "content-type: application/json"\n`,
  });
  const cut = out.lastIndexOf("\n");
  const status = Number(out.slice(cut + 1));
  let res = {};
  try {
    res = JSON.parse(out.slice(0, cut));
  } catch {
    // not from the instance, e.g. a proxy's page
  }
  if (status !== 200) throw new Error(`the instance answered ${status}${res.error ? `: ${res.error}` : ""}`);
  return res;
}

async function sha256(path) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

/** Downloads a file into the cache once. It gets its name only after its checksum matched. */
async function fetched(name, url, sum) {
  const path = join(cache, name);
  if (existsSync(path)) return path;
  await mkdir(cache, { recursive: true });
  const part = `${path}.${process.pid}.part`;
  say(`downloading ${name}`);
  try {
    await run("curl", ["-fsSL", "--retry", "4", "-o", part, url]);
    const got = await sha256(part);
    if (got !== sum) throw new Error(`${name} has the checksum ${got}, not the expected one`);
    await rename(part, path);
  } finally {
    await rm(part, { force: true });
  }
  return path;
}

async function find(dir, name) {
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) if (e.isFile() && e.name === name) return join(e.parentPath, name);
  return null;
}

/** llama-server of the pinned build. The archive is checked on download and unpacked fresh for each run. */
async function llamaServer() {
  const pick = LLAMA[`${process.platform}-${process.arch}`];
  if (!pick) throw new Error(`there is no llama.cpp build for ${process.platform} on ${process.arch}: set RHIZOME_EMBED_URL`);
  const name = `llama-${BUILD}-bin-${pick[0]}`;
  const archive = await fetched(name, `https://github.com/ggml-org/llama.cpp/releases/download/${BUILD}/${name}`, pick[1]);
  const dir = join(tmp, "llama");
  await mkdir(dir);
  await run("tar", ["-xf", archive, "-C", dir]);
  const server = await find(dir, process.platform === "win32" ? "llama-server.exe" : "llama-server");
  if (!server) throw new Error("the llama.cpp archive holds no llama-server");
  return server;
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = createServer().once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

let child;
async function start() {
  if (process.env.RHIZOME_EMBED_URL) return { url: process.env.RHIZOME_EMBED_URL.replace(/\/+$/, ""), key: process.env.RHIZOME_EMBED_KEY, model: process.env.RHIZOME_EMBED_MODEL ?? "bge-m3" };
  const [server, model] = [await llamaServer(), await fetched(MODEL.file, MODEL.url, MODEL.sha256)];
  const port = await freePort();
  const own = randomBytes(24).toString("hex");
  const keys = join(tmp, "key");
  await writeFile(keys, `${own}\n`, { mode: 0o600 });
  let log = "";
  let ended = false;
  child = spawn(server, ["-m", model, "--embedding", "--pooling", "cls", "-c", "8192", "-b", "8192", "-ub", "8192", "-np", "1", "--host", "127.0.0.1", "--port", String(port), "--api-key-file", keys], { stdio: ["ignore", "pipe", "pipe"] });
  for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (log = (log + d).slice(-2000)));
  child.once("error", (err) => ((ended = true), (log += err.message)));
  child.once("exit", () => (ended = true));
  for (let i = 0; i < 600; i++) {
    if (ended) throw new Error(`llama-server stopped: ${log.trim().slice(-600)}`);
    const ok = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false);
    if (ok) return { url: `http://127.0.0.1:${port}/v1`, key: own, model: "bge-m3" };
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("llama-server did not get ready within five minutes");
}

async function embed(at, input) {
  const res = await fetch(`${at.url}/embeddings`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(at.key ? { authorization: `Bearer ${at.key}` } : {}) },
    body: JSON.stringify({ model: at.model, input, encoding_format: "float" }),
  });
  if (!res.ok) throw new Error(`the embedding server answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const { data } = await res.json();
  if (data?.length !== input.length) throw new Error("the embedding server sent another number of vectors than it got texts");
  return [...data].sort((a, b) => a.index - b.index).map((d) => encoded(d.embedding));
}

/** 32-bit floats, little-endian, in base64. */
function encoded(vector) {
  const bytes = Buffer.alloc(vector.length * 4);
  vector.forEach((x, i) => bytes.writeFloatLE(x, i * 4));
  return bytes.toString("base64");
}

/** One text after the other, so that one the server refuses does not hold up the rest. One that is too long is cut. */
async function embedEach(at, texts) {
  const out = [];
  for (const t of texts) {
    let text = t.text;
    let vector = null;
    do {
      vector = await embed(at, [text]).catch(() => null);
      text = text.slice(0, Math.floor(text.length * 0.75));
    } while (!vector && text.length > 100);
    if (vector) out.push({ id: t.id, vector: vector[0] });
  }
  return out;
}

try {
  let next = await ask({ want: 32 });
  if (!next.texts?.length) say("every text has its vector already");
  else {
    say(`${next.waiting} texts wait for a vector`);
    const at = await start();
    const checks = await embed(at, next.checks);
    let made = 0;
    while (next.texts.length) {
      const vectors = await embed(at, next.texts.map((t) => t.text)).then((v) => v.map((vector, i) => ({ id: next.texts[i].id, vector })), () => embedEach(at, next.texts));
      if (!vectors.length) throw new Error("the embedding server takes none of the texts");
      next = await ask({ vectors, checks, want: 32 });
      made += next.taken;
      // Somebody else can be at the same texts. Without any progress there is nothing left to do here.
      if (!next.taken && next.texts.some((t) => vectors.some((v) => v.id === t.id))) throw new Error("the instance did not take the vectors");
      if (next.waiting) say(`${made} done, ${next.waiting} to go`);
    }
    say(`${made} vectors made`);
  }
} catch (err) {
  say(`no vectors made from here on: ${err.message}. What is missing is made by a dreamer.`);
  process.exitCode = 1;
} finally {
  if (child && child.exitCode === null) {
    child.kill();
    await new Promise((r) => (child.once("exit", r), setTimeout(r, 5000)));
  }
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
}
