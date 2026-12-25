#!/usr/bin/env node
// SPDX-License-Identifier: MIT
//
// rhizome hook for Claude Code (SessionStart, Stop, PreCompact, SessionEnd). Starts a session with
// what rhizome knows about the project and saves what is new in it. When the server takes atoms,
// Claude writes them from the same stretch, see README.md.
//
// SessionStart waits for rhizome, for a few seconds at most. To save, the hook only starts a
// detached copy of this script and returns, so Claude Code never waits for the network or a model.
// Everything after that is logged to ~/.claude/rhizome-hook.log; no error stops the session.

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { answerSchema, askClaude, checkAtoms, tie, typed } from "./atoms.mjs";
import { knownSecrets, redact } from "./redact.mjs";
import { messagesOf, readTranscript, split } from "./transcript.mjs";

const MAX_MESSAGES = 400; // API limit is 500
const MAX_CHARS = 150_000; // one request, and one reading for the model
const MAX_MODEL_CALLS = 4; // per run; the rest of a very long stretch is saved without atoms
const TOOL_CALLS = 20; // work since the last save after which Stop records atoms
const TOOL_CHARS = 210; // of a command or path, shown to the model
const SHORT_CHARS = 600; // below this and without a tool call, a stretch waits for more, or for the end of the session
const MAX_SOURCES = 10; // conversations that atoms name when they come from messages saved before
const MAX_CLAIMS = 40; // of a session, shown to the model again
const TIMEOUT_MS = 15_000;
const START_TIMEOUT_MS = 4_000; // for everything a session start asks, because the person waits for it
const MAX_CONTEXT = 9_900; // Claude Code puts longer hook output into a file that Claude may never read
const ASK_AGAIN_MS = 3_600_000; // how long "this server has no atoms" is believed
const LOCK_STALE_MS = 20 * 60_000;

const env = process.env;
const CLAUDE_DIR = join(homedir(), ".claude");
const STATE_DIR = env.CLAUDE_PLUGIN_DATA || join(CLAUDE_DIR, "rhizome-hook");
const CONFIG_PATH = join(CLAUDE_DIR, "rhizome-hook.json");
const NO_ATOMS_PATH = join(STATE_DIR, "no-atoms.json");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg) {
  const line = `[rhizome-hook] ${msg}`;
  process.stderr.write(line + "\n");
  try {
    appendFileSync(join(CLAUDE_DIR, "rhizome-hook.log"), `${new Date().toISOString()} ${line}\n`);
  } catch {}
}

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(path, value) {
  writeFileSync(`${path}.tmp`, JSON.stringify(value));
  renameSync(`${path}.tmp`, path);
}

function loadConfig() {
  const file = readJson(CONFIG_PATH, {}) ?? {};
  // Plugin options (set in the plugin's settings) come first, then the environment, then the file.
  const opt = (k) => env[`CLAUDE_PLUGIN_OPTION_${k}`] || "";
  const on = (v) => ["true", "1", "on"].includes(String(v).toLowerCase());
  return {
    url: (opt("URL") || env.RHIZOME_URL || file.url || "").replace(/\/+$/, ""),
    key: opt("API_KEY") || env.RHIZOME_KEY || file.key || "",
    scope: env.RHIZOME_SCOPE || file.scope || "",
    project: opt("PROJECT") || env.RHIZOME_PROJECT || file.project || "",
    context: [opt("LOAD_CONTEXT"), env.RHIZOME_CONTEXT, file.context].every((v) => (v ?? "") === "" || on(v)),
    minMessages: Number(env.RHIZOME_MIN_MESSAGES || file.minMessages || 2),
    // As a plugin Stop only saves when the option is on; set up by hand, the Stop hook is the option.
    everyTurn: !env.CLAUDE_PLUGIN_ROOT || on(opt("SAVE_EVERY_TURN") || env.RHIZOME_SAVE_EVERY_TURN || file.saveEveryTurn || ""),
    // Off as soon as one of them says so.
    atoms: [opt("ATOMS"), env.RHIZOME_ATOMS, file.atoms].every((v) => (v ?? "") === "" || on(v)),
    atomsModel: opt("ATOMS_MODEL") || env.RHIZOME_ATOMS_MODEL || file.atomsModel || "sonnet",
    machine: env.RHIZOME_MACHINE || file.machine || "",
    claude: env.RHIZOME_CLAUDE || file.claude || env.CLAUDE_CODE_EXECPATH || "",
    debug: env.RHIZOME_HOOK_DEBUG === "1",
  };
}

