import { execFile } from "node:child_process";
import type { AgentDriver, DriverInput, DriverOutput } from "./types.js";

function runCodexExec(
  bin: string,
  prompt: string,
  model: string,
  signal?: AbortSignal
): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = ["exec", "--skip-git-repo-check"];
    if (model && model !== "codex-default") {
      args.push("-m", model);
    }
    args.push(prompt);

    const child = execFile(
      bin,
      args,
      {
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        signal,
      },
      (err, stdout, stderr) => {
        if (err) {
          const hint =
            (err as NodeJS.ErrnoException).code === "ENOENT"
              ? `Codex CLI ("${bin}") was not found in PATH. Install @openai/codex or switch driver to mock / openai.`
              : `Codex CLI failed: ${stderr?.trim() || err.message}`;
          reject(new Error(hint));
          return;
        }
        resolve(stdout);
      }
    );
    child.stdin?.end();
  });
}

function extractEnvelopeFromStdout(stdout: string, title: string): DriverOutput["envelope"] {
  const trimmed = stdout.trim();
  const match = trimmed.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      const obj = JSON.parse(match[0]) as Record<string, unknown>;
      return {
        headline: String(obj.headline ?? title).slice(0, 120),
        summary: String(obj.summary ?? trimmed.slice(0, 900)),
        metrics: (typeof obj.metrics === "object" && obj.metrics !== null
          ? obj.metrics
          : {}) as Record<string, string | number | boolean>,
        data: (typeof obj.data === "object" && obj.data !== null
          ? obj.data
          : {}) as Record<string, unknown>,
        artifacts: Array.isArray(obj.artifacts) ? obj.artifacts.map(String) : [],
        blockers: Array.isArray(obj.blockers) ? obj.blockers.map(String) : [],
        confidence: typeof obj.confidence === "number" ? obj.confidence : 0.85,
      };
    } catch {
      // Fallback to raw summary below
    }
  }
  return {
    headline: `${title} — Codex completed`.slice(0, 120),
    summary: trimmed.slice(0, 1000) || "Completed via Codex CLI.",
    metrics: { runner: "codex-cli" },
    data: {},
    artifacts: [],
    blockers: [],
    confidence: 0.8,
  };
}

export class CodexCliDriver implements AgentDriver {
  readonly name = "codex-cli";
  readonly defaultModel: string;
  private readonly bin: string;

  constructor(opts?: { bin?: string; model?: string }) {
    this.bin = opts?.bin ?? process.env.PYRADESK_CODEX_BIN ?? "codex";
    this.defaultModel = opts?.model ?? process.env.PYRADESK_CODEX_MODEL ?? "codex-default";
  }

  async execute(input: DriverInput, signal?: AbortSignal): Promise<DriverOutput> {
    const start = Date.now();
    const prompt = [
      `PyraDesk Isolated Node [${input.node.id} · L${input.node.tier} · ${input.node.title}]`,
      `Goal: ${input.goal}`,
      `Instruction: ${input.node.prompt}`,
      input.operatorFeedback ? `Operator Feedback: ${input.operatorFeedback}` : "",
      input.childEnvelopes.length > 0
        ? `Direct Children Envelopes:\n${JSON.stringify(input.childEnvelopes, null, 2)}`
        : "",
      `Respond ONLY with a compact JSON object: {"headline","summary","metrics":{},"data":{},"artifacts":[],"blockers":[],"confidence":0.85}. Keep summary <= ${input.envelopeBudgetTokens} tokens.`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const stdout = await runCodexExec(this.bin, prompt, input.model || this.defaultModel, signal);
    const envelope = extractEnvelopeFromStdout(stdout, input.node.title);
    const estTokens = Math.ceil((prompt.length + stdout.length) / 4);

    return {
      envelope,
      usage: {
        promptTokens: Math.ceil(prompt.length / 4),
        completionTokens: Math.ceil(stdout.length / 4),
        totalTokens: estTokens,
        costUsd: 0,
        durationMs: Math.max(1, Date.now() - start),
      },
    };
  }
}
