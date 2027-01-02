// SPDX-License-Identifier: MIT
//
// What happens to notes that are already stored: links, entities, trust and importance, merging two of them,
// and replacing one by another.

import type { LoadedRegistry } from "../atoms";
import { settleInterim } from "../interim";
import { renameTopics } from "../map";
import type { Client } from "../scopes";
import { newId } from "../ids";
import { CHECKLIST, isNamed } from "../checklist";
import { keepsEntries } from "../dreaming";
import {
  DUPLICATE_SIMILARITY,
  LINK_SIMILARITY,
  TRUST_RANK,
  closeValidity,
  earlierEnd,
  decodeVector,
  entityKey,
  importance,
  nearest,
  type Extraction,
  type Relation,
} from "../intel";
import type { Author, MemoryItem, NoteInput, NoteKind } from "./types";
import { type Candidate, type Dropped, RECALLABLE, type Row, iso, saidBy, sameText, wording } from "./shared";
import { Part } from "./part";

/**
 * Reads something once per scope for a batch that goes through its notes scope by scope. Only the
 * last scope stays in memory: the vectors of 5,000 notes are 20 MB, and a Durable Object has 128.
 */
function perScope<T>(read: (scope: string) => T): (scope: string) => T {
  let last: { scope: string; value: T } | null = null;
  return (scope) => {
    if (last?.scope !== scope) {
      last = null;
      last = { scope, value: read(scope) };
    }
    return last.value;
  };
}

function drop(list: { id: string }[], id: string): void {
  const at = list.findIndex((c) => c.id === id);
  if (at >= 0) list.splice(at, 1);
}

function toItem(r: Row, author: Author | null): MemoryItem {
  return {
    id: String(r.id),
    kind: r.kind as "chunk" | "note",
    scope: String(r.scope),
    content: String(r.content),
    noteKind: (r.note_kind as string | null) ?? null,
    trust: String(r.trust),
    agent: String(r.agent),
    provider: String(r.provider),
    episodeId: (r.episode_id as string | null) ?? null,
    tEvent: iso(r.t_event),
    status: String(r.status ?? "active"),
    origin: String(r.origin ?? "agent"),
    author,
    saidBy: r.kind === "note" ? saidBy(r) : null,
    importance: Number(r.importance ?? 0.5),
    confirmations: Number(r.confirmations ?? 1),
    supersededBy: (r.superseded_by as string | null) ?? null,
    validFrom: r.valid_from == null ? null : iso(r.valid_from),
    validTo: r.valid_to == null ? null : iso(r.valid_to),
    expiredAt: r.expired_at == null ? null : iso(r.expired_at),
    ...(r.fades_at == null ? {} : { fadesAt: iso(r.fades_at) }),
  };
}

export class Notes extends Part {
  /** The note a merged duplicate lives on in, or the id itself. */
  mergedInto(id: string): string {
    for (const seen = new Set([id]); ; seen.add(id)) {
      const up = this.sql.exec("SELECT i.superseded_by AS id FROM items i JOIN links l ON l.src = i.id AND l.dst = i.superseded_by AND l.kind = 'merged_into' WHERE i.id = ? AND i.status = 'superseded'", id).toArray()[0];
      if (!up || seen.has(String(up.id))) return id;
      id = String(up.id);
    }
  }

  /** A second call with the same words can bring the person's word for them: the note and its atom rise to that trust, and never fall. */
  raiseTrust(client: Client, id: string, input: NoteInput, registry: LoadedRegistry | null, now: number): void {
    const note = this.sql.exec("SELECT trust, note_kind, t_event FROM items WHERE id = ?", id).toArray()[0];
    const trust = input.trust ?? "agent_inference";
    if (!note || (TRUST_RANK[trust] ?? 0) <= (TRUST_RANK[String(note.trust)] ?? 0)) return;
    this.sql.exec("UPDATE items SET trust = ?, updated_at = ? WHERE id = ?", trust, now, id);
    this.rescore(id, now);
    if (registry) this.memory.writes.noteAtom(client, id, { ...input, kind: String(note.note_kind) as NoteKind, tEvent: Number(note.t_event) }, registry, now);
  }

