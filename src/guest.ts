// SPDX-License-Identifier: MIT
//
// What a colleague sees of one shared project (docs/sharing.md). Everything a guest gets is built here,
// field by field, from the notes that may be shown; no row is passed through.
//
// Left out: other scopes, conversations and their excerpts, archived notes, and every note that waits for
// the person's word on whether it belongs in their profile (walls rule 3) or went there, with its other
// wordings, its duplicates and the rollups that quote it. While such a text may still be in the project's
// summary or in the names on the map, those are left out too.
//
// Nothing here writes: reading as a guest must not change the holder's memory. The one audit row per read
// is written by MemoryObject.guestRead. What a guest may write is in src/walk.ts.

import { buildingCell, cellNotes, decodeCursor, encodeCursor, mapCells, scopeCell, topicCell, type MapCell } from "./map";
import { ftsQuery } from "./text";

export type GuestRequest =
  | { kind: "overview" }
  | { kind: "notes"; cell: string; cursor?: string; limit?: number }
  | { kind: "note"; id: string }
  | { kind: "search"; query: string; limit?: number }
  | { kind: "walk"; cursor?: string };

/** Who asks for what: the row of the control database, checked there first. The memory checks its own entry again. */
export interface GuestPass {
  share: string;
  holder: string;
  /** The signed-in reader: the guest, or the holder looking at what the guest sees. */
  reader: string;
  scope: string;
}

/** One entry of the memory's own guest list. */
export interface GuestEntry {
  share: string;
  guest: string;
  scope: string;
  startsAt: number;
  endsAt: number;
  endedAt: number | null;
}

export const MAX_GUEST_QUERY = 500;
const LABEL = 220;
const MAX_LINKS = 60;
const MAX_LOOPS = 200;

type Row = Record<string, SqlStorageValue>;
const iso = (t: unknown) => (t == null ? null : new Date(Number(t)).toISOString());
const text = (v: unknown) => (v == null ? null : String(v));

/** The two dates and the end, compared on every read. The holder may look before it starts. */
export function entryAdmits(e: GuestEntry, pass: GuestPass, now: number): boolean {
  if (e.share !== pass.share || e.scope !== pass.scope || e.endedAt !== null || now >= e.endsAt) return false;
  if (pass.reader === pass.holder) return true;
  return e.guest === pass.reader && now >= e.startsAt;
}

export interface View {
  scope: string;
  /** Notes of the scope that may not be shown, as ids. */
  hidden: string[];
  /** Whether the topics on the map may be named: no hidden note is left in the project that a name could come from. */
  names: boolean;
  /** Texts made from the project's notes (summary, names on a cell) may be shown when written after this time; null: not at all. */
  summaryAfter: number | null;
}

/**
 * Works out what of a project a guest may see. With `at`, for the holder's record of a share that is over (src/walk.ts):
 * what waited for the person's word at that time counts as closed, and what came to wait later does not.
 */
