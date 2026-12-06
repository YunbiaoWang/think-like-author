// Run with: node --test bridge/test/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  decodeBytes,
  decodeOutput,
  encodingForCodePage,
  LineDecoder,
  TailBuffer,
  shimTargets,
  resolveShim,
  resolveCli,
  searchDirs,
  quoteForCmd,
  shellSpawnSpec,
  withPathPrepended,
  withPathAppended,
  argvPromptFits,
  versionedNodeBinDirs,
} from '../cli-utils.mjs';

const IS_WIN = process.platform === 'win32';
const winOnly = { skip: !IS_WIN && 'Windows only' };

// "系统找不到指定的路径。" and "系统找不到指定的文件。" as cmd.exe writes them on Chinese Windows (CP936)
const GBK_PATH_NOT_FOUND = Buffer.from('cfb5cdb3d5d2b2bbb5bdd6b8b6a8b5c4c2b7beb6a1a3', 'hex');
const GBK_FILE_NOT_FOUND = Buffer.from('cfb5cdb3d5d2b2bbb5bdd6b8b6a8b5c4cec4bcfea1a3', 'hex');

const tmpRoots = [];
function tmpDir(name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tla-test-'));
  tmpRoots.push(root);
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function write(file, text, encoding = 'utf8') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, encoding);
  return file;
}
test.after(() => {
  for (const root of tmpRoots) fs.rmSync(root, { recursive: true, force: true });
});

// ---------- decoding ----------

test('GBK console messages decode to readable Chinese', () => {
  assert.equal(decodeBytes(GBK_PATH_NOT_FOUND, 'gb18030'), '系统找不到指定的路径。');
  assert.equal(decodeBytes(GBK_FILE_NOT_FOUND, 'gb18030'), '系统找不到指定的文件。');
  // The string in the bug report is these bytes read as UTF-8
  assert.match(GBK_PATH_NOT_FOUND.toString('utf8'), /^ϵͳ\uFFFD/);
  for (const buf of [GBK_PATH_NOT_FOUND, GBK_FILE_NOT_FOUND]) {
    assert.ok(!decodeBytes(buf, 'gb18030').includes('\uFFFD'));
  }
});

test('GBK still decodes when the console code page is unknown or reported as UTF-8', () => {
  assert.equal(encodingForCodePage(936), 'gb18030');
  assert.equal(encodingForCodePage(65001), 'gb18030');
  assert.equal(encodingForCodePage(932), 'shift_jis');
  assert.equal(decodeBytes(GBK_PATH_NOT_FOUND, encodingForCodePage(65001)), '系统找不到指定的路径。');
  assert.equal(decodeBytes(GBK_PATH_NOT_FOUND, 'no-such-encoding'), '系统找不到指定的路径。');
});

test('valid UTF-8 is left alone', () => {
  const text = '读取 Bao 等 - 2026 - Can AI improve gender equality.pdf 失败 ✓';
  assert.equal(decodeBytes(Buffer.from(text, 'utf8'), 'gb18030'), text);
  assert.equal(decodeBytes(Buffer.alloc(0), 'gb18030'), '');
});

test('a stream mixing UTF-8 and GBK lines decodes line by line', () => {
  const buf = Buffer.concat([
    Buffer.from('codex 错误：无法启动\r\n', 'utf8'),
    GBK_PATH_NOT_FOUND,
    Buffer.from('\r\n', 'ascii'),
    GBK_FILE_NOT_FOUND,
  ]);
  assert.equal(decodeOutput(buf, 'gb18030'), 'codex 错误：无法启动\r\n系统找不到指定的路径。\r\n系统找不到指定的文件。');
});

test('LineDecoder keeps multi-byte characters whole across chunk boundaries', () => {
  const lines = [];
  const dec = new LineDecoder((l) => lines.push(l), 'gb18030');
  const utf8 = Buffer.from('{"text":"第一步：念头怎么冒出来的"}\r\n', 'utf8');
  const all = Buffer.concat([utf8, GBK_PATH_NOT_FOUND, Buffer.from('\r\n最后一行', 'utf8')]);
  for (let i = 0; i < all.length; i += 5) dec.push(all.subarray(i, i + 5));
  dec.flush();
  assert.deepEqual(lines, ['{"text":"第一步：念头怎么冒出来的"}', '系统找不到指定的路径。', '最后一行']);
});

