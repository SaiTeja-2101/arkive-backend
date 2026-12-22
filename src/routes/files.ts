import { Router } from "express";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { fileObjects, shareLinks, uploadReviews, users, type FileObject } from "../db/schema.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { supabaseAdmin } from "../lib/supabase-admin.js";
import { withThumbUrls } from "../lib/thumb-urls.js";
import { ah } from "../lib/asyncHandler.js";
import { env } from "../env.js";
import { shareUrl } from "./shares.js";
import { getBoss, queueInTransaction, QUEUE } from "../jobs/queue.js";
import { retryFileProcessing } from "../jobs/retry-file.js";
import { activeEmbeddingModel } from "../lib/embedding.js";
import { fileEvidenceRouter } from "./file-evidence.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { STORAGE_QUOTA_BYTES } from "../lib/storage-quota.js";
import { isReviewableUpload } from "../lib/upload-review.js";

export const filesRouter = Router();

filesRouter.use(ah(requireAuth));
filesRouter.use("/:id/evidence", fileEvidenceRouter);

/* -------------------------------------------------------------------------- */
/* POST /api/files/upload-url                                                  */
/* -------------------------------------------------------------------------- */
const uploadUrlSchema = z.object({
  name: z.string().min(1).max(512),
  mime: z.string().min(1).max(128),
  size: z
    .number()
    .int()
    .min(1)
    .max(50 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

// Supabase signed upload URLs last two hours. Retain reservations for a day
// after the latest URL is issued so cleanup can never race a valid URL.
const UPLOAD_RETENTION_MS = 24 * 60 * 60 * 1000;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function storedUpload(row: Pick<typeof fileObjects.$inferSelect, "storagePath" | "size">) {
  const { data, error } = await supabaseAdmin.storage.from(env.STORAGE_BUCKET).info(row.storagePath);
  if (error?.status === 404 || error?.statusCode === "404") return "missing";
  if (error || !data) throw new Error("Could not verify the uploaded object");

  const size = data.size ?? data.metadata?.size;
  return Number(size) === row.size ? "verified" : "size_mismatch";
}

async function startExtraction(tx: Transaction, row: FileObject) {
  const fileId = row.id;
  const reviewable = isReviewableUpload(row);
  const jobId = await getBoss().send(QUEUE.EXTRACT, { fileId }, {
    ...queueInTransaction(tx), id: fileId,
  });
  if (!jobId) throw new Error("Could not queue the uploaded file");

  const [file] = await tx
    .update(fileObjects)
    .set({
      status: "extracting",
      uploadedAt: row.uploadedAt ?? new Date(),
      uploadExpiresAt: null,
      ...(reviewable && { originalName: row.originalName ?? row.name }),
    })
    .where(eq(fileObjects.id, fileId))
    .returning();
  if (reviewable) await tx.insert(uploadReviews).values({ fileId }).onConflictDoNothing();
  return file;
}

filesRouter.post("/upload-url", rateLimit("uploads"), ah(async (req, res) => {
  const u = req.user!;
  const parsed = uploadUrlSchema.safeParse(req.body);
  if (!parsed.success) {
    return res
      .status(400)
      .json({ error: "invalid_input", details: parsed.error.flatten() });
  }
  const { name, mime, size, sha256 } = parsed.data;
  const safeName = name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 200);

  const result = await db.transaction(async (tx) => {
    // Serialize reservations for this account across all API instances.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, u.id)).for("update");

    const [existing] = await tx.select().from(fileObjects)
      .where(and(eq(fileObjects.userId, u.id), eq(fileObjects.sha256, sha256), isNull(fileObjects.deletedAt)))
      .limit(1)
      .for("update");
    let row = existing;
    if (!existing) {
      const [usage] = await tx.execute(sql`
        SELECT COALESCE(SUM(size), 0)::bigint AS bytes FROM file_objects WHERE user_id = ${u.id}
      `);
      if (Number(usage.bytes) + size > STORAGE_QUOTA_BYTES) return { error: "storage_quota_exceeded" };

      [row] = await tx.insert(fileObjects)
        .values({ userId: u.id, name, mime, size, sha256, storagePath: `${u.id}/${randomUUID()}-${safeName}` })
        .onConflictDoNothing()
        .returning();
    }
    if (!row) return { error: "upload_conflict" };
    if (row.status !== "uploaded") return { duplicate: true, file: row };

    // A retry may arrive after Storage accepted the bytes but before commit.
    if (existing) {
      if (row.size !== size) return { error: "upload_conflict" };
      const stored = await storedUpload(row);
      if (stored === "verified") {
        const file = await startExtraction(tx, row);
        return { duplicate: true, file };
      }
      if (stored === "size_mismatch") {
        const { error } = await supabaseAdmin.storage.from(env.STORAGE_BUCKET).remove([row.storagePath]);
        if (error && error.status !== 404 && error.statusCode !== "404") {
          throw new Error("Could not discard incomplete upload bytes");
        }
      }
    }

    const { data, error } = await supabaseAdmin.storage
      .from(env.STORAGE_BUCKET).createSignedUploadUrl(row.storagePath);
    if (error || !data) throw new Error("Could not sign the upload URL");

    await tx.update(fileObjects)
      .set({ uploadExpiresAt: new Date(Date.now() + UPLOAD_RETENTION_MS) })
      .where(eq(fileObjects.id, row.id));

    return { duplicate: false, file: row, signedUrl: data.signedUrl, storagePath: row.storagePath };
  });

  if (result.error) {
    return res.status(result.error === "storage_quota_exceeded" ? 413 : 409).json({ error: result.error });
  }
  return res.json(result);
}));

const commitSchema = z.object({ fileId: z.string().uuid() });

filesRouter.post("/commit", rateLimit("uploadCommits"), ah(async (req, res) => {
  const parsed = commitSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "invalid_input" });

  const result = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(fileObjects)
      .where(and(eq(fileObjects.id, parsed.data.fileId), eq(fileObjects.userId, req.user!.id), isNull(fileObjects.deletedAt)))
      .limit(1)
      .for("update");

    if (!row) return { error: "not_found" };
    if (row.status !== "uploaded") return { file: row };

    const stored = await storedUpload(row);
    if (stored === "size_mismatch") {
      const { error } = await supabaseAdmin.storage.from(env.STORAGE_BUCKET).remove([row.storagePath]);
      if (error && error.status !== 404 && error.statusCode !== "404") throw new Error("Could not discard invalid upload bytes");
    }
    if (stored !== "verified") return {
      error: stored === "missing" ? "upload_missing" : "upload_size_mismatch",
    };
    return { file: await startExtraction(tx, row) };
  });

  if (result.error) {
    return res.status(result.error === "not_found" ? 404 : 409).json({ error: result.error });
  }
  return res.json(result);
}));

