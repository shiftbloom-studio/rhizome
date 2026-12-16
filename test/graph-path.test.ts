// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { GRAPH_LIMIT, graphPath } from "../web/src/graphPath";

describe("graphPath", () => {
  it("asks for the server's ceiling of notes, with or without scopes", () => {
    expect(GRAPH_LIMIT).toBe(2000);
    expect(graphPath()).toBe("/graph?limit=2000");
    expect(graphPath([])).toBe("/graph?limit=2000");
    const q = new URLSearchParams(graphPath(["profile", "project:atlas"]).split("?")[1]);
    expect(q.get("limit")).toBe("2000");
    expect(q.get("scopes")).toBe("profile,project:atlas");
  });
});
