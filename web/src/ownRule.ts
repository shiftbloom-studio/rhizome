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

interface Condition { path: string; op: "contains" | "regex"; value: string }
export interface OwnRule { says: string; action: RuleAction; when: { tool: string; all: Condition[] }[] }
export interface SampleCall { tool_name: string; tool_input: Record<string, string> }

/** An order holds 10 clauses of 8 conditions. A file line takes two clauses. */
const MAX_LINES: Record<RuleKind, number> = { command: 10, file: 5, tool: 10 };
const MAX_WORDS = 8;
const MAX_LINE = 150;
export const MAX_SAMPLES = 10;

const linesOf = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);
const plain = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A whole word anywhere in the text: "rm" is not found in "format", and "-f" is not found in "--force".
 * In JSON a line break is written \n, so a word right after one counts as whole too.
 */
function word(w: string, json: boolean): string {
  const start = /^\w/.test(w) ? (json ? "(\\b|\\\\[nrt])" : "\\b") : w.startsWith("-") ? (json ? "(^|[^\\w-]|\\\\[nrt])" : "(^|[^\\w-])") : "";
  return `${start}${plain(w)}${/\w$/.test(w) ? "\\b" : ""}`;
}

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

  const rule = (when: OwnRule["when"]): OwnRule => ({ says, action: draft.action, when });
  if (draft.kind === "command") return rule(lines.map((l) => ({ tool: "@shell", all: words(l, "text") })));
  if (draft.kind === "file") {
    return rule(lines.flatMap((l) => [
      { tool: "@write", all: [{ path: "file", op: "contains" as const, value: l }] },
      // Codex writes files with a patch that names them in its text.
      { tool: "apply_patch", all: [{ path: "text", op: "regex" as const, value: `\\*\\*\\* (Add File|Update File|Delete File|Move to): [^\\n\\\\]*${plain(l)}` }] },
    ]));
  }
  const name = draft.tool.trim();
  if (!name) return "Say which tool the rule is about.";
  if (!/^[A-Za-z0-9_:. -]+$/.test(name) || !/[A-Za-z0-9]/.test(name) || name.length > MAX_LINE) return "A tool's name has only letters, digits and _ - : . in it.";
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
