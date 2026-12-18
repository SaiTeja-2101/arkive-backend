ALTER TABLE "file_objects"
  ADD COLUMN "embedding_model" text DEFAULT 'gemini-embedding-001' NOT NULL;
