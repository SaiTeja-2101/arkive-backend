import type { PgBoss } from "pg-boss";
import { and, asc, eq, gt, isNotNull, lt, or } from "drizzle-orm";
import { db } from "../db/client.js";
import { fileObjects } from "../db/schema.js";
import { supabaseAdmin } from "../lib/supabase-admin.js";
import { env } from "../env.js";
import { QUEUE, type PurgeTrashPayload } from "./queue.js";

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PURGE_CRON = "0 3 * * *"; // UTC
const PAGE_SIZE = 100;

function eligibleForPurge(now: Date) {
  const cutoff = new Date(now.getTime() - RETENTION_MS);
  return or(
    and(eq(fileObjects.status, "uploaded"), lt(fileObjects.uploadExpiresAt, now)),
    and(isNotNull(fileObjects.deletedAt), lt(fileObjects.deletedAt, cutoff)),
  );
}

export async function purgeFileIfExpired(fileId: string, now: Date): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ storagePath: fileObjects.storagePath })
      .from(fileObjects)
      .where(and(eq(fileObjects.id, fileId), eligibleForPurge(now)))
      .for("update");
    if (!row) return false;

    // A concurrent restore waits for this transaction. If the process dies
    // after removing the object, the next cleanup can finish deleting the row.
    const { error } = await supabaseAdmin.storage.from(env.STORAGE_BUCKET).remove([row.storagePath]);
    if (error) throw new Error("Storage did not confirm file removal");

    await tx.delete(fileObjects).where(eq(fileObjects.id, fileId));
    return true;
  });
}

export async function purgeExpiredTrash(): Promise<void> {
  const now = new Date();
  let cursor: string | undefined;
  let removed = 0;
  let failures = 0;
  while (true) {
    const rows: { id: string }[] = await db.select({ id: fileObjects.id }).from(fileObjects)
      .where(and(eligibleForPurge(now), cursor ? gt(fileObjects.id, cursor) : undefined))
      .orderBy(asc(fileObjects.id))
      .limit(PAGE_SIZE);
    if (!rows.length) break;
    for (const { id } of rows) {
      try {
        if (await purgeFileIfExpired(id, now)) removed++;
      } catch {
        failures++;
      }
    }
    cursor = rows.at(-1)!.id;
  }

  console.info(JSON.stringify({ event: "trash_cleanup", removed, failures }));
  if (failures) throw new Error(`Trash cleanup could not confirm removal for ${failures} file(s)`);
}

export async function registerPurgeTrashWorker(boss: PgBoss): Promise<void> {
  await boss.work<PurgeTrashPayload>(QUEUE.PURGE_TRASH, async () => purgeExpiredTrash());
  await boss.schedule(QUEUE.PURGE_TRASH, PURGE_CRON, {}, { tz: "UTC" });
  console.log("[pg-boss] purge-trash worker registered (daily 03:00 UTC)");
}
