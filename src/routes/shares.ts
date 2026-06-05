import { Router } from "express";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { shareLinks, fileObjects } from "../db/schema.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { ah } from "../lib/asyncHandler.js";
import { supabaseAdmin } from "../lib/supabase-admin.js";
import { env } from "../env.js";

/* A share is usable while not revoked and not past its (optional) expiry. */
const ACTIVE_SHARE = sql`revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`;

/* The public link a recipient opens. */
export function shareUrl(token: string): string {
  const base = (env.PUBLIC_APP_URL ?? env.CORS_ORIGIN).replace(/\/+$/, "");
  return `${base}/share/${token}`;
}

/* -------------------------------------------------------------------------- */
/* Authed: revoke a share link                                                 */
/*   DELETE /api/shares/:id                                                     */
/* -------------------------------------------------------------------------- */
export const sharesRouter = Router();
sharesRouter.use(ah(requireAuth));

sharesRouter.delete(
  "/:id",
  ah(async (req, res) => {
    const u = req.user!;
    const [row] = await db
      .update(shareLinks)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(shareLinks.id, req.params.id),
          eq(shareLinks.userId, u.id),
          isNull(shareLinks.revokedAt),
        ),
      )
      .returning({ id: shareLinks.id });

    if (!row) return res.status(404).json({ error: "not_found" });
    res.json({ ok: true });
  }),
);

/* -------------------------------------------------------------------------- */
/* Public (NO AUTH): resolve a token → file metadata + signed download URL     */
/*   GET /api/share/:token                                                      */
/*                                                                             */
/* Mounted before requireAuth. Returns 404 for revoked/expired tokens and for  */
/* files that have since been (soft-)deleted, so links can't outlive the file. */
/* -------------------------------------------------------------------------- */
const PUBLIC_URL_TTL_SECONDS = 60 * 60;

export const publicShareRouter = Router();

publicShareRouter.get(
  "/:token",
  ah(async (req, res) => {
    const rows = (await db.execute(sql`
      SELECT
        f.id,
        f.name,
        f.mime,
        f.size,
        f.created_at     AS "createdAt",
        f.extracted_text AS "extractedText",
        f.storage_path   AS "storagePath"
      FROM share_links s
      JOIN file_objects f ON f.id = s.file_id
      WHERE s.token = ${req.params.token}
        AND ${ACTIVE_SHARE}
        AND f.deleted_at IS NULL
      LIMIT 1
    `)) as unknown as Array<{
      id: string;
      name: string;
      mime: string;
      size: number;
      createdAt: string;
      extractedText: string | null;
      storagePath: string;
    }>;

    const row = rows[0];
    if (!row) return res.status(404).json({ error: "not_found" });

    const { data: signed, error: signErr } = await supabaseAdmin.storage
      .from(env.STORAGE_BUCKET)
      .createSignedUrl(row.storagePath, PUBLIC_URL_TTL_SECONDS);

    if (signErr || !signed) {
      console.error("[public-share] sign failed", signErr);
      return res.status(500).json({ error: "storage_signing_failed" });
    }

    res.json({
      file: {
        id: row.id,
        name: row.name,
        mime: row.mime,
        size: row.size,
        createdAt: row.createdAt,
        extractedText: row.extractedText,
      },
      url: signed.signedUrl,
      expiresIn: PUBLIC_URL_TTL_SECONDS,
    });
  }),
);
