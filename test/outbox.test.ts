// SPDX-License-Identifier: AGPL-3.0-or-later
// The Vectorize outbox of the MemoryObject: backoff, rows that keep failing,
// the requeue, and what happens when the embedding model or the index fail.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryObject } from "../src/memory-object";
import type { Client } from "../src/scopes";
import { fakeEnv, fakeState } from "./support/fake-do";

const grants = { read: ["profile", "project:*"], write: ["profile", "project:*"] };
const claude: Client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants };

const HOUR = 3_600_000;
let now = Date.UTC(2026, 10, 25, 12);
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

describe("Vectorize outbox", () => {
  let mo: MemoryObject;
  let fake: ReturnType<typeof fakeEnv>;
  let db: ReturnType<typeof fakeState>["db"];
  let storage: { getAlarm: () => Promise<number | null> };

  const outbox = () => db.prepare("SELECT op, item_id, attempts FROM outbox ORDER BY seq").all() as { op: string; item_id: string; attempts: number }[];
  const meta = (key: string) => (db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  const note = async (content: string) => (await mo.addNote(claude, { scope: "profile", content, kind: "fact" })).id;
  /** Runs the alarm until the queue is empty or `steps` alarms have run, moving the clock to each alarm time. */
  const drain = async (steps = 40) => {
    for (let i = 0; i < steps && outbox().length; i++) {
      now = Math.max(now + 100, (await storage.getAlarm()) ?? 0);
      await mo.alarm();
    }
  };

  beforeEach(() => {
    const s = fakeState();
    db = s.db;
    storage = s.state.storage as never;
    fake = fakeEnv(() => "{}");
    Object.assign(fake.env, { DREAMING: "off", RECORDS: "off" });
    mo = new MemoryObject(s.state as never, fake.env as never);
  });

  it("does not use up tries when writes arrive during a backoff", async () => {
    const upsert = fake.env.VECTORS.upsert;
    fake.env.VECTORS.upsert = async () => {
      throw new Error("index down");
    };
    const first = await note("The user wants the AGPL license for every project.");
    await mo.alarm();
    expect(outbox()).toEqual([{ op: "upsert", item_id: first, attempts: 1 }]);
    expect(await storage.getAlarm()).toBe(now + 2_000);

    // Ten writes inside the backoff: each pulls the alarm forward, none costs a try.
    for (let i = 0; i < 10; i++) {
      now += 100;
      await note(`Fact number ${i} about the deploy pipeline.`);
      now += 20;
      await mo.alarm();
    }
    expect(outbox().map((r) => r.attempts)).toEqual([1, ...new Array(10).fill(0)]);

    fake.env.VECTORS.upsert = upsert;
    await drain();
    expect(outbox()).toEqual([]);
    expect(fake.vectors.size).toBe(11);
    expect(meta("outbox_retry_at")).toBeUndefined();
    expect(meta("outbox_failures")).toBeUndefined();
  });

  it("backs off longer with every failure in a row, across batches", async () => {
    fake.env.VECTORS.upsert = async () => {
      throw new Error("index down");
    };
    await note("The user wants the AGPL license for every project.");
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      now = Math.max(now + 100, (await storage.getAlarm()) ?? 0);
      await mo.alarm();
      waits.push((await storage.getAlarm())! - now);
    }
    expect(waits).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 64_000]);
    // A row written in the outage joins the same backoff instead of starting a new one at two seconds.
    await note("Deploys run through Workers Builds.");
    now = Number(meta("outbox_retry_at"));
    await mo.alarm();
    expect((await storage.getAlarm())! - now).toBe(128_000);
  });

  it("keeps trying to delete the vector of a forgotten memory", async () => {
    const id = await note("The user wants the AGPL license for every project.");
    await drain();
    expect(fake.vectors.has(id)).toBe(true);

    const deleteByIds = fake.env.VECTORS.deleteByIds;
    fake.env.VECTORS.deleteByIds = async () => {
      throw new Error("index down");
    };
    await mo.forget(claude, id);
    for (let i = 0; i < 9; i++) {
      now = Math.max(now + 100, (await storage.getAlarm()) ?? 0);
      await mo.alarm();
    }
    // Set aside after eight tries, not dropped: the next alarm is the requeue.
    expect(outbox()).toEqual([{ op: "delete", item_id: id, attempts: 8 }]);
    expect(fake.vectors.has(id)).toBe(true);
    expect(await storage.getAlarm()).toBe(Number(meta("outbox_requeue_at")) + HOUR);

    fake.env.VECTORS.deleteByIds = deleteByIds;
    await drain();
    expect(outbox()).toEqual([]);
    expect(fake.vectors.has(id)).toBe(false);
  });

  it("drains a row that keeps failing on its own, so the rest of its batch gets through", async () => {
    const good1 = await note("The user wants the AGPL license for every project.");
    const bad = await note("Deploys run through Workers Builds.");
    const good2 = await note("The user prefers short replies.");
    const upsert = fake.env.VECTORS.upsert;
    fake.env.VECTORS.upsert = async (rows: Parameters<typeof upsert>[0]) => {
      if (rows.some((r) => r.id === bad)) throw new Error("bad row");
      return upsert(rows);
    };
    for (let i = 0; i < 30 && outbox().some((r) => r.attempts < 8); i++) {
      now = Math.max(now + 100, (await storage.getAlarm()) ?? 0);
      await mo.alarm();
    }
    expect(outbox()).toEqual([{ op: "upsert", item_id: bad, attempts: 8 }]);
    expect([...fake.vectors.keys()].sort()).toEqual([good1, good2].sort());

    // The row that was set aside gets one more try with each requeue.
    fake.env.VECTORS.upsert = upsert;
    await drain();
    expect(outbox()).toEqual([]);
    expect(fake.vectors.has(bad)).toBe(true);
  });

  it("queues items that have no vector of the current embedding model again", async () => {
    const lost = await note("The user wants the AGPL license for every project.");
    const other = await note("Deploys run through Workers Builds.");
    const archived = await note("The user prefers short replies.");
    await drain();
    // The row of `lost` never made it, `other` was embedded by another model, `archived` is out of recall.
    db.prepare("DELETE FROM embeddings WHERE item_id IN (?, ?)").run(lost, archived);
    db.prepare("UPDATE embeddings SET model = 'old-model' WHERE item_id = ?").run(other);
    db.prepare("UPDATE items SET status = 'archived' WHERE id = ?").run(archived);
    fake.vectors.clear();

    now += 60_000;
    await mo.alarm();
    expect(outbox()).toEqual([]);

    now += HOUR;
    await mo.alarm();
    await drain();
    expect([...fake.vectors.keys()].sort()).toEqual([lost, other].sort());
    const models = db.prepare("SELECT item_id, model FROM embeddings ORDER BY item_id").all() as { item_id: string; model: string }[];
    expect(models.map((m) => m.item_id)).toEqual([lost, other].sort());
    expect(new Set(models.map((m) => m.model)).has("old-model")).toBe(false);
  });

  it("links a new note to its neighbours even when the index write fails", async () => {
    const old = await note("The user wants the AGPL license for every project.");
    await drain();
    const upsert = fake.env.VECTORS.upsert;
    fake.env.VECTORS.upsert = async () => {
      throw new Error("index down");
    };
    const fresh = await note("Every project of the user gets the AGPL license, also the private ones.");
    now += 1_000;
    await mo.alarm();
    expect(outbox()).toEqual([{ op: "upsert", item_id: fresh, attempts: 1 }]);
    const links = () => db.prepare("SELECT src, dst FROM links WHERE kind = 'similar' AND src = ?").all(fresh);
    expect(links()).toEqual([{ src: fresh, dst: old }]);

    fake.env.VECTORS.upsert = upsert;
    await drain();
    expect(fake.vectors.has(fresh)).toBe(true);
    expect(links()).toEqual([{ src: fresh, dst: old }]);
  });

  it("stores nothing when the embedding model returns fewer vectors than texts", async () => {
    const run = fake.env.AI.run;
    fake.env.AI.run = async (model: string, input: Parameters<typeof run>[1]) => {
      const out = await run(model, input);
      return input.text ? { data: (out as { data: number[][] }).data.slice(1) } : out;
    };
    const a = await note("The user wants the AGPL license for every project.");
    const b = await note("Deploys run through Workers Builds.");
    await mo.alarm();
    expect(db.prepare("SELECT COUNT(*) AS n FROM embeddings").get()).toEqual({ n: 0 });
    expect(fake.vectors.size).toBe(0);
    expect(outbox().map((r) => r.attempts)).toEqual([1, 1]);

    fake.env.AI.run = run;
    await drain();
    expect([...fake.vectors.keys()].sort()).toEqual([a, b].sort());
  });
});
