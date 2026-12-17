# CLAUDE.md

Notes for coding agents working in this repository.

- Stack: one Cloudflare Worker (`src/index.ts`) with one Durable Object per person
  (`src/memory-object.ts`, SQLite schema and migrations in `src/schema.ts`), and a Node build
  (`src/node/`) that runs the same object on node:sqlite. Everything must work on both, and
  without stem or canopy configured.
- Node 26 (`engines`). Tests: `npx vitest run`; the web tests need `npm ci` in `web/` first.
- Durable Object migrations are numbered by position in `MIGRATIONS`; parallel branches take the
  next free number and renumber on merge.
- Docs: `docs/` (map: `docs/map.md`, dreamers, standing orders, stem).

## State and next steps

- The server-side map (cells, counts, stable ids and sites, `/ui/api/map`, `/map/notes`,
  `/map/locate`) is in `src/map.ts`; the explorer still draws from `/ui/api/graph` (max 2,000
  notes). Moving the explorer to cells is the next step, see `docs/map.md`.
