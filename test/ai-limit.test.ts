// SPDX-License-Identifier: MIT
// AI_DAILY_NEURONS: no call to Workers AI goes past the day's limit, also not with many at once, and
// what does not fit waits without losing anything.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AiLimit, costAtMost, dailyNeurons, settleNeurons, takeNeurons } from "../src/ai-limit";
import { MemoryObject } from "../src/memory-object";
import { LocalD1 } from "../src/node/d1";
import type { Client } from "../src/scopes";
import { ask, examined } from "./support/dreamers";
import { fakeEnv, fakeState } from "./support/fake-do";

const grants = { read: ["profile", "project:*"], write: ["profile", "project:*"] };
const claude: Client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants };
const FACT = JSON.stringify({ facts: [{ statement: "The auditor sits in Vienna.", kind: "fact", scope: "profile", trust: "user_explicit", entities: [] }], entities: [] });

const NOON = Date.UTC(2026, 11, 17, 12);
const MIDNIGHT = Date.UTC(2026, 11, 18);
let now = NOON;
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

function control(): LocalD1 {
  const d1 = new LocalD1(":memory:");
  d1.migrate("migrations");
  return d1;
}
const count = (d1: LocalD1) => (d1.db.prepare("SELECT value FROM settings WHERE key = 'ai_neurons'").get() as { value: string } | undefined)?.value;

beforeEach(() => {
  now = NOON;
});

describe("the day's count", () => {
  it("never lets parallel calls past the limit, and keeps the last part for search", async () => {
    const env = { CONTROL_DB: control() as unknown as D1Database };
    const tried = await Promise.allSettled(Array.from({ length: 50 }, () => takeNeurons(env, 1000, "chat", 100)));
    expect(tried.filter((t) => t.status === "fulfilled")).toHaveLength(8);
    await expect(takeNeurons(env, 1000, "index", 100)).resolves.toBeTruthy();
    await expect(takeNeurons(env, 1000, "index", 100)).rejects.toBeInstanceOf(AiLimit);
    await expect(takeNeurons(env, 1000, "search", 100)).resolves.toBeTruthy();
    await expect(takeNeurons(env, 1000, "search", 1)).rejects.toBeInstanceOf(AiLimit);
  });

  it("gives back what a call did not use, starts over at midnight, and ignores a late correction", async () => {
    const d1 = control();
    const env = { CONTROL_DB: d1 as unknown as D1Database };
    const held = await takeNeurons(env, 1000, "chat", 800);
    await settleNeurons(env, held, 50);
    expect(count(d1)).toBe("2026-12-17|50.0");
    now = MIDNIGHT - 60_000;
    await expect(takeNeurons(env, 1000, "chat", 1)).rejects.toMatchObject({ until: MIDNIGHT });
    now = MIDNIGHT;
    await takeNeurons(env, 1000, "chat", 800);
    await settleNeurons(env, held, 0);
    expect(Number(count(d1)!.split("|")[1])).toBe(800);
  });

  it("makes no call when the count cannot be read, and reads the setting safely", async () => {
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    await expect(takeNeurons({ CONTROL_DB: {} as D1Database }, 1000, "chat", 1)).rejects.toBeInstanceOf(AiLimit);
    expect(["", "8k", "-1", "off", "500"].map((v) => dailyNeurons({ AI_DAILY_NEURONS: v }))).toEqual([8000, 8000, 8000, null, 500]);
  });

  it("estimates at least what Workers AI billed for calls of the same size", () => {
    const words = (n: number) => "quarterly report ".repeat(Math.ceil(n / 17)).slice(0, n);
    // Billed 2026-12: a digest of 51,515 bytes and 1,500 tokens out, a reranker call of 200 pairs.
    expect(costAtMost("@cf/zai-org/glm-5.3", { messages: [{ content: words(51_000) }], max_tokens: 1500 })).toBeGreaterThan(2450);
    expect(costAtMost("@cf/baai/bge-reranker-base", { contexts: Array.from({ length: 200 }, () => ({ text: "a" })) })).toBeGreaterThan(28.9);
    expect(costAtMost("@cf/new/model", { messages: [{ content: "a" }], max_tokens: 1000 })).toBeGreaterThan(400);
  });
});

