import { supabaseAdmin } from "./supabase-admin.js";
import { env } from "../env.js";

/* -------------------------------------------------------------------------- */
/* Attach a short-lived signed `thumbUrl` to every image row so the dashboard  */
/* grid/list can render a real thumbnail instead of a "PNG" chip. One batch    */
/* signed-URL call per request (not N), and only for image mimes. Rows that    */
/* aren't images pass through untouched.                                       */
/* -------------------------------------------------------------------------- */
export async function withThumbUrls<T extends Record<string, unknown>>(
  rows: T[],
): Promise<T[]> {
  const isImage = (r: T) =>
    typeof r.mime === "string" && (r.mime as string).startsWith("image/");
  const paths = rows
    .filter(isImage)
    .map((r) => r.storagePath)
    .filter((p): p is string => typeof p === "string");
  if (paths.length === 0) return rows;

  const { data, error } = await supabaseAdmin.storage
    .from(env.STORAGE_BUCKET)
    .createSignedUrls(paths, 3600);
  if (error || !data) return rows;

  const byPath = new Map<string, string>();
  for (const item of data) {
    if (item.path && item.signedUrl) byPath.set(item.path, item.signedUrl);
  }
  return rows.map((r) =>
    isImage(r)
      ? { ...r, thumbUrl: byPath.get(r.storagePath as string) ?? null }
      : r,
  );
}
