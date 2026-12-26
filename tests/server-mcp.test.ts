import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { createStore } from "../src/storage/store.js";
import { PyramidScheduler } from "../src/core/scheduler.js";
import { startWatchtowerServer } from "../src/server/http.js";
import { MockDriver } from "../src/drivers/mock.js";
import { getBlueprintByIdOrPath } from "../src/core/blueprints.js";

describe("HTTP Watchtower API & MCP Stdio Server", () => {
  it("serves health, blueprints, run lifecycle, gate approval, and markdown export", async () => {
    const store = createStore(":memory:");
    const scheduler = new PyramidScheduler(store);
    const wt = await startWatchtowerServer({ store, scheduler, host: "127.0.0.1", port: 0 });

    try {
      const health = await fetch(`${wt.url}/api/health`).then((r) => r.json());
      assert.equal(health.ok, true);
      assert.equal(health.lateralCrosstalkAllowed, false);

      const bps = await fetch(`${wt.url}/api/blueprints`).then((r) => r.json());
      assert.ok(bps.blueprints.length >= 2);

      // Launch fast mock run via scheduler directly for instant test speed, then drive via HTTP
      const bp = getBlueprintByIdOrPath("repo-architecture-audit");
      const created = scheduler.createRun({
        blueprint: bp,
        goal: "HTTP E2E Audit",
        driver: "mock",
        maxConcurrency: 8,
        autoApproveGates: false,
        driverOverride: new MockDriver({ minDelayMs: 5, maxDelayMs: 12 }),
      });

      const paused = await scheduler.waitForRunEnd(created.run.id, 10_000);
      assert.equal(paused.run.status, "awaiting_gate");

      // Approve gate via REST API
      const approvedRes = await fetch(`${wt.url}/api/runs/${created.run.id}/nodes/l2-security/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note: "LGTM from CI test" }),
      });
      assert.equal(approvedRes.status, 200);

      const done = await scheduler.waitForRunEnd(created.run.id, 10_000);
      assert.equal(done.run.status, "completed");

      const md = await fetch(`${wt.url}/api/runs/${created.run.id}/export`).then((r) => r.text());
      assert.ok(md.includes("HTTP E2E Audit"));
      assert.ok(md.includes("RELEASE READY"));
    } finally {
      await wt.close();
      store.close();
    }
  });

  it("responds to MCP initialize, tools/list, and pyradesk_list_blueprints over stdio", async () => {
    const cliPath = path.resolve(process.cwd(), "dist/cli.js");
    const child = spawn(process.execPath, [cliPath, "mcp", "--db", ":memory:"], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const lines: string[] = [];
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      const parts = buffer.split("\n");
      buffer = parts.pop() ?? "";
      for (const p of parts) {
        if (p.trim()) lines.push(p.trim());
      }
    });

    const send = (obj: unknown) => child.stdin.write(`${JSON.stringify(obj)}\n`);
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "pyradesk_list_blueprints", arguments: {} },
    });

    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("MCP server response timeout")), 8_000);
      const check = setInterval(() => {
        if (lines.length >= 3) {
          clearInterval(check);
          clearTimeout(deadline);
          resolve();
        }
      }, 30);
    });

    child.kill();

    const initResp = JSON.parse(lines[0]!);
    assert.equal(initResp.result.serverInfo.name, "pyradesk");

    const toolsResp = JSON.parse(lines[1]!);
    assert.equal(toolsResp.result.tools.length, 5);

    const callResp = JSON.parse(lines[2]!);
    const parsedList = JSON.parse(callResp.result.content[0].text);
    assert.ok(parsedList.some((b: { id: string }) => b.id === "global-trade-launch"));
  });
});
