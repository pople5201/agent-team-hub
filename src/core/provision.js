import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  getProjectDbById,
  getProjectDbForWorktree,
  readRegistry,
  registerProjectAtomically,
  resolveProjectLocation,
  runImmediateTransaction,
  unregisterProjectAtomically,
  unregisterProjectRoleAtomically,
  utcNow,
} from './db.js';
import { loadDepSyncConfig, syncWorktreeDependencies } from './deps.js';
import { getRoleMeta, getRoleTier, normalizeRole } from './identity.js';
import { EFFORT_LEVELS, getTemplate } from './templates.js';
import { TeamHubError } from './engine.js';

/**
 * Zero-CLI-friction Project & Dynamic Member Provisioning Engine.
 *
 * Roles are functional and decoupled from Agent / Model / Effort / Surface.
 * Defaults to Orca native `chat` surface so launching any role opens a Chat tab, not a CLI terminal.
 */

const VALID_EFFORTS = new Set(EFFORT_LEVELS.map((e) => e.id));
const VALID_SURFACES = new Set(['chat', 'terminal']);
const VALID_CHAT_CHANNELS = new Set(['orca', 'web_ego']);

function sanitizeChatChannel(raw) {
  const cleaned = String(raw || '').trim().toLowerCase();
  return VALID_CHAT_CHANNELS.has(cleaned) ? cleaned : 'orca';
}

function sanitizeWebChatUrl(raw) {
  const cleaned = String(raw ?? '').trim().slice(0, 600);
  if (!cleaned) return '';
  if (!/^https?:\/\//i.test(cleaned)) {
    throw new TeamHubError(
      'INVALID_INPUT',
      `Invalid web_chat_url "${cleaned}". Must start with http:// or https:// (or leave blank to auto-match open Gemini tab in Ego).`
    );
  }
  return cleaned;
}

function sanitizeAgent(agent) {
  const cleaned = String(agent || '').trim().toLowerCase();
  return cleaned && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(cleaned) ? cleaned : 'antigravity';
}

function sanitizeModel(model) {
  if (model === null || model === undefined) return '';
  return String(model).trim().slice(0, 128);
}

function sanitizeEffort(effort) {
  const cleaned = String(effort || '').trim().toLowerCase();
  return VALID_EFFORTS.has(cleaned) ? cleaned : '';
}

function sanitizeSurface(surface) {
  const cleaned = String(surface || '').trim().toLowerCase();
  return VALID_SURFACES.has(cleaned) ? cleaned : 'chat';
}

/**
 * Inspects a Git repository before creating Orca worktrees:
 * 1) Verifies HEAD has at least one commit (detects unborn empty repos & nested real Git repos like `b2b-platform`).
 * 2) Resolves the active local branch so non-`main`/no-remote repos (e.g. `codex/...`, `dev`, `master`)
 *    explicitly pass `baseBranch` to Orca `workspace.create` instead of failing with "Could not resolve a default base ref".
 */
