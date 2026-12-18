import { z } from "zod";
import { canUseGemini, checkGeminiBilling, requireGeminiKey } from "./gemini-availability.js";
import { env } from "../env.js";
import {
  runWorkersAI, WORKERS_EMBEDDING_MODEL, workersAIConfigured, workersAIQuotaAvailable,
} from "./workers-ai.js";

/* -------------------------------------------------------------------------- */
/* Gemini gemini-embedding-001                                                 */
/*                                                                             */
/* Native dim: 3072. We request 768 via outputDimensionality so the result     */
/* fits our file_chunks.embedding column. The model uses Matryoshka            */
/* representation learning — the first 768 dims of the full vector are a      */
/* valid embedding, no quality cliff from truncation.                          */
/*                                                                             */
/* Batch endpoint: up to 100 requests per call.                                */
/* taskType:                                                                   */
/*   - RETRIEVAL_DOCUMENT for chunks stored on disk                            */
/*   - RETRIEVAL_QUERY    for the user's search query at lookup time           */
/* Asymmetric task types let Gemini optimise both sides for cosine similarity. */
/* -------------------------------------------------------------------------- */

const GEMINI_EMBEDDING_MODEL = "gemini-embedding-001";
const MODEL = `models/${GEMINI_EMBEDDING_MODEL}`;
export const activeEmbeddingModel = workersAIConfigured ? WORKERS_EMBEDDING_MODEL : GEMINI_EMBEDDING_MODEL;
export const embeddingsConfigured = workersAIConfigured || Boolean(env.GEMINI_API_KEY);

export function canUseEmbeddings(): boolean {
  return workersAIConfigured ? workersAIQuotaAvailable() : canUseGemini();
}
const EMBED_DIM = 768;
const BATCH_LIMIT = 100;
const WORKERS_BATCH_LIMIT = 32;
const workersEmbeddingResponse = z.object({
  data: z.array(z.object({
    embedding: z.array(z.number().finite()).length(EMBED_DIM),
    index: z.number().int().nonnegative(),
  })),
});
const BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

type EmbedResponse = {
  embedding?: { values: number[] };
  embeddings?: { values: number[] }[];
  error?: { code: number; message: string; status?: string };
};

export class GeminiEmbeddingHttpError extends Error {
  constructor(readonly status: number) {
    super(`[gemini] embedding request failed (${status})`);
    this.name = "GeminiEmbeddingHttpError";
  }
}

async function callGemini(
  path: string,
  body: unknown,
  signal: AbortSignal,
  retries: number,
): Promise<EmbedResponse> {
  const key = requireGeminiKey();

  const res = await fetch(`${BASE_URL}/${path}`, {
    method: "POST",
    signal,
    headers: {
      "x-goog-api-key": key,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  checkGeminiBilling(res);

  // Retry on 429 (rate limit) and 5xx (transient server errors).
  if (!res.ok) {
    await res.body?.cancel();
    if ((res.status === 429 || res.status >= 500) && retries > 0) {
      const backoff = 400 * 2 ** (3 - retries);
      await new Promise((resolve) => setTimeout(resolve, backoff));
      return callGemini(path, body, signal, retries - 1);
    }
    throw new GeminiEmbeddingHttpError(res.status);
  }

  const json = (await res.json()) as EmbedResponse;
  if (json.error) throw new Error("[gemini] embedding response reported an error");
  return json;
}

function assertDim(vec: number[]): number[] {
  if (vec.length !== EMBED_DIM) {
    throw new Error(
      `[gemini] embedding dimension mismatch: expected ${EMBED_DIM}, got ${vec.length}`,
    );
  }
  if (!vec.every(Number.isFinite)) {
    throw new Error("[gemini] embedding contains invalid values");
  }
  return vec;
}

/* -------------------------------------------------------------------------- */
/* Embed documents in bounded batches for storage.                            */
/* -------------------------------------------------------------------------- */
async function embedWithWorkers(input: string[], timeoutMs: number): Promise<number[][]> {
  const result = await runWorkersAI(WORKERS_EMBEDDING_MODEL, {
    input,
    dimensions: EMBED_DIM,
  }, AbortSignal.timeout(timeoutMs));
  const parsed = workersEmbeddingResponse.safeParse(result);
  if (!parsed.success || parsed.data.data.length !== input.length) {
    throw new Error("[workers-ai] invalid embedding response");
  }
  const rows = parsed.data.data.sort((a, b) => a.index - b.index);
  if (!rows.every((row, index) => row.index === index)) {
    throw new Error("[workers-ai] unexpected embedding indexes");
  }
  return rows.map((row) => row.embedding);
}

export async function embedDocuments(texts: string[]): Promise<number[][]> {
  if (workersAIConfigured) {
    const output: number[][] = [];
    for (let start = 0; start < texts.length; start += WORKERS_BATCH_LIMIT) {
      const inputs = texts.slice(start, start + WORKERS_BATCH_LIMIT)
        .map((text) => `title: none | text: ${text}`);
      output.push(...await embedWithWorkers(inputs, 20_000));
    }
    return output;
  }

  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH_LIMIT) {
    const slice = texts.slice(i, i + BATCH_LIMIT);
    const json = await callGemini(`${MODEL}:batchEmbedContents`, {
      requests: slice.map((text) => ({
        model: MODEL,
        content: { parts: [{ text }] },
        taskType: "RETRIEVAL_DOCUMENT",
        outputDimensionality: EMBED_DIM,
      })),
    }, AbortSignal.timeout(20_000), 3);
    const vectors = json.embeddings ?? [];
    if (vectors.length !== slice.length) {
      throw new Error(
        `[gemini] expected ${slice.length} embeddings, got ${vectors.length}`,
      );
    }
    for (const v of vectors) out.push(assertDim(v.values));
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Embed a single user query. RETRIEVAL_QUERY task type for asymmetric search. */
/* -------------------------------------------------------------------------- */
export async function embedQuery(text: string): Promise<number[]> {
  if (workersAIConfigured) {
    const [vector] = await embedWithWorkers([`task: search result | query: ${text}`], 2500);
    return vector;
  }
  const json = await callGemini(`${MODEL}:embedContent`, {
    model: MODEL,
    content: { parts: [{ text }] },
    taskType: "RETRIEVAL_QUERY",
    outputDimensionality: EMBED_DIM,
  }, AbortSignal.timeout(2500), 0);
  if (!json.embedding) {
    throw new Error("[gemini] no embedding in response");
  }
  return assertDim(json.embedding.values);
}

/* -------------------------------------------------------------------------- */
/* Format a vector for use as a pgvector literal.                              */
/* Produces e.g. "[0.012,-0.043,…]" suitable for `'<lit>'::vector` casts.      */
/* -------------------------------------------------------------------------- */
export function toPgVector(vec: number[]): string {
  return `[${vec.join(",")}]`;
}
