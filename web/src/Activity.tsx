// SPDX-License-Identifier: MIT
//
// "What your agents did": which agent read, wrote or deleted what, and when. The rows come from the memory's own
// log (activityLog.ts puts them into words). What colleagues read in a shared project stands in Sharing.

import { useCallback, useRef, useState } from "react";
import { type ActivityLog, days, did, type Did, type Entry, type GivenNote, type Line, names, place, refOf, says, who } from "./activityLog";
import { api } from "./api";
import "./activity.css";

/** How many rows the log is asked for: the most it answers. */
const ROWS = 200;
const KINDS: { id: Did | "all"; name: string }[] = [
  { id: "all", name: "Everything" },
  { id: "read", name: "Read" },
  { id: "wrote", name: "Wrote or changed" },
  { id: "deleted", name: "Deleted" },
];
const NONE: Record<Did | "all", string> = { all: "Nothing", read: "Nothing read", wrote: "Nothing written or changed", deleted: "Nothing deleted" };

const clock = (at: string) => new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
const longDay = (at: string) => new Date(at).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" });

/** The notes behind one start, asked for when it is opened. */
function Given({ entry, onOpen }: { entry: Entry; onOpen: (id: string) => void }) {
  const [notes, setNotes] = useState<GivenNote[] | "failed" | null>(null);
  const load = () => {
    setNotes(null);
    void api.given(entry.client, entry.at).then((r) => setNotes(r.notes), () => setNotes("failed"));
  };
  return (
    <details className="given" onToggle={(e) => { if (e.currentTarget.open && !Array.isArray(notes)) load(); }}>
      <summary>Which notes</summary>
      {notes === null && <p role="status">Loading the notes.</p>}
      {notes === "failed" && <p role="alert">The notes could not be loaded. <button className="again" onClick={load}>Try again</button></p>}
      {Array.isArray(notes) && notes.length === 0 && <p>These notes were deleted since.</p>}
      {Array.isArray(notes) && notes.length > 0 && (
        <ul>
          {notes.map((n) => (
            <li key={n.id}>
              <button className="words" onClick={() => onOpen(n.id)}>{n.text}</button>
              <span>{place(n.scope)}{n.past && ", no longer current"}</span>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

export function Activity({ onOpenNote }: { onOpenNote: (id: string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [log, setLog] = useState<ActivityLog | "failed" | null>(null);
  /** An agent's id, or "agent" for all of them, "you", "rhizome". */
  const [whose, setWhose] = useState("agent");
  const [kind, setKind] = useState<Did | "all">("all");

  const load = useCallback(async () => {
    setLog(null);
    setLog(await api.activity(ROWS).catch(() => "failed" as const));
  }, []);
  const show = () => {
    dialog.current?.showModal();
    void load();
  };

  const ready = log && log !== "failed" ? log : null;
  const rows = ready?.activity ?? [];
  const name = names(ready?.agents ?? []);
  const nameOf = (client: string) => ({ agent: name.get(client) ?? "An agent that was removed", you: "You", rhizome: "rhizome", colleague: "A colleague", admin: "An admin" })[who(client)];
  const own = rows.filter((r) => who(r.client) === "agent");
  const agents = [...new Set(own.map((r) => r.client))];
  const by = rows.filter((r) => whose === who(r.client) || whose === r.client);
  const shown = by.filter((r) => kind === "all" || did(r.action) === kind);
  const deleted = new Set(rows.filter((r) => r.action === "forget.item" || r.action === "forget.episode").map(refOf));
  const pick = (id: string, label: string, n: number, inner = false) => (
    <li key={id} className={inner ? "one" : ""}>
      <button aria-pressed={whose === id} onClick={() => setWhose(id)}>
        <span>{label}</span> <span className="n">{n}</span>
      </button>
    </li>
  );
  const count = (w: string) => rows.filter((r) => who(r.client) === w).length;

  const open = (id: string) => { dialog.current?.close(); onOpenNote(id); };
  const about = ({ entry }: Line) => {
    if (entry.action === "context") return <Given entry={entry} onOpen={open} />;
    const id = refOf(entry);
    if (!id || did(entry.action) === "deleted") return null;
    if (deleted.has(id)) return <p className="gone">Deleted since.</p>;
    const words = ready?.texts[id];
    return words ? <button className="words" onClick={() => open(id)}>{words}</button> : null;
  };

  return (
    <>
      <button className="btn ghost" onClick={show} aria-haspopup="dialog" title="Which agent read, wrote or deleted what in your memory, and when">What your agents did</button>
      <dialog ref={dialog} className="activity" aria-labelledby="activity-title">
        <header>
          <h2 id="activity-title">What your agents did</h2>
          <button className="shut" onClick={() => dialog.current?.close()}>Back to the map</button>
        </header>
        {!log && <p className="quiet" role="status">Loading the record.</p>}
        {log === "failed" && <p role="alert">The record could not be loaded. <button className="again" onClick={() => void load()}>Try again</button></p>}
        {ready && (
          <div className="activity-body">
            <nav aria-label="Whose actions">
              <ul>
                {pick("agent", "All your agents", own.length)}
                {agents.map((id) => pick(id, nameOf(id), own.filter((r) => r.client === id).length, true))}
                {pick("you", "You", count("you"))}
                {pick("rhizome", "rhizome itself", count("rhizome"))}
                {count("colleague") > 0 && pick("colleague", "Colleagues", count("colleague"))}
                {count("admin") > 0 && pick("admin", "Admins", count("admin"))}
              </ul>
            </nav>
            <div className="record">
              <div className="kinds" role="group" aria-label="What was done">
                {KINDS.map((k) => <button key={k.id} aria-pressed={kind === k.id} onClick={() => setKind(k.id)}>{k.name}</button>)}
              </div>
              {shown.length === 0 && (
                <p className="quiet">
                  {!ready.back && by.length === 0 && whose === "agent"
                    ? "No agent has used your memory yet. Once you connect one, everything it searches, writes or deletes is listed here."
                    : `${NONE[kind]} ${ready.back ? `since ${longDay(ready.back)}` : "so far"}.`}
                </p>
              )}
              {days(shown).map((g) => (
                <section key={g.day}>
                  <h3>{longDay(g.day)}</h3>
                  <ol>
                    {g.lines.map((l, i) => (
                      <li key={`${l.entry.at}${i}`} className={did(l.entry.action)}>
                        <time dateTime={l.entry.at}>{clock(l.since) === clock(l.entry.at) ? clock(l.entry.at) : `${clock(l.since)} to ${clock(l.entry.at)}`}</time>
                        <div>
                          <p><strong>{nameOf(l.entry.client)}</strong> {says(l.entry, l.times)}</p>
                          {about(l)}
                        </div>
                      </li>
                    ))}
                  </ol>
                </section>
              ))}
              <footer>
                <p>
                  {ready.back && `This page goes back to ${longDay(ready.back)}. `}
                  The full record is a <a href="/ui/api/audit/export" download>table to download</a>. It holds no text of your notes, so a deleted one cannot be read there.
                </p>
                <p>
                  “Started” means the agent asked for an overview of your memory. You see the notes it was given, in their words of today.
                  It may also have been given summaries, open tasks and rules, which are not listed. A start without any note is missing here, and a deleted note is gone from the starts too.
                  {ready.startsBack && ` Starts are listed back to ${longDay(ready.startsBack)}.`}
                </p>
                <p>What colleagues read is under Sharing.</p>
              </footer>
            </div>
          </div>
        )}
      </dialog>
    </>
  );
}
