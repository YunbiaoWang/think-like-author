// Run with: node --test bridge/test/*.test.mjs
// Unit tests for CLI auth subcommand mapping, non-secret status parsing, and OAuth URL extraction.
import test from 'node:test';
import assert from 'node:assert/strict';
import { stripAnsi, authCommandSpec, parseAuthStatus, extractAuthUrl } from '../cli-utils.mjs';

test('authCommandSpec maps status/logout/login for supported CLIs and rejects unknown backends', () => {
  assert.deepEqual(authCommandSpec('claude', 'status'), ['auth', 'status']);
  assert.deepEqual(authCommandSpec('claude', 'logout'), ['auth', 'logout']);
  assert.deepEqual(authCommandSpec('claude', 'login'), ['auth', 'login']);
  assert.deepEqual(authCommandSpec('codex', 'status'), ['login', 'status']);
  assert.deepEqual(authCommandSpec('codex', 'logout'), ['logout']);
  assert.deepEqual(authCommandSpec('codex', 'login'), ['login']);
  assert.equal(authCommandSpec('agy', 'status'), null);
  assert.deepEqual(authCommandSpec('agy', 'logout'), ['logout']);
  assert.deepEqual(authCommandSpec('agy', 'login'), ['login']);
  assert.equal(authCommandSpec('evil', 'login'), null);
});

test('parseAuthStatus extracts safe display fields for claude, codex and agy without leaking tokens', () => {
  const claudeOut =
    '\x1b[33mWarning: notice\x1b[0m\n' +
    JSON.stringify({
      loggedIn: true,
      email: 'newuser@example.com',
      subscriptionType: 'max',
      accessToken: 'secret-should-never-appear',
      orgId: 'org-123',
    });
  const c1 = parseAuthStatus('claude', claudeOut, '', 0);
  assert.deepEqual(c1, {
    loggedIn: true,
    email: 'newuser@example.com',
    plan: 'max',
    detail: 'newuser@example.com (max)',
  });
  assert.ok(!JSON.stringify(c1).includes('secret-should-never-appear'));

  const c2 = parseAuthStatus('claude', '{"loggedIn":false}', '', 0);
  assert.equal(c2.loggedIn, false);
  assert.equal(c2.detail, '未登录');

  const x1 = parseAuthStatus('codex', 'Logged in using ChatGPT\n', '', 0);
  assert.equal(x1.loggedIn, true);
  assert.equal(x1.detail, 'Logged in using ChatGPT');

  const x2 = parseAuthStatus('codex', '', 'Not logged in', 1);
  assert.equal(x2.loggedIn, false);
  assert.equal(x2.detail, '未登录');

  const a1 = parseAuthStatus('agy', '', '', 0);
  assert.equal(a1.loggedIn, null);
  assert.match(a1.detail, /切换\/重登/);
});

test('extractAuthUrl picks non-local https OAuth URLs and ignores localhost callbacks and ANSI escapes', () => {
  assert.equal(
    extractAuthUrl('\x1b[36mOpen https://claude.ai/oauth/authorize?client_id=abc&state=123.\x1b[0m'),
    'https://claude.ai/oauth/authorize?client_id=abc&state=123',
  );
  assert.equal(extractAuthUrl('Listening on https://127.0.0.1:54321/callback'), null);
  assert.equal(extractAuthUrl('Callback: https://localhost:8080/cb'), null);
  assert.equal(extractAuthUrl('Try http://example.com or javascript:alert(1)'), null);
  assert.equal(stripAnsi('\x1b[32mOK\x1b[0m\x1b]0;title\x07'), 'OK');
});
