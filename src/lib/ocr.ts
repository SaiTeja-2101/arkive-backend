import { oneShotVision } from "./gemini-text.js";

/* -------------------------------------------------------------------------- */
/* Document OCR fallback (Phase 18).                                            */
/*                                                                             */
/* When pdf-parse can't pull any text out of a PDF (it's scanned / image-only) */
/* we hand the raw bytes to Gemini, which reads `application/pdf` (and images)  */
/* natively and OCRs the pages. The returned plain text then flows through the  */
/* normal embed → categorize → search pipeline, so a scanned document becomes   */
/* just as searchable as a born-digital one.                                   */
/* -------------------------------------------------------------------------- */

// Gemini inline_data has a ~20 MB request ceiling; base64 inflates ~33%, so cap
// the source bytes a bit under that. Larger scans would need the Files API.
const MAX_OCR_BYTES = 14 * 1024 * 1024;

const OCR_PROMPT = `Extract ALL text from this document verbatim. OCR any scanned
or image-only pages. Preserve the reading order and meaningful line breaks. Do
NOT summarise, describe, translate, or add any commentary — output only the text
exactly as it appears. If there is genuinely no text, output nothing.`;

/**
 * OCR a document with Gemini. Returns the extracted text (possibly empty).
 * Returns "" (never throws to the caller's happy path) when the file is too
 * large to inline; throws only on a hard Gemini failure so the worker can retry.
 */
export async function ocrDocument(buf: Buffer, mime: string): Promise<string> {
  if (buf.length > MAX_OCR_BYTES) {
    console.warn(
      `[ocr] file too large to OCR inline (${buf.length} bytes) — skipping`,
    );
    return "";
  }
  const text = await oneShotVision(
    OCR_PROMPT,
    { mimeType: mime, base64: buf.toString("base64") },
    { temperature: 0, maxOutputTokens: 4096 },
  );
  return text.trim();
}
