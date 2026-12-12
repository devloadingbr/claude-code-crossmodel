import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, mkdirSync, openSync, closeSync, realpathSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { capabilityError } from '../lib/providers.mjs';

const CLI = fileURLToPath(new URL('../bin/crossmodel.mjs', import.meta.url));
const OBJECTIVE = 'Read the README and answer OK.';
const FAKE = String.raw`#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
const trace = (entry) => fs.appendFileSync(process.env.GOAL_TRACE, JSON.stringify(entry) + '\n');
const argv = process.argv.slice(2);
trace({argv, cwd:process.cwd()});
if (argv[0] === 'exec') {
  if (process.env.GOAL_SCENARIO === 'plainWrite') {
    fs.writeFileSync('example.txt', 'edited');
    trace({ edited: fs.readFileSync('example.txt', 'utf8') });
    fs.writeSync(1, JSON.stringify({type:'item.completed',item:{type:'file_change',changes:[{path:'example.txt'}]}}) + '\n');
  }
  fs.writeSync(1,JSON.stringify({type:'thread.started',thread_id:'plain-thread'})+'\n');
  fs.writeSync(1,JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'plain answer'}})+'\n');
  fs.writeSync(1,JSON.stringify({type:'turn.completed',usage:{input_tokens:3,output_tokens:2}})+'\n');
  process.exit(0);
}
// A broken cleanup must leave the fake alive: stdin EOF is NOT a termination
// signal. For lifecycle tests also start a stubborn subprocess in the same group.
const worker = process.env.GOAL_LIFECYCLE === '1'
  ? spawn(process.execPath, ['-e','setInterval(() => {}, 1000)'], {stdio:'ignore'})
  : null;
fs.writeFileSync(process.env.GOAL_PIDS, JSON.stringify({server:process.pid,worker:worker?.pid??null}));
setInterval(() => {}, 1000);
const mode = process.env.GOAL_SCENARIO;
const threadId = 'goal-thread';
let goal = null;
let started = false, resumed = false;
let resumeSnapshotPending = false, clearSnapshotPending = false;
const completedBeforeResume = mode.startsWith('resumeComplete');
const activeBeforeResume = mode.startsWith('resumeActive');
const driftAfterActiveConfirmation = activeBeforeResume && mode.includes('CreatedAt');
if (activeBeforeResume || mode==='resumeMismatch' || mode.startsWith('resumeState:') || completedBeforeResume) {
  goal = {threadId,objective:mode==='resumeMismatch'?'old objective':process.env.GOAL_OBJECTIVE,
          tokenBudget:321,status:completedBeforeResume?'complete':mode.startsWith('resumeState:')?mode.split(':')[1]:'active',tokensUsed:9,createdAt:1};
  if (mode==='resumeCompleteDifferent') goal.objective='old objective';
  if (mode==='resumeCompleteMissingCreatedAtSet') goal.tokenBudget=null;
  if (mode==='resumeActiveMissingCreatedAt') delete goal.createdAt;
}
const previousGoal = goal;
const send = (x) => fs.writeSync(1,JSON.stringify(x)+'\n');
const reply = (id,result) => send({id,result});
const note = (method,params) => send({method,params:{threadId,...params}});
function runTurns() {
  if (started || mode === 'timeout' || mode === 'resumeLongRunning') return;
  started = true;
  note('turn/started',{turn:{id:'t1',status:'inProgress'}});
  note('item/completed',{turnId:'t1',item:{type:'agentMessage',text:'first answer'}});
  note('thread/tokenUsage/updated',{turnId:'t1',tokenUsage:{total:{inputTokens:10,outputTokens:3}}});
  note('turn/completed',{turn:{id:'t1',status:'completed'}});
  // A first successful turn is not a completed goal.
  note('turn/started',{turn:{id:'t2',status:'inProgress'}});
  if (mode==='cleared' || mode==='resumeClearedDuringRun') { goal=null; note('thread/goal/cleared',{}); return; }
  if (mode==='turnFailed') {
    note('turn/completed',{turn:{id:'t2',status:'failed',error:{message:'model failed'}}});
    return;
  }
  note('item/completed',{turnId:'t2',item:{type:'agentMessage',text:'second answer'}});
  note('item/completed',{turnId:'t2',item:{type:'fileChange',status:'completed',changes:[{path:'example.txt'}]}});
  const changedBudget = ['newBudgetChanged','resumeBudgetChanged','resumeActiveBudgetChanged'].includes(mode);
  goal={...goal,status:mode.startsWith('resumeTerminal:')?mode.split(':')[1]:mode==='budgetLimited'?'budgetLimited':'complete',tokensUsed:44,
    ...(changedBudget?{tokenBudget:777}:{})};
  if (mode==='resumeCompleteMissingCreatedAtUpdate') delete goal.createdAt;
  if (mode.endsWith('CreatedAtDriftUpdate')) goal.createdAt=99;
  if (mode==='newCreatedAtDisappearsUpdate') delete goal.createdAt;
  note('thread/goal/updated',{turnId:'t2',goal});
  if (mode.endsWith('CreatedAtDriftFinal')) goal={...goal,createdAt:99};
  if (mode==='newCreatedAtDisappearsFinal') { goal={...goal}; delete goal.createdAt; }
  if (changedBudget) goal={...goal,tokenBudget:888};
  // The terminal notification precedes the last usage and turn completion.
  note('thread/tokenUsage/updated',{turnId:'t2',tokenUsage:{total:{inputTokens:20,outputTokens:7}}});
  note('turn/completed',{turn:{id:'t2',status:'completed'}});
}
readline.createInterface({input:fs.createReadStream(null,{fd:0,autoClose:false})}).on('line',line=>{
  const r=JSON.parse(line);
  trace(r);
  switch(r.method) {
    case 'initialize': reply(r.id,{userAgent:'fake'}); break;
    case 'initialized': break;
    case 'thread/list': reply(r.id,{data:[{id:threadId}]}); break;
    case 'thread/start':
      reply(r.id,{thread:{id:threadId}});
      break;
    case 'thread/resume': {
      resumed = true;
      // Resume publishes the persisted goal snapshot, including a cleared
      // notification for threads without one. It is not a new goal event.
      const persistedGoal = goal;
      resumeSnapshotPending = true;
      const snapshot = () => {
        resumeSnapshotPending = false;
        if (persistedGoal) note('thread/goal/updated',{turnId:null,goal:persistedGoal});
        else note('thread/goal/cleared',{});
      };
      const earlySnapshot = mode==='resumeNoGoalEarly' || mode==='resumeCompleteEarly';
      const lateSnapshot = mode==='resumeNoGoalLate' || mode==='resumeCompleteLate';
      if (!activeBeforeResume) {
        note('item/completed',{turnId:'old-turn',item:{type:'agentMessage',text:'old answer'}});
        note('turn/completed',{turn:{id:'old-turn',status:'failed',error:{message:'old error'}}});
      }
      if (earlySnapshot) snapshot();
      reply(r.id,{thread:{id:threadId}});
      if (mode==='resumeSnapshotMissing') {
        // Ongoing unrelated traffic must not prolong the preparation deadline.
        setInterval(()=>note('thread/status/changed',{status:{type:'idle'}}),100);
      } else if (mode==='resumeSnapshotUnexpected') {
        note('thread/goal/updated',{turnId:null,goal:{threadId,status:'active'}});
      } else if (mode==='resumeFatalPreparation') {
        note('error',{turnId:'resume-turn',willRetry:false,error:{message:'resume failed'}});
        snapshot();
      } else if (mode==='resumeUnexpectedTurn') {
        note('turn/started',{turn:{id:'new-before-set',status:'inProgress'}});
        note('turn/completed',{turn:{id:'new-before-set',status:'failed'}});
        snapshot();
      } else if (lateSnapshot) setTimeout(snapshot,50);
      else if (!earlySnapshot) snapshot();
      if (activeBeforeResume && !driftAfterActiveConfirmation) runTurns();
      break;
    }
    case 'thread/goal/clear':
      if(resumeSnapshotPending) {send({id:r.id,error:{code:-32602,message:'clear before resume snapshot'}});return;}
      if(mode==='resumeCompleteClearError') {reply(r.id,{cleared:false});return;}
      if(r.params.origin!=='user') {send({id:r.id,error:{code:-32602,message:'clear requires user origin'}});return;}
      goal=null;
      if(mode==='resumeCompleteEarly') note('thread/goal/cleared',{});
      reply(r.id,{cleared:true});
      if(mode==='resumeCompleteClearSnapshotMissing') {
        clearSnapshotPending = true;
      } else if(mode==='resumeCompleteLate') {
        clearSnapshotPending = true;
        setTimeout(()=>{clearSnapshotPending=false;note('thread/goal/cleared',{});},50);
      }
      else if(mode!=='resumeCompleteEarly') note('thread/goal/cleared',{});
      break;
    case 'thread/goal/set':
      if(resumeSnapshotPending || clearSnapshotPending) {send({id:r.id,error:{code:-32602,message:'set before preparation snapshot'}});return;}
      if(mode==='rpcError') {send({id:r.id,error:{code:-32601,message:'goal method not found'}});return;}
      if(mode==='exit') process.exit(0);
      if(mode==='invalidJSON') {fs.writeSync(1,'not JSON\n');return;}
      // Adversarial fixture: a set without clear might mutate/reuse old goal
      // accounting. The client must not depend on it implicitly resetting.
      goal={threadId,objective:r.params.objective,tokenBudget:r.params.tokenBudget??goal?.tokenBudget??null,status:'active',tokensUsed:goal?.tokensUsed??0,createdAt:goal?.createdAt??2};
      if (mode==='resumeCompleteMissingCreatedAtSet' || mode==='newMissingCreatedAt') delete goal.createdAt;
      if (mode==='resumeCompleteReusedCreatedAt') goal.createdAt=previousGoal.createdAt;
      if(mode==='missing') {reply(r.id,{});return;}
      if(mode==='badObjective') goal.objective='wrong';
      if(mode==='badBudget') goal.tokenBudget=999;
      if(mode==='badThread') goal.threadId='other';
      if(mode==='badStatus') goal.status='paused';
      if(mode==='resumeClearedBeforeSetReply') {
        const created=goal;
        goal=null;
        note('thread/goal/cleared',{});
        reply(r.id,{goal:created});
        return;
      }
      if(mode==='resumeNoGoalTurnsEarly') {
        const created=goal;
        runTurns();
        reply(r.id,{goal:created});
      } else {
        reply(r.id,{goal});
        runTurns();
      }
      break;
    case 'thread/goal/get':
      if (started && ['resumeCompleteMissingCreatedAtSet','resumeCompleteMissingCreatedAtFinal'].includes(mode)) {
        const stale = {...previousGoal};
        delete stale.createdAt;
        reply(r.id,{goal:stale});
      } else reply(r.id,{goal:mode==='badFinal'&&goal?.status==='complete'?null:
        ['resumeCompleteStaleFinal','resumeCompleteReusedCreatedAt'].includes(mode)&&started?previousGoal:goal});
      // Active-resume regressions are delivered after the confirming get, so
      // the tested mismatch is from the live update/final get, not early replay.
      if (driftAfterActiveConfirmation && resumed && !started) runTurns();
      break;
    default: send({id:r.id,error:{code:-32601,message:'unexpected method '+r.method}});
  }
});
`;

