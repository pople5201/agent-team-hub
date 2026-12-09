import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EFFORT_LEVELS, FALLBACK_MODELS_BY_AGENT, listTemplates } from './templates.js';

const __catalogFilename = fileURLToPath(import.meta.url);
const __catalogDir = path.dirname(__catalogFilename);
const PACKAGE_SRC_ROOT = path.resolve(__catalogDir, '..');

/**
 * Runtime Agent / Model / Effort Discovery & Orca Native Chat Launcher.
 *
 * - Discovers installed agents from `orca agent installed --json`.
 * - Discovers live Antigravity models from `agy models` (handling tab-separated output & `~/.local/bin/agy`).
 * - Provides non-blocking `getCatalogSnapshot()` so UI panels render in <20ms while live discovery warms in background.
 * - Builds Orca CLI launch commands defaulting to native Chat mode (`--surface chat`),
 *   honoring user-selected Agent, concrete Model ID, and Reasoning Effort.
 * - ZERO `console.log` calls (Stdio zero-pollution rule).
 */

const ORCA_CANDIDATE_BINS = [
  '/Applications/Orca.app/Contents/Resources/bin/orca',
  '/usr/local/bin/orca',
  '/opt/homebrew/bin/orca',
  'orca',
];

const FALLBACK_AGENTS = [
  { id: 'antigravity', name: 'Antigravity', installed: true },
  { id: 'claude', name: 'Claude Code', installed: true },
  { id: 'codex', name: 'Codex', installed: true },
  { id: 'grok', name: 'Grok', installed: true },
];

const EFFORT_SUFFIX_RE = /-(?:low|medium|high|xhigh|max)$/i;
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[a-zA-Z]|\r/g;
const CACHE_TTL_MS = 5 * 60_000;

let cachedCatalog = null;
let cachedAtMs = 0;
let inFlightDiscovery = null;

export function findOrcaBin() {
  for (const candidate of ORCA_CANDIDATE_BINS) {
    if (candidate === 'orca') return 'orca';
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore
    }
  }
  return 'orca';
}

function findAgyCandidates() {
  const home = os.homedir();
  return [
    path.join(home, '.gemini', 'antigravity-cli', 'bin', 'agy'),
    path.join(home, '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
    'agy',
  ];
}

export function findAgyBin() {
  for (const candidate of findAgyCandidates()) {
    if (candidate === 'agy') return 'agy';
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore
    }
  }
  return 'agy';
}

function execFileAsync(bin, args, { timeout = 8000, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { timeout, maxBuffer: 2 * 1024 * 1024, env },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    );
  });
}

export function parseAgyModelsOutput(rawText) {
  const cleaned = String(rawText || '').replace(ANSI_ESCAPE_RE, '');
  const lines = cleaned.split('\n');
  const models = [];
  const seen = new Set();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (
      !line ||
      line.startsWith('Fetching') ||
      line.startsWith('Available') ||
      line.startsWith('Usage') ||
      line.startsWith('─')
    ) {
      continue;
    }
    const m = line.match(/^([a-zA-Z0-9][a-zA-Z0-9._:/-]{2,80})(?:(?:\t+|\s{2,})(.+))?$/);
    if (!m) continue;
    const id = m[1].trim();
    if (seen.has(id) || id.includes('://')) continue;
    seen.add(id);
    const desc = m[2] ? m[2].trim() : '';
    const label = desc ? `${desc} · ${id}` : id;
    models.push({ id, label });
  }
  return models;
}

async function discoverInstalledAgents(env = process.env) {
  const orcaBin = findOrcaBin();
  try {
    const { stdout } = await execFileAsync(orcaBin, ['agent', 'installed', '--json'], {
      timeout: 5000,
      env,
    });
    const parsed = JSON.parse(stdout.trim());
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.result?.agents)
        ? parsed.result.agents
        : Array.isArray(parsed?.agents)
          ? parsed.agents
          : [];
    const normalized = list
      .map((item) => {
        if (typeof item === 'string') {
          return { id: item, name: item, installed: true };
        }
        if (item && typeof item === 'object' && (item.id || item.name)) {
          const id = String(item.id || item.name).trim();
          return {
            id,
            name: String(item.displayName || item.label || item.name || id),
            installed: item.installed !== false,
            isDefault: Boolean(item.isDefault || item.default),
          };
        }
        return null;
      })
      .filter(Boolean);

    if (normalized.length > 0) return normalized;
  } catch {
    // Fall back to curated list if Orca CLI is unreachable
  }
  return FALLBACK_AGENTS;
}

