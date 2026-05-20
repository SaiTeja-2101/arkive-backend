-- Phase 4: vector index on file_chunks.embedding for semantic search.
-- HNSW (Hierarchical Navigable Small World) is pgvector's best index type:
--   - O(log n) approximate nearest neighbour lookup
--   - No `lists` tuning parameter (unlike ivfflat)
--   - Works well even before the table is large
-- We use vector_cosine_ops because retrieval ranks by cosine distance (`<=>`).

CREATE INDEX IF NOT EXISTS "file_chunks_embedding_idx"
  ON "file_chunks" USING hnsw ("embedding" vector_cosine_ops);
