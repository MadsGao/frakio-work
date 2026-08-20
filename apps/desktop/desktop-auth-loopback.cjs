'use strict';

const http = require('node:http');

const AUTH_CALLBACK_PATH = '/auth/callback';
const DEFAULT_HOST = '127.0.0.1';
const CLEAN_CALLBACK_URL_SCRIPT = "history.replaceState(null,'','/auth/complete');";
const CLEAN_CALLBACK_URL_SCRIPT_HASH = 'sha256-eAngspPXv2k/ukGQyHLbfpsuKrAbDQbH5ffw2WzwDBo=';

const pageStyles = `
:root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f4f5f7; color: #17191c; }
main { width: min(420px, calc(100vw - 32px)); padding: 36px 32px; border: 1px solid #dfe2e7; border-radius: 8px; background: #fff; text-align: center; box-shadow: 0 12px 36px rgba(0, 0, 0, .08); }
.mark { width: 42px; height: 42px; margin: 0 auto 18px; display: grid; place-items: center; border-radius: 50%; background: #18794e; color: #fff; font-size: 24px; font-weight: 700; }
.mark.error { background: #b42318; }
h1 { margin: 0 0 10px; font-size: 22px; letter-spacing: 0; }
p { margin: 0; color: #626872; font-size: 14px; line-height: 1.6; }
@media (prefers-color-scheme: dark) {
  body { background: #111315; color: #f4f5f6; }
  main { background: #1a1d20; border-color: #30343a; box-shadow: none; }
  p { color: #aeb4bd; }
}
`;

function authResultPage(success) {
  const title = success ? '登录成功' : '登录没有完成';
  const message = success ? 'Frakio Work 已准备好，可以关闭此页面。' : '请返回 Frakio Work 后重新尝试登录。';
  const mark = success ? '✓' : '!';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Frakio Work</title><style>${pageStyles}</style><script>${CLEAN_CALLBACK_URL_SCRIPT}</script></head><body><main><div class="mark${success ? '' : ' error'}" aria-hidden="true">${mark}</div><h1>${title}</h1><p>${message}</p></main></body></html>`;
}

function sendHtml(response, status, success) {
  response.statusCode = status;
  response.setHeader('content-type', 'text/html; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.setHeader('content-security-policy', `default-src 'none'; style-src 'unsafe-inline'; script-src '${CLEAN_CALLBACK_URL_SCRIPT_HASH}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
  response.setHeader('referrer-policy', 'no-referrer');
  response.setHeader('x-content-type-options', 'nosniff');
  response.end(authResultPage(success));
}

function sendEmpty(response, status) {
  response.statusCode = status;
  response.setHeader('cache-control', 'no-store');
  response.setHeader('content-length', '0');
  response.end();
}

function createAuthLoopbackServer({ onCallback, host = DEFAULT_HOST } = {}) {
  if (typeof onCallback !== 'function') throw new TypeError('onCallback is required.');
  let redirectUri = '';
  let closed = false;
  const server = http.createServer(async (request, response) => {
    if (request.method !== 'GET') {
      sendEmpty(response, 405);
      return;
    }
    const requestUrl = new URL(String(request.url || '/'), `http://${host}`);
    if (requestUrl.pathname !== AUTH_CALLBACK_PATH) {
      sendEmpty(response, 404);
      return;
    }
    try {
      await onCallback(new URL(`${requestUrl.pathname}${requestUrl.search}`, redirectUri).toString());
      sendHtml(response, 200, true);
    } catch {
      sendHtml(response, 400, false);
    }
  });

  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(0, host, () => {
      server.off('error', onError);
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('无法读取本机登录回调端口。'));
        return;
      }
      redirectUri = `http://${host}:${address.port}${AUTH_CALLBACK_PATH}`;
      resolve({
        redirectUri,
        close: () => new Promise((closeResolve) => {
          if (closed || !server.listening) {
            closed = true;
            closeResolve();
            return;
          }
          closed = true;
          server.close(() => closeResolve());
        }),
        isListening: () => server.listening,
      });
    });
  });
}

module.exports = { AUTH_CALLBACK_PATH, authResultPage, createAuthLoopbackServer };
