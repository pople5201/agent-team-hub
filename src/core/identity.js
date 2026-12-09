import fs from 'node:fs';
import path from 'node:path';
import { resolveProjectLocation } from './db.js';
import { RESERVED_ROLES, findRoleTemplateMeta } from './templates.js';

/**
 * 3-Level Role Identification with Anti-Spoofing (`防冒充`) and Dynamic Functional Roles.
 *
 * Roles are functional job duties decoupled from LLM vendor/model:
 *   - `lead` (tier: "lead")
 *   - `pm`   (tier: "pm")
 *   - Any valid worker role slug `^[a-z][a-z0-9_]{1,31}$` (tier: "worker"),
 *     e.g. `ui_design`, `frontend`, `backend`, `seo_opt`, `docs_prep`, `ops_release`,
 *     `general_dev`, `collector`, `writer`, custom roles, as well as legacy
 *     `claude_ui`, `codex_be`, `grok_core`, `agy_seo`.
 *
 * Resolution hierarchy:
 *   Level 1 (Authoritative): `<worktree_root>/.agent-role`
 *   Level 2 (Git/Folder):    Current Git branch (`team/<role>`) or worktree folder naming convention
 *   Level 3 (Fallback Env):  `TEAM_HUB_ROLE` environment variable (only if L1 & L2 absent)
 */

export const ROLES = Object.freeze([
  'lead',
  'pm',
  'claude_ui',
  'codex_be',
  'grok_core',
  'agy_seo',
]);

export const WORKER_ROLES = Object.freeze([
  'claude_ui',
  'codex_be',
  'grok_core',
  'agy_seo',
]);

export const AUTONOMOUS_WORKER_ROLES = Object.freeze([
  'claude_ui',
  'codex_be',
  'grok_core',
]);

export const MANUAL_ONLY_ROLES = Object.freeze(['agy_seo']);

export const ROLE_META = Object.freeze({
  lead: {
    role: 'lead',
    tier: 'lead',
    label: '总负责人 (Lead)',
    modelHint: '任意旗舰模型',
    manualOnly: false,
    description: '与你直接沟通定方向、写架构规范与否决决策、裁决死锁、终审并向你汇报。',
  },
  pm: {
    role: 'pm',
    tier: 'pm',
    label: '总控 (PM)',
    modelHint: '任意模型',
    manualOnly: false,
    description: '拆解工单、维护集成分支、验收代码/截图、合并提交并向总负责人汇报。',
  },
  claude_ui: {
    role: 'claude_ui',
    tier: 'worker',
    label: 'UI 审美精修',
    modelHint: '任意模型',
    manualOnly: false,
    description: '高审美 UI 与交互精修。',
  },
  codex_be: {
    role: 'codex_be',
    tier: 'worker',
    label: '后端与代码审查',
    modelHint: '任意模型',
    manualOnly: false,
    description: '后端逻辑、数据流与跨角色只读代码审查。',
  },
  grok_core: {
    role: 'grok_core',
    tier: 'worker',
    label: '综合代码执行',
    modelHint: '任意模型',
    manualOnly: false,
    description: '综合功能实现与批处理执行。',
  },
  agy_seo: {
    role: 'agy_seo',
    tier: 'worker',
    label: '前端脚手架与 SEO (人工前台)',
    modelHint: 'Antigravity',
    manualOnly: true,
    description: '基础前端脚手架与 SEO。硬红线：仅限人工前台交互执行，代码级屏蔽夜间自动循环。',
  },
});

const ROLE_SLUG_RE = /^[a-z][a-z0-9_]{1,31}$/;
const AUTONOMOUS_MODES = new Set(['autonomous', 'cron', 'overnight', 'batch', 'background']);
const AUTONOMOUS_ENV_KEYS = [
  'TEAM_HUB_AUTONOMOUS',
  'TEAM_HUB_CRON',
  'TEAM_HUB_OVERNIGHT',
  'ORCA_AUTOMATION',
  'ORCA_AUTOMATION_ID',
  'ORCA_AUTOMATION_RUN_ID',
];

