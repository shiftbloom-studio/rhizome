// SPDX-License-Identifier: MIT
// The Markdown export: nothing is lost to an equal name, no path leaves the folder, and every link finds its one file.
import { unzipSync } from "../web/node_modules/fflate";
import { expect, it } from "vitest";
import { vaultFiles, vaultZip } from "../web/src/vault";

const note = (id: string, content: string, more: Record<string, unknown> = {}) => ({ id, kind: "note", scope: "project:acme", content, noteKind: "fact", trust: "user_explicit", agent: "claude", provider: "anthropic", tEvent: "2026-12-01T10:00:00.000Z", status: "active", episodeId: null, ...more });
const start = "The invoice for the big customer goes out on the first of every month";
const data = {
  exportedAt: "2026-12-22T00:00:00.000Z",
  items: [
    note("n1aaaaaa", `${start}, by mail.`),
    note("n2bbbbbb", `${start.toUpperCase()}, by letter.`),
    note("n3cccccc", "../../etc/passwd [[x]] a|b #c: \u202e \"q\"?"),
    note("n4dddddd", "CON"),
    note("n5eeeeee", "..", { scope: "agent:claude" }),
    note("n6ffffff", "Uses v1.2", { status: "superseded", trust: 'x"\n---\nevil: true', episodeId: "e1" }),
    note("n7gggggg", "Start here"),
    note("n8hhhhhh", "😀".repeat(200)),
    { id: "c1", kind: "chunk", episodeId: "e1", scope: "project:acme", content: "excerpt" },
  ],
  links: [
    { src: "n1aaaaaa", dst: "n2bbbbbb", kind: "contradicts" },
    { src: "n1aaaaaa", dst: "n6ffffff", kind: "supersedes" },
    { src: "n4dddddd", dst: "c1", kind: "similar" },
    { src: "n4dddddd", dst: "gone", kind: "similar" },
  ],
  conversations: [{ id: "e1", scope: "project:acme", agent: "claude", provider: "anthropic", at: "2026-12-01T10:00:00.000Z", raw: { messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }] } }],
  atoms: [{ id: "a1", scope: "profile", claim: "Drinks tea", state: "active", episode: "e1", recordedAt: "2026-12-01T10:00:00.000Z", links: [{ to: "n1aaaaaa", rel: "because" }] },
    // The words of a note: the note's file stands for it, and takes its links.
    { id: "a2", scope: "project:acme", claim: "CON", state: "active", links: [{ to: "a1", rel: "led_to" }] }],
  blocks: [{ scope: "profile", label: "about", value: "A person.", updatedAt: "2026-12-01T10:00:00.000Z" }],
  loops: [{ scope: "project:acme", content: "Call back", closedAt: null, dueAt: null }],
};

it("keeps every note in a file of its own, with safe names", async () => {
  const files = vaultFiles(data);
  // 8 notes, a claim, a conversation, a summary, a to-do list and the start page.
  expect(files.size).toBe(13);
  const names = [...files.keys()].map((p) => p.split("/").at(-1)!.toLowerCase());
  expect(new Set(names).size).toBe(files.size);
  for (const path of files.keys()) {
    for (const part of path.split("/")) {
      expect(part).toMatch(/^[^\\:*?"<>|#^[\]\p{C}]+$/u);
      expect(part).not.toMatch(/^\.|[. ]$|^con(\.|$)/i);
      expect(new TextEncoder().encode(part).length).toBeLessThan(255);
    }
  }
  expect([...files.values()].filter((t) => t.includes("by mail.") || t.includes("by letter."))).toHaveLength(2);
  expect(Object.keys(unzipSync(await vaultZip(data))).sort()).toEqual([...files.keys()].sort());
});

it("links files that exist, and lets no value end the properties", () => {
  const files = vaultFiles(data);
  const byName = new Map([...files.keys()].map((p) => [p.split("/").at(-1)!.replace(/\.md$/, ""), p]));
  // Only the links this export wrote: a note's own text may hold brackets too.
  const links = [...files.values()].flatMap((t) => [...(t.split("\n## Links\n")[1] ?? "").matchAll(/\[\[(.+?)\]\]/g)].map((m) => m[1]!.replace(/\.md$/, "")));
  expect(links).toHaveLength(7);
  for (const l of links) expect(byName.has(l), l).toBe(true);
  expect(files.get("projects/acme/_CON.md")).toContain("- Led to [[Drinks tea]]");
  const old = files.get("projects/acme/earlier/Uses v1.2.md")!;
  expect(old.split("\n---\n")[0]).toContain('trust: "x\\"\\n---\\nevil: true"');
  expect(old).toContain("Taken from [[2026-12-01 claude]]");
});
