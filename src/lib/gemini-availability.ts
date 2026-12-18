import { env } from "../env.js";

const BILLING_RETRY_MS = 5 * 60_000;
let billingRetryAt = 0;

export class GeminiBillingError extends Error {
  constructor() {
    super("AI features are temporarily unavailable because Gemini rejected the project’s billing.");
    this.name = "GeminiBillingError";
  }
}

export function canUseGemini(): boolean {
  return Boolean(env.GEMINI_API_KEY) && Date.now() >= billingRetryAt;
}

export function requireGeminiKey(): string {
  if (!env.GEMINI_API_KEY) throw new Error("Gemini is not configured");
  if (Date.now() < billingRetryAt) throw new GeminiBillingError();
  return env.GEMINI_API_KEY;
}

export function checkGeminiBilling(response: Response): void {
  if (response.status !== 402) return;
  void response.body?.cancel().catch(() => {});
  const now = Date.now();
  if (now >= billingRetryAt) {
    billingRetryAt = now + BILLING_RETRY_MS;
    console.warn("[gemini] HTTP 402. Pausing Gemini requests on this server for five minutes.");
  }
  throw new GeminiBillingError();
}
