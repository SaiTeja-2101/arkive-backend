import { Router } from "express";
import { and, eq, isNull, ne } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { fileObjects, filePdfPages } from "../db/schema.js";
import { getBoss, QUEUE, queueInTransaction } from "../jobs/queue.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { ah } from "../lib/asyncHandler.js";
import { supportsImageText } from "../lib/describe-image.js";

export const fileEvidenceRouter = Router({ mergeParams: true });
const fileId = z.string().uuid();
const kindInput = z.enum(["transcript", "pdf-pages"]);
const ownedFile = (id: string, userId: string) => and(
  eq(fileObjects.id, id), eq(fileObjects.userId, userId), isNull(fileObjects.deletedAt), ne(fileObjects.status, "uploaded"),
);
const pendingJob = (state: string) => ["created", "active", "retry"].includes(state);

fileEvidenceRouter.get("/", ah(async (req, res) => {
  const id = fileId.safeParse(req.params.id);
  if (!id.success) return res.status(400).json({ error: "invalid_input" });
  const [file] = await db.select().from(fileObjects).where(ownedFile(id.data, req.user!.id));
  if (!file) return res.status(404).json({ error: "not_found" });
  const isPdf = file.mime === "application/pdf";
  const jobs = await getBoss().findJobs(QUEUE.EVIDENCE, { data: { fileId: id.data, kind: isPdf ? "pdf-pages" : "transcript" } });
  const processing = file.status === "extracting" || jobs.some((job) => pendingJob(job.state));
  const failed = file.status === "failed" || jobs.some((job) => job.state === "failed");
  const [page] = isPdf && file.pdfPagesIndexed
    ? await db.select({ number: filePdfPages.pageNumber }).from(filePdfPages).where(eq(filePdfPages.fileId, id.data)).limit(1)
    : [];
  const pdfState = !isPdf ? "unsupported" : page ? "ready" : file.pdfPagesIndexed ? "empty"
    : processing ? "processing" : failed ? "unavailable" : "missing";
  const imageState = file.ocrText ? "ready" : file.ocrText === "" ? "empty"
    : !supportsImageText(file.mime, file.size) ? "unsupported"
      : processing ? "processing" : failed ? "unavailable" : "missing";
  res.set("Cache-Control", "private, no-store");
  return res.json({ transcript: file.ocrText, imageState, pdfState });
}));

fileEvidenceRouter.post("/", rateLimit("processing"), ah(async (req, res) => {
  const id = fileId.safeParse(req.params.id);
  const kind = kindInput.safeParse(req.body?.kind);
  if (!id.success || !kind.success) return res.status(400).json({ error: "invalid_input" });
  const result = await db.transaction(async (tx) => {
    const [file] = await tx.select().from(fileObjects).where(ownedFile(id.data, req.user!.id)).for("update");
    if (!file) return "not_found";
    if (kind.data === "transcript") {
      if (!supportsImageText(file.mime, file.size)) return "unsupported";
      if (file.ocrText !== null) return "ready";
    } else {
      if (file.mime !== "application/pdf") return "unsupported";
      if (file.pdfPagesIndexed) return "ready";
    }
    if (file.status === "extracting") return "processing";
    if (file.status !== "ready") return "unavailable";
    const boss = getBoss();
    const payload = { fileId: id.data, kind: kind.data };
    const connection = queueInTransaction(tx);
    const jobs = await boss.findJobs(QUEUE.EVIDENCE, { ...connection, data: payload });
    if (!jobs.some((job) => pendingJob(job.state))) await boss.send(QUEUE.EVIDENCE, payload, connection);
    return "processing";
  });
  if (result === "not_found") return res.status(404).json({ error: result });
  if (result === "unsupported" || result === "unavailable") return res.status(409).json({ error: result });
  return res.status(result === "processing" ? 202 : 200).json({ state: result });
}));
