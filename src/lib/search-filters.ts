import { z } from "zod";

export const SEARCH_TYPES = ["pdf", "document", "spreadsheet", "presentation", "image", "image-text", "audio", "video", "other"] as const;
export const UPLOAD_WINDOWS = ["today", "this-week", "last-7-days", "last-30-days"] as const;

export const searchFiltersSchema = z.object({
  q: z.string().trim().max(256).optional(),
  type: z.enum(SEARCH_TYPES).optional(),
  collection: z.string().uuid().optional(),
  uploaded: z.enum(UPLOAD_WINDOWS).optional(),
});

export type SearchFilters = z.infer<typeof searchFiltersSchema>;

export function hasSearch({ q, type, collection, uploaded }: SearchFilters) {
  return Boolean(q || type || collection || uploaded);
}

export const viewerTimeZone = z.string().min(1).max(100).transform((value, ctx) => {
  try {
    return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    ctx.addIssue({ code: "custom", message: "Choose a valid time zone" });
    return z.NEVER;
  }
});
