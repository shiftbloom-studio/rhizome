// SPDX-License-Identifier: MIT
//
// The memory as a grove (webgl-voronoi3d): scopes are crowns in one canopy, topics are tufts, notes
// are leaves, the sub-topics of a large topic are buildings on its tuft, and what several scopes share
// runs below ground. No cell or label is ever hidden behind another.

import { type CanopyHit, Voronoi3D } from "@shiftbloom-studio/webgl-voronoi3d/react";
import { useEffect, useMemo, useState } from "react";
import { describeBuilding, regionId, toCanopy } from "./canopyData";
import { explain, scopeKind } from "./explain";
import { lit, paint, type Reading } from "./readings";
import type { Graph, Wall } from "./types";

interface Props {
  graph: Graph;
  /** Search hits with their scores: the regions with hits grow. */
  highlight: Map<string, number> | null;
  /** Notes the open dream journal lists as changed: they stay lit, and each scope says how many it holds. */
  changed: ReadonlySet<string> | null;
  selected: string | null;
  onSelect: (id: string | null) => void;
  reducedMotion: boolean;
  /** A panel covers the right side of the canvas. */
  rightPanel: boolean;
  depth: number;
  onDepthChange: (depth: number) => void;
  /** Time dial, ms; null shows everything. */
  time: number | null;
  /** What the colours say, and the classes picked in the legend: the rest dims. */
  reading: Reading;
  only: ReadonlySet<string>;
  /** The person's walls: a walled project says so under its name. */
  walls: Wall[];
}

/**
 * Topic names outside the lens are promised from zoom 10 instead of 3.6: the tables reserved for them shrink, and
 * the room goes to the notes, which get bigger leaves. Inside the lens every topic name shows as before.
 */
const PARAMS = { focusZoom: 10 };

