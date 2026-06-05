import { Router } from "express";
import { sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { ah } from "../lib/asyncHandler.js";

export const storageRouter = Router();
storageRouter.use(ah(requireAuth));

/**
 * Per-user storage quota. A single source of truth shared by the sidebar gauge
 * and the (Phase 12) Settings storage panel. Bump this when plans/billing land.
 */
export const STORAGE_QUOTA_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB

/* -------------------------------------------------------------------------- */
/* GET /api/storage — real usage for the current user                          */
/*                                                                             */
/* { usedBytes, quotaBytes, fileCount, byKind: [{ kind, bytes, count }] }       */
/*                                                                             */
/* `byKind` buckets each file by a coarse, UI-friendly category derived from   */
/* its mime — so the Settings breakdown ("Documents 1.2 GB · Images 300 MB")   */
/* doesn't need a mime→label map on the client. Only non-deleted files count.  */
/* -------------------------------------------------------------------------- */
storageRouter.get(
  "/",
  ah(async (req, res) => {
    const u = req.user!;

    const byKindRows = (await db.execute(sql`
      SELECT
        CASE
          WHEN mime = 'application/pdf' THEN 'PDFs'
          WHEN mime LIKE 'image/%'      THEN 'Images'
          WHEN mime LIKE 'audio/%'      THEN 'Audio'
          WHEN mime LIKE 'video/%'      THEN 'Video'
          WHEN mime LIKE 'text/%'
            OR mime LIKE 'application/vnd.openxmlformats%'
            OR mime LIKE 'application/msword%'           THEN 'Documents'
          ELSE 'Other'
        END                          AS "kind",
        COALESCE(SUM(size), 0)::bigint AS "bytes",
        COUNT(*)::int                  AS "count"
      FROM file_objects
      WHERE user_id = ${u.id} AND deleted_at IS NULL
      GROUP BY 1
      ORDER BY "bytes" DESC
    `)) as unknown as Array<{ kind: string; bytes: string | number; count: number }>;

    const byKind = byKindRows.map((r) => ({
      kind: r.kind,
      bytes: Number(r.bytes),
      count: r.count,
    }));

    const usedBytes = byKind.reduce((sum, r) => sum + r.bytes, 0);
    const fileCount = byKind.reduce((sum, r) => sum + r.count, 0);

    res.json({
      usedBytes,
      quotaBytes: STORAGE_QUOTA_BYTES,
      fileCount,
      byKind,
    });
  }),
);
