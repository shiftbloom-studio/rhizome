// SPDX-License-Identifier: MIT
//
// Sharing, the colleague's side (docs/sharing.md): one project of somebody else's memory on the map, with the
// author on every note, and the walk through it (Walk.tsx). Everything here comes from the /shared routes; nothing of the reader's
// own memory is on this page. When the share is over, what was shown is taken off the page.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { scopeLabel } from "./canopyData";
import { CanopyView } from "./CanopyView";
import { cityGraph } from "./cityData";
import { readCity } from "./readings";
import { isGone, left, longDay, type Overview, type SharedDetail, type SharedNote, sharing, shortDay, toCells, type Walk, writtenBy } from "./sharing";
import type { GraphNode } from "./types";
import { loadWalk, saveCounts, WalkPage, WalkSum } from "./Walk";
import "./sharing.css";

const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
/** Notes loaded for the map and the list at once; the map shows the rest as counts, the list on request. */
const FIRST_NOTES = 2000;
const NONE: ReadonlySet<string> = new Set();
const NO_FLOORS: [] = [];
const INSET = { top: 16, right: 16, bottom: 44, left: 16 };
/** With a note open beside the map; on a small screen the note covers the map instead. */
const BESIDE = { ...INSET, right: 432 };

const TRUST: Record<string, (holder: string) => string> = {
  user_explicit: (h) => `${h} said it`,
  user_confirmed: (h) => `${h} confirmed it`,
  agent_inference: () => "An agent concluded it",
  tool: () => "It comes from a tool or a website",
};
const LINK: Record<string, [out: string, incoming: string]> = {
  supersedes: ["replaces", "replaced by"],
  merged_into: ["merged into", "took in"],
  reworded_from: ["reworded from", "earlier wording of"],
  contradicts: ["contradicts", "contradicted by"],
  similar: ["similar to", "similar to"],
  supports: ["a reason for", "rests on"],
};

const toNode = (scope: string) => (n: SharedNote): GraphNode => ({
  id: n.id, type: "note", label: n.label, scope, kind: n.kind, trust: n.trust, status: n.status, importance: 0.5, agent: n.agent, provider: n.provider, t: n.t, weight: 1,
  ...(n.topic ? { topic: n.topic } : {}),
});

