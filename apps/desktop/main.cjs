const { app, BrowserWindow, Menu, dialog, ipcMain, nativeTheme, shell, safeStorage } = require('electron');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { isAllowedExternalUrl } = require('./external-url.cjs');
const { electronNodeExecutable: resolveElectronNodeExecutable } = require('./platform-paths.cjs');
const { closeActionForState, closeNoticeForPlatform, restoreWindow } = require('./window-lifecycle.cjs');
const { applyAppearance, appearanceState } = require('./appearance.cjs');
const { desktopRuntimeTarget } = require('./dev-runtime.cjs');
const { createDesktopUpdateService } = require('./desktop-update.cjs');
const { guardProcessOutput } = require('./stdio-guard.cjs');
const { installBrowserWebviewSecurity, registerBrowserWebviewIpc } = require('./browser-webview.cjs');
const { createBrowserBroker, registerBrowserBrokerIpc } = require('./browser-broker.cjs');
const { authPromptForMode, authRevocationTarget, buildLogoutUrl, callbackKey, callbackState, canRestoreAuthSession, createAuthSessionRefreshCoordinator, createPkce, findAuthCallback, isLogoutCallback, isPendingAuthValid, parseAuthCallback, parseLogoutCallback, toPublicAuthState } = require('./desktop-auth.cjs');
const { createAuthLoopbackServer } = require('./desktop-auth-loopback.cjs');
const { cloudAuthorizationParams, cloudTokenResourceParams, createCloudClient, createPublicCloudClient, createCloudProxy } = require('./desktop-cloud.cjs');
const { createPublicCloudCatalog } = require('./public-cloud-catalog.cjs');

const APP_NAME = 'Frakio Work';
const DEFAULT_PORT = 8787;
const HEALTH_TIMEOUT_MS = 45000;
const HEALTH_INTERVAL_MS = 500;
const desktopLaunchId = randomUUID();
const desktopLaunchStartedAt = Date.now();

let mainWindow = null;
let apiProcess = null;
let apiPort = DEFAULT_PORT;
let apiUrl = `http://127.0.0.1:${DEFAULT_PORT}`;
let lastHealthDiagnostic = null;
let rendererUrl = apiUrl;
let quitting = false;
let startupError = '';
let startingPromise = null;
let closeNoticeShown = false;
let desktopUpdateService = null;
let cloudProxy = null;
let cloudProxyInfo = null;
installBrowserWebviewSecurity(() => mainWindow);
registerBrowserWebviewIpc(ipcMain, () => mainWindow);

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();

const userHome = String(process.env.FRAKIO_WORK_HOME || '').trim() || path.join(os.homedir(), '.frakio-work');
const logsDir = path.join(userHome, 'logs');
const desktopLogPath = path.join(logsDir, 'desktop.log');
const apiLogPath = path.join(logsDir, 'api.log');
const managedServicePath = path.join(userHome, 'runtime', 'service.json');
const browserBroker = createBrowserBroker({ home: userHome, getWindow: () => mainWindow });
registerBrowserBrokerIpc(ipcMain, browserBroker);
const desktopSessionSecretPath = path.join(userHome, 'runtime', 'desktop-session-secret');
const SERVICE_PROTOCOL = 2;
const AUTH_ENDPOINT = 'https://auth.frakio.com';
const AUTH_CLIENT_ID = '1a5s6n6oa6luffyguii9g';
const AUTH_LEGACY_REDIRECT_URI = 'frakio-work://auth/callback';
const AUTH_LOGOUT_REDIRECT_URI = 'frakio-work://auth/logout-callback';
const AUTH_END_SESSION_ENDPOINT = `${AUTH_ENDPOINT}/oidc/session/end`;
const AUTH_LOGOUT_TIMEOUT_MS = 2 * 60 * 1000;
const AUTH_REFRESH_TIMEOUT_MS = 15 * 1000;
const AUTH_SESSION_PATH = path.join(userHome, 'runtime', 'auth-session.bin');
const AUTH_PENDING_PATH = path.join(userHome, 'runtime', 'auth-pending.bin');
const CLOUD_BASE_URL = String(process.env.FRAKIO_CLOUD_API_URL || 'https://api.frakio.com').replace(/\/$/, '');
const CLOUD_SESSION_PATH = path.join(userHome, 'runtime', 'cloud-session.json');
const PUBLIC_CLOUD_MODELS_PATH = path.join(userHome, 'runtime', 'public-cloud-models.json');
let authSession = null;
let authPending = null;
let authError = '';
let authSwitching = false;
let authGeneration = 0;
let authPendingTimer = null;
let authLogoutTimer = null;
let authLoopbackServer = null;
let pendingAuthCallback = '';
let activeAuthCallbackKey = '';
let activeAuthCallbackPromise = null;
let completedAuthCallbackKey = '';
let completedLogoutCallbackKey = '';

pendingAuthCallback = findAuthCallback(process.argv);

if (process.defaultApp && process.argv[1]) app.setAsDefaultProtocolClient('frakio-work', process.execPath, [path.resolve(process.argv[1])]);
else app.setAsDefaultProtocolClient('frakio-work');

app.on('open-url', (event, url) => {
  event.preventDefault();
  pendingAuthCallback = String(url || '');
  if (app.isReady()) {
    handleProtocolCallback(pendingAuthCallback);
    showOrLoadMainWindow();
  }
});

function ensureLogsDir() {
  fs.mkdirSync(logsDir, { recursive: true });
}

function writeDesktopLog(message) {
  try {
    ensureLogsDir();
    fs.appendFileSync(desktopLogPath, `[${new Date().toISOString()}] ${message}\n`);
  } catch {}
}

function appendApiLog(chunk) {
  try {
    ensureLogsDir();
    fs.appendFileSync(apiLogPath, chunk);
  } catch {}
}

function authPublicState() {
  return toPublicAuthState({ session: authSession, pending: authPending, switching: authSwitching, error: authError });
}

function broadcastAuthState() {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('frakio:auth-state-changed', authPublicState());
  }
}

