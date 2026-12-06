/**
 * Think Like Author bridge: locating the local AI CLIs and reading their output.
 * Zero external dependencies (Node.js 18+). Imported by server.mjs and by the tests.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const IS_WIN = process.platform === 'win32';

// ---------- Output decoding ----------

// Windows console (OEM) code page -> WHATWG encoding label
const CODE_PAGE_ENCODINGS = {
  936: 'gb18030',
  54936: 'gb18030',
  950: 'big5',
  932: 'shift_jis',
  949: 'euc-kr',
  866: 'ibm866',
  874: 'windows-874',
  1250: 'windows-1250',
  1251: 'windows-1251',
  1252: 'windows-1252',
  1253: 'windows-1253',
  1254: 'windows-1254',
  1255: 'windows-1255',
  1256: 'windows-1256',
  1257: 'windows-1257',
  1258: 'windows-1258',
  437: 'windows-1252',
  850: 'windows-1252',
  852: 'windows-1250',
  855: 'windows-1251',
  857: 'windows-1254',
};
const FALLBACK_LEGACY_ENCODING = 'gb18030';

export function encodingForCodePage(codePage) {
  return CODE_PAGE_ENCODINGS[Number(codePage)] || FALLBACK_LEGACY_ENCODING;
}

let consoleEncodingCache;

/**
 * Encoding that cmd.exe and other console programs use for their own messages on this machine
 * (GBK on Chinese Windows). Asked from chcp once; the code page number is ASCII in every locale.
 */
export function windowsConsoleEncoding() {
  if (consoleEncodingCache !== undefined) return consoleEncodingCache;
  consoleEncodingCache = FALLBACK_LEGACY_ENCODING;
  if (IS_WIN) {
    try {
      const chcp = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'chcp.com');
      const res = spawnSync(chcp, [], { encoding: 'latin1', windowsHide: true, timeout: 5000 });
      const match = /(\d{3,5})\D*$/.exec(res.stdout || '');
      if (match) consoleEncodingCache = encodingForCodePage(match[1]);
    } catch {}
  }
  return consoleEncodingCache;
}

/** Decode bytes as UTF-8 when they are valid UTF-8, otherwise as the legacy console encoding. */
export function decodeBytes(buf, legacyEncoding) {
  if (!buf || !buf.length) return '';
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {}
  for (const enc of [legacyEncoding || windowsConsoleEncoding(), FALLBACK_LEGACY_ENCODING]) {
    try {
      return new TextDecoder(enc).decode(buf);
    } catch {} // label unknown to this Node build
  }
  return Buffer.from(buf).toString('utf8');
}

/**
 * Decode process output line by line. One stream can mix UTF-8 lines written by the CLI with
 * console-code-page lines written by cmd.exe, so every line picks its own encoding.
 */
export function decodeOutput(buf, legacyEncoding) {
  if (!buf || !buf.length) return '';
  const lines = [];
  let start = 0;
  while (start <= buf.length) {
    let end = buf.indexOf(0x0a, start);
    if (end === -1) end = buf.length;
    lines.push(decodeBytes(buf.subarray(start, end), legacyEncoding));
    start = end + 1;
  }
  return lines.join('\n');
}

/** Splits a byte stream into decoded lines; multi-byte characters never break across chunks. */
export class LineDecoder {
  constructor(onLine, legacyEncoding) {
    this.onLine = onLine;
    this.legacyEncoding = legacyEncoding;
    this.pending = Buffer.alloc(0);
  }

  push(chunk) {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    let nl;
    while ((nl = this.pending.indexOf(0x0a)) !== -1) {
      const line = this.pending.subarray(0, nl);
      this.pending = this.pending.subarray(nl + 1);
      this.onLine(decodeBytes(line, this.legacyEncoding).replace(/\r$/, ''));
    }
  }

  flush() {
    if (!this.pending.length) return;
    const rest = this.pending;
    this.pending = Buffer.alloc(0);
    this.onLine(decodeBytes(rest, this.legacyEncoding).replace(/\r$/, ''));
  }
}

/** Keeps the last `limit` bytes of a stream, cut at a line start, and decodes them on demand. */
export class TailBuffer {
  constructor(limit = 16384, legacyEncoding) {
    this.limit = limit;
    this.legacyEncoding = legacyEncoding;
    this.buf = Buffer.alloc(0);
    this.trimmed = false;
  }

  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    if (this.buf.length > this.limit) {
      this.buf = this.buf.subarray(this.buf.length - this.limit);
      this.trimmed = true;
    }
  }

  text() {
    let buf = this.buf;
    if (this.trimmed) {
      const nl = buf.indexOf(0x0a);
      if (nl !== -1 && nl < buf.length - 1) buf = buf.subarray(nl + 1);
    }
    return decodeOutput(buf, this.legacyEncoding);
  }
}

