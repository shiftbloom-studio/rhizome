// SPDX-License-Identifier: MIT
// Records (memory as a database): the pure helpers, and the MemoryObject filing notes,
// listing them in recall and answering query_records.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mcpResponse } from "../src/mcp";
import { MemoryObject } from "../src/memory-object";
import { normalizeLabel, pickLabels, RECORDS_PROMPT, recordsSection, validateRecords, type RecordRow } from "../src/records";
import { MIGRATIONS } from "../src/schema";
import { LocalVectorIndex } from "../src/node/vectors";
import type { Client } from "../src/scopes";
import { fakeEnv, fakeState } from "./support/fake-do";

const grants = { read: ["profile", "project:*", "agent:self"], write: ["profile", "project:*", "agent:self"] };
const claude: Client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants };

describe("records helpers", () => {
  it("reads the compact answer, by note number or by position", () => {
    const out = validateRecords(
      {
        r: [
          [0, "event", "Weddings!", ["Celebration", "wedding", "family event", "x", "y"], null, null, "2023-03-12"],
          ["attended a concert", "event", "concert", [], "null", null, "2023-02-30"],
          [2, "state", "musical instrument", ["guitar"], "450", "USD", null],
          [9, "event", "trip", [], null, null, null],
        ],
      },
      4,
    );
    expect(out[0]).toEqual({ type: "event", category: "weddings", tags: ["celebration", "wedding", "family event"], quantity: null, unit: null, date: Date.UTC(2023, 2, 12) });
    // No note number: its position counts. An impossible date is dropped, "null" is no amount.
    expect(out[1]).toMatchObject({ category: "concert", quantity: null, date: null });
    expect(out[2]).toMatchObject({ type: "state", quantity: 450, unit: "USD" });
    expect(out[3]).toBeNull();
    expect(() => validateRecords({ records: "x" }, 1)).toThrow();
  });

  it("keeps labels short and generic", () => {
    expect(normalizeLabel("  Bike Repair, at the shop ")).toBe("bike repair at");
    expect(normalizeLabel(42)).toBe("");
  });

  it("picks the labels a query names or comes close to", () => {
    const scored = [
      { label: "wedding", similarity: 0.65 },
      { label: "wedding attendance", similarity: 0.69 },
      { label: "celebration", similarity: 0.51 },
      { label: "bike repair", similarity: 0.3 },
    ];
    expect(pickLabels(scored, "How many weddings did I attend?")).toEqual(["wedding", "wedding attendance"]);
    // Nothing close enough and nothing named: no labels.
    expect(pickLabels(scored.map((s) => ({ ...s, similarity: s.similarity - 0.2 })), "What did I eat?")).toEqual([]);
    // A named category needs only 0.45; a named tag or a barely related label does not count.
    expect(pickLabels(scored.map((s) => ({ ...s, similarity: 0.5 })), "my last bike repairs")).toEqual(["bike repair"]);
    expect(pickLabels(scored.map((s) => ({ ...s, similarity: 0.3 })), "my last bike repairs")).toEqual([]);
    expect(pickLabels([{ label: "family", kind: "tag", similarity: 0.5 }], "my family dinner")).toEqual([]);
  });

  const row = (id: string, date: string, quantity: number | null, unit: string | null): RecordRow => ({
    id, scope: "profile", type: "event", category: "bike repair", tags: [], quantity, unit, date, content: `note ${id}`, trust: "user_explicit", status: "active", sources: [],
  });

  it("lists the rows of a label with its total", () => {
    const rows = [row("a", "2023-01-02T00:00:00.000Z", 85, "USD"), row("b", "2023-05-01T00:00:00.000Z", 40.5, "USD")];
    expect(recordsSection([{ label: "bike repair", total: 4, rows }])).toBe(
      'Records filed as "bike repair" (4 on file, 2 shown, oldest first):\n- 2023-01-02 [a] (event · 85 USD) note a\n- 2023-05-01 [b] (event · 40.5 USD) note b',
    );
  });

  it("filters ranges on the Node vector index as Vectorize does", async () => {
    const index = new LocalVectorIndex(":memory:");
    await index.upsert([
      { id: "a", values: [1, 0], namespace: "u", metadata: { scope: "profile", day: 10 } },
      { id: "b", values: [1, 0], namespace: "u", metadata: { scope: "profile", day: 20 } },
      { id: "c", values: [1, 0], namespace: "u", metadata: { scope: "profile" } },
    ]);
    const res = await index.query([1, 0], { topK: 5, namespace: "u", filter: { scope: "profile", day: { $gte: 15, $lte: 25 } } } as never);
    expect(res.matches.map((m: { id: string }) => m.id)).toEqual(["b"]);
    index.close();
  });
});

