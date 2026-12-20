import type { PgBoss } from "pg-boss";
import { and, eq, isNull } from "drizzle-orm";
import { PDFParse } from "pdf-parse";
import { db } from "../db/client.js";
import { fileChunks, fileObjects, uploadReviews } from "../db/schema.js";
import { supabaseAdmin } from "../lib/supabase-admin.js";
import { transcribe, transcriptionConfigured } from "../lib/transcribe.js";
import { embeddingsConfigured } from "../lib/embedding.js";
import { canCategorize } from "./categorize.js";
import { readImage } from "../lib/describe-image.js";
import { ocrDocument } from "../lib/ocr.js";
import { extractDocxText, isDocx } from "../lib/docx.js";
import { env } from "../env.js";
import { canUseGemini, GeminiBillingError } from "../lib/gemini-availability.js";
import {
  getBoss,
  QUEUE,
  queueInTransaction,
  type CategorizePayload,
  type EmbedPayload,
  type ExtractPayload,
  type ReviewPayload,
} from "./queue.js";

/* -------------------------------------------------------------------------- */
/* Strip control bytes that Postgres rejects in TEXT columns.                  */
/* PDFs occasionally embed NUL (\u0000); Postgres errors on it.                */
/* -------------------------------------------------------------------------- */
function sanitizeText(text: string): string {
  return text.replace(/\u0000/g, "").trim();
}

/* -------------------------------------------------------------------------- */
/* Per-mime extraction. Returns null for unsupported types (no error).         */
/* -------------------------------------------------------------------------- */
async function extractText(
  buf: Buffer,
  file: Pick<typeof fileObjects.$inferSelect, "mime" | "name">,
): Promise<string | null> {
  if (isDocx(file)) return sanitizeText(await extractDocxText(buf));

  const { mime } = file;
  if (mime === "application/pdf") {
    const parser = new PDFParse({ data: new Uint8Array(buf) });
    let text = "";
    try {
      const result = await parser.getText({ pageJoiner: "\n" });
      text = sanitizeText(result.text);
    } finally {
      await parser.destroy();
    }
    // Scanned / image-only PDFs have no text layer — pdf-parse returns ~nothing.
    // Fall back to Gemini OCR so the document is still indexed and searchable.
    if (canUseGemini() && text.replace(/\s+/g, "").length < 20) {
      try {
        const ocr = sanitizeText(await ocrDocument(buf, "application/pdf"));
        if (ocr.length > text.length) return ocr;
      } catch (err) {
        if (!(err instanceof GeminiBillingError)) console.error("[extract] pdf OCR fallback failed", err);
      }
    }
    return text;
  }

  if (mime.startsWith("text/") || mime === "application/json") {
    return sanitizeText(buf.toString("utf8"));
  }

  // Audio/video transcripts go through the same indexing pipeline as text. The transcript
  // flows through the same embed + categorize pipeline as any other text.
  if (mime.startsWith("audio/") || mime.startsWith("video/")) {
    return transcriptionConfigured ? sanitizeText(await transcribe(buf, mime)) : null;
  }

  return null;
}

/* -------------------------------------------------------------------------- */
/* Process a single file id end-to-end.                                        */
/* -------------------------------------------------------------------------- */
export async function processExtract(fileId: string): Promise<void> {
  const [row] = await db
    .select()
    .from(fileObjects)
    .where(eq(fileObjects.id, fileId))
    .limit(1);

  if (!row) {
    console.warn("[extract] file row missing, skipping", fileId);
    return;
  }
  if (row.deletedAt || (row.status !== "extracting" && row.status !== "failed")) return;

  const { data: blob, error: dlErr } = await supabaseAdmin.storage
    .from(env.STORAGE_BUCKET)
    .download(row.storagePath);

  if (dlErr || !blob) {
    throw new Error(
      `[extract] storage download failed for ${fileId}: ${dlErr?.message ?? "no blob"}`,
    );
  }

  const buf = Buffer.from(await blob.arrayBuffer());
  if (buf.length !== row.size) throw new Error("Uploaded file size does not match the reservation");
  const image = row.mime.startsWith("image/") ? await readImage(buf, row.mime) : null;
  const extracted = image ? image.extractedText ?? row.extractedText : await extractText(buf, row);
  const imageTextChanged = image !== null && extracted !== row.extractedText;

  await db.transaction(async (tx) => {
    const [updated] = await tx.update(fileObjects)
      .set({
        extractedText: extracted,
        status: "ready",
        ...(image && { imageTextStatus: image.status, ocrText: image.ocrText ?? row.ocrText }),
        ...(imageTextChanged && { embedding: null }),
      })
      .where(and(eq(fileObjects.id, fileId), eq(fileObjects.status, row.status), isNull(fileObjects.deletedAt)))
      .returning({ id: fileObjects.id });
    if (!updated) return;
    if (imageTextChanged && row.extractedText !== null) {
      await tx.delete(fileChunks).where(eq(fileChunks.fileId, fileId));
    }
    const embed = Boolean(extracted) && embeddingsConfigured && (!image || imageTextChanged);
    const categorize = canCategorize();
    // Images can be indexed again after an older job completed with the file ID.
    const options = { ...queueInTransaction(tx), ...(!image && { id: fileId }) };
    const boss = getBoss();
    if (embed) {
      const payload: EmbedPayload = { fileId };
      await boss.send(QUEUE.EMBED, payload, options);
    }
    if (categorize) {
      const payload: CategorizePayload = { fileId };
      await boss.send(QUEUE.CATEGORIZE, payload, options);
    }
    if (row.originalName) {
      const [review] = await tx.select({ fileId: uploadReviews.fileId }).from(uploadReviews)
        .where(and(eq(uploadReviews.fileId, fileId), eq(uploadReviews.state, "preparing")));
      if (review) {
        const payload: ReviewPayload = { fileId };
        await boss.send(QUEUE.REVIEW, payload, queueInTransaction(tx));
      }
    }
  });
}

/* -------------------------------------------------------------------------- */
/* Register the worker with pg-boss. Called once at boot.                      */
/* pg-boss v12 hands the handler an array of jobs (batch processing).          */
/* -------------------------------------------------------------------------- */
export async function registerExtractWorker(boss: PgBoss): Promise<void> {
  await boss.work<ExtractPayload>(QUEUE.EXTRACT, { includeMetadata: true }, async (jobs) => {
    for (const job of jobs) {
      const { fileId } = job.data;
      try {
        await processExtract(fileId);
      } catch (err) {
        console.error(`[extract] job ${job.id} failed for ${fileId}`, err);
        if (job.retryCount >= job.retryLimit) {
          await db.update(fileObjects).set({ status: "failed" })
            .where(and(eq(fileObjects.id, fileId), eq(fileObjects.status, "extracting")));
        }
        throw err;
      }
    }
  });

  console.log("[pg-boss] extract worker registered");
}
