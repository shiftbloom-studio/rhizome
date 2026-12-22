// SPDX-License-Identifier: MIT
// Marked text on its way into a note. Any website can send it, so what it claims is checked.
import { expect, it } from "vitest";
import { keptFrom, NOTE_CHARS } from "../web/src/marked";

const site = "https://a.example";

it("brings text, title and address as they were, and cuts what a note cannot hold", () => {
  const text = "Größe & „Maß“ 100% + #1\n<b onclick=alert(1)>x</b> 😀";
  expect(keptFrom({ text, title: "A\n\u202eB", from: `${site}/x?y=1&z=ü` }, site)).toEqual({ text, source: "From: A B, https://a.example/x?y=1&z=%C3%BC", cutFrom: null });
  const long = keptFrom({ text: "😀".repeat(6000), length: 30000, from: `${site}/` }, site)!;
  expect(long.cutFrom).toBe(30000);
  expect(`${long.text}\n\n${long.source}`.length).toBeLessThanOrEqual(NOTE_CHARS);
  expect(long.text.isWellFormed()).toBe(true);
  expect(keptFrom({ text: "x", length: Infinity }, site)!.cutFrom).toBeNull();
});

it("names the website the browser vouches for as the source, whatever the page says", () => {
  for (const from of ["https://bank.example/letter", "javascript:alert(1)", "", 7]) expect(keptFrom({ text: "x", from }, site)!.source).toBe(`From: ${site}`);
  expect(keptFrom({ text: "x", from: "file:///etc/passwd" }, "null")!.source).toBe("");
  for (const data of [null, "x", { keep: "x" }, { text: 1 }]) expect(keptFrom(data, site)).toBeNull();
});
