// Run with: node --test bridge/test/*.test.mjs
// Starts the real bridge with stand-in claude / agy / codex CLIs and sends it hostile requests,
// awkward paths, concurrent turns and damaged session files.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const IS_WIN = process.platform === 'win32';
const winOnly = { skip: !IS_WIN && 'Windows only' };
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = process.env.TLA_TEST_SERVER || path.join(HERE, '..', 'server.mjs');
const TOKEN = 'test-token';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tla-hardening-'));
const bridges = [];
test.after(async () => {
  for (const b of bridges) b.child.kill();
  await sleep(300);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

// ---------- Stand-in CLI ----------

// Speaks the JSON stream of each CLI and picks a behaviour from a [[scenario:name]] marker in
// the prompt. Serialized into a file; it must not use anything from this module's scope.
function fakeCli(kind) {
  const fs = require('fs');
  const path = require('path');
  const { spawn } = require('child_process');
  const args = process.argv.slice(2);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const raw = (buf) => new Promise((r) => process.stdout.write(buf, r));
  const line = (obj) => raw(JSON.stringify(obj) + '\n');

  const sessionLine = (id) => {
    if (kind === 'claude') return { type: 'system', subtype: 'init', session_id: id };
    if (kind === 'agy') return { event: 'step_update', step_update: { conversation_id: id, step_type: 'user_input' } };
    return { type: 'thread.started', thread_id: id };
  };
  const textLine = (text) => {
    if (kind === 'claude') {
      return { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } };
    }
    if (kind === 'agy') return { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: text } };
    return { type: 'item.completed', item: { type: 'agent_message', text } };
  };
  const endLine = () => {
    if (kind === 'claude') return { type: 'result', is_error: false, result: '' };
    if (kind === 'agy') return { event: 'result', result: { status: 'SUCCESS' } };
    return { type: 'turn.completed' };
  };

  async function main(prompt) {
    // Handle auth subcommands used by /auth/status and /auth/relogin
    const authFile = process.env.FAKE_CLI_OUT ? path.join(process.env.FAKE_CLI_OUT, `auth-${kind}.json`) : null;
    const readAuth = () => {
      try {
        return authFile && fs.existsSync(authFile) ? JSON.parse(fs.readFileSync(authFile, 'utf8')) : { loggedIn: true, email: 'old@example.com', subscriptionType: 'max' };
      } catch {
        return { loggedIn: false };
      }
    };
    const writeAuth = (obj) => {
      if (authFile) fs.writeFileSync(authFile, JSON.stringify(obj));
    };

    if (kind === 'agy' && args[0] === 'models') {
      process.stdout.write('Fetching available models...\ngemini-fake-pro\tGemini Fake Pro\nclaude-fake-opus\tClaude Fake Opus\n');
      return;
    }

    const isStatus = (kind === 'claude' && args[0] === 'auth' && args[1] === 'status') || (kind === 'codex' && args[0] === 'login' && args[1] === 'status');
    if (isStatus) {
      const cur = readAuth();
      if (kind === 'claude') process.stdout.write(JSON.stringify(cur) + '\n');
      else process.stdout.write((cur.loggedIn ? 'Logged in using ChatGPT' : 'Not logged in') + '\n');
      process.exitCode = cur.loggedIn ? 0 : 1;
      return;
    }
    const isLogout = (kind === 'claude' && args[0] === 'auth' && args[1] === 'logout') || ((kind === 'codex' || kind === 'agy') && args[0] === 'logout');
    if (isLogout) {
      writeAuth({ loggedIn: false, loggedOutOnce: true });
      process.stdout.write('Logged out\n');
      return;
    }
    const isLogin = (kind === 'claude' && args[0] === 'auth' && args[1] === 'login') || ((kind === 'codex' || kind === 'agy') && args[0] === 'login');
    if (isLogin) {
      const modeFile = process.env.FAKE_CLI_OUT ? path.join(process.env.FAKE_CLI_OUT, `auth-mode-${kind}.txt`) : null;
      const mode = modeFile && fs.existsSync(modeFile) ? fs.readFileSync(modeFile, 'utf8').trim() : 'ok';
      if (mode === 'slow') {
        const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
        process.stdout.write('Open https://claude.ai/oauth/authorize?state=slow\n');
        fs.writeFileSync(
          path.join(process.env.FAKE_CLI_OUT, 'slow-auth.json'),
          JSON.stringify({ pid: process.pid, grandchild: grandchild.pid }),
        );
        await sleep(120000);
        return;
      }
      process.stdout.write('Opening browser: https://claude.ai/oauth/authorize?client_id=test\n');
      await sleep(40);
      writeAuth({ loggedIn: true, email: 'new@example.com', subscriptionType: 'pro' });
      process.stdout.write('Login successful\n');
      return;
    }

    const scenario = (/\[\[scenario:([\w-]+)\]\]/.exec(prompt) || [])[1] || 'echo';

    if (args.includes('gone-session')) {
      // A saved session the CLI no longer knows
      process.stderr.write('Error: conversation not found\n');
      process.exitCode = 1;
      return;
    }
    if (scenario === 'empty') return;

    if (scenario === 'slow') {
      // Leaves a grandchild running so the test can see the whole tree being stopped
      const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
      await line(sessionLine('slow-1'));
      await line(textLine('started'));
      const tag = (/\[\[tag:([\w-]+)\]\]/.exec(prompt) || [])[1] || 'x';
      fs.writeFileSync(
        path.join(process.env.FAKE_CLI_OUT, `slow-${tag}.json`),
        JSON.stringify({ pid: process.pid, grandchild: grandchild.pid }),
      );
      await sleep(120000);
      return;
    }

    if (scenario === 'chunks') {
      // Noise before and between JSON lines, and a JSON line cut inside multi-byte characters
      await raw('Warning: 配置文件缺失，使用默认值\n');
      await line(sessionLine('chunks-1'));
      await raw('{ this is not json\n');
      const bytes = Buffer.from(JSON.stringify(textLine('第一性原理：p < 0.05 的效应量 😀 很小。')) + '\n', 'utf8');
      for (let i = 0; i < bytes.length; i += 7) {
        await raw(bytes.subarray(i, i + 7));
        await sleep(2);
      }
      await line(endLine());
      return;
    }

    if (scenario === 'bigline') {
      await line(sessionLine('big-1'));
      await line(textLine('长'.repeat(150000)));
      await line(endLine());
      return;
    }

    if (scenario === 'reconnect') {
      await line(sessionLine('rc-1'));
      await line({ type: 'error', message: 'Reconnecting... 1/5 (stream disconnected before completion)' });
      await line(textLine('answer after reconnect'));
      await line(endLine());
      return;
    }

    if (scenario === 'turnfailed') {
      await line(sessionLine('tf-1'));
      await line({ type: 'error', message: 'quota exceeded' });
      await line({ type: 'turn.failed', error: { message: 'quota exceeded' } });
      return;
    }

    if (scenario === 'recommend-json') {
      await line(sessionLine(`${kind}-rec-session`));
      const payload = {
        items: [
          {
            category: '关键取舍',
            title: '从对话提炼的核心取舍',
            reason: `由 ${kind} 无工具提炼`,
            markdown: `- 参数检查：\`${args.filter((a) => a !== prompt).join(' ')}\`\n- 保留出处（Table 2, p. 5）`,
          },
          {
            category: '可迁移习惯',
            title: '复盘后提炼可复用设计原则',
            reason: '方便写进下一篇研究',
            markdown: '每次先定义对照方案，再明确代价。',
          },
        ],
      };
      await line(textLine('```json\n' + JSON.stringify(payload) + '\n```'));
      await line(endLine());
      return;
    }

    await line(sessionLine(`${kind}-session-1`));
    await line(textLine(JSON.stringify({ kind, args, cwd: process.cwd(), prompt })));
    await line(endLine());
  }

  if (kind === 'agy') {
    const at = args.indexOf('-p');
    main(at === -1 ? '' : args[at + 1] || '');
  } else {
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => (input += d));
    process.stdin.on('end', () => main(input));
  }
}

