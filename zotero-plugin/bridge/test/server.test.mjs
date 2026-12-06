// Run with: node --test bridge/test/*.test.mjs
// Starts the real bridge against stand-in `codex` installs living in folders with Chinese
// characters and spaces. Session data goes to a temp folder (TLA_BRIDGE_DATA_DIR).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const IS_WIN = process.platform === 'win32';
const winOnly = { skip: !IS_WIN && 'Windows only' };
const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs');
const PDF_NAME = 'Bao 等 - 2026 - Can artificial intelligence improve gender equality Evidence from a natural experiment.pdf';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tla-bridge-test-'));
const bridges = [];
test.after(async () => {
  for (const b of bridges) b.child.kill();
  await new Promise((r) => setTimeout(r, 300));
  fs.rmSync(root, { recursive: true, force: true });
});

// Speaks the `codex exec --json` protocol and reports what it was started with
const FAKE_CODEX_JS = `
const fs = require('fs');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const args = process.argv.slice(2);
  const pdf = (/本地 PDF 路径：(.+)/.exec(input) || [])[1];
  const report = { args, cwd: process.cwd(), pdf: pdf || null, pdfReadable: Boolean(pdf && fs.existsSync(pdf)), prompt: input };
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  out({ type: 'thread.started', thread_id: 'thread-测试-1' });
  out({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(report) } });
  out({ type: 'turn.completed' });
});
`;

const NPM_CMD = `@ECHO off\r
GOTO start\r
:find_dp0\r
SET dp0=%~dp0\r
EXIT /b\r
:start\r
SETLOCAL\r
CALL :find_dp0\r
\r
IF EXIST "%dp0%\\node.exe" (\r
  SET "_prog=%dp0%\\node.exe"\r
) ELSE (\r
  SET "_prog=node"\r
  SET PATHEXT=%PATHEXT:;.JS;=;%\r
)\r
\r
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r
`;

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

async function startBridge(name, port, binDir) {
  const home = path.join(root, name, 'Users', '张三');
  const dataDir = path.join(root, name, 'data');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const env = {
    SystemRoot: process.env.SystemRoot,
    ComSpec: process.env.ComSpec,
    TEMP: os.tmpdir(),
    TMP: os.tmpdir(),
    Path: [binDir, path.join(process.env.SystemRoot, 'System32')].join(';'),
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TLA_BRIDGE_PORT: String(port),
    TLA_BRIDGE_TOKEN: 'test-token',
    TLA_BRIDGE_DATA_DIR: dataDir,
  };
  const child = spawn(process.execPath, [SERVER], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let logText = '';
  child.stdout.on('data', (d) => (logText += d));
  child.stderr.on('data', (d) => (logText += d));
  const bridge = { child, base: `http://127.0.0.1:${port}`, dataDir, log: () => logText };
  bridges.push(bridge);
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${bridge.base}/health`);
      if (res.ok) {
        bridge.health = await res.json();
        return bridge;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`bridge did not start:\n${logText}`);
}

async function chat(bridge, body) {
  const res = await fetch(`${bridge.base}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-TLA-Token': 'test-token' },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200);
  const events = [];
  for (const block of (await res.text()).split(/\r?\n\r?\n/)) {
    const ev = /^event: (.+)$/m.exec(block);
    const data = /^data: (.+)$/m.exec(block);
    if (ev && data) events.push({ event: ev[1], data: JSON.parse(data[1]) });
  }
  return events;
}

async function session(bridge, itemKey) {
  const res = await fetch(`${bridge.base}/session?itemKey=${itemKey}&backend=codex`, { headers: { 'X-TLA-Token': 'test-token' } });
  return res.json();
}

function makePdf(name) {
  return write(path.join(root, name, 'Zotero 文献库', 'storage', 'AB12CD34', PDF_NAME), '%PDF-1.4\n');
}

const paper = (pdfPath) => ({
  itemKey: 'TESTKEY1',
  backend: 'codex',
  title: 'Can artificial intelligence improve gender equality? Evidence from a natural experiment',
  authors: 'Leo Bao, Difang Huang, Chen Lin',
  year: '2026',
  pdfPath,
});

test('codex installed under a Chinese user folder with spaces answers, with a Chinese PDF filename', winOnly, async () => {
  const binDir = path.join(root, 'ok', 'Users', '张三', 'App Data 漫游', 'npm');
  write(path.join(binDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'), FAKE_CODEX_JS);
  write(path.join(binDir, 'codex.cmd'), NPM_CMD);
  const bridge = await startBridge('ok', 17431, binDir);
  assert.match(bridge.health.version, /^\d+\.\d+\.\d+$/);
  assert.equal(bridge.health.backends.codex, true);

  const pdf = makePdf('ok');
  const first = await chat(bridge, { ...paper(pdf), mode: 'mode1_full', reset: true });
  const done = first.find((e) => e.event === 'done');
  assert.ok(done, JSON.stringify(first) + bridge.log());
  const report = JSON.parse(done.data.fullText);
  assert.equal(report.pdf, pdf);
  assert.equal(report.pdfReadable, true);
  assert.equal(report.cwd, path.dirname(pdf));
  assert.deepEqual(report.args, ['exec', '--skip-git-repo-check', '--json', '--cd', path.dirname(pdf), '-']);
  assert.equal(done.data.sessionId, 'thread-测试-1');

  // the follow-up chip resumes the stored CLI session
  const second = await chat(bridge, { ...paper(pdf), mode: 'ask', message: '把刚才这段再用更直白的大白话举个例子讲一遍' });
  const done2 = second.find((e) => e.event === 'done');
  assert.ok(done2, JSON.stringify(second));
  const report2 = JSON.parse(done2.data.fullText);
  assert.deepEqual(report2.args, ['exec', 'resume', 'thread-测试-1', '--skip-git-repo-check', '--json', '-']);
  assert.equal(report2.prompt, '把刚才这段再用更直白的大白话举个例子讲一遍');

  const saved = await session(bridge, 'TESTKEY1');
  assert.deepEqual(saved.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);
});

test('a CLI that cannot start reports a readable error and leaves no session behind', winOnly, async () => {
  const binDir = path.join(root, 'broken', '李四 的 工具');
  // an opaque batch file that points at a folder that does not exist: cmd.exe answers
  // "The system cannot find the path specified." in the console code page
  const shim = write(path.join(binDir, 'codex.cmd'), '@call "%~dp0卸载掉的 目录\\real-codex" %*\r\n');
  const bridge = await startBridge('broken', 17432, binDir);
  assert.equal(bridge.health.backends.codex, true);

  const pdf = makePdf('broken');
  for (const body of [
    { ...paper(pdf), mode: 'mode1_full', reset: true },
    { ...paper(pdf), mode: 'ask', message: '把刚才这段再用更直白的大白话举个例子讲一遍' },
  ]) {
    const events = await chat(bridge, body);
    assert.equal(events.find((e) => e.event === 'done'), undefined);
    const err = events.find((e) => e.event === 'error');
    assert.ok(err, JSON.stringify(events));
    const msg = err.data.message;
    assert.ok(!msg.includes('�'), msg);
    assert.match(msg, /codex 未能启动/);
    assert.match(msg, /cannot find the path specified|系统找不到指定的路径/);
    assert.ok(msg.includes(`启动命令：${shim}`), msg);
  }

  const saved = await session(bridge, 'TESTKEY1');
  assert.deepEqual(saved.messages, []);
  assert.equal(saved.sessionId, null);
  const file = path.join(bridge.dataDir, 'sessions.json');
  assert.deepEqual(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}, {});
});
