// SPDX-License-Identifier: MIT
//
// How long a note holds. Most notes hold until something newer replaces them. Two sorts do not, and nothing
// ever says that they are over, so months later they still read like the present:
// - interim states and orders for one task: "the release is stuck", "PR 29 waits for a review",
//   "the user asked the agent to hold off until the merge is through". They hold for a week.
// - the log of work: "PR 29 was merged", "the branch is pushed, 154 tests pass". It holds for two weeks.
//
// `holdsFor` tells them by their words, without a model, and `markInterim` gives such a note a time at which it
// fades (`fades_at`), counted from when it was last said. From then on it is no longer handed out unless a
// search names a time. It is not deleted, saying it again renews it, and a note the person confirms stays.
// Dreaming leaves interim notes alone from the start: it reads none and asks the person about none.
//
// A wrong "fades" hides something worth keeping, a wrong "lasts" leaves things as they were. So in doubt a
// note lasts: preferences, lessons and rules never fade, and a state counts only when it is one of work (a
// release, a pull request, a build, a deploy), never one of somebody's life. The words are English, as the
// notes are; a note in another language lasts.

/** Days an interim state or an order for one task holds. */
export const INTERIM_DAYS = 7;
/** Days the log of work holds. */
export const LOG_DAYS = 14;
/** Characters from which a plain note holds several things, of which one may pass and the others last. */
const SEVERAL = 500;
/** Raise it when the rules below change: notes that are already stored are then looked at again. */
export const INTERIM_RULES = 1;