const retrySchema = z.object({
  stage: z.enum(["extract", "semantic"]).default("extract"),
});

filesRouter.post("/:id/retry", rateLimit("processing"), ah(async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const body = retrySchema.safeParse(req.body ?? {});
  if (!id.success || !body.success) return res.status(400).json({ error: "invalid_input" });

  const result = await retryFileProcessing(id.data, req.user!.id, body.data.stage);
  if ("error" in result) {
    return res.status(result.error === "not_found" ? 404 : 409).json({ error: result.error });
  }
  return res.json(result);
}));

/* -------------------------------------------------------------------------- */
/* Shared fragment: select file columns with an aggregated `collections` array */
/* via a LEFT JOIN through file_collections and collections. The aggregate    */
/* uses jsonb_agg FILTER so a file with no links produces `[]` (not `[null]`).*/
/* -------------------------------------------------------------------------- */
const FILE_SELECT_WITH_COLLECTIONS = sql`
  SELECT
    f.id,
    f.user_id        AS "userId",
    f.name,
    f.mime,
    f.size,
    f.sha256,
    f.storage_path   AS "storagePath",
    f.extracted_text AS "extractedText",
    f.image_text_status AS "imageTextStatus",
    f.status,
    CASE
      WHEN f.embedding_model = ${activeEmbeddingModel}
        AND EXISTS (SELECT 1 FROM file_chunks ch WHERE ch.file_id = f.id AND ch.embedding IS NOT NULL)
        THEN 'semantic'
      WHEN NULLIF(BTRIM(f.extracted_text), '') IS NOT NULL THEN 'keyword'
      ELSE 'filename'
    END AS "searchIndex",
    f.created_at     AS "createdAt",
    f.deleted_at     AS "deletedAt",
    f.last_opened_at AS "lastOpenedAt",
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'id',   c.id,
          'name', c.name,
          'slug', c.slug,
          'kind', c.kind
        )
      ) FILTER (WHERE c.id IS NOT NULL),
      '[]'::jsonb
    ) AS "collections"
  FROM file_objects f
  LEFT JOIN file_collections fc ON fc.file_id = f.id
  LEFT JOIN collections c       ON c.id = fc.collection_id
`;

