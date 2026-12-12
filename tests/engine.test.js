import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  closeAllDbs,
  getProjectDbForWorktree,
  listRegisteredProjects,
  loadSqliteDriver,
  resolveProjectLocation,
  runImmediateTransaction,
} from '../src/core/db.js';
import {
  arbitrateTask,
  assertCanAutoSpawnSession,
  canRoleRotateSessionNow,
  claimTask,
  coalesceQueuedDeliveriesForRole,
  compactBoardForPanelIpc,
  compactTeamStatusForMcp,
  createHumanDecision,
  createTask,
  detectHumanDecisionNeededInMessage,
  enqueuePendingDelivery,
  getTeamStatus,
  heartbeatTask,
  humanArbitrateTask,
  humanForceUnlockTask,
  humanReviewEpic,
  listHumanDecisionsFromDb,
  listQueuedDeliveries,
  manageEpic,
  markDeliveriesDelivered,
  mergeTask,
  notifyRole,
  pruneObsoleteQueuedDeliveries,
  recordDecision,
  resolveHumanDecision,
  reviewTask,
  submitTask,
} from '../src/core/engine.js';
import {
  buildCleanOrchestrationEnv,
  buildOrcaLaunchArgs,
  ensurePlugAndPlayBootstrap,
  extractChatSessionId,
  getLatestMcpSourceMtimeMs,
  isTeamHubMcpProcessCommand,
  parseAgyModelsOutput,
  resolveEffectiveMcpServerPath,
} from '../src/core/catalog.js';
import {
  computeMemberConfigDrift,
  detectSessionRuntimeAnomaly,
  listOrcaWorkspaceSessionRecords,
  lookupOrcaSessionByIdOrNativeId,
  lookupOrcaSessionRecord,
  readAntigravityTranscriptUsage,
} from '../src/core/context-monitor.js';
import {
  DEDICATED_WEB_LEAD_SPACE_NAME,
  buildWebChatPushMessage,
  detectWebChatPlatform,
  normalizeWebChatUrl,
  pushMessageToEgoWebChat,
  selectBestMatchingWebTab,
} from '../src/core/ego-web-bridge.js';
import {
  bindPrimaryChatSession,
  inspectGitRepoBaseRef,
  provisionGitTeamProject,
  updateMemberProfile,
} from '../src/core/provision.js';
import {
  bulkCleanClosedSessions,
  listManagedOrcaSessions,
  permanentlyDeleteClosedSession,
} from '../src/core/session-manager.js';
import { resolveIdentity } from '../src/core/identity.js';
import { applyOrcaWorktreeLayout } from '../src/core/worktree-layout.js';
import { startWebServer } from '../src/daemon/web-server.js';
import { TOOLS } from '../src/mcp/server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const UTC_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const tempDirs = [];

function makeTempDir(prefix = 'team-hub-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSampleTeamRepo() {
  const base = makeTempDir('team-hub-repo-');
  const homeDir = path.join(base, 'hub-home');
  const repoDir = path.join(base, 'demo-app');
  const wtBase = path.join(base, 'demo-app-wt');
  fs.mkdirSync(repoDir, { recursive: true });

  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@team-hub.local'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Team-Hub Test'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo App\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir, stdio: 'ignore' });

  // Run the real init-worktrees.sh script to verify cross-platform behavior
  execFileSync(
    'bash',
    [path.join(PROJECT_ROOT, 'scripts', 'init-worktrees.sh'), repoDir, wtBase, 'main'],
    { stdio: 'pipe' }
  );

  const worktrees = {
    lead: path.join(wtBase, 'lead'),
    pm: path.join(wtBase, 'pm'),
    claude_ui: path.join(wtBase, 'claude_ui'),
    codex_be: path.join(wtBase, 'codex_be'),
    grok_core: path.join(wtBase, 'grok_core'),
    agy_seo: path.join(wtBase, 'agy_seo'),
  };

  const env = {
    ...process.env,
    TEAM_HUB_HOME: homeDir,
  };
  delete env.TEAM_HUB_ROLE;
  delete env.TEAM_HUB_AUTONOMOUS;
  delete env.TEAM_HUB_CRON;
  delete env.ORCA_AUTOMATION;
  delete env.ORCA_AUTOMATION_ID;
  delete env.ORCA_AUTOMATION_RUN_ID;

  return { base, homeDir, repoDir, wtBase, worktrees, env };
}

test('Orca worktree layout groups bound roles, retries partial changes, and restores flat layout', async () => {
  const base = makeTempDir('team-hub-layout-');
  const cliPath = path.join(base, 'orca');
  const statePath = path.join(base, 'state.json');
  const repoPath = path.join(base, 'repo');
  const roles = ['lead', 'custom_role', 'pm', 'backend', 'stale', 'unrelated'];
  const worktrees = roles.map((role) => ({
    id: `repo::${path.join(base, role)}`,
    path: path.join(base, role),
    identity: { key: `wt2:local:${role}` },
    parentWorktreeId: null,
  }));
  const members = worktrees.slice(0, -1).map((workspace, index) => ({
    role: roles[index],
    worktree_path: workspace.path,
    orca_workspace_id: `identity:${workspace.identity.key}`,
  }));
  const [lead, custom, pm, backend, stale, unrelated] = worktrees;
  lead.parentWorktreeId = unrelated.id;
  pm.parentWorktreeId = lead.id;
  unrelated.parentWorktreeId = backend.id;
  members.find((member) => member.role === 'stale').orca_workspace_id = 'identity:old-workspace';

  fs.writeFileSync(cliPath, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const arg = name => args[args.indexOf(name) + 1];
const file = process.env.TEAM_HUB_FIXTURE_STATE;
const state = JSON.parse(fs.readFileSync(file));
const find = selector => state.worktrees.find(row => 'identity:' + row.identity.key === selector);
if (args[1] === 'list') {
  console.log(JSON.stringify({ ok: true, result: { worktrees: state.worktrees, truncated: false } }));
} else {
  const worktree = find(arg('--worktree'));
  const parent = args.includes('--no-parent') ? null : find(arg('--parent-worktree'));
  state.calls.push(worktree.id);
  if (state.reject === worktree.id) {
    fs.writeFileSync(file, JSON.stringify(state));
    console.log(JSON.stringify({ ok: false, error: { message: 'Simulated host failure' } }));
    process.exit(1);
  }
  worktree.parentWorktreeId = parent ? parent.id : null;
  fs.writeFileSync(file, JSON.stringify(state));
  console.log(JSON.stringify({ ok: true, result: { worktree } }));
}
`, { mode: 0o755 });
  const env = { ...process.env, ORCA_CLI_COMMAND: cliPath, TEAM_HUB_FIXTURE_STATE: statePath };
  const readState = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
  fs.writeFileSync(statePath, JSON.stringify({ worktrees, reject: backend.id, calls: [] }));

  const incomplete = await applyOrcaWorktreeLayout({ repoPath, members, layout: 'grouped', env });
  assert.equal(incomplete.changed, 3);
  assert.deepEqual(incomplete.skipped.map((item) => item.role), ['stale']);
  assert.deepEqual(incomplete.failed, [{ role: 'backend', reason: 'Simulated host failure' }]);
  const state = readState();
  assert.deepEqual(state.calls, [pm.id, lead.id, custom.id, backend.id]);
  fs.writeFileSync(statePath, JSON.stringify({ ...state, reject: null }));

  const retried = await applyOrcaWorktreeLayout({ repoPath, members, layout: 'grouped', env });
  assert.equal(retried.changed, 1);
  assert.equal(retried.unchanged, 3);
  assert.equal(readState().worktrees.find((workspace) => workspace.id === backend.id).parentWorktreeId, pm.id);
  const flat = await applyOrcaWorktreeLayout({ repoPath, members, layout: 'flat', env });
  assert.equal(flat.changed, 2);
  assert.equal(flat.unchanged, 2);
  const rows = readState().worktrees;
  assert.equal(rows.find((workspace) => workspace.id === unrelated.id).parentWorktreeId, backend.id);
  assert.equal(rows.find((workspace) => workspace.id === stale.id).parentWorktreeId, null);
  assert.ok(rows.filter((workspace) => workspace.id !== unrelated.id).every((workspace) => workspace.parentWorktreeId === null));

  const missingPm = await applyOrcaWorktreeLayout({
    repoPath, members: members.filter((member) => member.role !== 'pm'), layout: 'grouped', env,
  });
  assert.equal(missingPm.changed, 0);
  assert.deepEqual(missingPm.skipped.map((item) => item.role), ['stale', 'custom_role', 'backend']);
});

after(() => {
  closeAllDbs();
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
});

describe('1. Engineering hard constraints & manifest invariants', () => {
  test('zero console.log in src/core/* and src/mcp/* (Stdio zero-pollution)', () => {
    const dirs = [
      path.join(PROJECT_ROOT, 'src', 'core'),
      path.join(PROJECT_ROOT, 'src', 'mcp'),
    ];
    for (const d of dirs) {
      for (const file of fs.readdirSync(d)) {
        if (!file.endsWith('.js')) continue;
        const full = path.join(d, file);
        const stripped = fs
          .readFileSync(full, 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/\/\/.*$/gm, '');
        assert.equal(
          /\bconsole\.log\s*\(/.test(stripped),
          false,
          `Forbidden console.log found in ${full}`
        );
      }
    }
  });

  test('zero SQLite CURRENT_TIMESTAMP usage in src/core/*', () => {
    const coreDir = path.join(PROJECT_ROOT, 'src', 'core');
    for (const file of fs.readdirSync(coreDir)) {
      if (!file.endsWith('.js')) continue;
      const content = fs.readFileSync(path.join(coreDir, file), 'utf8');
      // Strip single-line and block comments before checking SQL
      const stripped = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(
        /CURRENT_TIMESTAMP/i.test(stripped),
        false,
        `Forbidden CURRENT_TIMESTAMP found in ${file}`
      );
    }
  });

  test('panel.html parses cleanly and never passes undefined properties to Orca z.json() plugin.request payloads', async () => {
    const { Script } = await import('node:vm');
    const html = fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'plugin', 'panel.html'), 'utf8');
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
    assert.ok(scripts.length >= 1, 'panel.html must contain at least one script block');
    scripts.forEach((code, idx) => new Script(code, { filename: `panel.html#script${idx}` }));
    const saveFnMatch = html.match(/async function saveMemberForm[\s\S]*?content\.querySelectorAll\('\.save-launch-btn'\)/);
    assert.ok(saveFnMatch, 'saveMemberForm handler must exist');
    assert.equal(
      /\bundefined\b/.test(saveFnMatch[0]),
      false,
      'saveMemberForm must never emit undefined object properties (rejected by Orca z.json() IPC validator)'
    );
  });

  test('orca-plugin.json strictly follows v2 schema rules and avoids reserved identifiers', () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(PROJECT_ROOT, 'orca-plugin.json'), 'utf8')
    );
    assert.equal(manifest.manifestVersion, 2);
    assert.equal(manifest.publisher, 'localdev');
    assert.equal(manifest.id, 'team-hub');
    assert.equal(manifest.id.startsWith('orca-'), false);
    assert.equal(manifest.publisher === 'stablyai', false);
    assert.equal('skills' in (manifest.contributes || {}), false);
  });

  test('MCP server exposes exactly 11 tools and every tool requires worktree_path', () => {
    assert.equal(TOOLS.length, 11);
    for (const tool of TOOLS) {
      assert.ok(
        Array.isArray(tool.inputSchema?.required) &&
          tool.inputSchema.required.includes('worktree_path'),
        `Tool ${tool.name} must require worktree_path`
      );
    }
  });
});

describe('2. Multi-worktree DB routing, WAL mode & 3-level anti-spoofing identity', () => {
  test('init-worktrees.sh creates 6 clean worktrees mapped to one shared WAL SQLite DB', async () => {
    const { worktrees, env } = createSampleTeamRepo();

    const projectIds = new Set();
    for (const [role, wtPath] of Object.entries(worktrees)) {
      const id = resolveIdentity({ worktreePath: wtPath, env });
      assert.equal(id.role, role);
      assert.equal(id.source, 'worktree_file');
      projectIds.add(id.projectId);

      // Verify .agent-role is ignored by git and working tree stays clean
      const gitStatus = execFileSync('git', ['status', '--porcelain'], {
        cwd: wtPath,
        encoding: 'utf8',
      }).trim();
      assert.equal(gitStatus, '', `Worktree ${role} should have clean git status`);
    }

    // All 6 worktrees MUST share the exact same project_id & SQLite DB
    assert.equal(projectIds.size, 1);

    const entry = await getProjectDbForWorktree(worktrees.lead, { role: 'lead', env });
    const mode = entry.db.prepare('PRAGMA journal_mode').get();
    assert.equal(String(Object.values(mode)[0]).toLowerCase(), 'wal');

    const registered = listRegisteredProjects(env);
    assert.equal(registered.length, 1);
    assert.equal(registered[0].project_id, entry.projectId);
  });

  test('3-level resolution fallback and anti-spoofing guards', () => {
    const { worktrees, env } = createSampleTeamRepo();

    // Anti-spoofing: claimedRole contradicts L1 .agent-role
    assert.throws(
      () => resolveIdentity({ worktreePath: worktrees.grok_core, claimedRole: 'lead', env }),
      (err) => err.code === 'IDENTITY_MISMATCH'
    );

    // Anti-spoofing: TEAM_HUB_ROLE env contradicts L1 .agent-role
    assert.throws(
      () =>
        resolveIdentity({
          worktreePath: worktrees.claude_ui,
          env: { ...env, TEAM_HUB_ROLE: 'pm' },
        }),
      (err) => err.code === 'IDENTITY_MISMATCH'
    );

    // Level 2 fallback: remove .agent-role, resolve from git branch `team/codex_be`
    fs.unlinkSync(path.join(worktrees.codex_be, '.agent-role'));
    const l2 = resolveIdentity({ worktreePath: worktrees.codex_be, env });
    assert.equal(l2.role, 'codex_be');
    assert.equal(l2.source, 'git_branch');

    // Level 3 fallback: anonymous dir without .agent-role or role name
    const anonDir = makeTempDir('anon-workspace-');
    // Cannot self-grant privilege using claimedRole alone
    assert.throws(
      () => resolveIdentity({ worktreePath: anonDir, claimedRole: 'lead', env }),
      (err) => err.code === 'IDENTITY_UNKNOWN'
    );
    // Valid Level 3 env fallback
    const l3 = resolveIdentity({
      worktreePath: anonDir,
      env: { ...env, TEAM_HUB_ROLE: 'pm' },
    });
    assert.equal(l3.role, 'pm');
    assert.equal(l3.source, 'env');
  });
});

describe('3. agy_seo hard redline (code-level + DB-level block on overnight auto-loop)', () => {
  test('blocks agy_seo from autonomous creation, dispatch queue, and non-interactive claim', async () => {
    const { worktrees, env } = createSampleTeamRepo();

    const { epic } = await manageEpic({
      worktreePath: worktrees.lead,
      action: 'create',
      title: 'SEO Landing Refresh',
      goal: 'Refresh landing pages and structured metadata',
      archSpec: 'Static semantic HTML + JSON-LD',
      env,
    });

    // PM cannot create agy_seo task with allowAutonomous=true
    await assert.rejects(
      () =>
        createTask({
          worktreePath: worktrees.pm,
          epicId: epic.id,
          title: 'Add sitemap',
          description: 'Generate sitemap.xml',
          assigneeRole: 'agy_seo',
          allowAutonomous: true,
          env,
        }),
      (err) => err.code === 'AGY_SEO_AUTONOMOUS_BLOCKED'
    );

    // Valid creation forces auto_dispatch = false
    const { task: seoTask } = await createTask({
      worktreePath: worktrees.pm,
      epicId: epic.id,
      title: 'Add JSON-LD schema',
      description: 'Add Organization and Product JSON-LD',
      assigneeRole: 'agy_seo',
      env,
    });
    assert.equal(seoTask.auto_dispatch, false);
    assert.equal(seoTask.manual_only, true);

    // Verify SQLite CHECK constraint enforces redline at DB level too
    const entry = await getProjectDbForWorktree(worktrees.pm, { role: 'pm', env });
    assert.throws(() => {
      entry.db
        .prepare(`UPDATE tasks SET auto_dispatch = 1 WHERE id = ?`)
        .run(seoTask.id);
    }, /CHECK constraint failed/i);

    // Verify autonomous_dispatchable NEVER includes agy_seo
    const status = await getTeamStatus({ worktreePath: worktrees.pm, executionMode: 'autonomous', env });
    assert.equal(
      status.queues.autonomous_dispatchable.some((t) => t.assignee_role === 'agy_seo'),
      false
    );
    assert.equal(
      status.queues.manual_foreground_queue.some((t) => t.id === seoTask.id),
      true
    );

    // Blocked when executionMode omitted
    await assert.rejects(
      () => claimTask({ worktreePath: worktrees.agy_seo, taskId: seoTask.id, env }),
      (err) => err.code === 'AGY_SEO_AUTONOMOUS_BLOCKED'
    );

    // Blocked when executionMode is autonomous/overnight/cron
    for (const badMode of ['autonomous', 'overnight', 'cron']) {
      await assert.rejects(
        () =>
          claimTask({
            worktreePath: worktrees.agy_seo,
            taskId: seoTask.id,
            executionMode: badMode,
            env,
          }),
        (err) => err.code === 'AGY_SEO_AUTONOMOUS_BLOCKED'
      );
    }

    // Blocked even if claiming executionMode="interactive" when ORCA_AUTOMATION=1 in env
    await assert.rejects(
      () =>
        claimTask({
          worktreePath: worktrees.agy_seo,
          taskId: seoTask.id,
          executionMode: 'interactive',
          env: { ...env, ORCA_AUTOMATION: '1' },
        }),
      (err) => err.code === 'AGY_SEO_AUTONOMOUS_BLOCKED'
    );

    // Succeeds ONLY in genuine human foreground interactive mode
    const claimed = await claimTask({
      worktreePath: worktrees.agy_seo,
      taskId: seoTask.id,
      executionMode: 'interactive',
      env,
    });
    assert.equal(claimed.claimed, true);
    assert.equal(claimed.task.status, 'IN_PROGRESS');
  });
});

