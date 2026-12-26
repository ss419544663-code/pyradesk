import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BlueprintSchema,
  MAX_ENVELOPE_SUMMARY_CHARS,
  enforceEnvelopeBudget,
  sanitizeEnvelopePayload,
  validatePyramidTopology,
} from "../src/core/schema.js";
import {
  buildCustomPyramidBlueprint,
  getBlueprintByIdOrPath,
  loadBuiltInBlueprints,
} from "../src/core/blueprints.js";
import { PyramidScheduler, renderRunMarkdownReport } from "../src/core/scheduler.js";
import { createStore } from "../src/storage/store.js";
import type { AgentDriver, DriverInput, DriverOutput } from "../src/drivers/types.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("Pyramid Topology & Envelope Sanitization (P1-7)", () => {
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

  it("rejects cyclic, multi-root, or invalid NaN concurrency configs", () => {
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

    const store = createStore(":memory:");
    const sched = new PyramidScheduler(store);
    assert.throws(
      () =>
        sched.createRun({
          blueprint: getBlueprintByIdOrPath("repo-architecture-audit"),
          maxConcurrency: Number("abc"),
        }),
      /Invalid maxConcurrency/
    );
    store.close();
  });

  it("sanitizes null/nested metrics, truncates long summary before Zod, and rejects empty summary", async () => {
    // Reject empty summary explicitly
    assert.throws(() => sanitizeEnvelopePayload({ headline: "H", summary: "   " }), /empty or missing/i);

    // Truncate summary > MAX_ENVELOPE_SUMMARY_CHARS cleanly
    const env = enforceEnvelopeBudget(
      {
        nodeId: "n1",
        parentId: "p1",
        headline: "Test",
        summary: "A".repeat(MAX_ENVELOPE_SUMMARY_CHARS + 500),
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

    // End-to-end scheduler regression: driver returning { price: null, nested: { a: 1 } } must approve cleanly
    const bp = buildCustomPyramidBlueprint({
      name: "Metric Sanitize",
      goal: "Test null and nested metrics",
      branches: [{ name: "B1", tasks: ["t1"] }],
    });
    const store = createStore(":memory:");
    const sched = new PyramidScheduler(store);
    const dirtyDriver: AgentDriver = {
      name: "mock",
      defaultModel: "dirty-llm",
      async execute(input: DriverInput): Promise<DriverOutput> {
        return {
          envelope: {
            headline: `Done ${input.node.id}`,
            summary: "Valid summary text",
            metrics: { price: null, nested: { a: 1 }, ok: true } as unknown as Record<string, string | number | boolean>,
            data: {},
            artifacts: [],
            blockers: [],
            confidence: 0.9,
          },
          usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20, costUsd: null, durationMs: 2 },
        };
      },
    };
    const created = sched.createRun({
      blueprint: bp,
      maxConcurrency: 2,
      autoApproveGates: true,
      driverOverride: dirtyDriver,
    });
    const done = await sched.waitForRunEnd(created.run.id, 5000);
    assert.equal(done.run.status, "completed");
    const leaf = done.nodes.find((n) => n.nodeId === "l3-b1-t1")!;
    assert.equal(leaf.status, "approved");
    assert.equal("price" in (leaf.envelope?.metrics ?? {}), false);
    assert.equal(leaf.envelope?.metrics.nested, '{"a":1}');
    assert.equal(leaf.envelope?.metrics.ok, true);
    store.close();
  });
});

