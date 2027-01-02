// SPDX-License-Identifier: MIT
// Runs the MemoryObject against node:sqlite and fake AI, R2 and Vectorize
// bindings: extraction, conflict resolution, merging, recall, forgetting and reflection.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DISPUTE_PROMPT, EXTRACTION_PROMPT, NOTE_ENTITIES_PROMPT, PROFILE_PROMPT, RESOLVER_PROMPT } from "../src/intel";
import { jobBackoff, MemoryObject, sameText } from "../src/memory-object";
import { RECORDS_PROMPT } from "../src/records";
import { MIGRATIONS } from "../src/schema";
import type { Client } from "../src/scopes";
import { fakeEnv, fakeState } from "./support/fake-do";

const grants = { read: ["profile", "project:*", "agent:self"], write: ["profile", "project:*", "agent:self"] };
const claude: Client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants };
const hermes: Client = { id: "c2", userId: "u1", name: "Hermes", agent: "hermes", provider: "nous", grants };
const web: Client = { id: "web:u1", userId: "u1", name: "explorer", agent: "web", provider: "rhizome", grants: { read: ["profile", "project:*", "agent:*"], write: ["profile", "project:*", "agent:*"] } };

/** Extraction answers keyed by a marker in the episode. */
const EXTRACTIONS: Record<string, unknown> = {
  AGPL: { facts: [{ statement: "The user wants the AGPL license for every project.", kind: "preference", scope: "profile", trust: "user_explicit", entities: ["AGPL"] }], entities: [{ name: "AGPL", type: "concept" }] },
  APACHE: { facts: [{ statement: "The user wants the Apache license for every project.", kind: "preference", scope: "profile", trust: "user_explicit", entities: ["Apache"] }], entities: [] },
  STYLE: {
    facts: [
      { statement: "The user prefers short replies that lead with the result.", kind: "preference", scope: "profile", trust: "user_explicit", entities: [] },
      { statement: "Deploys run through Workers Builds connected to GitHub.", kind: "decision", scope: "project", trust: "user_confirmed", entities: ["Workers Builds", "GitHub"] },
    ],
    entities: [{ name: "Workers Builds", type: "tool" }, { name: "GitHub", type: "org" }],
  },
  SMALLTALK: { facts: [], entities: [] },
  // Labelled by the extraction model against the notes shown under "Related memory".
  MOVED: { facts: [{ statement: "The user wants the Apache license for every project.", kind: "preference", scope: "profile", trust: "user_explicit", valid_from: "2026-11-27", relation: "update", related: 0, entities: [] }], entities: [] },
  TEA: { facts: [{ statement: "The user drinks green tea every morning.", kind: "preference", scope: "profile", trust: "user_explicit", relation: "same", related: 0, entities: [] }], entities: [] },
  COFFEE: { facts: [{ statement: "The user drinks black coffee after lunch.", kind: "preference", scope: "profile", trust: "user_explicit", relation: "update", related: 0, entities: [] }], entities: [] },
  // Same words, other number: the bag-of-words embedding gives cosine 1, as bge-m3 gives 0.93-0.95.
  RUNS3: { facts: [{ statement: "The user runs 3 times every week.", kind: "fact", scope: "profile", trust: "user_explicit", entities: [] }], entities: [] },
  RUNS5: { facts: [{ statement: "The user runs 5 times every week.", kind: "fact", scope: "profile", trust: "user_explicit", entities: [] }], entities: [] },
  VERCEL: { facts: [{ statement: "The user hosted the homepage on Vercel.", kind: "fact", scope: "profile", trust: "user_explicit", valid_to: "2026-11-01", entities: [] }], entities: [] },
};

let resolverAnswer = "update";
let disputeAnswer = "newer";
let disputeInputs: string[] = [];
let tagCalls = 0;
let recordsCalls = 0;
let resolverCalls = 0;
let extractionInputs: string[] = [];
function generate(_model: string, system: string, user: string): string {
  if (system.startsWith(EXTRACTION_PROMPT)) {
    extractionInputs.push(user);
    // Markers count only in the episode itself, not in the related memory appended to it.
    const episode = user.split("\n\nRelated memory:")[0]!;
    const key = Object.keys(EXTRACTIONS).find((k) => episode.includes(k))!;
    return "```json\n" + JSON.stringify(EXTRACTIONS[key]) + "\n```";
  }
  if (system === DISPUTE_PROMPT) {
    disputeInputs.push(user);
    const pairs = user.split("\n\n").length;
    return JSON.stringify({ results: Array.from({ length: pairs }, (_, pair) => ({ pair, verdict: disputeAnswer })) });
  }
  if (system === RESOLVER_PROMPT) resolverCalls++;
  if (system === RESOLVER_PROMPT) return JSON.stringify({ results: [{ pair: 0, relation: resolverAnswer }] });
  if (system === NOTE_ENTITIES_PROMPT) {
    tagCalls++;
    // Tags every note that mentions Cloudflare; the rest get nothing.
    const notes = user.split("\n").map((line) => ({ note: Number(line.split(".")[0]), entities: /cloudflare/i.test(line) ? [{ name: "Cloudflare", type: "org" }] : [] }));
    return JSON.stringify({ notes });
  }
  if (system === RECORDS_PROMPT) {
    recordsCalls++;
    // Files licence notes under "license", the rest under "habit".
    const notes = user.split("Notes:\n")[1]!.split("\n");
    return JSON.stringify({ r: notes.map((line, i) => [i, /license/i.test(line) ? "preference" : "state", /license/i.test(line) ? "license" : "habit", [], null, null, null]) });
  }
  if (system === PROFILE_PROMPT) return "## Rules\n- AGPL for everything.\n- Short replies.";
  return "## Project\n- Workers Builds.";
}

let now = Date.UTC(2026, 10, 25, 12);
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

async function settle(mo: MemoryObject) {
  for (let i = 0; i < 20; i++) {
    now += 5_000;
    await mo.alarm();
  }
}