test('TailBuffer keeps the end of long output and never starts mid-character', () => {
  const tail = new TailBuffer(64, 'gb18030');
  for (let i = 0; i < 50; i++) tail.push(Buffer.from(`第 ${i} 行日志\n`, 'utf8'));
  tail.push(GBK_FILE_NOT_FOUND);
  const text = tail.text();
  assert.ok(text.endsWith('系统找不到指定的文件。'));
  assert.ok(!text.includes('\uFFFD'));
});

// ---------- shim parsing ----------

const NPM_CMD = (target) => `@ECHO off\r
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
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*\r
`;

const NPM_EXE_CMD = (target) => `@ECHO off\r
GOTO start\r
:find_dp0\r
SET dp0=%~dp0\r
EXIT /b\r
:start\r
SETLOCAL\r
CALL :find_dp0\r
"%dp0%\\${target}"   %*\r
`;

const PNPM_CMD = (target) => `@SETLOCAL\r
@IF NOT DEFINED NODE_PATH (\r
  @SET "NODE_PATH=C:\\somewhere\\global\\5\\.pnpm\\node_modules"\r
) ELSE (\r
  @SET "NODE_PATH=C:\\somewhere\\global\\5\\.pnpm\\node_modules;%NODE_PATH%"\r
)\r
@IF EXIST "%~dp0\\node.exe" (\r
  "%~dp0\\node.exe"  "%~dp0\\${target}" %*\r
) ELSE (\r
  @SET PATHEXT=%PATHEXT:;.JS;=;%\r
  node  "%~dp0\\${target}" %*\r
)\r
`;

const NPM_PS1 = (target) => `#!/usr/bin/env pwsh
$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent

$exe=""
if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {
  $exe=".exe"
}
if (Test-Path "$basedir/node$exe") {
  & "$basedir/node$exe"  "$basedir/${target}" $args
} else {
  & "node$exe"  "$basedir/${target}" $args
}
exit $LASTEXITCODE
`;

const NPM_SH = (target) => `#!/bin/sh
basedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")
if [ -x "$basedir/node" ]; then
  exec "$basedir/node"  "$basedir/${target}" "$@"
else
  exec node  "$basedir/${target}" "$@"
fi
`;

const CODEX_JS = 'node_modules\\@openai\\codex\\bin\\codex.js';
const CODEX_JS_POSIX = 'node_modules/@openai/codex/bin/codex.js';
const CLAUDE_EXE = 'node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';

test('shimTargets reads every launcher dialect', winOnly, () => {
  const dir = 'C:\\Users\\张三\\App Data\\npm';
  const want = path.join(dir, CODEX_JS);
  assert.ok(shimTargets(NPM_CMD(CODEX_JS), dir, {}).includes(want));
  assert.ok(shimTargets(PNPM_CMD(CODEX_JS), dir, {}).includes(want));
  assert.ok(shimTargets(NPM_PS1(CODEX_JS_POSIX), dir, {}).includes(want));
  assert.ok(shimTargets(NPM_SH(CODEX_JS_POSIX), dir, {}).includes(want));
  assert.deepEqual(shimTargets(NPM_EXE_CMD(CLAUDE_EXE), dir, {}), [path.join(dir, CLAUDE_EXE)]);
  // no backslash after the directory token, unquoted, and %VAR% references
  assert.deepEqual(shimTargets('@%~dp0bin\\codex.exe %*', dir, {}), [path.join(dir, 'bin', 'codex.exe')]);
  assert.deepEqual(
    shimTargets('@"%LOCALAPPDATA%\\Programs\\codex\\codex.exe" %*', dir, { LocalAppData: 'D:\\本地 数据' }),
    ['D:\\本地 数据\\Programs\\codex\\codex.exe'],
  );
  assert.deepEqual(shimTargets('@"%UNDEFINED_VAR%\\codex.exe" %*', dir, {}), []);
});

test('npm .cmd shim in a folder with spaces and Chinese resolves to node + codex.js', winOnly, () => {
  const dir = tmpDir('张三 的 npm');
  const js = write(path.join(dir, CODEX_JS), '');
  const shim = write(path.join(dir, 'codex.cmd'), NPM_CMD(CODEX_JS));
  assert.deepEqual(resolveShim(shim), { cmd: process.execPath, prefixArgs: [js] });
});

