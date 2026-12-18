# Arkive Backend

Arkive is a personal file store you can search by meaning and ask questions about. You upload your documents, and behind the scenes the backend reads them, indexes them, and makes them findable by what they say rather than by their filename. On top of that, it answers questions in plain language using only your own files, and shows you which file each part of the answer came from.

This repository is the server side: the HTTP API, the background workers that process files, and the database schema. The web app lives in [`arkive-frontend`](../arkive-frontend), and both halves talk to the same Supabase project (auth, Postgres, and file storage). If you are deploying rather than developing, see [`DEPLOYMENT.md`](../DEPLOYMENT.md) in the repository root.

## Features

- Hybrid search that runs keyword and semantic matching together, so a rough description still finds the right file.
- Chat grounded in your documents (retrieval-augmented generation), with answers streamed back and cited to their sources.
- Text extraction from PDFs, with OCR for scanned pages, plus transcription for audio and video and descriptions for images.
- Automatic sorting of files into collections such as invoices, resumes, notes, and contracts.
- Duplicate and stale-file detection, surfaced as suggestions you can resolve or dismiss.
- Collections and nested folders, created automatically or by hand.
- A trash that restores on demand and is permanently purged after 30 days.
- Public share links with optional expiry and revocation.

## Architecture

A request to upload a file is quick. The slow, interesting work happens afterward on a queue, so the API stays responsive while files are processed in the background.

```
                  ┌──────────────────────────────┐
   Frontend  ───► │        Express API           │ ───►  Postgres (Supabase)
  (Bearer JWT)    │  requireAuth → route handlers │       + pgvector
                  └──────────────┬───────────────┘ ───►  Supabase Storage
                                 │ enqueue
                                 ▼
                      ┌──────────────────────┐
                      │  pg-boss job queue   │
                      └──────────┬───────────┘
                                 ▼
            extract  ──►  embed  ──►  categorize        (+ daily purge-trash cron)
```

**The upload pipeline.** A file moves through a few states as it is processed:

1. The client asks for a signed upload URL (`POST /api/files/upload-url`). A row is created with status `uploaded`, and a per-user unique index on the content hash catches re-uploads of the same file.
2. The browser uploads the bytes directly to Supabase Storage, then calls `POST /api/files/commit`. The API checks that the object exists and matches the reserved size. It changes the file to `extracting` and queues the job in one database transaction. Repeating commit returns the existing file.
3. The extract worker saves the text and marks the file `ready`. Postgres can search the text immediately. When Gemini is configured, the worker queues semantic indexing and categorization in the same transaction.
4. The embed worker computes all replacement vectors before it changes the index. It saves the chunks and file centroid together, so provider failures leave the previous vectors available for search.
5. The categorize worker uses Workers AI or Gemini to classify the file and link it to an automatic collection.

**Search.** `GET /api/search` runs two queries in parallel: Postgres full-text search against a generated `tsvector` column, and vector similarity against the chunk embeddings. The two result lists are combined with Reciprocal Rank Fusion so that something ranking well in either method rises to the top. If the embedding call fails, search falls back to keyword-only rather than erroring.

**Chat.** `POST /api/chats/:id/messages` embeds the question, retrieves the closest chunks, groups them by file into numbered sources, and streams Gemini's answer back as newline-delimited JSON. The stream sends a `sources` event first, then a series of `delta` events as text arrives, and finally a `done` event (or `error` if something fails).

**Auth.** Every `/api/*` route except the public share link goes through `requireAuth`, which validates the Supabase JWT from the `Authorization` header and upserts the user into the local `users` table so foreign keys resolve. The lookup is cached briefly in memory to avoid hitting the database on every request.

**Jobs.** Background work runs on pg-boss, which stores its queue in the same Postgres database, so there is no separate broker to run. The pg-boss instance is a singleton started once at boot. Workers are written to be safe to re-run. A scheduled job runs daily at 03:00 UTC to permanently delete files that have been in the trash past their retention window.

## Tech stack

