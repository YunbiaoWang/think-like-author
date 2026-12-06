#!/usr/bin/env node
/**
 * Think Like Author — Local CLI Bridge Server for Zotero
 * Zero external dependencies (Node.js 18+).
 * Bridges Zotero sidebar requests to local Claude Code / Antigravity (agy) / Codex CLIs
 * with SSE streaming and per-paper multi-turn session persistence.
 *
 * Access control: the server listens on 127.0.0.1 only, sends no CORS headers, validates the
 * Host header, and requires a per-start random token (written to bridge/.bridge-token) on every
 * endpoint except /health. Web pages cannot read that file, so they cannot drive the local CLIs.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const VERSION = '0.2.0';
const PROTOCOL = 2;
const HOST = '127.0.0.1';
const PORT = Number(process.env.TLA_BRIDGE_PORT || 17420);
const SKILL_DIR = process.env.TLA_SKILL_DIR || path.resolve(__dirname, '..', '..');
const SKILL_MD = path.join(SKILL_DIR, 'SKILL.md');
const SESSIONS_FILE = path.join(__dirname, 'sessions.json');
const TOKEN_FILE = path.join(__dirname, '.bridge-token');
const TOKEN = process.env.TLA_BRIDGE_TOKEN || crypto.randomBytes(24).toString('hex');
const IS_WIN = process.platform === 'win32';
const HEARTBEAT_MS = 15000;
const DETECT_TTL_MS = 30000;

function log(...args) {
  console.log(`[bridge ${new Date().toISOString().slice(11, 19)}]`, ...args);
}

// ---------- Session Store ----------

function loadSessions() {
  try {
    if (fs.existsSync(SESSIONS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    }
  } catch (err) {
    log('Failed to read sessions.json:', err.message);
  }
  return {};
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

function whichSync(cmd) {
  const tool = IS_WIN ? 'where.exe' : 'which';
  const res = spawnSync(tool, [cmd], { encoding: 'utf8', windowsHide: true });
  if (res.status === 0 && res.stdout) {
    const lines = res.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (lines.length > 0) return lines[0];
  }
  return null;
}

/**
 * npm installs CLIs on Windows as .cmd shims. Running a shim needs cmd.exe, which re-parses
 * arguments (paths containing spaces or & break). Resolve the shim to the real .exe or .js
 * entry point so the CLI can be spawned directly.
 */
function resolveWindowsShim(shimPath) {
  try {
    const text = fs.readFileSync(shimPath, 'utf8');
    const dir = path.dirname(shimPath);
    const re = /"%dp0%\\([^"]+?\.(exe|js|mjs|cjs))"/gi;
    let match;
    let jsEntry = null;
    while ((match = re.exec(text)) !== null) {
      const rel = match[1];
      const full = path.join(dir, rel);
      if (/node\.exe$/i.test(rel) || !fs.existsSync(full)) continue;
      if (/\.exe$/i.test(rel)) return { cmd: full, prefixArgs: [] };
      jsEntry = jsEntry || full;
    }
    if (jsEntry) return { cmd: process.execPath, prefixArgs: [jsEntry] };
  } catch {}
  return null;
}

function resolveFromPath(names) {
  for (const name of names) {
    const hit = whichSync(name);
    if (!hit) continue;
    if (IS_WIN && /\.(cmd|bat)$/i.test(hit)) {
      return resolveWindowsShim(hit) || { cmd: hit, prefixArgs: [], viaShell: true };
    }
    if (IS_WIN && !/\.(exe|com)$/i.test(hit)) continue; // extensionless POSIX shim, skip
    return { cmd: hit, prefixArgs: [] };
  }
  return null;
}

