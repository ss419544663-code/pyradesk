import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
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
import { PYRADESK_VERSION } from "../version.js";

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

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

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
  host: string;
  authToken: string | null;
  close(): Promise<void>;
}

export async function startWatchtowerServer(opts: {
  store: PyraStore;
  scheduler: PyramidScheduler;
  host?: string;
  port?: number;
  authToken?: string;
  allowedOrigins?: string[];
}): Promise<WatchtowerServer> {
  const host = opts.host ?? "127.0.0.1";
  const requestedPort = opts.port ?? 3847;
  const uiDir = resolveUiDistDir();
  const loopbackOnly = isLoopbackHost(host);

  // Binding a non-loopback address mandates bearer token authentication
  const authToken = loopbackOnly
    ? (opts.authToken ?? null)
    : (opts.authToken ?? process.env.PYRADESK_TOKEN ?? crypto.randomBytes(24).toString("hex"));

  let actualPort = requestedPort;
  let allowedHosts = new Set<string>();
  let allowedOrigins = new Set<string>();

  const refreshSecuritySets = (port: number) => {
    actualPort = port;
    allowedHosts = new Set<string>([
      `127.0.0.1:${port}`,
      `localhost:${port}`,
      `[::1]:${port}`,
    ]);
    if (port === 80) {
      allowedHosts.add("127.0.0.1");
      allowedHosts.add("localhost");
      allowedHosts.add("[::1]");
    }
    if (!loopbackOnly && host !== "0.0.0.0" && host !== "::") {
      allowedHosts.add(`${host}:${port}`);
      if (port === 80) allowedHosts.add(host);
    }

    const envOrigins = (process.env.PYRADESK_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    allowedOrigins = new Set<string>([
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      `http://[::1]:${port}`,
      ...envOrigins,
      ...(opts.allowedOrigins ?? []),
    ]);
    if (!loopbackOnly && host !== "0.0.0.0" && host !== "::") {
      allowedOrigins.add(`http://${host}:${port}`);
    }
  };

  const isHostAllowed = (rawHost: string | undefined): boolean => {
    if (!rawHost) return false;
    const h = rawHost.trim().toLowerCase();
    if (loopbackOnly) {
      return allowedHosts.has(h);
    }
    if (allowedHosts.has(h)) return true;
    // For wildcard bind (0.0.0.0 / ::), still enforce strict host:port format matching actualPort
    if (host === "0.0.0.0" || host === "::") {
      const m = h.match(/^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::(\d+))?$/);
      if (!m) return false;
      const portPart = m[2] ? Number(m[2]) : 80;
      return portPart === actualPort;
    }
    return false;
  };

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
    const method = (req.method ?? "GET").toUpperCase();

    // 1. DNS Rebinding defense: strictly validate Host header on ALL requests
    if (!isHostAllowed(req.headers.host)) {
      sendJson(res, 421, { error: `Misdirected Host header: "${req.headers.host ?? ""}"` });
      return;
    }

    // 2. CSRF defense: reject any request carrying a non-allowlisted Origin immediately
    const origin = req.headers.origin;
    if (origin !== undefined) {
      const normalizedOrigin = origin.trim();
      if (!allowedOrigins.has(normalizedOrigin)) {
        sendJson(res, 403, { error: `Origin "${normalizedOrigin}" is not allowed` });
        return;
      }
      res.setHeader("Access-Control-Allow-Origin", normalizedOrigin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    }

    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlObj = new URL(req.url ?? "/", `http://${req.headers.host}`);
    const pathname = urlObj.pathname;

    // 3. Non-loopback bearer token gate on all API endpoints
    if (authToken && pathname.startsWith("/api/")) {
      const authHeader = req.headers.authorization ?? "";
      const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      const queryToken = pathname.endsWith("/stream") ? (urlObj.searchParams.get("token") ?? "") : "";
      const presented = bearer || queryToken;
      if (!presented || !timingSafeEqualStr(presented, authToken)) {
        sendJson(res, 401, { error: "Unauthorized: valid Bearer token required" });
        return;
      }
    }

    // 4. Strict Content-Type: application/json on ALL non-GET/HEAD requests (blocks simple-request CSRF)
    if (method !== "GET" && method !== "HEAD") {
      const rawCt = req.headers["content-type"] ?? "";
      const mediaType = rawCt.split(";")[0]?.trim().toLowerCase() ?? "";
      if (mediaType !== "application/json") {
        sendJson(res, 415, { error: "Unsupported Media Type: Content-Type must be application/json" });
        return;
      }
    }

    try {
      if (method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          service: "pyradesk",
          version: PYRADESK_VERSION,
          storage: opts.store.backend,
          lateralCrosstalkAllowed: false,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/blueprints") {
        const blueprints = loadBuiltInBlueprints();
        sendJson(res, 200, { blueprints });
        return;
      }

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
  const resolvedPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  refreshSecuritySets(resolvedPort);
  const url = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${resolvedPort}`;

  return {
    server,
    url,
    port: resolvedPort,
    host,
    authToken,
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
