import { sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { activeEmbeddingModel, canUseEmbeddings, embedQuery, toPgVector } from "./embedding.js";
import type { SourceRef } from "../db/schema.js";

/* -------------------------------------------------------------------------- */
/* RAG helpers shared by every "ask Arkive" code path                          */
/*                                                                             */
/*   1. Embed the user's question (RETRIEVAL_QUERY)                            */
/*   2. Vector search the top-K file_chunks owned by this user                 */
/*   3. Group hits by file → numbered <source> blocks                          */
/*   4. Stitch the blocks into a final user-message string                     */
/* -------------------------------------------------------------------------- */

export type ChunkHit = {
  id: string;
  file_id: string;
  file_name: string;
  file_mime: string;
  file_size: number | string;
  chunk_index: number;
  content: string;
  distance: number | string;
};

export type GroupedSources = {
  sources: SourceRef[];
  orderedChunks: { source: SourceRef; chunk: ChunkHit }[];
};

// Calibrated against matching paraphrases and unrelated queries on EmbeddingGemma 2.
export const MIN_SEMANTIC_SIMILARITY = 0.66;

export const SYSTEM_INSTRUCTION = `You are Atlas, the assistant inside Arkive — a personal file workspace. You help the user find, identify, and understand their own files using the <source> blocks below (each block is an excerpt from one of their files, and for images it is an AI description of the picture).

RULES
1. Ground every statement about the user's files in the <source> blocks. Don't invent file contents or use outside knowledge as if it came from their files.
2. Many questions are the user trying to FIND or IDENTIFY a file — e.g. "the photo where I was presenting", "my resume", "that invoice from March". For these, point them to the most relevant source(s) BY NAME and briefly say what each one contains, even when the match isn't perfect. If you're unsure, say so plainly ("The closest match looks like …"). Treat image descriptions as fair evidence of what a photo shows.
3. Only say "I couldn't find anything matching that in your files." when NONE of the sources are even plausibly related to the request.
4. Cite sources inline with bracketed numbers like [1] or [2,3], right after the claim or filename they support.
5. Write naturally and concisely — a sentence or two is usually enough. Avoid bullet lists unless the question explicitly asks for one.
6. Don't preface with "Based on your files" or "According to the sources" — just answer.
7. Never fabricate a citation or reference a file that isn't in the sources.`;

/**
 * Reserve room for exact keyword matches alongside semantic passages, so a
 * named event in a keyword-only file can still be cited.
 */
export async function retrieveChunks(
  userId: string,
  question: string,
  topK: number,
): Promise<ChunkHit[]> {
  const [keywords, semantic] = await Promise.all([
    retrieveKeywordPassages(userId, question, Math.min(topK, 3)),
    retrieveSemanticPassages(userId, question, topK),
  ]);
  return [...keywords, ...semantic].slice(0, topK);
}

async function retrieveSemanticPassages(userId: string, question: string, topK: number): Promise<ChunkHit[]> {
  const queryEmbedding = canUseEmbeddings() ? await embedQuery(question).catch(() => null) : null;
  if (!queryEmbedding) return [];
  const vecLiteral = toPgVector(queryEmbedding);
  const hits = (await db.execute(sql`
    SELECT
      c.id,
      c.file_id,
      f.name AS file_name,
      f.mime AS file_mime,
      f.size AS file_size,
      c.chunk_index,
      c.content,
      c.embedding <=> ${vecLiteral}::vector AS distance
    FROM file_chunks c
    JOIN file_objects f ON f.id = c.file_id
    WHERE f.user_id = ${userId}
      AND f.deleted_at IS NULL
      AND f.embedding_model = ${activeEmbeddingModel}
      AND c.embedding IS NOT NULL
    ORDER BY c.embedding <=> ${vecLiteral}::vector
    LIMIT ${topK}
  `)) as unknown as ChunkHit[];
  return hits;
}

async function retrieveKeywordPassages(userId: string, question: string, topK: number): Promise<ChunkHit[]> {
  const hits = await db.execute(sql`
    WITH query AS (SELECT websearch_to_tsquery('english', ${question}) AS terms)
    SELECT f.id, f.id AS file_id, f.name AS file_name, f.mime AS file_mime, f.size AS file_size,
      0 AS chunk_index, 1 AS distance,
      left(ts_headline('english', coalesce(nullif(f.extracted_text, ''), f.name), query.terms,
        'StartSel=[[h]], StopSel=[[/h]], MaxFragments=2, MaxWords=70, MinWords=15'), 2000) AS content
    FROM file_objects f
    CROSS JOIN query
    WHERE f.user_id = ${userId} AND f.deleted_at IS NULL AND f.status = 'ready'
      AND f.tsv @@ query.terms
    ORDER BY ts_rank_cd(f.tsv, query.terms) DESC, f.created_at DESC, f.id
    LIMIT ${topK}
  `) as unknown as ChunkHit[];
  return hits.map((hit) => ({ ...hit, content: hit.content.replaceAll("[[h]]", "").replaceAll("[[/h]]", "") }));
}

/**
 * Group chunk hits by file into numbered sources. Deterministic order:
 * a file's id is the position of its first chunk in the retrieval ranking.
 */
export function groupHitsBySource(hits: ChunkHit[]): GroupedSources {
  const sourceByFile = new Map<string, SourceRef>();
  let nextId = 1;
  const orderedChunks: { source: SourceRef; chunk: ChunkHit }[] = [];

  for (const hit of hits) {
    let source = sourceByFile.get(hit.file_id);
    if (!source) {
      source = {
        id: nextId++,
        fileId: hit.file_id,
        name: hit.file_name,
        snippets: [],
        mime: hit.file_mime,
        size: typeof hit.file_size === "string" ? Number(hit.file_size) : hit.file_size,
      };
      sourceByFile.set(hit.file_id, source);
    }
    source.snippets.push(hit.content);
    orderedChunks.push({ source, chunk: hit });
  }

  return { sources: Array.from(sourceByFile.values()), orderedChunks };
}

/**
 * Turn the ordered chunks into a single user-message string with
 * <source id="N" file="..."> blocks above the actual question.
 */
export function buildContextMessage(
  orderedChunks: GroupedSources["orderedChunks"],
  question: string,
): string {
  const contextBlocks = orderedChunks
    .map(
      ({ source, chunk }) =>
        `<source id="${source.id}" file="${source.name}">\n${chunk.content}\n</source>`,
    )
    .join("\n\n");
  return `${contextBlocks}\n\nUser question: ${question}`.trim();
}
