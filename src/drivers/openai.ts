import { MAX_ENVELOPE_SUMMARY_CHARS, parseEnvelopeJson } from "../core/schema.js";
import type { AgentDriver, DriverInput, DriverOutput } from "./types.js";

export interface ModelPricing {
  inputPerMillion: number;
  outputPerMillion: number;
}

/**
 * Known OpenAI model pricing table (USD per 1M tokens).
 * Models absent from this table report `costUsd: null` (unknown) rather than fabricating a cost.
 */
export const DEFAULT_OPENAI_PRICING: Record<string, ModelPricing> = {
  "gpt-4o-mini": { inputPerMillion: 0.15, outputPerMillion: 0.6 },
  "gpt-4o": { inputPerMillion: 2.5, outputPerMillion: 10.0 },
  "gpt-4.1-nano": { inputPerMillion: 0.1, outputPerMillion: 0.4 },
  "gpt-4.1-mini": { inputPerMillion: 0.4, outputPerMillion: 1.6 },
  "gpt-4.1": { inputPerMillion: 2.0, outputPerMillion: 8.0 },
  "o3-mini": { inputPerMillion: 1.1, outputPerMillion: 4.4 },
  "o4-mini": { inputPerMillion: 1.1, outputPerMillion: 4.4 },
  "gpt-5-nano": { inputPerMillion: 0.05, outputPerMillion: 0.4 },
  "gpt-5-mini": { inputPerMillion: 0.25, outputPerMillion: 2.0 },
  "gpt-5": { inputPerMillion: 1.25, outputPerMillion: 10.0 },
};

export function lookupModelPricing(
  model: string,
  customPricing?: Record<string, ModelPricing>,
  isOfficialOpenAI = true
): ModelPricing | null {
  const normalized = model.trim().toLowerCase();
  if (customPricing?.[normalized]) return customPricing[normalized]!;
  if (!isOfficialOpenAI) return null;
  if (DEFAULT_OPENAI_PRICING[normalized]) return DEFAULT_OPENAI_PRICING[normalized]!;
  // Prefix match dated snapshots (e.g. gpt-4o-mini-2024-07-18) longest key first
  const keys = Object.keys(DEFAULT_OPENAI_PRICING).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (normalized.startsWith(`${key}-`)) {
      return DEFAULT_OPENAI_PRICING[key]!;
    }
  }
  return null;
}

export function supportsTemperature(model: string): boolean {
  const m = model.trim().toLowerCase();
  // o1 / o3 / o4 / gpt-5 / gpt-6 reasoning families reject or ignore custom temperature
  return !/^(o\d|gpt-5|gpt-6)/.test(m);
}

