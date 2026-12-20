import sax from "sax";
import yauzl from "yauzl";

const WORD_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const WORD_NAMESPACES = new Set([
  "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
  "http://purl.oclc.org/ooxml/wordprocessingml/main",
]);
const MAX_XML_BYTES = 8 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 5_000;
const MAX_TEXT_CHARS = 256_000;

export function isDocx(file: { name: string; mime: string }): boolean {
  return /\.docx$/i.test(file.name) || file.mime.toLowerCase().split(";")[0].trim() === WORD_MIME;
}

function openMainPart(buffer: Buffer): Promise<NodeJS.ReadableStream> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true, validateEntrySizes: true }, (error, archive) => {
      if (error || !archive) {
        reject(error ?? new Error("Cannot open Word package"));
        return;
      }
      if (archive.entryCount > MAX_ZIP_ENTRIES) {
        reject(new Error("Word package has too many entries"));
        return;
      }

      archive.on("error", reject);
      archive.once("end", () => reject(new Error("Word package is missing its document body")));
      archive.on("entry", (entry) => {
        if (entry.fileName !== "word/document.xml") {
          archive.readEntry();
          return;
        }
        if (entry.uncompressedSize > MAX_XML_BYTES) {
          reject(new Error("Word XML exceeds the document limit"));
          return;
        }
        archive.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) reject(streamError ?? new Error("Cannot read Word XML"));
          else resolve(stream);
        });
      });
      archive.readEntry();
    });
  });
}

function readBody(xml: string): string {
  const parser = sax.parser(true, { xmlns: true, strictEntities: true });
  const nodes: { local: string; word: boolean }[] = [];
  const runs: string[] = [];
  let bodyLevel = 0;
  let textLevel = 0;
  let length = 0;

  function append(text: string) {
    if (!text || length >= MAX_TEXT_CHARS) return;
    const part = text.slice(0, MAX_TEXT_CHARS - length).replace(/[\uD800-\uDBFF]$/, "");
    runs.push(part);
    length += part.length;
  }

  parser.ondoctype = () => { throw new Error("DTD declarations are unsupported in Word documents"); };
  parser.onerror = (error) => { throw error; };
  parser.onopentag = (tag) => {
    const { local, uri } = tag;
    const word = WORD_NAMESPACES.has(uri);
    nodes.push({ local, word });
    if (nodes.length === 1 && (!word || local !== "document")) throw new Error("Invalid Word document root");
    if (!word) return;
    if (nodes.length === 2 && local === "body") bodyLevel = nodes.length;
    if (!bodyLevel) return;
    if (local === "t") textLevel = nodes.length;
    if (local === "tab" || local === "ptab") append("\t");
    if (local === "br" || local === "cr") append("\n");
  };
  parser.ontext = parser.oncdata = (text) => { if (textLevel) append(text); };
  parser.onclosetag = () => {
    if (textLevel === nodes.length) textLevel = 0;
    if (bodyLevel === nodes.length) bodyLevel = 0;
    const tag = nodes.pop();
    if (bodyLevel && tag?.word && tag.local === "p") append("\n");
  };
  parser.write(xml).close();
  return runs.join("").trim();
}

export async function extractDocxText(buffer: Buffer): Promise<string> {
  try {
    const stream = await openMainPart(buffer);
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of stream) {
      if (!Buffer.isBuffer(chunk)) throw new Error("Cannot read Word XML bytes");
      length += chunk.length;
      if (length > MAX_XML_BYTES) throw new Error("Word XML exceeds the document limit");
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks, length);
    const encoding = bytes[0] === 0xFF && bytes[1] === 0xFE ? "utf-16le"
      : bytes[0] === 0xFE && bytes[1] === 0xFF ? "utf-16be" : "utf-8";
    return readBody(new TextDecoder(encoding, { fatal: true }).decode(bytes));
  } catch {
    // Empty and unreadable documents still finish with filename search.
    return "";
  }
}
