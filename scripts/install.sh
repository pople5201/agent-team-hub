#!/usr/bin/env bash
set -euo pipefail

# Team-Hub: One-click test, validate, install Orca plugin + SKILL.md, and print setup guide.
# Cross-platform compatible with macOS (BSD) and Linux (no `sed -i`, no `readlink -f`).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd -P)"

INSTALL_MODE="install" # "install" | "dev"
APPROVE_FINGERPRINT=""
SKIP_ORCA="0"
RESTART_STALE_MCP="0"

usage() {
  cat <<'EOF'
Usage:
  ./scripts/install.sh [options]

Options:
  --dev                     Load as an Orca development plugin (`orca plugin dev load`)
  --approve <fingerprint>   Pass explicit Orca approval fingerprint for trusted-worker plugin
  --restart-mcp             Send SIGTERM to older running team-hub MCP server.js processes
  --skip-orca               Run tests, validation, and install SKILL.md only
  -h, --help                Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dev)
      INSTALL_MODE="dev"
      shift
      ;;
    --approve)
      if [[ $# -lt 2 ]]; then
        echo "[team-hub] ERROR: --approve requires a fingerprint argument." >&2
        exit 1
      fi
      APPROVE_FINGERPRINT="$2"
      shift 2
      ;;
    --restart-mcp)
      RESTART_STALE_MCP="1"
      shift
      ;;
    --skip-orca)
      SKIP_ORCA="1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[team-hub] ERROR: Unknown option: $1" >&2
      usage
      exit 1
      ;;
  esac
done

echo "==> [1/5] Checking local environment"
if ! command -v node >/dev/null 2>&1; then
  echo "[team-hub] ERROR: Node.js is required (>=22.5 recommended)." >&2
  exit 1
fi
NODE_VERSION="$(node -v)"
SQLITE_STATUS="$(node --no-warnings -e "import('node:sqlite').then(() => console.log('builtin-ok')).catch(() => console.log('no-builtin'))")"
echo "    Node.js     : ${NODE_VERSION}"
echo "    node:sqlite : ${SQLITE_STATUS}"

HAS_ORCA="0"
if command -v orca >/dev/null 2>&1; then
  HAS_ORCA="1"
  echo "    Orca CLI    : $(orca --version)"
else
  echo "    Orca CLI    : not found in PATH (will skip Orca CLI steps)"
fi

echo ""
echo "==> [2/5] Running automated test suite"
(cd "$PROJECT_DIR" && node --no-warnings --test tests/engine.test.js)

echo ""
echo "==> [3/5] Validating Orca v2 plugin manifest"
if [[ "$HAS_ORCA" == "1" ]]; then
  set +e
  VALIDATE_OUT="$(orca plugin validate "$PROJECT_DIR" 2>&1)"
  VALIDATE_RC=$?
  set -e
  echo "$VALIDATE_OUT"
  if [[ "$VALIDATE_RC" -ne 0 && "$VALIDATE_RC" -ne 3 ]]; then
    echo "[team-hub] ERROR: orca plugin validate failed with exit code ${VALIDATE_RC}." >&2
    exit "$VALIDATE_RC"
  fi
else
  echo "    Skipped (orca CLI not installed)."
fi

echo ""
echo "==> [4/5] Installing Team-Hub SKILL.md to local Agent Skills directories"
SKILL_SRC="${PROJECT_DIR}/skills/team-hub/SKILL.md"
if [[ ! -f "$SKILL_SRC" ]]; then
  echo "[team-hub] ERROR: Missing ${SKILL_SRC}" >&2
  exit 1
fi

install_skill_dir() {
  local base_dir="$1"
  local dest_dir="${base_dir}/team-hub"
  mkdir -p "$dest_dir"
  cp "$SKILL_SRC" "${dest_dir}/SKILL.md"
  echo "    Installed skill -> ${dest_dir}/SKILL.md"
}

# Always install into standard Agent Skills home (`~/.agents/skills`)
install_skill_dir "${HOME}/.agents/skills"

# Sync into any existing CLI skill homes on this machine
for cli_home in \
  "${HOME}/.claude/skills" \
  "${HOME}/.codex/skills" \
  "${HOME}/.gemini/antigravity-cli/skills" \
  "${HOME}/.gemini/config/skills"
do
  if [[ -d "$cli_home" ]]; then
    install_skill_dir "$cli_home"
  fi
done

# Install short `team-hub` CLI wrapper into ~/.local/bin if writable
if [[ -f "${PROJECT_DIR}/scripts/team-hub-cli.sh" ]]; then
  mkdir -p "${HOME}/.local/bin"
  chmod +x "${PROJECT_DIR}/scripts/team-hub-cli.sh"
  ln -sf "${PROJECT_DIR}/scripts/team-hub-cli.sh" "${HOME}/.local/bin/team-hub"
  echo "    Installed CLI   -> ${HOME}/.local/bin/team-hub"
fi

