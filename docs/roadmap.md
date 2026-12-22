# Roadmap: people first

rhizome started as memory for AI agents. The next step is to make it useful to a person on their own, with or without an agent. That rests on two ideas, both still **planned**:

- **Handover.** When a role changes hands, the next person reads what the previous one knew. They walk through it on the map, see where each note came from, and get a list of what is still missing. The first use is cover during an absence.
- **As of.** Every decision keeps its reasons, and its owner is asked when one of them changes. The map can be read as it stood on any day, with proof from a hash chain, a daily seal and an outside timestamp.

The work comes in waves. This page lists the state of each piece.

## Wave 1: groundwork

| Piece | State |
| --- | --- |
| A folder of Markdown and text files comes in as dated notes, with one journal entry per import and "Take back" | PR #136 (in review) |
| PDF and DOCX text, on the Worker and on Node | built. The browser reads the files (`web/src/documents.ts`), then `importFiles` takes the text |
| Mail exports (mbox, eml), one note per message with its date | built, same path |
| `MODELS=off` runs rhizome without any model | merged (#137) |
| Touch log: the order notes are read and written in | merged (#135) |
| Export sections: links, the dream journal, the ledger | merged (#134) |
| The whole memory as one HTML file that opens offline | PR #138 (open) |
| Map at a million notes: cells with stable ids and stored sites, an overview that is not sent note by note, leaves that load when a district opens | server side merged (#141, `src/map.ts`); the explorer still draws from the graph endpoint |
| Decisions keep their reasons: a link kind (`supports`), one question when a reason changes, links in the export, reasons through MCP, a decision card in the explorer | merged (#151, #152, #157) |
| The holder's checklist: what somebody else would find in a project and what they would miss, for the holder alone | in review (`src/checklist.ts`). It shares nothing; the walk of the next person will read what was left for them |
| Typed or reported: every note says whether the person typed it or an agent reported it | merged (#153): `saidBy` on every note, in the export and as a reading of the map. The map cells (`src/map.ts`) do not count it yet |

## Wave 2 and later

- A hash chain over every write, with a seal for each day. Built, together with receipts for notes and deletions and a checker page that works offline. An outside timestamp over the seals comes after it.
- The exact dial: the map as it stood on a chosen day, and what changed since the last visit. Built.
- Cover grants: a holder opens one district to a named colleague, and access ends on its own date. It has to work on the Node build without stem.
- Retention per district and legal hold. Both wait for the owner's approval before merge.
- The handover walk with its three counts, questions of the checklist worded by dreaming, and taking notes over into one's own memory.

## Open decisions

- How memory is shared between people: who owns a note written at work, whether two named admins together may open a district in an emergency, and whether sharing starts with cover.
- Which outside timestamp service to use (RFC 3161).
