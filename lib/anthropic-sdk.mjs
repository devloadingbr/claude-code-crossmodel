// Read-only Messages API adapter. Tool output is bounded and confined to the real cwd.
import Anthropic from '@anthropic-ai/sdk';
import { open, realpath, lstat, opendir } from 'node:fs/promises';
import { constants, existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const SECRET_DIRS = ['.ssh', '.aws', '.gnupg', '.config', '.gemini', '.kube', '.docker'];
const LIMIT = 64 * 1024;
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const COST_EQUIVALENT_TOKEN_LIMIT_UNITS = 20 * 5_000_000;
// Full-content inspection is bounded independently of the per-call output limit.
// An uninspectable blob is denied in its entirety, never returned in slices.
const READ_SCAN_LIMIT = 1024 * 1024;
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
const cacheControl = { type: 'ephemeral', ttl: '5m' };
const system = [{ type: 'text', text: 'You are a read-only assistant. Use the provided tools to inspect the working directory when needed.', cache_control: cacheControl }];
const tools = [
  { name: 'read_file', description: 'Read a committed UTF-8 file within the working directory. Use offset (zero-based line index) and limit (maximum number of lines). At most 64 KiB including any continuation notice; follow next_offset to continue.', input_schema: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1 } }, required: ['path'] } },
  { name: 'grep', description: 'Find lines containing a literal string in one file within the working directory.', input_schema: { type: 'object', properties: { path: { type: 'string' }, pattern: { type: 'string' } }, required: ['path', 'pattern'] } },
  { name: 'list_files', description: 'List immediate entries in a directory within the working directory.', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }, cache_control: cacheControl },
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
// Match key-shaped tokens, not bare prefixes. The PEM and PuTTY markers are
// spelled with character classes ([ ], [-]); they match the same text as the
// literal markers. The literal form would make this file match its own guard,
// and the test that reads this file would refuse it. Keep this spelling.
const sensitiveContent = (content) => content.includes('\0') || /sk-ant-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{20,}|sk-svcacct-[A-Za-z0-9_-]{20,}|(?<![A-Za-z0-9])sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|[sr]k_live_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36}|xox[abeoprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{36}|(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,}|PuTTY[-]User-Key-File|-----BEGIN[ ][^\r\n]*PRIVATE KEY/.test(content);

function sizeError(message) {
  const error = Error(message);
  error.code = 'FILE_SIZE_LIMIT';
  return error;
}

function readPage(content, input) {
  // Always inspect the complete committed blob before selecting any lines.
  if (sensitiveContent(content)) throw Error('Content denied');
  if (Buffer.byteLength(content, 'utf8') > READ_SCAN_LIMIT) throw sizeError('File exceeds the 1 MiB full-content inspection limit; no range can be read');
  const offset = input.offset === undefined ? 0 : input.offset;
  const limit = input.limit === undefined ? Number.MAX_SAFE_INTEGER : input.limit;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) throw Error('Invalid line offset or limit');
  // Preserve original line endings and an unterminated final line, without
  // inventing an empty line after a trailing newline.
  const lines = content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  if (offset >= lines.length) return '';
  const end = offset + Math.min(limit, lines.length - offset);
  const continuation = (next) => `\n[read_file: more lines; next_offset=${next}]`;
  let bytes = 0, accepted = offset;
  for (let i = offset; i < end; i++) {
    bytes += Buffer.byteLength(lines[i], 'utf8');
    if (bytes > LIMIT) break;
    const noticeBytes = i + 1 < lines.length ? Buffer.byteLength(continuation(i + 1), 'utf8') : 0;
    if (bytes + noticeBytes <= LIMIT) accepted = i + 1;
  }
  if (accepted === offset) throw sizeError(`Line at offset ${offset} cannot fit within 64 KiB including the continuation notice`);
  return lines.slice(offset, accepted).join('') + (accepted < lines.length ? continuation(accepted) : '');
}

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
    // Read the committed blob, never the worktree or index. For paged reads,
    // allow bounded full-blob inspection, not access to uninspected ranges.
    const scanLimit = name === 'read_file' ? READ_SCAN_LIMIT : LIMIT;
    let content;
    try { content = (await git(fileRepo, ['show', '--no-textconv', `HEAD:${relative}`], scanLimit + 1)).stdout; }
    catch (error) {
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw sizeError(name === 'read_file' ? 'File exceeds the 1 MiB full-content inspection limit; no range can be read' : 'File exceeds the 64 KiB grep inspection limit');
      throw error;
    }
    if (name === 'read_file') return readPage(content, input);
    if (sensitiveContent(content)) throw Error('Content denied');
    if (Buffer.byteLength(content, 'utf8') > LIMIT) throw sizeError('File exceeds the 64 KiB grep inspection limit');
    if (typeof input.pattern !== 'string' || input.pattern.length > 1024 || input.pattern.includes('\0') || input.pattern.includes('\n')) throw Error('Invalid pattern');
    try {
      const output = (await git(fileRepo, ['grep', '--no-textconv', '-F', '-n', '-e', input.pattern, 'HEAD', '--', relative], LIMIT * 2)).stdout;
      const prefix = `HEAD:${relative}:`;
      return output.split('\n').filter(Boolean).map((line) => line.startsWith(prefix) ? line.slice(prefix.length) : '').filter(Boolean).join('\n').slice(0, LIMIT);
    } catch (e) { if (e.code === 1) return ''; throw e; }
  } finally { await handle.close(); }
}

