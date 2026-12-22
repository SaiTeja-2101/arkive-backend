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

export function workersAIQuotaReset(): number | undefined {
  return workersAIQuotaAvailable() ? undefined : dailyQuotaResetAt;
}

export function assertWorkersAIQuota(): void {
  if (!workersAIQuotaAvailable()) throw new WorkersAIError(429, 3036);
}

type WorkersModel = typeof WORKERS_EMBEDDING_MODEL | typeof WORKERS_TRANSCRIPTION_MODEL | typeof WORKERS_CLASSIFICATION_MODEL;
type WorkersResponse = { success?: boolean; result?: unknown; errors?: { code?: number }[] };

async function requestWorkersAI(model: WorkersModel, input: unknown, signal: AbortSignal) {
  if (!workersAIConfigured) throw new Error("Workers AI is not configured");
  assertWorkersAIQuota();
  return fetch(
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
}

function workersError(status: number, body: WorkersResponse | null) {
  const code = body?.errors?.[0]?.code;
  if (code === 3036 && workersAIQuotaAvailable()) {
    const dayMs = 24 * 60 * 60 * 1000;
    dailyQuotaResetAt = (Math.floor(Date.now() / dayMs) + 1) * dayMs;
    console.warn("[workers-ai] daily free allowance exhausted; pausing until midnight UTC");
  }
  return new WorkersAIError(status, typeof code === "number" ? code : undefined);
}

export async function runWorkersAI(model: WorkersModel, input: unknown, signal: AbortSignal): Promise<unknown> {
  const response = await requestWorkersAI(model, input, signal);
  const body = await response.json().catch(() => null) as WorkersResponse | null;
  if (!response.ok || body?.success !== true || body.result == null) throw workersError(response.status, body);
  return body.result;
}

export async function streamWorkersAI(
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  const response = await requestWorkersAI(WORKERS_CLASSIFICATION_MODEL, { ...input, stream: true }, signal);
  if (response.ok && response.body && response.headers.get("content-type")?.includes("text/event-stream")) {
    return response.body;
  }
  const body = await response.json().catch(() => null) as WorkersResponse | null;
  throw workersError(response.status, body);
}
