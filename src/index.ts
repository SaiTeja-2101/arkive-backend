import express from "express";
import cors from "cors";
import { env } from "./env.js";
import { meRouter } from "./routes/me.js";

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

app.listen(env.PORT, () => {
  console.log(`arkive-backend listening on http://localhost:${env.PORT}`);
});
