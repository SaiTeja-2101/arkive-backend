import type { Request, Response, NextFunction } from "express";
import { supabaseAdmin as admin } from "../lib/supabase-admin.js";
import { db } from "../db/client.js";
import { users } from "../db/schema.js";

export type AuthedUser = {
  id: string;
  email: string;
  fullName: string | null;
  avatarUrl: string | null;
};

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthedUser;
    }
  }
}

// Upsert cache: skip DB write if we've synced this user recently in this process.
const SYNC_TTL_MS = 60_000;
const recentlySynced = new Map<string, number>();

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const auth = req.headers.authorization;
  if (!auth?.startsWith("Bearer ")) {
    return res.status(401).json({ error: "missing_token" });
  }

  const token = auth.slice("Bearer ".length).trim();
  const { data, error } = await admin.auth.getUser(token);

  if (error || !data.user || !data.user.email) {
    return res.status(401).json({ error: "invalid_token" });
  }

  const meta = (data.user.user_metadata ?? {}) as Record<string, unknown>;
  const fullName =
    (meta.full_name as string | undefined) ??
    (meta.name as string | undefined) ??
    null;
  const avatarUrl =
    (meta.avatar_url as string | undefined) ??
    (meta.picture as string | undefined) ??
    null;

  req.user = {
    id: data.user.id,
    email: data.user.email,
    fullName,
    avatarUrl,
  };

  // Ensure the local users row exists for FKs from other tables.
  const lastSync = recentlySynced.get(data.user.id);
  const now = Date.now();
  if (!lastSync || now - lastSync > SYNC_TTL_MS) {
    await db
      .insert(users)
      .values({
        id: data.user.id,
        email: data.user.email,
        fullName,
        avatarUrl,
      })
      .onConflictDoUpdate({
        target: users.id,
        set: {
          email: data.user.email,
          fullName,
          avatarUrl,
          updatedAt: new Date(),
        },
      });
    recentlySynced.set(data.user.id, now);
  }

  next();
}
