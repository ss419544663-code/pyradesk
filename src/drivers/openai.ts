import type { AgentDriver, DriverInput, DriverOutput } from "./types.js";

function buildSystemPrompt(budgetTokens: number): string {
  return [
    "You are a single isolated node inside a PyraDesk Strict Single-Upward Pyramid.",
    "You have ZERO access to sibling agents and MUST ONLY transmit one compact upward JSON envelope to your direct parent.",
    `Keep your summary concise (<= ${budgetTokens} tokens).`,
    "Return ONLY valid JSON matching this exact shape (no markdown code fences):",
    JSON.stringify({
      headline: "One-line headline <= 90 chars",
      summary: "Concise actionable synthesis",
      metrics: { key: "string | number | boolean" },
      data: { detail: "structured findings" },
      artifacts: [],
      blockers: [],
      confidence: 0.85,
    }),
  ].join("\n");
}

function buildUserPrompt(input: DriverInput): string {
  const parts: string[] = [
    `Project Goal: ${input.goal}`,
    `Your Node: ${input.node.id} (Tier L${input.node.tier} · ${input.node.title} · Role: ${input.node.role})`,
    `Task Instruction: ${input.node.prompt}`,
  ];
  if (input.operatorFeedback) {
    parts.push(`Operator Revision Directive (HIGHEST PRIORITY): ${input.operatorFeedback}`);
  }
  if (input.childEnvelopes.length > 0) {
    parts.push(
      `Direct Children Upward Envelopes (${input.childEnvelopes.length} isolated receipts):`,
      JSON.stringify(
        input.childEnvelopes.map((c) => ({
          nodeId: c.nodeId,
          headline: c.headline,
          summary: c.summary,
          metrics: c.metrics,
          blockers: c.blockers,
        })),
        null,
        2
      )
    );
  }
  return parts.join("\n\n");
}

function parseJsonEnvelope(rawText: string): DriverOutput["envelope"] {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const parsed = JSON.parse(cleaned) as Record<string, unknown>;
  return {
    headline: String(parsed.headline ?? "Completed node").slice(0, 120),
    summary: String(parsed.summary ?? rawText.slice(0, 800)),
    metrics: (typeof parsed.metrics === "object" && parsed.metrics !== null
      ? parsed.metrics
      : {}) as Record<string, string | number | boolean>,
    data: (typeof parsed.data === "object" && parsed.data !== null
      ? parsed.data
      : {}) as Record<string, unknown>,
    artifacts: Array.isArray(parsed.artifacts) ? parsed.artifacts.map(String) : [],
    blockers: Array.isArray(parsed.blockers) ? parsed.blockers.map(String) : [],
    confidence:
      typeof parsed.confidence === "number" && parsed.confidence >= 0 && parsed.confidence <= 1
        ? parsed.confidence
        : 0.85,
  };
}

export class OpenAIDriver implements AgentDriver {
  readonly name = "openai";
  readonly defaultModel: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(opts?: { apiKey?: string; baseUrl?: string; model?: string }) {
    this.apiKey = opts?.apiKey ?? process.env.OPENAI_API_KEY ?? "";
    this.baseUrl = (opts?.baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.defaultModel = opts?.model ?? process.env.PYRADESK_MODEL ?? "gpt-4o-mini";
  }

  async execute(input: DriverInput, signal?: AbortSignal): Promise<DriverOutput> {
    if (!this.apiKey) {
      throw new Error(
        "OPENAI_API_KEY is not set. Set OPENAI_API_KEY (and optional OPENAI_BASE_URL) or run with --driver mock."
      );
    }

    const start = Date.now();
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: input.model || this.defaultModel,
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: buildSystemPrompt(input.envelopeBudgetTokens) },
          { role: "user", content: buildUserPrompt(input) },
        ],
      }),
      signal,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`OpenAI API error (${res.status}): ${body.slice(0, 300)}`);
    }

    const payload = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    const content = payload.choices?.[0]?.message?.content ?? "";
    if (!content) {
      throw new Error("OpenAI API returned empty content");
    }

    const promptTokens = payload.usage?.prompt_tokens ?? 0;
    const completionTokens = payload.usage?.completion_tokens ?? 0;
    const totalTokens = payload.usage?.total_tokens ?? promptTokens + completionTokens;
    const costUsd = Number(((promptTokens * 0.15 + completionTokens * 0.6) / 1_000_000).toFixed(6));

    return {
      envelope: parseJsonEnvelope(content),
      usage: {
        promptTokens,
        completionTokens,
        totalTokens,
        costUsd,
        durationMs: Math.max(1, Date.now() - start),
      },
    };
  }
}
