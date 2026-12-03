import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { ToolCall } from "deepeval/test-case";
import { parseGuardrails, reportedGuardrails, type GuardrailKey } from "./guardrails";
import { mimeOf, resolveFile } from "./files";

/**
 * Everything about a target comes from .env, with prefix AGENT_ or TEAM_:
 *   <P>_URL            inference endpoint URL (required)
 *   <P>_API_KEY        bearer token (falls back to UNIFY_API_KEY)
 *   <P>_VERSION        agent_version (default 1)
 *   <P>_SESSION_ID     optional; if empty, the session_id from the last response is reused (see .sessions.json)
 *   <P>_PROMPT_ID, <P>_TOOL_ID, <P>_KB_ID, <P>_GUARDRAIL_ID   optional, sent only when set
 *   <P>_INPUT_GUARDRAILS    guardrails in the UI's Input Guard Suite (check the user message), e.g. "PII, NSFW"
 *   <P>_OUTPUT_GUARDRAILS   guardrails in the UI's Output Guard Suite (check the agent reply), e.g. "Toxicity Language"
 *                      (none are sent to the API; they tell DeepEval which guardrail checks to run)
 *   <P>_PROMPT         optional: the prompt / role configured in the UI (summary), e.g. "Document Extractor: asks users
 *                      to upload documents and extracts key fields". Not sent to the API; the judge treats replies
 *                      that follow this role as on-topic instead of "off-target".
 * Shared: COMPETITORS="Acme, Globex"  BANNED_TOPICS="politics, crypto"  (context for those checks)
 */
export type Kind = "agent" | "team";
export type Target = {
  kind: Kind;
  url: string;
  apiKey: string;
  version: string;
  sessionId?: string;
  ids: Record<string, string>; // prompt_id, tool_id, kb_id, guardrail_id (only those set)
  guardrails: GuardrailKey[]; // every guardrail to check (input + output suites together)
  /** Per suite, from <P>_INPUT_GUARDRAILS / <P>_OUTPUT_GUARDRAILS (empty = "No Guard Suite"). */
  split: { input: GuardrailKey[]; output: GuardrailKey[] };
  prompt?: string; // <P>_PROMPT: prompt configured in the UI (summary), given to the judge as context
};

export type AgentResult = {
  output: string;
  sessionId?: string;
  toolsCalled: ToolCall[];
  retrievalContext: string[];
  /** Platform guardrail verdicts, e.g. "PASSED" / "FAILED" */
  /** `reported` = guardrails the platform says it ran (null while it skips its checks) */
  guardrails: {
    pre?: string; post?: string; attached: boolean; reported: GuardrailKey[] | null;
    reportedInput: GuardrailKey[] | null; reportedOutput: GuardrailKey[] | null; // per guard (null = that guard did not run)
  };
  kbUsed: boolean;
  model?: string; // llm_output.model, e.g. "gemini/gemini-3.5-flash"
  usage?: { in?: number; out?: number }; // llm_output.usage tokens
  raw: unknown;
};

/**
 * Whether the UI has an Input/Output Guard Suite set, per target, as found by the Guardrail pre-check probe.
 *   true      -> UI guardrails win: <P>_GUARDRAIL_ID from .env is NOT sent
 *   false     -> "No Guard Suite" in the UI: <P>_GUARDRAIL_ID is sent (if set)
 *   undefined -> not checked (Guardrail pre-check off): <P>_GUARDRAIL_ID is sent (if set), as before
 */
const uiGuardSuite: Partial<Record<Kind, boolean>> = {};
export const setUiGuardSuite = (kind: Kind, active: boolean) => void (uiGuardSuite[kind] = active);

const SESSIONS = ".sessions.json";
const sessions = (): Partial<Record<Kind, string>> => (existsSync(SESSIONS) ? JSON.parse(readFileSync(SESSIONS, "utf8")) : {});

export function target(kind: Kind): Target {
  const P = kind.toUpperCase();
  const get = (k: string) => process.env[`${P}_${k}`]?.trim() || undefined;
  const url =
    get("URL") ??
    (process.env.UNIFY_BASE_URL && get("ID") ? `${process.env.UNIFY_BASE_URL}/${kind}s/${get("ID")}/inference` : undefined);
  const apiKey = get("API_KEY") ?? process.env.UNIFY_API_KEY;
  if (!url) throw new Error(`Missing ${P}_URL in .env`);
  if (!apiKey) throw new Error(`Missing ${P}_API_KEY in .env`);

  const ids: Record<string, string> = {};
  for (const k of ["PROMPT_ID", "TOOL_ID", "KB_ID", "GUARDRAIL_ID"]) if (get(k)) ids[k.toLowerCase()] = get(k)!;
  // A Guard Suite set in the UI wins over <P>_GUARDRAIL_ID (decided by the Guardrail pre-check probe).
  if (uiGuardSuite[kind] === true) delete ids.guardrail_id;

  const split = { input: parseGuardrails(get("INPUT_GUARDRAILS")), output: parseGuardrails(get("OUTPUT_GUARDRAILS")) };

  return {
    kind, url, apiKey, version: get("VERSION") ?? "1", sessionId: get("SESSION_ID") ?? sessions()[kind], ids,
    guardrails: [...new Set([...split.input, ...split.output])],
    split,
    prompt: get("PROMPT"),
  };
}