let now = Date.UTC(2026, 10, 25, 12);
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

/** Files every wedding note under "wedding" with its date, bike notes with their price, the rest as "habit". */
let recordsCalls = 0;
let failRecords = false;
let rateLimited = 0;
function generate(_model: string, system: string, user: string): string {
  if (system !== RECORDS_PROMPT) return "{}";
  recordsCalls++;
  if (failRecords) return "not json";
  if (rateLimited > 0) {
    rateLimited--;
    throw new Error("AiError: 429 Too Many Requests");
  }
  const notes = user.split("Notes:\n")[1]!.split("\n");
  return JSON.stringify({
    r: notes.map((line, i) => {
      const date = /on (\d{4}-\d{2}-\d{2})/.exec(line)?.[1] ?? null;
      if (/wedding|married/i.test(line)) return [i, "event", "wedding", ["celebration"], null, null, date];
      const usd = /\$(\d+)/.exec(line)?.[1];
      if (/bike/i.test(line)) return [i, "event", "bike repair", ["expense"], usd ? Number(usd) : null, usd ? "USD" : null, date];
      return [i, "state", "habit", [], null, null, null];
    }),
  });
}

async function settle(mo: MemoryObject) {
  for (let i = 0; i < 20; i++) {
    now += 5_000;
    await mo.alarm();
  }
}

