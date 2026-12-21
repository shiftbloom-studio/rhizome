# Write chain

A hash chain over every write to a memory, with a seal per UTC day. Code: `src/chain.ts` (formats, `ChainWalk`) and the chain section of `src/memory-object.ts`. Migration: the one that creates the `chain` table in `src/schema.ts`.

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

## Limits today

- Until an outside timestamp covers the seals, the chain shows that the record was not changed afterwards. It does not show that the dates are true. Say "check", not "prove".
- The raw conversation copy in object storage is not hashed. The episode's metadata and its excerpts are.
- Earlier block values (`block_versions`) are not chained. Every change to a block is.
- After a forget, the chain keeps the ref, its times and how often it changed. It keeps no text and no salt.

## Next steps

1. **Receipts and an offline checker.** A receipt for a note holds its entry, salt and fields plus the entries up to the day's seal. A static page recomputes the leaf, walks the chain to the seal and compares the result. It can reuse the formats above and the logic of `ChainWalk`, ported to WebCrypto.
2. **Deletion receipts.** Forget already destroys the salt and writes a `delete` entry. The receipt names that entry and its seal, and the day when recovery copies end.
3. **Outside timestamp.** An RFC 3161 client timestamps one root per day over the seals of all memories. The checker then verifies the timestamp token. This needs a qualified timestamp service and a decision on its cost.
4. Retention and legal hold must delete through the same triggers, so the chain stays checkable. `delete` entries already cover this.
