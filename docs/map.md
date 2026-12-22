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
  topic (trigger on `mentions`) or reflection places it. A summary stands on the topic most of
  its notes stand on (`placeSummaries`).

## Floors

A floor says how condensed a note is (`src/floors.ts`):

- Ground: single notes.
- `summary`: what dreaming wrote from several notes (`origin = 'reflection'` with `rolls_up` links).
- `statement`: the key statement of a topic, which is the current summary that rests on the most notes. A topic has
  one from two current summaries on; "other" has none. No model chooses it.

Nothing about floors is stored. A building's cell carries `floors: { summary?, statement? }`, each with notes, states,
sources, ages and time range. These notes are part of the building's own counts, so the ground floor is the rest.
Migration 29 only adds the index `items_rollups`, which holds the summaries, so that a map answer does not read every note.

## Lines below ground

A line is a thing (entity) that notes on at least two topics mention. Its stops are those topics, each with the number of
notes, and the more notes, the wider the line. `mapLines` takes the up to 60 most mentioned topics of the scopes asked for.
Names and counts come only from notes in those scopes that stand on the map at the time asked for. Above 100,000 mentions
the counts come from an even sample, scaled up, and the answer says `about: true`. They are read in parts of about
40 ms, and between two parts other requests to the same memory get their turn.

## Endpoints (explorer, signed in)

