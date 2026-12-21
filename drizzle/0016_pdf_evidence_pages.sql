ALTER TABLE file_objects ADD COLUMN pdf_pages_indexed boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE file_chunks ADD COLUMN page_number integer CHECK (page_number > 0);
--> statement-breakpoint
CREATE TABLE file_pdf_pages (
  file_id uuid NOT NULL REFERENCES file_objects(id) ON DELETE CASCADE,
  page_number integer NOT NULL CHECK (page_number > 0),
  content text NOT NULL,
  PRIMARY KEY (file_id, page_number)
);
--> statement-breakpoint
CREATE INDEX file_pdf_pages_content_idx ON file_pdf_pages USING gin (to_tsvector('english', content));
--> statement-breakpoint
ALTER TABLE file_pdf_pages ENABLE ROW LEVEL SECURITY;
