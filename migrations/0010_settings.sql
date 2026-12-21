-- SPDX-License-Identifier: MIT
-- Settings of this instance that are edited at runtime, as JSON. `atom_fields`: the override of
-- the atom field registry (src/atoms.ts); it wins over the variable ATOM_FIELDS.
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
