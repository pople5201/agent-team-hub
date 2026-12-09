#!/usr/bin/env bash
set -euo pipefail

# Team-Hub Optional Companion: Local SSE MCP Proxy for Browser-based Lead (Gemini / Claude / ChatGPT Web)
# Exposes `team-hub` + `lead-readonly` over http://localhost:3006/sse for browser MCP extensions.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd -P)"
CONFIG_FILE="${SCRIPT_DIR}/mcp-lead-config.json"
PORT="${TEAM_HUB_PROXY_PORT:-3006}"

if ! command -v node >/dev/null 2>&1 || ! command -v npx >/dev/null 2>&1; then
  echo "[web-lead-proxy] ERROR: node and npx are required." >&2
  exit 1
fi

if [[ ! -f "$CONFIG_FILE" ]]; then
  echo "[web-lead-proxy] Generating local ${CONFIG_FILE} ..."
  cat > "$CONFIG_FILE" <<EOF
{
  "mcpServers": {
    "team-hub": {
      "command": "node",
      "args": [
        "--no-warnings",
        "${PROJECT_DIR}/src/mcp/server.js"
      ]
    },
    "lead-readonly": {
      "command": "node",
      "args": [
        "--no-warnings",
        "${SCRIPT_DIR}/lead-readonly-mcp.mjs"
      ]
    }
  }
}
EOF
fi

echo "[web-lead-proxy] Starting SSE proxy on http://localhost:${PORT}/sse"
echo "[web-lead-proxy] Config: ${CONFIG_FILE}"
exec npx -y @srbhptl39/mcp-superassistant-proxy@latest \
  --config "$CONFIG_FILE" \
  --port "$PORT" \
  --outputTransport sse
