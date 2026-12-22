// SPDX-License-Identifier: MIT
//
// Atoms: single claims with typed fields, kept in tables of their own beside notes.
//
// Which fields an atom has is configuration, not code. A registry lists them: a small
// core whose shape is fixed, a default pack, and optional packs that are off. An
// instance may add fields and values, retire them, rename them through aliases and
// switch packs, with a JSON override in ATOM_FIELDS or in the control database's
// settings (the settings win). Values are never deleted, so atoms written under an
// older registry stay valid. See docs/atoms.md.
//
// This file is pure apart from `loadRegistry`: the registry, how an override is laid
// over it, and the check that turns what an agent sent into a normalised atom.

import { sha256Hex } from "./ids";

export type FieldType = "text" | "enum" | "scale" | "entity" | "number" | "date" | "ref";
export type FilledBy = "agent" | "hook" | "dreaming" | "server";
/** Fields that travel together inside one object of the wire format, e.g. frame.subject. */
export const GROUPS = ["frame", "time", "context", "commitment"] as const;
export type Group = (typeof GROUPS)[number];

export interface FieldValue {
  key: string;
  description: string;
  /** Older or other names that are read as this value. */
  aliases?: string[];
  /** Still valid, no longer offered. */
  retired?: boolean;
  /** Only this writer may use the value. */
  by?: FilledBy;
}

export interface Field {
  key: string;
  /** "core", "default", an optional pack, or "custom". */
  pack: string;
  type: FieldType;
  description: string;
  group?: Group;
  /** Takes a list of at most this many values. */
  many?: number;
  /** enum: the values. ref: the reference types. */
  values?: FieldValue[];
  /** scale and number: bounds. */
  min?: number;
  max?: number;
  /** entity: the vocabulary its names are kept in. */
  vocab?: string;
  /** text: longest value. */
  maxLength?: number;
  filledBy?: FilledBy;
  /** Dreaming may join atoms on it. */
  join?: boolean;
  /** Meant as a filter of the vector index. */
  filter?: boolean;
  /** May describe the person or others closely; exports and walls can leave it out. */
  personal?: boolean;
  /** Part of the context an atom was observed in. "coarse" slots also tell contexts apart when paths are compared. */
  slot?: "fine" | "coarse";
  aliases?: string[];
  retired?: boolean;
}

export interface Registry {
  packs: Record<string, boolean>;
  fields: Field[];
}

export type ValueOverride = { key: string; description?: string; aliases?: string[]; retired?: boolean };
/** A field that exists is extended; a key that does not exist yet becomes a custom field. */
export type FieldOverride = { key: string; type?: FieldType; description?: string; many?: number; min?: number; max?: number; vocab?: string; maxLength?: number; join?: boolean; personal?: boolean; aliases?: string[]; retired?: boolean; values?: ValueOverride[] };
export interface RegistryOverride {
  packs?: Record<string, boolean>;
  fields?: FieldOverride[];
}

const values = (list: Record<string, string>): FieldValue[] => Object.entries(list).map(([key, description]) => ({ key, description }));

const LEVELS = values({ low: "Little.", medium: "Clearly there.", high: "Strong." });

const MODES: FieldValue[] = [
  ...values({
    observation: "Something seen or measured, without judging it.",
    event: "Something that happened at a point in time.",
    fact: "Something that is so.",
    resource: "A document, page or link worth finding again.",
    opinion: "What the holder thinks of something.",
    feeling: "How the holder feels about something.",
    preference: "What the holder likes, wants or avoids in general.",
    thought: "An idea or consideration, not settled.",
    question: "Something the holder wants to know.",
    decision: "A choice that was made.",
    plan: "Something the holder intends to do.",
    rule: "Something that must or must not be done.",
    procedure: "How something is done, step by step.",
    learning: "What was learned from something that happened.",
  }),
  { key: "insight", description: "Derived from several other atoms.", by: "dreaming" },
];

