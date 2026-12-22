# Deleting everything about something

Forgetting takes one note, claim or conversation. A deletion run takes everything about a person, a project, a conversation, an agent or a stretch of time, in one go: first a dry run that shows the list, then the deletion of exactly that list, then a receipt.

This page is for whoever runs the instance. It says what the software does and where it ends. It is no legal advice, and running it does not by itself meet any law's requirements: what you have to delete, by when and what you have to keep is yours to find out.

## Equal words from another source

The same sentence can be in a memory twice: one agent took it from a conversation, another one wrote it down itself. `FORGET_EQUAL` says what a forget does with the other one.

| Value | What happens |
| --- | --- |
| `keep` (default) | It stays, because it has a source of its own. The answer names it in `still`. |
| `delete` | It goes too, and the answer names it in `also`. |

One request can choose for itself: `DELETE /v1/memory/items/:id?equal=delete`, the same on `/ui/api/items/:id`, `equal` in the MCP tool `forget`, and `equal` in a deletion run. Anything but `delete` in the setting counts as `keep`.

"Equal" means the same words, apart from case, spacing and the final punctuation mark. Conversations that contain the sentence stay either way: forget those, or use a deletion run.

With `delete` the signed-in person and an admin reach the whole memory. The key of an agent does not:

- It deletes only where it may both read and write.
- It does not reach past a [wall](../README.md), nor into another project that is open to a colleague at that moment. What stays there and is readable for the key is named in `still`.
- When there are scopes the key may not read, the answer says `unchecked: true`. It does not say how much is there, because that would tell the agent something about a scope that is closed to it. The number is in the activity log, as `left`.

## In the explorer

The link "Delete everything about something" at the end of the side panel opens a page of its own, at `#delete`. The words you type there stay out of the address.

1. Pick a name, exact words or a whole project, and narrow it to a scope or some days (both days included) when you need to.
2. Read the list: what would go, what would stay and why, and what looks related. Tick what belongs to it and make a new list.
3. Type the words again to delete exactly this list. When something on it changed in between, nothing is deleted.
4. Save the receipt. The page cannot find it again later.

A large deletion goes in rounds, each with a list, a confirmation and a receipt of its own. When the connection breaks off, the page asks whether the round went through, and asking deletes nothing. To select by agent, provider, connection or conversation, use the script or the API.

## With the script

`scripts/forget.mjs` needs Node and nothing else. It talks to the API, so it works the same for an instance on Cloudflare and on your own server, from any machine.

```sh
export RHIZOME_URL=https://memory.example.com
read -rs ADMIN_TOKEN && export ADMIN_TOKEN     # keeps the token out of the shell history
node scripts/forget.mjs --user <id> --name "Doctor Weber" --dry-run
```

Leave `--dry-run` out to be asked for the confirmation right after the list. For a run without a terminal, delete a saved list:

```sh
node scripts/forget.mjs --plan deletion-3f2a….plan.json --confirm "delete 14"
```

| Filter | What it matches |
| --- | --- |
| `--text` | These words in this order. Case, accents and punctuation do not count. |
| `--name` | The words, and everything the memory links to this name |
| `--scope` | `project:<slug>`, `profile` or `agent:<slug>` |
| `--conversation` | One conversation, can be repeated |
| `--agent`, `--provider`, `--connection` | What this agent, any agent of this provider, or this connection wrote |
| `--from`, `--to` | When it happened, up to and without `--to` |
| `--id` | Adds one note, claim or conversation, can be repeated |

Filters are combined: all of them have to match. `--keep-conversations` deletes the notes and claims and only lists the conversations.

**What the dry run shows**

- **Would go**: what matches, and what goes along with it, such as the notes taken from a conversation, summaries of several notes that quote it, claims beside a note, and the project summary reflection wrote, which it writes again from what is left.
- **Would stay**: the same words from another source, notes that also come from a conversation that stays, the other wording of a note dreaming had merged, and summaries and standing orders that hold the words among others. The last two are yours to edit in the explorer. They go only when a whole project goes (`--scope` alone).
- **Look at them**: matches by meaning and longer forms of the word ("Webers" for "Weber"). A search by words cannot find a paraphrase, so read this list, and add what belongs to it with `--id`. Nothing on it is deleted by itself.
- Notes left over from forgets of an earlier version, as a number. A run does not touch them unless they match.

