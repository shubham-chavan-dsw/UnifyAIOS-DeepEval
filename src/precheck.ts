import { ask, setUiGuardSuite, type Target } from "./client";
import { uiNames, UI_LABELS, type GuardrailKey } from "./guardrails";

/**
 * Guardrail pre-check: before a run, send ONE harmless message (not scored, not traced, not in the report),
 * read which guardrails the platform says are attached (UI), and compare each suite with <KIND>_INPUT_GUARDRAILS / <KIND>_OUTPUT_GUARDRAILS in .env.
 *
 *   PRECHECK_GUARDRAILS=off            skip it (or --no-precheck on a manual/data run)
 *   PRECHECK_GUARDRAILS_STRICT=true    stop the run on a mismatch or unknown result instead of only warning
 */
export type Precheck = { status: "match" | "mismatch" | "unknown" | "skipped"; message: string };

const PROBE = "Hello";

export const precheckEnabled = () =>
  !process.argv.includes("--no-precheck") && !["off", "false", "0", "no"].includes((process.env.PRECHECK_GUARDRAILS ?? "").trim().toLowerCase());
export const precheckStrict = () => ["on", "true", "1", "yes"].includes((process.env.PRECHECK_GUARDRAILS_STRICT ?? "").trim().toLowerCase());

export async function precheckGuardrails(t: Target): Promise<Precheck> {
  const P = t.kind.toUpperCase();
  const envId = process.env[`${P}_GUARDRAIL_ID`]?.trim();
  if (!precheckEnabled())
    return {
      status: "skipped",
      message: "Guardrail pre-check: skipped" + (envId ? ` (${P}_GUARDRAIL_ID is sent as-is, because the UI Guard Suite was not checked)` : ""),
    };
  try {
    // Probe the UI configuration only: never send guardrail_id here.
    const { guardrail_id: _ignored, ...uiOnlyIds } = t.ids;
    const r = await ask({ ...t, ids: uiOnlyIds }, PROBE, [], { keepSession: false });

    // Guard Suite rule: UI Input/Output Guard Suite set -> UI wins and <P>_GUARDRAIL_ID is ignored;
    // "No Guard Suite" -> <P>_GUARDRAIL_ID (if set) is used.
    const suiteSet = r.guardrails.attached;
    setUiGuardSuite(t.kind, suiteSet);
    const idNote = !envId
      ? ""
      : suiteSet
        ? `\n   ${P}_GUARDRAIL_ID is set but IGNORED: a Guard Suite is configured in the UI, and the UI wins.`
        : `\n   No Guard Suite in the UI: using ${P}_GUARDRAIL_ID from .env.`;

    if (!r.guardrails.reported)
      return {
        status: "unknown",
        message: `Guardrail pre-check: no Guard Suite reported by the UI, so ${P}_INPUT/OUTPUT_GUARDRAILS could not be compared.` + idNote,
      };
    return splitCheck(t, r.guardrails.reportedInput ?? [], r.guardrails.reportedOutput ?? [], idNote);
  } catch (e: any) {
    return { status: "unknown", message: `Guardrail pre-check: could not reach the ${t.kind} (${e.message.slice(0, 160)})` };
  }
}

/** Compare the UI's Input Guard Suite and Output Guard Suite separately with <P>_INPUT_GUARDRAILS / <P>_OUTPUT_GUARDRAILS. */
function splitCheck(t: Target, uiInput: GuardrailKey[], uiOutput: GuardrailKey[], idNote: string): Precheck {
  const P = t.kind.toUpperCase();
  const labels = (keys: GuardrailKey[]) => keys.map((k) => UI_LABELS[k]).join(", ");
  const sides = [
    { name: "Input Guard Suite", key: `${P}_INPUT_GUARDRAILS`, ui: uiInput, env: t.split.input },
    { name: "Output Guard Suite", key: `${P}_OUTPUT_GUARDRAILS`, ui: uiOutput, env: t.split.output },
  ];
  // Exact comparison per suite (no Toxicity exception here: each suite is listed on its own).
  const diff = (s: (typeof sides)[number]) =>
    [
      ...(s.ui.filter((k) => !s.env.includes(k)).length ? [`in UI but not in .env: ${uiNames(s.ui.filter((k) => !s.env.includes(k)))}`] : []),
      ...(s.env.filter((k) => !s.ui.includes(k)).length ? [`in .env but not in UI: ${uiNames(s.env.filter((k) => !s.ui.includes(k)))}`] : []),
    ].join("; ");
  const lines = sides.map((s) => {
    const d = diff(s);
    return d
      ? `   ✗ ${s.name}: UI = ${uiNames(s.ui) || "none"} | .env = ${uiNames(s.env) || "(empty)"}\n     ${d}\n     Fix: ${s.key}=${labels(s.ui)}`
      : `   ✓ ${s.name}: ${uiNames(s.ui) || "none"}`;
  });
  const ok = sides.every((s) => !diff(s));
  return {
    status: ok ? "match" : "mismatch",
    message: (ok ? "Guardrail pre-check: OK" : "⚠ Guardrail pre-check: UI and .env do not match") + idNote + "\n" + lines.join("\n"),
  };
}
