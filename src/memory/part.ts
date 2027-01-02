// SPDX-License-Identifier: MIT
//
// A memory is one Durable Object (src/memory-object.ts). What it can do is split into parts, one file
// each in this folder. All parts work on the same storage and reach each other through `memory`.

import type { Env } from "../env";
import type { MemoryObject } from "../memory-object";

export class Part {
  protected readonly sql: SqlStorage;

  constructor(
    protected readonly memory: MemoryObject,
    protected readonly ctx: DurableObjectState,
    protected readonly env: Env,
  ) {
    this.sql = ctx.storage.sql;
  }
}
