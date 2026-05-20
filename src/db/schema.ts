import { sql } from "drizzle-orm";
import {
  bigint,
  customType,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";

/* -------------------------------------------------------------------------- */
/* Custom column type for Postgres `tsvector` (full-text search).              */
/* The `tsv` column on file_objects is a GENERATED ALWAYS AS STORED column    */
/* defined in drizzle/0001_search_index.sql — we declare it here so that      */
/* drizzle-kit doesn't think it's a stray column and propose to drop it.      */
/* -------------------------------------------------------------------------- */
const tsvector = customType<{ data: string; driverData: string }>({
  dataType() {
    return "tsvector";
  },
});

/* -------------------------------------------------------------------------- */
/* Enums                                                                       */
/* -------------------------------------------------------------------------- */
export const fileStatus = pgEnum("file_status", [
  "uploaded",
  "extracting",
  "ready",
  "failed",
]);

export const collectionKind = pgEnum("collection_kind", ["auto", "manual"]);

/* -------------------------------------------------------------------------- */
/* users — mirror of Supabase auth.users                                       */
/* -------------------------------------------------------------------------- */
export const users = pgTable("users", {
  id: uuid("id").primaryKey(),
  email: text("email").notNull(),
  fullName: text("full_name"),
  avatarUrl: text("avatar_url"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

/* -------------------------------------------------------------------------- */
/* file_objects — one row per uploaded file                                    */
/* -------------------------------------------------------------------------- */
export const fileObjects = pgTable(
  "file_objects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    mime: text("mime").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
    sha256: text("sha256").notNull(),
    storagePath: text("storage_path").notNull(),
    extractedText: text("extracted_text"),
    status: fileStatus("status").default("uploaded").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    // Maintained by Postgres via the GENERATED ALWAYS AS expression installed
    // in drizzle/0001_search_index.sql. Application code never writes to this
    // column — it is read directly via raw SQL in routes/search.ts.
    tsv: tsvector("tsv"),
  },
  (t) => [
    index("file_objects_user_id_idx").on(t.userId),
    index("file_objects_status_idx").on(t.status),
    // Per-user dedup: a user cannot have two non-deleted files with the same sha256.
    uniqueIndex("file_objects_user_sha256_unique")
      .on(t.userId, t.sha256)
      .where(sql`${t.deletedAt} IS NULL`),
  ],
);

export type FileObject = typeof fileObjects.$inferSelect;
export type NewFileObject = typeof fileObjects.$inferInsert;

/* -------------------------------------------------------------------------- */
/* file_chunks — text slices + Gemini text-embedding-004 vectors (768 dim)     */
/* If you swap to OpenAI text-embedding-3-small later, alter to 1536.          */
/* -------------------------------------------------------------------------- */
export const fileChunks = pgTable(
  "file_chunks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    fileId: uuid("file_id")
      .notNull()
      .references(() => fileObjects.id, { onDelete: "cascade" }),
    chunkIndex: integer("chunk_index").notNull(),
    content: text("content").notNull(),
    embedding: vector("embedding", { dimensions: 768 }),
    tokens: integer("tokens"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("file_chunks_file_id_idx").on(t.fileId)],
);

export type FileChunk = typeof fileChunks.$inferSelect;
export type NewFileChunk = typeof fileChunks.$inferInsert;

/* -------------------------------------------------------------------------- */
/* collections — manual or auto-grouped sets of files                          */
/* -------------------------------------------------------------------------- */
export const collections = pgTable(
  "collections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    kind: collectionKind("kind").default("manual").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("collections_user_slug_unique").on(t.userId, t.slug),
  ],
);

export type Collection = typeof collections.$inferSelect;
export type NewCollection = typeof collections.$inferInsert;

/* -------------------------------------------------------------------------- */
/* file_collections — m2m join                                                 */
/* -------------------------------------------------------------------------- */
export const fileCollections = pgTable(
  "file_collections",
  {
    fileId: uuid("file_id")
      .notNull()
      .references(() => fileObjects.id, { onDelete: "cascade" }),
    collectionId: uuid("collection_id")
      .notNull()
      .references(() => collections.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.fileId, t.collectionId] })],
);

/* -------------------------------------------------------------------------- */
/* chats — one row per conversation thread                                     */
/* -------------------------------------------------------------------------- */
export const chats = pgTable(
  "chats",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text("title").default("New chat").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("chats_user_id_last_message_at_idx").on(t.userId, t.lastMessageAt),
  ],
);

export type Chat = typeof chats.$inferSelect;
export type NewChat = typeof chats.$inferInsert;

/* -------------------------------------------------------------------------- */
/* chat_messages — ordered messages inside a chat                              */
/*                                                                             */
/* `sources` is only populated on assistant messages and stores the same       */
/* shape the NDJSON `{"type":"sources",...}` event emits, so the frontend can  */
/* rebuild citation chips + source cards from saved data without re-streaming. */
/* -------------------------------------------------------------------------- */
export type SourceRef = {
  id: number;
  fileId: string;
  name: string;
  snippets: string[];
};

export const chatMessages = pgTable(
  "chat_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    chatId: uuid("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["user", "assistant"] }).notNull(),
    content: text("content").notNull(),
    sources: jsonb("sources").$type<SourceRef[]>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("chat_messages_chat_id_created_at_idx").on(t.chatId, t.createdAt),
  ],
);

export type ChatMessage = typeof chatMessages.$inferSelect;
export type NewChatMessage = typeof chatMessages.$inferInsert;
