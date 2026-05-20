import { Router } from "express";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { ah } from "../lib/asyncHandler.js";
import { embedQuery, toPgVector } from "../lib/embedding.js";

export const searchRouter = Router();
searchRouter.use(ah(requireAuth));

/* -------------------------------------------------------------------------- */
/* Hybrid search                                                               */
/*                                                                             */
/* Two independent rankings, fused via Reciprocal Rank Fusion:                 */
/*                                                                             */
/*   FTS rank: ts_rank_cd(tsv, websearch_to_tsquery(q))                        */
/*   Vector rank: embedding <=> query_embedding (cosine distance)              */
/*                                                                             */
/* RRF score per file = Σ 1 / (k + position) across the two rankings.          */
/* k=60 is the well-cited default; it tempers the influence of top ranks       */
/* without flattening the signal completely.                                   */
/*                                                                             */
/* Snippet preference: ts_headline output (with [[h]]…[[/h]] markers). If FTS  */
/* didn't fire (semantic-only match), fall back to the top vector chunk        */
/* content trimmed to a short preview.                                         */
/* -------------------------------------------------------------------------- */
const searchSchema = z.object({
  q: z.string().min(1).max(256),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export type SearchResult = {
  id: string;
  name: string;
  mime: string;
  size: number;
  status: string;
  createdAt: string;
  rank: number;
  snippet: string;
  /** which side(s) of the hybrid produced this row */
  source: "fts" | "vector" | "hybrid";
};

const HEADLINE_OPTS =
  "StartSel=[[h]], StopSel=[[/h]], MaxFragments=2, MinWords=4, MaxWords=18, ShortWord=2, HighlightAll=false";

const RRF_K = 60;
const CANDIDATES_PER_SIDE = 50;

type FtsRow = {
  id: string;
  name: string;
  mime: string;
  size: number | string;
  status: string;
  created_at: string;
  snippet: string;
};

type VecRow = {
  id: string;
  name: string;
  mime: string;
  size: number | string;
  status: string;
  created_at: string;
  top_chunk: string;
};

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

    // Fire FTS and the query embedding in parallel. Vector search waits for
    // the embedding to come back, so embedding is the critical path.
    const ftsPromise = db.execute(sql`
      SELECT
        id, name, mime, size, status, created_at,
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
      ORDER BY ts_rank_cd(tsv, websearch_to_tsquery('english', ${q})) DESC,
               created_at DESC
      LIMIT ${CANDIDATES_PER_SIDE}
    `) as unknown as Promise<FtsRow[]>;

    let vecPromise: Promise<VecRow[]> = Promise.resolve([]);
    try {
      const queryEmbedding = await embedQuery(q);
      const vecLiteral = toPgVector(queryEmbedding);
      vecPromise = db.execute(sql`
        SELECT id, name, mime, size, status, created_at, top_chunk
        FROM (
          SELECT DISTINCT ON (c.file_id)
            c.file_id AS id,
            f.name, f.mime, f.size, f.status, f.created_at,
            c.content AS top_chunk,
            c.embedding <=> ${vecLiteral}::vector AS distance
          FROM file_chunks c
          JOIN file_objects f ON f.id = c.file_id
          WHERE f.user_id = ${u.id} AND f.deleted_at IS NULL
          ORDER BY c.file_id, c.embedding <=> ${vecLiteral}::vector
        ) per_file
        ORDER BY distance
        LIMIT ${CANDIDATES_PER_SIDE}
      `) as unknown as Promise<VecRow[]>;
    } catch (err) {
      // Gemini hiccup → degrade gracefully to FTS-only.
      console.warn("[search] query embedding failed, FTS-only:", err);
    }

    const [ftsRows, vecRows] = await Promise.all([ftsPromise, vecPromise]);

    // Build position maps for RRF.
    const ftsPos = new Map<string, number>();
    ftsRows.forEach((r, i) => ftsPos.set(r.id, i + 1));
    const vecPos = new Map<string, number>();
    vecRows.forEach((r, i) => vecPos.set(r.id, i + 1));

    // Lookup tables for snippet + metadata.
    const ftsById = new Map(ftsRows.map((r) => [r.id, r]));
    const vecById = new Map(vecRows.map((r) => [r.id, r]));

    const allIds = new Set<string>([...ftsPos.keys(), ...vecPos.keys()]);

    const scored = Array.from(allIds).map((id) => {
      const fp = ftsPos.get(id);
      const vp = vecPos.get(id);
      const score = (fp ? 1 / (RRF_K + fp) : 0) + (vp ? 1 / (RRF_K + vp) : 0);
      return { id, score };
    });

    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, limit);

    const results: SearchResult[] = top.map(({ id, score }) => {
      const fts = ftsById.get(id);
      const vec = vecById.get(id);
      const base = fts ?? vec!;

      // Prefer the FTS headline (has highlights). Fall back to the top vector
      // chunk content if there's no FTS hit at all.
      const snippet =
        (fts?.snippet && fts.snippet.trim().length > 0
          ? fts.snippet
          : vec?.top_chunk?.slice(0, 280)) ?? "";

      const source: SearchResult["source"] =
        fts && vec ? "hybrid" : fts ? "fts" : "vector";

      return {
        id,
        name: base.name,
        mime: base.mime,
        size: Number(base.size),
        status: base.status,
        createdAt: base.created_at,
        rank: score,
        snippet,
        source,
      };
    });

    res.json({ results });
  }),
);
