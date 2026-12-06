// Run with: node --test bridge/test/*.test.mjs
// The bundled runtime, end to end outside Zotero: builds the .xpi, unpacks it as the plugin's
// rootURI, and runs addon/content/plugin.js with Node-backed stand-ins for IOUtils, PathUtils,
// Services and Subprocess. Covers extraction into the profile, session migration, the token
// files the plugin may read, the swap of a bridge from another version, and uninstall.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { extractZip } from './helpers/zip.mjs';

const IS_WIN = process.platform === 'win32';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.join(HERE, '..', '..');
const PLUGIN_JS = path.join(PLUGIN_DIR, 'addon', 'content', 'plugin.js');
const BOOTSTRAP_JS = path.join(PLUGIN_DIR, 'addon', 'bootstrap.js');
const VERSION = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'addon', 'manifest.json'), 'utf8')).version;
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tla-runtime-test-'));
const children = new Set();
const servers = new Set();
test.after(async () => {
  for (const c of children) {
    try {
      c.kill();
    } catch {}
  }
  for (const s of servers) s.close();
  await sleep(400);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

// ---------- The built package ----------

const buildDir = path.join(root, 'build');
const built = spawnSync(process.execPath, [path.join(PLUGIN_DIR, 'build.mjs'), '--dist', buildDir, '--update-json', path.join(buildDir, 'update.json')], {
  encoding: 'utf8',
});
if (built.status !== 0) throw new Error(built.stderr || built.stdout);
const XPI_DIR = extractZip(path.join(buildDir, 'think-like-author-zotero.xpi'), path.join(root, 'xpi'));
const ROOT_URI = `${pathToFileURL(XPI_DIR).href}/`;
const BUNDLED_MANIFEST_TEXT = fs.readFileSync(path.join(XPI_DIR, 'runtime-manifest.json'), 'utf8');
const BUNDLED = JSON.parse(BUNDLED_MANIFEST_TEXT);

// ---------- Plugin outside Zotero ----------

/** Subprocess.call stand-in that spawns the process for real. */
const fakeSubprocess = {
  async call({ command, arguments: args, workdir, environment, environmentAppend }) {
    const env = environmentAppend ? { ...process.env, ...environment } : { ...environment };
    const child = spawn(command, args, { cwd: workdir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    const queue = [];
    let ended = false;
    let wake = null;
    const push = (chunk) => {
      queue.push(chunk.toString('utf8'));
      wake?.();
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    const exited = new Promise((r) => child.on('exit', (code) => r({ exitCode: code ?? -1 })));
    child.on('close', () => {
      ended = true;
      wake?.();
    });
    return {
      pid: child.pid,
      child,
      stdout: {
        async readString() {
          while (!queue.length && !ended) await new Promise((r) => (wake = r));
          return queue.length ? queue.shift() : '';
        },
      },
      wait: () => exited,
      kill: async () => {
        child.kill();
        return exited;
      },
    };
  },
  async pathSearch() {
    return process.execPath;
  },
};

/**
 * A fresh plugin instance. profile: the Zotero profile folder; home: the user's home folder.
 * reads records every file the plugin reads through IOUtils.readUTF8.
 */
function loadPlugin({ profile, home, port, prefs = {}, rootURI = ROOT_URI }) {
  const reads = [];
  const logs = [];
  const prefStore = new Map(Object.entries({ bridgeUrl: `http://127.0.0.1:${port}`, nodePath: process.execPath, ...prefs }));
  const key = (name) => name.replace('extensions.zotero.think-like-author.', '');
  const IOUtils = {
    exists: async (p) => fs.existsSync(p),
    readUTF8: async (p) => {
      reads.push(p);
      return fs.readFileSync(p, 'utf8');
    },
    writeUTF8: async (p, text, opts = {}) => {
      if (opts.tmpPath) {
        fs.writeFileSync(opts.tmpPath, text, 'utf8');
        fs.renameSync(opts.tmpPath, p);
      } else fs.writeFileSync(p, text, 'utf8');
    },
    makeDirectory: async (p) => fs.mkdirSync(p, { recursive: true }),
    remove: async (p, opts = {}) => fs.rmSync(p, { recursive: Boolean(opts.recursive), force: true }),
    getChildren: async (dir) => fs.readdirSync(dir).map((n) => path.join(dir, n)),
    stat: async (p) => ({ type: fs.statSync(p).isDirectory() ? 'directory' : 'regular' }),
  };
  const ctx = {
    Zotero: {
      debug: (m) => logs.push(String(m)),
      logError: (e) => logs.push(`ERROR ${e}`),
      isWin: IS_WIN,
      File: {
        getResourceAsync: async (uri) => fs.readFileSync(fileURLToPath(uri), 'utf8'),
      },
      getMainWindow: () => null,
      getMainWindows: () => [],
    },
    Services: {
      prefs: {
        getStringPref: (n, fb) => (prefStore.has(key(n)) ? String(prefStore.get(key(n))) : fb),
        setStringPref: (n, v) => prefStore.set(key(n), v),
        getIntPref: (n, fb) => (prefStore.has(key(n)) ? Number(prefStore.get(key(n))) : fb),
        setIntPref: (n, v) => prefStore.set(key(n), v),
        clearUserPref: (n) => prefStore.delete(key(n)),
      },
      dirsvc: { get: (k) => ({ path: k === 'ProfD' ? profile : home }) },
      env: { get: (k) => process.env[k] || '' },
    },
    Components: { interfaces: { nsIFile: {} }, classes: {} },
    ChromeUtils: { importESModule: () => ({ Subprocess: fakeSubprocess }) },
    IOUtils,
    PathUtils: { join: path.join, parent: path.dirname, filename: path.basename, isAbsolute: path.isAbsolute },
    fetch,
    TextDecoder,
    TextEncoder,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    pluginID: 'think-like-author@yunbiaowang.github.io',
    pluginVersion: VERSION,
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(PLUGIN_JS, 'utf8'), ctx, { filename: 'plugin.js' });
  const plugin = ctx.Zotero.ThinkLikeAuthor;
  plugin.rootURI = rootURI;
  plugin._sha256Hex = (text) => sha256(Buffer.from(text, 'utf8'));
  return { plugin, reads, logs, prefStore };
}

function scenario(name) {
  const profile = path.join(root, name, 'profile');
  const home = path.join(root, name, 'home');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const base = path.join(profile, 'think-like-author');
  return { profile, home, base, runtime: path.join(base, 'runtime'), data: path.join(base, 'data') };
}

async function health(port) {
  try {
    return await (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) })).json();
  } catch {
    return null;
  }
}

async function waitFor(check, ms = 10000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const v = await check();
    if (v) return v;
    await sleep(100);
  }
  return null;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Environment for a bridge started by hand: a temp home, so no real CLI or skill is found. */
function isolatedEnv(dir, port, extra = {}) {
  const home = path.join(dir, 'hand-home');
  fs.mkdirSync(home, { recursive: true });
  const env = {
    TEMP: os.tmpdir(),
    TMP: os.tmpdir(),
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TLA_BRIDGE_PORT: String(port),
    ...extra,
  };
  if (IS_WIN) {
    env.SystemRoot = process.env.SystemRoot;
    env.ComSpec = process.env.ComSpec;
    env.Path = [extra.BIN_DIR || home, path.join(process.env.SystemRoot, 'System32')].join(';');
  } else {
    env.PATH = [extra.BIN_DIR || home, '/usr/bin', '/bin'].join(':');
  }
  return env;
}

/** A copy of the current bridge that reports another version, started by hand. */
async function startOldBridge(dir, port, { version, dataDir, binDir }) {
  const bridgeDir = path.join(dir, 'bridge');
  const server = fs.readFileSync(path.join(PLUGIN_DIR, 'bridge', 'server.mjs'), 'utf8').replace(/^const VERSION = '[^']+';/m, `const VERSION = '${version}';`);
  write(path.join(bridgeDir, 'server.mjs'), server);
  fs.copyFileSync(path.join(PLUGIN_DIR, 'bridge', 'cli-utils.mjs'), path.join(bridgeDir, 'cli-utils.mjs'));
  const extra = dataDir ? { TLA_BRIDGE_DATA_DIR: dataDir } : {};
  if (binDir) extra.BIN_DIR = binDir;
  const child = spawn(process.execPath, [path.join(bridgeDir, 'server.mjs')], {
    env: isolatedEnv(dir, port, extra),
    windowsHide: true,
    stdio: 'ignore',
  });
  children.add(child);
  const h = await waitFor(() => health(port));
  assert.ok(h, 'old bridge started');
  assert.equal(h.version, version);
  return { child, health: h, bridgeDir, exited: new Promise((r) => child.on('exit', (code) => r(code))) };
}

/** A stand-in claude CLI that starts a reply and keeps it going for a minute. */
function installSlowClaude(binDir) {
  const js = write(
    path.join(binDir, 'lib', 'claude-main.js'),
    `const fs = require('fs');
process.stdin.resume();
process.stdin.on('end', () => {});
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'slow-1' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'started' } } }) + '\\n');
fs.writeFileSync(process.env.SLOW_PID_FILE, String(process.pid));
setTimeout(() => {}, 60000);
`
  );
  if (IS_WIN) write(path.join(binDir, 'claude.cmd'), `@ECHO off\r\nnode "${js}" %*\r\n`);
  else {
    write(path.join(binDir, 'claude'), `#!/usr/bin/env node\nrequire(${JSON.stringify(js)});\n`);
    fs.chmodSync(path.join(binDir, 'claude'), 0o755);
  }
  return binDir;
}

/** Something on the port that looks like a bridge and records every token it is sent. */
function fakeBridge(port, { version, protocol = 2, tokenFile, token, shutdownStatus = 404 }) {
  const seenTokens = [];
  const server = http.createServer((req, res) => {
    const given = req.headers['x-tla-token'];
    if (given) seenTokens.push(given);
    const json = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url.startsWith('/health')) return json(200, { ok: true, version, protocol, pid: 4242, tokenFile });
    if (given !== token) return json(401, { ok: false });
    if (req.url.startsWith('/session')) return json(200, { messages: [] });
    if (req.url.startsWith('/shutdown')) return json(shutdownStatus, { ok: false });
    return json(404, { ok: false });
  });
  servers.add(server);
  return new Promise((r) => server.listen(port, '127.0.0.1', () => r({ server, seenTokens })));
}

const legacyBridgeDir = (home, top = '.agents') => path.join(home, top, 'skills', 'think-like-author', 'zotero-plugin', 'bridge');

function nodeIo() {
  const writes = [];
  const io = {
    readText: async (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null),
    writeText: async (p, text) => {
      writes.push(p);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(`${p}.tmp`, text, 'utf8');
      fs.renameSync(`${p}.tmp`, p);
    },
    remove: async (p) => fs.rmSync(p, { recursive: true, force: true }),
    listFiles: async (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map((n) => path.join(dir, n)).filter((p) => fs.statSync(p).isFile()) : []),
    join: path.join,
  };
  return { io, writes };
}

const readBundled = async (rel) => fs.readFileSync(path.join(XPI_DIR, ...rel.split('/')), 'utf8');
const shaText = (t) => sha256(Buffer.from(t, 'utf8'));
const { plugin: helpers } = loadPlugin({ profile: root, home: root, port: 1 });

// ---------- Runtime manifest ----------

test('runtime manifest: only bridge/ and skill/ paths with SHA-256 hashes, and both required files', () => {
  assert.equal(helpers._parseRuntimeManifest(BUNDLED_MANIFEST_TEXT).version, VERSION);
  const h = 'a'.repeat(64);
  const files = (extra) => [{ path: 'bridge/server.mjs', sha256: h }, { path: 'skill/SKILL.md', sha256: h }, ...extra];
  const bad = [
    { version: '1', files: files([{ path: '../evil.js', sha256: h }]) },
    { version: '1', files: files([{ path: 'bridge/../../evil.js', sha256: h }]) },
    { version: '1', files: files([{ path: 'skill/./x.md', sha256: h }]) },
    { version: '1', files: files([{ path: 'bridge/.bridge-token', sha256: h }]) },
    { version: '1', files: files([{ path: '/etc/passwd', sha256: h }]) },
    { version: '1', files: files([{ path: 'C:\\evil.js', sha256: h }]) },
    { version: '1', files: files([{ path: 'skill\\x.md', sha256: h }]) },
    { version: '1', files: files([{ path: 'content/plugin.js', sha256: h }]) },
    { version: '1', files: files([{ path: 'bridge', sha256: h }]) },
    { version: '1', files: files([{ path: 'skill/x.md', sha256: 'XYZ' }]) },
    { version: '1', files: files([{ path: 'skill/SKILL.md', sha256: h }]) },
    { version: '1', files: [{ path: 'bridge/server.mjs', sha256: h }] },
    { version: '', files: files([]) },
    { files: files([]) },
    [],
  ];
  for (const m of bad) assert.throws(() => helpers._parseRuntimeManifest(JSON.stringify(m)), JSON.stringify(m));
  assert.throws(() => helpers._parseRuntimeManifest('{not json'));
});

// ---------- Extraction ----------

test('extraction writes byte-identical files, the manifest last, and does nothing when up to date', async () => {
  const dir = path.join(root, 'sync-fresh', 'runtime');
  const { io, writes } = nodeIo();
  const first = await helpers._syncRuntime({ manifestText: BUNDLED_MANIFEST_TEXT, readBundled, runtimeDir: dir, io, sha256Hex: shaText });
  assert.equal(first.extracted, true);
  for (const f of BUNDLED.files) {
    assert.deepEqual(fs.readFileSync(path.join(dir, ...f.path.split('/'))), fs.readFileSync(path.join(XPI_DIR, ...f.path.split('/'))), f.path);
  }
  assert.equal(writes.at(-1), path.join(dir, 'runtime-manifest.json'));
  assert.equal(fs.readFileSync(path.join(dir, 'runtime-manifest.json'), 'utf8'), BUNDLED_MANIFEST_TEXT);
  assert.equal(fs.readdirSync(dir, { recursive: true }).filter((n) => n.endsWith('.tmp')).length, 0);

  writes.length = 0;
  const second = await helpers._syncRuntime({ manifestText: BUNDLED_MANIFEST_TEXT, readBundled, runtimeDir: dir, io, sha256Hex: shaText });
  assert.equal(second.extracted, false);
  assert.deepEqual(writes, []);
});

test('a changed or missing file on disk, or a new version, extracts again and drops files no longer shipped', async () => {
  const dir = path.join(root, 'sync-redo', 'runtime');
  const { io } = nodeIo();
  const sync = (manifestText = BUNDLED_MANIFEST_TEXT, rb = readBundled) =>
    helpers._syncRuntime({ manifestText, readBundled: rb, runtimeDir: dir, io, sha256Hex: shaText });
  await sync();

  fs.appendFileSync(path.join(dir, 'skill', 'SKILL.md'), '\nedited by hand');
  assert.equal((await sync()).extracted, true);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'skill', 'SKILL.md')), fs.readFileSync(path.join(XPI_DIR, 'skill', 'SKILL.md')));

  fs.rmSync(path.join(dir, 'bridge', 'server.mjs'));
  assert.equal((await sync()).extracted, true);
  assert.ok(fs.existsSync(path.join(dir, 'bridge', 'server.mjs')));

  // An earlier version shipped one more reference file
  write(path.join(dir, 'skill', 'references', 'retired.md'), 'old');
  const older = { ...BUNDLED, version: '0.3.9' };
  fs.writeFileSync(path.join(dir, 'runtime-manifest.json'), JSON.stringify(older));
  write(path.join(dir, 'unrelated.txt'), 'kept');
  assert.equal((await sync()).extracted, true);
  assert.ok(!fs.existsSync(path.join(dir, 'skill', 'references', 'retired.md')));
  assert.ok(fs.existsSync(path.join(dir, 'unrelated.txt')), 'only bridge/ and skill/ are cleaned');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'runtime-manifest.json'), 'utf8')).version, VERSION);
});