  /** A row of `items` as it is answered. A foreign author is rare, so the name is looked up only then. */
  item(r: Row): MemoryItem {
    if (r.author == null) return toItem(r, null);
    const id = String(r.author);
    return toItem(r, { id, name: String(this.sql.exec("SELECT name FROM people WHERE id = ?", id).toArray()[0]?.name ?? "") });
  }

  scopeOf(itemId: string): string | null {
    const row = this.sql.exec("SELECT scope FROM items WHERE id = ?", itemId).toArray()[0];
    return row ? String(row.scope) : null;
  }

  /**
   * What a relation comes to between a fact and the current note it is about. An update follows the time
   * things were said: when the fact is older than the note (`earlier`), the note stays current and the fact is the one
   * that is replaced.
   */
  ladder(relation: Relation, trust: string, at: number, target: { id: string; trust: string }): { relation: Relation; earlier: boolean } {
    const newRank = TRUST_RANK[trust] ?? 1;
    const oldRank = TRUST_RANK[target.trust] ?? 1;
    const said = this.sql.exec("SELECT t_event FROM items WHERE id = ?", target.id).toArray()[0]?.t_event;
    let earlier = relation === "update" && said != null && at < Number(said);
    // Trust ladder: a guess never replaces what the person said, whichever of the two is the
    // later one, and what the person said settles a dispute.
    if (relation === "update" && (earlier ? oldRank < newRank : newRank < oldRank)) relation = "contradicts";
    if (relation === "contradicts" && newRank > oldRank && newRank >= TRUST_RANK.user_confirmed!) {
      relation = "update";
      earlier = false;
    }
    // The person says what a tool or somebody else's text said: their words stand from now on, not the foreign ones with their trust.
    if (relation === "same" && target.trust === "tool" && newRank >= TRUST_RANK.user_confirmed!) {
      relation = "update";
      earlier = false;
    }
    return { relation, earlier };
  }

  /** Inserts or bumps entities, returns entity ids by key. */
  upsertEntities(entities: Extraction["entities"], seenAt: number): Map<string, string> {
    const ids = new Map<string, string>();
    for (const e of entities) {
      const key = entityKey(e.name);
      if (!key) continue;
      const existing = this.sql.exec("SELECT id FROM entities WHERE key = ?", key).toArray()[0];
      if (existing) {
        this.sql.exec(
          "UPDATE entities SET mentions = mentions + 1, last_seen = MAX(last_seen, ?), type = CASE WHEN type = 'concept' THEN ? ELSE type END WHERE id = ?",
          seenAt, e.type, existing.id,
        );
        ids.set(key, String(existing.id));
      } else {
        const id = newId();
        this.sql.exec(
          "INSERT INTO entities (id, key, name, type, mentions, first_seen, last_seen) VALUES (?, ?, ?, ?, 1, ?, ?)",
          id, key, e.name, e.type, seenAt, seenAt,
        );
        ids.set(key, id);
      }
    }
    return ids;
  }

  mention(ref: string, entityId: string): void {
    this.sql.exec("INSERT OR IGNORE INTO mentions (ref, entity_id) VALUES (?, ?)", ref, entityId);
  }

  link(src: string, dst: string, kind: string, weight: number, now: number): void {
    this.sql.exec(
      "INSERT INTO links (src, dst, kind, weight, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (src, dst, kind) DO UPDATE SET weight = MAX(weight, excluded.weight)",
      src, dst, kind, Math.round(weight * 1000) / 1000, now,
    );
  }

