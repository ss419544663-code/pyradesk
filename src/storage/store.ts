import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import type {
  NodeExecutionState,
  RunEvent,
  RunRecord,
  RunSnapshot,
  RunStatus,
} from "../core/schema.js";

const MAX_SNAPSHOT_EVENTS = 500;

interface SqliteStatement {
  run(...params: unknown[]): { lastInsertRowid?: number | bigint; changes?: number };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

export interface PyraStore {
  readonly backend: "sqlite" | "json";
  readonly dbPath: string;
  isOpen(): boolean;
  saveRun(run: RunRecord, nodes: NodeExecutionState[]): void;
  updateRunStatus(runId: string, status: RunStatus, completedAt?: string | null): void;
  tryAcquireRunLease(
    runId: string,
    ownerId: string,
    ownerPid: number,
    ttlMs: number,
    isLiveOwner?: (existingOwnerId: string, existingOwnerPid: number | null) => boolean
  ): boolean;
  renewRunLease(runId: string, ownerId: string, ttlMs: number): boolean;
  releaseRunLease(runId: string, ownerId: string): void;
  upsertNode(node: NodeExecutionState): void;
  appendEvent(event: Omit<RunEvent, "id">): RunEvent;
  listRuns(): RunRecord[];
  getRunSnapshot(runId: string): RunSnapshot | null;
  close(): void;
}

function isOsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function defaultIsLiveOwner(_ownerId: string, ownerPid: number | null): boolean {
  if (ownerPid === null) return true;
  return isOsPidAlive(ownerPid);
}

function computeTotals(nodes: NodeExecutionState[]): RunSnapshot["totals"] {
  let approved = 0;
  let running = 0;
  let awaitingGate = 0;
  let failed = 0;
  let pending = 0;
  let totalTokens = 0;
  let totalCostUsd = 0;
  let hasUnknownCost = false;

  for (const n of nodes) {
    if (n.status === "approved") approved++;
    else if (n.status === "running") running++;
    else if (n.status === "awaiting_gate") awaitingGate++;
    else if (n.status === "failed") failed++;
    else pending++;

    if (n.usage) {
      totalTokens += n.usage.totalTokens;
      if (n.usage.costUsd === null || n.usage.costUsd === undefined) {
        hasUnknownCost = true;
      } else {
        totalCostUsd += n.usage.costUsd;
      }
    }
  }

  return {
    totalNodes: nodes.length,
    approved,
    running,
    awaitingGate,
    failed,
    pending,
    totalTokens,
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
    hasUnknownCost,
    lateralMessages: 0,
  };
}

class SqlitePyraStore implements PyraStore {
  readonly backend = "sqlite" as const;
  readonly dbPath: string;
  private db: SqliteDatabase;
  private open = true;

