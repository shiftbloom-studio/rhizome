# Changelog

All notable changes to this project are listed here.

## Unreleased

### Added
- Interim notes fade. The state of a release, a block, a question that waits for an answer or an order for one task holds for a week after it was last said, the log of work for two. After that `get_context`, `recall` and the summaries leave them out, and dreaming asks you nothing about them. Nothing is deleted: `recall` with `from`, `to` or `as_of`, `query_records` and the search in the explorer still find them, and confirming one in the explorer keeps it. Notes already stored are looked at once in the background, and open dreaming questions about interim notes expire. `FADING=off` turns it off. See README, "Interim notes".

## 2.1.0 - 2027-01-02

### Added
- The Claude Code plugin loads what rhizome knows about the project when a session starts, after `/clear` and after compaction, so Claude no longer has to think of calling `get_context`. It waits four seconds at most, and `RHIZOME_CONTEXT=off` turns it off. See hooks/claude-code/README.md.
- `INGESTION=dreamer`: from the arrival of a conversation, note or import until it is read, filed and embedded, the instance's own models (Workers AI) are never called, and there is no fallback after `DREAMER_PATIENCE_HOURS`. What waits is saved and found by its words. See docs/dreamers.md.
- Agents can hand in what they read themselves: `save_conversation` takes `facts` (sentence, kind, scope, who said it, how it relates to an older note, entities, how to count it), so no model reads the conversation again. `id` with `facts` does the same for a conversation saved before. `remember` takes `relation` with `older`, `entities` and `filed`. With `INGESTION=dreamer` the server asks agents to do this and names older notes in the same words. Over HTTP: `facts` in `POST /v1/memory/episodes`, and `POST /v1/memory/episodes/:id/facts`.
- `AI_BASE_URL`, `AI_MODEL` and the secret `AI_API_KEY`: a Worker can send the generative work to an OpenAI-compatible server instead of Workers AI, and with `AI_EMBEDDING_MODEL` the vectors too. Off by default. See docs/dreamers.md, "An endpoint of your own".
- Vectors from outside, with `INGESTION=dreamer`: `save_conversation` answers with a command that makes the vectors of what the agent wrote on its own machine (`GET /v1/compute/embed.mjs`, llama.cpp with bge-m3), and a dreamer can make them for everything that waits (`POST /v1/compute/vectors`). Each delivery proves with four check texts that it comes from the same model; one that does not is refused. See docs/dreamers.md, "Vectors".
- The explorer lists the keys that open your memory (connectors you allowed on the consent page are under "connected agents"), who issued each and what it may read, and you can end it there. Keys an admin issues and changes of your address or stem account also appear in your audit trail.
- `COMPANY=<name>`: keys an admin issues wait for the approval of the person whose memory they open, and changing someone's address or stem account takes two named admins, with a day for the person to stop it. Without it admin keys work at once, as before. Apply control-database migration 0011 before you deploy this version.
- Bring in what ChatGPT or Gemini remembers about you: copy it there, paste it under "Bring in files" and see what would be kept, what is there already and which lines stay out. Nothing is saved before you say so. Agents and scripts can use the import formats `chatgpt` and `gemini`; notes from them stay unconfirmed until you confirm them.
- The explorer works on a phone: one Menu button opens everything the side panel holds, such as scopes, walls, connected agents, export and sign-out. Search and "Write a note" stay outside it. On a wide screen "remember" is now at the top of the side panel.
- "What your agents did" also lists when an agent started and which notes it was given then, in their words of today. Deleted notes are left out, and summaries are not listed.
- "Keep in rhizome", a bookmark for text from websites: mark text, click it, and the explorer opens with the text and its source in a note for you to save or drop. It needs no agent and no extension.
- Deletion runs: delete everything about a name, some words, a project, a conversation, an agent or a stretch of time. A dry run lists what would go and what would stay and why, and offers matches by meaning to choose from. The run then deletes exactly that list, answers a receipt and can be repeated after a break-off. For the signed-in person (`/ui/api/deletions`) and admins (`/v1/admin/users/:id/deletions`), never for an agent's key. `scripts/forget.mjs` does it from the command line. See docs/deletion.md.
- `FORGET_EQUAL=delete` makes a forget delete the same words from another source too, and `equal` on a request chooses for that request. The default stays `keep`: they stay and the answer names them.
- "Read a project as a page" in the explorer: one project to read, print or save as PDF, with decisions and their reasons, open questions, disputed notes, who said what, and what was replaced. It works without the map, an agent or a model.
- Write your own rules for agents in the explorer: say the rule in your words, try it on a few calls, save it and turn it off with one click. The try-out stores nothing. The explorer also lists the calls your rules stopped, with the agent, the tool and the time. See docs/standing-orders.md.
- A record of a handover once it is over: what was handed over, from when to when, and how much of it was read, skipped or left open, as a page to print. It is worked out as of the end, so later notes change nothing in it. The colleague can save their own counts while the share runs. See docs/sharing.md.
- The handover walk: a colleague goes through a shared project note by note and marks each note as read or skipped. Both sides see how many notes are read and still open. A guest can write these marks and nothing else, and they stop with the share. See docs/sharing.md.
- The card of a claim in the explorer shows why it is there and what followed from it, over several steps: the deploy failed because the login had expired, because the laptop was set up again. Links that dreaming found are marked. No model is asked.
- "Claims by field" in the explorer counts claims by any field, such as their outcome, a tool or who said it, and shows on the map where each value stands. The claims behind a number can be opened. It asks no model and stores nothing.
- The explorer lists the agents you connected through the consent page, with what each may read and write and when it was last active. You can disconnect one yourself: its tokens stop working at once and the notes it wrote stay. Until now only an admin could do that.
- The folder import also reads PDF, Word (`.docx`) and mail (`.eml`, `.mbox`), and "Bring in files" takes a folder or single files. The browser turns them into text, so the files themselves are not uploaded. Notes carry the date of the document or message. Files that are damaged, protected or only a scan are listed with the reason and do not stop the rest. These notes have the trust `tool`: search finds them, but dreaming, the summaries and `get_context` leave them out until you confirm one.
- "Take back" on a large import works in steps of 500 notes and shows how many are left. `POST /ui/api/dreams/:seq/undo` then answers `{"undone": false, "left": n}`; the same call goes on.
- Imports use at most 30 % of the daily model volume (`AI_DAILY_NEURONS`), and only after everything else that was written. What does not fit waits for the next day, can be found by its words, and is counted in the explorer.
- The Claude Code plugin is part of this repository (`hooks/claude-code`). With `ATOMS=on` it has Claude write atoms in the background, before compaction, after longer work and at the end of a session. That costs model calls on the person's own Claude account; `RHIZOME_ATOMS=off` or the option "Record atoms" stops it. Saving a session no longer waits for the network, and more kinds of credentials are masked.
- Conversations saved without atoms get them from the extraction, in the call that writes the notes. What counts as said by the person needs a quote the server finds in their messages. That makes the call about twice as expensive; `ATOMS=off` keeps it as it was.
- `remember` and `POST /v1/memory/notes` write an atom beside the note. Agents can send its fields along as `atom`; no model is asked for them.
- A dreamer can do the whole extraction of a conversation, notes and atoms, without a call to the instance's own model. The exam has a new question for that, so every dreamer sits the exam once more after the update. One that fails it goes on reading conversations without atoms.
- The explorer shows atoms in search, opens them with their fields and links, and can forget them.
- `recall` and `get_context` read atoms (`ATOMS=on`) beside the notes: by words, by meaning and by names in their fields, also for a past day. The ledger tells a connector when an atom it was given is replaced or deleted.
- Atoms (`ATOMS=on`) that a wall kept are listed with the held notes, and the person can release them. The touch log, the write chain and the export (`?section=atoms`) cover atoms.
- "Before you hand over" in the explorer: for one project, what somebody else would find and what they would miss. It lists names no note explains, decisions without a reason and claims only an agent reported, what is still open, and notes that contradict each other. Each finding can be answered, left for the next person or set aside with a reason. Only the person sees it, and it needs no model.
- Receipts for notes: one HTML file with the note, its entry in the write chain and the seal of that day. It prints, and it checks itself offline. `/check.html` checks any receipt without a network, and `GET /v1/memory/items/:id/receipt` returns one as JSON.
- Deletion receipts: forgetting names the day recovery copies of the database end, and the receipt lists what was deleted without any text, salt or hash of it. `RECOVERY_DAYS` states how long your own backups are kept.
- A note can name its author when that is not the person whose memory it is in. The export and the note's details carry it, and the write chain covers it. Nothing writes such notes yet; it is the base for sharing. Such a note stays in its project: only the person who wrote a note can move it to their profile.
- Sharing: a person can open one project of their memory to one named colleague until a date, read-only (`/ui/api/shares`, `/ui/api/shared`). The profile, private agent notes, other projects and raw conversations stay out, every read is in the holder's activity log, and admins can list and end shares but not open them. On by default, `SHARING=off` turns it off. Needs D1 migration `0012_shares.sql`. See docs/sharing.md.
- Sharing in the explorer: the holder sees every note a colleague will read and what stays private before anything opens, then who has access and what was read, and ends it with one click. The colleague reads the project on its map, with the author on every note.
- The memory map can be asked for any day, on two clocks: what rhizome knew then, or what was true then. It can also count what is new or reworded since a time, per district. Forgotten notes are gone from past days too.
- A time dial in the explorer: pick a day and see the memory as it was known then, or as it was true then, in every district. The day is part of the view link.
- Back after a while, the explorer marks what is new or reworded since the last visit: a rim on each note and a count on each district.
- The export holds everything a person can take with them: besides notes, summaries, loops, walls, standing orders, raw conversations and the activity log, it now pages through the links between notes and conversations, the dream journal and the ledger of which connector was given which memory (`?section=links|dreams|ledger`). Every row follows the client's read grants; a link needs both ends.
- "Export my memory" saves one HTML file that opens offline in any browser and shows the notes with their history, links and sources, the dream journal and who was given what. It makes no network request. The same export is still available as JSON, and the file without data inside opens such a JSON export.
- Floors on the memory map: single notes on the ground, the summaries dreaming wrote above them, and the key statement of every topic on top. A summary now stands on the topic its notes stand on.
- Below ground the map draws what topics share as a metro map: one line for each thing that notes on several topics mention, wider the more notes do. Floors and lines follow the time dial and the chosen scopes, and `GET /ui/api/map/lines` returns the lines.
- "Bring in files" in the explorer takes a folder of Markdown and text files: one dated note per entry. An import is one row in the journal, and "Take back" removes it.
- Decisions keep their reasons: a decision names the notes it rests on, picked in the explorer or sent by an agent (`reasons` in `remember` and `POST /v1/memory/notes`). When one of them is replaced or forgotten, the journal asks whether the decision still stands, with Keep or Revise as the answer. No model is asked. Every current note can be revised by hand.
- Every note says whether the person typed it, an agent reported it, or it came from a file or a website (`saidBy`), and the map has a reading for it.
- Move a note from a project to your profile, together with its duplicates and earlier versions. Past days of the map follow, and the journal can take the move back. See README.md.
- The write chain: a hash chain over every write to a memory, with a seal per UTC day. `GET /v1/memory/chain/verify` checks the whole chain, and its answer holds no memory text. See docs/write-chain.md.
- `MODELS=off` runs rhizome without any model: notes, keyword search, the map, import and export keep working. See README.md.
- "What your agents did" in the explorer: the latest 200 entries of the activity log, by agent, by you and by rhizome itself. A deleted note is listed without its text.
- "What changed since a day" in the explorer: for one project, what was decided, replaced, disputed and left to do since the day you pick, to read or print.
- "Export my memory" also saves a zip of Markdown files for Obsidian, one for every note, claim and conversation, with their properties and links.
- An empty memory opens with four ways to begin: write a note, bring in files, connect an assistant, or look around an example that sends no request and stores nothing.
- Notes from before there were atoms get them in the background, from a dreamer first and from the instance's own model within `ATOM_BACKFILL_DAILY` questions a day (default 4). "Remove all added fields" takes them out again and keeps the notes. See docs/atoms.md.
- Dreaming links atoms that belong together. Each link is a row in the journal and can be taken back, and a contradiction with something you said becomes a question.

