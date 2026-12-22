// SPDX-License-Identifier: MIT
// From the form a person fills in to a standing order (src/orders.ts): plain words in, clauses and patterns
// out. Nobody sees a pattern on the way. No React, so tests can call it.

export type RuleKind = "command" | "file" | "tool";
export type RuleAction = "deny" | "ask" | "warn";

export interface RuleDraft {
  says: string;
  kind: RuleKind;
  /** One case per line; a call that fits any line is one the rule is about. */
  cases: string;
  /** The tool's name or a part of it, for the kind "tool". */
  tool: string;
  action: RuleAction;
}

interface Condition { path: string; op: "regex"; value: string }
export interface OwnRule { says: string; action: RuleAction; when: { tool: string; all: Condition[] }[] }
export interface SampleCall { tool_name: string; tool_input: Record<string, string> }

/** An order holds 10 clauses of 8 conditions. A file line takes two clauses. */
const MAX_LINES: Record<RuleKind, number> = { command: 10, file: 5, tool: 10 };
const MAX_WORDS = 8;
const MAX_LINE = 150;
export const MAX_SAMPLES = 10;

const linesOf = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);
const plain = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A pattern in an order can have this many characters (src/orders.ts). */
const MAX_PATTERN = 300;
/** Below this many letters or digits in a row, a line or a tool's name is found in nearly every call. */
const MIN_RUN: Record<RuleKind, number> = { command: 2, file: 2, tool: 3 };
const longestRun = (text: string) => Math.max(0, ...(text.match(/[\p{L}\p{N}]+/gu) ?? []).map((r) => r.length));

/**
 * A whole word anywhere in the text, where "-" belongs to a word: "rm" is not found in "format" or "rm-old",
 * and "--force" is not found in "--force-with-lease". In JSON a line break is written \n, so a word right
 * after one counts as whole too.
 */
function word(w: string, json: boolean): string {
  const start = /^[\w-]/.test(w) ? `(^|[^\\w-]${json ? "|\\\\[nrt]" : ""})` : "";
  return `${start}${plain(w)}${/[\w-]$/.test(w) ? "([^\\w-]|$)" : ""}`;
}

/** Part of a path. Agents on Windows write it with backslashes, whichever way the person wrote it. */
const pathPart = (line: string) => line.split(/[\\/]/).map(plain).join("[\\\\/]");

const words = (line: string, path: string): Condition[] =>
  [...new Set(line.split(/\s+/))].map((w) => ({ path, op: "regex", value: word(w, path !== "text") }));

/** The rule behind the form, or what is still missing, in words for the person. */
export function ruleOf(draft: RuleDraft): OwnRule | string {
  const says = draft.says.trim();
  const lines = linesOf(draft.cases);
  if (!says) return "Write the rule in your words first.";
  if (draft.kind === "command" && !lines.length) return "Say which commands the rule is about.";
  if (draft.kind === "file" && !lines.length) return "Say which files the rule is about.";
  if (lines.length > MAX_LINES[draft.kind]) return `At most ${MAX_LINES[draft.kind]} lines fit in one rule. Write a second rule for the rest.`;
  if (lines.some((l) => l.length > MAX_LINE)) return `A line can have ${MAX_LINE} characters.`;
  if (draft.kind !== "file" && lines.some((l) => words(l, "text").length > MAX_WORDS)) return `A line can have ${MAX_WORDS} different words.`;

  if (lines.some((l) => longestRun(l) < MIN_RUN[draft.kind]) && draft.kind !== "tool") return "A line is so short that it would stop nearly everything. Write more of it.";

  const rule = (when: OwnRule["when"]): OwnRule | string =>
    when.some((c) => c.all.some((x) => x.value.length > MAX_PATTERN)) ? "A line is too long. Write less of it." : { says, action: draft.action, when };
  if (draft.kind === "command") return rule(lines.map((l) => ({ tool: "@shell", all: words(l, "text") })));
  if (draft.kind === "file") {
    return rule(lines.flatMap((l) => [
      { tool: "@write", all: [{ path: "file", op: "regex" as const, value: pathPart(l) }] },
      // Codex writes files with a patch that names them in its text.
      { tool: "apply_patch", all: [{ path: "text", op: "regex" as const, value: `\\*\\*\\* (Add File|Update File|Delete File|Move to): [^\\n]*${pathPart(l)}` }] },
    ]));
  }
  const name = draft.tool.trim();
  if (!name) return "Say which tool the rule is about.";
  if (!/^[A-Za-z0-9_:. -]+$/.test(name) || name.length > MAX_LINE) return "A tool's name has only letters, digits and _ - : . in it.";
  if (longestRun(name) < MIN_RUN.tool) return "The tool's name is so short that it would stop nearly everything. Write more of it.";
  const tool = `*${name.replace(/\s+/g, "*")}*`;
  return rule(lines.length ? lines.map((l) => ({ tool, all: words(l, "tool_input") })) : [{ tool, all: [] }]);
}

/** The calls to try a rule on, one per line. For a tool, its name comes first and what it is given after it. */
export function samplesOf(kind: RuleKind, text: string): { line: string; call: SampleCall }[] {
  return linesOf(text).map((line): { line: string; call: SampleCall } => {
    if (kind === "command") return { line, call: { tool_name: "Bash", tool_input: { command: line } } };
    if (kind === "file") return { line, call: { tool_name: "Write", tool_input: { file_path: line } } };
    const [name = "", ...rest] = line.split(/\s+/);
    return { line, call: { tool_name: name, tool_input: rest.length ? { text: rest.join(" ") } : {} } };
  });
}