  /**
   * Replaces a note with a newer one. The old note stays, so the history of how a
   * memory changed can still be read: it gets status superseded, its record
   * expires now and, for an update over time (`endValidity`), its validity
   * interval closes where the new note's starts, or at its own end date when that
   * is earlier. `own_end` keeps that date for when the note becomes current again.
   */
  supersede(oldId: string, newId_: string, now: number, endValidity = true): void {
    const old = this.sql.exec("SELECT status, valid_from, valid_to, own_end FROM items WHERE id = ?", oldId).toArray()[0];
    const next = this.sql.exec("SELECT valid_from FROM items WHERE id = ?", newId_).toArray()[0];
    const again = old?.status === "superseded";
    const own = again ? old.own_end : old?.valid_to;
    const ownEnd = own == null ? null : Number(own);
    const closed = endValidity
      ? earlierEnd(ownEnd, closeValidity(old?.valid_from == null ? null : Number(old.valid_from), next?.valid_from == null ? null : Number(next.valid_from), now))
      : null;
    // What was replaced before keeps the end it got then.
    const validTo = again && old.valid_to != null ? Number(old.valid_to) : closed;
    this.sql.exec(
      `UPDATE items SET status = 'superseded', superseded_by = ?, updated_at = ?, expired_at = COALESCE(expired_at, ?), valid_to = ?, own_end = ?
       WHERE id = ?`,
      newId_, now, now, validTo, ownEnd, oldId,
    );
    this.link(newId_, oldId, "supersedes", 1, now);
    settleInterim(this.sql, newId_);
    this.memory.setMeta("rollups_due", "1");
    this.memory.extraction.refreshFactKeys(oldId);
    this.memory.reasons.reasonsTouched([oldId], now);
  }

  /** Follows superseded_by to the current version of a memory (at most 8 steps). */
  currentVersion(id: string): string {
    let current = id;
    for (let i = 0; i < 8; i++) {
      const row = this.sql.exec("SELECT superseded_by FROM items WHERE id = ? AND status = 'superseded'", current).toArray()[0];
      if (!row?.superseded_by) return current;
      current = String(row.superseded_by);
    }
    return current;
  }

  /** The notes a batch can be linked to: those of a note's scope and the profile, read once per scope and not once per note. */
  neighbours(): (scope: string) => Candidate[] {
    let profile: Candidate[] | undefined;
    return perScope((scope) => {
      profile ??= this.memory.extraction.candidates(["profile"]);
      return scope === "profile" ? profile : [...this.memory.extraction.candidates([scope]), ...profile];
    });
  }

  /** "similar" edges from one note to its closest neighbours in its scope and the profile. */
  linkSimilar(id: string, now: number, near: (scope: string) => Candidate[]): void {
    const row = this.sql.exec("SELECT i.scope, e.vec FROM items i JOIN embeddings e ON e.item_id = i.id WHERE i.id = ?", id).toArray()[0];
    if (!row) return;
    const vec = decodeVector(row.vec as ArrayBuffer);
    const pool = near(String(row.scope));
    for (const n of nearest(vec, pool.filter((c) => c.id !== id), 5, LINK_SIMILARITY)) {
      this.link(id, n.item.id, "similar", n.similarity, now);
    }
  }

  /**
   * Finds the note another one repeats, for a batch that goes through its notes scope by scope.
   * Only an equal note counts; a close one with another value stays and gets linked. Near-equal
   * rollups of dreaming (origin 'reflection') are summaries and still merge with each other, never
   * with a note, also when an agent saves the text of one.
   *
   * Equal notes are found by their wording, and only their vectors are read. Reading the vectors
   * of the whole scope for each note took longer than an alarm may run.
   */
  repeats(threshold: number) {
    const words = perScope((scope) => {
      const ids = new Map<string, string[]>();
      for (const r of this.sql
        .exec(
          `SELECT i.id, i.content FROM items i JOIN embeddings e ON e.item_id = i.id AND e.model = ?
           WHERE i.kind = 'note' AND i.origin != 'reflection' AND i.status IN ${RECALLABLE} AND i.scope = ?`,
          this.memory.models.embeddingModel, scope,
        )
        .toArray()) {
        const key = wording(r.content);
        const same = ids.get(key);
        if (same) same.push(String(r.id));
        else ids.set(key, [String(r.id)]);
      }
      return ids;
    });
    const rollups = perScope((scope) => this.memory.extraction.candidates([scope], [], true, true));
    const listed = (id: string) => this.sql.exec("SELECT dst FROM links WHERE src = ? AND kind = 'rolls_up'", id).toArray().map((l) => String(l.dst));
    return {
      /** The note this one repeats. `active`: a disputed one does not count. */
      of: (note: { id: string; scope: string; content: string; rollup: boolean; vec: Float32Array }, active: boolean) => {
        const pool = note.rollup
          ? rollups(note.scope).filter((c) => c.id !== note.id)
          : [...this.memory.extraction.notesById((words(note.scope).get(wording(note.content)) ?? []).filter((id) => id !== note.id)).values()].filter((c) => !active || c.status === "active");
        const near = nearest(note.vec, pool, note.rollup ? 5 : 1, threshold).map((n) => n.item);
        if (!note.rollup) return near[0] ?? null;
        // Two lists of one kind are close without saying the same: one goes only when the other names all of its notes and has all of its entries.
        const own = listed(note.id);
        return near.find((c) => { const theirs = new Set(listed(c.id)); return own.every((id) => theirs.has(id)) && keepsEntries(note.content, c.content); }) ?? null;
      },
      /** A note that was merged away is nobody's repeat any more. */
      gone: (scope: string, id: string) => drop(rollups(scope), id),
    };
  }

