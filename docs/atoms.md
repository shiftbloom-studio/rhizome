# Atoms

An atom is one claim with typed fields: who holds it, what kind of statement it is, what it is about, when and in which context it was observed, how it turned out. Notes are sentences; atoms can be joined on their fields. Code: `src/atoms.ts`; schema: the migration that creates the `atoms` table in `src/schema.ts`.

State: on by default. Agents can write atoms, conversations saved without any get them from the extraction, and recall and `get_context` read atoms beside the notes; walls, the ledger, the touch log, the write chain and the export cover them either way. `ATOMS=off` turns it off: `record` and `POST /v1/memory/atoms` are gone, the extraction writes notes only, and recall and `get_context` read notes only. Atoms that exist stay stored, exported and in the write chain, and are read again once it is back on. Dreaming links atoms and lists each link in the dream journal; it never changes an atom. Notes work as before.

## Fields

Which fields exist is configuration. The registry has four tiers:

| Tier | Fields |
| --- | --- |
| Core, always there | `claim`, `mode`, `holder`, `said_by`, `source_kind`, `sensitivity`, `sphere`, `time` (`occurred_at`, `valid_from`, `valid_to`, `precision`), `context.machine`, `context.agent` |
| Default pack, on | `frame` (`subject`, `predicate`, `object`), `valence`, `intensity`, `certainty`, `status`, `outcome`, `context` (`project`, `repo`, `tool`, `place`, `people`, `org`), `artefacts`, `commitment` (`owed_by`, `owed_to`, `due`), `rationale`, `alternatives`, `blocked_by`, `quantity`, `unit`, `measure`, `topics`, `salience` |
| Optional packs, off | `feelings`: `arousal`, `dominance`, `emotion`. `governance`: `owner`, `audience`, `retain_until`, `legal_hold`, `pii`, `legal_basis`. `incidents`: `error_class`, `root_cause`, `fix`, `recovery_minutes` |
| Custom | what an instance adds |

`DEFAULT_REGISTRY` in `src/atoms.ts` has every value with its description. The governance fields are labels: nothing deletes or withholds an atom because of them.

An atom as an agent writes it:

```json
{
  "claim": "The deploy from the laptop failed because the login had expired.",
  "mode": "event",
  "source_kind": "witnessed",
  "frame": { "subject": "deploy", "predicate": "failed", "object": "expired login" },
  "valence": -1,
  "outcome": "failure",
  "time": { "occurred_at": "2026-12-16T21:40Z" },
  "context": { "machine": "laptop", "project": "website", "tool": ["wrangler"] },
  "topics": ["deployment"]
}
```

Only `claim` and `mode` are required. What is left out gets the cautious default: `holder` is `agent` and `source_kind` is `inferred`, or `user` and `told` with `said_by_user`, `sensitivity` is `general`, and `sphere` is `work` when a project or repository is named, else `personal`. A time without an offset is UTC.

## Change the fields

Set `ATOM_FIELDS` to a JSON object that is laid over the shipped default:

```json
{
  "packs": { "incidents": true },
  "fields": [
    { "key": "sphere", "values": [{ "key": "club", "description": "The sports club." }] },
    { "key": "status", "values": [{ "key": "dropped", "aliases": ["cancelled"] }] },
    { "key": "client_name", "type": "entity", "description": "The client it is about.", "join": true }
  ]
}
```

- A key that exists is extended: new values, `aliases`, a new `description`, `"retired": true`.
- A new key becomes a custom field and needs `type` (`text`, `enum`, `scale`, `entity`, `number`, `date`, `ref`) and `description`. Optional: `many` (it takes a list of up to that many), `min`, `max`, `maxLength`, `vocab`, `join`, `personal`, `aliases`, and `values` for `enum` and `ref`.
- Nothing can be removed, only retired. A retired field or value is no longer offered and stays valid. To rename a value, add the new one and retire the old, or add the new name as an alias.
- Core fields cannot be retired, and the type of a shipped field cannot change.