  constructor(dbPath: string, DatabaseSyncCtor: new (filename: string) => SqliteDatabase) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSyncCtor(dbPath);
    this.db.exec("PRAGMA busy_timeout = 5000;");
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        blueprint_id TEXT NOT NULL,
        blueprint_name TEXT NOT NULL,
        blueprint_name_zh TEXT,
        goal TEXT NOT NULL,
        driver TEXT NOT NULL,
        model TEXT NOT NULL,
        max_concurrency INTEGER NOT NULL,
        auto_approve_gates INTEGER NOT NULL DEFAULT 0,
        owner_id TEXT,
        owner_pid INTEGER,
        lease_expires_at TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        blueprint_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS node_states (
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        parent_id TEXT,
        tier INTEGER NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        envelope_json TEXT,
        usage_json TEXT,
        error TEXT,
        operator_feedback TEXT,
        gate_note TEXT,
        PRIMARY KEY (run_id, node_id)
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        node_id TEXT,
        type TEXT NOT NULL,
        message TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        payload_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_events_run ON events(run_id, id);
    `);

    const cols = new Set(this.db.prepare("PRAGMA table_info(runs)").all().map((c) => String(c.name)));
    if (!cols.has("auto_approve_gates")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN auto_approve_gates INTEGER NOT NULL DEFAULT 0;");
    }
    if (!cols.has("owner_id")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN owner_id TEXT;");
    }
    if (!cols.has("owner_pid")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN owner_pid INTEGER;");
    }
    if (!cols.has("lease_expires_at")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN lease_expires_at TEXT;");
    }
  }

  isOpen(): boolean {
    return this.open;
  }

  saveRun(run: RunRecord, nodes: NodeExecutionState[]): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO runs
        (id, blueprint_id, blueprint_name, blueprint_name_zh, goal, driver, model, max_concurrency, auto_approve_gates, owner_id, owner_pid, lease_expires_at, status, created_at, updated_at, completed_at, blueprint_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        run.id,
        run.blueprintId,
        run.blueprintName,
        run.blueprintNameZh ?? null,
        run.goal,
        run.driver,
        run.model,
        run.maxConcurrency,
        run.autoApproveGates ? 1 : 0,
        run.ownerId ?? null,
        run.ownerPid ?? null,
        run.leaseExpiresAt ?? null,
        run.status,
        run.createdAt,
        run.updatedAt,
        run.completedAt,
        JSON.stringify(run.blueprint)
      );
    for (const node of nodes) {
      this.upsertNode(node);
    }
  }

  updateRunStatus(runId: string, status: RunStatus, completedAt: string | null = null): void {
    const now = new Date().toISOString();
    this.db
      .prepare(`UPDATE runs SET status = ?, updated_at = ?, completed_at = COALESCE(?, completed_at) WHERE id = ?`)
      .run(status, now, completedAt, runId);
  }

  tryAcquireRunLease(
    runId: string,
    ownerId: string,
    ownerPid: number,
    ttlMs: number,
    isLiveOwner: (existingOwnerId: string, existingOwnerPid: number | null) => boolean = defaultIsLiveOwner
  ): boolean {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + ttlMs).toISOString();

    const row = this.db
      .prepare(`SELECT owner_id, owner_pid, lease_expires_at FROM runs WHERE id = ?`)
      .get(runId);
    if (!row) return false;

    const existingOwner = row.owner_id ? String(row.owner_id) : null;
    const existingPid = row.owner_pid !== null && row.owner_pid !== undefined ? Number(row.owner_pid) : null;
    const existingExp = row.lease_expires_at ? String(row.lease_expires_at) : null;

    if (existingOwner && existingOwner !== ownerId) {
      // L3: If the previous owner has a recorded PID and that process/handle is STILL ALIVE,
      // NEVER reclaim even if lease_expires_at passed (protects against laptop sleep / event-loop stalls).
      if (existingPid !== null) {
        if (isLiveOwner(existingOwner, existingPid)) {
          return false;
        }
        // Confirmed dead PID / closed local handle -> CAS reclaim from exact existingOwner
        const reclaimed = this.db
          .prepare(
            `UPDATE runs SET owner_id = ?, owner_pid = ?, lease_expires_at = ?, updated_at = ?
             WHERE id = ? AND owner_id = ?`
          )
          .run(ownerId, ownerPid, expiresIso, nowIso, runId, existingOwner);
        return Number(reclaimed.changes ?? 0) === 1;
      }

      // Legacy row without owner_pid: only reclaim once expired
      if (existingExp && existingExp > nowIso) {
        return false;
      }
      const reclaimedLegacy = this.db
        .prepare(
          `UPDATE runs SET owner_id = ?, owner_pid = ?, lease_expires_at = ?, updated_at = ?
           WHERE id = ? AND owner_id = ? AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`
        )
        .run(ownerId, ownerPid, expiresIso, nowIso, runId, existingOwner, nowIso);
      return Number(reclaimedLegacy.changes ?? 0) === 1;
    }

    const res = this.db
      .prepare(
        `UPDATE runs SET owner_id = ?, owner_pid = ?, lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND (owner_id IS NULL OR owner_id = ?)`
      )
      .run(ownerId, ownerPid, expiresIso, nowIso, runId, ownerId);
    return Number(res.changes ?? 0) === 1;
  }

  renewRunLease(runId: string, ownerId: string, ttlMs: number): boolean {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + ttlMs).toISOString();
    const res = this.db
      .prepare(`UPDATE runs SET lease_expires_at = ?, updated_at = ? WHERE id = ? AND owner_id = ?`)
      .run(expiresIso, nowIso, runId, ownerId);
    return Number(res.changes ?? 0) === 1;
  }

  releaseRunLease(runId: string, ownerId: string): void {
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE runs SET owner_id = NULL, owner_pid = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE id = ? AND owner_id = ?`
      )
      .run(nowIso, runId, ownerId);
  }

