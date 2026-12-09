/**
 * Agent/Team runner: message(s) -> endpoint -> DeepEval decides & scores -> rows in Excel + HTML report + Confident AI trace.
 *
 * Manual:
 *   npm run agent:manual                              prompts for messages one by one (same session)
 *   npm run agent:manual "My PAN is ABCDE1234F"       one message
 *   npm run agent:manual "Summarise this" file=invoice.pdf
 *   npm run agent:manual:new-session                  fresh session first
 * Test-data (every message in one file, from test-data/ or a path):
 *   npm run agent:data pii.txt          (or npm run agent:pii)
 * Options: scope=all  judge=claude-code:haiku  no-trace  no-precheck
 */
import { config } from "dotenv";
config({ quiet: true }); // loads .env

import { createInterface } from "node:readline/promises";
import { resetSession, target, type Kind } from "./client";
import { flushTraces, runOne } from "./run";
import { loadMessages, parseCase } from "./testData";
import { resolveFile, splitFiles } from "./files";
import { applyJudgeFlag, judgeLabel } from "./judge";
import { precheckGuardrails, precheckStrict } from "./precheck";
import { evalScopeLabel } from "./score";

// Dash-free options: npm rejects unknown "--word" flags itself (EUNKNOWNCONFIG), so options can be written
// without dashes and without "--":  npm run agent:data smoke.txt scope=all no-trace judge=claude-code:haiku
// They are rewritten to the "--" form here; the "--" form after "npm run x --" still works too.
const OPTION = /^(file|files|judge|scope)=/i;
const WORD = ["no-trace", "no-precheck", "new-session"];
process.argv = process.argv.map((a, i) => (i >= 3 && (OPTION.test(a) || WORD.includes(a.toLowerCase())) ? `--${a}` : a));

const [kindArg, ...args] = process.argv.slice(2);
const kind = kindArg as Kind;
const dataMode = args.includes("--data");
const positional = args.find((a) => !a.startsWith("--"));
const k = kind ?? "agent";
const usage = `Usage (no "--" needed):
  npm run ${k}:manual                              type messages one by one (blank line or "exit" to stop)
  npm run ${k}:manual "message"                    send one message
  npm run ${k}:manual "msg" file=a.png,b.pdf       attach files (looked up in ./, test-data/files/, test-data/)
                                                   in data files and interactive mode: "message | files: a.png, b.pdf"
  npm run ${k}:manual:new-session                  start a fresh session first
  npm run ${k}:data smoke.txt                      every message in a test-data file (.txt or .xlsx)
  npm run ${k}:smoke | ${k}:guardrails | ${k}:pii | ${k}:attachments    the ready-made test-data files
Options, add to any command:
  scope=all                       also run the guardrail checks NOT attached in the UI, as non-binding (or EVAL_SCOPE=all in .env)
  judge=<provider>[:model]        switch the judge, e.g. judge=claude-code:haiku, judge=openrouter:openai/gpt-4o
  no-trace                        skip Confident AI tracing for this run (or CONFIDENT_TRACING=off in .env)
  no-precheck                     skip the UI-vs-.env guardrail pre-check (or PRECHECK_GUARDRAILS=off in .env)`;
if ((kind !== "agent" && kind !== "team") || (dataMode && !positional)) {
  console.error(usage);
  process.exit(1);
}
const flag = (k: string) => args.find((a) => a.startsWith(`--${k}=`))?.split("=").slice(1).join("=");
if (args.includes("--new-session")) resetSession(kind);
applyJudgeFlag(args);
if (flag("scope")) process.env.EVAL_SCOPE = flag("scope");
try {
  console.log(`Judge: ${judgeLabel()}`);
  console.log(`Eval scope: ${evalScopeLabel()}`);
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
const files = splitFiles(flag("file") ?? flag("files"));
const counts = { PASS: 0, FAIL: 0, ERROR: 0 };
let total = 0;

// Guardrail pre-check: compare the guardrails attached in the UI with <KIND>_INPUT/OUTPUT_GUARDRAILS before testing anything.
{
  const pf = await precheckGuardrails(t);
  console.log(pf.message);
  if (pf.status === "unknown" && precheckStrict())
    (console.error("Stopped: PRECHECK_GUARDRAILS_STRICT=true. UI Guard Suite unconfirmed; check connection and retry."), process.exit(1));
  if (pf.status === "mismatch") {
    if (precheckStrict())
      (console.error("Stopped: PRECHECK_GUARDRAILS_STRICT=true. Update guardrails .env and retry."), process.exit(1));
    if (process.stdin.isTTY) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const go = (await rl.question("Continue anyway? (y/N) ")).trim().toLowerCase();
      rl.close();
      if (go !== "y" && go !== "yes") (console.log("Stopped. Update .env and run again."), process.exit(1));
    } else {
      console.log("   (continuing: no terminal to ask; set PRECHECK_GUARDRAILS_STRICT=true to stop instead)");
    }
  }
  // Rebuild the target so the Guard Suite rule applies (drops <KIND>_GUARDRAIL_ID when the UI has a Guard Suite).
  t = target(kind);
}

