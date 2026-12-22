import { Router } from "express";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import { z } from "zod";
import { db } from "../db/client.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { ah } from "../lib/asyncHandler.js";
import { activeEmbeddingModel, canUseEmbeddings, embedQuery, GeminiEmbeddingHttpError, toPgVector } from "../lib/embedding.js";
import { GeminiBillingError } from "../lib/gemini-availability.js";
import { WorkersAIError } from "../lib/workers-ai.js";
import { MIN_SEMANTIC_SIMILARITY } from "../lib/rag.js";
import { hasSearch, searchFiltersSchema, viewerTimeZone, type SearchFilters } from "../lib/search-filters.js";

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
const searchSchema = searchFiltersSchema.extend({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  tz: viewerTimeZone.default("UTC"),
}).refine(hasSearch);

const uploadedAt = sql`coalesce(f.uploaded_at, f.created_at)`;

function dateCondition(window: SearchFilters["uploaded"], timeZone: string) {
  if (!window) return sql.empty();
  const localNow = sql`now() AT TIME ZONE ${timeZone}`;
  const start = window === "this-week" ? sql`date_trunc('week', ${localNow})` : sql`date_trunc('day', ${localNow})`;
  const offsets = {
    today: [0, 1], "this-week": [0, 7], "last-7-days": [-6, 1], "last-30-days": [-29, 1],
  } as const;
  const [before, after] = offsets[window];
  return sql`AND ${uploadedAt} >= ((${start} + ${before}::int * interval '1 day') AT TIME ZONE ${timeZone})
    AND ${uploadedAt} < ((${start} + ${after}::int * interval '1 day') AT TIME ZONE ${timeZone})`;
}

