#!/usr/bin/env node
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { getLatestMcpSourceMtimeMs } from '../core/catalog.js';
import { closeAllDbs } from '../core/db.js';
import {
  TeamHubError,
  arbitrateTask,
  claimTask,
  compactTeamStatusForMcp,
  createTask,
  getTeamStatus,
  heartbeatTask,
  manageEpic,
  mergeTask,
  notifyRole,
  recordDecision,
  reviewTask,
  submitTask,
} from '../core/engine.js';

/**
 * Team-Hub Stdio MCP Server (JSON-RPC 2.0 over newline-delimited stdio).
 *
 * Engineering invariants:
 * - ZERO `console.log` anywhere! Stdout is strictly reserved for JSON-RPC frames.
 * - All diagnostics go to stderr via `console.error`.
 * - Exactly 11 strongly-constrained tools, EVERY tool requires `worktree_path`.
 */

const SERVER_INFO = {
  name: 'team-hub',
  version: '1.3.0',
};

const BOOT_SOURCE_MTIME_MS = getLatestMcpSourceMtimeMs();
const BOOT_STARTED_AT = new Date().toISOString();

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
]);

const ROLE_SLUG_PATTERN = '^[a-zA-Z][a-zA-Z0-9_-]{1,31}$';
const EXECUTION_MODE_ENUM = ['interactive', 'autonomous', 'cron', 'overnight', 'batch'];

const COMMON_AUTH_PROPS = {
  worktree_path: {
    type: 'string',
    minLength: 1,
    description:
      'REQUIRED absolute path of your current Git worktree (used for multi-project DB routing and 3-level anti-spoofing role resolution).',
  },
  claimed_role: {
    type: 'string',
    pattern: ROLE_SLUG_PATTERN,
    description:
      'Optional functional role assertion (e.g. lead, pm, ui_design, frontend, backend, seo_opt, custom role); rejected with IDENTITY_MISMATCH if it conflicts with .agent-role or worktree binding. "human" is forbidden.',
  },
  execution_mode: {
    type: 'string',
    enum: EXECUTION_MODE_ENUM,
    description:
      'Caller execution mode. MUST be "interactive" for agy_seo or any manual_only role; autonomous/overnight modes are code-level blocked for manual_only roles.',
  },
};

