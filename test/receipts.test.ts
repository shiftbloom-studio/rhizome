// SPDX-License-Identifier: MIT
// Receipts (src/receipts.ts) and the static checker (web/public/check.html), which shares no code
// with the server: what the object hands out checks there, any edit does not, and a deletion
// receipt holds nothing the deleted text could be guessed from.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { afterAll, describe, expect, it, vi } from "vitest";
import { MemoryObject } from "../src/memory-object";
import { recoveryDays, type DeletionReceipt, type Receipt, type RecordReceipt } from "../src/receipts";
import type { Client } from "../src/scopes";
import { fakeEnv, fakeState } from "./support/fake-do";

const page = readFileSync(fileURLToPath(new URL("../web/public/check.html", import.meta.url).href), "utf8");
const ctx = vm.createContext({ TextEncoder }) as { rhizomeCheck?: { check(r: unknown): { problems: string[]; sealed: { day: string } | null }; sha256(t: string): string } };
vm.runInContext(page.slice(page.lastIndexOf("<script>") + 8, page.lastIndexOf("</script>")), ctx);
const checker = ctx.rhizomeCheck!;
/** As a file on disk would hold it. */
const check = (r: unknown) => {
  const { problems, sealed } = checker.check(JSON.parse(JSON.stringify(r)));
  return { problems: [...problems], sealed: sealed?.day ?? null };
};

const all = ["profile", "project:*", "agent:*"];
const web: Client = { id: "web:u1", userId: "u1", name: "explorer", agent: "web", provider: "rhizome", grants: { read: all, write: all } };
const DAY = 86_400_000;
let now = Date.UTC(2026, 11, 16, 22);
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

function setup(env: Record<string, string> = {}, platform = true) {
  const { db, state } = fakeState();
  if (platform) (state.storage as Record<string, unknown>).getCurrentBookmark = async () => "0";
  return { db, mo: new MemoryObject(state as never, { ...fakeEnv(() => "{}").env, ...env } as never) };
}
async function receipt<T extends Receipt>(mo: MemoryObject, id: string): Promise<T> {
  const res = await mo.receipt(web, id);
  if ("error" in res) throw new Error(res.error);
  return res.receipt as T;
}