export function SharedProject({ id }: { id: string }) {
  const [project, setProject] = useState<Overview | null>(null);
  /** The holder looking at their own share: the name of the colleague it is open to. */
  const [as, setAs] = useState<string | null>(null);
  const [notes, setNotes] = useState<{ list: SharedNote[]; next: string | null } | null>(null);
  const [over, setOver] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<SharedDetail | null>(null);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<{ q: string; notes: SharedNote[] } | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const [depth, setDepth] = useState(0);
  const [tab, setTab] = useState<"map" | "notes">("map");
  const [walk, setWalk] = useState<Walk | null>(null);
  const [walking, setWalking] = useState(false);
  const [now] = useState(() => Date.now());
  const opener = useRef<HTMLElement | null>(null);
  const noteHead = useRef<HTMLParagraphElement>(null);

  const finish = useCallback(() => {
    setOver(true);
    setProject(null);
    setNotes(null);
    setDetail(null);
    setFound(null);
    setWalk(null);
  }, []);
  /** Whether the share still stands. The list is asked, not the project: looking is not a read. */
  const check = useCallback(async () => {
    try {
      const { given, received } = await sharing.list();
      const mine = given.find((g) => g.id === id && g.state !== "ended");
      const share = mine ?? received.find((r) => r.id === id);
      if (!share) finish();
      // The holder can move the date while the page is open.
      else setProject((p) => (p && p.until !== share.until ? { ...p, until: share.until } : p));
      return mine;
    } catch (e) {
      // Sharing was switched off, or the reader's own access was taken away.
      if (isGone(e) || (e as { status?: number }).status === 403) finish();
      // Offline or signed out: the page keeps what it has, and the next answer or the end date decides.
      return undefined;
    }
  }, [id, finish]);
  const failed = useCallback(
    (e: unknown, what: string) => {
      setProblem(isGone(e) ? `${what} The note may have been moved or forgotten.` : `${what} ${(e as Error).message}.`);
      if (isGone(e)) void check();
    },
    [check],
  );

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const p = await sharing.overview(id);
        if (!live) return;
        setProject(p);
        void check().then((g) => live && g && setAs(g.guest.name));
        const list: SharedNote[] = [];
        let next: string | null = null;
        if (p.notes > 0) {
          do {
            const page = await sharing.notes(id, `s/${p.scope}`, next ?? undefined);
            list.push(...page.notes);
            next = page.next;
          } while (next && list.length < FIRST_NOTES && live);
        }
        if (live) setNotes({ list, next });
        // The walk is an extra on this page: without it the project shows as before.
        const w = await loadWalk(id).catch(() => null);
        if (live) setWalk(w);
      } catch (e) {
        if (!live) return;
        if (isGone(e)) finish();
        else setError((e as Error).message);
      }
    })();
    return () => {
      live = false;
    };
  }, [id, check, finish]);

  // It ends on its date while the page is open, and earlier when somebody ends it.
  const until = project?.until;
  useEffect(() => {
    if (!until) return;
    const look = () => {
      if (Date.now() >= Date.parse(until)) finish();
      else if (document.visibilityState === "visible") void check();
    };
    const t = setInterval(look, 30_000);
    document.addEventListener("visibilitychange", look);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", look);
    };
  }, [until, check, finish]);

  useEffect(() => {
    setDetail(null);
    if (!selected) return;
    let live = true;
    sharing.note(id, selected).then(
      (d) => {
        if (!live) return;
        setDetail(d);
      },
      (e) => {
        if (!live) return;
        setSelected(null);
        failed(e, "This note did not open.");
      },
    );
    return () => {
      live = false;
    };
  }, [id, selected, failed]);

  // An opened note is read from its author on, by keyboard and screen reader too.
  useEffect(() => {
    if (detail) noteHead.current?.focus();
  }, [detail]);

  const choose = useCallback((note: string | null) => {
    setProblem(null);
    if (note && !opener.current) opener.current = document.activeElement as HTMLElement | null;
    if (!note) {
      // Back to the row or the map the note was opened from.
      const back = opener.current;
      opener.current = null;
      requestAnimationFrame(() => back?.isConnected && back.focus());
    }
    setSelected(note);
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && selected && choose(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected, choose]);

  const holder = project?.holder.name ?? "";
  const by = useMemo(() => new Map([...(notes?.list ?? []), ...(found?.notes ?? [])].map((n) => [n.id, writtenBy(n, holder)] as const)), [notes, found, holder]);
  const guest = useMemo(() => ({ inset: selected && window.innerWidth > 900 ? BESIDE : INSET, byline: (note: string) => by.get(note) }), [by, selected]);
  const map = useMemo(() => {
    if (!project || !notes) return null;
    const cells = toCells(project.cells, project.scope);
    const district = { scope: project.scope, graph: { nodes: notes.list.map(toNode(project.scope)), edges: [], truncated: notes.next !== null } };
    const graph = cityGraph(cells, district, (found?.notes ?? []).map(toNode(project.scope)), now);
    return { cells, graph, reading: readCity(graph, cityGraph(cells, null, [], now), cells, "glance", now) };
  }, [project, notes, found, now]);
  const hits = useMemo(() => (found ? new Map(found.notes.map((n, i) => [n.id, 1 - i / (found.notes.length + 1)] as const)) : null), [found]);

  const search = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = query.trim();
    if (!q) return setFound(null);
    setProblem(null);
    try {
      setFound({ q, notes: (await sharing.search(id, q)).notes });
      setTab("notes");
    } catch (err) {
      failed(err, "The search did not work.");
    }
  };
  const more = async () => {
    try {
      const page = await sharing.notes(id, `s/${project!.scope}`, notes!.next!);
      setNotes({ list: [...notes!.list, ...page.notes], next: page.next });
    } catch (err) {
      failed(err, "The earlier notes did not load.");
    }
  };

  const topics = useMemo(() => new Map(map?.cells.flatMap((c) => (c.level === "topic" ? [[c.topic!, c.label] as const] : []))), [map]);
  // "~" holds the notes without a topic (src/map.ts). When there is nothing else, a heading would say nothing.
  const topicName = (t: string) => (t === "~" ? (topics.size > 1 ? "Everything else" : "") : (topics.get(t) ?? "Unnamed topic"));
  const walkOn = () => {
    choose(null);
    setTab("map");
    setWalking(true);
    // New notes may have come since the page was opened.
    loadWalk(id).then(setWalk, (e) => failed(e, "The walk did not load."));
  };

  const onStop = useCallback(() => {
    setProblem(null);
    setTab("map");
  }, []);

  const home = () => {
    // The own memory starts afresh, without anything of this page left in it.
    window.location.assign(window.location.pathname);
  };

  if (over || error) {
    return (
      <main className="shared-over">
        <h1>{over ? "This project is not open to you" : "This project did not load"}</h1>
        <p>{over ? "Its last day has passed, somebody ended the access, or the link belongs to another person. If you still need it, ask the colleague whose project it is to share it again." : `${error}.`}</p>
        <p className="share-actions">
          {!over && <button className="btn" onClick={() => window.location.reload()}>Try again</button>}
          <button className={`btn${over ? "" : " ghost"}`} onClick={home}>Go to my memory</button>
        </p>
      </main>
    );
  }
  if (!project) return <main className="shared-over"><p className="muted" role="status">Opening the project.</p></main>;

  const name = scopeLabel(project.scope);
  const list = found?.notes ?? notes?.list ?? [];
  const row = (n: SharedNote) => (
    <li key={n.id}>
      <button onClick={() => choose(n.id)} aria-current={selected === n.id}>
        <span className="text">{n.label}</span>
        <span className="muted">{writtenBy(n, holder)}{n.t ? `, ${shortDay(n.t)}` : ""}{n.status === "superseded" ? ", replaced since" : n.status === "disputed" ? ", contradicts another note" : ""}</span>
      </button>
    </li>
  );

  return (
    <div className={`shared show-${tab}`}>
      <header className="shared-bar">
        <div>
          <h1>{holder}'s project {name}</h1>
          <p>{as ? `This is what ${as} sees` : "You can read it, not change it"}. Open until {longDay(project.until)}, {left(project.until, new Date())}.</p>
        </div>
        <button className="btn" onClick={home}>Back to my memory</button>
      </header>
      <div className="shared-tabs" role="group" aria-label="Show">
        <button aria-pressed={tab === "map"} onClick={() => setTab("map")}>{walking ? "This note" : "Map"}</button>
        <button aria-pressed={tab === "notes"} onClick={() => setTab("notes")}>{walking ? "All stops" : "Notes"}</button>
      </div>
      {walking && walk && (
        <WalkPage
          id={id} as={as} walk={walk} onWalk={setWalk} topic={topicName} problem={problem} onFailed={failed} onStop={onStop} onLeave={() => setWalking(false)}
          show={(d, head) => <Note d={d} holder={holder} head={head} onSelect={null} />}
        />
      )}

      {!walking && <section className="shared-list" aria-label={`Notes of ${name}`}>
        {walk && walk.counts.handedOver > 0 && !found && (
          <div className="walk-start">
            <WalkSum counts={walk.counts} reader={as} />
            {!as && <p className="muted">{holder} sees how far you are and which notes you open. The activity log also records which notes you mark.</p>}
            <button className="btn" onClick={walkOn}>{as ? "See the walk" : walk.stops.every((s) => s.state === "open") ? "Walk through the notes" : "Go on with the walk"}</button>
            {!as && <button className="link" onClick={() => saveCounts({ project: name, holder, from: project!.from, until: project!.until }, walk.counts)}>Save your counts</button>}
          </div>
        )}
        <form onSubmit={(e) => void search(e)} role="search">
          <input type="search" value={query} onChange={(e) => { setQuery(e.target.value); if (!e.target.value) setFound(null); }} aria-label={`Search in ${name}`} placeholder={`Search in ${name}`} />
          <button type="submit" className="btn ghost">Search</button>
        </form>
        {problem && <p className="bad" role="alert">{problem}</p>}
        {!found && project.summary && <><h2>In short</h2><p className="quote">{project.summary.text}</p></>}
        {!found && project.loops.length > 0 && (
          <>
            <h2>Still open</h2>
            <ul className="plain">{project.loops.map((l) => <li key={l.id}>{l.content}{l.dueAt && <span className="muted"> due {shortDay(l.dueAt)}</span>}</li>)}</ul>
          </>
        )}
        <h2 aria-live="polite">{found ? `${found.notes.length === 0 ? "No note" : found.notes.length === 1 ? "1 note" : `${found.notes.length} notes`} with “${found.q}”` : project.notes === 0 ? "No notes" : project.notes === 1 ? "1 note" : `${project.notes.toLocaleString("en")} notes, newest first`}</h2>
        {found && <button className="link" onClick={() => { setFound(null); setQuery(""); }}>Show all notes</button>}
        {!found && !notes && <p className="muted">Loading the notes.</p>}
        {!found && project.notes === 0 && <p>There is nothing to read in this project yet. Notes {holder} adds before the last day show up here.</p>}
        <ul className="shared-notes">{list.map(row)}</ul>
        {!found && notes?.next && <button className="btn ghost" onClick={() => void more()}>Show earlier notes</button>}
      </section>}

      {!walking && <section className="shared-map" aria-label={`Map of ${name}`}>
        {map && project.notes > 0 && (
          <CanopyView
            graph={map.graph}
            cells={map.cells}
            city
            review={false}
            opened={project.scope}
            wanted={focus}
            focus={focus}
            onFocus={setFocus}
            highlight={hits}
            changed={null}
            selected={selected}
            onSelect={choose}
            reducedMotion={reducedMotion}
            rightPanel={false}
            raised={NO_FLOORS}
            floor={null}
            onFloorChange={() => {}}
            lines={null}
            depth={depth}
            onDepthChange={setDepth}
            marking={false}
            past={false}
            whole={false}
            reading={map.reading}
            only={NONE}
            walls={[]}
            guest={guest}
          />
        )}
        {map && project.notes > 0 && (
          <ul className="shared-legend" aria-label="Colours">{map.reading.swatches.map((s) => <li key={s.key}><i style={{ background: s.color }} />{s.label}</li>)}</ul>
        )}
        {project.notes === 0 && <p className="muted shared-blank">Nothing on the map yet.</p>}
      </section>}

      {selected && !walking && (
        <aside className="shared-note" aria-label="Note">
          <button className="close" onClick={() => choose(null)} aria-label="Close the note">×</button>
          {!detail && <p className="muted" role="status">Opening the note.</p>}
          {detail && <Note d={detail} holder={holder} head={noteHead} onSelect={choose} />}
        </aside>
      )}
    </div>
  );
}

