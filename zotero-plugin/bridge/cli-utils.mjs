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

// ---------- Note-recommendation prompt & resilient JSON parser ----------

/** Keep only valid user/assistant turns with non-empty text. */
export function sanitizeRecommendMessages(messages) {
  if (!Array.isArray(messages)) return [];
  const out = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    if (m.error || m.failed || m.live) continue;
    const content = typeof m.content === 'string' ? m.content.trim() : '';
    if (!content) continue;
    out.push({ role: m.role, content });
  }
  return out;
}

/**
 * Build a stateless, tool-free prompt asking the CLI to distill a paper discussion into
 * 3-6 high-signal, checkable note cards. Stays strictly grounded in the provided transcript
 * and trims gracefully to stay inside `maxTotalChars` (essential for agy's argv limit).
 */
export function buildRecommendPrompt({
  title = '',
  authors = '',
  year = '',
  messages = [],
  maxMessages = 20,
  maxTotalChars = 32000,
} = {}) {
  const clean = sanitizeRecommendMessages(messages);
  const recent = maxMessages > 0 ? clean.slice(-maxMessages) : clean;
  const totalRaw = recent.reduce((sum, m) => sum + m.content.length, 0);
  const perMsgCap =
    totalRaw > maxTotalChars && recent.length > 0
      ? Math.max(240, Math.floor(maxTotalChars / recent.length))
      : Infinity;

  let remaining = maxTotalChars;
  const transcriptLines = [];
  for (const m of recent) {
    if (remaining <= 0) break;
    const who = m.role === 'user' ? '读者' : '作者视角回复';
    const limit = Math.min(perMsgCap, remaining);
    let body = m.content;
    if (body.length > limit) {
      const cut = Math.max(40, limit - 12);
      body = `${body.slice(0, cut).trimEnd()}…（已截断）`;
    }
    remaining -= body.length;
    transcriptLines.push(`【${who}】\n${body}`);
  }

  const meta = [];
  if (title) meta.push(`论文标题：${title}`);
  if (authors) meta.push(`作者：${authors}`);
  if (year) meta.push(`年份：${year}`);

  const assistantCount = recent.filter((m) => m.role === 'assistant').length;
  const countHint = assistantCount <= 1 ? '2 到 4 条' : '3 到 6 条';

  return [
    '你正在帮科研读者整理 Zotero 文献笔记。请严格且仅依据下方「对话记录」，提炼出最值得存入这篇论文 Zotero 笔记的精华卡片。',
    '',
    '硬性要求：',
    '1. 无需调用任何工具、无需读取任何本地文件或运行命令，只根据下方对话记录直接输出。',
    '2. 绝对不要编造对话里没出现的数据、结论或页码；如果对话里有具体数字、章节/图表/页码出处或 `[按设计反推]` / `[分析视角]` 等标注，请在对应卡片里保留。',
    '3. 去掉寒暄、过渡句和重复铺垫，把多轮零散讨论合并浓缩为高密度、可复用的科研笔记条目。',
    `4. 提炼 ${countHint} 互不重复的卡片。推荐分类标签（按内容选用，可结合对话语言）：核心痛点、方法骨架、关键取舍、隐蔽硬伤、可迁移习惯、追问收获。`,
    '5. 与对话主要语言保持一致（中文对话输出中文卡片，英文对话输出英文卡片）。',
    '6. 只输出一个合法 JSON 对象，不要输出 JSON 之外的解释文字，格式严格如下：',
    '```json',
    '{',
    '  "items": [',
    '    {',
    '      "category": "关键取舍",',
    '      "title": "8-24字的信息密集标题",',
    '      "reason": "一句话说明为什么值得存入笔记（10-32字）",',
    '      "markdown": "精炼的 Markdown 正文（2-6行或要点列表，保留关键数据与出处）"',
    '    }',
    '  ]',
    '}',
    '```',
    ...(meta.length ? ['', '论文信息：', ...meta] : []),
    '',
    '=== 对话记录 ===',
    transcriptLines.join('\n\n'),
  ].join('\n');
}

/** Find balanced JSON object or array slices in arbitrary text, respecting quoted strings. */
function extractBalancedJsonCandidates(text) {
  const out = [];
  let steps = 0;
  const MAX_STEPS = 200000;
  for (let i = 0; i < text.length && out.length < 30 && steps < MAX_STEPS; i++) {
    const open = text[i];
    if (open !== '{' && open !== '[') continue;
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = i; j < text.length && steps < MAX_STEPS; j++) {
      steps++;
      const ch = text[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') {
        inStr = true;
      } else if (ch === open) {
        depth++;
      } else if (ch === close) {
        depth--;
        if (depth === 0) {
          out.push(text.slice(i, j + 1));
          i = j;
          break;
        }
      }
    }
  }
  return out;
}

