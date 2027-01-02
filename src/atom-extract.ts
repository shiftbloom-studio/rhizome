// SPDX-License-Identifier: MIT
//
// Atoms from conversations that came without any (docs/atoms.md, "From conversations"). The
// extraction (FactExtraction.extract) asks once for facts; with atoms on, the same answer also
// carries the typed fields of each fact. This file is the part of the prompt that asks for them
// and the check that turns the answer into atoms. It is pure and calls no model.
//
// Whose words a claim is comes from here, not from the model: only a quote that a message of the
// person really holds makes an atom theirs.

import { activeFields, fold, GROUPS, offered, REASONS, validateAtom, type Field, type NormalAtom, type Registry, type Relation } from "./atoms";
import { EXTRACTION_PROMPT, type ExtractedFact } from "./intel";

/** Room for 12 facts with the fields of their atoms, about twice what facts alone take. */
export const ATOM_EXTRACTION_TOKENS = 6000;
/** Fields the server fills from the conversation and the fact, so the model is not asked for them. */
const KNOWN = new Set(["claim", "said_by", "machine", "agent", "project", "repo", "valid_from", "valid_to", "precision"]);
const LINKS: readonly Relation[] = ["because", "supports", "led_to", "part_of", "refines", "blocked_by"];
/** Shorter than this proves nothing: "yes" stands in every conversation. */
const MIN_QUOTE = 6;

/** The fields a model is asked for. */
export const askable = (registry: Registry) => activeFields(registry).filter((f) => !KNOWN.has(f.key) && (!f.filledBy || f.filledBy === "agent"));

/** What a model is told about a field. */
export function guide(f: Field): string {
  const type = f.values
    ? offered(f).map((v) => `${v.key} (${v.description.replace(/\.$/, "")})`).join(", ")
    : f.type === "scale" || f.type === "number"
      ? `number${f.min !== undefined && f.max !== undefined ? ` ${f.min} to ${f.max}` : ""}`
      : f.type === "date" ? "ISO date or time" : f.type === "entity" ? "name" : "text";
  const kind = f.type === "ref" ? `{"type","id"}, type: ${type}` : type;
  return `- ${f.group ? `${f.group}.` : ""}${f.key}${f.many !== undefined ? ` [list, at most ${f.many}]` : ""}: ${f.description} ${kind}`;
}

/** The extraction prompt that also asks for the fields of an atom. It starts with the plain one, unchanged. */
export function atomExtractionPrompt(registry: Registry): string {
  return `${EXTRACTION_PROMPT}

Every fact also gets "atom": an object with the fields below that the episode shows for this fact, so it can be found by them later. Example:
{"statement":"The user moved the shop's deploys to Friday because Mondays are busy.", ... ,"atom":{"user_quote":"let's deploy on fridays, mondays are too busy","mode":"decision","frame":{"subject":"shop deploys","predicate":"happen on","object":"Friday"},"status":"active","rationale":"mondays are too busy","topics":["deployment"],"links":[{"to":2,"rel":"because"}]}}
Rules for atom:
- Fill a field only when the episode shows its value. Leave out every other field, and what is assumed anyway: holder and source_kind next to user_quote, sensitivity general, certainty sure, occurred_at at the episode time. Health, money, family and conflicts are not general: they get sensitivity confidential and their sphere. Names and texts in English, except user_quote and what is copied from it.
- frame is short: subject and object are names, predicate is a verb. Fields written as a.b go into an object a.
- When trust is user_explicit, atom starts with user_quote: the person's own words from a [user] message that say this, one passage copied exactly, in their language. Without it the atom is thrown away. The statement may say no more than the quote. What an assistant proposed or reasoned is never the person's: give it a fact of its own.
- With user_quote, ${REASONS.slice(0, 3).join(", ")} hold only words copied from it.
- links: how this fact relates to others in "facts", as {"to":<position of the other fact in the list, from 0>,"rel":"${LINKS.join("|")}"}, read from this fact: because (its cause), supports (it is a reason for the other).
- An order for the task at hand ("only the sounds for now", "at most two helpers", "wait") is no rule: leave the whole fact out. When it holds until a known day, keep it with that day in valid_to.
- Never write passwords, keys or tokens.
Fields:
${askable(registry).map(guide).join("\n")}`;
}