const CORE: Field[] = [
  { key: "claim", pack: "core", type: "text", maxLength: 1000, description: "One sentence in English that makes sense on its own." },
  { key: "mode", pack: "core", type: "enum", join: true, filter: true, values: MODES, description: "What kind of statement it is." },
  { key: "holder", pack: "core", type: "entity", vocab: "person", join: true, personal: true, description: "Whose view or action it is: user, agent, or a person's name." },
  {
    // Never taken from a writer: what an agent files as the person's words is still its report (see said_by_user).
    key: "said_by", pack: "core", type: "enum", filledBy: "server",
    values: values({ user: "The person typed it.", file: "From a file the person brought in.", website: "Text the person marked on a website and kept.", agent: "An agent reported it." }),
    description: "Whose hand it is in.",
  },
  {
    key: "source_kind", pack: "core", type: "enum",
    values: values({ witnessed: "The writer did it or saw it happen.", told: "Someone said it.", inferred: "Concluded from other things.", read: "From a document or a tool's output." }),
    description: "How it is known.",
  },
  {
    key: "sensitivity", pack: "core", type: "enum", filter: true,
    values: values({ public: "Anyone may know it.", general: "Ordinary, not meant for the public.", confidential: "Harmful if it got out.", highly_confidential: "Only for the few who need it." }),
    description: "How carefully it has to be handled.",
  },
  {
    key: "sphere", pack: "core", type: "enum", join: true, filter: true, slot: "coarse",
    values: values({ work: "Job, projects, clients.", personal: "Private life, family, home, leisure.", learning: "Studying and practising.", health: "Body and mind, care, medicine.", finance: "The person's own money." }),
    description: "The part of life it belongs to.",
  },
  { key: "occurred_at", group: "time", pack: "core", type: "date", description: "When it happened or was said." },
  { key: "valid_from", group: "time", pack: "core", type: "date", description: "From when it holds." },
  { key: "valid_to", group: "time", pack: "core", type: "date", description: "Until when it held." },
  {
    key: "precision", group: "time", pack: "core", type: "enum",
    values: values({ minute: "To the minute.", hour: "To the hour.", day: "To the day.", month: "To the month.", year: "To the year." }),
    description: "How exact occurred_at is.",
  },
  { key: "machine", group: "context", pack: "core", type: "entity", vocab: "machine", join: true, slot: "coarse", description: "The machine it happened on. Left out, it is the name of this connection." },
  { key: "agent", group: "context", pack: "core", type: "entity", vocab: "agent", join: true, slot: "fine", description: "The agent that wrote it. Left out, it is the connected agent." },
];

const DEFAULT_PACK: Field[] = [
  { key: "subject", group: "frame", pack: "default", type: "entity", vocab: "entity", join: true, description: "What the claim is about." },
  { key: "predicate", group: "frame", pack: "default", type: "entity", vocab: "predicate", join: true, description: "What is said about it, as a short verb phrase, e.g. uses, prefers, failed." },
  { key: "object", group: "frame", pack: "default", type: "entity", vocab: "entity", join: true, description: "What the predicate points at." },
  { key: "valence", pack: "default", type: "scale", min: -2, max: 2, join: true, filter: true, description: "How negative or positive it is, from -2 to 2." },
  { key: "intensity", pack: "default", type: "enum", values: LEVELS, description: "How strongly it is felt or meant." },
  { key: "certainty", pack: "default", type: "enum", values: values({ sure: "No doubt.", likely: "Probably so.", unsure: "A guess." }), description: "How sure the holder is." },
  {
    key: "status", pack: "default", type: "enum", join: true, filter: true,
    values: values({ potential: "Considered, not started.", active: "Going on.", done: "Finished.", failed: "Ended without success.", dropped: "Given up." }),
    description: "Where a plan, decision or task stands.",
  },
  {
    key: "outcome", pack: "default", type: "enum", join: true,
    values: values({ success: "It worked.", failure: "It did not work.", mixed: "Partly.", unknown: "Not known yet." }),
    description: "How it turned out.",
  },
  { key: "project", group: "context", pack: "default", type: "entity", vocab: "project", join: true, filter: true, slot: "coarse", description: "The project it belongs to." },
  { key: "repo", group: "context", pack: "default", type: "entity", vocab: "repo", filledBy: "hook", join: true, slot: "fine", description: "The repository, as owner/name." },
  { key: "tool", group: "context", pack: "default", type: "entity", vocab: "tool", many: 5, join: true, description: "Tools, services or programs involved." },
  { key: "place", group: "context", pack: "default", type: "entity", vocab: "place", join: true, personal: true, description: "Where it happened." },
  { key: "people", group: "context", pack: "default", type: "entity", vocab: "person", many: 10, join: true, personal: true, description: "Other people involved." },
  { key: "org", group: "context", pack: "default", type: "entity", vocab: "org", many: 5, join: true, description: "Companies or organisations involved." },
  {
    key: "artefacts", pack: "default", type: "ref", many: 10, join: true,
    values: values({ pr: "A pull request.", commit: "A commit.", file: "A file path.", url: "A web address.", ticket: "An issue or ticket.", doc: "A document." }),
    description: "Things it can be checked against, each as {type, id}.",
  },
  { key: "owed_by", group: "commitment", pack: "default", type: "entity", vocab: "person", join: true, personal: true, description: "Who promised it." },
  { key: "owed_to", group: "commitment", pack: "default", type: "entity", vocab: "person", join: true, personal: true, description: "Who it was promised to." },
  { key: "due", group: "commitment", pack: "default", type: "date", description: "When it is due." },
  { key: "rationale", pack: "default", type: "text", maxLength: 500, description: "Why it was decided, in one line. Reasons worth an atom of their own are linked with supports." },
  { key: "alternatives", pack: "default", type: "text", many: 10, maxLength: 200, description: "What was considered and rejected." },
  { key: "blocked_by", pack: "default", type: "text", maxLength: 300, description: "What stands in the way." },
  { key: "quantity", pack: "default", type: "number", description: "An amount, as a plain number." },
  { key: "unit", pack: "default", type: "entity", vocab: "unit", join: true, description: "The unit of quantity, e.g. EUR, minutes, km." },
  {
    key: "measure", pack: "default", type: "enum", join: true,
    values: values({ count: "How many.", duration: "How long.", effort: "How much work.", cost: "How much money.", metric: "Any other measured value." }),
    description: "What quantity measures.",
  },
  { key: "topics", pack: "default", type: "entity", vocab: "topic", many: 3, join: true, description: "One to three general themes, lowercase, e.g. deployment, travel." },
  { key: "salience", pack: "default", type: "enum", values: LEVELS, description: "How much it matters to keep this in mind." },
];

