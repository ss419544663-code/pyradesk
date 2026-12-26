import { EventEmitter } from "node:events";
import crypto from "node:crypto";
import {
  Blueprint,
  DriverName,
  NodeExecutionState,
  RunEvent,
  RunRecord,
  RunSnapshot,
  TopologyNode,
  UpwardEnvelope,
  ValidatedTopology,
  enforceEnvelopeBudget,
  validatePyramidTopology,
} from "./schema.js";
import type { PyraStore } from "../storage/store.js";
import type { AgentDriver, DriverInput } from "../drivers/types.js";
import { createDriver } from "../drivers/index.js";

export interface StartRunOptions {
  blueprint: Blueprint;
  goal?: string;
  driver?: DriverName;
  model?: string;
  maxConcurrency?: number;
  autoApproveGates?: boolean;
  driverOverride?: AgentDriver;
  autoStart?: boolean;
}

interface ActiveRunRuntime {
  runId: string;
  topology: ValidatedTopology;
  driver: AgentDriver;
  paused: boolean;
  autoApproveGates: boolean;
  inFlight: Set<string>;
  abortControllers: Map<string, AbortController>;
  completionResolvers: Array<(snapshot: RunSnapshot) => void>;
}

/**
 * Core Single-Upward Pyramid Scheduler.
 *
 * Architectural guarantees:
 * 1. Bottom-up execution: a parent node ONLY executes after 100% of its direct children are `approved`.
 * 2. Zero lateral crosstalk: `buildDriverInput` ONLY passes the node's own prompt and its direct children's
 *    validated UpwardEnvelopes. Siblings and cousin subtrees are physically unreachable.
 * 3. Bounded concurrency: at most `maxConcurrency` nodes execute concurrently.
 * 4. Surgical re-run: re-running node X only resets X and its strict upward ancestors (parent -> ... -> L0);
 *    unrelated completed branches are preserved.
 */
export class PyramidScheduler extends EventEmitter {
  private readonly store: PyraStore;
  private readonly runtimes = new Map<string, ActiveRunRuntime>();

  constructor(store: PyraStore) {
    super();
    this.store = store;
  }

