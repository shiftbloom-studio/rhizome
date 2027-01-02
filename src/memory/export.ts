// SPDX-License-Identifier: MIT
//
// The export of a memory, page by page.

import { can, type Client } from "../scopes";
import { CHECKLIST } from "../checklist";
import type { DreamAction, ExportSection } from "./types";
import { CHAIN_PAGE, type Row, chainEntry, iso, toBlock, toBlockVersion, toOrder } from "./shared";
import { Part } from "./part";

/** Characters of raw conversation per export page (see exportSection). */
export const EXPORT_PAGE_CHARS = 4_000_000;

function toLoop(r: Row) {
  return {
    id: String(r.id),
    scope: String(r.scope),
    content: String(r.content),
    dueAt: r.due_at == null ? null : iso(r.due_at),
    agent: String(r.agent),
    provider: String(r.provider),
    createdAt: iso(r.created_at),
    closedAt: r.closed_at == null ? null : iso(r.closed_at),
    outcome: r.outcome == null ? null : String(r.outcome),
  };
}

export class Export extends Part {
  /** Everything the person owns, page by page, for export. */
  exportPage(client: Client, after = "", limit = 500) {
    this.memory.userId(client);
    const items = this.sql
      .exec("SELECT * FROM items WHERE id > ? ORDER BY id LIMIT ?", after, Math.min(limit, 1000))
      .toArray()
      .map((r) => this.memory.notes.item(r));
    const next = items.length ? items[items.length - 1]!.id : null;
    const blocks = after === "" ? this.sql.exec("SELECT * FROM blocks").toArray().map(toBlock) : [];
    const versions = after === "" ? this.sql.exec("SELECT * FROM block_versions ORDER BY scope, label, version DESC").toArray().map(toBlockVersion) : [];
    const loops = after === "" ? this.sql.exec("SELECT * FROM loops ORDER BY created_at").toArray().map(toLoop) : [];
    // Only what this client may read, e.g. another agent's private scope stays out.
    const readableLoops = loops.filter((l) => can(client, "read", l.scope));
    // Walls and standing orders come with the first page. Raw conversations and the audit log are
    // sections of their own (exportSection), since they grow without bound.
    const walls = after === "" ? Object.entries(this.memory.projectWalls.walls()).map(([name, scopes]) => ({ name, scopes: scopes.filter((s) => can(client, "read", s)) })).filter((w) => w.scopes.length) : [];
    const orders = after === "" ? this.sql.exec("SELECT * FROM orders ORDER BY created_at").toArray().map(toOrder).filter((o) => can(client, "read", o.scope)) : [];
    if (after === "") this.memory.audit(client, "export", { section: "memory" });
    return {
      items: items.filter((i) => can(client, "read", i.scope)),
      blocks: blocks.filter((b) => can(client, "read", b.scope)),
      blockVersions: versions.filter((v) => can(client, "read", v.scope)),
      ...(readableLoops.length ? { loops: readableLoops } : {}),
      ...(walls.length ? { walls } : {}),
      ...(orders.length ? { orders } : {}),
      next,
    };
  }

