import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sessionTools } from '../lib/mesa-sessions.mjs';

const a = '11111111-1111-1111-1111-111111111111';
const b = '22222222-2222-2222-2222-222222222222';
const one = { pid: 42, sessionId: a, kind: 'interactive', cwd: '/project', name: 'Norna' };
const bridge = { ...one, bridgeSessionId: 'session_Bridge123' };

function fixture({ list = [one], meta = bridge, env = {} } = {}) {
  const calls = [];
  const s = sessionTools({
    env, home: '/test', ppid: 70,
    read(p) {
      if (p === '/proc/70/status') return 'PPid:\t42\n';
      if (p === '/proc/42/status') return 'PPid:\t1\n';
      if (p === '/test/.claude/sessions/42.json') return JSON.stringify(meta);
      throw new Error('not found');
    },
    async run(bin, args) {
      calls.push([bin, args]);
      if (args[0] === 'agents') return { stdout: JSON.stringify(list) };
      return { stdout: '{"ok":true}' };
    },
  });
  return { ...s, calls };
}

describe('session delivery', () => {
  it('uses the Codex thread from the actual command environment', async () => {
    const f = fixture({ env: { CODEX_THREAD_ID: b, CODEX_SESSION_ID: b } });
    assert.deepEqual(await f.identity(), { provider: 'codex', session: b });
    assert.deepEqual(f.calls, []);
    const mismatch = fixture({ env: { CODEX_THREAD_ID: b, CODEX_SESSION_ID: a } });
    await assert.rejects(mismatch.identity(), /inconsistent/);
    assert.deepEqual(mismatch.calls, []);
  });
  it('attributes Claude to a unique active ancestor', async () => {
    const f = fixture();
    assert.deepEqual(await f.identity(), { provider: 'claude', session: a });
    await assert.rejects(fixture({ list: [] }).identity(), /Cannot attribute/);
  });
  it('rejects fuzzy or ambiguous names and uses exact IDs', async () => {
    const f = fixture({ list: [one, { ...one, pid: 43, sessionId: b }] });
    await assert.rejects(f.resolve('claude', 'Norna'), /Ambiguous/);
    await assert.rejects(f.resolve('claude', 'Nor'), /not active/);
    assert.equal(await f.resolve('claude', b), b);
    await assert.rejects(f.resolve('codex', 'Norna'), /UUID/);
  });
  it('uses the verified Claude bridge, never a description passed into --cloud', async () => {
    const f = fixture();
    assert.equal(await f.notify('claude', a, 'Mesa M42'), 'queued');
    assert.deepEqual(f.calls[1], ['claude', ['-p', 'Mesa M42', '--cloud', 'session_Bridge123', '--output-format', 'json']]);
    const wrong = fixture({ meta: { ...bridge, sessionId: b } });
    await assert.rejects(wrong.notify('claude', a, 'Mesa M42'), /not verified/);
    assert.equal(wrong.calls.length, 1);
    const malformed = fixture({ meta: { ...bridge, bridgeSessionId: 'create a session' } });
    await assert.rejects(malformed.notify('claude', a, 'Mesa M42'), /not verified/);
    assert.equal(malformed.calls.length, 1);
  });
  it('queues the bell for an existing Codex UUID without launching a new agent', async () => {
    const f = fixture();
    assert.equal(await f.notify('codex', b, 'Mesa M42'), 'queued');
    assert.deepEqual(f.calls, [['codex', ['queue', '--thread', b, '--message', 'Mesa M42', '--resume']]]);
    await assert.rejects(f.notify('codex', 'anything', 'Mesa M42'), /UUID/);
  });
});
