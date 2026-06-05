-- Phase 7: file-level centroid embeddings + a generic suggestions table.
--
-- The centroid is the per-file mean of its chunk embeddings. With a single
-- vector per file we can answer "what other files look like this one" with
-- one pgvector query, indexed for sub-millisecond lookups.

-- File-level centroid embedding (mean of chunks)
ALTER TABLE "file_objects"
  ADD COLUMN IF NOT EXISTS "embedding" vector(768);

-- Partial HNSW index — same operator class as file_chunks.embedding so the
-- planner uses `<=>` (cosine distance). The partial WHERE keeps the index
-- small: soft-deleted files don't participate in dedup anyway.
CREATE INDEX IF NOT EXISTS "file_objects_embedding_idx"
  ON "file_objects" USING hnsw ("embedding" vector_cosine_ops)
  WHERE "deleted_at" IS NULL;

-- Generic suggestions table — one row per "Arkive noticed something".
-- Kinds today: duplicate, stale. payload shape is kind-specific JSONB.
CREATE TABLE IF NOT EXISTS "suggestions" (
  "id"          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id"     uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "kind"        text NOT NULL CHECK ("kind" IN ('duplicate', 'stale')),
  "payload"     jsonb NOT NULL,
  "status"      text NOT NULL CHECK ("status" IN ('active', 'dismissed', 'resolved')) DEFAULT 'active',
  "created_at"  timestamptz NOT NULL DEFAULT NOW(),
  "resolved_at" timestamptz
);

CREATE INDEX IF NOT EXISTS "suggestions_user_status_idx"
  ON "suggestions" ("user_id", "status");
