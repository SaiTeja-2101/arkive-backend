import { env } from "../env.js";
import { checkGeminiBilling, requireGeminiKey } from "./gemini-availability.js";

/* -------------------------------------------------------------------------- */
/* Gemini 2.5 Flash — chat generation with streaming                           */
/*                                                                             */
/* We use Gemini's `:streamGenerateContent?alt=sse` endpoint which sends back  */
/* an SSE stream. Each SSE event carries one JSON candidate delta. We parse    */
/* those, pull `candidates[0].content.parts[0].text`, and yield it.            */
/*                                                                             */
/* Switching to a different model later is a one-line change at the top.       */
/* -------------------------------------------------------------------------- */

const MODEL = env.GEMINI_MODEL;
const BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

export type ChatTurn = {
  role: "user" | "model";
  content: string;
};

type StreamChatOptions = {
  systemInstruction: string;
  turns: ChatTurn[];
  temperature?: number;
  maxOutputTokens?: number;
};

type GeminiStreamChunk = {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }> };
    finishReason?: string;
  }>;
  error?: { code: number; message: string };
};

/**
 * Yields text deltas as Gemini streams them back.
 * Consumer pattern:
 *
 *   for await (const delta of streamChat({...})) {
 *     writeToClient(delta);
 *   }
 */
export async function* streamChat({
  systemInstruction,
  turns,
  temperature = 0.3,
  maxOutputTokens = 800,
}: StreamChatOptions): AsyncGenerator<string, void, unknown> {
  const key = requireGeminiKey();

  const res = await fetch(
    `${BASE_URL}/${MODEL}:streamGenerateContent?alt=sse`,
    {
      method: "POST",
      headers: {
        "x-goog-api-key": key,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: systemInstruction }],
        },
        contents: turns.map((t) => ({
          role: t.role,
          parts: [{ text: t.content }],
        })),
        generationConfig: {
          temperature,
          maxOutputTokens,
          // Gemini 2.5-flash is a "thinking" model by default — it spends
          // output tokens on internal reasoning before answering. For RAG
          // (synthesise from <source> blocks) thinking is wasted budget and
          // adds latency. Disable it. Bump back up if Phase 5+ needs
          // multi-step reasoning over many chunks.
          thinkingConfig: { thinkingBudget: 0 },
        },
      }),
    },
  );

  checkGeminiBilling(res);
  if (!res.ok || !res.body) {
    const errBody = await res.text().catch(() => "");
    throw new Error(`[gemini] streamGenerateContent ${res.status} ${errBody}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    // Normalize CRLF → LF so the frame split works regardless of server style.
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");

    // SSE frames are separated by blank lines. A frame's data lines start with
    // "data: " — collect them, parse JSON, extract the text delta.
    let frameEnd = buffer.indexOf("\n\n");
    while (frameEnd !== -1) {
      const frame = buffer.slice(0, frameEnd);
      buffer = buffer.slice(frameEnd + 2);
      frameEnd = buffer.indexOf("\n\n");

      const dataLines = frame
        .split("\n")
        .filter((l) => l.startsWith("data: "))
        .map((l) => l.slice("data: ".length));
      if (dataLines.length === 0) continue;
      const payload = dataLines.join("");

      try {
        const chunk = JSON.parse(payload) as GeminiStreamChunk;
        if (chunk.error) {
          throw new Error(
            `[gemini] streaming error ${chunk.error.code}: ${chunk.error.message}`,
          );
        }
        const text = chunk.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text) yield text;
      } catch (err) {
        // Some frames are keepalives or non-JSON — ignore parse errors,
        // surface true API errors which throw above.
        if ((err as Error).message?.startsWith("[gemini]")) throw err;
      }
    }
  }
}
