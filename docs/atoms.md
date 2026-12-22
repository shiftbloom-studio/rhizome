# Atoms

An atom is one claim with typed fields: who holds it, what kind of statement it is, what it is about, when and in which context it was observed, how it turned out. Notes are sentences; atoms can be joined on their fields. Code: `src/atoms.ts`; schema: the migration that creates the `atoms` table in `src/schema.ts`.

State: agents can write atoms once `ATOMS=on` is set. It is off by default because recall, `get_context`, the ledger and dreaming do not read atoms yet. Walls, the touch log, the write chain and the export cover them. Notes work as before either way.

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

With `ATOMS=on`, the MCP tool `record` and `POST /v1/memory/atoms` take up to 50 atoms per call. The tool's schema is built from the fields in use, so an agent sees this instance's own values. Beside the fields, an atom can have:

- `ref`: a label for this call, so its atoms can link to each other.
- `links`: `{ "to": …, "rel": … }`, to a `ref` or to the id of an atom, note or conversation the connection may read.
- `said_by_user`: `true` when the person said it in their own words. The atom gets the higher trust.
- `scope`: `profile`, `project` or `private` (the agent's own notes). Left out, it is the project of the call, else `profile`.

`said_by` is not taken from the writer. It says whose hand an atom is in: `user` typed it, `file` came from a file the person brought in, `agent` reported it. Everything written through these two is `agent`, also with `said_by_user`.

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

## Store

- `atoms`: one row per atom, core fields as columns. `state` says whether it is current; `status` is a field of its own.
- `atom_values`: every other field as rows, a name, a number or a text. Core fields that are names (`holder`, `machine`, `agent`) have a row here too, so all names can be joined the same way.
- `vocab`: every name once, so spellings of one thing can be folded together.
- `atom_links`: relations (`because`, `supports`, `led_to`, `part_of`, `refines`, `contradicts`, `same_as`, `blocked_by`, `source`).
- `atom_vectors`: the claim and the frame as int8 vectors. `atoms_fts`: full text over claims.
- `atom_registry`: every registry an atom was written under, by its version.
- `contexts`: each combination of context slots once.
- `cores`, `core_flips`: what claims are about (holder, subject, predicate), where that stands now, and when it changed. Cores span scopes, so nothing from them may be shown without checking the scope of the atom behind it.

Deleting an atom deletes its values, links, vectors and flips. Names, contexts and cores are shared between atoms, so `AtomStore.forget` (`src/atom-store.ts`) also removes the ones no atom uses any more. Delete atoms only through it, and move them to another scope only through `AtomStore.move`. Forgetting a conversation or a note forgets the atoms that were recorded with it or name it as their `source`, unless they have another source; every other link to it goes.

Every write, change and deletion of an atom is in the touch log (`src/touches.ts`) and in the write chain ([write-chain.md](write-chain.md)). `GET /v1/memory/export?section=atoms` pages through atoms with their fields and links; the first page also has the registries they were written under. Cores are not exported: they are worked out from the atoms and span scopes.