const statePath = (session, ext) => join(STATE_DIR, `${session.replace(/[^A-Za-z0-9_-]/g, "_")}.${ext}`);

// ------------------------------------------------------------------ the hook

async function hook() {
  // Claude Code started by this script to write atoms: its own session is not one to save.
  if (env.RHIZOME_HOOK_CHILD) return;
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  const event = String(input.hook_event_name || "SessionEnd");
  const cfg = loadConfig();
  if (event === "SessionStart") return begin(input, cfg);

  // Stop and PreCompact have something to do for every turn, or for atoms.
  const save = event === "SessionEnd" || (event === "Stop" && cfg.everyTurn);
  if (!save && (!cfg.atoms || knownWithoutAtoms(cfg))) return;
  if (!cfg.url || !cfg.key) {
    log(`no ${cfg.url ? "API key" : "URL"} found in the plugin options, the environment or ${CONFIG_PATH}, skipping`);
    if (save) show(event, "rhizome: not set up, nothing saved (/plugin → rhizome-memory → configure)");
    return;
  }
  const session = String(input.session_id || "");
  if (!session || !input.transcript_path || !existsSync(input.transcript_path)) return log("no transcript in hook input, skipping");

  mkdirSync(STATE_DIR, { recursive: true });
  const job = { event, save, session, transcript: input.transcript_path, cwd: input.cwd || process.cwd() };
  if (cfg.debug) return work(job, cfg);
  spawn(process.execPath, [fileURLToPath(import.meta.url)], { detached: true, stdio: "ignore", windowsHide: true, cwd: STATE_DIR, env: { ...env, RHIZOME_HOOK_JOB: JSON.stringify(job) } }).unref();

  // What the run before this one did.
  const notice = statePath(session, "notice");
  if (event === "Stop" && existsSync(notice)) {
    show(event, readFileSync(notice, "utf8"));
    unlinkSync(notice);
  }
}

/** Hands Claude what rhizome knows before the first prompt. A resumed session has it already. */
async function begin(input, cfg) {
  if (!cfg.context || ["resume", "fork"].includes(input.source)) return;
  if (!cfg.url || !cfg.key || !input.session_id) return log("not set up, no context loaded");
  const cwd = input.cwd || process.cwd();
  const project = cfg.project || slug((repoOf(cwd) ?? "").split("/").pop() || basename(cwd));
  const conversation = `claude-code:${input.session_id}`; // The id the session is saved under.
  const until = Date.now() + START_TIMEOUT_MS;
  const ask = (method, path, body) => api(cfg, method, path, body, Math.max(1, until - Date.now()));
  let out;
  try {
    // An older rhizome would count this read for every session of the key, and save them all behind its wall.
    const me = await ask("GET", "/v1/memory/me");
    if (!me.features?.includes("sessions")) throw new Error("this rhizome is older than the plugin, update it to load context at the start");
    const answer = await ask("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_context", arguments: { ...(project ? { project } : {}), conversation } } });
    const text = (answer.result?.content ?? []).map((c) => c.text ?? "").join("\n").trim();
    if (answer.error || answer.result?.isError || !text) throw new Error(`get_context: ${answer.error?.message || text || "empty answer"}`);
    const intro = `From rhizome, the person's long-term memory, loaded when this session started${project ? ` (project "${project}")` : ""}. It answers get_context, so do not call that again for this project. Call recall for anything more specific. Conversation handle: ${conversation}. Pass it as conversation on every rhizome call in this session.`;
    const all = `${intro}\n\n${text}`;
    const cut = "\n\n[Cut here. Call get_context for the rest.]";
    out = { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: all.length > MAX_CONTEXT ? all.slice(0, MAX_CONTEXT - cut.length) + cut : all } };
  } catch (e) {
    const why = String(e.message || e).slice(0, 160);
    log(`no context loaded: ${why}`);
    out = { systemMessage: `rhizome: no context loaded, ${why}` };
  }
  process.stdout.write(JSON.stringify(out) + "\n");
}

