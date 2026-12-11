// Lifecycle unit tests require neither Git subprocesses nor network access.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Anthropic from '@anthropic-ai/sdk';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAnthropicForTest as runAnthropic, runAnthropic as runAnthropicProduction } from '../lib/anthropic-sdk.mjs';

const root = mkdtempSync(path.join(os.tmpdir(), 'sdk-lifecycle-'));
after(() => rmSync(root, { recursive: true, force: true }));
const opts = { model: 'claude-haiku-5-5', prompt: 'test', cwd: root, apiKey: 'synthetic-test-key', timeoutMs: 5000, allowedRoots: [root] };
const modelInfo = { max_tokens: 128000 };
const key = opts.apiKey;
const isModelLookup = url => new URL(url).pathname === '/v1/models/' + opts.model;
const modelResponse = () => new Response(JSON.stringify(modelInfo), { headers: { 'content-type': 'application/json' } });
const tokenUsage = (input, output, creation = 0, read = 0) => ({ input_tokens: input, cache_creation_input_tokens: creation, cache_read_input_tokens: read, output_tokens: output });
const message = (content, stop_reason = 'end_turn', usage = tokenUsage(12, 3)) => ({ content, stop_reason, usage });
const thinking = { type: 'thinking', thinking: 'synthetic thought', signature: 'synthetic signature' };
const answer = message([{ type: 'text', text: 'OK' }]);

function fakeClient(...responses) {
  const requests = [];
  const client = {
    models: { retrieve: async () => modelInfo },
    messages: { stream(body) {
      requests.push({ body: structuredClone(body) });
      assert.ok(responses.length, 'unexpected SDK request');
      const response = responses.shift();
      const stream = new EventEmitter();
      stream.finalMessage = async () => {
        stream.emit('connect');
        stream.emit('streamEvent', {}, response);
        return response;
      };
      return stream;
    } },
  };
  return { client, requests };
}

test('cache: cost-equivalent 5M cap includes all counters, accepts below and equality, rejects fractional excess', async () => {
  for (const [reported, expected, ok] of [
    [tokenUsage(0, 0, 4_000_000), 5_000_000, true],
    [tokenUsage(0, 0, 4_000_001), 5_000_001.25, false],
    [tokenUsage(0, 0, 0, 49_999_999), 4_999_999.9, true],
    [tokenUsage(0, 0, 0, 50_000_000), 5_000_000, true],
    [tokenUsage(0, 0, 0, 50_000_001), 5_000_000.1, false],
    [tokenUsage(4_999_994, 1), 4_999_999, true],
    [tokenUsage(4_999_995, 1), 5_000_000, true],
    [tokenUsage(4_999_996, 1), 5_000_001, false],
    [tokenUsage(0, 0, 3_999_999, 13), 5_000_000.05, false],
  ]) {
    const { client, requests } = fakeClient(message(answer.content, 'end_turn', reported));
    const events = [];
    const r = await runAnthropic({ ...opts, client, onEvent: e => events.push(e) });
    assert.equal(r.ok, ok, r.error);
    if (ok) assert.equal(r.text, 'OK');
    else assert.match(r.error, /Input token limit exceeded.*5,000,000/);
    assert.equal(requests.length, 1);
    assert.equal(events[0].weighted_tokens, expected);
    assert.deepEqual(r.usage, reported);
  }
  const { client, requests } = fakeClient(message([thinking], 'max_tokens', tokenUsage(0, 1, 4_000_000)), answer);
  const r = await runAnthropic({ ...opts, client });
  assert.match(r.error, /Input token limit exceeded.*5,000,000/);
  assert.equal(requests.length, 1, 'over-cap attempt cannot retry');
});