export const TOOLS = [
  {
    name: 'team_status',
    description:
      'Inspect live project status, epics, tasks, queues (autonomous_dispatchable strictly excludes agy_seo), my_active_tasks (zero-amnesia recovery for restarted workers with full description, decisions, review_notes, and own lease_token), active vetoes/decisions, escalations, and auto-sweep expired UTC leases.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['worktree_path'],
      properties: {
        ...COMMON_AUTH_PROPS,
        epic_id: { type: 'string', description: 'Optional Epic ID filter (e.g. EPIC-001).' },
        include_events: { type: 'boolean', default: true },
        event_limit: { type: 'integer', minimum: 1, maximum: 200, default: 10 },
        include_history: {
          type: 'boolean',
          default: false,
          description:
            'When false (default), returns compact active Epics/tasks + slim summaries of closed history (~10-25KB instead of dumping all historical merged tasks). Set true or pass epic_id for full history.',
        },
      },
    },
  },
  {
    name: 'epic_manage',
    description:
      'Manage Epics. `create` & `finalize_review` are LEAD-only; `set_integration_branch` is PM/LEAD; `list` is open to all roles.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['worktree_path', 'action'],
      properties: {
        ...COMMON_AUTH_PROPS,
        action: {
          type: 'string',
          enum: ['create', 'finalize_review', 'set_integration_branch', 'list'],
        },
        epic_id: { type: 'string' },
        title: { type: 'string' },
        goal: { type: 'string' },
        arch_spec: { type: 'string', description: 'Architecture specification & hard boundaries written by lead.' },
        acceptance_criteria: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
        },
        base_branch: { type: 'string', default: 'main' },
        integration_branch: { type: 'string' },
        verdict: { type: 'string', enum: ['approve', 'reject'] },
        note: { type: 'string' },
        final_commit_sha: { type: 'string' },
        status: {
          type: 'string',
          enum: ['OPEN', 'IN_PROGRESS', 'READY_FOR_LEAD', 'APPROVED', 'REJECTED', 'ARCHIVED'],
        },
      },
    },
  },
  {
    name: 'decision_record',
    description:
      'Manage architectural norms, historical VETO decisions, durable member memory cards, and urgent human decision prompts. `add`/`supersede` are LEAD-only; `ask_human` (LEAD/PM) pins a high-priority attention banner + desktop notification + status bar alert asking the human user to choose/approve; `set_member_note` updates durable per-role notes; `list`, `list_members` & `list_human_decisions` are open to all roles.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['worktree_path', 'action'],
      properties: {
        ...COMMON_AUTH_PROPS,
        action: {
          type: 'string',
          enum: [
            'add',
            'list',
            'supersede',
            'set_member_note',
            'list_members',
            'ask_human',
            'list_human_decisions',
          ],
        },
        epic_id: { type: 'string' },
        decision_id: { type: 'string' },
        title: {
          type: 'string',
          description: 'Decision title (for add) or concise question requiring human approval/choice (for ask_human).',
        },
        decision_type: {
          type: 'string',
          enum: ['ARCHITECTURE', 'VETO', 'ARBITRATION', 'CONVENTION'],
          default: 'ARCHITECTURE',
        },
        rationale: {
          type: 'string',
          description: 'Decision rationale (for add) or concise tradeoff context (for ask_human).',
        },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional quick-choice buttons shown to the human user when action="ask_human" (e.g. ["方案 A：灰度发布", "方案 B：暂缓发布"]).',
        },
        forbidden_pattern: {
          type: 'string',
          description: 'Explicitly forbidden approach/library/pattern when decision_type is VETO.',
        },
        reason: { type: 'string', description: 'Reason when superseding a decision.' },
        include_superseded: { type: 'boolean', default: false },
        target_role: {
          type: 'string',
          pattern: ROLE_SLUG_PATTERN,
          description: 'Target role slug for action="set_member_note" (defaults to caller role).',
        },
        member_notes: {
          type: 'string',
          description: 'Durable memory / preferences card saved for the member role.',
        },
      },
    },
  },
  {
    name: 'task_create',
    description:
      'PM-only: Create an atomic worker ticket with prerequisite DAG dependencies (`depends_on`), file_scope anti-conflict boundaries, and screenshot gating. Supports any functional worker role slug (template or custom). `agy_seo` and any manual_only role are forced to auto_dispatch=false.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['worktree_path', 'epic_id', 'title', 'description', 'assignee_role'],
      properties: {
        ...COMMON_AUTH_PROPS,
        epic_id: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
        assignee_role: {
          type: 'string',
          pattern: ROLE_SLUG_PATTERN,
          description: 'Functional worker role slug (e.g. ui_design, frontend, backend, seo_opt, docs_prep, ops_release, general_dev, or custom role; cannot be lead/pm/human).',
        },
        depends_on: {
          type: 'array',
          items: { type: 'string' },
          description: 'Prerequisite task IDs that must reach MERGED before this task is claimable.',
        },
        priority: {
          type: 'integer',
          minimum: 0,
          maximum: 3,
          default: 2,
          description: '0=P0 Critical, 1=P1 High, 2=P2 Normal, 3=P3 Low.',
        },
        file_scope: {
          type: 'array',
          items: { type: 'string' },
          description: 'Owned file paths/globs to prevent parallel worker merge conflicts.',
        },
        acceptance_criteria: { type: 'string' },
        requires_screenshot: {
          type: 'boolean',
          description: 'Defaults to the role profile setting (true for UI/visual/frontend/SEO roles).',
        },
        max_retries: { type: 'integer', minimum: 1, maximum: 10, default: 3 },
        allow_autonomous: {
          type: 'boolean',
          description: 'Hard rejected if true for agy_seo or any manual_only role.',
        },
        rotate_session: {
          type: 'boolean',
          default: false,
          description:
            'Optional (PM-only, workers-only): request rotating the worker to a fresh primary chat session for a new major phase. HARD-REJECTED during CHANGES_REQUESTED rework, open ops_release release windows, or for lead/pm.',
        },
      },
    },
  },
  {
    name: 'task_claim',
    description:
      'Workers-only (any functional worker role): Atomically claim a ready task (all depends_on MERGED) with a UTC lease_token and receive Epic arch_spec + active vetoes + durable member_notes. HARD REDLINE: `agy_seo` and any manual_only role MUST pass execution_mode="interactive".',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['worktree_path'],
      properties: {
        ...COMMON_AUTH_PROPS,
        task_id: { type: 'string', description: 'Optional specific task ID; omit to claim highest-priority ready task.' },
        lease_minutes: { type: 'number', minimum: 1, maximum: 240, default: 30 },
        branch_name: { type: 'string' },
      },
    },
  },
  {
    name: 'task_heartbeat',
    description:
      'Workers-only: Extend the active UTC lease on an IN_PROGRESS task and log progress.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['worktree_path', 'task_id', 'lease_token'],
      properties: {
        ...COMMON_AUTH_PROPS,
        task_id: { type: 'string' },
        lease_token: { type: 'string' },
        lease_minutes: { type: 'number', minimum: 1, maximum: 240, default: 30 },
        progress_note: { type: 'string' },
      },
    },
  },
  {
    name: 'task_submit',
    description:
      'Workers-only: Submit an implemented task with branch_name, commit_sha, summary, test results, and screenshots (mandatory when requires_screenshot=true) for PM review.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['worktree_path', 'task_id', 'lease_token', 'branch_name', 'commit_sha', 'summary'],
      properties: {
        ...COMMON_AUTH_PROPS,
        task_id: { type: 'string' },
        lease_token: { type: 'string' },
        branch_name: { type: 'string' },
        commit_sha: { type: 'string', pattern: '^[0-9a-fA-F]{7,40}$' },
        summary: { type: 'string' },
        tests_passed: { type: 'boolean' },
        test_command: { type: 'string' },
        screenshots: { type: 'array', items: { type: 'string' } },
        diff_summary: { type: 'string' },
        notes: { type: 'string' },
        expected_version: {
          type: 'integer',
          minimum: 1,
          description: 'Optional optimistic CAS guard: refuses if task version advanced.',
        },
      },
    },
  },
  {
    name: 'task_review',
    description:
      'Review an IN_REVIEW task. PM runs `mode="pm_gate"` with verdict `approve` (requires screenshot_verified=true when requires_screenshot=true) or `reject` (auto-escalates to NEEDS_LEAD at max_retries). Any independent worker role (e.g. backend, qa_audit, fact_check, codex_be) may run read-only `mode="cross_review"` with verdict LGTM | CONCERNS | BLOCK (permanently blocked if that role ever held a Claim on this task).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['worktree_path', 'task_id', 'verdict', 'review_notes'],
      properties: {
        ...COMMON_AUTH_PROPS,
        task_id: { type: 'string' },
        verdict: {
          type: 'string',
          enum: ['approve', 'reject', 'LGTM', 'CONCERNS', 'BLOCK', 'lgtm', 'concerns', 'block'],
        },
        review_notes: { type: 'string' },
        screenshot_verified: { type: 'boolean', default: false },
        mode: { type: 'string', enum: ['pm_gate', 'cross_review'] },
        expected_version: { type: 'integer', minimum: 1 },
      },
    },
  },
  {
    name: 'task_merge',
    description:
      'PM-only: Mark an APPROVED task as MERGED after merging its commit into the Epic integration_branch. Automatically unblocks dependent tasks and promotes Epic to READY_FOR_LEAD once all tasks merge.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['worktree_path', 'task_id', 'merge_commit_sha'],
      properties: {
        ...COMMON_AUTH_PROPS,
        task_id: { type: 'string' },
        merge_commit_sha: { type: 'string', pattern: '^[0-9a-fA-F]{7,40}$' },
        integration_branch: { type: 'string' },
        merge_notes: { type: 'string' },
        expected_version: { type: 'integer', minimum: 1 },
      },
    },
  },
  {
    name: 'task_arbitrate',
    description:
      'Thread comments, escape hatches & deadlock arbitration. `comment`: append a handoff note to a task thread (supports expected_version CAS guard); `release`: Worker voluntarily releases its own IN_PROGRESS lease back to PENDING; `force_unlock`: PM/LEAD forcibly unlocks a stuck task (optionally reassign_role & reset_retries); `escalate`: PM or assigned worker -> NEEDS_LEAD; `resolve`: LEAD-only binding ruling; `cancel`: LEAD or PM cancels obsolete/duplicate task.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['worktree_path', 'task_id', 'action'],
      properties: {
        ...COMMON_AUTH_PROPS,
        task_id: { type: 'string' },
        action: {
          type: 'string',
          enum: ['comment', 'release', 'force_unlock', 'escalate', 'resolve', 'cancel'],
        },
        comment_body: { type: 'string', description: 'Message body for action="comment".' },
        expected_version: {
          type: 'integer',
          minimum: 1,
          description: 'Optional optimistic lock CAS check; returns STALE_VERSION + recent comments if outdated.',
        },
        lease_token: { type: 'string', description: 'Optional active lease token when worker calls action="release".' },
        reason: { type: 'string' },
        ruling: { type: 'string' },
        next_status: { type: 'string', enum: ['PENDING', 'CHANGES_REQUESTED', 'CANCELLED'], default: 'PENDING' },
        reassign_role: {
          type: 'string',
          pattern: ROLE_SLUG_PATTERN,
          description: 'Optional worker role slug to reassign the task to.',
        },
        reset_retries: { type: 'boolean', default: true },
        max_retries: { type: 'integer', minimum: 1, maximum: 10 },
        record_decision: {
          type: 'object',
          additionalProperties: false,
          required: ['title'],
          properties: {
            title: { type: 'string' },
            decision_type: { type: 'string', enum: ['ARCHITECTURE', 'VETO', 'ARBITRATION', 'CONVENTION'] },
            rationale: { type: 'string' },
            forbidden_pattern: { type: 'string' },
          },
        },
      },
    },
  },
  {
    name: 'notify_role',
    description:
      'Actively wake or notify a downstream/upstream team role (e.g. lead waking pm after epic_manage, pm waking frontend/backend after task_create, worker pinging pm on handoff). The Orca Team-Hub worker delivers the prompt directly into the target role chat within ~2s (strictly respects manual_only/agy_seo redline).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['worktree_path', 'target_role', 'message'],
      properties: {
        ...COMMON_AUTH_PROPS,
        target_role: {
          type: 'string',
          pattern: ROLE_SLUG_PATTERN,
          description: 'Target team role slug to wake/notify (e.g. pm, lead, frontend, backend, ui_design, ops_release; "human" is forbidden).',
        },
        message: {
          type: 'string',
          minLength: 1,
          description: 'Actionable handoff instruction or status summary delivered to the target role.',
        },
        epic_id: { type: 'string', description: 'Optional related Epic ID.' },
        task_id: { type: 'string', description: 'Optional related Task ID.' },
        urgent: { type: 'boolean', default: false, description: 'Also show a desktop notification in Orca.' },
        rotate_session: {
          type: 'boolean',
          default: false,
          description:
            'Optional (PM-only, workers-only): explicitly rotate the target worker to ONE fresh primary chat session (only for cross-phase handoffs or unrecoverable context). HARD-REJECTED for lead/pm, during CHANGES_REQUESTED rework, or during an active ops_release window.',
        },
      },
    },
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

