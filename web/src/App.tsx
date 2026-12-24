// SPDX-License-Identifier: MIT
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { api, DREAMS_PAGE } from "./api";
import { regionId } from "./canopyData";
import { CanopyView } from "./CanopyView";
import { TRUST_COLOR } from "./colors";
import { DetailPanel } from "./DetailPanel";
import { dreamingLine, Journal, limitedLine, touched } from "./Journal";
import { cityGraph, isCity, notesIn, unitOf } from "./cityData";
import { Dial } from "./Dial";
import { FLOORS, onFloor } from "./look";
import { forceGraphSlice } from "./forceGraphSlice";
import { GRAPH_LIMIT } from "./graphPath";
import { type Asked, dayOf, endOfDay, lastVisit, type Moment, sayDay, stillHere } from "./moment";
import { READINGS, type ReadingId, readCity, readGraph } from "./readings";
import { decodeView, encodeView, openedHash } from "./viewLink";
import type { DreamChange, Floor, Graph, GraphNode, MapAnswer, MapCell, MapLines, Me, MemoryItem, SearchResult, Wall } from "./types";
import { Activity } from "./Activity";
import { Bloom } from "./Bloom";
import { Walls } from "./Walls";
import { Keys } from "./Keys";
import { Orders } from "./Orders";
import { Rules } from "./Rules";
import { ReasonDraft } from "./Decision";
import { Questions } from "./Questions";
import { Sharing } from "./Sharing";
import { ClaimCounts, type Counted } from "./ClaimCounts";
import { Connections } from "./Connections";
import { Checklist } from "./Checklist";
import { KeepBookmark } from "./Keep";
import { FirstVisit, isBlank } from "./FirstVisit";
import { MemoryPaste } from "./MemoryPaste";
import { FolderImport, fromDrop, type Picked } from "./FolderImport";
import { offlineFile } from "./offline";
import { changesHash } from "./since";
import { paperHash } from "./paper";
import { vaultZip } from "./vault";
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
/** Whether the changes since the last visit are marked: yes, until someone hides them. */
const MARKING_KEY = "rhizome:marking";
const savedMarking = (): boolean => {
  try {
    return localStorage.getItem(MARKING_KEY) !== "off";
  } catch {
    return true;
  }
};

/** What is on screen, all of one time: a day's counts never stand next to another day's notes. */
interface Shown extends Asked {
  /** Every scope, topic and building with its counts. A large memory's map is drawn from them (cityData.ts). */
  cells: MapCell[];
  /** The notes with their links, up to GRAPH_LIMIT: the whole of a small memory, a part of a large one (only the graph view draws that). */
  graph: Graph | null;
  /** Too many notes today to draw one by one. A past day is drawn the same way, so the map keeps its shape while the dial turns. */
  city: boolean;
  /** The key statements with their words, for the top floor of a large memory. */
  statements: GraphNode[];
  /** The floors above the ground today's memory has. A past day keeps them, empty or not, so the stack does not jump. */
  raised: Floor[];
  first: MapAnswer["first"];
}
const NO_FLOORS: Floor[] = [];

/** An opened district's own notes, and the picture they belong to. */
interface District {
  scope: string;
  graph: Graph;
  of: readonly MapCell[];
}

