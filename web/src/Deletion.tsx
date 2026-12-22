// SPDX-License-Identifier: MIT
//
// "Delete everything about ...": the list first, then the words typed once more, then exactly that list, then its
// receipt (docs/deletion.md). A page of its own (Start.tsx), so nothing else on it can be mistaken for a part of it.

import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { scopeLabel } from "./canopyData";
import { brokeOff, type List, look, receiptOf, run, wentThrough } from "./deletionCalls";
import { counted, type DryRun, EMPTY, type Equal, type Form, KINDS, type Listed, type RunResult, selectionOf, sum, toType, typed, type Why } from "./deletionForm";
import { askBeforeLeaving } from "./leave";
import type { Me } from "./types";
import "./project-paper.css";
import "./deletion.css";

const LIMIT = 200;
const SHOWN = 50;
const day = (at: string) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
const time = (at: string) => new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
const n = (x: number) => x.toLocaleString("en");
const matches = (x: number) => `${n(x)} ${x === 1 ? "match" : "matches"}`;
const place = (scope: string) => (scope === "profile" ? "profile" : scope.replace(":", " "));

const WHY: Record<Why, string> = {
  selected: "",
  goes_along: "goes along with a match",
  same_words: "the same words from another source",
  same_words_elsewhere: "the same words from another source",
  also_from_elsewhere: "also comes from a conversation that stays",
  other_words: "other words for a note that goes",
  conversation_kept: "conversations are kept",
  edit_by_hand: "holds the words among others, change it by hand",
  similar: "similar in meaning",
  longer_word: "a longer form of the word",
};

/** One search from the form to its last round, and what it was about. */
interface Search { form: Form; ids: string[]; equal?: Equal; limit: number; no: number }
const subject = (f: Form) => (f.by === "scope" ? place(f.scope) : toType(f));
interface Done { no: number; about: string; list: List; result: RunResult; saved: boolean; trouble?: string }