  upsertNode(node: NodeExecutionState): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO node_states
        (run_id, node_id, parent_id, tier, status, attempts, started_at, finished_at, envelope_json, usage_json, error, operator_feedback, gate_note)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        node.runId,
        node.nodeId,
        node.parentId,
        node.tier,
        node.status,
        node.attempts,
        node.startedAt,
        node.finishedAt,
        node.envelope ? JSON.stringify(node.envelope) : null,
        node.usage ? JSON.stringify(node.usage) : null,
        node.error,
        node.operatorFeedback,
        node.gateNote
      );
  }

  appendEvent(event: Omit<RunEvent, "id">): RunEvent {
    const res = this.db
      .prepare(
        `INSERT INTO events (run_id, node_id, type, message, timestamp, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        event.runId,
        event.nodeId,
        event.type,
        event.message,
        event.timestamp,
        event.payload ? JSON.stringify(event.payload) : null
      );
    return {
      ...event,
      id: Number(res.lastInsertRowid ?? 0),
    };
  }

  listRuns(): RunRecord[] {
    const rows = this.db.prepare(`SELECT * FROM runs ORDER BY created_at DESC LIMIT 50`).all();
    return rows.map((row) => this.mapRunRow(row));
  }

  getRunSnapshot(runId: string): RunSnapshot | null {
    const row = this.db.prepare(`SELECT * FROM runs WHERE id = ?`).get(runId);
    if (!row) return null;
    const run = this.mapRunRow(row);
    const nodeRows = this.db
      .prepare(`SELECT * FROM node_states WHERE run_id = ? ORDER BY tier ASC, node_id ASC`)
      .all(runId);
    const nodes: NodeExecutionState[] = nodeRows.map((r) => ({
      runId: String(r.run_id),
      nodeId: String(r.node_id),
      parentId: r.parent_id === null ? null : String(r.parent_id),
      tier: Number(r.tier),
      status: String(r.status) as NodeExecutionState["status"],
      attempts: Number(r.attempts),
      startedAt: r.started_at ? String(r.started_at) : null,
      finishedAt: r.finished_at ? String(r.finished_at) : null,
      envelope: r.envelope_json ? JSON.parse(String(r.envelope_json)) : null,
      usage: r.usage_json ? JSON.parse(String(r.usage_json)) : null,
      error: r.error ? String(r.error) : null,
      operatorFeedback: r.operator_feedback ? String(r.operator_feedback) : null,
      gateNote: r.gate_note ? String(r.gate_note) : null,
    }));

    const eventRows = this.db
      .prepare(`SELECT * FROM events WHERE run_id = ? ORDER BY id DESC LIMIT ?`)
      .all(runId, MAX_SNAPSHOT_EVENTS)
      .reverse();
    const events: RunEvent[] = eventRows.map((e) => ({
      id: Number(e.id),
      runId: String(e.run_id),
      nodeId: e.node_id ? String(e.node_id) : null,
      type: String(e.type) as RunEvent["type"],
      message: String(e.message),
      timestamp: String(e.timestamp),
      payload: e.payload_json ? JSON.parse(String(e.payload_json)) : undefined,
    }));

    return {
      run,
      nodes,
      events,
      totals: computeTotals(nodes),
    };
  }

  close(): void {
    this.open = false;
    this.db.close();
  }

  private mapRunRow(row: Record<string, unknown>): RunRecord {
    return {
      id: String(row.id),
      blueprintId: String(row.blueprint_id),
      blueprintName: String(row.blueprint_name),
      blueprintNameZh: row.blueprint_name_zh ? String(row.blueprint_name_zh) : undefined,
      goal: String(row.goal),
      driver: String(row.driver) as RunRecord["driver"],
      model: String(row.model),
      maxConcurrency: Number(row.max_concurrency),
      autoApproveGates: Boolean(Number(row.auto_approve_gates ?? 0)),
      ownerId: row.owner_id ? String(row.owner_id) : null,
      ownerPid: row.owner_pid !== null && row.owner_pid !== undefined ? Number(row.owner_pid) : null,
      leaseExpiresAt: row.lease_expires_at ? String(row.lease_expires_at) : null,
      status: String(row.status) as RunStatus,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      completedAt: row.completed_at ? String(row.completed_at) : null,
      blueprint: JSON.parse(String(row.blueprint_json)),
    };
  }
}

interface JsonStoreData {
  runs: Record<string, RunRecord>;
  nodes: Record<string, Record<string, NodeExecutionState>>;
  events: Record<string, RunEvent[]>;
  nextEventId: number;
}

const activeJsonLocks = new Set<string>();

function acquireJsonLockFile(dbPath: string): string | null {
  if (dbPath === ":memory:") return null;
  const resolved = path.resolve(dbPath);
  const lockPath = `${resolved}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const tryCreate = () => {
    const fd = fs.openSync(lockPath, "wx");
    try {
      fs.writeFileSync(
        fd,
        JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }),
        "utf8"
      );
    } finally {
      fs.closeSync(fd);
    }
    activeJsonLocks.add(lockPath);
  };

  try {
    tryCreate();
    return lockPath;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
  }

  // Lock file exists — check whether holder PID is still alive
  let holderPid: number | null = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: number };
    if (typeof parsed.pid === "number") holderPid = parsed.pid;
  } catch {
    // Unparseable / torn lock file
  }

  if (holderPid === process.pid && activeJsonLocks.has(lockPath)) {
    throw new Error(`JSON store "${dbPath}" is already exclusively locked by an active handle in PID ${process.pid}`);
  }
  if (holderPid !== null && holderPid !== process.pid && isOsPidAlive(holderPid)) {
    throw new Error(`JSON store "${dbPath}" is exclusively locked by live process PID ${holderPid}`);
  }

  // Stale lock from dead process — unlink and retry atomic create once
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // Another process may have removed or replaced it
  }
  try {
    tryCreate();
    return lockPath;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
      throw new Error(`JSON store "${dbPath}" is exclusively locked by another process`);
    }
    throw err;
  }
}

