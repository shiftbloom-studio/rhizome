// SPDX-License-Identifier: MIT
// Counts by field cover only claims the reader may read and that still stand, each at its place on the map.
import { describe, expect, it } from "vitest";
import { DEFAULT_GRANTS, type Client } from "../src/scopes";
import { fakeD1 } from "./support/fake-d1";
import { world } from "./support/dreamers";

const agent: Client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants: DEFAULT_GRANTS };
const web: Client = { ...agent, id: "web:u1", agent: "web" };
const SCOPES = ["profile", "project:web", "project:billing"];

function setup(vars: Record<string, string> = {}) {
  const w = world(() => "{}", { ATOMS: "on", EXTRACTION: "off", ...vars });
  w.env.CONTROL_DB = fakeD1().binding;
  const topic = (scope: string, id: string, name: string, n: number) => {
    w.db.prepare("INSERT OR IGNORE INTO entities (id, key, name, type, first_seen, last_seen) VALUES (?, ?, ?, 'tool', 1, 1)").run(id, name.toLowerCase(), name);
    w.db.prepare("INSERT OR REPLACE INTO map_topics (scope, topic, n) VALUES (?, ?, ?)").run(scope, id, n);
  };
  const write = async (project: string, atoms: Record<string, unknown>[]) => {
    const out = await w.mo.recordAtoms(agent, { atoms: atoms.map((a) => ({ mode: "event", ...a })) as never, sessionId: "s", scope: `project:${project}`, project });
    if (!out.ok) throw new Error(JSON.stringify(out.errors));
    return out.atoms.map((a) => a.id);
  };
  return { ...w, topic, write };
}

describe("counts by field", () => {
  it("puts a claim on the topic its fields name, else on none, and lists what is behind a number", async () => {
    const w = setup();
    w.topic("project:web", "e1", "Wrangler", 9);
    w.topic("project:web", "e2", "Login", 3);
    w.topic("project:billing", "e2", "Login", 5);
    const [both, login] = await w.write("web", [
      { claim: "The deploy failed at the login.", outcome: "failure", frame: { subject: "login" }, context: { tool: ["wrangler"] } },
      { claim: "The login failed.", outcome: "failure", frame: { subject: "Login" } },
      { claim: "The release went well.", outcome: "success" },
    ]);
    await w.write("billing", [{ claim: "The invoice run failed at wrangler.", outcome: "failure", context: { tool: ["wrangler"] } }]);
    const out = await w.mo.mapFields(web, SCOPES);
    expect(out.field).toBe("outcome");
    expect(out.values.map((v) => [v.value, v.claims])).toEqual([["failure", 3], ["success", 1]]);
    expect(out.places.map((p) => [p.scope, p.label, p.counts]).sort()).toEqual([
      ["project:billing", "", { failure: 1 }], // Wrangler is a topic of the other project only
      ["project:web", "", { success: 1 }],
      ["project:web", "Login", { failure: 1 }],
      ["project:web", "Wrangler", { failure: 1 }],
    ]);
    expect((await w.mo.mapClaims(web, "project:web", "e2", "outcome", "failure")).claims.map((c) => c.id)).toEqual([login]);
    expect((await w.mo.mapClaims(web, "project:web", "e1", "outcome", "failure")).claims.map((c) => c.id)).toEqual([both]);
  });

  it("puts a claim beside a note where the note stands", async () => {
    const w = setup();
    w.topic("project:web", "e1", "Wrangler", 9);
    w.topic("project:web", "e2", "Login", 3);
    const note = (await w.mo.addNote(web, { content: "We deploy with wrangler.", kind: "decision", scope: "project:web", trust: "user_explicit", origin: "user" } as never)) as { id: string };
    w.db.prepare("UPDATE items SET topic = 'e2' WHERE id = ?").run(note.id);
    expect((await w.mo.mapFields(web, SCOPES, "mode")).places.map((p) => [p.label, p.counts])).toEqual([["Login", { decision: 1 }]]);
  });

  it("neither counts nor lists what the reader may not read, or what no longer stands", async () => {
    const w = setup();
    const [old] = await w.write("web", [{ claim: "The deploy failed.", outcome: "failure" }]);
    await w.write("billing", [{ claim: "SECRET run failed.", outcome: "failure" }]);
    w.db.prepare("UPDATE atoms SET state = 'superseded' WHERE id = ?").run(old!);
    const guest: Client = { ...agent, grants: { read: ["project:web"], write: [] } };
    expect(await w.mo.mapFields(guest, SCOPES)).toMatchObject({ fields: [], values: [], places: [] });
    expect(await w.mo.mapClaims(guest, "project:billing", "~", "outcome", "failure")).toEqual({ claims: [], more: false });
    expect((await w.mo.mapFields(web, SCOPES)).values).toEqual([{ value: "failure", label: "failure", claims: 1 }]);
  });

  it("answers nothing while atoms are off, and never takes a field from outside the registry", async () => {
    const w = setup();
    await w.write("web", [{ claim: "The deploy failed.", outcome: "failure" }]);
    expect((await w.mo.mapFields(web, SCOPES, "x' OR 1=1 --")).field).toBe("outcome");
    expect((await w.mo.mapClaims(web, "project:web", "~", "x' OR 1=1 --", "failure")).claims).toEqual([]);
    w.env.ATOMS = "off";
    expect((await w.mo.mapFields(web, SCOPES)).fields).toEqual([]);
    expect((await w.mo.mapClaims(web, "project:web", "~", "outcome", "failure")).claims).toEqual([]);
  });
});