| Endpoint | Answer |
| --- | --- |
| `GET /ui/api/map?scopes=a,b` | `{ cells }`: every non-empty cell with notes, states, sources, kinds, `said` (typed by the person, from their folder, kept from a website, reported by an agent), ages (this calendar month / the five before / the six before those / older), time range, top names, site |
| `GET /ui/api/map/lines?scopes=a,b` | `{ lines, about }`: the lines below ground with their stops |
| `GET /ui/api/map/notes?cell=&cursor=&limit=` | one page (max 500) of a topic's or building's notes, newest first, and `next` |
| `GET /ui/api/map/district?scope=&limit=` | a scope's own notes as a graph with their links: contradicting notes first, then the newest of every topic in proportion to its size (default 1,200, max 2,000) |
| `GET /ui/api/map/nodes?ids=a,b` | single notes (max 100) with the topic they stand on, to show a search hit that is not loaded |
| `POST /ui/api/map/sites` `{ sites }` | keeps where the explorer drew each scope; the first place of a scope wins |
| `GET /ui/api/map/fields?scopes=a,b&field=` | how many claims stand where, by one field of the atoms ([atoms.md](atoms.md#counts-by-field)): the fields in use, up to 12 values with their totals, and per topic the number for each. Without `field` it counts `outcome`, or the first field in use |
| `GET /ui/api/map/claims?scope=&topic=&field=&value=` | the claims behind one of those numbers, the newest 50, and `more` |
| `GET /ui/api/map/locate?id=` | the note's path of cells, scope first |

## The explorer

- Up to 2,000 notes the map is drawn note by note from `/ui/api/graph` (`web/src/canopyData.ts`), with
  sub-topics, links and conversations.
- Above that it is drawn from cells (`web/src/cityData.ts`). Every leaf is a mark that stands for about the
  same number of notes and carries their state, source and age in proportion; a contradiction gets a
  mark wherever its building has more than one. The line below the map says how many notes a leaf stands for.
- An opened district loads its own notes and shows its buildings. The other districts keep their marks.
  Regions come from the cells alone, so loading notes never changes them.
- Search hits, a note from a link and the notes of the open journal are fetched one by one and drawn at
  their place. Choosing one opens its district and flies to it.
- A scope keeps the place it was first drawn at (`placed` on its cell), and every later visit starts from it, on
  any device. Only a map of today with every scope on it sets a place, not a selection of scopes or a past day. New notes change the size of a district, not where it lies.
- The floors stand on top of each other and one is read at a time. The names beside the map (below it where there is no room) switch
  floors and say how many notes stand there. On a large memory the map answer brings the key statements themselves, up to 600; other summaries are marks until their district is opened.
- Below ground runs the metro map: the 14 heaviest lines in colour, the rest in grey tunnels. Its lines load after the map.
- Everything that is a matter of look (floor names, colours, how many lines) is in `web/src/look.ts`.
- The floor being read and the depth travel in the view link.
- The legend counts states, sources, kinds and typed or reported notes exactly. Numbers read off the marks are written with "≈".
- The time dial (`web/src/Dial.tsx`) sets a day and a clock ("known then" or "true then"), and the whole map follows:
  counts, notes, an opened district and the search hits drawn on it. The way a memory is drawn, note by note or in marks,
  is decided by its size today, so it does not change while the dial turns. The day travels in the view link.
- Search and the detail panel read today's memory. On a past day the panel says so, and a result that was not on the map that day is marked.
- When someone comes back, notes that are new or reworded since their last visit carry a rim and every district says how
  many it holds. The last visit is kept in the browser: a visit ends after half an hour away. One click hides the marks.

## As of any day

`/ui/api/map`, `/ui/api/map/lines` (no `since`), `/ui/api/map/notes`, `/ui/api/map/district`, `/ui/api/map/nodes` and `/ui/api/graph` take a time (code: `src/as-of.ts`):

- `asOf=2026-11-03` (end of that day, UTC) or `asOf=<ISO time>` shows the map as it stood then. `clock` says which question is asked:
  - `clock=known` (default): what rhizome held then, in the wording it had then.
  - `clock=true`: what held in the world then, by everything that is known now. A note learned in March about January shows in January.
- `since=<ISO time>` leaves the map as it is today and adds `changed`: per cell the number of current notes that are new or reworded since then, per note `true` or `false`.

The map answer also says `first: { known, true }`, the earliest day of each clock, where a dial can start.

An answer for a past day holds only notes that stood on the map that day: replaced notes after their end are left out, and `states` has `active` and `disputed` as of that day. `ages`, `from` and `to` follow the chosen clock (right to 25 days), and `top` is empty because those names come from today's notes; `said` is absent. Some things are today's: the district a note stands in, its project, kind and trust. So a note that was moved to the profile is in the profile on every past day, and no past day of the project shows or counts it. A note that was replaced and later restored counts as known all along. A forgotten note is deleted, so no past day shows it or counts it.

Answers with links (`/map/district`, `/map/nodes`, `/graph`) also leave out what came later: conversations, things that only later notes mention, and on the clock of what was known the links found after that day. A thing weighs as much as the notes of that day mention it. An earlier wording stands with the things its note mentions today.

`map_spans` (migration 23) counts notes per building, source and clock by the bucket (2^31 ms, 24.9 days) their time starts and ends in; triggers keep it. The notes that start or end inside the asked bucket are looked up by index, from the side of the day that holds fewer, so every day is exact and a big import on one day does not slow it down. `items.known_from` says since when a note has its present wording.

## Cost

- A note write: 2 rows more (one counter row, one row in the `items_map` index). A change of
  state, kind, scope or topic: 2 to 3 counter rows. Deletes: 1 to 2.
- Reflection: writes only notes whose topic changes, changed `map_topics` rows, and up to 200
  cells' top names (one row each).
- As of any day: a note write adds 2 counter rows and one index row; a replacement, rewrite or move 2 to 4 counter rows.

## Measured (Node 26, node:sqlite, generated notes in 20 scopes)

| notes | cells | map answer | map time | first placement | placement again | topic page (200) | locate |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 10k | 1,143 | 437 KB | 30 ms | 5.6 s* | 1.9 s* | 1.6 ms | 0.04 ms |
| 100k | 1,005 | 379 KB | 36 ms | 1.2 s | 0.6 s | 1.3 ms | 0.04 ms |
| 1M | 987 | 377 KB | 64 ms | 13.8 s | 8.3 s | 2.7 ms | 0.05 ms |

\* the 10k row was measured with the first version of the placement; 100k and 1M with the current one.
The answer size follows the number of cells, not notes (uncompressed JSON; gzip makes it much smaller).

The table was measured with few months and sources per cell. With 1M notes spread evenly over 30 months and
all sources (710 KB) the map answer takes 0.25 s over HTTP and an opened district 0.04 to 0.1 s and a single note 2 ms.

As of a day (notes over three years, 40 % of them imported on one day, 4 to 8 % replaced; five days per clock, best of three runs):

| notes | rows in `map_spans` | map as of a day | first page of the biggest district | migration 23 |
| --- | --- | --- | --- | --- |
| 1M | 254k | 53 to 212 ms | 3 to 217 ms (122k notes in it) | 7.9 s |

The slow pages are the earliest days: a page skips the notes that came later. Many open contradictions cost extra: with 50,000 of them a day takes up to 0.7 s. For comparison, counting from the notes themselves takes 2.5 s.

An opened district as of a day took 0.11 to 0.31 s with the same 1M notes (136k in the district, 0.12 s for today), a single note 1 ms. The graph view asks for the most important notes of all, which reads every note of the scopes: about 2 s for a past day.

With 1M notes and 14,231 summaries (1.1M mentions; node:sqlite):

| | today | as of a day |
| --- | --- | --- |
| cells | 354 ms | 138 ms |
| floors on top | 76 ms | 54 ms |
| 40 lines (74 KB) | 589 ms | 579 ms |

With 1,500 notes each of them takes at most 17 ms.

## Next steps

1. Page through a topic's notes in a list next to the map (`/map/notes`).

