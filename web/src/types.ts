// SPDX-License-Identifier: MIT

export type NodeType = "note" | "episode" | "entity";

export interface GraphNode {
  id: string;
  type: NodeType;
  label: string;
  scope: string | null;
  kind: string | null;
  trust: string | null;
  status: string | null;
  importance: number;
  agent: string | null;
  provider: string | null;
  t: string | null;
  /** Notes only: when dreaming last read the note, or null when it never has. Absent on older servers. */
  dreamed_at?: string | null;
  /** Notes only: typed by the person, from a folder they brought in, kept from a website, or reported by an agent. Absent on older servers. */
  said_by?: "user" | "file" | "website" | "agent";
  weight: number;
  /** The topic it stands on, where the server places it (large memories). */
  topic?: string;
  /** Notes only: a summary dreaming wrote from other notes, or the key statement of its topic. Absent on single notes. */
  floor?: Floor;
  /** Notes only, when the map is compared with an earlier time: new or reworded since then. */
  changed?: boolean;
  /** Only on marks of a large memory's overview: how many notes this leaf stands for. */
  stands?: number;
}

/** The floors above the ground (src/floors.ts). */
export type Floor = "summary" | "statement";

/** What a building holds on one of them; its own counts include these notes. */
export type FloorPart = Pick<MapCell, "notes" | "states" | "sources" | "ages" | "from" | "to" | "changed">;

/** A cell of the map (src/map.ts): a scope, a topic in it, or the notes of one kind on a topic, with counts. */
export interface MapCell {
  id: string;
  parent: string | null;
  level: "scope" | "topic" | "building";
  scope: string;
  topic?: string;
  kind?: string;
  label: string;
  ord: number;
  site: [number, number];
  /** Only on scopes: where the explorer drew it on an earlier visit. */
  placed?: boolean;
  notes: number;
  states: Record<string, number>;
  sources: Record<string, number>;
  kinds?: Record<string, number>;
  /** Notes by whose hand they are in. Absent as of a past day and on older servers. */
  said?: Partial<Record<NonNullable<GraphNode["said_by"]>, number>>;
  ages: { month: number; half: number; year: number; older: number };
  from: string;
  to: string;
  /** Only on buildings with summaries. */
  floors?: Partial<Record<Floor, FloorPart>>;
  top: string[];
  /** When the map is compared with an earlier time: how many of its notes are new or reworded since then. */
  changed?: number;
}

export interface MapAnswer {
  cells: MapCell[];
  /** The key statements with their words. Absent on older servers. */
  statements?: GraphNode[];
  /** The first moment anything stood on the map, on each clock. */
  first: { known: string | null; true: string | null };
}

/** A line below ground: a thing that notes on several topics mention, with how many mention it on each. */
export interface MapLine {
  id: string;
  label: string;
  notes: number;
  stops: { scope: string; topic: string; notes: number }[];
}
export interface MapLines {
  lines: MapLine[];
  /** The counts are scaled up from a sample. */
  about: boolean;
}

export interface GraphEdge {
  source: string;
  target: string;
  kind: string;
  weight: number;
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  truncated: boolean;
}

export interface Stats {
  episodes: number;
  items: number;
  notes: number;
  blocks: number;
  pendingVectors: number;
  stalledVectors: number;
  disputed: number;
  superseded: number;
  archived: number;
  entities: number;
  links: number;
  pendingJobs: number;
  failedJobs: number;
  lastReflection: string | null;
  /** Current claims with typed fields. Absent while atoms are off. */
  atoms?: number;
  bytes: number;
  /** MODELS=off on this instance: no model is called. */
  modelsOff?: boolean;
  /** Only while work waits for a daily limit of the instance's own models. */
  limited?: { reason: "volume" | "imports" | "conversations"; conversations: number; other: number; vectors: number; until: string };
  /** Only with dreamers on: background work that waits for the person's own machine. */
  compute?: {
    mode: "on" | "only";
    jobs_waiting: number;
    /** Only with INGESTION=dreamer: texts found by their words alone until a dreamer made their vectors. */
    texts_waiting?: number;
    /** Jobs whose answers could not be used: they wait for another model or dreamer version. */
    stuck: number;
    open: number;
    /** Kinds of work no dreamer of the person can do (only with mode "only"), and why. */
    unserved: { class: string; open: number; why: string; needs_context?: number; largest_context?: number }[];
    dreamers: { name: string; model: string | null; version: string | null; last_seen: string; exam: string; thoughts_done: number; holding: number; holding_since: string | null; timed_out: number }[];
  };
  /** Questions in the journal that wait for the person, from dreaming or about a changed reason. */
  questions?: number;
  /** Only with dreaming on: today's work and cost, and whether it holds back. */
  dreaming?: {
    today: { groups: number; changes: number; rejected: number; tokens_in: number; tokens_out: number };
    daily_limit: number | null;
    resting: boolean;
    paused: boolean;
    /** Questions that wait for the person. */
    questions: number;
    passes: number;
    last_pass_done: string | null;
  };
}