/** What the server knows about a conversation. */
export interface Said {
  /** What the person typed, in the comparison form. Empty when nobody can tell who typed what. */
  words: string[];
  at: number;
  project?: string;
  registry: Registry;
}

const flat = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ").toLowerCase().trim();
const wordsOf = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const within = (text: string, words: string) => wordsOf(words) !== "" && ` ${wordsOf(text)} `.includes(` ${wordsOf(words)} `);
/** Whether a text holds these words, whatever their case, spacing and punctuation. */
export const inWords = (text: string, words: string) => within(flat(text), flat(words));

/**
 * What a person typed in a message, in pieces: a paste ends a piece, so no quote reaches across it.
 * The end of a paste carries its id. Without a matching end everything after it counts as pasted.
 */
function typedPieces(message: string): string[] {
  const text = message.toLowerCase();
  const out: string[] = [];
  let at = 0;
  for (;;) {
    const start = text.indexOf("<pasted_content", at);
    if (start < 0) return [...out, text.slice(at)];
    out.push(text.slice(at, start));
    const open = text.indexOf(">", start);
    if (open < 0) return out;
    const id = /\sid=("[^"]*"|'[^']*'|[^\s>]+)/.exec(text.slice(start, open))?.[1];
    const close = id === undefined ? "</pasted_content>" : `</pasted_content id=${id}>`;
    const end = text.indexOf(close, open);
    if (end < 0) return out;
    at = end + close.length;
  }
}

/** The person's own messages without what they pasted, for `Said.words`. */
export function typedWords(messages: { role: string; content: string }[]): string[] {
  return messages.filter((m) => m.role === "user").flatMap((m) => typedPieces(m.content)).map(flat).filter(Boolean);
}

const object = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : {});

/**
 * The atom of a fact, or null when the answer has none for it or it puts words into the person's
 * mouth: then the fact stays a note. A field with a wrong value is left out, not repaired.
 */
export function atomOf(fact: Pick<ExtractedFact, "statement" | "trust" | "atom"> & { kind: string }, said: Said, valid: { from: number | null; to: number | null }): NormalAtom | null {
  if (!fact.atom) return null;
  const { user_quote: quote, links, ref: _ref, scope: _scope, v: _v, said_by_user: _claimed, ...rest } = fact.atom.raw;
  const words = typeof quote === "string" ? flat(quote) : "";
  const theirs = fact.trust === "user_explicit";
  if (theirs && !(words.length >= MIN_QUOTE && said.words.some((w) => w.includes(words)))) return null;

  const fields = askable(said.registry);
  const raw: Record<string, unknown> = {};
  // Only what was asked for: a machine or a project the model names is a guess, the server knows them.
  const byName = new Map(fields.flatMap((f) => [f.key, ...(f.aliases ?? [])].map((n) => [n, f] as const)));
  for (const [k, value] of Object.entries(rest)) {
    const group = GROUPS.find((g) => g === k);
    if (group) raw[k] = Object.fromEntries(Object.entries(object(value)).filter(([n]) => byName.get(n)?.group === group));
    else if (byName.has(k) && !byName.get(k)!.group) raw[k] = value;
  }
  // Whose view it is: the person's only with their words.
  if (typeof raw.holder !== "string" || /^(the )?user$/.test(fold(raw.holder))) delete raw.holder;
  if (theirs || (typeof raw.source_kind === "string" && fold(raw.source_kind) === "told" && fact.trust !== "user_confirmed")) delete raw.source_kind;
  if (theirs) {
    for (const [k, f] of byName) {
      if (!REASONS.includes(f.key) || raw[k] === undefined) continue;
      if (![raw[k]].flat().every((r) => typeof r === "string" && within(words, flat(r)))) delete raw[k];
    }
  }
  raw.claim = fact.statement;
  raw.said_by_user = theirs;
  raw.ref = `f${fact.atom.n}`;
  raw.links = (Array.isArray(links) ? links : [])
    .filter((l) => Number.isInteger(l?.to) && l.to >= 0 && l.to !== fact.atom!.n && LINKS.includes(l.rel))
    .slice(0, 10)
    .map((l) => ({ to: `f${l.to}`, rel: l.rel }));
  if (said.project !== undefined && activeFields(said.registry).some((f) => f.key === "project")) raw.context = { ...object(raw.context), project: said.project };

  const atom = repairAtom(raw, said.registry, fact.kind)?.atom;
  if (!atom) return null;
  if (atom.core.occurred_at === null) Object.assign(atom.core, { occurred_at: said.at, precision: "minute" });
  return { ...atom, core: { ...atom.core, valid_from: valid.from, valid_to: valid.to } };
}

