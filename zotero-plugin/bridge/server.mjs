#!/usr/bin/env node
/**
 * Think Like Author — Local CLI Bridge Server for Zotero
 * Zero external dependencies (Node.js 18+).
 * Bridges Zotero sidebar requests to local Claude Code / Antigravity (agy) / Codex CLIs
 * with SSE streaming and per-paper multi-turn session persistence.
 *
 * Access control: the server listens on 127.0.0.1 only, sends no CORS headers, validates the
 * Host header, and requires a per-start random token (written to .bridge-token in the data folder)
 * on every endpoint except /health. Web pages cannot read that file, so they cannot drive the
 * local CLIs.
 *
 * Data folder: TLA_BRIDGE_DATA_DIR (the Zotero plugin points it at <profile>/think-like-author/data),
 * otherwise this script's folder. Skill folder: TLA_SKILL_DIR, otherwise ../skill when present
 * (the runtime extracted by the plugin), otherwise the skill repository two levels up.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  resolveCli,
  searchDirs,
  shellSpawnSpec,
  withPathPrepended,
  withPathAppended,
  argvPromptFits,
  LineDecoder,
  TailBuffer,
  sanitizeRecommendMessages,
  buildRecommendPrompt,
  parseRecommendedNotes,
  stripAnsi,
  authCommandSpec,
  parseAuthStatus,
  extractAuthUrl,
  validateModelName,
  parseAgyModelsOutput,
  parseCodexModelsCache,
  buildClaudeModelList,
} from './cli-utils.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const VERSION = '0.7.0';
const PROTOCOL = 2;
const HOST = '127.0.0.1';
const PORT = Number(process.env.TLA_BRIDGE_PORT || 17420);
// The runtime the Zotero plugin extracts keeps the skill next to the bridge (runtime/skill);
// a cloned skill repository has the bridge two levels below SKILL.md
const BUNDLED_SKILL_DIR = path.resolve(__dirname, '..', 'skill');
const SKILL_DIR =
  process.env.TLA_SKILL_DIR ||
  (fs.existsSync(path.join(BUNDLED_SKILL_DIR, 'SKILL.md')) ? BUNDLED_SKILL_DIR : path.resolve(__dirname, '..', '..'));
const SKILL_MD = path.join(SKILL_DIR, 'SKILL.md');
const DATA_DIR = process.env.TLA_BRIDGE_DATA_DIR || __dirname; // tests point this at a temp folder
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const TOKEN_FILE = path.join(DATA_DIR, '.bridge-token');
const TOKEN = process.env.TLA_BRIDGE_TOKEN || crypto.randomBytes(24).toString('hex');
const IS_WIN = process.platform === 'win32';
const HEARTBEAT_MS = 15000;
const DETECT_TTL_MS = 30000;
const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
const AUTH_STATUS_TIMEOUT_MS = Number(process.env.TLA_AUTH_STATUS_TIMEOUT_MS || 8000);
const AUTH_LOGIN_TIMEOUT_MS = Number(process.env.TLA_AUTH_LOGIN_TIMEOUT_MS || 180000);

function log(...args) {
  console.log(`[bridge ${new Date().toISOString().slice(11, 19)}]`, ...args);
}

// ---------- Session Store ----------

/** Keep only well-formed sessions, so a hand-edited or damaged file cannot break a later turn. */
function sanitizeSessions(parsed) {
  const out = Object.create(null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
  for (const [key, s] of Object.entries(parsed)) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) continue;
    const messages = (Array.isArray(s.messages) ? s.messages : []).filter(
      (m) => m && typeof m === 'object' && typeof m.content === 'string' && (m.role === 'user' || m.role === 'assistant'),
    );
    out[key] = {
      itemKey: s.itemKey,
      backend: s.backend,
      sessionId: typeof s.sessionId === 'string' && s.sessionId ? s.sessionId : null,
      messages,
      updatedAt: Number(s.updatedAt) || Date.now(),
    };
  }
  return out;
}

function loadSessions() {
  let raw = '';
  try {
    if (fs.existsSync(SESSIONS_FILE)) raw = fs.readFileSync(SESSIONS_FILE, 'utf8').replace(/^\uFEFF/, '');
    if (raw.trim()) return sanitizeSessions(JSON.parse(raw));
  } catch (err) {
    log('Failed to read sessions.json:', err.message);
    if (raw.trim()) {
      // The next save rewrites sessions.json, so set the unreadable file aside first
      try {
        fs.writeFileSync(`${SESSIONS_FILE}.corrupt`, raw, 'utf8');
        log(`Kept the unreadable file as ${SESSIONS_FILE}.corrupt`);
      } catch {}
    }
  }
  return Object.create(null);
}

const sessions = loadSessions();

