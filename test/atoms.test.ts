// SPDX-License-Identifier: MIT
// Atoms: how an override is laid over the field registry, what an atom is checked for, and the
// atom store's migration on a memory that exists already.
import { describe, expect, it, vi } from "vitest";
import { activeFields, DEFAULT_REGISTRY, effectiveRegistry, loadRegistry, parseWhen, registryVersion, validateAtom, type NormalAtom } from "../src/atoms";
import { MemoryObject } from "../src/memory-object";
import { MIGRATIONS } from "../src/schema";
import { DEFAULT_GRANTS, type Client } from "../src/scopes";
import { fakeEnv, fakeState } from "./support/fake-do";

const client: Client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants: DEFAULT_GRANTS };
const registry = effectiveRegistry(DEFAULT_REGISTRY);

const EXAMPLE = {
  v: 1,
  ref: "a3",
  claim: "Deploying rhizome from the laptop failed because the wrangler login had expired.",
  mode: "event",
  holder: "user",
  source_kind: "witnessed",
  sensitivity: "general",
  sphere: "work",
  frame: { subject: "rhizome deploy", predicate: "failed", object: "expired wrangler login" },
  valence: -1,
  intensity: "medium",
  certainty: "sure",
  status: "done",
  outcome: "failure",
  time: { occurred_at: "2026-12-16T21:40Z", valid_from: null, valid_to: null, precision: "minute" },
  context: { machine: "laptop", agent: "claude-code", project: "rhizome", repo: "example/rhizome", tool: "wrangler", people: [] },
  artefacts: [{ type: "commit", id: "abc1234" }],
  topics: ["deployment", "Deployment", "authentication"],
  salience: "medium",
  links: [{ to: "a1", rel: "because" }],
};

function good(raw: unknown, reg = registry): NormalAtom {
  const r = validateAtom(raw, reg);
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.atom;
}
const errors = (raw: unknown, reg = registry) => {
  const r = validateAtom(raw, reg);
  return r.ok ? [] : r.errors.map((e) => e.field);
};

describe("field registry", () => {
  it("adds fields and values, retires, renames and switches packs", () => {
    const r = effectiveRegistry(DEFAULT_REGISTRY, {
      packs: { governance: true },
      fields: [
        { key: "sphere", values: [{ key: "club", description: "The sports club." }, { key: "finance", retired: true }, { key: "personal", aliases: ["private life"] }] },
        { key: "client_name", type: "entity", description: "The client it is about.", join: true },
        { key: "salience", retired: true },
      ],
    });
    const base = { claim: "Dues are paid.", mode: "fact" };
    expect(good({ ...base, sphere: "club" }, r).core.sphere).toBe("club");
    expect(good({ ...base, sphere: "Private Life" }, r).core.sphere).toBe("personal");
    // Retired: no longer offered, still valid.
    expect(good({ ...base, sphere: "finance", salience: "low" }, r).core.sphere).toBe("finance");
    expect(activeFields(r).map((f) => f.key)).not.toContain("salience");
    expect(good({ ...base, client_name: "Acme", pii: "none" }, r).values.map((v) => v.field)).toEqual(["client_name", "pii"]);
    expect(errors({ ...base, pii: "none" })).toEqual(["pii"]);
    // The shipped default is untouched.
    expect(errors({ ...base, sphere: "club" })).toEqual(["sphere"]);
  });

  it("keeps the core and refuses what would break stored atoms", () => {
    const bad = (override: unknown) => expect(() => effectiveRegistry(DEFAULT_REGISTRY, override)).toThrow();
    bad({ fields: [{ key: "claim", retired: true }] });
    bad({ fields: [{ key: "valence", type: "text" }] });
    bad({ fields: [{ key: "frame", type: "text", description: "x" }] });
    bad({ fields: [{ key: "sphere", values: [{ key: "club" }] }] });
    bad({ fields: [{ key: "sphere", values: [{ key: "health", aliases: ["Work"] }] }] });
    bad({ fields: [{ key: "mood", type: "enum", description: "x", values: [] }] });
    bad({ packs: { core: false } });
    bad({ remove: ["claim"] });
    bad([]);
  });

  it("takes the control database over the variable, and the default when neither can be read", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const env = (row: string | null | Error, fields?: string) => ({
      ATOM_FIELDS: fields,
      CONTROL_DB: { prepare: () => ({ bind: () => ({ first: async () => { if (row instanceof Error) throw row; return row === null ? null : { value: row }; } }) }) } as never,
    });
    const on = async (e: ReturnType<typeof env>) => (await loadRegistry(e)).registry.packs;
    const variable = '{"packs":{"feelings":true}}';
    expect(await on(env('{"packs":{"incidents":true}}', variable))).toMatchObject({ incidents: true, feelings: false });
    expect(await on(env(null, variable))).toMatchObject({ feelings: true });
    expect(await on(env(new Error("no such table: settings"), variable))).toMatchObject({ feelings: true });
    expect((await loadRegistry(env(null, "{not json"))).version).toBe(await registryVersion(registry));
    log.mockRestore();
  });
});