test('an interrupted extraction leaves no manifest and is completed by the next run', async () => {
  const dir = path.join(root, 'sync-interrupted', 'runtime');
  const { io } = nodeIo();
  let calls = 0;
  const flaky = async (rel) => {
    if (++calls === 3) throw new Error('disk full');
    return readBundled(rel);
  };
  await assert.rejects(helpers._syncRuntime({ manifestText: BUNDLED_MANIFEST_TEXT, readBundled: flaky, runtimeDir: dir, io, sha256Hex: shaText }), /disk full/);
  assert.ok(!fs.existsSync(path.join(dir, 'runtime-manifest.json')));
  const again = await helpers._syncRuntime({ manifestText: BUNDLED_MANIFEST_TEXT, readBundled, runtimeDir: dir, io, sha256Hex: shaText });
  assert.equal(again.extracted, true);
  assert.ok(fs.existsSync(path.join(dir, 'runtime-manifest.json')));
});

test('a bundled file that does not match its hash is refused and nothing is marked installed', async () => {
  const dir = path.join(root, 'sync-corrupt', 'runtime');
  const { io } = nodeIo();
  const corrupt = async (rel) => (rel === 'skill/SKILL.md' ? 'tampered' : readBundled(rel));
  await assert.rejects(
    helpers._syncRuntime({ manifestText: BUNDLED_MANIFEST_TEXT, readBundled: corrupt, runtimeDir: dir, io, sha256Hex: shaText }),
    /skill\/SKILL\.md/
  );
  assert.ok(!fs.existsSync(path.join(dir, 'runtime-manifest.json')));
  assert.ok(!fs.existsSync(path.join(dir, 'skill', 'SKILL.md')));
});

