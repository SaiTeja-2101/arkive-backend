-- Phase 16 — nested folders. Manual collections become folders that can nest.
-- Run this in the Supabase SQL editor.

ALTER TABLE collections
  ADD COLUMN IF NOT EXISTS parent_id uuid REFERENCES collections(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS collections_parent_id_idx ON collections (parent_id);

-- Manual folders may repeat names across different parents, so the slug-unique
-- constraint must apply to auto-collections only (the categoriser still relies
-- on it for its ON CONFLICT upsert).
DROP INDEX IF EXISTS collections_user_slug_unique;
CREATE UNIQUE INDEX IF NOT EXISTS collections_user_slug_auto_unique
  ON collections (user_id, slug) WHERE kind = 'auto';