export interface Me {
  email: string;
  linked: boolean;
  userId?: string;
  /** POST here to sign out (here and at stem). */
  signOut?: string | null;
  /** The person's account page at stem: passkeys, devices, apps with access. */
  account?: string | null;
  stats?: Stats;
  scopes?: string[];
  /** Projects can be shared here (docs/sharing.md). */
  sharing?: boolean;
  /** Standing orders are on (docs/standing-orders.md). */
  orders?: boolean;
}

export interface MemoryItem {
  id: string;
  kind: "chunk" | "note" | "atom";
  scope: string;
  content: string;
  noteKind: string | null;
  trust: string;
  agent: string;
  provider: string;
  episodeId: string | null;
  tEvent: string;
  status: string;
  origin: string;
  /** Notes only: typed by the person, from a folder they brought in, kept from a website, or reported by an agent. */
  saidBy?: "user" | "file" | "website" | "agent" | null;
  importance: number;
  confirmations: number;
  supersededBy: string | null;
  /** Interim notes only: from when on agents no longer get it. */
  fadesAt?: string;
  score?: number;
}

export interface SearchResult {
  items: MemoryItem[];
  tookMs: number;
  totalMs: number;
  sources: Record<string, number>;
  scopes: string[];
}

export interface Neighbour {
  id: string;
  direction: "in" | "out";
  kind: string;
  weight: number;
  type: string;
  label: string | null;
  scope: string | null;
  status: string | null;
  trust: string | null;
  /** When the two were connected. */
  at?: string;
  /** The reader's own notes only: whose hand the other note is in, and the agent that wrote it down. */
  saidBy?: MemoryItem["saidBy"];
  agent?: string;
}

/** One connector that was given a memory (only with the ledger on). */
export interface Delivery {
  agent: string;
  provider: string;
  firstAt: string;
  lastAt: string;
  times: number;
  /** When it was told that the memory changed or was deleted. */
  correctedAt: string | null;
}

/** A note a decision rests on. */
export interface Reason {
  id: string;
  content: string;
  scope: string;
  status: string;
  /** An earlier version the decision was kept with; the current one is a reason too. */
  earlier: boolean;
}

/** One claim on the way to another one, or on the way from it (src/atom-path.ts). */
export interface PathStep {
  id: string;
  rel: string;
  /** The claim it belongs to. */
  from: string;
  depth: number;
  label: string;
  status: string;
  at: string;
  setBy: string;
}

/** How a claim came about and what came of it, each step right behind the one it belongs to. */
export interface ClaimPath {
  causes: PathStep[];
  results: PathStep[];
  more: boolean;
}

/** How many claims stand where, by one of their fields (src/atom-counts.ts). */
export interface FieldCounts {
  fields: { key: string; description: string }[];
  field: string | null;
  values: { value: string; label: string; claims: number }[];
  others: number;
  places: { cell: string; scope: string; topic: string; label: string; counts: Record<string, number> }[];
}

export interface ClaimPage {
  claims: { id: string; claim: string; mode: string; at: string }[];
  more: boolean;
}

/** One claim with typed fields (docs/atoms.md). */
export interface Atom {
  id: string;
  scope: string;
  claim: string;
  mode: string;
  holder: string;
  trust: string;
  sensitivity: string;
  sphere: string;
  machine: string | null;
  state: string;
  occurredAt: string;
  precision: string;
  validFrom: string | null;
  validTo: string | null;
  agent: string;
  provider: string;
  /** What wrote it: an agent, the extraction, or "backfill" for fields added to an older note. */
  producer: string;
  confirmations: number;
  accessCount: number;
  /** Every other field, each with its values. */
  fields: Record<string, unknown[]>;
  linked: { id: string; rel: string; direction: "in" | "out"; type: string; label: string; scope: string; status: string | null }[];
}

export type Detail =
  | { type: "atom"; atom: Atom; path: ClaimPath; deliveredTo?: Delivery[] }
  | { type: "note" | "chunk"; item: MemoryItem; neighbours: Neighbour[]; entities: { id: string; name: string; type: string }[]; accessCount: number; deliveredTo?: Delivery[]; reasons?: Reason[]; questions?: DreamChange[]; /** How this note changed, oldest first: answers to a changed reason, and what dreaming replaced it for. */ trail?: DreamChange[]; path?: ClaimPath }
  | {
      type: "episode";
      episode: { id: string; scope: string; agent: string; provider: string; model: string | null; tEvent: string; chars: number; messages: { role: string; content: string }[] | null; text: string | null };
      neighbours: Neighbour[];
      entities: { id: string; name: string; type: string }[];
    }
  | {
      type: "entity";
      entity: { id: string; name: string; type: string; mentions: number; firstSeen: string; lastSeen: string };
      mentions: { id: string; label: string; scope: string; type: string; t: string }[];
    };

export interface Block {
  scope: string;
  label: string;
  value: string;
  description: string | null;
  charLimit: number;
  version: number;
  updatedAt: string;
  updatedBy: string;
}

