// SPDX-License-Identifier: MIT
//
// Forgetting one memory, with everything that was made from it. What counts as the same words is in
// src/forget.ts.

import { claimForm, isAtomId } from "../atom-store";
import { type ForgetEqual, forgetEqual, leftovers, wordedAs, wordedOnlyIn, type Leftovers, type MergeRow, type Split, type Worded } from "../forget";
import { can, type Client, isOwner, readsEverything } from "../scopes";
import { isLoopId } from "../loops";
import { TRUST_RANK, closeValidity, earlierEnd } from "../intel";
import type { Forgotten } from "./types";
import { type Dropped, ForbiddenError, type ReasonEffects, nothingDropped } from "./shared";
import { Part } from "./part";

export class Forgetting extends Part {
  /**
   * Hard delete of one item, or of an episode with its chunks, its raw copy and the
   * notes that were taken from it alone. An excerpt id removes only that excerpt from
   * search: the conversation it came from still holds the text, so its id is returned.
   * `receipt` names the day recovery copies end; the full receipt comes from `receipt()`.
   * `still` names the notes and atoms that say the same words and stay, because they have another source.
   * With `equal: "delete"` those go too and `also` names them, as far as `mayDropEqual` allows; `still` names the rest.
   */
  async forget(client: Client, id: string, equal: ForgetEqual = forgetEqual(this.env.FORGET_EQUAL)): Promise<Forgotten> {
    this.memory.userId(client);
    if (this.memory.writes.hidden(client, id)) return { deleted: 0 };
    if (isLoopId(id)) return this.memory.loops.forgetLoop(client, id);
    if (isAtomId(id)) {
      // An atom from the extraction and its note are one memory: the note would say it again.
      const note = this.memory.atoms.noteOf(id);
      if (note === null) return this.forgetAtom(client, id, equal);
      const claims = this.memory.atoms.claims([id]);
      const words = this.sql.exec("SELECT content FROM items WHERE id = ?", note).toArray().map((r) => String(r.content));
      // One that was added to an older note goes alone. The note still says it, so the answer names it.
      if (this.memory.atoms.fromBackfill(id)) {
        const { still, also, ...res } = this.forgetAtom(client, id, equal);
        if (also?.includes(note)) return { ...res, also, ...(still ? { still } : {}) };
        const others = still?.filter((s) => s !== note) ?? [];
        return { ...res, note, ...(also ? { also } : {}), ...(others.length ? { still: others } : {}) };
      }
      const { still: _, also: first = [], ...res } = await this.forget(client, note, equal);
      // The atom can outlast its note, so what still says the same is only known after both.
      const said = new Set([...claims, ...words]);
      const rest = this.forgetAtom(client, id, equal);
      const also = [...first, ...(rest.also ?? [])];
      return { ...res, deleted: res.deleted + rest.deleted, ...(also.length ? { also } : {}), ...this.stillSaid(client, said) };
    }
    const episode = this.sql.exec("SELECT scope, r2_key FROM episodes WHERE id = ?", id).toArray()[0];
    const now = Date.now();
    if (episode) {
      if (!can(client, "write", String(episode.scope))) throw new ForbiddenError(String(episode.scope));
      const r2Key = String(episode.r2_key);
      const dropped = nothingDropped();
      let gone = { chunks: 0, atoms: 0 };
      let also: string[] = [];
      this.ctx.storage.transactionSync(() => {
        let chain: [number, number] | null = null;
        gone = this.dropEpisode(client, id, r2Key, now, dropped, (act) => {
          chain = this.memory.writeChain.chainedForget(() => {
            act();
            if (equal === "delete") also = this.dropEqual(client, [String(episode.scope)], now, dropped);
          });
        });
        this.memory.audit(client, "forget.episode", { id, chunks: gone.chunks, notes: dropped.deleted, chain, ...(gone.atoms ? { atoms: gone.atoms } : {}), ...(also.length ? { also: also.length } : {}), ...this.equalLeft(client, equal, dropped) });
        this.memory.notes.dropOrphanEntities(dropped);
        this.memory.thoughts.dropThoughts();
      });
      this.afterDrop(dropped, [id]);
      await this.purge(r2Key);
      await this.memory.jobs.kick();
      return { deleted: gone.chunks + 1 + dropped.deleted + gone.atoms, ...this.equalSaid(client, equal, also), ...this.stillSaid(client, dropped.said), receipt: this.memory.writeChain.deletionNotice(id) };
    }
    const item = this.sql.exec("SELECT scope, kind, episode_id FROM items WHERE id = ?", id).toArray()[0];
    if (!item) return { deleted: 0 };
    if (!can(client, "write", String(item.scope))) throw new ForbiddenError(String(item.scope));
    // A merged duplicate is the same fact under another id, and `remember` may have returned
    // exactly that id: forget the note it lives on in, which takes every duplicate with it.
    let target = id;
    for (const seen = new Set([id]); ; seen.add(target)) {
      const up = this.sql
        .exec(
          `SELECT s.id, s.scope FROM items i JOIN links l ON l.src = i.id AND l.dst = i.superseded_by AND l.kind = 'merged_into'
           JOIN items s ON s.id = i.superseded_by WHERE i.id = ? AND i.status = 'superseded'`,
          target,
        )
        .toArray()[0];
      if (!up || seen.has(String(up.id)) || !can(client, "write", String(up.scope))) break;
      target = String(up.id);
    }
    const dropped = nothingDropped();
    let also: string[] = [];
    this.ctx.storage.transactionSync(() => {
      this.memory.atoms.forgetWith([...new Set([id, target])], dropped.said);
      dropped.deleted += this.dropAtomsFrom(client, [...new Set([id, target])], dropped.said);
      const chain = this.memory.writeChain.chainedForget(() => {
        this.memory.guests.keepWithheld(() => this.dropNote(target, now, dropped));
        if (equal === "delete") also = this.dropEqual(client, [String(item.scope)], now, dropped);
      });
      this.memory.audit(client, "forget.item", { id, chain, ...(also.length ? { also: also.length } : {}), ...this.equalLeft(client, equal, dropped) });
      this.memory.notes.dropOrphanEntities(dropped);
      this.memory.thoughts.dropThoughts();
    });
    this.afterDrop(dropped);
    await this.memory.jobs.kick();
    const receipt = this.memory.writeChain.deletionNotice(id);
    if (item.kind === "chunk" && item.episode_id) return { deleted: dropped.deleted, episode: String(item.episode_id), receipt };
    return { deleted: dropped.deleted, ...this.equalSaid(client, equal, also), ...this.stillSaid(client, dropped.said), receipt };
  }