function saveAuthSession() {
  if (!authSession || !safeStorage.isEncryptionAvailable()) return false;
  fs.mkdirSync(path.dirname(AUTH_SESSION_PATH), { recursive: true });
  const encrypted = safeStorage.encryptString(JSON.stringify(authSession));
  fs.writeFileSync(AUTH_SESSION_PATH, encrypted);
  return true;
}

function savePendingAuth() {
  if (!authPending || !safeStorage.isEncryptionAvailable()) return false;
  fs.mkdirSync(path.dirname(AUTH_PENDING_PATH), { recursive: true });
  fs.writeFileSync(AUTH_PENDING_PATH, safeStorage.encryptString(JSON.stringify(authPending)));
  return true;
}

function schedulePendingAuthExpiry() {
  if (authPendingTimer) clearTimeout(authPendingTimer);
  authPendingTimer = null;
  if (!authPending) return;
  const remaining = Math.max(0, 10 * 60 * 1000 - (Date.now() - Number(authPending.createdAt || 0)));
  authPendingTimer = setTimeout(() => {
    if (!authPending || isPendingAuthValid(authPending)) return;
    clearPendingAuth();
    authSwitching = false;
    authError = '登录请求已超时，请重新登录。';
    broadcastAuthState();
  }, remaining + 25);
  authPendingTimer.unref?.();
}

function loadPendingAuth() {
  if (authPending || !safeStorage.isEncryptionAvailable()) return;
  try {
    authPending = JSON.parse(safeStorage.decryptString(fs.readFileSync(AUTH_PENDING_PATH)));
    if (!isPendingAuthValid(authPending) || String(authPending.redirectUri || '').startsWith('http://127.0.0.1:')) clearPendingAuth();
    else schedulePendingAuthExpiry();
  } catch { clearPendingAuth(); }
}

function closeAuthLoopbackServer() {
  const activeServer = authLoopbackServer;
  authLoopbackServer = null;
  if (!activeServer) return Promise.resolve();
  return activeServer.close().catch((error) => {
    writeDesktopLog(`Local auth callback shutdown failed: ${error?.message || error}`);
  });
}

function clearPendingAuth() {
  authPending = null;
  if (authPendingTimer) clearTimeout(authPendingTimer);
  authPendingTimer = null;
  void closeAuthLoopbackServer();
  try { fs.rmSync(AUTH_PENDING_PATH, { force: true }); } catch {}
}

function clearAuthLogoutTimer() {
  if (authLogoutTimer) clearTimeout(authLogoutTimer);
  authLogoutTimer = null;
}

function scheduleAuthLogoutTimeout() {
  clearAuthLogoutTimer();
  authLogoutTimer = setTimeout(() => {
    if (!authSwitching) return;
    authSwitching = false;
    authError = '切换账号已超时，已保留当前账号。';
    broadcastAuthState();
  }, AUTH_LOGOUT_TIMEOUT_MS);
  authLogoutTimer.unref?.();
}

function clearAuthSession() {
  authSession = null;
  try { fs.rmSync(AUTH_SESSION_PATH, { force: true }); } catch {}
  broadcastAuthState();
}

function loadAuthSession() {
  if (!safeStorage.isEncryptionAvailable()) return;
  try {
    const encrypted = fs.readFileSync(AUTH_SESSION_PATH);
    authSession = JSON.parse(safeStorage.decryptString(encrypted));
    if (!canRestoreAuthSession(authSession)) {
      authSession = null;
      try { fs.rmSync(AUTH_SESSION_PATH, { force: true }); } catch {}
    } else {
      writeAuthSessionDiagnostic('Restored Logto session', authSession);
    }
  } catch { authSession = null; }
}

function authUrlWithParams(params) {
  const url = new URL('/oidc/auth', `${AUTH_ENDPOINT}/`);
  Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, value));
  return url.toString();
}

async function startPkceLogin(mode = 'login') {
  try {
    authError = '';
    const switching = mode === 'switch';
    if (switching && !authSwitching) {
      // Invalidate the old Cloud session before opening the account picker.
      // The previous token is retained only in memory until this process exits;
      // no new Cloud request may use it during the transition.
      authSwitching = true;
      authGeneration += 1;
      broadcastAuthState();
    }
    await closeAuthLoopbackServer();
    clearPendingAuth();
    if (!safeStorage.isEncryptionAvailable()) throw new Error('系统安全存储不可用，暂时无法登录。');
    const { verifier, challenge, state } = createPkce();
    authLoopbackServer = await createAuthLoopbackServer({
      onCallback: async (callbackUrl) => {
        await handleAuthCallback(callbackUrl);
        showOrLoadMainWindow();
      },
    });
    const redirectUri = authLoopbackServer.redirectUri;
    authPending = { verifier, state, redirectUri, createdAt: Date.now() };
    if (!savePendingAuth()) throw new Error('系统安全存储不可用，无法开始登录。');
    schedulePendingAuthExpiry();
    const prompt = authPromptForMode(mode);
    const url = authUrlWithParams({
      client_id: AUTH_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: 'code',
      ...(prompt ? { prompt } : {}),
      ...cloudAuthorizationParams(),
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
    });
    if (!isAllowedExternalUrl(url)) throw new Error('登录地址未通过安全校验。');
    broadcastAuthState();
    await shell.openExternal(url);
    return { ok: true };
  } catch (error) {
    clearPendingAuth();
    if (mode === 'switch') authSwitching = false;
    authError = String(error?.message || '无法打开登录页面。');
    broadcastAuthState();
    throw error;
  }
}

async function startAuthLogin(mode = 'login') {
  if (mode !== 'switch' || !authSession?.user?.sub) return startPkceLogin(mode);
  try {
    authError = '';
    authSwitching = true;
    authGeneration += 1;
    completedLogoutCallbackKey = '';
    scheduleAuthLogoutTimeout();
    broadcastAuthState();
    const url = buildLogoutUrl({
      endSessionEndpoint: AUTH_END_SESSION_ENDPOINT,
      clientId: AUTH_CLIENT_ID,
      postLogoutRedirectUri: AUTH_LOGOUT_REDIRECT_URI,
    });
    if (!isAllowedExternalUrl(url)) throw new Error('登出地址未通过安全校验。');
    await shell.openExternal(url);
    return { ok: true };
  } catch (error) {
    clearAuthLogoutTimer();
    authSwitching = false;
    authError = String(error?.message || '无法打开账号切换页面。');
    broadcastAuthState();
    throw error;
  }
}

