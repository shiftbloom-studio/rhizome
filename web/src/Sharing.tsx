// SPDX-License-Identifier: MIT
//
// Sharing, the holder's side (docs/sharing.md): the button in the bar and its window. One project goes to one
// named colleague until a date. Before it opens, the window shows the notes the colleague will get, from the
// same code that answers the colleague, beside what stays closed. Afterwards it shows who has access and what
// they read and how far they are, and ends it.

import { useCallback, useEffect, useRef, useState } from "react";
import { plural, scopeLabel } from "./canopyData";
import {
  type Activity, clock, dayFrom, endOfDay, type Given, isGone, left, longDay, MAX_DAYS, type Preview, type Purpose, PURPOSES, purposeOf, type Received, recordHash, sharedHash, sharing, shortDay, type WalkCounts, writtenBy,
} from "./sharing";
import { WalkSum } from "./Walk";
import "./sharing.css";

type Page = "list" | "form" | "review";
const say = (e: unknown) => {
  const m = String((e as Error).message);
  return `${m.charAt(0).toUpperCase()}${m.slice(1)}${/[.!?]$/.test(m) ? "" : "."}`;
};

export function Sharing({ scopes, onOpenNote }: { scopes: string[]; onOpenNote: (id: string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [page, setPage] = useState<Page>("list");
  const [shares, setShares] = useState<{ given: Given[]; received: Received[] } | null>(null);
  const [walks, setWalks] = useState<Record<string, WalkCounts>>({});
  const [status, setStatus] = useState<{ text: string; bad?: boolean; again?: Given } | null>(null);
  const [draft, setDraft] = useState(() => ({ scope: "", email: "", day: dayFrom(new Date(), 14), purpose: "absence" as Purpose }));
  const [review, setReview] = useState<{ person: { name: string; email: string }; preview: Preview } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    () => {
      // How far each colleague is comes beside the list; without it the list shows as before.
      void sharing.walks().then((w) => setWalks(w.counts), () => {});
      return sharing.list().then(setShares, (e) => setStatus({ text: `The list of shared projects did not load. ${say(e)}`, bad: true }));
    },
    [],
  );
  useEffect(() => void load(), [load]);

  const go = (to: Page) => {
    setPage(to);
    setStatus(null);
  };
  // A new page of the window starts at its heading, for the eye and for a screen reader.
  const first = useRef(true);
  useEffect(() => {
    if (first.current) first.current = false;
    else heading.current?.focus();
  }, [page]);

  const show = () => {
    dialog.current?.showModal();
    heading.current?.focus();
    void load();
    // Notes may have been moved or forgotten since the window was closed on this page.
    if (page === "review" && review) sharing.preview(draft.scope).then((preview) => setReview({ ...review, preview }), () => go("form"));
  };

  const act = async (what: () => Promise<void>) => {
    setBusy(true);
    setStatus(null);
    try {
      await what();
    } catch (e) {
      setStatus({ text: say(e), bad: true });
    } finally {
      setBusy(false);
    }
  };

  const projects = scopes.filter((s) => s.startsWith("project:"));
  const start = (from?: Given) => {
    setDraft({ scope: from?.scope ?? (projects.length === 1 ? projects[0]! : ""), email: from?.guest.email ?? "", day: dayFrom(new Date(), 14), purpose: from?.purpose ?? "absence" });
    go("form");
  };
  const look = () =>
    act(async () => {
      const [person, preview] = await Promise.all([sharing.person(draft.email), sharing.preview(draft.scope)]);
      const same = shares?.given.find((g) => g.state !== "ended" && g.scope === draft.scope && g.guest.email === person.email);
      if (same) throw new Error(`${person.name} can already read ${scopeLabel(same.scope)} until ${shortDay(same.until)}. Change the date in the list instead`);
      setReview({ person, preview });
      setPage("review");
    });
  const open = () =>
    act(async () => {
      const g = await sharing.open({ scope: draft.scope, email: review!.person.email, purpose: draft.purpose, until: endOfDay(draft.day)! });
      await load();
      setPage("list");
      setStatus({ text: `${g.guest.name} can read ${scopeLabel(g.scope)} until the end of ${longDay(g.until)}. rhizome sends no message, so tell them: they find it under Sharing, or through the link below.` });
    });
  const end = (g: Given) =>
    act(async () => {
      try {
        await sharing.end(g.id);
      } catch (e) {
        // Over in the meantime: that is what was asked for.
        if (!isGone(e)) throw e;
      }
      await load();
      setStatus({ text: `Ended. ${g.guest.name} can no longer read ${scopeLabel(g.scope)}.`, again: g });
    });

  const received = shares?.received ?? [];
  const running = shares?.given.filter((g) => g.state !== "ended") ?? [];
  const over = shares?.given.filter((g) => g.state === "ended") ?? [];

  return (
    <>
      <button className="btn ghost" onClick={show} aria-haspopup="dialog" title="Let a colleague read one of your projects until a date, and see what is open to you">
        Sharing{received.length ? ` · ${received.length} for you` : ""}
      </button>
      <dialog ref={dialog} className="sharing" aria-labelledby="sharing-title">
        <header>
          <h2 id="sharing-title" ref={heading} tabIndex={-1}>
            {page === "list" ? "Shared projects" : page === "form" ? "Share a project" : `Before you share ${scopeLabel(draft.scope)}`}
          </h2>
          <button className="close" onClick={() => dialog.current?.close()} aria-label="Close">×</button>
        </header>
        <div className="sharing-status" aria-live="polite">
          {status && (
            <p className={status.bad ? "bad" : ""}>
              {status.text} {status.again && <button className="link" onClick={() => start(status.again)}>Share it again</button>}
            </p>
          )}
        </div>

        {page === "list" && (
          <>
            {!shares && !status && <p className="muted">Loading the list.</p>}
            {received.length > 0 && (
              <section>
                <h3>Open to you</h3>
                <ul className="shares">
                  {received.map((r) => (
                    <li key={r.id} className="theirs">
                      <p className="share-what"><strong>{scopeLabel(r.scope)}</strong> from {r.holder.name}</p>
                      <p className="muted">You can read it until {longDay(r.until)}.</p>
                      <div className="share-actions">
                        <a className="btn" href={sharedHash(r.id)}>Open {r.holder.name}'s project</a>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {shares && (
              <section>
                {(received.length > 0 || running.length > 0) && <h3>Opened by you</h3>}
                {running.length === 0 ? (
                  <p>None of your projects is open to anybody. Before a holiday, for example, you can let one colleague read one project until a date. They cannot change your notes.</p>
                ) : (
                  <ul className="shares">{running.map((g) => <Share key={g.id} g={g} walk={walks[g.id]} busy={busy} onEnd={() => void end(g)} onChanged={(text) => { setStatus({ text }); void load(); }} onError={(e) => setStatus({ text: say(e), bad: true })} />)}</ul>
                )}
                {projects.length === 0 ? <p className="muted">You have no project yet. Notes that agents file under a project show up here to share.</p> : <button className="btn" onClick={() => start()}>Share a project</button>}
              </section>
            )}
            {over.length > 0 && (
              <details className="over">
                <summary>Ended ({over.length})</summary>
                <ul className="shares">{over.map((g) => <Share key={g.id} g={g} busy={busy} onError={(e) => setStatus({ text: say(e), bad: true })} />)}</ul>
              </details>
            )}
          </>
        )}

        {page === "form" && (
          <form
            className="share-form"
            onSubmit={(e) => {
              e.preventDefault();
              void look();
            }}
          >
            <label>
              Project
              <select required value={draft.scope} onChange={(e) => setDraft({ ...draft, scope: e.target.value })}>
                <option value="" disabled>Choose one</option>
                {projects.map((s) => <option key={s} value={s}>{scopeLabel(s)}</option>)}
              </select>
            </label>
            <label>
              Colleague's email address
              <input type="email" required autoComplete="off" list="shared-before" value={draft.email} onChange={(e) => setDraft({ ...draft, email: e.target.value })} aria-describedby="email-help" />
              <span id="email-help" className="muted">The address they sign in to rhizome with.</span>
              <datalist id="shared-before">{[...new Set((shares?.given ?? []).map((g) => g.guest.email).filter(Boolean))].map((m) => <option key={m} value={m!} />)}</datalist>
            </label>
            <div className="share-until">
              <DayField label="Last day they can read it" value={draft.day} onChange={(day) => setDraft({ ...draft, day })} />
              <div className="chips" role="group" aria-label="Pick a length">
                {[7, 14, 28].map((n) => {
                  const day = dayFrom(new Date(), n);
                  return <button key={n} type="button" className={`chip${draft.day === day ? " on" : ""}`} aria-pressed={draft.day === day} onClick={() => setDraft({ ...draft, day })}>{n / 7} {n === 7 ? "week" : "weeks"}</button>;
                })}
              </div>
            </div>
            <fieldset>
              <legend>Why</legend>
              {PURPOSES.map((p) => (
                <label key={p.id}>
                  <input type="radio" name="purpose" checked={draft.purpose === p.id} onChange={() => setDraft({ ...draft, purpose: p.id })} /> {p.says}
                </label>
              ))}
            </fieldset>
            <div className="share-actions">
              <button type="submit" className="btn" disabled={busy}>{busy ? "Looking" : "See what they will read"}</button>
              <button type="button" className="btn ghost" onClick={() => go("list")}>Cancel</button>
            </div>
            <p className="muted">Nothing is shared yet. You see every note first.</p>
          </form>
        )}

        {page === "review" && review && (
          <Review
            {...review}
            until={endOfDay(draft.day)!}
            busy={busy}
            onOpen={() => void open()}
            onBack={() => go("form")}
            onError={(e) => setStatus({ text: say(e), bad: true })}
            onNote={(id) => {
              dialog.current?.close();
              onOpenNote(id);
            }}
          />
        )}
      </dialog>
    </>
  );
}

function DayField({ label, value, onChange }: { label: string; value: string; onChange: (day: string) => void }) {
  const now = new Date();
  return (
    <label>
      {label}
      <input type="date" required min={dayFrom(now, 0)} max={dayFrom(now, MAX_DAYS)} value={value} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

function Review({ person, preview, until, busy, onOpen, onBack, onNote, onError }: { person: { name: string; email: string }; preview: Preview; until: string; busy: boolean; onOpen: () => void; onBack: () => void; onNote: (id: string) => void; onError: (e: unknown) => void }) {
  const [more, setMore] = useState<{ list: Preview["list"]; next: string | null }>({ list: [], next: preview.next });
  useEffect(() => setMore({ list: [], next: preview.next }), [preview]);
  const { kept } = preview;
  const name = person.name;
  const others = kept.projects;
  const notes = [...preview.list, ...more.list];
  const earlier = () => sharing.preview(preview.scope, more.next!).then((p) => setMore({ list: [...more.list, ...p.list], next: p.next }), onError);
  return (
    <div className="review-share">
      <p className="lead">
        <strong>{name}</strong> ({person.email}) can read <strong>{scopeLabel(preview.scope)}</strong> until the end of <strong>{longDay(until)}</strong>. Then it closes by itself.
      </p>
      <div className="share-sides">
        <section className="opens">
          <h3>{name} will read</h3>
          {notes.length === 0 ? (
            <p>Right now there is no note in this project that {name} could read.</p>
          ) : (
            <>
              <p>{preview.notes === 1 ? "This note" : `These ${preview.notes.toLocaleString("en")} notes`}, in full and with {preview.notes === 1 ? "its" : "their"} earlier versions. Something personal among them? Open it and move it to your profile or forget it first.</p>
              <ul className="preview-notes" tabIndex={0} aria-label={`Notes ${name} will read`}>
                {notes.map((n) => (
                  <li key={n.id}>
                    <button onClick={() => onNote(n.id)}>
                      <span className="text">{n.content}</span>
                      <span className="muted">{writtenBy(n, "you")}{n.t ? `, ${shortDay(n.t)}` : ""}</span>
                    </button>
                  </li>
                ))}
                {more.next && <li><button className="link" onClick={() => void earlier()}>Show earlier notes</button></li>}
              </ul>
            </>
          )}
          {preview.summary && <><h4>The summary of the project</h4><p className="quote">{preview.summary.text}</p></>}
          {preview.loops.length > 0 && <><h4>{plural(preview.loops.length, "open task", "open tasks")}</h4><ul className="plain">{preview.loops.map((l) => <li key={l.id}>{l.content}</li>)}</ul></>}
          <p>Notes that are added to this project before the end date can be read too.</p>
        </section>
        <section className="stays">
          <h3>Stays private</h3>
          <ul className="plain">
            <li>Your profile{kept.profile > 0 && `, ${plural(kept.profile, "note", "notes")}`}</li>
            <li>What your agents keep for themselves{kept.agents > 0 && `, ${plural(kept.agents, "note", "notes")}`}</li>
            <li>
              {others.length === 0 ? "Every other project you start" : others.length === 1 ? `Your other project, ${scopeLabel(others[0]!.scope)}` : `Your ${others.length} other projects: ${others.slice(0, 6).map((p) => scopeLabel(p.scope)).join(", ")}${others.length > 6 ? ` and ${others.length - 6} more` : ""}`}
            </li>
            <li>The conversations your notes come from{kept.conversations > 0 && `, ${kept.conversations.toLocaleString("en")} in this project`}</li>
            {kept.held > 0 && <li>{plural(kept.held, "note", "notes")} in this project that may belong in your profile</li>}
            {kept.archived > 0 && <li>{plural(kept.archived, "archived note", "archived notes")} of this project</li>}
          </ul>
          <p>{name} can mark notes as read. They cannot change, add or delete a note, and {name}'s agents get nothing from it. What {name} reads, they can copy.</p>
        </section>
      </div>
      <div className="share-actions">
        <button className="btn" onClick={onOpen} disabled={busy}>{busy ? "Opening" : `Let ${name} read ${scopeLabel(preview.scope)}`}</button>
        <button className="btn ghost" onClick={onBack} disabled={busy}>Change something</button>
      </div>
    </div>
  );
}

const ENDED = { you: "You ended it", guest: "They gave it back", admin: "An admin ended it" };

/** One project the person opened. Without `onEnd` it is over. */
function Share({ g, walk, busy, onEnd, onChanged, onError }: { g: Given; walk?: WalkCounts; busy: boolean; onEnd?: () => void; onChanged?: (text: string) => void; onError: (e: unknown) => void }) {
  const [moving, setMoving] = useState<string | null>(null);
  const [reads, setReads] = useState<Activity[] | null>(null);
  const [copied, setCopied] = useState(false);
  const name = g.guest.name;
  const now = new Date();
  /** Ended before its first day: nothing was handed over. */
  const began = !g.endedAt || g.endedAt > g.from;
  const days = new Set(g.reads.map((r) => shortDay(r.last))).size;
  const read = days === 0 ? (onEnd ? `${name} has not opened it yet.` : `${name} never opened it.`) : `${name} read in it on ${plural(days, "day", "days")}, last on ${shortDay(g.reads[0]!.last)}.`;
  const move = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const changed = await sharing.change(g.id, endOfDay(moving!)!);
      setMoving(null);
      onChanged!(`${name} can now read ${scopeLabel(g.scope)} until the end of ${longDay(changed.until)}.`);
    } catch (err) {
      onError(err);
    }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}${window.location.pathname}${sharedHash(g.id)}`);
      setCopied(true);
    } catch {
      onError(new Error("Copying is not allowed here"));
    }
  };
  return (
    <li>
      <div className="share-head">
        <div>
          <p className="share-what"><strong>{scopeLabel(g.scope)}</strong> to {name}{g.guest.email && <span className="muted"> {g.guest.email}</span>}</p>
          <p className="muted">
            {onEnd
              ? `${g.state === "planned" ? `From ${longDay(g.from)} until` : "Until"} ${longDay(g.until)}, ${left(g.until, now)}. ${purposeOf(g.purpose)}.`
              : g.endedBy ? `${ENDED[g.endedBy]} on ${shortDay(g.endedAt!)}.` : `Closed by itself on ${shortDay(g.until)}.`}
          </p>
          <p>{read}</p>
          {onEnd && walk && days > 0 && walk.handedOver > 0 && <WalkSum counts={walk} reader={name} />}
        </div>
        {onEnd && <button className="btn danger" onClick={onEnd} disabled={busy} aria-label={`End access to ${scopeLabel(g.scope)} for ${name}`}>End access</button>}
      </div>
      {(onEnd || days > 0 || began) && (
        <div className="share-links">
          {days > 0 && (
            <button className="link" aria-expanded={reads !== null} onClick={() => (reads ? setReads(null) : void sharing.activity(g.id).then((r) => setReads(r.reads), onError))}>{reads ? "Hide what was read" : "What was read"}</button>
          )}
          {!onEnd && began && <a className="link" href={recordHash(g.id)}>Record of this handover</a>}
          {onEnd && (
            <>
              <button className="link" aria-expanded={moving !== null} onClick={() => setMoving(moving === null ? dayFrom(new Date(g.until), 0) : null)}>Change the end date</button>
              <a className="link" href={sharedHash(g.id)}>See it as {name}</a>
              <button className="link" onClick={() => void copy()}>{copied ? "Link copied" : `Copy the link for ${name}`}</button>
            </>
          )}
        </div>
      )}
      {moving !== null && (
        <form className="share-move" onSubmit={(e) => void move(e)}>
          <DayField label="New last day" value={moving} onChange={setMoving} />
          <button type="submit" className="btn">Save the date</button>
        </form>
      )}
      {reads && <Reads list={reads} />}
    </li>
  );
}

function Reads({ list }: { list: Activity[] }) {
  // A request for something that is not there is no read.
  const real = list.filter((r) => r.what !== "note" || r.id);
  const byDay = new Map<string, Activity[]>();
  for (const r of real) byDay.set(shortDay(r.at), [...(byDay.get(shortDay(r.at)) ?? []), r]);
  const text = (r: Activity) =>
    r.what === "note" ? (r.label ? `Opened “${r.label}”` : "Opened a note that is gone since")
    : r.what === "notes" ? `Went through the list of notes${r.label ? ` on ${r.label}` : ""}, which shows how each one begins`
    : r.what === "search" ? `Searched, ${plural(r.notes, "note", "notes")} found`
    : r.what === "walk" ? "Loaded the walk, which shows how each note begins"
    : "Opened the project";
  return (
    <div className="reads">
      {[...byDay].map(([day, rows]) => (
        <section key={day}>
          <h4>{day}</h4>
          <ul className="plain">{rows.map((r, i) => <li key={i}><time dateTime={r.at}>{clock(r.at)}</time><span>{text(r)}{r.times > 1 && r.what !== "notes" && <span className="muted"> {r.times} times</span>}</span></li>)}</ul>
        </section>
      ))}
      <p className="muted">Search words are not recorded.</p>
    </div>
  );
}
