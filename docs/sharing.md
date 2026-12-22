# Sharing a project

Someone goes on leave, and a colleague needs what they know about one project. In rhizome the person opens that project of their memory to the colleague until a date. The colleague reads it, and cannot change anything.

## In the explorer

**Sharing** in the bar opens the window for both sides.

* To share, pick the project, the colleague's address and the last day. The next page names the person and shows every note they will read, the summary and the open tasks, beside a count of what stays private. It comes from the same code that answers the colleague. Nothing is open until you confirm there. The share ends at the end of the last day, in your time zone.
* The list says who can read what and until when, and whether they opened it. "What was read" names the notes they opened. "End access" closes it at once. "See it as ..." shows the project the way the colleague sees it.
* The colleague finds the project in the same window, or through the link you copy for them. The link names the share and opens nothing by itself. The page has a dark bar with the holder's name, the map, a list and a word search, and says on every note who wrote it. When the share ends while the page is open, the notes are taken off it within half a minute.

## Rules

* The person whose memory it is opens the share. No admin, agent or API key can do it for them.
* A share is one project (`project:<slug>`), one named person and an end date at most 92 days ahead. The date can be moved while the share is running. A share that is over stays over.
* The end date is compared on every read, so access ends without a job or a click. Either of the two people can end it earlier, and so can an admin.
* Only a signed-in person reads a share, through the explorer's API. There is no MCP tool for it, and no API key or connected agent of the colleague gets anything from it. Recall, `get_context` and the exports of the colleague do not change.
* A suspended colleague reads nothing. If the holder is suspended, the cover goes on until its date. When either of the two is deleted, it ends.

## What the colleague sees

* The notes of the project, with their earlier versions, and links between notes they can see
* The project on the map, with counts
* The project's summary, when it was written after everything that is held back was taken out of the project
* Open loops of the project, except those a wall moved there from somewhere else
* Search by words in these notes. No model and no other project is involved.

## What stays out

* The profile (`user`), the private notes of agents (`agent:<name>`), topics and every other project
* Raw conversations and excerpts. A note only says that it came from a conversation.
* Notes a [wall](../README.md) holds back from the project, and every wording that quotes one: earlier and later versions, and roundups. They stay out when the held note is forgotten or a merge with it is undone, too.
* The rest of the memory's working data: dream journal, ledger, standing orders, activity log

Before opening a project, look through it. Whatever an agent filed there is part of it, also a personal remark in a project note. Dreaming can reword a note with the help of related notes, and the result stays in its project. A colleague can copy what they have read, and ending a share does not undo that.

## Two checks on every read

The control database holds a row for each share (`shares`). The holder's memory keeps its own guest list (`guests`). A read needs both to agree on the share, the two people, the project and the dates, and the earlier end date counts. A row added to one of them alone opens nothing. All reads go through one method of the memory, `guestRead`, which can only read.

These checks are about access through rhizome. Whoever runs the server can read its files.

## What the holder sees

Every read by the colleague is written to the holder's activity log: who, when, which kind of view, and the id of a note that was opened. Search words are not logged. `GET /ui/api/shares` shows the reads per day, and the audit export (`GET /ui/api/audit/export`) lists each one.

Admins see who shares which project with whom, the purpose and the dates, and can end a share. No admin call opens, extends or reads one.

## API

All paths are under `/ui/api`, for the signed-in person.

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/shares` | `given` (with reads per day) and `received` |
| `POST` | `/shares/person` | `email`: the name behind an address. Counts as one of the ten tries |
| `GET` | `/shares/preview?scope=` | What a share of this project would show, and counts of what stays closed. Opens nothing |
| `GET` | `/shares/:id/activity` | What was read through a share, by day, for the holder. Also after it ended |
| `POST` | `/shares` | `scope`, `email`, `purpose` (`absence`, `role_change` or `shared_work`), `until`, optional `from`. Times carry their time zone. Ten tries a minute |
| `PATCH` | `/shares/:id` | `until`: a new end date |
| `DELETE` | `/shares/:id` | Ends it, from either side |
| `GET` | `/shared/:id` | The overview: map, summary, open loops |
| `GET` | `/shared/:id/notes?cell=` | The notes of one place on the map, in pages. `s/<scope>` lists the whole project |
| `GET` | `/shared/:id/note?id=` | One note with its versions and links |
| `POST` | `/shared/:id/search` | `query`, optional `limit` |

The holder can call the `/shared` paths too, to see what the colleague will see. That is not logged as a read. A share that ended, one that belongs to others and one that never existed all answer 404.

For admins: `GET /v1/admin/shares` and `DELETE /v1/admin/shares/:id`, see the [README](../README.md#admins-and-the-admin-audit-log).

## Setting it up

Sharing needs at least two people, so a sign-in for several: `AUTH_MODE=stem`, `access` or `proxy`. With `password` there is one person, and sharing stays hidden. Apply the control database's migration (`npm run migrate`; the Node server does it on start).

`SHARING=off` closes every share at once and hides the feature. Shares that have not reached their date work again when it is switched back on.

### Try it with two people

[docs/examples/team](examples/team) starts rhizome behind a small sign-in proxy on your own machine: Caddy asks for a password and tells rhizome who is there. It needs no model server.

```sh
cd docs/examples/team
cp .env.example .env          # fill in the secrets and the two password hashes
docker compose up -d --build
```

Create the two people. The admin API is not reachable through this proxy, so the call runs inside the container:

```sh
docker compose exec -T rhizome node --input-type=module - Ana ana@example.com < add-person.mjs
docker compose exec -T rhizome node --input-type=module - Ben ben@example.com < add-person.mjs
```

Open http://localhost:8080 as `ana@example.com` and write a note in `project:billing`. Then open the project to Ben and read it as Ben (curl asks for the password):

```sh
curl -u ana@example.com http://localhost:8080/ui/api/shares -H 'x-rhizome: 1' -H 'content-type: application/json' \
  -d '{"scope": "project:billing", "email": "ben@example.com", "purpose": "absence", "until": "<date, e.g. 2027-01-14T18:00:00+01:00>"}'
curl -u ben@example.com http://localhost:8080/ui/api/shares -H 'x-rhizome: 1'
curl -u ben@example.com http://localhost:8080/ui/api/shared/<id> -H 'x-rhizome: 1'
```

For daily use, replace the password list with the sign-in you already have (Authelia, oauth2-proxy, Tailscale Serve, or a stem). What rhizome needs from it is in the README under [Signing in](../README.md#signing-in).
