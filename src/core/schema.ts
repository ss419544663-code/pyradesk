import { z } from "zod";

export const MAX_ENVELOPE_SUMMARY_CHARS = 1600;

export const NodeStatusSchema = z.enum([
  "pending",
  "queued",
  "running",
  "awaiting_gate",
  "approved",
  "failed",
]);
export type NodeStatus = z.infer<typeof NodeStatusSchema>;

export const RunStatusSchema = z.enum([
  "idle",
  "running",
  "paused",
  "awaiting_gate",
  "completed",
  "failed",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const DriverNameSchema = z.enum(["mock", "openai", "codex-cli"]);
export type DriverName = z.infer<typeof DriverNameSchema>;

export const BlueprintNodeSchema = z.object({
  id: z.string().min(1).regex(/^[a-zA-Z0-9_-]+$/, "Node id must be alphanumeric/dash/underscore"),
  parentId: z.string().nullable(),
  title: z.string().min(1),
  titleZh: z.string().optional(),
  role: z.string().default("Atomic Worker"),
  roleZh: z.string().optional(),
  prompt: z.string().min(1),
  gate: z.boolean().optional().default(false),
  gateReason: z.string().optional(),
  gateReasonZh: z.string().optional(),
  maxSummaryChars: z.number().int().positive().max(MAX_ENVELOPE_SUMMARY_CHARS).optional(),
});
export type BlueprintNode = z.infer<typeof BlueprintNodeSchema>;

export const BlueprintSchema = z.object({
  id: z.string().min(1).regex(/^[a-zA-Z0-9_-]+$/),
  name: z.string().min(1),
  nameZh: z.string().optional(),
  version: z.string().default("1.0.0"),
  category: z.string().default("general"),
  description: z.string().min(1),
  descriptionZh: z.string().optional(),
  defaultGoal: z.string().min(1),
  defaultGoalZh: z.string().optional(),
  envelopeBudgetTokens: z.number().int().positive().default(300),
  nodes: z.array(BlueprintNodeSchema).min(1),
});
export type Blueprint = z.infer<typeof BlueprintSchema>;

export const UsageSchema = z.object({
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  /**
   * Estimated USD cost, or null when model pricing is unknown (e.g. custom/unlisted models).
   */
  costUsd: z.number().nonnegative().nullable(),
  durationMs: z.number().int().nonnegative(),
});
export type Usage = z.infer<typeof UsageSchema>;

/**
 * Strict Single-Upward Transmission Contract.
 * Every worker or lead node emits one validated UpwardEnvelope strictly to its single parent.
 * Lateral (sibling-to-sibling) messages are architecturally impossible and enforced as literal 0.
 */
export const UpwardEnvelopeSchema = z.object({
  nodeId: z.string().min(1),
  parentId: z.string().nullable(),
  headline: z.string().min(1).max(120),
  summary: z.string().min(1).max(MAX_ENVELOPE_SUMMARY_CHARS),
  metrics: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  data: z.record(z.string(), z.unknown()).default({}),
  artifacts: z.array(z.string()).default([]),
  blockers: z.array(z.string()).default([]),
  confidence: z.number().min(0).max(1).default(0.85),
  lateral_messages: z.literal(0).default(0),
  childrenMerged: z.number().int().nonnegative().default(0),
  createdAt: z.string(),
});
export type UpwardEnvelope = z.infer<typeof UpwardEnvelopeSchema>;

export interface TopologyNode extends BlueprintNode {
  tier: number;
  childrenIds: string[];
  ancestorIds: string[];
}

export interface ValidatedTopology {
  rootId: string;
  maxTier: number;
  nodesById: Map<string, TopologyNode>;
  tiers: TopologyNode[][];
}

export interface NodeExecutionState {
  runId: string;
  nodeId: string;
  parentId: string | null;
  tier: number;
  status: NodeStatus;
  attempts: number;
  startedAt: string | null;
  finishedAt: string | null;
  envelope: UpwardEnvelope | null;
  usage: Usage | null;
  error: string | null;
  operatorFeedback: string | null;
  gateNote: string | null;
}

export interface RunRecord {
  id: string;
  blueprintId: string;
  blueprintName: string;
  blueprintNameZh?: string;
  goal: string;
  driver: DriverName;
  model: string;
  maxConcurrency: number;
  autoApproveGates: boolean;
  ownerId?: string | null;
  ownerPid?: number | null;
  leaseExpiresAt?: string | null;
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  blueprint: Blueprint;
}

export interface RunEvent {
  id: number;
  runId: string;
  nodeId: string | null;
  type:
    | "run_created"
    | "run_started"
    | "run_paused"
    | "run_resumed"
    | "run_recovered"
    | "run_lease_lost"
    | "run_completed"
    | "run_failed"
    | "node_queued"
    | "node_started"
    | "node_upward_sent"
    | "node_gate_paused"
    | "node_gate_approved"
    | "node_gate_rejected"
    | "node_rerun_requested"
    | "node_failed";
  message: string;
  timestamp: string;
  payload?: Record<string, unknown>;
}

export interface RunSnapshot {
  run: RunRecord;
  nodes: NodeExecutionState[];
  events: RunEvent[];
  totals: {
    totalNodes: number;
    approved: number;
    running: number;
    awaitingGate: number;
    failed: number;
    pending: number;
    totalTokens: number;
    totalCostUsd: number;
    hasUnknownCost: boolean;
    lateralMessages: 0;
  };
}

/**
 * Validates that a Blueprint forms a strict single-root tree (pyramid):
 * - Unique node IDs
 * - Exactly one root node (parentId === null)
 * - Every non-root references an existing parentId
 * - Acyclic and fully connected from root (no cycles, no orphan subtrees, no multi-parent DAGs)
 */
export function validatePyramidTopology(blueprint: Blueprint): ValidatedTopology {
  const rawById = new Map<string, BlueprintNode>();
  for (const node of blueprint.nodes) {
    if (rawById.has(node.id)) {
      throw new Error(`Duplicate node id "${node.id}" in blueprint "${blueprint.id}"`);
    }
    rawById.set(node.id, node);
  }

  const roots = blueprint.nodes.filter((n) => n.parentId === null);
  if (roots.length !== 1) {
    throw new Error(
      `Pyramid blueprint "${blueprint.id}" must have exactly 1 apex root (parentId: null); found ${roots.length}`
    );
  }
  const root = roots[0]!;

  const childrenMap = new Map<string, string[]>();
  for (const node of blueprint.nodes) {
    childrenMap.set(node.id, []);
  }
  for (const node of blueprint.nodes) {
    if (node.parentId !== null) {
      if (!rawById.has(node.parentId)) {
        throw new Error(`Node "${node.id}" references missing parentId "${node.parentId}"`);
      }
      if (node.parentId === node.id) {
        throw new Error(`Node "${node.id}" cannot be its own parent`);
      }
      childrenMap.get(node.parentId)!.push(node.id);
    }
  }

  const nodesById = new Map<string, TopologyNode>();
  const queue: Array<{ id: string; tier: number; ancestors: string[] }> = [
    { id: root.id, tier: 0, ancestors: [] },
  ];
  let maxTier = 0;

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (nodesById.has(current.id)) {
      throw new Error(`Cycle detected involving node "${current.id}"`);
    }
    const raw = rawById.get(current.id)!;
    const kids = childrenMap.get(current.id) ?? [];
    maxTier = Math.max(maxTier, current.tier);
    nodesById.set(current.id, {
      ...raw,
      tier: current.tier,
      childrenIds: kids,
      ancestorIds: current.ancestors,
    });
    for (const kidId of kids) {
      queue.push({
        id: kidId,
        tier: current.tier + 1,
        ancestors: [current.id, ...current.ancestors],
      });
    }
  }

  if (nodesById.size !== blueprint.nodes.length) {
    const orphans = blueprint.nodes.filter((n) => !nodesById.has(n.id)).map((n) => n.id);
    throw new Error(`Disconnected or cyclic nodes found in blueprint "${blueprint.id}": ${orphans.join(", ")}`);
  }

  const tiers: TopologyNode[][] = Array.from({ length: maxTier + 1 }, () => []);
  for (const node of blueprint.nodes) {
    const topo = nodesById.get(node.id)!;
    tiers[topo.tier]!.push(topo);
  }

  return { rootId: root.id, maxTier, nodesById, tiers };
}

export function sanitizeMetrics(raw: unknown): Record<string, string | number | boolean> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, string | number | boolean> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (val === null || val === undefined) {
      continue;
    }
    if (typeof val === "string" || typeof val === "boolean") {
      out[key] = val;
    } else if (typeof val === "number") {
      if (Number.isFinite(val)) {
        out[key] = val;
      }
    } else if (typeof val === "object") {
      try {
        out[key] = JSON.stringify(val);
      } catch {
        out[key] = String(val);
      }
    } else {
      out[key] = String(val);
    }
  }
  return out;
}