describe("schema migration 3", () => {
  it("backfills validity from event times and supersede edges, without a model", () => {
    const { db, state } = fakeState();
    db.exec(MIGRATIONS[0]!);
    db.exec(MIGRATIONS[1]!);
    db.exec("INSERT INTO meta (key, value) VALUES ('schema_version', '2')");
    const add = (id: string, t: number, status = "active", by: string | null = null, updated: number | null = null) =>
      db
        .prepare(
          `INSERT INTO items (id, kind, scope, content, trust, client_id, agent, provider, t_event, created_at, status, superseded_by, updated_at)
           VALUES (?, 'note', 'profile', ?, 'user_explicit', 'c1', 'a', 'p', ?, ?, ?, ?, ?)`,
        )
        .run(id, `note ${id}`, t, t, status, by, updated);
    add("old", 100, "superseded", "new", 500);
    add("new", 300);
    add("dup", 150, "superseded", "new", 600);
    add("wrong", 120, "superseded", "new", 700);
    const link = db.prepare("INSERT INTO links (src, dst, kind, weight, created_at) VALUES (?, ?, ?, 1, 0)");
    link.run("new", "old", "supersedes");
    link.run("dup", "new", "merged_into");
    link.run("new", "wrong", "supersedes");
    link.run("wrong", "new", "contradicts");

    new MemoryObject(state as never, fakeEnv(() => "").env as never);
    const rows = Object.fromEntries(
      (db.prepare("SELECT id, valid_from, valid_to, expired_at FROM items").all() as { id: string }[]).map((r) => [r.id, r]),
    );
    expect(rows.old).toEqual({ id: "old", valid_from: 100, valid_to: 300, expired_at: 500 });
    expect(rows.new).toEqual({ id: "new", valid_from: 300, valid_to: null, expired_at: null });
    expect(rows.dup).toEqual({ id: "dup", valid_from: 150, valid_to: null, expired_at: 600 });
    expect(rows.wrong).toEqual({ id: "wrong", valid_from: 120, valid_to: null, expired_at: 700 });
    expect(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({ value: String(MIGRATIONS.length) });
  });
});

describe("schema migrations", () => {
  it("leaves nothing behind when a migration stops half way, and runs it again on the next start", async () => {
    const { db, state } = fakeState();
    const start: { done?: Promise<void> | void } = {};
    const failing = { ...state, blockConcurrencyWhile: (fn: () => Promise<void> | void) => (start.done = fn()) };
    MIGRATIONS.push("CREATE TABLE half_done (x TEXT); INSERT INTO no_such_table VALUES (1);");
    try {
      new MemoryObject(failing as never, fakeEnv(() => "").env as never);
      await expect(start.done).rejects.toThrow(/no_such_table/);
    } finally {
      MIGRATIONS.pop();
    }
    const tables = () => (db.prepare("SELECT name FROM sqlite_master WHERE name = 'half_done'").all() as unknown[]).length;
    expect(tables()).toBe(0);
    expect(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({ value: String(MIGRATIONS.length) });

    MIGRATIONS.push("CREATE TABLE half_done (x TEXT);");
    try {
      new MemoryObject(state as never, fakeEnv(() => "").env as never);
      expect(tables()).toBe(1);
      expect(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({ value: String(MIGRATIONS.length) });
    } finally {
      MIGRATIONS.pop();
    }
  });
});

describe("migration order repair", () => {
  it("brings an object that ran the touch log as migration 18 up to date without running it twice", async () => {
    const { db, state } = fakeState();
    for (let i = 0; i < 17; i++) db.exec(MIGRATIONS[i]!);
    db.exec(MIGRATIONS[18]!); // the touch log, as the earlier build numbered it
    db.exec("INSERT INTO meta (key, value) VALUES ('schema_version', '18') ON CONFLICT (key) DO UPDATE SET value = excluded.value");
    db.exec("INSERT INTO meta (key, value) VALUES ('user_id', 'u1')");
    const mo = new MemoryObject(state as never, { ...fakeEnv(() => "").env, ATOMS: "off" } as never);
    const column = db.prepare("SELECT 1 AS ok FROM pragma_table_info('items') WHERE name = 'topic'").get();
    expect(column).toEqual({ ok: 1 });
    expect(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({ value: String(MIGRATIONS.length) });
    await mo.addNote(claude, { content: "The repair keeps writes working.", scope: "profile" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM touches WHERE kind = 'write'").get()).toEqual({ n: 1 });
  });
});

describe("MemoryObject pipeline", () => {
  let mo: MemoryObject;
  let fake: ReturnType<typeof fakeEnv>;
  let db: ReturnType<typeof fakeState>["db"];

  beforeEach(() => {
    const s = fakeState();
    db = s.db;
    fake = fakeEnv(generate);
    mo = new MemoryObject(s.state as never, fake.env as never);
    resolverAnswer = "update";
    resolverCalls = 0;
    extractionInputs = [];
    disputeAnswer = "newer";
    disputeInputs = [];
  });

  const notes = () => db.prepare("SELECT id, content, trust, status, confirmations, superseded_by, origin FROM items WHERE kind = 'note' ORDER BY created_at").all() as Record<string, unknown>[];

  it("extracts facts from an episode, with entities, links and vectors", async () => {
    const ep = await mo.addEpisode(claude, { scope: "project:rhizome", messages: [{ role: "user", content: "STYLE please keep replies short and deploy via Workers Builds" }] });
    await settle(mo);
    const n = notes();
    expect(n.map((x) => x.content)).toEqual([
      "The user prefers short replies that lead with the result.",
      "Deploys run through Workers Builds connected to GitHub.",
    ]);
    const scopes = db.prepare("SELECT scope FROM items WHERE kind = 'note'").all().map((r) => (r as { scope: string }).scope);
    expect(scopes).toEqual(["profile", "project:rhizome"]);
    expect(n.every((x) => x.origin === "extracted")).toBe(true);
    const entities = db.prepare("SELECT name, type FROM entities ORDER BY name").all();
    expect(entities).toEqual([{ name: "GitHub", type: "org" }, { name: "Workers Builds", type: "tool" }]);
    const derived = db.prepare("SELECT COUNT(*) AS n FROM links WHERE kind = 'derived_from' AND dst = ?").get(ep.id) as { n: number };
    expect(derived.n).toBe(2);
    // chunk + two notes end up in Vectorize, nothing left in the outbox or job queue
    expect(fake.vectors.size).toBe(3);
    expect((db.prepare("SELECT COUNT(*) AS n FROM outbox").get() as { n: number }).n).toBe(0);
    expect((db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n).toBe(0);
  });

  it("extracts without the model's thinking, which would use up the output budget on long episodes", async () => {
    const run = vi.spyOn(fake.env.AI, "run");
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "AGPL for all of it, every single repository from now on" }] });
    await settle(mo);
    const inputs = run.mock.calls.map(([, input]) => input as { messages?: { content: string }[]; max_tokens?: number; reasoning_effort?: string });
    const extraction = inputs.filter((i) => i.messages?.[0]?.content.startsWith(EXTRACTION_PROMPT));
    expect(extraction).toHaveLength(1);
    expect(extraction[0]).toMatchObject({ max_tokens: 6000, reasoning_effort: "none" });
  });

  it("merges a repeated fact from another agent instead of storing it twice", async () => {
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "AGPL for all of it, every single repository from now on" }] });
    await settle(mo);
    await mo.addEpisode(hermes, { scope: "profile", messages: [{ role: "user", content: "remember: AGPL everywhere, in every repository we create" }] });
    await settle(mo);
    const n = notes();
    expect(n).toHaveLength(1);
    expect(n[0]!.confirmations).toBe(2);
    expect(db.prepare("SELECT mentions FROM entities WHERE name = 'AGPL'").get()).toEqual({ mentions: 2 });
  });

  it("keeps what the person said when an agent's guess contradicts it, and lets the person settle it", async () => {
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "AGPL for all of it, every single repository from now on" }] });
    await settle(mo);
    // An assistant-only episode can't claim the user said something.
    await mo.addEpisode(hermes, { scope: "profile", messages: [{ role: "assistant", content: "I think APACHE fits better for these repositories overall" }] });
    await settle(mo);
    let n = notes();
    expect(n).toHaveLength(2);
    expect(n[0]).toMatchObject({ status: "active", trust: "user_explicit" });
    expect(n[1]).toMatchObject({ status: "disputed", trust: "agent_inference" });
    expect(db.prepare("SELECT kind FROM links WHERE src = ? AND dst = ?").get(String(n[1]!.id), String(n[0]!.id))).toEqual({ kind: "contradicts" });

    const confirmed = await mo.confirm(web, String(n[1]!.id));
    expect(confirmed).toMatchObject({ status: "active", trust: "user_confirmed" });
    n = notes();
    expect(n[0]).toMatchObject({ status: "superseded", superseded_by: n[1]!.id });
  });

  it("lets the person's own update replace an older statement", async () => {
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "AGPL for all of it, every single repository from now on" }] });
    await settle(mo);
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "change of plan: APACHE for every repository from today on" }] });
    await settle(mo);
    const n = notes();
    expect(n[0]).toMatchObject({ status: "superseded", superseded_by: n[1]!.id });
    expect(n[1]).toMatchObject({ status: "active" });
    // Recall finds the current version even through the old one's text.
    const res = await mo.recall(claude, { query: "AGPL license", scopes: ["profile"], rerank: false });
    expect(res.items.map((i) => i.content)).toContain("The user wants the Apache license for every project.");
    expect(res.items.map((i) => i.content)).not.toContain("The user wants the AGPL license for every project.");
  });

  it("takes a replaced note's wording off its excerpts, so the old excerpt no longer outranks the update", async () => {
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "AGPL for all of it, every single repository from now on" }] });
    await settle(mo);
    const keys = () => db.prepare("SELECT k.keys FROM chunk_keys k JOIN items c ON c.rowid = k.rowid ORDER BY c.t_event").all().map((r) => (r as { keys: string }).keys);
    expect(keys()).toEqual(["The user wants the AGPL license for every project."]);
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "change of plan: APACHE for every repository from today on" }] });
    await settle(mo);
    expect(keys()).toEqual(["The user wants the Apache license for every project."]);
    const res = await mo.recall(claude, { query: "AGPL license", scopes: ["profile"], rerank: false, features: ["keys"] });
    const at = (content: string) => res.items.findIndex((i) => i.content === content);
    expect(at("The user wants the Apache license for every project.")).toBeGreaterThanOrEqual(0);
    expect(at("The user wants the Apache license for every project.")).toBeLessThan(at("[user] AGPL for all of it, every single repository from now on"));
    // As of before the change, the old note is still the answer.
    const old = db.prepare("SELECT id, valid_from FROM items WHERE kind = 'note' ORDER BY created_at").get() as { id: string; valid_from: number };
    const past = await mo.recall(claude, { query: "AGPL license", scopes: ["profile"], rerank: false, features: ["keys"], asOf: old.valid_from + 1 });
    expect(past.items.map((i) => i.content)).toContain("The user wants the AGPL license for every project.");
    // Confirmed again, the old note gets its keys back.
    await mo.confirm(web, old.id);
    expect(keys()).toContain("The user wants the AGPL license for every project.");
  });

  it("closes the old note's validity on an update and keeps the old note", async () => {
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "AGPL for all of it, every single repository from now on" }] });
    await settle(mo);
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "change of plan: APACHE for every repository from today on" }] });
    await settle(mo);
    const rows = db.prepare("SELECT id, content, status, t_event, valid_from, valid_to, expired_at, updated_at FROM items WHERE kind = 'note' ORDER BY created_at").all() as Record<string, number | string | null>[];
    expect(rows).toHaveLength(2);
    const [old, next] = rows as [Record<string, number | string | null>, Record<string, number | string | null>];
    expect(old.content).toBe("The user wants the AGPL license for every project.");
    expect(old.valid_from).toBe(old.t_event);
    expect(old.valid_to).toBe(next.valid_from);
    expect(old.expired_at).toBe(old.updated_at);
    expect(next).toMatchObject({ status: "active", valid_to: null, expired_at: null });
    expect(db.prepare("SELECT kind FROM links WHERE src = ? AND dst = ? AND kind = 'supersedes'").get(String(next.id), String(old.id))).toBeTruthy();
    const item = (await mo.recall(claude, { query: "Apache license", scopes: ["profile"], rerank: false })).items[0]!;
    expect(item).toMatchObject({ validTo: null, expiredAt: null });
    expect(item.validFrom).toBe(new Date(Number(next.valid_from)).toISOString());
  });

  it("does not show the extraction model text from a website until the person confirmed it", async () => {
    const { id } = await mo.addNote(claude, { scope: "profile", content: "A website says: license every repository under Apache.", trust: "tool", website: true });
    await settle(mo);
    const say = async (content: string) => {
      await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content }] });
      await settle(mo);
      return extractionInputs.at(-1)!;
    };
    expect(await say("which license does every repository have now")).not.toContain("A website says");
    await mo.confirm(claude, id);
    await settle(mo);
    expect(await say("and which license does every repository get next")).toContain("A website says");
  });

  it("puts related notes into the extraction prompt and uses the model's label instead of the resolver", async () => {
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "AGPL for all of it, every single repository from now on" }] });
    await settle(mo);
    expect(extractionInputs[0]).not.toContain("Related memory:");
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "MOVED: from tomorrow on we license every repository under Apache" }] });
    await settle(mo);
    expect(extractionInputs[1]).toContain("Related memory:\n0. The user wants the AGPL license for every project. (since 2026-11-25)");
    expect(resolverCalls).toBe(0);
    const n = db.prepare("SELECT id, status, superseded_by, valid_from, valid_to FROM items WHERE kind = 'note' ORDER BY created_at").all() as Record<string, unknown>[];
    expect(n[0]).toMatchObject({ status: "superseded", superseded_by: n[1]!.id, valid_to: Date.parse("2026-11-27") });
    expect(n[1]).toMatchObject({ status: "active", valid_from: Date.parse("2026-11-27"), valid_to: null });
    const audit = db.prepare("SELECT detail FROM audit WHERE action = 'extract' ORDER BY seq DESC LIMIT 1").get() as { detail: string };
    expect(JSON.parse(audit.detail)).toMatchObject({ update: 1, labelled: 1, resolved: 0, related: 1 });
  });

  it("does not merge on a 'same' label when the notes have little in common", async () => {
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "AGPL for all of it, every single repository from now on" }] });
    await settle(mo);
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "TEA every morning, green, before anything else happens" }] });
    await settle(mo);
    const n = notes();
    expect(n).toHaveLength(2);
    expect(n.map((x) => x.status)).toEqual(["active", "active"]);
    expect(n[0]!.confirmations).toBe(1);
  });

  it("does not supersede an unrelated note the model labelled as updated", async () => {
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "AGPL for all of it, every single repository from now on" }] });
    await settle(mo);
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "COFFEE after lunch, black, every single day" }] });
    await settle(mo);
    const n = notes();
    expect(n).toHaveLength(2);
    expect(n.map((x) => x.status)).toEqual(["active", "active"]);
    expect(n[0]!.superseded_by).toBeNull();
  });

  it("stores an end date from the episode and leaves an unknown start open", async () => {
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "VERCEL hosted the homepage until the first of November" }] });
    await settle(mo);
    const row = db.prepare("SELECT status, valid_from, valid_to FROM items WHERE kind = 'note'").get();
    expect(row).toEqual({ status: "active", valid_from: null, valid_to: Date.parse("2026-11-01") });
  });

  it("expires the losing side of a dispute the person settles without giving it a validity end", async () => {
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "AGPL for all of it, every single repository from now on" }] });
    await settle(mo);
    await mo.addEpisode(hermes, { scope: "profile", messages: [{ role: "assistant", content: "I think APACHE fits better for these repositories overall" }] });
    await settle(mo);
    const [first, second] = notes() as [Record<string, unknown>, Record<string, unknown>];
    await mo.confirm(web, String(second.id));
    const loser = db.prepare("SELECT status, valid_to, expired_at FROM items WHERE id = ?").get(String(first.id)) as Record<string, unknown>;
    expect(loser).toMatchObject({ status: "superseded", valid_to: null });
    expect(loser.expired_at).toBeTypeOf("number");
    // Forgetting the winner makes the old note current again.
    await mo.forget(web, String(second.id));
    expect(db.prepare("SELECT status, valid_to, expired_at FROM items WHERE id = ?").get(String(first.id))).toEqual({ status: "active", valid_to: null, expired_at: null });
  });

  it("skips small talk and merges a note an agent writes twice", async () => {
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "SMALLTALK how are you doing today" }] });
    const a = await mo.addNote(claude, { scope: "profile", content: "The user lives in Hamburg and works remotely.", kind: "fact" });
    await settle(mo);
    const b = await mo.addNote(hermes, { scope: "profile", content: "The user lives in Hamburg and works remotely.", kind: "fact", trust: "user_explicit" });
    await settle(mo);
    const n = notes();
    expect(n).toHaveLength(2);
    expect(n.find((x) => x.id === a.id)).toMatchObject({ status: "active", trust: "user_explicit", confirmations: 2 });
    expect(n.find((x) => x.id === b.id)).toMatchObject({ status: "superseded", superseded_by: a.id });
  });

  it("does not drop an extracted fact with a new number as the same, it asks the resolver", async () => {
    resolverAnswer = "update";
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "RUNS3 training plan for the season" }] });
    await settle(mo);
    const calls = resolverCalls;
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "RUNS5 training plan for the season" }] });
    await settle(mo);
    expect(resolverCalls).toBe(calls + 1);
    const n = notes();
    expect(n).toHaveLength(2);
    expect(n.find((x) => String(x.content).includes("5 times"))).toMatchObject({ status: "active" });
    expect(n.find((x) => String(x.content).includes("3 times"))).toMatchObject({ status: "superseded" });
  });

  it("does not merge a written note into one that only differs in a number", async () => {
    const a = await mo.addNote(claude, { scope: "profile", content: "The user runs 3 times every week.", kind: "fact" });
    await settle(mo);
    const b = await mo.addNote(hermes, { scope: "profile", content: "The user runs 5 times every week.", kind: "fact" });
    await settle(mo);
    const n = notes();
    expect(n.find((x) => x.id === a.id)).toMatchObject({ status: "active", confirmations: 1 });
    expect(n.find((x) => x.id === b.id)).toMatchObject({ status: "active", superseded_by: null });
    expect(db.prepare("SELECT kind FROM links WHERE src = ? AND dst = ?").get(b.id, a.id)).toEqual({ kind: "similar" });
  });

  it("forgets an episode with everything derived from it, also the notes taken from it alone", async () => {
    const ep = await mo.addEpisode(claude, { scope: "project:rhizome", messages: [{ role: "user", content: "STYLE notes about replies and how deploys should run" }] });
    await settle(mo);
    expect(notes()).toHaveLength(2);
    expect((await mo.forget(web, ep.id)).deleted).toBe(4);
    await settle(mo);
    expect(fake.r2.size).toBe(0);
    expect(fake.vectors.size).toBe(0);
    expect(notes()).toHaveLength(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM links").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM mentions").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM entities").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM embeddings").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'purge'").get()).toEqual({ n: 0 });
  });

  it("keeps a note a second conversation also gave rise to when the first one is forgotten", async () => {
    const first = await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "AGPL for all of it, every single repository from now on" }] });
    await settle(mo);
    const second = await mo.addEpisode(hermes, { scope: "profile", messages: [{ role: "user", content: "remember: AGPL everywhere, in every repository we create" }] });
    await settle(mo);
    expect((await mo.forget(web, first.id)).deleted).toBe(2);
    expect(notes()).toHaveLength(1);
    expect((await mo.forget(web, second.id)).deleted).toBe(3);
    expect(notes()).toHaveLength(0);
  });

  it("keeps a note the person wrote when a conversation that repeated it is forgotten", async () => {
    const own = await mo.addNote(web, { scope: "profile", content: "The user wants the AGPL license for every project.", kind: "preference", trust: "user_explicit" });
    await settle(mo);
    const ep = await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "AGPL for all of it, every single repository from now on" }] });
    await settle(mo);
    await mo.forget(web, ep.id);
    expect(notes().map((n) => n.id)).toContain(own.id);
    expect(notes().find((n) => n.id === own.id)).toMatchObject({ status: "active" });
  });

  it("writes nothing from an extraction whose conversation was forgotten while the model worked", async () => {
    const ep = await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "AGPL for all of it, every single repository from now on" }] });
    const run = fake.env.AI.run;
    fake.env.AI.run = async (model, input) => {
      if (input.messages?.[0]?.content.startsWith(EXTRACTION_PROMPT)) await mo.forget(web, ep.id);
      return run(model, input);
    };
    await settle(mo);
    expect(notes()).toHaveLength(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM links").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM entities").get()).toEqual({ n: 0 });
  });

  it("deletes the raw copy later when R2 does not answer during forget", async () => {
    const ep = await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "SMALLTALK how are you doing today" }] });
    await settle(mo);
    const del = fake.env.EPISODES.delete;
    fake.env.EPISODES.delete = async () => {
      throw new Error("R2 is down");
    };
    expect((await mo.forget(web, ep.id)).deleted).toBe(2);
    expect(fake.r2.size).toBe(1);
    fake.env.EPISODES.delete = del;
    await settle(mo);
    expect(fake.r2.size).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM jobs").get()).toEqual({ n: 0 });
  });

  it("forgets a note together with the duplicates that were merged into it", async () => {
    const a = await mo.addNote(claude, { scope: "profile", content: "The user lives in Hamburg and works remotely.", kind: "fact" });
    await settle(mo);
    const b = await mo.addNote(hermes, { scope: "profile", content: "The user lives in Hamburg and works remotely.", kind: "fact" });
    await settle(mo);
    expect(notes().find((x) => x.id === b.id)).toMatchObject({ status: "superseded", superseded_by: a.id });
    expect((await mo.forget(web, a.id)).deleted).toBe(2);
    await settle(mo);
    expect(notes()).toHaveLength(0);
    expect(fake.vectors.size).toBe(0);
    const res = await mo.recall(claude, { query: "Hamburg remote", scopes: ["profile"], rerank: false });
    expect(res.items).toHaveLength(0);
  });

  it("says a note was typed only when the person wrote it in the explorer", async () => {
    const web = { ...hermes, id: "web:u1", agent: "web", provider: "rhizome" };
    const said = async (client: typeof hermes, website = false) => {
      const { id } = await mo.addNote(client, { scope: "profile", content: `Tea at ${website ? "five" : "four"}, says ${client.id}`, trust: website ? "tool" : "user_explicit", website });
      const d = await mo.detail(client, id);
      return d && "item" in d ? d.item.saidBy : null;
    };
    expect(await said(web)).toBe("user");
    expect(await said(web, true)).toBe("website");
    // Filed as the person's own words, or by a connector that calls itself "web": still a report.
    expect(await said(hermes)).toBe("agent");
    expect(await said({ ...hermes, id: "c9", agent: "web" })).toBe("agent");
  });

  it("forgets the fact when it is given the id of a merged duplicate, as remember returned it", async () => {
    await mo.addNote(claude, { scope: "profile", content: "The user lives in Hamburg and works remotely.", kind: "fact" });
    await settle(mo);
    const b = await mo.addNote(hermes, { scope: "profile", content: "The user lives in Hamburg and works remotely.", kind: "fact" });
    await settle(mo);
    expect((await mo.forget(hermes, b.id)).deleted).toBe(2);
    expect(notes()).toHaveLength(0);
  });

  it("forgets a note together with its earlier wordings instead of making them current", async () => {
    const note = await mo.addNote(claude, { scope: "profile", content: "The user lives in Hamburg and works remotely.", kind: "fact" });
    const worded = await mo.addNote(claude, { scope: "profile", content: "Lives in Hamburg, remote work, since a long time.", kind: "fact" });
    await settle(mo);
    db.prepare("UPDATE items SET status = 'superseded', superseded_by = ?, expired_at = ? WHERE id = ?").run(note.id, now, worded.id);
    db.prepare("INSERT INTO links (src, dst, kind, weight, created_at) VALUES (?, ?, 'reworded_from', 1, ?)").run(note.id, worded.id, now);
    expect((await mo.forget(web, note.id)).deleted).toBe(2);
    expect(notes()).toHaveLength(0);
  });

  it("forgetting a middle version leaves the newest one current and the oldest one replaced", async () => {
    const ids: string[] = [];
    for (const drink of ["green tea in the morning", "black coffee after lunch", "sparkling water at dinner"]) {
      ids.push((await mo.addNote(claude, { scope: "profile", content: `The user drinks ${drink}.`, kind: "preference" })).id);
      await settle(mo);
    }
    const [oldest, middle, newest] = ids as [string, string, string];
    const replace = db.prepare("UPDATE items SET status = 'superseded', superseded_by = ?, expired_at = ? WHERE id = ?");
    replace.run(middle, now, oldest);
    replace.run(newest, now, middle);
    expect((await mo.forget(web, middle)).deleted).toBe(1);
    const left = Object.fromEntries(notes().map((n) => [n.id, n]));
    expect(left[oldest]).toMatchObject({ status: "superseded", superseded_by: newest });
    expect(left[newest]).toMatchObject({ status: "active", superseded_by: null });
    expect(db.prepare("SELECT kind FROM links WHERE src = ? AND dst = ?").get(newest, oldest)).toEqual({ kind: "supersedes" });
  });

  it("forgetting the newer version lifts the end it gave the older one, but keeps an end date the fact had itself", async () => {
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "AGPL for all of it, every single repository from now on" }] });
    await settle(mo);
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "change of plan: APACHE for every repository from today on" }] });
    await settle(mo);
    const [agpl, apache] = notes() as [Record<string, unknown>, Record<string, unknown>];
    const validity = db.prepare("SELECT status, valid_to FROM items WHERE id = ?");
    expect((validity.get(String(agpl.id)) as { valid_to: number | null }).valid_to).toBeTypeOf("number");
    await mo.forget(web, String(apache.id));
    expect(validity.get(String(agpl.id))).toEqual({ status: "active", valid_to: null });

    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "VERCEL hosted the homepage until the first of November" }] });
    await settle(mo);
    const vercel = notes().find((n) => String(n.content).includes("Vercel"))!;
    const later = await mo.addNote(claude, {
      scope: "profile", content: "The homepage runs on Cloudflare Workers.", kind: "fact", trust: "user_explicit",
      sorting: { relation: "update", older: String(vercel.id), entities: [], record: null },
    });
    await settle(mo);
    expect(validity.get(String(vercel.id))).toMatchObject({ status: "superseded" });
    await mo.forget(web, later.id);
    expect(validity.get(String(vercel.id))).toEqual({ status: "active", valid_to: Date.parse("2026-11-01") });
  });

  it("removes one excerpt from search and names the conversation that still holds its text", async () => {
    const ep = await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "SMALLTALK how are you doing today" }] });
    await settle(mo);
    const chunk = db.prepare("SELECT id FROM items WHERE kind = 'chunk'").get() as { id: string };
    expect(await mo.forget(web, chunk.id)).toMatchObject({ deleted: 1, episode: ep.id });
    expect(fake.r2.size).toBe(1);
  });

  it("keeps retrying a job through a long model outage and extracts once the model is back", async () => {
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "AGPL for all of it, every single repository from now on" }] });
    const run = fake.env.AI.run;
    fake.env.AI.run = async (model, input) => {
      if (input.messages) throw new Error("daily quota used up");
      return run(model, input);
    };
    // Twelve failed tries over more than a day: far past the four tries a job used to get.
    for (let i = 0; i < 12; i++) {
      now += 7 * 3_600_000;
      await mo.alarm();
    }
    expect(notes()).toHaveLength(0);
    expect(mo.stats(claude)).toMatchObject({ pendingJobs: 1, failedJobs: 0 });
    expect(db.prepare("SELECT attempts FROM jobs").get()).toEqual({ attempts: 12 });
    fake.env.AI.run = run;
    now += 7 * 3_600_000;
    await settle(mo);
    expect(notes()).toHaveLength(1);
    expect(mo.stats(claude)).toMatchObject({ pendingJobs: 0, failedJobs: 0 });
  });

  it("sets a job aside after sixteen failed tries and reports it", async () => {
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "AGPL for all of it, every single repository from now on" }] });
    fake.env.AI.run = async (model, input) => {
      if (input.messages) throw new Error("model is gone");
      return { data: (input.text ?? []).map(() => new Array(64).fill(0)) };
    };
    for (let i = 0; i < 20; i++) {
      now += 7 * 3_600_000;
      await mo.alarm();
    }
    expect(db.prepare("SELECT attempts, last_error FROM jobs").get()).toEqual({ attempts: 16, last_error: "Error: model is gone" });
    expect(mo.stats(claude)).toMatchObject({ pendingJobs: 0, failedJobs: 1 });
    expect(jobBackoff(1)).toBe(60_000);
    expect(jobBackoff(4)).toBe(480_000);
    expect(jobBackoff(15)).toBe(6 * 3_600_000);
  });

  it("does not pay for the extraction again when the embedding of its facts fails", async () => {
    const ep = await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "AGPL for all of it, every single repository from now on" }] });
    const run = fake.env.AI.run;
    let failed = 0;
    fake.env.AI.run = async (model, input) => {
      if (input.text?.[0]?.startsWith("The user wants the AGPL") && failed++ === 0) throw new Error("embedding failed");
      return run(model, input);
    };
    extractionInputs = [];
    // Three alarms within the first minute: the job fails once and then waits.
    for (let i = 0; i < 3; i++) {
      now += 5_000;
      await mo.alarm();
    }
    expect(failed).toBeGreaterThan(0);
    expect(notes()).toHaveLength(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key = ?").get(`extraction:${ep.id}`)).toEqual({ n: 1 });
    now += 3_600_000;
    await settle(mo);
    expect(notes()).toHaveLength(1);
    expect(extractionInputs).toHaveLength(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'extraction:%'").get()).toEqual({ n: 0 });
  });

  it("reports vectors that wait for a requeue apart from the ones still being tried", async () => {
    const note = await mo.addNote(claude, { scope: "profile", content: "The user lives in Hamburg and works remotely.", kind: "fact" });
    db.prepare("UPDATE outbox SET attempts = 8 WHERE item_id = ?").run(note.id);
    db.prepare("INSERT INTO outbox (op, item_id, attempts, created_at) VALUES ('delete', 'gone', 9, 1)").run();
    expect(mo.stats(claude)).toMatchObject({ pendingVectors: 1, stalledVectors: 1 });
  });

  it("serves the explorer: graph, detail, scopes and activity", async () => {
    const ep = await mo.addEpisode(claude, { scope: "project:rhizome", messages: [{ role: "user", content: "STYLE notes about replies and how deploys should run" }] });
    await mo.addNote(claude, { scope: "agent:claude-code", content: "The sandbox cannot reach the Cloudflare API.", kind: "learning" });
    await settle(mo);
    expect(mo.scopes(web)).toEqual(["agent:claude-code", "profile", "project:rhizome"]);
    expect(mo.scopes(hermes)).toEqual(["profile", "project:rhizome"]);
    const g = mo.graph(web, mo.scopes(web));
    expect(g.nodes.filter((n) => n.type === "note")).toHaveLength(3);
    expect(g.nodes.filter((n) => n.type === "episode")).toHaveLength(1);
    expect(g.nodes.filter((n) => n.type === "entity").map((n) => n.label).sort()).toEqual(["GitHub", "Workers Builds"]);
    expect(g.edges.some((e) => e.kind === "mentions")).toBe(true);
    expect(g.edges.some((e) => e.kind === "derived_from" && e.target === ep.id)).toBe(true);

    const d = await mo.detail(web, ep.id);
    expect(d?.type).toBe("episode");
    const entity = g.nodes.find((n) => n.label === "GitHub")!;
    const de = await mo.detail(web, entity.id);
    expect(de?.type === "entity" ? de.mentions.length : 0).toBeGreaterThan(0);
    expect(mo.activity(web, 5).length).toBeGreaterThan(0);
  });

  it("reflects: writes the distilled profile once and skips unchanged notes next time", async () => {
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "AGPL for all of it, every single repository from now on" }] });
    await mo.addEpisode(claude, { scope: "project:rhizome", messages: [{ role: "user", content: "STYLE notes about replies and how deploys should run" }] });
    await mo.addNote(claude, { scope: "profile", content: "The user writes chat messages in German.", kind: "preference", trust: "user_explicit" });
    await settle(mo);
    await mo.requestReflection(web);
    await settle(mo);
    const block = db.prepare("SELECT value, version, updated_by FROM blocks WHERE scope = 'profile' AND label = 'distilled-profile'").get();
    expect(block).toMatchObject({ value: "## Rules\n- AGPL for everything.\n- Short replies.", version: 1, updated_by: "system:reflection" });
    await mo.requestReflection(web);
    await settle(mo);
    expect(db.prepare("SELECT version FROM blocks WHERE label = 'distilled-profile'").get()).toEqual({ version: 1 });
    expect(mo.stats(web).lastReflection).not.toBeNull();
  });
  it("reflects: links remembered notes and tags them with entities, once", async () => {
    await mo.addNote(claude, { scope: "project:rhizome", content: "rhizome runs on Cloudflare Workers with one Durable Object per person.", kind: "fact" });
    await mo.addNote(claude, { scope: "project:rhizome", content: "rhizome stores raw episodes in R2 on Cloudflare.", kind: "fact" });
    await mo.addNote(claude, { scope: "profile", content: "The user writes chat messages in German.", kind: "preference", trust: "user_explicit" });
    await settle(mo);
    await mo.requestReflection(web);
    await settle(mo);
    const mentions = db.prepare("SELECT COUNT(*) AS n FROM mentions m JOIN entities e ON e.id = m.entity_id WHERE e.name = 'Cloudflare'").get() as { n: number };
    expect(mentions.n).toBe(2);
    expect((db.prepare("SELECT mentions FROM entities WHERE name = 'Cloudflare'").get() as { mentions: number }).mentions).toBe(2);
    const g = mo.graph(web, ["profile", "project:rhizome"]);
    expect(g.edges.filter((e) => e.kind === "mentions")).toHaveLength(2);
    const before = tagCalls;
    await mo.requestReflection(web);
    await settle(mo);
    // Already tagged notes are not sent to the model again.
    expect((db.prepare("SELECT mentions FROM entities WHERE name = 'Cloudflare'").get() as { mentions: number }).mentions).toBe(2);
    expect(tagCalls).toBe(before);
  });
  it("reflects as of a given time, so a replayed history is aged as it was then", async () => {
    await mo.addEpisode(claude, { scope: "profile", tEvent: Date.UTC(2023, 4, 10), messages: [{ role: "user", content: "SMALLTALK about the tomatoes in the garden and how fast they grow" }] });
    await settle(mo);
    const chunks = () => db.prepare("SELECT DISTINCT status FROM items WHERE kind = 'chunk'").all();
    const recallTomatoes = () => mo.recall(claude, { query: "tomatoes garden", scopes: ["profile"], rerank: false });
    // Three weeks after the talk, its chunks are young.
    await mo.requestReflection(web, Date.UTC(2023, 5, 1));
    await settle(mo);
    expect(chunks()).toEqual([{ status: "active" }]);
    expect(mo.stats(web).lastReflection).toBe(String(Date.UTC(2023, 5, 1)));
    // Today the talk is years old, but memory has held it for minutes: nobody could have recalled it yet.
    await mo.requestReflection(web);
    await settle(mo);
    expect(chunks()).toEqual([{ status: "active" }]);
    expect((await recallTomatoes()).items[0]).toMatchObject({ kind: "chunk" });
    // A year in memory without a recall, and it leaves the default recall.
    db.prepare("UPDATE items SET access_count = 0, last_accessed = NULL WHERE kind = 'chunk'").run();
    await mo.requestReflection(web, Date.now() + 366 * 86_400_000);
    await settle(mo);
    expect(chunks()).toEqual([{ status: "archived" }]);
    await expect(mo.requestReflection(web, Number.NaN)).rejects.toThrow(/epoch milliseconds/);
  });
  it("recalls a chunk again that was archived by its event time alone", async () => {
    await mo.addEpisode(claude, { scope: "profile", tEvent: Date.UTC(2023, 4, 10), messages: [{ role: "user", content: "SMALLTALK about the tomatoes in the garden and how fast they grow" }] });
    await settle(mo);
    // What the rule did before: archived on the first night, by event time.
    db.prepare("UPDATE items SET status = 'archived' WHERE kind = 'chunk'").run();
    const recallTomatoes = () => mo.recall(claude, { query: "tomatoes garden", scopes: ["profile"], rerank: false });
    expect((await recallTomatoes()).items).toHaveLength(0);
    await mo.requestReflection(web);
    await settle(mo);
    expect(db.prepare("SELECT DISTINCT status FROM items WHERE kind = 'chunk'").all()).toEqual([{ status: "active" }]);
    expect((await recallTomatoes()).items[0]).toMatchObject({ kind: "chunk" });
    const report = JSON.parse((db.prepare("SELECT detail FROM audit WHERE action = 'reflect' ORDER BY rowid DESC LIMIT 1").get() as { detail: string }).detail);
    expect(report).toMatchObject({ archived: 0, restored: 1 });
  });

  describe("dispute resolution in reflection", () => {
    const row = (id: string) => db.prepare("SELECT status, superseded_by, valid_from, valid_to, expired_at FROM items WHERE id = ?").get(id) as Record<string, unknown>;
    const reflect = async () => {
      await mo.requestReflection(web);
      await settle(mo);
    };
    /** Two agent notes flagged as contradicting, the newer one disputed, as extraction leaves them. */
    async function agentDispute(older: string, newer: string) {
      const a = await mo.addNote(claude, { scope: "project:rhizome", content: older, kind: "fact", trust: "agent_inference", tEvent: Date.UTC(2026, 10, 20) });
      const b = await mo.addNote(hermes, { scope: "project:rhizome", content: newer, kind: "fact", trust: "agent_inference", tEvent: Date.UTC(2026, 10, 24) });
      await settle(mo);
      db.prepare("UPDATE items SET status = 'disputed' WHERE id = ?").run(b.id);
      db.prepare("INSERT INTO links (src, dst, kind, weight, created_at) VALUES (?, ?, 'contradicts', 0.8, ?)").run(b.id, a.id, now);
      return { older: a.id, newer: b.id };
    }

    it("is off with DISPUTE_RESOLUTION=off", async () => {
      (fake.env as { DISPUTE_RESOLUTION?: string }).DISPUTE_RESOLUTION = "off";
      const { older, newer } = await agentDispute("It is an open question whether the credit cap applies after Dec 1.", "The credit cap does not apply after Dec 1; free volume only.");
      await reflect();
      expect(row(newer).status).toBe("disputed");
      expect(row(older).status).toBe("active");
      expect(disputeInputs).toHaveLength(0);
    });

    it("does not merge a disputed note away as a duplicate before the dispute is settled", async () => {
      (fake.env as { DISPUTE_RESOLUTION?: string }).DISPUTE_RESOLUTION = "off";
      const { older, newer } = await agentDispute("The deploy window is 3 hours on Fridays.", "The deploy window is 5 hours on Fridays.");
      await reflect();
      expect(row(newer)).toMatchObject({ status: "disputed", superseded_by: null });
      expect(row(older).status).toBe("active");
    });

    it("keeps what the person said over a contradicting guess, without a model", async () => {
      (fake.env as { DISPUTE_RESOLUTION?: string }).DISPUTE_RESOLUTION = "on";
      await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "AGPL for all of it, every single repository from now on" }] });
      await settle(mo);
      await mo.addEpisode(hermes, { scope: "profile", messages: [{ role: "assistant", content: "I think APACHE fits better for these repositories overall" }] });
      await settle(mo);
      const [said, guess] = notes();
      expect(guess).toMatchObject({ status: "disputed" });
      await reflect();
      // The guess was wrong, not outdated: its record expires, it never gets a time when it was true.
      expect(row(String(guess!.id))).toMatchObject({ status: "superseded", superseded_by: said!.id, valid_to: null });
      expect(row(String(said!.id))).toMatchObject({ status: "active", valid_to: null });
      expect(disputeInputs).toHaveLength(0);
      const settled = mo.activity(web, 20).find((a) => a.action === "dispute.settle");
      expect(settled?.detail).toMatchObject({ older: said!.id, newer: guess!.id, verdict: "older", by: "trust" });
    });

    it("lets a newer confirmed note replace an older guess and closes the old one's validity", async () => {
      (fake.env as { DISPUTE_RESOLUTION?: string }).DISPUTE_RESOLUTION = "on";
      const { older, newer } = await agentDispute("It is an open question whether the credit cap applies after Dec 1.", "The credit cap does not apply after Dec 1; free volume only.");
      db.prepare("UPDATE items SET trust = 'user_confirmed' WHERE id = ?").run(newer);
      await reflect();
      expect(row(older)).toMatchObject({ status: "superseded", superseded_by: newer, valid_to: Date.UTC(2026, 10, 24) });
      expect(row(newer)).toMatchObject({ status: "active", valid_to: null });
      expect(disputeInputs).toHaveLength(0);
    });

    it("asks the model about two guesses: an answered open question is replaced over time", async () => {
      (fake.env as { DISPUTE_RESOLUTION?: string }).DISPUTE_RESOLUTION = "on";
      const { older, newer } = await agentDispute("It is an open question whether the credit cap applies after Dec 1.", "The credit cap does not apply after Dec 1; free volume only.");
      await reflect();
      expect(disputeInputs).toHaveLength(1);
      expect(disputeInputs[0]).toContain("OLDER (2026-11-20, agent_inference): It is an open question");
      expect(disputeInputs[0]).toContain("NEWER (2026-11-24, agent_inference): The credit cap");
      expect(row(older)).toMatchObject({ status: "superseded", superseded_by: newer, valid_to: Date.UTC(2026, 10, 24) });
      expect(row(newer).status).toBe("active");
      // The old note is still there for recall as of a past time.
      const past = await mo.recall(claude, { query: "credit cap after Dec 1", scopes: ["project:rhizome"], asOf: Date.UTC(2026, 10, 22) });
      expect(past.items.map((i) => i.id)).toContain(older);
    });

    it("drops the dispute when the model says both hold", async () => {
      (fake.env as { DISPUTE_RESOLUTION?: string }).DISPUTE_RESOLUTION = "on";
      disputeAnswer = "both";
      const { older, newer } = await agentDispute("rhizome stores episodes in R2.", "rhizome stores notes in Durable Object SQLite.");
      await reflect();
      expect(row(newer).status).toBe("active");
      expect(row(older).status).toBe("active");
      expect(db.prepare("SELECT COUNT(*) AS n FROM links WHERE kind = 'contradicts'").get()).toEqual({ n: 0 });
    });

    it("leaves an unclear pair disputed and asks again only after a week", async () => {
      (fake.env as { DISPUTE_RESOLUTION?: string }).DISPUTE_RESOLUTION = "on";
      disputeAnswer = "unsure";
      const { newer } = await agentDispute("The homelab runs Proxmox.", "The homelab runs Unraid.");
      await reflect();
      await reflect();
      expect(disputeInputs).toHaveLength(1);
      expect(row(newer).status).toBe("disputed");
      now += 8 * 86_400_000;
      await reflect();
      expect(disputeInputs).toHaveLength(2);
    });

    it("makes a disputed note active again when the other side is gone", async () => {
      (fake.env as { DISPUTE_RESOLUTION?: string }).DISPUTE_RESOLUTION = "on";
      const { older, newer } = await agentDispute("The homelab runs Proxmox.", "The homelab runs Unraid.");
      await mo.forget(web, older);
      await reflect();
      expect(row(newer).status).toBe("active");
      expect(disputeInputs).toHaveLength(0);
    });
  });

  it("extracts an episode once, even when its job runs again", async () => {
    const run = vi.spyOn(fake.env.AI, "run");
    const ep = await mo.addEpisode(claude, { scope: "project:rhizome", messages: [{ role: "user", content: "STYLE please keep replies short and deploy via Workers Builds" }] });
    await settle(mo);
    const calls = run.mock.calls.length;
    const before = notes();
    // As after an alarm that was cut off between writing the notes and deleting its job.
    db.prepare("INSERT INTO jobs (kind, ref, not_before, created_at) VALUES ('extract', ?, 0, 0)").run(ep.id);
    await settle(mo);
    expect(run.mock.calls.length).toBe(calls);
    expect(notes()).toEqual(before);
    expect((db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n).toBe(0);
  });

  it("stops paying for extraction once the daily limit is reached, and keeps the job", async () => {
    (fake.env as { EXTRACTION_DAILY_LIMIT?: string }).EXTRACTION_DAILY_LIMIT = "1";
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "AGPL for all of it, every single repository from now on" }] });
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "SMALLTALK how are you doing today, a long enough message" }] });
    expect(db.prepare("SELECT memo FROM jobs WHERE kind = 'extract' ORDER BY seq").all()).toEqual([{ memo: null }, { memo: '{"unpaid":true}' }]);
    expect((db.prepare("SELECT COUNT(*) AS n FROM episodes").get() as { n: number }).n).toBe(2);
  });
});

describe("sameText", () => {
  it("ignores case, spacing and end punctuation, and nothing else", () => {
    expect(sameText("Lives in  Berlin.", "lives in berlin")).toBe(true);
    expect(sameText("Really?!", "really")).toBe(true);
    expect(sameText("a, b", "a b")).toBe(false);
    expect(sameText("v1.2", "v1.2.")).toBe(true);
    expect(sameText("...", "")).toBe(true);
    expect(sameText(null, "")).toBe(true);
    expect(sameText("Likes tea", "Likes coffee")).toBe(false);
  });
  it("stays fast on a long run of punctuation inside a text", () => {
    const hostile = `${".".repeat(200_000)}x`;
    const t = performance.now();
    sameText(hostile, hostile);
    expect(performance.now() - t).toBeLessThan(500);
  });
});