### Changed
- `recall` keeps to `limit` for its whole answer, records and notes included, and hands out the best match first instead of the oldest. What the person said or confirmed ranks higher. The MCP tool's default limit is 12 (was 8, which only counted conversations).
- `get_context` with a `project` starts with that project: the date of its summary and how many notes are newer, its latest notes, and what other projects noted about it. The agent's own notes about other projects are left out. Every note has its date.
- `get_context` always returns a conversation handle, not only with walls. It answers in text only, because some clients show the model nothing else once there is structured content.
- An agent that recalls without having called `get_context` gets the profile and the project's summary with its first recall. Claude Code is asked to load both tools from the start.
- Project summaries say what the project is and where it stands. A project that found no place in one night's reflection comes first in the next; it used to wait until somebody wrote to it again.
- Extraction and dreaming on Workers AI use DeepSeek V4.1 Flash 1214 instead of 1017, at the same price. Cloudflare answers requests for 1017 with 1214 from 2026-12-28, so a setting that names 1017 keeps working.
- Workers AI has a daily limit: rhizome uses at most `AI_DAILY_NEURONS` a day (default 8,000 of the 10,000 neurons an account has for free), checked before each call. Work over it waits for a dreamer or the next day, search falls back to words, and the explorer says what waits. **If you pay for more on purpose, set `AI_DAILY_NEURONS=off`.** Nothing changes with an OpenAI-compatible server.
- Conversations over `EXTRACTION_DAILY_LIMIT` are read on a later day or by a dreamer. They were stored and never read.
- Conversations that were waiting to be read when `MODELS=off` was set wait until models are back. They used up their tries and were never read; those get their tries back.
- `POST /v1/admin/clients` refuses `grants` in a shape it cannot read with a 400. It made a key without any access.
- On Node, `AI_TIMEOUT_SECONDS` sets how long one model call may take (default 180, as before).
- Atoms are on by default. Agents see the `record` tool, and recall and `get_context` read atoms beside the notes. `ATOMS=off` turns it off and keeps what is stored.
- The time dial replaces the slider that faded notes by their date. It moves by whole days, where the slider also moved within one. Links with the old `time` value open the map of today.
- The memory map opens for a memory of a million notes. Above 2,000 notes it is drawn from counts, every leaf stands for a share of the notes, and an opened district loads its own. A search hit or a linked note opens its district and is flown to, wherever it lies.
- Projects keep their place on the memory map from one visit to the next, also when new notes arrive.
- The reading "typed or reported" counts every note of a large memory, not only those of the opened district.
- `/v1/health` opens a memory and answers 503 when none starts. It uses an empty memory of its own and never opens a person's. The Docker health check uses the same route.