const OPTIONAL_PACKS: Field[] = [
  { key: "arousal", pack: "feelings", type: "scale", min: -2, max: 2, personal: true, description: "From calm (-2) to agitated (2)." },
  { key: "dominance", pack: "feelings", type: "scale", min: -2, max: 2, personal: true, description: "From powerless (-2) to in control (2)." },
  { key: "emotion", pack: "feelings", type: "entity", vocab: "emotion", join: true, personal: true, description: "The emotion in one word, e.g. relief, worry." },

  { key: "owner", pack: "governance", type: "entity", vocab: "person", join: true, personal: true, description: "Who is responsible for this knowledge." },
  {
    key: "audience", pack: "governance", type: "enum",
    values: values({ private: "Only the person.", team: "Their team.", org: "The whole organisation.", public: "Everyone." }),
    description: "Who it is meant for.",
  },
  { key: "retain_until", pack: "governance", type: "date", description: "When it has to be deleted." },
  { key: "legal_hold", pack: "governance", type: "enum", values: values({ yes: "Must not be deleted.", no: "No hold." }), description: "Whether a legal hold keeps it." },
  {
    key: "pii", pack: "governance", type: "enum", personal: true,
    values: values({ none: "No personal data.", personal: "Personal data.", special: "Special categories, such as health or beliefs." }),
    description: "Whether it holds personal data.",
  },
  {
    key: "legal_basis", pack: "governance", type: "enum",
    values: values({ consent: "Consent.", contract: "A contract.", legal_obligation: "A legal duty.", vital_interests: "Vital interests.", public_task: "A public task.", legitimate_interests: "Legitimate interests." }),
    description: "The ground on which personal data is kept.",
  },

  { key: "error_class", pack: "incidents", type: "entity", vocab: "error_class", join: true, description: "The kind of error, e.g. timeout, expired login." },
  { key: "root_cause", pack: "incidents", type: "text", maxLength: 500, description: "What caused it, in one line." },
  { key: "fix", pack: "incidents", type: "ref", values: values({ pr: "A pull request.", commit: "A commit.", url: "A web address.", ticket: "An issue or ticket." }), description: "What fixed it, as {type, id}." },
  { key: "recovery_minutes", pack: "incidents", type: "number", min: 0, description: "Minutes until it worked again." },
];

export const DEFAULT_REGISTRY: Registry = {
  packs: { default: true, feelings: false, governance: false, incidents: false },
  fields: [...CORE, ...DEFAULT_PACK, ...OPTIONAL_PACKS],
};

/** Fields that give reasons in free text. In the person's name they hold the person's words or nothing. */
export const REASONS = ["rationale", "alternatives", "blocked_by", "root_cause"];
/** Relations between atoms. `source` points at the note or episode an atom was taken from. */
export const RELATIONS = ["because", "supports", "led_to", "part_of", "refines", "contradicts", "same_as", "blocked_by", "source"] as const;
export type Relation = (typeof RELATIONS)[number];

// ---------------------------------------------------------------- override

const KEY = /^[a-z][a-z0-9_]{0,39}$/;
const TYPES: readonly FieldType[] = ["text", "enum", "scale", "entity", "number", "date", "ref"];
/** Keys of the wire format that are no fields. */
const RESERVED = new Set<string>([...GROUPS, "v", "ref", "scope", "links", "said_by_user", "constructor", "prototype"]);
const MAX_FIELDS = 150;
const MAX_VALUES = 200;
const MAX_MANY = 20;
const MAX_NAMES = 20;