export function inspectGitRepoBaseRef(repoPath) {
  if (!repoPath || !fs.existsSync(repoPath)) {
    return { has_commits: false, base_branch: null, nested_git_repos: [] };
  }
  let hasCommits = false;
  try {
    execFileSync('git', ['-C', repoPath, 'rev-parse', '--verify', 'HEAD'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
    hasCommits = true;
  } catch {
    hasCommits = false;
  }

  if (hasCommits) {
    let branch = null;
    try {
      branch = execFileSync('git', ['-C', repoPath, 'symbolic-ref', '--short', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5000,
      }).trim();
    } catch {
      try {
        const branches = execFileSync(
          'git',
          ['-C', repoPath, 'branch', '--format=%(refname:short)'],
          {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 5000,
          }
        )
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        branch = branches[0] || null;
      } catch {
        branch = null;
      }
    }
    return {
      has_commits: true,
      base_branch: branch || null,
      nested_git_repos: [],
    };
  }

  // Unborn HEAD (0 commits): scan immediate subdirectories for a nested Git repo that DOES have commits
  const nested = [];
  try {
    for (const ent of fs.readdirSync(repoPath, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name === 'node_modules') continue;
      const childPath = path.join(repoPath, ent.name);
      if (!fs.existsSync(path.join(childPath, '.git'))) continue;
      try {
        execFileSync('git', ['-C', childPath, 'rev-parse', '--verify', 'HEAD'], {
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 3000,
        });
        let childBranch = '';
        try {
          childBranch = execFileSync('git', ['-C', childPath, 'symbolic-ref', '--short', 'HEAD'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 3000,
          }).trim();
        } catch {
          childBranch = 'HEAD';
        }
        nested.push({ name: ent.name, path: childPath, branch: childBranch || 'HEAD' });
      } catch {
        // nested repo also has 0 commits
      }
    }
  } catch {
    // ignore unreadable directory
  }

  return {
    has_commits: false,
    base_branch: null,
    nested_git_repos: nested,
  };
}

export function ensureGitRoleExclude(gitCommonDir) {
  if (!gitCommonDir) return;
  const infoDir = path.join(gitCommonDir, 'info');
  const excludeFile = path.join(infoDir, 'exclude');
  if (!fs.existsSync(infoDir)) {
    fs.mkdirSync(infoDir, { recursive: true });
  }
  const existing = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
  const lines = existing.split(/\r?\n/).map((l) => l.trim());
  if (!lines.includes('.agent-role')) {
    const suffix = `${existing.endsWith('\n') || !existing ? '' : '\n'}\n# Team-Hub role identity binding (local only)\n.agent-role\n`;
    fs.appendFileSync(excludeFile, suffix, 'utf8');
  }
}

export function writeRoleBindingFile(worktreePath, role, gitCommonDir = null) {
  const normalized = normalizeRole(role);
  if (!normalized) {
    throw new TeamHubError('INVALID_INPUT', `Invalid role slug "${role}". Must match ^[a-z][a-z0-9_]{1,31}$ and not be reserved.`);
  }
  const roleFile = path.join(worktreePath, '.agent-role');
  fs.writeFileSync(roleFile, `${normalized}\n`, 'utf8');
  if (gitCommonDir) {
    ensureGitRoleExclude(gitCommonDir);
  }
  return roleFile;
}

function upsertMemberProfileInTx(
  db,
  {
    role,
    tier = null,
    label = null,
    description = null,
    enabled = 1,
    manualOnly = null,
    requiresScreenshot = null,
    preferredAgent = null,
    preferredModel = null,
    preferredEffort = null,
    preferredSurface = null,
    worktreePath = null,
    orcaWorkspaceId = null,
    orcaChatSessionId = null,
    orcaChatLastUsedAt = null,
    sessionBoundAgent = null,
    sessionBoundModel = null,
    sessionBoundEffort = null,
    sessionBoundMcpMtime = null,
    chatChannel = null,
    webChatUrl = null,
    replaceSessionId = false,
    notes = null,
    nowIso,
  }
) {
  const existing = db.prepare(`SELECT * FROM member_profiles WHERE role = ?`).get(role);
  const meta = getRoleMeta(role);

  const finalTier = tier || existing?.tier || meta?.tier || getRoleTier(role) || 'worker';
  const finalLabel =
    label !== null && label !== undefined && String(label).trim()
      ? String(label).trim()
      : existing?.label || meta?.label || role;
  const finalDesc =
    description !== null && description !== undefined
      ? String(description).trim()
      : existing?.description || meta?.description || '';
  const finalManual =
    role === 'agy_seo'
      ? 1
      : manualOnly !== null && manualOnly !== undefined
        ? manualOnly
          ? 1
          : 0
        : existing
          ? Number(existing.manual_only || 0)
          : meta?.manualOnly
            ? 1
            : 0;
  const finalReqShot =
    requiresScreenshot !== null && requiresScreenshot !== undefined
      ? requiresScreenshot
        ? 1
        : 0
      : existing
        ? Number(existing.requires_screenshot || 0)
        : meta?.requiresScreenshot
          ? 1
          : 0;
  const finalAgent = preferredAgent
    ? sanitizeAgent(preferredAgent)
    : existing?.preferred_agent || 'antigravity';
  const finalModel =
    preferredModel !== null && preferredModel !== undefined
      ? sanitizeModel(preferredModel)
      : existing?.preferred_model || '';
  const finalEffort =
    preferredEffort !== null && preferredEffort !== undefined
      ? sanitizeEffort(preferredEffort)
      : existing?.preferred_effort || '';
  const finalSurface = preferredSurface
    ? sanitizeSurface(preferredSurface)
    : existing?.preferred_surface || 'chat';
  const finalNotes =
    notes !== null && notes !== undefined ? String(notes) : existing?.notes || '';
  const finalWt = worktreePath || existing?.worktree_path || null;
  const finalOrcaWs = orcaWorkspaceId || existing?.orca_workspace_id || null;
  const finalOrcaChat = replaceSessionId
    ? orcaChatSessionId || null
    : orcaChatSessionId || existing?.orca_chat_session_id || null;
  const finalLastUsedAt =
    orcaChatLastUsedAt !== null && orcaChatLastUsedAt !== undefined
      ? orcaChatLastUsedAt
      : existing?.orca_chat_last_used_at || (orcaChatSessionId ? nowIso : null);
  const finalBoundAgent =
    sessionBoundAgent !== null && sessionBoundAgent !== undefined
      ? sanitizeAgent(sessionBoundAgent)
      : existing?.session_bound_agent || (orcaChatSessionId ? finalAgent : '');
  const finalBoundModel =
    sessionBoundModel !== null && sessionBoundModel !== undefined
      ? sanitizeModel(sessionBoundModel)
      : existing?.session_bound_model || (orcaChatSessionId ? finalModel : '');
  const finalBoundEffort =
    sessionBoundEffort !== null && sessionBoundEffort !== undefined
      ? sanitizeEffort(sessionBoundEffort)
      : existing?.session_bound_effort || (orcaChatSessionId ? finalEffort : '');
  const finalBoundMcpMtime =
    sessionBoundMcpMtime !== null && sessionBoundMcpMtime !== undefined
      ? Math.max(0, Math.floor(Number(sessionBoundMcpMtime) || 0))
      : Number(existing?.session_bound_mcp_mtime || 0);
  const finalChatChannel =
    chatChannel !== null && chatChannel !== undefined
      ? sanitizeChatChannel(chatChannel)
      : sanitizeChatChannel(existing?.chat_channel || 'orca');
  const finalWebChatUrl =
    webChatUrl !== null && webChatUrl !== undefined
      ? sanitizeWebChatUrl(webChatUrl)
      : String(existing?.web_chat_url || '');

  db.prepare(
    `INSERT INTO member_profiles (
       role, tier, label, description, enabled, manual_only, requires_screenshot,
       preferred_agent, preferred_model, preferred_effort, preferred_surface,
       worktree_path, orca_workspace_id, orca_chat_session_id, orca_chat_last_used_at,
       session_bound_agent, session_bound_model, session_bound_effort, session_bound_mcp_mtime,
       chat_channel, web_chat_url, notes, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(role) DO UPDATE SET
       tier = excluded.tier,
       label = excluded.label,
       description = excluded.description,
       enabled = excluded.enabled,
       manual_only = excluded.manual_only,
       requires_screenshot = excluded.requires_screenshot,
       preferred_agent = excluded.preferred_agent,
       preferred_model = excluded.preferred_model,
       preferred_effort = excluded.preferred_effort,
       preferred_surface = excluded.preferred_surface,
       worktree_path = COALESCE(excluded.worktree_path, member_profiles.worktree_path),
       orca_workspace_id = COALESCE(excluded.orca_workspace_id, member_profiles.orca_workspace_id),
       orca_chat_session_id = excluded.orca_chat_session_id,
       orca_chat_last_used_at = COALESCE(excluded.orca_chat_last_used_at, member_profiles.orca_chat_last_used_at),
       session_bound_agent = excluded.session_bound_agent,
       session_bound_model = excluded.session_bound_model,
       session_bound_effort = excluded.session_bound_effort,
       session_bound_mcp_mtime = excluded.session_bound_mcp_mtime,
       chat_channel = excluded.chat_channel,
       web_chat_url = excluded.web_chat_url,
       notes = excluded.notes,
       updated_at = excluded.updated_at`
  ).run(
    role,
    finalTier,
    finalLabel,
    finalDesc,
    enabled ? 1 : 0,
    finalManual,
    finalReqShot,
    finalAgent,
    finalModel,
    finalEffort,
    finalSurface,
    finalWt,
    finalOrcaWs,
    finalOrcaChat,
    finalLastUsedAt,
    finalBoundAgent,
    finalBoundModel,
    finalBoundEffort,
    finalBoundMcpMtime,
    finalChatChannel,
    finalWebChatUrl,
    finalNotes,
    nowIso
  );

  // Clear from removed_roles if this role was previously removed and is now being re-added
  const removedRow = db.prepare(`SELECT value FROM meta WHERE key = 'removed_roles'`).get();
  if (removedRow && removedRow.value) {
    try {
      const list = JSON.parse(removedRow.value);
      if (Array.isArray(list) && list.includes(role)) {
        const nextList = list.filter((r) => r !== role);
        db.prepare(`UPDATE meta SET value = ?, updated_at = ? WHERE key = 'removed_roles'`).run(
          JSON.stringify(nextList),
          nowIso
        );
      }
    } catch {
      // ignore malformed meta
    }
  }

  return db.prepare(`SELECT * FROM member_profiles WHERE role = ?`).get(role);
}

/**
 * Binds an existing worktree directory (e.g. created natively by Orca `workspace.create`)
 * to a Team-Hub functional role, writes `.agent-role` + `.git/info/exclude`, and saves profile.
 */
export async function bindWorktreeToRole({
  worktreePath,
  role,
  tier = null,
  label = null,
  description = null,
  manualOnly = null,
  requiresScreenshot = null,
  preferredAgent = 'antigravity',
  preferredModel = '',
  preferredEffort = '',
  preferredSurface = 'chat',
  orcaWorkspaceId = null,
  orcaChatSessionId = null,
  orcaChatLastUsedAt = null,
  sessionBoundAgent = null,
  sessionBoundModel = null,
  sessionBoundEffort = null,
  sessionBoundMcpMtime = null,
  notes = null,
  templateId = null,
  syncDeps = true,
  actorSource = 'orca_panel',
  env = process.env,
  now,
} = {}) {
  const normalizedRole = normalizeRole(role);
  if (!normalizedRole) {
    throw new TeamHubError(
      'INVALID_INPUT',
      `Invalid role "${role}". Role slug must match ^[a-z][a-z0-9_]{1,31}$ and not be reserved.`
    );
  }
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    throw new TeamHubError('INVALID_INPUT', `Worktree path does not exist: ${worktreePath}`);
  }

  const nowIso = utcNow(now);
  const loc = resolveProjectLocation(worktreePath);
  writeRoleBindingFile(loc.worktreeRoot, normalizedRole, loc.gitCommonDir);

  const entry = await getProjectDbForWorktree(loc.worktreeRoot, {
    role: normalizedRole,
    env,
    now: nowIso,
  });

  // Automatically reuse gitignored shared dependency caches (e.g. node_modules) from repo_root
  const depSync = syncDeps
    ? syncWorktreeDependencies({
        repoRoot: loc.repoRoot,
        worktreePath: loc.worktreeRoot,
        gitCommonDir: loc.gitCommonDir,
        db: entry.db,
      })
    : null;

  const member = runImmediateTransaction(entry.db, (db) => {
    if (templateId) {
      db.prepare(
        `INSERT INTO meta (key, value, updated_at) VALUES ('project_template', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).run(String(templateId), nowIso);
    }

    const saved = upsertMemberProfileInTx(db, {
      role: normalizedRole,
      tier,
      label,
      description,
      enabled: 1,
      manualOnly,
      requiresScreenshot,
      preferredAgent,
      preferredModel,
      preferredEffort,
      preferredSurface,
      worktreePath: loc.worktreeRoot,
      orcaWorkspaceId,
      orcaChatSessionId,
      orcaChatLastUsedAt,
      sessionBoundAgent,
      sessionBoundModel,
      sessionBoundEffort,
      sessionBoundMcpMtime,
      notes,
      nowIso,
    });

    db.prepare(
      `INSERT INTO events (epic_id, task_id, actor_role, actor_source, event_type, payload_json, created_at)
       VALUES (NULL, NULL, 'human', ?, 'MEMBER_BOUND', ?, ?)`
    ).run(
      actorSource,
      JSON.stringify({
        role: normalizedRole,
        label: saved.label,
        worktree_path: loc.worktreeRoot,
        preferred_agent: saved.preferred_agent,
        preferred_model: saved.preferred_model,
        preferred_effort: saved.preferred_effort,
        preferred_surface: saved.preferred_surface,
        orca_workspace_id: saved.orca_workspace_id,
        orca_chat_session_id: saved.orca_chat_session_id,
        linked_deps: depSync ? depSync.linked.map((x) => x.path) : [],
      }),
      nowIso
    );
    return saved;
  });

  return {
    project_id: entry.projectId,
    project_name: entry.location.name,
    repo_root: entry.location.repoRoot,
    member,
    dep_sync: depSync,
  };
}

function validateGitRepoReady(repoPath) {
  if (!repoPath || typeof repoPath !== 'string' || !repoPath.trim()) {
    throw new TeamHubError('INVALID_INPUT', 'repo_path is required.');
  }
  const resolved = path.resolve(repoPath.trim());
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new TeamHubError('INVALID_INPUT', `Repository directory does not exist: ${repoPath}`);
  }
  try {
    execFileSync('git', ['-C', resolved, 'rev-parse', '--is-inside-work-tree'], { stdio: 'pipe' });
  } catch {
    throw new TeamHubError('INVALID_INPUT', `Not a Git repository: ${resolved}`);
  }
  try {
    execFileSync('git', ['-C', resolved, 'rev-parse', '--verify', 'HEAD'], { stdio: 'pipe' });
  } catch {
    throw new TeamHubError(
      'INVALID_STATE',
      `Git repository "${resolved}" has no commits yet. Make an initial commit before creating worktrees.`
    );
  }
  const repoRoot = execFileSync('git', ['-C', resolved, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
  }).trim();
  const baseBranch =
    execFileSync('git', ['-C', repoRoot, 'symbolic-ref', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || 'HEAD';
  return { repoRoot, baseBranch };
}

function createOrReuseGitWorktree(repoRoot, wtDir, role, baseBranch) {
  const branch = `team/${role}`;
  if (fs.existsSync(wtDir) && fs.existsSync(path.join(wtDir, '.git'))) {
    return { worktreePath: wtDir, branch, reused: true };
  }
  fs.mkdirSync(path.dirname(wtDir), { recursive: true });
  let branchExists = false;
  try {
    execFileSync('git', ['-C', repoRoot, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
      stdio: 'ignore',
    });
    branchExists = true;
  } catch {
    branchExists = false;
  }
  if (branchExists) {
    execFileSync('git', ['-C', repoRoot, 'worktree', 'add', wtDir, branch], { stdio: 'pipe' });
  } else {
    execFileSync('git', ['-C', repoRoot, 'worktree', 'add', '-b', branch, wtDir, baseBranch], {
      stdio: 'pipe',
    });
  }
  return { worktreePath: wtDir, branch, reused: false };
}

/**
 * One-click Git worktree provisioning for a repository using any Project Archetype Template
 * and user-selected default Agent / Model / Effort / Surface (`chat` by default).
 */
export async function provisionGitTeamProject({
  repoPath,
  worktreesBase = null,
  baseBranch = null,
  templateId = 'web_site',
  roles = null,
  defaultAgent = 'antigravity',
  defaultModel = '',
  defaultEffort = '',
  defaultSurface = 'chat',
  actorSource = 'web_board',
  env = process.env,
  now,
} = {}) {
  const { repoRoot, baseBranch: detectedBase } = validateGitRepoReady(repoPath);
  const effectiveBase = (baseBranch && String(baseBranch).trim()) || detectedBase;
  const repoName = path.basename(repoRoot);
  const wtBase =
    (worktreesBase && path.resolve(String(worktreesBase).trim())) ||
    path.join(path.dirname(repoRoot), `${repoName}-team-wt`);

  const tpl = getTemplate(templateId);
  const tplRoleMap = new Map(tpl.roles.map((r) => [r.role, r]));

  const requestedRoleSpecs =
    Array.isArray(roles) && roles.length > 0
      ? roles.map((item) => {
          if (typeof item === 'string') {
            const norm = normalizeRole(item);
            if (!norm) return null;
            return tplRoleMap.get(norm) || { role: norm };
          }
          if (item && typeof item === 'object') {
            const norm = normalizeRole(item.role);
            if (!norm) return null;
            return { ...(tplRoleMap.get(norm) || {}), ...item, role: norm };
          }
          return null;
        }).filter(Boolean)
      : tpl.roles;

  if (requestedRoleSpecs.length === 0) {
    throw new TeamHubError('INVALID_INPUT', 'At least one valid role must be selected.');
  }

  const nowIso = utcNow(now);
  const members = [];
  let projectId = null;

  for (const spec of requestedRoleSpecs) {
    const wtDir = path.join(wtBase, spec.role);
    const wt = createOrReuseGitWorktree(repoRoot, wtDir, spec.role, effectiveBase);
    const bound = await bindWorktreeToRole({
      worktreePath: wt.worktreePath,
      role: spec.role,
      tier: spec.tier || null,
      label: spec.label || null,
      description: spec.description ?? null,
      manualOnly: spec.manual_only ?? null,
      requiresScreenshot: spec.requires_screenshot ?? null,
      preferredAgent: spec.preferred_agent || defaultAgent,
      preferredModel: spec.preferred_model ?? defaultModel,
      preferredEffort: spec.preferred_effort ?? defaultEffort,
      preferredSurface: spec.preferred_surface || defaultSurface,
      templateId: tpl.id,
      actorSource,
      env,
      now: nowIso,
    });
    projectId = bound.project_id;
    members.push({ ...bound.member, reused: wt.reused, branch: wt.branch });
  }

  return {
    project_id: projectId,
    name: repoName,
    template_id: tpl.id,
    repo_root: repoRoot,
    worktrees_base: wtBase,
    base_branch: effectiveBase,
    members,
  };
}

/**
 * Adds or enables a template or custom member role on an already-registered project.
 */
export async function addGitMemberToProject({
  projectId,
  role,
  label = null,
  description = null,
  manualOnly = false,
  requiresScreenshot = false,
  preferredAgent = 'antigravity',
  preferredModel = '',
  preferredEffort = '',
  preferredSurface = 'chat',
  baseBranch = null,
  notes = null,
  actorSource = 'web_board',
  env = process.env,
  now,
} = {}) {
  const normalizedRole = normalizeRole(role);
  if (!normalizedRole) {
    throw new TeamHubError(
      'INVALID_INPUT',
      `Invalid role "${role}". Must match ^[a-z][a-z0-9_]{1,31}$ and not be reserved.`
    );
  }
  const reg = readRegistry(env);
  const project = reg.projects?.[projectId];
  if (!project || !project.repo_root) {
    throw new TeamHubError('NOT_FOUND', `Project "${projectId}" not found in Team-Hub registry.`);
  }

  const existingWt = project.worktrees?.[normalizedRole];
  if (existingWt && fs.existsSync(existingWt)) {
    return bindWorktreeToRole({
      worktreePath: existingWt,
      role: normalizedRole,
      label,
      description,
      manualOnly,
      requiresScreenshot,
      preferredAgent,
      preferredModel,
      preferredEffort,
      preferredSurface,
      notes,
      actorSource,
      env,
      now,
    });
  }

  const { repoRoot, baseBranch: detectedBase } = validateGitRepoReady(project.repo_root);
  const siblingPaths = Object.values(project.worktrees || {}).filter((p) => p && fs.existsSync(p));
  const wtBase =
    siblingPaths.length > 0
      ? path.dirname(siblingPaths[0])
      : path.join(path.dirname(repoRoot), `${path.basename(repoRoot)}-team-wt`);
  const wtDir = path.join(wtBase, normalizedRole);
  createOrReuseGitWorktree(repoRoot, wtDir, normalizedRole, baseBranch || detectedBase);

  return bindWorktreeToRole({
    worktreePath: wtDir,
    role: normalizedRole,
    label,
    description,
    manualOnly,
    requiresScreenshot,
    preferredAgent,
    preferredModel,
    preferredEffort,
    preferredSurface,
    notes,
    actorSource,
    env,
    now,
  });
}

/**
 * Updates durable member profile: label, description, agent, model, reasoning effort,
 * surface (`chat` | `terminal`), manual_only flag, and durable memory notes.
 */
export async function updateMemberProfile({
  projectId,
  role,
  label = null,
  description = null,
  preferredAgent = null,
  preferredModel = null,
  preferredEffort = null,
  preferredSurface = null,
  manualOnly = null,
  requiresScreenshot = null,
  notes = null,
  enabled = null,
  orcaWorkspaceId = null,
  orcaChatSessionId = null,
  orcaChatLastUsedAt = null,
  sessionBoundAgent = null,
  sessionBoundModel = null,
  sessionBoundEffort = null,
  sessionBoundMcpMtime = null,
  chatChannel = null,
  webChatUrl = null,
  replaceSessionId = false,
  actorRole = 'human',
  actorSource = 'web_board',
  env = process.env,
  now,
} = {}) {
  const normalizedRole = normalizeRole(role);
  if (!normalizedRole) {
    throw new TeamHubError('INVALID_INPUT', `Invalid role "${role}".`);
  }
  const nowIso = utcNow(now);
  const entry = await getProjectDbById(projectId, { env, now: nowIso });
  if (!entry) {
    throw new TeamHubError('NOT_FOUND', `Project "${projectId}" not found.`);
  }

  let previousProfile = null;
  const updated = runImmediateTransaction(entry.db, (db) => {
    const existing = db.prepare(`SELECT * FROM member_profiles WHERE role = ?`).get(normalizedRole);
    previousProfile = existing || null;
    const saved = upsertMemberProfileInTx(db, {
      role: normalizedRole,
      label,
      description,
      enabled: enabled !== null && enabled !== undefined ? (enabled ? 1 : 0) : (existing?.enabled ?? 1),
      manualOnly,
      requiresScreenshot,
      preferredAgent,
      preferredModel,
      preferredEffort,
      preferredSurface,
      worktreePath: existing?.worktree_path || null,
      orcaWorkspaceId: orcaWorkspaceId || existing?.orca_workspace_id || null,
      orcaChatSessionId: replaceSessionId
        ? orcaChatSessionId
        : orcaChatSessionId || existing?.orca_chat_session_id || null,
      orcaChatLastUsedAt,
      sessionBoundAgent,
      sessionBoundModel,
      sessionBoundEffort,
      sessionBoundMcpMtime,
      chatChannel,
      webChatUrl,
      replaceSessionId,
      notes,
      nowIso,
    });

    db.prepare(
      `INSERT INTO events (epic_id, task_id, actor_role, actor_source, event_type, payload_json, created_at)
       VALUES (NULL, NULL, ?, ?, 'MEMBER_PROFILE_UPDATED', ?, ?)`
    ).run(
      actorRole,
      actorSource,
      JSON.stringify({
        role: normalizedRole,
        preferred_agent: saved.preferred_agent,
        preferred_model: saved.preferred_model,
        preferred_effort: saved.preferred_effort,
        preferred_surface: saved.preferred_surface,
        chat_channel: saved.chat_channel || 'orca',
        web_chat_url: saved.web_chat_url || '',
        enabled: Boolean(saved.enabled),
        notes_length: saved.notes.length,
      }),
      nowIso
    );
    return saved;
  });

  const reg = readRegistry(env);
  const proj = reg.projects?.[projectId];
  if (proj) {
    registerProjectAtomically(
      {
        projectId,
        name: proj.name,
        repoRoot: proj.repo_root,
        gitCommonDir: proj.git_common_dir,
        dbPath: proj.db_path,
      },
      { env, now: nowIso }
    );
  }

  const modelConfigChanged = Boolean(
    previousProfile &&
      (previousProfile.preferred_agent !== updated.preferred_agent ||
        (previousProfile.preferred_model || '') !== (updated.preferred_model || '') ||
        (previousProfile.preferred_effort || '') !== (updated.preferred_effort || ''))
  );

  return {
    project_id: projectId,
    model_config_changed: modelConfigChanged,
    member: {
      ...getRoleMeta(normalizedRole),
      ...updated,
      enabled: Boolean(updated.enabled),
      manual_only: Boolean(updated.manual_only),
      manualOnly: Boolean(updated.manual_only),
      requires_screenshot: Boolean(updated.requires_screenshot),
    },
  };
}

/**
 * Explicitly binds a canonical primary Orca Chat session (`orca_chat_session_id`) to a role,
 * snapshots its active Agent/Model/Effort & MCP source mtime, and records a durable audit event.
 */
export async function bindPrimaryChatSession({
  projectId,
  role,
  sessionId,
  boundAgent = null,
  boundModel = null,
  boundEffort = null,
  boundMcpMtime = null,
  actorRole = 'human',
  actorSource = 'orca_panel',
  env = process.env,
  now,
} = {}) {
  const normalizedRole = normalizeRole(role);
  if (!normalizedRole) {
    throw new TeamHubError('INVALID_INPUT', `Invalid role "${role}".`);
  }
  const cleanSessionId = String(sessionId || '').trim();
  if (!cleanSessionId) {
    throw new TeamHubError('INVALID_INPUT', 'sessionId is required to bind a primary session.');
  }
  const nowIso = utcNow(now);
  const entry = await getProjectDbById(projectId, { env, now: nowIso });
  if (!entry) {
    throw new TeamHubError('NOT_FOUND', `Project "${projectId}" not found.`);
  }

  const updated = runImmediateTransaction(entry.db, (db) => {
    const existing = db.prepare(`SELECT * FROM member_profiles WHERE role = ?`).get(normalizedRole);
    const saved = upsertMemberProfileInTx(db, {
      role: normalizedRole,
      orcaChatSessionId: cleanSessionId,
      orcaChatLastUsedAt: nowIso,
      sessionBoundAgent: boundAgent ?? existing?.preferred_agent ?? 'antigravity',
      sessionBoundModel: boundModel ?? existing?.preferred_model ?? '',
      sessionBoundEffort: boundEffort ?? existing?.preferred_effort ?? '',
      sessionBoundMcpMtime: boundMcpMtime ?? 0,
      replaceSessionId: true,
      nowIso,
    });

    db.prepare(
      `INSERT INTO events (epic_id, task_id, actor_role, actor_source, event_type, payload_json, created_at)
       VALUES (NULL, NULL, ?, ?, 'PRIMARY_SESSION_BOUND', ?, ?)`
    ).run(
      actorRole,
      actorSource,
      JSON.stringify({
        role: normalizedRole,
        previous_session_id: existing?.orca_chat_session_id || null,
        session_id: cleanSessionId,
        bound_agent: saved.session_bound_agent,
        bound_model: saved.session_bound_model,
        bound_effort: saved.session_bound_effort,
        bound_mcp_mtime: saved.session_bound_mcp_mtime,
      }),
      nowIso
    );
    return saved;
  });

  return {
    project_id: projectId,
    role: normalizedRole,
    session_id: cleanSessionId,
    member: updated,
  };
}

function canonSafe(p) {
  if (!p) return '';
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function safeRemoveGitWorktree(repoRoot, wtPath) {
  if (!repoRoot || !wtPath) return false;
  if (canonSafe(repoRoot) === canonSafe(wtPath)) return false;
  if (!fs.existsSync(wtPath)) return false;
  try {
    execFileSync('git', ['-C', repoRoot, 'worktree', 'remove', '--force', wtPath], {
      stdio: 'pipe',
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes a member role from Team-Hub DB + registry (and optionally removes its linked Git worktree).
 */
export async function removeMemberFromProject({
  projectId,
  role,
  deleteWorktree = false,
  actorSource = 'web_board',
  env = process.env,
  now,
} = {}) {
  const normalizedRole = normalizeRole(role);
  if (!normalizedRole) {
    throw new TeamHubError('INVALID_INPUT', `Invalid role "${role}".`);
  }
  const nowIso = utcNow(now);
  const reg = readRegistry(env);
  const proj = reg.projects?.[projectId];
  const entry = await getProjectDbById(projectId, { env, now: nowIso });
  if (!entry) {
    throw new TeamHubError('NOT_FOUND', `Project "${projectId}" not found.`);
  }

  const removed = runImmediateTransaction(entry.db, (db) => {
    const existing = db.prepare(`SELECT * FROM member_profiles WHERE role = ?`).get(normalizedRole);
    const worktreePath = existing?.worktree_path || proj?.worktrees?.[normalizedRole] || null;
    const orcaWorkspaceId = existing?.orca_workspace_id || null;

    db.prepare(`DELETE FROM member_profiles WHERE role = ?`).run(normalizedRole);
    db.prepare(`DELETE FROM heartbeats WHERE role = ?`).run(normalizedRole);

    const removedRow = db.prepare(`SELECT value FROM meta WHERE key = 'removed_roles'`).get();
    let list = [];
    if (removedRow && removedRow.value) {
      try {
        const parsed = JSON.parse(removedRow.value);
        if (Array.isArray(parsed)) list = parsed;
      } catch {
        list = [];
      }
    }
    if (!list.includes(normalizedRole)) list.push(normalizedRole);
    db.prepare(
      `INSERT INTO meta (key, value, updated_at) VALUES ('removed_roles', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(JSON.stringify(list), nowIso);

    db.prepare(
      `INSERT INTO events (epic_id, task_id, actor_role, actor_source, event_type, payload_json, created_at)
       VALUES (NULL, NULL, 'human', ?, 'MEMBER_REMOVED', ?, ?)`
    ).run(
      actorSource,
      JSON.stringify({ role: normalizedRole, worktree_path: worktreePath }),
      nowIso
    );

    return { role: normalizedRole, worktree_path: worktreePath, orca_workspace_id: orcaWorkspaceId };
  });

  unregisterProjectRoleAtomically(projectId, normalizedRole, { env, now: nowIso });

  let worktreeRemoved = false;
  if (deleteWorktree && removed.worktree_path && proj?.repo_root) {
    worktreeRemoved = safeRemoveGitWorktree(proj.repo_root, removed.worktree_path);
  }

  return {
    deleted: true,
    project_id: projectId,
    role: normalizedRole,
    worktree_path: removed.worktree_path,
    orca_workspace_id: removed.orca_workspace_id,
    worktree_removed: worktreeRemoved,
  };
}

/**
 * Unregisters and removes a team project from Team-Hub registry + local SQLite DB.
 * NEVER deletes the user's primary Git repository.
 */
export async function deleteTeamProject({
  projectId,
  deleteWorktrees = false,
  env = process.env,
  now,
} = {}) {
  if (!projectId) {
    throw new TeamHubError('INVALID_INPUT', 'project_id is required.');
  }
  const nowIso = utcNow(now);
  const reg = readRegistry(env);
  const proj = reg.projects?.[projectId];
  if (!proj) {
    throw new TeamHubError('NOT_FOUND', `Project "${projectId}" not found.`);
  }

  // Collect all known linked worktree paths from both DB and registry before closing DB
  const wtPaths = new Set(Object.values(proj.worktrees || {}).filter(Boolean));
  try {
    const entry = await getProjectDbById(projectId, { env, now: nowIso });
    if (entry) {
      const rows = entry.db.prepare(`SELECT worktree_path FROM member_profiles WHERE worktree_path IS NOT NULL`).all();
      for (const r of rows) {
        if (r.worktree_path) wtPaths.add(r.worktree_path);
      }
    }
  } catch {
    // proceed with unregister even if DB cannot open
  }

  const removedWorktrees = [];
  if (deleteWorktrees && proj.repo_root) {
    for (const wt of wtPaths) {
      if (safeRemoveGitWorktree(proj.repo_root, wt)) {
        removedWorktrees.push(wt);
      }
    }
  }

  unregisterProjectAtomically(projectId, { deleteDb: true, env, now: nowIso });

  return {
    deleted: true,
    project_id: projectId,
    name: proj.name,
    removed_worktrees: removedWorktrees,
  };
}

/**
 * Syncs shared dependency caches (e.g. `node_modules`, monorepo `apps/.../node_modules`, `.venv`,
 * or custom configured paths) from `repo_root` into ALL provisioned worktrees of a project.
 * Optionally persists `mode` ('symlink' | 'clone' | 'off') and `paths[]` into `meta.dep_sync_config`.
 */
export async function syncProjectDependencies({
  projectId,
  mode = null,
  paths = null,
  saveConfig = false,
  recordIfZero = true,
  actorSource = 'orca_panel',
  env = process.env,
  now,
} = {}) {
  if (!projectId) {
    throw new TeamHubError('INVALID_INPUT', 'project_id is required.');
  }
  const nowIso = utcNow(now);
  const reg = readRegistry(env);
  const proj = reg.projects?.[projectId];
  const entry = await getProjectDbById(projectId, { env, now: nowIso });
  if (!entry || !proj) {
    throw new TeamHubError('NOT_FOUND', `Project "${projectId}" not found.`);
  }

  const repoRoot = proj.repo_root;
  const gitCommonDir = proj.git_common_dir || null;
  const override = {};
  if (mode !== null && mode !== undefined) override.mode = mode;
  if (Array.isArray(paths)) override.paths = paths;

  const effectiveCfg = loadDepSyncConfig({
    repoRoot,
    db: entry.db,
    override: Object.keys(override).length ? override : null,
  });

  if (saveConfig || Object.keys(override).length > 0) {
    runImmediateTransaction(entry.db, (db) => {
      db.prepare(
        `INSERT INTO meta (key, value, updated_at) VALUES ('dep_sync_config', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).run(JSON.stringify(effectiveCfg), nowIso);
    });
  }

  // Collect all unique live role worktrees
  const wtByRole = new Map();
  const rows = entry.db
    .prepare(`SELECT role, worktree_path FROM member_profiles WHERE worktree_path IS NOT NULL`)
    .all();
  for (const r of rows) {
    if (r.worktree_path && fs.existsSync(r.worktree_path)) {
      wtByRole.set(r.role, r.worktree_path);
    }
  }
  for (const [role, wt] of Object.entries(proj.worktrees || {})) {
    if (!wtByRole.has(role) && wt && fs.existsSync(wt)) {
      wtByRole.set(role, wt);
    }
  }

  const results = [];
  let totalLinked = 0;
  for (const [role, worktreePath] of wtByRole.entries()) {
    const res = syncWorktreeDependencies({
      repoRoot,
      worktreePath,
      gitCommonDir,
      db: entry.db,
      configOverride: effectiveCfg,
    });
    totalLinked += res.linked.length;
    results.push({ role, ...res });
  }

  if (recordIfZero || totalLinked > 0) {
    runImmediateTransaction(entry.db, (db) => {
      db.prepare(
        `INSERT INTO events (epic_id, task_id, actor_role, actor_source, event_type, payload_json, created_at)
         VALUES (NULL, NULL, 'human', ?, 'WORKTREE_DEPS_SYNCED', ?, ?)`
      ).run(
        actorSource,
        JSON.stringify({
          mode: effectiveCfg.mode,
          worktree_count: results.length,
          total_linked: totalLinked,
          paths: effectiveCfg.paths,
        }),
        nowIso
      );
    });
  }

  return {
    project_id: projectId,
    repo_root: repoRoot,
    config: effectiveCfg,
    worktree_count: results.length,
    total_linked: totalLinked,
    results,
  };
}
