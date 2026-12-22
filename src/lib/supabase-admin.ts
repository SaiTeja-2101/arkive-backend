import { createClient } from "@supabase/supabase-js";
import { env } from "../env.js";

export const supabaseAdmin = createClient(
  env.SUPABASE_URL,
  env.SUPABASE_SERVICE_ROLE_KEY,
  {
    auth: { autoRefreshToken: false, persistSession: false },
    global: {
      fetch: (input, init) => {
        const method = init?.method ?? (input instanceof Request ? input.method : "GET");
        const url = new URL(input instanceof Request ? input.url : input);
        if (method !== "DELETE" || !url.pathname.includes("/storage/v1/object/")) {
          return fetch(input, init);
        }

        const timeout = AbortSignal.timeout(30_000);
        const upstream = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        const signal = upstream ? AbortSignal.any([timeout, upstream]) : timeout;
        return fetch(input, { ...init, signal });
      },
    },
  },
);
