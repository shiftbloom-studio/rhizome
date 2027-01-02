// SPDX-License-Identifier: MIT
//
// Memories that come in from elsewhere: memory files of agents and folders of the person. Parsers are in
// src/importers.ts.

import type { Tracked } from "../walls";
import { can, type Client } from "../scopes";
import { newId, sha256Hex } from "../ids";
import { type Assistant, FOREIGN_FILE, type ListedMemory, parseFolderFile } from "../importers";
import { importance } from "../intel";
import type { NoteKind, Trust } from "./types";
import { type Dropped, ForbiddenError, OUTBOX_IMPORT } from "./shared";
import { Part } from "./part";

/** Notes one call of "Take back" deletes from an import. */
const TAKE_BACK_BATCH = 500;

export class Imports extends Part {
  /**
   * Adds many notes at once, e.g. from an imported CLAUDE.md. Notes whose exact
   * text already exists in the scope are skipped, so importing a file twice is
   * harmless. Near duplicates are merged later by the background resolver.
   */
  async importNotes(
    client: Client,
    input: { scope: string; notes: string[]; kind?: NoteKind; trust?: Trust; source?: string; track?: Tracked },
  ): Promise<{ added: number; skipped: number; ids: string[]; scope?: string; heldFor?: string }> {
    this.memory.userId(client);
    if (!can(client, "write", input.scope)) throw new ForbiddenError(input.scope);
    const now = Date.now();
    // Walls rule 3, as for remember: imported notes stay inside the wall, held for the person.
    const target = input.scope;
    const inside = input.track ? this.memory.projectWalls.writeInside(client, input.track, target, now) : null;
    if (inside) input = { ...input, scope: inside };
    const trust = input.trust ?? "user_confirmed";
    const ids: string[] = [];
    let skipped = 0;
    this.ctx.storage.transactionSync(() => {
      const existing = new Set(
        this.sql
          .exec("SELECT lower(content) AS c FROM items WHERE kind = 'note' AND scope = ? AND status != 'superseded'", input.scope)
          .toArray()
          .map((r) => String(r.c)),
      );
      for (const raw of input.notes) {
        const content = raw.trim();
        if (!content || existing.has(content.toLowerCase())) {
          skipped++;
          continue;
        }
        existing.add(content.toLowerCase());
        const id = newId();
        this.sql.exec(
          `INSERT INTO items (id, kind, episode_id, scope, content, note_kind, trust, client_id, agent, provider, model, t_event, created_at,
                              origin, importance, updated_at)
           VALUES (?, 'note', NULL, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 'import', ?, ?)`,
          id, input.scope, content, input.kind ?? "note", trust, client.id, client.agent, client.provider, now, now,
          importance({ trust, kind: "note", confirmations: 1, accessCount: 0, lastTouched: now }, now),
          now,
        );
        this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", id, now);
        if (inside) this.memory.projectWalls.hold(id, inside, target, "import", now);
        ids.push(id);
      }
      this.memory.audit(client, "notes.import", { scope: input.scope, added: ids.length, skipped, source: input.source ?? null });
    });
    if (ids.length) await this.memory.jobs.kick();
    return inside ? { added: ids.length, skipped, ids, scope: inside, heldFor: target } : { added: ids.length, skipped, ids };
  }

