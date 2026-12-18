import { env } from "../env.js";
import { checkGeminiBilling, requireGeminiKey } from "./gemini-availability.js";

/* -------------------------------------------------------------------------- */
/* Tiny non-streaming Gemini call.                                             */
/*                                                                             */
/* Used by code paths that just want a short text output (titles, slug        */
/* classification, etc.) without standing up the whole streaming generator.   */
/* Returns the raw text response (possibly empty); callers sanitise.          */
/* -------------------------------------------------------------------------- */

const DEFAULT_MODEL = env.GEMINI_MODEL;
const BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

export type OneShotOptions = {
  model?: string;
  temperature?: number;
  maxOutputTokens?: number;
  /** Set to a number > 0 to enable Gemini 2.5-flash internal reasoning tokens. Default 0. */
  thinkingBudget?: number;
};

const MAX_ATTEMPTS = 4;

/* -------------------------------------------------------------------------- */
/* Rate gate.                                                                  */
/*                                                                             */
/* The free tier allows only 5 generateContent requests/min for               */
/* gemini-2.5-flash. Background callers (categorise, titles) can easily        */
/* stampede past that — e.g. a backfill enqueues 20 jobs at once. We reserve   */
/* monotonically-increasing time slots so concurrent callers queue behind      */
/* each other and fire at most one request per GEMINI_GENERATE_MIN_INTERVAL_MS */
/* instead of bursting. A 429 pushes every queued slot out by the server's     */
/* suggested retryDelay so we don't keep hammering the exhausted quota.        */
/* -------------------------------------------------------------------------- */
let nextSlotAt = 0;

function reserveSlot(): Promise<void> {
  const now = Date.now();
  const startAt = Math.max(now, nextSlotAt);
  nextSlotAt = startAt + env.GEMINI_GENERATE_MIN_INTERVAL_MS;
  const wait = startAt - now;
  return wait > 0
    ? new Promise((r) => setTimeout(r, wait))
    : Promise.resolve();
}

/** Pull the server-suggested retry delay (in ms) out of a 429 body, if present. */
function parseRetryDelayMs(body: string): number | null {
  const m = body.match(/"retryDelay":\s*"(\d+(?:\.\d+)?)s"/);
  return m ? Math.ceil(parseFloat(m[1]) * 1000) : null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Make a single Gemini generateContent call and return the model's text reply.
 *
 * Calls are paced through a process-wide rate gate (see above) to respect the
 * free-tier quota. A 429 is retried inline up to MAX_ATTEMPTS times, waiting
 * the server-suggested retryDelay each time, so a transient rate-limit heals
 * itself instead of failing the caller. Any other HTTP error throws
 * immediately; the caller is expected to wrap with try/catch + fallback.
 */
export async function oneShotText(
  prompt: string,
  opts: OneShotOptions = {},
): Promise<string> {
  const model = opts.model ?? DEFAULT_MODEL;
  const requestBody = JSON.stringify({
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: opts.temperature ?? 0.4,
      maxOutputTokens: opts.maxOutputTokens ?? 64,
      thinkingConfig: { thinkingBudget: opts.thinkingBudget ?? 0 },
    },
  });
  return runGenerate(model, requestBody);
}

/**
 * Vision variant of {@link oneShotText}: sends a text prompt plus one inline
 * image and returns the model's text reply. Shares the same rate gate + retry
 * loop (via `runGenerate`) so image calls don't stampede the free-tier
 * generateContent quota alongside categorise/title calls.
 */
export async function oneShotVision(
  prompt: string,
  image: { mimeType: string; base64: string },
  opts: OneShotOptions = {},
): Promise<string> {
  const model = opts.model ?? DEFAULT_MODEL;
  const requestBody = JSON.stringify({
    contents: [
      {
        role: "user",
        parts: [
          { text: prompt },
          { inline_data: { mime_type: image.mimeType, data: image.base64 } },
        ],
      },
    ],
    generationConfig: {
      temperature: opts.temperature ?? 0.2,
      maxOutputTokens: opts.maxOutputTokens ?? 600,
      thinkingConfig: { thinkingBudget: opts.thinkingBudget ?? 0 },
    },
  });
  return runGenerate(model, requestBody);
}

/* -------------------------------------------------------------------------- */
/* Shared transport — rate gate + 429 retry for any generateContent body.      */
/* -------------------------------------------------------------------------- */
async function runGenerate(model: string, requestBody: string): Promise<string> {
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    requireGeminiKey();
    await reserveSlot();
    const key = requireGeminiKey();

    const res = await fetch(`${BASE_URL}/${model}:generateContent`, {
      method: "POST",
      signal: AbortSignal.timeout(25_000),
      headers: {
        "x-goog-api-key": key,
        "Content-Type": "application/json",
      },
      body: requestBody,
    });

    checkGeminiBilling(res);
    if (res.ok) {
      const body = (await res.json()) as {
        candidates?: Array<{
          content?: { parts?: Array<{ text?: string }> };
        }>;
      };
      return body.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
    }

    const text = await res.text().catch(() => "");

    // 429: respect the server's retryDelay, push the whole queue out, retry.
    if (res.status === 429 && attempt < MAX_ATTEMPTS) {
      const retryMs = Math.min(parseRetryDelayMs(text) ?? 30_000, 60_000);
      nextSlotAt = Math.max(nextSlotAt, Date.now() + retryMs);
      lastError = new Error(`[gemini] generateContent 429 (attempt ${attempt})`);
      await sleep(retryMs + 500);
      continue;
    }

    throw new Error(`[gemini] generateContent ${res.status} ${text}`.trim());
  }

  throw lastError ?? new Error("[gemini] generateContent: retries exhausted");
}
