// SPDX-License-Identifier: MIT
//
// The story of one memory, in the order it happened: where it came from, what it took the place of, who
// stood behind it, what became of it, and which agents were given it. Built from what the detail of a note
// already holds (its links, its origin, the journal, the ledger), so the panel can say why a memory exists.

import { importedFrom } from "./assistants";
import type { Detail, DreamChange, Neighbour } from "./types";

export interface Step {
  /** What happened, as the start of a sentence: "learned from a conversation". */
  what: string;
  /** The other memory or conversation in this step: its id opens it. */
  ref?: { id: string; label: string };
  /** ISO time, where the step has one. */
  when?: string;
  /** Extra words after the sentence: "3 times", "told about the change on …". */
  note?: string;
  /** This step ended the memory's use: it reads as a warning. */
  ended?: boolean;
}

/** Link kinds the story tells; the panel lists only the others under "connected". */
export const STORY_KINDS = new Set(["derived_from", "supersedes", "merged_into", "reworded_from", "rolls_up"]);

const ORIGIN: Record<string, string> = {
  user: "you wrote it here",
  agent: "an agent wrote it down",
  extracted: "taken from a conversation",
  reflection: "written during reflection",
  import: "imported",
};

const times = (n: number) => (n === 1 ? "once" : `${n} times`);

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });

/** Whose words a newer note is in, where that is known. */
const inWords = (n: Neighbour) =>
  n.saidBy === "user" ? "in your own words" : n.saidBy === "file" ? importedFrom(n.agent, "from a folder you brought in") : n.saidBy === "website" ? "kept from a website" : n.saidBy === "agent" && n.agent ? `reported by ${n.agent}` : undefined;

/** Why a note was replaced: the answer to a changed reason, what dreaming said, or whose words the newer one is in. */
function cause(newer: Neighbour, row: DreamChange | undefined): string | undefined {
  if (row?.action === "reason") return "you decided again after a reason changed";
  if (row) return row.reason ? `dreaming: ${row.reason}` : "by dreaming";
  return inWords(newer);
}

export function storyOf(detail: Extract<Detail, { type: "note" | "chunk" }>): Step[] {
  const { item, neighbours } = detail;
  const of = (kind: string, direction: Neighbour["direction"]) => neighbours.filter((n) => n.kind === kind && n.direction === direction);
  const ref = (n: Neighbour) => ({ id: n.id, label: n.label ?? n.id });
  const steps: Step[] = [];

  const sources = of("derived_from", "out");
  for (const n of sources) steps.push({ what: "learned from a conversation", ref: ref(n) });
  if (sources.length === 0) steps.push({ what: `${ORIGIN[item.origin] ?? item.origin}, by ${item.agent} (${item.provider})`, when: item.tEvent });
  else steps.push({ what: `written down by ${item.agent} (${item.provider})`, when: item.tEvent });

  for (const n of of("reworded_from", "out")) steps.push({ what: "reworded from", ref: ref(n) });
  const trail = detail.trail ?? [];
  for (const n of of("supersedes", "out")) {
    const answer = trail.find((c) => c.action === "reason" && c.made === item.id && c.note === n.id);
    steps.push({ what: "took the place of", ref: ref(n), when: n.at, note: answer && cause(n, answer) });
  }
  for (const n of of("merged_into", "in")) steps.push({ what: "absorbed a note that said the same", ref: ref(n) });
  for (const n of of("rolls_up", "out")) steps.push({ what: "lists", ref: ref(n) });
  for (const n of of("rolls_up", "in")) steps.push({ what: "listed in the summary", ref: ref(n) });

  if (item.confirmations > 1) steps.push({ what: "said or confirmed again", note: times(item.confirmations - 1) });

  for (const d of detail.deliveredTo ?? []) {
    steps.push({
      what: `given to ${d.agent} (${d.provider})`,
      when: d.firstAt,
      note: [d.times > 1 ? `${times(d.times)}, last on ${new Date(d.lastAt).toLocaleDateString()}` : "", d.correctedAt ? `told that it changed on ${new Date(d.correctedAt).toLocaleDateString()}` : ""].filter(Boolean).join("; ") || undefined,
    });
  }

  // A decision whose reason changed: what changed, and that it was kept. A new decision ends the story below.
  for (const c of trail.filter((c) => c.action === "reason" && c.note === item.id)) {
    steps.push({
      what: c.other ? "a reason changed" : "a reason was forgotten",
      when: c.at,
      ref: c.other && c.after ? { id: c.other, label: c.after } : undefined,
      note: c.state === "declined" ? `you kept the decision${c.answered_at ? ` on ${day(c.answered_at)}` : ""}` : undefined,
    });
  }

  for (const n of of("reworded_from", "in")) steps.push({ what: "reworded as", ref: ref(n), when: n.at, ended: true });
  for (const n of of("merged_into", "out")) steps.push({ what: "merged into", ref: ref(n), when: n.at, note: cause(n, trail.find((c) => c.action === "merge" && c.other === n.id)), ended: true });
  for (const n of of("supersedes", "in")) {
    steps.push({ what: "replaced by", ref: ref(n), when: n.at, note: cause(n, trail.find((c) => (c.action === "reason" ? c.made : c.action === "supersede" && c.other) === n.id)), ended: true });
  }
  return steps;
}
