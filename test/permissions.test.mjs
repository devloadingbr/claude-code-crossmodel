import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultPolicy } from '../lib/permissions.mjs';

test('OpenCode allows every tool, git command and network request in either mode', () => {
  for (const opts of [{}, { write: false }, { write: true }]) {
    assert.deepEqual(defaultPolicy(opts), { permission: { '*': 'allow' } });
  }
});