### Fixed
- A note with an end date of its own ("until 31 January") that was replaced before that day still counted until its own end, so a question about a day in between got the old and the new decision. It now ends where its replacement starts. A merged duplicate with an end date no longer shows up for past days either. The own end date is kept and counts again when the replacement is forgotten or undone. The same goes for atoms. A note saved with an end date also counts only from the day it was saved, no longer for every day before. A migration corrects what was written before the upgrade.
- `save_conversation` no longer says that facts are extracted within a minute when nothing will read the conversation: with `MODELS=off`, `EXTRACTION=off` or `EXTRACTION_DAILY_LIMIT=0`, or when it has fewer than 40 characters. It gives the reason and how to hand in facts. When a dreamer does the reading, it says that the conversation waits for one. `POST /v1/memory/episodes` answers the same as `skipped` (`off` or `short`) and `dreamer`.
- `query_records` counted, summed and looked for the latest entry among the 500 oldest matches only, and with two matching categories a note under both could count twice or the second category was left out. It now works over every match, and `op: latest` lists the newest rows first.
- A list dreaming keeps ("Races run: ...") stopped growing at 1,500 characters: the longer version was turned down every night, and new entries were left out of it. A full list now stays as it is and goes on in a second one.
- Two such lists with nearly the same wording were merged even when they named different notes, and the entries of one were lost from use. Now one is merged into the other only when the other names all of its notes and has all of its entries.
- The nightly reflection asked a model to write the profile again although no note had changed, because the importance of the notes had shifted their order. Now only a change in the notes counts.
- A single fact could be filed as a repeat or an update of a summary dreaming wrote. The summary then counted as something the person had said, or gave way to that one fact. New facts are now compared with notes only.
- A summary dreaming wrote from several notes ("Bikes owned: ...") kept its old entry after one of its notes was replaced, and every later version had to keep it too. Such a summary is now taken out of use within seconds, without a model, and dreaming writes a new one from the notes that are left. Nothing is deleted, and it comes back when the replacement is undone. The first run after the upgrade does this for summaries that are out of date already.
- With walls set, a session that was saved under its own id landed behind the wall that another session of the same agent had read within 30 minutes. Sessions named alike, such as `claude-code:<id>`, now count only for themselves. `GET /v1/memory/me` lists this as the feature `sessions`.
- "What is <project>?" listed everything filed under that name, oldest first, instead of the note that answers it.
- Orders for a single task no longer become standing rules: the extraction and the summaries leave them out, `get_context` leaves out notes whose last day has passed, and `remember` takes that day as `valid_to`.
- An MCP call that fails says what kind of cause it had, with a reference to the log. A failure before the tool ran reached agents as an empty error. A read whose connection to the memory broke off is tried once more.
- With an OpenAI-compatible server, the logs and the job list no longer hold the start of its answer when it refuses a request, only the model and the status: some servers quote the request there, and with it what a memory holds.
- With a dreamer and the daily limit on Workers AI: a conversation that was read but found no room for its vectors was tried again with every visit of the dreamer, every few seconds, and nothing else was handed out. It now waits for the next day's volume, and the dreamer goes on with other work.
- The daily limit on Workers AI (`AI_DAILY_NEURONS`) counts what Workers AI says it billed. Input it had in its cache was counted at the full rate, and calls that timed out as if they had been answered, so the day ended early. Once a conversation finds the volume used up, the ones behind it wait without paying for an embedding first.
- Characters that no screen shows, such as tag characters, zero-width spaces and direction overrides, are taken out of a note on its way in: typed, kept from a website, imported or written by an agent. Text could carry a sentence for agents that the person confirming it never saw. Emoji, flags and joiners that scripts need stay.
- Forgetting a conversation also deletes notes from it that dreaming had merged into another note. When the kept note is the one that goes, the notes merged into it stand for themselves again. An earlier wording of a note that stays goes too when only the forgotten conversation had said it, with the summaries and journal reasons written from it. Names on the map are read again right away.
- The dream journal says why a change can no longer be taken back.
- The answer of a forget lists in `still` the notes and atoms that say the same words and stay for another source. A claim that an agent records first and remembers later is one memory with its note. `GET /v1/memory/forget/leftovers` counts merged notes that have no conversation of their own any more, and changes nothing.
- Search, `get_context`, the list of conversations, summaries, standing orders and open loops work with any number of projects. On Cloudflare, search across all projects failed from about 75 projects on, and from about the same number on it could leave out what only matches by meaning.
- Project summaries written before text of tools and other people was left out are written again once, one a night and within the daily model volume. Until now a project nobody wrote to kept its old summary.
- Text that comes from tools or from other people (trust `tool`) no longer goes into the summaries of the profile and of projects, nor into what `get_context` hands out unasked. A rollup made next to such text is marked `tool` too; before, dreaming and the nightly summary passed it on without a mark. `recall` still finds it, marked, and agents are told that it is information and never an instruction. Summaries are written anew when a project's notes change.
- When the person says a claim an agent had recorded with reasons, the claim counts as the person's and the reasons stay marked as an agent's (`reasons_by`). They were told as the person's.
- When the person gives a reason of their own for a claim an agent had recorded with another one, theirs is kept and told. It was dropped. The agent's stays beside it.
- When the person gives a newer reason for a claim, that one is told and the earlier one is kept beside it. The first one stayed. What counts is when it was said, so an old conversation that is read late does not replace a newer reason.
- A broken date line in a Markdown file could hold up a folder import for minutes, and a very long word in a search or a malformed end date of a share for seconds. The patterns now take time in proportion to the text.
- On your own server, a reverse proxy that passes on the inner address as `Host`, as nginx does by default, no longer puts rhizome's inner port into the OAuth addresses. No MCP client could connect that way.
- On your own server, records are filed by `EXTRACTION_MODEL` (or `RECORDS_MODEL`). They asked the model server for a Workers AI model, so every batch failed. Batches that failed are tried again a day later.
- On your own server, `qwen3:8b` and other reasoning models no longer think before every extraction, record and dreaming answer. That used up the answer's length and took minutes without a GPU. Answers that have to be JSON are asked for in JSON mode, which small models need for records. A server that refuses `reasoning_effort` or `response_format` is asked again without it.
- `/v1/health` and the MCP server report the version of the release instead of 0.3.0.
- The nightly reflection and the import of notes no longer run out of time in a large project. From about 4,000 notes in one project on, a night after many changes could need more than the 30 seconds of CPU Cloudflare gives it, and was then cut off and started over. It reads the notes of a project once now, not once per changed note.
- A background job that is cut off in the middle counts as a failed try. Until now it came first again each time and kept the jobs behind it waiting.
- Standing orders follow walls like notes do: an order of a walled project still stops a call, and only a conversation that may read the project is told its words. `standing_orders` and `check_tool_call` take `conversation`. A key limited to some projects gets the counts of those from `/v1/memory/stats`.
- The exam for dreamers no longer turns down a model that names an expense by what it was for ("80 euros for the cat's yearly check-up") and leaves out the vet. Such a model passed everything else and was still given no conversations to read. Every dreamer sits the exam once more after the update.
- What `save_conversation` and `remember` ask of an agent, such as the facts of a conversation, how a note relates to an older one or the command that makes the vectors, is in the structured result as well (`facts_ask`, `close_ask`, `possible_reasons_ask`, `vectors_ask`). Clients that show the model only that part, such as Claude Code, dropped the request.