  /**
   * Deletes a conversation inside the caller's transaction, with what came from it alone. `chained` runs
   * the part that the receipt covers. The raw copy is left to a job, which the caller can run ahead of.
   */
  dropEpisode(client: Client, id: string, r2Key: string, now: number, dropped: Dropped, chained: (act: () => void) => void): { chunks: number; atoms: number } {
    const chunks = this.sql.exec("SELECT id FROM items WHERE episode_id = ?", id).toArray().map((r) => String(r.id));
    const worded = wordedOnlyIn(this.sql, id, (scope) => can(client, "write", scope));
    let atoms = this.dropAtomsFrom(client, [id, ...chunks, ...worded.notes], dropped.said);
    for (const w of worded.wordings) atoms += this.memory.atoms.forgetWording(w.note, w.until, dropped.said);
    chained(() => {
      this.dropWorded(worded, now, dropped);
      for (const c of chunks) this.memory.notes.dropDerived(c);
      this.memory.notes.dropDerived(id);
      this.sql.exec("DELETE FROM items WHERE episode_id = ?", id);
      this.sql.exec("DELETE FROM episodes WHERE id = ?", id);
      for (const c of chunks) this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('delete', ?, ?)", c, now);
      // The raw copy goes right after the commit; the job repeats the delete if R2 does not answer.
      this.memory.jobs.enqueue("purge", r2Key);
    });
    return { chunks: chunks.length, atoms };
  }

  /** Deletes these notes and earlier wordings inside the caller's transaction, after taking the merges with what stays apart. */
  private dropWorded(w: Worded, now: number, dropped: Dropped): void {
    this.memory.guests.keepWithheld(() => {
      const back = w.splits.filter((s) => this.splitMerge(s, now, dropped)).map((s) => s.child);
      for (const n of [...w.notes, ...w.wordings.map((x) => x.id)]) this.dropNote(n, now, dropped);
      for (const x of w.wordings) this.memory.rollups.dropQuotesOf(x, now, dropped);
      if (back.length) this.memory.reasons.reasonsTouched(back, now);
    });
  }

