import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import {
  agyConfine,
  AGY_WRAPPER,
  BUILTIN_MODELS,
  BUILTIN_PROVIDERS,
  MODELS,
  CONFIG_NAMES,
  capabilityError,
  extractJSON,
  extractCode,
  ARGV_PROMPT_MAX,
} from '../lib/providers.mjs';

const CTX = {
  model: 'test-model',
  prompt: 'do the thing',
  schemaPath: '/tmp/schema.json',
  cwd: '/tmp/work',
  write: false,
  stream: false,
  effort: undefined,
  network: false,
  resume: undefined,
};

function assertRefusal(msg, what) {
  assert.equal(typeof msg, 'string');
  assert.ok(msg.length > 0, 'refusal must be a non-empty string');
  assert.match(String(msg).toLowerCase(), what, `refusal should mention what to drop; got: ${msg}`);
}

describe('CONFIG_NAMES', () => {
  it('keeps the two legacy plugin-local locations after the move out of bench/', () => {
    // ROOT is now lib/. The old relatives ('crossmodel.config.json' = bench/,
    // '../crossmodel.config.json' = plugin root) would silently miss an existing
    // install's config — the class of bug this project exists to prevent.
    assert.ok(path.isAbsolute(CONFIG_NAMES[0]));
    assert.equal(CONFIG_NAMES[1], '../bench/crossmodel.config.json');
    assert.equal(CONFIG_NAMES[2], '../crossmodel.config.json');
  });
});

describe('capabilityError', () => {
  it('returns null for a valid read-only call', () => {
    assert.equal(capabilityError('luna'), null);
    assert.equal(capabilityError('luna', {}), null);
    assert.equal(capabilityError('luna', { write: false }), null);
  });

  it('refuses an unknown alias', () => {
    assertRefusal(capabilityError('no-such-alias'), /unknown/);
    assert.match(capabilityError('no-such-alias'), /no-such-alias/);
  });

  it('refuses --write without cwd', () => {
    assertRefusal(capabilityError('luna', { write: true }), /cwd/);
  });

  it('gemini and ollama still have no write mode wired up', () => {
    // They ship with no builtin alias (an alias that fails on first use is worse
    // than none), so capabilityError cannot name them. The flag is the contract.
    assert.equal(BUILTIN_PROVIDERS.gemini.supportsWrite, false);
    assert.equal(BUILTIN_PROVIDERS.ollama.supportsWrite, false);
  });

  it('allows --write on claude when cwd is set', () => {
    assert.equal(capabilityError('opus', { write: true, cwd: '/tmp/work' }), null);
  });

  it('allows --write on Antigravity when cwd is set', () => {
    assert.equal(capabilityError('gem', { write: true, cwd: '/tmp/work' }), null);
  });

  it('refuses --network on Antigravity', () => {
    assertRefusal(capabilityError('gem', { network: true, write: true, cwd: '/tmp/work' }), /--network|network/);
  });

  it('refuses --effort on a provider without supportsEffort', () => {
    assertRefusal(capabilityError('cgrok', { effort: 'high' }), /--effort|effort/);
  });

  it('refuses a token budget on providers without SDK accounting, or an invalid budget', () => {
    assertRefusal(capabilityError('luna', { budgetTokens: 100 }), /--budget-tokens/);
    assertRefusal(capabilityError('haiku55', { budgetTokens: 0 }), /positive safe integer/);
  });

  it('refuses --network on a provider without supportsNetwork', () => {
    assertRefusal(capabilityError('cgrok', { network: true, write: true, cwd: '/tmp/work' }), /--network|network/);
  });

  it('refuses --resume on a provider without supportsResume', () => {
    assertRefusal(capabilityError('opus', { resume: 'sess-1' }), /--resume|resume/);
  });

  it('refuses --network without --write', () => {
    assertRefusal(capabilityError('luna', { network: true }), /--network/);
  });
});