async function exchangeAuthCode(code, verifier, redirectUri) {
  const response = await fetch(new URL('/oidc/token', `${AUTH_ENDPOINT}/`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    signal: AbortSignal.timeout(AUTH_REFRESH_TIMEOUT_MS),
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: AUTH_CLIENT_ID, redirect_uri: redirectUri, code, code_verifier: verifier, ...cloudTokenResourceParams() }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error_description || payload.error || `Logto 登录失败（${response.status}）。`);
  return payload;
}

async function requestLogtoTokenRefresh(refreshToken) {
  const response = await fetch(new URL('/oidc/token', `${AUTH_ENDPOINT}/`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    signal: AbortSignal.timeout(AUTH_REFRESH_TIMEOUT_MS),
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: AUTH_CLIENT_ID, refresh_token: refreshToken, ...cloudTokenResourceParams() }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error_description || payload.error || 'Logto 登录续期失败。');
    error.status = response.status;
    error.oauthError = String(payload.error || '');
    throw error;
  }
  return payload;
}

function writeAuthRefreshDiagnostic(detail) {
  if (detail.event === 'refresh-start') {
    writeDesktopLog(`Logto token refresh started: hasRefreshToken=${detail.hasRefreshToken === true} accessExpiresAt=${authExpiryLabel(detail.expiresAt)}`);
    return;
  }
  if (detail.event === 'refresh-success') {
    writeDesktopLog(`Logto token refresh succeeded: rotatedRefreshToken=${detail.rotatedRefreshToken === true} accessExpiresAt=${authExpiryLabel(detail.expiresAt)}`);
    return;
  }
  if (detail.event === 'refresh-stale') {
    writeDesktopLog('Ignored stale Logto token refresh result after the login session changed.');
    return;
  }
  if (detail.event === 'refresh-failed') {
    writeDesktopLog(`Logto token refresh failed: category=${detail.category || 'unknown'} oauthError=${detail.oauthError || 'none'} status=${Number(detail.status || 0)} requiresReauth=${detail.requiresReauth === true}`);
  }
}

const authSessionRefreshCoordinator = createAuthSessionRefreshCoordinator({
  getSnapshot: () => ({ session: authSession, generation: authGeneration }),
  requestRefresh: requestLogtoTokenRefresh,
  onRefreshed: (nextSession) => {
    authSession = nextSession;
    authError = '';
    if (!saveAuthSession()) writeDesktopLog('Logto token refresh succeeded in memory but the encrypted session could not be saved.');
    broadcastAuthState();
  },
  onPermanentFailure: (message) => {
    authError = message;
    clearAuthSession();
  },
  onTransientFailure: (message) => {
    authError = message;
    broadcastAuthState();
  },
  onDiagnostic: writeAuthRefreshDiagnostic,
});

async function refreshAuthSession() {
  await authSessionRefreshCoordinator.refreshIfNeeded();
  return authPublicState();
}

async function cloudAccessToken() {
  await refreshAuthSession();
  if (authSwitching) return '';
  return String(authSession?.accessToken || '');
}

const cloudClient = createCloudClient({ baseUrl: CLOUD_BASE_URL, getAccessToken: cloudAccessToken, getIdentityToken: async () => String(authSession?.idToken || '') });
const publicCloudClient = createPublicCloudClient({ baseUrl: CLOUD_BASE_URL });
const publicCloudCatalog = createPublicCloudCatalog({
  path: PUBLIC_CLOUD_MODELS_PATH,
  fetchModels: () => publicCloudClient.models(),
  onFallback: (error) => writeDesktopLog(`Frakio Cloud public model catalog failed; using cached catalog: ${error?.message || error}`),
});

async function writeCloudSession() {
  fs.mkdirSync(path.dirname(CLOUD_SESSION_PATH), { recursive: true });
  let officialModels = [];
  if (authSession?.user?.sub && cloudProxyInfo) {
    officialModels = await cloudClient.json('/v1/models').catch((error) => {
      writeDesktopLog(`Frakio Cloud model catalog failed: ${error?.message || error}`);
      const status = Number(error?.status || 0);
      if (status === 401 || status === 403) {
        authError = status === 403 ? 'Frakio Cloud 权限不足，请检查账号角色。' : 'Frakio Cloud 暂时无法验证登录状态。';
        broadcastAuthState();
      }
      return [];
    });
  }
  const descriptor = authSession?.user?.sub && cloudProxyInfo
    ? { authenticated: true, baseUrl: cloudProxyInfo.baseUrl, userSub: authSession.user.sub, models: officialModels, updatedAt: new Date().toISOString() }
    : { authenticated: false, baseUrl: cloudProxyInfo?.baseUrl || '', updatedAt: new Date().toISOString() };
  fs.writeFileSync(CLOUD_SESSION_PATH, JSON.stringify(descriptor));
}

async function startCloudProxy() {
  if (cloudProxyInfo) return cloudProxyInfo;
  cloudProxy = createCloudProxy({ client: cloudClient });
  cloudProxyInfo = await cloudProxy.start();
  await writeCloudSession();
  return cloudProxyInfo;
}

function decodeJwtPayload(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  try {
    const encoded = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '=');
    const payload = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
    return payload && typeof payload === 'object' ? payload : null;
  } catch { return null; }
}

function authExpiryLabel(value) {
  const timestamp = Number(value || 0);
  return Number.isFinite(timestamp) && timestamp > 0 ? new Date(timestamp).toISOString() : 'unknown';
}

