-- SPDX-License-Identifier: MIT
-- Deleting a person's whole memory (offboarding). The row stays, suspended, while the memory object
-- deletes the raw copies, vectors and its own storage in steps; the last step deletes the row.
ALTER TABLE users ADD COLUMN deleting_at INTEGER;   -- epoch ms the deletion was confirmed; NULL = not being deleted
ALTER TABLE users ADD COLUMN deleting_by TEXT;      -- JSON {kind, id, name} of the admin who confirmed it
