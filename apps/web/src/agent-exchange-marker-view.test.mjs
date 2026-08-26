import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('./main.tsx', import.meta.url), 'utf8');
const markerSource = source.slice(source.indexOf('function AgentExchangeMarker'), source.indexOf('\nfunction App()', source.indexOf('function AgentExchangeMarker')));

test('only the agent identity is interactive in the exchange marker', () => {
  assert.match(markerSource, /<div className=\{`agent-exchange-marker/);
  assert.match(markerSource, /className="agent-exchange-marker-prefix"/);
  assert.match(markerSource, /<button type="button" className="agent-exchange-marker-agent" onClick=\{onOpen\}/);
  assert.match(markerSource, /data-exchange-status=\{status\}/);
  assert.doesNotMatch(markerSource, /className="agent-exchange-chip"/);
  assert.doesNotMatch(markerSource, /<ChevronRight/);
});
