import { PgBoss } from "pg-boss";
import { env } from "../env.js";

/* -------------------------------------------------------------------------- */
/* Queue names — keep as a const map so handlers and senders share strings.    */
/* -------------------------------------------------------------------------- */
export const QUEUE = {
  EXTRACT: "extract-file",
  EMBED: "embed-file",
} as const;

export type ExtractPayload = { fileId: string };
export type EmbedPayload = { fileId: string };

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
    });
    await boss.createQueue(QUEUE.EMBED, {
      policy: "standard",
      retryLimit: 3,
      retryDelay: 30,
      retryBackoff: true,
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
