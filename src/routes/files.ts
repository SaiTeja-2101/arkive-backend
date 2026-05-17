import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { and, desc, eq, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { fileObjects } from "../db/schema.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { supabaseAdmin } from "../lib/supabase-admin.js";
import { ah } from "../lib/asyncHandler.js";
import { env } from "../env.js";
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
/* GET /api/files                                                              */
/* -------------------------------------------------------------------------- */
filesRouter.get("/", ah(async (req, res) => {
  const u = req.user!;
  const rows = await db
    .select()
    .from(fileObjects)
    .where(and(eq(fileObjects.userId, u.id), isNull(fileObjects.deletedAt)))
    .orderBy(desc(fileObjects.createdAt))
    .limit(200);
  res.json({ files: rows });
}));

/* -------------------------------------------------------------------------- */
/* GET /api/files/:id — single file (used by the frontend to poll status)      */
/* -------------------------------------------------------------------------- */
filesRouter.get("/:id", ah(async (req, res) => {
  const u = req.user!;
  const [row] = await db
    .select()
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
  res.json({ file: row });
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

  if (!updated) {
    return res.status(404).json({ error: "not_found" });
  }

  res.json({ ok: true });
}));
