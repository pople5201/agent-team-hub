#!/usr/bin/env bash
set -euo pipefail

# Team-Hub short CLI wrapper (`team-hub init | board | on | off | status`)
# Cross-platform macOS (BSD) & Linux compatible.

resolve_script_dir() {
  local src="${BASH_SOURCE[0]}"
  while [[ -L "$src" ]]; do
    local dir
    dir="$(cd -P "$(dirname "$src")" && pwd)"
    src="$(readlink "$src")"
    [[ "$src" != /* ]] && src="${dir}/${src}"
  done
  cd -P "$(dirname "$src")" && pwd
}

SCRIPT_DIR="$(resolve_script_dir)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd -P)"
BOARD_URL="${TEAM_HUB_BOARD_URL:-http://127.0.0.1:3888}"

usage() {
  cat <<'EOF'
Team-Hub 快捷命令

用法:
  team-hub init [仓库路径]    为指定 Git 仓库一键开启团队模式（生成 6 角色 Worktree）
  team-hub board              打开 Orca 侧边栏看板 + 浏览器打开全屏 Web 看板 (127.0.0.1:3888)
  team-hub on                 开启 Agy 的 team-hub MCP（启用团队工具）
  team-hub off                关闭 Agy 的 team-hub MCP（彻底恢复纯单人模式）
  team-hub status             查看插件、MCP 与 Web 看板运行状态
  team-hub daemon             前台独立启动 Web 看板服务（Orca 已打开时通常无需手动启动）
EOF
}

cmd="${1:-help}"
shift || true

case "$cmd" in
  init)
    target="${1:-.}"
    shift || true
    exec "${PROJECT_DIR}/scripts/init-worktrees.sh" "$target" "$@"
    ;;

  board)
    if command -v orca >/dev/null 2>&1; then
      orca plugin open localdev.team-hub >/dev/null 2>&1 || true
    fi
    if ! curl -fsS "${BOARD_URL}/api/health" >/dev/null 2>&1; then
      echo "[team-hub] 启动本地 Web 看板后台进程 (${BOARD_URL})..."
      nohup node --no-warnings "${PROJECT_DIR}/src/daemon/web-server.js" >/tmp/team-hub-daemon.log 2>&1 &
      sleep 1
    fi
    echo "[team-hub] 看板地址: ${BOARD_URL}"
    if command -v open >/dev/null 2>&1; then
      open "${BOARD_URL}" >/dev/null 2>&1 || true
    elif command -v xdg-open >/dev/null 2>&1; then
      xdg-open "${BOARD_URL}" >/dev/null 2>&1 || true
    fi
    ;;

  on)
    if command -v agy >/dev/null 2>&1; then
      agy mcp enable team-hub
    else
      echo "[team-hub] 未检测到 agy CLI"
    fi
    if command -v orca >/dev/null 2>&1; then
      orca plugin open localdev.team-hub >/dev/null 2>&1 || true
    fi
    echo "[team-hub] 团队模式工具已开启（新建 Agy 对话生效）。"
    ;;

  off)
    if command -v agy >/dev/null 2>&1; then
      agy mcp disable team-hub
    else
      echo "[team-hub] 未检测到 agy CLI"
    fi
    echo "[team-hub] Agy 的 team-hub MCP 已关闭（新建对话将回到纯单人模式，零工具注入）。"
    ;;

  status)
    echo "=== Orca 插件 ==="
    if command -v orca >/dev/null 2>&1; then
      orca plugin list | grep -E "team-hub|fixed-team" || echo "(未找到 team-hub 插件)"
    else
      echo "(未检测到 orca CLI)"
    fi
    echo ""
    echo "=== Agy MCP ==="
    if command -v agy >/dev/null 2>&1; then
      agy mcp list
    else
      echo "(未检测到 agy CLI)"
    fi
    echo ""
    echo "=== 本地 Web 看板 (${BOARD_URL}) ==="
    if curl -fsS "${BOARD_URL}/api/health" 2>/dev/null; then
      echo ""
    else
      echo "未运行（执行 team-hub board 可一键启动并打开）"
    fi
    ;;

  daemon)
    exec node --no-warnings "${PROJECT_DIR}/src/daemon/web-server.js" "$@"
    ;;

  -h|--help|help)
    usage
    ;;

  *)
    echo "[team-hub] 未知子命令: ${cmd}" >&2
    usage
    exit 1
    ;;
esac