/* -------------------------------------------------------------------------- */
/* GET /api/files                                                              */
/*                                                                             */
/* Query params:                                                               */
/*   ?deleted=true   → Trash view: only soft-deleted files, newest-binned first*/
/*   ?sort=recent    → Recent view: by most recent of opened-or-uploaded time */
/*   (default)       → Home: non-deleted, newest-uploaded first                */
/* -------------------------------------------------------------------------- */
filesRouter.get("/", ah(async (req, res) => {
  const u = req.user!;
  const deleted = req.query.deleted === "true";

  if (deleted) {
    const rows = await db.execute(sql`
      ${FILE_SELECT_WITH_COLLECTIONS}
      WHERE f.user_id = ${u.id} AND f.deleted_at IS NOT NULL
      GROUP BY f.id
      ORDER BY f.deleted_at DESC
      LIMIT 200
    `);
    return res.json({
      files: await withThumbUrls(rows as unknown as Array<Record<string, unknown>>),
    });
  }

  // Shared view: only files that currently have an active (non-revoked,
  // non-expired) share link.
  if (req.query.shared === "true") {
    const rows = await db.execute(sql`
      ${FILE_SELECT_WITH_COLLECTIONS}
      WHERE f.user_id = ${u.id} AND f.deleted_at IS NULL
        AND EXISTS (
          SELECT 1 FROM share_links s
          WHERE s.file_id = f.id
            AND s.revoked_at IS NULL
            AND (s.expires_at IS NULL OR s.expires_at > now())
        )
      GROUP BY f.id
      ORDER BY f.created_at DESC
      LIMIT 200
    `);
    return res.json({
      files: await withThumbUrls(rows as unknown as Array<Record<string, unknown>>),
    });
  }

  // Recent = the most recent of "opened" or "uploaded" per file, so a freshly
  // uploaded (never-opened) file ranks by its upload time instead of being
  // dumped below every file that's ever been opened.
  const orderBy =
    req.query.sort === "recent"
      ? sql`ORDER BY COALESCE(f.last_opened_at, f.created_at) DESC`
      : sql`ORDER BY f.created_at DESC`;

  const rows = await db.execute(sql`
    ${FILE_SELECT_WITH_COLLECTIONS}
    WHERE f.user_id = ${u.id} AND f.deleted_at IS NULL
    GROUP BY f.id
    ${orderBy}
    LIMIT 200
  `);
  res.json({
    files: await withThumbUrls(rows as unknown as Array<Record<string, unknown>>),
  });
}));

/* -------------------------------------------------------------------------- */
/* GET /api/files/:id — single file (used by the frontend to poll status)      */
/* -------------------------------------------------------------------------- */
filesRouter.get("/:id", ah(async (req, res) => {
  const u = req.user!;
  const rows = (await db.execute(sql`
    ${FILE_SELECT_WITH_COLLECTIONS}
    WHERE f.id = ${req.params.id}
      AND f.user_id = ${u.id}
      AND f.deleted_at IS NULL
    GROUP BY f.id
    LIMIT 1
  `)) as unknown as Array<Record<string, unknown>>;

  const file = rows[0];
  if (!file) {
    return res.status(404).json({ error: "not_found" });
  }
  // The queue can exhaust retries when a worker is repeatedly killed before it
  // can update the file. Report that outcome without changing state on a GET.
  if (file.status === "extracting") {
    const [job] = await getBoss().findJobs(QUEUE.EXTRACT, { id: String(file.id) });
    if (job?.state === "failed" || job?.state === "cancelled") file.status = "failed";
  }
  res.json({ file });
}));

