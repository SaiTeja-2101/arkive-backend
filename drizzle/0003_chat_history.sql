-- Phase 5+: persistent chat history.
--
-- A `chat` is a conversation with Arkive. Each chat owns an ordered list of
-- messages (user or assistant). Assistant messages carry the structured
-- `sources` JSON so the frontend can rebuild citation chips + source cards
-- when a user revisits an old chat — no re-streaming, no re-retrieval.

CREATE TABLE IF NOT EXISTS "chats" (
  "id"              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id"         uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "title"           text NOT NULL DEFAULT 'New chat',
  "created_at"      timestamptz NOT NULL DEFAULT NOW(),
  "updated_at"      timestamptz NOT NULL DEFAULT NOW(),
  "last_message_at" timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS "chats_user_id_last_message_at_idx"
  ON "chats" ("user_id", "last_message_at" DESC);

CREATE TABLE IF NOT EXISTS "chat_messages" (
  "id"         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "chat_id"    uuid NOT NULL REFERENCES "chats"("id") ON DELETE CASCADE,
  "role"       text NOT NULL CHECK ("role" IN ('user', 'assistant')),
  "content"    text NOT NULL,
  "sources"    jsonb,
  "created_at" timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS "chat_messages_chat_id_created_at_idx"
  ON "chat_messages" ("chat_id", "created_at");
