// SPDX-License-Identifier: MIT
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, DREAMS_PAGE } from "./api";
import { regionId } from "./canopyData";
import { CanopyView } from "./CanopyView";
import { TRUST_COLOR } from "./colors";
import { DetailPanel } from "./DetailPanel";
import { dreamingLine, Journal, touched } from "./Journal";
import { cityGraph, isCity, notesIn, spanOf, unitOf } from "./cityData";
import { forceGraphSlice } from "./forceGraphSlice";
import { GRAPH_LIMIT } from "./graphPath";
import { READINGS, type ReadingId, readCity, readGraph } from "./readings";
import { decodeView, encodeView, openedHash } from "./viewLink";
import type { DreamChange, Graph, GraphNode, MapCell, Me, SearchResult, Wall } from "./types";
import { Bloom } from "./Bloom";
import { Walls } from "./Walls";
import { Orders } from "./Orders";
import { Checklist } from "./Checklist";
import { FolderImport, fromDrop, fromInput, type Picked } from "./FolderImport";
import { offlineFile } from "./offline";
import viewerHtml from "./viewer.html?raw";

const reducedMotion = typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// The force graph is the previous view; it loads only when someone switches to it.
const MemoryGraph = lazy(() => import("./MemoryGraph").then((m) => ({ default: m.MemoryGraph })));