// ---------- Session migration ----------

test('migration copies the first non-empty legacy sessions.json once and only reads the original', async () => {
  const dir = path.join(root, 'migrate-unit');
  const { io } = nodeIo();
  const dataFile = path.join(dir, 'data', 'sessions.json');
  const empty = write(path.join(dir, 'a', 'sessions.json'), '{}');
  const broken = write(path.join(dir, 'b', 'sessions.json'), '{"K::claude": {');
  const list = write(path.join(dir, 'c', 'sessions.json'), '[1, 2]');
  const real = write(path.join(dir, 'd', 'sessions.json'), '\uFEFF{"K::claude":{"messages":[{"role":"user","content":"问"}]}}');
  const later = write(path.join(dir, 'e', 'sessions.json'), '{"Z::codex":{"messages":[]}}');
  const before = { text: fs.readFileSync(real), mtime: fs.statSync(real).mtimeMs };
  const legacyFiles = [path.join(dir, 'missing', 'sessions.json'), empty, broken, list, real, later];

  assert.equal(await helpers._migrateLegacySessions({ dataFile, legacyFiles, io }), real);
  assert.deepEqual(fs.readFileSync(dataFile), before.text);
  assert.deepEqual(fs.readFileSync(real), before.text);
  assert.equal(fs.statSync(real).mtimeMs, before.mtime);

  // Once the data folder has its own file, nothing is copied again
  fs.writeFileSync(dataFile, '{}');
  assert.equal(await helpers._migrateLegacySessions({ dataFile, legacyFiles, io }), null);
  assert.equal(fs.readFileSync(dataFile, 'utf8'), '{}');
  assert.equal(helpers._hasSavedSessions('{}'), false);
  assert.equal(helpers._hasSavedSessions('null'), false);
  assert.equal(helpers._hasSavedSessions('{"a":1}'), true);
});

