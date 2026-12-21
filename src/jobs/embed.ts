import type { PgBoss } from "pg-boss";
import { eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { fileChunks, fileObjects, filePdfPages, suggestions } from "../db/schema.js";
import { chunkText, approximateTokens } from "../lib/chunk.js";
import { activeEmbeddingModel, embedDocuments, embeddingsConfigured } from "../lib/embedding.js";
import { GeminiBillingError } from "../lib/gemini-availability.js";
import { env } from "../env.js";
import { QUEUE, type EmbedPayload } from "./queue.js";

/* -------------------------------------------------------------------------- */
/* Embed a single file end-to-end.                                             */
/* Build the replacement first. A failed provider call keeps the old index.   */
/* -------------------------------------------------------------------------- */
export async function processEmbed(fileId: string): Promise<void> {
  if (!embeddingsConfigured) return;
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

  const pages = row.mime === "application/pdf" && row.pdfPagesIndexed
    ? await db.select().from(filePdfPages).where(eq(filePdfPages.fileId, fileId)).orderBy(filePdfPages.pageNumber) : [];
  const chunks = pages.length
    ? pages.flatMap((page) => chunkText(page.content).map((content) => ({ content, pageNumber: page.pageNumber })))
    : chunkText(row.extractedText).map((content) => ({ content, pageNumber: null }));
  if (chunks.length === 0) {
    console.log("[embed] zero chunks after splitting, skipping", fileId);
    return;
  }

  const vectors = await embedDocuments(chunks.map(({ content }) => content));

  const replaced = await db.transaction(async (tx) => {
    const [current] = await tx.select({
      deletedAt: fileObjects.deletedAt,
      extractedText: fileObjects.extractedText,
      pdfPagesIndexed: fileObjects.pdfPagesIndexed,
    }).from(fileObjects).where(eq(fileObjects.id, fileId)).for("update");
    if (!current || current.deletedAt || current.extractedText !== row.extractedText
      || current.pdfPagesIndexed !== row.pdfPagesIndexed) return false;

    await tx.delete(fileChunks).where(eq(fileChunks.fileId, fileId));
    // Keep each insert comfortably below Postgres' parameter limit.
    for (let start = 0; start < chunks.length; start += 500) {
      await tx.insert(fileChunks).values(chunks.slice(start, start + 500).map(({ content, pageNumber }, i) => ({
        fileId,
        chunkIndex: start + i,
        content,
        pageNumber,
        embedding: vectors[start + i],
        tokens: approximateTokens(content),
      })));
    }
    await tx.execute(sql`
      UPDATE file_objects SET embedding_model = ${activeEmbeddingModel}, embedding = (
        SELECT AVG(embedding) FROM file_chunks WHERE file_id = ${fileId}
      ) WHERE id = ${fileId}
    `);
    return true;
  });
  if (!replaced) return;

  console.log(
    `[embed] indexed ${fileId} · ${row.name} · ${chunks.length} chunks`,
  );

  // Phase 7 — file-level centroid + near-duplicate detection.
  // Skipped on very short content (the centroid is unreliable below ~100 chars).
  if ((row.extractedText?.length ?? 0) >= 100) {
    try {
      await findDuplicates(row.id, row.userId);
    } catch (err) {
      // Don't fail the embed job over dedup — chunks are the higher-value
      // artefact. Log and move on; a future backfill --force can retry.
      console.error("[embed] centroid/dedup step failed", fileId, err);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Centroid + find-similar inline step (Phase 7).                              */
/*                                                                             */
/*   1. Read the centroid saved with the chunks.                               */
/*   2. SELECT files with cosine similarity >= DEDUP_SIMILARITY_THRESHOLD      */
/*   3. INSERT one "duplicate" suggestion per match, canonical pair sort,      */
/*      de-dup guarded against any (active|dismissed) prior suggestion.        */
/* -------------------------------------------------------------------------- */
async function findDuplicates(
  fileId: string,
  userId: string,
): Promise<void> {
  const centroidRows = (await db.execute(sql`
    SELECT embedding::text AS embedding FROM file_objects
    WHERE id = ${fileId} AND deleted_at IS NULL AND embedding_model = ${activeEmbeddingModel}
  `)) as unknown as Array<{ embedding: string | null }>;

  const centroidLiteral = centroidRows[0]?.embedding;
  if (!centroidLiteral) {
    console.log("[embed] centroid update returned null, skipping dedup", fileId);
    return;
  }

  // 2. Find other files of the same user above the similarity threshold.
  const threshold = env.DEDUP_SIMILARITY_THRESHOLD;
  const matches = (await db.execute(sql`
    SELECT id, 1 - (embedding <=> ${centroidLiteral}::vector) AS similarity
    FROM file_objects
    WHERE user_id = ${userId}
      AND id <> ${fileId}
      AND deleted_at IS NULL
      AND embedding_model = ${activeEmbeddingModel}
      AND embedding IS NOT NULL
      AND 1 - (embedding <=> ${centroidLiteral}::vector) >= ${threshold}
    ORDER BY similarity DESC
    LIMIT 5
  `)) as unknown as Array<{ id: string; similarity: number }>;

  if (matches.length === 0) return;

  // 3. Write canonical-pair suggestions, guarded against re-creation.
  for (const m of matches) {
    const [a, b] = fileId < m.id ? [fileId, m.id] : [m.id, fileId];
    const similarity = Number(m.similarity);

    const existing = (await db.execute(sql`
      SELECT id FROM suggestions
      WHERE user_id = ${userId}
        AND kind = 'duplicate'
        AND status IN ('active', 'dismissed')
        AND payload->>'fileA' = ${a}
        AND payload->>'fileB' = ${b}
      LIMIT 1
    `)) as unknown as Array<{ id: string }>;

    if (existing.length > 0) continue;

    await db.insert(suggestions).values({
      userId,
      kind: "duplicate",
      payload: { fileA: a, fileB: b, similarity },
    });

    console.log(
      `[embed] duplicate suggestion: ${a} ~ ${b} · ${(similarity * 100).toFixed(0)}%`,
    );
  }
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
        if (err instanceof GeminiBillingError) continue;
        console.error(`[embed] job ${job.id} failed for ${fileId}`, err);
        throw err; // let pg-boss retry per queue policy
      }
    }
  });

  console.log("[pg-boss] embed worker registered");
}