export class JsonFilePyraStore implements PyraStore {
  readonly backend = "json" as const;
  readonly dbPath: string;
  private data: JsonStoreData;
  private open = true;
  private readonly lockPath: string | null;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    this.lockPath = acquireJsonLockFile(dbPath);
    if (dbPath !== ":memory:" && fs.existsSync(dbPath)) {
      this.data = JSON.parse(fs.readFileSync(dbPath, "utf8")) as JsonStoreData;
    } else {
      this.data = { runs: {}, nodes: {}, events: {}, nextEventId: 1 };
    }
  }

  isOpen(): boolean {
    return this.open;
  }

  private reloadFromDiskIfFile(): void {
    if (this.dbPath !== ":memory:" && fs.existsSync(this.dbPath)) {
      try {
        this.data = JSON.parse(fs.readFileSync(this.dbPath, "utf8")) as JsonStoreData;
      } catch {
        // Keep in-memory state if transient read error
      }
    }
  }

  private flush(): void {
    if (this.dbPath === ":memory:") return;
    const dir = path.dirname(this.dbPath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = path.join(
      dir,
      `.${path.basename(this.dbPath)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`
    );
    fs.writeFileSync(tmpPath, JSON.stringify(this.data, null, 2), "utf8");
    fs.renameSync(tmpPath, this.dbPath);
  }

  saveRun(run: RunRecord, nodes: NodeExecutionState[]): void {
    this.data.runs[run.id] = { ...run, autoApproveGates: Boolean(run.autoApproveGates) };
    this.data.nodes[run.id] = {};
    for (const n of nodes) {
      this.data.nodes[run.id]![n.nodeId] = n;
    }
    this.data.events[run.id] = this.data.events[run.id] ?? [];
    this.flush();
  }

  updateRunStatus(runId: string, status: RunStatus, completedAt: string | null = null): void {
    const run = this.data.runs[runId];
    if (!run) return;
    run.status = status;
    run.updatedAt = new Date().toISOString();
    if (completedAt) run.completedAt = completedAt;
    this.flush();
  }

  tryAcquireRunLease(
    runId: string,
    ownerId: string,
    ownerPid: number,
    ttlMs: number,
    isLiveOwner: (existingOwnerId: string, existingOwnerPid: number | null) => boolean = defaultIsLiveOwner
  ): boolean {
    this.reloadFromDiskIfFile();
    const run = this.data.runs[runId];
    if (!run) return false;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    if (run.ownerId && run.ownerId !== ownerId) {
      const existingPid = run.ownerPid ?? null;
      if (existingPid !== null) {
        if (isLiveOwner(run.ownerId, existingPid)) return false;
      } else if (run.leaseExpiresAt && run.leaseExpiresAt > nowIso) {
        return false;
      }
    }
    run.ownerId = ownerId;
    run.ownerPid = ownerPid;
    run.leaseExpiresAt = new Date(nowMs + ttlMs).toISOString();
    run.updatedAt = nowIso;
    this.flush();
    return true;
  }

  renewRunLease(runId: string, ownerId: string, ttlMs: number): boolean {
    const run = this.data.runs[runId];
    if (!run || run.ownerId !== ownerId) return false;
    const nowMs = Date.now();
    run.leaseExpiresAt = new Date(nowMs + ttlMs).toISOString();
    run.updatedAt = new Date(nowMs).toISOString();
    this.flush();
    return true;
  }

  releaseRunLease(runId: string, ownerId: string): void {
    const run = this.data.runs[runId];
    if (!run || run.ownerId !== ownerId) return;
    run.ownerId = null;
    run.ownerPid = null;
    run.leaseExpiresAt = null;
    run.updatedAt = new Date().toISOString();
    this.flush();
  }

  upsertNode(node: NodeExecutionState): void {
    this.data.nodes[node.runId] = this.data.nodes[node.runId] ?? {};
    this.data.nodes[node.runId]![node.nodeId] = node;
    this.flush();
  }

  appendEvent(event: Omit<RunEvent, "id">): RunEvent {
    const full: RunEvent = { ...event, id: this.data.nextEventId++ };
    const list = (this.data.events[event.runId] = this.data.events[event.runId] ?? []);
    list.push(full);
    if (list.length > MAX_SNAPSHOT_EVENTS) {
      this.data.events[event.runId] = list.slice(-MAX_SNAPSHOT_EVENTS);
    }
    this.flush();
    return full;
  }

  listRuns(): RunRecord[] {
    this.reloadFromDiskIfFile();
    return Object.values(this.data.runs)
      .map((r) => ({ ...r, autoApproveGates: Boolean(r.autoApproveGates) }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getRunSnapshot(runId: string): RunSnapshot | null {
    this.reloadFromDiskIfFile();
    const run = this.data.runs[runId];
    if (!run) return null;
    const nodes = Object.values(this.data.nodes[runId] ?? {}).sort(
      (a, b) => a.tier - b.tier || a.nodeId.localeCompare(b.nodeId)
    );
    const events = (this.data.events[runId] ?? []).slice(-MAX_SNAPSHOT_EVENTS);
    return {
      run: { ...run, autoApproveGates: Boolean(run.autoApproveGates) },
      nodes,
      events,
      totals: computeTotals(nodes),
    };
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    try {
      this.flush();
    } finally {
      if (this.lockPath) {
        activeJsonLocks.delete(this.lockPath);
        try {
          if (fs.existsSync(this.lockPath)) fs.unlinkSync(this.lockPath);
        } catch {
          // Ignore unlock cleanup errors
        }
      }
    }
  }
}

export function createStore(dbPath?: string, opts?: { forceJson?: boolean }): PyraStore {
  const target = dbPath ?? process.env.PYRADESK_DB ?? path.resolve(process.cwd(), ".pyradesk", "pyradesk.db");
  if (!opts?.forceJson) {
    try {
      const req = createRequire(import.meta.url);
      const sqlite = req("node:sqlite") as { DatabaseSync?: new (filename: string) => SqliteDatabase };
      if (sqlite?.DatabaseSync) {
        return new SqlitePyraStore(target, sqlite.DatabaseSync);
      }
    } catch {
      // Graceful fallback on Node < 22.5 without node:sqlite
    }
  }
  const jsonPath = target === ":memory:" ? ":memory:" : target.replace(/\.db$/i, ".json");
  return new JsonFilePyraStore(jsonPath);
}