// ---------- Token files and version check ----------

test('token files: a path reported by the bridge is never added, only moves a known file forward', () => {
  const known = ['/p/data/.bridge-token', '/h/.agents/skills/think-like-author/zotero-plugin/bridge/.bridge-token'];
  assert.deepEqual([...helpers._orderTokenFiles(known, '/home/u/.ssh/.bridge-token')], known);
  assert.deepEqual([...helpers._orderTokenFiles(known, undefined)], known);
  assert.deepEqual([...helpers._orderTokenFiles(known, known[1])], [known[1], known[0]]);
  assert.deepEqual([...helpers._orderTokenFiles(['C:\\P\\data\\.bridge-token', 'D:\\x'], 'c:/p/DATA/.bridge-token')], ['C:\\P\\data\\.bridge-token', 'D:\\x']);
});

test('version check: the bundled runtime must match the plugin version; a chosen bridgeScript only the protocol', () => {
  const ok = (h, strictVersion) => helpers._bridgeIsCurrent(h, { version: '0.4.0', strictVersion });
  assert.equal(ok({ protocol: 2, version: '0.4.0' }, true), true);
  assert.equal(ok({ protocol: 2, version: '0.3.0' }, true), false);
  assert.equal(ok({ protocol: 2, version: '0.4.0-old' }, true), false);
  assert.equal(ok({ protocol: 2, version: '0.3.0' }, false), true);
  assert.equal(ok({ protocol: 1, version: '0.4.0' }, true), false);
  assert.equal(ok({ version: '0.4.0' }, false), false);
  assert.equal(ok(null, false), false);
});

