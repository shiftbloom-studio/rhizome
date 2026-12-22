// SPDX-License-Identifier: MIT
// The page that deletes (web/src/Deletion.tsx): it never asks for more than the form says, and part of the words does not confirm.
import { expect, it } from "vitest";
import { parseSelection } from "../src/deletion";
import { EMPTY, selectionOf, typed } from "../web/src/deletionForm";

it("asks for what the form says and refuses a form without a subject", () => {
  expect(selectionOf({ ...EMPTY, scope: "project:a", from: "2026-03-01" })).toHaveProperty("lacks");
  expect(selectionOf({ ...EMPTY, by: "scope", words: "Weber" })).toHaveProperty("lacks");
  expect(selectionOf({ ...EMPTY, words: "Weber", from: "2026-03-02", to: "2026-03-01" })).toHaveProperty("lacks");

  const all = selectionOf({ by: "text", words: " Doctor Weber ", scope: "project:a", from: "2026-03-01", to: "2026-03-01", keepConversations: true }, ["n1"]);
  expect(all).toEqual({ text: "Doctor Weber", scope: "project:a", from: new Date(2026, 2, 1).getTime(), to: new Date(2026, 2, 2).getTime(), keepConversations: true, ids: ["n1"] });
  expect(parseSelection(all)).toMatchObject(all);
  // What was typed before "a whole project" was picked is not a silent filter.
  expect(selectionOf({ ...EMPTY, by: "scope", words: "Weber", scope: "project:a" })).toEqual({ scope: "project:a" });
});

it("takes only the whole words as a confirmation", () => {
  const form = { ...EMPTY, words: "Doctor  Weber" };
  expect(["doctor weber ", "Doctor Weber"].map((x) => typed(form, x))).toEqual([true, true]);
  expect(["", " ", "Weber", "Doctor Webers"].map((x) => typed(form, x))).toEqual([false, false, false, false]);
  expect(typed({ ...EMPTY, by: "scope", scope: "project:a" }, "project a")).toBe(false);
  expect(typed({ ...EMPTY, by: "scope", scope: "project:a" }, "a")).toBe(true);
});