export class IdentityError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'IdentityError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Normalizes a functional role identifier (converts `-` to `_`, lowercases, rejects reserved names).
 */
export function normalizeRole(raw) {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw).trim().toLowerCase().replace(/-/g, '_');
  if (!cleaned) return null;
  if (RESERVED_ROLES.has(cleaned)) return null;
  if (!ROLE_SLUG_RE.test(cleaned)) return null;
  return cleaned;
}

export function isValidRole(role) {
  return normalizeRole(role) !== null;
}

export function getRoleTier(role) {
  const norm = normalizeRole(role);
  if (!norm) return null;
  if (norm === 'lead') return 'lead';
  if (norm === 'pm') return 'pm';
  return 'worker';
}

export function isWorkerRole(role) {
  return getRoleTier(role) === 'worker';
}

export function getRoleMeta(role) {
  const norm = normalizeRole(role);
  if (!norm) return null;
  if (ROLE_META[norm]) return ROLE_META[norm];
  const tplMeta = findRoleTemplateMeta(norm);
  if (tplMeta) {
    return {
      role: norm,
      tier: tplMeta.tier || getRoleTier(norm),
      label: tplMeta.label || norm,
      modelHint: '自由绑定模型',
      manualOnly: Boolean(tplMeta.manual_only),
      requiresScreenshot: Boolean(tplMeta.requires_screenshot),
      description: tplMeta.description || '',
    };
  }
  return {
    role: norm,
    tier: getRoleTier(norm),
    label: norm,
    modelHint: '自由绑定模型',
    manualOnly: norm === 'agy_seo',
    requiresScreenshot: false,
    description: '自定义团队角色（不限制 Agent 与模型）。',
  };
}

/**
 * Matches canonical branch names or worktree folder names (Level 2).
 * Supports both dynamic functional roles (`team/<role>`, `role/<role>`, `wt-<role>`, `team-<role>`)
 * and legacy role names (`claude-ui`, `codex-be`, `grok-core`, `agy-seo`, `integration/*`).
 */
function inferRoleFromName(name) {
  if (!name || typeof name !== 'string') return null;
  const normalized = name.trim().toLowerCase();
  if (!normalized || normalized.startsWith('detached:')) return null;

  // Branch prefixes: team/<role>, team/<role>/..., role/<role>, wt/<role>
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length >= 2 && (segments[0] === 'team' || segments[0] === 'role' || segments[0] === 'wt')) {
    if (segments[0] === 'team' && segments[1].startsWith('epic-')) {
      return 'pm';
    }
    const segRole = normalizeRole(segments[1]);
    if (segRole) return segRole;
  }
  if (segments[0] === 'integration') {
    return 'pm';
  }

  // Worktree directory naming patterns: `team-<role>`, `wt-<role>`, `wt_<role>`
  const prefixMatch = normalized.match(/^(?:team|wt)[-_]([a-z][a-z0-9_-]{1,31})$/);
  if (prefixMatch) {
    const r = normalizeRole(prefixMatch[1]);
    if (r) return r;
  }

  // Exact known role names (lead, pm, templates, legacy)
  const exactNorm = normalizeRole(normalized);
  if (exactNorm && (ROLE_META[exactNorm] || findRoleTemplateMeta(exactNorm))) {
    return exactNorm;
  }

  // Legacy suffix patterns
  const patterns = [
    { role: 'claude_ui', re: /(?:^|[-_/])claude[-_]ui(?:$|[-_/])/ },
    { role: 'codex_be', re: /(?:^|[-_/])codex[-_]be(?:$|[-_/])/ },
    { role: 'grok_core', re: /(?:^|[-_/])grok[-_]core(?:$|[-_/])/ },
    { role: 'agy_seo', re: /(?:^|[-_/])agy[-_]seo(?:$|[-_/])/ },
    { role: 'lead', re: /(?:^|[-_/])(?:wt[-_])?lead$/ },
    { role: 'pm', re: /(?:^|[-_/])(?:wt[-_])?pm$/ },
  ];
  for (const { role, re } of patterns) {
    if (re.test(normalized)) return role;
  }
  return null;
}