describe('BUILTIN_MODELS / BUILTIN_PROVIDERS', () => {
  // The merged MODELS/PROVIDERS tables absorb $HOME config; the builtins are the
  // HOME-independent contract this file can actually pin down.
  it('every model has a provider, CLI providers have a bin and args, and the SDK is read-only', () => {
    for (const [alias, entry] of Object.entries(BUILTIN_MODELS)) {
      assert.ok(entry && entry.provider, `${alias} has no provider`);
      assert.ok(BUILTIN_PROVIDERS[entry.provider], `${alias} points at missing provider "${entry.provider}"`);
    }
    assert.equal(BUILTIN_PROVIDERS['anthropic-sdk'].kind, 'sdk');
    assert.equal(BUILTIN_PROVIDERS['anthropic-sdk'].supportsWrite, false);
    for (const [name, p] of Object.entries(BUILTIN_PROVIDERS)) {
      if (p.kind === 'sdk') continue;
      assert.equal(typeof p.bin, 'string', `${name}.bin`);
      assert.ok(p.bin.length > 0, `${name}.bin empty`);
      assert.equal(typeof p.args, 'function', `${name}.args`);
    }
  });

  it('each CLI provider args() builder produces an array of strings with no undefined and no null', () => {
    assert.equal(BUILTIN_PROVIDERS['anthropic-sdk'].kind, 'sdk');
    assert.equal(BUILTIN_PROVIDERS['anthropic-sdk'].supportsWrite, false);
    for (const [name, p] of Object.entries(BUILTIN_PROVIDERS)) {
      if (p.kind === 'sdk') continue;
      const args = p.args(CTX);
      assert.ok(Array.isArray(args), `${name}.args() is not an array`);
      for (let i = 0; i < args.length; i++) {
        assert.equal(typeof args[i], 'string', `${name}.args()[${i}] = ${args[i]}`);
      }
    }
  });
});

describe('codex args', () => {
  const codex = BUILTIN_PROVIDERS.codex;

  it('a prompt above ARGV_PROMPT_MAX bytes goes through stdin (`-`), a small one stays in argv', () => {
    const grande = 'é'.repeat(ARGV_PROMPT_MAX / 2 + 1); // 2 bytes each: over the cap in bytes, under it in chars
    const args = codex.args({ ...CTX, model: 'm', prompt: grande });
    assert.equal(args.at(-1), '-');
    assert.equal(codex.stdin({ ...CTX, prompt: grande }), grande);
    const pequeno = codex.args({ ...CTX, model: 'm', prompt: 'PROMPT' });
    assert.equal(pequeno.at(-1), 'PROMPT');
    assert.equal(codex.stdin({ ...CTX, prompt: 'PROMPT' }), undefined);
    // the read-only fallback runs through claude: same rule, the prompt leaves argv
    const claude = BUILTIN_PROVIDERS.claude;
    assert.ok(!claude.args({ ...CTX, model: 'm', prompt: grande }).includes(grande));
    assert.equal(claude.stdin({ ...CTX, prompt: grande }), grande);
    assert.ok(claude.args({ ...CTX, model: 'm', prompt: 'PROMPT' }).includes('PROMPT'));
  });

  it('puts the prompt last', () => {
    const args = codex.args({ ...CTX, model: 'gpt-5.6-luna', prompt: 'PROMPT' });
    assert.equal(args.at(-1), 'PROMPT');
  });

  it("when resume is set, emits 'resume' with the session id after the options", () => {
    // Grammar is `codex exec resume [OPTIONS] [SESSION_ID] [PROMPT]` — the id is a
    // positional, so options must precede it. Emitting `--sandbox` on `resume` was
    // a measured trap (codex-cli 0.146.1: "unexpected argument '--sandbox'").
    const args = codex.args({
      ...CTX,
      model: 'gpt-5.6-luna',
      prompt: 'PROMPT',
      resume: 'sess-abc',
    });
    assert.equal(args.at(-1), 'PROMPT');
    const ri = args.indexOf('resume');
    assert.ok(ri !== -1, "missing 'resume' subcommand");
    const sid = args.indexOf('sess-abc');
    assert.ok(sid !== -1, 'missing session id');
    assert.ok(sid > ri, 'session id must follow resume');
    assert.ok(sid < args.length - 1, 'session id must precede the prompt');
    // `-c sandbox_mode=...` is the option pair; the value does not start with `-`.
    // `--sandbox` is the measured trap: resume rejects it (codex-cli 0.146.1).
    const dash = args.findIndex((t, i) => i > ri && i < sid && t.startsWith('-'));
    assert.ok(dash !== -1, 'options must sit between resume and the session id');
    assert.ok(dash < sid);
    assert.ok(!args.includes('--sandbox'));
  });
});

