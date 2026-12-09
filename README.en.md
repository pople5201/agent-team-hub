<div align="center">
  <img src="docs/assets/hero-banner.png" alt="Team-Hub — Multi-Model AI Dev Team Orchestration Ledger" width="100%" />

  <h1>Team-Hub</h1>
  <p><strong>Local-First, Plug-and-Play Multi-Model 3-Tier AI Dev Team Orchestration Ledger</strong></p>
  <p>
    <code>Lead → PM → Functional Workers</code> · SQLite WAL State Machine · Git Worktree Isolation · Native Stdio MCP · Orca v2 Plugin &amp; Web Board
  </p>

  <p>
    <a href="https://github.com/pople5201/agent-team-hub/releases"><img src="https://img.shields.io/github/v/release/pople5201/agent-team-hub?style=flat-square&color=4f46e5" alt="GitHub Release" /></a>
    <a href="https://github.com/pople5201/agent-team-hub/actions/workflows/ci.yml"><img src="https://github.com/pople5201/agent-team-hub/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-6366f1.svg?style=flat-square" alt="License: MIT" /></a>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22.5-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >=22.5" />
    <img src="https://img.shields.io/badge/Dependencies-Zero%20Native%20Deps-0ea5e9?style=flat-square" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/Protocol-MCP%20Stdio-8b5cf6?style=flat-square" alt="MCP Stdio" />
    <img src="https://img.shields.io/badge/Co--Created%20with-Antigravity%20AI-ec4899?style=flat-square" alt="Co-Created with Antigravity AI" />
  </p>

  <p>
    ✨ <strong>Human × AI Co-Creation</strong> by <a href="https://github.com/pople5201"><strong>饭团🍙 (@pople5201)</strong></a> &amp; <a href="https://github.com/google-antigravity"><strong>Antigravity (@google-antigravity)</strong></a> · <a href="AUTHORS.md">Authors</a>
  </p>

  <p>
    <a href="README.md">简体中文</a> · <strong>English</strong> · <a href="https://github.com/pople5201/agent-team-hub/releases">Releases</a> · <a href="https://github.com/pople5201/agent-team-hub/discussions">Discussions</a>
  </p>
</div>

---

## 💬 Why Open-Source This? (Feedback & Critiques Welcome!)

Multi-agent software engineering is still in its early exploration era — **there is no single 100% proven playbook yet**.

**Team-Hub** grew out of real day-to-day multi-project engineering across Claude Code, Codex, Antigravity, and Gemini: fighting dirty working-tree collisions, agents ignoring previous architecture vetoes, runaway retry loops, and chaotic tab proliferation.

We are open-sourcing the complete plugin and orchestration ledger with one candid goal:
> **Make it effortless for more builders to try out, stress-test, and challenge our assumptions.**
> If you spot flaws in the 3-tier topology, have better cross-review / context-rotation patterns, or want to share war stories from your own multi-agent workflows, please jump into [Issues](../../issues) or [Discussions](../../discussions)!

---

## 🖼️ Live Workspace & Dashboard Previews

### 1. Orca 3-Pane Multi-Model Workspace + Sidebar Plugin

**Left**: Auto-grouped Git Worktree hierarchy (`Lead` + `PM` ↳ specialist workers across Claude / Codex / Gemini). **Center**: Live PM/worker chat invoking `team-hub` MCP tools (`team_status`, `task_review`, `task_merge`). **Right**: Native **Team-Hub** orchestration sidebar with real-time KPIs, Epic progress, auto-wake toggles, primary-session reuse, and switchable Web-Lead bridge:

<div align="center">
  <img src="docs/assets/orca-workspace-demo.png" alt="Team-Hub in Orca 3-Pane Workspace Preview" width="100%" />
</div>

### 2. Full-Screen Local Web Dashboard (Obsidian Glass)

Zero-build, dark Obsidian Glass local dashboard auto-hosted at `http://127.0.0.1:3888`:

<div align="center">
  <img src="docs/assets/web-board-demo.png" alt="Team-Hub Web Dashboard Preview" width="100%" />
</div>

---

## 🔥 What Problems Does It Solve?

| Common Multi-Agent Pain Point | Naive Prompt / Swarm Scripts | Team-Hub Approach |
| :--- | :--- | :--- |
| **Parallel edits overwriting each other** | Multiple agents share one directory | Isolated **Git Worktree + branch + `.agent-role` anchor per role**; PM exclusively merges into `integration_branch` |
| **Role boundary drift & self-review** | Soft prompt instructions only | **3-tier authoritative identity chain (`.agent-role` > branch > env)** enforced inside MCP; `cross_review` hard-blocks self-review |
| **Crashes, stalls & infinite retry burn** | Ephemeral chat memory | **SQLite WAL atomic ledger + TTL lease sweep + `max_retries` circuit breaker** escalating to `NEEDS_LEAD` |
| **Repeating previously rejected designs** | Re-explaining history every chat | Persistent **`VETO` decision ledger & per-role memory cards** injected automatically on `task_claim` |
| **Runaway window/tab spawning** | Spawns a new session on every ping | **Single primary session reuse + coalesced `pending_deliveries` queue** drained cleanly when target goes idle |
| **Painful setup & native build failures** | Manual config editing & C++ sqlite builds | **Zero npm dependencies (Node 22 built-in `node:sqlite`) + portable `~/.team-hub/mcp-entry.mjs` + auto-synced `SKILL.md`** |

