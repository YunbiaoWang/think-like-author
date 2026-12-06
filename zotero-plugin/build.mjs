#!/usr/bin/env node
/**
 * Package the plugin into dist/think-like-author-zotero.xpi and regenerate update.json.
 *
 * The .xpi holds:
 *   - addon/**                      at the ZIP root (manifest.json, bootstrap.js, content/, ...)
 *   - bridge/server.mjs, bridge/cli-utils.mjs
 *   - skill/SKILL.md, skill/references/*.md      (from the skill repository root)
 *   - runtime-manifest.json         plugin version + SHA-256 of every bridge/ and skill/ file
 * The plugin extracts bridge/ and skill/ into the Zotero profile, so Zotero's add-on update
 * brings the bridge and the skill along with the UI.
 *
 * update.json gets the version, download link, SHA-256 of the .xpi (Zotero refuses a download
 * whose hash differs) and the Zotero version range from addon/manifest.json.
 *
 * Entries carry a fixed timestamp, so unchanged sources give a byte-identical .xpi.
 * Zero dependencies: the ZIP container is written directly (deflate via node:zlib) with
 * forward-slash entry names, as Zotero/Gecko requires.
 *
 * Options: --dist <dir>  --update-json <file>   (defaults: dist/ and update.json; used by tests)
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const addonDir = path.join(__dirname, 'addon');
const bridgeDir = path.join(__dirname, 'bridge');
const skillRoot = path.resolve(__dirname, '..');

const XPI_NAME = 'think-like-author-zotero.xpi';
const UPDATE_LINK = `https://raw.githubusercontent.com/YunbiaoWang/think-like-author/main/zotero-plugin/dist/${XPI_NAME}`;
const BRIDGE_FILES = ['server.mjs', 'cli-utils.mjs'];
const FIXED_ZIP_DATE = new Date(2025, 0, 1, 0, 0, 0);

function argValue(name, fallback) {
  const at = process.argv.indexOf(name);
  return at !== -1 && process.argv[at + 1] ? path.resolve(process.argv[at + 1]) : fallback;
}

const distDir = argValue('--dist', path.join(__dirname, 'dist'));
const updateJsonPath = argValue('--update-json', path.join(__dirname, 'update.json'));
const xpiPath = path.join(distDir, XPI_NAME);

function fail(msg) {
  console.error(`build failed: ${msg}`);
  process.exit(1);
}

function listFiles(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(path.join(dir, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function dosDateTime(d) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

/** entries: [{ name, data }] in the order they go into the archive. */
function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const { time, date } = dosDateTime(FIXED_ZIP_DATE);

  for (const { name: entryName, data } of entries) {
    const name = Buffer.from(entryName, 'utf8');
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;
    const crc = zlib.crc32 ? zlib.crc32(data) : crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);

    offset += local.length + name.length + body.length;
    console.log('  +', entryName);
  }

  const centralSize = centralParts.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, end]);
}

// Fallback for Node versions without zlib.crc32 (< 22.2)
function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// ---------- Collect ----------

const manifest = JSON.parse(fs.readFileSync(path.join(addonDir, 'manifest.json'), 'utf8'));
const zoteroApp = manifest.applications?.zotero || {};
if (!manifest.version || !zoteroApp.id) fail('addon/manifest.json lacks version or applications.zotero.id');

const addonFiles = listFiles(addonDir);
for (const required of ['manifest.json', 'bootstrap.js', 'content/plugin.js']) {
  if (!addonFiles.includes(required)) fail(`missing ${required} in addon/`);
}

const serverSource = fs.readFileSync(path.join(bridgeDir, 'server.mjs'), 'utf8');
const bridgeVersion = (/^const VERSION = '([^']+)';/m.exec(serverSource) || [])[1];
if (bridgeVersion !== manifest.version) {
  fail(`bridge/server.mjs VERSION is ${bridgeVersion}, addon/manifest.json version is ${manifest.version}`);
}

const runtimeSources = BRIDGE_FILES.map((f) => [`bridge/${f}`, path.join(bridgeDir, f)]);
const skillMd = path.join(skillRoot, 'SKILL.md');
const referencesDir = path.join(skillRoot, 'references');
if (!fs.existsSync(skillMd)) fail(`skill file not found: ${skillMd}`);
runtimeSources.push(['skill/SKILL.md', skillMd]);
if (fs.existsSync(referencesDir)) {
  for (const f of fs.readdirSync(referencesDir).filter((n) => n.endsWith('.md')).sort()) {
    if (fs.statSync(path.join(referencesDir, f)).isFile()) runtimeSources.push([`skill/references/${f}`, path.join(referencesDir, f)]);
  }
}

const runtimeEntries = runtimeSources.map(([name, src]) => ({ name, data: fs.readFileSync(src) }));
const runtimeManifest = {
  name: 'think-like-author-runtime',
  version: manifest.version,
  files: runtimeEntries.map(({ name, data }) => ({ path: name, sha256: sha256(data), size: data.length })),
};

const entries = [
  ...addonFiles.map((rel) => ({ name: rel, data: fs.readFileSync(path.join(addonDir, rel)) })),
  { name: 'runtime-manifest.json', data: Buffer.from(`${JSON.stringify(runtimeManifest, null, 2)}\n`, 'utf8') },
  ...runtimeEntries,
];

// User data and test files never ship
for (const { name } of entries) {
  if (/(^|\/)(sessions\.json[^/]*|\.bridge-token)$/.test(name) || /(^|\/)test\//.test(name)) fail(`refusing to package ${name}`);
}
const names = entries.map((e) => e.name);
if (new Set(names).size !== names.length) fail('duplicate entry names');

// ---------- Write ----------

fs.mkdirSync(distDir, { recursive: true });
const zip = buildZip(entries);
fs.writeFileSync(xpiPath, zip);
const xpiHash = sha256(zip);

const update = {
  addons: {
    [zoteroApp.id]: {
      updates: [
        {
          version: manifest.version,
          update_link: UPDATE_LINK,
          update_hash: `sha256:${xpiHash}`,
          applications: {
            zotero: {
              strict_min_version: zoteroApp.strict_min_version,
              strict_max_version: zoteroApp.strict_max_version,
            },
          },
        },
      ],
    },
  },
};
fs.mkdirSync(path.dirname(updateJsonPath), { recursive: true });
fs.writeFileSync(updateJsonPath, `${JSON.stringify(update, null, 2)}\n`, 'utf8');

console.log(`Built: ${xpiPath} (${manifest.name} ${manifest.version}, ${zip.length} bytes)`);
console.log(`  runtime: ${runtimeEntries.length} files; sha256:${xpiHash}`);
console.log(`Updated: ${updateJsonPath}`);
