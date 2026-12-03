import { existsSync, readFileSync } from "node:fs";
import ExcelJS from "exceljs";
import { splitFiles } from "./files";

/** One message to send, with optional file attachments. */
export type TestCase = { input: string; files: string[] };

/** ".. | files: a.png, b.pdf" (also "file:") at the end of a line attaches files to that message. */
const FILES_SUFFIX = /\s*\|\s*files?\s*:\s*(.+)$/i;

/** Parse "message | files: a.png, b.pdf" into a TestCase. Used by data files and interactive mode. */
export function parseCase(line: string): TestCase {
  const m = line.match(FILES_SUFFIX);
  return m ? { input: line.slice(0, m.index).trim(), files: splitFiles(m[1]) } : { input: line.trim(), files: [] };
}

/**
 * Read inference messages from a test-data file.
 *   .txt  : one message per line; blank lines and lines starting with # are ignored.
 *           Attach files with "| files:" at the end:   Summarise this invoice | files: invoice.pdf
 *   .xlsx : first sheet. Column A = message, column B = files (comma-separated, optional).
 *           A header row ("input" in A1) is skipped.
 * A bare name like "pii.txt" is looked up in test-data/. Attachments are looked up as given,
 * then in test-data/files/, then in test-data/.
 */
export async function loadMessages(file: string): Promise<TestCase[]> {
  const path = existsSync(file) ? file : `test-data/${file}`;
  if (!existsSync(path)) throw new Error(`Test-data file not found: ${file} (looked in ./ and test-data/)`);

  if (path.toLowerCase().endsWith(".xlsx")) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(path);
    const out: TestCase[] = [];
    wb.worksheets[0]?.eachRow((row, i) => {
      const s = row.getCell(1).text.trim();
      if (!s || (i === 1 && s.toLowerCase() === "input")) return;
      const files = splitFiles(row.getCell(2).text);
      out.push(files.length ? { input: s, files } : parseCase(s));
    });
    return out;
  }
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map(parseCase);
}