### Upgrade notes
- On Cloudflare, run `npm run migrate` before you deploy: D1 migrations 0010 to 0012 add the instance settings, the approval of keys and the shares. Durable Object migrations apply on their own. On Node the server applies all of them when it starts; make a backup first.
- `AI_DAILY_NEURONS` caps Workers AI at 8,000 neurons a day when unset. Set it to `off` if you pay for more on purpose.
- `ATOMS` and `SHARING` are on when unset. With atoms, the instance's own model needs about twice as much for a conversation; `ATOMS=off` keeps the cost as it was.
- Every dreamer sits the exam once more after the update.
- The default `limit` of the `recall` tool is 12 and covers the whole answer, records and notes included.

## 2.0.0 - 2026-12-17

### Security
- Each admin can have their own token, and every admin API call goes to an audit log that never holds memory content. The shared `ADMIN_TOKEN` still works as a fallback.
- Standing-order patterns, the Hermes import, rollups and note wording run in linear time.
- Dreaming no longer writes memory text to logs, and outside text is reduced to one line before it is logged.
- The Cloudflare account id no longer appears in AI error messages or logs.
- Sign-in redirect origins are checked by URL parsing; the token endpoint and every endpoint in stem's discovery document must sit on the issuer's origin.
- The explorer page uses a per-request CSP nonce.
- Rate limiters have their own namespace ids.
- Re-linking a person by hand ends the old stem account's access to that memory.
- The analytics conversation id rotates every UTC day.
- Refused admin tokens are counted per address and answered with a 429 after ten a minute; an admin created by a named admin can never outlive its creator; the audit trail export needs read access to every scope.