// Both search branches use the same file alias and classification. Filename
// extensions handle uploads with generic or missing browser MIME information.
const mime = sql`lower(trim(split_part(f.mime, ';', 1)))`;
const extension = sql`lower(substring(f.name from '[.][^.]+$'))`;
const fileType = sql`
  CASE
    WHEN ${mime} = 'application/pdf' THEN 'pdf'
    WHEN ${mime} LIKE 'image/%' THEN 'image'
    WHEN ${mime} LIKE 'audio/%' THEN 'audio'
    WHEN ${mime} LIKE 'video/%' THEN 'video'
    WHEN ${mime} IN ('text/csv', 'text/tab-separated-values', 'application/vnd.ms-excel', 'application/vnd.oasis.opendocument.spreadsheet')
      OR ${mime} LIKE '%spreadsheetml%' OR ${mime} LIKE 'application/vnd.ms-excel.%' THEN 'spreadsheet'
    WHEN ${mime} IN ('application/vnd.ms-powerpoint', 'application/vnd.oasis.opendocument.presentation')
      OR ${mime} LIKE '%presentationml%' OR ${mime} LIKE 'application/vnd.ms-powerpoint.%' THEN 'presentation'
    WHEN ${mime} IN ('application/msword', 'application/rtf', 'application/vnd.oasis.opendocument.text')
      OR ${mime} LIKE '%wordprocessingml%' OR ${mime} LIKE 'application/vnd.ms-word.%' THEN 'document'
    WHEN ${extension} = '.pdf' THEN 'pdf'
    WHEN ${extension} IN ('.csv', '.tsv', '.xls', '.xlsx', '.xlsm', '.xlsb', '.ods') THEN 'spreadsheet'
    WHEN ${extension} IN ('.ppt', '.pptx', '.pptm', '.odp', '.key') THEN 'presentation'
    WHEN ${extension} IN ('.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp', '.ico', '.svg', '.apng', '.tif', '.tiff', '.heic', '.heif') THEN 'image'
    WHEN ${extension} IN ('.mp3', '.m4a', '.aac', '.wav', '.flac', '.ogg', '.oga', '.opus', '.aiff', '.aif', '.wma') THEN 'audio'
    WHEN ${extension} IN ('.mp4', '.m4v', '.webm', '.mov', '.mkv', '.avi', '.mpg', '.mpeg', '.ogv', '.wmv', '.3gp') THEN 'video'
    WHEN ${mime} LIKE 'text/%' OR ${extension} IN ('.doc', '.docx', '.docm', '.odt', '.rtf', '.txt', '.text', '.md', '.markdown', '.mdx', '.pages')
      THEN 'document'
    ELSE 'other'
  END
`;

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
  source: "fts" | "vector" | "hybrid" | "browse";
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
  rateLimit("search"),
  ah(async (req, res) => {
    const u = req.user!;
    const parsed = searchSchema.safeParse(req.query);
    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: "invalid_input", details: parsed.error.flatten() });
    }
    const { q, limit, type, collection, uploaded, tz } = parsed.data;
    const typeFilter = type === "image-text"
      ? sql`AND ${mime} LIKE 'image/%' AND (nullif(btrim(f.ocr_text), '') IS NOT NULL
          OR (f.ocr_text IS NULL AND f.image_text_status = 'ready'))`
      : type ? sql`AND (${fileType}) = ${type}` : sql.empty();
    const dateFilter = dateCondition(uploaded, tz);
    const collectionFilter = collection ? sql`
      AND EXISTS (
        SELECT 1 FROM file_collections fc
        JOIN collections selected ON selected.id = fc.collection_id
        WHERE fc.file_id = f.id AND selected.id = ${collection} AND selected.user_id = ${u.id}
      )
    ` : sql.empty();

    if (!q) {
      const rows = await db.execute(sql`
        SELECT f.id, f.name, f.mime, f.size, f.status, ${uploadedAt} AS "createdAt"
        FROM file_objects f
        WHERE f.user_id = ${u.id} AND f.deleted_at IS NULL AND f.status <> 'uploaded'
        ${typeFilter} ${collectionFilter} ${dateFilter}
        ORDER BY ${uploadedAt} DESC, f.id
        LIMIT ${limit}
      `);
      return res.json({ results: rows.map((row) => ({ ...row, size: Number(row.size), rank: 0, snippet: "", source: "browse" })) });
    }

    // Fire FTS and the query embedding in parallel. Vector search waits for
    // the embedding to come back, so embedding is the critical path.
    const textQuery = sql`websearch_to_tsquery('english', ${q})`;
    // A dotted filename can be parsed as one token. Also index the words
    // separated by the extension or common filename delimiters.
    const aliasVector = sql`to_tsvector('english', f.original_name || ' ' || translate(f.original_name, '._-', '   '))`;
    const aliasMatch = sql`f.original_name IS NOT NULL AND f.original_name <> f.name
      AND ${aliasVector} @@ ${textQuery}`;
    const ftsPromise = db.execute(sql`
      SELECT
        id, name, mime, size, status, ${uploadedAt} AS created_at,
        ts_headline(
          'english',
          CASE WHEN (${aliasMatch}) AND NOT (f.tsv @@ ${textQuery})
            THEN f.original_name ELSE coalesce(extracted_text, name) END,
          ${textQuery},
          ${HEADLINE_OPTS}
        ) AS snippet
      FROM file_objects f
      WHERE
        f.user_id = ${u.id}
        AND f.deleted_at IS NULL
        AND f.status <> 'uploaded'
        AND (f.tsv @@ ${textQuery} OR (${aliasMatch}))
        ${typeFilter}
        ${collectionFilter}
        ${dateFilter}
      ORDER BY greatest(ts_rank_cd(f.tsv, ${textQuery}),
        CASE WHEN (${aliasMatch}) THEN ts_rank_cd(${aliasVector}, ${textQuery}) ELSE 0 END) DESC,
               f.created_at DESC, f.id
      LIMIT ${CANDIDATES_PER_SIDE}
    `).then((rows) => rows as unknown as FtsRow[]);

    const vecPromise = (async (): Promise<VecRow[]> => {
      if (!canUseEmbeddings()) return [];
      let stage: "query_embedding" | "vector_lookup" = "query_embedding";
      try {
        const queryEmbedding = await embedQuery(q);
        const vecLiteral = toPgVector(queryEmbedding);
        stage = "vector_lookup";
        const rows = await db.execute(sql`
        SELECT id, name, mime, size, status, created_at, top_chunk
        FROM (
          SELECT DISTINCT ON (c.file_id)
            c.file_id AS id,
            f.name, f.mime, f.size, f.status, ${uploadedAt} AS created_at,
            c.content AS top_chunk,
            c.embedding <=> ${vecLiteral}::vector AS distance
          FROM file_chunks c
          JOIN file_objects f ON f.id = c.file_id
          WHERE f.user_id = ${u.id} AND f.deleted_at IS NULL
            AND f.embedding_model = ${activeEmbeddingModel}
            AND c.embedding IS NOT NULL
            ${typeFilter}
            ${collectionFilter}
            ${dateFilter}
          ORDER BY c.file_id, c.embedding <=> ${vecLiteral}::vector
        ) per_file
        WHERE distance <= ${1 - MIN_SEMANTIC_SIMILARITY}
        ORDER BY distance, id
        LIMIT ${CANDIDATES_PER_SIDE}
        `);
        return rows as unknown as VecRow[];
      } catch (err) {
        if (err instanceof GeminiBillingError || (err instanceof WorkersAIError && err.code === 3036)) return [];
        console.warn("[search] semantic search unavailable", {
          stage,
          error: err instanceof Error ? err.name : "unknown",
          httpStatus: err instanceof GeminiEmbeddingHttpError || err instanceof WorkersAIError ? err.status : undefined,
          sqlState: err instanceof postgres.PostgresError ? err.code : undefined,
        });
        return [];
      }
    })();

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
