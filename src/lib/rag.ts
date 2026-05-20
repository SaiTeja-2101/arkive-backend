import { sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { embedQuery, toPgVector } from "./embedding.js";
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
  chunk_index: number;
  content: string;
  distance: number | string;
};

export type GroupedSources = {
  sources: SourceRef[];
  orderedChunks: { source: SourceRef; chunk: ChunkHit }[];
};

export const SYSTEM_INSTRUCTION = `You are Arkive, an assistant that answers questions strictly from the user's own files.

RULES
1. Use ONLY information from the <source> blocks below. Do NOT use outside knowledge.
2. If the sources don't contain enough information, say "I couldn't find that in your files." and stop.
3. Cite sources inline using bracketed numbers like [1] or [2,3] right after the claim they support.
4. Write naturally and concisely. Avoid bullet lists unless the question explicitly asks for one.
5. Do not preface with "Based on your files" or "According to the sources" — just answer.
6. Never fabricate a citation. Only cite a source you actually used.`;

/**
 * Retrieve the top-K chunks across this user's non-deleted files, ranked by
 * cosine distance to the embedded question. Returns the raw hits in order.
 */
export async function retrieveChunks(
  userId: string,
  question: string,
  topK: number,
): Promise<ChunkHit[]> {
  const queryEmbedding = await embedQuery(question);
  const vecLiteral = toPgVector(queryEmbedding);
  const hits = (await db.execute(sql`
    SELECT
      c.id,
      c.file_id,
      f.name AS file_name,
      c.chunk_index,
      c.content,
      c.embedding <=> ${vecLiteral}::vector AS distance
    FROM file_chunks c
    JOIN file_objects f ON f.id = c.file_id
    WHERE f.user_id = ${userId}
      AND f.deleted_at IS NULL
    ORDER BY c.embedding <=> ${vecLiteral}::vector
    LIMIT ${topK}
  `)) as unknown as ChunkHit[];
  return hits;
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
