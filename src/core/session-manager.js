import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deleteAntigravityConversationViaCli } from './catalog.js';
import { getOrcaAgentSessionDbPath } from './context-monitor.js';
import { getProjectDbById, listRegisteredProjects, readRegistry } from './db.js';

/**
 * Universal Orca Session Manager & Safe Disk Cleaner (Antigravity + Claude Code + Codex).
 *
 * Engineering invariants:
 * - ZERO `console.log` calls (Stdio MCP zero-pollution rule).
 * - Strictly READ-ONLY access to Orca's `agent-session-domain.db` (NEVER mutates Orca's internal SQLite DB!).
 * - Permanent deletion ONLY targets closed (`tab_open === false`), non-primary sessions,
 *   and enforces strict realpath containment inside:
 *     1) Antigravity: official `agy conversations clean --yes <nativeId>`
 *     2) Claude Code: `<claudeHome>/projects/<slug>/<nativeId>.jsonl` (+ optional `<nativeId>/` companion dir)
 *     3) Codex: `<codexHome>/sessions/<YYYY>/<MM>/<DD>/rollout-...-<nativeId>.jsonl`
 */

const SAFE_NATIVE_ID_RE = /^[a-f0-9-]{8,64}$/i;
const SUPPORTED_CLEAN_PROVIDERS = new Set(['antigravity', 'claude', 'codex']);

function canonSafe(p) {
  if (!p) return '';
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function parseJsonSafe(raw, fallback = null) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function isStrictlyInsideDir(rootDir, targetPath) {
  const realRoot = canonSafe(rootDir);
  const realTarget = canonSafe(targetPath);
  if (!realRoot || !realTarget) return false;
  if (realTarget === realRoot) return false;
  const rel = path.relative(realRoot, realTarget);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function computePathSizeBytes(targetPath) {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) return 0;
    if (st.isFile()) return st.size;
    if (!st.isDirectory()) return 0;
    let total = 0;
    const stack = [targetPath];
    while (stack.length > 0) {
      const dir = stack.pop();
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isSymbolicLink()) continue;
        if (e.isDirectory()) {
          stack.push(full);
        } else if (e.isFile()) {
          try {
            total += fs.statSync(full).size;
          } catch {
            // ignore vanishing temp file
          }
        }
      }
    }
    return total;
  } catch {
    return 0;
  }
}

export function getClaudeProjectsDir(env = process.env) {
  const claudeHome =
    (env?.CLAUDE_CONFIG_DIR && String(env.CLAUDE_CONFIG_DIR).trim()) ||
    path.join(os.homedir(), '.claude');
  return path.join(claudeHome, 'projects');
}

export function getCodexSessionsDir(env = process.env) {
  const codexHome =
    (env?.CODEX_HOME && String(env.CODEX_HOME).trim()) ||
    path.join(os.homedir(), '.codex');
  return path.join(codexHome, 'sessions');
}

export function getAntigravityCliDir({ accountHome = null, env = process.env } = {}) {
  const geminiHome =
    (accountHome && String(accountHome).trim()) ||
    (env?.GEMINI_HOME && String(env.GEMINI_HOME).trim()) ||
    path.join(os.homedir(), '.gemini');
  return path.join(geminiHome, 'antigravity-cli');
}

export function getAntigravityBrainDir({ accountHome = null, env = process.env } = {}) {
  return path.join(getAntigravityCliDir({ accountHome, env }), 'brain');
}

/**
 * Builds fast lookup indexes for Claude & Codex session files on disk in one pass.
 */