export function guestView(sql: SqlStorage, scope: string, at?: number): View {
  const seeds = at === undefined
    ? sql.exec("SELECT item_id, state, decided_at FROM promotions WHERE from_scope = ? AND state IN ('held', 'released')", scope).toArray()
    : sql.exec("SELECT item_id, state, decided_at FROM promotions WHERE from_scope = ?1 AND created_at <= ?2 AND (state IN ('held', 'released') OR decided_at > ?2)", scope, at).toArray();
  const kept = sql.exec("SELECT w.item_id FROM withheld w JOIN items i ON i.id = w.item_id WHERE i.scope = ?", scope).toArray();
  const hidden = new Set([...seeds, ...kept].map((r) => String(r.item_id)));
  // Rollups quote their members; one that quotes a note that is gone from the project is not shown either.
  const rollups = sql
    .exec(
      `SELECT l.src, l.dst, m.scope FROM items r JOIN links l ON l.src = r.id AND l.kind = 'rolls_up' LEFT JOIN items m ON m.id = l.dst
       WHERE r.scope = ? AND r.origin = 'reflection'`,
      scope,
    )
    .toArray();
  let frontier = [...hidden];
  for (;;) {
    for (const r of rollups) {
      const id = String(r.src);
      if (!hidden.has(id) && (r.scope !== scope || hidden.has(String(r.dst)))) {
        hidden.add(id);
        frontier.push(id);
      }
    }
    if (!frontier.length) break;
    // Other wordings, duplicates and replaced versions, in both directions.
    const ids = JSON.stringify(frontier);
    frontier = [];
    for (const r of sql
      .exec(
        `SELECT dst AS id FROM links WHERE src IN (SELECT value FROM json_each(?1)) AND kind IN ('supersedes', 'merged_into', 'reworded_from')
         UNION SELECT src FROM links WHERE dst IN (SELECT value FROM json_each(?1)) AND kind IN ('supersedes', 'merged_into', 'reworded_from')
         UNION SELECT superseded_by FROM items WHERE id IN (SELECT value FROM json_each(?1)) AND superseded_by IS NOT NULL`,
        ids,
      )
      .toArray()) {
      const id = String(r.id);
      if (hidden.has(id)) continue;
      hidden.add(id);
      frontier.push(id);
    }
  }
  const inScope = hidden.size
    ? sql.exec("SELECT id, status FROM items WHERE scope = ? AND id IN (SELECT value FROM json_each(?))", scope, JSON.stringify([...hidden])).toArray()
    : [];
  const undecided = new Set(seeds.filter((r) => r.state === "held").map((r) => String(r.item_id)));
  // The summary is written from current notes. After a decision it has to be written anew to be shown.
  const quoted = inScope.some((r) => undecided.has(String(r.id)) || r.status === "active" || r.status === "disputed");
  const decided = Math.max(0, ...seeds.map((r) => Number(r.decided_at ?? 0)));
  return { scope, hidden: inScope.map((r) => String(r.id)), names: inScope.length === 0, summaryAfter: quoted ? null : decided };
}

/** One note of the project, or undefined when it is not there for a guest. */
function visible(sql: SqlStorage, view: View, id: string): Row | undefined {
  if (view.hidden.includes(id)) return undefined;
  return sql.exec("SELECT * FROM items WHERE id = ? AND kind = 'note' AND scope = ? AND status != 'archived'", id, view.scope).toArray()[0];
}

function cell(c: MapCell, names: boolean, top: string[]) {
  const { archived: _archived, ...states } = c.states;
  return {
    id: c.id, parent: c.parent, level: c.level,
    ...(c.kind === undefined ? {} : { kind: c.kind }),
    // Kinds and "other" are rhizome's own words; a topic is named after something the notes mention.
    label: names || c.level === "building" || c.id === scopeCell(c.scope) || c.id === topicCell(c.scope, "~") ? c.label : null,
    top,
    ord: c.ord, site: c.site, notes: c.notes, states, sources: c.sources, ...(c.kinds ? { kinds: c.kinds } : {}), ages: c.ages, from: c.from, to: c.to,
  };
}

/**
 * The names a guest may read on the map, taken from the notes as they are now. The names kept on the cells are
 * a night old: they can still name what only a forgotten note mentioned.
 */
function guestNames(sql: SqlStorage, view: View): { tops: Map<string, string[]>; topics: Set<string> } {
  const topics = new Set<string>();
  const counts = new Map<string, Map<string, number>>();
  for (const r of sql
    .exec(
      `SELECT i.topic, COALESCE(i.note_kind, 'note') AS kind, e.id, e.name, COUNT(*) AS n FROM items i
       JOIN mentions m ON m.ref = i.id JOIN entities e ON e.id = m.entity_id
       WHERE i.kind = 'note' AND i.scope = ? AND i.status != 'archived' AND i.id NOT IN (SELECT value FROM json_each(?)) GROUP BY 1, 2, 3`,
      view.scope, JSON.stringify(view.hidden),
    )
    .toArray()) {
    const topic = String(r.topic), name = String(r.name);
    if (r.id === r.topic) {
      topics.add(topic);
      continue;
    }
    for (const id of [topicCell(view.scope, topic), buildingCell(view.scope, topic, String(r.kind))]) {
      const names = counts.get(id) ?? new Map<string, number>();
      counts.set(id, names.set(name, (names.get(name) ?? 0) + Number(r.n)));
    }
  }
  const tops = new Map([...counts].map(([id, names]) => [id, [...names].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 3).map(([name]) => name)] as const));
  return { tops, topics };
}

