// SPDX-License-Identifier: MIT
//
// Vectors that an agent or a dreamer makes for a memory (src/vectors.ts): what has none, the ticket to hand
// them in, and filing them.

import { TICKET_PREFIX } from "../auth";
import type { WrittenBy } from "../atom-store";
import { wallOf } from "../walls";
import { can, type Client } from "../scopes";
import { newSecret, sha256Hex } from "../ids";
import { encodeVector } from "../intel";
import { EMBED_CHARS, checkable, type VectorsRequest, type VectorsResponse } from "../vectors";
import { DAY_MS, OUTBOX_IMPORT, fnv1a } from "./shared";
import { Part } from "./part";

/** An agent's ticket for its vectors: how long it is good, and how far back it reaches. */
const TICKET_MS = 60 * 60_000;
const TICKET_REACH_MS = DAY_MS;

export class HandedVectors extends Part {
  /** INGESTION=dreamer: the instance makes no vectors of what comes in, so it takes them. */
  get takesVectors(): boolean {
    return this.memory.models.ingestsByDreamer && checkable(this.memory.models.embeddingModel);
  }

  /** Items without a vector of the current model, for `by` alone or for everyone. Bind ?1 model, ?2 client or NULL, ?3 since, ?4 scopes. */
  private static readonly UNEMBEDDED = `FROM outbox o JOIN items i ON i.id = o.item_id
    WHERE o.op = 'upsert' AND NOT EXISTS (SELECT 1 FROM embeddings e WHERE e.item_id = i.id AND e.model = ?1)
      AND (?2 IS NULL OR (i.client_id = ?2 AND i.created_at >= ?3 AND i.scope IN (SELECT value FROM json_each(?4))))`;

  /** Labels without one, bound the same way: those of `by` are the ones its notes carry. */
  private static readonly UNEMBEDDED_LABELS = `FROM (SELECT category AS label, item_id FROM records WHERE type != 'none' UNION SELECT label, item_id FROM record_tags) t
    WHERE t.label NOT IN (SELECT label FROM record_labels WHERE model = ?1)
      AND (?2 IS NULL OR EXISTS (SELECT 1 FROM items i WHERE i.id = t.item_id AND i.client_id = ?2 AND i.created_at >= ?3 AND i.scope IN (SELECT value FROM json_each(?4))))`;

  private vectorBinds(by: WrittenBy | null): [string, string | null, number, string] {
    return [this.memory.models.embeddingModel, by?.client ?? null, by?.since ?? 0, JSON.stringify(by?.scopes ?? [])];
  }

  /** The texts of an atom, both or none: they are stored together. */
  private atomTexts(a: { id: string; claim: string; frame: string | null }): { id: string; text: string }[] {
    const sum = fnv1a(`${a.claim}\n${a.frame ?? ""}`);
    return [{ id: `a:${a.id}:${sum}:c`, text: a.claim }, ...(a.frame === null ? [] : [{ id: `a:${a.id}:${sum}:f`, text: a.frame }])];
  }

  /** The next texts that need a vector, at most `limit`: what was written since first, then labels, then atoms. */
  private textsWithoutVector(limit: number, by: WrittenBy | null): { id: string; text: string }[] {
    if (limit <= 0) return [];
    const binds = this.vectorBinds(by);
    const out = this.sql
      .exec(
        `SELECT i.id, i.content ${HandedVectors.UNEMBEDDED} GROUP BY i.id
         ORDER BY MIN(CASE o.created_at WHEN 0 THEN 2 WHEN ${OUTBOX_IMPORT} THEN 1 ELSE 0 END), MIN(o.seq) LIMIT ?5`,
        ...binds, limit,
      )
      .toArray()
      .map((r) => ({ id: `i:${r.id}:${fnv1a(String(r.content))}`, text: String(r.content) }));
    if (out.length < limit) {
      for (const r of this.sql.exec(`SELECT DISTINCT t.label ${HandedVectors.UNEMBEDDED_LABELS} ORDER BY t.label LIMIT ?5`, ...binds, limit - out.length).toArray()) {
        out.push({ id: `l:${r.label}`, text: String(r.label) });
      }
    }
    for (const a of out.length < limit ? this.memory.atoms.unembedded(limit - out.length, by) : []) {
      const texts = this.atomTexts(a);
      if (out.length + texts.length > limit) break;
      out.push(...texts);
    }
    return out.map((t) => ({ id: t.id, text: t.text.slice(0, EMBED_CHARS) }));
  }

  /** How many texts wait for a vector. */
  countWithoutVector(by: WrittenBy | null): number {
    const n = (sql: string, ...binds: SqlStorageValue[]) => Number(this.sql.exec(sql, ...binds).toArray()[0]?.n ?? 0);
    const binds = this.vectorBinds(by);
    return n(`SELECT COUNT(DISTINCT i.id) AS n ${HandedVectors.UNEMBEDDED}`, ...binds) + n(`SELECT COUNT(DISTINCT t.label) AS n ${HandedVectors.UNEMBEDDED_LABELS}`, ...binds) +
      this.memory.atoms.unembeddedTexts(by);
  }

  /**
   * What a connection wrote, as far as one conversation of it may see: the projects outside every wall and those
   * behind the wall of `savedIn`, where that conversation was saved. The rest waits for a dreamer.
   */
  private writtenBy(client: Client, since: number, savedIn?: string): WrittenBy {
    const walls = this.memory.projectWalls.walls();
    const own = savedIn === undefined ? null : wallOf(savedIn, walls);
    const open = (s: string) => [null, own].includes(wallOf(s, walls));
    const scopes = this.sql.exec("SELECT DISTINCT scope FROM items WHERE client_id = ?1 AND created_at >= ?2 UNION SELECT DISTINCT scope FROM atoms WHERE client_id = ?1 AND recorded_at >= ?2", client.id, since).toArray();
    return { client: client.id, since, scopes: scopes.map((r) => String(r.scope)).filter((s) => can(client, "read", s) && open(s)) };
  }

