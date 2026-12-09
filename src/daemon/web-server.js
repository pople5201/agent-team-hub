#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  discoverRuntimeCatalog,
  getLatestMcpSourceMtimeMs,
  inspectRunningMcpProcesses,
  restartStaleMcpProcesses,
} from '../core/catalog.js';
import {
  computeMemberConfigDrift,
  lookupOrcaSessionRecordsBatch,
  readAntigravityTranscriptUsage,
} from '../core/context-monitor.js';
import {
  closeAllDbs,
  listRegisteredProjects,
  loadSqliteDriver,
  readRegistry,
  utcNow,
} from '../core/db.js';
import {
  TeamHubError,
  getProjectBoardById,
  humanAddTaskComment,
  humanArbitrateTask,
  humanForceUnlockTask,
  humanReviewEpic,
  sweepProjectLeasesById,
} from '../core/engine.js';
import {
  addGitMemberToProject,
  deleteTeamProject,
  provisionGitTeamProject,
  removeMemberFromProject,
  syncProjectDependencies,
  updateMemberProfile,
} from '../core/provision.js';
import {
  bulkCleanClosedSessions,
  listManagedOrcaSessions,
  permanentlyDeleteClosedSession,
} from '../core/session-manager.js';

/**
 * Team-Hub Local HTTP Daemon & Zero-Build Multi-Project Interactive Board.
 *
 * Security & Ops guarantees:
 * - Supports `HOST` / `TEAM_HUB_HOST` (default `127.0.0.1`) & `PORT` / `TEAM_HUB_PORT` (default `3888`).
 * - Supports optional `TEAM_HUB_TOKEN` constant-time auth (headers + query param for <img>).
 * - Handles `OPTIONS` CORS preflight with `204` BEFORE authentication.
 * - Rejects malformed JSON POST payloads with `400` without crashing.
 * - `/api/artifact` verifies `fs.realpathSync` containment inside target repo worktrees
 *   and allows ONLY safe raster image extensions (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.avif`).
 * - All human board actions execute through `engine.js` (`actor_role="human"`, `actor_source="web_board"`).
 * - All DB dynamic strings in UI are HTML-escaped via `esc()`.
 */

const ALLOWED_IMAGE_MIME = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.avif', 'image/avif'],
]);

