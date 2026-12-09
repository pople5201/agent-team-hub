import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Multi-project dynamic SQLite connection pool + unified driver adapter + atomic registry.
 *
 * Engineering invariants:
 * - NEVER call console.log (Stdio MCP zero-pollution rule). Use console.error only.
 * - NEVER use SQLite CURRENT_TIMESTAMP. Every timestamp is UTC ISO-8601 written by JS.
 * - Prefer Node built-in `node:sqlite` (DatabaseSync); fall back to `better-sqlite3` only
 *   when unavailable and NEVER inside an Electron renderer process.
 */

let cachedDriverFactory = null;
const pool = new Map();

export function utcNow(now) {
  if (now instanceof Date) return now.toISOString();
  if (typeof now === 'number') return new Date(now).toISOString();
  if (typeof now === 'string') {
    const parsed = Date.parse(now);
    if (Number.isNaN(parsed)) {
      throw new Error(`Invalid UTC timestamp override: ${now}`);
    }
    return new Date(parsed).toISOString();
  }
  return new Date().toISOString();
}

export function getTeamHubHome(env = process.env) {
  const configured = env && env.TEAM_HUB_HOME ? String(env.TEAM_HUB_HOME).trim() : '';
  if (configured) return path.resolve(configured);
  return path.join(os.homedir(), '.team-hub');
}