async function discoverAgyModels(env = process.env) {
  for (const bin of findAgyCandidates()) {
    if (bin !== 'agy' && !fs.existsSync(bin)) continue;
    try {
      const { stdout } = await execFileAsync(bin, ['models'], { timeout: 8000, env });
      const parsed = parseAgyModelsOutput(stdout);
      if (parsed.length > 0) return parsed;
    } catch {
      // try next candidate
    }
  }
  return FALLBACK_MODELS_BY_AGENT.antigravity;
}

export function getCatalogSnapshot() {
  if (cachedCatalog) return cachedCatalog;
  return {
    agents: FALLBACK_AGENTS,
    models_by_agent: { ...FALLBACK_MODELS_BY_AGENT },
    effort_levels: EFFORT_LEVELS,
    templates: listTemplates(),
    cached_at: null,
    warming: true,
  };
}

export async function discoverRuntimeCatalog({ forceRefresh = false, env = process.env } = {}) {
  const nowMs = Date.now();
  if (!forceRefresh && cachedCatalog && nowMs - cachedAtMs < CACHE_TTL_MS) {
    return cachedCatalog;
  }
  if (!forceRefresh && inFlightDiscovery) {
    return inFlightDiscovery;
  }

  inFlightDiscovery = (async () => {
    const [agents, agyModels] = await Promise.all([
      discoverInstalledAgents(env),
      discoverAgyModels(env),
    ]);

    const modelsByAgent = {
      ...FALLBACK_MODELS_BY_AGENT,
      antigravity: agyModels,
    };

    for (const a of agents) {
      if (!modelsByAgent[a.id]) {
        modelsByAgent[a.id] = [];
      }
    }

    cachedCatalog = {
      agents,
      models_by_agent: modelsByAgent,
      effort_levels: EFFORT_LEVELS,
      templates: listTemplates(),
      cached_at: new Date().toISOString(),
      warming: false,
    };
    cachedAtMs = Date.now();
    return cachedCatalog;
  })().finally(() => {
    inFlightDiscovery = null;
  });

  return inFlightDiscovery;
}

/**
 * Builds `orca agent launch` arguments honoring:
 * - Default `--surface chat` (对话模式, NOT CLI terminal unless user selects `terminal`)
 * - Concrete `--model` when configured
 * - `--effort` ONLY when `--model` is non-empty AND not already baked into an Antigravity model ID suffix
 */
export function buildOrcaLaunchArgs({
  agent = 'antigravity',
  worktreePath,
  surface = 'chat',
  model = '',
  effort = '',
  prompt = '',
  focus = true,
} = {}) {
  const cleanSurface = surface === 'terminal' ? 'terminal' : 'chat';
  const cleanAgent = String(agent || 'antigravity').trim() || 'antigravity';
  const cleanModel = String(model || '').trim();
  const cleanEffort = String(effort || '').trim().toLowerCase();

  const args = [
    'agent',
    'launch',
    '--agent',
    cleanAgent,
    '--worktree',
    `path:${worktreePath}`,
    '--surface',
    cleanSurface,
  ];

  if (cleanModel) {
    args.push('--model', cleanModel);
    const agyHasBakedEffort =
      cleanAgent === 'antigravity' && EFFORT_SUFFIX_RE.test(cleanModel);
    if (cleanEffort && !agyHasBakedEffort) {
      args.push('--effort', cleanEffort);
    }
  }

  if (prompt && String(prompt).trim()) {
    args.push('--prompt', String(prompt));
  }
  if (focus) {
    args.push('--focus');
  }
  args.push('--json');
  return args;
}

