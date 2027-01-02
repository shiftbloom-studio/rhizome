// SPDX-License-Identifier: MIT
// A note or atom with an end date of its own that is replaced, merged or brought back: questions about a
// past day never get it beside its replacement, and its own end date is not lost.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DreamPlan } from "../src/dreaming";
import { MemoryObject, type NoteInput } from "../src/memory-object";
import { MIGRATIONS } from "../src/schema";
import { DEFAULT_GRANTS, type Client } from "../src/scopes";
import { fakeEnv, fakeState } from "./support/fake-do";

const day = (s: string) => Date.parse(`${s}T00:00:00Z`);
let now = day("2027-01-01");
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

const client: Client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants: DEFAULT_GRANTS };
const scope = "project:atlas";
const MARCH = "The release of atlas is planned for March.";
const MAY = "The release of atlas is planned for May.";
const END = day("2027-02-01");

let db: ReturnType<typeof fakeState>["db"];
let mo: MemoryObject;

const row = (id: string) => ({ ...db.prepare("SELECT status, superseded_by, valid_to, own_end FROM items WHERE id = ?").get(id) });
const write = async (content: string, more: Partial<NoteInput> = {}) => (await mo.addNote(client, { scope, content, kind: "decision", trust: "user_explicit", ...more })).id;
const replaces = (older: string, relation: "update" | "same" = "update") => ({ sorting: { relation, older, entities: [], record: null } });
const then = async (asOf: string) => (await mo.recall(client, { query: "When is the release of atlas planned?", scopes: [scope], asOf: day(asOf) })).items.map((i) => i.content);

beforeEach(() => {
  now = day("2027-01-01");
  const s = fakeState();
  db = s.db;
  const fake = fakeEnv(() => JSON.stringify({ facts: [], entities: [] }));
  mo = new MemoryObject(s.state as never, { ...fake.env, EXTRACTION: "off", DREAMING: "off", RECORDS: "off", ATOMS: "on" } as never);
});

/** March holds until the end of January and is replaced by May on 5 January. */
async function replaced() {
  const march = await write(MARCH, { validTo: END });
  now = day("2027-01-05");
  const may = await write(MAY, replaces(march));
  return { march, may };
}

