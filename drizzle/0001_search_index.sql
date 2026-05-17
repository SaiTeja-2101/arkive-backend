-- Phase 3: Postgres full-text search over filename + extracted_text.
-- We use a GENERATED ALWAYS AS STORED tsvector column so Postgres maintains
-- the index automatically — no triggers, no trgm — and we never INSERT it from
-- application code.
--
-- Weights:
--   A (highest) — file name. A keyword match in the title should outrank a
--                 body match. ts_rank_cd respects these weights.
--   B           — extracted text body.

ALTER TABLE "file_objects"
  ADD COLUMN IF NOT EXISTS "tsv" tsvector
  GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce("name", '')), 'A') ||
    setweight(to_tsvector('english', coalesce("extracted_text", '')), 'B')
  ) STORED;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "file_objects_tsv_idx"
  ON "file_objects" USING GIN ("tsv");
