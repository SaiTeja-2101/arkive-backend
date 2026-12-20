import { and, eq, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { fileObjects } from "../db/schema.js";
import { canUseEmbeddings } from "../lib/embedding.js";
import { isDocx } from "../lib/docx.js";
import { getBoss, QUEUE, queueInTransaction } from "./queue.js";

export async function retryFileProcessing(fileId: string, userId: string, stage: "extract" | "semantic") {
  return db.transaction(async (tx) => {
    const [file] = await tx.select().from(fileObjects)
      .where(and(eq(fileObjects.id, fileId), eq(fileObjects.userId, userId), isNull(fileObjects.deletedAt)))
      .limit(1)
      .for("update");
    if (!file) return { error: "not_found" } as const;
    if (file.status === "uploaded") return { error: "upload_not_committed" } as const;
    if (stage === "semantic" && (!canUseEmbeddings() || file.status !== "ready" || !file.extractedText)) {
      return { error: "semantic_index_unavailable" } as const;
    }
    // Legacy Word uploads reached ready before extraction supported DOCX.
    // A null means no attempt was made. A blank string records an empty or
    // unreadable document that has already been processed.
    const legacyWord = file.extractedText === null && isDocx(file);
    const retryImageText = file.mime.startsWith("image/") &&
      (file.imageTextStatus === null || file.imageTextStatus === "unavailable");
    if (stage === "extract" && file.status === "ready" && !legacyWord && !retryImageText) {
      return { file };
    }

    const boss = getBoss();
    const queue = stage === "extract" ? QUEUE.EXTRACT : QUEUE.EMBED;
    const connection = queueInTransaction(tx);
    const [job] = await boss.findJobs(queue, { ...connection, id: fileId });
    if (job?.state === "active" || job?.state === "created" || job?.state === "retry") {
      return { file };
    }
    // Check outstanding work with generated job IDs as well as the file ID.
    const relatedJobs = await boss.findJobs(queue, { ...connection, data: { fileId } });
    if (relatedJobs.some(({ state }) => state === "active" || state === "created" || state === "retry")) {
      return { file };
    }

    if (job) await boss.deleteJob(queue, job.id, connection);
    const queued = await boss.send(queue, { fileId }, { ...connection, id: fileId });
    if (!queued) throw new Error("Could not retry file processing");
    if (stage === "semantic") return { file };

    const [updated] = await tx.update(fileObjects)
      .set({ status: "extracting" })
      .where(eq(fileObjects.id, fileId))
      .returning();
    return { file: updated };
  });
}
