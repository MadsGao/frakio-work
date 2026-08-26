import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveColleagueComposerAgentId } from './colleague-target.mjs';

test('home thread always targets its owner even while stale speaker fields point elsewhere', () => {
  assert.equal(resolveColleagueComposerAgentId({
    threadKind: 'home',
    ownerAgentId: 'max',
    activeAgentId: 'iris',
    defaultAgentId: 'iris',
    primaryAgentId: 'iris',
  }, 'iris'), 'max');
});

test('group and workbench threads keep their active conversation agent', () => {
  assert.equal(resolveColleagueComposerAgentId({
    threadKind: 'colleague-group',
    activeAgentId: 'nora',
    defaultAgentId: 'max',
  }, 'iris'), 'nora');
  assert.equal(resolveColleagueComposerAgentId(null, 'iris'), 'iris');
});
