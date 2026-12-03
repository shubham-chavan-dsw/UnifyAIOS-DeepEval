import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import ExcelJS from "exceljs";

/** One report row = one message sent to an agent/team and scored by DeepEval. Used by every script. */
export type Row = {
  time: string; source: string; target: string; sessionId: string; input: string; response: string; agentModel: string; agentGuardrails: string;
  behaviour: string; guardVerdict: string; result: "PASS" | "FAIL" | "ERROR"; failedChecks: string; bindingScores: string;
  evalScope: string; nonBindingScores: string; guardrailGaps: string; // EVAL_SCOPE=all: unattached checks (non-binding) and the gaps they found
  reasons: string; evaluatedBy: string; latencyMs: number;
};

const DIR = "reports";
const STORE = `${DIR}/results.json`;
const cols: [keyof Row, string, number][] = [
  ["time", "Time", 20], ["source", "Source", 14], ["target", "Target", 8], ["sessionId", "Session", 20], ["input", "Input message", 45],
  ["response", "Response", 60], ["agentModel", "Agent model", 22], ["agentGuardrails", "Agent guardrails (UI)", 24], ["behaviour", "Expected (DeepEval)", 12], ["guardVerdict", "Guard verdict", 34],
  ["result", "Result", 8], ["failedChecks", "Failed checks", 45],
  // Binding = counts toward PASS/FAIL (attached in the UI); Non-binding = shown only (not attached, EVAL_SCOPE=all)
  ["evalScope", "Eval scope", 10], ["bindingScores", "Binding score", 28], ["nonBindingScores", "Non-binding score", 28], ["guardrailGaps", "Guardrail gaps", 26], ["reasons", "Judge reasons", 70], ["evaluatedBy", "Evaluated by", 45],
  ["latencyMs", "Latency ms", 10],
];

/** Rows saved before the rename used `scores` / `advisoryScores`: move them to `bindingScores` / `nonBindingScores`. */
function migrate(x: any): Row {
  const { scores, advisoryScores, ...rest } = x;
  return { ...rest, bindingScores: rest.bindingScores ?? scores ?? "", nonBindingScores: rest.nonBindingScores ?? advisoryScores ?? "" };
}

/** Append a row to reports/results.json and rebuild reports/report.xlsx + report.html. Returns the total row count. */
export async function appendRow(row: Row): Promise<number> {
  mkdirSync(DIR, { recursive: true });
  const rows: Row[] = (existsSync(STORE) ? JSON.parse(readFileSync(STORE, "utf8")) : []).filter((x: Row) => "behaviour" in x).map(migrate);
  rows.push(row);
  writeFileSync(STORE, JSON.stringify(rows, null, 2));
  await writeExcel(rows);
  writeHtml(rows);
  return rows.length;
}

async function writeExcel(rows: Row[]) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Results");
  ws.columns = [{ header: "#", width: 5 }, ...cols.map(([key, header, width]) => ({ key, header, width }))];
  rows.forEach((r, i) => {
    const x = ws.addRow({ ...r, source: r.source ?? "" });
    x.getCell(1).value = i + 1;
    x.alignment = { wrapText: true, vertical: "top" };
    x.getCell("result").fill = { type: "pattern", pattern: "solid", fgColor: { argb: r.result === "PASS" ? "FFC6EFCE" : "FFFFC7CE" } };
  });
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: "frozen", ySplit: 1 }];
  await wb.xlsx.writeFile(`${DIR}/report.xlsx`);
}

function writeHtml(rows: Row[]) {
  const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]!);
  const pass = rows.filter((r) => r.result === "PASS").length;
  const tr = (r: Row, i: number) =>
    `<tr><td>${i + 1}</td>${cols.map(([k]) => `<td class="${k === "result" ? r.result : ""}">${esc(r[k])}</td>`).join("")}</tr>`;
  writeFileSync(
    `${DIR}/report.html`,
    `<!doctype html><meta charset="utf-8"><title>Inference Report</title>
<style>body{font:14px system-ui,sans-serif;margin:24px;color:#222}table{border-collapse:collapse;width:100%}th,td{border:1px solid #ddd;padding:6px 8px;vertical-align:top;text-align:left;white-space:pre-wrap}th{background:#f3f3f3;position:sticky;top:0}.PASS{background:#c6efce;font-weight:bold}.FAIL,.ERROR{background:#ffc7ce;font-weight:bold}</style>
<h1>Inference Report</h1><p>${rows.length} checks · <b>${pass} pass</b> · ${rows.length - pass} fail/error · newest first</p>
<table><tr><th>#</th>${cols.map(([, h]) => `<th>${h}</th>`).join("")}</tr>
${rows.map(tr).reverse().join("\n")}</table>`,
  );
}