const MAX_BODY_BYTES = 256 * 1024;

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Team-Hub · 多模型团队编排看板</title>
  <style>
    :root {
      --bg: #070b14;
      --surface: rgba(15, 22, 36, 0.88);
      --surface-solid: #0f1624;
      --surface-2: rgba(23, 33, 52, 0.9);
      --border: rgba(148, 163, 184, 0.14);
      --border-strong: rgba(148, 163, 184, 0.26);
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #6366f1;
      --accent-soft: #818cf8;
      --sky: #38bdf8;
      --green: #34d399;
      --amber: #fbbf24;
      --red: #fb7185;
      --purple: #c084fc;
      --radius: 12px;
      --radius-sm: 8px;
      --font: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "Segoe UI", "PingFang SC", sans-serif;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body {
      margin: 0;
      font-family: var(--font);
      background-color: var(--bg);
      background-image:
        radial-gradient(900px 420px at 14% -8%, rgba(99, 102, 241, 0.16), transparent 65%),
        radial-gradient(760px 380px at 86% -6%, rgba(56, 189, 248, 0.11), transparent 60%);
      background-attachment: fixed;
      color: var(--text);
      font-size: 13px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }
    header {
      position: sticky;
      top: 0;
      z-index: 20;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 13px 24px;
      background: rgba(7, 11, 20, 0.82);
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      border-bottom: 1px solid var(--border);
    }
    .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 15px; letter-spacing: -0.02em; }
    .brand-dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: var(--green);
      box-shadow: 0 0 0 3px rgba(52, 211, 153, 0.2), 0 0 12px rgba(52, 211, 153, 0.65);
    }
    .controls { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; }
    select, button, input, textarea {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 6px 11px;
      font: inherit;
      font-size: 12.5px;
      transition: background-color 150ms ease, border-color 150ms ease, color 150ms ease, box-shadow 150ms ease, transform 100ms ease;
    }
    select:focus, input:focus, textarea:focus {
      outline: none;
      border-color: var(--accent-soft);
      box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.2);
    }
    select, button { cursor: pointer; }
    select:hover, button:hover {
      border-color: var(--border-strong);
      background: rgba(30, 41, 66, 0.96);
    }
    button:active { transform: translateY(0.5px); }
    button.primary {
      background: linear-gradient(180deg, #6d66ff 0%, var(--accent) 100%);
      border-color: rgba(129, 140, 248, 0.65);
      color: #fff;
      font-weight: 600;
      box-shadow: 0 2px 10px rgba(99, 102, 241, 0.32), inset 0 1px 0 rgba(255, 255, 255, 0.2);
    }
    button.primary:hover {
      background: linear-gradient(180deg, #7c76ff 0%, #5558e6 100%);
      border-color: rgba(165, 180, 252, 0.8);
    }
    button.success {
      background: rgba(52, 211, 153, 0.14);
      border-color: rgba(52, 211, 153, 0.45);
      color: var(--green);
      font-weight: 600;
    }
    button.warn {
      background: rgba(251, 191, 36, 0.12);
      border-color: rgba(251, 191, 36, 0.4);
      color: var(--amber);
      font-weight: 600;
    }
    button.danger {
      background: transparent;
      border-color: var(--border);
      color: var(--muted);
      font-weight: 500;
    }
    button.danger:hover {
      background: rgba(251, 113, 133, 0.14);
      border-color: rgba(251, 113, 133, 0.55);
      color: var(--red);
    }
    button.sm { padding: 4px 9px; font-size: 11px; border-radius: 6px; }
    .utc-pill {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--muted);
      padding: 5px 9px;
      border-radius: var(--radius-sm);
      background: rgba(15, 22, 36, 0.72);
      border: 1px solid var(--border);
      font-variant-numeric: tabular-nums;
    }
    main { max-width: 1580px; margin: 0 auto; padding: 20px 24px 52px; display: flex; flex-direction: column; gap: 18px; }
    .auth-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
      padding: 12px 16px;
      background: rgba(251, 191, 36, 0.08);
      border: 1px solid rgba(251, 191, 36, 0.35);
      border-left: 3px solid var(--amber);
      border-radius: var(--radius);
    }
    .toast {
      position: fixed;
      right: 22px;
      bottom: 22px;
      z-index: 60;
      padding: 11px 16px;
      border-radius: 10px;
      background: rgba(15, 23, 42, 0.96);
      border: 1px solid rgba(129, 140, 248, 0.55);
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55);
      font-weight: 600;
      backdrop-filter: blur(12px);
    }
    .toast.err { border-color: rgba(251, 113, 133, 0.65); color: var(--red); }
    .roster { display: grid; grid-template-columns: repeat(auto-fill, minmax(250px, 1fr)); gap: 12px; }
    .role-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 13px 14px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04), 0 4px 14px rgba(0, 0, 0, 0.22);
      transition: border-color 160ms ease, transform 160ms ease, box-shadow 160ms ease;
    }
    .role-card:hover {
      border-color: rgba(129, 140, 248, 0.35);
      transform: translateY(-1px);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06), 0 8px 22px rgba(0, 0, 0, 0.3);
    }
    .role-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .role-name { font-weight: 700; font-size: 13.5px; letter-spacing: -0.01em; }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 11px;
      font-weight: 600;
      padding: 2px 8px;
      border-radius: 999px;
      background: rgba(148, 163, 184, 0.09);
      border: 1px solid var(--border);
      color: #cbd5e1;
      white-space: nowrap;
    }
    .pill.green { color: var(--green); border-color: rgba(52, 211, 153, 0.3); background: rgba(52, 211, 153, 0.1); }
    .pill.amber { color: var(--amber); border-color: rgba(251, 191, 36, 0.32); background: rgba(251, 191, 36, 0.1); }
    .pill.red { color: var(--red); border-color: rgba(251, 113, 133, 0.38); background: rgba(251, 113, 133, 0.11); }
    .pill.blue { color: var(--sky); border-color: rgba(56, 189, 248, 0.3); background: rgba(56, 189, 248, 0.1); }
    .pill.purple { color: var(--purple); border-color: rgba(192, 132, 252, 0.32); background: rgba(192, 132, 252, 0.11); }
    .epic-banner {
      background: linear-gradient(135deg, rgba(99, 102, 241, 0.12) 0%, rgba(15, 22, 36, 0.92) 55%, rgba(52, 211, 153, 0.07) 100%);
      border: 1px solid rgba(129, 140, 248, 0.25);
      border-radius: 14px;
      padding: 16px 18px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06), 0 8px 24px rgba(0, 0, 0, 0.28);
    }
    .epic-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
    .epic-title { font-size: 16px; font-weight: 700; letter-spacing: -0.02em; }
    .epic-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding-top: 8px; border-top: 1px solid var(--border); }
    .progress-bar { width: 100%; height: 7px; background: rgba(148, 163, 184, 0.14); border-radius: 999px; overflow: hidden; }
    .progress-fill { height: 100%; background: linear-gradient(90deg, var(--accent), var(--sky), var(--green)); border-radius: 999px; transition: width 0.3s ease; box-shadow: 0 0 12px rgba(99, 102, 241, 0.45); }
    .tabs {
      display: inline-flex;
      align-self: flex-start;
      gap: 4px;
      padding: 4px;
      background: rgba(15, 22, 36, 0.78);
      border: 1px solid var(--border);
      border-radius: 10px;
    }
    .tab-btn { background: transparent; border: 1px solid transparent; color: var(--muted); font-weight: 600; padding: 6px 13px; border-radius: 7px; }
    .tab-btn:hover { color: var(--text); background: rgba(148, 163, 184, 0.08); border-color: transparent; }
    .tab-btn.active { background: rgba(99, 102, 241, 0.18); border-color: rgba(129, 140, 248, 0.38); color: #fff; }
    .kanban { display: grid; grid-template-columns: repeat(5, minmax(255px, 1fr)); gap: 14px; overflow-x: auto; align-items: start; }
    .col {
      background: rgba(12, 18, 30, 0.72);
      border: 1px solid var(--border);
      border-radius: 13px;
      padding: 12px;
      min-height: 260px;
      display: flex;
      flex-direction: column;
      gap: 9px;
    }
    .col.col-alert { border-color: rgba(251, 113, 133, 0.38); background: rgba(32, 14, 24, 0.42); }
    .col-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-weight: 700;
      font-size: 11.5px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      padding-bottom: 8px;
      border-bottom: 1px solid var(--border);
    }
    .task-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 11px 12px;
      display: flex;
      flex-direction: column;
      gap: 7px;
      cursor: pointer;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04), 0 2px 8px rgba(0, 0, 0, 0.18);
      transition: border-color 150ms ease, transform 150ms ease, box-shadow 150ms ease;
    }
    .task-card:hover {
      border-color: rgba(129, 140, 248, 0.5);
      transform: translateY(-1px);
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.32);
    }
    .task-card.escalated { border-color: rgba(251, 113, 133, 0.6); border-left: 3px solid var(--red); }
    .task-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
    .task-id { font-family: var(--mono); font-size: 11px; color: var(--muted); }
    .task-title { font-weight: 600; font-size: 13px; color: var(--text); line-height: 1.4; }
    .muted { color: var(--muted); font-size: 12px; }
    .mono { font-family: var(--mono); font-size: 11px; }
    .list-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(360px, 1fr)); gap: 12px; }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 14px;
      display: flex;
      flex-direction: column;
      gap: 7px;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04);
    }
    .card.veto { border-color: rgba(251, 113, 133, 0.45); border-left: 3px solid var(--red); }
    .empty { padding: 32px 20px; text-align: center; color: var(--muted); background: rgba(15, 22, 36, 0.45); border: 1px dashed var(--border); border-radius: var(--radius); }
    dialog {
      max-width: 780px;
      width: 94vw;
      background: var(--surface-solid);
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: 16px;
      padding: 20px 22px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.65);
    }
    dialog::backdrop { background: rgba(4, 7, 15, 0.75); backdrop-filter: blur(6px); }
    .op-box {
      margin-top: 12px;
      padding: 13px;
      background: rgba(7, 11, 20, 0.72);
      border: 1px solid var(--border);
      border-radius: 10px;
      display: flex;
      flex-direction: column;
      gap: 9px;
    }
    .shot-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 8px; margin-top: 6px; }
    .shot-item { border: 1px solid var(--border); border-radius: 9px; padding: 6px; background: var(--bg); display: flex; flex-direction: column; gap: 4px; }
    .shot-item img { width: 100%; max-height: 160px; object-fit: contain; border-radius: 6px; background: #000; }
    pre {
      background: rgba(7, 11, 20, 0.85);
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 11px 12px;
      overflow-x: auto;
      font-family: var(--mono);
      font-size: 11px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: left; padding: 9px 11px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted); font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <span class="brand-dot" id="healthDot"></span>
      <span>Team-Hub 多模型团队看板</span>
      <span class="pill blue" id="driverPill">SQLite</span>
    </div>
    <div class="controls">
      <button id="newProjBtn" class="primary">+ 建项目</button>
      <button id="addCustomRoleBtn">+ 自定义角色</button>
      <select id="projectSelect" title="选择项目"></select>
      <button id="delProjBtn" class="danger" title="从 Team-Hub 移除当前项目">删除项目</button>
      <select id="epicSelect" title="筛选 Epic"></select>
      <button id="syncDepsBtn" title="同步主仓库 node_modules 依赖缓存到全部 worktree">同步依赖</button>
      <button id="sweepBtn" title="回收超时 UTC 租约">回收超时租约</button>
      <button id="refreshBtn">刷新</button>
      <span class="utc-pill" id="utcClock">UTC --</span>
    </div>
  </header>

  <main>
    <section id="authBar" class="auth-bar" hidden>
      <strong>需要访问令牌 (TEAM_HUB_TOKEN)：</strong>
      <input id="tokenInput" type="password" placeholder="粘贴 TEAM_HUB_TOKEN" style="min-width:240px" />
      <button id="saveTokenBtn" class="primary">保存并重新加载</button>
    </section>

    <section class="roster" id="roster"></section>
    <section id="epicBanner"></section>

    <nav class="tabs">
      <button class="tab-btn active" data-tab="board">工单看板</button>
      <button class="tab-btn" data-tab="decisions">架构规范与历史否决</button>
      <button class="tab-btn" data-tab="events">审计时间线</button>
    </nav>

    <section id="tab-board"></section>
    <section id="tab-decisions" hidden></section>
    <section id="tab-events" hidden></section>
  </main>

  <dialog id="taskDialog"></dialog>
  <dialog id="provisionDialog"></dialog>
  <dialog id="memberDialog"></dialog>
  <div id="toast" class="toast" hidden></div>

  <script>
    const urlParams = new URLSearchParams(window.location.search);
    const initialUrlToken = urlParams.get('token');
    if (initialUrlToken) {
      try { sessionStorage.setItem('team_hub_token', initialUrlToken); } catch {}
    }

    const state = {
      token: initialUrlToken || (function(){ try { return sessionStorage.getItem('team_hub_token') || ''; } catch { return ''; } })(),
      projects: [],
      catalog: {
        agents: [
          { id: 'antigravity', name: 'Antigravity' },
          { id: 'claude', name: 'Claude Code' },
          { id: 'codex', name: 'Codex' },
          { id: 'grok', name: 'Grok' },
        ],
        models_by_agent: { antigravity: [], claude: [], codex: [], grok: [] },
        effort_levels: [
          { id: '', label: '默认（跟随模型）' },
          { id: 'low', label: 'Low' },
          { id: 'medium', label: 'Medium' },
          { id: 'high', label: 'High' },
          { id: 'xhigh', label: 'XHigh' },
          { id: 'max', label: 'Max' },
        ],
        templates: [],
      },
      projectId: null,
      epicId: '',
      board: null,
      activeTab: 'board',
    };

    function buildAgentOpts(sel) {
      const list = state.catalog?.agents?.length ? state.catalog.agents : [{ id: 'antigravity', name: 'Antigravity' }];
      const items = sel && !list.some(a => a.id === sel) ? [...list, { id: sel, name: sel }] : list;
      return items.map(a =>
        '<option value="' + esc(a.id) + '"' + (a.id === sel ? ' selected' : '') + '>' +
        esc(a.name && a.name !== a.id ? (a.name + ' (' + a.id + ')') : a.id) + '</option>'
      ).join('');
    }

    function buildModelOpts(agentId, sel) {
      const models = (state.catalog?.models_by_agent && state.catalog.models_by_agent[agentId]) || [];
      let html = '<option value=""' + (!sel ? ' selected' : '') + '>默认（由 Agent 决定）</option>';
      html += models.map(m =>
        '<option value="' + esc(m.id) + '"' + (m.id === sel ? ' selected' : '') + '>' + esc(m.label || m.id) + '</option>'
      ).join('');
      if (sel && !models.some(m => m.id === sel)) {
        html += '<option value="' + esc(sel) + '" selected>自定义: ' + esc(sel) + '</option>';
      }
      return html;
    }

    function buildEffortOpts(sel) {
      return (state.catalog?.effort_levels || []).map(ef =>
        '<option value="' + esc(ef.id) + '"' + ((sel || '') === ef.id ? ' selected' : '') + '>' + esc(ef.label) + '</option>'
      ).join('');
    }

    function esc(v) {
      return String(v ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function showToast(msg, isErr) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.className = 'toast' + (isErr ? ' err' : '');
      el.hidden = false;
      clearTimeout(el._t);
      el._t = setTimeout(() => { el.hidden = true; }, 3500);
    }

    function fmtRelUtc(iso) {
      if (!iso) return '从未上报';
      const ms = Date.parse(iso);
      if (Number.isNaN(ms)) return iso;
      const diffSec = Math.round((Date.now() - ms) / 1000);
      if (diffSec < 0) return '剩余 ' + Math.ceil(-diffSec / 60) + 'm';
      if (diffSec < 60) return diffSec + 's 前';
      if (diffSec < 3600) return Math.floor(diffSec / 60) + 'm 前';
      return Math.floor(diffSec / 3600) + 'h 前';
    }

    function buildArtifactUrl(projectId, filePath) {
      let u = '/api/artifact?project_id=' + encodeURIComponent(projectId) + '&path=' + encodeURIComponent(filePath);
      if (state.token) u += '&token=' + encodeURIComponent(state.token);
      return u;
    }

    async function api(urlPath, opts = {}) {
      const headers = Object.assign({}, opts.headers || {});
      if (state.token) {
        headers['Authorization'] = 'Bearer ' + state.token;
        headers['X-Team-Hub-Token'] = state.token;
      }
      if (opts.body && !headers['Content-Type']) {
        headers['Content-Type'] = 'application/json';
      }
      const res = await fetch(urlPath, Object.assign({}, opts, { headers }));
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        document.getElementById('authBar').hidden = false;
        throw new Error('鉴权失败（401）：请输入有效的 TEAM_HUB_TOKEN');
      }
      document.getElementById('authBar').hidden = true;
      if (!res.ok) throw new Error(data?.error?.message || res.statusText);
      return data;
    }

    async function loadProjects() {
      const [health, projRes, catalogRes] = await Promise.all([
        api('/api/health'),
        api('/api/projects'),
        api('/api/catalog').catch(() => null),
      ]);
      if (catalogRes) state.catalog = catalogRes;
      document.getElementById('healthDot').style.background = 'var(--green)';
      document.getElementById('driverPill').textContent = health.driver || 'sqlite';
      document.getElementById('utcClock').textContent = 'UTC ' + (health.utc_now || '').slice(11, 19) + 'Z';
      state.projects = projRes.projects || [];

      const select = document.getElementById('projectSelect');
      if (state.projects.length === 0) {
        select.innerHTML = '<option value="">暂无已注册项目</option>';
        state.projectId = null;
        state.board = null;
        renderEmpty();
        return;
      }

      if (!state.projectId || !state.projects.some(p => p.project_id === state.projectId)) {
        state.projectId = state.projects[0].project_id;
      }

      select.innerHTML = state.projects
        .map(p => {
          const cnt = p.counts ? (' [' + p.counts.MERGED + '/' + p.counts.total + ']') : '';
          return '<option value="' + esc(p.project_id) + '"' +
            (p.project_id === state.projectId ? ' selected' : '') + '>' +
            esc(p.name + cnt) + '</option>';
        })
        .join('');

      await loadBoard();
    }

    async function loadBoard() {
      if (!state.projectId) return;
      const qs = state.epicId ? ('?epic_id=' + encodeURIComponent(state.epicId)) : '';
      state.board = await api('/api/projects/' + encodeURIComponent(state.projectId) + '/board' + qs);
      document.getElementById('utcClock').textContent = 'UTC ' + (state.board.utc_now || '').slice(11, 19) + 'Z';
      renderAll();
    }

    function renderEmpty() {
      document.getElementById('roster').innerHTML = '';
      document.getElementById('epicBanner').innerHTML = '';
      document.getElementById('tab-board').innerHTML =
        '<div class="empty">尚无项目写入 Team-Hub 账本。<br/>请先在目标仓库执行 <code>scripts/init-worktrees.sh</code> 并通过 MCP 调用 <code>team_status</code>。</div>';
    }

    function renderAll() {
      if (!state.board) return renderEmpty();
      renderEpicSelect();
      renderRoster();
      renderEpicBanner();
      renderBoard();
      renderDecisions();
      renderEvents();
    }

    function renderEpicSelect() {
      const select = document.getElementById('epicSelect');
      const epics = state.board.epics || [];
      const opts = ['<option value="">全部 Epics (' + epics.length + ')</option>'];
      for (const e of epics) {
        opts.push('<option value="' + esc(e.id) + '"' + (state.epicId === e.id ? ' selected' : '') + '>' +
          esc(e.id + ' · ' + e.title + ' (' + e.status + ')') + '</option>');
      }
      select.innerHTML = opts.join('');
    }

    function renderRoster() {
      const members = state.board.members || [];
      document.getElementById('roster').innerHTML = members.map(m => {
        const hb = m.heartbeat;
        const surf = m.preferred_surface === 'terminal' ? 'terminal' : 'chat';
        const statusPill = m.provisioned
          ? (hb
              ? '<span class="pill green">' + esc(hb.status) + ' · ' + esc(fmtRelUtc(hb.last_seen_at)) + '</span>'
              : '<span class="pill blue">已建工作区</span>')
          : (m.worktree_missing
              ? '<span class="pill red">工作区已删</span>'
              : '<span class="pill">未添加</span>');

        const pInfo = m.primary_session_info || null;
        const drift = m.config_drift || { drifted: false };
        const queuedCount = Number(m.pending_delivery_count || 0);
        const ctxPill = m.current_k !== null && m.current_k !== undefined
          ? '<span class="pill">上下文 ' + esc(m.current_k) + 'K</span>'
          : '';

        return '<div class="role-card">' +
          '<div class="role-top"><span class="role-name">' + esc(m.label) + ' <span class="mono muted">' + esc(m.role) + '</span></span>' + statusPill + '</div>' +
          '<div class="task-meta">' +
            '<span class="pill blue">' + (surf === 'terminal' ? '⌨️ CLI' : '💬 对话') + '</span>' +
            '<span class="pill">' + esc(m.preferred_agent || 'antigravity') + '</span>' +
            (m.preferred_model ? '<span class="pill mono">' + esc(m.preferred_model) + '</span>' : '') +
            (m.preferred_effort ? '<span class="pill">思考:' + esc(m.preferred_effort) + '</span>' : '') +
            ctxPill +
            (pInfo ? '<span class="pill mono" title="' + esc(pInfo.session_id) + '">主会话 #' + esc(pInfo.short_id) + '</span>' : '') +
            (queuedCount > 0 ? '<span class="pill amber">待投递 ' + esc(queuedCount) + '</span>' : '') +
            (drift.drifted ? '<span class="pill amber">配置/MCP已更新</span>' : '') +
            (m.notes ? '<span class="pill purple">有记忆卡</span>' : '') +
            (hb?.current_task_id ? '<span class="pill blue">' + esc(hb.current_task_id) + '</span>' : '') +
          '</div>' +
          '<div class="muted">' + esc(m.description) + '</div>' +
          '<div class="task-meta" style="margin-top:4px">' +
            (!m.provisioned
              ? '<button class="primary sm add-member-btn" data-role="' + esc(m.role) + '">+ 创建工作区</button>'
              : '') +
            '<button class="sm edit-member-btn" data-role="' + esc(m.role) + '">模型 / 记忆</button>' +
            '<button class="danger sm del-member-btn" data-role="' + esc(m.role) + '">移除</button>' +
          '</div>' +
          '</div>';
      }).join('');

      document.querySelectorAll('.del-member-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
          const role = btn.dataset.role;
          if (btn.dataset.armed !== '1') {
            btn.dataset.armed = '1';
            btn.textContent = '确认移除？';
            return;
          }
          btn.disabled = true;
          try {
            await api('/api/projects/' + encodeURIComponent(state.projectId) + '/members/' + encodeURIComponent(role), {
              method: 'DELETE',
              body: JSON.stringify({ delete_worktree: true }),
            });
            showToast('已移除角色 ' + role);
            await loadProjects();
          } catch (err) {
            showToast(err.message, true);
            btn.disabled = false;
            btn.dataset.armed = '0';
            btn.textContent = '移除';
          }
        });
      });

      document.querySelectorAll('.add-member-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
          const role = btn.dataset.role;
          const mem = members.find(x => x.role === role);
          btn.disabled = true;
          try {
            await api('/api/projects/' + encodeURIComponent(state.projectId) + '/members', {
              method: 'POST',
              body: JSON.stringify({
                role,
                label: mem?.label,
                description: mem?.description,
                manual_only: mem?.manual_only,
                requires_screenshot: mem?.requires_screenshot,
                preferred_agent: mem?.preferred_agent || 'antigravity',
                preferred_model: mem?.preferred_model || '',
                preferred_effort: mem?.preferred_effort || '',
                preferred_surface: mem?.preferred_surface || 'chat',
              }),
            });
            showToast('已添加成员 ' + (mem?.label || role));
            await loadProjects();
          } catch (err) {
            showToast(err.message, true);
            btn.disabled = false;
          }
        });
      });

      document.querySelectorAll('.edit-member-btn').forEach(btn => {
        btn.addEventListener('click', () => openMemberDialog(btn.dataset.role));
      });
    }

    function openProvisionDialog() {
      const dlg = document.getElementById('provisionDialog');
      const templates = state.catalog?.templates?.length ? state.catalog.templates : (state.board?.templates || []);
      let selectedTplId = templates[0]?.id || 'web_site';
      let selectedAgent = 'antigravity';
      let selectedModel = '';
      let selectedEffort = '';
      let selectedSurface = 'chat';
      let repoInputVal = '';

      function renderProvDlg() {
        const tpl = templates.find(t => t.id === selectedTplId) || templates[0] || { id: 'web_site', name: '单网站构建', description: '', roles: [] };
        dlg.innerHTML =
          '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">' +
            '<strong style="font-size:16px">一键新建团队项目（模板 + 模型 + 对话模式）</strong>' +
            '<button id="closeProvBtn">关闭</button>' +
          '</div>' +
          '<div style="display:flex;flex-direction:column;gap:10px">' +
            '<label class="muted">1. 本地 Git 仓库绝对路径：</label>' +
            '<input id="provRepoPath" placeholder="/path/to/your-git-repo" value="' + esc(repoInputVal) + '" />' +
            '<label class="muted">2. 项目类型模板（角色不锁死任何模型）：</label>' +
            '<select id="provTpl">' +
              templates.map(t => '<option value="' + esc(t.id) + '"' + (t.id === tpl.id ? ' selected' : '') + '>' + esc(t.name) + ' (' + (t.roles?.length || 0) + '岗)</option>').join('') +
            '</select>' +
            '<div class="muted">' + esc(tpl.description || '') + '</div>' +
            '<div style="display:grid;grid-template-columns:repeat(2,1fr);gap:10px">' +
              '<div><div class="muted" style="margin-bottom:4px">3. 默认启动界面</div>' +
                '<select id="provSurface" style="width:100%">' +
                  '<option value="chat"' + (selectedSurface !== 'terminal' ? ' selected' : '') + '>💬 对话模式 (Chat，默认)</option>' +
                  '<option value="terminal"' + (selectedSurface === 'terminal' ? ' selected' : '') + '>⌨️ 命令行 (Terminal)</option>' +
                '</select></div>' +
              '<div><div class="muted" style="margin-bottom:4px">4. 默认 Agent</div>' +
                '<select id="provAgent" style="width:100%">' + buildAgentOpts(selectedAgent) + '</select></div>' +
              '<div><div class="muted" style="margin-bottom:4px">5. 默认具体模型</div>' +
                '<select id="provModelSel" style="width:100%;margin-bottom:4px">' + buildModelOpts(selectedAgent, selectedModel) + '</select>' +
                '<input id="provModelInput" style="width:100%" placeholder="可手填任意模型 ID" value="' + esc(selectedModel) + '" /></div>' +
              '<div><div class="muted" style="margin-bottom:4px">6. 默认思考强度</div>' +
                '<select id="provEffort" style="width:100%">' + buildEffortOpts(selectedEffort) + '</select></div>' +
            '</div>' +
            '<label class="muted">7. 选择要创建的职能工作区（建好后可单独改模型或新增自定义角色）：</label>' +
            '<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px">' +
              (tpl.roles || []).map(r =>
                '<label style="display:flex;align-items:center;gap:6px" title="' + esc(r.description || '') + '"><input type="checkbox" class="prov-role" value="' + esc(r.role) + '" checked />' + esc(r.label) + '</label>'
              ).join('') +
            '</div>' +
            '<button id="provSubmitBtn" class="primary">一键初始化并进入看板</button>' +
          '</div>';

        document.getElementById('closeProvBtn').onclick = () => dlg.close();
        document.getElementById('provRepoPath').oninput = (e) => { repoInputVal = e.target.value; };
        document.getElementById('provTpl').onchange = (e) => { selectedTplId = e.target.value; renderProvDlg(); };
        document.getElementById('provSurface').onchange = (e) => { selectedSurface = e.target.value; };
        document.getElementById('provAgent').onchange = (e) => {
          selectedAgent = e.target.value;
          selectedModel = '';
          document.getElementById('provModelSel').innerHTML = buildModelOpts(selectedAgent, '');
          document.getElementById('provModelInput').value = '';
        };
        document.getElementById('provModelSel').onchange = (e) => {
          selectedModel = e.target.value;
          document.getElementById('provModelInput').value = selectedModel;
        };
        document.getElementById('provModelInput').oninput = (e) => { selectedModel = e.target.value.trim(); };
        document.getElementById('provEffort').onchange = (e) => { selectedEffort = e.target.value; };

        document.getElementById('provSubmitBtn').onclick = async () => {
          const repo_path = document.getElementById('provRepoPath').value.trim();
          const roles = [...dlg.querySelectorAll('.prov-role:checked')].map(el => el.value);
          if (!repo_path) return showToast('请填写本地 Git 仓库路径', true);
          if (!roles.length) return showToast('请至少勾选 1 个角色', true);
          const btn = document.getElementById('provSubmitBtn');
          btn.disabled = true;
          btn.textContent = '正在创建工作区…';
          try {
            const res = await api('/api/projects/provision', {
              method: 'POST',
              body: JSON.stringify({
                repo_path,
                template_id: selectedTplId,
                roles,
                default_agent: selectedAgent,
                default_model: document.getElementById('provModelInput').value.trim(),
                default_effort: selectedEffort,
                default_surface: selectedSurface,
              }),
            });
            state.projectId = res.project_id;
            dlg.close();
            showToast('项目已创建：' + res.name + ' (' + (res.members?.length || 0) + ' 个职能角色)');
            await loadProjects();
          } catch (err) {
            showToast(err.message, true);
            btn.disabled = false;
            btn.textContent = '一键初始化并进入看板';
          }
        };
      }

      renderProvDlg();
      dlg.showModal();
    }

    function openCustomMemberDialog() {
      if (!state.projectId) return showToast('请先选择或创建一个项目', true);
      const dlg = document.getElementById('memberDialog');
      dlg.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">' +
          '<strong style="font-size:16px">新增自定义职能角色</strong>' +
          '<button id="closeCustBtn">关闭</button>' +
        '</div>' +
        '<div style="display:flex;flex-direction:column;gap:10px">' +
          '<div style="display:grid;grid-template-columns:repeat(2,1fr);gap:10px">' +
            '<div><div class="muted" style="margin-bottom:4px">角色 ID (英文小写)</div><input id="custRole" style="width:100%" placeholder="如: i18n_l10n / data_etl" /></div>' +
            '<div><div class="muted" style="margin-bottom:4px">中文名称</div><input id="custLabel" style="width:100%" placeholder="如: 多语言与本地化" /></div>' +
          '</div>' +
          '<div><div class="muted" style="margin-bottom:4px">岗位职责描述</div><input id="custDesc" style="width:100%" placeholder="描述该角色负责的任务范围" /></div>' +
          '<div style="display:grid;grid-template-columns:repeat(2,1fr);gap:10px">' +
            '<div><div class="muted" style="margin-bottom:4px">启动界面</div>' +
              '<select id="custSurface" style="width:100%"><option value="chat" selected>💬 对话模式 (Chat)</option><option value="terminal">⌨️ 命令行 (Terminal)</option></select></div>' +
            '<div><div class="muted" style="margin-bottom:4px">Agent</div>' +
              '<select id="custAgent" style="width:100%">' + buildAgentOpts('antigravity') + '</select></div>' +
            '<div><div class="muted" style="margin-bottom:4px">具体模型</div>' +
              '<select id="custModelSel" style="width:100%;margin-bottom:4px">' + buildModelOpts('antigravity', '') + '</select>' +
              '<input id="custModelInput" style="width:100%" placeholder="可手填任意模型 ID" /></div>' +
            '<div><div class="muted" style="margin-bottom:4px">思考强度</div>' +
              '<select id="custEffort" style="width:100%">' + buildEffortOpts('') + '</select></div>' +
          '</div>' +
          '<div class="controls">' +
            '<label style="display:flex;align-items:center;gap:6px"><input type="checkbox" id="custShot" />需截图验收</label>' +
          '</div>' +
          '<button id="custSaveBtn" class="primary">创建角色与工作区</button>' +
        '</div>';
      dlg.showModal();
      document.getElementById('closeCustBtn').onclick = () => dlg.close();
      document.getElementById('custAgent').onchange = (e) => {
        document.getElementById('custModelSel').innerHTML = buildModelOpts(e.target.value, '');
        document.getElementById('custModelInput').value = '';
      };
      document.getElementById('custModelSel').onchange = (e) => {
        document.getElementById('custModelInput').value = e.target.value;
      };
      document.getElementById('custSaveBtn').onclick = async () => {
        const role = document.getElementById('custRole').value.trim();
        if (!role) return showToast('请填写角色英文 ID', true);
        try {
          await api('/api/projects/' + encodeURIComponent(state.projectId) + '/members', {
            method: 'POST',
            body: JSON.stringify({
              role,
              label: document.getElementById('custLabel').value.trim() || role,
              description: document.getElementById('custDesc').value.trim(),
              preferred_surface: document.getElementById('custSurface').value,
              preferred_agent: document.getElementById('custAgent').value,
              preferred_model: document.getElementById('custModelInput').value.trim(),
              preferred_effort: document.getElementById('custEffort').value,
              requires_screenshot: document.getElementById('custShot').checked,
              manual_only: false,
            }),
          });
          dlg.close();
          showToast('已新增自定义角色 ' + role);
          await loadProjects();
        } catch (err) {
          showToast(err.message, true);
        }
      };
    }

    function openMemberDialog(role) {
      const m = (state.board?.members || []).find(x => x.role === role);
      if (!m) return;
      const dlg = document.getElementById('memberDialog');
      const surf = m.preferred_surface === 'terminal' ? 'terminal' : 'chat';
      dlg.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">' +
          '<strong style="font-size:16px">角色配置与持久记忆 · ' + esc(m.label) + ' (' + esc(m.role) + ')</strong>' +
          '<button id="closeMemBtn">关闭</button>' +
        '</div>' +
        '<div style="display:flex;flex-direction:column;gap:10px">' +
          (m.worktree_path ? '<div class="mono muted">工作区路径: ' + esc(m.worktree_path) + '</div>' : '') +
          '<div style="display:grid;grid-template-columns:repeat(2,1fr);gap:10px">' +
            '<div><div class="muted" style="margin-bottom:4px">显示名称</div><input id="memLabel" style="width:100%" value="' + esc(m.label || '') + '" /></div>' +
            '<div><div class="muted" style="margin-bottom:4px">启动界面</div>' +
              '<select id="memSurface" style="width:100%">' +
                '<option value="chat"' + (surf === 'chat' ? ' selected' : '') + '>💬 对话模式 (Chat)</option>' +
                '<option value="terminal"' + (surf === 'terminal' ? ' selected' : '') + '>⌨️ 命令行 (Terminal)</option>' +
              '</select></div>' +
            '<div><div class="muted" style="margin-bottom:4px">Agent（不限厂商）</div>' +
              '<select id="memAgent" style="width:100%">' + buildAgentOpts(m.preferred_agent || 'antigravity') + '</select></div>' +
            '<div><div class="muted" style="margin-bottom:4px">思考强度</div>' +
              '<select id="memEffort" style="width:100%">' + buildEffortOpts(m.preferred_effort || '') + '</select></div>' +
          '</div>' +
          '<div><div class="muted" style="margin-bottom:4px">具体模型 ID（下拉选择或手填）</div>' +
            '<select id="memModelSel" style="width:100%;margin-bottom:4px">' + buildModelOpts(m.preferred_agent || 'antigravity', m.preferred_model || '') + '</select>' +
            '<input id="memModelInput" style="width:100%" placeholder="留空则跟随该 Agent 默认模型" value="' + esc(m.preferred_model || '') + '" /></div>' +
          '<div class="controls">' +
            '<label style="display:flex;align-items:center;gap:6px"><input type="checkbox" id="memShot"' + (m.requires_screenshot ? ' checked' : '') + ' />需截图验收</label>' +
          '</div>' +
          '<label class="muted">成员持久记忆卡（每次认领工单自动注入上下文）：</label>' +
          '<textarea id="memNotes" rows="5" placeholder="写下对该角色的长期偏好、代码风格或避坑要点…">' + esc(m.notes || '') + '</textarea>' +
          '<button id="memSaveBtn" class="primary">保存角色配置</button>' +
        '</div>';
      dlg.showModal();
      document.getElementById('closeMemBtn').onclick = () => dlg.close();
      document.getElementById('memAgent').onchange = (e) => {
        document.getElementById('memModelSel').innerHTML = buildModelOpts(e.target.value, '');
        document.getElementById('memModelInput').value = '';
      };
      document.getElementById('memModelSel').onchange = (e) => {
        document.getElementById('memModelInput').value = e.target.value;
      };
      document.getElementById('memSaveBtn').onclick = async () => {
        try {
          await api('/api/projects/' + encodeURIComponent(state.projectId) + '/members/' + encodeURIComponent(role), {
            method: 'POST',
            body: JSON.stringify({
              label: document.getElementById('memLabel').value.trim() || role,
              preferred_surface: document.getElementById('memSurface').value,
              preferred_agent: document.getElementById('memAgent').value,
              preferred_model: document.getElementById('memModelInput').value.trim(),
              preferred_effort: document.getElementById('memEffort').value,
              requires_screenshot: document.getElementById('memShot').checked,
              manual_only: false,
              notes: document.getElementById('memNotes').value,
            }),
          });
          dlg.close();
          showToast('已保存角色 ' + role + ' 的模型与记忆配置');
          await loadBoard();
        } catch (err) {
          showToast(err.message, true);
        }
      };
    }

    function renderEpicBanner() {
      const container = document.getElementById('epicBanner');
      const epics = state.board.epics || [];
      if (epics.length === 0) {
        container.innerHTML = '<div class="epic-banner"><div class="muted">当前项目尚未立项 Epic。</div></div>';
        return;
      }
      const focusEpic = epics.find(e => e.id === state.epicId) || epics[0];
      const epicTasks = (state.board.tasks || []).filter(t => t.epic_id === focusEpic.id);
      const epicActive = epicTasks.filter(t => t.status !== 'CANCELLED');
      const epicMerged = epicActive.filter(t => t.status === 'MERGED').length;
      const activeTotal = epicActive.length;
      const pct = activeTotal > 0 ? Math.round((epicMerged / activeTotal) * 100) : 0;
      const statusTone = focusEpic.status === 'APPROVED' ? 'green'
        : focusEpic.status === 'READY_FOR_LEAD' ? 'purple'
        : 'blue';

      const canHumanReviewEpic = focusEpic.status === 'READY_FOR_LEAD';
      container.innerHTML =
        '<div class="epic-banner">' +
          '<div class="epic-head">' +
            '<div><span class="task-id">' + esc(focusEpic.id) + '</span> <span class="epic-title">' + esc(focusEpic.title) + '</span></div>' +
            '<div class="task-meta">' +
              '<span class="pill ' + statusTone + '">' + esc(focusEpic.status) + '</span>' +
              '<span class="pill">集成分支: ' + esc(focusEpic.integration_branch) + '</span>' +
              '<span class="pill green">本期已合并 ' + esc(epicMerged) + '/' + esc(activeTotal) + ' (' + pct + '%)</span>' +
              '<span class="pill amber">自动队列 ' + esc(state.board.queues?.autonomous_dispatchable?.length || 0) + '</span>' +
            '</div>' +
          '</div>' +
          '<div class="muted"><strong>目标：</strong>' + esc(focusEpic.goal) + '</div>' +
          (focusEpic.lead_review_note ? '<div class="muted"><strong>终审意见：</strong>' + esc(focusEpic.lead_review_note) + '</div>' : '') +
          '<div class="progress-bar"><div class="progress-fill" style="width:' + pct + '%"></div></div>' +
          (canHumanReviewEpic
            ? '<div class="epic-actions">' +
                '<span class="muted">人工 Epic 终审裁决：</span>' +
                '<input id="epicReviewNote" placeholder="输入人工裁决备注（可选）" style="flex:1;min-width:200px" />' +
                '<button id="epicApproveBtn" class="success sm" data-epic-id="' + esc(focusEpic.id) + '">人工裁决通过 Epic</button>' +
                '<button id="epicRejectBtn" class="danger sm" data-epic-id="' + esc(focusEpic.id) + '">人工打回 Epic</button>' +
              '</div>'
            : (focusEpic.status === 'IN_PROGRESS' && activeTotal > epicMerged
                ? '<div class="muted">还有 ' + esc(activeTotal - epicMerged) + ' 张工单未合并，全部合并后将自动开放终审按钮。</div>'
                : '')) +
        '</div>';

      const approveBtn = document.getElementById('epicApproveBtn');
      const rejectBtn = document.getElementById('epicRejectBtn');
      if (approveBtn) {
        approveBtn.onclick = async () => {
          try {
            const note = document.getElementById('epicReviewNote')?.value || '';
            await api('/api/projects/' + encodeURIComponent(state.projectId) + '/epics/' + encodeURIComponent(focusEpic.id) + '/review', {
              method: 'POST',
              body: JSON.stringify({ verdict: 'approve', note }),
            });
            showToast('Epic 已通过人工终审');
            await loadProjects();
          } catch (err) {
            showToast(err.message, true);
          }
        };
      }
      if (rejectBtn) {
        rejectBtn.onclick = async () => {
          try {
            const note = document.getElementById('epicReviewNote')?.value || '人工打回重修';
            await api('/api/projects/' + encodeURIComponent(state.projectId) + '/epics/' + encodeURIComponent(focusEpic.id) + '/review', {
              method: 'POST',
              body: JSON.stringify({ verdict: 'reject', note }),
            });
            showToast('Epic 已人工打回至 IN_PROGRESS');
            await loadProjects();
          } catch (err) {
            showToast(err.message, true);
          }
        };
      }
    }

    function renderTaskCard(t) {
      const badges = [
        '<span class="pill">P' + esc(t.priority) + '</span>',
        '<span class="pill blue">' + esc(t.assignee_role) + '</span>',
      ];
      if (t.requires_screenshot) badges.push('<span class="pill purple">需截图</span>');
      if (t.blocked_by && t.blocked_by.length > 0) badges.push('<span class="pill red">阻塞:' + esc(t.blocked_by.join(',')) + '</span>');
      if (t.status === 'IN_PROGRESS' && t.lease_expires_at) badges.push('<span class="pill amber">租约 ' + esc(fmtRelUtc(t.lease_expires_at)) + '</span>');
      if (t.cross_review_verdict) badges.push('<span class="pill ' + (t.cross_review_verdict === 'LGTM' ? 'green' : 'amber') + '">跨审:' + esc(t.cross_review_verdict) + '</span>');
      if (t.retry_count > 0) badges.push('<span class="pill red">重试 ' + esc(t.retry_count) + '/' + esc(t.max_retries) + '</span>');

      const quickActions = [];
      if (t.status === 'IN_PROGRESS') {
        quickActions.push('<button class="warn sm quick-unlock-btn" data-task-id="' + esc(t.id) + '">强制解锁</button>');
      }
      if (t.status === 'NEEDS_LEAD') {
        quickActions.push('<button class="success sm quick-arb-btn" data-task-id="' + esc(t.id) + '">人工裁决</button>');
      }

      const extraLine = t.merge_commit_sha
        ? '<div class="mono muted">merge: ' + esc(t.merge_commit_sha.slice(0, 10)) + '</div>'
        : t.commit_sha
          ? '<div class="mono muted">commit: ' + esc(t.commit_sha.slice(0, 10)) + '</div>'
          : t.escalation_reason
            ? '<div class="muted" style="color:var(--red)">' + esc(t.escalation_reason) + '</div>'
            : '';

      return '<div class="task-card ' + (t.status === 'NEEDS_LEAD' ? 'escalated' : '') + '" data-task-id="' + esc(t.id) + '">' +
        '<div class="task-meta"><span class="task-id">' + esc(t.id) + '</span>' + badges.join('') + '</div>' +
        '<div class="task-title">' + esc(t.title) + '</div>' +
        extraLine +
        (quickActions.length ? '<div class="task-meta" style="margin-top:4px">' + quickActions.join('') + '</div>' : '') +
      '</div>';
    }

    function renderBoard() {
      const tasks = state.board.tasks || [];
      const columns = [
        { key: 'todo', title: '待认领 / 退回', items: tasks.filter(t => t.status === 'PENDING' || t.status === 'CHANGES_REQUESTED') },
        { key: 'prog', title: '执行中 (租约)', items: tasks.filter(t => t.status === 'IN_PROGRESS') },
        { key: 'rev', title: '待验收 (PM / 跨审)', items: tasks.filter(t => t.status === 'IN_REVIEW') },
        { key: 'done', title: '已通过 / 已合并', items: tasks.filter(t => t.status === 'APPROVED' || t.status === 'MERGED') },
        { key: 'lead', title: '熔断待裁决 (NEEDS_LEAD)', alert: true, items: tasks.filter(t => t.status === 'NEEDS_LEAD') },
      ];

      const container = document.getElementById('tab-board');
      container.innerHTML = '<div class="kanban">' + columns.map(c =>
        '<div class="col ' + (c.alert && c.items.length ? 'col-alert' : '') + '">' +
          '<div class="col-head"><span>' + esc(c.title) + '</span><span class="pill">' + c.items.length + '</span></div>' +
          (c.items.length ? c.items.map(renderTaskCard).join('') : '<div class="muted" style="padding:12px 4px">暂无工单</div>') +
        '</div>'
      ).join('') + '</div>';

      container.querySelectorAll('.task-card').forEach(el => {
        el.addEventListener('click', () => openTaskDialog(el.dataset.taskId));
      });
      container.querySelectorAll('.quick-unlock-btn, .quick-arb-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          openTaskDialog(btn.dataset.taskId);
        });
      });
    }

    function renderDecisions() {
      const decisions = state.board.decisions || [];
      const container = document.getElementById('tab-decisions');
      if (decisions.length === 0) {
        container.innerHTML = '<div class="empty">暂无架构规范或历史否决记录。</div>';
        return;
      }
      container.innerHTML = '<div class="list-grid">' + decisions.map(d => {
        const isVeto = d.decision_type === 'VETO';
        return '<div class="card ' + (isVeto ? 'veto' : '') + '">' +
          '<div class="task-meta">' +
            '<span class="task-id">' + esc(d.id) + '</span>' +
            '<span class="pill ' + (isVeto ? 'red' : 'blue') + '">' + esc(d.decision_type) + '</span>' +
            (d.epic_id ? '<span class="pill">' + esc(d.epic_id) + '</span>' : '<span class="pill">全局</span>') +
          '</div>' +
          '<div class="task-title">' + esc(d.title) + '</div>' +
          '<div class="muted">' + esc(d.rationale) + '</div>' +
          (d.forbidden_pattern ? '<div class="mono" style="color:var(--red)">禁止模式: ' + esc(d.forbidden_pattern) + '</div>' : '') +
          '<div class="mono muted">by ' + esc(d.created_by) + ' · ' + esc(d.created_at) + '</div>' +
        '</div>';
      }).join('') + '</div>';
    }

    function renderEvents() {
      const events = state.board.events || [];
      const container = document.getElementById('tab-events');
      if (events.length === 0) {
        container.innerHTML = '<div class="empty">暂无审计事件。</div>';
        return;
      }
      container.innerHTML = '<div class="card"><table><thead><tr><th>UTC 时间</th><th>事件</th><th>角色</th><th>目标</th><th>详情</th></tr></thead><tbody>' +
        events.map(ev =>
          '<tr>' +
            '<td class="mono muted">' + esc(ev.created_at) + '</td>' +
            '<td><span class="pill blue">' + esc(ev.event_type) + '</span></td>' +
            '<td>' + esc(ev.actor_role) + ' <span class="muted">(' + esc(ev.actor_source) + ')</span></td>' +
            '<td class="mono">' + esc(ev.task_id || ev.epic_id || '-') + '</td>' +
            '<td class="mono muted">' + esc(JSON.stringify(ev.payload)) + '</td>' +
          '</tr>'
        ).join('') +
      '</tbody></table></div>';
    }

    function openTaskDialog(taskId) {
      const task = (state.board?.tasks || []).find(t => t.id === taskId);
      if (!task) return;
      const dlg = document.getElementById('taskDialog');
      const shots = Array.isArray(task.evidence?.screenshots) ? task.evidence.screenshots : [];
      const comments = Array.isArray(task.comments) ? task.comments : [];
      const claimHistory = Array.isArray(task.claim_history) ? task.claim_history : [];
      const canOperate = task.status !== 'MERGED' && task.status !== 'CANCELLED';

      const workerMembers = (state.board?.members || []).filter(m => m.tier === 'worker');
      const roleOptions =
        '<option value="">保持原角色 (' + esc(task.assignee_role) + ')</option>' +
        workerMembers
          .map(m => '<option value="' + esc(m.role) + '">改派给 ' + esc(m.label + ' (' + m.role + ')') + '</option>')
          .join('');

      dlg.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">' +
          '<div><span class="task-id">' + esc(task.id) + ' · v' + esc(task.version || 1) + '</span> <strong style="font-size:16px">' + esc(task.title) + '</strong></div>' +
          '<button id="closeDlgBtn">关闭</button>' +
        '</div>' +
        '<div class="task-meta" style="margin-bottom:10px">' +
          '<span class="pill blue">' + esc(task.status) + '</span>' +
          '<span class="pill">' + esc(task.assignee_role) + '</span>' +
          '<span class="pill">P' + esc(task.priority) + '</span>' +
        '</div>' +
        '<p>' + esc(task.description) + '</p>' +
        (task.acceptance_criteria ? '<p><strong>验收标准：</strong>' + esc(task.acceptance_criteria) + '</p>' : '') +
        (task.file_scope?.length ? '<p><strong>文件范围：</strong><code>' + esc(task.file_scope.join(', ')) + '</code></p>' : '') +
        (task.depends_on?.length ? '<p><strong>前置依赖：</strong><code>' + esc(task.depends_on.join(', ')) + '</code></p>' : '') +
        (claimHistory.length ? '<p><strong>历史认领轨迹（防自审依据）：</strong>' + claimHistory.map(h => '<span class="pill">' + esc(h.role) + '</span>').join(' ') + '</p>' : '') +
        (task.branch_name ? '<p><strong>分支 / 提交：</strong><code>' + esc(task.branch_name) + '</code> @ <code>' + esc(task.commit_sha || '-') + '</code></p>' : '') +
        (task.merge_commit_sha ? '<p><strong>合并提交：</strong><code>' + esc(task.merge_commit_sha) + '</code></p>' : '') +
        (task.review_notes ? '<p><strong>验收/操作备注：</strong>' + esc(task.review_notes) + '</p>' : '') +
        (task.cross_review_verdict ? '<p><strong>跨厂审查 (' + esc(task.cross_review_by) + ')：</strong>' + esc(task.cross_review_verdict) + ' — ' + esc(task.cross_review_notes) + '</p>' : '') +
        (task.escalation_reason ? '<p style="color:var(--red)"><strong>熔断原因：</strong>' + esc(task.escalation_reason) + '</p>' : '') +
        (task.lead_ruling ? '<p><strong>裁决结论：</strong>' + esc(task.lead_ruling) + '</p>' : '') +
        (shots.length
          ? '<div><strong>截图验收证据：</strong><div class="shot-grid">' +
              shots.map(s =>
                '<div class="shot-item">' +
                  '<img src="' + esc(buildArtifactUrl(state.projectId, s)) + '" alt="' + esc(s) + '" loading="lazy" />' +
                  '<span class="mono muted">' + esc(s) + '</span>' +
                '</div>'
              ).join('') +
            '</div></div>'
          : '') +
        '<div class="op-box">' +
          '<strong>任务交接留言流（Thread · CAS v' + esc(task.version || 1) + '）</strong>' +
          (comments.length
            ? comments.map(c => '<div class="muted"><strong style="color:var(--text)">' + esc(c.author_role) + '</strong> (v' + esc(c.task_version) + ' · ' + esc(c.created_at) + '): ' + esc(c.body) + '</div>').join('')
            : '<div class="muted">暂无留言</div>') +
          '<div class="controls">' +
            '<input id="dlgCommentInput" placeholder="补充交接说明（带版本乐观锁保护）" style="flex:1;min-width:220px" />' +
            '<button id="dlgCommentBtn" class="primary sm">发送留言</button>' +
          '</div>' +
        '</div>' +
        (canOperate
          ? '<div class="op-box">' +
              '<strong>人工干预控制台（同步写入审计流）</strong>' +
              '<div class="controls">' +
                '<select id="opReassign">' + roleOptions + '</select>' +
                '<input id="opReason" placeholder="填写解锁原因或人工裁决说明" style="flex:1;min-width:220px" />' +
              '</div>' +
              '<div class="controls">' +
                '<button id="opForceUnlockBtn" class="warn">强制解锁卡死单</button>' +
                '<button id="opArbApproveBtn" class="success">人工裁决通过（解封复工）</button>' +
                '<button id="opArbRejectBtn" class="danger">人工裁决打回（作废取消）</button>' +
              '</div>' +
            '</div>'
          : '') +
        '<div style="margin-top:10px"><strong>验证证据 (JSON)：</strong><pre>' + esc(JSON.stringify(task.evidence || {}, null, 2)) + '</pre></div>';

      dlg.showModal();
      document.getElementById('closeDlgBtn').onclick = () => dlg.close();

      document.getElementById('dlgCommentBtn').onclick = async () => {
        const body = document.getElementById('dlgCommentInput').value.trim();
        if (!body) return;
        try {
          await api('/api/projects/' + encodeURIComponent(state.projectId) + '/tasks/' + encodeURIComponent(task.id) + '/comments', {
            method: 'POST',
            body: JSON.stringify({ body, expected_version: task.version || 1 }),
          });
          dlg.close();
          showToast('留言已保存');
          await loadBoard();
        } catch (err) {
          showToast(err.message, true);
        }
      };

      const forceBtn = document.getElementById('opForceUnlockBtn');
      const arbApproveBtn = document.getElementById('opArbApproveBtn');
      const arbRejectBtn = document.getElementById('opArbRejectBtn');

      if (forceBtn) {
        forceBtn.onclick = async () => {
          try {
            const reassign_role = document.getElementById('opReassign').value || null;
            const reason = document.getElementById('opReason').value.trim() || '看板人工强制解锁';
            await api('/api/projects/' + encodeURIComponent(state.projectId) + '/tasks/' + encodeURIComponent(task.id) + '/force-unlock', {
              method: 'POST',
              body: JSON.stringify({ reason, reassign_role, reset_retries: true }),
            });
            dlg.close();
            showToast('已强制解锁 ' + task.id);
            await loadProjects();
          } catch (err) {
            showToast(err.message, true);
          }
        };
      }

      if (arbApproveBtn) {
        arbApproveBtn.onclick = async () => {
          try {
            const reassign_role = document.getElementById('opReassign').value || null;
            const ruling = document.getElementById('opReason').value.trim() || '看板人工裁决解封复工';
            await api('/api/projects/' + encodeURIComponent(state.projectId) + '/tasks/' + encodeURIComponent(task.id) + '/arbitrate', {
              method: 'POST',
              body: JSON.stringify({ decision: 'approve_unblock', ruling, reassign_role, reset_retries: true }),
            });
            dlg.close();
            showToast('已人工裁决解封 ' + task.id);
            await loadProjects();
          } catch (err) {
            showToast(err.message, true);
          }
        };
      }

      if (arbRejectBtn) {
        arbRejectBtn.onclick = async () => {
          try {
            const ruling = document.getElementById('opReason').value.trim() || '看板人工打回作废';
            await api('/api/projects/' + encodeURIComponent(state.projectId) + '/tasks/' + encodeURIComponent(task.id) + '/arbitrate', {
              method: 'POST',
              body: JSON.stringify({ decision: 'reject_cancel', ruling }),
            });
            dlg.close();
            showToast('已人工打回作废 ' + task.id);
            await loadProjects();
          } catch (err) {
            showToast(err.message, true);
          }
        };
      }
    }

    document.getElementById('newProjBtn').addEventListener('click', () => openProvisionDialog());
    document.getElementById('addCustomRoleBtn').addEventListener('click', () => openCustomMemberDialog());
    document.getElementById('delProjBtn').addEventListener('click', async () => {
      if (!state.projectId) return showToast('当前没有选中的项目', true);
      const cur = state.projects.find(p => p.project_id === state.projectId);
      const dlg = document.getElementById('memberDialog');
      dlg.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">' +
          '<strong style="font-size:16px">确认从 Team-Hub 移除项目「' + esc(cur?.name || state.projectId) + '」？</strong>' +
          '<button id="closeDelPBtn">取消</button>' +
        '</div>' +
        '<div style="display:flex;flex-direction:column;gap:10px">' +
          '<div class="muted">仅移除 Team-Hub 记录与本地 SQLite 账本，绝不会删除你的 Git 源代码仓库。</div>' +
          '<label style="display:flex;align-items:center;gap:6px"><input type="checkbox" id="delPWorktrees" checked />同时清理残留的团队工作区目录</label>' +
          '<div class="controls">' +
            '<button id="confirmDelPBtn" class="danger">确认删除项目</button>' +
          '</div>' +
        '</div>';
      dlg.showModal();
      document.getElementById('closeDelPBtn').onclick = () => dlg.close();
      document.getElementById('confirmDelPBtn').onclick = async () => {
        try {
          const delete_worktrees = Boolean(document.getElementById('delPWorktrees')?.checked);
          await api('/api/projects/' + encodeURIComponent(state.projectId), {
            method: 'DELETE',
            body: JSON.stringify({ delete_worktrees }),
          });
          state.projectId = null;
          dlg.close();
          showToast('已移除项目');
          await loadProjects();
        } catch (err) {
          showToast(err.message, true);
        }
      };
    });
    document.getElementById('saveTokenBtn').addEventListener('click', () => {
      state.token = document.getElementById('tokenInput').value.trim();
      try { sessionStorage.setItem('team_hub_token', state.token); } catch {}
      loadProjects().catch(err => showToast(err.message, true));
    });
    document.getElementById('projectSelect').addEventListener('change', (e) => {
      state.projectId = e.target.value;
      state.epicId = '';
      loadBoard().catch(err => showToast(err.message, true));
    });
    document.getElementById('epicSelect').addEventListener('change', (e) => {
      state.epicId = e.target.value;
      loadBoard().catch(err => showToast(err.message, true));
    });
    document.getElementById('refreshBtn').addEventListener('click', () => loadProjects().catch(err => showToast(err.message, true)));
    document.getElementById('syncDepsBtn').addEventListener('click', async () => {
      if (!state.projectId) return showToast('请先选择项目', true);
      try {
        const res = await api('/api/projects/' + encodeURIComponent(state.projectId) + '/sync-deps', {
          method: 'POST',
          body: '{}',
        });
        showToast('依赖同步完成：' + res.worktree_count + ' 个工作区，新增复用 ' + res.total_linked + ' 处');
        await loadBoard();
      } catch (err) {
        showToast(err.message, true);
      }
    });
    document.getElementById('sweepBtn').addEventListener('click', async () => {
      if (!state.projectId) return;
      try {
        const res = await api('/api/projects/' + encodeURIComponent(state.projectId) + '/sweep', { method: 'POST', body: '{}' });
        showToast('租约回收完成：' + (res.reclaimed?.length || 0) + ' 个');
        await loadBoard();
      } catch (err) {
        showToast(err.message, true);
      }
    });
    document.querySelectorAll('.tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        state.activeTab = btn.dataset.tab;
        document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b === btn));
        ['board', 'decisions', 'events'].forEach(t => {
          document.getElementById('tab-' + t).hidden = t !== state.activeTab;
        });
      });
    });

    loadProjects().catch(err => {
      document.getElementById('healthDot').style.background = 'var(--red)';
      document.getElementById('tab-board').innerHTML = '<div class="empty">加载失败: ' + esc(err.message) + '</div>';
    });

    setInterval(() => {
      const anyDialogOpen =
        document.getElementById('taskDialog').open ||
        document.getElementById('provisionDialog').open ||
        document.getElementById('memberDialog').open;
      if (!document.hidden && !anyDialogOpen) {
        loadProjects().catch(() => {});
      }
    }, 4000);
  </script>
