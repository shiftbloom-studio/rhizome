// SPDX-License-Identifier: MIT
//
// What goes into a memory and comes out of it: the types of MemoryObject and its parts.

import type { FieldError } from "../atoms";
import type { WrittenAtom } from "../atom-store";
import type { DeletionNotice } from "../receipts";
import type { Floor } from "../floors";
import type { HandedFact, Sorting } from "../handed";
import type { Tracked } from "../walls";
import type { RecordRow } from "../records";

export type Trust = "user_explicit" | "user_confirmed" | "agent_inference" | "tool";
export const TRUST_LEVELS: Trust[] = ["user_explicit", "user_confirmed", "agent_inference", "tool"];
export type NoteKind = "preference" | "decision" | "fact" | "learning" | "note";
export const NOTE_KINDS: NoteKind[] = ["preference", "decision", "fact", "learning", "note"];

export interface EpisodeInput {
  scope: string;
  sessionId?: string;
  model?: string;
  tEvent?: number;
  messages?: { role: string; content: string }[];
  text?: string;
  metadata?: Record<string, unknown>;
  /** How a conversation is cut for search: "fixed" (1,200 characters) or "rounds". Default: the CHUNKING variable, else "fixed". */
  chunking?: "fixed" | "rounds";
  /** Set for conversations an agent saves itself (MCP save_conversation), see walls rule 3. */
  track?: Tracked;
  /** What the agent that saves it took from it (src/handed.ts). No model reads the conversation then, also when the list is empty. */
  facts?: HandedFact[];
}

export interface NoteInput {
  scope: string;
  content: string;
  kind?: NoteKind;
  trust?: Trust;
  /** Text the person marked on a website and kept, set by the explorer (web/src/Keep.tsx). */
  website?: boolean;
  model?: string;
  tEvent?: number;
  /** Set for notes an agent writes from a conversation (MCP remember), see walls rule 3. */
  track?: Tracked;
  /** The person who wrote it, when that is not the holder of this memory. Set by rhizome itself, never taken from a request. */
  author?: Author;
  /** Ids of the notes a decision rests on (kind `decision` only). */
  reasons?: string[];
  /** When it stops holding, for something that is only meant for a while. */
  validTo?: number;
  /** Fields for the atom beside the note, as `record` takes them. */
  atom?: Record<string, unknown>;
  /** How it relates to an older note, whom it is about and how it is filed, from the agent that writes it (src/handed.ts). */
  sorting?: Sorting;
}

/** A person other than the holder who wrote a note. Whose hand a note is in (typed or reported) is a separate fact. */
export interface Author {
  id: string;
  name: string;
}

export interface RecordAtomsInput {
  /** Raw atoms as sent. Each may say where it goes: scope "profile", "project" or "private". */
  atoms: unknown[];
  /** Where atoms without a scope of their own go. */
  scope: string;
  /** The project the work was in. */
  project?: string;
  /** What holds for every atom that does not say otherwise. */
  context?: { machine?: unknown; agent?: unknown; project?: unknown; repo?: unknown };
  sessionId?: string;
  model?: string;
  /** Kept as a conversation, which the atoms then name as their source. */
  transcript?: { messages?: { role: string; content: string }[]; text?: string };
  track?: Tracked;
}

/** A problem with one atom: its place in the list, and the field. */
export type AtomError = FieldError & { atom: number; ref?: string };
export type RecordAtomsResult =
  | { ok: true; atoms: WrittenAtom[]; episode?: string; /** Scopes atoms were meant for but kept out of by a wall. */ walled?: string[] }
  | { ok: false; errors: AtomError[] };

export interface RecallInput {
  query: string;
  scopes: string[];
  limit?: number;
  budgetTokens?: number;
  rerank?: boolean;
  /** Up to four more wordings or parts of the question, supplied by the calling agent. */
  queries?: string[];
  /** Time window supplied by the calling agent, epoch milliseconds (from inclusive, to exclusive). */
  from?: number;
  to?: number;
  /** Recall steps for this request (see RECALL_FEATURES). Default: the RECALL_FEATURES variable, or all steps without it. */
  features?: string[];
  /**
   * With the turns step: false returns plain excerpts, ranked, instead of turn
   * cards (for callers that score the ranking itself, such as the benchmark).
   */
  cards?: boolean;
  /** Time that words like "last week" are read against (epoch milliseconds). Default: now. */
  referenceTime?: number;
  /**
   * Recall as of this time (epoch milliseconds): notes that were true then,
   * including ones replaced since, and excerpts from before it.
   */
  asOf?: number;
  /** Also finds interim notes that have faded (src/interim.ts), for the person's own search. */
  faded?: boolean;
  /**
   * Scopes the call named. Walled projects not in this list are left out (see walls.ts).
   * Leave it out when every requested scope was asked for explicitly.
   */
  named?: string[];
  /** Set for calls from an agent's conversation (MCP): applies walls rule 2. */
  track?: Tracked;
}

export interface RecallEvidence {
  id: string;
  episodeId: string;
  content: string;
  tEvent: string;
}

export interface RecallResult {
  items: MemoryItem[];
  text: string;
  tookMs: number;
  sources: Record<string, number>;
  /** Set when the abstain step ran: true when nothing was relevant enough to return. */
  abstained?: boolean;
  /** The time window recall was limited to, if any. */
  window?: { from: string; to: string | null; source: "agent" | "query"; text?: string };
  /** Set when recall ran as of a past time. */
  asOf?: string;
  /** What was left out and why, for the calling agent (walls). */
  notices?: string[];
  /** Ledger: what changed in memory this connector was given earlier, told once. */
  corrections?: string[];
  /** Recall step "records": every note filed under the kinds of thing the query asks for (src/records.ts). */
  records?: RecordGroup[];
  /** The profile and the named project's summary, for a conversation that recalls without having loaded its context. */
  brief?: string;
}