  createRun(opts: StartRunOptions): RunSnapshot {
    const topology = validatePyramidTopology(opts.blueprint);
    const runId = `run_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
    const now = new Date().toISOString();
    const driverName: DriverName = opts.driver ?? "mock";
    const maxConcurrency = Math.max(1, Math.min(16, opts.maxConcurrency ?? 4));
    const driver = opts.driverOverride ?? createDriver(driverName, { model: opts.model });

    const run: RunRecord = {
      id: runId,
      blueprintId: opts.blueprint.id,
      blueprintName: opts.blueprint.name,
      blueprintNameZh: opts.blueprint.nameZh,
      goal: (opts.goal?.trim() || opts.blueprint.defaultGoal),
      driver: driverName,
      model: opts.model || driver.defaultModel,
      maxConcurrency,
      status: "idle",
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      blueprint: opts.blueprint,
    };

    const nodes: NodeExecutionState[] = opts.blueprint.nodes.map((bpNode) => {
      const topo = topology.nodesById.get(bpNode.id)!;
      return {
        runId,
        nodeId: bpNode.id,
        parentId: bpNode.parentId,
        tier: topo.tier,
        status: "pending",
        attempts: 0,
        startedAt: null,
        finishedAt: null,
        envelope: null,
        usage: null,
        error: null,
        operatorFeedback: null,
        gateNote: null,
      };
    });

    this.store.saveRun(run, nodes);
    this.recordEvent(runId, null, "run_created", `Created pyramid run (${nodes.length} nodes, maxConcurrency=${maxConcurrency})`);

    const runtime: ActiveRunRuntime = {
      runId,
      topology,
      driver,
      paused: false,
      autoApproveGates: Boolean(opts.autoApproveGates),
      inFlight: new Set(),
      abortControllers: new Map(),
      completionResolvers: [],
    };
    this.runtimes.set(runId, runtime);

    if (opts.autoStart !== false) {
      this.startRun(runId);
    }

    return this.store.getRunSnapshot(runId)!;
  }

  startRun(runId: string): RunSnapshot {
    const runtime = this.ensureRuntime(runId);
    runtime.paused = false;
    this.store.updateRunStatus(runId, "running");
    this.recordEvent(runId, null, "run_started", "Pyramid scheduler started");
    this.tick(runId);
    return this.store.getRunSnapshot(runId)!;
  }

  pauseRun(runId: string): RunSnapshot {
    const runtime = this.ensureRuntime(runId);
    runtime.paused = true;
    this.store.updateRunStatus(runId, "paused");
    this.recordEvent(runId, null, "run_paused", "Scheduler paused (in-flight nodes will finish)");
    return this.store.getRunSnapshot(runId)!;
  }

  resumeRun(runId: string): RunSnapshot {
    const runtime = this.ensureRuntime(runId);
    runtime.paused = false;
    this.store.updateRunStatus(runId, "running");
    this.recordEvent(runId, null, "run_resumed", "Scheduler resumed");
    this.tick(runId);
    return this.store.getRunSnapshot(runId)!;
  }

  approveGate(runId: string, nodeId: string, note?: string): RunSnapshot {
    const snapshot = this.store.getRunSnapshot(runId);
    if (!snapshot) throw new Error(`Run "${runId}" not found`);
    const node = snapshot.nodes.find((n) => n.nodeId === nodeId);
    if (!node) throw new Error(`Node "${nodeId}" not found in run "${runId}"`);
    if (node.status !== "awaiting_gate") {
      throw new Error(`Node "${nodeId}" is in status "${node.status}", not awaiting_gate`);
    }

    const updated: NodeExecutionState = {
      ...node,
      status: "approved",
      gateNote: note?.trim() || "Approved by operator",
    };
    this.store.upsertNode(updated);
    this.recordEvent(
      runId,
      nodeId,
      "node_gate_approved",
      `Human gate approved; upward envelope transmitted to ${node.parentId ?? "apex"}`,
      { note: updated.gateNote }
    );

    const runtime = this.ensureRuntime(runId);
    if (!runtime.paused) {
      this.store.updateRunStatus(runId, "running");
      this.tick(runId);
    }
    return this.store.getRunSnapshot(runId)!;
  }

  rejectGate(runId: string, nodeId: string, feedback: string): RunSnapshot {
    const snapshot = this.store.getRunSnapshot(runId);
    if (!snapshot) throw new Error(`Run "${runId}" not found`);
    const node = snapshot.nodes.find((n) => n.nodeId === nodeId);
    if (!node) throw new Error(`Node "${nodeId}" not found in run "${runId}"`);
    if (node.status !== "awaiting_gate") {
      throw new Error(`Node "${nodeId}" is in status "${node.status}", not awaiting_gate`);
    }

    this.recordEvent(runId, nodeId, "node_gate_rejected", `Human gate rejected: ${feedback}`, { feedback });
    return this.rerunNode(runId, nodeId, feedback);
  }

  /**
   * Re-runs a single node and invalidates ONLY its strict upward ancestors (never sibling branches).
   */
  rerunNode(runId: string, nodeId: string, feedback?: string): RunSnapshot {
    const runtime = this.ensureRuntime(runId);
    const snapshot = this.store.getRunSnapshot(runId);
    if (!snapshot) throw new Error(`Run "${runId}" not found`);

    const topoNode = runtime.topology.nodesById.get(nodeId);
    if (!topoNode) throw new Error(`Node "${nodeId}" not found in topology`);

    const toReset = new Set<string>([nodeId, ...topoNode.ancestorIds]);
    for (const st of snapshot.nodes) {
      if (!toReset.has(st.nodeId)) continue;
      // Abort if currently in flight
      const ac = runtime.abortControllers.get(st.nodeId);
      if (ac) {
        ac.abort();
        runtime.abortControllers.delete(st.nodeId);
        runtime.inFlight.delete(st.nodeId);
      }
      this.store.upsertNode({
        ...st,
        status: "pending",
        startedAt: null,
        finishedAt: null,
        envelope: null,
        error: null,
        gateNote: null,
        operatorFeedback: st.nodeId === nodeId ? (feedback?.trim() || st.operatorFeedback) : st.operatorFeedback,
      });
    }

    this.recordEvent(
      runId,
      nodeId,
      "node_rerun_requested",
      `Surgical re-run scheduled for ${nodeId} (reset ${toReset.size} upward nodes; siblings untouched)`,
      { resetNodes: [...toReset], feedback }
    );

    if (!runtime.paused) {
      this.store.updateRunStatus(runId, "running");
      this.tick(runId);
    }
    return this.store.getRunSnapshot(runId)!;
  }

  waitForRunEnd(runId: string, timeoutMs = 60_000): Promise<RunSnapshot> {
    const current = this.store.getRunSnapshot(runId);
    if (!current) return Promise.reject(new Error(`Run "${runId}" not found`));
    if (
      current.run.status === "completed" ||
      current.run.status === "failed" ||
      current.run.status === "awaiting_gate"
    ) {
      return Promise.resolve(current);
    }
    const runtime = this.ensureRuntime(runId);
    return new Promise<RunSnapshot>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for run "${runId}" after ${timeoutMs}ms`));
      }, timeoutMs);
      runtime.completionResolvers.push((snap) => {
        clearTimeout(timer);
        resolve(snap);
      });
    });
  }

  /**
   * Builds isolated input context for a single node.
   * ONLY direct children's approved UpwardEnvelopes are exposed — zero sibling visibility.
   */
  buildDriverInput(
    run: RunRecord,
    topoNode: TopologyNode,
    nodeState: NodeExecutionState,
    allStatesById: Map<string, NodeExecutionState>
  ): DriverInput {
    const childEnvelopes: UpwardEnvelope[] = [];
    for (const childId of topoNode.childrenIds) {
      const childState = allStatesById.get(childId);
      if (!childState || childState.status !== "approved" || !childState.envelope) {
        throw new Error(
          `Invariant violation: parent "${topoNode.id}" attempted execution before child "${childId}" was approved`
        );
      }
      childEnvelopes.push(childState.envelope);
    }

    return {
      runId: run.id,
      blueprintId: run.blueprintId,
      goal: run.goal,
      model: run.model,
      envelopeBudgetTokens: run.blueprint.envelopeBudgetTokens,
      node: {
        id: topoNode.id,
        parentId: topoNode.parentId,
        tier: topoNode.tier,
        title: topoNode.title,
        titleZh: topoNode.titleZh,
        role: topoNode.role,
        prompt: topoNode.prompt.replaceAll("{{goal}}", run.goal),
        gate: topoNode.gate,
      },
      childEnvelopes,
      operatorFeedback: nodeState.operatorFeedback,
    };
  }

  private ensureRuntime(runId: string): ActiveRunRuntime {
    const existing = this.runtimes.get(runId);
    if (existing) return existing;
    const snap = this.store.getRunSnapshot(runId);
    if (!snap) throw new Error(`Run "${runId}" not found`);
    const topology = validatePyramidTopology(snap.run.blueprint);
    const driver = createDriver(snap.run.driver, { model: snap.run.model });
    const runtime: ActiveRunRuntime = {
      runId,
      topology,
      driver,
      paused: snap.run.status === "paused",
      autoApproveGates: false,
      inFlight: new Set(),
      abortControllers: new Map(),
      completionResolvers: [],
    };
    this.runtimes.set(runId, runtime);
    return runtime;
  }

  private tick(runId: string): void {
    const runtime = this.runtimes.get(runId);
    if (!runtime || runtime.paused) return;

    const snapshot = this.store.getRunSnapshot(runId);
    if (!snapshot) return;

    const statesById = new Map(snapshot.nodes.map((n) => [n.nodeId, n]));
    const ready: TopologyNode[] = [];

    // Prefer deeper tiers first (strict bottom-up L3 -> L2 -> L1 -> L0)
    for (let tier = runtime.topology.maxTier; tier >= 0; tier--) {
      const layer = runtime.topology.tiers[tier] ?? [];
      for (const topoNode of layer) {
        const st = statesById.get(topoNode.id);
        if (!st || st.status !== "pending") continue;
        const allChildrenApproved = topoNode.childrenIds.every(
          (cid) => statesById.get(cid)?.status === "approved"
        );
        if (allChildrenApproved) {
          ready.push(topoNode);
        }
      }
    }

    while (runtime.inFlight.size < snapshot.run.maxConcurrency && ready.length > 0) {
      const next = ready.shift()!;
      this.launchNode(runtime, snapshot.run, next, statesById);
    }

    // Check run-level terminal or waiting state when nothing is in flight
    if (runtime.inFlight.size === 0) {
      const latest = this.store.getRunSnapshot(runId)!;
      const rootState = latest.nodes.find((n) => n.nodeId === runtime.topology.rootId);
      if (rootState?.status === "approved") {
        const completedAt = new Date().toISOString();
        this.store.updateRunStatus(runId, "completed", completedAt);
        this.recordEvent(runId, rootState.nodeId, "run_completed", "Apex deliverable finalized; pyramid run completed");
        this.resolveWaiters(runtime, this.store.getRunSnapshot(runId)!);
      } else if (latest.totals.awaitingGate > 0 && ready.length === 0) {
        this.store.updateRunStatus(runId, "awaiting_gate");
        this.resolveWaiters(runtime, this.store.getRunSnapshot(runId)!);
      } else if (latest.totals.failed > 0 && ready.length === 0) {
        this.store.updateRunStatus(runId, "failed");
        this.recordEvent(runId, null, "run_failed", `Run halted with ${latest.totals.failed} failed node(s)`);
        this.resolveWaiters(runtime, this.store.getRunSnapshot(runId)!);
      }
    }
  }

  private launchNode(
    runtime: ActiveRunRuntime,
    run: RunRecord,
    topoNode: TopologyNode,
    statesById: Map<string, NodeExecutionState>
  ): void {
    const current = statesById.get(topoNode.id)!;
    const ac = new AbortController();
    runtime.inFlight.add(topoNode.id);
    runtime.abortControllers.set(topoNode.id, ac);

    const startedAt = new Date().toISOString();
    const runningState: NodeExecutionState = {
      ...current,
      status: "running",
      attempts: current.attempts + 1,
      startedAt,
      finishedAt: null,
      error: null,
    };
    this.store.upsertNode(runningState);
    this.recordEvent(
      run.id,
      topoNode.id,
      "node_started",
      `Started ${topoNode.title} (L${topoNode.tier}, children=${topoNode.childrenIds.length})`
    );

    const driverInput = this.buildDriverInput(run, topoNode, runningState, statesById);

    void runtime.driver
      .execute(driverInput, ac.signal)
      .then((output) => {
        if (ac.signal.aborted) return;
        const maxChars = topoNode.maxSummaryChars ?? Math.max(600, run.blueprint.envelopeBudgetTokens * 4);
        const validated = enforceEnvelopeBudget(
          {
            ...output.envelope,
            nodeId: topoNode.id,
            parentId: topoNode.parentId,
            lateral_messages: 0,
            childrenMerged: topoNode.childrenIds.length,
            createdAt: new Date().toISOString(),
          },
          maxChars
        );

        const finishedAt = new Date().toISOString();
        const needsGate = Boolean(topoNode.gate) && !runtime.autoApproveGates;
        const nextStatus = needsGate ? "awaiting_gate" : "approved";

        this.store.upsertNode({
          ...runningState,
          status: nextStatus,
          finishedAt,
          envelope: validated,
          usage: output.usage,
          error: null,
        });

        if (needsGate) {
          this.recordEvent(
            run.id,
            topoNode.id,
            "node_gate_paused",
            `Human gate triggered on ${topoNode.title}: awaiting operator approval`,
            { headline: validated.headline }
          );
        } else {
          this.recordEvent(
            run.id,
            topoNode.id,
            "node_upward_sent",
            `${topoNode.title} transmitted envelope upward -> ${topoNode.parentId ?? "APEX"}`,
            { headline: validated.headline, tokens: output.usage.totalTokens }
          );
        }
      })
      .catch((err: unknown) => {
        if (ac.signal.aborted) return;
        const errMsg = err instanceof Error ? err.message : String(err);
        this.store.upsertNode({
          ...runningState,
          status: "failed",
          finishedAt: new Date().toISOString(),
          error: errMsg,
        });
        this.recordEvent(run.id, topoNode.id, "node_failed", `${topoNode.title} failed: ${errMsg}`);
      })
      .finally(() => {
        runtime.inFlight.delete(topoNode.id);
        runtime.abortControllers.delete(topoNode.id);
        this.tick(run.id);
      });
  }

  private recordEvent(
    runId: string,
    nodeId: string | null,
    type: RunEvent["type"],
    message: string,
    payload?: Record<string, unknown>
  ): void {
    const ev = this.store.appendEvent({
      runId,
      nodeId,
      type,
      message,
      timestamp: new Date().toISOString(),
      payload,
    });
    const snapshot = this.store.getRunSnapshot(runId);
    this.emit("event", { runId, event: ev, snapshot });
  }

  private resolveWaiters(runtime: ActiveRunRuntime, snapshot: RunSnapshot): void {
    const waiters = runtime.completionResolvers.splice(0, runtime.completionResolvers.length);
    for (const resolve of waiters) {
      resolve(snapshot);
    }
  }
}