export interface Wall {
  name: string;
  scopes: string[];
}

export interface Held {
  id: number;
  itemId: string;
  content: string;
  kind: string | null;
  status: string;
  from: string;
  to: string;
  via: string;
  at: string;
}

/** A key that opens this memory. Times are epoch ms. */
export interface AccessKey {
  client: string;
  /** First 10 characters of the key. */
  prefix: string;
  name: string;
  label: string | null;
  grants: { read: string[]; write: string[]; compute?: boolean };
  createdAt: number;
  expiresAt: number | null;
  lastUsedAt: number | null;
  /** Name of the admin who issued it, when that is known. */
  issuedBy: string | null;
  waiting: boolean;
}

export interface AccessKeys {
  /** The server's COMPANY setting, or null. */
  company: string | null;
  keys: AccessKey[];
  /** Changes of this person's address or stem account that admins asked for. `value` is null when the address is removed or the account goes to another memory. */
  changes: { id: string; kind: "email" | "stem"; value: string | null; requestedAt: number; requestedBy: string; lapsesAt: number }[];
}

export interface StandingOrder {
  id: string;
  scope: string;
  says: string;
  action: "deny" | "ask" | "warn";
  state: "active" | "proposed" | "disabled";
  createdBy: string;
  createdAt: string;
  strikes: number;
}

export interface Strike {
  order: string;
  at: string;
  client: string;
  /** The agent's name; null when its connector is gone. */
  agent: string | null;
  tool: string;
  action: "deny" | "ask" | "warn";
}

/** One change dreaming made to the memory (the dream journal). */
/** What moving a note to the profile would do. */
export interface MovePreview {
  from: string;
  /** The note and its other versions. */
  notes: number;
  conversations: number;
  /** Notes that stay in the project although their conversation leaves it. */
  others: number;
  /** Summaries of dreaming that quote it: deleted. */
  summaries: number;
  /** What stays in the project and says the same. */
  alike: { id: string; type: "note" | "block" | "loop" | "order" | "atom"; label: string }[];
}

export interface DreamChange {
  seq: number;
  at: string;
  run: number | null;
  /** "import" is no dreaming: a folder the person brought in, listed so it can be taken back. */
  /** "move" is no dreaming either: a note the person moved out of a project to the profile. */
  /** "reason" is a question about a decision: one of its reasons was replaced or forgotten. */
  action: "merge" | "supersede" | "rewrite" | "kind" | "rollup" | "import" | "reason" | "move" | "relate";
  /** The note that changed: the dropped, replaced, reworded or re-filed note, or the new summary. */
  note: string;
  /** The note that was kept or took its place, or the earlier wording. */
  other: string | null;
  scope: string;
  /** One sentence from the model on why. */
  reason: string | null;
  model: string | null;
  before: string | null;
  after: string | null;
  members?: string[];
  /** Links between memories only: how `note` relates to `other`. */
  relation?: string;
  /** Imports only: the folder, how many of its files were read, the notes they added and the ones already here. `kept`: notes a take-back left (other notes were merged into them). */
  import?: { name: string; from?: string; files: number; added: number; skipped: number; kept?: number };
  /** Moves only: the project the note was in, and how many conversations left it too. */
  move?: { from: string; conversations: number };
  undone_at: string | null;
  can_undo: boolean;
  /** Why a change that was made cannot be taken back any more. */
  undo_blocked?: string;
  /** Absent or "done": a change that was made. Anything else is a question dreaming asked, not a change. */
  state?: "done" | "asked" | "accepted" | "declined" | "expired";
  /** Questions only: why dreaming did not decide this by itself. */
  blocked?: string;
  /** Changed reasons only: the text of the decision (`note`), and the id of the reason as it was (its text is `before`). Without `was` the reason was forgotten. */
  decision?: string | null;
  was?: string;
  /** Answered with other words: the id and the text of the new decision. */
  made?: string;
  revised?: string | null;
  /** Answered questions: when. */
  answered_at?: string;
  /** A question the person can still answer here. */
  can_answer?: boolean;
}

/** The holder's checklist for one project (src/checklist.ts). */
export type FindingKind = "name" | "why" | "reported" | "loop" | "reason" | "quiet" | "conflict";

export interface Finding {
  kind: FindingKind;
  /** The id of the note or loop it is about, or the name in small letters. */
  ref: string;
  text: string;
  /** Names: how many notes use it. */
  notes?: number;
  /** A quiet project: the date of its newest note. */
  at?: string;
  /** Contradictions: the other note. */
  other?: { id: string; text: string };
}

export interface ChecklistPage {
  projects: string[];
  project: {
    scope: string;
    finds: { notes: number; decisions: number; topics: string[]; from: string | null; to: string | null };
    /** Set when the lists were made from the newest notes only. */
    newest?: number;
    lists: Record<"names" | "source" | "open" | "conflict", { items: Finding[]; more: boolean }>;
    settled: { kind: FindingKind; ref: string; text: string; as: "handed" | "dismissed"; why: string | null; at: string }[];
  } | null;
}