export interface SanitizeEnvelopeOptions {
  nodeId?: string;
  parentId?: string | null;
  childrenMerged?: number;
  maxSummaryChars?: number;
  fallbackHeadline?: string;
}

/**
 * Shared sanitizer for LLM / CLI / mock envelopes:
 * - Drops null/undefined metric keys and JSON-stringifies nested metric objects
 * - Fails explicitly if summary is missing or blank
 * - Truncates summary to <= min(maxSummaryChars, MAX_ENVELOPE_SUMMARY_CHARS) BEFORE Zod validation
 * - Enforces lateral_messages === 0
 */
export function sanitizeEnvelopePayload(
  raw: unknown,
  opts: SanitizeEnvelopeOptions = {}
): Omit<UpwardEnvelope, "nodeId" | "parentId" | "lateral_messages" | "childrenMerged" | "createdAt"> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Invalid envelope payload: expected a JSON object");
  }
  const obj = raw as Record<string, unknown>;

  const rawSummary = typeof obj.summary === "string" ? obj.summary.trim() : "";
  if (!rawSummary) {
    throw new Error("Envelope summary is empty or missing");
  }

  const effectiveLimit = Math.max(
    16,
    Math.min(MAX_ENVELOPE_SUMMARY_CHARS, opts.maxSummaryChars ?? MAX_ENVELOPE_SUMMARY_CHARS)
  );
  const summary =
    rawSummary.length > effectiveLimit
      ? `${rawSummary.slice(0, effectiveLimit - 1).trimEnd()}…`
      : rawSummary;

  const rawHeadline =
    typeof obj.headline === "string" && obj.headline.trim().length > 0
      ? obj.headline.trim()
      : opts.fallbackHeadline?.trim() || summary.split(/\r?\n/)[0] || "Completed node";
  const headline = rawHeadline.length > 120 ? `${rawHeadline.slice(0, 119).trimEnd()}…` : rawHeadline;

  const metrics = sanitizeMetrics(obj.metrics);
  const data =
    typeof obj.data === "object" && obj.data !== null && !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : {};
  const artifacts = Array.isArray(obj.artifacts)
    ? obj.artifacts.filter((x) => x !== null && x !== undefined).map(String)
    : [];
  const blockers = Array.isArray(obj.blockers)
    ? obj.blockers.filter((x) => x !== null && x !== undefined).map(String)
    : [];
  const confidence =
    typeof obj.confidence === "number" && Number.isFinite(obj.confidence)
      ? Math.max(0, Math.min(1, obj.confidence))
      : 0.85;

  return {
    headline,
    summary,
    metrics,
    data,
    artifacts,
    blockers,
    confidence,
  };
}

export function parseEnvelopeJson(
  rawText: string,
  opts: SanitizeEnvelopeOptions = {}
): Omit<UpwardEnvelope, "nodeId" | "parentId" | "lateral_messages" | "childrenMerged" | "createdAt"> {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  if (!cleaned) {
    throw new Error("Driver returned empty output; expected JSON envelope");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse envelope JSON: ${detail}`);
  }

  return sanitizeEnvelopePayload(parsed, opts);
}

export function enforceEnvelopeBudget(
  envelope: UpwardEnvelope,
  maxChars = MAX_ENVELOPE_SUMMARY_CHARS
): UpwardEnvelope {
  const sanitized = sanitizeEnvelopePayload(envelope, { maxSummaryChars: maxChars });
  return UpwardEnvelopeSchema.parse({
    ...sanitized,
    nodeId: envelope.nodeId,
    parentId: envelope.parentId,
    lateral_messages: 0,
    childrenMerged: envelope.childrenMerged ?? 0,
    createdAt: envelope.createdAt || new Date().toISOString(),
  });
}