// Read a small status payload while the dashboard waits for categorization.
filesRouter.get("/:id/auto-collection", ah(async (req, res) => {
  const fileId = z.string().uuid().safeParse(req.params.id);
  if (!fileId.success) return res.status(400).json({ error: "invalid_input" });
  const id = fileId.data;
  const userId = req.user!.id;

  async function readAssignment() {
    const [row] = await db.execute(sql`
      SELECT category.id, category.name
      FROM file_objects f
      LEFT JOIN LATERAL (
        SELECT c.id, c.name
        FROM file_collections fc JOIN collections c ON c.id = fc.collection_id
        WHERE fc.file_id = f.id AND c.user_id = f.user_id AND c.kind = 'auto'
        ORDER BY c.id
        LIMIT 1
      ) category ON true
      WHERE f.id = ${id} AND f.user_id = ${userId} AND f.deleted_at IS NULL
    `) as unknown as { id: string | null; name: string | null }[];
    return row;
  }

  let assignment = await readAssignment();
  if (!assignment) return res.status(404).json({ error: "not_found" });
  if (assignment.id && assignment.name !== null) {
    return res.json({ status: "assigned", collection: assignment });
  }

  const [job] = await getBoss().findJobs(QUEUE.CATEGORIZE, { id });
  if (job?.state === "created" || job?.state === "active" || job?.state === "retry") {
    return res.json({ status: "pending" });
  }

  // A job can commit its collection link between the first read and the queue lookup.
  if (job?.state === "completed") {
    assignment = await readAssignment();
    if (!assignment) return res.status(404).json({ error: "not_found" });
    if (assignment.id && assignment.name !== null) {
      return res.json({ status: "assigned", collection: assignment });
    }
  }
  return res.json({ status: "unavailable" });
}));

/* -------------------------------------------------------------------------- */
/* POST /api/files/:id/open — mark a file as opened (Recent ordering)          */
/*                                                                             */
/* A dedicated endpoint rather than a side-effect on GET /:id: the upload      */
/* poller hits GET /:id every 1.5s while a file processes and must NOT count   */
/* as the user opening it. The viewer calls this only on an explicit open.     */
/* -------------------------------------------------------------------------- */
filesRouter.post("/:id/open", ah(async (req, res) => {
  const u = req.user!;
  const [updated] = await db
    .update(fileObjects)
    .set({ lastOpenedAt: new Date() })
    .where(
      and(
        eq(fileObjects.id, req.params.id),
        eq(fileObjects.userId, u.id),
        isNull(fileObjects.deletedAt),
      ),
    )
    .returning({ id: fileObjects.id });

  if (!updated) {
    return res.status(404).json({ error: "not_found" });
  }
  res.json({ ok: true });
}));

/* -------------------------------------------------------------------------- */
/* GET /api/files/:id/download-url — short-lived signed read URL                */
/*                                                                             */
/* Used by the file-detail viewer to preview (pdf/image/audio/video) and to    */
/* download the original blob. We never expose the storage path directly; the  */
/* signed URL is good for 1 hour. Scoped to the owner + non-deleted files.     */
/* -------------------------------------------------------------------------- */
const DOWNLOAD_URL_TTL_SECONDS = 60 * 60;

filesRouter.get("/:id/download-url", ah(async (req, res) => {
  const u = req.user!;

  const [row] = await db
    .select({ storagePath: fileObjects.storagePath, name: fileObjects.name })
    .from(fileObjects)
    .where(
      and(
        eq(fileObjects.id, req.params.id),
        eq(fileObjects.userId, u.id),
        isNull(fileObjects.deletedAt),
      ),
    )
    .limit(1);

  if (!row) {
    return res.status(404).json({ error: "not_found" });
  }

  const { data: signed, error: signErr } = await supabaseAdmin.storage
    .from(env.STORAGE_BUCKET)
    .createSignedUrl(row.storagePath, DOWNLOAD_URL_TTL_SECONDS, {
      download: req.query.download === "1" ? row.name : undefined,
    });

  if (signErr || !signed) {
    console.error("createSignedUrl failed", signErr);
    return res.status(500).json({ error: "storage_signing_failed" });
  }

  return res.json({ url: signed.signedUrl, expiresIn: DOWNLOAD_URL_TTL_SECONDS });
}));

