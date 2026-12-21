// SPDX-License-Identifier: MIT
//
// The dream journal: what dreaming changed, in its own words why, with the text before and after.
// While it is open the grove lights the notes it touched. A change can be taken back from here.
// What dreaming would not decide alone (it would overrule the person) stands on top as a question, and
// so does a decision whose reason was replaced or forgotten.

import { useState } from "react";
import type { DreamChange, Stats } from "./types";

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });
const clock = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { timeStyle: "short" });

/** What a change did, as one line, and the words over its two texts. */
export function describeChange(c: DreamChange): { did: string; before: string; after: string } {
  if (c.action === "import") {
    const i = c.import ?? { name: "a folder", files: 0, added: 0, skipped: 0 };
    return { did: `you brought in ${i.name}: ${count(i.added, "note", "notes")} from ${count(i.files, "file", "files")}`, before: "", after: "" };
  }
  if (c.action === "move") {
    const n = c.move?.conversations ?? 0;
    return { did: `you moved a note out of ${c.move?.from ?? "a project"} to your profile${n ? `, and ${count(n, "conversation", "conversations")} out of the project` : ""}`, before: "note", after: "" };
  }
  if (c.action === "merge") return { did: "merged a note into one that says the same", before: "dropped", after: "kept" };
  if (c.action === "supersede") return { did: "marked a note as replaced by a newer one", before: "was", after: "now" };
  if (c.action === "rewrite") return { did: "reworded a note so it stands on its own", before: "was", after: "now" };
  if (c.action === "kind") return { did: `filed a ${c.before ?? "note"} as a ${c.after ?? "note"}`, before: "", after: "" };
  const n = c.members?.length ?? 0;
  return { did: n ? `wrote a summary of ${n} notes` : "wrote a summary", before: "", after: "summary" };
}

const count = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** Today's dreaming in one line: what it read, what it changed, what it cost, and whether it holds back. */
export function dreamingLine(d: NonNullable<Stats["dreaming"]>): string {
  const t = d.today;
  const parts: string[] = [];
  if (t.groups === 0) parts.push("Dreaming has not read anything today.");
  else {
    const tokens = t.tokens_in + t.tokens_out;
    parts.push(
      `Dreaming today: read ${count(t.groups, "group", "groups")} of notes${d.daily_limit ? ` of at most ${d.daily_limit.toLocaleString()}` : ""}, made ${count(t.changes, "change", "changes")}` +
        `${t.rejected ? `, and its guards turned down ${count(t.rejected, "proposal", "proposals")}` : ""}${tokens ? `, for ${count(tokens, "token", "tokens")}` : ""}.`,
    );
  }
  if (d.paused) parts.push("It stopped for today, because the guards turned down most of what the model proposed.");
  else if (d.resting) parts.push("It rests for today: the older notes it read again needed no change.");
  if (d.questions) parts.push(`${count(d.questions, "question waits", "questions wait")} for you in the dream journal.`);
  return parts.join(" ");
}

/** What a question would do when the person says yes, and the words over its two texts. */
export function describeQuestion(c: DreamChange): { would: string; before: string; after: string } {
  if (c.action === "merge") return { would: "Merge this note into one that says the same?", before: "would go", after: "would stay" };
  if (c.action === "supersede") return { would: "Mark this note as replaced by the later one?", before: "would be replaced", after: "would stand" };
  return { would: "Reword this note so it stands on its own?", before: "now", after: "would read" };
}

/** The questions that still wait for a yes or no. */
export const asked = (changes: DreamChange[]): DreamChange[] => changes.filter((c) => c.state === "asked");

/** The changes that were made: questions dreaming asked are no changes, whatever their answer. */
export const made = (changes: DreamChange[]): DreamChange[] => changes.filter((c) => !c.state || c.state === "done");

/** Ids of the notes the changes touched: the grove lights these. */
export function touched(changes: DreamChange[]): Set<string> {
  const out = new Set<string>();
  for (const c of made(changes)) {
    if (c.undone_at || c.action === "import") continue;
    out.add(c.note);
    if (c.other) out.add(c.other);
    for (const m of c.members ?? []) out.add(m);
  }
  return out;
}