  /**
   * One page of a folder a person brings in (explorer). Every entry of a file becomes a note that
   * names the file and carries its date (parseFolderFile). A file already brought in with the same
   * content is skipped whole, and a note whose exact text the scope has is skipped, so the same
   * folder again adds nothing. The first page that adds a note opens one row in the dream journal
   * (action 'import'); later pages pass its `change` and add to it, and "Take back" there deletes
   * every note of the import (undoDream).
   */
  async importFiles(
    client: Client,
    input: { scope: string; name: string; files: { path: string; content: string; modified?: number }[]; change?: number },
  ): Promise<
    | { change: number | null; added: number; skipped: number; waiting: number; files: { path: string; added: number; skipped: number; unchanged?: true }[] }
    | { error: string }
  > {
    this.memory.userId(client);
    if (!can(client, "write", input.scope)) throw new ForbiddenError(input.scope);
    if (input.change !== undefined) {
      const row = this.sql.exec("SELECT action, scope, undone_at, json_extract(detail, '$.import.kept') AS going FROM dream_changes WHERE seq = ?", input.change).toArray()[0];
      if (!row || row.action !== "import" || row.scope !== input.scope) return { error: "this import is not open; start it again" };
      // `kept` is written with the first notes that are taken back.
      if (row.undone_at != null || row.going != null) return { error: "this import was taken back" };
    }
    const files = await Promise.all(input.files.map(async (f) => ({ ...f, hash: await sha256Hex(f.content) })));
    const now = Date.now();
    let change = input.change ?? null;
    // Files an earlier page of this import began: the messages of a mailbox and the parts of a long document share one path.
    const known = new Set(
      this.sql
        .exec("SELECT DISTINCT path FROM imported_files WHERE change = ? AND path IN (SELECT value FROM json_each(?))", change, JSON.stringify(input.files.map((f) => f.path)))
        .toArray()
        .map((r) => String(r.path)),
    );
    const out: { path: string; added: number; skipped: number; unchanged?: true }[] = [];
    let added = 0;
    let skipped = 0;
    this.ctx.storage.transactionSync(() => {
      // Only the texts this page could repeat, not every note of the scope.
      const parsed = files.map((f) => parseFolderFile(f.path, f.content, f.modified, now));
      const existing = this.alreadyIn(input.scope, parsed.flatMap((p) => p.notes));
      for (const [i, f] of files.entries()) {
        if (this.sql.exec("SELECT 1 FROM imported_files WHERE scope = ? AND path = ? AND hash = ?", input.scope, f.path, f.hash).toArray().length) {
          out.push({ path: f.path, added: 0, skipped: 0, unchanged: true });
          continue;
        }
        const { date, notes } = parsed[i]!;
        const at = date ?? now;
        // Mail is mostly somebody else's words, and so are many documents, which can also hold text nobody
        // sees on the page. Such notes never outrank what the person said, and OWN_WORDS and FOREIGN
        // keep them out of what agents are told unasked. The person can confirm a note.
        const trust: Trust = FOREIGN_FILE.test(f.path) ? "tool" : "user_confirmed";
        const ids: string[] = [];
        let same = 0;
        for (const content of notes) {
          if (existing.has(content.toLowerCase())) {
            same++;
            continue;
          }
          existing.add(content.toLowerCase());
          const id = newId();
          this.sql.exec(
            `INSERT INTO items (id, kind, episode_id, scope, content, note_kind, trust, client_id, agent, provider, model, t_event, created_at,
                                origin, importance, updated_at)
             VALUES (?, 'note', NULL, ?, ?, 'note', ?, ?, ?, ?, NULL, ?, ?, 'import', ?, ?)`,
            id, input.scope, content, trust, client.id, client.agent, client.provider, at, now,
            importance({ trust, kind: "note", confirmations: 1, accessCount: 0, lastTouched: at }, now),
            now,
          );
          this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", id, OUTBOX_IMPORT);
          ids.push(id);
        }
        if (ids.length && change === null) {
          change = Number(
            this.sql
              .exec(
                "INSERT INTO dream_changes (at, run, action, note, other, scope, reason, model, detail, refs) VALUES (?, NULL, 'import', '', NULL, ?, NULL, NULL, ?, '[]') RETURNING seq",
                now, input.scope, JSON.stringify({ import: { name: input.name, files: 0, added: 0, skipped: 0 } }),
              )
              .toArray()[0]!.seq,
          );
        }
        this.sql.exec(
          "INSERT INTO imported_files (scope, path, hash, change, ids, at) VALUES (?, ?, ?, ?, ?, ?)",
          input.scope, f.path, f.hash, ids.length ? change : null, JSON.stringify(ids), now,
        );
        out.push({ path: f.path, added: ids.length, skipped: same });
        added += ids.length;
        skipped += same;
      }
      if (change !== null) {
        const row = this.sql.exec("SELECT detail FROM dream_changes WHERE seq = ?", change).toArray()[0]!;
        const sum = (JSON.parse(String(row.detail)) as { import: { name: string; files: number; added: number; skipped: number } }).import;
        const read = new Set(out.filter((f) => !f.unchanged && !known.has(f.path)).map((f) => f.path)).size;
        this.sql.exec(
          "UPDATE dream_changes SET detail = ? WHERE seq = ?",
          JSON.stringify({ import: { ...sum, files: sum.files + read, added: sum.added + added, skipped: sum.skipped + skipped } }),
          change,
        );
      }
      // Ids and counts only, like the rest of the log: file names can say a lot.
      this.memory.audit(client, "notes.import", { scope: input.scope, added, skipped, files: files.length, change });
    });
    if (added) await this.memory.jobs.kick();
    return { change, added, skipped, waiting: this.importsWaiting(), files: out };
  }

