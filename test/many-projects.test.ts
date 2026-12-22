// SPDX-License-Identifier: MIT
// A person with more projects than one query takes parameters (100) and one Vectorize filter takes bytes (2,048).
// The doubles refuse what Cloudflare refuses.
import { describe, expect, it } from "vitest";
import { MemoryObject } from "../src/memory-object";
import type { Env } from "../src/env";
import type { Client } from "../src/scopes";
import { fakeEnv, fakeState } from "./support/fake-do";

const grants = { read: ["profile", "project:*"], write: ["profile", "project:*"] };
const client = { id: "c1", userId: "u1", name: "Test", agent: "web", provider: "test", grants } as Client;

describe("a memory with 150 projects", () => {
  it("answers every call that reads all of them", async () => {
    const fake = fakeEnv(() => "{}");
    const memory = new MemoryObject(fakeState().state as unknown as DurableObjectState, { ...fake.env, ORDERS: "on" } as unknown as Env);
    const scopes = ["profile", ...Array.from({ length: 150 }, (_, i) => `project:customer-project-${i}`)];
    for (const i of [0, 149]) await memory.addNote(client, { scope: `project:customer-project-${i}`, content: `Project ${i} is built with pnpm` });
    const last = "project:customer-project-149";
    await memory.putBlock(client, { scope: last, label: "stack", value: "pnpm" });
    await memory.addEpisode(client, { scope: last, messages: [{ role: "user", content: "We build it with pnpm because of the workspaces." }] });

    const asked: string[][] = [];
    const query = fake.env.VECTORS.query;
    fake.env.VECTORS.query = async (vector, opts) => {
      asked.push((opts?.filter as { scope: { $in: string[] } }).scope.$in);
      return query(vector, opts);
    };
    const found = await memory.recall(client, { query: "pnpm", scopes });
    expect(found.items.map((i) => i.scope)).toEqual(expect.arrayContaining(["project:customer-project-0", last]));
    expect(asked.length).toBeGreaterThan(1);
    expect(asked.flat()).toEqual(scopes);

    expect(memory.context(client, scopes).text).toContain("Project 149");
    expect(memory.listBlocks(client, scopes)).toHaveLength(1);
    expect(memory.listEpisodes(client, scopes).episodes).toHaveLength(1);
    expect(memory.listOrders(client, scopes).orders).toEqual([]);
    expect(memory.checkToolCall(client, scopes, { tool_name: "Bash", tool_input: {} })).toBeNull();
  });
});
