// SPDX-License-Identifier: MIT
//
// The memory as a grove (webgl-voronoi3d): scopes are crowns in one canopy, topics are tufts, notes
// are leaves, the sub-topics of a large topic are buildings on its tuft, and what several scopes share
// runs below ground. No cell or label is ever hidden behind another.

import { type CanopyHit, Voronoi3D, type Voronoi3DHandle } from "@shiftbloom-studio/webgl-voronoi3d/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import { describeBuilding, plural, regionId, standing, toCanopy } from "./canopyData";
import { toCity } from "./cityData";
import { explain, explainCell, scopeKind, withFloors } from "./explain";
import { CHANGED_COLOR } from "./colors";
import { FLOORS, METRO_LINES, onFloor, PARAMS, THEME } from "./look";
import { fade, lit, paint, type Reading } from "./readings";
import type { Floor, Graph, MapCell, MapLines, Wall } from "./types";

interface Props {
  graph: Graph;
  /** The memory's cells: where each scope stands. */
  cells: MapCell[];
  /** A large memory: `graph` holds marks for its notes, and an opened district's own notes. */
  city: boolean;
  /** Only contradicting notes are shown. */
  review: boolean;
  /** The scope whose own notes are on the map (large memories). */
  opened: string | null;
  /** The region someone opened; the lens (`focus`) follows when its notes are there. */
  wanted: string | null;
  focus: string | null;
  onFocus: (id: string | null) => void;
  /** Search hits with their scores: the regions with hits grow. */
  highlight: Map<string, number> | null;
  /** Notes the open dream journal lists as changed: they stay lit, and each scope says how many it holds. */
  changed: ReadonlySet<string> | null;
  selected: string | null;
  onSelect: (id: string | null) => void;
  reducedMotion: boolean;
  /** A panel covers the right side of the canvas. */
  rightPanel: boolean;
  /** The floors above the ground this memory has today; none leaves the map with one floor. */
  raised: readonly Floor[];
  /** The floor being read; null for the ground floor. */
  floor: Floor | null;
  onFloorChange: (floor: Floor | null) => void;
  /** A large memory's lines below ground, once they are there. */
  lines: MapLines | null;
  depth: number;
  onDepthChange: (depth: number) => void;
  /** What changed since the last visit is marked: with a rim on the note and a count on its district. */
  marking: boolean;
  /** The map stands at a past day, which search does not read. */
  past: boolean;
  /** Every scope is drawn. The places of a selection are not kept: alone, any scope lies in the middle. */
  whole: boolean;
  /** What the colours say, and the classes picked in the legend: the rest dims. */
  reading: Reading;
  only: ReadonlySet<string>;
  /** The person's walls: a walled project says so under its name. */
  walls: Wall[];
  /** Numbers of claims to write under the districts, by region id (ClaimCounts.tsx). */
  counted?: ReadonlyMap<string, string> | null;
  /** Somebody else's project (SharedProject.tsx): the page has its own card and room, and a pointed-at note names its author. */
  guest?: { inset: { top: number; right: number; bottom: number; left: number }; byline: (id: string) => string | undefined };
}

const NOBODY: readonly string[] = [];
const NONE: ReadonlySet<string> = new Set();

