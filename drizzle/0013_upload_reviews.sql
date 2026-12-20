ALTER TABLE "file_objects"
  ADD COLUMN "original_name" text,
  ADD COLUMN "ocr_text" text,
  ADD COLUMN "review_revision" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE INDEX "file_original_name_search_idx" ON "file_objects"
  USING GIN (to_tsvector('english', "original_name"))
  WHERE "original_name" IS NOT NULL AND "original_name" <> "name";
--> statement-breakpoint
CREATE TABLE "upload_reviews" (
  "file_id" uuid PRIMARY KEY REFERENCES "file_objects" ("id") ON DELETE CASCADE,
  "state" text DEFAULT 'preparing' NOT NULL CHECK ("state" IN ('preparing', 'pending', 'approved', 'skipped')),
  "suggested_stem" text,
  "evidence" text,
  "filing_override" integer DEFAULT 0 NOT NULL CHECK ("filing_override" IN (0, 1)),
  "undo" jsonb,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "upload_reviews" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE FUNCTION bump_upload_review_revision_on_file() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF OLD.original_name IS NOT NULL AND
    (NEW.name IS DISTINCT FROM OLD.name OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at) THEN
    NEW.review_revision := OLD.review_revision + 1;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER upload_review_file_revision BEFORE UPDATE OF name, deleted_at ON "file_objects"
FOR EACH ROW EXECUTE FUNCTION bump_upload_review_revision_on_file();
--> statement-breakpoint
CREATE FUNCTION bump_upload_review_revision_on_membership() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  UPDATE file_objects SET review_revision = review_revision + 1
    WHERE id = COALESCE(NEW.file_id, OLD.file_id) AND original_name IS NOT NULL;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER upload_review_membership_revision AFTER INSERT OR DELETE ON "file_collections"
FOR EACH ROW EXECUTE FUNCTION bump_upload_review_revision_on_membership();
