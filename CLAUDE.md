# CLAUDE.md

Notes for coding agents working in this repository. Humans: start with [README.md](README.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## What this is

rhizome is a long-term memory that a person and their agents share. One Durable Object per person (`src/memory-object.ts`) holds all of that person's memory in SQLite. Its parts are in `src/memory/`, one file each, and reach each other through `this.memory`. A Hono app (`src/index.ts`) serves the API, the MCP server (`src/mcp.ts`) and the memory explorer (`web/`, React). The same code runs as a Cloudflare Worker and on Node (`src/node/` stands in for the Cloudflare bindings).

Docs live in `docs/`: the map (`docs/map.md`), dreamers, standing orders and stem.

## Rules that matter here

- Everything has to run on both the Worker and the Node build, with no stem and no canopy configured. Code that only runs on Node goes in `src/node/`.
- Use Node 26. Run `npm run setup` once.
- Before you push, check that `npm test` passes and that `npm run check` passes. `npm run check` needs `RHIZOME_HOSTNAME` and `RHIZOME_D1_DATABASE_ID` set; placeholders are enough for the dry run. `npm run build:node` builds the self-hosted server. Before you run the web tests, run `npm ci` in `web/`.
- Write tests only for critical paths: sign-in and grants, deletion and take-back, the write chain and its checker. Durable Object tests use `test/support/fake-do.ts` (`fakeState`, `fakeEnv`), or the Node stand-ins in `src/node/`.
- Use Conventional Commits and conventional branch names (`feature/…`, `fix/…`, `docs/…`). PRs are squash-merged.
- Product text is English. Write it plainly, and never invent customers, numbers or testimonials.

## Durable Object migrations

- They live in the `MIGRATIONS` array in `src/schema.ts`. A migration's number is its position in that array, counting from 1, and the array is append-only.
- Several PRs often add a migration at the same time. Take the next free number when you push, and expect to renumber it after a merge. When you do, merge `main` into your branch; don't rebase a branch that is already pushed.
- Every migration is pinned by its hash in `test/schema-pins.test.ts`. A new one needs a new line at the end of that list (the failing test prints it). Never change, move or remove an existing line: after a merge, move your own migration to the end instead.
- D1 migrations of the control database are separate files in `migrations/`.

## Gotchas

- `MemoryObject.addNote` writes one note (there is no `remember` method on the object; that is the MCP tool's name). `importNotes` imports memory files from agents. `importFiles` imports a person's folder pages from the explorer.
- The dream journal is the `dream_changes` table. Forgetting a note deletes every journal row whose `refs` name it. Folder imports are journal rows too (`action = 'import'`, empty `refs`), and "Take back" on one of them goes through `undoDream`.
- The activity log (`audit`) stores ids and counts only, never memory text or file names.
- If you change `DREAM_PROMPT`, every connected dreamer has to take the dream exam again. `test/support/dreamers.ts` compares a run on rhizome's own model with a run on a dreamer, row by row. Anything that is meant to differ between the two, such as token counts, has to be normalised there.
- The features in `src/flags.ts` are on by default. Each one has an `=off` setting.
- `MODELS=off` stops every model call. Notes, keyword search, import and export keep working without one.

## State and next steps

- The server side of the map is in `src/map.ts`: cells with counts, stable ids and sites, at `/ui/api/map`, `/map/notes` and `/map/locate`. Above 2,000 notes the explorer draws the map from cells (`web/src/cityData.ts`) and loads notes only for the opened district; up to 2,000 it draws every note from `/ui/api/graph` (`web/src/canopyData.ts`). See `docs/map.md`.
