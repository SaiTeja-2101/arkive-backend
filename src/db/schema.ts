import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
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
import { SEARCH_TYPES, UPLOAD_WINDOWS } from "../lib/search-filters.js";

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
export const imageTextStatus = pgEnum("image_text_status", ["ready", "empty", "unsupported", "unavailable"]);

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

export const apiRateLimits = pgTable(
  "api_rate_limits",
  {
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    scope: text("scope").notNull(),
    resetAt: timestamp("reset_at", { withTimezone: true }).notNull(),
    hits: integer("hits").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.scope] }),
    check("api_rate_limits_hits_check", sql`${table.hits} > 0`),
  ],
);

export const savedViews = pgTable(
  "saved_views",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    q: text("query"),
    type: text("file_type", { enum: SEARCH_TYPES }),
    uploaded: text("uploaded_window", { enum: UPLOAD_WINDOWS }),
    // Retain the collection ID after deletion so the view can show it as unavailable.
    collection: uuid("collection_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("saved_views_user_name_unique").on(t.userId, sql`lower(${t.name})`)],
);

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
    originalName: text("original_name"),
    uploadedAt: timestamp("uploaded_at", { withTimezone: true }),
    pdfPagesIndexed: boolean("pdf_pages_indexed").default(false).notNull(),
    ocrText: text("ocr_text"),
    reviewRevision: integer("review_revision").default(0).notNull(),
    imageTextStatus: imageTextStatus("image_text_status"),
    // File-level centroid (mean of chunks). Maintained by the embed worker
    // after chunks land. Null until embedding finishes; null on files that
    // never produce chunks (images, failed extraction). Indexed via HNSW in
    // drizzle/0004_dedup_suggestions.sql for near-duplicate search.
    embedding: vector("embedding", { dimensions: 768 }),
    embeddingModel: text("embedding_model").notNull().default("gemini-embedding-001"),
    status: fileStatus("status").default("uploaded").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    uploadExpiresAt: timestamp("upload_expires_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    // Set to NOW() whenever the file is opened in the viewer (via
    // POST /api/files/:id/open). Distinct from created_at (upload time); the
    // dashboard's "Recently opened" / Recent view sort by this. See
    // drizzle/0005_last_opened.sql.
    lastOpenedAt: timestamp("last_opened_at", { withTimezone: true }),
    // Maintained by Postgres via the GENERATED ALWAYS AS expression installed
    // in drizzle/0001_search_index.sql. Application code never writes to this
    // column — it is read directly via raw SQL in routes/search.ts.
    tsv: tsvector("tsv"),
  },
  (t) => [
    index("file_objects_user_id_idx").on(t.userId),
    index("file_objects_status_idx").on(t.status),
    index("file_objects_user_last_opened_idx").on(t.userId, t.lastOpenedAt.desc()),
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
    pageNumber: integer("page_number"),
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

export const filePdfPages = pgTable("file_pdf_pages", {
  fileId: uuid("file_id").notNull().references(() => fileObjects.id, { onDelete: "cascade" }),
  pageNumber: integer("page_number").notNull(),
  content: text("content").notNull(),
}, (t) => [primaryKey({ columns: [t.fileId, t.pageNumber] })]);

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
    // Parent folder (self-reference). NULL = top-level. Only manual collections
    // (folders) nest; auto-collections stay flat with parent_id NULL.
    parentId: uuid("parent_id").references(
      (): AnyPgColumn => collections.id,
      { onDelete: "cascade" },
    ),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    // Slug uniqueness is auto-collection-only so manual folders can repeat names
    // across different parents (and the categoriser keeps its ON CONFLICT upsert).
    uniqueIndex("collections_user_slug_auto_unique")
      .on(t.userId, t.slug)
      .where(sql`kind = 'auto'`),
    index("collections_parent_id_idx").on(t.parentId),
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

export type UploadReviewUndo = {
  revision: number;
  previousName: string;
  added: string[];
  removed: string[];
  previousFilingOverride: boolean;
};

export const uploadReviews = pgTable("upload_reviews", {
  fileId: uuid("file_id").primaryKey().references(() => fileObjects.id, { onDelete: "cascade" }),
  state: text("state", { enum: ["preparing", "pending", "approved", "skipped"] }).default("preparing").notNull(),
  suggestedStem: text("suggested_stem"),
  evidence: text("evidence"),
  filingOverride: integer("filing_override").default(0).notNull(),
  undo: jsonb("undo").$type<UploadReviewUndo>(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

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
    // Keep the scope after a file is purged. A null ID means library-wide chat.
    sourceFileId: uuid("source_file_id"),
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
  pageNumber?: number;
  /** File type + size, surfaced on the chat source card. Optional for back-compat
   * with messages persisted before these were captured. */
  mime?: string;
  size?: number;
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

/* -------------------------------------------------------------------------- */
/* suggestions — "Arkive noticed something" cards.                             */
/*                                                                             */
/* Generic over kind:                                                          */
/*   duplicate — { fileA, fileB, similarity }  (canonical: fileA < fileB)     */
/*   stale     — { fileIds: string[], olderThanDays: number }                 */
/* -------------------------------------------------------------------------- */
export type DuplicateSuggestionPayload = {
  fileA: string;
  fileB: string;
  similarity: number;
};

export type StaleSuggestionPayload = {
  fileIds: string[];
  olderThanDays: number;
};

export type SuggestionPayload =
  | DuplicateSuggestionPayload
  | StaleSuggestionPayload;

export const suggestions = pgTable(
  "suggestions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["duplicate", "stale"] }).notNull(),
    payload: jsonb("payload").$type<SuggestionPayload>().notNull(),
    status: text("status", {
      enum: ["active", "dismissed", "resolved"],
    })
      .default("active")
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [index("suggestions_user_status_idx").on(t.userId, t.status)],
);

export type Suggestion = typeof suggestions.$inferSelect;
export type NewSuggestion = typeof suggestions.$inferInsert;

/* -------------------------------------------------------------------------- */
/* share_links — public, token-based file shares (Phase 10)                    */
/*                                                                             */
/* A link is "active" when revoked_at IS NULL AND (expires_at IS NULL OR in    */
/* the future). The unauthenticated GET /api/share/:token route resolves a     */
/* token to a short-lived signed download URL. See drizzle/0006_share_links.sql*/
/* -------------------------------------------------------------------------- */
export const shareLinks = pgTable(
  "share_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    fileId: uuid("file_id")
      .notNull()
      .references(() => fileObjects.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    index("share_links_file_id_idx").on(t.fileId),
    index("share_links_user_id_idx").on(t.userId),
  ],
);

export type ShareLink = typeof shareLinks.$inferSelect;
export type NewShareLink = typeof shareLinks.$inferInsert;