const FAKE_LIB = write(path.join(root, 'lib', 'fake-cli.cjs'), `module.exports = ${fakeCli.toString()};\n`);

/** Install stand-in CLIs the way a package manager would: a launcher that runs a .js file. */
function installFakeClis(binDir, kinds = ['claude', 'agy', 'codex']) {
  for (const kind of kinds) {
    const call = `require(${JSON.stringify(FAKE_LIB)})(${JSON.stringify(kind)});\n`;
    if (IS_WIN) {
      write(path.join(binDir, 'lib', `${kind}-main.js`), call);
      write(path.join(binDir, `${kind}.cmd`), `@ECHO off\r\nnode "%~dp0\\lib\\${kind}-main.js" %*\r\n`);
    } else {
      write(path.join(binDir, kind), `#!/usr/bin/env node\n${call}`);
      fs.chmodSync(path.join(binDir, kind), 0o755);
    }
  }
  return binDir;
}

// ---------- Bridge harness ----------

function bridgeEnv(name, port, binDir, extra = {}) {
  const home = path.join(root, name, 'Users', '张三');
  const dataDir = path.join(root, name, 'data');
  const outDir = path.join(root, name, 'out');
  for (const d of [home, dataDir, outDir]) fs.mkdirSync(d, { recursive: true });
  const env = {
    TEMP: os.tmpdir(),
    TMP: os.tmpdir(),
    TMPDIR: os.tmpdir(),
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TLA_BRIDGE_PORT: String(port),
    TLA_BRIDGE_TOKEN: TOKEN,
    TLA_BRIDGE_DATA_DIR: dataDir,
    FAKE_CLI_OUT: outDir,
    ...extra,
  };
  if (IS_WIN) {
    env.SystemRoot = process.env.SystemRoot;
    env.ComSpec = process.env.ComSpec;
    env.Path = [binDir, path.join(process.env.SystemRoot, 'System32')].join(';');
  } else {
    env.PATH = [binDir, path.dirname(process.execPath), '/usr/bin', '/bin'].join(':');
  }
  return { env, dataDir, outDir };
}

async function startBridge(name, port, binDir, extra) {
  const { env, dataDir, outDir } = bridgeEnv(name, port, binDir, extra);
  const child = spawn(process.execPath, [SERVER], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let logText = '';
  child.stdout.on('data', (d) => (logText += d));
  child.stderr.on('data', (d) => (logText += d));
  const bridge = { child, port, base: `http://127.0.0.1:${port}`, dataDir, outDir, log: () => logText };
  bridges.push(bridge);
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(`${bridge.base}/health`);
      if (res.ok) {
        bridge.health = await res.json();
        return bridge;
      }
    } catch {}
    await sleep(100);
  }
  throw new Error(`bridge did not start:\n${logText}`);
}

function parseSse(text) {
  const events = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const ev = /^event: (.+)$/m.exec(block);
    const data = /^data: (.+)$/m.exec(block);
    if (ev && data) events.push({ event: ev[1], data: JSON.parse(data[1]) });
  }
  return events;
}

async function chat(bridge, body, { signal } = {}) {
  const res = await fetch(`${bridge.base}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-TLA-Token': TOKEN },
    body: JSON.stringify(body),
    // a stream that never ends must fail the test, not stall the suite
    signal: AbortSignal.any([AbortSignal.timeout(20000), ...(signal ? [signal] : [])]),
  });
  assert.equal(res.status, 200, await res.clone().text());
  return parseSse(await res.text());
}

const doneOf = (events) => events.find((e) => e.event === 'done')?.data;
const errorOf = (events) => events.find((e) => e.event === 'error')?.data.message;

async function getSession(bridge, itemKey, backend) {
  const q = `itemKey=${encodeURIComponent(itemKey)}&backend=${backend}`;
  const res = await fetch(`${bridge.base}/session?${q}`, { headers: { 'X-TLA-Token': TOKEN } });
  return res.json();
}

/** Low-level request, for headers and bodies that fetch() refuses to send. */
function rawRequest(bridge, { method = 'GET', pathname = '/health', headers = {}, body, timeoutMs = 4000 }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: bridge.port, method, path: pathname, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`no response within ${timeoutMs} ms`)));
    req.on('error', reject);
    req.end(body);
  });
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check, ms = 8000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(100);
  }
  return null;
}

function slowPids(bridge, tag) {
  return waitFor(() => {
    try {
      return JSON.parse(fs.readFileSync(path.join(bridge.outDir, `slow-${tag}.json`), 'utf8'));
    } catch {
      return null;
    }
  });
}

let mainBridge;
async function main() {
  mainBridge ||= await startBridge('main', 17441, installFakeClis(path.join(root, 'main', 'bin')));
  return mainBridge;
}

// ---------- HTTP hardening ----------

test('version is the same in the bridge, the add-on manifest and update.json', async () => {
  const bridge = await main();
  const pluginDir = path.join(HERE, '..', '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'addon', 'manifest.json'), 'utf8'));
  const update = JSON.parse(fs.readFileSync(path.join(pluginDir, 'update.json'), 'utf8'));
  assert.equal(bridge.health.version, manifest.version);
  assert.equal(update.addons[manifest.applications.zotero.id].updates.at(-1).version, manifest.version);
});

test('only /health answers without the token', async () => {
  const bridge = await main();
  const host = { Host: `127.0.0.1:${bridge.port}` };
  assert.equal((await rawRequest(bridge, { pathname: '/health', headers: host })).status, 200);
  for (const token of [undefined, '', 'wrong', 'test-tokeN', 'test-token2', TOKEN.slice(0, -1)]) {
    const headers = token === undefined ? host : { ...host, 'X-TLA-Token': token };
    assert.equal((await rawRequest(bridge, { pathname: '/session?itemKey=A', headers })).status, 401, String(token));
    const post = await rawRequest(bridge, { method: 'POST', pathname: '/shutdown', headers, body: '{}' });
    assert.equal(post.status, 401, String(token));
  }
  assert.equal((await rawRequest(bridge, { pathname: '/session?itemKey=A', headers: { ...host, 'X-TLA-Token': TOKEN } })).status, 200);
});

test('a token of the right length holding non-ASCII bytes is rejected, not left hanging', async () => {
  const bridge = await main();
  const res = await rawRequest(bridge, {
    pathname: '/session?itemKey=A',
    headers: { Host: `127.0.0.1:${bridge.port}`, 'X-TLA-Token': 'é'.repeat(TOKEN.length) },
  });
  assert.equal(res.status, 401);
});

test('foreign Host headers and web-page origins are refused', async () => {
  const bridge = await main();
  const auth = { 'X-TLA-Token': TOKEN };
  for (const host of ['evil.example', `evil.example:${bridge.port}`, '127.0.0.1', `127.0.0.1.evil.example:${bridge.port}`]) {
    assert.equal((await rawRequest(bridge, { pathname: '/health', headers: { ...auth, Host: host } })).status, 403, host);
  }
  for (const origin of ['https://evil.example', 'http://localhost:3000', `http://127.0.0.1:${bridge.port}`]) {
    const res = await rawRequest(bridge, { pathname: '/health', headers: { ...auth, Host: `127.0.0.1:${bridge.port}`, Origin: origin } });
    assert.equal(res.status, 403, origin);
    assert.ok(!/access-control/i.test(JSON.stringify(res)), 'no CORS headers');
  }
});

