#!/usr/bin/env node
import { getBlueprintByIdOrPath, loadBuiltInBlueprints } from "./core/blueprints.js";
import { PyramidScheduler, renderRunMarkdownReport } from "./core/scheduler.js";
import { createStore } from "./storage/store.js";
import { startWatchtowerServer } from "./server/http.js";
import { startMcpStdioServer } from "./mcp/server.js";
import type { DriverName } from "./core/schema.js";
import { PYRADESK_VERSION } from "./version.js";

function parseFlags(args: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function parseIntFlag(raw: string | boolean | undefined, name: string, fallback: number, min: number, max: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Invalid --${name} "${String(raw)}": expected integer in [${min}, ${max}]`);
  }
  return n;
}

function parseOptionalTimeoutMs(raw: string | boolean | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid --timeout "${String(raw)}": expected positive milliseconds`);
  }
  return Math.floor(n);
}

function printHelp(): void {
  console.log(`PyraDesk v${PYRADESK_VERSION} — Strict Single-Upward Pyramid Multi-Agent Orchestrator

Usage:
  pyradesk demo [--port 3847] [--host 127.0.0.1] [--allow-origin url]
                                        Start Watchtower UI & auto-launch the 28-node Foreign Trade demo
  pyradesk up [--port 3847] [--host 127.0.0.1] [--db path] [--token secret] [--allow-origin url]
                                        Start Watchtower UI + REST/SSE server (auto-resumes interrupted runs)
  pyradesk run <blueprint> [options]    Run a pyramid blueprint headlessly and print the Apex report
    --goal "<text>"                     Custom goal injected into all pyramid nodes
    --driver mock|openai|codex-cli      Execution driver (default: mock)
    --model "<name>"                    Override driver model
    --concurrency <1..16>               Parallel worker pool size (default: 4)
    --timeout <ms>                      Optional hard timeout in ms (default: unlimited)
    --auto-approve                      Auto-approve Human Gates in headless mode
  pyradesk blueprints                   List built-in pyramid blueprints
  pyradesk mcp                          Start stdio MCP server for Codex / Claude / Antigravity
`);
}

async function main(): Promise<void> {
  const { positional, flags } = parseFlags(process.argv.slice(2));
  const cmd = positional[0] ?? "help";

  if (cmd === "help" || cmd === "--help" || cmd === "-h" || flags.help) {
    printHelp();
    return;
  }

  if (cmd === "blueprints") {
    const list = loadBuiltInBlueprints();
    for (const bp of list) {
      const gates = bp.nodes.filter((n) => n.gate).length;
      console.log(`${bp.id.padEnd(26)} ${String(bp.nodes.length).padStart(2)} nodes  (${gates} gate)  ${bp.name}`);
    }
    return;
  }

  const dbPath = typeof flags.db === "string" ? flags.db : undefined;
  const store = createStore(dbPath);
  const scheduler = new PyramidScheduler(store);

  if (cmd === "mcp") {
    startMcpStdioServer(store, scheduler);
    return;
  }

  if (cmd === "run") {
    const bpTarget = positional[1] ?? "global-trade-launch";
    const blueprint = getBlueprintByIdOrPath(bpTarget);
    const driver = (typeof flags.driver === "string" ? flags.driver : "mock") as DriverName;
    const goal = typeof flags.goal === "string" ? flags.goal : blueprint.defaultGoal;
    const model = typeof flags.model === "string" ? flags.model : undefined;
    const maxConcurrency = parseIntFlag(flags.concurrency, "concurrency", 4, 1, 16);
    const timeoutMs = parseOptionalTimeoutMs(flags.timeout);
    const autoApproveGates = Boolean(flags["auto-approve"]);

    scheduler.on("event", ({ event }: { event: { type: string; nodeId: string | null; message: string } }) => {
      if (event.type === "node_upward_sent" || event.type === "node_gate_paused" || event.type === "node_failed") {
        console.error(`[pyradesk] ${event.type} (${event.nodeId ?? "-"}): ${event.message}`);
      }
    });

    const created = scheduler.createRun({
      blueprint,
      goal,
      driver,
      model,
      maxConcurrency,
      autoApproveGates,
    });

    try {
      const finalSnap = await scheduler.waitForRunEnd(created.run.id, timeoutMs);
      console.log(renderRunMarkdownReport(finalSnap));
      if (finalSnap.run.status === "awaiting_gate") {
        console.error(
          `\n[pyradesk] Run paused at Human Gate. Re-run with --auto-approve or open Watchtower (\`pyradesk up\`) to approve run ${finalSnap.run.id}.`
        );
        process.exitCode = 2;
      } else if (finalSnap.run.status === "failed") {
        console.error(`\n[pyradesk] Run ${finalSnap.run.id} ended in failed state.`);
        process.exitCode = 1;
      }
    } catch (err: unknown) {
      // On timeout or fatal wait error, still emit the partial Markdown report before exiting non-zero
      const partial = store.getRunSnapshot(created.run.id);
      if (partial) {
        console.log(renderRunMarkdownReport(partial));
      }
      console.error(`\n[pyradesk] ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    } finally {
      scheduler.shutdown();
      store.close();
    }
    return;
  }

  if (cmd === "up" || cmd === "demo") {
    const port = parseIntFlag(flags.port, "port", 3847, 0, 65535);
    const host = typeof flags.host === "string" ? flags.host : "127.0.0.1";
    const authToken = typeof flags.token === "string" ? flags.token : undefined;
    const allowedOrigins =
      typeof flags["allow-origin"] === "string"
        ? flags["allow-origin"]
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;

    const wt = await startWatchtowerServer({ store, scheduler, host, port, authToken, allowedOrigins });

    // Automatically recover and resume any runs left in `running` state before a previous crash
    const recovered = scheduler.recoverInterruptedRuns();
    if (recovered.length > 0) {
      console.log(`Recovered and resumed ${recovered.length} interrupted run(s): ${recovered.join(", ")}`);
    }

    if (cmd === "demo") {
      const existing = store.listRuns();
      if (existing.length === 0) {
        const bp = getBlueprintByIdOrPath("global-trade-launch");
        scheduler.createRun({
          blueprint: bp,
          goal: bp.defaultGoal,
          driver: "mock",
          maxConcurrency: 4,
          autoApproveGates: false,
        });
      }
    }

    console.log(`PyraDesk Watchtower running at ${wt.url} (host: ${wt.host}, storage: ${store.backend})`);
    if (wt.authToken) {
      console.log(`Non-loopback auth enabled. Bearer token: ${wt.authToken}`);
    }
    console.log(`Press Ctrl+C to stop.`);

    const shutdown = async () => {
      scheduler.shutdown();
      await wt.close();
      store.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
}

main().catch((err: unknown) => {
  console.error(`[pyradesk] Fatal error:`, err instanceof Error ? err.message : err);
  process.exit(1);
});
