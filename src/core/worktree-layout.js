import { listOrcaProjectWorktrees, setOrcaWorktreeParent } from './catalog.js';
import { isGovernanceRole } from './context-monitor.js';
import { canonicalizePath, getProjectDbById, readRegistry, utcNow } from './db.js';

const projectsUpdatingLayout = new Set();

function matchesBinding(member, worktree) {
  const boundId = member.orca_workspace_id;
  return !boundId || boundId === worktree.id || boundId === `id:${worktree.id}` ||
    (worktree.identity?.key && (boundId === worktree.identity.key || boundId === `identity:${worktree.identity.key}`));
}

export async function applyOrcaWorktreeLayout({ repoPath, members, layout, roles = null, env = process.env }) {
  if (layout !== 'grouped' && layout !== 'flat') throw new Error('工作区层级选项无效。');

  const result = { layout, changed: 0, unchanged: 0, skipped: [], failed: [] };
  const boundMembers = members.filter((member) => member.worktree_path);
  if (boundMembers.length === 0) return result;

  const worktrees = await listOrcaProjectWorktrees({ repoPath, env });
  const byPath = new Map();
  for (const worktree of worktrees) {
    if (!worktree.id || !worktree.path || worktree.isMainWorktree || worktree.isArchived) continue;
    const worktreePath = canonicalizePath(worktree.path);
    const matches = byPath.get(worktreePath) || [];
    matches.push(worktree);
    byPath.set(worktreePath, matches);
  }
  const bindingCounts = new Map();
  for (const member of boundMembers) {
    const boundPath = canonicalizePath(member.worktree_path);
    bindingCounts.set(boundPath, (bindingCounts.get(boundPath) || 0) + 1);
  }

  const selectedRoles = roles ? new Set(roles) : null;
  if (selectedRoles && layout === 'grouped') selectedRoles.add('pm');
  const targets = new Map();
  for (const member of boundMembers) {
    if (selectedRoles && !selectedRoles.has(member.role)) continue;
    const boundPath = canonicalizePath(member.worktree_path);
    const matches = (byPath.get(boundPath) || []).filter((worktree) => matchesBinding(member, worktree));
    if (matches.length !== 1 || bindingCounts.get(boundPath) !== 1) {
      result.skipped.push({ role: member.role, reason: '找不到唯一匹配的 Orca 工作区绑定' });
      continue;
    }
    targets.set(member.role, matches[0]);
  }

  const pm = targets.get('pm');
  let pmReady = false;
  const orderedRoles = ['pm', 'lead', ...[...targets.keys()].filter((role) => !isGovernanceRole(role))];
  for (const role of orderedRoles) {
    const worktree = targets.get(role);
    if (!worktree) continue;
    const needsParent = layout === 'grouped' && !isGovernanceRole(role);
    if (needsParent && !pmReady) {
      result.skipped.push({ role, reason: '总控工作区尚未就绪' });
      continue;
    }
    const parent = needsParent ? pm : null;
    if (worktree.parentWorktreeId === (parent?.id ?? null)) {
      result.unchanged += 1;
    } else {
      try {
        await setOrcaWorktreeParent({ worktree, parent, env });
        result.changed += 1;
      } catch (err) {
        result.failed.push({ role, reason: err.message });
        continue;
      }
    }
    if (role === 'pm') pmReady = true;
  }
  return result;
}

export async function applyProjectWorktreeLayout(projectId, { layout = null, roles = null, env = process.env } = {}) {
  const project = readRegistry(env).projects?.[projectId];
  if (!project?.repo_root) throw new Error('找不到团队项目。');
  const lockKey = project.db_path || project.repo_root;
  if (projectsUpdatingLayout.has(lockKey)) throw new Error('正在更新此项目的工作区层级。');
  projectsUpdatingLayout.add(lockKey);

  try {
    const entry = await getProjectDbById(projectId, { env });
    if (!entry) throw new Error('团队项目账本尚未建立。');
    const members = entry.db.prepare(`
      SELECT role, worktree_path, orca_workspace_id FROM member_profiles WHERE worktree_path IS NOT NULL
    `).all();
    if (members.length === 0) return null;
    const configured = entry.db.prepare(`SELECT value FROM meta WHERE key = 'worktree_layout'`).get();
    const effectiveLayout = layout ?? (configured?.value === 'flat' ? 'flat' : 'grouped');
    const result = await applyOrcaWorktreeLayout({ repoPath: project.repo_root, members, layout: effectiveLayout, roles, env });
    if (layout && result.changed + result.unchanged > 0) {
      entry.db.prepare(`
        INSERT INTO meta (key, value, updated_at) VALUES ('worktree_layout', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(layout, utcNow());
    }
    return result;
  } finally {
    projectsUpdatingLayout.delete(lockKey);
  }
}
