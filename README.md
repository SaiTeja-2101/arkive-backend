# Arkive Backend

The Arkive backend is an Express API and a set of background workers. It handles uploads, search, Atlas chat, collections, and file sharing for the [Arkive web app](https://github.com/SaiTeja-2101/arkive-frontend).

![A sample workshop screenshot found by its recognized text, with the original image open beside the search results](docs/images/screenshot-search.webp)

## Architecture

```mermaid
flowchart LR
    Web["Next.js app"] -->|"Supabase access token"| API["Express API"]
    Web -->|"Signed upload and download URLs"| Storage["Private Supabase Storage"]
    API --> Auth["Supabase Auth"]
    API --> DB["Postgres and pgvector"]
    API --> Storage
    DB --- Queue["pg-boss"]
    Queue --> Workers["File processing workers"]
    Workers --> Storage
    Workers --> DB
    Workers --> AI["Cloudflare Workers AI"]
    API --> AI
```

The API and workers currently run in the same Node.js service. pg-boss stores jobs in Postgres, so local development uses the same database for application data and the queue.

1. **Reserve and upload.** The API locks the account row before checking its 5 GiB allowance and reserving space. The browser then uploads directly to the private bucket. Pending uploads and files in Trash count toward usage.
2. **Verify and process.** Confirmation checks the stored file size and queues extraction in the same transaction. Workers read supported documents, screenshots, and media. Text becomes available for keyword search before optional embeddings and categorization finish.
3. **Search and ask.** Search combines PostgreSQL full-text search with pgvector ranking when embeddings are available. Atlas streams answers from retrieved passages and includes page citations when a PDF page can be identified.
4. **Keep files private.** The API checks ownership before returning private files or issuing signed download links. Users can create and revoke explicit public shares. PostgreSQL also stores per-account request limits.

**Stack** · Node.js 22, TypeScript, Express, Drizzle, PostgreSQL, pgvector, pg-boss, Supabase Auth and Storage, and Cloudflare Workers AI.

## Run locally

Use Node.js 22 and a development or staging Supabase project. Create a private `files` bucket with a 50 MiB file limit. Keep local development on a separate Supabase project.

```bash
git clone https://github.com/SaiTeja-2101/arkive-backend.git
cd arkive-backend
npm ci
cp .env.example .env
```

On PowerShell, use `Copy-Item .env.example .env` for the copy step.

| Variable | Value |
| --- | --- |
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-side Supabase secret key. Keep it out of the frontend and Git. |
| `DATABASE_URL` | Supabase Postgres connection string. The documented setup uses the session pooler on port 5432. |
| `CORS_ORIGIN` | Frontend origin. Defaults to `http://localhost:3000`. |
| `PUBLIC_APP_URL` | Frontend base URL used to generate share links. |
| `STORAGE_BUCKET` | Private bucket name. Defaults to `files`. |
| `WORKER_API_TOKEN`, `ACCOUNT_ID` | Set both for Workers AI. Enables Atlas, embeddings, supported screenshot OCR, transcription, and automatic categorization. |
| `OPS_ALERT_WEBHOOK_URL` | Optional HTTPS receiver for operational alerts. |
| `PORT` | Defaults to `4000`. Render supplies its own port. |

The [environment template](.env.example) has optional Gemini and OpenRouter settings. Gemini can provide OCR for scanned PDFs. Keyword search works without an AI provider for filenames and locally extracted text.

After filling in `.env`, run the migrations against your development database and start the API.

```bash
npm run db:migrate
npm run dev
```

Open [localhost:4000/health](http://localhost:4000/health) to check that the process is running. Start the frontend to test the full workflow.

## API overview

Private endpoints expect a Supabase token as `Authorization: Bearer <token>`.

| Endpoint | Purpose |
| --- | --- |
| `POST /api/files/upload-url` and `POST /api/files/commit` | Reserve space, verify the upload, and queue processing |
| `GET /api/search` and `/api/saved-views` | Search and manage saved filters |
| `/api/upload-reviews` and `/api/collections` | Review suggestions and organize files |
| `POST /api/chats/:id/messages` | Stream an Atlas answer with sources |
| `GET /api/share/:token` | Open an explicit public share without signing in |
| `GET /health` | Check API liveness |

## Project layout

| Path | Purpose |
| --- | --- |
| `src/routes/` | API endpoints |
| `src/middleware/` | Authentication and per-account request limits |
| `src/jobs/` | Queue setup, processing workers, and scheduled cleanup |
| `src/lib/` | Search, AI providers, Storage, and alerting helpers |
| `src/db/` and `drizzle/` | Database schema and migrations |
| `scripts/` | Maintenance commands for indexing and categorization |

Run `npm run build` to compile and type-check or `npm start` to run the compiled server.

## Deploy to Render

1. Use a separate production Supabase project with Google sign-in and a private bucket. Back up existing data and apply the tracked migrations through `0017_launch_guardrails` before starting this code. [Supabase production checklist](https://supabase.com/docs/guides/deployment/going-into-prod)
2. Create a Node.js 22 web service from this repository. Use `npm ci && npm run build` to build, `npm start` to run, and `/health` for the health check. Choose an always-on instance because the API also runs the queue workers. [Render hosting limits](https://render.com/docs/free)
3. Set the server-only environment variables. Set `CORS_ORIGIN` and `PUBLIC_APP_URL` to the production frontend URL, then give Vercel the deployed API URL. [Frontend deployment](https://github.com/SaiTeja-2101/arkive-frontend#deploy-to-vercel)
4. Verify a live upload moves from reservation through processing to search. Check private file access with two accounts and verify that a public share opens and can be revoked.
5. Connect the alert destination, add an external uptime check, and schedule database and file backups separately. See the [recovery runbook](RECOVERY.md) for alert thresholds and restore checks.
