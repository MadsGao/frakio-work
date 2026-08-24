const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { cloudAuthorizationParams, cloudTokenResourceParams, createCloudClient, createPublicCloudClient, createCloudProxy, isCloudAuthorizationError } = require('./desktop-cloud.cjs');
const { createPublicCloudCatalog } = require('./public-cloud-catalog.cjs');

const desktopMain = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
const preload = fs.readFileSync(path.join(__dirname, 'preload.cjs'), 'utf8');

test('cloud authorization requests API audience and business scopes', () => {
  const params = cloudAuthorizationParams();
  assert.equal(params.resource, 'https://api.frakio.com');
  for (const scope of ['offline_access', 'wallet:read', 'wallet:write', 'inference:write']) assert.match(params.scope, new RegExp(`\\b${scope}\\b`));
});

test('code exchange and refresh repeat the Cloud API resource', () => {
  assert.deepEqual(cloudTokenResourceParams(), { resource: 'https://api.frakio.com' });
});

test('desktop Cloud defaults to production and permits an explicit local override', () => {
  assert.match(desktopMain, /process\.env\.FRAKIO_CLOUD_API_URL \|\| 'https:\/\/api\.frakio\.com'/);
  assert.doesNotMatch(desktopMain, /app\.isPackaged \? 'https:\/\/api\.frakio\.com' : 'http:\/\/127\.0\.0\.1:5180'/);
});

test('Cloud authorization responses are classified without clearing the desktop login', () => {
  assert.equal(isCloudAuthorizationError({ status: 401 }), true);
  assert.equal(isCloudAuthorizationError({ status: 403 }), true);
  assert.equal(isCloudAuthorizationError({ status: 429 }), false);
  assert.equal(isCloudAuthorizationError({ status: 502 }), false);
  assert.equal(isCloudAuthorizationError(new Error('offline')), false);
  assert.doesNotMatch(desktopMain, /if \(isCloudAuthorizationError\(error\)\)[\s\S]{0,160}clearAuthSession/);
  assert.match(desktopMain, /status === 403 \? 'Frakio Cloud 权限不足，请检查账号角色。'/);
});

test('public model catalog uses the fixed models path without authorization', async () => {
  const calls = [];
  const client = createPublicCloudClient({ baseUrl: 'https://api.frakio.com', fetchImpl: async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify([{ id: 'gpt-5.6-terra' }]), { status: 200 });
  } });
  assert.deepEqual(await client.models(), [{ id: 'gpt-5.6-terra' }]);
  assert.equal(calls[0].url, 'https://api.frakio.com/v1/models');
  assert.equal(calls[0].init, undefined);
});

test('public model catalog caches successful results and survives a temporary outage', async () => {
  const files = new Map();
  const fsImpl = {
    readFileSync: (file) => {
      if (!files.has(file)) throw new Error('missing');
      return files.get(file);
    },
    mkdirSync: () => {},
    writeFileSync: (file, value) => files.set(file, value),
  };
  const first = createPublicCloudCatalog({ path: '/tmp/public-models.json', fetchModels: async () => [{ id: 'gpt-5.6-terra', enabled: true }], fsImpl });
  assert.deepEqual(await first.load(), [{ id: 'gpt-5.6-terra', enabled: true }]);
  const errors = [];
  const second = createPublicCloudCatalog({ path: '/tmp/public-models.json', fetchModels: async () => { throw new Error('offline'); }, fsImpl, onFallback: (error) => errors.push(error.message) });
  assert.deepEqual(await second.load(), [{ id: 'gpt-5.6-terra', enabled: true }]);
  assert.deepEqual(errors, ['offline']);
});

test('desktop Cloud bridge exposes voucher redemption without test recharge IPC', () => {
  assert.match(preload, /redeemVoucher:\s*\(code\)\s*=>\s*ipcRenderer\.invoke\('frakio:cloud-voucher-redeem'/);
  for (const identifier of ['getCapabilities', 'createRecharge', 'completeTestRecharge', 'frakio:cloud-capabilities', 'frakio:cloud-recharge-create', 'frakio:cloud-recharge-test-complete']) {
    assert.doesNotMatch(preload, new RegExp(identifier));
    assert.doesNotMatch(desktopMain, new RegExp(identifier));
  }
  assert.match(desktopMain, /ipcMain\.handle\('frakio:cloud-voucher-redeem'/);
});

test('loopback proxy wraps OpenAI Responses without exposing the Logto token', async () => {
  const calls = [];
  const client = createCloudClient({ baseUrl: 'https://api.frakio.com', getAccessToken: async () => 'secret-logto-token', getIdentityToken: async () => 'signed-id-token', fetchImpl: async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ id: 'resp_1', output_text: 'OK', usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  } });
  const proxy = createCloudProxy({ client });
  const { port } = await proxy.start();
  const result = await requestJson(port, '/v1/responses', { model: 'gpt-5.6-sol', input: 'hello' });
  assert.equal(result.status, 200);
  assert.equal(calls[0].init.headers.authorization, 'Bearer secret-logto-token');
  assert.equal(calls[0].init.headers['x-frakio-identity-token'], 'signed-id-token');
  assert.equal(calls.length, 1);
  assert.match(calls[0].init.headers['idempotency-key'], /\S+/);
  assert.deepEqual(JSON.parse(calls[0].init.body), { model: 'gpt-5.6-sol', protocol: 'openai-responses', payload: { model: 'gpt-5.6-sol', input: 'hello' } });
  assert.doesNotMatch(JSON.stringify(result.body), /secret-logto-token/);
  assert.doesNotMatch(JSON.stringify(result.body), /signed-id-token/);
  await proxy.close();
});

function requestJson(port, path, body) {
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json' } }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    request.on('error', reject); request.end(JSON.stringify(body));
  });
}
