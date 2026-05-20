// One-shot script: enqueue an embed job for every ready file that doesn't have
// any chunks yet. Run with `node scripts/backfill-embeddings.mjs` once after
// upgrading to Phase 4. Safe to re-run — idempotent.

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

  const rows = await sql`
    SELECT f.id, f.name
    FROM file_objects f
    LEFT JOIN file_chunks c ON c.file_id = f.id
    WHERE f.status = 'ready'
      AND f.deleted_at IS NULL
      AND f.extracted_text IS NOT NULL
      AND length(f.extracted_text) > 0
      AND c.id IS NULL
    GROUP BY f.id, f.name
  `;

  if (rows.length === 0) {
    console.log("Nothing to backfill — every ready file already has chunks.");
  } else {
    console.log(`Enqueuing embed jobs for ${rows.length} file(s):`);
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
