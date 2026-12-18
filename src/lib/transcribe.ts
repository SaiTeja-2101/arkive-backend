import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { env } from "../env.js";
import { assertWorkersAIQuota, runWorkersAI, WORKERS_TRANSCRIPTION_MODEL, workersAIConfigured } from "./workers-ai.js";

export const transcriptionConfigured = workersAIConfigured || Boolean(env.OPENROUTER_API_KEY);

/* -------------------------------------------------------------------------- */
/* Media transcription — ffmpeg → Workers AI or existing OpenRouter config.    */
/*                                                                             */
/* Pipeline:                                                                    */
/*   1. Write the uploaded media buffer to a temp file (mp4 needs a seekable   */
/*      input — piping via stdin breaks moov-atom seeking).                    */
/*   2. ffmpeg normalises ANY audio/video into 16 kHz mono mp3, split into     */
/*      fixed-length segments in a single pass (segment muxer). Segmenting      */
/*      keeps each request small regardless of total length — no ffprobe and    */
/*      no giant single payload for the provider.                               */
/*   3. Each MP3 segment is sent in order and the transcript is joined.          */
/*                                                                             */
/* Throws on any hard failure so the extract worker can mark the file failed   */
/* and pg-boss can retry. Callers sanitise the returned text.                  */
/* -------------------------------------------------------------------------- */

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

// 8 minutes of 16 kHz mono mp3 @ 48 kbps ≈ ~2.9 MB → ~3.8 MB base64, comfortably
// under OpenRouter's per-request limits while keeping the segment count low.
const OPENROUTER_SEGMENT_SECONDS = 480;
const WORKERS_SEGMENT_SECONDS = 60;
const whisperResponse = z.object({ text: z.string() });
const AUDIO_BITRATE = "48k";

// Per-segment request timeout. Voxtral is fast, but allow generous headroom.
const REQUEST_TIMEOUT_MS = 120_000;

const TRANSCRIBE_INSTRUCTION =
  "Transcribe the following audio verbatim. Output only the spoken words as " +
  "plain text, with natural punctuation. Do not add commentary, timestamps, " +
  "speaker labels, or quotation marks. If there is no intelligible speech, " +
  "output nothing.";

/** Best-effort file extension from a mime type, for the ffmpeg input temp file. */
function extForMime(mime: string): string {
  const sub = mime.split("/")[1] ?? "";
  const cleaned = sub.split(";")[0].replace(/[^a-z0-9]/gi, "");
  return cleaned || "bin";
}

/* -------------------------------------------------------------------------- */
/* Run ffmpeg, writing 16 kHz mono mp3 segments into `outDir`.                  */
/* -------------------------------------------------------------------------- */
async function segmentToMp3(inputPath: string, outDir: string): Promise<void> {
  const args = [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    inputPath,
    "-vn", // drop any video stream
    "-ac",
    "1", // mono
    "-ar",
    "16000", // 16 kHz
    "-b:a",
    AUDIO_BITRATE,
    "-f",
    "segment",
    "-segment_time",
    String(workersAIConfigured ? WORKERS_SEGMENT_SECONDS : OPENROUTER_SEGMENT_SECONDS),
    join(outDir, "seg_%04d.mp3"),
  ];

  await new Promise<void>((resolve, reject) => {
    const proc = spawn(env.FFMPEG_PATH, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    proc.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    proc.on("error", (err) => {
      reject(
        new Error(
          `[transcribe] failed to spawn ffmpeg ('${env.FFMPEG_PATH}') — is it installed and on PATH? ${err.message}`,
        ),
      );
    });
    proc.on("close", (code) => {
      if (code === 0 || /does not contain any stream/i.test(stderr)) resolve();
      else reject(new Error(`[transcribe] ffmpeg exited ${code}: ${stderr.trim()}`));
    });
  });
}

/* -------------------------------------------------------------------------- */
/* Send one mp3 segment to Voxtral and return its transcript text.             */
/* -------------------------------------------------------------------------- */
async function transcribeSegment(mp3: Buffer): Promise<string> {
  if (workersAIConfigured) {
    const result = await runWorkersAI(WORKERS_TRANSCRIPTION_MODEL, {
      audio: mp3.toString("base64"),
      task: "transcribe",
      vad_filter: true,
      condition_on_previous_text: false,
    }, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
    const parsed = whisperResponse.safeParse(result);
    if (!parsed.success) throw new Error("[workers-ai] invalid Whisper transcript response");
    return parsed.data.text.trim();
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: env.OPENROUTER_TRANSCRIBE_MODEL,
        temperature: 0,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: TRANSCRIBE_INSTRUCTION },
              {
                type: "input_audio",
                input_audio: { data: mp3.toString("base64"), format: "mp3" },
              },
            ],
          },
        ],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `[transcribe] OpenRouter ${res.status} ${body.slice(0, 400)}`.trim(),
      );
    }

    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return json.choices?.[0]?.message?.content?.trim() ?? "";
  } finally {
    clearTimeout(timer);
  }
}

/* -------------------------------------------------------------------------- */
/* Public entry — transcribe an audio/video buffer into plain text.            */
/* -------------------------------------------------------------------------- */
export async function transcribe(buf: Buffer, mime: string): Promise<string> {
  if (!transcriptionConfigured) throw new Error("[transcribe] no provider configured");
  if (workersAIConfigured) assertWorkersAIQuota();

  const workDir = await mkdtemp(join(tmpdir(), "arkive-tx-"));
  const inputPath = join(workDir, `input.${extForMime(mime)}`);

  try {
    await writeFile(inputPath, buf);
    await segmentToMp3(inputPath, workDir);

    const segments = (await readdir(workDir))
      .filter((f) => f.startsWith("seg_") && f.endsWith(".mp3"))
      .sort();

    if (segments.length === 0) {
      // ffmpeg produced no audio (e.g. a silent/video-only file). Not an error.
      return "";
    }

    const parts: string[] = [];
    for (const seg of segments) {
      const mp3 = await readFile(join(workDir, seg));
      if (mp3.length === 0) continue;
      const text = await transcribeSegment(mp3);
      if (text) parts.push(text);
    }

    return parts.join("\n\n").trim();
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
