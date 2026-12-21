ALTER TABLE file_objects ADD COLUMN uploaded_at timestamptz;
--> statement-breakpoint
CREATE INDEX file_objects_owner_upload_date_idx
  ON file_objects (user_id, (coalesce(uploaded_at, created_at)) DESC)
  WHERE deleted_at IS NULL AND status <> 'uploaded';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS saved_views (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
  query text,
  file_type text,
  collection_id uuid,
  updated_at timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE saved_views
  ADD COLUMN uploaded_window text,
  ALTER COLUMN query DROP NOT NULL,
  DROP CONSTRAINT IF EXISTS saved_views_query_check,
  DROP CONSTRAINT IF EXISTS saved_views_file_type_check;
--> statement-breakpoint
ALTER TABLE saved_views
  ADD CONSTRAINT saved_views_query_length CHECK (char_length(btrim(query)) BETWEEN 1 AND 256),
  ADD CONSTRAINT saved_views_file_type CHECK (file_type IN
    ('pdf', 'document', 'spreadsheet', 'presentation', 'image', 'image-text', 'audio', 'video', 'other')),
  ADD CONSTRAINT saved_views_upload_window CHECK (uploaded_window IN ('today', 'this-week', 'last-7-days', 'last-30-days')),
  ADD CONSTRAINT saved_views_has_search CHECK (num_nonnulls(query, file_type, collection_id, uploaded_window) > 0);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS saved_views_user_name_unique ON saved_views (user_id, lower(name));
--> statement-breakpoint
ALTER TABLE saved_views ENABLE ROW LEVEL SECURITY;