function resolveBackendBinaryUncached(backend) {
  if (backend === 'claude') {
    if (IS_WIN) {
      const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
      const candidates = [
        path.join(appData, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
        path.join(os.homedir(), '.local', 'bin', 'claude.exe'),
      ];
      for (const exe of candidates) {
        if (fs.existsSync(exe)) return { cmd: exe, prefixArgs: [] };
      }
      return resolveFromPath(['claude.exe', 'claude.cmd']);
    }
    return resolveFromPath(['claude']);
  }

  if (backend === 'agy') {
    if (IS_WIN) {
      const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
      const exe = path.join(localAppData, 'agy', 'bin', 'agy.exe');
      if (fs.existsSync(exe)) return { cmd: exe, prefixArgs: [] };
      return resolveFromPath(['agy.exe', 'agy.cmd']);
    }
    return resolveFromPath(['agy']);
  }

  if (backend === 'codex') {
    return resolveFromPath(IS_WIN ? ['codex.exe', 'codex.cmd'] : ['codex']);
  }

  return null;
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

function buildPrompt({ title, authors, year, pdfPath, abstract, mode, message, fullContext, history }) {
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
  if (history && history.length) {
    lines.push('', '我们之前围绕这篇论文的对话记录如下，请在此基础上继续：');
    for (const m of history.slice(-8)) {
      const who = m.role === 'user' ? '我' : '你';
      lines.push(`【${who}】${String(m.content).slice(0, 4000)}`);
    }
  }
  lines.push('', `我的问题：${(message || '请用作者视角简明介绍这篇论文的核心思路。').trim()}`);
  return lines.join('\n');
}

// ---------- CLI Runners ----------

function quoteForCmd(arg) {
  return `"${String(arg).replace(/"/g, '""')}"`;
}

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

function spawnCliTurn({ backend, prompt, pdfPath, sessionId, onDelta, onStatus, onSessionId, onDone, onError }) {
  const bin = resolveBackendBinary(backend);
  if (!bin) {
    onError(`未在本机找到 ${backend} CLI，请先安装或切换其他后端。`);
    return null;
  }

  const pdfDir = pdfPath && fs.existsSync(pdfPath) ? path.dirname(pdfPath) : null;
  const cwd = pdfDir || SKILL_DIR;

  // Clean env so the CLIs don't think they run nested inside another agent session
  const env = { ...process.env };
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
      '--allowedTools', 'Read,Bash,Glob,Grep',
    ];
    if (pdfDir) args.push('--add-dir', pdfDir);
    if (fs.existsSync(SKILL_DIR)) args.push('--add-dir', SKILL_DIR);
    if (sessionId) args.push('--resume', sessionId);
  } else if (backend === 'agy') {
    useStdin = false;
    args = ['--output-format', 'stream-json', '--mode', 'auto'];
    if (pdfDir) args.push('--add-dir', pdfDir);
    if (fs.existsSync(SKILL_DIR)) args.push('--add-dir', SKILL_DIR);
    if (sessionId) args.push('--resume', sessionId);
    args.push('-p', prompt);
  } else if (backend === 'codex') {
    if (sessionId) {
      args = ['exec', 'resume', sessionId, '--skip-git-repo-check', '--json', '-'];
    } else {
      args = ['exec', '--skip-git-repo-check', '--json', '--cd', cwd, '-'];
    }
  }

  onStatus(`正在通过 ${backend} 读取论文并生成回复...`);

  let child;
  try {
    const spawnOpts = { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] };
    if (bin.viaShell) {
      const line = [quoteForCmd(bin.cmd), ...args.map(quoteForCmd)].join(' ');
      child = spawn(line, [], { ...spawnOpts, shell: true });
    } else {
      child = spawn(bin.cmd, [...bin.prefixArgs, ...args], spawnOpts);
    }
  } catch (err) {
    onError(`启动 ${backend} 进程失败：${err.message}`);
    return null;
  }

  child.stdin.on('error', () => {});
  if (useStdin) child.stdin.write(prompt, 'utf8');
  child.stdin.end();

  let stdoutBuf = '';
  let stderrBuf = '';
  let accumulated = '';
  let fallbackResult = '';
  let capturedSessionId = sessionId || null;
  let finished = false;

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
    if (!trimmed || !trimmed.startsWith('{')) return;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return;
    }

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
        fail(`Codex：${msg}`);
      }
    }
  }

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() ?? '';
    for (const line of lines) handleJsonLine(line);
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrBuf = (stderrBuf + chunk).slice(-4000);
  });

  child.on('error', (err) => {
    fail(`启动 ${backend} 进程失败：${err.message}`);
  });

  child.on('close', (code) => {
    if (stdoutBuf.trim()) handleJsonLine(stdoutBuf);
    if (finished) return;

    const finalText = (accumulated || fallbackResult || '').trim();
    if (!finalText) {
      const errDetail = stderrBuf.trim().slice(-600);
      fail(errDetail || `${backend} 未返回内容（退出码 ${code}）`);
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
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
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
  const given = String(req.headers['x-tla-token'] || '');
  if (given.length !== TOKEN.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(TOKEN));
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

const server = http.createServer(async (req, res) => {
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
    });
  }

  if (req.method === 'POST' && url.pathname === '/session/reset') {
    try {
      const body = await readJsonBody(req);
      const key = sessionKey(body.itemKey, body.backend);
      cancelRun(key);
      delete sessions[key];
      saveSessions();
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/shutdown') {
    sendJson(res, 200, { ok: true });
    log('Shutdown requested');
    for (const key of [...activeRuns.keys()]) cancelRun(key);
    setTimeout(() => process.exit(0), 150);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/chat') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }

    const { backends, defaultBackend } = detectBackends();
    const backend = body.backend || defaultBackend;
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

    const itemKey = body.itemKey || 'default';
    const mode = body.mode || 'ask';
    const key = sessionKey(itemKey, backend);

    cancelRun(key);
    if (body.reset) {
      delete sessions[key];
      saveSessions();
    }

    const prior = peekSession(itemKey, backend);
    const priorSessionId = prior?.sessionId || null;
    const priorMessages = prior?.messages || [];

    const userDisplayText = (() => {
      if (body.message && String(body.message).trim()) return String(body.message).trim();
      if (mode === 'mode1') return '开始分步复盘（Mode 1）';
      if (mode === 'mode1_full') return '一次讲完这篇论文（Mode 1 全文）';
      if (mode === 'mode2') return '开始决策闯关（Mode 2）';
      return '请介绍这篇论文的核心研究逻辑';
    })();

    const promptFor = (resumeId) => buildPrompt({
      title: body.title,
      authors: body.authors,
      year: body.year,
      pdfPath: body.pdfPath,
      abstract: body.abstract,
      mode,
      message: body.message,
      fullContext: !resumeId || mode !== 'ask',
      history: resumeId ? null : priorMessages,
    });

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

    const run = {
      cancel() {
        clientGone = true;
        killTree(child);
      },
    };
    activeRuns.set(key, run);

    const finish = () => {
      settled = true;
      clearInterval(heartbeat);
      if (activeRuns.get(key) === run) activeRuns.delete(key);
      if (!res.writableEnded) res.end();
    };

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
        pdfPath: body.pdfPath,
        sessionId: resumeId,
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
        onError: (msg) => {
          if (clientGone) return;
          // The stored CLI session can disappear (cleared history, interrupted first turn).
          // Start over once with the full paper context and a recap of the saved conversation.
          if (resumeId && !isRetry && !emittedText) {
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

  sendJson(res, 404, { ok: false, error: 'Not found' });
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

function cleanupAndExit() {
  for (const key of [...activeRuns.keys()]) cancelRun(key);
  process.exit(0);
}
process.on('SIGINT', cleanupAndExit);
process.on('SIGTERM', cleanupAndExit);

server.listen(PORT, HOST, () => {
  try {
    fs.writeFileSync(TOKEN_FILE, TOKEN, { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    console.error('[bridge] Failed to write token file:', err.message);
  }
  const { backends, defaultBackend } = detectBackends(true);
  log(`think-like-author bridge ${VERSION} listening on http://${HOST}:${PORT}`);
  log(`Skill: ${SKILL_MD} (${fs.existsSync(SKILL_MD) ? 'found' : 'missing'})`);
  log('Available CLIs:', JSON.stringify(backends), `(default: ${defaultBackend})`);
});
