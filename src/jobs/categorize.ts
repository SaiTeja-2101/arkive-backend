import type { PgBoss } from "pg-boss";
import { eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { fileObjects, fileCollections } from "../db/schema.js";
import { oneShotText } from "../lib/gemini-text.js";
import { QUEUE, type CategorizePayload } from "./queue.js";

/* -------------------------------------------------------------------------- */
/* Auto-categorisation worker                                                  */
/*                                                                             */
/* Pipeline position: extract → [embed, categorize]                            */
/*                                                                             */
/*   1. Load the file. Bail if missing / soft-deleted / no extracted_text.    */
/*   2. Build a short classification input (name + first 1500 chars).         */
/*   3. Ask Gemini for ONE slug from the fixed enum below.                    */
/*   4. Sanitise; fall back to `other` on any mismatch.                       */
/*   5. Upsert the user's auto-collection for that slug.                      */
/*   6. Wipe this file's existing auto-collection links (idempotency).        */
/*   7. Insert one new file_collections link.                                 */
/* -------------------------------------------------------------------------- */

/* ---- The fixed category set (slug → display name) ---- */
export const CATEGORIES = [
  { slug: "resumes", name: "Resumes" },
  { slug: "invoices", name: "Invoices" },
  { slug: "notes", name: "Notes" },
  { slug: "papers", name: "Papers" },
  // slug stays "screenshots" (don't migrate existing rows); display as "Images".
  { slug: "screenshots", name: "Images" },
  { slug: "contracts", name: "Contracts" },
  { slug: "code", name: "Code" },
  { slug: "other", name: "Other" },
] as const;

const ALLOWED_SLUGS: Set<string> = new Set(CATEGORIES.map((c) => c.slug));
const SLUG_TO_NAME: Map<string, string> = new Map(
  CATEGORIES.map((c) => [c.slug, c.name]),
);

const PROMPT = `Classify a personal file into exactly one of these category slugs.
Pick the SINGLE BEST FIT. Choose 'other' only when nothing else applies.

- resumes:     A CV, résumé, or cover letter. Signals: sections like
               "Experience", "Education", "Skills", "Objective", "Projects";
               or a cover letter starting with "Dear [name/team]" expressing
               interest in a role. Cover letters ALWAYS go here, never 'other'.
- invoices:    A bill, receipt, or financial statement. Signals: line items,
               totals, currency amounts, an invoice / receipt / order number,
               billing address, payment terms.
- notes:       Class, study, or lecture notes. Signals: chapter / topic
               headings, definitions, bullet outlines, formulas, problem
               sets, "Q1 / A:" style content.
- papers:      A research paper, article, or essay. Signals: Abstract,
               Introduction, citations / references, section structure
               (Methods, Results, Conclusion), academic register.
- screenshots: An image — photo, screenshot, diagram, or figure — whose
               content is primarily visual rather than a document. Signals: a
               short or absent text body, a photograph or UI capture, a chart or
               figure. (A screenshot of a resume/receipt goes to its document
               category instead, by its text.)
- contracts:   An agreement, legal document, or terms of service. Signals:
               "hereby", "party", numbered clauses, "the parties agree",
               signature blocks, formal legal language.
- code:        Source code, a README, or technical documentation. Signals:
               code blocks, function / class definitions, import statements,
               install / build steps, API endpoints, technical reference.
- other:       Anything that clearly doesn't fit any category above.

File name: {{NAME}}

File content (first 1500 chars):
{{TEXT}}

Output only the slug — one word, lowercase, no quotes, no punctuation.`;

function buildPrompt(name: string, extractedText: string | null): string {
  const text = (extractedText ?? "").slice(0, 1500);
  return PROMPT.replace("{{NAME}}", name).replace("{{TEXT}}", text);
}

/**
 * Sanitise the LLM response to one of the allowed slugs.
 * Strategy: lowercase + trim + strip non-letter chars; if it exactly matches
 * an allowed slug, take it. Otherwise look for any allowed slug as a substring
 * (handles "the answer is: resumes" type fluff). Default to `other`.
 */
function normaliseSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z]+/g, "")
    .trim();
  if (ALLOWED_SLUGS.has(cleaned)) return cleaned;
  for (const slug of ALLOWED_SLUGS) {
    if (cleaned.includes(slug)) return slug;
  }
  return "other";
}