test('oversized, malformed and non-object bodies get a 400', async () => {
  const bridge = await main();
  const headers = { Host: `127.0.0.1:${bridge.port}`, 'X-TLA-Token': TOKEN, 'Content-Type': 'application/json' };
  const post = (pathname, body, extra = {}) => rawRequest(bridge, { method: 'POST', pathname, headers: { ...headers, ...extra }, body });

  const big = JSON.stringify({ itemKey: 'BIG', backend: 'codex', message: 'x'.repeat(2 * 1024 * 1024 + 10) });
  assert.equal((await post('/chat', big)).status, 400);

  for (const body of ['{"itemKey": ', 'not json', '\u0000\u0001', 'null', '[]', '"text"', '42', 'true']) {
    for (const pathname of ['/chat', '/session/reset']) {
      const res = await post(pathname, body);
      assert.equal(res.status, 400, `${pathname} ${body}: ${res.status} ${res.text}`);
    }
  }
  // a body sent as text/plain is still parsed as JSON and still needs the token
  assert.equal((await post('/chat', 'null', { 'Content-Type': 'text/plain' })).status, 400);
  assert.equal((await rawRequest(bridge, { method: 'POST', pathname: '/chat', headers: { Host: headers.Host, 'Content-Type': 'text/plain' }, body: '{}' })).status, 401);
});

test('backend names that are not a backend are refused', async () => {
  const bridge = await main();
  for (const backend of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'claude ', '../claude', 'gpt']) {
    const res = await fetch(`${bridge.base}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-TLA-Token': TOKEN },
      body: JSON.stringify({ itemKey: 'B1', backend, message: 'hi' }),
    });
    assert.equal(res.status, 400, backend);
    assert.match((await res.json()).error, /未知的后端/);
  }
});

test('fields of the wrong type do not stall the request', async () => {
  const bridge = await main();
  const events = await chat(bridge, {
    itemKey: { a: 1 },
    backend: 'codex',
    mode: ['ask'],
    message: 12345,
    title: { toString: 'x' },
    authors: null,
    year: 2026,
    pdfPath: { path: 'x' },
    abstract: ['a'],
    reset: true,
  });
  const done = doneOf(events);
  assert.ok(done, JSON.stringify(events));
  const report = JSON.parse(done.fullText);
  assert.match(report.prompt, /我的问题：12345/);
  assert.match(report.prompt, /年份：2026/);
  assert.ok(!report.prompt.includes('[object Object]'), report.prompt);
});

// ---------- Session store ----------

test('item keys named like Object.prototype members keep separate sessions', async () => {
  const bridge = await main();
  const keys = ['__proto__', 'constructor', 'toString', 'a::b', '中文 key & % ^ !', ''];
  for (const itemKey of keys) {
    const done = doneOf(await chat(bridge, { itemKey, backend: 'codex', message: `hello from ${itemKey}`, reset: true }));
    assert.ok(done, itemKey);
  }
  for (const itemKey of keys) {
    const saved = await getSession(bridge, itemKey, 'codex');
    assert.equal(saved.messages.length, 2, itemKey);
    assert.equal(saved.messages[0].content, `hello from ${itemKey}`.trim());
  }
  assert.equal({}.polluted, undefined);
  const onDisk = JSON.parse(fs.readFileSync(path.join(bridge.dataDir, 'sessions.json'), 'utf8'));
  assert.ok(Object.hasOwn(onDisk, '__proto__::codex'));
  assert.ok(Object.hasOwn(onDisk, 'default::codex'));
});

test('damaged sessions.json files are survived, and an unreadable one is kept aside', async () => {
  const cases = [
    ['empty', ''],
    ['garbage', '{"TESTKEY1::codex": {"messages": [{"role": "user", "content": "trunc'],
    ['array', '[1, 2, 3]'],
    [
      'shapes',
      JSON.stringify({
        'TESTKEY1::codex': 5,
        'K2::codex': { sessionId: 42, messages: 'not an array' },
        'K3::codex': null,
        'K4::codex': { sessionId: 'thread-9', messages: [null, 7, { role: 'user', content: 'kept' }, { role: 'x', content: 'dropped' }] },
        __proto__: { polluted: true },
      }),
    ],
  ];
  let port = 17450;
  for (const [name, content] of cases) {
    const binDir = installFakeClis(path.join(root, `sess-${name}`, 'bin'), ['codex']);
    const { dataDir } = bridgeEnv(`sess-${name}`, port, binDir);
    fs.writeFileSync(path.join(dataDir, 'sessions.json'), content);
    const bridge = await startBridge(`sess-${name}`, port++, binDir);

    for (const itemKey of ['TESTKEY1', 'K2', 'K3']) {
      const events = await chat(bridge, { itemKey, backend: 'codex', message: '你好' });
      assert.ok(doneOf(events), `${name}/${itemKey}: ${JSON.stringify(events)}\n${bridge.log()}`);
      assert.equal((await getSession(bridge, itemKey, 'codex')).messages.length, 2, `${name}/${itemKey}`);
    }
    const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8'));
    assert.equal(onDisk['TESTKEY1::codex'].messages.length, 2);
    assert.ok(!bridge.log().includes('Uncaught exception'), bridge.log());

    if (name === 'garbage') {
      assert.equal(fs.readFileSync(path.join(dataDir, 'sessions.json.corrupt'), 'utf8'), content);
    }
    if (name === 'shapes') {
      const k4 = await getSession(bridge, 'K4', 'codex');
      assert.deepEqual(k4.messages.map((m) => m.content), ['kept']);
      assert.equal(k4.sessionId, 'thread-9');
    }
    bridge.child.kill();
  }
});

// ---------- Concurrency & lifecycle ----------

test('two papers streaming at once keep their own replies and both get saved', async () => {
  const bridge = await main();
  const ask = (itemKey, backend, n) => chat(bridge, { itemKey, backend, message: `question ${n} for ${itemKey}`, reset: true });
  const results = await Promise.all([
    ask('PAPER-A', 'codex', 1),
    ask('PAPER-B', 'codex', 2),
    ask('PAPER-A', 'claude', 3),
    ask('PAPER-B', 'agy', 4),
    ask('PAPER-C', 'codex', 5),
    ask('PAPER-D', 'claude', 6),
  ]);
  const expected = [['PAPER-A', 'codex', 1], ['PAPER-B', 'codex', 2], ['PAPER-A', 'claude', 3], ['PAPER-B', 'agy', 4], ['PAPER-C', 'codex', 5], ['PAPER-D', 'claude', 6]];
  for (const [i, [itemKey, backend, n]] of expected.entries()) {
    const done = doneOf(results[i]);
    assert.ok(done, JSON.stringify(results[i]));
    const report = JSON.parse(done.fullText);
    assert.equal(report.kind, backend);
    assert.ok(report.prompt.includes(`question ${n} for ${itemKey}`), report.prompt);
    const saved = await getSession(bridge, itemKey, backend);
    assert.deepEqual(saved.messages.map((m) => m.role), ['user', 'assistant']);
    assert.equal(saved.messages[0].content, `question ${n} for ${itemKey}`);
  }
  const onDisk = JSON.parse(fs.readFileSync(path.join(bridge.dataDir, 'sessions.json'), 'utf8'));
  for (const [itemKey, backend] of expected) assert.ok(onDisk[`${itemKey}::${backend}`], `${itemKey}::${backend}`);
  assert.ok(!fs.existsSync(path.join(bridge.dataDir, 'sessions.json.tmp')));
});

test('a second request for the same paper ends the first stream and stops its process tree', async () => {
  const bridge = await main();
  const first = chat(bridge, { itemKey: 'SAME', backend: 'codex', message: '[[scenario:slow]] [[tag:same]]', reset: true });
  const pids = await slowPids(bridge, 'same');
  assert.ok(pids, 'first run started');

  const second = await chat(bridge, { itemKey: 'SAME', backend: 'codex', message: 'second question', reset: true });
  assert.ok(doneOf(second), JSON.stringify(second));

  const firstEvents = await Promise.race([first, sleep(5000).then(() => null)]);
  assert.ok(firstEvents, 'the first stream must end instead of waiting on heartbeats');
  assert.match(errorOf(firstEvents) || '', /中断/);
  assert.equal(doneOf(firstEvents), undefined);

  assert.ok(await waitFor(() => !alive(pids.pid) && !alive(pids.grandchild)), 'CLI and its child process are gone');
  const saved = await getSession(bridge, 'SAME', 'codex');
  assert.deepEqual(saved.messages.map((m) => m.content.slice(0, 15)), ['second question', saved.messages[1].content.slice(0, 15)]);
  assert.equal(saved.running, false);
});

test('Stop (client disconnect) kills the CLI tree and saves nothing', async () => {
  const bridge = await main();
  const ctrl = new AbortController();
  const pending = chat(bridge, { itemKey: 'STOP', backend: 'claude', message: '[[scenario:slow]] [[tag:stop]]', reset: true }, { signal: ctrl.signal });
  pending.catch(() => {});
  const pids = await slowPids(bridge, 'stop');
  assert.ok(pids, 'run started');
  assert.equal((await getSession(bridge, 'STOP', 'claude')).running, true);

  ctrl.abort();
  await assert.rejects(pending);
  assert.ok(await waitFor(() => !alive(pids.pid) && !alive(pids.grandchild)), 'CLI and its child process are gone');
  const saved = await waitFor(async () => {
    const s = await getSession(bridge, 'STOP', 'claude');
    return s.running ? null : s;
  });
  assert.deepEqual(saved.messages, []);
  const health = await (await fetch(`${bridge.base}/health`)).json();
  assert.equal(health.activeRuns, 0);
});

test('/session/reset during a run ends the stream and clears the session', async () => {
  const bridge = await main();
  const pending = chat(bridge, { itemKey: 'RESET', backend: 'agy', message: '[[scenario:slow]] [[tag:reset]]', reset: true });
  const pids = await slowPids(bridge, 'reset');
  assert.ok(pids, 'run started');
  const res = await fetch(`${bridge.base}/session/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-TLA-Token': TOKEN },
    body: JSON.stringify({ itemKey: 'RESET', backend: 'agy' }),
  });
  assert.equal(res.status, 200);
  const events = await Promise.race([pending, sleep(5000).then(() => null)]);
  assert.ok(events, 'stream ended');
  assert.match(errorOf(events) || '', /中断/);
  assert.ok(await waitFor(() => !alive(pids.pid) && !alive(pids.grandchild)));
  assert.deepEqual((await getSession(bridge, 'RESET', 'agy')).messages, []);
});

