import crypto from 'node:crypto';
import fs from 'node:fs';
import { GOVERNANCE_ROLES, isGovernanceRole } from './context-monitor.js';
import {
  getProjectDbById,
  getProjectDbForWorktree,
  runImmediateTransaction,
  utcNow,
} from './db.js';
import { describeWorktreeSharedDeps, loadDepSyncConfig } from './deps.js';
import {
  AUTONOMOUS_WORKER_ROLES,
  IdentityError,
  MANUAL_ONLY_ROLES,
  ROLE_META,
  ROLES,
  WORKER_ROLES,
  getRoleMeta,
  getRoleTier,
  isWorkerRole,
  normalizeRole,
  resolveIdentity,
} from './identity.js';
import { getTemplate, listTemplates } from './templates.js';

/**
 * Team-Hub Core State Machine Engine.
 *
 * Guarantees:
 * - Every mutation executes inside `BEGIN IMMEDIATE ... COMMIT` with guaranteed `ROLLBACK` on failure.
 * - Every timestamp is UTC ISO-8601 (`new Date().toISOString()`), never SQLite `CURRENT_TIMESTAMP`.
 * - ZERO `console.log` calls (Stdio zero-pollution rule).
 * - Hard code-level + DB-level redline blocking `agy_seo` from overnight/autonomous loops.
 */

const SHA_PATTERN = /^[0-9a-fA-F]{7,40}$/;

export class TeamHubError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'TeamHubError';
    this.code = code;
    this.details = details;
  }
}

function wrapIdentity(params) {
  try {
    return resolveIdentity(params);
  } catch (err) {
    if (err instanceof IdentityError) {
      throw new TeamHubError(err.code, err.message, err.details);
    }
    throw err;
  }
}

function assertRole(identity, allowedRoles, actionName) {
  if (!allowedRoles.includes(identity.role)) {
    throw new TeamHubError(
      'PERMISSION_DENIED',
      `Role "${identity.role}" is not permitted to perform "${actionName}". Allowed: ${allowedRoles.join(', ')}.`,
      { role: identity.role, allowedRoles, actionName }
    );
  }
}

function assertWorkerRole(identity, actionName) {
  if (identity.tier !== 'worker') {
    throw new TeamHubError(
      'PERMISSION_DENIED',
      `Role "${identity.role}" (tier="${identity.tier}") is not permitted to perform "${actionName}". Worker role required.`,
      { role: identity.role, tier: identity.tier, actionName }
    );
  }
}

function assertPmOrWorker(identity, actionName) {
  if (identity.role !== 'pm' && identity.tier !== 'worker') {
    throw new TeamHubError(
      'PERMISSION_DENIED',
      `Role "${identity.role}" is not permitted to perform "${actionName}". Allowed: pm or worker roles.`,
      { role: identity.role, tier: identity.tier, actionName }
    );
  }
}

function isRoleManualOnly(db, role) {
  if (role === 'agy_seo') return true;
  if (db) {
    const prof = db.prepare(`SELECT manual_only FROM member_profiles WHERE role = ?`).get(role);
    if (prof) return Boolean(prof.manual_only);
  }
  return Boolean(getRoleMeta(role)?.manualOnly);
}

/**
 * HARD LOCK (Two-Tier New Session Permission):
 * `lead` (总负责人) and `pm` (总控) conversations may ONLY be created/launched manually
 * by the human user. Background workers, MCP tools, event watchers, backlog reconcile,
 * and agents are permanently forbidden at code level from auto-calling `agent launch`
 * for `lead` or `pm`.
 */
export function assertCanAutoSpawnSession(role, triggerSource = 'orca_worker') {
  const norm = normalizeRole(role) || String(role || '').trim().toLowerCase();
  if (isGovernanceRole(norm) && triggerSource !== 'human_explicit_click') {
    throw new TeamHubError(
      'GOVERNANCE_AUTO_SPAWN_FORBIDDEN',
      `HARD LOCK: Role "${norm}" (lead/pm) is strictly forbidden from automatic agent launch (trigger="${triggerSource}"). Only the human user may manually open or bind a primary session for lead/pm.`,
      { role: norm, triggerSource }
    );
  }
}

/**
 * Evaluates whether a role's primary session is permitted to rotate to a fresh conversation.
 * Code-level hard prohibitions:
 * 1) `lead` / `pm` are NEVER rotatable by any automated actor or agent.
 * 2) Workers with an active `CHANGES_REQUESTED` rework task (or targeting a `CHANGES_REQUESTED` task)
 *    are NEVER rotatable (prevents losing rework context mid-fix).
 * 3) `ops_release` with an active/unfinished release window (`IN_PROGRESS`, `IN_REVIEW`,
 *    `CHANGES_REQUESTED`, `APPROVED`) is NEVER rotatable until the release window closes.
 */
export function canRoleRotateSessionNow(db, role, { taskId = null } = {}) {
  const norm = normalizeRole(role) || String(role || '').trim().toLowerCase();
  if (isGovernanceRole(norm)) {
    return {
      allowed: false,
      code: 'GOVERNANCE_ROTATION_FORBIDDEN',
      reason: `HARD LOCK: Role "${norm}" (lead/pm) cannot be rotated automatically or via MCP. Only the user may open/bind a lead/pm session.`,
    };
  }

  if (db && taskId) {
    const task = db.prepare(`SELECT id, status, assignee_role FROM tasks WHERE id = ?`).get(taskId);
    if (task && task.status === 'CHANGES_REQUESTED') {
      return {
        allowed: false,
        code: 'ROTATION_FORBIDDEN_REWORK',
        reason: `HARD LOCK: Cannot rotate session for "${norm}" while task "${task.id}" is in CHANGES_REQUESTED rework state. Reuse the existing session so rework context is preserved.`,
      };
    }
  }

  if (db) {
    const reworkRow = db
      .prepare(
        `SELECT id FROM tasks WHERE assignee_role = ? AND status = 'CHANGES_REQUESTED' LIMIT 1`
      )
      .get(norm);
    if (reworkRow) {
      return {
        allowed: false,
        code: 'ROTATION_FORBIDDEN_REWORK',
        reason: `HARD LOCK: Cannot rotate session for "${norm}" while rework task "${reworkRow.id}" is in CHANGES_REQUESTED state. Reuse the existing session until rework completes.`,
      };
    }

    if (norm === 'ops_release') {
      const activeRelease = db
        .prepare(
          `SELECT id, status FROM tasks
           WHERE assignee_role = 'ops_release'
             AND status IN ('IN_PROGRESS', 'IN_REVIEW', 'CHANGES_REQUESTED', 'APPROVED')
           LIMIT 1`
        )
        .get();
      if (activeRelease) {
        return {
          allowed: false,
          code: 'ROTATION_FORBIDDEN_RELEASE_WINDOW',
          reason: `HARD LOCK: Cannot rotate session for "ops_release" while release task "${activeRelease.id}" (${activeRelease.status}) is still open. Wait until the release window is MERGED/CANCELLED.`,
        };
      }
    }
  }

  return { allowed: true, code: null, reason: null };
}

/**
 * Validates explicit `rotate_session=true` requests (only `pm` may request worker session rotation,
 * and all governance/rework/release-window redlines apply at code level).
 */
export function assertCanRotateRoleSession(db, role, { taskId = null, requesterRole = null } = {}) {
  const norm = normalizeRole(role) || String(role || '').trim().toLowerCase();
  if (isGovernanceRole(norm)) {
    throw new TeamHubError(
      'GOVERNANCE_ROTATION_FORBIDDEN',
      `HARD LOCK: Role "${norm}" (lead/pm) cannot be rotated via rotate_session=true. Only the human user may manually open or bind lead/pm sessions.`,
      { role: norm, requesterRole }
    );
  }
  if (requesterRole && requesterRole !== 'pm') {
    throw new TeamHubError(
      'PERMISSION_DENIED',
      `Role "${requesterRole}" is not permitted to pass rotate_session=true. Only "pm" may request a worker session rotation.`,
      { role: norm, requesterRole }
    );
  }
  const check = canRoleRotateSessionNow(db, norm, { taskId });
  if (!check.allowed) {
    throw new TeamHubError(check.code, check.reason, { role: norm, taskId, requesterRole });
  }
}

/**
 * Durable Coalescing Pending Delivery Queue helpers (`pending_deliveries` table).
 * Guarantees that concurrent events for a busy (`working`) or unbound role are NEVER dropped
 * and NEVER spawn duplicate conversations; they coalesce and drain once the role is idle/bound.
 */
export function enqueuePendingDelivery(
  db,
  {
    targetRole,
    triggerEventId = null,
    dedupKey = null,
    subject = 'Team-Hub 交接通知',
    body,
    urgent = false,
    rotateRequested = false,
    nowIso = utcNow(),
  }
) {
  const normRole = normalizeRole(targetRole);
  const cleanBody = String(body || '').trim();
  if (!normRole || !cleanBody) return null;
  const cleanSubject = String(subject || `Team-Hub · ${normRole}`).trim().slice(0, 160);
  const cleanDedup = dedupKey ? String(dedupKey).trim().slice(0, 160) : null;
  const urgentInt = urgent ? 1 : 0;
  // Never allow rotate_requested=1 for governance roles even in queue rows
  const rotateInt = rotateRequested && !isGovernanceRole(normRole) ? 1 : 0;

  if (cleanDedup) {
    const existing = db
      .prepare(
        `SELECT id, urgent, rotate_requested FROM pending_deliveries
         WHERE target_role = ? AND status = 'QUEUED' AND dedup_key = ?
         ORDER BY id DESC LIMIT 1`
      )
      .get(normRole, cleanDedup);
    if (existing) {
      db.prepare(
        `UPDATE pending_deliveries
         SET trigger_event_id = COALESCE(?, trigger_event_id),
             subject = ?,
             body = ?,
             urgent = CASE WHEN urgent = 1 OR ? = 1 THEN 1 ELSE 0 END,
             rotate_requested = CASE WHEN rotate_requested = 1 OR ? = 1 THEN 1 ELSE 0 END,
             updated_at = ?
         WHERE id = ?`
      ).run(triggerEventId, cleanSubject, cleanBody, urgentInt, rotateInt, nowIso, existing.id);
      return { id: existing.id, coalesced: true };
    }
  }

  const ins = db
    .prepare(
      `INSERT INTO pending_deliveries (
         target_role, trigger_event_id, dedup_key, subject, body,
         urgent, rotate_requested, status, attempts, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'QUEUED', 0, ?, ?)`
    )
    .run(
      normRole,
      triggerEventId,
      cleanDedup,
      cleanSubject,
      cleanBody,
      urgentInt,
      rotateInt,
      nowIso,
      nowIso
    );
  return { id: Number(ins.lastInsertRowid), coalesced: false };
}

export function listQueuedDeliveries(db, targetRole = null) {
  if (targetRole) {
    return db
      .prepare(
        `SELECT * FROM pending_deliveries
         WHERE target_role = ? AND status = 'QUEUED'
         ORDER BY id ASC`
      )
      .all(targetRole);
  }
  return db
    .prepare(`SELECT * FROM pending_deliveries WHERE status = 'QUEUED' ORDER BY id ASC`)
    .all();
}

/**
 * Auto-prunes provably obsolete `QUEUED` deliveries for `targetRole` before dispatching
 * (e.g. a queued "TASK-035 待验收" after PM already merged TASK-035, or a queued "TASK-011 派单"
 * after the worker already completed/submitted it). Eliminates wasted "历史滞后通知" turns!
 */
export function pruneObsoleteQueuedDeliveries(db, targetRole, { nowIso = utcNow() } = {}) {
  const rows = listQueuedDeliveries(db, targetRole);
  if (rows.length === 0) return { pruned_ids: [], kept_rows: [] };

  const taskStatusMap = new Map(
    db.prepare(`SELECT id, status, updated_at FROM tasks`).all().map((t) => [t.id, t])
  );
  const epicStatusMap = new Map(
    db.prepare(`SELECT id, status FROM epics`).all().map((e) => [e.id, e])
  );
  const activeTaskCountByEpic = new Map();
  for (const r of db
    .prepare(`SELECT epic_id, COUNT(*) AS cnt FROM tasks WHERE status != 'CANCELLED' GROUP BY epic_id`)
    .all()) {
    activeTaskCountByEpic.set(r.epic_id, Number(r.cnt || 0));
  }

  const prunedIds = [];
  const keptRows = [];

  for (const row of rows) {
    const key = String(row.dedup_key || '');
    let obsolete = false;

    const mSubmit = key.match(/^(?:task:(TASK-\d+):submitted|reconcile:review:(TASK-\d+))/);
    if (mSubmit) {
      const tid = mSubmit[1] || mSubmit[2];
      const t = taskStatusMap.get(tid);
      if (!t || ['APPROVED', 'MERGED', 'CANCELLED'].includes(t.status)) {
        obsolete = true;
      }
    }

    const mDispatch = key.match(
      /^(?:task:(TASK-\d+):(?:created|unblocked|rework)|reconcile:ready:(TASK-\d+))/
    );
    if (!obsolete && mDispatch) {
      const tid = mDispatch[1] || mDispatch[2];
      const t = taskStatusMap.get(tid);
      if (!t || ['IN_PROGRESS', 'IN_REVIEW', 'APPROVED', 'MERGED', 'CANCELLED'].includes(t.status)) {
        obsolete = true;
      }
    }

    const mEpicReady = key.match(/^(?:epic:(EPIC-\d+):ready|reconcile:epic:(EPIC-\d+):ready)/);
    if (!obsolete && mEpicReady) {
      const eid = mEpicReady[1] || mEpicReady[2];
      const ep = epicStatusMap.get(eid);
      if (!ep || ['APPROVED', 'ARCHIVED'].includes(ep.status)) {
        obsolete = true;
      }
    }

    const mEpicOpen = key.match(/^(?:epic:(EPIC-\d+):open|reconcile:epic:(EPIC-\d+):open)/);
    if (!obsolete && mEpicOpen) {
      const eid = mEpicOpen[1] || mEpicOpen[2];
      const ep = epicStatusMap.get(eid);
      if (!ep || ep.status !== 'OPEN' || (activeTaskCountByEpic.get(eid) || 0) > 0) {
        obsolete = true;
      }
    }

    const mEscalated = key.match(/^(?:task:(TASK-\d+):escalated|reconcile:escalated:(TASK-\d+)(?::v\d+)?)/);
    if (!obsolete && mEscalated) {
      const tid = mEscalated[1] || mEscalated[2];
      const t = taskStatusMap.get(tid);
      if (!t || t.status !== 'NEEDS_LEAD') {
        obsolete = true;
      }
    }

    const mNotify = key.match(/^notify:(\d+)$/);
    if (!obsolete && mNotify) {
      const evId = Number(mNotify[1]);
      const ev = db.prepare(`SELECT task_id, epic_id, created_at FROM events WHERE id = ?`).get(evId);
      if (ev?.task_id) {
        const t = taskStatusMap.get(ev.task_id);
        if (t && ['MERGED', 'CANCELLED'].includes(t.status)) {
          obsolete = true;
        } else if (targetRole === 'pm' && t) {
          // If PM already acted on this task AFTER the notification was sent, it's already superseded!
          const newerPmAct = db
            .prepare(
              `SELECT id FROM events
               WHERE actor_role = 'pm' AND task_id = ? AND created_at > ?
                 AND event_type IN ('TASK_APPROVED','TASK_MERGED','TASK_CHANGES_REQUESTED','TASK_CANCELLED')
               LIMIT 1`
            )
            .get(ev.task_id, ev.created_at);
          if (newerPmAct) obsolete = true;
        } else if (targetRole === 'lead' && t) {
          // If Lead already arbitrated/resolved this task AFTER the notification was sent, it's superseded!
          const newerLeadAct = db
            .prepare(
              `SELECT id FROM events
               WHERE actor_role = 'lead' AND task_id = ? AND created_at > ?
                 AND event_type IN ('TASK_ARBITRATED','TASK_CANCELLED')
               LIMIT 1`
            )
            .get(ev.task_id, ev.created_at);
          if (newerLeadAct) obsolete = true;
        }
      } else if (ev?.epic_id) {
        const ep = epicStatusMap.get(ev.epic_id);
        if (ep && ['APPROVED', 'ARCHIVED'].includes(ep.status)) {
          obsolete = true;
        }
      }
    }

    if (obsolete) {
      prunedIds.push(row.id);
    } else {
      keptRows.push(row);
    }
  }

  if (prunedIds.length > 0) {
    const placeholders = prunedIds.map(() => '?').join(', ');
    db.prepare(
      `UPDATE pending_deliveries
       SET status = 'CANCELLED', last_error = 'auto_pruned_obsolete', updated_at = ?
       WHERE id IN (${placeholders}) AND status = 'QUEUED'`
    ).run(nowIso, ...prunedIds);
  }

  return { pruned_ids: prunedIds, kept_rows: keptRows };
}

/**
 * Pure detector for when `lead` / `pm` asks the human user to make a decision, pick an option,
 * or grant explicit sign-off in free-form chat — even if the agent forgot to call an MCP tool.
 */
