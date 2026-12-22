// SPDX-License-Identifier: MIT
//
// The handover walk, the colleague's side (docs/sharing.md): one note of the shared project after the other, each
// marked as read, skipped or asked about. The server keeps where it stands, so it goes on after a break and on
// another device. The holder can look at it and marks nothing.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { longDay, MAX_QUESTION, openBecause, type SharedDetail, sharing, shortDay, type Stop, type StopState, type Walk, type WalkCounts, type WalkQuestion, type WalkWritten } from "./sharing";

/** Pages of 500 stops loaded for the list. */
const MAX_PAGES = 40;

export async function loadWalk(id: string): Promise<Walk> {
  const first = await sharing.walk(id);
  const stops = new Map(first.stops.map((s) => [s.id, s]));
  let next = first.next;
  for (let i = 1; next && i < MAX_PAGES; i++) {
    const page: Walk = await sharing.walk(id, next);
    for (const s of page.stops) stops.set(s.id, s);
    next = page.next;
  }
  return { ...first, stops: [...stops.values()], next };
}

/** How far it is, in one sentence. */
export function WalkSum({ counts: c, holder, reader }: { counts: WalkCounts; /** Their name, or "your" for the holder's own list. */ holder: string; /** The colleague's name when the holder looks. */ reader: string | null }) {
  const why = openBecause(c, holder === "your" ? holder : `${holder}'s`, reader ? `${reader} has` : "you have");
  const took = reader ? `${reader} has` : "You have";
  return (
    <p className="walk-sum">
      {c.takenIn === 0 && !why
        ? `${c.handedOver === 1 ? "One note" : `${c.handedOver.toLocaleString("en")} notes`}, ${c.handedOver === 1 ? "not" : "none of them"} read yet.`
        : c.open === 0
        ? `${took} read ${c.handedOver === 1 ? "the one note" : `all ${c.handedOver.toLocaleString("en")} notes`}.`
        : `${took} read ${c.takenIn.toLocaleString("en")} of ${c.handedOver.toLocaleString("en")} ${c.handedOver === 1 ? "note" : "notes"}, ${c.open.toLocaleString("en")} still open${why ? `: ${why}` : ""}.`}
    </p>
  );
}

const TO_DO: ReadonlySet<StopState> = new Set(["open", "changed", "answered"]);
/** The next stop with something to do after this one, going round once. Without one: null. */
export function nextStop(stops: readonly Stop[], after: string | null, wanted: ReadonlySet<StopState> = TO_DO): string | null {
  const from = after === null ? 0 : stops.findIndex((s) => s.id === after) + 1;
  for (let i = 0; i < stops.length; i++) {
    const s = stops[(from + i) % stops.length]!;
    if (s.id !== after && wanted.has(s.state)) return s.id;
  }
  return null;
}
/** Answers first, they were waited for. */
const firstStop = (stops: readonly Stop[]) => nextStop(stops, null, new Set<StopState>(["answered"])) ?? nextStop(stops, null);

const says = (state: StopState, holder: string): string =>
  state === "read" ? "Read" : state === "skipped" ? "Skipped" : state === "asked" ? `Waiting for ${holder}` : state === "answered" ? `${holder} answered` : state === "changed" ? "Changed since you read it" : "";

interface Props {
  id: string;
  holder: string;
  /** The holder looking at their own share: the colleague's name. */
  as: string | null;
  walk: Walk;
  onWalk: (w: Walk) => void;
  /** The name of a topic, as far as the colleague may read it; empty when there is only one. */
  topic: (id: string) => string;
  /** The body of a note, as everywhere on this page. */
  show: (d: SharedDetail, head: React.RefObject<HTMLParagraphElement | null>) => React.ReactNode;
  /** What went wrong last, in words. */
  problem: string | null;
  /** Another stop was opened: the page shows it and drops the last problem. */
  onStop: () => void;
  onLeave: () => void;
  /** A call failed: the page finds out whether the share is over. */
  onFailed: (e: unknown, what: string) => void;
}

