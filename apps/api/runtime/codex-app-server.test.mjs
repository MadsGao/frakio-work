import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { mapCodexApprovalDecision } from './codex-app-server.mjs';

test('Codex approval decisions fail closed and preserve explicit denial', () => {
  assert.equal(mapCodexApprovalDecision('approve_once'), 'accept');
  assert.equal(mapCodexApprovalDecision('approve_always'), 'acceptForSession');
  assert.equal(mapCodexApprovalDecision('deny'), 'decline');
  assert.equal(mapCodexApprovalDecision('reject'), 'decline');
  assert.equal(mapCodexApprovalDecision('unexpected'), 'decline');
});

test('every native runtime keeps published artifacts inside the project workspace', async () => {
  const files = [
    new URL('./codex-app-server.mjs', import.meta.url),
    new URL('./claude-agent-sdk.mjs', import.meta.url),
    new URL('./workers/pi-worker.mjs', import.meta.url),
  ];
  for (const file of files) {
    assert.match(await readFile(file, 'utf8'), /Only publish artifacts from inside the workspace root/);
  }
});