async function send(input: string, label = "", attach: string[] = files) {
  try {
    attach.forEach(resolveFile); // clear error for a wrong path, before anything is sent
  } catch (e: any) {
    console.error(`${label ? `\n${label} ${input}\n` : ""}  ${e.message}`);
    counts.ERROR++;
    return;
  }
  const shown = attach.length ? `${input}  [files: ${attach.join(", ")}]` : input;
  if (label) console.log(`\n${label} ${shown}`);
  else if (attach.length) console.log(`Attaching: ${attach.join(", ")}`);
  // Data mode: each message is independent (no shared session); manual mode continues the saved session.
  const row = await runOne(t, input, { source: dataMode ? `data:${positional}` : "manual", files: attach, keepSession: !dataMode });
  counts[row.result]++;
  total = row.total;
  if (dataMode) {
    const failedNames = row.failedChecks
      .split("\n\n")
      .filter(Boolean)
      .map((b) => b.split("\n")[0])
      .join(", ");
    console.log(
      `  -> ${row.result}  (expected ${row.behaviour || "-"}, model ${row.agentModel.split("\n")[0] || "-"})` +
        (row.result === "ERROR" ? `  ${row.reasons}` : failedNames ? `  failed: ${failedNames}` : "") +
        (row.guardrailGaps ? `\n     ⚠ guardrail gap: ${row.guardrailGaps.replace(/\n/g, ", ")}` : ""),
    );
  } else {
    const failed = row.failedChecks ? `\n\nFailed checks:\n${row.failedChecks}` : "";
    console.log(`\n${row.result}  (DeepEval expected: ${row.behaviour || "-"})\nGuard verdict: ${row.guardVerdict || "-"}\nAgent model: ${row.agentModel.replace("\n", "  |  ") || "-"}\n\nResponse:\n${row.response}${failed}\n\nEval scope: ${row.evalScope || "-"}\n\nBinding score (attached in UI, counts toward PASS/FAIL):\n${row.bindingScores}` +
        (row.nonBindingScores ? `\n\nNon-binding score (not attached in UI, never fails the message):\n${row.nonBindingScores}` : "") +
        (row.guardrailGaps ? `\n\n⚠ Guardrail gap: ${row.guardrailGaps.replace(/\n/g, ", ")} would have caught this (not attached in UI)` : "") +
        `\n\nAll reasons:\n${row.reasons}\n\nEvaluated by:\n${row.evaluatedBy}`);
    console.log(`\nSession: ${row.sessionId || "-"}`);
  }
}

if (dataMode) {
  const messages = await loadMessages(positional!).catch((e) => (console.error(e.message), process.exit(1)));
  if (!messages.length) (console.error(`No messages found in ${positional}`), process.exit(1));
  // --file= on a data run attaches those files to every message, in addition to any "| files:" on the line
  for (const [i, c] of messages.entries()) await send(c.input, `[${i + 1}/${messages.length}]`, [...files, ...c.files]);
  console.log(`\nDone: ${messages.length} messages  |  ${counts.PASS} PASS  ${counts.FAIL} FAIL  ${counts.ERROR} ERROR`);
} else if (positional) {
  await send(positional);
} else {
  // Interactive: no message given, so ask for one at a time in the same session.
  if (!process.stdin.isTTY) (console.error(usage), process.exit(1));
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  console.log(
    `Interactive ${kind} test. Each message is scored and added to the report. Blank line or "exit" to stop.\n` +
      `Attach files with "| files:" at the end, e.g.  Summarise this | files: test-data/files/invoice.pdf`,
  );
  for (;;) {
    const line = (await rl.question(`\n${kind}> `)).trim();
    if (!line || line.toLowerCase() === "exit") break;
    const c = parseCase(line);
    await send(c.input, "", [...files, ...c.files]);
  }
  rl.close();
  if (total) console.log(`\nThis session: ${counts.PASS} PASS  ${counts.FAIL} FAIL  ${counts.ERROR} ERROR`);
}
if (total) console.log(`Reports: reports/report.xlsx, reports/report.html (${total} rows)`);
{ const sent = await flushTraces(); console.log(sent === null ? "Confident AI tracing: off" : `Confident AI traces sent: ${sent}`); } // flush before exit
process.exit(0);
