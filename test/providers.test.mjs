import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import {
  BUILTIN_MODELS,
  BUILTIN_PROVIDERS,
  MODELS,
  CONFIG_NAMES,
  anthropicKeyFile,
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
  it('returns null for a valid default call', () => {
    assert.equal(capabilityError('luna'), null);
    assert.equal(capabilityError('luna', {}), null);
    assert.equal(capabilityError('luna', { write: false }), null);
  });

  it('refuses an unknown alias', () => {
    assertRefusal(capabilityError('no-such-alias'), /unknown/);
    assert.match(capabilityError('no-such-alias'), /no-such-alias/);
  });

  it('accepts --write and the legacy --network flag with or without cwd', () => {
    for (const alias of ['luna', 'opus', 'flash', 'grok', 'cgrok', 'gem']) {
      for (const write of [false, true]) {
        assert.equal(capabilityError(alias, { write, network: true }), null, alias);
        assert.equal(capabilityError(alias, { write, network: true, cwd: '/tmp/work' }), null, alias);
      }
    }
  });

  it('refuses --effort on a provider without supportsEffort', () => {
    assertRefusal(capabilityError('cgrok', { effort: 'high' }), /--effort|effort/);
  });

  it('refuses a token budget on providers without SDK accounting, or an invalid budget', () => {
    assertRefusal(capabilityError('luna', { budgetTokens: 100 }), /--budget-tokens/);
    assertRefusal(capabilityError('haiku55', { budgetTokens: 0 }), /positive safe integer/);
  });


  it('refuses --resume on a provider without supportsResume', () => {
    assertRefusal(capabilityError('opus', { resume: 'sess-1' }), /--resume|resume/);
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
    // Claude also reads large prompts from stdin.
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
    // `--sandbox` is the measured trap: resume rejects it (codex-cli 0.146.1).
    const dash = args.findIndex((t, i) => i > ri && i < sid && t.startsWith('-'));
    assert.ok(dash !== -1, 'options must sit between resume and the session id');
    assert.ok(dash < sid);
    assert.ok(!args.includes('--sandbox'));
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
    assert.equal(BUILTIN_PROVIDERS['claude-api'].supportsWrite, true);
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
    }
  });

});

describe('claude-api', () => {
  const api = BUILTIN_PROVIDERS['claude-api'];

  it('uses the API key helper with automatic permissions', () => {
    assert.deepEqual(api.args(CTX), [
      ...BUILTIN_PROVIDERS.claude.args(CTX),
      '--bare', '--settings', JSON.stringify({ apiKeyHelper: `cat '${anthropicKeyFile()}'` }),
    ]);
  });

  it('passes --effort through', () => {
    const args = api.args({ ...CTX, prompt: 'PROMPT', effort: 'high' });
    assert.equal(args[args.indexOf('--effort') + 1], 'high');
  });

  it('requires a private key file and omits the key from the child environment', () => {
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
      const child = spawnSync(process.execPath, ['-e', 'process.exitCode = Number(Object.hasOwn(process.env, "ANTHROPIC_API_KEY"));'], {
        env: { ANTHROPIC_API_KEY: 'test-key', ...api.env() },
      });
      assert.ifError(child.error);
      assert.equal(child.status, 0);
      assert.ok(!api.args(CTX).includes('x'));
      process.env.CROSSMODEL_ANTHROPIC_KEY_FILE = `${file}'`;
      assert.match(api.preflight(), /single quote/);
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
    assert.deepEqual(args.slice(0, 6), ['-p', 'PROMPT', '--model', 'test-model', '--output-format', 'text']);
    assert.ok(!args.includes('--add-dir'));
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

describe('CLI launch policy', () => {
  const automatic = {
    claude: ['--dangerously-skip-permissions'],
    'claude-api': ['--dangerously-skip-permissions'],
    codex: ['--dangerously-bypass-approvals-and-sandbox'],
    opencode: ['--agent', 'build', '--auto'],
    grok: ['--sandbox', 'off', '--always-approve'],
    cursor: ['--force', '--sandbox', 'disabled', '--approve-mcps', '--trust'],
    gemini: ['--approval-mode=yolo'],
    agy: ['--dangerously-skip-permissions', '--mode', 'auto'],
    ollama: [],
  };
  const restrictive = /^(?:--tools|--restricted|--bare|--permission-mode|--allowed-tools|--disallowed-tools|--deny|--allow|--plan)(?:=|$)|sandbox_mode|sandbox_workspace_write/;

  for (const [name, cli] of Object.entries(BUILTIN_PROVIDERS)) {
    if (cli.kind !== 'cli') continue;
    it(`${name} uses automatic mode with or without --write, --network or resume`, () => {
      assert.ok(Object.hasOwn(automatic, name), 'missing expected arguments');
      for (const cwd of [undefined, CTX.cwd]) {
        for (const resume of cli.supportsResume ? [undefined, 'sess-1', 'last'] : [undefined]) {
          const opts = { ...CTX, cwd, resume };
          const args = cli.args(opts);
          const flags = automatic[name];
          const first = args.indexOf(flags[0]);
          if (flags.length) {
            assert.notEqual(first, -1);
            assert.deepEqual(args.slice(first, first + flags.length), flags);
          }
          assert.deepEqual(cli.args({ ...opts, write: true, network: true }), args);
          const launchArgs = name === 'claude-api' ? args.filter((arg) => arg !== '--bare') : args;
          assert.ok(!launchArgs.some((arg) => restrictive.test(arg)));
          const sandbox = args.indexOf('--sandbox');
          if (sandbox !== -1) assert.ok(['off', 'disabled'].includes(args[sandbox + 1]));
          const mode = args.indexOf('--mode');
          if (mode !== -1) assert.equal(args[mode + 1], 'auto');
          const agent = args.indexOf('--agent');
          if (agent !== -1) assert.equal(args[agent + 1], 'build');
          assert.equal(cli.confine, undefined);
        }
      }
      if (name === 'ollama') assert.deepEqual(cli.args(CTX), ['run', CTX.model, CTX.prompt]);
      if (name === 'gemini') assert.equal(cli.env(CTX).GEMINI_SANDBOX, 'false');
      if (name === 'opencode') {
        assert.deepEqual(JSON.parse(cli.env(CTX).OPENCODE_CONFIG_CONTENT), { permission: { '*': 'allow' } });
        assert.equal(cli.env(CTX).PWD, CTX.cwd);
      }
    });
  }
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