function Note({ d, holder, head, onSelect }: { d: SharedDetail; holder: string; head: React.RefObject<HTMLParagraphElement | null>; /** Null in the walk, which has an order of its own. */ onSelect: ((id: string) => void) | null }) {
  return (
    <>
      <p className="shared-by" ref={head} tabIndex={-1}>Written by <strong>{writtenBy({ author: d.author?.name || null, agent: d.agent, provider: d.provider }, holder)}</strong>{d.t && `, ${longDay(d.t)}`}</p>
      <p className="content">{d.content}</p>
      {d.status === "disputed" && <p className="shared-state">This contradicts another note in {holder}'s memory. Ask {holder} which one is right.</p>}
      {d.status === "superseded" && (
        <p className="shared-state">Replaced by a newer note. {d.supersededBy && onSelect && <button className="link" onClick={() => onSelect(d.supersededBy!)}>Read the newer one</button>}</p>
      )}
      <p className="muted">
        {d.kind.charAt(0).toUpperCase() + d.kind.slice(1)}. {(TRUST[d.trust] ?? (() => d.trust))(holder)}.
        {d.fromConversation && ` The conversation it comes from stays private.`}
      </p>
      {onSelect && d.links.length > 0 && (
        <>
          <h2>Connected</h2>
          <ul className="shared-notes">
            {d.links.map((l) => (
              <li key={`${l.kind}-${l.direction}-${l.id}`}>
                <button onClick={() => onSelect(l.id)}>
                  <span className="muted">{LINK[l.kind]?.[l.direction === "out" ? 0 : 1] ?? "belongs with"}</span>
                  <span className="text">{l.label}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}
