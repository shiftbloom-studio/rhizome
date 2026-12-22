// SPDX-License-Identifier: MIT
// A job the platform stops in the middle (over its CPU time) never reaches its own error handling.
// The next start of the object has to count the try, or the job comes first again for ever.
import { describe, expect, it, vi } from "vitest";
import { MemoryObject } from "../src/memory-object";
import type { Client } from "../src/scopes";
import { fakeEnv, fakeState } from "./support/fake-do";

const grants = { read: ["profile", "project:*"], write: ["profile", "project:*"] };
const client: Client = { id: "c1", userId: "u1", name: "Test", agent: "web", provider: "test", grants };

describe("a job that is cut off", () => {
  it("counts as a failed try and lets the jobs behind it run", async () => {
    const { db, state } = fakeState();
    const fake = fakeEnv(() => "{}");
    const start = () => new MemoryObject(state as never, { ...fake.env, DREAMING: "off", RECORDS: "off" } as never);
    const jobs = () => db.prepare("SELECT kind, ref, attempts, not_before, last_error FROM jobs ORDER BY seq").all();
    let mo = start();
    await mo.addNote(client, { scope: "profile", content: "Likes tea" });
    await mo.alarm();
    db.exec("DELETE FROM jobs; INSERT INTO jobs (kind, ref, not_before, created_at) VALUES ('purge', 'first', 0, 0), ('purge', 'second', 0, 0)");

    // The first job starts and never comes back.
    const remove = fake.env.EPISODES.delete;
    const started = new Promise<void>((resolve) => {
      fake.env.EPISODES.delete = () => {
        resolve();
        return new Promise<undefined>(() => {});
      };
    });
    void mo.alarm();
    await started;
    fake.env.EPISODES.delete = remove;

    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mo = start();
    await vi.waitFor(() => expect(jobs()[0]).toMatchObject({ ref: "first", attempts: 1, last_error: "stopped before it was done" }));
    log.mockRestore();
    expect(Number(jobs()[0]!.not_before)).toBeGreaterThan(Date.now());
    await mo.alarm();
    expect(jobs().map((j) => j.ref)).toEqual(["first"]);
    // A start after work that ended on its own counts nothing.
    start();
    expect(jobs()[0]).toMatchObject({ attempts: 1 });
  });
});
