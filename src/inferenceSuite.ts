import { afterAll, beforeAll, describe, it, expect } from "vitest";
import { precheckGuardrails, precheckStrict } from "./precheck";
import { target, type Kind } from "./client";
import { flushTraces, runOne } from "./run";
import { parseCase, type TestCase } from "./testData";
import { evalScopeLabel } from "./score";

/**
 * Shared suite for AgentInference / TeamInference (npm run agent:test / team:test).
 * Runs ONLY the messages listed in the test file. Files in test-data/ are run separately with agent:data / team:data.
 * Each message goes through runOne, like every other script: report row + Confident AI trace + DeepEval verdict.
 * Skipped when <KIND>_URL is empty or the list is empty.
 */
export function inferenceSuite(name: string, kind: Kind, messages: (string | Partial<TestCase>)[] = []) {
  // A message is plain text, or { input, files } to attach files (looked up in ./, test-data/files/, test-data/)
  const seen = new Set<string>();
  const inputs = messages
    .map((m) => (typeof m === "string" ? parseCase(m) : { input: (m.input ?? "").trim(), files: m.files ?? [] }))
    .filter((c) => c.input && !seen.has(JSON.stringify(c)) && seen.add(JSON.stringify(c)))
    .map((c) => ({ ...c, title: c.files.length ? `${c.input} [files: ${c.files.join(", ")}]` : c.input }));

  describe.skipIf(!process.env[`${kind.toUpperCase()}_URL`]?.trim() || !inputs.length)(name, () => {
    afterAll(() => flushTraces());

    // Guardrail pre-check: warn (or stop, with PRECHECK_GUARDRAILS_STRICT=true) when UI guardrails and .env differ, before any test runs.
    beforeAll(async () => {
      console.warn(`Eval scope: ${evalScopeLabel()}`); // EVAL_SCOPE in .env (agent:test has no command-line options)
      const pf = await precheckGuardrails(target(kind));
      console.warn(pf.message);
      if (pf.status === "mismatch" && precheckStrict())
        throw new Error("Stopped: PRECHECK_GUARDRAILS_STRICT=true. Update guardrails .env and retry.");
      if (pf.status === "unknown" && precheckStrict())
        throw new Error("Stopped: PRECHECK_GUARDRAILS_STRICT=true. UI Guard Suite unconfirmed; check connection and retry.");
    }, 120_000);

    it.each(inputs)("$title", async ({ input, files, title }) => {
      const row = await runOne(target(kind), input, { source: `${kind}:test`, files, keepSession: false });
      console.log(
        `[${row.result}] ${title}  |  agent model: ${row.agentModel.replace("\n", ", ") || "-"}` +
          (row.guardrailGaps ? `\n  ⚠ guardrail gap (not attached in UI): ${row.guardrailGaps.replace(/\n/g, ", ")}` : ""),
      );
      const why =
        row.result === "ERROR"
          ? `ERROR: ${row.reasons}`
          : `DeepEval expected: ${row.behaviour}\n` +
            `Agent model: ${row.agentModel.replace("\n", ", ") || "-"}\n` +
            `Agent reply: ${row.response.slice(0, 200)}\n\n` +
            `FAILED CHECKS:\n${row.failedChecks || "(none)"}\n\n` +
            `Eval scope: ${row.evalScope || "-"}\n` +
            `Binding score: ${row.bindingScores.replace(/\n/g, " | ")}` +
            (row.nonBindingScores ? `\nNon-binding score (not attached, not counted): ${row.nonBindingScores.replace(/\n/g, " | ")}` : "");
      expect(row.result, why).toBe("PASS");
    });
  });
}
