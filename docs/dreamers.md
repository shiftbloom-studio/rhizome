<!-- SPDX-License-Identifier: MIT -->
# Dreamers

rhizome does two kinds of model work. Recall needs embeddings and a reranker inside
the request, so those stay on the instance. Everything else happens in the
background: turning conversations into notes, filing notes as records, settling
disputes, tagging entities, writing the profile and project digests, and dreaming.
None of that has to be fast, and none of it has to run where rhizome runs.

A dreamer is a small program on your own machine that does this background work
with a local model. It connects to your rhizome, is handed one prompt after the
other, and sends back what its model answered.

What a dreamer answers is written into your memory. Its answers become notes,
records, the profile and project digests that every agent loads, and the merges
and replacements of a dream pass. rhizome checks each answer with the same guards
it uses for its own models, and those guards check shape and consistency, not
truth. So a dreamer, and whoever holds its key, can put text into your memory in
the same way a model on the instance can. Connect only a program and a model you
trust with that. What a dreamer's answer wrote names the dreamer's model: in the
`model` field of the notes and records, and in the activity log.

This page describes the server side. The dreamer program itself lives in its own
repository (`rhizome-dreamer`); anything that speaks the protocol below works.

## Words

- A **thought** is one model call the memory wants done: a system prompt, a user
  prompt and a token limit.
- An **exchange** is the one API call of the protocol. The dreamer hands in the
  thoughts it finished and takes new ones.

## Modes

On Cloudflare, set `DREAMERS` as a build variable (or in `.env.deploy`): `npm run config` writes it into the Worker's variables. On Node, set it in `.env`.

| `DREAMERS` | What happens |
| --- | --- |
| unset or `off` | The default. There is no dreamer API (its routes answer 404) and every job calls the instance's own model, as before. |
| `on` | Dreamers are welcome. For a person who has a dreamer, background jobs wait for it. A thought that has waited longer than `DREAMER_PATIENCE_HOURS` (default 24) is answered by the instance's own model instead. A person without a dreamer is served by the instance's own model. |
| `only` | Dreamers do all the generative work, and the instance's chat models are never called. Work waits until a dreamer connects, however long that takes. |

A person has a dreamer from its first exchange that names a model until it has
stayed away for 30 days. A dreamer that names no model (one that signs in before
it has fetched a model) can do no work and does not count: nothing waits for
it, and it is not listed among the person's dreamers. With `on`, a kind of work waits only if one of the person's dreamers passed
the exam for it, or is sitting the exam right now; the rest goes to the
instance's own model. A dreamer whose exam is still open counts only while it
was seen in the last 30 minutes (two lease times: a dreamer at work calls at
least once per lease). One that left in the middle of its exam does not make the
person's jobs wait.

### What comes in only through a dreamer

`INGESTION=dreamer` keeps the instance's own models away from everything on its way
in, whatever `DREAMERS` says (unset or `off` then counts as `on`):

| Step | Without a dreamer |
| --- | --- |
| Reading a conversation, comparing its facts with memory, writing them | Done by the agent that saves it, if it sends its facts. Otherwise the conversation waits. No patience runs out, and the own model never takes over. |
| Filing notes as records (unless the agent did), giving older notes the fields of atoms | Waits. |
| Tagging saved and imported notes with the names they mention | Waits. The nightly run leaves it out and does the rest. |
| Vectors of conversations, notes, imports, claims and record labels | Made by the agent that saves, if it has a shell (see Vectors). Otherwise they wait. |

The agent that brings something in is the first to do this work, since it knows the
conversation. `save_conversation` takes the finished `facts`: each a sentence with its
scope, who said it, how it relates to an older note, the names it mentions and how to
count it. `remember` takes the same beside its sentence. rhizome checks every field and
stores them; nothing is left to read. The rules are those for a model's facts: a guess
never replaces what the person said, a replaced note stays as history, and an agent
only changes notes it may read and write in the scope it writes to. A
conversation saved without facts is answered with the request to send them (`id` and
`facts`). What no agent reads waits for a dreamer.

What waits is stored and found by its words, costs no try and is read once.
The explorer says how much waits. A conversation a dreamer cannot answer usably
after three tries waits for another model (see below).

Notes are stored before they have a vector. Until then a new fact is compared with
them by the words they share, and what is close is asked of the dreamer; once the
vectors are there, dreaming compares them by meaning.

These stay as they are: the vector of a search query and the reranking of what it
found, because the agent waits for them, and dreaming, the nightly summaries and
settling contradictions, which work on what is stored and follow `DREAMERS`.

To go back, unset `INGESTION`. What waits is then done as `DREAMERS` says.

### An endpoint of your own

A Worker can hand the generative work to an OpenAI-compatible server (vLLM, llama.cpp, LM
Studio, a hosted provider) instead of Workers AI. Set as build variables:

