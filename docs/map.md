# The map at any size

The explorer's map is served from cells, so it opens at once for a memory of any size and never
needs every note. Code: `src/map.ts`; schema: migration 18 in `src/schema.ts`.

## Model

- Every note has an address: **scope → topic → building**. A topic is a thing (entity) that many
  notes of the scope mention, or "other" (`~`). A building is the notes of one kind on a topic.
- `map_cells`: one row per cell with a stable id (`s/<scope>`, `t/<scope>/<topic>`,
  `b/<scope>/<topic>/<kind>`), its parent, level, order among its siblings and a stored site.
  A cell keeps its id and site for good, also while it is empty, so places do not move.
  The hierarchy is a parent chain with a level: deeper levels (floors, sub-topics) fit without
  changing the answer's shape.
- `map_counts`: one counter per cell, state, source (trust) and month. SQLite triggers keep it on
  every write path (insert, delete, status, kind, scope, topic, time).
- `map_topics`: the topics reflection chose per scope (at least 4 notes mention it, at most 24 per
  scope, topics already held come first so districts do not change from night to night).
- `items.topic`: the note's topic key. A new note stands on "other" until it mentions a kept
  topic (trigger on `mentions`) or reflection places it.

## Endpoints (explorer, signed in)

| Endpoint | Answer |
| --- | --- |
| `GET /ui/api/map?scopes=a,b` | `{ cells }`: every non-empty cell with notes, states, sources, kinds, ages (month / year / older), time range, top names, site |
| `GET /ui/api/map/notes?cell=&cursor=&limit=` | one page (max 500) of a topic's or building's notes, newest first, and `next` |
| `GET /ui/api/map/locate?id=` | the note's path of cells, scope first |

## Cost

- A note write: 2 rows more (one counter row, one row in the `items_map` index). A change of
  state, kind, scope or topic: 2 to 3 counter rows. Deletes: 1 to 2.
- Reflection: writes only notes whose topic changes, changed `map_topics` rows, and up to 200
  cells' top names (one row each).

## Measured (Node 26, node:sqlite, generated notes in 20 scopes)

| notes | cells | map answer | map time | first placement | placement again | topic page (200) | locate |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 10k | 1,143 | 437 KB | 30 ms | 5.6 s* | 1.9 s* | 1.6 ms | 0.04 ms |
| 100k | 1,005 | 379 KB | 36 ms | 1.2 s | 0.6 s | 1.3 ms | 0.04 ms |
| 1M | 987 | 377 KB | 64 ms | 13.8 s | 8.3 s | 2.7 ms | 0.05 ms |

\* the 10k row was measured with the first version of the placement; 100k and 1M with the current one.
The answer size follows the number of cells, not notes (uncompressed JSON; gzip makes it much smaller).

## Next steps

1. Explorer: overview from cells, leaves load in an opened topic (G2.2).
2. Counts per cell and month exposed for the time dial (G2.3); the buckets already hold months.
3. webgl-voronoi3d: take stored sites as layout seeds (G2.4).
4. Stacked floors and the underground link network fit as further levels or a dimension of cells.
5. Reflection's step 1 rewrites importance and status of every item on every run, which at 1M
   notes means about a million rows written per run. Write only rows whose values change.
