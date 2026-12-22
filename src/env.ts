import "dotenv/config";
import { z } from "zod";
import ffmpegStatic from "ffmpeg-static";

const optionalApiKey = z.string().trim().transform((value) => value || undefined).optional();

const schema = z.object({
  OPS_ALERT_WEBHOOK_URL: z.string().trim().refine((value) => {
    if (!value) return true;
    try {
      const url = new URL(value);
      return url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1");
    } catch {
      return false;
    }
  }, "Expected an HTTPS webhook URL").optional(),
  PORT: z.coerce.number().default(4000),
  CORS_ORIGIN: z.string().default("http://localhost:3000"),
  // Public base URL of the frontend, used to build share links
  // (`${PUBLIC_APP_URL}/share/:token`). Falls back to CORS_ORIGIN in code.
  PUBLIC_APP_URL: z.string().url().optional(),
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
  DATABASE_URL: z.string().min(1),
  WORKER_API_TOKEN: optionalApiKey,
  ACCOUNT_ID: optionalApiKey.refine((value) => !value || /^[a-f0-9]{32}$/i.test(value), {
    message: "Expected a 32-character Cloudflare Account ID",
  }),
  GEMINI_API_KEY: optionalApiKey,
  // Text model for categorisation, titles, and chat/RAG. gemini-2.5-flash has
  // a tiny free-tier *daily* cap (20 req/day); flash-lite's free daily limit
  // is far higher, so it's the sensible default for a free-tier project.
  // Override to "models/gemini-2.5-flash" on a paid plan if you want.
  GEMINI_MODEL: z.string().min(1).default("models/gemini-2.5-flash-lite"),
  STORAGE_BUCKET: z.string().min(1).default("files"),
  // Cosine similarity threshold for the Phase 7 near-duplicate detector.
  // 0.92 is a reasonable balance: catches edited/rewritten versions of the
  // same content while keeping false positives ("two essays on AI") rare.
  DEDUP_SIMILARITY_THRESHOLD: z.coerce.number().min(0).max(1).default(0.92),
  // Minimum spacing (ms) between background Gemini generateContent calls
  // (categorisation, titles). The free tier allows only 5 requests/min for
  // gemini-2.5-flash, so 12.5s ≈ 4.8/min keeps us safely under the quota.
  // Raise this if you see 429s; lower it (or set to 0) on a paid plan.
  GEMINI_GENERATE_MIN_INTERVAL_MS: z.coerce.number().min(0).default(12500),
  // --- Media transcription (Phase 11) ---
  // Legacy transcription provider when Workers AI is unconfigured.
  OPENROUTER_API_KEY: optionalApiKey,
  // OpenRouter model slug for transcription. Voxtral Small 24B is the audio
  // model OpenRouter carries (Mini isn't listed there). Override from
  // openrouter.ai/models if you want a different audio-capable model.
  OPENROUTER_TRANSCRIBE_MODEL: z
    .string()
    .min(1)
    .default("mistralai/voxtral-small-24b-2507"),
  // ffmpeg binary. Defaults to the bundled `ffmpeg-static` binary so it works on
  // hosts without a system ffmpeg (e.g. Render's native Node runtime); falls back
  // to PATH if ffmpeg-static is somehow unavailable. Override to a system path if
  // you prefer your own build.
  FFMPEG_PATH: z.string().min(1).default(ffmpegStatic ?? "ffmpeg"),
}).refine((config) => Boolean(config.WORKER_API_TOKEN) === Boolean(config.ACCOUNT_ID), {
  path: ["WORKER_API_TOKEN"],
  message: "Set WORKER_API_TOKEN and ACCOUNT_ID together for Workers AI",
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid environment:\n", parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
