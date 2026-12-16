-- SPDX-License-Identifier: LicenseRef-Proprietary
-- Nobody is suspended by a single reconcile run (src/people.ts): the first run that misses a linked person in
-- stem's directory only marks them here, and the next run suspends them if they are still missing.
ALTER TABLE users ADD COLUMN stem_missing_at INTEGER;
