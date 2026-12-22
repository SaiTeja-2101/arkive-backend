import { env } from "../env.js";

const COOLDOWN_MS = 15 * 60_000;
const lastAlert = new Map<string, number>();

export async function reportAlert(
  event: string,
  details: Record<string, string | number>,
): Promise<void> {
  const now = Date.now();
  if ((lastAlert.get(event) ?? 0) > now) return;
  lastAlert.set(event, now + COOLDOWN_MS);

  const payload = { service: "arkive-backend", event, at: new Date(now).toISOString(), details };
  console.warn(JSON.stringify(payload));

  if (!env.OPS_ALERT_WEBHOOK_URL) return;
  try {
    const response = await fetch(env.OPS_ALERT_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      redirect: "error",
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5_000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error("Alert delivery rejected");
  } catch {
    // Log the event locally and allow a recurring condition to retry delivery.
    lastAlert.set(event, Date.now() + 60_000);
    console.error(JSON.stringify({ event: "ops_webhook_delivery_failed", alert: event }));
  }
}