function fixture(scenario, lifecycle = false) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'crossmodel-goal-')));
  const home = path.join(dir, 'home');
  mkdirSync(home);
  // Explicit ESM for Node 20 as well as Node 22 (the executable has no extension).
  writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  const fake = path.join(dir, 'codex');
  const trace = path.join(dir, 'trace.jsonl');
  writeFileSync(fake, FAKE);
  chmodSync(fake, 0o755);
  // A regression in the non-Codex guard must never invoke a real provider.
  for (const other of ['claude','opencode']) {
    const fakeOther = path.join(dir, other);
    writeFileSync(fakeOther, FAKE);
    chmodSync(fakeOther, 0o755);
  }
  if (scenario === 'roleFallback') {
    const stateDir = path.join(home, '.claude', 'crossmodel');
    mkdirSync(stateDir, {recursive:true});
    writeFileSync(path.join(stateDir, 'circuit.json'), JSON.stringify({
      groups:{codex:{state:'open',openUntil:null,failWindow:[]}}, roleRotation:{},
    }));
  }
  writeFileSync(trace, '');
  const outFile = path.join(dir, 'stdout');
  const errFile = path.join(dir, 'stderr');
  const pidsFile = path.join(dir, 'pids.json');
  const reapedFile = path.join(dir, 'reaped');
  // Observe the actual child exit event in the CLI. This does not change spawn
  // or kill semantics; it distinguishes the CLI reaping its own process from
  // init cleaning up an orphan after a premature process.exit().
  const observer = path.join(dir, 'observe-reap.cjs');
  if (lifecycle) writeFileSync(observer, `
    const cp = require('node:child_process');
    const fs = require('node:fs');
    const spawn = cp.spawn;
    cp.spawn = function (...args) {
      const child = spawn.apply(this, args);
      if (args[1]?.[0] === 'app-server') {
        child.once('exit', () => fs.writeFileSync(process.env.GOAL_REAPED, String(child.pid)));
      }
      return child;
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const outFd = openSync(outFile, 'w'), errFd = openSync(errFile, 'w');
  const options = {
    cwd: dir, stdio: ['ignore', outFd, errFd],
    env: { ...process.env, HOME: home, CODEX_HOME: home, PATH: `${dir}${path.delimiter}${process.env.PATH}`,
      GOAL_TRACE: trace, GOAL_SCENARIO: scenario, GOAL_OBJECTIVE: OBJECTIVE, GOAL_PIDS: pidsFile,
      GOAL_LIFECYCLE: lifecycle ? '1' : '0', GOAL_REAPED: reapedFile,
      ...(lifecycle ? { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require=${JSON.stringify(observer)}` } : {}) },
  };
  return { dir, options, closeFds: () => { closeSync(outFd); closeSync(errFd); },
    pids: () => { try { return JSON.parse(readFileSync(pidsFile, 'utf8')); } catch { return null; } },
    reaped: () => { try { return Number(readFileSync(reapedFile, 'utf8')); } catch { return null; } },
    result: (status) => {
      const stdout = readFileSync(outFile, 'utf8'), stderr = readFileSync(errFile, 'utf8');
      const requests = readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
      const events = stderr.split('\n').slice(0,-1).filter(l => l.startsWith('{"event":')).map(JSON.parse);
      return { status, stdout, stderr, requests, events, dir };
    },
  };
}