test('a second bridge on a busy port exits with code 2 and leaves the token file alone', async () => {
  const bridge = await main();
  const tokenFile = path.join(bridge.dataDir, '.bridge-token');
  assert.equal(fs.readFileSync(tokenFile, 'utf8'), TOKEN);
  const { env } = bridgeEnv('main', bridge.port, path.join(root, 'main', 'bin'), { TLA_BRIDGE_TOKEN: 'another-token' });
  const second = spawn(process.execPath, [SERVER], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  second.stdout.on('data', (d) => (out += d));
  second.stderr.on('data', (d) => (out += d));
  const code = await new Promise((r) => second.on('close', r));
  assert.equal(code, 2, out);
  assert.match(out, /already in use/);
  assert.equal(fs.readFileSync(tokenFile, 'utf8'), TOKEN);
  assert.ok(doneOf(await chat(bridge, { itemKey: 'PORT', backend: 'codex', message: 'still there?' })));
});

// ---------- CLI output ----------

test('noise lines, split multi-byte characters and 450 KB lines come through intact on every backend', async () => {
  const bridge = await main();
  for (const backend of ['claude', 'agy', 'codex']) {
    const events = await chat(bridge, { itemKey: `OUT-${backend}`, backend, message: '[[scenario:chunks]]', reset: true });
    const done = doneOf(events);
    assert.ok(done, `${backend}: ${JSON.stringify(events)}`);
    assert.equal(done.fullText, '第一性原理：p < 0.05 的效应量 😀 很小。');
    assert.equal(events.filter((e) => e.event === 'delta').map((e) => e.data.text).join(''), done.fullText);
    assert.equal(done.sessionId, 'chunks-1');

    const big = doneOf(await chat(bridge, { itemKey: `OUT-${backend}`, backend, message: '[[scenario:bigline]]', reset: true }));
    assert.equal(big.fullText, '长'.repeat(150000));
  }
});

test('a CLI that exits 0 without output is reported as an error and saves nothing', async () => {
  const bridge = await main();
  for (const backend of ['claude', 'agy', 'codex']) {
    const events = await chat(bridge, { itemKey: `EMPTY-${backend}`, backend, message: '[[scenario:empty]]', reset: true });
    assert.equal(doneOf(events), undefined);
    assert.match(errorOf(events) || '', new RegExp(`${backend} 未能启动（退出码 0）`));
    assert.deepEqual((await getSession(bridge, `EMPTY-${backend}`, backend)).messages, []);
  }
});

test('a Codex reconnect notice does not fail the turn; turn.failed does', async () => {
  const bridge = await main();
  const ok = await chat(bridge, { itemKey: 'RC', backend: 'codex', message: '[[scenario:reconnect]]', reset: true });
  assert.equal(doneOf(ok)?.fullText, 'answer after reconnect', JSON.stringify(ok));
  assert.ok(ok.some((e) => e.event === 'status' && /Reconnecting/.test(e.data.text)));

  const failed = await chat(bridge, { itemKey: 'TF', backend: 'codex', message: '[[scenario:turnfailed]]', reset: true });
  assert.equal(doneOf(failed), undefined);
  assert.equal(errorOf(failed), 'Codex：quota exceeded');
});

// ---------- Hostile paths and prompts ----------

const HOSTILE_DIR = "C&A (1) [x] %TEMP% 100% ^caret !bang! 'q' ;semi $dollar #hash @at -dash 中文 目录";

test('a PDF folder full of shell metacharacters reaches every CLI unchanged', async () => {
  const bridge = await main();
  const pdf = write(path.join(root, 'main', HOSTILE_DIR, "-leading dash & 100% 'paper' (final) [v2].pdf"), '%PDF-1.4\n');
  for (const backend of ['claude', 'agy', 'codex']) {
    const done = doneOf(await chat(bridge, { itemKey: `HOSTILE-${backend}`, backend, title: 'T', pdfPath: pdf, mode: 'mode1', reset: true }));
    assert.ok(done, backend);
    const report = JSON.parse(done.fullText);
    assert.equal(report.cwd, path.dirname(pdf), backend);
    assert.ok(report.prompt.includes(`本地 PDF 路径：${pdf}`), report.prompt);
    if (backend === 'codex') assert.equal(report.args[report.args.indexOf('--cd') + 1], path.dirname(pdf));
    else assert.equal(report.args[report.args.indexOf('--add-dir') + 1], path.dirname(pdf));
  }
});

test('a PDF that is not on disk is left out of the prompt and the abstract is used instead', async () => {
  const bridge = await main();
  const missing = path.join(root, 'main', 'Zotero', 'storage', 'NOTSYNCED', '未下载.pdf');
  for (const backend of ['claude', 'agy', 'codex']) {
    const done = doneOf(await chat(bridge, { itemKey: `MISSING-${backend}`, backend, title: 'T', pdfPath: missing, abstract: '这是摘要。', mode: 'mode1', reset: true }));
    assert.ok(done, backend);
    const report = JSON.parse(done.fullText);
    assert.ok(!report.prompt.includes('本地 PDF 路径'), report.prompt);
    assert.ok(report.prompt.includes('摘要（无本地 PDF 附件）：这是摘要。'), report.prompt);
    assert.ok(!report.args.includes(path.dirname(missing)));
    assert.ok(fs.existsSync(report.cwd));
  }
});

test('agy receives prompts with leading dashes, quotes, newlines and 20,000 characters intact', async () => {
  const bridge = await main();
  // the first turn opens a session, so the next ones are sent as the bare message
  assert.ok(doneOf(await chat(bridge, { itemKey: 'AGY', backend: 'agy', message: 'open', reset: true })));
  const messages = [
    '--help',
    '-p --dangerously-skip-permissions',
    '-',
    'line one\nline "two" with \'quotes\'\n\n  indented \\ backslash\\',
    '"quoted" %PATH% ^ & | < > ! 100% $HOME `tick` $(sub)',
    '长消息'.repeat(6667),
  ];
  for (const message of messages) {
    const done = doneOf(await chat(bridge, { itemKey: 'AGY', backend: 'agy', message }));
    assert.ok(done, message.slice(0, 40));
    const report = JSON.parse(done.fullText);
    assert.equal(report.prompt, message.trim());
    assert.equal(report.args[report.args.indexOf('--resume') + 1], 'agy-session-1');
    assert.equal(report.args.at(-2), '-p');
  }
});

test('an agy message beyond the command-line limit is refused with a clear error', winOnly, async () => {
  const bridge = await main();
  const events = await chat(bridge, { itemKey: 'AGY-LONG', backend: 'agy', message: '字'.repeat(40000), reset: true });
  assert.equal(doneOf(events), undefined);
  assert.match(errorOf(events) || '', /消息太长（\d+ 个字符）.*agy/);
  assert.ok(!/ENAMETOOLONG/.test(errorOf(events)));
  // the same message is fine for the backends that read the prompt from stdin
  const done = doneOf(await chat(bridge, { itemKey: 'AGY-LONG', backend: 'codex', message: '字'.repeat(40000), reset: true }));
  assert.equal(JSON.parse(done.fullText).prompt.includes('字'.repeat(40000)), true);
});

test('when a saved agy session is gone, the recap of a long conversation still fits on the command line', async () => {
  const binDir = installFakeClis(path.join(root, 'recap', 'bin'), ['agy']);
  const { dataDir } = bridgeEnv('recap', 17460, binDir);
  const messages = [];
  for (let i = 0; i < 12; i++) {
    messages.push({ role: i % 2 ? 'assistant' : 'user', content: `第${i}条。` + '很长的历史对话内容'.repeat(700), ts: 1 });
  }
  fs.writeFileSync(
    path.join(dataDir, 'sessions.json'),
    JSON.stringify({ 'RECAP::agy': { itemKey: 'RECAP', backend: 'agy', sessionId: 'gone-session', messages, updatedAt: 1 } }),
  );
  const bridge = await startBridge('recap', 17460, binDir);

  const events = await chat(bridge, { itemKey: 'RECAP', backend: 'agy', title: '论文', message: '接着刚才的讲' + '，再细一点'.repeat(600) });
  const done = doneOf(events);
  assert.ok(done, JSON.stringify(events).slice(0, 600));
  assert.ok(events.some((e) => e.event === 'status' && /原会话已失效/.test(e.data.text)));
  const report = JSON.parse(done.fullText);
  assert.ok(!report.args.includes('--resume'));
  assert.match(report.prompt, /我的问题：接着刚才的讲/);
  assert.ok(report.prompt.endsWith('，再细一点'), 'the question itself is never shortened');
  assert.match(report.prompt, /我们之前围绕这篇论文的对话记录如下/);
  assert.ok(report.prompt.includes('第11条。'), 'the latest saved message is in the recap');
  const saved = await getSession(bridge, 'RECAP', 'agy');
  assert.equal(saved.messages.length, 14);
  assert.equal(saved.sessionId, 'agy-session-1');
});

test('through cmd.exe, percent signs and other metacharacters in paths stay literal', winOnly, async () => {
  // a launcher the bridge cannot see through, so it has to run it with cmd.exe
  const binDir = path.join(root, 'shell', '工具 bin');
  write(path.join(binDir, 'impl', 'codex-impl.js'), `require(${JSON.stringify(FAKE_LIB)})('codex');\n`);
  write(path.join(binDir, 'codex.cmd'), '@ECHO off\r\nSET "impl=codex-impl"\r\nnode "%~dp0impl\\%impl%.js" %*\r\n');
  const bridge = await startBridge('shell', 17461, binDir);
  assert.match(bridge.log(), /codex: .*codex\.cmd \(via cmd\.exe\)/);

  const pdf = write(path.join(root, 'shell', HOSTILE_DIR, 'paper.pdf'), '%PDF-1.4\n');
  const done = doneOf(await chat(bridge, { itemKey: 'SHELL', backend: 'codex', title: 'T', pdfPath: pdf, mode: 'mode1', reset: true }));
  assert.ok(done, bridge.log());
  const report = JSON.parse(done.fullText);
  assert.equal(report.args[report.args.indexOf('--cd') + 1], path.dirname(pdf));
  assert.equal(report.cwd, path.dirname(pdf));
});

// ---------- POST /shutdown (used to swap the bridge after a plugin update) ----------

function exitOf(bridge) {
  return bridge.child.exitCode !== null
    ? Promise.resolve(bridge.child.exitCode)
    : new Promise((r) => bridge.child.on('exit', (code) => r(code)));
}

async function portFree(port) {
  try {
    await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
    return false;
  } catch {
    return true;
  }
}

test('/shutdown needs the token, a local Host and no web-page Origin', async () => {
  const bridge = await startBridge('shutdown-auth', 17470, installFakeClis(path.join(root, 'shutdown-auth', 'bin'), ['codex']));
  const host = `127.0.0.1:${bridge.port}`;
  const post = (headers) => rawRequest(bridge, { method: 'POST', pathname: '/shutdown', headers, body: '{}' });
  assert.equal((await post({ Host: host })).status, 401);
  assert.equal((await post({ Host: host, 'X-TLA-Token': 'wrong' })).status, 401);
  assert.equal((await post({ Host: `evil.example:${bridge.port}`, 'X-TLA-Token': TOKEN })).status, 403);
  assert.equal((await post({ Host: host, 'X-TLA-Token': TOKEN, Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post({ Host: host, 'X-TLA-Token': TOKEN, Origin: `http://${host}` })).status, 403);
  // a GET to the same path is not a shutdown
  assert.equal((await rawRequest(bridge, { pathname: '/shutdown', headers: { Host: host, 'X-TLA-Token': TOKEN } })).status, 404);
  const malformed = await rawRequest(bridge, { method: 'POST', pathname: '/shutdown', headers: { Host: host, 'X-TLA-Token': TOKEN }, body: '{oops' });
  assert.equal(malformed.status, 400);
  assert.equal(bridge.child.exitCode, null, 'still running after refused requests');
  assert.ok(doneOf(await chat(bridge, { itemKey: 'AUTH', backend: 'codex', message: 'still here' })));
  bridge.child.kill();
});

test('/shutdown answers 409 while a reply streams, and force: true stops the stream', async () => {
  const bridge = await startBridge('shutdown-busy', 17471, installFakeClis(path.join(root, 'shutdown-busy', 'bin'), ['claude']));
  const headers = { Host: `127.0.0.1:${bridge.port}`, 'X-TLA-Token': TOKEN };
  const pending = chat(bridge, { itemKey: 'BUSY', backend: 'claude', message: '[[scenario:slow]] [[tag:busy]]', reset: true });
  const pids = await slowPids(bridge, 'busy');
  assert.ok(pids, 'slow run started');

  for (const body of ['{}', '{"force":false}', '{"force":"true"}', '{"force":1}']) {
    const res = await rawRequest(bridge, { method: 'POST', pathname: '/shutdown', headers, body });
    assert.equal(res.status, 409, body);
    assert.equal(JSON.parse(res.text).activeRuns, 1);
  }
  assert.equal(bridge.child.exitCode, null);
  assert.ok(alive(pids.pid), 'the reply keeps streaming after a refused shutdown');

  const forced = await rawRequest(bridge, { method: 'POST', pathname: '/shutdown', headers, body: '{"force":true}' });
  assert.equal(forced.status, 200);
  const events = await Promise.race([pending, sleep(8000).then(() => null)]);
  assert.ok(events, 'the stream ends');
  assert.equal(await exitOf(bridge), 0);
  assert.ok(await waitFor(() => !alive(pids.pid) && !alive(pids.grandchild)), 'CLI tree stopped');
  assert.ok(!fs.existsSync(path.join(bridge.dataDir, '.bridge-token')), 'token file removed');
});

test('idle /shutdown answers 200, removes the token file, frees the port and exits with code 0', async () => {
  const bridge = await startBridge('shutdown-idle', 17472, installFakeClis(path.join(root, 'shutdown-idle', 'bin'), ['codex']));
  const tokenFile = path.join(bridge.dataDir, '.bridge-token');
  assert.equal(fs.readFileSync(tokenFile, 'utf8'), TOKEN);
  assert.ok(doneOf(await chat(bridge, { itemKey: 'IDLE', backend: 'codex', message: 'one turn first' })));

  const res = await rawRequest(bridge, {
    method: 'POST',
    pathname: '/shutdown',
    headers: { Host: `127.0.0.1:${bridge.port}`, 'X-TLA-Token': TOKEN },
    body: '{}',
  });
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.text), { ok: true, version: bridge.health.version, pid: bridge.health.pid });
  assert.equal(await exitOf(bridge), 0, bridge.log());
  assert.ok(!fs.existsSync(tokenFile));
  assert.ok(await portFree(bridge.port));
  // the saved conversation stays
  const saved = JSON.parse(fs.readFileSync(path.join(bridge.dataDir, 'sessions.json'), 'utf8'));
  assert.equal(saved['IDLE::codex'].messages.length, 2);
  assert.match(bridge.log(), /Shutdown requested/);
});

test('a token file rewritten by another bridge is left in place on shutdown', async () => {
  const bridge = await startBridge('shutdown-foreign', 17473, installFakeClis(path.join(root, 'shutdown-foreign', 'bin'), ['codex']));
  const tokenFile = path.join(bridge.dataDir, '.bridge-token');
  fs.writeFileSync(tokenFile, 'token-of-a-newer-bridge');
  const res = await rawRequest(bridge, {
    method: 'POST',
    pathname: '/shutdown',
    headers: { Host: `127.0.0.1:${bridge.port}`, 'X-TLA-Token': TOKEN },
    body: '',
  });
  assert.equal(res.status, 200);
  assert.equal(await exitOf(bridge), 0);
  assert.equal(fs.readFileSync(tokenFile, 'utf8'), 'token-of-a-newer-bridge');
});

test('without TLA_SKILL_DIR, a bridge laid out like the extracted runtime finds the skill beside it', async () => {
  const runtime = path.join(root, 'layout', 'runtime');
  for (const f of ['server.mjs', 'cli-utils.mjs']) write(path.join(runtime, 'bridge', f), fs.readFileSync(path.join(HERE, '..', f)));
  write(path.join(runtime, 'skill', 'SKILL.md'), '# skill\n');
  const binDir = installFakeClis(path.join(root, 'layout', 'bin'), ['codex']);
  const { env, dataDir } = bridgeEnv('layout', 17474, binDir);
  const child = spawn(process.execPath, [path.join(runtime, 'bridge', 'server.mjs')], { env, windowsHide: true, stdio: 'ignore' });
  bridges.push({ child });
  const health = await waitFor(async () => {
    try {
      return await (await fetch('http://127.0.0.1:17474/health')).json();
    } catch {
      return null;
    }
  });
  assert.ok(health);
  assert.equal(health.skillDir, path.join(runtime, 'skill'));
  assert.equal(health.skillFound, true);
  assert.equal(health.tokenFile, path.join(dataDir, '.bridge-token'));
  child.kill();
});

// ---------- /recommend-notes ----------

function recommendNotes(bridge, body, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: bridge.port,
        path: '/recommend-notes',
        method: 'POST',
        headers: {
          Host: `127.0.0.1:${bridge.port}`,
          'X-TLA-Token': TOKEN,
          'Content-Type': 'application/json',
          'Content-Length': data.length,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode !== 200) return resolve({ status: res.statusCode, text, events: [] });
          const events = [];
          for (const block of text.split(/\r?\n\r?\n/)) {
            if (!block.trim()) continue;
            let event = 'message';
            const lines = [];
            for (const l of block.split(/\r?\n/)) {
              if (l.startsWith('event:')) event = l.slice(6).trim();
              else if (l.startsWith('data:')) lines.push(l.slice(5).trim());
            }
            if (lines.length) events.push({ event, data: JSON.parse(lines.join('\n')) });
          }
          resolve({ status: 200, text, events });
        });
      },
    );
    req.on('error', reject);
    if (signal) {
      signal.addEventListener('abort', () => {
        req.destroy();
        resolve({ aborted: true, events: [] });
      });
    }
    req.end(data);
  });
}

