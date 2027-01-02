// SPDX-License-Identifier: MIT
//
// Memory blocks: short texts with a label that agents are given whole, with their earlier versions.

import { can, type Client } from "../scopes";
import type { Block } from "./types";
import { ForbiddenError, toBlock, toBlockVersion } from "./shared";
import { Part } from "./part";

export class Blocks extends Part {
  async putBlock(
    client: Client,
    input: { scope: string; label: string; value: string; description?: string; charLimit?: number; ifVersion?: number },
  ): Promise<Block> {
    this.memory.userId(client);
    const existing = this.sql
      .exec("SELECT char_limit, version FROM blocks WHERE scope = ? AND label = ?", input.scope, input.label)
      .toArray()[0];
    // A writer that read version N only replaces version N (0: the block must not exist yet),
    // so two agents editing the same block cannot silently drop each other's change.
    const current = existing ? Number(existing.version) : 0;
    if (input.ifVersion !== undefined && input.ifVersion !== current) {
      throw new Error(`block changed: ${input.label} is at version ${current}, not ${input.ifVersion}; read it again`);
    }
    const charLimit = input.charLimit ?? (existing ? Number(existing.char_limit) : 2000);
    if (input.value.length > charLimit) {
      throw new Error(`block value has ${input.value.length} characters, limit is ${charLimit}; condense it first`);
    }
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO blocks (scope, label, value, description, char_limit, version, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT (scope, label) DO UPDATE SET
         value = excluded.value,
         description = COALESCE(excluded.description, blocks.description),
         char_limit = excluded.char_limit,
         version = blocks.version + 1,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
      input.scope, input.label, input.value, input.description ?? null, charLimit, now, client.id,
    );
    this.memory.audit(client, "block.put", { scope: input.scope, label: input.label });
    return this.listBlocks(client, [input.scope]).find((b) => b.label === input.label)!;
  }

  /**
   * Deletes a block and all its earlier values. For a reflection label the digest fingerprint
   * goes too, so the next reflection writes it again. False when there was no such block.
   */
  deleteBlock(client: Client, scope: string, label: string): boolean {
    this.memory.userId(client);
    if (!can(client, "write", scope)) throw new ForbiddenError(scope);
    let found = false;
    this.ctx.storage.transactionSync(() => {
      found = this.dropBlock(scope, label);
      if (found) this.memory.audit(client, "block.delete", { scope, label });
    });
    return found;
  }

  dropBlock(scope: string, label: string): boolean {
    if (!this.sql.exec("DELETE FROM blocks WHERE scope = ? AND label = ? RETURNING label", scope, label).toArray().length) return false;
    this.sql.exec("DELETE FROM block_versions WHERE scope = ? AND label = ?", scope, label);
    this.sql.exec("DELETE FROM meta WHERE key = ?", `digest:${scope}:${label}`);
    return true;
  }

  /** Earlier values of one block, newest first. The current value is in listBlocks. */
  blockVersions(client: Client, scopes: string[], label: string): Omit<Block, "charLimit">[] {
    this.memory.userId(client);
    return this.sql
      .exec("SELECT * FROM block_versions WHERE scope IN (SELECT value FROM json_each(?)) AND label = ? ORDER BY scope, version DESC", JSON.stringify(scopes), label)
      .toArray()
      .map(toBlockVersion);
  }

  listBlocks(client: Client, scopes: string[]): Block[] {
    this.memory.userId(client);
    if (scopes.length === 0) return [];
    return this.sql
      .exec("SELECT * FROM blocks WHERE scope IN (SELECT value FROM json_each(?)) ORDER BY scope, label", JSON.stringify(scopes))
      .toArray()
      .map(toBlock);
  }
}
