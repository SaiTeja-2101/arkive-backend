import { Router } from "express";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { chats, chatMessages, fileObjects, type SourceRef } from "../db/schema.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { ah } from "../lib/asyncHandler.js";
import { streamChat, type ChatTurn } from "../lib/llm.js";
import {
  SYSTEM_INSTRUCTION,
  retrieveChunks,
  groupHitsBySource,
  buildContextMessage,
} from "../lib/rag.js";
import { titleFromQuestion } from "../lib/title-gen.js";
import { answerFromFile, fileChatCondition, fileChatStatus, getChatFile } from "../lib/file-chat.js";
import { WorkersAIError } from "../lib/workers-ai.js";

export const chatsRouter = Router();
chatsRouter.use(ah(requireAuth));

/* -------------------------------------------------------------------------- */
/* Chat CRUD                                                                   */
/* -------------------------------------------------------------------------- */

const newChatSchema = z.object({ fileId: z.string().uuid().optional() }).optional();

chatsRouter.post(
  "/",
  ah(async (req, res) => {
    const u = req.user!;
    const input = newChatSchema.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: "invalid_input" });
    const fileId = input.data?.fileId;
    const file = fileId ? await getChatFile(u.id, fileId) : undefined;
    if (fileId && !file) return res.status(404).json({ error: "file_unavailable" });
    const [row] = await db
      .insert(chats)
      .values({
        userId: u.id,
        sourceFileId: fileId,
        ...(file ? { title: Array.from(file.name).slice(0, 120).join("") } : {}),
      })
      .returning({
        id: chats.id,
        title: chats.title,
        sourceFileId: chats.sourceFileId,
        createdAt: chats.createdAt,
        lastMessageAt: chats.lastMessageAt,
      });
    return res.json(row);
  }),
);

chatsRouter.get(
  "/",
  ah(async (req, res) => {
    const u = req.user!;
    // Include `preview` — the first user message in the chat, truncated to
    // ~140 chars — so the history pane can show a one-line snippet under each
    // title (useful especially for un-titled "New chat" rows mid-title-gen).
    const rows = await db.execute(sql`
      SELECT
        c.id,
        c.title,
        c.created_at      AS "createdAt",
        c.last_message_at AS "lastMessageAt",
        COALESCE((
          SELECT count(*) FROM chat_messages m WHERE m.chat_id = c.id
        ), 0)::int        AS "messageCount",
        (
          SELECT substring(m.content from 1 for 140)
          FROM chat_messages m
          WHERE m.chat_id = c.id AND m.role = 'user'
          ORDER BY m.created_at ASC
          LIMIT 1
        )                 AS "preview"
      FROM chats c
      WHERE c.user_id = ${u.id}
      ORDER BY c.last_message_at DESC
    `);
    return res.json({ chats: rows });
  }),
);

const idParam = z.object({ id: z.string().uuid() });

chatsRouter.get(
  "/:id",
  ah(async (req, res) => {
    const u = req.user!;
    const { id } = idParam.parse(req.params);

    const [chat] = await db
      .select()
      .from(chats)
      .where(and(eq(chats.id, id), eq(chats.userId, u.id)))
      .limit(1);
    if (!chat) return res.status(404).json({ error: "not_found" });

    const source = chat.sourceFileId ? await getChatFile(u.id, chat.sourceFileId) : undefined;
    const messages = await db
      .select()
      .from(chatMessages)
      .where(eq(chatMessages.chatId, id))
      .orderBy(asc(chatMessages.createdAt));

    return res.json({
      chat: {
        id: chat.id,
        title: chat.title,
        createdAt: chat.createdAt,
        lastMessageAt: chat.lastMessageAt,
        scope: chat.sourceFileId ? {
          fileId: chat.sourceFileId,
          name: source?.name ?? null,
          status: fileChatStatus(source),
        } : null,
      },
      messages: messages.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        sources: m.sources ?? null,
        createdAt: m.createdAt,
      })),
    });
  }),
);

const renameSchema = z.object({ title: z.string().min(1).max(120) });

