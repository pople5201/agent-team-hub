#!/usr/bin/env bash
set -euo pipefail

# Team-Hub: Guarded GitHub Sync Script
# 1) Scans repository for accidental local path / secret / private-term leaks
# 2) Optionally mirrors clean files into any local sibling worktree listed in `.local/mirror-dirs.txt` or `TEAM_HUB_MIRROR_DIR`
# 3) Runs the full automated test suite (`npm test`)
# 4) Stages, commits (when changes exist), and pushes `main` to `origin`

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd -P)"
cd "$PROJECT_DIR"

COMMIT_MSG="${1:-}"
DRY_RUN="0"
SKIP_PUSH="0"
CHECK_ONLY="0"

for arg in "$@"; do
  case "$arg" in
    --check-only)
      CHECK_ONLY="1"
      ;;
    --dry-run)
      DRY_RUN="1"
      SKIP_PUSH="1"
      ;;
    --no-push)
      SKIP_PUSH="1"
      ;;
    -h|--help)
      cat <<'EOF'
Usage:
  ./scripts/sync-github.sh ["commit message"] [--no-push] [--dry-run] [--check-only]

Environment / Local Overrides (gitignored under .local/):
  .local/privacy-denylist.txt   Optional extra regexes (one per line) blocked before commit/push
  .local/mirror-dirs.txt        Optional local directories (one per line) to rsync clean files into
  TEAM_HUB_MIRROR_DIR           Optional single mirror directory to rsync clean files into
EOF
      exit 0
      ;;
  esac
done

if [[ "$COMMIT_MSG" == --* ]]; then
  COMMIT_MSG=""
fi

echo "==> [1/5] Running privacy & secret leak guard"
node --no-warnings -e '
  import fs from "node:fs";
  import path from "node:path";

  const root = process.argv[1];
  const SKIP_DIRS = new Set([".git", ".orca", ".local", "node_modules"]);
  const SKIP_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".ico", ".sqlite", ".db"]);

  const builtInRules = [
    {
      name: "hardcoded-user-home-path",
      re: /(?:\/Users\/|\/home\/)(?!(?:x|you|yourname|alice|bob|user|runner|username|dev)\b)[A-Za-z0-9._-]+\//g,
    },
    {
      name: "private-key-header",
      re: /-----BEGIN (?:RSA|OPENSSH|EC|DSA|PGP) PRIVATE KEY-----/g,
    },
    {
      name: "token-or-api-key",
      re: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|xoxb-[A-Za-z0-9-]{20,})\b/g,
    },
  ];

  const denylistPath = path.join(root, ".local", "privacy-denylist.txt");
  const customRules = [];
  if (fs.existsSync(denylistPath)) {
    const lines = fs.readFileSync(denylistPath, "utf8").split(/\r?\n/);
    for (const raw of lines) {
      const pattern = raw.trim();
      if (!pattern || pattern.startsWith("#")) continue;
      customRules.push({ name: `local-denylist(${pattern})`, re: new RegExp(pattern, "gi") });
    }
  }

  const allRules = [...builtInRules, ...customRules];
  const violations = [];

  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
        continue;
      }
      const ext = path.extname(ent.name).toLowerCase();
      if (SKIP_EXTS.has(ext)) continue;
      let text = "";
      try {
        text = fs.readFileSync(full, "utf8");
      } catch {
        continue;
      }
      const rel = path.relative(root, full);
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        for (const rule of allRules) {
          rule.re.lastIndex = 0;
          if (rule.re.test(line)) {
            violations.push(`${rel}:${i + 1} [${rule.name}]`);
          }
        }
      }
    }
  }

  walk(root);
  if (violations.length > 0) {
    console.error("[sync-github] PRIVACY/SECRET GUARD BLOCKED SYNC:");
    for (const v of violations.slice(0, 30)) {
      console.error("  - " + v);
    }
    if (violations.length > 30) {
      console.error(`  ... and ${violations.length - 30} more`);
    }
    process.exit(1);
  }
  console.log(`    Clean (${allRules.length} rule(s) verified, 0 leaks found).`);
' "$PROJECT_DIR"

if [[ "$CHECK_ONLY" == "1" ]]; then
  exit 0
fi

echo ""
echo "==> [2/5] Syncing optional local mirror worktrees"
MIRROR_DIRS=()
if [[ -n "${TEAM_HUB_MIRROR_DIR:-}" ]]; then
  MIRROR_DIRS+=("$TEAM_HUB_MIRROR_DIR")
fi
if [[ -f "${PROJECT_DIR}/.local/mirror-dirs.txt" ]]; then
  while IFS= read -r line; do
    trimmed="$(echo "$line" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    [[ -z "$trimmed" || "$trimmed" == \#* ]] && continue
    MIRROR_DIRS+=("$trimmed")
  done < "${PROJECT_DIR}/.local/mirror-dirs.txt"
fi

if [[ "${#MIRROR_DIRS[@]}" -eq 0 ]]; then
  echo "    No local mirror directories configured (skipped)."
else
  for mirror in "${MIRROR_DIRS[@]}"; do
    if [[ -d "$mirror" ]]; then
      echo "    Syncing -> ${mirror}"
      rsync -a --delete \
        --exclude '.git' \
        --exclude '.orca' \
        --exclude '.local' \
        --exclude 'node_modules' \
        --exclude '.DS_Store' \
        --exclude 'extras/web-lead-proxy/mcp-lead-config.json' \
        "${PROJECT_DIR}/" "${mirror}/"
    else
      echo "    Mirror path not found (skipped): ${mirror}"
    fi
  done
fi

echo ""
echo "==> [3/5] Running automated test suite"
npm test

echo ""
echo "==> [4/5] Checking Git working tree"
if [[ ! -d "${PROJECT_DIR}/.git" ]]; then
  echo "[sync-github] ERROR: ${PROJECT_DIR} is not initialized as a Git repo yet." >&2
  exit 1
fi

if [[ "$DRY_RUN" == "1" ]]; then
  git status -sb
  echo "    Dry run complete (no commit or push performed)."
  exit 0
fi

git add -A
if git diff --cached --quiet; then
  echo "    Working tree clean (nothing new to commit)."
else
  if [[ -z "$COMMIT_MSG" ]]; then
    COMMIT_MSG="chore: sync team-hub ($(date -u +%Y-%m-%dT%H:%MZ))"
  fi
  git commit -m "$COMMIT_MSG"
fi

echo ""
echo "==> [5/5] Pushing to GitHub"
if [[ "$SKIP_PUSH" == "1" ]]; then
  echo "    Skipped (--no-push)."
  exit 0
fi

if ! git remote get-url origin >/dev/null 2>&1; then
  echo "[sync-github] ERROR: Git remote 'origin' is not configured yet." >&2
  exit 1
fi

BRANCH="$(git rev-parse --abbrev-ref HEAD)"
git push -u origin "$BRANCH"
echo "    Synced successfully -> origin/${BRANCH}"
