import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Check,
  Clock,
  Download,
  FileCode2,
  GitBranch,
  Pause,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Triangle,
} from "lucide-react";
import type {
  Blueprint,
  BlueprintNode,
  DriverName,
  NodeExecutionState,
  RunSnapshot,
  RunSummary,
} from "./types";

type Lang = "zh" | "en";
type StageView = "pyramid" | "table" | "timeline";
type InspTab = "envelope" | "children" | "json";

const COPY = {
  zh: {
    workspace: "工作区",
    watchtower: "实时金字塔看台",
    branches: "业务分支（L2 主管）",
    blueprints: "已内置模板",
    runs: "历史运行账本",
    approved: "已上报",
    running: "执行中",
    gate: "待拍板",
    pause: "暂停调度",
    resume: "恢复调度",
    newRun: "新建金字塔立项",
    exportMd: "导出报告",
    pyramidView: "金字塔视图",
    tableView: "树表视图",
    timelineView: "时间线",
    lateralPolicy: "横向串话",
    lateralZero: "0（物理隔离）",
    topology: "传输拓扑",
    upwardOnly: "严格单向上报 ↑",
    concurrency: "并发上限",
    budget: "节点摘要封顶",
    gateTitle: "人工门禁触发 · 放行前不会上传上级",
    approveBtn: "批准并向上传输 ↑",
    rejectBtn: "打回重跑",
    rerunBtn: "单点重跑此节点",
    feedbackPlaceholder: "可选：输入补充指令或打回理由（将注入本次重跑）",
    tabEnvelope: "上报信封",
    tabChildren: "下级回执",
    tabJson: "JSON",
    summaryLabel: "压缩摘要（单向上传契约）",
    metricsLabel: "结构化关键字段",
    blockersLabel: "风险卡点（Blockers）",
    noEnvelope: "该节点尚未完成执行或正在等待所有下级节点上报。",
    legendOk: "已验证上报",
    legendRun: "执行中",
    legendGate: "人工门禁",
    legendErr: "失败待重试",
    legendIdle: "待调度",
    modalTitle: "新建金字塔立项",
    blueprintLabel: "选择蓝图模板",
    goalLabel: "立项 / 调研目标",
    driverLabel: "执行引擎（Driver）",
    concLabel: "并发上限（Workers）",
    launch: "立即启动金字塔",
    cancel: "取消",
    customOption: "自定义金字塔分支…",
    customName: "项目名称",
    customBranches: "分支与子项（每行格式：分支名: 子项1, 子项2, 子项3）",
  },
  en: {
    workspace: "Workspace",
    watchtower: "Pyramid watchtower",
    branches: "Branches (L2 Leads)",
    blueprints: "Built-in blueprints",
    runs: "Run ledger",
    approved: "approved",
    running: "active",
    gate: "gate",
    pause: "Pause",
    resume: "Resume",
    newRun: "New pyramid run",
    exportMd: "Export MD",
    pyramidView: "Pyramid",
    tableView: "Tree table",
    timelineView: "Timeline",
    lateralPolicy: "Lateral talk",
    lateralZero: "0 (blocked)",
    topology: "Topology",
    upwardOnly: "Single-upward ↑",
    concurrency: "Concurrency",
    budget: "Envelope cap",
    gateTitle: "Human gate paused · blocked from moving upward",
    approveBtn: "Approve & push up ↑",
    rejectBtn: "Reject & re-run",
    rerunBtn: "Re-run this node",
    feedbackPlaceholder: "Optional operator directive or rejection reason for re-run",
    tabEnvelope: "Envelope",
    tabChildren: "Children",
    tabJson: "JSON",
    summaryLabel: "Compressed summary (single-upward contract)",
    metricsLabel: "Structured metrics",
    blockersLabel: "Blockers",
    noEnvelope: "Node has not produced an upward envelope yet or is waiting for direct children.",
    legendOk: "Approved",
    legendRun: "Running",
    legendGate: "Human gate",
    legendErr: "Failed",
    legendIdle: "Pending",
    modalTitle: "Launch new pyramid run",
    blueprintLabel: "Blueprint",
    goalLabel: "Project goal",
    driverLabel: "Execution driver",
    concLabel: "Concurrency",
    launch: "Launch pyramid",
    cancel: "Cancel",
    customOption: "Custom pyramid branches…",
    customName: "Project name",
    customBranches: "Branches (one per line: Branch Name: Task 1, Task 2, Task 3)",
  },
} as const;

interface EdgePath {
  d: string;
  color: string;
  width: number;
  dash?: string;
  arrowX: number;
  arrowY: number;
}