export function extractChatSessionId(receipt) {
  if (!receipt || typeof receipt !== 'object') return null;
  const outcome =
    receipt?.result?.outcome ||
    receipt?.result?.launch?.outcome ||
    receipt?.launch?.outcome ||
    receipt?.outcome ||
    null;

  if (outcome && outcome.kind === 'terminal') return null;

  // Prefer explicit UUID `sessionId` BEFORE `handle` (Orca returns handle="structured-agent-session-<uuid>")
  const candidates = [
    outcome?.sessionId,
    receipt?.result?.chatSessionId,
    receipt?.result?.sessionId,
    receipt?.result?.launch?.chatSessionId,
    receipt?.chatSessionId,
    receipt?.sessionId,
    outcome?.handle,
  ];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('orca_session_id:')) {
      return trimmed.slice('orca_session_id:'.length).trim() || null;
    }
    if (trimmed.startsWith('structured-agent-session-')) {
      return trimmed.slice('structured-agent-session-'.length).trim() || null;
    }
    if (!outcome || outcome.kind === 'structured' || outcome.kind === 'chat') {
      return trimmed;
    }
  }
  return null;
}

export async function closeIdleDefaultTerminals({ worktreePath, env = process.env } = {}) {
  if (!worktreePath) return 0;
  const orcaBin = findOrcaBin();
  try {
    const { stdout } = await execFileAsync(
      orcaBin,
      ['terminal', 'list', '--worktree', `path:${worktreePath}`, '--json'],
      { timeout: 6000, env }
    );
    const parsed = JSON.parse(stdout.trim());
    const terms = Array.isArray(parsed?.result?.terminals) ? parsed.result.terminals : [];
    let closed = 0;
    for (const t of terms) {
      if (!t?.handle) continue;
      // Only close untouched default shell tabs ("Terminal 1") so we never kill user-started processes
      if (t.title === 'Terminal 1' || t.title === 'zsh' || t.title === 'bash') {
        try {
          await execFileAsync(
            orcaBin,
            ['terminal', 'close', '--terminal', t.handle, '--tab', '--json'],
            { timeout: 6000, env }
          );
          closed += 1;
        } catch {
          // ignore close race
        }
      }
    }
    return closed;
  } catch {
    return 0;
  }
}

export async function renameOrcaChat({ sessionId, name, env = process.env } = {}) {
  const cleanId = String(sessionId || '').trim();
  const cleanName = String(name || '').trim();
  if (!cleanId || !cleanName) return false;
  const orcaBin = findOrcaBin();
  try {
    await execFileAsync(
      orcaBin,
      ['chat', 'rename', '--session', cleanId, '--name', cleanName, '--json'],
      { timeout: 6000, env }
    );
    return true;
  } catch {
    return false;
  }
}

export async function setOrcaWorktreeDisplayName({ worktreePath, displayName, env = process.env } = {}) {
  const cleanName = String(displayName || '').trim();
  if (!worktreePath || !cleanName) return false;
  const orcaBin = findOrcaBin();
  try {
    await execFileAsync(
      orcaBin,
      ['worktree', 'set', '--worktree', `path:${worktreePath}`, '--display-name', cleanName, '--json'],
      { timeout: 6000, env }
    );
    return true;
  } catch {
    return false;
  }
}

async function runOrcaWorktreeCommand(args, env) {
  const bin = env.ORCA_CLI_COMMAND || findOrcaBin();
  const { stdout } = await execFileAsync(bin, ['worktree', ...args, '--environment', 'local', '--json'], {
    timeout: 8000,
    env,
  }).catch((err) => {
    let response;
    if (err.stdout) {
      try {
        response = JSON.parse(err.stdout);
      } catch { /* Some process errors have no JSON response. */ }
    }
    if (response?.error?.message) throw new Error(response.error.message, { cause: err });
    throw err;
  });
  const response = JSON.parse(stdout);
  if (response?.ok !== true) {
    throw new Error(response?.error?.message || 'Orca 工作区命令未返回成功状态。');
  }
  return response.result;
}

export async function listOrcaProjectWorktrees({ repoPath, env = process.env }) {
  const result = await runOrcaWorktreeCommand(['list', '--repo', `path:${repoPath}`, '--limit', '10000'], env);
  if (!Array.isArray(result?.worktrees) || result.truncated) {
    throw new Error('Orca 未返回完整的项目工作区清单。');
  }
  return result.worktrees;
}

function worktreeSelector(worktree) {
  return worktree.identity?.key ? `identity:${worktree.identity.key}` : `id:${worktree.id}`;
}