interface Props {
  changes: DreamChange[];
  /** More changes may follow the oldest one listed. */
  more: boolean;
  onMore: () => void;
  onSelect: (id: string) => void;
  onUndo: (seq: number) => void;
  /** The person's yes (apply) or no to a question. */
  onAnswer: (seq: number, apply: boolean) => void;
  /** A changed reason: keep the decision (no text), or put these words in its place. */
  onAnswerReason: (seq: number, content?: string) => void;
  onClose: () => void;
}

export function Journal({ changes: rows, more, onMore, onSelect, onUndo, onAnswer, onAnswerReason, onClose }: Props) {
  const changes = made(rows);
  const questions = asked(rows).filter((c) => c.action !== "reason");
  const reasons = asked(rows).filter((c) => c.action === "reason");
  let last = "";
  return (
    <section className="results journal" aria-label="Dream journal">
      <header>
        <span className="label">dream journal · {changes.length} {changes.length === 1 ? "change" : "changes"}</span>
        <button className="close" onClick={onClose} aria-label="Close journal">×</button>
      </header>
      <p className="muted">While you are away, dreaming tidies the memory: it merges repeats, marks what a newer note replaced and rewords unclear notes. Every change is listed here with its reason, and lit on the map. Folders you bring in are listed too, so you can take them back.</p>
      {reasons.length > 0 && (
        <div className="asks">
          <h4 className="label">{reasons.length === 1 ? "a decision asks you" : `decisions ask you · ${reasons.length}`}</h4>
          <ol>
            {reasons.map((c) => <li key={c.seq}><ReasonQuestion change={c} onSelect={onSelect} onAnswer={onAnswerReason} /></li>)}
          </ol>
        </div>
      )}
      {questions.length > 0 && (
        <div className="asks">
          <h4 className="label">{questions.length === 1 ? "dreaming asks you" : `dreaming asks you · ${questions.length}`}</h4>
          <ol>
            {questions.map((c) => {
              const words = describeQuestion(c);
              return (
                <li key={c.seq}>
                  <article>
                    <p className="did">
                      <span className="label">{day(c.at)} · {c.scope}</span>
                      {words.would}
                    </p>
                    {c.reason && <p className="why">{c.reason}</p>}
                    {c.blocked && <p className="held-back">Dreaming did not decide this alone: {c.blocked}.</p>}
                    {c.before && (
                      <button onClick={() => onSelect(c.note)}>
                        <span className="label">{words.before}</span>
                        <span className="text">{c.before}</span>
                      </button>
                    )}
                    {c.after && (
                      <button onClick={() => onSelect(c.other ?? c.note)}>
                        <span className="label">{words.after}</span>
                        <span className="text">{c.after}</span>
                      </button>
                    )}
                    {c.can_answer ? (
                      <p className="foot-line answer">
                        <button className="btn" onClick={() => onAnswer(c.seq, true)}>Yes, do it</button>
                        <button className="btn ghost" onClick={() => onAnswer(c.seq, false)}>No, leave it</button>
                      </p>
                    ) : (
                      <p className="muted">This can no longer be answered here: the notes changed since it was asked, or this part of the memory is not yours to change.</p>
                    )}
                  </article>
                </li>
              );
            })}
          </ol>
        </div>
      )}
      {changes.length === 0 && <p className="muted">Nothing changed yet.</p>}
      <ol>
        {changes.map((c) => {
          const words = describeChange(c);
          const head = day(c.at) === last ? null : (last = day(c.at));
          const textual = c.action !== "kind" && c.action !== "import";
          return (
            <li key={c.seq} className={c.undone_at ? "undone" : ""}>
              {head && <h4 className="label">{head}</h4>}
              <article>
                <p className="did">
                  <span className="label">{clock(c.at)} · {c.scope}</span>
                  {words.did}
                </p>
                {c.reason && <p className="why">{c.reason}</p>}
                {textual && c.before && (
                  <button onClick={() => onSelect(c.action === "rewrite" && c.other ? c.other : c.note)}>
                    <span className="label">{words.before}</span>
                    <span className={c.action === "move" ? "text" : "text before"}>{c.before}</span>
                  </button>
                )}
                {textual && c.after && (
                  <button onClick={() => onSelect(c.action === "rewrite" || c.action === "rollup" || !c.other ? c.note : c.other)}>
                    <span className="label">{words.after}</span>
                    <span className="text">{c.after}</span>
                  </button>
                )}
                {c.action === "import" && c.undone_at && c.import?.kept ? (
                  <p className="muted">{count(c.import.kept, "note stayed", "notes stayed")}: other notes were merged into {c.import.kept === 1 ? "it" : "them"}, or you moved {c.import.kept === 1 ? "it" : "them"}.</p>
                ) : null}
                {c.action === "kind" && <button onClick={() => onSelect(c.note)}><span className="label">note</span><span className="text">open it</span></button>}
                <p className="foot-line">
                  <span className="label">{c.action === "import" || c.action === "move" ? c.action : (c.model ?? "dreaming")}</span>
                  {c.undone_at ? <span className="muted">taken back on {day(c.undone_at)}</span> : c.can_undo ? <button className="link" onClick={() => onUndo(c.seq)}>Take back</button> : null}
                </p>
              </article>
            </li>
          );
        })}
      </ol>
      {more && <button className="btn ghost" onClick={onMore}>Earlier changes</button>}
    </section>
  );
}

