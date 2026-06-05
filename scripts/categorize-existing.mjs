// One-shot script: enqueue a categorize job for every ready file that hasn't
// been assigned to an auto-collection yet. Run with
// `node scripts/categorize-existing.mjs` once after upgrading to Phase 6.
//
// Pass `--force` to re-categorise EVERY ready file, including ones that were
// already categorised — useful after improving the prompt or the category set.
// The worker is idempotent: it wipes a file's prior auto-collection links
// before inserting the new one, so this is safe.
//
//   node scripts/categorize-existing.mjs           # only un-categorised
//   node scripts/categorize-existing.mjs --force   # ALL ready files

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
          AND length(f.extracted_text) > 0
      `
    : await sql`
        SELECT f.id, f.name
        FROM file_objects f
        LEFT JOIN (
          SELECT fc.file_id
          FROM file_collections fc
          JOIN collections c ON c.id = fc.collection_id
          WHERE c.kind = 'auto'
          GROUP BY fc.file_id
        ) ac ON ac.file_id = f.id
        WHERE f.status = 'ready'
          AND f.deleted_at IS NULL
          AND f.extracted_text IS NOT NULL
          AND length(f.extracted_text) > 0
          AND ac.file_id IS NULL
      `;

  if (rows.length === 0) {
    console.log(
      FORCE
        ? "No ready files to re-categorise."
        : "Nothing to backfill — every ready file already has an auto-collection.",
    );
  } else {
    console.log(
      `${FORCE ? "Re-categorising" : "Enqueuing categorize jobs for"} ${rows.length} file(s):`,
    );
    for (const row of rows) {
      await boss.send("categorize-file", { fileId: row.id });
      console.log(`  · ${row.name} (${row.id})`);
    }
    console.log("Done. Workers will categorise these in the background.");
  }
} catch (e) {
  console.error("Backfill failed:", e);
  process.exitCode = 1;
} finally {
  await boss.stop({ graceful: false });
  await sql.end();
}
