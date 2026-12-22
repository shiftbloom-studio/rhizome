// SPDX-License-Identifier: MIT
//
// What a filled-in form of the page that deletes asks for (Deletion.tsx, docs/deletion.md), and how its answers read.
// The server finds, checks and deletes; here nothing is decided about what goes.

import { scopeLabel } from "./canopyData";

export type TargetKind = "conversation" | "note" | "claim" | "loop" | "summary" | "order";
export interface Target { kind: TargetKind; id: string }
export type Counts = Partial<Record<TargetKind | "excerpts", number>>;
export type Equal = "keep" | "delete";
export type Why =
  | "selected" | "goes_along" | "same_words"
  | "same_words_elsewhere" | "also_from_elsewhere" | "other_words" | "conversation_kept" | "edit_by_hand"
  | "similar" | "longer_word";
export interface Listed extends Target {
  scope: string;
  at: string | null;
  why: Why;
  text?: string;
  excerpts?: number;
}
export interface DryRun {
  hash: string;
  equal: Equal;
  targets: Target[];
  goes: Listed[];
  stays: Listed[];
  similar: Listed[];
  byMeaning: boolean;
  /** Matches that did not fit in this round. */
  left: number;
  counts: Counts;
  leftovers: { merged: number; current: number; unknown: number };
}
export interface RunResult {
  hash: string;
  repeated: boolean;
  deletedAt: string;
  counts: Counts;
  recoveryDays: number;
  recoveryEnds: string | null;
  receipt: boolean;
  pending: { raw: number; vectors: number };
}

export interface Form {
  /** Everything linked to a name, exact words, or all of one scope. */
  by: "name" | "text" | "scope";
  words: string;
  /** With words: only here. For `by: "scope"`: what goes as a whole. "" is everywhere. */
  scope: string;
  /** Days as the date fields give them, both included. */
  from: string;
  to: string;
  keepConversations: boolean;
}
export const EMPTY: Form = { by: "name", words: "", scope: "", from: "", to: "", keepConversations: false };

export interface Selection {
  name?: string;
  text?: string;
  scope?: string;
  from?: number;
  to?: number;
  keepConversations?: true;
  ids?: string[];
}

/** Midnight at the start of a day where the reader is, `after` days later. */
const midnight = (day: string, after = 0) => {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y!, m! - 1, d! + after).getTime();
};

/** What to look for, or what the form still lacks. Never a selection that is wider than the form says. */
export function selectionOf(f: Form, ids: readonly string[] = []): Selection | { lacks: string } {
  const words = f.words.trim();
  if (f.by === "scope" ? !f.scope : !words) return { lacks: f.by === "scope" ? "Pick what to delete." : "Write what it is about." };
  if (f.from && f.to && f.from > f.to) return { lacks: "The first day is after the last one." };
  return {
    ...(f.by === "scope" ? {} : { [f.by]: words }),
    ...(f.scope ? { scope: f.scope } : {}),
    ...(f.from ? { from: midnight(f.from) } : {}),
    ...(f.to ? { to: midnight(f.to, 1) } : {}),
    ...(f.keepConversations ? { keepConversations: true as const } : {}),
    ...(ids.length ? { ids: [...ids] } : {}),
  };
}

/** The words to type before a round is deleted: what it is about. */
export const toType = (f: Form) => (f.by === "scope" ? scopeLabel(f.scope) : f.words.trim().replace(/\s+/g, " "));
/** Whether they were typed. Capitals do not count, since phones set them on their own; a part of the words does not do. */
export function typed(f: Form, input: string): boolean {
  const plain = (s: string) => s.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
  return plain(input) !== "" && plain(input) === plain(toType(f));
}

const NAMES: [TargetKind, string, string][] = [
  ["conversation", "conversation", "conversations"],
  ["note", "note", "notes"],
  ["claim", "claim", "claims"],
  ["loop", "thing left to do", "things left to do"],
  ["summary", "summary", "summaries"],
  ["order", "rule for agents", "rules for agents"],
];
export const KINDS = NAMES.map(([kind]) => kind);
export const counted = (n: number, kind: TargetKind) => {
  const [, one, many] = NAMES.find(([k]) => k === kind)!;
  return `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
};
/** "2 conversations, 14 notes and 1 claim". Excerpts are parts of a conversation and not counted beside it. */
export function sum(counts: Counts): string {
  const parts = KINDS.flatMap((k) => (counts[k] ? [counted(counts[k], k)] : []));
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : (parts[0] ?? "nothing");
}
