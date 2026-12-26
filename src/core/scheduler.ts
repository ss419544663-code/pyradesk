import { EventEmitter } from "node:events";
import crypto from "node:crypto";
import {
  Blueprint,
  DriverName,
  MAX_ENVELOPE_SUMMARY_CHARS,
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

interface ActiveAttempt {
  attemptId: string;
  ac: AbortController;
}

interface ActiveRunRuntime {
  runId: string;
  topology: ValidatedTopology;
  driver: AgentDriver;
  paused: boolean;
  autoApproveGates: boolean;
  leaseTimer: NodeJS.Timeout | null;
  /** Currently authoritative attempt per nodeId (only this attempt may write to store) */
  activeAttempts: Map<string, ActiveAttempt>;
  /** All unsettled driver.execute() calls (gates maxConcurrency even if driver ignores AbortSignal) */
  runningAttempts: Set<string>;
  completionResolvers: Array<{
    resolve: (snapshot: RunSnapshot) => void;
    reject: (err: Error) => void;
  }>;
}

// Tracks live in-process scheduler owners so same-PID simulated crashes (store.close())
// are distinguishable from two live scheduler instances sharing the same SQLite DB.
const liveLocalOwners = new Map<string, () => boolean>();

function isProcessPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function checkLeaseOwnerLive(existingOwnerId: string, existingOwnerPid: number | null): boolean {
  if (existingOwnerPid !== null && existingOwnerPid !== process.pid) {
    return isProcessPidAlive(existingOwnerPid);
  }
  const localProbe = liveLocalOwners.get(existingOwnerId);
  if (localProbe) {
    return localProbe();
  }
  // Same PID but not registered (e.g. leftover from earlier exited worker thread) -> treat as dead
  return existingOwnerPid === null;
}

function validateConcurrency(value: number | undefined): number {
  const n = value === undefined ? 4 : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 16) {
    throw new Error(`Invalid maxConcurrency "${String(value)}": must be an integer between 1 and 16`);
  }
  return n;
}

/**
 * Core Single-Upward Pyramid Scheduler.
 *
 * Architectural guarantees:
 * 1. Bottom-up execution: a parent node ONLY executes after 100% of its direct children are `approved`.
 * 2. Zero lateral crosstalk: `buildDriverInput` ONLY passes the node's own prompt and its direct children's
 *    validated UpwardEnvelopes. Siblings and cousin subtrees are physically unreachable.
 * 3. Bounded concurrency (attempt-token guarded): `runningAttempts` tracks unsettled promises so even
 *    drivers that ignore AbortSignal never exceed `maxConcurrency`, and superseded attempts can never
 *    overwrite store state or clobber a newer attempt.
 * 4. Real crash recovery: reloading a persisted run resets orphaned `running`/`queued` nodes to `pending`
 *    and preserves `autoApproveGates`.
 * 5. Surgical re-run: re-running node X only resets X and its strict upward ancestors (parent -> ... -> L0).
 */
export class PyramidScheduler extends EventEmitter {
  private readonly store: PyraStore;
  private readonly runtimes = new Map<string, ActiveRunRuntime>();
  private closed = false;
  readonly ownerId: string;
  private readonly leaseTtlMs: number;

  constructor(store: PyraStore, opts?: { leaseTtlMs?: number }) {
    super();
    this.store = store;
    this.ownerId = `sched_${process.pid}_${crypto.randomBytes(4).toString("hex")}`;
    this.leaseTtlMs = Math.max(2000, opts?.leaseTtlMs ?? 15_000);
    liveLocalOwners.set(this.ownerId, () => !this.closed && this.store.isOpen());
  }

  shutdown(): void {
    this.closed = true;
    liveLocalOwners.delete(this.ownerId);
    for (const runtime of this.runtimes.values()) {
      runtime.paused = true;
      this.stopLeaseHeartbeat(runtime);
      for (const att of runtime.activeAttempts.values()) {
        att.ac.abort();
      }
      runtime.activeAttempts.clear();
      try {
        if (this.store.isOpen()) {
          this.store.releaseRunLease(runtime.runId, this.ownerId);
        }
      } catch {
        // Ignore release errors during shutdown
      }
    }
  }