export function guestOverview(sql: SqlStorage, view: View, opts: { loops: boolean; summaryBy: string }) {
  const { tops, topics } = view.names ? guestNames(sql, view) : { tops: new Map<string, string[]>(), topics: new Set<string>() };
  const cells = mapCells(sql, [view.scope], Date.now(), view.hidden).map((c) => cell(c, c.topic !== undefined && topics.has(c.topic), tops.get(c.id) ?? []));
  const summary = view.summaryAfter === null
    ? undefined
    : sql.exec("SELECT value, updated_at FROM blocks WHERE scope = ? AND label = 'summary' AND updated_by = ? AND updated_at > ?", view.scope, opts.summaryBy, view.summaryAfter).toArray()[0];
  // A loop that was meant for another scope and only landed here because of a wall is personal.
  const loops = opts.loops
    ? sql.exec("SELECT id, content, due_at, created_at FROM loops WHERE scope = ? AND closed_at IS NULL AND wanted IS NULL ORDER BY COALESCE(due_at, created_at), id LIMIT ?", view.scope, MAX_LOOPS).toArray()
    : [];
  return {
    scope: view.scope,
    notes: cells.find((c) => c.level === "scope")?.notes ?? 0,
    summary: summary ? { text: String(summary.value), writtenAt: iso(summary.updated_at) } : null,
    loops: loops.map((l) => ({ id: String(l.id), content: String(l.content), dueAt: iso(l.due_at), openedAt: iso(l.created_at) })),
    cells,
  };
}

interface ListRow {
  id: string;
  label: string;
  kind: string;
  trust: string;
  status: string;
  agent: string;
  provider: string;
  t: string | null;
}

/** Each listed note with its place on the map and, when somebody else than the holder wrote it, that person's name. */
function listed(sql: SqlStorage, notes: ListRow[]) {
  const more = new Map(
    sql
      .exec("SELECT i.id, i.topic, p.name FROM items i LEFT JOIN people p ON p.id = i.author WHERE i.id IN (SELECT value FROM json_each(?))", JSON.stringify(notes.map((n) => n.id)))
      .toArray()
      .map((r) => [String(r.id), r]),
  );
  return notes.map((n) => ({
    id: n.id, label: n.label, kind: n.kind, trust: n.trust, status: n.status, agent: n.agent, provider: n.provider, t: n.t,
    topic: text(more.get(n.id)?.topic), author: text(more.get(n.id)?.name),
  }));
}

const LIST_PAGE = 500;

/** The whole project page by page, newest first. */
function projectNotes(sql: SqlStorage, view: View, req: { cursor?: string; limit?: number }) {
  const limit = Math.min(Math.max(Math.floor(req.limit ?? 200), 1), LIST_PAGE);
  const after = decodeCursor(req.cursor);
  const rows = sql
    .exec(
      `SELECT id, content, note_kind, trust, status, agent, provider, t_event FROM items
       WHERE kind = 'note' AND scope = ?1 AND status != 'archived' AND id NOT IN (SELECT value FROM json_each(?2))
         AND (?3 IS NULL OR t_event < ?3 OR (t_event = ?3 AND id < ?4))
       ORDER BY t_event DESC, id DESC LIMIT ?5`,
      view.scope, JSON.stringify(view.hidden), after?.t ?? null, after?.id ?? "", limit + 1,
    )
    .toArray();
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { cell: scopeCell(view.scope), notes: page.map(row), next: rows.length > limit && last ? encodeCursor({ t: Number(last.t_event), id: String(last.id) }) : null };
}

const row = (n: Row): ListRow => ({
  id: String(n.id), label: String(n.content).slice(0, LABEL), kind: text(n.note_kind) ?? "note", trust: String(n.trust), status: String(n.status),
  agent: String(n.agent), provider: String(n.provider), t: iso(n.t_event),
});

export function guestNotes(sql: SqlStorage, view: View, req: { cell: string; cursor?: string; limit?: number }) {
  const limit = Number.isFinite(req.limit) ? req.limit : undefined;
  const page = req.cell === scopeCell(view.scope)
    ? projectNotes(sql, view, { cursor: req.cursor, limit })
    : cellNotes(sql, req.cell, [view.scope], { cursor: req.cursor, limit, hidden: view.hidden });
  // A cell with nothing to show is answered like one that does not exist: it may hold hidden notes only.
  if (!page || (!page.notes.length && !req.cursor)) return null;
  return { cell: page.cell, notes: listed(sql, page.notes), next: page.next };
}

