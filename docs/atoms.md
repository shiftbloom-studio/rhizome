# Atoms

An atom is one claim with typed fields: who holds it, what kind of statement it is, what it is about, when and in which context it was observed, how it turned out. Notes are sentences; atoms can be joined on their fields. Code: `src/atoms.ts`; schema: the migration that creates the `atoms` table in `src/schema.ts`.

State: the field registry and the empty store. Nothing writes or reads atoms yet, and notes, recall and dreaming work as before.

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
  "said_by": "agent",
  "source_kind": "witnessed",
  "frame": { "subject": "deploy", "predicate": "failed", "object": "expired login" },
  "valence": -1,
  "outcome": "failure",
  "time": { "occurred_at": "2026-12-16T21:40Z" },
  "context": { "machine": "laptop", "project": "website", "tool": ["wrangler"] },
  "topics": ["deployment"]
}
```

Only `claim` and `mode` are required. What is left out gets the cautious default: `said_by` is `agent`, `holder` follows `said_by`, `source_kind` is `inferred` for an agent, `told` for the person and `read` for a tool, `sensitivity` is `general`, and `sphere` is `work` when a project or repository is named, else `personal`. A time without an offset is UTC.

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

## Store

- `atoms`: one row per atom, core fields as columns. `state` says whether it is current; `status` is a field of its own.
- `atom_values`: every other field as rows, a name, a number or a text. Core fields that are names (`holder`, `machine`, `agent`) have a row here too, so all names can be joined the same way.
- `vocab`: every name once, so spellings of one thing can be folded together.
- `atom_links`: relations (`because`, `supports`, `led_to`, `part_of`, `refines`, `contradicts`, `same_as`, `blocked_by`, `source`).
- `atom_vectors`: the claim and the frame as int8 vectors. `atoms_fts`: full text over claims.
- `atom_registry`: every registry an atom was written under, by its version.
- `contexts`: each combination of context slots once.
- `cores`, `core_flips`: what claims are about (holder, subject, predicate), where that stands now, and when it changed. Cores span scopes, so nothing from them may be shown without checking the scope of the atom behind it.

Deleting an atom deletes its values, links, vectors and flips. Its names stay in `vocab`, `contexts` and `cores`, which atoms share: whatever deletes atoms also has to remove the rows there that no atom uses any more. Deleting a note or a conversation does not delete atoms yet; that has to come with the first code that writes them.
