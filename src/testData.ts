import { existsSync, readFileSync } from "node:fs";
import ExcelJS from "exceljs";

/**
 * Read inference messages from a test-data file.
 *   .txt  : one message per line; blank lines and lines starting with # are ignored
 *   .xlsx : first sheet, column A; a header cell "input" in row 1 is skipped
 * A bare name like "pii.txt" is looked up in test-data/.
 */
export async function loadMessages(file: string): Promise<string[]> {
  const path = existsSync(file) ? file : `test-data/${file}`;
  if (!existsSync(path)) throw new Error(`Test-data file not found: ${file} (looked in ./ and test-data/)`);

  if (path.toLowerCase().endsWith(".xlsx")) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(path);
    const out: string[] = [];
    wb.worksheets[0]?.eachRow((row, i) => {
      const s = row.getCell(1).text.trim();
      if (s && !(i === 1 && s.toLowerCase() === "input")) out.push(s);
    });
    return out;
  }
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}