// ---------- Locating CLIs ----------

/** Case-insensitive environment lookup, so plain objects behave like process.env on Windows. */
export function envGet(env, name) {
  if (!env) return undefined;
  if (env[name] !== undefined) return env[name];
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) return env[key];
  }
  return undefined;
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {}
  try {
    // App execution aliases refuse stat() but are still launchable files
    return !fs.lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readTextFile(file) {
  return decodeBytes(fs.readFileSync(file)).replace(/^\uFEFF/, '');
}

const SHIM_DIR_TOKEN = /^(?:%~dp0|%dp0%|\$\{basedir\}|\$basedir|\$PSScriptRoot)[\\/]*/i;
const SHIM_TARGET_EXT = /\.(exe|com|js|mjs|cjs|cmd|bat)$/i;

/**
 * Absolute paths of the programs and scripts a launcher shim refers to. Understands the shims
 * written by npm, pnpm, yarn and scoop: `%dp0%\…`, `%~dp0\…`, `$basedir/…` (sh and PowerShell
 * shims), `%VAR%\…` and plain absolute paths, quoted or not.
 */
export function shimTargets(text, shimDir, env = process.env) {
  const out = [];
  const re = /"([^"\r\n]+)"|'([^'\r\n]+)'|((?:%~dp0|%dp0%|\$\{basedir\}|\$basedir|\$PSScriptRoot|[A-Za-z]:[\\/])[^\s"'&|<>()]+)/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    let p = (match[1] || match[2] || match[3] || '').trim();
    if (!SHIM_TARGET_EXT.test(p)) continue;
    p = p.replace(/^[A-Za-z_]\w*=/, ''); // SET "name=path"
    p = p.replace(SHIM_DIR_TOKEN, () => shimDir + path.sep);
    p = p.replace(/%([^%\\/:]+)%/g, (whole, name) => envGet(env, name) ?? whole);
    if (p.includes('%') || p.startsWith('$') || !path.isAbsolute(p)) continue;
    p = path.normalize(p);
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

function nodeFor(shimDir) {
  const local = path.join(shimDir, IS_WIN ? 'node.exe' : 'node');
  return isFile(local) ? local : process.execPath;
}

