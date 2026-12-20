import { Router } from "express";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { collections, fileCollections, fileObjects, uploadReviews } from "../db/schema.js";
import { ah } from "../lib/asyncHandler.js";
import { reviewedName, reviewStem, splitUploadName } from "../lib/upload-review.js";
import { requireAuth } from "../middleware/requireAuth.js";

export const uploadReviewsRouter = Router();
uploadReviewsRouter.use(ah(requireAuth));

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Filing = { id: string; name: string; kind: "auto" | "manual" };
const byFile = (id: string) => eq(uploadReviews.fileId, id);
const fileOf = (id: string, userId: string) => and(
  eq(fileObjects.id, id), eq(fileObjects.userId, userId), isNull(fileObjects.deletedAt),
);
const filingsFor = (userId: string) => sql<Filing[]>`(
  SELECT coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'kind', c.kind)
    ORDER BY c.kind, c.name, c.id), '[]'::jsonb)
  FROM file_collections fc JOIN collections c ON c.id = fc.collection_id
  WHERE fc.file_id = ${fileObjects.id} AND c.user_id = ${userId}
)`;

uploadReviewsRouter.get("/", ah(async (req, res) => {
  const userId = req.user!.id;
  const items = await db.select({
    id: fileObjects.id,
    name: fileObjects.name,
    originalName: fileObjects.originalName,
    mime: fileObjects.mime,
    size: fileObjects.size,
    status: fileObjects.status,
    revision: fileObjects.reviewRevision,
    state: uploadReviews.state,
    suggestedStem: uploadReviews.suggestedStem,
    evidence: uploadReviews.evidence,
    updatedAt: uploadReviews.updatedAt,
    hasUndo: sql<boolean>`${uploadReviews.undo} IS NOT NULL`,
    filings: filingsFor(userId),
  }).from(uploadReviews)
    .innerJoin(fileObjects, eq(uploadReviews.fileId, fileObjects.id))
    .where(and(eq(fileObjects.userId, userId), isNull(fileObjects.deletedAt)))
    .orderBy(desc(uploadReviews.updatedAt), desc(fileObjects.id));
  return res.json({ items });
}));

const decisionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("approve"),
    revision: z.number().int().nonnegative(),
    stem: reviewStem.optional(),
    collectionId: z.string().uuid().nullable().optional(),
  }),
  z.object({ action: z.literal("skip") }),
  z.object({ action: z.literal("reopen") }),
  z.object({ action: z.literal("undo") }),
]);
type Decision = z.infer<typeof decisionSchema>;

async function lockOwnedCollections(tx: Transaction, ids: string[], userId: string) {
  if (!ids.length) return true;
  const rows = await tx.select({ id: collections.id }).from(collections)
    .where(and(inArray(collections.id, ids), eq(collections.userId, userId)))
    .orderBy(collections.id).for("key share");
  return rows.length === ids.length;
}

async function removeLinks(tx: Transaction, fileId: string, ids: string[]) {
  if (ids.length) await tx.delete(fileCollections)
    .where(and(eq(fileCollections.fileId, fileId), inArray(fileCollections.collectionId, ids)));
}

async function addLinks(tx: Transaction, fileId: string, ids: string[]) {
  if (ids.length) await tx.insert(fileCollections)
    .values(ids.map((collectionId) => ({ fileId, collectionId }))).onConflictDoNothing();
}

