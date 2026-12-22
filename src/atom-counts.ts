// SPDX-License-Identifier: MIT
//
// How many claims stand where on the map, by any field of the registry (docs/atoms.md, "Counts by field"):
// where deploys fail, which tools a project uses. Counted when asked for. No model, and nothing is stored.
//
// An atom beside a note stands where its note does. One that an agent recorded without a note stands on the
// topic of its scope that its fields name, the largest if there are several, else on "other".

import { stands } from "./atom-store";
import { activeFields, fold, type Field, type Registry } from "./atoms";
import { OTHER, topicCell } from "./map";

type Row = Record<string, SqlStorageValue>;

/** Core fields that are columns of `atoms`. The others are rows in `atom_values`. */
const COLUMNS = new Set(["mode", "said_by", "source_kind", "sensitivity", "sphere"]);
/** Fields whose name says nothing about what a claim is on: they are left out when a topic is looked for. */
const NOT_A_TOPIC = ["project", "holder", "machine", "agent"];
/** The one shown first, when some claim has it. */
const FIRST = "outcome";
/** Values listed of one field, most claims first. */
export const MAX_COUNTED = 12;
/** Claims listed of one place. */
export const MAX_LISTED = 50;

export interface FieldCounts {
  /** Fields that some claim of these scopes has. */
  fields: { key: string; description: string }[];
  field: string | null;
  values: { value: string; label: string; claims: number }[];
  /** Values beyond the ones listed. */
  others: number;
  places: { cell: string; scope: string; topic: string; label: string; counts: Record<string, number> }[];
}

export interface CountedClaim {
  id: string;
  claim: string;
  mode: string;
  at: string;
}

/** Fields with values that can be counted. Texts, amounts, dates and references are nearly all different. */
const countable = (registry: Registry): Field[] => activeFields(registry).filter((f) => (f.type === "enum" || f.type === "entity" || f.type === "scale") && f.key !== "precision");

export class AtomCounts {
  constructor(private sql: SqlStorage, private registry: Registry) {}

  private rows(query: string, ...args: SqlStorageValue[]): Row[] {
    return this.sql.exec(query, ...args).toArray() as Row[];
  }

  /** The topics of the scopes under every name of the vocabulary that is theirs, as [scope, vocab id, topic, notes]. */
  private topicNames(scopes: string): string {
    const topics = this.rows("SELECT t.scope, t.topic, t.n, e.name FROM map_topics t JOIN entities e ON e.id = t.topic WHERE t.scope IN (SELECT value FROM json_each(?))", scopes);
    const ids = new Map<string, number[]>();
    const kinds = JSON.stringify(this.rows("SELECT DISTINCT kind FROM vocab").map((r) => r.kind));
    for (const r of this.rows(
      "SELECT v.id, v.key FROM json_each(?) k CROSS JOIN json_each(?) t CROSS JOIN vocab v ON v.kind = k.value AND v.key = t.value",
      kinds, JSON.stringify([...new Set(topics.map((t) => fold(String(t.name))))]),
    )) ids.set(String(r.key), [...(ids.get(String(r.key)) ?? []), Number(r.id)]);
    return JSON.stringify(topics.flatMap((t) => (ids.get(fold(String(t.name))) ?? []).map((id) => [t.scope, id, t.topic, t.n])));
  }

  /** SQL: one row per current claim and value, with the place. ?1 is the scopes, ?2 the topic names. The key is one of the registry's, never what was sent. */
  private placed(field: Field): string {
    const [value, label, from] = COLUMNS.has(field.key)
      ? [`a.${field.key}`, `a.${field.key}`, "atoms a"]
      : field.type === "scale"
        ? ["CAST(CAST(x.num AS INTEGER) AS TEXT)", "CAST(CAST(x.num AS INTEGER) AS TEXT)", `atom_values x CROSS JOIN atoms a ON a.id = x.atom_id AND x.field = '${field.key}' AND x.num IS NOT NULL`]
        : ["v.key", "v.text", `atom_values x CROSS JOIN atoms a ON a.id = x.atom_id AND x.field = '${field.key}' AND x.vocab_id IS NOT NULL JOIN vocab v ON v.id = x.vocab_id`];
    // Many scopes have topics of the same name, so the fields are read once per name and then matched with their scope.
    return `WITH t AS MATERIALIZED (SELECT value ->> 0 AS scope, value ->> 1 AS vocab, value ->> 2 AS topic, value ->> 3 AS n FROM json_each(?2)),
      named AS MATERIALIZED (
        SELECT x.atom_id, t.topic, MAX(t.n) AS n FROM (SELECT DISTINCT vocab FROM t) d CROSS JOIN atom_values x ON x.vocab_id = d.vocab
        CROSS JOIN atoms b ON b.id = x.atom_id CROSS JOIN t ON t.vocab = d.vocab AND t.scope = b.scope
        WHERE x.field NOT IN (${NOT_A_TOPIC.map((f) => `'${f}'`).join(", ")}) GROUP BY x.atom_id),
      placed AS (
        SELECT a.id, a.scope, a.claim, a.mode, a.occurred_at, ${value} AS value, ${label} AS label,
               COALESCE((SELECT i.topic FROM atom_links l JOIN items i ON i.id = l.dst WHERE l.src = a.id AND l.rel = 'source' AND l.set_by = 'server' LIMIT 1), n.topic, '${OTHER}') AS topic
        FROM ${from} LEFT JOIN named n ON n.atom_id = a.id
        WHERE a.scope IN (SELECT value FROM json_each(?1)) AND a.state = 'active' AND ${stands("a")})`;
  }