  /** Those of the texts that a note of the scope says already, in lower case. SQLite folds only ASCII letters, so it does both sides. */
  private alreadyIn(scope: string, texts: string[]): Set<string> {
    return new Set(
      this.sql
        .exec(
          `SELECT content FROM items WHERE kind = 'note' AND scope = ? AND status != 'superseded'
             AND lower(content) IN (SELECT lower(value) FROM json_each(?))`,
          scope, JSON.stringify(texts),
        )
        .toArray()
        .map((r) => String(r.content).toLowerCase()),
    );
  }

  /** Which entries of a pasted list of memories the scope holds already, by position. Stores nothing. */
  knownMemories(client: Client, scope: string, texts: string[]): number[] {
    this.memory.userId(client);
    if (!can(client, "write", scope)) throw new ForbiddenError(scope);
    const existing = this.alreadyIn(scope, texts);
    return texts.flatMap((t, i) => (existing.has(t.toLowerCase()) ? [i] : []));
  }

  /**
   * Memories of ChatGPT or Gemini that the person pasted into the explorer and chose to keep. The assistant wrote
   * them down, so they stay unconfirmed (FOREIGN) unless the person says that they are true. Like a folder,
   * they are one row in the dream journal with "Take back", and their vectors come out of the imports' share.
   */
  async importMemories(
    client: Client,
    input: { scope: string; from: Assistant; entries: ListedMemory[]; confirmed: boolean },
  ): Promise<{ change: number | null; added: number; skipped: number; waiting: number }> {
    this.memory.userId(client);
    if (!can(client, "write", input.scope)) throw new ForbiddenError(input.scope);
    const now = Date.now();
    const trust: Trust = input.confirmed ? "user_confirmed" : "tool";
    // The same list may come again after some of it was forgotten, so its row is never "seen before".
    const batch = newId();
    const ids: string[] = [];
    let change: number | null = null;
    this.ctx.storage.transactionSync(() => {
      const existing = this.alreadyIn(input.scope, input.entries.map((e) => e.text));
      for (const { text, at } of input.entries) {
        if (existing.has(text.toLowerCase())) continue;
        existing.add(text.toLowerCase());
        const id = newId();
        this.sql.exec(
          `INSERT INTO items (id, kind, episode_id, scope, content, note_kind, trust, client_id, agent, provider, model, t_event, created_at,
                              origin, importance, updated_at)
           VALUES (?, 'note', NULL, ?, ?, 'note', ?, ?, ?, ?, NULL, ?, ?, 'import', ?, ?)`,
          id, input.scope, text, trust, client.id, input.from, input.from === "chatgpt" ? "openai" : "google", at ?? now, now,
          importance({ trust, kind: "note", confirmations: 1, accessCount: 0, lastTouched: at ?? now }, now),
          now,
        );
        this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", id, OUTBOX_IMPORT);
        ids.push(id);
      }
      const skipped = input.entries.length - ids.length;
      if (ids.length) {
        change = Number(
          this.sql
            .exec(
              "INSERT INTO dream_changes (at, run, action, note, other, scope, reason, model, detail, refs) VALUES (?, NULL, 'import', '', NULL, ?, NULL, NULL, ?, '[]') RETURNING seq",
              now, input.scope, JSON.stringify({ import: { name: input.from, from: input.from, files: 1, added: ids.length, skipped } }),
            )
            .toArray()[0]!.seq,
        );
        // In parts, because "Take back" deletes part by part.
        for (let i = 0; i < ids.length; i += TAKE_BACK_BATCH) {
          this.sql.exec(
            "INSERT INTO imported_files (scope, path, hash, change, ids, at) VALUES (?, ?, ?, ?, ?, ?)",
            input.scope, input.from, `${batch}:${i}`, change, JSON.stringify(ids.slice(i, i + TAKE_BACK_BATCH)), now,
          );
        }
      }
      this.memory.audit(client, "notes.import", { scope: input.scope, added: ids.length, skipped, change });
    });
    if (ids.length) await this.memory.jobs.kick();
    return { change, added: ids.length, skipped: input.entries.length - ids.length, waiting: this.importsWaiting() };
  }

