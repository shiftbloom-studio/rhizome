// SPDX-License-Identifier: MIT
//
// The memory as a grove (webgl-voronoi3d): scopes are crowns in one canopy, topics are tufts, notes
// are leaves, the sub-topics of a large topic are buildings on its tuft, and what several scopes share
// runs below ground. No cell or label is ever hidden behind another.

import { type CanopyHit, Voronoi3D } from "@shiftbloom-studio/webgl-voronoi3d/react";
import { useEffect, useMemo, useState } from "react";
import { describeBuilding, regionId, toCanopy } from "./canopyData";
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
  const nodes = useMemo(() => paint(data.nodes, reading), [data, reading]);
  // A search or a legend pick is a question of its own; without one, the open journal lights what it lists.
  const marks = changed && !highlight && only.size === 0 ? changed : null;
  const shown = useMemo(() => (marks ? new Set(marks) : lit(reading, only, highlight)), [marks, reading, only, highlight]);
  const strings = useMemo(() => ({ label: "Memory map", ...(marks ? { hits: (n: number) => `${n} changed` } : only.size > 0 && !highlight ? { hits: (n: number) => `${n} here` } : {}) }), [marks, only, highlight]);
  const classes = useMemo(() => new Map(reading.swatches.map((s) => [s.key, s.label] as const)), [reading]);
  const inset = useInset(rightPanel);
  const labels = useMemo(() => new Map([...data.nodes.map((n) => [n.id, n.label ?? ""] as const), ...data.hubs.map((h) => [h.id, h.label] as const)]), [data]);
  const names = useMemo(() => new Map(data.regions.map((r) => [r.id, r.label] as const)), [data]);
  const kinds = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n.type === "note" ? (n.kind ?? "note") : n.type === "episode" ? "conversation" : (n.kind ?? "entity")])), [graph]);

  return (
    <Voronoi3D
      regions={data.regions}
      nodes={nodes}
      hubs={data.hubs}
      links={data.links}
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
  );
}
