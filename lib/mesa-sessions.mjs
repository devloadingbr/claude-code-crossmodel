import { execFile as execFileCallback } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { isSession } from './mesa.mjs';

const execFile = promisify(execFileCallback);
const options = { timeout: 20000, maxBuffer: 512_000, windowsHide: true };
const bridgeId = (v) => typeof v === 'string' && /^session_[A-Za-z0-9]+$/.test(v);

export function ancestors(pid, read = readFileSync) {
  const result = new Set();
  for (let i = 0; i < 64 && Number.isSafeInteger(pid) && pid > 1 && !result.has(pid); i++) {
    result.add(pid);
    try { pid = Number(String(read(`/proc/${pid}/status`, 'utf8')).match(/^PPid:\s+(\d+)$/m)?.[1]); }
    catch { break; }
  }
  return result;
}

export function sessionTools({ env = process.env, home = homedir(), ppid = process.ppid,
  read = readFileSync, run = execFile } = {}) {
  async function claudeSessions() {
    let list;
    try {
      const result = await run('claude', ['agents', '--json'], options);
      list = JSON.parse(result.stdout);
    } catch { throw new Error('Could not discover active Claude sessions'); }
    if (!Array.isArray(list)) throw new Error('Claude session discovery returned invalid data');
    return list.filter((s) => isSession(s.sessionId) && Number.isSafeInteger(s.pid) && s.pid > 1 &&
      s.kind === 'interactive');
  }
  async function claudeBy(selector) {
    const list = await claudeSessions();
    const matches = list.filter((s) => s.sessionId === selector || s.name === selector);
    if (matches.length !== 1) throw new Error(matches.length ? 'Ambiguous Claude session; use its exact UUID' : 'Claude session is not active');
    return matches[0];
  }
  async function identity() {
    // Codex supplies the thread ID to the command environment. Never guess from
    // the last transcript or accept an arbitrary impersonation flag.
    if (env.CODEX_THREAD_ID || env.CODEX_SESSION_ID) {
      if (!isSession(env.CODEX_THREAD_ID) || (env.CODEX_SESSION_ID && env.CODEX_SESSION_ID !== env.CODEX_THREAD_ID))
        throw new Error('Codex session identity is missing or inconsistent');
      return { provider: 'codex', session: env.CODEX_THREAD_ID.toLowerCase() };
    }
    const parents = ancestors(ppid, read);
    const matches = (await claudeSessions()).filter((s) => parents.has(s.pid));
    if (matches.length !== 1) throw new Error('Cannot attribute this command to one active session');
    return { provider: 'claude', session: matches[0].sessionId };
  }
  async function resolve(provider, selector) {
    if (provider === 'codex') {
      if (!isSession(selector)) throw new Error('Codex destination requires the exact thread UUID');
      return selector.toLowerCase();
    }
    if (provider === 'claude') return (await claudeBy(selector)).sessionId;
    throw new Error('Unknown provider; choose claude or codex');
  }
  async function notify(provider, session, message) {
    if (!isSession(session)) throw new Error('Notification requires an exact session UUID');
    if (provider === 'codex') {
      // A queued follow-up, never a newly launched agent. Resume is explicit:
      // this function is invoked only by --notify or the notify command.
      await run('codex', ['queue', '--thread', session, '--message', message, '--resume'], options);
      return 'queued';
    }
    if (provider !== 'claude') throw new Error('Unknown notification provider');
    const s = await claudeBy(session);
    // Local session metadata supplies the existing bridge identifier. Never
    // pass an arbitrary selector/description to --cloud (it could create work).
    let meta;
    try { meta = JSON.parse(read(path.join(home, '.claude', 'sessions', `${s.pid}.json`), 'utf8')); }
    catch { throw new Error('Claude session bridge is unavailable'); }
    if (meta.pid !== s.pid || meta.sessionId !== session || meta.kind !== 'interactive' ||
        meta.cwd !== s.cwd || !bridgeId(meta.bridgeSessionId))
      throw new Error('Claude session bridge is not verified');
    const result = await run('claude', ['-p', message, '--cloud', meta.bridgeSessionId, '--output-format', 'json'], options);
    if (JSON.parse(result.stdout)?.ok !== true) throw new Error('Claude did not acknowledge the bell');
    return 'queued';
  }
  return { claudeSessions, identity, resolve, notify };
}
