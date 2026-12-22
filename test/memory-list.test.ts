// SPDX-License-Identifier: MIT
// What ChatGPT or Gemini remembers about a person, pasted into the explorer. The samples are made up.
import { expect, it } from "vitest";
import { parseMemoryFile, parseMemoryList } from "../src/importers";
import { MemoryObject } from "../src/memory-object";
import type { Client } from "../src/scopes";
import { fakeEnv, fakeState } from "./support/fake-do";

const web: Client = { id: "web:u1", userId: "u1", name: "explorer", agent: "web", provider: "rhizome", grants: { read: ["profile", "project:*", "agent:*"], write: ["profile", "project:*", "agent:*"] } };

it("reads a copied list, a summary under headings and an assistant's answer, and names what it leaves out", () => {
  const list = parseMemoryList(`Here is everything I have saved:

\`\`\`
**Preferences**
[2025-03-01] - Prefers tea over coffee.
- [unknown] - Works four days a week.
2) Mar 4, 2025: Has a dog called Pepper.
• 04.05.2024 – Übt jeden Morgen Geige.
\`\`\`
## Work
2025-06-14 is the wedding day of a friend.
03/04/2025: Moved to a flat with a garden.
[2025-02-30] - Asked for metric units.
Prefers TEA over coffee.
<b onclick="x()">Likes bold</b> & "quotes".
2024-01-01
Tea.
---
`);
  expect(list.entries).toEqual([
    { text: "Prefers tea over coffee.", at: Date.UTC(2025, 2, 1) },
    { text: "Works four days a week.", at: null },
    { text: "Has a dog called Pepper.", at: Date.UTC(2025, 2, 4) },
    { text: "Übt jeden Morgen Geige.", at: Date.UTC(2024, 4, 4) },
    { text: "2025-06-14 is the wedding day of a friend.", at: null },
    { text: "03/04/2025: Moved to a flat with a garden.", at: null },
    { text: "[2025-02-30] - Asked for metric units.", at: null },
    { text: '<b onclick="x()">Likes bold</b> & "quotes".', at: null },
  ]);
  expect(list.left.map((l) => l.why)).toEqual(["a heading", "a heading", "a heading", "twice in the list", "only a date", "too short"]);
  expect(parseMemoryFile("- [2025-03-01] - Prefers tea over coffee.", "gemini")).toEqual(["Prefers tea over coffee."]);
  const cut = parseMemoryList(`a${"😀".repeat(1500)}b`).entries[0]!;
  expect([cut.cut, cut.text.length <= 2000, cut.text.isWellFormed()]).toEqual([true, true, true]);
});

it("keeps pasted memories unconfirmed unless the person says they are true, and takes the whole list back", async () => {
  const s = fakeState();
  const mo = new MemoryObject(s.state as never, fakeEnv(() => "{}").env as never);
  await mo.addNote(web, { scope: "profile", content: "Übt jeden Morgen Geige." });
  const notes = () => s.db.prepare("SELECT content, trust, agent, t_event FROM items WHERE kind = 'note' AND origin = 'import' ORDER BY rowid").all() as { content: string; trust: string; agent: string; t_event: number }[];

  expect(await mo.knownMemories(web, "profile", ["Has a dog called Pepper.", "Übt JEDEN Morgen Geige."])).toEqual([1]);
  expect(notes()).toEqual([]);

  const many = Array.from({ length: 1200 }, (_, i) => ({ text: `Told the assistant fact number ${i}.`, at: Date.UTC(2025, 0, 1) }));
  const first = await mo.importMemories(web, { scope: "profile", from: "chatgpt", confirmed: false, entries: [...many, { text: "Übt jeden Morgen Geige.", at: null }] });
  expect(first).toMatchObject({ added: 1200, skipped: 1, waiting: 1200 });
  expect(notes()[7]).toEqual({ content: "Told the assistant fact number 7.", trust: "tool", agent: "chatgpt", t_event: Date.UTC(2025, 0, 1) });
  // Agents are not told an unconfirmed line unasked.
  expect(mo.context(web, ["profile"]).text).not.toContain("fact number");

  let back = await mo.undoDream(web, first.change!);
  for (let n = 0; n < 5 && back && "left" in back; n++) back = await mo.undoDream(web, first.change!);
  expect(back).toEqual({ undone: true });
  expect(notes()).toEqual([]);

  // Taken back, the same list can come again, this time as the person's own.
  await mo.importMemories(web, { scope: "profile", from: "chatgpt", confirmed: true, entries: many.slice(0, 3) });
  expect(notes().map((n) => n.trust)).toEqual(["user_confirmed", "user_confirmed", "user_confirmed"]);
  expect(mo.context(web, ["profile"]).text).toContain("fact number 1");
});
