import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { spawn } from "node:child_process";
import path from "node:path";
import { createStore } from "../src/storage/store.js";
import { PyramidScheduler } from "../src/core/scheduler.js";
import { startWatchtowerServer } from "../src/server/http.js";
import { MockDriver } from "../src/drivers/mock.js";
import { getBlueprintByIdOrPath } from "../src/core/blueprints.js";
import { PYRADESK_VERSION } from "../src/version.js";

function runCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const cliPath = path.resolve(process.cwd(), "dist/cli.js");
    const child = spawn(process.execPath, [cliPath, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      stdout += d;
    });
    child.stderr.on("data", (d: string) => {
      stderr += d;
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("HTTP Security Boundary (P0-1) & API Lifecycle", () => {
  it("blocks evil Origin CSRF (403), non-JSON mutations (415), and foreign Host DNS rebinding (421)", async () => {
    const store = createStore(":memory:");
    const scheduler = new PyramidScheduler(store);
    const wt = await startWatchtowerServer({ store, scheduler, host: "127.0.0.1", port: 0 });

    try {
      // Evil Origin + text/plain POST /api/runs must be rejected with 403 and NOT create any run
      const evilPost = await fetch(`${wt.url}/api/runs`, {
        method: "POST",
        headers: { "Content-Type": "text/plain", Origin: "https://evil.example" },
        body: JSON.stringify({ driver: "openai", maxConcurrency: 16, autoStart: false }),
      });
      assert.equal(evilPost.status, 403);
      assert.equal(evilPost.headers.get("access-control-allow-origin"), null);
      assert.equal(store.listRuns().length, 0);

      // Same-origin / no-origin POST with text/plain must be rejected with 415
      const nonJsonPost = await fetch(`${wt.url}/api/runs`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify({ autoStart: false }),
      });
      assert.equal(nonJsonPost.status, 415);
      assert.equal(store.listRuns().length, 0);

      // Foreign Host header (DNS rebinding) via raw node:http (fetch strips forbidden Host header per spec)
      const rebindStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: wt.port,
            path: "/api/health",
            method: "GET",
            headers: { Host: "attacker.rebind.example" },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          }
        );
        req.on("error", reject);
        req.end();
      });
      assert.ok(rebindStatus === 421 || rebindStatus === 403, `Expected 421/403, got ${rebindStatus}`);
    } finally {
      await wt.close();
      store.close();
    }
  });

  it("enforces startup Bearer token when bound to a non-loopback host", async () => {
    const store = createStore(":memory:");
    const scheduler = new PyramidScheduler(store);
    const wt = await startWatchtowerServer({ store, scheduler, host: "0.0.0.0", port: 0 });

    try {
      assert.ok(wt.authToken && wt.authToken.length >= 32, "Expected generated startup token");

      const unauth = await fetch(`${wt.url}/api/health`);
      assert.equal(unauth.status, 401);

      const badToken = await fetch(`${wt.url}/api/health`, {
        headers: { Authorization: "Bearer wrong-token" },
      });
      assert.equal(badToken.status, 401);

      const goodToken = await fetch(`${wt.url}/api/health`, {
        headers: { Authorization: `Bearer ${wt.authToken}` },
      });
      assert.equal(goodToken.status, 200);
    } finally {
      await wt.close();
      store.close();
    }
  });

  it("N2 & Version Sync: supports explicit PYRADESK_ALLOWED_ORIGINS for Vite changeOrigin proxy and keeps versions in sync", async () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8")) as {
      version: string;
    };
    assert.equal(PYRADESK_VERSION, pkg.version);

    const viteCfg = fs.readFileSync(path.resolve(process.cwd(), "ui/vite.config.ts"), "utf8");
    assert.ok(viteCfg.includes("changeOrigin: true"), "ui/vite.config.ts proxy must enable changeOrigin: true");

    // Without PYRADESK_ALLOWED_ORIGINS, Vite dev origin http://localhost:5173 is rejected by default
    const stDefault = createStore(":memory:");
    const sDefault = new PyramidScheduler(stDefault);
    const wtDefault = await startWatchtowerServer({ store: stDefault, scheduler: sDefault, port: 0 });
    try {
      const blocked = await fetch(`${wtDefault.url}/api/runs`, {
        method: "POST",
        headers: { Origin: "http://localhost:5173", "Content-Type": "application/json" },
        body: JSON.stringify({ autoStart: false }),
      });
      assert.equal(blocked.status, 403);
    } finally {
      await wtDefault.close();
      stDefault.close();
    }

    // With explicit PYRADESK_ALLOWED_ORIGINS + changeOrigin Host, GET (200) and POST (201) succeed
    const prevEnv = process.env.PYRADESK_ALLOWED_ORIGINS;
    process.env.PYRADESK_ALLOWED_ORIGINS = "http://localhost:5173";
    const stDev = createStore(":memory:");
    const sDev = new PyramidScheduler(stDev);
    const wtDev = await startWatchtowerServer({ store: stDev, scheduler: sDev, port: 0 });
    try {
      const healthRes = await fetch(`${wtDev.url}/api/health`, {
        headers: { Origin: "http://localhost:5173" },
      });
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as { version: string };
      assert.equal(health.version, PYRADESK_VERSION);

      const postRes = await fetch(`${wtDev.url}/api/runs`, {
        method: "POST",
        headers: { Origin: "http://localhost:5173", "Content-Type": "application/json" },
        body: JSON.stringify({ autoStart: false }),
      });
      assert.equal(postRes.status, 201);
    } finally {
      if (prevEnv === undefined) delete process.env.PYRADESK_ALLOWED_ORIGINS;
      else process.env.PYRADESK_ALLOWED_ORIGINS = prevEnv;
      await wtDev.close();
      stDev.close();
    }
  });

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
});

describe("CLI Exit Codes & Timeout (P1-9) + MCP Stdio Server", () => {
  it("CLI run returns non-zero exit code when paused at gate or timed out, while still printing partial report", async () => {
    // 1. Paused at Human Gate -> non-zero exit code (2) + report printed
    const gated = await runCli([
      "run",
      "repo-architecture-audit",
      "--db",
      ":memory:",
      "--driver",
      "mock",
      "--concurrency",
      "8",
    ]);
    assert.notEqual(gated.code, 0, "awaiting_gate must exit non-zero");
    assert.ok(gated.stdout.includes("PyraDesk Deliverable Report"));

    // 2. Explicit tiny --timeout -> non-zero exit code (1) + partial report printed
    const timedOut = await runCli([
      "run",
      "global-trade-launch",
      "--db",
      ":memory:",
      "--driver",
      "mock",
      "--concurrency",
      "1",
      "--timeout",
      "50",
    ]);
    assert.notEqual(timedOut.code, 0, "timeout must exit non-zero");
    assert.ok(timedOut.stdout.includes("PyraDesk Deliverable Report"), "must output partial report on timeout");
    assert.ok(timedOut.stderr.includes("Timed out"));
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
    assert.equal(initResp.result.serverInfo.version, PYRADESK_VERSION);

    const toolsResp = JSON.parse(lines[1]!);
    assert.equal(toolsResp.result.tools.length, 5);
    const startTool = toolsResp.result.tools.find((t: { name: string }) => t.name === "pyradesk_start_run");
    assert.ok(startTool.inputSchema.properties.timeoutMs, "MCP pyradesk_start_run must support optional timeoutMs");

    const callResp = JSON.parse(lines[2]!);
    const parsedList = JSON.parse(callResp.result.content[0].text);
    assert.ok(parsedList.some((b: { id: string }) => b.id === "global-trade-launch"));
  });
});
