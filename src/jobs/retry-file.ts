import { and, eq, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { fileObjects } from "../db/schema.js";
import { canUseEmbeddings } from "../lib/embedding.js";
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
    if (stage === "extract" && file.status === "ready") return { file };

    const boss = getBoss();
    const queue = stage === "extract" ? QUEUE.EXTRACT : QUEUE.EMBED;
    const connection = queueInTransaction(tx);
    const [job] = await boss.findJobs(queue, { ...connection, id: fileId });
    if (job?.state === "active" || job?.state === "created" || job?.state === "retry") {
      return { file };
    }
    // Jobs created by older versions were given random IDs.
    if (!job) {
      const olderJobs = await boss.findJobs(queue, { ...connection, data: { fileId } });
      if (olderJobs.some(({ state }) => state === "active" || state === "created" || state === "retry")) {
        return { file };
      }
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
