import { sql } from "drizzle-orm";
import type { RequestHandler } from "express";
import { db } from "../db/client.js";
import { QUEUE } from "../jobs/queue.js";
import { reportAlert } from "./ops-alerts.js";
import { workersAIQuotaReset } from "./workers-ai.js";

const POLL_MS = 60_000;
const FAILED_LOOKBACK_MINUTES = 10;
const QUEUE_AGE_SECONDS = 5 * 60;
const API_ERROR_THRESHOLD = 5;
let apiErrors = 0;

export const observeApiErrors: RequestHandler = (req, res, next) => {
  res.once("finish", () => {
    if (res.statusCode < 500) return;
    apiErrors++;
    // The URL may include a share token, filename or private search query.
    console.error(JSON.stringify({ event: "api_error", method: req.method, status: res.statusCode }));
  });
  next();
};

export async function readQueueSignals(now = new Date()) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);
    const [stale] = await tx.execute(sql`
        SELECT floor(extract(epoch FROM ${now.toISOString()}::timestamptz - MIN(start_after)))::integer AS "oldestSeconds"
        FROM pgboss.job
        WHERE name = ${QUEUE.EXTRACT}
          AND state IN ('created', 'retry')
          AND start_after <= ${now.toISOString()}::timestamptz
  `);
    const recentFailures = await tx.execute(sql`
        SELECT name AS queue, COUNT(*)::integer AS count
        FROM pgboss.job
        WHERE state = 'failed'
          AND completed_on BETWEEN ${now.toISOString()}::timestamptz - make_interval(mins => ${FAILED_LOOKBACK_MINUTES})
                            AND ${now.toISOString()}::timestamptz
        GROUP BY name
  `);
    return {
      oldestSeconds: Number(stale?.oldestSeconds ?? 0),
      recentFailures: recentFailures.map(row => ({ queue: String(row.queue), count: Number(row.count) })),
    };
  });
}

export async function checkOperations(now = new Date()) {
  const observedErrors = apiErrors;
  apiErrors = 0;
  const resetAt = workersAIQuotaReset();
  const notifications = [];
  if (observedErrors >= API_ERROR_THRESHOLD) {
    notifications.push(reportAlert("api_error_burst", { errors: observedErrors, windowSeconds: POLL_MS / 1000 }));
  }
  if (resetAt) {
    notifications.push(reportAlert("ai_quota_exhausted", { provider: "workers_ai", resetsAt: new Date(resetAt).toISOString() }));
  }

  try {
    const signals = await readQueueSignals(now);
    if (signals.oldestSeconds >= QUEUE_AGE_SECONDS) {
      notifications.push(reportAlert("upload_queue_delayed", { oldestSeconds: signals.oldestSeconds }));
    }
    if (signals.recentFailures.length) {
      const queues = signals.recentFailures.filter(({ queue }) => Object.values(QUEUE).some(name => name === queue))
        .map(({ queue, count }) => `${queue}=${count}`);
      if (queues.length) {
        notifications.push(reportAlert("queue_jobs_failed", { queues: queues.join(", "), lookbackMinutes: FAILED_LOOKBACK_MINUTES }));
      }
    }
  } catch {
    notifications.push(reportAlert("queue_monitor_unavailable", { retryInSeconds: POLL_MS / 1000 }));
  }
  await Promise.all(notifications);
}

export function startOperationsMonitoring() {
  let running = false;
  const check = () => {
    if (running) return;
    running = true;
    void checkOperations().finally(() => { running = false; });
  };
  check();
  const timer = setInterval(check, POLL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
