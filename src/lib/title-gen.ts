import { oneShotText } from "./gemini-text.js";

/* -------------------------------------------------------------------------- */
/* Title generation — one-shot Gemini call after a chat's first answer lands. */
/*                                                                             */
/* Why a separate model call instead of asking the answer model to also emit  */
/* a title? Streaming + token budgeting is simpler if the answer stream is    */
/* "answer only". The title call is tiny (≤32 output tokens, no thinking) so  */
/* the latency cost is negligible and it runs in the background anyway.       */
/* -------------------------------------------------------------------------- */

const PROMPT_PREFIX = `Write a short 3-to-5-word title naming the TOPIC or GOAL of the user's request below — what they're trying to find or do. Title the user's intent, NOT whether it succeeded. Use plain Title Case. Never produce negative/error phrases like "Not Found", "No Results", "Error", or "Unavailable". No quotation marks, no trailing punctuation. Output the title only.

`;

/** Title Case the first few words of a string — a sane question-based fallback. */
function titleFromQuestion(question: string): string {
  const words = question
    .trim()
    .replace(/[\r\n]+/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 6);
  if (words.length === 0) return "New chat";
  return words
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ")
    .slice(0, 60);
}

// Reject model titles that describe failure rather than the topic — a refusal
// answer used to leak titles like "Photo Not Found".
const BAD_TITLE = /\b(not found|no results?|couldn'?t find|unavailable|error|n\/a|none)\b/i;

/**
 * Returns a short title for the conversation, derived from the user's question
 * (the answer can be a refusal, which must not poison the title). Falls back to
 * a Title-Cased slice of the question on any failure — never throws.
 */
export async function generateTitle(
  question: string,
  _answerPreview: string,
): Promise<string> {
  const fallback = titleFromQuestion(question);

  const prompt = PROMPT_PREFIX + `User request: ${question.slice(0, 400)}`;

  try {
    const raw = await oneShotText(prompt, {
      temperature: 0.3,
      maxOutputTokens: 24,
    });
    const cleaned = raw
      .replace(/^["'`]+|["'`]+$/g, "")
      .replace(/[\r\n]+/g, " ")
      .replace(/\s+/g, " ")
      .replace(/[.,!?:;]+$/g, "")
      .trim()
      .slice(0, 60);

    if (!cleaned || BAD_TITLE.test(cleaned)) return fallback;
    return cleaned;
  } catch {
    return fallback;
  }
}