chatsRouter.patch(
  "/:id",
  ah(async (req, res) => {
    const u = req.user!;
    const { id } = idParam.parse(req.params);
    const { title } = renameSchema.parse(req.body);

    const [updated] = await db
      .update(chats)
      .set({ title, updatedAt: new Date() })
      .where(and(eq(chats.id, id), eq(chats.userId, u.id)))
      .returning({ id: chats.id, title: chats.title });
    if (!updated) return res.status(404).json({ error: "not_found" });

    return res.json(updated);
  }),
);

chatsRouter.delete(
  "/:id",
  ah(async (req, res) => {
    const u = req.user!;
    const { id } = idParam.parse(req.params);
    const deleted = await db
      .delete(chats)
      .where(and(eq(chats.id, id), eq(chats.userId, u.id)))
      .returning({ id: chats.id });
    if (deleted.length === 0)
      return res.status(404).json({ error: "not_found" });
    return res.json({ ok: true });
  }),
);

/* -------------------------------------------------------------------------- */
/* POST /:id/messages — streaming RAG                                          */
/*                                                                             */
/* Order of operations:                                                        */
/*   1. Verify ownership                                                       */
/*   2. Persist the user message (so it survives a dropped stream)             */
/*   3. Load the last 10 turns for conversational context                      */
/*   4. Retrieve top-K chunks for THIS turn, group, emit `sources` event       */
/*   5. Stream answer deltas                                                   */
/*   6. Persist the assistant message + bump last_message_at                   */
/*   7. Name an untitled chat from its question                                 */
/* -------------------------------------------------------------------------- */

const sendSchema = z.object({
  content: z.string().min(1).max(2000),
  topK: z.number().int().min(1).max(20).optional().default(8),
});

const MAX_PRIOR_TURNS = 10;

function writeEvent(res: import("express").Response, payload: unknown) {
  res.write(JSON.stringify(payload) + "\n");
}

async function sendFileMessage(
  res: import("express").Response,
  chat: typeof chats.$inferSelect & { sourceFileId: string },
  question: string,
  topK: number,
) {
  const file = await getChatFile(chat.userId, chat.sourceFileId);
  const status = fileChatStatus(file);
  if (!file || status !== "ready") {
    return res.status(status === "file_unavailable" ? 404 : 409).json({ error: status });
  }

  const start = new Date();
  const recent = await db
    .select({ role: chatMessages.role, content: chatMessages.content })
    .from(chatMessages)
    .where(eq(chatMessages.chatId, chat.id))
    .orderBy(desc(chatMessages.createdAt))
    .limit(4);

  let reply: Awaited<ReturnType<typeof answerFromFile>>;
  try {
    reply = await answerFromFile(chat.userId, file, question, recent.reverse(), topK);
  } catch (error) {
    if (error instanceof WorkersAIError && error.code === 3036) {
      return res.status(429).json({ error: "ai_daily_limit" });
    }
    console.warn("[chats] file answer unavailable", error instanceof Error ? error.name : "Error");
    return res.status(503).json({ error: "ai_unavailable" });
  }
  if (res.destroyed) return;

  const result = await db.transaction(async (tx) => {
    const [current] = await tx.select({ lastMessageAt: chats.lastMessageAt }).from(chats)
      .where(and(eq(chats.id, chat.id), eq(chats.userId, chat.userId)))
      .for("update");
    if (!current) return "not_found";
    if (current.lastMessageAt.getTime() !== chat.lastMessageAt.getTime()) return "chat_changed";
    const [activeFile] = await tx.select({ id: fileObjects.id }).from(fileObjects)
      .where(and(fileChatCondition(chat.userId, file.id), eq(fileObjects.status, "ready"),
        sql`${fileObjects.extractedText} = ${file.extractedText}`))
      .for("share");
    if (!activeFile) return "file_changed";

    const askedAt = new Date(Math.max(start.getTime(), current.lastMessageAt.getTime() + 1));
    const answeredAt = new Date(Math.max(Date.now(), askedAt.getTime() + 1));
    await tx.insert(chatMessages).values([
      { chatId: chat.id, role: "user", content: question, createdAt: askedAt },
      { chatId: chat.id, role: "assistant", content: reply.answer, sources: reply.sources, createdAt: answeredAt },
    ]);
    await tx.update(chats).set({ lastMessageAt: answeredAt, updatedAt: answeredAt }).where(eq(chats.id, chat.id));
    return "saved";
  });
  if (result !== "saved") return res.status(result === "not_found" ? 404 : 409).json({ error: result });

  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  writeEvent(res, { type: "sources", sources: reply.sources });
  writeEvent(res, { type: "delta", text: reply.answer });
  writeEvent(res, { type: "done" });
  res.end();
}

