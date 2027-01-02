// SPDX-License-Identifier: MIT
import { useEffect, useState } from "react";
import { api } from "./api";
import { AtomCard } from "./AtomCard";
import { importedFrom } from "./assistants";
import { ClaimPathView } from "./ClaimPath";
import { TRUST_COLOR } from "./colors";
import { DecisionCard } from "./Decision";
import { ReviseForm } from "./Journal";
import { type Moment, sayDay } from "./moment";
import { STORY_KINDS, type Step, storyOf } from "./story";
import type { Detail, MemoryItem, MovePreview, Neighbour } from "./types";

const RELATION: Record<string, { out: string; in: string }> = {
  supersedes: { out: "replaces", in: "replaced by" },
  merged_into: { out: "merged into", in: "absorbed" },
  reworded_from: { out: "reworded from", in: "earlier wording of" },
  contradicts: { out: "contradicts", in: "contradicted by" },
  similar: { out: "similar to", in: "similar to" },
  derived_from: { out: "learned from", in: "taught" },
  supports: { out: "a reason for", in: "rests on" },
};

const TRUST_LABEL: Record<string, string> = {
  user_explicit: "you said it",
  user_confirmed: "you confirmed it",
  agent_inference: "an agent concluded it",
  tool: "from a tool or a website",
};

/** Whose hand a note is in. */
function saidBy(item: MemoryItem): string {
  if (item.saidBy === "user") return "typed by you";
  if (item.saidBy === "file") return importedFrom(item.agent, "from a folder you brought in");
  if (item.saidBy === "website") return "kept from a website by you";
  return item.trust === "user_explicit" ? `reported by ${item.agent}, as your words` : `reported by ${item.agent}`;
}

