'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { authResultPage, createAuthLoopbackServer } = require('./desktop-auth-loopback.cjs');

test('loopback auth server binds a random IPv4 port and returns a hardened success page', async (t) => {
  let receivedCallback = '';
  const callbackServer = await createAuthLoopbackServer({
    onCallback: async (callbackUrl) => { receivedCallback = callbackUrl; },
  });
  t.after(() => callbackServer.close());

  const redirect = new URL(callbackServer.redirectUri);
  assert.equal(redirect.protocol, 'http:');
  assert.equal(redirect.hostname, '127.0.0.1');
  assert.match(redirect.port, /^\d+$/);
  assert.equal(redirect.pathname, '/auth/callback');

  const response = await fetch(`${callbackServer.redirectUri}?code=secret-code&state=expected`);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
  assert.match(response.headers.get('content-security-policy'), /script-src 'sha256-/);
  assert.match(html, /登录成功/);
  assert.match(html, /history\.replaceState\(null,'','\/auth\/complete'\)/);
  assert.doesNotMatch(html, /secret-code|expected/);
  assert.equal(receivedCallback, `${callbackServer.redirectUri}?code=secret-code&state=expected`);
});

test('loopback auth server rejects unrelated routes and methods without invoking auth', async (t) => {
  let callbackCount = 0;
  const callbackServer = await createAuthLoopbackServer({ onCallback: async () => { callbackCount += 1; } });
  t.after(() => callbackServer.close());
  const origin = new URL(callbackServer.redirectUri).origin;

  assert.equal((await fetch(`${origin}/wrong`)).status, 404);
  assert.equal((await fetch(callbackServer.redirectUri, { method: 'POST' })).status, 405);
  assert.equal(callbackCount, 0);
});

test('loopback auth server renders a fixed failure page without exposing errors', async (t) => {
  const callbackServer = await createAuthLoopbackServer({
    onCallback: async () => { throw new Error('secret provider response'); },
  });
  t.after(() => callbackServer.close());

  const response = await fetch(`${callbackServer.redirectUri}?error=secret-provider-error&state=expected`);
  const html = await response.text();
  assert.equal(response.status, 400);
  assert.match(html, /登录没有完成/);
  assert.doesNotMatch(html, /secret provider response|secret-provider-error|expected/);
});

test('loopback auth server closes cleanly and refuses later callbacks', async () => {
  const callbackServer = await createAuthLoopbackServer({ onCallback: async () => {} });
  await callbackServer.close();
  assert.equal(callbackServer.isListening(), false);
  await assert.rejects(fetch(callbackServer.redirectUri));
  await callbackServer.close();
});

test('auth completion pages never contain callback credentials', () => {
  assert.doesNotMatch(authResultPage(true), /code=|state=|token/i);
  assert.doesNotMatch(authResultPage(false), /code=|state=|token/i);
});