</body>
</html>
`;

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Team-Hub-Token',
  };
}

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    ...corsHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(payload);
}

function sendHtml(res, html) {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy':
      "default-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:;",
  });
  res.end(html);
}

function constantTimeEquals(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function checkAuth(req, url, expectedToken) {
  if (!expectedToken) return true;
  const authHeader = String(req.headers.authorization || '').trim();
  const bearer = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const xHeader = String(req.headers['x-team-hub-token'] || '').trim();
  const queryToken = String(url.searchParams.get('token') || '').trim();

  const candidate = bearer || xHeader || queryToken;
  if (!candidate) return false;
  return constantTimeEquals(candidate, expectedToken);
}

async function parseJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 256 KiB limit.');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, 'INVALID_JSON', 'Request body must be a JSON object.');
    }
    return parsed;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'INVALID_JSON', `Malformed JSON body: ${err.message}`);
  }
}

/**
 * Collects canonical realpaths of ALL valid worktrees belonging to a registered project.
 */
function collectAllowedWorktreeRoots(project) {
  const roots = new Set();
  const addReal = (p) => {
    if (!p || typeof p !== 'string') return;
    try {
      const real = fs.realpathSync(p);
      if (fs.statSync(real).isDirectory()) roots.add(real);
    } catch {
      // ignore non-existent paths
    }
  };

  addReal(project.repo_root);
  for (const wt of Object.values(project.worktrees || {})) {
    addReal(wt);
  }

  // Also discover all active Git linked worktrees from `<git_common_dir>/worktrees/*/gitdir`
  if (project.git_common_dir) {
    const wtMetaDir = path.join(project.git_common_dir, 'worktrees');
    if (fs.existsSync(wtMetaDir)) {
      try {
        for (const name of fs.readdirSync(wtMetaDir)) {
          const gitdirFile = path.join(wtMetaDir, name, 'gitdir');
          if (fs.existsSync(gitdirFile)) {
            const dotGitPath = fs.readFileSync(gitdirFile, 'utf8').trim();
            addReal(path.dirname(dotGitPath));
          }
        }
      } catch {
        // ignore unreadable metadata
      }
    }
  }
  return [...roots];
}

function isInsideRoot(targetPath, rootPath) {
  const normalizedRoot = rootPath.endsWith(path.sep) ? rootPath : `${rootPath}${path.sep}`;
  return targetPath.startsWith(normalizedRoot);
}

/**
 * Resolves and validates an image artifact path strictly inside a project's legitimate worktrees.
 * Blocks `/etc/passwd`, `../../etc/passwd`, symlink escapes, and non-image files with 403/400.
 */