export function Deletion() {
  const [me, setMe] = useState<Me | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [form, setForm] = useState<Form>(EMPTY);
  /** What the list on the page was made from. The form is closed while it stands. */
  const [asked, setAsked] = useState<Search | null>(null);
  const [dry, setDry] = useState<DryRun | null>(null);
  const [done, setDone] = useState<Done[]>([]);
  /** The last round left matches behind. How many is said by the next list: some of them went along with this one. */
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [trouble, setTrouble] = useState<string | null>(null);
  /** A round was sent and no answer came: until that is settled nothing else can be started. */
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [words, setWords] = useState("");
  /** A list the server had not deleted when it was asked after a lost answer. The request may still arrive, so it is asked about again before the next look. */
  const doubt = useRef<{ list: DryRun; from: Search } | null>(null);
  const searches = useRef(0);
  const heading = useRef<HTMLHeadingElement>(null);

  const load = useCallback(() => {
    setFailed(null);
    api.me().then(setMe, (e: Error) => setFailed(e.message));
  }, []);
  useEffect(load, [load]);
  // Reading goes on at what is new: the list, or what was deleted.
  useEffect(() => heading.current?.focus(), [dry, done.length]);

  const unsaved = done.some((d) => d.result.receipt && !d.saved);
  useEffect(() => {
    if (!unsaved && !open) return;
    const ask = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", ask);
    askBeforeLeaving(open ? "It is not known yet whether the last list was deleted. Leave anyway?" : "You have not saved the receipt. This page cannot find it again. Leave anyway?");
    return () => {
      window.removeEventListener("beforeunload", ask);
      askBeforeLeaving(null);
    };
  }, [unsaved, open]);

  const find = async (a: Search) => {
    const select = selectionOf(a.form, a.ids);
    if ("lacks" in select) return setTrouble(select.lacks);
    setTrouble(null);
    setDry(null);
    setWords("");
    setPicked(new Set());
    setAsked(a);
    setBusy("Looking. Nothing is deleted.");
    try {
      const late = doubt.current;
      if (late && (await wentThrough(late.list.hash))) {
        note(late.list, await run(late.list), late.from);
        doubt.current = null;
      }
      const { dry, limit } = await look(select, a.equal, a.limit, (l) => setBusy(`Too much at once. Looking for at most ${matches(l)}. Nothing is deleted.`));
      setAsked({ ...a, limit, equal: dry.equal });
      setDry(dry);
    } catch (e) {
      setTrouble(`The list could not be made, and nothing was deleted by looking. ${brokeOff(e) ? "The server gave no answer" : "The server says"}: ${(e as Error).message}.`);
    } finally {
      setBusy(null);
    }
  };

  const note = (list: DryRun, result: RunResult, from: Search) => setDone((d) => [...d, { no: from.no, about: subject(from.form), list, result, saved: false }]);
  const finish = (list: DryRun, result: RunResult) => {
    setOpen(false);
    setBusy(null);
    setTrouble(null);
    setDry(null);
    setWords("");
    setMore(list.left > 0);
    note(list, result, asked!);
    // The last round: look once more, so the page can say what is left.
    if (!list.left) void find(asked!);
  };
  /** After a lost answer: did it happen? Asking deletes nothing. */
  const settle = async (list: DryRun, tooHeavy = false) => {
    setBusy("Asking whether it was deleted.");
    try {
      // The request can be slower than the question about it, so a no is asked for twice.
      if ((await wentThrough(list.hash)) || (await new Promise((s) => setTimeout(s, 4_000)), await wentThrough(list.hash))) return finish(list, await run(list));
      doubt.current = { list, from: asked! };
      setOpen(false);
      setDry(null);
      if (tooHeavy) setAsked({ ...asked!, limit: Math.max(1, Math.floor(list.targets.length / 2)) });
      setTrouble(`It broke off. When the server was asked, this list had not been deleted. Look again to be sure.${tooHeavy ? " The next list is smaller." : ""}`);
    } catch {
      setOpen(true);
      setTrouble("The connection broke off. The list was deleted as a whole or not at all, but which of the two is not known yet.");
    }
    setBusy(null);
  };
  const remove = async (e: FormEvent) => {
    e.preventDefault();
    if (!dry || !asked || busy || open || !typed(asked.form, words)) return;
    setTrouble(null);
    setBusy(`Deleting ${sum(dry.counts)}.`);
    try {
      finish(dry, await run(dry));
    } catch (e) {
      if (brokeOff(e)) return settle(dry, (e as { status?: number }).status !== undefined);
      setBusy(null);
      setDry(null);
      setTrouble((e as Error).message.startsWith("the memory changed") ? "Something on this list changed after it was made, so nothing was deleted. Look again to see how it stands now." : `Nothing was deleted. The server says: ${(e as Error).message}.`);
    }
  };

  const update = (i: number, change: Partial<Done>) => setDone((d) => d.map((x, k) => (k === i ? { ...x, ...change } : x)));
  const save = async (i: number) => {
    const { hash, deletedAt } = done[i]!.result;
    try {
      const url = URL.createObjectURL(new Blob([JSON.stringify(await receiptOf(hash), null, 2)], { type: "application/json" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = `rhizome-deletion-receipt-${deletedAt.slice(0, 10)}-${hash.slice(0, 8)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      update(i, { saved: true, trouble: undefined });
    } catch (e) {
      update(i, { trouble: `No receipt: ${(e as Error).message}.` });
    }
  };

  const restart = () => {
    setAsked(null);
    setDry(null);
    setTrouble(null);
    setWords("");
    setMore(false);
  };
  const set = (change: Partial<Form>) => setForm({ ...form, ...change });
  const back = (
    <nav className="paper-bar">
      <a className="paper-back" href="#">Back to the map</a>
    </nav>
  );

  if (failed || !me || !me.linked) {
    return (
      <main className="paper deletion">
        {back}
        <h1>Delete everything about something</h1>
        {failed ? <><p role="alert">Your memory could not be reached: {failed}</p><p><button className="btn" onClick={load}>Try again</button></p></> : <p role="status">{me ? "No memory belongs to this account." : "Opening your memory."}</p>}
      </main>
    );
  }

  const scopes = [...(me.scopes ?? [])].sort((a, b) => a.localeCompare(b));
  const about = asked && subject(asked.form);
  /** Rounds of the search on the page. What was deleted before it stands at the end, with its receipts. */
  const round = done.filter((d) => d.no === asked?.no).length;
  const rounds = dry !== null && (dry.left > 0 || round > 0);
  const list = (of: Done[], title: ReactNode, more = false) => (
    <section className="done" aria-label="Deleted">
      {title}
      <ol>
        {of.map((d) => {
          const { result: r, saved, trouble } = d;
          const i = done.indexOf(d);
          const same = done.filter((x) => x.no === d.no);
          return (
            <li key={r.hash}>
              <p className="says">{same.length > 1 || more ? `Round ${same.indexOf(d) + 1} of “${d.about}”` : `“${d.about}”`}: {sum(r.counts)}, on {day(r.deletedAt)} at {time(r.deletedAt)}.</p>
              {r.receipt ? (
                <p><button className={saved ? "btn ghost" : "btn"} onClick={() => void save(i)}>{saved ? "Save the receipt again" : "Save the receipt"}</button> {!saved && <span className="muted">This page cannot find it again later.</span>}</p>
              ) : <p className="muted">There is no receipt: tasks, summaries and rules are not in the write chain.</p>}
              {trouble && <p role="alert" className="trouble">{trouble}</p>}
            </li>
          );
        })}
      </ol>
      <Aftermath last={of.at(-1)!} onResult={(result) => update(done.indexOf(of.at(-1)!), { result })} />
    </section>
  );
  const earlier = done.filter((d) => d.no !== asked?.no);
  const none = dry !== null && dry.targets.length === 0;

  return (
    <main className="paper deletion">
      {back}

      {!asked && (
        <form onSubmit={(e) => { e.preventDefault(); void find({ form, ids: [], limit: LIMIT, no: ++searches.current }); }}>
          <h1><label htmlFor="about">Delete everything about</label></h1>
          {form.by === "scope" ? (
            <select id="about" className="about" value={form.scope} onChange={(e) => set({ scope: e.target.value })}>
              <option value="">Pick one</option>
              {scopes.map((s) => <option key={s} value={s}>{place(s)}</option>)}
            </select>
          ) : (
            <input id="about" className="about" value={form.words} onChange={(e) => set({ words: e.target.value })} maxLength={200} autoComplete="off" spellCheck={false} />
          )}
          <fieldset>
            <legend>This is</legend>
            {([["name", "a name", "The words, and everything your memory links to this person or thing."], ["text", "exact words", "These words in this order, wherever they stand."], ["scope", "a whole project", "All of it, with its summaries and rules. Your profile and an agent's own notes can be picked too."]] as const).map(([by, label, says]) => (
              <label key={by}><input type="radio" name="by" checked={form.by === by} onChange={() => set({ by, scope: "" })} /><span>{label}<small>{says}</small></span></label>
            ))}
          </fieldset>
          <fieldset className="narrow">
            <legend>Only</legend>
            {form.by !== "scope" && <label>in <select value={form.scope} onChange={(e) => set({ scope: e.target.value })}><option value="">the whole memory</option>{scopes.map((s) => <option key={s} value={s}>{place(s)}</option>)}</select></label>}
            <label>from <input type="date" value={form.from} onChange={(e) => set({ from: e.target.value })} /></label>
            <label>to <input type="date" value={form.to} onChange={(e) => set({ to: e.target.value })} /></label>
            <label className="check"><input type="checkbox" checked={form.keepConversations} onChange={(e) => set({ keepConversations: e.target.checked })} /> Keep the conversations, delete only what was noted</label>
          </fieldset>
          {trouble && <p role="alert" className="trouble">{trouble}</p>}
          <button type="submit" className="btn">Show me what would go</button>
          <p className="muted">This only looks. You see the whole list before anything is deleted.</p>
        </form>
      )}

      {round > 0 && list(done.filter((d) => d.no === asked!.no), <h1 ref={dry || busy ? undefined : heading} tabIndex={-1}>Deleted</h1>, more)}

      {asked && !dry && !round && <h1>“{about}”</h1>}
      {busy && <p role="status" className="busy">{busy}</p>}
      {asked && trouble && <p role="alert" className="trouble">{trouble}</p>}
      {asked && !busy && !dry && (
        <div className="next">
          {!trouble && more && <p>There is more about “{about}”, and it is still in your memory.</p>}
          <button className="btn" onClick={() => void find(asked)}>{trouble || !round ? "Look again" : "Look at the next round"}</button>
          <button className="btn ghost" onClick={restart}>{round ? "Delete something else" : "Change the search"}</button>
        </div>
      )}
      {open && dry && !busy && <p className="next"><button className="btn" onClick={() => { setTrouble(null); void settle(dry); }}>Find out</button></p>}

      {asked && dry && !open && (
        <>
          <header>
            {round > 0
              ? <h2 ref={heading} tabIndex={-1}>{none ? `Looked again: nothing more to delete for “${about}”` : `Not deleted yet: “${about}”`}</h2>
              : <h1 ref={heading} tabIndex={-1}>{none ? "Nothing to delete for" : "Would go:"} “{about}”</h1>}
            {!none && <p>{sum(dry.counts)}. Nothing on this list is deleted yet.</p>}
            {!none && rounds && <p>This is round {round + 1}. {matches(dry.targets.length + dry.left)} {dry.targets.length + dry.left === 1 ? "is" : "are"} in your memory now{dry.left > 0 && ", too many for one round. What is not on this list stays until you have looked at it and confirmed it in a round of its own"}.</p>}
            <p><button className="link" onClick={restart} disabled={busy !== null}>{round ? "Delete something else" : "Change the search"}</button></p>
          </header>

          {dry.goes.length > 0 && (
            <section aria-label="Would go">
              {KINDS.map((k) => <Entries key={`${dry.hash}${k}`} title={(x) => counted(x, k)} of={dry.goes.filter((g) => g.kind === k)} />)}
              {dry.equal === "delete" && <p><button className="link" onClick={() => void find({ ...asked, equal: "keep" })}>Keep the same words where they have another source</button></p>}
            </section>
          )}

          <section aria-label="Would stay">
            <Entries title={(x) => `${none ? "Still in your memory" : "Would stay"}: ${n(x)}`} of={dry.stays} open />
            {asked.form.by === "scope" && (asked.form.from || asked.form.to) && <p>Summaries and rules of {place(asked.form.scope)} stay, because you picked only a stretch of time.</p>}
            {dry.stays.some((s) => s.why === "same_words_elsewhere") && <p><button className="link" onClick={() => void find({ ...asked, equal: "delete" })}>Delete the same words from other sources too</button></p>}
          </section>

          {(dry.similar.length > 0 || !dry.byMeaning) && (
            <section aria-label="Look at these">
              <Entries
                title={() => "Not on the list, but look at these"}
                lead="The search goes by words and misses what was said in other ones. Tick what belongs to it."
                of={dry.similar}
                open
                pick={(l) => <input type="checkbox" checked={picked.has(l.id)} onChange={(e) => { const next = new Set(picked); if (e.target.checked) next.add(l.id); else next.delete(l.id); setPicked(next); }} />}
              />
              {!dry.byMeaning && <p>The search by meaning did not answer, so there may be more in other words.</p>}
              {picked.size > 0 && <p><button className="btn" onClick={() => void find({ ...asked, ids: [...asked.ids, ...picked] })}>Add {n(picked.size)} and make a new list</button></p>}
            </section>
          )}
          {asked.ids.length > 0 && !none && <p>You added {n(asked.ids.length)} by hand. <button className="link" onClick={() => void find({ ...asked, ids: [] })}>Take {asked.ids.length === 1 ? "it" : "them"} off again</button></p>}

          {(!none || round > 0) && <NotReached dry={dry} />}

          {!none && (
            <form className="confirm" onSubmit={(e) => void remove(e)}>
              <h2>Delete {rounds ? `round ${round + 1}` : "this list"}</h2>
              <p>It cannot be taken back. Exactly this list goes. If something on it changes before you confirm, nothing is deleted.</p>
              <label htmlFor="typed">Type <strong>{toType(asked.form)}</strong> to go on</label>
              <input id="typed" value={words} onChange={(e) => setWords(e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} disabled={busy !== null} />
              <button type="submit" className="btn danger" disabled={busy !== null || !typed(asked.form, words)}>Delete {sum(dry.counts)}</button>
              {picked.size > 0 && <p className="trouble">What you ticked above is not part of this list. Make a new one to include it.</p>}
            </form>
          )}
        </>
      )}

      {earlier.length > 0 && list(earlier, <h2>Deleted before, on this page</h2>)}
    </main>
  );
}

/** Entries with their date, place and reason in the margin. A long list opens step by step, and its title always has the full number. */
function Entries({ title, lead, of, open, pick }: { title: (count: number) => string; lead?: string; of: Listed[]; open?: boolean; pick?: (l: Listed) => ReactNode }) {
  const [shown, setShown] = useState(SHOWN);
  if (!of.length) return null;
  return (
    <>
      <h2>{title(of.length)}</h2>
      {lead && <p className="lead">{lead}</p>}
      <ul>
        {of.slice(0, shown).map((l) => {
          const text = <span dir="auto">{l.text || "(no text)"}</span>;
          return (
            <li key={`${l.kind}${l.id}`}>
              <div className="says">{pick ? <label className="tick">{pick(l)}{text}</label> : text}</div>
              <p className="margin">
                <span>{l.at ? day(l.at) : "no date"}</span> <span>{open ? `${counted(1, l.kind).slice(2)}, ` : ""}{place(l.scope)}</span>
                {Boolean(l.excerpts) && <> <span>{n(l.excerpts!)} {l.excerpts === 1 ? "excerpt" : "excerpts"}</span></>}
                {WHY[l.why] && <> <span>{WHY[l.why]}</span></>}
                {open && (l.kind === "note" || l.kind === "conversation" || l.kind === "claim") && <> <span><a href={`#note=${encodeURIComponent(l.id)}`} target="_blank" rel="noreferrer">Open</a></span></>}
              </p>
            </li>
          );
        })}
      </ul>
      {of.length > shown && <p><button className="link" onClick={() => setShown(shown + 200)}>Show {n(Math.min(200, of.length - shown))} more of {n(of.length)}</button></p>}
    </>
  );
}