describe("Single-Upward Scheduler Invariants & Regression Tests (P0-2, P0-3, P1-4, P1-8)", () => {
  it("physically isolates siblings and enforces bounded concurrency with surgical re-run", async () => {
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
        await sleep(20);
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
            durationMs: 20,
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

    const pausedSnap = await scheduler.waitForRunEnd(created.run.id, 10_000);
    assert.equal(pausedSnap.run.status, "awaiting_gate");
    assert.equal(pausedSnap.totals.lateralMessages, 0);
    assert.ok(maxObservedConcurrency <= 2, `Expected concurrency <= 2, saw ${maxObservedConcurrency}`);

    for (const leafId of ["l3-b1-t1", "l3-b1-t2", "l3-b2-t1"]) {
      assert.deepEqual(seenChildIdsByNode.get(leafId), []);
    }
    const branchASeen = new Set(seenChildIdsByNode.get("l2-branch-1"));
    assert.deepEqual([...branchASeen].sort(), ["l3-b1-t1", "l3-b1-t2", "l3-b1-t3", "l3-b1-t4"]);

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

    scheduler.approveGate(created.run.id, "l2-branch-2", "已核对放行");
    const doneSnap = await scheduler.waitForRunEnd(created.run.id, 10_000);
    assert.equal(doneSnap.run.status, "completed");
    assert.equal(doneSnap.totals.approved, bp.nodes.length);

    const md = renderRunMarkdownReport(doneSnap);
    assert.ok(md.includes("测试中文目标：欧盟合规与供应链核算"));
    store.close();
  });

  it("P0-2: rerunNode on a running leaf respects maxConcurrency=1 and never lets stale attempt overwrite", async () => {
    const bp = buildCustomPyramidBlueprint({
      name: "Race Test",
      goal: "Prevent stale overwrite",
      branches: [{ name: "A", tasks: ["a1", "a2"] }],
    });
    const store = createStore(":memory:");
    const sched = new PyramidScheduler(store);

    let now = 0;
    let maxObserved = 0;
    let callCountForTarget = 0;

    // Deliberately ignores AbortSignal to mirror slow HTTP/CLI calls
    const slowNonAbortingDriver: AgentDriver = {
      name: "mock",
      defaultModel: "slow-sim",
      async execute(input: DriverInput): Promise<DriverOutput> {
        now++;
        maxObserved = Math.max(maxObserved, now);
        const isFirstLeaf = input.node.id === "l3-b1-t1";
        if (isFirstLeaf) callCountForTarget++;
        const tag = input.operatorFeedback ? `REVISED:${input.operatorFeedback}` : "OLD_ATTEMPT";
        await sleep(isFirstLeaf ? 160 : 25);
        now--;
        return {
          envelope: {
            headline: `${input.node.id} ${tag}`,
            summary: `Summary from ${tag}`,
            metrics: { attemptTag: tag },
            data: {},
            artifacts: [],
            blockers: [],
            confidence: 0.9,
          },
          usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20, costUsd: 0, durationMs: 160 },
        };
      },
    };

    const created = sched.createRun({
      blueprint: bp,
      maxConcurrency: 1,
      autoApproveGates: true,
      driverOverride: slowNonAbortingDriver,
    });

    await sleep(40);
    const running = store.getRunSnapshot(created.run.id)!.nodes.find((n) => n.status === "running")!;
    assert.equal(running.nodeId, "l3-b1-t1");

    sched.rerunNode(created.run.id, running.nodeId, "fresh-directive");
    const done = await sched.waitForRunEnd(created.run.id, 10_000);
    assert.equal(done.run.status, "completed");
    assert.equal(maxObserved, 1, `Actual concurrency must stay <= 1, observed ${maxObserved}`);
    assert.equal(callCountForTarget, 2);

    const leaf = done.nodes.find((n) => n.nodeId === "l3-b1-t1")!;
    assert.ok(
      leaf.envelope?.summary.includes("REVISED:fresh-directive"),
      `Expected revised envelope to win, got: ${leaf.envelope?.summary}`
    );
    store.close();
  });

  it("P0-3 & P1-4: mid-flight crash recovery resets running nodes, preserves autoApproveGates, and resumes to completed without unhandledRejection", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pyradesk-crash-"));
    const dbPath = path.join(tmpDir, "state.db");
    const bp = buildCustomPyramidBlueprint({
      name: "Crash Recovery",
      goal: "跨境桌面氛围灯美区首单立项",
      branches: [{ name: "Compliance", gate: true, tasks: ["t1", "t2", "t3", "t4"] }],
    });

    let unhandledCount = 0;
    const onUnhandled = () => {
      unhandledCount++;
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const store1 = createStore(dbPath);
      const sched1 = new PyramidScheduler(store1);
      const slowDriver: AgentDriver = {
        name: "mock",
        defaultModel: "slow-crash",
        async execute(input: DriverInput): Promise<DriverOutput> {
          await sleep(400);
          return {
            envelope: {
              headline: `Done ${input.node.id}`,
              summary: "ok",
              metrics: {},
              data: {},
              artifacts: [],
              blockers: [],
              confidence: 0.9,
            },
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, costUsd: 0, durationMs: 400 },
          };
        },
      };

      const created = sched1.createRun({
        blueprint: bp,
        goal: "跨境桌面氛围灯美区首单立项",
        driver: "mock",
        maxConcurrency: 2,
        autoApproveGates: true,
        driverOverride: slowDriver,
      });

      await sleep(80);
      const midSnap = store1.getRunSnapshot(created.run.id)!;
      assert.equal(midSnap.totals.running, 2);

      // Simulate abrupt process crash while 2 nodes are running
      store1.close();

      // Restart with fresh store and scheduler -> recoverInterruptedRuns / resumeRun
      const store2 = createStore(dbPath);
      const sched2 = new PyramidScheduler(store2);
      const recoveredIds = sched2.recoverInterruptedRuns();
      assert.ok(recoveredIds.includes(created.run.id));

      const done = await sched2.waitForRunEnd(created.run.id, 15_000);
      assert.equal(done.run.status, "completed");
      assert.equal(done.run.goal, "跨境桌面氛围灯美区首单立项");
      assert.equal(done.run.autoApproveGates, true);
      assert.equal(done.totals.approved, bp.nodes.length);
      assert.ok(done.events.some((e) => e.type === "run_recovered"));

      // Let old crashed promise settle and ensure zero unhandledRejection
      await sleep(450);
      assert.equal(unhandledCount, 0);

      sched2.shutdown();
      store2.close();
    } finally {
      process.off("unhandledRejection", onUnhandled);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("N1: second scheduler on same SQLite DB refuses to hijack a live leased run (no duplicate node launches)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pyradesk-lease-"));
    const dbPath = path.join(tmpDir, "shared.db");
    const bp = buildCustomPyramidBlueprint({
      name: "Lease Guard",
      goal: "Prevent dual-process hijack",
      branches: [{ name: "A", tasks: ["a1", "a2"] }],
    });

    const stA = createStore(dbPath);
    const sA = new PyramidScheduler(stA);
    const stB = createStore(dbPath);
    const sB = new PyramidScheduler(stB);

    const calls: Record<string, number> = {};
    const liveDriver: AgentDriver = {
      name: "mock",
      defaultModel: "slow-live",
      async execute(input: DriverInput): Promise<DriverOutput> {
        calls[input.node.id] = (calls[input.node.id] ?? 0) + 1;
        await sleep(300);
        return {
          envelope: {
            headline: `Done ${input.node.id}`,
            summary: "Completed by live owner A",
            metrics: {},
            data: {},
            artifacts: [],
            blockers: [],
            confidence: 0.9,
          },
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10, costUsd: 0, durationMs: 300 },
        };
      },
    };

    try {
      const created = sA.createRun({
        blueprint: bp,
        maxConcurrency: 2,
        autoApproveGates: true,
        driverOverride: liveDriver,
      });

      await sleep(80);
      // B attempts automatic recovery while A is actively running -> MUST NOT hijack
      const recovered = sB.recoverInterruptedRuns();
      assert.deepEqual(recovered, [], "Live leased run must NOT be recovered by second scheduler");

      // Direct resumeRun from B while A holds live lease -> MUST throw
      assert.throws(() => sB.resumeRun(created.run.id), /actively leased/i);

      const done = await sA.waitForRunEnd(created.run.id, 10_000);
      assert.equal(done.run.status, "completed");

      const startedIds = done.events.filter((e) => e.type === "node_started").map((e) => e.nodeId);
      const uniqueStarted = new Set(startedIds);
      assert.equal(
        startedIds.length,
        uniqueStarted.size,
        `Every node must start exactly once; saw node_started=${JSON.stringify(startedIds)}`
      );
      assert.equal(calls["l3-b1-t1"], 1);
      assert.equal(calls["l3-b1-t2"], 1);
    } finally {
      sA.shutdown();
      sB.shutdown();
      stA.close();
      stB.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("L1, L2, L3: pause keeps lease until drained (S1), cached runtime evicted on lease loss (S2), live PID blocks expired takeover & JSON lock rejects dual open", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pyradesk-l123-"));
    const bp = buildCustomPyramidBlueprint({
      name: "L123",
      goal: "Lease safety invariants",
      branches: [{ name: "A", tasks: ["a1", "a2", "a3", "a4"] }],
    });

    const slowDrv = (ms: number): AgentDriver => ({
      name: "mock",
      defaultModel: "slow",
      async execute(input: DriverInput): Promise<DriverOutput> {
        await sleep(ms);
        return {
          envelope: {
            headline: `Done ${input.node.id}`,
            summary: "ok",
            metrics: {},
            data: {},
            artifacts: [],
            blockers: [],
            confidence: 0.9,
          },
          usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4, costUsd: 0, durationMs: ms },
        };
      },
    });

    try {
      // S1 (L1): A pauses while a1,a2 are in flight -> B MUST be refused until A drains
      const db1 = path.join(tmpDir, "s1.db");
      const stA1 = createStore(db1);
      const sA1 = new PyramidScheduler(stA1);
      const stB1 = createStore(db1);
      const sB1 = new PyramidScheduler(stB1);
      try {
        const r1 = sA1.createRun({
          blueprint: bp,
          maxConcurrency: 2,
          autoApproveGates: true,
          driverOverride: slowDrv(320),
        });
        await sleep(60);
        sA1.pauseRun(r1.run.id);
        assert.throws(() => sB1.resumeRun(r1.run.id), /actively leased/i);
        await sleep(340); // A drains in-flight a1,a2 and releases lease
        const startedBeforeB = stA1
          .getRunSnapshot(r1.run.id)!
          .events.filter((e) => e.type === "node_started")
          .map((e) => e.nodeId);
        assert.deepEqual(startedBeforeB.sort(), ["l3-b1-t1", "l3-b1-t2"]);

        // Now B can cleanly take over remaining nodes
        sB1.resumeRun(r1.run.id);
        const done1 = await sB1.waitForRunEnd(r1.run.id, 10_000);
        assert.equal(done1.run.status, "completed");
        const allStarted1 = done1.events.filter((e) => e.type === "node_started").map((e) => e.nodeId);
        assert.equal(allStarted1.length, new Set(allStarted1).size, `Duplicate starts: ${JSON.stringify(allStarted1)}`);
      } finally {
        sA1.shutdown();
        sB1.shutdown();
        stA1.close();
        stB1.close();
      }

      // S2 (L2): After A drains & B acquires lease, A calling resumeRun via cached runtime MUST be refused and evicted
      const db2 = path.join(tmpDir, "s2.db");
      const stA2 = createStore(db2);
      const sA2 = new PyramidScheduler(stA2);
      const stB2 = createStore(db2);
      const sB2 = new PyramidScheduler(stB2);
      try {
        const r2 = sA2.createRun({
          blueprint: bp,
          maxConcurrency: 2,
          autoApproveGates: true,
          driverOverride: slowDrv(120),
        });
        await sleep(40);
        sA2.pauseRun(r2.run.id);
        await sleep(160); // A drained and released lease, but A still has cached runtime
        sB2.resumeRun(r2.run.id); // B acquires lease
        assert.throws(() => sA2.resumeRun(r2.run.id), /actively leased/i);
        const evTypes = stB2.getRunSnapshot(r2.run.id)!.events.map((e) => e.type);
        assert.ok(evTypes.includes("run_lease_lost"), "Evicted cached runtime must record run_lease_lost");
        const done2 = await sB2.waitForRunEnd(r2.run.id, 10_000);
        assert.equal(done2.run.status, "completed");
      } finally {
        sA2.shutdown();
        sB2.shutdown();
        stA2.close();
        stB2.close();
      }

      // L3 (SQLite): Expired lease with LIVE owner PID must still refuse takeover
      const db3 = path.join(tmpDir, "s3.db");
      const stA3 = createStore(db3);
      const sA3 = new PyramidScheduler(stA3);
      const stB3 = createStore(db3);
      try {
        const r3 = sA3.createRun({ blueprint: bp, autoStart: false });
        // Acquire a lease with negative TTL (already expired timestamp) while owner PID is alive
        const okA = stA3.tryAcquireRunLease(r3.run.id, sA3.ownerId, process.pid, -5000);
        assert.equal(okA, true);
        // Simulate another live PID (different from B, alive via check fn) holding expired lease -> B must be refused
        const stolen = stB3.tryAcquireRunLease(r3.run.id, "sched_other", process.pid, 15_000, () => true);
        assert.equal(stolen, false, "Expired lease owned by a live process must NOT be reclaimed");
      } finally {
        sA3.shutdown();
        stA3.close();
        stB3.close();
      }

      // L3 (JSON store): Exclusive PID lock file prevents second handle from opening same JSON DB
      const jsonPath = path.join(tmpDir, "exclusive.json");
      const j1 = createStore(jsonPath, { forceJson: true });
      try {
        assert.throws(() => createStore(jsonPath, { forceJson: true }), /exclusively locked|already exclusively locked/i);
      } finally {
        j1.close();
      }
      // After close, lock file is removed and reopening succeeds cleanly
      const j2 = createStore(jsonPath, { forceJson: true });
      j2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("P1-8 & P1-4: returns latest 500 events in chronological order for both SQLite and atomic JSON stores", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pyradesk-events-"));
    const bp = buildCustomPyramidBlueprint({
      name: "Events Cap",
      goal: "Events test",
      branches: [{ name: "B", tasks: ["t1"] }],
    });

    try {
      for (const mode of ["sqlite", "json"] as const) {
        const dbPath = path.join(tmpDir, `${mode}.db`);
        const store = createStore(dbPath, { forceJson: mode === "json" });
        const sched = new PyramidScheduler(store);
        const created = sched.createRun({ blueprint: bp, autoStart: false });
        for (let i = 0; i < 600; i++) {
          store.appendEvent({
            runId: created.run.id,
            nodeId: null,
            type: "node_started",
            message: `e${i}`,
            timestamp: new Date().toISOString(),
          });
        }
        const snap = store.getRunSnapshot(created.run.id)!;
        assert.equal(snap.events.length, 500, `${mode} store must cap snapshot events at 500`);
        assert.equal(snap.events.at(-1)?.message, "e599", `${mode} store must retain newest event e599`);
        assert.equal(snap.events[0]?.message, "e100", `${mode} store must preserve chronological order`);
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
