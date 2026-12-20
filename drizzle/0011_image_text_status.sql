CREATE TYPE "image_text_status" AS ENUM ('ready', 'empty', 'unsupported', 'unavailable');
--> statement-breakpoint
ALTER TABLE "file_objects" ADD COLUMN "image_text_status" "image_text_status";
