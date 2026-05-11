import type { Request, Response, NextFunction } from "express";
import { createClient } from "@supabase/supabase-js";
import { env } from "../env.js";

const admin = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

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
  req.user = {
    id: data.user.id,
    email: data.user.email,
    fullName:
      (meta.full_name as string | undefined) ??
      (meta.name as string | undefined) ??
      null,
    avatarUrl:
      (meta.avatar_url as string | undefined) ??
      (meta.picture as string | undefined) ??
      null,
  };

  next();
}