describe("a memory at the limit", () => {
  let mo: MemoryObject;
  let fake: ReturnType<typeof fakeEnv>;
  let db: ReturnType<typeof fakeState>["db"];
  let d1: LocalD1;
  let storage: { getAlarm: () => Promise<number | null>; deleteAlarm: () => Promise<void> };
  const run = async (n = 10) => {
    for (let i = 0; i < n; i++) {
      now += 5_000;
      await storage.deleteAlarm();
      await mo.alarm();
    }
  };
  const use = (neurons: number) => d1.db.prepare("INSERT OR REPLACE INTO settings VALUES ('ai_neurons', ?, 0)").run(`2026-12-17|${neurons}`);
  const say = (content: string) => mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content }] });
  const jobs = () => db.prepare("SELECT attempts, waiting, not_before FROM jobs WHERE kind = 'extract'").all();

  beforeEach(() => {
    const s = fakeState();
    db = s.db;
    storage = s.state.storage as never;
    fake = fakeEnv(() => FACT);
    d1 = control();
    Object.assign(fake.env, { CONTROL_DB: d1, AI_DAILY_NEURONS: "8000", DREAMING: "off", RECORDS: "off", DREAMERS: "off" });
    mo = new MemoryObject(s.state as never, fake.env as never);
  });

  it("renews old project summaries that may quote foreign text, one a night and only within the volume", async () => {
    Object.assign(fake.env, { EXTRACTION: "off" });
    const summary = (scope: string) => (db.prepare("SELECT value FROM blocks WHERE scope = ? AND label = 'summary'").get(scope) as { value: string }).value;
    const night = async () => {
      now += 3_600_000;
      await mo.requestReflection(claude);
      await run();
    };
    const scopes = ["project:a", "project:b"];
    for (const scope of scopes) {
      for (const n of ["one", "two", "three"]) await mo.addNote(claude, { scope, content: `Own note ${n} about ${scope}.`, trust: "user_explicit" });
      await mo.addNote(claude, { scope, content: `Foreign text in ${scope}.`, trust: "tool" });
      db.prepare("INSERT INTO blocks (scope, label, value, description, char_limit, version, updated_at, updated_by) VALUES (?, 'summary', 'old', '', 1500, 1, ?, 'system:reflection')").run(scope, now);
    }
    await run();
    // Both projects are idle: nothing changed since the last reflection.
    now += 60_000;
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_reflection_at', ?)").run(String(now));
    fake.calls.length = 0;

    use(8000);
    await night();
    expect(fake.calls).toEqual([]);
    expect(scopes.map(summary)).toEqual(["old", "old"]);
    expect(db.prepare("SELECT 1 FROM jobs WHERE kind = 'reflect'").all()).toEqual([]);

    now = MIDNIGHT;
    await night();
    expect(scopes.map(summary)).toEqual([FACT, "old"]);
    await night();
    expect(scopes.map(summary)).toEqual([FACT, FACT]);
    const calls = fake.calls.length;
    await night();
    expect(fake.calls).toHaveLength(calls);
  });

  it("keeps a large import to its share: what others write goes first, and the rest of the import waits and says so", async () => {
    Object.assign(fake.env, { AI_DAILY_NEURONS: "100" });
    const files = Array.from({ length: 50 }, (_, f) => ({ path: `notes-${f}.md`, content: Array.from({ length: 20 }, (_, n) => `Entry ${n} of file ${f}: ${"a longer line of text ".repeat(20)}`).join("\n\n") }));
    const web: Client = { ...claude, id: "web:u1", agent: "web" };
    expect(await mo.importFiles(web, { scope: "project:old", name: "old", files })).toMatchObject({ added: 1000, waiting: 1000 });
    await mo.addNote(claude, { scope: "profile", content: "The auditor sits in Vienna." });
    await run();
    const used = Number(count(d1)!.split("|")[1]);
    expect(used).toBeGreaterThan(15);
    expect(used).toBeLessThanOrEqual(31);
    const left = Number((db.prepare("SELECT COUNT(*) AS n FROM outbox").get() as { n: number }).n);
    expect(left).toBeGreaterThan(500);
    expect(mo.stats(claude)).toMatchObject({ limited: { reason: "imports", vectors: left, until: "2026-12-18T00:00:00.000Z" } });
    const indexed = () => db.prepare("SELECT 1 FROM items i JOIN embeddings e ON e.item_id = i.id WHERE i.origin != 'import'").all().length;
    expect(indexed()).toBe(1);
    // A note written later the same day still gets its vector.
    await mo.addNote(claude, { scope: "profile", content: "The report is due in March." });
    await run();
    expect(indexed()).toBe(2);
    expect((await storage.getAlarm())!).toBeLessThanOrEqual(MIDNIGHT);
    now = MIDNIGHT;
    await run();
    expect(Number((db.prepare("SELECT COUNT(*) AS n FROM outbox").get() as { n: number }).n)).toBeLessThan(left);
  });

  it("stores the conversation, waits without using a try, says so, and reads it the next day", async () => {
    use(8000);
    const { id } = await say("the quarterly report waits for the auditor in Vienna");
    await run();
    expect(fake.calls).toEqual([]);
    expect(jobs()).toEqual([{ attempts: 0, waiting: 0, not_before: MIDNIGHT }]);
    expect(mo.stats(claude)).toMatchObject({ failedJobs: 0, limited: { reason: "volume", conversations: 1, vectors: 1, until: "2026-12-18T00:00:00.000Z" } });
    const alarm = (await storage.getAlarm())!;
    expect(alarm).toBeGreaterThan(now + 60_000);
    expect(alarm).toBeLessThanOrEqual(MIDNIGHT);
    expect((await say("the auditor also wants the invoices of last March")).waitsUntil).toBe("2026-12-18T00:00:00.000Z");

    // Search still answers, by words.
    const found = await mo.recall(claude, { query: "auditor Vienna", scopes: ["profile"] });
    expect(JSON.stringify(found.items)).toContain("Vienna");
    expect(fake.calls).toEqual([]);

    now = MIDNIGHT;
    await run();
    expect(jobs()).toEqual([]);
    expect(db.prepare("SELECT content FROM items WHERE kind = 'note'").all()).toEqual([{ content: "The auditor sits in Vienna." }]);
    expect(db.prepare("SELECT 1 FROM outbox").all()).toEqual([]);
    expect(mo.stats(claude)).not.toHaveProperty("limited");
    expect(id).toBeTruthy();
  });

  it.each([false, true])("writes the atoms of a conversation it had read before the limit, from what it was told then (dreamer: %s)", async (dreamer) => {
    let asked = 0;
    const read = fakeEnv((_model, system) => {
      if (!system.startsWith("You extract long-term memory")) return "{}";
      asked++;
      use(8000); // Nothing is left for the vectors of its facts.
      const fact = { statement: "The auditor sits in Vienna.", kind: "fact", scope: "profile", trust: "user_explicit", entities: [], relation: "same", related: 0 };
      return JSON.stringify({ facts: [{ ...fact, atom: { user_quote: "the auditor in Vienna", mode: "fact" } }], entities: [] });
    });
    Object.assign(fake.env, { AI: read.env.AI, DREAMERS: dreamer ? "on" : "off" });
    await say("the quarterly report waits for the auditor in Vienna");
    await run();
    expect(jobs()).toEqual([{ attempts: 0, waiting: 0, not_before: MIDNIGHT }]);
    now = MIDNIGHT;
    if (dreamer) {
      examined(db);
      const thinker = { ...claude, id: "c9", grants: { ...grants, compute: true } };
      for (let i = 0; i < 3; i++) await mo.exchange(thinker as never, ask({}));
    }
    await run();
    expect(jobs()).toEqual([]);
    expect(asked).toBe(1);
    expect(db.prepare("SELECT claim, trust, prompt IS NOT NULL AS prompt FROM atoms").all()).toEqual([{ claim: "The auditor sits in Vienna.", trust: "user_explicit", prompt: 1 }]);
  });

  it("hands a conversation that waits for chat volume to a dreamer, which writes its notes and atoms the same day", async () => {
    Object.assign(fake.env, { DREAMERS: "on" });
    use(6800);
    await say("the quarterly report waits for the auditor in Vienna");
    await run();
    expect(jobs()).toEqual([{ attempts: 0, waiting: 0, not_before: MIDNIGHT }]);
    examined(db, undefined, {}, true);
    const thinker = { ...claude, id: "c9", grants: { ...grants, compute: true } };
    let results: { id: string; text: string }[] = [];
    for (let i = 0; i < 4; i++) {
      now += 5_000;
      const { thoughts } = await mo.exchange(thinker as never, ask({ results }));
      results = thoughts.map((t) => ({ id: t.id, text: FACT.replace('"entities":[]}]', '"entities":[],"atom":{"user_quote":"the auditor in Vienna","mode":"fact"}}]') }));
    }
    expect(jobs()).toEqual([]);
    expect(db.prepare("SELECT claim, trust FROM atoms").all()).toEqual([{ claim: "The auditor sits in Vienna.", trust: "user_explicit" }]);
    expect(new Set(fake.calls)).toEqual(new Set(["@cf/baai/bge-m3"]));
  });

  it("still embeds and searches by meaning when only the chat models are at their limit", async () => {
    use(6800);
    await say("the quarterly report waits for the auditor in Vienna");
    await run();
    await mo.recall(claude, { query: "auditor", scopes: ["profile"] });
    expect(new Set(fake.calls)).toEqual(new Set(["@cf/baai/bge-m3", "@cf/baai/bge-reranker-base"]));
    expect(jobs()).toHaveLength(1);
  });

  it.each([
    "3040: Capacity temporarily exceeded, please try again.",
    "3046: Request timeout",
    '{"name":"AiError","internalCode":0,"httpCode":499,"message":"AiError: AiError: Client Closed Request"}',
  ])("does not count a call that Workers AI did not answer: %s", async (message) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const ai = fake.env.AI as unknown as { run: (model: string, input: { messages?: unknown }) => Promise<unknown> };
    const real = ai.run;
    ai.run = async (model, input) => {
      if (input.messages) throw new Error(message);
      return real(model, input);
    };
    await say("the quarterly report waits for the auditor in Vienna");
    await run();
    expect(Number(count(d1)!.split("|")[1])).toBeLessThan(1);
  });

  it("counts what Workers AI says it billed, not the listed rate for input it had in its cache", async () => {
    const ai = fake.env.AI as unknown as { run: (model: string, input: { messages?: unknown }) => Promise<object> };
    const real = ai.run;
    ai.run = async (model, input) => {
      const res = await real(model, input);
      return input.messages ? { ...res, usage: { prompt_tokens: 3_230, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 3_200 }, neurons: 2.78 } } : res;
    };
    await say("the quarterly report waits for the auditor in Vienna");
    await run();
    expect(jobs()).toEqual([]);
    expect(Number(count(d1)!.split("|")[1])).toBeLessThan(4);
  });

  it("pays no embedding for conversations behind the one that found the volume used up", async () => {
    use(6800);
    for (const city of ["Vienna", "Graz", "Linz", "Salzburg"]) await say(`the quarterly report waits for the auditor in ${city}`);
    // The vectors of what was said are made first.
    await run(1);
    const before = fake.calls.length;
    await run();
    expect(jobs()).toEqual(Array(4).fill({ attempts: 0, waiting: 0, not_before: MIDNIGHT }));
    expect(fake.calls.length - before).toBeLessThanOrEqual(1);
    now = MIDNIGHT;
    await run();
    expect(jobs()).toEqual([]);
  });

  it("reads the conversations behind one that is too long for any day", async () => {
    Object.assign(fake.env, { AI_DAILY_NEURONS: "1100" });
    await say("the quarterly report waits for the auditor in Vienna. ".repeat(500));
    await say("the auditor also wants the invoices of last March");
    await run();
    expect(jobs()).toEqual([{ attempts: 0, waiting: 0, not_before: MIDNIGHT }]);
    expect(db.prepare("SELECT content FROM items WHERE kind = 'note'").all()).toHaveLength(1);
  });

  it("keeps conversations over EXTRACTION_DAILY_LIMIT for the next day", async () => {
    Object.assign(fake.env, { AI_DAILY_NEURONS: "off", EXTRACTION_DAILY_LIMIT: "1" });
    await say("the quarterly report waits for the auditor in Vienna");
    expect((await say("the auditor also wants the invoices of last March")).waitsUntil).toBe("2026-12-18T00:00:00.000Z");
    await run();
    expect(jobs()).toHaveLength(1);
    expect(mo.stats(claude)).toMatchObject({ limited: { reason: "conversations", conversations: 1 } });
    now = MIDNIGHT;
    await run();
    expect(jobs()).toEqual([]);
  });
});
