import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OpenAIDriver, lookupModelPricing, supportsTemperature } from "../src/drivers/openai.js";
import { CodexCliDriver, resolveCliBinary, runCodexSubprocess } from "../src/drivers/codex-cli.js";
import type { DriverInput } from "../src/drivers/types.js";

function sampleInput(overrides?: Partial<DriverInput>): DriverInput {
  return {
    runId: "run_test",
    blueprintId: "custom",
    goal: "Test Driver Goal",
    model: "gpt-4o-mini",
    envelopeBudgetTokens: 300,
    node: {
      id: "l3-b1-t1",
      parentId: "l2-branch-1",
      tier: 3,
      title: "Leaf Task",
      role: "Atomic Worker",
      prompt: "Analyze tariff rates & special chars \"quotes\" | pipes > redirects",
    },
    childEnvelopes: [],
    operatorFeedback: null,
    ...overrides,
  };
}

describe("OpenAIDriver Hardening (P1-6 & P1-7)", () => {
  it("retries 429 (honoring Retry-After) & 503, omits temperature for o/gpt-5 models, and marks unknown model cost as null", async () => {
    let attempts = 0;
    const seenBodies: Array<Record<string, unknown>> = [];

    const mockApi = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      seenBodies.push(body);
      attempts++;

      if (attempts === 1) {
        res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "0.02" });
        res.end(JSON.stringify({ error: "rate limited" }));
        return;
      }
      if (attempts === 2) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "temporary outage" }));
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  headline: "Tariff check complete",
                  summary: "HTS 9405.21 carries 28.9% duty.",
                  metrics: { price: null, nested: { a: 1 }, duty_pct: 28.9 },
                }),
              },
            },
          ],
          usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
        })
      );
    });

    await new Promise<void>((r) => mockApi.listen(0, "127.0.0.1", r));
    const port = (mockApi.address() as { port: number }).port;

    try {
      // 1. Test retry + reasoning model (gpt-5 must NOT send temperature) + unknown cost on non-official baseUrl
      const driver = new OpenAIDriver({
        apiKey: "test-key",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: "gpt-5",
        temperature: 0.2,
        baseRetryDelayMs: 10,
        maxRetries: 3,
      });

      const out = await driver.execute(sampleInput({ model: "gpt-5" }));
      assert.equal(attempts, 3, "Should retry 429 and 503 then succeed on attempt 3");
      assert.equal("temperature" in seenBodies[0]!, false, "gpt-5 must NOT receive temperature");
      assert.equal(out.usage.costUsd, null, "Non-official / unknown model costUsd must be null");
      assert.equal("price" in out.envelope.metrics, false);
      assert.equal(out.envelope.metrics.nested, '{"a":1}');
      assert.equal(out.envelope.metrics.duty_pct, 28.9);

      // 2. Verify helper behavior on official pricing table & reasoning model check
      assert.equal(supportsTemperature("o3-mini"), false);
      assert.equal(supportsTemperature("gpt-5-mini"), false);
      assert.equal(supportsTemperature("gpt-4o-mini"), true);
      assert.ok(lookupModelPricing("gpt-4o-mini", undefined, true) !== null);
      assert.equal(lookupModelPricing("unknown-custom-model", undefined, true), null);
    } finally {
      await new Promise<void>((r) => mockApi.close(() => r()));
    }
  });

  it("aborts cleanly via AbortSignal.any on timeout", async () => {
    const hangingApi = http.createServer((_req, _res) => {
      // Never responds
    });
    await new Promise<void>((r) => hangingApi.listen(0, "127.0.0.1", r));
    const port = (hangingApi.address() as { port: number }).port;

    try {
      const driver = new OpenAIDriver({
        apiKey: "test-key",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        timeoutMs: 80,
        maxRetries: 0,
      });
      await assert.rejects(() => driver.execute(sampleInput()), /timeout|aborted/i);
    } finally {
      await new Promise<void>((r) => hangingApi.close(() => r()));
    }
  });
});

