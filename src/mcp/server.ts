import readline from "node:readline";
import { getBlueprintByIdOrPath, loadBuiltInBlueprints } from "../core/blueprints.js";
import { PyramidScheduler, renderRunMarkdownReport } from "../core/scheduler.js";
import type { PyraStore } from "../storage/store.js";
import type { DriverName } from "../core/schema.js";
import { PYRADESK_VERSION } from "../version.js";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: "pyradesk_list_blueprints",
    description: "List built-in single-upward pyramid blueprints (e.g. global-trade-launch, repo-architecture-audit).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "pyradesk_start_run",
    description: "Launch a strict single-upward pyramid agent run with zero lateral crosstalk.",
    inputSchema: {
      type: "object",
      properties: {
        blueprintId: { type: "string", description: "Blueprint id, default global-trade-launch" },
        goal: { type: "string", description: "Project or product goal for the pyramid" },
        driver: { type: "string", enum: ["mock", "openai", "codex-cli"], description: "Execution driver" },
        maxConcurrency: { type: "number", description: "Parallel worker pool size (1-16)" },
        autoApproveGates: { type: "boolean", description: "Auto-approve human gates for unattended runs" },
        waitForStop: { type: "boolean", description: "Wait until run completes, fails, or pauses at a gate" },
        timeoutMs: {
          type: "number",
          description: "Optional timeout in ms when waitForStop=true (omit for no timeout)",
        },
      },
    },
  },
  {
    name: "pyradesk_get_run",
    description: "Inspect a pyramid run snapshot, node upward envelopes, and human gate status.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        format: { type: "string", enum: ["json", "markdown"] },
      },
      required: ["runId"],
    },
  },
  {
    name: "pyradesk_approve_gate",
    description: "Approve a paused Human Gate node so its validated envelope transmits upward to its parent.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        nodeId: { type: "string" },
        note: { type: "string" },
      },
      required: ["runId", "nodeId"],
    },
  },
  {
    name: "pyradesk_rerun_node",
    description: "Reject a gate or surgically re-run one node with operator feedback (preserves completed sibling branches).",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        nodeId: { type: "string" },
        feedback: { type: "string" },
      },
      required: ["runId", "nodeId"],
    },
  },
];

export function startMcpStdioServer(store: PyraStore, scheduler: PyramidScheduler): void {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  const writeResponse = (msg: Record<string, unknown>) => {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  };

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      writeResponse({ id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }

    if (req.id === undefined) {
      return;
    }

    try {
      if (req.method === "initialize") {
        writeResponse({
          id: req.id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "pyradesk", version: PYRADESK_VERSION },
          },
        });
        return;
      }

      if (req.method === "tools/list") {
        writeResponse({ id: req.id, result: { tools: TOOLS } });
        return;
      }

      if (req.method === "tools/call") {
        const name = String(req.params?.name ?? "");
        const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
        let text = "";
        let isError = false;

        if (name === "pyradesk_list_blueprints") {
          const list = loadBuiltInBlueprints().map((b) => ({
            id: b.id,
            name: b.name,
            category: b.category,
            nodeCount: b.nodes.length,
            defaultGoal: b.defaultGoal,
          }));
          text = JSON.stringify(list, null, 2);
        } else if (name === "pyradesk_start_run") {
          const bp = getBlueprintByIdOrPath(String(args.blueprintId || "global-trade-launch"));
          const timeoutMs =
            typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0
              ? args.timeoutMs
              : undefined;
          let snap = scheduler.createRun({
            blueprint: bp,
            goal: args.goal ? String(args.goal) : undefined,
            driver: (args.driver ? String(args.driver) : "mock") as DriverName,
            maxConcurrency: typeof args.maxConcurrency === "number" ? args.maxConcurrency : 4,
            autoApproveGates: Boolean(args.autoApproveGates),
          });
          if (args.waitForStop) {
            try {
              snap = await scheduler.waitForRunEnd(snap.run.id, timeoutMs);
            } catch (err: unknown) {
              const partial = store.getRunSnapshot(snap.run.id) ?? snap;
              text = JSON.stringify(
                {
                  error: err instanceof Error ? err.message : String(err),
                  runId: partial.run.id,
                  status: partial.run.status,
                  totals: partial.totals,
                  partialReport: renderRunMarkdownReport(partial),
                },
                null,
                2
              );
              isError = true;
            }
          }
          if (!isError) {
            text = JSON.stringify({ runId: snap.run.id, status: snap.run.status, totals: snap.totals }, null, 2);
          }
        } else if (name === "pyradesk_get_run") {
          const snap = store.getRunSnapshot(String(args.runId));
          if (!snap) throw new Error(`Run "${args.runId}" not found`);
          text = args.format === "markdown" ? renderRunMarkdownReport(snap) : JSON.stringify(snap, null, 2);
        } else if (name === "pyradesk_approve_gate") {
          const snap = scheduler.approveGate(
            String(args.runId),
            String(args.nodeId),
            args.note ? String(args.note) : undefined
          );
          text = JSON.stringify({ runId: snap.run.id, status: snap.run.status, totals: snap.totals }, null, 2);
        } else if (name === "pyradesk_rerun_node") {
          const snap = scheduler.rerunNode(
            String(args.runId),
            String(args.nodeId),
            args.feedback ? String(args.feedback) : undefined
          );
          text = JSON.stringify({ runId: snap.run.id, status: snap.run.status, totals: snap.totals }, null, 2);
        } else {
          throw new Error(`Unknown tool "${name}"`);
        }

        writeResponse({
          id: req.id,
          result: { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) },
        });
        return;
      }

      writeResponse({ id: req.id, error: { code: -32601, message: `Method not found: ${req.method}` } });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      writeResponse({
        id: req.id,
        result: { content: [{ type: "text", text: `Error: ${message}` }], isError: true },
      });
    }
  });
}