test('/recommend-notes enforces auth/Host/Origin and rejects empty conversations', async () => {
  const bridge = await startBridge('rec-auth', 17475, installFakeClis(path.join(root, 'rec-auth', 'bin'), ['claude']));
  const host = `127.0.0.1:${bridge.port}`;
  const reqBody = JSON.stringify({ itemKey: 'P1', backend: 'claude', messages: [{ role: 'assistant', content: 'hi' }] });
  assert.equal((await rawRequest(bridge, { method: 'POST', pathname: '/recommend-notes', headers: { Host: host }, body: reqBody })).status, 401);
  assert.equal((await rawRequest(bridge, { method: 'POST', pathname: '/recommend-notes', headers: { Host: `evil.example:${bridge.port}`, 'X-TLA-Token': TOKEN }, body: reqBody })).status, 403);
  assert.equal((await rawRequest(bridge, { method: 'POST', pathname: '/recommend-notes', headers: { Host: host, 'X-TLA-Token': TOKEN, Origin: 'https://evil.example' }, body: reqBody })).status, 403);

  const emptyRes = await recommendNotes(bridge, { itemKey: 'EMPTY', backend: 'claude', messages: [{ role: 'user', content: 'only user' }] });
  assert.equal(emptyRes.status, 400);
  assert.match(emptyRes.text, /还没有可提炼/);
  bridge.child.kill();
});