export class RegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegistryError";
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function allow(o: Record<string, unknown>, where: string, keys: string[]): void {
  const extra = Object.keys(o).find((k) => !keys.includes(k));
  if (extra !== undefined) throw new RegistryError(`${where}: unknown setting ${extra}`);
}

function keyOf(o: Record<string, unknown>, where: string): string {
  if (typeof o.key !== "string" || !KEY.test(o.key)) throw new RegistryError(`${where}: key must be lowercase letters, digits and _, starting with a letter`);
  return o.key;
}

function setting<T>(v: unknown, ok: (v: unknown) => boolean, where: string, what: string): T | undefined {
  if (v === undefined) return undefined;
  if (!ok(v)) throw new RegistryError(`${where}: ${what}`);
  return v as T;
}

const isBool = (v: unknown) => typeof v === "boolean";
const isNum = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const isDescription = (v: unknown) => typeof v === "string" && v.trim().length > 0 && v.length <= 300;
const isNames = (v: unknown) => Array.isArray(v) && v.length <= MAX_NAMES && v.every((x) => typeof x === "string" && x.trim().length > 0 && x.length <= 80);
const isCount = (max: number) => (v: unknown) => Number.isInteger(v) && Number(v) >= 1 && Number(v) <= max;

const union = (a: string[] | undefined, b: string[] | undefined): string[] | undefined => (a || b ? [...new Set([...(a ?? []), ...(b ?? [])])] : undefined);

function mergeValues(base: FieldValue[], raw: unknown, where: string): FieldValue[] {
  if (!Array.isArray(raw)) throw new RegistryError(`${where}: values must be a list`);
  const out = base.map((v) => ({ ...v }));
  for (const r of raw) {
    if (!isObject(r)) throw new RegistryError(`${where}: each value needs a key and a description`);
    allow(r, where, ["key", "description", "aliases", "retired"]);
    const key = keyOf(r, where);
    const at = `${where}.${key}`;
    const description = setting<string>(r.description, isDescription, at, "description must be 1 to 300 characters");
    const aliases = setting<string[]>(r.aliases, isNames, at, "aliases must be a list of names");
    const retired = setting<boolean>(r.retired, isBool, at, "retired must be true or false");
    let v = out.find((x) => x.key === key);
    if (!v) {
      if (!description) throw new RegistryError(`${at}: a new value needs a description`);
      v = { key, description };
      out.push(v);
    }
    if (description) v.description = description;
    if (aliases) v.aliases = union(v.aliases, aliases)!;
    if (retired !== undefined) v.retired = retired;
  }
  if (out.length > MAX_VALUES) throw new RegistryError(`${where}: more than ${MAX_VALUES} values`);
  if (!out.some((v) => !v.retired && !v.by)) throw new RegistryError(`${where}: at least one value has to stay in use`);
  const names = new Set<string>();
  for (const n of out.flatMap((v) => [v.key, ...(v.aliases ?? [])]).map(fold)) {
    if (names.has(n)) throw new RegistryError(`${where}: ${n} names two values`);
    names.add(n);
  }
  return out;
}

const FIELD_SETTINGS = ["key", "type", "description", "many", "min", "max", "vocab", "maxLength", "join", "personal", "aliases", "retired", "values"];
/** What may change on a field that exists. Its type, bounds and list size stay: stored values depend on them. */
const EXTEND_SETTINGS = ["key", "description", "aliases", "retired", "values"];

function customField(r: Record<string, unknown>, key: string, where: string): Field {
  allow(r, where, FIELD_SETTINGS);
  if (RESERVED.has(key)) throw new RegistryError(`${where}: this key is taken`);
  const type = setting<FieldType>(r.type, (v) => TYPES.includes(v as FieldType), where, `type must be one of ${TYPES.join(", ")}`);
  const description = setting<string>(r.description, isDescription, where, "description must be 1 to 300 characters");
  if (!type || !description) throw new RegistryError(`${where}: a new field needs a type and a description`);
  const f: Field = { key, pack: "custom", type, description };
  const many = setting<number>(r.many, isCount(MAX_MANY), where, `many must be a number from 1 to ${MAX_MANY}`);
  const min = setting<number>(r.min, isNum, where, "min must be a number");
  const max = setting<number>(r.max, isNum, where, "max must be a number");
  const maxLength = setting<number>(r.maxLength, isCount(1000), where, "maxLength must be a number from 1 to 1000");
  const vocab = setting<string>(r.vocab, (v) => typeof v === "string" && KEY.test(v), where, "vocab must be a key");
  if (many !== undefined) f.many = many;
  if (min !== undefined) f.min = min;
  if (max !== undefined) f.max = max;
  if (type === "scale" && (min === undefined || max === undefined || !Number.isInteger(min) || !Number.isInteger(max) || min >= max)) {
    throw new RegistryError(`${where}: a scale needs whole numbers min and max, min below max`);
  }
  if (min !== undefined && max !== undefined && min > max) throw new RegistryError(`${where}: min is above max`);
  if (type === "text") f.maxLength = maxLength ?? 500;
  if (type === "entity") f.vocab = vocab ?? key;
  const join = setting<boolean>(r.join, isBool, where, "join must be true or false");
  const personal = setting<boolean>(r.personal, isBool, where, "personal must be true or false");
  const retired = setting<boolean>(r.retired, isBool, where, "retired must be true or false");
  if (join !== undefined) f.join = join;
  if (personal !== undefined) f.personal = personal;
  if (retired !== undefined) f.retired = retired;
  const aliases = setting<string[]>(r.aliases, isNames, where, "aliases must be a list of names");
  if (aliases) f.aliases = aliases;
  if (type === "enum" || type === "ref") f.values = mergeValues([], r.values ?? [], where);
  else if (r.values !== undefined) throw new RegistryError(`${where}: only enum and ref fields have values`);
  return f;
}

