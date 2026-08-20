'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { isAllowedExternalUrl } = require('./external-url.cjs');

test('allows only approved external authorization and release URLs', () => {
  const allowed = [
    'https://auth.frakio.com/oidc/auth?client_id=frakio&state=test',
    'https://auth.frakio.com/oidc/session/end?client_id=frakio&post_logout_redirect_uri=frakio-work%3A%2F%2Fauth%2Flogout-callback',
    'https://auth.openai.com/codex/device',
    'https://claude.ai/oauth/authorize?code=true',
    'https://accounts.google.com/o/oauth2/v2/auth?client_id=test',
    'https://github.com/MadsGao/frakio-work/releases/tag/v0.1.4',
    'https://9.plus/shop/frakio-work',
    'https://9.plus/order',
  ];
  for (const url of allowed) assert.equal(isAllowedExternalUrl(url), true, url);

  const denied = [
    'https://auth.frakio.com/oidc/token',
    'https://auth.frakio.com.evil.example/oidc/auth',
    'http://auth.openai.com/codex/device',
    'https://auth.openai.com/codex/device/extra',
    'https://auth.openai.com.evil.example/codex/device',
    'https://claude.ai/oauth/authorize/extra',
    'https://accounts.google.com.evil.example/o/oauth2/v2/auth',
    'https://github.com/MadsGao/frakio-work/issues',
    'https://9.plus/shop/frakio-work/extra',
    'https://9.plus/order-history',
    'https://9.plus.evil.example/order',
    'javascript:alert(1)',
  ];
  for (const url of denied) assert.equal(isAllowedExternalUrl(url), false, url);
});
