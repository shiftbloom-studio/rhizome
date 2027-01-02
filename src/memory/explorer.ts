// SPDX-License-Identifier: MIT
//
// What the memory explorer shows: the graph, the map, single memories and conversations, numbers and the log.

import { loadRegistry } from "../atoms";
import { AtomCounts } from "../atom-counts";
import { atomPath } from "../atom-path";
import { isAtomId } from "../atom-store";
import { firstDay, mapCellsAsOf, markChanged, type MapTime } from "../as-of";
import { cellNotes, districtRows, FOLLOWS, heldThen, locate, mapCells, nodeRows, noteColumns, onMap, placeScopes, timeArg } from "../map";
import { addFloors, floorsOf, mapLines, type Floor } from "../floors";
import { can, type Client, readsEverything } from "../scopes";
import { givenAt, starts } from "../touches";
import type { GraphEdge, GraphNode } from "./types";
import { MAX_JOB_ATTEMPTS, iso, saidBy } from "./shared";
import { Part } from "./part";

export class Explorer extends Part {
  listEpisodes(client: Client, scopes: string[], cursor?: number, limit = 50) {
    this.memory.userId(client);
    const rows = this.sql
      .exec(
        `SELECT id, scope, session_id, agent, provider, model, t_event, chars, preview FROM episodes
         WHERE scope IN (SELECT value FROM json_each(?)) AND t_event < ? ORDER BY t_event DESC LIMIT ?`,
        JSON.stringify(scopes),
        cursor ?? Number.MAX_SAFE_INTEGER,
        Math.min(limit, 200),
      )
      .toArray();
    return {
      episodes: rows.map((r) => ({
        id: String(r.id), scope: String(r.scope), sessionId: r.session_id as string | null, agent: String(r.agent),
        provider: String(r.provider), model: r.model as string | null, tEvent: iso(r.t_event), chars: Number(r.chars), preview: String(r.preview),
      })),
      nextCursor: rows.length ? Number(rows[rows.length - 1]!.t_event) : null,
    };
  }

  async getEpisode(client: Client, id: string) {
    this.memory.userId(client);
    const row = this.sql.exec("SELECT r2_key, scope FROM episodes WHERE id = ?", id).toArray()[0];
    if (!row || !can(client, "read", String(row.scope))) return null;
    const obj = await this.env.EPISODES.get(String(row.r2_key));
    // The raw copy keeps the scope it was saved in; a conversation can leave its project (moveToProfile).
    return obj ? { ...((await obj.json()) as Record<string, unknown>), scope: String(row.scope) } : null;
  }

  stats(client: Client) {
    this.memory.userId(client);
    const one = (q: string) => Number(this.sql.exec(q).toArray()[0]?.n ?? 0);
    return {
      episodes: one("SELECT COUNT(*) AS n FROM episodes"),
      items: one("SELECT COUNT(*) AS n FROM items"),
      notes: one("SELECT COUNT(*) AS n FROM items WHERE kind = 'note'"),
      blocks: one("SELECT COUNT(*) AS n FROM blocks"),
      // Deletes are always retried; an upsert that failed too often waits for the next requeue.
      // (8 is the number of tries the outbox gives a row before it sets it aside.)
      pendingVectors: one("SELECT COUNT(*) AS n FROM outbox WHERE attempts < 8 OR op = 'delete'"),
      stalledVectors: one("SELECT COUNT(*) AS n FROM outbox WHERE attempts >= 8 AND op = 'upsert'"),
      disputed: one("SELECT COUNT(*) AS n FROM items WHERE status = 'disputed'"),
      superseded: one("SELECT COUNT(*) AS n FROM items WHERE status = 'superseded'"),
      archived: one("SELECT COUNT(*) AS n FROM items WHERE status = 'archived'"),
      entities: one("SELECT COUNT(*) AS n FROM entities"),
      links: one("SELECT COUNT(*) AS n FROM links"),
      pendingJobs: one("SELECT COUNT(*) AS n FROM jobs WHERE attempts < " + MAX_JOB_ATTEMPTS),
      // Jobs that failed on every try. They stay in the table with their last error.
      failedJobs: one("SELECT COUNT(*) AS n FROM jobs WHERE attempts >= " + MAX_JOB_ATTEMPTS),
      lastReflection: this.memory.meta("last_reflection_at"),
      bytes: this.ctx.storage.sql.databaseSize,
      // Also without dreaming: a changed reason is asked about with no model at all.
      questions: this.memory.journal.openQuestions(),
      ...(this.memory.writes.atomsOn ? { atoms: one("SELECT COUNT(*) AS n FROM atoms WHERE state = 'active'") } : {}),
      ...(this.memory.models.modelsOff ? { modelsOff: true } : {}),
      ...((limited) => (limited ? { limited } : {}))(this.memory.models.limitStats()),
      ...(this.memory.dreaming.dreamingOn ? { dreaming: this.memory.dreaming.dreamingStats() } : {}),
      ...(this.memory.models.dreamers === "off" ? {} : { compute: this.memory.exchanges.computeStats() }),
    };
  }