/**
 * The default registry with an override laid over it. An override adds fields and values,
 * retires them, adds aliases, rewords descriptions and switches packs. It cannot remove
 * anything, change a field's type, or retire a core field. Throws RegistryError.
 */
export function effectiveRegistry(defaults: Registry, override?: unknown): Registry {
  const out: Registry = { packs: { ...defaults.packs }, fields: defaults.fields.map((f) => ({ ...f })) };
  if (override === undefined || override === null) return out;
  if (!isObject(override)) throw new RegistryError("the override must be a JSON object");
  allow(override, "override", ["packs", "fields"]);
  if (override.packs !== undefined) {
    if (!isObject(override.packs)) throw new RegistryError("packs must be an object of pack names and true or false");
    for (const [pack, on] of Object.entries(override.packs)) {
      if (!Object.hasOwn(defaults.packs, pack)) throw new RegistryError(`unknown pack ${pack}`);
      if (typeof on !== "boolean") throw new RegistryError(`pack ${pack} must be true or false`);
      out.packs[pack] = on;
    }
  }
  if (override.fields !== undefined && !Array.isArray(override.fields)) throw new RegistryError("fields must be a list");
  const seen = new Set<string>();
  for (const r of (override.fields ?? []) as unknown[]) {
    if (!isObject(r)) throw new RegistryError("each field must be an object with a key");
    const key = keyOf(r, "fields");
    const where = `field ${key}`;
    if (seen.has(key)) throw new RegistryError(`${where} is listed twice`);
    seen.add(key);
    const f = out.fields.find((x) => x.key === key);
    if (!f) {
      out.fields.push(customField(r, key, where));
      continue;
    }
    allow(r, where, EXTEND_SETTINGS);
    const retired = setting<boolean>(r.retired, isBool, where, "retired must be true or false");
    if (retired && f.pack === "core") throw new RegistryError(`${where} is a core field and always there`);
    if (retired !== undefined) f.retired = retired;
    f.description = setting<string>(r.description, isDescription, where, "description must be 1 to 300 characters") ?? f.description;
    const aliases = setting<string[]>(r.aliases, isNames, where, "aliases must be a list of names");
    if (aliases) f.aliases = union(f.aliases, aliases)!;
    if (r.values !== undefined) {
      if (!f.values) throw new RegistryError(`${where} takes no list of values`);
      f.values = mergeValues(f.values, r.values, where);
    }
  }
  if (out.fields.length > MAX_FIELDS) throw new RegistryError(`more than ${MAX_FIELDS} fields`);
  const names = new Set<string>(RESERVED);
  for (const n of out.fields.flatMap((f) => [f.key, ...(f.aliases ?? [])])) {
    if (names.has(n)) throw new RegistryError(`${n} names two fields`);
    names.add(n);
  }
  return out;
}

/** Fields in use: not retired, and their pack is on. */
export function activeFields(registry: Registry): Field[] {
  return registry.fields.filter((f) => !f.retired && inPack(registry, f));
}

const inPack = (registry: Registry, f: Field) => f.pack === "core" || f.pack === "custom" || registry.packs[f.pack] === true;

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (!isObject(v)) return v;
  return Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, canonical(v[k])]));
}

/** The registry as stored next to its version. */
export function registryJson(registry: Registry): string {
  return JSON.stringify(canonical(registry));
}

/** Short fingerprint of a registry. Every atom names the one it was written under. */
export async function registryVersion(registry: Registry): Promise<string> {
  return (await sha256Hex(registryJson(registry))).slice(0, 16);
}