export function detectHumanDecisionNeededInMessage(
  rawText,
  { state = 'done', role = 'lead' } = {}
) {
  const text = String(rawText || '').trim();
  const normState = String(state || '').trim().toLowerCase();

  if (normState === 'waiting' || normState === 'blocked') {
    const clean = text.replace(/[*`#>]+/g, '').replace(/\s+/g, ' ').trim();
    return {
      needed: true,
      confidence: 'high',
      reason: `orca_state_${normState}`,
      question: clean.slice(0, 220) || `【${role}】处于等待确认状态，需要你回复确认。`,
      options: extractDecisionOptions(text),
    };
  }

  if (!text) {
    return { needed: false, confidence: 'none', reason: 'empty', question: '', options: [] };
  }

  // Strip code blocks when testing natural-language question signals
  const prose = text.replace(/```[\s\S]*?```/g, ' ').trim();

  // Explicit passive / standby / completed messages that should NOT trigger false alarms unless options >= 2
  const passiveOnlyRe =
    /(?:待命等候(?:用户|您|你)下一步指令|已完成.*并向用户完整汇报|该条唤醒为.*滞后|历史滞后通知|已核对最新账本|无需(?:您|你)操作|当前没有可认领的就绪工单)/;
  const strongAskRe =
    /(?:请(?:您|你)?(?:拍板|拿主意|确认|决定|选择|指示|批准|授权|回复|告知)|需要(?:您|你)(?:拍板|拿主意|确认|决定|选择|授权|意见|定夺)|等(?:您|你)(?:拍板|确认|决定|回复|授权|指示)|请帮我(?:选|决定|确认)|(?:您|你)(?:倾向|选择|选哪|选下面哪|选以下哪|看用哪|想选|决定用)|哪一种方式|哪种方案|是否(?:同意|允许|授权|现在发布|现在上线|立即切流|继续执行|采用方案)|(?:确认|批准|拍板|回复)后(?:我|团队)?再|怎么选|拿个主意|二选一|三选一|需要您做决定|需要你做决定)/;

  const hasStrongAsk = strongAskRe.test(prose);
  // Extract numbered options (1. / 2. / 3.) too when an explicit ask phrase is present
  const options = extractDecisionOptions(text, { allowNumbered: hasStrongAsk });
  const hasMultipleOptions = options.length >= 2;
  const hasPassiveEnding = passiveOnlyRe.test(prose);

  // Require strong ask OR (>=2 explicit plan/choice options + question mark or choice verb)
  const hasChoicePrompt =
    hasMultipleOptions && /[？?]|(?:选|方案|选项|确认|拍板|倾向|建议|回复)/.test(prose);

  if (!hasStrongAsk && !hasChoicePrompt) {
    return { needed: false, confidence: 'none', reason: 'no_decision_signal', question: '', options: [] };
  }
  if (hasPassiveEnding && !hasStrongAsk && !hasChoicePrompt) {
    return { needed: false, confidence: 'none', reason: 'passive_standby', question: '', options: [] };
  }

  // Pick the most informative sentence/paragraph containing the ask
  const lines = prose
    .split(/\r?\n/)
    .map((l) => l.replace(/^[#>*\-\s]+/, '').trim())
    .filter(Boolean);
  const matchedLine =
    lines.find((l) => strongAskRe.test(l)) ||
    lines.find((l) => /[？?]$/.test(l)) ||
    lines[lines.length - 1] ||
    prose;
  const cleanQuestion = matchedLine.replace(/[*`]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 220);

  return {
    needed: true,
    confidence: hasStrongAsk && hasMultipleOptions ? 'high' : 'medium',
    reason: hasStrongAsk ? 'explicit_ask_phrase' : 'multi_option_prompt',
    question: cleanQuestion,
    options,
  };
}

function extractDecisionOptions(text, { allowNumbered = false } = {}) {
  const lines = String(text || '').split(/\r?\n/);
  const opts = [];
  const seen = new Set();
  for (const rawLine of lines) {
    const line = rawLine.replace(/^[\s>*\-•]+/, '').replace(/\*\*/g, '').trim();
    if (!line || line.length > 160) continue;
    const explicitMatch = line.match(
      /^(?:方案\s*[A-D1-4]|选项\s*[A-D1-4]|Option\s*[A-D1-4]|[A-D][.、:：])\s*[:：\-—]?\s*(.+)$/i
    );
    const numberedMatch = allowNumbered
      ? line.match(/^[1-4][.、)）]\s*(.+)$/)
      : null;
    if (explicitMatch || numberedMatch) {
      const label = line.slice(0, 72).trim();
      if (!seen.has(label)) {
        seen.add(label);
        opts.push(label);
      }
      if (opts.length >= 4) break;
    }
  }
  return opts.length >= 2 ? opts : [];
}

function hydrateHumanDecisionRow(row) {
  if (!row) return null;
  let options = [];
  try {
    const parsed = JSON.parse(row.options_json || '[]');
    if (Array.isArray(parsed)) options = parsed.map((o) => String(o || '').trim()).filter(Boolean);
  } catch {
    options = [];
  }
  return {
    id: row.id,
    epic_id: row.epic_id || null,
    role: row.role,
    source: row.source,
    session_id: row.session_id || null,
    source_key: row.source_key || null,
    question: row.question,
    options,
    context: row.context || '',
    status: row.status,
    chosen_option: row.chosen_option || null,
    reply_text: row.reply_text || null,
    created_at: row.created_at,
    resolved_at: row.resolved_at || null,
  };
}

export function createHumanDecision(
  db,
  {
    epicId = null,
    role = 'lead',
    source = 'auto_chat_detect',
    sessionId = null,
    sourceKey = null,
    question,
    options = [],
    context = '',
    nowIso = utcNow(),
  } = {}
) {
  const cleanQuestion = String(question || '').trim();
  if (!cleanQuestion) {
    throw new TeamHubError('INVALID_INPUT', 'question is required for human decision.');
  }
  const normRole = normalizeRole(role) || 'lead';
  const cleanKey = sourceKey ? String(sourceKey).trim() : null;
  if (cleanKey) {
    const existing = db
      .prepare(`SELECT * FROM human_decisions WHERE source_key = ? LIMIT 1`)
      .get(cleanKey);
    if (existing) {
      return { created: false, decision: hydrateHumanDecisionRow(existing) };
    }
  }

  const id = nextSequenceId(db, 'human_decisions', 'HDEC');
  const cleanOptions = Array.isArray(options)
    ? options.map((o) => String(o || '').trim()).filter(Boolean).slice(0, 6)
    : [];
  const normSource = source === 'mcp_explicit' ? 'mcp_explicit' : 'auto_chat_detect';

  db.prepare(
    `INSERT INTO human_decisions (
       id, epic_id, role, source, session_id, source_key,
       question, options_json, context, status, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)`
  ).run(
    id,
    epicId || null,
    normRole,
    normSource,
    sessionId || null,
    cleanKey,
    cleanQuestion.slice(0, 500),
    JSON.stringify(cleanOptions),
    String(context || '').trim().slice(0, 1500),
    nowIso
  );

  recordEvent(db, {
    epicId: epicId || null,
    actorRole: normRole,
    actorSource: normSource === 'mcp_explicit' ? 'mcp' : 'orca_worker',
    eventType: 'HUMAN_DECISION_REQUESTED',
    payload: {
      human_decision_id: id,
      role: normRole,
      source: normSource,
      question: cleanQuestion.slice(0, 200),
      options: cleanOptions,
    },
    nowIso,
  });

  const row = db.prepare(`SELECT * FROM human_decisions WHERE id = ?`).get(id);
  return { created: true, decision: hydrateHumanDecisionRow(row) };
}

export function listHumanDecisionsFromDb(db, { status = 'PENDING', limit = 20 } = {}) {
  const boundLimit = Math.max(1, Math.min(100, Number(limit) || 20));
  const rows = status
    ? db
        .prepare(
          `SELECT * FROM human_decisions WHERE status = ? ORDER BY created_at DESC LIMIT ?`
        )
        .all(status, boundLimit)
    : db
        .prepare(`SELECT * FROM human_decisions ORDER BY created_at DESC LIMIT ?`)
        .all(boundLimit);
  return rows.map(hydrateHumanDecisionRow);
}

export function resolveHumanDecision(
  db,
  {
    decisionId,
    status = 'ANSWERED',
    chosenOption = null,
    replyText = null,
    nowIso = utcNow(),
  } = {}
) {
  const existing = db.prepare(`SELECT * FROM human_decisions WHERE id = ?`).get(decisionId);
  if (!existing) {
    throw new TeamHubError('NOT_FOUND', `Human decision "${decisionId}" not found.`);
  }
  const nextStatus = status === 'DISMISSED' ? 'DISMISSED' : 'ANSWERED';
  db.prepare(
    `UPDATE human_decisions
     SET status = ?, chosen_option = ?, reply_text = ?, resolved_at = ?
     WHERE id = ?`
  ).run(
    nextStatus,
    chosenOption ? String(chosenOption).trim() : null,
    replyText ? String(replyText).trim().slice(0, 2000) : null,
    nowIso,
    decisionId
  );
  recordEvent(db, {
    epicId: existing.epic_id || null,
    actorRole: 'human',
    actorSource: 'orca_panel',
    eventType: nextStatus === 'DISMISSED' ? 'HUMAN_DECISION_DISMISSED' : 'HUMAN_DECISION_ANSWERED',
    payload: {
      human_decision_id: decisionId,
      role: existing.role,
      chosen_option: chosenOption || null,
      reply_preview: replyText ? String(replyText).slice(0, 180) : null,
    },
    nowIso,
  });
  return hydrateHumanDecisionRow(
    db.prepare(`SELECT * FROM human_decisions WHERE id = ?`).get(decisionId)
  );
}

export function coalesceQueuedDeliveriesForRole(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (list.length === 0) return null;
  const ids = list.map((r) => r.id);
  const triggerEventIds = list.map((r) => r.trigger_event_id).filter(Boolean);
  const urgent = list.some((r) => Boolean(r.urgent));
  const rotateRequested = list.some((r) => Boolean(r.rotate_requested));

  const seenBodies = new Set();
  const uniqueEntries = [];
  for (const r of list) {
    const bodyText = String(r.body || '').trim();
    if (!bodyText || seenBodies.has(bodyText)) continue;
    seenBodies.add(bodyText);
    uniqueEntries.push({ subject: r.subject, body: bodyText });
  }

  if (uniqueEntries.length === 1) {
    return {
      ids,
      count: list.length,
      unique_count: 1,
      trigger_event_id: triggerEventIds[triggerEventIds.length - 1] || null,
      subject: uniqueEntries[0].subject || 'Team-Hub 交接通知',
      body: uniqueEntries[0].body,
      urgent,
      rotate_requested: rotateRequested,
    };
  }

  const packedBody = [
    `[Team-Hub 合并投递 · 共 ${uniqueEntries.length} 条待办通知]`,
    ...uniqueEntries.map((item, idx) => `${idx + 1}. 【${item.subject}】${item.body}`),
  ].join('\n');

  return {
    ids,
    count: list.length,
    unique_count: uniqueEntries.length,
    trigger_event_id: triggerEventIds[triggerEventIds.length - 1] || null,
    subject: `Team-Hub 合并通知 (${uniqueEntries.length} 项)`,
    body: packedBody,
    urgent,
    rotate_requested: rotateRequested,
  };
}

export function markDeliveriesDelivered(db, ids, { nowIso = utcNow() } = {}) {
  const cleanIds = (ids || []).filter((id) => Number.isInteger(Number(id)));
  if (cleanIds.length === 0) return 0;
  const placeholders = cleanIds.map(() => '?').join(', ');
  const res = db
    .prepare(
      `UPDATE pending_deliveries
       SET status = 'DELIVERED', delivered_at = ?, updated_at = ?, last_error = NULL
       WHERE id IN (${placeholders}) AND status = 'QUEUED'`
    )
    .run(nowIso, nowIso, ...cleanIds);
  return res.changes;
}

export function recordDeliveryAttemptError(db, ids, { errorMessage, nowIso = utcNow() } = {}) {
  const cleanIds = (ids || []).filter((id) => Number.isInteger(Number(id)));
  if (cleanIds.length === 0) return 0;
  const placeholders = cleanIds.map(() => '?').join(', ');
  const msg = String(errorMessage || 'delivery_failed').slice(0, 500);
  const res = db
    .prepare(
      `UPDATE pending_deliveries
       SET attempts = attempts + 1, last_error = ?, updated_at = ?
       WHERE id IN (${placeholders}) AND status = 'QUEUED'`
    )
    .run(msg, nowIso, ...cleanIds);
  return res.changes;
}

export function touchPrimarySessionUsed(db, role, { sessionId = null, nowIso = utcNow() } = {}) {
  const normRole = normalizeRole(role);
  if (!normRole) return;
  db.prepare(
    `UPDATE member_profiles
     SET orca_chat_session_id = COALESCE(?, orca_chat_session_id),
         orca_chat_last_used_at = ?,
         updated_at = ?
     WHERE role = ?`
  ).run(sessionId || null, nowIso, nowIso, normRole);
}

export function getPendingDeliverySummaryByRole(db) {
  const map = new Map();
  try {
    const rows = db
      .prepare(
        `SELECT target_role,
                COUNT(*) AS cnt,
                MAX(urgent) AS has_urgent,
                MAX(rotate_requested) AS has_rotate,
                MIN(created_at) AS oldest_at,
                MAX(updated_at) AS latest_at
         FROM pending_deliveries
         WHERE status = 'QUEUED'
         GROUP BY target_role`
      )
      .all();
    for (const r of rows) {
      const latestErrRow = db
        .prepare(
          `SELECT last_error FROM pending_deliveries
           WHERE target_role = ? AND status = 'QUEUED' AND last_error IS NOT NULL
           ORDER BY updated_at DESC LIMIT 1`
        )
        .get(r.target_role);
      map.set(r.target_role, {
        count: Number(r.cnt || 0),
        urgent: Boolean(r.has_urgent),
        rotate_requested: Boolean(r.has_rotate),
        oldest_at: r.oldest_at || null,
        latest_at: r.latest_at || null,
        last_error: latestErrRow?.last_error || null,
      });
    }
  } catch {
    // ignore if table absent on older read-only snapshot
  }
  return map;
}

/**
 * HARD REDLINE for `agy_seo` and any `manual_only=true` role:
 * Interactive foreground human execution ONLY.
 * Code-level block on any autonomous/cron/overnight/batch execution or unspecified mode on worker actions.
 */
export function assertAgySeoForeground(identity, actionName, db = null) {
  const isManual =
    identity.role === 'agy_seo' ||
    (db ? isRoleManualOnly(db, identity.role) : Boolean(identity.manualOnly));
  if (!isManual) return;

  if (identity.isAutonomous) {
    throw new TeamHubError(
      'AGY_SEO_AUTONOMOUS_BLOCKED',
      `HARD REDLINE: Role "${identity.role}" is strictly restricted to interactive foreground human execution and blocked during autonomous/overnight/cron loops (action="${actionName}", mode="${identity.executionMode}").`,
      {
        role: identity.role,
        actionName,
        executionMode: identity.executionMode,
        triggeredEnvKeys: identity.triggeredEnvKeys,
      }
    );
  }

  if (identity.requestedExecutionMode !== 'interactive') {
    throw new TeamHubError(
      'AGY_SEO_AUTONOMOUS_BLOCKED',
      `HARD REDLINE: Role "${identity.role}" requires explicit execution_mode="interactive" (human foreground session) for "${actionName}". Automated/unspecified execution is blocked at code level.`,
      {
        role: identity.role,
        actionName,
        requestedExecutionMode: identity.requestedExecutionMode,
      }
    );
  }
}

function parseJsonSafe(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function toUtcMs(isoString) {
  if (!isoString || typeof isoString !== 'string') return NaN;
  // Require explicit UTC marker ('Z' or timezone offset) to prevent local-time misinterpretation
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(isoString)) {
    return Date.parse(`${isoString}Z`);
  }
  return Date.parse(isoString);
}

function addMinutesUtc(isoString, minutes) {
  const baseMs = toUtcMs(isoString);
  return new Date(baseMs + minutes * 60_000).toISOString();
}

function nextSequenceId(db, table, prefix) {
  const rows = db.prepare(`SELECT id FROM ${table}`).all();
  let maxNum = 0;
  const re = new RegExp(`^${prefix}-(\\d+)$`);
  for (const row of rows) {
    const match = String(row.id).match(re);
    if (match) {
      const n = Number.parseInt(match[1], 10);
      if (n > maxNum) maxNum = n;
    }
  }
  return `${prefix}-${String(maxNum + 1).padStart(3, '0')}`;
}

