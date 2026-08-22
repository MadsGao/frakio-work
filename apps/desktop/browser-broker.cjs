const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const BROWSER_BROKER_PROTOCOL = 1;

function createBrowserBroker({ home, getWindow, timeoutMs = 45000 } = {}) {
  const descriptorPath = path.join(home, 'runtime', 'browser-broker.json');
  const token = randomBytes(32).toString('base64url');
  const pending = new Map();
  let server = null;
  let descriptor = null;

  function browserReady() {
    const window = getWindow?.();
    return Boolean(window && !window.isDestroyed?.() && !window.webContents?.isDestroyed?.());
  }

  function dispatch(action, payload = {}) {
    if (action === 'status') return Promise.resolve({ ready: browserReady(), protocolVersion: BROWSER_BROKER_PROTOCOL });
    const window = getWindow?.();
    if (!window || window.isDestroyed?.() || window.webContents?.isDestroyed?.()) {
      return Promise.reject(Object.assign(new Error('Frakio desktop browser is not connected.'), { code: 'desktop_browser_disconnected' }));
    }
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(Object.assign(new Error(`Browser command timed out: ${action}`), { code: 'desktop_browser_timeout' }));
      }, timeoutMs);
      timer.unref?.();
      pending.set(requestId, { resolve, reject, timer });
      window.webContents.send('frakio:browser-agent-command', { requestId, action, payload });
    });
  }

  function rendererResponse(value = {}) {
    const requestId = String(value.requestId || '');
    const request = pending.get(requestId);
    if (!request) return false;
    pending.delete(requestId);
    clearTimeout(request.timer);
    if (value.ok === false) request.reject(Object.assign(new Error(String(value.error || 'Browser command failed.')), { code: String(value.code || 'browser_command_failed') }));
    else request.resolve(value.result);
    return true;
  }

  function respond(socket, id, result, error = null) {
    socket.end(`${JSON.stringify(error ? { id, ok: false, error: error.message || String(error), code: error.code || 'browser_broker_error' } : { id, ok: true, result })}\n`);
  }

  async function handle(socket, message) {
    const id = String(message?.id || randomUUID());
    if (message?.token !== token) return respond(socket, id, null, Object.assign(new Error('Browser broker authentication failed.'), { code: 'browser_broker_unauthorized' }));
    try {
      respond(socket, id, await dispatch(String(message.action || ''), message.payload || {}));
    } catch (error) {
      respond(socket, id, null, error);
    }
  }

  async function start() {
    if (server) return descriptor;
    server = net.createServer((socket) => {
      socket.setEncoding('utf8');
      let input = '';
      socket.on('data', (chunk) => {
        input += chunk;
        const newline = input.indexOf('\n');
        if (newline < 0) return;
        let message;
        try { message = JSON.parse(input.slice(0, newline)); }
        catch { return respond(socket, '', null, Object.assign(new Error('Browser broker request is invalid.'), { code: 'browser_broker_invalid_request' })); }
        void handle(socket, message);
      });
    });
    server.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    descriptor = { protocolVersion: BROWSER_BROKER_PROTOCOL, host: '127.0.0.1', port: server.address().port, token, pid: process.pid, startedAt: new Date().toISOString() };
    fs.mkdirSync(path.dirname(descriptorPath), { recursive: true });
    fs.writeFileSync(descriptorPath, `${JSON.stringify(descriptor)}\n`, { mode: 0o600 });
    try { fs.chmodSync(descriptorPath, 0o600); } catch {}
    return descriptor;
  }

  async function stop() {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(Object.assign(new Error('Browser broker stopped.'), { code: 'desktop_browser_disconnected' }));
    }
    pending.clear();
    const active = server;
    server = null;
    if (active) await new Promise((resolve) => active.close(resolve));
    try { fs.rmSync(descriptorPath, { force: true }); } catch {}
    descriptor = null;
  }

  return { descriptorPath, dispatch, rendererResponse, start, stop };
}

function registerBrowserBrokerIpc(ipcMain, broker) {
  ipcMain.on('frakio:browser-agent-command-result', (_event, value) => broker.rendererResponse(value));
}

module.exports = { BROWSER_BROKER_PROTOCOL, createBrowserBroker, registerBrowserBrokerIpc };
