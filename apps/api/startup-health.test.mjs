import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : null;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function waitForHealth(url, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/api/health`);
      if (response.ok) return response.json();
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`API did not expose health within ${timeoutMs}ms`);
}

test('desktop API exposes HTTP health before background initialization completes', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'frakio-startup-health-'));
  const port = await freePort();
  const launchId = 'startup-health-test';
  const child = spawn(process.execPath, [path.resolve('apps/api/server.mjs')], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      PORT: String(port),
      FRAKIO_WORK_DESKTOP: '1',
      FRAKIO_WORK_PACKAGED: '1',
      FRAKIO_WORK_HOME: home,
      FRAKIO_WORK_APP_ROOT: path.resolve('.'),
      FRAKIO_WORK_WEB_DIST: path.resolve('dist'),
      FRAKIO_WORK_DISABLE_AUTOSTART: '1',
      FRAKIO_WORK_LAUNCH_ID: launchId,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const health = await waitForHealth(`http://127.0.0.1:${port}`);
    assert.equal(health.httpReady, true);
    assert.equal(health.apiProtocol >= 2, true);
    assert.equal(health.launchId, launchId);
    assert.ok(['http_ready', 'ready'].includes(health.startupPhase));

    const readyDeadline = Date.now() + 15_000;
    let finalHealth = health;
    while (Date.now() < readyDeadline && finalHealth.startupPhase !== 'ready') {
      await new Promise((resolve) => setTimeout(resolve, 150));
      finalHealth = await fetch(`http://127.0.0.1:${port}/api/health`).then((response) => response.json());
    }
    assert.equal(finalHealth.startupPhase, 'ready');
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    await rm(home, { recursive: true, force: true });
  }
});