function recordEvent(db, { epicId = null, taskId = null, actorRole, actorSource, eventType, payload = {}, nowIso }) {
  const res = db.prepare(
    `INSERT INTO events (epic_id, task_id, actor_role, actor_source, event_type, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(epicId, taskId, actorRole, actorSource, eventType, JSON.stringify(payload), nowIso);
  return res.lastInsertRowid;
}

function touchHeartbeat(db, identity, { currentTaskId = null, status = 'active', nowIso }) {
  db.prepare(
    `INSERT INTO heartbeats (role, worktree_path, branch, current_task_id, execution_mode, status, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(role) DO UPDATE SET
       worktree_path = excluded.worktree_path,
       branch = excluded.branch,
       current_task_id = COALESCE(excluded.current_task_id, heartbeats.current_task_id),
       execution_mode = excluded.execution_mode,
       status = excluded.status,
       last_seen_at = excluded.last_seen_at`
  ).run(
    identity.role,
    identity.worktreeRoot,
    identity.branch || null,
    currentTaskId,
    identity.executionMode,
    status,
    nowIso
  );
}

function getTaskDependencyMap(db) {
  const rows = db.prepare(`SELECT task_id, depends_on_task_id FROM task_dependencies`).all();
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.task_id)) map.set(r.task_id, []);
    map.get(r.task_id).push(r.depends_on_task_id);
  }
  return map;
}

function getClaimHistoryMap(db) {
  const rows = db
    .prepare(`SELECT task_id, role, worktree_path, claimed_at FROM task_claim_history ORDER BY id ASC`)
    .all();
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.task_id)) map.set(r.task_id, []);
    map.get(r.task_id).push({
      role: r.role,
      worktree_path: r.worktree_path,
      claimed_at: r.claimed_at,
    });
  }
  return map;
}

function getTaskCommentsMap(db) {
  const rows = db
    .prepare(
      `SELECT id, task_id, epic_id, author_role, author_source, body, task_version, created_at
       FROM task_comments
       ORDER BY id ASC`
    )
    .all();
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.task_id)) map.set(r.task_id, []);
    map.get(r.task_id).push(r);
  }
  return map;
}

function getProjectTemplateId(db) {
  const row = db.prepare(`SELECT value FROM meta WHERE key = 'project_template'`).get();
  if (row && row.value) return row.value;

  const legacyRoles = new Set(['claude_ui', 'codex_be', 'grok_core', 'agy_seo']);
  const seen = [
    ...db.prepare(`SELECT role FROM member_profiles`).all().map((r) => r.role),
    ...db.prepare(`SELECT role FROM heartbeats`).all().map((r) => r.role),
    ...db.prepare(`SELECT DISTINCT assignee_role AS role FROM tasks`).all().map((r) => r.role),
  ];
  if (seen.some((r) => legacyRoles.has(r))) {
    return 'legacy_4w';
  }
  return 'web_site';
}

function listMemberProfilesFromDb(db, heartbeats = null) {
  const templateId = getProjectTemplateId(db);
  const tpl = getTemplate(templateId);
  const tplRoleMap = new Map(tpl.roles.map((r) => [r.role, r]));

  const removedMeta = db.prepare(`SELECT value FROM meta WHERE key = 'removed_roles'`).get();
  const removedRoles = new Set(parseJsonSafe(removedMeta?.value, []));

  const stored = db.prepare(`SELECT * FROM member_profiles`).all();
  const byRole = new Map(stored.map((m) => [m.role, m]));
  const hbRows = heartbeats || db.prepare(`SELECT * FROM heartbeats`).all();
  const hbMap = new Map(hbRows.map((h) => [h.role, h]));
  const taskRoles = db.prepare(`SELECT DISTINCT assignee_role AS role FROM tasks`).all().map((r) => r.role);
  const pendingMap = getPendingDeliverySummaryByRole(db);

  const orderedRoles = [];
  const seen = new Set();
  const addRole = (r, allowIfRemoved = false) => {
    const norm = normalizeRole(r);
    if (!norm || seen.has(norm)) return;
    if (!allowIfRemoved && removedRoles.has(norm)) return;
    seen.add(norm);
    orderedRoles.push(norm);
  };

  for (const r of tpl.roles) addRole(r.role, false);
  for (const m of stored) addRole(m.role, true);
  for (const h of hbRows) addRole(h.role, false);
  for (const r of taskRoles) addRole(r, true);

  return orderedRoles.map((role) => {
    const meta = getRoleMeta(role);
    const tplRole = tplRoleMap.get(role) || null;
    const prof = byRole.get(role);
    const hb = hbMap.get(role);
    const manualOnly =
      role === 'agy_seo'
        ? true
        : prof
          ? Boolean(prof.manual_only)
          : Boolean(tplRole?.manual_only ?? meta?.manualOnly);
    const reqShot = prof
      ? Boolean(prof.requires_screenshot)
      : Boolean(tplRole?.requires_screenshot ?? meta?.requiresScreenshot);

    const storedWtPath = prof?.worktree_path || null;
    const wtExists = Boolean(storedWtPath && fs.existsSync(storedWtPath));
    const hbWtPath = hb?.worktree_path && fs.existsSync(hb.worktree_path) ? hb.worktree_path : null;
    const pendingInfo = pendingMap.get(role) || null;

    return {
      role,
      tier: prof?.tier || tplRole?.tier || meta?.tier || getRoleTier(role) || 'worker',
      is_governance_role: isGovernanceRole(role),
      label: prof?.label || tplRole?.label || meta?.label || role,
      description: prof?.description || tplRole?.description || meta?.description || '',
      modelHint: meta?.modelHint || '自由绑定模型',
      enabled: prof ? Boolean(prof.enabled) : true,
      provisioned: wtExists,
      worktree_missing: Boolean(storedWtPath && !wtExists),
      manual_only: manualOnly,
      manualOnly,
      requires_screenshot: reqShot,
      preferred_agent: prof?.preferred_agent || 'antigravity',
      preferred_model: prof?.preferred_model || '',
      preferred_effort: prof?.preferred_effort || '',
      preferred_surface: prof?.preferred_surface || 'chat',
      worktree_path: wtExists ? storedWtPath : hbWtPath,
      orca_workspace_id: wtExists ? prof?.orca_workspace_id || null : null,
      orca_chat_session_id: wtExists ? prof?.orca_chat_session_id || null : null,
      orca_chat_last_used_at: wtExists ? prof?.orca_chat_last_used_at || null : null,
      session_bound_agent: prof?.session_bound_agent || '',
      session_bound_model: prof?.session_bound_model || '',
      session_bound_effort: prof?.session_bound_effort || '',
      session_bound_mcp_mtime: Number(prof?.session_bound_mcp_mtime || 0),
      chat_channel: prof?.chat_channel === 'web_ego' ? 'web_ego' : 'orca',
      web_chat_url: prof?.web_chat_url || '',
      pending_delivery_count: pendingInfo ? pendingInfo.count : 0,
      pending_delivery_urgent: pendingInfo ? pendingInfo.urgent : false,
      pending_delivery_last_error: pendingInfo ? pendingInfo.last_error : null,
      pending_delivery_oldest_at: pendingInfo ? pendingInfo.oldest_at : null,
      notes: prof?.notes || '',
      updated_at: prof?.updated_at || null,
      heartbeat: hb || null,
    };
  });
}

function getMemberNotes(db, role) {
  const row = db.prepare(`SELECT notes FROM member_profiles WHERE role = ?`).get(role);
  return row ? row.notes : '';
}

/**
 * Stale-Thread CAS Guard: if caller supplies `expected_version` and the task has moved on,
 * refuse the mutation and return the latest status, review notes, and recent thread comments.
 */
function assertExpectedVersion(db, task, expectedVersion) {
  if (expectedVersion === undefined || expectedVersion === null) return;
  const expected = Number(expectedVersion);
  const current = Number(task.version || 1);
  if (!Number.isInteger(expected) || expected < 1) {
    throw new TeamHubError('INVALID_INPUT', `expected_version must be a positive integer (got "${expectedVersion}").`);
  }
  if (current !== expected) {
    const recentComments = db
      .prepare(
        `SELECT id, author_role, body, task_version, created_at
         FROM task_comments WHERE task_id = ? ORDER BY id DESC LIMIT 5`
      )
      .all(task.id)
      .reverse();
    throw new TeamHubError(
      'STALE_VERSION',
      `Task "${task.id}" moved from version ${expected} to ${current} before your action. Review latest state/comments and retry.`,
      {
        task_id: task.id,
        expected_version: expected,
        current_version: current,
        current_status: task.status,
        latest_review_notes: task.review_notes,
        latest_lead_ruling: task.lead_ruling,
        recent_comments: recentComments,
      }
    );
  }
}

function hydrateTask(row, depMap, taskById, claimHistoryMap = null, commentsMap = null, manualRoleSet = null) {
  if (!row) return null;
  const dependsOn = depMap.get(row.id) || [];
  const blockedBy = dependsOn.filter((depId) => {
    const dep = taskById?.get(depId);
    return !dep || dep.status !== 'MERGED';
  });
  const claimHistory = claimHistoryMap ? claimHistoryMap.get(row.id) || [] : [];
  const comments = commentsMap ? commentsMap.get(row.id) || [] : [];
  return {
    ...row,
    version: Number(row.version || 1),
    auto_dispatch: Boolean(row.auto_dispatch),
    requires_screenshot: Boolean(row.requires_screenshot),
    manual_only: row.assignee_role === 'agy_seo' || Boolean(manualRoleSet?.has(row.assignee_role)),
    file_scope: parseJsonSafe(row.file_scope, []),
    evidence: parseJsonSafe(row.evidence_json, {}),
    depends_on: dependsOn,
    blocked_by: blockedBy,
    claim_history: claimHistory,
    comments,
    is_ready:
      (row.status === 'PENDING' || row.status === 'CHANGES_REQUESTED') && blockedBy.length === 0,
  };
}

function hydrateSingleTask(db, taskId) {
  const row = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
  if (!row) return null;
  const epicTasks = db.prepare(`SELECT * FROM tasks WHERE epic_id = ?`).all(row.epic_id);
  const depMap = getTaskDependencyMap(db);
  const claimMap = getClaimHistoryMap(db);
  const commentMap = getTaskCommentsMap(db);
  const taskById = new Map(epicTasks.map((t) => [t.id, t]));
  const manualSet = new Set(['agy_seo']);
  if (isRoleManualOnly(db, row.assignee_role)) manualSet.add(row.assignee_role);
  return hydrateTask(row, depMap, taskById, claimMap, commentMap, manualSet);
}

function maybePromoteEpicReady(db, epicId, identity, nowIso) {
  const allEpicTasks = db.prepare(`SELECT * FROM tasks WHERE epic_id = ?`).all(epicId);
  const remaining = allEpicTasks.filter(
    (t) => t.status !== 'MERGED' && t.status !== 'CANCELLED'
  );
  if (remaining.length === 0 && allEpicTasks.some((t) => t.status === 'MERGED')) {
    const epic = db.prepare(`SELECT status FROM epics WHERE id = ?`).get(epicId);
    if (epic && epic.status !== 'READY_FOR_LEAD' && epic.status !== 'APPROVED') {
      db.prepare(`UPDATE epics SET status = 'READY_FOR_LEAD', updated_at = ? WHERE id = ?`).run(
        nowIso,
        epicId
      );
      recordEvent(db, {
        epicId,
        actorRole: identity.role,
        actorSource: identity.source,
        eventType: 'EPIC_READY_FOR_LEAD',
        payload: { merged_task_count: allEpicTasks.filter((t) => t.status === 'MERGED').length },
        nowIso,
      });
      return true;
    }
  }
  return false;
}

function hydrateEpic(row) {
  if (!row) return null;
  return {
    ...row,
    acceptance_criteria: parseJsonSafe(row.acceptance_criteria, row.acceptance_criteria),
  };
}

function hasDependencyCycle(db, newTaskId, dependsOnIds) {
  const depMap = getTaskDependencyMap(db);
  depMap.set(newTaskId, [...dependsOnIds]);

  const visiting = new Set();
  const visited = new Set();

  function dfs(node) {
    if (visiting.has(node)) return true;
    if (visited.has(node)) return false;
    visiting.add(node);
    const neighbors = depMap.get(node) || [];
    for (const next of neighbors) {
      if (dfs(next)) return true;
    }
    visiting.delete(node);
    visited.add(node);
    return false;
  }

  return dfs(newTaskId);
}

/**
 * Reclaims all expired `IN_PROGRESS` task leases using strict UTC comparison.
 * Must be called inside an active `BEGIN IMMEDIATE` transaction (or via `sweepStaleLeases`).
 */
function sweepStaleLeasesInTx(db, { nowIso, actorRole = 'system', actorSource = 'system' }) {
  const nowMs = toUtcMs(nowIso);
  const inProgress = db
    .prepare(
      `SELECT id, epic_id, assignee_role, retry_count, max_retries, lease_expires_at, claimed_by
       FROM tasks
       WHERE status = 'IN_PROGRESS' AND lease_expires_at IS NOT NULL`
    )
    .all();

  const reclaimed = [];
  for (const task of inProgress) {
    const expiresMs = toUtcMs(task.lease_expires_at);
    if (!Number.isNaN(expiresMs) && expiresMs <= nowMs) {
      const nextRetry = Number(task.retry_count) + 1;
      const exceeded = nextRetry >= Number(task.max_retries);
      const nextStatus = exceeded ? 'NEEDS_LEAD' : 'PENDING';
      const escalationReason = exceeded
        ? `Lease expired (${nextRetry}/${task.max_retries} retries) without submission`
        : null;

      db.prepare(
        `UPDATE tasks
         SET status = ?,
             retry_count = ?,
             claimed_by = NULL,
             lease_token = NULL,
             lease_expires_at = NULL,
             escalation_reason = COALESCE(?, escalation_reason),
             version = version + 1,
             updated_at = ?
         WHERE id = ?`
      ).run(nextStatus, nextRetry, escalationReason, nowIso, task.id);

      recordEvent(db, {
        epicId: task.epic_id,
        taskId: task.id,
        actorRole,
        actorSource,
        eventType: exceeded ? 'TASK_LEASE_EXPIRED_ESCALATED' : 'TASK_LEASE_EXPIRED',
        payload: {
          previous_claimed_by: task.claimed_by,
          expired_at: task.lease_expires_at,
          reclaimed_at: nowIso,
          retry_count: nextRetry,
          max_retries: task.max_retries,
          next_status: nextStatus,
        },
        nowIso,
      });

      reclaimed.push({
        task_id: task.id,
        epic_id: task.epic_id,
        assignee_role: task.assignee_role,
        expired_at: task.lease_expires_at,
        next_status: nextStatus,
        retry_count: nextRetry,
      });
    }
  }
  return reclaimed;
}

export function buildBoardSnapshot(
  db,
  { epicId = null, includeEvents = true, eventLimit = 30, nowIso, reclaimed = [], viewerRole = null }
) {
  const epicRows = epicId
    ? db.prepare(`SELECT * FROM epics WHERE id = ? ORDER BY created_at DESC`).all(epicId)
    : db.prepare(`SELECT * FROM epics ORDER BY created_at DESC`).all();
  const epics = epicRows.map(hydrateEpic);

  const taskRows = epicId
    ? db
        .prepare(`SELECT * FROM tasks WHERE epic_id = ? ORDER BY priority ASC, created_at ASC`)
        .all(epicId)
    : db.prepare(`SELECT * FROM tasks ORDER BY priority ASC, created_at ASC`).all();

  const heartbeats = db.prepare(`SELECT * FROM heartbeats ORDER BY role ASC`).all();
  const templateId = getProjectTemplateId(db);
  const members = listMemberProfilesFromDb(db, heartbeats);
  const manualRoleSet = new Set(['agy_seo', ...members.filter((m) => m.manual_only).map((m) => m.role)]);

  const depMap = getTaskDependencyMap(db);
  const claimMap = getClaimHistoryMap(db);
  const commentMap = getTaskCommentsMap(db);
  const taskById = new Map(taskRows.map((t) => [t.id, t]));
  const rawHydratedTasks = taskRows.map((t) =>
    hydrateTask(t, depMap, taskById, claimMap, commentMap, manualRoleSet)
  );

  // Mask lease_token in general task listing so other roles cannot steal an active worker's lease
  const tasks = rawHydratedTasks.map((t) => ({
    ...t,
    lease_token: viewerRole && t.assignee_role === viewerRole ? t.lease_token : null,
  }));

  const counts = {
    total: tasks.length,
    PENDING: 0,
    IN_PROGRESS: 0,
    IN_REVIEW: 0,
    CHANGES_REQUESTED: 0,
    APPROVED: 0,
    MERGED: 0,
    NEEDS_LEAD: 0,
    CANCELLED: 0,
  };
  for (const t of tasks) {
    if (counts[t.status] !== undefined) counts[t.status] += 1;
  }

  // Strictly separate autonomous dispatch queue (NEVER includes agy_seo or any manual_only role!) from manual foreground queue
  const autonomousDispatchable = tasks.filter(
    (t) =>
      t.is_ready &&
      t.auto_dispatch === true &&
      t.assignee_role !== 'agy_seo' &&
      !manualRoleSet.has(t.assignee_role)
  );
  const manualForegroundQueue = tasks.filter(
    (t) =>
      t.is_ready &&
      (t.assignee_role === 'agy_seo' || manualRoleSet.has(t.assignee_role) || t.auto_dispatch === false)
  );

  const escalations = tasks.filter((t) => t.status === 'NEEDS_LEAD');

  const decisions = epicId
    ? db
        .prepare(
          `SELECT * FROM decisions
           WHERE status = 'ACTIVE' AND (epic_id IS NULL OR epic_id = ?)
           ORDER BY created_at DESC`
        )
        .all(epicId)
    : db
        .prepare(`SELECT * FROM decisions WHERE status = 'ACTIVE' ORDER BY created_at DESC`)
        .all();

  // Zero-amnesia recovery context for restarted workers:
  // Surfaces all IN_PROGRESS / CHANGES_REQUESTED tasks owned by viewerRole with full
  // description, review_notes, lead_ruling, own lease_token, parent epic arch_spec, and active decisions.
  const epicById = new Map(epics.map((e) => [e.id, e]));
  const myActiveTasks =
    viewerRole && isWorkerRole(viewerRole)
      ? rawHydratedTasks
          .filter(
            (t) =>
              t.assignee_role === viewerRole &&
              (t.status === 'IN_PROGRESS' || t.status === 'CHANGES_REQUESTED')
          )
          .map((t) => {
            const epic = epicById.get(t.epic_id) || null;
            const relevantDecisions = decisions.filter(
              (d) => d.epic_id === null || d.epic_id === t.epic_id
            );
            return {
              task_id: t.id,
              epic_id: t.epic_id,
              title: t.title,
              status: t.status,
              description: t.description,
              acceptance_criteria: t.acceptance_criteria,
              file_scope: t.file_scope,
              depends_on: t.depends_on,
              branch_name: t.branch_name,
              lease_token: t.lease_token,
              lease_expires_at: t.lease_expires_at,
              review_notes: t.review_notes,
              cross_review_verdict: t.cross_review_verdict,
              cross_review_notes: t.cross_review_notes,
              lead_ruling: t.lead_ruling,
              retry_count: t.retry_count,
              max_retries: t.max_retries,
              version: t.version,
              comments: t.comments,
              epic: epic
                ? {
                    id: epic.id,
                    title: epic.title,
                    goal: epic.goal,
                    arch_spec: epic.arch_spec,
                    integration_branch: epic.integration_branch,
                  }
                : null,
              decisions: relevantDecisions,
              vetoes: relevantDecisions.filter((d) => d.decision_type === 'VETO'),
            };
          })
      : [];

  const myMemberNotes = viewerRole ? getMemberNotes(db, viewerRole) : '';

  const events = includeEvents
    ? (epicId
        ? db
            .prepare(`SELECT * FROM events WHERE epic_id = ? ORDER BY id DESC LIMIT ?`)
            .all(epicId, eventLimit)
        : db.prepare(`SELECT * FROM events ORDER BY id DESC LIMIT ?`).all(eventLimit)
      ).map((e) => ({
        ...e,
        payload: parseJsonSafe(e.payload_json, {}),
      }))
    : [];

  const repoRootMeta = db.prepare(`SELECT value FROM meta WHERE key = 'repo_root'`).get();
  const depSyncConfig = loadDepSyncConfig({ repoRoot: repoRootMeta?.value || null, db });

  return {
    utc_now: nowIso,
    template_id: templateId,
    templates: listTemplates(),
    dep_sync_config: depSyncConfig,
    counts,
    epics,
    tasks,
    my_active_tasks: myActiveTasks,
    my_member_notes: myMemberNotes,
    members,
    queues: {
      autonomous_dispatchable: autonomousDispatchable.map((t) => ({
        id: t.id,
        epic_id: t.epic_id,
        title: t.title,
        assignee_role: t.assignee_role,
        priority: t.priority,
        status: t.status,
        file_scope: t.file_scope,
      })),
      manual_foreground_queue: manualForegroundQueue.map((t) => ({
        id: t.id,
        epic_id: t.epic_id,
        title: t.title,
        assignee_role: t.assignee_role,
        priority: t.priority,
        status: t.status,
        auto_dispatch: false,
        note: 'HUMAN FOREGROUND INTERACTIVE ONLY — BLOCKED FROM AUTONOMOUS/OVERNIGHT LOOPS',
      })),
    },
    escalations,
    decisions,
    vetoes: decisions.filter((d) => d.decision_type === 'VETO'),
    pending_human_decisions: listHumanDecisionsFromDb(db, { status: 'PENDING', limit: 20 }),
    heartbeats,
    roles: members,
    reclaimed_leases: reclaimed,
    events,
  };
}

/**
 * Tool 1: `team_status` (also used by daemon & Orca plugin via `getProjectBoardById`)
 */
export async function getTeamStatus({
  worktreePath,
  epicId = null,
  includeEvents = true,
  eventLimit = 25,
  executionMode,
  claimedRole,
  env = process.env,
  now,
} = {}) {
  const identity = wrapIdentity({ worktreePath, claimedRole, executionMode, env });
  const nowIso = utcNow(now);
  const entry = await getProjectDbForWorktree(worktreePath, { role: identity.role, env, now: nowIso });

  const reclaimed = runImmediateTransaction(entry.db, (db) => {
    const swept = sweepStaleLeasesInTx(db, {
      nowIso,
      actorRole: identity.role,
      actorSource: identity.source,
    });
    touchHeartbeat(db, identity, { status: 'online', nowIso });
    return swept;
  });

  const board = buildBoardSnapshot(entry.db, {
    epicId,
    includeEvents,
    eventLimit,
    nowIso,
    reclaimed,
    viewerRole: identity.role,
  });

  const sharedDeps = describeWorktreeSharedDeps({
    repoRoot: entry.location.repoRoot,
    worktreePath: identity.worktreeRoot,
    db: entry.db,
  });

  return {
    identity,
    project: {
      project_id: entry.projectId,
      name: entry.location.name,
      repo_root: entry.location.repoRoot,
      db_path: entry.dbPath,
      driver: entry.db.driver,
    },
    shared_deps: sharedDeps,
    ...board,
  };
}

export async function getProjectBoardById(
  projectId,
  { epicId = null, includeEvents = true, eventLimit = 50, sweep = true, env = process.env, now } = {}
) {
  const nowIso = utcNow(now);
  const entry = await getProjectDbById(projectId, { env, now: nowIso });
  if (!entry) {
    throw new TeamHubError('NOT_FOUND', `Project "${projectId}" not found in Team-Hub registry.`);
  }
  const reclaimed = sweep
    ? runImmediateTransaction(entry.db, (db) =>
        sweepStaleLeasesInTx(db, { nowIso, actorRole: 'system', actorSource: 'daemon' })
      )
    : [];
  const board = buildBoardSnapshot(entry.db, {
    epicId,
    includeEvents,
    eventLimit,
    nowIso,
    reclaimed,
  });
  return {
    project: {
      project_id: entry.projectId,
      name: entry.location.name,
      repo_root: entry.location.repoRoot,
      db_path: entry.dbPath,
      driver: entry.db.driver,
    },
    ...board,
  };
}

export async function sweepProjectLeasesById(projectId, { env = process.env, now } = {}) {
  const nowIso = utcNow(now);
  const entry = await getProjectDbById(projectId, { env, now: nowIso });
  if (!entry) {
    throw new TeamHubError('NOT_FOUND', `Project "${projectId}" not found.`);
  }
  const reclaimed = runImmediateTransaction(entry.db, (db) =>
    sweepStaleLeasesInTx(db, { nowIso, actorRole: 'system', actorSource: 'sweep' })
  );
  return { project_id: projectId, utc_now: nowIso, reclaimed };
}

/**
 * Tool 2: `epic_manage`
 */
export async function manageEpic({
  worktreePath,
  action,
  epicId,
  title,
  goal,
  archSpec,
  acceptanceCriteria,
  baseBranch = 'main',
  integrationBranch,
  verdict,
  note,
  finalCommitSha,
  status,
  claimedRole,
  executionMode,
  env = process.env,
  now,
} = {}) {
  const identity = wrapIdentity({ worktreePath, claimedRole, executionMode, env });
  const nowIso = utcNow(now);
  const entry = await getProjectDbForWorktree(worktreePath, { role: identity.role, env, now: nowIso });

  if (!action || !['create', 'finalize_review', 'set_integration_branch', 'list'].includes(action)) {
    throw new TeamHubError(
      'INVALID_INPUT',
      `Invalid epic_manage action "${action}". Expected: create | finalize_review | set_integration_branch | list.`
    );
  }

  if (action === 'list') {
    const rows = status
      ? entry.db.prepare(`SELECT * FROM epics WHERE status = ? ORDER BY created_at DESC`).all(status)
      : entry.db.prepare(`SELECT * FROM epics ORDER BY created_at DESC`).all();
    return { identity, epics: rows.map(hydrateEpic) };
  }

  if (action === 'create') {
    assertRole(identity, ['lead'], 'epic_manage(create)');
    if (!title || !goal || !archSpec) {
      throw new TeamHubError('INVALID_INPUT', 'create epic requires title, goal, and arch_spec.');
    }
    const criteriaStr =
      typeof acceptanceCriteria === 'string'
        ? acceptanceCriteria
        : JSON.stringify(Array.isArray(acceptanceCriteria) ? acceptanceCriteria : []);

    const created = runImmediateTransaction(entry.db, (db) => {
      const id = nextSequenceId(db, 'epics', 'EPIC');
      const branch =
        (integrationBranch && String(integrationBranch).trim()) ||
        `team/${id.toLowerCase()}`;
      db.prepare(
        `INSERT INTO epics (id, title, goal, arch_spec, acceptance_criteria, base_branch, integration_branch, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?)`
      ).run(id, String(title).trim(), String(goal).trim(), String(archSpec).trim(), criteriaStr, String(baseBranch).trim(), branch, identity.role, nowIso, nowIso);

      recordEvent(db, {
        epicId: id,
        actorRole: identity.role,
        actorSource: identity.source,
        eventType: 'EPIC_CREATED',
        payload: { title, base_branch: baseBranch, integration_branch: branch },
        nowIso,
      });
      touchHeartbeat(db, identity, { status: 'online', nowIso });
      return hydrateEpic(db.prepare(`SELECT * FROM epics WHERE id = ?`).get(id));
    });
    return { identity, epic: created };
  }

  if (action === 'set_integration_branch') {
    assertRole(identity, ['pm', 'lead'], 'epic_manage(set_integration_branch)');
    if (!epicId || !integrationBranch) {
      throw new TeamHubError('INVALID_INPUT', 'set_integration_branch requires epic_id and integration_branch.');
    }
    const updated = runImmediateTransaction(entry.db, (db) => {
      const epic = db.prepare(`SELECT * FROM epics WHERE id = ?`).get(epicId);
      if (!epic) throw new TeamHubError('NOT_FOUND', `Epic "${epicId}" not found.`);
      db.prepare(`UPDATE epics SET integration_branch = ?, updated_at = ? WHERE id = ?`).run(
        String(integrationBranch).trim(),
        nowIso,
        epicId
      );
      recordEvent(db, {
        epicId,
        actorRole: identity.role,
        actorSource: identity.source,
        eventType: 'EPIC_INTEGRATION_BRANCH_SET',
        payload: { integration_branch: String(integrationBranch).trim() },
        nowIso,
      });
      touchHeartbeat(db, identity, { status: 'online', nowIso });
      return hydrateEpic(db.prepare(`SELECT * FROM epics WHERE id = ?`).get(epicId));
    });
    return { identity, epic: updated };
  }

  // action === 'finalize_review'
  assertRole(identity, ['lead'], 'epic_manage(finalize_review)');
  if (!epicId || !['approve', 'reject'].includes(verdict)) {
    throw new TeamHubError(
      'INVALID_INPUT',
      'finalize_review requires epic_id and verdict ("approve" | "reject").'
    );
  }
  if (finalCommitSha && !SHA_PATTERN.test(finalCommitSha)) {
    throw new TeamHubError('INVALID_INPUT', `Invalid final_commit_sha "${finalCommitSha}".`);
  }

  const reviewed = runImmediateTransaction(entry.db, (db) => {
    const epic = db.prepare(`SELECT * FROM epics WHERE id = ?`).get(epicId);
    if (!epic) throw new TeamHubError('NOT_FOUND', `Epic "${epicId}" not found.`);

    if (verdict === 'approve') {
      const unfinished = db
        .prepare(
          `SELECT id, status FROM tasks WHERE epic_id = ? AND status NOT IN ('MERGED', 'CANCELLED')`
        )
        .all(epicId);
      const totalTasks = db
        .prepare(`SELECT COUNT(*) AS cnt FROM tasks WHERE epic_id = ? AND status != 'CANCELLED'`)
        .get(epicId).cnt;
      if (totalTasks === 0) {
        throw new TeamHubError('INVALID_STATE', `尚不能通过 ${epicId}：该 Epic 下还没有已合并的工单。`);
      }
      if (unfinished.length > 0) {
        throw new TeamHubError(
          'INVALID_STATE',
          `尚不能通过 ${epicId}：还有 ${unfinished.length} 张工单未合并，请等全部工单合并完成后再终审。`,
          { unfinished }
        );
      }
    }

    const nextStatus = verdict === 'approve' ? 'APPROVED' : 'IN_PROGRESS';
    db.prepare(
      `UPDATE epics
       SET status = ?, lead_review_note = ?, final_commit_sha = COALESCE(?, final_commit_sha), updated_at = ?
       WHERE id = ?`
    ).run(nextStatus, note || null, finalCommitSha || null, nowIso, epicId);

    recordEvent(db, {
      epicId,
      actorRole: identity.role,
      actorSource: identity.source,
      eventType: verdict === 'approve' ? 'EPIC_APPROVED' : 'EPIC_REJECTED',
      payload: { verdict, note: note || null, final_commit_sha: finalCommitSha || null },
      nowIso,
    });
    touchHeartbeat(db, identity, { status: 'online', nowIso });
    return hydrateEpic(db.prepare(`SELECT * FROM epics WHERE id = ?`).get(epicId));
  });

  return { identity, epic: reviewed };
}

/**
 * Tool 3: `decision_record`
 */
export async function recordDecision({
  worktreePath,
  action = 'list',
  epicId = null,
  decisionId,
  title,
  decisionType = 'ARCHITECTURE',
  rationale,
  forbiddenPattern = null,
  reason = null,
  includeSuperseded = false,
  targetRole = null,
  memberNotes = null,
  options = null,
  claimedRole,
  executionMode,
  env = process.env,
  now,
} = {}) {
  const identity = wrapIdentity({ worktreePath, claimedRole, executionMode, env });
  const nowIso = utcNow(now);
  const entry = await getProjectDbForWorktree(worktreePath, { role: identity.role, env, now: nowIso });

  if (
    !['add', 'list', 'supersede', 'set_member_note', 'list_members', 'ask_human', 'list_human_decisions'].includes(
      action
    )
  ) {
    throw new TeamHubError(
      'INVALID_INPUT',
      `Invalid decision_record action "${action}". Expected: add | list | supersede | set_member_note | list_members | ask_human | list_human_decisions.`
    );
  }

  if (action === 'list_human_decisions') {
    return {
      identity,
      human_decisions: listHumanDecisionsFromDb(entry.db, {
        status: includeSuperseded ? null : 'PENDING',
        limit: 30,
      }),
    };
  }

  if (action === 'ask_human') {
    assertRole(identity, ['lead', 'pm'], 'decision_record(ask_human)');
    const q = String(title || '').trim();
    if (!q) {
      throw new TeamHubError(
        'INVALID_INPUT',
        'decision_record(ask_human) requires `title` (concise question for the user).'
      );
    }
    const created = runImmediateTransaction(entry.db, (db) => {
      const mem = db
        .prepare(`SELECT orca_chat_session_id FROM member_profiles WHERE role = ?`)
        .get(identity.role);
      const res = createHumanDecision(db, {
        epicId: epicId || null,
        role: identity.role,
        source: 'mcp_explicit',
        sessionId: mem?.orca_chat_session_id || null,
        question: q,
        options: Array.isArray(options) ? options : [],
        context: rationale ? String(rationale).trim() : '',
        nowIso,
      });
      touchHeartbeat(db, identity, { status: 'waiting_human', nowIso });
      return res.decision;
    });
    return {
      identity,
      human_decision: created,
      note: '已向用户发出强提醒（桌面弹窗 + 状态栏红标 + 置顶决策横幅），等待用户拍板回复。',
    };
  }

  if (action === 'list_members') {
    return { identity, members: listMemberProfilesFromDb(entry.db) };
  }

  if (action === 'set_member_note') {
    const resolvedTarget = targetRole ? normalizeRole(targetRole) : identity.role;
    if (!resolvedTarget) {
      throw new TeamHubError('INVALID_INPUT', `Invalid target_role "${targetRole}".`);
    }
    // Lead & PM can update any member's durable memory card; workers can only update their own.
    if (identity.role !== 'lead' && identity.role !== 'pm' && resolvedTarget !== identity.role) {
      throw new TeamHubError(
        'PERMISSION_DENIED',
        `Role "${identity.role}" may only update its own member notes (cannot edit "${resolvedTarget}").`
      );
    }
    if (memberNotes === null || memberNotes === undefined) {
      throw new TeamHubError('INVALID_INPUT', 'set_member_note requires member_notes.');
    }

    const updated = runImmediateTransaction(entry.db, (db) => {
      const meta = getRoleMeta(resolvedTarget);
      db.prepare(
        `INSERT INTO member_profiles (
           role, tier, label, description, enabled, manual_only, requires_screenshot,
           preferred_agent, preferred_surface, notes, updated_at
         ) VALUES (?, ?, ?, ?, 1, ?, ?, 'antigravity', 'chat', ?, ?)
         ON CONFLICT(role) DO UPDATE SET
           notes = excluded.notes,
           updated_at = excluded.updated_at`
      ).run(
        resolvedTarget,
        meta.tier,
        meta.label,
        meta.description || '',
        meta.manualOnly ? 1 : 0,
        meta.requiresScreenshot ? 1 : 0,
        String(memberNotes),
        nowIso
      );

      recordEvent(db, {
        actorRole: identity.role,
        actorSource: identity.source,
        eventType: 'MEMBER_NOTE_UPDATED',
        payload: { target_role: resolvedTarget, notes_length: String(memberNotes).length },
        nowIso,
      });
      touchHeartbeat(db, identity, { status: 'online', nowIso });
      return listMemberProfilesFromDb(db).find((m) => m.role === resolvedTarget);
    });
    return { identity, member: updated };
  }

  if (action === 'list') {
    const clauses = [];
    const params = [];
    if (!includeSuperseded) {
      clauses.push(`status = 'ACTIVE'`);
    }
    if (epicId) {
      clauses.push(`(epic_id IS NULL OR epic_id = ?)`);
      params.push(epicId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const decisions = entry.db
      .prepare(`SELECT * FROM decisions ${where} ORDER BY created_at DESC`)
      .all(...params);
    return { identity, decisions };
  }

  if (action === 'add') {
    assertRole(identity, ['lead'], 'decision_record(add)');
    const validTypes = ['ARCHITECTURE', 'VETO', 'ARBITRATION', 'CONVENTION'];
    if (!title || !rationale || !validTypes.includes(decisionType)) {
      throw new TeamHubError(
        'INVALID_INPUT',
        `decision_record(add) requires title, rationale, and decision_type in [${validTypes.join(', ')}].`
      );
    }
    const created = runImmediateTransaction(entry.db, (db) => {
      if (epicId) {
        const epic = db.prepare(`SELECT id FROM epics WHERE id = ?`).get(epicId);
        if (!epic) throw new TeamHubError('NOT_FOUND', `Epic "${epicId}" not found.`);
      }
      const id = nextSequenceId(db, 'decisions', 'DEC');
      db.prepare(
        `INSERT INTO decisions (id, epic_id, title, decision_type, status, rationale, forbidden_pattern, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?)`
      ).run(
        id,
        epicId || null,
        String(title).trim(),
        decisionType,
        String(rationale).trim(),
        forbiddenPattern ? String(forbiddenPattern).trim() : null,
        identity.role,
        nowIso,
        nowIso
      );
      recordEvent(db, {
        epicId: epicId || null,
        actorRole: identity.role,
        actorSource: identity.source,
        eventType: decisionType === 'VETO' ? 'DECISION_VETO_RECORDED' : 'DECISION_RECORDED',
        payload: { decision_id: id, decision_type: decisionType, title, forbidden_pattern: forbiddenPattern },
        nowIso,
      });
      touchHeartbeat(db, identity, { status: 'online', nowIso });
      return db.prepare(`SELECT * FROM decisions WHERE id = ?`).get(id);
    });
    return { identity, decision: created };
  }

  // supersede
  assertRole(identity, ['lead'], 'decision_record(supersede)');
  if (!decisionId) {
    throw new TeamHubError('INVALID_INPUT', 'decision_record(supersede) requires decision_id.');
  }
  const updated = runImmediateTransaction(entry.db, (db) => {
    const existing = db.prepare(`SELECT * FROM decisions WHERE id = ?`).get(decisionId);
    if (!existing) throw new TeamHubError('NOT_FOUND', `Decision "${decisionId}" not found.`);
    db.prepare(
      `UPDATE decisions SET status = 'SUPERSEDED', superseded_reason = ?, updated_at = ? WHERE id = ?`
    ).run(reason || 'Superseded by lead', nowIso, decisionId);
    recordEvent(db, {
      epicId: existing.epic_id,
      actorRole: identity.role,
      actorSource: identity.source,
      eventType: 'DECISION_SUPERSEDED',
      payload: { decision_id: decisionId, reason: reason || null },
      nowIso,
    });
    return db.prepare(`SELECT * FROM decisions WHERE id = ?`).get(decisionId);
  });
  return { identity, decision: updated };
}

/**
 * Tool 4: `task_create` (`pm` only)
 */
export async function createTask({
  worktreePath,
  epicId,
  title,
  description,
  assigneeRole,
  dependsOn = [],
  priority = 2,
  fileScope = [],
  acceptanceCriteria = '',
  requiresScreenshot,
  maxRetries = 3,
  allowAutonomous,
  rotateSession = false,
  claimedRole,
  executionMode,
  env = process.env,
  now,
} = {}) {
  const identity = wrapIdentity({ worktreePath, claimedRole, executionMode, env });
  assertRole(identity, ['pm'], 'task_create');

  const normalizedAssignee = normalizeRole(assigneeRole);
  if (!normalizedAssignee || !isWorkerRole(normalizedAssignee)) {
    throw new TeamHubError(
      'INVALID_INPUT',
      `Invalid assignee_role "${assigneeRole}". Must be a valid worker role slug (cannot be "lead", "pm", or reserved).`
    );
  }
  if (!epicId || !title || !description) {
    throw new TeamHubError('INVALID_INPUT', 'task_create requires epic_id, title, and description.');
  }
  if (!Number.isInteger(priority) || priority < 0 || priority > 3) {
    throw new TeamHubError('INVALID_INPUT', 'priority must be an integer between 0 (P0) and 3 (P3).');
  }
  if (!Number.isInteger(maxRetries) || maxRetries < 1 || maxRetries > 10) {
    throw new TeamHubError('INVALID_INPUT', 'max_retries must be an integer between 1 and 10.');
  }

  // HARD REDLINE: agy_seo can NEVER be scheduled for autonomous / overnight auto-dispatch
  if (normalizedAssignee === 'agy_seo' && allowAutonomous === true) {
    throw new TeamHubError(
      'AGY_SEO_AUTONOMOUS_BLOCKED',
      'HARD REDLINE: Cannot create an agy_seo task with allow_autonomous=true. agy_seo is strictly interactive foreground human execution only.'
    );
  }

  const cleanDeps = Array.isArray(dependsOn)
    ? [...new Set(dependsOn.map((d) => String(d).trim()).filter(Boolean))]
    : [];
  const cleanScope = Array.isArray(fileScope)
    ? [...new Set(fileScope.map((f) => String(f).trim()).filter(Boolean))]
    : [];

  const nowIso = utcNow(now);
  const entry = await getProjectDbForWorktree(worktreePath, { role: identity.role, env, now: nowIso });

  const task = runImmediateTransaction(entry.db, (db) => {
    if (rotateSession === true) {
      assertCanRotateRoleSession(db, normalizedAssignee, { requesterRole: identity.role });
    }
    const memberManual = isRoleManualOnly(db, normalizedAssignee);
    if (memberManual && allowAutonomous === true) {
      throw new TeamHubError(
        'AGY_SEO_AUTONOMOUS_BLOCKED',
        `HARD REDLINE: Role "${normalizedAssignee}" is configured as manual_only and cannot be created with allow_autonomous=true.`
      );
    }
    const autoDispatch = memberManual ? 0 : allowAutonomous === false ? 0 : 1;
    const prof = db.prepare(`SELECT requires_screenshot FROM member_profiles WHERE role = ?`).get(normalizedAssignee);
    const roleMeta = getRoleMeta(normalizedAssignee);
    const reqShot =
      typeof requiresScreenshot === 'boolean'
        ? requiresScreenshot
          ? 1
          : 0
        : prof
          ? Number(prof.requires_screenshot || 0)
          : roleMeta?.requiresScreenshot || normalizedAssignee === 'claude_ui' || normalizedAssignee === 'agy_seo'
            ? 1
            : 0;
    const epic = db.prepare(`SELECT * FROM epics WHERE id = ?`).get(epicId);
    if (!epic) throw new TeamHubError('NOT_FOUND', `Epic "${epicId}" not found.`);
    if (epic.status === 'APPROVED' || epic.status === 'ARCHIVED') {
      throw new TeamHubError(
        'INVALID_STATE',
        `Cannot add tasks to Epic "${epicId}" in status "${epic.status}".`
      );
    }

    // Validate all prerequisite tasks exist in the same epic
    for (const depId of cleanDeps) {
      const depRow = db.prepare(`SELECT id, epic_id FROM tasks WHERE id = ?`).get(depId);
      if (!depRow) {
        throw new TeamHubError('NOT_FOUND', `Dependency task "${depId}" not found.`);
      }
      if (depRow.epic_id !== epicId) {
        throw new TeamHubError(
          'INVALID_INPUT',
          `Dependency task "${depId}" belongs to epic "${depRow.epic_id}", not "${epicId}".`
        );
      }
    }

    const id = nextSequenceId(db, 'tasks', 'TASK');
    if (cleanDeps.includes(id) || hasDependencyCycle(db, id, cleanDeps)) {
      throw new TeamHubError(
        'DEPENDENCY_CYCLE',
        `Dependency cycle detected for task "${id}" with depends_on=${JSON.stringify(cleanDeps)}.`
      );
    }

    db.prepare(
      `INSERT INTO tasks (
        id, epic_id, title, description, assignee_role, priority, status,
        auto_dispatch, requires_screenshot, file_scope, acceptance_criteria,
        max_retries, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      epicId,
      String(title).trim(),
      String(description).trim(),
      normalizedAssignee,
      priority,
      autoDispatch,
      reqShot,
      JSON.stringify(cleanScope),
      String(acceptanceCriteria || '').trim(),
      maxRetries,
      identity.role,
      nowIso,
      nowIso
    );

    const insertDep = db.prepare(
      `INSERT INTO task_dependencies (task_id, depends_on_task_id, created_at) VALUES (?, ?, ?)`
    );
    for (const depId of cleanDeps) {
      insertDep.run(id, depId, nowIso);
    }

    if (epic.status === 'OPEN' || epic.status === 'READY_FOR_LEAD') {
      db.prepare(`UPDATE epics SET status = 'IN_PROGRESS', updated_at = ? WHERE id = ?`).run(
        nowIso,
        epicId
      );
    }

    recordEvent(db, {
      epicId,
      taskId: id,
      actorRole: identity.role,
      actorSource: identity.source,
      eventType: 'TASK_CREATED',
      payload: {
        title,
        assignee_role: normalizedAssignee,
        depends_on: cleanDeps,
        auto_dispatch: Boolean(autoDispatch),
        requires_screenshot: Boolean(reqShot),
        rotate_session: Boolean(rotateSession),
      },
      nowIso,
    });
    touchHeartbeat(db, identity, { status: 'online', nowIso });

    const allTasks = db.prepare(`SELECT * FROM tasks WHERE epic_id = ?`).all(epicId);
    const depMap = getTaskDependencyMap(db);
    const taskById = new Map(allTasks.map((t) => [t.id, t]));
    return hydrateTask(taskById.get(id), depMap, taskById);
  });

  return { identity, task };
}