  /** Notes of imports that search finds by their words only, until their vectors are made. */
  private importsWaiting(): number {
    return this.memory.models.modelsOff ? 0 : Number(this.sql.exec("SELECT COUNT(*) AS n FROM outbox WHERE op = 'upsert' AND created_at = ?", OUTBOX_IMPORT).toArray()[0]?.n ?? 0);
  }

  /**
   * Takes a folder import back: its notes are deleted like forget deletes them, and its files are
   * forgotten, so the folder can be brought in again. A note that a note of the person or of an
   * agent was merged into stays (deleting it would take theirs too), and so does one the person moved
   * out of the scope since. The journal row counts them.
   * A mailbox can hold many thousands of notes, so one call deletes TAKE_BACK_BATCH of them, file by
   * file, and says how many are left. The caller asks again until the import is taken back; one that
   * stopped halfway goes on from there.
   */
  async takeBackImport(client: Client, seq: number, scope: string): Promise<{ undone: true } | { undone: false; left: number }> {
    const now = Date.now();
    const files: number[] = [];
    const found = new Set<string>();
    for (const r of this.sql.exec("SELECT rowid AS file, ids FROM imported_files WHERE change = ? ORDER BY rowid LIMIT ?", seq, TAKE_BACK_BATCH).toArray()) {
      const of = JSON.parse(String(r.ids)) as string[];
      if (files.length && found.size + of.length > TAKE_BACK_BATCH) break;
      files.push(Number(r.file));
      for (const id of of) found.add(id);
    }
    const ids = [...found];
    let left = 0;
    const dropped: Dropped = { deleted: 0, sources: new Set(), revived: [], said: new Set(), places: new Set() };
    let kept = 0;
    this.ctx.storage.transactionSync(() => this.memory.guests.keepWithheld(() => {
      for (const id of ids) {
        const n = this.sql.exec("SELECT scope FROM items WHERE id = ? AND kind = 'note'", id).toArray()[0];
        if (!n) continue;
        const theirs = this.sql
          .exec("SELECT 1 FROM items WHERE superseded_by = ? AND status = 'superseded' AND origin != 'import' LIMIT 1", id)
          .toArray().length;
        if (theirs || n.scope !== scope || !can(client, "write", String(n.scope))) {
          kept++;
          continue;
        }
        this.memory.forgetting.dropNote(id, now, dropped);
      }
      this.sql.exec("DELETE FROM imported_files WHERE rowid IN (SELECT value FROM json_each(?))", JSON.stringify(files));
      const rest = this.sql.exec("SELECT COUNT(*) AS files, SUM(json_array_length(ids)) AS notes FROM imported_files WHERE change = ?", seq).toArray()[0]!;
      left = Number(rest.files) ? Math.max(1, Number(rest.notes)) : 0;
      // Their place in line for a vector goes too, so that what still waits is counted right.
      this.sql.exec("DELETE FROM outbox WHERE op = 'upsert' AND item_id IN (SELECT value FROM json_each(?)) AND item_id NOT IN (SELECT id FROM items)", JSON.stringify(ids));
      const row = this.sql.exec("SELECT detail FROM dream_changes WHERE seq = ?", seq).toArray()[0];
      const d = JSON.parse(String(row?.detail ?? "{}")) as { import?: Record<string, unknown> };
      this.sql.exec(
        "UPDATE dream_changes SET undone_at = ?, detail = ? WHERE seq = ?",
        left ? null : now, JSON.stringify({ ...d, import: { ...d.import, kept: Number(d.import?.kept ?? 0) + kept } }), seq,
      );
      this.memory.audit(client, "dream.undo", { change: seq, action: "import", notes: dropped.deleted, kept });
      this.memory.notes.dropOrphanEntities(dropped);
      this.memory.thoughts.dropThoughts();
    }));
    this.memory.forgetting.afterDrop(dropped);
    if (!left) this.memory.jobs.queueRecords();
    await this.memory.jobs.kick();
    return left ? { undone: false, left } : { undone: true };
  }
}