test('a node.exe next to the shim is the one used', winOnly, () => {
  const dir = tmpDir('nvm 符号链接');
  const js = write(path.join(dir, CODEX_JS), '');
  const node = write(path.join(dir, 'node.exe'), '');
  const shim = write(path.join(dir, 'codex.cmd'), NPM_CMD(CODEX_JS));
  assert.deepEqual(resolveShim(shim), { cmd: node, prefixArgs: [js] });
});

test('npm .cmd shim for a native binary resolves to the .exe', winOnly, () => {
  const dir = tmpDir('npm global');
  const exe = write(path.join(dir, CLAUDE_EXE), '');
  const shim = write(path.join(dir, 'claude.cmd'), NPM_EXE_CMD(CLAUDE_EXE));
  assert.deepEqual(resolveShim(shim), { cmd: exe, prefixArgs: [] });
});

test('pnpm %~dp0 shim resolves', winOnly, () => {
  const dir = tmpDir('pnpm 全局');
  const rel = 'global\\5\\node_modules\\@openai\\codex\\bin\\codex.js';
  const js = write(path.join(dir, rel), '');
  const shim = write(path.join(dir, 'codex.cmd'), PNPM_CMD(rel));
  assert.deepEqual(resolveShim(shim), { cmd: process.execPath, prefixArgs: [js] });
});

test('yarn-style shim that calls another .cmd is followed', winOnly, () => {
  const dir = tmpDir('Yarn bin');
  const inner = path.join(dir, '..', 'Data', 'global', 'node_modules', '.bin');
  const js = write(path.join(inner, '..', '@openai', 'codex', 'bin', 'codex.js'), '');
  write(path.join(inner, 'codex.cmd'), NPM_CMD('..\\@openai\\codex\\bin\\codex.js'));
  const shim = write(path.join(dir, 'codex.cmd'), '@"%~dp0\\..\\Data\\global\\node_modules\\.bin\\codex.cmd"   %*\r\n');
  assert.deepEqual(resolveShim(shim), { cmd: process.execPath, prefixArgs: [path.normalize(js)] });
});

test('scoop-style shim with an absolute Chinese path saved in GBK resolves', winOnly, () => {
  const dir = tmpDir('scoop shims');
  const exe = write(path.join(tmpDir('应用 程序'), 'codex.exe'), '');
  const gbk = Buffer.concat([
    Buffer.from('@rem scoop shim\r\n@"', 'ascii'),
    // the path bytes as a GBK editor would save them
    encodeGbk(exe),
    Buffer.from('" %*\r\n', 'ascii'),
  ]);
  const shim = path.join(dir, 'codex.cmd');
  fs.writeFileSync(shim, gbk);
  assert.deepEqual(resolveShim(shim), { cmd: exe, prefixArgs: [] });
});

test('.ps1 and extensionless sh shims resolve', winOnly, () => {
  const dir = tmpDir('只有 ps1');
  const js = write(path.join(dir, CODEX_JS), '');
  const ps1 = write(path.join(dir, 'codex.ps1'), NPM_PS1(CODEX_JS_POSIX));
  const sh = write(path.join(dir, 'codex'), NPM_SH(CODEX_JS_POSIX));
  assert.deepEqual(resolveShim(ps1), { cmd: process.execPath, prefixArgs: [js] });
  assert.deepEqual(resolveShim(sh), { cmd: process.execPath, prefixArgs: [js] });
});

test('a shim whose target is missing does not resolve', winOnly, () => {
  const dir = tmpDir('broken');
  const shim = write(path.join(dir, 'codex.cmd'), NPM_CMD(CODEX_JS));
  assert.equal(resolveShim(shim), null);
});

// ---------- resolveCli ----------