function indexProviderSessionFiles(env = process.env) {
  const claudeByNativeId = new Map();
  const codexByNativeId = new Map();

  // Index ~/.claude/projects/*/<uuid>.jsonl (+ companion <uuid>/ subagent folder if present)
  const claudeRoot = getClaudeProjectsDir(env);
  if (fs.existsSync(claudeRoot)) {
    try {
      for (const projEntry of fs.readdirSync(claudeRoot, { withFileTypes: true })) {
        if (!projEntry.isDirectory()) continue;
        const projDir = path.join(claudeRoot, projEntry.name);
        let files = [];
        try {
          files = fs.readdirSync(projDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const f of files) {
          if (f.isFile() && f.name.endsWith('.jsonl')) {
            const baseId = f.name.slice(0, -'.jsonl'.length);
            if (!SAFE_NATIVE_ID_RE.test(baseId)) continue;
            const fullPath = path.join(projDir, f.name);
            const list = claudeByNativeId.get(baseId) || [];
            list.push(fullPath);
            // Companion subagent/artifact folder with identical UUID name, if present
            const companionDir = path.join(projDir, baseId);
            if (fs.existsSync(companionDir)) {
              try {
                if (fs.statSync(companionDir).isDirectory()) list.push(companionDir);
              } catch {
                // ignore
              }
            }
            claudeByNativeId.set(baseId, list);
          }
        }
      }
    } catch {
      // ignore unreadable directory
    }
  }

  // Index ~/.codex/sessions/YYYY/MM/DD/rollout-...-<uuid>.jsonl
  const codexRoot = getCodexSessionsDir(env);
  if (fs.existsSync(codexRoot)) {
    const stack = [codexRoot];
    while (stack.length > 0) {
      const dir = stack.pop();
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isSymbolicLink()) continue;
        if (e.isDirectory()) {
          stack.push(full);
        } else if (e.isFile() && e.name.endsWith('.jsonl')) {
          const match = e.name.match(
            /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i
          );
          if (!match) continue;
          const nativeId = match[1].toLowerCase();
          const list = codexByNativeId.get(nativeId) || [];
          list.push(full);
          codexByNativeId.set(nativeId, list);
        }
      }
    }
  }

  return { claudeByNativeId, codexByNativeId };
}

/**
 * Resolves exact backing disk path(s) and byte size for a single Orca session record.
 */
export function resolveSessionDiskBacking(
  { provider, nativeId, accountHome = null },
  { fileIndex = null, env = process.env } = {}
) {
  const normProvider = String(provider || '').trim().toLowerCase();
  const cleanNative = String(nativeId || '').trim();
  if (!cleanNative || !SAFE_NATIVE_ID_RE.test(cleanNative)) {
    return { exists: false, bytes: 0, paths: [] };
  }

  if (normProvider === 'antigravity') {
    const agyRoot = getAntigravityCliDir({ accountHome, env });
    const convDbPath = path.join(agyRoot, 'conversations', `${cleanNative}.db`);
    const convPbPath = path.join(agyRoot, 'conversations', `${cleanNative}.pb`);
    const candidates = [
      path.join(agyRoot, 'brain', cleanNative),
      convDbPath,
      path.join(agyRoot, 'conversations', `${cleanNative}.db-wal`),
      path.join(agyRoot, 'conversations', `${cleanNative}.db-shm`),
      convPbPath,
      path.join(agyRoot, 'annotations', `${cleanNative}.pbtxt`),
    ];
    const paths = candidates.filter((p) => fs.existsSync(p) && isStrictlyInsideDir(agyRoot, p));
    if (paths.length === 0) {
      return { exists: false, bytes: 0, paths: [], has_cli_db: false };
    }
    const bytes = paths.reduce((sum, p) => sum + computePathSizeBytes(p), 0);
    return {
      exists: true,
      bytes,
      paths,
      has_cli_db: fs.existsSync(convDbPath) || fs.existsSync(convPbPath),
    };
  }

  const idx = fileIndex || indexProviderSessionFiles(env);

  if (normProvider === 'claude') {
    const paths = (idx.claudeByNativeId.get(cleanNative) || []).filter((p) => fs.existsSync(p));
    if (paths.length === 0) return { exists: false, bytes: 0, paths: [] };
    const bytes = paths.reduce((sum, p) => sum + computePathSizeBytes(p), 0);
    return { exists: true, bytes, paths };
  }

  if (normProvider === 'codex') {
    const paths = (idx.codexByNativeId.get(cleanNative.toLowerCase()) || []).filter((p) =>
      fs.existsSync(p)
    );
    if (paths.length === 0) return { exists: false, bytes: 0, paths: [] };
    const bytes = paths.reduce((sum, p) => sum + computePathSizeBytes(p), 0);
    return { exists: true, bytes, paths };
  }

  return { exists: false, bytes: 0, paths: [] };
}