export function renderRunMarkdownReport(snapshot: RunSnapshot): string {
  const { run, nodes, totals } = snapshot;
  const lines: string[] = [
    `# PyraDesk Deliverable Report — ${run.blueprintName}`,
    ``,
    `- **Run ID**: \`${run.id}\``,
    `- **Goal**: ${run.goal}`,
    `- **Status**: \`${run.status}\``,
    `- **Driver / Model**: \`${run.driver}\` / \`${run.model}\``,
    `- **Nodes Approved**: ${totals.approved} / ${totals.totalNodes}`,
    `- **Lateral Messages**: ${totals.lateralMessages} (strictly single-upward)`,
    `- **Total Tokens / Cost**: ${totals.totalTokens.toLocaleString()} tokens / $${totals.totalCostUsd.toFixed(4)}`,
    ``,
  ];

  const byTier = new Map<number, NodeExecutionState[]>();
  for (const n of nodes) {
    const arr = byTier.get(n.tier) ?? [];
    arr.push(n);
    byTier.set(n.tier, arr);
  }
  const metaById = new Map(run.blueprint.nodes.map((n) => [n.id, n]));

  for (const tier of [...byTier.keys()].sort((a, b) => a - b)) {
    lines.push(`## Tier L${tier}`);
    lines.push(``);
    for (const st of byTier.get(tier)!) {
      const meta = metaById.get(st.nodeId);
      lines.push(`### ${meta?.title ?? st.nodeId} (\`${st.nodeId}\`) — \`${st.status}\``);
      if (st.envelope) {
        lines.push(`- **Headline**: ${st.envelope.headline}`);
        lines.push(`- **Summary**: ${st.envelope.summary}`);
        const metricEntries = Object.entries(st.envelope.metrics);
        if (metricEntries.length > 0) {
          lines.push(`- **Metrics**: ${metricEntries.map(([k, v]) => `\`${k}=${v}\``).join(", ")}`);
        }
        if (st.envelope.blockers.length > 0) {
          lines.push(`- **Blockers**: ${st.envelope.blockers.join(" | ")}`);
        }
      } else if (st.error) {
        lines.push(`- **Error**: ${st.error}`);
      } else {
        lines.push(`- _Not yet executed_`);
      }
      lines.push(``);
    }
  }
  return lines.join("\n");
}