  /** Deletes exactly these notes and atoms, whatever else they were taken from. Inside the caller's transaction. */
  dropExactly(client: Client, notes: string[], atoms: string[], now: number, dropped: Dropped): void {
    const worded = wordedAs(this.sql, notes);
    this.memory.atoms.forgetWith(notes, dropped.said);
    dropped.deleted += this.dropAtomsFrom(client, notes, dropped.said);
    for (const w of worded.wordings) dropped.deleted += this.memory.atoms.forgetWording(w.note, w.until, dropped.said);
    dropped.deleted += this.memory.atoms.forget(atoms, dropped.said);
    this.dropWorded(worded, now, dropped);
  }

  /**
   * Deletes what says the same words as what just went, from any source, and answers its ids. The words of
   * these are not followed any further. Inside the caller's transaction.
   */
  dropEqual(client: Client, from: string[], now: number, dropped: Dropped): string[] {
    const free = this.equalTo(dropped.said).filter((p) => this.mayDropEqual(client, from, p.scope)).map((p) => p.id);
    if (!free.length) return [];
    const more: Dropped = { ...dropped, deleted: 0, said: new Set() };
    this.dropExactly(client, free.filter((id) => !isAtomId(id)), free.filter(isAtomId), now, more);
    dropped.deleted += more.deleted;
    return free;
  }

  /**
   * Whether the same words may go in this scope when something in `from` was forgotten. The person and an
   * admin decide for the whole memory. An agent's key reaches no further than what it may read and write,
   * never past a wall, and not into another project that is open to a colleague right now.
   */
  private mayDropEqual(client: Client, from: string[], scope: string): boolean {
    if (isOwner(client)) return true;
    if (!can(client, "read", scope) || !can(client, "write", scope)) return false;
    if (from.includes(scope)) return true;
    const wall = (s: string) => this.sql.exec("SELECT wall FROM walls WHERE scope = ? ORDER BY wall", s).toArray().map((r) => String(r.wall)).join("\n");
    if (!from.some((f) => wall(f) === wall(scope))) return false;
    return !this.sql.exec("SELECT 1 FROM guests WHERE scope = ? AND ended_at IS NULL AND ends_at > ? LIMIT 1", scope, Date.now()).toArray().length;
  }

  /** For the activity log: in how many places the same words stay after a key deleted them, also where it may not read. */
  private equalLeft(client: Client, equal: ForgetEqual, dropped: Dropped): { left?: number } {
    const left = equal === "delete" && !isOwner(client) ? this.equalTo(dropped.said).length : 0;
    return left ? { left } : {};
  }

  /** What an answer says about the same words elsewhere, when they were to go too. */
  private equalSaid(client: Client, equal: ForgetEqual, also: string[]): Pick<Forgotten, "also" | "unchecked"> {
    if (equal !== "delete") return {};
    // Not how many there are: that would tell a key what stands in a scope it may not read.
    return { ...(also.length ? { also } : {}), ...(readsEverything(client) ? {} : { unchecked: true as const }) };
  }

  /** Forgets the atoms that were taken from these conversations and notes and from nothing else. */
  private dropAtomsFrom(client: Client, sources: string[], said: Set<string>): number {
    return this.memory.atoms.forget(this.memory.atoms.takeFrom(sources).filter((a) => can(client, "write", this.memory.atoms.scopeOf(a)!)), said);
  }

  private forgetAtom(client: Client, id: string, equal: ForgetEqual): Forgotten {
    const scope = this.memory.atoms.scopeOf(id);
    if (scope === null) return { deleted: 0 };
    if (!can(client, "write", scope)) throw new ForbiddenError(scope);
    return this.ctx.storage.transactionSync(() => {
      const dropped = nothingDropped();
      dropped.deleted = this.memory.atoms.forget([id], dropped.said);
      let also: string[] = [];
      const chain = equal === "delete" ? this.memory.writeChain.chainedForget(() => (also = this.dropEqual(client, [scope], Date.now(), dropped))) : null;
      this.memory.audit(client, "forget.item", { id, ...(also.length ? { chain, also: also.length } : {}), ...this.equalLeft(client, equal, dropped) });
      if (also.length) this.memory.notes.dropOrphanEntities(dropped);
      // A dreamer may have been asked how it relates to others.
      this.memory.thoughts.dropThoughts();
      this.afterDrop(dropped);
      return { deleted: dropped.deleted, ...this.equalSaid(client, equal, also), ...this.stillSaid(client, dropped.said) };
    });
  }

