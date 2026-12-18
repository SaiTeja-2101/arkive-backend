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
/* -------------------------------------------------------------------------- */

const MAX_CHARS = 2000;
const OVERLAP_CHARS = 200;

/**
 * Split text into sentence-ish fragments. Catches `.`, `!`, `?` followed by
 * whitespace, with a fallback to the whole input if no terminator is found.
 */
function splitSentences(text: string): string[] {
  return text.split(/(?<=[.!?])(?= )/u);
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
      const section = current + sentence;
      current = "";
      for (let start = 0; start < section.length; start += MAX_CHARS - OVERLAP_CHARS) {
        chunks.push(section.slice(start, start + MAX_CHARS).trim());
        if (start + MAX_CHARS >= section.length) break;
      }
      continue;
    }

    if ((current + sentence).length <= MAX_CHARS) {
      current += sentence;
      continue;
    }

    // Flush — and seed the next chunk with the tail of this one (overlap).
    chunks.push(current.trim());
    const overlap = Math.min(OVERLAP_CHARS, MAX_CHARS - sentence.length);
    current = current.slice(Math.max(0, current.length - overlap)) + sentence;
  }

  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

/**
 * Rough token estimate for tracking storage / Gemini cost.
 * English: ~4 chars per token. Good enough for stats and rate-limit budgets.
 */
export function approximateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
