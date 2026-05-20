/* -------------------------------------------------------------------------- */
/* Chunking — split extracted_text into sentence-aware ~500-token slices.      */
/*                                                                             */
/* We chunk by characters (~4 chars/token in English) instead of pulling in    */
/* a tokenizer dependency. That's a small approximation cost in exchange for   */
/* zero install footprint. Bounds:                                             */
/*   - MAX_CHARS  ≈ 500 tokens  — Gemini text-embedding-004 is comfortable     */
/*                                here and chunks stay context-rich            */
/*   - OVERLAP    ≈ 50 tokens   — preserves continuity across chunk boundaries */
/*                                so an answer split mid-paragraph is still    */
/*                                retrievable                                  */
/*   - MIN_CHARS              — anything tiny goes as a single chunk           */
/* -------------------------------------------------------------------------- */

const MAX_CHARS = 2000;
const OVERLAP_CHARS = 200;
const MIN_CHARS = 80;

/**
 * Split text into sentence-ish fragments. Catches `.`, `!`, `?` followed by
 * whitespace, with a fallback to the whole input if no terminator is found.
 */
function splitSentences(text: string): string[] {
  const parts = text.match(/[^.!?]+[.!?]+(?:\s+|$)|[^.!?]+$/g);
  return parts ?? [text];
}

export function chunkText(input: string): string[] {
  const normalized = input.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return [];
  if (normalized.length <= MAX_CHARS) return [normalized];

  const sentences = splitSentences(normalized);
  const chunks: string[] = [];
  let current = "";

  for (const sentence of sentences) {
    // A single huge sentence (e.g. a CSV row with no punctuation) — slice it.
    if (sentence.length > MAX_CHARS) {
      if (current.trim().length >= MIN_CHARS) chunks.push(current.trim());
      current = "";
      for (let i = 0; i < sentence.length; i += MAX_CHARS - OVERLAP_CHARS) {
        chunks.push(sentence.slice(i, i + MAX_CHARS));
      }
      continue;
    }

    if ((current + sentence).length <= MAX_CHARS) {
      current += sentence;
      continue;
    }

    // Flush — and seed the next chunk with the tail of this one (overlap).
    chunks.push(current.trim());
    const tail = current.slice(-OVERLAP_CHARS);
    current = tail + sentence;
  }

  if (current.trim().length >= MIN_CHARS) chunks.push(current.trim());
  return chunks;
}

/**
 * Rough token estimate for tracking storage / Gemini cost.
 * English: ~4 chars per token. Good enough for stats and rate-limit budgets.
 */
export function approximateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
