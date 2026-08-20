const { createHash, randomBytes } = require('node:crypto');

const AUTH_PENDING_MAX_AGE_MS = 10 * 60 * 1000;
const AUTH_REFRESH_WINDOW_MS = 60 * 1000;
const PERMANENT_REFRESH_ERRORS = new Set(['invalid_grant', 'invalid_token', 'refresh_token_revoked', 'revoked_token']);

function createPkce() {
  const verifier = randomBytes(48).toString('base64url');
  return {
    verifier,
    challenge: createHash('sha256').update(verifier).digest('base64url'),
    state: randomBytes(24).toString('base64url'),
  };
}

function sameCallbackTarget(actual, expected) {
  return actual.protocol === expected.protocol
    && actual.hostname === expected.hostname
    && actual.port === expected.port
    && actual.pathname === expected.pathname
    && !actual.username
    && !actual.password;
}

function parseAuthCallback(callbackUrl, expectedState, expectedRedirectUri = 'frakio-work://auth/callback') {
  const parsed = new URL(String(callbackUrl || ''));
  const expected = new URL(String(expectedRedirectUri || ''));
  if (!sameCallbackTarget(parsed, expected)) {
    throw new Error('Logto 登录回调地址无效。');
  }
  const state = parsed.searchParams.get('state') || '';
  const code = parsed.searchParams.get('code') || '';
  if (!expectedState || state !== expectedState) throw new Error('Logto 登录状态校验失败。');
  const providerError = parsed.searchParams.get('error_description') || parsed.searchParams.get('error');
  if (providerError) {
    const error = new Error(providerError);
    error.authCallbackTerminal = true;
    throw error;
  }
  if (!code) throw new Error('Logto 登录回调缺少授权码。');
  return { code, state };
}

function isLogoutCallback(callbackUrl) {
  try {
    const parsed = new URL(String(callbackUrl || ''));
    return parsed.protocol === 'frakio-work:' && parsed.hostname === 'auth' && parsed.pathname === '/logout-callback';
  } catch {
    return false;
  }
}

function parseLogoutCallback(callbackUrl) {
  if (!isLogoutCallback(callbackUrl)) throw new Error('Logto 登出回调地址无效。');
  const parsed = new URL(String(callbackUrl));
  const error = parsed.searchParams.get('error_description') || parsed.searchParams.get('error');
  if (error) throw new Error(error);
  return { ok: true };
}

function buildLogoutUrl({ endSessionEndpoint, clientId, postLogoutRedirectUri, idTokenHint = '' } = {}) {
  const url = new URL(String(endSessionEndpoint || ''));
  url.searchParams.set('client_id', String(clientId || ''));
  if (postLogoutRedirectUri) url.searchParams.set('post_logout_redirect_uri', String(postLogoutRedirectUri));
  if (idTokenHint) url.searchParams.set('id_token_hint', String(idTokenHint));
  return url.toString();
}

function findAuthCallback(argv) {
  return (Array.isArray(argv) ? argv : []).find((value) => String(value).startsWith('frakio-work://')) || '';
}

function isSupportedAuthCallback(parsed) {
  const legacy = parsed.protocol === 'frakio-work:' && parsed.hostname === 'auth' && parsed.pathname === '/callback';
  const loopback = parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' && Boolean(parsed.port) && parsed.pathname === '/auth/callback';
  return legacy || loopback;
}

function callbackKey(callbackUrl) {
  try {
    const parsed = new URL(String(callbackUrl || ''));
    if (!isSupportedAuthCallback(parsed)) return '';
    return `${parsed.searchParams.get('state') || ''}:${parsed.searchParams.get('code') || ''}:${parsed.searchParams.get('error') || ''}`;
  } catch {
    return '';
  }
}

function callbackState(callbackUrl) {
  try {
    const parsed = new URL(String(callbackUrl || ''));
    if (!isSupportedAuthCallback(parsed)) return '';
    return parsed.searchParams.get('state') || '';
  } catch {
    return '';
  }
}

function isPendingAuthValid(pending, now = Date.now()) {
  return Boolean(
    pending?.verifier
    && pending?.state
    && Number.isFinite(Number(pending.createdAt))
    && now >= Number(pending.createdAt)
    && now - Number(pending.createdAt) <= AUTH_PENDING_MAX_AGE_MS,
  );
}

function canRestoreAuthSession(session, now = Date.now()) {
  if (!session?.accessToken || !session?.user?.sub) return false;
  if (session.refreshToken) return true;
  return Number.isFinite(Number(session.expiresAt)) && Number(session.expiresAt) > now;
}

function refreshFailureDetails(error) {
  const oauthError = String(error?.oauthError || error?.code || '').trim().toLowerCase();
  const status = Number(error?.status || 0) || 0;
  return {
    oauthError,
    status,
    permanent: PERMANENT_REFRESH_ERRORS.has(oauthError),
  };
}

function normalizedExpiresInSeconds(value) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 3600;
}

