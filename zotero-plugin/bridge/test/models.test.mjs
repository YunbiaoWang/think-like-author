// Run with: node --test bridge/test/*.test.mjs
// Unit tests for model name validation (flag-injection safety) and CLI model list parsers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateModelName, parseAgyModelsOutput, parseCodexModelsCache, buildClaudeModelList } from '../cli-utils.mjs';

test('validateModelName allows valid model IDs and rejects flag injection or whitespace', () => {
  assert.equal(validateModelName(''), '');
  assert.equal(validateModelName(undefined), '');
  assert.equal(validateModelName('  opus  '), 'opus');
  assert.equal(validateModelName('claude-sonnet-4-6'), 'claude-sonnet-4-6');
  assert.equal(validateModelName('gpt-5.4'), 'gpt-5.4');
  assert.equal(validateModelName('org/model:latest@v1'), 'org/model:latest@v1');

  assert.equal(validateModelName('--dangerously-skip-permissions'), null);
  assert.equal(validateModelName('-m'), null);
  assert.equal(validateModelName('opus --verbose'), null);
  assert.equal(validateModelName('opus;whoami'), null);
  assert.equal(validateModelName('a'.repeat(121)), null);
  assert.equal(validateModelName(123), null);
});

test('parseAgyModelsOutput parses tab-separated models, strips ANSI, and skips status lines', () => {
  const out = [
    '\x1b[90mFetching available models...\x1b[0m',
    'gemini-pro-high\tGemini Pro (High)',
    'claude-opus-5\tClaude Opus 5',
    'gemini-pro-high\tDuplicate Should Be Skipped',
    '--bad-flag\tInjected',
    '',
  ].join('\n');
  assert.deepEqual(parseAgyModelsOutput(out), [
    { id: 'gemini-pro-high', label: 'Gemini Pro (High)' },
    { id: 'claude-opus-5', label: 'Claude Opus 5' },
  ]);
});

test('parseCodexModelsCache filters hidden models and handles damaged JSON', () => {
  const cache = JSON.stringify({
    models: [
      { slug: 'gpt-5.4', display_name: 'GPT-5.4', visibility: 'list' },
      { slug: 'internal-reserve', display_name: 'Internal', visibility: 'hide' },
      { slug: 'o3', display_name: 'o3', visibility: 'list' },
      { slug: '--bad', display_name: 'Bad', visibility: 'list' },
    ],
  });
  assert.deepEqual(parseCodexModelsCache(cache), [
    { id: 'gpt-5.4', label: 'GPT-5.4' },
    { id: 'o3', label: 'o3' },
  ]);
  assert.deepEqual(parseCodexModelsCache('{broken'), []);
});

test('buildClaudeModelList merges settings.json models with built-in aliases without duplicates', () => {
  const settings = JSON.stringify({
    model: 'claude-custom-1',
    modelSettings: {
      sonnet: { autoCompactWindow: 'auto' },
      'claude-custom-2': { autoCompactWindow: 'auto' },
      '--bad-flag': {},
    },
  });
  const list = buildClaudeModelList(settings);
  assert.deepEqual(
    list.map((m) => m.id),
    ['claude-custom-2', 'claude-custom-1', 'opus', 'sonnet', 'haiku'],
  );
  assert.deepEqual(
    buildClaudeModelList('').map((m) => m.id),
    ['opus', 'sonnet', 'haiku'],
  );
});