- Node.js 22 and TypeScript, as an ESM project with `NodeNext` resolution.
- Express for the HTTP layer.
- PostgreSQL with the pgvector extension, hosted on Supabase, for both relational data and vector search.
- Drizzle ORM over the `postgres-js` driver (with `prepare: false`, required by Supabase's session pooler).
- pg-boss for the background job queue.
- Supabase for authentication, file storage, and the database.
- Google Gemini for embeddings, categorization, OCR, image description, and chat. OpenRouter is used optionally for audio and video transcription.

## Getting started

You will need Node.js 22 and a Supabase project with a private storage bucket named `files`. Gemini is optional. Leave its key blank for keyword search across filenames, selectable PDF text, and plain-text files.

```bash
npm install
cp .env.example .env     # then fill in the values below
npm run db:migrate       # apply all SQL migrations to your development database
npm run dev              # start the dev server with hot reload
```

Once it is running, `GET http://localhost:4000/health` returns `{ "ok": true }`.

`npm run db:migrate` applies the SQL migrations in `drizzle/` in order. Run it against a fresh staging database first. The SQL migrations include the generated keyword-search column and its index. The environment is validated at startup in `src/env.ts`.

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `SUPABASE_URL` | yes | Your Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | yes | Service-role key. Server only, never send it to the browser |
| `DATABASE_URL` | yes | Supabase session pooler connection string (port 5432) |
| `WORKER_API_TOKEN`, `ACCOUNT_ID` | no | Configure both to use Workers AI for embeddings, transcription, and automatic categorization |
| `GEMINI_API_KEY` | no | Enables OCR, image descriptions, automatic categorization, chat, and embeddings when Workers AI is unconfigured |
| `PORT` | no | Defaults to `4000` |
| `CORS_ORIGIN` | no | Allowed frontend origin. Defaults to `http://localhost:3000` |
| `PUBLIC_APP_URL` | no | Base URL used when building public share links |
| `STORAGE_BUCKET` | no | Storage bucket name. Defaults to `files` |
| `OPENROUTER_API_KEY` | no | Enables audio and video transcription when Workers AI is unconfigured |

## Project structure

```
src/
  index.ts          Express setup, route mounting, worker registration, server start
  env.ts            Environment validation (Zod)
  db/
    client.ts       Drizzle client over postgres-js
    schema.ts       Database schema
  routes/           One file per API area (files, search, chats, collections, ...)
  jobs/             Background workers and the pg-boss queue setup
  lib/              Embeddings, RAG, OCR, transcription, chunking, and other helpers
  middleware/       requireAuth (Supabase JWT validation + user upsert)
drizzle/            SQL migrations (source of truth for production)
scripts/            One-off maintenance scripts
```

## API reference

Every route below is under `/api` and requires a Supabase token in the `Authorization: Bearer <token>` header. The single exception is `GET /api/share/:token`, which is public so that share links work without an account.

### Files

| Method | Path | Description |
|---|---|---|
| POST | `/files/upload-url` | Get a signed upload URL and create the file row |
| POST | `/files/commit` | Confirm the upload finished and start processing |
| GET | `/files` | List files (home, recent, shared, or trash views) |
| GET | `/files/:id` | Get a single file |
| POST | `/files/:id/open` | Record that a file was opened, for the Recent view |
| GET | `/files/:id/download-url` | Get a short-lived signed download URL |
| PATCH | `/files/:id` | Rename a file |
| DELETE | `/files/:id` | Move a file to the trash |
| PATCH | `/files/:id/restore` | Restore a file from the trash |
| DELETE | `/files/:id/purge` | Permanently delete a file |
| POST | `/files/:id/share` | Create a share link |
| GET | `/files/:id/shares` | List a file's active share links |

### Search and chat

| Method | Path | Description |
|---|---|---|
| GET | `/search` | Hybrid keyword and semantic search |
| POST | `/chats` | Create a chat |
| GET | `/chats` | List chats |
| GET | `/chats/:id` | Get a chat with its message history |
| PATCH | `/chats/:id` | Rename a chat |
| DELETE | `/chats/:id` | Delete a chat |
| POST | `/chats/:id/messages` | Send a message and stream the answer |

### Collections, suggestions, and sharing

| Method | Path | Description |
|---|---|---|
| GET | `/collections` | List collections with file counts |
| GET | `/collections/:id/files` | Get a collection with its breadcrumb, subfolders, and files |
| POST | `/collections` | Create a collection or folder |
| PATCH | `/collections/:id` | Rename a collection |
| DELETE | `/collections/:id` | Delete a collection (the files themselves are kept) |
| POST | `/collections/:id/files` | Add a file to a collection |
| DELETE | `/collections/:id/files/:fileId` | Remove a file from a collection |
| GET | `/suggestions` | List active duplicate and stale-file suggestions |
| PATCH | `/suggestions/:id/dismiss` | Dismiss a suggestion |
| PATCH | `/suggestions/:id/resolve` | Resolve a suggestion |
| DELETE | `/shares/:id` | Revoke a share link |
| GET | `/share/:token` | Resolve a public share link (no auth) |

### Account

| Method | Path | Description |
|---|---|---|
| GET | `/me` | Get the current user's profile |
| DELETE | `/me` | Delete the account and all of its data |
| GET | `/storage` | Storage usage, broken down by file type |

## Background jobs

| Job | Runs when | What it does |
|---|---|---|
| `extract-file` | After commit | Downloads the file, extracts text by type (PDF, OCR, transcription, image description), marks it `ready`, then queues embed and categorize |
| `embed-file` | After extract | Chunks the text, embeds it with Gemini, stores vectors, and computes the per-file average for duplicate detection |
| `categorize-file` | After extract | Classifies the file with Workers AI or Gemini and links it to an automatic collection |
| `purge-trash` | Daily, 03:00 UTC | Permanently deletes files left in the trash beyond the retention window, including their stored blobs |

## Database

Schema is defined in `src/db/schema.ts`; migrations live in `drizzle/`. The main tables:

| Table | Purpose |
|---|---|
| `users` | Mirror of Supabase auth users, so foreign keys resolve locally |
| `file_objects` | One row per file: metadata, status, extracted text, per-file embedding, soft-delete timestamp |
| `file_chunks` | Text chunks and their embeddings, used for search and chat |
| `collections` | Folders and auto categories; self-referencing `parent_id` for nesting |
| `file_collections` | Links files to collections (many-to-many) |
| `chats`, `chat_messages` | Chat threads and their messages, including stored source references |
| `suggestions` | Duplicate and stale-file cards |
| `share_links` | Public share tokens with expiry and revocation |

Two migrations are worth knowing about: a generated `tsvector` column powers full-text search (do not write to it from application code), and an HNSW index over the chunk embeddings powers vector search using cosine distance.

## Scripts

```bash
npm run dev          # dev server with hot reload (tsx watch)
npm run build        # type-check and compile to dist/
npm start            # run the compiled server
npm run db:push      # apply the schema to the database
npm run db:generate  # generate a migration from schema changes
```

### Cloudflare Workers AI staging

Use the [Workers Free plan](https://developers.cloudflare.com/workers-ai/platform/pricing/) for the shared daily allowance of 10,000 neurons. Set `WORKER_API_TOKEN` and `ACCOUNT_ID` together. EmbeddingGemma 2 handles queries and documents. Whisper Large V3 Turbo transcribes audio and video in 60-second segments through the existing extraction worker. Gemma 4 assigns each file one automatic category using file metadata and up to 1,500 characters of extracted text. Leave `GEMINI_API_KEY` empty for staging that uses Cloudflare for AI calls.

Apply the migrations before restarting API and worker processes. Older vectors remain available for Gemini and qualify for Cloudflare search after re-indexing. To enqueue an initial batch from your staging backend directory, run

```powershell
node scripts/backfill-embeddings.mjs --model=@cf/google/embeddinggemma-2 --limit=25
```

Run another batch once the current jobs finish. Keyword lookup is available while embeddings are pending or the Cloudflare quota is exhausted. Retry failed media processing after the daily Cloudflare reset at 00:00 UTC.

There is no separate linter or test runner; type-checking happens through `npm run build`. The `scripts/` folder holds one-off maintenance tasks, for example backfilling embeddings or re-running categorization across existing files.

## Conventions worth knowing

- Because this is ESM with `NodeNext` resolution, relative imports must include the `.js` extension even though the source files are `.ts`, for example `import { db } from "../db/client.js"`.
- Async route handlers are wrapped with `ah()` from `src/lib/asyncHandler.ts` so that a thrown error reaches the error middleware instead of crashing the process.
- Deletes are soft: a `deleted_at` timestamp is set, reads filter those rows out, and the purge job removes them for good later.
- The embedding dimension is fixed at 768. Changing it means altering the vector column and rebuilding its index.

## Deployment

The backend is set up to run on Render and the frontend on Vercel, both pointing at the same Supabase project. Full step-by-step instructions are in [`DEPLOYMENT.md`](../DEPLOYMENT.md).