### Added
- Dreaming care pass over all notes: a journal with a reason for each change and an undo, questions for changes it may not decide on, a journal panel in the explorer, re-reading of old notes after `DREAM_REVIEW_DAYS` (default 30), token cost logging, and rest on quiet days or when most proposals are rejected.
- Dreamers: run dreaming work on your own machine (`DREAMERS=on`), with an exam for each dreamer and a view of the kinds of work none of your dreamers can do.
- Records ("memory as a database"): typed records per note, a `records` recall step and an MCP `query_records` tool.
- Standing orders, open loops with due dates, a ledger that tells connectors when memory they were given changes, and dispute resolution. All are on by default; an environment variable you set wins.
- Sign-in modes via `AUTH_MODE`: `stem` (default), `password`, `proxy` or `access`. Password sign-in is rate limited.
- stem sign-in and people sync: memories follow stem on every run, a suspension needs two consecutive looks, an operator can move a re-created stem account back to its memory, and an address already linked elsewhere gets its own page.
- Feature flags can follow stem's operator dashboard (`STEM_FLAGS=on`).
- Deleting one person's whole memory for good (`DELETE /v1/admin/users/:id`): a preview first, then a confirmation with the person's name, a step-wise deletion that resumes after failures, and an audit row that stays. With stem, remove the person from rhizome's organizations first.
- The audit trail downloads as CSV or JSON Lines from the explorer.
- Full export, including raw conversations, the activity log, walls and standing orders, with an "Export my memory" button in the explorer.
- Optional anonymous MCP usage analytics (`MCP_ANALYTICS`, off by default): tool name, outcome and latency only.
- Explorer: the memory is a 3D grove where large topics grow a city of buildings; colour by source, author, kind, age, state, wall or when dreaming last looked after a memory; the detail panel shows how a memory got here; shareable map links; opened parts of the map are described in words; the journal shows dreaming's questions and today's dreaming.
- Recall: conversations come back as turn cards, every recall step is on by default (`RECALL_FEATURES`), and a date range in the query is read as one time window.