test('/recommend-notes distills cards across claude/agy/codex without tools or polluting sessions.json', async () => {
  const bridge = await startBridge('rec-ok', 17476, installFakeClis(path.join(root, 'rec-ok', 'bin')));

  // Establish a real saved chat session first so we can verify /recommend-notes never mutates it
  const firstChat = doneOf(await chat(bridge, { itemKey: 'PAPER-R', backend: 'claude', message: '先拆解第一步 [[scenario:recommend-json]]', reset: true }));
  assert.ok(firstChat);
  const beforeSess = JSON.parse(
    (await rawRequest(bridge, { pathname: '/session?itemKey=PAPER-R&backend=claude', headers: { Host: `127.0.0.1:${bridge.port}`, 'X-TLA-Token': TOKEN } })).text,
  );
  assert.equal(beforeSess.messages.length, 2);
  assert.equal(beforeSess.sessionId, 'claude-rec-session');

  // 1) Fallback to saved session when body.messages is omitted
  const resClaude = await recommendNotes(bridge, { itemKey: 'PAPER-R', backend: 'claude', title: 'Test Paper' });
  assert.equal(resClaude.status, 200);
  const doneClaude = resClaude.events.find((e) => e.event === 'done')?.data;
  assert.ok(doneClaude, resClaude.text);
  assert.equal(doneClaude.fallback, false);
  assert.equal(doneClaude.items.length, 2);
  assert.equal(doneClaude.items[0].category, '关键取舍');
  assert.doesNotMatch(doneClaude.items[0].markdown, /--allowedTools|--resume|--add-dir/, 'stateless tool-free claude call');

  // Verify saved session is 100% untouched
  const afterSess = JSON.parse(
    (await rawRequest(bridge, { pathname: '/session?itemKey=PAPER-R&backend=claude', headers: { Host: `127.0.0.1:${bridge.port}`, 'X-TLA-Token': TOKEN } })).text,
  );
  assert.deepEqual(afterSess, beforeSess);

  // 2) agy with a huge conversation trims transcript instead of failing argv limit
  const hugeMessages = [
    { role: 'user', content: '[[scenario:recommend-json]] 请总结' },
    { role: 'assistant', content: '核心论点与数据。'.repeat(6000) },
  ];
  const resAgy = await recommendNotes(bridge, { itemKey: 'PAPER-AGY', backend: 'agy', title: 'Big Paper', messages: hugeMessages });
  assert.equal(resAgy.status, 200);
  const doneAgy = resAgy.events.find((e) => e.event === 'done')?.data;
  assert.ok(doneAgy, resAgy.text);
  assert.equal(doneAgy.items.length, 2);
  assert.doesNotMatch(doneAgy.items[0].markdown, /--resume|--add-dir/);

  // 3) codex with explicit messages
  const resCodex = await recommendNotes(bridge, {
    itemKey: 'PAPER-CX',
    backend: 'codex',
    messages: [{ role: 'assistant', content: '[[scenario:recommend-json]] 结论与硬伤' }],
  });
  assert.equal(resCodex.status, 200);
  assert.equal(resCodex.events.find((e) => e.event === 'done')?.data.items.length, 2);

  bridge.child.kill();
});

