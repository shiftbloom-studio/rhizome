// SPDX-License-Identifier: MIT
//
// The export as a folder of Markdown files that opens in Obsidian: one file per note, claim and conversation, with
// links between them. Links go by file name, so every name occurs once in the whole folder and no name holds a
// character that a file system or an Obsidian link does not take.

type Row = Record<string, unknown>;
const rows = (v: unknown): Row[] => (Array.isArray(v) ? (v as Row[]) : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const day = (v: unknown): string => str(v).slice(0, 10);

/** A zip counts its files in 16 bits. */
const MAX_FILES = 65_535;
/** Characters of a note that make its file name. Four bytes each at most, so a name stays under 255 bytes. */
const NAME_CHARS = 56;
/** Names Windows keeps for devices, also with an ending. */
const DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;

/** Text as a file or folder name: no separators, nothing Windows refuses, nothing a wikilink reads as syntax. */
export function fileName(text: string, fallback: string): string {
  const flat = text.toWellFormed().normalize("NFC").replace(/[\s\p{Z}]+/gu, " ").replace(/[\p{C}\\/:*?"<>|#^[\]%`]/gu, "").replace(/ +/g, " ").trim();
  let cut = [...flat].slice(0, NAME_CHARS).join("");
  // Whole words, unless there is only one.
  if (cut.length < flat.length && cut.lastIndexOf(" ") > 20) cut = cut.slice(0, cut.lastIndexOf(" "));
  const name = cut.replace(/^[.\s-]+|[.,;\s]+$/g, "");
  return !name ? fallback : DEVICE.test(name) ? `_${name}` : name;
}

function folderOf(scope: string): string {
  const [kind, ...rest] = scope.split(":");
  const name = fileName(rest.join(":"), "unnamed");
  return kind === "project" ? `projects/${name}` : kind === "agent" ? `agents/${name}` : "profile";
}

/** Words between a file and the one it links to. `supports` runs from the reason to the decision. */
const LINK: Record<string, string> = {
  similar: "Says something similar to", supersedes: "Replaces", contradicts: "Contradicts", derived_from: "Taken from", merged_into: "Says the same as",
  reworded_from: "Reworded from", rolls_up: "Sums up", supports: "A reason for", because: "Because of", led_to: "Led to", part_of: "Part of",
  refines: "Makes more precise", same_as: "The same as", blocked_by: "Blocked by", depends_on: "Written after reading",
};
const linkWords = (kind: string) => LINK[kind] ?? (kind.charAt(0).toUpperCase() + kind.slice(1)).replaceAll("_", " ");

/** YAML properties. A JSON string is a valid YAML string, so no value can end the block or start a new key. */
function head(props: Record<string, string>): string {
  const lines = Object.entries(props).filter(([, v]) => v).map(([k, v]) => `${k}: ${/^\d{4}-\d\d-\d\d$/.test(v) ? v : JSON.stringify(v)}`);
  return `---\n${lines.join("\n")}\n---\n\n`;
}

/** What was said, whatever form the client saved it in. */
function spoken(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content) && content.every((p) => typeof (p as Row | null)?.text === "string")) return content.map((p) => str((p as Row).text)).join("\n\n");
  return fenced(content);
}
/** JSON as a code block, with a fence longer than any run of backticks inside. */
function fenced(value: unknown): string {
  const json = JSON.stringify(value, null, 2) ?? "";
  const fence = "`".repeat(Math.max(3, ...[...json.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${fence}json\n${json}\n${fence}`;
}

interface Doc {
  id: string;
  folder: string;
  name: string;
  props: Record<string, string>;
  body: string;
  links: Map<string, Set<string>>;
}

/** Path and text of every file. `data` is what api.exportAll() answers. */
export function vaultFiles(data: Record<string, unknown>): Map<string, string> {
  const docs = new Map<string, Doc>();
  // Mac and Windows take "Tea" and "tea" for the same file.
  const taken = new Set<string>(["start here"]);
  const add = (id: string, folder: string, wanted: string, props: Record<string, string>, body: string): Doc => {
    const tail = id.replace(/[^a-zA-Z0-9]/g, "").slice(-6);
    let name = wanted;
    for (let n = 1; taken.has(name.toLowerCase()); n++) name = `${wanted} ${tail}${n > 1 ? ` ${n}` : ""}`.trim();
    taken.add(name.toLowerCase());
    const doc = { id, folder, name, props, body, links: new Map<string, Set<string>>() };
    docs.set(id, doc);
    return doc;
  };
  // A row without a file of its own, and the file that stands for it.
  const standsFor = new Map<string, string>();
  const link = (src: string, dst: string, kind: string) => {
    const [from, to] = [standsFor.get(src) ?? src, standsFor.get(dst) ?? dst];
    const doc = docs.get(from);
    if (!doc || from === to || !docs.has(to)) return;
    const words = linkWords(kind);
    doc.links.set(words, (doc.links.get(words) ?? new Set()).add(to));
  };

  const items = rows(data.items);
  const notes = items.filter((i) => i.kind === "note");
  for (const i of items) if (i.kind === "chunk" && i.episodeId) standsFor.set(str(i.id), str(i.episodeId));
  // A note is often kept as a claim in the same words too: the note's file stands for both.
  const said = (scope: unknown, text: unknown, state: unknown) => JSON.stringify([scope, str(text).trim(), state]);
  const noted = new Map(notes.map((n) => [said(n.scope, n.content, n.status), str(n.id)]));
  const atoms = rows(data.atoms);
  for (const a of atoms) {
    const same = noted.get(said(a.scope, a.claim, a.state));
    if (same) standsFor.set(str(a.id), same);
  }
  const claims = atoms.filter((a) => !standsFor.has(str(a.id)));
  const conversations = rows(data.conversations);

  // Notes that no longer hold keep their file, in a folder of their own.
  const place = (scope: string, state: string) => `${folderOf(scope)}${state === "superseded" || state === "archived" ? "/earlier" : ""}`;
  for (const n of notes) {
    const status = str(n.status) || "active";
    add(str(n.id), place(str(n.scope), status), fileName(str(n.content), `Note ${str(n.id).slice(-6)}`), {
      scope: str(n.scope), kind: str(n.noteKind) || "note", status, trust: str(n.trust), agent: str(n.agent), provider: str(n.provider),
      created: day(n.tEvent), valid_from: day(n.validFrom), valid_to: day(n.validTo), rhizome_id: str(n.id),
    }, str(n.content));
  }
  for (const a of claims) {
    const status = str(a.state) || "active";
    add(str(a.id), place(str(a.scope), status), fileName(str(a.claim), `Claim ${str(a.id).slice(-6)}`), {
      scope: str(a.scope), kind: "claim", status, trust: str(a.trust), agent: str(a.agent), provider: str(a.provider),
      created: day(a.recordedAt), valid_from: day(a.validFrom), valid_to: day(a.validTo), rhizome_id: str(a.id),
    }, str(a.claim));
  }
  for (const c of conversations) {
    const raw = (c.raw ?? null) as Row | null;
    const kept = () => items.filter((i) => i.kind === "chunk" && i.episodeId === c.id).map((i) => str(i.content)).join("\n\n");
    const body = raw === null ? kept()
      : Array.isArray(raw.messages) ? rows(raw.messages).map((m) => `**${str(m.role) || "message"}**\n\n${spoken(m.content)}`).join("\n\n")
      : typeof raw.text === "string" ? raw.text : fenced(raw);
    add(str(c.id), `${folderOf(str(c.scope))}/conversations`, `${day(c.at)} ${fileName(str(c.agent), "conversation")}`.trim(), {
      scope: str(c.scope), kind: "conversation", agent: str(c.agent), provider: str(c.provider), created: day(c.at), rhizome_id: str(c.id),
    }, body);
  }

  for (const l of rows(data.links)) link(str(l.src), str(l.dst), str(l.kind));
  for (const n of notes) if (n.episodeId) link(str(n.id), str(n.episodeId), "derived_from");
  for (const a of atoms) {
    if (a.episode) link(str(a.id), str(a.episode), "derived_from");
    if (a.supersededBy) link(str(a.supersededBy), str(a.id), "supersedes");
    for (const l of rows(a.links)) link(str(a.id), str(l.to), str(l.rel));
  }

  for (const b of rows(data.blocks)) {
    add(`block:${str(b.scope)}:${str(b.label)}`, folderOf(str(b.scope)), `Summary ${fileName(`${str(b.scope).replace(/^\w+:/, "")} ${str(b.label)}`, "")}`.trim(), {
      scope: str(b.scope), kind: "summary", created: day(b.updatedAt),
    }, str(b.value));
  }
  const loops = Map.groupBy(rows(data.loops), (l) => str(l.scope));
  for (const [scope, open] of loops) {
    const lines = open.map((l) => `- [${l.closedAt ? "x" : " "}] ${str(l.content).replace(/\s*\n\s*/g, " ")}${l.dueAt ? ` (due ${day(l.dueAt)})` : ""}${l.outcome ? `: ${str(l.outcome).replace(/\s*\n\s*/g, " ")}` : ""}`);
    add(`loops:${scope}`, folderOf(scope), `Left to do in ${fileName(scope.replace(/^\w+:/, ""), "")}`, { scope, kind: "to do" }, lines.join("\n"));
  }

  const to = (d: Doc) => `[[${d.name}${d.name.includes(".") ? ".md" : ""}]]`;
  const out = new Map<string, string>();
  for (const d of docs.values()) {
    const linked = [...d.links].flatMap(([words, ids]) => [...ids].map((id) => `- ${words} ${to(docs.get(id)!)}`));
    out.set(`${d.folder}/${d.name}.md`, `${head(d.props)}${d.body.toWellFormed().trimEnd()}\n${linked.length ? `\n## Links\n\n${linked.join("\n")}\n` : ""}`);
  }
  const n = (count: number, one: string) => `${count.toLocaleString("en")} ${count === 1 ? one : `${one}s`}`;
  const folders = [...Map.groupBy(docs.values(), (d) => d.folder.split("/").slice(0, d.folder.startsWith("profile") ? 1 : 2).join("/"))].sort(([a], [b]) => a.localeCompare(b));
  out.set("Start here.md", `Your rhizome memory, saved on ${day(data.exportedAt)}: ${n(notes.length, "note")}${claims.length ? `, ${n(claims.length, "further claim")}` : ""} and ${n(conversations.length, "conversation")}.

To open it in Obsidian, choose "Open folder as vault" and pick this folder. The links between notes show in the graph view.

${folders.map(([folder, own]) => `- ${folder}: ${n(own.length, "file")}`).join("\n")}

Notes that were replaced or archived are in the folders called "earlier". Rules, walls, the dream journal and the activity log are in the JSON export only.
`);
  return out;
}

/** The files as one zip. */
export async function vaultZip(data: Record<string, unknown>): Promise<Uint8Array<ArrayBuffer>> {
  const { strToU8, zipSync } = await import("fflate");
  const files = vaultFiles(data);
  if (files.size > MAX_FILES) throw new Error(`${files.size.toLocaleString("en")} files do not fit into one zip. The JSON export has no such limit`);
  return zipSync(Object.fromEntries([...files].map(([path, text]) => [path, strToU8(text)])));
}
