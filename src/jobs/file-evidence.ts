import type { PgBoss } from "pg-boss";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { fileObjects } from "../db/schema.js";
import { env } from "../env.js";
import { readImage, supportsImageText } from "../lib/describe-image.js";
import { supabaseAdmin } from "../lib/supabase-admin.js";
import { readPdf, writePdfPages } from "../lib/pdf-pages.js";
import { QUEUE, type EvidencePayload } from "./queue.js";

export async function registerEvidenceWorker(boss: PgBoss) {
  await boss.work<EvidencePayload>(QUEUE.EVIDENCE, async (jobs) => {
    for (const { data } of jobs) await prepareEvidence(data);
  });
}

async function prepareEvidence({ fileId, kind }: EvidencePayload) {
  const active = and(eq(fileObjects.id, fileId), isNull(fileObjects.deletedAt), eq(fileObjects.status, "ready"));
  const [file] = await db.select().from(fileObjects).where(active);
  if (!file) return;
  if (kind === "transcript" ? file.ocrText !== null || !supportsImageText(file.mime, file.size)
    : file.pdfPagesIndexed || file.mime !== "application/pdf") return;
  const { data, error } = await supabaseAdmin.storage.from(env.STORAGE_BUCKET).download(file.storagePath);
  if (error || !data || data.size !== file.size) throw new Error("Could not load the original file");
  const bytes = Buffer.from(await data.arrayBuffer());
  if (kind === "pdf-pages") {
    const { pages } = await readPdf(bytes);
    await db.transaction(async (tx) => {
      const [updated] = await tx.update(fileObjects).set({ pdfPagesIndexed: true })
        .where(and(active, eq(fileObjects.pdfPagesIndexed, false))).returning({ id: fileObjects.id });
      if (updated) await writePdfPages(tx, fileId, pages);
    });
    return;
  }
  const result = await readImage(bytes, file.mime);
  if (result.ocrText === undefined) throw new Error("Screenshot text is temporarily unavailable");
  // The indexed image description and its existing collection links stay useful
  // while we retrieve a transcript for a legacy upload.
  await db.update(fileObjects).set({ ocrText: result.ocrText })
    .where(and(active, isNull(fileObjects.ocrText)));
}