function writeAuthSessionDiagnostic(label, session) {
  const scope = String(decodeJwtPayload(session?.accessToken)?.scope || '').trim();
  writeDesktopLog(`${label}: hasRefreshToken=${Boolean(session?.refreshToken)} accessExpiresAt=${authExpiryLabel(session?.expiresAt)} scopes=${scope || 'none'}`);
}

async function fetchAuthUser(accessToken, idToken = '') {
  const idClaims = decodeJwtPayload(idToken);
  if (idClaims?.sub) {
    return { sub: String(idClaims.sub), username: idClaims.username || idClaims.preferred_username || '', name: idClaims.name || idClaims.username || idClaims.preferred_username || '', email: idClaims.email || '', avatar: idClaims.picture || idClaims.avatar || '' };
  }
  const response = await fetch(new URL('/oidc/me', `${AUTH_ENDPOINT}/`), { headers: { Authorization: `Bearer ${accessToken}` } });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || '无法读取 Logto 用户资料。');
  return { sub: String(payload.sub || ''), username: payload.username || payload.preferred_username || '', name: payload.name || payload.username || payload.preferred_username || '', email: payload.email || '', avatar: payload.picture || payload.avatar || '' };
}

async function revokeAuthTokens(session) {
  const { token, tokenTypeHint } = authRevocationTarget(session);
  if (!token) return;
  try {
    await fetch(new URL('/oidc/token/revocation', `${AUTH_ENDPOINT}/`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token, token_type_hint: tokenTypeHint, client_id: AUTH_CLIENT_ID }),
    });
  } catch (error) {
    writeDesktopLog(`Logto token revocation failed: ${error?.message || error}`);
  }
}

async function completeAuthCallback(callbackUrl) {
  loadPendingAuth();
  if (!authPending) throw new Error('登录请求已失效，请重新登录。');
  const redirectUri = authPending.redirectUri || AUTH_LEGACY_REDIRECT_URI;
  const { code } = parseAuthCallback(callbackUrl, authPending.state, redirectUri);
  const pending = authPending;
  clearPendingAuth();
  const tokens = await exchangeAuthCode(code, pending.verifier, redirectUri);
  const user = await fetchAuthUser(tokens.access_token, tokens.id_token);
  if (!user.sub) throw new Error('Logto 未返回用户身份。');
  const previousSession = authSwitching ? authSession : null;
  clearAuthLogoutTimer();
  authSession = { accessToken: tokens.access_token, refreshToken: tokens.refresh_token || '', idToken: tokens.id_token || '', expiresAt: Date.now() + Number(tokens.expires_in || 3600) * 1000, user };
  authSwitching = false;
  authGeneration += 1;
  writeAuthSessionDiagnostic('Received Logto session', authSession);
  if (!saveAuthSession()) throw new Error('系统安全存储不可用，无法保存登录状态。');
  authError = '';
  if (previousSession) await revokeAuthTokens(previousSession);
  await writeCloudSession();
  broadcastAuthState();
}

async function handleAuthCallback(callbackUrl) {
  pendingAuthCallback = String(callbackUrl || '');
  const key = callbackKey(pendingAuthCallback);
  if (key && key === activeAuthCallbackKey && activeAuthCallbackPromise) return activeAuthCallbackPromise;
  if (key && key === completedAuthCallbackKey) return { ok: true, duplicate: true };
  loadPendingAuth();
  const incomingState = callbackState(pendingAuthCallback);
  if (authPending?.state && incomingState && incomingState !== authPending.state) {
    writeDesktopLog('Ignored stale Logto auth callback for a different authorization transaction.');
    throw new Error('Logto 登录状态校验失败。');
  }
  if (!authPending && authSession?.user?.sub) {
    writeDesktopLog('Ignored stale Logto auth callback after successful login.');
    return { ok: true, duplicate: true };
  }
  activeAuthCallbackKey = key;
  const operation = (async () => {
    try {
      await completeAuthCallback(pendingAuthCallback);
      completedAuthCallbackKey = key;
      pendingAuthCallback = '';
      return { ok: true };
    } catch (error) {
      authSwitching = false;
      if (error?.authCallbackTerminal) clearPendingAuth();
      if (authSession?.user?.sub) {
        const message = String(error?.message || '切换账号失败。');
        writeDesktopLog(`Logto account switch failed; retained the current session: ${message}`);
        pendingAuthCallback = '';
        authError = `切换账号失败，已保留当前账号：${message}`;
        broadcastAuthState();
        throw error;
      }
      writeDesktopLog(`Logto auth callback failed: ${error?.message || error}`);
      authError = String(error?.message || '登录失败，请重试。');
      broadcastAuthState();
      throw error;
    } finally {
      if (activeAuthCallbackKey === key) {
        activeAuthCallbackKey = '';
        activeAuthCallbackPromise = null;
      }
    }
  })();
  activeAuthCallbackPromise = operation;
  return operation;
}

function handleLogoutCallback(callbackUrl) {
  const key = String(callbackUrl || '');
  if (!authSwitching || !key || key === completedLogoutCallbackKey) return;
  completedLogoutCallbackKey = key;
  try {
    parseLogoutCallback(callbackUrl);
  } catch (error) {
    clearAuthLogoutTimer();
    authSwitching = false;
    authError = `账号切换未完成，已保留当前账号：${String(error?.message || '登出失败。')}`;
    broadcastAuthState();
    return;
  }
  clearAuthLogoutTimer();
  void startPkceLogin('switch').catch((error) => {
    authSwitching = false;
    authError = `账号切换未完成，已保留当前账号：${String(error?.message || '无法重新登录。')}`;
    broadcastAuthState();
  });
}

function handleProtocolCallback(callbackUrl) {
  if (isLogoutCallback(callbackUrl)) handleLogoutCallback(callbackUrl);
  else void handleAuthCallback(callbackUrl).catch(() => {});
}

async function revokeAndClearAuthSession() {
  const previousSession = authSession;
  clearPendingAuth();
  clearAuthLogoutTimer();
  authError = '';
  authSwitching = false;
  authGeneration += 1;
  clearAuthSession();
  await writeCloudSession();
  await revokeAuthTokens(previousSession);
  return { ok: true };
}

