// Run with: node --test bridge/test/*.test.mjs
// Unit tests for note-recommendation prompt construction and resilient JSON/Markdown parsing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeRecommendMessages, buildRecommendPrompt, parseRecommendedNotes } from '../cli-utils.mjs';

test('sanitizeRecommendMessages drops failed, live, error, unknown-role and blank entries', () => {
  const out = sanitizeRecommendMessages([
    { role: 'user', content: '  第一问  ' },
    { role: 'assistant', content: '第一答' },
    { role: 'assistant', content: '调用失败', error: true, failed: true },
    { role: 'assistant', content: '流式中...', live: true },
    { role: 'system', content: 'ignore me' },
    { role: 'assistant', content: '   ' },
    null,
    { role: 'user', content: '追问' },
  ]);
  assert.deepEqual(out, [
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '第一答' },
    { role: 'user', content: '追问' },
  ]);
});

test('buildRecommendPrompt includes paper metadata, drops noise, and honors maxTotalChars budget', () => {
  const longMsgs = Array.from({ length: 10 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `第${i + 1}段：` + '核心设计取舍。'.repeat(200),
  }));
  const full = buildRecommendPrompt({
    title: 'Adaptive Autonomy in Mixed Traffic',
    authors: 'A. Smith, B. Chen',
    year: '2026',
    messages: longMsgs,
  });
  assert.match(full, /Adaptive Autonomy in Mixed Traffic/);
  assert.match(full, /A\. Smith, B\. Chen/);
  assert.match(full, /无需调用任何工具/);

  const tight = buildRecommendPrompt({
    title: 'Paper',
    messages: longMsgs,
    maxMessages: 4,
    maxTotalChars: 1200,
  });
  assert.ok(tight.length < 3000, `tight prompt too long: ${tight.length}`);
  assert.match(tight, /已截断/);
  assert.doesNotMatch(tight, /第1段：/, 'oldest turns dropped when maxMessages=4');
  assert.match(tight, /第10段：/, 'newest turns kept');
});

test('parseRecommendedNotes parses bare JSON, fenced JSON, and prose-wrapped JSON with nested braces/quotes', () => {
  const bare = JSON.stringify({
    items: [
      {
        category: '关键取舍',
        title: '把安全边界写进输出语法',
        reason: '比单纯写进提示词更可验证',
        markdown: '- 越界率从 **10.06%** 降到 **0.92%**（Table 6, p. 12）\n- 代价是增加解码约束',
      },
    ],
  });
  const r1 = parseRecommendedNotes(bare);
  assert.equal(r1.fallback, false);
  assert.equal(r1.items.length, 1);
  assert.equal(r1.items[0].id, 'rec-1');
  assert.equal(r1.items[0].category, '关键取舍');
  assert.equal(r1.items[0].title, '把安全边界写进输出语法');
  assert.match(r1.items[0].markdown, /0\.92%/);

  const fenced = [
    '好的，以下是为你整理的推荐笔记（注意 {x} 只是示例）：',
    '```json',
    JSON.stringify({
      items: [
        {
          category: '隐蔽硬伤',
          title: '样本量与外部效度边界',
          reason: '复现前必须注意该局限',
          markdown: '论文使用 `{n=24}` 且引用 "模拟器环境"（Sec. 5.1）。',
        },
        {
          category: '可迁移习惯',
          title: '先做操纵检验再谈主效应',
          reason: '可直接复用到人因实验',
          markdown: '在分析因变量前先验证自变量操纵成功。',
        },
      ],
    }),
    '```',
  ].join('\n');
  const r2 = parseRecommendedNotes(fenced);
  assert.equal(r2.fallback, false);
  assert.equal(r2.items.length, 2);
  assert.equal(r2.items[0].markdown, '论文使用 `{n=24}` 且引用 "模拟器环境"（Sec. 5.1）。');
  assert.equal(r2.items[1].id, 'rec-2');

  // Unclosed stray brace before valid JSON still parses cleanly
  const stray = '前导说明 {未闭合\n' + bare + '\n结束。';
  const r3 = parseRecommendedNotes(stray);
  assert.equal(r3.fallback, false);
  assert.equal(r3.items.length, 1);
});

test('parseRecommendedNotes accepts array / notes / recommendations shapes, caps at 8, and drops empty cards', () => {
  const arr = Array.from({ length: 12 }, (_, i) => ({
    tag: `分类${i + 1}`,
    heading: `标题 ${i + 1}`,
    content: i === 2 ? '   ' : `正文 ${i + 1}`,
  }));
  const r = parseRecommendedNotes(JSON.stringify(arr));
  assert.equal(r.fallback, false);
  assert.equal(r.items.length, 8);
  assert.equal(r.items[2].title, '标题 4', 'blank card skipped');

  const alt = parseRecommendedNotes(JSON.stringify({ recommendations: [{ body: '第一行做标题\n第二行是细节' }] }));
  assert.equal(alt.fallback, false);
  assert.equal(alt.items.length, 1);
  assert.equal(alt.items[0].category, '核心要点');
  assert.equal(alt.items[0].title, '第一行做标题');
});

test('parseRecommendedNotes falls back gracefully to Markdown sections or plain prose', () => {
  const md = [
    '## 【核心痛点】现有指标忽略实时认知负荷',
    '历史数据训练出的固定风格无法适应情绪波动（Sec. 1, p. 2）。',
    '',
    '### [可迁移习惯] 把隐式约束显式指标化',
    '- 给关键安全红线单独建指标',
    '- 在消融实验里对比无约束基线',
  ].join('\n');
  const r = parseRecommendedNotes(md);
  assert.equal(r.fallback, true);
  assert.equal(r.items.length, 2);
  assert.equal(r.items[0].category, '核心痛点');
  assert.equal(r.items[0].title, '现有指标忽略实时认知负荷');
  assert.equal(r.items[1].category, '可迁移习惯');
  assert.equal(r.items[1].title, '把隐式约束显式指标化');

  const prose = parseRecommendedNotes('这一段没有标题，也没有 JSON，但依然是总结。');
  assert.equal(prose.fallback, true);
  assert.equal(prose.items.length, 1);
  assert.equal(prose.items[0].category, '精华提炼');

  assert.deepEqual(parseRecommendedNotes('   '), { items: [], fallback: false });
});

test('parseRecommendedNotes stays linear-time on pathological unclosed braces', () => {
  const evil = '{'.repeat(50000);
  const start = Date.now();
  const r = parseRecommendedNotes(evil);
  assert.ok(Date.now() - start < 250, 'must not exhibit quadratic blowup');
  assert.equal(r.fallback, true);
  assert.equal(r.items.length, 1);
});
