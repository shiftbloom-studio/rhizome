// SPDX-License-Identifier: MIT
//
// One project of the memory, sorted for reading from top to bottom (ProjectPaper.tsx): what was decided and why, what
// is open, what contradicts each other, what else is noted, and what no longer holds. Built from the export, no model.

import { importedFrom } from "./assistants";
import type { DreamChange, Wall } from "./types";

/** A note as the export holds it (toItem in src/memory-object.ts). */
export interface PaperNote {
  id: string;
  kind: string;
  scope: string;
  content: string;
  noteKind: string | null;
  trust: string;
  agent: string;
  tEvent: string;
  status: string;
  author: { name: string } | null;
  saidBy: "user" | "file" | "website" | "agent" | null;
  supersededBy: string | null;
  validFrom: string | null;
  validTo: string | null;
  /** When it was replaced. */
  expiredAt?: string | null;
}
interface PaperLink { src: string; dst: string; kind: string; at: string }
export interface PaperLoop { id: string; scope: string; content: string; agent: string; createdAt: string; dueAt: string | null; closedAt: string | null; outcome?: string | null }
/** What the paper needs of the memory: two sections of the export and the open questions. */
export interface PaperData {
  items: PaperNote[];
  links: PaperLink[];
  loops: PaperLoop[];
  questions: DreamChange[];
  walls: Wall[];
}

export interface Reason {
  note: PaperNote;
  /** Whether it still holds: it was not replaced and has not run out. */
  holds: boolean;
  /** The note that took its place since, when the decision does not rest on that one yet. */
  now: PaperNote | null;
}
export interface Decision {
  note: PaperNote;
  reasons: Reason[];
  /** Reasons that stand in another part of the memory and were left out. */
  leftOut: number;
  /** A reason changed or was forgotten, and nobody has said yet whether the decision stands. */
  asked: boolean;
}
export interface Past {
  note: PaperNote;
  /** When it stopped holding, where that is known. */
  until: string | null;
  /** What holds instead. Null when it only ran out, or its successor is not shown. */
  now: PaperNote | null;
  /** Its successor stands in another part of the memory and was left out. */
  leftOut: boolean;
}
export interface Paper {
  decisions: Decision[];
  loops: PaperLoop[];
  /** Each note that contradicts others, with those others. */
  disputes: { note: PaperNote; others: PaperNote[]; leftOut: number }[];
  /** Current notes that stand nowhere above, by kind. */
  rest: { kind: string; notes: PaperNote[] }[];
  past: Past[];
  /** Earlier wordings and merged duplicates: they say nothing the paper does not say already. */
  wordings: number;
  /** Notes of the project that hold today. */
  current: number;
  /** Notes from other parts of the memory that this project's notes point to and that may be added. */
  outside: number;
}

const newestFirst = (a: PaperNote, b: PaperNote) => b.tEvent.localeCompare(a.tEvent) || a.id.localeCompare(b.id);
/** The order the kinds are read in; any other kind follows. */
export const KINDS = ["fact", "preference", "learning"];

/** One project's notes and how to follow them. `outside`: whether notes of other scopes are shown where this project's notes point to them. What stands behind another wall never is. */
export function readerOf(data: PaperData, scope: string, outside: boolean, today: number) {
  const byId = new Map(data.items.filter((i) => i.kind === "note").map((i) => [i.id, i]));
  const own = [...byId.values()].filter((n) => n.scope === scope).sort(newestFirst);
  const replaced = (n: PaperNote) => n.status === "superseded";
  const holds = (n: PaperNote) => !replaced(n) && !(n.validTo && Date.parse(n.validTo) <= today);
  const wallOf = (s: string) => data.walls.find((w) => w.scopes.includes(s))?.name;
  const foreign = new Set<string>();
  const shown = (n: PaperNote) => {
    if (n.scope === scope) return true;
    const wall = wallOf(n.scope);
    if (wall !== undefined && wall !== wallOf(scope)) return false;
    foreign.add(n.id);
    return outside;
  };

  const into = Map.groupBy(data.links, (l) => l.dst);
  const from = Map.groupBy(data.links, (l) => l.src);
  /** The note that stands in for this one today: itself, unless it was replaced. */
  const latest = (n: PaperNote): PaperNote => {
    const seen = new Set<string>();
    let at = n;
    for (let next = byId.get(at.supersededBy ?? ""); next && !seen.has(next.id); next = byId.get(at.supersededBy ?? "")) {
      seen.add(at.id);
      at = next;
    }
    return at;
  };
  return { byId, own, replaced, holds, foreign, shown, into, from, latest };
}