async function dispatchTool(name, args, env = process.env) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new TeamHubError('INVALID_INPUT', `Tool "${name}" requires an object arguments payload.`);
  }
  if (!args.worktree_path || typeof args.worktree_path !== 'string' || !args.worktree_path.trim()) {
    throw new TeamHubError(
      'INVALID_INPUT',
      `Tool "${name}" requires a non-empty string "worktree_path".`
    );
  }
  if (
    typeof args.claimed_role === 'string' &&
    args.claimed_role.trim().toLowerCase() === 'human'
  ) {
    throw new TeamHubError(
      'HUMAN_ROLE_FORBIDDEN_IN_MCP',
      'Role "human" is strictly forbidden via MCP. Human actions must be executed in the Web Board or Orca Panel.'
    );
  }

  const common = {
    worktreePath: args.worktree_path,
    claimedRole: args.claimed_role,
    executionMode: args.execution_mode,
    env,
  };

  switch (name) {
    case 'team_status': {
      const fullStatus = await getTeamStatus({
        ...common,
        epicId: args.epic_id || null,
        includeEvents: args.include_events !== false,
        eventLimit: typeof args.event_limit === 'number' ? args.event_limit : 10,
      });
      return compactTeamStatusForMcp(fullStatus, {
        epicId: args.epic_id || null,
        includeHistory: Boolean(args.include_history),
      });
    }

    case 'epic_manage':
      return manageEpic({
        ...common,
        action: args.action,
        epicId: args.epic_id,
        title: args.title,
        goal: args.goal,
        archSpec: args.arch_spec,
        acceptanceCriteria: args.acceptance_criteria,
        baseBranch: args.base_branch || 'main',
        integrationBranch: args.integration_branch,
        verdict: args.verdict,
        note: args.note,
        finalCommitSha: args.final_commit_sha,
        status: args.status,
      });

    case 'decision_record':
      return recordDecision({
        ...common,
        action: args.action,
        epicId: args.epic_id || null,
        decisionId: args.decision_id,
        title: args.title,
        decisionType: args.decision_type || 'ARCHITECTURE',
        rationale: args.rationale,
        options: Array.isArray(args.options) ? args.options : null,
        forbiddenPattern: args.forbidden_pattern || null,
        reason: args.reason || null,
        includeSuperseded: Boolean(args.include_superseded),
        targetRole: args.target_role || null,
        memberNotes: args.member_notes ?? null,
      });

    case 'task_create':
      return createTask({
        ...common,
        epicId: args.epic_id,
        title: args.title,
        description: args.description,
        assigneeRole: args.assignee_role,
        dependsOn: args.depends_on || [],
        priority: args.priority ?? 2,
        fileScope: args.file_scope || [],
        acceptanceCriteria: args.acceptance_criteria || '',
        requiresScreenshot: args.requires_screenshot,
        maxRetries: args.max_retries ?? 3,
        allowAutonomous: args.allow_autonomous,
        rotateSession: Boolean(args.rotate_session),
      });

    case 'task_claim':
      return claimTask({
        ...common,
        taskId: args.task_id || null,
        leaseMinutes: args.lease_minutes ?? 30,
        branchName: args.branch_name || null,
      });

    case 'task_heartbeat':
      return heartbeatTask({
        ...common,
        taskId: args.task_id,
        leaseToken: args.lease_token,
        leaseMinutes: args.lease_minutes ?? 30,
        progressNote: args.progress_note || null,
      });

    case 'task_submit':
      return submitTask({
        ...common,
        taskId: args.task_id,
        leaseToken: args.lease_token,
        branchName: args.branch_name,
        commitSha: args.commit_sha,
        summary: args.summary,
        testsPassed: args.tests_passed ?? null,
        testCommand: args.test_command || null,
        screenshots: args.screenshots || [],
        diffSummary: args.diff_summary || null,
        notes: args.notes || null,
        expectedVersion: args.expected_version ?? null,
      });

    case 'task_review':
      return reviewTask({
        ...common,
        taskId: args.task_id,
        verdict: args.verdict,
        reviewNotes: args.review_notes,
        screenshotVerified: Boolean(args.screenshot_verified),
        mode: args.mode,
        expectedVersion: args.expected_version ?? null,
      });

    case 'task_merge':
      return mergeTask({
        ...common,
        taskId: args.task_id,
        mergeCommitSha: args.merge_commit_sha,
        integrationBranch: args.integration_branch || null,
        mergeNotes: args.merge_notes || null,
        expectedVersion: args.expected_version ?? null,
      });

    case 'task_arbitrate':
      return arbitrateTask({
        ...common,
        taskId: args.task_id,
        action: args.action,
        leaseToken: args.lease_token || null,
        commentBody: args.comment_body || null,
        expectedVersion: args.expected_version ?? null,
        reason: args.reason || null,
        ruling: args.ruling || null,
        nextStatus: args.next_status || 'PENDING',
        reassignRole: args.reassign_role || null,
        resetRetries: args.reset_retries !== false,
        maxRetries: args.max_retries ?? null,
        recordDecisionInput: args.record_decision || null,
      });

    case 'notify_role':
      return notifyRole({
        ...common,
        targetRole: args.target_role,
        message: args.message,
        epicId: args.epic_id || null,
        taskId: args.task_id || null,
        urgent: Boolean(args.urgent),
        rotateSession: Boolean(args.rotate_session),
      });

    default:
      throw new TeamHubError('UNKNOWN_TOOL', `Unknown tool "${name}".`);
  }
}

function makeRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function makeRpcError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error: err };
}

export async function handleJsonRpcMessage(msg, env = process.env) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return makeRpcError(msg?.id ?? null, -32600, 'Invalid JSON-RPC 2.0 Request');
  }

  const isNotification = msg.id === undefined;
  const { id, method, params = {} } = msg;

  // Notifications must NOT produce a response
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return null;
  }
  if (isNotification && method.startsWith('notifications/')) {
    return null;
  }

  try {
    if (method === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26';
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : '2025-03-26';
      return makeRpcResult(id, {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: SERVER_INFO,
      });
    }

    if (method === 'ping') {
      return makeRpcResult(id, {});
    }

    if (method === 'resources/list') {
      return makeRpcResult(id, { resources: [] });
    }

    if (method === 'resources/templates/list') {
      return makeRpcResult(id, { resourceTemplates: [] });
    }

    if (method === 'prompts/list') {
      return makeRpcResult(id, { prompts: [] });
    }

    if (method === 'logging/setLevel') {
      return makeRpcResult(id, {});
    }

    if (method === 'tools/list') {
      return makeRpcResult(id, { tools: TOOLS });
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      if (!toolName || !TOOL_MAP.has(toolName)) {
        return makeRpcError(id, -32602, `Unknown tool: ${String(toolName)}`);
      }
      try {
        const result = await dispatchTool(toolName, params?.arguments, env);
        const currentMtimeMs = getLatestMcpSourceMtimeMs();
        const isStaleOnDisk = BOOT_SOURCE_MTIME_MS > 0 && currentMtimeMs > BOOT_SOURCE_MTIME_MS + 1000;
        const output =
          result && typeof result === 'object' && !Array.isArray(result)
            ? {
                ...result,
                mcp_runtime: {
                  version: SERVER_INFO.version,
                  pid: process.pid,
                  tool_count: TOOLS.length,
                  started_at: BOOT_STARTED_AT,
                  stale_on_disk: isStaleOnDisk,
                  ...(isStaleOnDisk
                    ? {
                        upgrade_notice:
                          'Team-Hub MCP source was updated on disk since this process started. Reload MCP or open a fresh chat to activate newly added tools/fields.',
                      }
                    : {}),
                },
              }
            : result;
        const serialized =
          toolName === 'team_status' ? JSON.stringify(output) : JSON.stringify(output, null, 2);
        return makeRpcResult(id, {
          content: [{ type: 'text', text: serialized }],
          isError: false,
        });
      } catch (err) {
        const errorBody = {
          error: {
            code: err?.code || 'INTERNAL_ERROR',
            message: err?.message || String(err),
            details: err?.details || {},
          },
        };
        return makeRpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify(errorBody, null, 2) }],
          isError: true,
        });
      }
    }

    if (isNotification) return null;
    return makeRpcError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    console.error('[team-hub-mcp] Unhandled error in method', method, err);
    if (isNotification) return null;
    return makeRpcError(id, -32603, err?.message || 'Internal error');
  }
}

function writeJsonLine(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

export function startStdioServer() {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  // Serialize handling to preserve JSON-RPC ordering per connection
  let chain = Promise.resolve();

  rl.on('line', (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    chain = chain
      .then(async () => {
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch (err) {
          writeJsonLine(makeRpcError(null, -32700, `Parse error: ${err.message}`));
          return;
        }
        const response = await handleJsonRpcMessage(parsed, process.env);
        if (response) {
          writeJsonLine(response);
        }
      })
      .catch((err) => {
        console.error('[team-hub-mcp] Transport loop failure:', err);
      });
  });

  const shutdown = () => {
    try {
      closeAllDbs();
    } catch (err) {
      console.error('[team-hub-mcp] Cleanup error:', err.message);
    }
  };

  rl.on('close', () => {
    chain.finally(() => {
      shutdown();
      process.exit(0);
    });
  });

  process.on('SIGINT', () => {
    shutdown();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    shutdown();
    process.exit(0);
  });

  console.error(`[team-hub-mcp] Ready (${SERVER_INFO.name} v${SERVER_INFO.version}, ${TOOLS.length} tools)`);
}

// Run when executed directly as CLI / MCP entrypoint
const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  startStdioServer();
}
