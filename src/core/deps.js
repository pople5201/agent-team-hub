import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Worktree Dependency Cache Reuse Engine.
 *
 * Solves the classic Git worktree pain point where gitignored dependency directories
 * (e.g. `node_modules`, nested monorepo `apps/<pkg>/node_modules`, `.venv`) are absent
 * in newly created `team-*` worktrees.
 *
 * Engineering invariants:
 * - ZERO `console.log` calls (Stdio MCP zero-pollution rule).
 * - Strict canonical-path containment inside `repoRoot` (never follows `..` escapes).
 * - Never dirties `git status` (only links gitignored paths or adds to `.git/info/exclude`).
 * - Idempotent & non-destructive: skips paths that already exist in target worktree.
 */

const PRUNE_DIRS = new Set([
  '.git',
  'node_modules',
  '.local',
  '.cache',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.parcel-cache',
  'dist',
  'build',
  'out',
  'coverage',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  'target',
]);

const FORBIDDEN_REL_SEGMENTS = new Set(['.git', '.agent-role', '..', '.']);

const DEFAULT_CONFIG = Object.freeze({
  mode: 'symlink', // 'symlink' | 'clone' | 'off'
  autoDetectNodeModules: true,
  maxDepth: 6,
  paths: [],
  readonlyHint: true,
});

function canonPath(p) {
  if (!p) return '';
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isInsideRoot(targetPath, rootPath) {
  const realRoot = canonPath(rootPath);
  const realTarget = canonPath(targetPath);
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  return realTarget.startsWith(prefix);
}

function normalizeRelPath(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!cleaned) return null;
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length === 0) return null;
  for (const part of parts) {
    if (FORBIDDEN_REL_SEGMENTS.has(part) || part.includes('\0')) return null;
  }
  return parts.join('/');
}