chatsRouter.post(
  "/:id/messages",
  rateLimit("atlas"),
  ah(async (req, res) => {
    const u = req.user!;
    const { id: chatId } = idParam.parse(req.params);
    const parsed = sendSchema.safeParse(req.body);
    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: "invalid_input", details: parsed.error.flatten() });
    }
    const { content: question, topK } = parsed.data;

    const [chat] = await db
      .select()
      .from(chats)
      .where(and(eq(chats.id, chatId), eq(chats.userId, u.id)))
      .limit(1);
    if (!chat) return res.status(404).json({ error: "not_found" });
    if (chat.sourceFileId) return sendFileMessage(res, { ...chat, sourceFileId: chat.sourceFileId }, question, topK);

    // Begin NDJSON response.
    res.status(200);
    res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();
    const abort = new AbortController();
    const onClose = () => abort.abort();
    res.once("close", onClose);

    try {
      const recent = await db
        .select({ role: chatMessages.role, content: chatMessages.content })
        .from(chatMessages)
        .where(eq(chatMessages.chatId, chatId))
        .orderBy(desc(chatMessages.createdAt))
        .limit(MAX_PRIOR_TURNS + 1);

      // A retry can reuse a question previously saved before a provider error.
      const retry = recent[0]?.role === "user" && recent[0].content === question;
      if (!retry) await db.insert(chatMessages).values({ chatId, role: "user", content: question });
      const start = retry ? 1 : 0;
      const priorTurns: ChatTurn[] = recent.slice(start, start + MAX_PRIOR_TURNS).reverse();

      const hits = await retrieveChunks(u.id, question, topK);
      const { sources, orderedChunks } = groupHitsBySource(hits);
      writeEvent(res, { type: "sources", sources });

      let assistantText = "";
      if (hits.length === 0) {
        assistantText = "I couldn't find anything in your files about that.";
        writeEvent(res, { type: "delta", text: assistantText });
      } else {
        const userTurn: ChatTurn = { role: "user", content: buildContextMessage(orderedChunks, question) };
        for await (const delta of streamChat({
          systemInstruction: SYSTEM_INSTRUCTION,
          turns: [...priorTurns, userTurn],
          signal: abort.signal,
        })) {
          assistantText += delta;
          writeEvent(res, { type: "delta", text: delta });
        }
      }

      await db.transaction(async (tx) => {
        await tx.insert(chatMessages).values({ chatId, role: "assistant", content: assistantText, sources });
        const now = new Date();
        await tx.update(chats).set({
          title: sql`case when ${chats.title} = 'New chat' then ${titleFromQuestion(question)} else ${chats.title} end`,
          lastMessageAt: now,
          updatedAt: now,
        }).where(eq(chats.id, chatId));
      });
      writeEvent(res, { type: "done" });
      res.end();
    } catch (error) {
      if (res.destroyed) return;
      const quotaReached = error instanceof WorkersAIError && error.code === 3036;
      if (!quotaReached) console.warn("[chats] library answer unavailable", error instanceof Error ? error.name : "Error");
      writeEvent(res, {
        type: "error",
        message: quotaReached ? "Today’s AI allowance is used up. Try again after the daily reset."
          : "Atlas is temporarily unavailable. Try your question again in a moment.",
      });
      res.end();
    } finally {
      res.off("close", onClose);
    }
  }),
);