function isTruthyEnv(val) {
  if (val === undefined || val === null) return false;
  const s = String(val).trim().toLowerCase();
  return s !== '' && s !== '0' && s !== 'false' && s !== 'no' && s !== 'off';
}

export function detectExecutionContext({ executionMode, env = process.env } = {}) {
  const triggeredEnvKeys = AUTONOMOUS_ENV_KEYS.filter((k) => isTruthyEnv(env?.[k]));
  const rawMode = executionMode ? String(executionMode).trim().toLowerCase() : '';
  const explicitAutonomous = rawMode !== '' && AUTONOMOUS_MODES.has(rawMode);
  const envAutonomous = triggeredEnvKeys.length > 0;

  if (rawMode && rawMode !== 'interactive' && !AUTONOMOUS_MODES.has(rawMode)) {
    throw new IdentityError(
      'INVALID_EXECUTION_MODE',
      `Unsupported execution_mode "${executionMode}". Expected "interactive" or "autonomous".`,
      { executionMode }
    );
  }

  const isAutonomous = explicitAutonomous || envAutonomous;
  const effectiveMode = isAutonomous
    ? explicitAutonomous
      ? rawMode
      : 'autonomous'
    : rawMode || 'unspecified';

  return {
    requestedMode: rawMode || 'unspecified',
    effectiveMode,
    isAutonomous,
    triggeredEnvKeys,
  };
}

/**
 * Resolves and authenticates the caller's role for a given `worktree_path`.
 */
