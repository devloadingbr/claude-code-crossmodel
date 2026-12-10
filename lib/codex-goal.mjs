// Codex 0.173.0 app-server protocol (stdio JSON-RPC). A goal starts its own
// turns: sending turn/start as well would race the runtime's continuation.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import path from 'node:path';

const STATUSES = new Set(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete']);
const EVENT_NAMES = {
  complete: 'codex.goal.completed', paused: 'codex.goal.paused', blocked: 'codex.goal.blocked',
  usageLimited: 'codex.goal.usage_limited', budgetLimited: 'codex.goal.budget_limited',
};
// Bound the resume/clear handshake, not the subsequent goal execution.
const PREPARATION_TIMEOUT_MS = 10_000;

export function runCodexGoal(bin, model, prompt, opts, { track, untrack, killTree }) {
  const t0 = Date.now();
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const args = ['app-server', '--listen', 'stdio://', '--enable', 'goals'];
  if (opts.effort) args.push('-c', `model_reasoning_effort=${opts.effort}`);
  if (opts.write) args.push('-c', `sandbox_workspace_write.network_access=${Boolean(opts.network)}`);

  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    // The CLI exits explicitly on failure and signals. Do not let it exit before
    // Node has reaped its detached app-server (otherwise the PID can survive as
    // an orphan/zombie even after a successful SIGKILL).
    const reaped = new Promise((resolve) => {
      child.once('exit', resolve);
      child.once('error', resolve);
    });
    if (child.pid) track(child.pid, reaped);
    const lines = createInterface({ input: child.stdout });
    let threadId, goal, confirmed = false, resumeActive = false;
    let ended = false, stderr = '', hardTimer, idleTimer, nextId = 0;
    let finalPending = false, finalReported = false, turnError = null, opening = false, replaying = false;
    let preparation, preparationTimer, previousCompletedGoal;
    let usage;
    const requests = new Map(), turns = new Set(), answer = [], early = [];
    const emit = (event) => {
      try { opts.onEvent?.(event); } catch { /* reporting must not kill the run */ }
    };
    const evidence = (name, source, extra = {}) => emit({
      kind: 'goal', text: JSON.stringify({
        event: name, threadId: threadId ?? null, source, status: goal?.status ?? 'unknown',
        tokenBudget: goal?.tokenBudget ?? null, tokensUsed: goal?.tokensUsed ?? null, ...extra,
      }),
    });
    const finish = (error, timedOut) => {
      if (ended) return;
      ended = true;
      clearTimeout(hardTimer);
      clearTimeout(idleTimer);
      clearTimeout(preparationTimer);
      if (error && goal && !finalReported) {
        evidence('codex.goal.state', 'last-confirmed', { final: false });
      }
      if (child.pid) killTree(child.pid);
      lines.close();
      child.stdin.destroy();
      reaped.then(() => {
        if (child.pid) untrack(child.pid);
        resolve({
          ok: !error, error: error ?? null, ms: Date.now() - t0,
          text: answer.join('\n\n').trim(), stderr, usage,
          streamed: Boolean(opts.onEvent), started: Boolean(child.pid),
          ...(timedOut ? { timedOut } : {}),
        });
      });
    };
    const fail = (message) => finish(`Codex goal: ${message}`);
    const armIdle = () => {
      if (ended || !(Number.isFinite(opts.idleMs) && opts.idleMs > 0)) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finish(`Codex goal: no output for ${opts.idleMs}ms (--idle-timeout)`, 'idle'), opts.idleMs);
    };
    if (Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
      hardTimer = setTimeout(() => finish(`Codex goal: timed out after ${opts.timeoutMs}ms (explicit --timeout)`, 'hard'), opts.timeoutMs);
    }
    armIdle();
    child.stderr.on('data', (d) => { armIdle(); stderr += d; });
    child.stdout.on('data', armIdle);
    child.on('error', (e) => fail(e.message));
    child.stdin.on('error', (e) => fail(`stdio: ${e.message}`));
    child.on('close', (code) => {
      if (!ended) fail(`app-server exited (${code}) before ${confirmed ? 'a verified final goal state' : 'goal creation'}: ${stderr.slice(0, 500)}`);
    });

    function send(message) {
      if (!ended) child.stdin.write(JSON.stringify(message) + '\n');
    }
    function request(method, params, onResult) {
      const id = ++nextId;
      requests.set(id, { method, onResult });
      send({ id, method, params });
    }
    function validGoal(g) {
      return g && g.threadId === threadId && g.objective === prompt && STATUSES.has(g.status) &&
        (opts.goalBudget === undefined || g.tokenBudget === opts.goalBudget) &&
        Number.isSafeInteger(g.tokensUsed) && g.tokensUsed >= 0;
    }
    function verified(g, source) {
      if (!validGoal(g)) { fail(`${source} did not confirm the requested thread, objective and budget`); return false; }
      // Preserve the creation timestamp whenever already observed, in every
      // mode. Only fresh goals on resumed threads require a valid timestamp
      // (Codex 0.173.0 ThreadGoal.createdAt is int64). Implicit budgets may change.
      const freshResume = opts.resume && !resumeActive;
      if ((goal?.createdAt !== undefined && g.createdAt !== goal.createdAt) ||
          (freshResume && (!Number.isSafeInteger(g.createdAt) || g.createdAt < 0))) {
        fail(`${source} did not confirm the same goal instance: missing, invalid or changed createdAt`);
        return false;
      }
      if (freshResume) {
        // createdAt is not a unique ID: a completed goal with the same
        // discriminator and objective is ambiguous even after a successful clear.
        if (!goal && previousCompletedGoal?.objective === prompt && g.createdAt === previousCompletedGoal.createdAt &&
            (opts.goalBudget === undefined || previousCompletedGoal.tokenBudget === opts.goalBudget)) {
          fail(`${source} cannot distinguish the new goal from the previous completed goal: identical createdAt`);
          return false;
        }
      }
      goal = g;
      return true;
    }
    function confirm(g, source) {
      if (!verified(g, source)) return;
      confirmed = true;
      evidence(resumeActive ? 'codex.goal.resumed' : 'codex.goal.created', source);
      replaying = true;
      for (const message of early.splice(0)) {
        if (ended) break;
        notification(message);
      }
      replaying = false;
      maybeFinish();
    }
    function maybeFinish() {
      if (ended || !confirmed || replaying || finalPending || turns.size) return;
      if (goal.status === 'active' && !turnError) return; // the server owns continuation
      finalPending = true;
      request('thread/goal/get', { threadId }, (r) => {
        if (!verified(r?.goal, 'thread/goal/get')) return;
        const name = EVENT_NAMES[goal.status] ?? 'codex.goal.state';
        finalReported = true;
        evidence(name, 'thread/goal/get', { final: true });
        if (goal.status !== 'complete' || turnError) {
          return fail(turnError ?? `goal ended in state ${goal.status}`);
        }
        if (!answer.join('').trim()) return fail('goal completed but produced no answer');
        finish(null);
      });
    }
    function createGoal() {
      opening = true;
      request('thread/goal/set', {
        threadId, objective: prompt, status: 'active', origin: 'user',
        ...(opts.goalBudget !== undefined ? { tokenBudget: opts.goalBudget } : {}),
      }, (r) => {
        if (r?.goal?.status !== 'active' || r.goal.tokensUsed !== 0) {
          return fail('thread/goal/set did not create a fresh active goal');
        }
        confirm(r.goal, 'thread/goal/set');
      });
    }
    // thread/resume publishes a goal snapshot (updated or cleared), including
    // AFTER its RPC reply. Likewise clearing a completed goal publishes cleared.
    // Consume both the reply and the notification before starting a new goal;
    // neither belongs in the early-event buffer for the new goal's turns.
    function prepare(method, expectedStatus, next) {
      preparation = { method, expectedStatus, replied: false, notified: false, next };
      preparationTimer = setTimeout(() => {
        const missing = [!preparation.replied && 'RPC reply',
          !preparation.notified && `goal snapshot (${expectedStatus})`].filter(Boolean).join(' and ');
        fail(`${method} preparation timed out after ${PREPARATION_TIMEOUT_MS}ms waiting for ${missing}`);
      }, PREPARATION_TIMEOUT_MS);
    }
    function advancePreparation() {
      if (!preparation.replied || !preparation.notified) return;
      const { next } = preparation;
      clearTimeout(preparationTimer);
      preparation = undefined;
      next();
    }
    function clearCompletedGoal() {
      prepare('thread/goal/clear', 'cleared', createGoal);
      request('thread/goal/clear', { threadId, origin: 'user' }, (r) => {
        if (r?.cleared !== true) return fail('thread/goal/clear did not clear the completed goal');
        preparation.replied = true;
        advancePreparation();
      });
    }
    function openThread(resumeId) {
      const params = { cwd, model, sandbox: opts.write ? 'workspace-write' : 'read-only', approvalPolicy: 'never' };
      if (opts.effort) params.config = { model_reasoning_effort: opts.effort };
      opening = !preparation;
      request(resumeId ? 'thread/resume' : 'thread/start', resumeId ? { ...params, threadId: resumeId, excludeTurns: true } : params, (r) => {
        if (typeof r?.thread?.id !== 'string' || !r.thread.id || (resumeId && r.thread.id !== resumeId)) {
          return fail('thread/start or thread/resume returned no matching thread id');
        }
        threadId = r.thread.id;
        emit({ kind: 'start', id: threadId });
        if (resumeActive) {
          request('thread/goal/get', { threadId }, (r) => confirm(r?.goal, 'thread/goal/get'));
          return;
        }
        if (preparation) {
          preparation.replied = true;
          advancePreparation();
        } else {
          createGoal();
        }
      });
    }
    function resume(id) {
      if (typeof id !== 'string' || !id) return fail('no matching session to resume');
      threadId = id;
      // An already active goal begins work on thread/resume, BEFORE any new set.
      // Refuse a mismatched request before loading it, rather than run the old objective.
      request('thread/goal/get', { threadId }, (r) => {
        if (!r || !Object.hasOwn(r, 'goal')) return fail('invalid thread/goal/get response on resume');
        if (r.goal && !STATUSES.has(r.goal.status)) return fail('unknown goal status on resume');
        if (r.goal && !['active', 'complete'].includes(r.goal.status)) {
          return fail(`--resume refers to an existing ${r.goal.status} goal; refusing to replace or reactivate it. Start a new goal without --resume.`);
        }
        if (r.goal?.status === 'active') {
          if (!validGoal(r.goal)) return fail('the active goal on --resume has a different objective or budget; resume with the original request');
          resumeActive = true;
        } else {
          if (r.goal && r.goal.threadId !== threadId) return fail('thread/goal/get returned a different thread on resume');
          const completed = r.goal?.status === 'complete';
          if (completed) previousCompletedGoal = r.goal;
          prepare('thread/resume', completed ? 'complete' : 'cleared', completed ? clearCompletedGoal : createGoal);
        }
        openThread(id);
      });
    }
    function notification(message) {
      const p = message.params;
      if (!p || p.threadId !== threadId) return;
      if (preparation) {
        if (message.method === 'error' && !p.willRetry) {
          return fail(`${preparation.method} preparation: ${p.error?.message ?? 'app-server reported an error'}`);
        }
        // No automatic turn should start while preparing a fresh goal. An old
        // completion without a matching start is history, not this run's error.
        if (message.method === 'turn/started') return fail(`${preparation.method} preparation received an unexpected turn/started`);
        if (message.method === 'thread/goal/cleared' || message.method === 'thread/goal/updated') {
          const status = message.method === 'thread/goal/cleared' ? 'cleared' : p.goal?.status;
          if (status !== preparation.expectedStatus ||
              (message.method === 'thread/goal/updated' && p.goal?.threadId !== threadId)) {
            return fail(`${preparation.method} published an unexpected goal state: ${status ?? 'unknown'}`);
          }
          preparation.notified = true;
          advancePreparation();
        }
        return; // ignore historical turn output/completions and accounting, plus retryable errors
      }
      if (!confirmed) {
        if (opening) early.push(message);
        return;
      }
      switch (message.method) {
        case 'thread/goal/updated':
          if (!verified(p.goal, message.method)) return;
          break;
        case 'thread/goal/cleared':
          finalReported = true;
          evidence('codex.goal.cleared', message.method, { status: 'cleared', final: true });
          return fail('goal was cleared before completion');
        case 'turn/started':
          if (typeof p.turn?.id !== 'string') return fail('invalid turn/started');
          turns.add(p.turn.id);
          break;
        case 'thread/tokenUsage/updated': {
          const total = p.tokenUsage?.total;
          if (Number.isSafeInteger(total?.inputTokens) && Number.isSafeInteger(total?.outputTokens)) {
            usage = { input_tokens: total.inputTokens, output_tokens: total.outputTokens };
          }
          break;
        }
        case 'turn/completed':
          turns.delete(p.turn?.id);
          if (p.turn?.status !== 'completed') turnError = p.turn?.error?.message ?? `turn ended in state ${p.turn?.status ?? 'unknown'}`;
          emit({ kind: 'done', text: usage ? `${(usage.input_tokens + usage.output_tokens).toLocaleString('en-US')} tokens (thread total)` : '' });
          break;
        case 'error':
          if (!p.willRetry) turnError = p.error?.message ?? 'app-server reported an error';
          emit({ kind: 'error', text: p.error?.message });
          break;
        case 'item/started':
        case 'item/completed': {
          const item = p.item;
          if (!item) break;
          const completed = message.method === 'item/completed';
          if (item.type === 'agentMessage' && completed && typeof item.text === 'string') {
            answer.push(item.text);
            emit({ kind: 'message', text: item.text });
          } else if (item.type === 'fileChange' && completed && item.status === 'completed') {
            emit({ kind: 'edit', text: (item.changes ?? []).map((c) => c.path).join(', ') });
          } else if (item.type === 'commandExecution' && !completed) {
            emit({ kind: 'run', text: item.command });
          } else if (item.type === 'commandExecution' && completed && item.exitCode) {
            emit({ kind: 'run-failed', text: `exit ${item.exitCode}: ${item.command}` });
          } else if (item.type === 'reasoning' && completed) {
            emit({ kind: 'thinking', text: item.summary?.[0] });
          } else if (item.type === 'webSearch' && completed) {
            emit({ kind: 'search', text: item.query });
          }
          break;
        }
      }
      maybeFinish();
    }

    lines.on('line', (line) => {
      if (ended || !line.trim()) return;
      try {
        const message = JSON.parse(line);
        if (!message || typeof message !== 'object') return fail('invalid JSON-RPC message');
        if (message.method && Object.hasOwn(message, 'id')) {
          // Headless: never grant interactive requests. A server request cannot be
          // mistaken for a response even if its id matches an outgoing request.
          send({ id: message.id, error: { code: -32601, message: 'Interactive request not supported by crossmodel goal mode' } });
        } else if (Object.hasOwn(message, 'id')) {
          const req = requests.get(message.id);
          if (!req) return fail('unexpected JSON-RPC response id');
          requests.delete(message.id);
          if (message.error) return fail(`${req.method}: ${message.error.message ?? JSON.stringify(message.error)}`);
          req.onResult(message.result);
        } else if (message.method) {
          notification(message);
        } else {
          fail('invalid JSON-RPC message');
        }
      } catch (e) { fail(`invalid app-server protocol: ${e.message}`); }
    });

    request('initialize', { clientInfo: { name: 'crossmodel', version: '1' }, capabilities: { experimentalApi: true } }, (r) => {
      if (!r || typeof r !== 'object') return fail('invalid initialize response');
      send({ method: 'initialized' });
      if (opts.resume === 'last') {
        request('thread/list', { cwd, limit: 1, sortKey: 'updated_at', sourceKinds: ['cli', 'exec', 'vscode', 'appServer'] }, (r) => resume(r?.data?.[0]?.id));
      } else if (opts.resume) {
        resume(opts.resume);
      } else {
        openThread();
      }
    });
  });
}
