// SPDX-License-Identifier: MIT
// The way to a claim shows only what the reader may read, ends, and costs little on a large memory.
import { describe, expect, it } from "vitest";
import { atomPath, PATH_DEPTH, PATH_STEPS } from "../src/atom-path";
import { DEFAULT_GRANTS, type Client } from "../src/scopes";
import { fakeD1 } from "./support/fake-d1";
import { world } from "./support/dreamers";

const agent: Client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants: DEFAULT_GRANTS };
const w = world(() => "{}", { ATOMS: "on", EXTRACTION: "off" });
w.env.CONTROL_DB = fakeD1().binding;
const sql = (w.mo as unknown as { sql: SqlStorage }).sql;
const all = () => true;

const link = (src: string, dst: string, rel: string) => w.db.prepare("INSERT OR IGNORE INTO atom_links (src, dst, rel, set_by, created_at) VALUES (?, ?, ?, 'agent', 1)").run(src, dst, rel);
async function write(claims: string[], project?: string): Promise<string[]> {
  const out = await w.mo.recordAtoms(agent, { atoms: claims.map((claim) => ({ claim, mode: "event" })), sessionId: "s", scope: project ? `project:${project}` : "profile", ...(project ? { project } : {}) });
  if (!out.ok) throw new Error(JSON.stringify(out.errors));
  return out.atoms.map((a) => a.id);
}

describe("the way to a claim", () => {
  it("follows every kind of reason in its direction, over several steps and around a circle", async () => {
    const [expired, failed, decided, late, moved] = (await write(["The login expired.", "The deploy failed.", "We renew logins monthly.", "The release was late.", "The laptop was replaced."])) as [string, string, string, string, string];
    link(failed, expired, "because");
    link(moved, expired, "led_to");
    link(failed, decided, "supports");
    link(late, failed, "blocked_by");
    link(moved, late, "because"); // a circle
    const path = atomPath(sql, [failed], all);
    expect(path.causes.map((s) => [s.id, s.from, s.depth])).toEqual([[expired, failed, 1], [moved, expired, 2], [late, moved, 3]]);
    expect(path.results.map((s) => [s.id, s.rel])).toEqual([[decided, "supports"]]);
    expect(path.more).toBe(false);
  });

  it("does not walk through a scope the reader may not read", async () => {
    const [mine, root] = (await write(["The invoice was wrong.", "The rate had changed."])) as [string, string];
    const [hidden] = (await write(["SECRET cause."], "billing")) as [string];
    link(mine, hidden, "because");
    link(hidden, root, "because");
    expect(atomPath(sql, [mine], (s) => s === "profile")).toEqual({ causes: [], results: [], more: false });
    expect(atomPath(sql, [mine], all).causes.map((s) => s.id)).toEqual([hidden, root]);
  });

  it("stands on the card of a note, without the reasons the note is kept with", async () => {
    const web: Client = { ...agent, id: "web:u1", agent: "web" };
    const add = async (content: string, reasons?: string[]) => (await w.mo.addNote(web, { content, kind: "decision", scope: "profile", trust: "user_explicit", origin: "user", ...(reasons ? { reasons } : {}) } as never)) as { id: string };
    const reason = await add("Invoices were lost twice.");
    const note = await add("Invoices go out by mail.", [reason.id]);
    const beside = (id: string) => String(w.db.prepare("SELECT src FROM atom_links WHERE dst = ? AND rel = 'source'").get(id)!.src);
    const [cause] = (await write(["The post office lost a bag."])) as [string];
    link(beside(reason.id), beside(note.id), "supports");
    link(beside(note.id), cause, "because");
    const card = (await w.mo.detail(web, note.id)) as unknown as { reasons: { id: string }[]; path: { causes: { id: string }[] } };
    expect(card.reasons.map((r) => r.id)).toEqual([reason.id]);
    expect(card.path.causes.map((s) => s.id)).toEqual([cause]);
  });

  it("does not hint at claims the reader may not read, however many there are", async () => {
    const [mine] = (await write(["The plan was dropped."])) as [string];
    for (const h of await write(Array.from({ length: 50 }, (_, i) => `SECRET ${i}.`), "billing")) link(mine, h, "because");
    for (const h of await write(["SECRET 50.", "SECRET 51."], "billing")) link(mine, h, "because");
    expect(atomPath(sql, [mine], (s) => s === "profile")).toEqual({ causes: [], results: [], more: false });
    const [open] = (await write(["The budget was cut."])) as [string]; // later than all the hidden ones
    link(mine, open, "because");
    const path = atomPath(sql, [mine], (s) => s === "profile");
    expect([path.causes.map((s) => s.id), path.more]).toEqual([[open], false]);
  });

  it("says that a claim was replaced when the note beside it was", async () => {
    const web: Client = { ...agent, id: "web:u1", agent: "web" };
    const { id } = (await w.mo.addNote(web, { content: "We ship on Mondays.", kind: "decision", scope: "profile", trust: "user_explicit", origin: "user" } as never)) as { id: string };
    const beside = String(w.db.prepare("SELECT src FROM atom_links WHERE dst = ? AND rel = 'source'").get(id)!.src);
    const [after] = (await write(["The Monday release was busy."])) as [string];
    link(after, beside, "because");
    expect(atomPath(sql, [after], all).causes.map((s) => s.status)).toEqual(["active"]);
    w.db.prepare("UPDATE items SET status = 'superseded' WHERE id = ?").run(id);
    expect(atomPath(sql, [after], all).causes.map((s) => s.status)).toEqual(["superseded"]);
  });

  it("stops after its limits and says that there is more", async () => {
    const chain = await write(Array.from({ length: PATH_DEPTH + 2 }, (_, i) => `Step ${i} happened.`));
    for (let i = 1; i < chain.length; i++) link(chain[i - 1]!, chain[i]!, "because");
    expect(atomPath(sql, [chain[0]!], all)).toMatchObject({ more: true, causes: { length: PATH_DEPTH } });
    const [hub, ...many] = await write(Array.from({ length: PATH_STEPS + 5 }, (_, i) => `Case ${i} happened.`));
    for (const m of many) link(m, hub!, "because");
    expect(atomPath(sql, [hub!], all)).toMatchObject({ more: true, results: { length: PATH_STEPS } });
  });
});