// Electron inherits the launcher's stdout/stderr. Those pipes can disappear
// after Finder, a shell, or a test runner detaches. Keep diagnostics in the
// desktop log instead of letting Node turn a later warning into a fatal EPIPE.
guardProcessOutput(process, { log: writeDesktopLog });

function appRoot() {
  if (!app.isPackaged) return path.resolve(__dirname, '../..');
  return path.join(process.resourcesPath, 'app.asar.unpacked');
}

function resourcePath(...parts) {
  return path.join(appRoot(), ...parts);
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, '127.0.0.1');
  });
}

function getEphemeralPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : null;
      server.close((error) => error ? reject(error) : port ? resolve(port) : reject(new Error('Unable to allocate local port.')));
    });
  });
}

async function findPort(preferred) {
  try {
    return await getEphemeralPort();
  } catch {
    for (let offset = 0; offset < 20; offset += 1) {
      const candidate = preferred + offset;
      if (await isPortFree(candidate)) return candidate;
    }
    throw new Error('No free local port found for Frakio Work.');
  }
}

function requestHealth(url, expectedLaunchId = '') {
  return new Promise((resolve) => {
    const target = new URL('/api/health', `${url}/`);
    const client = target.protocol === 'https:' ? https : http;
    const req = client.get(target, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        let body = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        lastHealthDiagnostic = {
          status: res.statusCode,
          phase: body.startupPhase || null,
          error: body.startupError || null,
          port: body.port || null,
          pid: body.pid || null,
          launchId: body.launchId || null,
        };
        const launchMatches = !expectedLaunchId || String(body.launchId || '') === expectedLaunchId;
        resolve(res.statusCode >= 200 && res.statusCode < 500
          && Number(body.apiProtocol || 0) >= 2
          && body.httpReady !== false
          && launchMatches);
      });
    });
    req.once('error', () => resolve(false));
    req.setTimeout(1500, () => {
      req.destroy();
      resolve(false);
    });
  });
}

function requestPage(url) {
  return new Promise((resolve) => {
    const target = new URL(url);
    const client = target.protocol === 'https:' ? https : http;
    const req = client.get(target, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 500);
    });
    req.once('error', () => resolve(false));
    req.setTimeout(1500, () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function discoverManagedService() {
  if (!app.isPackaged || String(process.env.FRAKIO_WORK_EXTERNAL_API_URL || '').trim()) return null;
  let descriptor;
  try {
    descriptor = JSON.parse(fs.readFileSync(managedServicePath, 'utf8'));
  } catch {
    return null;
  }
  if (descriptor?.deploymentMode !== 'managed-web' || !descriptor?.loopbackUrl) return null;
  if (descriptor.apiProtocol !== SERVICE_PROTOCOL) {
    throw new Error(`托管 Web 服务协议不兼容（服务 ${descriptor.apiProtocol || '未知'}，桌面 ${SERVICE_PROTOCOL}）。请先更新 Frakio Work。`);
  }
  if (!await requestHealth(descriptor.loopbackUrl)) return null;
  return descriptor;
}

function requestDesktopSession(url, secret) {
  return new Promise((resolve, reject) => {
    const target = new URL('/api/auth/desktop-session', `${url}/`);
    const client = target.protocol === 'https:' ? https : http;
    const request = client.request(target, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': '2',
        'X-Frakio-Desktop-Secret': secret,
      },
    }, (response) => {
      response.resume();
      if (response.statusCode < 200 || response.statusCode >= 300) {
        reject(new Error(`托管 Web 桌面会话初始化失败（${response.statusCode}）。`));
        return;
      }
      const setCookie = response.headers['set-cookie']?.[0] || '';
      const pair = setCookie.split(';')[0];
      const separator = pair.indexOf('=');
      resolve(separator > 0 ? { name: pair.slice(0, separator), value: decodeURIComponent(pair.slice(separator + 1)) } : null);
    });
    request.once('error', reject);
    request.end('{}');
  });
}

async function authenticateManagedDesktop(url) {
  const secret = fs.readFileSync(desktopSessionSecretPath, 'utf8').trim();
  const cookie = await requestDesktopSession(url, secret);
  if (!cookie || !mainWindow) throw new Error('托管 Web 服务没有返回桌面会话。');
  await mainWindow.webContents.session.cookies.set({
    url,
    name: cookie.name,
    value: cookie.value,
    path: '/',
    httpOnly: true,
    sameSite: 'strict',
    secure: new URL(url).protocol === 'https:',
  });
}

async function waitForHealth(url) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < HEALTH_TIMEOUT_MS) {
    if (await requestHealth(url)) return true;
    await wait(HEALTH_INTERVAL_MS);
  }
  return false;
}

async function waitForHealthOrExit(url, child) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < HEALTH_TIMEOUT_MS) {
    if (child.exitCode !== null || child.signalCode) {
      return { healthy: false, exited: true, code: child.exitCode, signal: child.signalCode };
    }
    if (await requestHealth(url, desktopLaunchId)) return { healthy: true, exited: false, code: null, signal: null };
    await wait(HEALTH_INTERVAL_MS);
  }
  return { healthy: false, exited: false, code: null, signal: null };
}

function apiExitError(code, signal) {
  const detail = signal ? `信号 ${signal}` : `退出代码 ${code ?? '未知'}`;
  return `Frakio Work 本地服务启动失败（${detail}）。`;
}

async function waitForPage(url) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < HEALTH_TIMEOUT_MS) {
    if (await requestPage(url)) return true;
    await wait(HEALTH_INTERVAL_MS);
  }
  return false;
}

function electronNodeExecutable() {
  return resolveElectronNodeExecutable({
    packaged: app.isPackaged,
    platform: process.platform,
    resourcesPath: process.resourcesPath,
    execPath: process.execPath,
    appName: APP_NAME,
  });
}

function serverEntry() {
  return resourcePath('apps/api/server.mjs');
}

function uniquePathEntries(entries) {
  const seen = new Set();
  return entries
    .map((entry) => String(entry || '').trim())
    .filter(Boolean)
    .filter((entry) => {
      if (seen.has(entry)) return false;
      seen.add(entry);
      return true;
    });
}

