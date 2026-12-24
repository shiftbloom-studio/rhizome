// SPDX-License-Identifier: MIT
// INGESTION=dreamer: no model of the instance touches what comes in, however long that waits, and
// nothing of it is lost or read twice.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryObject } from "../src/memory-object";
import { LocalD1 } from "../src/node/d1";
import type { Client } from "../src/scopes";
import type { ExchangeRequest } from "../src/thoughts";
import { ask, examined, isExtraction, thinker } from "./support/dreamers";
import { fakeEnv, fakeState } from "./support/fake-do";

const grants = { read: ["profile", "project:*"], write: ["profile", "project:*"] };
const claude: Client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants };
const FACT = JSON.stringify({ facts: [{ statement: "The auditor sits in Vienna.", kind: "fact", scope: "profile", trust: "user_explicit", entities: [] }], entities: [] });
const HOUR = 3_600_000;
const NOON = Date.UTC(2026, 11, 17, 12);
const MIDNIGHT = Date.UTC(2026, 11, 18);
let now = NOON;
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

function setup(env: Record<string, string>) {
  const { state, db } = fakeState();
  const asked: string[] = [];
  const fake = fakeEnv((_model, system) => {
    asked.push(system);
    return isExtraction(system) ? FACT : "{}";
  });
  const d1 = new LocalD1(":memory:");
  d1.migrate("migrations");
  const vars = Object.assign(fake.env, { CONTROL_DB: d1, AI_DAILY_NEURONS: "8000", DREAMERS: "on", ...env }) as unknown as Record<string, unknown>;
  const mo = new MemoryObject(state as never, vars as never);
  const w = {
    mo, db, vars, asked, calls: fake.calls,
    say: (text: string) => mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: text }] }),
    run: async (times = 8) => {
      for (let i = 0; i < times; i++) {
        now += 1_000;
        await mo.alarm();
      }
    },
    visit: (over: Partial<ExchangeRequest> = {}) => {
      now += 5_000;
      return mo.exchange(thinker, ask(over));
    },
    fill: (neurons: number) => d1.db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('ai_neurons', ?, 0)").run(`${new Date(now).toISOString().slice(0, 10)}|${neurons}`),
    jobs: () => db.prepare("SELECT kind, waiting, attempts FROM jobs ORDER BY seq").all() as { kind: string; waiting: number; attempts: number }[],
    notes: () => db.prepare("SELECT content FROM items WHERE kind = 'note' ORDER BY rowid").all().map((r) => String((r as { content: string }).content)),
    alarm: () => state.storage.getAlarm(),
  };
  return w;
}

beforeEach(() => {
  now = NOON;
});

