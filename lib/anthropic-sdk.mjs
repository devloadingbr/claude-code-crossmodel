// Read-only Messages API adapter. Tool output is bounded and confined to the real cwd.
import Anthropic from '@anthropic-ai/sdk';
import { open, realpath, lstat, opendir } from 'node:fs/promises';
import { constants, existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SECRET_DIRS } from './providers.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const LIMIT = 64 * 1024;
const inside = (root, target) => { const rel = path.relative(root, target); return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel)); };
const secret = (root, p) => {
  // Match names only beneath cwd; a cwd named id_project is not itself a secret.
  const parts = path.relative(root, p).split(path.sep).filter(Boolean);
  if (parts.some((part) => SECRET_DIRS.includes(part) || /^\.env/i.test(part) || /(^|[._-])env($|[._-])/i.test(part) || /^(\.npmrc|\.git-credentials|\.netrc|\.pgpass|\.pypirc)([.~_-].*)?$/i.test(part) || /service.*account.*\.json$/i.test(part) || /\.tfstate/i.test(part) || /credentials.*\.json$/i.test(part) || /\.(key|pem|p12|pfx|jks)$/i.test(part) || /^id_/i.test(part) || part === '.git')) return true;
  const home = os.homedir();
  const homes = [home];
  try { homes.push(realpathSync(home)); } catch { /* The canonical cwd check fails closed when HOME cannot resolve. */ }
  return homes.some((h) => [...SECRET_DIRS, '.codex', '.config/norna-secrets', '.norna'].some((d) => inside(path.join(h, d), p)));
};
const tools = [
  { name: 'read_file', description: 'Read a UTF-8 file within the working directory.', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'grep', description: 'Find lines containing a literal string in one file within the working directory.', input_schema: { type: 'object', properties: { path: { type: 'string' }, pattern: { type: 'string' } }, required: ['path', 'pattern'] } },
  { name: 'list_files', description: 'List immediate entries in a directory within the working directory.', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
];

// Git may read untrusted repository configuration; disable command-bearing features.
const gitEnv = { ...process.env };
for (const key of Object.keys(gitEnv)) if (key.startsWith('GIT_')) delete gitEnv[key];
Object.assign(gitEnv, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_LITERAL_PATHSPECS: '1', GIT_PAGER: 'cat', GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' });
async function git(cwd, args, maxBuffer = 1024 * 1024) {
  return execFileAsync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'diff.external=', '-c', 'core.sshCommand=', '-c', 'credential.helper=', '-c', 'protocol.allow=never', '-c', 'core.attributesFile=/dev/null', '--no-pager', ...args], { cwd, env: gitEnv, timeout: 5000, maxBuffer });
}
async function repository(cwd, roots) {
  try {
    const repo = await realpath((await git(cwd, ['rev-parse', '--show-toplevel'])).stdout.trim());
    const output = (await git(repo, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'])).stdout.trimEnd().split('\n');
    if (output.length !== 2) throw Error('Invalid Git directory response');
    const gitdirs = await Promise.all(output.map((p) => realpath(p)));
    const allowed = (p) => roots.some((r) => inside(r, p));
    if (gitdirs.some((p) => !allowed(p))) throw Error('Git directory outside allowed roots');
    const scanned = new Set();
    let entries = 0;
    async function scanMetadata(start) {
      if (scanned.has(start)) return;
      const stack = [start];
      if (++entries > 200_000) { const error = Error('Git metadata scan exceeds 200000 entries'); error.code = 'GIT_METADATA_LIMIT'; throw error; }
      while (stack.length) {
        const current = stack.pop();
        if (scanned.has(current)) continue;
        scanned.add(current);
        const info = await lstat(current);
        if (info.isSymbolicLink()) throw Error('Git metadata contains a symbolic link');
        if (info.isFile() && info.nlink > 1) throw Error('Git metadata contains a hard-linked file');
        if (!info.isDirectory()) continue;
        const directory = await opendir(current);
        for await (const entry of directory) {
          if (++entries > 200_000) { const error = Error('Git metadata scan exceeds 200000 entries'); error.code = 'GIT_METADATA_LIMIT'; throw error; }
          stack.push(path.join(current, entry.name));
        }
      }
    }
    for (const directory of new Set(gitdirs)) await scanMetadata(directory);
    for (const directory of new Set(gitdirs)) {
      for (const name of ['alternates', 'http-alternates']) {
        const file = path.join(directory, 'objects', 'info', name);
        let info;
        try { info = await lstat(file); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        if (!info.isFile()) throw Error('Invalid Git alternates file');
        if (info.size > 0) { const error = Error(`Git ${name} file must be empty`); error.code = 'GIT_ALTERNATES_DENIED'; throw error; }
      }
    }
    return repo;
  } catch (error) { if (error.code === 'GIT_METADATA_LIMIT' || error.code === 'GIT_ALTERNATES_DENIED') throw error; throw Error('Git working tree or object directory is not allowed'); }
}
async function treeEntry(repo, file) {
  if (!inside(repo, file)) throw Error('File is outside Git repository');
  const relative = path.relative(repo, file).split(path.sep).join('/');
  if (!relative) return { type: 'tree', mode: '040000', relative };
  const output = (await git(repo, ['ls-tree', '-z', 'HEAD', '--', relative])).stdout;
  for (const entry of output.split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab < 0 || entry.slice(tab + 1) !== relative) continue;
    const [mode, type] = entry.slice(0, tab).split(' ');
    return { mode, type, relative };
  }
  throw Error('Path is absent from HEAD');
}
const sensitiveContent = (content) => content.includes('\0') || /sk-ant-|sk-proj-|sk-svcacct-|(?<![A-Za-z0-9])sk-|AKIA|ASIA|[sr]k_live_|AIza|glpat-|npm_[A-Za-z0-9]{36}|xox[abeoprs]-|xapp-|(?<![A-Za-z0-9])gh[pousr]_|(?<![A-Za-z0-9])hf_|github_pat_|PuTTY-User-Key-File|-----BEGIN [^\r\n]*PRIVATE KEY/.test(content);

async function permittedRoots(home, configured) {
  const roots = configured === undefined ? [path.join(home, 'projetos'), '/mnt/hd-dev/worktrees'] : configured;
  if (!Array.isArray(roots) || roots.length === 0 || roots.some((p) => typeof p !== 'string' || !(path.isAbsolute(p) || p.startsWith('~/')))) throw Error('anthropic-sdk allowedRoots must be a nonempty array of absolute paths or ~/ paths');
  const canonicalHome = await realpath(home);
  return Promise.all(roots.map(async (p) => {
    const expanded = p.startsWith('~/') ? path.join(home, p.slice(2)) : p;
    let resolved;
    try { resolved = await realpath(expanded); } catch { throw Error(`anthropic-sdk allowed root does not exist or cannot be resolved: ${expanded}`); }
    if (inside(resolved, canonicalHome) || resolved === path.parse(resolved).root) throw Error('anthropic-sdk allowed root cannot be HOME, its ancestor, or filesystem root');
    const { stat } = await import('node:fs/promises');
    if (!(await stat(resolved)).isDirectory()) throw Error('anthropic-sdk allowed root must be a directory');
    return resolved;
  }));
}

async function toolCall(root, name, input, roots) {
  if (!input || typeof input.path !== 'string' || input.path.includes('\0')) throw Error('Invalid path');
  const requested = path.resolve(root, input.path);
  if (!inside(root, requested) || secret(root, requested)) throw Error('Access denied');
  const resolved = await realpath(requested);
  if (!inside(root, resolved) || secret(root, resolved)) throw Error('Access denied');
  const handle = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const procFd = `/proc/self/fd/${handle.fd}`;
    const actual = existsSync('/proc/self/fd') ? await realpath(procFd) : await realpath(resolved);
    if (!inside(root, actual) || secret(root, actual)) throw Error('Access denied');
    const st = await handle.stat();
    const outerRepo = await repository(root, roots);
    const fileRepo = await repository(st.isDirectory() ? actual : path.dirname(actual), roots);
    const repos = new Set([outerRepo, fileRepo]);
    for (const repo of repos) {
      const entry = await treeEntry(repo, actual);
      if (name === 'list_files' ? entry.type !== 'tree' : (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode))) throw Error('Path is not a regular HEAD entry');
    }
    const relative = path.relative(fileRepo, actual).split(path.sep).join('/');
    if (name === 'list_files') {
      if (!st.isDirectory()) throw Error('Not a directory');
      const tree = relative ? `HEAD:${relative}` : 'HEAD';
      const output = (await git(fileRepo, ['ls-tree', '-z', tree])).stdout;
      return output.split('\0').filter(Boolean).map((line) => {
        const tab = line.indexOf('\t'); if (tab < 0) return null;
        const [mode, type] = line.slice(0, tab).split(' ');
        const child = line.slice(tab + 1);
        if ((type !== 'tree' && (type !== 'blob' || !['100644', '100755'].includes(mode))) || secret(root, path.join(actual, child))) return null;
        return child;
      }).filter(Boolean).sort().join('\n').slice(0, LIMIT);
    }
    if (!st.isFile() || st.nlink > 1) throw Error('Not a regular file or has multiple hard links');
    if (name !== 'read_file' && name !== 'grep') throw Error('Unknown tool');
    // Read the committed blob, never the worktree or index. Limit both Git output and text.
    const content = (await git(fileRepo, ['show', '--no-textconv', `HEAD:${relative}`], LIMIT + 1)).stdout;
    if (Buffer.byteLength(content, 'utf8') > LIMIT || sensitiveContent(content)) throw Error('Content denied');
    if (name === 'read_file') return content;
    if (typeof input.pattern !== 'string' || input.pattern.length > 1024 || input.pattern.includes('\0') || input.pattern.includes('\n')) throw Error('Invalid pattern');
    try {
      const output = (await git(fileRepo, ['grep', '--no-textconv', '-F', '-n', '-e', input.pattern, 'HEAD', '--', relative], LIMIT * 2)).stdout;
      const prefix = `HEAD:${relative}:`;
      return output.split('\n').filter(Boolean).map((line) => line.startsWith(prefix) ? line.slice(prefix.length) : '').filter(Boolean).join('\n').slice(0, LIMIT);
    } catch (e) { if (e.code === 1) return ''; throw e; }
  } finally { await handle.close(); }
}