describe('agy confinement', () => {
  const env = { HOME: '/home/u', PATH: '/bin', SSH_AUTH_SOCK: '/run/user/1/agent', TOKEN: 'x' };
  const all = () => false; // nothing exists: no state overlay, no realpath
  const confine = (cwd, exists = all) => agyConfine({ write: false, cwd }, '/home/u', env, exists);

  it('wraps a read-only run: private /tmp and /run, own processes, short env, home hidden, tree read-only and bound last', () => {
    const [bin, f] = confine('/home/u/projetos/repo');
    const j = f.slice(4).join(' ');
    assert.equal(bin, 'bash');
    assert.equal(Number(f[3]), f.length - 4);
    for (const part of ['--unshare-pid', '--ro-bind / /', '--tmpfs /tmp', '--tmpfs /run', '--tmpfs /home/u ', '--ro-bind /home/u/projetos/repo /home/u/projetos/repo', '--clearenv', '--setenv HOME /home/u']) {
      assert.ok(j.includes(part), part);
    }
    assert.ok(!j.includes('SSH_AUTH_SOCK') && !j.includes('TOKEN') && !j.includes('--bind '), j);
    assert.ok(j.indexOf('--tmpfs /home/u ') < j.indexOf('--ro-bind /home/u/projetos/repo'), 'the tree is bound after the tmpfs that would hide it');
  });
  it('hands bwrap a bus filtered to the keyring, after the flags, and then the program', () => {
    // fakes in front of PATH: the proxy only creates the socket path, bwrap only prints what it got
    const dir = mkdtempSync(path.join(os.tmpdir(), 'agy-wrap-'));
    writeFileSync(path.join(dir, 'xdg-dbus-proxy'), '#!/bin/sh\necho "$@" > "$XDG_RUNTIME_DIR/proxy.args"\n: > "$2"\n');
    writeFileSync(path.join(dir, 'bwrap'), '#!/bin/sh\nprintf "%s\\n" "$@"\n');
    writeFileSync(path.join(dir, 'gdbus'), `#!/bin/sh\necho "([objectpath '/org/freedesktop/secrets/collection/login/9'],)"\n`);
    for (const n of ['xdg-dbus-proxy', 'bwrap', 'gdbus']) chmodSync(path.join(dir, n), 0o755);
    const env = { PATH: `${dir}:${process.env.PATH}`, XDG_RUNTIME_DIR: dir, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/real' };
    const r = spawnSync('bash', ['-c', AGY_WRAPPER, 'x', '2', '--clearenv', '--flag', 'prog', 'a b'], { env, encoding: 'utf8' });
    const got = r.stdout.trim().split('\n');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(got.slice(0, 2), ['--clearenv', '--flag']);
    assert.deepEqual(got.slice(-3), ['--', 'prog', 'a b']);
    assert.ok(got.indexOf('/run/crossmodel-bus') > got.indexOf('--flag'));
    const proxyArgs = readFileSync(path.join(dir, 'proxy.args'), 'utf8').trim().split(' ');
    const calls = proxyArgs.filter((x) => x.startsWith('--call='));
    assert.ok(proxyArgs.includes('--filter'));
    // one secret and only one: the login item the keyring returned for agy
    assert.deepEqual(calls.filter((c) => c.includes('GetSecret')), ['--call=org.freedesktop.secrets=org.freedesktop.Secret.Item.GetSecret@/org/freedesktop/secrets/collection/login/9']);
    assert.ok(calls.every((c) => c.includes('@/org/freedesktop/secrets')), 'every call is tied to a path');
    assert.ok(!/--talk|--own|--see|GetAll|Delete|SetSecret|CreateItem|CreateCollection|\.Lock|Properties\.Set|Service\.SearchItems/.test(proxyArgs.join(' ')), proxyArgs.join(' '));
    // no login in the keyring: nothing runs
    writeFileSync(path.join(dir, 'gdbus'), '#!/bin/sh\necho "(@ao [],)"\n');
    const none = spawnSync('bash', ['-c', AGY_WRAPPER, 'x', '1', '--clearenv', 'prog'], { env, encoding: 'utf8' });
    assert.equal(none.status, 70);
    assert.equal(none.stdout, '');
    assert.match(none.stderr, /no Antigravity login/);
    assert.equal(readdirSync(dir).filter((n) => n.startsWith('crossmodel-bus.')).length, 0, 'the socket folder is removed');
    rmSync(dir, { recursive: true, force: true });
  });
  it('gives agy its state as a throwaway overlay, never writable on disk', () => {
    const j = confine(undefined, (p) => p === '/home/u/.gemini')[1].join(' ');
    assert.ok(j.includes('--overlay-src /home/u/.gemini --tmp-overlay /home/u/.gemini'));
    assert.ok(!j.includes('.antigravity') && !j.includes('--chdir'));
  });
  it('reads only project folders: home, dot folders, /tmp, /run and the rest are refused', () => {
    for (const cwd of ['/', '/home', '/home/u', '/home/u/.claude', '/home/u/.claude/projects', '/home/u/.ssh', '/home/u/.local/share', '/home/u/snap', '/home/u/..oculta', '/home/u/projetosx', '/tmp', '/tmp/work', '/var/tmp', '/run/user/1000', '/proc/1', '/srv/x']) {
      assert.match(confine(cwd).error ?? '', /project folders/, cwd);
    }
    for (const cwd of ['/home/u/projetos', '/home/u/projetos/a/b', '/home/u/.claude/casa-mods']) assert.equal(confine(cwd).error, undefined, cwd);
  });
  it('refuses to resume without --write: nothing of the conversation would be kept', () => {
    assert.match(agyConfine({ write: false, cwd: '/home/u/projetos/repo', resume: 'last' }, '/home/u', env, all).error, /resume/);
  });
  it('a write run is not wrapped', () => {
    assert.equal(agyConfine({ write: true, cwd: '/home/u/projetos/repo' }, '/home/u', env, all), null);
  });
});

describe('claude args', () => {
  const claude = BUILTIN_PROVIDERS.claude;

  it('lists only the current Anthropic models, preserving the distinct paid Haiku alias', () => {
    const anthropic = Object.fromEntries(Object.entries(BUILTIN_MODELS)
      .filter(([, def]) => def.provider === 'claude' || def.provider === 'claude-api' || def.provider === 'anthropic-sdk'));
    assert.deepEqual(anthropic, {
      opus: { provider: 'claude', model: 'claude-opus-5-5' },
      sonnet: { provider: 'claude', model: 'claude-sonnet-5-5' },
      haiku: { provider: 'claude', model: 'claude-haiku-5-5' },
      fable: { provider: 'claude', model: 'claude-fable-5-2' },
      haiku55: { provider: 'anthropic-sdk', model: 'claude-haiku-5-5' },
    });
    assert.equal(BUILTIN_PROVIDERS['claude-api'].kind, 'cli');
    assert.equal(BUILTIN_PROVIDERS['claude-api'].bin, 'claude');
    assert.equal(BUILTIN_PROVIDERS['claude-api'].supportsWrite, false);
    for (const alias of ['opus', 'sonnet', 'haiku', 'fable']) {
      const model = anthropic[alias].model;
      const args = claude.args({ ...CTX, cwd: undefined, write: false, prompt: 'PROMPT', model });
      assert.equal(args[args.indexOf('--model') + 1], model);
    }
  });

  it('forwards the selected Claude effort without changing model, permissions, or default', () => {
    assert.equal(capabilityError('haiku', { effort: 'xhigh' }), null);
    assert.equal(capabilityError('sonnet', { effort: 'high' }), null);
    assertRefusal(capabilityError('haiku', { effort: 'minimal' }), /effort|rejects/);
    for (const cwd of [undefined, '/tmp/work']) {
      const base = claude.args({ ...CTX, cwd, model: 'claude-haiku-5-5', effort: undefined });
      const withEffort = claude.args({ ...CTX, cwd, model: 'claude-haiku-5-5', effort: 'xhigh' });
      const i = withEffort.indexOf('--effort');
      assert.equal(withEffort[i + 1], 'xhigh');
      assert.deepEqual(withEffort.toSpliced(i, 2), base);
      assert.ok(!base.includes('--effort'));
      if (!cwd) assert.ok(i < withEffort.indexOf('--tools'));
    }
  });

  it('bench path (no cwd, no write) disables tools so the battery scores the model', () => {
    const args = claude.args({ ...CTX, cwd: undefined, write: false, prompt: 'PROMPT' });
    const i = args.indexOf('--tools');
    assert.ok(i !== -1, 'missing --tools');
    assert.equal(args[i + 1], '');
    assert.ok(args.indexOf('PROMPT') < i, 'prompt must precede --tools (it is variadic)');
    assert.ok(!args.includes('--dangerously-skip-permissions'));
  });

  it('a sweep (cwd, no write) skips permissions so headless can actually read the tree', () => {
    // Measured 2026-08-13: without this, sonnet --cwd exited 0 asking the user to
    // approve `ls`. A blocked sweep reported as success.
    const args = claude.args({ ...CTX, cwd: '/tmp/work', write: false, prompt: 'PROMPT' });
    assert.ok(!args.includes('--tools'), 'a sweep that cannot use tools cannot read the tree');
    assert.ok(args.includes('--dangerously-skip-permissions'));
    assert.ok(args.includes('PROMPT'));
  });

  it('a write run skips permissions so headless does not hang on a TTY prompt', () => {
    const args = claude.args({ ...CTX, write: true, prompt: 'PROMPT' });
    assert.ok(args.includes('--dangerously-skip-permissions'));
    assert.ok(!args.includes('--tools'));
  });
});

describe('claude-api (API key, read-only)', () => {
  const api = BUILTIN_PROVIDERS['claude-api'];

  it('haiku55 is Haiku 5.5 on the API-key provider', () => {
    assert.deepEqual(BUILTIN_MODELS.haiku55, { provider: 'anthropic-sdk', model: 'claude-haiku-5-5' });
    assert.equal(api.kind, 'cli');
    assert.equal(api.bin, 'claude');
    assert.equal(api.supportsWrite, false);
  });

  it('authenticates only through the apiKeyHelper and never carries the key itself', () => {
    const args = api.args({ ...CTX, prompt: 'PROMPT', effort: 'high' });
    assert.ok(args.includes('--bare'), '--bare is what keeps the subscription login out');
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    assert.match(settings.apiKeyHelper, /^cat '.+'$/);
    assert.ok(!args.some((a) => /sk-ant-/.test(a)));
  });

  it('is read-only by construction: restricted, Read/Grep/Glob only, permissions on', () => {
    const args = api.args({ ...CTX, prompt: 'PROMPT' });
    assert.ok(args.includes('--restricted'));
    assert.equal(args[args.length - 2], '--tools', '--tools is variadic: it must come last');
    assert.equal(args[args.length - 1], 'Read,Grep,Glob');
    assert.ok(!args.includes('--dangerously-skip-permissions'));
  });

  it('passes --effort through', () => {
    const args = api.args({ ...CTX, prompt: 'PROMPT', effort: 'high' });
    assert.equal(args[args.indexOf('--effort') + 1], 'high');
  });

  it('refuses --write', () => {
    const alias = '__test_claude_api_write__';
    assert.equal(MODELS[alias], undefined);
    MODELS[alias] = { provider: 'claude-api', model: 'test-model' };
    try { assert.match(capabilityError(alias, { cwd: '/tmp/work', write: true }), /write/); }
    finally { delete MODELS[alias]; }
  });

  it('refuses before spawn when the key file is missing or not private', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cm-key-'));
    const file = path.join(dir, 'k');
    const prev = process.env.CROSSMODEL_ANTHROPIC_KEY_FILE;
    process.env.CROSSMODEL_ANTHROPIC_KEY_FILE = file;
    try {
      assert.match(api.preflight(), /no Anthropic API key file/);
      writeFileSync(file, 'x');
      chmodSync(file, 0o644);
      assert.match(api.preflight(), /chmod 600/);
      chmodSync(file, 0o600);
      assert.equal(api.preflight(), null);
    } finally {
      if (prev === undefined) delete process.env.CROSSMODEL_ANTHROPIC_KEY_FILE;
      else process.env.CROSSMODEL_ANTHROPIC_KEY_FILE = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('agy args', () => {
  const agy = BUILTIN_PROVIDERS.agy;

  it('puts the prompt as the value of -p, not as a trailing positional', () => {
    // Measured 2026-08-17: -p consumes the next token. Flags after the prompt.
    const args = agy.args({ ...CTX, cwd: undefined, write: false, schemaPath: undefined, prompt: 'PROMPT' });
    assert.deepEqual(args, ['-p', 'PROMPT', '--model', 'test-model', '--output-format', 'text', '--print-timeout', '4h']);
    assert.ok(!args.includes('--dangerously-skip-permissions'));
    assert.ok(!args.includes('--mode'));
    assert.ok(!args.includes('--add-dir'));
  });

  it('plans a sweep and skips permissions when cwd is set', () => {
    const args = agy.args({ ...CTX, cwd: '/tmp/work', write: false, schemaPath: undefined, prompt: 'PROMPT' });
    assert.deepEqual(args.slice(0, 6), ['-p', 'PROMPT', '--model', 'test-model', '--output-format', 'text']);
    assert.ok(args.includes('--add-dir') && args[args.indexOf('--add-dir') + 1] === '/tmp/work');
    assert.ok(args.includes('--dangerously-skip-permissions'));
    assert.deepEqual(args.slice(args.indexOf('--mode'), args.indexOf('--mode') + 2), ['--mode', 'plan']);
  });

  it('accepts edits on a write run and skips permissions', () => {
    const args = agy.args({ ...CTX, write: true, schemaPath: undefined, prompt: 'PROMPT' });
    assert.equal(args[0], '-p');
    assert.equal(args[1], 'PROMPT');
    assert.ok(args.includes('--dangerously-skip-permissions'));
    const i = args.indexOf('--mode');
    assert.deepEqual(args.slice(i, i + 2), ['--mode', 'accept-edits']);
  });

  it('maps effort, schema and resume modes to Antigravity flags', () => {
    const options = agy.args({
      ...CTX,
      prompt: 'PROMPT',
      effort: 'high',
      schemaPath: '/tmp/schema.json',
      resume: 'last',
    });
    assert.ok(options.includes('--effort') && options[options.indexOf('--effort') + 1] === 'high');
    assert.ok(options.includes('--json-schema') && options[options.indexOf('--json-schema') + 1] === '/tmp/schema.json');
    assert.ok(options.includes('--continue'));
    assert.ok(!options.includes('last'), '--continue takes no session id');
    assert.equal(options[0], '-p');
    assert.equal(options[1], 'PROMPT');

    const session = agy.args({ ...CTX, prompt: 'PROMPT', resume: 'sess-abc' });
    assert.ok(session.includes('--conversation'));
    assert.equal(session[session.indexOf('--conversation') + 1], 'sess-abc');
    assert.equal(session[0], '-p');
    assert.equal(session[1], 'PROMPT');
  });
});

describe('cursor args', () => {
  const cursor = BUILTIN_PROVIDERS.cursor;

  it("emits '--mode ask' when write is false", () => {
    const args = cursor.args({ ...CTX, write: false, prompt: 'PROMPT' });
    const i = args.indexOf('--mode');
    assert.ok(i !== -1, 'missing --mode');
    assert.equal(args[i + 1], 'ask');
    assert.ok(!args.includes('--sandbox'), '--sandbox is only asked for under --write');
  });

  it("emits '--sandbox disabled' on a write run, and never 'enabled'", () => {
    // crossmodel used to send `--sandbox enabled` here and let the run die when the
    // sandbox would not start. It refused on a machine where the plain `agent` CLI writes
    // perfectly well, over what turned out to be a gap in Cursor's own AppArmor profile
    // (profile cursor_sandbox_agent_cli denies dac_override to newuidmap, diagnosed
    // 2026-08-13). A wrapper that forbids what the tool permits is a wrapper people route
    // around, so this now matches Cursor's own default.
    const on = cursor.args({ ...CTX, write: true });
    const i = on.indexOf('--sandbox');
    assert.ok(i !== -1, 'a write run must state the sandbox mode rather than inherit config');
    assert.equal(on[i + 1], 'disabled');
    assert.ok(!on.includes('enabled'), 'never re-enable the sandbox: it cannot start on a stock Ubuntu');
  });

  it('a write run auto-approves rather than waiting for an approver that does not exist', () => {
    const on = cursor.args({ ...CTX, write: true });
    assert.ok(on.includes('--force'), 'headless has nobody to approve; without this the run hangs or refuses');
    assert.ok(!on.includes('--mode'), '--mode ask would make a write run read-only');
  });
});

describe('extractJSON', () => {
  it('finds the last valid object', () => {
    assert.deepEqual(extractJSON('pre { "a": 1 } mid { "b": 2 }'), { b: 2 });
  });

  it('returns null on garbage', () => {
    assert.equal(extractJSON('not json at all'), null);
    assert.equal(extractJSON('{'), null);
    assert.equal(extractJSON(''), null);
  });

  it('respects the isValid predicate', () => {
    const text = '{ "a": 1 } { "b": 2 }';
    assert.deepEqual(extractJSON(text, (o) => o.a === 1), { a: 1 });
    assert.equal(extractJSON(text, (o) => o.z === 1), null);
  });
});

describe('extractCode', () => {
  it('pulls a fenced block', () => {
    assert.equal(extractCode('prose\n```js\nconst x = 1;\n```\n'), 'const x = 1;');
  });

  it('returns raw text that already looks like code', () => {
    const src = 'export function foo() { return 1; }';
    assert.equal(extractCode(src), src);
  });

  it('returns null otherwise', () => {
    assert.equal(extractCode('just a sentence about nothing in particular.'), null);
  });
});

describe('blockedAliases (retired aliases stay retired for every caller)', async () => {
  const { blockedAliases } = await import('../lib/providers.mjs');
  it('reads the inline list and a dotted path in another JSON file, with ~ resolved', () => {
    const seen = [];
    const readJson = (p) => { seen.push(p); return { crossmodel: { mortos: ['gem-m', 'sonnet-ag'] } }; };
    const r = blockedAliases({ blocked: ['grok'], blocked_from: { file: '~/.claude/casa/papeis.json', path: 'crossmodel.mortos' } }, { readJson, home: '/h' });
    assert.deepEqual([...r.blocked.keys()].sort(), ['gem-m', 'grok', 'sonnet-ag']);
    assert.deepEqual(seen, ['/h/.claude/casa/papeis.json']);
    assert.deepEqual(r.errors, []);
  });
  it('says why when blocked_from cannot be used, never skips in silence', () => {
    assert.match(blockedAliases({ blocked_from: { file: '/x.json', path: 'a.b' } }, { readJson: () => { throw new Error('ENOENT'); } }).errors[0], /ENOENT/);
    assert.match(blockedAliases({ blocked_from: { file: '/x.json', path: 'a.b' } }, { readJson: () => ({ a: { b: 'x' } }) }).errors[0], /not a list/);
    assert.match(blockedAliases({ blocked_from: { file: 1 } }).errors[0], /needs/);
    assert.equal(blockedAliases({}).blocked.size, 0);
  });
});