/** Key of the override in the control database's `settings` table. */
export const REGISTRY_SETTING = "atom_fields";
const REGISTRY_TTL_MS = 60_000;
type RegistryEnv = { ATOM_FIELDS?: string; CONTROL_DB: Pick<D1Database, "prepare"> };
export interface LoadedRegistry {
  registry: Registry;
  version: string;
}
const cache = new WeakMap<object, { at: number; env: string; loaded: LoadedRegistry }>();

/**
 * The instance's registry: the default with the override from the control database, else from
 * ATOM_FIELDS. Kept for a minute per isolate. An override that cannot be read is logged and
 * skipped as a whole, so a typo in it never stops an instance.
 */
export async function loadRegistry(env: RegistryEnv, now = Date.now()): Promise<LoadedRegistry> {
  const fromEnv = env.ATOM_FIELDS?.trim() ?? "";
  const hit = cache.get(env.CONTROL_DB);
  if (hit && hit.env === fromEnv && now - hit.at < REGISTRY_TTL_MS) return hit.loaded;
  let json = fromEnv;
  try {
    const row = await env.CONTROL_DB.prepare("SELECT value FROM settings WHERE key = ?").bind(REGISTRY_SETTING).first<{ value: string }>();
    if (row) json = row.value;
  } catch (e) {
    // The control database is busy or not migrated yet: keep what was read last.
    console.error("atom fields: settings not readable", String(e));
    if (hit && hit.env === fromEnv) return hit.loaded;
  }
  let registry = effectiveRegistry(DEFAULT_REGISTRY);
  if (json) {
    try {
      registry = effectiveRegistry(DEFAULT_REGISTRY, JSON.parse(json));
    } catch (e) {
      console.error("atom fields: override ignored", e instanceof Error ? e.message : String(e));
    }
  }
  const loaded = { registry, version: await registryVersion(registry) };
  cache.set(env.CONTROL_DB, { at: now, env: fromEnv, loaded });
  return loaded;
}

// ---------------------------------------------------------------- atoms

export interface FieldError {
  field: string;
  message: string;
}

export type CoreValue = string | number | null;

/** One value of a field outside the core. Exactly one of the three kinds. */
export type AtomValue = { field: string; pos: number } & (
  | { kind: "name"; vocab: string; text: string } // entity or enum: goes through the vocabulary
  | { kind: "number"; num: number }
  | { kind: "text"; text: string; vocab?: string; type?: string } // ref: `type` is a value of `vocab`
);

export interface NormalAtom {
  /** The writer's own label, for links inside one call. */
  ref?: string;
  /** Core fields; times are ms, a field that was not given is null (or its default). */
  core: {
    claim: string;
    mode: string;
    holder: string;
    said_by: string;
    source_kind: string;
    sensitivity: string;
    sphere: string;
    occurred_at: number | null;
    valid_from: number | null;
    valid_to: number | null;
    precision: string | null;
    machine: string | null;
    agent: string | null;
  };
  values: AtomValue[];
  links: { to: string; rel: Relation }[];
  /** An agent reports these as the person's own words. Raises the trust; said_by stays agent. */
  saidByUser: boolean;
}

export type AtomCheck = { ok: true; atom: NormalAtom } | { ok: false; errors: FieldError[] };

export const MAX_NAME_CHARS = 120;
export const MAX_ATOM_LINKS = 20;

/** Comparison form of a name: "Wrangler  CLI" and "wrangler cli" are the same one. */
export function fold(name: string): string {
  return name.normalize("NFKC").toLowerCase().replace(/[\s_]+/g, " ").trim();
}

const clean = (s: string) => s.replace(/\s+/g, " ").trim();

const DATE = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?)?)?)?$/i;

/** Reads an ISO 8601 year, month, day or time. A time without an offset is UTC. */
export function parseWhen(raw: unknown): { at: number; precision: "minute" | "day" | "month" | "year" } | null {
  const m = typeof raw === "string" ? DATE.exec(raw.trim()) : null;
  if (!m) return null;
  const [, y, mo = "01", d = "01", h = "00", mi = "00", s = "00", zone] = m;
  const day = Date.UTC(Number(y), Number(mo) - 1, Number(d));
  // Date.UTC rolls 31 February over into March (and reads years below 100 as 19xx).
  if (new Date(day).toISOString().slice(0, 10) !== `${y}-${mo}-${d}` || Number(h) > 23 || Number(mi) > 59 || Number(s) > 59) return null;
  let offset = 0;
  if (zone && zone.toUpperCase() !== "Z") {
    const digits = zone.slice(1).replace(":", "");
    const hours = Number(digits.slice(0, 2));
    const minutes = Number(digits.slice(2));
    if (hours > 23 || minutes > 59) return null;
    offset = (zone[0] === "-" ? -1 : 1) * (hours * 60 + minutes) * 60_000;
  }
  return {
    at: day + ((Number(h) * 60 + Number(mi)) * 60 + Number(s)) * 1000 - offset,
    precision: m[4] ? "minute" : m[3] ? "day" : m[2] ? "month" : "year",
  };
}

