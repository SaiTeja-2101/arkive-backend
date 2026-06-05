// One-shot reindex (Phase 18). Makes existing files searchable:
//   1. Re-EXTRACT every ready file with NO/empty extracted_text — so the new
//      OCR fallback runs on scanned PDFs and they finally get a text layer.
//   2. Re-EMBED every ready file that HAS text but 0 chunks (orphaned embeds).
// Run once after restarting the backend (so the worker has the new OCR code):
//   node scripts/reindex.mjs
// Idempotent and safe to re-run.

import postgres from "postgres";
import { PgBoss } from "pg-boss";
import "dotenv/config";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL missing");
  process.exit(1);
}

const sql = postgres(url, { prepare: false });
const boss = new PgBoss({ connectionString: url });

try {
  await boss.start();

  // 1. Files with no usable text → re-extract (triggers OCR fallback).
  const needExtract = await sql`
    SELECT id, name
    FROM file_objects
    WHERE status IN ('ready', 'failed')
      AND deleted_at IS NULL
      AND (extracted_text IS NULL OR length(btrim(extracted_text)) < 20)
  `;

  // 2. Files with text but no chunks → re-embed.
  const needEmbed = await sql`
    SELECT f.id, f.name
    FROM file_objects f
    LEFT JOIN file_chunks c ON c.file_id = f.id
    WHERE f.status = 'ready'
      AND f.deleted_at IS NULL
      AND f.extracted_text IS NOT NULL
      AND length(btrim(f.extracted_text)) >= 20
      AND c.id IS NULL
    GROUP BY f.id, f.name
  `;

  console.log(
    `Re-extract: ${needExtract.length} file(s) · Re-embed: ${needEmbed.length} file(s)`,
  );

  for (const row of needExtract) {
    await boss.send("extract-file", { fileId: row.id });
    console.log(`  extract · ${row.name} (${row.id})`);
  }
  for (const row of needEmbed) {
    await boss.send("embed-file", { fileId: row.id });
    console.log(`  embed   · ${row.name} (${row.id})`);
  }

  if (needExtract.length === 0 && needEmbed.length === 0) {
    console.log("Nothing to reindex — every ready file already has chunks.");
  } else {
    console.log("Done. The running backend's workers will process these now.");
  }
} catch (e) {
  console.error("Reindex failed:", e);
  process.exitCode = 1;
} finally {
  await boss.stop({ graceful: false });
  await sql.end();
}