function createAuthSessionRefreshCoordinator({
  getSnapshot,
  requestRefresh,
  onRefreshed,
  onPermanentFailure,
  onTransientFailure,
  onDiagnostic = () => {},
  now = () => Date.now(),
  refreshWindowMs = AUTH_REFRESH_WINDOW_MS,
} = {}) {
  let inFlight = null;

  function snapshotStillCurrent(expected) {
    const current = getSnapshot?.() || {};
    return Number(current.generation || 0) === expected.generation
      && String(current.session?.user?.sub || '') === expected.userSub
      && String(current.session?.refreshToken || '') === expected.refreshToken;
  }

  async function performRefresh(expected) {
    const { session } = expected;
    if (!expected.refreshToken) {
      if (snapshotStillCurrent(expected)) onPermanentFailure?.('登录已过期，请重新登录。');
      onDiagnostic({ event: 'refresh-failed', category: 'permanent', oauthError: 'missing_refresh_token', status: 0, requiresReauth: true });
      return { status: 'reauth_required' };
    }

    onDiagnostic({ event: 'refresh-start', hasRefreshToken: true, expiresAt: Number(session.expiresAt || 0) });
    try {
      const tokens = await requestRefresh(expected.refreshToken);
      if (!tokens?.access_token) {
        const error = new Error('Logto 刷新响应缺少 access token。');
        error.oauthError = 'invalid_response';
        throw error;
      }
      if (!snapshotStillCurrent(expected)) {
        onDiagnostic({ event: 'refresh-stale' });
        return { status: 'stale' };
      }
      const nextSession = {
        ...session,
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token || expected.refreshToken,
        idToken: tokens.id_token || session.idToken || '',
        expiresAt: now() + normalizedExpiresInSeconds(tokens.expires_in) * 1000,
      };
      onRefreshed?.(nextSession);
      onDiagnostic({
        event: 'refresh-success',
        expiresAt: nextSession.expiresAt,
        rotatedRefreshToken: Boolean(tokens.refresh_token && tokens.refresh_token !== expected.refreshToken),
      });
      return { status: 'refreshed', session: nextSession };
    } catch (error) {
      if (!snapshotStillCurrent(expected)) {
        onDiagnostic({ event: 'refresh-stale' });
        return { status: 'stale' };
      }
      const details = refreshFailureDetails(error);
      if (details.permanent) {
        onPermanentFailure?.('登录已过期，请重新登录。');
        onDiagnostic({ event: 'refresh-failed', category: 'permanent', ...details, requiresReauth: true });
        return { status: 'reauth_required', error };
      }
      onTransientFailure?.('登录续期暂时不可用，Cloud 功能会自动重试。');
      onDiagnostic({ event: 'refresh-failed', category: 'transient', ...details, requiresReauth: false });
      return { status: 'temporary_failure', error };
    }
  }

  async function refreshIfNeeded() {
    const snapshot = getSnapshot?.() || {};
    const session = snapshot.session;
    if (!session?.accessToken || !session?.user?.sub) return { status: 'unauthenticated' };
    if (Number(session.expiresAt || 0) > now() + refreshWindowMs) return { status: 'valid', session };
    if (inFlight) return inFlight;
    const expected = {
      generation: Number(snapshot.generation || 0),
      userSub: String(session.user.sub),
      refreshToken: String(session.refreshToken || ''),
      session,
    };
    inFlight = performRefresh(expected).finally(() => { inFlight = null; });
    return inFlight;
  }

  return {
    refreshIfNeeded,
    hasRefreshInFlight: () => Boolean(inFlight),
  };
}

function authRevocationTarget(session) {
  if (session?.refreshToken) return { token: String(session.refreshToken), tokenTypeHint: 'refresh_token' };
  if (session?.accessToken) return { token: String(session.accessToken), tokenTypeHint: 'access_token' };
  return { token: '', tokenTypeHint: 'access_token' };
}

function authPromptForMode(mode = 'login') {
  return mode === 'login' || mode === 'switch' ? 'consent' : '';
}

function toPublicAuthState({ session, pending, switching = false, error = '' } = {}) {
  const publicError = String(error || '');
  if (switching) return { status: 'connecting', user: null, error: publicError };
  if (session?.user?.sub) {
    const user = session.user;
    return {
      status: 'authenticated',
      user: {
        sub: String(user.sub),
        username: String(user.username || ''),
        name: String(user.name || ''),
        email: String(user.email || ''),
        avatar: String(user.avatar || ''),
      },
      error: publicError,
    };
  }
  return { status: pending ? 'connecting' : 'local', user: null, error: publicError };
}

module.exports = { AUTH_PENDING_MAX_AGE_MS, AUTH_REFRESH_WINDOW_MS, authPromptForMode, authRevocationTarget, buildLogoutUrl, callbackKey, callbackState, canRestoreAuthSession, createAuthSessionRefreshCoordinator, createPkce, findAuthCallback, isLogoutCallback, isPendingAuthValid, parseAuthCallback, parseLogoutCallback, refreshFailureDetails, toPublicAuthState };
