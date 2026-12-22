import express, { type ErrorRequestHandler } from "express";
import cors from "cors";
import { env } from "./env.js";
import { meRouter } from "./routes/me.js";
import { filesRouter } from "./routes/files.js";
import { searchRouter } from "./routes/search.js";
import { savedViewsRouter } from "./routes/saved-views.js";
import { uploadReviewsRouter } from "./routes/upload-reviews.js";
import { chatsRouter } from "./routes/chats.js";
import { collectionsRouter } from "./routes/collections.js";
import { suggestionsRouter } from "./routes/suggestions.js";
import { storageRouter } from "./routes/storage.js";
import { sharesRouter, publicShareRouter } from "./routes/shares.js";
import { startBoss, stopBoss } from "./jobs/queue.js";
import { registerExtractWorker } from "./jobs/extract.js";
import { registerEmbedWorker } from "./jobs/embed.js";
import { registerCategorizeWorker } from "./jobs/categorize.js";
import { registerUploadReviewWorker } from "./jobs/upload-review.js";
import { registerEvidenceWorker } from "./jobs/file-evidence.js";
import { registerPurgeTrashWorker } from "./jobs/purge-trash.js";

import { observeApiErrors, startOperationsMonitoring } from "./lib/ops-monitor.js";

const app = express();

// Don't advertise the framework.
app.disable("x-powered-by");

app.use(
  cors({
    origin: env.CORS_ORIGIN,
    credentials: true,
  }),
);
app.use(observeApiErrors);
app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.use("/api", meRouter);
app.use("/api/files", filesRouter);
app.use("/api/search", searchRouter);
app.use("/api/saved-views", savedViewsRouter);
app.use("/api/upload-reviews", uploadReviewsRouter);
app.use("/api/chats", chatsRouter);
app.use("/api/collections", collectionsRouter);
app.use("/api/suggestions", suggestionsRouter);
app.use("/api/storage", storageRouter);
app.use("/api/shares", sharesRouter);
// Public, unauthenticated — must NOT sit behind requireAuth.
app.use("/api/share", publicShareRouter);

const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err.type !== "entity.parse.failed" && err.type !== "entity.too.large") {
    console.error("[api] handler failed", err instanceof Error ? err.name : "Error");
  }
  if (res.headersSent) return _next(err);
  if (err.type === "entity.parse.failed") return res.status(400).json({ error: "invalid_json" });
  if (err.type === "entity.too.large") return res.status(413).json({ error: "request_too_large" });
  res.status(500).json({ error: "internal_server_error" });
};
app.use(errorHandler);

async function main() {
  const boss = await startBoss();
  await registerExtractWorker(boss);
  await registerEmbedWorker(boss);
  await registerCategorizeWorker(boss);
  await registerUploadReviewWorker(boss);
  await registerEvidenceWorker(boss);
  await registerPurgeTrashWorker(boss);

  const stopMonitoring = startOperationsMonitoring();
  const server = app.listen(env.PORT, () => {
    console.log(`arkive-backend listening on http://localhost:${env.PORT}`);
  });

  const shutdown = async (signal: string) => {
    console.log(`\n[${signal}] shutting down...`);
    stopMonitoring();
    server.close();
    await stopBoss();
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[boot] fatal", err);
  process.exit(1);
});