  /** Notes and atoms anywhere that hold the same words as what was just forgotten, with the note each lives on in. */
  equalTo(said: Set<string>): { id: string; scope: string; into: string | null }[] {
    const forms = new Set([...said].map(claimForm).filter((f) => f !== ""));
    const found = new Map(this.memory.atoms.saying([...forms]).map((a) => [a.id, { scope: a.scope, into: null as string | null }]));
    for (const words of said) {
      // The first words as a phrase find the candidates, and all of them are compared then.
      const start = words.slice(0, 200).replace(/\S+$/, (cut) => (words.length > 200 && cut.length < 200 ? "" : cut));
      for (const r of this.sql
        .exec("SELECT i.id, i.scope, i.content, i.superseded_by FROM items_fts JOIN items i ON i.rowid = items_fts.rowid WHERE items_fts MATCH ? AND i.kind = 'note'", `"${start.replaceAll('"', " ")}"`)
        .toArray()) {
        if (forms.has(claimForm(String(r.content)))) found.set(String(r.id), { scope: String(r.scope), into: r.superseded_by === null ? null : String(r.superseded_by) });
      }
    }
    return [...found].map(([id, f]) => ({ id, ...f }));
  }

  /** The ones among them this client may read. */
  private stillSaid(client: Client, said: Set<string>): { still?: string[] } {
    const found = this.equalTo(said);
    const ids = new Set(found.map((f) => f.id));
    // Of notes that took each other's place the current one is enough: forgetting it takes the others.
    const still = found.filter((f) => can(client, "read", f.scope) && !(f.into !== null && ids.has(f.into))).map((f) => f.id);
    return still.length ? { still } : {};
  }

  /** Merged notes that have no conversation of their own any more (src/forget.ts). Ids only; changes nothing. */
  forgetLeftovers(client: Client): Leftovers {
    this.memory.userId(client);
    return leftovers(this.sql);
  }

  /**
   * Takes a merge of dreaming apart, inside the transaction of a forget: one of the two notes goes and
   * the other stays, each with what is its own. True when the merged note is the one that stays.
   */
  private splitMerge(s: Split, now: number, out: Dropped): boolean {
    const top = this.sql.exec("SELECT status, superseded_by FROM items WHERE id = ?", s.top).toArray()[0]!;
    this.unmerge(s.row, s.top, now);
    if (!s.stays) return false;
    if (top.status === "superseded" && top.superseded_by != null) {
      // What the two said was replaced since, so the note does not come back as current.
      this.memory.notes.supersede(s.child, String(top.superseded_by), now);
      return false;
    }
    this.sql.exec("UPDATE items SET status = 'active', superseded_by = NULL, valid_to = own_end, own_end = NULL, expired_at = NULL, updated_at = ? WHERE id = ?", now, s.child);
    this.memory.setMeta("rollups_due", "1");
    this.memory.notes.rescore(s.child, now);
    this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", s.child, now);
    out.revived.push(s.child);
    for (const from of s.gone) this.replacedInstead(from, s.child);
    return true;
  }

  /** What `from` had replaced is replaced by `to` from now on, which says the same. Merged notes and earlier wordings go with `from`. */
  private replacedInstead(from: string, to: string): void {
    const start = (id: string) => {
      const at = this.sql.exec("SELECT valid_from FROM items WHERE id = ?", id).toArray()[0]?.valid_from;
      return at == null ? null : Number(at);
    };
    for (const p of this.sql
      .exec(
        `SELECT id, valid_from, valid_to, own_end, expired_at, updated_at FROM items p WHERE superseded_by = ?1 AND status = 'superseded'
           AND NOT EXISTS (SELECT 1 FROM links l WHERE (l.src = p.id AND l.dst = ?1 AND l.kind = 'merged_into') OR (l.src = ?1 AND l.dst = p.id AND l.kind = 'reworded_from'))`,
        from,
      )
      .toArray()) {
      const begun = p.valid_from == null ? null : Number(p.valid_from);
      const ended = Number(p.expired_at ?? p.updated_at);
      // The end moves along with the replacement, and never past an end date the fact had on its own. What was never true has none.
      const end = p.valid_to == null ? null : earlierEnd(p.own_end == null ? null : Number(p.own_end), closeValidity(begun, start(to), ended));
      this.sql.exec("UPDATE items SET superseded_by = ?, valid_to = ? WHERE id = ?", to, end, p.id!);
      this.memory.notes.link(to, String(p.id), "supersedes", 1, ended);
    }
  }

