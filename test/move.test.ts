// SPDX-License-Identifier: MIT
// Moving a note out of a project: whoever reads only the project finds nothing of it, by any way of
// reading, and taking the move back restores the project.
import { beforeEach, describe, expect, it } from "vitest";
import { MemoryObject } from "../src/memory-object";
import type { Client } from "../src/scopes";
import { fakeEnv, fakeState } from "./support/fake-do";

const me: Client = { id: "web:u1", userId: "u1", name: "explorer", agent: "web", provider: "rhizome", grants: { read: ["profile", "project:*", "agent:*"], write: ["profile", "project:*", "agent:*"] } };
const colleague: Client = { id: "c2", userId: "u1", name: "colleague", agent: "codex", provider: "openai", grants: { read: ["project:shop"], write: ["project:shop"] } };
const SHOP = "project:shop";
const SECRET = "I am leaving for Zanzibar in the spring.";

let mo: MemoryObject;
let db: ReturnType<typeof fakeState>["db"];

beforeEach(async () => {
  const s = fakeState();
  db = s.db;
  mo = new MemoryObject(s.state as never, { ...fakeEnv(() => { throw new Error("no model may be called"); }).env, MODELS: "off" } as never);
  await mo.provision("u1");
});

type Inner = {
  supersede(a: string, b: string, now: number): void;
  merge(a: string, b: string, now: number): void;
  link(a: string, b: string, kind: string, weight: number, now: number): void;
  applyDream(plan: unknown, group: string[], scope: string, model: string, now: number): unknown;
};
const inner = () => mo as unknown as Inner;
const add = async (content: string, over: Record<string, unknown> = {}) => (await mo.addNote(me, { scope: SHOP, content, kind: "fact", trust: "user_explicit", ...over } as never)).id;
const row = (id: string) => db.prepare("SELECT scope, status FROM items WHERE id = ?").get(id) as { scope: string; status: string } | undefined;
const now = Date.now();

/** Everything the colleague gets, whichever way they read. */
async function seen(): Promise<string> {
  const ids = (db.prepare("SELECT id FROM items UNION SELECT id FROM episodes UNION SELECT id FROM entities").all() as { id: string }[]).map((r) => r.id);
  const out: unknown[] = [mo.dreams(colleague), mo.map(colleague, [SHOP]), mo.graph(colleague, [SHOP]), mo.listBlocks(colleague, [SHOP]), mo.listEpisodes(colleague, [SHOP]), mo.context(colleague, [SHOP] as never)];
  for (const q of [SECRET, "Zanzibar", "leaving spring"]) out.push(await mo.recall(colleague, { query: q, scopes: [SHOP], limit: 20 }));
  for (const id of ids) out.push(await mo.detail(colleague, id), await mo.getEpisode(colleague, id));
  // The map from cells, today and on a past day, with every note an opened topic or building lists.
  out.push(mo.mapDistrict(colleague, SHOP), mo.mapNodes(colleague, [SHOP], ids));
  for (const at of [{}, ...(["known", "true"] as const).map((clock) => ({ asOf: { at: Date.now() + 1, clock } }))]) {
    const map = mo.map(colleague, [SHOP], at);
    out.push(map);
    for (const c of map.cells) out.push(mo.mapNotes(colleague, [SHOP], c.id, undefined, 100, at));
  }
  for (const section of ["conversations", "atoms", "links", "dreams", "ledger"] as const) out.push(await mo.exportSection(colleague, section));
  // And what is stored under the project, for readers that come later.
  for (const t of ["items", "episodes", "blocks", "block_versions", "dream_changes", "atoms", "loops"]) out.push(db.prepare(`SELECT * FROM ${t} WHERE scope = ?`).all(SHOP));
  return JSON.stringify(out);
}
/** Where the moved note still shows, with what stands around it. */
const leaks = async () => [...(await seen()).matchAll(/.{0,60}Zanzibar.{0,20}/gi)].map((m) => m[0]);

