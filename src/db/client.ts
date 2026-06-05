import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { env } from "../env.js";
import * as schema from "./schema.js";

// `prepare: false` is required for Supabase's pooler. Cap the pool so this client
// plus pg-boss's own pool stay under Supabase's free-tier connection limit.
const queryClient = postgres(env.DATABASE_URL, { prepare: false, max: 5 });

export const db = drizzle(queryClient, { schema });