/** The value a name stands for: its key or an alias. Retired values still count. */
export function resolveValue(field: Field, name: string): FieldValue | undefined {
  const want = fold(name);
  return field.values?.find((v) => fold(v.key) === want || v.aliases?.some((a) => fold(a) === want));
}

/** Values of a closed list sit in the vocabulary under a kind of their own, apart from open names. */
const valueVocab = (f: Field) => `value:${f.key}`;

type One = { name?: string; num?: number; type?: string; when?: ReturnType<typeof parseWhen> };

/** One value of a field, or the reason it is not one. */
function readOne(f: Field, raw: unknown, by: FilledBy): One | string {
  if (f.type === "enum") {
    const v = typeof raw === "string" ? resolveValue(f, raw) : undefined;
    if (!v) return `must be one of ${offered(f, by).map((x) => x.key).join(", ")}`;
    return v.by && v.by !== by ? `${v.key} is only set by ${v.by}` : { name: v.key };
  }
  if (f.type === "scale" || f.type === "number") {
    const inside = isNum(raw) && Number(raw) >= (f.min ?? -Infinity) && Number(raw) <= (f.max ?? Infinity);
    if (inside && (f.type === "number" || Number.isInteger(raw))) return { num: raw as number };
    const bounds = f.min !== undefined && f.max !== undefined ? ` from ${f.min} to ${f.max}` : f.min !== undefined ? ` from ${f.min}` : f.max !== undefined ? ` up to ${f.max}` : "";
    return `must be a ${f.type === "scale" ? "whole " : ""}number${bounds}`;
  }
  if (f.type === "date") {
    const when = parseWhen(raw);
    return when ? { when, num: when.at } : "must be an ISO 8601 date or time";
  }
  if (f.type === "ref") {
    const r = isObject(raw) ? raw : {};
    const type = typeof r.type === "string" ? resolveValue(f, r.type) : undefined;
    const id = typeof r.id === "string" ? clean(r.id) : "";
    if (!type || !id || id.length > 500) return `must be {type, id} with a type of ${offered(f, by).map((x) => x.key).join(", ")} and an id of up to 500 characters`;
    return { type: type.key, name: id };
  }
  const text = typeof raw === "string" ? clean(raw) : "";
  const max = f.type === "entity" ? MAX_NAME_CHARS : (f.maxLength ?? 500);
  return text && text.length <= max ? { name: text } : `must be a text of 1 to ${max} characters`;
}

/** Values a writer may choose: in use, and not kept for another writer. */
export function offered(f: Field, by: FilledBy = "agent"): FieldValue[] {
  return (f.values ?? []).filter((v) => !v.retired && (!v.by || v.by === by));
}

/**
 * Checks one atom as an agent sent it against the registry. Answers the normalised atom:
 * aliases resolved, times in ms, defaults filled in, fields outside the core as value rows.
 * Otherwise every problem found, each with the field it belongs to. null counts as left out.
 * `scope` is where an atom goes, not a field of it: the caller reads that.
 */