async function decide(tx: Transaction, userId: string, id: string, decision: Decision) {
  // Lock the file before its review and memberships. Other file edits and
  // automatic filing acquire the same file lock before changing metadata.
  const [file] = await tx.select({
    name: fileObjects.name,
    originalName: fileObjects.originalName,
    status: fileObjects.status,
    revision: fileObjects.reviewRevision,
  }).from(fileObjects).where(fileOf(id, userId)).for("update");
  if (!file?.originalName) return { error: "not_found" } as const;
  const [review] = await tx.select().from(uploadReviews).where(byFile(id)).for("update");
  if (!review) return { error: "not_found" } as const;
  const updatedAt = new Date();

  if (decision.action === "undo") {
    if (review.state !== "approved" || !review.undo) return { error: "undo_unavailable" } as const;
    const undo = review.undo;
    if (!await lockOwnedCollections(tx, undo.removed, userId)) return { error: "undo_collection_deleted" } as const;
    if (file.revision !== undo.revision) return { error: "undo_stale" } as const;
    await removeLinks(tx, id, undo.added);
    await addLinks(tx, id, undo.removed);
    if (file.name !== undo.previousName) await tx.update(fileObjects).set({ name: undo.previousName })
      .where(eq(fileObjects.id, id));
    await tx.update(uploadReviews).set({
      state: "pending", undo: null, filingOverride: Number(undo.previousFilingOverride), updatedAt,
    }).where(byFile(id));
    return { name: undo.previousName, hasUndo: false };
  }

  if (decision.action === "reopen" || decision.action === "skip") {
    const canReopen = review.state === "skipped";
    const canSkip = review.state === "preparing" || review.state === "pending";
    if (!(decision.action === "reopen" ? canReopen : canSkip)) return { error: "review_changed" } as const;
    await tx.update(uploadReviews).set({
      state: decision.action === "reopen" ? "pending" : "skipped", updatedAt,
    }).where(byFile(id));
    return { name: file.name, hasUndo: false };
  }

  if (review.state !== "pending" && !(review.state === "preparing" && file.status === "failed")) {
    return { error: "review_changed" } as const;
  }
  if (file.revision !== decision.revision) return { error: "review_changed" } as const;
  const name = decision.stem === undefined ? file.name : reviewedName(decision.stem, file.originalName);
  const extension = splitUploadName(file.originalName).extension;
  if (name.length > 512 || (decision.stem !== undefined && name.length <= extension.length)) {
    return { error: "invalid_name" } as const;
  }

  const added: string[] = [];
  const removed: string[] = [];
  const filingOverride = decision.collectionId === undefined ? review.filingOverride : 1;
  if (decision.collectionId !== undefined) {
    const target = decision.collectionId;
    const current = await tx.select({ id: collections.id, kind: collections.kind }).from(fileCollections)
      .innerJoin(collections, eq(fileCollections.collectionId, collections.id))
      .where(and(eq(fileCollections.fileId, id), eq(collections.userId, userId)));
    removed.push(...current.filter((link) => link.kind === "auto" && link.id !== target).map((link) => link.id));
    if (target && !current.some((link) => link.id === target)) added.push(target);
    if (!await lockOwnedCollections(tx, [...new Set(target ? [target, ...removed] : removed)], userId)) {
      return { error: "collection_unavailable" } as const;
    }
    await removeLinks(tx, id, removed);
    await addLinks(tx, id, added);
  }
  if (name !== file.name) await tx.update(fileObjects).set({ name }).where(eq(fileObjects.id, id));
  const [current] = await tx.select({ revision: fileObjects.reviewRevision }).from(fileObjects)
    .where(eq(fileObjects.id, id));
  await tx.update(uploadReviews).set({
    state: "approved",
    filingOverride,
    updatedAt,
    undo: {
      revision: current.revision,
      previousName: file.name,
      added,
      removed,
      previousFilingOverride: Boolean(review.filingOverride),
    },
  }).where(byFile(id));
  return { name, hasUndo: true };
}

uploadReviewsRouter.post("/:fileId/decision", ah(async (req, res) => {
  const fileId = z.string().uuid().safeParse(req.params.fileId);
  const decision = decisionSchema.safeParse(req.body);
  if (!fileId.success || !decision.success) return res.status(400).json({ error: "invalid_input" });
  const userId = req.user!.id;
  const result = await db.transaction(async (tx) => {
    const result = await decide(tx, userId, fileId.data, decision.data);
    if ("error" in result) return result;
    const [metadata] = await tx.select({ revision: fileObjects.reviewRevision, filings: filingsFor(userId) })
      .from(fileObjects).where(eq(fileObjects.id, fileId.data));
    return { ...result, ...metadata };
  }).catch((error: unknown) => {
    // A concurrent collection deletion runs FK cascades in the opposite lock order.
    // Postgres rolls the whole decision back if it selects this transaction as the victim.
    if (error instanceof Error && "code" in error && error.code === "40P01") {
      return { error: "review_changed" } as const;
    }
    throw error;
  });
  if ("error" in result) {
    return res.status(result.error === "not_found" ? 404 : result.error === "invalid_name" ? 400 : 409).json(result);
  }
  return res.json(result);
}));