  /** Counts for a connection that may read some projects only: nothing about the others, not even how much there is. */
  scopeStats(client: Client) {
    const list = JSON.stringify(this.scopes(client));
    const count = (table: string, where = "1") => Number(this.sql.exec(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where} AND scope IN (SELECT value FROM json_each(?))`, list).toArray()[0]?.n ?? 0);
    return {
      episodes: count("episodes"),
      items: count("items"),
      notes: count("items", "kind = 'note'"),
      blocks: count("blocks"),
      disputed: count("items", "status = 'disputed'"),
      superseded: count("items", "status = 'superseded'"),
      archived: count("items", "status = 'archived'"),
      ...(this.memory.writes.atomsOn ? { atoms: count("atoms", "state = 'active'") } : {}),
    };
  }

  /** Nodes and edges for the memory explorer: notes, episodes and the entities they mention. */
  graph(client: Client, scopes: string[], limit = 900, at: MapTime = {}): { nodes: GraphNode[]; edges: GraphEdge[]; truncated: boolean } {
    this.memory.userId(client);
    if (scopes.length === 0) return { nodes: [], edges: [], truncated: false };
    const scopeJson = JSON.stringify(scopes);
    const noteLimit = Math.min(Math.max(limit, 50), 2000);
    const notes = this.sql
      .exec(
        // The choice comes first, so the state then is only worked out for the notes that are drawn.
        `SELECT ${noteColumns(at, "?3")} FROM items WHERE id IN (
           SELECT id FROM items WHERE kind = 'note' AND ${onMap(at, "?3")} AND scope IN (SELECT value FROM json_each(?1))
           ORDER BY importance DESC, t_event DESC LIMIT ?2)
         ORDER BY importance DESC, t_event DESC`,
        scopeJson,
        noteLimit + 1,
        ...timeArg(at),
      )
      .toArray()
      // Without its place: this map finds its topics in the links.
      .map(({ topic: _, ...n }) => n);
    const truncated = notes.length > noteLimit;
    const episodes = this.sql
      .exec(
        `SELECT id, scope, agent, provider, t_event, preview, chars FROM episodes
         WHERE scope IN (SELECT value FROM json_each(?1)) AND ${heldThen(at, "?3")} ORDER BY t_event DESC LIMIT ?2`,
        scopeJson,
        Math.round(noteLimit / 3),
        ...(at.asOf ? [at.asOf.at] : []),
      )
      .toArray();
    return this.graphOf(notes.slice(0, noteLimit), episodes, truncated, at);
  }

  /** A row of `noteColumns` as a node of the explorer. */
  private noteNode(n: Record<string, SqlStorageValue>, { asOf, since }: MapTime, floor?: Floor): GraphNode {
    return {
      id: String(n.id), type: "note", label: String(n.content).slice(0, 220), scope: String(n.scope), kind: String(n.note_kind ?? "note"),
      trust: String(n.trust), status: String(n.status), importance: Number(n.importance), agent: String(n.agent),
      provider: String(n.provider), t: iso(n.t_event), weight: Number(n.confirmations),
      dreamed_at: n.dreamed_at == null || (asOf && Number(n.dreamed_at) > asOf.at) ? null : iso(n.dreamed_at),
      ...(n.topic == null ? {} : { topic: String(n.topic) }),
      ...(floor ? { floor } : {}),
      said_by: saidBy(n),
      ...(since === undefined ? {} : { changed: Number(n.changed) === 1 }),
    };
  }

  /**
   * The graph of these notes and conversations: them, the things they mention, and the links between all of it.
   * For a past day a thing weighs as much as these notes mention it, and links found later are left out.
   */
  private graphOf(notes: Record<string, SqlStorageValue>[], episodes: Record<string, SqlStorageValue>[], truncated: boolean, { asOf, since }: MapTime = {}): { nodes: GraphNode[]; edges: GraphEdge[]; truncated: boolean } {
    // Only the scopes and topics with a summary among these notes are read for their floors.
    const rolled = notes.filter((n) => n.origin === "reflection");
    const floors = rolled.length
      ? floorsOf(this.sql, [...new Set(rolled.map((n) => String(n.scope)))], { asOf, since }, rolled.some((n) => n.topic == null) ? undefined : [...new Set(rolled.map((n) => String(n.topic)))])
      : new Map<string, Floor>();
    const nodes = notes.map((n) => this.noteNode(n, { asOf, since }, floors.get(String(n.id))));
    for (const e of episodes) {
      nodes.push({
        id: String(e.id), type: "episode", label: String(e.preview).slice(0, 220), scope: String(e.scope), kind: "episode",
        trust: null, status: null, importance: 0.3, agent: String(e.agent), provider: String(e.provider), t: iso(e.t_event),
        weight: Number(e.chars), ...(e.topic == null ? {} : { topic: String(e.topic) }),
      });
    }
    const ids = JSON.stringify(nodes.map((n) => n.id));
    // Who mentions what, among the ids in ?1. An earlier wording has no mentions of its own: they went to the note
    // that took its place. The joins are in this order so that both parts read by id.
    const mentions = `SELECT ref, entity_id FROM mentions WHERE ref IN (SELECT value FROM json_each(?1))${
      asOf
        ? ` UNION ALL
          SELECT i.id, n.entity_id FROM json_each(?1) j CROSS JOIN items i ON i.id = j.value CROSS JOIN mentions n ON n.ref = i.superseded_by
          WHERE ${FOLLOWS("i")} AND NOT EXISTS (SELECT 1 FROM mentions o WHERE o.ref = i.id)`
        : ""
    }`;
    const entities = this.sql
      .exec(
        `SELECT e.id, e.name, e.type, e.mentions, e.last_seen, COUNT(*) AS visible FROM (${mentions}) m JOIN entities e ON e.id = m.entity_id
         GROUP BY e.id ORDER BY visible DESC LIMIT 300`,
        ids,
      )
      .toArray();
    for (const e of entities) {
      const mentioned = Number(asOf ? e.visible : e.mentions);
      nodes.push({
        id: String(e.id), type: "entity", label: String(e.name), scope: null, kind: String(e.type), trust: null, status: null,
        importance: Math.min(1, 0.3 + Math.log2(1 + mentioned) / 6), agent: null, provider: null, t: asOf ? null : iso(e.last_seen),
        weight: mentioned,
      });
    }
    const all = JSON.stringify(nodes.map((n) => n.id));
    // The `+` keeps SQLite on the first index: by the second, a thing that many notes mention is read in full.
    const edges: GraphEdge[] = this.sql
      .exec(
        `SELECT src, dst, kind, weight FROM links
         WHERE src IN (SELECT value FROM json_each(?1)) AND +dst IN (SELECT value FROM json_each(?1))${asOf?.clock === "known" ? " AND created_at <= ?2" : ""}`,
        all,
        ...(asOf?.clock === "known" ? [asOf.at] : []),
      )
      .toArray()
      .map((l) => ({ source: String(l.src), target: String(l.dst), kind: String(l.kind), weight: Number(l.weight) }));
    for (const m of this.sql
      .exec(
        `SELECT ref, entity_id FROM (${mentions}) WHERE +entity_id IN (SELECT value FROM json_each(?1))`,
        all,
      )
      .toArray()) {
      edges.push({ source: String(m.ref), target: String(m.entity_id), kind: "mentions", weight: 0.5 });
    }
    return { nodes, edges, truncated };
  }

  /** The map's cells of the given scopes with their counts (src/map.ts). Its size does not grow with the notes. */
  map(client: Client, scopes: string[], at: MapTime = {}) {
    this.memory.userId(client);
    const readable = scopes.filter((s) => can(client, "read", s));
    const first = { known: firstDay(this.sql, readable, "known"), true: firstDay(this.sql, readable, "true") };
    const cells = at.asOf ? mapCellsAsOf(this.sql, readable, at.asOf) : mapCells(this.sql, readable);
    if (at.since !== undefined) markChanged(this.sql, cells, readable, at.since);
    const named = addFloors(this.sql, cells, readable, at);
    const statements = named.length
      ? this.sql
          .exec(`SELECT ${noteColumns(at, "?2")} FROM items WHERE id IN (SELECT value FROM json_each(?1))`, JSON.stringify(named), ...timeArg(at))
          .toArray()
          .map((n) => this.noteNode(n, at, "statement"))
      : [];
    return {
      cells, statements, first,
      ...(at.asOf ? { asOf: iso(at.asOf.at), clock: at.asOf.clock } : {}),
      ...(at.since === undefined ? {} : { since: iso(at.since) }),
    };
  }

  /**
   * What runs below ground: things that notes on several topics mention, with their stops (src/floors.ts).
   * On a very large memory that takes about half a second, so other requests get their turn between its parts.
   */
  async mapLines(client: Client, scopes: string[], at: MapTime = {}) {
    this.memory.userId(client);
    const work = mapLines(this.sql, scopes.filter((s) => can(client, "read", s)), at);
    for (;;) {
      const part = work.next();
      if (part.done) return part.value;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  /** Keeps where the explorer drew the scopes the first time (src/map.ts). */
  mapPlace(client: Client, scopes: string[], sites: Record<string, unknown>): number {
    this.memory.userId(client);
    return placeScopes(this.sql, scopes.filter((s) => can(client, "write", s)), sites);
  }

  /** What the map draws of one opened scope: a share of every topic's notes, with their links (src/map.ts). */
  mapDistrict(client: Client, scope: string, limit?: number, at: MapTime = {}) {
    this.memory.userId(client);
    if (!can(client, "read", scope)) return null;
    const { notes, episodes, truncated } = districtRows(this.sql, scope, limit, at);
    return this.graphOf(notes, episodes, truncated, at);
  }

  /** Notes and conversations by id, each with the topic it stands on: search hits and links that point at the map. */
  mapNodes(client: Client, scopes: string[], ids: string[], at: MapTime = {}) {
    this.memory.userId(client);
    const { notes, episodes } = nodeRows(this.sql, scopes.filter((s) => can(client, "read", s)), ids, at);
    return this.graphOf(notes, episodes, false, at);
  }

  /** One page of the notes of a topic or building, newest first. */
  mapNotes(client: Client, scopes: string[], cell: string, cursor?: string, limit?: number, at: MapTime = {}) {
    this.memory.userId(client);
    return cellNotes(this.sql, cell, scopes.filter((s) => can(client, "read", s)), { cursor, limit, ...at }) ?? null;
  }

  /** How many claims stand where, by one field (src/atom-counts.ts). Without a field, one that is in use. */
  async mapFields(client: Client, scopes: string[], field?: string) {
    this.memory.userId(client);
    const readable = this.memory.writes.atomsOn ? scopes.filter((s) => can(client, "read", s)) : [];
    const { registry } = await loadRegistry(this.env);
    return new AtomCounts(this.sql, registry).count(readable, field);
  }

  /** The claims behind one of those numbers. */
  async mapClaims(client: Client, scope: string, topic: string, field: string, value: string) {
    this.memory.userId(client);
    if (!this.memory.writes.atomsOn || !can(client, "read", scope)) return { claims: [], more: false };
    const { registry } = await loadRegistry(this.env);
    return new AtomCounts(this.sql, registry).claims(scope, topic, field, value);
  }

  /** Where a note stands on the map: its cells from scope to building. */
  mapLocate(client: Client, scopes: string[], id: string) {
    this.memory.userId(client);
    const at = locate(this.sql, id);
    return at && scopes.includes(at.scope) && can(client, "read", at.scope) ? at : null;
  }

  /** One node with its provenance, neighbours and history, for the explorer's detail panel. */
  async detail(client: Client, id: string) {
    this.memory.userId(client);
    const neighbours = () => {
      const rows = this.sql
        .exec(
          `SELECT l.kind, l.weight, l.src, l.dst, l.created_at, i.origin, i.client_id, i.agent, i.kind AS item_kind, i.author,
                  COALESCE(i.content, e.preview) AS label, COALESCE(i.scope, e.scope) AS scope, i.status AS status, i.trust AS trust,
                  CASE WHEN i.id IS NOT NULL THEN 'note' ELSE 'episode' END AS type
           FROM links l
           LEFT JOIN items i ON i.id = CASE WHEN l.src = ?1 THEN l.dst ELSE l.src END
           LEFT JOIN episodes e ON e.id = CASE WHEN l.src = ?1 THEN l.dst ELSE l.src END
           WHERE l.src = ?1 OR l.dst = ?1
           ORDER BY l.weight DESC LIMIT 60`,
          id,
        )
        .toArray();
      return rows
        .filter((r) => r.scope === null || can(client, "read", String(r.scope)))
        .map((r) => ({
          id: String(r.src === id ? r.dst : r.src),
          direction: r.src === id ? "out" : "in",
          kind: String(r.kind),
          weight: Number(r.weight),
          type: String(r.type),
          label: r.label === null ? null : String(r.label).slice(0, 240),
          scope: r.scope === null ? null : String(r.scope),
          status: r.status === null ? null : String(r.status),
          trust: r.trust === null ? null : String(r.trust),
          at: iso(r.created_at),
          // Whose hand the note is in; a note of somebody else is not the reader's own.
          ...(r.item_kind === "note" && r.author == null ? { saidBy: saidBy(r), agent: String(r.agent) } : {}),
        }));
    };
    const entitiesOf = (ref: string) =>
      this.sql
        .exec("SELECT e.id, e.name, e.type FROM mentions m JOIN entities e ON e.id = m.entity_id WHERE m.ref = ? LIMIT 40", ref)
        .toArray()
        .map((e) => ({ id: String(e.id), name: String(e.name), type: String(e.type) }));

    if (isAtomId(id)) {
      const atom = this.memory.atoms.detail(id, (s) => can(client, "read", s));
      const note = atom && this.memory.atoms.noteOf(id);
      return atom && { type: "atom" as const, atom, path: atomPath(this.sql, note ? [id, note] : [id], (s) => can(client, "read", s)), ...(this.memory.ledger.ledgerOn ? { deliveredTo: this.memory.ledger.deliveredTo(id) } : {}) };
    }
    const item = this.sql.exec("SELECT * FROM items WHERE id = ?", id).toArray()[0];
    if (item) {
      if (!can(client, "read", String(item.scope))) return null;
      return {
        type: (item.kind === "note" ? "note" : "chunk") as "note" | "chunk", item: this.memory.notes.item(item), neighbours: neighbours(), entities: entitiesOf(id), accessCount: Number(item.access_count),
        ...(this.memory.ledger.ledgerOn ? { deliveredTo: this.memory.ledger.deliveredTo(id) } : {}),
        ...(item.kind === "note" ? { ...this.memory.reasons.decisionCard(client, id, item.note_kind === "decision"), trail: this.memory.reasons.trail(client, id), ...this.memory.reasons.notePath(client, id) } : {}),
      };
    }
    const episode = this.sql.exec("SELECT * FROM episodes WHERE id = ?", id).toArray()[0];
    if (episode) {
      if (!can(client, "read", String(episode.scope))) return null;
      const obj = await this.env.EPISODES.get(String(episode.r2_key));
      const raw = obj ? ((await obj.json()) as { messages?: unknown; text?: unknown }) : null;
      return {
        type: "episode" as const,
        episode: {
          id, scope: String(episode.scope), agent: String(episode.agent), provider: String(episode.provider),
          model: (episode.model as string | null) ?? null, tEvent: iso(episode.t_event), chars: Number(episode.chars),
          messages: raw?.messages ?? null, text: raw?.text ?? null,
        },
        neighbours: neighbours(),
        entities: entitiesOf(id),
      };
    }
    const entity = this.sql.exec("SELECT * FROM entities WHERE id = ?", id).toArray()[0];
    if (entity) {
      // A name alone can give something away: it is there only for who may read something that mentions it.
      const scopes = this.sql
        .exec("SELECT DISTINCT COALESCE(i.scope, e.scope) AS scope FROM mentions m LEFT JOIN items i ON i.id = m.ref LEFT JOIN episodes e ON e.id = m.ref WHERE m.entity_id = ?", id)
        .toArray();
      if (!readsEverything(client) && !scopes.some((r) => r.scope !== null && can(client, "read", String(r.scope)))) return null;
      const refs = this.sql
        .exec(
          `SELECT m.ref AS id, COALESCE(i.content, e.preview) AS label, COALESCE(i.scope, e.scope) AS scope,
                  CASE WHEN i.id IS NOT NULL THEN 'note' ELSE 'episode' END AS type, COALESCE(i.t_event, e.t_event) AS t
           FROM mentions m LEFT JOIN items i ON i.id = m.ref LEFT JOIN episodes e ON e.id = m.ref
           WHERE m.entity_id = ? ORDER BY t DESC LIMIT 80`,
          id,
        )
        .toArray()
        .filter((r) => r.scope !== null && can(client, "read", String(r.scope)))
        .map((r) => ({ id: String(r.id), label: String(r.label).slice(0, 240), scope: String(r.scope), type: String(r.type), t: iso(r.t) }));
      return {
        type: "entity" as const,
        entity: { id, name: String(entity.name), type: String(entity.type), mentions: Number(entity.mentions), firstSeen: iso(entity.first_seen), lastSeen: iso(entity.last_seen) },
        mentions: refs,
      };
    }
    return null;
  }

  /** Every scope that holds something, for the explorer's filters. */
  scopes(client: Client): string[] {
    this.memory.userId(client);
    return this.sql
      // From one scope to the next along the index: every request asks for this, and a large memory has a million items.
      .exec(
        `WITH RECURSIVE s(scope) AS (
           SELECT MIN(scope) FROM items
           UNION ALL SELECT (SELECT MIN(scope) FROM items WHERE scope > s.scope) FROM s WHERE s.scope IS NOT NULL),
         a(scope) AS (
           SELECT MIN(scope) FROM atoms
           UNION ALL SELECT (SELECT MIN(scope) FROM atoms WHERE scope > a.scope) FROM a WHERE a.scope IS NOT NULL)
         SELECT scope FROM s WHERE scope IS NOT NULL UNION SELECT scope FROM a WHERE scope IS NOT NULL UNION SELECT scope FROM episodes UNION SELECT scope FROM blocks ORDER BY scope`,
      )
      .toArray()
      .map((r) => String(r.scope))
      .filter((s) => can(client, "read", s));
  }

  /** The latest entries of the log. What guests read and mark is not listed here, only counted per day (shareReads); the audit export has every row. */
  activity(client: Client, limit = 50) {
    this.memory.userId(client);
    return this.sql
      .exec("SELECT at, client_id, action, detail FROM audit WHERE substr(action, 1, 6) != 'guest.' AND action != 'walk.mark' ORDER BY seq DESC LIMIT ?", Math.min(Math.max(Number.isFinite(limit) ? Math.trunc(limit) : 50, 1), 200))
      .toArray()
      .map((r) => ({ at: iso(r.at), client: String(r.client_id), action: String(r.action), detail: r.detail ? JSON.parse(String(r.detail)) : null }));
  }

  /** The get_context calls since a time (src/touches.ts). They are not in the log above. */
  starts(client: Client, from: number) {
    this.memory.userId(client);
    return starts(this.sql, from);
  }

  /** The notes one of them was given, by the connector's id and the time of the call. */
  givenAt(client: Client, by: string, at: number) {
    this.memory.userId(client);
    return givenAt(this.sql, by, at, (s) => can(client, "read", s));
  }
}