function normalizeRecommendItem(raw, idx) {
  if (!raw || typeof raw !== 'object') return null;
  const markdown = String(raw.markdown ?? raw.content ?? raw.body ?? raw.text ?? '').trim();
  if (!markdown) return null;
  const category = String(raw.category ?? raw.tag ?? raw.type ?? '核心要点')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 24) || '核心要点';
  let title = String(raw.title ?? raw.heading ?? raw.summary ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  if (!title) {
    const firstLine = markdown.split(/\r?\n/).find((l) => l.trim()) || '';
    title = firstLine.replace(/^[#>*\-\d.\s`]+/, '').trim() || `推荐要点 #${idx + 1}`;
  }
  title = title.slice(0, 80);
  const reason = String(raw.reason ?? raw.why ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 140);
  return { id: `rec-${idx + 1}`, category, title, reason, markdown };
}

function extractItemsFromParsed(parsed) {
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.items)
      ? parsed.items
      : Array.isArray(parsed?.notes)
        ? parsed.notes
        : Array.isArray(parsed?.recommendations)
          ? parsed.recommendations
          : null;
  if (!list) return null;
  const items = [];
  for (const raw of list) {
    const item = normalizeRecommendItem(raw, items.length);
    if (item) items.push(item);
    if (items.length >= 8) break;
  }
  return items.length ? items : null;
}

/** Split heading-structured Markdown into fallback cards if a model ignores JSON formatting. */
function fallbackMarkdownCards(text) {
  const cleaned = text
    .replace(/^```(?:markdown|md)?\s*\r?\n/i, '')
    .replace(/\r?\n```\s*$/, '')
    .trim();
  if (!cleaned) return [];

  const lines = cleaned.split(/\r?\n/);
  const sections = [];
  let current = null;
  for (const line of lines) {
    const h = /^\s*#{2,3}\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      if (current) sections.push(current);
      current = { heading: h[1].trim(), lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) sections.push(current);

  const items = [];
  for (const sec of sections) {
    const body = sec.lines.join('\n').trim();
    if (!body) continue;
    let category = '核心要点';
    let title = sec.heading;
    const tagMatch = /^[【\[]([^】\]]{1,20})[】\]]\s*(.+)$/.exec(title);
    if (tagMatch) {
      category = tagMatch[1].trim();
      title = tagMatch[2].trim();
    }
    const item = normalizeRecommendItem({ category, title, reason: '', markdown: body }, items.length);
    if (item) items.push(item);
    if (items.length >= 8) break;
  }

  if (items.length) return items;
  return [
    {
      id: 'rec-1',
      category: '精华提炼',
      title: '对话要点整理',
      reason: '从当前对话自动提炼的精华内容',
      markdown: cleaned,
    },
  ];
}

/**
 * Parse recommended note cards from a CLI response. Tries bare JSON, fenced JSON blocks,
 * balanced JSON extraction, and finally heading-based Markdown fallback so minor formatting
 * deviations never fail the user.
 */
export function parseRecommendedNotes(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) return { items: [], fallback: false };

  const candidates = [text];
  for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    if (m[1]?.trim()) candidates.push(m[1].trim());
  }
  for (const slice of extractBalancedJsonCandidates(text)) {
    candidates.push(slice);
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      const items = extractItemsFromParsed(parsed);
      if (items) return { items, fallback: false };
    } catch {}
  }

  const fallbackItems = fallbackMarkdownCards(text);
  return { items: fallbackItems, fallback: fallbackItems.length > 0 };
}

// ---------- Backend CLI auth helpers ----------