  /** Gives a merged note back what the merge moved, from `top`, the note that holds it now. Its status is left to the caller. */
  unmerge(c: MergeRow, top: string, now: number): void {
    const note = String(c.note);
    const other = String(c.other);
    const d = JSON.parse(String(c.detail)) as { trust?: [string, string]; mentions?: string[]; links?: [string, string][]; reasons?: string[] };
    this.sql.exec("DELETE FROM links WHERE src = ? AND dst = ? AND kind = 'merged_into'", note, other);
    const { confirmations } = this.sql.exec("SELECT confirmations FROM items WHERE id = ?", note).toArray()[0]!;
    // The trust the merge gave the kept note goes back, unless it was raised again since. The same for the notes that one was merged into.
    type Moved = { id: string; seq: number; trust?: [string, string]; mentions?: string[]; links?: [string, string][]; reasons?: string[] };
    const chain: Moved[] = [];
    let trust = d.trust;
    for (let at: string | null = other; at !== null; ) {
      this.sql.exec(
        "UPDATE items SET confirmations = MAX(1, confirmations - ?), trust = CASE WHEN trust = ? THEN ? ELSE trust END, updated_at = ? WHERE id = ?",
        confirmations!, trust?.[1] ?? "", trust?.[0] ?? "", now, at,
      );
      this.memory.notes.rescore(at, now);
      if (at === top) break;
      const up: MergeRow | undefined = this.sql.exec("SELECT i.trust, i.superseded_by, c.seq, c.detail FROM items i LEFT JOIN dream_changes c ON c.note = i.id AND c.other = i.superseded_by AND c.action = 'merge' AND c.state = 'done' AND c.undone_at IS NULL WHERE i.id = ? ORDER BY c.seq DESC LIMIT 1", at).toArray()[0];
      // A merge nobody journalled lists nothing: then everything counts as moved on.
      const moved = up?.detail == null ? null : (JSON.parse(String(up.detail)) as Omit<Moved, "id" | "seq">);
      if (moved) chain.push({ ...moved, id: at, seq: Number(up!.seq) });
      const was = moved?.trust;
      trust = was && [(TRUST_RANK[was[0]] ?? 0) >= (TRUST_RANK[String(up!.trust)] ?? 0) ? was[0] : String(up!.trust), was[1]];
      at = up?.superseded_by == null ? null : String(up.superseded_by);
    }
    // A later merge moved on only what its kept note did not have yet. The rest stayed where it was, and what the kept note has is its own.
    const take = <K extends "mentions" | "links" | "reasons">(kind: K, one: NonNullable<Moved[K]>[number]): string => {
      const key = JSON.stringify(one);
      for (const m of chain) {
        const list = (m[kind] ?? []) as unknown[];
        const at = list.findIndex((x) => JSON.stringify(x) === key);
        if (at < 0) return m.id;
        // That merge does not hold it any more, so neither a later forget nor an undo counts it there.
        list.splice(at, 1);
      }
      return top;
    };
    for (const e of d.mentions ?? []) this.sql.exec("UPDATE OR IGNORE mentions SET ref = ? WHERE ref = ? AND entity_id = ?", note, take("mentions", e), e);
    for (const l of d.links ?? []) this.sql.exec("UPDATE OR IGNORE links SET src = ? WHERE src = ? AND dst = ? AND kind = ?", note, take("links", l), l[0], l[1]);
    for (const r of d.reasons ?? []) this.sql.exec("UPDATE OR IGNORE links SET dst = ? WHERE dst = ? AND src = ? AND kind = 'supports'", note, take("reasons", r), r);
    for (const { id: _, seq, ...detail } of chain) this.sql.exec("UPDATE dream_changes SET detail = ? WHERE seq = ?", JSON.stringify(detail), seq);
  }

