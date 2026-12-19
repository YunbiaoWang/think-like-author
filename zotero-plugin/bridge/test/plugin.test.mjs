// Run with: node --test bridge/test/*.test.mjs
// Loads addon/content/plugin.js outside Zotero (with stand-in globals) and checks the parts that
// need no Zotero window: the Markdown renderers, appending to a note, the chat height limits,
// the Markdown built from chosen messages, and the search for Node.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const PLUGIN_JS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'addon', 'content', 'plugin.js');

function loadPlugin() {
  const ctx = {
    Zotero: { debug() {}, logError() {} },
    Services: {},
    pluginID: 'think-like-author@test',
    pluginVersion: '0.0.0',
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    TextDecoder,
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(PLUGIN_JS, 'utf8'), ctx, { filename: 'plugin.js' });
  return ctx.Zotero.ThinkLikeAuthor;
}

const plugin = loadPlugin();
const noteHtml = (md) => plugin._markdownToNoteHtml(md).replace(/^<div data-schema-version="9">|<\/div>$/g, '');

// Just enough DOM for renderMarkdownToNode: records what gets created
function fakeDocument() {
  const node = (tag) => ({
    tag,
    children: [],
    attrs: {},
    dataset: {},
    className: '',
    set textContent(value) {
      this.children = [{ text: String(value) }];
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    setAttribute(name, value) {
      this.attrs[name] = String(value);
    },
    replaceChildren(...nodes) {
      this.children = nodes.flatMap((n) => (n.tag === '#fragment' ? n.children : [n]));
    },
  });
  return {
    createElementNS: (_ns, tag) => node(tag),
    createTextNode: (text) => ({ text }),
    createDocumentFragment: () => node('#fragment'),
    node,
  };
}

function renderToTree(md) {
  const doc = fakeDocument();
  const container = doc.node('div');
  plugin._renderMarkdownToNode(doc, container, md);
  return container;
}

function walk(node, visit) {
  visit(node);
  for (const child of node.children || []) walk(child, visit);
}

const outline = (node) =>
  node.text !== undefined ? JSON.stringify(node.text) : `${node.tag}${node.attrs.start ? `@${node.attrs.start}` : ''}(${node.children.map(outline).join(',')})`;

// ---------- Hostile content ----------

const HOSTILE = [
  '<script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '<iframe src="javascript:alert(1)"></iframe> <svg onload=alert(1)>',
  '[click](javascript:alert(1)) [data](data:text/html,<script>alert(1)</script>) [file](file:///etc/passwd)',
  '[x](https://example.com/"onmouseover="alert(1)) and [y](https://example.com/?a=<b>&c=\'d\')',
  '# <b onclick=alert(1)>heading</b>',
  '> <style>*{display:none}</style>',
  '- <a href="javascript:alert(1)">item</a>\n  - <script>nested()</script>',
  '| <script>a</script> | b |\n|---|---|\n| <img onerror=1> | `<code>` |',
  '```html\n<script>alert("in code")</script>\n```',
  '**<u>bold</u>** *<i>em</i>* `<kbd>code</kbd>`',
  'p < 0.05, n > 30, a << b, x <- y, R&D, 5 &lt; 6, &#x3C;script&#x3E;',
].join('\n\n');

test('note HTML contains only the tags the emitter writes, with every angle bracket escaped', () => {
  const html = plugin._markdownToNoteHtml(HOSTILE, '<script>title</script> & "quotes"');
  const allowed = new Set(['div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'strong', 'em', 'code', 'pre', 'a', 'blockquote', 'ul', 'ol', 'li', 'table', 'tbody', 'tr', 'th', 'td']);
  for (const [, name] of html.matchAll(/<\/?([a-zA-Z][\w-]*)/g)) assert.ok(allowed.has(name.toLowerCase()), `unexpected <${name}>`);
  // attributes: only href on <a> and start on <ol>, apart from the schema marker on the root
  const attrs = [...html.matchAll(/<[a-z0-9]+\s+([^>]*)>/g)].map((m) => m[1]);
  assert.deepEqual(attrs.filter((a) => !/^(data-schema-version="9"|href="https?:\/\/[^"]*"|start="\d+")$/.test(a)), []);
  assert.ok(!/href="(?!https?:\/\/)/.test(html));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('<h1>&lt;script&gt;title&lt;/script&gt; &amp; &quot;quotes&quot;</h1>'));
  assert.ok(html.includes('p &lt; 0.05, n &gt; 30, a &lt;&lt; b, x &lt;- y, R&amp;D, 5 &amp;lt; 6'));
});

test('the sidebar renderer builds text nodes only: no hostile element or attribute is created', () => {
  const tree = renderToTree(HOSTILE);
  const allowedTags = new Set(['div', 'p', 'br', 'hr', 'strong', 'em', 'code', 'pre', 'span', 'blockquote', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'details', 'summary']);
  const texts = [];
  walk(tree, (n) => {
    if (n.text !== undefined) return texts.push(n.text);
    assert.ok(allowedTags.has(n.tag), `unexpected <${n.tag}>`);
    for (const name of Object.keys(n.attrs)) assert.ok(['role', 'title', 'start'].includes(name), `unexpected attribute ${name}`);
    if (n.dataset.href !== undefined) assert.match(n.dataset.href, /^https?:\/\//);
  });
  const all = texts.join('\n');
  assert.ok(all.includes('<script>alert(1)</script>'));
  assert.ok(all.includes('<img src=x onerror=alert(1)>'));
  assert.ok(all.includes('[click](javascript:alert(1))'), 'non-http links stay plain text');
  assert.ok(all.includes('p < 0.05, n > 30'));
});

// ---------- Lists ----------

test('items separated by blank lines stay one list and keep their numbers', () => {
  assert.equal(noteHtml('1. First\n\n   more on first\n\n2. Second\n\n3. Third'), '<ol><li>First<br/>more on first</li><li>Second</li><li>Third</li></ol>');
  assert.equal(noteHtml('- a\n\n- b\n\n- c'), '<ul><li>a</li><li>b</li><li>c</li></ul>');
  assert.equal(outline(renderToTree('1. a\n\n2. b')), 'div(ol(li("a"),li("b")))');
});

test('a numbered list that resumes after a paragraph starts at its own number', () => {
  assert.equal(noteHtml('1. one\n2. two\n\nA paragraph.\n\n3. three\n4. four'), '<ol><li>one</li><li>two</li></ol>\n<p>A paragraph.</p>\n<ol start="3"><li>three</li><li>four</li></ol>');
  assert.equal(outline(renderToTree('3. three\n4. four')), 'div(ol@3(li("three"),li("four")))');
});

test('indented items become nested lists', () => {
  const md = '- top\n  - child 1\n  - child 2\n    1. deep\n- second\n\n1) paren\n2) paren2';
  assert.equal(noteHtml(md), '<ul><li>top<ul><li>child 1</li><li>child 2<ol><li>deep</li></ol></li></ul></li><li>second</li></ul>\n<ol><li>paren</li><li>paren2</li></ol>');
  assert.equal(outline(renderToTree('- a\n\t- b\n- c')), 'div(ul(li("a",ul(li("b"))),li("c")))');
});

test('a list ends at a heading, a rule, an unindented paragraph or a list of the other kind', () => {
  assert.equal(noteHtml('- a\n- b\n## H\n1. x\n---\n* y\n\ntext'), '<ul><li>a</li><li>b</li></ul>\n<h3>H</h3>\n<ol><li>x</li></ol>\n<hr/>\n<ul><li>y</li></ul>\n<p>text</p>');
  assert.equal(noteHtml('- a\n1. b'), '<ul><li>a</li></ul>\n<ol><li>b</li></ol>');
  assert.equal(noteHtml('99999999999. not a list'), '<p>99999999999. not a list</p>');
});

// ---------- Tables ----------

test('tables: short delimiter rows, alignment colons, escaped pipes and inline code', () => {
  const md = '| A | B |\n|---|:-:|\n| 1 < 2 | `a\\|b` |\n| x \\| y | **bold** |\nafter';
  assert.equal(
    noteHtml(md),
    '<table><tbody><tr><th>A</th><th>B</th></tr><tr><td>1 &lt; 2</td><td><code>a|b</code></td></tr><tr><td>x | y</td><td><strong>bold</strong></td></tr></tbody></table>\n<p>after</p>',
  );
  assert.equal(noteHtml('A | B\n--|--\n1 | 2'), '<table><tbody><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></tbody></table>');
});

test('a sentence with pipes above a horizontal rule is not a table', () => {
  assert.equal(noteHtml('The |x| value matters\n---\nnext'), '<p>The |x| value matters</p>\n<hr/>\n<p>next</p>');
});

// ---------- Other blocks ----------

test('CRLF input, empty lines, quotes, fences and inline links', () => {
  const md = 'a\r\nb\r\n\r\n\r\n> q1\r\n> q2\r\n\r\n```js\r\nlet a = "<b>";\r\n```\r\n\r\nSee [the paper](https://doi.org/10.1/x_(y)) now.\r\n';
  assert.equal(
    noteHtml(md),
    '<p>a<br/>b</p>\n<blockquote><p>q1<br/>q2</p></blockquote>\n<pre>let a = &quot;&lt;b&gt;&quot;;</pre>\n<p>See <a href="https://doi.org/10.1/x_(y">the paper</a>) now.</p>',
  );
  assert.equal(noteHtml(''), '');
  assert.equal(noteHtml('\n\n\n'), '');
  assert.equal(noteHtml('```\nnever closed'), '<pre>never closed</pre>');
});

test('pathological input renders in linear time', () => {
  const inputs = ['['.repeat(40000), '[a](https://'.repeat(5000), '**a '.repeat(20000), '*a'.repeat(30000), '`'.repeat(40000), `${'|'.repeat(200)}\n`.repeat(300), '- '.repeat(20000), `${' '.repeat(200)}- x\n`.repeat(2000)];
  const started = Date.now();
  for (const text of inputs) plugin._markdownToNoteHtml(text);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

// ---------- Finding Node.js ----------

const posixJoin = (...parts) => parts.join('/').replace(/\/+/g, '/');
// Arrays from the plugin's realm are copied so deepEqual compares them structurally
const candidateDirs = async (options) => Array.from(await plugin._nodeCandidateDirs(options));

test('macOS/Linux: node is looked for where nvm, fnm, volta and Homebrew put it, not only on PATH', async () => {
  const home = '/Users/张三';
  const tree = {
    '/Users/张三/.nvm/versions/node': ['v18.20.4', 'v22.11.0', 'v9.11.2', '.DS_Store'],
    '/Users/张三/Library/Application Support/fnm/node-versions': ['v20.10.0'],
  };
  const dirs = await candidateDirs({
    isWin: false,
    // what a Dock-launched app gets
    getEnv: (name) => (name === 'PATH' ? '/usr/bin:/bin:/usr/sbin:/sbin' : ''),
    home,
    join: posixJoin,
    listDir: async (dir) => tree[dir] || [],
  });
  assert.deepEqual(dirs.slice(0, 4), ['/usr/bin', '/bin', '/usr/sbin', '/sbin']);
  for (const expected of [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/Users/张三/.volta/bin',
    '/Users/张三/.nvm/versions/node/v22.11.0/bin',
    '/Users/张三/Library/Application Support/fnm/aliases/default/bin',
    '/Users/张三/Library/Application Support/fnm/node-versions/v20.10.0/installation/bin',
    '/Users/张三/.local/share/fnm/aliases/default/bin',
    '/Users/张三/.local/bin',
    '/Users/张三/.asdf/shims',
  ]) {
    assert.ok(dirs.includes(expected), `missing ${expected}`);
  }
  const nvm = dirs.filter((d) => d.includes('/.nvm/'));
  assert.deepEqual(nvm, ['/Users/张三/.nvm/versions/node/v22.11.0/bin', '/Users/张三/.nvm/versions/node/v18.20.4/bin', '/Users/张三/.nvm/versions/node/v9.11.2/bin']);
});

test('NVM_DIR, FNM_DIR and VOLTA_HOME are honoured, and a missing folder is not an error', async () => {
  const env = { PATH: '', NVM_DIR: '/opt/nvm', FNM_DIR: '/opt/fnm', VOLTA_HOME: '/opt/volta' };
  const dirs = await candidateDirs({
    isWin: false,
    getEnv: (name) => env[name] || '',
    home: '/home/u',
    join: posixJoin,
    listDir: async (dir) => {
      if (dir === '/opt/nvm/versions/node') return ['v20.1.0'];
      throw new Error('ENOENT');
    },
  });
  assert.ok(dirs.includes('/opt/nvm/versions/node/v20.1.0/bin'));
  assert.ok(dirs.includes('/opt/fnm/aliases/default/bin'));
  assert.ok(dirs.includes('/opt/volta/bin'));
  assert.ok(!dirs.includes(''));
});

test('Windows: PATH entries are unquoted and the standard install folders are added', async () => {
  const env = {
    PATH: '"C:\\Program Files\\nodejs";C:\\Users\\张三\\AppData\\Roaming\\npm; ;',
    ProgramFiles: 'C:\\Program Files',
    LOCALAPPDATA: 'C:\\Users\\张三\\AppData\\Local',
    NVM_SYMLINK: 'D:\\nvm 链接\\nodejs',
  };
  const dirs = await candidateDirs({
    isWin: true,
    getEnv: (name) => env[name] || '',
    home: 'C:\\Users\\张三',
    join: (...parts) => parts.join('\\'),
    listDir: async () => [],
  });
  assert.deepEqual(dirs, [
    'C:\\Program Files\\nodejs',
    'C:\\Users\\张三\\AppData\\Roaming\\npm',
    'C:\\Program Files\\nodejs',
    'C:\\Users\\张三\\AppData\\Local\\Programs\\nodejs',
    'D:\\nvm 链接\\nodejs',
  ]);
});

// ---------- Appending to an existing note ----------

const append = (html, md, heading) => plugin._appendMarkdownToNoteHtml(html, md, heading);
const count = (text, needle) => text.split(needle).length - 1;

test('append: the block goes inside the schema v9 root, after the existing content', () => {
  const existing = '<div data-schema-version="9"><h1>Think Like Author — Paper</h1>\n<p>Step 1 &amp; <strong>more</strong></p></div>';
  const out = append(existing, 'Step 2 with **bold**\n\n- a\n- b', '第二步');
  assert.equal(
    out,
    '<div data-schema-version="9"><h1>Think Like Author — Paper</h1>\n<p>Step 1 &amp; <strong>more</strong></p>\n<hr/>\n<h2>第二步</h2>\n<p>Step 2 with <strong>bold</strong></p>\n<ul><li>a</li><li>b</li></ul></div>',
  );
  assert.ok(out.startsWith(existing.slice(0, -'</div>'.length)), 'existing markup is untouched');
  assert.equal(count(out, 'data-schema-version'), 1);
  assert.equal(count(out, '<div'), 1);
  assert.equal(count(out, '</div>'), 1);
});

test('append: repeated appends keep one root and every earlier block', () => {
  let html = plugin._markdownToNoteHtml('first', 'Title');
  for (const n of [2, 3, 4]) html = append(html, `reply ${n}`, `片段 #${n}`);
  assert.equal(count(html, 'data-schema-version'), 1);
  assert.equal(count(html, '<hr/>'), 3);
  assert.equal(html, '<div data-schema-version="9"><h1>Title</h1>\n<p>first</p>\n<hr/>\n<h2>片段 #2</h2>\n<p>reply 2</p>\n<hr/>\n<h2>片段 #3</h2>\n<p>reply 3</p>\n<hr/>\n<h2>片段 #4</h2>\n<p>reply 4</p></div>');
});

test('append: a v8 root keeps its version, attributes and trailing whitespace handling', () => {
  assert.equal(append('<div data-schema-version="8"><p>old</p></div>', 'new'), '<div data-schema-version="8"><p>old</p>\n<hr/>\n<p>new</p></div>');
  assert.equal(
    append('  <div class="x" data-schema-version=\'8\' data-citation-items="%5B%5D"><p>old</p>\n</div>\n', 'new', 'H'),
    '  <div class="x" data-schema-version=\'8\' data-citation-items="%5B%5D"><p>old</p>\n<hr/>\n<h2>H</h2>\n<p>new</p></div>\n',
  );
});

test('append: nested divs inside the root do not confuse where the root closes', () => {
  const existing = '<div data-schema-version="9"><p>a</p><div class="inner"><div>deep</div></div><p>z</p></div>';
  assert.equal(append(existing, 'new'), '<div data-schema-version="9"><p>a</p><div class="inner"><div>deep</div></div><p>z</p>\n<hr/>\n<p>new</p></div>');
});

test('append: an empty note gets the block alone, with no leading rule', () => {
  for (const empty of ['', '   \n', null, undefined]) {
    assert.equal(append(empty, 'text', 'H'), '<div data-schema-version="9"><h2>H</h2>\n<p>text</p></div>');
  }
  assert.equal(append('<div data-schema-version="9"></div>', 'text'), '<div data-schema-version="9"><p>text</p></div>');
  assert.equal(append('<div data-schema-version="8"><p></p></div>', 'text', 'H'), '<div data-schema-version="8"><h2>H</h2>\n<p>text</p></div>');
  assert.equal(append('<div data-schema-version="9"><p>&nbsp;</p>\n</div>', 'text'), '<div data-schema-version="9"><p>text</p></div>');
  // an image is content even though it has no text
  const withImage = '<div data-schema-version="9"><p><img data-attachment-key="ABCD1234" width="10"/></p></div>';
  assert.equal(append(withImage, 'text'), `${withImage.slice(0, -6)}\n<hr/>\n<p>text</p></div>`);
});

test('append: bare HTML without a schema root stays bare', () => {
  assert.equal(append('<p>old note</p>', 'new', 'H'), '<p>old note</p>\n<hr/>\n<h2>H</h2>\n<p>new</p>');
  assert.equal(append('plain text\n', 'new'), 'plain text\n<hr/>\n<p>new</p>');
  // an older wrapper that is not a schema root, and content after a schema div
  assert.equal(append('<div class="zotero-note znv1"><p>old</p></div>', 'new'), '<div class="zotero-note znv1"><p>old</p></div>\n<hr/>\n<p>new</p>');
  assert.equal(
    append('<div data-schema-version="9"><p>a</p></div><p>stray</p>', 'new'),
    '<div data-schema-version="9"><p>a</p></div><p>stray</p>\n<hr/>\n<p>new</p>',
  );
  assert.equal(append('<div data-schema-version="9"><p>never closed</p>', 'new'), '<div data-schema-version="9"><p>never closed</p>\n<hr/>\n<p>new</p>');
  for (const html of ['<p>old note</p>', '<div class="zotero-note znv1"><p>old</p></div>']) {
    assert.ok(!append(html, 'new').includes('data-schema-version'));
  }
});

test('append: heading and text are escaped, and only emitter tags are added', () => {
  const existing = '<div data-schema-version="9"><p>kept</p></div>';
  const out = append(existing, HOSTILE, '<img src=x onerror=alert(1)> & "q" </div><script>x</script>');
  assert.ok(out.includes('<h2>&lt;img src=x onerror=alert(1)&gt; &amp; &quot;q&quot; &lt;/div&gt;&lt;script&gt;x&lt;/script&gt;</h2>'));
  assert.equal(count(out, '<div'), 1);
  assert.equal(count(out, '</div>'), 1);
  assert.ok(out.endsWith('</div>'));
  const allowed = new Set(['div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'strong', 'em', 'code', 'pre', 'a', 'blockquote', 'ul', 'ol', 'li', 'table', 'tbody', 'tr', 'th', 'td']);
  for (const [, name] of out.matchAll(/<\/?([a-zA-Z][\w-]*)/g)) assert.ok(allowed.has(name.toLowerCase()), `unexpected <${name}>`);
  assert.ok(!/href="(?!https?:\/\/)/.test(out));
  assert.ok(!/\son\w+=/.test(out.replace(/&lt;.*?&gt;/g, '')));
});

test('append: the heading is optional and blank headings are dropped', () => {
  const existing = '<div data-schema-version="9"><p>a</p></div>';
  for (const heading of [undefined, null, '', '   ']) {
    assert.equal(append(existing, 'b', heading), '<div data-schema-version="9"><p>a</p>\n<hr/>\n<p>b</p></div>');
  }
  assert.equal(append(existing, 'b', '  小节  '), '<div data-schema-version="9"><p>a</p>\n<hr/>\n<h2>小节</h2>\n<p>b</p></div>');
});

// ---------- Chat height ----------

test('clampChatHeight keeps the height within 160 px and min(900, 78% of the window)', () => {
  const clamp = plugin._clampChatHeight;
  assert.equal(clamp(380, 1000), 380);
  assert.equal(clamp(159, 1000), 160);
  assert.equal(clamp(-50, 1000), 160);
  assert.equal(clamp(0, 1000), 160);
  assert.equal(clamp(780, 1000), 780);
  assert.equal(clamp(781, 1000), 780);
  assert.equal(clamp(5000, 1000), 780);
  assert.equal(clamp(5000, 2000), 900);
  assert.equal(clamp(900, 1154), 900);
  assert.equal(clamp(900, 1153), 899);
  assert.equal(clamp(400.6, 1000), 401);
  assert.equal(clamp(600, 500), 390);
  // a window too small for the lower bound still gets the lower bound
  assert.equal(clamp(600, 150), 160);
  assert.equal(clamp(100, 150), 160);
});

test('clampChatHeight falls back to the default height and to the fixed limits', () => {
  const clamp = plugin._clampChatHeight;
  for (const bad of [undefined, null, '', 'abc', NaN, Infinity, {}]) assert.equal(clamp(bad, 1000), 380, String(bad));
  assert.equal(clamp('420', 1000), 420);
  for (const noWindow of [undefined, null, 0, -1, NaN, 'x']) {
    assert.equal(clamp(5000, noWindow), 900);
    assert.equal(clamp(10, noWindow), 160);
  }
});

test('the tall reading height is min(760, 65% of the window) and always differs from a lower saved height', () => {
  assert.equal(plugin._tallChatHeight(1000), 650);
  assert.equal(plugin._tallChatHeight(2000), 760);
  assert.equal(plugin._tallChatHeight(768), 499);
  assert.equal(plugin._tallChatHeight(200), 160);
  assert.equal(plugin._expandedChatHeight(380, 1000), 650);
  assert.equal(plugin._expandedChatHeight(380, 2000), 760);
  // a saved height at or above the tall height expands to the limit instead
  assert.equal(plugin._expandedChatHeight(700, 1000), 780);
  assert.equal(plugin._expandedChatHeight(800, 2000), 900);
});

// ---------- Markdown for chosen messages ----------

const CONVERSATION = [
  { role: 'user', content: '开始分步复盘（Mode 1）' },
  { role: 'assistant', content: '## 第一步\n\n我当时卡在 **一个** 问题上。\n' },
  { role: 'user', content: '为什么不用\n\n  面板数据？\n', failed: true },
  { role: 'assistant', content: '调用失败：CLI 返回错误', error: true, failed: true, retry: {} },
  { role: 'user', content: '为什么不用\n面板数据？' },
  { role: 'assistant', content: '因为拿不到。', partial: true },
  { role: 'user', content: '继续' },
  { role: 'assistant', content: '', live: true },
  { role: 'assistant', content: '   ' },
];

test('messages: failed turns, the reply still being written and empty messages are left out', () => {
  assert.deepEqual(
    CONVERSATION.map((m) => plugin._isSavableMessage(m)),
    [true, true, false, false, true, true, true, false, false],
  );
  assert.equal(plugin._isSavableMessage(null), false);
  assert.equal(plugin._isSavableMessage({ role: 'assistant' }), false);
  assert.equal(plugin._isSavableMessage({ role: 'assistant', content: 'half', live: true }), false);
});

test('messages: questions become one-line quotes and replies keep their Markdown', () => {
  assert.equal(
    plugin._messagesToMarkdown(CONVERSATION),
    [
      '> **问：** 开始分步复盘（Mode 1）',
      '## 第一步\n\n我当时卡在 **一个** 问题上。',
      '> **问：** 为什么不用 面板数据？',
      '因为拿不到。',
      '> **问：** 继续',
    ].join('\n\n---\n\n'),
  );
});

test('messages: a chosen subset keeps its order, and one reply alone has no separators', () => {
  const md = plugin._messagesToMarkdown([CONVERSATION[1], CONVERSATION[3], CONVERSATION[5]]);
  assert.equal(md, '## 第一步\n\n我当时卡在 **一个** 问题上。\n\n---\n\n因为拿不到。');
  assert.ok(!md.includes('调用失败'));
  assert.equal(plugin._messagesToMarkdown([CONVERSATION[5]]), '因为拿不到。');
  assert.equal(plugin._messagesToMarkdown([CONVERSATION[3]]), '');
  assert.equal(plugin._messagesToMarkdown([]), '');
  assert.equal(plugin._messagesToMarkdown(undefined), '');
});

test('messages: the assembled Markdown turns into a note and appends as one block', () => {
  const md = plugin._messagesToMarkdown([CONVERSATION[4], CONVERSATION[5]]);
  assert.equal(noteHtml(md), '<blockquote><p><strong>问：</strong> 为什么不用 面板数据？</p></blockquote>\n<hr/>\n<p>因为拿不到。</p>');
  assert.equal(
    append('<div data-schema-version="9"><p>a</p></div>', md, '所选 2 条消息'),
    '<div data-schema-version="9"><p>a</p>\n<hr/>\n<h2>所选 2 条消息</h2>\n<blockquote><p><strong>问：</strong> 为什么不用 面板数据？</p></blockquote>\n<hr/>\n<p>因为拿不到。</p></div>',
  );
});

// ---------- Append targets ----------

test('append targets: notes written by this plugin come first, then the most recently modified', () => {
  const sorted = plugin._sortNoteTargets([
    { id: 1, tagged: false, dateModified: '2026-12-06 10:00:00' },
    { id: 2, tagged: true, dateModified: '2026-12-01 08:00:00' },
    { id: 3, tagged: true, dateModified: '2026-12-05 09:30:00' },
    { id: 4, tagged: false, dateModified: '2026-12-06 11:00:00' },
    { id: 5, tagged: false },
  ]);
  assert.deepEqual(Array.from(sorted, (t) => t.id), [3, 2, 4, 1, 5]);
  // saved within the same second: the note created later comes first
  const tie = plugin._sortNoteTargets([
    { id: 7, tagged: true, dateModified: '2026-12-06 10:00:00' },
    { id: 9, tagged: true, dateModified: '2026-12-06 10:00:00' },
    { id: 8, tagged: false, dateModified: '2026-12-06 10:00:00' },
  ]);
  assert.deepEqual(Array.from(tie, (t) => t.id), [9, 7, 8]);
});

// ---------- Recommended note cards ----------

test('recommended cards: assemble into structured Markdown, safe note HTML and clean drawer labels', () => {
  const cards = [
    {
      id: 'rec-1',
      category: '关键取舍',
      title: '边界写进输出语法',
      reason: '可量化验证',
      markdown: '- 越界率降到 **0.92%**（Table 6）',
    },
    {
      id: 'rec-2',
      category: '隐蔽硬伤',
      title: '样本 <script>alert(1)</script>',
      markdown: '仅在模拟器验证，p < 0.05。',
    },
    { id: 'rec-3', category: '空卡片', title: '空', markdown: '   ' },
  ];

  const md = plugin._recommendedCardsToMarkdown(cards);
  assert.equal(
    md,
    '## 【关键取舍】边界写进输出语法\n\n- 越界率降到 **0.92%**（Table 6）\n\n## 【隐蔽硬伤】样本 <script>alert(1)</script>\n\n仅在模拟器验证，p < 0.05。',
  );
  const html = noteHtml(md);
  assert.match(html, /<h3>【关键取舍】边界写进输出语法<\/h3>/);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!html.includes('<script>'));

  assert.equal(plugin._recommendedCardsLabel([cards[0]]), '推荐笔记：边界写进输出语法');
  assert.equal(plugin._recommendedCardsLabel(cards), '推荐笔记 (2 条)');
  assert.equal(plugin._recommendedCardsLabel([]), '推荐笔记');
  assert.equal(
    plugin._recommendedCardsLabel([{ title: '这是一个非常长非常长非常长非常长超过二十二个字的标题', markdown: 'x' }]),
    '推荐笔记：这是一个非常长非常长非常长非常长超过二十二…',
  );
});

// ---------- Collapsible Sources & Notes / footnote sections ----------

test('collapsible footnotes: folds bold 本步出处与精确数据 block and keeps the pause cue outside', () => {
  const md = [
    '说明：下文的“我”是依据论文文本重建的研究思路，并非作者原话。',
    '',
    '## 第 1 步 / 共 4 步：念头怎么冒出来的',
    '',
    '正文核心逻辑。¹',
    '',
    '---',
    '',
    '**本步出处与精确数据**',
    '',
    '¹ Sec. 1, pp. 1–2；Fig. 1 画出三阶段演变。',
    '',
    '² Sec. 1, p. 2。原文批评静态风格。',
    '',
    '³ Sec. 2.3, p. 3：p < 0.001。',
    '',
    '---',
    '',
    '这一步有想追问的地方可以直接问；回复「继续」进入第 2 步。',
  ].join('\n');

  const grouped = plugin._groupCollapsibleBlocks(plugin._parseBlocks(md));
  assert.deepEqual(
    Array.from(grouped, (b) => b.type),
    ['p', 'h', 'p', 'fold', 'p'],
    'leading/closing hr absorbed around fold; disclaimer and pause cue stay visible',
  );
  assert.equal(grouped[3].summary, '本步出处与精确数据（3 条）');
  assert.equal(grouped[3].children.length, 3);
  assert.match(grouped[4].lines[0], /回复「继续」/);

  // Sidebar DOM uses collapsed <details><summary> with safe text nodes only
  const tree = renderToTree(md);
  const details = tree.children.find((n) => n.tag === 'details');
  assert.ok(details, 'renders <details>');
  assert.equal(details.children[0].tag, 'summary');
  assert.ok(outline(details.children[0]).includes('本步出处与精确数据（3 条）'));
  assert.equal(details.children[1].children.length, 3);

  // Zotero note HTML stays expanded (Zotero's note editor does not render <details>)
  const html = noteHtml(md);
  assert.ok(!html.includes('<details'));
  assert.ok(html.includes('本步出处与精确数据'));
  assert.ok(html.includes('Sec. 1, pp. 1–2'));
});

test('collapsible footnotes: handles headings, English Sources & Notes, inline footnotes, lists, and no-hr pause cues', () => {
  // 1) English heading + list + trailing cue without closing ---
  const en = [
    'Main argument here.¹',
    '',
    '### Sources & Notes',
    '',
    '- ¹ Sec. 3.4, p. 6',
    '- ² Table 6, p. 12',
    '',
    'Reply "continue" for Step 2.',
  ].join('\n');
  const gEn = plugin._groupCollapsibleBlocks(plugin._parseBlocks(en));
  assert.deepEqual(Array.from(gEn, (b) => b.type), ['p', 'fold', 'p']);
  assert.equal(gEn[1].summary, 'Sources & Notes (2)');
  assert.equal(gEn[1].isEn, true);
  assert.match(gEn[2].lines[0], /Reply "continue"/);

  // 2) Single-line inline footnote with bold prefix and middle-dot separators
  const inline = '核心结论。\n\n**出处**：¹ Table 6, p. 12 · ² Sec. 3.4, p. 6 · ³ Fig. 2';
  const gInline = plugin._groupCollapsibleBlocks(plugin._parseBlocks(inline));
  assert.deepEqual(Array.from(gInline, (b) => b.type), ['p', 'fold']);
  assert.equal(gInline[1].summary, '出处（3 条）');

  // 3) Multiple steps in one-shot walkthrough fold separately and stop at next heading
  const multi = [
    '## 第 1 步',
    '段落一。¹',
    '**本步出处与精确数据**',
    '¹ Sec. 1',
    '## 第 2 步',
    '段落二。¹',
    '### 本步出处与精确数据',
    '¹ Sec. 2',
    '² Table 1',
    '想试试闯关模式吗？',
  ].join('\n\n');
  const gMulti = plugin._groupCollapsibleBlocks(plugin._parseBlocks(multi));
  assert.deepEqual(Array.from(gMulti, (b) => b.type), ['h', 'p', 'fold', 'h', 'p', 'fold', 'p']);
  assert.equal(gMulti[2].summary, '本步出处与精确数据（1 条）');
  assert.equal(gMulti[5].summary, '本步出处与精确数据（2 条）');
  assert.match(gMulti[6].lines[0], /闯关模式/);

  // 4) Hostile HTML inside folded footnotes stays escaped as text nodes
  const hostileFold = '**本步出处与精确数据**\n\n¹ <script>alert(1)</script> [x](javascript:alert(1))';
  const tree = renderToTree(hostileFold);
  let sawScriptTag = false;
  walk(tree, (n) => {
    if (n.tag === 'script') sawScriptTag = true;
  });
  assert.equal(sawScriptTag, false);
});

// ---------- Auth error detection ----------

test('isAuthErrorText flags account/subscription/OAuth failures and ignores unrelated errors', () => {
  assert.equal(
    plugin._isAuthErrorText(
      "调用失败：Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due",
    ),
    true,
  );
  assert.equal(plugin._isAuthErrorText('HTTP 403 oauth_not_allowed_for_organization'), true);
  assert.equal(plugin._isAuthErrorText('401 Unauthorized: Not logged in'), true);
  assert.equal(plugin._isAuthErrorText('调用失败：当前账号未登录或登录已失效'), true);

  assert.equal(plugin._isAuthErrorText('调用失败：无法读取本地 PDF 文件'), false);
  assert.equal(plugin._isAuthErrorText('调用失败：连接本地桥接超时'), false);
  assert.equal(plugin._isAuthErrorText(''), false);
});

// ---------- Model selection helpers ----------

test('model selector helpers validate custom input and merge default, discovered and custom options', () => {
  assert.equal(plugin._sanitizeModelInput(' opus '), 'opus');
  assert.equal(plugin._sanitizeModelInput(''), '');
  assert.equal(plugin._sanitizeModelInput('--evil'), null);
  assert.equal(plugin._sanitizeModelInput('a b'), null);

  const opts = plugin._mergeModelOptions(
    [
      { id: 'opus', label: 'Opus' },
      { id: 'sonnet', label: 'Sonnet' },
      { id: 'opus', label: 'Dup' },
    ],
    'my-custom-model',
  );
  assert.deepEqual(Array.from(opts, (o) => o.value), ['', 'opus', 'sonnet', 'my-custom-model', '__custom__']);
  assert.equal(opts[3].label, 'my-custom-model（自定义）');
});