test('cache: more than 100 pause turns preserve caching and finish normally', async () => {
  const paused = message([thinking], 'pause_turn', tokenUsage(1, 1, 0, 100));
  const { client, requests } = fakeClient(...Array(105).fill(paused), answer);
  const r = await runAnthropic({ ...opts, client, effort: 'high' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.text, 'OK');
  assert.equal(requests.length, 106);
  assert.deepEqual(r.usage, tokenUsage(117, 108, 0, 10500));
  for (const { body } of requests) {
    assert.equal((JSON.stringify(body).match(/"cache_control"/g) ?? []).length, 3);
  }
});

// SDK-shaped injected client: unlike the real SDK it exposes parsed events only,
// so the adapter is responsible for idle detection even after connection.
function idleClient(delays) {
  const activity = [];
  let signal;
  let idleOption;
  const client = {
    models: { retrieve: async () => modelInfo },
    messages: { stream(_body, options) {
      ({ signal, streamIdleTimeout: idleOption } = options);
      const stream = new EventEmitter();
      stream.finalMessage = () => new Promise((resolve, reject) => {
        let timer;
        let i = 0;
        const abort = () => { clearTimeout(timer); reject(signal.reason); };
        signal.addEventListener('abort', abort, { once: true });
        stream.emit('connect');
        const next = () => {
          if (i === delays.length) {
            signal.removeEventListener('abort', abort);
            resolve(answer);
            return;
          }
          timer = setTimeout(() => {
            activity.push(++i);
            stream.emit('streamEvent', { type: 'content_block_delta' }, { usage: answer.usage });
            next();
          }, delays[i]);
        };
        next();
      });
      return stream;
    } },
  };
  return { client, activity, get signal() { return signal; }, get idleOption() { return idleOption; } };
}

test('injected stream: explicit idle aborts silence but regular events reset the watchdog', async () => {
  const stalled = idleClient([20, 400]);
  const failed = await runAnthropic({ ...opts, client: stalled.client, idleMs: 100 });
  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'idle timeout after 100ms: agent had no sign of work');
  assert.equal(stalled.signal.aborted, true);
  assert.equal(stalled.idleOption, 100);
  assert.deepEqual(stalled.activity, [1]);
  assert.deepEqual(failed.usage, tokenUsage(12, 3));

  const active = idleClient(Array(6).fill(35));
  const completed = await runAnthropic({ ...opts, client: active.client, idleMs: 100 });
  assert.equal(completed.ok, true, completed.error);
  assert.equal(completed.text, 'OK');
  assert.equal(active.signal.aborted, false);
  assert.equal(active.idleOption, 100);
  assert.equal(active.activity.length, 6);
  assert.ok(completed.ms > 100, 'activity must keep the run alive beyond the idle interval');
});

test('injected stream: omitted idle timeout defaults to ten minutes; zero disables it', async () => {
  const original = globalThis.setTimeout;
  let observed = 0;
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 600_000) { observed++; return original(fn, 80, ...args); }
    return original(fn, ms, ...args);
  };
  try {
    const stalled = idleClient([250]);
    const failed = await runAnthropic({ ...opts, client: stalled.client });
    assert.ok(observed > 0, 'omitting idleMs must arm the ten-minute watchdog');
    assert.equal(stalled.idleOption, 600_000);
    assert.equal(stalled.signal.aborted, true);
    assert.equal(failed.ok, false);
    assert.equal(failed.error, 'idle timeout after 10 minutes (600000ms): agent had no sign of work');

    observed = 0;
    const idleOff = idleClient([150]);
    const completed = await runAnthropic({ ...opts, client: idleOff.client, idleMs: 0 });
    assert.equal(completed.text, 'OK', completed.error);
    assert.equal(idleOff.idleOption, null);
    assert.equal(idleOff.signal.aborted, false);
    assert.equal(observed, 0, 'idleMs: 0 must not arm the default watchdog');
  } finally { globalThis.setTimeout = original; }
});


test('default deadline is sixty minutes when timeout is omitted', async () => {
  const original = globalThis.setTimeout; let observed = false;
  globalThis.setTimeout = (fn, ms, ...args) => { if (ms === 3_600_000) { observed = true; return original(fn, 100, ...args); } return original(fn, ms, ...args); };
  try {
    const active = idleClient(Array(20).fill(25));
    const r = await runAnthropic({ ...opts, timeoutMs: undefined, client: active.client });
    assert.ok(observed, 'default deadline must be 60 minutes');
    assert.equal(r.ok, false);
    assert.match(r.error, /3600000ms.*default deadline/);
    assert.equal(active.signal.aborted, true);
    assert.ok(active.activity.length > 0, 'activity must not extend the total deadline');
  } finally { globalThis.setTimeout = original; }
});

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
const encodeSSE = e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;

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
    ['silent body with idle enabled', 100, 3000, [[0, start], [0, thinkStart], [500, delta]], 'idle timeout after 100ms: agent had no sign of work'],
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

test('explicit timeout must be finite and positive', async () => {
  for (const timeoutMs of [0, -1, Infinity, NaN]) {
    const { client, requests } = fakeClient();
    const r = await runAnthropic({ ...opts, client, timeoutMs });
    assert.equal(r.ok, false);
    assert.match(r.error, /positive finite/);
    assert.equal(requests.length, 0);
  }
});