The dry run carries the deletion out and rolls it back, so its list is exact. The list has a hash. When the memory changed since, and something else would go or stay or something on the list reads differently, the run deletes nothing and asks for a new dry run.

**After a break-off** run the same plan again. One run is one transaction: it happened as a whole or not at all. A list that is gone already answers the result of the first time.

**Large deletions** go in rounds of up to 200 matches, or fewer with `--limit`. Every round has its own list, its own confirmation and its own receipt, so keep all the files, and the script says how many matches are deleted and how many are left. Cloudflare stops a memory that computes for more than 30 seconds at once. The round is rolled back then, and the script looks again with half as many matches.

**The files.** The plan, the result and the receipt hold ids, not text. An admin's dry run shows no text at all, only ids, dates and scopes, so the person can look the matches up in their explorer. An admin who selects by words can still tell whether they occur in the memory, and where. To run it as the person, set `RHIZOME_COOKIE` to the cookie header of your own signed-in session instead of `ADMIN_TOKEN` and `--user`; then the terminal shows the texts.

## The API

No agent key can start a run. There are two ways in:

- the signed-in person: `/ui/api/deletions`, with their session and the header `x-rhizome: 1`
- an admin: `/v1/admin/users/:id/deletions`, with the admin token. Every call is in the admin audit log.

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `…/preview` | The dry run: `{"select": {…}, "equal": "keep", "limit": 200}`, where `equal` and `limit` can be left out. `select` takes `conversations`, `agent`, `provider`, `connection`, `scope`, `from`, `to`, `text`, `name`, `keepConversations` and `ids`. An unknown filter is refused. Answers `hash`, `equal`, `targets`, `goes`, `stays`, `similar`, `byMeaning` (false when the search by meaning did not answer), `left`, `counts` and `leftovers` |
| `POST` | `…` | The run: `{"targets": […], "equal": "keep", "hash": "…"}`, all three from the dry run. Answers `counts`, `deletedAt`, `recoveryEnds` and `pending`. `409` when the outcome would differ; nothing is deleted then |
| `GET` | `…/:hash/receipt` | The deletion receipt, as in [write-chain.md](write-chain.md#receipts). `/check.html` checks it |

`pending` counts raw conversations in object storage and search vectors that are still being deleted in the background. Send the same run again to see it reach 0.

## What a deletion does not reach

- **Recovery copies of the database.** On Cloudflare the platform can restore a memory to any moment of the past 30 days, and nobody can shorten that. On your own server it is your backups of `DATA_DIR`: set `RECOVERY_DAYS` to how many days they reach back, and the answer and the receipt name the day the last copy ends. After restoring a copy, run the deletion again. The receipt has the ids.
- **Free space in the database file** on your own server. SQLite reuses it over time. `VACUUM` with the server stopped clears it at once.
- **Exports** and receipts for single notes that somebody saved earlier. They are files outside of rhizome.
- **What was handed out already.** Agents, their providers and colleagues with a shared project keep what they were given: in their own memory, chat history or notes. The ledger (`GET /v1/memory/export?section=ledger`) says who was given what, as long as the note exists, so look before you delete.
- **Model providers.** Texts that were sent to a model for extraction or search are subject to that provider's rules.
- **Server logs.** rhizome writes no memory text to them, but they hold addresses, times and paths for as long as you keep them.
- **The activity log and the write chain** keep that something was deleted: ids, times, counts, and the names of projects and connections. No text.
- **Names of imported files**, which are kept so that the same file is not imported twice.
- **An excerpt that was forgotten by itself** is out of the search. Its conversation still holds the words, and a selection by words does not find it any more. Select the conversation.

To delete a person's whole memory, use `DELETE /v1/admin/users/:id` ([README](../README.md#deleting-a-persons-memory)).
