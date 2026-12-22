// SPDX-License-Identifier: MIT
// Marked text on its way into a note. Any website can write the address, so what it claims is checked.
import { expect, it } from "vitest";
import { keptIn, NOTE_CHARS } from "../web/src/marked";

const hash = (p: Record<string, string>) => `#${new URLSearchParams(p)}`;

it("brings text, title and address as they were, and cuts what a note cannot hold", () => {
  const text = "Größe & „Maß“ 100% + #1\n<b onclick=alert(1)>x</b> 😀";
  expect(keptIn(hash({ keep: text, title: "A\n\u202eB", from: "https://a.example/x?y=1&z=ü" }))).toEqual({ text, source: "From: A B, https://a.example/x?y=1&z=%C3%BC", cutFrom: null });
  const long = keptIn(hash({ keep: "😀".repeat(6000), length: "30000", from: "https://a.example/" }))!;
  expect(long.cutFrom).toBe(30000);
  expect(`${long.text}\n\n${long.source}`.length).toBeLessThanOrEqual(NOTE_CHARS);
  expect(long.text.isWellFormed()).toBe(true);
});

it("takes only a web address as the source", () => {
  for (const from of ["javascript:alert(1)", "data:text/html,x", "null/x", ""]) expect(keptIn(hash({ keep: "x", from }))!.source).toBe("");
  expect(keptIn("#note=abc")).toBeNull();
});
