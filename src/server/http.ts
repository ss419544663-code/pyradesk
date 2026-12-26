import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { DriverNameSchema, type RunSnapshot } from "../core/schema.js";
import {
  buildCustomPyramidBlueprint,
  getBlueprintByIdOrPath,
  loadBuiltInBlueprints,
} from "../core/blueprints.js";
import { PyramidScheduler, renderRunMarkdownReport } from "../core/scheduler.js";
import type { PyraStore } from "../storage/store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const CreateRunBodySchema = z.object({
  blueprintId: z.string().min(1).optional(),
  goal: z.string().min(1).max(600).optional(),
  driver: DriverNameSchema.optional().default("mock"),
  model: z.string().max(120).optional(),
  maxConcurrency: z.number().int().min(1).max(16).optional().default(4),
  autoApproveGates: z.boolean().optional().default(false),
  autoStart: z.boolean().optional().default(true),
  custom: z
    .object({
      name: z.string().min(1).max(120),
      branches: z
        .array(
          z.object({
            name: z.string().min(1).max(120),
            gate: z.boolean().optional(),
            tasks: z.array(z.string().min(1).max(200)).min(1).max(20),
          })
        )
        .min(1)
        .max(12),
    })
    .optional(),
});

const FeedbackBodySchema = z.object({
  feedback: z.string().min(1).max(1000).optional(),
  note: z.string().max(1000).optional(),
});

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
};

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 1024 * 1024) {
      throw new Error("Request body exceeds 1MB limit");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? JSON.parse(text) : {};
}

function resolveUiDistDir(): string {
  const candidates = [
    path.resolve(__dirname, "../ui"),
    path.resolve(__dirname, "../../dist/ui"),
    path.resolve(process.cwd(), "dist/ui"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "index.html"))) return c;
  }
  return candidates[0]!;
}

export interface WatchtowerServer {
  server: http.Server;
  url: string;
  port: number;
  close(): Promise<void>;
}

