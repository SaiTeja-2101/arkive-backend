import { Router } from "express";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { fileObjects, users } from "../db/schema.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { ah } from "../lib/asyncHandler.js";
import { supabaseAdmin } from "../lib/supabase-admin.js";
import { env } from "../env.js";

export const meRouter = Router();

meRouter.get(
  "/me",
  ah(requireAuth),
  ah(async (req, res) => {
    // requireAuth already upserts the user row; we just return it.
    const u = req.user!;
    const [row] = await db.select().from(users).where(eq(users.id, u.id));
    res.json(row);
  }),
);

/* -------------------------------------------------------------------------- */
/* DELETE /api/me — permanently delete the account and all its data.           */
/*                                                                             */
/* Removes every stored blob, deletes the user row (FK cascade clears files,   */
/* chunks, collections, chats, share links), then deletes the Supabase auth    */
/* user. Destructive and irreversible — the client double-confirms first.      */
/* -------------------------------------------------------------------------- */
meRouter.delete(
  "/me",
  ah(requireAuth),
  ah(async (req, res) => {
    const u = req.user!;

    // 1. Remove all storage blobs (best-effort, batched).
    const rows = await db
      .select({ storagePath: fileObjects.storagePath })
      .from(fileObjects)
      .where(eq(fileObjects.userId, u.id));
    const paths = rows.map((r) => r.storagePath).filter(Boolean);
    if (paths.length > 0) {
      // Supabase remove accepts up to ~1000 paths per call; chunk to be safe.
      for (let i = 0; i < paths.length; i += 900) {
        await supabaseAdmin.storage
          .from(env.STORAGE_BUCKET)
          .remove(paths.slice(i, i + 900))
          .catch(() => {});
      }
    }

    // 2. Delete the user row — FK cascades wipe files/chunks/collections/chats.
    await db.delete(users).where(eq(users.id, u.id));

    // 3. Delete the Supabase auth user (best-effort).
    await supabaseAdmin.auth.admin.deleteUser(u.id).catch(() => {});

    return res.json({ ok: true });
  }),
);