/* -------------------------------------------------------------------------- */
/* Sharing (Phase 10)                                                          */
/*   POST /api/files/:id/share   — create a public link                         */
/*   GET  /api/files/:id/shares  — list this file's active links                */
/* (revoke lives at DELETE /api/shares/:id in routes/shares.ts)                 */
/* -------------------------------------------------------------------------- */
function serializeShare(row: {
  id: string;
  token: string;
  createdAt: Date | string;
  expiresAt: Date | string | null;
}) {
  return {
    id: row.id,
    token: row.token,
    url: shareUrl(row.token),
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
}

filesRouter.post("/:id/share", rateLimit("sharing"), ah(async (req, res) => {
  const u = req.user!;

  const [file] = await db
    .select({ id: fileObjects.id })
    .from(fileObjects)
    .where(
      and(
        eq(fileObjects.id, req.params.id),
        eq(fileObjects.userId, u.id),
        isNull(fileObjects.deletedAt),
      ),
    )
    .limit(1);
  if (!file) return res.status(404).json({ error: "not_found" });

  const token = randomBytes(18).toString("base64url");
  const [row] = await db
    .insert(shareLinks)
    .values({ fileId: file.id, userId: u.id, token })
    .returning();

  return res.status(201).json({ share: serializeShare(row) });
}));

filesRouter.get("/:id/shares", ah(async (req, res) => {
  const u = req.user!;
  const [file] = await db.select({ id: fileObjects.id }).from(fileObjects)
    .where(and(eq(fileObjects.id, req.params.id), eq(fileObjects.userId, u.id), isNull(fileObjects.deletedAt)));
  if (!file) return res.status(404).json({ error: "not_found" });

  const rows = await db
    .select({
      id: shareLinks.id,
      token: shareLinks.token,
      createdAt: shareLinks.createdAt,
      expiresAt: shareLinks.expiresAt,
    })
    .from(shareLinks)
    .where(
      and(
        eq(shareLinks.fileId, req.params.id),
        eq(shareLinks.userId, u.id),
        isNull(shareLinks.revokedAt),
      ),
    )
    .orderBy(desc(shareLinks.createdAt));

  return res.json({ shares: rows.map(serializeShare) });
}));

/* -------------------------------------------------------------------------- */
/* PATCH /api/files/:id — rename (display name only)                           */
/*                                                                             */
/* The storage blob path is immutable (it's keyed by id/sha); only the human   */
/* display name changes. Owner-scoped, non-deleted. Returns the updated row.   */
/* -------------------------------------------------------------------------- */
const renameSchema = z.object({ name: z.string().trim().min(1).max(512) });

filesRouter.patch("/:id", ah(async (req, res) => {
  const u = req.user!;
  const parsed = renameSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "invalid_name" });
  }

  const [updated] = await db
    .update(fileObjects)
    .set({ name: parsed.data.name })
    .where(
      and(
        eq(fileObjects.id, req.params.id),
        eq(fileObjects.userId, u.id),
        isNull(fileObjects.deletedAt),
      ),
    )
    .returning({ id: fileObjects.id, name: fileObjects.name });

  if (!updated) {
    return res.status(404).json({ error: "not_found" });
  }

  res.json({ file: updated });
}));