// ---------- End to end ----------

test('new user without any cloned skill: runtime goes to the profile and the bundled bridge starts with it', async () => {
  const s = scenario('fresh');
  const port = 17480;
  const { plugin, reads } = loadPlugin({ ...s, port });
  const h = await plugin.ensureBridgeRunning();
  assert.equal(h.version, VERSION);
  assert.equal(h.skillFound, true);
  assert.equal(h.skillDir, path.join(s.runtime, 'skill'));
  assert.equal(h.tokenFile, path.join(s.data, '.bridge-token'));
  assert.equal(plugin.bridge.kind, 'ok');
  for (const f of BUNDLED.files) assert.ok(fs.existsSync(path.join(s.runtime, ...f.path.split('/'))), f.path);
  assert.equal(fs.readFileSync(path.join(s.runtime, 'runtime-manifest.json'), 'utf8'), BUNDLED_MANIFEST_TEXT);
  assert.equal(plugin.bridgeToken, fs.readFileSync(path.join(s.data, '.bridge-token'), 'utf8'));
  assert.deepEqual(fs.readdirSync(s.home), [], 'nothing is written to the home folder');
  assert.ok(reads.every((p) => p.startsWith(s.profile) || p.startsWith(s.home)), reads.join('\n'));

  const res = await plugin.api('/session?itemKey=X&backend=claude');
  assert.equal(res.status, 200);

  // Disabling the plugin stops the bridge it started and the token goes with it
  const pid = h.pid;
  await plugin.shutdown();
  assert.ok(await waitFor(async () => !(await health(port)) && !alive(pid)));
  assert.ok(await waitFor(() => !fs.existsSync(path.join(s.data, '.bridge-token'))));
});

