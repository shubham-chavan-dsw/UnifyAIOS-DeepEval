import { spawn } from "node:child_process";
import { z, type ZodType } from "zod";
import { DeepEvalBaseLLM, DeepEvalOpenAICompatibleModel, type GenerationResult } from "deepeval/models";

/**
 * Judge switch. Pick the LLM that scores replies, in .env or per run:
 *   JUDGE_PROVIDER=claude-code | openai | openrouter | github | ollama | custom   (default claude-code)
 *   JUDGE_MODEL=<model name>                                                     (default per provider)
 *   CLI override for manual/data runs:  --judge=openrouter:openai/gpt-4o   or  --judge=claude-code:haiku
 */
const PROVIDERS = {
  "claude-code": { model: "sonnet" }, // Claude Code login (org subscription), no key
  openai: { model: "gpt-4.1-mini", baseURL: undefined, keyEnv: "OPENAI_API_KEY" },
  openrouter: { model: "openai/gpt-4.1-mini", baseURL: "https://openrouter.ai/api/v1", keyEnv: "OPENROUTER_API_KEY" },
  github: { model: "openai/gpt-4.1-mini", baseURL: "https://models.github.ai/inference", keyEnv: "GITHUB_TOKEN" }, // GitHub Models (Copilot account)
  ollama: { model: "llama3.1", baseURL: "http://localhost:11434/v1", keyEnv: "" }, // local, free
  custom: { model: "", baseURL: undefined, keyEnv: "JUDGE_API_KEY" }, // any OpenAI-compatible URL in JUDGE_BASE_URL
} as const;
export type JudgeProvider = keyof typeof PROVIDERS;

/** Apply `--judge=provider[:model]` from the command line (call before the first getJudge()). */
export function applyJudgeFlag(args: string[]) {
  const v = args.find((a) => a.startsWith("--judge="))?.slice("--judge=".length);
  if (!v) return;
  const [provider, ...model] = v.split(":");
  process.env.JUDGE_PROVIDER = provider;
  if (model.length) process.env.JUDGE_MODEL = model.join(":");
  else delete process.env.JUDGE_MODEL;
}

let judge: DeepEvalBaseLLM | undefined;
/** The judge every metric uses. Created on first use, so .env and --judge are already applied. */
export function getJudge(): DeepEvalBaseLLM {
  if (judge) return judge;
  const provider = (process.env.JUDGE_PROVIDER?.trim() || "claude-code") as JudgeProvider;
  const cfg = PROVIDERS[provider];
  if (!cfg) throw new Error(`Unknown JUDGE_PROVIDER "${provider}". Use: ${Object.keys(PROVIDERS).join(", ")}`);
  const model = process.env.JUDGE_MODEL?.trim() || cfg.model;

  if (provider === "claude-code") return (judge = new ClaudeCodeJudge(model));

  const c = cfg as { baseURL?: string; keyEnv: string };
  const baseURL = provider === "custom" ? process.env.JUDGE_BASE_URL?.trim() : c.baseURL;
  const apiKey = provider === "ollama" ? "ollama" : process.env[c.keyEnv]?.trim();
  if (provider === "custom" && !baseURL) throw new Error("JUDGE_PROVIDER=custom needs JUDGE_BASE_URL in .env");
  if (!model) throw new Error(`JUDGE_PROVIDER=${provider} needs JUDGE_MODEL in .env`);
  if (!apiKey) throw new Error(`JUDGE_PROVIDER=${provider} needs ${c.keyEnv} in .env`);
  return (judge = new DeepEvalOpenAICompatibleModel({ model, apiKey, baseURL }));
}

/** Short label for reports, e.g. "openrouter:openai/gpt-4o". */
export const judgeLabel = () => {
  const j = getJudge();
  const p = process.env.JUDGE_PROVIDER?.trim() || "claude-code";
  return p === "claude-code" ? j.getModelName() : `${p}:${j.getModelName()}`;
};

/**
 * DeepEval judge that runs on the Claude Code CLI (`claude -p`), using your
 * Claude Code login (org subscription). No API key needed.
 * Pick the model with JUDGE_MODEL (default: sonnet).
 */
export class ClaudeCodeJudge extends DeepEvalBaseLLM {
  constructor(private model = process.env.JUDGE_MODEL ?? "sonnet") {
    super(model);
  }

  getModelName() {
    return `claude-code:${this.model}`;
  }

  async generate<T = string>(prompt: string, schema?: ZodType<T>): Promise<GenerationResult<T>> {
    if (!schema) return { output: (await this.run(prompt)) as T, cost: null };

    const jsonPrompt = `${prompt}\n\nReply with ONLY a JSON object matching this JSON Schema. No prose, no code fences.\n${JSON.stringify(z.toJSONSchema(schema))}`;
    const text = await this.run(jsonPrompt);
    const json = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
    return { output: schema.parse(JSON.parse(json)), cost: null };
  }

  private run(prompt: string): Promise<string> {
    const env = { ...process.env };
    delete env.ANTHROPIC_API_KEY; // force the subscription login, never an API key

    return new Promise((resolve, reject) => {
      const p = spawn(
        "claude",
        ["-p", "--model", this.model, "--output-format", "text", "--tools", "", "--no-session-persistence", "--setting-sources", ""],
        { env }, // no shell: it would drop the empty "" arguments
      );
      let out = "";
      let err = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (err += d));
      p.on("error", reject);
      p.on("close", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`claude exited ${code}: ${err || out}`))));
      p.stdin.end(prompt);
    });
  }
}