  /**
   * Called on Watchtower server startup to automatically recover and resume runs
   * that were left in `running` state by an earlier crashed process.
   * Runs whose lease is still held by a live owner are NEVER hijacked.
   */
  recoverInterruptedRuns(): string[] {
    const resumed: string[] = [];
    for (const run of this.store.listRuns()) {
      if (run.status !== "running") continue;
      if (this.runtimes.has(run.id)) continue;
      const acquired = this.store.tryAcquireRunLease(
        run.id,
        this.ownerId,
        process.pid,
        this.leaseTtlMs,
        checkLeaseOwnerLive
      );
      if (!acquired) continue;
      this.resumeRun(run.id);
      resumed.push(run.id);
    }
    return resumed;
  }

  createRun(opts: StartRunOptions): RunSnapshot {
    const topology = validatePyramidTopology(opts.blueprint);
    const maxConcurrency = validateConcurrency(opts.maxConcurrency);
    const runId = `run_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
    const now = new Date().toISOString();
    const driverName: DriverName = opts.driver ?? "mock";
    const driver = opts.driverOverride ?? createDriver(driverName, { model: opts.model });
    const autoApproveGates = Boolean(opts.autoApproveGates);

    const run: RunRecord = {
      id: runId,
      blueprintId: opts.blueprint.id,
      blueprintName: opts.blueprint.name,
      blueprintNameZh: opts.blueprint.nameZh,
      goal: opts.goal?.trim() || opts.blueprint.defaultGoal,
      driver: driverName,
      model: opts.model || driver.defaultModel,
      maxConcurrency,
      autoApproveGates,
      ownerId: opts.autoStart !== false ? this.ownerId : null,
      ownerPid: opts.autoStart !== false ? process.pid : null,
      leaseExpiresAt: opts.autoStart !== false ? new Date(Date.now() + this.leaseTtlMs).toISOString() : null,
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
    this.recordEvent(
      runId,
      null,
      "run_created",
      `Created pyramid run (${nodes.length} nodes, maxConcurrency=${maxConcurrency}, autoApproveGates=${autoApproveGates})`
    );

    const runtime: ActiveRunRuntime = {
      runId,
      topology,
      driver,
      paused: false,
      autoApproveGates,
      leaseTimer: null,
      activeAttempts: new Map(),
      runningAttempts: new Set(),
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
    this.startLeaseHeartbeat(runtime);
    this.store.updateRunStatus(runId, "running");
    this.recordEvent(runId, null, "run_started", "Pyramid scheduler started");
    this.safeTick(runId);
    return this.store.getRunSnapshot(runId)!;
  }

  pauseRun(runId: string): RunSnapshot {
    const runtime = this.ensureRuntime(runId);
    runtime.paused = true;
    this.store.updateRunStatus(runId, "paused");
    // L1: Only release lease & stop heartbeat once ALL in-flight attempts have drained;
    // releasing early would allow another process to resume and double-execute active nodes.
    if (runtime.runningAttempts.size === 0) {
      this.stopLeaseHeartbeat(runtime);
      this.store.releaseRunLease(runId, this.ownerId);
    }
    this.recordEvent(runId, null, "run_paused", "Scheduler paused (in-flight nodes will finish)");
    return this.store.getRunSnapshot(runId)!;
  }

  resumeRun(runId: string): RunSnapshot {
    const runtime = this.ensureRuntime(runId);
    runtime.paused = false;
    this.startLeaseHeartbeat(runtime);
    this.store.updateRunStatus(runId, "running");
    this.recordEvent(runId, null, "run_resumed", "Scheduler resumed");
    this.safeTick(runId);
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
      this.startLeaseHeartbeat(runtime);
      this.store.updateRunStatus(runId, "running");
      this.safeTick(runId);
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
   * Superseded in-flight attempts are aborted and detached from `activeAttempts` so they can never
   * overwrite state, while their slot in `runningAttempts` remains reserved until the promise settles
   * so actual concurrency NEVER exceeds `maxConcurrency`.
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
      const active = runtime.activeAttempts.get(st.nodeId);
      if (active) {
        runtime.activeAttempts.delete(st.nodeId);
        active.ac.abort();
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
      this.safeTick(runId);
    }
    return this.store.getRunSnapshot(runId)!;
  }

  /**
   * Waits for a run to reach `completed`, `failed`, or `awaiting_gate`.
   * If `timeoutMs` is omitted or <= 0, waits indefinitely without an artificial timeout.
   */
  waitForRunEnd(runId: string, timeoutMs?: number): Promise<RunSnapshot> {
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
      let timer: NodeJS.Timeout | null = null;
      const entry = {
        resolve: (snap: RunSnapshot) => {
          if (timer) clearTimeout(timer);
          resolve(snap);
        },
        reject: (err: Error) => {
          if (timer) clearTimeout(timer);
          reject(err);
        },
      };
      if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          const idx = runtime.completionResolvers.indexOf(entry);
          if (idx >= 0) runtime.completionResolvers.splice(idx, 1);
          reject(new Error(`Timed out waiting for run "${runId}" after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      runtime.completionResolvers.push(entry);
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

  private evictRuntime(runId: string, reason: string, emitEvent = true): void {
    const runtime = this.runtimes.get(runId);
    if (!runtime) return;
    runtime.paused = true;
    this.stopLeaseHeartbeat(runtime);
    for (const att of runtime.activeAttempts.values()) {
      att.ac.abort();
    }
    runtime.activeAttempts.clear();
    this.runtimes.delete(runId);

    for (const waiter of runtime.completionResolvers.splice(0, runtime.completionResolvers.length)) {
      waiter.reject(new Error(reason));
    }

    if (emitEvent && !this.closed && this.store.isOpen()) {
      try {
        this.recordEvent(runId, null, "run_lease_lost", reason, { ownerId: this.ownerId });
      } catch {
        // Ignore logging errors if store is unavailable
      }
    }
  }

  private ensureRuntime(runId: string): ActiveRunRuntime {
    const existing = this.runtimes.get(runId);
    const snap = this.store.getRunSnapshot(runId);
    if (!snap) {
      if (existing) this.evictRuntime(runId, `Run "${runId}" no longer exists`, false);
      throw new Error(`Run "${runId}" not found`);
    }

    // L2: NEVER bypass lease verification for cached runtimes — always verify/re-acquire via store
    const acquired = this.store.tryAcquireRunLease(
      runId,
      this.ownerId,
      process.pid,
      this.leaseTtlMs,
      checkLeaseOwnerLive
    );
    if (!acquired) {
      const reason = `Run "${runId}" is actively leased by another live process (${snap.run.ownerId ?? "unknown"})`;
      if (existing) {
        this.evictRuntime(runId, reason, true);
      }
      throw new Error(reason);
    }

    if (existing) {
      return existing;
    }

    const topology = validatePyramidTopology(snap.run.blueprint);
    const driver = createDriver(snap.run.driver, { model: snap.run.model });

    // Crash recovery: any node left in `running` or `queued` on disk belonged to a dead process.
    const orphaned = snap.nodes.filter((n) => n.status === "running" || n.status === "queued");
    if (orphaned.length > 0) {
      for (const n of orphaned) {
        this.store.upsertNode({
          ...n,
          status: "pending",
          startedAt: null,
          finishedAt: null,
          error: null,
        });
      }
      this.recordEvent(
        runId,
        null,
        "run_recovered",
        `Recovered ${orphaned.length} interrupted node(s) (${orphaned.map((n) => n.nodeId).join(", ")}) back to pending after restart`,
        { recoveredNodes: orphaned.map((n) => n.nodeId) }
      );
    }

    const runtime: ActiveRunRuntime = {
      runId,
      topology,
      driver,
      paused: snap.run.status === "paused",
      autoApproveGates: Boolean(snap.run.autoApproveGates),
      leaseTimer: null,
      activeAttempts: new Map(),
      runningAttempts: new Set(),
      completionResolvers: [],
    };
    this.runtimes.set(runId, runtime);
    return runtime;
  }

  private startLeaseHeartbeat(runtime: ActiveRunRuntime): void {
    if (runtime.leaseTimer) return;
    const intervalMs = Math.max(500, Math.floor(this.leaseTtlMs / 3));
    runtime.leaseTimer = setInterval(() => {
      if (this.closed || !this.store.isOpen()) {
        this.stopLeaseHeartbeat(runtime);
        return;
      }
      try {
        const renewed = this.store.renewRunLease(runtime.runId, this.ownerId, this.leaseTtlMs);
        if (!renewed) {
          this.evictRuntime(runtime.runId, `Lost lease on run "${runtime.runId}" during heartbeat renewal`, true);
        }
      } catch {
        this.stopLeaseHeartbeat(runtime);
      }
    }, intervalMs);
    runtime.leaseTimer.unref();
  }

  private stopLeaseHeartbeat(runtime: ActiveRunRuntime): void {
    if (runtime.leaseTimer) {
      clearInterval(runtime.leaseTimer);
      runtime.leaseTimer = null;
    }
  }

  private safeTick(runId: string): void {
    if (this.closed) return;
    try {
      this.tick(runId);
    } catch (err: unknown) {
      this.handleFatalSchedulerError(runId, err);
    }
  }

  private tick(runId: string): void {
    const runtime = this.runtimes.get(runId);
    if (!runtime || runtime.paused || this.closed) return;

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
        if (runtime.activeAttempts.has(topoNode.id)) continue;
        const allChildrenApproved = topoNode.childrenIds.every(
          (cid) => statesById.get(cid)?.status === "approved"
        );
        if (allChildrenApproved) {
          ready.push(topoNode);
        }
      }
    }

