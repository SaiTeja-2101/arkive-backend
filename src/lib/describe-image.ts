import { oneShotVision } from "./gemini-text.js";

/* -------------------------------------------------------------------------- */
/* Image understanding (Phase 11.5).                                            */
/*                                                                             */
/* Turns an uploaded image into indexable text via Gemini Vision: first a       */
/* verbatim transcription of any visible text (so screenshots of resumes /      */
/* receipts / docs stay searchable and auto-categorise correctly), then a short */
/* description of the visual content. The result becomes the file's             */
/* `extracted_text` and flows through the same embed → categorize → search       */
/* pipeline as any other document.                                             */
/* -------------------------------------------------------------------------- */

const PROMPT = `You are indexing an image for a personal file-search product.
Produce plain text that makes this image findable later. In order:

1. Transcribe ALL text visible in the image exactly as written — headings, body
   text, labels, UI text, numbers, dates. Preserve meaningful line breaks. If
   there is no text, skip this part.
2. Then add a short factual description (1-3 sentences) of what the image shows:
   the kind of image (photo, screenshot, diagram, chart, scan), the main
   subjects/objects, and any notable details.

Output only the transcription and description as plain text — no headings like
"Transcription:" or "Description:", no markdown, no commentary.`;

export async function describeImage(buf: Buffer, mime: string): Promise<string> {
  const text = await oneShotVision(
    PROMPT,
    { mimeType: mime, base64: buf.toString("base64") },
    { temperature: 0.2, maxOutputTokens: 600 },
  );
  return text.trim();
}