export function resolveIdentity({ worktreePath, claimedRole, executionMode, env = process.env } = {}) {
  let loc;
  try {
    loc = resolveProjectLocation(worktreePath);
  } catch (err) {
    throw new IdentityError('INVALID_WORKTREE_PATH', err.message, { worktreePath });
  }

  const execCtx = detectExecutionContext({ executionMode, env });

  // Validate optional claimedRole format if provided
  let normalizedClaimed = null;
  if (claimedRole !== undefined && claimedRole !== null && String(claimedRole).trim() !== '') {
    const rawClaimedLower = String(claimedRole).trim().toLowerCase();
    if (rawClaimedLower === 'human') {
      throw new IdentityError(
        'HUMAN_ROLE_FORBIDDEN_IN_MCP',
        'Role "human" is strictly forbidden in agent/MCP identity resolution. Use the Web Board or Orca Panel for human operator actions.',
        { claimedRole }
      );
    }
    normalizedClaimed = normalizeRole(claimedRole);
    if (!normalizedClaimed) {
      throw new IdentityError(
        'INVALID_ROLE',
        `Invalid claimed_role "${claimedRole}". Role slug must match ^[a-z][a-z0-9_]{1,31}$ and not be reserved.`,
        { claimedRole }
      );
    }
  }

  // Parse optional env TEAM_HUB_ROLE
  const rawEnvRole = env && env.TEAM_HUB_ROLE ? String(env.TEAM_HUB_ROLE).trim() : '';
  let normalizedEnvRole = null;
  if (rawEnvRole) {
    if (rawEnvRole.toLowerCase() === 'human') {
      throw new IdentityError(
        'HUMAN_ROLE_FORBIDDEN_IN_MCP',
        'TEAM_HUB_ROLE="human" is strictly forbidden for agent/MCP processes.',
        { envRole: rawEnvRole }
      );
    }
    normalizedEnvRole = normalizeRole(rawEnvRole);
    if (!normalizedEnvRole) {
      throw new IdentityError(
        'INVALID_ROLE',
        `Invalid TEAM_HUB_ROLE environment value "${rawEnvRole}".`,
        { envRole: rawEnvRole }
      );
    }
  }

  let resolvedRole = null;
  let source = null;

  // Level 1: `<worktreeRoot>/.agent-role` (Highest Authority)
  const roleFilePath = path.join(loc.worktreeRoot, '.agent-role');
  if (fs.existsSync(roleFilePath)) {
    const fileContent = fs.readFileSync(roleFilePath, 'utf8').trim();
    if (fileContent.toLowerCase() === 'human') {
      throw new IdentityError(
        'HUMAN_ROLE_FORBIDDEN_IN_MCP',
        `Role "human" is forbidden in ${roleFilePath}.`,
        { roleFilePath, fileContent }
      );
    }
    const parsedFileRole = normalizeRole(fileContent);
    if (!parsedFileRole) {
      throw new IdentityError(
        'IDENTITY_INVALID_ROLE_FILE',
        `Invalid role "${fileContent}" in ${roleFilePath}. Must match ^[a-z][a-z0-9_]{1,31}$.`,
        { roleFilePath, fileContent }
      );
    }
    resolvedRole = parsedFileRole;
    source = 'worktree_file';
  }

  // Level 2: Git branch or worktree folder naming convention
  if (!resolvedRole) {
    const branchRole = inferRoleFromName(loc.branch);
    if (branchRole) {
      resolvedRole = branchRole;
      source = 'git_branch';
    } else {
      const dirRole = inferRoleFromName(path.basename(loc.worktreeRoot));
      if (dirRole) {
        resolvedRole = dirRole;
        source = 'worktree_dir';
      }
    }
  }

  // Level 3: Process env TEAM_HUB_ROLE (Fallback only when L1 & L2 absent)
  if (!resolvedRole && normalizedEnvRole) {
    resolvedRole = normalizedEnvRole;
    source = 'env';
  }

  // Reject unidentifiable worktrees (never allow raw claimedRole to self-grant privilege)
  if (!resolvedRole) {
    throw new IdentityError(
      'IDENTITY_UNKNOWN',
      `Cannot determine agent role for worktree "${loc.worktreeRoot}". Create "${roleFilePath}" (e.g. via Orca Panel 1-click setup or init-worktrees.sh), use a team/<role> branch, or set TEAM_HUB_ROLE.`,
      { worktreeRoot: loc.worktreeRoot, branch: loc.branch }
    );
  }

  // Anti-spoofing check 1: claimedRole must never contradict authoritative resolvedRole
  if (normalizedClaimed && normalizedClaimed !== resolvedRole) {
    throw new IdentityError(
      'IDENTITY_MISMATCH',
      `Role spoofing blocked: worktree "${loc.worktreeRoot}" is bound to "${resolvedRole}" (${source}), cannot act as "${normalizedClaimed}".`,
      { resolvedRole, source, claimedRole: normalizedClaimed, worktreeRoot: loc.worktreeRoot }
    );
  }

  // Anti-spoofing check 2: TEAM_HUB_ROLE env var must never override L1/L2 binding
  if (source !== 'env' && normalizedEnvRole && normalizedEnvRole !== resolvedRole) {
    throw new IdentityError(
      'IDENTITY_MISMATCH',
      `Role spoofing blocked: TEAM_HUB_ROLE="${normalizedEnvRole}" conflicts with worktree binding "${resolvedRole}" (${source}) at "${loc.worktreeRoot}".`,
      { resolvedRole, source, envRole: normalizedEnvRole, worktreeRoot: loc.worktreeRoot }
    );
  }

  const meta = getRoleMeta(resolvedRole);
  return {
    role: resolvedRole,
    tier: meta.tier,
    label: meta.label,
    manualOnly: meta.manualOnly,
    source,
    projectId: loc.projectId,
    projectName: loc.name,
    repoRoot: loc.repoRoot,
    worktreeRoot: loc.worktreeRoot,
    branch: loc.branch,
    executionMode: execCtx.effectiveMode,
    requestedExecutionMode: execCtx.requestedMode,
    isAutonomous: execCtx.isAutonomous,
    triggeredEnvKeys: execCtx.triggeredEnvKeys,
  };
}
