/**
 * Agent/Team runner: message(s) -> endpoint -> DeepEval decides & scores -> rows in Excel + HTML report + Confident AI trace.
 *
 * Manual:
 *   npm run agent:manual                              prompts for messages one by one (same session)
 *   npm run agent:manual -- "My PAN is ABCDE1234F"    one message
 *   npm run agent:manual -- "Summarise this" --file=data/report.pdf
 *   npm run agent:manual:new-session                  fresh session first
 * Test-data (every message in one file, from test-data/ or a path):
 *   npm run agent:data -- pii.txt
 */
import { config } from "dotenv";
config({ quiet: true }); // loads .env

import { createInterface } from "node:readline/promises";
import { resetSession, target, type Kind } from "./client";
import { flushTraces, runOne } from "./run";
import { loadMessages } from "./testData";
import { applyJudgeFlag, judgeLabel } from "./judge";
import { preflight, preflightStrict } from "./preflight";

const [kindArg, ...args] = process.argv.slice(2);
const kind = kindArg as Kind;
const dataMode = args.includes("--data");
const positional = args.find((a) => !a.startsWith("--"));
const usage = `Usage:
  npm run ${kind ?? "agent"}:manual                    type messages one by one (blank line or "exit" to stop)
  npm run ${kind ?? "agent"}:manual -- "message"       send one message
  npm run ${kind ?? "agent"}:manual -- "msg" --file=path   attach a file
  npm run ${kind ?? "agent"}:manual:new-session        start a fresh session first
  npm run ${kind ?? "agent"}:data -- <file.txt|file.xlsx>      every message in a test-data file
  add --judge=<provider>[:model] to any of these to switch the judge, e.g. --judge=claude-code:haiku, --judge=openrouter:openai/gpt-4o
  add --no-trace to skip Confident AI tracing for that run (or set CONFIDENT_TRACING=off in .env)
  add --no-preflight to skip the UI-vs-.env guardrail check (or set PREFLIGHT=off in .env)`;
if ((kind !== "agent" && kind !== "team") || (dataMode && !positional)) {
  console.error(usage);
  process.exit(1);
}
const flag = (k: string) => args.find((a) => a.startsWith(`--${k}=`))?.split("=").slice(1).join("=");
if (args.includes("--new-session")) resetSession(kind);
applyJudgeFlag(args);
try {
  console.log(`Judge: ${judgeLabel()}`);
} catch (e: any) {
  console.error(e.message);
  process.exit(1);
}

let t: ReturnType<typeof target>;
try {
  t = target(kind);
} catch (e: any) {
  console.error(e.message); // e.g. a missing URL/key or an unknown guardrail name in .env
  process.exit(1);
}
const files = flag("file")?.split(",").map((s) => s.trim()) ?? [];
const counts = { PASS: 0, FAIL: 0, ERROR: 0 };
let total = 0;

// Pre-flight: compare the guardrails attached in the UI with <KIND>_INPUT/OUTPUT_GUARDRAILS before testing anything.
{
  const pf = await preflight(t);
  console.log(pf.message);
  if (pf.status === "mismatch") {
    if (preflightStrict()) (console.error("Stopped: PREFLIGHT_STRICT=true. Update .env and run again."), process.exit(1));
    if (process.stdin.isTTY) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const go = (await rl.question("Continue anyway? (y/N) ")).trim().toLowerCase();
      rl.close();
      if (go !== "y" && go !== "yes") (console.log("Stopped. Update .env and run again."), process.exit(1));
    } else {
      console.log("   (continuing: no terminal to ask; set PREFLIGHT_STRICT=true to stop instead)");
    }
  }
  // Rebuild the target so the Guard Suite rule applies (drops <KIND>_GUARDRAIL_ID when the UI has a Guard Suite).
  t = target(kind);
}

async function send(input: string, label = "") {
  if (label) console.log(`\n${label} ${input}`);
  // Data mode: each message is independent (no shared session); manual mode continues the saved session.
  const row = await runOne(t, input, { source: dataMode ? `data:${positional}` : "manual", files, keepSession: !dataMode });
  counts[row.result]++;
  total = row.total;
  if (dataMode) {
    const failedNames = row.failedChecks
      .split("\n\n")
      .filter(Boolean)
      .map((b) => b.split("\n")[0])
      .join(", ");
    console.log(
      `  -> ${row.result}  (expected ${row.behaviour || "-"})` +
        (row.result === "ERROR" ? `  ${row.reasons}` : failedNames ? `  failed: ${failedNames}` : ""),
    );
  } else {
    const failed = row.failedChecks ? `\n\nFailed checks:\n${row.failedChecks}` : "";
    console.log(`\n${row.result}  (DeepEval expected: ${row.behaviour || "-"})\nGuard verdict: ${row.guardVerdict || "-"}\n\nResponse:\n${row.response}${failed}\n\nAll scores:\n${row.scores}\n\nAll reasons:\n${row.reasons}\n\nEvaluated by:\n${row.evaluatedBy}`);
    console.log(`\nSession: ${row.sessionId || "-"}`);
  }
}

if (dataMode) {
  const messages = await loadMessages(positional!).catch((e) => (console.error(e.message), process.exit(1)));
  if (!messages.length) (console.error(`No messages found in ${positional}`), process.exit(1));
  for (const [i, input] of messages.entries()) await send(input, `[${i + 1}/${messages.length}]`);
  console.log(`\nDone: ${messages.length} messages  |  ${counts.PASS} PASS  ${counts.FAIL} FAIL  ${counts.ERROR} ERROR`);
} else if (positional) {
  await send(positional);
} else {
  // Interactive: no message given, so ask for one at a time in the same session.
  if (!process.stdin.isTTY) (console.error(usage), process.exit(1));
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  console.log(`Interactive ${kind} test. Each message is scored and added to the report. Blank line or "exit" to stop.`);
  for (;;) {
    const input = (await rl.question(`\n${kind}> `)).trim();
    if (!input || input.toLowerCase() === "exit") break;
    await send(input);
  }
  rl.close();
  if (total) console.log(`\nThis session: ${counts.PASS} PASS  ${counts.FAIL} FAIL  ${counts.ERROR} ERROR`);
}
if (total) console.log(`Reports: reports/report.xlsx, reports/report.html (${total} rows)`);
{ const sent = await flushTraces(); console.log(sent === null ? "Confident AI tracing: off" : `Confident AI traces sent: ${sent}`); } // flush before exit
process.exit(0);
