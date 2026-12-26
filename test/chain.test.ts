// SPDX-License-Identifier: MIT
// The write chain (src/chain.ts): every write gets an entry, every finished day a seal,
// forgetting drops the salt, existing memories start a chain without back-dating, and the
// check finds a changed entry, a cut-off chain and a row changed behind the chain's back.
import { afterAll, describe, expect, it, vi } from "vitest";
import { ChainWalk, entryHash, leafHash, sealHash, ZERO_HASH, type ChainEntry, type ChainSeal } from "../src/chain";
import { MemoryObject } from "../src/memory-object";
import { MIGRATIONS } from "../src/schema";
import type { Client } from "../src/scopes";
import { fakeEnv, fakeState } from "./support/fake-do";

const grants = { read: ["profile", "project:*", "agent:*"], write: ["profile", "project:*", "agent:*"] };
const web: Client = { id: "web:u1", userId: "u1", name: "explorer", agent: "web", provider: "rhizome", grants };

let now = Date.UTC(2026, 11, 16, 22);
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

function setup() {
  const { db, state } = fakeState();
  const mo = new MemoryObject(state as never, { ...fakeEnv(() => "{}").env, ATOMS: "off" } as never);
  return { db, mo };
}

type Row = { seq: number; at: number; ref: string; op: string; leaf: string; hash: string };

