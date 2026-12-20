import { streamWorkersAI } from "./workers-ai.js";

export type ChatTurn = {
  role: "user" | "assistant";
  content: string;
};

type StreamChatOptions = {
  systemInstruction: string;
  turns: ChatTurn[];
  signal: AbortSignal;
};

type CompletionChunk = {
  choices?: { delta?: { content?: string }; finish_reason?: string }[];
  error?: unknown;
};

export async function* streamChat({ systemInstruction, turns, signal }: StreamChatOptions): AsyncGenerator<string> {
  const body = await streamWorkersAI({
    messages: [{ role: "system", content: systemInstruction }, ...turns],
    temperature: 0.3,
    max_completion_tokens: 800,
    chat_template_kwargs: { enable_thinking: false },
  }, AbortSignal.any([signal, AbortSignal.timeout(45_000)]));
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finished = false;
  let streamedText = false;

  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() + "\n" : decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        if (payload === "[DONE]") {
          finished = true;
          break;
        }
        const chunk = JSON.parse(payload) as CompletionChunk;
        if (chunk.error) throw new Error("Workers AI interrupted the response");
        const choice = chunk.choices?.[0];
        if (choice?.finish_reason) finished = true;
        if (choice?.delta?.content) {
          streamedText ||= Boolean(choice.delta.content.trim());
          yield choice.delta.content;
        }
      }
      if (done || finished) break;
    }
    if (!finished || !streamedText) throw new Error("Workers AI returned an incomplete answer");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