function NotReached({ dry }: { dry: DryRun }) {
  const old = dry.leftovers.merged + dry.leftovers.current + dry.leftovers.unknown;
  return (
    <section className="reach">
      <h2>What this does not reach</h2>
      <ul>
        <li>Recovery copies and backups of the database. On Cloudflare they last 30 days, and nobody can shorten that.</li>
        <li>Exports and receipts that were saved before.</li>
        <li>What agents, their providers or colleagues were already given.</li>
        <li>The server's own logs. They hold no memory text.</li>
        <li>The activity log. It keeps that something was deleted, and when, without the text.</li>
        <li>Names of files you brought in. They stay so that a file is not brought in twice.</li>
        <li>An excerpt you once forgot by itself. Its conversation still holds the words, and this search does not find it.</li>
        {old > 0 && <li>{n(old)} {old === 1 ? "note" : "notes"} left over from deletions by an earlier version, unless they match.</li>}
      </ul>
    </section>
  );
}

/** What still exists after a round, and until when. */
function Aftermath({ last: { list, result: last }, onResult }: { last: Done; onResult: (r: RunResult) => void }) {
  const { raw, vectors } = last.pending;
  const [failed, setFailed] = useState<string | null>(null);
  // The list is gone, so sending it again deletes nothing and says how far the background is.
  const again = () => run(list).then((r) => { setFailed(null); onResult(r); }, (e: Error) => setFailed(e.message));
  return (
    <div className="after">
      <p>{last.recoveryEnds ? `Recovery copies of the database still hold it until ${day(last.recoveryEnds)}.` : "This server names no recovery copies. If you keep backups of it, they still hold what was deleted."}</p>
      {raw + vectors > 0 && <p>Still being cleared in the background: {[raw && `${n(raw)} raw ${raw === 1 ? "copy" : "copies"}`, vectors && `${n(vectors)} search ${vectors === 1 ? "entry" : "entries"}`].filter(Boolean).join(" and ")}. <button className="link" onClick={() => void again()}>Check again</button>{failed && ` No answer: ${failed}.`}</p>}
      <p>A receipt lists what was deleted by its ids, without any text. It has no seal until midnight UTC; the checker says how to save it again with one. <a href="/check.html" target="_blank" rel="noreferrer">Check a receipt</a></p>
    </div>
  );
}
