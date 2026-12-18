ALTER TABLE file_objects ADD COLUMN IF NOT EXISTS upload_expires_at timestamptz;