A row `atom_fields` in the control database's `settings` table wins over the variable; the two are not combined. An override with a mistake in it is skipped as a whole and the reason is logged. Changes take effect within a minute. No migration is needed.

## Write atoms

The MCP tool `record` and `POST /v1/memory/atoms` take up to 50 atoms per call. The tool's schema is built from the fields in use, so an agent sees this instance's own values. Beside the fields, an atom can have:

- `ref`: a label for this call, so its atoms can link to each other.
- `links`: `{ "to": …, "rel": … }`, to a `ref` or to the id of an atom, note or conversation the connection may read.
- `said_by_user`: `true` when the person said it in their own words. The atom gets the higher trust. That covers all of it, so `rationale`, `alternatives` and `blocked_by` hold only what the person said too; the reasons of an agent go into an atom of their own, linked with `supports`. rhizome cannot check this, it has no way to tell whose reason it is. When the person says a claim that an agent had recorded with reasons, the claim gets the person's trust and the server adds `reasons_by: agent`; recall then tells the reason as an agent's. When the person gives reasons of their own with it, theirs take the fields and the agent's stay beside them as `agent_rationale`, `agent_alternatives` and so on. When they give another reason later, the newest by when it was said is told and the earlier ones stay as `earlier_rationale` and so on. Forgetting the conversation a reason came from takes that reason out, and the one before it is told again.
- `scope`: `profile`, `project` or `private` (the agent's own notes). Left out, it is the project of the call, else `profile`.

`said_by` is not taken from the writer. It says whose hand an atom is in: `user` typed it, `file` came from a file the person brought in, `website` is text they marked on a website and kept, `agent` reported it. Everything written through these two is `agent`, also with `said_by_user`.

A call is stored as a whole or not at all: if one atom is wrong, the answer lists every problem and nothing is written.

```sh
curl -X POST https://memory.example.com/v1/memory/atoms \
  -H "Authorization: Bearer $RHIZOME_KEY" -H "Content-Type: application/json" \
  -d '{
    "project": "website",
    "session": { "id": "s1", "agent": "claude-code", "model": "some-model" },
    "context": { "machine": "laptop", "repo": "example/website" },
    "transcript": { "text": "user: why did the deploy fail? …" },
    "atoms": [
      { "ref": "a1", "claim": "The login on the laptop had expired.", "mode": "fact" },
      { "claim": "The deploy failed.", "mode": "event", "outcome": "failure", "links": [{ "to": "a1", "rel": "because" }] }
    ]
  }'
```

The [Claude Code plugin](../hooks/claude-code/README.md) does this by itself when a session ends or is compacted, and loads the context when one starts.

`context` (`machine`, `agent`, `project`, `repo`) holds for every atom that does not say otherwise. A `transcript` (`messages` or `text`) is kept as a conversation, and the atoms name it as their source. Without a `machine`, atoms get the label of the API key or the name of the connection; `get_context` tells the agent that name. Walls hold: what a conversation inside a wall or a walled project shows stays in it, and the answer says so in `walled`. The explorer lists such an atom with the held notes. When the person releases it, it moves to where it was meant to go and is settled there by the rules below.

The answer has one entry per atom with its `id`, `scope` and `outcome`. No model is asked for it, so the rules are narrow, and they only look within one scope:

| Outcome | When |
| --- | --- |
| `same` | The claim is there already. It counts as confirmed if another conversation said it |
| `update` | A fact, opinion, feeling, preference or rule has the same frame as an older one and the opposite `valence`: the older one is replaced |
| `contradiction` | The same, but the older one is more trusted (the agent marked it as said by the person, and this one is not): both stay, linked |
| `past` | A later one with the opposite `valence` is there already |
| `new` | Everything else, also a frame with another `object` |

`DELETE /v1/memory/items/:id` and the MCP tool `forget` take atom ids. What a forgotten atom had replaced becomes current again. Vectors are made in the background; with `MODELS=off` there are none, and everything else works.

## From conversations

A conversation that comes without atoms (what `remember` wrote does not count as a set), saved by an agent without the plugin or imported, gets them from the extraction (`src/atom-extract.ts`). It is the same single model call that takes the notes out of a conversation: with atoms on, each fact in the answer also carries fields. The prompt is about 1,300 tokens longer and the answer about twice as long. If the answer cannot be used, or the longer call failed twice, the model is asked for facts alone, so no note is lost.

- **One set per conversation.** Where an agent recorded atoms with the transcript, under the same session or conversation handle, or without a handle through the same connection within 30 minutes, the extraction writes notes only. An agent that records later than that adds a second set.
- **Whose words.** `said_by` is `agent`. A claim counts as the person's only when the model quotes them and the server finds that quote in a message they typed, without pasted text. If it does not, there is no atom, only the note. Reasons, alternatives and obstacles that are not in the quote are dropped. The server checks the quote, not whether the claim says more than it. The Claude Code plugin files messages of other agents under the person too, so for its conversations nothing counts as quoted.
- **Beside the note.** `producer` is `extraction`, `prompt` the version of the prompt, `episode_id` the conversation that was read, and a `source` link names the note that says the same. The atom holds as long as that note does: when the note is replaced, reworded, merged or archived, recall stops showing the atom, and a disputed note makes it disputed. The atom takes the note's place in recall, and use of it counts for the note.
- **Forgetting.** The note and its atom go together, whichever is forgotten. An atom that an agent also recorded from another conversation has a source of its own: then only the one that was asked for goes, and the answer names the other in `still`. Forgetting the conversation takes the atom along, also when another conversation keeps the note.
- **Read by a dreamer.** A dreamer that passed the exam question about fields gets the same request and writes notes and atoms in one answer, checked by the same rules; the instance's own model is not asked. If no such dreamer was there lately, or the conversation is too long for its context, a dreamer is asked for facts alone and the conversation gets no atoms. See [dreamers.md](dreamers.md).
- With `MODELS=off` or `EXTRACTION=off` nothing is extracted.

## From `remember`

A note written with `remember` or `POST /v1/memory/notes` gets an atom in the same step, without a model. The agent can send the fields along as `atom`, named as in the tool `record`: `{ "content": "...", "kind": "decision", "atom": { "frame": { "subject": "shop", "predicate": "deploys on", "object": "Friday" }, "rationale": "..." } }`.

- The claim is the note, and scope, trust, project and `said_by` come from the note and the server; what the agent sends for them is dropped. A field with a wrong value is left out and named in the answer. The note is stored either way.
- Without fields the atom only repeats its note. Recall then tells the note, and the atom gets no vectors. When a conversation that is read later says the same, the extraction adds the fields that are missing instead of writing a second atom.
- When the same agent recorded the claim with `record` before, that atom is linked to the note instead of writing a second one. If it was recorded with a transcript, the conversation stays a source of its own. What another agent recorded, or what was confirmed since, is not linked: it is a source of its own, stays when the note is forgotten, and is named in `still`.
- The atom holds as long as its note does, and both are forgotten together. Fields that came from a conversation go with it: forgetting the conversation takes the atom and leaves the note.
- A note written by somebody other than the holder of the memory gets no atom.

## Older notes

Notes from before there were atoms get theirs in the background. The facts of older conversations are notes already, so those are not read again: a model gets up to 10 notes of one scope at a time, newest first, and adds the fields.

- **Nothing counts twice.** The claim is the note as it stands. Trust, scope, date and `said_by` come from the note. Where an atom with the same claim exists, no second one is written, and it gains no confirmation and no trust. The usual rules for opposite claims hold, so this can mark an atom that is there already as replaced or disputed. Reasons, alternatives and obstacles count only in words the note has.
- **A dreamer goes first**, when it passed the exam question about fields and has nothing else to do. As long as such a dreamer came within `DREAMER_PATIENCE_HOURS`, the instance's own model is not asked.
- **A small share of the day.** The instance's own model gets 4 questions per person and UTC day (`ATOM_BACKFILL_DAILY`), after 10 minutes without use, 10 minutes apart. It is not asked once 30 % of `AI_DAILY_NEURONS` are used. `ATOM_BACKFILL_DAILY=0` leaves the work to dreamers, `off` turns it off.
- **It can stop anywhere.** The place is kept after every group. A group without a usable answer is passed over after three tries. When all notes were looked at, the pass is over for good.
- Left out: notes of colleagues, imported mail and documents, Dreaming's summaries, notes over 1,000 characters, and notes in which the model finds no field. Forgetting the note takes the atom along.
- **Taking it back.** These atoms have `producer: backfill`. Forgetting one keeps its note, and the answer names the note, because it still says the same. The explorer shows "Remove all added fields" on each of them, which is `DELETE /ui/api/atoms/backfill`: all of them go, the notes stay as they are, what they had replaced or disputed is as before, and the pass does not start again. An atom that somebody confirmed, gave a reason for or linked to another since is kept and counted.

## Reading

`recall` finds atoms in three ways: by the words of the claim, by names in their fields (a tool, a machine, a project the query mentions) and by meaning, comparing the latest 5,000 vectors exactly. Up to 12 atoms join the candidates. They take no candidate place from notes and excerpts, but they do share the token budget with them. The recall step is called `atoms`.

- A result has `kind: "atom"`, the mode as `noteKind`, the bare `claim`, and `content` with the claim and the short fields it does not say itself, such as `(outcome: failure; machine: laptop)`.
- `asOf` answers with what held then, also with atoms replaced since. `from`/`to` go by when it happened.
- An atom about a passing state fades with its note, or by its own words when it has none (README, "Interim notes"). After that it is found with `from`, `to` or `asOf`, and dreaming links nothing to it.
- A note that rhizome split into atoms gives its place to them. When a note and an atom say the same, only the more trusted one is told. Only wording counts for that, because opposite claims are close in meaning.
- An atom is shown only when the client may read the scope of the atom itself. Cores are never read for an answer.
- `get_context` takes only what stands: preferences, rules, facts, decisions and the like. Events, and everything that is over, disputed or confidential, is left to recall. Atoms first get at most half of the room, so many of them do not push the notes out.
- The ledger remembers who was given an atom and tells them once when it is replaced or deleted.

When an agent records a claim after it was given another atom on the same matter in that conversation, the server links the two with `depends_on`. A claim that an agent only hands back is no confirmation, unless the person said it.

Whoever a project is shared with ([sharing.md](sharing.md)) reads its notes only, never its atoms.

## How it came about

The card of an atom in the explorer, and of a note with an atom beside it, shows why the claim is there and what followed from it (`src/atom-path.ts`). It follows the links `because`, `led_to`, `supports` and `blocked_by` in both directions over up to five steps, nearest first and at most 20 claims each way; when there is more, it says so and any step can be opened. A link Dreaming found is marked as such. A claim appears once, and what the reader may not see is left out together with everything that is only reached through it. The reasons a decision note was kept with stay in their own list on its card.

It is worked out when the card is opened, without a model, and nothing is stored: about 8 ms with 20,000 atoms and 100,000 links.

## Counts by field

"Claims by field" in the explorer's side panel counts current claims by one field: where deploys failed, which tools a project uses, who said what. Pick a value and its number stands on every district of the map, with the topics listed below; a topic opens the claims behind its number.

- Every field with countable values can be picked, also one you added to the registry: `enum`, `entity` and `scale`. A claim with several values counts once under each.
- A claim beside a note stands on the note's topic. One without a note stands on the largest topic of its scope that its fields name; `project`, `holder`, `machine` and `agent` do not count as naming one. If there is none, only the scope is given.
- Up to 12 values are listed, the most frequent ones; a scale runs from low to high.
- Counting happens when somebody opens it, in the scopes picked there. It asks no model and stores nothing. With 20,000 atoms it takes 0.1 to 0.3 seconds, depending on how many scopes and topics there are.
- The panel is not there for a past day, or in a shared project.

Endpoints: [map.md](map.md#endpoints-explorer-signed-in).

## Relations found by Dreaming

With `DREAMING` on, atoms are linked while nobody has written or recalled for ten minutes (`src/atom-relations.ts`). Dreaming adds links and nothing else: the claim, its fields, trust and confirmations stay as they were written, nothing is replaced, and no core moves. It only relates current atoms of one scope.

**Without a model.** Every new atom is held against the older ones. Names count as the same when they differ only in case, spaces and punctuation ("Node.js", "nodejs").

| Link | When |
| --- | --- |
| `contradicts` | Two opinions, feelings, preferences, rules or facts of the same kind have the same frame and opposite `valence`, and neither had ended before the other began. Facts and rules also need a "not" in one of the claims. Two holders contradict each other only about facts |
| `same_as`, `refines` | Same holder, kind and frame: the claims have the same words, or one has all words of the other in the same order and more |
| `supports` | The note beside the one is kept as a reason for the note beside the other, or its claim is, word for word, the `rationale` of the other |
| `blocked_by`, `because` | The same with `blocked_by` and `root_cause`. A reason that an agent gave for something the person said is not used |
| `depends_on` | The agent that recorded it had been given the other atom in the 24 hours before, with the same subject and the same predicate or object |

This costs no model volume. Once a week, when there are new atoms, it looks at the latest 2,000 again, because fields and reasons can be added to an atom later.

**With a dreamer.** What takes understanding, such as one event being the cause of another, goes to a [dreamer](dreamers.md) that passed the exam question about dreaming, when it has nothing else to do: up to 12 claims that are close in meaning per question. The instance's own model is never asked. A group without an answer waits a day while the others go on, and is given up after three times. An answer is checked: one link per pair, a cause is not later than its effect, `same_as` needs the same numbers, and nothing is linked twice. The checks cannot tell whether a reason is true.

**The journal.** Each link is a row with action `relate`, the two claims and why, and can be taken back like any other change. A pair whose link was taken back is left alone from then on. Dreaming asks first when a contradiction involves something the person said or confirmed, because recall then marks both as disputed, and when a dreamer sees a reason for such a claim. Forgetting an atom deletes its links and its journal rows; moving it to another scope deletes the links Dreaming made. The activity log keeps ids only (`dream.relate`, `dream.relations`).

## Store

- `atoms`: one row per atom, core fields as columns. `state` says whether it is current; `status` is a field of its own.
- `atom_values`: every other field as rows, a name, a number or a text. Core fields that are names (`holder`, `machine`, `agent`) have a row here too, so all names can be joined the same way.
- `vocab`: every name once, so spellings of one thing can be folded together.
- `atom_links`: relations (`because`, `supports`, `led_to`, `part_of`, `refines`, `contradicts`, `same_as`, `blocked_by`, `source`), and `depends_on`, which only the server and Dreaming set. `set_by` says who made a link: `agent`, `server` or `dreaming`.
- `atom_vectors`: the claim and the frame as int8 vectors. `atoms_fts`: full text over claims.
- `atom_registry`: every registry an atom was written under, by its version.
- `contexts`: each combination of context slots once.
- `cores`, `core_flips`: what claims are about (holder, subject, predicate), where that stands now, and when it changed. Cores span scopes, so nothing from them may be shown without checking the scope of the atom behind it.

Deleting an atom deletes its values, links, vectors and flips. Names, contexts and cores are shared between atoms, so `AtomStore.forget` (`src/atom-store.ts`) also removes the ones no atom uses any more. Delete atoms only through it, and move them to another scope only through `AtomStore.move`. Forgetting a conversation or a note forgets the atoms that were recorded with it or name it as their `source`, unless they have another source; every other link to it goes. The answer of a forget lists in `still` the notes and atoms with the same words that stay for another source, as far as the client may read them. Only equal wording counts, whatever the case, the spacing and the full stop.

Every write, change and deletion of an atom is in the touch log (`src/touches.ts`) and in the write chain ([write-chain.md](write-chain.md)). `GET /v1/memory/export?section=atoms` pages through atoms with their fields and links; the first page also has the registries they were written under. Cores are not exported: they are worked out from the atoms and span scopes.
