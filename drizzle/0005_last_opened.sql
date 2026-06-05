-- Phase 9 — "Recently opened" needs a real opened-at timestamp (distinct from
-- created_at, which is upload time). The dashboard bumps this via
-- POST /api/files/:id/open and sorts the Recent view by it.
ALTER TABLE file_objects ADD COLUMN IF NOT EXISTS last_opened_at timestamptz;

CREATE INDEX IF NOT EXISTS file_objects_user_last_opened_idx
  ON file_objects (user_id, last_opened_at DESC);
