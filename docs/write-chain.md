# Write chain

A hash chain over every write to a memory, with a seal per UTC day. Code: `src/chain.ts` (formats, `ChainWalk`) and `src/memory/write-chain.ts` (writing and checking it). Migration: the one that creates the `chain` table in `src/schema.ts`.

## How it works

- Triggers on `items`, `atoms`, `blocks` and `episodes` add a row to `chain_pending` in the same transaction as the write. The trigger on `items` updates ignores bookkeeping columns (access counts, importance, `dreamed_at`).
- `chainFlush` runs at the end of `audit()` and at the start of every alarm. For each changed row it appends one entry with the fields `seq, at, ref, op, leaf, hash`. Ops are `start`, `present`, `add`, `change` and `delete`.
- `leaf = SHA-256("rhizome.leaf.v1\n" + salt + "\n" + JSON([kind, ...fields]))`. The fields per kind are listed in `CHAIN_FIELDS`. The salt is 16 random bytes per row, kept in `chain_heads` and deleted together with the row.
- A note written by somebody other than the holder has `author` as one more field at the end, under the tag `rhizome.leaf.v2`. Every other row keeps `v1`, so older chains check as before.
- An atom's leaf covers its columns and, as `fields`, all its other values. The names in it are the ones it was written with. Its confirmations and importance are bookkeeping and left out.
- `hash = SHA-256("rhizome.entry.v1\n" + prev + "\n" + JSON([seq, at, ref, op, leaf]))`. The first `prev` is 64 zeros.
- `seal = SHA-256("rhizome.seal.v1\n" + previous seal + "\n" + JSON([day, first, last, head]))`. One seal is written per finished UTC day that has entries, at the first flush or alarm after midnight.
- A memory that existed before the chain starts with `start`, followed by one `present` entry per existing row. These are dated the upgrade day and nothing is back-dated.
- To check the chain, use `GET /v1/memory/chain`, `GET /v1/memory/chain/verify` and `GET /v1/memory/export?section=chain`.

## Receipts

Code: `src/receipts.ts` (format), `MemoryObject.receipt`, `web/public/check.html` (the checker). The checker shares no code with the server on purpose, so a mistake in one shows up in the other; `test/receipts.test.ts` runs both against each other. A new hash format needs a new version tag in both.

- `rhizome.receipt.v1` is JSON. `walk` holds the entries as `[seq, at, ref, op, leaf]` from the first one that matters to the end of its day, the hash before them (`prev`), the seal before that day (`prevSeal`), and the seals of that day and of every later one. The checker computes all hashes itself. `walk.seals` is empty while the day is not over.
- A `record` receipt adds the row's `salt` and `fields` and starts at the row's latest entry. `fields` has `author` only when the leaf covers one (`rhizome.leaf.v2`). `history` is what the server says about earlier entries and is not covered by the check.
- A `deletion` receipt starts at the first `delete` entry of the forget and lists all of them in `refs`. The activity log keeps which entries belong together (`chain` in the detail of `forget.item`, `forget.episode` and `forget.run`). When other writes were still waiting to be chained, or a conversation has more than 5,000 records, the receipt covers only the row it is asked for. Deletions that dreaming makes get a receipt per row as well.
- `recoveryEnds` is the day of the deletion plus `recoveryDays`. The server states `recoveryDays`; the chain does not record it.
- Somebody who already holds a record receipt still has the text and the salt after a forget. A receipt cannot be called back.

## What receipts cover

- Receipts exist for notes, excerpts and conversations' records.
- One receipt carries up to 100,000 entries. When a row's latest write was followed by more than that on the same day, as on the day a memory with more than 100,000 rows is upgraded, the row gets its receipt after its next change.
- A deletion receipt lists the notes, excerpts, conversations' records and atoms that a forget removed. Atoms are chained like notes.
- The chain shows that the record was not changed after its day was sealed. The dates are the server's.
- The episode's metadata and its excerpts are hashed. The raw conversation copy in object storage is kept outside the chain.
- Every change to a block is chained. Earlier block values (`block_versions`) are kept outside the chain.
- After a forget, the chain keeps the ref, its times and how often it changed. It keeps no text and no salt.
