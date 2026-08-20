const assert = require('node:assert/strict');
const test = require('node:test');
const { AUTH_PENDING_MAX_AGE_MS, authPromptForMode, authRevocationTarget, buildLogoutUrl, callbackKey, callbackState, canRestoreAuthSession, createAuthSessionRefreshCoordinator, createPkce, findAuthCallback, isLogoutCallback, isPendingAuthValid, parseAuthCallback, parseLogoutCallback, refreshFailureDetails, toPublicAuthState } = require('./desktop-auth.cjs');

test('createPkce returns a valid verifier, challenge, and state', () => {
  const result = createPkce();
  assert.match(result.verifier, /^[A-Za-z0-9_-]{43,}$/);
  assert.match(result.challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.match(result.state, /^[A-Za-z0-9_-]{32}$/);
});

test('parseAuthCallback accepts the registered callback', () => {
  assert.deepEqual(parseAuthCallback('frakio-work://auth/callback?code=abc&state=expected', 'expected'), { code: 'abc', state: 'expected' });
  assert.deepEqual(
    parseAuthCallback('http://127.0.0.1:54321/auth/callback?code=abc&state=expected', 'expected', 'http://127.0.0.1:54321/auth/callback'),
    { code: 'abc', state: 'expected' },
  );
});

test('parseAuthCallback rejects wrong schemes, states, and missing codes', () => {
  assert.throws(() => parseAuthCallback('https://auth/callback?code=abc&state=expected', 'expected'), /地址无效/);
  assert.throws(() => parseAuthCallback('frakio-work://auth/callback?code=abc&state=wrong', 'expected'), /状态校验失败/);
  assert.throws(() => parseAuthCallback('frakio-work://auth/callback?state=expected', 'expected'), /缺少授权码/);
  assert.throws(
    () => parseAuthCallback('http://127.0.0.1:54322/auth/callback?code=abc&state=expected', 'expected', 'http://127.0.0.1:54321/auth/callback'),
    /地址无效/,
  );
});

test('parseAuthCallback surfaces provider cancellation', () => {
  assert.throws(() => parseAuthCallback('frakio-work://auth/callback?error=access_denied&error_description=User%20cancelled&state=expected', 'expected'), /User cancelled/);
});

test('logout callback is restricted to the registered desktop URI', () => {
  assert.equal(isLogoutCallback('frakio-work://auth/logout-callback'), true);
  assert.equal(isLogoutCallback('frakio-work://auth/callback'), false);
  assert.deepEqual(parseLogoutCallback('frakio-work://auth/logout-callback'), { ok: true });
  assert.throws(() => parseLogoutCallback('frakio-work://auth/logout-callback?error=access_denied'), /access_denied/);
  assert.throws(() => parseLogoutCallback('https://auth/logout-callback'), /地址无效/);
});

test('buildLogoutUrl creates a Logto RP-initiated logout request', () => {
  const url = new URL(buildLogoutUrl({
    endSessionEndpoint: 'https://auth.example.com/oidc/session/end',
    clientId: 'desktop-client',
    postLogoutRedirectUri: 'frakio-work://auth/logout-callback',
    idTokenHint: 'id-token',
  }));
  assert.equal(url.pathname, '/oidc/session/end');
  assert.equal(url.searchParams.get('client_id'), 'desktop-client');
  assert.equal(url.searchParams.get('post_logout_redirect_uri'), 'frakio-work://auth/logout-callback');
  assert.equal(url.searchParams.get('id_token_hint'), 'id-token');
});

test('findAuthCallback supports cold-start and second-instance argv', () => {
  assert.equal(findAuthCallback(['/Applications/Frakio Work', '--flag', 'frakio-work://auth/callback?code=abc']), 'frakio-work://auth/callback?code=abc');
  assert.equal(findAuthCallback(['electron', '.']), '');
});

test('callbackKey identifies duplicate protocol deliveries without exposing the full URL', () => {
  assert.equal(callbackKey('frakio-work://auth/callback?code=abc&state=expected'), 'expected:abc:');
  assert.equal(callbackKey('http://127.0.0.1:54321/auth/callback?code=abc&state=expected'), 'expected:abc:');
  assert.equal(callbackKey('frakio-work://auth/callback?error=access_denied&state=expected'), 'expected::access_denied');
  assert.equal(callbackKey('https://auth/callback?code=abc&state=expected'), '');
});

test('callbackState extracts only valid desktop authorization transactions', () => {
  assert.equal(callbackState('frakio-work://auth/callback?code=abc&state=expected'), 'expected');
  assert.equal(callbackState('http://127.0.0.1:54321/auth/callback?code=abc&state=expected'), 'expected');
  assert.equal(callbackState('https://auth/callback?code=abc&state=expected'), '');
  assert.equal(callbackState('not-a-url'), '');
});

test('isPendingAuthValid rejects expired, future, and malformed transactions', () => {
  const now = 1_000_000;
  assert.equal(isPendingAuthValid({ verifier: 'v', state: 's', createdAt: now }, now), true);
  assert.equal(isPendingAuthValid({ verifier: 'v', state: 's', createdAt: now - AUTH_PENDING_MAX_AGE_MS }, now), true);
  assert.equal(isPendingAuthValid({ verifier: 'v', state: 's', createdAt: now - AUTH_PENDING_MAX_AGE_MS - 1 }, now), false);
  assert.equal(isPendingAuthValid({ verifier: 'v', state: 's', createdAt: now + 1 }, now), false);
  assert.equal(isPendingAuthValid({ verifier: '', state: 's', createdAt: now }, now), false);
});

test('canRestoreAuthSession accepts a live access token without requiring refresh support', () => {
  const now = 1_000_000;
  assert.equal(canRestoreAuthSession({ accessToken: 'access', refreshToken: '', expiresAt: now + 1, user: { sub: 'user-1' } }, now), true);
  assert.equal(canRestoreAuthSession({ accessToken: 'access', refreshToken: '', expiresAt: now, user: { sub: 'user-1' } }, now), false);
  assert.equal(canRestoreAuthSession({ accessToken: 'access', refreshToken: 'refresh', expiresAt: now - 1, user: { sub: 'user-1' } }, now), true);
  assert.equal(canRestoreAuthSession({ accessToken: '', refreshToken: 'refresh', expiresAt: now + 1, user: { sub: 'user-1' } }, now), false);
});

test('concurrent business requests share one rotating token refresh', async () => {
  let state = { generation: 7, session: { accessToken: 'access-old', refreshToken: 'refresh-old', idToken: 'id-old', expiresAt: 1, user: { sub: 'user-1' } } };
  let requestCount = 0;
  let saveCount = 0;
  let businessCount = 0;
  let resolveRefresh;
  const diagnostics = [];
  const coordinator = createAuthSessionRefreshCoordinator({
    getSnapshot: () => state,
    now: () => 10_000,
    requestRefresh: async () => {
      requestCount += 1;
      return new Promise((resolve) => { resolveRefresh = resolve; });
    },
    onRefreshed: (session) => { state = { ...state, session }; saveCount += 1; },
    onPermanentFailure: () => { state = { ...state, session: null }; },
    onTransientFailure: () => {},
    onDiagnostic: (detail) => diagnostics.push(detail),
  });
  const runBusinessRequest = async () => {
    await coordinator.refreshIfNeeded();
    businessCount += 1;
    return state.session.accessToken;
  };
  const pending = [runBusinessRequest(), runBusinessRequest(), runBusinessRequest()];
  await Promise.resolve();
  assert.equal(requestCount, 1);
  assert.equal(coordinator.hasRefreshInFlight(), true);
  resolveRefresh({ access_token: 'access-new', refresh_token: 'refresh-new', id_token: 'id-new', expires_in: 1800 });
  assert.deepEqual(await Promise.all(pending), ['access-new', 'access-new', 'access-new']);
  assert.equal(requestCount, 1);
  assert.equal(saveCount, 1);
  assert.equal(businessCount, 3);
  assert.equal(state.session.refreshToken, 'refresh-new');
  assert.equal(state.session.expiresAt, 1_810_000);
  assert.equal(coordinator.hasRefreshInFlight(), false);
  assert.doesNotMatch(JSON.stringify(diagnostics), /access-old|access-new|refresh-old|refresh-new|id-old|id-new/);
});

test('temporary refresh failures preserve the login and allow a later retry', async (t) => {
  const failures = [
    new Error('fetch failed'),
    Object.assign(new Error('timed out'), { name: 'AbortError' }),
    Object.assign(new Error('rate limited'), { status: 429, oauthError: 'temporarily_unavailable' }),
    Object.assign(new Error('server failed'), { status: 503, oauthError: 'server_error' }),
    Object.assign(new Error('invalid payload'), { status: 200, oauthError: 'invalid_response' }),
  ];
  for (const [index, failure] of failures.entries()) await t.test(`temporary failure ${index + 1}`, async () => {
    let state = { generation: 1, session: { accessToken: 'access-old', refreshToken: 'refresh-old', expiresAt: 1, user: { sub: 'user-1' } } };
    let requestCount = 0;
    let transientCount = 0;
    let permanentCount = 0;
    const coordinator = createAuthSessionRefreshCoordinator({
      getSnapshot: () => state,
      now: () => 10_000,
      requestRefresh: async () => {
        requestCount += 1;
        if (requestCount === 1) throw failure;
        return { access_token: 'access-new', expires_in: 3600 };
      },
      onRefreshed: (session) => { state = { ...state, session }; },
      onPermanentFailure: () => { permanentCount += 1; state = { ...state, session: null }; },
      onTransientFailure: () => { transientCount += 1; },
    });
    assert.equal((await coordinator.refreshIfNeeded()).status, 'temporary_failure');
    assert.equal(state.session.accessToken, 'access-old');
    assert.equal(state.session.refreshToken, 'refresh-old');
    assert.equal(transientCount, 1);
    assert.equal(permanentCount, 0);
    assert.equal((await coordinator.refreshIfNeeded()).status, 'refreshed');
    assert.equal(requestCount, 2);
    assert.equal(state.session.accessToken, 'access-new');
  });
});

test('missing or revoked refresh tokens require a new login', async (t) => {
  await t.test('missing refresh token', async () => {
    let state = { generation: 1, session: { accessToken: 'access-old', refreshToken: '', expiresAt: 1, user: { sub: 'user-1' } } };
    let requestCount = 0;
    const coordinator = createAuthSessionRefreshCoordinator({
      getSnapshot: () => state,
      now: () => 10_000,
      requestRefresh: async () => { requestCount += 1; return {}; },
      onRefreshed: () => {},
      onPermanentFailure: () => { state = { ...state, session: null }; },
      onTransientFailure: () => {},
    });
    assert.equal((await coordinator.refreshIfNeeded()).status, 'reauth_required');
    assert.equal(requestCount, 0);
    assert.equal(state.session, null);
  });
  for (const oauthError of ['invalid_grant', 'invalid_token', 'refresh_token_revoked']) await t.test(oauthError, async () => {
    let state = { generation: 1, session: { accessToken: 'access-old', refreshToken: 'refresh-old', expiresAt: 1, user: { sub: 'user-1' } } };
    const coordinator = createAuthSessionRefreshCoordinator({
      getSnapshot: () => state,
      now: () => 10_000,
      requestRefresh: async () => { throw Object.assign(new Error('rejected'), { status: 400, oauthError }); },
      onRefreshed: () => {},
      onPermanentFailure: () => { state = { ...state, session: null }; },
      onTransientFailure: () => {},
    });
    assert.equal((await coordinator.refreshIfNeeded()).status, 'reauth_required');
    assert.equal(state.session, null);
  });
});

test('a refresh result cannot overwrite a logout or account switch', async () => {
  let state = { generation: 3, session: { accessToken: 'access-old', refreshToken: 'refresh-old', expiresAt: 1, user: { sub: 'user-1' } } };
  let resolveRefresh;
  let saveCount = 0;
  let clearCount = 0;
  const coordinator = createAuthSessionRefreshCoordinator({
    getSnapshot: () => state,
    now: () => 10_000,
    requestRefresh: async () => new Promise((resolve) => { resolveRefresh = resolve; }),
    onRefreshed: (session) => { saveCount += 1; state = { ...state, session }; },
    onPermanentFailure: () => { clearCount += 1; state = { ...state, session: null }; },
    onTransientFailure: () => {},
  });
  const pending = coordinator.refreshIfNeeded();
  await Promise.resolve();
  state = { generation: 4, session: null };
  resolveRefresh({ access_token: 'stale-access', refresh_token: 'stale-refresh', expires_in: 3600 });
  assert.equal((await pending).status, 'stale');
  assert.equal(state.session, null);
  assert.equal(saveCount, 0);
  assert.equal(clearCount, 0);
});

test('refresh failure classification only expires explicit token revocations', () => {
  assert.equal(refreshFailureDetails({ oauthError: 'invalid_grant', status: 400 }).permanent, true);
  assert.equal(refreshFailureDetails({ oauthError: 'invalid_token', status: 401 }).permanent, true);
  assert.equal(refreshFailureDetails({ oauthError: 'server_error', status: 503 }).permanent, false);
  assert.equal(refreshFailureDetails({ oauthError: 'temporarily_unavailable', status: 429 }).permanent, false);
  assert.equal(refreshFailureDetails(new Error('offline')).permanent, false);
});

test('authRevocationTarget prefers refresh tokens and falls back to access tokens', () => {
  assert.deepEqual(authRevocationTarget({ refreshToken: 'refresh', accessToken: 'access' }), { token: 'refresh', tokenTypeHint: 'refresh_token' });
  assert.deepEqual(authRevocationTarget({ refreshToken: '', accessToken: 'access' }), { token: 'access', tokenTypeHint: 'access_token' });
  assert.deepEqual(authRevocationTarget(null), { token: '', tokenTypeHint: 'access_token' });
});

test('authPromptForMode requests consent so offline access returns a refresh token', () => {
  assert.equal(authPromptForMode('switch'), 'consent');
  assert.equal(authPromptForMode('login'), 'consent');
  assert.equal(authPromptForMode(), 'consent');
  assert.equal(authPromptForMode('unsupported'), '');
});

test('toPublicAuthState exposes identity but never credentials', () => {
  const state = toPublicAuthState({
    session: { accessToken: 'access-secret', refreshToken: 'refresh-secret', expiresAt: 123, user: { sub: 'user-1', name: 'Mads', email: 'mads@example.com', privateClaim: 'secret' } },
  });
  assert.deepEqual(state, { status: 'authenticated', user: { sub: 'user-1', username: '', name: 'Mads', email: 'mads@example.com', avatar: '' }, error: '' });
  assert.doesNotMatch(JSON.stringify(state), /access-secret|refresh-secret|privateClaim/);
  assert.equal(toPublicAuthState({ pending: { state: 's' } }).status, 'connecting');
  assert.deepEqual(toPublicAuthState({ error: '登录失败' }), { status: 'local', user: null, error: '登录失败' });
});

test('toPublicAuthState hides the previous identity while switching accounts', () => {
  const state = toPublicAuthState({
    switching: true,
    session: { accessToken: 'secret', user: { sub: 'user-a', name: 'User A' } },
  });
  assert.deepEqual(state, { status: 'connecting', user: null, error: '' });
});
