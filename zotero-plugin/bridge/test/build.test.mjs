// Run with: node --test bridge/test/*.test.mjs
// Runs build.mjs into a temp folder and checks what the .xpi carries, the runtime manifest and
// update.json; then checks that the committed dist/ .xpi and update.json match the sources.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readZip } from './helpers/zip.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.join(HERE, '..', '..');
const SKILL_ROOT = path.join(PLUGIN_DIR, '..');
const XPI = 'think-like-author-zotero.xpi';
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tla-build-test-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function build(name) {
  const dist = path.join(root, name);
  const updateJson = path.join(root, name, 'update.json');
  const r = spawnSync(process.execPath, [path.join(PLUGIN_DIR, 'build.mjs'), '--dist', dist, '--update-json', updateJson], {
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return { xpi: path.join(dist, XPI), update: JSON.parse(fs.readFileSync(updateJson, 'utf8')) };
}

const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'addon', 'manifest.json'), 'utf8'));
const addonId = manifest.applications.zotero.id;
let first;
const firstBuild = () => (first ||= build('a'));

test('the .xpi carries the add-on at its root, the bridge, the skill and runtime-manifest.json', () => {
  const entries = readZip(firstBuild().xpi);
  const names = [...entries.keys()];
  for (const n of ['manifest.json', 'bootstrap.js', 'prefs.js', 'content/plugin.js', 'runtime-manifest.json', 'bridge/server.mjs', 'bridge/cli-utils.mjs', 'skill/SKILL.md']) {
    assert.ok(names.includes(n), n);
  }
  const refs = fs.readdirSync(path.join(SKILL_ROOT, 'references')).filter((f) => f.endsWith('.md'));
  assert.ok(refs.length > 0);
  for (const f of refs) assert.ok(names.includes(`skill/references/${f}`), f);
  // Bundled files are byte-identical to their sources
  assert.deepEqual(entries.get('bridge/server.mjs'), fs.readFileSync(path.join(PLUGIN_DIR, 'bridge', 'server.mjs')));
  assert.deepEqual(entries.get('skill/SKILL.md'), fs.readFileSync(path.join(SKILL_ROOT, 'SKILL.md')));
  assert.deepEqual(entries.get('content/plugin.js'), fs.readFileSync(path.join(PLUGIN_DIR, 'addon', 'content', 'plugin.js')));
});

test('no user data, token or test file is packaged, and every name uses forward slashes', () => {
  for (const name of readZip(firstBuild().xpi).keys()) {
    assert.doesNotMatch(name, /sessions\.json|\.bridge-token|(^|\/)test\/|\\/, name);
    assert.doesNotMatch(name, /^\/|(^|\/)\.\.(\/|$)/, name);
  }
});

test('runtime-manifest.json lists every bridge/ and skill/ file with its SHA-256 and the plugin version', () => {
  const entries = readZip(firstBuild().xpi);
  const runtime = JSON.parse(entries.get('runtime-manifest.json').toString('utf8'));
  assert.equal(runtime.version, manifest.version);
  const bundled = [...entries.keys()].filter((n) => /^(bridge|skill)\//.test(n)).sort();
  assert.deepEqual(runtime.files.map((f) => f.path).sort(), bundled);
  for (const f of runtime.files) {
    assert.equal(f.sha256, sha256(entries.get(f.path)), f.path);
    assert.equal(f.size, entries.get(f.path).length, f.path);
  }
});

test('update.json: version, link, the .xpi SHA-256 and the Zotero range of manifest.json', () => {
  const { xpi, update } = firstBuild();
  const updates = update.addons[addonId].updates;
  assert.equal(updates.length, 1);
  const [u] = updates;
  assert.equal(u.version, manifest.version);
  assert.equal(u.update_link, `https://raw.githubusercontent.com/YunbiaoWang/think-like-author/main/zotero-plugin/dist/${XPI}`);
  assert.equal(u.update_hash, `sha256:${sha256(fs.readFileSync(xpi))}`);
  assert.deepEqual(u.applications.zotero, {
    strict_min_version: manifest.applications.zotero.strict_min_version,
    strict_max_version: manifest.applications.zotero.strict_max_version,
  });
});

test('building twice from the same sources gives a byte-identical .xpi', () => {
  const again = build('b');
  assert.equal(sha256(fs.readFileSync(again.xpi)), sha256(fs.readFileSync(firstBuild().xpi)));
});

test('the bridge version must match the add-on version, or the build stops', () => {
  // Build a copy of the plugin whose bridge still says 0.0.1
  const copy = path.join(root, 'mismatch', 'zotero-plugin');
  fs.cpSync(path.join(PLUGIN_DIR, 'addon'), path.join(copy, 'addon'), { recursive: true });
  fs.mkdirSync(path.join(copy, 'bridge'), { recursive: true });
  const server = fs.readFileSync(path.join(PLUGIN_DIR, 'bridge', 'server.mjs'), 'utf8').replace(/^const VERSION = '[^']+';/m, "const VERSION = '0.0.1';");
  fs.writeFileSync(path.join(copy, 'bridge', 'server.mjs'), server);
  fs.copyFileSync(path.join(PLUGIN_DIR, 'bridge', 'cli-utils.mjs'), path.join(copy, 'bridge', 'cli-utils.mjs'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'build.mjs'), path.join(copy, 'build.mjs'));
  fs.copyFileSync(path.join(SKILL_ROOT, 'SKILL.md'), path.join(copy, '..', 'SKILL.md'));
  const r = spawnSync(process.execPath, [path.join(copy, 'build.mjs')], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /VERSION is 0\.0\.1/);
  assert.ok(!fs.existsSync(path.join(copy, 'dist')));
});

test('committed dist/ .xpi and update.json are current: update_hash is the SHA-256 of that .xpi, built from these sources', () => {
  const committedXpi = fs.readFileSync(path.join(PLUGIN_DIR, 'dist', XPI));
  const committed = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'update.json'), 'utf8'));
  const [u] = committed.addons[addonId].updates;
  assert.equal(u.version, manifest.version);
  assert.equal(u.update_hash, `sha256:${sha256(committedXpi)}`, 'run node build.mjs');
  assert.equal(sha256(committedXpi), sha256(fs.readFileSync(firstBuild().xpi)), 'dist/ is older than the sources: run node build.mjs');
});