test('/recommend-notes blocks idle /shutdown with 409 while running, and client disconnect stops the CLI tree', async () => {
  const bridge = await startBridge('rec-cancel', 17477, installFakeClis(path.join(root, 'rec-cancel', 'bin'), ['claude']));
  const ctrl = new AbortController();
  const pending = recommendNotes(
    bridge,
    {
      itemKey: 'SLOW-REC',
      backend: 'claude',
      messages: [{ role: 'assistant', content: '[[scenario:slow]] [[tag:reccancel]]' }],
    },
    { signal: ctrl.signal },
  );
  const pids = await slowPids(bridge, 'reccancel');
  assert.ok(pids, 'slow recommend run started');

  const busy = await rawRequest(bridge, {
    method: 'POST',
    pathname: '/shutdown',
    headers: { Host: `127.0.0.1:${bridge.port}`, 'X-TLA-Token': TOKEN },
    body: '{}',
  });
  assert.equal(busy.status, 409);

  ctrl.abort();
  await pending;
  assert.ok(await waitFor(() => !alive(pids.pid) && !alive(pids.grandchild)), 'recommend CLI tree stopped on disconnect');

  const ok = await rawRequest(bridge, {
    method: 'POST',
    pathname: '/shutdown',
    headers: { Host: `127.0.0.1:${bridge.port}`, 'X-TLA-Token': TOKEN },
    body: '{}',
  });
  assert.equal(ok.status, 200);
  assert.equal(await exitOf(bridge), 0);
});

// ---------- /auth/status & /auth/relogin ----------

function authRelogin(bridge, body, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: bridge.port,
        path: '/auth/relogin',
        method: 'POST',
        headers: {
          Host: `127.0.0.1:${bridge.port}`,
          'X-TLA-Token': TOKEN,
          'Content-Type': 'application/json',
          'Content-Length': data.length,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode !== 200) return resolve({ status: res.statusCode, text, events: [] });
          const events = [];
          for (const block of text.split(/\r?\n\r?\n/)) {
            if (!block.trim()) continue;
            let event = 'message';
            const lines = [];
            for (const l of block.split(/\r?\n/)) {
              if (l.startsWith('event:')) event = l.slice(6).trim();
              else if (l.startsWith('data:')) lines.push(l.slice(5).trim());
            }
            if (lines.length) events.push({ event, data: JSON.parse(lines.join('\n')) });
          }
          resolve({ status: 200, text, events });
        });
      },
    );
    req.on('error', reject);
    if (signal) {
      signal.addEventListener('abort', () => {
        req.destroy();
        resolve({ aborted: true, events: [] });
      });
    }
    req.end(data);
  });
}

test('/auth/status and /auth/relogin enforce access control, switch accounts and clear only that backend sessionIds', async () => {
  const bridge = await startBridge('auth-flow', 17478, installFakeClis(path.join(root, 'auth-flow', 'bin')));
  const host = `127.0.0.1:${bridge.port}`;
  const headers = { Host: host, 'X-TLA-Token': TOKEN };

  // Access control
  assert.equal((await rawRequest(bridge, { pathname: '/auth/status?backend=claude', headers: { Host: host } })).status, 401);
  assert.equal((await rawRequest(bridge, { pathname: '/auth/status?backend=claude', headers: { Host: `evil.example:${bridge.port}`, 'X-TLA-Token': TOKEN } })).status, 403);
  assert.equal((await rawRequest(bridge, { method: 'POST', pathname: '/auth/relogin', headers: { Host: host, 'X-TLA-Token': TOKEN, Origin: 'https://evil.example' }, body: '{}' })).status, 403);

  // Create saved sessions for BOTH claude and codex
  assert.ok(doneOf(await chat(bridge, { itemKey: 'P-AUTH', backend: 'claude', message: 'hello claude', reset: true })));
  assert.ok(doneOf(await chat(bridge, { itemKey: 'P-AUTH', backend: 'codex', message: 'hello codex', reset: true })));

  // Initial status shows old@example.com
  const sBefore = JSON.parse((await rawRequest(bridge, { pathname: '/auth/status?backend=claude', headers })).text);
  assert.equal(sBefore.loggedIn, true);
  assert.equal(sBefore.email, 'old@example.com');

  // agy reports installed + unsupported status cleanly
  const sAgy = JSON.parse((await rawRequest(bridge, { pathname: '/auth/status?backend=agy', headers })).text);
  assert.equal(sAgy.installed, true);
  assert.equal(sAgy.supported, false);

  // Relogin switches claude to new@example.com, emits OAuth URL, clears claude sessionId while keeping messages & codex sessionId
  const relog = await authRelogin(bridge, { backend: 'claude' });
  assert.equal(relog.status, 200);
  const urlEv = relog.events.find((e) => e.event === 'url');
  assert.equal(urlEv?.data?.url, 'https://claude.ai/oauth/authorize?client_id=test');
  const doneEv = relog.events.find((e) => e.event === 'done')?.data;
  assert.ok(doneEv, relog.text);
  assert.equal(doneEv.status.email, 'new@example.com');
  assert.equal(doneEv.clearedSessions, 1);

  const claudeSess = JSON.parse((await rawRequest(bridge, { pathname: '/session?itemKey=P-AUTH&backend=claude', headers })).text);
  assert.equal(claudeSess.sessionId, null, 'stale claude sessionId cleared after account switch');
  assert.equal(claudeSess.messages.length, 2, 'chat history preserved');

  const codexSess = JSON.parse((await rawRequest(bridge, { pathname: '/session?itemKey=P-AUTH&backend=codex', headers })).text);
  assert.equal(codexSess.sessionId, 'codex-session-1', 'other backend sessionId untouched');

  bridge.child.kill();
});

