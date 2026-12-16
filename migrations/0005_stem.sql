-- SPDX-License-Identifier: LicenseRef-Proprietary
-- People sign in with stem (src/stem.ts). Additive: code from before this migration runs fine with it,
-- so apply it before deploying the code that needs it.

-- stem's user id (`sub`) of the person, set when they are linked or created from stem.
ALTER TABLE users ADD COLUMN stem_sub TEXT;
CREATE UNIQUE INDEX users_stem_sub ON users (stem_sub);
-- Set while the person has no rhizome organization in stem: no sign-in, keys and tokens refused, nothing deleted.
ALTER TABLE users ADD COLUMN suspended_at INTEGER;

-- Browser sessions. The cookie holds 32 random bytes; only their SHA-256 is stored here.
CREATE TABLE sessions (
  id_hash        TEXT PRIMARY KEY,   -- SHA-256 of the cookie value
  user_id        TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  stem_sub       TEXT NOT NULL,
  stem_sid       TEXT,
  auth_method    TEXT,               -- passkey | email_code | unknown, as stem said at sign-in
  signed_in_at   INTEGER,
  refresh_enc    TEXT,               -- AES-GCM with a key derived from SESSION_SECRET
  id_token_enc   TEXT,               -- for the sign-out hint
  checked_at     INTEGER NOT NULL,   -- last successful check with stem
  checking_until INTEGER,            -- single-flight marker for the refresh
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);
