// SPDX-License-Identifier: MIT
//
// SQLite schema of one person's memory (inside their Durable Object).
// Migrations run in order and are recorded in `meta.schema_version`.

/**
 * One clock of the map's spans (migration 23): where a note's time on that clock starts and ends, and
 * whether it counts there at all. `r` is the row's prefix ("new.", "old." or ""). The same rules in
 * src/as-of.ts pick the notes themselves.
 */
const CLOCKS = {
  known: {
    counts: (r: string) => `${r}status != 'archived' AND (${r}status != 'superseded' OR ${r}expired_at IS NOT NULL)`,
    start: (r: string) => `COALESCE(${r}known_from, ${r}created_at)`,
    seen: (r: string) => `COALESCE(${r}known_from, ${r}created_at)`,
    end: (r: string) => `CASE WHEN ${r}status = 'superseded' THEN ${r}expired_at END`,
    of: ["created_at", "known_from", "expired_at"],
  },
  true: {
    counts: (r: string) => `${r}status != 'archived' AND (${r}status != 'superseded' OR ${r}valid_to IS NOT NULL)`,
    // No start but an end ("until March") means the start is unknown: before every other time.
    start: (r: string) => `COALESCE(${r}valid_from, CASE WHEN ${r}valid_to IS NULL THEN ${r}t_event ELSE -9000000000000000 END)`,
    seen: (r: string) => `COALESCE(${r}valid_from, ${r}t_event)`,
    end: (r: string) => `${r}valid_to`,
    of: ["valid_from", "valid_to", "t_event"],
  },
};
function spanTriggers(clock: keyof typeof CLOCKS): string {
  const c = CLOCKS[clock];
  // One bucket is 2^31 ms (24.9 days), so the bucket of a time is a shift; 1 << 30 stands for "no end".
  const cols = (r: string) => `'${clock}', ${r}scope, ${r}topic, COALESCE(${r}note_kind, 'note'), ${r}trust, ${c.start(r)} >> 31, COALESCE(MAX(${c.start(r)}, ${c.end(r)}) >> 31, 1 << 30)`;
  const add = `INSERT INTO map_spans (clock, scope, topic, kind, source, b_from, b_to, n, t_min, t_max)
      SELECT ${cols("new.")}, 1, ${c.seen("new.")}, ${c.seen("new.")} WHERE ${c.counts("new.")}
      ON CONFLICT DO UPDATE SET n = n + 1, t_min = MIN(t_min, excluded.t_min), t_max = MAX(t_max, excluded.t_max);`;
  const key = `(clock, scope, topic, kind, source, b_from, b_to) = (${cols("old.")})`;
  const drop = `UPDATE map_spans SET n = n - 1 WHERE ${key} AND ${c.counts("old.")};
    DELETE FROM map_spans WHERE ${key} AND n <= 0;`;
  const of = ["scope", "topic", "note_kind", "trust", "status", ...c.of];
  return `
  INSERT INTO map_spans (clock, scope, topic, kind, source, b_from, b_to, n, t_min, t_max)
    SELECT ${cols("")}, COUNT(*), MIN(${c.seen("")}), MAX(${c.seen("")})
    FROM items WHERE kind = 'note' AND ${c.counts("")} GROUP BY 1, 2, 3, 4, 5, 6, 7;
  CREATE TRIGGER map_${clock}_ai AFTER INSERT ON items WHEN new.kind = 'note' BEGIN
    ${add}
  END;
  CREATE TRIGGER map_${clock}_ad AFTER DELETE ON items WHEN old.kind = 'note' BEGIN
    ${drop}
  END;
  CREATE TRIGGER map_${clock}_au AFTER UPDATE OF ${of.join(", ")} ON items
  WHEN new.kind = 'note' AND (${of.slice(0, 4).map((k) => `old.${k} IS NOT new.${k}`).join(" OR ")}
    OR (${c.counts("old.")}) IS NOT (${c.counts("new.")}) OR ${c.start("old.")} IS NOT ${c.start("new.")} OR ${c.end("old.")} IS NOT ${c.end("new.")}) BEGIN
    ${drop}
    ${add}
  END;`;
}