| Variable | |
| --- | --- |
| `AI_BASE_URL` | The https address with `/v1`, as the server answers it itself: redirects are not followed. Empty, the default: Workers AI. |
| `AI_MODEL` | Its chat model. `EXTRACTION_MODEL`, `REFLECTION_MODEL`, `RECORDS_MODEL` and `DREAM_MODEL` go before it for their work. |
| `AI_EMBEDDING_MODEL` | bge-m3 under the name it has there, if that server is to make the vectors too, those of search queries included. rhizome compares it with the index's model before the first use and refuses another one. |

To switch it on:

1. If the server wants a key, store it as a secret: `npx wrangler secret put AI_API_KEY`.
2. Set `AI_BASE_URL` and `AI_MODEL` as build variables (Workers Builds: Settings > Build >
   Variables) or in `.env.deploy`.
3. Deploy.

Nothing else has to change: `DREAMERS` and `INGESTION` can stay as they are. To switch it
off, empty the variables and deploy again. Then `DREAMERS` holds as it is set: `only` keeps
background work waiting for a dreamer, `on` or `off` lets Workers AI do it.

What it does:

- Every chat call then goes there, and never back to Workers AI. When the server fails, a job is
  tried again for about 44 hours, and after that the explorer counts it as failed.
- It works beside a dreamer. For a person with a dreamer that can do the work, the dreamer
  comes first, and the endpoint does what waited longer than `DREAMER_PATIENCE_HOURS` (with
  an endpoint the default is 1, `0` means at once). Without a dreamer the endpoint does
  everything. `DREAMERS=only` keeps work from Workers AI, not from the endpoint.
- With `INGESTION=dreamer` the endpoint counts as outside, like a dreamer: it reads what no
  agent or dreamer has read. An agent has 15 minutes to hand in the facts of a conversation
  first. Vectors still come from agents and dreamers, unless `AI_EMBEDDING_MODEL` is set.
- Reranking stays on Workers AI, and so do the vectors of search queries without
  `AI_EMBEDDING_MODEL`. With it, a search waits 5 seconds for its vector and then goes on
  with the words alone.
- `AI_DAILY_NEURONS` does not count these calls. What limits them are
  `EXTRACTION_DAILY_LIMIT` and `DREAM_DAILY_LIMIT`; set a budget at the provider as well.

The server is sent what the work needs: conversations, notes and summaries. Choose one you
trust with that. The privacy page names its host. When it refuses a request, the logs and
the job list say the model and the status only, because the answer may quote what was sent;
the reason is in the server's own log.

On Node these variables name the server for every call, see `.env.example`.

### Vectors

New vectors land in one index with those the instance made, and are compared with the
vectors it makes of search queries. So they have to come from the same model, used the
same way: bge-m3, the vector of its first token, no prefix, texts in full length (cut at
8,000 characters). With another `EMBEDDING_MODEL` the instance cannot check them and
answers 404 `vectors_off`.

`save_conversation` with `facts` answers with a command for the agent's shell. It fetches
`GET /v1/compute/embed.mjs` from the instance, a script without packages (Node.js 22 or
newer, curl, tar). The script downloads a pinned build of llama.cpp and bge-m3 (660 MB,
once), checks both against the checksums it carries, runs them on `127.0.0.1` and sends
back vectors. `RHIZOME_EMBED_URL`, `RHIZOME_EMBED_MODEL` and `RHIZOME_EMBED_KEY` make it use an
OpenAI-compatible server instead. The command holds a ticket: good for one hour, for what
this connection wrote in the last 24 hours and may read, and for nothing but vectors. Of
walled projects it covers only those behind the wall the conversation was saved in; a
dreamer does the others. The instance keeps only its hash.

`POST /v1/compute/vectors` takes vectors and hands out the next texts. The bearer is a
dreamer's key (every text), a ticket, or the key of an agent (what it wrote in the last
24 hours, without walled projects).

```json
{ "vectors": [{ "id": "i:…", "vector": "<base64>" }], "checks": ["<base64>", "…"], "want": 32 }
```

- `vectors`: at most 32, each 1,024 32-bit floats, little-endian, in base64. Send back the
  `id` of the text as it came.
- `checks`: the vectors of the check texts, in their order, with every delivery. If one is
  not what the instance's model makes of it (cosine below 0.99), the whole delivery is
  refused with 422 `other_model` and nothing is stored.
- `want`: how many texts to hand out, at most 32.

The answer:

```json
{ "taken": 1, "ignored": [], "texts": [{ "id": "i:…", "text": "…" }], "waiting": 12, "checks": ["…"] }
```

- `ignored`: ids whose text has changed or is gone, or that somebody else was faster with.
- `waiting`: how many texts wait in all, with those handed out now.
- `checks`: the check texts, when the call brought no vectors.

Nothing is leased: a text is handed out until its vector is there. The answer of an exchange
says in `vectors` how many wait.

### What stays on the instance's own model

Without `INGESTION=dreamer`: embeddings and reranking, in every mode. Recall needs them while the agent waits,
and stored text and the query must be embedded by the same model. On Cloudflare
that means Workers AI still bills for embedding what you store and each query,
and for one rerank call per recall; Vectorize, R2, D1 and the Durable Object cost
what they did before. With `DREAMERS=only` the items the README lists as the
bulk of active use (extraction, reflection, records, dreaming) no longer reach
Workers AI. On Node, `DREAMERS=only` means the server needs an embedding model and
no chat model.

