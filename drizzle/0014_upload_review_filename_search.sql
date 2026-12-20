DROP INDEX "file_original_name_search_idx";
--> statement-breakpoint
CREATE INDEX "file_original_name_search_idx" ON "file_objects"
  USING GIN (to_tsvector('english', "original_name" || ' ' || translate("original_name", '._-', '   ')))
  WHERE "original_name" IS NOT NULL AND "original_name" <> "name";