  /**
   * Deletes one item inside the caller's transaction, with everything that would bring it back:
   * its merged duplicates (the same text under another id), earlier wordings of it and the
   * rollups that quote it.
   * Earlier versions it replaced move on to its own newer version; only when it was the
   * current one do they become current again.
   */
  dropNote(id: string, now: number, out: Dropped): void {
    const row = this.sql.exec("SELECT status, superseded_by FROM items WHERE id = ?", id).toArray()[0];
    if (!row) return;
    const doomed = [id];
    for (let i = 0; i < doomed.length; i++) {
      const duplicates = this.sql
        .exec(
          `SELECT i.id FROM items i WHERE i.superseded_by = ? AND i.status = 'superseded' AND EXISTS (
             SELECT 1 FROM links l WHERE (l.src = i.id AND l.dst = i.superseded_by AND l.kind = 'merged_into')
                OR (l.src = i.superseded_by AND l.dst = i.id AND l.kind = 'reworded_from'))`,
          doomed[i]!,
        )
        .toArray();
      for (const d of duplicates) if (!doomed.includes(String(d.id))) doomed.push(String(d.id));
    }
    // Not counted: a note and the atom beside it are one memory.
    this.memory.atoms.forgetWith(doomed, out.said);
    const gone = JSON.stringify(doomed);
    for (const w of this.sql.exec("SELECT content FROM items WHERE +kind = 'note' AND id IN (SELECT value FROM json_each(?))", gone).toArray()) out.said.add(String(w.content));
    const next =
      row.status === "superseded" && row.superseded_by && this.sql.exec("SELECT 1 FROM items WHERE id = ?", String(row.superseded_by)).toArray().length
        ? String(row.superseded_by)
        : null;
    const earlier = this.sql
      .exec(
        `SELECT p.id FROM items p WHERE p.status = 'superseded' AND p.superseded_by IN (SELECT value FROM json_each(?)) AND p.id NOT IN (SELECT value FROM json_each(?))`,
        gone, gone,
      )
      .toArray();
    const sources = new Set<string>();
    for (const d of doomed) {
      for (const l of this.sql.exec("SELECT dst FROM links WHERE src = ? AND kind = 'derived_from'", d).toArray()) if (!out.sources.has(String(l.dst))) sources.add(String(l.dst));
    }
    // Fact keys hold the note's wording on its source excerpts: drop them, they are rebuilt from the notes that stay.
    for (const ep of sources) {
      out.sources.add(ep);
      this.sql.exec("DELETE FROM chunk_keys WHERE rowid IN (SELECT rowid FROM items WHERE episode_id = ? AND +kind = 'chunk')", ep);
    }
    this.memory.rollups.markPlaces(doomed, out);
    const reasons: ReasonEffects = { lost: this.memory.reasons.decisionsLosing(doomed), changed: new Set(earlier.map((p) => String(p.id))) };
    for (const d of doomed) {
      // Rollups quote the note: they go with it, including earlier versions.
      this.memory.rollups.dropRollupsOf(d, now, reasons);
      this.memory.notes.dropDerived(d);
      this.memory.journal.dropJournalOf(d);
    }
    this.memory.rollups.dropDigestsIn(this.sql.exec("SELECT DISTINCT scope FROM items WHERE +kind = 'note' AND id IN (SELECT value FROM json_each(?))", gone).toArray().map((r) => String(r.scope)));
    for (const p of earlier) {
      const pid = String(p.id);
      if (next) {
        this.sql.exec("UPDATE items SET superseded_by = ? WHERE id = ?", next, pid);
        this.memory.notes.link(next, pid, "supersedes", 1, now);
        continue;
      }
      // The end the replacement gave the fact is lifted; an end date the fact had on its own counts again.
      this.sql.exec("UPDATE items SET status = 'active', superseded_by = NULL, valid_to = own_end, own_end = NULL, expired_at = NULL WHERE id = ?", pid);
      this.memory.setMeta("rollups_due", "1");
      out.revived.push(pid);
    }
    for (const d of doomed) {
      this.sql.exec("DELETE FROM items WHERE id = ?", d);
      this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('delete', ?, ?)", d, now);
    }
    this.memory.reasons.settleReasons(reasons, now);
    out.deleted += doomed.length;
  }

  /** Rebuilds the fact keys a delete touched. `skip` are conversations that were deleted with it. */
  afterDrop(dropped: Dropped, skip: string[] = []): void {
    for (const ep of dropped.sources) if (!skip.includes(ep)) this.memory.extraction.rebuildFactKeys(ep);
    if (dropped.revived.length) this.ctx.storage.transactionSync(() => dropped.revived.forEach((r) => this.memory.extraction.refreshFactKeys(r)));
  }

  /** Deletes a raw conversation from R2. On failure its `purge` job stays queued and repeats the delete. */
  async purge(r2Key: string): Promise<void> {
    try {
      await this.env.EPISODES.delete(r2Key);
      this.sql.exec("DELETE FROM jobs WHERE kind = 'purge' AND ref = ?", r2Key);
    } catch (err) {
      console.error("raw copy not deleted yet, will retry", String(err));
    }
  }
}