function saveSessions() {
  try {
    const tmp = `${SESSIONS_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(sessions, null, 2), 'utf8');
    fs.renameSync(tmp, SESSIONS_FILE);
  } catch (err) {
    log('Failed to save sessions.json:', err.message);
  }
}

function sessionKey(itemKey, backend) {
  return `${itemKey || 'default'}::${backend || 'claude'}`;
}

function peekSession(itemKey, backend) {
  return sessions[sessionKey(itemKey, backend)] || null;
}

function getSession(itemKey, backend) {
  const key = sessionKey(itemKey, backend);
  if (!sessions[key]) {
    sessions[key] = { itemKey, backend, sessionId: null, messages: [], updatedAt: Date.now() };
  }
  return sessions[key];
}

// ---------- CLI Binary Resolution ----------

/**
 * Locate a backend CLI by reading PATH and the package managers' install folders directly
 * (see cli-utils.mjs). Launcher shims are followed to the real .exe or .js entry point so the
 * CLI is spawned without cmd.exe.
 */
function resolveBackendBinaryUncached(backend) {
  try {
    return resolveCli(backend);
  } catch (err) {
    log(`Failed to resolve ${backend}:`, err.message);
    return null;
  }
}

const BACKENDS = ['claude', 'agy', 'codex'];
let detectCache = { at: 0, bins: {} };

function detectBackends(force = false) {
  if (force || Date.now() - detectCache.at > DETECT_TTL_MS) {
    const bins = {};
    for (const b of BACKENDS) bins[b] = resolveBackendBinaryUncached(b);
    detectCache = { at: Date.now(), bins };
  }
  const backends = {};
  for (const b of BACKENDS) backends[b] = Boolean(detectCache.bins[b]);
  const defaultBackend = BACKENDS.find(b => backends[b]) || null;
  return { backends, defaultBackend };
}

function resolveBackendBinary(backend) {
  detectBackends();
  return detectCache.bins[backend] || null;
}

// ---------- Prompt Construction ----------

function buildPrompt({ title, authors, year, pdfPath, abstract, mode, message, fullContext, history, historyMessages = 8, historyChars = 4000 }) {
  if (!fullContext) {
    return (message || '').trim() || '继续';
  }

  const metaLines = [];
  if (title) metaLines.push(`标题：${title}`);
  if (authors) metaLines.push(`作者：${authors}`);
  if (year) metaLines.push(`年份：${year}`);
  if (pdfPath) metaLines.push(`本地 PDF 路径：${pdfPath}`);
  if (!pdfPath && abstract) {
    metaLines.push(`摘要（无本地 PDF 附件）：${String(abstract).slice(0, 1800)}`);
  }

  const skillRef = fs.existsSync(SKILL_MD)
    ? `请先读取并严格遵循 think-like-author skill 的规范（路径：${SKILL_MD}）。`
    : `请使用 think-like-author skill 的第一人称作者决策链规范。`;

  const extra = message && message.trim() ? `\n补充说明：${message.trim()}` : '';

  if (mode === 'mode1') {
    return [
      skillRef,
      '请以 **Mode 1（默认 4 步渐进复盘模式）** 拆解下面这篇论文。',
      '本轮只输出「第 1 步 / 共 4 步：念头怎么冒出来的」，按规范先读全文与关键图表，正文讲白话逻辑、精确数据放本步 3–5 条脚注里，末尾停下来等我回复「继续」或追问。',
      '',
      ...metaLines,
      extra,
    ].filter(Boolean).join('\n');
  }

  if (mode === 'mode1_full') {
    return [
      skillRef,
      '请以 **Mode 1（一次讲完模式）** 拆解下面这篇论文：完整输出 4 个阶段、局外硬伤诊断、可抄作业清单与精简脚注，保持零原文白话风格、精确统计沉进脚注。',
      '',
      ...metaLines,
      extra,
    ].filter(Boolean).join('\n');
  }

  if (mode === 'mode2') {
    return [
      skillRef,
      '请以 **Mode 2（互动闯关模式 / Decision-Fork Sparring）** 带我拆解下面这篇论文。先读完全文与关键图表，然后只抛出开场背景和第 1 关，停下来等我做决定。',
      '',
      ...metaLines,
      extra,
    ].filter(Boolean).join('\n');
  }

  // Freeform question ("ask"), optionally continuing a conversation whose CLI session is gone
  const lines = [
    '请结合下面这篇论文的全文内容（包括关键图表）直接、清晰地回答我的问题。回答用中文大白话讲透逻辑，并在末尾用 2–4 条简短脚注标明章节/图表/页码出处。',
    '',
    ...metaLines,
  ];
  if (history && history.length && historyMessages > 0) {
    lines.push('', '我们之前围绕这篇论文的对话记录如下，请在此基础上继续：');
    for (const m of history.slice(-historyMessages)) {
      const who = m.role === 'user' ? '我' : '你';
      lines.push(`【${who}】${String(m.content).slice(0, historyChars)}`);
    }
  }
  lines.push('', `我的问题：${(message || '请用作者视角简明介绍这篇论文的核心思路。').trim()}`);
  return lines.join('\n');
}

// ---------- CLI Runners ----------

function killTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    if (IS_WIN && child.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        .on('error', () => {
          try { child.kill(); } catch {}
        });
    } else {
      child.kill('SIGTERM');
    }
  } catch {}
}

function cleanCliEnv() {
  let env = withPathPrepended(process.env, path.dirname(process.execPath));
  if (!IS_WIN) {
    env = withPathAppended(env, searchDirs({ env }).filter((d) => fs.existsSync(d)));
  }
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  return env;
}

function spawnResolvedCli(bin, args, { cwd, env }) {
  const spawnOpts = { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] };
  if (bin.viaShell) {
    const spec = shellSpawnSpec(bin.cmd, args, env);
    return spawn(spec.file, spec.args, { ...spawnOpts, ...spec.options });
  }
  return spawn(bin.cmd, [...bin.prefixArgs, ...args], spawnOpts);
}

/** Run a short CLI utility command (e.g. `auth status` / `auth logout`) with a timeout. */
function runCliCommand(bin, args, { timeoutMs = AUTH_STATUS_TIMEOUT_MS, onLine = null, onChild = null } = {}) {
  return new Promise((resolve) => {
    const cwd = [os.homedir(), SKILL_DIR].find((d) => d && fs.existsSync(d)) || process.cwd();
    const env = cleanCliEnv();
    let child;
    try {
      child = spawnResolvedCli(bin, args, { cwd, env });
    } catch (err) {
      return resolve({ code: -1, stdout: '', stderr: err.message || String(err), timedOut: false });
    }
    if (onChild) onChild(child);
    child.stdin.on('error', () => {});
    child.stdin.end();

    const outLines = [];
    const errLines = [];
    let settled = false;
    let timedOut = false;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: outLines.join('\n'), stderr: errLines.join('\n'), timedOut });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      finish(-1);
    }, timeoutMs);

    const outDec = new LineDecoder((line) => {
      outLines.push(line);
      if (onLine) onLine(line, 'stdout');
    });
    const errDec = new LineDecoder((line) => {
      errLines.push(line);
      if (onLine) onLine(line, 'stderr');
    });
    child.stdout.on('data', (chunk) => outDec.push(chunk));
    child.stderr.on('data', (chunk) => errDec.push(chunk));
    child.on('error', (err) => {
      errLines.push(err.message || String(err));
      finish(-1);
    });
    child.on('close', (code) => {
      outDec.flush();
      errDec.flush();
      finish(code ?? -1);
    });
  });
}

async function queryBackendAuthStatus(backend) {
  let bin = resolveBackendBinary(backend);
  if (!bin) {
    detectBackends(true);
    bin = detectCache.bins[backend] || null;
  }
  if (!bin) {
    return { ok: true, backend, installed: false, supported: false, loggedIn: false, email: '', plan: '', detail: `未在本机找到 ${backend} CLI` };
  }
  const spec = authCommandSpec(backend, 'status');
  if (!spec) {
    return {
      ok: true,
      backend,
      installed: true,
      supported: false,
      ...parseAuthStatus(backend, '', '', 0),
    };
  }
  const r = await runCliCommand(bin, spec, { timeoutMs: AUTH_STATUS_TIMEOUT_MS });
  if (r.timedOut) {
    return { ok: true, backend, installed: true, supported: true, loggedIn: null, email: '', plan: '', detail: '查询登录状态超时' };
  }
  return {
    ok: true,
    backend,
    installed: true,
    supported: true,
    ...parseAuthStatus(backend, r.stdout, r.stderr, r.code),
  };
}

/** Drop CLI session IDs for one backend after an account switch while keeping chat history intact. */
function clearBackendSessionIds(backend) {
  let cleared = 0;
  for (const s of Object.values(sessions)) {
    if (s && s.backend === backend && s.sessionId) {
      s.sessionId = null;
      cleared++;
    }
  }
  if (cleared > 0) saveSessions();
  return cleared;
}

const modelCache = new Map(); // backend -> { at, models, source }

const CODEX_FALLBACK_MODELS = [
  { id: 'gpt-5.4', label: 'GPT-5.4' },
  { id: 'gpt-5.3-codex', label: 'GPT-5.3-Codex' },
  { id: 'gpt-5.2-codex', label: 'GPT-5.2-Codex' },
  { id: 'o3', label: 'o3' },
];

async function listBackendModels(backend, force = false) {
  const cached = modelCache.get(backend);
  if (!force && cached && Date.now() - cached.at < MODEL_CACHE_TTL_MS) {
    return { models: cached.models, source: cached.source };
  }

  let models = [];
  let source = 'preset';

  if (backend === 'claude') {
    const cfgDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
    let settingsText = '';
    try {
      settingsText = fs.readFileSync(path.join(cfgDir, 'settings.json'), 'utf8');
    } catch {}
    models = buildClaudeModelList(settingsText);
    source = settingsText ? 'claude-settings' : 'preset';
  } else if (backend === 'agy') {
    let bin = resolveBackendBinary('agy');
    if (!bin) {
      detectBackends(true);
      bin = detectCache.bins.agy || null;
    }
    if (bin) {
      const r = await runCliCommand(bin, ['models'], { timeoutMs: 10000 });
      models = parseAgyModelsOutput(r.stdout);
      source = models.length ? 'agy-cli' : 'empty';
    } else {
      source = 'not-installed';
    }
  } else if (backend === 'codex') {
    const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    try {
      const cacheText = fs.readFileSync(path.join(codexHome, 'models_cache.json'), 'utf8');
      models = parseCodexModelsCache(cacheText);
    } catch {}
    if (models.length) {
      source = 'codex-cache';
    } else {
      models = CODEX_FALLBACK_MODELS;
      source = 'preset';
    }
  }

  if (models.length || backend !== 'agy') {
    modelCache.set(backend, { at: Date.now(), models, source });
  }
  return { models, source };
}

function listOtherBackendSessions(itemKey, backend) {
  const out = [];
  for (const b of BACKENDS) {
    if (b === backend) continue;
    const s = peekSession(itemKey, b);
    if (s && Array.isArray(s.messages) && s.messages.length > 0) {
      out.push({ backend: b, messageCount: s.messages.length, updatedAt: s.updatedAt || 0 });
    }
  }
  out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return out;
}

function spawnCliTurn({ backend, prompt, pdfPath, sessionId, model = '', noTools = false, statusLabel = '', onDelta = () => {}, onStatus = () => {}, onSessionId = () => {}, onDone, onError }) {
  const bin = resolveBackendBinary(backend);
  if (!bin) {
    onError(`未在本机找到 ${backend} CLI，请先安装或切换其他后端。`);
    return null;
  }

  const pdfDir = !noTools && pdfPath && fs.existsSync(pdfPath) ? path.dirname(pdfPath) : null;
  // cmd.exe cannot start in a UNC folder, so a shim-launched CLI gets a local working directory
  const pdfDirUsable = pdfDir && !(bin.viaShell && /^\\\\/.test(pdfDir));
  const cwd = [pdfDirUsable ? pdfDir : null, SKILL_DIR, os.homedir()].find((d) => d && fs.existsSync(d)) || process.cwd();

  // Clean env so the CLIs don't think they run nested inside another agent session.
  // The bridge's own node goes first on PATH for shims and CLIs that call `node`.
  let env = withPathPrepended(process.env, path.dirname(process.execPath));
  if (!IS_WIN) {
    // Started from a GUI app, PATH lacks the shell profile's folders (Homebrew, nvm, ~/.local/bin),
    // which the CLI needs for its own tools
    env = withPathAppended(env, searchDirs({ env }).filter((d) => fs.existsSync(d)));
  }
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;

  let args = [];
  let useStdin = true;

  if (backend === 'claude') {
    args = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
    ];
    if (model) args.push('--model', model);
    if (!noTools) {
      args.push('--allowedTools', 'Read,Bash,Glob,Grep');
      if (pdfDir) args.push('--add-dir', pdfDir);
      if (fs.existsSync(SKILL_DIR)) args.push('--add-dir', SKILL_DIR);
    }
    if (sessionId) args.push('--resume', sessionId);
  } else if (backend === 'agy') {
    useStdin = false;
    args = ['--output-format', 'stream-json', '--mode', 'auto'];
    if (model) args.push('--model', model);
    if (!noTools) {
      if (pdfDir) args.push('--add-dir', pdfDir);
      if (fs.existsSync(SKILL_DIR)) args.push('--add-dir', SKILL_DIR);
    }
    if (sessionId) args.push('--resume', sessionId);
    args.push('-p', prompt);
    // agy takes the prompt as a command-line argument, which the OS limits in length
    const commandLine = [bin.cmd, ...bin.prefixArgs, ...args];
    if (!argvPromptFits(commandLine, { viaShell: bin.viaShell })) {
      onError(
        `这条消息太长（${prompt.length} 个字符），超出了系统对 agy 命令行参数的长度上限。请把消息缩短后重试，或在侧边栏切换到 Claude Code / Codex 后端。`,
        { tooLong: true },
      );
      return null;
    }
  } else if (backend === 'codex') {
    if (sessionId) {
      args = ['exec', 'resume'];
      if (model) args.push('--model', model);
      args.push(sessionId, '--skip-git-repo-check', '--json', '-');
    } else {
      args = ['exec'];
      if (model) args.push('--model', model);
      args.push('--skip-git-repo-check', '--json', '--cd', cwd, '-');
    }
  }

  onStatus(statusLabel || `正在通过 ${backend}${model ? ` (${model})` : ''} 读取论文并生成回复...`);

  const launchLabel = bin.source && bin.source !== bin.cmd
    ? `${bin.source} → ${[bin.cmd, ...bin.prefixArgs].join(' ')}`
    : bin.cmd;

  let child;
  try {
    const spawnOpts = { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] };
    if (bin.viaShell) {
      const spec = shellSpawnSpec(bin.cmd, args, env);
      child = spawn(spec.file, spec.args, { ...spawnOpts, ...spec.options });
    } else {
      child = spawn(bin.cmd, [...bin.prefixArgs, ...args], spawnOpts);
    }
  } catch (err) {
    detectCache.at = 0;
    onError(`启动 ${backend} 进程失败：${err.message}\n启动命令：${launchLabel}`);
    return null;
  }

  child.stdin.on('error', () => {});
  if (useStdin) child.stdin.write(prompt, 'utf8');
  child.stdin.end();

  let sawJson = false;
  let stdoutNoise = '';
  let accumulated = '';
  let fallbackResult = '';
  let capturedSessionId = sessionId || null;
  let finished = false;
  let lastCliError = '';

  function fail(msg) {
    if (finished) return;
    finished = true;
    onError(msg, { partialText: accumulated });
  }

  function emitSession(id) {
    if (id && id !== capturedSessionId) {
      capturedSessionId = id;
      onSessionId(id);
    }
  }

  function handleJsonLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let obj = null;
    if (trimmed.startsWith('{')) {
      try {
        obj = JSON.parse(trimmed);
      } catch {}
    }
    if (!obj) {
      // Plain text on stdout is usually an error printed before the JSON stream starts
      stdoutNoise = `${stdoutNoise}${trimmed}\n`.slice(-2000);
      return;
    }
    sawJson = true;

    if (backend === 'claude') {
      if (obj.session_id) emitSession(obj.session_id);
      if (obj.type === 'stream_event' && obj.event) {
        const ev = obj.event;
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
          accumulated += ev.delta.text;
          onDelta(ev.delta.text);
        } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
          onStatus(`正在调用工具 ${ev.content_block.name || ''} 读取论文...`);
        } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'thinking') {
          onStatus('正在思考...');
        } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'text') {
          onStatus('正在生成回复...');
        } else if (ev.type === 'message_start' && accumulated && !accumulated.endsWith('\n')) {
          // A new assistant message after a tool call: keep paragraphs apart
          accumulated += '\n\n';
          onDelta('\n\n');
        }
      } else if (obj.type === 'result') {
        if (obj.is_error) {
          fail(typeof obj.result === 'string' && obj.result ? obj.result : 'Claude Code 返回了错误');
        } else if (typeof obj.result === 'string') {
          fallbackResult = obj.result;
        }
      }
      return;
    }

    if (backend === 'agy') {
      const cid = obj.conversation_id || obj.step_update?.conversation_id || obj.result?.conversation_id;
      if (cid) emitSession(cid);

      if (obj.event === 'step_update' && obj.step_update) {
        const su = obj.step_update;
        if (su.step_type === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta.length > 0) {
          accumulated += su.text_delta;
          onDelta(su.text_delta);
        } else if (su.step_type && su.step_type !== 'user_input' && su.step_type !== 'agent_response') {
          onStatus(`正在执行：${su.step_type}...`);
        }
      } else if (obj.event === 'result' && obj.result) {
        if (obj.result.status && obj.result.status !== 'SUCCESS') {
          fail(obj.result.error || `Antigravity 返回状态 ${obj.result.status}`);
        } else if (typeof obj.result.response === 'string') {
          fallbackResult = obj.result.response;
        }
      }
      return;
    }

    if (backend === 'codex') {
      if (obj.type === 'thread.started' && obj.thread_id) {
        emitSession(obj.thread_id);
      } else if (obj.type === 'item.completed' && obj.item) {
        if (obj.item.type === 'agent_message' && obj.item.text) {
          const text = obj.item.text;
          if (text.startsWith(accumulated)) {
            const diff = text.slice(accumulated.length);
            if (diff) {
              accumulated += diff;
              onDelta(diff);
            }
          } else {
            const piece = (accumulated ? '\n\n' : '') + text;
            accumulated += piece;
            onDelta(piece);
          }
          fallbackResult = accumulated;
        } else if (obj.item.type === 'command_execution') {
          onStatus('正在执行命令分析论文...');
        }
      } else if (obj.type === 'item.updated' && obj.item?.type === 'agent_message' && obj.item.text) {
        const text = obj.item.text;
        if (text.length > accumulated.length && text.startsWith(accumulated)) {
          const diff = text.slice(accumulated.length);
          accumulated += diff;
          onDelta(diff);
        }
      } else if (obj.type === 'turn.failed' || obj.type === 'error') {
        let msg = obj.error?.message || obj.message || 'Codex 执行失败';
        try {
          // Codex wraps API errors as a JSON string
          const inner = JSON.parse(msg);
          msg = inner?.error?.message || inner?.message || msg;
        } catch {}
        // `error` also announces reconnect attempts that Codex recovers from by itself; only
        // `turn.failed` ends the turn
        lastCliError = `Codex：${msg}`;
        if (obj.type === 'turn.failed') fail(lastCliError);
        else onStatus(`Codex：${String(msg).slice(0, 120)}`);
      }
    }
  }

  // Both streams stay as bytes until a full line is in: CLI output is UTF-8, while messages from
  // cmd.exe and Win32 arrive in the console code page (GBK on Chinese Windows).
  const stdoutLines = new LineDecoder(handleJsonLine);
  child.stdout.on('data', (chunk) => stdoutLines.push(chunk));

  const stderrTail = new TailBuffer();
  child.stderr.on('data', (chunk) => stderrTail.push(chunk));

  child.on('error', (err) => {
    detectCache.at = 0;
    fail(`启动 ${backend} 进程失败：${err.message}\n启动命令：${launchLabel}`);
  });

  child.on('close', (code) => {
    stdoutLines.flush();
    if (finished) return;

    const finalText = (accumulated || fallbackResult || '').trim();
    if (!finalText) {
      const errDetail = lastCliError || (stderrTail.text().trim() || stdoutNoise.trim()).slice(-600);
      if (sawJson) {
        fail(errDetail || `${backend} 未返回内容（退出码 ${code}）`);
      } else {
        // The CLI never produced its JSON stream: it failed to start
        detectCache.at = 0;
        log(`${backend} failed to start (exit ${code}): ${launchLabel}: ${errDetail}`);
        fail(`${backend} 未能启动（退出码 ${code}）${errDetail ? `：${errDetail}` : ''}\n启动命令：${launchLabel}`);
      }
      return;
    }
    finished = true;
    if (!accumulated && fallbackResult) {
      onDelta(fallbackResult);
    }
    onDone({ fullText: finalText, sessionId: capturedSessionId });
  });

  return child;
}

// ---------- HTTP Helpers ----------

function sendJson(res, statusCode, payload) {
  if (res.headersSent) return;
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let rejected = false;
    req.on('data', (chunk) => {
      if (rejected) return;
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        rejected = true;
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (rejected) return;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsed = raw.trim() ? JSON.parse(raw) : {};
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('JSON body must be an object'));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

/** Text field of a request body: strings and numbers only, anything else counts as absent. */
function textField(value) {
  if (typeof value === 'string') return value;
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
}

function writeSse(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function hostAllowed(req) {
  const host = String(req.headers.host || '').toLowerCase();
  return host === `127.0.0.1:${PORT}` || host === `localhost:${PORT}`;
}

function originAllowed(req) {
  const origin = req.headers.origin;
  // Zotero's privileged fetch sends no Origin (or "null"); browsers always send one for web pages
  return !origin || origin === 'null' || !/^https?:/i.test(origin);
}

function tokenOk(req) {
  // Compared as bytes: timingSafeEqual throws when the two byte lengths differ
  const given = Buffer.from(String(req.headers['x-tla-token'] || ''), 'utf8');
  const expected = Buffer.from(TOKEN, 'utf8');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

// ---------- Active Runs ----------

const activeRuns = new Map(); // sessionKey -> { child, cancel() }

function cancelRun(key) {
  const run = activeRuns.get(key);
  if (run) {
    run.cancel();
    activeRuns.delete(key);
  }
}

// ---------- HTTP Server ----------

async function handleRequest(req, res) {
  let url;
  try {
    url = new URL(req.url, `http://${HOST}:${PORT}`);
  } catch {
    return sendJson(res, 400, { ok: false, error: 'Bad request' });
  }

  if (!hostAllowed(req) || !originAllowed(req)) {
    return sendJson(res, 403, { ok: false, error: 'Forbidden' });
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    const info = detectBackends(url.searchParams.get('refresh') === '1');
    return sendJson(res, 200, {
      ok: true,
      name: 'think-like-author-bridge',
      version: VERSION,
      protocol: PROTOCOL,
      pid: process.pid,
      port: PORT,
      skillDir: SKILL_DIR,
      skillFound: fs.existsSync(SKILL_MD),
      tokenFile: TOKEN_FILE,
      activeRuns: activeRuns.size,
      ...info,
    });
  }

  if (!tokenOk(req)) {
    return sendJson(res, 401, { ok: false, error: 'Missing or invalid bridge token' });
  }

  if (req.method === 'GET' && url.pathname === '/session') {
    const itemKey = url.searchParams.get('itemKey') || 'default';
    const backend = url.searchParams.get('backend') || 'claude';
    const s = peekSession(itemKey, backend);
    return sendJson(res, 200, {
      itemKey,
      backend,
      sessionId: s?.sessionId || null,
      messages: s?.messages || [],
      running: activeRuns.has(sessionKey(itemKey, backend)),
      otherBackends: listOtherBackendSessions(itemKey, backend),
    });
  }

  if (req.method === 'POST' && url.pathname === '/session/copy') {
    try {
      const body = await readJsonBody(req);
      const itemKey = textField(body.itemKey) || 'default';
      const fromBackend = textField(body.fromBackend);
      const toBackend = textField(body.toBackend);
      if (!BACKENDS.includes(fromBackend) || !BACKENDS.includes(toBackend) || fromBackend === toBackend) {
        return sendJson(res, 400, { ok: false, error: '源后端或目标后端无效' });
      }
      const src = peekSession(itemKey, fromBackend);
      if (!src || !Array.isArray(src.messages) || !src.messages.length) {
        return sendJson(res, 400, { ok: false, error: '源后端没有可复制的对话记录' });
      }
      const dstKey = sessionKey(itemKey, toBackend);
      cancelRun(dstKey);
      cancelRun(`recommend::${dstKey}`);
      const dst = getSession(itemKey, toBackend);
      // Keep full transcript text; leave sessionId null so the target backend starts cleanly with recap
      dst.sessionId = null;
      dst.messages = src.messages.map((m) => ({ role: m.role, content: m.content, ts: m.ts || Date.now() }));
      dst.updatedAt = Date.now();
      saveSessions();
      return sendJson(res, 200, { ok: true, messages: dst.messages });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'GET' && url.pathname === '/models') {
    const { defaultBackend } = detectBackends();
    const backend = textField(url.searchParams.get('backend')) || defaultBackend || 'claude';
    if (!BACKENDS.includes(backend)) {
      return sendJson(res, 400, { ok: false, error: `未知的后端：${backend.slice(0, 40)}` });
    }
    const force = url.searchParams.get('refresh') === '1';
    const { models, source } = await listBackendModels(backend, force);
    return sendJson(res, 200, { ok: true, backend, models, source });
  }

  if (req.method === 'POST' && url.pathname === '/session/reset') {
    try {
      const body = await readJsonBody(req);
      const key = sessionKey(textField(body.itemKey), textField(body.backend));
      cancelRun(key);
      cancelRun(`recommend::${key}`);
      delete sessions[key];
      saveSessions();
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/shutdown') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
    // A plugin replacing this bridge after an update must not cut off a reply being written
    if (activeRuns.size > 0 && body.force !== true) {
      return sendJson(res, 409, {
        ok: false,
        error: '桥接正在生成回复，结束后才能关闭',
        activeRuns: activeRuns.size,
      });
    }
    log(`Shutdown requested${body.force === true ? ' (force)' : ''}`);
    res.on('finish', () => gracefulExit(0));
    return sendJson(res, 200, { ok: true, version: VERSION, pid: process.pid });
  }

  if (req.method === 'POST' && url.pathname === '/chat') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }

    const { backends, defaultBackend } = detectBackends();
    const backend = textField(body.backend) || defaultBackend;
    if (backend && !BACKENDS.includes(backend)) {
      return sendJson(res, 400, { ok: false, error: `未知的后端：${backend.slice(0, 40)}` });
    }
    if (!backend || !backends[backend]) {
      const refreshed = detectBackends(true);
      if (!backend || !refreshed.backends[backend]) {
        return sendJson(res, 400, {
          ok: false,
          error: backend
            ? `未在本机找到 ${backend} CLI，请先安装它，或在侧边栏切换到其他后端。`
            : '未检测到可用的本地 CLI（claude / agy / codex）。',
        });
      }
    }

    const itemKey = textField(body.itemKey) || 'default';
    const mode = textField(body.mode) || 'ask';
    const message = textField(body.message);
    const model = validateModelName(body.model === undefined ? '' : body.model);
    if (model === null) {
      return sendJson(res, 400, { ok: false, error: '模型名称格式无效，只允许字母、数字及 . _ - : / @ 且不能以 - 开头。' });
    }
    // A PDF that is not on disk (not downloaded yet, or moved) is treated as no PDF
    let pdfPath = textField(body.pdfPath);
    try {
      if (pdfPath && !fs.statSync(pdfPath).isFile()) pdfPath = '';
    } catch {
      pdfPath = '';
    }
    const key = sessionKey(itemKey, backend);

    cancelRun(key);
    if (body.reset) {
      cancelRun(`recommend::${key}`);
      delete sessions[key];
      saveSessions();
    }

    const prior = peekSession(itemKey, backend);
    const priorSessionId = prior?.sessionId || null;
    const priorMessages = prior?.messages || [];

    const userDisplayText = (() => {
      if (message.trim()) return message.trim();
      if (mode === 'mode1') return '开始分步复盘（Mode 1）';
      if (mode === 'mode1_full') return '一次讲完这篇论文（Mode 1 全文）';
      if (mode === 'mode2') return '开始决策闯关（Mode 2）';
      return '请介绍这篇论文的核心研究逻辑';
    })();

    const promptWith = (resumeId, historyBudget) => buildPrompt({
      title: textField(body.title),
      authors: textField(body.authors),
      year: textField(body.year),
      pdfPath,
      abstract: textField(body.abstract),
      mode,
      message,
      fullContext: !resumeId || mode !== 'ask',
      history: resumeId ? null : priorMessages,
      ...historyBudget,
    });
    const promptFor = (resumeId) => {
      let prompt = promptWith(resumeId);
      if (backend !== 'agy') return prompt;
      // agy receives the prompt on its command line: shorten the recap until it fits
      const bin = resolveBackendBinary(backend);
      const fits = (p) => argvPromptFits([bin?.cmd || backend, '-p', p], { viaShell: bin?.viaShell, reserve: 2000 });
      for (const budget of [
        { historyMessages: 6, historyChars: 2000 },
        { historyMessages: 4, historyChars: 1000 },
        { historyMessages: 2, historyChars: 500 },
        { historyMessages: 0 },
      ]) {
        if (fits(prompt)) break;
        prompt = promptWith(resumeId, budget);
      }
      return prompt;
    };

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    let clientGone = false;
    let child = null;
    let settled = false;
    let pendingSessionId = null;
    let emittedText = false;

    const heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n');
    }, HEARTBEAT_MS);

    const finish = () => {
      settled = true;
      clearInterval(heartbeat);
      if (activeRuns.get(key) === run) activeRuns.delete(key);
      if (!res.writableEnded) res.end();
    };

    const run = {
      // A newer request or a reset for the same paper took over: end this stream too, so its
      // client is not left waiting on heartbeats
      cancel() {
        if (settled) return;
        clientGone = true;
        killTree(child);
        writeSse(res, 'error', { message: '这一轮已被同一篇论文的新请求或「新对话」中断。' });
        finish();
      },
    };
    activeRuns.set(key, run);

    res.on('close', () => {
      if (settled) return;
      clientGone = true;
      killTree(child);
      clearInterval(heartbeat);
      if (activeRuns.get(key) === run) activeRuns.delete(key);
      log(`Client disconnected, stopped ${backend} run for ${itemKey}`);
    });

    const start = (resumeId, isRetry) => {
      pendingSessionId = null;
      child = spawnCliTurn({
        backend,
        prompt: promptFor(resumeId),
        pdfPath,
        sessionId: resumeId,
        model,
        onStatus: (text) => writeSse(res, 'status', { text }),
        onSessionId: (id) => {
          pendingSessionId = id;
        },
        onDelta: (text) => {
          emittedText = true;
          writeSse(res, 'delta', { text });
        },
        onDone: ({ fullText, sessionId }) => {
          if (clientGone) return;
          const sess = getSession(itemKey, backend);
          sess.sessionId = sessionId || pendingSessionId || resumeId || null;
          sess.messages.push(
            { role: 'user', content: userDisplayText, ts: Date.now() },
            { role: 'assistant', content: fullText, ts: Date.now() },
          );
          sess.updatedAt = Date.now();
          saveSessions();
          writeSse(res, 'done', { fullText, sessionId: sess.sessionId });
          finish();
        },
        onError: (msg, info) => {
          if (clientGone) return;
          // The stored CLI session can disappear (cleared history, interrupted first turn).
          // Start over once with the full paper context and a recap of the saved conversation.
          if (resumeId && !isRetry && !emittedText && !info?.tooLong) {
            log(`Resume of ${backend} session failed (${String(msg).slice(0, 120)}), retrying with full context`);
            writeSse(res, 'status', { text: '原会话已失效，正在带上论文上下文重新开始...' });
            const sess = sessions[key];
            if (sess) sess.sessionId = null;
            start(null, true);
            return;
          }
          writeSse(res, 'error', { message: String(msg || 'CLI 返回错误') });
          finish();
        },
      });
      if (!child && !settled) finish();
    };

    log(`chat ${backend} ${itemKey} mode=${mode} resume=${priorSessionId ? 'yes' : 'no'}`);
    start(priorSessionId, false);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/recommend-notes') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }

    const { backends, defaultBackend } = detectBackends();
    const backend = textField(body.backend) || defaultBackend;
    if (backend && !BACKENDS.includes(backend)) {
      return sendJson(res, 400, { ok: false, error: `未知的后端：${backend.slice(0, 40)}` });
    }
    if (!backend || !backends[backend]) {
      const refreshed = detectBackends(true);
      if (!backend || !refreshed.backends[backend]) {
        return sendJson(res, 400, {
          ok: false,
          error: backend
            ? `未在本机找到 ${backend} CLI，请先安装它，或在侧边栏切换到其他后端。`
            : '未检测到可用的本地 CLI（claude / agy / codex）。',
        });
      }
    }

    const itemKey = textField(body.itemKey) || 'default';
    const model = validateModelName(body.model === undefined ? '' : body.model);
    if (model === null) {
      return sendJson(res, 400, { ok: false, error: '模型名称格式无效，只允许字母、数字及 . _ - : / @ 且不能以 - 开头。' });
    }
    let messages = sanitizeRecommendMessages(body.messages);
    if (!messages.length) {
      messages = sanitizeRecommendMessages(peekSession(itemKey, backend)?.messages);
    }
    if (!messages.some((m) => m.role === 'assistant')) {
      return sendJson(res, 400, { ok: false, error: '当前对话还没有可提炼的 AI 回复，请先拆解论文或提问。' });
    }

    const promptArgs = {
      title: textField(body.title),
      authors: textField(body.authors),
      year: textField(body.year),
      messages,
    };
    let prompt = buildRecommendPrompt(promptArgs);
    if (backend === 'agy') {
      // agy receives the prompt on its command line: trim transcript budget until it fits
      const bin = resolveBackendBinary(backend);
      const fits = (p) => argvPromptFits([bin?.cmd || backend, '-p', p], { viaShell: bin?.viaShell, reserve: 2000 });
      for (const budget of [
        { maxMessages: 16, maxTotalChars: 20000 },
        { maxMessages: 10, maxTotalChars: 12000 },
        { maxMessages: 6, maxTotalChars: 6000 },
        { maxMessages: 4, maxTotalChars: 3000 },
        { maxMessages: 2, maxTotalChars: 1600 },
      ]) {
        if (fits(prompt)) break;
        prompt = buildRecommendPrompt({ ...promptArgs, ...budget });
      }
    }

    const recKey = `recommend::${sessionKey(itemKey, backend)}`;
    cancelRun(recKey);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    let clientGone = false;
    let child = null;
    let settled = false;

    const heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n');
    }, HEARTBEAT_MS);

    const finish = () => {
      settled = true;
      clearInterval(heartbeat);
      if (activeRuns.get(recKey) === run) activeRuns.delete(recKey);
      if (!res.writableEnded) res.end();
    };

    const run = {
      cancel() {
        if (settled) return;
        clientGone = true;
        killTree(child);
        writeSse(res, 'error', { message: '这次推荐提炼已被新的请求取消。' });
        finish();
      },
    };
    activeRuns.set(recKey, run);

    res.on('close', () => {
      if (settled) return;
      clientGone = true;
      killTree(child);
      clearInterval(heartbeat);
      if (activeRuns.get(recKey) === run) activeRuns.delete(recKey);
      log(`Client disconnected, stopped ${backend} recommend-notes for ${itemKey}`);
    });

    log(`recommend-notes ${backend} ${itemKey} messages=${messages.length}`);
    child = spawnCliTurn({
      backend,
      prompt,
      pdfPath: '',
      sessionId: null,
      model,
      noTools: true,
      statusLabel: `正在用 ${backend}${model ? ` (${model})` : ''} 提炼值得存入笔记的要点...`,
      onStatus: (text) => writeSse(res, 'status', { text }),
      onDone: ({ fullText }) => {
        if (clientGone) return;
        const { items, fallback } = parseRecommendedNotes(fullText);
        if (!items.length) {
          writeSse(res, 'error', { message: 'AI 没有返回可整理的笔记建议，请再试一次。' });
        } else {
          writeSse(res, 'done', { items, fallback, backend, messageCount: messages.length });
        }
        finish();
      },
      onError: (msg) => {
        if (clientGone) return;
        writeSse(res, 'error', { message: String(msg || '提炼推荐笔记失败') });
        finish();
      },
    });
    if (!child && !settled) finish();
    return;
  }

  if (req.method === 'GET' && url.pathname === '/auth/status') {
    const { defaultBackend } = detectBackends();
    const backend = textField(url.searchParams.get('backend')) || defaultBackend || 'claude';
    if (!BACKENDS.includes(backend)) {
      return sendJson(res, 400, { ok: false, error: `未知的后端：${backend.slice(0, 40)}` });
    }
    const status = await queryBackendAuthStatus(backend);
    return sendJson(res, 200, status);
  }

  if (req.method === 'POST' && url.pathname === '/auth/relogin') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }

    const { backends, defaultBackend } = detectBackends();
    const backend = textField(body.backend) || defaultBackend;
    if (backend && !BACKENDS.includes(backend)) {
      return sendJson(res, 400, { ok: false, error: `未知的后端：${backend.slice(0, 40)}` });
    }
    if (!backend || !backends[backend]) {
      const refreshed = detectBackends(true);
      if (!backend || !refreshed.backends[backend]) {
        return sendJson(res, 400, {
          ok: false,
          error: backend ? `未在本机找到 ${backend} CLI，请先安装。` : '未检测到可用的本地 CLI。',
        });
      }
    }

    const bin = resolveBackendBinary(backend);
    const logoutSpec = authCommandSpec(backend, 'logout');
    const loginSpec = authCommandSpec(backend, 'login');
    if (!bin || !loginSpec) {
      return sendJson(res, 400, { ok: false, error: `${backend} 不支持在插件内切换登录。` });
    }

    const authKey = `auth::${backend}`;
    cancelRun(authKey);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    let clientGone = false;
    let activeChild = null;
    let settled = false;
    let emittedUrl = '';

    const heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n');
    }, HEARTBEAT_MS);

    const finish = () => {
      settled = true;
      clearInterval(heartbeat);
      if (activeRuns.get(authKey) === run) activeRuns.delete(authKey);
      if (!res.writableEnded) res.end();
    };

    const run = {
      cancel() {
        if (settled) return;
        clientGone = true;
        killTree(activeChild);
        writeSse(res, 'error', { message: '登录流程已被新的登录请求取消。' });
        finish();
      },
    };
    activeRuns.set(authKey, run);

    res.on('close', () => {
      if (settled) return;
      clientGone = true;
      killTree(activeChild);
      clearInterval(heartbeat);
      if (activeRuns.get(authKey) === run) activeRuns.delete(authKey);
      log(`Client disconnected, stopped ${backend} auth relogin`);
    });

    log(`auth relogin ${backend} logoutFirst=${body.logoutFirst !== false}`);
    if (body.logoutFirst !== false && logoutSpec) {
      writeSse(res, 'status', { text: `正在退出 ${backend} 旧账号...` });
      await runCliCommand(bin, logoutSpec, {
        timeoutMs: 15000,
        onChild: (c) => {
          activeChild = c;
          if (clientGone) killTree(c);
        },
      });
      activeChild = null;
      if (clientGone || settled) return;
    }

    writeSse(res, 'status', { text: `正在打开浏览器登录 ${backend} 新账号，请在浏览器中完成授权...` });
    const loginResult = await runCliCommand(bin, loginSpec, {
      timeoutMs: AUTH_LOGIN_TIMEOUT_MS,
      onChild: (c) => {
        activeChild = c;
        if (clientGone) killTree(c);
      },
      onLine: (line) => {
        if (clientGone || settled) return;
        const foundUrl = extractAuthUrl(line);
        if (foundUrl && foundUrl !== emittedUrl) {
          emittedUrl = foundUrl;
          writeSse(res, 'url', { url: foundUrl });
        }
        const clean = stripAnsi(line).trim();
        if (clean && !/^https?:\/\//i.test(clean) && !/token|secret|cookie|bearer/i.test(clean) && clean.length <= 160) {
          writeSse(res, 'status', { text: clean });
        }
      },
    });
    activeChild = null;
    if (clientGone || settled) return;

    if (loginResult.timedOut) {
      writeSse(res, 'error', { message: '等待浏览器登录超时，请重试。' });
      finish();
      return;
    }
    if (loginResult.code !== 0) {
      const detail = stripAnsi(loginResult.stderr || loginResult.stdout).trim().slice(-400);
      writeSse(res, 'error', { message: detail || `${backend} 登录未完成（退出码 ${loginResult.code}）` });
      finish();
      return;
    }

    const clearedSessions = clearBackendSessionIds(backend);
    const status = await queryBackendAuthStatus(backend);
    if (clientGone || settled) return;
    writeSse(res, 'done', { backend, status, clearedSessions });
    finish();
    return;
  }

  sendJson(res, 404, { ok: false, error: 'Not found' });
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    // Every request gets an answer, even when handling it throws
    log(`Request ${req.method} ${req.url} failed:`, err?.stack || err);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Internal bridge error' });
    else if (!res.writableEnded) res.end();
  });
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[bridge] Port ${PORT} is already in use. Another bridge may already be running; close it or set TLA_BRIDGE_PORT.`);
    process.exit(2);
  }
  console.error('[bridge] Server error:', err);
  process.exit(1);
});

process.on('uncaughtException', (err) => {
  console.error('[bridge] Uncaught exception:', err);
});

/** Delete the token file only while it still holds this bridge's token. */
function removeTokenFile() {
  try {
    if (fs.readFileSync(TOKEN_FILE, 'utf8').trim() === TOKEN) fs.unlinkSync(TOKEN_FILE);
  } catch {}
}

let exiting = false;

/** Stop the CLIs, close the listener, remove the token file, then exit. */
function gracefulExit(code = 0) {
  if (exiting) return;
  exiting = true;
  for (const key of [...activeRuns.keys()]) cancelRun(key);
  removeTokenFile();
  server.close(() => process.exit(code));
  server.closeAllConnections?.();
  setTimeout(() => process.exit(code), 1500).unref();
}

process.on('SIGINT', () => gracefulExit(0));
process.on('SIGTERM', () => gracefulExit(0));

server.listen(PORT, HOST, () => {
  try {
    fs.writeFileSync(TOKEN_FILE, TOKEN, { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    console.error('[bridge] Failed to write token file:', err.message);
  }
  const { backends, defaultBackend } = detectBackends(true);
  for (const b of BACKENDS) {
    const bin = detectCache.bins[b];
    if (bin) log(`${b}: ${[bin.cmd, ...bin.prefixArgs].join(' ')}${bin.viaShell ? ' (via cmd.exe)' : ''}`);
  }
  log(`think-like-author bridge ${VERSION} listening on http://${HOST}:${PORT}`);
  log(`Skill: ${SKILL_MD} (${fs.existsSync(SKILL_MD) ? 'found' : 'missing'})`);
  log('Available CLIs:', JSON.stringify(backends), `(default: ${defaultBackend})`);
});
