# Changelog

All notable changes to **Team-Hub** are documented in this file.

## [1.0.0] - 2026-12-09

### Highlights
- **Plug-and-Play Orca v2 Plugin**: Zero hardcoded local paths in `orca-plugin.json`; automatic `~/.team-hub/mcp-entry.mjs` bootstrap and `SKILL.md` synchronization on activation or `./scripts/install.sh`.
- **Zero-Dependency Local Ledger**: Built directly on Node 22+ `node:sqlite` (WAL mode + `BEGIN IMMEDIATE` transactions) and pure ESM — no `npm install` or native compilation.
- **3-Tier Orchestration State Machine**: `Lead → PM → Functional Workers` with 3-level identity verification (`.agent-role` > Git branch > env), DAG dependency cycle detection, lease TTL auto-reclaim, `max_retries` circuit breaker (`NEEDS_LEAD`), cross-model blind review (`cross_review`), and persistent `VETO` decision ledger.
- **Role × Model Decoupling**: 4 built-in project templates (`web_site`, `software_dev`, `research_intel`, `content_studio`), custom role creation, and live runtime agent/model/effort discovery.
- **Single Primary Session Reuse & Coalesced Delivery Queue**: Durable `pending_deliveries` table batches handoff notifications while a target role is busy and drains automatically on idle.
- **Refined Dual UI**:
  - Adaptive Light/Dark Orca sidebar panel (`src/plugin/panel.html`)
  - Full-screen Obsidian Glass Web Dashboard (`src/daemon/web-server.js`, default `http://127.0.0.1:3888`)
- **Optional Switchable Web-Lead Companion**: `extras/web-lead-proxy/` with zero-dependency read-only code/git inspector MCP (`lead-readonly-mcp.mjs`) and SSE proxy launcher.
- **Guarded GitHub Sync**: `scripts/sync-github.sh` with automated privacy/secret scanning and test gate.
