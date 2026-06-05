import { PgBoss } from "pg-boss";
import { env } from "../env.js";

/* -------------------------------------------------------------------------- */
/* Queue names — keep as a const map so handlers and senders share strings.    */
/* -------------------------------------------------------------------------- */
export const QUEUE = {
  EXTRACT: "extract-file",
  EMBED: "embed-file",
  CATEGORIZE: "categorize-file",
  PURGE_TRASH: "purge-trash",
} as const;

export type ExtractPayload = { fileId: string };
export type EmbedPayload = { fileId: string };
export type CategorizePayload = { fileId: string };
export type PurgeTrashPayload = Record<string, never>;

/* -------------------------------------------------------------------------- */
/* Singleton — pg-boss connects on start() and maintains its own pool. We      */
/* create it once and reuse it everywhere.                                     */
/* -------------------------------------------------------------------------- */
let bossInstance: PgBoss | null = null;
let startPromise: Promise<PgBoss> | null = null;

export function getBoss(): PgBoss {
  if (!bossInstance) {
    throw new Error("pg-boss not started — call startBoss() first");
  }
  return bossInstance;
}

export async function startBoss(): Promise<PgBoss> {
  if (bossInstance) return bossInstance;
  if (startPromise) return startPromise;

  startPromise = (async () => {
    const boss = new PgBoss({
      connectionString: env.DATABASE_URL,
    });

    boss.on("error", (err: Error) => {
      console.error("[pg-boss]", err);
    });

    await boss.start();

    // createQueue is idempotent — safe to call on every boot.
    // Retry settings live on the queue (and can be overridden per-job).
    await boss.createQueue(QUEUE.EXTRACT, {
      policy: "standard",
      retryLimit: 3,
      retryDelay: 30,
      retryBackoff: true,
      // Audio/video transcription (ffmpeg + Voxtral) is far slower than a PDF
      // parse — a long recording can take several minutes. Raise the in-flight
      // expiry well above the 15-min default so the job isn't reclaimed and
      // re-run mid-transcription.
      expireInSeconds: 1800,
    });
    await boss.createQueue(QUEUE.EMBED, {
      policy: "standard",
      retryLimit: 3,
      retryDelay: 30,
      retryBackoff: true,
    });
    await boss.createQueue(QUEUE.CATEGORIZE, {
      policy: "standard",
      retryLimit: 3,
      retryDelay: 30,
      retryBackoff: true,
    });
    // Housekeeping: hard-delete files that have sat in Trash past the retention
    // window. Runs on a daily schedule (see registerPurgeTrashWorker).
    await boss.createQueue(QUEUE.PURGE_TRASH, {
      policy: "standard",
      retryLimit: 2,
      retryDelay: 300,
    });

    bossInstance = boss;
    console.log("[pg-boss] started");
    return boss;
  })();

  return startPromise;
}

export async function stopBoss(): Promise<void> {
  if (!bossInstance) return;
  await bossInstance.stop({ graceful: true });
  bossInstance = null;
  startPromise = null;
}
