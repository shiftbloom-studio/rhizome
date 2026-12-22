// SPDX-License-Identifier: MIT
// Durable Objects on Node: one SQLite file per object, one in-process instance
// per name, alarms on timers that survive restarts. Covers what MemoryObject uses.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { toSqlParam } from "./d1";

const ROW_RETURNING = /(?:^\s*(?:SELECT|WITH|PRAGMA|VALUES|EXPLAIN)\b)|(?:\bRETURNING\b)/i;
const MAX_TIMER = 2_000_000_000; // setTimeout's limit is 2^31-1 ms
const ALARM_RETRIES = 6;

function fromSql(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k] = v instanceof Uint8Array ? v.slice().buffer : v;
  return out;
}

class Cursor<T extends Record<string, unknown>> implements Iterable<T> {
  constructor(private rows: T[]) {}
  toArray(): T[] {
    return this.rows;
  }
  one(): T {
    if (this.rows.length !== 1) throw new Error(`expected exactly one row, got ${this.rows.length}`);
    return this.rows[0]!;
  }
  raw() {
    return this.rows.map((r) => Object.values(r))[Symbol.iterator]();
  }
  [Symbol.iterator]() {
    return this.rows[Symbol.iterator]();
  }
  get rowsRead() {
    return this.rows.length;
  }
  get rowsWritten() {
    return 0;
  }
}

class LocalStorage {
  private alarmTimer: NodeJS.Timeout | null = null;
  private retries = 0;
  /** The alarm handler while it runs: like Durable Objects, only one runs at a time. */
  private running: Promise<void> | null = null;
  readonly sql;

  constructor(
    readonly db: DatabaseSync,
    private runAlarm: () => Promise<void>,
  ) {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    db.exec("CREATE TABLE IF NOT EXISTS _node_alarm (id INTEGER PRIMARY KEY CHECK (id = 1), at INTEGER NOT NULL)");
    this.sql = {
      exec(query: string, ...params: unknown[]) {
        // Schema scripts hold several statements and return nothing: run them as a script.
        if (params.length === 0 && !ROW_RETURNING.test(query)) {
          db.exec(query);
          return new Cursor([]);
        }
        const rows = db.prepare(query).all(...params.map(toSqlParam)) as Record<string, unknown>[];
        return new Cursor(rows.map(fromSql));
      },
      get databaseSize() {
        const r = db.prepare("SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()").get() as { n: number };
        return Number(r.n);
      },
    };
  }

  transactionSync<T>(fn: () => T): T {
    this.db.exec("SAVEPOINT tx");
    try {
      const r = fn();
      this.db.exec("RELEASE tx");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK TO tx");
      this.db.exec("RELEASE tx");
      throw e;
    }
  }

  /** Every statement is on disk when it returns. */
  async sync(): Promise<void> {}

  async getAlarm(): Promise<number | null> {
    return this.storedAlarm();
  }

  private storedAlarm(): number | null {
    const row = this.db.prepare("SELECT at FROM _node_alarm WHERE id = 1").get() as { at: number } | undefined;
    return row ? Number(row.at) : null;
  }

  async setAlarm(at: number | Date): Promise<void> {
    const t = typeof at === "number" ? at : at.getTime();
    this.db.prepare("INSERT INTO _node_alarm (id, at) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET at = excluded.at").run(t);
    this.schedule(t);
  }

  async deleteAlarm(): Promise<void> {
    this.db.exec("DELETE FROM _node_alarm");
    if (this.alarmTimer) clearTimeout(this.alarmTimer);
    this.alarmTimer = null;
  }

