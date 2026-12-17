// SPDX-License-Identifier: MIT
// The full export: what a person can take with them, and what stays out for a client that may not read it.
import { describe, expect, it } from "vitest";
import { MemoryObject } from "../src/memory-object";
import { DEFAULT_GRANTS, type Client } from "../src/scopes";
import { fakeEnv, fakeState } from "./support/fake-do";

const owner: Client = { id: "web:u1", userId: "u1", name: "explorer", agent: "web", provider: "rhizome", grants: { read: ["profile", "project:*", "agent:*"], write: ["profile", "project:*", "agent:*"] } };
const agent: Client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants: DEFAULT_GRANTS };
const other: Client = { id: "c2", userId: "u1", name: "Cursor", agent: "cursor", provider: "cursor", grants: DEFAULT_GRANTS };

describe("full export", () => {
  it("holds raw conversations, walls, standing orders and the audit log, page by page", async () => {
    const mo = new MemoryObject(fakeState().state as never, { ...fakeEnv(() => JSON.stringify({ facts: [], entities: [] })).env, EXTRACTION: "off", WALLS: "on", STANDING_ORDERS: "on" } as never);
    const a = await mo.addEpisode(agent, { scope: "project:acme", messages: [{ role: "user", content: "The launch is on the 4th." }] });
    const b = await mo.addEpisode(agent, { scope: "agent:claude-code", text: "private scratch of one agent" });
    mo.setWall(owner, "acme", ["project:acme"]);
    mo.addOrder(owner, { scope: "project:acme", rule: { says: "Never force-push.", action: "deny", when: [{ tool: "Bash", command: "git push --force" }] } });

    const first = mo.exportPage(owner);
    expect(first.walls).toEqual([{ name: "acme", scopes: ["project:acme"] }]);
    expect(first.orders?.map((o) => o.says)).toEqual(["Never force-push."]);

    // Raw conversations, one per page here, as they were saved.
    const p1 = await mo.exportSection(owner, "conversations", "", 1);
    const p2 = await mo.exportSection(owner, "conversations", p1.next ?? "", 1);
    const all = [...(p1.conversations ?? []), ...(p2.conversations ?? [])];
    expect(all.map((c) => c.id).sort()).toEqual([a.id, b.id].sort());
    expect(JSON.stringify(all.find((c) => c.id === a.id)?.raw)).toContain("The launch is on the 4th.");
    expect((await mo.exportSection(owner, "conversations", p2.next ?? "", 1)).conversations).toEqual([]);

    // Another agent's private scope stays out of that agent's export.
    const theirs = await mo.exportSection(other, "conversations");
    expect(theirs.conversations?.map((c) => c.id)).toEqual([a.id]);

    const log = await mo.exportSection(owner, "audit");
    const actions = log.audit?.map((r) => r.action) ?? [];
    expect(actions).toEqual(expect.arrayContaining(["episode.add", "wall", "export"]));
    expect((await mo.exportSection(owner, "audit", log.next ?? "")).audit).toEqual([]);
  });

  it("holds links, the dream journal and the ledger, each only where the client may read", async () => {
    const { state, db } = fakeState();
    const mo = new MemoryObject(state as never, { ...fakeEnv(() => JSON.stringify({ facts: [], entities: [] })).env, EXTRACTION: "off" } as never);
    const shared = await mo.addNote(owner, { content: "The launch is on the 4th.", scope: "project:acme" });
    const later = await mo.addNote(owner, { content: "The launch moved to the 6th.", scope: "project:acme" });
    const secret = await mo.addNote(agent, { content: "private scratch", scope: "agent:claude-code" });
    const link = db.prepare("INSERT INTO links (src, dst, kind, weight, created_at) VALUES (?, ?, ?, 1, 0)");
    link.run(later.id, shared.id, "supersedes");
    link.run(secret.id, shared.id, "similar");
    link.run("gone", shared.id, "similar");
    const dream = db.prepare("INSERT INTO dream_changes (at, action, note, other, scope, reason, detail, refs) VALUES (0, 'supersede', ?, ?, ?, 'newer date', '{}', '[]')");
    dream.run(shared.id, later.id, "project:acme");
    dream.run(secret.id, null, "agent:claude-code");
    const given = db.prepare("INSERT INTO deliveries (item_id, client_id, agent, provider, scope, first_at, last_at) VALUES (?, ?, 'claude-code', 'anthropic', ?, 0, 0)");
    given.run(shared.id, "c1", "project:acme");
    given.run(later.id, "c1", "project:acme");
    given.run(secret.id, "c1", "agent:claude-code");

    // Paged one row at a time, the owner gets every row whose ends still exist.
    const all = async (who: Client, section: "links" | "dreams" | "ledger") => {
      const out: unknown[] = [];
      let after = "";
      for (;;) {
        const page = (await mo.exportSection(who, section, after, 1)) as unknown as Record<string, unknown[]> & { next: string | null };
        out.push(...page[section]!);
        if (!page.next) return out as Record<string, unknown>[];
        after = page.next;
      }
    };
    expect((await all(owner, "links")).map((l) => l.kind).sort()).toEqual(["similar", "supersedes"]);
    expect((await all(owner, "dreams")).map((d) => d.note)).toEqual([shared.id, secret.id]);
    expect(await all(owner, "ledger")).toHaveLength(3);

    // Another agent sees nothing from the first agent's private scope.
    expect((await all(other, "links")).map((l) => l.kind)).toEqual(["supersedes"]);
    expect((await all(other, "dreams")).map((d) => d.note)).toEqual([shared.id]);
    expect((await all(other, "ledger")).map((r) => r.item).sort()).toEqual([shared.id, later.id].sort());
  });
});
