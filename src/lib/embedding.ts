import { env } from "../env.js";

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

const MODEL = "models/gemini-embedding-001";
const EMBED_DIM = 768;
const BATCH_LIMIT = 100;
const BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

type EmbedResponse = {
  embedding?: { values: number[] };
  embeddings?: { values: number[] }[];
  error?: { code: number; message: string; status?: string };
};

async function callGemini(
  path: string,
  body: unknown,
  attempt = 1,
): Promise<EmbedResponse> {
  const res = await fetch(`${BASE_URL}/${path}`, {
    method: "POST",
    headers: {
      "x-goog-api-key": env.GEMINI_API_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  // Retry on 429 (rate limit) and 5xx (transient server errors).
  if ((res.status === 429 || res.status >= 500) && attempt <= 3) {
    const backoff = 400 * 2 ** (attempt - 1);
    await new Promise((r) => setTimeout(r, backoff));
    return callGemini(path, body, attempt + 1);
  }

  const json = (await res.json()) as EmbedResponse;
  if (!res.ok || json.error) {
    throw new Error(
      `[gemini] ${res.status} ${json.error?.message ?? res.statusText}`,
    );
  }
  return json;
}

function assertDim(vec: number[]): number[] {
  if (vec.length !== EMBED_DIM) {
    throw new Error(
      `[gemini] embedding dimension mismatch: expected ${EMBED_DIM}, got ${vec.length}`,
    );
  }
  return vec;
}

/* -------------------------------------------------------------------------- */
/* Embed many documents (for storage). Splits into batches of 100.             */
/* -------------------------------------------------------------------------- */
export async function embedDocuments(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];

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
    });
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
  const json = await callGemini(`${MODEL}:embedContent`, {
    model: MODEL,
    content: { parts: [{ text }] },
    taskType: "RETRIEVAL_QUERY",
    outputDimensionality: EMBED_DIM,
  });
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
