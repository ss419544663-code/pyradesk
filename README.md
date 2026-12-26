# PyraDesk

**Strict single-upward pyramid multi-agent orchestrator and real-time watchtower console.**

[English](README.md) · [简体中文](README.zh-CN.md)

Most multi-agent frameworks connect agents in a mesh or group chat. That works for 3 agents—and collapses at 30 or 100. Siblings cross-talk, context snowballs, tokens burn out, and operators lose visibility into where a multi-stage workflow stalled.

**PyraDesk replaces agent group chats with a strict single-upward pyramid:**

- **Zero lateral crosstalk (`lateral_messages === 0`)** — Every leaf agent works on exactly one atomic sub-task in total isolation from siblings.
- **Single upward transmission contract (`UpwardEnvelope`)** — Each node emits one Zod-validated, token-capped summary + structured metrics + blockers strictly to its direct parent.
- **Bounded concurrency + SQLite WAL persistence** — Run 30–300 sub-tasks safely without hitting API rate limits, resume after restarts, and surgically re-run a single failed branch without re-executing completed siblings.
- **Human-in-the-loop gates** — Pause any department lead (L2/L1) in the live Watchtower to approve upward transmission or reject with operator directives.
- **Pluggable drivers + native MCP server** — Run zero-key simulations (`mock`), OpenAI / OpenAI-compatible APIs (`openai`), local **Codex CLI** (`codex-cli`), or drive PyraDesk from Codex/Claude via stdio MCP (`pyradesk mcp`).

![PyraDesk Watchtower Console](docs/watchtower.png)

---

## Why a Strict Single-Upward Pyramid?

```mermaid
flowchart BT
    subgraph L3["L3 · Isolated Atomic Workers (0 lateral channels)"]
      W1["HS Code & Tariffs"]
      W2["UL / FCC Certs"]
      W3["Patent Screening"]
      W4["Amazon US Scan"]
      W5["Factory Quotes"]
      W6["Matson DDP & FBA"]
    end

    subgraph L2["L2 · Department Leads (Map-Reduce)"]
      D1["Market & Competitors"]
      D2["Supply Chain"]
      D3["Customs & Compliance<br/>(Human Gate)"]
      D4["Logistics & Unit Econ"]
    end

    L1["L1 · Program Director"]
    L0["L0 · Apex Executive Deliverable"]

    W1 -->|"UpwardEnvelope ↑"| D3
    W2 -->|"UpwardEnvelope ↑"| D3
    W3 -->|"UpwardEnvelope ↑"| D3
    W4 -->|"UpwardEnvelope ↑"| D1
    W5 -->|"UpwardEnvelope ↑"| D2
    W6 -->|"UpwardEnvelope ↑"| D4

    D1 -->|"Envelope ↑"| L1
    D2 -->|"Envelope ↑"| L1
    D3 -.->|"Approve / Reject ↑"| L1
    D4 -->|"Envelope ↑"| L1
    L1 -->|"Final Reconciled Brief ↑"| L0
```

| Pattern | Mesh / Group Chat Agents | PyraDesk (Strict Single-Upward) |
| :--- | :--- | :--- |
| Scaling to 30–100+ sub-tasks | Context bloat & circular debates | Linear token budget per layer |
| Sibling visibility | Shared chat history | **Physically blocked (`lateral_messages = 0`)** |
| Failure recovery | Restart whole conversation | **Surgical single-node re-run (upward ancestors only)** |
| Human oversight | Interrupt noisy chat thread | **Explicit L2/L1 Human Gates in Watchtower** |

---

## 30-Second Quickstart (Zero API Key)

Requires **Node.js >= 20.12** (uses built-in `node:sqlite` on Node 22.5+, automatic JSON fallback on older Node 20/22).

```bash
git clone https://github.com/ss419544663-code/pyradesk.git
cd pyradesk
npm install
npm run build

# Launch the interactive Watchtower + 28-node Foreign Trade Export demo
npm run demo
# Open http://127.0.0.1:3847
```

When the run reaches the **Customs & Compliance** Human Gate, click **Approve & push up ↑** (or type a revision directive and click **Reject & re-run** to observe surgical branch re-execution while sibling departments stay intact).

---

## CLI Usage

```bash
# List built-in pyramid blueprints
node dist/cli.js blueprints

# Start Watchtower server on localhost (127.0.0.1:3847)
node dist/cli.js up --port 3847

# Headless CLI run using OpenAI or OpenAI-compatible endpoint
OPENAI_API_KEY=sk-... node dist/cli.js run global-trade-launch \
  --driver openai \
  --model gpt-4o-mini \
  --goal "Export cordless anodized LED desk lamp to US & EU" \
  --concurrency 4 \
  --auto-approve > dossier.md

# Headless CLI run using local Codex CLI as each node's worker engine
node dist/cli.js run repo-architecture-audit \
  --driver codex-cli \
  --goal "Audit TypeScript monorepo before v1.0 release" \
  --concurrency 3

# Run as a stdio MCP server (for Codex CLI / Claude / Antigravity)
node dist/cli.js mcp
```

---

## Built-in Blueprints

| Blueprint ID | Nodes | Layers | Gate | Use Case |
| :--- | :---: | :---: | :---: | :--- |
| `global-trade-launch` | **28** | L0–L3 | `l2-compliance` | **Flagship Foreign Trade Export Launch**: Amazon/EU market scan, factory BOM/MOQ/AQL sourcing, HS tariffs/FCC/UL/patent screening, Matson DDP & FBA unit economics → Apex Go/No-Go Dossier. |
| `repo-architecture-audit` | **19** | L0–L3 | `l2-security` | **Software Release Audit**: Security & secrets, dependency CVEs, architecture coupling, crash recovery, cross-OS CI, and OSS DX readiness. |

You can also create custom multi-branch pyramids directly inside the Watchtower (**New pyramid run → Custom pyramid branches**) or pass any `.yaml` / `.json` blueprint file to `pyradesk run ./my-pyramid.yaml`.

---

## MCP Server Integration

PyraDesk ships a zero-dependency stdio JSON-RPC 2.0 MCP server (`pyradesk mcp`) exposing:

- `pyradesk_list_blueprints`
- `pyradesk_start_run`
- `pyradesk_get_run` (JSON snapshot or full Markdown dossier)
- `pyradesk_approve_gate`
- `pyradesk_rerun_node`

Example MCP config:

```json
{
  "mcpServers": {
    "pyradesk": {
      "command": "node",
      "args": ["/path/to/pyradesk/dist/cli.js", "mcp"]
    }
  }
}
```

---

## Development & Verification

```bash
npm run typecheck
npm run build
npm test
```

Tests verify strict topology validation (rejecting cycles/multi-roots), physical sibling isolation (`lateral_messages === 0`), bounded worker concurrency, Human Gate reject/approve upward flow, SQLite WAL crash-restart durability (including UTF-8 CJK goals), HTTP/SSE endpoints, and stdio MCP calls.

## Roadmap

- [ ] Dynamic LLM auto-decomposer (generate 50–200 node blueprints from a single prompt)
- [ ] Exportable Watchtower visual themes & zoomable pan-canvas for 100+ node pyramids
- [ ] Additional vertical packs (Amazon FBA Sourcing, Hardware EVT/DVT Checklist, SaaS Security Review)
- [ ] Cost budgets & per-branch model routing (e.g., lightweight models on L3 leaves, frontier reasoning models on L1/L0)

## License

[MIT](LICENSE)