export interface RecordGroup {
  label: string;
  /** Rows on file for the label, before the cap. */
  total: number;
  rows: RecordRow[];
}

export interface MemoryItem {
  id: string;
  /** `atom`: a claim with typed fields (docs/atoms.md). Its content is the claim and, in brackets, what its fields add. */
  kind: "chunk" | "note" | "atom";
  scope: string;
  content: string;
  /** Atoms only: the claim alone. */
  claim?: string;
  /** The kind of a note or the mode of an atom. */
  noteKind: string | null;
  trust: string;
  agent: string;
  provider: string;
  episodeId: string | null;
  tEvent: string;
  status: string;
  origin: string;
  /** Who wrote it, or null for the holder of this memory. */
  author: Author | null;
  /** Notes only: whose hand it is in, see saidBy. */
  saidBy: SaidBy | null;
  importance: number;
  confirmations: number;
  supersededBy: string | null;
  /** When the fact became true. */
  validFrom: string | null;
  /** When it stopped being true; null while it still holds. */
  validTo: string | null;
  /** When rhizome stopped treating this row as current (replaced or merged); null while current. */
  expiredAt: string | null;
  /** Interim notes only (src/interim.ts): from when on it is no longer handed out. */
  fadesAt?: string;
  score?: number;
  /** Recall only: how sure rhizome is that this result is relevant, 0 to 1. */
  confidence?: number;
  /** Recall only (evidence step): the source excerpt this note was extracted from. */
  evidence?: RecallEvidence;
  /**
   * Recall only (turns step): this item is a turn card, and these are the turns
   * of the conversation it shows, in order. `content` joins them by line breaks.
   */
  parts?: string[];
}

export interface GraphNode {
  id: string;
  type: "note" | "episode" | "entity";
  label: string;
  scope: string | null;
  kind: string | null;
  trust: string | null;
  status: string | null;
  importance: number;
  agent: string | null;
  provider: string | null;
  t: string | null;
  weight: number;
  /** Notes only: when dreaming last read the note, or null when it never has. */
  dreamed_at?: string | null;
  /** Notes only: the floor above the ground it stands on (src/floors.ts); absent on single notes. */
  floor?: Floor;
  /** The topic it stands on (src/map.ts), in answers for one district or for named ids. */
  topic?: string;
  /** Notes only: whose hand it is in, see saidBy. */
  said_by?: SaidBy;
  /** Notes only, in answers that compare with an earlier time: new or reworded since then. */
  changed?: boolean;
}

export interface GraphEdge {
  source: string;
  target: string;
  kind: string;
  weight: number;
}

export interface Block {
  scope: string;
  label: string;
  value: string;
  description: string | null;
  charLimit: number;
  version: number;
  updatedAt: string;
  updatedBy: string;
}

/** What a delete touched: how many rows went, the episodes whose fact keys need a rebuild, and earlier versions that are current again. */
export interface Forgotten {
  deleted: number;
  episode?: string;
  note?: string;
  still?: string[];
  /** The notes and atoms with the same words that went too (`equal: "delete"`). */
  also?: string[];
  /** Then the key cannot read every scope, so the same words may be kept where it did not look. */
  unchecked?: true;
  receipt?: DeletionNotice | null;
}

/** What dreaming can do to a note, as the dream journal names it. */
/** "import" is no dreaming: a folder a person brought in, listed in the journal so it can be taken back. */
/** "move" is no dreaming either: the person moved a note out of a project (src/move.ts), listed so it can be taken back. */
/** "reason" is no dreaming either: a reason of a decision was replaced or forgotten, and its owner is asked. */
/** "missing" is what the person set aside on their checklist (src/checklist.ts). The journal does not list it. */
export type DreamAction = "merge" | "supersede" | "rewrite" | "kind" | "rollup" | "import" | "reason" | "move" | "missing" | "relate";

/** What the person does with a finding of their checklist; `reopen` takes "handed" and "dismissed" back. */
export type Settle = { do: "answer"; text: string } | { do: "hand" } | { do: "dismiss"; why: string } | { do: "reopen" };

/** The person's answer when a reason of a decision changed: it stands as it is, or it reads differently now. */
export type ReasonAnswer = { answer: "keep" } | { answer: "revise"; content: string };

/** What became of the facts an agent handed in. */
export interface HandedIn {
  /** Facts by what they did: stored as new, replaced an older note, disputes one, or says what one said already. */
  counts: Record<"new" | "update" | "contradicts" | "same", number>;
  /** Named notes that could not be used: not there, not current, or in another scope. The fact was stored as new. */
  unknown?: string[];
  /** Facts that stay behind a wall until the person releases them. */
  held?: number;
  /** Fields of atoms left out as not valid here. */
  ignored?: string[];
  /** Notes that are stored now, each with older ones that share its words and were not named. */
  close?: CloseNotes[];
}

export interface CloseNotes {
  id: string;
  content: string;
  older: { id: string; content: string }[];
}

/** The export sections that come page by page beside exportPage (see exportSection). */
export const EXPORT_SECTIONS = ["conversations", "audit", "links", "dreams", "ledger", "chain", "atoms"] as const;
export type ExportSection = (typeof EXPORT_SECTIONS)[number];

/**
 * Who said a note, as far as rhizome saw it itself: `user` typed it in the explorer, `file` came
 * from a folder the person brought in there, `website` is text they marked on a website and kept,
 * `agent` reported it. Only the explorer's own sign-in
 * counts for the person: what an agent files as said by them (trust user_explicit) is still the
 * agent's report, and so is a note of a connector that calls itself "web".
 */
export type SaidBy = "user" | "file" | "website" | "agent";