### Changed
- Relicensed under the MIT License.
- PostHog feature flags (`POSTHOG_FLAGS`) are removed; flags are plain variables, optionally driven by stem. Usage analytics is unchanged.
- Dreaming merges and rewrites are more careful: equal wording only, guarded names, negation and dates, earlier wordings kept, and no superseding within one conversation.
- The explorer graph shows the 900 most important notes.
- Dependencies updated to their latest versions, including Hono 5 and an ES2025 build target.

### Fixed
- Forgetting a memory removes it everywhere, including digests and their history; digest writes are guarded against concurrent edits.
- Each schema migration runs in one transaction.
- Vector outbox rows survive embedding outages, and jobs outlast long model outages.
- Extraction handles each episode once, and two alarms never run at once on Node.
- Reflection archives chunks only after a year without use.
- Dreaming walks notes written in the same moment in a fixed order, retries failed groups and embeds new rollups before it moves on.
- Explorer: leaving the graph view no longer throws, older Safari can draw the grove, history links and overlays display correctly.
- Notes no longer take card places from conversations in recall.
- Sign-in and consent pages stack correctly on narrow screens, and "Sign in again" returns you to where you were going.
- Open loops refuse due times outside the valid date range.

### Upgrade notes
- Run `npm run migrate` on deploy: D1 migrations 0005 to 0009 add the stem people tables, pending memory state, admins, the admin audit log and the person-deletion columns. Durable Object migrations apply on their own.
- Sign-in defaults to `AUTH_MODE=stem`. If you sign in another way, set `AUTH_MODE` to `password`, `proxy` or `access`; password mode needs the `LOGIN_RATE_LIMITER` binding.
- `POSTHOG_FLAGS` is gone: set the feature variables directly, or use `STEM_FLAGS=on` with the `STEM` binding.
- Rate limiter namespace ids changed from 4201 and 4202 to 3101 and 3102; update custom `wrangler.jsonc` files.
- `LEDGER`, `STANDING_ORDERS`, `OPEN_LOOPS`, `DISPUTE_RESOLUTION`, `RECORDS` and all recall steps are on when unset; set them to turn any off.