# Generate portable `~/.team-hub/mcp-entry.mjs` pointing to this repo's `src/mcp/server.js`
# so `orca-plugin.json` stays 100% portable and git-clean across all machines.
node --no-warnings -e "
  import { pathToFileURL } from 'node:url';
  const mod = await import(pathToFileURL(process.argv[1]).href);
  const res = mod.ensurePlugAndPlayBootstrap({ pluginRoot: process.argv[2], forceTarget: true, syncSkills: false });
  console.log('    Installed MCP   -> ' + res.mcp_entry_path + ' -> ' + res.mcp_target_path);
" "${PROJECT_DIR}/src/core/catalog.js" "${PROJECT_DIR}"

echo ""
echo "==> [5/5] Installing Orca plugin"
ORCA_INSTALL_NOTE=""
if [[ "$SKIP_ORCA" == "1" ]]; then
  echo "    Skipped (--skip-orca)."
elif [[ "$HAS_ORCA" == "1" ]]; then
  # Ensure Orca plugin system is enabled (ignore if already on)
  orca plugin system on >/dev/null 2>&1 || true

  if [[ "$INSTALL_MODE" == "dev" ]]; then
    CMD=(orca plugin dev load "$PROJECT_DIR")
  else
    CMD=(orca plugin install "$PROJECT_DIR")
  fi
  if [[ -n "$APPROVE_FINGERPRINT" ]]; then
    CMD+=(--approve "$APPROVE_FINGERPRINT")
  fi

  set +e
  INSTALL_OUT="$("${CMD[@]}" 2>&1)"
  INSTALL_RC=$?
  set -e
  echo "$INSTALL_OUT"

  if [[ "$INSTALL_RC" -eq 3 ]]; then
    ORCA_INSTALL_NOTE="Approval required by Orca security gate. Re-run install.sh with the --approve <fingerprint> shown above."
  elif [[ "$INSTALL_RC" -ne 0 ]]; then
    echo "[team-hub] ERROR: Orca plugin installation failed (exit ${INSTALL_RC})." >&2
    exit "$INSTALL_RC"
  fi
else
  echo "    Skipped (orca CLI not installed)."
fi

# Detect (and optionally restart) stale running MCP processes launched before this upgrade
MCP_CHECK_ACTION="inspect"
if [[ "$RESTART_STALE_MCP" == "1" ]]; then
  MCP_CHECK_ACTION="restart"
fi
node --no-warnings -e "
  import { pathToFileURL } from 'node:url';
  const mod = await import(pathToFileURL(process.argv[1]).href);
  const action = process.argv[2];
  if (action === 'restart') {
    const res = await mod.restartStaleMcpProcesses();
    if (res.killed_pids.length > 0) {
      console.log('    [MCP] Restarted stale MCP processes (SIGTERM): ' + res.killed_pids.join(', '));
    }
  } else {
    const st = await mod.inspectRunningMcpProcesses();
    if (st.stale_count > 0) {
      console.log('    [WARN] Detected ' + st.stale_count + ' stale team-hub MCP process(es) (PID: ' + st.stale_processes.map(p => p.pid).join(', ') + ').');
      console.log('           Existing open chats still hold the old MCP tool list until restarted (click \"重启旧 MCP 进程\" in Orca panel or re-run with --restart-mcp).');
    }
  }
" "${PROJECT_DIR}/src/core/catalog.js" "$MCP_CHECK_ACTION" || true

MCP_ENTRY_ABS="${HOME}/.team-hub/mcp-entry.mjs"
DAEMON_ABS="${PROJECT_DIR}/src/daemon/web-server.js"
INIT_WT_ABS="${PROJECT_DIR}/scripts/init-worktrees.sh"
CRON_DOC_ABS="${PROJECT_DIR}/docs/ORCA_CRON_PROMPT.md"

echo ""
echo "======================================================================"
echo " Team-Hub Ready! (Plug-and-Play Setup Complete)"
echo "======================================================================"
if [[ -n "$ORCA_INSTALL_NOTE" ]]; then
  echo "[ACTION NEEDED] ${ORCA_INSTALL_NOTE}"
  echo ""
fi
cat <<EOF
Orca users (Zero extra config needed!):
  - Sidebar Panel : Open "Team-Hub" in Orca left sidebar (or run: orca plugin open localdev.team-hub)
  - MCP Server    : Auto-registered via portable ~/.team-hub/mcp-entry.mjs
  - Web Board     : Auto-hosted at http://127.0.0.1:3888 while Orca is running
  - Quick Start   : Click "+ 建项目" in the Team-Hub panel to scaffold a multi-role team!

Standalone Claude Code / Codex / Cursor users (optional manual MCP snippet):
  {
    "mcpServers": {
      "team-hub": {
        "command": "node",
        "args": ["--no-warnings", "${MCP_ENTRY_ABS}"]
      }
    }
  }

CLI shortcuts:
  - Initialize worktrees manually : "${INIT_WT_ABS}" /path/to/your-repo
  - Run standalone Web Board      : node --no-warnings "${DAEMON_ABS}"
  - 24h PM Automation template    : ${CRON_DOC_ABS}
EOF
