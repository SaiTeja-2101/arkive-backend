import { Router } from "express";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { collections, fileCollections, fileObjects } from "../db/schema.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { ah } from "../lib/asyncHandler.js";
import { withThumbUrls } from "../lib/thumb-urls.js";

export const collectionsRouter = Router();
collectionsRouter.use(ah(requireAuth));

/** Turn a free-text collection name into a url-safe slug. */
function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "collection"
  );
}

/* -------------------------------------------------------------------------- */
/* GET /api/collections                                                        */
/*                                                                             */
/* Lists the current user's collections with a `fileCount` and `lastGrowAt`   */
/* (most recent moment a file was added to that collection). Used by:         */
/*   - the dashboard sidebar's Collections badge total                        */
/*   - the FileBrowser collection tiles                                       */
/*   - the AISuggestions "Added N files to X" cards (top 2 by lastGrowAt)     */
/*                                                                             */
/* Auto-collections (kind='auto') are mixed with manual ones. Sorted by file  */
/* count desc then name asc so the user's largest groups float to the top.   */
/* -------------------------------------------------------------------------- */

collectionsRouter.get(
  "/",
  ah(async (req, res) => {
    const u = req.user!;
    const rows = await db.execute(sql`
      SELECT
        c.id,
        c.name,
        c.slug,
        c.kind,
        c.parent_id  AS "parentId",
        c.created_at AS "createdAt",
        COALESCE((
          SELECT count(*) FROM file_collections fc
          JOIN file_objects f ON f.id = fc.file_id
          WHERE fc.collection_id = c.id AND f.deleted_at IS NULL
        ), 0)::int   AS "fileCount",
        COALESCE((
          SELECT count(*) FROM collections cc WHERE cc.parent_id = c.id
        ), 0)::int   AS "subfolderCount",
        (
          SELECT max(f.created_at) FROM file_collections fc
          JOIN file_objects f ON f.id = fc.file_id
          WHERE fc.collection_id = c.id AND f.deleted_at IS NULL
        )            AS "lastGrowAt"
      FROM collections c
      WHERE c.user_id = ${u.id}
      ORDER BY "fileCount" DESC NULLS LAST, c.name ASC
    `);
    return res.json({ collections: rows });
  }),
);

/* -------------------------------------------------------------------------- */
/* GET /api/collections/:id/files — a collection's metadata + its files        */
/*                                                                             */
/* Mirrors the file shape returned by /api/files (incl. the aggregated         */
/* `collections` array) so the frontend's FileItem mapping is identical.       */
/* -------------------------------------------------------------------------- */
collectionsRouter.get(
  "/:id/files",
  ah(async (req, res) => {
    const u = req.user!;

    const [collection] = await db
      .select({
        id: collections.id,
        name: collections.name,
        slug: collections.slug,
        kind: collections.kind,
        parentId: collections.parentId,
        createdAt: collections.createdAt,
      })
      .from(collections)
      .where(and(eq(collections.id, req.params.id), eq(collections.userId, u.id)))
      .limit(1);

    if (!collection) {
      return res.status(404).json({ error: "not_found" });
    }

    // Child folders (subfolders) with a combined item count (subfolders + files).
    const folders = await db.execute(sql`
      SELECT
        c.id,
        c.name,
        c.slug,
        c.kind,
        c.parent_id  AS "parentId",
        c.created_at AS "createdAt",
        (
          (SELECT count(*) FROM collections cc WHERE cc.parent_id = c.id)
          + (SELECT count(*) FROM file_collections fc
             JOIN file_objects f ON f.id = fc.file_id
             WHERE fc.collection_id = c.id AND f.deleted_at IS NULL)
        )::int AS "itemCount"
      FROM collections c
      WHERE c.user_id = ${u.id} AND c.parent_id = ${collection.id}
      ORDER BY c.name ASC
    `);

    // Breadcrumb: walk the parent chain up to the root (recursive CTE), returned
    // root→current so the UI can render "Collections › … › current".
    const breadcrumb = await db.execute(sql`
      WITH RECURSIVE chain AS (
        SELECT id, name, parent_id, 0 AS depth
        FROM collections WHERE id = ${collection.id} AND user_id = ${u.id}
        UNION ALL
        SELECT c.id, c.name, c.parent_id, chain.depth + 1
        FROM collections c JOIN chain ON c.id = chain.parent_id
        WHERE c.user_id = ${u.id}
      )
      SELECT id, name FROM chain ORDER BY depth DESC
    `);

    const files = await db.execute(sql`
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
            jsonb_build_object('id', c.id, 'name', c.name, 'slug', c.slug, 'kind', c.kind)
          ) FILTER (WHERE c.id IS NOT NULL),
          '[]'::jsonb
        ) AS "collections"
      FROM file_objects f
      JOIN file_collections target ON target.file_id = f.id AND target.collection_id = ${collection.id}
      LEFT JOIN file_collections fc ON fc.file_id = f.id
      LEFT JOIN collections c       ON c.id = fc.collection_id
      WHERE f.user_id = ${u.id} AND f.deleted_at IS NULL
      GROUP BY f.id
      ORDER BY f.created_at DESC
      LIMIT 500
    `);

    return res.json({
      collection,
      folders,
      breadcrumb,
      files: await withThumbUrls(files as unknown as Array<Record<string, unknown>>),
    });
  }),
);

