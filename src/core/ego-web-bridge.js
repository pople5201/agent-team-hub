import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Strictly Human-Initiated Ego Browser Bridge for Optional Backup Web Chat (`web_ego`).
 *
 * Design & Safety Invariants:
 * - ZERO `console.log` calls (Stdio MCP zero-pollution rule).
 * - NEVER called automatically by background timers; ONLY invoked on explicit human button clicks.
 * - NEVER touches system clipboard (uses `keyboard.insertText`, never `paste`).
 * - NEVER closes user tabs (always calls `release()` + `finish({ keep: "all" })` inside `finally`).
 * - Refuses to send if the target web chat is currently generating or has an unsent user draft.
 */

export const SUPPORTED_WEB_CHAT_HOSTS = Object.freeze([
  'gemini.google.com',
  'aistudio.google.com',
  'chatgpt.com',
  'claude.ai',
  'grok.com',
  'chat.deepseek.com',
]);

export const DEDICATED_WEB_LEAD_SPACE_NAME = 'team-hub-gemini-leads';

export function findEgoBrowserBin(env = process.env) {
  if (env?.EGO_BROWSER_COMMAND && String(env.EGO_BROWSER_COMMAND).trim()) {
    return String(env.EGO_BROWSER_COMMAND).trim();
  }
  const candidates = [
    path.join(os.homedir(), '.local', 'bin', 'ego-browser'),
    '/opt/homebrew/bin/ego-browser',
    '/usr/local/bin/ego-browser',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'ego-browser';
}

export function normalizeWebChatUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return trimmed.replace(/[?#].*$/, '').replace(/\/+$/, '');
  }
}

export function detectWebChatPlatform(rawUrl) {
  try {
    const host = new URL(String(rawUrl || '')).hostname.toLowerCase();
    if (host.includes('gemini.google.com')) return 'Gemini';
    if (host.includes('aistudio.google.com')) return 'AI Studio';
    if (host.includes('chatgpt.com')) return 'ChatGPT';
    if (host.includes('claude.ai')) return 'Claude';
    if (host.includes('grok.com')) return 'Grok';
    if (host.includes('deepseek.com')) return 'DeepSeek';
    return host || 'Web';
  } catch {
    return 'Web';
  }
}

export function isSupportedWebChatUrl(rawUrl) {
  try {
    const host = new URL(String(rawUrl || '')).hostname.toLowerCase();
    return SUPPORTED_WEB_CHAT_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

/**
 * Selects the best matching open Ego tab for a role's optional `targetUrl`.
 * Exported for pure unit testing.
 */
export function selectBestMatchingWebTab(tabs, targetUrl = '', { excludeUrls = [] } = {}) {
  const list = Array.isArray(tabs) ? tabs.filter((t) => t && t.url) : [];
  if (list.length === 0) return null;

  const cleanTarget = String(targetUrl || '').trim();
  if (cleanTarget) {
    const exact = list.find((t) => t.url === cleanTarget);
    if (exact) return exact;
    const normTarget = normalizeWebChatUrl(cleanTarget);
    if (normTarget) {
      const byNorm = list.find((t) => normalizeWebChatUrl(t.url) === normTarget);
      if (byNorm) return byNorm;
      const byPrefix = list.find((t) => normalizeWebChatUrl(t.url).startsWith(normTarget));
      if (byPrefix) return byPrefix;
    }
    return null;
  }

  // No URL pinned: exclude URLs already bound to other projects/roles so projects never crosstalk.
  const excludedSet = new Set(
    (Array.isArray(excludeUrls) ? excludeUrls : [])
      .map((u) => normalizeWebChatUrl(u))
      .filter(Boolean)
  );
  const candidates = excludedSet.size > 0
    ? list.filter((t) => !excludedSet.has(normalizeWebChatUrl(t.url)))
    : list;
  if (candidates.length === 0) return null;

  // Prefer an active Gemini conversation tab (`/app/<id>`).
  // If multiple distinct unpinned Gemini conversations are open, refuse to guess!
  const geminiConv = candidates.filter(
    (t) =>
      /gemini\.google\.com\/(u\/\d+\/)?app\/[a-z0-9]+/i.test(t.url)
  );
  if (geminiConv.length === 1) return geminiConv[0];
  if (geminiConv.length > 1) return null;
  const anyGemini = candidates.filter((t) => /gemini\.google\.com/i.test(t.url));
  if (anyGemini.length === 1) return anyGemini[0];
  if (anyGemini.length > 1) return null;
  const anySupported = candidates.filter((t) => isSupportedWebChatUrl(t.url));
  if (anySupported.length === 1) return anySupported[0];
  return null;
}

/**
 * Builds a concise, actionable Chinese report message to push into the web backup chat.
 */
export function buildWebChatPushMessage({
  projectName,
  role,
  label,
  worktreePath,
  bundle = null,
  board = null,
  customNote = '',
} = {}) {
  const parts = [];
  const roleLabel = label || role || '总负责人';
  parts.push(`【Team-Hub 汇报同步 · ${projectName || '当前项目'} · ${roleLabel}】`);

  if (customNote && String(customNote).trim()) {
    parts.push(`业主附言：${String(customNote).trim()}`);
  }

  if (bundle && bundle.body && String(bundle.body).trim()) {
    const cleanBody = String(bundle.body).trim().slice(0, 1800);
    parts.push(`本次待处理事件（共 ${bundle.count || 1} 条）：\n${cleanBody}`);
  } else if (board) {
    const c = board.counts || {};
    const ep = Array.isArray(board.epics) && board.epics.length > 0 ? board.epics[0] : null;
    const summaryLines = [
      `当前看板统计：进行中 ${c.IN_PROGRESS || 0} · 待验收 ${c.IN_REVIEW || 0} · 已合并 ${c.MERGED || 0} · 待裁决 ${c.NEEDS_LEAD || 0}`,
    ];
    if (ep) {
      summaryLines.push(`最新 Epic：${ep.id}（${ep.status}）${ep.title || ''}`);
    }
    const escalations = (board.tasks || []).filter((t) => t.status === 'NEEDS_LEAD');
    if (escalations.length > 0) {
      summaryLines.push(
        `待裁决工单：${escalations.map((t) => `${t.id} ${t.title || ''}`).join('；')}`
      );
    }
    parts.push(summaryLines.join('\n'));
  }

  if (worktreePath) {
    parts.push(
      `请先调用 team-hub.team_status(worktree_path="${worktreePath}", claimed_role="${role}") 核对最新账本状态后，按职责给出汇报、裁决或终审意见。`
    );
  } else {
    parts.push('请先调用 team-hub.team_status 核对最新账本状态后处理。');
  }

  return parts.join('\n\n');
}

async function runEgoNodeScript(script, { env = process.env, timeoutMs = 25_000 } = {}) {
  const bin = findEgoBrowserBin(env);
  const { stdout, stderr } = await execFileAsync(bin, ['nodejs', '-e', script], {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    env,
  });
  const marker = '__TEAM_HUB_EGO_JSON__';
  const combined = `${String(stdout || '')}\n${String(stderr || '')}`;
  const lines = combined.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const idx = lines[i].indexOf(marker);
    if (idx !== -1) {
      return JSON.parse(lines[i].slice(idx + marker.length));
    }
  }
  throw new Error(
    `ego-browser did not return structured JSON output. stderr=${String(stderr || '').trim().slice(0, 300)}`
  );
}

/**
 * Lists open AI web chat tabs across Ego Browser spaces (strictly read-only, never closes tabs).
 * ONLY call on explicit human click (e.g. "读取 Ego 网页标签").
 */
export async function listOpenEgoWebChatTabs({ env = process.env } = {}) {
  const script = `
const HOSTS = ${JSON.stringify(SUPPORTED_WEB_CHAT_HOSTS)};
function isSupported(u) {
  try {
    const h = new URL(String(u || "")).hostname.toLowerCase();
    return HOSTS.some(x => h === x || h.endsWith("." + x));
  } catch { return false; }
}
const spaces = await listTaskSpaces();
const found = [];
for (const sp of spaces) {
  let task = null;
  let claimedUserSpace = false;
  try {
    if (sp.ownership === "user") {
      task = await claimTaskSpace(sp.id);
      claimedUserSpace = true;
    } else if (sp.ownership === "agentDelegatedToUser") {
      task = await takeOverTaskSpace(sp.id);
      claimedUserSpace = true;
    } else {
      task = await taskSpace(sp.id);
    }
    const tabs = await task.tabs();
    for (const t of tabs) {
      if (t.url && isSupported(t.url)) {
        found.push({
          space_id: sp.id,
          space_name: sp.name || (sp.id === 0 ? "个人空间" : "Space " + sp.id),
          url: t.url,
          title: t.title || t.url,
        });
      }
    }
  } catch (err) {
    // skip unreachable space
  } finally {
    if (task && claimedUserSpace) {
      await task.finish({ keep: "all" }).catch(() => {});
    }
  }
}
process.stdout.write("__TEAM_HUB_EGO_JSON__" + JSON.stringify({ tabs: found }) + "\\n");
`;
  const res = await runEgoNodeScript(script, { env, timeoutMs: 20_000 });
  return (res.tabs || []).map((t) => ({
    ...t,
    platform: detectWebChatPlatform(t.url),
    normalized_url: normalizeWebChatUrl(t.url),
  }));
}

/**
 * Pushes ONE message into a matching open web chat tab in Ego Browser.
 * - When `backgroundAuto: true`, strictly targets ONLY the dedicated named space
 *   (`team-hub-gemini-leads` by default), NEVER claims personal Space 0 (`id === 0`),
 *   and immediately yields if the user paused/took over the space (`agentDelegatedToUser`).
 * - Always checks busy/generating state & unsent draft before typing.
 * - Uses `keyboard.insertText` + trusted `keyboard.press("Enter")` (never touches macOS clipboard
 *   and ensures MCP-SuperAssistant-G's trusted Enter turn-tracker registers the turn).
 * - Always releases page & calls `finish({ keep: "all" })` in `finally` so zero tabs close.
 */
export async function pushMessageToEgoWebChat({
  targetUrl = '',
  message,
  allowDraftOverwrite = false,
  excludeUrls = [],
  backgroundAuto = false,
  dedicatedSpaceName = DEDICATED_WEB_LEAD_SPACE_NAME,
  env = process.env,
} = {}) {
  const cleanMsg = String(message || '').trim();
  if (!cleanMsg) {
    throw new Error('推送消息内容不能为空。');
  }
  const cleanTarget = String(targetUrl || '').trim();
  if (backgroundAuto && !cleanTarget) {
    return {
      sent: false,
      reason: 'auto_push_requires_pinned_url',
      error: '全自动网页推送要求先绑定本项目专属链接（防串台）。',
    };
  }
  const normalizedExcludes = (Array.isArray(excludeUrls) ? excludeUrls : [])
    .map((u) => normalizeWebChatUrl(u))
    .filter(Boolean);

  const script = `
const TARGET_URL = ${JSON.stringify(cleanTarget)};
const MESSAGE = ${JSON.stringify(cleanMsg)};
const ALLOW_DRAFT = ${JSON.stringify(Boolean(allowDraftOverwrite))};
const BACKGROUND_AUTO = ${JSON.stringify(Boolean(backgroundAuto))};
const DEDICATED_SPACE_NAME = ${JSON.stringify(String(dedicatedSpaceName || DEDICATED_WEB_LEAD_SPACE_NAME))};
const EXCLUDE_URLS = new Set(${JSON.stringify(normalizedExcludes)});
const HOSTS = ${JSON.stringify(SUPPORTED_WEB_CHAT_HOSTS)};

function normUrl(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    return u.origin + u.pathname.replace(/\\/+$/, "");
  } catch {
    return String(raw || "").trim().replace(/[?#].*$/, "").replace(/\\/+$/, "");
  }
}
function isSupported(u) {
  try {
    const h = new URL(String(u || "")).hostname.toLowerCase();
    return HOSTS.some(x => h === x || h.endsWith("." + x));
  } catch { return false; }
}
function pickTab(tabs, target) {
  if (target) {
    const exact = tabs.find(t => t.url === target);
    if (exact) return { tab: exact };
    const nt = normUrl(target);
    const byNorm = tabs.find(t => normUrl(t.url) === nt);
    if (byNorm) return { tab: byNorm };
    const byPre = tabs.find(t => normUrl(t.url).startsWith(nt));
    if (byPre) return { tab: byPre };
    return { tab: null };
  }
  const candidates = EXCLUDE_URLS.size > 0
    ? tabs.filter(t => !EXCLUDE_URLS.has(normUrl(t.url)))
    : tabs;
  const gemConv = candidates.filter(t => /gemini\\.google\\.com\\/(u\\/\\d+\\/)?app\\/[a-z0-9]+/i.test(t.url || ""));
  if (gemConv.length === 1) return { tab: gemConv[0] };
  if (gemConv.length > 1) return { tab: null, ambiguous: true, count: gemConv.length };
  const anyGem = candidates.filter(t => /gemini\\.google\\.com/i.test(t.url || ""));
  if (anyGem.length === 1) return { tab: anyGem[0] };
  if (anyGem.length > 1) return { tab: null, ambiguous: true, count: anyGem.length };
  const anySup = candidates.filter(t => isSupported(t.url));
  if (anySup.length === 1) return { tab: anySup[0] };
  if (anySup.length > 1) return { tab: null, ambiguous: true, count: anySup.length };
  return { tab: null };
}

const rawSpaces = await listTaskSpaces();
// Always prioritize dedicated named space first, other named spaces next, Space 0 last.
const orderedSpaces = [...rawSpaces].sort((a, b) => {
  const rank = (sp) => {
    if (sp.name && sp.name === DEDICATED_SPACE_NAME) return 0;
    if (sp.id !== 0 && sp.name) return 1;
    if (sp.id !== 0) return 2;
    return 3;
  };
  return rank(a) - rank(b);
});

// In backgroundAuto mode, STRICTLY restrict to dedicated named space(s) and NEVER claim personal Space 0!
const candidateSpaces = BACKGROUND_AUTO
  ? orderedSpaces.filter(sp => sp.id !== 0 && sp.name === DEDICATED_SPACE_NAME)
  : orderedSpaces;

let outcome = {
  sent: false,
  reason: BACKGROUND_AUTO ? "tab_not_found_in_dedicated_space" : "tab_not_found",
  error: BACKGROUND_AUTO
    ? ("未在专用空间 " + DEDICATED_SPACE_NAME + " 中找到目标网页标签（" + TARGET_URL + "）；为保护你的个人空间 0，后台自动推送不会接管空间 0，可点「📨 一键推送到网页」手动发。")
    : (TARGET_URL ? ("在 Ego 中未找到匹配的已打开网页标签（" + TARGET_URL + "），请先在 Ego 中打开该网页对话。") : "在 Ego 中未找到可唯一匹配的 Gemini / AI 网页对话标签，请先在「配置 / 记忆 → 🔍 从 Ego 选取网页」绑定本项目专属链接。"),
};

for (const sp of candidateSpaces) {
  let task = null;
  let claimedUserSpace = false;
  let adoptedLabel = null;
  try {
    if (sp.ownership === "agentDelegatedToUser") {
      if (BACKGROUND_AUTO) {
        outcome = {
          sent: false,
          reason: "user_paused_space",
          error: "专用网页空间当前处于用户接管/暂停状态，自动推送已礼让停止。",
        };
        break;
      }
      task = await takeOverTaskSpace(sp.id);
      claimedUserSpace = true;
    } else if (sp.ownership === "user") {
      task = await claimTaskSpace(sp.id);
      claimedUserSpace = true;
    } else {
      task = await taskSpace(sp.id);
    }

    const tabs = await task.tabs();
    const picked = pickTab(tabs, TARGET_URL);
    if (picked.ambiguous) {
      outcome = {
        sent: false,
        reason: "ambiguous_web_tab",
        error: "检测到 Ego 中同时打开了 " + picked.count + " 个 AI 网页对话标签，为防多项目串台，请先点击「🔗 绑定本项目网页」选中该项目的专属对话后再推送。",
      };
      break;
    }
    const matched = picked.tab;
    if (!matched) continue;

    const page = matched.page.label ? task.page(matched.page.label) : await task.adopt(matched.page);
    if (!matched.page.label) adoptedLabel = page.label;

    const preflight = await page.evaluate(() => {
      function isVisible(el) {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none" && Number(st.opacity) > 0;
      }
      // 1) Check generating / stop button or running MCP card
      const stopCandidates = [
        ...document.querySelectorAll('button[aria-label*="停止"], button[aria-label*="Stop"], button[data-testid="stop-button"], .stop-icon')
      ].filter(isVisible);
      const runningCards = [
        ...document.querySelectorAll('.function-block.running, [data-status="running"]')
      ].filter(isVisible);

      // 2) Locate composer
      const composerSelectors = [
        'rich-textarea .ql-editor[contenteditable="true"]',
        '.ql-editor[contenteditable="true"]',
        'div[contenteditable="true"][role="textbox"]',
        'textarea#prompt-textarea',
        'textarea[aria-label]',
        'textarea'
      ];
      let composerSel = null;
      let composerText = "";
      let isTextarea = false;
      for (const sel of composerSelectors) {
        const el = [...document.querySelectorAll(sel)].find(isVisible);
        if (el) {
          composerSel = sel;
          isTextarea = el.tagName === "TEXTAREA";
          composerText = isTextarea ? String(el.value || "").trim() : String(el.innerText || "").trim();
          break;
        }
      }
      return {
        url: location.href,
        title: document.title,
        busy: stopCandidates.length > 0 || runningCards.length > 0,
        busyReason: stopCandidates.length > 0 ? "model_generating" : (runningCards.length > 0 ? "mcp_tool_running" : null),
        composerSel,
        composerText,
        isTextarea,
      };
    });

    if (preflight.busy) {
      outcome = {
        sent: false,
        reason: "busy_generating",
        url: preflight.url,
        title: preflight.title,
        error: "目标网页对话正在生成回复或运行工具中，为防撞车已取消推送，请等当前轮次完成后再点。",
      };
      break;
    }
    if (!preflight.composerSel) {
      outcome = {
        sent: false,
        reason: "composer_not_found",
        url: preflight.url,
        title: preflight.title,
        error: "未在目标网页中找到可见的输入框（可能未登录或页面尚在加载），请检查网页后重试。",
      };
      break;
    }
    if (preflight.composerText && !ALLOW_DRAFT) {
      outcome = {
        sent: false,
        reason: "draft_present",
        url: preflight.url,
        title: preflight.title,
        error: "网页输入框中还有未发送的草稿内容，为防覆盖你的输入已取消推送，请清空后再点。",
      };
      break;
    }

    // Focus & insert text WITHOUT touching macOS clipboard
    await page.focus(preflight.composerSel);
    await page.keyboard.insertText(MESSAGE);

    // Wait briefly for Send button to activate (up to 2s)
    await page.waitForFunction(() => {
      const btns = [
        ...document.querySelectorAll('button.send-button, button[aria-label*="发送"], button[aria-label*="Send"], button[data-testid="send-button"]')
      ];
      return btns.some(b => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && !b.disabled && b.getAttribute("aria-disabled") !== "true";
      });
    }, undefined, { timeout: 2500 }).catch(() => false);

    // Prefer real trusted CDP Enter keypress FIRST so MCP-SuperAssistant-G's trusted keydown listener
    // marks the Gemini turn active (an = true) for auto-execute / auto-insert / auto-submit!
    let sendMethod = "enter_key";
    await page.keyboard.press("Enter");

    const clearedByEnter = await page.waitForFunction((sel) => {
      const el = document.querySelector(sel);
      if (!el) return true;
      const txt = el.tagName === "TEXTAREA" ? String(el.value || "").trim() : String(el.innerText || "").trim();
      return txt.length === 0;
    }, preflight.composerSel, { timeout: 2000 }).catch(() => false);

    if (!clearedByEnter) {
      const clickedSend = await page.evaluate(() => {
        const btns = [
          ...document.querySelectorAll('button.send-button, button[aria-label*="发送"], button[aria-label*="Send"], button[data-testid="send-button"]')
        ];
        const targetBtn = btns.find(b => {
          const r = b.getBoundingClientRect();
          const st = getComputedStyle(b);
          return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none" && !b.disabled && b.getAttribute("aria-disabled") !== "true";
        });
        if (targetBtn) {
          targetBtn.click();
          return true;
        }
        return false;
      });
      if (clickedSend) {
        sendMethod = "send_button";
        await page.waitForFunction((sel) => {
          const el = document.querySelector(sel);
          if (!el) return true;
          const txt = el.tagName === "TEXTAREA" ? String(el.value || "").trim() : String(el.innerText || "").trim();
          return txt.length === 0;
        }, preflight.composerSel, { timeout: 2500 }).catch(() => false);
      }
    }

    outcome = {
      sent: true,
      space_id: sp.id,
      url: preflight.url,
      title: preflight.title,
      method: sendMethod,
      chars_sent: MESSAGE.length,
    };
    break;
  } finally {
    if (task && adoptedLabel) {
      await task.release(adoptedLabel).catch(() => {});
    }
    if (task && claimedUserSpace) {
      await task.finish({ keep: "all" }).catch(() => {});
    }
  }
}

process.stdout.write("__TEAM_HUB_EGO_JSON__" + JSON.stringify(outcome) + "\\n");
`;

  return runEgoNodeScript(script, { env, timeoutMs: 30_000 });
}