The daily caps (`EXTRACTION_DAILY_LIMIT`, `DREAM_DAILY_LIMIT`) limit what the
instance's own model costs. A dreamer's thinking does not count against them. In
`on` mode, an extraction that falls back to the instance after patience counts
against the cap at that moment; if the cap is spent it waits for the next day or
for a dreamer, whichever comes first. `AI_DAILY_NEURONS` caps Workers AI for the
whole instance; work that meets it is handed to a dreamer that can do it with the
dreamer's next exchange.

## How a job waits

In dreamer mode a model call inside a background job works like a lookup:

1. The call gets a key: the SHA-256 of the class, both prompts, the token limit
   and the options.
2. If the job already has an answered thought with that key, the call returns
   the answer.
3. If not, the thought is stored and the job is parked. Parking uses no retry
   attempt and sets no alarm, with one exception: with `on`, the alarm is set
   for the end of the dreamer's patience, when the instance's own model takes
   the job.
4. When a dreamer hands in the answer, the job runs again from the top, finds
   the answer, goes on, and parks again at its next call.

An answer can only be read by the prompt that asked for it. And a finished
answer is not thrown away because other jobs wrote in the meantime: a prompt is
fixed when it is first asked. The job keeps the id of the thought and, for each
note the prompt showed, the note's id and a checksum (no text), and a later run
asks with the prompt of that thought instead of building a new one. What the
answer says about a note is used only while that note is still what the prompt
showed: there, current, in the same scope, with the same text.

- Extraction: a label that points at a note that moved is dropped, and that
  fact alone is compared with memory as it is now. The comparison call is fixed
  in the same way. A fact whose note moved while its comparison was out is asked
  once more; if the note moves again, the fact is kept as a new note and
  dreaming reads its neighbourhood later. A conversation costs at most three
  model calls, whatever else is written while it waits, and a run after a wait
  does not embed the conversation again.
- Records, disputes and entity tagging: a batch stays the batch that was asked.
  A note that moved is skipped and read again by the next run.
- Digests and dream neighbourhoods: the answer is used as asked unless one of
  the notes it was written from moved: replaced, archived, reworded or in
  another scope by now. Then it is asked again from the notes as they are.

A job whose notes are rewritten under it more than five times in a row without
one answer being read fails like any other job, with attempts and backoff.

An update follows the time things were said, not the order in which
conversations are read. When a fact is older than the note it would replace, the
note stays current and the fact is stored as the replaced one, with its validity
closed where the note's starts.

### Answers that cannot be used

A try that fails because of the dreamer's answer (no valid JSON, also not when
asked again, or a thought the dreamer reported it cannot do) drops the job's
thoughts, so the next try asks again instead of reading the same answer.

- With `on`, the next try is the instance's own model.
- With `only`, the next try asks at temperature 0.3 and the one after at 0.6: at
  0 a model gives the same answer to the same question. After three tries the
  job waits for a dreamer with another model or another version, and the
  `compute` block of stats counts it under `stuck`.

A job remembers the time of its first run and uses it on every later run, so
prompts that depend on "now" stay the same. Counters it has built up (how many
notes a reflection archived, how many neighbourhoods a dream pass read) are kept
with the job as numbers; no memory text is stored there.

`forget` deletes every open and answered thought of the person, because a prompt
or an answer may quote what was just forgotten. Jobs that were waiting ask again
with what memory holds now, and a late answer to a deleted thought is ignored.

Thoughts hold parts of your conversations and notes for as long as their job is
unfinished. They live in the same per-person store as the memory itself and are
deleted when the job is done, or when it has used up its tries and will not run
again: such a thought is no longer handed out, and a late answer to it is in
`ignored`. Logs carry thought ids and counts only.

### Order of work

| Class | Comes from | Priority |
| --- | --- | --- |
| `exam` | examining a new dreamer or model | 1 |
| `extract` | conversation to notes, and the second call that compares facts | 2 |
| `records` | filing notes as records | 3 |
| `reflect` | profile and project digests | 4 |
| `settle` | settling disputed notes | 4 |
| `entities` | tagging older notes with entities | 5 |
| `dream` | dreaming | 6 |

Lower numbers go first, then older thoughts. Within one exchange, jobs start in
the same order: conversations are read first, then notes are filed, then the
reflection asks, then dreaming. A reflection is queued at night and a dreamer may
come hours later, so a reflection that the alarm runs does its model-free steps
and then waits without a thought; its questions are built when a dreamer is
there, after the day's conversations were read. While it waits, importance,
decay, archiving and the merging of duplicates still run every night.

When a dreamer asks for work and
nothing else is left, rhizome starts a dream pass for it right away instead of
waiting for ten quiet minutes, unless the pass is finished and no note has
arrived since.

### Links between atoms