const date = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function DetailPanel({ id, past, onClose, onSelect, onChanged }: { id: string; past: Moment | null; onClose: () => void; onSelect: (id: string) => void; onChanged: (msg: string) => void }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmForget, setConfirmForget] = useState(false);
  const [gone, setGone] = useState<{ recoveryEnds: string | null } | null>(null);
  const [revising, setRevising] = useState(false);

  useEffect(() => {
    let live = true;
    setDetail(null);
    setError(null);
    setConfirmForget(false);
    setGone(null);
    setRevising(false);
    api.detail(id).then((d) => live && setDetail(d)).catch((e) => live && setError(String(e.message)));
    return () => {
      live = false;
    };
  }, [id]);

  const forget = async () => {
    const { receipt, note, still, also } = await api.forget(id);
    if (note) {
      onChanged("Fields removed. This is the note they were added to.");
      return onSelect(note);
    }
    if (still?.length) {
      onChanged(`Forgotten. ${still.length > 1 ? `${still.length} other memories say` : "Another memory says"} the same, from another source.`);
      // Without a receipt to show, open what still says it, so it can be forgotten too.
      if (!receipt) return onSelect(still[0]!);
    } else if (also?.length) onChanged(`Forgotten, with ${also.length > 1 ? `${also.length} other memories` : "another memory"} in the same words.`);
    else onChanged(detail?.type === "atom" ? "Forgotten, with its fields, links and vectors." : "Forgotten everywhere, including its vectors and the raw conversation.");
    // Without an entry in the write chain there is nothing to give a receipt for.
    if (!receipt) return onClose();
    setDetail(null);
    setGone(receipt);
  };
  const removeBackfill = async () => {
    try {
      const { removed, kept } = await api.removeBackfill();
      onChanged(`Removed the added fields from ${removed} older notes. The notes are unchanged.${kept ? ` ${kept} stay, because somebody confirmed them, gave a reason or linked them since.` : ""}`);
      onClose();
    } catch (e) {
      onChanged(`Not finished: ${(e as Error).message}. Try again to remove the rest.`);
    }
  };
  const saveReceipt = () => api.saveReceipt(id).catch((e) => onChanged(`No receipt: ${String((e as Error).message)}`));
  const confirm = async () => {
    await api.confirm(id);
    onChanged("Confirmed. Agents now treat this as something you said.");
    setDetail(await api.detail(id));
  };

  // An answer for a card that was left in the meantime is dropped: Forget and Revise act on the open one.
  const reload = () => void api.detail(id).then((d) => setDetail((shown) => (shown && "item" in shown && shown.item.id === id ? d : shown))).catch((e) => setError(String(e.message)));
  const failed = (e: unknown) => onChanged(`Not changed: ${(e as Error).message}.`);
  const revise = async (content: string) => {
    try {
      const { note } = await api.revise(id, content);
      onChanged("Saved. Your words took the place of the old note, which stays in its history.");
      onSelect(note);
    } catch (e) {
      failed(e);
    }
  };
  const answer = async (seq: number, content?: string) => {
    try {
      const { note } = await api.answerReason(seq, content);
      onChanged(content === undefined ? "Kept. The decision stands." : "Revised. The new decision took the place of the old one, which stays in its history.");
      if (note === id) reload();
      else onSelect(note);
    } catch (e) {
      failed(e);
      reload();
    }
  };
  const isDecision = detail?.type === "note" && (detail.item.noteKind === "decision" || Boolean(detail.reasons?.length));

  return (
    <aside className="detail" aria-label="Details">
      <button className="close" onClick={onClose} aria-label="Close details">×</button>
      {past && detail && <p className="muted small">As it stands today. The map shows {sayDay(past.day)}.</p>}
      {error && <p className="muted">{error}</p>}
      {!detail && !error && !gone && <p className="label">loading</p>}
      {gone && (
        <>
          <p>Forgotten.{gone.recoveryEnds ? ` Recovery copies of the database end on ${gone.recoveryEnds}.` : ""}</p>
          <div className="actions"><button className="btn ghost" onClick={saveReceipt}>Save receipt</button></div>
        </>
      )}
      {detail && (detail.type === "note" || detail.type === "chunk") && (
        <>
          <p className="label">{detail.type === "note" ? `${detail.item.noteKind} · ${detail.item.scope}` : `conversation excerpt · ${detail.item.scope}`}</p>
          {revising ? <ReviseForm was={detail.item.content} save={isDecision ? "Save the new decision" : "Save the new note"} label="The note as it reads now" onSave={(t) => void revise(t)} onCancel={() => setRevising(false)} /> : <p className="content">{detail.item.content}</p>}
          {detail.item.status !== "active" && (
            <p className={`status ${detail.item.status}`}>
              {detail.item.status === "disputed" && "This contradicts another memory. Confirm the one that is right."}
              {detail.item.status === "superseded" && (detail.item.supersededBy ? "Replaced by a newer memory. Recall returns the newer one." : "No longer used: a memory this summary lists was replaced. Dreaming writes a new one.")}
              {detail.item.status === "archived" && "Archived after a year without use. Still stored, no longer recalled."}
            </p>
          )}
          {detail.item.fadesAt && detail.item.status === "active" && (
            <p className="status">{Date.parse(detail.item.fadesAt) > Date.now() ? `An interim state. Agents get it until ${date(detail.item.fadesAt)}.` : `An interim state. Agents no longer get it since ${date(detail.item.fadesAt)}.`} Confirm it to keep it.</p>
          )}
          {isDecision && <DecisionCard detail={detail} onSelect={onSelect} onReload={reload} onAnswer={(seq, content) => void answer(seq, content)} onError={(m) => failed(new Error(m))} />}
          {detail.type === "note" && detail.path && <ClaimPathView path={detail.path} onSelect={onSelect} />}
          <dl className="facts">
            <dt>source</dt>
            <dd><i className="dot" style={{ background: TRUST_COLOR[detail.item.trust] }} />{TRUST_LABEL[detail.item.trust] ?? detail.item.trust}</dd>
            {detail.item.saidBy && <><dt>said by</dt><dd>{saidBy(detail.item)}</dd></>}
            <dt>written by</dt><dd>{detail.item.agent} · {detail.item.provider}{detail.item.origin === "extracted" ? " (extracted)" : detail.item.origin === "import" ? " (imported)" : ""}</dd>
            <dt>when</dt><dd>{date(detail.item.tEvent)}</dd>
            <dt>importance</dt><dd><span className="meter"><span style={{ width: `${Math.round(detail.item.importance * 100)}%` }} /></span>{detail.item.importance.toFixed(2)}</dd>
            <dt>confirmed</dt><dd>{detail.item.confirmations}×</dd>
            <dt>recalled</dt><dd>{detail.accessCount}×</dd>
          </dl>
          <Entities list={detail.entities} onSelect={onSelect} />
          {detail.type === "note" && <Story steps={storyOf(detail)} onSelect={onSelect} />}
          <Neighbours list={detail.type === "note" ? detail.neighbours.filter((n) => !STORY_KINDS.has(n.kind) && !(isDecision && n.kind === "supports" && n.direction === "in")) : detail.neighbours} onSelect={onSelect} />
          <div className="actions">
            {detail.type === "note" && (detail.item.trust !== "user_explicit" || detail.item.status === "disputed" || detail.item.fadesAt) && (
              <button className="btn" onClick={confirm}>Confirm</button>
            )}
            {detail.type === "note" && detail.item.scope.startsWith("project:") && (
              <MoveButton key={id} id={id} onSelect={onSelect} onMoved={() => { onChanged("Moved to your profile. You can take it back in the dream journal."); onClose(); }} />
            )}
            {detail.type === "note" && detail.item.status !== "superseded" && !revising && (
              <button className="btn ghost" onClick={() => setRevising(true)}>Revise</button>
            )}
            <button className="btn ghost" onClick={saveReceipt} title="Save a file that shows this text was not changed since it was recorded, and checks itself offline">Receipt</button>
            <ForgetButton armed={confirmForget} arm={() => setConfirmForget(true)} forget={forget} />
          </div>
        </>
      )}
      {detail && detail.type === "atom" && (
        <>
          <AtomCard atom={detail.atom} path={detail.path} trust={TRUST_LABEL[detail.atom.trust] ?? detail.atom.trust} givenTo={[...new Set((detail.deliveredTo ?? []).map((d) => d.agent))]} onSelect={onSelect} />
          {detail.atom.producer === "backfill" && <p className="muted small">These fields were added to an older note. Forgetting them keeps the note.</p>}
          <div className="actions">
            <ForgetButton armed={confirmForget} arm={() => setConfirmForget(true)} forget={forget} />
            {detail.atom.producer === "backfill" && <RemoveAdded remove={removeBackfill} />}
          </div>
        </>
      )}
      {detail && detail.type === "episode" && (
        <>
          <p className="label">conversation · {detail.episode.scope}</p>
          <p className="sub">{detail.episode.agent} · {detail.episode.provider}{detail.episode.model ? ` · ${detail.episode.model}` : ""} · {date(detail.episode.tEvent)}</p>
          <div className="transcript">
            {(detail.episode.messages ?? [{ role: "text", content: detail.episode.text ?? "" }]).map((m, i) => (
              <p key={i} className={`msg ${m.role}`}><span className="label">{m.role}</span>{m.content}</p>
            ))}
          </div>
          <Entities list={detail.entities} onSelect={onSelect} />
          <Neighbours list={detail.neighbours} onSelect={onSelect} />
          <div className="actions"><button className="btn ghost" onClick={saveReceipt} title="Save a file with this conversation's record in the write chain">Receipt</button><ForgetButton armed={confirmForget} arm={() => setConfirmForget(true)} forget={forget} /></div>
        </>
      )}
      {detail && detail.type === "entity" && (
        <>
          <p className="label">{detail.entity.type}</p>
          <h3 className="entity-name">{detail.entity.name}</h3>
          <p className="sub">mentioned {detail.entity.mentions}× · first {date(detail.entity.firstSeen)} · last {date(detail.entity.lastSeen)}</p>
          <ul className="neighbours">
            {detail.mentions.map((m) => (
              <li key={m.id}>
                <button onClick={() => onSelect(m.id)}>
                  <span className="label">{m.type === "note" ? "note" : "conversation"} · {m.scope}</span>
                  <span>{m.label}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </aside>
  );
}

/** Takes the note out of its project. The first click says what goes along and what stays, the second one moves. */
function MoveButton({ id, onSelect, onMoved }: { id: string; onSelect: (id: string) => void; onMoved: () => void }) {
  const [plan, setPlan] = useState<MovePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = (work: Promise<void>) => void work.catch((e) => setError(String(e.message)));
  if (error) return <p className="muted">{error}</p>;
  if (!plan) return <button className="btn ghost" onClick={() => run(api.previewMove(id).then(setPlan))}>Move to profile</button>;
  const n = (count: number, one: string, many: string) => `${count.toLocaleString()} ${count === 1 ? one : many}`;
  return (
    <div className="move">
      <p className="sub">
        Nobody who reads only {plan.from} will find this note any more. Every agent that reads your profile will. Past days of the map show it in your profile too, and no longer in the project.
        {plan.notes > 1 ? ` Its ${n(plan.notes - 1, "other version goes", "other versions go")} along.` : ""}
        {plan.conversations ? ` ${n(plan.conversations, "conversation that holds it leaves", "conversations that hold it leave")} the project too and can then be read only here.` : ""}
        {plan.others ? ` ${n(plan.others, "other note", "other notes")} taken from there ${plan.others === 1 ? "stays" : "stay"}.` : ""}
        {plan.summaries ? ` ${n(plan.summaries, "summary that quotes it is", "summaries that quote it are")} deleted.` : ""}
      </p>
      {plan.alike.length > 0 && (
        <>
          <p className="sub">These say much the same and stay in the project:</p>
          <ul className="neighbours">
            {plan.alike.map((a) => (
              <li key={`${a.type}-${a.id}`}>
                {a.type === "note" ? <button onClick={() => onSelect(a.id)}><span>{a.label}</span></button> : <span><span className="label">{a.type}</span> {a.label}</span>}
              </li>
            ))}
          </ul>
        </>
      )}
      <button className="btn" onClick={() => run(api.moveToProfile(id).then(onMoved))}>Move it</button>
    </div>
  );
}

function RemoveAdded({ remove }: { remove: () => Promise<void> }) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  return armed ? (
    <button className="btn danger" disabled={busy} onClick={() => { setBusy(true); void remove().finally(() => setBusy(false)); }}>{busy ? "Removing" : "Remove from all older notes"}</button>
  ) : (
    <button className="btn ghost" onClick={() => setArmed(true)} title="Removes the added fields from every older note and stops adding them. The notes stay.">Remove all added fields</button>
  );
}

function ForgetButton({ armed, arm, forget }: { armed: boolean; arm: () => void; forget: () => void }) {
  return armed ? (
    <button className="btn danger" onClick={forget}>Forget for good</button>
  ) : (
    <button className="btn ghost" onClick={arm}>Forget</button>
  );
}

function Entities({ list, onSelect }: { list: { id: string; name: string; type: string }[]; onSelect: (id: string) => void }) {
  if (!list.length) return null;
  return (
    <div className="chips entities">
      {list.map((e) => (
        <button key={e.id} className="chip on" onClick={() => onSelect(e.id)} title={e.type}>{e.name}</button>
      ))}
    </div>
  );
}

function Story({ steps, onSelect }: { steps: Step[]; onSelect: (id: string) => void }) {
  return (
    <>
      <h4 className="label">how it got here</h4>
      <ol className="story">
        {steps.map((s, i) => (
          <li key={i} className={s.ended ? "ended" : ""}>
            <span className="what">
              {s.what}
              {s.when ? ` · ${date(s.when)}` : ""}
            </span>
            {s.note && <span className="muted">{s.note}</span>}
            {s.ref && <button onClick={() => onSelect(s.ref!.id)}>{s.ref.label}</button>}
          </li>
        ))}
      </ol>
    </>
  );
}

function Neighbours({ list, onSelect }: { list: Neighbour[]; onSelect: (id: string) => void }) {
  if (!list.length) return null;
  return (
    <>
      <h4 className="label">connected</h4>
      <ul className="neighbours">
        {list.map((n) => (
          <li key={`${n.kind}-${n.direction}-${n.id}`}>
            <button onClick={() => onSelect(n.id)}>
              <span className={`label${n.kind === "contradicts" ? " red" : ""}`}>
                {(RELATION[n.kind]?.[n.direction] ?? n.kind)}{n.kind === "similar" ? ` · ${n.weight.toFixed(2)}` : ""}
              </span>
              <span>{n.label ?? n.id}</span>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}