function runtimePath() {
  return uniquePathEntries([
    path.join(appRoot(), 'node_modules', '.bin'),
    path.dirname(process.execPath),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
    path.join(os.homedir(), '.local', 'bin'),
    path.join(os.homedir(), '.npm-global', 'bin'),
    ...String(process.env.PATH || '').split(path.delimiter),
  ]).join(path.delimiter);
}

async function startApi() {
  if (apiProcess && !apiProcess.killed) return apiUrl;
  if (startingPromise) return startingPromise;

  startingPromise = (async () => {
    startupError = '';
    lastHealthDiagnostic = null;
    apiPort = await findPort(DEFAULT_PORT);
    apiUrl = `http://127.0.0.1:${apiPort}`;

    const root = appRoot();
    const env = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      FRAKIO_WORK_DESKTOP: '1',
      FRAKIO_WORK_PACKAGED: app.isPackaged ? '1' : '0',
      FRAKIO_WORK_LAUNCH_ID: desktopLaunchId,
      FRAKIO_WORK_LAUNCH_STARTED_AT: String(desktopLaunchStartedAt),
      FRAKIO_WORK_APP_VERSION: app.getVersion(),
      FRAKIO_WORK_PLATFORM: process.platform === 'darwin' ? 'macos' : process.platform,
      FRAKIO_WORK_ARCH: process.arch,
      FRAKIO_WORK_BUILD_CHANNEL: app.isPackaged ? 'production' : 'development',
      FRAKIO_WORK_HOME: userHome,
      FRAKIO_CLOUD_SESSION_PATH: CLOUD_SESSION_PATH,
      FRAKIO_WORK_APP_ROOT: root,
      FRAKIO_WORK_WEB_DIST: resourcePath('dist'),
      PATH: runtimePath(),
      PORT: String(apiPort),
    };

    writeDesktopLog(`Starting API on ${apiUrl}`);
    const child = spawn(electronNodeExecutable(), [serverEntry()], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    apiProcess = child;

    child.stdout.on('data', (chunk) => appendApiLog(chunk));
    child.stderr.on('data', (chunk) => appendApiLog(chunk));
    child.once('spawn', () => {
      writeDesktopLog(`API child spawned pid=${child.pid || ''} entry=${serverEntry()}`);
    });
    child.once('error', (error) => {
      startupError = error?.message || String(error);
      writeDesktopLog(`API spawn error: ${startupError}`);
    });
    child.once('exit', (code, signal) => {
      writeDesktopLog(`API exited code=${code ?? ''} signal=${signal ?? ''}`);
      const wasActiveProcess = apiProcess === child;
      if (wasActiveProcess) apiProcess = null;
      if (!quitting && wasActiveProcess) {
        startupError = apiExitError(code, signal);
        showErrorPage();
      }
    });

    const health = await waitForHealthOrExit(apiUrl, child);
    if (!health.healthy) {
      if (health.exited) {
        startupError = apiExitError(health.code, health.signal);
        writeDesktopLog(startupError);
        throw new Error(startupError);
      }
      startupError = 'Frakio Work 本地服务启动超时。';
      writeDesktopLog(`${startupError} port=${apiPort} health=${JSON.stringify(lastHealthDiagnostic || {})}`);
      await stopApi();
      throw new Error(startupError);
    }
    writeDesktopLog(`API ready at ${apiUrl}`);
    return apiUrl;
  })().finally(() => {
    startingPromise = null;
  });

  return startingPromise;
}

