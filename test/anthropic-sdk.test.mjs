import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, symlinkSync, linkSync, renameSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync, execFileSync } from 'node:child_process';

const dir = mkdtempSync(path.join(os.tmpdir(), 'sdk-test-'));
const originalHome = process.env.HOME;
const testHome = path.join(dir, 'test-home'); mkdirSync(testHome);
process.env.HOME = testHome;
const { runAnthropic } = await import('../lib/anthropic-sdk.mjs');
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
function configFor(home, roots = [root]) {
  const configDir = path.join(home, '.claude', 'crossmodel');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(path.join(configDir, 'crossmodel.config.json'), JSON.stringify({ providers: { 'anthropic-sdk': { allowedRoots: roots } } }));
}
const key = 'sk-ant-api03-' + randomBytes(24).toString('hex');
const keyFile = path.join(dir, 'fake.key');
const opts = { model: 'claude-haiku-5-5', prompt: 'test', cwd: root, apiKey: key, timeoutMs: 5000, allowedRoots: [root] };
async function server(handler, fn) {
  const s = createServer(async (req, res) => { let body = ''; for await (const c of req) body += c; handler(JSON.parse(body), res); });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${s.address().port}`); } finally { await new Promise((r) => s.close(r)); }
}
function reply(res, content, stop_reason = 'end_turn') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: opts.model, content, stop_reason, usage: { input_tokens: 12, output_tokens: 3 } })); }
function call(name, input) { return [{ type: 'tool_use', id: 'tool_1', name, input }]; }

test('answer, usage, effort and retry', async () => {
  let n = 0; const events = [];
  await server((body, res) => { n++; assert.equal(body.output_config.effort, 'high'); if (n === 1) { res.writeHead(429, { 'retry-after': '0', 'content-type': 'application/json' }); res.end('{"error":{"message":"retry"}}'); } else reply(res, [{ type: 'text', text: 'OK' }]); }, async (baseURL) => {
    const r = await runAnthropic({ ...opts, effort: 'high', baseURL, onEvent: e => events.push(e) });
    assert.equal(r.text, 'OK'); assert.equal(n, 2); assert.deepEqual(r.usage, { input_tokens: 12, output_tokens: 3 });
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
  let n = 0;
  await server((body, res) => { n++; reply(res, call('read_file', { path: 'ok.txt' }), 'tool_use'); }, async baseURL => { const r = await runAnthropic({ ...opts, baseURL }); assert.equal(n, 40); assert.match(r.error, /40/); });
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

test('tool call and total output budgets', async () => {
  await server((body, res) => reply(res, Array.from({ length: 9 }, (_, i) => ({ type: 'tool_use', id: `id_${i}`, name: 'read_file', input: { path: 'ok.txt' } })), 'tool_use'), async baseURL => {
    const r = await runAnthropic({ ...opts, baseURL }); assert.match(r.error, /8 per turn/);
  });
  writeFileSync(path.join(root, 'large.txt'), 'x'.repeat(65536));
  execFileSync('git', ['-C', root, 'add', '--', 'large.txt']); fixtureHead(root);
  let requests = 0;
  await server((body, res) => { requests++; reply(res, Array.from({ length: 8 }, (_, i) => ({ type: 'tool_use', id: `id_${requests}_${i}`, name: 'read_file', input: { path: 'large.txt' } })), 'tool_use'); }, async baseURL => {
    const r = await runAnthropic({ ...opts, baseURL }); assert.match(r.error, /512 KiB/); assert.equal(requests, 2);
  });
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

test('CLI quiet suppresses usage on stderr while log retains it', async () => {
  const cliHome = path.join(dir, 'quiet-home'); mkdirSync(cliHome); configFor(cliHome);
  const cliKeyFile = path.join(dir, 'quiet-fake.key');
  const log = path.join(dir, 'quiet.log');
  writeFileSync(cliKeyFile, key, { mode: 0o600 });
  let requests = 0;
  await server((body, res) => { requests++; reply(res, [{ type: 'text', text: 'OK' }]); }, async baseURL => {
    const child = spawn(process.execPath, ['--import', preload, 'bin/crossmodel.mjs', '--quiet', '--model', 'haiku55', '--cwd', root, '--log', log, 'hello'], { env: { ...process.env, HOME: cliHome, CROSSMODEL_ANTHROPIC_KEY_FILE: cliKeyFile, ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', FAKE_TEST_ENDPOINT: baseURL }, cwd: process.cwd() });
    let stdout = '', stderr = '';
    child.stdout.on('data', c => stdout += c); child.stderr.on('data', c => stderr += c);
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    assert.equal(code, 0); assert.equal(requests, 1); assert.equal(stdout, 'OK'); assert.equal(stderr, '');
    assert.match(readFileSync(log, 'utf8'), /usage: 12 input tokens, 3 output tokens/);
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
  const initial = { 'normal.txt': 'HEAD_VALUE', 'skip.txt': 'HEAD_SKIP', 'staged-delete.txt': 'HEAD_DELETED_INDEX', 'credentials.txt': 'public ghp_FAKE_TOKEN', 'cloud.txt': 'AKIAFAKEVALUE', 'private.txt': '-----BEGIN RSA PRIVATE KEY-----\nFAKE\n-----END RSA PRIVATE KEY-----', 'service.txt': 'clean line\nghp_FAKE_TOKEN\n', 'other1.txt': 'sk-ant-FAKE', 'other2.txt': 'sk-FAKE', 'other3.txt': 'github_pat_FAKE', 'other4.txt': 'xoxb-FAKE', 'other5.txt': 'xoxp-FAKE', 'pgp.txt': '-----BEGIN PGP PRIVATE KEY BLOCK-----', 'binary.txt': Buffer.from([115, 0, 107, 0, 45, 0]), 'more1.txt': 'ASIAFAKE', 'more2.txt': 'rk_live_FAKE', 'more3.txt': 'sk_live_FAKE', 'more4.txt': 'AIzaFAKE', 'more5.txt': 'glpat-FAKE', 'more6.txt': 'npm_' + 'A'.repeat(36), 'more7.txt': 'xoxa-FAKE', 'more8.txt': 'xoxe-FAKE', 'more9.txt': 'xapp-FAKE', 'safe.txt': 'disk-thrash task-run risk-aware akia laughs_ highs_', 'long1.txt': 'quote\\nsk-ant-FAKE', 'long2.txt': 'value%3Dsk-ant-FAKE', 'long3.txt': 'prefixsk-proj-FAKE', 'long4.txt': 'prefixsk-svcacct-FAKE', 'long5.txt': 'gho_FAKE', 'long6.txt': 'ghu_FAKE', 'long7.txt': 'ghs_FAKE', 'long8.txt': 'ghr_FAKE', 'long9.txt': 'hf_FAKE', 'long10.txt': 'PuTTY-User-Key-File-3: ssh-rsa', 'package-lock.json': 'utm_source=npm_fund' };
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
  await server((body, res) => { requests++; res.writeHead(200, { 'content-type':'application/json' }); res.end(JSON.stringify({ id:'msg', type:'message', role:'assistant', model:opts.model, content:call('read_file', { path:'ok.txt' }), stop_reason:'tool_use', usage:{ input_tokens: 600_000, output_tokens:1 } })); }, async baseURL => {
    const r = await runAnthropic({ ...opts, cwd: repo, allowedRoots: [repo], baseURL }); assert.equal(r.ok, false); assert.match(r.error, /Input token limit.*1,000,000/, '1M input budget must stop the run'); assert.equal(requests, 2);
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
