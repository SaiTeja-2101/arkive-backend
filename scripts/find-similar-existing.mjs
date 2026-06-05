// One-shot script: enqueue an embed job for every ready file that doesn't
// have a centroid yet (Phase 7). Re-running the embed job re-inserts chunks
// (idempotent), computes the centroid, and runs the find-similar query —
// generating duplicate suggestions for any pair >= 0.92 cosine similarity.
//
// Pass `--force` to re-enqueue EVERY ready file. Useful after tweaking the
// classification prompt OR the similarity threshold.
//
//   node scripts/find-similar-existing.mjs           # only files w/o centroid
//   node scripts/find-similar-existing.mjs --force   # ALL ready files

import postgres from "postgres";
import { PgBoss } from "pg-boss";
import "dotenv/config";

const FORCE = process.argv.includes("--force");

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL missing");
  process.exit(1);
}

const sql = postgres(url, { prepare: false });
const boss = new PgBoss({ connectionString: url });

try {
  await boss.start();

  const rows = FORCE
    ? await sql`
        SELECT f.id, f.name
        FROM file_objects f
        WHERE f.status = 'ready'
          AND f.deleted_at IS NULL
          AND f.extracted_text IS NOT NULL
          AND length(f.extracted_text) >= 100
      `
    : await sql`
        SELECT f.id, f.name
        FROM file_objects f
        WHERE f.status = 'ready'
          AND f.deleted_at IS NULL
          AND f.extracted_text IS NOT NULL
          AND length(f.extracted_text) >= 100
          AND f.embedding IS NULL
      `;

  if (rows.length === 0) {
    console.log(
      FORCE
        ? "No ready files to re-process."
        : "Nothing to backfill — every ready file already has a centroid.",
    );
  } else {
    console.log(
      `${FORCE ? "Re-enqueuing" : "Enqueuing"} embed jobs (centroid + dedup) for ${rows.length} file(s):`,
    );
    for (const row of rows) {
      await boss.send("embed-file", { fileId: row.id });
      console.log(`  · ${row.name} (${row.id})`);
    }
    console.log("Done. Workers will process these in the background.");
  }
} catch (e) {
  console.error("Backfill failed:", e);
  process.exitCode = 1;
} finally {
  await boss.stop({ graceful: false });
  await sql.end();
}