/** What the bar and the panels cover, so the grove fits the rest (they float over the canvas). */
function useInset(rightPanel: boolean) {
  const [wide, setWide] = useState(() => typeof window === "undefined" || window.innerWidth > 900);
  useEffect(() => {
    const onResize = () => setWide(window.innerWidth > 900);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return useMemo(() => (wide ? { top: 92, right: rightPanel ? 432 : 16, bottom: 16, left: 312 } : { top: 140, right: 0, bottom: 0, left: 0 }), [wide, rightPanel]);
}

export function CanopyView({ graph, highlight, changed, selected, onSelect, reducedMotion, rightPanel, depth, onDepthChange, time, reading, only, walls }: Props) {
  const plain = useMemo(() => toCanopy(graph), [graph]);
  // A project behind a wall names the wall in its title, whatever the colours show.
  const data = useMemo(() => {
    const wallOf = new Map(walls.flatMap((w) => w.scopes.map((s) => [regionId(s), w.name] as const)));
    if (wallOf.size === 0) return plain;
    return { ...plain, regions: plain.regions.map((r) => (wallOf.has(r.id) ? { ...r, caption: `${r.caption ?? ""} · wall ${wallOf.get(r.id)}`.replace(/^ · /, "") } : r)) };
  }, [plain, walls]);
  // At a glance draws notes only: conversations and entities are not leaves on the overview.
  const notesOnly = reading.id === "glance";
  const drawn = useMemo(() => {
    if (!notesOnly) return data;
    const kept = data.nodes.filter((n) => reading.keyOf.has(n.id));
    const ids = new Set([...kept.map((n) => n.id), ...data.hubs.map((h) => h.id)]);
    return { ...data, nodes: kept, links: data.links.filter((l) => ids.has(l.source) && ids.has(l.target)) };
  }, [data, notesOnly, reading]);
  const nodes = useMemo(() => paint(drawn.nodes, reading), [drawn, reading]);
  // A search or a legend pick is a question of its own; without one, the open journal lights what it lists.
  const marks = changed && !highlight && only.size === 0 ? changed : null;
  const shown = useMemo(() => (marks ? new Set(marks) : lit(reading, only, highlight)), [marks, reading, only, highlight]);
  const strings = useMemo(() => ({ label: "Memory map", ...(marks ? { hits: (n: number) => `${n} changed` } : only.size > 0 && !highlight ? { hits: (n: number) => `${n} here` } : {}) }), [marks, only, highlight]);
  const classes = useMemo(() => new Map(reading.swatches.map((s) => [s.key, s.label] as const)), [reading]);
  const inset = useInset(rightPanel);
  const labels = useMemo(() => new Map([...data.nodes.map((n) => [n.id, n.label ?? ""] as const), ...data.hubs.map((h) => [h.id, h.label] as const)]), [data]);
  const names = useMemo(() => new Map(data.regions.map((r) => [r.id, r.label] as const)), [data]);
  // The part of the map the lens is on, and what it holds in words (explain.ts).
  const [focus, setFocus] = useState<string | null>(null);
  const [explained, setExplained] = useState(true);
  const told = useMemo(() => {
    const region = focus ? data.regions.find((r) => r.id === focus) : undefined;
    if (!region) return null;
    const parent = new Map(data.regions.map((r) => [r.id, r.parent ?? null] as const));
    const inside = (id: string | null | undefined): boolean => {
      for (let at = id ?? null; at; at = parent.get(at) ?? null) if (at === region.id) return true;
      return false;
    };
    const ids = new Set(data.nodes.filter((n) => inside(n.region)).map((n) => n.id));
    const building = data.buildings.get(region.id);
    const what = building ? describeBuilding(building).what : region.parent ? `a topic in ${names.get(region.parent) ?? "this scope"}` : scopeKind(region.id.replace(/^scope:/, ""));
    const lines = explain(graph.nodes.filter((n) => ids.has(n.id)), (ms) => new Date(ms).toLocaleDateString(undefined, { dateStyle: "medium" }));
    return lines.length ? { name: region.label, what, lines } : null;
  }, [focus, data, graph, names]);
  const kinds = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n.type === "note" ? (n.kind ?? "note") : n.type === "episode" ? "conversation" : (n.kind ?? "entity")])), [graph]);

  return (
    <>
    <Voronoi3D
      onFocusChange={setFocus}
      regions={data.regions}
      nodes={nodes}
      hubs={drawn.hubs}
      links={drawn.links}
      params={PARAMS}
      highlight={shown}
      selected={selected}
      onSelect={(hit: CanopyHit | null) => {
        // Regions and buildings open the lens inside the view; only notes, conversations and entities open the detail panel.
        if (!hit) onSelect(null);
        else if (hit.type === "node" || hit.type === "hub") onSelect(hit.id);
      }}
      depth={depth}
      onDepthChange={onDepthChange}
      time={time}
      inset={inset}
      reducedMotion={reducedMotion}
      strings={strings}
      renderTooltip={(hit) => {
        const building = hit.type === "node" || hit.type === "hub" ? undefined : data.buildings.get(hit.id);
        if (building) {
          const { what, count } = describeBuilding(building);
          return (
            <div className="canopy-tip">
              <span className="label">{what}</span>
              <span>{names.get(hit.id)}</span>
              <span>{count}</span>
            </div>
          );
        }
        return hit.type === "region" ? null : (
          <div className="canopy-tip">
            <span className="label">{kinds.get(hit.id) ?? hit.type}</span>
            <span>{labels.get(hit.id)}</span>
            {reading.id !== "source" && reading.id !== "kind" && classes.get(reading.keyOf.get(hit.id) ?? "") && <span className="label">{classes.get(reading.keyOf.get(hit.id)!)}</span>}
          </div>
        );
      }}
    />
    {told && (
      <aside className={`explain${explained ? "" : " folded"}`} style={{ left: inset.left + 16, bottom: inset.bottom + 16 }} aria-live="polite" aria-label={`What ${told.name} holds`}>
        <button className="explain-head" onClick={() => setExplained(!explained)} aria-expanded={explained}>
          <span className="label">{told.what}</span>
          <strong>{told.name}</strong>
          <span className="muted">{explained ? "Hide" : "What is in here?"}</span>
        </button>
        {explained && <ul>{told.lines.map((l) => <li key={l}>{l}</li>)}</ul>}
      </aside>
    )}
    </>
  );
}