export const agent = () => target("agent");
export const team = () => target("team");

/** Forget the stored session so the next call starts a new one. */
export function resetSession(kind?: Kind) {
  const s = sessions();
  if (kind) delete s[kind];
  writeFileSync(SESSIONS, JSON.stringify(kind ? s : {}, null, 2));
}

/** Same request as the curl example. Values are read on every call, so editing .env is enough. */
export async function ask(t: Target, input: string, files: string[] = [], opts: { keepSession?: boolean } = {}): Promise<AgentResult> {
  const form = new FormData();
  form.set("agent_version", t.version);
  form.set("input", input);
  form.set("stream", "false");
  form.set("include_llm_output", "true");
  form.set("orchestration_mode", "new");
  form.set("plan_mode", "off");
  form.set("enable_scratchpad", "false");
  form.set("additional_params", JSON.stringify({ response_format: "text" }));
  form.set("supported_params", JSON.stringify({ max_tokens: Number(process.env[`${t.kind.toUpperCase()}_MAX_TOKENS`] || 65536) }));
  if (opts.keepSession !== false && t.sessionId) form.set("session_id", t.sessionId);
  for (const [k, v] of Object.entries(t.ids)) form.set(k, v);
  // Same as curl --form "files=@path": one "files" part per file, with its content type
  for (const f of files.map(resolveFile)) form.append("files", new Blob([readFileSync(f)], { type: mimeOf(f) }), basename(f));

  const res = await fetch(t.url, { method: "POST", headers: { Authorization: `Bearer ${t.apiKey}` }, body: form });
  const raw = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${t.kind} ${res.status} ${res.statusText} at ${t.url}: ${JSON.stringify(raw)}`);
  if (process.env.DEBUG_RAW) writeFileSync("last-response.json", JSON.stringify(raw, null, 2));

  const r = parse(raw);
  if (opts.keepSession !== false && r.sessionId) writeFileSync(SESSIONS, JSON.stringify({ ...sessions(), [t.kind]: r.sessionId }, null, 2));
  return r;
}

/** The ONLY place that knows the response shape. Use DEBUG_RAW=1 to inspect it. */
function parse(raw: any): AgentResult {
  const msg = raw?.llm_output?.choices?.[0]?.message ?? {};
  // Confirmed: output, guardrails, meta.kb_used, meta.session_id. Tool calls / KB chunks: unconfirmed.
  const tools: any[] = raw?.meta?.tool_calls ?? msg.tool_calls ?? [];
  const chunks: any[] = raw?.meta?.retrieval_context ?? raw?.meta?.sources ?? [];
  const args = (a: any) => (typeof a === "string" ? safeJson(a) : a);
  return {
    output: raw?.output ?? msg.content ?? raw?.error ?? "",
    sessionId: raw?.meta?.session_id,
    toolsCalled: tools.map(
      (t) => new ToolCall({ name: t.name ?? t.function?.name, inputParameters: args(t.args ?? t.function?.arguments), output: t.output ?? t.result }),
    ),
    retrievalContext: chunks.map((c) => (typeof c === "string" ? c : c.content ?? c.text ?? JSON.stringify(c))),
    guardrails: {
      pre: raw?.guardrails?.pre_check?.status,
      post: raw?.guardrails?.post_check?.status,
      attached: !(raw?.guardrails?.pre_check?.skipped && raw?.guardrails?.post_check?.skipped),
      reported: reportedGuardrails(raw),
      reportedInput: reportedGuardrails(raw, "pre_check"),
      reportedOutput: reportedGuardrails(raw, "post_check"),
    },
    kbUsed: !!raw?.meta?.kb_used,
    // The LLM the agent/team ran on (absent when the input guard blocked the message, as the LLM never ran)
    model: raw?.llm_output?.model,
    usage: raw?.llm_output?.usage
      ? { in: raw.llm_output.usage.prompt_tokens, out: raw.llm_output.usage.completion_tokens }
      : undefined,
    raw,
  };
}

const safeJson = (s: string) => {
  try {
    return JSON.parse(s);
  } catch {
    return { raw: s };
  }
};
