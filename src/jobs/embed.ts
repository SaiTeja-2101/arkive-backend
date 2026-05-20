import type { PgBoss } from "pg-boss";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { fileChunks, fileObjects } from "../db/schema.js";
import { chunkText, approximateTokens } from "../lib/chunk.js";
import { embedDocuments } from "../lib/embedding.js";
import { QUEUE, type EmbedPayload } from "./queue.js";

/* -------------------------------------------------------------------------- */
/* Embed a single file end-to-end.                                             */
/* Idempotent: deletes existing chunks for this file before re-inserting,      */
/* so retries and manual re-runs don't double-insert.                          */
/* -------------------------------------------------------------------------- */
export async function processEmbed(fileId: string): Promise<void> {
  const [row] = await db
    .select()
    .from(fileObjects)
    .where(eq(fileObjects.id, fileId))
    .limit(1);

  if (!row) {
    console.warn("[embed] file row missing, skipping", fileId);
    return;
  }
  if (row.deletedAt) {
    console.log("[embed] file soft-deleted, skipping", fileId);
    return;
  }
  if (!row.extractedText) {
    console.log("[embed] no extracted_text, skipping", fileId);
    return;
  }

  const chunks = chunkText(row.extractedText);
  if (chunks.length === 0) {
    console.log("[embed] zero chunks after splitting, skipping", fileId);
    return;
  }

  // Wipe prior chunks so the worker is safe to re-run (manual backfill, retry).
  await db.delete(fileChunks).where(eq(fileChunks.fileId, fileId));

  // Gemini batches up to 100; embedDocuments handles internal chunking.
  const vectors = await embedDocuments(chunks);

  // pgvector accepts a JSON-array-ish string cast to vector. Drizzle's `vector`
  // type accepts number[] directly when passed through values().
  await db.insert(fileChunks).values(
    chunks.map((content, i) => ({
      fileId: row.id,
      chunkIndex: i,
      content,
      embedding: vectors[i],
      tokens: approximateTokens(content),
    })),
  );

  console.log(
    `[embed] indexed ${fileId} · ${row.name} · ${chunks.length} chunks`,
  );
}

/* -------------------------------------------------------------------------- */
/* Register the worker with pg-boss.                                           */
/* -------------------------------------------------------------------------- */
export async function registerEmbedWorker(boss: PgBoss): Promise<void> {
  await boss.work<EmbedPayload>(QUEUE.EMBED, async (jobs) => {
    for (const job of jobs) {
      const { fileId } = job.data;
      try {
        await processEmbed(fileId);
      } catch (err) {
        console.error(`[embed] job ${job.id} failed for ${fileId}`, err);
        throw err; // let pg-boss retry per queue policy
      }
    }
  });

  console.log("[pg-boss] embed worker registered");
}
