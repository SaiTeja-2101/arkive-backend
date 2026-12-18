import type { PgBoss } from "pg-boss";
import { and, eq, inArray, isNotNull, lt } from "drizzle-orm";
import { db } from "../db/client.js";
import { fileObjects } from "../db/schema.js";
import { supabaseAdmin } from "../lib/supabase-admin.js";
import { env } from "../env.js";
import { QUEUE, type PurgeTrashPayload } from "./queue.js";

/* -------------------------------------------------------------------------- */
/* Trash retention — files soft-deleted longer than this are hard-deleted.     */
/* -------------------------------------------------------------------------- */
const RETENTION_DAYS = 30;
const PURGE_CRON = "0 3 * * *"; // daily at 03:00 UTC

async function purgeAbandonedUploads() {
  const expired = and(
    eq(fileObjects.status, "uploaded"),
    lt(fileObjects.uploadExpiresAt, new Date()),
  );
  const rows = await db.select({ id: fileObjects.id })
    .from(fileObjects).where(expired).limit(100);

  for (const { id } of rows) {
    await db.transaction(async (tx) => {
      const [row] = await tx.select({ storagePath: fileObjects.storagePath })
        .from(fileObjects).where(and(expired, eq(fileObjects.id, id)))
        .for("update", { skipLocked: true });
      if (!row) return;

      const { error } = await supabaseAdmin.storage.from(env.STORAGE_BUCKET).remove([row.storagePath]);
      if (error && error.status !== 404 && error.statusCode !== "404") {
        console.warn("[purge-uploads] Storage removal failed", id, error.name);
        return;
      }
      await tx.delete(fileObjects).where(eq(fileObjects.id, id));
    });
  }
}

/**
 * Find every file that has sat in Trash past the retention window, remove its
 * blob from Supabase Storage (batched), then delete the row. FK cascades clear
 * file_chunks / file_collections / share_links. Mirrors `DELETE /api/me`'s
 * batched storage removal.
 */
export async function purgeExpiredTrash(): Promise<void> {
  const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000);

  const rows = await db
    .select({ id: fileObjects.id, storagePath: fileObjects.storagePath })
    .from(fileObjects)
    .where(
      and(isNotNull(fileObjects.deletedAt), lt(fileObjects.deletedAt, cutoff)),
    );

  if (rows.length === 0) {
    console.log("[purge-trash] nothing past retention");
    return;
  }

  // Remove blobs first (best-effort). Supabase remove accepts ~1000 paths per
  // call; chunk to be safe. An orphaned blob is preferable to a stuck row.
  const paths = rows.map((r) => r.storagePath);
  for (let i = 0; i < paths.length; i += 900) {
    const { error } = await supabaseAdmin.storage
      .from(env.STORAGE_BUCKET)
      .remove(paths.slice(i, i + 900));
    if (error) console.error("[purge-trash] storage remove failed", error);
  }

  // Delete the rows in id batches (cascade clears chunks / collections / shares).
  const ids = rows.map((r) => r.id);
  for (let i = 0; i < ids.length; i += 500) {
    await db.delete(fileObjects).where(inArray(fileObjects.id, ids.slice(i, i + 500)));
  }

  console.log(`[purge-trash] permanently deleted ${rows.length} file(s)`);
}

/* -------------------------------------------------------------------------- */
/* Register the worker + the daily schedule. Called once at boot.              */
/* -------------------------------------------------------------------------- */
export async function registerPurgeTrashWorker(boss: PgBoss): Promise<void> {
  await boss.work<PurgeTrashPayload>(QUEUE.PURGE_TRASH, async () => {
    await purgeAbandonedUploads();
    await purgeExpiredTrash();
  });

  // schedule() is idempotent on (queue, cron) — safe to call on every boot.
  await boss.schedule(QUEUE.PURGE_TRASH, PURGE_CRON, {}, { tz: "UTC" });

  console.log("[pg-boss] purge-trash worker registered (daily 03:00 UTC)");
}