async function project() {
  const talk = await mo.addEpisode(me, { scope: SHOP, messages: [{ role: "user", content: `By the way: ${SECRET} And the shop needs a new till.` }] } as never);
  const other = await mo.addEpisode(me, { scope: SHOP, messages: [{ role: "user", content: "The shop opens at nine." }] } as never);
  const old = await add("I may go to Zanzibar next year.");
  const note = await add(SECRET);
  const twin = await add(SECRET);
  const till = await add("The shop needs a new till.");
  const hours = await add("The shop opens at nine.");
  inner().supersede(old, note, now);
  inner().merge(note, twin, now);
  inner().link(note, talk.id, "derived_from", 1, now);
  inner().link(till, talk.id, "derived_from", 1, now);
  inner().link(hours, other.id, "derived_from", 1, now);
  inner().link(note, till, "similar", 0.6, now);
  const decision = await add("We hire a stand-in.", { kind: "decision", reasons: [note] });
  inner().applyDream(
    { merge: [], supersede: [], rewrite: [], kind: [], ask: [], rejected: [], rollups: [{ members: [note, till], replaces: [], content: "Plans: Zanzibar, a new till.", why: "Zanzibar and the till", t: now }] },
    [note, till], SHOP, "test-model", now,
  );
  db.prepare("INSERT INTO blocks (scope, label, value, char_limit, version, updated_at, updated_by) VALUES (?, 'summary', 'Off to Zanzibar.', 1500, 1, 0, 'system:reflection')").run(SHOP);
  db.prepare("INSERT INTO dream_changes (at, action, note, other, scope, reason, refs, state) VALUES (1, 'supersede', ?, ?, ?, 'both name Zanzibar', ?, 'asked')").run(note, till, SHOP, JSON.stringify([note, till]));
  db.prepare("INSERT INTO entities (id, key, name, type, mentions, first_seen, last_seen) VALUES ('e1', 'zanzibar', 'Zanzibar', 'concept', 1, 0, 0)").run();
  db.prepare("INSERT INTO mentions (ref, entity_id) VALUES (?, 'e1')").run(note);
  db.prepare("UPDATE map_cells SET top = '[\"Zanzibar\"]' WHERE scope = ? AND level >= 1").run(SHOP);
  db.prepare(
    `INSERT INTO atoms (id, scope, claim, claim_key, mode, holder, said_by, source_kind, trust, sensitivity, sphere, occurred_at, precision, recorded_at, client_id, agent, provider, producer, registry)
     VALUES ('atom_1', ?, ?, 'k', 'fact', 'user', 'user', 'chat', 'user_explicit', 'normal', 'personal', 0, 'day', 0, 'c', 'a', 'p', 'agent', 'v1')`,
  ).run(SHOP, SECRET);
  return { talk: talk.id, other: other.id, old, note, twin, till, hours, decision };
}