  /** Deletes everything this object stored, its alarm included (DurableObjectStorage.deleteAll). */
  async deleteAll(): Promise<void> {
    await this.deleteAlarm();
    const objects = this.db
      .prepare("SELECT type, name, sql FROM sqlite_master WHERE type IN ('trigger', 'view', 'table') AND name NOT LIKE 'sqlite_%' AND name != '_node_alarm'")
      .all() as { type: string; name: string; sql: string | null }[];
    // Triggers and views first, then virtual tables (full-text search; dropping one drops its shadow tables), then the rest.
    const rank = (o: { type: string; sql: string | null }) => (o.type !== "table" ? 0 : /^CREATE VIRTUAL/i.test(o.sql ?? "") ? 1 : 2);
    objects.sort((a, b) => rank(a) - rank(b));
    // All or nothing, like deleteAll on a SQLite-backed Durable Object.
    this.transactionSync(() => {
      for (const o of objects) this.db.exec(`DROP ${o.type.toUpperCase()} IF EXISTS "${o.name.replaceAll('"', '""')}"`);
    });
    // Nothing of the old pages stays in the file or its write-ahead log.
    this.db.exec("VACUUM");
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  /** Re-arms a stored alarm, e.g. after a restart. */
  async resume(): Promise<void> {
    const at = await this.getAlarm();
    if (at !== null) this.schedule(at);
  }

  private schedule(at: number) {
    if (this.alarmTimer) clearTimeout(this.alarmTimer);
    const wait = Math.max(0, at - Date.now());
    this.alarmTimer = setTimeout(() => (wait > MAX_TIMER ? this.schedule(at) : void this.fire(at)), Math.min(wait, MAX_TIMER));
    this.alarmTimer.unref();
  }

  private async fire(at: number) {
    this.alarmTimer = null;
    // Like Durable Objects, never two handlers at once: an alarm that comes due while the
    // handler runs waits until it has finished.
    while (this.running) await this.running;
    // Read and cleared without a pause in between, so two waiting timers cannot both run it.
    const stored = this.storedAlarm();
    if (stored === null) return;
    if (stored > Date.now()) {
      // Moved later meanwhile: its own timer runs it, or a new one if that timer was this one.
      if (!this.alarmTimer) this.schedule(stored);
      return;
    }
    if (stored !== at && this.alarmTimer) return; // a timer of its own runs it
    // Like Durable Objects: the alarm is cleared before the handler runs, and the handler may set a new one.
    this.db.exec("DELETE FROM _node_alarm");
    this.running = this.handle();
    try {
      await this.running;
    } finally {
      this.running = null;
    }
  }

  private async handle() {
    try {
      await this.runAlarm();
      this.retries = 0;
    } catch (err) {
      console.error("alarm failed", err);
      if (this.retries++ < ALARM_RETRIES && (await this.getAlarm()) === null) await this.setAlarm(Date.now() + 2 ** this.retries * 1000);
      else this.retries = 0;
    }
  }

  close() {
    if (this.alarmTimer) clearTimeout(this.alarmTimer);
    this.db.close();
  }
}

interface ObjectClass<E, T> {
  new (ctx: DurableObjectState, env: E): T;
}

/**
 * A DurableObjectNamespace stand-in. `get()` returns a stub whose methods are
 * always async, like RPC calls to a real Durable Object.
 */
export class LocalNamespace<E, T extends { alarm?: () => Promise<void> }> {
  private live = new Map<string, { instance: T; storage: LocalStorage; ready: Promise<void>; stub: T }>();

  constructor(
    private dir: string,
    private cls: ObjectClass<E, T>,
    private env: () => E,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  idFromName(name: string) {
    return { name, toString: () => name, equals: (o: { name?: string }) => o?.name === name };
  }

  get(id: { name: string }): T {
    return this.open(id.name).stub;
  }

  /** Opens every object stored on disk, so pending alarms run after a restart. */
  async resumeAll(): Promise<number> {
    let n = 0;
    for (const f of readdirSync(this.dir).filter((x) => x.endsWith(".sqlite"))) {
      const name = decodeURIComponent(f.slice(0, -".sqlite".length));
      // One memory that does not start must not keep the server, and everyone else's memory, down.
      try {
        const entry = this.open(name);
        await entry.ready;
        await entry.storage.resume();
        n++;
      } catch (e) {
        console.error(`memory store ${name} does not open:`, e);
      }
    }
    return n;
  }

  close() {
    for (const e of this.live.values()) e.storage.close();
    this.live.clear();
  }

  private open(name: string) {
    const existing = this.live.get(name);
    if (existing) return existing;
    const file = join(this.dir, `${encodeURIComponent(name)}.sqlite`);
    const fresh = !existsSync(file);
    let ready: Promise<void> = Promise.resolve();
    let instance!: T;
    const storage = new LocalStorage(new DatabaseSync(file), async () => {
      await ready;
      await instance.alarm?.();
    });
    const state = {
      storage,
      id: this.idFromName(name),
      blockConcurrencyWhile: <R>(fn: () => Promise<R> | R): Promise<R> => {
        const p = Promise.resolve().then(fn);
        ready = p.then(() => undefined);
        // An object that does not start fails every call made to it, not the whole server.
        ready.catch(() => {});
        p.catch(() => {});
        return p;
      },
      waitUntil: (p: Promise<unknown>) => void p.catch((e) => console.error(e)),
    };
    instance = new this.cls(state as unknown as DurableObjectState, this.env());
    const stub = new Proxy(instance, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        if (typeof v !== "function") return v;
        return async (...args: unknown[]) => {
          await ready;
          return v.apply(target, args);
        };
      },
    });
    const entry = { instance, storage, ready: Promise.resolve().then(() => ready), stub };
    this.live.set(name, entry);
    // Like Durable Objects: an object that failed to start is dropped, and the next call starts it again.
    entry.ready.catch(() => {
      if (this.live.get(name) !== entry) return;
      this.live.delete(name);
      storage.close();
    });
    if (fresh) console.log(`created memory store ${name}`);
    return entry;
  }
}
