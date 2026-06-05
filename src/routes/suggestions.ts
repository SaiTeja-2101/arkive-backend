import { Router } from "express";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { suggestions } from "../db/schema.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { ah } from "../lib/asyncHandler.js";

export const suggestionsRouter = Router();
suggestionsRouter.use(ah(requireAuth));

/* -------------------------------------------------------------------------- */
/* GET /api/suggestions                                                        */
/*                                                                             */
/* Returns the user's active suggestions with the related files already       */
/* hydrated (name, size, mime, 300-char preview, auto-collection).            */
/*                                                                             */
/* Internally also runs the stale-detection upsert (idempotent) — keeps the   */
/* "noticing" surface fresh without a separate cron.                          */
/* -------------------------------------------------------------------------- */

type HydratedFile = {
  id: string;
  name: string;
  size: number;
  mime: string;
  createdAt: string;
  preview: string;
  collection: { name: string; slug: string } | null;
};

type RawRow = {
  id: string;
  kind: "duplicate" | "stale";
  status: "active";
  createdAt: string;
  payload: Record<string, unknown>;
  files: Record<string, HydratedFile> | null;
};

suggestionsRouter.get(
  "/",
  ah(async (req, res) => {
    const u = req.user!;

    // Lazy stale upsert — caps to one active stale suggestion at a time.
    await db.execute(sql`
      WITH stale_files AS (
        SELECT f.id FROM file_objects f
        WHERE f.user_id = ${u.id}
          AND f.deleted_at IS NULL
          AND f.created_at < NOW() - INTERVAL '90 days'
      )
      INSERT INTO suggestions (user_id, kind, payload)
      SELECT
        ${u.id},
        'stale',
        jsonb_build_object(
          'fileIds', jsonb_agg(id::text),
          'olderThanDays', 90
        )
      FROM stale_files
      HAVING COUNT(*) > 0
        AND NOT EXISTS (
          SELECT 1 FROM suggestions s
          WHERE s.user_id = ${u.id} AND s.kind = 'stale' AND s.status = 'active'
        )
    `);

    // List + hydrate. We LEFT JOIN file_objects on any id mentioned in the
    // suggestion's payload (fileA / fileB / fileIds[]), then jsonb_object_agg
    // those into a `files` map keyed by file id.
    const rows = (await db.execute(sql`
      SELECT
        s.id,
        s.kind,
        s.status,
        s.created_at AS "createdAt",
        s.payload,
        COALESCE(
          jsonb_object_agg(
            f.id,
            jsonb_build_object(
              'id', f.id,
              'name', f.name,
              'size', f.size,
              'mime', f.mime,
              'createdAt', f.created_at,
              'preview', substring(coalesce(f.extracted_text, '') from 1 for 300),
              'collection', (
                SELECT jsonb_build_object('name', c.name, 'slug', c.slug)
                FROM file_collections fc
                JOIN collections c ON c.id = fc.collection_id
                WHERE fc.file_id = f.id AND c.kind = 'auto'
                LIMIT 1
              )
            )
          ) FILTER (WHERE f.id IS NOT NULL),
          '{}'::jsonb
        ) AS "files"
      FROM suggestions s
      LEFT JOIN file_objects f ON f.user_id = s.user_id
        AND f.deleted_at IS NULL
        AND (
          f.id::text = s.payload->>'fileA' OR
          f.id::text = s.payload->>'fileB' OR
          (s.payload ? 'fileIds' AND s.payload->'fileIds' @> to_jsonb(f.id::text))
        )
      WHERE s.user_id = ${u.id} AND s.status = 'active'
      GROUP BY s.id
      ORDER BY (s.kind = 'duplicate') DESC, s.created_at DESC
    `)) as unknown as RawRow[];

    // Re-shape into the typed BackendSuggestion the frontend expects:
    // duplicates inflate fileA/fileB; stale inflates files[].
    const out = rows
      .map((r) => {
        const files = r.files ?? {};
        if (r.kind === "duplicate") {
          const fileA = files[r.payload.fileA as string];
          const fileB = files[r.payload.fileB as string];
          // If either side is missing (one of the files was just deleted), the
          // DELETE handler should have already resolved this suggestion. As a
          // safety net we just drop it from the response.
          if (!fileA && !fileB) return null;
          return {
            id: r.id,
            kind: "duplicate" as const,
            status: r.status,
            createdAt: r.createdAt,
            payload: {
              fileA: fileA ?? null,
              fileB: fileB ?? null,
              similarity: Number(r.payload.similarity ?? 0),
            },
          };
        }
        // stale
        const ids = Array.isArray(r.payload.fileIds)
          ? (r.payload.fileIds as string[])
          : [];
        const hydrated = ids
          .map((id) => files[id])
          .filter((f): f is HydratedFile => Boolean(f));
        if (hydrated.length === 0) return null;
        return {
          id: r.id,
          kind: "stale" as const,
          status: r.status,
          createdAt: r.createdAt,
          payload: {
            files: hydrated,
            olderThanDays: Number(r.payload.olderThanDays ?? 90),
          },
        };
      })
      .filter(Boolean);

    return res.json({ suggestions: out });
  }),
);

/* -------------------------------------------------------------------------- */
/* PATCH /api/suggestions/:id/dismiss                                          */
/* PATCH /api/suggestions/:id/resolve                                          */
/* -------------------------------------------------------------------------- */

const idParam = z.object({ id: z.string().uuid() });

async function updateStatus(
  req: import("express").Request,
  res: import("express").Response,
  next: "dismissed" | "resolved",
) {
  const u = req.user!;
  const { id } = idParam.parse(req.params);
  const [updated] = await db
    .update(suggestions)
    .set({ status: next, resolvedAt: new Date() })
    .where(and(eq(suggestions.id, id), eq(suggestions.userId, u.id)))
    .returning({ id: suggestions.id, status: suggestions.status });
  if (!updated) return res.status(404).json({ error: "not_found" });
  return res.json(updated);
}

suggestionsRouter.patch(
  "/:id/dismiss",
  ah((req, res) => updateStatus(req, res, "dismissed")),
);

suggestionsRouter.patch(
  "/:id/resolve",
  ah((req, res) => updateStatus(req, res, "resolved")),
);
