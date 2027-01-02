// SPDX-License-Identifier: MIT
//
// Walls between projects: which are set, what a conversation was given from behind one, and where it may
// write. Rules are in src/walls.ts.

import { settleInterim } from "../interim";
import { isAtomId } from "../atom-store";
import {
  apart,
  HANDLE_TTL_MS,
  isValidWallName,
  isWallableScope,
  latestWall,
  wallOf,
  WALL_LIMIT,
  WINDOW_MS,
  type Seen,
  type Tracked,
  type Walls,
} from "../walls";
import { can, type Client } from "../scopes";
import { byCodeUnit } from "../text";
import { ForbiddenError, iso } from "./shared";
import { Part } from "./part";

export class ProjectWalls extends Part {
  /** The person's walls, name -> project scopes. Empty when walls are off. */
  walls(): Walls {
    const out: Walls = {};
    for (const r of this.sql.exec("SELECT wall, scope FROM walls ORDER BY wall, scope").toArray()) {
      (out[String(r.wall)] ??= []).push(String(r.scope));
    }
    return out;
  }

  listWalls(client: Client): { name: string; scopes: string[] }[] {
    this.memory.userId(client);
    return Object.entries(this.walls()).map(([name, scopes]) => ({ name, scopes }));
  }

  /**
   * Puts exactly these project scopes behind the wall `name`. An empty list removes
   * the wall. A scope that is behind another wall has to leave that one first.
   */
  setWall(client: Client, name: string, scopes: string[]): { name: string; scopes: string[] } {
    this.memory.userId(client);
    if (!isValidWallName(name)) throw new Error("wall name must be a lowercase slug");
    const wanted = [...new Set(scopes)];
    const bad = wanted.find((s) => !isWallableScope(s));
    if (bad !== undefined) throw new Error(`only projects can be walled, not ${bad}`);
    const walls = this.walls();
    for (const s of wanted) {
      const other = wallOf(s, walls);
      if (other !== null && other !== name) throw new Error(`${s} is already behind the wall ${other}`);
    }
    if (!walls[name] && wanted.length && Object.keys(walls).length >= WALL_LIMIT) throw new Error(`the limit is ${WALL_LIMIT} walls`);
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM walls WHERE wall = ?", name);
      for (const s of wanted) this.sql.exec("INSERT INTO walls (scope, wall, created_at) VALUES (?, ?, ?)", s, name, now);
    });
    this.memory.audit(client, "wall", { name, scopes: wanted });
    return { name, scopes: wanted.sort(byCodeUnit) };
  }

  /** The key a conversation's reads are recorded under: its handle, or the connector for calls without one. */
  conversationKey(client: Client, track: Tracked): string {
    return track.conversation ? `h:${client.id}:${track.conversation}` : `c:${client.id}`;
  }

  /** Beside the connector's key, which every read counts for: the reads that came without a handle. */
  unnamedKey(client: Client): string {
    return `n:${client.id}`;
  }

  /** Walls this conversation was given memory from (walls rule 2). */
  seenWalls(client: Client, track: Tracked, now: number): Seen {
    const since = track.conversation ? now - HANDLE_TTL_MS : now - WINDOW_MS;
    const seen: Seen = new Map();
    const add = (key: string, after: number) => {
      for (const r of this.sql.exec("SELECT wall, scope, last_at FROM wall_reads WHERE conversation = ? AND last_at > ?", key, after).toArray()) {
        const prev = seen.get(String(r.wall));
        if (!prev || Number(r.last_at) > prev.at) seen.set(String(r.wall), { scope: String(r.scope), at: Number(r.last_at) });
      }
    };
    add(this.conversationKey(client, track), since);
    if (!track.conversation || !track.window) return seen;
    const own = track.conversation;
    const others = `h:${client.id}:`;
    // What the connector was given, by whom it was: without a handle, or under one that can be this session's.
    for (const r of this.sql.exec("SELECT conversation, wall, scope, last_at FROM wall_reads WHERE last_at > ? ORDER BY last_at", now - WINDOW_MS).toArray()) {
      const key = String(r.conversation);
      if (key !== this.unnamedKey(client) && !(key.startsWith(others) && !apart(own, key.slice(others.length)))) continue;
      const prev = seen.get(String(r.wall));
      if (!prev || Number(r.last_at) > prev.at) seen.set(String(r.wall), { scope: String(r.scope), at: Number(r.last_at) });
    }
    return seen;
  }

  /**
   * Records which walls a conversation was just given memory from. Reads under a
   * handle also count for the connector itself, so a call without the handle
   * within WINDOW_MS is treated as the same conversation.
   */
  recordReads(client: Client, track: Tracked, scopes: string[], now: number): void {
    const walls = this.walls();
    if (Object.keys(walls).length === 0) return;
    const byWall = new Map<string, string>();
    for (const s of scopes) {
      const w = wallOf(s, walls);
      if (w !== null) byWall.set(w, s);
    }
    if (byWall.size === 0) return;
    const keys = [track.conversation ? this.conversationKey(client, track) : this.unnamedKey(client), this.conversationKey(client, {})];
    for (const [wall, scope] of byWall) for (const key of keys) this.markRead(key, wall, scope, now);
    this.sql.exec("DELETE FROM wall_reads WHERE last_at < ?", now - HANDLE_TTL_MS);
  }

  markRead(key: string, wall: string, scope: string, at: number): void {
    this.sql.exec(
      `INSERT INTO wall_reads (conversation, wall, scope, last_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (conversation, wall) DO UPDATE SET scope = excluded.scope, last_at = excluded.last_at`,
      key, wall, scope, at,
    );
  }

  /**
   * Walls rule 3 for notes an agent writes: a conversation that was given memory
   * from a wall writes inside it. Returns the scope the note lands in instead of
   * `target`, or null when it can go where it was meant to.
   */
  writeInside(client: Client, track: Tracked, target: string, now: number): string | null {
    const walls = this.walls();
    if (Object.keys(walls).length === 0) return null;
    const last = latestWall(this.seenWalls(client, track, now));
    if (!last || wallOf(target, walls) === last.wall) return null;
    if (!can(client, "write", last.scope)) throw new Error(`this conversation was given memory from behind a wall, and this connection may not write to ${last.scope}`);
    return last.scope;
  }

  hold(itemId: string, fromScope: string, toScope: string, via: "extraction" | "remember" | "import" | "record", now: number): void {
    this.sql.exec(
      "INSERT INTO promotions (item_id, from_scope, to_scope, via, created_at) VALUES (?, ?, ?, ?, ?)",
      itemId, fromScope, toScope, via, now,
    );
  }

  /** Facts kept inside a wall that wanted to go elsewhere, oldest first. Forgotten notes and atoms drop out. */
  listHeld(client: Client) {
    this.memory.userId(client);
    return this.sql
      .exec(
        `SELECT p.seq, p.item_id, p.from_scope, p.to_scope, p.via, p.created_at,
                COALESCE(i.content, a.claim) AS content, COALESCE(i.note_kind, a.mode) AS note_kind, COALESCE(i.status, a.state) AS status
         FROM promotions p LEFT JOIN items i ON i.id = p.item_id LEFT JOIN atoms a ON a.id = p.item_id
         WHERE p.state = 'held' AND (i.id IS NOT NULL OR a.id IS NOT NULL) ORDER BY p.seq LIMIT 500`,
      )
      .toArray()
      .map((r) => ({
        id: Number(r.seq),
        itemId: String(r.item_id),
        content: String(r.content),
        kind: r.note_kind === null ? null : String(r.note_kind),
        status: String(r.status),
        from: String(r.from_scope),
        to: String(r.to_scope),
        via: String(r.via),
        at: iso(r.created_at),
      }));
  }

  /**
   * Decides a held promotion. release moves the note to where it wanted to go;
   * dismiss keeps it in its project for good. Returns null when there is nothing to decide.
   */
  async decideHeld(client: Client, id: number, decision: "release" | "dismiss"): Promise<{ id: number; itemId: string; scope: string } | null> {
    this.memory.userId(client);
    const row = this.sql
      .exec(
        "SELECT p.item_id, p.from_scope, p.to_scope, COALESCE(i.scope, a.scope) AS scope FROM promotions p LEFT JOIN items i ON i.id = p.item_id LEFT JOIN atoms a ON a.id = p.item_id WHERE p.seq = ? AND p.state = 'held' AND (i.id IS NOT NULL OR a.id IS NOT NULL)",
        id,
      )
      .toArray()[0];
    if (!row) return null;
    const itemId = String(row.item_id);
    const scope = decision === "release" ? String(row.to_scope) : String(row.scope);
    if (!can(client, "write", scope)) throw new ForbiddenError(scope);
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      if (decision === "release" && isAtomId(itemId)) this.memory.atoms.move(itemId, scope, now);
      else if (decision === "release" && String(row.scope) !== scope) {
        this.sql.exec("UPDATE items SET scope = ?, updated_at = ? WHERE id = ?", scope, now, itemId);
        for (const a of this.memory.atoms.ofNotes([itemId])) this.memory.atoms.move(a, scope, now);
        // In the profile fewer notes fade.
        settleInterim(this.sql, itemId);
        // Questions about the decision's reasons are read and answered where the decision is, and so is the checklist.
        this.sql.exec("UPDATE dream_changes SET scope = ? WHERE note = ? AND action IN ('reason', 'missing')", scope, itemId);
        // The vector index filters by scope: write the new scope there too.
        this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", itemId, now);
      }
      this.sql.exec("UPDATE promotions SET state = ?, decided_at = ? WHERE seq = ?", decision === "release" ? "released" : "dismissed", now, id);
      this.memory.audit(client, `held.${decision}`, { id: itemId, from: String(row.from_scope), to: String(row.to_scope) });
    });
    if (decision === "release") await this.memory.jobs.kick();
    return { id, itemId, scope };
  }
}