/**
 * Collects all Team-Hub primary session bindings and worktree->role metadata across ALL registered projects
 * so protected primary sessions can NEVER be deleted accidentally.
 */
async function collectTeamHubSessionBindings(env = process.env) {
  const primaryBySessionId = new Map();
  const roleByWorktreeCanon = new Map();
  const projects = listRegisteredProjects(env);

  for (const p of projects) {
    try {
      const entry = await getProjectDbById(p.project_id, { env });
      if (!entry) continue;
      const rows = entry.db
        .prepare(
          `SELECT role, label, worktree_path, orca_chat_session_id, orca_chat_last_used_at
           FROM member_profiles`
        )
        .all();
      for (const r of rows) {
        const info = {
          project_id: p.project_id,
          project_name: p.name,
          role: r.role,
          label: r.label || r.role,
        };
        if (r.worktree_path) {
          roleByWorktreeCanon.set(canonSafe(r.worktree_path), info);
        }
        if (r.orca_chat_session_id) {
          primaryBySessionId.set(r.orca_chat_session_id, {
            ...info,
            last_used_at: r.orca_chat_last_used_at || null,
          });
        }
      }
      // Also map repo_root itself to this project
      if (p.repo_root && !roleByWorktreeCanon.has(canonSafe(p.repo_root))) {
        roleByWorktreeCanon.set(canonSafe(p.repo_root), {
          project_id: p.project_id,
          project_name: p.name,
          role: null,
          label: `${p.name} (主仓库)`,
        });
      }
    } catch {
      // ignore unreadable project DB
    }
  }

  return { primaryBySessionId, roleByWorktreeCanon };
}

/**
 * Lists ALL Orca sessions (both open tabs AND closed historical sessions) with exact disk sizes,
 * Team-Hub role bindings, primary-session protection status, and delete/recover eligibility.
 */