After the dream pass, a dreamer that passed the exam question about dreaming is asked how
small groups of [atoms](atoms.md#relations-found-by-dreaming) relate (class `dream`). Only
a dreamer is asked: when it stays away until its patience ends, the question is dropped and
put again on a later visit.

### A dream pass uses the slots a dreamer has

The instance's own model reads one neighbourhood of a dream pass after the
other. For a dreamer, as many neighbourhoods are out at a time as its exchange
asks for (`want`), at most 16 for a person, and the exchange that brings an
answer is handed the next one. When the alarm starts the pass before a dreamer
is there, one neighbourhood waits, and the pass widens with the dreamer's first
answer.

- No note is in two neighbourhoods that are out together. A note close to two
  of them is shown in the one that went out first; the other is built without
  it. The notes an existing rollup lists count as part of the neighbourhood that
  shows the rollup.
- A neighbourhood sees memory as it was when it was handed out. A rollup or a
  rewording that another answer writes meanwhile is not in it. It is embedded
  in the same exchange and shown to the neighbourhoods built after it; notes of
  the same kind that were already out meet it in the next pass.
- Each answer goes through the same guards as before and is applied only while
  every note it was shown is unchanged. Otherwise that one neighbourhood is
  asked again, first in line; the others are not touched.
- An answer that cannot be used is asked again after one minute and after five,
  then given up for this pass (`dream.skipped`), as on the instance's own model.
  While one neighbourhood is in its tries, new ones go out one at a time.
- A pass that stops in the middle (the dreamer leaves, is stopped, or a lease
  runs out) goes on where it stopped: what was out is handed out again as it
  was asked, and the walk behind it is kept.

A thought is not handed to a dreamer whose context window is too small for it:
`ceil((system.length + user.length) / 3) + max_tokens > context`. It waits for a
bigger dreamer, or in `on` mode for patience. While it waits it holds nothing
back, and with `only` the `compute` block of stats lists it under `unserved`
with the window it needs and the windows your dreamers offer.

### The extraction prompt of a dreamer

A dreamer's extraction thoughts carry the instance's extraction prompt with one
more rule: what happened in the person's life (a purchase, an expense, a visit,
a deadline, a milestone) is a fact when it comes with a date or an amount. A
small local model otherwise reads such things as one-off details and returns
nothing for the first conversation about them. The instance's own model keeps
its prompt unchanged in every mode, also when it takes a conversation over
after the patience with `on`.

With atoms on, a dreamer that passed the exam question about them gets the
longer prompt that also asks for the fields of each fact, with room for 6,000
tokens. So it does the whole extraction of a conversation, notes and
[atoms](atoms.md), in one thought. A dreamer that did not pass it, or has too
small a context window, is asked for facts alone. If its answer to the long
prompt cannot be used, the conversation is put again for facts alone.

### What a dreamer is asked without thinking

The comparison of an extraction (the second thought of a conversation, which
says whether a new fact repeats, replaces or contradicts a stored one) goes out
with `thinking: false` and a smaller `max_tokens` (400). Its answer is one
verdict per pair, and on a small local model nearly all of what this thought
wrote was reasoning; without it the model decided the same in half a second.
Extraction, dreaming, settling and tagging never asked for thinking. Filing
records and the digests of a reflection do (`thinking: true`): without it a
small model filed the same notes more coarsely, and one records answer in 18
did not fit its token limit. The instance's own model keeps its calls unchanged
in every mode.

The exam asks the comparison the same way. Since a result belongs to the
questions as they were sent, every dreamer sits the exam once more at its first
exchange after an update that changes one.

### Conversations are read one after another

The prompt of an extraction is built when its thought is handed out, not when
the conversation arrived. Until a dreamer visits, a conversation waits without a
thought. So a backlog that piled up while no dreamer was connected (a first day,
an import, a new project) is not read against the memory as the last visit left
it: each conversation is shown what the ones before it brought, and can say
itself which note it repeats or changes. From the hand-out on the prompt is
fixed, as described above.

Conversations of one scope are handed out one at a time, in the order they
arrived: the next one waits while the one before it is being read. That means
one of three things: a thought of it is leased and the lease still runs, a
thought of it is ready and fits the asking dreamer (it only waits for a free
slot), or its answers are in and it is about to be written. A conversation
that the asking dreamer cannot be given never holds the ones behind it: one
whose prompt is too large for that dreamer's context window, one that is stuck
or between two tries, one whose tries are used up, one the instance's own model
is to read. The ones behind it are read without it, and when it is read later
its facts are placed by the time they were said. A dreamer that went away holds
its scope for at most one lease time (15 minutes after its last call), and one
that keeps renewing its lease without answering for at most an hour after the
conversation was handed to it (see Leases). The result does
not depend on how many slots a dreamer has. Conversations of other scopes and
other kinds of work (filing records) fill the free slots; a reflection and a
dream pass start when the conversations this dreamer can read are done. A
backlog of fifty conversations in one scope therefore costs fifty extraction
thoughts in a row, however many slots there are. Handed out together they would
be through sooner, but the ones in a batch would not see each other, and each
change between them would cost a comparison thought on top.