describe("validateAtom", () => {
  it("normalises an atom", () => {
    const a = good(EXAMPLE);
    expect(a.core).toEqual({
      claim: EXAMPLE.claim, mode: "event", holder: "user", said_by: "agent", source_kind: "witnessed", sensitivity: "general", sphere: "work",
      occurred_at: Date.UTC(2026, 11, 16, 21, 40), valid_from: null, valid_to: null, precision: "minute", machine: "laptop", agent: "claude-code",
    });
    expect(a.values).toContainEqual({ field: "subject", pos: 0, kind: "name", vocab: "entity", text: "rhizome deploy" });
    expect(a.values).toContainEqual({ field: "valence", pos: 0, kind: "number", num: -1 });
    expect(a.values).toContainEqual({ field: "artefacts", pos: 0, kind: "text", vocab: "value:artefacts", type: "commit", text: "abc1234" });
    expect(a.values.filter((v) => v.field === "topics")).toHaveLength(2);
    expect(a.links).toEqual([{ to: "a1", rel: "because" }]);
  });

  it("fills defaults that claim nothing extra", () => {
    const a = good({ claim: "  The build   is slow. ", mode: "opinion", said_by_user: true });
    expect(a.core).toMatchObject({ claim: "The build is slow.", holder: "user", source_kind: "told", sensitivity: "general", occurred_at: null, precision: null });
    expect(good({ claim: "x", mode: "fact" }).core).toMatchObject({ holder: "agent", said_by: "agent", source_kind: "inferred" });
  });

  it("names every field that is wrong", () => {
    expect(errors({})).toEqual(["claim", "mode"]);
    expect(errors({ claim: "x", mode: "insight" })).toEqual(["mode"]);
    expect(errors({ claim: "x", mode: "fact", valence: 3, subject: "y", mood: 1, time: { occurred_at: "2026-02-30" }, frame: { predicate: "is" } })).toEqual([
      "subject", "mood", "valence", "time.occurred_at", "frame.subject",
    ]);
    expect(errors({ claim: "x", mode: "fact", constructor: "y", frame: "z", links: [{ to: "a", rel: "owns" }] })).toEqual(["constructor", "frame", "links"]);
    expect(errors(null)).toEqual([""]);
  });

  it("reads dates with their precision", () => {
    expect(parseWhen("2026")).toEqual({ at: Date.UTC(2026, 0, 1), precision: "year" });
    expect(parseWhen("2026-12-16")).toEqual({ at: Date.UTC(2026, 11, 16), precision: "day" });
    expect(parseWhen("2026-12-16T21:40+01:30")).toEqual({ at: Date.UTC(2026, 11, 16, 20, 10), precision: "minute" });
    for (const s of ["16.12.2026", "2026-13", "2026-12-16T24:00", "2026-12-16T21:40+99:99", "", 5]) expect(parseWhen(s)).toBeNull();
  });
});

describe("atom store migration", () => {
  it("runs on an existing memory, changes nothing there, and takes an atom's rows along when it is deleted", async () => {
    const at = MIGRATIONS.findIndex((m) => m.includes("CREATE TABLE atoms ("));
    const { db, state } = fakeState();
    for (const m of MIGRATIONS.slice(0, at)) db.exec(m);
    db.exec(`INSERT INTO meta (key, value) VALUES ('schema_version', '${at}')`);
    db.exec("INSERT INTO items (id, kind, scope, content, trust, client_id, agent, provider, t_event, created_at) VALUES ('n1', 'note', 'profile', 'Likes tea.', 'user_explicit', 'c1', 'a', 'p', 1, 1)");
    const before = db.prepare("SELECT * FROM items").all();

    const mo = new MemoryObject(state as never, { ...fakeEnv(() => "").env, ATOMS: "off" } as never);
    expect(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({ value: String(MIGRATIONS.length) });
    // Later migrations may add columns; what the note held stays as it was.
    expect(db.prepare("SELECT * FROM items").all()).toEqual(before.map((r) => expect.objectContaining(r)));
    await mo.addNote(client, { scope: "profile", content: "Likes coffee." });

    db.exec(`INSERT INTO atoms (id, scope, claim, claim_key, mode, holder, said_by, source_kind, trust, sensitivity, sphere, occurred_at, precision, recorded_at, client_id, agent, provider, producer, registry)
             VALUES ('atom_1', 'profile', 'Likes oolong.', 'k', 'preference', 'user', 'user', 'told', 'user_explicit', 'general', 'personal', 1, 'day', 1, 'c1', 'a', 'p', 'agent', 'r')`);
    db.exec("INSERT INTO atom_values (atom_id, field, pos, num) VALUES ('atom_1', 'valence', 0, 2)");
    db.exec("INSERT INTO atom_links (src, dst, rel, set_by, created_at) VALUES ('atom_1', 'n1', 'source', 'agent', 1), ('atom_2', 'atom_1', 'because', 'agent', 1)");
    db.exec("INSERT INTO atom_vectors (atom_id, model, claim) VALUES ('atom_1', 'm', x'01')");
    db.exec("INSERT INTO core_flips (core_id, at, to_pole, cause, atom_id) VALUES ('k', 1, '+', 'atom', 'atom_1')");
    const found = () => db.prepare("SELECT rowid FROM atoms_fts WHERE atoms_fts MATCH 'oolong'").all().length;
    expect(found()).toBe(1);
    db.exec("DELETE FROM atoms WHERE id = 'atom_1'");
    expect(found()).toBe(0);
    for (const t of ["atom_values", "atom_links", "atom_vectors", "core_flips"]) expect(db.prepare(`SELECT * FROM ${t}`).all()).toEqual([]);
  });
});
