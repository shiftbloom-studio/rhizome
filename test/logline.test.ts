// SPDX-License-Identifier: LicenseRef-Proprietary
// Text from outside (an error's message, an answer of stem, a value from the directory) is one line, and
// not too long, before it goes into a log: a line break in it would forge a log line.
import { describe, expect, it, vi } from "vitest";
import { oneLine } from "../src/logline";
import { reconcile } from "../src/people";
import { fakeD1 } from "./support/fake-d1";
import { fakeStem, memoryNamespace, stemEnv } from "./support/fake-stem";

describe("oneLine", () => {
  it("turns line breaks and other control characters into a space", () => {
    expect(oneLine("stem said\nreconcile: 99 created\r\n\tdone\u2028\u0000")).toBe("stem said reconcile: 99 created done");
  });

  it("takes an error's message, any other value as text, and caps the length", () => {
    expect(oneLine(new Error("a\nb"))).toBe("a b");
    expect(oneLine(42)).toBe("42");
    expect(oneLine("x".repeat(600))).toBe(`${"x".repeat(499)}…`);
  });
});

describe("the reconcile log", () => {
  it("writes an error that stem answered with a line break as one line", async () => {
    const d1 = fakeD1();
    const stem = fakeStem();
    stem.orgs = [{ id: "org-1", name: "Studio", app: "rhizome" }, { id: "org-2", name: "Second", app: "rhizome" }];
    const env: Record<string, unknown> = { ...stemEnv(stem), CONTROL_DB: d1.binding };
    env.MEMORY = memoryNamespace(() => env);
    stem.addMember("org-1", { id: "sub-ada", email: "ada@example.com", name: "Ada", email_verified: true });
    await reconcile(env as never);
    stem.removeMember("org-1", "sub-ada");
    const listMembers = stem.listMembers.bind(stem);
    stem.listMembers = async (orgId, page) => (orgId === "org-2" ? Promise.reject(new Error("bad gateway\nreconcile: 99 created")) : listMembers(orgId, page));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const report = await reconcile(env as never);
      expect(report.heldBack).toContain("bad gateway");
      const lines = logged.mock.calls.map((args) => args.map(String).join(" "));
      expect(lines.some((l) => l.includes("bad gateway"))).toBe(true);
      for (const l of lines) expect(l).not.toMatch(/[\r\n]/);
    } finally {
      logged.mockRestore();
    }
  });
});