export function getRegistryPath(env = process.env) {
  return path.join(getTeamHubHome(env), 'registry.json');
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function canonicalizePath(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function slugify(name) {
  const cleaned = String(name || 'project')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return cleaned || 'project';
}

/**
 * Resolves Git worktree root, Git common dir, current branch, and deterministic project ID
 * purely through filesystem inspection so all sibling worktrees map to ONE shared SQLite DB.
 */
export function resolveProjectLocation(worktreePath) {
  if (!worktreePath || typeof worktreePath !== 'string') {
    throw new Error('worktree_path must be a non-empty string');
  }
  const canonicalInput = canonicalizePath(worktreePath);
  if (!fs.existsSync(canonicalInput)) {
    throw new Error(`worktree_path does not exist: ${worktreePath}`);
  }
  const stat = fs.statSync(canonicalInput);
  const startDir = stat.isDirectory() ? canonicalInput : path.dirname(canonicalInput);

  // Walk up looking for .git (file for linked worktree, dir for primary repo)
  let current = startDir;
  let gitMarkerPath = null;
  let worktreeRoot = null;
  while (true) {
    const candidate = path.join(current, '.git');
    if (fs.existsSync(candidate)) {
      gitMarkerPath = candidate;
      worktreeRoot = current;
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  let gitDir = null;
  let gitCommonDir = null;
  let repoRoot = startDir;
  let branch = null;

  if (gitMarkerPath && worktreeRoot) {
    const markerStat = fs.statSync(gitMarkerPath);
    if (markerStat.isDirectory()) {
      gitDir = canonicalizePath(gitMarkerPath);
      gitCommonDir = gitDir;
      repoRoot = canonicalizePath(worktreeRoot);
    } else if (markerStat.isFile()) {
      const content = fs.readFileSync(gitMarkerPath, 'utf8');
      const match = content.match(/^gitdir:\s*(.+)$/m);
      if (match) {
        const rawGitDir = match[1].trim();
        gitDir = canonicalizePath(path.resolve(worktreeRoot, rawGitDir));
        const commonDirFile = path.join(gitDir, 'commondir');
        if (fs.existsSync(commonDirFile)) {
          const relCommon = fs.readFileSync(commonDirFile, 'utf8').trim();
          gitCommonDir = canonicalizePath(path.resolve(gitDir, relCommon));
        } else {
          gitCommonDir = gitDir;
        }
        // Standard bare/non-bare repo root is parent of `.git`
        repoRoot =
          path.basename(gitCommonDir) === '.git'
            ? canonicalizePath(path.dirname(gitCommonDir))
            : gitCommonDir;
      } else {
        worktreeRoot = canonicalizePath(worktreeRoot);
        repoRoot = worktreeRoot;
        gitCommonDir = worktreeRoot;
      }
    }

    // Read HEAD branch directly without spawning a subprocess
    if (gitDir) {
      const headFile = path.join(gitDir, 'HEAD');
      if (fs.existsSync(headFile)) {
        const headText = fs.readFileSync(headFile, 'utf8').trim();
        if (headText.startsWith('ref:')) {
          const ref = headText.slice(4).trim();
          branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
        } else if (/^[0-9a-f]{7,40}$/i.test(headText)) {
          branch = `detached:${headText.slice(0, 8)}`;
        }
      }
    }
  } else {
    worktreeRoot = startDir;
    repoRoot = startDir;
    gitCommonDir = startDir;
  }

  const identitySeed = gitCommonDir || repoRoot;
  const hash = crypto.createHash('sha256').update(identitySeed).digest('hex').slice(0, 10);
  const projectName = path.basename(repoRoot) || 'project';
  const projectId = `${slugify(projectName)}-${hash}`;

  return {
    projectId,
    name: projectName,
    repoRoot,
    gitCommonDir,
    worktreeRoot: canonicalizePath(worktreeRoot || startDir),
    canonicalInput,
    branch,
  };
}

/**
 * Loads the SQLite driver once:
 * 1) Built-in `node:sqlite` (DatabaseSync) — zero native ABI crash risk.
 * 2) Optional fallback to `better-sqlite3` ONLY outside Electron renderer processes.
 */
export async function loadSqliteDriver() {
  if (cachedDriverFactory) return cachedDriverFactory;

  try {
    const mod = await import('node:sqlite');
    if (mod && typeof mod.DatabaseSync === 'function') {
      cachedDriverFactory = {
        name: 'node:sqlite',
        open(dbPath) {
          const raw = new mod.DatabaseSync(dbPath);
          return wrapDatabase(raw, 'node:sqlite');
        },
      };
      return cachedDriverFactory;
    }
  } catch (err) {
    console.error('[team-hub] node:sqlite unavailable, checking fallback:', err.message);
  }

  // Hard guard: never load native C++ addons in Electron renderer
  if (process.versions && process.versions.electron && process.type === 'renderer') {
    throw new Error(
      'SQLite driver unavailable: node:sqlite missing and native better-sqlite3 is forbidden in Electron renderer.'
    );
  }

  try {
    const fallback = await import('better-sqlite3');
    const BetterSqlite3 = fallback.default || fallback;
    cachedDriverFactory = {
      name: 'better-sqlite3',
      open(dbPath) {
        const raw = new BetterSqlite3(dbPath);
        return wrapDatabase(raw, 'better-sqlite3');
      },
    };
    return cachedDriverFactory;
  } catch (err) {
    throw new Error(
      `No SQLite driver available. Upgrade to Node >= 22.5 (for node:sqlite) or install better-sqlite3. Cause: ${err.message}`
    );
  }
}

function wrapDatabase(raw, driverName) {
  return {
    driver: driverName,
    raw,
    exec(sql) {
      return raw.exec(sql);
    },
    prepare(sql) {
      const stmt = raw.prepare(sql);
      return {
        get(...params) {
          const row = stmt.get(...params);
          return row === undefined ? null : { ...row };
        },
        all(...params) {
          return stmt.all(...params).map((row) => ({ ...row }));
        },
        run(...params) {
          const res = stmt.run(...params);
          return {
            changes: Number(res?.changes ?? 0),
            lastInsertRowid: res?.lastInsertRowid ?? null,
          };
        },
      };
    },
    close() {
      return raw.close();
    },
  };
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS epics (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  arch_spec TEXT NOT NULL,
  acceptance_criteria TEXT NOT NULL DEFAULT '[]',
  base_branch TEXT NOT NULL DEFAULT 'main',
  integration_branch TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('OPEN','IN_PROGRESS','READY_FOR_LEAD','APPROVED','REJECTED','ARCHIVED')),
  created_by TEXT NOT NULL,
  lead_review_note TEXT,
  final_commit_sha TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  epic_id TEXT REFERENCES epics(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  decision_type TEXT NOT NULL CHECK(decision_type IN ('ARCHITECTURE','VETO','ARBITRATION','CONVENTION')),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE','SUPERSEDED')),
  rationale TEXT NOT NULL,
  forbidden_pattern TEXT,
  superseded_reason TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  epic_id TEXT NOT NULL REFERENCES epics(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  assignee_role TEXT NOT NULL CHECK(length(assignee_role) BETWEEN 2 AND 32 AND assignee_role NOT IN ('lead','pm','human','system','all')),
  priority INTEGER NOT NULL DEFAULT 2 CHECK(priority BETWEEN 0 AND 3),
  status TEXT NOT NULL CHECK(status IN ('PENDING','IN_PROGRESS','IN_REVIEW','CHANGES_REQUESTED','APPROVED','MERGED','NEEDS_LEAD','CANCELLED')),
  auto_dispatch INTEGER NOT NULL DEFAULT 1 CHECK(auto_dispatch IN (0, 1)),
  requires_screenshot INTEGER NOT NULL DEFAULT 0 CHECK(requires_screenshot IN (0, 1)),
  file_scope TEXT NOT NULL DEFAULT '[]',
  acceptance_criteria TEXT NOT NULL DEFAULT '',
  branch_name TEXT,
  commit_sha TEXT,
  merge_commit_sha TEXT,
  submission_summary TEXT,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  review_notes TEXT,
  cross_review_by TEXT,
  cross_review_verdict TEXT CHECK(cross_review_verdict IS NULL OR cross_review_verdict IN ('LGTM','CONCERNS','BLOCK')),
  cross_review_notes TEXT,
  claimed_by TEXT,
  lease_token TEXT,
  lease_expires_at TEXT,
  heartbeat_at TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK(retry_count >= 0),
  max_retries INTEGER NOT NULL DEFAULT 3 CHECK(max_retries >= 1),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
  escalation_reason TEXT,
  lead_ruling TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (NOT (assignee_role = 'agy_seo' AND auto_dispatch = 1))
);

CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, depends_on_task_id),
  CHECK (task_id != depends_on_task_id)
);

CREATE TABLE IF NOT EXISTS task_claim_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(length(role) BETWEEN 2 AND 32 AND role NOT IN ('lead','pm','human','system','all')),
  worktree_path TEXT NOT NULL,
  lease_token TEXT NOT NULL,
  claimed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  epic_id TEXT NOT NULL,
  author_role TEXT NOT NULL,
  author_source TEXT NOT NULL,
  body TEXT NOT NULL,
  task_version INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS member_profiles (
  role TEXT PRIMARY KEY CHECK(length(role) BETWEEN 2 AND 32 AND role NOT IN ('human','system','all')),
  tier TEXT NOT NULL DEFAULT 'worker' CHECK(tier IN ('lead','pm','worker')),
  label TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  manual_only INTEGER NOT NULL DEFAULT 0 CHECK(manual_only IN (0, 1)),
  requires_screenshot INTEGER NOT NULL DEFAULT 0 CHECK(requires_screenshot IN (0, 1)),
  preferred_agent TEXT NOT NULL DEFAULT 'antigravity',
  preferred_model TEXT NOT NULL DEFAULT '',
  preferred_effort TEXT NOT NULL DEFAULT '',
  preferred_surface TEXT NOT NULL DEFAULT 'chat' CHECK(preferred_surface IN ('chat','terminal')),
  worktree_path TEXT,
  orca_workspace_id TEXT,
  orca_chat_session_id TEXT,
  orca_chat_last_used_at TEXT,
  session_bound_agent TEXT NOT NULL DEFAULT '',
  session_bound_model TEXT NOT NULL DEFAULT '',
  session_bound_effort TEXT NOT NULL DEFAULT '',
  session_bound_mcp_mtime INTEGER NOT NULL DEFAULT 0,
  chat_channel TEXT NOT NULL DEFAULT 'orca' CHECK(chat_channel IN ('orca','web_ego')),
  web_chat_url TEXT NOT NULL DEFAULT '',
  context_threshold_k INTEGER,
  last_compact_at TEXT,
  last_compact_tokens INTEGER,
  compact_breaker_tripped INTEGER NOT NULL DEFAULT 0 CHECK(compact_breaker_tripped IN (0, 1)),
  notes TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_role TEXT NOT NULL CHECK(length(target_role) BETWEEN 2 AND 32 AND target_role NOT IN ('human','system','all')),
  trigger_event_id INTEGER,
  dedup_key TEXT,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  urgent INTEGER NOT NULL DEFAULT 0 CHECK(urgent IN (0, 1)),
  rotate_requested INTEGER NOT NULL DEFAULT 0 CHECK(rotate_requested IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'QUEUED' CHECK(status IN ('QUEUED','DELIVERED','CANCELLED')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  delivered_at TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  epic_id TEXT,
  task_id TEXT,
  actor_role TEXT NOT NULL,
  actor_source TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS human_decisions (
  id TEXT PRIMARY KEY,
  epic_id TEXT,
  role TEXT NOT NULL CHECK(length(role) BETWEEN 2 AND 32 AND role NOT IN ('human','system','all')),
  source TEXT NOT NULL DEFAULT 'auto_chat_detect' CHECK(source IN ('mcp_explicit','auto_chat_detect')),
  session_id TEXT,
  source_key TEXT UNIQUE,
  question TEXT NOT NULL,
  options_json TEXT NOT NULL DEFAULT '[]',
  context TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','ANSWERED','DISMISSED')),
  chosen_option TEXT,
  reply_text TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS heartbeats (
  role TEXT PRIMARY KEY CHECK(length(role) BETWEEN 2 AND 32 AND role NOT IN ('human','system','all')),
  worktree_path TEXT NOT NULL,
  branch TEXT,
  current_task_id TEXT,
  execution_mode TEXT NOT NULL DEFAULT 'interactive',
  status TEXT NOT NULL DEFAULT 'idle',
  last_seen_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_epic_status ON tasks(epic_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_assignee_status ON tasks(assignee_role, status);
CREATE INDEX IF NOT EXISTS idx_tasks_lease ON tasks(status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_deps_depends_on ON task_dependencies(depends_on_task_id);
CREATE INDEX IF NOT EXISTS idx_claim_history_task ON task_claim_history(task_id, role);
CREATE INDEX IF NOT EXISTS idx_task_comments_task ON task_comments(task_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_decisions_status ON decisions(status, epic_id);
CREATE INDEX IF NOT EXISTS idx_pending_deliveries_role_status ON pending_deliveries(target_role, status, id ASC);
CREATE INDEX IF NOT EXISTS idx_human_decisions_status ON human_decisions(status, created_at DESC);
`;

const V3_TABLE_DDL = {
  tasks: `CREATE TABLE tasks__v3_mig (
    id TEXT PRIMARY KEY,
    epic_id TEXT NOT NULL REFERENCES epics(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    assignee_role TEXT NOT NULL CHECK(length(assignee_role) BETWEEN 2 AND 32 AND assignee_role NOT IN ('lead','pm','human','system','all')),
    priority INTEGER NOT NULL DEFAULT 2 CHECK(priority BETWEEN 0 AND 3),
    status TEXT NOT NULL CHECK(status IN ('PENDING','IN_PROGRESS','IN_REVIEW','CHANGES_REQUESTED','APPROVED','MERGED','NEEDS_LEAD','CANCELLED')),
    auto_dispatch INTEGER NOT NULL DEFAULT 1 CHECK(auto_dispatch IN (0, 1)),
    requires_screenshot INTEGER NOT NULL DEFAULT 0 CHECK(requires_screenshot IN (0, 1)),
    file_scope TEXT NOT NULL DEFAULT '[]',
    acceptance_criteria TEXT NOT NULL DEFAULT '',
    branch_name TEXT,
    commit_sha TEXT,
    merge_commit_sha TEXT,
    submission_summary TEXT,
    evidence_json TEXT NOT NULL DEFAULT '{}',
    review_notes TEXT,
    cross_review_by TEXT,
    cross_review_verdict TEXT CHECK(cross_review_verdict IS NULL OR cross_review_verdict IN ('LGTM','CONCERNS','BLOCK')),
    cross_review_notes TEXT,
    claimed_by TEXT,
    lease_token TEXT,
    lease_expires_at TEXT,
    heartbeat_at TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0 CHECK(retry_count >= 0),
    max_retries INTEGER NOT NULL DEFAULT 3 CHECK(max_retries >= 1),
    version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
    escalation_reason TEXT,
    lead_ruling TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (NOT (assignee_role = 'agy_seo' AND auto_dispatch = 1))
  );`,
  task_claim_history: `CREATE TABLE task_claim_history__v3_mig (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK(length(role) BETWEEN 2 AND 32 AND role NOT IN ('lead','pm','human','system','all')),
    worktree_path TEXT NOT NULL,
    lease_token TEXT NOT NULL,
    claimed_at TEXT NOT NULL
  );`,
  member_profiles: `CREATE TABLE member_profiles__v3_mig (
    role TEXT PRIMARY KEY CHECK(length(role) BETWEEN 2 AND 32 AND role NOT IN ('human','system','all')),
    tier TEXT NOT NULL DEFAULT 'worker' CHECK(tier IN ('lead','pm','worker')),
    label TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
    manual_only INTEGER NOT NULL DEFAULT 0 CHECK(manual_only IN (0, 1)),
    requires_screenshot INTEGER NOT NULL DEFAULT 0 CHECK(requires_screenshot IN (0, 1)),
    preferred_agent TEXT NOT NULL DEFAULT 'antigravity',
    preferred_model TEXT NOT NULL DEFAULT '',
    preferred_effort TEXT NOT NULL DEFAULT '',
    preferred_surface TEXT NOT NULL DEFAULT 'chat' CHECK(preferred_surface IN ('chat','terminal')),
    worktree_path TEXT,
    orca_workspace_id TEXT,
    orca_chat_session_id TEXT,
    orca_chat_last_used_at TEXT,
    session_bound_agent TEXT NOT NULL DEFAULT '',
    session_bound_model TEXT NOT NULL DEFAULT '',
    session_bound_effort TEXT NOT NULL DEFAULT '',
    session_bound_mcp_mtime INTEGER NOT NULL DEFAULT 0,
    chat_channel TEXT NOT NULL DEFAULT 'orca' CHECK(chat_channel IN ('orca','web_ego')),
    web_chat_url TEXT NOT NULL DEFAULT '',
    context_threshold_k INTEGER,
    last_compact_at TEXT,
    last_compact_tokens INTEGER,
    compact_breaker_tripped INTEGER NOT NULL DEFAULT 0 CHECK(compact_breaker_tripped IN (0, 1)),
    notes TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );`,
  heartbeats: `CREATE TABLE heartbeats__v3_mig (
    role TEXT PRIMARY KEY CHECK(length(role) BETWEEN 2 AND 32 AND role NOT IN ('human','system','all')),
    worktree_path TEXT NOT NULL,
    branch TEXT,
    current_task_id TEXT,
    execution_mode TEXT NOT NULL DEFAULT 'interactive',
    status TEXT NOT NULL DEFAULT 'idle',
    last_seen_at TEXT NOT NULL
  );`,
};

/**
 * Rebuilds legacy v1/v2 SQLite tables that had hardcoded `CHECK(role IN ('lead','pm','claude_ui',...))`
 * constraints into v3 dynamic-role tables while preserving all existing rows.
 */
function migrateLegacyRoleCheckConstraints(db) {
  const rows = db
    .prepare(
      `SELECT name, sql FROM sqlite_master
       WHERE type = 'table' AND name IN ('tasks', 'task_claim_history', 'member_profiles', 'heartbeats')`
    )
    .all();

  const legacyTables = rows.filter((r) => typeof r.sql === 'string' && r.sql.includes("'claude_ui'"));
  if (legacyTables.length === 0) return;

  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    runImmediateTransaction(db, (tx) => {
      for (const tbl of legacyTables) {
        const name = tbl.name;
        const ddl = V3_TABLE_DDL[name];
        if (!ddl) continue;
        const tmpName = `${name}__v3_mig`;
        tx.exec(`DROP TABLE IF EXISTS ${tmpName};`);
        tx.exec(ddl);

        const oldCols = tx.prepare(`PRAGMA table_info(${name})`).all().map((c) => c.name);
        const newCols = new Set(tx.prepare(`PRAGMA table_info(${tmpName})`).all().map((c) => c.name));
        const shared = oldCols.filter((c) => newCols.has(c));
        if (shared.length > 0) {
          const colList = shared.map((c) => `"${c}"`).join(', ');
          tx.exec(`INSERT INTO ${tmpName} (${colList}) SELECT ${colList} FROM ${name};`);
        }
        tx.exec(`DROP TABLE ${name};`);
        tx.exec(`ALTER TABLE ${tmpName} RENAME TO ${name};`);
      }
      tx.exec(`
        CREATE INDEX IF NOT EXISTS idx_tasks_epic_status ON tasks(epic_id, status);
        CREATE INDEX IF NOT EXISTS idx_tasks_assignee_status ON tasks(assignee_role, status);
        CREATE INDEX IF NOT EXISTS idx_tasks_lease ON tasks(status, lease_expires_at);
        CREATE INDEX IF NOT EXISTS idx_claim_history_task ON task_claim_history(task_id, role);
      `);
    });
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

function initializeDatabase(db, projectMeta, nowIso) {
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA temp_store = MEMORY;');
  db.exec(SCHEMA_SQL);

  // Idempotent column migrations for older DBs
  const taskCols = db.prepare('PRAGMA table_info(tasks)').all();
  if (!taskCols.some((c) => c.name === 'version')) {
    db.exec('ALTER TABLE tasks ADD COLUMN version INTEGER NOT NULL DEFAULT 1;');
  }
  const memberCols = db.prepare('PRAGMA table_info(member_profiles)').all();
  const memberAdditions = [
    ['tier', "TEXT NOT NULL DEFAULT 'worker'"],
    ['label', "TEXT NOT NULL DEFAULT ''"],
    ['description', "TEXT NOT NULL DEFAULT ''"],
    ['manual_only', 'INTEGER NOT NULL DEFAULT 0'],
    ['requires_screenshot', 'INTEGER NOT NULL DEFAULT 0'],
    ['preferred_model', "TEXT NOT NULL DEFAULT ''"],
    ['preferred_effort', "TEXT NOT NULL DEFAULT ''"],
    ['preferred_surface', "TEXT NOT NULL DEFAULT 'chat'"],
    ['orca_chat_session_id', 'TEXT'],
    ['orca_chat_last_used_at', 'TEXT'],
    ['session_bound_agent', "TEXT NOT NULL DEFAULT ''"],
    ['session_bound_model', "TEXT NOT NULL DEFAULT ''"],
    ['session_bound_effort', "TEXT NOT NULL DEFAULT ''"],
    ['session_bound_mcp_mtime', 'INTEGER NOT NULL DEFAULT 0'],
    ['chat_channel', "TEXT NOT NULL DEFAULT 'orca'"],
    ['web_chat_url', "TEXT NOT NULL DEFAULT ''"],
    ['context_threshold_k', 'INTEGER'],
    ['last_compact_at', 'TEXT'],
    ['last_compact_tokens', 'INTEGER'],
    ['compact_breaker_tripped', 'INTEGER NOT NULL DEFAULT 0'],
  ];
  for (const [col, def] of memberAdditions) {
    if (!memberCols.some((c) => c.name === col)) {
      db.exec(`ALTER TABLE member_profiles ADD COLUMN ${col} ${def};`);
    }
  }

  // Rebuild legacy v1/v2 tables that still carry hardcoded role IN ('claude_ui',...) CHECK constraints
  migrateLegacyRoleCheckConstraints(db);

  const upsertMeta = db.prepare(
    `INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  );
  upsertMeta.run('schema_version', '4', nowIso);
  if (projectMeta?.projectId) upsertMeta.run('project_id', projectMeta.projectId, nowIso);
  if (projectMeta?.name) upsertMeta.run('project_name', projectMeta.name, nowIso);
  if (projectMeta?.repoRoot) upsertMeta.run('repo_root', projectMeta.repoRoot, nowIso);
}

/**
 * Atomic read-merge-write of `<TEAM_HUB_HOME>/registry.json`.
 * Uses temp file + fs.renameSync so concurrent readers never observe partial JSON.
 */
export function readRegistry(env = process.env) {
  const regPath = getRegistryPath(env);
  if (!fs.existsSync(regPath)) {
    return { version: 1, updated_at: null, projects: {} };
  }
  try {
    const raw = fs.readFileSync(regPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.projects !== 'object') {
      return { version: 1, updated_at: null, projects: {} };
    }
    return parsed;
  } catch (err) {
    console.error('[team-hub] Failed to parse registry.json, returning empty:', err.message);
    return { version: 1, updated_at: null, projects: {} };
  }
}

function writeRegistryAtomic(registryPath, data) {
  ensureDir(path.dirname(registryPath));
  const tmpPath = `${registryPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.writeFileSync(fd, payload, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, registryPath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function registerProjectAtomically(projectEntry, { role, worktreeRoot, env = process.env, now } = {}) {
  const regPath = getRegistryPath(env);
  const lockPath = `${regPath}.lock`;
  ensureDir(path.dirname(regPath));
  const nowIso = utcNow(now);

  // Short-lived exclusive lock file to prevent read-modify-write lost updates across processes
  let lockAcquired = false;
  const maxAttempts = 20;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, `${process.pid}:${nowIso}\n`, 'utf8');
      fs.closeSync(fd);
      lockAcquired = true;
      break;
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        // Reclaim stale lock older than 5 seconds
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > 5000) {
            fs.unlinkSync(lockPath);
            continue;
          }
        } catch {
          continue;
        }
        const sab = new SharedArrayBuffer(4);
        Atomics.wait(new Int32Array(sab), 0, 0, 15 + i * 5);
        continue;
      }
      throw err;
    }
  }

  try {
    const reg = readRegistry(env);
    const existing = reg.projects[projectEntry.projectId] || {};
    const worktrees = { ...(existing.worktrees || {}) };
    if (role && worktreeRoot) {
      worktrees[role] = worktreeRoot;
    }
    reg.version = 1;
    reg.updated_at = nowIso;
    reg.projects[projectEntry.projectId] = {
      project_id: projectEntry.projectId,
      name: projectEntry.name || existing.name || projectEntry.projectId,
      repo_root: projectEntry.repoRoot || existing.repo_root || '',
      git_common_dir: projectEntry.gitCommonDir || existing.git_common_dir || '',
      db_path: projectEntry.dbPath || existing.db_path || '',
      worktrees,
      created_at: existing.created_at || nowIso,
      updated_at: nowIso,
    };
    writeRegistryAtomic(regPath, reg);
    return reg.projects[projectEntry.projectId];
  } finally {
    if (lockAcquired) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore unlock race
      }
    }
  }
}

export function listRegisteredProjects(env = process.env) {
  const reg = readRegistry(env);
  return Object.values(reg.projects || {}).sort((a, b) =>
    String(b.updated_at || '').localeCompare(String(a.updated_at || ''))
  );
}

function withRegistryLock(env, fn) {
  const regPath = getRegistryPath(env);
  const lockPath = `${regPath}.lock`;
  ensureDir(path.dirname(regPath));
  const nowIso = utcNow();

  let lockAcquired = false;
  for (let i = 0; i < 20; i++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, `${process.pid}:${nowIso}\n`, 'utf8');
      fs.closeSync(fd);
      lockAcquired = true;
      break;
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > 5000) {
            fs.unlinkSync(lockPath);
            continue;
          }
        } catch {
          continue;
        }
        const sab = new SharedArrayBuffer(4);
        Atomics.wait(new Int32Array(sab), 0, 0, 15 + i * 5);
        continue;
      }
      throw err;
    }
  }

  try {
    return fn(regPath);
  } finally {
    if (lockAcquired) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore unlock race
      }
    }
  }
}

export function unregisterProjectRoleAtomically(projectId, role, { env = process.env, now } = {}) {
  const nowIso = utcNow(now);
  return withRegistryLock(env, (regPath) => {
    const reg = readRegistry(env);
    const project = reg.projects?.[projectId];
    if (!project) return null;
    if (project.worktrees && Object.prototype.hasOwnProperty.call(project.worktrees, role)) {
      delete project.worktrees[role];
      project.updated_at = nowIso;
      reg.updated_at = nowIso;
      writeRegistryAtomic(regPath, reg);
    }
    return project;
  });
}

export function unregisterProjectAtomically(
  projectId,
  { deleteDb = true, env = process.env, now } = {}
) {
  closeProjectDb(projectId, env);
  const nowIso = utcNow(now);
  const removed = withRegistryLock(env, (regPath) => {
    const reg = readRegistry(env);
    const existing = reg.projects?.[projectId] || null;
    if (existing) {
      delete reg.projects[projectId];
      reg.updated_at = nowIso;
      writeRegistryAtomic(regPath, reg);
    }
    return existing;
  });

  if (deleteDb) {
    const homeDir = getTeamHubHome(env);
    const projectDir = path.join(homeDir, 'projects', projectId);
    try {
      if (fs.existsSync(projectDir)) {
        fs.rmSync(projectDir, { recursive: true, force: true });
      }
    } catch (err) {
      console.error('[team-hub] Failed to delete project DB dir:', err.message);
    }
  }

  return removed;
}

/**
 * Executes a synchronous callback inside `BEGIN IMMEDIATE ... COMMIT` with guaranteed
 * `ROLLBACK` on any thrown error and bounded retry on `SQLITE_BUSY`.
 */
export function runImmediateTransaction(db, fn, { maxRetries = 10, baseDelayMs = 20 } = {}) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let begun = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      begun = true;
      const result = fn(db);
      db.exec('COMMIT');
      return result;
    } catch (err) {
      if (begun) {
        try {
          db.exec('ROLLBACK');
        } catch (rollbackErr) {
          console.error('[team-hub] ROLLBACK failed:', rollbackErr.message);
        }
      }
      const message = String(err?.message || '');
      const isBusy =
        err?.code === 'SQLITE_BUSY' ||
        err?.errcode === 5 ||
        /database is locked|SQLITE_BUSY|cannot start a transaction/i.test(message);
      if (isBusy && attempt < maxRetries) {
        const sab = new SharedArrayBuffer(4);
        Atomics.wait(new Int32Array(sab), 0, 0, baseDelayMs * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  throw new Error('Transaction failed after maximum SQLITE_BUSY retries');
}

function getPoolKey(homeDir, projectId) {
  return `${homeDir}::${projectId}`;
}

export async function getProjectDbForWorktree(worktreePath, { role, env = process.env, now } = {}) {
  const loc = resolveProjectLocation(worktreePath);
  const homeDir = getTeamHubHome(env);
  const dbPath = path.join(homeDir, 'projects', loc.projectId, 'team-hub.db');
  const poolKey = getPoolKey(homeDir, loc.projectId);
  const nowIso = utcNow(now);

  let entry = pool.get(poolKey);
  if (!entry || !fs.existsSync(dbPath)) {
    if (entry) {
      try {
        entry.db.close();
      } catch {
        // ignore stale close
      }
      pool.delete(poolKey);
    }
    ensureDir(path.dirname(dbPath));
    const driver = await loadSqliteDriver();
    const db = driver.open(dbPath);
    initializeDatabase(db, loc, nowIso);
    entry = {
      db,
      dbPath,
      projectId: loc.projectId,
      location: loc,
      openedAt: nowIso,
      lastUsedAt: nowIso,
    };
    pool.set(poolKey, entry);
  } else {
    entry.lastUsedAt = nowIso;
    entry.location = loc;
  }

  registerProjectAtomically(
    {
      projectId: loc.projectId,
      name: loc.name,
      repoRoot: loc.repoRoot,
      gitCommonDir: loc.gitCommonDir,
      dbPath,
    },
    { role, worktreeRoot: loc.worktreeRoot, env, now: nowIso }
  );

  return entry;
}

export async function getProjectDbById(projectId, { env = process.env, now } = {}) {
  const homeDir = getTeamHubHome(env);
  const poolKey = getPoolKey(homeDir, projectId);
  const reg = readRegistry(env);
  const project = reg.projects?.[projectId];
  const dbPath = project?.db_path || path.join(homeDir, 'projects', projectId, 'team-hub.db');

  if (!fs.existsSync(dbPath)) {
    return null;
  }

  const nowIso = utcNow(now);
  let entry = pool.get(poolKey);
  if (!entry) {
    const driver = await loadSqliteDriver();
    const db = driver.open(dbPath);
    initializeDatabase(
      db,
      {
        projectId,
        name: project?.name || projectId,
        repoRoot: project?.repo_root || '',
      },
      nowIso
    );
    entry = {
      db,
      dbPath,
      projectId,
      location: {
        projectId,
        name: project?.name || projectId,
        repoRoot: project?.repo_root || '',
        gitCommonDir: project?.git_common_dir || '',
        worktreeRoot: project?.repo_root || '',
        branch: null,
      },
      openedAt: nowIso,
      lastUsedAt: nowIso,
    };
    pool.set(poolKey, entry);
  } else {
    entry.lastUsedAt = nowIso;
  }
  return entry;
}

export function closeProjectDb(projectId, env = process.env) {
  const homeDir = getTeamHubHome(env);
  const poolKey = getPoolKey(homeDir, projectId);
  const entry = pool.get(poolKey);
  if (entry) {
    try {
      entry.db.close();
    } catch (err) {
      console.error('[team-hub] Failed to close DB:', err.message);
    }
    pool.delete(poolKey);
  }
}

export function closeAllDbs() {
  for (const [key, entry] of pool.entries()) {
    try {
      entry.db.close();
    } catch (err) {
      console.error('[team-hub] Failed to close pooled DB:', err.message);
    }
    pool.delete(key);
  }
}

export function getPoolSize() {
  return pool.size;
}
