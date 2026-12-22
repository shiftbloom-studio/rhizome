-- SPDX-License-Identifier: MIT
-- Who issued a key, and whether the person whose memory it opens approved it (src/approvals.ts).
-- Additive: code from before this migration runs fine with it, so apply it before deploying the code that needs it.
ALTER TABLE api_keys ADD COLUMN approved_at INTEGER; -- epoch ms; NULL = not approved, which counts only with COMPANY set
ALTER TABLE api_keys ADD COLUMN issued_by TEXT;      -- name of the admin who issued it; NULL = nobody through the admin API
-- Every key that exists now keeps working.
UPDATE api_keys SET approved_at = created_at WHERE approved_at IS NULL;

-- With COMPANY set: changing the address or stem account of a person who has one takes two named admins.
CREATE TABLE link_changes (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  other_id          TEXT REFERENCES users (id) ON DELETE CASCADE, -- the person a stem account is taken from
  kind              TEXT NOT NULL,                                -- email | stem
  value             TEXT,                                         -- the new address or stem user id; NULL removes the address
  requested_at      INTEGER NOT NULL,
  requested_by      TEXT NOT NULL,
  requested_by_name TEXT NOT NULL,
  approved_at       INTEGER,
  approved_by       TEXT,
  approved_by_name  TEXT,
  stopped_at        INTEGER,
  stopped_by        TEXT                                          -- user:<id> or an admin id
);
CREATE INDEX link_changes_user ON link_changes (user_id);
CREATE INDEX link_changes_other ON link_changes (other_id);