function fakeEnv(pathDirs, home) {
  return {
    Path: pathDirs.join(';'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    ProgramFiles: path.join(home, 'Program Files'),
    SystemRoot: process.env.SystemRoot,
    ComSpec: process.env.ComSpec,
  };
}

test('resolveCli finds a codex shim on PATH in a Chinese user folder', winOnly, () => {
  const home = tmpDir('Users\\张三');
  const dir = path.join(home, 'AppData', 'Roaming', 'npm');
  const js = write(path.join(dir, CODEX_JS), '');
  const shim = write(path.join(dir, 'codex.cmd'), NPM_CMD(CODEX_JS));
  const hit = resolveCli('codex', { env: fakeEnv([`"${dir}"`, 'relative\\dir', ''], home), home });
  assert.deepEqual(hit, { cmd: process.execPath, prefixArgs: [js], source: shim });
});

test('resolveCli finds installs that are not on PATH', winOnly, () => {
  const home = tmpDir('Users\\李 四');
  const env = fakeEnv([], home);
  // npm global folder, absent from the PATH that Zotero inherited
  const npmDir = path.join(env.APPDATA, 'npm');
  const js = write(path.join(npmDir, CODEX_JS), '');
  write(path.join(npmDir, 'codex.cmd'), NPM_CMD(CODEX_JS));
  assert.deepEqual(resolveCli('codex', { env, home }).prefixArgs, [js]);
  // native installers
  const claude = write(path.join(home, '.local', 'bin', 'claude.exe'), '');
  assert.equal(resolveCli('claude', { env, home }).cmd, claude);
  const agy = write(path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'), '');
  assert.equal(resolveCli('agy', { env, home }).cmd, agy);
});

test('resolveCli covers pnpm, volta, bun and scoop folders', winOnly, () => {
  for (const [label, parts, envExtra] of [
    ['pnpm', ['AppData', 'Local', 'pnpm'], {}],
    ['PNPM_HOME', ['custom pnpm 目录'], { PNPM_HOME: 'custom pnpm 目录' }],
    ['volta', ['AppData', 'Local', 'Volta', 'bin'], {}],
    ['bun', ['.bun', 'bin'], {}],
    ['scoop', ['scoop', 'shims'], {}],
    ['winget', ['AppData', 'Local', 'Microsoft', 'WinGet', 'Links'], {}],
  ]) {
    const home = tmpDir(`Users\\${label} 用户`);
    const env = fakeEnv([], home);
    for (const [k, v] of Object.entries(envExtra)) env[k] = path.join(home, v);
    const exe = write(path.join(home, ...parts, 'codex.exe'), '');
    assert.equal(resolveCli('codex', { env, home })?.cmd, exe, label);
  }
});

test('resolveCli falls back to the package entry, then to cmd.exe, and prefers direct launches', winOnly, () => {
  const home = tmpDir('Users\\王五');
  const custom = path.join(home, 'my tools 工具');
  const shim = write(path.join(custom, 'codex.cmd'), '@call some-wrapper %*\r\n');
  const env = fakeEnv([custom], home);
  // opaque batch file: launched through cmd.exe with its real path
  assert.deepEqual(resolveCli('codex', { env, home }), { cmd: shim, prefixArgs: [], viaShell: true, source: shim });
  // the package sits next to it: launched directly
  const js = write(path.join(custom, CODEX_JS), '');
  assert.deepEqual(resolveCli('codex', { env, home }), { cmd: process.execPath, prefixArgs: [js], source: shim });
  fs.rmSync(path.join(custom, 'node_modules'), { recursive: true });
  // a directly launchable install later in the search order wins over the opaque batch file
  const exe = write(path.join(home, 'scoop', 'shims', 'codex.exe'), '');
  assert.equal(resolveCli('codex', { env, home }).cmd, exe);
});

test('resolveCli returns null when nothing is installed and ignores unknown backends', winOnly, () => {
  const home = tmpDir('Users\\empty');
  const env = fakeEnv([], home);
  // node's own folder is searched too, so only assert when no real install lives there
  if (!fs.existsSync(path.join(path.dirname(process.execPath), 'codex.cmd'))) {
    assert.equal(resolveCli('codex', { env, home }), null);
  }
  assert.equal(resolveCli('constructor', { env, home }), null);
  assert.equal(resolveCli('../evil', { env, home }), null);
});

test('Store aliases are searched after package-manager folders', winOnly, () => {
  const home = tmpDir('Users\\alias');
  const apps = path.join(home, 'AppData', 'Local', 'Microsoft', 'WindowsApps');
  const dirs = searchDirs({ env: fakeEnv([apps, 'C:\\tools'], home), home });
  assert.equal(dirs[0], 'C:\\tools');
  assert.equal(dirs[dirs.length - 1], apps);
});

// ---------- cmd.exe fallback ----------

test('quoteForCmd', () => {
  assert.equal(quoteForCmd('C:\\Zotero 库\\storage\\AB CD'), '"C:\\Zotero 库\\storage\\AB CD"');
  assert.equal(quoteForCmd('C:\\'), '"C:\\\\"');
  assert.equal(quoteForCmd('say "hi"'), '"say ""hi"""');
  assert.equal(quoteForCmd('第一行\r\n  第二行'), '"第一行 第二行"');
});

test('quoteForCmd keeps percent signs out of the quoted part, where cmd.exe would expand them', () => {
  assert.equal(quoteForCmd('100% done'), '"100"^%" done"');
  assert.equal(quoteForCmd('%PATH%'), '""^%"PATH"^%""');
  // backslashes in front of the inserted quote are doubled, so they stay backslashes
  assert.equal(quoteForCmd('C:\\dir\\%TEMP%\\x'), '"C:\\dir\\\\"^%"TEMP"^%"\\x"');
});

test('withPathAppended adds only missing folders, after the existing ones', () => {
  const env = { PATH: ['/usr/bin', '/bin'].join(path.delimiter) };
  const out = withPathAppended(env, ['/opt/homebrew/bin', '/bin', '', '/opt/homebrew/bin'], 'linux');
  assert.equal(out.PATH, ['/usr/bin', '/bin', '/opt/homebrew/bin'].join(path.delimiter));
  assert.equal(env.PATH, ['/usr/bin', '/bin'].join(path.delimiter));
  assert.equal(withPathAppended({}, ['/a'], 'linux').PATH, '/a');
  assert.equal(withPathAppended({ Path: 'C:\\A' }, ['c:\\a', 'C:\\B'], 'win32').Path, ['C:\\A', 'C:\\B'].join(path.delimiter));
});

test('argvPromptFits follows the command-line limit of each platform', () => {
  const exe = 'C:\\Users\\张三\\AppData\\Local\\agy\\bin\\agy.exe';
  assert.equal(argvPromptFits([exe, '-p', '字'.repeat(20000)], { platform: 'win32' }), true);
  assert.equal(argvPromptFits([exe, '-p', '字'.repeat(33000)], { platform: 'win32' }), false);
  assert.equal(argvPromptFits([exe, '-p', '字'.repeat(31000)], { platform: 'win32', reserve: 2000 }), false);
  // every quote costs an extra backslash on the real command line
  assert.equal(argvPromptFits([exe, '-p', '"'.repeat(17000)], { platform: 'win32' }), false);
  assert.equal(argvPromptFits(['C:\\x\\agy.cmd', '-p', 'a'.repeat(7000)], { platform: 'win32', viaShell: true }), true);
  assert.equal(argvPromptFits(['C:\\x\\agy.cmd', '-p', 'a'.repeat(9000)], { platform: 'win32', viaShell: true }), false);
  assert.equal(argvPromptFits(['C:\\x\\agy.cmd', '-p', '%'.repeat(2500)], { platform: 'win32', viaShell: true }), false);
  // Linux counts bytes per argument: a Chinese character is three
  assert.equal(argvPromptFits(['/usr/bin/agy', '-p', '字'.repeat(39000)], { platform: 'linux' }), true);
  assert.equal(argvPromptFits(['/usr/bin/agy', '-p', '字'.repeat(41000)], { platform: 'linux' }), false);
  assert.equal(argvPromptFits(['/usr/bin/agy', '-p', 'a'.repeat(100000)], { platform: 'darwin' }), true);
});

test('real Windows: a command line that argvPromptFits accepts starts, one it refuses would not', winOnly, async () => {
  const script = write(path.join(tmpDir('argv'), 'len.js'), 'process.stdout.write(String(process.argv[3].length));');
  const run = (prompt) =>
    new Promise((resolve) => {
      try {
        const child = spawn(process.execPath, [script, '-p', prompt], { windowsHide: true });
        let out = '';
        child.stdout.on('data', (d) => (out += d));
        child.on('error', (err) => resolve(err.code));
        child.on('close', () => resolve(out));
      } catch (err) {
        resolve(err.code);
      }
    });
  // the longest prompt the check lets through, with characters that need escaping
  let prompt = '"\\'.repeat(3000);
  while (argvPromptFits([process.execPath, script, '-p', prompt + '字'.repeat(100)])) prompt += '字'.repeat(100);
  assert.ok(prompt.length > 20000);
  assert.equal(await run(prompt), String(prompt.length));
  assert.equal(await run('字'.repeat(40000)), 'ENAMETOOLONG');
  assert.equal(argvPromptFits([process.execPath, script, '-p', '字'.repeat(40000)]), false);
});

test('nvm and fnm version folders are searched, newest first', () => {
  const home = tmpDir('home 张三');
  for (const v of ['v18.20.4', 'v22.11.0', 'v9.11.2']) fs.mkdirSync(path.join(home, '.nvm', 'versions', 'node', v, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(home, '.local', 'share', 'fnm', 'node-versions', 'v20.10.0', 'installation', 'bin'), { recursive: true });
  write(path.join(home, '.nvm', 'versions', 'node', '.DS_Store'), '');
  const nvm = (v) => path.join(home, '.nvm', 'versions', 'node', v, 'bin');
  assert.deepEqual(versionedNodeBinDirs({ env: {}, home }), [
    nvm('v22.11.0'),
    nvm('v18.20.4'),
    nvm('v9.11.2'),
    path.join(home, '.local', 'share', 'fnm', 'node-versions', 'v20.10.0', 'installation', 'bin'),
  ]);
  assert.deepEqual(versionedNodeBinDirs({ env: { NVM_DIR: path.join(home, 'nowhere') }, home: path.join(home, 'nobody') }), []);

  // what a Dock-launched app has on PATH: the search still reaches the shell-profile folders
  const dirs = searchDirs({ env: { PATH: ['/usr/bin', '/bin'].join(path.delimiter) }, home, platform: 'darwin' });
  for (const expected of [
    nvm('v22.11.0'),
    path.join(home, '.local', 'bin'),
    path.join(home, '.claude', 'local'),
    path.join(home, '.volta', 'bin'),
    path.join(home, 'Library', 'pnpm'),
    path.join('/opt/homebrew/bin'),
    path.join('/usr/local/bin'),
  ]) {
    assert.ok(dirs.includes(expected), `missing ${expected}`);
  }
});

test('withPathPrepended reuses the existing key and does not duplicate', () => {
  const env = withPathPrepended({ Path: 'C:\\a', X: '1' }, 'C:\\node dir');
  assert.deepEqual(env, { Path: `C:\\node dir${path.delimiter}C:\\a`, X: '1' });
  assert.deepEqual(withPathPrepended(env, 'c:\\NODE DIR'), env);
  assert.deepEqual(withPathPrepended({}, 'C:\\n'), { PATH: 'C:\\n' });
});

test('a batch file in a Chinese folder with spaces runs through cmd.exe with intact arguments', winOnly, async () => {
  const dir = tmpDir('张三 的 工具');
  write(path.join(dir, 'echo-args.js'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
  const batch = write(path.join(dir, 'codex.cmd'), '@node "%~dp0echo-args.js" %*\r\n');
  const args = ['exec', '--cd', 'D:\\Zotero 文献库\\storage\\AB12', 'Bao 等 - 2026 - Can AI improve gender equality.pdf', 'a&b|c', '-'];
  const env = withPathPrepended(process.env, path.dirname(process.execPath));
  const spec = shellSpawnSpec(batch, args, env);
  const out = await new Promise((resolve, reject) => {
    const child = spawn(spec.file, spec.args, { ...spec.options, env, cwd: dir, windowsHide: true });
    const chunks = [];
    const errs = [];
    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => errs.push(c));
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve(Buffer.concat(chunks).toString('utf8')) : reject(new Error(decodeOutput(Buffer.concat(errs)))),
    );
  });
  assert.deepEqual(JSON.parse(out), args);
});

// Minimal GBK encoder for the test paths: looks each character up by decoding candidates
function encodeGbk(text) {
  const dec = new TextDecoder('gb18030');
  const table = new Map();
  for (let hi = 0x81; hi <= 0xfe; hi++) {
    for (let lo = 0x40; lo <= 0xfe; lo++) {
      if (lo === 0x7f) continue;
      const ch = dec.decode(Buffer.from([hi, lo]));
      if (ch.length === 1 && ch !== '\uFFFD') table.set(ch, [hi, lo]);
    }
  }
  const bytes = [];
  for (const ch of text) {
    if (ch.charCodeAt(0) < 0x80) bytes.push(ch.charCodeAt(0));
    else if (table.has(ch)) bytes.push(...table.get(ch));
    else throw new Error(`No GBK mapping for ${ch}`);
  }
  return Buffer.from(bytes);
}
