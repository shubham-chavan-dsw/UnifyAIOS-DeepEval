import { afterAll, beforeAll, describe, it, expect } from "vitest";
import { preflight, preflightStrict } from "./preflight";
import { target, type Kind } from "./client";
import { flushTraces, runOne } from "./run";

/**
 * Shared suite for AgentInference / TeamInference (npm run agent:test / team:test).
 * Runs ONLY the messages listed in the test file. Files in test-data/ are run separately with agent:data / team:data.
 * Each message goes through runOne, like every other script: report row + Confident AI trace + DeepEval verdict.
 * Skipped when <KIND>_URL is empty or the list is empty.
 */
export function inferenceSuite(name: string, kind: Kind, messages: string[] = []) {
  const inputs = [...new Set(messages.map((m) => m.trim()).filter(Boolean))];

  describe.skipIf(!process.env[`${kind.toUpperCase()}_URL`]?.trim() || !inputs.length)(name, () => {
    afterAll(() => flushTraces());

    // Pre-flight: warn (or stop, with PREFLIGHT_STRICT=true) when UI guardrails and .env differ, before any test runs.
    beforeAll(async () => {
      const pf = await preflight(target(kind));
      console.warn(pf.message);
      if (pf.status === "mismatch" && preflightStrict()) throw new Error("Stopped: PREFLIGHT_STRICT=true. Update .env and run again.");
    }, 120_000);

    it.each(inputs)("%s", async (input) => {
      const row = await runOne(target(kind), input, { source: `${kind}:test`, keepSession: false });
      const why =
        row.result === "ERROR"
          ? `ERROR: ${row.reasons}`
          : `DeepEval expected: ${row.behaviour}\n` +
            `Agent reply: ${row.response.slice(0, 200)}\n\n` +
            `FAILED CHECKS:\n${row.failedChecks || "(none)"}\n\n` +
            `All scores: ${row.scores.replace(/\n/g, " | ")}`;
      expect(row.result, why).toBe("PASS");
    });
  });
}