---

## 🏛️ Architecture

```mermaid
flowchart LR
  User(("Human")) <--> Lead["Tier 1: Lead\n(Architecture, VETO, Arbitration)"]
  Lead <--> PM["Tier 2: PM\n(Task DAG, Gate Review, Integration Merge)"]

  subgraph Core["Team-Hub Local Ledger (Node 22 + SQLite WAL + Stdio MCP)"]
    DB[("SQLite WAL")]
    MCP["Stdio MCP Server (11 tools)"]
    UI["Orca Sidebar + Local Web Board"]
    MCP <--> DB
    UI <--> DB
  end

  subgraph Workers["Tier 3: Functional Workers (Isolated Git Worktrees · Any Model)"]
    W1["ui_design / frontend"]
    W2["backend / core_be"]
    W3["ops_release / qa / custom"]
  end

  PM <--> W1
  PM <--> W2
  PM <--> W3
  Lead -.-> MCP
  PM -.-> MCP
  W1 -.-> MCP
  W2 -.-> MCP
  W3 -.-> MCP
```

---

## ⚡ 30-Second Plug-and-Play Quick Start

### Prerequisites

- **Node.js `>= 22.5.0`** (uses built-in `node:sqlite`, zero `npm install` needed)
- **Git**

### Option A: Orca Plugin (Recommended · Zero Extra Config)

```bash
git clone https://github.com/pople5201/agent-team-hub.git
cd agent-team-hub
./scripts/install.sh
```

This single script runs the test suite, generates the portable `~/.team-hub/mcp-entry.mjs` launcher, syncs `SKILL.md` to your local agent skill homes, registers the Orca v2 plugin, and hosts the local Web Board at `http://127.0.0.1:3888`. Open **Team-Hub** in Orca's sidebar and click **`+ 建项目`** to scaffold a multi-role team on any Git repo.

### Option B: Standalone (Claude Code / Codex / Cursor — No Orca Required)

```bash
git clone https://github.com/pople5201/agent-team-hub.git
cd agent-team-hub
./scripts/install.sh --skip-orca
```

Add one global Stdio MCP server to your agent client:

```json
{
  "mcpServers": {
    "team-hub": {
      "command": "node",
      "args": ["--no-warnings", "/Users/you/.team-hub/mcp-entry.mjs"]
    }
  }
}
```

Then initialize worktrees and launch the dashboard:

```bash
./scripts/init-worktrees.sh /path/to/your-git-repo
npm run daemon
```

---

## 🌐 Optional Companion: Web-Browser Lead Proxy

Want to run your Tier-1 **Lead** in a web AI chat (e.g., Gemini Web / Claude Web) while keeping PM and workers local? See [`extras/web-lead-proxy/`](extras/web-lead-proxy/README.md) for the optional zero-dependency read-only code inspector MCP (`lead-readonly-mcp.mjs`) and SSE bridge. You can toggle between Orca native chat and Web Lead anytime without vendor lock-in.

---

## 🧠 Open Architecture Questions (Let's Discuss!)

We'd love real-world input on:
1. **3-Tier Hierarchy (`Lead → PM → Workers`) vs Flat Swarms**: At what project complexity does an explicit PM merge-gate pay for its extra hop?
2. **Long-lived primary sessions vs fresh per-task sessions**: How do you best balance accumulated project intuition against context-window degradation?
3. **Cross-model blind review & visual gates**: Beyond read-only diff cross-review and mandatory UI screenshots, what lightweight anti-hallucination gates work best in practice?

---

## 🧪 Testing & Contributing

```bash
npm test                 # Run full test suite (Node >= 22.5)
npm run validate:orca    # Validate Orca v2 plugin manifest
```

---

## ✨ Creators

**Agent Team-Hub** is a genuine **Human × AI Co-Creation**:

<table>
  <tr>
    <td align="center" width="220">
      <a href="https://github.com/pople5201">
        <img src="https://github.com/pople5201.png?size=96" width="64" height="64" alt="饭团🍙" style="border-radius:50%;" /><br />
        <strong>饭团🍙 (@pople5201)</strong>
      </a><br />
      <sub>Founder &amp; Product Architect</sub>
    </td>
    <td align="center" width="220">
      <a href="https://github.com/google-antigravity">
        <img src="https://github.com/google-antigravity.png?size=96" width="64" height="64" alt="Google Antigravity" style="border-radius:50%;" /><br />
        <strong>Antigravity (@google-antigravity)</strong>
      </a><br />
      <sub>AI Co-Creator &amp; Engineering Partner</sub>
    </td>
  </tr>
</table>

- **饭团🍙 ([@pople5201](https://github.com/pople5201))**: 3-tier AI dev team design, real-world multi-project battle-testing, product direction & UX iteration.
- **Antigravity ([@google-antigravity](https://github.com/google-antigravity))**: SQLite WAL ledger state machine, 11-tool Stdio MCP server, Orca v2 plug-and-play plugin, dual UI redesign & automated test suite co-authoring.

See [AUTHORS.md](AUTHORS.md) for full credits. Community contributors and architectural critics are warmly welcome!

---

See [CONTRIBUTING.md](CONTRIBUTING.md) for engineering invariants and contribution guidelines. Licensed under the [MIT License](LICENSE).
