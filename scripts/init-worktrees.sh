#!/usr/bin/env bash
set -euo pipefail

# Team-Hub: Initialize 6 isolated role worktrees and .agent-role bindings.
# Cross-platform compatible with macOS (BSD) and Linux (no `sed -i`, no `readlink -f`).

ROLES=(lead pm claude_ui codex_be grok_core agy_seo)

usage() {
  cat <<'EOF'
Usage:
  ./scripts/init-worktrees.sh <target-git-repo> [worktrees-base-dir] [base-branch]

Examples:
  ./scripts/init-worktrees.sh /path/to/my-app
  ./scripts/init-worktrees.sh /path/to/my-app /path/to/my-app-team main
EOF
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" || $# -lt 1 ]]; then
  usage
  exit 0
fi

abs_dir() {
  local target="$1"
  mkdir -p "$target"
  (cd "$target" && pwd -P)
}

TARGET_REPO_INPUT="$1"
if [[ ! -d "$TARGET_REPO_INPUT" ]]; then
  echo "[team-hub] ERROR: Target repository directory does not exist: $TARGET_REPO_INPUT" >&2
  exit 1
fi

TARGET_REPO="$(cd "$TARGET_REPO_INPUT" && pwd -P)"
if ! git -C "$TARGET_REPO" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "[team-hub] ERROR: Not a Git repository: $TARGET_REPO" >&2
  exit 1
fi

if ! git -C "$TARGET_REPO" rev-parse --verify HEAD >/dev/null 2>&1; then
  echo "[team-hub] ERROR: Repository has no commits yet. Create an initial commit first." >&2
  exit 1
fi

REPO_ROOT="$(git -C "$TARGET_REPO" rev-parse --show-toplevel)"
REPO_NAME="$(basename "$REPO_ROOT")"
REPO_PARENT="$(dirname "$REPO_ROOT")"

if [[ -n "${2:-}" ]]; then
  WORKTREES_BASE="$(abs_dir "$2")"
else
  WORKTREES_BASE="$(abs_dir "${REPO_PARENT}/${REPO_NAME}-team-wt")"
fi

if [[ -n "${3:-}" ]]; then
  BASE_BRANCH="$3"
else
  BASE_BRANCH="$(git -C "$REPO_ROOT" symbolic-ref --short HEAD 2>/dev/null || echo "HEAD")"
fi

# Ensure `.agent-role` is excluded from Git in the shared common dir without touching tracked .gitignore
GIT_COMMON_DIR_RAW="$(git -C "$REPO_ROOT" rev-parse --git-common-dir)"
if [[ "$GIT_COMMON_DIR_RAW" = /* ]]; then
  GIT_COMMON_DIR="$GIT_COMMON_DIR_RAW"
else
  GIT_COMMON_DIR="$(cd "$REPO_ROOT/$GIT_COMMON_DIR_RAW" && pwd -P)"
fi

EXCLUDE_FILE="${GIT_COMMON_DIR}/info/exclude"
mkdir -p "$(dirname "$EXCLUDE_FILE")"
touch "$EXCLUDE_FILE"
if ! grep -qxF ".agent-role" "$EXCLUDE_FILE"; then
  printf '\n# Team-Hub role identity binding (local only)\n.agent-role\n' >> "$EXCLUDE_FILE"
fi

echo "[team-hub] Repository : $REPO_ROOT"
echo "[team-hub] Base Ref   : $BASE_BRANCH"
echo "[team-hub] Worktrees  : $WORKTREES_BASE"
echo ""

for role in "${ROLES[@]}"; do
  wt_dir="${WORKTREES_BASE}/${role}"
  branch="team/${role}"

  if [[ -d "$wt_dir" && ( -f "$wt_dir/.git" || -d "$wt_dir/.git" ) ]]; then
    echo "[team-hub] Reusing existing worktree for ${role}: ${wt_dir}"
  else
    if git -C "$REPO_ROOT" show-ref --verify --quiet "refs/heads/${branch}"; then
      git -C "$REPO_ROOT" worktree add "$wt_dir" "$branch" >/dev/null
    else
      git -C "$REPO_ROOT" worktree add -b "$branch" "$wt_dir" "$BASE_BRANCH" >/dev/null
    fi
    echo "[team-hub] Created worktree for ${role}: ${wt_dir} (branch: ${branch})"
  fi

  printf '%s\n' "$role" > "${wt_dir}/.agent-role"
done

# Auto-link shared gitignored dependency caches (e.g. node_modules) from REPO_ROOT into worktrees
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
DEPS_MODULE="${SCRIPT_DIR}/../src/core/deps.js"
if command -v node >/dev/null 2>&1 && [[ -f "$DEPS_MODULE" ]]; then
  node --no-warnings -e "
    import { pathToFileURL } from 'node:url';
    const mod = await import(pathToFileURL(process.argv[1]).href);
    const repoRoot = process.argv[2];
    const gitCommonDir = process.argv[3];
    for (const wt of process.argv.slice(4)) {
      const res = mod.syncWorktreeDependencies({ repoRoot, worktreePath: wt, gitCommonDir });
      if (res.linked.length > 0) {
        console.log('[team-hub] Linked shared deps -> ' + wt + ': ' + res.linked.map((x) => x.path).join(', '));
      }
    }
  " "$DEPS_MODULE" "$REPO_ROOT" "$GIT_COMMON_DIR" "${ROLES[@]/#/${WORKTREES_BASE}/}" || true
fi

echo ""
echo "======================================================================"
echo " Team-Hub 6-Role Worktrees Ready"
echo "======================================================================"
printf "%-12s %-18s %s\n" "ROLE" "BRANCH" "WORKTREE_PATH"
printf "%-12s %-18s %s\n" "----" "------" "-------------"
for role in "${ROLES[@]}"; do
  note=""
  if [[ "$role" == "agy_seo" ]]; then
    note="  [MANUAL FOREGROUND ONLY]"
  fi
  printf "%-12s %-18s %s%s\n" "$role" "team/${role}" "${WORKTREES_BASE}/${role}" "$note"
done
echo ""
echo "Next: Open these worktrees in Orca, or pass each path as worktree_path to Team-Hub MCP."
