# Roadmap: people first

rhizome started as memory for AI agents. The next step is to make it useful to a person on their own, with or without an agent. That rests on two ideas. The first parts of both work today; the rest is **planned**, as the lists below say:

- **Handover.** When a role changes hands, the next person reads what the previous one knew. They walk through it note by note, see where each note came from, and get a list of what is still missing. The first use is cover during an absence. Built so far: the holder's checklist, sharing a project until a date, and the walk with its counts ([sharing.md](sharing.md)).
- **As of.** Every decision keeps its reasons, and its owner is asked when one of them changes. The map can be read as it stood on any day, with proof from a hash chain, a daily seal and an outside timestamp. Built so far: everything but the outside timestamp.

The work comes in waves. This page lists the state of each piece.

## Wave 1: groundwork

| Piece | State |
| --- | --- |
| A folder of Markdown and text files comes in as dated notes, with one journal entry per import and "Take back" | merged (#136) |
| PDF and DOCX text, on the Worker and on Node | merged (#196). The browser reads the files (`web/src/documents.ts`), then `importFiles` takes the text |
| Mail exports (mbox, eml), one note per message with its date | merged (#196), same path |
| `MODELS=off` runs rhizome without any model | merged (#137) |
| Touch log: the order notes are read and written in | merged (#135) |
| Export sections: links, the dream journal, the ledger | merged (#134) |
| The whole memory as one HTML file that opens offline | merged (#138). The export also comes as Markdown files for Obsidian (#213) |
| Map at a million notes: cells with stable ids and stored sites, an overview that is not sent note by note, leaves that load when a district opens | merged (#141, #160). Above 2,000 notes the explorer draws from cells, below that note by note from the graph endpoint ([map.md](map.md)) |
| Decisions keep their reasons: a link kind (`supports`), one question when a reason changes, links in the export, reasons through MCP, a decision card in the explorer | merged (#151, #152, #157) |
| The holder's checklist: what somebody else would find in a project and what they would miss, for the holder alone | merged (#166, `src/checklist.ts`). It shares nothing, and the walk does not show yet what was left for the next person |
| Typed or reported: every note says whether the person typed it or an agent reported it | merged (#153): `saidBy` on every note, in the export and as a reading of the map. The map cells (`src/map.ts`) do not count it yet |

## Wave 2 and later

- A hash chain over every write, with a seal for each day. Built (#139, #159), together with receipts for notes and deletions and a checker page that works offline. An outside timestamp over the seals comes after it.
- The exact dial: the map as it stood on a chosen day, and what changed since the last visit. Built (#155, #165).
- Cover grants: a holder opens one project to a named colleague, and access ends on its own date. Built (#161, #169), also on the Node build without stem.
- Deletion runs: everything about a name, a project or a stretch of time goes after a dry run, with a receipt. Built (#209, [deletion.md](deletion.md)) as a script and an API; the explorer has no page for it yet.
- Retention per district and legal hold. Both wait for the owner's approval before merge.
- The handover walk with its three counts. Built (#201) as a walk from note to note; leading it across the map comes later.
- Questions of the checklist worded by dreaming, and taking notes over into one's own memory.

## Open decisions

- How memory is shared between people: who owns a note written at work, and whether two named admins together may open a district in an emergency. Sharing has started with cover.
- Which outside timestamp service to use (RFC 3161).