type View = "grove" | "graph";
const VIEW_KEY = "rhizome:view";
const savedView = (): View => {
  try {
    return localStorage.getItem(VIEW_KEY) === "graph" ? "graph" : "grove";
  } catch {
    return "grove";
  }
};
/** How long the lens takes to close. */
const LENS_MS = reducedMotion ? 0 : 650;
/** Steps of the time slider; the last step shows everything. */
const TIME_STEPS = 1000;
/** The view a link asked for (viewLink.ts). Read once: afterwards the address follows the view, not the other way. */
const opened = decodeView(openedHash());
const openedReading = READINGS.find((r) => r.id === opened.reading)?.id;

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The notes with their links, up to GRAPH_LIMIT: the whole of a small memory, a part of a large one (only the graph view draws that). */
  const [graph, setGraph] = useState<Graph | null>(null);
  /** Every scope, topic and building with its counts. A large memory's map is drawn from them (cityData.ts). */
  const [cells, setCells] = useState<MapCell[] | null>(null);
  /**
   * The region someone opened, the region the lens is on, and on a large memory the scope whose own notes are on
   * the map. The lens waits for those notes, so a district opens once, in the shape it keeps.
   */
  const [wanted, setWanted] = useState<string | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const [district, setDistrict] = useState<{ scope: string; graph: Graph } | null>(null);
  /** Notes someone asked for by name (search hits, the open note, the journal's changes), with their place. */
  const [asked, setAsked] = useState<ReadonlyMap<string, GraphNode>>(new Map());
  /** The person's walls: the map names them on the projects they hold. Empty while walls are off. */
  const [walls, setWalls] = useState<Wall[]>([]);
  const [scopes, setScopes] = useState<string[] | null>(opened.scopes ?? null);
  const [selected, setSelected] = useState<string | null>(opened.note ?? null);
  const [query, setQuery] = useState(opened.q ?? "");
  const [result, setResult] = useState<SearchResult | null>(null);
  const [searching, setSearching] = useState(false);
  /** The words of the search that is shown: the view link carries them. */
  const [searched, setSearched] = useState("");
  const [reviewOnly, setReviewOnly] = useState(opened.review === true);
  const [notice, setNotice] = useState<string | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  // A folder the person dropped or picked, waiting to be brought in (FolderImport).
  const [importing, setImporting] = useState<{ name: string; files: Picked[] } | null>(null);
  const [dragging, setDragging] = useState(false);
  const folderInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // React does not know the folder picker's attribute; set it on the element.
    folderInput.current?.setAttribute("webkitdirectory", "");
  });
  const [view, setView] = useState<View>(opened.view ?? savedView);
  const [depth, setDepth] = useState(opened.depth ?? 0);
  const [timeStep, setTimeStep] = useState(Math.min(opened.time ?? TIME_STEPS, TIME_STEPS));
  /** The dream journal while it is open, newest change first, and whether earlier changes may follow. */
  const [journal, setJournal] = useState<{ changes: DreamChange[]; more: boolean } | null>(null);
  /** The checklist before a handover while it is open, and the project it looks at (null: the one written to last). */
  const [checking, setChecking] = useState<{ scope: string | null } | null>(null);
  const [readingId, setReadingId] = useState<ReadingId>(openedReading ?? "glance");
  const [picked, setOnly] = useState<ReadonlySet<string>>(() => new Set(openedReading ? opened.only : []));

  const chooseView = (v: View) => {
    setView(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      // Private mode: the choice lasts for this visit.
    }
  };

  const load = useCallback(async () => {
    try {
      const m = await api.me();
      setMe(m);
      if (m.linked) {
        // Walls are an extra on the map: without them (off, or an older server) it shows as before.
        const whole = (m.stats?.notes ?? 0) <= GRAPH_LIMIT;
        const [map, w, g] = await Promise.all([api.map(scopes ?? undefined), api.walls().catch(() => ({ walls: [] as Wall[] })), whole ? api.graph(scopes ?? undefined) : null]);
        // A large memory's part that fits is drawn note by note, like a small memory.
        setGraph(g ?? (isCity(map.cells) ? null : await api.graph(scopes ?? undefined)));
        setCells(map.cells);
        setAsked(new Map());
        setWalls(w.walls ?? []);
      }
    } catch (e) {
      setError(String((e as Error).message));
    }
  }, [scopes]);

  useEffect(() => {
    void load();
  }, [load]);

  const city = cells !== null && isCity(cells);
  // The graph view of a large memory draws its most important part, loaded when someone looks at it.
  useEffect(() => {
    if (!city || view !== "graph" || graph) return;
    api.graph(scopes ?? undefined).then(setGraph, (e) => setNotice(String((e as Error).message)));
  }, [city, view, graph, scopes]);

  useEffect(() => {
    const scope = city ? cells.find((c) => c.level === "scope" && regionId(c.scope) === wanted)?.scope : undefined;
    let live = true;
    if (scope !== undefined) {
      api.district(scope).then(
        (graph) => {
          if (!live) return;
          setDistrict({ scope, graph });
          setFocus(wanted);
        },
        (e) => {
          if (!live) return;
          setNotice(String((e as Error).message));
          setWanted(null);
        },
      );
      return () => {
        live = false;
      };
    }
    setFocus(wanted);
    // Closed: the marks come back once the lens stands still.
    const t = setTimeout(() => setDistrict(null), LENS_MS);
    return () => clearTimeout(t);
  }, [city, cells, wanted]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchInput.current?.focus();
      }
      if (e.key === "Escape") {
        setSelected(null);
        setResult(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(t);
  }, [notice]);

  const search = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const q = query.trim();
    if (!q) {
      setResult(null);
      return;
    }
    setSearching(true);
    try {
      setResult(await api.search(q, scopes ?? undefined));
      setSearched(q);
      setSelected(null);
    } catch (err) {
      setNotice(String((err as Error).message));
    } finally {
      setSearching(false);
    }
  };

  // The ids a search, the journal or a link names. On a large memory the map asks where they stand.
  const named = useMemo(() => {
    if (!city) return [];
    const hit = (result?.items ?? []).map((i) => (i.kind === "note" ? i.id : i.episodeId));
    return [...new Set([selected, ...hit, ...(journal ? touched(journal.changes) : [])].filter((id): id is string => Boolean(id)))].slice(0, 100);
  }, [city, selected, result, journal]);
  useEffect(() => {
    const unknown = named.filter((id) => !asked.has(id));
    if (unknown.length === 0) return;
    let live = true;
    // What is not on the map (an entity, a note that is gone) is simply not marked on it.
    api.nodes(unknown).then((g) => {
      const placed = g.nodes.filter((n) => n.type !== "entity");
      if (live && placed.length) setAsked((before) => new Map([...before, ...placed.map((n) => [n.id, n] as const)]));
    }, () => {});
    return () => {
      live = false;
    };
  }, [named, asked]);

  const [now] = useState(() => Date.now());
  const marks = useMemo(() => (city ? cityGraph(cells, null, [], now) : null), [city, cells, now]);
  /** What the current view draws from: the notes, or on a large memory's map its marks and what is opened or asked for. */
  const base = useMemo(
    () => (city && view === "grove" ? cityGraph(cells, district, named.flatMap((id) => asked.get(id) ?? []), now) : graph),
    [city, view, cells, district, named, asked, graph, now],
  );

  const visible = useMemo(() => {
    if (!base || !reviewOnly) return base;
    const graph = base;
    const keep = new Set(graph.nodes.filter((n) => n.status === "disputed").map((n) => n.id));
    for (const e of graph.edges) {
      if (e.kind !== "contradicts") continue;
      if (keep.has(e.source)) keep.add(e.target);
      if (keep.has(e.target)) keep.add(e.source);
    }
    return { ...graph, nodes: graph.nodes.filter((n) => keep.has(n.id)), edges: graph.edges.filter((e) => keep.has(e.source) && keep.has(e.target)) };
  }, [base, reviewOnly]);
  // The force graph settles with synchronous ticks; it draws the most important part, the grove all of it.
  const forceGraph = useMemo(() => (visible ? forceGraphSlice(visible) : visible), [visible]);
  const drawn = view === "graph" ? forceGraph : base;

  // Search hits with their best score: the grove grows the scopes with hits, the graph only lights them.
  const hits = useMemo(() => {
    if (!result || !base) return null;
    const ids = new Set(base.nodes.map((n) => n.id));
    const out = new Map<string, number>();
    for (const i of result.items) {
      const id = ids.has(i.id) ? i.id : i.episodeId && ids.has(i.episodeId) ? i.episodeId : null;
      if (id) out.set(id, Math.max(out.get(id) ?? 0, Math.max(0.05, i.score ?? 0)));
    }
    return out;
  }, [result, base]);
  const highlight = useMemo(() => (hits ? new Set(hits.keys()) : null), [hits]);

  const timeRange = useMemo(() => {
    if (city && view === "grove") return spanOf(cells);
    const ts = (visible?.nodes ?? []).map((n) => (n.t ? Date.parse(n.t) : Number.NaN)).filter(Number.isFinite);
    return ts.length ? ([Math.min(...ts), Math.max(...ts)] as const) : null;
  }, [visible, city, view, cells]);
  const time = timeRange && timeStep < TIME_STEPS ? timeRange[0] + ((timeRange[1] - timeRange[0]) * timeStep) / TIME_STEPS : null;

  const reading = useMemo(
    () => (!visible ? null : marks && cells && view === "grove" ? readCity(visible, marks, cells, readingId, Date.now(), walls) : readGraph(visible, readingId, Date.now(), walls)),
    [visible, marks, cells, view, readingId, walls],
  );
  // A picked class whose last node left the map (another scope, the review filter) no longer dims anything.
  const only = useMemo<ReadonlySet<string>>(() => new Set(reading ? reading.swatches.filter((s) => picked.has(s.key)).map((s) => s.key) : []), [reading, picked]);
  const chooseReading = (id: ReadingId) => {
    setReadingId(id);
    setOnly(new Set());
  };
  const toggleOnly = (key: string) => {
    const next = new Set(only);
    if (!next.delete(key)) next.add(key);
    setOnly(next);
  };

  const toggleScope = (s: string) => {
    const all = me?.scopes ?? [];
    const current = scopes ?? all;
    const next = current.includes(s) ? current.filter((x) => x !== s) : [...current, s];
    setScopes(next.length === all.length ? null : next);
  };

  const openJournal = async () => {
    try {
      const { changes } = await api.dreams();
      setJournal({ changes, more: changes.length === DREAMS_PAGE });
      setChecking(null);
      setSelected(null);
      setResult(null);
    } catch (err) {
      setNotice(String((err as Error).message));
    }
  };
  const earlierDreams = async () => {
    const oldest = journal?.changes.at(-1);
    if (!journal || !oldest) return;
    try {
      const { changes } = await api.dreams(oldest.seq);
      setJournal({ changes: [...journal.changes, ...changes], more: changes.length === DREAMS_PAGE });
    } catch (err) {
      setNotice(String((err as Error).message));
    }
  };
  const undoDream = async (seq: number) => {
    const action = journal?.changes.find((c) => c.seq === seq)?.action;
    try {
      await api.undoDream(seq);
      setNotice(action === "import" ? "Taken back. The notes of this import are deleted; the folder can be brought in again." : action === "move" ? "Taken back. The note is in its project again." : "Taken back. The notes are as they were, and dreaming will not propose this again.");
      await Promise.all([openJournal(), load()]);
    } catch (err) {
      // The notes have moved on since: the server says what stands in the way, in a few words.
      setNotice(`This change cannot be taken back: ${(err as Error).message}.`);
    }
  };
  const toggleChecklist = () => {
    const projects = scopes?.filter((s) => s.startsWith("project:"));
    setChecking(checking ? null : { scope: projects?.length === 1 ? projects[0]! : null });
    setJournal(null);
    setImporting(null);
    setSelected(null);
    setResult(null);
  };
  const openFolder = (picked: { name: string; files: Picked[] }) => {
    setImporting(picked);
    setChecking(null);
    setJournal(null);
    setSelected(null);
    setResult(null);
  };
  const isFileDrag = (e: React.DragEvent) => e.dataTransfer.types.includes("Files");
  const onDrop = async (e: React.DragEvent) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    setDragging(false);
    try {
      openFolder(await fromDrop(e.dataTransfer));
    } catch (err) {
      setNotice(`The folder could not be read: ${(err as Error).message}`);
    }
  };
  const answerDream = async (seq: number, apply: boolean) => {
    try {
      await api.answerDream(seq, apply);
      setNotice(apply ? "Done. The change is in the journal and can be taken back like any other." : "Left as it is. Dreaming will not ask this again.");
    } catch (err) {
      // The notes have moved on since the question: the server says what stands in the way.
      setNotice(`This question is closed: ${(err as Error).message}.`);
    }
    await Promise.all([openJournal(), load()]);
  };
  const answerReason = async (seq: number, content?: string) => {
    try {
      await api.answerReason(seq, content);
      setNotice(content === undefined ? "Kept. The decision stands." : "Revised. The new decision took the place of the old one, which stays in its history.");
    } catch (err) {
      setNotice(`The decision was not changed: ${(err as Error).message}.`);
    }
    await Promise.all([openJournal(), load()]);
  };
  // The notes the journal's changes touched, as far as they are on the map.
  const dreamt = useMemo(() => {
    if (!journal || !base) return null;
    const ids = new Set(base.nodes.map((n) => n.id));
    return new Set([...touched(journal.changes)].filter((id) => ids.has(id)));
  }, [journal, base]);

  // A link asked for the journal or a search: open them once the memory is there. A note it names is already open.
  const linked = me?.linked === true;
  useEffect(() => {
    if (!linked) return;
    const note = opened.note ?? null;
    if (opened.journal) void openJournal().then(() => setSelected(note));
    else if (opened.q) void search().then(() => setSelected(note));
    // Once per visit: the link is read when the memory first loads.
  }, [linked]);

  // The address follows the view, so the address bar always holds the link to what is on screen.
  const fragment = encodeView({
    view,
    reading: readingId,
    only: [...only],
    scopes,
    depth,
    time: timeStep < TIME_STEPS ? timeStep : null,
    review: reviewOnly,
    note: selected,
    journal: Boolean(journal),
    q: result ? searched : "",
  });
  useEffect(() => {
    if (!linked) return;
    const t = setTimeout(() => window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${fragment ? `#${fragment}` : ""}`), 200);
    return () => clearTimeout(t);
  }, [fragment, linked]);
  const copyLink = async () => {
    const url = `${window.location.origin}${window.location.pathname}${window.location.search}${fragment ? `#${fragment}` : ""}`;
    try {
      await navigator.clipboard.writeText(url);
      setNotice("Link to this view copied. It holds no memory content: whoever opens it signs in and sees what they may see.");
    } catch {
      setNotice("Copying is not allowed here. The address bar holds the link to this view.");
    }
  };

  const reflect = async () => {
    try {
      await api.reflect();
      setNotice("Reflection started. New links, entities and summaries show up in a minute or two.");
      // Pick up the new edges without a manual reload.
      for (const ms of [45_000, 120_000]) setTimeout(() => void load(), ms);
    } catch (err) {
      setNotice(String((err as Error).message));
    }
  };

  if (error) {
    return (
      <div className="center-message">
        <Wordmark />
        <p>The explorer could not load: {error}</p>
        <button className="btn" onClick={() => window.location.reload()}>Try again</button>
      </div>
    );
  }
  if (!me) return <div className="center-message"><Wordmark /><p className="label">loading memory</p></div>;
  if (!me.linked) {
    return (
      <div className="center-message">
        <Wordmark />
        <p>You're signed in as <strong>{me.email}</strong>, but no memory belongs to this account yet.</p>
        <Footer signOut={me.signOut} account={me.account} />
      </div>
    );
  }

  const stats = me.stats;
  const empty = base && base.nodes.length === 0;

  return (
    <div
      className="app"
      onDragOver={(e) => {
        if (!isFileDrag(e)) return;
        e.preventDefault();
        if (!dragging) setDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target || !e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(e) => void onDrop(e)}
    >
      {dragging && (
        <div className="drop-zone" aria-hidden="true">
          <p>Drop a folder to bring its Markdown and text files in</p>
        </div>
      )}
      <div className="stage">
        {cells && visible && reading && visible.nodes.length > 0 && view === "grove" && (
          <CanopyView
            graph={visible}
            cells={cells}
            city={city}
            review={reviewOnly}
            opened={district?.scope ?? null}
            wanted={wanted}
            focus={focus}
            onFocus={setWanted}
            highlight={hits}
            changed={dreamt}
            walls={walls}
            selected={selected}
            onSelect={setSelected}
            reducedMotion={reducedMotion}
            rightPanel={Boolean(selected || result || journal || checking)}
            depth={depth}
            onDepthChange={setDepth}
            time={time}
            reading={reading}
            only={only}
          />
        )}
        {forceGraph && forceGraph.nodes.length > 0 && view === "graph" && (
          <Suspense fallback={<p className="center-message label">loading graph</p>}>
            <MemoryGraph graph={forceGraph} highlight={highlight} selected={selected} onSelect={setSelected} reducedMotion={reducedMotion} rightPanel={Boolean(selected || result)} />
          </Suspense>
        )}
        {empty && (
          <div className="empty">
            <p className="label">nothing remembered yet</p>
            <p>Give an agent an API key and let it write its first episode, or note something about yourself on the left.</p>
          </div>
        )}
      </div>

      <header className="bar">
        <Wordmark />
        <form className="search" onSubmit={search} role="search">
          <input
            ref={searchInput}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Ask your memory, e.g. which license do my projects use?"
            aria-label="Search memory"
          />
          <kbd>⌘K</kbd>
          <button className="btn" type="submit" disabled={searching}>{searching ? "Searching" : "Search"}</button>
        </form>
        <div className="who">
          <button className="btn ghost" onClick={() => (journal ? setJournal(null) : void openJournal())} aria-pressed={Boolean(journal)} title="What dreaming changed in your memory, why, and the way to take a change back">Dream journal{stats?.questions ? ` · ${stats.questions} ${stats.questions === 1 ? "question" : "questions"}` : ""}</button>
          {(me.scopes ?? []).some((s) => s.startsWith("project:")) && <button className="btn ghost narrow" onClick={toggleChecklist}>Before you hand over</button>}
          <button className="btn ghost" onClick={() => folderInput.current?.click()} title="Bring in a folder of Markdown and text files as notes. You can also drop a folder anywhere on the page.">Bring in a folder</button>
          <input
            ref={folderInput}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files?.length) openFolder(fromInput(e.target.files));
              e.target.value = "";
            }}
          />
          <button className="btn ghost" onClick={() => void copyLink()} title="Copy a link that opens the map as it is now: reading, scopes, depth, time, the open note. The link holds no memory content.">Copy link</button>
          <button className="btn ghost" onClick={reflect} title="Merge duplicates, link related notes, tag the projects and tools they name, and rewrite the summaries now">Reflect now</button>
          <span className="label">{me.email}</span>
        </div>
      </header>

      <aside className="side">
        <section>
          <h2 className="label">view</h2>
          <div className="chips" role="group" aria-label="View">
            <button className={`chip${view === "grove" ? " on" : ""}`} aria-pressed={view === "grove"} onClick={() => chooseView("grove")}>grove</button>
            <button className={`chip${view === "graph" ? " on" : ""}`} aria-pressed={view === "graph"} onClick={() => chooseView("graph")}>graph</button>
          </div>
          {view === "grove" && (
            <div className="dials">
              <label>
                <span className="label">canopy · below ground</span>
                <input type="range" min={0} max={1} step={0.01} value={depth} onChange={(e) => setDepth(Number(e.target.value))} aria-label="Depth: canopy to below ground" />
              </label>
              {timeRange && (
                <label>
                  <span className="label">{time === null ? "all time" : `until ${new Date(time).toLocaleDateString()}`}</span>
                  <input type="range" min={0} max={TIME_STEPS} step={1} value={timeStep} onChange={(e) => setTimeStep(Number(e.target.value))} aria-label="Time: show memory as it was" />
                </label>
              )}
            </div>
          )}
        </section>
        <section>
          <h2 className="label">scopes</h2>
          <div className="chips">
            {(me.scopes ?? []).map((s) => (
              <button key={s} className={`chip${!scopes || scopes.includes(s) ? " on" : ""}`} onClick={() => toggleScope(s)}>
                {s}
              </button>
            ))}
          </div>
        </section>
        {stats && stats.disputed > 0 && (
          <section>
            <button className={`review${reviewOnly ? " on" : ""}`} onClick={() => setReviewOnly(!reviewOnly)}>
              <span className="seed" /> {stats.disputed} {stats.disputed === 1 ? "memory contradicts" : "memories contradict"} another one
              <span className="muted">{reviewOnly ? "Show everything" : "Review"}</span>
            </button>
          </section>
        )}
        {stats?.modelsOff && (
          <section>
            <p className="muted">
              This memory runs without a language model. Notes, keyword search, the map, import and export work as usual. Turned off: notes drawn
              from conversations, records, settling contradictions, dreaming, nightly summaries and meaning-based search.
              {stats.pendingVectors > 0 && ` ${stats.pendingVectors} ${stats.pendingVectors === 1 ? "note waits" : "notes wait"} to be made searchable by meaning once a model is on again.`}
            </p>
          </section>
        )}
        {stats?.dreaming && (
          <section>
            <p className="muted">{dreamingLine(stats.dreaming)}</p>
          </section>
        )}
        {stats?.compute && stats.compute.jobs_waiting > 0 && (
          <section>
            <p className="muted">
              {stats.compute.jobs_waiting} background {stats.compute.jobs_waiting === 1 ? "job waits" : "jobs wait"} for a dreamer
              {stats.compute.dreamers.length ? "" : ". None has connected yet"}.
              {stats.compute.dreamers.length > 0 && stats.compute.unserved.map((u) => (u.needs_context ? ` ${u.open} ${u.class} ${u.open === 1 ? "thought is" : "thoughts are"} too large for your dreamers (${u.why}).` : ` No dreamer of yours can do ${u.class} (${u.why}).`)).join("")}
              {stats.compute.dreamers
                .filter((d) => d.holding > 0 && d.holding_since && Date.now() - Date.parse(d.holding_since) > 30 * 60_000)
                .map((d) => ` ${d.name} has held ${d.holding} ${d.holding === 1 ? "thought" : "thoughts"} for more than half an hour without an answer.`)
                .join("")}
              {stats.compute.stuck > 0 && ` ${stats.compute.stuck} could not be read by the dreamer's model and ${stats.compute.stuck === 1 ? "waits" : "wait"} for another model or version.`}
            </p>
          </section>
        )}
        {view === "grove" && reading ? (
          <section>
            <h2 className="label">read as</h2>
            <div className="chips" role="group" aria-label="What the colours show">
              {/* "care" only where dreaming has read a note, "walls" only where a wall stands: otherwise each would show one grey class. */}
              {READINGS.filter((r) => r.id === readingId || (r.id !== "care" || base?.nodes.some((n) => n.dreamed_at)) && (r.id !== "wall" || walls.length > 0)).map((r) => (
                <button key={r.id} className={`chip${readingId === r.id ? " on" : ""}`} aria-pressed={readingId === r.id} onClick={() => chooseReading(r.id)}>{r.name}</button>
              ))}
            </div>
            <p className="muted reading-says">{READINGS.find((r) => r.id === readingId)?.says}</p>
            <ul className="legend pick" aria-label="Legend. Pick an entry to dim everything else.">
              {reading.swatches.map((s) => (
                <li key={s.key}>
                  <button className={only.size > 0 && !only.has(s.key) ? "off" : ""} aria-pressed={only.has(s.key)} onClick={() => toggleOnly(s.key)}>
                    <i className={s.shape === "diamond" ? "diamond" : ""} style={{ background: s.color }} />
                    <span>{s.label}</span>
                    <span className="label">{s.about ? "≈ " : ""}{s.count.toLocaleString()}</span>
                  </button>
                </li>
              ))}
              <li className="static"><i className="ring" />shared by several scopes, below ground</li>
            </ul>
            {only.size > 0 && <button className="link" onClick={() => setOnly(new Set())}>Show everything</button>}
          </section>
        ) : (
          <section>
          <h2 className="label">legend</h2>
          <ul className="legend">
            <li><i style={{ background: TRUST_COLOR.user_explicit }} />you said it</li>
            <li><i style={{ background: TRUST_COLOR.user_confirmed }} />you confirmed it</li>
            <li><i style={{ background: TRUST_COLOR.agent_inference }} />an agent concluded it</li>
            <li><i className="diamond" />conversation</li>
            <li><i style={{ background: "#1A1216" }} />person, project or tool</li>
            {view === "grove" && <li><i className="ring" />shared by several scopes, below ground</li>}
          </ul>
          </section>
        )}
        {stats && (
          <section>
            <h2 className="label">memory</h2>
            <dl className="stats">
              <dt>notes</dt><dd>{stats.notes}</dd>
              <dt>conversations</dt><dd>{stats.episodes}</dd>
              <dt>entities</dt><dd>{stats.entities}</dd>
              <dt>links</dt><dd>{stats.links}</dd>
              <dt>replaced</dt><dd>{stats.superseded}</dd>
              <dt>last reflection</dt><dd>{stats.lastReflection ? new Date(Number(stats.lastReflection)).toLocaleDateString() : "never"}</dd>
            </dl>
          </section>
        )}
        {(me.scopes ?? []).some((s) => s.startsWith("project:")) && (
          <section>
            <h2 className="label">before you hand over</h2>
            <p className="muted small">See what somebody else would find in one of your projects, and what is still only in your head.</p>
            <button
              className="btn ghost"
              aria-pressed={checking !== null}
              onClick={toggleChecklist}
            >
              {checking ? "Close the checklist" : "Look through a project"}
            </button>
          </section>
        )}
        <Walls scopes={me.scopes ?? []} onNotice={setNotice} onChanged={() => void load()} />
        <Orders onNotice={setNotice} />
        <Remember scopes={me.scopes ?? []} onSaved={() => { setNotice("Saved. It shows up in the graph after a short moment."); setTimeout(load, 2500); }} />
        <Footer signOut={me.signOut} account={me.account} onExportError={setNotice} />
      </aside>

      {result && !selected && (
        <section className="results" aria-live="polite">
          <header>
            <span className="label">
              {result.items.length} results · {result.totalMs} ms · vector {result.sources.vector ?? 0} · text {result.sources.fts ?? 0}
            </span>
            <button className="close" onClick={() => setResult(null)} aria-label="Close results">×</button>
          </header>
          {result.items.length === 0 && <p className="muted">Nothing matches. Try other words, or include more scopes.</p>}
          <ol>
            {result.items.map((i) => (
              <li key={i.id}>
                <button onClick={() => setSelected(highlight?.has(i.id) ? i.id : (i.episodeId ?? i.id))}>
                  <span className="score" style={{ width: `${Math.round((i.score ?? 0) * 100)}%` }} />
                  <span className="meta label">{i.kind === "note" ? i.noteKind : "conversation"} · {i.scope} · {(i.score ?? 0).toFixed(2)}</span>
                  <span className="text">{i.content}</span>
                </button>
              </li>
            ))}
          </ol>
        </section>
      )}

      {importing && !selected && !result && !journal && (
        <FolderImport
          key={importing.name + importing.files.length}
          name={importing.name}
          files={importing.files}
          onClose={() => setImporting(null)}
          onDone={(added) => {
            if (added) void load();
          }}
        />
      )}

      {journal && !selected && !result && <Journal changes={journal.changes} more={journal.more} onMore={earlierDreams} onSelect={setSelected} onUndo={undoDream} onAnswer={answerDream} onAnswerReason={answerReason} onClose={() => setJournal(null)} />}

      {checking && !selected && !result && !journal && (
        <Checklist
          scope={checking.scope}
          onScope={(scope) => setChecking({ scope })}
          onSelect={setSelected}
          onChanged={(msg) => {
            setNotice(msg);
            void load();
          }}
          onError={setNotice}
          onClose={() => setChecking(null)}
        />
      )}

      {selected && (
        <DetailPanel
          id={selected}
          onClose={() => setSelected(null)}
          onSelect={setSelected}
          onChanged={(msg) => {
            setNotice(msg);
            void load();
          }}
        />
      )}

      {city && view === "grove" && !district && <p className="truncated label">{notesIn(cells).toLocaleString()} notes · one leaf stands for about {unitOf(notesIn(cells)).toLocaleString()} · open a district to see its own</p>}
      {(!city || view === "graph") && drawn?.truncated && <p className="truncated label">showing the {drawn.nodes.filter((n) => n.type === "note").length} most important notes</p>}
      {notice && <div className="toast" role="status">{notice}</div>}
    </div>
  );
}

