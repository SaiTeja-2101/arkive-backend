import { Router } from "express";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { users } from "../db/schema.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { ah } from "../lib/asyncHandler.js";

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