/* -------------------------------------------------------------------------- */
/* Main worker entry                                                           */
/* -------------------------------------------------------------------------- */
export async function processCategorize(fileId: string): Promise<void> {
  const [row] = await db
    .select()
    .from(fileObjects)
    .where(eq(fileObjects.id, fileId))
    .limit(1);

  if (!row) {
    console.warn("[categorize] file row missing, skipping", fileId);
    return;
  }
  if (row.deletedAt) {
    console.log("[categorize] file soft-deleted, skipping", fileId);
    return;
  }
  if (row.status !== "ready") {
    console.log(
      `[categorize] status=${row.status}, skipping (will be re-enqueued after extract)`,
      fileId,
    );
    return;
  }

  // 2 + 3. Build prompt, call Gemini.
  //
  // Important: a transient Gemini failure (a 429 rate-limit on the free tier,
  // or a network blip) must NOT silently dump the file into 'Other'. That's a
  // permanent mis-categorisation with no retry — and on the free tier a batch
  // of uploads/backfill jobs will hammer the quota and land *everything* in
  // 'Other'. Instead we rethrow so pg-boss retries the job with backoff; the
  // file keeps whatever collection it already had until a retry succeeds.
  //
  // 'Other' is only ever chosen when Gemini *does* respond but its answer
  // doesn't map to a known slug (handled inside normaliseSlug).
  let slug: string;
  try {
    const raw = await oneShotText(buildPrompt(row.name, row.extractedText), {
      temperature: 0,
      maxOutputTokens: 16,
    });
    slug = normaliseSlug(raw);
  } catch (err) {
    console.error(
      `[categorize] gemini call failed for ${fileId}, will retry`,
      err,
    );
    throw err; // pg-boss retries with backoff — do not poison into 'Other'
  }

  const name = SLUG_TO_NAME.get(slug) ?? "Other";

  // 4 + 5. Upsert the user's auto-collection for this slug.
  // ON CONFLICT (user_id, slug) DO NOTHING returns no row when the row already
  // exists, so we fall back to a SELECT.
  const inserted = (await db.execute(sql`
    INSERT INTO collections (user_id, name, slug, kind)
    VALUES (${row.userId}, ${name}, ${slug}, 'auto')
    ON CONFLICT (user_id, slug) WHERE kind = 'auto' DO NOTHING
    RETURNING id
  `)) as unknown as Array<{ id: string }>;

  let collectionId: string | undefined = inserted[0]?.id;
  if (!collectionId) {
    const existing = (await db.execute(sql`
      SELECT id FROM collections
      WHERE user_id = ${row.userId} AND slug = ${slug} AND kind = 'auto'
      LIMIT 1
    `)) as unknown as Array<{ id: string }>;
    collectionId = existing[0]?.id;
  }
  if (!collectionId) {
    throw new Error(
      `[categorize] could not upsert collection for user=${row.userId} slug=${slug}`,
    );
  }

  // 6. Idempotency — wipe this file's existing auto-collection links.
  await db.execute(sql`
    DELETE FROM file_collections fc
    USING collections c
    WHERE fc.collection_id = c.id
      AND fc.file_id = ${row.id}
      AND c.kind = 'auto'
  `);

  // 7. Insert the new link. ON CONFLICT (composite PK) DO NOTHING covers any
  // race where the same file was being categorised twice concurrently.
  await db
    .insert(fileCollections)
    .values({ fileId: row.id, collectionId })
    .onConflictDoNothing();

  console.log(
    `[categorize] ${fileId} · ${row.name} → ${name} (${slug})`,
  );
}

/* -------------------------------------------------------------------------- */
/* Register the worker with pg-boss.                                           */
/* -------------------------------------------------------------------------- */
export async function registerCategorizeWorker(boss: PgBoss): Promise<void> {
  await boss.work<CategorizePayload>(QUEUE.CATEGORIZE, async (jobs) => {
    for (const job of jobs) {
      const { fileId } = job.data;
      try {
        await processCategorize(fileId);
      } catch (err) {
        console.error(
          `[categorize] job ${job.id} failed for ${fileId}`,
          err,
        );
        throw err; // pg-boss handles retry
      }
    }
  });

  console.log("[pg-boss] categorize worker registered");
}