function samePath(a, b) {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

/**
 * Follow a launcher shim (.cmd, .bat, .ps1 or the extensionless sh shim) to the real program:
 * a native .exe, or a .js entry point run with node. Spawning that directly avoids cmd.exe,
 * which re-parses arguments and reports its errors in the console code page.
 */
export function resolveShim(shimPath, { env = process.env, depth = 0 } = {}) {
  let text;
  try {
    text = readTextFile(shimPath);
  } catch {
    return null;
  }
  const dir = path.dirname(shimPath);
  const targets = shimTargets(text, dir, env).filter(
    (p) => !/^node(\.exe)?$/i.test(path.basename(p)) && !samePath(p, shimPath) && isFile(p),
  );

  const exe = targets.find((p) => /\.(exe|com)$/i.test(p));
  if (exe) return { cmd: exe, prefixArgs: [] };

  const js = targets.find((p) => /\.(js|mjs|cjs)$/i.test(p));
  if (js) return { cmd: nodeFor(dir), prefixArgs: [js] };

  if (depth < 3) {
    for (const next of targets.filter((p) => /\.(cmd|bat)$/i.test(p))) {
      const resolved = resolveShim(next, { env, depth: depth + 1 });
      if (resolved) return resolved;
    }
  }
  return null;
}

// Entry points inside a global node_modules folder next to the shim
const PACKAGE_ENTRIES = {
  claude: [
    ['node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'],
    ['node_modules', '@anthropic-ai', 'claude-code', 'cli.js'],
  ],
  codex: [['node_modules', '@openai', 'codex', 'bin', 'codex.js']],
  agy: [],
};

function resolvePackageEntry(backend, shimDir) {
  for (const parts of PACKAGE_ENTRIES[backend] || []) {
    const full = path.join(shimDir, ...parts);
    if (!isFile(full)) continue;
    return /\.exe$/i.test(full) ? { cmd: full, prefixArgs: [] } : { cmd: nodeFor(shimDir), prefixArgs: [full] };
  }
  return null;
}

function expandEnvRefs(value, env) {
  return String(value).replace(/%([^%\\/:;]+)%/g, (whole, name) => envGet(env, name) ?? whole);
}

/** Directories to look in: PATH first, then the usual install locations of each package manager. */
export function searchDirs({ env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  const win = platform === 'win32';
  const dirs = [];
  const add = (...parts) => {
    if (parts.some((p) => !p)) return;
    const dir = path.join(...parts);
    if (!path.isAbsolute(dir)) return;
    const key = win ? dir.toLowerCase() : dir;
    if (!dirs.some((d) => (win ? d.toLowerCase() : d) === key)) dirs.push(dir);
  };

  for (const raw of String(envGet(env, 'PATH') || '').split(path.delimiter)) {
    const dir = expandEnvRefs(raw.trim().replace(/^"+|"+$/g, ''), env);
    if (dir && !dir.includes('%')) add(dir);
  }

  if (win) {
    const appData = envGet(env, 'APPDATA') || path.join(home, 'AppData', 'Roaming');
    const localAppData = envGet(env, 'LOCALAPPDATA') || path.join(home, 'AppData', 'Local');
    add(appData, 'npm');
    add(envGet(env, 'PNPM_HOME'));
    add(localAppData, 'pnpm');
    add(envGet(env, 'VOLTA_HOME'), 'bin');
    add(localAppData, 'Volta', 'bin');
    add(envGet(env, 'BUN_INSTALL'), 'bin');
    add(home, '.bun', 'bin');
    add(localAppData, 'Yarn', 'bin');
    add(envGet(env, 'SCOOP'), 'shims');
    add(home, 'scoop', 'shims');
    add(envGet(env, 'NVM_SYMLINK'));
    add(envGet(env, 'FNM_MULTISHELL_PATH'));
    add(envGet(env, 'ProgramFiles'), 'nodejs');
    add(home, '.local', 'bin');
    add(localAppData, 'agy', 'bin');
    add(localAppData, 'Microsoft', 'WinGet', 'Links');
    add(path.dirname(process.execPath));
    // Store aliases last: a package-manager install is the better match when both exist
    const isAlias = (d) => /\\Microsoft\\WindowsApps\\?$/i.test(d);
    return [...dirs.filter((d) => !isAlias(d)), ...dirs.filter(isAlias)];
  }

  // A GUI app on macOS or Linux starts without the shell profile, so the folders that
  // ~/.zshrc or ~/.bashrc would put on PATH are listed here
  add(home, '.local', 'bin');
  add(home, '.claude', 'local');
  add(home, '.npm-global', 'bin');
  add(home, '.bun', 'bin');
  add(envGet(env, 'VOLTA_HOME'), 'bin');
  add(home, '.volta', 'bin');
  add(home, '.yarn', 'bin');
  add(envGet(env, 'PNPM_HOME'));
  add(home, 'Library', 'pnpm');
  add(home, '.local', 'share', 'pnpm');
  add(home, '.asdf', 'shims');
  add(home, '.local', 'share', 'mise', 'shims');
  for (const dir of versionedNodeBinDirs({ env, home })) add(dir);
  add('/opt/homebrew/bin');
  add('/usr/local/bin');
  add('/home/linuxbrew/.linuxbrew/bin');
  add('/opt/local/bin');
  add('/snap/bin');
  add('/usr/bin');
  add('/bin');
  add(path.dirname(process.execPath));
  return dirs;
}

function compareVersionNames(a, b) {
  const pa = a.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

/**
 * bin folders of the Node versions installed by nvm and fnm, newest first. Global npm packages
 * (and therefore the CLIs) live next to each version's node.
 */
export function versionedNodeBinDirs({ env = process.env, home = os.homedir() } = {}) {
  const roots = [
    [path.join(envGet(env, 'NVM_DIR') || path.join(home, '.nvm'), 'versions', 'node'), ['bin']],
    [envGet(env, 'FNM_DIR') && path.join(envGet(env, 'FNM_DIR'), 'node-versions'), ['installation', 'bin']],
    [path.join(home, '.local', 'share', 'fnm', 'node-versions'), ['installation', 'bin']],
    [path.join(home, 'Library', 'Application Support', 'fnm', 'node-versions'), ['installation', 'bin']],
  ];
  const out = [];
  for (const [root, tail] of roots) {
    if (!root) continue;
    let names;
    try {
      names = fs.readdirSync(root).filter((n) => /^v?\d+\./.test(n));
    } catch {
      continue;
    }
    for (const name of names.sort(compareVersionNames).reverse()) out.push(path.join(root, name, ...tail));
  }
  return out;
}

const WIN_EXTENSIONS = ['.exe', '.com', '.cmd', '.bat', '.ps1', ''];

function resolveWindowsFile(backend, file, env) {
  if (/\.(exe|com)$/i.test(file)) return { cmd: file, prefixArgs: [], source: file };
  const resolved = resolveShim(file, { env }) || resolvePackageEntry(backend, path.dirname(file));
  if (resolved) return { ...resolved, source: file };
  // A batch file we cannot see through still runs through cmd.exe
  if (/\.(cmd|bat)$/i.test(file)) return { cmd: file, prefixArgs: [], viaShell: true, source: file };
  return null;
}

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return isFile(file);
  } catch {
    return false;
  }
}

/**
 * Find how to launch a backend CLI. Returns { cmd, prefixArgs, viaShell?, source } or null.
 * The search reads the filesystem directly, so directory names in any script survive intact.
 */
export function resolveCli(backend, { env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  if (!Object.hasOwn(PACKAGE_ENTRIES, backend)) return null;
  const dirs = searchDirs({ env, home, platform });

  if (platform !== 'win32') {
    for (const dir of dirs) {
      const file = path.join(dir, backend);
      if (isExecutable(file)) return { cmd: file, prefixArgs: [], source: file };
    }
    return null;
  }

  const files = [];
  if (backend === 'claude') {
    const appData = envGet(env, 'APPDATA') || path.join(home, 'AppData', 'Roaming');
    files.push(
      path.join(appData, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
      path.join(home, '.local', 'bin', 'claude.exe'),
    );
  } else if (backend === 'agy') {
    const localAppData = envGet(env, 'LOCALAPPDATA') || path.join(home, 'AppData', 'Local');
    files.push(path.join(localAppData, 'agy', 'bin', 'agy.exe'));
  }
  for (const dir of dirs) {
    for (const ext of WIN_EXTENSIONS) files.push(path.join(dir, backend + ext));
  }

  let viaShell = null;
  for (const file of files) {
    if (!isFile(file)) continue;
    const resolved = resolveWindowsFile(backend, file, env);
    if (!resolved) continue;
    if (!resolved.viaShell) return resolved;
    viaShell = viaShell || resolved;
  }
  return viaShell;
}

// ---------- Running a batch file through cmd.exe ----------

/** Quote one argument for a cmd.exe command line whose target parses arguments the MSVCRT way. */
export function quoteForCmd(arg) {
  const flat = String(arg).replace(/\s*[\r\n]+\s*/g, ' ');
  const quoted = `"${flat.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, '$1$1')}"`;
  // cmd.exe expands %NAME% even inside quotes. A percent sign written outside the quotes and
  // escaped with a caret stays literal, and the target still sees one joined argument.
  return quoted.replace(/(\\*)%/g, '$1$1"^%"');
}

/** spawn() parameters that run a .cmd/.bat file with arguments, keeping every path quoted. */
export function shellSpawnSpec(batchFile, args, env = process.env) {
  const comspec = envGet(env, 'ComSpec') || path.join(envGet(env, 'SystemRoot') || 'C:\\Windows', 'System32', 'cmd.exe');
  const line = [`"${batchFile}"`, ...args.map(quoteForCmd)].join(' ');
  return {
    file: comspec,
    args: ['/d', '/s', '/c', `"${line}"`],
    options: { windowsVerbatimArguments: true },
  };
}

/**
 * Whether a command line is short enough for the OS to start. Windows allows 32,767 characters
 * for the whole line (8,191 through cmd.exe); Linux allows 128 KiB for a single argument.
 * `reserve` leaves room for arguments that are added later.
 */
export function argvPromptFits(commandLine, { platform = process.platform, viaShell = false, reserve = 0 } = {}) {
  const parts = commandLine.map(String);
  if (platform === 'win32') {
    if (viaShell) {
      const line = [`"${parts[0]}"`, ...parts.slice(1).map(quoteForCmd)].join(' ');
      return line.length + reserve <= 8000;
    }
    // CreateProcess quoting: two quotes around each argument, a backslash before each quote,
    // and backslashes doubled where they precede a quote
    const length = parts.reduce((n, p) => n + p.length + 3 + (p.match(/["\\]/g) || []).length, 0);
    return length + reserve <= 32000;
  }
  const sizes = parts.map((p) => Buffer.byteLength(p, 'utf8') + 1);
  return Math.max(...sizes) <= 120000 && sizes.reduce((a, b) => a + b, 0) + reserve <= 200000;
}

/** Copy of env with `dirs` added at the end of PATH, skipping the ones already there. */
export function withPathAppended(env, dirs, platform = process.platform) {
  const out = { ...env };
  const key = Object.keys(out).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const fold = (p) => (platform === 'win32' ? p.toLowerCase() : p);
  const parts = String(out[key] || '').split(path.delimiter).filter(Boolean);
  const seen = new Set(parts.map(fold));
  for (const dir of dirs) {
    if (!dir || seen.has(fold(dir))) continue;
    seen.add(fold(dir));
    parts.push(dir);
  }
  out[key] = parts.join(path.delimiter);
  return out;
}

/** Copy of env with `dir` at the front of PATH, reusing whichever spelling of the key exists. */
export function withPathPrepended(env, dir) {
  const out = { ...env };
  const key = Object.keys(out).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const current = out[key] || '';
  const parts = current.split(path.delimiter).map((p) => p.toLowerCase());
  if (!parts.includes(dir.toLowerCase())) out[key] = current ? `${dir}${path.delimiter}${current}` : dir;
  return out;
}