function Wordmark() {
  return (
    <a className="wordmark" href="/" aria-label="rhizome">
      <Bloom size={30} />
      <span>rhizome<i>.</i></span>
    </a>
  );
}

function Footer({ signOut, account, onExportError }: { signOut?: string | null; account?: string | null; onExportError?: (message: string) => void }) {
  const [exporting, setExporting] = useState(false);
  // Everything this memory holds as one JSON file: notes, summaries, raw conversations, walls, standing orders, activity log.
  // "file": one HTML file with the export inside that opens offline in any browser; "json": the export alone.
  const exportMemory = async (as: "file" | "json") => {
    setExporting(true);
    try {
      const data = await api.exportAll();
      const day = new Date().toISOString().slice(0, 10);
      const blob = as === "file"
        ? new Blob([offlineFile(viewerHtml, data)], { type: "text/html" })
        : new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = as === "file" ? `rhizome-memory-${day}.html` : `rhizome-export-${day}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      onExportError?.(String((err as Error).message));
    } finally {
      setExporting(false);
    }
  };
  // The page's policy allows no form posts: sign out with fetch, then follow the server to stem's sign-out.
  const leave = async () => {
    const res = await fetch(signOut!, { method: "POST", credentials: "same-origin", headers: { "x-rhizome": "1" } }).catch(() => null);
    const { location } = ((await res?.json().catch(() => ({}))) ?? {}) as { location?: string };
    window.location.assign(location && /^(https?:\/\/|\/(?![/\\]))/.test(location) ? location : "/");
  };
  return (
    <footer className="foot">
      <a href="/privacy">Privacy</a> · <a href="/imprint">Imprint</a> · <a href="https://github.com/shiftbloom-studio/rhizome">MIT</a>
      {account && (
        <>
          {" · "}
          <a href={account} rel="noreferrer">stem account</a>
        </>
      )}
      {onExportError && (
        <>
          {" · "}
          <button type="button" className="link" onClick={() => void exportMemory("file")} disabled={exporting} title="Download everything in your memory as one file that opens offline in any browser">{exporting ? "Exporting" : "Export my memory"}</button>
          {" or as "}
          <button type="button" className="link" onClick={() => void exportMemory("json")} disabled={exporting} title="The same export as plain JSON, for scripts and imports">JSON</button>
          {" · audit trail as "}
          <a href="/ui/api/audit/export" download title="Every read, write, forget and change with its time and agent, as ids and counts without memory text">CSV</a>
          {" or "}
          <a href="/ui/api/audit/export?format=jsonl" download title="The same audit trail, one JSON object per line">JSON Lines</a>
        </>
      )}
      {signOut && (
        <>
          {" · "}
          <button type="button" className="link" onClick={leave}>Sign out</button>
        </>
      )}
    </footer>
  );
}

function Remember({ scopes, onSaved }: { scopes: string[]; onSaved: () => void }) {
  const [text, setText] = useState("");
  const [scope, setScope] = useState("profile");
  const [kind, setKind] = useState("preference");
  const [busy, setBusy] = useState(false);
  const options = scopes.includes("profile") ? scopes : ["profile", ...scopes];
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    try {
      await api.remember(text.trim(), scope, kind);
      setText("");
      onSaved();
    } finally {
      setBusy(false);
    }
  };
  return (
    <section>
      <h2 className="label">remember</h2>
      <form className="remember" onSubmit={save}>
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} placeholder="Something every agent should know about you" maxLength={8000} />
        <div className="row">
          <select value={scope} onChange={(e) => setScope(e.target.value)} aria-label="Scope">
            {options.map((s) => <option key={s}>{s}</option>)}
          </select>
          <select value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Kind">
            {["preference", "decision", "fact", "learning", "note"].map((k) => <option key={k}>{k}</option>)}
          </select>
          <button type="submit" className="btn" disabled={busy || !text.trim()}>Save note</button>
        </div>
      </form>
    </section>
  );
}