  /**
   * The parts of an export that exportPage leaves out, page by page: `conversations` are the raw
   * conversations as they were saved, `audit` is this memory's own log, `links` the typed edges
   * between notes and conversations, `dreams` the dream journal, `ledger` which connector was
   * given which memory and `atoms` the claims with typed fields (docs/atoms.md). `after` is the `next` of the page before.
   */
  async exportSection(client: Client, section: ExportSection, after = "", limit?: number) {
    this.memory.userId(client);
    const size = (fallback: number, max: number) => Math.min(Math.max(Number.isFinite(limit) ? Math.trunc(limit!) : fallback, 1), max);
    if (after === "") this.memory.audit(client, "export", { section });
    if (section === "chain") {
      // Hashes, refs and times only: what an offline check of the chain needs, and no memory text.
      const rows = this.sql.exec("SELECT seq, at, ref, op, leaf, hash FROM chain WHERE seq > ? ORDER BY seq LIMIT ?", Number(after) || 0, size(1000, CHAIN_PAGE)).toArray();
      return {
        chain: rows.map(chainEntry),
        ...(after === "" ? { seals: this.memory.writeChain.chainSeals() } : {}),
        next: rows.length ? String(rows[rows.length - 1]!.seq) : null,
      };
    }
    if (section === "atoms") {
      const page = this.memory.atoms.page(Number(after) || 0, size(500, 2000), (s) => can(client, "read", s));
      return { atoms: page.atoms, ...(after === "" ? { registries: this.memory.atoms.registries() } : {}), next: page.next };
    }
    if (section === "links") {
      // A link leaves only when the client may read both ends; an end that no longer exists counts as unreadable.
      const rows = this.sql
        .exec(
          `SELECT l.rowid AS rid, l.src, l.dst, l.kind, l.weight, l.created_at,
                  COALESCE(si.scope, se.scope) AS src_scope, COALESCE(di.scope, de.scope) AS dst_scope
           FROM links l
           LEFT JOIN items si ON si.id = l.src LEFT JOIN episodes se ON se.id = l.src
           LEFT JOIN items di ON di.id = l.dst LEFT JOIN episodes de ON de.id = l.dst
           WHERE l.rowid > ? ORDER BY l.rowid LIMIT ?`,
          Number(after) || 0,
          size(1000, 5000),
        )
        .toArray();
      return {
        links: rows
          .filter((r) => r.src_scope != null && r.dst_scope != null && can(client, "read", String(r.src_scope)) && can(client, "read", String(r.dst_scope)))
          .map((r) => ({ src: String(r.src), dst: String(r.dst), kind: String(r.kind), weight: Number(r.weight), at: iso(r.created_at) })),
        next: rows.length ? String(rows[rows.length - 1]!.rid) : null,
      };
    }
    if (section === "dreams") {
      const rows = this.sql.exec("SELECT * FROM dream_changes WHERE seq > ? ORDER BY seq LIMIT ?", Number(after) || 0, size(500, 2000)).toArray();
      return {
        dreams: rows
          .filter((r) => can(client, "read", String(r.scope)) && this.memory.reasons.reasonReadable(client, r))
          // What the person set aside on their checklist is for them alone, not for their agents.
          .filter((r) => r.action !== CHECKLIST || client.id.startsWith("web:"))
          .map((r) => ({
            seq: Number(r.seq), at: iso(r.at), run: r.run == null ? null : Number(r.run), action: String(r.action) as DreamAction,
            state: String(r.state), note: String(r.note), other: r.other == null ? null : String(r.other), scope: String(r.scope),
            reason: r.reason == null ? null : String(r.reason), model: r.model == null ? null : String(r.model),
            detail: JSON.parse(String(r.detail)) as unknown, refs: JSON.parse(String(r.refs)) as string[],
            undoneAt: r.undone_at == null ? null : iso(r.undone_at),
          })),
        next: rows.length ? String(rows[rows.length - 1]!.seq) : null,
      };
    }
    if (section === "ledger") {
      // deliveries has no rowid: the cursor is the last row's key, as JSON [item, client].
      let key: [string, string] = ["", ""];
      try {
        const k = JSON.parse(after) as unknown;
        if (Array.isArray(k) && k.length === 2) key = [String(k[0]), String(k[1])];
      } catch {
        // "" or a broken cursor starts at the beginning.
      }
      const rows = this.sql
        .exec("SELECT * FROM deliveries WHERE (item_id, client_id) > (?, ?) ORDER BY item_id, client_id LIMIT ?", key[0], key[1], size(1000, 5000))
        .toArray();
      const last = rows[rows.length - 1];
      return {
        ledger: rows
          .filter((r) => can(client, "read", String(r.scope)))
          .map((r) => ({
            item: String(r.item_id), client: String(r.client_id), agent: String(r.agent), provider: String(r.provider), scope: String(r.scope),
            firstAt: iso(r.first_at), lastAt: iso(r.last_at), times: Number(r.times), correctedAt: r.corrected_at == null ? null : iso(r.corrected_at),
          })),
        next: last ? JSON.stringify([String(last.item_id), String(last.client_id)]) : null,
      };
    }
    if (section === "audit") {
      const rows = this.sql.exec("SELECT seq, at, client_id, action, detail FROM audit WHERE seq > ? ORDER BY seq LIMIT ?", Number(after) || 0, size(500, 2000)).toArray();
      return {
        audit: rows.map((r) => ({ seq: Number(r.seq), at: iso(r.at), client: String(r.client_id), action: String(r.action), detail: r.detail ? JSON.parse(String(r.detail)) : null })),
        next: rows.length ? String(rows[rows.length - 1]!.seq) : null,
      };
    }
    const rows = this.sql.exec("SELECT * FROM episodes WHERE id > ? ORDER BY id LIMIT ?", after, size(20, 50)).toArray();
    const conversations = [];
    // Raw copies load whole and cross RPC (32 MiB cap): a page also ends once it holds about
    // EXPORT_PAGE_CHARS characters of conversation, but always carries at least one.
    let chars = 0;
    let last: string | null = null;
    for (const r of rows) {
      if (conversations.length && chars + Number(r.chars) > EXPORT_PAGE_CHARS) break;
      last = String(r.id);
      if (!can(client, "read", String(r.scope))) continue;
      chars += Number(r.chars);
      const obj = await this.env.EPISODES.get(String(r.r2_key));
      conversations.push({
        id: String(r.id),
        scope: String(r.scope),
        sessionId: r.session_id === null ? null : String(r.session_id),
        client: String(r.client_id),
        agent: String(r.agent),
        provider: String(r.provider),
        model: r.model === null ? null : String(r.model),
        at: iso(r.t_event),
        createdAt: iso(r.created_at),
        chars: Number(r.chars),
        // null when the raw copy is gone from storage; the row and its excerpts are still exported.
        raw: obj ? await obj.json() : null,
      });
    }
    return { conversations, next: last };
  }
}
