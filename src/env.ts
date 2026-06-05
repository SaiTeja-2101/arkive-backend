import "dotenv/config";
import { z } from "zod";
import ffmpegStatic from "ffmpeg-static";

const schema = z.object({
  PORT: z.coerce.number().default(4000),
  CORS_ORIGIN: z.string().default("http://localhost:3000"),
  // Public base URL of the frontend, used to build share links
  // (`${PUBLIC_APP_URL}/share/:token`). Falls back to CORS_ORIGIN in code.
  PUBLIC_APP_URL: z.string().url().optional(),
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
  DATABASE_URL: z.string().min(1),
  GEMINI_API_KEY: z.string().min(1),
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
  // OpenRouter key for Voxtral speech-to-text. Optional: when absent, audio/video
  // uploads still succeed but produce no transcript (and so aren't searchable).
  // transcribe() throws a clear error if a media file is processed without it.
  OPENROUTER_API_KEY: z.string().min(1).optional(),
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
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid environment:\n", parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