export async function setOrcaWorktreeParent({ worktree, parent, env = process.env }) {
  const args = ['set', '--worktree', worktreeSelector(worktree)];
  args.push(...(parent ? ['--parent-worktree', worktreeSelector(parent)] : ['--no-parent']));
  const result = await runOrcaWorktreeCommand(args, env);
  const updated = result?.worktree;
  if (updated?.id !== worktree.id || updated.parentWorktreeId !== (parent?.id ?? null)) {
    throw new Error('Orca 未确认工作区的目标层级。');
  }
}

export function buildCleanOrchestrationEnv(env = process.env) {
  const next = { ...(env || {}) };
  // Strip active chat/terminal caller identity so Orca CLI accepts explicit `--from team_hub`
  // from both plugin workers (no caller env) and agent subprocesses (avoids `consumer_fenced`).
  delete next.ORCA_AGENT_SESSION_ID;
  delete next.ORCA_AGENT_SESSION_SPAWN_TOKEN;
  delete next.ORCA_TERMINAL_HANDLE;
  delete next.ORCA_STRUCTURED_SESSION;
  delete next.ORCA_SESSION_ID;
  return next;
}

export async function listLiveOrcaAgentsViaCli({ env = process.env } = {}) {
  const orcaBin = findOrcaBin();
  try {
    const { stdout } = await execFileAsync(orcaBin, ['agent', 'list', '--json'], {
      timeout: 8000,
      env: buildCleanOrchestrationEnv(env),
    });
    const parsed = JSON.parse(stdout.trim());
    return Array.isArray(parsed?.result?.agents) ? parsed.result.agents : [];
  } catch {
    return [];
  }
}

/**
 * Reads recent conversation turns from ANY Orca session (open OR closed!) via `orca agent read`.
 * Strictly read-only: never wakes or restarts the agent.
 */
export async function readOrcaSessionHistoryViaCli({
  sessionId,
  limit = 10,
  env = process.env,
} = {}) {
  const cleanId = String(sessionId || '').trim();
  if (!cleanId) return { ok: false, entries: [], reason: 'missing_session_id' };
  const boundedLimit = Math.max(1, Math.min(50, Math.floor(Number(limit) || 10)));
  const orcaBin = findOrcaBin();
  try {
    const { stdout } = await execFileAsync(
      orcaBin,
      ['agent', 'read', '--id', cleanId, '--limit', String(boundedLimit), '--json'],
      {
        timeout: 10_000,
        env: buildCleanOrchestrationEnv(env),
      }
    );
    const parsed = JSON.parse(stdout.trim());
    const rawEntries = Array.isArray(parsed?.result?.entries) ? parsed.result.entries : [];
    const entries = rawEntries
      .filter((e) => e && (e.text || e.content))
      .map((e) => ({
        kind: e.kind || 'message',
        role: e.role || 'assistant',
        text: String(e.text || e.content || '').slice(0, 2000),
      }));
    return {
      ok: parsed?.ok !== false,
      session_id: cleanId,
      agent: parsed?.result?.agent || null,
      entries,
    };
  } catch (err) {
    return {
      ok: false,
      session_id: cleanId,
      entries: [],
      reason: err?.message || 'agent_read_failed',
    };
  }
}

/**
 * Permanently deletes a CLOSED Antigravity conversation from local disk via official `agy conversations clean --yes <id>`.
 * Safety guards: strictly validates UUID-like conversation ID; caller must verify tab is closed & not primary.
 */
export async function deleteAntigravityConversationViaCli({
  conversationId,
  env = process.env,
} = {}) {
  const cleanId = String(conversationId || '').trim();
  if (!/^[a-f0-9-]{8,64}$/i.test(cleanId)) {
    throw new Error(`Invalid Antigravity conversation ID "${conversationId}".`);
  }
  const agyBin = findAgyBin();
  if (!agyBin) {
    throw new Error('未找到 agy CLI，无法执行永久清理。');
  }
  const { stdout, stderr } = await execFileAsync(
    agyBin,
    ['conversations', 'clean', '--yes', cleanId],
    {
      timeout: 15_000,
      env: buildCleanOrchestrationEnv(env),
    }
  );
  return {
    deleted: true,
    conversation_id: cleanId,
    output: `${stdout || ''}\n${stderr || ''}`.trim().slice(0, 500),
  };
}