export function WalkPage({ id, holder, as, walk, onWalk, topic, show, problem, onStop, onLeave, onFailed }: Props) {
  const { stops, questions, counts } = walk;
  const [at, setAt] = useState<string | null>(() => firstStop(stops));
  const [detail, setDetail] = useState<SharedDetail | null>(null);
  const [asking, setAsking] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const head = useRef<HTMLParagraphElement>(null);
  const done = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLElement>(null);
  const go = (to: string | null) => {
    onStop();
    setAt(to);
  };
  const stop = stops.find((s) => s.id === at);
  const latest = useRef(walk);
  latest.current = walk;

  const refresh = useCallback(() => loadWalk(id).then(onWalk, (e) => onFailed(e, "The walk did not load.")), [id, onWalk, onFailed]);
  // An answer may have come while the page was in the background.
  useEffect(() => {
    const look = () => document.visibilityState === "visible" && latest.current.counts.asked > 0 && void refresh();
    document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
  }, [refresh]);

  useEffect(() => {
    setDetail(null);
    setAsking(false);
    setDraft("");
    if (!at) return done.current?.focus();
    let live = true;
    sharing.note(id, at).then(
      (d) => live && setDetail(d),
      (e) => {
        if (!live) return;
        onFailed(e, "This note did not open.");
        void refresh();
      },
    );
    return () => {
      live = false;
    };
  }, [id, at, onFailed, refresh]);
  useEffect(() => {
    if (detail) head.current?.focus();
    list.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  }, [detail]);

  /** Sends one mark or question, or takes the question `gone` back, and takes over what the server says about the stop and the counts. */
  const write = async (send: () => Promise<WalkWritten>, what: string, forward: boolean, gone?: string) => {
    setBusy(true);
    onStop();
    try {
      const w = await send();
      const now: Walk = {
        ...latest.current, counts: w.counts,
        stops: latest.current.stops.map((s) => (s.id === w.stop.id ? { ...s, state: w.stop.state } : s)),
        questions: [...latest.current.questions.filter((q) => q.id !== gone), ...(w.question ? [w.question] : [])],
      };
      onWalk(now);
      setAsking(false);
      setDraft("");
      if (forward) go(nextStop(now.stops, w.stop.id));
      // The button that was pressed is gone with the question.
      if (gone) head.current?.focus();
    } catch (e) {
      onFailed(e, what);
    } finally {
      setBusy(false);
    }
  };
  const mark = (m: "read" | "skipped" | null) => write(() => sharing.mark(id, at!, m), "That was not saved.", m !== null);
  const withdraw = (question: string) => void write(() => sharing.withdraw(id, question), "Your question was not taken back.", false, question);
  const ask = (e: React.FormEvent) => {
    e.preventDefault();
    void write(() => sharing.ask(id, at!, draft.trim()), "Your question was not sent.", false);
  };

  const groups = useMemo(() => {
    const out: { topic: string; stops: Stop[] }[] = [];
    for (const s of stops) {
      const last = out.at(-1);
      if (last?.topic === s.topic) last.stops.push(s);
      else out.push({ topic: s.topic, stops: [s] });
    }
    return out;
  }, [stops]);
  const here = questions.filter((q) => q.note === at);
  const left = nextStop(stops, null);
  const skipped = nextStop(stops, null, new Set<StopState>(["skipped"]));

  return (
    <>
      <nav className="shared-list walk-list" aria-label="Stops of the walk" ref={list}>
        <WalkSum counts={counts} holder={holder} reader={as} />
        <button className="link" onClick={onLeave}>Leave the walk and look around</button>
        {groups.map((g) => (
          <section key={`${g.topic}-${g.stops[0]!.id}`}>
            {topic(g.topic) && <h2>{topic(g.topic)}</h2>}
            <ol className="shared-notes">
              {g.stops.map((s) => (
                <li key={s.id} className={`is-${s.state}`}>
                  <button onClick={() => go(s.id)} aria-current={s.id === at}>
                    <span className="text">{s.label}</span>
                    {says(s.state, holder) && <span className="state">{says(s.state, holder)}</span>}
                  </button>
                </li>
              ))}
            </ol>
          </section>
        ))}
        {walk.next && <p className="muted">The list shows the first {stops.length.toLocaleString("en")} notes.</p>}
      </nav>

      <section className="walk-stop" aria-label="This stop">
        {!stop ? (
          <div className="walk-note">
            <h2 className="walk-done" ref={done} tabIndex={-1}>{counts.handedOver === 0 ? "There is nothing to walk through yet" : left ? "This note is no longer here" : counts.open === 0 ? "You have been through everything" : "You have seen every note"}</h2>
            {counts.handedOver > 0 && <WalkSum counts={counts} holder={holder} reader={as} />}
            {counts.asked > 0 && <p>{holder} finds your questions in their own memory. The answers show up here, on the note you asked about.</p>}
            <p className="share-actions">
              {left ? <button className="btn" onClick={() => go(left)}>Go on with the next note</button> : skipped && !as && <button className="btn" onClick={() => go(skipped)}>Go to the skipped notes</button>}
              <button className={`btn${left || (skipped && !as) ? " ghost" : ""}`} onClick={onLeave}>Look around in the project</button>
            </p>
          </div>
        ) : (
          <>
            <div className="walk-note">
              <p className="walk-where muted">Note {(stops.indexOf(stop) + 1).toLocaleString("en")} of {counts.handedOver.toLocaleString("en")}{topic(stop.topic) && `, ${topic(stop.topic)}`}</p>
              {!detail && <p className="muted" role="status">Opening the note.</p>}
              {detail && show(detail, head)}
              {problem && <p className="bad" role="alert">{problem}</p>}
              {here.map((q) => <Exchange key={q.id} q={q} holder={holder} reader={as} busy={busy} onWithdraw={withdraw} />)}
              {detail && asking && (
                <form className="walk-ask" onSubmit={ask}>
                  <label htmlFor="walk-question">Your question to {holder}</label>
                  <textarea id="walk-question" value={draft} onChange={(e) => setDraft(e.target.value)} rows={4} maxLength={MAX_QUESTION} autoFocus />
                  <p className="muted">{holder} reads it with your name, next to this note. Once sent it cannot be changed, but you can take it back.</p>
                  <p className="share-actions">
                    <button type="submit" className="btn" disabled={busy || !draft.trim()}>Send the question</button>
                    <button type="button" className="btn ghost" onClick={() => setAsking(false)}>Cancel</button>
                  </p>
                </form>
              )}
            </div>
            {detail && !asking && (
              <footer className="walk-actions">
                {as ? (
                  <>
                    <p className="muted">Only {as} can mark notes and ask.</p>
                    <button className="btn ghost" onClick={() => go(stops[(stops.indexOf(stop) + 1) % stops.length]!.id)}>Next note</button>
                  </>
                ) : (
                  <>
                    {stop.state === "read" || stop.state === "asked" ? (
                      <button className="btn" onClick={() => go(nextStop(stops, at))}>Next note</button>
                    ) : (
                      <button className="btn" onClick={() => void mark("read")} disabled={busy}>I have read this</button>
                    )}
                    {stop.state !== "asked" && <button className="btn ghost" onClick={() => setAsking(true)}>Ask {holder}</button>}
                    {(stop.state === "open" || stop.state === "changed" || stop.state === "answered") && <button className="btn ghost" onClick={() => void mark("skipped")} disabled={busy}>Skip for now</button>}
                    {stop.state === "read" && <button className="link" onClick={() => void mark(null)} disabled={busy}>Mark as not read</button>}
                  </>
                )}
              </footer>
            )}
          </>
        )}
      </section>
    </>
  );
}

/** A question and its answer, both under the name of who wrote them. */
function Exchange({ q, holder, reader, busy, onWithdraw }: { q: WalkQuestion; holder: string; reader: string | null; busy: boolean; onWithdraw: (id: string) => void }) {
  const [sure, setSure] = useState(false);
  return (
    <div className="exchange">
      <p><strong>{reader ?? "You"}</strong> <span className="muted">asked on {longDay(q.askedAt)}</span></p>
      <p className="words">{q.question}</p>
      {q.answer === null ? <p className="muted">{holder} has not answered yet.</p> : (
        <>
          <p><strong>{holder}</strong> <span className="muted">answered on {shortDay(q.answeredAt!)}</span></p>
          <p className="words">{q.answer}</p>
        </>
      )}
      {!reader && (
        <button className="link" disabled={busy} onClick={() => (sure ? onWithdraw(q.id) : setSure(true))} onBlur={() => setSure(false)}>
          {!sure ? "Take the question back" : q.answer === null ? `Delete it here and for ${holder}` : `Delete question and answer here and for ${holder}`}
        </button>
      )}
    </div>
  );
}
