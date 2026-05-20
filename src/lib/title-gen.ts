import { env } from "../env.js";

/* -------------------------------------------------------------------------- */
/* Title generation — one-shot Gemini call after a chat's first answer lands. */
/*                                                                             */
/* Why a separate model call instead of asking the answer model to also emit  */
/* a title? Streaming + token budgeting is simpler if the answer stream is    */
/* "answer only". The title call is tiny (≤32 output tokens, no thinking) so  */
/* the latency cost is negligible and it runs in the background anyway.       */
/* -------------------------------------------------------------------------- */

const MODEL = "models/gemini-2.5-flash";
const BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

const PROMPT_PREFIX = `Generate a short title (3 to 5 words) summarising the topic of this conversation. Use plain title-case English. Do not use quotation marks or trailing punctuation. Output the title only.

`;

/**
 * Returns a short title for the conversation. Falls back to a truncation of
 * the original question on any failure — never throws to the caller.
 */
export async function generateTitle(
  question: string,
  answerPreview: string,
): Promise<string> {
  const safeFallback = question.trim().slice(0, 40) || "New chat";

  const prompt =
    PROMPT_PREFIX +
    `Question: ${question.slice(0, 400)}\n` +
    `Answer (first 200 chars): ${answerPreview.slice(0, 200)}`;

  try {
    const res = await fetch(`${BASE_URL}/${MODEL}:generateContent`, {
      method: "POST",
      headers: {
        "x-goog-api-key": env.GEMINI_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.4,
          maxOutputTokens: 32,
          thinkingConfig: { thinkingBudget: 0 },
        },
      }),
    });

    if (!res.ok) return safeFallback;

    const body = (await res.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
      }>;
    };

    const raw = body.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
    const cleaned = raw
      .replace(/^["'`]+|["'`]+$/g, "")
      .replace(/[\r\n]+/g, " ")
      .replace(/\s+/g, " ")
      .replace(/[.,!?:;]+$/g, "")
      .trim()
      .slice(0, 60);

    return cleaned || safeFallback;
  } catch {
    return safeFallback;
  }
}
