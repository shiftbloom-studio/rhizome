// SPDX-License-Identifier: MIT
//
// What an agent hands in with a conversation or a note when it did the reading itself: the finished
// facts, how each one relates to a note that is stored already, and how it is filed. Nothing here or
// behind it asks a model. Every field is checked before anything is stored; the first one that is
// wrong is named, so the agent can send the call again.

import { ENTITY_TYPES, entityKey, type EntityType, type Relation } from "./intel";
import { RECORD_TYPES, validateRecords, type TypedRecord } from "./records";
import { visible } from "./visible";

/** Facts one conversation can bring. */
export const MAX_FACTS = 40;
export const MAX_FACT_CHARS = 2_000;
export const MAX_FACT_ENTITIES = 8;
/** How a new note can relate to an older one, as the tools name it. */
export const HANDED_RELATIONS = ["same", "update", "contradicts"] as const;

const KINDS = ["preference", "decision", "fact", "learning", "note"] as const;
const TRUSTS = ["user_explicit", "user_confirmed", "agent_inference", "tool"] as const;

/** What an agent says about a note beside its text. */
export interface Sorting {
  relation: Exclude<Relation, "new"> | null;
  /** The older note the relation is about. */
  older: string | null;
  entities: { name: string; type: EntityType }[];
  record: TypedRecord | null;
}

export interface HandedFact extends Sorting {
  content: string;
  kind: (typeof KINDS)[number];
  /** Null: the project the conversation is in, else the profile. */
  scope: string | null;
  trust: (typeof TRUSTS)[number];
  validFrom: number | null;
  validTo: number | null;
  /** Fields for the atom beside the note, as `record` takes them. */
  atom?: Record<string, unknown>;
}

/** Something in what was handed in is wrong. The message names the field and is meant for the agent. */
export class HandedError extends Error {}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function oneOf<T extends string>(v: unknown, list: readonly T[], field: string, fallback: T): T {
  if (v === undefined || v === null) return fallback;
  if (!list.includes(v as T)) throw new HandedError(`${field} must be one of ${list.join(", ")}`);
  return v as T;
}

function day(v: unknown, field: string): number | null {
  if (v === undefined || v === null) return null;
  const t = typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? Date.parse(v) : Number.NaN;
  if (!Number.isFinite(t)) throw new HandedError(`${field} must be a date such as 2026-12-01`);
  return t;
}

/** Relation, entities and record of one note. `at` is put before the names of its fields in an error. */
export function parseSorting(raw: Record<string, unknown>, at = ""): Sorting {
  const relation = raw.relation === undefined || raw.relation === null ? null : oneOf(raw.relation, HANDED_RELATIONS, `${at}relation`, "same");
  const older = raw.older === undefined || raw.older === null ? null : raw.older;
  if (older !== null && (typeof older !== "string" || !older || older.length > 64)) throw new HandedError(`${at}older must be the id of a note`);
  if ((relation === null) !== (older === null)) throw new HandedError(`${at}relation and ${at}older go together: name the older note and how this one relates to it`);

  const list = raw.entities ?? [];
  if (!Array.isArray(list) || list.length > MAX_FACT_ENTITIES) throw new HandedError(`${at}entities must be a list of at most ${MAX_FACT_ENTITIES}`);
  const entities: Sorting["entities"] = [];
  for (const e of list) {
    const name = visible(typeof e === "string" ? e : isObject(e) && typeof e.name === "string" ? e.name : "").trim();
    const key = entityKey(name);
    if (!key || name.length > 80) throw new HandedError(`each of ${at}entities needs a name of at most 80 characters`);
    if (entities.some((x) => entityKey(x.name) === key)) continue;
    entities.push({ name, type: oneOf(isObject(e) ? e.type : undefined, ENTITY_TYPES, `${at}entities type`, "concept") });
  }

  let record: TypedRecord | null = null;
  if (raw.filed !== undefined && raw.filed !== null) {
    if (!isObject(raw.filed)) throw new HandedError(`${at}filed must be an object`);
    oneOf(raw.filed.type, RECORD_TYPES, `${at}filed.type`, "other");
    record = validateRecords({ r: [{ ...raw.filed, note: 0 }] }, 1)[0] ?? null;
    if (!record) throw new HandedError(`${at}filed.category must be one to three words`);
  }
  return { relation, older: older as string | null, entities, record };
}

/**
 * The facts of one conversation. `place` turns the scope a fact names into the scope it goes to (null:
 * see HandedFact), and throws when the client may not write there.
 */
export function parseFacts(raw: unknown, place: (scope: unknown) => string | null): HandedFact[] {
  if (!Array.isArray(raw) || raw.length > MAX_FACTS) throw new HandedError(`facts must be a list of at most ${MAX_FACTS}`);
  return raw.map((f: unknown, n) => {
    const at = `facts[${n}].`;
    if (!isObject(f)) throw new HandedError(`facts[${n}] must be an object`);
    const content = typeof f.content === "string" ? visible(f.content).trim() : "";
    if (!content || content.length > MAX_FACT_CHARS) throw new HandedError(`${at}content must be a sentence of at most ${MAX_FACT_CHARS} characters`);
    if (f.atom !== undefined && !isObject(f.atom)) throw new HandedError(`${at}atom must be an object`);
    return {
      content,
      kind: oneOf(f.kind, KINDS, `${at}kind`, "fact"),
      scope: f.scope === undefined || f.scope === null ? null : place(f.scope),
      trust: oneOf(f.trust, TRUSTS, `${at}trust`, "agent_inference"),
      validFrom: day(f.valid_from, `${at}valid_from`),
      validTo: day(f.valid_to, `${at}valid_to`),
      ...parseSorting(f, at),
      ...(f.atom ? { atom: f.atom as Record<string, unknown> } : {}),
    };
  });
}