export async function startWatchtowerServer(opts: {
  store: PyraStore;
  scheduler: PyramidScheduler;
  host?: string;
  port?: number;
}): Promise<WatchtowerServer> {
  const host = opts.host ?? "127.0.0.1";
  const requestedPort = opts.port ?? 3847;
  const uiDir = resolveUiDistDir();

  // Track active SSE clients per runId (or "*" for all runs)
  const sseClients = new Map<http.ServerResponse, string>();

  const onSchedulerEvent = (payload: { runId: string; event: unknown; snapshot: RunSnapshot | null }) => {
    const frame = `event: update\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const [res, subscribedRunId] of sseClients.entries()) {
      if (subscribedRunId === "*" || subscribedRunId === payload.runId) {
        try {
          res.write(frame);
        } catch {
          sseClients.delete(res);
        }
      }
    }
  };
  opts.scheduler.on("event", onSchedulerEvent);

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url ?? "/", `http://${host}`);
    const pathname = urlObj.pathname;
    const method = (req.method ?? "GET").toUpperCase();

    // Local dev CORS support for Vite dev server on localhost only
    const origin = req.headers.origin;
    if (origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    }
    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      // Health
      if (method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          service: "pyradesk",
          version: "0.1.0",
          storage: opts.store.backend,
          lateralCrosstalkAllowed: false,
        });
        return;
      }

      // Blueprints list
      if (method === "GET" && pathname === "/api/blueprints") {
        const blueprints = loadBuiltInBlueprints();
        sendJson(res, 200, { blueprints });
        return;
      }

      // Runs list
      if (method === "GET" && pathname === "/api/runs") {
        const runs = opts.store.listRuns().map((r) => {
          const snap = opts.store.getRunSnapshot(r.id);
          return {
            id: r.id,
            blueprintId: r.blueprintId,
            blueprintName: r.blueprintName,
            blueprintNameZh: r.blueprintNameZh,
            goal: r.goal,
            driver: r.driver,
            model: r.model,
            status: r.status,
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
            totals: snap?.totals,
          };
        });
        sendJson(res, 200, { runs });
        return;
      }

      // Create run
      if (method === "POST" && pathname === "/api/runs") {
        const rawBody = await readJsonBody(req);
        const body = CreateRunBodySchema.parse(rawBody);
        const blueprint = body.custom
          ? buildCustomPyramidBlueprint({
              name: body.custom.name,
              goal: body.goal || body.custom.name,
              branches: body.custom.branches,
            })
          : getBlueprintByIdOrPath(body.blueprintId || "global-trade-launch");

        const snapshot = opts.scheduler.createRun({
          blueprint,
          goal: body.goal,
          driver: body.driver,
          model: body.model,
          maxConcurrency: body.maxConcurrency,
          autoApproveGates: body.autoApproveGates,
          autoStart: body.autoStart,
        });
        sendJson(res, 201, snapshot);
        return;
      }

      // Match /api/runs/:id/...
      const runMatch = pathname.match(/^\/api\/runs\/([a-zA-Z0-9_-]+)(?:\/(.*))?$/);
      if (runMatch) {
        const runId = runMatch[1]!;
        const sub = runMatch[2] ?? "";

        if (method === "GET" && sub === "") {
          const snap = opts.store.getRunSnapshot(runId);
          if (!snap) return sendJson(res, 404, { error: `Run "${runId}" not found` });
          return sendJson(res, 200, snap);
        }

        if (method === "GET" && sub === "export") {
          const snap = opts.store.getRunSnapshot(runId);
          if (!snap) return sendJson(res, 404, { error: `Run "${runId}" not found` });
          const md = renderRunMarkdownReport(snap);
          res.writeHead(200, {
            "Content-Type": "text/markdown; charset=utf-8",
            "Content-Disposition": `attachment; filename="${runId}-report.md"`,
          });
          res.end(md);
          return;
        }

        if (method === "GET" && sub === "stream") {
          const snap = opts.store.getRunSnapshot(runId);
          if (!snap) return sendJson(res, 404, { error: `Run "${runId}" not found` });
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
          });
          res.write(`event: snapshot\ndata: ${JSON.stringify({ runId, snapshot: snap })}\n\n`);
          sseClients.set(res, runId);
          const ping = setInterval(() => {
            try {
              res.write(": ping\n\n");
            } catch {
              clearInterval(ping);
              sseClients.delete(res);
            }
          }, 15_000);
          req.on("close", () => {
            clearInterval(ping);
            sseClients.delete(res);
          });
          return;
        }

        if (method === "POST" && sub === "start") {
          return sendJson(res, 200, opts.scheduler.startRun(runId));
        }
        if (method === "POST" && sub === "pause") {
          return sendJson(res, 200, opts.scheduler.pauseRun(runId));
        }
        if (method === "POST" && sub === "resume") {
          return sendJson(res, 200, opts.scheduler.resumeRun(runId));
        }

        const nodeAction = sub.match(/^nodes\/([a-zA-Z0-9_-]+)\/(approve|reject|rerun)$/);
        if (method === "POST" && nodeAction) {
          const nodeId = nodeAction[1]!;
          const action = nodeAction[2]!;
          const body = FeedbackBodySchema.parse(await readJsonBody(req));
          if (action === "approve") {
            return sendJson(res, 200, opts.scheduler.approveGate(runId, nodeId, body.note));
          }
          if (action === "reject") {
            return sendJson(
              res,
              200,
              opts.scheduler.rejectGate(runId, nodeId, body.feedback || "Rejected by operator — refine analysis")
            );
          }
          if (action === "rerun") {
            return sendJson(res, 200, opts.scheduler.rerunNode(runId, nodeId, body.feedback));
          }
        }
      }

      if (pathname.startsWith("/api/")) {
        sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
        return;
      }

      // Serve built Watchtower UI static assets
      const safeRel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const candidate = path.resolve(uiDir, safeRel);
      const insideUiDir = candidate.startsWith(uiDir);
      const filePath =
        insideUiDir && fs.existsSync(candidate) && fs.statSync(candidate).isFile()
          ? candidate
          : path.join(uiDir, "index.html");

      if (fs.existsSync(filePath)) {
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
          "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
        });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("PyraDesk API server is running. Build UI with `npm run build:ui` to serve Watchtower.");
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const status = message.includes("not found") ? 404 : 400;
      sendJson(res, status, { error: message });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  const url = `http://${host}:${actualPort}`;

  return {
    server,
    url,
    port: actualPort,
    close: async () => {
      opts.scheduler.off("event", onSchedulerEvent);
      for (const client of sseClients.keys()) {
        client.end();
      }
      sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
