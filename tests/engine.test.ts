import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BlueprintSchema,
  validatePyramidTopology,
  enforceEnvelopeBudget,
} from "../src/core/schema.js";
import {
  buildCustomPyramidBlueprint,
  getBlueprintByIdOrPath,
  loadBuiltInBlueprints,
} from "../src/core/blueprints.js";
import { PyramidScheduler, renderRunMarkdownReport } from "../src/core/scheduler.js";
import { createStore } from "../src/storage/store.js";
import { MockDriver } from "../src/drivers/mock.js";
import type { AgentDriver, DriverInput, DriverOutput } from "../src/drivers/types.js";

describe("Pyramid Topology & Schema Validation", () => {
  it("loads both built-in blueprints with valid strict tree topology", () => {
    const bps = loadBuiltInBlueprints();
    const ids = bps.map((b) => b.id);
    assert.ok(ids.includes("global-trade-launch"));
    assert.ok(ids.includes("repo-architecture-audit"));

    const trade = getBlueprintByIdOrPath("global-trade-launch");
    const topo = validatePyramidTopology(trade);
    assert.equal(topo.rootId, "l0-apex");
    assert.equal(topo.maxTier, 3);
    assert.equal(trade.nodes.length, 28);
  });

  it("rejects cyclic or multi-root graphs", () => {
    const cyclic = BlueprintSchema.parse({
      id: "bad-cycle",
      name: "Bad",
      description: "Cycle",
      defaultGoal: "Test",
      nodes: [
        { id: "root", parentId: null, title: "Root", prompt: "Root" },
        { id: "a", parentId: "b", title: "A", prompt: "A" },
        { id: "b", parentId: "a", title: "B", prompt: "B" },
      ],
    });
    assert.throws(() => validatePyramidTopology(cyclic), /Disconnected or cyclic/);

    const twoRoots = BlueprintSchema.parse({
      id: "two-roots",
      name: "Bad",
      description: "Two roots",
      defaultGoal: "Test",
      nodes: [
        { id: "r1", parentId: null, title: "R1", prompt: "R1" },
        { id: "r2", parentId: null, title: "R2", prompt: "R2" },
      ],
    });
    assert.throws(() => validatePyramidTopology(twoRoots), /exactly 1 apex root/);
  });

  it("enforces summary budget cap and literal lateral_messages=0", () => {
    const env = enforceEnvelopeBudget(
      {
        nodeId: "n1",
        parentId: "p1",
        headline: "Test",
        summary: "A".repeat(1500),
        metrics: { x: 1 },
        data: {},
        artifacts: [],
        blockers: [],
        confidence: 0.9,
        lateral_messages: 0,
        childrenMerged: 0,
        createdAt: new Date().toISOString(),
      },
      200
    );
    assert.ok(env.summary.length <= 200);
    assert.equal(env.lateral_messages, 0);
  });
});

