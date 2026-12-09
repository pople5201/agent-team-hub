# Contributing to Team-Hub

Thank you for your interest in **Team-Hub**! Because multi-agent coding orchestration is still a rapidly evolving field, we welcome **code PRs, UI improvements, bug reports, AND candid architectural critiques** equally.

## Ways to Contribute

- **Share architecture feedback**: Open an [Architecture Discussion Issue](.github/ISSUE_TEMPLATE/architecture_discussion.md) or GitHub Discussion if you think a workflow, state transition, or role boundary can be designed better.
- **Report bugs**: Include Node.js version, OS, reproduction steps, and whether you run via Orca or standalone MCP.
- **Submit PRs**: Keep changes focused, cleanly tested, and free of machine-specific paths.

## Local Development Setup

Team-Hub intentionally uses **zero runtime npm dependencies** and Node.js 22+'s built-in `node:sqlite`.

```bash
# Run the full automated test suite
npm test

# Validate the Orca v2 manifest (if Orca CLI is installed)
npm run validate:orca

# Run local standalone Web Board
npm run daemon
```

## Non-Negotiable Engineering Invariants

1. **Zero `console.log` in `src/core/*` and `src/mcp/*`**
   `stdout` is strictly reserved for JSON-RPC 2.0 MCP frames. Use `console.error(...)` for diagnostics if ever needed.
2. **UTC ISO-8601 Timestamps Everywhere**
   Always use `utcNow()` (`new Date().toISOString()`). Never rely on SQLite's `CURRENT_TIMESTAMP` so cross-timezone lease comparisons never drift.
3. **Atomic Write Transactions**
   Wrap SQLite state transitions in `runImmediateTransaction(db, ...)` (`BEGIN IMMEDIATE`) to prevent SQLITE_BUSY races across concurrent agents.
4. **No Hardcoded User Paths or Secrets**
   Never commit `/Users/<name>/`, private repo names, real tokens, or session IDs. Run `./scripts/sync-github.sh --dry-run` to execute the built-in privacy & secret scanner before opening a PR.
5. **No Self-Review / No Privilege Escalation**
   Preserve the 3-tier identity chain (`.agent-role` > Git branch/worktree > env) and cross-review author separation.

## Pull Request Checklist

- [ ] `npm test` passes completely on Node >= 22.5
- [ ] No `console.log` added in `src/core/*` or `src/mcp/*`
- [ ] No hardcoded local paths or personal fixtures added
- [ ] Updated `README.md` / `README.en.md` if behavior or CLI flags changed