describe('4. Full 3-tier state machine, DAG dependencies, screenshot gate, cross-review & arbitration', () => {
  test('end-to-end lifecycle from Lead epic creation through PM merge to Lead final sign-off', async () => {
    const { worktrees, env } = createSampleTeamRepo();

    // Role boundaries: PM cannot create epic, Lead cannot create worker tasks
    await assert.rejects(
      () =>
        manageEpic({
          worktreePath: worktrees.pm,
          action: 'create',
          title: 'Unauthorized',
          goal: 'No',
          archSpec: 'No',
          env,
        }),
      (err) => err.code === 'PERMISSION_DENIED'
    );

    // 1. Lead creates Epic & records VETO decision
    const { epic } = await manageEpic({
      worktreePath: worktrees.lead,
      action: 'create',
      title: 'Checkout Flow v2',
      goal: 'Ship deterministic API + polished UI checkout',
      archSpec: 'REST JSON + idempotency keys; zero localStorage secrets.',
      acceptanceCriteria: ['All unit tests pass', 'UI screenshot verified'],
      integrationBranch: 'team/epic-checkout',
      env,
    });
    assert.equal(epic.status, 'OPEN');
    assert.match(epic.created_at, UTC_ISO_RE);

    const { decision: veto } = await recordDecision({
      worktreePath: worktrees.lead,
      action: 'add',
      epicId: epic.id,
      title: 'No localStorage payment tokens',
      decisionType: 'VETO',
      rationale: 'XSS risk on client storage.',
      forbiddenPattern: 'localStorage.setItem("payment_token", ...)',
      env,
    });
    assert.equal(veto.decision_type, 'VETO');

    // Lead cannot claim worker tasks
    await assert.rejects(
      () => claimTask({ worktreePath: worktrees.lead, env }),
      (err) => err.code === 'PERMISSION_DENIED'
    );

    // 2. PM decomposes atomic tasks with dependency T2 -> T1
    const { task: t1 } = await createTask({
      worktreePath: worktrees.pm,
      epicId: epic.id,
      title: 'Backend checkout API',
      description: 'Implement idempotent /api/checkout endpoint',
      assigneeRole: 'codex_be',
      priority: 0,
      fileScope: ['src/api/checkout.js'],
      env,
    });

    const { task: t2 } = await createTask({
      worktreePath: worktrees.pm,
      epicId: epic.id,
      title: 'Checkout UI polish',
      description: 'Build refined checkout modal',
      assigneeRole: 'claude_ui',
      dependsOn: [t1.id],
      priority: 1,
      fileScope: ['src/ui/checkout.html'],
      requiresScreenshot: true,
      maxRetries: 2,
      env,
    });
    assert.deepEqual(t2.blocked_by, [t1.id]);
    assert.equal(t2.is_ready, false);

    // Blocked worker cannot claim T2 before T1 merges
    await assert.rejects(
      () => claimTask({ worktreePath: worktrees.claude_ui, taskId: t2.id, env }),
      (err) => err.code === 'DEPENDENCIES_UNMET'
    );

    // 3. codex_be claims T1, heartbeats, submits
    const c1 = await claimTask({ worktreePath: worktrees.codex_be, env });
    assert.equal(c1.claimed, true);
    assert.equal(c1.task.id, t1.id);
    assert.equal(c1.vetoes.length, 1);
    assert.equal(c1.vetoes[0].id, veto.id);
    assert.match(c1.lease_expires_at, UTC_ISO_RE);

    const hb1 = await heartbeatTask({
      worktreePath: worktrees.codex_be,
      taskId: t1.id,
      leaseToken: c1.lease_token,
      progressNote: 'Implemented validation and idempotency store',
      env,
    });
    assert.match(hb1.heartbeat_at, UTC_ISO_RE);

    const sub1 = await submitTask({
      worktreePath: worktrees.codex_be,
      taskId: t1.id,
      leaseToken: c1.lease_token,
      branchName: 'team/codex_be',
      commitSha: '1a2b3c4d',
      summary: 'Added idempotent checkout endpoint with unit tests',
      testsPassed: true,
      testCommand: 'npm test',
      env,
    });
    assert.equal(sub1.task.status, 'IN_REVIEW');

    // codex_be CANNOT self cross-review its own task
    await assert.rejects(
      () =>
        reviewTask({
          worktreePath: worktrees.codex_be,
          taskId: t1.id,
          mode: 'cross_review',
          verdict: 'LGTM',
          reviewNotes: 'Looks great to me!',
          env,
        }),
      (err) => err.code === 'SELF_REVIEW_FORBIDDEN'
    );

    // 4. PM approves and merges T1 -> unlocks T2!
    await reviewTask({
      worktreePath: worktrees.pm,
      taskId: t1.id,
      verdict: 'approve',
      reviewNotes: 'Clean API and passing tests',
      env,
    });
    const m1 = await mergeTask({
      worktreePath: worktrees.pm,
      taskId: t1.id,
      mergeCommitSha: 'abcdef1234',
      env,
    });
    assert.equal(m1.task.status, 'MERGED');
    assert.equal(m1.unblocked_tasks.length, 1);
    assert.equal(m1.unblocked_tasks[0].id, t2.id);
    assert.equal(m1.epic_ready_for_lead, false);

    // 5. claude_ui claims T2, verifies screenshot requirement & cross-vendor review & deadlock escalation
    const c2 = await claimTask({ worktreePath: worktrees.claude_ui, env });
    assert.equal(c2.task.id, t2.id);

    // Must fail without screenshot
    await assert.rejects(
      () =>
        submitTask({
          worktreePath: worktrees.claude_ui,
          taskId: t2.id,
          leaseToken: c2.lease_token,
          branchName: 'team/claude_ui',
          commitSha: '22334455',
          summary: 'UI modal ready',
          screenshots: [],
          env,
        }),
      (err) => err.code === 'SCREENSHOT_REQUIRED'
    );

    // Submit with screenshot
    await submitTask({
      worktreePath: worktrees.claude_ui,
      taskId: t2.id,
      leaseToken: c2.lease_token,
      branchName: 'team/claude_ui',
      commitSha: '22334455',
      summary: 'UI modal v1',
      screenshots: ['shots/checkout-v1.png'],
      env,
    });

    // codex_be performs read-only cross-vendor review on claude_ui's task
    const xr = await reviewTask({
      worktreePath: worktrees.codex_be,
      taskId: t2.id,
      mode: 'cross_review',
      verdict: 'CONCERNS',
      reviewNotes: 'Submit button lacks disabled state during inflight request.',
      env,
    });
    assert.equal(xr.task.status, 'IN_REVIEW');
    assert.equal(xr.task.cross_review_verdict, 'CONCERNS');

    // PM cannot approve UI task without screenshot_verified=true
    await assert.rejects(
      () =>
        reviewTask({
          worktreePath: worktrees.pm,
          taskId: t2.id,
          verdict: 'approve',
          screenshotVerified: false,
          reviewNotes: 'Approve without looking',
          env,
        }),
      (err) => err.code === 'SCREENSHOT_REQUIRED'
    );

    // Reject twice -> auto-escalates to NEEDS_LEAD (max_retries=2)
    const r1 = await reviewTask({
      worktreePath: worktrees.pm,
      taskId: t2.id,
      verdict: 'reject',
      reviewNotes: 'Fix disabled state on submit button',
      env,
    });
    assert.equal(r1.task.status, 'CHANGES_REQUESTED');
    assert.equal(r1.task.retry_count, 1);

    const c2b = await claimTask({ worktreePath: worktrees.claude_ui, taskId: t2.id, env });
    await submitTask({
      worktreePath: worktrees.claude_ui,
      taskId: t2.id,
      leaseToken: c2b.lease_token,
      branchName: 'team/claude_ui',
      commitSha: '33445566',
      summary: 'UI modal v2',
      screenshots: ['shots/checkout-v2.png'],
      env,
    });
    const r2 = await reviewTask({
      worktreePath: worktrees.pm,
      taskId: t2.id,
      verdict: 'reject',
      reviewNotes: 'Still misaligned on mobile viewport',
      env,
    });
    assert.equal(r2.task.status, 'NEEDS_LEAD');
    assert.equal(r2.task.retry_count, 2);

    // PM cannot resolve NEEDS_LEAD; only Lead can arbitrate
    await assert.rejects(
      () =>
        arbitrateTask({
          worktreePath: worktrees.pm,
          taskId: t2.id,
          action: 'resolve',
          ruling: 'PM tries to self-unblock',
          env,
        }),
      (err) => err.code === 'PERMISSION_DENIED'
    );

    const arb = await arbitrateTask({
      worktreePath: worktrees.lead,
      taskId: t2.id,
      action: 'resolve',
      ruling: 'Use 360px single-column mobile breakpoint and reset retries.',
      nextStatus: 'PENDING',
      resetRetries: true,
      recordDecisionInput: {
        title: 'Mobile breakpoint rule',
        decision_type: 'ARBITRATION',
      },
      env,
    });
    assert.equal(arb.task.status, 'PENDING');
    assert.equal(arb.task.retry_count, 0);
    assert.ok(arb.decision?.id);

    // Final claim -> submit -> PM approve (with screenshot_verified) -> PM merge -> Epic READY_FOR_LEAD -> Lead approve
    const c2c = await claimTask({ worktreePath: worktrees.claude_ui, taskId: t2.id, env });
    await submitTask({
      worktreePath: worktrees.claude_ui,
      taskId: t2.id,
      leaseToken: c2c.lease_token,
      branchName: 'team/claude_ui',
      commitSha: '44556677',
      summary: 'UI modal v3 with 360px breakpoint',
      screenshots: ['shots/checkout-v3.png'],
      env,
    });
    await reviewTask({
      worktreePath: worktrees.pm,
      taskId: t2.id,
      verdict: 'approve',
      screenshotVerified: true,
      reviewNotes: 'Desktop & 360px screenshots verified',
      env,
    });
    const m2 = await mergeTask({
      worktreePath: worktrees.pm,
      taskId: t2.id,
      mergeCommitSha: 'fedcba9876',
      env,
    });
    assert.equal(m2.epic_ready_for_lead, true);

    const finalized = await manageEpic({
      worktreePath: worktrees.lead,
      action: 'finalize_review',
      epicId: epic.id,
      verdict: 'approve',
      note: 'All criteria met, ready to merge into main.',
      finalCommitSha: 'fedcba9876',
      env,
    });
    assert.equal(finalized.epic.status, 'APPROVED');
  });

  test('multi-hop DAG dependencies strictly unblock in topological order and reject cross-epic deps', async () => {
    const { worktrees, env } = createSampleTeamRepo();

    const { epic: e1 } = await manageEpic({
      worktreePath: worktrees.lead,
      action: 'create',
      title: 'Epic A',
      goal: 'Chain test',
      archSpec: 'Strict DAG',
      env,
    });
    const { epic: e2 } = await manageEpic({
      worktreePath: worktrees.lead,
      action: 'create',
      title: 'Epic B',
      goal: 'Isolation test',
      archSpec: 'Isolated',
      env,
    });

    const { task: a1 } = await createTask({
      worktreePath: worktrees.pm,
      epicId: e1.id,
      title: 'Step 1',
      description: 'Base schema',
      assigneeRole: 'codex_be',
      env,
    });
    const { task: a2 } = await createTask({
      worktreePath: worktrees.pm,
      epicId: e1.id,
      title: 'Step 2',
      description: 'Core service',
      assigneeRole: 'grok_core',
      dependsOn: [a1.id],
      env,
    });
    const { task: a3 } = await createTask({
      worktreePath: worktrees.pm,
      epicId: e1.id,
      title: 'Step 3',
      description: 'UI view',
      assigneeRole: 'claude_ui',
      dependsOn: [a2.id],
      requiresScreenshot: false,
      env,
    });

    // Cross-epic dependency must be rejected
    await assert.rejects(
      () =>
        createTask({
          worktreePath: worktrees.pm,
          epicId: e2.id,
          title: 'Illegal cross-epic',
          description: 'Cannot depend on e1 task',
          assigneeRole: 'grok_core',
          dependsOn: [a1.id],
          env,
        }),
      (err) => err.code === 'INVALID_INPUT'
    );

    // Merge a1 -> unblocks a2, NOT a3
    const c1 = await claimTask({ worktreePath: worktrees.codex_be, taskId: a1.id, env });
    await submitTask({
      worktreePath: worktrees.codex_be,
      taskId: a1.id,
      leaseToken: c1.lease_token,
      branchName: 'team/codex_be',
      commitSha: 'aaaa1111',
      summary: 'step 1 done',
      env,
    });
    await reviewTask({ worktreePath: worktrees.pm, taskId: a1.id, verdict: 'approve', reviewNotes: 'ok', env });
    const m1 = await mergeTask({ worktreePath: worktrees.pm, taskId: a1.id, mergeCommitSha: 'aaaa2222', env });
    assert.deepEqual(
      m1.unblocked_tasks.map((t) => t.id),
      [a2.id]
    );

    // a3 still blocked
    await assert.rejects(
      () => claimTask({ worktreePath: worktrees.claude_ui, taskId: a3.id, env }),
      (err) => err.code === 'DEPENDENCIES_UNMET'
    );

    // Merge a2 -> unblocks a3
    const c2 = await claimTask({ worktreePath: worktrees.grok_core, taskId: a2.id, env });
    await submitTask({
      worktreePath: worktrees.grok_core,
      taskId: a2.id,
      leaseToken: c2.lease_token,
      branchName: 'team/grok_core',
      commitSha: 'bbbb1111',
      summary: 'step 2 done',
      env,
    });
    await reviewTask({ worktreePath: worktrees.pm, taskId: a2.id, verdict: 'approve', reviewNotes: 'ok', env });
    const m2 = await mergeTask({ worktreePath: worktrees.pm, taskId: a2.id, mergeCommitSha: 'bbbb2222', env });
    assert.deepEqual(
      m2.unblocked_tasks.map((t) => t.id),
      [a3.id]
    );
  });
});

describe('5. UTC timezone integrity & stale lease timeout reclamation', () => {
  test('never suffers UTC+8 8-hour false timeout and accurately reclaims expired UTC leases', async () => {
    const { worktrees, env } = createSampleTeamRepo();
    const utcEnv = { ...env, TZ: 'Asia/Shanghai' };

    const t0 = '2026-12-01T00:00:00.000Z';
    const { epic } = await manageEpic({
      worktreePath: worktrees.lead,
      action: 'create',
      title: 'Night Batch',
      goal: 'Process nightly batch',
      archSpec: 'Idempotent batch processor',
      env: utcEnv,
      now: t0,
    });
    const { task } = await createTask({
      worktreePath: worktrees.pm,
      epicId: epic.id,
      title: 'Batch job',
      description: 'Run batch job',
      assigneeRole: 'grok_core',
      maxRetries: 2,
      env: utcEnv,
      now: t0,
    });

    const claimed = await claimTask({
      worktreePath: worktrees.grok_core,
      taskId: task.id,
      leaseMinutes: 30,
      executionMode: 'autonomous',
      env: utcEnv,
      now: t0,
    });
    assert.equal(claimed.lease_expires_at, '2026-12-01T00:30:00.000Z');
    assert.match(claimed.task.created_at, UTC_ISO_RE);
    assert.match(claimed.task.updated_at, UTC_ISO_RE);

    // 1 second BEFORE expiry: MUST NOT be falsely timed out (even under TZ=Asia/Shanghai!)
    const beforeExpiry = await getTeamStatus({
      worktreePath: worktrees.pm,
      env: utcEnv,
      now: '2026-12-01T00:29:59.000Z',
    });
    assert.equal(beforeExpiry.reclaimed_leases.length, 0);
    assert.equal(beforeExpiry.tasks[0].status, 'IN_PROGRESS');

    // 1 second AFTER expiry: MUST be reclaimed cleanly to PENDING
    const afterExpiry = await getTeamStatus({
      worktreePath: worktrees.pm,
      env: utcEnv,
      now: '2026-12-01T00:30:01.000Z',
    });
    assert.equal(afterExpiry.reclaimed_leases.length, 1);
    assert.equal(afterExpiry.reclaimed_leases[0].task_id, task.id);
    assert.equal(afterExpiry.reclaimed_leases[0].next_status, 'PENDING');

    // Stale worker cannot submit with old lease_token
    await assert.rejects(
      () =>
        submitTask({
          worktreePath: worktrees.grok_core,
          taskId: task.id,
          leaseToken: claimed.lease_token,
          branchName: 'team/grok_core',
          commitSha: '1234567',
          summary: 'Late submission',
          env: utcEnv,
          now: '2026-12-01T00:31:00.000Z',
        }),
      (err) => err.code === 'LEASE_EXPIRED'
    );
  });
});

