// Run with: node --test bridge/test/*.test.mjs
// Loads addon/content/plugin.js outside Zotero (with stand-in globals) and checks the parts that
// need no Zotero window: the Markdown renderers and the search for Node.js.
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
  const allowedTags = new Set(['div', 'p', 'br', 'hr', 'strong', 'em', 'code', 'pre', 'span', 'blockquote', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td']);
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