/* -------------------------------------------------------------------------- */
/* POST /api/collections — create a manual collection                          */
/* -------------------------------------------------------------------------- */
const createSchema = z.object({
  name: z.string().min(1).max(80),
  // Optional parent folder — creates a subfolder. Omit for a root collection.
  parentId: z.string().uuid().optional(),
});
const renameSchema = z.object({ name: z.string().min(1).max(80) });

collectionsRouter.post(
  "/",
  ah(async (req, res) => {
    const u = req.user!;
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "invalid_input" });
    }
    const name = parsed.data.name.trim();
    const slug = slugify(name);

    // If nesting, the parent must be one of the caller's collections (auto OR
    // manual — a subfolder under an auto-collection is itself a manual folder).
    let parentId: string | null = null;
    if (parsed.data.parentId) {
      const parent = await ownedCollection(u.id, parsed.data.parentId);
      if (!parent) {
        return res.status(400).json({ error: "invalid_parent" });
      }
      parentId = parent.id;
    }

    // Manual folders may repeat names (the auto-only slug index allows it, and
    // Drive/Dropbox allow duplicate folder names) — no uniqueness check here.
    const [row] = await db
      .insert(collections)
      .values({ userId: u.id, name, slug, kind: "manual", parentId })
      .returning();

    return res
      .status(201)
      .json({ collection: { ...row, fileCount: 0, lastGrowAt: null } });
  }),
);

/* -------------------------------------------------------------------------- */
/* PATCH /api/collections/:id — rename (manual collections only)               */
/* -------------------------------------------------------------------------- */
collectionsRouter.patch(
  "/:id",
  ah(async (req, res) => {
    const u = req.user!;
    const parsed = renameSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "invalid_input" });
    }

    const [target] = await db
      .select({ kind: collections.kind })
      .from(collections)
      .where(and(eq(collections.id, req.params.id), eq(collections.userId, u.id)))
      .limit(1);
    if (!target) return res.status(404).json({ error: "not_found" });
    if (target.kind !== "manual") {
      return res.status(400).json({ error: "auto_collection_immutable" });
    }

    const name = parsed.data.name.trim();
    const slug = slugify(name);

    const [row] = await db
      .update(collections)
      .set({ name, slug })
      .where(and(eq(collections.id, req.params.id), eq(collections.userId, u.id)))
      .returning();

    return res.json({ collection: row });
  }),
);

/* -------------------------------------------------------------------------- */
/* DELETE /api/collections/:id — delete (manual only). Files are kept; the FK  */
/* cascade drops the file_collections links only.                             */
/* -------------------------------------------------------------------------- */
collectionsRouter.delete(
  "/:id",
  ah(async (req, res) => {
    const u = req.user!;

    const [target] = await db
      .select({ kind: collections.kind })
      .from(collections)
      .where(and(eq(collections.id, req.params.id), eq(collections.userId, u.id)))
      .limit(1);
    if (!target) return res.status(404).json({ error: "not_found" });
    if (target.kind !== "manual") {
      return res.status(400).json({ error: "auto_collection_immutable" });
    }

    await db
      .delete(collections)
      .where(and(eq(collections.id, req.params.id), eq(collections.userId, u.id)));

    return res.json({ ok: true });
  }),
);

/* -------------------------------------------------------------------------- */
/* POST /api/collections/:id/files — add a file (manual collections only)      */
/* DELETE /api/collections/:id/files/:fileId — remove a file                   */
/* Both are owner-scoped and idempotent.                                       */
/* -------------------------------------------------------------------------- */
const addFileSchema = z.object({ fileId: z.string().uuid() });

/** Resolve any collection the caller owns (auto or manual), or null. */
async function ownedCollection(userId: string, collectionId: string) {
  const [row] = await db
    .select({ id: collections.id, kind: collections.kind })
    .from(collections)
    .where(and(eq(collections.id, collectionId), eq(collections.userId, userId)))
    .limit(1);
  return row ?? null;
}

collectionsRouter.post(
  "/:id/files",
  ah(async (req, res) => {
    const u = req.user!;
    const parsed = addFileSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "invalid_input" });
    }

    // Files can be added to either kind (auto-collections are "add-only").
    const col = await ownedCollection(u.id, req.params.id);
    if (!col) return res.status(404).json({ error: "not_found" });

    // Confirm the file belongs to the caller before linking.
    const linked = await db.transaction(async (tx) => {
      const [file] = await tx.select({ id: fileObjects.id }).from(fileObjects)
        .where(and(eq(fileObjects.id, parsed.data.fileId), eq(fileObjects.userId, u.id))).for("update");
      if (!file) return false;
      await tx.insert(fileCollections).values({ fileId: file.id, collectionId: col.id }).onConflictDoNothing();
      return true;
    });
    if (!linked) return res.status(404).json({ error: "file_not_found" });

    return res.json({ ok: true });
  }),
);

collectionsRouter.delete(
  "/:id/files/:fileId",
  ah(async (req, res) => {
    const u = req.user!;

    const col = await ownedCollection(u.id, req.params.id);
    if (!col) return res.status(404).json({ error: "not_found" });

    await db.transaction(async (tx) => {
      const [file] = await tx.select({ id: fileObjects.id }).from(fileObjects)
        .where(and(eq(fileObjects.id, req.params.fileId), eq(fileObjects.userId, u.id))).for("update");
      if (!file) return;
      await tx.delete(fileCollections)
        .where(and(eq(fileCollections.collectionId, col.id), eq(fileCollections.fileId, file.id)));
    });

    return res.json({ ok: true });
  }),
);