  /** Notes an agent wrote directly: each is merged into an existing equal note, otherwise linked. */
  settleNotes(ids: string[]): void {
    const repeats = this.repeats(DUPLICATE_SIMILARITY);
    const near = this.neighbours();
    for (const r of this.sql
      .exec(
        `SELECT i.id, i.scope, i.content, i.origin, e.vec FROM items i JOIN embeddings e ON e.item_id = i.id
         WHERE i.status = 'active' AND i.id IN (SELECT value FROM json_each(?)) ORDER BY i.scope, i.id`,
        JSON.stringify(ids),
      )
      .toArray()) {
      const note = { id: String(r.id), scope: String(r.scope), content: String(r.content), rollup: r.origin === "reflection", vec: decodeVector(r.vec as ArrayBuffer) };
      const now = Date.now();
      const same = repeats.of(note, false);
      this.ctx.storage.transactionSync(() => {
        if (same) this.merge(same.id, note.id, now);
        else this.linkSimilar(note.id, now, near);
      });
      if (!same) continue;
      if (note.rollup) repeats.gone(note.scope, note.id);
      drop(near(note.scope), note.id);
    }
  }

  /** Merges `loser` into `survivor`: confirmations add up, the higher trust wins (between rollups the lower), edges move over. */
  merge(survivor: string, loser: string, now: number): void {
    const s = this.sql.exec("SELECT trust, confirmations, content, origin FROM items WHERE id = ?", survivor).toArray()[0];
    const l = this.sql.exec("SELECT trust, confirmations, content, origin FROM items WHERE id = ?", loser).toArray()[0];
    if (!s || !l) return;
    // Rollups merge when they are close, not equal: the one that stays must not be trusted for words it did not come from.
    const rollups = s.origin === "reflection" && l.origin === "reflection" && !sameText(String(s.content), String(l.content));
    const higher = (TRUST_RANK[String(l.trust)] ?? 0) > (TRUST_RANK[String(s.trust)] ?? 0);
    const trust = String(higher !== rollups ? l.trust : s.trust);
    this.sql.exec(
      "UPDATE items SET trust = ?, confirmations = confirmations + ?, updated_at = ? WHERE id = ?",
      trust, Number(l.confirmations), now, survivor,
    );
    // A merged duplicate is still true (it lives on in the survivor); only its record expires. An end date of its own waits in own_end.
    this.sql.exec(
      `UPDATE items SET own_end = CASE WHEN status = 'superseded' THEN own_end ELSE valid_to END, valid_to = NULL,
         status = 'superseded', superseded_by = ?, updated_at = ?, expired_at = COALESCE(expired_at, ?) WHERE id = ?`,
      survivor, now, now, loser,
    );
    this.sql.exec("UPDATE OR IGNORE mentions SET ref = ? WHERE ref = ?", survivor, loser);
    this.sql.exec("UPDATE OR IGNORE links SET src = ? WHERE src = ? AND kind IN ('derived_from', 'similar')", survivor, loser);
    // The survivor says the same, so it is the reason, or the decision, from now on. Nothing is its own reason.
    this.sql.exec("UPDATE OR IGNORE links SET src = ?1 WHERE src = ?2 AND kind = 'supports' AND dst != ?1", survivor, loser);
    this.sql.exec("UPDATE OR IGNORE links SET dst = ?1 WHERE dst = ?2 AND kind = 'supports' AND src != ?1", survivor, loser);
    this.link(loser, survivor, "merged_into", 1, now);
    settleInterim(this.sql, survivor);
    // An open question about a forgotten reason moves on to the decision that stays.
    const forgotten = this.memory.reasons.forgottenQuestion(loser);
    if (forgotten) this.memory.reasons.askAboutForgotten(survivor, forgotten.scopes, now);
    this.memory.reasons.reasonsTouched([survivor, loser], now);
    this.rescore(survivor, now);
  }