  /** Whether a claim of these scopes has the field. */
  private used(field: Field, scopes: string): boolean {
    if (COLUMNS.has(field.key)) return this.rows("SELECT 1 AS x FROM atoms WHERE scope IN (SELECT value FROM json_each(?)) AND state = 'active' LIMIT 1", scopes).length > 0;
    return this.rows(
      `SELECT 1 AS x FROM atom_values x CROSS JOIN atoms a ON a.id = x.atom_id WHERE x.field = ? AND ${field.type === "scale" ? "x.num" : "x.vocab_id"} IS NOT NULL
         AND a.scope IN (SELECT value FROM json_each(?)) AND a.state = 'active' LIMIT 1`,
      field.key, scopes,
    ).length > 0;
  }

  count(readable: string[], wanted?: string): FieldCounts {
    const scopes = JSON.stringify(readable);
    const fields = countable(this.registry).filter((f) => this.used(f, scopes));
    const field = fields.find((f) => f.key === wanted) ?? fields.find((f) => f.key === FIRST) ?? fields[0];
    const none = { fields: fields.map((f) => ({ key: f.key, description: f.description })), field: field?.key ?? null, values: [], others: 0, places: [] };
    if (!field) return none;
    const rows = this.rows(`${this.placed(field)} SELECT scope, topic, value, MIN(label) AS label, COUNT(DISTINCT id) AS n FROM placed GROUP BY scope, topic, value`, scopes, this.topicNames(scopes));
    const totals = new Map<string, { value: string; label: string; claims: number }>();
    for (const r of rows) {
      const t = totals.get(String(r.value)) ?? { value: String(r.value), label: String(r.label), claims: 0 };
      t.claims += Number(r.n);
      totals.set(t.value, t);
    }
    // A scale reads from its low end to its high end, everything else by how often it occurs.
    const all = [...totals.values()].sort((a, b) => (field.type === "scale" ? Number(a.value) - Number(b.value) : b.claims - a.claims || Number(a.value > b.value) - Number(a.value < b.value)));
    const values = all.slice(0, MAX_COUNTED);
    const listed = new Set(values.map((v) => v.value));
    const names = new Map(this.rows("SELECT t.topic, e.name FROM map_topics t JOIN entities e ON e.id = t.topic WHERE t.scope IN (SELECT value FROM json_each(?))", scopes).map((r) => [String(r.topic), String(r.name)]));
    const places = new Map<string, FieldCounts["places"][number]>();
    for (const r of rows) {
      if (!listed.has(String(r.value))) continue;
      const [scope, topic] = [String(r.scope), String(r.topic)];
      const cell = topicCell(scope, topic);
      const p = places.get(cell) ?? { cell, scope, topic, label: names.get(topic) ?? "", counts: {} };
      p.counts[String(r.value)] = Number(r.n);
      places.set(cell, p);
    }
    return { ...none, values, others: all.length - values.length, places: [...places.values()] };
  }

  /** The claims behind one number, newest first. */
  claims(scope: string, topic: string, key: string, value: string): { claims: CountedClaim[]; more: boolean } {
    const field = countable(this.registry).find((f) => f.key === key);
    if (!field) return { claims: [], more: false };
    const scopes = JSON.stringify([scope]);
    const rows = this.rows(
      `${this.placed(field)} SELECT DISTINCT id, claim, mode, occurred_at FROM placed WHERE topic = ?3 AND value = ?4 ORDER BY occurred_at DESC, id DESC LIMIT ${MAX_LISTED + 1}`,
      scopes, this.topicNames(scopes), topic, value,
    );
    return {
      claims: rows.slice(0, MAX_LISTED).map((r) => ({ id: String(r.id), claim: String(r.claim), mode: String(r.mode), at: new Date(Number(r.occurred_at)).toISOString() })),
      more: rows.length > MAX_LISTED,
    };
  }
}