/**
 * Tool 5: `task_claim` (Workers only; `lead` & `pm` blocked; `agy_seo` interactive-foreground hard redline)
 */
export async function claimTask({
  worktreePath,
  taskId = null,
  leaseMinutes = 30,
  branchName = null,
  executionMode,
  claimedRole,
  env = process.env,
  now,
} = {}) {
  const identity = wrapIdentity({ worktreePath, claimedRole, executionMode, env });
  assertWorkerRole(identity, 'task_claim');
  assertAgySeoForeground(identity, 'task_claim');

  if (typeof leaseMinutes !== 'number' || leaseMinutes < 1 || leaseMinutes > 240) {
    throw new TeamHubError('INVALID_INPUT', 'lease_minutes must be a number between 1 and 240.');
  }

  const nowIso = utcNow(now);
  const leaseExpiresAt = addMinutesUtc(nowIso, leaseMinutes);
  const entry = await getProjectDbForWorktree(worktreePath, { role: identity.role, env, now: nowIso });
  assertAgySeoForeground(identity, 'task_claim', entry.db);

  const result = runImmediateTransaction(entry.db, (db) => {
    const reclaimed = sweepStaleLeasesInTx(db, {
      nowIso,
      actorRole: identity.role,
      actorSource: identity.source,
    });

    const allTasks = db.prepare(`SELECT * FROM tasks ORDER BY priority ASC, created_at ASC`).all();
    const depMap = getTaskDependencyMap(db);
    const taskById = new Map(allTasks.map((t) => [t.id, t]));
    const hydrated = allTasks.map((t) => hydrateTask(t, depMap, taskById));

    let candidate = null;
    if (taskId) {
      const target = hydrated.find((t) => t.id === taskId);
      if (!target) throw new TeamHubError('NOT_FOUND', `Task "${taskId}" not found.`);
      if (target.assignee_role !== identity.role) {
        throw new TeamHubError(
          'PERMISSION_DENIED',
          `Task "${taskId}" is assigned to "${target.assignee_role}", not "${identity.role}".`
        );
      }
      if (target.status !== 'PENDING' && target.status !== 'CHANGES_REQUESTED') {
        throw new TeamHubError(
          'LEASE_CONFLICT',
          `Task "${taskId}" cannot be claimed in status "${target.status}".`,
          { status: target.status, claimed_by: target.claimed_by }
        );
      }
      if (target.blocked_by.length > 0) {
        throw new TeamHubError(
          'DEPENDENCIES_UNMET',
          `Task "${taskId}" is blocked by unmerged dependencies: ${target.blocked_by.join(', ')}.`,
          { blocked_by: target.blocked_by }
        );
      }
      if (identity.isAutonomous && !target.auto_dispatch) {
        throw new TeamHubError(
          'AGY_SEO_AUTONOMOUS_BLOCKED',
          `Task "${taskId}" has auto_dispatch=false and cannot be claimed in autonomous mode.`
        );
      }
      candidate = target;
    } else {
      candidate = hydrated.find(
        (t) =>
          t.assignee_role === identity.role &&
          t.is_ready &&
          (!identity.isAutonomous || t.auto_dispatch)
      );
      if (!candidate) {
        touchHeartbeat(db, identity, { status: 'idle', nowIso });
        return { claimed: false, task: null, reclaimed_leases: reclaimed };
      }
    }

    const leaseToken = crypto.randomUUID();
    const claimedBy = `${identity.role}@${identity.worktreeRoot}`;
    const effectiveBranch = branchName || identity.branch || `team/${identity.role}`;

    const updateRes = db
      .prepare(
        `UPDATE tasks
         SET status = 'IN_PROGRESS',
             claimed_by = ?,
             lease_token = ?,
             lease_expires_at = ?,
             heartbeat_at = ?,
             branch_name = ?,
             version = version + 1,
             updated_at = ?
         WHERE id = ? AND status IN ('PENDING', 'CHANGES_REQUESTED')`
      )
      .run(claimedBy, leaseToken, leaseExpiresAt, nowIso, effectiveBranch, nowIso, candidate.id);

    if (updateRes.changes !== 1) {
      throw new TeamHubError('LEASE_CONFLICT', `Task "${candidate.id}" was concurrently claimed.`);
    }

    // Record immutable claim history for never-claimed verifier rule
    db.prepare(
      `INSERT INTO task_claim_history (task_id, role, worktree_path, lease_token, claimed_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run(candidate.id, identity.role, identity.worktreeRoot, leaseToken, nowIso);

    // Detect overlapping file_scope with other IN_PROGRESS tasks as an anti-conflict guard
    const candidateScope = new Set(candidate.file_scope || []);
    const fileScopeWarnings = [];
    if (candidateScope.size > 0) {
      for (const other of hydrated) {
        if (other.id !== candidate.id && other.status === 'IN_PROGRESS') {
          const overlaps = (other.file_scope || []).filter((p) => candidateScope.has(p));
          if (overlaps.length > 0) {
            fileScopeWarnings.push({
              task_id: other.id,
              assignee_role: other.assignee_role,
              overlapping_files: overlaps,
            });
          }
        }
      }
    }

    recordEvent(db, {
      epicId: candidate.epic_id,
      taskId: candidate.id,
      actorRole: identity.role,
      actorSource: identity.source,
      eventType: 'TASK_CLAIMED',
      payload: {
        lease_expires_at: leaseExpiresAt,
        branch_name: effectiveBranch,
        execution_mode: identity.executionMode,
      },
      nowIso,
    });
    touchHeartbeat(db, identity, { currentTaskId: candidate.id, status: 'working', nowIso });

    const updatedRow = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(candidate.id);
    const epic = hydrateEpic(db.prepare(`SELECT * FROM epics WHERE id = ?`).get(candidate.epic_id));
    const decisions = db
      .prepare(
        `SELECT * FROM decisions
         WHERE status = 'ACTIVE' AND (epic_id IS NULL OR epic_id = ?)
         ORDER BY created_at DESC`
      )
      .all(candidate.epic_id);
    const memberNotes = getMemberNotes(db, identity.role);
    const sharedDeps = describeWorktreeSharedDeps({
      repoRoot: entry.location.repoRoot,
      worktreePath: identity.worktreeRoot,
      db,
    });

    return {
      claimed: true,
      task: hydrateSingleTask(db, candidate.id),
      lease_token: leaseToken,
      lease_expires_at: leaseExpiresAt,
      epic,
      active_decisions: decisions,
      vetoes: decisions.filter((d) => d.decision_type === 'VETO'),
      member_notes: memberNotes,
      shared_deps: sharedDeps,
      file_scope_warnings: fileScopeWarnings,
      reclaimed_leases: reclaimed,
    };
  });

  return { identity, ...result };
}

/**
 * Tool 6: `task_heartbeat` (Workers only)
 */
export async function heartbeatTask({
  worktreePath,
  taskId,
  leaseToken,
  leaseMinutes = 30,
  progressNote = null,
  executionMode,
  claimedRole,
  env = process.env,
  now,
} = {}) {
  const identity = wrapIdentity({ worktreePath, claimedRole, executionMode, env });
  assertWorkerRole(identity, 'task_heartbeat');
  assertAgySeoForeground(identity, 'task_heartbeat');

  if (!taskId || !leaseToken) {
    throw new TeamHubError('INVALID_INPUT', 'task_heartbeat requires task_id and lease_token.');
  }
  if (typeof leaseMinutes !== 'number' || leaseMinutes < 1 || leaseMinutes > 240) {
    throw new TeamHubError('INVALID_INPUT', 'lease_minutes must be a number between 1 and 240.');
  }

  const nowIso = utcNow(now);
  const nextExpiry = addMinutesUtc(nowIso, leaseMinutes);
  const entry = await getProjectDbForWorktree(worktreePath, { role: identity.role, env, now: nowIso });
  assertAgySeoForeground(identity, 'task_heartbeat', entry.db);

  const updated = runImmediateTransaction(entry.db, (db) => {
    sweepStaleLeasesInTx(db, { nowIso, actorRole: identity.role, actorSource: identity.source });
    const task = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
    if (!task) throw new TeamHubError('NOT_FOUND', `Task "${taskId}" not found.`);
    if (task.assignee_role !== identity.role) {
      throw new TeamHubError('PERMISSION_DENIED', `Task "${taskId}" belongs to "${task.assignee_role}".`);
    }
    if (task.status !== 'IN_PROGRESS') {
      throw new TeamHubError(
        'LEASE_EXPIRED',
        `Task "${taskId}" is in status "${task.status}" (lease no longer active).`
      );
    }
    if (task.lease_token !== leaseToken) {
      throw new TeamHubError('LEASE_CONFLICT', `Invalid lease_token for task "${taskId}".`);
    }

    db.prepare(
      `UPDATE tasks SET lease_expires_at = ?, heartbeat_at = ?, updated_at = ? WHERE id = ?`
    ).run(nextExpiry, nowIso, nowIso, taskId);

    if (progressNote) {
      recordEvent(db, {
        epicId: task.epic_id,
        taskId,
        actorRole: identity.role,
        actorSource: identity.source,
        eventType: 'TASK_HEARTBEAT',
        payload: { progress_note: progressNote, lease_expires_at: nextExpiry },
        nowIso,
      });
    }
    touchHeartbeat(db, identity, { currentTaskId: taskId, status: 'working', nowIso });

    return {
      task_id: taskId,
      status: 'IN_PROGRESS',
      heartbeat_at: nowIso,
      lease_expires_at: nextExpiry,
    };
  });

  return { identity, ...updated };
}

/**
 * Tool 7: `task_submit` (Workers only)
 */
export async function submitTask({
  worktreePath,
  taskId,
  leaseToken,
  branchName,
  commitSha,
  summary,
  testsPassed = null,
  testCommand = null,
  screenshots = [],
  diffSummary = null,
  notes = null,
  expectedVersion = null,
  executionMode,
  claimedRole,
  env = process.env,
  now,
} = {}) {
  const identity = wrapIdentity({ worktreePath, claimedRole, executionMode, env });
  assertWorkerRole(identity, 'task_submit');
  assertAgySeoForeground(identity, 'task_submit');

  if (!taskId || !leaseToken || !branchName || !commitSha || !summary) {
    throw new TeamHubError(
      'INVALID_INPUT',
      'task_submit requires task_id, lease_token, branch_name, commit_sha, and summary.'
    );
  }
  if (!SHA_PATTERN.test(String(commitSha).trim())) {
    throw new TeamHubError(
      'INVALID_INPUT',
      `Invalid commit_sha "${commitSha}". Must be 7-40 hex characters.`
    );
  }

  const cleanScreenshots = Array.isArray(screenshots)
    ? screenshots.map((s) => String(s).trim()).filter(Boolean)
    : [];

  const nowIso = utcNow(now);
  const entry = await getProjectDbForWorktree(worktreePath, { role: identity.role, env, now: nowIso });
  assertAgySeoForeground(identity, 'task_submit', entry.db);

  const submitted = runImmediateTransaction(entry.db, (db) => {
    sweepStaleLeasesInTx(db, { nowIso, actorRole: identity.role, actorSource: identity.source });
    const task = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
    if (!task) throw new TeamHubError('NOT_FOUND', `Task "${taskId}" not found.`);
    if (task.assignee_role !== identity.role) {
      throw new TeamHubError('PERMISSION_DENIED', `Task "${taskId}" belongs to "${task.assignee_role}".`);
    }
    if (task.status !== 'IN_PROGRESS') {
      throw new TeamHubError(
        'LEASE_EXPIRED',
        `Cannot submit task "${taskId}" in status "${task.status}". Re-claim the task first.`
      );
    }
    if (task.lease_token !== leaseToken) {
      throw new TeamHubError(
        'LEASE_CONFLICT',
        `lease_token mismatch for task "${taskId}". Another session may have reclaimed it.`
      );
    }
    assertExpectedVersion(db, task, expectedVersion);
    if (task.requires_screenshot === 1 && cleanScreenshots.length === 0) {
      throw new TeamHubError(
        'SCREENSHOT_REQUIRED',
        `Task "${taskId}" requires visual verification: provide at least one screenshot path/artifact in screenshots[].`
      );
    }

    const evidence = {
      tests_passed: testsPassed,
      test_command: testCommand,
      screenshots: cleanScreenshots,
      diff_summary: diffSummary,
      notes,
      submitted_at: nowIso,
    };

    db.prepare(
      `UPDATE tasks
       SET status = 'IN_REVIEW',
           branch_name = ?,
           commit_sha = ?,
           submission_summary = ?,
           evidence_json = ?,
           cross_review_by = NULL,
           cross_review_verdict = NULL,
           cross_review_notes = NULL,
           claimed_by = NULL,
           lease_token = NULL,
           lease_expires_at = NULL,
           version = version + 1,
           updated_at = ?
       WHERE id = ?`
    ).run(
      String(branchName).trim(),
      String(commitSha).trim(),
      String(summary).trim(),
      JSON.stringify(evidence),
      nowIso,
      taskId
    );

    recordEvent(db, {
      epicId: task.epic_id,
      taskId,
      actorRole: identity.role,
      actorSource: identity.source,
      eventType: 'TASK_SUBMITTED',
      payload: {
        branch_name: String(branchName).trim(),
        commit_sha: String(commitSha).trim(),
        tests_passed: testsPassed,
        screenshot_count: cleanScreenshots.length,
      },
      nowIso,
    });
    touchHeartbeat(db, identity, { currentTaskId: null, status: 'idle', nowIso });

    const updated = hydrateSingleTask(db, taskId);
    return updated;
  });

  return { identity, task: submitted };
}

/**
 * Tool 8: `task_review` (`pm` formal gate OR any non-claiming worker read-only cross-review)
 */
export async function reviewTask({
  worktreePath,
  taskId,
  verdict,
  reviewNotes,
  screenshotVerified = false,
  mode,
  expectedVersion = null,
  executionMode,
  claimedRole,
  env = process.env,
  now,
} = {}) {
  const identity = wrapIdentity({ worktreePath, claimedRole, executionMode, env });
  const effectiveMode = mode || (identity.tier === 'worker' ? 'cross_review' : 'pm_gate');

  if (!taskId || !verdict || !reviewNotes) {
    throw new TeamHubError(
      'INVALID_INPUT',
      'task_review requires task_id, verdict, and review_notes.'
    );
  }

  const nowIso = utcNow(now);
  const entry = await getProjectDbForWorktree(worktreePath, { role: identity.role, env, now: nowIso });

  if (effectiveMode === 'cross_review') {
    assertWorkerRole(identity, 'task_review(cross_review)');
    assertAgySeoForeground(identity, 'task_review(cross_review)', entry.db);
    const normalizedVerdict = String(verdict).trim().toUpperCase();
    if (!['LGTM', 'CONCERNS', 'BLOCK'].includes(normalizedVerdict)) {
      throw new TeamHubError(
        'INVALID_INPUT',
        `cross_review verdict must be one of LGTM | CONCERNS | BLOCK (got "${verdict}").`
      );
    }

    const updated = runImmediateTransaction(entry.db, (db) => {
      const task = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
      if (!task) throw new TeamHubError('NOT_FOUND', `Task "${taskId}" not found.`);
      if (task.status !== 'IN_REVIEW') {
        throw new TeamHubError(
          'INVALID_STATE',
          `Cross-review requires task "${taskId}" in IN_REVIEW (currently "${task.status}").`
        );
      }
      assertExpectedVersion(db, task, expectedVersion);

      // Never-Claimed Verifier Rule: forbid review if reviewer is current assignee OR ever held a claim on this task
      const priorClaim = db
        .prepare(`SELECT id FROM task_claim_history WHERE task_id = ? AND role = ? LIMIT 1`)
        .get(taskId, identity.role);
      if (task.assignee_role === identity.role || priorClaim) {
        throw new TeamHubError(
          'SELF_REVIEW_FORBIDDEN',
          `Never-claimed verifier rule: "${identity.role}" previously claimed or owns task "${taskId}" and cannot review it.`,
          { task_id: taskId, role: identity.role, historical_claim: Boolean(priorClaim) }
        );
      }

      db.prepare(
        `UPDATE tasks
         SET cross_review_by = ?, cross_review_verdict = ?, cross_review_notes = ?, version = version + 1, updated_at = ?
         WHERE id = ?`
      ).run(identity.role, normalizedVerdict, String(reviewNotes).trim(), nowIso, taskId);

      recordEvent(db, {
        epicId: task.epic_id,
        taskId,
        actorRole: identity.role,
        actorSource: identity.source,
        eventType: 'TASK_CROSS_REVIEWED',
        payload: { verdict: normalizedVerdict, review_notes: String(reviewNotes).trim() },
        nowIso,
      });
      touchHeartbeat(db, identity, { status: 'online', nowIso });

      return hydrateSingleTask(db, taskId);
    });

    return { identity, mode: 'cross_review', task: updated };
  }

  // PM formal gate
  assertRole(identity, ['pm'], 'task_review(pm_gate)');
  const normalizedVerdict = String(verdict).trim().toLowerCase();
  if (!['approve', 'reject'].includes(normalizedVerdict)) {
    throw new TeamHubError(
      'INVALID_INPUT',
      `PM gate verdict must be "approve" or "reject" (got "${verdict}").`
    );
  }

  const reviewed = runImmediateTransaction(entry.db, (db) => {
    const task = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
    if (!task) throw new TeamHubError('NOT_FOUND', `Task "${taskId}" not found.`);
    if (task.status !== 'IN_REVIEW') {
      throw new TeamHubError(
        'INVALID_STATE',
        `Cannot review task "${taskId}" in status "${task.status}". Expected IN_REVIEW.`
      );
    }
    assertExpectedVersion(db, task, expectedVersion);

    if (normalizedVerdict === 'approve') {
      if (task.requires_screenshot === 1 && screenshotVerified !== true) {
        throw new TeamHubError(
          'SCREENSHOT_REQUIRED',
          `Task "${taskId}" requires screenshot verification: PM must inspect screenshots and pass screenshot_verified=true to approve.`
        );
      }
      db.prepare(
        `UPDATE tasks SET status = 'APPROVED', review_notes = ?, version = version + 1, updated_at = ? WHERE id = ?`
      ).run(String(reviewNotes).trim(), nowIso, taskId);

      recordEvent(db, {
        epicId: task.epic_id,
        taskId,
        actorRole: identity.role,
        actorSource: identity.source,
        eventType: 'TASK_APPROVED',
        payload: { screenshot_verified: Boolean(screenshotVerified), review_notes: reviewNotes },
        nowIso,
      });
    } else {
      const nextRetry = Number(task.retry_count) + 1;
      const deadlocked = nextRetry >= Number(task.max_retries);
      const nextStatus = deadlocked ? 'NEEDS_LEAD' : 'CHANGES_REQUESTED';
      const escalationReason = deadlocked
        ? `Exceeded max review retries (${nextRetry}/${task.max_retries}): ${reviewNotes}`
        : null;

      db.prepare(
        `UPDATE tasks
         SET status = ?,
             retry_count = ?,
             review_notes = ?,
             escalation_reason = COALESCE(?, escalation_reason),
             version = version + 1,
             updated_at = ?
         WHERE id = ?`
      ).run(nextStatus, nextRetry, String(reviewNotes).trim(), escalationReason, nowIso, taskId);

      recordEvent(db, {
        epicId: task.epic_id,
        taskId,
        actorRole: identity.role,
        actorSource: identity.source,
        eventType: deadlocked ? 'TASK_AUTO_ESCALATED' : 'TASK_CHANGES_REQUESTED',
        payload: {
          retry_count: nextRetry,
          max_retries: task.max_retries,
          next_status: nextStatus,
          review_notes: reviewNotes,
        },
        nowIso,
      });
    }

    touchHeartbeat(db, identity, { status: 'online', nowIso });
    return hydrateSingleTask(db, taskId);
  });

  return { identity, mode: 'pm_gate', task: reviewed };
}

/**
 * Tool 9: `task_merge` (`pm` only)
 */
export async function mergeTask({
  worktreePath,
  taskId,
  mergeCommitSha,
  integrationBranch = null,
  mergeNotes = null,
  expectedVersion = null,
  executionMode,
  claimedRole,
  env = process.env,
  now,
} = {}) {
  const identity = wrapIdentity({ worktreePath, claimedRole, executionMode, env });
  assertRole(identity, ['pm'], 'task_merge');

  if (!taskId || !mergeCommitSha) {
    throw new TeamHubError('INVALID_INPUT', 'task_merge requires task_id and merge_commit_sha.');
  }
  if (!SHA_PATTERN.test(String(mergeCommitSha).trim())) {
    throw new TeamHubError(
      'INVALID_INPUT',
      `Invalid merge_commit_sha "${mergeCommitSha}". Must be 7-40 hex characters.`
    );
  }

  const nowIso = utcNow(now);
  const entry = await getProjectDbForWorktree(worktreePath, { role: identity.role, env, now: nowIso });

  const result = runImmediateTransaction(entry.db, (db) => {
    const task = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
    if (!task) throw new TeamHubError('NOT_FOUND', `Task "${taskId}" not found.`);
    if (task.status !== 'APPROVED') {
      throw new TeamHubError(
        'INVALID_STATE',
        `Cannot merge task "${taskId}" in status "${task.status}". Task must be APPROVED first.`
      );
    }
    assertExpectedVersion(db, task, expectedVersion);

    const epic = db.prepare(`SELECT * FROM epics WHERE id = ?`).get(task.epic_id);
    if (integrationBranch && epic && epic.integration_branch !== integrationBranch) {
      throw new TeamHubError(
        'INVALID_STATE',
        `Integration branch mismatch: expected "${epic.integration_branch}", got "${integrationBranch}".`
      );
    }

    db.prepare(
      `UPDATE tasks
       SET status = 'MERGED',
           merge_commit_sha = ?,
           review_notes = CASE WHEN ? IS NOT NULL THEN COALESCE(review_notes || char(10), '') || '[MERGE] ' || ? ELSE review_notes END,
           version = version + 1,
           updated_at = ?
       WHERE id = ?`
    ).run(String(mergeCommitSha).trim(), mergeNotes, mergeNotes, nowIso, taskId);

    recordEvent(db, {
      epicId: task.epic_id,
      taskId,
      actorRole: identity.role,
      actorSource: identity.source,
      eventType: 'TASK_MERGED',
      payload: {
        merge_commit_sha: String(mergeCommitSha).trim(),
        integration_branch: epic?.integration_branch || integrationBranch,
        merge_notes: mergeNotes,
      },
      nowIso,
    });

    // Find downstream tasks newly unblocked by this merge
    const allEpicTasks = db.prepare(`SELECT * FROM tasks WHERE epic_id = ?`).all(task.epic_id);
    const depMap = getTaskDependencyMap(db);
    const taskById = new Map(allEpicTasks.map((t) => [t.id, t]));
    const dependents = db
      .prepare(`SELECT task_id FROM task_dependencies WHERE depends_on_task_id = ?`)
      .all(taskId)
      .map((r) => r.task_id);

    const unblockedTasks = dependents
      .map((id) => hydrateTask(taskById.get(id), depMap, taskById))
      .filter((t) => t && t.is_ready);

    const epicReadyForLead = maybePromoteEpicReady(db, task.epic_id, identity, nowIso);

    touchHeartbeat(db, identity, { status: 'online', nowIso });

    return {
      task: hydrateTask(taskById.get(taskId), depMap, taskById),
      unblocked_tasks: unblockedTasks.map((t) => ({
        id: t.id,
        title: t.title,
        assignee_role: t.assignee_role,
        auto_dispatch: t.auto_dispatch,
      })),
      epic_ready_for_lead: epicReadyForLead,
    };
  });

  return { identity, ...result };
}

/**
 * Tool 10: `task_arbitrate`
 * - `release`: Worker voluntarily releases its own IN_PROGRESS lease back to PENDING.
 * - `force_unlock`: PM or Lead forcibly unlocks a stuck task and optionally reassigns role.
 * - `escalate`: PM or assigned worker escalates a stuck task -> NEEDS_LEAD.
 * - `resolve`: Lead-only binding ruling for NEEDS_LEAD deadlock.
 * - `cancel`: Lead or PM cancels an obsolete/duplicate non-MERGED task (and promotes Epic if ready).
 */
export async function arbitrateTask({
  worktreePath,
  taskId,
  action,
  leaseToken = null,
  reason = null,
  ruling = null,
  commentBody = null,
  expectedVersion = null,
  nextStatus = 'PENDING',
  reassignRole = null,
  resetRetries = true,
  maxRetries = null,
  recordDecisionInput = null,
  executionMode,
  claimedRole,
  env = process.env,
  now,
} = {}) {
  const identity = wrapIdentity({ worktreePath, claimedRole, executionMode, env });
  const validActions = ['comment', 'release', 'force_unlock', 'escalate', 'resolve', 'cancel'];
  if (!taskId || !validActions.includes(action)) {
    throw new TeamHubError(
      'INVALID_INPUT',
      `task_arbitrate requires task_id and action (${validActions.join(' | ')}).`
    );
  }

  const nowIso = utcNow(now);
  const entry = await getProjectDbForWorktree(worktreePath, { role: identity.role, env, now: nowIso });

  if (action === 'comment') {
    assertAgySeoForeground(identity, 'task_arbitrate(comment)', entry.db);
    const text = String(commentBody || reason || '').trim();
    if (!text) {
      throw new TeamHubError('INVALID_INPUT', 'comment requires a non-empty comment_body (or reason).');
    }
    const result = runImmediateTransaction(entry.db, (db) => {
      const task = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
      if (!task) throw new TeamHubError('NOT_FOUND', `Task "${taskId}" not found.`);
      assertExpectedVersion(db, task, expectedVersion);

      const nextVer = Number(task.version || 1) + 1;
      db.prepare(`UPDATE tasks SET version = ?, updated_at = ? WHERE id = ?`).run(
        nextVer,
        nowIso,
        taskId
      );
      const ins = db
        .prepare(
          `INSERT INTO task_comments (task_id, epic_id, author_role, author_source, body, task_version, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(taskId, task.epic_id, identity.role, identity.source, text, nextVer, nowIso);

      recordEvent(db, {
        epicId: task.epic_id,
        taskId,
        actorRole: identity.role,
        actorSource: identity.source,
        eventType: 'TASK_COMMENTED',
        payload: { comment_id: ins.lastInsertRowid, task_version: nextVer, preview: text.slice(0, 120) },
        nowIso,
      });
      touchHeartbeat(db, identity, { status: 'online', nowIso });

      return {
        comment: db.prepare(`SELECT * FROM task_comments WHERE id = ?`).get(ins.lastInsertRowid),
        task: hydrateSingleTask(db, taskId),
      };
    });
    return { identity, ...result };
  }

  if (action === 'release') {
    assertWorkerRole(identity, 'task_arbitrate(release)');
    assertAgySeoForeground(identity, 'task_arbitrate(release)', entry.db);
    if (!reason) {
      throw new TeamHubError('INVALID_INPUT', 'release requires a non-empty reason.');
    }

    const released = runImmediateTransaction(entry.db, (db) => {
      const task = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
      if (!task) throw new TeamHubError('NOT_FOUND', `Task "${taskId}" not found.`);
      assertExpectedVersion(db, task, expectedVersion);
      if (task.assignee_role !== identity.role) {
        throw new TeamHubError(
          'PERMISSION_DENIED',
          `Worker "${identity.role}" cannot release task "${taskId}" assigned to "${task.assignee_role}".`
        );
      }
      if (task.status !== 'IN_PROGRESS') {
        throw new TeamHubError(
          'INVALID_STATE',
          `Cannot release task "${taskId}" in status "${task.status}". Expected IN_PROGRESS.`
        );
      }
      if (leaseToken && task.lease_token && task.lease_token !== leaseToken) {
        throw new TeamHubError('LEASE_CONFLICT', `lease_token mismatch for task "${taskId}".`);
      }

      db.prepare(
        `UPDATE tasks
         SET status = 'PENDING',
             claimed_by = NULL,
             lease_token = NULL,
             lease_expires_at = NULL,
             review_notes = CASE WHEN ? IS NOT NULL THEN COALESCE(review_notes || char(10), '') || '[RELEASED by ' || ? || '] ' || ? ELSE review_notes END,
             version = version + 1,
             updated_at = ?
         WHERE id = ?`
      ).run(String(reason).trim(), identity.role, String(reason).trim(), nowIso, taskId);

      recordEvent(db, {
        epicId: task.epic_id,
        taskId,
        actorRole: identity.role,
        actorSource: identity.source,
        eventType: 'TASK_RELEASED',
        payload: { reason: String(reason).trim() },
        nowIso,
      });
      touchHeartbeat(db, identity, { currentTaskId: null, status: 'idle', nowIso });

      return hydrateSingleTask(db, taskId);
    });

    return { identity, task: released };
  }

  if (action === 'force_unlock') {
    assertRole(identity, ['lead', 'pm'], 'task_arbitrate(force_unlock)');
    if (!reason) {
      throw new TeamHubError('INVALID_INPUT', 'force_unlock requires a non-empty reason.');
    }
    let normalizedReassign = null;
    if (reassignRole) {
      normalizedReassign = normalizeRole(reassignRole);
      if (!normalizedReassign || !isWorkerRole(normalizedReassign)) {
        throw new TeamHubError(
          'INVALID_INPUT',
          `Invalid reassign_role "${reassignRole}". Must be a valid worker role slug.`
        );
      }
    }

    const unlocked = runImmediateTransaction(entry.db, (db) => {
      const task = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
      if (!task) throw new TeamHubError('NOT_FOUND', `Task "${taskId}" not found.`);
      if (task.status === 'MERGED' || task.status === 'CANCELLED') {
        throw new TeamHubError(
          'INVALID_STATE',
          `Cannot force_unlock task "${taskId}" in terminal status "${task.status}".`
        );
      }

      const finalAssignee = normalizedReassign || task.assignee_role;
      const finalAutoDispatch = isRoleManualOnly(db, finalAssignee)
        ? 0
        : normalizedReassign
          ? 1
          : task.auto_dispatch;
      const finalRetries = resetRetries ? 0 : task.retry_count;

      db.prepare(
        `UPDATE tasks
         SET status = 'PENDING',
             assignee_role = ?,
             auto_dispatch = ?,
             retry_count = ?,
             claimed_by = NULL,
             lease_token = NULL,
             lease_expires_at = NULL,
             review_notes = COALESCE(review_notes || char(10), '') || '[FORCE_UNLOCK by ' || ? || '] ' || ?,
             version = version + 1,
             updated_at = ?
         WHERE id = ?`
      ).run(
        finalAssignee,
        finalAutoDispatch,
        finalRetries,
        identity.role,
        String(reason).trim(),
        nowIso,
        taskId
      );

      recordEvent(db, {
        epicId: task.epic_id,
        taskId,
        actorRole: identity.role,
        actorSource: identity.source,
        eventType: 'TASK_FORCE_UNLOCKED',
        payload: {
          previous_status: task.status,
          previous_assignee: task.assignee_role,
          reassign_role: finalAssignee,
          reset_retries: Boolean(resetRetries),
          reason: String(reason).trim(),
        },
        nowIso,
      });
      touchHeartbeat(db, identity, { status: 'online', nowIso });

      return hydrateSingleTask(db, taskId);
    });

    return { identity, task: unlocked };
  }

  if (action === 'escalate') {
    assertPmOrWorker(identity, 'task_arbitrate(escalate)');
    assertAgySeoForeground(identity, 'task_arbitrate(escalate)', entry.db);
    if (!reason) {
      throw new TeamHubError('INVALID_INPUT', 'escalate requires a non-empty reason.');
    }

    const escalated = runImmediateTransaction(entry.db, (db) => {
      const task = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
      if (!task) throw new TeamHubError('NOT_FOUND', `Task "${taskId}" not found.`);
      if (isWorkerRole(identity.role) && task.assignee_role !== identity.role) {
        throw new TeamHubError(
          'PERMISSION_DENIED',
          `Worker "${identity.role}" cannot escalate task "${taskId}" assigned to "${task.assignee_role}".`
        );
      }
      if (task.status === 'MERGED' || task.status === 'CANCELLED') {
        throw new TeamHubError(
          'INVALID_STATE',
          `Cannot escalate task "${taskId}" in terminal status "${task.status}".`
        );
      }

      db.prepare(
        `UPDATE tasks
         SET status = 'NEEDS_LEAD',
             escalation_reason = ?,
             claimed_by = NULL,
             lease_token = NULL,
             lease_expires_at = NULL,
             version = version + 1,
             updated_at = ?
         WHERE id = ?`
      ).run(String(reason).trim(), nowIso, taskId);

      recordEvent(db, {
        epicId: task.epic_id,
        taskId,
        actorRole: identity.role,
        actorSource: identity.source,
        eventType: 'TASK_ESCALATED',
        payload: { reason: String(reason).trim() },
        nowIso,
      });
      touchHeartbeat(db, identity, { status: 'online', nowIso });

      return hydrateSingleTask(db, taskId);
    });

    return { identity, task: escalated };
  }

  if (action === 'cancel') {
    assertRole(identity, ['lead', 'pm'], 'task_arbitrate(cancel)');
    if (!reason) {
      throw new TeamHubError('INVALID_INPUT', 'cancel requires a reason.');
    }
    const cancelled = runImmediateTransaction(entry.db, (db) => {
      const task = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
      if (!task) throw new TeamHubError('NOT_FOUND', `Task "${taskId}" not found.`);
      if (task.status === 'MERGED') {
        throw new TeamHubError('INVALID_STATE', `Cannot cancel already MERGED task "${taskId}".`);
      }

      db.prepare(
        `UPDATE tasks
         SET status = 'CANCELLED',
             lead_ruling = COALESCE(lead_ruling, ?),
             claimed_by = NULL,
             lease_token = NULL,
             lease_expires_at = NULL,
             version = version + 1,
             updated_at = ?
         WHERE id = ?`
      ).run(`[CANCELLED by ${identity.role}] ${reason}`, nowIso, taskId);

      recordEvent(db, {
        epicId: task.epic_id,
        taskId,
        actorRole: identity.role,
        actorSource: identity.source,
        eventType: 'TASK_CANCELLED',
        payload: { reason },
        nowIso,
      });
      maybePromoteEpicReady(db, task.epic_id, identity, nowIso);
      touchHeartbeat(db, identity, { status: 'online', nowIso });

      return hydrateSingleTask(db, taskId);
    });
    return { identity, task: cancelled };
  }

  // action === 'resolve' (`lead` only)
  assertRole(identity, ['lead'], 'task_arbitrate(resolve)');
  if (!ruling) {
    throw new TeamHubError('INVALID_INPUT', 'task_arbitrate(resolve) requires a binding ruling.');
  }
  if (!['PENDING', 'CHANGES_REQUESTED', 'CANCELLED'].includes(nextStatus)) {
    throw new TeamHubError(
      'INVALID_INPUT',
      `Invalid next_status "${nextStatus}". Expected PENDING | CHANGES_REQUESTED | CANCELLED.`
    );
  }

  let normalizedReassign = null;
  if (reassignRole) {
    normalizedReassign = normalizeRole(reassignRole);
    if (!normalizedReassign || !isWorkerRole(normalizedReassign)) {
      throw new TeamHubError(
        'INVALID_INPUT',
        `Invalid reassign_role "${reassignRole}". Must be a valid worker role slug.`
      );
    }
  }

  const resolved = runImmediateTransaction(entry.db, (db) => {
    const task = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
    if (!task) throw new TeamHubError('NOT_FOUND', `Task "${taskId}" not found.`);
    if (task.status !== 'NEEDS_LEAD') {
      throw new TeamHubError(
        'INVALID_STATE',
        `Task "${taskId}" is in status "${task.status}", not NEEDS_LEAD.`
      );
    }

    const finalAssignee = normalizedReassign || task.assignee_role;
    // Enforce agy_seo / manual_only hard redline on reassignment too
    const finalAutoDispatch = isRoleManualOnly(db, finalAssignee) ? 0 : task.auto_dispatch;
    const finalRetries = resetRetries ? 0 : task.retry_count;
    const finalMaxRetries =
      typeof maxRetries === 'number' && maxRetries >= 1 ? Math.floor(maxRetries) : task.max_retries;

    db.prepare(
      `UPDATE tasks
       SET status = ?,
           assignee_role = ?,
           auto_dispatch = ?,
           retry_count = ?,
           max_retries = ?,
           lead_ruling = ?,
           claimed_by = NULL,
           lease_token = NULL,
           lease_expires_at = NULL,
           version = version + 1,
           updated_at = ?
       WHERE id = ?`
    ).run(
      nextStatus,
      finalAssignee,
      finalAutoDispatch,
      finalRetries,
      finalMaxRetries,
      String(ruling).trim(),
      nowIso,
      taskId
    );

    let createdDecision = null;
    if (recordDecisionInput && recordDecisionInput.title) {
      const decId = nextSequenceId(db, 'decisions', 'DEC');
      const decType = ['ARCHITECTURE', 'VETO', 'ARBITRATION', 'CONVENTION'].includes(
        recordDecisionInput.decision_type
      )
        ? recordDecisionInput.decision_type
        : 'ARBITRATION';
      db.prepare(
        `INSERT INTO decisions (id, epic_id, title, decision_type, status, rationale, forbidden_pattern, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?)`
      ).run(
        decId,
        task.epic_id,
        String(recordDecisionInput.title).trim(),
        decType,
        String(recordDecisionInput.rationale || ruling).trim(),
        recordDecisionInput.forbidden_pattern || null,
        identity.role,
        nowIso,
        nowIso
      );
      createdDecision = db.prepare(`SELECT * FROM decisions WHERE id = ?`).get(decId);
    }

    recordEvent(db, {
      epicId: task.epic_id,
      taskId,
      actorRole: identity.role,
      actorSource: identity.source,
      eventType: 'TASK_ARBITRATED',
      payload: {
        ruling: String(ruling).trim(),
        next_status: nextStatus,
        reassign_role: finalAssignee,
        reset_retries: Boolean(resetRetries),
        decision_id: createdDecision?.id || null,
      },
      nowIso,
    });
    if (nextStatus === 'CANCELLED') {
      maybePromoteEpicReady(db, task.epic_id, identity, nowIso);
    }
    touchHeartbeat(db, identity, { status: 'online', nowIso });

    return {
      task: hydrateSingleTask(db, taskId),
      decision: createdDecision,
    };
  });

  return { identity, ...resolved };
}

/**
 * Tool 11: `notify_role` (Active handoff wake & notification to another team role).
 *
 * Records a durable `ROLE_NOTIFY_REQUESTED` event in SQLite; the running Team-Hub Orca
 * plugin worker picks it up within ~2 seconds and either delivers it straight into the
 * target role's existing Chinese Chat session (`orca orchestration send`) or opens/wakes
 * its configured Chat conversation (`orca agent launch --surface chat`).
 *
 * HARD REDLINE: `agy_seo` and any `manual_only=true` role are NEVER auto-woken in
 * autonomous/overnight mode (blocked with `AGY_SEO_AUTONOMOUS_BLOCKED` in autonomous mode;
 * surfaced as a human desktop notification in interactive mode).
 */
export async function notifyRole({
  worktreePath,
  targetRole,
  message,
  epicId = null,
  taskId = null,
  urgent = false,
  rotateSession = false,
  claimedRole,
  executionMode,
  env = process.env,
  now,
} = {}) {
  const identity = wrapIdentity({ worktreePath, claimedRole, executionMode, env });

  const rawTarget = String(targetRole || '').trim().toLowerCase();
  if (rawTarget === 'human') {
    throw new TeamHubError(
      'HUMAN_ROLE_FORBIDDEN_IN_MCP',
      'Cannot target "human" via notify_role. Escalate to "lead" (总负责人) who communicates directly with the user.'
    );
  }
  const normalizedTarget = normalizeRole(targetRole);
  if (!normalizedTarget) {
    throw new TeamHubError(
      'INVALID_INPUT',
      `Invalid target_role "${targetRole}". Must be a valid team role slug (e.g. pm, lead, frontend, backend).`
    );
  }
  const cleanMsg = String(message || '').trim();
  if (!cleanMsg) {
    throw new TeamHubError('INVALID_INPUT', 'notify_role requires a non-empty message.');
  }

  const nowIso = utcNow(now);
  const entry = await getProjectDbForWorktree(worktreePath, { role: identity.role, env, now: nowIso });
  assertAgySeoForeground(identity, 'notify_role', entry.db);

  const notification = runImmediateTransaction(entry.db, (db) => {
    const targetManual = isRoleManualOnly(db, normalizedTarget);
    if (targetManual && identity.isAutonomous) {
      throw new TeamHubError(
        'AGY_SEO_AUTONOMOUS_BLOCKED',
        `HARD REDLINE: Cannot auto-wake manual_only role "${normalizedTarget}" during autonomous/overnight execution.`,
        { target_role: normalizedTarget, execution_mode: identity.executionMode }
      );
    }

    if (epicId) {
      const epic = db.prepare(`SELECT id FROM epics WHERE id = ?`).get(epicId);
      if (!epic) throw new TeamHubError('NOT_FOUND', `Epic "${epicId}" not found.`);
    }
    let resolvedEpicId = epicId || null;
    if (taskId) {
      const task = db.prepare(`SELECT id, epic_id FROM tasks WHERE id = ?`).get(taskId);
      if (!task) throw new TeamHubError('NOT_FOUND', `Task "${taskId}" not found.`);
      if (!resolvedEpicId) resolvedEpicId = task.epic_id;
    }

    if (rotateSession === true) {
      assertCanRotateRoleSession(db, normalizedTarget, {
        taskId: taskId || null,
        requesterRole: identity.role,
      });
    }

    const members = listMemberProfilesFromDb(db);
    const targetMember = members.find((m) => m.role === normalizedTarget) || null;
    const targetLabel = targetMember?.label || getRoleMeta(normalizedTarget)?.label || normalizedTarget;
    const deliveryMode = targetManual ? 'human_desktop_notify_only' : 'orca_auto_wake';

    const eventId = recordEvent(db, {
      epicId: resolvedEpicId,
      taskId: taskId || null,
      actorRole: identity.role,
      actorSource: identity.source,
      eventType: 'ROLE_NOTIFY_REQUESTED',
      payload: {
        from_role: identity.role,
        target_role: normalizedTarget,
        target_label: targetLabel,
        message: cleanMsg,
        urgent: Boolean(urgent),
        rotate_session: Boolean(rotateSession),
        target_manual_only: targetManual,
        delivery_mode: deliveryMode,
      },
      nowIso,
    });
    touchHeartbeat(db, identity, { status: 'online', nowIso });

    return {
      event_id: eventId,
      from_role: identity.role,
      target_role: normalizedTarget,
      target_label: targetLabel,
      target_provisioned: Boolean(targetMember?.provisioned),
      target_worktree_path: targetMember?.worktree_path || null,
      target_manual_only: targetManual,
      delivery_mode: deliveryMode,
      epic_id: resolvedEpicId,
      task_id: taskId || null,
      message: cleanMsg,
      urgent: Boolean(urgent),
      rotate_session: Boolean(rotateSession),
      created_at: nowIso,
    };
  });

  return { identity, notification };
}

/**
 * Human Operator Controls (ONLY for Local Web Board & Orca Desktop Panel — NEVER exposed in MCP).
 * Executes on the exact same BEGIN IMMEDIATE state machine and writes `actor_role = "human"` audit events.
 */
function assertHumanSource(actorSource) {
  const allowed = ['web_board', 'orca_panel'];
  if (!allowed.includes(actorSource)) {
    throw new TeamHubError(
      'PERMISSION_DENIED',
      `Invalid human operator source "${actorSource}". Expected: ${allowed.join(' | ')}.`
    );
  }
}

export async function humanForceUnlockTask({
  projectId,
  taskId,
  reason = 'Manual force unlock by human operator',
  reassignRole = null,
  resetRetries = true,
  actorSource = 'web_board',
  env = process.env,
  now,
} = {}) {
  assertHumanSource(actorSource);
  if (!projectId || !taskId) {
    throw new TeamHubError('INVALID_INPUT', 'projectId and taskId are required.');
  }
  let normalizedReassign = null;
  if (reassignRole) {
    normalizedReassign = normalizeRole(reassignRole);
    if (!normalizedReassign || !isWorkerRole(normalizedReassign)) {
      throw new TeamHubError(
        'INVALID_INPUT',
        `Invalid reassign_role "${reassignRole}". Must be a valid worker role slug.`
      );
    }
  }

  const nowIso = utcNow(now);
  const entry = await getProjectDbById(projectId, { env, now: nowIso });
  if (!entry) throw new TeamHubError('NOT_FOUND', `Project "${projectId}" not found.`);

  const task = runImmediateTransaction(entry.db, (db) => {
    const existing = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
    if (!existing) throw new TeamHubError('NOT_FOUND', `Task "${taskId}" not found.`);
    if (existing.status === 'MERGED' || existing.status === 'CANCELLED') {
      throw new TeamHubError(
        'INVALID_STATE',
        `Cannot force unlock task "${taskId}" in terminal status "${existing.status}".`
      );
    }

    const finalAssignee = normalizedReassign || existing.assignee_role;
    const finalAutoDispatch = isRoleManualOnly(db, finalAssignee)
      ? 0
      : normalizedReassign
        ? 1
        : existing.auto_dispatch;
    const finalRetries = resetRetries ? 0 : existing.retry_count;
    const cleanReason = String(reason || 'Manual force unlock').trim();

    db.prepare(
      `UPDATE tasks
       SET status = 'PENDING',
           assignee_role = ?,
           auto_dispatch = ?,
           retry_count = ?,
           claimed_by = NULL,
           lease_token = NULL,
           lease_expires_at = NULL,
           review_notes = COALESCE(review_notes || char(10), '') || '[HUMAN FORCE_UNLOCK] ' || ?,
           version = version + 1,
           updated_at = ?
       WHERE id = ?`
    ).run(finalAssignee, finalAutoDispatch, finalRetries, cleanReason, nowIso, taskId);

    recordEvent(db, {
      epicId: existing.epic_id,
      taskId,
      actorRole: 'human',
      actorSource,
      eventType: 'HUMAN_TASK_FORCE_UNLOCKED',
      payload: {
        previous_status: existing.status,
        previous_assignee: existing.assignee_role,
        reassign_role: finalAssignee,
        reset_retries: Boolean(resetRetries),
        reason: cleanReason,
      },
      nowIso,
    });

    return hydrateSingleTask(db, taskId);
  });

  return { actor: 'human', actor_source: actorSource, task };
}

export async function humanArbitrateTask({
  projectId,
  taskId,
  decision,
  ruling,
  reassignRole = null,
  resetRetries = true,
  actorSource = 'web_board',
  env = process.env,
  now,
} = {}) {
  assertHumanSource(actorSource);
  if (!projectId || !taskId || !['approve_unblock', 'reject_cancel'].includes(decision)) {
    throw new TeamHubError(
      'INVALID_INPUT',
      'humanArbitrateTask requires projectId, taskId, and decision ("approve_unblock" | "reject_cancel").'
    );
  }
  const cleanRuling = String(ruling || '').trim();
  if (!cleanRuling) {
    throw new TeamHubError('INVALID_INPUT', 'A non-empty ruling/reason is required.');
  }

  let normalizedReassign = null;
  if (reassignRole) {
    normalizedReassign = normalizeRole(reassignRole);
    if (!normalizedReassign || !isWorkerRole(normalizedReassign)) {
      throw new TeamHubError(
        'INVALID_INPUT',
        `Invalid reassign_role "${reassignRole}". Must be a valid worker role slug.`
      );
    }
  }

  const nowIso = utcNow(now);
  const entry = await getProjectDbById(projectId, { env, now: nowIso });
  if (!entry) throw new TeamHubError('NOT_FOUND', `Project "${projectId}" not found.`);

  const task = runImmediateTransaction(entry.db, (db) => {
    const existing = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
    if (!existing) throw new TeamHubError('NOT_FOUND', `Task "${taskId}" not found.`);
    if (existing.status === 'MERGED') {
      throw new TeamHubError('INVALID_STATE', `Task "${taskId}" is already MERGED.`);
    }

    const nextStatus = decision === 'approve_unblock' ? 'PENDING' : 'CANCELLED';
    const finalAssignee = normalizedReassign || existing.assignee_role;
    const finalAutoDispatch = isRoleManualOnly(db, finalAssignee)
      ? 0
      : normalizedReassign
        ? 1
        : existing.auto_dispatch;
    const finalRetries = decision === 'approve_unblock' && resetRetries ? 0 : existing.retry_count;

    db.prepare(
      `UPDATE tasks
       SET status = ?,
           assignee_role = ?,
           auto_dispatch = ?,
           retry_count = ?,
           lead_ruling = ?,
           claimed_by = NULL,
           lease_token = NULL,
           lease_expires_at = NULL,
           version = version + 1,
           updated_at = ?
       WHERE id = ?`
    ).run(
      nextStatus,
      finalAssignee,
      finalAutoDispatch,
      finalRetries,
      `[HUMAN ${decision}] ${cleanRuling}`,
      nowIso,
      taskId
    );

    recordEvent(db, {
      epicId: existing.epic_id,
      taskId,
      actorRole: 'human',
      actorSource,
      eventType: decision === 'approve_unblock' ? 'HUMAN_TASK_ARBITRATED' : 'HUMAN_TASK_CANCELLED',
      payload: {
        previous_status: existing.status,
        next_status: nextStatus,
        reassign_role: finalAssignee,
        reset_retries: Boolean(resetRetries),
        ruling: cleanRuling,
      },
      nowIso,
    });

    if (nextStatus === 'CANCELLED') {
      maybePromoteEpicReady(
        db,
        existing.epic_id,
        { role: 'human', source: actorSource },
        nowIso
      );
    }

    return hydrateSingleTask(db, taskId);
  });

  return { actor: 'human', actor_source: actorSource, task };
}

export async function humanReviewEpic({
  projectId,
  epicId,
  verdict,
  note = '',
  finalCommitSha = null,
  actorSource = 'web_board',
  env = process.env,
  now,
} = {}) {
  assertHumanSource(actorSource);
  if (!projectId || !epicId || !['approve', 'reject'].includes(verdict)) {
    throw new TeamHubError(
      'INVALID_INPUT',
      'humanReviewEpic requires projectId, epicId, and verdict ("approve" | "reject").'
    );
  }
  if (finalCommitSha && !SHA_PATTERN.test(finalCommitSha)) {
    throw new TeamHubError('INVALID_INPUT', `Invalid final_commit_sha "${finalCommitSha}".`);
  }

  const nowIso = utcNow(now);
  const entry = await getProjectDbById(projectId, { env, now: nowIso });
  if (!entry) throw new TeamHubError('NOT_FOUND', `Project "${projectId}" not found.`);

  const epic = runImmediateTransaction(entry.db, (db) => {
    const existing = db.prepare(`SELECT * FROM epics WHERE id = ?`).get(epicId);
    if (!existing) throw new TeamHubError('NOT_FOUND', `Epic "${epicId}" not found.`);

    if (verdict === 'approve') {
      const unfinished = db
        .prepare(
          `SELECT id, status FROM tasks WHERE epic_id = ? AND status NOT IN ('MERGED', 'CANCELLED')`
        )
        .all(epicId);
      const totalTasks = db
        .prepare(`SELECT COUNT(*) AS cnt FROM tasks WHERE epic_id = ? AND status != 'CANCELLED'`)
        .get(epicId).cnt;
      if (totalTasks === 0) {
        throw new TeamHubError('INVALID_STATE', `尚不能通过 ${epicId}：该 Epic 下还没有已合并的工单。`);
      }
      if (unfinished.length > 0) {
        throw new TeamHubError(
          'INVALID_STATE',
          `尚不能通过 ${epicId}：还有 ${unfinished.length} 张工单未合并，请等全部工单合并完成后再终审。`,
          { unfinished }
        );
      }
    }

    const nextStatus = verdict === 'approve' ? 'APPROVED' : 'IN_PROGRESS';
    const cleanNote = String(note || '').trim();
    db.prepare(
      `UPDATE epics
       SET status = ?,
           lead_review_note = ?,
           final_commit_sha = COALESCE(?, final_commit_sha),
           updated_at = ?
       WHERE id = ?`
    ).run(
      nextStatus,
      cleanNote ? `[HUMAN ${verdict}] ${cleanNote}` : `[HUMAN ${verdict}]`,
      finalCommitSha || null,
      nowIso,
      epicId
    );

    recordEvent(db, {
      epicId,
      actorRole: 'human',
      actorSource,
      eventType: verdict === 'approve' ? 'HUMAN_EPIC_APPROVED' : 'HUMAN_EPIC_REJECTED',
      payload: { verdict, note: cleanNote || null, final_commit_sha: finalCommitSha || null },
      nowIso,
    });

    return hydrateEpic(db.prepare(`SELECT * FROM epics WHERE id = ?`).get(epicId));
  });

  return { actor: 'human', actor_source: actorSource, epic };
}

export async function humanAddTaskComment({
  projectId,
  taskId,
  body,
  expectedVersion = null,
  actorSource = 'web_board',
  env = process.env,
  now,
} = {}) {
  assertHumanSource(actorSource);
  const text = String(body || '').trim();
  if (!projectId || !taskId || !text) {
    throw new TeamHubError('INVALID_INPUT', 'projectId, taskId, and non-empty body are required.');
  }
  const nowIso = utcNow(now);
  const entry = await getProjectDbById(projectId, { env, now: nowIso });
  if (!entry) throw new TeamHubError('NOT_FOUND', `Project "${projectId}" not found.`);

  const result = runImmediateTransaction(entry.db, (db) => {
    const task = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
    if (!task) throw new TeamHubError('NOT_FOUND', `Task "${taskId}" not found.`);
    assertExpectedVersion(db, task, expectedVersion);

    const nextVer = Number(task.version || 1) + 1;
    db.prepare(`UPDATE tasks SET version = ?, updated_at = ? WHERE id = ?`).run(
      nextVer,
      nowIso,
      taskId
    );
    const ins = db
      .prepare(
        `INSERT INTO task_comments (task_id, epic_id, author_role, author_source, body, task_version, created_at)
         VALUES (?, ?, 'human', ?, ?, ?, ?)`
      )
      .run(taskId, task.epic_id, actorSource, text, nextVer, nowIso);

    recordEvent(db, {
      epicId: task.epic_id,
      taskId,
      actorRole: 'human',
      actorSource,
      eventType: 'HUMAN_TASK_COMMENTED',
      payload: { comment_id: ins.lastInsertRowid, task_version: nextVer, preview: text.slice(0, 120) },
      nowIso,
    });
    return {
      comment: db.prepare(`SELECT * FROM task_comments WHERE id = ?`).get(ins.lastInsertRowid),
      task: hydrateSingleTask(db, taskId),
    };
  });

  return { actor: 'human', actor_source: actorSource, ...result };
}

function clipText(val, maxChars) {
  if (val === null || val === undefined) return '';
  const s = String(val);
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * Compacts a full `getProjectBoardById()` snapshot for Orca's 1 MiB Plugin IPC response cap.
 * Preserves 100% of fields needed by `panel.html` (counts, active Epic progress, all active tasks,
 * enriched members, decisions) while stripping unused heavy fields (`roles` duplicate, `events`,
 * full historical `arch_spec`/`description`/`review_notes`) and enforcing a strict byte ceiling.
 */
export function compactBoardForPanelIpc(board, { maxBytes = 700 * 1024 } = {}) {
  if (!board || typeof board !== 'object') return board;

  const rawEpics = Array.isArray(board.epics) ? board.epics : [];
  const activeEpicId = rawEpics[0]?.id || null;
  const epics = rawEpics.slice(0, 20).map((e) => ({
    id: e.id,
    title: clipText(e.title, 180),
    status: e.status,
    integration_branch: e.integration_branch || '',
    base_branch: e.base_branch || '',
    updated_at: e.updated_at || e.created_at || null,
  }));

  const rawTasks = Array.isArray(board.tasks) ? board.tasks : [];
  const isTerminal = (st) => st === 'MERGED' || st === 'CANCELLED';
  const priorityTasks = [];
  const historicalTerminal = [];
  for (const t of rawTasks) {
    if (!isTerminal(t.status) || (activeEpicId && t.epic_id === activeEpicId)) {
      priorityTasks.push(t);
    } else {
      historicalTerminal.push(t);
    }
  }

  const projectTask = (t, { commentLimit = 4, commentChars = 400, escChars = 300 } = {}) => ({
    id: t.id,
    epic_id: t.epic_id,
    title: clipText(t.title, 180),
    status: t.status,
    priority: t.priority,
    version: t.version || 1,
    assignee_role: t.assignee_role,
    manual_only: Boolean(t.manual_only),
    requires_screenshot: Boolean(t.requires_screenshot),
    blocked_by: Array.isArray(t.blocked_by) ? t.blocked_by : [],
    cross_review_verdict: t.cross_review_verdict || null,
    escalation_reason: t.escalation_reason ? clipText(t.escalation_reason, escChars) : null,
    comments: Array.isArray(t.comments)
      ? t.comments.slice(-commentLimit).map((cm) => ({
          author_role: cm.author_role,
          task_version: cm.task_version,
          body: clipText(cm.body, commentChars),
          created_at: cm.created_at || null,
        }))
      : [],
  });

  const rawDecisions = Array.isArray(board.decisions) ? board.decisions : [];
  const projectDecisions = (limit, rationaleChars, patChars) =>
    rawDecisions.slice(0, limit).map((d) => ({
      id: d.id,
      decision_type: d.decision_type,
      title: clipText(d.title, 180),
      rationale: clipText(d.rationale, rationaleChars),
      forbidden_pattern: d.forbidden_pattern ? clipText(d.forbidden_pattern, patChars) : null,
      status: d.status,
      created_at: d.created_at || null,
    }));

  const compact = {
    project: board.project,
    utc_now: board.utc_now,
    template_id: board.template_id,
    templates: board.templates,
    dep_sync_config: board.dep_sync_config,
    counts: board.counts,
    pending_human_decisions: Array.isArray(board.pending_human_decisions)
      ? board.pending_human_decisions.slice(0, 20)
      : [],
    members: Array.isArray(board.members) ? board.members : [],
    epics,
    tasks: [
      ...priorityTasks.map((t) => projectTask(t)),
      ...historicalTerminal.slice(0, 60).map((t) => projectTask(t, { commentLimit: 2, commentChars: 240 })),
    ],
    decisions: projectDecisions(60, 600, 300),
    ipc_compacted: true,
    total_tasks_in_db: rawTasks.length,
    total_epics_in_db: rawEpics.length,
  };

  const byteLen = (obj) => Buffer.byteLength(JSON.stringify(obj), 'utf8');
  if (byteLen(compact) <= maxBytes) return compact;

  // Stage 2: drop historical terminal tasks outside the active Epic & tighten comments/decisions
  compact.tasks = priorityTasks.map((t) =>
    projectTask(t, { commentLimit: 2, commentChars: 200, escChars: 200 })
  );
  compact.decisions = projectDecisions(25, 240, 160);
  if (byteLen(compact) <= maxBytes) return compact;

  // Stage 3: drop optional templates & trim comments further if still oversized
  compact.templates = [];
  compact.tasks = priorityTasks.map((t) =>
    projectTask(t, { commentLimit: 1, commentChars: 120, escChars: 160 })
  );
  compact.decisions = projectDecisions(12, 160, 120);
  return compact;
}

/**
 * Compacts `getTeamStatus()` output for MCP callers (`lead`, `pm`, `workers`, and Web/SSE clients)
 * so calling `team_status` on mature projects with dozens of closed Epics/tasks returns a crisp
 * ~10–25 KB snapshot instead of 1M+ characters of historical merged task logs.
 *
 * Preserves 100% of active work:
 * - Active Epics (`OPEN`/`IN_PROGRESS`/`READY_FOR_LEAD`/`REJECTED`) or explicitly requested `epic_id`
 * - Active tasks & all tasks of active Epics (plus full UNTRUNCATED `my_active_tasks` for worker recovery)
 * - Active `vetoes`, `escalations`, `queues`, `pending_human_decisions`, `shared_deps`, `my_member_notes`
 * - Slim 1-line summaries for closed Epics & recent merged tasks (pass `include_history: true` or `epic_id` for full history)
 */
export function compactTeamStatusForMcp(
  status,
  { epicId = null, includeHistory = false, maxChars = 15_500 } = {}
) {
  if (!status || typeof status !== 'object') return status;
  if (includeHistory) return status;

  const isClosedEpic = (e) => e.status === 'APPROVED' || e.status === 'ARCHIVED';
  const isTerminalTask = (t) => t.status === 'MERGED' || t.status === 'CANCELLED';

  const rawEpics = Array.isArray(status.epics) ? status.epics : [];
  const activeEpicIds = new Set(
    rawEpics.filter((e) => !isClosedEpic(e) || (epicId && e.id === epicId)).map((e) => e.id)
  );
  // If all epics are closed and no epicId requested, keep newest 1 epic as brief context
  if (activeEpicIds.size === 0 && rawEpics.length > 0 && !epicId) {
    activeEpicIds.add(rawEpics[0].id);
  }

  const activeEpics = [];
  const closedEpics = [];
  for (const e of rawEpics) {
    if (activeEpicIds.has(e.id)) {
      const compactEpic = {
        id: e.id,
        title: clipText(e.title, 140),
        status: e.status,
        base_branch: e.base_branch,
        integration_branch: e.integration_branch,
        goal: epicId ? e.goal : clipText(e.goal, 320),
        arch_spec: epicId ? e.arch_spec : clipText(e.arch_spec, 650),
        acceptance_criteria: epicId ? e.acceptance_criteria : clipText(e.acceptance_criteria, 320),
        updated_at: e.updated_at || e.created_at || null,
      };
      if (e.final_commit_sha) compactEpic.final_commit_sha = e.final_commit_sha;
      activeEpics.push(compactEpic);
    } else {
      const closedSummary = {
        id: e.id,
        title: clipText(e.title, 90),
        status: e.status,
      };
      if (e.final_commit_sha) closedSummary.sha = String(e.final_commit_sha).slice(0, 10);
      closedEpics.push(closedSummary);
    }
  }

  const rawTasks = Array.isArray(status.tasks) ? status.tasks : [];
  const focusedTasks = [];
  const closedTasks = [];
  for (const t of rawTasks) {
    const keepFull =
      !isTerminalTask(t) ||
      activeEpicIds.has(t.epic_id) ||
      (epicId && t.epic_id === epicId);
    if (keepFull) {
      const compactTask = {
        id: t.id,
        epic_id: t.epic_id,
        title: clipText(t.title, 140),
        status: t.status,
        assignee_role: t.assignee_role,
        priority: t.priority,
        version: t.version || 1,
        is_ready: Boolean(t.is_ready),
        updated_at: t.updated_at || null,
      };
      if (Array.isArray(t.depends_on) && t.depends_on.length > 0) compactTask.depends_on = t.depends_on;
      if (Array.isArray(t.blocked_by) && t.blocked_by.length > 0) compactTask.blocked_by = t.blocked_by;
      if (t.manual_only) compactTask.manual_only = true;
      if (t.requires_screenshot) compactTask.requires_screenshot = true;
      if (t.branch_name) compactTask.branch_name = t.branch_name;
      if (t.commit_sha) compactTask.commit_sha = t.commit_sha;
      if (t.merge_commit_sha) compactTask.merge_commit_sha = t.merge_commit_sha;
      if (t.lease_token) compactTask.lease_token = t.lease_token;
      if (t.lease_expires_at) compactTask.lease_expires_at = t.lease_expires_at;
      if (t.retry_count) {
        compactTask.retry_count = t.retry_count;
        compactTask.max_retries = t.max_retries || 3;
      }
      if (t.cross_review_verdict) compactTask.cross_review_verdict = t.cross_review_verdict;
      if (t.escalation_reason) compactTask.escalation_reason = clipText(t.escalation_reason, 280);
      if (Array.isArray(t.file_scope) && t.file_scope.length > 0) {
        compactTask.file_scope = t.file_scope.slice(0, 6);
      }
      if (t.description) {
        compactTask.description = epicId ? clipText(t.description, 1200) : clipText(t.description, 200);
      }
      if (t.submission_summary) compactTask.submission_summary = clipText(t.submission_summary, 180);
      if (t.review_notes) compactTask.review_notes = clipText(t.review_notes, 200);
      if (t.cross_review_notes) compactTask.cross_review_notes = clipText(t.cross_review_notes, 180);
      if (Array.isArray(t.comments) && t.comments.length > 0) {
        compactTask.comments = t.comments.slice(-2).map((cm) => ({
          author_role: cm.author_role,
          v: cm.task_version,
          body: clipText(cm.body, 150),
          at: cm.created_at || null,
        }));
      }
      focusedTasks.push(compactTask);
    } else {
      closedTasks.push(t);
    }
  }

  const rawMembers = Array.isArray(status.members) ? status.members : [];
  const members = rawMembers.map((m) => {
    const out = {
      role: m.role,
      label: m.label,
      agent: m.preferred_agent,
    };
    if (m.preferred_model) out.model = m.preferred_model;
    if (m.manual_only) out.manual_only = true;
    if (Number(m.pending_delivery_count || 0) > 0) out.pending = Number(m.pending_delivery_count);
    if (m.heartbeat) {
      out.hb = {
        status: m.heartbeat.status,
        ...(m.heartbeat.current_task_id ? { task: m.heartbeat.current_task_id } : {}),
        at: m.heartbeat.last_seen_at || null,
      };
    }
    return out;
  });

  const rawDecisions = Array.isArray(status.decisions) ? status.decisions : [];
  const vetoes = rawDecisions
    .filter((d) => d.decision_type === 'VETO')
    .map((d) => ({
      id: d.id,
      ...(d.epic_id ? { epic_id: d.epic_id } : {}),
      title: clipText(d.title, 120),
      rationale: clipText(d.rationale, 240),
      ...(d.forbidden_pattern ? { forbidden_pattern: clipText(d.forbidden_pattern, 120) } : {}),
    }));
  // Exclude VETO rows from `decisions` to avoid duplicating them (already listed in `vetoes`)
  const nonVetoDecisions = rawDecisions.filter((d) => d.decision_type !== 'VETO');
  const decisions = nonVetoDecisions.slice(0, 6).map((d) => ({
    id: d.id,
    ...(d.epic_id ? { epic_id: d.epic_id } : {}),
    type: d.decision_type,
    title: clipText(d.title, 120),
    rationale: clipText(d.rationale, 160),
  }));

  const rawEvents = Array.isArray(status.events) ? status.events : [];
  const events = rawEvents.slice(0, 6).map((ev) => ({
    id: ev.id,
    ...(ev.epic_id ? { epic_id: ev.epic_id } : {}),
    ...(ev.task_id ? { task_id: ev.task_id } : {}),
    role: ev.actor_role,
    type: ev.event_type,
    at: ev.created_at,
    preview: clipText(
      typeof ev.payload_json === 'string' ? ev.payload_json : JSON.stringify(ev.payload || {}),
      110
    ),
  }));

  const recentClosedTasks = closedTasks
    .slice()
    .sort((a, b) => Date.parse(b.updated_at || 0) - Date.parse(a.updated_at || 0))
    .slice(0, 3)
    .map((t) => ({
      id: t.id,
      epic_id: t.epic_id,
      title: clipText(t.title, 80),
      status: t.status,
      role: t.assignee_role,
    }));

  const sharedDepsSummary =
    status.shared_deps && typeof status.shared_deps === 'object'
      ? {
          mode: status.shared_deps.mode || 'symlink',
          active_links_count: Array.isArray(status.shared_deps.active_links)
            ? status.shared_deps.active_links.length
            : 0,
        }
      : null;

  const result = {
    identity: status.identity,
    project: status.project,
    utc_now: status.utc_now,
    ...(sharedDepsSummary ? { shared_deps: sharedDepsSummary } : {}),
    counts: status.counts,
    epics: [...activeEpics, ...closedEpics.slice(0, 3)],
    tasks: focusedTasks,
    my_active_tasks: status.my_active_tasks || [],
    ...(status.my_member_notes ? { my_member_notes: clipText(status.my_member_notes, 400) } : {}),
    members,
    queues: status.queues,
    escalations: Array.isArray(status.escalations)
      ? status.escalations.map((t) => ({
          id: t.id,
          epic_id: t.epic_id,
          title: clipText(t.title, 140),
          assignee_role: t.assignee_role,
          escalation_reason: clipText(t.escalation_reason, 280),
          version: t.version || 1,
        }))
      : [],
    vetoes,
    decisions,
    pending_human_decisions: Array.isArray(status.pending_human_decisions)
      ? status.pending_human_decisions.slice(0, 6)
      : [],
    reclaimed_leases: status.reclaimed_leases || [],
    events,
    history_summary: {
      compact_mode: true,
      active_epics: activeEpics.length,
      closed_epics_total: closedEpics.length,
      closed_tasks_omitted: closedTasks.length,
      decisions_total: rawDecisions.length,
      recent_closed_tasks: recentClosedTasks,
      hint: 'Pass epic_id or include_history=true for full details; decision_record(action="list") for all decisions.',
    },
  };

  // Multi-stage hard ceiling guard so default MCP team_status stays comfortably under maxChars (~15.5K)
  if (!epicId && JSON.stringify(result).length > maxChars) {
    result.events = result.events.slice(0, 4);
    result.epics = [...activeEpics.map((e) => ({
      ...e,
      goal: clipText(e.goal, 180),
      arch_spec: clipText(e.arch_spec, 300),
      acceptance_criteria: clipText(e.acceptance_criteria, 180),
    })), ...closedEpics.slice(0, 2)];
    result.decisions = result.decisions.slice(0, 4);
    result.tasks = result.tasks.map((t) => ({
      ...t,
      ...(t.description ? { description: clipText(t.description, 120) } : {}),
      ...(t.review_notes ? { review_notes: clipText(t.review_notes, 120) } : {}),
      ...(t.cross_review_notes ? { cross_review_notes: clipText(t.cross_review_notes, 120) } : {}),
      ...(t.submission_summary ? { submission_summary: clipText(t.submission_summary, 120) } : {}),
      ...(t.comments ? { comments: t.comments.slice(-1).map((cm) => ({ ...cm, body: clipText(cm.body, 100) })) } : {}),
    }));
  }

  if (!epicId && JSON.stringify(result).length > maxChars) {
    result.events = result.events.slice(0, 2);
    result.decisions = result.decisions.slice(0, 2);
    result.history_summary.recent_closed_tasks = [];
    result.epics = result.epics.map((e) => ({
      id: e.id,
      title: clipText(e.title, 100),
      status: e.status,
      ...(e.integration_branch ? { integration_branch: e.integration_branch } : {}),
      ...(e.goal ? { goal: clipText(e.goal, 120) } : {}),
    }));
  }

  return result;
}

export {
  ROLES,
  WORKER_ROLES,
  AUTONOMOUS_WORKER_ROLES,
  MANUAL_ONLY_ROLES,
  GOVERNANCE_ROLES,
  ROLE_META,
};
