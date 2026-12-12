import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import mammoth from "mammoth";
import { getDocumentProxy, getMeta } from "unpdf";
import type { Document, Metadata } from "./types.js";

/** Recursively find every PDF under `dir`. */
async function findPdfs(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await findPdfs(fullPath)));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".pdf")) files.push(fullPath);
  }
  return files.sort();
}

interface PositionedText {
  str: string;
  x: number;
  y: number;
  width: number;
  size: number;
}

/**
 * Rebuild a page's text from positioned text runs. Plain text extraction
 * runs table cells together; here runs on the same baseline become one line,
 * wide horizontal gaps (table columns) become " | ", and bigger vertical gaps
 * become blank lines (paragraph breaks), so table rows stay intact when chunked.
 */
export function layoutText(items: PositionedText[]): string {
  const runs = items.filter((t) => t.str.length > 0);
  if (!runs.some((t) => t.str.trim())) return "";
  if (runs.length === 0) return "";

  // Group runs into lines: same baseline within a fraction of the font size.
  runs.sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: PositionedText[][] = [];
  for (const run of runs) {
    const line = lines[lines.length - 1];
    const tolerance = Math.max(run.size, 1) * 0.4;
    if (line && Math.abs(line[0]!.y - run.y) <= tolerance) line.push(run);
    else lines.push([run]);
  }

  const out: string[] = [];
  let prevY: number | null = null;
  let prevSize = 0;
  for (const line of lines) {
    line.sort((a, b) => a.x - b.x);
    const size = Math.max(...line.map((r) => r.size), 1);
    let text = "";
    let end: number | null = null;
    for (const run of line) {
      // Whitespace runs can span a whole table cell; skip them and measure the real gap.
      if (run.str.trim() === "") continue;
      if (end !== null) {
        const gap = run.x - end;
        if (gap > size * 1.5) text = `${text.trimEnd()} | `;
        else if (gap > size * 0.15 && !text.endsWith(" ") && !run.str.startsWith(" ")) text += " ";
      }
      text += run.str;
      end = run.x + run.width;
    }
    const y = line[0]!.y;
    if (prevY !== null && prevY - y > Math.max(size, prevSize) * 1.8) out.push("");
    out.push(text.replace(/[ \t]+/g, " ").trim());
    prevY = y;
    prevSize = size;
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Load one PDF as one Document per page, keeping table rows on one line each. */
async function loadPdf(filePath: string): Promise<Document[]> {
  const pdf = await getDocumentProxy(new Uint8Array(await readFile(filePath)));
  try {
    const totalPages = pdf.numPages;
    const { info } = await getMeta(pdf);
    const source = filePath.split(path.sep).join("/");

    const base: Metadata = { source, file_path: path.resolve(filePath), total_pages: totalPages };
    if (typeof info?.Title === "string" && info.Title) base.title = info.Title;
    if (typeof info?.Author === "string" && info.Author) base.author = info.Author;

    const docs: Document[] = [];
    for (let n = 1; n <= totalPages; n++) {
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      const items: PositionedText[] = [];
      for (const item of content.items as { str?: string; transform?: number[]; width?: number }[]) {
        if (typeof item.str !== "string" || !item.transform) continue;
        const [a = 0, b = 0, , , x = 0, y = 0] = item.transform;
        items.push({ str: item.str, x, y, width: item.width ?? 0, size: Math.hypot(a, b) || 10 });
      }
      page.cleanup();
      const pageContent = layoutText(items);
      if (pageContent.trim()) docs.push({ pageContent, metadata: { ...base, page: n - 1 } });
    }
    return docs;
  } finally {
    await pdf.loadingTask.destroy();
  }
}

/** Load a plain-text or Markdown file as one Document. */
async function loadText(filePath: string, base: Metadata): Promise<Document[]> {
  const text = await readFile(filePath, "utf-8");
  return text.trim() ? [{ pageContent: text, metadata: { ...base, page: 0, total_pages: 1 } }] : [];
}

/** Load a .docx file as one Document (Word files have no fixed pages). */
async function loadDocx(filePath: string, base: Metadata): Promise<Document[]> {
  const { value } = await mammoth.extractRawText({ path: filePath });
  return value.trim() ? [{ pageContent: value, metadata: { ...base, page: 0, total_pages: 1 } }] : [];
}

export const SUPPORTED_FILE_TYPES = ["pdf", "docx", "txt", "md"] as const;

/**
 * Load one uploaded file. `fileType` is the extension (pdf, docx, txt, md);
 * `extra` metadata (user_id, file_id, file_name, ...) is added to every page.
 * Throws for unsupported types (legacy .doc needs converting to .docx first).
 */
export async function loadFile(filePath: string, fileType: string, extra: Metadata = {}): Promise<Document[]> {
  const type = fileType.toLowerCase().replace(/^\./, "");
  const base: Metadata = { source: path.basename(filePath), file_path: path.resolve(filePath), ...extra };
  switch (type) {
    case "pdf":
      return (await loadPdf(filePath)).map((d) => ({ ...d, metadata: { ...d.metadata, ...base } }));
    case "docx":
      return loadDocx(filePath, base);
    case "txt":
    case "md":
      return loadText(filePath, base);
    case "doc":
      throw new Error("Legacy .doc files are not supported; save the file as .docx or PDF and upload it again.");
    default:
      throw new Error(`Unsupported file type '${type}'. Supported: ${SUPPORTED_FILE_TYPES.join(", ")}`);
  }
}

/** Load every PDF under the data directory (mainly the clinic SOP PDFs). */
export async function structureDocuments(dataDir: string): Promise<Document[]> {
  const files = await findPdfs(dataDir);
  const docs: Document[] = [];
  for (const file of files) {
    try {
      docs.push(...(await loadPdf(file)));
    } catch (e) {
      console.error(`Error loading ${file}: ${e instanceof Error ? e.message : e}`);
    }
  }
  console.log(`Loaded ${docs.length} pages from ${files.length} PDF(s)`);
  return docs;
}
