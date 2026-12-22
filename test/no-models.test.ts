// SPDX-License-Identifier: MIT
// MODELS=off: rhizome runs with no model at all. Writes, keyword recall and reflection housekeeping
// work, nothing reaches the AI binding, and the notes written meanwhile get their vectors once
// models are on again.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyFlags } from "../src/flags";
import { MemoryObject } from "../src/memory-object";
import type { Client } from "../src/scopes";
import { dreamersMode } from "../src/thoughts";
import { fakeEnv, fakeState } from "./support/fake-do";

const grants = { read: ["profile", "project:*"], write: ["profile", "project:*"] };
const claude: Client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants };

let now = Date.UTC(2026, 11, 17, 12);
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

describe("MODELS=off", () => {
  let mo: MemoryObject;
  let fake: ReturnType<typeof fakeEnv>;
  let db: ReturnType<typeof fakeState>["db"];
  let storage: { getAlarm: () => Promise<number | null>; deleteAlarm: () => Promise<void> };

  /** Runs the alarm 20 times, 5 s apart. The fake keeps a fired alarm, so each run starts with none set. */
  const run = async () => {
    for (let i = 0; i < 20; i++) {
      now += 5_000;
      await storage.deleteAlarm();
      await mo.alarm();
    }
  };

  beforeEach(() => {
    const s = fakeState();
    db = s.db;
    storage = s.state.storage as never;
    fake = fakeEnv(() => "{}");
    // Set "on" on purpose: MODELS=off wins over them.
    Object.assign(fake.env, { MODELS: "off", DREAMING: "on", RECORDS: "on", DISPUTE_RESOLUTION: "on", DREAMERS: "only" });
    mo = new MemoryObject(s.state as never, fake.env as never);
  });

  it("turns off every flag and mode that needs a model, whatever they say", () => {
    const env = applyFlags({ MODELS: "off", DREAMING: "on", RECORDS: "on", LEDGER: "on" }, null);
    expect(env).toMatchObject({ DREAMING: "off", RECORDS: "off", DISPUTE_RESOLUTION: "off", LEDGER: "on", OPEN_LOOPS: "on" });
    expect(dreamersMode({ MODELS: "off", DREAMERS: "only" })).toBe("off");
    expect(applyFlags({ RECORDS: "on" }, null).RECORDS).toBe("on");
  });

  it("leaves a conversation that waits to be read alone, and gives back tries it lost to MODELS=off", async () => {
    delete (fake.env as { MODELS?: string }).MODELS;
    Object.assign(fake.env, { DREAMERS: "off", DREAMING: "off", RECORDS: "off" });
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "the quarterly report waits for the auditor in Vienna" }] });
    Object.assign(fake.env, { MODELS: "off" });
    await run();
    const job = () => db.prepare("SELECT attempts, last_error FROM jobs WHERE kind = 'extract'").all();
    expect(job()).toEqual([{ attempts: 0, last_error: null }]);
    db.prepare("UPDATE jobs SET attempts = 16, last_error = 'ModelsOffError: models are off' WHERE kind = 'extract'").run();
    delete (fake.env as { MODELS?: string }).MODELS;
    now += 1_000;
    await mo.alarm();
    expect(fake.calls.length).toBeGreaterThan(0);
    expect(job().every((j) => Number(j.attempts) < 2)).toBe(true);
  });

  it("keeps notes, conversations and keyword recall working without calling a model", async () => {
    const id = (await mo.addNote(claude, { scope: "profile", content: "Invoices go out on the first Monday of the month.", kind: "fact" })).id;
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "the quarterly report waits for the auditor" }] });
    await run();
    await mo.requestReflection();
    await run();

    const res = await mo.recall(claude, { query: "invoices Monday", scopes: ["profile"] });
    expect(res.items.map((i) => i.id)).toContain(id);
    expect(fake.calls).toEqual([]);
    // No extraction job, no dreaming, no records: nothing left to wait for but the vectors.
    expect(db.prepare("SELECT kind FROM jobs WHERE attempts < 3 AND kind != 'reflect'").all()).toEqual([]);
    expect(mo.stats(claude)).toMatchObject({ modelsOff: true, failedJobs: 0 });
    expect((db.prepare("SELECT value FROM meta WHERE key = 'last_reflection_at'").get() as { value: string } | undefined)?.value).toBeDefined();
    // The upsert waits without keeping the alarm busy.
    const rows = db.prepare("SELECT op, attempts FROM outbox").all();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.op === "upsert" && r.attempts === 0)).toBe(true);
    const at = await storage.getAlarm();
    expect(at === null || at - now > 60_000).toBe(true);

    // Models on again: the waiting note gets its vector.
    delete (fake.env as { MODELS?: string }).MODELS;
    Object.assign(fake.env, { DREAMING: "off", RECORDS: "off", DREAMERS: "off" });
    await mo.addNote(claude, { scope: "profile", content: "The auditor signs off in March.", kind: "fact" });
    await run();
    expect(fake.vectors.has(id)).toBe(true);
  });
});