const MAX_TOKENS = 64_000;
const effortTokens = { low: 8192, medium: 16384, high: 32000, xhigh: MAX_TOKENS, max: MAX_TOKENS };

export function runAnthropic(options) {
  return runAnthropicImpl(options);
}

// Dependency injection is confined to the test entry point, not callModel's options.
export function runAnthropicForTest({ client, ...options }) {
  return runAnthropicImpl(options, client);
}

async function runAnthropicImpl({ model, prompt, cwd, effort, timeoutMs, idleMs = 0, onEvent, apiKey, baseURL, allowedRoots, maxTokens, budgetTokens, maxTurns = 40 }, injectedClient) {
  const start = Date.now();
  const redact = (s) => String(s ?? '').split(apiKey).join('[REDACTED]');
  const event = (e) => { resetIdle(); try { onEvent?.({ ...e, text: redact(e.text) }); } catch {} };
  let inputTokens = 0, outputTokens = 0, toolBytes = 0;
  const usage = () => ({ input_tokens: inputTokens, output_tokens: outputTokens });
  const weightedTokens = () => inputTokens + 5 * outputTokens;
  // Only numeric counters enter usage events; never forward the API's content or metadata.
  const count = (n) => Number.isSafeInteger(n) && n >= 0 ? n : 0;
  function recordUsage(reported, turn, attempt, estimated = false) {
    const delta = { input_tokens: count(reported?.input_tokens), output_tokens: count(reported?.output_tokens) };
    inputTokens += delta.input_tokens;
    outputTokens += delta.output_tokens;
    event({ kind: 'usage', turn, attempt, usage: delta, cumulative: usage(), weighted_tokens: weightedTokens(), ...(estimated ? { estimated: true } : {}),
      text: `turn ${turn} attempt ${attempt}: ${delta.input_tokens} input tokens, ${delta.output_tokens} output tokens (cumulative ${inputTokens} input, ${outputTokens} output; weighted ${weightedTokens()})${estimated ? ' [estimated debit]' : ''}` });
  }
  const controller = new AbortController();
  let idleTimer, idleExpired = false;
  const resetIdle = () => {
    clearTimeout(idleTimer);
    if (Number.isFinite(idleMs) && idleMs > 0) idleTimer = setTimeout(() => { idleExpired = true; controller.abort(); }, idleMs);
  };
  resetIdle();
  const deadlineMs = timeoutMs ?? 30 * 60 * 1000;
  const timer = Number.isFinite(deadlineMs) && deadlineMs > 0 ? setTimeout(() => controller.abort(), deadlineMs) : null;
  try {
    const root = await realpath(cwd || process.cwd());
    const home = await realpath(os.homedir());
    if (inside(root, home)) throw Error('Refusing --cwd: it is HOME or an ancestor of HOME; choose a narrower directory');
    const roots = await permittedRoots(os.homedir(), allowedRoots);
    if (!roots.some((allowed) => inside(allowed, root))) throw Error('Refusing --cwd: directory is outside anthropic-sdk allowed roots');
    const initialMaxTokens = maxTokens === undefined ? (Object.hasOwn(effortTokens, effort) ? effortTokens[effort] : 8192) : maxTokens;
    if (!Number.isInteger(initialMaxTokens) || initialMaxTokens < 1 || initialMaxTokens > MAX_TOKENS) throw Error('anthropic-sdk maxTokens must be an integer between 1 and 64000');
    if (budgetTokens !== undefined && (!Number.isSafeInteger(budgetTokens) || budgetTokens <= 0)) throw Error('--budget-tokens must be a positive safe integer');
    const budgeted = budgetTokens !== undefined;
    const streamIdleTimeout = Number.isFinite(idleMs) && idleMs > 0 ? idleMs : null;
    const client = injectedClient ?? new Anthropic({ apiKey, timeout: streamIdleTimeout ?? 600_000, maxRetries: budgeted ? 0 : 2, baseURL: baseURL ?? 'https://api.anthropic.com' });
    function divergence(actual, admitted, turn, attempt) {
      const text = `estimativa_divergente: input tokens ${actual} > entrada_adm ${admitted}`;
      event({ kind: 'estimativa_divergente', turn, attempt, input_tokens: actual, entrada_adm: admitted, text });
      throw Error(text);
    }
    async function request(limit, turn, attempt, canRetryNetwork, previousAdmittedLimit) {
      if (controller.signal.aborted) throw Error('Timed out');
      const context = { model, messages, tools, ...(effort ? { output_config: { effort } } : {}) };
      const options = { signal: controller.signal };
      let entradaAdm;
      if (budgeted) {
        // No count request is needed when even the minimum reservation cannot fit.
        if (Math.min(limit, Math.floor((budgetTokens - weightedTokens() - 2048) / 5)) < 1024) throw Error(`orcamento_insuficiente: --budget-tokens ${budgetTokens}; peso ${weightedTokens()}; saldo insuficiente para entrada_adm mínima e 1024 output tokens`);
        const estimate = await client.messages.countTokens(context, options);
        if (controller.signal.aborted) throw Error('Timed out');
        resetIdle();
        if (!Number.isSafeInteger(estimate?.input_tokens) || estimate.input_tokens < 0) throw Error('Invalid countTokens input_tokens');
        entradaAdm = Math.ceil(estimate.input_tokens * 1.05) + 2048;
        limit = Math.min(limit, Math.floor((budgetTokens - weightedTokens() - entradaAdm) / 5));
        if (limit < 1024) throw Error(`orcamento_insuficiente: --budget-tokens ${budgetTokens}; peso ${weightedTokens()}; entrada_adm ${entradaAdm}; max_tokens ${limit} < 1024`);
        if (previousAdmittedLimit !== undefined && limit <= previousAdmittedLimit) throw Error(`orcamento_insuficiente: --budget-tokens ${budgetTokens}; peso ${weightedTokens()}; teto da retentativa ${limit} <= teto anterior ${previousAdmittedLimit}`);
      }
      const params = { ...context, max_tokens: limit };
      let response, reported;
      try {
        // Always stream, including budget-reduced requests. The SDK's body
        // watchdog sees raw bytes (including pings that streamEvent filters out).
        // Once connected it replaces our pre-header idle timer; no implicit 300s
        // SDK limit when --idle-timeout is off. The total deadline stays armed.
        const stream = client.messages.stream(params, { ...options, streamIdleTimeout });
        stream.on('connect', () => clearTimeout(idleTimer));
        // Snapshots include thinking deltas and cumulative usage, not usage deltas.
        stream.on('streamEvent', (_event, snapshot) => {
          if (snapshot?.usage) reported = snapshot.usage;
        });
        response = await stream.finalMessage();
        reported = response.usage ?? reported;
      } catch (error) {
        if (error instanceof Anthropic.APIConnectionTimeoutError && error.message.includes('(streamIdleTimeout)')) {
          idleExpired = true;
          controller.abort();
        }
        // A sent request without a final response may already have spent its full
        // admission. Charge that reservation once, not a partial stream snapshot.
        const uncertain = error.status == null;
        if (budgeted && (uncertain || reported)) {
          const actualInput = count(reported?.input_tokens);
          recordUsage({ input_tokens: Math.max(entradaAdm, actualInput), output_tokens: Math.max(limit, count(reported?.output_tokens)) }, turn, attempt, true);
          if (actualInput > entradaAdm) divergence(actualInput, entradaAdm, turn, attempt);
          if (weightedTokens() > budgetTokens) throw Error(`Token budget exceeded (--budget-tokens ${budgetTokens}; weighted usage ${weightedTokens()})`);
          if (inputTokens > 1_000_000) throw Error('Input token limit exceeded (1,000,000)');
          if (uncertain && canRetryNetwork && !controller.signal.aborted) return { retry: true };
        } else if (reported) recordUsage(reported, turn, attempt);
        throw error;
      } finally { resetIdle(); }
      if (budgeted && (!Number.isSafeInteger(reported?.input_tokens) || reported.input_tokens < 0 || !Number.isSafeInteger(reported?.output_tokens) || reported.output_tokens < 0)) {
        recordUsage({ input_tokens: Math.max(entradaAdm, count(reported?.input_tokens)), output_tokens: Math.max(limit, count(reported?.output_tokens)) }, turn, attempt, true);
        throw Error('Invalid response usage for --budget-tokens');
      }
      recordUsage(reported, turn, attempt);
      if (budgeted && count(reported?.input_tokens) > entradaAdm) divergence(reported.input_tokens, entradaAdm, turn, attempt);
      return { response, admittedLimit: limit };
    }
    const messages = [{ role: 'user', content: prompt }];
    for (let turn = 0; turn < maxTurns; turn++) {
      let response, calls, text;
      let limit = initialMaxTokens;
      let previousAdmittedLimit;
      let networkRetried = false, maxTokensRetried = false;
      for (let attempt = 0; ; attempt++) {
        const result = await request(limit, turn + 1, attempt + 1, !networkRetried, previousAdmittedLimit);
        if (result.retry) { networkRetried = true; continue; }
        response = result.response;
        if (controller.signal.aborted) throw Error('Timed out');
        resetIdle();
        if (budgetTokens !== undefined && weightedTokens() > budgetTokens) throw Error(`Token budget exceeded (--budget-tokens ${budgetTokens}; weighted usage ${weightedTokens()} = ${inputTokens} input + 5 × ${outputTokens} output)`);
        if (inputTokens > 1_000_000) throw Error('Input token limit exceeded (1,000,000)');
        if (response.stop_reason === 'refusal') throw Error('The API refused the request (stop_reason: refusal)');
        calls = response.content.filter((b) => b.type === 'tool_use');
        text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
        if (response.stop_reason !== 'max_tokens' || (text && !calls.length)) break;
        // Discard the truncated response entirely: retry the same turn without
        // appending incomplete thinking or executing possibly incomplete tool input.
        if (maxTokensRetried) throw Error(calls.length ? `max_tokens esgotado durante tool_use (teto ${result.admittedLimit})` : `max_tokens esgotado no pensamento (teto ${result.admittedLimit})`);
        maxTokensRetried = true;
        previousAdmittedLimit = result.admittedLimit;
        limit = Math.min(limit * 2, MAX_TOKENS);
      }
      if (response.stop_reason === 'pause_turn') {
        messages.push({ role: 'assistant', content: response.content });
        continue;
      }
      if (response.stop_reason !== 'tool_use' || !calls.length) {
        if (!text && calls.length) throw Error('The API returned tool_use blocks without stop_reason tool_use; tools were not executed');
        if (!text) throw Error('The API returned no answer');
        return { ok: true, ms: Date.now() - start, text: redact(text), stop_reason: response.stop_reason, usage: usage(), streamed: true };
      }
      messages.push({ role: 'assistant', content: response.content });
      const results = [];
      for (const call of calls) {
        if (controller.signal.aborted) throw Error('Timed out');
        event({ kind: 'run', text: `tool: ${call.name}` });
        let result;
        try { result = { type: 'tool_result', tool_use_id: call.id, content: redact(await toolCall(root, call.name, call.input, roots)) }; }
        catch (error) { result = { type: 'tool_result', tool_use_id: call.id, content: ['GIT_METADATA_LIMIT', 'GIT_ALTERNATES_DENIED'].includes(error.code) ? error.message : 'Access denied or tool failed', is_error: true }; }
        toolBytes += Buffer.byteLength(result.content, 'utf8');
        if (toolBytes > 512 * 1024) throw Error('Tool output limit exceeded (512 KiB per run)');
        results.push(result);
      }
      messages.push({ role: 'user', content: results });
    }
    throw Error(`Tool turn limit reached (${maxTurns})`);
  } catch (error) {
    return { ok: false, ms: Date.now() - start, text: '', error: idleExpired ? `idle timeout after ${idleMs}ms` : controller.signal.aborted ? `timed out after ${deadlineMs}ms (${timeoutMs == null ? 'default deadline' : 'explicit --timeout'})` : redact(`${effort ? `effort ${effort}: ` : ''}${error.message}`), usage: usage(), streamed: true };
  } finally { if (timer) clearTimeout(timer); clearTimeout(idleTimer); }
}