describe("receipts", () => {
  it("hashes like node:crypto, at every padding length", () => {
    for (const t of ["", "abc", "ä€😀\ud800", ...Array.from({ length: 130 }, (_, i) => "x".repeat(i))]) {
      expect(checker.sha256(t)).toBe(createHash("sha256").update(t, "utf8").digest("hex"));
    }
  });

  it("checks a note against the seal of its day and against later seals", async () => {
    const { mo } = setup();
    await mo.addNote(web, { scope: "profile", content: "Before.", kind: "fact" });
    const { id } = await mo.addNote(web, { scope: "profile", content: "Budget is 400 €.\n</script>", kind: "decision", trust: "user_explicit" });
    await mo.addNote(web, { scope: "profile", content: "After.", kind: "fact" });
    expect(check(await receipt(mo, id))).toEqual({ problems: [], sealed: null });

    const day = new Date(now).toISOString().slice(0, 10);
    now += DAY;
    await mo.addNote(web, { scope: "profile", content: "Next day.", kind: "fact" });
    now += DAY;
    const r = await receipt<RecordReceipt>(mo, id);
    expect(check(r)).toEqual({ problems: [], sealed: day });
    expect(r.walk.seals).toHaveLength(2);
    expect(r.fields.content).toBe("Budget is 400 €.\n</script>");

    const edits: ((x: RecordReceipt) => void)[] = [
      (x) => (x.fields.content = "Budget is 4000 €."),
      (x) => (x.fields.t_event = Number(x.fields.t_event) - DAY),
      (x) => ((x.fields as Record<string, unknown>).approved_by = "the board"),
      (x) => (x.walk.entries[0]![1] -= 1000),
      (x) => (x.walk.entries = x.walk.entries.slice(0, 1)),
      (x) => x.walk.entries.splice(1, 1),
      (x) => (x.walk.seals[0]!.day = "2026-12-01"),
      (x) => (x.walk.seals[1]!.seal = "0".repeat(64)),
    ];
    for (const edit of edits) {
      const copy = structuredClone(r);
      edit(copy);
      expect(check(copy).problems, String(edit)).not.toEqual([]);
    }
    // JSON reads 1e999 as Infinity, which JSON.stringify would hash like the recorded null.
    const overflow = JSON.parse(JSON.stringify(r).replace('"superseded_by":null', '"superseded_by":1e999'));
    expect(overflow.fields.superseded_by).toBe(Infinity);
    expect(checker.check(overflow).problems).not.toHaveLength(0);
    for (const junk of [null, 1, {}, { ...r, walk: null }, { ...r, walk: { ...r.walk, entries: [[1]] } }]) expect(check(junk).problems).not.toEqual([]);
  });

  it("covers the author of a note somebody else wrote", async () => {
    const { mo } = setup();
    const { id } = await mo.addNote(web, { scope: "profile", content: "From a colleague.", kind: "fact", author: { id: "u2", name: "Ada" } });
    now += DAY;
    const r = await receipt<RecordReceipt>(mo, id);
    expect(r.fields.author).toBe("u2");
    expect(check(r).problems).toEqual([]);
    const { author: _, ...without } = r.fields;
    for (const fields of [without, { ...without, author: "u3" }, { ...without, author: null }]) expect(check({ ...r, fields }).problems).not.toEqual([]);
  });

  it("gives no receipt for a row changed outside the chain or an unknown id", async () => {
    const { db, mo } = setup();
    const { id } = await mo.addNote(web, { scope: "profile", content: "Original.", kind: "fact" });
    db.exec("DROP TRIGGER chain_items_au");
    db.prepare("UPDATE items SET content = 'Edited.' WHERE id = ?").run(id);
    expect(await mo.receipt(web, id)).toMatchObject({ status: 409 });
    expect(await mo.receipt(web, "nope")).toMatchObject({ status: 404 });
  });

  it("answers a forget with a deletion receipt that names the end of recovery and holds nothing to guess from", async () => {
    const { db, mo } = setup();
    const { id } = await mo.addNote(web, { scope: "profile", content: "The PIN is Swordfish.", kind: "fact" });
    const other = await mo.addNote(web, { scope: "profile", content: "Unrelated.", kind: "fact" });
    const head = db.prepare("SELECT salt, leaf FROM chain_heads WHERE key = ?").get(`item:${id}`) as { salt: string; leaf: string };
    const deletedAt = now;
    const ends = new Date(now + 30 * DAY).toISOString().slice(0, 10);
    expect((await mo.forget(web, id)).receipt).toEqual({ ref: `item:${id}`, rows: 1, deletedAt, recoveryDays: 30, recoveryEnds: ends });
    await mo.forget(web, other.id);

    now += DAY;
    const r = await receipt<DeletionReceipt>(mo, id);
    expect(check(r).problems).toEqual([]);
    expect(check(r).sealed).not.toBeNull();
    expect(r).toMatchObject({ type: "deletion", refs: [`item:${id}`], recoveryEnds: ends });
    // Words with capitals: ids and hashes have none, so they cannot match by chance.
    const file = JSON.stringify(r);
    for (const secret of [head.salt, head.leaf, "Swordfish", "PIN"]) expect(file).not.toContain(secret);
    expect(JSON.stringify(db.prepare("SELECT * FROM chain_heads").all())).not.toContain(head.salt);

    expect(check({ ...r, recoveryEnds: "2026-12-18" }).problems).not.toEqual([]);
    expect(check({ ...r, refs: [...r.refs, "item:never-deleted"] }).problems).not.toEqual([]);
  });

  it("lists every record a forgotten conversation took with it, even past one batch", async () => {
    const { db, mo } = setup();
    const kept = await mo.addNote(web, { scope: "profile", content: "Stays.", kind: "fact" });
    const ep = await mo.addEpisode(web, { scope: "profile", messages: Array.from({ length: 700 }, (_, i) => ({ role: "user", content: `Turn ${i} ${"word ".repeat(260)}` })) });
    const chunks = (db.prepare("SELECT COUNT(*) AS n FROM items WHERE episode_id = ?").get(ep.id) as { n: number }).n;
    expect(chunks).toBeGreaterThan(500);
    await mo.chainStatus(web);
    await mo.chainStatus(web);
    await mo.forget(web, ep.id);
    now += DAY;
    const r = await receipt<DeletionReceipt>(mo, ep.id);
    expect(check(r).problems).toEqual([]);
    expect(r.refs).toHaveLength(chunks + 1);
    expect(r.refs).toContain(`episode:${ep.id}`);
    expect(r.refs).not.toContain(`item:${kept.id}`);
  });

  it("states recovery by platform and setting, and claims none where the server keeps none", async () => {
    expect([recoveryDays(undefined, true), recoveryDays("7", true), recoveryDays("90", true)]).toEqual([30, 30, 90]);
    expect([recoveryDays(undefined, false), recoveryDays("14", false), recoveryDays("x", false)]).toEqual([0, 14, 0]);
    const { mo } = setup({}, false);
    const { id } = await mo.addNote(web, { scope: "profile", content: "Gone soon.", kind: "fact" });
    expect((await mo.forget(web, id)).receipt).toMatchObject({ recoveryDays: 0, recoveryEnds: null });
    expect(check(await receipt(mo, id)).problems).toEqual([]);
  });
});