async function resolveRendererUrl() {
  const managed = await discoverManagedService();
  if (managed) {
    apiUrl = managed.loopbackUrl;
    rendererUrl = apiUrl;
    await authenticateManagedDesktop(apiUrl);
    writeDesktopLog(`Using managed Web service at ${apiUrl}`);
    return rendererUrl;
  }
  const runtimeTarget = desktopRuntimeTarget({
    packaged: app.isPackaged,
    devServerUrl: process.env.FRAKIO_WORK_DEV_SERVER_URL,
    externalApiUrl: process.env.FRAKIO_WORK_EXTERNAL_API_URL,
    embeddedApiUrl: apiUrl,
  });
  if (runtimeTarget.spawnApi) return startApi();

  apiUrl = runtimeTarget.apiUrl;
  writeDesktopLog(`Using development API at ${apiUrl}`);
  if (!await waitForHealth(apiUrl)) {
    throw new Error(`开发 API 未启动：${apiUrl}。请先运行 npm run dev。`);
  }
  writeDesktopLog(`Waiting for Vite at ${runtimeTarget.rendererUrl}`);
  if (!await waitForPage(runtimeTarget.rendererUrl)) {
    throw new Error(`Vite 开发服务器未启动：${runtimeTarget.rendererUrl}。请先运行 npm run dev。`);
  }
  writeDesktopLog(`Vite ready at ${runtimeTarget.rendererUrl}`);
  return runtimeTarget.rendererUrl;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 520,
    minHeight: 680,
    title: APP_NAME,
    show: false,
    backgroundColor: process.platform === 'darwin' ? '#00000000' : '#f7faf8',
    titleBarStyle: 'hidden',
    // Keep the native traffic lights aligned with the 38px Frakio titlebar.
    // LobeHub uses a 12px horizontal inset; center the controls vertically.
    trafficLightPosition: { x: 12, y: 13 },
    acceptFirstMouse: true,
    ...(process.platform === 'darwin' ? {
      vibrancy: 'sidebar',
      visualEffectState: 'followWindow',
    } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webviewTag: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith(apiUrl) || url.startsWith(rendererUrl) || url.startsWith('data:text/html')) return;
    event.preventDefault();
    if (isAllowedExternalUrl(url)) shell.openExternal(url);
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('close', (event) => {
    if (closeActionForState({ quitting }) === 'close') return;
    event.preventDefault();
    mainWindow.hide();
    if (closeNoticeShown) return;
    closeNoticeShown = true;
    void dialog.showMessageBox(closeNoticeForPlatform(process.platform)).catch(() => {});
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

async function loadApp() {
  if (!mainWindow) createWindow();
  try {
    const url = await resolveRendererUrl();
    rendererUrl = url;
    const launchQaMode = !app.isPackaged
      ? String(process.env.FRAKIO_WORK_LAUNCH_QA || '').trim()
      : '';
    const loadUrl = ['logo', 'installing', 'welcome'].includes(launchQaMode)
      ? `${url}${url.includes('?') ? '&' : '?'}launchQa=${launchQaMode}`
      : url;
    await mainWindow.loadURL(loadUrl);
  } catch (error) {
    startupError = error?.message || String(error);
    writeDesktopLog(`Load failed: ${startupError}`);
    showErrorPage();
  }
}

function showErrorPage() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const cleanError = String(startupError || 'Frakio Work 本地服务暂时不可用。')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const diagnosticText = lastHealthDiagnostic
    ? `启动阶段：${lastHealthDiagnostic.phase || '未知'}；端口：${lastHealthDiagnostic.port || apiPort}；PID：${lastHealthDiagnostic.pid || '未知'}`
    : `目标端口：${apiPort}`;
  const developmentStartup = !app.isPackaged && Boolean(String(process.env.FRAKIO_WORK_DEV_SERVER_URL || '').trim());
  const errorTitle = developmentStartup ? 'Frakio Work 开发服务器没有启动' : 'Frakio Work 本地服务没有启动';
  const retryLabel = developmentStartup ? '重新检测' : '重试启动';
  mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Frakio Work</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f7faf8; color: #1f2825; }
    main { width: min(520px, calc(100vw - 48px)); display: grid; gap: 18px; }
    h1 { margin: 0; font-size: 24px; }
    p { margin: 0; color: #66736f; line-height: 1.6; }
    code { color: #9a3412; }
    .actions { display: flex; gap: 10px; flex-wrap: wrap; }
    button { height: 36px; padding: 0 14px; border-radius: 7px; border: 1px solid #cfd9d5; background: white; color: #173c35; font: inherit; cursor: pointer; }
    button.primary { background: #173c35; color: white; border-color: #173c35; }
  </style>
</head>
<body>
  <main>
    <h1>${errorTitle}</h1>
    <p>${cleanError}</p>
    <p>${diagnosticText}</p>
    <p>可以重试启动，或者打开日志目录查看 <code>desktop.log</code> 和 <code>api.log</code>。</p>
    <div class="actions">
      <button class="primary" onclick="window.frakioDesktop.restartService()">${retryLabel}</button>
      <button onclick="window.frakioDesktop.openLogs()">打开日志目录</button>
    </div>
  </main>
</body>
</html>`)}`);
}

async function stopApi() {
  if (!apiProcess) return;
  const processToStop = apiProcess;
  apiProcess = null;
  writeDesktopLog('Stopping API');
  const exited = new Promise((resolve) => processToStop.once('exit', resolve));
  processToStop.kill('SIGTERM');
  await Promise.race([exited, wait(3500)]);
  if (processToStop.exitCode === null) {
    try {
      processToStop.kill('SIGKILL');
    } catch {}
    await Promise.race([exited, wait(1000)]);
  }
  writeDesktopLog(`API stopped exitCode=${processToStop.exitCode ?? 'unknown'} signal=${processToStop.signalCode || 'none'}`);
}

async function restartApiAndReload() {
  await stopApi();
  await loadApp();
}

async function openUpdateInstallerAndQuit(installerPath) {
  const error = await shell.openPath(installerPath);
  if (error) throw new Error(error);
  quitting = true;
  await stopApi();
  app.quit();
}

function openLogsDir() {
  ensureLogsDir();
  shell.openPath(logsDir);
}

function setLoginStartup(enabled) {
  app.setLoginItemSettings({
    openAtLogin: Boolean(enabled),
    openAsHidden: false,
    name: APP_NAME,
  });
}

function loginStartupEnabled() {
  return app.getLoginItemSettings().openAtLogin;
}

function buildMenu() {
  const template = [
    {
      label: APP_NAME,
      submenu: [
        { label: '关于 Frakio Work', role: 'about' },
        { type: 'separator' },
        {
          label: '开机自动启动',
          type: 'checkbox',
          checked: loginStartupEnabled(),
          click: (item) => setLoginStartup(item.checked),
        },
        { type: 'separator' },
        { label: '退出', accelerator: 'Cmd+Q', click: () => { quitting = true; app.quit(); } },
      ],
    },
    {
      label: '服务',
      submenu: [
        { label: '打开 Frakio Work', click: () => showOrLoadMainWindow() },
        { label: '重启本地服务', click: () => restartApiAndReload() },
        { label: '打开日志目录', click: () => openLogsDir() },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'reload', label: '重新载入窗口' },
        { role: 'toggleDevTools', label: '开发者工具' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

ipcMain.handle('frakio:restart-service', async () => {
  await restartApiAndReload();
  return { ok: true };
});

ipcMain.handle('frakio:open-logs', async () => {
  openLogsDir();
  return { ok: true };
});

ipcMain.handle('frakio:get-login-startup', () => ({ enabled: loginStartupEnabled() }));

ipcMain.handle('frakio:set-login-startup', (_event, enabled) => {
  setLoginStartup(Boolean(enabled));
  buildMenu();
  return { enabled: loginStartupEnabled() };
});

ipcMain.handle('frakio:get-appearance', () => appearanceState(nativeTheme));

ipcMain.handle('frakio:set-appearance', (_event, appearance) => {
  const state = applyAppearance(nativeTheme, appearance);
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('frakio:appearance-changed', state);
  }
  return state;
});

ipcMain.handle('frakio:select-folder', async (_event) => {
  const target = BrowserWindow.fromWebContents(_event.sender) || mainWindow;
  const result = await dialog.showOpenDialog(target, {
    title: '选择文件夹',
    properties: ['openDirectory', 'createDirectory'],
  });
  return {
    canceled: Boolean(result.canceled),
    path: result.filePaths?.[0] || '',
  };
});

ipcMain.handle('frakio:window-control', (_event, action) => {
  const target = BrowserWindow.fromWebContents(_event.sender);
  if (!target || target.isDestroyed()) return { ok: false };
  if (action === 'close') target.close();
  if (action === 'minimize') target.minimize();
  if (action === 'zoom') {
    if (target.isMaximized()) target.unmaximize();
    else target.maximize();
  }
  return { ok: true };
});

ipcMain.handle('frakio:show-item-in-folder', async (_event, targetPath) => {
  const cleanPath = String(targetPath || '').trim();
  const relative = path.relative(os.homedir(), path.resolve(cleanPath || '.'));
  if (!cleanPath || relative.startsWith('..') || path.isAbsolute(relative) || !fs.existsSync(cleanPath)) return { ok: false };
  shell.showItemInFolder(cleanPath);
  return { ok: true };
});

ipcMain.handle('frakio:open-obsidian-vault', async (_event, targetPath) => {
  const cleanPath = String(targetPath || '').trim();
  const resolved = path.resolve(cleanPath || '.');
  const relative = path.relative(os.homedir(), resolved);
  if (!cleanPath || relative.startsWith('..') || path.isAbsolute(relative) || !fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return { ok: false };
  await shell.openExternal(`obsidian://open?path=${encodeURIComponent(resolved)}`);
  return { ok: true };
});

ipcMain.handle('frakio:open-release', async (_event, targetUrl) => {
  if (!isAllowedExternalUrl(targetUrl)) return { ok: false };
  await shell.openExternal(String(targetUrl));
  return { ok: true };
});

ipcMain.handle('frakio:open-external', async (_event, targetUrl) => {
  if (!isAllowedExternalUrl(targetUrl)) return { ok: false };
  await shell.openExternal(String(targetUrl));
  return { ok: true };
});

ipcMain.handle('frakio:auth-state', () => refreshAuthSession());
ipcMain.handle('frakio:auth-login', (_event, mode) => startAuthLogin(mode === 'switch' ? 'switch' : 'login'));
ipcMain.handle('frakio:auth-logout', () => revokeAndClearAuthSession());
ipcMain.handle('frakio:cloud-account', async () => {
  if (authSwitching || !authSession?.user?.sub) return { authenticated: false, wallet: null, profile: null, userSub: null };
  const [profile, wallet] = await Promise.all([cloudClient.json('/v1/me'), cloudClient.json('/v1/wallet')]);
  return { authenticated: true, profile, wallet, userSub: authSession.user.sub };
});
ipcMain.handle('frakio:cloud-usage', async (_event, input) => {
  if (authSwitching || !authSession?.user?.sub) return { items: [], nextCursor: null, userSub: null };
  const options = typeof input === 'number' ? { limit: input } : (input || {});
  const params = new URLSearchParams({ limit: String(Math.max(1, Math.min(200, Number(options.limit) || 50))) });
  for (const key of ['cursor', 'from', 'to']) if (options[key]) params.set(key, String(options[key]));
  const result = await cloudClient.json(`/v1/usage?${params.toString()}`);
  return { ...result, userSub: authSession?.user?.sub || null };
});
ipcMain.handle('frakio:cloud-models', async () => {
  return publicCloudCatalog.load();
});
ipcMain.handle('frakio:cloud-voucher-redeem', async (_event, code) => {
  if (!authSession?.user?.sub) throw Object.assign(new Error('请先登录 Frakio 账号。'), { status: 401 });
  return cloudClient.json('/v1/vouchers/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: String(code || '') }) });
});

ipcMain.handle('frakio:get-update-state', () => desktopUpdateService?.getState() || {
  supported: false,
  packaged: app.isPackaged,
  platform: process.platform,
  arch: process.arch,
  phase: 'idle',
  currentVersion: app.getVersion(),
  latestVersion: '',
  checkedAt: '',
  progress: { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 },
});

ipcMain.handle('frakio:check-for-updates', () => desktopUpdateService?.checkForUpdates());
ipcMain.handle('frakio:download-update', () => desktopUpdateService?.downloadUpdate());
ipcMain.handle('frakio:cancel-update-download', () => desktopUpdateService?.cancelDownload());
ipcMain.handle('frakio:open-downloaded-update', () => desktopUpdateService?.openDownloadedInstaller());

app.on('second-instance', (_event, commandLine) => {
  const callback = findAuthCallback(commandLine);
  if (callback) handleProtocolCallback(callback);
  showOrLoadMainWindow();
});

app.on('before-quit', () => {
  quitting = true;
  void closeAuthLoopbackServer();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  showOrLoadMainWindow();
});

function showOrLoadMainWindow() {
  if (!restoreWindow(mainWindow)) void loadApp();
}

app.whenReady().then(async () => {
  loadAuthSession();
  loadPendingAuth();
  if (pendingAuthCallback) handleProtocolCallback(pendingAuthCallback);
  ensureLogsDir();
  await browserBroker.start();
  await startCloudProxy();
  nativeTheme.themeSource = 'system';
  nativeTheme.on('updated', () => {
    const state = appearanceState(nativeTheme);
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send('frakio:appearance-changed', state);
    }
  });
  desktopUpdateService = createDesktopUpdateService({
    app,
    getApiUrl: () => apiUrl,
    broadcast: (state) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.webContents.send('frakio:update-state-changed', state);
      }
    },
    openInstallerAndQuit: openUpdateInstallerAndQuit,
    log: writeDesktopLog,
  });
  await desktopUpdateService.initialize();
  buildMenu();
  await loadApp();
  desktopUpdateService.start();
}).catch((error) => {
  dialog.showErrorBox(APP_NAME, error?.message || String(error));
});

app.on('will-quit', async (event) => {
  desktopUpdateService?.stop();
  if (apiProcess) {
    event.preventDefault();
    await stopApi();
    app.exit(0);
  }
  await browserBroker.stop().catch(() => {});
  if (cloudProxy) await cloudProxy.close().catch(() => {});
});
