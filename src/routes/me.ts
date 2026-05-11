import { Router } from "express";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { users } from "../db/schema.js";
import { requireAuth } from "../middleware/requireAuth.js";

export const meRouter = Router();

meRouter.get("/me", requireAuth, async (req, res) => {
  const u = req.user!;

  await db
    .insert(users)
    .values({
      id: u.id,
      email: u.email,
      fullName: u.fullName,
      avatarUrl: u.avatarUrl,
    })
    .onConflictDoUpdate({
      target: users.id,
      set: {
        email: u.email,
        fullName: u.fullName,
        avatarUrl: u.avatarUrl,
        updatedAt: new Date(),
      },
    });

  const [row] = await db.select().from(users).where(eq(users.id, u.id));
  res.json(row);
});
