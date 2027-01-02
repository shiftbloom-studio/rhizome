// SPDX-License-Identifier: MIT
//
// Memories that already exist store only how many migrations they ran. If a released migration
// changes or moves, they skip it or run another one twice, and stop starting. So every migration
// is pinned here by its hash, in order. Lines are only ever added at the end of RELEASED: a diff
// that changes, removes or moves one breaks memories that are in use.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MIGRATIONS } from "../src/schema";

const RELEASED = [
  "bd38c49dd2972039", // 1: episodes, items, blocks, outbox, audit
  "2169fd4f60384ede", // 2: importance, links, entities, jobs
  "d15c46199c0df06d", // 3: validity of notes
  "868f76ebbabfc5cd", // 4: fact keys
  "2cbde71ae3b3504e", // 5: walls
  "e0deba022973258b", // 6: held promotions
  "91ab639cb35a78cf", // 7: walls: given memory
  "820d72a85694013e", // 8: ledger
  "1eae9bb223798473", // 9: open loops
  "84a7b6859fc4d53e", // 10: standing orders
  "758bdeeb59593a93", // 11: records
  "6baf4430d2c23d09", // 12: block history
  "440d3aed885f5a41", // 13: dreamers
  "abe11199f9eb14ab", // 14: thought hand-outs
  "0440b9472ede06ac", // 15: dream journal
  "a3f02abe3a03f800", // 16: dream reading marks
  "0466697ec230eaf9", // 17: dream questions
  "3d14cc5d75adf1cb", // 18: map
  "0d1531d5966745a2", // 19: touch log
  "5e294ac98753c681", // 20: folder imports
  "c7e80c6ed2234993", // 21: write chain
  "101eb36a63f3f500", // 22: atom store
  "3e35516e5644a19d", // 23: map as of any day
  "7770d70ea0488b44", // 24: author
  "59836d551cd432d0", // 25: notes in the person's own hand
  "07596667eae1182f", // 26: guest list
  "427ebcef3ff6dd8a", // 27: atoms in the touch log and the write chain
  "8e9ccb13ea6d20e9", // 28: handover walk
  "8671d1b8109dac74", // 29: index of summaries for the floors of the map
  "d69b9939f01e2ab9", // 30: own end date of replaced notes and atoms
  "d1ba6e2bed031b40", // 31: when interim notes and atoms fade
];

const hash = (sql: string) => createHash("sha256").update(sql).digest("hex").slice(0, 16);

describe("released migrations", () => {
  it("keep their text and their place", () => {
    RELEASED.forEach((pin, i) => {
      const found = MIGRATIONS[i] === undefined ? "nothing" : hash(MIGRATIONS[i]);
      expect(found, `migration ${i + 1} was changed, moved or removed. Restore it and put new migrations at the end of MIGRATIONS; do not change its pin`).toBe(pin);
    });
  });

  it("are all pinned", () => {
    const missing = MIGRATIONS.slice(RELEASED.length).map((sql, i) => `"${hash(sql)}", // ${RELEASED.length + i + 1}`);
    expect(missing, "new migration: add this line at the end of RELEASED").toEqual([]);
  });
});
