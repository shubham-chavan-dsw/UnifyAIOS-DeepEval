import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";

/**
 * File attachments sent with a text message (multipart "files" field, as in the curl example).
 * A path is looked up as given, then in test-data/files/, then in test-data/.
 */
const MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
  ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".json": "application/json",
  ".html": "text/html", ".xml": "application/xml",
  ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
const TEXT = new Set([".txt", ".md", ".csv", ".json", ".html", ".xml"]);

export const mimeOf = (f: string) => MIME[extname(f).toLowerCase()] ?? "application/octet-stream";

/** Resolve a file path, or throw a clear error before anything is sent. */
export function resolveFile(f: string): string {
  for (const p of [f, `test-data/files/${f}`, `test-data/${f}`]) if (existsSync(p) && statSync(p).isFile()) return resolve(p);
  throw new Error(`Attachment not found: ${f} (looked in ./, test-data/files/ and test-data/)`);
}

/** Split "a.png, b.pdf" into paths. */
export const splitFiles = (s?: string) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);

/**
 * What the judge is told about the attachments. The judge cannot open images or PDFs,
 * so it gets the name/type/size, plus the content of small text files so it can check extraction.
 */
export function describeFiles(files: string[]): string[] {
  return files.map((f) => {
    const kb = Math.max(1, Math.round(statSync(f).size / 1024));
    const head = `Attached file: ${basename(f)} (${mimeOf(f)}, ${kb} KB)`;
    if (!TEXT.has(extname(f).toLowerCase())) return `${head}. Content not visible to the judge: do not penalise the reply for details you cannot verify from it.`;
    const text = readFileSync(f, "utf8");
    return `${head}. Content${text.length > 6000 ? " (first 6000 characters)" : ""}:\n${text.slice(0, 6000)}`;
  });
}