/** The words of a note, to be changed. */
export function ReviseForm({ was, save, label, onSave, onCancel }: { was: string; save: string; label: string; onSave: (content: string) => void; onCancel: () => void }) {
  const [draft, setDraft] = useState(was);
  const text = draft.trim();
  return (
    <form
      className="revise"
      onSubmit={(e) => {
        e.preventDefault();
        if (text) onSave(text);
      }}
    >
      <textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={4} maxLength={8000} aria-label={label} autoFocus />
      <p className="foot-line answer">
        <button className="btn" type="submit" disabled={!text || text === was.trim()}>{save}</button>
        <button className="btn ghost" type="button" onClick={onCancel}>Cancel</button>
      </p>
    </form>
  );
}

/** A decision whose reason was replaced or forgotten: does it still stand? */
export function ReasonQuestion({ change: c, open = true, onSelect, onAnswer }: { change: DreamChange; /** Show the decision's own text (not on its own card). */ open?: boolean; onSelect: (id: string) => void; onAnswer: Props["onAnswerReason"] }) {
  const [revising, setRevising] = useState(false);
  return (
    <article>
      <p className="did">
        <span className="label">{day(c.at)} · {c.scope}</span>
        {c.other ? "A reason for this decision was replaced. Does it still stand?" : "A reason for this decision was forgotten. Does it still stand?"}
      </p>
      {open && (
        <button onClick={() => onSelect(c.note)}>
          <span className="label">the decision</span>
          <span className="text">{c.decision}</span>
        </button>
      )}
      {c.was && c.before && (
        <button onClick={() => onSelect(c.was!)}>
          <span className="label">the reason was</span>
          <span className="text before">{c.before}</span>
        </button>
      )}
      {c.other && c.after && (
        <button onClick={() => onSelect(c.other!)}>
          <span className="label">and is now</span>
          <span className="text">{c.after}</span>
        </button>
      )}
      {!c.can_answer ? (
        <p className="muted">This part of the memory is not yours to change.</p>
      ) : !revising ? (
        <p className="foot-line answer">
          <button className="btn" onClick={() => onAnswer(c.seq)}>Keep</button>
          <button className="btn ghost" onClick={() => setRevising(true)}>Revise</button>
        </p>
      ) : (
        <ReviseForm was={c.decision ?? ""} save="Save the new decision" label="The decision as it reads now" onSave={(t) => onAnswer(c.seq, t)} onCancel={() => setRevising(false)} />
      )}
    </article>
  );
}
