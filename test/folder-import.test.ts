// SPDX-License-Identifier: MIT
// Bringing a folder in from the explorer: dated notes that name their file, the same folder again
// adds nothing, one journal row per import, and "Take back" deletes what it added and nothing else.
import { describe, expect, it } from "vitest";
import { parseFolderFile } from "../src/importers";
import { MemoryObject } from "../src/memory-object";
import type { Client } from "../src/scopes";
import { fakeEnv, fakeState } from "./support/fake-do";

const web: Client = { id: "web:u1", userId: "u1", name: "explorer", agent: "web", provider: "rhizome", grants: { read: ["profile", "project:*", "agent:*"], write: ["profile", "project:*", "agent:*"] } };

describe("parseFolderFile", () => {
  it("dates a file by its front matter, then its name, then its modified time, and names the file", () => {
    const now = Date.UTC(2026, 11, 17);
    const front = parseFolderFile("plans/q1.md", "---\ntitle: Q1\ndate: 2025-03-04\n---\n# Q1\n\nShip the importer first.", undefined, now);
    expect(front).toEqual({ date: Date.UTC(2025, 2, 4), notes: ["[plans/q1.md] Ship the importer first."] });
    expect(parseFolderFile("log/2024-11-02 standup.txt", "We moved the deploy to Friday.", 1, now).date).toBe(Date.UTC(2024, 10, 2));
    expect(parseFolderFile("a.md", "Some text worth keeping.", 1_700_000_000_000, now).date).toBe(1_700_000_000_000);
    // A date after today does not count.
    expect(parseFolderFile("a.md", "---\ndate: 2099-01-01\n---\nSome text worth keeping.", undefined, now).date).toBeNull();
  });
});

describe("folder import", () => {
  it("adds nothing the second time and takes the whole import back, across pages", async () => {
    const s = fakeState();
    const mo = new MemoryObject(s.state as never, fakeEnv(() => "{}").env as never);
    await mo.addNote(web, { scope: "project:notes", content: "A note the person wrote by hand." });
    const scope = "project:notes";
    const files = Array.from({ length: 120 }, (_, i) => ({ path: `day-${i}.md`, content: `# Day ${i}\n\nThe build on day ${i} was green.\n\n- Talked to the team about day ${i}.`, modified: Date.UTC(2026, 0, 1) + i * 86_400_000 }));

    // Two pages, like the explorer sends a large folder: one journal row for both.
    const first = await mo.importFiles(web, { scope, name: "notes", files: files.slice(0, 50) });
    if ("error" in first) throw new Error(first.error);
    expect(first.added).toBe(100);
    const second = await mo.importFiles(web, { scope, name: "notes", files: files.slice(50), change: first.change! });
    if ("error" in second) throw new Error(second.error);
    expect(second.change).toBe(first.change);
    expect(second.added).toBe(140);

    const row = s.db.prepare("SELECT t_event FROM items WHERE content = ?").get("[day-3.md] The build on day 3 was green.") as { t_event: number };
    expect(row.t_event).toBe(Date.UTC(2026, 0, 4));

    // The same folder again adds nothing and opens no journal row.
    const again = await mo.importFiles(web, { scope, name: "notes", files: files.slice(0, 50) });
    expect(again).toMatchObject({ change: null, added: 0 });
    const journal = mo.dreams(web).filter((c) => c.action === "import");
    expect(journal).toHaveLength(1);
    expect(journal[0]).toMatchObject({ import: { name: "notes", files: 120, added: 240 }, can_undo: true });

    expect(await mo.undoDream(web, first.change!)).toEqual({ undone: true });
    const left = s.db.prepare("SELECT content FROM items WHERE kind = 'note' AND scope = ?").all(scope) as { content: string }[];
    expect(left.map((r) => r.content)).toEqual(["A note the person wrote by hand."]);
    expect(await mo.undoDream(web, first.change!)).toEqual({ undone: false, why: "already undone" });
    expect(await mo.importFiles(web, { scope, name: "notes", files: files.slice(0, 1), change: first.change! })).toEqual({ error: "this import was taken back" });

    // Taken back, the folder can come in again.
    const back = await mo.importFiles(web, { scope, name: "notes", files: files.slice(0, 1) });
    expect(back).toMatchObject({ added: 2 });
  });

  it("takes a mailbox as one file of many dated messages that never outrank the person", async () => {
    const s = fakeState();
    const mo = new MemoryObject(s.state as never, fakeEnv(() => "{}").env as never);
    const scope = "project:mail";
    const mail = (n: number) => ({ path: "export 2026-11-30.mbox", content: `---\ndate: ${new Date(Date.UTC(2025, 0, 1 + n, 9)).toISOString()}\n---\n\nMail from Anna, "Report ${n}": The report number ${n} is done.\n` });
    const all = Array.from({ length: 60 }, (_, n) => mail(n));
    const first = await mo.importFiles(web, { scope, name: "mail", files: all.slice(0, 50) });
    if ("error" in first) throw new Error(first.error);
    await mo.importFiles(web, { scope, name: "mail", files: all.slice(50), change: first.change! });
    expect(mo.dreams(web)[0]).toMatchObject({ import: { files: 1, added: 60 } });
    // Its own date, not the one in the name of the mailbox.
    expect(s.db.prepare("SELECT t_event, trust FROM items WHERE content LIKE '%Report 7\"%'").get()).toEqual({ t_event: Date.UTC(2025, 0, 8, 9), trust: "tool" });
    // A later export holds the old messages and a new one, in another order.
    expect(await mo.importFiles(web, { scope, name: "mail", files: [mail(60), ...all.slice(0, 49)] })).toMatchObject({ added: 1 });
    await mo.undoDream(web, first.change!);
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM items WHERE scope = ?").get(scope)).toEqual({ n: 1 });
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE op = 'upsert'").get()).toEqual({ n: 1 });
  });

  it("takes a large mailbox back in steps, and nothing can be added to it in between", async () => {
    const s = fakeState();
    const mo = new MemoryObject(s.state as never, fakeEnv(() => "{}").env as never);
    const scope = "project:mail";
    const page = (p: number) => Array.from({ length: 50 }, (_, n) => ({ path: "all.mbox", content: `\nMail from Anna: The report number ${p * 50 + n} is done.\n`, modified: 1_700_000_000_000 }));
    let change: number | undefined;
    for (let p = 0; p < 12; p++) {
      const res = await mo.importFiles(web, { scope, name: "mail", files: page(p), ...(change ? { change } : {}) });
      if ("error" in res) throw new Error(res.error);
      change = res.change!;
    }
    expect(await mo.undoDream(web, change!)).toEqual({ undone: false, left: 100 });
    expect(mo.dreams(web)[0]).toMatchObject({ can_undo: true });
    expect(await mo.importFiles(web, { scope, name: "mail", files: page(12), change: change! })).toEqual({ error: "this import was taken back" });
    expect(await mo.undoDream(web, change!)).toEqual({ undone: true });
    expect(s.db.prepare("SELECT (SELECT COUNT(*) FROM items) AS items, (SELECT COUNT(*) FROM imported_files) AS files").get()).toEqual({ items: 0, files: 0 });
  });
});
