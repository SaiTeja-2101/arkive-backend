import { sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { ah } from "../lib/asyncHandler.js";

const policies = {
  uploads: { maximum: 120, windowSeconds: 60 },
  uploadCommits: { maximum: 240, windowSeconds: 60 },
  search: { maximum: 120, windowSeconds: 60 },
  processing: { maximum: 20, windowSeconds: 3600 },
  atlas: { maximum: 20, windowSeconds: 3600 },
  sharing: { maximum: 30, windowSeconds: 3600 },
} as const;

/** Mount after requireAuth, so the counter always uses a verified user ID. */
export function rateLimit(scope: keyof typeof policies) {
  const { maximum, windowSeconds } = policies[scope];
  return ah(async (req, res, next) => {
    const userId = req.user!.id;
    // One row per account and operation. The upsert locks that row, so
    // parallel requests and multiple API processes share the same limit.
    const [allowed] = await db.execute(sql`
      INSERT INTO api_rate_limits (user_id, scope, reset_at, hits)
      VALUES (${userId}, ${scope}, now() + make_interval(secs => ${windowSeconds}), 1)
      ON CONFLICT (user_id, scope) DO UPDATE SET
        hits = CASE WHEN api_rate_limits.reset_at <= now() THEN 1 ELSE api_rate_limits.hits + 1 END,
        reset_at = CASE WHEN api_rate_limits.reset_at <= now() THEN EXCLUDED.reset_at ELSE api_rate_limits.reset_at END
      WHERE api_rate_limits.reset_at <= now() OR api_rate_limits.hits < ${maximum}
      RETURNING hits
    `);
    if (allowed) return next();

    const [limit] = await db.execute(sql`
      SELECT ceil(extract(epoch FROM reset_at - now())) AS seconds
      FROM api_rate_limits
      WHERE user_id = ${userId} AND scope = ${scope}
    `);
    const retryAfter = Math.max(1, Number(limit?.seconds ?? windowSeconds));
    res.set("Cache-Control", "no-store");
    res.set("Retry-After", String(retryAfter));
    return res.status(429).json({ error: "rate_limited", retryAfter });
  });
}
