import { Router } from "express";
import { and, desc, eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { z } from "zod";
import { db } from "../db/client.js";
import { collections, savedViews } from "../db/schema.js";
import { ah } from "../lib/asyncHandler.js";
import { hasSearch, searchFiltersSchema, type SearchFilters } from "../lib/search-filters.js";
import { requireAuth } from "../middleware/requireAuth.js";

export const savedViewsRouter = Router();
savedViewsRouter.use(ah(requireAuth));

const nameSchema = z.string().trim().min(1).max(60);
const createSchema = z.object({ name: nameSchema, filters: searchFiltersSchema.strict().refine(hasSearch) }).strict();
const updateSchema = createSchema.partial().refine(({ name, filters }) => name !== undefined || filters !== undefined);
const idSchema = z.string().uuid();
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

const fields = {
  id: savedViews.id,
  name: savedViews.name,
  q: savedViews.q,
  type: savedViews.type,
  uploaded: savedViews.uploaded,
  collection: savedViews.collection,
  collectionName: sql<string | null>`(
    SELECT ${collections.name}
    FROM ${collections}
    WHERE ${collections.id} = ${savedViews.collection}
      AND ${collections.userId} = ${savedViews.userId}
  )`,
  updatedAt: savedViews.updatedAt,
};

function filterValues({ q, type, collection, uploaded }: SearchFilters) {
  return { q: q || null, type: type ?? null, collection: collection ?? null, uploaded: uploaded ?? null };
}

function ownedView(userId: string, id: string) {
  return and(eq(savedViews.userId, userId), eq(savedViews.id, id));
}

async function hasCollection(tx: Transaction, userId: string, collection: string | undefined) {
  if (!collection) return true;
  const [row] = await tx.select({ id: collections.id }).from(collections)
    .where(and(eq(collections.id, collection), eq(collections.userId, userId)))
    .for("share");
  return Boolean(row);
}

savedViewsRouter.get("/", ah(async (req, res) => {
  const views = await db.select(fields).from(savedViews)
    .where(eq(savedViews.userId, req.user!.id))
    .orderBy(desc(savedViews.updatedAt), desc(savedViews.id));
  res.setHeader("Cache-Control", "private, no-store");
  return res.json({ views });
}));

savedViewsRouter.post("/", ah(async (req, res) => {
  const input = createSchema.safeParse(req.body);
  if (!input.success) return res.status(400).json({ error: "invalid_input" });
  const { name, filters } = input.data;
  const userId = req.user!.id;

  const result = await db.transaction(async (tx) => {
    if (!await hasCollection(tx, userId, filters.collection)) return { error: "collection_unavailable" };
    const [view] = await tx.insert(savedViews).values({ name, userId, ...filterValues(filters) })
      .onConflictDoNothing()
      .returning(fields);
    return view ? { view } : { error: "view_name_taken" };
  });
  if (result.error) return res.status(409).json({ error: result.error });
  return res.status(201).json({ view: result.view });
}));

savedViewsRouter.patch("/:id", ah(async (req, res) => {
  const id = idSchema.safeParse(req.params.id);
  const input = updateSchema.safeParse(req.body);
  if (!id.success || !input.success) return res.status(400).json({ error: "invalid_input" });
  const { name, filters } = input.data;
  const userId = req.user!.id;
  const where = ownedView(userId, id.data);
  try {
    const result = await db.transaction(async (tx) => {
      const [existing] = await tx.select({ id: savedViews.id }).from(savedViews).where(where).for("update");
      if (!existing) return { error: "not_found" };
      if (filters && !await hasCollection(tx, userId, filters.collection)) return { error: "collection_unavailable" };
      const [view] = await tx.update(savedViews).set({
        name,
        ...(filters && filterValues(filters)),
        updatedAt: new Date(),
      }).where(where).returning(fields);
      return { view };
    });
    if (result.error) return res.status(result.error === "not_found" ? 404 : 409).json({ error: result.error });
    return res.json({ view: result.view });
  } catch (error) {
    if (error instanceof postgres.PostgresError && error.code === "23505" && error.constraint_name === "saved_views_user_name_unique") {
      return res.status(409).json({ error: "view_name_taken" });
    }
    throw error;
  }
}));

savedViewsRouter.delete("/:id", ah(async (req, res) => {
  const id = idSchema.safeParse(req.params.id);
  if (!id.success) return res.status(400).json({ error: "invalid_input" });
  const [deleted] = await db.delete(savedViews).where(ownedView(req.user!.id, id.data))
    .returning({ id: savedViews.id });
  if (!deleted) return res.status(404).json({ error: "not_found" });
  return res.status(204).end();
}));