/** Said of what holds from now on. Whatever else the sentence says, it is meant to last. */
const LASTING =
  /\b(always|never|from now on|in general|generally|as a rule|by default|every|each (time|pr|pull request|release|new|review)|whenever|must|mandatory|prefers?|convention|policy|standing (rule|order)s?|only ever|requires?|required|no longer wants?|does(n't| not) want|should (stay|keep|remain)|(is|are) to (stay|remain))\b/i;

/** Work that goes through stages. */
const WORK =
  /#\d+|\b(prs?|pull requests?|branch(es)?|commits?|commit(ted|ting)|merg(e|ed|es|ing)|releas(e|ed|es|ing)|deploy(s|ed|ment|ments|ing)?|publish(ed|es|ing)?|v?\d+\.\d+\.\d+|npm|pipelines?|workflows?|ci|builds?|github actions|runners?|worktrees?|changesets?|review(s|ed|er|ers|ing)?|rollouts?|rolling out|push(ed|es|ing)?|dependabot|subagents?|test(s|ed| run| suite)?)\b/i;

/** That something stands at a stage for the moment. */
const FOR_NOW =
  /\b(currently|for now|for the moment|at the moment|right now|at present|temporarily|temporary (block|ban|stop|freeze|limit|switch|fix|workaround|measure|solution)s?|not yet|(has|have|had)(n't| not) (yet )?been (merged|pushed|published|released|deployed|verified|tested)|yet to be|not (pushed|merged|deployed|published|released|committed)|still (open|pending|waiting|missing|needs?|has to|have to|running|blocked|unmerged|a draft|unpublished|unreleased|outstanding)|still depends? on|(remains?|stays?|left) (open|pending|blocked|stuck|unmerged|a draft|to be)|(is|are|was|were) (still )?(pending|blocked|stuck|queued|unmerged|on hold|in progress|in review|under review|waiting|awaiting|unfinished)|(ready|prepared|waiting) (for (review|merge|pr|a pr|release)|to merge)|awaits?|awaiting|waits? (for|on) (the (user|person|owner|review|merge|release|go)|approval|review|ci|a (review|yes|go))|waiting (for|until|on)|blocked (by|because|until)|blocking (the )?(merge|release|deploy\w*)|(only happen|happens only|only possible) (after|once)|never ran|hold off|held back|in progress|next steps?)\b/i;

/** That it counts up to the next run of something, whatever kind of note it is. */
const UNTIL_NEXT = /\b(from|until|till) the next (run|build|round|session|release|week|month)\b/i;

/** An order or a question for the task at hand, or a yes to one step of it. */
const ORDER =
  /^(on 20\d\d-\d\d-\d\d,? )?(the (user|person)|[A-Z][\w-]+) (has |had )?((asked|told|instructed|reminded) (the (assistant|agent|ai|model)|claude)|asked (whether|if|what|why|how|when|which|about|to)\b|(paused|resumed|halted|stopped|interrupted) )/i;
const YES =
  /^(on 20\d\d-\d\d-\d\d,? )?(the (user|person)|[A-Z][\w-]+) (has |had )?(authori[sz]ed|approved|allowed|cleared|signed off|handed|gave .{0,60}\b(go|yes|go-ahead|approval|permission|verdict|clearance|ok))\b/i;

/** Where a version stands. */
const VERSION =
  /\b((is|are|was|were|stays?|remains?|sits?|runs?|still|now|stands) (now |still |currently )?(at|on) (version )?[\^~]?v?\d+\.\d+|(latest|newest|current|installed|published) (release|version|tag) (of .{1,40} )?(is|was)\b|depends? on \S+ [\^~]?v?\d+\.\d+)/i;

/** A pull request, an issue, a branch or a commit as what the sentence is about, not as a reference in brackets. */
const LOGGED =
  /\b(prs?|pull requests?|issues?) (shiftbloom-studio\/)?[\w.-]*#?\d+|[\w.-]*#\d+\b|\bbranch(es)? [\w.-]+\/[\w./-]+|\b[\w.-]+\/[\w./-]+ branch\b|\b(commit|head|hash) (at )?[0-9a-f]{7,40}\b/i;
/** Results of checks, and that something went out. */
const RESULTS =
  /\b(\d+(\/\d+)? ([\w-]+ ){0,2}tests? (pass(ed|es|ing)?|(are |were )?green)|(all|the) ([\w-]+ ){0,3}tests? (pass(ed)?|(are|were) green)|pass(es|ed)? (with )?\d+ tests|ci (is|was|run is|run was) (green|red)|\d+ open (issues|findings|alerts|prs|pull requests)|v?\d+\.\d+\.\d+ (was|is|were|has been) (released|published|tagged|shipped|deployed|out)|(was|were) (merged|deployed|released|published) (on|at) )/i;

/** What was done with a pull request. */
const HANDLED = /\b((squash-)?merged|reviewed|mergeable|opened|(safe|ready) to merge)\b/i;
/** That a version went out or is about to. */
const RELEASED =
  /\b(releas(e|es|ed|ing)|publish(ed|ing)?|tagged|bump(ed|s)?|changeset|dependency|upgraded)\b.{0,80}[\s^~v(]\d+\.\d+\.\d+|(^|[\s^~v(])\d+\.\d+\.\d+\b.{0,80}\b(releas(e|ed|ing)|published|merged|tagged|planned|prepared|changeset)\b/i;

/** FADING, on unless a flag or the variable says otherwise (src/flags.ts). */
export function fadingEnabled(env: { FADING?: string }): boolean {
  return (env.FADING ?? "").trim().toLowerCase() === "on";
}

/** Days a note holds after it was last said, or null when it lasts. `kind` is its note_kind. */
export function holdsFor(content: string, kind: string): number | null {
  if (LASTING.test(content)) return null;
  if (UNTIL_NEXT.test(content)) return INTERIM_DAYS;
  if (kind === "learning" || kind === "preference") return null;
  if (kind !== "fact" && kind !== "decision" && content.length > SEVERAL) return null;
  if (ORDER.test(content) || VERSION.test(content) || (WORK.test(content) && (YES.test(content) || FOR_NOW.test(content)))) return INTERIM_DAYS;
  if (kind !== "fact" && kind !== "decision") return null;
  if (RELEASED.test(content)) return LOG_DAYS;
  const said = content.replace(/\([^()]*\)/g, " ");
  const logged = LOGGED.test(said) || RESULTS.test(said);
  return logged && (kind === "fact" || HANDLED.test(said)) ? LOG_DAYS : null;
}

// ---------------------------------------------------------------- storage

const DAY = 86_400_000;
const META = "interim_marked";
/** Rows looked at in one run. */
const BATCH = 2_000;

/** What an atom's mode is as a kind of note. The modes that are not here last. */
const KIND_OF_MODE: Record<string, string> = { fact: "fact", observation: "fact", event: "fact", decision: "decision", plan: "decision", question: "decision" };

/** The notes an atom speaks for. It fades with them, and by its own words only when it has none. */
const NOTES_OF = "FROM atom_links l JOIN items i ON i.id = l.dst WHERE l.src = atoms.id AND l.rel = 'source' AND l.set_by = 'server'";
const WITH_NOTES = `(SELECT CASE WHEN COUNT(*) = COUNT(i.fades_at) THEN MAX(i.fades_at) END ${NOTES_OF})`;

/** Up to which row notes and atoms were looked at, and by which rules. */
interface Marked {
  rules: number;
  notes: number;
  atoms: number;
}

/**
 * Looks at the notes and atoms written since the last run and gives the interim ones their time to fade. A note
 * that is found late, as in a memory from before this existed, fades now. Runs in the caller's transaction.
 * Returns how many were marked and whether there is more to look at.
 */
export function markInterim(sql: SqlStorage, now: number): { marked: number; more: boolean } {
  const row = sql.exec("SELECT value FROM meta WHERE key = ?", META).toArray()[0];
  let at: Marked = row ? (JSON.parse(String(row.value)) as Marked) : { rules: INTERIM_RULES, notes: 0, atoms: 0 };
  if (at.rules !== INTERIM_RULES) {
    unmarkInterim(sql);
    at = { rules: INTERIM_RULES, notes: 0, atoms: 0 };
  }
  const last = (column: string, table: string) => Number(sql.exec(`SELECT MAX(${column}) AS n FROM ${table}`).toArray()[0]?.n ?? 0);
  const [lastNote, lastAtom] = [last("rowid", "items"), last("seq", "atoms")];
  // The newest rows can be forgotten, and the next ones take their numbers.
  const from: Marked = { ...at, notes: Math.min(at.notes, lastNote), atoms: Math.min(at.atoms, lastAtom) };
  if (row && from.notes === lastNote && from.atoms === lastAtom && from.notes === at.notes && from.atoms === at.atoms) return { marked: 0, more: false };
  let marked = 0;

  const notes = sql
    .exec("SELECT rowid AS n, id, content, note_kind, origin, client_id, author, confirmations, t_event, valid_to FROM items WHERE rowid > ? AND kind = 'note' ORDER BY rowid LIMIT ?", from.notes, BATCH)
    .toArray();
  for (const r of notes) {
    const fades = r.origin === "reflection" ? rollupFades(sql, String(r.id)) : noteFades(sql, r);
    if (fades === null) continue;
    sql.exec("UPDATE items SET fades_at = ? WHERE id = ?", Math.max(fades, now), r.id);
    marked++;
  }
  const moreNotes = notes.length === BATCH;
  from.notes = moreNotes ? Number(notes.at(-1)!.n) : lastNote;

  // Atoms after the notes they speak for.
  let moreAtoms = false;
  if (!moreNotes) {
    const atoms = sql
      .exec(`SELECT seq, id, claim, mode, occurred_at, EXISTS (SELECT 1 ${NOTES_OF}) AS spoken, ${WITH_NOTES} AS fades FROM atoms WHERE seq > ? ORDER BY seq LIMIT ?`, from.atoms, BATCH)
      .toArray();
    for (const r of atoms) {
      const fades = Number(r.spoken) ? (r.fades === null ? null : Number(r.fades)) : after(Number(r.occurred_at), atomHolds(String(r.claim), String(r.mode)));
      if (fades === null) continue;
      sql.exec("UPDATE atoms SET fades_at = ? WHERE id = ?", Math.max(fades, now), r.id);
      marked++;
    }
    moreAtoms = atoms.length === BATCH;
    from.atoms = moreAtoms ? Number(atoms.at(-1)!.seq) : lastAtom;
  }
  sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", META, JSON.stringify(from));
  return { marked, more: moreNotes || moreAtoms };
}

const after = (at: number, days: number | null): number | null => (days === null ? null : at + days * DAY);
const atomHolds = (claim: string, mode: string) => holdsFor(claim, KIND_OF_MODE[mode] ?? "learning");

/** When a note fades: on its own end date if it has one, else some days after it was said. */
function noteFades(sql: SqlStorage, r: Record<string, SqlStorageValue>): number | null {
  const fades = byPerson(sql, r) ? null : after(Number(r.t_event), holdsFor(String(r.content), String(r.note_kind)));
  return fades !== null && Number(r.valid_to ?? 0) > Number(r.t_event) ? Number(r.valid_to) : fades;
}

/** Whether a person wrote, brought in or confirmed the note in the explorer: then it stays. An agent that reports their words is not enough. */
function byPerson(sql: SqlStorage, r: Record<string, SqlStorageValue>): boolean {
  if (String(r.client_id).startsWith("web:") || r.author !== null) return true;
  return Number(r.confirmations) > 1 && sql.exec("SELECT 1 FROM audit WHERE action = 'note.confirm' AND json_extract(detail, '$.id') = ? LIMIT 1", r.id).toArray().length > 0;
}

/** A summary of notes fades with the last of them. */
function rollupFades(sql: SqlStorage, id: string): number | null {
  const r = sql.exec("SELECT COUNT(*) AS n, COUNT(i.fades_at) AS fading, MAX(i.fades_at) AS last FROM links l JOIN items i ON i.id = l.dst WHERE l.src = ? AND l.kind = 'rolls_up'", id).toArray()[0]!;
  return Number(r.n) > 0 && r.n === r.fading ? Number(r.last) : null;
}

/** The atoms beside a note fade when it does. */
function atomsToo(sql: SqlStorage, note: string): void {
  sql.exec(`UPDATE atoms SET fades_at = ${WITH_NOTES} WHERE id IN (SELECT src FROM atom_links WHERE dst = ? AND rel = 'source' AND set_by = 'server')`, note);
}

/** An interim note was said again at `at`: it holds from then on. */
export function renewInterim(sql: SqlStorage, note: string, at: number): void {
  const r = sql.exec("SELECT content, note_kind FROM items WHERE id = ? AND fades_at IS NOT NULL", note).toArray()[0];
  const until = r ? after(at, holdsFor(String(r.content), String(r.note_kind))) : null;
  if (until === null) return;
  sql.exec("UPDATE items SET fades_at = MAX(fades_at, ?) WHERE id = ?", until, note);
  atomsToo(sql, note);
}

/** `loser` says the same as `survivor` and goes into it: what the person wrote lasts, anything else renews it. */
export function mergeInterim(sql: SqlStorage, survivor: string, loser: string): void {
  const r = sql.exec("SELECT id, client_id, author, confirmations, t_event FROM items WHERE id = ?", loser).toArray()[0];
  if (r && byPerson(sql, r)) keepInterim(sql, survivor);
  else if (r) renewInterim(sql, survivor, Number(r.t_event));
}

/** An interim atom was said again at `at`. */
export function renewAtom(sql: SqlStorage, atom: string, at: number): void {
  const r = sql.exec("SELECT claim, mode FROM atoms WHERE id = ? AND fades_at IS NOT NULL", atom).toArray()[0];
  const until = r ? after(at, atomHolds(String(r.claim), String(r.mode))) : null;
  if (until !== null) sql.exec("UPDATE atoms SET fades_at = MAX(fades_at, ?) WHERE id = ?", until, atom);
}

/** The person confirmed a note: it lasts, and so do its atoms. */
export function keepInterim(sql: SqlStorage, note: string): void {
  sql.exec("UPDATE items SET fades_at = NULL WHERE id = ?", note);
  atomsToo(sql, note);
}

/** FADING=off: every note lasts again. */
export function unmarkInterim(sql: SqlStorage): void {
  if (!sql.exec("SELECT 1 FROM meta WHERE key = ?", META).toArray().length) return;
  sql.exec("UPDATE items SET fades_at = NULL WHERE fades_at IS NOT NULL");
  sql.exec("UPDATE atoms SET fades_at = NULL WHERE fades_at IS NOT NULL");
  sql.exec("DELETE FROM meta WHERE key = ?", META);
}
