# PyraDesk

**严格单向上报（Single-Upward）的金字塔多 Agent 编排引擎与实时作战看台。**

[English](README.md) · [简体中文](README.zh-CN.md)

市面上的多 Agent 框架大多采用网状群聊模式：3 个 Agent 还能跑，一旦项目拆到几十甚至几百个子项，同级之间横向串话、上下文滚雪球、Token 烧穿、老板完全看不清卡在哪一环。

**PyraDesk 用「严格单向上报金字塔」取代多 Agent 群聊：**

- **横向物理隔离（`lateral_messages === 0`）**：每个底层 Agent 只独立负责 1 个原子子项，与同级完全隔离、绝不串话。
- **唯一向上通道（`UpwardEnvelope` 强契约）**：每个节点只允许向直属上级交 1 份过 Zod 校验的压缩摘要 + 结构化指标 + 风险卡点，逐层归约不爆上下文。
- **并发池限流 + 崩溃恢复 SQLite WAL 持久化**：几十上百个子节点按并发上限（默认 4）安全排队调度；服务重启时 `pyradesk up` 与 `resumeRun` 会自动将残留的 `running`/`queued` 节点重置为 `pending` 并续跑到完成；单点重跑受 attempt 令牌保护，绝不超并发或覆盖新结果。
- **本地安全边界加固**：默认仅绑 `127.0.0.1`，全量校验 `Host`（防 DNS 重绑定）与 `Origin`（防 CSRF），非 GET 请求强校验 `Content-Type: application/json`，绑定非回环 `--host` 时自动生成启动 Bearer Token 强鉴权。
- **人工门禁（Human Gate）**：任意关键中层节点（如外贸关税/专利合规主管）可自动暂停，在看台由人工决定「批准并向上传输 ↑」或附指令「打回重跑」。
- **多引擎插拔 + 原生 MCP Server**：内置零 Key 高仿真模式（`mock`）、OpenAI / 兼容 API（`openai`）、本地 **Codex CLI**（`codex-cli`），并提供 stdio MCP 服务（`pyradesk mcp`）。

> **已实测**：`codex-cli` 驱动已用真实 Codex CLI（ChatGPT 账号登录）端到端跑通，见 [docs/codex-live-sample.md](docs/codex-live-sample.md)。`openai` 驱动目前仅通过协议级单测，尚未接真实线上端点实测。

![PyraDesk 中文作战看台](docs/watchtower-zh.png)

---

## 30 秒零配置体验（无需 API Key）

环境要求：**Node.js >= 20.12**（Node 22.5+ 自动启用内置 `node:sqlite`，旧版自动回退本地 JSON 持久化，零 C++ 编译依赖）。

```bash
git clone https://github.com/ss419544663-code/pyradesk.git
cd pyradesk
npm install
npm run build

# 一键启动作战看台，并自动运行 28 节点外贸出口立项金字塔演示
npm run demo
# 浏览器打开 http://127.0.0.1:3847
```

运行到 **L2 关税与合规主管** 时会自动触发人工门禁：你可以直接点击 **「批准并向上传输 ↑」** 放行至 L1/L0 生成最终立项总决算书，或输入修改意见点击 **「打回重跑」**，观察只有该分支重算而市场/供应链/物流分支保持不动。

---

## 内置双旗舰蓝图

1. **`global-trade-launch`（28 节点 · 外贸出口立项调研金字塔）**
   - **L3（22 原子执行节点）**：Amazon US 类目/差评/定价带/欧洲站/CPC/差异化；中山宁波工厂/BOM/MOQ/交期/AQL/询盘单；HS 编码与 301 关税/UL+FCC/外观专利/CE+EPR/唛头；海运快船/FBA 尾程/退货敏感度/首单现金流/贸易术语。
   - **L2（4 部门主管）**：市场与竞品、供应链询盘、**关税与合规（人工门禁）**、物流与净利。
   - **L1 → L0**：外贸项目总控汇总器 → 顶层立项总决算书（支持一键导出 Markdown）。
2. **`repo-architecture-audit`（19 节点 · 代码库多模块深度审计金字塔）**
   - 覆盖安全与密钥（人工门禁）、架构解耦、可靠性与断点恢复、开源文档与体验四个分支，方便开发者直接用于真实仓库发布前审计。

看台右上角点击 **「新建金字塔立项 → 自定义金字塔分支」** 即可用纯文本秒建你自己的多分支金字塔项目。

> **蓝图说明**：引擎支持任意树形拓扑，但 Watchtower 金字塔视图目前按内置形态（1 个 L0、1 个 L1，其下 L2/L3）绘制；含多个 L1 的蓝图在命令行下可正常运行，但金字塔视图尚不能正确绘制。

---

## 常用 CLI 命令

```bash
# 查看内置蓝图
node dist/cli.js blueprints

# 启动看台服务（默认仅绑定本机 127.0.0.1:3847）
node dist/cli.js up --port 3847

# 接入真实 OpenAI / 兼容 API 命令行运行并导出决算报告
OPENAI_API_KEY=sk-... node dist/cli.js run global-trade-launch \
  --driver openai \
  --goal "便携式铝制桌面氛围灯美区 2027 Q1 出口首单评估" \
  --concurrency 4 \
  --auto-approve > report.md

# 使用本地 Codex CLI 执行每个节点
node dist/cli.js run repo-architecture-audit --driver codex-cli --concurrency 3

# 以 stdio MCP Server 模式启动（供 Codex / Claude / Antigravity 调用）
node dist/cli.js mcp
```

---

## 本地校验与单测

```bash
npm run typecheck
npm run build
npm test
```

## 开源协议

[MIT](LICENSE)