describe("INGESTION=dreamer", () => {
  it("stores what comes in, finds it by its words and never asks the instance's own models, also days later", async () => {
    const w = setup({ INGESTION: "dreamer", DREAMERS: "" });
    await w.say("the quarterly report waits for the auditor in Vienna");
    await w.mo.addNote(claude, { scope: "profile", content: "The report is due in March." });
    await w.run();
    for (let day = 0; day < 4; day++) {
      now += 24 * HOUR;
      await w.run(3);
    }
    expect(w.calls).toEqual([]);
    expect(w.jobs().filter((j) => j.kind === "extract")).toEqual([{ kind: "extract", waiting: 1, attempts: 0 }]);
    expect(w.mo.stats(claude)).toMatchObject({ failedJobs: 0, compute: { mode: "on", texts_waiting: 2 } });
    const found = await w.mo.recall(claude, { query: "auditor report", scopes: ["profile"] });
    expect(JSON.stringify(found.items)).toContain("Vienna");
    expect(JSON.stringify(found.items)).toContain("March");
  });

  it("takes over what waited before it was set: the own model does not get it when the patience is up", async () => {
    const w = setup({});
    examined(w.db);
    await w.say("the quarterly report waits for the auditor in Vienna");
    await w.run();
    w.calls.length = 0;
    w.vars.INGESTION = "dreamer";
    w.db.exec("UPDATE jobs SET memo = json_set(COALESCE(memo, '{}'), '$.own', json('true')) WHERE kind = 'extract'");
    now += 48 * HOUR;
    await w.run();
    expect(w.calls).toEqual([]);
    expect(w.jobs().filter((j) => j.kind === "extract")).toEqual([{ kind: "extract", waiting: 1, attempts: 0 }]);
  });

  it("lets a dreamer read what waits: its facts are compared with notes that have no vector yet, and no model of the instance is asked", async () => {
    const w = setup({ INGESTION: "dreamer" });
    examined(w.db);
    const old = await w.mo.addNote(claude, { scope: "profile", content: "The auditor sits in Graz." });
    await w.say("the auditor moved from Graz, the auditor sits in Vienna since Monday");
    await w.run();
    const { thoughts } = await w.visit();
    expect(thoughts[0]!.user).toContain("The auditor sits in Graz.");
    const moved = JSON.stringify({ facts: [{ statement: "The auditor sits in Vienna.", kind: "fact", scope: "profile", trust: "user_explicit", relation: "update", related: 0, entities: [] }], entities: [] });
    await w.visit({ results: [{ id: thoughts[0]!.id, text: moved }], want: 0 });
    await w.run();
    expect(w.db.prepare("SELECT status FROM items WHERE id = ?").get(old.id)).toEqual({ status: "superseded" });
    expect(w.notes()).toEqual(["The auditor sits in Graz.", "The auditor sits in Vienna."]);
    expect(w.calls).toEqual([]);
  });

  it("leaves the tagging of saved notes to a dreamer: the nightly run goes on without it, and the notes stay in line", async () => {
    const w = setup({ INGESTION: "dreamer" });
    await w.mo.addNote(claude, { scope: "profile", content: "The report is due in March." });
    for (const known of [false, true]) {
      if (known) examined(w.db);
      await w.mo.requestReflection(claude);
      await w.run();
      now += 25 * HOUR;
      await w.run();
      expect(w.asked.filter((s) => s.startsWith("You tag notes"))).toEqual([]);
      expect(w.db.prepare("SELECT value FROM meta WHERE key = 'entity_cursor'").all()).toEqual([]);
    }
    // The nightly run itself is not incoming content: once the dreamer's patience is up it ends as before.
    expect(w.jobs().filter((j) => j.kind === "reflect")).toEqual([]);
    delete w.vars.INGESTION;
    w.db.exec("DELETE FROM dreamers");
    await w.mo.requestReflection(claude);
    await w.run();
    expect(w.asked.filter((s) => s.startsWith("You tag notes"))).not.toEqual([]);
  });

  it("stores a conversation that was read before it was set, without waiting for vectors", async () => {
    const w = setup({});
    examined(w.db);
    await w.say("the quarterly report waits for the auditor in Vienna");
    await w.run();
    const { thoughts } = await w.visit();
    expect(thoughts).toHaveLength(1);
    w.fill(8_000); // Its answer comes in when nothing is left for the vectors of its facts.
    await w.visit({ results: [{ id: thoughts[0]!.id, text: FACT }], want: 0 });
    w.calls.length = 0;
    w.vars.INGESTION = "dreamer";
    now = MIDNIGHT + 48 * HOUR;
    await w.run();
    expect(w.notes()).toEqual(["The auditor sits in Vienna."]);
    expect(w.jobs().filter((j) => j.kind === "extract")).toEqual([]);
    expect(w.calls).toEqual([]);
  });
});

it("leaves a conversation alone that only waits for room for its vectors, and hands the dreamer the next one", async () => {
  const w = setup({});
  examined(w.db);
  await w.say("the quarterly report waits for the auditor in Vienna");
  await w.run();
  const { thoughts } = await w.visit();
  w.fill(8_000);
  await w.visit({ results: [{ id: thoughts[0]!.id, text: FACT }], want: 0 });
  const put = () => w.db.prepare("SELECT not_before, last_error FROM jobs WHERE kind = 'extract' ORDER BY seq LIMIT 1").get();
  const before = put();
  expect(before).toEqual({ not_before: MIDNIGHT, last_error: "waits: today's model volume for vectors is used up" });
  await w.say("the auditor also wants the invoices of last March");
  await w.run();
  const next = await w.visit();
  expect(next.thoughts.map((t) => t.user.includes("invoices"))).toEqual([true]);
  expect(put()).toEqual(before);
});