describe("a note with an end date of its own", () => {
  it("ends where its replacement starts, so a past day has one answer", async () => {
    const { march, may } = await replaced();
    expect(row(march)).toEqual({ status: "superseded", superseded_by: may, valid_to: day("2027-01-05"), own_end: END });
    expect(await then("2027-01-03")).toEqual([MARCH]);
    expect(await then("2027-01-15")).toEqual([MAY]);
  });

  it("gives way to a replacement that has an end date too, which counts from the day it was saved", async () => {
    const march = await write(MARCH, { validTo: END });
    now = day("2027-01-05");
    const may = await write(MAY, { validTo: day("2027-04-01"), ...replaces(march) });
    expect(row(march)).toEqual({ status: "superseded", superseded_by: may, valid_to: day("2027-01-05"), own_end: END });
    expect(await then("2027-01-03")).toEqual([MARCH]);
    expect(await then("2027-01-15")).toEqual([MAY]);
    expect(await then("2026-12-15")).toEqual([]);
  });

  it("keeps an end that came before the replacement", async () => {
    const march = await write(MARCH, { validTo: END });
    now = day("2027-02-10");
    await write(MAY, replaces(march));
    expect(row(march)).toMatchObject({ status: "superseded", valid_to: END });
    expect(await then("2027-01-15")).toEqual([MARCH]);
    expect(await then("2027-02-05")).toEqual([]);
  });

  it("has its own end again when the replacement is forgotten or the person confirms it", async () => {
    const a = await replaced();
    await mo.forget(client, a.may);
    expect(row(a.march)).toEqual({ status: "active", superseded_by: null, valid_to: END, own_end: null });
    const may = await write(MAY, replaces(a.march));
    expect(row(a.march)).toMatchObject({ superseded_by: may, own_end: END });
    await mo.confirm(client, a.march);
    expect(row(a.march)).toEqual({ status: "active", superseded_by: null, valid_to: END, own_end: null });
  });

  it("keeps it over two replacements that are forgotten one after the other", async () => {
    const { march, may } = await replaced();
    now = day("2027-01-10");
    const june = await write("The release of atlas is planned for June.", replaces(may));
    await mo.forget(client, may);
    expect(row(march)).toMatchObject({ status: "superseded", superseded_by: june, own_end: END });
    await mo.forget(client, june);
    expect(row(march)).toEqual({ status: "active", superseded_by: null, valid_to: END, own_end: null });
  });

  it("stays out of a past day as a merged duplicate, and has its end again when the merge is undone", async () => {
    const kept = await write(MARCH);
    const twin = await write("The release of atlas is planned for March now.", { validTo: END });
    const plan: DreamPlan = { merge: [{ keep: kept, drop: [twin] }], supersede: [], rewrite: [], kind: [], rollups: [], rejected: [], ask: [] };
    (mo.dreaming as unknown as { applyDream(p: DreamPlan, group: string[], scope: string, model: string, now: number): unknown }).applyDream(plan, [kept, twin], scope, "m", now);
    expect(row(twin)).toEqual({ status: "superseded", superseded_by: kept, valid_to: null, own_end: END });
    expect(await then("2027-01-15")).toEqual([MARCH]);
    const { seq } = db.prepare("SELECT seq FROM dream_changes WHERE action = 'merge'").get() as { seq: number };
    expect(await mo.undoDream(client, seq)).toEqual({ undone: true });
    expect(row(twin)).toEqual({ status: "active", superseded_by: null, valid_to: END, own_end: null });
  });

  it("has its end again when dreaming replaced it and that is undone", async () => {
    const march = await write(MARCH, { validTo: END });
    now = day("2027-01-05");
    const may = await write(MAY);
    const plan: DreamPlan = { merge: [], supersede: [{ old: march, new: may }], rewrite: [], kind: [], rollups: [], rejected: [], ask: [] };
    (mo.dreaming as unknown as { applyDream(p: DreamPlan, group: string[], scope: string, model: string, now: number): unknown }).applyDream(plan, [march, may], scope, "m", now);
    expect(row(march)).toMatchObject({ status: "superseded", valid_to: day("2027-01-05"), own_end: END });
    const { seq } = db.prepare("SELECT seq FROM dream_changes WHERE action = 'supersede'").get() as { seq: number };
    expect(await mo.undoDream(client, seq)).toEqual({ undone: true });
    expect(row(march)).toEqual({ status: "active", superseded_by: null, valid_to: END, own_end: null });
  });
});

describe("an atom with an end date of its own", () => {
  const likes = (valence: number, time: Record<string, unknown> = {}) => ({
    scope: "profile", claim: valence > 0 ? "The user likes tabs." : "The user no longer likes tabs.", mode: "preference", said_by_user: true,
    frame: { subject: "user", predicate: "likes", object: "tabs" }, valence, time,
  });
  const atom = (id: string) => ({ ...db.prepare("SELECT state, valid_to, own_end FROM atoms WHERE id = ?").get(id) });

  it("ends where the opposite starts, and has its own end again when that is forgotten", async () => {
    const write = async (a: unknown) => {
      const res = await mo.recordAtoms(client, { atoms: [a] } as never);
      if (!("atoms" in res)) throw new Error(JSON.stringify(res));
      return (res.atoms as { id: string }[])[0]!.id;
    };
    const old = await write(likes(1, { valid_to: "2027-02-01" }));
    now = day("2027-01-05");
    const next = await write(likes(-1));
    expect(atom(old)).toEqual({ state: "superseded", valid_to: day("2027-01-05"), own_end: END });
    await mo.forget(client, next);
    expect(atom(old)).toEqual({ state: "active", valid_to: END, own_end: null });
  });
});

