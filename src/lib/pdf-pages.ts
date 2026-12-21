import { eq, sql, type SQL } from "drizzle-orm";
import { PDFParse } from "pdf-parse";
import type { db } from "../db/client.js";
import { filePdfPages } from "../db/schema.js";

export type PdfPage = { pageNumber: number; content: string };
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function readPdf(buffer: Buffer) {
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  const clean = (text: string) => text.replace(/\u0000/g, "").trim();
  try {
    const result = await parser.getText({ pageJoiner: "\n" });
    return {
      text: clean(result.text),
      pages: result.pages.map((page) => ({ pageNumber: page.num, content: clean(page.text) }))
        .filter((page) => page.content.length > 0),
    };
  } finally {
    await parser.destroy();
  }
}

export async function writePdfPages(tx: Transaction, fileId: string, pages: PdfPage[]) {
  await tx.delete(filePdfPages).where(eq(filePdfPages.fileId, fileId));
  for (let index = 0; index < pages.length; index += 250) {
    await tx.insert(filePdfPages).values(pages.slice(index, index + 250).map((page) => ({ fileId, ...page })));
  }
}

// Older embeddings can locate a page without another provider call, but only
// if the full previously indexed chunk occurs on exactly one physical page.
export function verifiedPdfPage(fileId: SQL, content: SQL) {
  return sql`(
    SELECT CASE WHEN count(*) = 1 THEN min(p.page_number) END
    FROM file_pdf_pages p
    WHERE p.file_id = ${fileId}
      AND ${content} <> ''
      AND strpos(regexp_replace(p.content, '[[:space:]]+', ' ', 'g'), ${content}) > 0
  )`;
}