export function runAnthropic(options) {
  return runAnthropicImpl(options);
}

// Dependency injection is confined to the test entry point, not callModel's options.
export function runAnthropicForTest({ client, ...options }) {
  return runAnthropicImpl(options, client);
}

async function runAnthropicImpl({ model, prompt, cwd, effort, timeoutMs, idleMs = DEFAULT_IDLE_TIMEOUT_MS, onEvent, apiKey, baseURL, allowedRoots, maxTokens, budgetTokens }, injectedClient) {
  const start = Date.now();
  const redact = (s) => String(s ?? '').split(apiKey).join('[REDACTED]');
  const event = (e) => { resetIdle(); try { onEvent?.({ ...e, text: redact(e.text) }); } catch {} };
  let inputTokens = 0, cacheCreationTokens = 0, cacheReadTokens = 0, outputTokens = 0, toolBytes = 0;
  let hasEstimatedUsage = false;
  const usage = () => ({ input_tokens: inputTokens, cache_creation_input_tokens: cacheCreationTokens, cache_read_input_tokens: cacheReadTokens, output_tokens: outputTokens });
  const finalUsage = () => ({ ...usage(), ...(hasEstimatedUsage ? { estimated: true } : {}) });
  // Integer twentieths avoid rounding at the cost limit (1.25 = 25/20, 0.1 = 2/20).
  const weightedUnits = () => 20 * inputTokens + 25 * cacheCreationTokens + 2 * cacheReadTokens + 100 * outputTokens;
  const weightedTokens = () => weightedUnits() / 20;
  const checkLimit = () => {
    if (weightedUnits() > COST_EQUIVALENT_TOKEN_LIMIT_UNITS) throw Error('Input token limit exceeded (5,000,000 cost-equivalent tokens)');
  };
  // Only numeric counters enter usage events; never forward the API's content or metadata.
  const count = (n) => Number.isSafeInteger(n) && n >= 0 ? n : 0;
  const normalized = (reported) => ({
    input_tokens: count(reported?.input_tokens),
    cache_creation_input_tokens: count(reported?.cache_creation_input_tokens),
    cache_read_input_tokens: count(reported?.cache_read_input_tokens),
    output_tokens: count(reported?.output_tokens),
  });
  const rawInput = (u) => u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens;
  function recordUsage(reported, turn, attempt, estimated = false) {
    const delta = normalized(reported);
    if (estimated) hasEstimatedUsage = true;
    inputTokens += delta.input_tokens;
    cacheCreationTokens += delta.cache_creation_input_tokens;
    cacheReadTokens += delta.cache_read_input_tokens;
    outputTokens += delta.output_tokens;
    event({ kind: 'usage', turn, attempt, usage: delta, cumulative: usage(), weighted_tokens: weightedTokens(), ...(estimated ? { estimated: true } : {}),
      text: `turn ${turn} attempt ${attempt}: ${delta.input_tokens} input tokens, ${delta.cache_creation_input_tokens} cache creation tokens, ${delta.cache_read_input_tokens} cache read tokens, ${delta.output_tokens} output tokens; weighted ${weightedTokens()}${estimated ? ' [estimated debit]' : ''}` });
  }
  const controller = new AbortController();
  let idleTimer, idleExpired = false;
  const resetIdle = () => {
    clearTimeout(idleTimer);
    if (!controller.signal.aborted && Number.isFinite(idleMs) && idleMs > 0) idleTimer = setTimeout(() => {
      if (!controller.signal.aborted) { idleExpired = true; controller.abort(); }
    }, idleMs);
  };
  resetIdle();
  const deadlineMs = timeoutMs ?? 60 * 60 * 1000;
  const deadlineValid = Number.isFinite(deadlineMs) && deadlineMs > 0;
  const timer = deadlineValid ? setTimeout(() => controller.abort(), deadlineMs) : null;
  try {
    if (!deadlineValid) throw Error('timeoutMs must be a positive finite number of milliseconds');
    const root = await realpath(cwd || process.cwd());
    const home = await realpath(os.homedir());
    if (inside(root, home)) throw Error('Refusing --cwd: it is HOME or an ancestor of HOME; choose a narrower directory');
    const roots = await permittedRoots(os.homedir(), allowedRoots);
    if (!roots.some((allowed) => inside(allowed, root))) throw Error('Refusing --cwd: directory is outside anthropic-sdk allowed roots');
    if (budgetTokens !== undefined && (!Number.isSafeInteger(budgetTokens) || budgetTokens <= 0)) throw Error('--budget-tokens must be a positive safe integer');
    const budgeted = budgetTokens !== undefined;
    const streamIdleTimeout = Number.isFinite(idleMs) && idleMs > 0 ? idleMs : null;
    const client = injectedClient ?? new Anthropic({ apiKey, timeout: streamIdleTimeout ?? 600_000, maxRetries: budgeted ? 0 : 2, baseURL: baseURL ?? 'https://api.anthropic.com' });
    let modelMax;
    try {
      const info = await client.models.retrieve(model, {}, { signal: controller.signal });
      if (!Number.isSafeInteger(info?.max_tokens) || info.max_tokens < 1) throw Error('missing or invalid model max_tokens');
      modelMax = info.max_tokens;
    } catch (error) {
      modelMax = 128000;
      event({ kind: 'warning', text: `anthropic-sdk: using fallback max_tokens ${modelMax}: ${error?.message ?? error}` });
    }
    resetIdle();
    if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > modelMax)) throw Error(`anthropic-sdk maxTokens must be an integer between 1 and ${modelMax}`);
    const initialMaxTokens = maxTokens ?? modelMax;
    function divergence(actual, admitted, turn, attempt) {
      const text = `estimativa_divergente: input tokens ${actual} > entrada_adm ${admitted}`;
      event({ kind: 'estimativa_divergente', turn, attempt, input_tokens: actual, entrada_adm: admitted, text });
      throw Error(text);
    }
    async function request(limit, turn, attempt, canRetryNetwork, previousAdmittedLimit) {
      if (controller.signal.aborted) throw Error('Timed out');
      // Two explicit breakpoints (system and last tool), plus the API's
      // automatic breakpoint on the last cacheable message block. It moves with
      // the history, never modifies signed thinking, and uses at most 3 of 4 slots.
      const context = { model, messages, tools, system, cache_control: cacheControl, ...(effort ? { output_config: { effort } } : {}) };
      const options = { signal: controller.signal };
      const outputAllowance = (rawAdmission) => Math.floor((20 * budgetTokens - weightedUnits() - 25 * rawAdmission) / 100);
      let entradaAdm;
      if (budgeted) {
        // No count request is needed when even the minimum reservation cannot fit.
        if (Math.min(limit, outputAllowance(2048)) < 1024) throw Error(`orcamento_insuficiente: --budget-tokens ${budgetTokens}; peso ${weightedTokens()}; saldo insuficiente para entrada_adm mínima e 1024 output tokens`);
        const estimate = await client.messages.countTokens(context, options);
        if (controller.signal.aborted) throw Error('Timed out');
        resetIdle();
        if (!Number.isSafeInteger(estimate?.input_tokens) || estimate.input_tokens < 0) throw Error('Invalid countTokens input_tokens');
        entradaAdm = Math.ceil(estimate.input_tokens * 1.05) + 2048;
        // The entire raw admission may be written to the 5-minute cache.
        limit = Math.min(limit, outputAllowance(entradaAdm));
        if (limit < 1024) throw Error(`orcamento_insuficiente: --budget-tokens ${budgetTokens}; peso ${weightedTokens()}; entrada_adm ${entradaAdm}; max_tokens ${limit} < 1024`);
        if (previousAdmittedLimit !== undefined && limit <= previousAdmittedLimit) throw Error(`orcamento_insuficiente: --budget-tokens ${budgetTokens}; peso ${weightedTokens()}; teto da retentativa ${limit} <= teto anterior ${previousAdmittedLimit}`);
      }
      const params = { ...context, max_tokens: limit };
      let response, reported;
      try {
        // Always stream, including budget-reduced requests. The SDK's body
        // watchdog sees raw bytes (including pings that streamEvent filters out).
        // Once the real SDK connects, its raw-byte watchdog replaces our
        // pre-header timer. A client exposing only parsed events must instead
        // renew our timer on each event. No implicit 300s SDK limit when
        // --idle-timeout is off. The total deadline stays armed.
        const stream = client.messages.stream(params, { ...options, streamIdleTimeout });
        const sdkWatchesRawBytes = client instanceof Anthropic;
        stream.on('connect', () => {
          if (sdkWatchesRawBytes) clearTimeout(idleTimer);
          else resetIdle();
        });
        // Snapshots include thinking deltas and cumulative usage, not usage deltas.
        stream.on('streamEvent', (_event, snapshot) => {
          if (!sdkWatchesRawBytes) resetIdle();
          if (snapshot?.usage) reported = snapshot.usage;
        });
        response = await stream.finalMessage();
        reported = response.usage ?? reported;
      } catch (error) {
        if (!controller.signal.aborted && error instanceof Anthropic.APIConnectionTimeoutError && error.message.includes('(streamIdleTimeout)')) {
          idleExpired = true;
          controller.abort();
        }
        // A sent request without a final response may already have spent its full
        // admission. Charge that reservation once, not a partial stream snapshot.
        const uncertain = error.status == null;
        if (budgeted && (uncertain || reported)) {
          const actualInput = rawInput(normalized(reported));
          // A failed request can have spent the full reservation at write price.
          recordUsage({ cache_creation_input_tokens: Math.max(entradaAdm, actualInput), output_tokens: Math.max(limit, count(reported?.output_tokens)) }, turn, attempt, true);
          if (actualInput > entradaAdm) divergence(actualInput, entradaAdm, turn, attempt);
          if (weightedTokens() > budgetTokens) throw Error(`Token budget exceeded (--budget-tokens ${budgetTokens}; weighted usage ${weightedTokens()})`);
          checkLimit();
          if (uncertain && canRetryNetwork && !controller.signal.aborted) return { retry: true };
        } else if (reported) recordUsage(reported, turn, attempt);
        throw error;
      } finally { resetIdle(); }
      if (budgeted && (!Number.isSafeInteger(reported?.input_tokens) || reported.input_tokens < 0 || !Number.isSafeInteger(reported?.output_tokens) || reported.output_tokens < 0 ||
        ['cache_creation_input_tokens', 'cache_read_input_tokens'].some((key) => reported?.[key] != null && count(reported[key]) !== reported[key]))) {
        recordUsage({ cache_creation_input_tokens: Math.max(entradaAdm, rawInput(normalized(reported))), output_tokens: Math.max(limit, count(reported?.output_tokens)) }, turn, attempt, true);
        throw Error('Invalid response usage for --budget-tokens');
      }
      recordUsage(reported, turn, attempt);
      if (budgeted && rawInput(normalized(reported)) > entradaAdm) divergence(rawInput(normalized(reported)), entradaAdm, turn, attempt);
      return { response, admittedLimit: limit };
    }
    const messages = [{ role: 'user', content: prompt }];
    for (let turn = 0; ; turn++) {
      if (controller.signal.aborted) throw Error('Timed out');
      resetIdle();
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
        if (budgetTokens !== undefined && weightedTokens() > budgetTokens) throw Error(`Token budget exceeded (--budget-tokens ${budgetTokens}; weighted usage ${weightedTokens()} = ${inputTokens} input + 1.25 × ${cacheCreationTokens} cache creation + 0.1 × ${cacheReadTokens} cache read + 5 × ${outputTokens} output)`);
        checkLimit();
        if (response.stop_reason === 'refusal') throw Error('The API refused the request (stop_reason: refusal)');
        calls = response.content.filter((b) => b.type === 'tool_use');
        text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
        if (response.stop_reason !== 'max_tokens' || (text && !calls.length)) break;
        // Discard the truncated response entirely: retry the same turn without
        // appending incomplete thinking or executing possibly incomplete tool input.
        if (maxTokensRetried || (!budgeted && result.admittedLimit === modelMax)) throw Error(calls.length ? `max_tokens esgotado durante tool_use (teto ${result.admittedLimit})` : `max_tokens esgotado no pensamento (teto ${result.admittedLimit})`);
        maxTokensRetried = true;
        previousAdmittedLimit = result.admittedLimit;
        limit = Math.min(limit * 2, modelMax);
      }
      if (response.stop_reason === 'pause_turn') {
        messages.push({ role: 'assistant', content: response.content });
        continue;
      }
      if (response.stop_reason !== 'tool_use' || !calls.length) {
        if (!text && calls.length) throw Error('The API returned tool_use blocks without stop_reason tool_use; tools were not executed');
        if (!text) throw Error('The API returned no answer');
        return { ok: true, ms: Date.now() - start, text: redact(text), stop_reason: response.stop_reason, usage: finalUsage(), streamed: true };
      }
      messages.push({ role: 'assistant', content: response.content });
      const results = [];
      for (const call of calls) {
        if (controller.signal.aborted) throw Error('Timed out');
        event({ kind: 'run', text: `tool: ${call.name}` });
        let result;
        try {
          const content = redact(await toolCall(root, call.name, call.input, roots));
          if (call.name === 'read_file' && Buffer.byteLength(content, 'utf8') > LIMIT) throw sizeError('Read result exceeds 64 KiB after redaction');
          result = { type: 'tool_result', tool_use_id: call.id, content };
        }
        catch (error) { result = { type: 'tool_result', tool_use_id: call.id, content: ['GIT_METADATA_LIMIT', 'GIT_ALTERNATES_DENIED', 'FILE_SIZE_LIMIT'].includes(error.code) ? error.message : 'Access denied or tool failed', is_error: true }; }
        if (controller.signal.aborted) throw Error('Timed out');
        resetIdle();
        toolBytes += Buffer.byteLength(result.content, 'utf8');
        if (toolBytes > 512 * 1024) throw Error('Tool output limit exceeded (512 KiB per run)');
        results.push(result);
      }
      messages.push({ role: 'user', content: results });
    }
  } catch (error) {
    return { ok: false, ms: Date.now() - start, text: '', error: idleExpired ? `idle timeout after ${idleMs === DEFAULT_IDLE_TIMEOUT_MS ? '10 minutes (600000ms)' : `${idleMs}ms`}: agent had no sign of work` : controller.signal.aborted ? `timed out after ${deadlineMs}ms (${timeoutMs == null ? 'default deadline' : 'explicit --timeout'})` : redact(`${effort ? `effort ${effort}: ` : ''}${error.message}`), usage: finalUsage(), streamed: true };
  } finally { if (timer) clearTimeout(timer); clearTimeout(idleTimer); }
}