function resolveSafeArtifact(projectId, requestedPath, env) {
  if (!projectId || !requestedPath) {
    throw new HttpError(400, 'INVALID_INPUT', 'Both project_id and path query parameters are required.');
  }
  if (requestedPath.includes('\0')) {
    throw new HttpError(400, 'INVALID_INPUT', 'Null bytes are forbidden in artifact path.');
  }

  const reg = readRegistry(env);
  const project = reg.projects?.[projectId];
  if (!project) {
    throw new HttpError(404, 'NOT_FOUND', `Project "${projectId}" not found.`);
  }

  const allowedRoots = collectAllowedWorktreeRoots(project);
  if (allowedRoots.length === 0) {
    throw new HttpError(403, 'FORBIDDEN', 'No valid worktree directories registered for project.');
  }

  // First check extension early on requested path only after verifying containment, so path traversal
  // always returns 403 even if targeting `/etc/passwd` or non-existent outside paths.
  let candidateFile = null;
  if (path.isAbsolute(requestedPath)) {
    const resolvedAbs = path.resolve(requestedPath);
    if (!allowedRoots.some((root) => isInsideRoot(resolvedAbs, root))) {
      throw new HttpError(403, 'FORBIDDEN', 'Artifact path escapes allowed project worktrees.');
    }
    candidateFile = resolvedAbs;
  } else {
    // Check relative path against allowed roots; reject any traversal outside all roots with 403
    let anyInside = false;
    for (const root of allowedRoots) {
      const resolved = path.resolve(root, requestedPath);
      if (!isInsideRoot(resolved, root)) continue;
      anyInside = true;
      if (fs.existsSync(resolved)) {
        candidateFile = resolved;
        break;
      }
    }
    if (!anyInside) {
      throw new HttpError(403, 'FORBIDDEN', 'Path traversal outside allowed project worktrees is forbidden.');
    }
    if (!candidateFile) {
      throw new HttpError(404, 'NOT_FOUND', 'Artifact file not found inside project worktrees.');
    }
  }

  if (!fs.existsSync(candidateFile)) {
    throw new HttpError(404, 'NOT_FOUND', 'Artifact file not found.');
  }

  // Canonicalize via fs.realpathSync to defeat symlinks pointing outside the worktree
  let realTarget;
  try {
    realTarget = fs.realpathSync(candidateFile);
  } catch {
    throw new HttpError(404, 'NOT_FOUND', 'Artifact file could not be resolved.');
  }

  if (!allowedRoots.some((root) => isInsideRoot(realTarget, root))) {
    throw new HttpError(403, 'FORBIDDEN', 'Resolved artifact realpath escapes allowed project worktrees.');
  }

  const ext = path.extname(realTarget).toLowerCase();
  const mime = ALLOWED_IMAGE_MIME.get(ext);
  if (!mime) {
    throw new HttpError(
      403,
      'FORBIDDEN_FILE_TYPE',
      `Only raster image artifacts (${[...ALLOWED_IMAGE_MIME.keys()].join(', ')}) are permitted.`
    );
  }

  const stat = fs.statSync(realTarget);
  if (!stat.isFile()) {
    throw new HttpError(400, 'INVALID_INPUT', 'Artifact target is not a regular file.');
  }

  return { realTarget, mime, size: stat.size };
}

