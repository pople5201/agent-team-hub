#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

/**
 * Strictly READ-ONLY Local Code & Git Inspector MCP for Team-Hub `lead`.
 *
 * Security invariants:
 * - ZERO `console.log` calls (stdout reserved strictly for JSON-RPC 2.0 frames).
 * - 100% READ-ONLY: zero file write/delete/mkdir, zero arbitrary shell execution.
 * - Scoped strictly to registered Team-Hub repos/worktrees + ~/orca/workspaces.
 * - Hard-blocks reading secrets (.env*, .local/, .agent-role, *.pem, *.key, id_rsa*, credentials*).
 */

const SERVER_INFO = {
  name: 'lead-readonly',
  version: '1.0.0',
};

const SUPPORTED_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
const MAX_OUTPUT_BYTES = 32_768;

const ALLOWED_GIT_SUBCOMMANDS = new Set(['status', 'log', 'diff', 'show', 'branch', 'rev-parse']);
const FORBIDDEN_GIT_ARG_RE =
  /^(-c|--config|--exec-path|--git-dir|--work-tree|--output|--ext-diff|--textconv|--upload-pack|-O)/i;

const BLOCKED_BASENAME_RE =
  /^(\.env(\..+)?|\.agent-role|id_rsa.*|id_ed25519.*|.*\.(pem|key|p12|pfx|keystore|jks)|.*secret.*|.*credential.*)$/i;
const BLOCKED_SEGMENT_RE = /^(\.local|\.git|\.ssh|\.aws|\.gnupg)$/i;
const SKIP_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  '.local',
  '.next',
  '.nuxt',
  '.turbo',
  'dist',
  'build',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
]);

function canonSafe(p) {
  const abs = path.resolve(String(p || ''));
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function getAllowedRoots() {
  const roots = new Set();
  const orcaWs = path.join(os.homedir(), 'orca', 'workspaces');
  if (fs.existsSync(orcaWs)) roots.add(canonSafe(orcaWs));

  const regPath = path.join(
    process.env.TEAM_HUB_HOME || path.join(os.homedir(), '.team-hub'),
    'registry.json'
  );
  try {
    if (fs.existsSync(regPath)) {
      const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
      for (const proj of Object.values(reg?.projects || {})) {
        if (proj?.repo_root && fs.existsSync(proj.repo_root)) {
          roots.add(canonSafe(proj.repo_root));
        }
      }
    }
  } catch {
    // ignore malformed registry
  }
  return [...roots];
}

function isInsideRoot(targetCanon, rootCanon) {
  return targetCanon === rootCanon || targetCanon.startsWith(rootCanon + path.sep);
}

function assertAllowedPath(rawPath, { allowDir = true } = {}) {
  if (!rawPath || typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error('path is required.');
  }
  const target = canonSafe(rawPath.trim());
  const roots = getAllowedRoots();
  if (!roots.some((r) => isInsideRoot(target, r))) {
    throw new Error(
      `Access denied: "${rawPath}" is outside allowed Team-Hub workspaces/repos.`
    );
  }
  const segments = target.split(path.sep).filter(Boolean);
  for (const seg of segments) {
    if (BLOCKED_SEGMENT_RE.test(seg)) {
      throw new Error(`Access denied: restricted directory "${seg}" cannot be read.`);
    }
  }
  const base = path.basename(target);
  if (BLOCKED_BASENAME_RE.test(base)) {
    throw new Error(`Access denied: sensitive file "${base}" cannot be read.`);
  }
  if (!fs.existsSync(target)) {
    throw new Error(`Path does not exist: ${rawPath}`);
  }
  const stat = fs.statSync(target);
  if (!allowDir && stat.isDirectory()) {
    throw new Error(`Path is a directory, not a file: ${rawPath}`);
  }
  return { target, stat };
}

function truncateText(text, maxBytes = MAX_OUTPUT_BYTES) {
  const str = String(text || '');
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return str;
  const sliced = buf.subarray(0, maxBytes).toString('utf8');
  return `${sliced}\n\n... [truncated to ${maxBytes} bytes; narrow the path/line range to read more]`;
}

function handleReadFile(args) {
  const { target, stat } = assertAllowedPath(args?.path, { allowDir: false });
  if (stat.size > 2 * 1024 * 1024) {
    throw new Error(`File too large (${stat.size} bytes). Use lead_search_code or smaller files.`);
  }
  const raw = fs.readFileSync(target, 'utf8');
  const lines = raw.split(/\r?\n/);
  const totalLines = lines.length;
  const start = Math.max(1, Number.isInteger(args?.start_line) ? args.start_line : 1);
  const end = Math.min(
    totalLines,
    Number.isInteger(args?.end_line) ? args.end_line : start + 249
  );
  if (start > totalLines) {
    return `File has ${totalLines} lines; requested start_line=${start} is past EOF.`;
  }
  const numbered = [];
  for (let i = start; i <= end; i += 1) {
    numbered.push(`${i}: ${lines[i - 1]}`);
  }
  const header = `File: ${target} (lines ${start}-${end} of ${totalLines})\n`;
  return truncateText(header + numbered.join('\n'));
}

function handleListDir(args) {
  const { target, stat } = assertAllowedPath(args?.path, { allowDir: true });
  if (!stat.isDirectory()) {
    throw new Error(`Path is not a directory: ${args?.path}`);
  }
  const maxDepth = Math.min(3, Math.max(1, Number(args?.max_depth) || 2));
  const out = [];
  const MAX_ENTRIES = 250;

  function walk(dir, depth, relPrefix) {
    if (out.length >= MAX_ENTRIES) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const ent of entries) {
      if (out.length >= MAX_ENTRIES) return;
      if (SKIP_DIR_NAMES.has(ent.name)) continue;
      if (BLOCKED_SEGMENT_RE.test(ent.name) || BLOCKED_BASENAME_RE.test(ent.name)) continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      out.push(ent.isDirectory() ? `${rel}/` : rel);
      if (ent.isDirectory() && depth < maxDepth) {
        walk(path.join(dir, ent.name), depth + 1, rel);
      }
    }
  }

  walk(target, 1, '');
  const suffix = out.length >= MAX_ENTRIES ? `\n... [capped at ${MAX_ENTRIES} entries]` : '';
  return `Directory: ${target}\n${out.join('\n')}${suffix}`;
}