describe("MemoryObject records", () => {
  let mo: MemoryObject;
  let fake: ReturnType<typeof fakeEnv>;
  let db: ReturnType<typeof fakeState>["db"];

  beforeEach(() => {
    const s = fakeState();
    db = s.db;
    fake = fakeEnv(generate);
    mo = new MemoryObject(s.state as never, fake.env as never);
    recordsCalls = 0;
    failRecords = false;
    rateLimited = 0;
  });

  const remember = async (...contents: string[]) => {
    const ids: string[] = [];
    for (const content of contents) ids.push((await mo.addNote(claude, { scope: "profile", content, kind: "fact" })).id);
    await settle(mo);
    return ids;
  };

  it("files notes in one call and lists every note of the asked-for kind in recall", async () => {
    const [rachel, emily] = await remember(
      "The user attended Rachel and Mike's wedding on 2023-03-12.",
      "The user's sister Emily got married to Sarah on 2023-06-17.",
      "The user paid $85 for a bike repair on 2023-07-15.",
      "The user drinks green tea every morning.",
    );
    expect(recordsCalls).toBe(1);
    const rows = db.prepare("SELECT item_id, type, category, tags, occurred_at FROM records ORDER BY occurred_at").all();
    expect(rows).toHaveLength(4);
    expect(rows.filter((r) => (r as { category: string }).category === "wedding")).toEqual([
      { item_id: rachel, type: "event", category: "wedding", tags: "celebration", occurred_at: Date.UTC(2023, 2, 12) },
      { item_id: emily, type: "event", category: "wedding", tags: "celebration", occurred_at: Date.UTC(2023, 5, 17) },
    ]);
    expect((db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n).toBe(0);
    // Every label has an embedding to match queries against.
    expect(db.prepare("SELECT label FROM record_labels ORDER BY label").all().map((r) => (r as { label: string }).label)).toEqual(["bike repair", "celebration", "expense", "habit", "wedding"]);

    const res = await mo.recall(claude, { query: "How many wedding parties?", scopes: ["profile"] });
    expect(res.records).toHaveLength(1);
    expect(res.records![0]).toMatchObject({ label: "wedding", total: 2 });
    expect(res.records![0]!.rows.map((r) => r.id)).toEqual([rachel, emily]);
    expect(res.text).toContain('Records filed as "wedding" (2 on file, oldest first):');
    expect(res.sources.records).toBe(2);

    // A time window limits by when it happened, not by when the note was written.
    const spring = await mo.recall(claude, { query: "wedding", scopes: ["profile"], from: Date.UTC(2023, 0, 1), to: Date.UTC(2023, 4, 1) });
    expect(spring.records?.[0]?.rows.map((r) => r.id)).toEqual([rachel]);
    // A broader label (tag) finds the same rows.
    expect((await mo.queryRecords(claude, { scopes: ["profile"], category: "celebration" })).rows.map((r) => r.id)).toEqual([rachel, emily]);
    // Without the step there are no records.
    const plain = await mo.recall(claude, { query: "How many wedding parties?", scopes: ["profile"], features: ["abstain"] });
    expect(plain.records).toBeUndefined();
  });

  it("answers query_records with rows and sums, and leaves out other people's scopes", async () => {
    await remember("The user paid $85 for a bike repair on 2023-07-15.", "New brake pads on my bike came to $40 on 2023-09-01.", "A flat tyre: the bike shop fixed it for free.");
    await mo.addNote(claude, { scope: "project:other", content: "The team paid $999 for a bike repair on 2023-08-01.", kind: "fact" });
    await settle(mo);
    const res = await mo.queryRecords(claude, { scopes: ["profile"], category: "Bike Repair", op: "sum" });
    expect(res.labels).toEqual(["bike repair"]);
    expect(res.total).toBe(3);
    expect(res.sums).toEqual({ sums: [{ unit: "USD", total: 125 }], withoutQuantity: 1 });
    const byQuery = await mo.queryRecords(claude, { scopes: ["profile", "project:other"], query: "what did my bike repairs cost" });
    expect(byQuery.total).toBe(4);
    // total counts every match, rows stop at the limit.
    const first = await mo.queryRecords(claude, { scopes: ["profile"], category: "bike repair", limit: 1 });
    expect([first.total, first.rows.length]).toEqual([3, 1]);
    const none = await mo.queryRecords(claude, { scopes: ["profile"], category: "concert" });
    expect(none).toEqual({ labels: [], rows: [], total: 0 });
  });

  it("keeps a conversation that read one wall out of another wall's records", async () => {
    await mo.addNote(claude, { scope: "project:acme", content: "The team paid $85 for a bike repair on 2023-07-15.", kind: "fact" });
    await mo.addNote(claude, { scope: "project:globex", content: "The team paid $40 for a bike repair on 2023-09-01.", kind: "fact" });
    await settle(mo);
    mo.setWall(claude, "acme", ["project:acme"]);
    mo.setWall(claude, "globex", ["project:globex"]);
    const track = { conversation: "sess-a" };
    const acme = await mo.queryRecords(claude, { scopes: ["project:acme"], named: ["project:acme"], category: "bike repair", track });
    expect(acme.total).toBe(1);
    const globex = await mo.queryRecords(claude, { scopes: ["project:globex"], named: ["project:globex"], category: "bike repair", track });
    expect([globex.total, globex.labels]).toEqual([0, []]);
    expect(globex.notices?.[0]).toContain("Not searched: project:globex");
    // A new conversation is served.
    expect((await mo.queryRecords(claude, { scopes: ["project:globex"], named: ["project:globex"], category: "bike repair", track: { conversation: "sess-b" } })).total).toBe(1);
  });

  it("offers query_records over MCP only with RECORDS on, and sums with the rows behind it", async () => {
    await remember("The user paid $85 for a bike repair on 2023-07-15.", "New brake pads on my bike came to $40 on 2023-09-01.");
    const call = async (opts: { records?: boolean }, body: unknown) => (await (await mcpResponse(mo, claude, body, "test", undefined, opts)).json()) as { result: Record<string, unknown> };
    const list = (opts: { records?: boolean }) => call(opts, { jsonrpc: "2.0", id: 1, method: "tools/list" }).then((r) => (r.result.tools as { name: string }[]).map((t) => t.name));
    expect(await list({})).not.toContain("query_records");
    expect(await list({ records: true })).toContain("query_records");
    const res = await call({ records: true }, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "query_records", arguments: { category: "bike repair", op: "sum" } } });
    const out = res.result as { content: { text: string }[]; structuredContent: { total: number; sums: unknown; rows: unknown[] } };
    expect(out.content[0]!.text).toMatch(/^Sum \("bike repair"\): 125 USD\.\n- 2023-07-15/);
    expect(out.structuredContent).toMatchObject({ total: 2, sums: [{ unit: "USD", total: 125 }] });
    expect(out.structuredContent.rows).toHaveLength(2);
  });

  /** Files `n` notes without a model, one a day from 2024-01-01 on. */
  const file = async (n: number, category: string, of: { scope?: string; tag?: string; quantity?: number | null; unit?: string | null; from?: number } = {}) => {
    for (let i = 0; i < n; i++) {
      const { id } = await mo.addNote(claude, { scope: of.scope ?? "profile", content: `${category} ${of.scope ?? ""} no. ${i + 1}`, kind: "fact" });
      db.prepare("INSERT INTO records (item_id, type, category, tags, quantity, unit, occurred_at, model, created_at) VALUES (?, 'event', ?, ?, ?, ?, ?, 'test', 0)")
        .run(id, category, of.tag ?? "", of.quantity === undefined ? 1 : of.quantity, of.unit === undefined ? "hours" : of.unit, Date.UTC(2024, 0, (of.from ?? 0) + i + 1));
      if (of.tag) db.prepare("INSERT INTO record_tags (label, item_id) VALUES (?, ?)").run(of.tag, id);
    }
  };
  const query = async (args: Record<string, unknown>) => {
    const res = (await (await mcpResponse(mo, claude, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "query_records", arguments: args } }, "test", undefined, { records: true })).json()) as {
      result: { content: { text: string }[]; structuredContent: { total: number; latest?: string | null; rows: { id: string; date: string; scope: string }[] } };
    };
    return { ...res.result.structuredContent, text: res.result.content[0]!.text };
  };

  it("counts, sums and finds the latest over every row, not over the first 500", async () => {
    await file(501, "work");
    await file(1, "work", { quantity: 2.5, unit: "USD", from: 501 });
    await file(1, "work", { quantity: null, unit: null, from: -1 });
    expect(await query({ category: "work", op: "count" })).toMatchObject({ total: 503, count: 503 });
    const sum = await query({ category: "work", op: "sum" });
    expect(sum).toMatchObject({ total: 503, sums: [{ unit: "hours", total: 501 }, { unit: "USD", total: 2.5 }], withoutQuantity: 1 });
    expect(sum.text).toMatch(/^Sum \("work"\): 501 hours, 2\.5 USD; 1 of 503 rows have no amount\. 50 of 503 rows shown, oldest first\.\n/);
    expect(sum.rows).toHaveLength(50);
    const latest = await query({ op: "latest", limit: 2 });
    expect(latest).toMatchObject({ total: 503, date: new Date(Date.UTC(2024, 0, 502)).toISOString() });
    expect(latest.rows.map((r) => r.date)).toEqual([502, 501].map((d) => new Date(Date.UTC(2024, 0, d)).toISOString()));
    expect(latest.latest).toBe(latest.rows[0]!.id);
    // A window and a kind without rows.
    expect(await query({ category: "work", op: "sum", from: "2024-01-01", to: "2024-01-31" })).toMatchObject({ total: 31, sums: [{ unit: "hours", total: 31 }], withoutQuantity: 0 });
    expect(await query({ category: "concert", op: "sum" })).toMatchObject({ total: 0, sums: [], withoutQuantity: 0 });
    expect(await query({ category: "concert", op: "latest" })).toMatchObject({ total: 0, latest: null });
  });

  it("counts a note under two asked-for categories once, also past 500 rows", async () => {
    await file(510, "wedding", { tag: "wedding party" });
    await file(40, "wedding party", { from: 510 });
    // Both labels are as close to the question as it gets.
    vi.spyOn(mo.records as unknown as { labelsFor(): string[] }, "labelsFor").mockReturnValue(["wedding", "wedding party", "funeral"]);
    expect(await query({ query: "weddings", op: "count" })).toMatchObject({ labels: ["wedding", "wedding party"], total: 550, count: 550 });
    expect(await query({ query: "weddings", op: "sum" })).toMatchObject({ sums: [{ unit: "hours", total: 550 }] });
  });

  it("marks a wall as read when a sum covers its rows without listing them", async () => {
    await file(60, "work");
    await file(1, "work", { scope: "project:acme", from: 60 });
    mo.setWall(claude, "acme", ["project:acme"]);
    mo.setWall(claude, "globex", ["project:globex"]);
    const sum = await query({ category: "work", op: "sum", project: "acme", conversation: "sess-a", limit: 5 });
    expect(sum).toMatchObject({ total: 61, sums: [{ unit: "hours", total: 61 }] });
    expect(sum.rows.every((r) => r.scope === "profile")).toBe(true);
    expect((await query({ category: "work", project: "globex", conversation: "sess-a" })).text).toContain("Not searched: project:globex");
  });

  it("files a note again when its text changes, and drops the record with the note", async () => {
    const id = (await remember("The user drinks green tea every morning."))[0]!;
    expect(recordsCalls).toBe(1);
    db.prepare("UPDATE items SET content = ? WHERE id = ?").run("The user went to a wedding on 2024-05-04.", id);
    expect(db.prepare("SELECT COUNT(*) AS n FROM records").get()).toEqual({ n: 0 });
    await mo.addNote(claude, { scope: "profile", content: "The user cycles to work.", kind: "fact" });
    await settle(mo);
    expect(db.prepare("SELECT category FROM records WHERE item_id = ?").get(id)).toEqual({ category: "wedding" });
    await mo.forget(claude, id);
    expect(db.prepare("SELECT COUNT(*) AS n FROM records WHERE item_id = ?").get(id)).toEqual({ n: 0 });
  });

  it("marks a batch the model cannot file as failed instead of retrying it forever, and tries again a day later", async () => {
    failRecords = true;
    await remember("The user went to a wedding on 2024-05-04.");
    expect(recordsCalls).toBe(2); // one retry inside the call
    expect(db.prepare("SELECT type, model FROM records").get()).toEqual({ type: "none", model: "@cf/meta/llama-4-scout-17b-16e-instruct#failed" });
    expect((db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n).toBe(0);
    failRecords = false;
    now += 86_400_000 + 1;
    await remember("The user cycles to work.");
    expect(db.prepare("SELECT type FROM records ORDER BY created_at").all()).toEqual([{ type: "event" }, { type: "state" }]);
  });

  it("does not mark notes failed when the model is rate-limited, and files them once it answers", async () => {
    rateLimited = 1;
    await mo.addNote(claude, { scope: "profile", content: "The user went to a wedding on 2024-05-04.", kind: "fact" });
    for (let i = 0; i < 3; i++) {
      now += 5_000;
      await mo.alarm();
    }
    expect(db.prepare("SELECT COUNT(*) AS n FROM records WHERE model LIKE '%#failed'").get()).toEqual({ n: 0 });
    // The job backs off, then files the note.
    for (let i = 0; i < 10; i++) {
      now += 60_000;
      await mo.alarm();
    }
    expect(db.prepare("SELECT type, category FROM records").all()).toEqual([{ type: "event", category: "wedding" }]);
  });

  it("does nothing with RECORDS=off", async () => {
    (fake.env as { RECORDS?: string }).RECORDS = "off";
    await remember("The user went to a wedding on 2024-05-04.");
    expect(recordsCalls).toBe(0);
    expect((await mo.recall(claude, { query: "weddings", scopes: ["profile"] })).records).toBeUndefined();
  });

  it("writes the event day to Vectorize and filters by it with VECTOR_FILTERS=on", async () => {
    await remember("The user went to a wedding on 2024-05-04.");
    const [stored] = [...fake.vectors.values()];
    expect(stored!.metadata).toMatchObject({ scope: "profile", kind: "note", day: Math.floor(now / 86_400_000) });
    const query = vi.spyOn(fake.env.VECTORS, "query");
    (fake.env as { VECTOR_FILTERS?: string }).VECTOR_FILTERS = "on";
    await mo.recall(claude, { query: "wedding", scopes: ["profile"], from: Date.UTC(2024, 4, 1), to: Date.UTC(2024, 5, 1) });
    const filters = query.mock.calls.map((args) => (args as unknown[])[1] as { filter: Record<string, unknown> }).map((o) => o.filter);
    expect(filters).toContainEqual({ scope: "profile", day: { $gte: Date.UTC(2024, 4, 1) / 86_400_000, $lte: Date.UTC(2024, 4, 31) / 86_400_000 } });
    expect(filters).toContainEqual({ scope: "profile" });
  });
});

