-- SPDX-License-Identifier: LicenseRef-Proprietary
-- A person's memory object is not in line with this row yet (src/people.ts): set when the person is suspended,
-- restored or created, cleared once the memory object answered. A scheduled reconcile run calls only these.
ALTER TABLE users ADD COLUMN memory_pending_at INTEGER;