describe("Single-Upward Scheduler Invariants", () => {
  it("physically isolates siblings (zero lateral crosstalk) and enforces bounded concurrency", async () => {
    const bp = buildCustomPyramidBlueprint({
      name: "Isolation Test",
      goal: "测试中文目标：欧盟合规与供应链核算",
      branches: [
        { name: "Branch A", tasks: ["A1", "A2", "A3", "A4"] },
        { name: "Branch B", gate: true, tasks: ["B1", "B2", "B3"] },
      ],
    });

    const store = createStore(":memory:");
    const scheduler = new PyramidScheduler(store);

    let activeNow = 0;
    let maxObservedConcurrency = 0;
    const seenChildIdsByNode = new Map<string, string[]>();

    const spyDriver: AgentDriver = {
      name: "mock",
      defaultModel: "spy-v1",
      async execute(input: DriverInput): Promise<DriverOutput> {
        activeNow++;
        maxObservedConcurrency = Math.max(maxObservedConcurrency, activeNow);
        seenChildIdsByNode.set(
          input.node.id,
          input.childEnvelopes.map((e) => e.nodeId)
        );
        await new Promise((r) => setTimeout(r, 25));
        activeNow--;
        return {
          envelope: {
            headline: `Done ${input.node.id}`,
            summary: `Isolated output for ${input.node.id}${input.operatorFeedback ? ` [${input.operatorFeedback}]` : ""}`,
            metrics: { merged: input.childEnvelopes.length },
            data: {},
            artifacts: [],
            blockers: [],
            confidence: 0.9,
          },
          usage: {
            promptTokens: 100,
            completionTokens: 50,
            totalTokens: 150,
            costUsd: 0.001,
            durationMs: 25,
          },
        };
      },
    };

    const created = scheduler.createRun({
      blueprint: bp,
      goal: "测试中文目标：欧盟合规与供应链核算",
      driver: "mock",
      maxConcurrency: 2,
      autoApproveGates: false,
      driverOverride: spyDriver,
    });

    // Wait until paused at Branch B's Human Gate
    const pausedSnap = await scheduler.waitForRunEnd(created.run.id, 10_000);
    assert.equal(pausedSnap.run.status, "awaiting_gate");
    assert.equal(pausedSnap.totals.lateralMessages, 0);
    assert.ok(maxObservedConcurrency <= 2, `Expected concurrency <= 2, saw ${maxObservedConcurrency}`);

    // Verify strict upward-only isolation:
    // Every L3 leaf saw 0 children (never saw siblings)
    for (const leafId of ["l3-b1-t1", "l3-b1-t2", "l3-b2-t1"]) {
      assert.deepEqual(seenChildIdsByNode.get(leafId), []);
    }
    // Branch A lead ONLY saw Branch A's 4 children, NEVER any Branch B node
    const branchASeen = new Set(seenChildIdsByNode.get("l2-branch-1"));
    assert.deepEqual([...branchASeen].sort(), ["l3-b1-t1", "l3-b1-t2", "l3-b1-t3", "l3-b1-t4"]);

    // Reject gate with Chinese feedback -> should re-run Branch B without touching Branch A
    const branchABefore = pausedSnap.nodes.find((n) => n.nodeId === "l2-branch-1")!.attempts;
    scheduler.rejectGate(created.run.id, "l2-branch-2", "补充欧盟 CE 认证成本后再上报");
    const afterReject = await scheduler.waitForRunEnd(created.run.id, 10_000);
    assert.equal(afterReject.run.status, "awaiting_gate");
    const b2Node = afterReject.nodes.find((n) => n.nodeId === "l2-branch-2")!;
    assert.equal(b2Node.attempts, 2);
    assert.ok(b2Node.envelope?.summary.includes("补充欧盟 CE 认证成本后再上报"));
    assert.equal(
      afterReject.nodes.find((n) => n.nodeId === "l2-branch-1")!.attempts,
      branchABefore,
      "Sibling branch A must NOT be re-executed"
    );

    // Approve gate -> unlocks L1 Director -> unlocks L0 Apex -> run completes
    scheduler.approveGate(created.run.id, "l2-branch-2", "已核对放行");
    const doneSnap = await scheduler.waitForRunEnd(created.run.id, 10_000);
    assert.equal(doneSnap.run.status, "completed");
    assert.equal(doneSnap.totals.approved, bp.nodes.length);

    const md = renderRunMarkdownReport(doneSnap);
    assert.ok(md.includes("测试中文目标：欧盟合规与供应链核算"));
    assert.ok(md.includes("strictly single-upward"));
    store.close();
  });

  it("persists SQLite WAL state across store restarts with UTF-8 Chinese goals", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pyradesk-test-"));
    const dbPath = path.join(tmpDir, "state.db");
    const bp = getBlueprintByIdOrPath("global-trade-launch");

    const store1 = createStore(dbPath);
    const sched1 = new PyramidScheduler(store1);
    const created = sched1.createRun({
      blueprint: bp,
      goal: "跨境桌面氛围灯美区首单立项",
      driver: "mock",
      maxConcurrency: 8,
      autoApproveGates: true,
      driverOverride: new MockDriver({ minDelayMs: 5, maxDelayMs: 15 }),
    });
    const finalSnap = await sched1.waitForRunEnd(created.run.id, 15_000);
    assert.equal(finalSnap.run.status, "completed");
    assert.equal(finalSnap.totals.approved, 28);
    store1.close();

    // Reopen fresh store from disk
    const store2 = createStore(dbPath);
    const reloaded = store2.getRunSnapshot(created.run.id);
    assert.ok(reloaded);
    assert.equal(reloaded.run.goal, "跨境桌面氛围灯美区首单立项");
    assert.equal(reloaded.totals.approved, 28);
    assert.equal(reloaded.totals.lateralMessages, 0);
    store2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
