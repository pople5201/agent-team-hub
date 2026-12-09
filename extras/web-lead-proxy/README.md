# Optional Companion: Web-Lead Local SSE Proxy

> **100% Optional.** Team-Hub works completely inside Orca / Claude Code / Codex without this module.

If you want to run your **Tier-1 Lead** inside a browser AI chat (such as Gemini Web, Claude Web, or ChatGPT Web) while keeping PM and all specialist workers running locally in Orca, this companion provides:

1. **`lead-readonly-mcp.mjs`**: A zero-dependency, strictly **read-only** local code & Git inspector MCP (`lead_read_file`, `lead_list_dir`, `lead_search_code`, `lead_git_inspect`) scoped to registered Team-Hub repositories and blocking `.env*`, `.local/`, `.agent-role`, and private keys.
2. **`start-lead-proxy.sh`**: Exposes both `team-hub` and `lead-readonly` over `http://localhost:3006/sse` via `@srbhptl39/mcp-superassistant-proxy` for browser MCP extensions.
3. **`LEAD_PROMPT.md`**: Ready-to-paste system/bootstrap prompt for your browser Lead session.

## Quick Start

```bash
chmod +x extras/web-lead-proxy/start-lead-proxy.sh
./extras/web-lead-proxy/start-lead-proxy.sh
```

Then point your browser MCP extension to `http://localhost:3006/sse` and switch your Lead's channel to **Web / Browser** inside the Team-Hub sidebar panel (switchable back to Orca native chat anytime).