/** Strip ANSI CSI/OSC escape sequences so CLI login output stays readable in Zotero. */
export function stripAnsi(text) {
  return String(text ?? '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
}

/** Subcommand args for status / logout / login of each supported CLI, or null if unsupported. */
export function authCommandSpec(backend, action) {
  if (backend === 'claude') {
    if (action === 'status') return ['auth', 'status'];
    if (action === 'logout') return ['auth', 'logout'];
    if (action === 'login') return ['auth', 'login'];
  } else if (backend === 'codex') {
    if (action === 'status') return ['login', 'status'];
    if (action === 'logout') return ['logout'];
    if (action === 'login') return ['login'];
  } else if (backend === 'agy') {
    if (action === 'logout') return ['logout'];
    if (action === 'login') return ['login'];
  }
  return null;
}

/**
 * Parse safe, non-secret login status fields from CLI output.
 * Never returns tokens, cookies, or raw credential payloads.
 */
export function parseAuthStatus(backend, stdout, stderr = '', exitCode = 0) {
  const out = stripAnsi(stdout).trim();
  const err = stripAnsi(stderr).trim();
  const combined = [out, err].filter(Boolean).join('\n').trim();

  if (backend === 'claude') {
    const candidates = [out, ...extractBalancedJsonCandidates(out)];
    for (const candidate of candidates) {
      if (!candidate) continue;
      try {
        const obj = JSON.parse(candidate);
        if (obj && typeof obj === 'object' && !Array.isArray(obj) && 'loggedIn' in obj) {
          const loggedIn = Boolean(obj.loggedIn);
          const email = typeof obj.email === 'string' ? obj.email.trim().slice(0, 120) : '';
          const planRaw =
            (typeof obj.subscriptionType === 'string' && obj.subscriptionType.trim()) ||
            (typeof obj.authMethod === 'string' && obj.authMethod.trim()) ||
            '';
          const plan = planRaw.slice(0, 40);
          const detail = loggedIn
            ? email
              ? `${email}${plan ? ` (${plan})` : ''}`
              : plan
                ? `已登录 (${plan})`
                : '已登录'
            : '未登录';
          return { loggedIn, email, plan, detail };
        }
      } catch {}
    }
    if (/not\s+logged\s+in|logged\s+out/i.test(combined)) {
      return { loggedIn: false, email: '', plan: '', detail: '未登录' };
    }
    const first = combined.split(/\r?\n/).find((l) => l.trim()) || '';
    return {
      loggedIn: null,
      email: '',
      plan: '',
      detail: first.slice(0, 120) || (exitCode === 0 ? '状态未知' : `查询失败（退出码 ${exitCode}）`),
    };
  }

  if (backend === 'codex') {
    const first = combined.split(/\r?\n/).find((l) => l.trim()) || '';
    if (/not\s+logged\s+in|unauthenticated|no\s+credentials/i.test(combined)) {
      return { loggedIn: false, email: '', plan: '', detail: '未登录' };
    }
    if (exitCode === 0 && /logged\s+in/i.test(combined)) {
      return { loggedIn: true, email: '', plan: '', detail: first.slice(0, 120) || '已登录' };
    }
    return {
      loggedIn: null,
      email: '',
      plan: '',
      detail: first.slice(0, 120) || (exitCode === 0 ? '状态未知' : `查询失败（退出码 ${exitCode}）`),
    };
  }

  return { loggedIn: null, email: '', plan: '', detail: '不支持单独查询账号状态，可直接点击切换/重登' };
}

/** Extract a non-local https:// OAuth authorization URL printed by a CLI during login. */
export function extractAuthUrl(text) {
  const clean = stripAnsi(text);
  for (const m of clean.matchAll(/https:\/\/[^\s"'<>)\]]+/gi)) {
    const url = m[0].replace(/[.,;!?]+$/, '');
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      if (host === 'localhost' || host === '127.0.0.1' || host === '::1') continue;
      return parsed.href;
    } catch {}
  }
  return null;
}

// ---------- Model validation & discovery helpers ----------

const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,119}$/;

/**
 * Validate a CLI model identifier. Empty/absent returns '' (use CLI default); any non-empty value
 * starting with '-' or containing whitespace/metacharacters returns null so it can never inject flags.
 */
export function validateModelName(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return '';
  return MODEL_NAME_RE.test(trimmed) ? trimmed : null;
}

/** Parse tab-separated `id\tDisplay Name` lines from `agy models`. */
export function parseAgyModelsOutput(stdout) {
  const out = [];
  const seen = new Set();
  for (const rawLine of stripAnsi(stdout).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line)) continue;
    const parts = line.includes('\t') ? line.split('\t') : line.split(/\s{2,}/);
    const id = validateModelName(parts[0] || '');
    if (!id || seen.has(id)) continue;
    const label = (parts[1] || '').trim() || id;
    seen.add(id);
    out.push({ id, label });
  }
  return out;
}

/** Parse visible models from Codex's local models_cache.json. */
export function parseCodexModelsCache(text) {
  try {
    const parsed = JSON.parse(String(text ?? '').replace(/^\uFEFF/, ''));
    const list = Array.isArray(parsed?.models) ? parsed.models : [];
    const visible = list.filter((m) => m && m.visibility !== 'hide');
    const source = visible.length ? visible : list;
    const out = [];
    const seen = new Set();
    for (const m of source) {
      const id = validateModelName(m?.slug || m?.id || '');
      if (!id || seen.has(id)) continue;
      const label = String(m?.display_name || m?.name || id).trim().slice(0, 80) || id;
      seen.add(id);
      out.push({ id, label });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Build Claude Code's selectable model list: stable built-in aliases plus any model IDs
 * configured in the user's own ~/.claude/settings.json (never hardcoding private model names).
 */
export function buildClaudeModelList(settingsText = '') {
  const out = [
    { id: 'opus', label: 'Opus（深度推理）' },
    { id: 'sonnet', label: 'Sonnet（均衡常用）' },
    { id: 'haiku', label: 'Haiku（快速轻量）' },
  ];
  const seen = new Set(out.map((m) => m.id.toLowerCase()));
  if (settingsText) {
    try {
      const parsed = JSON.parse(String(settingsText).replace(/^\uFEFF/, ''));
      const extras = [];
      if (typeof parsed?.model === 'string') extras.push(parsed.model);
      if (parsed?.modelSettings && typeof parsed.modelSettings === 'object' && !Array.isArray(parsed.modelSettings)) {
        extras.push(...Object.keys(parsed.modelSettings));
      }
      for (const raw of extras) {
        const id = validateModelName(raw);
        if (!id || seen.has(id.toLowerCase())) continue;
        seen.add(id.toLowerCase());
        out.unshift({ id, label: `${id}（已配置）` });
      }
    } catch {}
  }
  return out;
}
