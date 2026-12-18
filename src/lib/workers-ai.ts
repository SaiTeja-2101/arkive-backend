import { env } from "../env.js";

export const WORKERS_EMBEDDING_MODEL = "@cf/google/embeddinggemma-2";
export const WORKERS_TRANSCRIPTION_MODEL = "@cf/openai/whisper-large-v3-turbo";
export const WORKERS_CLASSIFICATION_MODEL = "@cf/google/gemma-4-26b-a4b-it";

export const workersAIConfigured = Boolean(env.WORKER_API_TOKEN && env.ACCOUNT_ID);
let dailyQuotaResetAt = 0;

export class WorkersAIError extends Error {
  constructor(readonly status: number, readonly code?: number) {
    super(`[workers-ai] request failed (${status}${code ? `/${code}` : ""})`);
    this.name = "WorkersAIError";
  }
}

export function workersAIQuotaAvailable(): boolean {
  return Date.now() >= dailyQuotaResetAt;
}

export function assertWorkersAIQuota(): void {
  if (!workersAIQuotaAvailable()) throw new WorkersAIError(429, 3036);
}

export async function runWorkersAI(
  model: typeof WORKERS_EMBEDDING_MODEL | typeof WORKERS_TRANSCRIPTION_MODEL | typeof WORKERS_CLASSIFICATION_MODEL,
  input: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  if (!workersAIConfigured) throw new Error("Workers AI is not configured");
  assertWorkersAIQuota();
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${env.ACCOUNT_ID}/ai/run/${model}`,
    {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${env.WORKER_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(input),
      signal,
    },
  );
  const body = (await response.json().catch(() => null)) as {
    success?: boolean;
    result?: unknown;
    errors?: { code?: number }[];
  } | null;
  if (!response.ok || body?.success !== true || body.result == null) {
    const code = body?.errors?.[0]?.code;
    if (code === 3036 && workersAIQuotaAvailable()) {
      const dayMs = 24 * 60 * 60 * 1000;
      dailyQuotaResetAt = (Math.floor(Date.now() / dayMs) + 1) * dayMs;
      console.warn("[workers-ai] daily free allowance exhausted; pausing until midnight UTC");
    }
    throw new WorkersAIError(response.status, typeof code === "number" ? code : undefined);
  }
  return body.result;
}
