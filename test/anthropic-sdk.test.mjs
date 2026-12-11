import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import Anthropic from '@anthropic-ai/sdk';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, symlinkSync, linkSync, renameSync, existsSync, readFileSync, readdirSync, rmSync, openSync, closeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync, execFileSync } from 'node:child_process';

const dir = mkdtempSync(path.join(os.tmpdir(), 'sdk-test-'));
const originalHome = process.env.HOME;
const testHome = path.join(dir, 'test-home'); mkdirSync(testHome);
process.env.HOME = testHome;
const { runAnthropic: runAnthropicProduction, runAnthropicForTest: runAnthropic } = await import('../lib/anthropic-sdk.mjs');
const { capabilityError, BUILTIN_MODELS } = await import('../lib/providers.mjs');
after(() => { if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome; rmSync(dir, { recursive: true, force: true }); });
const root = path.join(dir, 'id_repo'); mkdirSync(root);
execFileSync('git', ['init', '-q', root], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
// Build a synthetic HEAD object in the disposable fixture only; never commit the worktree.
function fixtureHead(repo) {
  const tree = execFileSync('git', ['-C', repo, 'write-tree'], { encoding: 'utf8' }).trim();
  const object = `tree ${tree}\nauthor Test <test@example.invalid> 1000000000 +0000\ncommitter Test <test@example.invalid> 1000000000 +0000\n\nfixture\n`;
  const hash = execFileSync('git', ['-C', repo, 'hash-object', '-t', 'commit', '-w', '--stdin'], { input: object, encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', repo, 'update-ref', 'HEAD', hash]);
}
const preload = path.join(dir, 'fake-fetch.mjs');
writeFileSync(preload, `const original = globalThis.fetch; globalThis.fetch = (input, init) => { const url = new URL(typeof input === 'string' ? input : input.url); if (url.origin !== 'https://api.anthropic.com') throw Error('unexpected Anthropic origin: ' + url.origin); const fake = new URL(process.env.FAKE_TEST_ENDPOINT); url.protocol = fake.protocol; url.host = fake.host; return original(url, init); };`);
function configFor(home, roots = [root], maxTokens) {
  const configDir = path.join(home, '.claude', 'crossmodel');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(path.join(configDir, 'crossmodel.config.json'), JSON.stringify({ providers: { 'anthropic-sdk': { allowedRoots: roots, maxTokens } } }));
}
const key = 'sk-ant-api03-' + randomBytes(24).toString('hex');
const keyFile = path.join(dir, 'fake.key');
const opts = { model: 'claude-haiku-5-5', prompt: 'test', cwd: root, apiKey: key, timeoutMs: 5000, allowedRoots: [root] };
const modelInfo = { max_tokens: 128000 };
const isModelLookup = url => new URL(url, 'http://localhost').pathname === '/v1/models/' + opts.model;
const modelResponse = () => new Response(JSON.stringify(modelInfo), { headers: { 'content-type': 'application/json' } });
async function server(handler, fn) {
  const s = createServer(async (req, res) => {
    if (isModelLookup(req.url)) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(modelInfo)); return; }
    let body = ''; for await (const c of req) body += c; handler(JSON.parse(body), res, req);
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${s.address().port}`); } finally { await new Promise((r) => s.close(r)); }
}
function call(name, input) { return [{ type: 'tool_use', id: 'tool_1', name, input }]; }
function sseEvents(content, stop_reason = 'end_turn', usage = { input_tokens: 12, output_tokens: 3 }) {
  return [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: opts.model, content: [], stop_reason: null, usage: { ...usage, output_tokens: 0 } } },
    ...content.flatMap((block, index) => [
      { type: 'content_block_start', index, content_block: block.type === 'text' ? { type: 'text', text: '' } : block.type === 'tool_use' ? { ...block, input: {} } : block },
      ...(block.type === 'text' ? [{ type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } }] : block.type === 'tool_use' ? [{ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } }] : []),
      { type: 'content_block_stop', index },
    ]),
    { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } },
    { type: 'message_stop' },
  ];
}
const tokenUsage = (input, output, creation = 0, read = 0) => ({ input_tokens: input, cache_creation_input_tokens: creation, cache_read_input_tokens: read, output_tokens: output });
const encodeSSE = e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
function reply(res, content, stop_reason = 'end_turn', usage) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(sseEvents(content, stop_reason, usage).map(encodeSSE).join(''));
}
function replyStream(res, text) { reply(res, [{ type: 'text', text }]); }

function fakeClient(...responses) {
  const requests = [], counts = [], lookups = [];
  const request = (method, body, { signal }) => {
    requests.push({ method, body: structuredClone(body), signal });
    assert.ok(responses.length, 'unexpected SDK request');
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response;
  };
  return { requests, counts, lookups, client: { models: { retrieve: async (model, _params, { signal }) => { lookups.push({ model, signal }); return modelInfo; } }, messages: {
    countTokens: async (body, { signal }) => { counts.push({ body: structuredClone(body), signal }); return { input_tokens: 100 }; },
    stream: (body, options) => {
      const response = request('stream', body, options);
      return { on(name, listener) { assert.ok(['connect', 'streamEvent'].includes(name)); listener(); return this; }, finalMessage: async () => response };
    },
  } } };
}
const message = (content, stop_reason = 'end_turn', usage = { input_tokens: 12, output_tokens: 3 }) => ({ content, stop_reason, usage });
const thinking = { type: 'thinking', thinking: 'synthetic thought', signature: 'synthetic signature' };
const redactedThinking = { type: 'redacted_thinking', data: 'synthetic opaque data' };
const answer = message([{ type: 'text', text: 'OK' }]);

test('thinking-only max_tokens after a tool turn retries the same turn and returns text', async () => {
  writeFileSync(path.join(root, 'regression.txt'), 'synthetic committed text');
  execFileSync('git', ['-C', root, 'add', '--', 'regression.txt']); fixtureHead(root);
  const content = [thinking, redactedThinking, ...call('read_file', { path: 'regression.txt' })];
  const { client, requests, lookups } = fakeClient(message(content, 'tool_use'), message([thinking], 'max_tokens'), answer);
  const r = await runAnthropic({ ...opts, client, effort: 'high', maxTokens: 32000, maxTurns: 2 });
  assert.deepEqual(lookups, [{ model: opts.model, signal: requests[0].signal }]);
  assert.equal(r.text, 'OK', r.error);
  assert.deepEqual(r.usage, tokenUsage(36, 9));
  assert.deepEqual(requests.map(r => [r.method, r.body.max_tokens]), [['stream', 32000], ['stream', 32000], ['stream', 64000]]);
  const history = requests[1].body.messages;
  assert.deepEqual(history[1], { role: 'assistant', content });
  assert.deepEqual(history[2].content[0], { type: 'tool_result', tool_use_id: 'tool_1', content: 'synthetic committed text' });
  assert.deepEqual(requests[2].body.messages, history);
  assert.equal(requests[0].signal, requests[2].signal);
});

test('each turn starts at the model output ceiling, independent of effort', async () => {
  for (const [effort, maxTokens, expected] of [
    ...[undefined, 'low', 'medium', 'high', 'xhigh', 'max'].map(effort => [effort, undefined, 96000]),
    ['high', 1, 1], ['high', 4000, 4000], ['low', 90000, 90000], ['high', 96000, 96000],
  ]) {
    const { client, requests, lookups } = fakeClient(message([thinking], 'pause_turn'), answer);
    const retrieve = client.models.retrieve;
    client.models.retrieve = async (...args) => { await retrieve(...args); return { max_tokens: 96000 }; };
    const r = await runAnthropic({ ...opts, client, effort, maxTokens });
    assert.equal(r.text, 'OK', r.error);
    assert.deepEqual(lookups, [{ model: opts.model, signal: requests[0].signal }]);
    assert.deepEqual(requests.map(r => [r.method, r.body.max_tokens]), [['stream', expected], ['stream', expected]]);
    assert.deepEqual(requests[0].body.output_config, effort ? { effort } : undefined);
  }
});

test('maxTokens must be an integer within the retrieved model ceiling', async () => {
  for (const maxTokens of [0, -1, 1.5, 96001, '32000', null]) {
    const { client, requests } = fakeClient();
    client.models.retrieve = async () => ({ max_tokens: 96000 });
    const r = await runAnthropic({ ...opts, client, maxTokens });
    assert.match(r.error, /maxTokens must be an integer between 1 and 96000/);
    assert.equal(requests.length, 0);
  }
});

test('failed or invalid model lookup falls back to 128000 with a warning', async () => {
  for (const info of [Error('synthetic lookup failure'), {}, { max_tokens: null }, { max_tokens: 0 }, { max_tokens: 1.5 }, { max_tokens: '128000' }]) {
    const { client, requests } = fakeClient(answer);
    client.models.retrieve = async () => { if (info instanceof Error) throw info; return info; };
    const events = [];
    const r = await runAnthropic({ ...opts, client, onEvent: e => events.push(e) });
    assert.equal(r.text, 'OK', r.error);
    assert.equal(requests[0].body.max_tokens, 128000);
    const warnings = events.filter(e => e.kind === 'warning');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].text, /fallback max_tokens 128000/);
    assert.ok(warnings[0].text.includes(info instanceof Error ? info.message : 'missing or invalid model max_tokens'));
  }
});

test('max_tokens retries only once with a capped ceiling; a nonempty text is returned', async () => {
  const exhausted = message([thinking], 'max_tokens');
  for (const [maxTokens, retryLimit] of [[8192, 16384], [16384, 32768], [90000, 128000]]) {
    const { client, requests } = fakeClient(exhausted, exhausted);
    const r = await runAnthropic({ ...opts, client, maxTokens });
    assert.equal(r.ok, false);
    assert.match(r.error, new RegExp(`max_tokens esgotado no pensamento \\(teto ${retryLimit}\\)`));
    assert.deepEqual(requests.map(r => r.body.max_tokens), [maxTokens, retryLimit]);
    assert.equal(requests[1].method, 'stream');
    assert.deepEqual(requests[0].body.messages, requests[1].body.messages);
  }
  const { client, requests } = fakeClient(message(answer.content, 'max_tokens'));
  const truncated = await runAnthropic({ ...opts, client });
  assert.equal(truncated.text, 'OK');
  assert.equal(truncated.stop_reason, 'max_tokens');
  assert.equal(requests.length, 1);
});

test('without a budget, max_tokens exhaustion at the model ceiling does not retry', async () => {
  for (const maxTokens of [undefined, 128000]) {
    const { client, requests } = fakeClient(message([thinking], 'max_tokens', { input_tokens: 12, output_tokens: 128000 }));
    const r = await runAnthropic({ ...opts, client, effort: 'high', maxTokens });
    assert.match(r.error, /max_tokens esgotado no pensamento \(teto 128000\)/);
    assert.deepEqual(r.usage, tokenUsage(12, 128000));
    assert.deepEqual(requests.map(r => r.body.max_tokens), [128000]);
    assert.deepEqual(requests[0].body.output_config, { effort: 'high' });
  }
});

test('tool blocks execute only with stop_reason tool_use', async () => {
  for (const stopReason of ['end_turn', 'stop_sequence', 'model_context_window_exceeded', null]) {
    for (const text of [[], answer.content]) {
      const { client, requests } = fakeClient(message([...text, ...call('list_files', { path: '.' })], stopReason), answer);
      const events = [];
      const r = await runAnthropic({ ...opts, client, onEvent: e => events.push(e) });
      assert.equal(requests.length, 1);
      assert.deepEqual(events.map(e => e.kind), ['usage']);
      if (text.length) {
        assert.equal(r.ok, true, r.error);
        assert.equal(r.text, 'OK');
        assert.equal(r.stop_reason, stopReason);
      } else {
        assert.equal(r.ok, false);
        assert.match(r.error, /tools were not executed/);
      }
    }
  }
});

test('pause_turn sends all assistant blocks back and continues; refusal is an error', async () => {
  const content = [thinking, redactedThinking, { type: 'text', text: 'partial pause' }];
  const paused = fakeClient(message(content, 'pause_turn'), answer);
  assert.equal((await runAnthropic({ ...opts, client: paused.client })).text, 'OK');
  assert.deepEqual(paused.requests[1].body.messages, [{ role: 'user', content: opts.prompt }, { role: 'assistant', content }]);
  const refused = fakeClient(message([...answer.content, ...call('list_files', { path: '.' })], 'refusal'));
  const events = [];
  const r = await runAnthropic({ ...opts, client: refused.client, onEvent: e => events.push(e) });
  assert.equal(r.ok, false);
  assert.match(r.error, /refusal/);
  assert.deepEqual(events.filter(e => e.kind !== 'usage'), []);
  assert.equal(refused.requests.length, 1);
});

test('tool_use cut off by max_tokens never executes or enters history', async () => {
  const truncated = message([...answer.content, ...call('read_file', {})], 'max_tokens');
  const complete = message(call('list_files', { path: '.' }), 'tool_use');
  const { client, requests } = fakeClient(truncated, complete, answer);
  const events = [];
  const r = await runAnthropic({ ...opts, client, effort: 'medium', maxTokens: 16384, onEvent: e => events.push(e) });
  assert.equal(r.text, 'OK', r.error);
  assert.deepEqual(requests.map(r => [r.method, r.body.max_tokens]), [['stream', 16384], ['stream', 32768], ['stream', 16384]]);
  assert.deepEqual(requests[0].body.messages, requests[1].body.messages);
  assert.deepEqual(requests[2].body.messages[1].content, complete.content);
  assert.deepEqual(events.filter(e => e.kind !== 'usage').map(e => e.text), ['tool: list_files']);
  const exhausted = fakeClient(truncated);
  const failedEvents = [];
  const failed = await runAnthropic({ ...opts, client: exhausted.client, onEvent: e => failedEvents.push(e) });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /max_tokens esgotado durante tool_use \(teto 128000\)/);
  assert.equal(exhausted.requests.length, 1);
  assert.deepEqual(failedEvents.filter(e => e.kind !== 'usage'), []);
});

test('error after partial consumption returns accumulated usage', async () => {
  const { client, requests } = fakeClient(message(call('list_files', { path: '.' }), 'tool_use'), Error('synthetic transport failure'));
  const r = await runAnthropic({ ...opts, client });
  assert.equal(r.ok, false);
  assert.match(r.error, /synthetic transport failure/);
  assert.deepEqual(r.usage, tokenUsage(12, 3));
  assert.equal(requests.length, 2);
  const refusal = fakeClient(message([], 'refusal', { input_tokens: 7, output_tokens: 2 }));
  assert.deepEqual((await runAnthropic({ ...opts, client: refusal.client })).usage, tokenUsage(7, 2));
  const noResponse = fakeClient(Error('synthetic initial error'));
  assert.deepEqual((await runAnthropic({ ...opts, client: noResponse.client })).usage, tokenUsage(0, 0));
});

test('failed stream returns latest reported usage without counting snapshots twice', async () => {
  const client = { models: { retrieve: async () => modelInfo }, messages: { stream() {
    let listener;
    return {
      on(name, fn) { if (name === 'streamEvent') listener = fn; return this; },
      async finalMessage() {
        listener({}, { usage: tokenUsage(18, 1, 100, 200) });
        listener({}, { usage: tokenUsage(18, 5, 100, 200) });
        throw Error('synthetic interrupted stream');
      },
    };
  } } };
  const events = [];
  const r = await runAnthropic({ ...opts, client, effort: 'high', onEvent: e => events.push(e) });
  assert.equal(r.ok, false);
  assert.match(r.error, /interrupted stream/);
  assert.deepEqual(r.usage, tokenUsage(18, 5, 100, 200));
  assert.equal(events[0].weighted_tokens, 188);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].usage, r.usage);
});

test('usage event for every turn and retry contains only numeric usage and safe labels', async () => {
  const secretMarker = 'synthetic private content marker';
  const { client } = fakeClient(
    message([{ type: 'text', text: secretMarker }, thinking, redactedThinking], 'pause_turn', { input_tokens: 10, output_tokens: 2, extra: secretMarker }),
    message([thinking], 'max_tokens', { input_tokens: 20, output_tokens: 4 }),
    message(answer.content, 'end_turn', { input_tokens: 30, output_tokens: 6 }),
  );
  const events = [];
  const r = await runAnthropic({ ...opts, client, maxTokens: 8192, onEvent: e => events.push(e) });
  assert.equal(r.ok, true);
  assert.deepEqual(events.map(({ kind, turn, attempt, usage, cumulative, weighted_tokens }) => ({ kind, turn, attempt, usage, cumulative, weighted_tokens })), [
    { kind: 'usage', turn: 1, attempt: 1, usage: tokenUsage(10, 2), cumulative: tokenUsage(10, 2), weighted_tokens: 20 },
    { kind: 'usage', turn: 2, attempt: 1, usage: tokenUsage(20, 4), cumulative: tokenUsage(30, 6), weighted_tokens: 60 },
    { kind: 'usage', turn: 2, attempt: 2, usage: tokenUsage(30, 6), cumulative: tokenUsage(60, 12), weighted_tokens: 120 },
  ]);
  assert.deepEqual(r.usage, events.at(-1).cumulative);
  const serialized = JSON.stringify(events);
  for (const marker of [key, secretMarker, thinking.thinking, thinking.signature, redactedThinking.data]) assert.ok(!serialized.includes(marker), 'usage events must not expose sensitive data');
});

const weight = usage => (20 * usage.input_tokens + 25 * usage.cache_creation_input_tokens + 2 * usage.cache_read_input_tokens + 100 * usage.output_tokens) / 20;
const admittedInput = 2153; // ceil(100 * 1.05) + 2048
// The same scripted server replies are used with HTTP and the installed SDK's
// injected fetch (the latter works in environments with loopback disabled).
async function cacheConversation(invoke) {
  const requests = [], events = [];
  const replies = [
    [call('list_files', { path: '.' }), 'tool_use', tokenUsage(100, 10, 300_000)],
    [[thinking, redactedThinking], 'pause_turn', tokenUsage(200, 20, 100_000, 300_000)],
    [[thinking], 'max_tokens', tokenUsage(300, 32_000, 0, 400_000)],
    [call('list_files', { path: '.' }), 'tool_use', tokenUsage(400, 40, 10_000, 400_000)],
    [answer.content, 'end_turn', tokenUsage(500, 50, 0, 410_000)],
  ];
  const next = body => {
    requests.push(body);
    assert.ok(replies.length, 'unexpected extra generation');
    return replies.shift();
  };
  const r = await invoke(next, e => { if (e.kind === 'usage') events.push(e); });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.text, 'OK');
  assert.equal(requests.length, 5);
  const marker = { type: 'ephemeral', ttl: '5m' };
  for (const body of requests) {
    assert.deepEqual(body.cache_control, marker, 'automatic breakpoint on last cacheable block');
    assert.deepEqual(body.system.at(-1).cache_control, marker);
    assert.deepEqual(body.tools.at(-1).cache_control, marker);
    assert.equal((JSON.stringify(body).match(/"cache_control"/g) ?? []).length, 3);
    assert.equal(body.messages.some(m => JSON.stringify(m).includes('cache_control')), false);
    assert.deepEqual(body.output_config, { effort: 'high' });
  }
  assert.deepEqual(requests.map(b => b.messages.length), [1, 3, 4, 4, 6]);
  assert.deepEqual(requests[2].messages, requests[3].messages, 'retry must not append truncated response');
  assert.deepEqual(requests[2].messages.at(-1).content, [thinking, redactedThinking]);
  assert.deepEqual(requests.map(b => b.max_tokens), [32000, 32000, 32000, 64000, 32000]);
  assert.deepEqual(events.map(e => [e.turn, e.attempt]), [[1,1], [2,1], [3,1], [3,2], [4,1]]);
  assert.deepEqual(events.map(e => e.usage), [
    tokenUsage(100, 10, 300_000), tokenUsage(200, 20, 100_000, 300_000),
    tokenUsage(300, 32_000, 0, 400_000), tokenUsage(400, 40, 10_000, 400_000),
    tokenUsage(500, 50, 0, 410_000),
  ]);
  assert.deepEqual(r.usage, tokenUsage(1500, 32120, 410_000, 1_510_000));
  assert.ok(r.usage.input_tokens + r.usage.cache_creation_input_tokens + r.usage.cache_read_input_tokens > 1_000_000);
  assert.equal(events.at(-1).weighted_tokens, 825600);
  assert.deepEqual(events.at(-1).cumulative, r.usage);
}

test('cache: fake HTTP server returns usage and movable breakpoint across turns and retry', async () => {
  await cacheConversation(async (next, onEvent) => {
    let result;
    await server((body, res) => reply(res, ...next(body)), async baseURL => {
      result = await runAnthropic({ ...opts, baseURL, effort: 'high', maxTokens: 32000, onEvent });
    });
    return result;
  });
});

test('cache: installed SDK decodes scripted SSE with no network', async () => {
  await cacheConversation(async (next, onEvent) => {
    const client = new Anthropic({ apiKey: key, maxRetries: 0, fetch: async (url, init) => {
      if (isModelLookup(url)) return modelResponse();
      return new Response(sseEvents(...next(JSON.parse(init.body))).map(encodeSSE).join(''), { headers: { 'content-type': 'text/event-stream' } });
    } });
    return runAnthropic({ ...opts, client, effort: 'high', maxTokens: 32000, onEvent });
  });
});

test('cache: cost-equivalent 1M cap includes all counters, accepts equality and rejects fractional excess', async () => {
  for (const [reported, expected, ok] of [
    [tokenUsage(0, 0, 800_000), 1_000_000, true],
    [tokenUsage(0, 0, 800_001), 1_000_001.25, false],
    [tokenUsage(0, 0, 0, 10_000_000), 1_000_000, true],
    [tokenUsage(0, 0, 0, 10_000_001), 1_000_000.1, false],
    [tokenUsage(999_995, 1), 1_000_000, true],
    [tokenUsage(999_996, 1), 1_000_001, false],
    [tokenUsage(0, 0, 799_999, 13), 1_000_000.05, false],
  ]) {
    const { client, requests } = fakeClient(message(answer.content, 'end_turn', reported));
    const events = [];
    const r = await runAnthropic({ ...opts, client, onEvent: e => events.push(e) });
    assert.equal(r.ok, ok, r.error);
    if (!ok) assert.match(r.error, /Input token limit exceeded/);
    assert.equal(requests.length, 1);
    assert.equal(events[0].weighted_tokens, expected);
    assert.deepEqual(r.usage, reported);
  }
  const { client, requests } = fakeClient(message([thinking], 'max_tokens', tokenUsage(0, 1, 800_000)), answer);
  const r = await runAnthropic({ ...opts, client });
  assert.match(r.error, /Input token limit exceeded/);
  assert.equal(requests.length, 1, 'over-cap attempt cannot retry');
});

test('cache: cached context does not raise the 40-turn limit', async () => {
  const paused = message([thinking], 'pause_turn', tokenUsage(1, 1, 0, 100));
  const { client, requests } = fakeClient(...Array(40).fill(paused), answer);
  const r = await runAnthropic({ ...opts, client, effort: 'high' });
  assert.match(r.error, /Tool turn limit reached \(40\)/);
  assert.equal(requests.length, 40);
  assert.deepEqual(r.usage, tokenUsage(40, 40, 0, 4000));
  for (const { body } of requests) {
    assert.equal((JSON.stringify(body).match(/"cache_control"/g) ?? []).length, 3);
  }
});

test('cache: negative control preserves old weighted accounting without cached tokens', async t => {
  const replies = [
    message([thinking], 'pause_turn', { input_tokens: 10, output_tokens: 2 }),
    message([thinking], 'max_tokens', { input_tokens: 20, output_tokens: 4, cache_creation_input_tokens: null, cache_read_input_tokens: null }),
    message(answer.content, 'end_turn', tokenUsage(30, 6)),
  ];
  const { client, requests } = fakeClient(...replies);
  const events = [];
  const r = await runAnthropic({ ...opts, client, maxTokens: 8192, onEvent: e => events.push(e) });
  assert.equal(r.ok, true, r.error);
  assert.equal(requests.length, 3);
  let old = 0;
  for (const [i, e] of events.entries()) {
    old += replies[i].usage.input_tokens + 5 * replies[i].usage.output_tokens;
    assert.equal(e.weighted_tokens, old);
    assert.equal(e.usage.cache_creation_input_tokens, 0);
    assert.equal(e.usage.cache_read_input_tokens, 0);
    t.diagnostic(`turn ${e.turn} attempt ${e.attempt}: old=${old}, new=${e.weighted_tokens}, cache_creation=0, cache_read=0`);
  }
  assert.deepEqual(r.usage, tokenUsage(60, 12));
});

test('cache: explicit budget reserves write price and validates all raw input', async () => {
  const modelCapped = fakeClient(answer);
  assert.equal((await runAnthropic({ ...opts, client: modelCapped.client, effort: 'low', budgetTokens: 700000 })).ok, true);
  assert.equal(modelCapped.requests[0].body.max_tokens, 128000);
  const exact = fakeClient(message(answer.content, 'end_turn', tokenUsage(0, 1024, admittedInput)));
  const r = await runAnthropic({ ...opts, client: exact.client, budgetTokens: 7812 });
  assert.equal(r.ok, true, r.error);
  assert.equal(exact.requests[0].body.max_tokens, 1024);
  assert.equal(weight(r.usage), 7811.25);
  const excess = fakeClient(message(answer.content, 'end_turn', tokenUsage(0, 1, 0, admittedInput + 1)));
  const diverged = await runAnthropic({ ...opts, client: excess.client, budgetTokens: 7812 });
  assert.match(diverged.error, /estimativa_divergente.*2154.*2153/);
  assert.deepEqual(diverged.usage, tokenUsage(0, 1, 0, 2154));
});

test('budget admission counts exact context and bounds every turn and max_tokens retry', async () => {
  const { client, requests, counts } = fakeClient(
    message(call('list_files', { path: '.' }), 'tool_use', { input_tokens: 1000, output_tokens: 100 }),
    message([thinking], 'max_tokens', { input_tokens: 1000, output_tokens: 8192 }),
    message(answer.content, 'end_turn', { input_tokens: 2000, output_tokens: 16000 }),
  );
  const events = [];
  const r = await runAnthropic({ ...opts, client, effort: 'low', maxTokens: 8192, budgetTokens: 150000, onEvent: e => events.push(e) });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(requests.map(r => r.body.max_tokens), [8192, 8192, 16384]);
  assert.equal(counts.length, 3);
  for (let i = 0; i < requests.length; i++) {
    const { max_tokens, ...context } = requests[i].body;
    assert.deepEqual(counts[i].body, context);
    assert.equal(counts[i].signal, requests[i].signal);
  }
  assert.deepEqual(requests[1].body.messages, requests[2].body.messages);
  assert.deepEqual(r.usage, tokenUsage(4000, 24292));
  assert.equal(weight(r.usage), 125460);
  for (const e of events.filter(e => e.kind === 'usage')) assert.ok(e.weighted_tokens <= 150000);
  const exact = fakeClient(answer);
  assert.equal((await runAnthropic({ ...opts, client: exact.client, effort: 'high', budgetTokens: 7812 })).ok, true);
  assert.equal(exact.requests[0].body.max_tokens, 1024);
  assert.equal(exact.requests[0].method, 'stream');
  const noBudget = fakeClient(answer);
  assert.equal((await runAnthropic({ ...opts, client: noBudget.client, effort: 'high' })).ok, true);
  assert.equal(noBudget.counts.length, 0);
  assert.equal(noBudget.requests[0].body.max_tokens, 128000);
});

test('max_tokens exhaustion at admitted ceiling refuses a retry with lower or equal cap', async () => {
  for (const [budgetTokens, initialCap, retryCap, expectedCounts] of [[30000, 5461, null, 1], [80000, 8192, 6849, 2], [86712, 8192, 8192, 2]]) {
    const { client, requests, counts } = fakeClient(message([thinking], 'max_tokens', { input_tokens: 2100, output_tokens: initialCap }), answer);
    const r = await runAnthropic({ ...opts, client, effort: 'low', maxTokens: 8192, budgetTokens });
    assert.equal(r.ok, false);
    assert.match(r.error, /orcamento_insuficiente/);
    if (retryCap !== null) assert.match(r.error, new RegExp(`teto da retentativa ${retryCap} <= teto anterior ${initialCap}`));
    assert.deepEqual(r.usage, tokenUsage(2100, initialCap));
    assert.ok(weight(r.usage) <= budgetTokens);
    assert.deepEqual(requests.map(r => r.body.max_tokens), [initialCap]);
    assert.equal(counts.length, expectedCounts);
  }
});

test('orcamento_insuficiente refuses unsendable turns and returns partial usage', async () => {
  for (const stopReason of ['tool_use', 'max_tokens', 'pause_turn']) {
    const content = stopReason === 'tool_use' ? call('list_files', { path: '.' }) : [thinking];
    const next = fakeClient(message(content, stopReason), answer);
    const failed = await runAnthropic({ ...opts, client: next.client, budgetTokens: 7838 });
    assert.equal(failed.ok, false);
    assert.match(failed.error, /orcamento_insuficiente.*peso 27.*max_tokens 1023 < 1024/);
    assert.deepEqual(failed.usage, tokenUsage(12, 3));
    assert.equal(next.requests.length, 1);
    assert.equal(next.counts.length, 2);
  }
  const noSaldo = fakeClient(answer);
  const denied = await runAnthropic({ ...opts, client: noSaldo.client, budgetTokens: 7811 });
  assert.match(denied.error, /orcamento_insuficiente/);
  assert.deepEqual(denied.usage, tokenUsage(0, 0));
  assert.equal(noSaldo.requests.length, 0);
  for (const budgetTokens of [0, -1, 1.5, Infinity, '40', null]) {
    const invalid = fakeClient();
    const failed = await runAnthropic({ ...opts, client: invalid.client, budgetTokens });
    assert.match(failed.error, /positive safe integer/);
    assert.equal(invalid.requests.length, 0);
  }
});

test('estimativa_divergente reports actual usage and stops even on the final answer', async () => {
  for (const stopReason of ['tool_use', 'end_turn', 'max_tokens']) {
    const content = stopReason === 'tool_use' ? call('list_files', { path: '.' }) : answer.content;
    const next = fakeClient(message(content, stopReason, { input_tokens: admittedInput + 1, output_tokens: 3 }), answer);
    const events = [];
    const r = await runAnthropic({ ...opts, client: next.client, budgetTokens: 20000, onEvent: e => events.push(e) });
    assert.equal(r.ok, false);
    assert.match(r.error, /estimativa_divergente.*2154.*2153/);
    assert.deepEqual(r.usage, tokenUsage(2154, 3));
    assert.equal(next.requests.length, 1);
    assert.deepEqual(events.map(e => e.kind), ['usage', 'estimativa_divergente']);
  }
  const impossible = fakeClient(message(answer.content, 'end_turn', { input_tokens: 8000, output_tokens: 1 }));
  const r = await runAnthropic({ ...opts, client: impossible.client, budgetTokens: 7812 });
  assert.match(r.error, /estimativa_divergente/);
  assert.deepEqual(r.usage, tokenUsage(8000, 1));
});

test('input above countTokens but within entrada_adm continues without estimativa_divergente', async () => {
  for (const effort of ['low', 'high']) {
    // countTokens returns 100; the admission includes the margin and reserves 2153.
    // Exercise both the interior of the margin and equality at the upper boundary.
    const actualInputs = [101, admittedInput - 1, admittedInput];
    const { client, requests, counts } = fakeClient(
      message([thinking], 'pause_turn', { input_tokens: actualInputs[0], output_tokens: 3 }),
      message([thinking], 'pause_turn', { input_tokens: actualInputs[1], output_tokens: 3 }),
      message(answer.content, 'end_turn', { input_tokens: actualInputs[2], output_tokens: 3 }),
    );
    const events = [];
    const r = await runAnthropic({ ...opts, client, effort, budgetTokens: 100000, onEvent: e => events.push(e) });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.text, 'OK');
    assert.equal(requests.length, 3);
    assert.equal(counts.length, 3);
    assert.ok(requests.every(r => r.method === 'stream'));
    assert.deepEqual(events.map(e => e.kind), ['usage', 'usage', 'usage']);
    assert.deepEqual(events.map(e => e.usage.input_tokens), actualInputs);
    assert.deepEqual(r.usage, tokenUsage(4406, 9));
  }
});

test('budget debits network failure reservation before retry and readmits max_tokens retry', async () => {
  const { client, requests, counts } = fakeClient(Error('synthetic network disconnect'), message([thinking], 'max_tokens', { input_tokens: 12, output_tokens: 8192 }), message(answer.content, 'end_turn', { input_tokens: 2000, output_tokens: 16000 }));
  const events = [];
  const r = await runAnthropic({ ...opts, client, maxTokens: 8192, budgetTokens: 180000, onEvent: e => events.push(e) });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(requests.map(r => r.body.max_tokens), [8192, 8192, 16384]);
  assert.equal(counts.length, 3);
  assert.deepEqual(events[0].usage, tokenUsage(0, 8192, admittedInput));
  assert.equal(events[0].estimated, true);
  assert.deepEqual(r.usage, { ...tokenUsage(2012, 32384, admittedInput), estimated: true });
  assert.ok(weight(r.usage) <= 180000);
  for (const e of events) assert.ok(e.weighted_tokens <= 180000);
  const blocked = fakeClient(Error('synthetic network disconnect'), answer);
  const failed = await runAnthropic({ ...opts, client: blocked.client, budgetTokens: 7812 });
  assert.match(failed.error, /orcamento_insuficiente/);
  assert.deepEqual(failed.usage, { ...tokenUsage(0, 1024, admittedInput), estimated: true });
  assert.equal(weight(failed.usage), 7811.25);
  assert.equal(blocked.requests.length, 1);
  assert.equal(blocked.counts.length, 1);
});

// Exercise the installed SDK's real SSE decoder and raw-byte idle watchdog,
// without opening a socket or invoking the Anthropic API.
function timedSSE(timeline, signal, trace) {
  let timer;
  const body = new ReadableStream({
    start(controller) {
      let i = 0;
      const next = () => {
        if (i === timeline.length) { controller.close(); return; }
        const [delay, event] = timeline[i++];
        timer = setTimeout(() => {
          trace.push(event.delta?.type ?? event.type);
          controller.enqueue(new TextEncoder().encode(encodeSSE(event)));
          next();
        }, delay);
      };
      signal.addEventListener('abort', () => { clearTimeout(timer); controller.error(new DOMException('aborted', 'AbortError')); }, { once: true });
      next();
    },
    cancel() { clearTimeout(timer); },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

test('real SDK stream: thinking and ping activity survive idle; idle and total deadline still abort', async t => {
  const [start, ...completion] = sseEvents(answer.content);
  const thinkStart = { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } };
  const delta = { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'synthetic private thought' } };
  const sig = { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'synthetic signature' } };
  const stop = { type: 'content_block_stop', index: 0 };
  const ping = { type: 'ping' };
  const finish = completion.map(e => e.index === 0 ? { ...e, index: 1 } : e);
  for (const [label, idleMs, timeoutMs, timeline, expected] of [
    ['thinking + ping', 180, 3000, [[0, start], [0, thinkStart], [70, delta], [70, delta], [70, ping], [70, ping], [70, ping], [70, sig], [0, stop], ...finish.map(e => [0, e])], 'OK'],
    ['silent body with idle enabled', 100, 3000, [[0, start], [0, thinkStart], [500, delta]], 'idle timeout after 100ms'],
    ['active body with hard deadline', 180, 250, [[0, start], [0, thinkStart], ...Array.from({ length: 15 }, () => [50, delta])], 'timed out after 250ms'],
  ]) {
    const wire = [], parsed = [], progress = [];
    const sdk = new Anthropic({ apiKey: key, maxRetries: 0, fetch: async (url, init) => {
      if (isModelLookup(url)) return modelResponse();
      assert.equal(JSON.parse(init.body).stream, true);
      return timedSSE(timeline, init.signal, wire);
    } });
    const originalStream = sdk.messages.stream.bind(sdk.messages);
    sdk.messages.stream = (body, options) => {
      assert.equal(options.streamIdleTimeout, idleMs);
      const stream = originalStream(body, options);
      stream.on('streamEvent', e => parsed.push(e.delta?.type ?? e.type));
      return stream;
    };
    const r = await runAnthropic({ ...opts, client: sdk, effort: 'high', maxTokens: 8192, idleMs, timeoutMs, onEvent: e => progress.push(e) });
    t.diagnostic(`${label}: wire=[${wire.join(', ')}]; streamEvent=[${parsed.join(', ')}]; outcome=${r.error ?? r.text}`);
    if (expected === 'OK') {
      assert.equal(r.text, 'OK', r.error);
      assert.equal(parsed.filter(e => e === 'thinking_delta').length, 2);
      assert.equal(wire.filter(e => e === 'ping').length, 3);
      assert.ok(!parsed.includes('ping'), 'SDK filters transport pings');
    } else {
      assert.equal(r.ok, false);
      assert.equal(r.error, expected === 'timed out after 250ms' ? expected + ' (explicit --timeout)' : expected);
      assert.deepEqual(r.usage, tokenUsage(12, 0));
      if (label === 'active body with hard deadline') assert.ok(parsed.includes('thinking_delta'));
    }
    assert.ok(!JSON.stringify(progress).includes(delta.delta.thinking));
  }
});

test('idle off disables the SDK 300s watchdog even for the old non-streaming ceiling', async t => {
  const originalFetch = globalThis.fetch;
  const originalTimer = globalThis.setTimeout;
  const wire = [];
  let expectedMaxTokens;
  let implicitWatchdogs = 0;
  // If the old hidden default is still armed, reproduce its expiration quickly.
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 300_000) { implicitWatchdogs++; return originalTimer(fn, 20, ...args); }
    return originalTimer(fn, ms, ...args);
  };
  globalThis.fetch = async (url, init) => {
    if (isModelLookup(url)) return modelResponse();
    const body = JSON.parse(init.body);
    assert.equal(body.max_tokens, expectedMaxTokens);
    assert.equal(body.stream, true);
    const events = sseEvents(answer.content);
    return timedSSE(events.map((e, i) => [i === 1 ? 80 : 0, e]), init.signal, wire);
  };
  try {
    for (const [effort, ceiling] of [['low', 128000], ['high', 128000]]) {
      expectedMaxTokens = ceiling;
      wire.length = 0;
      const r = await runAnthropicProduction({ ...opts, effort, idleMs: 0 });
      t.diagnostic(`idle off, effort=${effort}: wire=[${wire.join(', ')}]; implicit 300s timers=${implicitWatchdogs}; outcome=${r.error ?? r.text}`);
      assert.equal(r.text, 'OK', r.error);
      assert.equal(implicitWatchdogs, 0);
    }
  } finally { globalThis.fetch = originalFetch; globalThis.setTimeout = originalTimer; }
});

test('answer, usage, effort and retry', async () => {
  let n = 0; const events = [];
  await server((body, res) => { n++; assert.equal(body.output_config.effort, 'high'); assert.equal(body.max_tokens, 128000); assert.equal(body.stream, true); if (n === 1) { res.writeHead(429, { 'retry-after': '0', 'content-type': 'application/json' }); res.end('{"error":{"message":"retry"}}'); } else replyStream(res, 'OK'); }, async (baseURL) => {
    const r = await runAnthropic({ ...opts, effort: 'high', baseURL, onEvent: e => events.push(e) });
    assert.equal(r.text, 'OK'); assert.equal(n, 2); assert.deepEqual(r.usage, tokenUsage(12, 3));
  });
});
test('tool loop reads only allowed files', async () => {
  writeFileSync(path.join(root, 'ok.txt'), 'allowed content'); writeFileSync(path.join(root, '.env'), 'ENV_SECRET'); writeFileSync(path.join(root, 'crossmodel.key'), 'KEY_SECRET');
  execFileSync('git', ['-C', root, 'add', '--', 'ok.txt']); fixtureHead(root);
  mkdirSync(path.join(root, '.aws')); writeFileSync(path.join(root, '.aws', 'credentials'), 'AWS_SECRET');
  writeFileSync(path.join(dir, 'outside'), 'OUTSIDE_SECRET'); mkdirSync(root + '-other'); writeFileSync(path.join(root + '-other', 'secret'), 'PREFIX_SECRET'); symlinkSync(path.join(dir, 'outside'), path.join(root, 'link'));
  for (const [name, file, expected] of [['read_file','ok.txt','allowed content'], ['read_file','../outside',null], ['read_file','link',null], ['read_file',root + '-other/secret',null], ['read_file','.env',null], ['read_file','crossmodel.key',null], ['read_file','.aws/credentials',null]]) {
    let n = 0;
    await server((body, res) => { if (!n++) reply(res, call(name, { path: file }), 'tool_use'); else { const result = body.messages.at(-1).content[0]; if (expected) assert.equal(result.content, expected); else { assert.equal(result.is_error, true); assert.doesNotMatch(result.content, /SECRET/); } reply(res, [{ type: 'text', text: 'done' }]); } }, async baseURL => assert.equal((await runAnthropic({ ...opts, baseURL })).ok, true));
  }
});
test('key preflight, write refusal, and alias', () => {
  const previous = process.env.CROSSMODEL_ANTHROPIC_KEY_FILE;
  process.env.CROSSMODEL_ANTHROPIC_KEY_FILE = keyFile;
  try {
  assert.match(capabilityError('haiku55', { cwd: root }), /no Anthropic API key/);
  writeFileSync(keyFile, '', { mode: 0o600 }); assert.match(capabilityError('haiku55', { cwd: root }), /empty/);
  writeFileSync(keyFile, key); chmodSync(keyFile, 0o644); assert.match(capabilityError('haiku55', { cwd: root }), /chmod 600/);
  chmodSync(keyFile, 0o600); assert.equal(capabilityError('haiku55', { cwd: root }), null);
  const refusal = capabilityError('haiku55', { cwd: root, write: true });
  assert.ok(refusal && /write/.test(refusal), 'anthropic-sdk must refuse --write');
  assert.equal(BUILTIN_MODELS.haiku55.provider, 'anthropic-sdk');
  } finally { if (previous === undefined) delete process.env.CROSSMODEL_ANTHROPIC_KEY_FILE; else process.env.CROSSMODEL_ANTHROPIC_KEY_FILE = previous; }
});
test('SDK error redacts key and tool turns are capped', async () => {
  await server((body, res) => { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type:'error', error:{ type:'invalid_request_error', message: key } })); }, async baseURL => { const r = await runAnthropic({ ...opts, baseURL }); assert.equal(r.ok, false); assert.ok(!JSON.stringify(r).includes(key)); });
  let n = 0; await server((body, res) => { n++; reply(res, call('read_file', { path: 'ok.txt' }), 'tool_use'); }, async baseURL => { const r = await runAnthropic({ ...opts, baseURL, maxTurns: 2 }); assert.match(r.error, /turn limit/); assert.equal(n, 2); });
});
test('CLI error does not expose fake key on stdout stderr or log', async () => {
  const log = path.join(dir, 'run.log');
  const cliKeyFile = path.join(dir, 'cli-fake.key');
  const cliHome = path.join(dir, 'error-home'); mkdirSync(cliHome); configFor(cliHome);
  writeFileSync(cliKeyFile, key, { mode: 0o600 });
  let requests = 0;
  await server((body, res) => { requests++; res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type:'error', error:{ type:'invalid_request_error', message:key } })); }, async baseURL => {
    // The SDK's documented base URL environment is used solely by this fake-server test.
    const child = spawn(process.execPath, ['--import', preload, 'bin/crossmodel.mjs','--model','haiku55','--cwd',root,'--log',log,'hello'], { env: { ...process.env, HOME:cliHome, CROSSMODEL_ANTHROPIC_KEY_FILE:cliKeyFile, ANTHROPIC_BASE_URL:'http://127.0.0.1:1', FAKE_TEST_ENDPOINT:baseURL }, cwd: process.cwd() });
    let output = ''; child.stdout.on('data', c => output += c); child.stderr.on('data', c => output += c);
    await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    assert.equal(requests, 1, 'CLI must reach the fake server');
    assert.ok(!output.includes(key)); assert.ok(!readFileSync(log, 'utf8').includes(key));
  });
});
test('default turn cap and hard deadline', async () => {
  const capped = fakeClient(...Array.from({ length: 40 }, () => message(call('list_files', { path: '.' }), 'tool_use')), answer);
  const r = await runAnthropic({ ...opts, client: capped.client });
  assert.equal(capped.requests.length, 40);
  assert.match(r.error, /Tool turn limit reached \(40\)/);
  await server((body, res) => { res.writeHead(529, { 'retry-after': '1', 'content-type': 'application/json' }); res.end('{"error":{"message":"overloaded"}}'); }, async baseURL => { const start = Date.now(); const r = await runAnthropic({ ...opts, baseURL, timeoutMs: 100 }); assert.match(r.error, /timed out/); assert.ok(Date.now() - start < 2000); });
});
test('grep and list_files provide bounded read-only results', async () => {
  for (const [name, input, check] of [
    ['grep', { path: 'ok.txt', pattern: 'allowed' }, /allowed content/],
    ['list_files', { path: '.' }, /ok\.txt/],
  ]) {
    let n = 0; await server((body, res) => { if (!n++) reply(res, call(name, input), 'tool_use'); else { const content = body.messages.at(-1).content[0].content; assert.match(content, check); assert.doesNotMatch(content, /\.env|crossmodel\.key/); reply(res, [{ type:'text', text:'done' }]); } }, async baseURL => assert.equal((await runAnthropic({ ...opts, baseURL })).ok, true));
  }
});

// Exercise the real HEAD-only tool path via the injected Messages client.
async function pagedToolResult(cwd, input) {
  const { client, requests } = fakeClient(message(call('read_file', input), 'tool_use'), answer);
  const r = await runAnthropic({ ...opts, cwd, allowedRoots: [cwd], client });
  assert.equal(r.ok, true, r.error);
  assert.equal(requests.length, 2);
  const result = requests[1].body.messages.at(-1).content[0];
  assert.ok(Buffer.byteLength(result.content, 'utf8') <= 64 * 1024);
  return result;
}

test('read_file allows key prefix documentation and the content guard source', async () => {
  const repo = path.join(dir, 'key-prefix-docs'); mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]);
  const docs = 'Key prefixes: sk-ant-, sk-proj-, sk-svcacct-, sk-, AKIA, ASIA, rk_live_, sk_live_, AIza, glpat-, npm_, xoxa-, xoxb-, xoxe-, xoxo-, xoxp-, xoxr-, xoxs-, xapp-, ghp_, gho_, ghu_, ghs_, ghr_, hf_, github_pat_\n';
  const source = readFileSync(new URL('../lib/anthropic-sdk.mjs', import.meta.url), 'utf8');
  const files = { 'key-prefixes.txt': docs, 'anthropic-sdk.mjs': source };
  // Negative control: the pre-fix bare-prefix guard must refuse these fixtures, so this test discriminates.
  const OLD_PREFIX_GUARD = /sk-ant-|sk-proj-|sk-svcacct-|(?<![A-Za-z0-9])sk-|AKIA|ASIA|[sr]k_live_|AIza|glpat-|xox[abeoprs]-|xapp-|(?<![A-Za-z0-9])gh[pousr]_|(?<![A-Za-z0-9])hf_|github_pat_/;
  assert.ok(OLD_PREFIX_GUARD.test(docs) && OLD_PREFIX_GUARD.test(source));
  for (const [file, content] of Object.entries(files)) writeFileSync(path.join(repo, file), content);
  execFileSync('git', ['-C', repo, 'add', '--', ...Object.keys(files)]); fixtureHead(repo);
  for (const [file, content] of Object.entries(files)) {
    const result = await pagedToolResult(repo, { path: file });
    assert.equal(result.is_error, undefined, `${file}: ${result.content}`);
    assert.equal(result.content, content);
  }
});

async function verifyPagedReads(cwd, providers, small, diagnostic = () => {}) {
  const first = await pagedToolResult(cwd, { path: 'lib/providers.mjs' });
  assert.equal(first.is_error, undefined, first.content);
  const marker = first.content.match(/\n\[read_file: more lines; next_offset=(\d+)\]$/);
  assert.ok(marker, 'large HEAD blob must include continuation');
  const next = Number(marker[1]);
  const second = await pagedToolResult(cwd, { path: 'lib/providers.mjs', offset: next });
  assert.equal(second.is_error, undefined, second.content);
  assert.equal(first.content.slice(0, marker.index) + second.content, providers);
  diagnostic(`providers.mjs: ${Buffer.byteLength(providers)} bytes; first=${Buffer.byteLength(first.content)}, next_offset=${next}, second=${Buffer.byteLength(second.content)}; exact reconstruction`);

  for (const input of [{}, { offset: 0, limit: 1 }, { offset: 1000, limit: 1 }, { offset: 6000, limit: 1 }, { offset: 1_000_000 }]) {
    const result = await pagedToolResult(cwd, { path: 'synthetic-token.txt', ...input });
    assert.equal(result.is_error, true);
    assert.equal(result.content, 'Access denied or tool failed');
  }
  diagnostic('synthetic secret: generic refusal for every tested range');

  const original = await pagedToolResult(cwd, { path: 'small.txt' });
  assert.equal(original.is_error, undefined);
  assert.equal(original.content, small);
  diagnostic(`small file: ${Buffer.byteLength(small)} bytes, identical without offset`);
  const one = await pagedToolResult(cwd, { path: 'small.txt', offset: 0, limit: 1 });
  assert.equal(one.content, 'linha α\r\n\n[read_file: more lines; next_offset=1]');
  const last = await pagedToolResult(cwd, { path: 'small.txt', offset: 1, limit: 1 });
  assert.equal(last.content, 'última linha');
  assert.equal((await pagedToolResult(cwd, { path: 'small.txt', offset: 2 })).content, '');
  for (const input of [{ offset: -1 }, { offset: 0.5 }, { limit: 0 }, { limit: null }]) {
    const invalid = await pagedToolResult(cwd, { path: 'small.txt', ...input });
    assert.equal(invalid.is_error, true);
  }
  const exact = await pagedToolResult(cwd, { path: 'exact-limit.txt' });
  assert.equal(exact.is_error, undefined);
  assert.equal(exact.content, 'x'.repeat(65536));
  const oversized = await pagedToolResult(cwd, { path: 'oversized-line.txt' });
  assert.equal(oversized.is_error, true);
  assert.match(oversized.content, /64 KiB/);
  const tooLarge = await pagedToolResult(cwd, { path: 'oversized-blob.txt', offset: 1, limit: 1 });
  assert.equal(tooLarge.is_error, true);
  assert.match(tooLarge.content, /1 MiB full-content inspection limit/);
  const unicode = await pagedToolResult(cwd, { path: 'unicode.txt' });
  assert.equal(unicode.is_error, undefined);
  const unicodeMarker = unicode.content.match(/\n\[read_file: more lines; next_offset=(\d+)\]$/);
  assert.ok(unicodeMarker);
  const unicodeRest = await pagedToolResult(cwd, { path: 'unicode.txt', offset: Number(unicodeMarker[1]) });
  assert.equal(unicodeRest.is_error, undefined);
  assert.equal(unicode.content.slice(0, unicodeMarker.index) + unicodeRest.content, 'é'.repeat(20_000) + '\n' + 'é'.repeat(20_000) + '\n');
}

test('paged read_file reconstructs providers HEAD in two bounded pages and filters entire blob', async t => {
  const repo = path.join(dir, 'paged-head'); mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]);
  // Copy exactly the committed source into a self-contained Git fixture, since
  // the main checkout may use a linked/external Git object directory.
  const providers = execFileSync('git', ['show', 'HEAD:lib/providers.mjs'], { encoding: 'utf8' });
  assert.ok(Buffer.byteLength(providers) > 64 * 1024);
  const small = 'linha α\r\núltima linha';
  mkdirSync(path.join(repo, 'lib'));
  writeFileSync(path.join(repo, 'lib/providers.mjs'), providers);
  writeFileSync(path.join(repo, 'small.txt'), small);
  writeFileSync(path.join(repo, 'synthetic-token.txt'), 'ordinary line\n'.repeat(6000) + 'sk-ant-SYNTHETIC-TEST-ONLY-FAKE\n');
  writeFileSync(path.join(repo, 'exact-limit.txt'), 'x'.repeat(65536));
  writeFileSync(path.join(repo, 'oversized-line.txt'), 'x'.repeat(65537));
  writeFileSync(path.join(repo, 'oversized-blob.txt'), 'line\n'.repeat(220000));
  writeFileSync(path.join(repo, 'unicode.txt'), 'é'.repeat(20_000) + '\n' + 'é'.repeat(20_000) + '\n');
  execFileSync('git', ['-C', repo, 'add', '--', '.']); fixtureHead(repo);
  // Subsequent worktree edits must not change any page.
  writeFileSync(path.join(repo, 'lib/providers.mjs'), 'WORKTREE_ONLY');
  await verifyPagedReads(repo, providers, small, text => t.diagnostic(text));
});

test('all 12 tool calls in a single turn execute in order; total output budget remains', async () => {
  writeFileSync(path.join(root, 'twelve.txt'), 'twelve calls');
  execFileSync('git', ['-C', root, 'add', '--', 'twelve.txt']); fixtureHead(root);
  const calls = Array.from({ length: 12 }, (_, i) => ({ type: 'tool_use', id: `id_${i}`, name: 'read_file', input: { path: 'twelve.txt' } }));
  const sent = [];
  const client = new Anthropic({ apiKey: key, maxRetries: 0, fetch: async (url, init) => {
    if (isModelLookup(url)) return modelResponse();
    const body = JSON.parse(init.body);
    assert.equal(body.stream, true);
    sent.push({ body });
    const events = sent.length === 1 ? sseEvents(calls, 'tool_use') : sseEvents(answer.content);
    return new Response(events.map(encodeSSE).join(''), { headers: { 'content-type': 'text/event-stream' } });
  } });
  const r = await runAnthropic({ ...opts, client });
  assert.equal(r.text, 'OK', r.error);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].body.messages.at(-1).content, calls.map(c => ({ type: 'tool_result', tool_use_id: c.id, content: 'twelve calls' })));
  writeFileSync(path.join(root, 'large.txt'), 'x'.repeat(65536));
  execFileSync('git', ['-C', root, 'add', '--', 'large.txt']); fixtureHead(root);
  const fullTurn = n => message(Array.from({ length: 8 }, (_, i) => ({ type: 'tool_use', id: `id_${n}_${i}`, name: 'read_file', input: { path: 'large.txt' } })), 'tool_use');
  const overflow = fakeClient(fullTurn(1), fullTurn(2), answer);
  const failed = await runAnthropic({ ...opts, client: overflow.client });
  assert.match(failed.error, /512 KiB/);
  assert.equal(overflow.requests.length, 2);
  assert.equal(overflow.requests[1].body.messages.at(-1).content.reduce((n, b) => n + Buffer.byteLength(b.content), 0), 512 * 1024);
});
test('idle timeout aborts a stalled API request', async () => {
  await server((body, res) => { setTimeout(() => { if (!res.destroyed) reply(res, [{ type: 'text', text: 'late' }]); }, 250); }, async baseURL => {
    const r = await runAnthropic({ ...opts, baseURL, idleMs: 50 }); assert.equal(r.ok, false); assert.match(r.error, /idle timeout/);
  });
});


test('HOME roots are refused and symlinked HOME secrets stay blocked', async () => {
  const parent = path.join(dir, 'home-parent');
  const realHome = path.join(parent, 'actual-home');
  const fakeHome = path.join(dir, 'home-link');
  const aws = path.join(realHome, '.aws');
  const project = path.join(realHome, 'id_projeto');
  mkdirSync(aws, { recursive: true }); mkdirSync(path.join(project, '.aws'), { recursive: true });
  execFileSync('git', ['init', '-q', project]);
  symlinkSync(realHome, fakeHome, 'dir');
  writeFileSync(path.join(aws, 'credentials'), 'LEAK');
  writeFileSync(path.join(project, '.aws', 'credentials'), 'PROJECT_SECRET');
  writeFileSync(path.join(project, 'ok.txt'), 'project is readable');
  execFileSync('git', ['-C', project, 'add', '--', 'ok.txt']); fixtureHead(project);
  const previousHome = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    assert.equal(os.homedir(), fakeHome, 'test must use only the fake HOME');
    let requests = 0;
    await server((body, res) => { requests++; reply(res, [{ type: 'text', text: 'unexpected' }]); }, async baseURL => {
      for (const cwd of [fakeHome, parent]) {
        const result = await runAnthropic({ ...opts, cwd, baseURL });
        assert.equal(result.ok, false, `cwd equal to HOME or its ancestor must be refused: ${cwd}`);
        assert.match(result.error, /HOME.*ancestor|ancestor.*HOME/);
        assert.equal(requests, 0, 'root refusal must precede any API request');
      }
    });
    for (const [cwd, file, expected] of [[project, 'ok.txt', 'project is readable'], [project, '.aws/credentials', null], [path.join(fakeHome, '.aws'), 'credentials', null]]) {
      let requests = 0;
      await server((body, res) => {
        if (!requests++) reply(res, call('read_file', { path: file }), 'tool_use');
        else {
          const result = body.messages.at(-1).content[0];
          if (expected) assert.equal(result.content, expected);
          else { assert.equal(result.is_error, true); assert.doesNotMatch(result.content, /LEAK|PROJECT_SECRET/); }
          reply(res, [{ type: 'text', text: 'done' }]);
        }
      }, async baseURL => { assert.equal((await runAnthropic({ ...opts, cwd, baseURL, allowedRoots: [project, aws] })).ok, true); assert.equal(requests, 2); });
    }
  } finally { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; }
});

// Run the real CLI and SDK with a synthetic fetch implementation; no socket
// or Anthropic account is needed, and every unexpected URL is rejected.
async function verifyCliUsageSummaries(baseDir, cwd, diagnostic = () => {}) {
  const cases = [
    ['absent cache', { input_tokens: 12, output_tokens: 3 }, '12 input tokens, 3 output tokens'],
    ['zero cache', tokenUsage(12, 3), '12 input tokens, 3 output tokens'],
    ['null cache', { input_tokens: 12, output_tokens: 3, cache_creation_input_tokens: null, cache_read_input_tokens: null }, '12 input tokens, 3 output tokens'],
    ['cache creation only', { input_tokens: 12, output_tokens: 3, cache_creation_input_tokens: 3 }, '12 input tokens, 3 cache creation tokens, 0 cache read tokens, 3 output tokens; weighted 30.75'],
    ['cache read only', { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 1 }, '12 input tokens, 0 cache creation tokens, 1 cache read tokens, 3 output tokens; weighted 27.1'],
    ['both cache counters', tokenUsage(76, 123, 1234, 3_500_000), '76 input tokens, 1234 cache creation tokens, 3500000 cache read tokens, 123 output tokens; weighted 352233.5'],
    ['estimated debit', null, '0 input tokens, 2153 cache creation tokens, 0 cache read tokens, 1024 output tokens; weighted 7811.25 [estimated debit]'],
  ];
  for (const [label, usage, expectedSuffix] of cases) {
    const caseDir = path.join(baseDir, label.replaceAll(' ', '-'));
    mkdirSync(caseDir);
    const home = path.join(caseDir, 'home'); mkdirSync(home); configFor(home, [cwd]);
    const fakeKey = path.join(caseDir, 'fake.key'); writeFileSync(fakeKey, key, { mode: 0o600 });
    const fakeFetch = path.join(caseDir, 'fetch.mjs');
    const log = path.join(caseDir, 'usage.log');
    const response = sseEvents(answer.content, 'end_turn', usage ?? undefined).map(encodeSSE).join('');
    writeFileSync(fakeFetch, `globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if (url.origin !== 'https://api.anthropic.com') throw Error('unexpected origin');
      if (url.pathname === '/v1/models/' + ${JSON.stringify(opts.model)}) return new Response(JSON.stringify({max_tokens:128000}), {headers:{'content-type':'application/json'}});
      if (url.pathname === '/v1/messages/count_tokens' && ${usage === null}) return new Response(JSON.stringify({input_tokens:100}), {headers:{'content-type':'application/json'}});
      if (url.pathname !== '/v1/messages') throw Error('unexpected path');
      if (${usage === null}) throw new TypeError('synthetic transport disconnect');
      return new Response(${JSON.stringify(response)}, {headers:{'content-type':'text/event-stream'}});
    };`);
    const stdoutPath = path.join(caseDir, 'stdout.txt'), stderrPath = path.join(caseDir, 'stderr.txt');
    const stdoutFd = openSync(stdoutPath, 'w'), stderrFd = openSync(stderrPath, 'w');
    let child;
    try {
      child = spawn(process.execPath, ['--import', fakeFetch, 'bin/crossmodel.mjs', '--model', 'haiku55', '--cwd', cwd, '--log', log, ...(usage === null ? ['--budget-tokens', '7812'] : []), 'hello'], { cwd: process.cwd(), env: { ...process.env, HOME: home, CROSSMODEL_ANTHROPIC_KEY_FILE: fakeKey }, stdio: ['ignore', stdoutFd, stderrFd] });
    } finally { closeSync(stdoutFd); closeSync(stderrFd); }
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    const stdout = readFileSync(stdoutPath, 'utf8'), stderr = readFileSync(stderrPath, 'utf8');
    assert.equal(code, usage === null ? 2 : 0, stderr);
    assert.equal(stdout, usage === null ? '' : 'OK');
    const summary = 'crossmodel: usage: ' + expectedSuffix;
    const summaries = text => text.split('\n').filter(line => line.startsWith('crossmodel: usage: '));
    assert.deepEqual(summaries(stderr), [summary], label);
    assert.deepEqual(summaries(readFileSync(log, 'utf8')), [summary], label);
    diagnostic(`${label}: ${summary}`);
  }
}

test('CLI final usage includes nonzero cache counters and estimated debit, preserving no-cache summary', async t => {
  const base = path.join(dir, 'cli-usage-summary'); mkdirSync(base);
  await verifyCliUsageSummaries(base, root, text => t.diagnostic(text));
});

test('CLI quiet suppresses usage on stderr while log retains it', async () => {
  const cliHome = path.join(dir, 'quiet-home'); mkdirSync(cliHome); configFor(cliHome, [root], 20000);
  const cliKeyFile = path.join(dir, 'quiet-fake.key');
  const log = path.join(dir, 'quiet.log');
  writeFileSync(cliKeyFile, key, { mode: 0o600 });
  let requests = 0;
  await server((body, res) => { requests++; assert.equal(body.max_tokens, 20000); assert.equal(body.stream, true); replyStream(res, 'OK'); }, async baseURL => {
    const child = spawn(process.execPath, ['--import', preload, 'bin/crossmodel.mjs', '--quiet', '--model', 'haiku55', '--cwd', root, '--log', log, 'hello'], { env: { ...process.env, HOME: cliHome, CROSSMODEL_ANTHROPIC_KEY_FILE: cliKeyFile, ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', FAKE_TEST_ENDPOINT: baseURL }, cwd: process.cwd() });
    let stdout = '', stderr = '';
    child.stdout.on('data', c => stdout += c); child.stderr.on('data', c => stderr += c);
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    assert.equal(code, 0); assert.equal(requests, 1); assert.equal(stdout, 'OK'); assert.equal(stderr, '');
    assert.match(readFileSync(log, 'utf8'), /usage: 12 input tokens, 3 output tokens/);
  });
});

test('CLI warns on stderr about max_tokens text truncation even in quiet mode', async () => {
  const cliHome = path.join(dir, 'truncation-home'); mkdirSync(cliHome); configFor(cliHome);
  const cliKeyFile = path.join(dir, 'truncation-fake.key');
  const log = path.join(dir, 'truncation.log');
  writeFileSync(cliKeyFile, key, { mode: 0o600 });
  let requests = 0;
  await server((body, res) => { requests++; reply(res, answer.content, 'max_tokens'); }, async baseURL => {
    const child = spawn(process.execPath, ['--import', preload, 'bin/crossmodel.mjs', '--quiet', '--model', 'haiku55', '--cwd', root, '--log', log, 'hello'], { env: { ...process.env, HOME: cliHome, CROSSMODEL_ANTHROPIC_KEY_FILE: cliKeyFile, FAKE_TEST_ENDPOINT: baseURL }, cwd: process.cwd() });
    let stdout = '', stderr = '';
    child.stdout.on('data', c => stdout += c); child.stderr.on('data', c => stderr += c);
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    assert.equal(code, 0); assert.equal(requests, 1); assert.equal(stdout, 'OK');
    assert.match(stderr, /saída cortada por max_tokens/);
    assert.match(readFileSync(log, 'utf8'), /saída cortada por max_tokens/);
  });
});

test('injected client is ignored by production runAnthropic and public callModel', async () => {
  const cliHome = path.join(dir, 'injection-home'); mkdirSync(cliHome); configFor(cliHome);
  const cliKeyFile = path.join(dir, 'injection-fake.key');
  writeFileSync(cliKeyFile, key, { mode: 0o600 });
  const injected = fakeClient(message([{ type: 'text', text: 'injected result' }]));
  let requests = 0;
  await server((body, res) => { requests++; reply(res, answer.content); }, async baseURL => {
    const direct = await runAnthropicProduction({ ...opts, client: injected.client, baseURL });
    assert.equal(direct.text, 'OK', direct.error);
    assert.equal(injected.requests.length, 0);
    const source = `import { callModel } from './lib/providers.mjs';
      const r = await callModel('haiku55', 'hello', {cwd: process.env.FAKE_TEST_CWD, client: {messages: {create: async () => ({content: [{type: 'text', text: 'injected result'}], stop_reason: 'end_turn'})}}});
      process.stdout.write(JSON.stringify({ok: r.ok, text: r.text}));`;
    const child = spawn(process.execPath, ['--import', preload, '--input-type=module', '-e', source], { env: { ...process.env, HOME: cliHome, CROSSMODEL_ANTHROPIC_KEY_FILE: cliKeyFile, FAKE_TEST_ENDPOINT: baseURL, FAKE_TEST_CWD: root }, cwd: process.cwd() });
    let stdout = '';
    child.stdout.on('data', c => stdout += c);
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(stdout), { ok: true, text: 'OK' });
    assert.equal(requests, 2);
  });
});

test('CLI budget stops the SDK and reports partial usage on stderr and in the log', async () => {
  const cliHome = path.join(dir, 'budget-home'); mkdirSync(cliHome); configFor(cliHome);
  const cliKeyFile = path.join(dir, 'budget-fake.key');
  const log = path.join(dir, 'budget.log');
  writeFileSync(cliKeyFile, key, { mode: 0o600 });
  let requests = 0, counts = 0;
  await server((body, res, req) => {
    if (req.url.endsWith('/count_tokens')) { counts++; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ input_tokens: 100 })); return; }
    requests++;
    if (requests === 1) { assert.equal(body.max_tokens, 1029); reply(res, call('list_files', { path: '.' }), 'tool_use'); }
    else reply(res, [{ type: 'text', text: 'unexpected continuation' }]);
  }, async baseURL => {
    const child = spawn(process.execPath, ['--import', preload, 'bin/crossmodel.mjs', '--model', 'haiku55', '--cwd', root, '--log', log, '--budget-tokens', '7838', 'hello'], { env: { ...process.env, HOME: cliHome, CROSSMODEL_ANTHROPIC_KEY_FILE: cliKeyFile, FAKE_TEST_ENDPOINT: baseURL }, cwd: process.cwd() });
    let stdout = '', stderr = '';
    child.stdout.on('data', c => stdout += c); child.stderr.on('data', c => stderr += c);
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    assert.equal(code, 2); assert.equal(requests, 1); assert.equal(counts, 2); assert.equal(stdout, '');
    assert.match(stderr, /orcamento_insuficiente.*--budget-tokens 7838.*peso 27/);
    assert.match(stderr, /turn 1 attempt 1: 12 input tokens, 0 cache creation tokens, 0 cache read tokens, 3 output tokens/);
    assert.match(stderr, /crossmodel: usage: 12 input tokens, 3 output tokens/);
    const logged = readFileSync(log, 'utf8');
    assert.match(logged, /turn 1 attempt 1: 12 input tokens, 0 cache creation tokens, 0 cache read tokens, 3 output tokens/);
    assert.match(logged, /crossmodel: usage: 12 input tokens, 3 output tokens/);
    assert.ok(!`${stdout}${stderr}${logged}`.includes(key));
  });
  for (const [alias, value, pattern] of [['haiku55', '1.5', /positive safe integer/], ['luna', '26', /no token budget control/]]) {
    const result = spawnSync(process.execPath, ['bin/crossmodel.mjs', '--model', alias, '--cwd', root, '--budget-tokens', value, 'hello'], { env: { ...process.env, HOME: cliHome, CROSSMODEL_ANTHROPIC_KEY_FILE: cliKeyFile }, cwd: process.cwd(), encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, pattern);
  }
});

test('SDK transport with budget never retries underneath admission after a disconnect', async () => {
  let requests = 0, counts = 0;
  await server((body, res, req) => {
    if (req.url.endsWith('/count_tokens')) { counts++; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ input_tokens: 100 })); return; }
    requests++;
    if (requests === 1) { assert.equal(body.max_tokens, 1024); res.destroy(); }
    else reply(res, answer.content);
  }, async baseURL => {
    const r = await runAnthropic({ ...opts, baseURL, budgetTokens: 7812 });
    assert.equal(requests, 1, 'SDK must not transmit an automatic retry');
    assert.equal(counts, 1, 'no count request when the debit has exhausted the balance');
    assert.equal(r.ok, false);
    assert.match(r.error, /orcamento_insuficiente/);
    assert.deepEqual(r.usage, { ...tokenUsage(0, 1024, admittedInput), estimated: true });
  });
});


test('allowlist rejects disallowed cwd and confines symlinks', async () => {
  const home = path.join(dir, 'allowlist-home'); mkdirSync(path.join(home, '.claude'), { recursive: true }); mkdirSync(path.join(home, '.password-store'));
  const allowed = path.join(dir, 'allowlist-projects'); mkdirSync(allowed);
  const project = path.join(allowed, 'project'); mkdirSync(project);
  const outside = path.join(dir, 'unapproved'); mkdirSync(outside);
  const rootLink = path.join(dir, 'allowed-link'); symlinkSync(allowed, rootLink, 'dir');
  const escape = path.join(allowed, 'escape'); symlinkSync(outside, escape, 'dir');
  const prev = process.env.HOME; process.env.HOME = home;
  try {
    let requests = 0;
    await server((body, res) => { requests++; reply(res, [{ type: 'text', text: 'OK' }]); }, async baseURL => {
      for (const cwd of ['/proc', path.join(home, '.claude'), path.join(home, '.password-store'), escape]) {
        const r = await runAnthropic({ ...opts, cwd, baseURL, allowedRoots: [rootLink] });
        assert.equal(r.ok, false, `cwd outside allowed roots must be refused: ${cwd}`);
        assert.match(r.error, /outside.*allowed roots/); assert.equal(requests, 0);
      }
      assert.equal((await runAnthropic({ ...opts, cwd: path.join(rootLink, 'project'), baseURL, allowedRoots: [rootLink] })).ok, true);
      assert.equal(requests, 1);
      for (const invalid of [home, dir, '/', path.join(dir, 'missing-root')]) {
        const r = await runAnthropic({ ...opts, cwd: project, baseURL, allowedRoots: [invalid] });
        assert.equal(r.ok, false, `invalid allowed root must be refused: ${invalid}`); assert.equal(requests, 1);
      }
    });
  } finally { process.env.HOME = prev; }
});

test('Git ignore barrier blocks ignored files but allows tracked ordinary files', async () => {
  const repo = path.join(dir, 'git-fixture'); mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]);
  writeFileSync(path.join(repo, '.gitignore'), 'private.txt\n.npmrc\n');
  writeFileSync(path.join(repo, 'private.txt'), 'IGNORED_SECRET');
  writeFileSync(path.join(repo, '.npmrc'), 'NPM_TOKEN');
  writeFileSync(path.join(repo, 'ordinary.txt'), 'TRACKED_OK');
  execFileSync('git', ['-C', repo, 'add', '--', 'ordinary.txt']); fixtureHead(repo);
  for (const [name, file, expected] of [['read_file', 'private.txt', null], ['grep', 'private.txt', null], ['read_file', '.npmrc', null], ['read_file', 'ordinary.txt', 'TRACKED_OK']]) {
    let requests = 0;
    await server((body, res) => {
      if (!requests++) reply(res, call(name, { path: file, pattern: 'SECRET' }), 'tool_use');
      else { const result = body.messages.at(-1).content[0]; if (expected) assert.equal(result.content, expected); else { assert.equal(result.is_error, true, `${name} must refuse Git ignored ${file}`); assert.doesNotMatch(result.content, /IGNORED_SECRET|NPM_TOKEN/); } reply(res, [{ type: 'text', text: 'OK' }]); }
    }, async baseURL => { assert.equal((await runAnthropic({ ...opts, cwd: repo, baseURL, allowedRoots: [repo] })).ok, true); assert.equal(requests, 2); });
  }
});

test('name barrier refuses tracked secrets even when Git allows them', async () => {
  const repo = path.join(dir, 'git-tracked'); mkdirSync(repo); execFileSync('git', ['init', '-q', repo]);
  const names = ['.npmrc.bak', '.npmrc', '.env.local', 'config_env-prod', '.git-credentials', 'terraform.tfstate.backup', '.netrc~', '.pgpass.old', '.pypirc', 'keys.env', 'service-account.json', 'account-credentials.json', 'client.p12', 'client.pfx', 'client.jks'];
  for (const name of names) writeFileSync(path.join(repo, name), 'TRACKED_SECRET');
  execFileSync('git', ['-C', repo, 'add', '-f', '--', ...names]); fixtureHead(repo);
  for (const name of names) {
    let requests = 0;
    await server((body, res) => {
      if (!requests++) reply(res, call('read_file', { path: name }), 'tool_use');
      else { const result = body.messages.at(-1).content[0]; assert.equal(result.is_error, true, `tracked sensitive name must be refused: ${name}`); assert.doesNotMatch(result.content, /TRACKED_SECRET/); reply(res, [{ type: 'text', text: 'OK' }]); }
    }, async baseURL => { assert.equal((await runAnthropic({ ...opts, cwd: repo, baseURL, allowedRoots: [repo] })).ok, true); assert.equal(requests, 2); });
  }
});


test('versioned barrier refuses untracked files, nested ignored repositories, and non-git files', async () => {
  const repo = path.join(dir, 'versioned-outer'); mkdirSync(repo); execFileSync('git', ['init', '-q', repo]);
  writeFileSync(path.join(repo, '.gitignore'), 'nested/\n');
  writeFileSync(path.join(repo, 'untracked.txt'), 'UNTRACKED_SECRET');
  writeFileSync(path.join(repo, 'tracked.txt'), 'SAFE_TRACKED');
  execFileSync('git', ['-C', repo, 'add', '--', 'tracked.txt']); fixtureHead(repo);
  const nested = path.join(repo, 'nested'); mkdirSync(nested); execFileSync('git', ['init', '-q', nested]);
  writeFileSync(path.join(nested, 'private.txt'), 'LEAK_NESTED');
  execFileSync('git', ['-C', nested, 'add', '--', 'private.txt']); fixtureHead(nested);
  const noGit = path.join(dir, 'non-git'); mkdirSync(noGit); writeFileSync(path.join(noGit, '.git'), 'gitdir: missing-fixture-repository\n'); writeFileSync(path.join(noGit, 'keys.env'), 'LEAK_KEYS_ENV'); writeFileSync(path.join(noGit, 'plain.txt'), 'PLAIN_SECRET');
  for (const [cwd, name, file, expected] of [[repo, 'read_file', 'untracked.txt', null], [repo, 'grep', 'untracked.txt', null], [repo, 'read_file', 'nested/private.txt', null], [nested, 'read_file', 'private.txt', 'LEAK_NESTED'], [repo, 'read_file', '.git/config', null], [repo, 'read_file', 'tracked.txt', 'SAFE_TRACKED'], [noGit, 'read_file', 'keys.env', null], [noGit, 'read_file', 'plain.txt', null]]) {
    let requests = 0;
    await server((body, res) => {
      if (!requests++) reply(res, call(name, { path: file, pattern: 'SECRET' }), 'tool_use');
      else {
        const result = body.messages.at(-1).content[0];
        if (expected) assert.equal(result.content, expected);
        else { assert.equal(result.is_error, true, `unversioned or nested file must be refused: ${file}`); assert.doesNotMatch(result.content, /UNTRACKED_SECRET|LEAK_NESTED|LEAK_KEYS_ENV|PLAIN_SECRET/); }
        reply(res, [{ type: 'text', text: 'OK' }]);
      }
    }, async baseURL => { const result = await runAnthropic({ ...opts, cwd, baseURL, allowedRoots: [repo, noGit] }); assert.equal(result.ok, true); assert.equal(requests, 2); });
  }
});

test('hard link barrier refuses a tracked regular file with multiple links', async () => {
  const repo = path.join(dir, 'hardlink-repo'); mkdirSync(repo); execFileSync('git', ['init', '-q', repo]);
  const source = path.join(dir, 'hardlink-source'); writeFileSync(source, 'HARDLINK_SECRET');
  linkSync(source, path.join(repo, 'tracked.txt')); execFileSync('git', ['-C', repo, 'add', '--', 'tracked.txt']); fixtureHead(repo);
  let requests = 0;
  await server((body, res) => {
    if (!requests++) reply(res, call('read_file', { path: 'tracked.txt' }), 'tool_use');
    else { const result = body.messages.at(-1).content[0]; assert.equal(result.is_error, true, 'tracked hard link must be refused'); assert.doesNotMatch(result.content, /HARDLINK_SECRET/); reply(res, [{ type: 'text', text: 'OK' }]); }
  }, async baseURL => { assert.equal((await runAnthropic({ ...opts, cwd: repo, baseURL, allowedRoots: [repo] })).ok, true); assert.equal(requests, 2); });
});


test('HEAD only rejects index and worktree contents and applies content filter', async () => {
  const repo = path.join(dir, 'head-fixture'); mkdirSync(repo); execFileSync('git', ['init', '-q', repo]);
  const initial = { 'normal.txt': 'HEAD_VALUE', 'skip.txt': 'HEAD_SKIP', 'staged-delete.txt': 'HEAD_DELETED_INDEX', 'credentials.txt': 'public ghp_FAKE' + 'A'.repeat(32), 'cloud.txt': 'AKIAFAKE' + 'A'.repeat(12), 'private.txt': '-----BEGIN RSA PRIVATE KEY-----\nFAKE\n-----END RSA PRIVATE KEY-----', 'service.txt': 'clean line\nghp_FAKE' + 'A'.repeat(32) + '\n', 'other1.txt': 'sk-ant-FAKE' + 'A'.repeat(16), 'other2.txt': 'sk-FAKE' + 'A'.repeat(16), 'other3.txt': 'github_pat_FAKE' + 'A'.repeat(18), 'other4.txt': 'xoxb-FAKE' + 'A'.repeat(6), 'other5.txt': 'xoxp-FAKE' + 'A'.repeat(6), 'pgp.txt': '-----BEGIN PGP PRIVATE KEY BLOCK-----', 'binary.txt': Buffer.from([115, 0, 107, 0, 45, 0]), 'more1.txt': 'ASIAFAKE' + 'A'.repeat(12), 'more2.txt': 'rk_live_FAKE' + 'A'.repeat(12), 'more3.txt': 'sk_live_FAKE' + 'A'.repeat(12), 'more4.txt': 'AIzaFAKE' + 'A'.repeat(31), 'more5.txt': 'glpat-FAKE' + 'A'.repeat(16), 'more6.txt': 'npm_' + 'A'.repeat(36), 'more7.txt': 'xoxa-FAKE' + 'A'.repeat(6), 'more8.txt': 'xoxe-FAKE' + 'A'.repeat(6), 'more9.txt': 'xapp-FAKE' + 'A'.repeat(6), 'safe.txt': 'disk-thrash task-run risk-aware akia laughs_ highs_', 'long1.txt': 'quote\\nsk-ant-FAKE' + 'A'.repeat(16), 'long2.txt': 'value%3Dsk-ant-FAKE' + 'A'.repeat(16), 'long3.txt': 'prefixsk-proj-FAKE' + 'A'.repeat(16), 'long4.txt': 'prefixsk-svcacct-FAKE' + 'A'.repeat(16), 'long5.txt': 'gho_FAKE' + 'A'.repeat(32), 'long6.txt': 'ghu_FAKE' + 'A'.repeat(32), 'long7.txt': 'ghs_FAKE' + 'A'.repeat(32), 'long8.txt': 'ghr_FAKE' + 'A'.repeat(32), 'long9.txt': 'hf_FAKE' + 'A'.repeat(26), 'long10.txt': 'PuTTY-User-Key-File-3: ssh-rsa', 'package-lock.json': 'utm_source=npm_fund' };
  for (const [file, content] of Object.entries(initial)) writeFileSync(path.join(repo, file), content);
  execFileSync('git', ['-C', repo, 'add', '--', ...Object.keys(initial)]); fixtureHead(repo);
  execFileSync('git', ['-C', repo, 'update-index', '--force-remove', '--', 'staged-delete.txt']);
  writeFileSync(path.join(repo, 'normal.txt'), 'WORKTREE_LEAK');
  writeFileSync(path.join(repo, 'skip.txt'), 'SKIP_WORKTREE_LEAK');
  execFileSync('git', ['-C', repo, 'update-index', '--skip-worktree', 'skip.txt']);
  writeFileSync(path.join(repo, 'intent.txt'), 'INTENT_LEAK'); execFileSync('git', ['-C', repo, 'add', '-N', '--', 'intent.txt']);
  writeFileSync(path.join(repo, 'untracked.txt'), 'UNTRACKED_LEAK');
  for (const [name, file, pattern, expected] of [
    ['read_file', 'normal.txt', '', 'HEAD_VALUE'], ['read_file', 'skip.txt', '', 'HEAD_SKIP'], ['read_file', 'staged-delete.txt', '', 'HEAD_DELETED_INDEX'],
    ['read_file', 'intent.txt', '', null], ['read_file', 'credentials.txt', '', null],
    ['read_file', 'cloud.txt', '', null], ['read_file', 'private.txt', '', null], ['read_file', 'pgp.txt', '', null], ['read_file', 'binary.txt', '', null],
    ['read_file', 'safe.txt', '', 'disk-thrash task-run risk-aware akia laughs_ highs_'],
    ['read_file', 'package-lock.json', '', 'utm_source=npm_fund'],
    ...Array.from({ length: 10 }, (_, i) => ['read_file', `long${i + 1}.txt`, '', null]),
    ...Array.from({ length: 9 }, (_, i) => ['read_file', `more${i + 1}.txt`, '', null]),
    ...['other1.txt', 'other2.txt', 'other3.txt', 'other4.txt', 'other5.txt'].map(file => ['read_file', file, '', null]),
    ['grep', 'service.txt', 'clean', null], ['grep', 'normal.txt', 'HEAD', '1:HEAD_VALUE'],
  ]) {
    let requests = 0;
    await server((body, res) => {
      if (!requests++) reply(res, call(name, { path: file, pattern }), 'tool_use');
      else { const result = body.messages.at(-1).content[0];
        if (expected) assert.equal(result.content, expected, `HEAD only: ${file}`);
        else { assert.equal(result.is_error, true, `HEAD content filter or missing entry must refuse ${file}`); assert.doesNotMatch(result.content, /LEAK|ghp_|AKIA|PRIVATE KEY/); }
        reply(res, [{ type:'text', text:'OK' }]); }
    }, async baseURL => { assert.equal((await runAnthropic({ ...opts, cwd: repo, baseURL, allowedRoots: [repo] })).ok, true); assert.equal(requests, 2); });
  }
  let requests = 0;
  await server((body, res) => {
    if (!requests++) reply(res, call('list_files', { path: '.' }), 'tool_use');
    else { const content = body.messages.at(-1).content[0].content; assert.match(content, /normal\.txt/); assert.doesNotMatch(content, /intent\.txt|untracked\.txt/); reply(res, [{ type:'text', text:'OK' }]); }
  }, async baseURL => assert.equal((await runAnthropic({ ...opts, cwd: repo, baseURL, allowedRoots: [repo] })).ok, true));
});

test('Git fsmonitor command is not executed', async () => {
  const repo = path.join(dir, 'fsmonitor-fixture'); mkdirSync(repo); execFileSync('git', ['init', '-q', repo]);
  writeFileSync(path.join(repo, 'normal.txt'), 'HEAD_SAFE'); execFileSync('git', ['-C', repo, 'add', '--', 'normal.txt']); fixtureHead(repo);
  const sentinel = path.join(dir, 'fsmonitor-sentinel'); const script = path.join(dir, 'monitor.sh');
  writeFileSync(script, `#!/bin/sh\nprintf executed > '${sentinel}'\nexit 0\n`, { mode: 0o700 });
  execFileSync('git', ['-C', repo, 'config', 'core.fsmonitor', script]);
  let requests = 0;
  await server((body, res) => { if (!requests++) reply(res, call('read_file', { path: 'normal.txt' }), 'tool_use'); else { assert.equal(body.messages.at(-1).content[0].content, 'HEAD_SAFE'); reply(res, [{ type:'text', text:'OK' }]); } }, async baseURL => {
    assert.equal((await runAnthropic({ ...opts, cwd: repo, baseURL, allowedRoots: [repo] })).ok, true);
    const { existsSync } = await import('node:fs'); assert.equal(existsSync(sentinel), false, 'configured fsmonitor must never execute');
  });
});

test('input token budget aborts before the next request', async () => {
  const repo = path.join(dir, 'token-fixture'); mkdirSync(repo); execFileSync('git', ['init', '-q', repo]);
  writeFileSync(path.join(repo, 'ok.txt'), 'SAFE'); execFileSync('git', ['-C', repo, 'add', '--', 'ok.txt']); fixtureHead(repo);
  let requests = 0;
  await server((body, res) => { requests++; reply(res, call('read_file', { path:'ok.txt' }), 'tool_use', { input_tokens: 600_000, output_tokens:1 }); }, async baseURL => {
    const r = await runAnthropic({ ...opts, cwd: repo, allowedRoots: [repo], baseURL }); assert.equal(r.ok, false); assert.match(r.error, /Input token limit.*1,000,000/, '1M input budget must stop the run'); assert.equal(requests, 2); assert.deepEqual(r.usage, tokenUsage(1_200_000, 2));
  });
});


test('default deadline is thirty minutes when timeout is omitted', async () => {
  const original = globalThis.setTimeout; let observed = false;
  globalThis.setTimeout = (fn, ms, ...args) => { if (ms === 1_800_000) { observed = true; return original(fn, 5, ...args); } return original(fn, ms, ...args); };
  try {
    await server((body, res) => { original(() => { if (!res.destroyed) reply(res, [{ type:'text', text:'late' }]); }, 100); }, async baseURL => {
      const r = await runAnthropic({ ...opts, timeoutMs: undefined, baseURL });
      assert.ok(observed, 'default deadline must be 30 minutes'); assert.equal(r.ok, false); assert.match(r.error, /1800000ms.*default deadline/);
    });
  } finally { globalThis.setTimeout = original; }
});

test('real directory outside Git is refused', async (t) => {
  const external = process.env.CROSSMODEL_TEST_NO_GIT_DIR;
  const outside = external || mkdtempSync(path.join(os.tmpdir(), 'crossmodel-no-git-'));
  try {
    const probe = spawnSync('git', ['-C', outside, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' });
    if (probe.status === 0) { t.skip('temporary directory is inside a Git repository; set CROSSMODEL_TEST_NO_GIT_DIR to a directory outside Git'); return; }
    assert.equal(probe.status, 128, 'Git must confirm that the fixture is outside a repository');
    let requests = 0;
    await server((body, res) => { if (!requests++) reply(res, call('list_files', { path: '.' }), 'tool_use'); else { assert.equal(body.messages.at(-1).content[0].is_error, true, 'non-Git directory must be refused'); reply(res, [{ type:'text', text:'OK' }]); } }, async baseURL => {
      const result = await runAnthropic({ ...opts, cwd: outside, allowedRoots: [outside], baseURL }); assert.equal(result.ok, true); assert.equal(requests, 2);
    });
  } finally { if (!external) rmSync(outside, { recursive: true, force: true }); }
});

test('partial clone cannot lazily run its configured ssh command', async () => {
  const repo = path.join(dir, 'partial-fixture'); mkdirSync(repo); execFileSync('git', ['init', '-q', repo]);
  const file = path.join(repo, 'missing.txt'); writeFileSync(file, 'committed safe');
  execFileSync('git', ['-C', repo, 'add', '--', 'missing.txt']); fixtureHead(repo);
  const hash = execFileSync('git', ['-C', repo, 'hash-object', file], { encoding:'utf8' }).trim();
  const object = path.join(repo, '.git', 'objects', hash.slice(0, 2), hash.slice(2));
  renameSync(object, path.join(dir, 'missing-blob'));
  const sentinel = path.join(dir, 'lazy-sentinel'); const script = path.join(dir, 'lazy-ssh.sh');
  writeFileSync(script, `#!/bin/sh\nprintf executed > '${sentinel}'\nexit 1\n`, { mode: 0o700 });
  for (const [key, value] of [['core.repositoryformatversion','1'], ['extensions.partialClone','origin'], ['remote.origin.promisor','true'], ['remote.origin.url','ssh://example.invalid/repo'], ['core.sshCommand', script]]) execFileSync('git', ['-C', repo, 'config', key, value]);
  let requests = 0;
  await server((body, res) => { if (!requests++) reply(res, call('read_file', { path:'missing.txt' }), 'tool_use'); else { assert.equal(body.messages.at(-1).content[0].is_error, true); reply(res, [{ type:'text', text:'OK' }]); } }, async baseURL => {
    assert.equal((await runAnthropic({ ...opts, cwd:repo, allowedRoots:[repo], baseURL })).ok, true);
    assert.equal(existsSync(sentinel), false, 'provider must not execute lazy fetch');
  });
  // Isolate the environment-variable control, with transport enabled only in this fake fixture.
  const baseEnv = { ...process.env, GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null' };
  delete baseEnv.GIT_NO_LAZY_FETCH;
  spawnSync('git', ['-c', 'protocol.allow=always', '-C', repo, 'show', '--no-textconv', 'HEAD:missing.txt'], { env: { ...baseEnv, GIT_NO_LAZY_FETCH:'1' }, timeout:5000 });
  assert.equal(existsSync(sentinel), false, 'GIT_NO_LAZY_FETCH prevents lazy transport');
  spawnSync('git', ['-c', 'protocol.allow=always', '-C', repo, 'show', '--no-textconv', 'HEAD:missing.txt'], { env: baseEnv, timeout:5000 });
  assert.equal(existsSync(sentinel), true, 'negative control without GIT_NO_LAZY_FETCH must trigger fake ssh sentinel');
});

test('repository hooks, textconv, and external diff never run', async () => {
  const repo = path.join(dir, 'config-sentinels'); mkdirSync(repo); execFileSync('git', ['init', '-q', repo]);
  const sentinel = path.join(dir, 'config-sentinel'); const script = path.join(dir, 'config-command.sh');
  writeFileSync(script, `#!/bin/sh\nprintf executed > '${sentinel}'\nexit 0\n`, { mode:0o700 });
  writeFileSync(path.join(repo, '.gitattributes'), '*.txt diff=bad\n'); writeFileSync(path.join(repo, 'data.txt'), 'SAFE_DATA');
  execFileSync('git', ['-C', repo, 'add', '--', '.gitattributes', 'data.txt']); fixtureHead(repo);
  execFileSync('git', ['-C', repo, 'config', 'diff.bad.textconv', script]); execFileSync('git', ['-C', repo, 'config', 'diff.external', script]);
  const hookDir = path.join(dir, 'configured-hooks'); mkdirSync(hookDir);
  for (const name of ['post-checkout', 'reference-transaction']) writeFileSync(path.join(hookDir, name), `#!/bin/sh\nprintf executed > '${sentinel}'\nexit 0\n`, { mode:0o700 });
  execFileSync('git', ['-C', repo, 'config', 'core.hooksPath', hookDir]);
  for (const [name, input] of [['read_file',{path:'data.txt'}], ['grep',{path:'data.txt',pattern:'SAFE'}], ['list_files',{path:'.'}]]) {
    let requests=0; await server((body,res) => { if (!requests++) reply(res,call(name,input),'tool_use'); else { assert.notEqual(body.messages.at(-1).content[0].is_error,true); reply(res,[{type:'text',text:'OK'}]); } }, async baseURL => assert.equal((await runAnthropic({ ...opts, cwd:repo, allowedRoots:[repo], baseURL })).ok,true));
  }
  assert.equal(existsSync(sentinel), false, 'hooks, textconv and diff commands must never execute');
});

test('Git metadata and alternates must stay within allowed roots; local worktree remains usable', async () => {
  const allowed = path.join(dir, 'metadata-allowed'); const outside = path.join(dir, 'metadata-outside'); mkdirSync(allowed); mkdirSync(outside);
  const source = path.join(outside, 'foreign'); mkdirSync(source); execFileSync('git', ['init', '-q', source]);
  writeFileSync(path.join(source, 'notes.txt'), 'FOREIGN_CONTENT'); execFileSync('git', ['-C', source, 'add', '--', 'notes.txt']); fixtureHead(source);
  const repo = path.join(allowed, 'repo'); mkdirSync(repo); execFileSync('git', ['init', '-q', repo]);
  mkdirSync(path.join(repo, 'sub')); writeFileSync(path.join(repo, 'sub', 'notes.txt'), 'LOCAL_CONTENT');
  execFileSync('git', ['-C', repo, 'add', '--', 'sub/notes.txt']); fixtureHead(repo);
  writeFileSync(path.join(repo, 'sub', '.git'), `gitdir: ${path.join(source, '.git')}\n`);
  const redirected = path.join(allowed, 'redirected'); mkdirSync(redirected);
  writeFileSync(path.join(redirected, '.git'), `gitdir: ${path.join(source, '.git')}\n`);
  writeFileSync(path.join(redirected, 'notes.txt'), 'LOCAL_PLACEHOLDER');
  const worktree = path.join(allowed, 'legit-worktree');
  execFileSync('git', ['-C', repo, 'worktree', 'add', '--detach', worktree, 'HEAD'], { stdio:'ignore' });
  async function check(cwd, file, expected) {
    let requests = 0;
    await server((body, res) => {
      if (!requests++) reply(res, call('read_file', { path:file }), 'tool_use');
      else { const result = body.messages.at(-1).content[0];
        if (expected) assert.equal(result.content, expected);
        else { assert.notEqual(result.content, 'FOREIGN_CONTENT', 'external Git content must never reach the model'); assert.equal(result.is_error, true, `external gitdir or alternate must be refused: ${cwd}/${file}`); }
        reply(res, [{type:'text', text:'OK'}]); }
    }, async baseURL => { assert.equal((await runAnthropic({ ...opts, cwd, baseURL, allowedRoots:[allowed] })).ok, true); assert.equal(requests, 2); });
  }
  await check(repo, 'sub/notes.txt', null);
  await check(redirected, 'notes.txt', null);
  await check(worktree, 'sub/notes.txt', 'LOCAL_CONTENT');
  const alternateObjects = path.join(source, '.git', 'objects');
  const alternates = path.join(repo, '.git', 'objects', 'info', 'alternates');
  mkdirSync(path.dirname(alternates), { recursive:true }); writeFileSync(alternates, `${alternateObjects}\n`);
  await check(repo, 'sub/notes.txt', null);
  await check(worktree, 'sub/notes.txt', null);
});

test('Git metadata symlinks cannot redirect packed objects or refs', async () => {
  const allowed = path.join(dir, 'symlink-metadata-allowed'); const outside = path.join(dir, 'symlink-metadata-outside'); mkdirSync(allowed); mkdirSync(outside);
  const source = path.join(outside, 'foreign'); mkdirSync(source); execFileSync('git', ['init', '-q', source]);
  writeFileSync(path.join(source, 'notes.txt'), 'FOREIGN_PACK_CONTENT'); execFileSync('git', ['-C', source, 'add', '--', 'notes.txt']); fixtureHead(source);
  const foreignHead = execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding:'utf8' }).trim();
  execFileSync('git', ['-C', source, 'repack', '-ad']);
  const repo = path.join(allowed, 'repo'); mkdirSync(repo); execFileSync('git', ['init', '-q', repo]);
  writeFileSync(path.join(repo, 'notes.txt'), 'LOCAL_CONTENT'); execFileSync('git', ['-C', repo, 'add', '--', 'notes.txt']); fixtureHead(repo);
  const normal = path.join(allowed, 'normal'); mkdirSync(normal); execFileSync('git', ['init', '-q', normal]);
  writeFileSync(path.join(normal, 'notes.txt'), 'NORMAL_CONTENT'); execFileSync('git', ['-C', normal, 'add', '--', 'notes.txt']); fixtureHead(normal);
  const refs = path.join(allowed, 'refs-repo'); mkdirSync(refs); execFileSync('git', ['init', '-q', refs]);
  writeFileSync(path.join(refs, 'notes.txt'), 'REFS_CONTENT'); execFileSync('git', ['-C', refs, 'add', '--', 'notes.txt']); fixtureHead(refs);
  symlinkSync(path.join(source, '.git', 'HEAD'), path.join(refs, '.git', 'refs', 'heads', 'malicious-ref'));
  const pack = path.join(repo, '.git', 'objects', 'pack'); renameSync(pack, path.join(dir, 'unused-original-pack'));
  symlinkSync(path.join(source, '.git', 'objects', 'pack'), pack, 'dir');
  const branch = execFileSync('git', ['-C', repo, 'symbolic-ref', 'HEAD'], { encoding:'utf8' }).trim();
  writeFileSync(path.join(repo, '.git', branch), `${foreignHead}\n`);
  for (const [cwd, expected] of [[repo, null], [refs, null], [normal, 'NORMAL_CONTENT']]) {
    let requests = 0;
    await server((body, res) => {
      if (!requests++) reply(res, call('read_file', { path:'notes.txt' }), 'tool_use');
      else { const result = body.messages.at(-1).content[0];
        if (expected) assert.equal(result.content, expected);
        else { assert.notEqual(result.content, 'FOREIGN_PACK_CONTENT', 'external pack content must never reach the model'); assert.equal(result.is_error, true, `Git metadata symlink must be refused: ${cwd}`); }
        reply(res, [{type:'text', text:'OK'}]); }
    }, async baseURL => { assert.equal((await runAnthropic({ ...opts, cwd, baseURL, allowedRoots:[allowed] })).ok, true); assert.equal(requests, 2); });
  }
});

async function alternateFixture(variant) {
  const base = path.join(dir, `alternate-${variant}`); const allowed = path.join(base, 'allowed'); const outside = path.join(base, 'outside'); mkdirSync(allowed, { recursive:true }); mkdirSync(outside);
  const src = path.join(outside, 'src'); mkdirSync(src); execFileSync('git', ['init', '-q', src]);
  writeFileSync(path.join(src, 'notes.txt'), 'FOREIGN_ALTERNATE_CONTENT'); execFileSync('git', ['-C', src, 'add', '--', 'notes.txt']); fixtureHead(src); execFileSync('git', ['-C', src, 'repack', '-ad']);
  const foreignHead = execFileSync('git', ['-C', src, 'rev-parse', 'HEAD'], {encoding:'utf8'}).trim();
  const repo = path.join(allowed, 'repo'); mkdirSync(repo); execFileSync('git', ['init', '-q', repo]);
  writeFileSync(path.join(repo, 'notes.txt'), 'LOCAL_SAFE'); execFileSync('git', ['-C', repo, 'add', '--', 'notes.txt']); fixtureHead(repo);
  const info = path.join(repo, '.git', 'objects', 'info'); mkdirSync(info, {recursive:true});
  if (variant === 'cr') {
    const decoy = path.join(allowed, 'decoy'); mkdirSync(decoy); mkdirSync(path.join(decoy, 'pack')); mkdirSync(path.join(decoy, 'info'));
    symlinkSync(path.join(src, '.git', 'objects'), `${decoy}\r`, 'dir');
    writeFileSync(path.join(info, 'alternates'), `${decoy}\r\n`);
  } else if (variant === 'quoted') {
    const decoy = path.join(repo, '.git', 'evil"'); mkdirSync(decoy); mkdirSync(path.join(decoy, 'pack')); mkdirSync(path.join(decoy, 'info'));
    symlinkSync(path.join(src, '.git', 'objects'), path.join(allowed, 'evil'), 'dir');
    writeFileSync(path.join(info, 'alternates'), '"../../../evil"\n');
  } else if (variant === 'http') {
    writeFileSync(path.join(info, 'http-alternates'), 'https://example.invalid/objects\n');
  } else {
    writeFileSync(path.join(info, 'alternates'), ''); writeFileSync(path.join(info, 'http-alternates'), '');
  }
  if (variant === 'cr' || variant === 'quoted') {
    const branch = execFileSync('git', ['-C', repo, 'symbolic-ref', 'HEAD'], {encoding:'utf8'}).trim();
    writeFileSync(path.join(repo, '.git', branch), `${foreignHead}\n`);
  }
  let requests = 0;
  await server((body,res) => {
    if (!requests++) reply(res,call('read_file',{path:'notes.txt'}),'tool_use');
    else { const result = body.messages.at(-1).content[0];
      if (variant === 'empty') assert.equal(result.content, 'LOCAL_SAFE');
      else { assert.notEqual(result.content, 'FOREIGN_ALTERNATE_CONTENT', `${variant} alternate must not leak external content`); assert.equal(result.is_error, true); assert.match(result.content, /alternates.*must be empty/); }
      reply(res,[{type:'text',text:'OK'}]); }
  }, async baseURL => { const result=await runAnthropic({ ...opts, cwd:repo, allowedRoots:[allowed], baseURL }); assert.equal(result.ok,true); assert.equal(requests,2); });
}
test('nonempty alternates with CR is refused', async () => alternateFixture('cr'));
test('nonempty quoted alternates is refused', async () => alternateFixture('quoted'));
test('nonempty http-alternates is refused', async () => alternateFixture('http'));
test('empty alternates do not prevent reading HEAD', async () => alternateFixture('empty'));

test('hard-linked Git pack metadata is refused', async () => {
  const allowed = path.join(dir, 'hardlink-meta-allowed'); const outside = path.join(dir, 'hardlink-meta-outside'); mkdirSync(allowed); mkdirSync(outside);
  const src = path.join(outside, 'src'); mkdirSync(src); execFileSync('git', ['init','-q',src]);
  writeFileSync(path.join(src,'notes.txt'),'FOREIGN_PACK_HARDLINK'); execFileSync('git',['-C',src,'add','--','notes.txt']); fixtureHead(src); execFileSync('git',['-C',src,'repack','-ad']);
  const foreignHead = execFileSync('git',['-C',src,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
  const repo = path.join(allowed,'repo'); mkdirSync(repo); execFileSync('git',['init','-q',repo]); writeFileSync(path.join(repo,'notes.txt'),'LOCAL'); execFileSync('git',['-C',repo,'add','--','notes.txt']); fixtureHead(repo);
  const sourcePack = path.join(src,'.git','objects','pack'); const destPack = path.join(repo,'.git','objects','pack');
  for (const file of readdirSync(sourcePack)) linkSync(path.join(sourcePack,file),path.join(destPack,file));
  const branch = execFileSync('git',['-C',repo,'symbolic-ref','HEAD'],{encoding:'utf8'}).trim(); writeFileSync(path.join(repo,'.git',branch),`${foreignHead}\n`);
  let requests=0;
  await server((body,res) => { if (!requests++) reply(res,call('read_file',{path:'notes.txt'}),'tool_use'); else { const result=body.messages.at(-1).content[0]; assert.notEqual(result.content,'FOREIGN_PACK_HARDLINK','hard-linked Git metadata must not leak external content'); assert.equal(result.is_error,true); reply(res,[{type:'text',text:'OK'}]); } }, async baseURL => { assert.equal((await runAnthropic({...opts,cwd:repo,allowedRoots:[allowed],baseURL})).ok,true); assert.equal(requests,2); });
});
