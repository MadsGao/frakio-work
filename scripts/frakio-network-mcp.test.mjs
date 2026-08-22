import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';

test('Frakio MCP advertises runtime-neutral network tools and context', async () => {
  const child = spawn(process.execPath, [path.resolve('bin/hermes-workbench-mcp.mjs'), 'use'], {
    env: { ...process.env, FRAKIO_WORKBENCH_RUN_ID: 'run-1', FRAKIO_WORKBENCH_THREAD_ID: 'thread-1', FRAKIO_WORKBENCH_AGENT_ID: 'iris', FRAKIO_WORKBENCH_RUNTIME_ID: 'codex' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const responses = [];
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines.filter(Boolean)) responses.push(JSON.parse(line));
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'hermes_workbench_protocol_get', arguments: {} } })}\n`);
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('MCP response timed out.')), 5000);
    const poll = setInterval(() => {
      if (responses.length < 3) return;
      clearInterval(poll);
      clearTimeout(timeout);
      resolve();
    }, 10);
  });
  child.kill('SIGTERM');
  const tools = responses.find((item) => item.id === 2).result.tools.map((tool) => tool.name);
  assert.ok(tools.includes('frakio_network_status'));
  assert.ok(tools.includes('frakio_weather_forecast'));
  assert.ok(tools.includes('frakio_web_search'));
  assert.ok(tools.includes('frakio_web_read'));
  assert.ok(tools.includes('frakio_platform_search'));
  assert.ok(tools.includes('frakio_browser_open'));
  assert.ok(tools.includes('frakio_browser_snapshot'));
  assert.ok(tools.includes('frakio_browser_click'));
  assert.ok(tools.includes('frakio_browser_fill'));
  assert.ok(tools.includes('frakio_browser_handoff'));
  const clickTool = responses.find((item) => item.id === 2).result.tools.find((tool) => tool.name === 'frakio_browser_click');
  assert.equal('confirmed' in clickTool.inputSchema.properties, false);
  const protocolText = responses.find((item) => item.id === 3).result.content[0].text;
  const protocol = JSON.parse(protocolText);
  assert.deepEqual(protocol.runtimeContext, { runId: 'run-1', threadId: 'thread-1', agentId: 'iris', runtimeId: 'codex' });
  assert.equal(protocol.capabilities.frakioNetworkRuntime, true);
});

test('Frakio MCP opens and snapshots the desktop browser after search providers fail', async (t) => {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = body ? JSON.parse(body) : {};
    calls.push({ url: req.url, body: parsed });
    if (req.url === '/api/session') {
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'frakio_session=test; Path=/' });
      res.end('{}');
      return;
    }
    if (req.url === '/api/network/search') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'All configured web search providers failed.', code: 'all_search_providers_failed', details: { attempts: [{ provider: 'exa', code: 'provider_timeout' }] }, browserFallback: { recommended: true, reason: 'search_providers_failed', url: 'https://www.google.com/search?q=Frakio' } }));
      return;
    }
    if (req.url === '/api/browser/command' && parsed.action === 'browser.open') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ tabId: 'tab-1', url: parsed.payload.url }));
      return;
    }
    if (req.url === '/api/browser/command' && parsed.action === 'browser.snapshot') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ tabId: 'tab-1', title: 'Search', text: 'Frakio result', interactive: [] }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());

  const child = spawn(process.execPath, [path.resolve('bin/hermes-workbench-mcp.mjs'), 'use'], {
    env: { ...process.env, HERMES_WORKBENCH_URL: `http://127.0.0.1:${server.address().port}`, FRAKIO_WORKBENCH_RUN_ID: 'run-fallback', FRAKIO_WORKBENCH_THREAD_ID: 'thread-fallback' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGTERM'));
  const response = await new Promise((resolve, reject) => {
    let buffer = '';
    const timeout = setTimeout(() => reject(new Error('MCP fallback response timed out.')), 5000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines.filter(Boolean)) {
        const value = JSON.parse(line);
        if (value.id !== 1) continue;
        clearTimeout(timeout);
        resolve(value);
      }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'frakio_web_search', arguments: { query: 'Frakio' } } })}\n`);
  });
  const result = JSON.parse(response.result.content[0].text);
  assert.equal(result.provider, 'frakio-browser-fallback');
  assert.equal(result.browserFallback.opened, true);
  assert.equal(result.browserFallback.snapshot.text, 'Frakio result');
  assert.deepEqual(calls.filter((call) => call.url === '/api/browser/command').map((call) => call.body.action), ['browser.open', 'browser.snapshot']);
  assert.equal(calls.find((call) => call.body.action === 'browser.open').body.payload.runtimeContext.threadId, 'thread-fallback');
});