/** What stays closed when this project is shared, as counts, for the holder only. */
export function keptPrivate(sql: SqlStorage, view: View) {
  const n = (q: string, ...args: SqlStorageValue[]) => Number(sql.exec(q, ...args).one().n);
  const notes = "SELECT COUNT(*) AS n FROM items WHERE kind = 'note' AND status != 'archived'";
  return {
    profile: n(`${notes} AND scope = 'profile'`),
    agents: n(`${notes} AND scope LIKE 'agent:%'`),
    projects: sql
      .exec("SELECT scope, COUNT(*) AS n FROM items WHERE kind = 'note' AND status != 'archived' AND scope LIKE 'project:%' AND scope != ? GROUP BY scope ORDER BY scope", view.scope)
      .toArray()
      .map((r) => ({ scope: String(r.scope), notes: Number(r.n) })),
    conversations: n("SELECT COUNT(*) AS n FROM episodes WHERE scope = ?", view.scope),
    held: n(`${notes} AND scope = ? AND id IN (SELECT value FROM json_each(?))`, view.scope, JSON.stringify(view.hidden)),
    archived: n("SELECT COUNT(*) AS n FROM items WHERE kind = 'note' AND status = 'archived' AND scope = ?", view.scope),
  };
}

export function guestNote(sql: SqlStorage, view: View, id: string) {
  const n = visible(sql, view, id);
  if (!n) return null;
  const links = sql
    .exec(
      `SELECT l.src, l.kind, o.id, o.content, o.status FROM links l
       JOIN items o ON o.id = CASE WHEN l.src = ?1 THEN l.dst ELSE l.src END
       WHERE (l.src = ?1 OR l.dst = ?1) AND o.id != ?1 AND o.kind = 'note' AND o.scope = ?2 AND o.status != 'archived'
         AND o.id NOT IN (SELECT value FROM json_each(?3))
       ORDER BY l.weight DESC, o.id LIMIT ?4`,
      id, view.scope, JSON.stringify(view.hidden), MAX_LINKS,
    )
    .toArray();
  const by = n.superseded_by == null ? undefined : visible(sql, view, String(n.superseded_by));
  const author = n.author == null ? null : { id: String(n.author), name: String(sql.exec("SELECT name FROM people WHERE id = ?", n.author).toArray()[0]?.name ?? "") };
  return {
    id, content: String(n.content), kind: String(n.note_kind ?? "note"), trust: String(n.trust), status: String(n.status),
    origin: String(n.origin ?? "agent"), agent: String(n.agent), provider: String(n.provider), author,
    t: iso(n.t_event), validFrom: iso(n.valid_from), validTo: iso(n.valid_to), supersededBy: by ? String(by.id) : null,
    // That it was taken from a conversation is said; the conversation itself stays closed.
    fromConversation: sql.exec("SELECT 1 FROM links WHERE src = ? AND kind = 'derived_from' LIMIT 1", id).toArray().length > 0,
    links: links.map((l) => ({ id: String(l.id), kind: String(l.kind), direction: l.src === id ? "out" : "in", label: String(l.content).slice(0, LABEL), status: String(l.status) })),
  };
}

/** Keyword search over what a guest may see. No vectors and no model, so it works with MODELS=off too. */
export function guestSearch(sql: SqlStorage, view: View, req: { query: string; limit?: number }) {
  const match = ftsQuery(req.query.slice(0, MAX_GUEST_QUERY));
  if (!match) return { notes: [] };
  const limit = Math.min(Math.max(Math.floor(Number.isFinite(req.limit) ? req.limit! : 20), 1), 50);
  const found = sql
    .exec(
      `SELECT i.id, i.content, i.note_kind, i.trust, i.status, i.agent, i.provider, i.t_event FROM items_fts JOIN items i ON i.rowid = items_fts.rowid
       WHERE items_fts MATCH ? AND i.kind = 'note' AND i.scope = ? AND i.status IN ('active', 'disputed')
         AND i.id NOT IN (SELECT value FROM json_each(?))
       ORDER BY bm25(items_fts), i.id LIMIT ?`,
      match, view.scope, JSON.stringify(view.hidden), limit,
    )
    .toArray();
  return { notes: listed(sql, found.map(row)) };
}
