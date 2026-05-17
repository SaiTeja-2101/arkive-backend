import { Router } from "express";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { ah } from "../lib/asyncHandler.js";

export const searchRouter = Router();
searchRouter.use(ah(requireAuth));

/* -------------------------------------------------------------------------- */
/* GET /api/search?q=…&limit=…                                                 */
/*                                                                             */
/* Postgres FTS over filename (weight A) + extracted_text (weight B), ranked   */
/* by ts_rank_cd. Snippets use ts_headline with custom markers so the frontend */
/* can render highlights without trusting server-side HTML.                    */
/* -------------------------------------------------------------------------- */
const searchSchema = z.object({
  q: z.string().min(1).max(256),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

type SearchRow = {
  id: string;
  name: string;
  mime: string;
  size: number | string;
  status: string;
  created_at: string;
  rank: number | string;
  snippet: string;
};

export type SearchResult = {
  id: string;
  name: string;
  mime: string;
  size: number;
  status: string;
  createdAt: string;
  rank: number;
  snippet: string;
};

const HEADLINE_OPTS =
  "StartSel=[[h]], StopSel=[[/h]], MaxFragments=2, MinWords=4, MaxWords=18, ShortWord=2, HighlightAll=false";

searchRouter.get(
  "/",
  ah(async (req, res) => {
    const u = req.user!;
    const parsed = searchSchema.safeParse(req.query);
    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: "invalid_input", details: parsed.error.flatten() });
    }
    const { q, limit } = parsed.data;

    const rows = (await db.execute(sql`
      SELECT
        id,
        name,
        mime,
        size,
        status,
        created_at,
        ts_rank_cd(tsv, websearch_to_tsquery('english', ${q})) AS rank,
        ts_headline(
          'english',
          coalesce(extracted_text, name),
          websearch_to_tsquery('english', ${q}),
          ${HEADLINE_OPTS}
        ) AS snippet
      FROM file_objects
      WHERE
        user_id = ${u.id}
        AND deleted_at IS NULL
        AND tsv @@ websearch_to_tsquery('english', ${q})
      ORDER BY rank DESC, created_at DESC
      LIMIT ${limit}
    `)) as unknown as SearchRow[];

    const results: SearchResult[] = rows.map((r) => ({
      id: r.id,
      name: r.name,
      mime: r.mime,
      size: Number(r.size),
      status: r.status,
      createdAt: r.created_at,
      rank: Number(r.rank),
      snippet: r.snippet,
    }));

    res.json({ results });
  }),
);
