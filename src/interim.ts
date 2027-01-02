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
// search names a time. It is not deleted, saying it again renews it, and a note the person confirms stays. So does
// one that took the place of a note that lasts, or that was said again in words that last.
// Dreaming leaves interim notes alone from the start: it reads none and asks the person about none.
//
// A wrong "fades" hides something worth keeping, a wrong "lasts" leaves things as they were. So in doubt a
// note lasts: preferences, lessons and rules never fade, and a state counts only when it is one of work (a
// release, a pull request, a build, a deploy), never one of somebody's life. "Review", "test" and "release" are
// words of life too, so in the profile only a note that names a pull request, a branch or a commit fades. The
// words are English, as the notes are; a note in another language lasts.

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
  /\b(always|(?<!\b(was|were|has|have|had) )never(?! (ran|started|finished)\b)|from now on|going forward|in future|in general|generally|as a rule|by default|every|each|whenever|must|mandatory|prefers?|convention|policy|standing (rule|order)s?|only (ever|when|if|after|once|with)|without (asking|waiting|approval)|on (its|their|your) own|requires?|required(?! ('?[\w-]+'? )?checks?\b)|no longer wants?|does(n't| not) want|should (stay|keep|remain)|(is|are) to (stay|remain)|intentional(ly)?|on purpose|by design|false positives?|pins?|pinned)\b/i;

/** Said of every time something happens, or of all things of a kind: how it is done, not how far it is. */
const HABIT =
  /\b(if|when|while) (?!asked\b)|\b(before|after|without|as) (an? |any )|^(pull requests|prs|merges|deploys|deployments|releases|branches|drafts?|changes) (?!#?\d)/i;

/** Somebody's life, which no rule about work may touch. */
const LIFE =
  /\b(mother|father|parents?|wife|husband|partner|sisters?|brothers?|sons?|daughters?|child(ren)?|family|friends?|doctor|hospital|medical|health|surgery|therapy|medication|blood|illness|pregnan\w+|school|university|flat|apartment|landlord|wedding|birthday)\b|\b(currently|still|now) ((works?|working) (as|at|for|in)|lives?|living|stud(y|ies|ying)|employed|builds? a house)\b/i;

/** A pull request or an issue by its number. A bare number sign is not enough: it can be a colour or a house number. */
const TICKET = /\b(prs?|pull requests?|issues?) ([\w-]+\/)?[\w.-]*#?\d+\b|\b[a-z][\w.-]*#\d{1,5}\b/i;
/** One in a sentence that speaks of work anyway, as in "merged #12 and #14". */
const NUMBERED = /(?<![\w&])#\d{1,5}\b/;
const COLOUR = /\b(colou?r|background|hex)\b/i;
/** A version with all three parts, and no address of a machine. */
const RELEASE = String.raw`(?<![\d.])[\^~]?v?\d+\.\d+\.\d+(?!\.?\d)`;

/** Work that goes through stages. */
const WORK = new RegExp(
  String.raw`${TICKET.source}|${RELEASE}|\b(prs?|pull requests?|branch(es)?|commits?|commit(ted|ting)|merg(e|ed|es|ing)|releas(e|ed|es|ing)|deploy(s|ed|ment|ments|ing)?|publish(ed|es|ing)?|npm|pipelines?|workflows?|ci|builds?|github actions|runners?|worktrees?|changesets?|review(s|ed|er|ers|ing)?|rollouts?|rolling out|push(ed|es|ing)?|dependabot|subagents?|uncommitted|unmerged|test(s|ed| run| suite)?)\b`,
  "i",
);

/** That something stands at a stage for the moment. */
const FOR_NOW =
  /\b(currently(?! (runs?|uses?|supports?|builds?|deploys?|ships?|serves?|has|have|lives?|hosted|consists?|contains?)\b)|for now|for the moment|at the moment|right now|at present|temporarily|temporary (block|ban|stop|freeze|limit|switch|fix|workaround|measure|solution)s?|not yet|(has|have|had)(n't| not) (yet )?been (merged|pushed|published|released|deployed|verified|tested)|yet to be|still (open|pending|waiting|missing|needs?|has to|have to|blocked|unmerged|a draft|unpublished|unreleased|outstanding)|still depends? on|(remains?|stays?|left) (open|pending|blocked|stuck|unmerged|a draft)|(is|are|was|were) (still )?(pending|stuck|queued|unmerged|on hold|in progress|in review|under review|waiting|awaiting|unfinished)|(still|yet) not (merged|pushed|published|released|deployed)|not (merged|pushed|published|released|deployed) yet|never ran|next steps? (for [^.]{1,60} )?(is|are|includes?))\b/i;

/** The same, of one thing that is named: said without one, it is how things are set up. */
const HELD =
  /\b(not (pushed|merged|deployed|published|released|committed)|(ready|prepared) (for (review|merge|release)|to merge)|awaits?|awaiting|waits? (for|on)|waiting (for|until|on)|blocked|blocking (the )?(merge|release|deploy\w*)|only (happen|possible) (after|once)|hold off|held back|(is|are|were|was) still running)\b/i;

/** A block of one pipeline, release, merge or branch. */
const BLOCKED =
  /\b(github actions|actions|ci|(the|this) [^.,;]{0,60}\b(pipeline|workflow|release|deploy(ment)?|merge|rollout|branch|build|pr|pull request))\b[^.,;]{0,40} (is|are|was|were) (still |approved[^.,;]{0,40} but )?blocked\b(?! by (branch protection|default|design|a rule))/i;

/** An outage of what runs the checks, said as the point of the sentence and not as the reason for something else. */
const OUTAGE =
  /\b(github actions|actions|ci|codeql|runners?)\b[^.,;]{0,60} ((is|are|was|were) (still |currently |now )?(down|offline|stuck|locked|suspended|not running)|(has|have) (been (stuck|down|offline|locked)|started no)|(is|are) (still|also) disabled|(is|are) disabled (in|for) the [^.,;]{0,30}\borg|(does|do|did) not (run|start) (in the [^.,;]{0,20}\borg|on any (pull request|pr|branch|repository)\b(?! (that|with|from|of))))/i;

/** A question to the person, or something that waits for their word. */
const YOUR_TURN =
  /\b((the (user|owner|person)|[A-Z]\w+) (has|have|had) not (yet )?(answered|replied|responded|confirmed)|(has|have) not yet (answered|replied)|(there is|got|with) no (answer|reply) yet|(awaits?|awaiting|(is|are|was|were) (still )?waiting for) (the (user|owner|person)'s|their) ([\w-]+ )?(answer|reply|yes|ok|go-ahead|approval|confirmation|decision|review|merge|feedback|word)|open questions? (remains?|(to|for) the (user|owner))|it is (still )?open whether)\b/i;

/** That it counts up to the next run of something, whatever kind of note it is. */
const UNTIL_NEXT = /\b(from|until|till) the next (run|build|round|session|release|week|month)\b/i;

const SAYS = String.raw`^(on 20\d\d-\d\d-\d\d,? )?(the (user|person)|[A-Z][\w-]+) (has |had )?`;
/** An order for one task, when it names it (ONE_STEP). "Asked for answers in German" and "told not to push" are rules. */
const ORDER = new RegExp(
  String.raw`${SAYS}((asked|told|instructed|reminded) ((the (assistant|agent|ai|model)|claude) )?to (please )?(open|merge|push|review|deploy|release|publish|check|verify|test|fix|build|run|rebase|bump|prepare|finish|hold off|pause|wait|continue|resume|look|delete|remove|clean up|move|fill|update|investigate|create)\b)`,
  "i",
);
/** Who said it. "The user told Claude to merge" names no step yet. */
const SPOKE = new RegExp(SAYS, "i");
/** A question about the work. */
const ASKED = new RegExp(String.raw`${SAYS}asked (whether|if|what|why|how|when|which|about)\b`, "i");
/** Work of an agent that was stopped or taken up again. */
const PAUSED = new RegExp(String.raw`${SAYS}(paused|resumed|halted|stopped|interrupted) (the|this|all|its) ([\w'-]+ ){0,3}(agents?|assistant|subagents?|release|deploy|deployment|rollout|merge)\b`, "i");
/** A yes to one step, which is named. */
const YES = new RegExp(String.raw`${SAYS}(authori[sz]ed|approved|allowed|cleared|signed off|handed|gave .{0,60}\b(go|yes|go-ahead|approval|permission|verdict|clearance|ok))\b`, "i");
const ONE_STEP = new RegExp(String.raw`${TICKET.source}|${RELEASE}|\b(the|this) [^.,;]{0,40}\b(branch|pr|pull request|release|deployment|merge|rollout|hotfix|pending)\b(?! (process|policy|rules?|notes|workflow|from))|\b(now|today|hold off)\b`, "i");

/** Where a version stands. */
const VERSION = new RegExp(
  String.raw`\b((is|are|was|were|stays?|remains?|sits?|runs?|still|now|stands) (now |still |currently )?(at|on) (${RELEASE}|(version |v)\d+\.\d+)|(latest|newest|current|installed|published) (release|version|tag) (of .{1,40} )?(is|was) (still |now )?[\^~]?v?\d+\.\d+|depends? on \S+ [\^~]?v?\d+\.\d+)`,
  "i",
);

/** A pull request, an issue, a branch or a commit as what the sentence is about, not as a reference in brackets. */
const LOGGED = new RegExp(
  String.raw`${TICKET.source}|(?<![\w./-])(feat|feature|fix|bugfix|hotfix|chore|refactor|perf)\/[\w.-]+|\bbranch(es)? [\w.-]+\/[\w./-]+|\b(commit|head|hash) (at )?[0-9a-f]{7,40}\b`,
  "i",
);
/** Results of checks, and that something went out. */
const RESULTS =
  /\b(\d+(\/\d+)? ([\w-]+ ){0,2}tests? (pass(ed|es|ing)?|(are |were )?green)|(all|the) ([\w-]+ ){0,3}tests? (pass(ed)?|(are|were) green)|pass(es|ed)? (with )?\d+ tests|ci (is|was|run is|run was) (green|red)|\d+ open (issues|findings|alerts|prs|pull requests)|v?\d+\.\d+\.\d+ (was|is|were|has been) (released|published|tagged|shipped|deployed|out)|(was|were) (merged|deployed|released|published) (on|at) )/i;
/** Why something is as it is. That is worth keeping, whatever pull request it came from. */
const REASON = /\b(because|caused by|causes?|due to|so that|since (the |it |they )|root cause|instead of|(found|decided) in|nobody can)\b/i;

/** A number that only says where something comes from. */
const FROM = new RegExp(String.raw`\b(since|see|upstream|with (release|version)|as of) ([\w-]+ )?(${TICKET.source}|${RELEASE})`, "gi");
/** What was done with a pull request. */
const HANDLED = /\b((squash-)?merged|reviewed|mergeable|opened|(safe|ready) to merge)\b/i;
/** That a version went out or is about to. */
const RELEASED =
  /\b(releas(e|es|ed|ing)|publish(ed|ing)?|tagged|bump(ed|s)?|changeset|upgraded)\b.{0,80}[\s^~v(]\d+\.\d+\.\d+(?!\.?\d)|(^|[\s^~v(])\d+\.\d+\.\d+\b.{0,80}\b(releas(e|ed|ing)|published|merged|tagged|planned|prepared|changeset)\b/i;

/** FADING, on unless a flag or the variable says otherwise (src/flags.ts). */
export function fadingEnabled(env: { FADING?: string }): boolean {
  return (env.FADING ?? "").trim().toLowerCase() === "on";
}

/** Days a note holds after it was last said, or null when it lasts. `kind` is its note_kind. */
export function holdsFor(content: string, kind: string, scope?: string): number | null {
  if (LASTING.test(content) || LIFE.test(content)) return null;
  const habit = HABIT.test(content) && !LOGGED.test(content);
  if (scope === "profile" && !LOGGED.test(content)) return null;
  if (UNTIL_NEXT.test(content)) return INTERIM_DAYS;
  if (kind === "learning" || kind === "preference") return null;
  if (kind !== "fact" && kind !== "decision" && content.length > SEVERAL) return null;
  if (PAUSED.test(content) || (!habit && (YOUR_TURN.test(content) || OUTAGE.test(content.split(REASON)[0]!)))) return INTERIM_DAYS;
  const reason = REASON.test(content);
  const work = WORK.test(content);
  const numbered = work && NUMBERED.test(content) && !COLOUR.test(content);
  if (work) {
    if (ASKED.test(content) || (!habit && (ORDER.test(content) || YES.test(content)) && ONE_STEP.test(content.replace(SPOKE, " ")))) return INTERIM_DAYS;
    if (FOR_NOW.test(content) || BLOCKED.test(content) || (HELD.test(content) && (numbered || TICKET.test(content)))) return INTERIM_DAYS;
  }
  if (VERSION.test(content) && !reason) return INTERIM_DAYS;
  if (kind !== "fact" && kind !== "decision") return null;
  const said = content.replace(/\([^()]*\)/g, " ").replace(FROM, " ");
  if (RELEASED.test(said)) return LOG_DAYS;
  const logged = (LOGGED.test(said) || RESULTS.test(said) || (numbered && NUMBERED.test(said))) && !reason;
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

/** Up to which row notes and atoms were looked at, which rows those were, and by which rules. */
interface Marked {
  rules: number;
  notes: number;
  note?: string;
  atoms: number;
  atom?: string;
}

type Row = Record<string, SqlStorageValue>;
const NOTE = "id, scope, content, note_kind, origin, client_id, author, confirmations, t_event, valid_to, fades_at";

/**
 * Looks at the notes and atoms written since the last run and gives the interim ones their time to fade. A note
 * that is found late, as in a memory from before this existed, fades now. Looking at a note twice does no harm.
 * Runs in the caller's transaction. Returns how many were marked and whether there is more to look at.
 */
export function markInterim(sql: SqlStorage, now: number): { marked: number; more: boolean } {
  const row = sql.exec("SELECT value FROM meta WHERE key = ?", META).toArray()[0];
  const at: Marked = row ? (JSON.parse(String(row.value)) as Marked) : { rules: INTERIM_RULES, notes: 0, atoms: 0 };
  const last = (column: string, table: string) => sql.exec(`SELECT ${column} AS n, id FROM ${table} ORDER BY ${column} DESC LIMIT 1`).toArray()[0];
  const [lastNote, lastAtom] = [last("rowid", "items"), last("seq", "atoms")];
  const [notesEnd, atomsEnd] = [Number(lastNote?.n ?? 0), Number(lastAtom?.n ?? 0)];
  // The newest rows can be forgotten, and the next ones take their numbers. Then everything is looked at again, as
  // after a change of the rules.
  const there = (column: string, table: string, n: number, id?: string) => n === 0 || sql.exec(`SELECT 1 FROM ${table} WHERE ${column} = ? AND id = ?`, n, id ?? "").toArray().length > 0;
  const from: Marked = {
    rules: INTERIM_RULES,
    notes: at.rules === INTERIM_RULES && there("rowid", "items", at.notes, at.note) ? at.notes : 0,
    atoms: at.rules === INTERIM_RULES && there("seq", "atoms", at.atoms, at.atom) ? at.atoms : 0,
  };
  if (row && at.rules === INTERIM_RULES && from.notes === notesEnd && from.atoms === atomsEnd) return { marked: 0, more: false };
  const kept = keptNotes(sql);
  let marked = 0;
  const put = (table: string, r: Row, fades: number | null) => {
    const was = r.fades_at === null ? null : Number(r.fades_at);
    // A time it got before was counted from when it was last said, which the rows do not always tell.
    const next = fades === null ? null : Math.max(fades, was ?? now);
    if (next !== null) marked++;
    if (next !== was) sql.exec(`UPDATE ${table} SET fades_at = ? WHERE id = ?`, next, r.id);
  };

  const notes = sql.exec(`SELECT rowid AS n, ${NOTE} FROM items WHERE rowid > ? AND kind = 'note' ORDER BY rowid LIMIT ?`, from.notes, BATCH).toArray();
  for (const r of notes) put("items", r, noteFades(sql, r, kept));
  const moreNotes = notes.length === BATCH;
  [from.notes, from.note] = moreNotes ? [Number(notes.at(-1)!.n), String(notes.at(-1)!.id)] : [notesEnd, String(lastNote?.id ?? "")];

  // Atoms after the notes they speak for.
  let moreAtoms = false;
  if (moreNotes) from.atom = at.atom;
  else {
    const atoms = sql
      .exec(`SELECT seq, id, scope, claim, mode, occurred_at, fades_at, EXISTS (SELECT 1 ${NOTES_OF}) AS spoken, ${WITH_NOTES} AS fades FROM atoms WHERE seq > ? ORDER BY seq LIMIT ?`, from.atoms, BATCH)
      .toArray();
    for (const r of atoms) put("atoms", r, Number(r.spoken) ? (r.fades === null ? null : Number(r.fades)) : atomFades(sql, r));
    moreAtoms = atoms.length === BATCH;
    [from.atoms, from.atom] = moreAtoms ? [Number(atoms.at(-1)!.seq), String(atoms.at(-1)!.id)] : [atomsEnd, String(lastAtom?.id ?? "")];
  }
  sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", META, JSON.stringify(from));
  return { marked, more: moreNotes || moreAtoms };
}

const noteHolds = (r: Row) => holdsFor(String(r.content), String(r.note_kind), String(r.scope));
const atomHolds = (r: Row) => holdsFor(String(r.claim), KIND_OF_MODE[String(r.mode)] ?? "learning", String(r.scope));
/** Steps back through what a note or an atom replaced. */
const DEEP = 20;

/** When a note fades: on its own end date if it has one, else some days after it was last said. */
function noteFades(sql: SqlStorage, r: Row, kept: Kept): number | null {
  if (r.origin === "reflection") return rollupFades(sql, String(r.id));
  const said = lastSaid(sql, r, kept);
  if (said === null) return null;
  return Number(r.valid_to ?? 0) > Number(r.t_event) ? Number(r.valid_to) : said + noteHolds(r)! * DAY;
}

/**
 * When an interim note was last said, itself or as a note that went into it. Null when it lasts: by its words, as
 * the person's own, because the same was said in words that last, or because it took the place of a note that
 * lasts, which would be gone with it.
 */
function lastSaid(sql: SqlStorage, r: Row, kept: Kept, deep = 0): number | null {
  if (noteHolds(r) === null || byPerson(r, kept)) return null;
  const id = String(r.id);
  const heard = sql.exec("SELECT MAX(e.t_event) AS at FROM links l JOIN episodes e ON e.id = l.dst WHERE l.src = ? AND l.kind = 'derived_from'", id).toArray()[0]?.at;
  let said = Math.max(Number(r.t_event), Number(heard ?? 0));
  if (deep >= DEEP) return said;
  const before = sql
    .exec(
      `SELECT ${NOTE}, EXISTS (SELECT 1 FROM links m WHERE m.src = i.id AND m.dst = ?1 AND m.kind = 'merged_into') AS same FROM items i
       WHERE i.id IN (SELECT src FROM links WHERE dst = ?1 AND kind = 'merged_into' UNION SELECT dst FROM links WHERE src = ?1 AND kind = 'supersedes')
         AND i.superseded_by = ?1 AND i.status = 'superseded' AND i.origin != 'reflection'`,
      id,
    )
    .toArray();
  for (const b of before) {
    const at = lastSaid(sql, b, kept, deep + 1);
    if (at === null) return null;
    if (Number(b.same)) said = Math.max(said, at);
  }
  return said;
}

/** The notes the person confirmed, and those that were said again in words that last (`lastsToo`). */
type Kept = () => ReadonlySet<string>;
function keptNotes(sql: SqlStorage): Kept {
  let ids: Set<string> | undefined;
  return () => (ids ??= new Set(sql.exec("SELECT DISTINCT json_extract(detail, '$.id') AS id FROM audit WHERE action IN ('note.confirm', 'note.lasts')").toArray().map((r) => String(r.id))));
}

/** Whether a person wrote, brought in or confirmed the note in the explorer: then it stays. An agent that reports their words is not enough. */
const byPerson = (r: Row, kept: Kept) => String(r.client_id).startsWith("web:") || r.author !== null || (Number(r.confirmations) > 1 && kept().has(String(r.id)));

/** A summary of notes fades with the last of them. */
function rollupFades(sql: SqlStorage, id: string): number | null {
  const r = sql.exec("SELECT COUNT(*) AS n, COUNT(i.fades_at) AS fading, MAX(i.fades_at) AS last FROM links l JOIN items i ON i.id = l.dst WHERE l.src = ? AND l.kind = 'rolls_up'", id).toArray()[0]!;
  return Number(r.n) > 0 && r.n === r.fading ? Number(r.last) : null;
}

/** When an atom without a note fades. Like a note, it lasts when it took the place of one that does. */
function atomFades(sql: SqlStorage, r: Row, deep = 0): number | null {
  const days = atomHolds(r);
  if (days === null) return null;
  if (deep < DEEP) for (const b of sql.exec("SELECT id, scope, claim, mode, occurred_at FROM atoms WHERE superseded_by = ?", r.id).toArray()) if (atomFades(sql, b, deep + 1) === null) return null;
  return Number(r.occurred_at) + days * DAY;
}

/** The atoms beside a note fade when it does. */
function atomsToo(sql: SqlStorage, note: string): void {
  sql.exec(`UPDATE atoms SET fades_at = ${WITH_NOTES} WHERE id IN (SELECT src FROM atom_links WHERE dst = ? AND rel = 'source' AND set_by = 'server')`, note);
}

/** Days a note that was just written holds, or null when it lasts. */
export function interimDays(sql: SqlStorage, note: string): number | null {
  const r = sql.exec(`SELECT ${NOTE} FROM items WHERE id = ?`, note).toArray()[0];
  return r && r.origin !== "reflection" && lastSaid(sql, r, keptNotes(sql)) !== null ? noteHolds(r) : null;
}

/** Something was said again, went into the note or was replaced by it: works out anew when it fades, and the notes that replaced it since. */
export function settleInterim(sql: SqlStorage, note: string): void {
  const kept = keptNotes(sql);
  let id: string | null = note;
  for (let i = 0; id !== null && i < DEEP; i++) {
    const r: Row | undefined = sql.exec(`SELECT ${NOTE}, superseded_by FROM items WHERE id = ?`, id).toArray()[0];
    if (!r) return;
    // A note without a time lasts, or `markInterim` comes to it.
    if (r.fades_at !== null) {
      const fades = noteFades(sql, r, kept);
      sql.exec("UPDATE items SET fades_at = ? WHERE id = ?", fades === null ? null : Math.max(fades, Number(r.fades_at)), id);
      atomsToo(sql, id);
    }
    id = r.superseded_by === null ? null : String(r.superseded_by);
  }
}

/** Whether words that last say the same as an interim note. The note has to last then, and a row in the audit says so (`note.lasts`). */
export function lastsToo(sql: SqlStorage, note: string, content: string, kind: string): boolean {
  const r = sql.exec("SELECT scope, content, note_kind FROM items WHERE id = ?", note).toArray()[0];
  return !!r && holdsFor(content, kind, String(r.scope)) === null && noteHolds(r) !== null;
}

/** An interim atom was said again at `at`. */
export function renewAtom(sql: SqlStorage, atom: string, at: number): void {
  const r = sql.exec("SELECT scope, claim, mode FROM atoms WHERE id = ? AND fades_at IS NOT NULL", atom).toArray()[0];
  const days = r ? atomHolds(r) : null;
  if (days !== null) sql.exec("UPDATE atoms SET fades_at = MAX(fades_at, ?) WHERE id = ?", at + days * DAY, atom);
}

/** An interim atom took the place of another. */
export function settleAtom(sql: SqlStorage, atom: string): void {
  const r = sql.exec("SELECT id, scope, claim, mode, occurred_at FROM atoms WHERE id = ? AND fades_at IS NOT NULL", atom).toArray()[0];
  if (r && atomFades(sql, r) === null) sql.exec("UPDATE atoms SET fades_at = NULL WHERE id = ?", atom);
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
