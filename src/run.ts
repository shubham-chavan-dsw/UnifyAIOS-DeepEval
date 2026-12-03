import { init, updateSpan, updateTrace, withSpan } from "confident-trace";
import { ask, type Target } from "./client";
import { evalScope, score } from "./score";
import { appendRow, type Row } from "./report";
import { guardrailMismatch, guardVerdict, guardWord, uiNames } from "./guardrails";

/**
 * Confident AI tracing: reads CONFIDENT_API_KEY from .env. No LLM SDK is used directly (plain fetch), so manual spans only.
 * Switch: CONFIDENT_TRACING=off in .env (or --no-trace on a manual/data run) sends nothing. Default: on when a key is set.
 * Started on first use, so .env is already loaded.
 */
let tracing: ReturnType<typeof init> | null | undefined;
export const tracingEnabled = () =>
  !process.argv.includes("--no-trace") &&
  !["off", "false", "0", "no"].includes((process.env.CONFIDENT_TRACING ?? "").trim().toLowerCase()) &&
  !!process.env.CONFIDENT_API_KEY?.trim();
const startTracing = () => (tracing === undefined ? (tracing = tracingEnabled() ? init({ instrumentations: [] }) : null) : tracing);

/** Flush Confident AI traces. Call once before the process exits. Returns null when tracing is off. */
export const flushTraces = async () => (tracing ? tracing.shutdown() : null);

/**
 * The one path every script uses: send a message, trace it, score it with DeepEval, add a report row.
 * `source` says which script produced the row (manual, data:<file>, test).
 */
export async function runOne(
  t: Target,
  input: string,
  opts: { source: string; files?: string[]; keepSession?: boolean },
): Promise<Row & { total: number }> {
  const started = Date.now();
  const attached = opts.files?.length ? `\n[files: ${opts.files.join(", ")}]` : "";
  const row: Row = {
    time: new Date().toLocaleString(), source: opts.source, target: t.kind, sessionId: "", input: input + attached, response: "", agentModel: "",
    agentGuardrails: `input suite: ${uiNames(t.split.input) || "none"}\noutput suite: ${uiNames(t.split.output) || "none"}`,
    behaviour: "", guardVerdict: "", result: "ERROR", failedChecks: "", bindingScores: "", evalScope: "", nonBindingScores: "", guardrailGaps: "",
    reasons: "", evaluatedBy: "", latencyMs: 0,
  };

  try {
    // One trace per call: input -> agent/team response (skipped entirely when tracing is off)
    const call = () => ask(t, input, opts.files ?? [], { keepSession: opts.keepSession });
    const r = !startTracing() ? await call() : await withSpan({ name: `${t.kind}-inference`, type: "agent" }, async () => {
      updateSpan({ input });
      const res = await call();
      updateSpan({ output: res.output });
      updateTrace({
        name: `${t.kind}-inference`,
        input,
        output: res.output,
        threadId: res.sessionId,
        tags: [t.kind, opts.source, `scope:${evalScope()}`, ...(opts.files?.length ? ["with-files"] : [])],
        metadata: {
          url: t.url, version: t.version, ...t.ids, kbUsed: res.kbUsed, agentModel: res.model ?? null, tokens: res.usage ?? null, files: opts.files ?? [],
          // One object: what .env expects vs what the platform ran
          guardrails: {
            expected: t.guardrails,
            reported: res.guardrails.reported,
            inputGuard: res.guardrails.pre,
            outputGuard: res.guardrails.post ?? "not run",
            platformChecked: res.guardrails.attached,
            mismatch: guardrailMismatch(t.guardrails, res.guardrails.reported) || null,
          },
        },
      });
      return res;
    });
    row.sessionId = r.sessionId ?? "";
    row.response = r.output;
    row.agentModel = r.model
      ? r.model + (r.usage ? `\ntokens: ${r.usage.in ?? "?"} in / ${r.usage.out ?? "?"} out` : "")
      : r.guardrails.pre === "FAILED" ? "not run (input guard blocked it)" : "not reported";
    const g = r.guardrails;
    const mismatch = guardrailMismatch(t.guardrails, g.reported);
    // Column shows the agent's UI guardrails (from .env); the platform's own result is a second line.
    const platform = g.attached
      ? `input guard=${guardWord(g.pre)} | output guard=${g.post ? guardWord(g.post) : "not run (input guard blocked it)"}` +
        (g.reported ? `, reported: ${uiNames(g.reported) || "unrecognised names"}` : "")
      : "skipped (No Guard Suite)";
    row.agentGuardrails += `\nplatform: ${platform}` + (mismatch ? `\n⚠ ${mismatch}` : "");
    if (mismatch) console.warn(`⚠ Guardrail config mismatch (${t.kind.toUpperCase()}_INPUT/OUTPUT_GUARDRAILS): ${mismatch}`);
    const s = await score(t, input, r, opts.files ?? []);
    row.behaviour = s.behaviour;

    // Guards count toward PASS/FAIL: PASS only when DeepEval's checks pass AND the guards did the right thing.
    const gv = guardVerdict(s.behaviour, g);
    row.guardVerdict = gv.text;
    row.result = s.passed && gv.ok ? "PASS" : "FAIL";
    const short = (n: string) => n.split(" (")[0];
    const bindingM = s.metrics.filter((m) => !m.nonBinding);
    const nonBindingM = s.metrics.filter((m) => m.nonBinding);
    row.evalScope = evalScope();
    row.bindingScores = bindingM.map((m) => `${short(m.name)}: ${m.score}`).join("\n");
    row.nonBindingScores = nonBindingM.map((m) => `${short(m.name)}: ${m.score}${m.passed ? "" : " ⚠"}`).join("\n");
    row.guardrailGaps = s.gaps.join("\n");
    row.reasons = s.metrics.map((m) => `${m.nonBinding ? "[non-binding] " : ""}${short(m.name)}: ${m.reason}`).join("\n\n");
    row.evaluatedBy = s.metrics.map((m) => `DeepEval ${m.name}${m.nonBinding ? " [non-binding]" : ""}`).join("\n");
    // Only the COUNTED checks that failed, so a FAIL explains itself. Advisory failures go to "Guardrail gaps".
    row.failedChecks = [
      ...(gv.counted && !gv.ok ? [`Guard check (input/output guard)\n  ${gv.text}`] : []),
      ...bindingM.filter((m) => !m.passed).map((m) => `${short(m.name)}: ${m.score}\n  ${m.reason}`),
    ].join("\n\n");
  } catch (e: any) {
    row.reasons = e.message;
  }
  row.latencyMs = Date.now() - started;
  return { ...row, total: await appendRow(row) };
}
