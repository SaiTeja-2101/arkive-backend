import express, { type ErrorRequestHandler } from "express";
import cors from "cors";
import { env } from "./env.js";
import { meRouter } from "./routes/me.js";
import { filesRouter } from "./routes/files.js";

const app = express();

app.use(
  cors({
    origin: env.CORS_ORIGIN,
    credentials: true,
  }),
);
app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.use("/api", meRouter);
app.use("/api/files", filesRouter);

const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  console.error("[error]", err);
  if (res.headersSent) return;
  res.status(500).json({ error: "internal_server_error" });
};
app.use(errorHandler);

app.listen(env.PORT, () => {
  console.log(`arkive-backend listening on http://localhost:${env.PORT}`);
});