export async function listManagedOrcaSessions({
  projectId = null,
  scope = 'project', // 'project' | 'all'
  includeEmpty = false,
  orcaDbPath = null,
  env = process.env,
} = {}) {
  const dbPath = orcaDbPath || getOrcaAgentSessionDbPath(env);
  const { primaryBySessionId, roleByWorktreeCanon } = await collectTeamHubSessionBindings(env);
  const reg = readRegistry(env);
  const targetProject = projectId ? reg.projects?.[projectId] || null : null;
  const targetWorktreeSet = new Set();
  if (targetProject) {
    if (targetProject.repo_root) targetWorktreeSet.add(canonSafe(targetProject.repo_root));
    for (const wt of Object.values(targetProject.worktrees || {})) {
      if (wt) targetWorktreeSet.add(canonSafe(wt));
    }
    try {
      const entry = await getProjectDbById(projectId, { env });
      if (entry) {
        for (const r of entry.db
          .prepare(`SELECT worktree_path FROM member_profiles WHERE worktree_path IS NOT NULL`)
          .all()) {
          if (r.worktree_path) targetWorktreeSet.add(canonSafe(r.worktree_path));
        }
      }
    } catch {
      // ignore
    }
  }

  const fileIndex = indexProviderSessionFiles(env);
  let rows = [];
  if (dbPath && fs.existsSync(dbPath)) {
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      rows = db
        .prepare(
          `SELECT r.session_id, r.adopted_native_id, r.record_json,
                  t.tab_id, j.last_activity_at
           FROM agent_session_records r
           LEFT JOIN agent_session_tabs t ON t.session_id = r.session_id
           LEFT JOIN journal_chat_state j ON j.session_id = r.session_id
           ORDER BY COALESCE(j.last_activity_at, CAST(json_extract(r.record_json, '$.updatedAt') AS INTEGER), 0) DESC`
        )
        .all();
    } catch {
      rows = [];
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
    }
  }

  const allSessions = [];
  const totals = {
    open_count: 0,
    closed_count: 0,
    reclaimable_count: 0,
    reclaimable_bytes: 0,
    total_disk_bytes: 0,
    by_provider_bytes: {
      antigravity: 0,
      claude: 0,
      codex: 0,
      other: 0,
    },
  };

  for (const row of rows) {
    const rec = parseJsonSafe(row.record_json, {}) || {};
    const provider = String(rec.provider || 'unknown').trim().toLowerCase();
    const chain = Array.isArray(rec.providerHandleChain) ? rec.providerHandleChain : [];
    const lastHandle = chain.length > 0 ? chain[chain.length - 1]?.handle || {} : {};
    const nativeId =
      row.adopted_native_id ||
      lastHandle.nativeId ||
      lastHandle.sessionId ||
      lastHandle.threadId ||
      null;
    const workspaceId = rec?.location?.workspaceId || '';
    const workspacePath =
      typeof workspaceId === 'string' && workspaceId.includes('::')
        ? workspaceId.slice(workspaceId.indexOf('::') + 2)
        : '';
    const workspaceCanon = workspacePath ? canonSafe(workspacePath) : '';
    const roleBinding = workspaceCanon ? roleByWorktreeCanon.get(workspaceCanon) || null : null;
    const primaryBinding = primaryBySessionId.get(row.session_id) || null;
    const isPrimary = Boolean(primaryBinding);
    const tabOpen = Boolean(row.tab_id);
    const accountHome = rec?.accountHome?.path || rec?.launchedAccount?.accountHome?.path || null;

    const backing = resolveSessionDiskBacking(
      { provider, nativeId, accountHome },
      { fileIndex, env }
    );

    const belongsToProject = Boolean(
      scope === 'all' ||
        !targetProject ||
        (workspaceCanon && targetWorktreeSet.has(workspaceCanon)) ||
        primaryBinding?.project_id === projectId ||
        roleBinding?.project_id === projectId
    );
    if (!belongsToProject) continue;

    const canDelete = Boolean(
      !tabOpen &&
        !isPrimary &&
        backing.exists &&
        SUPPORTED_CLEAN_PROVIDERS.has(provider)
    );

    const updatedMs = Number(row.last_activity_at || rec.updatedAt || rec.createdAt || 0);

    if (tabOpen) totals.open_count += 1;
    else totals.closed_count += 1;

    totals.total_disk_bytes += backing.bytes;
    if (provider === 'antigravity' || provider === 'claude' || provider === 'codex') {
      totals.by_provider_bytes[provider] += backing.bytes;
    } else {
      totals.by_provider_bytes.other += backing.bytes;
    }

    if (canDelete) {
      totals.reclaimable_count += 1;
      totals.reclaimable_bytes += backing.bytes;
    }

    if (!includeEmpty && !tabOpen && !isPrimary && !backing.exists) {
      continue;
    }

    allSessions.push({
      session_id: row.session_id,
      short_id: String(row.session_id).slice(0, 8),
      native_id: nativeId ? String(nativeId) : null,
      provider,
      model: rec?.options?.model ? String(rec.options.model) : '',
      title: rec.conversationName
        ? String(rec.conversationName)
        : roleBinding?.label || path.basename(workspacePath || '') || String(row.session_id).slice(0, 8),
      workspace_path: workspacePath || null,
      workspace_name: path.basename(workspacePath || '') || workspaceId || '默认空间',
      project_id: primaryBinding?.project_id || roleBinding?.project_id || null,
      project_name: primaryBinding?.project_name || roleBinding?.project_name || null,
      role: primaryBinding?.role || roleBinding?.role || null,
      role_label: primaryBinding?.label || roleBinding?.label || null,
      is_primary: isPrimary,
      tab_open: tabOpen,
      tab_closed: !tabOpen,
      disk_exists: backing.exists,
      disk_bytes: backing.bytes,
      can_delete: canDelete,
      can_resume_native: Boolean(
        !tabOpen && nativeId && ['claude', 'codex', 'pi', 'grok'].includes(provider)
      ),
      updated_at_ms: updatedMs,
      updated_at: updatedMs ? new Date(updatedMs).toISOString() : null,
    });
  }

  // Sort: primary sessions -> open tabs -> closed with disk data (newest first) -> empty records
  allSessions.sort((a, b) => {
    if (a.is_primary !== b.is_primary) return a.is_primary ? -1 : 1;
    if (a.tab_open !== b.tab_open) return a.tab_open ? -1 : 1;
    if (a.disk_exists !== b.disk_exists) return a.disk_exists ? -1 : 1;
    return (b.updated_at_ms || 0) - (a.updated_at_ms || 0);
  });

  // Also include raw host-level storage directory totals so user sees full disk truth (including non-Orca CLI runs)
  const agyCliDir = getAntigravityCliDir({ env });
  const hostDiskTotals = {
    antigravity_bytes:
      computePathSizeBytes(path.join(agyCliDir, 'brain')) +
      computePathSizeBytes(path.join(agyCliDir, 'conversations')),
    claude_bytes: computePathSizeBytes(getClaudeProjectsDir(env)),
    codex_bytes: computePathSizeBytes(getCodexSessionsDir(env)),
    orca_db_bytes: dbPath && fs.existsSync(dbPath) ? computePathSizeBytes(dbPath) : 0,
  };

  return {
    scope: targetProject && scope !== 'all' ? 'project' : 'all',
    project_id: projectId || null,
    summary: totals,
    host_disk_totals: hostDiskTotals,
    sessions: allSessions,
  };
}