describe("moving a note to the profile", () => {
  it("leaves nothing of it for a reader of the project, and everything for the person", async () => {
    const p = await project();
    expect((await leaks()).length).toBeGreaterThan(10);
    expect(mo.previewMove(me, p.note)).toMatchObject({ from: SHOP, notes: 3, conversations: 1, others: 1, summaries: 1 });

    const res = await mo.moveToProfile(me, p.note);
    expect(res).toMatchObject({ from: SHOP, to: "profile", notes: 3, conversations: 1 });
    expect(await leaks()).toEqual([]);

    // A past day counts it in the profile and no longer in the project.
    const on = (scope: string) => mo.map(me, [scope], { asOf: { at: Date.now() + 1, clock: "known" } }).cells.find((c) => c.level === "scope")?.notes;
    expect([on(SHOP), on("profile")]).toEqual([3, 1]);
    for (const id of [p.note, p.old, p.twin]) expect(row(id)?.scope).toBe("profile");
    for (const id of [p.till, p.hours, p.decision]) expect(row(id)).toEqual({ scope: SHOP, status: "active" });
    // The conversation is the person's alone: not in the project, and not in the profile every agent reads.
    expect(db.prepare("SELECT DISTINCT scope FROM items WHERE episode_id = ?").all(p.talk)).toEqual([{ scope: "agent:web" }]);
    expect(JSON.stringify(await mo.getEpisode(me, p.talk))).toContain("Zanzibar");
    expect(JSON.stringify(mo.listEpisodes(colleague, [SHOP]))).toContain(p.other);
    // The decision still rests on it for whoever may read both.
    expect(JSON.stringify(await mo.detail(me, p.decision))).toContain(p.note);

    const log = db.prepare("SELECT detail FROM audit WHERE action = 'note.move'").all() as { detail: string }[];
    expect(log).toHaveLength(1);
    expect(log[0]!.detail).not.toContain("Zanzibar");
    expect(await mo.chainVerify(me)).toMatchObject({ ok: true });
  });

  it("can be taken back, and a conversation returns only with the last note that needs it out", async () => {
    const p = await project();
    const first = (await mo.moveToProfile(me, p.note)) as { change: number };
    const second = (await mo.moveToProfile(me, p.till)) as { change: number };
    expect(mo.dreams(me).find((c) => c.seq === first.change)).toMatchObject({ action: "move", can_undo: true, before: SECRET, move: { from: SHOP, conversations: 1 } });

    expect(await mo.undoDream(me, second.change)).toEqual({ undone: true });
    expect(row(p.till)?.scope).toBe(SHOP);
    expect(await leaks()).toEqual([]);

    expect(await mo.undoDream(me, first.change)).toEqual({ undone: true });
    for (const id of [p.note, p.old, p.twin]) expect(row(id)?.scope).toBe(SHOP);
    expect(db.prepare("SELECT scope FROM episodes WHERE id = ?").get(p.talk)).toEqual({ scope: SHOP });
    expect(db.prepare("SELECT scope FROM atoms WHERE id = 'atom_1'").get()).toEqual({ scope: SHOP });
    expect(await mo.undoDream(me, first.change)).toMatchObject({ undone: false });
    expect(await mo.chainVerify(me)).toMatchObject({ ok: true });
  });

  it("cannot be taken back once the note has a newer version, and refuses who may not write both", async () => {
    const note = await add(SECRET);
    await expect(mo.moveToProfile(colleague, note)).rejects.toThrow(/no write access/);
    const { change } = (await mo.moveToProfile(me, note)) as { change: number };
    const newer = await add("I stay after all.", { scope: "profile" });
    inner().supersede(note, newer, now);
    expect(await mo.undoDream(me, change)).toMatchObject({ undone: false });
    expect(await mo.moveToProfile(me, note)).toMatchObject({ why: expect.stringContaining("project") });
  });

  it("leaves in the project what a colleague wrote, also under newer words of the person", async () => {
    const theirs = await add("The till is counted twice a day.", { author: { id: "u2", name: "Anna" } });
    const mine = await add("The till is counted once a day.");
    const wrote = { why: expect.stringContaining("who wrote") };
    expect(await mo.previewMove(me, theirs)).toMatchObject(wrote);
    expect(await mo.moveToProfile(me, theirs)).toMatchObject(wrote);
    inner().supersede(theirs, mine, now);
    expect(await mo.moveToProfile(me, mine)).toMatchObject(wrote);
    for (const id of [theirs, mine]) expect(row(id)?.scope).toBe(SHOP);
  });

  it("writes no change of dreaming that was thought up before the note left", async () => {
    const p = await project();
    await mo.moveToProfile(me, p.note);
    inner().applyDream(
      { merge: [], supersede: [], rewrite: [], kind: [], ask: [], rejected: [], rollups: [{ members: [p.note, p.till], replaces: [], content: "Zanzibar and a till.", t: now }] },
      [p.note, p.till], SHOP, "test-model", now,
    );
    expect(await leaks()).toEqual([]);
  });
});