test('/auth/relogin blocks idle /shutdown with 409 while waiting for browser login and stops on disconnect', async () => {
  const bridge = await startBridge('auth-cancel', 17479, installFakeClis(path.join(root, 'auth-cancel', 'bin'), ['claude']));
  fs.writeFileSync(path.join(bridge.outDir, 'auth-mode-claude.txt'), 'slow');

  const ctrl = new AbortController();
  const pending = authRelogin(bridge, { backend: 'claude' }, { signal: ctrl.signal });
  const pids = await slowPids(bridge, 'auth');
  assert.ok(pids, 'slow login started');

  const busy = await rawRequest(bridge, {
    method: 'POST',
    pathname: '/shutdown',
    headers: { Host: `127.0.0.1:${bridge.port}`, 'X-TLA-Token': TOKEN },
    body: '{}',
  });
  assert.equal(busy.status, 409);

  ctrl.abort();
  await pending;
  assert.ok(await waitFor(() => !alive(pids.pid) && !alive(pids.grandchild)), 'login CLI tree stopped on disconnect');

  const ok = await rawRequest(bridge, {
    method: 'POST',
    pathname: '/shutdown',
    headers: { Host: `127.0.0.1:${bridge.port}`, 'X-TLA-Token': TOKEN },
    body: '{}',
  });
  assert.equal(ok.status, 200);
  assert.equal(await exitOf(bridge), 0);
});

// ---------- /models, --model passthrough, and /session/copy ----------

test('/models discovers claude settings, agy CLI models and codex cache, and --model passes safely to all backends', async () => {
  const claudeCfg = path.join(root, 'models-flow', 'claude-cfg');
  const codexHome = path.join(root, 'models-flow', 'codex-home');
  write(path.join(claudeCfg, 'settings.json'), JSON.stringify({ model: 'claude-lab-9' }));
  write(
    path.join(codexHome, 'models_cache.json'),
    JSON.stringify({
      models: [
        { slug: 'gpt-test-1', display_name: 'GPT Test 1', visibility: 'list' },
        { slug: 'hidden-model', display_name: 'Hidden', visibility: 'hide' },
      ],
    }),
  );

  const bridge = await startBridge('models-flow', 17480, installFakeClis(path.join(root, 'models-flow', 'bin')), {
    CLAUDE_CONFIG_DIR: claudeCfg,
    CODEX_HOME: codexHome,
  });
  const host = `127.0.0.1:${bridge.port}`;
  const headers = { Host: host, 'X-TLA-Token': TOKEN };

  // Auth enforcement on /models
  assert.equal((await rawRequest(bridge, { pathname: '/models?backend=claude', headers: { Host: host } })).status, 401);

  const mClaude = JSON.parse((await rawRequest(bridge, { pathname: '/models?backend=claude', headers })).text);
  assert.deepEqual(mClaude.models.map((m) => m.id), ['claude-lab-9', 'opus', 'sonnet', 'haiku']);

  const mAgy = JSON.parse((await rawRequest(bridge, { pathname: '/models?backend=agy', headers })).text);
  assert.deepEqual(mAgy.models, [
    { id: 'gemini-fake-pro', label: 'Gemini Fake Pro' },
    { id: 'claude-fake-opus', label: 'Claude Fake Opus' },
  ]);

  const mCodex = JSON.parse((await rawRequest(bridge, { pathname: '/models?backend=codex', headers })).text);
  assert.deepEqual(mCodex.models, [{ id: 'gpt-test-1', label: 'GPT Test 1' }]);

  // Flag injection via model name is refused with 400 on /chat and /recommend-notes
  const badChat = await rawRequest(bridge, {
    method: 'POST',
    pathname: '/chat',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemKey: 'M1', backend: 'claude', model: '--dangerously-skip-permissions', message: 'hi' }),
  });
  assert.equal(badChat.status, 400);

  // Valid model passes --model to claude, agy, and codex (both fresh and resumed turns)
  for (const [backend, model] of [
    ['claude', 'opus'],
    ['agy', 'gemini-fake-pro'],
    ['codex', 'gpt-test-1'],
  ]) {
    const turn1 = JSON.parse(doneOf(await chat(bridge, { itemKey: 'M-OK', backend, model, message: 'turn 1', reset: true })).fullText);
    const idx = turn1.args.indexOf('--model');
    assert.ok(idx !== -1 && turn1.args[idx + 1] === model, `${backend} fresh args: ${JSON.stringify(turn1.args)}`);

    const turn2 = JSON.parse(doneOf(await chat(bridge, { itemKey: 'M-OK', backend, model, message: 'turn 2' })).fullText);
    const idx2 = turn2.args.indexOf('--model');
    assert.ok(idx2 !== -1 && turn2.args[idx2 + 1] === model, `${backend} resume args: ${JSON.stringify(turn2.args)}`);
  }

  // /recommend-notes also passes --model
  const rec = await recommendNotes(bridge, {
    itemKey: 'M-REC',
    backend: 'claude',
    model: 'haiku',
    messages: [{ role: 'assistant', content: '[[scenario:recommend-json]] summary' }],
  });
  assert.equal(rec.status, 200);
  assert.match(rec.events.find((e) => e.event === 'done').data.items[0].markdown, /--model haiku/);

  bridge.child.kill();
});

test('/session reports otherBackends and /session/copy transfers history with sessionId=null for clean continuation', async () => {
  const bridge = await startBridge('copy-flow', 17481, installFakeClis(path.join(root, 'copy-flow', 'bin')));
  const headers = { Host: `127.0.0.1:${bridge.port}`, 'X-TLA-Token': TOKEN };

  assert.ok(doneOf(await chat(bridge, { itemKey: 'P-COPY', backend: 'agy', message: '用 agy 聊第一步', reset: true })));

  // Asking for claude session sees empty messages + agy listed in otherBackends
  const sClaude = JSON.parse((await rawRequest(bridge, { pathname: '/session?itemKey=P-COPY&backend=claude', headers })).text);
  assert.equal(sClaude.messages.length, 0);
  assert.equal(sClaude.otherBackends.length, 1);
  assert.equal(sClaude.otherBackends[0].backend, 'agy');
  assert.equal(sClaude.otherBackends[0].messageCount, 2);

  // Copy agy transcript into claude
  const cp = await rawRequest(bridge, {
    method: 'POST',
    pathname: '/session/copy',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemKey: 'P-COPY', fromBackend: 'agy', toBackend: 'claude' }),
  });
  assert.equal(cp.status, 200);
  assert.equal(JSON.parse(cp.text).messages.length, 2);

  // Source agy session stays intact; target claude has messages with sessionId=null
  const afterClaude = JSON.parse((await rawRequest(bridge, { pathname: '/session?itemKey=P-COPY&backend=claude', headers })).text);
  assert.equal(afterClaude.sessionId, null);
  assert.equal(afterClaude.messages.length, 2);
  const afterAgy = JSON.parse((await rawRequest(bridge, { pathname: '/session?itemKey=P-COPY&backend=agy', headers })).text);
  assert.equal(afterAgy.sessionId, 'agy-session-1');
  assert.equal(afterAgy.messages.length, 2);

  // Follow-up on claude automatically includes the copied transcript as conversation recap!
  const follow = JSON.parse(doneOf(await chat(bridge, { itemKey: 'P-COPY', backend: 'claude', message: '继续第二步' })).fullText);
  assert.match(follow.prompt, /用 agy 聊第一步/);
  assert.match(follow.prompt, /继续第二步/);

  bridge.child.kill();
});