/**
 * Permanently deletes ONE closed, non-primary conversation from local disk across Antigravity,
 * Claude Code, or Codex. Strictly refuses open tabs, primary bound sessions, and path escapes.
 */
export async function permanentlyDeleteClosedSession({
  sessionId,
  orcaDbPath = null,
  env = process.env,
  deleteAntigravityFn = deleteAntigravityConversationViaCli,
} = {}) {
  const cleanSid = String(sessionId || '').trim();
  if (!cleanSid) {
    throw new Error('sessionId is required.');
  }

  const { primaryBySessionId } = await collectTeamHubSessionBindings(env);
  if (primaryBySessionId.has(cleanSid)) {
    const owner = primaryBySessionId.get(cleanSid);
    throw new Error(
      `安全保护：#${cleanSid.slice(0, 8)} 是「${owner.project_name} / ${owner.label}」当前绑定的唯一主会话，禁止删除！请先改绑其他主会话并关闭标签页后再删。`
    );
  }

  const dbPath = orcaDbPath || getOrcaAgentSessionDbPath(env);
  if (!dbPath || !fs.existsSync(dbPath)) {
    throw new Error('未找到 Orca 会话库，无法定位目标会话文件。');
  }

  let row = null;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    row = db
      .prepare(
        `SELECT r.session_id, r.adopted_native_id, r.record_json, t.tab_id
         FROM agent_session_records r
         LEFT JOIN agent_session_tabs t ON t.session_id = r.session_id
         WHERE r.session_id = ?
         LIMIT 1`
      )
      .get(cleanSid);
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }

  if (!row) {
    throw new Error(`未找到会话记录 #${cleanSid.slice(0, 8)}。`);
  }
  if (row.tab_id) {
    throw new Error('安全保护：该对话窗口当前仍处于打开状态，请先在 Orca 侧边栏关闭该窗口后再彻底删除。');
  }

  const rec = parseJsonSafe(row.record_json, {}) || {};
  const provider = String(rec.provider || '').trim().toLowerCase();
  const chain = Array.isArray(rec.providerHandleChain) ? rec.providerHandleChain : [];
  const lastHandle = chain.length > 0 ? chain[chain.length - 1]?.handle || {} : {};
  const nativeId =
    row.adopted_native_id ||
    lastHandle.nativeId ||
    lastHandle.sessionId ||
    lastHandle.threadId ||
    null;
  const accountHome = rec?.accountHome?.path || rec?.launchedAccount?.accountHome?.path || null;

  if (!SUPPORTED_CLEAN_PROVIDERS.has(provider)) {
    throw new Error(`暂不支持自动彻底删除 "${provider || 'unknown'}" 类型的底层文件。`);
  }
  if (!nativeId || !SAFE_NATIVE_ID_RE.test(String(nativeId))) {
    throw new Error(`会话 #${cleanSid.slice(0, 8)} 缺少有效的底层会话 ID，无可清理磁盘文件。`);
  }

  const backing = resolveSessionDiskBacking(
    { provider, nativeId: String(nativeId), accountHome },
    { env }
  );
  if (!backing.exists) {
    return {
      deleted: true,
      already_cleaned: true,
      session_id: cleanSid,
      short_id: cleanSid.slice(0, 8),
      native_id: String(nativeId),
      provider,
      freed_bytes: 0,
      deleted_paths: [],
    };
  }

  const deletedPaths = [];
  if (provider === 'antigravity') {
    const agyRoot = getAntigravityCliDir({ accountHome, env });
    // Step 1: When the conversation still has a CLI `.db`/`.pb` record (or custom fn is injected),
    // invoke official `agy conversations clean --yes <id>` first so Antigravity's summary index stays clean.
    // Note: `agy conversations clean` removes `conversations/<id>.db` + `annotations/<id>.pbtxt`,
    // but leaves `brain/<id>/` (logs/artifacts) behind on disk; if already removed from CLI ("not found"),
    // proceed cleanly to Step 2 to reclaim the remaining `brain/<id>/` folder.
    const shouldCallCli =
      Boolean(backing.has_cli_db) || deleteAntigravityFn !== deleteAntigravityConversationViaCli;
    if (shouldCallCli) {
      try {
        await deleteAntigravityFn({ conversationId: String(nativeId), env });
      } catch (err) {
        const detail = `${err?.stderr || ''} ${err?.stdout || ''} ${err?.message || ''}`;
        if (!/not found/i.test(detail)) {
          throw new Error(
            `Antigravity 清理失败 (${String(nativeId).slice(0, 8)}): ${(err?.stderr || err?.message || '').trim().slice(0, 200)}`
          );
        }
      }
    }
    // Step 2: Reclaim any remaining backing files/directories (especially `brain/<nativeId>/`) strictly inside `agyRoot`.
    for (const p of backing.paths) {
      if (!fs.existsSync(p)) {
        deletedPaths.push(p);
        continue;
      }
      if (!isStrictlyInsideDir(agyRoot, p)) {
        throw new Error(`Refused to delete path outside Antigravity CLI dir: ${p}`);
      }
      fs.rmSync(p, { recursive: true, force: true });
      deletedPaths.push(p);
    }
  } else if (provider === 'claude') {
    const claudeRoot = getClaudeProjectsDir(env);
    for (const p of backing.paths) {
      if (!isStrictlyInsideDir(claudeRoot, p)) {
        throw new Error(`Refused to delete path outside Claude projects dir: ${p}`);
      }
      fs.rmSync(p, { recursive: true, force: true });
      deletedPaths.push(p);
    }
  } else if (provider === 'codex') {
    const codexRoot = getCodexSessionsDir(env);
    for (const p of backing.paths) {
      if (!isStrictlyInsideDir(codexRoot, p)) {
        throw new Error(`Refused to delete path outside Codex sessions dir: ${p}`);
      }
      fs.rmSync(p, { recursive: false, force: true });
      deletedPaths.push(p);
    }
  }

  return {
    deleted: true,
    already_cleaned: false,
    session_id: cleanSid,
    short_id: cleanSid.slice(0, 8),
    native_id: String(nativeId),
    provider,
    freed_bytes: backing.bytes,
    deleted_paths: deletedPaths,
  };
}

