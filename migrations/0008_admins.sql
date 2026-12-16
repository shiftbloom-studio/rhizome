-- SPDX-License-Identifier: MIT
-- Named admins: each admin has a token of their own, so an admin call can be traced to a person.
-- The shared ADMIN_TOKEN secret keeps working beside them as a break-glass path.
CREATE TABLE admins (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  email        TEXT,
  token_hash   TEXT NOT NULL UNIQUE, -- SHA-256 of the token; the plain token is shown once
  token_prefix TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  created_by   TEXT NOT NULL,        -- actor id of the admin who created this one
  expires_at   INTEGER,              -- epoch ms, NULL = never
  last_used_at INTEGER,
  revoked_at   INTEGER
);

-- One row per admin API call: who, what, target, when, result. Never memory content.
CREATE TABLE admin_audit (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         INTEGER NOT NULL,
  actor_kind TEXT NOT NULL,          -- 'admin' (named) or 'token' (the shared ADMIN_TOKEN)
  actor_id   TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  method     TEXT NOT NULL,
  path       TEXT NOT NULL,
  target     TEXT,                   -- e.g. 'users:<id>', 'clients:<id>'
  status     INTEGER NOT NULL
);
CREATE INDEX admin_audit_actor ON admin_audit (actor_id, id);
