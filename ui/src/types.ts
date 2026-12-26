export type NodeStatus = "pending" | "queued" | "running" | "awaiting_gate" | "approved" | "failed";
export type RunStatus = "idle" | "running" | "paused" | "awaiting_gate" | "completed" | "failed";
export type DriverName = "mock" | "openai" | "codex-cli";

export interface BlueprintNode {
  id: string;
  parentId: string | null;
  title: string;
  titleZh?: string;
  role: string;
  roleZh?: string;
  prompt: string;
  gate?: boolean;
  gateReason?: string;
  gateReasonZh?: string;
}

export interface Blueprint {
  id: string;
  name: string;
  nameZh?: string;
  version: string;
  category: string;
  description: string;
  descriptionZh?: string;
  defaultGoal: string;
  defaultGoalZh?: string;
  envelopeBudgetTokens: number;
  nodes: BlueprintNode[];
}

export interface UpwardEnvelope {
  nodeId: string;
  parentId: string | null;
  headline: string;
  summary: string;
  metrics: Record<string, string | number | boolean>;
  data: Record<string, unknown>;
  artifacts: string[];
  blockers: string[];
  confidence: number;
  lateral_messages: 0;
  childrenMerged: number;
  createdAt: string;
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
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    costUsd: number | null;
    durationMs: number;
  } | null;
  error: string | null;
  operatorFeedback: string | null;
  gateNote: string | null;
}

export interface RunEvent {
  id: number;
  runId: string;
  nodeId: string | null;
  type: string;
  message: string;
  timestamp: string;
  payload?: Record<string, unknown>;
}

export interface RunSummary {
  id: string;
  blueprintId: string;
  blueprintName: string;
  blueprintNameZh?: string;
  goal: string;
  driver: DriverName;
  model: string;
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
  totals?: RunSnapshot["totals"];
}

export interface RunSnapshot {
  run: {
    id: string;
    blueprintId: string;
    blueprintName: string;
    blueprintNameZh?: string;
    goal: string;
    driver: DriverName;
    model: string;
    maxConcurrency: number;
    status: RunStatus;
    createdAt: string;
    updatedAt: string;
    completedAt: string | null;
    blueprint: Blueprint;
  };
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
    hasUnknownCost?: boolean;
    lateralMessages: 0;
  };
}