/** `validateAtom` for an atom that is written beside a note: a field with a wrong value is left out and named in `ignored`. Null when the claim itself is no atom. */
export function repairAtom(given: Record<string, unknown>, registry: Registry, kind: string): { atom: NormalAtom; ignored: string[] } | null {
  const raw = { ...given };
  const byName = new Map(activeFields(registry).flatMap((f) => [f.key, ...(f.aliases ?? [])].map((n) => [n, f] as const)));
  const ignored = new Set<string>();
  // Every round takes away at least one field, and an object without its predicate goes a round later.
  for (let rounds = 0; rounds < 100; rounds++) {
    const check = validateAtom(raw, registry);
    if (check.ok) return { atom: check.atom, ignored: [...ignored] };
    let changed = false;
    for (const { field } of check.errors) {
      const [group, key] = field.split(".") as [string, string?];
      if (field === "claim") return null;
      const holder = key === undefined ? raw : object(raw[group]);
      const f = byName.get(key ?? group);
      const names = f ? [f.key, ...(f.aliases ?? [])] : [key ?? group];
      const needs = field === "frame.predicate" ? ["object"] : field === "frame.subject" ? ["predicate", "object"] : field === "quantity" ? ["unit"] : [];
      for (const n of [...names, ...needs]) {
        if (holder[n] === undefined) continue;
        delete holder[n];
        changed = true;
      }
      if (key !== undefined) raw[group] = holder;
      if (raw.mode === undefined) {
        // The kinds of a note are modes too, but for the one that says nothing.
        raw.mode = kind === "note" ? "fact" : kind;
        changed = true;
      } else ignored.add(field);
    }
    if (!changed) return null;
  }
  return null;
}

/** The atom of a note an agent or the person wrote, with the fields that came along. What the server knows is not taken from them. */
export function atomOfNote(
  note: { content: string; kind: string; theirs: boolean; at: number; project?: string },
  fields: Record<string, unknown>,
  registry: Registry,
): { atom: NormalAtom; ignored: string[] } | null {
  const { claim: _claim, said_by: _by, said_by_user: _user, scope: _scope, ref: _ref, links: _links, v: _v, ...rest } = fields;
  const context = Object.fromEntries(Object.entries(object(rest.context)).filter(([k]) => k !== "project"));
  if (note.project !== undefined && activeFields(registry).some((f) => f.key === "project")) context.project = note.project;
  const { project: _project, ...raw } = rest;
  const out = repairAtom({ mode: note.kind === "note" ? "fact" : note.kind, ...raw, context, claim: note.content, said_by_user: note.theirs }, registry, note.kind);
  if (out && out.atom.core.occurred_at === null) Object.assign(out.atom.core, { occurred_at: note.at, precision: "minute" });
  return out;
}
