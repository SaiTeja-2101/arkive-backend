# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev          # tsx watch src/index.ts — hot-reload dev server
npm run build        # tsc → dist/
npm start            # node dist/index.js — run the compiled server
npm run db:generate  # drizzle-kit generate — emit a new migration from schema.ts diff
npm run db:push      # drizzle-kit push — apply schema to DATABASE_URL (dev shortcut)
node scripts/backfill-embeddings.mjs  # one-shot: enqueue embed jobs for ready files lacking chunks
```

There is no test runner or linter configured. Type-checking happens via `npm run build`.

The project is ESM (`"type": "module"`) with `NodeNext` resolution — **relative imports MUST include the `.js` extension** even though source files are `.ts` (e.g. `import { db } from "../db/client.js"`).

## Architecture

This is the backend API for **Arkive**, a personal-files RAG service. Users upload files, the backend extracts text, embeds it, and serves hybrid keyword+semantic search plus a streaming chat endpoint that answers from the user's own files.

### Request → background pipeline

The hot path is upload, but the interesting work is asynchronous:

1. **Upload** (`routes/files.ts`): client requests a Supabase Storage signed URL via `POST /api/files/upload-url`. The DB row is created with `status="uploaded"` and a per-user `(user_id, sha256)` unique index dedups re-uploads of the same content.
2. **Commit** (`POST /api/files/commit`): client tells the server the PUT succeeded; status flips to `extracting` and an `extract-file` job is enqueued in pg-boss.
3. **Extract worker** (`jobs/extract.ts`): downloads the blob from Supabase Storage, runs per-mime extraction (PDFs via `pdf-parse`, text/JSON inline), sanitizes NUL bytes, writes `extracted_text`, flips status to `ready`, then enqueues an `embed-file` job.
4. **Embed worker** (`jobs/embed.ts`): chunks the text, calls Gemini's `batchEmbedContents` (768 dims via Matryoshka truncation), wipes prior chunks for the file (idempotent — safe to re-run), inserts new `file_chunks` rows.

Both workers register at boot in `src/index.ts` via `registerExtractWorker` / `registerEmbedWorker`. **pg-boss is a singleton**: import `getBoss()` from `jobs/queue.ts` rather than constructing a new client. The instance is started once in `main()` and shared by every enqueue site.

### Search and chat

- `GET /api/search` (`routes/search.ts`) runs **hybrid retrieval**: Postgres FTS (against the generated `tsv` column) and pgvector cosine (against `file_chunks.embedding`) fire in parallel, then results are fused with **Reciprocal Rank Fusion** (`k=60`). Snippets prefer FTS `ts_headline` output (with `[[h]]…[[/h]]` highlight markers); vector-only hits fall back to the top chunk trimmed. If the Gemini query embedding call fails, the route gracefully degrades to FTS-only.
- `POST /api/chat` (`routes/chat.ts`) is the **RAG path**: embed the question (`RETRIEVAL_QUERY`), vector-search top-K chunks, group by file into numbered `<source>` blocks, stream Gemini 2.5-flash output back as **NDJSON** events: `{type:"sources"}`, repeated `{type:"delta"}`, then `{type:"done"}` (or `{type:"error"}`). Thinking is disabled (`thinkingBudget: 0`) — RAG synthesis doesn't benefit from it.

### Auth

All `/api/*` routes go through `middleware/requireAuth.ts`. It validates the `Authorization: Bearer <jwt>` against Supabase, then **upserts the user into the local `users` table** (cached 60s in-process to avoid hammering the DB on every request) so FKs from `file_objects`/`collections` always resolve. `req.user` is the in-request handle.

### Database

- Drizzle ORM over `postgres-js` with `prepare: false` (required for Supabase's session pooler).
- Schema lives in `src/db/schema.ts`. Migrations live in `drizzle/`.
- The `0001_search_index.sql` migration adds a `GENERATED ALWAYS AS STORED` tsvector column (`name` weighted A, `extracted_text` weighted B) — search routes query the `tsv` column directly; never INSERT into it from application code.
- `0002_vector_index.sql` adds an HNSW index using `vector_cosine_ops` — keep using `<=>` (cosine distance) for queries; switching operators silently disables the index.

### Important conventions

- **Async Express handlers**: wrap every async route handler with `ah()` from `lib/asyncHandler.ts` so rejections forward to the error middleware. Bare `async (req, res) => {…}` will crash the process on a throw.
- **Embedding dimension is 768** (Gemini gemini-embedding-001 with `outputDimensionality: 768`). Changing this requires altering `file_chunks.embedding` and rebuilding the HNSW index.
- **Soft delete**: `file_objects.deleted_at` is set instead of row removal. Every read filters `deleted_at IS NULL`; workers also bail out early on soft-deleted rows.
- **pgvector literals**: pass vectors to `sql` as a string via `toPgVector(vec)` then cast `::vector` in the query — Drizzle's `sql` template doesn't handle JS arrays for vectors.
- **Sanitize extracted text**: PDF text occasionally contains NUL bytes that Postgres rejects in TEXT columns. `extract.ts:sanitizeText` strips them; apply the same treatment to any new extractor.

## Environment

Required (see `.env.example`): `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `DATABASE_URL` (Supabase Session Pooler URI on port 5432), `GEMINI_API_KEY`. Optional: `PORT` (4000), `CORS_ORIGIN` (`http://localhost:3000`), `STORAGE_BUCKET` (`files`). Env is validated at boot in `src/env.ts` and the process exits on schema failure.