  rescore(id: string, now: number): void {
    const r = this.sql.exec("SELECT kind, trust, confirmations, access_count, t_event, updated_at, last_accessed FROM items WHERE id = ?", id).toArray()[0];
    if (!r) return;
    const value = importance(
      {
        trust: String(r.trust), kind: r.kind as "chunk" | "note", confirmations: Number(r.confirmations), accessCount: Number(r.access_count),
        lastTouched: Math.max(Number(r.t_event), Number(r.updated_at ?? 0), Number(r.last_accessed ?? 0)),
      },
      now,
    );
    this.sql.exec("UPDATE items SET importance = ? WHERE id = ?", value, id);
  }

  /** Forgotten memories take the names only they mentioned with them. */
  dropOrphanEntities(dropped?: Dropped): void {
    this.sql.exec("DELETE FROM entities WHERE id NOT IN (SELECT entity_id FROM mentions)");
    // The map keeps a district whose name is gone until its notes are placed again.
    this.sql.exec("UPDATE map_cells SET label = 'other' WHERE level = 1 AND topic != '~' AND label != 'other' AND topic NOT IN (SELECT id FROM entities)");
    for (const place of dropped?.places ?? []) {
      const [scope, topic] = JSON.parse(place) as [string, string];
      renameTopics(this.sql, scope, [topic], Date.now());
    }
    if (dropped) this.sql.exec("DELETE FROM record_labels WHERE label NOT IN (SELECT category FROM records) AND label NOT IN (SELECT label FROM record_tags)");
    // A name on the checklist goes once nothing in its project uses it any more.
    for (const c of this.sql.exec("SELECT seq, scope, note FROM dream_changes WHERE action = ? AND json_extract(detail, '$.kind') = 'name'", CHECKLIST).toArray()) {
      if (!isNamed(this.sql, String(c.scope), String(c.note))) this.sql.exec("DELETE FROM dream_changes WHERE seq = ?", c.seq);
    }
  }

  /** Removes derived rows of an item or episode before it is deleted. */
  dropDerived(id: string): void {
    this.sql.exec("DELETE FROM withheld WHERE item_id = ?", id);
    this.sql.exec("DELETE FROM embeddings WHERE item_id = ?", id);
    this.sql.exec("DELETE FROM links WHERE src = ? OR dst = ?", id, id);
    this.sql.exec("DELETE FROM mentions WHERE ref = ?", id);
    this.sql.exec("DELETE FROM atom_links WHERE dst = ?", id);
    this.sql.exec("DELETE FROM jobs WHERE ref = ?", id);
    this.sql.exec("DELETE FROM meta WHERE key = ?", `extraction:${id}`);
  }

  isActive(id: string): boolean {
    return this.sql.exec("SELECT status FROM items WHERE id = ?", id).toArray()[0]?.status === "active";
  }

  /** The current version of a note, however often it was replaced. */
  latest(id: string): string {
    for (const seen = new Set([id]); ; seen.add(id)) {
      const up = this.sql.exec("SELECT superseded_by AS id FROM items WHERE id = ? AND status = 'superseded'", id).toArray()[0]?.id;
      if (up == null || seen.has(String(up))) return id;
      id = String(up);
    }
  }
}
