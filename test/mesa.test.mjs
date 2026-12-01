import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mesaClient, localUrl, canReceive, bellTarget, bellText } from '../lib/mesa.mjs';
import { runMesa } from '../lib/mesa-cli.mjs';

const a = '11111111-1111-1111-1111-111111111111';
const b = '22222222-2222-2222-2222-222222222222';
const c = '33333333-3333-3333-3333-333333333333';
const pending = { id: 'M42', estado: 'aberto', de_sessao: a, de_trilha: 'casa', para_sessao: b,
  para_trilha: 'norna', assunto: 'Question', corpo: 'private body', tarefa: 'T12' };

describe('Mesa HTTP adapter', () => {
  it('only accepts local origins and rejects credentials, paths and remote hosts', () => {
    assert.equal(localUrl('http://127.0.0.1:1234'), 'http://127.0.0.1:1234');
    for (const url of ['https://example.org', 'http://localhost.evil.test', 'http://user@localhost',
      'http://localhost/path', 'http://localhost?x=1', 'http://localhost#x'])
      assert.throws(() => localUrl(url), /local HTTP origin/);
  });
  it('posts and reads real HTTP JSON, sets the mutation guard, and does not follow redirects', async () => {
    const calls = [];
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      calls.push({ url: req.url, method: req.method, headers: req.headers, body: chunks.join('') });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/pedidos/M99') { res.writeHead(302, { location: '/redirect' }); res.end(); return; }
      if (req.url.startsWith('/api/pedidos?')) return res.end(JSON.stringify({ ok: true, data: { itens: [pending], total: 1 } }));
      const p = req.url.endsWith('/mover') ? { ...pending, estado: 'respondido' } : pending;
      res.end(JSON.stringify({ ok: true, data: { pedido: p, eventos: [] } }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const m = mesaClient({ url: `http://127.0.0.1:${server.address().port}` });
      assert.equal((await m.open(pending)).id, 'M42');
      assert.equal((await m.list({ para_sessao: b })).total, 1);
      assert.equal((await m.read('M42')).pedido.id, 'M42');
      assert.equal((await m.respond('M42', b, 'response')).estado, 'respondido');
      assert.equal(calls[0].headers['x-norna'], '1');
      assert.equal(JSON.parse(calls[0].body).corpo, 'private body');
      assert.equal(calls[1].url, '/api/pedidos?para_sessao=' + b);
      assert.equal(JSON.parse(calls[3].body).por_sessao, b);
      await assert.rejects(m.read('M99'));
      assert.equal(calls.some((x) => x.url === '/redirect'), false);
      await assert.rejects(m.read('../M42'), /Invalid Mesa ID/);
      await assert.rejects(m.read('M43'), /Invalid Mesa record/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  it('does not grant another session access merely because it has the same trail', () => {
    assert.equal(canReceive(pending, c, 'norna'), false);
    assert.equal(canReceive({ ...pending, para_sessao: '' }, c, 'norna'), true);
    assert.equal(bellTarget(pending, a), b);
    assert.throws(() => bellTarget(pending, b));
    assert.equal(bellTarget({ ...pending, estado: 'respondido' }, b), a);
    const bell = bellText({ ...pending, resposta: 'private response' });
    assert.match(bell, /M42.*Question/);
    assert.ok(!bell.includes('private body') && !bell.includes('private response'));
  });
});

function fixture(who = a, packet = pending, failNotify = false) {
  const calls = [], output = [], errors = [];
  const sessions = {
    identity: async () => ({ provider: who === a ? 'codex' : 'claude', session: who }),
    resolve: async (provider, selector) => { calls.push(['resolve', provider, selector]); return b; },
    notify: async (provider, id, bell) => {
      calls.push(['notify', provider, id, bell]);
      if (failNotify) throw new Error('do not leak provider output');
    },
  };
  const client = {
    open: async (body) => { calls.push(['open', body]); return packet; },
    read: async (id) => { calls.push(['read', id]); return { pedido: packet, eventos: [] }; },
    list: async (filter) => {
      calls.push(['list', filter]);
      return { itens: [packet, { ...packet, id: 'M43', para_sessao: c, de_sessao: c }], total: 2 };
    },
    respond: async (id, session, response) => {
      calls.push(['respond', id, session, response]); return { ...packet, estado: 'respondido' };
    },
  };
  const invoke = (argv) => runMesa(argv, { client, sessions, write: (s) => output.push(JSON.parse(s)), error: (s) => errors.push(s) });
  return { calls, output, errors, invoke };
}
const send = ['send', '--trail', 'casa', '--to-trail', 'norna', '--to', 'claude:Norna',
  '--subject', 'Question', '--body', 'private body', '--task', 'T12'];

describe('Mesa CLI', () => {
  it('stores quietly by default and writes the actual session IDs', async () => {
    const f = fixture();
    assert.equal(await f.invoke(send), 0);
    assert.deepEqual(f.calls, [['resolve', 'claude', 'Norna'], ['open', {
      de_sessao: a, de_trilha: 'casa', para_trilha: 'norna', para_sessao: b, tipo: 'consulta',
      assunto: 'Question', corpo: 'private body', tarefa: 'T12',
    }]]);
    assert.equal(f.output[0].notification, 'not requested');
  });
  it('reports a recorded ID on bell failure and does not retry or leak the body', async () => {
    const f = fixture(a, pending, true);
    assert.equal(await f.invoke([...send, '--notify']), 2);
    assert.equal(f.output[0].id, 'M42');
    assert.equal(f.output[0].notification, 'failed');
    assert.match(f.output[0].retry, /notify M42/);
    assert.equal(f.calls.filter((x) => x[0] === 'open').length, 1);
    assert.equal(f.calls.filter((x) => x[0] === 'notify').length, 1);
    assert.ok(!f.calls[2][3].includes('private body'));
  });
  it('does not wake anyone when the stored destination differs from the requested target', async () => {
    const f = fixture(a, { ...pending, para_sessao: c });
    assert.equal(await f.invoke([...send, '--notify']), 2);
    assert.equal(f.calls.some((x) => x[0] === 'notify'), false);
  });
  it('can retry a stored request without opening another', async () => {
    const f = fixture();
    assert.equal(await f.invoke(['notify', 'M42', '--provider', 'claude']), 0);
    assert.deepEqual(f.calls.map((x) => x[0]), ['read', 'notify']);
  });
  it('records a reply by the addressed recipient and can notify the origin in reverse', async () => {
    const f = fixture(b);
    assert.equal(await f.invoke(['reply', 'M42', '--body', 'answer', '--notify', '--provider', 'codex']), 0);
    assert.deepEqual(f.calls[1], ['respond', 'M42', b, 'answer']);
    assert.deepEqual(f.calls[2].slice(0, 3), ['notify', 'codex', a]);
    assert.equal(f.output[0].estado, 'respondido');
  });
  it('denies a foreign recipient, even on the same trail, and filters inbox results', async () => {
    const foreign = fixture(c);
    assert.equal(await foreign.invoke(['reply', 'M42', '--trail', 'norna', '--body', 'bad']), 2);
    assert.equal(foreign.calls.some((x) => x[0] === 'respond'), false);
    const f = fixture(b);
    assert.equal(await f.invoke(['inbox', '--trail', 'norna']), 0);
    assert.deepEqual(f.output[0].items.map((x) => x.id), ['M42']);
    assert.equal('corpo' in f.output[0].items[0], false);
  });
  it('rejects unknown flags, malformed IDs, duplicates and missing required values before I/O', async () => {
    for (const argv of [[...send, '--bad'], ['reply', '../M42', '--body', 'x'], [...send, '--notify', '--notify'], ['send']]) {
      const f = fixture();
      assert.equal(await f.invoke(argv), 1);
      assert.deepEqual(f.calls, []);
    }
  });
});
