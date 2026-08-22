import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export class BrowserClientError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = 'BrowserClientError';
    this.code = code;
    this.status = Number(options.status || 503);
  }
}

export function createBrowserClient(options = {}) {
  const home = options.home || process.env.FRAKIO_WORK_HOME || path.join(os.homedir(), '.frakio-work');
  const descriptorPath = options.descriptorPath || path.join(home, 'runtime', 'browser-broker.json');
  const connect = options.connect || net.createConnection;

  async function descriptor() {
    try {
      const value = JSON.parse(await readFile(descriptorPath, 'utf8'));
      if (value.protocolVersion !== 1 || value.host !== '127.0.0.1' || !Number.isInteger(value.port) || !value.token) throw new Error('invalid descriptor');
      return value;
    } catch (error) {
      throw new BrowserClientError('desktop_browser_disconnected', 'Frakio desktop browser is not connected.', { cause: error });
    }
  }

  async function request(action, payload = {}, { timeoutMs = 50000 } = {}) {
    const target = await descriptor();
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const socket = connect({ host: target.host, port: target.port });
      let input = '';
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new BrowserClientError('desktop_browser_timeout', `Browser command timed out: ${action}`));
      }, timeoutMs);
      timer.unref?.();
      const finish = (callback, value) => {
        clearTimeout(timer);
        socket.destroy();
        callback(value);
      };
      socket.setEncoding('utf8');
      socket.once('connect', () => socket.write(`${JSON.stringify({ id, token: target.token, action, payload })}\n`));
      socket.on('data', (chunk) => {
        input += chunk;
        const newline = input.indexOf('\n');
        if (newline < 0) return;
        try {
          const response = JSON.parse(input.slice(0, newline));
          if (response.id !== id) throw new Error('Browser response ID mismatch.');
          if (!response.ok) return finish(reject, new BrowserClientError(response.code || 'browser_command_failed', response.error || 'Browser command failed.'));
          finish(resolve, response.result);
        } catch (error) {
          finish(reject, error instanceof BrowserClientError ? error : new BrowserClientError('browser_broker_invalid_response', error.message || 'Browser response is invalid.'));
        }
      });
      socket.once('error', (error) => finish(reject, new BrowserClientError('desktop_browser_disconnected', 'Frakio desktop browser is not connected.', { cause: error })));
    });
  }

  async function status() {
    const startedAt = Date.now();
    try {
      const result = await request('status', {}, { timeoutMs: 3000 });
      return { ready: Boolean(result?.ready), provider: 'frakio-desktop', detail: result?.ready ? 'ready' : 'desktop_browser_disconnected', latencyMs: Date.now() - startedAt, checkedAt: new Date().toISOString() };
    } catch (error) {
      return { ready: false, provider: 'frakio-desktop', detail: error?.code || 'desktop_browser_disconnected', latencyMs: Date.now() - startedAt, checkedAt: new Date().toISOString() };
    }
  }

  return { descriptor, request, status };
}