export function createWebServer({ env = process.env } = {}) {
  const expectedToken = env && env.TEAM_HUB_TOKEN ? String(env.TEAM_HUB_TOKEN).trim() : '';

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      // Priority 1: Always allow CORS OPTIONS preflight with 204 BEFORE authentication
      if (method === 'OPTIONS') {
        res.writeHead(204, {
          ...corsHeaders(),
          'Access-Control-Max-Age': '600',
        });
        res.end();
        return;
      }

      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        return sendHtml(res, DASHBOARD_HTML);
      }

      // Priority 2: Authenticate all /api/* routes when TEAM_HUB_TOKEN is configured
      if (pathname.startsWith('/api/') && !checkAuth(req, url, expectedToken)) {
        return sendJson(res, 401, {
          error: { code: 'UNAUTHORIZED', message: 'Valid TEAM_HUB_TOKEN is required.' },
        });
      }

      if (method === 'GET' && pathname === '/api/health') {
        const driver = await loadSqliteDriver();
        const projects = listRegisteredProjects(env);
        return sendJson(res, 200, {
          ok: true,
          name: 'team-hub-daemon',
          version: '1.0.0',
          driver: driver.name,
          auth_enabled: Boolean(expectedToken),
          utc_now: utcNow(),
          project_count: projects.length,
        });
      }

      if (method === 'GET' && pathname === '/api/catalog') {
        const forceRefresh = url.searchParams.get('refresh') === '1';
        const catalog = await discoverRuntimeCatalog({ forceRefresh, env });
        return sendJson(res, 200, catalog);
      }

      if (method === 'GET' && pathname === '/api/mcp-status') {
        const mcpStatus = await inspectRunningMcpProcesses({ env });
        return sendJson(res, 200, mcpStatus);
      }

      if (method === 'POST' && pathname === '/api/mcp-restart-stale') {
        await parseJsonBody(req);
        const result = await restartStaleMcpProcesses({ env });
        return sendJson(res, 200, result);
      }

      if (method === 'GET' && pathname === '/api/artifact') {
        const projectId = url.searchParams.get('project_id') || '';
        const reqPath = url.searchParams.get('path') || '';
        const artifact = resolveSafeArtifact(projectId, reqPath, env);
        const bytes = fs.readFileSync(artifact.realTarget);
        res.writeHead(200, {
          ...corsHeaders(),
          'Content-Type': artifact.mime,
          'Content-Length': String(bytes.length),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'",
        });
        res.end(bytes);
        return;
      }

      if (method === 'GET' && pathname === '/api/sessions') {
        const projectId = url.searchParams.get('project_id') || null;
        const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'project';
        const includeEmpty = url.searchParams.get('include_empty') === 'true';
        const resData = await listManagedOrcaSessions({
          projectId,
          scope,
          includeEmpty,
          env,
        });
        return sendJson(res, 200, resData);
      }

      if (method === 'POST' && pathname === '/api/sessions/delete') {
        const body = await parseJsonBody(req);
        const resData = await permanentlyDeleteClosedSession({
          sessionId: body.session_id,
          env,
        });
        return sendJson(res, 200, resData);
      }

      if (method === 'POST' && pathname === '/api/sessions/bulk-clean') {
        const body = await parseJsonBody(req);
        const resData = await bulkCleanClosedSessions({
          projectId: body.project_id || null,
          scope: body.scope === 'all' ? 'all' : 'project',
          env,
        });
        return sendJson(res, 200, resData);
      }

      if (method === 'GET' && pathname === '/api/projects') {
        const projects = listRegisteredProjects(env);
        const enriched = [];
        for (const p of projects) {
          try {
            const snap = await getProjectBoardById(p.project_id, {
              includeEvents: false,
              sweep: false,
              env,
            });
            enriched.push({
              ...p,
              counts: snap.counts,
              epic_count: snap.epics.length,
              needs_lead_count: snap.escalations.length,
            });
          } catch {
            enriched.push({ ...p, counts: null, epic_count: 0, needs_lead_count: 0 });
          }
        }
        return sendJson(res, 200, { utc_now: utcNow(), projects: enriched });
      }

      if (method === 'POST' && pathname === '/api/projects/provision') {
        const body = await parseJsonBody(req);
        const result = await provisionGitTeamProject({
          repoPath: body.repo_path,
          worktreesBase: body.worktrees_base || null,
          baseBranch: body.base_branch || null,
          templateId: body.template_id || 'web_site',
          roles: body.roles,
          defaultAgent: body.default_agent || 'antigravity',
          defaultModel: body.default_model ?? '',
          defaultEffort: body.default_effort ?? '',
          defaultSurface: body.default_surface || 'chat',
          actorSource: 'web_board',
          env,
        });
        return sendJson(res, 200, result);
      }

      const addMemberMatch = pathname.match(/^\/api\/projects\/([^/]+)\/members$/);
      if (method === 'POST' && addMemberMatch) {
        const body = await parseJsonBody(req);
        const projectId = decodeURIComponent(addMemberMatch[1]);
        const result = await addGitMemberToProject({
          projectId,
          role: body.role,
          label: body.label || null,
          description: body.description ?? null,
          manualOnly: body.manual_only ?? false,
          requiresScreenshot: body.requires_screenshot ?? false,
          preferredAgent: body.preferred_agent || 'antigravity',
          preferredModel: body.preferred_model ?? '',
          preferredEffort: body.preferred_effort ?? '',
          preferredSurface: body.preferred_surface || 'chat',
          baseBranch: body.base_branch || null,
          notes: body.notes ?? null,
          actorSource: 'web_board',
          env,
        });
        return sendJson(res, 200, result);
      }

      const deleteProjectMatch = pathname.match(/^\/api\/projects\/([^/]+)(?:\/delete)?$/);
      if (
        deleteProjectMatch &&
        (method === 'DELETE' || (method === 'POST' && pathname.endsWith('/delete')))
      ) {
        const body = await parseJsonBody(req);
        const projectId = decodeURIComponent(deleteProjectMatch[1]);
        const result = await deleteTeamProject({
          projectId,
          deleteWorktrees: Boolean(body.delete_worktrees),
          env,
        });
        return sendJson(res, 200, result);
      }

      const deleteMemberMatch = pathname.match(/^\/api\/projects\/([^/]+)\/members\/([^/]+)(?:\/delete)?$/);
      if (
        deleteMemberMatch &&
        (method === 'DELETE' || (method === 'POST' && pathname.endsWith('/delete')))
      ) {
        const body = await parseJsonBody(req);
        const projectId = decodeURIComponent(deleteMemberMatch[1]);
        const role = decodeURIComponent(deleteMemberMatch[2]);
        const result = await removeMemberFromProject({
          projectId,
          role,
          deleteWorktree: body.delete_worktree !== false,
          actorSource: 'web_board',
          env,
        });
        return sendJson(res, 200, result);
      }

      const updateMemberMatch = pathname.match(/^\/api\/projects\/([^/]+)\/members\/([^/]+)$/);
      if (method === 'POST' && updateMemberMatch) {
        const body = await parseJsonBody(req);
        const projectId = decodeURIComponent(updateMemberMatch[1]);
        const role = decodeURIComponent(updateMemberMatch[2]);
        const result = await updateMemberProfile({
          projectId,
          role,
          label: body.label ?? null,
          description: body.description ?? null,
          preferredAgent: body.preferred_agent || null,
          preferredModel: body.preferred_model ?? null,
          preferredEffort: body.preferred_effort ?? null,
          preferredSurface: body.preferred_surface || null,
          manualOnly: body.manual_only ?? null,
          requiresScreenshot: body.requires_screenshot ?? null,
          chatChannel: body.chat_channel ?? null,
          webChatUrl: body.web_chat_url ?? null,
          notes: body.notes ?? null,
          enabled: body.enabled ?? null,
          actorRole: 'human',
          actorSource: 'web_board',
          env,
        });
        return sendJson(res, 200, result);
      }

      const commentMatch = pathname.match(/^\/api\/projects\/([^/]+)\/tasks\/([^/]+)\/comments$/);
      if (method === 'POST' && commentMatch) {
        const body = await parseJsonBody(req);
        const projectId = decodeURIComponent(commentMatch[1]);
        const taskId = decodeURIComponent(commentMatch[2]);
        const result = await humanAddTaskComment({
          projectId,
          taskId,
          body: body.body,
          expectedVersion: body.expected_version ?? null,
          actorSource: 'web_board',
          env,
        });
        return sendJson(res, 200, result);
      }

      const boardMatch = pathname.match(/^\/api\/projects\/([^/]+)\/board$/);
      if (method === 'GET' && boardMatch) {
        const projectId = decodeURIComponent(boardMatch[1]);
        const epicId = url.searchParams.get('epic_id') || null;
        const sweep = url.searchParams.get('sweep') !== 'false';
        const board = await getProjectBoardById(projectId, {
          epicId,
          sweep,
          includeEvents: true,
          eventLimit: 60,
          env,
        });
        if (Array.isArray(board.members) && board.members.length > 0) {
          const latestMcpMtimeMs = getLatestMcpSourceMtimeMs();
          const sids = board.members.map((m) => m.orca_chat_session_id).filter(Boolean);
          const recMap = lookupOrcaSessionRecordsBatch(sids, { env });
          for (const m of board.members) {
            const rec = m.orca_chat_session_id ? recMap.get(m.orca_chat_session_id) || null : null;
            m.primary_session_info = m.orca_chat_session_id
              ? {
                  session_id: m.orca_chat_session_id,
                  short_id: String(m.orca_chat_session_id).slice(0, 8),
                  native_id: rec?.adopted_native_id || null,
                  title: rec?.title || m.label || m.role,
                  last_used_at: m.orca_chat_last_used_at || rec?.last_activity_at || null,
                  exists_in_orca: Boolean(rec),
                  tab_open: Boolean(rec?.tab_open),
                  tab_closed: !Boolean(rec?.tab_open),
                }
              : null;
            m.config_drift = computeMemberConfigDrift(m, {
              latestMcpSourceMtimeMs: latestMcpMtimeMs,
              sessionRecord: rec,
            });
            const provider = String(rec?.provider || m.preferred_agent || '').toLowerCase();
            const usage =
              provider === 'antigravity' && rec?.adopted_native_id
                ? readAntigravityTranscriptUsage(rec.adopted_native_id, {
                    accountHome: rec.account_home,
                    env,
                  })
                : null;
            m.current_k = usage?.available ? usage.current_k : null;
          }
        }
        return sendJson(res, 200, board);
      }

      const syncDepsMatch = pathname.match(/^\/api\/projects\/([^/]+)\/sync-deps$/);
      if (method === 'POST' && syncDepsMatch) {
        const body = await parseJsonBody(req);
        const projectId = decodeURIComponent(syncDepsMatch[1]);
        const result = await syncProjectDependencies({
          projectId,
          mode: body.mode ?? null,
          paths: Array.isArray(body.paths) ? body.paths : null,
          saveConfig: Boolean(body.save_config),
          actorSource: 'web_board',
          env,
        });
        return sendJson(res, 200, result);
      }

      const sweepMatch = pathname.match(/^\/api\/projects\/([^/]+)\/sweep$/);
      if (method === 'POST' && sweepMatch) {
        await parseJsonBody(req);
        const projectId = decodeURIComponent(sweepMatch[1]);
        const result = await sweepProjectLeasesById(projectId, { env });
        return sendJson(res, 200, result);
      }

      const unlockMatch = pathname.match(/^\/api\/projects\/([^/]+)\/tasks\/([^/]+)\/force-unlock$/);
      if (method === 'POST' && unlockMatch) {
        const body = await parseJsonBody(req);
        const projectId = decodeURIComponent(unlockMatch[1]);
        const taskId = decodeURIComponent(unlockMatch[2]);
        const result = await humanForceUnlockTask({
          projectId,
          taskId,
          reason: body.reason || 'Web board manual force unlock',
          reassignRole: body.reassign_role || null,
          resetRetries: body.reset_retries !== false,
          actorSource: 'web_board',
          env,
        });
        return sendJson(res, 200, result);
      }

      const arbMatch = pathname.match(/^\/api\/projects\/([^/]+)\/tasks\/([^/]+)\/arbitrate$/);
      if (method === 'POST' && arbMatch) {
        const body = await parseJsonBody(req);
        const projectId = decodeURIComponent(arbMatch[1]);
        const taskId = decodeURIComponent(arbMatch[2]);
        const result = await humanArbitrateTask({
          projectId,
          taskId,
          decision: body.decision,
          ruling: body.ruling,
          reassignRole: body.reassign_role || null,
          resetRetries: body.reset_retries !== false,
          actorSource: 'web_board',
          env,
        });
        return sendJson(res, 200, result);
      }

      const epicReviewMatch = pathname.match(/^\/api\/projects\/([^/]+)\/epics\/([^/]+)\/review$/);
      if (method === 'POST' && epicReviewMatch) {
        const body = await parseJsonBody(req);
        const projectId = decodeURIComponent(epicReviewMatch[1]);
        const epicId = decodeURIComponent(epicReviewMatch[2]);
        const result = await humanReviewEpic({
          projectId,
          epicId,
          verdict: body.verdict,
          note: body.note || '',
          finalCommitSha: body.final_commit_sha || null,
          actorSource: 'web_board',
          env,
        });
        return sendJson(res, 200, result);
      }

      return sendJson(res, 404, {
        error: { code: 'NOT_FOUND', message: `No route: ${method} ${pathname}` },
      });
    } catch (err) {
      if (err instanceof HttpError) {
        return sendJson(res, err.status, {
          error: { code: err.code, message: err.message },
        });
      }
      const status =
        err instanceof TeamHubError
          ? err.code === 'NOT_FOUND'
            ? 404
            : err.code === 'INVALID_INPUT' || err.code === 'INVALID_STATE'
              ? 400
              : err.code === 'PERMISSION_DENIED'
                ? 403
                : 400
          : 500;
      return sendJson(res, status, {
        error: {
          code: err?.code || 'INTERNAL_ERROR',
          message: err?.message || String(err),
        },
      });
    }
  });
}

export async function startWebServer({
  host,
  port,
  env = process.env,
} = {}) {
  const effectiveHost = host || env.HOST || env.TEAM_HUB_HOST || '127.0.0.1';
  const effectivePort =
    port !== undefined ? port : Number(env.PORT || env.TEAM_HUB_PORT || 3888);

  const server = createWebServer({ env });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(effectivePort, effectiveHost, resolve);
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : effectivePort;
  const url = `http://${effectiveHost}:${actualPort}`;
  console.error(`[team-hub-daemon] Listening on ${url}`);
  return { server, host: effectiveHost, port: actualPort, url };
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const portArgIdx = process.argv.indexOf('--port');
  const cliPort =
    portArgIdx >= 0 && process.argv[portArgIdx + 1]
      ? Number(process.argv[portArgIdx + 1])
      : undefined;

  startWebServer(cliPort !== undefined ? { port: cliPort } : {}).catch((err) => {
    console.error('[team-hub-daemon] Failed to start:', err.message);
    process.exit(1);
  });

  const cleanup = () => {
    closeAllDbs();
    process.exit(0);
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}