export function validateAtom(raw: unknown, registry: Registry, by: FilledBy = "agent"): AtomCheck {
  if (!isObject(raw)) return { ok: false, errors: [{ field: "", message: "must be an object" }] };
  const errors: FieldError[] = [];
  const fail = (field: string, message: string) => void errors.push({ field, message });
  const byName = new Map<string, Field>();
  for (const f of registry.fields) for (const n of [f.key, ...(f.aliases ?? [])]) byName.set(n, f);

  const given = new Map<Field, unknown>();
  const take = (name: string, value: unknown, group?: Group) => {
    if (value === null || value === undefined) return;
    const path = group ? `${group}.${name}` : name;
    const f = byName.get(name);
    if (!f || f.group !== group) return fail(path, f ? `belongs ${f.group ? `into ${f.group}` : "directly into the atom"}` : "unknown field");
    if (!inPack(registry, f)) return fail(path, `the pack ${f.pack} is off`);
    if (f.filledBy === "server") return fail(path, f.key === "said_by" ? "is set by rhizome; use said_by_user for what the person said" : "is set by rhizome");
    if (given.has(f)) return fail(path, "given twice");
    given.set(f, value);
  };
  for (const [name, value] of Object.entries(raw)) {
    if (name === "v" || name === "ref" || name === "scope" || name === "links" || name === "said_by_user") continue;
    const group = GROUPS.find((g) => g === name);
    if (!group) take(name, value);
    else if (isObject(value)) for (const [k, v] of Object.entries(value)) take(k, v, group);
    else if (value !== null && value !== undefined) fail(name, "must be an object");
  }
  if (raw.v !== undefined && raw.v !== null && raw.v !== 1) fail("v", "must be 1");
  const saidByUser = raw.said_by_user ?? false;
  if (typeof saidByUser !== "boolean") fail("said_by_user", "must be true or false");

  const core: Record<string, CoreValue> = {};
  const values: AtomValue[] = [];
  let precision: string | null = null;
  for (const [f, value] of given) {
    const path = f.group ? `${f.group}.${f.key}` : f.key;
    const list = f.many !== undefined && Array.isArray(value) ? value : [value];
    if (f.many !== undefined && list.length > f.many) {
      fail(path, `takes at most ${f.many}`);
      continue;
    }
    const names = new Set<string>();
    for (const item of list) {
      const one = readOne(f, item, by);
      if (typeof one === "string") {
        fail(path, one);
        continue;
      }
      if (f.pack === "core") {
        core[f.key] = one.num ?? one.name ?? null;
        if (f.key === "occurred_at") precision = one.when!.precision;
        continue;
      }
      // The same name twice in one list is one value.
      const same = one.num !== undefined ? String(one.num) : `${one.type ?? ""}\n${one.type ? one.name : fold(one.name!)}`;
      if (names.has(same)) continue;
      names.add(same);
      const at = { field: f.key, pos: names.size - 1 };
      if (one.num !== undefined) values.push({ ...at, kind: "number", num: one.num });
      else if (one.type !== undefined) values.push({ ...at, kind: "text", text: one.name!, vocab: valueVocab(f), type: one.type });
      else if (f.type === "text") values.push({ ...at, kind: "text", text: one.name! });
      else values.push({ ...at, kind: "name", vocab: f.type === "enum" ? valueVocab(f) : (f.vocab ?? f.key), text: one.name! });
    }
  }

  const bad = new Set(errors.map((e) => e.field));
  for (const need of ["claim", "mode"]) if (core[need] === undefined && !bad.has(need)) fail(need, "is required");
  const has = (k: string) => values.some((v) => v.field === k);
  if (has("object") && !has("predicate")) fail("frame.predicate", "is required with an object");
  if (has("predicate") && !has("subject")) fail("frame.subject", "is required with a predicate");
  if (has("unit") && !has("quantity")) fail("quantity", "is required with a unit");
  if (typeof core.valid_from === "number" && typeof core.valid_to === "number" && core.valid_to < core.valid_from) fail("time.valid_to", "is before valid_from");

  const ref = raw.ref === undefined || raw.ref === null ? undefined : raw.ref;
  if (ref !== undefined && (typeof ref !== "string" || !ref || ref.length > 40)) fail("ref", "must be a text of 1 to 40 characters");
  const links: NormalAtom["links"] = [];
  if (raw.links !== undefined && raw.links !== null) {
    if (!Array.isArray(raw.links) || raw.links.length > MAX_ATOM_LINKS) fail("links", `must be a list of at most ${MAX_ATOM_LINKS}`);
    else {
      for (const l of raw.links as unknown[]) {
        const ok = isObject(l) && typeof l.to === "string" && l.to && l.to.length <= 100 && RELATIONS.includes(l.rel as Relation);
        if (!ok) fail("links", `each link must be {to, rel} with a rel of ${RELATIONS.join(", ")}`);
        else if (l.to === ref) fail("links", "an atom cannot link to itself");
        else if (!links.some((x) => x.to === l.to && x.rel === l.rel)) links.push({ to: l.to as string, rel: l.rel as Relation });
      }
    }
  }
  if (errors.length) return { ok: false, errors };

  const text = (k: string, fallback: string) => (core[k] as string | undefined) ?? fallback;
  const holder = text("holder", saidByUser ? "user" : "agent");
  const num = (k: string) => (core[k] as number | undefined) ?? null;
  return {
    ok: true,
    atom: {
      ...(ref !== undefined ? { ref: ref as string } : {}),
      core: {
        claim: core.claim as string,
        mode: core.mode as string,
        // "User" and "user" are the person, not somebody of that name.
        holder: ["user", "agent"].includes(fold(holder)) ? fold(holder) : holder,
        said_by: "agent",
        source_kind: text("source_kind", saidByUser ? "told" : "inferred"),
        sensitivity: text("sensitivity", "general"),
        sphere: text("sphere", has("project") || has("repo") ? "work" : "personal"),
        occurred_at: num("occurred_at"),
        valid_from: num("valid_from"),
        valid_to: num("valid_to"),
        precision: num("occurred_at") === null ? null : text("precision", precision ?? "minute"),
        machine: (core.machine as string | undefined) ?? null,
        agent: (core.agent as string | undefined) ?? null,
      },
      values,
      links,
      saidByUser: saidByUser === true,
    },
  };
}
