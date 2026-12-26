import type { UpwardEnvelope, Usage } from "../core/schema.js";

export interface DriverInput {
  runId: string;
  blueprintId: string;
  goal: string;
  model: string;
  envelopeBudgetTokens: number;
  node: {
    id: string;
    parentId: string | null;
    tier: number;
    title: string;
    titleZh?: string;
    role: string;
    prompt: string;
    gate?: boolean;
  };
  /**
   * Direct children's approved UpwardEnvelopes ONLY.
   * Sibling and cousin nodes are intentionally excluded by the scheduler.
   */
  childEnvelopes: UpwardEnvelope[];
  operatorFeedback: string | null;
}

export interface DriverOutput {
  envelope: Omit<UpwardEnvelope, "nodeId" | "parentId" | "lateral_messages" | "childrenMerged" | "createdAt">;
  usage: Usage;
}

export interface AgentDriver {
  readonly name: string;
  readonly defaultModel: string;
  execute(input: DriverInput, signal?: AbortSignal): Promise<DriverOutput>;
}
