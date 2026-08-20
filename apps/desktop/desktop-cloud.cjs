const http = require('node:http');
const { randomUUID } = require('node:crypto');

const CLOUD_SCOPES = ['profile:read', 'models:read', 'wallet:read', 'wallet:write', 'usage:read', 'inference:write'];

function isCloudAuthorizationError(error) {
  return Number(error?.status || 0) === 401 || Number(error?.status || 0) === 403;
}

function cloudAuthorizationParams() {
  return {
    resource: 'https://api.frakio.com',
    scope: ['openid', 'profile', 'email', 'offline_access', ...CLOUD_SCOPES].join(' '),
  };
}

function cloudTokenResourceParams() {
  return { resource: cloudAuthorizationParams().resource };
}

function createCloudClient({ baseUrl, getAccessToken, getIdentityToken = async () => '', fetchImpl = fetch }) {
  async function request(path, init = {}) {
    const accessToken = await getAccessToken();
    if (!accessToken) throw Object.assign(new Error('请先登录 Frakio 账号。'), { status: 401 });
    const identityToken = await getIdentityToken();
    const response = await fetchImpl(new URL(path, `${String(baseUrl).replace(/\/$/, '')}/`), {
      ...init,
      headers: { authorization: `Bearer ${accessToken}`, ...(identityToken ? { 'x-frakio-identity-token': identityToken } : {}), ...init.headers },
    });
    return response;
  }
  return {
    request,
    json: async (path, init) => {
      const response = await request(path, init);
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw Object.assign(new Error(body?.error?.message || `Frakio Cloud 请求失败（${response.status}）。`), { status: response.status, body });
      return body;
    },
  };
}

function createPublicCloudClient({ baseUrl, fetchImpl = fetch }) {
  return {
    models: async () => {
      const response = await fetchImpl(new URL('/v1/models', `${String(baseUrl).replace(/\/$/, '')}/`));
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw Object.assign(new Error(body?.error?.message || `Frakio Cloud 请求失败（${response.status}）。`), { status: response.status });
      return body;
    },
  };
}

function createCloudProxy({ client, host = '127.0.0.1' }) {
  const server = http.createServer(async (request, response) => {
    try {
      if (request.method === 'GET' && request.url === '/health') return sendJson(response, 200, { ok: true });
      const protocol = request.url === '/v1/chat/completions' ? 'openai-chat' : request.url === '/v1/responses' ? 'openai-responses' : '';
      if (!protocol || request.method !== 'POST') return sendJson(response, 404, { error: { message: 'Not found' } });
      const raw = await readBody(request);
      const payload = JSON.parse(raw || '{}');
      const cloudResponse = await client.request('/v1/inference', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': request.headers['idempotency-key'] || randomUUID() },
        body: JSON.stringify({ model: payload.model, protocol, payload }),
      });
      response.statusCode = cloudResponse.status;
      for (const name of ['content-type', 'x-frakio-request-id']) {
        const value = cloudResponse.headers.get(name);
        if (value) response.setHeader(name, value);
      }
      if (!cloudResponse.body) return response.end();
      const reader = cloudResponse.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!response.write(Buffer.from(value))) await new Promise((resolve) => response.once('drain', resolve));
      }
      response.end();
    } catch (error) {
      if (!response.headersSent) sendJson(response, Number(error?.status || 502), { error: { message: error?.message || 'Frakio Cloud 代理失败。' } });
      else response.destroy(error);
    }
  });
  return {
    start: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, host, () => {
        server.off('error', reject);
        const address = server.address();
        resolve({ baseUrl: `http://${host}:${address.port}/v1`, port: address.port });
      });
    }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) return request.destroy(new Error('请求体过大。'));
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function sendJson(response, status, body) {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.end(JSON.stringify(body));
}

module.exports = { CLOUD_SCOPES, cloudAuthorizationParams, cloudTokenResourceParams, createCloudClient, createPublicCloudClient, createCloudProxy, isCloudAuthorizationError };
