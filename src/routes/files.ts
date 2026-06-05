import { Router } from "express";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { fileObjects, shareLinks } from "../db/schema.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { supabaseAdmin } from "../lib/supabase-admin.js";
import { withThumbUrls } from "../lib/thumb-urls.js";
import { ah } from "../lib/asyncHandler.js";
import { env } from "../env.js";
import { shareUrl } from "./shares.js";
import { getBoss, QUEUE, type ExtractPayload } from "../jobs/queue.js";

export const filesRouter = Router();

filesRouter.use(ah(requireAuth));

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

filesRouter.post("/upload-url", ah(async (req, res) => {
  const u = req.user!;
  const parsed = uploadUrlSchema.safeParse(req.body);
  if (!parsed.success) {
    return res
      .status(400)
      .json({ error: "invalid_input", details: parsed.error.flatten() });
  }
  const { name, mime, size, sha256 } = parsed.data;

  // Dedup: same user + same content hash + not deleted
  const [dup] = await db
    .select()
    .from(fileObjects)
    .where(
      and(
        eq(fileObjects.userId, u.id),
        eq(fileObjects.sha256, sha256),
        isNull(fileObjects.deletedAt),
      ),
    )
    .limit(1);

  if (dup) {
    return res.json({ duplicate: true, file: dup });
  }

  const safeName = name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 200);
  const storagePath = `${u.id}/${randomUUID()}-${safeName}`;

  const { data: signed, error: signErr } = await supabaseAdmin.storage
    .from(env.STORAGE_BUCKET)
    .createSignedUploadUrl(storagePath);

  if (signErr || !signed) {
    console.error("createSignedUploadUrl failed", signErr);
    return res.status(500).json({ error: "storage_signing_failed" });
  }

  const [row] = await db
    .insert(fileObjects)
    .values({
      userId: u.id,
      name,
      mime,
      size,
      sha256,
      storagePath,
      status: "uploaded",
    })
    .returning();

  return res.json({
    duplicate: false,
    file: row,
    signedUrl: signed.signedUrl,
    storagePath,
  });
}));

/* -------------------------------------------------------------------------- */
/* POST /api/files/commit — called after the browser PUT completes             */
/* -------------------------------------------------------------------------- */
const commitSchema = z.object({
  fileId: z.string().uuid(),
});

filesRouter.post("/commit", ah(async (req, res) => {
  const u = req.user!;
  const parsed = commitSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "invalid_input" });
  }

  const [row] = await db
    .select()
    .from(fileObjects)
    .where(
      and(
        eq(fileObjects.id, parsed.data.fileId),
        eq(fileObjects.userId, u.id),
        isNull(fileObjects.deletedAt),
      ),
    )
    .limit(1);

  if (!row) {
    return res.status(404).json({ error: "not_found" });
  }

  const [updated] = await db
    .update(fileObjects)
    .set({ status: "extracting" })
    .where(eq(fileObjects.id, row.id))
    .returning();

  // Hand off to the background worker. We don't block on this — if enqueue
  // fails (e.g. queue not ready yet), the file stays in 'extracting' and we
  // log; a future "retry extraction" admin action can recover.
  try {
    const payload: ExtractPayload = { fileId: updated.id };
    await getBoss().send(QUEUE.EXTRACT, payload);
  } catch (err) {
    console.error("[commit] failed to enqueue extract job", err);
  }

  return res.json({ file: updated });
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
    f.status,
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
  res.json({ file });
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

filesRouter.post("/:id/share", ah(async (req, res) => {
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
  const u = req.user!;

  const [row] = await db
    .select({ sha256: fileObjects.sha256 })
    .from(fileObjects)
    .where(
      and(
        eq(fileObjects.id, req.params.id),
        eq(fileObjects.userId, u.id),
        sql`${fileObjects.deletedAt} IS NOT NULL`,
      ),
    )
    .limit(1);

  if (!row) {
    return res.status(404).json({ error: "not_found" });
  }

  const [clash] = await db
    .select({ id: fileObjects.id })
    .from(fileObjects)
    .where(
      and(
        eq(fileObjects.userId, u.id),
        eq(fileObjects.sha256, row.sha256),
        isNull(fileObjects.deletedAt),
      ),
    )
    .limit(1);

  if (clash) {
    return res.status(409).json({ error: "duplicate_exists" });
  }

  const [updated] = await db
    .update(fileObjects)
    .set({ deletedAt: null })
    .where(and(eq(fileObjects.id, req.params.id), eq(fileObjects.userId, u.id)))
    .returning({ id: fileObjects.id });

  if (!updated) {
    return res.status(404).json({ error: "not_found" });
  }
  res.json({ ok: true });
}));

/* -------------------------------------------------------------------------- */
/* DELETE /api/files/:id/purge — permanent delete (Trash → Delete forever)     */
/*                                                                             */
/* Removes the blob from Supabase Storage, then deletes the row. The FK        */
/* cascades clear file_chunks and file_collections. We don't require the file  */
/* to already be soft-deleted, but in practice this is only called from Trash. */
/* -------------------------------------------------------------------------- */
filesRouter.delete("/:id/purge", ah(async (req, res) => {
  const u = req.user!;

  const [row] = await db
    .select({ storagePath: fileObjects.storagePath })
    .from(fileObjects)
    .where(and(eq(fileObjects.id, req.params.id), eq(fileObjects.userId, u.id)))
    .limit(1);

  if (!row) {
    return res.status(404).json({ error: "not_found" });
  }

  const { error: rmErr } = await supabaseAdmin.storage
    .from(env.STORAGE_BUCKET)
    .remove([row.storagePath]);
  if (rmErr) {
    // Log but continue — an orphaned blob is preferable to a row we can't
    // delete; the DB row is the source of truth for the user's archive.
    console.error("[purge] storage remove failed", rmErr);
  }

  await db
    .delete(fileObjects)
    .where(and(eq(fileObjects.id, req.params.id), eq(fileObjects.userId, u.id)));

  res.json({ ok: true });
}));