    while (runtime.runningAttempts.size < snapshot.run.maxConcurrency && ready.length > 0) {
      const next = ready.shift()!;
      this.launchNode(runtime, snapshot.run, next, statesById);
    }

    // Only transition run-level terminal/waiting state when ALL unsettled executions have finished
    if (runtime.runningAttempts.size === 0) {
      const latest = this.store.getRunSnapshot(runId);
      if (!latest) return;
      const rootState = latest.nodes.find((n) => n.nodeId === runtime.topology.rootId);
      if (rootState?.status === "approved") {
        const completedAt = new Date().toISOString();
        this.stopLeaseHeartbeat(runtime);
        this.store.updateRunStatus(runId, "completed", completedAt);
        this.store.releaseRunLease(runId, this.ownerId);
        this.recordEvent(runId, rootState.nodeId, "run_completed", "Apex deliverable finalized; pyramid run completed");
        const finalSnap = this.store.getRunSnapshot(runId);
        if (finalSnap) this.resolveWaiters(runtime, finalSnap);
      } else if (latest.totals.awaitingGate > 0 && ready.length === 0) {
        this.stopLeaseHeartbeat(runtime);
        this.store.updateRunStatus(runId, "awaiting_gate");
        this.store.releaseRunLease(runId, this.ownerId);
        const gateSnap = this.store.getRunSnapshot(runId);
        if (gateSnap) this.resolveWaiters(runtime, gateSnap);
      } else if (latest.totals.failed > 0 && ready.length === 0) {
        this.stopLeaseHeartbeat(runtime);
        this.store.updateRunStatus(runId, "failed");
        this.store.releaseRunLease(runId, this.ownerId);
        this.recordEvent(runId, null, "run_failed", `Run halted with ${latest.totals.failed} failed node(s)`);
        const failedSnap = this.store.getRunSnapshot(runId);
        if (failedSnap) this.resolveWaiters(runtime, failedSnap);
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
    const attemptId = crypto.randomUUID();
    const ac = new AbortController();

    runtime.activeAttempts.set(topoNode.id, { attemptId, ac });
    runtime.runningAttempts.add(attemptId);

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
    void this.runNodeAttempt(runtime, run, topoNode, runningState, driverInput, attemptId, ac);
  }

  private async runNodeAttempt(
    runtime: ActiveRunRuntime,
    run: RunRecord,
    topoNode: TopologyNode,
    runningState: NodeExecutionState,
    driverInput: DriverInput,
    attemptId: string,
    ac: AbortController
  ): Promise<void> {
    const isCurrent = () => {
      if (this.closed) return false;
      if (this.runtimes.get(run.id) !== runtime) return false;
      const active = runtime.activeAttempts.get(topoNode.id);
      return active !== undefined && active.attemptId === attemptId && active.ac === ac;
    };

    try {
      try {
        const output = await runtime.driver.execute(driverInput, ac.signal);
        if (!isCurrent() || ac.signal.aborted) return;

        const maxChars = Math.min(
          MAX_ENVELOPE_SUMMARY_CHARS,
          topoNode.maxSummaryChars ?? Math.max(600, run.blueprint.envelopeBudgetTokens * 4)
        );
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

        if (!isCurrent() || ac.signal.aborted) return;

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
      } catch (err: unknown) {
        if (!isCurrent() || ac.signal.aborted) return;
        const errMsg = err instanceof Error ? err.message : String(err);
        this.store.upsertNode({
          ...runningState,
          status: "failed",
          finishedAt: new Date().toISOString(),
          error: errMsg,
        });
        this.recordEvent(run.id, topoNode.id, "node_failed", `${topoNode.title} failed: ${errMsg}`);
      } finally {
        runtime.runningAttempts.delete(attemptId);
        if (isCurrent()) {
          runtime.activeAttempts.delete(topoNode.id);
        }
        // L1: Release lease once paused run finishes draining all in-flight attempts
        if (!this.closed && this.runtimes.get(run.id) === runtime) {
          if (runtime.paused && runtime.runningAttempts.size === 0) {
            this.stopLeaseHeartbeat(runtime);
            try {
              this.store.releaseRunLease(run.id, this.ownerId);
            } catch {
              // Ignore if store closed
            }
          } else if (!runtime.paused) {
            this.safeTick(run.id);
          }
        }
      }
    } catch (fatal: unknown) {
      // Catch any store/DB/event failure (e.g. store closed during simulated crash) so zero unhandledRejection escapes
      this.handleFatalSchedulerError(run.id, fatal);
    }
  }

  private handleFatalSchedulerError(runId: string, err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    const runtime = this.runtimes.get(runId);

    // If the underlying SQLite handle was explicitly closed (shutdown or crash test), do not emit unhandled rejection
    if (this.closed || /database is not open/i.test(msg)) {
      if (runtime) {
        for (const w of runtime.completionResolvers.splice(0, runtime.completionResolvers.length)) {
          w.reject(new Error(msg));
        }
      }
      return;
    }

    console.error(`[pyradesk] Scheduler error in run ${runId}:`, msg);
    try {
      this.store.updateRunStatus(runId, "failed");
      this.store.appendEvent({
        runId,
        nodeId: null,
        type: "run_failed",
        message: `Scheduler fatal error: ${msg}`,
        timestamp: new Date().toISOString(),
      });
      const snap = this.store.getRunSnapshot(runId);
      if (runtime && snap) {
        this.resolveWaiters(runtime, snap);
      }
    } catch {
      if (runtime) {
        for (const w of runtime.completionResolvers.splice(0, runtime.completionResolvers.length)) {
          w.reject(new Error(msg));
        }
      }
    }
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
    try {
      this.emit("event", { runId, event: ev, snapshot });
    } catch (err: unknown) {
      console.error("[pyradesk] Event listener error:", err instanceof Error ? err.message : String(err));
    }
  }

  private resolveWaiters(runtime: ActiveRunRuntime, snapshot: RunSnapshot): void {
    const waiters = runtime.completionResolvers.splice(0, runtime.completionResolvers.length);
    for (const waiter of waiters) {
      waiter.resolve(snapshot);
    }
  }
}

export function renderRunMarkdownReport(snapshot: RunSnapshot): string {
  const { run, nodes, totals } = snapshot;
  const costText = totals.hasUnknownCost
    ? `$${totals.totalCostUsd.toFixed(4)} (+ unknown-price models)`
    : `$${totals.totalCostUsd.toFixed(4)}`;

  const lines: string[] = [
    `# PyraDesk Deliverable Report — ${run.blueprintName}`,
    ``,
    `- **Run ID**: \`${run.id}\``,
    `- **Goal**: ${run.goal}`,
    `- **Status**: \`${run.status}\``,
    `- **Driver / Model**: \`${run.driver}\` / \`${run.model}\``,
    `- **Nodes Approved**: ${totals.approved} / ${totals.totalNodes}`,
    `- **Lateral Messages**: ${totals.lateralMessages} (strictly single-upward)`,
    `- **Total Tokens / Cost**: ${totals.totalTokens.toLocaleString()} tokens / ${costText}`,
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