// This is a real OS liveness probe, not a check of the CLI's exit code or EOF.
// A direct child MUST be reaped (ESRCH). A killed grandchild can briefly remain
// a zombie until init reaps it; it cannot run or write in that state.
function gone(pid, allowZombie = false) {
  try { process.kill(pid, 0); }
  catch (e) { if (e.code === 'ESRCH') return true; throw e; }
  if (allowZombie && process.platform === 'linux') {
    try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1).startsWith('Z '); }
    catch (e) { if (e.code === 'ENOENT') return true; throw e; }
  }
  return false;
}
function cleanup(f) {
  // Only PIDs written by this test's fake, never a provider from the user's PATH.
  const pids = f.pids();
  if (!pids) return;
  if (!gone(pids.server) || (pids.worker && !gone(pids.worker, true))) {
    try { process.kill(-pids.server, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
    if (pids.worker && !gone(pids.worker, true)) {
      try { process.kill(pids.worker, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
    }
  }
}

function invoke(args, scenario = 'success', timeout = 12_000) {
  const f = fixture(scenario);
  try {
    const result = spawnSync(process.execPath, [CLI, ...args, OBJECTIVE], { ...f.options, timeout });
    assert.ifError(result.error);
    return f.result(result.status);
  } finally {
    f.closeFds();
    cleanup(f);
  }
}

async function waitFor(predicate, message, ms = 5000) {
  const deadline = Date.now() + ms;
  do {
    if (predicate()) return;
    await sleep(25);
  } while (Date.now() < deadline);
  assert.fail(typeof message === 'function' ? message() : message);
}

async function lifecycle(args, scenario, { signal, expected, beforeSignal } = {}) {
  const f = fixture(scenario, true);
  const cli = spawn(process.execPath, [CLI, ...args, OBJECTIVE], f.options);
  f.closeFds();
  let exit;
  cli.on('exit', (code, sig) => { exit = { code, sig }; });
  cli.on('error', error => { exit = { error }; });
  try {
    await waitFor(() => f.pids()?.worker, 'fake must record both the server and subprocess PIDs');
    const { server, worker } = f.pids();
    if (signal) {
      await waitFor(() => f.result().events.some(e => e.event === 'codex.goal.created'),
        'a native goal must be active before sending a signal');
      if (beforeSignal) await beforeSignal(cli, server, worker, () => exit);
      assert.equal(gone(server), false, 'app-server must be alive before the signal');
      assert.equal(gone(worker), false, 'subprocess must be alive before the signal');
      assert.equal(cli.kill(signal), true);
    }
    await waitFor(() => exit, () => `CLI did not exit; app-server PID ${server} ${gone(server) ? 'gone' : 'alive'} after ${signal ?? scenario}`);
    assert.ifError(exit.error);
    assert.deepEqual(exit, { code: expected, sig: null }, f.result().stderr);
    assert.equal(gone(server), true, `app-server PID ${server} still exists after CLI exit`);
    assert.equal(f.reaped(), server, 'CLI must observe the app-server exit before exiting');
    await waitFor(() => gone(worker, true), `subprocess PID ${worker} still alive: process group was not killed`, 2000);
    return f.result(exit.code);
  } finally {
    cleanup(f);
    if (!exit) {
      cli.kill('SIGKILL');
      await waitFor(() => exit, 'test cleanup could not stop CLI');
    }
  }
}

describe('codex goal CLI', () => {
  it('creates a real goal with the exact objective and budget and waits across turns', () => {
    const r = invoke(['--model','luna','--goal','--goal-budget','321','--effort','high']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.requests[0].argv, ['app-server','--listen','stdio://','--enable','goals','-c','model_reasoning_effort=high']);
    const start = r.requests.find(x => x.method==='thread/start');
    assert.deepEqual(start.params, {cwd:r.dir,model:'gpt-5.6-luna',sandbox:'danger-full-access',approvalPolicy:'never',config:{model_reasoning_effort:'high'}});
    const set = r.requests.find(x => x.method==='thread/goal/set');
    assert.deepEqual(set.params,{threadId:'goal-thread',objective:OBJECTIVE,tokenBudget:321,status:'active',origin:'user'});
    assert.equal(r.requests.filter(x=>x.method==='turn/start').length,0);
    assert.deepEqual(r.events.map(e=>[e.event,e.threadId,e.status,e.source]),[
      ['codex.goal.created','goal-thread','active','thread/goal/set'],
      ['codex.goal.completed','goal-thread','complete','thread/goal/get'],
    ]);
    assert.equal(r.events[1].tokensUsed,44);
    assert.match(r.stderr,/session goal-thread/);
    assert.match(r.stderr,/20 input tokens, 7 output tokens/);
    assert.equal(r.stdout,'first answer\n\nsecond answer');
  });

  it('without --goal preserves the exact exec invocation (even /goal is just text)', () => {
    const r = invoke(['--model','luna','--effort','high','/goal']);
    assert.equal(r.status,0,r.stderr);
    assert.deepEqual(r.requests,[{argv:['exec','--dangerously-bypass-approvals-and-sandbox','--skip-git-repo-check','-m','gpt-5.6-luna','--json','-c','model_reasoning_effort=high','/goal '+OBJECTIVE],cwd:r.dir}]);
    assert.equal(r.events.length,0);
    assert.equal(r.stdout,'plain answer');
  });

  it('starts default, --write and resumed exec runs with full access', () => {
    const launch = ['--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check',
      '-m', 'gpt-5.6-luna', '--json'];
    for (const [options, expected] of [
      [[], ['exec', ...launch]],
      [['--write', '--network'], ['exec', ...launch]],
      [['--resume', 'plain-thread'], ['exec', 'resume', ...launch, 'plain-thread']],
    ]) {
      const r = invoke(['--model', 'luna', ...options], 'plainWrite');
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(r.requests, [{ argv: [...expected, OBJECTIVE], cwd: r.dir }, { edited: 'edited' }]);
      assert.equal(r.stdout, 'plain answer');
    }
  });

  it('resumes a goal with full access and preserves cwd, effort and timeout', () => {
    const r = invoke(['--model','luna','--goal','--write','--cwd','.','--network','--effort','high','--timeout','600000','--resume','goal-thread']);
    assert.equal(r.status,0,r.stderr);
    assert.deepEqual(r.requests[0].argv,['app-server','--listen','stdio://','--enable','goals','-c','model_reasoning_effort=high']);
    const resume = r.requests.find(x=>x.method==='thread/resume');
    assert.deepEqual(resume.params,{threadId:'goal-thread',excludeTurns:true,cwd:r.dir,model:'gpt-5.6-luna',sandbox:'danger-full-access',approvalPolicy:'never',config:{model_reasoning_effort:'high'}});
    assert.equal('tokenBudget' in r.requests.find(x=>x.method==='thread/goal/set').params,false);
  });

  // The resume snapshot is not part of the new goal, even if it arrives
  // after the thread/resume reply. The real new turns may precede set's reply.
  for (const scenario of ['resumeNoGoal','resumeNoGoalEarly','resumeNoGoalLate','resumeNoGoalTurnsEarly']) {
    it('creates and follows a new goal on a resumed thread: '+scenario, () => {
      const r = invoke(['--model','luna','--goal','--goal-budget','321','--resume','goal-thread'],scenario);
      assert.equal(r.status,0,r.stderr);
      assert.deepEqual(r.requests.filter(x=>x.method?.startsWith('thread/')).map(x=>x.method),
        ['thread/goal/get','thread/resume','thread/goal/set','thread/goal/get']);
      assert.equal(r.requests.some(x=>x.method==='turn/start'),false);
      assert.deepEqual(r.events.map(e=>[e.event,e.status,e.tokensUsed,e.tokenBudget,e.source]),[
        ['codex.goal.created','active',0,321,'thread/goal/set'],
        ['codex.goal.completed','complete',44,321,'thread/goal/get'],
      ]);
      assert.equal(r.stdout,'first answer\n\nsecond answer');
    });
  }

  for (const scenario of ['resumeCompleteSame','resumeCompleteDifferent','resumeCompleteEarly','resumeCompleteLate']) {
    it('replaces a completed goal with a fresh goal on the same thread: '+scenario, () => {
      const r = invoke(['--model','luna','--goal','--resume',scenario==='resumeCompleteEarly'?'last':'goal-thread',
        ...(scenario==='resumeCompleteSame'?['--goal-budget','321']:[])],scenario);
      assert.equal(r.status,0,r.stderr);
      const methods = r.requests.filter(x=>x.method?.startsWith('thread/') && x.method!=='thread/list').map(x=>x.method);
      assert.deepEqual(methods,['thread/goal/get','thread/resume','thread/goal/clear','thread/goal/set','thread/goal/get']);
      assert.deepEqual(r.requests.find(x=>x.method==='thread/goal/clear').params,{threadId:'goal-thread',origin:'user'});
      const budget = scenario==='resumeCompleteSame'?321:null;
      assert.deepEqual(r.events.map(e=>[e.event,e.status,e.tokensUsed,e.tokenBudget,e.source]),[
        ['codex.goal.created','active',0,budget,'thread/goal/set'],
        ['codex.goal.completed','complete',44,budget,'thread/goal/get'],
      ]);
      assert.equal(r.requests.some(x=>x.method==='turn/start'),false);
      assert.equal(r.stdout,'first answer\n\nsecond answer');
    });
  }

  it('does not set a new goal if clearing the old completed goal fails', () => {
    const r = invoke(['--model','luna','--goal','--resume','goal-thread'],'resumeCompleteClearError');
    assert.equal(r.status,2,r.stderr);
    assert.match(r.stderr,/thread\/goal\/clear/);
    assert.equal(r.requests.some(x=>x.method==='thread/goal/set'),false);
    assert.deepEqual(r.events,[]);
  });

  it('rejects final confirmation of the old completed goal with the same objective and budget', () => {
    const r = invoke(['--model','luna','--goal','--goal-budget','321','--resume','goal-thread'],'resumeCompleteStaleFinal');
    assert.equal(r.status,2,r.stderr);
    assert.match(r.stderr,/thread\/goal\/get did not confirm the same goal instance/);
    assert.equal(r.events.some(e=>e.event==='codex.goal.completed'),false);
  });

  for (const [scenario,source] of [
    ['resumeCompleteMissingCreatedAtSet','thread/goal/set'],
    ['resumeCompleteMissingCreatedAtUpdate','thread/goal/updated'],
    ['resumeCompleteMissingCreatedAtFinal','thread/goal/get'],
    ['resumeCompleteReusedCreatedAt','thread/goal/set'],
  ]) {
    it('fails closed on ambiguous resumed goal identity: '+scenario, () => {
      const r = invoke(['--model','luna','--goal','--resume','goal-thread',
        ...(scenario==='resumeCompleteMissingCreatedAtSet'?[]:['--goal-budget','321'])],scenario);
      assert.equal(r.status,2,r.stderr);
      assert.match(r.stderr,new RegExp(source+'.*createdAt'));
      assert.equal(r.events.some(e=>e.event==='codex.goal.completed'),false);
      if (source==='thread/goal/set') assert.deepEqual(r.events,[]);
    });
  }

  for (const scenario of ['newBudgetChanged','resumeBudgetChanged','resumeActiveBudgetChanged']) {
    it('allows server budget changes without an explicit goal budget: '+scenario, () => {
      const r = invoke(['--model','luna','--goal',...(scenario.startsWith('resume')?['--resume','goal-thread']:[])],scenario);
      assert.equal(r.status,0,r.stderr);
      assert.equal(r.events.at(-1).event,'codex.goal.completed');
      assert.equal(r.events.at(-1).tokenBudget,888);
      assert.equal(r.stdout,'first answer\n\nsecond answer');
    });
    it('still rejects server budget changes with an explicit goal budget: '+scenario, () => {
      const r = invoke(['--model','luna','--goal','--goal-budget','321',...(scenario.startsWith('resume')?['--resume','goal-thread']:[])],scenario);
      assert.equal(r.status,2,r.stderr);
      assert.match(r.stderr,/did not confirm the requested thread, objective and budget/);
      assert.equal(r.events.some(e=>e.event==='codex.goal.completed'),false);
    });
  }

  it('preserves ordinary new-thread goal behavior when createdAt is missing', () => {
    const r = invoke(['--model','luna','--goal'],'newMissingCreatedAt');
    assert.equal(r.status,0,r.stderr);
    assert.equal(r.events.at(-1).event,'codex.goal.completed');
  });

  it('preserves active-resume goal behavior when createdAt is missing', () => {
    const r = invoke(['--model','luna','--goal','--resume','goal-thread'],'resumeActiveMissingCreatedAt');
    assert.equal(r.status,0,r.stderr);
    assert.deepEqual(r.events.map(e=>e.event),['codex.goal.resumed','codex.goal.completed']);
  });

  for (const [scenario,source] of [
    ['newCreatedAtDriftUpdate','thread/goal/updated'],
    ['newCreatedAtDriftFinal','thread/goal/get'],
    ['newCreatedAtDisappearsUpdate','thread/goal/updated'],
    ['newCreatedAtDisappearsFinal','thread/goal/get'],
    ['resumeActiveCreatedAtDriftUpdate','thread/goal/updated'],
    ['resumeActiveCreatedAtDriftFinal','thread/goal/get'],
  ]) {
    it('rejects changed or removed confirmed createdAt: '+scenario, () => {
      const activeResume = scenario.startsWith('resumeActive');
      const r = invoke(['--model','luna','--goal',...(activeResume?['--resume','goal-thread']:[])],scenario);
      assert.equal(r.status,2,r.stderr);
      assert.match(r.stderr,new RegExp(source+'.*did not confirm the same goal instance.*createdAt'));
      assert.deepEqual(r.events.map(e=>e.event),[activeResume?'codex.goal.resumed':'codex.goal.created','codex.goal.state']);
    });
  }

  for (const [scenario,method] of [['resumeSnapshotMissing','thread/resume'],['resumeCompleteClearSnapshotMissing','thread/goal/clear']]) {
    it('bounds preparation without user timeout flags: '+scenario, () => {
      // Allow startup and both preparation phases ample margin beyond the
      // internal 10-second deadline; the harness must not be the first timeout.
      const r = invoke(['--model','luna','--goal','--resume','goal-thread'],scenario,30_000);
      assert.equal(r.status,2,r.stderr);
      assert.match(r.stderr,new RegExp(method+'.*preparation.*timed out.*snapshot'));
      assert.equal(r.requests.some(x=>x.method==='thread/goal/set'),false);
      assert.deepEqual(r.events,[]);
    });
  }

  it('does not apply the preparation deadline to the running resumed goal', async () => {
    await lifecycle(['--model','luna','--goal','--resume','goal-thread'],'resumeLongRunning', {
      signal:'SIGTERM',expected:143,
      beforeSignal: async (_cli, _server, _worker, getExit) => {
        // Longer than the documented 10-second preparation deadline.
        await sleep(10_250);
        assert.equal(getExit(),undefined,'a confirmed goal has no default execution timeout');
      },
    });
  });

  for (const [scenario,pattern] of [
    ['resumeSnapshotUnexpected',/published an unexpected goal state: active/],
    ['resumeFatalPreparation',/thread\/resume.*resume failed/],
    ['resumeUnexpectedTurn',/thread\/resume.*unexpected turn/],
  ]) {
    it('fails before setting a goal on preparation error: '+scenario, () => {
      const r = invoke(['--model','luna','--goal','--resume','goal-thread'],scenario);
      assert.equal(r.status,2,r.stderr);
      assert.match(r.stderr,pattern);
      assert.equal(r.requests.some(x=>x.method==='thread/goal/set'),false);
      assert.deepEqual(r.events,[]);
    });
  }

  for (const [status,event] of [['paused','paused'],['blocked','blocked'],['budgetLimited','budget_limited'],['usageLimited','usage_limited']]) {
    it('reports the new resumed goal terminal state rather than success: '+status, () => {
      const r = invoke(['--model','luna','--goal','--resume','goal-thread'],'resumeTerminal:'+status);
      assert.equal(r.status,2,r.stderr);
      assert.match(r.stderr,new RegExp('goal ended in state '+status));
      assert.deepEqual(r.events.map(e=>e.event),['codex.goal.created','codex.goal.'+event]);
      assert.equal(r.events.at(-1).status,status);
      assert.equal(r.events.at(-1).source,'thread/goal/get');
      assert.equal(r.events.at(-1).final,true);
    });
  }

  for (const scenario of ['resumeClearedDuringRun','resumeClearedBeforeSetReply']) {
    it('still fails if the newly created goal is actually cleared: '+scenario, () => {
      const r = invoke(['--model','luna','--goal','--resume','goal-thread'],scenario);
      assert.equal(r.status,2,r.stderr);
      assert.match(r.stderr,/goal was cleared before completion/);
      assert.deepEqual(r.events.map(e=>e.event),['codex.goal.created','codex.goal.cleared']);
      assert.equal(r.events.at(-1).final,true);
      assert.equal(r.requests.filter(x=>x.method==='thread/goal/set').length,1);
    });
  }

  it('resumes an existing active goal without setting it again, including last', () => {
    const r = invoke(['--model','luna','--goal','--goal-budget','321','--resume','last','--quiet','--no-stream'],'resumeActive');
    assert.equal(r.status,0,r.stderr);
    assert.equal(r.requests.find(x=>x.method==='thread/list').params.cwd,r.dir);
    assert.equal(r.requests.find(x=>x.method==='thread/resume').params.threadId,'goal-thread');
    assert.equal(r.requests.some(x=>x.method==='thread/goal/set'),false);
    assert.deepEqual(r.events.map(x=>x.event),['codex.goal.resumed','codex.goal.completed']);
  });

  it('role dispatch keeps goal mode on the selected Codex alias', () => {
    const r = invoke(['--role','write','--goal']);
    assert.equal(r.status,0,r.stderr);
    assert.equal(r.requests[0].argv[0],'app-server');
    assert.equal(r.events[0].event,'codex.goal.created');
  });

  it('role fallback to a non-Codex alias refuses goal instead of using exec', () => {
    const r = invoke(['--role','write','--goal'],'roleFallback');
    assert.equal(r.status,1,r.stderr);
    assert.match(r.stderr,/role "write" → qwen/);
    assert.match(r.stderr,/only by the codex provider/);
    assert.deepEqual(r.requests,[]);
  });

  it('rejects a mismatched active resume before starting it', () => {
    const r = invoke(['--model','luna','--goal','--resume','goal-thread'],'resumeMismatch');
    assert.equal(r.status,2,r.stderr);
    assert.match(r.stderr,/different objective or budget/);
    assert.equal(r.requests.some(x=>x.method==='thread/resume'),false);
    assert.deepEqual(r.events, []);
  });

  for (const state of ['paused','blocked','budgetLimited','usageLimited']) {
    it('refuses to replace an existing non-active goal: '+state, () => {
      const r = invoke(['--model','luna','--goal','--resume','goal-thread'], 'resumeState:'+state);
      assert.equal(r.status,2,r.stderr);
      assert.match(r.stderr, new RegExp('existing '+state+' goal'));
      assert.equal(r.requests.some(x=>['thread/resume','thread/goal/set'].includes(x.method)),false);
      assert.deepEqual(r.events, []);
    });
  }

  for (const [name,args,pattern] of [
    ['non-codex goal',['--model','opus','--goal'],/only by the codex provider/],
    ['non-codex budget',['--model','opus','--goal-budget','321'],/only by the codex provider/],
    ['budget without goal',['--model','luna','--goal-budget','321'],/requires --goal/],
    ['zero budget',['--model','luna','--goal','--goal-budget','0'],/positive safe integer/],
    ['fractional budget',['--model','luna','--goal','--goal-budget','1.5'],/positive safe integer/],
    ['invalid budget',['--model','luna','--goal','--goal-budget','banana'],/positive safe integer/],
    ['unsafe budget',['--model','luna','--goal','--goal-budget','9007199254740992'],/positive safe integer/],
    ['goal with fallback',['--model','luna','--goal','--fallback','opus'],/--fallback is not supported/],
    ['goal with second opinion',['--model','luna','--goal','--second-opinion','opus'],/--second-opinion is not supported/],
    ['goal with dry-run',['--model','luna','--goal','--dry-run'],/--dry-run is not supported/],
    ['saver mode with goal',['mode','on','--goal','--fallback','luna'],/--fallback is not supported/],
    ['saver mode with goal budget',['mode','on','--goal-budget','321'],/only supported for model calls/],
    ['teach dry-run with goal',['teach','--goal','--dry-run'],/--dry-run is not supported/],
    ['goal with schema',['--model','luna','--goal','--schema','schema.json'],/--schema is not supported/],
  ]) {
    it('refuses '+name+' before spawning',()=>{
      const r=invoke(args);
      assert.equal(r.status,1,r.stderr);
      assert.match(r.stderr,pattern);
      assert.deepEqual(r.requests,[]);
    });
  }

  for (const scenario of ['rpcError','exit','invalidJSON','missing','badObjective','badBudget','badThread','badStatus']) {
    it('fails closed on goal creation: '+scenario,()=>{
      const r=invoke(['--model','luna','--goal','--goal-budget','321'],scenario);
      assert.equal(r.status,2,r.stderr);
      assert.match(r.stderr,/Codex goal:/);
      assert.equal(r.requests.filter(x=>x.argv).length,1);
      assert.equal(r.requests[0].argv[0],'app-server');
      assert.deepEqual(r.events,[], 'unconfirmed goal must not emit any lifecycle evidence');
      assert.equal(r.stdout,'');
    });
  }

  it('does not claim completion when final get disagrees',()=>{
    const r=invoke(['--model','luna','--goal'],'badFinal');
    assert.equal(r.status,2,r.stderr);
    assert.match(r.stderr,/thread\/goal\/get did not confirm/);
    assert.equal(r.events.some(x=>x.event==='codex.goal.completed'),false);
  });

  it('reports the real budget-limited state, not completion',()=>{
    const r=invoke(['--model','luna','--goal','--goal-budget','321'],'budgetLimited');
    assert.equal(r.status,2,r.stderr);
    assert.equal(r.events.at(-1).event,'codex.goal.budget_limited');
    assert.equal(r.events.at(-1).status,'budgetLimited');
    assert.equal(r.events.at(-1).final,true);
  });

  it('reports a failed turn with the state actually returned',()=>{
    const r=invoke(['--model','luna','--goal'],'turnFailed');
    assert.equal(r.status,2,r.stderr);
    assert.match(r.stderr,/model failed/);
    assert.equal(r.events.at(-1).status,'active');
    assert.equal(r.events.at(-1).source,'thread/goal/get');
  });

  it('fails when the goal is cleared',()=>{
    const r=invoke(['--model','luna','--goal'],'cleared');
    assert.equal(r.status,2,r.stderr);
    assert.match(r.stderr,/goal was cleared/);
    assert.equal(r.events.at(-1).status,'cleared');
    assert.equal(r.events.at(-1).final,true);
  });

  it('kills a completed app-server without rearming the idle watchdog', async () => {
    const r = await lifecycle(['--model','luna','--goal','--idle-timeout','10000'], 'success', { expected: 0 });
    assert.equal(r.events.at(-1).event,'codex.goal.completed');
  });

  it('kills a stubborn app-server and its subprocess on creation error', async () => {
    const r = await lifecycle(['--model','luna','--goal'], 'rpcError', { expected: 2 });
    assert.match(r.stderr, /goal method not found/);
    assert.deepEqual(r.events, []);
  });

  it('kills a hanging goal at the explicit timeout and reports last known state', async () => {
    const r = await lifecycle(['--model','luna','--goal','--timeout','2000'], 'timeout', { expected: 2 });
    assert.equal(r.status,2,r.stderr);
    assert.match(r.stderr,/timed out after 2000ms/);
    assert.equal(r.events[0].event,'codex.goal.created');
    assert.equal(r.events.at(-1).status,'active');
    assert.equal(r.events.at(-1).final,false);
  });

  it('kills a hanging goal and its subprocess at the explicit idle timeout', async () => {
    const r = await lifecycle(['--model','luna','--goal','--idle-timeout','1000'], 'timeout', { expected: 2 });
    assert.match(r.stderr,/no output for 1000ms/);
    assert.equal(r.events[0].event,'codex.goal.created');
  });

  for (const [signal, expected] of [['SIGINT',130], ['SIGTERM',143]]) {
    it('kills a live goal and its subprocess when CLI receives '+signal, async () => {
      // No timeout flags: neither watchdog should fire during a quiet active goal.
      await lifecycle(['--model','luna','--goal'], 'timeout', { signal, expected,
        beforeSignal: async (_cli, server, worker, getExit) => {
          await sleep(400);
          assert.equal(getExit(), undefined, 'goal must not have an implicit timeout');
          assert.equal(gone(server), false);
          assert.equal(gone(worker), false);
        },
      });
    });
  }

  it('also validates the library capability entry point',()=>{
    assert.match(capabilityError('opus',{goal:true}),/codex/);
    assert.match(capabilityError('luna',{goalBudget:321}),/requires --goal/);
    assert.match(capabilityError('luna',{goal:true,goalBudget:0}),/positive/);
    assert.equal(capabilityError('luna',{goal:true,goalBudget:321}),null);
  });
});