export function paperOf(data: PaperData, scope: string, outside: boolean, today: number): Paper {
  const { byId, own, replaced, holds, foreign, shown, into, from, latest } = readerOf(data, scope, outside, today);
  const waiting = new Set(data.questions.filter((q) => q.action === "reason").map((q) => q.note));
  const decisions = own.filter((n) => holds(n) && n.noteKind === "decision").map((note): Decision => {
    const all = (into.get(note.id) ?? []).filter((l) => l.kind === "supports").flatMap((l) => byId.get(l.src) ?? []);
    const ids = new Set(all.map((r) => r.id));
    // A version of a reason the decision was kept with: its current version is a reason too (decisionCard in src/memory-object.ts).
    const reasons = all.filter((r) => !(replaced(r) && ids.has(latest(r).id)));
    const kept = reasons.filter(shown);
    return {
      note,
      reasons: kept.map((r) => {
        const now = latest(r);
        return { note: r, holds: holds(r), now: now !== r && holds(now) && shown(now) ? now : null };
      }),
      leftOut: reasons.length - kept.length,
      asked: waiting.has(note.id),
    };
  });

  const disputes: Paper["disputes"] = [];
  const paired = new Set<string>();
  for (const note of own) {
    if (note.status !== "disputed" || !holds(note) || paired.has(note.id)) continue;
    const ends = [...(from.get(note.id) ?? []), ...(into.get(note.id) ?? [])].filter((l) => l.kind === "contradicts").map((l) => (l.src === note.id ? l.dst : l.src));
    const others = [...new Set(ends)].flatMap((id) => byId.get(id) ?? []).filter(holds);
    const kept = others.filter(shown);
    disputes.push({ note, others: kept, leftOut: others.length - kept.length });
    // Said once: the other side of a pair does not come again, unless it contradicts a third note.
    for (const o of kept) if (![...(from.get(o.id) ?? []), ...(into.get(o.id) ?? [])].some((l) => l.kind === "contradicts" && l.src !== note.id && l.dst !== note.id)) paired.add(o.id);
  }

  const past: Past[] = [];
  let wordings = 0;
  for (const note of own) {
    if (holds(note)) continue;
    if (!replaced(note)) {
      past.push({ note, until: note.validTo, now: null, leftOut: false });
      continue;
    }
    const same = (into.get(note.id) ?? []).some((l) => l.kind === "reworded_from") || (from.get(note.id) ?? []).some((l) => l.kind === "merged_into");
    if (same) {
      wordings++;
      continue;
    }
    const now = latest(note);
    const known = now !== note && holds(now);
    const at = (into.get(note.id) ?? []).find((l) => l.kind === "supersedes")?.at;
    past.push({ note, until: note.validTo ?? at ?? null, now: known && shown(now) ? now : null, leftOut: known && !shown(now) });
  }

  const above = new Set([...decisions.flatMap((d) => [d.note.id, ...d.reasons.map((r) => r.note.id)]), ...disputes.flatMap((d) => [d.note.id, ...d.others.map((o) => o.id)])]);
  const kinds = Map.groupBy(own.filter((n) => holds(n) && !above.has(n.id)), (n) => (KINDS.includes(n.noteKind ?? "") ? n.noteKind! : "note"));
  return {
    decisions,
    loops: data.loops.filter((l) => l.scope === scope && !l.closedAt).sort((a, b) => (a.dueAt ?? "9").localeCompare(b.dueAt ?? "9") || a.createdAt.localeCompare(b.createdAt)),
    disputes,
    rest: [...KINDS, "note"].flatMap((kind) => (kinds.has(kind) ? [{ kind, notes: kinds.get(kind)! }] : [])),
    past,
    wordings,
    current: own.filter(holds).length,
    outside: foreign.size,
  };
}

/** Who stands behind a note, in words that still say it on a printed page: "you" would be whoever holds the paper. */
export function whoSaid(n: PaperNote, owner: string): string {
  if (n.author) return `${n.author.name || "a colleague"} wrote it`;
  if (n.saidBy === "user") return `${owner} typed it`;
  const confirmed = n.trust === "user_confirmed" ? `, ${owner} confirmed it` : "";
  if (n.saidBy === "file") return `${importedFrom(n.agent, `from a file ${owner} brought in`)}${confirmed}`;
  if (n.saidBy === "website") return `${owner} kept it from a website${confirmed}`;
  if (n.trust === "user_explicit") return `${owner}'s words, reported by ${n.agent}`;
  if (confirmed) return `${n.agent} noted it${confirmed}`;
  return n.trust === "tool" ? `${n.agent} took it from a tool` : `${n.agent} concluded it, not confirmed`;
}

// ---- the address of a paper. It names the project only, and only the signed-in person's own memory is read for it.

export const paperHash = (scope: string | null) => `#paper=${scope ? encodeURIComponent(scope) : ""}`;
/** The project the address asks for, "" for the list of projects, or null when it asks for no paper. */
export const paperIn = (hash: string): string | null => new URLSearchParams(hash.replace(/^#/, "")).get("paper");