export function App() {
  const [lang, setLang] = useState<Lang>("zh");
  const t = COPY[lang];

  const [blueprints, setBlueprints] = useState<Blueprint[]>([]);
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<RunSnapshot | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [stageView, setStageView] = useState<StageView>("pyramid");
  const [inspTab, setInspTab] = useState<InspTab>("envelope");
  const [expandedCols, setExpandedCols] = useState<Record<string, boolean>>({});
  const [feedback, setFeedback] = useState("");
  const [busyAction, setBusyAction] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // New run modal state
  const [showNewModal, setShowNewModal] = useState(false);
  const [modalBpId, setModalBpId] = useState("global-trade-launch");
  const [modalGoal, setModalGoal] = useState("");
  const [modalDriver, setModalDriver] = useState<DriverName>("mock");
  const [modalConcurrency, setModalConcurrency] = useState(4);
  const [customName, setCustomName] = useState("EU Export Expansion");
  const [customBranchesText, setCustomBranchesText] = useState(
    "Market Research: Amazon DE Pricing, Competitor Reviews, Keyword CPC\nSupply Chain: Factory Quotes, MOQ Tiers, QC Standards\nCompliance: CE & RoHS, HS Tariffs, Packaging Labels"
  );

  // SVG dynamic edges refs
  const pyramidWrapRef = useRef<HTMLDivElement | null>(null);
  const [edges, setEdges] = useState<EdgePath[]>([]);
  const [svgBox, setSvgBox] = useState({ w: 800, h: 720 });

  const refreshLists = useCallback(async () => {
    const [bpRes, runsRes] = await Promise.all([
      fetch("/api/blueprints").then((r) => r.json()),
      fetch("/api/runs").then((r) => r.json()),
    ]);
    setBlueprints(bpRes.blueprints ?? []);
    const list: RunSummary[] = runsRes.runs ?? [];
    setRuns(list);
    setActiveRunId((prev) => prev ?? list[0]?.id ?? null);
  }, []);

  useEffect(() => {
    void refreshLists();
  }, [refreshLists]);

  // Connect SSE for active run
  useEffect(() => {
    if (!activeRunId) return;
    let closed = false;
    const es = new EventSource(`/api/runs/${activeRunId}/stream`);

    const handleSnap = (snap: RunSnapshot | null) => {
      if (closed || !snap) return;
      setSnapshot(snap);
      setSelectedNodeId((prev) => {
        if (prev && snap.nodes.some((n) => n.nodeId === prev)) return prev;
        const gateNode = snap.nodes.find((n) => n.status === "awaiting_gate");
        return gateNode?.nodeId ?? snap.nodes.find((n) => n.tier === 2)?.nodeId ?? snap.nodes[0]?.nodeId ?? null;
      });
      setRuns((prev) =>
        prev.map((r) => (r.id === snap.run.id ? { ...r, status: snap.run.status, totals: snap.totals } : r))
      );
    };

    es.addEventListener("snapshot", (ev) => {
      const data = JSON.parse((ev as MessageEvent).data);
      handleSnap(data.snapshot);
    });
    es.addEventListener("update", (ev) => {
      const data = JSON.parse((ev as MessageEvent).data);
      handleSnap(data.snapshot);
    });

    return () => {
      closed = true;
      es.close();
    };
  }, [activeRunId]);

  const metaById = useMemo(() => {
    const map = new Map<string, BlueprintNode>();
    if (snapshot) {
      for (const n of snapshot.run.blueprint.nodes) map.set(n.id, n);
    }
    return map;
  }, [snapshot]);

  const stateById = useMemo(() => {
    const map = new Map<string, NodeExecutionState>();
    if (snapshot) {
      for (const n of snapshot.nodes) map.set(n.nodeId, n);
    }
    return map;
  }, [snapshot]);

  const childrenById = useMemo(() => {
    const map = new Map<string, NodeExecutionState[]>();
    if (snapshot) {
      for (const n of snapshot.nodes) {
        if (n.parentId) {
          const arr = map.get(n.parentId) ?? [];
          arr.push(n);
          map.set(n.parentId, arr);
        }
      }
    }
    return map;
  }, [snapshot]);

  const lineageSet = useMemo(() => {
    const set = new Set<string>();
    if (!selectedNodeId) return set;
    let cur: string | null = selectedNodeId;
    while (cur) {
      set.add(cur);
      cur = stateById.get(cur)?.parentId ?? null;
    }
    for (const child of childrenById.get(selectedNodeId) ?? []) {
      set.add(child.nodeId);
    }
    return set;
  }, [selectedNodeId, stateById, childrenById]);

  const tiers = useMemo(() => {
    if (!snapshot) return { l0: null as NodeExecutionState | null, l1: null as NodeExecutionState | null, l2: [] as NodeExecutionState[] };
    const l0 = snapshot.nodes.find((n) => n.tier === 0) ?? null;
    const l1 = snapshot.nodes.find((n) => n.tier === 1) ?? null;
    const l2 = snapshot.nodes.filter((n) => n.tier === 2);
    return { l0, l1, l2 };
  }, [snapshot]);

  // Dynamically measure node boxes and draw strict bottom-to-top orthogonal connectors
  const recomputeEdges = useCallback(() => {
    const wrap = pyramidWrapRef.current;
    if (!wrap || !snapshot || stageView !== "pyramid") return;
    const wr = wrap.getBoundingClientRect();
    setSvgBox({ w: Math.max(1, wr.width), h: Math.max(1, wr.height) });

    const boxOf = (selector: string) => {
      const el = wrap.querySelector(selector);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        cx: r.left - wr.left + r.width / 2,
        top: r.top - wr.top,
        bottom: r.bottom - wr.top,
      };
    };

    const nextEdges: EdgePath[] = [];
    const l0Box = tiers.l0 ? boxOf(`[data-node-id="${tiers.l0.nodeId}"]`) : null;
    const l1Box = tiers.l1 ? boxOf(`[data-node-id="${tiers.l1.nodeId}"]`) : null;

    if (l0Box && l1Box && tiers.l1) {
      const active = lineageSet.has(tiers.l1.nodeId) || tiers.l1.status === "running";
      const color =
        tiers.l1.status === "approved"
          ? "rgba(48, 164, 108, 0.65)"
          : active
            ? "#5e6ad2"
            : "rgba(243, 244, 246, 0.18)";
      nextEdges.push({
        d: `M ${l1Box.cx} ${l1Box.top} L ${l0Box.cx} ${l0Box.bottom + 2}`,
        color,
        width: active ? 1.8 : 1.3,
        dash: tiers.l1.status === "approved" ? undefined : "4 3",
        arrowX: l0Box.cx,
        arrowY: l0Box.bottom,
      });
    }

    if (l1Box && tiers.l2.length > 0) {
      const l2Boxes = tiers.l2.map((n) => ({ node: n, box: boxOf(`[data-node-id="${n.nodeId}"]`) }));
      const valid = l2Boxes.filter((x) => x.box !== null);
      if (valid.length > 0) {
        const midY = (l1Box.bottom + valid[0]!.box!.top) / 2;
        for (const item of valid) {
          const b = item.box!;
          const isLin = lineageSet.has(item.node.nodeId);
          const color = isLin
            ? "#5e6ad2"
            : item.node.status === "approved"
              ? "rgba(48, 164, 108, 0.55)"
              : item.node.status === "awaiting_gate"
                ? "rgba(229, 160, 13, 0.65)"
                : "rgba(243, 244, 246, 0.16)";
          nextEdges.push({
            d: `M ${b.cx} ${b.top} L ${b.cx} ${midY} L ${l1Box.cx} ${midY} L ${l1Box.cx} ${l1Box.bottom + 2}`,
            color,
            width: isLin ? 2.0 : 1.35,
            dash: item.node.status === "approved" ? undefined : "3 3",
            arrowX: l1Box.cx,
            arrowY: l1Box.bottom,
          });
        }
      }

      for (const n of tiers.l2) {
        const parentBox = boxOf(`[data-node-id="${n.nodeId}"]`);
        const colBox = boxOf(`[data-leaf-col="${n.nodeId}"]`);
        if (!parentBox || !colBox) continue;
        const isLin = lineageSet.has(n.nodeId);
        const kids = childrenById.get(n.nodeId) ?? [];
        const allDone = kids.length > 0 && kids.every((k) => k.status === "approved");
        const color = isLin
          ? "#5e6ad2"
          : allDone
            ? "rgba(48, 164, 108, 0.55)"
            : "rgba(243, 244, 246, 0.2)";
        nextEdges.push({
          d: `M ${colBox.cx} ${colBox.top} L ${parentBox.cx} ${parentBox.bottom + 2}`,
          color,
          width: isLin ? 2.0 : 1.35,
          dash: allDone ? undefined : "3 3",
          arrowX: parentBox.cx,
          arrowY: parentBox.bottom,
        });
      }
    }

    setEdges(nextEdges);
  }, [snapshot, stageView, tiers, lineageSet, childrenById]);

  useLayoutEffect(() => {
    recomputeEdges();
    const id = requestAnimationFrame(recomputeEdges);
    window.addEventListener("resize", recomputeEdges);
    return () => {
      cancelAnimationFrame(id);
      window.removeEventListener("resize", recomputeEdges);
    };
  }, [recomputeEdges, expandedCols]);

  const titleOf = (nodeId: string) => {
    const m = metaById.get(nodeId);
    if (!m) return nodeId;
    return lang === "zh" && m.titleZh ? m.titleZh : m.title;
  };

  const runAction = async (url: string, body?: Record<string, unknown>) => {
    setBusyAction(true);
    setActionError(null);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (data.run) setSnapshot(data);
      setFeedback("");
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyAction(false);
    }
  };

  const handleLaunchNewRun = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyAction(true);
    setActionError(null);
    try {
      const payload: Record<string, unknown> = {
        driver: modalDriver,
        maxConcurrency: modalConcurrency,
        autoStart: true,
      };
      if (modalBpId === "__custom__") {
        const branches = customBranchesText
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line, idx) => {
            const [rawName, rawTasks] = line.split(/[:：]/);
            const tasks = (rawTasks ?? "Task 1, Task 2")
              .split(/[,，]/)
              .map((s) => s.trim())
              .filter(Boolean);
            return {
              name: rawName?.trim() || `Branch ${idx + 1}`,
              gate: idx === 2,
              tasks: tasks.length > 0 ? tasks : ["Execute analysis"],
            };
          });
        payload.goal = modalGoal.trim() || customName;
        payload.custom = { name: customName.trim() || "Custom Pyramid", branches };
      } else {
        payload.blueprintId = modalBpId;
        if (modalGoal.trim()) payload.goal = modalGoal.trim();
      }

      const res = await fetch("/api/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const snap = await res.json();
      if (!res.ok) throw new Error(snap.error || "Failed to launch run");
      setShowNewModal(false);
      setModalGoal("");
      await refreshLists();
      setActiveRunId(snap.run.id);
      setSnapshot(snap);
      setSelectedNodeId(snap.nodes.find((n: NodeExecutionState) => n.tier === 2)?.nodeId ?? snap.nodes[0]?.nodeId ?? null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const selectedState = selectedNodeId ? stateById.get(selectedNodeId) ?? null : null;
  const selectedMeta = selectedNodeId ? metaById.get(selectedNodeId) ?? null : null;
  const selectedChildren = selectedNodeId ? childrenById.get(selectedNodeId) ?? [] : [];

  return (
    <div className="app">
      {/* Top Command Bar */}
      <header className="topbar">
        <div className="topbar-group">
          <div className="brand">
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
              <path d="M9 2.2L15.8 14.5H2.2L9 2.2Z" stroke="#f3f4f6" strokeWidth="1.5" strokeLinejoin="round" />
              <path d="M5.6 10.4H12.4M7.3 7.3H10.7" stroke="#5e6ad2" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
            <span>PyraDesk</span>
          </div>
          <div className="divider" />
          <select
            className="run-select mono"
            aria-label="Select run"
            value={activeRunId ?? ""}
            onChange={(e) => setActiveRunId(e.target.value)}
          >
            {runs.map((r) => (
              <option key={r.id} value={r.id}>
                {r.blueprintId} · {r.id.slice(0, 12)} ({r.totals?.approved ?? 0}/{r.totals?.totalNodes ?? 0})
              </option>
            ))}
          </select>
        </div>

        {snapshot && (
          <div className="metrics-strip">
            <span className="metric-item">
              <span className="dot approved" />
              <strong className="mono">
                {snapshot.totals.approved}/{snapshot.totals.totalNodes}
              </strong>{" "}
              {t.approved}
            </span>
            <span className="metric-item">
              <span className="dot running" />
              <strong className="mono">{snapshot.totals.running}</strong> {t.running}
            </span>
            <span className="metric-item">
              <span className="dot awaiting_gate" />
              <strong className="mono">{snapshot.totals.awaitingGate}</strong> {t.gate}
            </span>
            <div className="divider" style={{ height: 12 }} />
            <span className="metric-item mono">
              <strong>{(snapshot.totals.totalTokens / 1000).toFixed(1)}k</strong> tok
            </span>
            <span className="metric-item mono">
              <strong>
                ${snapshot.totals.totalCostUsd.toFixed(3)}
                {snapshot.totals.hasUnknownCost ? "+" : ""}
              </strong>
            </span>
          </div>
        )}

        <div className="topbar-group">
          {snapshot && <span className="channel-tag">Driver: {snapshot.run.driver}</span>}
          <button className="btn quiet" onClick={() => setLang((l) => (l === "zh" ? "en" : "zh"))}>
            EN / 中文
          </button>
          {snapshot && (
            <a
              className="btn quiet"
              href={`/api/runs/${snapshot.run.id}/export`}
              style={{ textDecoration: "none" }}
            >
              <Download size={14} strokeWidth={1.6} />
              {t.exportMd}
            </a>
          )}
          {snapshot && snapshot.run.status !== "completed" && (
            <button
              className="btn"
              disabled={busyAction}
              onClick={() =>
                runAction(
                  `/api/runs/${snapshot.run.id}/${snapshot.run.status === "paused" ? "resume" : "pause"}`
                )
              }
            >
              {snapshot.run.status === "paused" ? <Play size={13} /> : <Pause size={13} />}
              {snapshot.run.status === "paused" ? t.resume : t.pause}
            </button>
          )}
          <button
            className="btn primary"
            onClick={() => {
              const bp = blueprints.find((b) => b.id === modalBpId);
              setModalGoal(lang === "zh" ? bp?.defaultGoalZh ?? bp?.defaultGoal ?? "" : bp?.defaultGoal ?? "");
              setShowNewModal(true);
            }}
          >
            <Plus size={14} strokeWidth={1.8} />
            {t.newRun}
          </button>
        </div>
      </header>

      {/* Left Sidebar */}
      <aside className="sidebar">
        <div className="rail-section">
          <div className="rail-title">
            <span>{t.workspace}</span>
          </div>
          <button
            className={`rail-btn ${stageView === "pyramid" ? "active" : ""}`}
            onClick={() => setStageView("pyramid")}
          >
            <span className="left">
              <Triangle size={14} strokeWidth={1.6} />
              <span className="label">{t.watchtower}</span>
            </span>
            <span className="count">L0–L3</span>
          </button>
          <button
            className={`rail-btn ${stageView === "table" ? "active" : ""}`}
            onClick={() => setStageView("table")}
          >
            <span className="left">
              <GitBranch size={14} strokeWidth={1.6} />
              <span className="label">{t.tableView}</span>
            </span>
            <span className="count">{snapshot?.totals.totalNodes ?? 0}</span>
          </button>
          <button
            className={`rail-btn ${stageView === "timeline" ? "active" : ""}`}
            onClick={() => setStageView("timeline")}
          >
            <span className="left">
              <Clock size={14} strokeWidth={1.6} />
              <span className="label">{t.timelineView}</span>
            </span>
            <span className="count">{snapshot?.events.length ?? 0}</span>
          </button>
        </div>

        {tiers.l2.length > 0 && (
          <div className="rail-section">
            <div className="rail-title">
              <span>{t.branches}</span>
              <span className="mono">{tiers.l2.length}</span>
            </div>
            {tiers.l2.map((lead) => {
              const kids = childrenById.get(lead.nodeId) ?? [];
              const doneKids = kids.filter((k) => k.status === "approved").length;
              return (
                <button
                  key={lead.nodeId}
                  className={`rail-btn ${selectedNodeId === lead.nodeId ? "selected" : ""}`}
                  onClick={() => setSelectedNodeId(lead.nodeId)}
                >
                  <span className="left">
                    <span className={`dot ${lead.status}`} />
                    <span className="label">{titleOf(lead.nodeId)}</span>
                  </span>
                  <span className="count">
                    {doneKids}/{kids.length}
                    {lead.status === "approved" ? " ↑" : ""}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        <div className="rail-section">
          <div className="rail-title">
            <span>{t.blueprints}</span>
            <span className="mono">{blueprints.length}</span>
          </div>
          {blueprints.map((bp) => (
            <button
              key={bp.id}
              className="rail-btn"
              onClick={() => {
                setModalBpId(bp.id);
                setModalGoal(lang === "zh" ? bp.defaultGoalZh ?? bp.defaultGoal : bp.defaultGoal);
                setShowNewModal(true);
              }}
            >
              <span className="left">
                <FileCode2 size={14} strokeWidth={1.6} />
                <span className="label">{lang === "zh" && bp.nameZh ? bp.nameZh : bp.name}</span>
              </span>
              <span className="count">{bp.nodes.length}</span>
            </button>
          ))}
        </div>

        <div className="policy-box">
          <div className="policy-line">
            <span>{t.topology}</span>
            <span>{t.upwardOnly}</span>
          </div>
          <div className="policy-line">
            <span>{t.lateralPolicy}</span>
            <span>{t.lateralZero}</span>
          </div>
          <div className="policy-line">
            <span>{t.concurrency}</span>
            <span>{snapshot?.run.maxConcurrency ?? 4} workers</span>
          </div>
          <div className="policy-line">
            <span>{t.budget}</span>
            <span>{snapshot?.run.blueprint.envelopeBudgetTokens ?? 300} tok</span>
          </div>
        </div>
      </aside>

      {/* Center Stage */}
      <main className="stage">
        {!snapshot ? (
          <div className="empty-state">
            <p>{lang === "zh" ? "尚无金字塔运行记录" : "No pyramid runs yet"}</p>
            <button className="btn primary" onClick={() => setShowNewModal(true)}>
              {t.newRun}
            </button>
          </div>
        ) : (
          <>
            <div className="stage-header">
              <div className="stage-title-group">
                <h1 className="stage-title" title={snapshot.run.goal}>
                  {snapshot.run.goal}
                </h1>
                <span className="channel-tag">Single-upward ↑ · Lateral blocked</span>
              </div>
              <div className="seg">
                <button
                  className={stageView === "pyramid" ? "active" : ""}
                  onClick={() => setStageView("pyramid")}
                >
                  {t.pyramidView}
                </button>
                <button
                  className={stageView === "table" ? "active" : ""}
                  onClick={() => setStageView("table")}
                >
                  {t.tableView}
                </button>
                <button
                  className={stageView === "timeline" ? "active" : ""}
                  onClick={() => setStageView("timeline")}
                >
                  {t.timelineView}
                </button>
              </div>
            </div>

            <div className="stage-scroll">
              {stageView === "pyramid" && (
                <div className="pyramid-wrap" ref={pyramidWrapRef}>
                  <svg className="edges-svg" viewBox={`0 0 ${svgBox.w} ${svgBox.h}`}>
                    {edges.map((ed, idx) => (
                      <g key={idx}>
                        <path
                          d={ed.d}
                          stroke={ed.color}
                          strokeWidth={ed.width}
                          strokeDasharray={ed.dash}
                          fill="none"
                        />
                        <path
                          d={`M ${ed.arrowX - 4} ${ed.arrowY + 6} L ${ed.arrowX} ${ed.arrowY + 1} L ${ed.arrowX + 4} ${ed.arrowY + 6}`}
                          stroke={ed.color}
                          strokeWidth={1.5}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          fill="none"
                        />
                      </g>
                    ))}
                  </svg>

                  {/* L0 Apex */}
                  {tiers.l0 && (
                    <section className="tier">
                      <div className="tier-label">L0</div>
                      <div className="tier-row">
                        <button
                          data-node-id={tiers.l0.nodeId}
                          className={`node-card apex ${selectedNodeId === tiers.l0.nodeId ? "selected" : ""} ${
                            lineageSet.has(tiers.l0.nodeId) ? "lineage" : ""
                          }`}
                          onClick={() => setSelectedNodeId(tiers.l0!.nodeId)}
                        >
                          <div className="node-head">
                            <span className="node-title-wrap">
                              <span className={`dot ${tiers.l0.status}`} />
                              <span className="node-title">{titleOf(tiers.l0.nodeId)}</span>
                            </span>
                            <span className="node-meta">
                              {snapshot.totals.approved}/{snapshot.totals.totalNodes}
                            </span>
                          </div>
                          <div className="node-fact">
                            {tiers.l0.envelope?.headline ??
                              (lang === "zh"
                                ? "等待 L1 汇交最终立项决算信封"
                                : "Awaiting L1 director upward synthesis")}
                          </div>
                        </button>
                      </div>
                    </section>
                  )}

                  {/* L1 Director */}
                  {tiers.l1 && (
                    <section className="tier">
                      <div className="tier-label">L1</div>
                      <div className="tier-row">
                        <button
                          data-node-id={tiers.l1.nodeId}
                          className={`node-card director ${selectedNodeId === tiers.l1.nodeId ? "selected" : ""} ${
                            lineageSet.has(tiers.l1.nodeId) ? "lineage" : ""
                          }`}
                          onClick={() => setSelectedNodeId(tiers.l1!.nodeId)}
                        >
                          <div className="node-head">
                            <span className="node-title-wrap">
                              <span className={`dot ${tiers.l1.status}`} />
                              <span className="node-title">{titleOf(tiers.l1.nodeId)}</span>
                            </span>
                            <span className="node-meta">
                              {tiers.l2.filter((n) => n.status === "approved").length}/{tiers.l2.length} ↑
                            </span>
                          </div>
                          <div className="node-fact">
                            {tiers.l1.envelope?.headline ??
                              (lang === "zh"
                                ? "等待所有 L2 部门主管完成单向上报"
                                : "Waiting for all L2 branch leads to report upward")}
                          </div>
                        </button>
                      </div>
                    </section>
                  )}

                  {/* L2 Leads */}
                  <section className="tier">
                    <div className="tier-label">L2</div>
                    <div className="tier-row">
                      {tiers.l2.map((lead) => {
                        const kids = childrenById.get(lead.nodeId) ?? [];
                        const doneKids = kids.filter((k) => k.status === "approved").length;
                        const isGate = lead.status === "awaiting_gate";
                        return (
                          <button
                            key={lead.nodeId}
                            data-node-id={lead.nodeId}
                            className={`node-card lead ${isGate ? "gate" : ""} ${
                              lineageSet.has(lead.nodeId) ? "lineage" : ""
                            } ${selectedNodeId === lead.nodeId ? "selected" : ""}`}
                            onClick={() => setSelectedNodeId(lead.nodeId)}
                          >
                            <div className="node-head">
                              <span className="node-title-wrap">
                                <span className={`dot ${lead.status}`} />
                                <span className="node-title">{titleOf(lead.nodeId)}</span>
                              </span>
                              <span className="node-meta">
                                {doneKids}/{kids.length}
                              </span>
                            </div>
                            {isGate ? (
                              <div className="gate-pill">
                                {lang === "zh" ? "人工门禁 · 待点击审批" : "Human gate · approval needed"}
                              </div>
                            ) : (
                              <div className="node-fact">
                                {lead.envelope?.headline ??
                                  (lang === "zh" ? `等待 ${kids.length - doneKids} 个子项上报` : `Waiting on ${kids.length - doneKids} workers`)}
                              </div>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </section>

                  {/* L3 Atomic Workers */}
                  <section className="tier" style={{ alignItems: "flex-start" }}>
                    <div className="tier-label" style={{ paddingTop: 8 }}>
                      L3
                    </div>
                    <div className="leaf-groups">
                      {tiers.l2.map((lead) => {
                        const kids = childrenById.get(lead.nodeId) ?? [];
                        const expanded = Boolean(expandedCols[lead.nodeId]);
                        const visibleKids = expanded ? kids : kids.slice(0, 3);
                        const hiddenCount = kids.length - visibleKids.length;
                        return (
                          <div key={lead.nodeId} className="leaf-col" data-leaf-col={lead.nodeId}>
                            {visibleKids.map((kid) => (
                              <button
                                key={kid.nodeId}
                                className={`leaf-card ${lineageSet.has(kid.nodeId) ? "lineage" : ""} ${
                                  selectedNodeId === kid.nodeId ? "selected" : ""
                                }`}
                                onClick={() => setSelectedNodeId(kid.nodeId)}
                              >
                                <div className="leaf-top">
                                  <span className="leaf-name">
                                    <span className={`dot ${kid.status}`} />
                                    {titleOf(kid.nodeId)}
                                  </span>
                                  <span className="node-meta">
                                    {kid.status === "approved"
                                      ? "↑"
                                      : kid.usage
                                        ? `${(kid.usage.durationMs / 1000).toFixed(1)}s`
                                        : ""}
                                  </span>
                                </div>
                                <div className="leaf-out">
                                  {kid.envelope?.headline ??
                                    (kid.status === "running"
                                      ? lang === "zh"
                                        ? "独立执行中…"
                                        : "Executing isolated…"
                                      : kid.error ?? (lang === "zh" ? "排队待调度" : "Queued"))}
                                </div>
                              </button>
                            ))}
                            {kids.length > 3 && (
                              <button
                                className="leaf-toggle"
                                onClick={() =>
                                  setExpandedCols((prev) => ({ ...prev, [lead.nodeId]: !expanded }))
                                }
                              >
                                {expanded
                                  ? lang === "zh"
                                    ? "收起子项"
                                    : "Collapse"
                                  : lang === "zh"
                                    ? `+ ${hiddenCount} 个子项（展开）`
                                    : `+ ${hiddenCount} more workers`}
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </section>
                </div>
              )}

              {stageView === "table" && (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Tier</th>
                        <th>Node</th>
                        <th>Status</th>
                        <th>Parent ↑</th>
                        <th>Headline</th>
                        <th className="mono">Tokens</th>
                      </tr>
                    </thead>
                    <tbody>
                      {snapshot.nodes.map((n) => (
                        <tr
                          key={n.nodeId}
                          className={selectedNodeId === n.nodeId ? "selected" : ""}
                          onClick={() => setSelectedNodeId(n.nodeId)}
                        >
                          <td className="mono">L{n.tier}</td>
                          <td>{titleOf(n.nodeId)}</td>
                          <td>
                            <span className="metric-item">
                              <span className={`dot ${n.status}`} />
                              <span className="mono">{n.status}</span>
                            </span>
                          </td>
                          <td className="mono">{n.parentId ?? "APEX"}</td>
                          <td style={{ color: "var(--ink-2)" }}>{n.envelope?.headline ?? "—"}</td>
                          <td className="mono">{n.usage?.totalTokens ?? "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {stageView === "timeline" && (
                <div className="timeline-list">
                  {[...snapshot.events].reverse().map((ev) => (
                    <div key={ev.id} className="timeline-row">
                      <span className="mono" style={{ color: "var(--ink-3)" }}>
                        {ev.timestamp.slice(11, 19)}
                      </span>
                      <span className="mono" style={{ color: "var(--accent)" }}>
                        {ev.type}
                      </span>
                      <span>
                        {ev.nodeId && <strong className="mono">[{ev.nodeId}] </strong>}
                        {ev.message}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <footer className="stage-footer">
              <div className="legend">
                <span className="legend-item"><span className="dot approved" />{t.legendOk}</span>
                <span className="legend-item"><span className="dot running" />{t.legendRun}</span>
                <span className="legend-item"><span className="dot awaiting_gate" />{t.legendGate}</span>
                <span className="legend-item"><span className="dot failed" />{t.legendErr}</span>
                <span className="legend-item"><span className="dot pending" />{t.legendIdle}</span>
              </div>
              <span className="mono">
                {snapshot.run.status} · lateral_messages=0
              </span>
            </footer>
          </>
        )}
      </main>

      {/* Right Envelope Inspector */}
      <aside className="inspector">
        {selectedState && selectedMeta && snapshot ? (
          <>
            <div className="insp-head">
              <div className="insp-top">
                <span className="insp-id">
                  L{selectedState.tier} · {selectedState.nodeId} → {selectedState.parentId ?? "APEX"} ↑
                </span>
                <button
                  className="btn quiet"
                  disabled={busyAction || selectedState.status === "running"}
                  title={
                    selectedState.status === "running"
                      ? lang === "zh"
                        ? "节点执行中，完成后可重跑"
                        : "Node is currently running"
                      : undefined
                  }
                  onClick={() =>
                    runAction(`/api/runs/${snapshot.run.id}/nodes/${selectedState.nodeId}/rerun`, {
                      feedback: feedback.trim() || undefined,
                    })
                  }
                >
                  <RefreshCw size={12} />
                  {t.rerunBtn}
                </button>
              </div>
              <div className="insp-title">{titleOf(selectedState.nodeId)}</div>
              <div className="insp-stats">
                <div className="stat-mini">
                  <div className="k">{lang === "zh" ? "状态" : "Status"}</div>
                  <div className="v">{selectedState.status}</div>
                </div>
                <div className="stat-mini">
                  <div className="k">{lang === "zh" ? "耗时" : "Time"}</div>
                  <div className="v">
                    {selectedState.usage ? `${(selectedState.usage.durationMs / 1000).toFixed(2)}s` : "—"}
                  </div>
                </div>
                <div className="stat-mini">
                  <div className="k">Tokens</div>
                  <div className="v">{selectedState.usage?.totalTokens ?? "—"}</div>
                </div>
                <div className="stat-mini">
                  <div className="k">{lang === "zh" ? "成本" : "Cost"}</div>
                  <div className="v">
                    {selectedState.usage
                      ? selectedState.usage.costUsd === null
                        ? lang === "zh"
                          ? "未知"
                          : "unknown"
                        : `$${selectedState.usage.costUsd.toFixed(4)}`
                      : "—"}
                  </div>
                </div>
              </div>
            </div>

            {selectedState.status === "awaiting_gate" && (
              <div className="gate-panel">
                <div className="gate-head">
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <ShieldAlert size={14} />
                    {t.gateTitle}
                  </span>
                </div>
                <div className="gate-desc">
                  {(lang === "zh" ? selectedMeta.gateReasonZh : selectedMeta.gateReason) ??
                    selectedMeta.gateReason ??
                    t.gateTitle}
                </div>
                <input
                  className="gate-input"
                  value={feedback}
                  onChange={(e) => setFeedback(e.target.value)}
                  placeholder={t.feedbackPlaceholder}
                />
                <div className="gate-actions">
                  <button
                    className="btn accent"
                    disabled={busyAction}
                    onClick={() =>
                      runAction(`/api/runs/${snapshot.run.id}/nodes/${selectedState.nodeId}/approve`, {
                        note: feedback.trim() || undefined,
                      })
                    }
                  >
                    <Check size={14} />
                    {t.approveBtn}
                  </button>
                  <button
                    className="btn"
                    disabled={busyAction}
                    onClick={() =>
                      runAction(`/api/runs/${snapshot.run.id}/nodes/${selectedState.nodeId}/reject`, {
                        feedback: feedback.trim() || "Revise compliance mitigation and recalculate",
                      })
                    }
                  >
                    <RefreshCw size={13} />
                    {t.rejectBtn}
                  </button>
                </div>
              </div>
            )}

            {actionError && (
              <div style={{ margin: "10px 16px 0" }} className="blocker-box">
                {actionError}
              </div>
            )}

            <div className="tabs">
              <button
                className={`tab ${inspTab === "envelope" ? "active" : ""}`}
                onClick={() => setInspTab("envelope")}
              >
                {t.tabEnvelope}
              </button>
              <button
                className={`tab ${inspTab === "children" ? "active" : ""}`}
                onClick={() => setInspTab("children")}
              >
                {t.tabChildren} ({selectedChildren.length})
              </button>
              <button
                className={`tab ${inspTab === "json" ? "active" : ""}`}
                onClick={() => setInspTab("json")}
              >
                {t.tabJson}
              </button>
            </div>

            <div className="insp-body">
              {inspTab === "envelope" && (
                <>
                  {selectedState.error && <div className="blocker-box">{selectedState.error}</div>}
                  {selectedState.envelope ? (
                    <>
                      <div className="block">
                        <div className="block-label">
                          <span>{t.summaryLabel}</span>
                          <span className="mono">
                            <ArrowUp size={11} style={{ verticalAlign: "-1px" }} /> lateral=0
                          </span>
                        </div>
                        <div className="summary-card">{selectedState.envelope.summary}</div>
                      </div>

                      <div className="block">
                        <div className="block-label">
                          <span>{t.metricsLabel}</span>
                          <span className="mono">
                            conf {(selectedState.envelope.confidence * 100).toFixed(0)}%
                          </span>
                        </div>
                        <div className="kv-table">
                          {Object.entries(selectedState.envelope.metrics).map(([k, v]) => (
                            <div className="kv-row" key={k}>
                              <span className="k">{k}</span>
                              <span className="v">{String(v)}</span>
                            </div>
                          ))}
                          <div className="kv-row">
                            <span className="k">lateral_messages</span>
                            <span className="v">0</span>
                          </div>
                        </div>
                      </div>

                      {selectedState.envelope.blockers.length > 0 && (
                        <div className="block">
                          <div className="block-label">
                            <span>{t.blockersLabel}</span>
                          </div>
                          {selectedState.envelope.blockers.map((b, i) => (
                            <div className="blocker-box" key={i}>
                              {b}
                            </div>
                          ))}
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="summary-card" style={{ color: "var(--ink-2)" }}>
                      {t.noEnvelope}
                    </div>
                  )}
                </>
              )}

              {inspTab === "children" && (
                <div className="receipt-list">
                  {selectedChildren.length === 0 ? (
                    <div className="summary-card" style={{ color: "var(--ink-2)" }}>
                      {lang === "zh"
                        ? "底层叶子节点（无下级，仅独立执行后单向上报）。"
                        : "Leaf worker node (no children; transmits strictly upward)."}
                    </div>
                  ) : (
                    selectedChildren.map((child) => (
                      <button
                        key={child.nodeId}
                        className="receipt"
                        onClick={() => {
                          setSelectedNodeId(child.nodeId);
                          setInspTab("envelope");
                        }}
                      >
                        <span className="receipt-l">
                          <span className={`dot ${child.status}`} />
                          <span className="receipt-name">{titleOf(child.nodeId)}</span>
                        </span>
                        <span className="receipt-val">
                          {child.envelope?.headline ?? child.status}
                        </span>
                      </button>
                    ))
                  )}
                </div>
              )}

              {inspTab === "json" && (
                <pre className="json-pre">
                  {JSON.stringify(selectedState.envelope ?? selectedState, null, 2)}
                </pre>
              )}
            </div>
          </>
        ) : (
          <div className="empty-state">
            <span>{lang === "zh" ? "点击金字塔任意节点查看上报信封" : "Select any node to inspect its envelope"}</span>
          </div>
        )}
      </aside>

      {/* New Pyramid Run Modal */}
      {showNewModal && (
        <div className="modal-backdrop" onClick={() => setShowNewModal(false)}>
          <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={handleLaunchNewRun}>
            <h2>{t.modalTitle}</h2>
            <div className="field">
              <label>{t.blueprintLabel}</label>
              <select
                value={modalBpId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setModalBpId(nextId);
                  const bp = blueprints.find((b) => b.id === nextId);
                  if (bp) setModalGoal(lang === "zh" ? bp.defaultGoalZh ?? bp.defaultGoal : bp.defaultGoal);
                }}
              >
                {blueprints.map((bp) => (
                  <option key={bp.id} value={bp.id}>
                    {lang === "zh" && bp.nameZh ? bp.nameZh : bp.name} ({bp.nodes.length} nodes)
                  </option>
                ))}
                <option value="__custom__">{t.customOption}</option>
              </select>
            </div>

            {modalBpId === "__custom__" && (
              <>
                <div className="field">
                  <label>{t.customName}</label>
                  <input value={customName} onChange={(e) => setCustomName(e.target.value)} required />
                </div>
                <div className="field">
                  <label>{t.customBranches}</label>
                  <textarea
                    rows={4}
                    value={customBranchesText}
                    onChange={(e) => setCustomBranchesText(e.target.value)}
                    required
                  />
                </div>
              </>
            )}

            <div className="field">
              <label>{t.goalLabel}</label>
              <input
                value={modalGoal}
                onChange={(e) => setModalGoal(e.target.value)}
                placeholder="e.g. Export brass desk incense burner to US/EU Q1 2027"
              />
            </div>

            <div className="field-row">
              <div className="field">
                <label>{t.driverLabel}</label>
                <select value={modalDriver} onChange={(e) => setModalDriver(e.target.value as DriverName)}>
                  <option value="mock">mock (zero-key live demo)</option>
                  <option value="openai">openai (OPENAI_API_KEY)</option>
                  <option value="codex-cli">codex-cli (local Codex CLI)</option>
                </select>
              </div>
              <div className="field">
                <label>{t.concLabel}</label>
                <input
                  type="number"
                  min={1}
                  max={16}
                  value={modalConcurrency}
                  onChange={(e) => setModalConcurrency(Number(e.target.value))}
                />
              </div>
            </div>

            <div className="modal-actions">
              <button type="button" className="btn" onClick={() => setShowNewModal(false)}>
                {t.cancel}
              </button>
              <button type="submit" className="btn primary" disabled={busyAction}>
                {t.launch}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