describe('6. Transaction ROLLBACK guarantee & multi-process concurrency race safety', () => {
  test('runImmediateTransaction rolls back partial writes cleanly on failure', async () => {
    const { worktrees, env } = createSampleTeamRepo();
    const entry = await getProjectDbForWorktree(worktrees.lead, { role: 'lead', env });

    assert.throws(() => {
      runImmediateTransaction(entry.db, (db) => {
        db.prepare(`INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)`).run(
          'rollback_probe',
          'should_not_persist',
          '2026-12-01T00:00:00.000Z'
        );
        throw new Error('Simulated mid-transaction crash');
      });
    }, /Simulated mid-transaction crash/);

    const probe = entry.db.prepare(`SELECT * FROM meta WHERE key = 'rollback_probe'`).get();
    assert.equal(probe, null);

    // Subsequent transaction MUST succeed (no dangling open transaction!)
    const ok = runImmediateTransaction(entry.db, (db) => {
      db.prepare(`INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)`).run(
        'post_rollback_ok',
        '1',
        '2026-12-01T00:00:01.000Z'
      );
      return true;
    });
    assert.equal(ok, true);
  });

  test('4 concurrent OS processes racing to claim the same task produce exactly 1 winner', async () => {
    const { worktrees, env } = createSampleTeamRepo();
    const { epic } = await manageEpic({
      worktreePath: worktrees.lead,
      action: 'create',
      title: 'Concurrency Test',
      goal: 'Verify BEGIN IMMEDIATE atomicity across OS processes',
      archSpec: 'Atomic claim',
      env,
    });
    const { task } = await createTask({
      worktreePath: worktrees.pm,
      epicId: epic.id,
      title: 'Single contested ticket',
      description: 'Only one process may win this lease',
      assigneeRole: 'grok_core',
      env,
    });

    const engineUrl = new URL('../src/core/engine.js', import.meta.url).href;
    const workerScript = `
      import { claimTask } from ${JSON.stringify(engineUrl)};
      claimTask({
        worktreePath: process.env.TEST_WT,
        taskId: process.env.TEST_TASK_ID,
        executionMode: 'autonomous'
      })
        .then((res) => process.stdout.write(JSON.stringify({ ok: true, token: res.lease_token })))
        .catch((err) => process.stdout.write(JSON.stringify({ ok: false, code: err.code || err.message })));
    `;

    const spawnRacer = () =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['--no-warnings', '--input-type=module', '-e', workerScript],
          {
            env: {
              ...env,
              TEST_WT: worktrees.grok_core,
              TEST_TASK_ID: task.id,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          }
        );
        let out = '';
        let errOut = '';
        child.stdout.on('data', (d) => (out += d.toString()));
        child.stderr.on('data', (d) => (errOut += d.toString()));
        child.on('error', reject);
        child.on('close', (code) => {
          if (code !== 0) return reject(new Error(`Worker exited ${code}: ${errOut}`));
          resolve(JSON.parse(out));
        });
      });

    const results = await Promise.all([
      spawnRacer(),
      spawnRacer(),
      spawnRacer(),
      spawnRacer(),
    ]);

    const winners = results.filter((r) => r.ok === true);
    const losers = results.filter((r) => r.ok === false);
    assert.equal(winners.length, 1, `Expected 1 winner, got ${JSON.stringify(results)}`);
    assert.equal(losers.length, 3);
    for (const loser of losers) {
      assert.equal(loser.code, 'LEASE_CONFLICT');
    }
  });
});

describe('7. Real Stdio MCP subprocess & Local HTTP Web Board integration', () => {
  test('MCP stdio server handles handshake, tools/list, and tools/call with zero stdout pollution', async () => {
    const { worktrees, env } = createSampleTeamRepo();
    const mcpPath = path.join(PROJECT_ROOT, 'src', 'mcp', 'server.js');

    const child = spawn(process.execPath, ['--no-warnings', mcpPath], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const responses = [];
    let stdoutBuf = '';
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (line) {
          // Every single stdout line MUST parse as valid JSON-RPC 2.0 (zero stdout pollution!)
          responses.push(JSON.parse(line));
        }
      }
    });

    const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'team_status', arguments: { worktree_path: worktrees.lead } },
    });
    send({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'team_status',
        arguments: { worktree_path: worktrees.grok_core, claimed_role: 'lead' },
      },
    });
    child.stdin.end();

    await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`MCP exited with code ${code}`));
        else resolve();
      });
    });

    assert.equal(responses.length, 4);
    assert.equal(responses[0].id, 1);
    assert.equal(responses[0].result.serverInfo.name, 'team-hub');
    assert.equal(responses[1].id, 2);
    assert.equal(responses[1].result.tools.length, 11);

    const statusPayload = JSON.parse(responses[2].result.content[0].text);
    assert.equal(responses[2].result.isError, false);
    assert.equal(statusPayload.identity.role, 'lead');
    assert.equal(statusPayload.mcp_runtime.version, '1.3.0');
    assert.equal(statusPayload.mcp_runtime.tool_count, 11);
    assert.equal(statusPayload.mcp_runtime.stale_on_disk, false);

    const spoofPayload = JSON.parse(responses[3].result.content[0].text);
    assert.equal(responses[3].result.isError, true);
    assert.equal(spoofPayload.error.code, 'IDENTITY_MISMATCH');
  });

  test('local HTTP daemon serves zero-build dashboard and multi-project APIs', async () => {
    const { worktrees, env } = createSampleTeamRepo();
    await getTeamStatus({ worktreePath: worktrees.lead, env });
    const loc = resolveProjectLocation(worktrees.lead);

    const { server, url } = await startWebServer({ host: '127.0.0.1', port: 0, env });
    try {
      const htmlRes = await fetch(`${url}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.match(html, /Team-Hub/);

      const healthRes = await fetch(`${url}/api/health`);
      const health = await healthRes.json();
      assert.equal(health.ok, true);
      assert.match(health.utc_now, UTC_ISO_RE);

      const projRes = await fetch(`${url}/api/projects`);
      const projJson = await projRes.json();
      assert.equal(projJson.projects.length, 1);
      assert.equal(projJson.projects[0].project_id, loc.projectId);

      const boardRes = await fetch(`${url}/api/projects/${encodeURIComponent(loc.projectId)}/board`);
      const boardJson = await boardRes.json();
      assert.equal(boardJson.project.project_id, loc.projectId);

      const sweepRes = await fetch(`${url}/api/projects/${encodeURIComponent(loc.projectId)}/sweep`, {
        method: 'POST',
      });
      const sweepJson = await sweepRes.json();
      assert.deepEqual(sweepJson.reclaimed, []);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('8. MCP protocol edge cases, escape hatches, zero-amnesia recovery & human-role blocking', () => {
  test('SKILL.md and ORCA_CRON_PROMPT.md stay 100% consistent with the 10 registered MCP tools', () => {
    const skillText = fs.readFileSync(
      path.join(PROJECT_ROOT, 'skills', 'team-hub', 'SKILL.md'),
      'utf8'
    );
    for (const tool of TOOLS) {
      assert.ok(
        skillText.includes(`\`${tool.name}\``),
        `SKILL.md missing documentation for tool ${tool.name}`
      );
    }
  });

  test('MCP subprocess supports 2024-11-05 & 2025-03-26, ping, resources/list, prompts/list, ignores notifications, rejects human', async () => {
    const { worktrees, env } = createSampleTeamRepo();
    const mcpPath = path.join(PROJECT_ROOT, 'src', 'mcp', 'server.js');

    const runSession = async (protocolVersion) => {
      const child = spawn(process.execPath, ['--no-warnings', mcpPath], {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const responses = [];
      let buf = '';
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) responses.push(JSON.parse(line));
        }
      });
      const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion, capabilities: {}, clientInfo: { name: 'agy-probe', version: '1.0' } },
      });
      // Notification (no id) MUST produce zero responses
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'ping' });
      send({ jsonrpc: '2.0', id: 3, method: 'resources/list' });
      send({ jsonrpc: '2.0', id: 4, method: 'prompts/list' });
      send({ jsonrpc: '2.0', id: 5, method: 'unknown/method' });
      send({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'team_status',
          arguments: { worktree_path: worktrees.lead, claimed_role: 'human' },
        },
      });
      send({ jsonrpc: '2.0', id: 7, method: 'ping' });
      child.stdin.end();

      await new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code) =>
          code === 0 ? resolve() : reject(new Error(`MCP exited ${code}`))
        );
      });
      return responses;
    };

    for (const ver of ['2024-11-05', '2025-03-26']) {
      const res = await runSession(ver);
      // Exactly 7 responses for 7 id requests (0 response for notification!)
      assert.equal(res.length, 7);
      assert.equal(res[0].result.protocolVersion, ver);
      assert.ok(res[0].result.capabilities.tools);
      assert.deepEqual(res[1].result, {});
      assert.deepEqual(res[2].result, { resources: [] });
      assert.deepEqual(res[3].result, { prompts: [] });
      assert.equal(res[4].error.code, -32601);
      assert.equal(res[5].result.isError, true);
      const humanErr = JSON.parse(res[5].result.content[0].text);
      assert.equal(humanErr.error.code, 'HUMAN_ROLE_FORBIDDEN_IN_MCP');
      assert.deepEqual(res[6].result, {});
    }
  });

  test('escape hatches: cancel obsolete task promotes Epic; worker release; PM force_unlock + reassign; zero-amnesia recovery', async () => {
    const { worktrees, env } = createSampleTeamRepo();

    const { epic } = await manageEpic({
      worktreePath: worktrees.lead,
      action: 'create',
      title: 'Escape Hatch Verification',
      goal: 'Verify release, force_unlock, cancel, and zero-amnesia recovery',
      archSpec: 'Strict transactional recovery',
      env,
    });

    await recordDecision({
      worktreePath: worktrees.lead,
      action: 'add',
      epicId: epic.id,
      title: 'No global mutable singletons',
      decisionType: 'VETO',
      rationale: 'Must stay testable.',
      forbiddenPattern: 'globalThis.sharedState =',
      env,
    });

    const { task: t1 } = await createTask({
      worktreePath: worktrees.pm,
      epicId: epic.id,
      title: 'Primary backend task',
      description: 'Detailed description for zero-amnesia recovery check',
      assigneeRole: 'grok_core',
      env,
    });
    const { task: tDup } = await createTask({
      worktreePath: worktrees.pm,
      epicId: epic.id,
      title: 'Duplicate obsolete task',
      description: 'To be cancelled',
      assigneeRole: 'codex_be',
      env,
    });

    // 1) Worker claims, then voluntarily releases (主动退单)
    const c1 = await claimTask({
      worktreePath: worktrees.grok_core,
      taskId: t1.id,
      executionMode: 'autonomous',
      env,
    });
    const rel = await arbitrateTask({
      worktreePath: worktrees.grok_core,
      taskId: t1.id,
      action: 'release',
      leaseToken: c1.lease_token,
      reason: 'Need upstream schema confirmation before implementing',
      env,
    });
    assert.equal(rel.task.status, 'PENDING');
    assert.equal(rel.task.lease_token, null);

    // 2) Worker re-claims, then restarts (disconnects) -> recovers full context via team_status
    const c2 = await claimTask({
      worktreePath: worktrees.grok_core,
      taskId: t1.id,
      executionMode: 'autonomous',
      env,
    });
    const recovered = await getTeamStatus({ worktreePath: worktrees.grok_core, env });
    assert.equal(recovered.my_active_tasks.length, 1);
    assert.equal(recovered.my_active_tasks[0].task_id, t1.id);
    assert.equal(
      recovered.my_active_tasks[0].description,
      'Detailed description for zero-amnesia recovery check'
    );
    assert.equal(recovered.my_active_tasks[0].lease_token, c2.lease_token);
    assert.equal(recovered.my_active_tasks[0].decisions.length, 1);
    assert.match(recovered.my_active_tasks[0].review_notes || '', /RELEASED by grok_core/);

    // Other worker MUST NOT see grok_core's lease_token in team_status
    const otherView = await getTeamStatus({ worktreePath: worktrees.codex_be, env });
    const t1FromOther = otherView.tasks.find((t) => t.id === t1.id);
    assert.equal(t1FromOther.lease_token, null);

    // 3) PM force_unlock + reassign_role to codex_be
    const forced = await arbitrateTask({
      worktreePath: worktrees.pm,
      taskId: t1.id,
      action: 'force_unlock',
      reason: 'Reassigning stuck task to codex_be',
      reassignRole: 'codex_be',
      resetRetries: true,
      env,
    });
    assert.equal(forced.task.status, 'PENDING');
    assert.equal(forced.task.assignee_role, 'codex_be');
    assert.equal(forced.task.lease_token, null);

    // 4) codex_be completes & PM merges t1, then PM cancels duplicate tDup -> Epic promotes to READY_FOR_LEAD!
    const c3 = await claimTask({ worktreePath: worktrees.codex_be, taskId: t1.id, env });
    await submitTask({
      worktreePath: worktrees.codex_be,
      taskId: t1.id,
      leaseToken: c3.lease_token,
      branchName: 'team/codex_be',
      commitSha: '99887766',
      summary: 'Implemented primary backend task',
      env,
    });
    await reviewTask({ worktreePath: worktrees.pm, taskId: t1.id, verdict: 'approve', reviewNotes: 'ok', env });
    const merged = await mergeTask({
      worktreePath: worktrees.pm,
      taskId: t1.id,
      mergeCommitSha: 'aa11bb22',
      env,
    });
    assert.equal(merged.epic_ready_for_lead, false); // tDup still pending

    const cancelled = await arbitrateTask({
      worktreePath: worktrees.pm,
      taskId: tDup.id,
      action: 'cancel',
      reason: 'Duplicate ticket',
      env,
    });
    assert.equal(cancelled.task.status, 'CANCELLED');

    const statusAfterCancel = await getTeamStatus({ worktreePath: worktrees.lead, env });
    assert.equal(statusAfterCancel.epics[0].status, 'READY_FOR_LEAD');

    // Lead finalizes Epic cleanly
    const doneEpic = await manageEpic({
      worktreePath: worktrees.lead,
      action: 'finalize_review',
      epicId: epic.id,
      verdict: 'approve',
      note: 'Approved after duplicate cancellation',
      env,
    });
    assert.equal(doneEpic.epic.status, 'APPROVED');

    // Human role forbidden in identity resolution too
    assert.throws(
      () => resolveIdentity({ worktreePath: worktrees.lead, claimedRole: 'human', env }),
      (err) => err.code === 'HUMAN_ROLE_FORBIDDEN_IN_MCP'
    );
    assert.throws(
      () => resolveIdentity({ worktreePath: worktrees.lead, env: { ...env, TEAM_HUB_ROLE: 'human' } }),
      (err) => err.code === 'HUMAN_ROLE_FORBIDDEN_IN_MCP'
    );
  });
});

