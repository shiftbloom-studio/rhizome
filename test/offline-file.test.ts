// SPDX-License-Identifier: MIT
// The export as one HTML file: memory text must never end the data block or run as markup.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DATA_SLOT, offlineFile } from "../web/src/offline";

const viewer = readFileSync(fileURLToPath(new URL("../web/src/viewer.html", import.meta.url).href), "utf8");

describe("offline file", () => {
  it("embeds the export so that note text cannot leave the data block", () => {
    const data = { format: "rhizome-export", items: [{ content: "</script><script>alert(1)</script> <!-- \u2028" }] };
    const file = offlineFile(viewer, data);
    expect(viewer).toContain(DATA_SLOT);
    const block = file.match(/<script type="application\/json" id="rhizome-data">([\s\S]*?)<\/script>/)![1]!;
    expect(block).not.toContain("<");
    expect(JSON.parse(block)).toEqual(data);
  });
});
