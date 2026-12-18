// Enqueue ready files with missing vectors. Pass --model=<id> to include
// vectors written by a different model, and --limit=<n> to bound the batch.

import postgres from "postgres";
import { PgBoss } from "pg-boss";
import "dotenv/config";

const model = process.argv.find((arg) => arg.startsWith("--model="))?.slice(8) || null;
const limitArg = process.argv.find((arg) => arg.startsWith("--limit="));
const limit = limitArg ? Number(limitArg.slice(8)) : null;
if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1)) {
  throw new Error("--limit must be a positive integer");
}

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
    WHERE f.status = 'ready'
      AND f.deleted_at IS NULL
      AND f.extracted_text IS NOT NULL
      AND length(f.extracted_text) > 0
      AND (
        NOT EXISTS (SELECT 1 FROM file_chunks c WHERE c.file_id = f.id AND c.embedding IS NOT NULL)
        OR (${model}::text IS NOT NULL AND f.embedding_model <> ${model})
      )
    ORDER BY f.created_at, f.id
    LIMIT ${limit}
  `;

  if (rows.length === 0) {
    console.log("No ready files need vectors for this backfill.");
  } else {
    console.log(`Enqueuing embed jobs for ${rows.length} file(s):`);
    for (const row of rows) {
      const jobs = await boss.findJobs("embed-file", { data: { fileId: row.id } });
      if (jobs.some(({ state }) => state === "active" || state === "created" || state === "retry")) continue;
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
