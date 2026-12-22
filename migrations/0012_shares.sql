-- SPDX-License-Identifier: MIT
-- Shares (src/shares.ts): a person opens one project of their memory to one colleague until a date, read-only.
-- The holder's memory keeps its own guest list; a read needs both. Never memory content.
CREATE TABLE shares (
  id         TEXT PRIMARY KEY,
  holder_id  TEXT REFERENCES users (id) ON DELETE CASCADE, -- nullable: a team space may own a share later
  guest_id   TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  scope      TEXT NOT NULL,          -- project:<slug>
  kind       TEXT NOT NULL,          -- cover; handover and emergency may follow
  purpose    TEXT NOT NULL,          -- absence | role_change | shared_work
  starts_at  INTEGER NOT NULL,
  ends_at    INTEGER NOT NULL,       -- compared on every read; no job ends a share
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,          -- user:<id>
  ended_at   INTEGER,
  ended_by   TEXT                    -- user:<id> or admin:<id>
);
CREATE INDEX shares_guest ON shares (guest_id, ends_at);
CREATE INDEX shares_holder ON shares (holder_id, ends_at);