describe("schema migration 11", () => {
  it("writes every vector again and files existing notes", async () => {
    const { db, state } = fakeState();
    for (const m of MIGRATIONS.slice(0, 10)) db.exec(m);
    db.exec("INSERT INTO meta (key, value) VALUES ('schema_version', '10'), ('user_id', 'u1')");
    db.prepare(
      `INSERT INTO items (id, kind, scope, content, trust, client_id, agent, provider, t_event, created_at)
       VALUES ('n1', 'note', 'profile', 'The user went to a wedding on 2024-05-04.', 'user_explicit', 'c1', 'a', 'p', 1, 1)`,
    ).run();
    const mo = new MemoryObject(state as never, fakeEnv(generate).env as never);
    await new Promise((r) => setTimeout(r, 0));
    expect(db.prepare("SELECT op, item_id FROM outbox").all()).toEqual([{ op: "upsert", item_id: "n1" }]);
    expect(db.prepare("SELECT kind, ref FROM jobs").all()).toEqual([{ kind: "type", ref: "all" }]);
    expect(await state.storage.getAlarm()).not.toBeNull();
    recordsCalls = 0;
    await settle(mo);
    expect(db.prepare("SELECT category FROM records WHERE item_id = 'n1'").get()).toEqual({ category: "wedding" });
  });
});