describe("write chain", () => {
  it("chains every write, seals finished days and checks clean", async () => {
    const { db, mo } = setup();
    const { id } = await mo.addNote(web, { scope: "profile", content: "Use the MIT license for every project.", kind: "preference", trust: "user_explicit" });
    await mo.putBlock(web, { scope: "profile", label: "persona", value: "Short replies." });
    now += 3 * 3_600_000; // past midnight UTC
    await mo.addNote(web, { scope: "profile", content: "Deploys run through Workers Builds.", kind: "decision" });

    const rows = db.prepare("SELECT seq, at, ref, op, leaf, hash FROM chain ORDER BY seq").all() as Row[];
    expect(rows.map((r) => r.op)).toEqual(["start", "add", "add", "add"]);
    expect(rows[1]!.ref).toBe(`item:${id}`);
    expect(rows[2]!.ref).toMatch(/^block:[0-9a-f]{32}$/); // no scope or label in the chain
    // No memory text anywhere in the chain or its seals.
    const dump = JSON.stringify(db.prepare("SELECT * FROM chain").all()) + JSON.stringify(db.prepare("SELECT * FROM chain_seals").all());
    expect(dump).not.toMatch(/MIT|Workers|persona|Short/);

    const seals = db.prepare("SELECT day, first_seq, last_seq FROM chain_seals").all();
    expect(seals).toEqual([{ day: "2026-12-16", first_seq: 1, last_seq: 3 }]);

    const status = await mo.chainStatus(web);
    expect(status.entries).toBe(4);
    expect(status.pending).toBe(0);
    const check = await mo.chainVerify(web);
    expect(check.problems).toEqual([]);
    expect(check.ok).toBe(true);
    expect(check.rows).toBe(3);
  });

  it("records changes once, ignores read bookkeeping and deletes the salt on forget", async () => {
    const { db, mo } = setup();
    const { id } = await mo.addNote(web, { scope: "profile", content: "The user drinks tea.", kind: "preference" });
    const entries = () => (db.prepare("SELECT op FROM chain ORDER BY seq").all() as { op: string }[]).map((r) => r.op);
    expect(entries()).toEqual(["start", "add"]);

    // Recall bookkeeping is not a write to the memory.
    db.prepare("UPDATE items SET access_count = access_count + 1, last_accessed = 1, importance = 0.9, dreamed_at = 2 WHERE id = ?").run(id);
    await mo.chainStatus(web);
    expect(entries()).toEqual(["start", "add"]);

    await mo.confirm(web, id);
    expect(entries()).toEqual(["start", "add", "change"]);

    const before = db.prepare("SELECT salt FROM chain_heads WHERE key = ?").get(`item:${id}`) as { salt: string };
    expect(before.salt).toMatch(/^[0-9a-f]{32}$/);
    await mo.forget(web, id);
    expect(entries()).toEqual(["start", "add", "change", "delete"]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM chain_heads WHERE key = ?").get(`item:${id}`)).toEqual({ n: 0 });
    expect(JSON.stringify(db.prepare("SELECT * FROM chain").all())).not.toContain(before.salt);
    expect((await mo.chainVerify(web)).ok).toBe(true);
  });

  it("finds an edited entry, a cut-off chain and a row changed behind its back", async () => {
    const { db, mo } = setup();
    const { id } = await mo.addNote(web, { scope: "profile", content: "Budget is 400 dollars.", kind: "fact" });
    await mo.addNote(web, { scope: "profile", content: "Second note.", kind: "fact" });
    now += 24 * 3_600_000;
    await mo.addNote(web, { scope: "profile", content: "Third note.", kind: "fact" });
    expect((await mo.chainVerify(web)).ok).toBe(true);

    // Content changed without the triggers (as a hand edit of the database would).
    db.exec("DROP TRIGGER chain_items_au");
    db.prepare("UPDATE items SET content = 'Budget is 4000 dollars.' WHERE id = ?").run(id);
    let check = await mo.chainVerify(web);
    expect(check.ok).toBe(false);
    expect(check.problems.join("\n")).toContain(`item:${id}: the row was changed outside the chain`);
    db.prepare("UPDATE items SET content = 'Budget is 400 dollars.' WHERE id = ?").run(id);

    // An entry rewritten after the fact.
    db.prepare("UPDATE chain SET at = at - 1000 WHERE seq = 2").run();
    check = await mo.chainVerify(web);
    expect(check.problems.join("\n")).toContain("entry 2 does not match");
    db.prepare("UPDATE chain SET at = at + 1000 WHERE seq = 2").run();
    expect((await mo.chainVerify(web)).ok).toBe(true);

    // Entries cut off inside a sealed day.
    const sealed = db.prepare("SELECT last_seq FROM chain_seals").get() as { last_seq: number };
    db.prepare("DELETE FROM chain WHERE seq >= ?").run(sealed.last_seq);
    check = await mo.chainVerify(web);
    expect(check.ok).toBe(false);
    expect(check.problems.join("\n")).toMatch(/covers entries that are missing|latest chain entry does not match/);
  });

  it("covers the author of a foreign note and leaves every other leaf as it was", async () => {
    const { db, mo } = setup();
    const { id: own } = await mo.addNote(web, { scope: "project:billing", content: "Invoices go out on the first.", author: { id: "u1", name: "Holder" } });
    const { id } = await mo.addNote(web, { scope: "project:billing", content: "Dunning starts after 14 days.", author: { id: "u2", name: "Anna" } });
    const authorOf = async (x: string) => ((await mo.detail(web, x)) as { item: { author: unknown } }).item.author;
    expect(await authorOf(own)).toBeNull();
    expect(await authorOf(id)).toEqual({ id: "u2", name: "Anna" });
    expect((await mo.chainVerify(web)).problems).toEqual([]);
    db.prepare("UPDATE items SET author = NULL WHERE id = ?").run(id);
    expect((await mo.chainVerify(web)).problems).toEqual([`item:${id}: the row was changed outside the chain`]);
    // The name goes with the author's last note.
    db.prepare("UPDATE items SET author = 'u2' WHERE id = ?").run(id);
    await mo.forget(web, id);
    expect(db.prepare("SELECT * FROM people").all()).toEqual([]);
  });

  it("starts a chain for an existing memory without back-dating it", async () => {
    const { db, state } = fakeState();
    // The migration before the chain's (its number may move when other migrations land first).
    const before = MIGRATIONS.findIndex((m) => m.includes("CREATE TABLE chain ("));
    for (const m of MIGRATIONS.slice(0, before)) db.exec(m);
    db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?), ('user_id', 'u1')").run(String(before));
    const add = db.prepare(
      `INSERT INTO items (id, kind, scope, content, trust, client_id, agent, provider, t_event, created_at) VALUES (?, 'note', 'profile', ?, 'user_explicit', 'c1', 'a', 'p', ?, ?)`,
    );
    for (let i = 0; i < 1200; i++) add.run(`old${String(i).padStart(4, "0")}`, `old note ${i}`, 1_000 + i, 1_000 + i);
    db.exec("INSERT INTO blocks (scope, label, value, char_limit, updated_at, updated_by) VALUES ('profile', 'persona', 'Calm.', 2000, 5, 'c1')");

    const mo = new MemoryObject(state as never, fakeEnv(() => "{}").env as never);
    expect(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({ value: String(MIGRATIONS.length) });
    // Nothing was rewritten: the old rows keep their dates; the chain starts now.
    expect(db.prepare("SELECT created_at FROM items WHERE id = 'old0000'").get()).toEqual({ created_at: 1_000 });
    await mo.alarm();
    const ops = db.prepare("SELECT op, COUNT(*) AS n, MIN(at) AS at FROM chain GROUP BY op ORDER BY op").all();
    expect(ops).toEqual([
      { op: "present", n: 1201, at: now },
      { op: "start", n: 1, at: now },
    ]);
    const check = await mo.chainVerify(web);
    expect(check.problems).toEqual([]);
    expect(check.rows).toBe(1201);
  });
});

describe("chain formats", () => {
  it("are stable, so receipts and the offline checker can rely on them", () => {
    const leaf = leafHash("00".repeat(16), "block", { scope: "profile", label: "persona", value: "Calm.", description: null, char_limit: 2000 });
    expect(leaf).toBe(leafHash("00".repeat(16), "block", { scope: "profile", label: "persona", value: "Calm.", description: undefined, char_limit: 2000 }));
    expect(leaf).not.toBe(leafHash("01".repeat(16), "block", { scope: "profile", label: "persona", value: "Calm.", description: null, char_limit: 2000 }));

    const e1 = { seq: 1, at: 1, ref: "", op: "start" as const, leaf: "" };
    const h1 = entryHash(ZERO_HASH, e1);
    const e2 = { seq: 2, at: 2, ref: "block:x", op: "add" as const, leaf };
    const chain: ChainEntry[] = [{ ...e1, hash: h1 }, { ...e2, hash: entryHash(h1, e2) }];
    const s = { day: "1970-01-01", first: 1, last: 2, head: chain[1]!.hash };
    const seals: ChainSeal[] = [{ ...s, seal: sealHash(ZERO_HASH, s) }];
    const walk = new ChainWalk(seals);
    walk.add(chain);
    walk.finish();
    expect(walk.problems).toEqual([]);

    const bad = new ChainWalk([{ ...seals[0]!, head: h1 }]);
    bad.add(chain);
    expect(bad.problems.length).toBeGreaterThan(0);
  });
});