export const MIGRATIONS: string[] = [
  // 1: episodes, searchable items, blocks, vector outbox, audit log
  `
  CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE episodes (
    id         TEXT PRIMARY KEY,
    scope      TEXT NOT NULL,
    session_id TEXT,
    client_id  TEXT NOT NULL,
    agent      TEXT NOT NULL,
    provider   TEXT NOT NULL,
    model      TEXT,
    t_event    INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    r2_key     TEXT NOT NULL,
    chars      INTEGER NOT NULL,
    preview    TEXT NOT NULL
  );
  CREATE INDEX episodes_scope_time ON episodes (scope, t_event DESC);

  -- Everything recall can return: episode chunks and notes.
  CREATE TABLE items (
    id            TEXT PRIMARY KEY,
    kind          TEXT NOT NULL CHECK (kind IN ('chunk', 'note')),
    episode_id    TEXT REFERENCES episodes (id) ON DELETE CASCADE,
    scope         TEXT NOT NULL,
    content       TEXT NOT NULL,
    note_kind     TEXT,
    trust         TEXT NOT NULL,
    client_id     TEXT NOT NULL,
    agent         TEXT NOT NULL,
    provider      TEXT NOT NULL,
    model         TEXT,
    t_event       INTEGER NOT NULL,
    created_at    INTEGER NOT NULL,
    access_count  INTEGER NOT NULL DEFAULT 0,
    last_accessed INTEGER
  );
  CREATE INDEX items_scope_time ON items (scope, t_event DESC);
  CREATE INDEX items_episode ON items (episode_id);

  CREATE VIRTUAL TABLE items_fts USING fts5 (
    content,
    content = 'items',
    content_rowid = 'rowid',
    tokenize = 'unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER items_ai AFTER INSERT ON items BEGIN
    INSERT INTO items_fts (rowid, content) VALUES (new.rowid, new.content);
  END;
  CREATE TRIGGER items_ad AFTER DELETE ON items BEGIN
    INSERT INTO items_fts (items_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
  END;
  CREATE TRIGGER items_au AFTER UPDATE OF content ON items BEGIN
    INSERT INTO items_fts (items_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
    INSERT INTO items_fts (rowid, content) VALUES (new.rowid, new.content);
  END;

  -- Working memory, always injected into the system prompt (Letta-style blocks).
  CREATE TABLE blocks (
    scope       TEXT NOT NULL,
    label       TEXT NOT NULL,
    value       TEXT NOT NULL,
    description TEXT,
    char_limit  INTEGER NOT NULL,
    version     INTEGER NOT NULL DEFAULT 1,
    updated_at  INTEGER NOT NULL,
    updated_by  TEXT NOT NULL,
    PRIMARY KEY (scope, label)
  );

  -- Pending Vectorize writes. Drained by the alarm so the index converges with SQLite.
  CREATE TABLE outbox (
    seq        INTEGER PRIMARY KEY AUTOINCREMENT,
    op         TEXT NOT NULL CHECK (op IN ('upsert', 'delete')),
    item_id    TEXT NOT NULL,
    attempts   INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  -- Who read and wrote what. Shown in the memory explorer later.
  CREATE TABLE audit (
    seq       INTEGER PRIMARY KEY AUTOINCREMENT,
    at        INTEGER NOT NULL,
    client_id TEXT NOT NULL,
    action    TEXT NOT NULL,
    detail    TEXT
  );
  CREATE INDEX audit_time ON audit (at DESC);
  `,
  // 2: background intelligence: lifecycle, importance, local embeddings, links, entities, jobs
  `
  ALTER TABLE items ADD COLUMN status TEXT NOT NULL DEFAULT 'active'; -- active | disputed | superseded | archived
  ALTER TABLE items ADD COLUMN superseded_by TEXT;
  ALTER TABLE items ADD COLUMN origin TEXT NOT NULL DEFAULT 'agent'; -- agent | extracted | reflection | user | import
  ALTER TABLE items ADD COLUMN importance REAL NOT NULL DEFAULT 0.5;
  ALTER TABLE items ADD COLUMN confirmations INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE items ADD COLUMN updated_at INTEGER;
  CREATE INDEX items_status ON items (status, kind, scope);

  -- Embeddings kept next to the items: exact similarity for linking and
  -- deduplication without waiting for the vector index to catch up.
  CREATE TABLE embeddings (
    item_id TEXT PRIMARY KEY,
    model   TEXT NOT NULL,
    vec     BLOB NOT NULL
  );

  -- Typed edges between items and episodes: similar, derived_from, supersedes,
  -- contradicts, merged_into.
  CREATE TABLE links (
    src        TEXT NOT NULL,
    dst        TEXT NOT NULL,
    kind       TEXT NOT NULL,
    weight     REAL NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (src, dst, kind)
  );
  CREATE INDEX links_dst ON links (dst);

  -- Things the memory talks about: people, projects, tools, devices, orgs, concepts.
  CREATE TABLE entities (
    id         TEXT PRIMARY KEY,
    key        TEXT NOT NULL UNIQUE,
    name       TEXT NOT NULL,
    type       TEXT NOT NULL,
    mentions   INTEGER NOT NULL DEFAULT 0,
    first_seen INTEGER NOT NULL,
    last_seen  INTEGER NOT NULL
  );

  -- Which item or episode mentions which entity.
  CREATE TABLE mentions (
    ref       TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    PRIMARY KEY (ref, entity_id)
  );
  CREATE INDEX mentions_entity ON mentions (entity_id);

  -- Background work: fact extraction per episode, reflection runs.
  CREATE TABLE jobs (
    seq        INTEGER PRIMARY KEY AUTOINCREMENT,
    kind       TEXT NOT NULL,
    ref        TEXT NOT NULL,
    attempts   INTEGER NOT NULL DEFAULT 0,
    not_before INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    last_error TEXT
  );
  CREATE INDEX jobs_due ON jobs (not_before);
  `,
  // 3: time-aware notes. valid_from/valid_to say when a fact was true in the
  // world, created_at/expired_at say when rhizome held the row as current. An
  // update closes the old note's interval; the old note itself stays.
  `
  ALTER TABLE items ADD COLUMN valid_from INTEGER; -- when the fact became true (defaults to t_event); NULL = unknown start
  ALTER TABLE items ADD COLUMN valid_to INTEGER;   -- when it stopped being true; NULL = still true
  ALTER TABLE items ADD COLUMN expired_at INTEGER; -- when rhizome stopped treating the row as current; NULL = current
  CREATE INDEX items_valid ON items (kind, valid_from);
  CREATE INDEX items_expired ON items (expired_at);

  -- Inserts that leave valid_from empty take the event time. A fact that came with
  -- only an end date ("until March") keeps an open, unknown start.
  CREATE TRIGGER items_valid_from AFTER INSERT ON items WHEN new.valid_from IS NULL AND new.valid_to IS NULL BEGIN
    UPDATE items SET valid_from = new.t_event WHERE rowid = new.rowid;
  END;

  -- Backfill, without a model: every row became true at its event time.
  UPDATE items SET valid_from = t_event WHERE valid_from IS NULL;
  -- Replaced and merged rows stopped being current when they were last touched.
  UPDATE items SET expired_at = COALESCE(updated_at, created_at) WHERE status = 'superseded' AND expired_at IS NULL;
  -- Only a real update (a supersedes edge) ends the old fact's validity. A merged
  -- duplicate is still true, it just lives on in its survivor, and the losing side
  -- of a dispute the person settled was never true, so both keep valid_to empty.
  UPDATE items SET valid_to = MAX(
      valid_from,
      COALESCE((SELECT n.valid_from FROM items n WHERE n.id = items.superseded_by), COALESCE(updated_at, created_at))
    )
    WHERE status = 'superseded' AND valid_to IS NULL
      AND EXISTS (SELECT 1 FROM links l WHERE l.kind = 'supersedes' AND l.dst = items.id AND l.src = items.superseded_by)
      AND NOT EXISTS (
        SELECT 1 FROM links c WHERE c.kind = 'contradicts'
          AND ((c.src = items.id AND c.dst = items.superseded_by) OR (c.dst = items.id AND c.src = items.superseded_by))
      );
  `,
  // 4: fact keys. Episode chunks are also found through the facts extracted
  // from them (recall feature "keys"). Keyed by the chunk's rowid.
  `
  CREATE VIRTUAL TABLE chunk_keys USING fts5 (
    keys,
    tokenize = 'unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER items_keys_ad AFTER DELETE ON items WHEN old.kind = 'chunk' BEGIN
    DELETE FROM chunk_keys WHERE rowid = old.rowid;
  END;
  `,
  // 5: walls. A wall groups project scopes of one client; a scope is behind at most one wall.
  `
  CREATE TABLE walls (
    scope      TEXT PRIMARY KEY,
    wall       TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX walls_wall ON walls (wall);
  `,
  // 6: held promotions. A fact from a walled conversation that would have left the
  // wall (usually for the profile) stays in its project until the person releases it.
  `
  CREATE TABLE promotions (
    seq         INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id     TEXT NOT NULL,
    from_scope  TEXT NOT NULL,
    to_scope    TEXT NOT NULL,
    via         TEXT NOT NULL,             -- extraction | remember | import
    state       TEXT NOT NULL DEFAULT 'held', -- held | released | dismissed
    created_at  INTEGER NOT NULL,
    decided_at  INTEGER
  );
  CREATE INDEX promotions_state ON promotions (state, seq);
  CREATE INDEX promotions_item ON promotions (item_id);
  `,
  // 7: which wall each conversation was given memory from (walls rule 2).
  // conversation is h:<client>:<handle> or c:<client> for calls without a handle.
  `
  CREATE TABLE wall_reads (
    conversation TEXT NOT NULL,
    wall         TEXT NOT NULL,
    scope        TEXT NOT NULL,
    last_at      INTEGER NOT NULL,
    PRIMARY KEY (conversation, wall)
  ) WITHOUT ROWID;
  CREATE INDEX wall_reads_time ON wall_reads (last_at);
  `,
  // 8: ledger. Which connector was given which memory, and whether it was told
  // that the memory changed since (see ledger.ts). One row per (memory, connector).
  `
  CREATE TABLE deliveries (
    item_id      TEXT NOT NULL,
    client_id    TEXT NOT NULL,
    agent        TEXT NOT NULL,
    provider     TEXT NOT NULL,
    scope        TEXT NOT NULL,
    first_at     INTEGER NOT NULL,
    last_at      INTEGER NOT NULL,
    times        INTEGER NOT NULL DEFAULT 1,
    corrected_at INTEGER,
    PRIMARY KEY (item_id, client_id)
  ) WITHOUT ROWID;
  CREATE INDEX deliveries_pending ON deliveries (client_id, corrected_at);
  `,
  // 9: open loops (see loops.ts). due_at works like a note's valid_from: the loop
  // applies from then on (NULL = the next time its scope is loaded); closed_at ends it.
  `
  CREATE TABLE loops (
    id         TEXT PRIMARY KEY,
    scope      TEXT NOT NULL,
    content    TEXT NOT NULL,
    due_at     INTEGER,
    client_id  TEXT NOT NULL,
    agent      TEXT NOT NULL,
    provider   TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    closed_at  INTEGER,
    closed_by  TEXT,
    outcome    TEXT
  );
  CREATE INDEX loops_open ON loops (scope, due_at) WHERE closed_at IS NULL;
  `,
  // 10: standing orders (src/orders.ts): rules the person stated, checked against
  // tool calls, and the calls they stopped. A strike keeps the tool name, never its input.
  `
  CREATE TABLE orders (
    id         TEXT PRIMARY KEY,
    scope      TEXT NOT NULL,
    says       TEXT NOT NULL,
    action     TEXT NOT NULL,              -- deny | ask | warn
    rule       TEXT NOT NULL,              -- JSON: the when clauses
    state      TEXT NOT NULL,              -- active | proposed | disabled
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX orders_scope ON orders (scope, state);

  CREATE TABLE order_strikes (
    seq       INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id  TEXT NOT NULL,
    at        INTEGER NOT NULL,
    client_id TEXT NOT NULL,
    tool      TEXT NOT NULL,
    action    TEXT NOT NULL,
    session   TEXT
  );
  CREATE INDEX order_strikes_order ON order_strikes (order_id, at);
  CREATE INDEX order_strikes_time ON order_strikes (at);
  `,
  // 11: records (src/records.ts). One typed row per note: what kind of thing it is about
  // (category, broader tags), how much and when, so recall and agents can list, count and
  // sum every note of a kind. The note stays the source of truth: when it is deleted or its
  // text changes, its record goes and the note is filed again. type 'none' marks a note the
  // model could not file, so it is not asked again until the note changes.
  `
  CREATE TABLE records (
    item_id     TEXT PRIMARY KEY,
    type        TEXT NOT NULL,             -- event | state | preference | other | none
    category    TEXT NOT NULL,
    tags        TEXT NOT NULL DEFAULT '',  -- broader labels, joined by " | " (also in record_tags)
    quantity    REAL,
    unit        TEXT,
    occurred_at INTEGER,                   -- when it happened or became true, if the note says
    model       TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX records_category ON records (category, occurred_at);

  -- The broader labels of each record, for lookups by label.
  CREATE TABLE record_tags (
    label   TEXT NOT NULL,
    item_id TEXT NOT NULL,
    PRIMARY KEY (label, item_id)
  ) WITHOUT ROWID;
  CREATE INDEX record_tags_item ON record_tags (item_id);
  CREATE TRIGGER records_tags_ad AFTER DELETE ON records BEGIN
    DELETE FROM record_tags WHERE item_id = old.item_id;
  END;

  -- Labels (categories and tags) with their embeddings, matched against the query.
  CREATE TABLE record_labels (
    label TEXT PRIMARY KEY,
    model TEXT NOT NULL,
    vec   BLOB NOT NULL
  ) WITHOUT ROWID;

  CREATE TRIGGER items_records_ad AFTER DELETE ON items BEGIN
    DELETE FROM records WHERE item_id = old.id;
  END;
  CREATE TRIGGER items_records_au AFTER UPDATE OF content ON items BEGIN
    DELETE FROM records WHERE item_id = new.id;
  END;

  -- Existing memory: write every vector again (stored embeddings, no model calls) so it
  -- carries the event day, and file every note.
  INSERT INTO outbox (op, item_id, created_at) SELECT 'upsert', id, 0 FROM items;
  INSERT INTO jobs (kind, ref, not_before, created_at) SELECT 'type', 'all', 0, 0 WHERE EXISTS (SELECT 1 FROM items WHERE kind = 'note');
  `,
  // 12: earlier values of working-memory blocks. Every write that changes a block's value
  // keeps the value it replaces, whoever wrote it, so an overwritten block can be read
  // back. The newest 20 earlier values per block are kept.
  `
  CREATE TABLE block_versions (
    scope       TEXT NOT NULL,
    label       TEXT NOT NULL,
    version     INTEGER NOT NULL,
    value       TEXT NOT NULL,
    description TEXT,
    updated_at  INTEGER NOT NULL,
    updated_by  TEXT NOT NULL,
    PRIMARY KEY (scope, label, version)
  );
  CREATE TRIGGER blocks_versions_au AFTER UPDATE OF value ON blocks WHEN old.value != new.value BEGIN
    INSERT OR REPLACE INTO block_versions (scope, label, version, value, description, updated_at, updated_by)
    VALUES (old.scope, old.label, old.version, old.value, old.description, old.updated_at, old.updated_by);
    DELETE FROM block_versions WHERE scope = old.scope AND label = old.label AND version <= old.version - 20;
  END;
  `,
  // 13: dreamers (src/thoughts.ts). A thought is one model call a background job wants done
  // by the person's own machine; the job waits for it (jobs.waiting) and runs again when the
  // answer is in. pinned_at fixes a job's logical time on its first run, memo holds what its
  // earlier, suspended runs already did (counts and scope names, never memory text), and
  // voided counts thoughts in a row that were dropped because the job's prompt changed.
  `
  ALTER TABLE jobs ADD COLUMN waiting INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE jobs ADD COLUMN pinned_at INTEGER;
  ALTER TABLE jobs ADD COLUMN memo TEXT;
  ALTER TABLE jobs ADD COLUMN voided INTEGER NOT NULL DEFAULT 0;

  CREATE TABLE thoughts (
    id           TEXT PRIMARY KEY,            -- "th_" + random
    key          TEXT NOT NULL,               -- hash of the whole call: an answer belongs to exactly this prompt
    class        TEXT NOT NULL,               -- extract | records | reflect | settle | entities | dream | exam
    job_seq      INTEGER,                     -- jobs.seq it belongs to (NULL for exam)
    slot         INTEGER NOT NULL DEFAULT 0,  -- position of the call inside one run of the job
    system       TEXT NOT NULL,
    user         TEXT NOT NULL,
    max_tokens   INTEGER NOT NULL,
    extra        TEXT,                        -- JSON: json (bool), thinking (bool), temperature; exam: the question and the model
    state        TEXT NOT NULL,               -- pending | leased | done | failed | void
    dreamer      TEXT,                        -- dreamers.id that holds the lease or answered; for exam: who sits it
    leased_until INTEGER,
    result       TEXT,
    model        TEXT,                        -- model name the dreamer reported
    usage        TEXT,                        -- JSON {prompt_tokens, completion_tokens, ms}
    error        TEXT,
    created_at   INTEGER NOT NULL,
    done_at      INTEGER,
    used_at      INTEGER
  );
  CREATE INDEX thoughts_key ON thoughts (key);
  CREATE INDEX thoughts_state ON thoughts (state, class, created_at);
  CREATE INDEX thoughts_job ON thoughts (job_seq);

  CREATE TABLE dreamers (
    id            TEXT PRIMARY KEY,           -- chosen by the dreamer install, random, stable
    client_id     TEXT NOT NULL,              -- control-plane client that authenticated it
    name          TEXT NOT NULL,              -- machine name shown to the person
    version       TEXT,
    model         TEXT,
    context       INTEGER,
    capacity      INTEGER NOT NULL DEFAULT 1,
    tps           REAL,
    exam          TEXT,                       -- JSON: exam result per model name
    exam_model    TEXT,                       -- model the newest exam result belongs to
    first_seen    INTEGER NOT NULL,
    last_seen     INTEGER NOT NULL,
    thoughts_done INTEGER NOT NULL DEFAULT 0,
    tokens_out    INTEGER NOT NULL DEFAULT 0
  );
  `,
  // 14: when a thought was handed out. One hand-out can be kept alive for a bounded time from
  // then on (MAX_HOLD_SECONDS, src/thoughts.ts), and timed_out counts the hand-outs a dreamer
  // kept alive to that end without answering.
  `
  ALTER TABLE thoughts ADD COLUMN leased_at INTEGER;
  ALTER TABLE dreamers ADD COLUMN timed_out INTEGER NOT NULL DEFAULT 0;
  `,
  // 15: the dream journal. One row per change dreaming made, with the model's reason and what
  // undoing it needs. Unlike the audit log it may hold memory text (the reason quotes notes), so
  // forget deletes the rows that name a forgotten item (refs).
  `
  CREATE TABLE dream_changes (
    seq       INTEGER PRIMARY KEY AUTOINCREMENT,
    at        INTEGER NOT NULL,
    run       INTEGER,                      -- jobs.seq of the dream job, groups the changes of one run
    action    TEXT NOT NULL,                -- merge | supersede | rewrite | kind | rollup
    note      TEXT NOT NULL,                -- the note that changed: dropped, replaced, reworded, re-kinded, or the new rollup
    other     TEXT,                         -- merge: the note kept; supersede: the replacing note; rewrite: the row with the earlier wording
    scope     TEXT NOT NULL,
    reason    TEXT,                         -- the model's "why", one line
    model     TEXT,
    detail    TEXT NOT NULL DEFAULT '{}',   -- JSON, ids and values only: what undo puts back
    refs      TEXT NOT NULL DEFAULT '[]',   -- JSON list of every item id the row names
    undone_at INTEGER
  );
  CREATE INDEX dream_changes_note ON dream_changes (note);
  `,
  // 16: when dreaming last read a note, as a seed or as a neighbour. Once the walk has read every
  // new note, it reads again the notes it has not looked at for longest (DREAM_REVIEW_DAYS).
  `
  ALTER TABLE items ADD COLUMN dreamed_at INTEGER;
  `,
  // 17: the journal also holds what dreaming asks the person instead of doing it. state: done (a
  // change that was made) | asked (waits for the person) | accepted | declined | expired (the
  // notes changed before an answer came).
  `
  ALTER TABLE dream_changes ADD COLUMN state TEXT NOT NULL DEFAULT 'done';
  `,  // 18: the map (src/map.ts). Every note stands on a topic of its scope (an entity, or "~" for
  // other) and in the building of its kind there. map_cells keeps each cell's id, order and site for
  // good; map_counts holds one counter per cell, state, source (trust) and month. Triggers keep the
  // counters on every write path; reflection places notes on topics. Cell ids: s/<scope>,
  // t/<scope>/<topic>, b/<scope>/<topic>/<kind>.
  `
  ALTER TABLE items ADD COLUMN topic TEXT NOT NULL DEFAULT '~';
  CREATE INDEX items_map ON items (scope, topic, t_event DESC, id) WHERE kind = 'note';

  CREATE TABLE map_cells (
    id         TEXT PRIMARY KEY,
    parent     TEXT,
    level      INTEGER NOT NULL,              -- 0 scope, 1 topic, 2 building; deeper levels may follow
    scope      TEXT NOT NULL,
    topic      TEXT,
    kind       TEXT,
    label      TEXT NOT NULL,
    ord        INTEGER NOT NULL,              -- position among its siblings in order of creation
    site_x     REAL,                          -- stored place in the parent's frame, set once
    site_y     REAL,
    top        TEXT NOT NULL DEFAULT '[]',    -- JSON: names its newest notes mention most (reflection)
    top_at     INTEGER,                       -- when reflection last set top
    created_at INTEGER NOT NULL
  );
  CREATE INDEX map_cells_parent ON map_cells (parent);
  CREATE INDEX map_cells_scope ON map_cells (scope);

  -- The things reflection chose as topics of each scope, with how many notes mention them.
  CREATE TABLE map_topics (
    scope TEXT NOT NULL,
    topic TEXT NOT NULL,
    n     INTEGER NOT NULL,
    PRIMARY KEY (scope, topic)
  ) WITHOUT ROWID;

  CREATE TABLE map_counts (
    scope  TEXT NOT NULL,
    topic  TEXT NOT NULL,
    kind   TEXT NOT NULL,
    state  TEXT NOT NULL,
    source TEXT NOT NULL,
    month  INTEGER NOT NULL,                  -- months since January 1970 (UTC) of t_event
    n      INTEGER NOT NULL,
    t_min  INTEGER NOT NULL,
    t_max  INTEGER NOT NULL,
    PRIMARY KEY (scope, topic, kind, state, source, month)
  ) WITHOUT ROWID;

  INSERT INTO map_cells (id, parent, level, scope, label, ord, created_at)
    SELECT 's/' || scope, NULL, 0, scope, scope, ROW_NUMBER() OVER (ORDER BY MIN(created_at), scope) - 1, MIN(created_at)
    FROM items WHERE kind = 'note' GROUP BY scope;
  INSERT INTO map_cells (id, parent, level, scope, topic, label, ord, created_at)
    SELECT 't/' || scope || '/~', 's/' || scope, 1, scope, '~', 'other', 0, MIN(created_at)
    FROM items WHERE kind = 'note' GROUP BY scope;
  INSERT INTO map_cells (id, parent, level, scope, topic, kind, label, ord, created_at)
    SELECT 'b/' || scope || '/~/' || k, 't/' || scope || '/~', 2, scope, '~', k, k,
           ROW_NUMBER() OVER (PARTITION BY scope ORDER BY MIN(created_at), k) - 1, MIN(created_at)
    FROM (SELECT scope, COALESCE(note_kind, 'note') AS k, created_at FROM items WHERE kind = 'note') GROUP BY scope, k;
  INSERT INTO map_counts (scope, topic, kind, state, source, month, n, t_min, t_max)
    SELECT scope, topic, COALESCE(note_kind, 'note'), status, trust,
           (CAST(strftime('%Y', t_event / 1000, 'unixepoch') AS INTEGER) - 1970) * 12 + CAST(strftime('%m', t_event / 1000, 'unixepoch') AS INTEGER) - 1,
           COUNT(*), MIN(t_event), MAX(t_event)
    FROM items WHERE kind = 'note' GROUP BY 1, 2, 3, 4, 5, 6;

  CREATE TRIGGER map_ai AFTER INSERT ON items WHEN new.kind = 'note' BEGIN
    INSERT INTO map_cells (id, parent, level, scope, label, ord, created_at)
      SELECT 's/' || new.scope, NULL, 0, new.scope, new.scope, (SELECT COUNT(*) FROM map_cells WHERE parent IS NULL), COALESCE(new.updated_at, new.created_at)
      WHERE NOT EXISTS (SELECT 1 FROM map_cells WHERE id = 's/' || new.scope);
    INSERT INTO map_cells (id, parent, level, scope, topic, label, ord, created_at)
      SELECT 't/' || new.scope || '/' || new.topic, 's/' || new.scope, 1, new.scope, new.topic, COALESCE((SELECT name FROM entities WHERE id = new.topic), 'other'),
             (SELECT COUNT(*) FROM map_cells WHERE parent = 's/' || new.scope), COALESCE(new.updated_at, new.created_at)
      WHERE NOT EXISTS (SELECT 1 FROM map_cells WHERE id = 't/' || new.scope || '/' || new.topic);
    INSERT INTO map_cells (id, parent, level, scope, topic, kind, label, ord, created_at)
      SELECT 'b/' || new.scope || '/' || new.topic || '/' || COALESCE(new.note_kind, 'note'), 't/' || new.scope || '/' || new.topic, 2, new.scope, new.topic, COALESCE(new.note_kind, 'note'), COALESCE(new.note_kind, 'note'),
             (SELECT COUNT(*) FROM map_cells WHERE parent = 't/' || new.scope || '/' || new.topic), COALESCE(new.updated_at, new.created_at)
      WHERE NOT EXISTS (SELECT 1 FROM map_cells WHERE id = 'b/' || new.scope || '/' || new.topic || '/' || COALESCE(new.note_kind, 'note'));
    INSERT INTO map_counts (scope, topic, kind, state, source, month, n, t_min, t_max)
      VALUES (new.scope, new.topic, COALESCE(new.note_kind, 'note'), new.status, new.trust,
              (CAST(strftime('%Y', new.t_event / 1000, 'unixepoch') AS INTEGER) - 1970) * 12 + CAST(strftime('%m', new.t_event / 1000, 'unixepoch') AS INTEGER) - 1, 1, new.t_event, new.t_event)
      ON CONFLICT DO UPDATE SET n = n + 1, t_min = MIN(t_min, excluded.t_min), t_max = MAX(t_max, excluded.t_max);
  END;
  CREATE TRIGGER map_ad AFTER DELETE ON items WHEN old.kind = 'note' BEGIN
    UPDATE map_counts SET n = n - 1 WHERE scope = old.scope AND topic = old.topic AND kind = COALESCE(old.note_kind, 'note') AND state = old.status AND source = old.trust
      AND month = (CAST(strftime('%Y', old.t_event / 1000, 'unixepoch') AS INTEGER) - 1970) * 12 + CAST(strftime('%m', old.t_event / 1000, 'unixepoch') AS INTEGER) - 1;
    DELETE FROM map_counts WHERE scope = old.scope AND topic = old.topic AND kind = COALESCE(old.note_kind, 'note') AND state = old.status AND source = old.trust
      AND month = (CAST(strftime('%Y', old.t_event / 1000, 'unixepoch') AS INTEGER) - 1970) * 12 + CAST(strftime('%m', old.t_event / 1000, 'unixepoch') AS INTEGER) - 1 AND n <= 0;
  END;
  CREATE TRIGGER map_au AFTER UPDATE OF scope, topic, note_kind, status, trust, t_event ON items
  WHEN new.kind = 'note' AND (old.scope IS NOT new.scope OR old.topic IS NOT new.topic OR old.note_kind IS NOT new.note_kind
    OR old.status IS NOT new.status OR old.trust IS NOT new.trust OR old.t_event IS NOT new.t_event) BEGIN
    UPDATE map_counts SET n = n - 1 WHERE scope = old.scope AND topic = old.topic AND kind = COALESCE(old.note_kind, 'note') AND state = old.status AND source = old.trust
      AND month = (CAST(strftime('%Y', old.t_event / 1000, 'unixepoch') AS INTEGER) - 1970) * 12 + CAST(strftime('%m', old.t_event / 1000, 'unixepoch') AS INTEGER) - 1;
    DELETE FROM map_counts WHERE scope = old.scope AND topic = old.topic AND kind = COALESCE(old.note_kind, 'note') AND state = old.status AND source = old.trust
      AND month = (CAST(strftime('%Y', old.t_event / 1000, 'unixepoch') AS INTEGER) - 1970) * 12 + CAST(strftime('%m', old.t_event / 1000, 'unixepoch') AS INTEGER) - 1 AND n <= 0;
    INSERT INTO map_cells (id, parent, level, scope, label, ord, created_at)
      SELECT 's/' || new.scope, NULL, 0, new.scope, new.scope, (SELECT COUNT(*) FROM map_cells WHERE parent IS NULL), COALESCE(new.updated_at, new.created_at)
      WHERE NOT EXISTS (SELECT 1 FROM map_cells WHERE id = 's/' || new.scope);
    INSERT INTO map_cells (id, parent, level, scope, topic, label, ord, created_at)
      SELECT 't/' || new.scope || '/' || new.topic, 's/' || new.scope, 1, new.scope, new.topic, COALESCE((SELECT name FROM entities WHERE id = new.topic), 'other'),
             (SELECT COUNT(*) FROM map_cells WHERE parent = 's/' || new.scope), COALESCE(new.updated_at, new.created_at)
      WHERE NOT EXISTS (SELECT 1 FROM map_cells WHERE id = 't/' || new.scope || '/' || new.topic);
    INSERT INTO map_cells (id, parent, level, scope, topic, kind, label, ord, created_at)
      SELECT 'b/' || new.scope || '/' || new.topic || '/' || COALESCE(new.note_kind, 'note'), 't/' || new.scope || '/' || new.topic, 2, new.scope, new.topic, COALESCE(new.note_kind, 'note'), COALESCE(new.note_kind, 'note'),
             (SELECT COUNT(*) FROM map_cells WHERE parent = 't/' || new.scope || '/' || new.topic), COALESCE(new.updated_at, new.created_at)
      WHERE NOT EXISTS (SELECT 1 FROM map_cells WHERE id = 'b/' || new.scope || '/' || new.topic || '/' || COALESCE(new.note_kind, 'note'));
    INSERT INTO map_counts (scope, topic, kind, state, source, month, n, t_min, t_max)
      VALUES (new.scope, new.topic, COALESCE(new.note_kind, 'note'), new.status, new.trust,
              (CAST(strftime('%Y', new.t_event / 1000, 'unixepoch') AS INTEGER) - 1970) * 12 + CAST(strftime('%m', new.t_event / 1000, 'unixepoch') AS INTEGER) - 1, 1, new.t_event, new.t_event)
      ON CONFLICT DO UPDATE SET n = n + 1, t_min = MIN(t_min, excluded.t_min), t_max = MAX(t_max, excluded.t_max);
  END;
  -- A note on "other" moves to a topic of its scope as soon as it mentions one.
  CREATE TRIGGER map_mention AFTER INSERT ON mentions BEGIN
    UPDATE items SET topic = new.entity_id
    WHERE id = new.ref AND kind = 'note' AND topic = '~'
      AND EXISTS (SELECT 1 FROM map_topics WHERE scope = items.scope AND topic = new.entity_id);
  END;
  `,
  // 19: the touch log (src/touches.ts). Append-only, in order: every time a note was given
  // to a connector (read), written, or changed (update), with the context it happened in.
  // The ledger keeps only first and last per note and connector; this keeps the path, which
  // cannot be rebuilt later. Writes and changes are logged by triggers so every path counts
  // them; reads are logged where memory is handed out. A deleted note takes its touches along.
  `
  CREATE TABLE touches (
    seq        INTEGER PRIMARY KEY,
    at         INTEGER NOT NULL,
    item_id    TEXT NOT NULL,
    kind       TEXT NOT NULL, -- read | write | update
    scope      TEXT NOT NULL,
    client_id  TEXT,
    agent      TEXT,
    provider   TEXT,
    session    TEXT,
    via        TEXT
  );
  CREATE INDEX touches_item ON touches (item_id, seq);
  CREATE INDEX touches_time ON touches (at);
  CREATE TRIGGER touches_write AFTER INSERT ON items WHEN new.kind = 'note' BEGIN
    INSERT INTO touches (at, item_id, kind, scope, client_id, agent, provider, via)
    VALUES (new.created_at, new.id, 'write', new.scope, new.client_id, new.agent, new.provider, new.origin);
  END;
  CREATE TRIGGER touches_update AFTER UPDATE ON items WHEN new.kind = 'note' AND (
    old.content IS NOT new.content OR old.status IS NOT new.status OR old.scope IS NOT new.scope
    OR old.expired_at IS NOT new.expired_at OR old.valid_to IS NOT new.valid_to) BEGIN
    INSERT INTO touches (at, item_id, kind, scope, via)
    VALUES (CASE WHEN new.updated_at IS NOT old.updated_at THEN new.updated_at
                 WHEN new.expired_at IS NOT old.expired_at AND new.expired_at IS NOT NULL THEN new.expired_at
                 ELSE CAST(unixepoch('subsec') * 1000 AS INTEGER) END,
            new.id, 'update', new.scope, new.status);
  END;
  CREATE TRIGGER touches_forget AFTER DELETE ON items BEGIN
    DELETE FROM touches WHERE item_id = old.id;
  END;
  `,
  // 20: files a person brought in from a folder (explorer). A file seen before with the same
  // content is skipped, so the same folder again adds nothing. `change` is the import's row in the
  // dream journal (action 'import'), NULL when the file added no note; taking the import back
  // deletes its notes and these rows.
  `
  CREATE TABLE imported_files (
    scope  TEXT NOT NULL,
    path   TEXT NOT NULL,
    hash   TEXT NOT NULL,                 -- SHA-256 of the file's content, hex
    change INTEGER,
    ids    TEXT NOT NULL DEFAULT '[]',    -- JSON list of the notes the file added
    at     INTEGER NOT NULL,
    PRIMARY KEY (scope, path, hash)
  );
  CREATE INDEX imported_files_change ON imported_files (change);
  `,
  // 21: the write chain (src/chain.ts). Triggers note every write to a note, an excerpt, a
  // summary block or a conversation in chain_pending, in the same transaction as the write;
  // the object then appends one hash entry per row that changed (chain), keeps each row's salt
  // and latest leaf (chain_heads; deleting a row deletes its salt) and seals every UTC day
  // (chain_seals). Rows that exist already are queued as "present": the chain starts today and
  // says so, nothing earlier is rewritten or back-dated.
  `
  CREATE TABLE chain (
    seq  INTEGER PRIMARY KEY,
    at   INTEGER NOT NULL,
    ref  TEXT NOT NULL,
    op   TEXT NOT NULL,
    leaf TEXT NOT NULL,
    hash TEXT NOT NULL
  );
  CREATE INDEX chain_ref ON chain (ref, seq);
  CREATE TABLE chain_heads (
    key  TEXT PRIMARY KEY,
    ref  TEXT NOT NULL UNIQUE,
    salt TEXT NOT NULL,
    leaf TEXT NOT NULL
  );
  CREATE TABLE chain_seals (
    day       TEXT PRIMARY KEY,
    first_seq INTEGER NOT NULL,
    last_seq  INTEGER NOT NULL UNIQUE,
    head      TEXT NOT NULL,
    seal      TEXT NOT NULL,
    sealed_at INTEGER NOT NULL
  );
  CREATE TABLE chain_pending (
    seq  INTEGER PRIMARY KEY AUTOINCREMENT,
    key  TEXT NOT NULL,
    base INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO chain_pending (key, base) SELECT 'episode:' || id, 1 FROM episodes ORDER BY created_at, id;
  INSERT INTO chain_pending (key, base) SELECT 'item:' || id, 1 FROM items ORDER BY created_at, id;
  INSERT INTO chain_pending (key, base) SELECT 'block:' || scope || char(10) || label, 1 FROM blocks ORDER BY updated_at, scope, label;
  CREATE TRIGGER chain_items_ai AFTER INSERT ON items BEGIN
    INSERT INTO chain_pending (key) VALUES ('item:' || new.id);
  END;
  CREATE TRIGGER chain_items_au AFTER UPDATE ON items WHEN old.id IS NOT new.id OR old.kind IS NOT new.kind OR old.episode_id IS NOT new.episode_id OR old.scope IS NOT new.scope OR old.content IS NOT new.content OR old.note_kind IS NOT new.note_kind OR old.trust IS NOT new.trust OR old.origin IS NOT new.origin OR old.status IS NOT new.status OR old.superseded_by IS NOT new.superseded_by OR old.client_id IS NOT new.client_id OR old.agent IS NOT new.agent OR old.provider IS NOT new.provider OR old.model IS NOT new.model OR old.t_event IS NOT new.t_event OR old.valid_from IS NOT new.valid_from OR old.valid_to IS NOT new.valid_to OR old.expired_at IS NOT new.expired_at BEGIN
    INSERT INTO chain_pending (key) VALUES ('item:' || old.id);
    INSERT INTO chain_pending (key) SELECT 'item:' || new.id WHERE new.id IS NOT old.id;
  END;
  CREATE TRIGGER chain_items_ad AFTER DELETE ON items BEGIN
    INSERT INTO chain_pending (key) VALUES ('item:' || old.id);
  END;
  CREATE TRIGGER chain_blocks_ai AFTER INSERT ON blocks BEGIN
    INSERT INTO chain_pending (key) VALUES ('block:' || new.scope || char(10) || new.label);
  END;
  CREATE TRIGGER chain_blocks_au AFTER UPDATE ON blocks
    WHEN old.scope IS NOT new.scope OR old.label IS NOT new.label OR old.value IS NOT new.value
      OR old.description IS NOT new.description OR old.char_limit IS NOT new.char_limit BEGIN
    INSERT INTO chain_pending (key) VALUES ('block:' || old.scope || char(10) || old.label);
    INSERT INTO chain_pending (key) SELECT 'block:' || new.scope || char(10) || new.label
      WHERE new.scope IS NOT old.scope OR new.label IS NOT old.label;
  END;
  CREATE TRIGGER chain_blocks_ad AFTER DELETE ON blocks BEGIN
    INSERT INTO chain_pending (key) VALUES ('block:' || old.scope || char(10) || old.label);
  END;
  CREATE TRIGGER chain_episodes_ai AFTER INSERT ON episodes BEGIN
    INSERT INTO chain_pending (key) VALUES ('episode:' || new.id);
  END;
  CREATE TRIGGER chain_episodes_au AFTER UPDATE ON episodes BEGIN
    INSERT INTO chain_pending (key) VALUES ('episode:' || old.id);
    INSERT INTO chain_pending (key) SELECT 'episode:' || new.id WHERE new.id IS NOT old.id;
  END;
  CREATE TRIGGER chain_episodes_ad AFTER DELETE ON episodes BEGIN
    INSERT INTO chain_pending (key) VALUES ('episode:' || old.id);
  END;
  `,
  // 22: the atom store (src/atoms.ts, docs/atoms.md). Atoms are single claims with typed fields, in
  // tables of their own beside notes. Core fields are columns; every other field of the registry is
  // a row in atom_values, so a new field needs no migration. Deleting an atom takes its values, links,
  // vectors and flips along. Nothing existing changes and nothing is copied.
  `
  -- Every registry an atom was written under.
  CREATE TABLE atom_registry (
    version    TEXT PRIMARY KEY,
    json       TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  -- Names once: entities, predicates, topics and enum values. A spelling that means the same
  -- points at the one that is used.
  CREATE TABLE vocab (
    id         INTEGER PRIMARY KEY,
    kind       TEXT NOT NULL,
    key        TEXT NOT NULL,             -- comparison form of the name
    text       TEXT NOT NULL,
    canonical  INTEGER,                   -- NULL: this one is used itself
    model      TEXT,
    vec        BLOB,                      -- int8
    created_at INTEGER NOT NULL,
    UNIQUE (kind, key)
  );
  CREATE INDEX vocab_canonical ON vocab (canonical) WHERE canonical IS NOT NULL;

  -- The context atoms were observed in, once per combination of the registry's context slots.
  CREATE TABLE contexts (
    id         INTEGER PRIMARY KEY,
    slots      TEXT NOT NULL UNIQUE,      -- JSON, keys sorted
    coarse     TEXT NOT NULL,             -- JSON of the coarse slots only
    created_at INTEGER NOT NULL
  );
  CREATE INDEX contexts_coarse ON contexts (coarse);

  CREATE TABLE atoms (
    seq           INTEGER PRIMARY KEY,
    id            TEXT NOT NULL UNIQUE,   -- atom_...
    scope         TEXT NOT NULL,
    claim         TEXT NOT NULL,
    claim_key     TEXT NOT NULL,          -- hash of the claim's comparison form, to find repeats
    mode          TEXT NOT NULL,
    holder        TEXT NOT NULL,          -- user, agent or a name
    said_by       TEXT NOT NULL,
    source_kind   TEXT NOT NULL,
    trust         TEXT NOT NULL,
    sensitivity   TEXT NOT NULL,
    sphere        TEXT NOT NULL,
    machine       TEXT,
    occurred_at   INTEGER NOT NULL,
    precision     TEXT NOT NULL,
    valid_from    INTEGER,
    valid_to      INTEGER,
    recorded_at   INTEGER NOT NULL,
    expired_at    INTEGER,                -- when memory stopped treating it as current
    state         TEXT NOT NULL DEFAULT 'active', -- active | superseded | archived
    superseded_by TEXT,
    episode_id    TEXT,
    session       TEXT,
    client_id     TEXT NOT NULL,
    agent         TEXT NOT NULL,
    provider      TEXT NOT NULL,
    producer      TEXT NOT NULL,          -- agent | extraction | backfill | dreaming
    model         TEXT,
    prompt        TEXT,                   -- version of the prompt that produced it
    registry      TEXT NOT NULL,          -- atom_registry.version
    context_id    INTEGER,
    core_id       TEXT,
    pole          TEXT,                   -- + | -, NULL: takes no side
    embedded      INTEGER NOT NULL DEFAULT 0, -- 1: atom_vectors has its vectors of the current model
    importance    REAL NOT NULL DEFAULT 0.5,
    confirmations INTEGER NOT NULL DEFAULT 1,
    access_count  INTEGER NOT NULL DEFAULT 0,
    last_accessed INTEGER
  );
  CREATE INDEX atoms_scope ON atoms (scope, state, occurred_at DESC);
  CREATE INDEX atoms_claim ON atoms (scope, claim_key);
  CREATE INDEX atoms_mode ON atoms (mode, occurred_at);
  CREATE INDEX atoms_core ON atoms (core_id, seq) WHERE core_id IS NOT NULL;
  CREATE INDEX atoms_episode ON atoms (episode_id) WHERE episode_id IS NOT NULL;
  CREATE INDEX atoms_unembedded ON atoms (seq) WHERE embedded = 0;
  CREATE INDEX atoms_context ON atoms (context_id);
  CREATE INDEX atoms_superseded ON atoms (superseded_by) WHERE superseded_by IS NOT NULL;

  CREATE VIRTUAL TABLE atoms_fts USING fts5 (
    claim,
    content = 'atoms',
    content_rowid = 'seq',
    tokenize = 'unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER atoms_ai AFTER INSERT ON atoms BEGIN
    INSERT INTO atoms_fts (rowid, claim) VALUES (new.seq, new.claim);
  END;
  CREATE TRIGGER atoms_au AFTER UPDATE OF claim ON atoms BEGIN
    INSERT INTO atoms_fts (atoms_fts, rowid, claim) VALUES ('delete', old.seq, old.claim);
    INSERT INTO atoms_fts (rowid, claim) VALUES (new.seq, new.claim);
  END;

  -- Every field outside the core, and the core fields that are names (holder, machine, agent): a name (vocab), a number (times are ms) or a text. A reference
  -- has its type in vocab_id and its id in text.
  CREATE TABLE atom_values (
    atom_id  TEXT NOT NULL,
    field    TEXT NOT NULL,
    pos      INTEGER NOT NULL,
    vocab_id INTEGER,
    num      REAL,
    text     TEXT,
    PRIMARY KEY (atom_id, field, pos)
  ) WITHOUT ROWID;
  CREATE INDEX atom_values_name ON atom_values (field, vocab_id, atom_id) WHERE vocab_id IS NOT NULL;
  CREATE INDEX atom_values_vocab ON atom_values (vocab_id) WHERE vocab_id IS NOT NULL;
  CREATE INDEX atom_values_num ON atom_values (field, num) WHERE num IS NOT NULL;

  -- Relations. dst is an atom, a note or an episode.
  CREATE TABLE atom_links (
    src        TEXT NOT NULL,
    dst        TEXT NOT NULL,
    rel        TEXT NOT NULL,
    weight     REAL NOT NULL DEFAULT 1,
    set_by     TEXT NOT NULL,             -- agent | server | dreaming
    created_at INTEGER NOT NULL,
    PRIMARY KEY (src, dst, rel)
  ) WITHOUT ROWID;
  CREATE INDEX atom_links_dst ON atom_links (dst, rel);

  CREATE TABLE atom_vectors (
    atom_id TEXT PRIMARY KEY,
    model   TEXT NOT NULL,
    claim   BLOB NOT NULL,                -- int8
    frame   BLOB                          -- int8, NULL: the atom has no frame
  );

  -- What claims are about: one row per holder, subject and predicate, with where it stands now.
  -- It spans scopes, so nothing read from here may be shown without checking the atom's scope.
  CREATE TABLE cores (
    id         TEXT PRIMARY KEY,
    holder     TEXT NOT NULL,
    subject    INTEGER NOT NULL,          -- vocab.id
    predicate  INTEGER NOT NULL,          -- vocab.id
    kind       TEXT NOT NULL,             -- mode of the atom that stands
    pole       TEXT,
    object     INTEGER,                   -- vocab.id
    since      INTEGER,
    atom_id    TEXT,                      -- the atom that stands
    flips      INTEGER NOT NULL DEFAULT 0,
    state      TEXT,                      -- JSON of later folds
    model      TEXT,                      -- version of the fold
    created_at INTEGER NOT NULL,
    UNIQUE (holder, subject, predicate)
  );
  CREATE INDEX cores_subject ON cores (subject);
  CREATE TABLE core_flips (
    seq         INTEGER PRIMARY KEY,
    core_id     TEXT NOT NULL,
    at          INTEGER NOT NULL,
    from_pole   TEXT,
    to_pole     TEXT,
    from_object INTEGER,
    to_object   INTEGER,
    touch       INTEGER,                  -- touches.seq
    cause       TEXT NOT NULL,            -- atom | person | dispute
    atom_id     TEXT,
    reversible  INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX core_flips_core ON core_flips (core_id, seq);
  CREATE INDEX core_flips_atom ON core_flips (atom_id) WHERE atom_id IS NOT NULL;

  CREATE TRIGGER atoms_ad AFTER DELETE ON atoms BEGIN
    INSERT INTO atoms_fts (atoms_fts, rowid, claim) VALUES ('delete', old.seq, old.claim);
    DELETE FROM atom_values WHERE atom_id = old.id;
    DELETE FROM atom_links WHERE src = old.id;
    DELETE FROM atom_links WHERE dst = old.id;
    DELETE FROM atom_vectors WHERE atom_id = old.id;
    DELETE FROM core_flips WHERE atom_id = old.id;
  END;
  `,
  // 23: the map as of any day (src/as-of.ts). known_from says since when a note has its present
  // wording: a rewrite keeps the earlier wording as a row of its own, and each row then covers its
  // own time (NULL = since created_at). map_spans counts the notes of each building per clock by the
  // bucket their time starts and ends in; triggers keep it on every write path, like map_counts.
  `
  ALTER TABLE items ADD COLUMN known_from INTEGER;
  UPDATE items SET known_from = w.at FROM (
      SELECT l.src AS id, MAX(b.expired_at) AS at FROM links l JOIN items b ON b.id = l.dst WHERE l.kind = 'reworded_from' GROUP BY l.src
    ) AS w WHERE items.id = w.id;
  UPDATE items SET known_from = w.at FROM (
      SELECT l.dst AS id, MAX(b.expired_at) AS at FROM links l JOIN items i ON i.id = l.dst
        JOIN links o ON o.src = l.src AND o.kind = 'reworded_from' JOIN items b ON b.id = o.dst AND b.expired_at < i.expired_at
      WHERE l.kind = 'reworded_from' GROUP BY l.dst
    ) AS w WHERE items.id = w.id;
  CREATE INDEX items_known ON items (COALESCE(known_from, created_at)) WHERE kind = 'note';
  CREATE INDEX items_valid_to ON items (valid_to) WHERE kind = 'note' AND valid_to IS NOT NULL;
  CREATE INDEX links_contradicts ON links (src, dst, created_at) WHERE kind = 'contradicts';
  CREATE TABLE map_spans (
    clock  TEXT NOT NULL,                     -- known: when rhizome held the note; true: when the fact held
    scope  TEXT NOT NULL,
    topic  TEXT NOT NULL,
    kind   TEXT NOT NULL,
    source TEXT NOT NULL,
    b_from INTEGER NOT NULL,                  -- bucket of the start: milliseconds >> 31
    b_to   INTEGER NOT NULL,                  -- bucket of the end; 1 << 30 = no end
    n      INTEGER NOT NULL,
    t_min  INTEGER NOT NULL,                  -- earliest and latest start
    t_max  INTEGER NOT NULL,
    PRIMARY KEY (clock, scope, topic, kind, source, b_from, b_to)
  ) WITHOUT ROWID;
  ` + spanTriggers("known") + spanTriggers("true"),
  // 24: the author of a note, once a memory can hold notes somebody else wrote. NULL is the holder,
  // so every existing row is right as it stands. Set on insert and never changed. `people` keeps the
  // names of foreign authors, so a name outlives the account; it goes with the author's last note.
  `
  ALTER TABLE items ADD COLUMN author TEXT;
  CREATE INDEX items_author ON items (author) WHERE author IS NOT NULL;
  CREATE TABLE people (
    id   TEXT PRIMARY KEY,
    name TEXT NOT NULL
  );
  CREATE TRIGGER items_author_ad AFTER DELETE ON items WHEN old.author IS NOT NULL BEGIN
    DELETE FROM people WHERE id = old.author AND NOT EXISTS (SELECT 1 FROM items WHERE author = old.author);
  END;
  `,
  // 25: the notes in the person's own hand (saidBy: typed in the explorer, or from a folder they brought
  // in), so the map counts them per building without reading the agents' notes.
  `
  CREATE INDEX items_said ON items (scope, topic, note_kind, origin)
    WHERE kind = 'note' AND status != 'archived' AND origin IN ('user', 'import') AND client_id GLOB 'web:*';
  `,
  // 26: the guest list of a memory (src/guest.ts, docs/sharing.md): who may read which project until
  // when. The control database holds the same share; a read needs both. `wanted` is the scope a loop
  // was meant for when a wall kept it in its project: such a loop is personal. For loops from before,
  // the walls of today are the only sign, so an open one in a walled project counts as personal.
  // `withheld` keeps notes closed to guests whose tie to a held note is gone (Guests.keepWithheld).
  `
  CREATE TABLE guests (
    share     TEXT PRIMARY KEY,
    guest     TEXT NOT NULL,
    scope     TEXT NOT NULL,
    starts_at INTEGER NOT NULL,
    ends_at   INTEGER NOT NULL,
    ended_at  INTEGER
  );
  CREATE TABLE withheld (
    item_id TEXT PRIMARY KEY
  ) WITHOUT ROWID;
  ALTER TABLE loops ADD COLUMN wanted TEXT;
  UPDATE loops SET wanted = '?' WHERE scope IN (SELECT scope FROM walls);
  CREATE INDEX audit_guests ON audit (at) WHERE substr(client_id, 1, 6) = 'guest:';
  `,
  // 27: atoms in the touch log (src/touches.ts) and the write chain (src/chain.ts), the same way as
  // notes. Atoms that exist already are queued for the chain as "present", like every row was when the
  // chain began; the touch log starts today for them. An atom's fields are written with it and never
  // changed, so the trigger on atoms covers them too.
  `
  CREATE TRIGGER touches_atom_write AFTER INSERT ON atoms BEGIN
    INSERT INTO touches (at, item_id, kind, scope, client_id, agent, provider, session, via)
    VALUES (new.recorded_at, new.id, 'write', new.scope, new.client_id, new.agent, new.provider, new.session, new.producer);
  END;
  CREATE TRIGGER touches_atom_update AFTER UPDATE ON atoms WHEN old.claim IS NOT new.claim OR old.state IS NOT new.state
    OR old.scope IS NOT new.scope OR old.expired_at IS NOT new.expired_at OR old.valid_to IS NOT new.valid_to BEGIN
    INSERT INTO touches (at, item_id, kind, scope, via)
    VALUES (CASE WHEN new.expired_at IS NOT old.expired_at AND new.expired_at IS NOT NULL THEN new.expired_at
                 ELSE CAST(unixepoch('subsec') * 1000 AS INTEGER) END,
            new.id, 'update', new.scope, new.state);
  END;
  CREATE TRIGGER touches_atom_forget AFTER DELETE ON atoms BEGIN
    DELETE FROM touches WHERE item_id = old.id;
  END;
  INSERT INTO chain_pending (key, base) SELECT 'atom:' || id, 1 FROM atoms ORDER BY seq;
  CREATE TRIGGER chain_atoms_ai AFTER INSERT ON atoms BEGIN
    INSERT INTO chain_pending (key) VALUES ('atom:' || new.id);
  END;
  CREATE TRIGGER chain_atoms_au AFTER UPDATE ON atoms WHEN old.scope IS NOT new.scope OR old.claim IS NOT new.claim OR old.mode IS NOT new.mode OR old.holder IS NOT new.holder OR old.said_by IS NOT new.said_by OR old.source_kind IS NOT new.source_kind OR old.trust IS NOT new.trust OR old.sensitivity IS NOT new.sensitivity OR old.sphere IS NOT new.sphere OR old.machine IS NOT new.machine OR old.occurred_at IS NOT new.occurred_at OR old.precision IS NOT new.precision OR old.valid_from IS NOT new.valid_from OR old.valid_to IS NOT new.valid_to OR old.expired_at IS NOT new.expired_at OR old.state IS NOT new.state OR old.superseded_by IS NOT new.superseded_by OR old.episode_id IS NOT new.episode_id OR old.session IS NOT new.session OR old.client_id IS NOT new.client_id OR old.agent IS NOT new.agent OR old.provider IS NOT new.provider OR old.producer IS NOT new.producer OR old.model IS NOT new.model BEGIN
    INSERT INTO chain_pending (key) VALUES ('atom:' || new.id);
  END;
  CREATE TRIGGER chain_atoms_ad AFTER DELETE ON atoms BEGIN
    INSERT INTO chain_pending (key) VALUES ('atom:' || old.id);
  END;
  `,
  // 28: the handover walk (src/walk.ts, docs/sharing.md): which notes a colleague marked as read or skipped in a
  // project that is open to them. A guest writes this table and nothing else. A forgotten note takes its marks along.
  `
  CREATE TABLE walk_marks (
    share   TEXT NOT NULL,
    item_id TEXT NOT NULL,
    mark    TEXT NOT NULL CHECK (mark IN ('read', 'skipped')),
    at      INTEGER NOT NULL,
    PRIMARY KEY (share, item_id)
  ) WITHOUT ROWID;
  CREATE INDEX walk_marks_item ON walk_marks (item_id);
  CREATE TRIGGER walk_forget AFTER DELETE ON items BEGIN
    DELETE FROM walk_marks WHERE item_id = old.id;
  END;
  `,
  // 29: the summaries of dreaming, few among many notes, so the map finds the floors above the ground (src/floors.ts).
  `
  CREATE INDEX items_rollups ON items (scope, topic) WHERE kind = 'note' AND origin = 'reflection';
  `,
  // 30: own_end keeps the end date a note or atom had before it was replaced. valid_to of a replaced row is
  // then the earlier of that date and the start of its replacement, and empty for a merged duplicate, whose
  // text lives on. Without a replacement own_end is empty and valid_to is the row's own end.
  // For notes replaced before this migration:
  // - A valid_to that is the start (closed) or the time (replaced_at) of the replacement was given by it. Any
  //   other one is the note's own.
  // - When the replacement was forgotten since, a later one took its place, and the link to that one is
  //   younger than the replacement (moved). A valid_to from before then is what the forgotten one gave, unless
  //   the note has no start: then it was saved with an end date.
  // - A note saved with an end date counts from when it was said, as of this version; also as a replacement,
  //   and also when Confirm lifted its end, which left it without both dates.
  // Nothing is lost: own_end holds the value valid_to had, or valid_to had the time of the replacement.
  `
  ALTER TABLE items ADD COLUMN own_end INTEGER;
  ALTER TABLE atoms ADD COLUMN own_end INTEGER;
  UPDATE items SET own_end = CASE WHEN r.own THEN valid_to END, valid_to = CASE WHEN r.merged THEN NULL ELSE MIN(valid_to, r.start) END
    FROM (
      SELECT c.id, c.merged, c.start,
             c.merged OR (c.valid_to NOT IN (c.closed, c.replaced_at) AND (c.valid_from IS NULL OR NOT (c.moved AND c.valid_to <= MIN(c.start, c.replaced_at)))) AS own
      FROM (
        SELECT e.*, MAX(COALESCE(e.valid_from, e.next_was), e.next_was) AS closed, MAX(COALESCE(e.begun, e.next_from), e.next_from) AS start FROM (
          SELECT o.id, o.valid_from, o.valid_to,
                 COALESCE(o.expired_at, o.updated_at, o.created_at) AS replaced_at,
                 COALESCE(o.valid_from, CASE WHEN o.valid_to > o.t_event THEN o.t_event END) AS begun,
                 COALESCE(n.valid_from, o.expired_at, o.updated_at, o.created_at) AS next_was,
                 COALESCE(n.valid_from, CASE WHEN COALESCE(n.valid_to, n.t_event + 1) > n.t_event THEN n.t_event END, o.expired_at, o.updated_at, o.created_at) AS next_from,
                 EXISTS (SELECT 1 FROM links l WHERE l.src = o.id AND l.dst = o.superseded_by AND l.kind = 'merged_into') AS merged,
                 EXISTS (SELECT 1 FROM links l WHERE l.src = o.superseded_by AND l.dst = o.id AND l.kind = 'supersedes' AND l.created_at > o.expired_at) AS moved
          FROM items o LEFT JOIN items n ON n.id = o.superseded_by
          WHERE o.status = 'superseded' AND o.superseded_by IS NOT NULL AND o.valid_to IS NOT NULL
        ) AS e
      ) AS c
    ) AS r
    WHERE items.id = r.id AND (r.own OR items.valid_to > r.start);
  UPDATE items SET valid_from = t_event WHERE kind = 'note' AND valid_from IS NULL AND COALESCE(own_end, valid_to, t_event + 1) > t_event;
  UPDATE atoms SET own_end = valid_to, valid_to = CASE WHEN r.merged THEN NULL ELSE MIN(valid_to, r.closed) END
    FROM (
      SELECT e.id, e.merged, MAX(COALESCE(e.valid_from, e.at), e.at) AS closed FROM (
        SELECT o.id, o.valid_from, COALESCE(n.valid_from, n.occurred_at, o.expired_at, o.recorded_at) AS at, COALESCE(n.claim_key = o.claim_key, 0) AS merged
        FROM atoms o LEFT JOIN atoms n ON n.id = o.superseded_by
        WHERE o.state = 'superseded' AND o.superseded_by IS NOT NULL AND o.valid_to IS NOT NULL
      ) AS e
    ) AS r
    WHERE atoms.id = r.id AND (r.merged OR atoms.valid_to != r.closed);
  `,
  // 31: when an interim note or atom fades (src/interim.ts). Empty: it lasts. It is worked out from the words of
  // a note, says nothing about when the note was true, and can be worked out again.
  `
  ALTER TABLE items ADD COLUMN fades_at INTEGER;
  ALTER TABLE atoms ADD COLUMN fades_at INTEGER;
  `,
];