test('saved conversations of a cloned skill are copied once, shown before the first start, and the original stays', async () => {
  const s = scenario('migrate');
  const port = 17481;
  const legacy = write(
    path.join(legacyBridgeDir(s.home, '.claude'), 'sessions.json'),
    JSON.stringify({ 'PAPER1::claude': { itemKey: 'PAPER1', backend: 'claude', sessionId: 's-1', messages: [{ role: 'user', content: '作者为什么这样设计？' }, { role: 'assistant', content: '因为……' }], updatedAt: 1 } })
  );
  const before = { bytes: fs.readFileSync(legacy), mtime: fs.statSync(legacy).mtimeMs };
  const { plugin } = loadPlugin({ ...s, port });

  // No bridge yet: history is read from the file the bridge will copy
  assert.equal(await plugin.savedSessionsFile(), legacy);

  const h = await plugin.ensureBridgeRunning();
  assert.equal(h.version, VERSION);
  const dataFile = path.join(s.data, 'sessions.json');
  assert.deepEqual(fs.readFileSync(dataFile), before.bytes);
  const saved = await (await plugin.api('/session?itemKey=PAPER1&backend=claude')).json();
  assert.deepEqual(saved.messages.map((m) => m.content), ['作者为什么这样设计？', '因为……']);
  assert.equal(saved.sessionId, 's-1');
  assert.deepEqual(fs.readFileSync(legacy), before.bytes);
  assert.equal(fs.statSync(legacy).mtimeMs, before.mtime);
  assert.equal(await plugin.savedSessionsFile(), dataFile);
  await plugin.shutdown();
});

test('in-session upgrade: a bridge of another version is shut down and the bundled one takes the port', async () => {
  const s = scenario('swap');
  const port = 17482;
  fs.mkdirSync(s.data, { recursive: true });
  // An earlier 0.4.x plugin left its bridge running on the same data folder
  const old = await startOldBridge(path.join(root, 'swap', 'old'), port, { version: '0.4.0-old', dataDir: s.data });
  const { plugin, logs } = loadPlugin({ ...s, port });
  await plugin.ensureBundledRuntime();
  await plugin._replaceStaleBridge(); // what startup() runs
  assert.equal(await old.exited, 0);
  const h = await health(port);
  assert.equal(h.version, VERSION);
  assert.notEqual(h.pid, old.health.pid);
  assert.equal(h.skillDir, path.join(s.runtime, 'skill'));
  assert.equal(plugin.bridge.kind, 'ok');
  assert.ok(logs.some((l) => l.includes('Replacing bridge v0.4.0-old')), logs.join('\n'));
  assert.equal((await plugin.api('/session?itemKey=A')).status, 200);
  await plugin.shutdown();
});