  /**
   * A ticket for the agent that just handed in its conversation, saved in `scope`: with it, a script in the
   * agent's shell embeds what this connection wrote in the last day, and nothing else (see `writtenBy` for
   * walls). Good for an hour; only its hash is kept. Null when nothing of it waits.
   */
  async vectorTicket(client: Client, scope: string): Promise<{ ticket: string; waiting: number } | null> {
    this.memory.userId(client);
    if (!this.takesVectors) return null;
    const now = Date.now();
    this.sweepTickets(now);
    this.memory.writes.sameAtomModel();
    const since = now - TICKET_REACH_MS;
    const waiting = this.countWithoutVector(this.writtenBy(client, since, scope));
    if (!waiting) return null;
    const ticket = newSecret(`${TICKET_PREFIX}${client.id}_`);
    this.memory.setMeta(`ticket:${await sha256Hex(ticket)}`, JSON.stringify({ client: client.id, since, scope, until: now + TICKET_MS }));
    return { ticket, waiting };
  }

  private sweepTickets(now: number): void {
    this.sql.exec("DELETE FROM meta WHERE key LIKE 'ticket:%' AND json_extract(value, '$.until') <= ?", now);
  }

  /**
   * Takes vectors and hands out the next texts. A dreamer's key is for every text; an agent's ticket or key
   * only for what it wrote itself. The vectors were checked against the instance's model (parseVectors).
   * Null: the ticket is not good any more.
   */
  async handVectors(client: Client, req: VectorsRequest, ticket?: string): Promise<VectorsResponse | null> {
    this.memory.userId(client);
    const none = { taken: 0, ignored: req.vectors.map((v) => v.id), texts: [], waiting: 0 };
    if (!this.takesVectors) return none;
    const now = Date.now();
    let since = now - TICKET_REACH_MS;
    let savedIn: string | undefined;
    if (ticket !== undefined) {
      this.sweepTickets(now);
      const held = this.memory.meta(`ticket:${await sha256Hex(ticket)}`);
      const t = held ? (JSON.parse(held) as { client: string; since: number; scope?: string }) : null;
      if (t?.client !== client.id) return null;
      since = t.since;
      savedIn = t.scope;
    }
    const by = client.grants.compute === true ? null : this.writtenBy(client, since, savedIn);
    this.memory.writes.sameAtomModel();
    const model = this.memory.models.embeddingModel;
    const binds = this.vectorBinds(by);
    const sent = new Map(req.vectors.map((v) => [v.id, v.vector]));
    const done = new Set<string>();
    const notes: string[] = [];
    const ids = [...sent.keys()].filter((id) => id.startsWith("i:")).map((id) => id.split(":")[1]!);
    for (const i of ids.length ? this.sql.exec(`SELECT DISTINCT i.id, i.kind, i.content ${HandedVectors.UNEMBEDDED} AND i.id IN (SELECT value FROM json_each(?5))`, ...binds, JSON.stringify(ids)).toArray() : []) {
      const id = `i:${i.id}:${fnv1a(String(i.content))}`;
      const vector = sent.get(id);
      if (!vector) continue;
      this.sql.exec(
        "INSERT INTO embeddings (item_id, model, vec) VALUES (?, ?, ?) ON CONFLICT (item_id) DO UPDATE SET model = excluded.model, vec = excluded.vec",
        i.id, model, encodeVector(vector),
      );
      done.add(id);
      if (i.kind === "note") notes.push(String(i.id));
    }
    this.memory.outbox.embedded(notes);
    const labels = [...sent.keys()].filter((id) => id.startsWith("l:")).map((id) => id.slice(2));
    for (const l of labels.length ? this.sql.exec(`SELECT DISTINCT t.label ${HandedVectors.UNEMBEDDED_LABELS} AND t.label IN (SELECT value FROM json_each(?5))`, ...binds, JSON.stringify(labels)).toArray() : []) {
      this.memory.records.saveLabel(String(l.label), sent.get(`l:${l.label}`)!);
      done.add(`l:${l.label}`);
      this.memory.records.labelCache = null;
    }
    const atoms = [...new Set([...sent.keys()].filter((id) => id.startsWith("a:")).map((id) => id.split(":")[1]!))];
    if (atoms.length) {
      for (const a of this.memory.atoms.unembedded(atoms.length, by, atoms)) {
        const parts = this.atomTexts(a).map((t) => ({ id: t.id, vector: sent.get(t.id) }));
        if (parts.some((p) => !p.vector)) continue;
        this.memory.atoms.saveVectors(a.id, model, parts[0]!.vector!, parts[1]?.vector ?? null);
        for (const p of parts) done.add(p.id);
      }
      if (!this.memory.atoms.unembedded(1).length) this.sql.exec("DELETE FROM jobs WHERE kind = 'embed'");
    }
    // The index write is the outbox's: it finds the stored vectors now.
    if (done.size) await this.memory.jobs.kick(100);
    return { taken: done.size, ignored: [...sent.keys()].filter((id) => !done.has(id)), texts: this.textsWithoutVector(req.want, by), waiting: this.countWithoutVector(by) };
  }
}