/* -------------------------------------------------------------------------- */
/* DELETE /api/files/:id — soft delete                                         */
/* -------------------------------------------------------------------------- */
filesRouter.delete("/:id", ah(async (req, res) => {
  const u = req.user!;

  const [updated] = await db
    .update(fileObjects)
    .set({ deletedAt: new Date() })
    .where(
      and(
        eq(fileObjects.id, req.params.id),
        eq(fileObjects.userId, u.id),
        isNull(fileObjects.deletedAt),
      ),
    )
    .returning();

  if (updated) {
    // Auto-resolve any active Phase-7 suggestions that point at this file —
    // duplicate pairs collapse the moment one side is deleted; stale lists
    // simply lose this entry and recompute on the next GET.
    await db.execute(sql`
      UPDATE suggestions
      SET status = 'resolved', resolved_at = NOW()
      WHERE user_id = ${u.id}
        AND status = 'active'
        AND (
          (kind = 'duplicate' AND (payload->>'fileA' = ${updated.id} OR payload->>'fileB' = ${updated.id}))
          OR (kind = 'stale' AND payload->'fileIds' @> to_jsonb(${updated.id}::text))
        )
    `);
  }

  if (!updated) {
    return res.status(404).json({ error: "not_found" });
  }

  res.json({ ok: true });
}));

/* -------------------------------------------------------------------------- */
/* PATCH /api/files/:id/restore — bring a soft-deleted file back               */
/*                                                                             */
/* The (user_id, sha256) partial-unique index only covers non-deleted rows, so*/
/* restoring can collide if an identical file was re-uploaded meanwhile. We    */
/* detect that up front and return 409 rather than letting the UPDATE throw.   */
/* -------------------------------------------------------------------------- */
filesRouter.patch("/:id/restore", ah(async (req, res) => {
  const userId = req.user!.id;
  const result = await db.transaction(async (tx) => {
    const [file] = await tx.select({
      sha256: fileObjects.sha256,
      storagePath: fileObjects.storagePath,
      size: fileObjects.size,
    }).from(fileObjects).where(and(
      eq(fileObjects.id, req.params.id),
      eq(fileObjects.userId, userId),
      sql`${fileObjects.deletedAt} IS NOT NULL`,
    )).for("update");
    if (!file) return "not_found";

    const [clash] = await tx.select({ id: fileObjects.id }).from(fileObjects).where(and(
      eq(fileObjects.userId, userId),
      eq(fileObjects.sha256, file.sha256),
      isNull(fileObjects.deletedAt),
    )).limit(1);
    if (clash) return "duplicate_exists";
    if (await storedUpload(file) !== "verified") return "file_unavailable";

    await tx.update(fileObjects).set({ deletedAt: null }).where(eq(fileObjects.id, req.params.id));
    return "restored";
  }).catch((error: unknown) => {
    if ((error as { code?: string } | null)?.code === "23505") return "duplicate_exists";
    throw error;
  });

  if (result !== "restored") return res.status(result === "not_found" ? 404 : 409).json({ error: result });
  return res.json({ ok: true });
}));

/* -------------------------------------------------------------------------- */
/* DELETE /api/files/:id/purge — permanent delete (Trash → Delete forever)     */
/*                                                                             */
/* Removes the blob from Supabase Storage, then deletes the row. The FK        */
/* cascades clear file_chunks and file_collections. We don't require the file  */
/* to already be soft-deleted, but in practice this is only called from Trash. */
/* -------------------------------------------------------------------------- */
filesRouter.delete("/:id/purge", ah(async (req, res) => {
  const userId = req.user!.id;
  const result = await db.transaction(async (tx) => {
    const [file] = await tx.select({ storagePath: fileObjects.storagePath, status: fileObjects.status })
      .from(fileObjects).where(and(eq(fileObjects.id, req.params.id), eq(fileObjects.userId, userId)))
      .for("update");
    if (!file) return "not_found";
    // Scheduled cleanup releases reservations after their upload URLs expire.
    if (file.status === "uploaded") return "upload_reservation_active";

    const { error } = await supabaseAdmin.storage.from(env.STORAGE_BUCKET).remove([file.storagePath]);
    if (error) return "storage_cleanup_unavailable";

    await tx.delete(fileObjects).where(eq(fileObjects.id, req.params.id));
    return "purged";
  });

  if (result === "not_found") return res.status(404).json({ error: result });
  if (result === "upload_reservation_active") return res.status(409).json({ error: result });
  if (result === "storage_cleanup_unavailable") return res.status(503).json({ error: result });
  return res.json({ ok: true });
}));