function handleSearchCode(args) {
  const { target, stat } = assertAllowedPath(args?.path, { allowDir: true });
  const dir = stat.isDirectory() ? target : path.dirname(target);
  const query = String(args?.query || '').trim();
  if (!query) throw new Error('query is required.');
  const maxResults = Math.min(100, Math.max(1, Number(args?.max_results) || 40));

  const gitArgs = ['grep', '-n', '-I', '--max-count', '5', '-F'];
  if (args?.ignore_case !== false) gitArgs.push('-i');
  gitArgs.push('--', query);
  if (args?.subpath && typeof args.subpath === 'string' && args.subpath.trim()) {
    gitArgs.push(args.subpath.trim());
  }

  try {
    const out = execFileSync('git', gitArgs, {
      cwd: dir,
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const lines = out
      .split(/\r?\n/)
      .filter(Boolean)
      .filter((l) => !/(^|\/)(\.env|\.local\/|\.agent-role)/i.test(l))
      .slice(0, maxResults);
    return truncateText(
      lines.length > 0
        ? `Matches in ${dir} (showing ${lines.length}):\n${lines.join('\n')}`
        : `No matches found for "${query}" in ${dir}.`
    );
  } catch (err) {
    if (err.status === 1) {
      return `No matches found for "${query}" in ${dir}.`;
    }
    throw new Error(`git grep failed: ${err.stderr?.toString()?.trim() || err.message}`);
  }
}

function handleGitInspect(args) {
  const { target, stat } = assertAllowedPath(args?.worktree_path, { allowDir: true });
  const cwd = stat.isDirectory() ? target : path.dirname(target);
  const subcommand = String(args?.subcommand || '').trim().toLowerCase();
  if (!ALLOWED_GIT_SUBCOMMANDS.has(subcommand)) {
    throw new Error(
      `Disallowed git subcommand "${subcommand}". Allowed read-only subcommands: ${[...ALLOWED_GIT_SUBCOMMANDS].join(', ')}.`
    );
  }

  const extra = Array.isArray(args?.args) ? args.args.map((a) => String(a)) : [];
  for (const token of extra) {
    if (FORBIDDEN_GIT_ARG_RE.test(token)) {
      throw new Error(`Disallowed git flag "${token}" in read-only mode.`);
    }
    if (subcommand === 'branch' && /^(-[dDmM]|--delete|--move|--copy|--force|--set-upstream|--unset-upstream)/i.test(token)) {
      throw new Error(`Disallowed mutating git branch flag "${token}".`);
    }
  }

  const finalArgs = [subcommand, ...extra];
  if (subcommand === 'log' && extra.length === 0) {
    finalArgs.push('--oneline', '-n', '20');
  } else if (subcommand === 'status' && extra.length === 0) {
    finalArgs.push('--short', '--branch');
  } else if (subcommand === 'branch' && extra.length === 0) {
    finalArgs.push('--list', '-vv');
  }

  const out = execFileSync('git', finalArgs, {
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return truncateText(`$ git ${finalArgs.join(' ')} (cwd: ${cwd})\n${out || '(empty output)'}`);
}

const TOOLS = [
  {
    name: 'lead_read_file',
    description:
      'Strictly READ-ONLY file reader for Team-Hub project repos/worktrees. Automatically blocks .env, .local/, .agent-role, and key/secret files.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Absolute file path inside a Team-Hub workspace/repo.' },
        start_line: { type: 'integer', minimum: 1, description: '1-based start line (default 1).' },
        end_line: { type: 'integer', minimum: 1, description: '1-based inclusive end line (default start_line + 249).' },
      },
    },
  },
  {
    name: 'lead_list_dir',
    description:
      'Strictly READ-ONLY directory tree listing (skips node_modules, .git, .local, build outputs).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Absolute directory path inside a Team-Hub workspace/repo.' },
        max_depth: { type: 'integer', minimum: 1, maximum: 3, default: 2 },
      },
    },
  },
  {
    name: 'lead_search_code',
    description:
      'Strictly READ-ONLY fixed-string code search (`git grep -F`) inside a Team-Hub worktree/repo.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'query'],
      properties: {
        path: { type: 'string', description: 'Absolute path to a Team-Hub git worktree/repo.' },
        query: { type: 'string', minLength: 1, description: 'Literal text to search for.' },
        subpath: { type: 'string', description: 'Optional relative subfolder filter.' },
        ignore_case: { type: 'boolean', default: true },
        max_results: { type: 'integer', minimum: 1, maximum: 100, default: 40 },
      },
    },
  },
  {
    name: 'lead_git_inspect',
    description:
      'Strictly READ-ONLY git inspector (`status`, `log`, `diff`, `show`, `branch`, `rev-parse`) for reviewing integration branches and commits.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['worktree_path', 'subcommand'],
      properties: {
        worktree_path: { type: 'string', description: 'Absolute path of the git worktree/repo.' },
        subcommand: {
          type: 'string',
          enum: ['status', 'log', 'diff', 'show', 'branch', 'rev-parse'],
        },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional read-only git arguments, e.g. ["--stat", "main..team/epic-001"].',
        },
      },
    },
  },
];

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function handleRequest(req) {
  if (!req || typeof req !== 'object') return;
  const { id, method, params } = req;
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      const clientVer = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.has(clientVer) ? clientVer : '2024-11-05';
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      });
    }
    if (method === 'ping') {
      return send({ jsonrpc: '2.0', id, result: {} });
    }
    if (method === 'tools/list') {
      return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    }
    if (method === 'resources/list') {
      return send({ jsonrpc: '2.0', id, result: { resources: [] } });
    }
    if (method === 'prompts/list') {
      return send({ jsonrpc: '2.0', id, result: { prompts: [] } });
    }
    if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments || {};
      let text;
      if (name === 'lead_read_file') text = handleReadFile(args);
      else if (name === 'lead_list_dir') text = handleListDir(args);
      else if (name === 'lead_search_code') text = handleSearchCode(args);
      else if (name === 'lead_git_inspect') text = handleGitInspect(args);
      else {
        return send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Unknown tool: ${name}` }],
            isError: true,
          },
        });
      }
      return send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text }] },
      });
    }
    return send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    if (method === 'tools/call') {
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `ERROR: ${err?.message || String(err)}` }],
          isError: true,
        },
      });
    }
    return send({
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message: err?.message || String(err) },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    handleRequest(JSON.parse(trimmed));
  } catch (err) {
    console.error(`[lead-readonly] invalid JSON-RPC line: ${err.message}`);
  }
});