test('upgrade from 0.3.0: the bridge of the cloned skill is shut down through its own token and its conversations come along', async () => {
  const s = scenario('swap030');
  const port = 17483;
  const legacyDir = path.dirname(legacyBridgeDir(s.home));
  const old = await startOldBridge(legacyDir, port, { version: '0.3.0' });
  assert.equal(old.health.tokenFile, path.join(legacyBridgeDir(s.home), '.bridge-token'));
  write(path.join(legacyBridgeDir(s.home), 'sessions.json'), JSON.stringify({ 'P::codex': { messages: [{ role: 'user', content: 'hi' }] } }));
  const { plugin } = loadPlugin({ ...s, port });
  const h = await plugin.ensureBridgeRunning();
  assert.equal(await old.exited, 0);
  assert.equal(h.version, VERSION);
  assert.ok(!fs.existsSync(path.join(legacyBridgeDir(s.home), '.bridge-token')), 'old bridge removed its token');
  assert.ok(fs.existsSync(path.join(legacyBridgeDir(s.home), 'sessions.json')), 'legacy conversations stay');
  const saved = await (await plugin.api('/session?itemKey=P&backend=codex')).json();
  assert.equal(saved.messages[0].content, 'hi');
  await plugin.shutdown();
});

test('an old bridge in the middle of a reply is not cut off: the turn uses it and the status explains', async () => {
  const s = scenario('busy');
  const port = 17484;
  const bin = installSlowClaude(path.join(root, 'busy', 'bin'));
  const pidFile = path.join(root, 'busy', 'slow.pid');
  fs.mkdirSync(s.data, { recursive: true });
  const dir = path.join(root, 'busy', 'old');
  const bridgeDir = path.join(dir, 'bridge');
  write(path.join(bridgeDir, 'server.mjs'), fs.readFileSync(path.join(PLUGIN_DIR, 'bridge', 'server.mjs'), 'utf8').replace(/^const VERSION = '[^']+';/m, "const VERSION = '0.4.0-old';"));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'bridge', 'cli-utils.mjs'), path.join(bridgeDir, 'cli-utils.mjs'));
  const child = spawn(process.execPath, [path.join(bridgeDir, 'server.mjs')], {
    env: isolatedEnv(dir, port, { TLA_BRIDGE_DATA_DIR: s.data, BIN_DIR: bin, SLOW_PID_FILE: pidFile }),
    windowsHide: true,
    stdio: 'ignore',
  });
  children.add(child);
  assert.ok(await waitFor(() => health(port)));
  const token = fs.readFileSync(path.join(s.data, '.bridge-token'), 'utf8');
  const ctrl = new AbortController();
  const stream = fetch(`http://127.0.0.1:${port}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-TLA-Token': token },
    body: JSON.stringify({ itemKey: 'BUSY', backend: 'claude', message: 'long' }),
    signal: ctrl.signal,
  }).catch(() => null);
  assert.ok(await waitFor(() => fs.existsSync(pidFile)), 'reply started');

  const { plugin } = loadPlugin({ ...s, port });
  const h = await plugin.ensureBridgeRunning();
  assert.equal(h.version, '0.4.0-old');
  assert.equal(plugin.bridge.kind, 'stale');
  assert.match(plugin.bridge.text, /正在生成/);
  assert.equal(child.exitCode, null);
  assert.ok(alive(Number(fs.readFileSync(pidFile, 'utf8'))), 'the reply keeps going');
  assert.equal((await plugin.api('/session?itemKey=A')).status, 200, 'this turn can still use the old bridge');
  ctrl.abort();
  await stream;
});

test('a bridge whose token is in no known place is not replaced, and a reported token path is never read', async () => {
  const s = scenario('foreign');
  const port = 17485;
  const secret = write(path.join(root, 'foreign', 'elsewhere', '.bridge-token'), 'secret-from-elsewhere');
  const fake = await fakeBridge(port, { version: '9.9.9', tokenFile: secret, token: 'secret-from-elsewhere' });
  const { plugin, reads } = loadPlugin({ ...s, port });
  await assert.rejects(plugin.ensureBridgeRunning(), /无法自动关闭.*start-bridge.*重启 Zotero/s);
  assert.ok(!reads.includes(secret), 'reported path not read');
  assert.ok(!fake.seenTokens.includes('secret-from-elsewhere'));
  fake.server.close();
});

test('a pre-0.4 bridge without /shutdown keeps answering this turn, with a message to close it', async () => {
  const s = scenario('no-shutdown');
  const port = 17486;
  const tokenFile = write(path.join(legacyBridgeDir(s.home), '.bridge-token'), 'legacy-token');
  const fake = await fakeBridge(port, { version: '0.2.9', tokenFile, token: 'legacy-token', shutdownStatus: 404 });
  const { plugin } = loadPlugin({ ...s, port });
  const h = await plugin.ensureBridgeRunning();
  assert.equal(h.version, '0.2.9');
  assert.equal(plugin.bridge.kind, 'stale');
  assert.match(plugin.bridge.text, /start-bridge.*重启 Zotero.*只需这样做一次/s);
  assert.equal(plugin.bridgeToken, 'legacy-token');
  fake.server.close();
});

test('a bridgeScript chosen by the user runs from its own folder and is not replaced over its version', async () => {
  const s = scenario('configured');
  const port = 17487;
  const devDir = path.join(root, 'configured', 'dev', 'zotero-plugin', 'bridge');
  write(path.join(devDir, 'server.mjs'), fs.readFileSync(path.join(PLUGIN_DIR, 'bridge', 'server.mjs'), 'utf8').replace(/^const VERSION = '[^']+';/m, "const VERSION = '9.9.9-dev';"));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'bridge', 'cli-utils.mjs'), path.join(devDir, 'cli-utils.mjs'));
  write(path.join(devDir, '..', '..', 'SKILL.md'), '# dev skill\n');
  const { plugin } = loadPlugin({ ...s, port, prefs: { bridgeScript: path.join(devDir, 'server.mjs') } });
  const h = await plugin.ensureBridgeRunning();
  assert.equal(h.version, '9.9.9-dev');
  assert.equal(h.tokenFile, path.join(devDir, '.bridge-token'));
  assert.equal(h.skillDir, path.resolve(devDir, '..', '..'));
  const again = await plugin.ensureBridgeRunning();
  assert.equal(again.pid, h.pid, 'not restarted');
  assert.equal(await plugin.savedSessionsFile(), path.join(devDir, 'sessions.json'));
  assert.ok(!fs.existsSync(path.join(s.data, 'sessions.json')), 'no migration into the profile');
  await plugin.shutdown();
});

test('a plugin package without a runtime (loaded from addon/) falls back to a cloned skill', async () => {
  const s = scenario('no-bundle');
  const { plugin } = loadPlugin({ ...s, port: 17488, rootURI: `${pathToFileURL(path.join(PLUGIN_DIR, 'addon')).href}/` });
  assert.equal(await plugin.ensureBundledRuntime(), null);
  assert.equal(await plugin.resolveBridgeLaunch(), null);
  const legacyScript = write(path.join(legacyBridgeDir(s.home, '.codex'), 'server.mjs'), '// clone');
  const launch = await plugin.resolveBridgeLaunch();
  assert.equal(launch.kind, 'legacy');
  assert.equal(launch.script, legacyScript);
  assert.ok(!fs.existsSync(s.base), 'nothing extracted');
});

// ---------- Uninstall ----------

function loadBootstrap(profile) {
  const ctx = {
    Services: {
      prefs: { prefHasUserValue: () => false, clearUserPref() {} },
      dirsvc: { get: () => ({ path: profile }) },
    },
    Components: { interfaces: { nsIFile: {} } },
    IOUtils: { remove: async (p, opts = {}) => fs.rmSync(p, { recursive: Boolean(opts.recursive), force: true }) },
    PathUtils: { join: path.join },
    Zotero: { logError() {} },
    ADDON_UNINSTALL: 6,
    ADDON_UPGRADE: 7,
    APP_SHUTDOWN: 2,
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(BOOTSTRAP_JS, 'utf8'), ctx, { filename: 'bootstrap.js' });
  return ctx;
}

test('uninstall removes the runtime and the token, keeps saved conversations; an upgrade removes nothing', async () => {
  const s = scenario('uninstall');
  write(path.join(s.runtime, 'bridge', 'server.mjs'), 'x');
  write(path.join(s.runtime, 'runtime-manifest.json'), '{}');
  write(path.join(s.data, '.bridge-token'), 't');
  write(path.join(s.data, 'sessions.json'), '{"K::claude":{}}');
  const ctx = loadBootstrap(s.profile);

  ctx.uninstall({}, ctx.ADDON_UPGRADE);
  await sleep(50);
  assert.ok(fs.existsSync(s.runtime) && fs.existsSync(path.join(s.data, '.bridge-token')));

  ctx.uninstall({}, ctx.ADDON_UNINSTALL);
  assert.ok(await waitFor(() => !fs.existsSync(s.runtime) && !fs.existsSync(path.join(s.data, '.bridge-token')), 3000));
  assert.equal(fs.readFileSync(path.join(s.data, 'sessions.json'), 'utf8'), '{"K::claude":{}}');
});