/** A name as rhizome writes projects. */
const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 48).replace(/^-|-$/g, "");

/** Shown in the transcript as a notice. Only Stop: PreCompact would hand it to the summary, SessionEnd drops it. */
function show(event, text) {
  if (event === "Stop") process.stdout.write(JSON.stringify({ systemMessage: text }) + "\n");
}

function knownWithoutAtoms(cfg) {
  const seen = readJson(NO_ATOMS_PATH, null);
  return seen?.url === cfg.url && Date.now() - seen.at < ASK_AGAIN_MS;
}

// ------------------------------------------------------------------ in the background

async function api(cfg, method, path, body, timeout = TIMEOUT_MS) {
  const res = await fetch(cfg.url + path, {
    method,
    headers: { authorization: `Bearer ${cfg.key}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  if (res.ok) return JSON.parse(text);
  let answer;
  try {
    answer = JSON.parse(text);
  } catch {}
  throw Object.assign(new Error(`${method} ${path}: ${res.status} ${text.slice(0, 300)}`), { status: res.status, errors: answer?.errors });
}

/** The schema of this server's atoms, or null when it takes none. The MCP tool list knows both. */
async function atomSchema(cfg) {
  const answer = await api(cfg, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" });
  const schema = answerSchema(answer?.result?.tools?.find((t) => t.name === "record"));
  if (!schema) writeJson(NO_ATOMS_PATH, { url: cfg.url, at: Date.now() });
  return schema;
}

/** The git config of the repository around a folder. A worktree's `.git` is a file that points to it. */
function gitConfig(cwd) {
  let dir = resolve(cwd);
  while (!existsSync(join(dir, ".git"))) {
    if (dir === dirname(dir)) return "";
    dir = dirname(dir);
  }
  let git = join(dir, ".git");
  if (statSync(git).isFile()) {
    git = resolve(dir, readFileSync(git, "utf8").replace("gitdir:", "").trim());
    const common = join(git, "commondir");
    if (existsSync(common)) git = resolve(git, readFileSync(common, "utf8").trim());
  }
  return readFileSync(join(git, "config"), "utf8");
}

/** owner/name of the origin remote. Never the URL itself, which can carry a login. */
function repoOf(cwd) {
  try {
    const origin = gitConfig(cwd).split(/^\[/m).find((part) => part.startsWith('remote "origin"]'));
    const url = /^\s*url\s*=(.*)$/m.exec(origin ?? "")?.[1].trim() ?? "";
    return /[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url)?.[1];
  } catch {
    return undefined;
  }
}

/** One run per session at a time. Stop does not wait: the next event picks up what it leaves. */
async function lock(job) {
  const path = statePath(job.session, "lock");
  for (;;) {
    try {
      writeFileSync(path, String(process.pid), { flag: "wx" });
      return () => unlinkSync(path);
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    try {
      if (Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS) unlinkSync(path);
      else if (job.event === "Stop") return null;
      else await sleep(1000);
    } catch {} // It was released in between.
  }
}

async function work(job, cfg) {
  // At Stop the last reply may still be on its way into the file.
  if (job.event === "Stop" && !cfg.debug) await sleep(1500);
  const unlock = await lock(job);
  if (!unlock) return;
  let news;
  try {
    const saved = await run(job, cfg);
    if (saved) log((news = `saved ${saved}`));
  } catch (e) {
    log(e.message || String(e));
    news = `save failed, ${String(e.message || e).slice(0, 160)}`;
  }
  if (news && job.event !== "SessionEnd" && !cfg.debug) writeFileSync(statePath(job.session, "notice"), `rhizome: ${news}`);
  unlock();
}

/** Saves what is new and says what that was. The state only moves on after the server has it. */
async function run(job, cfg) {
  const path = statePath(job.session, "json");
  const state = readJson(path, null) ?? { offset: 0, sent: 0 };
  const ending = job.event === "SessionEnd";
  const { turns: fresh, toolCalls, model, start, end } = readTranscript(job.transcript, state);
  // Saved by an earlier run, but too short to have been read for atoms.
  const waiting = state.unread === undefined ? [] : readTranscript(job.transcript, { offset: state.unread }, state.offset).turns;
  if (!fresh.length && !ending) return;
  const turns = [...waiting.map((t) => ({ ...t, saved: true })), ...fresh];
  const count = messagesOf(fresh).length;
  // The minimum applies to the whole session, so short follow-ups after a save still go out.
  if (!turns.some((t) => t.role === "user") || state.sent + count < cfg.minMessages) return;
  // Stop waits for enough work, also after a try that failed.
  if (job.event === "Stop" && !job.save && toolCalls - (state.tried ?? 0) < TOOL_CALLS) return;

  // A server that cannot say still gets the conversation.
  const schema = cfg.atoms ? await atomSchema(cfg).catch((e) => log(`no atoms: ${e.message}`)) : null;
  if (!schema && !job.save) return;
  const me = await api(cfg, "GET", "/v1/memory/me");
  const own = `agent:${me.agent}`;
  const scope = cfg.scope || (cfg.project ? `project:${cfg.project}` : own);
  // The server keeps the conversation of atoms in a project or the agent's own scope, nowhere else.
  const takesAtoms = !!schema && (scope === own || scope.startsWith("project:"));
  if (!takesAtoms && !job.save) return;

  const folder = basename(job.cwd);
  const repo = takesAtoms ? repoOf(job.cwd) : undefined;
  const known = knownSecrets(job.cwd, { ...env, RHIZOME_KEY: cfg.key });
  const mask = (text) => redact(text, known);
  const masked = turns.map((t) => (t.role ? { ...t, content: mask(t.content) } : { ...t, tool: mask(t.tool.replaceAll(job.cwd + sep, "")).slice(0, TOOL_CHARS) }));
  const session = { id: `claude-code:${job.session}`, model };
  const context = { project: folder, ...(repo ? { repo } : {}), ...(cfg.machine ? { machine: cfg.machine } : {}) };

  const parts = split(masked, MAX_MESSAGES, MAX_CHARS);
  // What earlier runs of this session recorded, so the model does not write it again in other words.
  let claims = state.claims ?? [];
  let saved = 0;
  let stored = 0;
  let usd = 0;
  let from = state.unread ?? start;
  for (const [i, part] of parts.entries()) {
    const unsaved = part.filter((t) => !t.saved);
    const messages = messagesOf(unsaved);
    const at = part.find((t) => t.at)?.at;
    let atoms = [];
    const read = takesAtoms && i < MAX_MODEL_CALLS && worthReading(part, ending);
    // "No, we stay on JavaScript" is short and still a decision: it is read together with what follows.
    const wait = takesAtoms && !read && !ending && i === parts.length - 1 && i < MAX_MODEL_CALLS;
    if (wait && !job.save) break;
    if (read) {
      if (!cfg.debug) writeJson(path, { ...state, tried: toolCalls });
      try {
        const about = `A Claude Code session in the folder "${folder}"${repo ? `, repository ${repo}` : ""}. This part began ${at ?? "today"}.${claims.length ? `\n\nRecorded earlier in this session, do not repeat:\n${claims.map((c) => `- ${c}`).join("\n")}` : ""}`;
        const answer = await askClaude(part, schema, { claude: cfg.claude, model: cfg.atomsModel, about, redact: mask });
        usd += answer.usd ?? 0;
        const checked = checkAtoms(answer.atoms, part, { redact: mask, profile: me.grants?.write?.includes("profile"), at });
        checked.notes.forEach(log);
        atoms = checked.atoms;
      } catch (e) {
        log(`no atoms: ${e.message}`);
        // Tried again with more work to read. The end of the session saves in any case.
        if (!job.save) return;
      }
    }
    const sent = atoms.length ? await sendAtoms(cfg, { scope, session, context, messages, atoms, sources: state.sources }) : [];
    stored += sent.length;
    claims = [...claims, ...sent.map((a) => a.claim)].slice(-MAX_CLAIMS);
    if (!sent.length && messages.length) {
      const metadata = { source: "claude-code-hook", event: job.event, project: folder, part: i + 1, parts: parts.length, title: `Claude Code session in ${folder} (${job.event})` };
      const { id } = await post(cfg, "/v1/memory/episodes", { scope, sessionId: session.id, model, tEvent: unsaved.find((t) => t.at)?.at, messages, metadata });
      if (wait && id) state.sources = [...(state.sources ?? []), id].slice(-MAX_SOURCES);
    }
    if (cfg.debug) continue;
    state.sent += messages.length;
    state.offset = i === parts.length - 1 ? end : Math.max(state.offset, part.at(-1).end); // Never back before what is saved.
    if (!wait) delete state.sources;
    writeJson(path, { offset: state.offset, sent: state.sent, ...(wait ? { unread: from, sources: state.sources } : {}), ...(claims.length ? { claims } : {}), at: new Date().toISOString() });
    saved += messages.length;
    from = state.offset;
  }
  if (cfg.debug || (!saved && !stored)) return;
  const plural = (n, what) => `${n} ${what}${n === 1 ? "" : "s"}`;
  return `${plural(saved, "message")}${takesAtoms ? ` and ${plural(stored, "atom")}` : ""} to ${scope}${usd ? ` (about $${usd.toFixed(2)} of Claude)` : ""}`;
}

/** Whether a stretch is long enough for a model call. The last one of a session is when the person typed something in it. */
function worthReading(turns, ending) {
  if (!turns.some((t) => t.role)) return false;
  return turns.some((t) => t.tool) || turns.reduce((n, t) => n + t.content.length, 0) >= SHORT_CHARS || (ending && turns.some((t) => t.role === "user" && !t.foreign && !t.script && typed(t.content).trim()));
}

async function post(cfg, path, body) {
  if (!cfg.debug) return api(cfg, "POST", path, body);
  log(`would send to ${path}: ${JSON.stringify(body, null, 2)}`);
  return {};
}

/**
 * Sends atoms with their conversation and answers the ones that were stored. The server takes all or
 * none and names what is wrong, so the wrong ones are left out and the rest is sent again.
 * Without new messages they name the conversations they come from, saved before, in `sources`.
 * None when none is left, or atoms were switched off meanwhile: then the conversation is not stored either.
 */
async function sendAtoms(cfg, { scope, session, context, messages, atoms, sources = [] }) {
  const target = scope.startsWith("project:") ? { project: scope.slice(8) } : { scope };
  for (let left = atoms, tries = 0; left.length && tries < 3; tries++) {
    try {
      const body = messages.length ? { transcript: { messages }, atoms: left } : { atoms: left.map((a) => ({ ...a, links: [...(a.links ?? []).slice(0, MAX_SOURCES), ...sources.map((to) => ({ to, rel: "source" }))] })) };
      await post(cfg, "/v1/memory/atoms", { ...target, session, context, ...body });
      return left;
    } catch (e) {
      if (e.status !== 400 && e.status !== 404) throw e;
      const wrong = new Set((e.errors ?? []).map((x) => x.atom));
      for (const x of e.errors ?? []) log(`atom ${x.atom + 1} left out, ${x.field}: ${x.message}`);
      if (!wrong.size || wrong.has(-1)) {
        log(e.message);
        return [];
      }
      left = tie(left.filter((_, i) => !wrong.has(i)));
    }
  }
  return [];
}

// ------------------------------------------------------------------ start

// Stopped by an error or not: Claude Code never sees anything but success.
const job = env.RHIZOME_HOOK_JOB;
delete env.RHIZOME_HOOK_JOB;
(job ? work(JSON.parse(job), loadConfig()) : hook())
  .catch((e) => log(e.message || String(e)))
  .finally(() => process.stdout.write("", () => process.exit(0)));
