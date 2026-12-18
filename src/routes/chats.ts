import { Router } from "express";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { chats, chatMessages, type SourceRef } from "../db/schema.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { ah } from "../lib/asyncHandler.js";
import { streamChat, type ChatTurn } from "../lib/llm.js";
import {
  SYSTEM_INSTRUCTION,
  retrieveChunks,
  groupHitsBySource,
  buildContextMessage,
} from "../lib/rag.js";
import { generateTitle } from "../lib/title-gen.js";
import { GeminiBillingError } from "../lib/gemini-availability.js";

export const chatsRouter = Router();
chatsRouter.use(ah(requireAuth));

/* -------------------------------------------------------------------------- */
/* Chat CRUD                                                                   */
/* -------------------------------------------------------------------------- */

const newChatSchema = z.object({}).optional();

chatsRouter.post(
  "/",
  ah(async (req, res) => {
    const u = req.user!;
    newChatSchema.parse(req.body);
    const [row] = await db
      .insert(chats)
      .values({ userId: u.id })
      .returning({
        id: chats.id,
        title: chats.title,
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
/*   7. If chat is still titled "New chat", generate one in the background     */
/* -------------------------------------------------------------------------- */

const sendSchema = z.object({
  content: z.string().min(1).max(2000),
  topK: z.number().int().min(1).max(20).optional().default(8),
});

const MAX_PRIOR_TURNS = 10;

function writeEvent(res: import("express").Response, payload: unknown) {
  res.write(JSON.stringify(payload) + "\n");
}

chatsRouter.post(
  "/:id/messages",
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

    // Persist the user turn up-front.
    await db.insert(chatMessages).values({
      chatId,
      role: "user",
      content: question,
    });

    // Begin NDJSON response.
    res.status(200);
    res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    try {
      // Load prior turns (excluding the just-inserted user message — we'll
      // add it ourselves as the last turn with context attached).
      const recent = await db
        .select()
        .from(chatMessages)
        .where(eq(chatMessages.chatId, chatId))
        .orderBy(desc(chatMessages.createdAt))
        .limit(MAX_PRIOR_TURNS + 1); // +1 to drop the row we just inserted

      const priorTurns: ChatTurn[] = recent
        .slice(1) // drop the freshly-inserted user message
        .reverse() // chronological
        .map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          content: m.content,
        }));

      // Retrieval for this turn.
      const hits = await retrieveChunks(u.id, question, topK);

      if (hits.length === 0) {
        const emptyAnswer = "I couldn't find anything in your files about that.";
        writeEvent(res, { type: "sources", sources: [] });
        writeEvent(res, { type: "delta", text: emptyAnswer });
        writeEvent(res, { type: "done" });
        res.end();

        await db.insert(chatMessages).values({
          chatId,
          role: "assistant",
          content: emptyAnswer,
          sources: [],
        });
        await db
          .update(chats)
          .set({ lastMessageAt: new Date(), updatedAt: new Date() })
          .where(eq(chats.id, chatId));
        return;
      }

      const { sources, orderedChunks } = groupHitsBySource(hits);
      writeEvent(res, { type: "sources", sources });

      const userTurn: ChatTurn = {
        role: "user",
        content: buildContextMessage(orderedChunks, question),
      };

      let assistantText = "";
      for await (const delta of streamChat({
        systemInstruction: SYSTEM_INSTRUCTION,
        turns: [...priorTurns, userTurn],
        temperature: 0.3,
        maxOutputTokens: 800,
      })) {
        assistantText += delta;
        writeEvent(res, { type: "delta", text: delta });
      }

      writeEvent(res, { type: "done" });
      res.end();

      // Persist assistant message + bump timestamp.
      await db.insert(chatMessages).values({
        chatId,
        role: "assistant",
        content: assistantText,
        sources,
      });
      await db
        .update(chats)
        .set({ lastMessageAt: new Date(), updatedAt: new Date() })
        .where(eq(chats.id, chatId));

      // Background: generate a real title for newly-created chats.
      if (chat.title === "New chat") {
        generateTitle(question, assistantText.slice(0, 200))
          .then((title) =>
            db
              .update(chats)
              .set({ title })
              .where(eq(chats.id, chatId)),
          )
          .catch((err) => {
            if (!(err instanceof GeminiBillingError)) console.error("[chats] title gen failed:", err);
          });
      }
    } catch (err) {
      if (!(err instanceof GeminiBillingError)) console.error("[chats] message failed:", err);
      try {
        writeEvent(res, {
          type: "error",
          message: (err as Error).message ?? "chat_failed",
        });
      } catch {
        /* response may already be closed */
      }
      try {
        res.end();
      } catch {
        /* same */
      }
    }
  }),
);