function isGitIgnored(repoRoot, relPath) {
  try {
    execFileSync('git', ['-C', repoRoot, 'check-ignore', '-q', '--', relPath], {
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

function ensureGitExcludeEntry(gitCommonDir, relPath) {
  if (!gitCommonDir || !relPath) return;
  const infoDir = path.join(gitCommonDir, 'info');
  const excludeFile = path.join(infoDir, 'exclude');
  try {
    if (!fs.existsSync(infoDir)) {
      fs.mkdirSync(infoDir, { recursive: true });
    }
    const existing = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    const entry = `/${relPath}`;
    if (!lines.includes(entry) && !lines.includes(relPath)) {
      const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
      fs.appendFileSync(
        excludeFile,
        `${prefix}# Team-Hub shared dependency link (local only)\n${entry}\n`,
        'utf8'
      );
    }
  } catch {
    // non-fatal
  }
}

/**
 * Loads dependency-sync configuration by merging:
 *   DEFAULT_CONFIG < `<repoRoot>/.team-hub.json` < DB `meta.dep_sync_config` < explicit override
 */
export function loadDepSyncConfig({ repoRoot, db = null, override = null } = {}) {
  let fileCfg = {};
  if (repoRoot) {
    const cfgPath = path.join(repoRoot, '.team-hub.json');
    if (fs.existsSync(cfgPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        const section = parsed?.deps || parsed?.worktreeDeps || parsed;
        if (section && typeof section === 'object') {
          fileCfg = {
            mode: section.mode,
            autoDetectNodeModules: section.autoDetectNodeModules,
            maxDepth: section.maxDepth,
            paths: Array.isArray(section.paths)
              ? section.paths
              : Array.isArray(section.sharedDeps)
                ? section.sharedDeps
                : undefined,
            readonlyHint: section.readonlyHint,
          };
        }
      } catch {
        // ignore invalid user JSON
      }
    }
  }

  let dbCfg = {};
  if (db) {
    try {
      const row = db.prepare(`SELECT value FROM meta WHERE key = 'dep_sync_config'`).get();
      if (row && row.value) {
        const parsed = JSON.parse(row.value);
        if (parsed && typeof parsed === 'object') dbCfg = parsed;
      }
    } catch {
      // ignore invalid meta
    }
  }

  const merged = {
    ...DEFAULT_CONFIG,
    ...Object.fromEntries(Object.entries(fileCfg).filter(([, v]) => v !== undefined)),
    ...Object.fromEntries(Object.entries(dbCfg).filter(([, v]) => v !== undefined)),
    ...(override
      ? Object.fromEntries(Object.entries(override).filter(([, v]) => v !== undefined))
      : {}),
  };

  if (!['symlink', 'clone', 'off'].includes(merged.mode)) {
    merged.mode = 'symlink';
  }
  merged.maxDepth = Math.max(1, Math.min(8, Number(merged.maxDepth) || 6));
  merged.autoDetectNodeModules = merged.autoDetectNodeModules !== false;
  merged.readonlyHint = merged.readonlyHint !== false;
  merged.paths = Array.isArray(merged.paths)
    ? [...new Set(merged.paths.map(normalizeRelPath).filter(Boolean))]
    : [];

  return merged;
}

/**
 * Scans `repoRoot` up to `maxDepth` for gitignored `node_modules` (and root `.venv`/`venv`),
 * plus any explicitly configured `config.paths`.
 */
export function discoverSharedDepPaths(repoRoot, config = DEFAULT_CONFIG) {
  if (!repoRoot || !fs.existsSync(repoRoot)) return [];
  const discovered = new Set();

  for (const p of config.paths || []) {
    const norm = normalizeRelPath(p);
    if (!norm) continue;
    const abs = path.join(repoRoot, norm);
    if (fs.existsSync(abs) && isInsideRoot(abs, repoRoot)) {
      discovered.add(norm);
    }
  }

  if (config.autoDetectNodeModules !== false) {
    const maxDepth = Math.max(1, Math.min(8, Number(config.maxDepth) || 6));
    const walk = (dir, relPrefix, depth) => {
      if (depth > maxDepth) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const name = entry.name;
        const rel = relPrefix ? `${relPrefix}/${name}` : name;
        const full = path.join(dir, name);

        if (name === 'node_modules') {
          if (isInsideRoot(full, repoRoot) && isGitIgnored(repoRoot, rel)) {
            discovered.add(rel);
          }
          continue; // Always prune inside node_modules
        }

        if (depth === 0 && (name === '.venv' || name === 'venv')) {
          if (isInsideRoot(full, repoRoot) && isGitIgnored(repoRoot, rel)) {
            discovered.add(rel);
          }
          continue;
        }

        if (PRUNE_DIRS.has(name) || name.startsWith('.')) continue;
        if (entry.isDirectory()) {
          walk(full, rel, depth + 1);
        }
      }
    };
    walk(repoRoot, '', 0);
  }

  return [...discovered].sort();
}

function linkOrClonePath(srcAbs, dstAbs, mode) {
  if (mode === 'clone' && process.platform === 'darwin') {
    try {
      // APFS Copy-on-Write clone: near-zero physical disk overhead + isolated writable copy
      execFileSync('cp', ['-cR', srcAbs, dstAbs], { stdio: 'pipe' });
      return 'clone';
    } catch {
      // Fall back to symlink on non-APFS volumes
    }
  }
  fs.symlinkSync(srcAbs, dstAbs);
  return 'symlink';
}

/**
 * Links or clones shared dependency caches from `repoRoot` into a target `worktreePath`.
 * Safe to invoke repeatedly (idempotent; skips paths that already exist in target worktree).
 */
export function syncWorktreeDependencies({
  repoRoot,
  worktreePath,
  gitCommonDir = null,
  db = null,
  configOverride = null,
} = {}) {
  const config = loadDepSyncConfig({ repoRoot, db, override: configOverride });
  const baseResult = {
    mode: config.mode,
    repo_root: repoRoot || null,
    worktree_path: worktreePath || null,
    configured_paths: config.paths,
    discovered: [],
    linked: [],
    already_present: [],
    skipped_missing_parent: [],
    errors: [],
  };

  if (config.mode === 'off' || !repoRoot || !worktreePath) {
    return baseResult;
  }
  if (canonPath(repoRoot) === canonPath(worktreePath)) {
    return baseResult;
  }
  if (!fs.existsSync(repoRoot) || !fs.existsSync(worktreePath)) {
    return baseResult;
  }

  const candidates = discoverSharedDepPaths(repoRoot, config);
  baseResult.discovered = candidates;

  for (const rel of candidates) {
    const srcAbs = path.join(repoRoot, rel);
    const dstAbs = path.join(worktreePath, rel);
    const dstParent = path.dirname(dstAbs);

    if (!fs.existsSync(srcAbs) || !isInsideRoot(srcAbs, repoRoot)) {
      continue;
    }
    if (!fs.existsSync(dstParent)) {
      baseResult.skipped_missing_parent.push(rel);
      continue;
    }

    // Check lstat so broken symlinks are detected and repaired cleanly
    let dstExists = false;
    try {
      const lst = fs.lstatSync(dstAbs);
      if (lst.isSymbolicLink() && !fs.existsSync(dstAbs)) {
        fs.unlinkSync(dstAbs);
      } else {
        dstExists = true;
      }
    } catch {
      dstExists = false;
    }

    if (dstExists) {
      baseResult.already_present.push(rel);
      continue;
    }

    try {
      const actualMode = linkOrClonePath(srcAbs, dstAbs, config.mode);
      // Note: `.gitignore` rules with trailing slash (e.g. `node_modules/`) do NOT match symlinks in Git!
      // Always add a slashless rule to `<gitCommonDir>/info/exclude` for symlinks (or unignored paths)
      // so `git status` stays 100% clean without modifying tracked `.gitignore`.
      if (actualMode === 'symlink' || !isGitIgnored(repoRoot, rel)) {
        ensureGitExcludeEntry(gitCommonDir, rel);
      }
      baseResult.linked.push({ path: rel, target: srcAbs, mode: actualMode });
    } catch (err) {
      baseResult.errors.push({ path: rel, message: err?.message || String(err) });
    }
  }

  return baseResult;
}

/**
 * Inspects which shared dependency links currently exist in a worktree for injection
 * into `team_status` / `task_claim` context.
 */
export function describeWorktreeSharedDeps({ repoRoot, worktreePath, db = null } = {}) {
  const config = loadDepSyncConfig({ repoRoot, db });
  if (config.mode === 'off' || !repoRoot || !worktreePath) {
    return {
      mode: config.mode,
      repo_root: repoRoot || null,
      active_links: [],
      available_in_root: [],
      readonly_note: '',
    };
  }
  const available = discoverSharedDepPaths(repoRoot, config);
  const activeLinks = [];
  for (const rel of available) {
    const dstAbs = path.join(worktreePath, rel);
    try {
      const lst = fs.lstatSync(dstAbs);
      activeLinks.push({
        path: rel,
        kind: lst.isSymbolicLink() ? 'symlink' : 'directory',
        target: lst.isSymbolicLink() ? fs.readlinkSync(dstAbs) : dstAbs,
      });
    } catch {
      // not linked yet
    }
  }
  return {
    mode: config.mode,
    repo_root: repoRoot,
    active_links: activeLinks,
    available_in_root: available,
    readonly_note:
      config.mode === 'symlink' && config.readonlyHint && activeLinks.length > 0
        ? 'Shared dependency directories are symlinked read-only from repo_root; do NOT run destructive `npm install` inside symlinked node_modules (escalate new package additions to pm).'
        : '',
  };
}