export async function sendMessageToOrcaChat({
  sessionId,
  from = 'team_hub',
  subject = 'Team-Hub 任务交接通知',
  body,
  type = 'handoff',
  env = process.env,
} = {}) {
  const cleanId = String(sessionId || '').trim();
  const cleanBody = String(body || '').trim();
  if (!cleanId || !cleanBody) {
    return {
      delivered: false,
      unreachable: true,
      errorCode: 'missing_session_or_body',
      reason: 'missing_session_or_body',
    };
  }
  const orcaBin = findOrcaBin();
  const args = [
    'orchestration',
    'send',
    '--from',
    String(from || 'team_hub'),
    '--to',
    `orca_session_id:${cleanId}`,
    '--type',
    type,
    '--subject',
    String(subject || 'Team-Hub Handoff').slice(0, 120),
    '--body',
    cleanBody,
    '--json',
  ];
  try {
    const { stdout } = await execFileAsync(orcaBin, args, {
      timeout: 12_000,
      env: buildCleanOrchestrationEnv(env),
    });
    let receipt = null;
    try {
      receipt = JSON.parse(stdout.trim());
    } catch {
      receipt = { raw: stdout.trim() };
    }
    if (receipt && receipt.ok === false) {
      const code = receipt?.error?.code || 'orchestration_send_rejected';
      const message = receipt?.error?.message || code;
      const unreachable = /unknown|not_found|closed|gone|missing|no_such/i.test(
        `${code} ${message}`
      );
      return {
        delivered: false,
        unreachable,
        errorCode: code,
        reason: message,
        receipt,
      };
    }
    return {
      delivered: true,
      unreachable: false,
      via: 'orchestration_send',
      sessionId: cleanId,
      receipt,
    };
  } catch (err) {
    const rawOut = `${err?.stdout || ''}\n${err?.stderr || ''}`.trim();
    let parsedErr = null;
    for (const line of rawOut.split('\n')) {
      const t = line.trim();
      if (t.startsWith('{') && t.endsWith('}')) {
        try {
          parsedErr = JSON.parse(t);
          break;
        } catch {
          // ignore
        }
      }
    }
    const code = parsedErr?.error?.code || err?.code || 'orchestration_send_failed';
    const message = parsedErr?.error?.message || err?.message || 'orchestration_send_failed';
    const unreachable = /session_caller_unknown|not_found|no orca agent session|closed|gone|missing/i.test(
      `${code} ${message}`
    );
    return {
      delivered: false,
      unreachable,
      errorCode: code,
      reason: message,
      receipt: parsedErr,
    };
  }
}

function readMcpEntryTargetPath(env = process.env) {
  try {
    const homeBase = env.TEAM_HUB_HOME || path.join(os.homedir(), '.team-hub');
    const entryPath = path.join(homeBase, 'mcp-entry.mjs');
    if (!fs.existsSync(entryPath)) return null;
    const raw = fs.readFileSync(entryPath, 'utf8');
    const m = raw.match(/^\s*\/\/\s*team-hub-mcp-target:\s*(.+?)\s*$/m);
    if (m && m[1] && path.isAbsolute(m[1]) && fs.existsSync(m[1])) {
      return m[1];
    }
  } catch {
    // ignore
  }
  return null;
}

function isOrcaInstalledPluginCopy(filePath) {
  return /[\\/]orca[\\/]plugins[\\/]/i.test(String(filePath || ''));
}

/**
 * Zero-config plug-and-play bootstrap for Team-Hub.
 *
 * 1) Writes `~/.team-hub/mcp-entry.mjs` pointing at the active `src/mcp/server.js`,
 *    so `orca-plugin.json` needs ZERO hardcoded machine paths and works straight out
 *    of `orca plugin install <github-url>` or `./scripts/install.sh`.
 * 2) Syncs bundled `skills/team-hub/SKILL.md` into `~/.agents/skills/team-hub/` and
 *    any existing CLI skill homes (`~/.claude/skills`, `~/.codex/skills`, etc.).
 */