/** What the bar and the panels cover, so the grove fits the rest (they float over the canvas). */
function useInset(rightPanel: boolean, stacked: boolean) {
  const [wide, setWide] = useState(() => typeof window === "undefined" || window.innerWidth > 900);
  useEffect(() => {
    const onResize = () => setWide(window.innerWidth > 900);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return useMemo(() => {
    // With floors their names can stand in a row at the bottom, above the line that says what the map shows. That line wraps on a phone.
    return wide ? { top: 92, right: rightPanel ? 432 : 16, bottom: stacked ? 44 : 16, left: 312 } : { top: 140, right: 0, bottom: stacked ? 72 : 0, left: 0 };
  }, [wide, rightPanel, stacked]);
}

/** How long the map has to stand still before its places are kept. */
const SETTLED_MS = 1500;

export function CanopyView({ graph, cells, city, review, opened, wanted, focus, onFocus, highlight, changed, selected, onSelect, reducedMotion, rightPanel, raised, floor, onFloorChange, lines, depth, onDepthChange, marking, past, whole, reading, only, walls, counted, guest }: Props) {
  const canopy = useRef<Voronoi3DHandle>(null);
  const sent = useRef(new Set<string>());
  const plain = useMemo(
    () => (city ? toCity(cells, graph, opened, review, lines?.lines) : toCanopy(graph)),
    [city, cells, graph, opened, review, lines],
  );
  // Scopes stand where they stood on earlier visits; the server keeps the place each one is first drawn at.
  const [sites] = useState(() => Object.fromEntries(cells.filter((c) => c.placed).map((c) => [regionId(c.scope), c.site])));
  // Only the layout that stays is kept: once the fonts are in, titles need less room and the map may be laid out anew.
  const settling = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(settling.current), []);
  const keep = (drawn: Record<string, [number, number]>) => {
    clearTimeout(settling.current);
    // The first place kept stays, so it has to come from the whole map of today; somebody else's project is theirs to place.
    if (guest || past || !whole) return;
    settling.current = setTimeout(() => {
      const news = cells.filter((c) => c.level === "scope" && !c.placed && !sent.current.has(c.scope) && drawn[regionId(c.scope)]);
      if (news.length === 0) return;
      for (const c of news) sent.current.add(c.scope);
      // Not kept is not lost: the next visit draws and sends them again.
      api.place(Object.fromEntries(news.map((c) => [c.scope, drawn[regionId(c.scope)]!]))).catch(() => {});
    }, SETTLED_MS);
  };
  // A district says how much changed since the last visit and how many claims were counted in it, and a project behind a wall names the wall, whatever the colours show.
  const data = useMemo(() => {
    const wallOf = new Map(walls.flatMap((w) => w.scopes.map((s) => [regionId(s), `wall ${w.name}`] as const)));
    const changedIn = new Map(marking ? cells.flatMap((c) => (c.level === "scope" && c.changed ? [[regionId(c.scope), `${c.changed.toLocaleString()} changed`] as const] : [])) : []);
    if (wallOf.size === 0 && changedIn.size === 0 && !counted?.size) return plain;
    // The count of changes has a line of its own: a longer line would fold more districts into one.
    const caption = (r: { id: string; caption?: string }) => [[r.caption, wallOf.get(r.id)].filter(Boolean).join(" · "), changedIn.get(r.id), counted?.get(r.id)].filter(Boolean).join("\n");
    return { ...plain, regions: plain.regions.map((r) => (wallOf.has(r.id) || changedIn.has(r.id) || counted?.has(r.id) ? { ...r, caption: caption(r) } : r)) };
  }, [plain, walls, cells, marking, counted]);
  // Every floor says how much it holds, in all and per district. The counts are the server's, not the leaves'.
  const floors = useMemo(() => {
    if (raised.length === 0) return undefined;
    const wallOf = new Map(walls.flatMap((w) => w.scopes.map((s) => [s, `wall ${w.name}`] as const)));
    return FLOORS.filter((f) => f.id === "note" || raised.includes(f.id)).map((f) => {
      const at = new Map<string, { notes: number; disputed: number; changed: number }>();
      for (const c of cells) if (c.level === "scope") at.set(c.scope, { notes: 0, disputed: 0, changed: 0 });
      for (const c of cells) {
        const sum = c.level === "building" ? at.get(c.scope) : undefined;
        if (!sum) continue;
        const here = onFloor(c, f.id);
        for (const k of ["notes", "disputed", "changed"] as const) sum[k] += here[k];
      }
      const short = (n: number) => (city ? n.toLocaleString("en", { notation: "compact" }) : n.toLocaleString());
      // Above the ground a bare number: a district is as wide as its longest caption on any floor, and "14 key statements"
      // would fold most projects into one. The name of the floor stands beside the map.
      const count = (n: { notes: number; disputed: number }) => (review ? `${short(n.disputed)} to review` : f.id === "note" ? `${short(n.notes)} ${n.notes === 1 ? f.one : f.many}` : short(n.notes));
      const total = [...at.values()].reduce((s, n) => s + (review ? n.disputed : n.notes), 0);
      return {
        id: f.id, label: f.label, caption: review ? `${total.toLocaleString()} to review` : total.toLocaleString(),
        captions: Object.fromEntries([...at].map(([scope, n]) => [regionId(scope), [[count(n), wallOf.get(scope)].filter(Boolean).join(" · "), marking && n.changed ? `${n.changed.toLocaleString()} changed` : "", counted?.get(regionId(scope))].filter(Boolean).join("\n")])),
      };
    });
  }, [raised, cells, walls, city, review, marking, counted]);
  // At a glance draws notes only: conversations and entities are not leaves on the overview.
  const notesOnly = reading.id === "glance";
  const drawn = useMemo(() => {
    if (!notesOnly) return data;
    const kept = data.nodes.filter((n) => reading.keyOf.has(n.id));
    const ids = new Set([...kept.map((n) => n.id), ...data.hubs.map((h) => h.id)]);
    return { ...data, nodes: kept, links: data.links.filter((l) => ids.has(l.source) && ids.has(l.target)) };
  }, [data, notesOnly, reading]);
  const news = useMemo(() => new Set(marking ? graph.nodes.filter((n) => n.changed).map((n) => n.id) : []), [graph, marking]);
  const nodes = useMemo(() => {
    const painted = city ? fade(paint(drawn.nodes, reading), reading, only) : paint(drawn.nodes, reading);
    return news.size ? painted.map((n) => (news.has(n.id) ? { ...n, rim: CHANGED_COLOR } : n)) : painted;
  }, [city, drawn, reading, only, news]);
  // A search or a legend pick is a question of its own; without one, the open journal lights what it lists.
  const marks = changed && !highlight && only.size === 0 ? changed : null;
  // On a large memory a legend pick fades the other marks (above): counting lit leaves would count marks, not notes.
  const shown = useMemo(() => (marks ? new Set(marks) : lit(reading, city ? NONE : only, highlight)), [marks, reading, city, only, highlight]);
  // The lines stand for more links than are drawn one by one.
  const linked = useMemo(() => {
    if (!city) return {};
    const n = lines?.lines.reduce((s, l) => s + l.notes, 0) ?? 0;
    return { linkCount: () => (lines ? `${lines.about ? `about ${n.toLocaleString("en", { notation: "compact" })}` : n.toLocaleString()} ${n === 1 ? "link" : "links"}` : "") };
  }, [city, lines]);
  const strings = useMemo(() => ({ label: "Memory map", ...linked, ...(marks ? { hits: (n: number) => `${n} changed` } : only.size > 0 && !highlight ? { hits: (n: number) => `${n} here` } : {}) }), [marks, only, highlight, linked]);
  const classes = useMemo(() => new Map(reading.swatches.map((s) => [s.key, s.label] as const)), [reading]);
  const own = useInset(rightPanel, raised.length > 0);
  const inset = guest?.inset ?? own;
  const labels = useMemo(() => new Map([...data.nodes.map((n) => [n.id, n.label ?? ""] as const), ...data.hubs.map((h) => [h.id, h.label] as const)]), [data]);
  const names = useMemo(() => new Map(data.regions.map((r) => [r.id, r.label] as const)), [data]);
  // What the part of the map the lens is on holds, in words (explain.ts).
  // Open at first, except where the names of the floors stand: open, it would lie over them. They stand beside the map or in a row below it.
  const [explainedByHand, setExplained] = useState<boolean | null>(null);
  const stacked = raised.length > 0;
  const explained = explainedByHand ?? !stacked;
  const cardAt = { left: inset.left + 16, bottom: inset.bottom + (stacked ? 72 : 16) };
  const told = useMemo(() => {
    const date = (ms: number) => new Date(ms).toLocaleDateString(undefined, { dateStyle: "medium" });
    const sinceThen = (n: number) => (marking ? [n ? `${plural(n, "note is", "notes are")} new or reworded since your last visit.` : "Nothing here changed since your last visit."] : []);
    const region = wanted ? data.regions.find((r) => r.id === wanted) : undefined;
    if (!region) return null;
    const cell = city ? cells.find((c) => c.level === "scope" && regionId(c.scope) === region.id) : undefined;
    if (cell) {
      const loaded = opened === cell.scope ? graph.nodes.filter((n) => n.type === "note" && n.scope === opened && !n.stands).length : 0;
      const drawnHere = loaded === 0 ? "Its notes are on the way." : loaded < cell.notes ? `The map shows ${loaded.toLocaleString()} of them here, the newest of every topic.${past ? "" : " Search finds every one."}` : "";
      return { name: region.label, what: scopeKind(cell.scope), lines: [...withFloors(explainCell(cell, date), (f) => cells.reduce((n, c) => n + (c.scope === cell.scope ? (c.floors?.[f]?.notes ?? 0) : 0), 0)), ...sinceThen(cell.changed ?? 0), ...(drawnHere ? [drawnHere] : [])] };
    }
    const parent = new Map(data.regions.map((r) => [r.id, r.parent ?? null] as const));
    const inside = (id: string | null | undefined): boolean => {
      for (let at = id ?? null; at; at = parent.get(at) ?? null) if (at === region.id) return true;
      return false;
    };
    const ids = new Set(data.nodes.filter((n) => inside(n.region)).map((n) => n.id));
    const building = data.buildings.get(region.id);
    const what = building ? describeBuilding(building).what : region.parent ? `a topic in ${names.get(region.parent) ?? "this scope"}` : scopeKind(region.id.replace(/^scope:/, ""));
    const here = graph.nodes.filter((n) => ids.has(n.id));
    const lines = explain(here, date);
    return lines.length ? { name: region.label, what, lines: [...withFloors(lines, (f) => here.reduce((n, x) => n + (x.floor === f ? (x.stands ?? 1) : 0), 0)), ...sinceThen([...ids].filter((id) => news.has(id)).length)] } : null;
  }, [wanted, data, graph, names, city, cells, opened, marking, news, past]);
  // The smallest scopes share one crown when the window cannot hold every name. Opened, it lists them, each a way in.
  const [folded, setFolded] = useState<readonly string[]>([]);
  useEffect(() => {
    const members = focus && !told ? canopy.current?.layout?.regions.find((r) => r.id === focus)?.members : null;
    setFolded(members ?? NOBODY);
  }, [focus, told]);
  const kinds = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n.type === "note" ? (FLOORS.find((f) => f.id === n.floor)?.one ?? n.kind ?? "note") : n.type === "episode" ? "conversation" : (n.kind ?? "entity")])), [graph]);

  const marksOf = useMemo(() => new Map(graph.nodes.filter((n) => n.stands).map((n) => [n.id, n] as const)), [graph]);

  // A note opened from a list, a link or another note: the map goes to where it stands, on a large memory after
  // its district has opened. A note picked on the map is already in view.
  const picked = useRef<string | null>(null);
  const at = useMemo(() => (selected ? graph.nodes.find((n) => n.id === selected && n.type !== "entity") : undefined), [graph, selected]);
  // A replaced note lies below ground, far from its district. Opened from elsewhere while the map is above ground,
  // the map shows the note that stands in its place now, and the panel keeps the one that was opened.
  const instead = at && picked.current !== at.id && depth <= 0.5 && at.status === "superseded";
  const shownAt = useMemo(() => (instead ? standing(graph, at.id) : selected), [instead, graph, at, selected]);
  const flying = useRef(false);
  // One flight per note: closing its district afterwards does not open it again.
  const flown = useRef<string | null>(null);
  useEffect(() => {
    if (!selected) flown.current = null;
    if (!at || picked.current === at.id || flown.current === at.id) return;
    if (city && opened !== at.scope) return onFocus(regionId(at.scope!));
    flown.current = at.id;
    if (!shownAt) return onFocus(regionId(at.scope!));
    // The flight reports what it lands on; only a pick by hand may open another note.
    picked.current = null;
    flying.current = true;
    canopy.current?.flyTo(shownAt);
    flying.current = false;
  }, [selected, at, shownAt, city, opened, onFocus]);
  const [, again] = useState(0);

  return (
    <>
    <Voronoi3D
      ref={canopy}
      focus={focus}
      onFocusChange={onFocus}
      regions={data.regions}
      nodes={nodes}
      hubs={drawn.hubs}
      links={drawn.links}
      floors={floors}
      floor={floor ?? "note"}
      onFloorChange={(id) => onFloorChange(id === "summary" || id === "statement" ? id : null)}
      underground="metro"
      metroLines={METRO_LINES}
      params={PARAMS}
      theme={THEME}
      sites={sites}
      onSitesChange={keep}
      highlight={shown}
      selected={shownAt}
      onSelect={(hit: CanopyHit | null) => {
        if (flying.current) return;
        // Regions and buildings open the lens inside the view; only notes, conversations and entities open the detail panel.
        const mark = hit?.type === "node" ? marksOf.get(hit.id) : undefined;
        if (mark) {
          // A mark stands for many notes: it opens its district. The view is told again that nothing is selected.
          onFocus(regionId(mark.scope!));
          again((n) => n + 1);
          return;
        }
        picked.current = hit?.id ?? null;
        if (!hit) onSelect(null);
        else if (hit.type === "node" || hit.type === "hub") onSelect(hit.id);
      }}
      depth={depth}
      onDepthChange={onDepthChange}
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
            {guest?.byline(hit.id) && <span className="muted">{guest.byline(hit.id)}</span>}
            {reading.id !== "source" && reading.id !== "kind" && classes.get(reading.keyOf.get(hit.id) ?? "") && <span className="label">{classes.get(reading.keyOf.get(hit.id)!)}</span>}
          </div>
        );
      }}
    />
    {folded.length > 0 && (
      <aside className={`explain${stacked ? " stacked" : ""}`} style={cardAt} aria-label="The smaller scopes">
        <span className="label">{folded.length} smaller scopes</span>
        <ul className="folded-scopes">
          {folded.map((id) => (
            <li key={id}>
              <button className="link" onClick={() => onFocus(id)}>{names.get(id)}</button> <span className="muted">{data.regions.find((r) => r.id === id)?.caption}</span>
            </li>
          ))}
        </ul>
      </aside>
    )}
    {/* An opened note has its own panel; the card would cover the place the map just flew to. */}
    {told && !guest && !(city && selected) && (
      <aside className={`explain${explained ? "" : " folded"}${stacked ? " stacked" : ""}`} style={cardAt} aria-live="polite" aria-label={`What ${told.name} holds`}>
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