/** The view a link asked for (viewLink.ts). Read once: afterwards the address follows the view, not the other way. */
const opened = decodeView(openedHash());
const openedReading = READINGS.find((r) => r.id === opened.reading)?.id;

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState<Shown | null>(null);
  /** Counts up when the memory changed: the picture is asked for again. */
  const [version, setVersion] = useState(0);
  /** The past day the reader set, or null for today. The map follows when that day has arrived (`shown.past`). */
  const [moment, setMoment] = useState<Moment | null>(opened.past && opened.past.day < dayOf(Date.now()) ? opened.past : null);
  /** Counts up when the day is left from outside the dial, which then starts anew. */
  const [dialReset, setDialReset] = useState(0);
  const [visit, setVisit] = useState(lastVisit);
  const [marking, setMarking] = useState(savedMarking);
  /**
   * The region someone opened, the region the lens is on, and on a large memory the scope whose own notes are on
   * the map. The lens waits for those notes, so a district opens once, in the shape it keeps.
   */
  const [wanted, setWanted] = useState<string | null>(null);
  const [counted, setCounted] = useState<Counted | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const [district, setDistrict] = useState<District | null>(null);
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
  /** Up to 900 px the header's buttons and the side panel are one menu, and "Write a note" shows its form alone. Wider, both always stand. */
  const [menu, setMenu] = useState<"all" | "note" | null>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const noteButton = useRef<HTMLButtonElement>(null);
  const side = useRef<HTMLElement>(null);
  // What the person dropped or picked, waiting to be brought in (FolderImport). Without files: the panel to pick them in, or with `paste` the one for an assistant's memories.
  const [importing, setImporting] = useState<{ name: string; files: Picked[]; paste?: boolean } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [view, setView] = useState<View>(opened.view ?? savedView);
  const [depth, setDepth] = useState(opened.depth ?? 0);
  const [floor, setFloor] = useState<Floor | null>(opened.floor ?? null);
  /** What runs below ground on a large memory, and the picture it belongs to. */
  const [lines, setLines] = useState<{ of: readonly MapCell[]; answer: MapLines } | null>(null);
  /** The dream journal while it is open, newest change first, and whether earlier changes may follow. */
  const [journal, setJournal] = useState<{ changes: DreamChange[]; more: boolean } | null>(null);
  /** An empty memory shows the first steps (FirstVisit.tsx) until the person asks for the map. */
  const [skipped, setSkipped] = useState(false);
  /** The questions that wait for the person, while their panel is open. */
  const [asking, setAsking] = useState<DreamChange[] | null>(null);
  /** The checklist before a handover while it is open, and the project it looks at (null: the one written to last). */
  const [checking, setChecking] = useState<{ scope: string | null } | null>(null);
  /** The panel with the person's rules for agents. A note or a search lies over it, so a half-written rule is kept. */
  const [ruling, setRuling] = useState(false);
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
      // Walls are an extra on the map: without them (off, or an older server) it shows as before.
      const m = await api.me();
      setMe(m);
      if (!m.linked) return;
      setWalls((await api.walls().catch(() => ({ walls: [] as Wall[] }))).walls ?? []);
      setVersion((v) => v + 1);
    } catch (e) {
      setError(String((e as Error).message));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // The visit lasts while the page is looked at. Someone who comes back to a tab left open starts a new one.
  useEffect(() => {
    const beat = () => {
      if (document.visibilityState === "visible") stillHere();
    };
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      const last = lastVisit();
      if (last === visit) return;
      setVisit(last);
      void load();
    };
    const t = setInterval(beat, 60_000);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [visit, load]);

  const cells = shown?.cells ?? null;
  const graph = shown?.graph ?? null;
  const city = shown?.city ?? false;
  const past = shown?.past ?? null;
  const since = marking && !moment ? visit : null;
  const whole = (me?.stats?.notes ?? 0) <= GRAPH_LIMIT;

  /** Today's map, kept while the dial turns: it says how a past day is drawn. */
  const today = useRef<{ version: number; scopes: string[] | null; map: MapAnswer } | null>(null);
  const loaded = useRef<{ district: District | null; shown: Shown | null }>({ district: null, shown: null });
  loaded.current = { district, shown };
  useEffect(() => {
    if (version === 0) return;
    let live = true;
    const asked: Asked = { past: moment, since };
    const picture = async () => {
      const kept = moment && today.current?.version === version && today.current.scopes === scopes ? today.current.map : null;
      const [now, then, notes] = await Promise.all([
        kept ?? api.map(scopes ?? undefined, { past: null, since }),
        moment ? api.map(scopes ?? undefined, asked) : null,
        whole ? api.graph(scopes ?? undefined, asked) : null,
      ]);
      const city = !whole && isCity(now.cells);
      const { cells, first } = then ?? now;
      const open = city ? loaded.current.district?.scope : undefined;
      // A large memory's part that fits is drawn note by note, like a small memory. An opened district changes with the map.
      const [graph, own] = await Promise.all([
        notes ?? (city ? null : api.graph(scopes ?? undefined, asked)),
        open !== undefined && cells.some((c) => c.scope === open) ? api.district(open, asked) : null,
      ]);
      if (!live) return;
      today.current = { version, scopes, map: now };
      const raised = (["summary", "statement"] as const).filter((f) => now.cells.some((c) => c.floors?.[f]));
      setShown({ ...asked, cells, graph, city, first, statements: (then ?? now).statements ?? [], raised });
      setDistrict(own && { scope: open!, graph: own, of: cells });
      setAsked(new Map());
    };
    picture().catch((e) => {
      if (!live) return;
      const message = String((e as Error).message);
      if (loaded.current.shown) setNotice(message);
      else setError(message);
    });
    return () => {
      live = false;
    };
  }, [version, scopes, moment, since, whole]);

  // The lines below ground are counted after the map is there: on a very large memory that takes a moment longer.
  useEffect(() => {
    if (!shown?.city) return;
    let live = true;
    api.lines(scopes ?? undefined, shown).then((answer) => live && setLines({ of: shown.cells, answer }), () => {});
    return () => {
      live = false;
    };
  }, [shown?.cells]);

  // The graph view of a large memory draws its most important part, loaded when someone looks at it.
  useEffect(() => {
    if (!shown?.city || view !== "graph" || shown.graph) return;
    api.graph(scopes ?? undefined, shown).then((graph) => setShown((s) => (s === shown ? { ...s, graph } : s)), (e) => setNotice(String((e as Error).message)));
  }, [shown, view, scopes]);

  useEffect(() => {
    const scope = shown?.city ? shown.cells.find((c) => c.level === "scope" && regionId(c.scope) === wanted)?.scope : undefined;
    let live = true;
    if (shown && scope !== undefined) {
      const own = loaded.current.district;
      if (own?.scope === scope && own.of === shown.cells) {
        setFocus(wanted);
        return;
      }
      api.district(scope, shown).then(
        (graph) => {
          if (!live) return;
          setDistrict({ scope, graph, of: shown.cells });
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
    // The cells stand for the picture: the graph view adding its notes to it opens nothing.
  }, [shown?.cells, wanted]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        flushSync(() => setMenu(null)); // an open menu hides the search
        searchInput.current?.focus();
      }
      if (e.key === "Escape") {
        // A dialog opened from the menu closes first, by itself.
        if (!document.querySelector("dialog[open]")) setMenu(null);
        setSelected(null);
        setResult(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // What was opened from the menu is what the person wants to see next.
  useEffect(() => setMenu(null), [selected, result, journal, asking, checking, importing, ruling]);
  // A window made wide shows the panel anyway, and the map behind it has to answer again. Made narrow, an open dialog
  // stays in sight only in the open menu: hidden with its button it would still block the page.
  useEffect(() => {
    const small = window.matchMedia("(max-width: 900px)");
    const onChange = () => setMenu(small.matches && document.querySelector(".who dialog[open]") ? "all" : null);
    small.addEventListener("change", onChange);
    return () => small.removeEventListener("change", onChange);
  }, []);
  // The keyboard goes where the eye goes: into the form, and back to the button that opened it or on to the panel that took its place.
  useEffect(() => {
    if (!menu) return;
    if (menu === "note") side.current?.querySelector<HTMLElement>(".remember textarea")?.focus();
    return () => {
      const panel = document.querySelector<HTMLElement>(":is(.results, .detail) .close");
      (panel ?? (menu === "note" ? noteButton : menuButton).current)?.focus();
    };
  }, [menu]);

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
    if (!shown) return;
    const unknown = named.filter((id) => !asked.has(id));
    if (unknown.length === 0) return;
    let live = true;
    // What is not on the map (an entity, a note that is gone) is simply not marked on it.
    api.nodes(unknown, shown).then((g) => {
      const placed = g.nodes.filter((n) => n.type !== "entity");
      if (live && placed.length) setAsked((before) => new Map([...before, ...placed.map((n) => [n.id, n] as const)]));
    }, () => {});
    return () => {
      live = false;
    };
  }, [named, asked, shown?.cells]);

  // Search reads today's memory. On a past day the list says which results the map does not know yet, or no longer.
  const [then, setThen] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => {
    setThen(null);
    const ids = [...new Set((result?.items ?? []).map((i) => (i.kind === "note" ? i.id : (i.episodeId ?? i.id))))].slice(0, 100);
    if (!shown?.past || ids.length === 0) return;
    let live = true;
    api.nodes(ids, shown).then((g) => live && setThen(new Set(g.nodes.map((n) => n.id))), () => {});
    return () => {
      live = false;
    };
  }, [result, shown?.cells]);

  const [arrived] = useState(() => Date.now());
  /** The moment the map stands at: ages count back from it. */
  const now = past ? endOfDay(past.day) : arrived;
  const marks = useMemo(() => (cells && city ? cityGraph(cells, null, [], now, shown?.statements) : null), [city, cells, now]);
  /** What the current view draws from: the notes, or on a large memory's map its marks and what is opened or asked for. */
  const base = useMemo(
    () => (cells && city && view === "grove" ? cityGraph(cells, district, named.flatMap((id) => asked.get(id) ?? []), now, shown?.statements) : graph),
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

  const reading = useMemo(
    () => (!visible ? null : marks && cells && view === "grove" ? readCity(visible, marks, cells, readingId, now, walls) : readGraph(visible, readingId, now, walls)),
    [visible, marks, cells, view, readingId, walls, now],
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
      setAsking(null);
      setChecking(null);
      setSelected(null);
      setResult(null);
    } catch (err) {
      setNotice(String((err as Error).message));
    }
  };
  // A note or a search lies over an open list: its button then brings the list back instead of closing it unseen.
  const covered = Boolean(selected || result);
  const openQuestions = async () => {
    try {
      setAsking((await api.questions()).changes);
      setJournal(null);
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
    let left = 0;
    try {
      // A large import goes in steps; each answer says how many notes are left.
      while ((left = (await api.undoDream(seq)).left ?? 0)) setNotice(`Taking the import back. ${left.toLocaleString()} ${left === 1 ? "note is" : "notes are"} left.`);
      setNotice(action === "import" ? "Taken back. The notes of this import are deleted; the files can be brought in again." : action === "move" ? "Taken back. The note is in its project again." : "Taken back. The notes are as they were, and dreaming will not propose this again.");
      await Promise.all([openJournal(), load()]);
    } catch (err) {
      // The notes have moved on since: the server says what stands in the way, in a few words.
      setNotice(left ? `Taking the import back stopped with ${left.toLocaleString()} ${left === 1 ? "note" : "notes"} left: ${(err as Error).message}. Choose Take back again to go on.` : `This change cannot be taken back: ${(err as Error).message}.`);
    }
  };
  const toggleRules = () => {
    setRuling(!ruling || covered);
    setChecking(null);
    setJournal(null);
    setAsking(null);
    setImporting(null);
    setSelected(null);
    setResult(null);
  };
  // Another panel was opened: it takes the place.
  useEffect(() => {
    if (checking || journal || asking || importing) setRuling(false);
  }, [checking, journal, asking, importing]);
  const toggleChecklist = () => {
    const projects = scopes?.filter((s) => s.startsWith("project:"));
    setChecking(checking ? null : { scope: projects?.length === 1 ? projects[0]! : null });
    setJournal(null);
    setAsking(null);
    setImporting(null);
    setSelected(null);
    setResult(null);
  };
  const openFolder = (picked: { name: string; files: Picked[]; paste?: boolean }) => {
    setImporting(picked);
    setChecking(null);
    setJournal(null);
    setAsking(null);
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
      setNotice(`This could not be read: ${(err as Error).message}`);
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
    await Promise.all([openQuestions(), load()]);
  };
  const answerReason = async (seq: number, content?: string) => {
    try {
      await api.answerReason(seq, content);
      setNotice(content === undefined ? "Kept. The decision stands." : "Revised. The new decision took the place of the old one, which stays in its history.");
    } catch (err) {
      setNotice(`The decision was not changed: ${(err as Error).message}.`);
    }
    await Promise.all([openQuestions(), load()]);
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
    floor,
    depth,
    past: moment,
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
  /** What the floor being read holds, and how many of it a leaf stands for on a large memory. */
  const standing = (() => {
    const at = FLOORS.find((f) => f.id === (floor ?? "note"))!;
    const notes = (cells ?? []).reduce((n, c) => n + (c.level === "building" ? onFloor(c, at.id).notes : 0), 0);
    return { ...at, notes, unit: at.id === "statement" ? 1 : unitOf(notes) };
  })();
  const inScopes = (count: (c: MapCell) => number) => (cells ?? []).reduce((n, c) => n + (c.level === "scope" ? count(c) : 0), 0);
  const disputed = past ? inScopes((c) => c.states.disputed ?? 0) : (stats?.disputed ?? 0);
  const waiting = Boolean(shown) && (moment?.day !== past?.day || moment?.clock !== past?.clock);
  const clockSays = past?.clock === "true" ? "true" : "known";
  const chooseMarking = (on: boolean) => {
    setMarking(on);
    try {
      localStorage.setItem(MARKING_KEY, on ? "on" : "off");
    } catch {
      // Private mode: the choice lasts for this visit.
    }
  };
  const empty = base && base.nodes.length === 0;
  /** The project to read as a page: the only one picked, else null for the list to pick from. Undefined without any project. */
  const projects = (scopes ?? me.scopes ?? []).filter((s) => s.startsWith("project:"));
  const toRead = (me.scopes ?? []).some((s) => s.startsWith("project:")) ? (projects.length === 1 ? projects[0]! : null) : undefined;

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
          <p>Drop a folder or files to bring them in: Markdown, text, PDF, Word, mail</p>
        </div>
      )}
      {isBlank(me) && !skipped && !moment && (
        <FirstVisit
          mark={<Wordmark />}
          sharing={me.sharing && <Sharing scopes={[]} onOpenNote={setSelected} />}
          foot={<Footer signOut={me.signOut} account={me.account} />}
          onFiles={() => openFolder({ name: "", files: [] })}
          onPaste={() => openFolder({ name: "", files: [], paste: true })}
          onFilled={(says) => { if (says) setNotice(says); void load(); }}
          onSkip={() => setSkipped(true)}
          reducedMotion={reducedMotion}
        />
      )}
      <div className="stage" inert={menu !== null}>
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
            counted={counted}
            selected={selected}
            onSelect={setSelected}
            reducedMotion={reducedMotion}
            rightPanel={Boolean(selected || result || journal || asking || checking || ruling)}
            raised={shown?.raised ?? NO_FLOORS}
            floor={floor}
            onFloorChange={setFloor}
            lines={lines && lines.of === cells ? lines.answer : null}
            depth={depth}
            onDepthChange={setDepth}
            marking={Boolean(shown?.since)}
            past={past !== null}
            whole={scopes === null}
            reading={reading}
            only={only}
          />
        )}
        {forceGraph && forceGraph.nodes.length > 0 && view === "graph" && (
          <Suspense fallback={<p className="center-message label">loading graph</p>}>
            <MemoryGraph graph={forceGraph} highlight={highlight} selected={selected} onSelect={setSelected} reducedMotion={reducedMotion} rightPanel={Boolean(selected || result)} />
          </Suspense>
        )}
        {empty && past && (
          <div className="empty">
            <p className="label">{sayDay(past.day)}</p>
            <p>{past.clock === "true" ? "Nothing in this memory was true yet on this day." : "This memory held nothing yet on this day."} Turn the dial to a later one.</p>
          </div>
        )}
        {empty && !past && (
          <div className="empty">
            <p>{isBlank(me) ? "Your map grows with your first note." : "There is no note in the scopes you picked."}</p>
            {isBlank(me) && <button className="btn" onClick={() => setSkipped(false)}>Show the first steps</button>}
          </div>
        )}
      </div>

      {menu && <div className="menu-veil" onClick={() => setMenu(null)} />}
      <div className={`chrome${menu ? ` open ${menu}` : ""}`}>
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
        <div className="quick">
          <button ref={noteButton} className="btn ghost" onClick={() => setMenu("note")}>Write a note</button>
          <button ref={menuButton} className="btn ghost" aria-expanded={menu !== null} aria-controls="menu-items menu-panel" onClick={() => setMenu(menu ? null : "all")}>
            {menu ? "Close" : "Menu"}
            {!menu && Boolean(stats?.questions) && <span className="count" aria-label={`, ${stats!.questions} ${stats!.questions === 1 ? "question" : "questions"} for you`}>{stats!.questions}</span>}
          </button>
        </div>
        <div className="who" id="menu-items">
          {(stats?.questions || asking) && (
            <button className="btn ghost waiting" onClick={() => (asking && !covered ? setAsking(null) : void openQuestions())} aria-pressed={Boolean(asking) && !covered} title="Decisions whose reason changed, and what dreaming would not decide without you">
              {stats?.questions ? `${stats.questions} ${stats.questions === 1 ? "question" : "questions"} for you` : "Questions"}
            </button>
          )}
          {me.sharing && <Sharing scopes={me.scopes ?? []} onOpenNote={(id) => { setResult(null); setSelected(id); }} />}
          <Activity onOpenNote={(id) => { setResult(null); setSelected(id); }} />
          <button className="btn ghost" onClick={() => (journal && !covered ? setJournal(null) : void openJournal())} aria-pressed={Boolean(journal) && !covered} title="What dreaming changed in your memory, why, and the way to take a change back">Dream journal</button>
          <button className="btn ghost" onClick={() => (importing && !importing.files.length ? setImporting(null) : openFolder({ name: "", files: [] }))} title="Bring in Markdown, text, PDF, Word and mail files as notes. You can also drop a folder or files anywhere on the page, or paste what ChatGPT or Gemini remembers.">Bring in files</button>
          <button className="btn ghost" onClick={() => void copyLink()} title="Copy a link that opens the map as it is now: reading, scopes, depth, time, the open note. The link holds no memory content.">Copy link</button>
          <button className="btn ghost" onClick={reflect} title="Merge duplicates, link related notes, tag the projects and tools they name, and rewrite the summaries now">Reflect now</button>
          <span className="label" title={me.email}>{me.email}</span>
        </div>
      </header>

      <aside className="side" id="menu-panel" ref={side}>
        <Remember scopes={me.scopes ?? []} onError={(m) => setNotice(`Not saved: ${m}.`)} onSaved={(id, kind) => { setMenu(null); setNotice("Saved. It shows up in the graph after a short moment."); if (kind === "decision") setSelected(id); setTimeout(load, 2500); }} />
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
            </div>
          )}
          {shown && (
            <Dial key={dialReset} first={shown.first} moment={moment} onMoment={setMoment} waiting={waiting} since={visit} changed={shown.since ? inScopes((c) => c.changed ?? 0) : null} marking={marking} onMarking={chooseMarking} />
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
          {toRead !== undefined && <p className="read-project"><a href={paperHash(toRead)}>Read a project as a page</a> · <a href={changesHash(toRead)}>What changed since a day</a></p>}
        </section>
        {(disputed > 0 || reviewOnly) && (
          <section>
            <button className={`review${reviewOnly ? " on" : ""}`} onClick={() => setReviewOnly(!reviewOnly)}>
              <span className="seed" /> {disputed.toLocaleString()} {past ? (disputed === 1 ? "memory contradicted" : "memories contradicted") : disputed === 1 ? "memory contradicts" : "memories contradict"} another one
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
        {stats?.limited && (
          <section>
            <p className="muted">{limitedLine(stats.limited, stats.compute !== undefined)}</p>
          </section>
        )}
        {stats?.dreaming && (
          <section>
            <p className="muted">{dreamingLine(stats.dreaming)}</p>
          </section>
        )}
        {(stats?.compute?.texts_waiting ?? 0) > 0 && (
          <section>
            <p className="muted">
              {stats!.compute!.texts_waiting!.toLocaleString()} {stats!.compute!.texts_waiting === 1 ? "text waits" : "texts wait"} for a dreamer to make {stats!.compute!.texts_waiting === 1 ? "it" : "them"} searchable by meaning. Everything is saved and can be found by its words.
            </p>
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
              {shown?.since && <li className="static"><i className="rim" />new or reworded since your last visit</li>}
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
        {/* Claims are counted as they stand today, so not on a past day. */}
        {!past && Boolean(stats?.atoms) && (
          <ClaimCounts scopes={scopes} onCount={setCounted} onFocus={(s) => { if (cells?.some((c) => c.scope === s)) { setMenu(null); setWanted(regionId(s)); } }} onSelect={setSelected} />
        )}
        {stats && (
          <section>
            <h2 className="label">{past ? "memory today" : "memory"}</h2>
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
        {me.orders && <Orders open={ruling && !covered} onToggle={toggleRules} />}
        <Keys onNotice={setNotice} />
        <Connections onNotice={setNotice} />
        <KeepBookmark onNotice={setNotice} />
        <Footer signOut={me.signOut} account={me.account} onExportError={setNotice} />
      </aside>
      </div>

      {result && !selected && (
        <section className="results" aria-live="polite">
          <header>
            <span className="label">
              {result.items.length} results · {result.totalMs} ms · vector {result.sources.vector ?? 0} · text {result.sources.fts ?? 0}
            </span>
            <button className="close" onClick={() => setResult(null)} aria-label="Close results">×</button>
          </header>
          {past && <p className="muted small">Search reads today's memory. The map shows {sayDay(past.day)}.</p>}
          {result.items.length === 0 && <p className="muted">Nothing matches. Try other words, or include more scopes.</p>}
          <ol>
            {result.items.map((i) => (
              <li key={i.id}>
                <button onClick={() => setSelected(i.kind === "atom" || highlight?.has(i.id) ? i.id : (i.episodeId ?? i.id))}>
                  <span className="score" style={{ width: `${Math.round((i.score ?? 0) * 100)}%` }} />
                  <span className="meta label">{i.kind === "chunk" ? "conversation" : i.noteKind} · {i.scope} · {(i.score ?? 0).toFixed(2)}{then && i.kind !== "atom" && !then.has(i.kind === "note" ? i.id : (i.episodeId ?? i.id)) ? ` · not ${clockSays} that day` : ""}</span>
                  <span className="text">{i.content}</span>
                </button>
              </li>
            ))}
          </ol>
        </section>
      )}

      {importing?.paste && !selected && !result && !journal && !asking && (
        <MemoryPaste scopes={me.scopes ?? []} onClose={() => setImporting(null)} onDone={(added) => { if (added) void load(); }} />
      )}
      {importing && !importing.paste && !selected && !result && !journal && !asking && (
        <FolderImport
          key={importing.name + importing.files.length}
          name={importing.name}
          files={importing.files}
          onPick={openFolder}
          onPaste={() => openFolder({ name: "", files: [], paste: true })}
          onClose={() => setImporting(null)}
          onDone={(added) => {
            if (added) void load();
          }}
        />
      )}

      {journal && !selected && !result && <Journal changes={journal.changes} more={journal.more} onMore={earlierDreams} onSelect={setSelected} onUndo={undoDream} onClose={() => setJournal(null)} />}

      {asking && !selected && !result && <Questions asked={asking} onSelect={setSelected} onAnswer={answerDream} onAnswerReason={answerReason} onJournal={() => void openJournal()} onClose={() => setAsking(null)} />}

      {checking && !selected && !result && !journal && !asking && (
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
          past={past}
          onClose={() => setSelected(null)}
          onSelect={setSelected}
          onChanged={(msg) => {
            setNotice(msg);
            void load();
            // The card may have answered one of the questions behind it.
            if (asking) void api.questions().then((r) => setAsking(r.changes)).catch(() => undefined);
          }}
        />
      )}

      {ruling && <Rules hidden={covered} scopes={me.scopes ?? []} onNotice={setNotice} onClose={() => setRuling(false)} />}

      {cells && city && view === "grove" && depth <= 0.5 && !district && <p className="truncated label">{standing.notes.toLocaleString()} {standing.notes === 1 ? standing.one : standing.many}{past ? ` ${clockSays} on ${sayDay(past.day)}` : ""}{standing.unit > 1 ? ` · one leaf stands for about ${standing.unit.toLocaleString()} · open a district to see its own` : ""}</p>}
      {cells && view === "grove" && depth > 0.5 && <p className="truncated label">a line joins the topics whose notes mention the same thing · the more notes, the wider</p>}
      {past && !city && cells && !empty && (view === "graph" || depth <= 0.5) && !drawn?.truncated && <p className="truncated label">{notesIn(cells).toLocaleString()} {notesIn(cells) === 1 ? "note" : "notes"} {clockSays} on {sayDay(past.day)}</p>}
      {(view === "graph" || (!city && depth <= 0.5)) && drawn?.truncated && <p className="truncated label">showing the {drawn.nodes.filter((n) => n.type === "note").length} most important notes</p>}
      {past && (
        // On a small screen the dial is in the menu: the map says itself which day it shows.
        <p className="past-day label" inert={menu !== null}>
          as of {sayDay(past.day)}{" "}
          <button type="button" className="link" onClick={() => { setMoment(null); setDialReset((n) => n + 1); }}>Back to today</button>
        </p>
      )}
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
  // "file": one HTML file with the export inside that opens offline in any browser; "json": the export alone;
  // "vault": a zip of Markdown files with links, for Obsidian (vault.ts).
  const exportMemory = async (as: "file" | "json" | "vault") => {
    setExporting(true);
    try {
      const data = await api.exportAll();
      const day = new Date().toISOString().slice(0, 10);
      const blob = as === "file"
        ? new Blob([offlineFile(viewerHtml, data)], { type: "text/html" })
        : as === "vault" ? new Blob([await vaultZip(data)], { type: "application/zip" })
        : new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = as === "file" ? `rhizome-memory-${day}.html` : as === "vault" ? `rhizome-memory-${day}.zip` : `rhizome-export-${day}.json`;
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
          {", as "}
          <button type="button" className="link" onClick={() => void exportMemory("vault")} disabled={exporting} title="A zip of Markdown files, one per note, with the links between them. Unpack it and open the folder in Obsidian or any editor.">Markdown for Obsidian</button>
          {" or as "}
          <button type="button" className="link" onClick={() => void exportMemory("json")} disabled={exporting} title="The same export as plain JSON, for scripts and imports">JSON</button>
          {" · audit trail as "}
          <a href="/ui/api/audit/export" download title="Every read, write, forget and change with its time and agent, as ids and counts without memory text">CSV</a>
          {" or "}
          <a href="/ui/api/audit/export?format=jsonl" download title="The same audit trail, one JSON object per line">JSON Lines</a>
          {" · "}
          <a href="#delete">Delete everything about something</a>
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

function Remember({ scopes, onSaved, onError }: { scopes: string[]; onSaved: (id: string, kind: string) => void; onError: (message: string) => void }) {
  const [text, setText] = useState("");
  const [scope, setScope] = useState("profile");
  const [kind, setKind] = useState("preference");
  const [reasons, setReasons] = useState<MemoryItem[]>([]);
  const [busy, setBusy] = useState(false);
  const options = scopes.includes("profile") ? scopes : ["profile", ...scopes];
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    try {
      const { id } = await api.remember(text.trim(), scope, kind, kind === "decision" && reasons.length ? reasons.map((r) => r.id) : undefined);
      setText("");
      setReasons([]);
      onSaved(id, kind);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="remember-note">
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
        </div>
        {kind === "decision" && <ReasonDraft reasons={reasons} onChange={setReasons} />}
        <button type="submit" className="btn" disabled={busy || !text.trim()}>{kind === "decision" ? "Save decision" : "Save note"}</button>
      </form>
    </section>
  );
}
