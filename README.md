# rhizome.

A long-term memory people can read, and their agents can use.

![The memory of an invented joinery workshop as a map: the profile in the middle, three projects around it, every note a leaf coloured by its state](docs/explorer-map.png)

**License:** MIT

rhizome keeps what you know, decided and prefer as short notes and draws them as a map. Every project is a region. Up to 2,000 notes, every note has its own mark; in a larger memory you see counts first, and a region shows its own notes, up to 1,200, when you open it. Open a note to see who said it, when, and what it replaced, then confirm it, correct it or forget it. You can use it on your own, without any agent.

With agents, it is one shared memory across all of them, served over MCP. It is a long-horizon memory that belongs to a person, not to an agent. Claude, ChatGPT, Hermes, Cursor and your own agents all read and write the same memory, so each of them knows how you work, what you decided and what you prefer, whichever provider it comes from.

It was built for Cloudflare: one Durable Object per person, Vectorize for semantic search, R2 for the raw history and Workers AI for embeddings and reranking. There is no server, database or GPU to run yourself, and an idle memory costs only its storage.

The same code also runs on your own machine. `npm run local` or `docker compose up` starts it on Node with SQLite files and any OpenAI-compatible model server, such as Ollama or LM Studio. See [Run it without Cloudflare](#run-it-without-cloudflare).

> Status: version 1.0. Store and find, fact extraction with conflict resolution, nightly reflection, a 3D memory explorer and a remote MCP server for Claude, ChatGPT and other MCP clients work. So do the map as of any past day, sharing a project with a colleague and receipts that check themselves offline. An outside timestamp for the daily seals comes next. See [Roadmap](#roadmap).

## Features

- The memory as a map in the browser. It can show any past day, and it marks what is new since your last visit.
- Decisions keep the notes they rest on. When one of those is replaced or forgotten, rhizome asks you whether the decision still stands.
- Open one project to a colleague until a date. They walk through it note by note, and both of you see what is read and what is still open. A checklist shows you beforehand what they would miss.
- Read a project as a page, print it, or export the whole memory as one offline HTML file, as JSON or as Markdown for Obsidian.
- See which agent searched, wrote or deleted what, and write rules for them. With a hook in the agent's harness, rhizome can stop a call that breaks one.
- Receipts for notes and deletions that check themselves offline, and deletion runs that remove everything about a name or a project after a dry run.
- One memory per person, shared by every agent and provider, split into scopes for the profile, each project and each agent's private notes.
- Hybrid recall: vector search, full-text search and recent items, fused and reranked, within a token budget.
- Notes are extracted from conversations in the background, compared with what is already known, and updated or marked as disputed. What you said yourself beats what an agent guessed.
- A nightly reflection recomputes importance, archives what is stale, merges duplicates and rewrites your profile and project summaries.
- A 3D memory explorer to search, confirm and forget memories.
- A remote MCP server with OAuth for Claude, ChatGPT and other MCP clients, plus API keys for Claude Code, Hermes and your own agents.
- Imports of `CLAUDE.md`, `AGENTS.md` and Hermes memory files, and of folders with Markdown, text, PDF, Word and mail files.
- Runs on Cloudflare, or on your own machine with Node, SQLite and any OpenAI-compatible model server.
- Optionally, the background model work runs on your own machine through a dreamer, and the instance only embeds and reranks.

## How it works

```
agents (any provider) ─> gateway worker ─> one MemoryObject per person (SQLite)
                         auth, scopes       episodes, notes, blocks, FTS5, audit log
                                                 │
                         ┌───────────────────────┼───────────────────────┐
                         v                       v                       v
                   R2 raw episodes      outbox ─> Workers AI bge-m3 ─> Vectorize
                                                  (namespace = person, filter = scope)

recall: bge-m3 + Vectorize ─┐
        FTS5 / BM25 ────────┼─> reciprocal rank fusion ─> bge-reranker ─> token budget ─> context
        recent items ───────┘
```

* **The person is the unit.** Every person gets one Durable Object. It is the single writer for all their memory, so Claude and Hermes never race each other.
* **Scopes** split the memory:
  * `profile`: working style, preferences, values. Every agent reads it.
  * `project:<slug>`: decisions and conventions of one project.
  * `agent:<slug>`: private notes of one agent, invisible to the others.
* **Folders and files** come in without any agent: drop them on the explorer, or pick them with "Bring in files". rhizome reads Markdown, text, PDF, Word (`.docx`) and mail (`.eml`, `.mbox`). Every paragraph and list item becomes a note that names its file (`[notes/plan.md] ...`) and carries the file's date (front matter `date:`, else a date in the file name, else the date inside a PDF or Word file, else when the file last changed). Every mail becomes a note with its sender, recipients, subject and own date (several notes when it is long); attachments, signatures, quoted replies and Gmail's spam and trash stay out. Notes from PDF, Word and mail files count as `tool`, the lowest trust level, because the words are often somebody else's. `recall` finds them with that mark; dreaming, the summaries and `get_context` leave them out until you confirm a note. PDF, Word and mail files are turned into text in the browser and only the text is sent. A file that is damaged, protected with a password or only a scan is named with the reason, and the others still come in. Large folders go up in pages (`POST /ui/api/imports`). A file that came in before with the same content is skipped, so the same folder again adds nothing. Each import is one entry in the dream journal, where "Take back" deletes every note it added.
* **What ChatGPT or Gemini remembers about you** comes in by copy and paste, because neither has an export for it. In ChatGPT, open Settings, Personalization, Memory and copy your saved memories or the memory summary. In Gemini, open Settings, Personal Intelligence, Instructions for Gemini. Or ask the assistant for the list: the explorer has a question to copy. Paste the text under "Bring in files", and rhizome shows what would be kept, one note per line, with bullets, numbers and dates taken off the front (the date becomes the note's date). It names what the memory holds already and every line that stays out. Characters that no screen shows are taken out first, so the preview shows all there is. Nothing is stored until you save. The assistant wrote these lines, so the notes have the trust `tool` until you confirm them, and dreaming, the summaries and `get_context` leave them out until then; one tick in the preview confirms the whole list. They are embedded within the share of the daily model volume that imports have, and "Take back" in the dream journal deletes them. Up to 2,000 memories fit in one go.
* **Typed or reported.** Every note says whose hand it is in (`saidBy`, `said_by` on the graph): `user` when the person typed it in the explorer, `file` when it came from a folder or an assistant's memory they brought in, `website` when they marked it on a website and kept it, `agent` when an agent reported it. A note an agent stores with `said_by_user` keeps its higher trust and still counts as reported. It changes no ranking.
* **Before you hand over** is a checklist in the explorer for one project: what somebody else would find there and what they would miss. Four lists come from the newest 5,000 notes, without a model: names that several notes use and none explains, decisions without a reason and claims only an agent reported, what is still open (open loops, a decision whose reason changed, a project without a new note for 60 days), and notes that contradict each other. Answer a finding and your words become a note; or leave it for the next person, or set it aside with a reason. Only you see it: it shares nothing, has no score, no agent or API key can read it, and what you set aside is left out of an agent's export and of the activity log. Your own "Export my memory" file does hold it, with your reasons (`GET` and `POST /ui/api/checklist`).
* **Walls** keep one client's projects apart from another's. A wall is a name and a list of projects, set in the explorer. A walled project is searched only when the agent names it; a recall without a project leaves it out and tells the agent so. A conversation that was given memory from one wall gets nothing from another and is told to start a new one. Agents tell conversations apart with the `conversation` handle that `get_context` hands out while walls are set, or with their own session id; without one, the connector counts as inside a wall for 30 minutes after it last read from it. A fact learned in a walled conversation stays in its project, even when it is about you, whether the extractor, the agent's `remember` or `import_memory_file` filed it, and a conversation saved from behind a wall is stored inside it: where it wanted to go waits in the explorer's held list until you release it. Walls are off until you set one, and a project outside every wall behaves as before.
* **Ledger** (on by default, `LEDGER=off` turns it off) remembers which connector was given which memory through `get_context` or `recall`. When such a memory is later replaced, or you delete it, exactly the connectors that were given the old version are told once, at the top of their next `get_context` or `recall`: the old and the new wording for a replacement, only the id for a deletion. Connectors that never saw the old version hear nothing, a duplicate folded into another note is no news, and a change is only told to a call that may read it. The explorer API's item detail lists who was given it. Recall as of a past time, the REST API and the explorer are not recorded.
* **Open loops** (on by default, `OPEN_LOOPS=off` turns them off) are things an agent should come back to, such as a follow-up you asked for. An agent opens one with `open_loop`, optionally with a due date. Before that date the loop stays quiet; from then on `get_context` for its scope leads with a short *Due now* section (the soonest five, the rest counted) until an agent closes it with `close_loop`, optionally with what came of it. A loop without a date is due the next time its scope is loaded. Due is decided when context is read, so nothing runs in the background and no model is called. Loops follow scopes and walls like notes, can be forgotten by id and are part of the export.
* **Standing orders** (on by default, `STANDING_ORDERS=off` turns them off) are rules you gave once, such as "never close GitHub issues", stored as data: a few clauses on tool names and fields of a call, each with `deny`, `ask` or `warn`. Agents see the active ones at the end of `get_context`. rhizome also answers a check for one tool call, so a harness with a pre-tool-call hook (Claude Code, Codex, Cursor, Gemini CLI) can stop a call before it runs. Without such a hook an order is a written rule, and an agent can still break it. An order an agent writes without your own words waits as proposed until you activate it in the explorer, and only you can disable or delete one. See [docs/standing-orders.md](docs/standing-orders.md).
* **Sharing** (on by default, `SHARING=off` turns it off) lets a person open one project of their memory to one named colleague until a date, for example before a holiday. The colleague can read that project in the explorer, walk through it note by note and mark what they have read; they cannot change a note. Every read is counted for the holder, and access ends at the date by itself. Who sees what, and what never leaves: [docs/sharing.md](docs/sharing.md).
* **Clients** are agents of a provider (`claude-code` by `anthropic`, `hermes` by `nous`). Each has its own API key and grants that say which scopes it may read and write. Every memory records which agent, provider and model wrote it.
* **Lossless at the bottom.** Episodes are stored verbatim in R2. Chunks, notes and vectors are derived and can be rebuilt, for example after switching the embedding model.
* **Cheap reads.** Recall uses no generative model: an embedding, a vector query, SQLite full-text search and a small reranker.
* **Trust levels** on notes (`user_explicit`, `user_confirmed`, `agent_inference`, `tool`) feed ranking and conflict resolution: what you said yourself beats what an agent guessed.

## What happens in the background

Everything runs inside the person's Durable Object, triggered by its alarm, with Workers AI models by default.

1. **Extraction.** A few seconds after an episode arrives, DeepSeek V4.1 Flash turns it into short English notes (preference, decision, fact, learning) with a scope, a trust level, when the fact started and ended if the episode says so, and the people, projects and tools it mentions. An episode without user messages can never produce a note that claims the user said something.
   * Memory comes first: the up to 12 stored notes most related to the episode (full-text search plus the stored embeddings) go into the same prompt, and the model labels each fact *new*, *same*, *update* or *contradiction* against them.
2. **Resolution.** A labelled fact is applied directly when the two notes really overlap, since a merge drops the new wording and an update against the wrong note would hide it. Facts without a usable label are compared with the notes of their scope using the embeddings stored next to them, so nothing waits for the vector index.
   * At a similarity of 0.93 or more it is the same fact: the existing note gains a confirmation, and keeps the higher of both trust levels.
   * Between 0.78 and 0.93 a second model call decides between *same*, *update*, *contradicts* and *new*.
   * An update replaces the old note (`superseded`), and recall follows the chain to the current version. The old note is never overwritten: its validity ends where the new one starts (`valid_from` / `valid_to`), and `expired_at` records when rhizome stopped treating it as current, so the history of how a memory changed stays readable.
   * A guess never replaces what the person said. Such a conflict is stored as `disputed` and shown in the explorer for review, where confirming one side settles it.
3. **Linking.** New notes get `similar` edges to their nearest neighbours. Notes written directly through the API are merged with an existing equal note, or linked.
4. **Records.** Unless `RECORDS=off`, every note is also filed as a row of a table: its type (event, state, preference, other), a category (the generic word for what it is about, such as `wedding`, `bike repair` or `musical instrument`), up to three broader tags, an amount with its unit and the date it happened, if the note says so. Llama 4 Scout files 20 notes per call, four calls at a time, and is shown the categories already in use so the same kind of thing keeps one name (`RECORDS_MODEL` picks another model). The note stays the source of truth: when its text changes or it is deleted, its row goes, and the note is filed again. A batch the model cannot file twice is tried again a day later. Recall uses the rows (step `records`), and so does the `query_records` tool. On the first start after the upgrade, existing notes are filed in the background, and every vector is written to Vectorize once more from its stored embedding (no model calls), so it carries its event day for `VECTOR_FILTERS`.
5. **Reflection**, nightly at 03:17 UTC and on demand:
   * Importance is recomputed from trust, confirmations, recall count and a decay whose half-life depends on trust (a year for what you said, two months for an agent's guess).
   * Episode chunks that memory has held for more than a year, that were never recalled in that time and are unimportant are archived. The year counts from when a chunk was stored, so an imported or replayed history is not archived on its first night. A chunk that no longer meets the rule is recalled again. Their raw episode stays in R2.
   * Duplicates the day produced are merged.
   * Unless `DISPUTE_RESOLUTION=off`, disputed notes are settled over time. What you said or confirmed wins over a guess, and of two things you said the later one wins. The remaining pairs, at most 20 a night, go to the extraction model in one request, which says whether the newer note replaces the older one (something changed, or an open question got answered), the newer one is wrong, both hold, or it can't tell; a pair it can't tell waits a week. A note replaced over time keeps its history and its validity ends where the newer one starts; a note that was wrong only expires. Every settled pair is in the activity log as `dispute.settle`.
   * GLM 5.3 rewrites the `distilled-profile` block from the profile notes, and a `summary` block for each changed project. It only runs when the notes changed, and never replaces a block under that label that you or an agent wrote. Forgetting a note deletes the digest of its scope with its earlier values; the next reflection writes it again.
5. **Dreaming**, unless `DREAMING=off`: a slow care pass over the notes. It starts after each nightly reflection and whenever nobody has written or recalled for ten minutes. A cursor walks the notes in the order they were stored, and each pass goes on from where the last one ended: it reads the notes written since, and each brings the older notes close to it along. A note the cursor passed before it had an embedding (the outbox was behind, or the embedding model changed) is read first in the next pass. Each note with close neighbours (similarity 0.6 or more, same scope) goes to DeepSeek V4.1 Flash with up to 15 of them, about a second and 40 neurons per group. The model may propose to:
   * merge notes that say the same thing,
   * mark a note as replaced by a later one (a new job, a changed preference, a plan that happened),
   * rewrite a note that cannot be understood on its own (the note keeps its id, and its earlier wording stays as a replaced row linked to it by a `reworded_from` edge),
   * fix a note's kind,
   * write a **rollup**: one note that lists every instance of one kind of thing with its date ("Weddings attended: …", "Races run: …"), so a question like "how many weddings did I go to" finds them in one place. A later pass updates the rollup instead of adding a second one, until it is full (1,500 characters): then the list goes on in another rollup ("Weddings attended (continued): …"). When a note it lists is replaced (the bike was sold), the rollup is taken out of use at once, without a model, and dreaming writes a new one from the notes that are left. The old one keeps the time in which it was true, and comes back when the replacement is undone (`dream.retire`, `dream.restore` in the activity log).

   The code applies only what its guards allow: a merge needs close embeddings, must not lose a number or a name, never joins a statement with its negation and never replaces your own wording with a guess, a replacement must be later and at least as trusted and never comes from the same conversation as the note it replaces, a rewrite keeps exactly the numbers and names it had, takes new names only from the notes of its group, keeps a negation a negation and never changes what you said in your own words, and a rollup may only contain numbers and whole dates from the notes it lists (the parts of two dates do not make a third). Nothing is deleted: merged and replaced notes keep their history. Every change is in the activity log by id, without memory text (`dream.merge`, `dream.supersede`, `dream.rewrite`, `dream.kind`, `dream.rollup`), as is what the guards turned down (`dream.rejected`), and forgetting a note also deletes the rollups that list it. At most `DREAM_DAILY_LIMIT` groups (default 100, about 4,000 neurons) per person and UTC day; the walk goes on from there the next day. When a model call fails, the group is asked again after a pause (one, then five minutes); after three failed calls the walk moves on without it (`dream.skipped`) and the next pass reads it first. When too many notes wait to be read first (after the embedding model changed), the walk starts over from the first note (`dream.restart`). `DREAM_MODEL` picks another model. See `src/dreaming.ts`.

   **Atoms.** Dreaming also links [atoms](docs/atoms.md#relations-found-by-dreaming) that belong together: what contradicts, supports, repeats or refines what. Most of it needs no model. What does is left to a dreamer, never to the instance's own model. Atoms themselves are not changed.

   **Reading old notes again.** When every new note is read, dreaming goes back to the notes it has not looked at for `DREAM_REVIEW_DAYS` (default 30), within the same daily limit: notes in a dispute first, then notes that were recalled since it last read them, then the ones it has not read for longest. So a memory that is in use is looked after without anyone starting it, and a quiet one costs nothing. `DREAM_REVIEW_DAYS=0` turns this off. On the first run after an upgrade every existing note counts as not read yet.

   **Cost and brakes.** Each run's row in the activity log (`dream`) says how many tokens the instance's model was sent and wrote (`tokens_in`, `tokens_out`), and the stats (`stats.dreaming.today` in `GET /ui/api/me`) have today's sum next to the neighbourhoods read, the changes made and the proposals turned down. Dreaming holds itself back in two cases. When 15 neighbourhoods of old notes in a row needed no change, it reads no more old notes that day (`dream.rest`, `dreaming.resting`); new notes are still read. When the guards turned down at least 30 proposals in a day and more than four times what was applied, the model is not doing its job, and dreaming stops for the day (`dream.paused`, `dreaming.paused`). With a dreamer, the thinking is your own machine's: its tokens are not counted and it does not rest, but its neighbourhoods, changes and turned-down proposals are in the day's numbers, and a pause stops it as well.

   **Questions.** Some proposals are sound but not dreaming's to make, because they would overrule you: rewording a note you wrote in your own words, keeping another note's wording over yours in a merge, or letting a less trusted note replace a more trusted one. These are not dropped. They are kept in the journal as questions (`state: "asked"`, with `blocked` saying why dreaming did not decide), listed by `GET /ui/api/dreams?open=1`, counted in `stats.dreaming.questions`, and logged as `dream.ask`. `POST /ui/api/dreams/<seq>/answer` with `{"apply": true}` makes the change, as a journal entry that can be undone like any other; `{"apply": false}` closes the question. Either way it is not asked again. At most 20 questions are open at a time, and one whose notes changed in the meantime expires.

   **Dream journal.** With every change the model says why in one sentence, and the journal keeps it with the text before and after: `GET /ui/api/dreams` lists the changes, newest first, and the questions you answered at the time of your answer. `POST /ui/api/dreams/<seq>/undo` takes one back: a merged note is a note of its own again, a replaced note is current again, a rewritten note has its earlier wording and a rollup is gone. A change can be undone while its notes are still as it left them; otherwise the answer says what stands in the way (409). What you undid is not proposed again: after an undone rewrite or kind change dreaming leaves that note's wording or kind alone for good, an undone merge or replacement is not made again between the same two notes, and an undone rollup keeps dreaming from rolling up any two of its notes again. The reasons can quote your notes, so forgetting a note deletes the journal rows that name it. Forgetting a conversation also deletes the notes from it alone that dreaming had merged into another note; when the note that was kept is the one that goes, the notes merged into it are notes of their own again. A note dreaming reworded stays when another conversation said the new wording, and its earlier wording goes with the last conversation that said that one; once the new wording was said on its own, the rewrite cannot be undone. The activity log keeps ids only (`dream.undo`).

   **Reasons of decisions.** A note of kind `decision` can name the notes it rests on: `reasons` (note ids) in `POST /ui/api/notes` and `POST /v1/memory/notes`, or the whole list in `PUT /ui/api/items/<id>/reasons`. They are stored as links of kind `supports`, from the reason to the decision, and are part of the export. When a reason is replaced or forgotten, the same write puts one question in the journal, with no model involved and also with `MODELS=off`. `POST /ui/api/dreams/<seq>/answer` takes `{"answer": "keep"}`: the decision stands and rests on the current reason too. Or `{"answer": "revise", "content": "..."}`: a new decision takes its place, keeps the reasons, and decisions that rested on the old one are asked about in turn. Merging or rewording a reason asks nothing, because it still says the same. The question about a forgotten reason holds none of its text. In the explorer the header says how many questions wait for you, and opens them. It says nothing while there are none. You can pick the reasons while you write a decision down, and its card shows what it rests on, a search to pick more reasons, and the open question with Keep and Revise. Your answer stays in the journal, and the history of the old and the new decision says on which day it changed and why. Any note can be revised there too, or with `POST /ui/api/items/<id>/revise` and `{"content": "..."}`: your words take its place, the old note stays in the history, and decisions that rest on it are asked about.

   **Moving a note to the profile.** When a note of a project turns out to be private, `POST /ui/api/items/<id>/move` takes it out of the project, with its duplicates and every earlier version. Only the person who wrote a note can move it: what a colleague wrote stays in the project, and so does a note that took its place or was merged with it. Records, links, reasons and atoms made from it go along. Dreaming's summaries that quote it are deleted, and so is the project's digest until the next reflection. A conversation the note came from, or that says it word for word, leaves the project whole: only the explorer can read it then, because it usually holds more than the note. Other notes taken from that conversation stay. Past days of the map follow the move: the note is gone from the project on all of them and stands in the profile instead. `GET` on the same address says beforehand what goes along, and lists what stays because the move cannot judge it: notes that say something similar, atoms, memory blocks, open loops and standing orders that quote the note. The dream journal lists the move, and undoing it brings the note, its conversations and its atoms back. Deleted summaries are written anew when dreaming finds them again, and journal rows that also named other notes stay deleted. The activity log has ids and counts only (`note.move`).

Set `EXTRACTION=off` to store episodes without extraction (disputes are then only settled where trust decides), and `EXTRACTION_MODEL` or `REFLECTION_MODEL` to use other Workers AI models. The instance's own model reads at most `EXTRACTION_DAILY_LIMIT` episodes (default 200) per person and UTC day. The rest are stored and searchable at once, and are read on the next day or by a dreamer. `EXTRACTION_DAILY_LIMIT=0` leaves all reading to dreamers.

### The daily limit on Workers AI

Cloudflare gives every account 10,000 neurons of Workers AI a day for free, reset at 00:00 UTC, and bills what goes over. rhizome stays inside that: it uses at most `AI_DAILY_NEURONS` a day (default 8,000), counted over everyone on the instance and checked before each call. Every call first takes the most it can cost out of the count, and what a chat model did not use goes back afterwards: the count then holds what Workers AI says it billed. A call that timed out or was turned away costs nothing.

When the day's share is used up, nothing is lost:

* Saving works as before. Conversations wait to be read, and so do records, dreaming and the nightly summaries. A dreamer that can do the work gets it at once; otherwise it runs on the next day's volume. `save_conversation` asks the agent for the facts itself.
* Imports use at most the first 30 %, after everything else that was written, so a large mailbox does not take the day from the rest. It goes on for as many days as it needs.
* Work that can wait has a smaller share: giving older notes the fields of [atoms](docs/atoms.md#older-notes) stops at 30 %, and at `ATOM_BACKFILL_DAILY` questions per person (default 4).
* The last 15 % are kept for embeddings and search. When those are gone too, search finds notes and conversations by their words.
* The explorer says what waits and until when.

The free volume belongs to the whole account, and rhizome cannot see what your other Workers use. If they use Workers AI as well, give each of them a share so that the sum stays below 10,000. `AI_DAILY_NEURONS=off` removes the limit, and calls over the free volume are then billed. With a small limit (below about 6,000) the nightly summaries of a large memory may not fit and wait for a dreamer. The count is kept in the control database's `settings` table; when it cannot be read, no background call is made. On Node with an OpenAI-compatible server there is no such limit.

### An OpenAI-compatible endpoint

On a Worker, `AI_BASE_URL` with `AI_MODEL` sends the generative work to an OpenAI-compatible server instead of Workers AI, and `AI_EMBEDDING_MODEL` the vectors too. Off by default. See [docs/dreamers.md](docs/dreamers.md#an-endpoint-of-your-own).

### Without any model

Set `MODELS=off` to run rhizome with no language model at all: nothing calls Workers AI, an OpenAI-compatible server or a dreamer. Notes, keyword search, the map in the explorer, import and export keep working. Off, whatever their own settings say: extraction from conversations, records and `query_records`, settling contradictions, dreaming, the nightly summaries, embeddings and reranking. Recall then finds notes and conversations by their words only. The nightly reflection still does its housekeeping, and the explorer says which parts are off. Notes written meanwhile wait for their vectors, and get them once `MODELS` is unset again. Conversations that were still waiting to be read when you set it wait as well. On Node the server then starts without `EMBEDDING_MODEL`, `EXTRACTION_MODEL` or an AI server.

### Dreamers

Everything in the list above is generative work that nobody waits for, so it does not have to run where rhizome runs. With `DREAMERS=on` or `DREAMERS=only`, a dreamer does it: a small program on your own machine with a local model, which connects to rhizome, is handed one prompt after the other and sends the answers back. rhizome applies them with the same guards as for its own models.

| `DREAMERS` | What happens |
| --- | --- |
| unset or `off` | The default. No dreamer API, every job calls the instance's own model. |
| `on` | For a person with a dreamer, background jobs wait for it. A model call that has waited longer than `DREAMER_PATIENCE_HOURS` (default 24) goes to the instance's own model. People without a dreamer are served as before. |
| `only` | The instance's chat models are never called. Background work waits until a dreamer connects. |

A waiting job is parked, uses no retry attempt and runs again when its answer is in. An answer is stored under a hash of the whole prompt, so it can only be used by the prompt that asked for it. A prompt is fixed when it is first asked, and what its answer says about a note is applied only while that note is still what the prompt showed. `forget` deletes every stored prompt and answer of the person. A new dreamer first sits a short exam with made-up input and only gets the kinds of work its model passed.

**Nothing that comes in reaches the instance's models.** `INGESTION=dreamer` goes further than `DREAMERS=on`: from the arrival of a conversation, note or import until its facts, records, fields and vectors are stored, the instance's own models are never called. There is no fallback after `DREAMER_PATIENCE_HOURS`; the agent that brings something in does the reading itself and sends its facts along, and what it leaves out waits for a dreamer as long as that takes. Meanwhile everything is saved and found by its words. It turns dreamers on if `DREAMERS` is unset. Searching, dreaming and the nightly summaries follow `DREAMERS` as before. See [docs/dreamers.md](docs/dreamers.md#what-comes-in-only-through-a-dreamer).

Without `INGESTION=dreamer`, embeddings and reranking stay on the instance's own model in every mode, because recall needs them while the agent waits. A dreamer signs in through OAuth with the scope `compute`, or with an API key whose grants are `{"read":[],"write":[],"compute":true}`; either way it can exchange thoughts and cannot search or read memory by itself. What a dreamer answers is written into memory after the same checks as a model's answer, so connect only a program and a model you trust. The protocol, the exam and a walk-through on the Node build are in [docs/dreamers.md](docs/dreamers.md).

## Memory explorer

The web UI at `/` shows the memory as a map: every scope is a region. Up to 2,000 notes, every note has its own mark in it; above that a mark stands for several notes, and a region loads up to 1,200 of its notes when you open it. A 3D graph of the same memory is one click away.

* In the graph, notes are coloured by trust, and their size follows importance.
* Conversations and the people, projects and tools they mention are nodes of the graph too.
* "Keep in rhizome" is a bookmark for text from websites. Drag it from the explorer to your bookmarks bar, mark text on a page and click it: the explorer opens with the text and the page's address in a note, and nothing is stored in your memory until you press Save. The website's tab hands the text to the explorer's tab inside the browser, so it is in no address, browser history or server log. It survives the sign-in of `password` and `stem`. Where a proxy or Cloudflare Access asks you to sign in first, click the bookmark once more afterwards. Some pages block bookmarks, among them the browser's own pages, its PDF view and sites with strict security rules. Others keep the text from being handed over; the explorer then opens with an empty note. In both cases, copy the text and paste it. Such a note has the trust `tool` until you confirm it, so agents do not take a website's words for yours. Until then, dreaming, the summaries and `get_context` leave it out, as they do with imported mail.
* "Read a project as a page" in the explorer puts one project on a page to read, print or save as PDF: decisions with their reasons, what is still open, what is disputed, the other notes and what is no longer true, each with its date and who said it. It needs no map, agent or model. A reason from outside the project, such as your profile, is left out, and the page says so in its place. One click adds those, marked with where they come from. Notes of a project behind another wall stay out. The browser builds the page from your export, so opening it is in the activity log as a saved copy.
* "What changed since a day" compares one project with the end of a day you pick: what was decided and why, replaced with old and new, disputed, noted, left to do and done. It is a page to read or print for someone who was away, made without an agent or model. A note counts from the day rhizome learned it, as on the time dial, so something that happened earlier but was brought in later shows up. Forgotten notes are absent. A note stands in the project it is in today, also when it was moved.
* The export comes as one offline HTML file, as JSON, or as a zip of Markdown files for Obsidian. The zip has a file for every note, claim and conversation, with its properties and links to the others. Notes that were replaced or archived are in folders called `earlier`. The browser builds the zip.
* Search runs the same hybrid recall as the agents and shows the scores and sources of every result.
* A detail panel shows where a memory came from, what it replaced and what contradicts it. From there you can confirm or forget it, everywhere. A note of a project can also be moved to your profile.
* You can also write notes about yourself, and start a reflection.
* "What your agents did" lists which agent searched, wrote or deleted something, and when. It shows the latest 200 entries of the memory's log, and beside them every start of an agent in that time: a `get_context` call with the notes it was given. A deleted note is listed as deleted, without its text, and is gone from the starts. A start that was given no note leaves no trace, and summaries, open loops and standing orders are not listed. `GET /ui/api/activity?limit=200` answers the same rows, `GET /ui/api/activity/given?client=...&at=...` the notes of one start.

A memory that holds nothing yet opens with four ways to begin: write a note, bring in files, connect an assistant by its address, or look around an invented example. The example is part of the page (`web/src/exampleMemory.ts`): opening it sends no request and stores nothing.

The graph view:

![The rhizome explorer: 115 notes linked by similarity and tied to the projects and tools they name, with scopes, legend and memory stats](docs/explorer-graph.png)

In the grove view each scope is a crown and its topics are tufts on it. A topic with 12 or more notes and conversations can become a small city. rhizome splits it again by what its notes are about and puts up a building for each part with at least three notes and conversations, nine at most per topic. A building is named after the person, project or tool its notes mention often and the other parts of the topic rarely do; parts that would carry the same name share one building. When a topic has no such inner structure, its notes are grouped by kind and its conversations by the agent that had them; decisions get a tower, preferences a small house, and a long run of one agent's conversations a hall. A topic that splits neither way, for example one whose notes are all of one kind, stays a plain tuft. Notes that fit no building stay on the topic, and a small memory looks the same as before. Click a scope to open it. Hovering a building tells whether it is a sub-topic, the notes of one kind or the conversations of one agent, and how many it holds; its name shows on the roof once you zoom in. A click on a building opens its scope, and only notes, conversations and entities open the detail panel. The grove shows up to 2000 of the most important notes; the graph view keeps to 900, since it settles its layout before the first frame.

### Signing in

`AUTH_MODE` picks how people sign in to the explorer and the OAuth consent page. rhizome runs without stem: `password`, `proxy` and `access` need nothing but rhizome itself.

| `AUTH_MODE` | Sign-in | Settings |
| --- | --- | --- |
| `stem` (default) | [stem](https://github.com/shiftbloom-studio/stem), the studio's sign-in service, with a passkey or an email code. People and their access come from stem | see below |
| `password` | rhizome's own sign-in page for one person, with a signed cookie that lasts a week. The person is created on the first sign-in | `LOGIN_EMAIL`, `LOGIN_PASSWORD` (12+ characters), `SESSION_SECRET` (32+ characters) |
| `proxy` | A sign-in proxy you already run, such as Authelia, oauth2-proxy or Tailscale Serve, passes the email address in a header | `PROXY_AUTH_HEADER`, `SESSION_SECRET`, and `PROXY_AUTH_SECRET` (32+ characters, sent by the proxy as `x-rhizome-proxy-secret`) or, on Node only, `PROXY_TRUSTED_IPS` |
| `access` | [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/applications/) in front of rhizome. The app checks the Access token itself as well | `ACCESS_AUD`, `ACCESS_TEAM_DOMAIN` |

Until the chosen mode is fully configured, the explorer API answers 404 and nobody can approve an OAuth connector. Without stem, the explorer opens the memory of the person whose email address matches the signed-in one. In `password` mode that person is created at the first sign-in; with `proxy` and `access`, create people with `POST /v1/admin/users` and set their address with `PATCH /v1/admin/users/:id`. Sign-in attempts in `password` mode are limited to 10 a minute per address, and changing `LOGIN_EMAIL`, `LOGIN_PASSWORD` or `SESSION_SECRET` signs every session out.

**With stem**, people sign in using a passkey or an email code. Who may use rhizome is decided in stem: everyone in an organization whose app is rhizome's (`STEM_APP`, default `rhizome`) gets a memory of their own, and nobody has to touch rhizome for that. A reconcile run reads stem's directory every 10 minutes and creates the memory before the person ever signs in; their first sign-in would create it too.

When someone leaves rhizome's organizations, they are suspended once two reconcile runs at least five minutes apart miss them, so a single odd answer from stem locks nobody out. They can't sign in, and their agents' keys, OAuth tokens and dreamers get 403. Nothing is deleted. Add them back and the next run (or their next sign-in) lifts the suspension.

| Variable | Meaning |
| --- | --- |
| `STEM_ISSUER` | stem's origin, e.g. `https://stem.example.com` |
| `STEM_CLIENT_ID`, `STEM_CLIENT_SECRET` (secret) | rhizome's client in stem |
| `STEM_APP` | rhizome's app id in stem. Default `rhizome` |
| `SESSION_SECRET` (secret) | 32+ characters. Protects the sign-in and encrypts the stem tokens rhizome keeps for a session |
| `STEM` (binding, optional) | Service binding to stem's `AppGateway` when both run on one Cloudflare account. Set `STEM_SERVICE` at deploy time to add it |

Sessions last 30 days. While a session is in use, rhizome checks with stem every 10 minutes that the person still has access, so a removal in stem ends it within minutes. If stem can't be reached, the session holds for an hour after its last good check. The cookie holds a random value only; stem's tokens stay on the server, encrypted.

How to register rhizome in stem, move existing people over and what people see: [docs/stem.md](docs/stem.md). Reconcile, suspension and the `/v1/admin/stem` endpoints only exist with stem.

## MCP

`https://<your host>/mcp` is a remote MCP server (Streamable HTTP, stateless). It has six tools:

| Tool | What it does |
| --- | --- |
| `get_context` | Profile, working style and, with a `project`, its summary with the date it was written, what was noted since, its most trusted notes, and what notes of other projects say about it. The agent's own notes about other projects stay out. It ends with a conversation handle. For the start of a task |
| `recall` | Hybrid search across the profile, the agent's own notes and every project it may read, or one `project`. Optional `queries` (other wordings or parts of the question), a `from`/`to` time range and `as_of`. `limit` (12) holds for the whole answer, best match first. An agent that has not called `get_context` gets the profile and the project's summary with its first recall |
| `remember` | Stores one note. `said_by_user: true` marks it as something the person said, which wins conflicts. `reasons` names the notes a decision rests on; a decision stored without any is answered with the notes this conversation was given that share words with it, and calling again with the same text and `reasons` adds them. `relation` (`same`, `update`, `contradicts`) with `older` says what it does to an older note, `entities` whom and what it is about, `filed` how to count it. `valid_to` is the last day it holds: after it `get_context` leaves the note out, and recall says that it is over |
| `save_conversation` | Stores a conversation verbatim. With `facts`, what the agent took from it is stored right away and no model reads it again; without, notes are extracted from it in the background. `id` with `facts` hands them in for a conversation saved before |
| `import_memory_file` | Imports a `CLAUDE.md`, `AGENTS.md`, Hermes `MEMORY.md` or `USER.md`, any Markdown notes, or the memories copied out of ChatGPT or Gemini. Each bullet or paragraph becomes a note, and a second import of the same file adds nothing |
| `forget` | Deletes a note or a conversation by id |

With `OPEN_LOOPS=on` it also lists `open_loop` (something to come back to, with an optional `due` date) and `close_loop` (by id, with an optional `outcome`).

With `RECORDS=on` (the default) it also lists `query_records`: every note filed under a kind of thing, with date, amount and source episodes. Give a `category` or a `query` (the categories it asks for are picked), an optional `type` and `from`/`to`, and `op` `list`, `count`, `sum` (per unit, saying how many rows have no amount) or `latest`. The rows always come along, so an agent can check what a total is made of.

With `ATOMS=on` (the default) it also lists `record`: single claims with typed fields, such as who said it, what it is about and how it turned out, linked to their causes. `recall` and `get_context` then return atoms beside the notes ([docs/atoms.md](docs/atoms.md)). The [Claude Code plugin](hooks/claude-code/README.md) saves your sessions and writes atoms from them by itself.

With `STANDING_ORDERS=on` there are three more: `standing_orders` lists the active orders, `check_tool_call` checks a call an agent is about to make, and `add_standing_order` stores a rule the person gave ([docs/standing-orders.md](docs/standing-orders.md)).

**Usage analytics** (`MCP_ANALYTICS=on`, off by default) sends one anonymous event per tool call and per `initialize` to a PostHog project, in the shape of PostHog's MCP analytics, so its MCP dashboards show call volume, error rates and latency per tool. An event holds the tool name, whether it failed (`validation` or `internal`), the time it took, the size of the answer and the client software's name and version. While it is on, every tool also offers an optional `intent` argument with a fixed list of reasons (`task_start`, `answer_question`, `save_decision` and so on, see `INTENTS` in `src/mcp.ts`); the chosen value is sent as `$mcp_intent`, free text never is. When a call passes `conversation`, a SHA-256 hash of the connector id, the UTC day and that handle is sent as `$mcp_conversation_id`, so PostHog can group the calls of one conversation; the handle itself is not sent. It never holds memory content, queries, tool arguments or results, project or scope names, user or client ids, emails or keys. Calls are counted per connector under a pseudonym that changes every UTC day, no person profiles are created and GeoIP is off. Set `POSTHOG_HOST` (for example `https://eu.i.posthog.com`) as a build variable and the project API key as the secret `POSTHOG_KEY`. Events are sent after the answer, so a slow or unreachable PostHog never delays a memory call. When it is on, the privacy page names PostHog.

**Feature flags from stem** (`STEM_FLAGS=on`, off by default) let an operator switch `LEDGER`, `STANDING_ORDERS`, `OPEN_LOOPS`, `DISPUTE_RESOLUTION`, `DREAMING`, `RECORDS`, `SHARING` and `ATOMS` on stem's Flags page (`/operator/flags`) instead of redeploying. All eight are on by default. It needs the `STEM` service binding (`STEM_SERVICE`). In stem, add flags for rhizome's app id named `ledger`, `standing-orders`, `open-loops`, `dispute-resolution`, `dreaming`, `records`, `sharing` and `atoms`. A var that is set in the environment always wins, so `LEDGER=off` stays a kill switch; only unset vars take the flag's value, and a flag that is off turns its feature off. Flags are one value for the whole deployment, so they don't target single people, and nothing about anyone is sent. Values are cached for a minute per isolate. If stem is slow (over 1.5 s) or unreachable, or doesn't list a flag, an unset var is on. Set `STEM_FLAGS=on` as a build variable. See `src/flags.ts`. Flags from stem are optional. Without `STEM_FLAGS` rhizome never asks stem for a flag, on Cloudflare and on Node alike: each feature is on unless you set its var to `off`.

There are two ways to connect.

* **OAuth**, for Claude, ChatGPT and any client that adds a server by URL. Add `https://<your host>/mcp` as a custom connector. The client registers itself, and you approve it on a consent page that needs you signed in. There you choose the agent and provider names its notes are signed with. Approving creates a client with the default grants, or reuses the one you already have for that agent and provider. Access tokens are API keys that expire after an hour and are refreshed automatically, so revoking the client ends the connection. You can do that yourself: the explorer lists your connected agents under "connected agents", each with a Disconnect button.
* **API key**, for Claude Code, Hermes and other clients that can send a header:

```sh
claude mcp add --transport http rhizome https://memory.example.com/mcp --header "Authorization: Bearer $RHIZOME_KEY"
```

## API

All memory endpoints take `Authorization: Bearer <client api key>`.

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/v1/memory/episodes` | Store a conversation turn or any text (`messages` or `text`, optional `scope`, `sessionId`, `model`, `tEvent`, `facts`) |
| `POST` | `/v1/memory/episodes/:id/facts` | The facts of a conversation this client saved before and nobody read yet |
| `POST` | `/v1/memory/notes` | Store a note (`content`, `kind`: preference, decision, fact, learning, note; `trust`) |
| `POST` | `/v1/memory/atoms` | Store atoms, claims with typed fields (`atoms`, optional `scope`, `project`, `context`, `session`, `transcript`). `ATOMS=off` turns it off, see [docs/atoms.md](docs/atoms.md) |
| `POST` | `/v1/memory/recall` | Hybrid search (`query`, optional `scopes`, `project`, `limit`, `budgetTokens`, `queries`, `from`, `to`, `asOf`, `features`) |
| `GET` | `/v1/memory/context` | Cache-friendly core for a system prompt: blocks plus the most trusted notes. Supports `ETag` |
| `GET` | `/v1/memory/blocks` | List working-memory blocks |
| `PUT` | `/v1/memory/blocks/:label` | Create or replace a block (`scope`, `value`, `charLimit`). With `ifVersion` the write only replaces that version (0: a new block) and answers 409 otherwise |
| `DELETE` | `/v1/memory/blocks/:label` | Delete a block and all its earlier values (`scope` query, default `profile`) |
| `GET` | `/v1/memory/blocks/:label/versions` | The last 20 earlier values of a block, newest first |
| `GET` | `/v1/memory/episodes` | List episodes, newest first |
| `GET` | `/v1/memory/episodes/:id` | Raw episode from R2 |
| `DELETE` | `/v1/memory/items/:id` | Forget a note or a whole episode, everywhere. `receipt` in the answer names the day recovery copies of the database end, and `still` lists the ids of notes and atoms that say the same words and stay, because they have another source. `?equal=delete` deletes those too, as far as the key may, and `also` lists them ([docs/deletion.md](docs/deletion.md)) |
| `GET` | `/v1/memory/forget/leftovers` | Counts and ids of merged notes that have no conversation of their own any more. Changes nothing; only for a client that reads every scope |
| `POST` | `/v1/memory/import` | Import a memory file (`content`, `format`: claude-md, hermes, markdown, chatgpt, gemini; optional `scope`, `kind`, `trust`, `fileName`) |
| `GET` | `/v1/memory/export` | Page through everything the client may read: notes and excerpts, summaries with their versions, open loops, walls and standing orders. `?section=conversations` pages through the raw conversations as they were saved, `?section=audit` through the memory's activity log and `?section=chain` through the write chain, its first page with the day seals (both only for a client that reads every scope: `profile`, `project:*`, `agent:*`), `?section=links` through the typed links between notes and conversations (only where the client may read both ends), `?section=dreams` through the dream journal, `?section=ledger` through which connector was given which memory and `?section=atoms` through the atoms with their fields and links; a conversations page ends early once it holds about four million characters; follow `next` with `after`. The explorer's "Export my memory" saves every section as one HTML file that opens offline in any browser and shows the notes with their history, links, sources, the dream journal and who was given what; nothing in it loads from the network. "or as JSON" saves the same export as plain JSON, and the HTML file without data inside opens such a JSON file too |
| `GET` | `/v1/memory/stats` | Counts and database size. A key that may not read every project gets the counts of what it may read, without size and queues |
| `GET` | `/v1/memory/chain` | Where the write chain stands: entries, tip, writes not chained yet, the last 30 day seals (needs read access to every scope) |
| `GET` | `/v1/memory/chain/verify` | Checks the whole write chain and every row against it; answers `ok`, counts and problems by ref, never memory text (needs read access to every scope) |
| `GET` | `/v1/memory/items/:id/receipt` | The receipt of a note, an excerpt or a conversation's record, or of its deletion (see [Receipts](#receipts); needs read access to every scope) |
| `GET` | `/v1/memory/me` | The calling client, its grants and `features` of this server that a hook asks for |

Recall leaves out superseded and archived notes, and returns disputed ones, and ones whose last day has passed, with a lower score. What the person said or confirmed gets a higher one. Every result carries a `confidence` between 0 and 1. A `from`/`to` range (ISO dates; a date as `to` includes that day) limits recall to memories from that time and scores their stored embeddings exactly.

`asOf` (`as_of` on MCP) answers as of a past date or time: notes that were true then, including ones replaced since, and conversation excerpts from before it. A date means the end of that day.

Set `CHUNKING=rounds` to cut new conversations into rounds (a question with its answers, short rounds joined) instead of fixed 1,200-character excerpts.

Recall runs the steps below. The `RECALL_FEATURES` variable (comma separated, `all` or `none`) or `features` on a request names fewer; without the variable all of them run, and `features: []` runs a single request without them. The Cloudflare config in `wrangler.jsonc` sets `RECALL_FEATURES=all` together with `CHUNKING=rounds`:

* `abstain`: returns nothing (`abstained: true`) when no result shares a keyword with the query and none is semantically close.
* `diversity`: at most one excerpt per conversation, and near-identical results make room for different ones.
* `evidence`: a note brings the conversation excerpt it was extracted from, when the token budget allows.
* `keys`: conversation excerpts are also found through the facts extracted from them. New extractions file each fact under its excerpt; nightly reflection fills in older episodes.
* `time`: English and German time words in the query ("last week", "letzten Monat", "im März", "vor 3 Tagen", "since Monday") become a time window. When nothing falls inside it, recall runs without it.
* `records`: when the query asks for a kind of thing ("how many weddings did I go to", "what instruments do I own"), every note filed under it comes along as a list, oldest first, with its date and amount, not only the few most similar ones. A category or tag counts as asked for when its embedding is at least 0.6 similar to the query's and within 0.05 of the best label, and a category also when the query names it and it is at least 0.45 similar; at most three labels. A time window limits the list by when things happened. The name of a project, person or organisation is no kind of thing ("What is stem?"). The list takes at most 35 % of the token budget, half of `limit` and 25 rows, the ones closest to the query, and says how many rows are on file. It costs no model call: the labels' embeddings are stored when they are first used.
* `turns`: conversations come back as turn cards. The ten best conversations (the conversation of an excerpt found, and the conversations a note found was extracted from) are split into turns, and the turns and the notes found are scored one by one, so the best of them fill the token budget, with no cap per conversation. Each conversation is one result with its picked turns in order (`parts`, joined in `content`), and results come best first. `limit` caps conversations and notes together. A user turn shows up to 1,500 characters; of a reply, up to three windows of two sentences compete, the ones that share the most words with the query. It costs one more reranker call per recall (up to 200 turns). `cards: false` returns plain excerpts instead.
* `atoms`: unless `ATOMS=off`, up to 12 atoms join the notes and excerpts found. They are also found by names in their fields, such as a tool or a machine ([docs/atoms.md](docs/atoms.md)).

```sh
# remember something about yourself
curl -X POST https://memory.example.com/v1/memory/notes \
  -H "Authorization: Bearer $RHIZOME_KEY" -H "Content-Type: application/json" \
  -d '{"scope":"profile","kind":"preference","trust":"user_explicit","content":"Use the MIT license for every project."}'

# ask from any other agent
curl -X POST https://memory.example.com/v1/memory/recall \
  -H "Authorization: Bearer $RHIZOME_KEY" -H "Content-Type: application/json" \
  -d '{"query":"Which license should this repo use?","budgetTokens":800}'
```

### Write chain

Every write to a memory is chained: adding, changing or deleting a note, a conversation excerpt, a summary block or a conversation's record gives one entry with its time, a ref (`item:<id>`, `episode:<id>`, or a random `block:<…>`), the operation and a hash that covers the entry before it. Each finished UTC day gets a seal over its last entry and the seal before it, made at the first write or background run after midnight. Changing an old entry, or cutting the chain short, breaks every hash after it, so the chain lets anyone check that the record was not changed afterwards. It does not yet show that the dates are true: that needs an outside timestamp on the seals, which is planned.

The chain holds no memory text. A row's entry carries SHA-256 over a random salt and the row's fields; the salt is kept next to the row and deleted with it. Forgetting stays a real delete: the chain keeps a `delete` entry for the ref, and without the salt nothing in it can be tied to the text again, not even by guessing. What the chain does keep after a forget is the ref, its times and how often it changed. Reads (recall counts, importance, when dreaming last looked) are not writes and are not chained.

A memory that existed before the chain gets a start entry when it is upgraded and one `present` entry per row it holds, dated that day: nothing earlier is rewritten or back-dated. Writes are chained right after the call that made them, as a rule in its transaction; writes from the background work (extraction, dreaming, reflection) at the end of each background run. The hash formats, limits and next steps are in [docs/write-chain.md](docs/write-chain.md).

Cost: about 0.15 ms of CPU and half a kilobyte of storage per chained write, and a few more rows written (measured on the Node build).

### Receipts

"Receipt" in the detail panel saves a note as one HTML file that prints on paper and checks itself offline. It holds the note's text and details, its salt, and the chain entries from the note's latest write to the seal of that day. If the text, a detail or the date was changed after the day was sealed, the check fails. A receipt saved on the day of the write has no seal yet; save it again after midnight UTC.

`/check.html` on your rhizome is the same page without a receipt: save it once, and it checks any receipt without a network. Whoever sends you a receipt could also have built a whole chain to go with it, so compare its seal with one you got another way: an earlier receipt from that day or later, or `GET /v1/memory/chain`. As with the chain itself, no outside service confirms the dates yet.

A receipt names the ids and times of the other writes of that day, never their text. Give it only to people who may read the note.

After a forget, the same button saves a deletion receipt. It lists the ids of everything that was deleted with it and the time, and it holds no text, no salt and no hash of what was deleted. It also names the day recovery copies end: Cloudflare can restore a Durable Object's database to any moment of the past 30 days, so until then whoever runs the server could bring the note and its salt back. On your own server rhizome keeps no such copies; if you make backups, set `RECOVERY_DAYS` to the number of days you keep them, and receipts will count with it. On Cloudflare it can only raise the 30 days.

Admin endpoints take `Authorization: Bearer <token>`, where the token is a named admin's own (`rza_…`) or the shared `ADMIN_TOKEN` secret. Create a named admin per person with the shared token, then keep that one for emergencies: it stays valid as long as the secret is set, and without it only named admins get in. `/v1/admin/clients` creates agent clients for a person. With stem, people normally come from stem, and a person created by hand with `/v1/admin/users` is for agents only, since nobody can sign in as them. Without stem, a person created there signs in with the email address you set on them. For stem:

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/v1/admin/stem/preflight` | Every person here and what sign-in with stem means for them: `linked`, `will-link` (a member in stem with the same verified address), `waits-for-verification`, `not-a-member`; plus the stem members who would get a new memory, or whose address sits on a person linked to another stem account (`address-taken`). Reads only |
| `POST` | `/v1/admin/stem/sync` | Runs reconcile now, brings every person's memory in line with their state, and answers its counts: `created`, `linked`, `missing`, `suspended`, `restored`. With `{"suspendNow": true}` people missing from stem are suspended at once instead of by a later run |
| `PUT` | `/v1/admin/users/:id/stem` | `{"sub": "<stem user id>"}` links a person by hand, for an address that differs between the two. With `"move": true` it takes a stem account off another person here (a stem account made again), see [docs/stem.md](docs/stem.md) |

### Admins and the admin audit log

Every admin call that passes authentication is logged: who made it (the named admin, or `ADMIN_TOKEN` for the shared secret), method, path, target, time and the status it ended with. The log holds no memory content and no tokens. Calls with a wrong token are refused and do not reach that log; the Worker log notes each one with the caller's address (never the token), and more than ten refusals a minute from one address get `429` (`LOGIN_RATE_LIMITER`). A named admin whose token expires cannot create an admin that outlives it: a missing or later `expiresAt` is capped at the creator's.

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/v1/admin/admins` | `name`, optional `email`, `expiresAt`. Answers the admin and their token; the token is stored as a SHA-256 hash and shown once |
| `GET` | `/v1/admin/admins` | Every admin with token prefix, creator, expiry, last use and revocation |
| `DELETE` | `/v1/admin/admins/:id` | Revokes the admin's token at once |
| `GET` | `/v1/admin/audit` | The log, newest first. Optional `limit` (up to 500), `actor` (an admin id, or `admin-token` for the shared secret) and `before` (the `next` of the previous page) |
| `GET` | `/v1/admin/shares` | Who shares which project with whom, for what purpose and until when, newest first. Optional `limit` (up to 500), `user` (either side) and `before` |
| `DELETE` | `/v1/admin/shares/:id` | Ends a share at once. No admin call opens, extends or reads one |

### Deleting everything about something

`scripts/forget.mjs` deletes everything about a name, some words, a project, a conversation, an agent or a stretch of time in one person's memory. It shows a dry run first, deletes exactly that list and saves a receipt. It works with an instance on Cloudflare and on your own server. People can do the same for their own memory in the explorer, with "Delete everything about something". [docs/deletion.md](docs/deletion.md) has the filters, the API and what a deletion does not reach. `FORGET_EQUAL` says whether a forget also takes the same words from another source.

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/v1/admin/users/:id/deletions/preview` | What would go and what would stay for `{"select": {…}}`, as ids, dates and scopes, never text. Changes nothing |
| `POST` | `/v1/admin/users/:id/deletions` | Deletes the list of a dry run (`targets`, `equal`, `hash`), or nothing when the memory changed since |
| `GET` | `/v1/admin/users/:id/deletions/:hash/receipt` | The deletion receipt of that run |

### Admins and people

A person sees the keys that open their memory in the explorer under "keys": its name, what it may read and write, which admin issued it and when it was last used. They can end any of them. Connectors the person allowed on the consent page are not in this list. When an admin issues a key for someone, or changes someone's address or stem account, that also writes a row into the person's own audit trail.

`COMPANY=<name>` is for a company, where admins and the people whose memories they run are different people. With it:

- A key an admin issues answers `403` until the person approves it in the explorer. That goes for every new key, also a further key of a connector in use and a key another tool writes into the database. Keys issued through rhizome before you set `COMPANY` keep working, and connectors a person allowed on the consent page need nothing more.
- Changing or removing the address or stem account of a person who has one takes two named admins, each an admin for at least 7 days. An admin and the admins they created count as one, so create the ones who should agree with each other with `ADMIN_TOKEN`. The first call answers `202` and changes nothing. The person sees it in the explorer and can stop it. A second admin can approve it from 24 hours to 72 hours after the request, or at once when the person is suspended. The shared `ADMIN_TOKEN` cannot take part.

Create your named admins and move people to stem before you set it, and keep `ADMIN_TOKEN` with whoever runs the deployment: its holder can create two admins. Someone who cannot sign in to the explorer cannot approve a key, so a person made for agents only gets no new keys while `COMPANY` is set. Whoever runs the deployment, its database or your identity provider is outside these rules, as with anything you host.

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/v1/admin/changes` | Open changes of an address or stem account, with who asked and from when they can be approved |
| `POST` | `/v1/admin/changes/:id/approve` | The second admin's yes. Makes the change |
| `DELETE` | `/v1/admin/changes/:id` | Withdraws it |

### Deleting a person's memory

Suspending someone keeps their memory. When a person leaves for good, an admin can delete everything: raw conversations (the copies in object storage too), notes, summaries with their history, vectors, open loops, standing orders, walls, the dreaming journal, the memory's own activity log, and then the person with their agent clients, keys, OAuth grants and sessions. This cannot be undone, so export first if anything should be kept.

| Method | Path | What it does |
| --- | --- | --- |
| `DELETE` | `/v1/admin/users/:id` | Without a body it changes nothing and answers what would go (counts, never content) and the phrase to confirm with. `{"confirm": "delete <name>"}`, with the person's name exactly as listed, starts the deletion and answers `202` |
| `GET` | `/v1/admin/users/:id/deletion` | `none`, `deleting` (with the current step and any failures so far), or `deleted` with the time it finished |

Once confirmed, the person is suspended at once and the memory deletes itself in batches in the background, so a large memory takes several steps. A step that fails is retried with backoff from where it stopped; calling `DELETE` again (or the nightly run) wakes a deletion that stalled. The admin audit log keeps the confirming call and a `WIPE` row when the person is gone; neither holds content. With stem, remove the person from rhizome's organizations in stem first: otherwise the next sync creates a new, empty memory for them. The preview says so when it applies.

### API keys

A client can hold several keys, each with an optional label and expiry date. Keys are stored as SHA-256 hashes; the plain key is returned once. A key is refused as soon as its expiry has passed or it is revoked.

| Method | Path | Body |
| --- | --- | --- |
| `POST` | `/v1/admin/clients` | `userId`, `agent`, `provider`, optional `name`, `grants`, `label`, `expiresAt`. `grants` lists the scopes the client may read and write, by default `{"read":["profile","project:*","agent:self"],"write":["profile","project:*","agent:self"]}` |
| `POST` | `/v1/admin/clients/:id/keys` | optional `label`, `expiresAt` (epoch ms or ISO date) |
| `GET` | `/v1/admin/clients/:id/keys` | – (`approved_at` is empty while a key waits for the person, see [Admins and people](#admins-and-people)) |
| `DELETE` | `/v1/admin/clients/:id/keys/:prefix` | – (prefix = first 10 characters of the key) |

[field](https://github.com/shiftbloom-studio/field) offers the same through a screen, using a D1 binding to `rhizome-control`. Keys made there have no issuer in the explorer and, with `COMPANY` set, wait for the person like any other.

## Tech stack

- TypeScript on [Hono](https://hono.dev), bundled with esbuild. The explorer in `web/` has its own build.
- Cloudflare Workers with Durable Objects (SQLite), D1, R2, Vectorize, Workers AI, static assets, rate limiting and a Cron Trigger
- Node.js 26 for builds and tests, and as a second runtime with `node:sqlite` and any OpenAI-compatible model server, also as a Docker image
- Vitest for tests. `npm run check` runs the typecheck, the explorer build and a dry-run deploy.

## Self-hosting

rhizome runs in two places. Both use the same code, API and MCP server.

| | Cloudflare | Node (your machine, a VPS, a homelab) |
| --- | --- | --- |
| Memory per person | Durable Object with SQLite | SQLite file in `DATA_DIR/memory/` |
| Control plane | D1 | `DATA_DIR/control.sqlite` |
| Raw episodes | R2 | files in `DATA_DIR/episodes/` |
| Semantic index | Vectorize | exact cosine search, `DATA_DIR/vectors.sqlite` |
| Models | Workers AI | any OpenAI-compatible server (Ollama, LM Studio, llama.cpp, vLLM, OpenAI), or Workers AI over REST |
| Nightly reflection | cron trigger | timer in the process |

The Node version uses small stand-ins for the Cloudflare bindings (`src/node/`), so nothing in the memory logic differs. It is meant for one person or a small group: vector search scans every vector of a person, which is quick for tens of thousands of memories.

### Run it without Cloudflare

You need Node 26 or Docker, and a model server for embeddings and extraction. These steps use [Ollama](https://ollama.com).

**With Docker**

```sh
cp .env.example .env          # set LOGIN_EMAIL, LOGIN_PASSWORD, SESSION_SECRET and ADMIN_TOKEN
docker compose up -d
docker compose exec ollama ollama pull bge-m3
docker compose exec ollama ollama pull qwen3:8b
```

**With Node**

```sh
ollama pull bge-m3 && ollama pull qwen3:8b
cp .env.example .env          # same settings as above
npm run setup
npm run local                 # builds the explorer and the server, then starts on http://localhost:8787
```

Open http://localhost:8787 and sign in with `LOGIN_EMAIL` and `LOGIN_PASSWORD`. The first sign-in creates you as a person. To sign in with stem instead, register rhizome in your stem first ([docs/stem.md](docs/stem.md)); stem only takes `https` return addresses on a real hostname, so rhizome then needs its `PUBLIC_URL` behind TLS, also at home (see below), and your memory exists once you are in rhizome's organization in stem. To connect an agent, add `<PUBLIC_URL>/mcp` as an MCP server and approve it (OAuth), or create a client with an API key through the admin API as in step 5 below. Your user id for that is `userId` at `<PUBLIC_URL>/ui/api/me` while you are signed in. To do the background thinking on your own PC instead of the server, set `DREAMERS=only`, leave out the chat model, and point the dreamer program (`rhizome-dreamer`) at `PUBLIC_URL`: it shows a consent page you approve after signing in ([docs/dreamers.md](docs/dreamers.md)).

Things worth knowing:

* **Models.** `EMBEDDING_MODEL` and `EXTRACTION_MODEL` must be models your server serves. `bge-m3` matches the Worker's embeddings. Any chat model that writes JSON reliably works for extraction; smaller ones miss more facts. Records use the same model unless `RECORDS_MODEL` names another. `EXTRACTION=off` stores conversations without extracting notes. `AI_PROVIDER=cloudflare` with `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` uses Workers AI and its default models from Node.
* **No models.** `MODELS=off` starts the server without any AI server or model setting; see "Without any model" above for what still works.
* **Dreamers.** With `DREAMERS=only` the server starts without `EXTRACTION_MODEL` or any other chat model, since a dreamer does that work (see [docs/dreamers.md](docs/dreamers.md)). `EMBEDDING_MODEL` is still required.
* **Reranking** is optional: point `AI_RERANK_URL` at a `/rerank` endpoint (llama.cpp with `--reranking`, vLLM, TEI or Infinity). Without it, recall keeps the fused order of vector and full-text search.
* **Slow models.** One call to a model may take 180 seconds. Without a GPU that can be too short for a long conversation: raise `AI_TIMEOUT_SECONDS`.
* **Reachable from elsewhere.** rhizome listens on `127.0.0.1` unless you set `HOST`. Put a reverse proxy with TLS in front (Caddy, nginx, Traefik) and set `PUBLIC_URL` to its address, because OAuth for Claude and ChatGPT needs an `https` URL they can reach. With `TRUST_PROXY=true` rhizome takes the client address from the last `X-Forwarded-For` entry, the one your proxy added; only set it when the proxy is the only way in.
* **Sign-in.** `AUTH_MODE=password` needs nothing else. With `proxy`, rhizome only believes the email header when the proxy also sends `PROXY_AUTH_SECRET`, or when the connection comes from an address in `PROXY_TRUSTED_IPS` (the TCP peer, never a header). Use the address list for proxies that can't add headers, such as Tailscale Serve. Agents cannot pass the proxy's sign-in: let `/mcp`, `/v1/*`, `/.well-known/*`, `/oauth/token`, `/oauth/register` and `/oauth/revoke` through without it and with their `Authorization` header, and keep `/oauth/authorize` behind it, since that is where you approve a connector. A Cloudflare Tunnel with Access works too: set `AUTH_MODE=access`. `AUTH_MODE=stem` needs a stem that rhizome reaches over HTTPS (plain http only for a stem on localhost); reconcile then runs in the process every 10 minutes, like the Worker's cron trigger.
* **Several people.** `AUTH_MODE=password` is for one person. [docs/examples/team](docs/examples/team) shows two people behind a small sign-in proxy, and [docs/sharing.md](docs/sharing.md) how one opens a project to the other.
* **Backups.** Everything lives in `DATA_DIR`. Stop the server, or use `sqlite3 .backup`, and copy the folder. With Docker, copy it through the container, so the files keep their owner:

  ```sh
  docker compose stop rhizome
  docker compose run --rm --no-deps -T --entrypoint tar rhizome -C /data -cf - . > rhizome-backup.tar
  docker compose start rhizome
  ```

  To restore into an empty volume, before the first start: `docker compose run --rm --no-deps -T --entrypoint tar rhizome -C /data -xf - < rhizome-backup.tar`.
* **Updating.** Make a backup, since an older version cannot undo what a newer one changed in the database. Then `git pull` and run `docker compose up -d --build`, or `npm run setup` and `npm run local` without Docker. The server brings its databases up to date when it starts. New settings are in `.env.example`.

### Run it on Cloudflare

You need a Cloudflare account with Workers Paid and a zone for the hostname.

1. **Create the resources**

   ```sh
   npm install
   npx wrangler d1 create rhizome-control
   npx wrangler r2 bucket create rhizome-episodes
   npx wrangler vectorize create rhizome-memory --dimensions=1024 --metric=cosine
   npx wrangler vectorize create-metadata-index rhizome-memory --propertyName=scope --type=string
   npx wrangler vectorize create-metadata-index rhizome-memory --propertyName=kind --type=string
   # optional, for VECTOR_FILTERS=on (recall in a time window asks Vectorize for those days too)
   npx wrangler vectorize create-metadata-index rhizome-memory --propertyName=day --type=number
   ```

2. **Fill in your settings.** `wrangler.jsonc` is a template with placeholders. Copy `.env.deploy.example` to `.env.deploy` and set your hostname and the D1 database id. For sign-in without stem set `AUTH_MODE` and its settings (`LOGIN_EMAIL`, or `PROXY_AUTH_HEADER`, or `ACCESS_AUD` and `ACCESS_TEAM_DOMAIN`); for stem add `STEM_ISSUER`, `STEM_CLIENT_ID` and optionally `STEM_APP` and `STEM_SERVICE`. The operator details for `/imprint` and `/privacy` are optional; both pages answer 404 without them. `npm run deploy` renders everything into `wrangler.deploy.jsonc`, which is not committed. To deploy from Workers Builds instead, see [Deploy with Workers Builds](#deploy-with-workers-builds).

3. **Deploy**

   ```sh
   npm run setup
   npm run migrate
   npm run deploy
   npx wrangler secret put ADMIN_TOKEN          # any long random string
   npx wrangler secret put SESSION_SECRET       # 32+ random characters
   npx wrangler secret put LOGIN_PASSWORD       # AUTH_MODE=password: 12+ characters
   npx wrangler secret put STEM_CLIENT_SECRET   # AUTH_MODE=stem: from registering rhizome in stem
   ```

4. **Let people in.** With `AUTH_MODE=password`, open your hostname and sign in; the first sign-in creates you. With `proxy` (also set the secret `PROXY_AUTH_SECRET`) or `access`, create each person through the admin API with their email address. With Access, create a Cloudflare Access application for your hostname and a second one with a Bypass policy for `/v1/*`, `/mcp`, `/.well-known/*`, `/oauth/token`, `/oauth/register`, `/oauth/revoke`, `/privacy`, `/datenschutz`, `/imprint`, `/impressum`, `/fonts/*` and `/favicon.svg`, so agents, MCP clients and the legal pages stay reachable; leave `/oauth/authorize` behind Access, since that is where you approve a connector. With stem, register rhizome in stem and create its organization, as [docs/stem.md](docs/stem.md) describes; everyone you add there gets a memory within 10 minutes and signs in at your hostname.

5. **Connect agents.** Approve an MCP client through OAuth (see [MCP](#mcp)), or create a client with an API key. Your user id is `userId` at `/ui/api/me` while you are signed in.

   ```sh
   curl -X POST https://memory.example.com/v1/admin/clients \
     -H "Authorization: Bearer $ADMIN_TOKEN" \
     -d '{"userId":"<your user id>","agent":"claude-code","provider":"anthropic"}'
   ```

   The response contains the client's API key once. Repeat for every agent.

If your zone challenges bots, add a WAF skip rule for requests to your hostname that carry an `Authorization` header, otherwise agents get a challenge page instead of JSON.

### Deploy with Workers Builds

A rhizome Worker can deploy with Workers Builds on every push to `main`, and no API token is stored on GitHub. Connect the repository to the Worker in the Cloudflare dashboard (Settings > Build) and set the names from `.env.deploy.example` as build variables. Use `npm ci && npm ci --prefix web && npm run build:web && npm run config` as the build command and `npx wrangler deploy -c wrangler.deploy.jsonc` as the deploy command. The build picks up Node 26 from `.node-version`.

## Costs

On Node the costs are your machine's. On Cloudflare, measured list prices on Workers AI and Vectorize (November 2026). An idle memory costs only storage, roughly $0.20 a month after a year of heavy use. Active use is dominated by fact extraction, about $0.0006 per short episode with DeepSeek V4.1 Flash, and by the nightly reflection, which only calls GLM 5.3 when notes changed. Filing records costs about 4 neurons per note with Llama 4 Scout (measured on a batch of ten). Details in [docs/m0-spike.md](docs/m0-spike.md). With `DREAMERS=only`, extraction, reflection, records and dreaming no longer call Workers AI; what remains there is embedding what you store and each query, and one rerank call per recall.

## Roadmap

What is being built now, and what comes next: [docs/roadmap.md](docs/roadmap.md).

| Milestone | Scope |
| --- | --- |
| M0 | Spike: model comparison, FTS5 in Durable Objects, Vectorize latency ([results](docs/m0-spike.md)) |
| M1 | Store and find: gateway, MemoryObject with scopes, R2, Vectorize, hybrid recall, API keys |
| **0.2** | **First parts of M4, M6 and M9: extraction with conflict resolution, links, decay, nightly reflection, 3D memory explorer behind Access** |
| **M2** | **Remote MCP server with OAuth for Claude, ChatGPT and other MCP clients; import of CLAUDE.md and Hermes memory files (0.3)** |
| M3 | Evaluation harness (LongMemEval, LOCOMO, own data) in CI. LongMemEval runs from the [`bench` branch](https://github.com/shiftbloom-studio/rhizome/tree/bench/bench) |
| M4 | Fact extraction and update resolver (add, update, invalidate) via Queues |
| M5 | Bi-temporal knowledge graph, entity resolution, as-of queries |
| M6 | Reflection and dreaming: profile distillation, decay, communities, block rewriting |
| M7 | Retrieval v2: query planning, deep mode, feedback |
| M8 | Procedural memory (skills) and a Hermes memory provider plugin |
| M9 | Memory explorer UI and a memory proxy for any OpenAI- or Anthropic-compatible client |
| M10 | Hosted version and control plane |

## Contributing

Issues and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md).

## Security

Please don't report vulnerabilities in public issues. Use GitHub's private vulnerability reporting on this repository or email [safety@shiftbloom.studio](mailto:safety@shiftbloom.studio). [SECURITY.md](SECURITY.md) has the details.

## License

Copyright © 2026 shiftbloom studio and contributors.

rhizome is free software under the [MIT License](LICENSE). Keep the copyright and license notice with the software.

---

rhizome is part of [shiftbloom studio](https://shiftbloom.studio), an open studio from Hamburg. All of our apps are open source at [github.com/shiftbloom-studio](https://github.com/shiftbloom-studio).