describe("CodexCliDriver Hardening (P1-5 & T7)", () => {
  it("reads prompt strictly from stdin, uses --output-last-message, fails on bad JSON, kills on timeout, and works via Windows .cmd shim", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pyradesk-codex-test-"));
    const scriptJs = path.join(tmpDir, "fake-codex.mjs");
    fs.writeFileSync(
      scriptJs,
      `import fs from "node:fs";
const args = process.argv.slice(2);
const outIdx = args.indexOf("--output-last-message");
const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
const mode = process.env.FAKE_CODEX_MODE || "ok";
let stdin = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) stdin += chunk;

if (mode === "hang") {
  await new Promise((r) => setTimeout(r, 15000));
}
if (mode === "bad-json") {
  if (outFile) fs.writeFileSync(outFile, "not valid json at all", "utf8");
  process.exit(0);
}
// Verify prompt arrived over stdin (and last arg is "-")
if (args.at(-1) !== "-" || !stdin.includes("Test Driver Goal")) {
  console.error("Expected prompt via stdin with '-' arg");
  process.exit(2);
}
if (outFile) {
  fs.writeFileSync(outFile, JSON.stringify({
    headline: "Codex stdin ok",
    summary: "Processed isolated prompt from stdin cleanly.",
    metrics: { price: null, nested: { a: 1 }, stdinLen: stdin.length }
  }), "utf8");
}
console.log("noisy stdout logs {not: valid} should be ignored");
`,
      "utf8"
    );

    const isWin = process.platform === "win32";
    const shimPath = path.join(tmpDir, isWin ? "fake-codex.cmd" : "fake-codex.sh");
    if (isWin) {
      fs.writeFileSync(shimPath, `@echo off\r\n"${process.execPath}" "${scriptJs}" %*\r\n`, "utf8");
    } else {
      fs.writeFileSync(shimPath, `#!/usr/bin/env sh\nexec "${process.execPath}" "${scriptJs}" "$@"\n`, {
        encoding: "utf8",
        mode: 0o755,
      });
    }

    try {
      // 1. Happy path through Windows .cmd shim (or POSIX .sh) with stdin + --output-last-message + null/nested metrics
      process.env.FAKE_CODEX_MODE = "ok";
      const driver = new CodexCliDriver({ bin: shimPath, timeoutMs: 5000 });
      const res = await driver.execute(sampleInput({ model: "codex-default" }));
      assert.equal(res.envelope.headline, "Codex stdin ok");
      assert.equal("price" in res.envelope.metrics, false);
      assert.equal(res.envelope.metrics.nested, '{"a":1}');
      assert.equal(res.usage.costUsd, null);

      // 2. Malformed JSON in --output-last-message must throw (NEVER silently succeed)
      process.env.FAKE_CODEX_MODE = "bad-json";
      await assert.rejects(() => driver.execute(sampleInput({ model: "codex-default" })), /Failed to parse envelope JSON/i);

      // 3. Timeout must kill hanging subprocess promptly
      process.env.FAKE_CODEX_MODE = "hang";
      const fastTimeoutDriver = new CodexCliDriver({ bin: shimPath, timeoutMs: 180 });
      const t0 = Date.now();
      await assert.rejects(() => fastTimeoutDriver.execute(sampleInput({ model: "codex-default" })), /timed out/i);
      assert.ok(Date.now() - t0 < 4000, "Hanging child process should be killed swiftly on timeout");

      // 4. Direct check of T7 equivalent: resolving and launching `npm --version` on Windows via resolveCliBinary/runCodexSubprocess
      if (isWin) {
        const spec = resolveCliBinary("npm", ["--version"]);
        assert.ok(spec.command.length > 0);
        const npmOut = await runCodexSubprocess({
          bin: "npm",
          args: ["--version"],
          stdinPrompt: "",
          timeoutMs: 10_000,
        });
        assert.match(npmOut.stdout.trim(), /^\d+\.\d+\.\d+/);
      }
    } finally {
      delete process.env.FAKE_CODEX_MODE;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