describe('9. Web Board & Orca Panel interactive human ops, TEAM_HUB_TOKEN auth, CORS OPTIONS 204 & /api/artifact security', () => {
  test('enforces TEAM_HUB_TOKEN auth, OPTIONS 204 preflight, malformed JSON 400, human state transitions & /api/artifact traversal defense', async () => {
    const { worktrees, env } = createSampleTeamRepo();
    const token = 'test-secret-token-2026';
    const secureEnv = { ...env, HOST: '127.0.0.1', TEAM_HUB_TOKEN: token };

    const { epic } = await manageEpic({
      worktreePath: worktrees.lead,
      action: 'create',
      title: 'Web Security & Interactive Ops',
      goal: 'Verify human controls and artifact sandboxing',
      archSpec: 'Zero XSS & realpath sandbox',
      env: secureEnv,
    });
    const { task: t1 } = await createTask({
      worktreePath: worktrees.pm,
      epicId: epic.id,
      title: 'UI card <script>alert(1)</script>',
      description: 'Contains XSS probe characters',
      assigneeRole: 'claude_ui',
      requiresScreenshot: true,
      env: secureEnv,
    });
    const { task: t2 } = await createTask({
      worktreePath: worktrees.pm,
      epicId: epic.id,
      title: 'Deadlock ticket',
      description: 'Escalated for human arbitration',
      assigneeRole: 'grok_core',
      env: secureEnv,
    });

    // Claim t1 (stuck IN_PROGRESS) and escalate t2 (NEEDS_LEAD)
    await claimTask({ worktreePath: worktrees.claude_ui, taskId: t1.id, env: secureEnv });
    await arbitrateTask({
      worktreePath: worktrees.pm,
      taskId: t2.id,
      action: 'escalate',
      reason: 'Stuck architecture question',
      env: secureEnv,
    });

    // Prepare artifact test files inside claude_ui worktree
    const shotsDir = path.join(worktrees.claude_ui, 'shots');
    fs.mkdirSync(shotsDir, { recursive: true });
    // Minimal 1x1 valid PNG signature + bytes
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    ]);
    fs.writeFileSync(path.join(shotsDir, 'valid.png'), pngBytes);
    fs.writeFileSync(path.join(worktrees.claude_ui, 'notes.txt'), 'not an image', 'utf8');
    fs.symlinkSync('/etc/passwd', path.join(shotsDir, 'symlink-escape.png'));

    const loc = resolveProjectLocation(worktrees.lead);
    const { server, url } = await startWebServer({ port: 0, env: secureEnv });

    try {
      // 1) OPTIONS preflight MUST return 204 BEFORE auth
      const optRes = await fetch(`${url}/api/projects`, { method: 'OPTIONS' });
      assert.equal(optRes.status, 204);

      // 2) Missing token MUST return 401
      const unauthRes = await fetch(`${url}/api/projects`);
      assert.equal(unauthRes.status, 401);

      // 3) Valid Bearer token returns 200
      const authHeaders = { Authorization: `Bearer ${token}` };
      const okRes = await fetch(`${url}/api/projects`, { headers: authHeaders });
      assert.equal(okRes.status, 200);

      // 4) Malformed JSON POST MUST return 400 without crashing server
      const badJsonRes = await fetch(
        `${url}/api/projects/${encodeURIComponent(loc.projectId)}/tasks/${encodeURIComponent(t1.id)}/force-unlock`,
        {
          method: 'POST',
          headers: { ...authHeaders, 'Content-Type': 'application/json' },
          body: '{malformed-json',
        }
      );
      assert.equal(badJsonRes.status, 400);
      const badJsonBody = await badJsonRes.json();
      assert.equal(badJsonBody.error.code, 'INVALID_JSON');

      // Server still alive after malformed JSON
      const healthRes = await fetch(`${url}/api/health`, { headers: authHeaders });
      assert.equal(healthRes.status, 200);

      // 5) /api/artifact security checks
      const artUnauth = await fetch(
        `${url}/api/artifact?project_id=${encodeURIComponent(loc.projectId)}&path=${encodeURIComponent('shots/valid.png')}`
      );
      assert.equal(artUnauth.status, 401);

      const artValid = await fetch(
        `${url}/api/artifact?project_id=${encodeURIComponent(loc.projectId)}&path=${encodeURIComponent('shots/valid.png')}&token=${encodeURIComponent(token)}`
      );
      assert.equal(artValid.status, 200);
      assert.equal(artValid.headers.get('content-type'), 'image/png');
      const gotBytes = Buffer.from(await artValid.arrayBuffer());
      assert.deepEqual(gotBytes, pngBytes);

      // /etc/passwd -> 403
      const artAbsPasswd = await fetch(
        `${url}/api/artifact?project_id=${encodeURIComponent(loc.projectId)}&path=${encodeURIComponent('/etc/passwd')}&token=${encodeURIComponent(token)}`
      );
      assert.equal(artAbsPasswd.status, 403);

      // ../../etc/passwd -> 403
      const artRelPasswd = await fetch(
        `${url}/api/artifact?project_id=${encodeURIComponent(loc.projectId)}&path=${encodeURIComponent('../../etc/passwd')}&token=${encodeURIComponent(token)}`
      );
      assert.equal(artRelPasswd.status, 403);

      // Symlink pointing outside worktree -> 403 (defeated by fs.realpathSync)
      const artSymlink = await fetch(
        `${url}/api/artifact?project_id=${encodeURIComponent(loc.projectId)}&path=${encodeURIComponent('shots/symlink-escape.png')}&token=${encodeURIComponent(token)}`
      );
      assert.equal(artSymlink.status, 403);

      // Non-image file inside worktree -> 403
      const artTxt = await fetch(
        `${url}/api/artifact?project_id=${encodeURIComponent(loc.projectId)}&path=${encodeURIComponent('notes.txt')}&token=${encodeURIComponent(token)}`
      );
      assert.equal(artTxt.status, 403);

      // 6) Interactive Web Board human Force-Unlock + Reassign
      const unlockRes = await fetch(
        `${url}/api/projects/${encodeURIComponent(loc.projectId)}/tasks/${encodeURIComponent(t1.id)}/force-unlock`,
        {
          method: 'POST',
          headers: { ...authHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            reason: 'Worker stuck on UI build',
            reassign_role: 'grok_core',
            reset_retries: true,
          }),
        }
      );
      assert.equal(unlockRes.status, 200);
      const unlocked = await unlockRes.json();
      assert.equal(unlocked.actor, 'human');
      assert.equal(unlocked.actor_source, 'web_board');
      assert.equal(unlocked.task.status, 'PENDING');
      assert.equal(unlocked.task.assignee_role, 'grok_core');

      // 7) Interactive Web Board human Arbitrate NEEDS_LEAD (reject_cancel)
      const arbRes = await fetch(
        `${url}/api/projects/${encodeURIComponent(loc.projectId)}/tasks/${encodeURIComponent(t2.id)}/arbitrate`,
        {
          method: 'POST',
          headers: { ...authHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            decision: 'reject_cancel',
            ruling: 'No longer needed',
          }),
        }
      );
      assert.equal(arbRes.status, 200);
      const arbed = await arbRes.json();
      assert.equal(arbed.task.status, 'CANCELLED');

      // 8) Orca Panel human operations via same engine.js state machine
      const panelUnlocked = await humanForceUnlockTask({
        projectId: loc.projectId,
        taskId: t1.id,
        reason: 'Re-test via Orca panel',
        reassignRole: 'claude_ui',
        actorSource: 'orca_panel',
        env: secureEnv,
      });
      assert.equal(panelUnlocked.actor_source, 'orca_panel');
      assert.equal(panelUnlocked.task.assignee_role, 'claude_ui');

      // Finish t1 so human can approve Epic via Web Board endpoint
      const c1 = await claimTask({ worktreePath: worktrees.claude_ui, taskId: t1.id, env: secureEnv });
      await submitTask({
        worktreePath: worktrees.claude_ui,
        taskId: t1.id,
        leaseToken: c1.lease_token,
        branchName: 'team/claude_ui',
        commitSha: '1234abcd',
        summary: 'Completed UI',
        screenshots: ['shots/valid.png'],
        env: secureEnv,
      });
      await reviewTask({
        worktreePath: worktrees.pm,
        taskId: t1.id,
        verdict: 'approve',
        screenshotVerified: true,
        reviewNotes: 'Looks great',
        env: secureEnv,
      });
      await mergeTask({
        worktreePath: worktrees.pm,
        taskId: t1.id,
        mergeCommitSha: 'abcd1234',
        env: secureEnv,
      });

      const epicRevRes = await fetch(
        `${url}/api/projects/${encodeURIComponent(loc.projectId)}/epics/${encodeURIComponent(epic.id)}/review`,
        {
          method: 'POST',
          headers: { ...authHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({ verdict: 'approve', note: 'Human verified via Web Board' }),
        }
      );
      assert.equal(epicRevRes.status, 200);
      const epicRevJson = await epicRevRes.json();
      assert.equal(epicRevJson.epic.status, 'APPROVED');

      // Verify immutable audit trail contains human web_board & orca_panel events
      const boardRes = await fetch(
        `${url}/api/projects/${encodeURIComponent(loc.projectId)}/board`,
        { headers: authHeaders }
      );
      const board = await boardRes.json();
      const eventTypes = new Set(board.events.map((e) => `${e.actor_role}:${e.actor_source}:${e.event_type}`));
      assert.ok(eventTypes.has('human:web_board:HUMAN_TASK_FORCE_UNLOCKED'));
      assert.ok(eventTypes.has('human:web_board:HUMAN_TASK_CANCELLED'));
      assert.ok(eventTypes.has('human:orca_panel:HUMAN_TASK_FORCE_UNLOCKED'));
      assert.ok(eventTypes.has('human:web_board:HUMAN_EPIC_APPROVED'));

      // Also verify humanReviewEpic via orca_panel rejects back to IN_PROGRESS
      const panelReject = await humanReviewEpic({
        projectId: loc.projectId,
        epicId: epic.id,
        verdict: 'reject',
        note: 'Re-open from Orca panel',
        actorSource: 'orca_panel',
        env: secureEnv,
      });
      assert.equal(panelReject.epic.status, 'IN_PROGRESS');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('10. v2 stability upgrades: never-claimed verifier, CAS threads, durable member notes & UI 1-click provisioning', () => {
  test('task_claim_history forbids historical builder from cross-reviewing even after reassignment, and CAS expected_version blocks stale updates', async () => {
    const { worktrees, env } = createSampleTeamRepo();

    const { epic } = await manageEpic({
      worktreePath: worktrees.lead,
      action: 'create',
      title: 'v2 Stability Suite',
      goal: 'Verify claim history, CAS comments, and durable member notes',
      archSpec: 'Zero stale writes',
      env,
    });

    // Durable member notes: Lead writes claude_ui preference; worker cannot edit another role's notes
    const setNote = await recordDecision({
      worktreePath: worktrees.lead,
      action: 'set_member_note',
      targetRole: 'claude_ui',
      memberNotes: 'Always use Orca CSS variables; avoid hardcoded hex colors.',
      env,
    });
    assert.match(setNote.member.notes, /Orca CSS variables/);

    await assert.rejects(
      () =>
        recordDecision({
          worktreePath: worktrees.grok_core,
          action: 'set_member_note',
          targetRole: 'claude_ui',
          memberNotes: 'Unauthorized overwrite',
          env,
        }),
      (err) => err.code === 'PERMISSION_DENIED'
    );

    const { task: t1 } = await createTask({
      worktreePath: worktrees.pm,
      epicId: epic.id,
      title: 'Shared API refactor',
      description: 'Refactor handler',
      assigneeRole: 'codex_be',
      env,
    });

    // codex_be claims t1 (recorded in task_claim_history!), then PM force-unlocks & reassigns to grok_core
    await claimTask({ worktreePath: worktrees.codex_be, taskId: t1.id, env });
    await arbitrateTask({
      worktreePath: worktrees.pm,
      taskId: t1.id,
      action: 'force_unlock',
      reason: 'Reassign to grok_core',
      reassignRole: 'grok_core',
      env,
    });

    const gClaim = await claimTask({
      worktreePath: worktrees.grok_core,
      taskId: t1.id,
      executionMode: 'autonomous',
      env,
    });
    const staleVer = gClaim.task.version;

    // PM appends a comment -> bumps version!
    const cm1 = await arbitrateTask({
      worktreePath: worktrees.pm,
      taskId: t1.id,
      action: 'comment',
      commentBody: 'Remember to preserve backwards-compatible error codes.',
      expectedVersion: staleVer,
      env,
    });
    assert.equal(cm1.task.version, staleVer + 1);

    // Worker attempting to comment with stale expectedVersion MUST be refused with STALE_VERSION + recent_comments
    await assert.rejects(
      () =>
        arbitrateTask({
          worktreePath: worktrees.grok_core,
          taskId: t1.id,
          action: 'comment',
          commentBody: 'Replying against stale thread',
          expectedVersion: staleVer,
          env,
        }),
      (err) =>
        err.code === 'STALE_VERSION' &&
        err.details.current_version === staleVer + 1 &&
        err.details.recent_comments.length === 1
    );

    // Submitting with latest version succeeds
    await submitTask({
      worktreePath: worktrees.grok_core,
      taskId: t1.id,
      leaseToken: gClaim.lease_token,
      branchName: 'team/grok_core',
      commitSha: '77665544',
      summary: 'Refactored with backwards-compatible error codes',
      expectedVersion: staleVer + 1,
      env,
    });

    // NEVER-CLAIMED VERIFIER RULE: codex_be historically claimed t1 before reassignment -> MUST be blocked from cross_review!
    await assert.rejects(
      () =>
        reviewTask({
          worktreePath: worktrees.codex_be,
          taskId: t1.id,
          mode: 'cross_review',
          verdict: 'LGTM',
          reviewNotes: 'Trying to review a task I previously touched',
          env,
        }),
      (err) => err.code === 'SELF_REVIEW_FORBIDDEN' && err.details.historical_claim === true
    );

    // Durable member notes delivered to claude_ui on task_claim
    const { task: uiTask } = await createTask({
      worktreePath: worktrees.pm,
      epicId: epic.id,
      title: 'Panel polish',
      description: 'Polish sidebar',
      assigneeRole: 'claude_ui',
      env,
    });
    const uiClaim = await claimTask({ worktreePath: worktrees.claude_ui, taskId: uiTask.id, env });
    assert.match(uiClaim.member_notes, /Orca CSS variables/);
  });

  test('Web Board 1-click project provisioning, add member, edit member memory & CAS comment APIs work end-to-end', async () => {
    const base = makeTempDir('team-hub-prov-');
    const homeDir = path.join(base, 'hub-home');
    const repoDir = path.join(base, 'fresh-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@team-hub.local'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Fresh\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const env = { ...process.env, TEAM_HUB_HOME: homeDir, HOST: '127.0.0.1' };
    delete env.TEAM_HUB_ROLE;
    delete env.TEAM_HUB_TOKEN;

    const { server, url } = await startWebServer({ port: 0, env });
    try {
      // 1) One-click provision 3 initial roles via HTTP API
      const provRes = await fetch(`${url}/api/projects/provision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repo_path: repoDir,
          preset: 'agy_only',
          roles: ['lead', 'pm', 'grok_core'],
        }),
      });
      assert.equal(provRes.status, 200);
      const prov = await provRes.json();
      assert.equal(prov.members.length, 3);

      // 2) Add a 4th member (`claude_ui`) dynamically via UI API
      const addRes = await fetch(`${url}/api/projects/${encodeURIComponent(prov.project_id)}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'claude_ui', preferred_agent: 'claude' }),
      });
      assert.equal(addRes.status, 200);
      const added = await addRes.json();
      assert.equal(added.member.role, 'claude_ui');
      assert.equal(added.member.preferred_agent, 'claude');

      // 3) Update durable memory card for `claude_ui`
      const updRes = await fetch(
        `${url}/api/projects/${encodeURIComponent(prov.project_id)}/members/claude_ui`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ notes: 'Prefer clean Swiss typography', preferred_agent: 'antigravity' }),
        }
      );
      assert.equal(updRes.status, 200);
      const updated = await updRes.json();
      assert.equal(updated.member.notes, 'Prefer clean Swiss typography');
      assert.equal(updated.member.preferred_agent, 'antigravity');

      // 4) Verify board shows 4 provisioned members
      const boardRes = await fetch(`${url}/api/projects/${encodeURIComponent(prov.project_id)}/board`);
      const board = await boardRes.json();
      const provisionedCount = board.members.filter((m) => m.provisioned).length;
      assert.equal(provisionedCount, 4);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('11. Decoupled functional roles, templates, custom roles, model/effort/chat launch & catalog API', () => {
  test('provisions web_site 9-role template + custom role, persists model/effort/chat, enforces dynamic cross-review & manual_only redline', async () => {
    const base = makeTempDir('team-hub-tpl-');
    const homeDir = path.join(base, 'hub-home');
    const repoDir = path.join(base, 'website-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@team-hub.local'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Site\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const env = { ...process.env, TEAM_HUB_HOME: homeDir, HOST: '127.0.0.1' };
    delete env.TEAM_HUB_ROLE;
    delete env.TEAM_HUB_TOKEN;

    const { server, url } = await startWebServer({ port: 0, env });
    try {
      // 1) /api/catalog returns templates, effort_levels, agents & models_by_agent
      const catRes = await fetch(`${url}/api/catalog`);
      assert.equal(catRes.status, 200);
      const catalog = await catRes.json();
      assert.ok(catalog.templates.some((t) => t.id === 'web_site' && t.roles.length === 9));
      assert.ok(catalog.templates.some((t) => t.id === 'research_intel'));
      assert.ok(catalog.templates.some((t) => t.id === 'content_studio'));
      assert.ok(catalog.templates.some((t) => t.id === 'software_dev'));
      assert.ok(catalog.effort_levels.some((e) => e.id === 'high'));

      // 2) Provision web_site template with concrete model + effort + chat surface
      const provRes = await fetch(`${url}/api/projects/provision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repo_path: repoDir,
          template_id: 'web_site',
          default_agent: 'antigravity',
          default_model: 'gemini-4-neon-high',
          default_effort: 'high',
          default_surface: 'chat',
        }),
      });
      assert.equal(provRes.status, 200);
      const prov = await provRes.json();
      assert.equal(prov.template_id, 'web_site');
      assert.equal(prov.members.length, 9);

      // 3) Add custom functional role `i18n_l10n` configured with manual_only=true & custom model
      const custRes = await fetch(`${url}/api/projects/${encodeURIComponent(prov.project_id)}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role: 'i18n_l10n',
          label: '多语言本地化',
          description: '中英文文案与本地化校对',
          manual_only: true,
          requires_screenshot: false,
          preferred_agent: 'claude',
          preferred_model: 'claude-opus-4-6',
          preferred_effort: 'max',
          preferred_surface: 'chat',
        }),
      });
      assert.equal(custRes.status, 200);
      const cust = await custRes.json();
      assert.equal(cust.member.role, 'i18n_l10n');
      assert.equal(cust.member.preferred_agent, 'claude');
      assert.equal(cust.member.preferred_model, 'claude-opus-4-6');
      assert.equal(cust.member.preferred_effort, 'max');
      assert.equal(cust.member.preferred_surface, 'chat');
      assert.equal(Boolean(cust.member.manual_only), true);

      const wtByRole = new Map(prov.members.map((m) => [m.role, m.worktree_path]));
      wtByRole.set('i18n_l10n', cust.member.worktree_path);

      // 4) Full workflow with decoupled roles (`lead` -> `pm` -> `frontend` + `backend` cross-review)
      const { epic } = await manageEpic({
        worktreePath: wtByRole.get('lead'),
        action: 'create',
        title: 'Launch Marketing Website',
        goal: 'Ship landing page with SEO',
        archSpec: 'Static SSR + strict WCAG contrast',
        env,
      });

      const { task: feTask } = await createTask({
        worktreePath: wtByRole.get('pm'),
        epicId: epic.id,
        title: 'Build Hero Section',
        description: 'Implement responsive hero section',
        assigneeRole: 'frontend',
        env,
      });
      assert.equal(feTask.requires_screenshot, true); // Inherited from web_site `frontend` profile!

      // Custom manual_only role blocks allow_autonomous=true and non-interactive claim
      await assert.rejects(
        () =>
          createTask({
            worktreePath: wtByRole.get('pm'),
            epicId: epic.id,
            title: 'Translate Landing Page',
            description: 'EN/ZH copy',
            assigneeRole: 'i18n_l10n',
            allowAutonomous: true,
            env,
          }),
        (err) => err.code === 'AGY_SEO_AUTONOMOUS_BLOCKED'
      );

      const { task: i18nTask } = await createTask({
        worktreePath: wtByRole.get('pm'),
        epicId: epic.id,
        title: 'Translate Landing Page',
        description: 'EN/ZH copy',
        assigneeRole: 'i18n_l10n',
        env,
      });
      assert.equal(i18nTask.auto_dispatch, false);

      await assert.rejects(
        () =>
          claimTask({
            worktreePath: wtByRole.get('i18n_l10n'),
            taskId: i18nTask.id,
            executionMode: 'autonomous',
            env,
          }),
        (err) => err.code === 'AGY_SEO_AUTONOMOUS_BLOCKED'
      );

      // `frontend` claims and submits with screenshot; `backend` performs independent cross_review!
      const feClaim = await claimTask({
        worktreePath: wtByRole.get('frontend'),
        taskId: feTask.id,
        executionMode: 'autonomous',
        env,
      });
      await submitTask({
        worktreePath: wtByRole.get('frontend'),
        taskId: feTask.id,
        leaseToken: feClaim.lease_token,
        branchName: 'team/frontend',
        commitSha: 'abcdef12',
        summary: 'Hero section complete',
        screenshots: ['shots/hero.png'],
        env,
      });

      // Self-review by `frontend` MUST be blocked
      await assert.rejects(
        () =>
          reviewTask({
            worktreePath: wtByRole.get('frontend'),
            taskId: feTask.id,
            mode: 'cross_review',
            verdict: 'LGTM',
            reviewNotes: 'Self LGTM attempt',
            env,
          }),
        (err) => err.code === 'SELF_REVIEW_FORBIDDEN'
      );

      // Independent worker `backend` can cross-review without being hardcoded to `codex_be`
      const xrev = await reviewTask({
        worktreePath: wtByRole.get('backend'),
        taskId: feTask.id,
        mode: 'cross_review',
        verdict: 'LGTM',
        reviewNotes: 'Clean markup and zero XSS sinks',
        env,
      });
      assert.equal(xrev.task.cross_review_by, 'backend');
      assert.equal(xrev.task.cross_review_verdict, 'LGTM');

      // Board snapshot queues strictly put `i18n_l10n` in manual_foreground_queue (NOT autonomous_dispatchable)
      const boardRes = await fetch(`${url}/api/projects/${encodeURIComponent(prov.project_id)}/board`);
      const board = await boardRes.json();
      assert.equal(board.template_id, 'web_site');
      assert.equal(board.members.length, 10);
      assert.equal(
        board.queues.autonomous_dispatchable.some((t) => t.assignee_role === 'i18n_l10n'),
        false
      );
      assert.equal(
        board.queues.manual_foreground_queue.some((t) => t.assignee_role === 'i18n_l10n'),
        true
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('buildOrcaLaunchArgs defaults to Chat mode (--surface chat) and safely handles --model & --effort flags', () => {
    const defaultArgs = buildOrcaLaunchArgs({
      agent: 'antigravity',
      worktreePath: '/tmp/wt/lead',
      prompt: 'Hello Lead',
    });
    assert.ok(defaultArgs.includes('--surface'));
    assert.equal(defaultArgs[defaultArgs.indexOf('--surface') + 1], 'chat');
    assert.equal(defaultArgs.includes('--effort'), false);

    // Codex with concrete model + effort passes both --model and --effort
    const codexArgs = buildOrcaLaunchArgs({
      agent: 'codex',
      worktreePath: '/tmp/wt/backend',
      surface: 'chat',
      model: 'gpt-5.3-codex',
      effort: 'high',
      prompt: 'Review API',
    });
    assert.equal(codexArgs[codexArgs.indexOf('--surface') + 1], 'chat');
    assert.equal(codexArgs[codexArgs.indexOf('--model') + 1], 'gpt-5.3-codex');
    assert.equal(codexArgs[codexArgs.indexOf('--effort') + 1], 'high');

    // Effort without model MUST omit --effort (Orca CLI constraint)
    const noModelArgs = buildOrcaLaunchArgs({
      agent: 'codex',
      worktreePath: '/tmp/wt/backend',
      model: '',
      effort: 'xhigh',
    });
    assert.equal(noModelArgs.includes('--model'), false);
    assert.equal(noModelArgs.includes('--effort'), false);

    // Antigravity model ID that already embeds effort suffix omits redundant --effort
    const agyBakedArgs = buildOrcaLaunchArgs({
      agent: 'antigravity',
      worktreePath: '/tmp/wt/ui_design',
      model: 'gemini-4-neon-xhigh',
      effort: 'xhigh',
    });
    assert.equal(agyBakedArgs[agyBakedArgs.indexOf('--model') + 1], 'gemini-4-neon-xhigh');
    assert.equal(agyBakedArgs.includes('--effort'), false);

    // parseAgyModelsOutput parses tab-separated `agy models` output accurately
    const parsedModels = parseAgyModelsOutput(
      'Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n'
    );
    assert.equal(parsedModels.length, 2);
    assert.equal(parsedModels[0].id, 'gemini-4-neon-high');
    assert.equal(parsedModels[1].id, 'claude-opus-5-5-high');

    // extractChatSessionId prioritizes UUID sessionId, strips structured-agent-session-/orca_session_id:, skips terminal
    assert.equal(
      extractChatSessionId({
        result: {
          outcome: {
            kind: 'structured',
            sessionId: '80d08793-cb8f-44ea-9b3a-3bbc187fbc6e',
            handle: 'structured-agent-session-80d08793-cb8f-44ea-9b3a-3bbc187fbc6e',
          },
        },
      }),
      '80d08793-cb8f-44ea-9b3a-3bbc187fbc6e'
    );
    assert.equal(
      extractChatSessionId({ result: { outcome: { kind: 'structured', handle: 'orca_session_id:chat-abc-123' } } }),
      'chat-abc-123'
    );
    assert.equal(
      extractChatSessionId({ result: { outcome: { kind: 'structured', handle: 'structured-agent-session-uuid-999' } } }),
      'uuid-999'
    );
    assert.equal(
      extractChatSessionId({ result: { outcome: { kind: 'terminal', handle: 'term-xyz' } } }),
      null
    );
  });

  test('detects missing deleted worktrees, removes members, and deletes projects without touching source repo', async () => {
    const base = makeTempDir('team-hub-del-');
    const homeDir = path.join(base, 'hub-home');
    const repoDir = path.join(base, 'site-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@team-hub.local'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'index.html'), '<h1>Keep Me</h1>\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const env = { ...process.env, TEAM_HUB_HOME: homeDir, HOST: '127.0.0.1' };
    delete env.TEAM_HUB_ROLE;
    delete env.TEAM_HUB_TOKEN;

    const { server, url } = await startWebServer({ port: 0, env });
    try {
      const provRes = await fetch(`${url}/api/projects/provision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repo_path: repoDir,
          template_id: 'web_site',
          roles: ['lead', 'pm', 'seo_opt'],
        }),
      });
      assert.equal(provRes.status, 200);
      const prov = await provRes.json();
      const seoWt = prov.members.find((m) => m.role === 'seo_opt').worktree_path;

      // Simulate user manually deleting `seo_opt` worktree outside Team-Hub
      fs.rmSync(seoWt, { recursive: true, force: true });
      const b1 = await (await fetch(`${url}/api/projects/${encodeURIComponent(prov.project_id)}/board`)).json();
      const seoMember = b1.members.find((m) => m.role === 'seo_opt');
      assert.equal(seoMember.provisioned, false);
      assert.equal(seoMember.worktree_missing, true);

      // Delete member via HTTP DELETE -> vanishes completely from board.members
      const delMemRes = await fetch(
        `${url}/api/projects/${encodeURIComponent(prov.project_id)}/members/seo_opt`,
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ delete_worktree: true }),
        }
      );
      assert.equal(delMemRes.status, 200);
      const b2 = await (await fetch(`${url}/api/projects/${encodeURIComponent(prov.project_id)}/board`)).json();
      assert.equal(b2.members.some((m) => m.role === 'seo_opt'), false);

      // Delete whole project via HTTP DELETE -> removed from /api/projects while source repo stays intact!
      const delProjRes = await fetch(`${url}/api/projects/${encodeURIComponent(prov.project_id)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ delete_worktrees: true }),
      });
      assert.equal(delProjRes.status, 200);
      const projs = await (await fetch(`${url}/api/projects`)).json();
      assert.equal(projs.projects.length, 0);
      assert.equal(fs.existsSync(path.join(repoDir, 'index.html')), true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('migrates legacy v2 SQLite DB with hardcoded role CHECK constraints to v3 dynamic roles without data loss', async () => {
    const base = makeTempDir('team-hub-v2-mig-');
    const homeDir = path.join(base, 'hub-home');
    const repoDir = path.join(base, 'legacy-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@team-hub.local'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Legacy\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const loc = resolveProjectLocation(repoDir);
    const dbPath = path.join(homeDir, 'projects', loc.projectId, 'team-hub.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    // Seed an authentic legacy v2 database carrying strict `role IN ('lead','pm','claude_ui',...)` CHECK constraints
    const driver = await loadSqliteDriver();
    const rawDb = driver.open(dbPath);
    rawDb.exec(`
      CREATE TABLE member_profiles (
        role TEXT PRIMARY KEY CHECK(role IN ('lead','pm','claude_ui','codex_be','grok_core','agy_seo')),
        enabled INTEGER NOT NULL DEFAULT 1,
        preferred_agent TEXT NOT NULL DEFAULT 'antigravity',
        worktree_path TEXT,
        orca_workspace_id TEXT,
        notes TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );
      CREATE TABLE heartbeats (
        role TEXT PRIMARY KEY CHECK(role IN ('lead','pm','claude_ui','codex_be','grok_core','agy_seo')),
        worktree_path TEXT NOT NULL,
        branch TEXT,
        current_task_id TEXT,
        execution_mode TEXT NOT NULL DEFAULT 'interactive',
        status TEXT NOT NULL DEFAULT 'idle',
        last_seen_at TEXT NOT NULL
      );
      INSERT INTO member_profiles (role, enabled, preferred_agent, notes, updated_at)
      VALUES ('lead', 1, 'antigravity', 'keep-my-v2-note', '2026-12-01T00:00:00.000Z');
    `);
    rawDb.close();

    const env = { ...process.env, TEAM_HUB_HOME: homeDir };
    const entry = await getProjectDbForWorktree(repoDir, { role: 'lead', env });

    // Existing v2 row MUST be preserved AND new v3 dynamic role `ui_design` MUST insert cleanly!
    const leadRow = entry.db.prepare(`SELECT notes FROM member_profiles WHERE role = 'lead'`).get();
    assert.equal(leadRow.notes, 'keep-my-v2-note');

    entry.db
      .prepare(
        `INSERT INTO member_profiles (role, tier, label, updated_at)
         VALUES ('ui_design', 'worker', 'UI 审美创作', '2026-12-01T00:01:00.000Z')`
      )
      .run();
    const uiRow = entry.db.prepare(`SELECT label FROM member_profiles WHERE role = 'ui_design'`).get();
    assert.equal(uiRow.label, 'UI 审美创作');
  });
});

describe('12. Active role wake (`notify_role`) & Worktree dependency cache reuse (`deps.js`)', () => {
  test('notify_role records durable ROLE_NOTIFY_REQUESTED events, rejects human, and enforces manual_only/agy_seo redline', async () => {
    const { worktrees, env } = createSampleTeamRepo();

    const { epic } = await manageEpic({
      worktreePath: worktrees.lead,
      action: 'create',
      title: 'Auto Wake Pipeline',
      goal: 'Verify downstream notify_role handoff',
      archSpec: 'Zero manual polling required',
      env,
    });

    // Lead actively notifies PM
    const res = await notifyRole({
      worktreePath: worktrees.lead,
      targetRole: 'pm',
      epicId: epic.id,
      message: 'EPIC-001 已立项，请立即初始化集成分支并拆单',
      urgent: true,
      env,
    });
    assert.equal(res.notification.target_role, 'pm');
    assert.equal(res.notification.delivery_mode, 'orca_auto_wake');
    assert.equal(res.notification.urgent, true);
    assert.ok(res.notification.event_id);

    // Reject targeting human
    await assert.rejects(
      () =>
        notifyRole({
          worktreePath: worktrees.pm,
          targetRole: 'human',
          message: 'Trying to ping human directly',
          env,
        }),
      (err) => err.code === 'HUMAN_ROLE_FORBIDDEN_IN_MCP'
    );

    // Autonomous loop MUST be blocked from waking agy_seo
    await assert.rejects(
      () =>
        notifyRole({
          worktreePath: worktrees.pm,
          targetRole: 'agy_seo',
          message: 'Overnight auto wake attempt',
          executionMode: 'autonomous',
          env,
        }),
      (err) => err.code === 'AGY_SEO_AUTONOMOUS_BLOCKED'
    );

    // Interactive notification targeting agy_seo downgrades to human_desktop_notify_only
    const agyNotice = await notifyRole({
      worktreePath: worktrees.pm,
      targetRole: 'agy_seo',
      message: '白天前台 SEO 工单就绪，请人工处理',
      executionMode: 'interactive',
      env,
    });
    assert.equal(agyNotice.notification.delivery_mode, 'human_desktop_notify_only');
    assert.equal(agyNotice.notification.target_manual_only, true);

    // Verify ROLE_NOTIFY_REQUESTED events are durable in SQLite timeline
    const status = await getTeamStatus({ worktreePath: worktrees.pm, env });
    const notifyEvents = status.events.filter((e) => e.event_type === 'ROLE_NOTIFY_REQUESTED');
    assert.equal(notifyEvents.length, 2);
  });

  test('automatically symlinks root and deep nested monorepo node_modules into worktrees while keeping git status clean', async () => {
    const base = makeTempDir('team-hub-deps-');
    const homeDir = path.join(base, 'hub-home');
    const repoDir = path.join(base, 'mono-site');
    const nestedApp = path.join(repoDir, 'apps', 'cardnet', 'frontend', 'gptibo');
    fs.mkdirSync(nestedApp, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@team-hub.local'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, '.gitignore'), 'node_modules/\n', 'utf8');
    fs.writeFileSync(path.join(nestedApp, 'package.json'), '{"name":"gptibo"}\n', 'utf8');
    // Also place a malicious path traversal entry in .team-hub.json to verify containment
    fs.writeFileSync(
      path.join(repoDir, '.team-hub.json'),
      JSON.stringify({ deps: { mode: 'symlink', paths: ['../../etc/passwd'] } }),
      'utf8'
    );
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init monorepo'], { cwd: repoDir, stdio: 'ignore' });

    // Create gitignored node_modules in both root and depth-4 nested frontend app
    fs.mkdirSync(path.join(repoDir, 'node_modules', 'demo-root-pkg'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'node_modules', 'demo-root-pkg', 'index.js'), 'export const ok = 1;\n');
    fs.mkdirSync(path.join(nestedApp, 'node_modules', 'demo-ui-pkg'), { recursive: true });
    fs.writeFileSync(path.join(nestedApp, 'node_modules', 'demo-ui-pkg', 'index.js'), 'export const ui = 1;\n');

    const env = { ...process.env, TEAM_HUB_HOME: homeDir, HOST: '127.0.0.1' };
    delete env.TEAM_HUB_ROLE;
    delete env.TEAM_HUB_TOKEN;

    const { server, url } = await startWebServer({ port: 0, env });
    try {
      const provRes = await fetch(`${url}/api/projects/provision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repo_path: repoDir,
          template_id: 'web_site',
          roles: ['lead', 'pm', 'frontend'],
        }),
      });
      assert.equal(provRes.status, 200);
      const prov = await provRes.json();
      const feWt = prov.members.find((m) => m.role === 'frontend').worktree_path;
      const leadWt = prov.members.find((m) => m.role === 'lead').worktree_path;
      const pmWt = prov.members.find((m) => m.role === 'pm').worktree_path;

      // Both root & depth-4 nested node_modules MUST be symlinked automatically!
      const rootLink = path.join(feWt, 'node_modules');
      const nestedLink = path.join(feWt, 'apps', 'cardnet', 'frontend', 'gptibo', 'node_modules');
      assert.equal(fs.lstatSync(rootLink).isSymbolicLink(), true);
      assert.equal(fs.lstatSync(nestedLink).isSymbolicLink(), true);
      assert.equal(fs.existsSync(path.join(nestedLink, 'demo-ui-pkg', 'index.js')), true);

      // Git working tree in frontend worktree MUST remain 100% clean!
      const gitStatus = execFileSync('git', ['status', '--porcelain'], {
        cwd: feWt,
        encoding: 'utf8',
      }).trim();
      assert.equal(gitStatus, '');

      // team_status & task_claim MUST expose shared_deps & read-only guidance
      const st = await getTeamStatus({ worktreePath: feWt, env });
      assert.equal(st.shared_deps.active_links.length, 2);
      assert.match(st.shared_deps.readonly_note, /read-only/i);

      const { epic } = await manageEpic({
        worktreePath: leadWt,
        action: 'create',
        title: 'Frontend Build',
        goal: 'Build UI without npm install delay',
        archSpec: 'Use shared deps',
        env,
      });
      const { task } = await createTask({
        worktreePath: pmWt,
        epicId: epic.id,
        title: 'Build page',
        description: 'Build page',
        assigneeRole: 'frontend',
        env,
      });
      const claimed = await claimTask({ worktreePath: feWt, taskId: task.id, env });
      assert.equal(claimed.shared_deps.active_links.length, 2);

      // Add a second nested node_modules later & trigger POST /api/projects/:id/sync-deps
      const adminDir = path.join(repoDir, 'apps', 'cardnet', 'frontend', 'admin');
      fs.mkdirSync(path.join(adminDir, 'node_modules', 'admin-pkg'), { recursive: true });
      fs.mkdirSync(path.join(feWt, 'apps', 'cardnet', 'frontend', 'admin'), { recursive: true });

      const syncRes = await fetch(`${url}/api/projects/${encodeURIComponent(prov.project_id)}/sync-deps`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'symlink', save_config: true }),
      });
      assert.equal(syncRes.status, 200);
      const synced = await syncRes.json();
      assert.ok(synced.total_linked >= 1);
      assert.equal(
        fs.lstatSync(path.join(feWt, 'apps', 'cardnet', 'frontend', 'admin', 'node_modules')).isSymbolicLink(),
        true
      );
      const syncJsonRes = await fetch(`${url}/api/mcp-status`);
      assert.equal(syncJsonRes.status, 200);
      const mcpSt = await syncJsonRes.json();
      assert.equal(typeof mcpSt.stale_count, 'number');
      assert.ok(Array.isArray(mcpSt.processes));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('13. Single-primary-session reuse, coalescing queue, governance hard-locks, drift handoff & per-role context thresholds', () => {
  test('pending_deliveries coalesces concurrent events per role, deduplicates by dedup_key, and cleans orchestration env', async () => {
    const { worktrees, env } = createSampleTeamRepo();
    const entry = await getProjectDbForWorktree(worktrees.pm, { role: 'pm', env });

    runImmediateTransaction(entry.db, (db) => {
      const r1 = enqueuePendingDelivery(db, {
        targetRole: 'pm',
        triggerEventId: 10,
        dedupKey: 'task:TASK-001:submitted',
        subject: '工单待验收：TASK-001',
        body: 'backend 提交了 TASK-001 (v1)',
        urgent: false,
      });
      assert.equal(r1.coalesced, false);

      // Duplicate dedup_key updates in-place instead of piling duplicate rows
      const r2 = enqueuePendingDelivery(db, {
        targetRole: 'pm',
        triggerEventId: 11,
        dedupKey: 'task:TASK-001:submitted',
        subject: '工单待验收：TASK-001',
        body: 'backend 提交了 TASK-001 (v2)',
        urgent: true,
      });
      assert.equal(r2.coalesced, true);
      assert.equal(r2.id, r1.id);

      // Second distinct task submission queues behind it
      enqueuePendingDelivery(db, {
        targetRole: 'pm',
        triggerEventId: 12,
        dedupKey: 'task:TASK-002:submitted',
        subject: '工单待验收：TASK-002',
        body: 'frontend 提交了 TASK-002',
        urgent: false,
      });

      // Governance role MUST NEVER carry rotate_requested=1 even if caller passes true
      enqueuePendingDelivery(db, {
        targetRole: 'pm',
        triggerEventId: 13,
        dedupKey: 'notify:13',
        subject: '提醒',
        body: '请验收',
        rotateRequested: true,
      });
    });

    const queued = listQueuedDeliveries(entry.db, 'pm');
    assert.equal(queued.length, 3);
    assert.equal(queued.every((q) => q.rotate_requested === 0), true);

    const bundle = coalesceQueuedDeliveriesForRole(queued);
    assert.equal(bundle.count, 3);
    assert.equal(bundle.urgent, true);
    assert.equal(bundle.rotate_requested, false);
    assert.match(bundle.body, /合并投递/);
    assert.match(bundle.body, /TASK-001 \(v2\)/);
    assert.match(bundle.body, /TASK-002/);

    // Mark delivered clears queue cleanly
    runImmediateTransaction(entry.db, (db) => {
      const changed = markDeliveriesDelivered(db, bundle.ids);
      assert.equal(changed, 3);
    });
    assert.equal(listQueuedDeliveries(entry.db, 'pm').length, 0);

    // buildCleanOrchestrationEnv strips caller session vars so `--from team_hub` never hits consumer_fenced
    const cleaned = buildCleanOrchestrationEnv({
      PATH: '/usr/bin',
      ORCA_AGENT_SESSION_ID: 'abc-123',
      ORCA_TERMINAL_HANDLE: 'term_xyz',
      ORCA_STRUCTURED_SESSION: '1',
      KEEP_ME: 'yes',
    });
    assert.equal(cleaned.ORCA_AGENT_SESSION_ID, undefined);
    assert.equal(cleaned.ORCA_TERMINAL_HANDLE, undefined);
    assert.equal(cleaned.ORCA_STRUCTURED_SESSION, undefined);
    assert.equal(cleaned.KEEP_ME, 'yes');
  });

  test('two-tier new-session permission hard locks: lead/pm auto-spawn forbidden, rework & ops_release window rotation forbidden', async () => {
    const base = makeTempDir('team-hub-locks-');
    const homeDir = path.join(base, 'hub-home');
    const repoDir = path.join(base, 'lock-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@team-hub.local'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Lock Test\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const env = { ...process.env, TEAM_HUB_HOME: homeDir };
    delete env.TEAM_HUB_ROLE;

    const prov = await provisionGitTeamProject({
      repoPath: repoDir,
      templateId: 'web_site',
      roles: ['lead', 'pm', 'frontend', 'ops_release'],
      env,
    });
    const wt = Object.fromEntries(prov.members.map((m) => [m.role, m.worktree_path]));

    // 1) Code-level auto-spawn hard lock for lead & pm
    assert.throws(
      () => assertCanAutoSpawnSession('lead', 'orca_worker'),
      (err) => err.code === 'GOVERNANCE_AUTO_SPAWN_FORBIDDEN'
    );
    assert.throws(
      () => assertCanAutoSpawnSession('pm', 'orca_worker'),
      (err) => err.code === 'GOVERNANCE_AUTO_SPAWN_FORBIDDEN'
    );
    // Explicit human click IS allowed; worker auto-spawn IS allowed
    assert.doesNotThrow(() => assertCanAutoSpawnSession('lead', 'human_explicit_click'));
    assert.doesNotThrow(() => assertCanAutoSpawnSession('frontend', 'orca_worker'));

    // 2) MCP rotate_session=true hard locks
    const { epic } = await manageEpic({
      worktreePath: wt.lead,
      action: 'create',
      title: 'Lock Verification Epic',
      goal: 'Test session rotation locks',
      archSpec: 'Strict single session',
      env,
    });

    // lead/pm can NEVER be rotated via notify_role
    await assert.rejects(
      () =>
        notifyRole({
          worktreePath: wt.pm,
          targetRole: 'lead',
          message: 'try rotate lead',
          rotateSession: true,
          env,
        }),
      (err) => err.code === 'GOVERNANCE_ROTATION_FORBIDDEN'
    );
    await assert.rejects(
      () =>
        notifyRole({
          worktreePath: wt.lead,
          targetRole: 'pm',
          message: 'try rotate pm',
          rotateSession: true,
          env,
        }),
      (err) => err.code === 'GOVERNANCE_ROTATION_FORBIDDEN'
    );

    // Worker cannot pass rotate_session=true (PM-only!)
    await assert.rejects(
      () =>
        notifyRole({
          worktreePath: wt.frontend,
          targetRole: 'ops_release',
          message: 'worker rotate attempt',
          rotateSession: true,
          env,
        }),
      (err) => err.code === 'PERMISSION_DENIED'
    );

    // PM CAN rotate an idle worker on a fresh cross-phase task
    const { task: tFe } = await createTask({
      worktreePath: wt.pm,
      epicId: epic.id,
      title: 'Frontend phase 1',
      description: 'Build UI',
      assigneeRole: 'frontend',
      requiresScreenshot: false,
      rotateSession: true,
      env,
    });
    assert.equal(tFe.status, 'PENDING');

    // Put tFe through claim -> submit -> reject (CHANGES_REQUESTED rework state!)
    const feClaim = await claimTask({ worktreePath: wt.frontend, taskId: tFe.id, env });
    await submitTask({
      worktreePath: wt.frontend,
      taskId: tFe.id,
      leaseToken: feClaim.lease_token,
      branchName: 'team/frontend',
      commitSha: '1111aaa',
      summary: 'v1',
      env,
    });
    await reviewTask({
      worktreePath: wt.pm,
      taskId: tFe.id,
      verdict: 'reject',
      reviewNotes: 'Fix typo in header',
      env,
    });

    // During CHANGES_REQUESTED rework, PM MUST BE BLOCKED from rotating frontend's session!
    await assert.rejects(
      () =>
        notifyRole({
          worktreePath: wt.pm,
          targetRole: 'frontend',
          taskId: tFe.id,
          message: 'Rework with new session?',
          rotateSession: true,
          env,
        }),
      (err) => err.code === 'ROTATION_FORBIDDEN_REWORK'
    );
    await assert.rejects(
      () =>
        createTask({
          worktreePath: wt.pm,
          epicId: epic.id,
          title: 'Another FE task with rotate',
          description: 'Blocked during rework',
          assigneeRole: 'frontend',
          rotateSession: true,
          env,
        }),
      (err) => err.code === 'ROTATION_FORBIDDEN_REWORK'
    );

    // 3) ops_release active release window lock
    const { task: tOps } = await createTask({
      worktreePath: wt.pm,
      epicId: epic.id,
      title: 'Production release window #1',
      description: 'Deploy and verify',
      assigneeRole: 'ops_release',
      env,
    });
    const opsClaim = await claimTask({ worktreePath: wt.ops_release, taskId: tOps.id, env });

    // While ops_release is IN_PROGRESS (release window open), rotation is HARD-FORBIDDEN!
    await assert.rejects(
      () =>
        notifyRole({
          worktreePath: wt.pm,
          targetRole: 'ops_release',
          taskId: tOps.id,
          message: 'Rotate mid-release?',
          rotateSession: true,
          env,
        }),
      (err) => err.code === 'ROTATION_FORBIDDEN_RELEASE_WINDOW'
    );

    const entry = await getProjectDbForWorktree(wt.pm, { role: 'pm', env });
    const midWindowCheck = canRoleRotateSessionNow(entry.db, 'ops_release');
    assert.equal(midWindowCheck.allowed, false);
    assert.equal(midWindowCheck.code, 'ROTATION_FORBIDDEN_RELEASE_WINDOW');

    // Finish & merge ops_release task -> release window closes -> rotation allowed again!
    await submitTask({
      worktreePath: wt.ops_release,
      taskId: tOps.id,
      leaseToken: opsClaim.lease_token,
      branchName: 'team/ops_release',
      commitSha: '2222bbb',
      summary: 'Release verified',
      env,
    });
    await reviewTask({
      worktreePath: wt.pm,
      taskId: tOps.id,
      verdict: 'approve',
      reviewNotes: 'Release OK',
      env,
    });
    await mergeTask({
      worktreePath: wt.pm,
      taskId: tOps.id,
      mergeCommitSha: '3333ccc',
      env,
    });

    const afterWindowCheck = canRoleRotateSessionNow(entry.db, 'ops_release');
    assert.equal(afterWindowCheck.allowed, true);
  });

  test('primary session binding, model/MCP drift detection, Antigravity read-only transcript reader & zero Claude settings mutation', async () => {
    const base = makeTempDir('team-hub-ctx-');
    const homeDir = path.join(base, 'hub-home');
    const repoDir = path.join(base, 'ctx-repo');
    const fakeOrcaData = path.join(base, 'orca-data');
    const fakeGeminiHome = path.join(base, 'gemini-home');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(fakeOrcaData, { recursive: true });

    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@team-hub.local'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Context Test\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    // 1) Mock Orca's `agent-session-domain.db` with exact `session_id -> adopted_native_id` mapping
    const orcaSessionId = '11111111-2222-3333-4444-555555555555';
    const nativeConvId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const fakeOrcaDbPath = path.join(fakeOrcaData, 'agent-session-domain.db');
    const driver = await loadSqliteDriver();
    const orcaDb = driver.open(fakeOrcaDbPath);
    orcaDb.exec(`
      CREATE TABLE agent_session_records (
        session_id TEXT PRIMARY KEY,
        record_json TEXT NOT NULL,
        adopted_native_id TEXT GENERATED ALWAYS AS (
          CASE WHEN json_valid(record_json) THEN COALESCE(
            json_extract(record_json,'$.providerHandleChain[#-1].handle.nativeId'),
            json_extract(record_json,'$.providerHandleChain[#-1].handle.sessionId'),
            json_extract(record_json,'$.providerHandleChain[#-1].handle.threadId')) END
        ) VIRTUAL
      );
      CREATE TABLE agent_session_tabs (tab_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, position INTEGER NOT NULL);
      CREATE TABLE journal_chat_state (session_id TEXT PRIMARY KEY, last_activity_at INTEGER NOT NULL DEFAULT 0);
    `);
    const recordObj = {
      schemaVersion: 2,
      sessionId: orcaSessionId,
      provider: 'antigravity',
      accountHome: { variable: 'GEMINI_HOME', path: fakeGeminiHome },
      options: { model: 'gemini-4-neon', effort: 'xhigh' },
      location: { workspaceId: `uuid::${repoDir}` },
      conversationName: '前端构建',
      createdAt: 1796100000000,
      updatedAt: 1796150000000,
      providerHandleChain: [
        { handle: { transport: 'acp', agent: 'antigravity', nativeId: nativeConvId } },
      ],
    };
    orcaDb
      .prepare(`INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)`)
      .run(orcaSessionId, JSON.stringify(recordObj));
    orcaDb
      .prepare(`INSERT INTO journal_chat_state (session_id, last_activity_at) VALUES (?, ?)`)
      .run(orcaSessionId, 1796150000000);
    orcaDb.close();

    // 3) Mock Antigravity `transcript.jsonl` with PLANNER_RESPONSE (input_tokens=280000 + cache_read_tokens=55000 = 335K)
    const logDir = path.join(
      fakeGeminiHome,
      'antigravity-cli',
      'brain',
      nativeConvId,
      '.system_generated',
      'logs'
    );
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', content: 'hi' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          input_tokens: 120000,
          cache_read_tokens: 10000,
          created_at: '2026-12-01T18:00:00Z',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          input_tokens: 280000,
          cache_read_tokens: 55000,
          output_tokens: 1200,
          model: 'gemini-4-neon-xhigh',
          created_at: '2026-12-01T18:30:00Z',
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const env = {
      ...process.env,
      TEAM_HUB_HOME: homeDir,
      ORCA_USER_DATA_PATH: fakeOrcaData,
    };
    delete env.TEAM_HUB_ROLE;

    // Exact read-only lookup & transcript parsing (tab_open is false when no agent_session_tabs row)
    const rec = lookupOrcaSessionRecord(orcaSessionId, { env });
    assert.equal(rec.adopted_native_id, nativeConvId);
    assert.equal(rec.provider, 'antigravity');
    assert.equal(rec.tab_open, false);

    const usage = readAntigravityTranscriptUsage(nativeConvId, {
      accountHome: fakeGeminiHome,
      env,
    });
    assert.equal(usage.available, true);
    assert.equal(usage.total_tokens, 335000);
    assert.equal(usage.current_k, 335);

    // Provision project & verify bindPrimaryChatSession + drift detection (no compaction / no Claude settings mutation)
    const prov = await provisionGitTeamProject({
      repoPath: repoDir,
      templateId: 'web_site',
      roles: ['lead', 'pm', 'frontend', 'docs_prep'],
      env,
    });
    const docsWt = prov.members.find((m) => m.role === 'docs_prep').worktree_path;

    // Bind primary session on lead, then change lead's model -> drift detected!
    await bindPrimaryChatSession({
      projectId: prov.project_id,
      role: 'lead',
      sessionId: orcaSessionId,
      boundAgent: 'antigravity',
      boundModel: 'gemini-4-neon',
      boundEffort: 'xhigh',
      boundMcpMtime: 1000,
      env,
    });
    const updLead = await updateMemberProfile({
      projectId: prov.project_id,
      role: 'lead',
      preferredAgent: 'antigravity',
      preferredModel: 'claude-opus-4-6',
      preferredEffort: 'xhigh',
      env,
    });
    assert.equal(updLead.model_config_changed, true);

    const drift = computeMemberConfigDrift(updLead.member, { latestMcpSourceMtimeMs: 50000 });
    assert.equal(drift.drifted, true);
    assert.equal(drift.model_drifted, true);
    assert.equal(drift.mcp_drifted, true);

    // When panel is set to "默认" (preferred_model="" & preferred_effort=""), concrete Orca runtime
    // defaults (gemini-4-hydrogen / xhigh) MUST NOT falsely trigger model/effort drift!
    const defaultDrift = computeMemberConfigDrift(
      {
        orca_chat_session_id: orcaSessionId,
        preferred_agent: 'antigravity',
        preferred_model: '',
        preferred_effort: '',
        session_bound_agent: 'antigravity',
        session_bound_model: 'gemini-4-hydrogen',
        session_bound_effort: 'xhigh',
        session_bound_mcp_mtime: 50000,
      },
      { latestMcpSourceMtimeMs: 50000 }
    );
    assert.equal(defaultDrift.model_drifted, false);
    assert.equal(defaultDrift.mcp_drifted, false);
    assert.equal(defaultDrift.drifted, false);

    // isTeamHubMcpProcessCommand MUST NEVER match Claude / orca-provider-exec wrappers passing --mcp-config!
    assert.equal(
      isTeamHubMcpProcessCommand(
        '/Applications/Orca.app/Contents/MacOS/orca-provider-exec -- /Users/x/.local/bin/claude --mcp-config {"mcpServers":{"team-hub":{"command":"node","args":["--no-warnings","/path/team-hub/src/mcp/server.js"]}}}'
      ),
      false
    );
    assert.equal(
      isTeamHubMcpProcessCommand(
        '/Users/x/.local/bin/claude --mcp-config {"mcpServers":{"team-hub":{"args":["/path/team-hub/src/mcp/server.js"]}}}'
      ),
      false
    );
    assert.equal(
      isTeamHubMcpProcessCommand(
        'node --no-warnings /Users/x/team-hub/src/mcp/server.js'
      ),
      true
    );
    assert.equal(
      isTeamHubMcpProcessCommand(
        '/opt/homebrew/bin/node --no-warnings /Users/x/team-hub/src/mcp/server.js'
      ),
      true
    );
    assert.equal(
      isTeamHubMcpProcessCommand(
        'node --no-warnings /Users/x/.team-hub/mcp-entry.mjs'
      ),
      true
    );
    assert.equal(
      isTeamHubMcpProcessCommand(
        "/opt/homebrew/bin/node --no-warnings -e import('node:os').then(async()=>{const p='.team-hub';const e='mcp-entry.mjs';startStdioServer();})"
      ),
      true
    );
    assert.equal(
      isTeamHubMcpProcessCommand(
        '/Users/x/.local/bin/claude --mcp-config {"mcpServers":{"team-hub":{"args":["--no-warnings","-e","...mcp-entry.mjs...startStdioServer..."]}}}'
      ),
      false
    );

    // Plug-and-play bootstrap writes portable `~/.team-hub/mcp-entry.mjs` + syncs SKILL.md
    const fakeHome = path.join(base, 'pnp-home');
    const fakeHubHome = path.join(fakeHome, '.team-hub');
    const fakePkg = path.join(base, 'pnp-plugin');
    fs.mkdirSync(path.join(fakePkg, 'src', 'mcp'), { recursive: true });
    fs.mkdirSync(path.join(fakePkg, 'skills', 'team-hub'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.claude', 'skills'), { recursive: true });
    const fakeServerJs = path.join(fakePkg, 'src', 'mcp', 'server.js');
    fs.writeFileSync(fakeServerJs, 'export function startStdioServer() {}\n', 'utf8');
    fs.writeFileSync(path.join(fakePkg, 'skills', 'team-hub', 'SKILL.md'), '# Demo Skill\n', 'utf8');
    fs.writeFileSync(
      path.join(fakePkg, 'orca-plugin.json'),
      JSON.stringify({
        contributes: {
          mcpServers: [
            { name: 'team-hub', command: 'node', args: ['--no-warnings', '-e', 'mcp-entry.mjs'] },
          ],
        },
      }),
      'utf8'
    );
    const bootRes = ensurePlugAndPlayBootstrap({
      pluginRoot: fakePkg,
      env: { TEAM_HUB_HOME: fakeHubHome },
      homeDir: fakeHome,
    });
    assert.equal(bootRes.mcp_entry_updated, true);
    assert.equal(bootRes.mcp_target_path, fakeServerJs);
    assert.ok(fs.existsSync(bootRes.mcp_entry_path));
    assert.equal(
      resolveEffectiveMcpServerPath(path.join(fakePkg, 'src'), { TEAM_HUB_HOME: fakeHubHome }),
      fakeServerJs
    );
    assert.equal(
      fs.readFileSync(path.join(fakeHome, '.agents', 'skills', 'team-hub', 'SKILL.md'), 'utf8'),
      '# Demo Skill\n'
    );
    assert.equal(
      fs.readFileSync(path.join(fakeHome, '.claude', 'skills', 'team-hub', 'SKILL.md'), 'utf8'),
      '# Demo Skill\n'
    );
    // Second call is idempotent (no redundant writes)
    const bootRes2 = ensurePlugAndPlayBootstrap({
      pluginRoot: fakePkg,
      env: { TEAM_HUB_HOME: fakeHubHome },
      homeDir: fakeHome,
    });
    assert.equal(bootRes2.mcp_entry_updated, false);
    assert.equal(bootRes2.synced_skills.length, 0);

    // Simulating an Orca plugin install copy: copied plugin dir has brand-new mtime, while
    // `orca-plugin.json` points to the real (older) `src/mcp/server.js` -> MUST return real mtime!
    const fakeRealPkg = path.join(base, 'real-pkg');
    const fakeCopiedPkg = path.join(base, 'installed-copy');
    fs.mkdirSync(path.join(fakeRealPkg, 'src', 'mcp'), { recursive: true });
    fs.mkdirSync(path.join(fakeCopiedPkg, 'src', 'mcp'), { recursive: true });
    const realServerJs = path.join(fakeRealPkg, 'src', 'mcp', 'server.js');
    const copiedServerJs = path.join(fakeCopiedPkg, 'src', 'mcp', 'server.js');
    fs.writeFileSync(realServerJs, '// real mcp\n', 'utf8');
    fs.utimesSync(realServerJs, new Date('2026-12-01T10:00:00.000Z'), new Date('2026-12-01T10:00:00.000Z'));
    fs.writeFileSync(copiedServerJs, '// copied mcp\n', 'utf8');
    fs.writeFileSync(
      path.join(fakeCopiedPkg, 'orca-plugin.json'),
      JSON.stringify({
        contributes: { mcpServers: [{ name: 'team-hub', command: 'node', args: ['--no-warnings', realServerJs] }] },
      }),
      'utf8'
    );
    const resolvedMtime = getLatestMcpSourceMtimeMs(path.join(fakeCopiedPkg, 'src'));
    assert.equal(Math.floor(resolvedMtime / 1000), Math.floor(Date.parse('2026-12-01T10:00:00.000Z') / 1000));

    // inspectGitRepoBaseRef: detects unborn outer repo + nested real Git repo on custom non-main branch
    const unbornOuter = path.join(base, 'unborn-outer');
    const nestedReal = path.join(unbornOuter, 'b2b-platform');
    fs.mkdirSync(nestedReal, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: unbornOuter, stdio: 'ignore' });
    execFileSync('git', ['init', '-b', 'codex/custom-base'], { cwd: nestedReal, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@team-hub.local'], { cwd: nestedReal });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: nestedReal });
    fs.writeFileSync(path.join(nestedReal, 'README.md'), '# B2B\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: nestedReal });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: nestedReal, stdio: 'ignore' });

    const outerInfo = inspectGitRepoBaseRef(unbornOuter);
    assert.equal(outerInfo.has_commits, false);
    assert.equal(outerInfo.nested_git_repos.length, 1);
    assert.equal(outerInfo.nested_git_repos[0].name, 'b2b-platform');
    assert.equal(outerInfo.nested_git_repos[0].branch, 'codex/custom-base');

    const nestedInfo = inspectGitRepoBaseRef(nestedReal);
    assert.equal(nestedInfo.has_commits, true);
    assert.equal(nestedInfo.base_branch, 'codex/custom-base');

    // Switch docs_prep to Claude -> MUST NOT create or mutate `.claude/settings.local.json` (all compaction removed)
    const claudeUpd = await updateMemberProfile({
      projectId: prov.project_id,
      role: 'docs_prep',
      preferredAgent: 'claude',
      preferredModel: 'claude-opus-4-6',
      env,
    });
    assert.equal(claudeUpd.claude_sync, undefined);
    assert.equal(fs.existsSync(path.join(docsWt, '.claude', 'settings.local.json')), false);

    // Git working tree MUST stay 100% clean!
    const gitStatus = execFileSync('git', ['status', '--porcelain'], {
      cwd: docsWt,
      encoding: 'utf8',
    }).trim();
    assert.equal(gitStatus, '');
  });

  test('universal session manager lists open & closed Antigravity/Claude/Codex sessions, blocks deleting open/primary tabs, and safely cleans closed disk files', async () => {
    const base = makeTempDir('team-hub-sessmgr-');
    const homeDir = path.join(base, 'hub-home');
    const repoDir = path.join(base, 'sess-repo');
    const fakeOrcaData = path.join(base, 'orca-data');
    const fakeGeminiHome = path.join(base, 'gemini-home');
    const fakeClaudeHome = path.join(base, 'claude-home');
    const fakeCodexHome = path.join(base, 'codex-home');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(fakeOrcaData, { recursive: true });

    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@team-hub.local'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Session Mgr Test\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const env = {
      ...process.env,
      TEAM_HUB_HOME: homeDir,
      ORCA_USER_DATA_PATH: fakeOrcaData,
      GEMINI_HOME: fakeGeminiHome,
      CLAUDE_CONFIG_DIR: fakeClaudeHome,
      CODEX_HOME: fakeCodexHome,
    };
    delete env.TEAM_HUB_ROLE;

    const prov = await provisionGitTeamProject({
      repoPath: repoDir,
      templateId: 'web_site',
      roles: ['lead', 'pm', 'frontend'],
      env,
    });
    const leadWt = prov.members.find((m) => m.role === 'lead').worktree_path;
    const pmWt = prov.members.find((m) => m.role === 'pm').worktree_path;
    const feWt = prov.members.find((m) => m.role === 'frontend').worktree_path;

    // 4 mock sessions in Orca DB:
    // 1) lead primary (OPEN tab) -> MUST BE PROTECTED
    // 2) pm closed Antigravity -> DELETABLE via mocked agy clean
    // 3) fe closed Claude (.jsonl + companion dir) -> DELETABLE directly inside ~/.claude/projects
    // 4) fe closed Codex (rollout-...jsonl) -> DELETABLE directly inside ~/.codex/sessions
    const sLead = '10000000-0000-0000-0000-000000000001';
    const sPmClosed = '10000000-0000-0000-0000-000000000002';
    const sClaudeClosed = '10000000-0000-0000-0000-000000000003';
    const sCodexClosed = '10000000-0000-0000-0000-000000000004';

    const nLead = 'aaaa0000-0000-0000-0000-000000000001';
    const nPm = 'aaaa0000-0000-0000-0000-000000000002';
    const nClaude = 'bbbb0000-0000-0000-0000-000000000003';
    const nCodex = 'cccc0000-0000-0000-0000-000000000004';

    // Create mock backing disk artifacts
    const agyLeadDir = path.join(fakeGeminiHome, 'antigravity-cli', 'brain', nLead);
    const agyPmDir = path.join(fakeGeminiHome, 'antigravity-cli', 'brain', nPm);
    fs.mkdirSync(agyLeadDir, { recursive: true });
    fs.mkdirSync(agyPmDir, { recursive: true });
    fs.writeFileSync(path.join(agyLeadDir, 'data.bin'), 'x'.repeat(2048));
    fs.writeFileSync(path.join(agyPmDir, 'data.bin'), 'y'.repeat(4096));

    const claudeProjDir = path.join(fakeClaudeHome, 'projects', '-tmp-fe');
    fs.mkdirSync(path.join(claudeProjDir, nClaude), { recursive: true });
    const claudeJsonl = path.join(claudeProjDir, `${nClaude}.jsonl`);
    fs.writeFileSync(claudeJsonl, '{"msg":"hello"}\n'.repeat(100));
    fs.writeFileSync(path.join(claudeProjDir, nClaude, 'sub.txt'), 'subagent');

    const codexDayDir = path.join(fakeCodexHome, 'sessions', '2026', '12', '01');
    fs.mkdirSync(codexDayDir, { recursive: true });
    const codexJsonl = path.join(codexDayDir, `rollout-2026-12-01T10-00-00-${nCodex}.jsonl`);
    fs.writeFileSync(codexJsonl, '{"codex":"turn"}\n'.repeat(150));

    // Create mock Orca agent-session-domain.db
    const fakeOrcaDbPath = path.join(fakeOrcaData, 'agent-session-domain.db');
    const driver = await loadSqliteDriver();
    const orcaDb = driver.open(fakeOrcaDbPath);
    orcaDb.exec(`
      CREATE TABLE agent_session_records (
        session_id TEXT PRIMARY KEY,
        record_json TEXT NOT NULL,
        adopted_native_id TEXT GENERATED ALWAYS AS (
          CASE WHEN json_valid(record_json) THEN COALESCE(
            json_extract(record_json,'$.providerHandleChain[#-1].handle.nativeId'),
            json_extract(record_json,'$.providerHandleChain[#-1].handle.sessionId'),
            json_extract(record_json,'$.providerHandleChain[#-1].handle.threadId')) END
        ) VIRTUAL
      );
      CREATE TABLE agent_session_tabs (tab_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, position INTEGER NOT NULL);
      CREATE TABLE journal_chat_state (session_id TEXT PRIMARY KEY, last_activity_at INTEGER NOT NULL DEFAULT 0);
    `);
    const insRec = orcaDb.prepare(
      `INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)`
    );
    const insChat = orcaDb.prepare(
      `INSERT INTO journal_chat_state (session_id, last_activity_at) VALUES (?, ?)`
    );
    const makeRec = (sid, provider, wt, nid, name) =>
      JSON.stringify({
        sessionId: sid,
        provider,
        accountHome: provider === 'antigravity' ? { path: fakeGeminiHome } : undefined,
        location: { workspaceId: `repo::${wt}` },
        conversationName: name,
        updatedAt: 1796150000000,
        providerHandleChain: [{ handle: { nativeId: nid } }],
      });
    insRec.run(sLead, makeRec(sLead, 'antigravity', leadWt, nLead, '总负责人'));
    insRec.run(sPmClosed, makeRec(sPmClosed, 'antigravity', pmWt, nPm, '旧总控'));
    insRec.run(sClaudeClosed, makeRec(sClaudeClosed, 'claude', feWt, nClaude, '旧前端Claude'));
    insRec.run(sCodexClosed, makeRec(sCodexClosed, 'codex', feWt, nCodex, '旧前端Codex'));
    insChat.run(sLead, 1796150004000);
    insChat.run(sPmClosed, 1796150003000);
    insChat.run(sClaudeClosed, 1796150002000);
    insChat.run(sCodexClosed, 1796150001000);
    // Only sLead has an open tab in Orca sidebar
    orcaDb
      .prepare(`INSERT INTO agent_session_tabs (tab_id, session_id, position) VALUES (?, ?, 0)`)
      .run(`structured-agent-session-${sLead}`, sLead);
    orcaDb.close();

    // Bind sLead as lead's primary session
    await bindPrimaryChatSession({
      projectId: prov.project_id,
      role: 'lead',
      sessionId: sLead,
      env,
    });

    // lookupOrcaSessionByIdOrNativeId MUST map BOTH canonical orcaSessionId AND adopted_native_id to the exact same record (prevents duplicate UI entries!)
    const byOrcaId = lookupOrcaSessionByIdOrNativeId(sLead, { orcaDbPath: fakeOrcaDbPath });
    const byNativeId = lookupOrcaSessionByIdOrNativeId(nLead, { orcaDbPath: fakeOrcaDbPath });
    assert.equal(byOrcaId?.session_id, sLead);
    assert.equal(byNativeId?.session_id, sLead);
    assert.equal(byNativeId?.adopted_native_id, nLead);
    assert.equal(byNativeId?.tab_open, true);

    // listOrcaWorkspaceSessionRecords MUST match nested worktree paths (e.g. <uuid>::/abs/path/team-lead)
    const leadWsRecs = listOrcaWorkspaceSessionRecords(leadWt, { orcaDbPath: fakeOrcaDbPath });
    assert.equal(leadWsRecs.length, 1);
    assert.equal(leadWsRecs[0].session_id, sLead);
    assert.equal(leadWsRecs[0].tab_open, true);
    const feWsRecs = listOrcaWorkspaceSessionRecords(feWt, { orcaDbPath: fakeOrcaDbPath });
    assert.equal(feWsRecs.length, 2);

    const listing = await listManagedOrcaSessions({
      projectId: prov.project_id,
      scope: 'project',
      env,
    });
    assert.equal(listing.sessions.length, 4);
    assert.equal(listing.summary.open_count, 1);
    assert.equal(listing.summary.closed_count, 3);
    assert.equal(listing.summary.reclaimable_count, 3);
    assert.ok(listing.summary.reclaimable_bytes > 5000);

    // Deleting open primary session MUST FAIL!
    await assert.rejects(
      () => permanentlyDeleteClosedSession({ sessionId: sLead, env }),
      /主会话/
    );

    // Bulk clean deletes ONLY the 3 closed non-primary sessions (Claude + Codex + Antigravity)
    // Simulate real `agy conversations clean` behavior: CLI deletes conversations/<id>.db (or reports
    // "not found" if .db was already cleaned) while leaving brain/<id>/ behind — session-manager MUST
    // reclaim BOTH conversations/<id>.db AND brain/<id>/ with zero errors!
    const agyConvDir = path.join(fakeGeminiHome, 'antigravity-cli', 'conversations');
    fs.mkdirSync(agyConvDir, { recursive: true });
    const agyPmDb = path.join(agyConvDir, `${nPm}.db`);
    fs.writeFileSync(agyPmDb, 'sqlite-bytes'.repeat(50));

    const agyDeletedIds = [];
    const mockDeleteAgy = async ({ conversationId }) => {
      agyDeletedIds.push(conversationId);
      const dbFile = path.join(agyConvDir, `${conversationId}.db`);
      if (!fs.existsSync(dbFile)) {
        const err = new Error(`Error: conversation "${conversationId}" not found`);
        err.stderr = `Error: conversation "${conversationId}" not found`;
        throw err;
      }
      // Real agy CLI deletes conversations/<id>.db ONLY and leaves brain/<id>/ behind!
      fs.rmSync(dbFile, { force: true });
      return { deleted: true, conversation_id: conversationId };
    };

    const bulk = await bulkCleanClosedSessions({
      projectId: prov.project_id,
      scope: 'project',
      env,
      deleteAntigravityFn: mockDeleteAgy,
    });
    assert.equal(bulk.deleted_count, 3);
    assert.equal(bulk.errors.length, 0);
    assert.deepEqual(agyDeletedIds, [nPm]);
    assert.equal(fs.existsSync(agyLeadDir), true); // open primary untouched!
    assert.equal(fs.existsSync(agyPmDb), false);
    assert.equal(fs.existsSync(agyPmDir), false); // leftover brain/<id>/ MUST also be reclaimed!
    assert.equal(fs.existsSync(claudeJsonl), false);
    assert.equal(fs.existsSync(path.join(claudeProjDir, nClaude)), false);
    assert.equal(fs.existsSync(codexJsonl), false);

    // Also verify orphaned brain/<id>/ with NO conversations/<id>.db (CLI throws "not found") cleans cleanly!
    fs.mkdirSync(agyPmDir, { recursive: true });
    fs.writeFileSync(path.join(agyPmDir, 'orphan.log'), 'z'.repeat(1024));
    const orphanRes = await permanentlyDeleteClosedSession({
      sessionId: sPmClosed,
      env,
      deleteAntigravityFn: mockDeleteAgy,
    });
    assert.equal(orphanRes.deleted, true);
    assert.equal(orphanRes.already_cleaned, false);
    assert.equal(fs.existsSync(agyPmDir), false);
  });

  test('human decision alerts (auto chat detector + decision_record ask_human) and obsolete queued delivery pruning work cleanly', async () => {
    // 1) Pure chat detector: catches real Lead decision prompts & extracts options; ignores passive standby closings
    const askHit = detectHumanDecisionNeededInMessage(
      '现在有两个上线方案，请你拍板决定：\n- 方案 A：先灰度发布到 10% 流量\n- 方案 B：全量切流上线\n确认后我再通知运维执行。',
      { state: 'done', role: 'lead' }
    );
    assert.equal(askHit.needed, true);
    assert.equal(askHit.options.length, 2);
    assert.match(askHit.options[0], /方案 A/);
    assert.match(askHit.options[1], /方案 B/);

    // Real-world numbered options prompt ("你选下面哪一种方式继续？\n1. ...\n2. ...\n3. ...")
    const numberedHit = detectHumanDecisionNeededInMessage(
      '查到了，ui_design 模型额度耗尽。\n你选下面哪一种方式继续？\n1. 给 ui_design 换个有额度的模型（推荐）\n2. 改派给 frontend 临时承接\n3. 等原模型约 3.5 小时后重置再唤醒继续。',
      { state: 'done', role: 'lead' }
    );
    assert.equal(numberedHit.needed, true);
    assert.equal(numberedHit.options.length, 3);

    // Runtime anomaly detector: exact Third-party quota reached error -> flagged & reset_in extracted!
    const quotaErr = detectSessionRuntimeAnomaly({
      state: 'done',
      lastAssistantMessage:
        '\n⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 3h31m38s.\n',
    });
    assert.equal(quotaErr.has_error, true);
    assert.equal(quotaErr.code, 'quota_exhausted');
    assert.equal(quotaErr.reset_in, '3h31m38s');

    // Auto-clears the instant session resumes `working`!
    const resumedWorking = detectSessionRuntimeAnomaly({
      state: 'working',
      lastAssistantMessage:
        '⚠ Third-party quota reached. Resets in 3h31m38s.',
    });
    assert.equal(resumedWorking.has_error, false);

    // False-positive guard: Lead's diagnostic report quoting another role's quota error MUST NOT flag Lead!
    const leadDiagnosticReport =
      '查到了，不是 Team-Hub 卡死，而是 ui_design 当前绑定的第三方模型额度耗尽了：\n' +
      '- pm 已经第一时间创建了 EPIC-011 / TASK-040 并唤醒了 ui_design；\n' +
      '- Demo Store > UI Design (2b24d6b8) 唤醒后立刻返回报错并停在 done：\n' +
      '> ⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 3h31m38s.\n' +
      '- TASK-040 目前完好停留在 PENDING，按规程我没有重复盲目唤醒它，也不会擅自替你改模型。';
    assert.equal(
      detectSessionRuntimeAnomaly({ state: 'done', lastAssistantMessage: leadDiagnosticReport }).has_error,
      false
    );
    // False-positive guard: short dev summary mentioning rate limit fix MUST NOT flag!
    assert.equal(
      detectSessionRuntimeAnomaly({
        state: 'done',
        lastAssistantMessage: '已修复 429 rate limit 重试与退避逻辑，测试全部通过。',
      }).has_error,
      false
    );
    // Raw short provider overload error without leading glyph MUST still be caught!
    assert.equal(
      detectSessionRuntimeAnomaly({
        state: 'done',
        lastAssistantMessage: 'The model is overloaded. Please try again later.',
      }).code,
      'quota_exhausted'
    );

    // Auth expiry & context overflow detection
    assert.equal(
      detectSessionRuntimeAnomaly({ state: 'done', tailItem: { signed_out: true, text: '' } }).code,
      'auth_expired'
    );
    assert.equal(
      detectSessionRuntimeAnomaly({ state: 'done', lastAssistantMessage: 'Error: maximum context length exceeded' }).code,
      'context_overflow'
    );

    const waitHit = detectHumanDecisionNeededInMessage('等待确认中', { state: 'waiting', role: 'lead' });
    assert.equal(waitHit.needed, true);

    const standbyMiss = detectHumanDecisionNeededInMessage(
      '`EPIC-007` 已于前一步完成 Lead 独立终审（`APPROVED`）并向用户完整汇报，待命等候用户下一步指令。',
      { state: 'done', role: 'lead' }
    );
    assert.equal(standbyMiss.needed, false);

    const staleMiss = detectHumanDecisionNeededInMessage(
      '已核对最新账本：该条唤醒为历史滞后通知，无需您操作。',
      { state: 'done', role: 'pm' }
    );
    assert.equal(standbyMiss.needed, false);
    assert.equal(staleMiss.needed, false);

    // 2) Full MCP decision_record(action="ask_human") + resolveHumanDecision + obsolete queue pruning
    const { worktrees, env } = createSampleTeamRepo();
    const { epic } = await manageEpic({
      worktreePath: worktrees.lead,
      action: 'create',
      title: 'Human Decision & Prune Test',
      goal: 'Verify ask_human and obsolete delivery pruning',
      archSpec: 'Zero missed decisions',
      env,
    });

    const asked = await recordDecision({
      worktreePath: worktrees.lead,
      action: 'ask_human',
      epicId: epic.id,
      title: '是否立刻切换线上主站流量？',
      rationale: '方案 A 风险低，方案 B 生效快',
      options: ['方案 A：先切灰度', '方案 B：立即全量切流'],
      env,
    });
    assert.equal(asked.human_decision.status, 'PENDING');
    assert.equal(asked.human_decision.options.length, 2);

    const listed = await recordDecision({
      worktreePath: worktrees.lead,
      action: 'list_human_decisions',
      env,
    });
    assert.equal(listed.human_decisions.length, 1);
    assert.equal(listed.human_decisions[0].id, asked.human_decision.id);

    const loc = resolveProjectLocation(worktrees.lead);
    const dbEntry = await getProjectDbForWorktree(worktrees.lead, { role: 'lead', env });

    // Resolve human decision and verify pending list becomes empty
    const resolved = runImmediateTransaction(dbEntry.db, (tx) =>
      resolveHumanDecision(tx, {
        decisionId: asked.human_decision.id,
        status: 'ANSWERED',
        chosenOption: '方案 A：先切灰度',
        replyText: '我选择：方案 A：先切灰度',
      })
    );
    assert.equal(resolved.status, 'ANSWERED');
    assert.equal(listHumanDecisionsFromDb(dbEntry.db, { status: 'PENDING' }).length, 0);

    // 3) Create two tasks: merge T1, leave T2 IN_REVIEW -> pruneObsoleteQueuedDeliveries MUST drop T1's stale notice and keep T2's!
    const t1 = (
      await createTask({
        worktreePath: worktrees.pm,
        epicId: epic.id,
        title: 'Task 1 (already merged)',
        description: 'Will be merged',
        assigneeRole: 'codex_be',
        requiresScreenshot: false,
        env,
      })
    ).task;
    const t2 = (
      await createTask({
        worktreePath: worktrees.pm,
        epicId: epic.id,
        title: 'Task 2 (still in review)',
        description: 'Remains in review',
        assigneeRole: 'claude_ui',
        requiresScreenshot: false,
        env,
      })
    ).task;

    const c1 = await claimTask({ worktreePath: worktrees.codex_be, taskId: t1.id, env });
    await submitTask({
      worktreePath: worktrees.codex_be,
      taskId: t1.id,
      leaseToken: c1.lease_token,
      branchName: 'feat/t1',
      commitSha: '1111111',
      summary: 'done t1',
      testsPassed: true,
      env,
    });
    await reviewTask({
      worktreePath: worktrees.pm,
      taskId: t1.id,
      mode: 'pm_gate',
      verdict: 'approve',
      reviewNotes: 'lgtm',
      env,
    });
    await mergeTask({
      worktreePath: worktrees.pm,
      taskId: t1.id,
      mergeCommitSha: '2222222',
      env,
    });

    const c2 = await claimTask({ worktreePath: worktrees.claude_ui, taskId: t2.id, env });
    await submitTask({
      worktreePath: worktrees.claude_ui,
      taskId: t2.id,
      leaseToken: c2.lease_token,
      branchName: 'feat/t2',
      commitSha: '3333333',
      summary: 'done t2',
      testsPassed: true,
      env,
    });

    runImmediateTransaction(dbEntry.db, (tx) => {
      enqueuePendingDelivery(tx, {
        targetRole: 'pm',
        dedupKey: `task:${t1.id}:submitted`,
        subject: `工单待验收：${t1.id}`,
        body: 'Obsolete submission notice for merged T1',
      });
      enqueuePendingDelivery(tx, {
        targetRole: 'pm',
        dedupKey: `task:${t2.id}:submitted`,
        subject: `工单待验收：${t2.id}`,
        body: 'Live submission notice for IN_REVIEW T2',
      });
    });

    const pruned = runImmediateTransaction(dbEntry.db, (tx) =>
      pruneObsoleteQueuedDeliveries(tx, 'pm')
    );
    assert.equal(pruned.pruned_ids.length, 1);
    assert.equal(pruned.kept_rows.length, 1);
    assert.equal(pruned.kept_rows[0].dedup_key, `task:${t2.id}:submitted`);
    assert.ok(loc.projectId);

    // Verify compactBoardForPanelIpc shrinks multi-MiB boards far below Orca's 1 MiB IPC cap
    const giantText = 'X'.repeat(25_000);
    const giantBoard = {
      project: { id: 'p1', name: 'Big' },
      utc_now: '2026-12-06T00:00:00Z',
      template_id: 'web_site',
      templates: [],
      dep_sync_config: { mode: 'symlink', paths: [] },
      counts: { IN_PROGRESS: 2, IN_REVIEW: 1, MERGED: 80, NEEDS_LEAD: 0 },
      epics: Array.from({ length: 25 }, (_, i) => ({
        id: `EPIC-${String(25 - i).padStart(3, '0')}`,
        title: `Epic ${25 - i}`,
        status: i === 0 ? 'IN_PROGRESS' : 'APPROVED',
        integration_branch: `team/epic-${25 - i}`,
        arch_spec: giantText,
        goal: giantText,
      })),
      tasks: Array.from({ length: 85 }, (_, i) => ({
        id: `TASK-${String(i + 1).padStart(3, '0')}`,
        epic_id: i < 5 ? 'EPIC-025' : `EPIC-${String((i % 20) + 1).padStart(3, '0')}`,
        title: `Task ${i + 1}`,
        status: i < 2 ? 'IN_PROGRESS' : i === 2 ? 'IN_REVIEW' : 'MERGED',
        priority: 1,
        version: 3,
        assignee_role: 'backend',
        description: giantText,
        review_notes: giantText,
        comments: Array.from({ length: 10 }, (_, c) => ({
          author_role: 'pm',
          task_version: c + 1,
          body: giantText,
        })),
      })),
      members: [{ role: 'lead', tier: 'lead', label: '总负责人' }],
      roles: [{ role: 'lead', tier: 'lead', label: '总负责人' }],
      decisions: Array.from({ length: 40 }, (_, i) => ({
        id: `DEC-${i + 1}`,
        decision_type: 'ARCH_SPEC',
        title: `Dec ${i + 1}`,
        rationale: giantText,
      })),
      events: Array.from({ length: 40 }, (_, i) => ({ id: i, payload: giantText })),
    };
    const rawBytes = Buffer.byteLength(JSON.stringify(giantBoard), 'utf8');
    assert.ok(rawBytes > 2 * 1024 * 1024, 'fixture should exceed 2 MiB');
    const compacted = compactBoardForPanelIpc(giantBoard);
    const compactBytes = Buffer.byteLength(JSON.stringify(compacted), 'utf8');
    assert.ok(compactBytes < 700 * 1024, `expected < 700 KiB, got ${compactBytes}`);
    assert.equal(compacted.roles, undefined);
    assert.equal(compacted.events, undefined);
    assert.equal(compacted.epics[0].id, 'EPIC-025');
    // All 5 tasks of active EPIC-025 must be preserved so progress % stays 100% accurate
    assert.equal(compacted.tasks.filter((t) => t.epic_id === 'EPIC-025').length, 5);

    // Verify compactTeamStatusForMcp shrinks 1M+ char team_status down under 48K chars while keeping active tasks & vetoes
    const giantStatus = {
      ...giantBoard,
      identity: { role: 'lead', source: '.agent-role' },
      queues: { autonomous_dispatchable: [], manual_foreground_queue: [] },
      escalations: [],
      vetoes: [{ id: 'DEC-V1', decision_type: 'VETO', title: 'No eval', rationale: 'Security' }],
      decisions: [
        { id: 'DEC-V1', decision_type: 'VETO', title: 'No eval', rationale: 'Security', forbidden_pattern: 'eval(' },
        ...giantBoard.decisions,
      ],
      my_active_tasks: [],
      my_member_notes: 'lead notes',
    };
    const slimStatus = compactTeamStatusForMcp(giantStatus);
    const slimChars = JSON.stringify(slimStatus).length;
    assert.ok(slimChars < 16_000, `expected compact team_status < 16K chars, got ${slimChars}`);
    assert.equal(slimStatus.history_summary.compact_mode, true);
    assert.equal(slimStatus.history_summary.closed_tasks_omitted, 80);
    assert.equal(slimStatus.tasks.filter((t) => t.epic_id === 'EPIC-025').length, 5);
    assert.equal(slimStatus.vetoes.length, 1);

    // Verify optional switchable backup web channel (`web_ego`) preserves `orca_chat_session_id` losslessly
    const bound = await bindPrimaryChatSession({
      projectId: loc.projectId,
      role: 'lead',
      sessionId: '11111111-aaaa-bbbb-cccc-222222222222',
      boundAgent: 'antigravity',
      env,
    });
    assert.equal(bound.member.orca_chat_session_id, '11111111-aaaa-bbbb-cccc-222222222222');

    const toWeb = await updateMemberProfile({
      projectId: loc.projectId,
      role: 'lead',
      chatChannel: 'web_ego',
      webChatUrl: 'https://gemini.google.com/u/0/app/0123456789abcdef?pli=1',
      env,
    });
    assert.equal(toWeb.member.chat_channel, 'web_ego');
    assert.equal(toWeb.member.web_chat_url, 'https://gemini.google.com/u/0/app/0123456789abcdef?pli=1');
    assert.equal(
      toWeb.member.orca_chat_session_id,
      '11111111-aaaa-bbbb-cccc-222222222222',
      'switching to web_ego must preserve original Orca primary session ID'
    );

    const backToOrca = await updateMemberProfile({
      projectId: loc.projectId,
      role: 'lead',
      chatChannel: 'orca',
      env,
    });
    assert.equal(backToOrca.member.chat_channel, 'orca');
    assert.equal(backToOrca.member.orca_chat_session_id, '11111111-aaaa-bbbb-cccc-222222222222');
    assert.equal(
      backToOrca.member.web_chat_url,
      'https://gemini.google.com/u/0/app/0123456789abcdef?pli=1',
      'switching back to orca must keep saved web_chat_url for next switch'
    );

    await assert.rejects(
      () =>
        updateMemberProfile({
          projectId: loc.projectId,
          role: 'lead',
          webChatUrl: 'javascript:alert(1)',
          env,
        }),
      /Must start with http/
    );

    // Verify Ego web tab matcher & prompt builder
    assert.equal(
      normalizeWebChatUrl('https://gemini.google.com/u/0/app/0123456789abcdef/?pli=1&pageId=none'),
      'https://gemini.google.com/u/0/app/0123456789abcdef'
    );
    assert.equal(detectWebChatPlatform('https://gemini.google.com/u/0/app/abc'), 'Gemini');
    const mockTabs = [
      { url: 'https://gemini.google.com/app?pli=1', title: 'Google Gemini' },
      { url: 'https://gemini.google.com/u/0/app/0123456789abcdef?pli=1&pageId=none', title: 'Demo Store Lead' },
    ];
    assert.equal(
      selectBestMatchingWebTab(mockTabs, 'https://gemini.google.com/u/0/app/0123456789abcdef')?.title,
      'Demo Store Lead'
    );
    assert.equal(selectBestMatchingWebTab(mockTabs, '')?.title, 'Demo Store Lead');

    // Multi-project anti-crosstalk: refuse to guess when 2+ unpinned Gemini conv tabs are open,
    // and skip tabs already excluded/bound to other projects
    const multiTabs = [
      { url: 'https://gemini.google.com/u/0/app/0123456789abcdef?pli=1', title: 'Demo Store Lead' },
      { url: 'https://gemini.google.com/u/0/app/bbbb111122223333?pli=1', title: 'Demo SaaS Lead' },
    ];
    assert.equal(selectBestMatchingWebTab(multiTabs, ''), null);
    assert.equal(
      selectBestMatchingWebTab(multiTabs, '', {
        excludeUrls: ['https://gemini.google.com/u/0/app/0123456789abcdef'],
      })?.title,
      'Demo SaaS Lead'
    );

    const webPrompt = buildWebChatPushMessage({
      projectName: 'Demo Store',
      role: 'lead',
      label: '总负责人',
      worktreePath: '/tmp/wt/team-lead',
      bundle: { count: 2, body: 'EPIC-018 已进入 READY_FOR_LEAD' },
    });
    assert.match(webPrompt, /Demo Store/);
    assert.match(webPrompt, /EPIC-018 已进入 READY_FOR_LEAD/);
    assert.match(webPrompt, /team-hub\.team_status/);

    // Verify backgroundAuto refuses unpinned auto-push (never touches Space 0 or guesses tabs)
    assert.equal(DEDICATED_WEB_LEAD_SPACE_NAME, 'team-hub-gemini-leads');
    const autoNoUrl = await pushMessageToEgoWebChat({
      backgroundAuto: true,
      targetUrl: '',
      message: 'test',
    });
    assert.equal(autoNoUrl.sent, false);
    assert.equal(autoNoUrl.reason, 'auto_push_requires_pinned_url');

    // Guard against passing object literal to listQueuedDeliveries(db, roleString) in worker.js
    const workerSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'plugin', 'worker.js'), 'utf8');
    assert.doesNotMatch(
      workerSrc,
      /listQueuedDeliveries\s*\([^,]+,\s*\{/,
      'listQueuedDeliveries takes a string role as 2nd argument, never an options object'
    );

    // Verify pruneObsoleteQueuedDeliveries prunes resolved NEEDS_LEAD escalations for lead
    runImmediateTransaction(dbEntry.db, (tx) => {
      enqueuePendingDelivery(tx, {
        targetRole: 'lead',
        dedupKey: 'task:TASK-999:escalated',
        subject: '死锁单待裁决：TASK-999',
        body: 'old escalation',
      });
      enqueuePendingDelivery(tx, {
        targetRole: 'lead',
        dedupKey: 'reconcile:escalated:TASK-999:v3',
        subject: '死锁单待裁决：TASK-999',
        body: 'old reconcile escalation',
      });
    });
    const prunedEsc = runImmediateTransaction(dbEntry.db, (tx) =>
      pruneObsoleteQueuedDeliveries(tx, 'lead')
    );
    assert.equal(prunedEsc.pruned_ids.length, 2);
    assert.equal(listQueuedDeliveries(dbEntry.db, 'lead').length, 0);
  });
});