/**
 * Safely bulk-cleans ALL closed, non-primary conversations in the chosen scope (`project` | `all`).
 * NEVER touches open tabs and NEVER touches any role's bound primary session.
 */
export async function bulkCleanClosedSessions({
  projectId = null,
  scope = 'project',
  orcaDbPath = null,
  env = process.env,
  deleteAntigravityFn = deleteAntigravityConversationViaCli,
} = {}) {
  const listing = await listManagedOrcaSessions({
    projectId,
    scope,
    includeEmpty: false,
    orcaDbPath,
    env,
  });
  const candidates = (listing.sessions || []).filter((s) => s.can_delete);
  let deletedCount = 0;
  let freedBytes = 0;
  const errors = [];

  for (const s of candidates) {
    try {
      const res = await permanentlyDeleteClosedSession({
        sessionId: s.session_id,
        orcaDbPath,
        env,
        deleteAntigravityFn,
      });
      if (res.deleted && !res.already_cleaned) {
        deletedCount += 1;
        freedBytes += res.freed_bytes || 0;
      }
    } catch (err) {
      errors.push({ session_id: s.session_id, short_id: s.short_id, message: err.message });
    }
  }

  return {
    scope: listing.scope,
    project_id: projectId || null,
    matched_count: candidates.length,
    deleted_count: deletedCount,
    freed_bytes: freedBytes,
    errors,
  };
}
