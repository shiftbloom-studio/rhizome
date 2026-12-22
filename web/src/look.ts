// SPDX-License-Identifier: MIT
//
// How the map looks, in one place: the floors and their names, the lines below ground, and the numbers handed to
// webgl-voronoi3d. What a floor or a line means is decided on the server (src/floors.ts).

import type { Params } from "@shiftbloom-studio/webgl-voronoi3d";
import type { ThemeInput } from "@shiftbloom-studio/webgl-voronoi3d/react";
import type { Floor, MapCell } from "./types";

/**
 * Topic names outside the lens are promised from zoom 10 instead of 3.6: the tables reserved for them shrink, and
 * the room goes to the notes, which get bigger leaves. Inside the lens every topic name shows as before.
 */
export const PARAMS: Partial<Params> = { focusZoom: 10 };
/** Changes to the colours, the light and the fonts of the package go here. */
export const THEME: ThemeInput = {};
/** Below ground this many things get a line of their own; the links of the others share the grey tunnels. */
export const METRO_LINES = 14;

/** From the ground up. `id` is what a node names; a single note names none and stands on the ground. */
export const FLOORS: readonly { id: "note" | Floor; label: string; one: string; many: string }[] = [
  { id: "note", label: "Notes", one: "note", many: "notes" },
  { id: "summary", label: "Summaries", one: "summary", many: "summaries" },
  { id: "statement", label: "Key statements", one: "key statement", many: "key statements" },
];

/** Notes, disputed notes and changed notes of a building on one floor. */
export function onFloor(c: MapCell, floor: "note" | Floor): { notes: number; disputed: number; changed: number } {
  const count = (p?: { notes: number; states: Record<string, number>; changed?: number }) => ({ notes: p?.notes ?? 0, disputed: p?.states.disputed ?? 0, changed: p?.changed ?? 0 });
  if (floor !== "note") return count(c.floors?.[floor]);
  const all = count(c), up = [count(c.floors?.summary), count(c.floors?.statement)];
  const rest = (k: "notes" | "disputed" | "changed") => up.reduce((n, p) => n - p[k], all[k]);
  return { notes: rest("notes"), disputed: rest("disputed"), changed: rest("changed") };
}