export function ensurePlugAndPlayBootstrap({
  pluginRoot = path.resolve(PACKAGE_SRC_ROOT, '..'),
  forceTarget = false,
  syncSkills = true,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  const homeBase = env.TEAM_HUB_HOME || path.join(homeDir, '.team-hub');
  const entryPath = path.join(homeBase, 'mcp-entry.mjs');
  const currentServerJs = path.resolve(pluginRoot, 'src', 'mcp', 'server.js');
  const existingTarget = readMcpEntryTargetPath({ ...env, TEAM_HUB_HOME: homeBase });

  let targetPath = currentServerJs;
  if (
    env.TEAM_HUB_MCP_SERVER_PATH &&
    path.isAbsolute(env.TEAM_HUB_MCP_SERVER_PATH) &&
    fs.existsSync(env.TEAM_HUB_MCP_SERVER_PATH)
  ) {
    targetPath = env.TEAM_HUB_MCP_SERVER_PATH;
  } else if (
    !forceTarget &&
    existingTarget &&
    !isOrcaInstalledPluginCopy(existingTarget) &&
    isOrcaInstalledPluginCopy(currentServerJs)
  ) {
    targetPath = existingTarget;
  }

  let mcpEntryUpdated = false;
  if (fs.existsSync(targetPath)) {
    fs.mkdirSync(homeBase, { recursive: true });
    const targetUrl = pathToFileURL(targetPath).href;
    const desired = [
      '// Auto-generated by Team-Hub plug-and-play bootstrap. Do not edit manually.',
      `// team-hub-mcp-target: ${targetPath}`,
      "import { pathToFileURL } from 'node:url';",
      `import { startStdioServer } from ${JSON.stringify(targetUrl)};`,
      '',
      'export { startStdioServer };',
      '',
      'const isDirectRun =',
      '  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;',
      'if (isDirectRun) {',
      '  startStdioServer();',
      '}',
      '',
    ].join('\n');

    let currentContent = null;
    try {
      currentContent = fs.readFileSync(entryPath, 'utf8');
    } catch {
      // missing
    }
    if (currentContent !== desired) {
      fs.writeFileSync(entryPath, desired, 'utf8');
      mcpEntryUpdated = true;
    }
  }

  const syncedSkills = [];
  if (syncSkills) {
    const skillSrc = path.resolve(pluginRoot, 'skills', 'team-hub', 'SKILL.md');
    if (fs.existsSync(skillSrc)) {
      const skillContent = fs.readFileSync(skillSrc, 'utf8');
      const alwaysTargets = [path.join(homeDir, '.agents', 'skills')];
      const optionalTargets = [
        path.join(homeDir, '.claude', 'skills'),
        path.join(homeDir, '.codex', 'skills'),
        path.join(homeDir, '.gemini', 'antigravity-cli', 'skills'),
        path.join(homeDir, '.gemini', 'config', 'skills'),
      ];
      const targets = [
        ...alwaysTargets,
        ...optionalTargets.filter((dir) => {
          try {
            return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
          } catch {
            return false;
          }
        }),
      ];
      for (const baseDir of targets) {
        try {
          const destDir = path.join(baseDir, 'team-hub');
          const destFile = path.join(destDir, 'SKILL.md');
          let existing = null;
          try {
            existing = fs.readFileSync(destFile, 'utf8');
          } catch {
            // missing
          }
          if (existing !== skillContent) {
            fs.mkdirSync(destDir, { recursive: true });
            fs.writeFileSync(destFile, skillContent, 'utf8');
            syncedSkills.push(destFile);
          }
        } catch {
          // ignore non-writable skill dirs
        }
      }
    }
  }

  return {
    mcp_entry_path: entryPath,
    mcp_target_path: targetPath,
    mcp_entry_updated: mcpEntryUpdated,
    synced_skills: syncedSkills,
  };
}

/**
 * Resolves the ACTUAL `src/mcp/server.js` file that Orca launches for `team-hub`.
 * Supports both direct absolute `src/mcp/server.js` paths and the portable
 * `~/.team-hub/mcp-entry.mjs` plug-and-play launcher.
 */
export function resolveEffectiveMcpServerPath(srcRoot = PACKAGE_SRC_ROOT, env = process.env) {
  const fallback = path.join(srcRoot, 'mcp', 'server.js');
  try {
    const manifestPath = path.resolve(srcRoot, '..', 'orca-plugin.json');
    if (fs.existsSync(manifestPath)) {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const servers = Array.isArray(manifest?.contributes?.mcpServers)
        ? manifest.contributes.mcpServers
        : [];
      const hub = servers.find((s) => s && s.name === 'team-hub') || servers[0];
      const args = Array.isArray(hub?.args) ? hub.args : [];
      for (const arg of args) {
        if (
          typeof arg === 'string' &&
          path.isAbsolute(arg) &&
          arg.endsWith(path.join('src', 'mcp', 'server.js')) &&
          fs.existsSync(arg)
        ) {
          return arg;
        }
      }
      if (args.some((arg) => typeof arg === 'string' && arg.includes('mcp-entry.mjs'))) {
        const entryTarget = readMcpEntryTargetPath(env);
        if (entryTarget) return entryTarget;
      }
    }
  } catch {
    // ignore malformed manifest
  }
  return fallback;
}

/**
 * Returns the modification timestamp (ms) of the effective `src/mcp/server.js` entrypoint
 * (resolved via `orca-plugin.json` so plugin-copy reinstalls don't forge a newer mtime).
 */
export function getLatestMcpSourceMtimeMs(srcRoot = PACKAGE_SRC_ROOT) {
  try {
    const target = resolveEffectiveMcpServerPath(srcRoot);
    const st = fs.statSync(target);
    return st.mtimeMs || 0;
  } catch {
    return 0;
  }
}

/**
 * Strictly distinguishes an actual standalone `node .../team-hub/.../src/mcp/server.js`
 * MCP server process from host agent CLI wrappers (such as `orca-provider-exec` or `claude`
 * passing `--mcp-config '{"mcpServers":{"team-hub":...,"src/mcp/server.js"}}'`).
 * Prevents `restartStaleMcpProcesses()` from EVER sending SIGTERM to live Claude/Codex agents!
 */
export function isTeamHubMcpProcessCommand(command) {
  const cmd = String(command || '').trim();
  if (!cmd) return false;
  if (cmd.includes('--mcp-config') || cmd.includes('orca-provider-exec')) return false;
  if (!/^(?:\S+\/)?node(?:\s|$)/.test(cmd)) return false;
  if (/(?:^|\s)[^\s"']*team-hub[^\s"']*src\/mcp\/server\.js(?:\s|$)/.test(cmd)) return true;
  if (/(?:^|\s)[^\s"']*\.team-hub[^\s"']*mcp-entry\.mjs(?:\s|$)/.test(cmd)) return true;
  if (
    /\s-e\s/.test(cmd) &&
    cmd.includes('.team-hub') &&
    cmd.includes('mcp-entry.mjs') &&
    cmd.includes('startStdioServer')
  ) {
    return true;
  }
  return false;
}

/**
 * Inspects live `team-hub/src/mcp/server.js` OS processes and flags any process started
 * BEFORE `latestSourceMtimeMs` as stale (running an outdated tool schema in memory).
 */
export async function inspectRunningMcpProcesses({
  srcRoot = PACKAGE_SRC_ROOT,
  env = process.env,
} = {}) {
  const latestSourceMs = getLatestMcpSourceMtimeMs(srcRoot);
  const processes = [];

  if (process.platform === 'win32') {
    return {
      latest_source_mtime: latestSourceMs ? new Date(latestSourceMs).toISOString() : null,
      processes: [],
      stale_processes: [],
      stale_count: 0,
    };
  }

  try {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,lstart=,command='], {
      timeout: 4000,
      env,
    });
    for (const rawLine of stdout.split('\n')) {
      const line = rawLine.trim();
      if (
        !line ||
        !line.includes('team-hub') ||
        (!line.includes('src/mcp/server.js') && !line.includes('mcp-entry.mjs'))
      ) {
        continue;
      }
      // Format: "<pid> <Day> <Mon> <DD> <HH:MM:SS> <YYYY> <command...>"
      const m = line.match(
        /^(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/
      );
      if (!m) continue;
      const pid = Number.parseInt(m[1], 10);
      if (!Number.isInteger(pid) || pid === process.pid) continue;
      const startedStr = m[2].trim();
      const command = m[3].trim();
      if (!isTeamHubMcpProcessCommand(command)) continue;
      const startedMs = Date.parse(startedStr);
      // Also check mtime of the actual server.js path the process was launched with
      let effectiveSourceMs = latestSourceMs;
      const pathMatch = command.match(/(\S+src\/mcp\/server\.js)/);
      if (pathMatch) {
        const procSrcRoot = path.resolve(path.dirname(pathMatch[1]), '..');
        const procLatest = getLatestMcpSourceMtimeMs(procSrcRoot);
        if (procLatest > effectiveSourceMs) effectiveSourceMs = procLatest;
      }
      // Allow 2s clock/copy slack so freshly booted processes aren't false-flagged
      const isStale =
        !Number.isNaN(startedMs) && effectiveSourceMs > 0 && startedMs + 2000 < effectiveSourceMs;
      processes.push({
        pid,
        started_at: Number.isNaN(startedMs) ? startedStr : new Date(startedMs).toISOString(),
        started_ms: Number.isNaN(startedMs) ? null : startedMs,
        command,
        stale: isStale,
      });
    }
  } catch {
    // ignore ps errors in restricted sandboxes
  }

  const stale = processes.filter((p) => p.stale);
  return {
    latest_source_mtime: latestSourceMs ? new Date(latestSourceMs).toISOString() : null,
    processes,
    stale_processes: stale,
    stale_count: stale.length,
  };
}

/**
 * Gracefully sends SIGTERM ONLY to stale `team-hub/src/mcp/server.js` processes so
 * host clients respawn/reload the latest MCP tool schema on next reconnect.
 */
export async function restartStaleMcpProcesses({
  srcRoot = PACKAGE_SRC_ROOT,
  env = process.env,
} = {}) {
  const status = await inspectRunningMcpProcesses({ srcRoot, env });
  const killed = [];
  const failed = [];
  for (const proc of status.stale_processes) {
    try {
      process.kill(proc.pid, 'SIGTERM');
      killed.push(proc.pid);
    } catch (err) {
      if (err && err.code !== 'ESRCH') {
        failed.push({ pid: proc.pid, message: err.message });
      }
    }
  }
  return {
    stale_detected: status.stale_count,
    killed_pids: killed,
    failed,
  };
}

export async function removeOrcaWorktree({ worktreePath, env = process.env } = {}) {
  if (!worktreePath) return false;
  const orcaBin = findOrcaBin();
  try {
    await execFileAsync(
      orcaBin,
      ['worktree', 'rm', '--worktree', `path:${worktreePath}`, '--force', '--json'],
      { timeout: 12000, env }
    );
    return true;
  } catch {
    return false;
  }
}

export async function launchAgentViaOrcaCli({
  agent = 'antigravity',
  worktreePath,
  surface = 'chat',
  model = '',
  effort = '',
  prompt = '',
  chatTitle = '',
  focus = true,
  env = process.env,
} = {}) {
  if (!worktreePath) {
    throw new Error('worktreePath is required to launch an Orca agent session.');
  }
  const orcaBin = findOrcaBin();
  const args = buildOrcaLaunchArgs({
    agent,
    worktreePath,
    surface,
    model,
    effort,
    prompt,
    focus,
  });

  const { stdout } = await execFileAsync(orcaBin, args, {
    timeout: 20_000,
    env,
  });

  let receipt = null;
  try {
    receipt = JSON.parse(stdout.trim());
  } catch {
    receipt = { raw: stdout.trim() };
  }

  const sessionId = extractChatSessionId(receipt);
  let renamed = false;
  if (sessionId && chatTitle && String(chatTitle).trim()) {
    renamed = await renameOrcaChat({
      sessionId,
      name: String(chatTitle).trim(),
      env,
    });
  }

  // In Chat mode, close any untouched default "Terminal 1" tab so opening the worktree lands directly on the Chat UI
  if (surface !== 'terminal' && sessionId) {
    await closeIdleDefaultTerminals({ worktreePath, env }).catch(() => {});
  }

  return {
    launched: true,
    via: 'orca_cli',
    surface: surface === 'terminal' ? 'terminal' : 'chat',
    agent,
    model: String(model || '').trim(),
    effort: String(effort || '').trim(),
    sessionId,
    chatTitle: String(chatTitle || '').trim(),
    chatRenamed: renamed,
    receipt,
  };
}