describe("the migration", () => {
  it("corrects what was replaced before it, and keeps every end date", () => {
    const at = MIGRATIONS.findIndex((m) => m.includes("ADD COLUMN own_end"));
    const s = fakeState();
    for (const m of MIGRATIONS.slice(0, at)) s.state.storage.sql.exec(m);
    const add = (id: string, more: Record<string, string | number | null>) => {
      const r = { id, kind: "note", scope, content: id, trust: "user_explicit", client_id: "c1", agent: "a", provider: "p", t_event: 100, created_at: 100, valid_from: 100, ...more };
      s.db.prepare(`INSERT INTO items (${Object.keys(r).join(", ")}) VALUES (${Object.keys(r).map(() => "?").join(", ")})`).run(...Object.values(r));
    };
    const gone = { status: "superseded", superseded_by: "new", expired_at: 500 };
    add("new", { valid_from: 300 });
    add("open", { valid_to: 900 });
    add("given", { ...gone, valid_to: 300 });
    add("later", { ...gone, valid_to: 900 });
    add("before", { ...gone, valid_to: 200 });
    add("unknown-start", { ...gone, valid_from: null, valid_to: 900 });
    // Its first replacement began at 250 and was forgotten, "new" took its place at 600.
    add("moved", { ...gone, valid_to: 250 });
    add("moved-own", { ...gone, valid_to: 900 });
    // Saved with an end date, so without a start: "dated" replaced "by-dated" at 500.
    add("dated", { t_event: 400, valid_from: null, valid_to: 950 });
    add("by-dated", { ...gone, superseded_by: "dated", valid_to: 500 });
    add("ended-before", { valid_from: null, valid_to: 50 });
    // Saved with an end date, which Confirm lifted, and replaced again: the end is what the replacement gave.
    add("lifted", { ...gone, valid_from: null, valid_to: 300 });
    add("lifted-moved", { ...gone, valid_from: null, valid_to: 500 });
    // The same as a replacement: it has neither date, and "by-undated" ended when it was replaced.
    add("undated", { t_event: 400 });
    s.db.exec("UPDATE items SET valid_from = NULL WHERE id = 'undated'");
    add("by-undated", { ...gone, superseded_by: "undated", valid_to: 500 });
    add("twin", { ...gone, valid_to: 900 });
    add("wrong", { ...gone, valid_to: null });
    add("list", { status: "superseded", expired_at: 500, valid_to: 400 });
    s.db.exec("INSERT INTO links (src, dst, kind, weight, created_at) VALUES ('twin', 'new', 'merged_into', 1, 0), ('new', 'later', 'supersedes', 1, 500), ('new', 'moved', 'supersedes', 1, 600), ('new', 'moved-own', 'supersedes', 1, 600), ('new', 'lifted-moved', 'supersedes', 1, 600)");
    const claim = s.db.prepare(
      `INSERT INTO atoms (id, scope, claim, claim_key, mode, holder, said_by, source_kind, trust, sensitivity, sphere, precision, registry, occurred_at, valid_to, recorded_at, expired_at, state, superseded_by, client_id, agent, provider, producer)
       VALUES (?, 'profile', ?, ?, 'preference', 'user', 'user', 'chat', 'user_explicit', 'general', 'private', 'day', '1', ?, ?, 0, 500, ?, ?, 'c1', 'a', 'p', 'agent')`,
    );
    claim.run("a-new", "n", "n", 300, null, "active", null);
    claim.run("a-given", "o", "o", 100, 300, "superseded", "a-new");
    claim.run("a-later", "o", "o", 100, 900, "superseded", "a-new");
    claim.run("a-twin", "n", "n", 100, 900, "superseded", "a-new");
    s.state.storage.sql.exec(MIGRATIONS[at]!);

    const ends = (table: string) => Object.fromEntries((s.db.prepare(`SELECT id, valid_to, own_end FROM ${table}`).all() as { id: string; valid_to: number | null; own_end: number | null }[]).map((r) => [r.id, [r.valid_to, r.own_end]]));
    expect(ends("items")).toEqual({
      new: [null, null], open: [900, null], given: [300, null], later: [300, 900], before: [200, 200],
      moved: [250, null], "moved-own": [300, 900], dated: [950, null], "by-dated": [400, null], "ended-before": [50, null],
      lifted: [300, null], "lifted-moved": [300, null], undated: [null, null], "by-undated": [400, null],
      "unknown-start": [300, 900], twin: [null, 900], wrong: [null, null], list: [400, null],
    });
    const starts = Object.fromEntries((s.db.prepare("SELECT id, valid_from FROM items").all() as { id: string; valid_from: number | null }[]).map((r) => [r.id, r.valid_from]));
    expect(starts).toMatchObject({ dated: 400, "unknown-start": 100, "ended-before": null, given: 100, lifted: 100, "lifted-moved": 100, undated: 400 });
    expect(ends("atoms")).toEqual({ "a-new": [null, null], "a-given": [300, null], "a-later": [300, 900], "a-twin": [null, 900] });
  });
});
