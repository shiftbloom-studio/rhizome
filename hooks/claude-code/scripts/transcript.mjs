// SPDX-License-Identifier: MIT
//
// Reads what is new in a Claude Code session file (JSON lines): what the person and Claude wrote,
// and one line per command or edit. Tool output, file contents, thinking and sub-agents stay out.

import { closeSync, fstatSync, openSync, readSync } from "node:fs";

const MAX_MESSAGE_CHARS = 40_000;
const MAX_COMMAND_CHARS = 4000; // shortened once it is masked, so no cut leaves half a key

// Removes harness noise that is not part of what the person or Claude said.
function clean(text) {
  return text
    .replace(/<(system-reminder|local-command-stdout|local-command-stderr|command-message|task-notification|bash-stdout|bash-stderr)>[\s\S]*?<\/\1>/g, "")
    .trim();
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n\n");
}

/** What a tool call did, without its content. null for calls that only look something up. */
function describe(call) {
  const input = call.input ?? {};
  if (call.name === "Bash" || call.name === "PowerShell") return `ran: ${String(input.command ?? "").replace(/\s+/g, " ").slice(0, MAX_COMMAND_CHARS)}`;
  if (["Edit", "Write", "NotebookEdit"].includes(call.name)) return `changed: ${input.file_path ?? input.notebook_path ?? "a file"}`;
  return String(call.name).startsWith("mcp__") ? `used: ${call.name}` : null;
}

function readFrom(path, state) {
  const fd = openSync(path, "r");
  try {
    const { size } = fstatSync(fd);
    let from = state.offset ?? 0;
    // Up to 0.2 the state counted lines.
    const all = state.offset === undefined && state.line > 0;
    if (all) from = 0;
    if (from >= size) return { from, buf: Buffer.alloc(0) };
    const buf = Buffer.alloc(size - from);
    let got = 0;
    for (let n; got < buf.length && (n = readSync(fd, buf, got, buf.length - got, from + got)) > 0; ) got += n;
    if (!all) return { from, buf: buf.subarray(0, got) };
    let at = 0;
    for (let i = 0; i < state.line && at >= 0; i++) at = buf.indexOf(10, at) + 1 || -1;
    return at < 0 ? { from: size, buf: Buffer.alloc(0) } : { from: at, buf: buf.subarray(at, got) };
  } finally {
    closeSync(fd);
  }
}

/**
 * Everything after `state`. `turns` are messages ({role, content, end}) and tool lines
 * ({tool, ok, end}) in order; `end` is the offset behind each, so a run can stop in between.
 * `start` is where the reading began, `until` an offset to stop at.
 */
export function readTranscript(path, state = {}, until = Infinity) {
  const { from, buf } = readFrom(path, state);
  const turns = [];
  const calls = new Map();
  let toolCalls = 0;
  let model;
  let end = from;
  for (let start = 0, nl; (nl = buf.indexOf(10, start)) >= 0; start = nl + 1) {
    if (from + nl + 1 > until) break;
    end = from + nl + 1;
    let entry;
    try {
      entry = JSON.parse(buf.toString("utf8", start, nl));
    } catch {
      continue;
    }
    const msg = entry.message;
    if ((entry.type !== "user" && entry.type !== "assistant") || !msg || entry.isMeta || entry.isSidechain || entry.isCompactSummary || entry.isApiErrorMessage) continue;
    if (entry.type === "assistant" && msg.model && msg.model !== "<synthetic>") model = msg.model;
    let text = clean(textOf(msg.content));
    if (text) {
      if (text.length > MAX_MESSAGE_CHARS) text = text.slice(0, MAX_MESSAGE_CHARS).replace(/\S{1,500}$/, "") + "\n[truncated]";
      const last = turns.at(-1);
      // Assistant replies arrive in several entries; merge consecutive ones.
      // Messages of other agents, channels and hooks stand in the session as the user's.
      const typed = entry.type === "assistant" || (entry.origin?.kind ?? "human") === "human";
      // `claude -p` in a script. An interactive session started from one says "typed" here, the desktop app and editors have another entrypoint.
      const script = entry.type === "user" && entry.entrypoint === "sdk-cli" && entry.promptSource === "sdk";
      if (last?.role === entry.type && typed === !last.foreign) {
        Object.assign(last, { content: `${last.content}\n\n${text}`, end });
        if (!script) delete last.script;
      } else turns.push({ role: entry.type, content: text, at: entry.timestamp, end, ...(typed ? {} : { foreign: true }), ...(script ? { script } : {}) });
    }
    for (const b of Array.isArray(msg.content) ? msg.content : []) {
      if (b?.type === "tool_use") {
        toolCalls++;
        const tool = describe(b);
        if (!tool) continue;
        const line = { tool, ok: null, end };
        calls.set(b.id, line);
        turns.push(line);
      } else if (b?.type === "tool_result" && calls.has(b.tool_use_id)) {
        calls.get(b.tool_use_id).ok = b.is_error !== true;
      }
    }
  }
  return { turns, toolCalls, model, start: from, end };
}

/** The messages alone, neighbours of one role merged, as rhizome stores them. */
export function messagesOf(turns) {
  const out = [];
  for (const t of turns) {
    if (!t.role) continue;
    if (out.at(-1)?.role === t.role) out.at(-1).content += `\n\n${t.content}`;
    else out.push({ role: t.role, content: t.content });
  }
  return out;
}

/** Splits turns into parts that each fit into one request. */
export function split(turns, maxTurns, maxChars) {
  const parts = [];
  let cur = [];
  let chars = 0;
  let messages = 0;
  for (const t of turns) {
    const size = (t.content ?? t.tool).length;
    if (cur.length && ((t.role && messages >= maxTurns) || chars + size > maxChars)) {
      parts.push(cur);
      cur = [];
      chars = messages = 0;
    }
    cur.push(t);
    chars += size;
    if (t.role) messages++;
  }
  if (cur.length) parts.push(cur);
  return parts;
}
