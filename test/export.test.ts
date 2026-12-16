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
});