A conversation prompt that was handed out and came back unanswered (the lease
ran out, the dreamer left or gave it back) is dropped at the next exchange and
built again when it is handed out next. Nothing was answered, so nothing is
lost. With `on`, the patience of a conversation counts from its arrival.

### Leases

A thought handed to a dreamer is leased to it for 15 minutes. The dreamer renews
the lease by naming the thought under `working` in a later exchange, and it
names every thought it still holds in every exchange: a thought leased to a
dreamer that an exchange of that dreamer neither answers nor names goes back in
the queue at once, to that exchange first if it asks for work. So a dreamer
whose process was stopped hard and started again goes on with its first
exchange instead of waiting for its own leases to run out. Nothing is lost and
nothing is done twice: a thought other than a conversation keeps its id, a
conversation's prompt is built again, and no try of a job is used.

Run one process per sign-in. Two processes that share a dreamer id take each
other's work with every exchange, because neither names what the other holds:
each thought is then thought about twice, the first answer is taken and the
second is in `ignored`, and a conversation whose prompt was built again in
between is read from the start. Memory stays right, but most of the thinking is
wasted. A second machine signs in on its own and gets its own dreamer id.

When a lease runs out the thought goes back in the queue and another dreamer, or the
same one, can take it (a conversation prompt is built again then, with a new
id). An answer that arrives after the lease ran out is still taken as long as
nobody else was handed the work, and naming the thought under `working` takes
the lease up again.

One hand-out can be kept alive for at most an hour (`max_hold_seconds`, four
lease times), counted from the moment the thought was handed out. After that
`working` neither renews the lease nor takes it up again: the lease runs out
where it is, and the work goes to whoever asks next. An hour is about twice
what a machine without a GPU needs for one long answer (3000 tokens at two
tokens a second are 25 minutes, plus reading the prompt). Without the bound, a
dreamer whose model server hangs while its loop keeps calling would hold a
whole scope, the reflection or the dream pass for as long as it runs.

What happens after the hour:

- Another dreamer asks for work: it gets it (a conversation with a prompt built
  again and a new id; any other thought under its old id). A late answer from
  the first dreamer is in `ignored`.
- The same dreamer asks for more work (`want` above 0): it is handed the work
  again as a new hand-out with a new hour. For a conversation that is a new id,
  and an answer to the old id is in `ignored`.
- Nobody asks for work, and the dreamer goes on naming the id under `working`
  with `want` 0: the thought stays as it is, and its answer is taken when it
  comes. An exchange with `want` 0 asks for no work, whoever sends it: a busy
  dreamer that hands in its own results next to a slow one takes nothing away
  from it.

A hand-out that ran into the bound uses no try of its job and is not held
against the dreamer. It is counted for the person to see: `timed_out` of the
dreamer in the `compute` block of stats.

## The exam

A dreamer that shows up with a model or a version this memory has not seen from
it sits a short exam first (ten thoughts at present). They use the real system prompts with made-up
input, so no personal data is in them. rhizome grades the answers with the
validators the jobs use, plus a few expectations: two notes that repeat each
other must be merged, a statement and its negation must not be, small talk must
produce no facts, an expense and a dated event must be kept with amount and
date, a digest must keep the rules it was given. One question asks for the
fields of atoms: the dreamer has to quote what the person decided and must not
give them the assistant's idea. It decides `atoms` in the result alone; a
dreamer that fails it still reads conversations, without atoms.

The result is kept per dreamer, model and version of the dreamer program
(`dreamer.version`). A dreamer gets only thoughts of the classes it passed, and
the `exam` object of every exchange says which those are and why the others
failed. A new model or a new version starts a new exam; going back reuses the
earlier result. A result belongs to the questions it answered, as the dreamer
was sent them (prompts, token limit and flags): when an update of the instance
adds, removes or rewords an exam question, or changes how one is graded, a
dreamer sits the exam again at its next exchange, as if its version had changed. To sit the exam again with the same model and version (after a
change to the model server, say), the dreamer sends `"retake_exam": true` in one
exchange. An exam can pause: questions that were answered stay answered until
the dreamer comes back, for up to 30 days.

With `only`, a kind of work that none of your dreamers passed the exam for
waits until one can do it. The `compute` block of stats lists such kinds under
`unserved`, with the reason from the exam, and the explorer shows them.

The exam saves you from spending hours of GPU time on a model that cannot do the
work. It is not a trust boundary: the guards check every later answer as well.

## Signing in

A dreamer acts for one person and needs a client with the compute grant:

```json
{ "read": [], "write": [], "compute": true }
```

A client with this grant can call the exchange and nothing else. The memory API
and the MCP endpoint answer 403 to it. A client without it gets 403 from the
exchange. Whatever scopes are sent along with `compute: true` are dropped.

