// SPDX-License-Identifier: MIT
//
// The way that led to a claim and what came of it (docs/atoms.md, "How it came about"): the links between
// atoms that say why, followed step by step. It is read when a card is opened. No model, and nothing is stored.

import { stands } from "./atom-store";

type Row = Record<string, SqlStorageValue>;

/** Links that say why, and the end of them the reason stands on: `because` goes from what happened to its cause. */
const REASON_AT = { because: "dst", blocked_by: "dst", supports: "src", led_to: "src" } as const;
type Why = keyof typeof REASON_AT;
const on = (end: "src" | "dst") => (Object.keys(REASON_AT) as Why[]).filter((r) => REASON_AT[r] === end).map((r) => `'${r}'`).join(", ");
const [AT_DST, AT_SRC] = [on("dst"), on("src")];

/** Steps away from the claim, atoms told in one direction, and links read of a single atom. */
export const PATH_DEPTH = 5;
export const PATH_STEPS = 20;
const PATH_LINKS = 50;

export interface PathStep {
  id: string;
  type: "atom" | "note";
  /** What it says about the step before it (`from`). */
  rel: Why;
  from: string;
  /** 1: linked to the claim itself. */
  depth: number;
  label: string;
  scope: string;
  status: string;
  at: string;
  /** Who made the link: an agent, the server or Dreaming. */
  setBy: string;
}

export interface AtomPath {
  /** How it came about: reasons, and the reasons behind them. */
  causes: PathStep[];
  /** What came of it. */
  results: PathStep[];
  /** There is more than is told. */
  more: boolean;
}

/**
 * Both ways from one claim: an atom, and the note beside it when it has one. Nearer steps are found first, so a limit cuts off what is far away; the answer
 * lists each step right behind the one it belongs to. An atom is told once, by its shortest way. What this
 * reader may not see is left out together with everything that is only reached through it; so is `told`,
 * which the card shows elsewhere.
 */
export function atomPath(sql: SqlStorage, claim: string[], mayRead: (scope: string) => boolean, told: string[] = []): AtomPath {
  const seen = new Set([...claim, ...told]);
  let more = false;
  const hidden = new Set<string>();
  /** The links of one claim that this reader may see. Read again without a scope that turns out to be hidden, so hidden links neither fill the limit nor count as "more". */
  const links = (from: string, atDst: string, atSrc: string): Row[] => {
    for (;;) {
      const rows = sql
        .exec(
          `SELECT x.id, x.rel, x.set_by, COALESCE(a.scope, i.scope) AS scope, COALESCE(a.claim, i.content) AS label,
                  CASE WHEN a.state = 'active' AND NOT ${stands("a")} THEN 'superseded' ELSE COALESCE(a.state, i.status) END AS status,
                  COALESCE(a.occurred_at, i.t_event) AS at, a.id IS NOT NULL AS atom
           FROM (SELECT dst AS id, rel, set_by FROM atom_links WHERE src = ?1 AND rel IN (${atDst})
                 UNION ALL SELECT src, rel, set_by FROM atom_links WHERE dst = ?1 AND rel IN (${atSrc})) x
           LEFT JOIN atoms a ON a.id = x.id LEFT JOIN items i ON i.id = x.id AND i.kind = 'note'
           WHERE COALESCE(a.id, i.id) IS NOT NULL AND COALESCE(a.scope, i.scope) NOT IN (SELECT value FROM json_each(?2))
           ORDER BY at, x.id LIMIT ${PATH_LINKS + 1}`,
          from, JSON.stringify([...hidden]),
        )
        .toArray() as Row[];
      const closed = rows.map((r) => String(r.scope)).filter((scope) => !mayRead(scope));
      if (!closed.length) return rows;
      for (const scope of closed) hidden.add(scope);
    }
  };
  const walk = (causes: boolean): PathStep[] => {
    const [atDst, atSrc] = causes ? [AT_DST, AT_SRC] : [AT_SRC, AT_DST];
    const found = new Map<string, PathStep[]>();
    let level = claim;
    let left = PATH_STEPS;
    for (let depth = 1; level.length; depth++) {
      const next: string[] = [];
      for (const from of level) {
        const rows = links(from, atDst, atSrc);
        if (rows.length > PATH_LINKS) more = true;
        for (const r of rows.slice(0, PATH_LINKS)) {
          const to = String(r.id);
          if (seen.has(to)) continue;
          if (depth > PATH_DEPTH || left === 0) {
            more = true;
            break;
          }
          seen.add(to);
          left--;
          const step: PathStep = {
            id: to, type: r.atom ? "atom" : "note", rel: String(r.rel) as Why, from, depth, label: String(r.label).slice(0, 240), scope: String(r.scope),
            status: String(r.status), at: new Date(Number(r.at)).toISOString(), setBy: String(r.set_by),
          };
          found.set(from, [...(found.get(from) ?? []), step]);
          next.push(to);
        }
      }
      level = depth > PATH_DEPTH ? [] : next;
    }
    const ordered = (from: string): PathStep[] => (found.get(from) ?? []).flatMap((s) => [s, ...ordered(s.id)]);
    return claim.flatMap(ordered);
  };
  const causes = walk(true);
  return { causes, results: walk(false), more };
}
