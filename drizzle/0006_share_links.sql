-- Phase 10 — public share links. One row per link; a file can have several.
-- A link is "active" when revoked_at IS NULL and (expires_at IS NULL OR > now()).
CREATE TABLE IF NOT EXISTS share_links (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  file_id    uuid NOT NULL REFERENCES file_objects(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id)        ON DELETE CASCADE,
  token      text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  revoked_at timestamptz
);

CREATE INDEX IF NOT EXISTS share_links_file_id_idx ON share_links (file_id);
CREATE INDEX IF NOT EXISTS share_links_user_id_idx ON share_links (user_id);
