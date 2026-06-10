# Arkive Backend

The server behind Arkive, a personal file store you can actually search and talk to. Upload your files and the backend pulls out the text, indexes it, and lets you find things by meaning instead of exact filenames. You can also ask questions and get answers built from your own documents, with links back to the files they came from.

The web app lives in [`arkive-frontend`](../arkive-frontend). Both connect to the same Supabase project. For production setup, see [`DEPLOYMENT.md`](../DEPLOYMENT.md).

## Features

- Search that combines keyword and semantic matching, so close-enough wording still finds the file.
- Chat over your files with answers grounded in your documents and cited back to the source.
- Text extraction from PDFs (with OCR for scanned ones), images, and audio/video.
- Files sorted automatically into collections like invoices, notes, and contracts.
- Duplicate and stale-file detection shown as suggestions you can act on or dismiss.
- Trash with restore, plus public share links.

## Built with

Node 22, TypeScript, and Express. Postgres with the pgvector extension (on Supabase) holds the data, accessed through Drizzle. Background jobs run on pg-boss, and Google Gemini handles embeddings, categorization, and chat.

## Getting started

You'll need Node 22, a Supabase project with a storage bucket named `files`, and a Gemini API key.

```bash
npm install
cp .env.example .env   # then fill it in
npm run db:push        # set up the database
npm run dev
```

The `.env` needs `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `DATABASE_URL`, and `GEMINI_API_KEY` at minimum. The rest are optional and documented in `.env.example`.

Once it's running, `GET http://localhost:4000/health` returns `{ "ok": true }`.

## Scripts

- `npm run dev` - dev server with hot reload
- `npm run build` - type-check and compile to `dist/`
- `npm start` - run the compiled server
- `npm run db:push` - apply the schema to the database
- `npm run db:generate` - create a migration from schema changes

## API

Everything is under `/api/*` and needs a Supabase token in the `Authorization: Bearer <token>` header. The one exception is `GET /api/share/:token`, which serves public share links. The routes themselves live in `src/routes/`, one file per area (files, search, chats, collections, and so on).

One thing to know if you're editing the code: this is an ESM project, so relative imports need the `.js` extension even though the files are `.ts` (for example, `import { db } from "../db/client.js"`).