**OAuth.** With dreamers on, rhizome's authorization server lists a second scope,
`compute`. Dynamic registration, PKCE and refresh work as for MCP clients. A
request with exactly `scope=compute` shows its own consent page, which says what
a dreamer is sent and what it cannot do, and has no agent or provider fields. On
approval rhizome creates or reuses the person's client `dreamer` / `local`.
The consent page needs the person signed in, through stem like the explorer
([stem.md](stem.md)); a stem account without access to rhizome is refused there.
`compute` cannot be combined with `memory`. `resource` may be the instance's
origin or `<origin>/v1/compute`.

When the person is suspended in stem, the exchange answers 403 with the code
`suspended` (`access to this memory was removed in stem; …`) and refresh tokens
are refused without being used up. Once access is back, the same sign-in works
again without a new consent. Revoking the refresh token (`/oauth/revoke`, which
the dreamer's logout calls) ends the grant and its access tokens: they answer
401 `bad_key` from then on. A person from before stem who is not linked to a
stem account keeps working dreamers and keys, like their other agents.

**API key.** The admin API accepts the grant:

```sh
curl -X POST https://memory.example.com/v1/admin/clients \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" \
  -d '{"userId":"<user id>","agent":"dreamer","provider":"local","grants":{"read":[],"write":[],"compute":true}}'
```

## Protocol (version 1)

JSON over HTTPS, base path `/v1/compute`. Errors always have the body
`{ "error": "…", "code": "…" }`: a sentence for people, and a code from the
table under [Errors](#errors).

### `GET /v1/compute/info`

No authentication.

```json
{
  "protocol": 1,
  "name": "rhizome",
  "dreamers": "on",
  "auth": {
    "oauth": { "scope": "compute", "authorization_server": "https://memory.example.com" },
    "key": true
  },
  "limits": { "max_want": 8, "lease_seconds": 900, "max_hold_seconds": 3600, "max_result_bytes": 200000 }
}
```

`dreamers` is `off`, `on` or `only`. With `off`, every other compute route
answers 404 `{ "error": "dreamers are off on this instance", "code": "dreamers_off" }`. More entries may
appear under `auth` later; ignore the ones you do not know.

### `POST /v1/compute/exchange`

`Authorization: Bearer <API key or OAuth access token>` of a client with the
compute grant.

Request:

```json
{
  "protocol": 1,
  "dreamer": {
    "id": "dr_8f0c11aa",
    "name": "attic",
    "version": "0.1.0",
    "model": "example-model-Q4_K_M.gguf",
    "context": 32768,
    "capacity": 1,
    "tokens_per_second": 41.5
  },
  "results": [
    { "id": "th_a1", "text": "{\"facts\":[]}", "usage": { "prompt_tokens": 1830, "completion_tokens": 212, "ms": 6120 } },
    { "id": "th_a2", "error": "prompt does not fit the context window", "retry": false }
  ],
  "working": ["th_a3"],
  "want": 1,
  "leaving": false,
  "retake_exam": false
}
```

- `dreamer.id`: 8 to 64 characters of `a-z`, `0-9`, `_` and `-`. A dreamer
  makes one for each sign-in (a new key or a new OAuth sign-in gets a new id)
  and keeps it for as long as it uses that sign-in. `name` is shown to the
  person, at most 64 characters. The
  other fields are optional; without `context` no thought is held back for size.
- An exchange without `dreamer.model` only looks in. It is answered like any
  other, so a dreamer can check its sign-in before it has a model: `queue` says
  what waits, `thoughts` is empty whatever `want` says, and `exam` is
  `{"state": "pending", ...}` with every class `false` and a `note` that says
  no model was named. Nothing is stored for it: no dreamer, no exam, and with
  `on` the instance's own model goes on doing the person's work. Results in
  such an exchange are in `ignored`, `working` renews nothing, and
  `poll_seconds` is 60. The exam starts with the first exchange that names a
  model. A dreamer of the same id that named a model earlier stays as it was.
- `results`: at most 16. Each has `text` (at most `max_result_bytes` bytes of
  UTF-8) or `error`. With `retry: true` the thought goes back in the queue (the
  model crashed, the run was cancelled). With `retry: false` this thought cannot
  be done by a dreamer: its job fails the normal way with `only`, and is taken by
  the instance's own model at its next alarm with `on`.
- `working`: every id still being thought about or held for later, at most 64.
  A thought leased to this dreamer that is neither here nor in `results` goes
  back in the queue with this exchange (see Leases). Their leases are renewed,
  also one that ran out a moment ago if nobody else was handed the work, for up
  to `max_hold_seconds` after the thought was handed out. An id that is past
  that is not an error and is not listed anywhere: it is simply not renewed.
- `want`: how many new thoughts to take, 0 to `max_want`. 0 only hands in or
  renews.
- `leaving: true`: every thought leased to this dreamer and not in `results`
  goes back in the queue now.
- `retake_exam: true` (optional): the exam result for the model and version this
  dreamer runs now is dropped and the exam starts again in this exchange. Send
  it once, not with every call.
- A `dreamer.id` belongs to the key or OAuth client that first used it. Another
  client of the same person that names it gets 403 `dreamer_id_taken`.

Response 200:

```json
{
  "protocol": 1,
  "thoughts": [
    {
      "id": "th_b7",
      "class": "extract",
      "system": "…",
      "user": "…",
      "max_tokens": 3000,
      "temperature": 0,
      "json": true,
      "thinking": false,
      "lease_seconds": 900
    }
  ],
  "ignored": ["th_zz"],
  "effects": [{ "class": "dream", "merged": 2, "superseded": 0, "rewritten": 1, "rollups": 0, "notes": 0, "records": 0 }],
  "queue": { "jobs_waiting": 14, "open": 4, "by_class": { "extract": 3, "dream": 1 } },
  "exam": {
    "state": "partial",
    "classes": { "extract": true, "records": true, "reflect": false, "settle": true, "entities": true, "dream": true },
    "atoms": true,
    "note": "reflect: digest left out 2 of 5 required facts"
  },
  "poll_seconds": 5,
  "done": false
}
```

- `thoughts`: leased to this dreamer. `json: true` asks for one JSON object as
  the whole answer, so constrain decoding if the model server can.
- `max_tokens` is the room for the answer. Reasoning does not count against it:
  a model server that counts reasoning tokens against its limit needs a higher
  limit from the dreamer.
- `thinking: true` allows reasoning before the answer; a dreamer may leave it
  out. `thinking: false` asks for none. Reasoning text never comes back either
  way: `text` is the answer alone, without a `<think>` block.
- `temperature` is 0 as a rule. A thought that is asked again after an answer
  could not be used carries 0.3, then 0.6. Pass it on to the model.
- `ignored`: result ids that were not taken: unknown, deleted, void, or leased to
  another dreamer by now.
- `effects`: what the answers taken in this call changed in memory, as counts,
  at most one entry per class. Classes that changed nothing are left out. A job
  that needs more thoughts before it writes anything shows up in a later call.
- `queue`: what is left. `jobs_waiting` counts parked jobs, `open` counts
  thoughts that are waiting or leased plus conversations that wait to be read
  and have no thought yet (they count as `extract`), `by_class` splits `open`.
- `exam.state`: `pending`, `passed` (every class), `partial` or `failed` (none).
  `pending` with a `note` means the exam has not started because the exchange
  named no model.
- `exam.atoms`: whether this dreamer is asked for the fields of atoms too.
- `poll_seconds`: call again after this long if no result is ready sooner. 5
  while there is work, 60 when idle.
- `done: true`: nothing is left for this dreamer right now.

An exchange runs the person's background work for up to about 8 seconds: first
the jobs whose answers just came in, then whatever else is due, until there are
as many open thoughts as the dreamer asked for. It never calls the instance's
chat model.

### Errors

Every error answer of the compute routes is `{ "error": "…", "code": "…" }`.
`error` is a sentence for people and may be reworded at any time. `code` is the
contract, and the list below is closed. A dreamer acts on the code, and on the
status alone when it does not know the code.

| Status | `code` | Meaning | What a dreamer does |
| --- | --- | --- | --- |
| 400 | `bad_body` | The body is not JSON or not what the protocol asks for, including a `protocol` that is missing or not a number. | A fault in the dreamer: stop and report it. |
| 401 | `bad_key` | No key, or one that is unknown, revoked or expired. | Refresh the OAuth token, or ask the person to sign in again. |
| 403 | `no_compute_grant` | The key is a memory key, not a dreamer's. | Stop: the person has to make a dreamer's key or sign in with the scope `compute`. |
| 403 | `suspended` | The person lost access to this instance (removed from rhizome's organizations in stem; `error` is `access to this memory was removed in stem; …`). Nothing is deleted, and the key works again once access is back. | Stop working, try again much later. |
| 403 | `dreamer_id_taken` | The `dreamer.id` belongs to another key or OAuth client of the person. | Make a new id and call again. |
| 404 | `dreamers_off` | This instance takes no dreamers (`DREAMERS` is unset or `off`). | Stop; `GET /v1/compute/info` says when that changes. |
| 404 | `not_found` | No such compute route. | A fault in the dreamer: stop and report it. |
| 409 | `protocol` | A protocol number this instance does not speak. The body also has `"supported": [1]`. | Speak a supported version, or stop. |
| 413 | `too_large` | A result text or the whole body is too large. | Hand in fewer results per call; report a single result that is too large as an error with `retry: false`. |
| 404 | `vectors_off` | `POST /v1/compute/vectors`: the instance makes its vectors itself (`INGESTION` is unset, or its embedding model is not bge-m3). | Make none. |
| 422 | `other_model` | The vectors of the check texts are not those of the instance's model. | Stop making vectors: another model, pooling or prefix is in use. |
| 429 | `slow_down` | The instance's rate limiter, per client. | Wait and call again. |
| 500 | `internal` | Something failed on the instance. | Call again later with the same results. |

`GET /v1/compute/info` has no error answer of its own: with dreamers off it
answers 200 with `"dreamers": "off"`.

## What the person sees

With dreamers on, `GET /v1/memory/stats` and the explorer's `/ui/api/me` carry a
`compute` block:

```json
"compute": {
  "mode": "only",
  "jobs_waiting": 14,
  "stuck": 0,
  "open": 2,
  "unserved": [{ "class": "reflect", "open": 1, "why": "attic: wrote nothing" }],
  "dreamers": [{ "name": "attic", "model": "example-model-Q4_K_M.gguf", "version": "0.1.0", "last_seen": "2026-12-09T09:30:00.000Z", "exam": "partial", "thoughts_done": 812, "holding": 1, "holding_since": "2026-12-09T09:12:00.000Z", "timed_out": 0 }]
}
```

- `jobs_waiting`: background jobs that wait for a dreamer. With `only` this
  includes jobs that have not run yet, so it is right before the first dreamer
  has connected.
- `stuck`: jobs among them whose answers could not be used three times. They
  wait for a dreamer with another model or version.
- `open`: thoughts that are waiting or leased, and conversations that wait to
  be read and have no thought yet.
- `dreamers[].thoughts_done`: every answer the dreamer handed in that was taken,
  the thoughts of each exam it sat included.
- `dreamers[].holding`: thoughts leased to the dreamer right now, and
  `holding_since`: when the oldest of them was handed out (null when it holds
  none). A dreamer that holds work for a long time and hands nothing in has a
  model server that hangs or is very slow.
- `dreamers[].timed_out`: hand-outs the dreamer kept alive for the full hour
  without answering.
- `unserved`: with `only`, open work that none of the person's dreamers can
  take, at most one entry per class. Empty with `on`. Two cases:
  - No dreamer passed the exam for the class: `open` counts all its open
    thoughts and `why` is the reason from the exam.
  - Dreamers can do the class, but a thought is too large for the context
    window of every one of them (a long conversation, a digest of many notes):
    `open` counts those thoughts, `needs_context` is the window the largest of
    them needs, `largest_context` the largest window among those dreamers, and
    `why` says both, for example `needs a context window of 9120 tokens; your
    dreamers offer attic: 8192; give a dreamer a larger context window`. Start
    the dreamer with a larger context window, or connect one on a machine that
    has room for it. The two fields are only present in this case.

The explorer shows one line in its side panel while jobs wait for a dreamer.

## Try it on the Node build

You need the Node setup from the README (with stem for sign-in) and a model
server for embeddings. A chat model is not needed.

1. In `.env`, set `DREAMERS=only`, keep `EMBEDDING_MODEL`, and remove
   `EXTRACTION_MODEL` if you like. Set `ADMIN_TOKEN` to a long random string.
   Then start the server with `npm run local`. It prints `dreamers only: …` on start.

2. Your memory comes from stem: be in rhizome's organization there, then sign
   in at your `PUBLIC_URL` (or run `POST /v1/admin/stem/sync`). Your user id is
   `userId` at `/ui/api/me`, or your `id` in `GET /v1/admin/stem/preflight`.
   Make a key for an agent and a key for the dreamer:

   ```sh
   curl -X POST http://localhost:8787/v1/admin/clients \
     -H "Authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" \
     -d '{"userId":"<id from above>","agent":"claude-code","provider":"anthropic"}'
   curl -X POST http://localhost:8787/v1/admin/clients \
     -H "Authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" \
     -d '{"userId":"<id from above>","agent":"dreamer","provider":"local","grants":{"read":[],"write":[],"compute":true}}'
   ```

   Each client response contains its `apiKey` once. The real dreamer program
   can sign in over OAuth instead of using a key.

3. Store a conversation with the agent's key and look at the stats. The
   extraction waits:

   ```sh
   curl -X POST http://localhost:8787/v1/memory/episodes \
     -H "Authorization: Bearer $AGENT_KEY" -H "content-type: application/json" \
     -d '{"messages":[{"role":"user","content":"I only drink espresso in the morning."},{"role":"assistant","content":"Noted."}]}'
   curl http://localhost:8787/v1/memory/stats -H "Authorization: Bearer $AGENT_KEY"
   # … "compute": { "mode": "only", "jobs_waiting": 1, "stuck": 0, "open": 1, "unserved": [{ "class": "extract", "open": 1, "why": "no dreamer has connected yet" }], "dreamers": [] }
   ```

4. Point a dreamer at `http://localhost:8787` with the dreamer's key. The dreamer
   program (`rhizome-dreamer`) can sign in over OAuth instead: give it your
   `PUBLIC_URL` (the address behind TLS that stem sends you back to), approve it
   on the consent page after signing in with stem, and it needs no key. To see
   the protocol by hand, send an exchange yourself:

   ```sh
   curl -X POST http://localhost:8787/v1/compute/exchange \
     -H "Authorization: Bearer $DREAMER_KEY" -H "content-type: application/json" \
     -d '{"protocol":1,"dreamer":{"id":"dr_by_hand_01","name":"by hand","model":"me","context":32768},"results":[],"working":[],"want":1,"leaving":false}'
   ```

   The first thoughts are the exam. Once the dreamer has passed and answered the
   `extract` thought, the notes show up in recall and `jobs_waiting` is back at 0.