export function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.ceil(Number(trimmed) * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return null;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function buildSystemPrompt(budgetTokens: number): string {
  return [
    "You are a single isolated node inside a PyraDesk Strict Single-Upward Pyramid.",
    "You have ZERO access to sibling agents and MUST ONLY transmit one compact upward JSON envelope to your direct parent.",
    `Keep your summary concise (<= ${budgetTokens} tokens, <= ${MAX_ENVELOPE_SUMMARY_CHARS} chars).`,
    "Return ONLY valid JSON matching this exact shape (no markdown code fences):",
    JSON.stringify({
      headline: "One-line headline <= 90 chars",
      summary: "Concise actionable synthesis (non-empty)",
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

export interface OpenAIDriverOptions {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  temperature?: number;
  timeoutMs?: number;
  maxRetries?: number;
  baseRetryDelayMs?: number;
  pricing?: Record<string, ModelPricing>;
}

export class OpenAIDriver implements AgentDriver {
  readonly name = "openai";
  readonly defaultModel: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly temperature?: number;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseRetryDelayMs: number;
  private readonly customPricing?: Record<string, ModelPricing>;

  constructor(opts?: OpenAIDriverOptions) {
    this.apiKey = opts?.apiKey ?? process.env.OPENAI_API_KEY ?? "";
    this.baseUrl = (opts?.baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.defaultModel = opts?.model ?? process.env.PYRADESK_MODEL ?? "gpt-4o-mini";
    this.temperature = opts?.temperature;
    const envTimeout = Number(process.env.PYRADESK_OPENAI_TIMEOUT_MS);
    this.timeoutMs = opts?.timeoutMs ?? (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 90_000);
    this.maxRetries = opts?.maxRetries ?? 3;
    this.baseRetryDelayMs = opts?.baseRetryDelayMs ?? 1000;
    this.customPricing = opts?.pricing;
  }

  async execute(input: DriverInput, signal?: AbortSignal): Promise<DriverOutput> {
    if (!this.apiKey) {
      throw new Error(
        "OPENAI_API_KEY is not set. Set OPENAI_API_KEY (and optional OPENAI_BASE_URL) or run with --driver mock."
      );
    }

    const start = Date.now();
    const model = input.model || this.defaultModel;
    const bodyObj: Record<string, unknown> = {
      model,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: buildSystemPrompt(input.envelopeBudgetTokens) },
        { role: "user", content: buildUserPrompt(input) },
      ],
    };
    if (this.temperature !== undefined && supportsTemperature(model)) {
      bodyObj.temperature = this.temperature;
    }

    let lastError: Error | null = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
      const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

      try {
        const res = await fetch(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(bodyObj),
          signal: combinedSignal,
        });

        if (res.status === 429 || (res.status >= 500 && res.status <= 599)) {
          const text = await res.text().catch(() => "");
          lastError = new Error(`OpenAI API error (${res.status}): ${text.slice(0, 300)}`);
          if (attempt < this.maxRetries) {
            const retryAfter = parseRetryAfterMs(res.headers.get("retry-after"));
            const backoffMs = retryAfter ?? Math.round(this.baseRetryDelayMs * Math.pow(2, attempt));
            await sleepWithSignal(backoffMs, signal);
            continue;
          }
          throw lastError;
        }

        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(`OpenAI API error (${res.status}): ${text.slice(0, 300)}`);
        }

        const payload = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
        };
        const content = payload.choices?.[0]?.message?.content ?? "";
        const maxSummaryChars = Math.min(
          MAX_ENVELOPE_SUMMARY_CHARS,
          Math.max(600, input.envelopeBudgetTokens * 4)
        );
        const envelope = parseEnvelopeJson(content, {
          maxSummaryChars,
          fallbackHeadline: input.node.title,
        });

        const promptTokens = payload.usage?.prompt_tokens ?? 0;
        const completionTokens = payload.usage?.completion_tokens ?? 0;
        const totalTokens = payload.usage?.total_tokens ?? promptTokens + completionTokens;

        const isOfficial = /^https:\/\/api\.openai\.com(\/|$)/i.test(this.baseUrl);
        const pricing = lookupModelPricing(model, this.customPricing, isOfficial);
        const costUsd = pricing
          ? Number(
              ((promptTokens * pricing.inputPerMillion + completionTokens * pricing.outputPerMillion) / 1_000_000).toFixed(6)
            )
          : null;

        return {
          envelope,
          usage: {
            promptTokens,
            completionTokens,
            totalTokens,
            costUsd,
            durationMs: Math.max(1, Date.now() - start),
          },
        };
      } catch (err: unknown) {
        if (signal?.aborted) {
          throw err instanceof Error ? err : new Error("Aborted");
        }
        const e = err instanceof Error ? err : new Error(String(err));
        const isTransient =
          e.name === "TimeoutError" ||
          e.name === "TypeError" ||
          /fetch failed|ECONNRESET|ETIMEDOUT|socket/i.test(e.message);
        if (isTransient && attempt < this.maxRetries) {
          lastError = e;
          const backoffMs = Math.round(this.baseRetryDelayMs * Math.pow(2, attempt));
          await sleepWithSignal(backoffMs, signal);
          continue;
        }
        throw e;
      }
    }

    throw lastError ?? new Error("OpenAI request failed after retries");
  }
}
