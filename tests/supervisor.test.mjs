import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AutomationError } from '../core/errors.mjs';
import { readPrivateJson, writePrivateJson } from '../core/private-state.mjs';
import { defaultSupervisorPaths, invokeTarget, runSupervisor, supervisorStatus, validateConfig } from '../supervisor/manager.mjs';
import { installSupervisorLaunchAgent, renderSupervisorLaunchAgent, supervisorMain, watchSupervisor } from '../supervisor/cli.mjs';

const START = Date.parse('2026-11-03T12:00:00.000Z');
const FINGERPRINT = 'a'.repeat(64);
const PROOF = { receipt: 'confirmed-result' };

function fixture(t) {
  const appDir = mkdtempSync(path.join(os.tmpdir(), 'supervisor-'));
  t.after(() => rmSync(appDir, { recursive: true, force: true }));
  const paths = Object.fromEntries(['config', 'state', 'health'].map((key) => [`${key}Path`, path.join(appDir, `${key}.json`)]));
  Object.assign(paths, { appDir, lockPath: path.join(appDir, 'run.lock'), watchLockPath: path.join(appDir, 'watch.lock'),
    stdoutPath: path.join(appDir, 'stdout.log'), stderrPath: path.join(appDir, 'stderr.log'), plistPath: path.join(appDir, 'agent.plist') });
  const config = { schemaVersion: 1, intervalSeconds: 60, maxAttempts: 2, recoveryTimeoutSeconds: 2700,
    targets: [{ id: 'client-flows', command: [process.execPath, path.join(appDir, 'adapter.mjs')], cwd: appDir, timeoutSeconds: 90 }] };
  writeFileSync(config.targets[0].command[1], 'process.stdout.write(JSON.stringify({schemaVersion:1,items:[]}));\n');
  writePrivateJson(paths.configPath, config);
  let time = START;
  const now = () => time;
  const advance = (seconds) => { time += seconds * 1000; };
  const item = (overrides = {}) => ({ id: 'job:1', fingerprint: FINGERPRINT, status: 'failed', code: 'JOB_FAILED',
    recoverable: true, updatedAt: new Date(time).toISOString(), ...overrides });
  const inspect = (...items) => ({ schemaVersion: 1, items });
  const state = () => readPrivateJson(paths.statePath, 'TEST_STATE');
  return { paths, config, now, advance, item, inspect, state };
}

test('a durable intent precedes dispatch; complete receipts dedupe lagging failure and changed fingerprints', async (t) => {
  const f = fixture(t);
  const calls = [];
  const invoke = async (_target, request) => {
    calls.push(request.operation);
    if (request.operation === 'inspect') return f.inspect(f.item({ fingerprint: calls.length > 2 ? 'b'.repeat(64) : FINGERPRINT }));
    const record = f.state().incidents[0];
    assert.equal(record.phase, 'intent');
    assert.equal(record.attempts, 1);
    assert.equal(record.attemptId, request.attemptId);
    assert.equal(request.deadlineAt, record.deadlineAt);
    return { status: 'complete', proof: PROOF };
  };
  await runSupervisor({ ...f, invoke });
  await runSupervisor({ ...f, invoke });
  assert.deepEqual(calls, ['inspect', 'recover', 'inspect']);
  assert.equal(f.state().incidents[0].phase, 'complete');
  assert.equal(supervisorStatus(f.paths, { now: f.now }).completedCount, 1);
  const statusText = JSON.stringify(supervisorStatus(f.paths, { now: f.now }));
  assert.equal(statusText.includes('job:1'), false);
  assert.equal(statusText.includes('confirmed-result'), false);
  assert.equal(statusText.includes(FINGERPRINT), false);
  assert.equal(statSync(f.paths.statePath).mode & 0o777, 0o600);
});

test('overlapping runs cannot inspect or dispatch twice', async (t) => {
  const f = fixture(t);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  let recoveries = 0;
  const invoke = async (_target, request) => {
    if (request.operation === 'inspect') { entered(); await gate; return f.inspect(f.item()); }
    recoveries++;
    return { status: 'running' };
  };
  const first = runSupervisor({ ...f, invoke });
  await started;
  await assert.rejects(runSupervisor({ ...f, invoke }), { code: 'SUPERVISOR_BUSY' });
  release();
  await first;
  assert.equal(recoveries, 1);
  assert.equal(existsSync(f.paths.lockPath), false);
});

test('lost replies before or after effects and interrupted intents require verification before any replay', async (t) => {
  for (const effectHappened of [false, true]) {
    const f = fixture(t);
    const calls = [];
    const invoke = async (_target, request) => {
      calls.push(request.operation);
      if (request.operation === 'inspect') return f.inspect(f.item());
      if (request.operation === 'recover') throw new AutomationError('TARGET_TIMEOUT', 'source text must not escape');
      return effectHappened ? { status: 'complete', proof: PROOF } : { status: 'retryable', code: 'NO_EFFECT' };
    };
    await runSupervisor({ ...f, invoke });
    assert.equal(f.state().incidents[0].phase, 'uncertain');
    // A process killed after persisting intent has the same conservative recovery path.
    const interrupted = f.state();
    interrupted.incidents[0].phase = 'intent';
    writePrivateJson(f.paths.statePath, interrupted);
    await runSupervisor({ ...f, invoke });
    assert.deepEqual(calls, ['inspect', 'recover', 'inspect', 'verify']);
    assert.equal(f.state().incidents[0].phase, effectHappened ? 'complete' : 'retryable');
  }
});

test('running and uncertain recoveries verify repeatedly without another recover call', async (t) => {
  const f = fixture(t);
  const calls = [];
  const invoke = async (_target, request) => {
    calls.push(request.operation);
    if (request.operation === 'inspect') return f.inspect(f.item());
    assert.equal(request.deadlineAt, f.state().incidents[0].deadlineAt);
    return { status: request.operation === 'recover' ? 'running' : 'uncertain', code: 'CHECK_PENDING' };
  };
  await runSupervisor({ ...f, invoke });
  f.advance(120);
  await runSupervisor({ ...f, invoke });
  await runSupervisor({ ...f, invoke });
  assert.deepEqual(calls, ['inspect', 'recover', 'inspect', 'verify', 'inspect', 'verify']);
});

test('source-uncertain incidents retain verification custody after running or non-quiescent blocked verification', async (t) => {
  for (const verificationStatus of ['running', 'blocked']) {
    const f = fixture(t);
    const calls = [];
    let inspections = 0;
    let retryable = false;
    const invoke = async (_target, request) => {
      calls.push(request.operation);
      if (request.operation === 'inspect') return f.inspect(f.item({ status: ++inspections === 1 ? 'uncertain' : 'failed' }));
      if (request.operation === 'verify') return { status: retryable ? 'retryable' : verificationStatus };
      return { status: 'running' };
    };
    await runSupervisor({ ...f, invoke });
    assert.equal(f.state().incidents[0].attempts, 0);
    await runSupervisor({ ...f, invoke });
    assert.deepEqual(calls, ['inspect', 'verify', 'inspect', 'verify']);
    assert.equal(f.state().incidents[0].attempts, 0);
    retryable = true;
    await runSupervisor({ ...f, invoke });
    assert.deepEqual(calls.slice(-3), ['inspect', 'verify', 'recover']);
    assert.equal(f.state().incidents[0].attempts, 1);
  }
});

test('restart from the durable pre-verification checkpoint cannot recover after a failed or malformed verifier', async (t) => {
  for (const malformed of [false, true]) {
    const f = fixture(t);
    await runSupervisor({ ...f, invoke: async (_target, request) => request.operation === 'inspect'
      ? f.inspect(f.item(), f.item({ id: 'job:2' })) : { status: 'complete', proof: PROOF } });
    let checkpoint;
    await runSupervisor({ ...f, invoke: async (_target, request) => {
      if (request.operation === 'inspect') return f.inspect();
      assert.equal(request.operation, 'verify');
      checkpoint = f.state();
      const queued = checkpoint.incidents.find((record) => record.id === 'job:2');
      assert.equal(queued.phase, 'queued');
      assert.equal(queued.attempts, 0);
      assert.equal(queued.verificationRequired, true);
      return { status: 'running' };
    } });
    // Restore exactly the last durable image a crash before the verifier reply leaves.
    writePrivateJson(f.paths.statePath, checkpoint);
    const calls = [];
    await runSupervisor({ ...f, invoke: async (_target, request) => {
      calls.push(request.operation);
      if (request.operation === 'inspect') return f.inspect(f.item({ id: 'job:2' }));
      if (request.operation === 'verify') {
        if (malformed) return { status: 'complete' };
        throw new AutomationError('SUPERVISOR_COMMAND_TIMEOUT', 'Verifier reply lost.');
      }
      return { status: 'running' };
    } });
    assert.deepEqual(calls, ['inspect', 'verify']);
    const record = f.state().incidents.find((entry) => entry.id === 'job:2');
    assert.equal(record.phase, 'uncertain');
    assert.equal(record.attempts, 0);
    assert.equal(record.verificationRequired, true);
  }
});

test('attempt budget, finite backoff and fixed deadline survive restart and fingerprint changes', async (t) => {
  const f = fixture(t);
  let recoveries = 0;
  const invoke = async (_target, request) => {
    if (request.operation === 'inspect') return f.inspect(f.item({ fingerprint: recoveries ? 'b'.repeat(64) : FINGERPRINT }));
    if (request.operation === 'recover') { recoveries++; return { status: 'running' }; }
    return { status: 'retryable' };
  };
  await runSupervisor({ ...f, invoke });
  const original = f.state().incidents[0];
  await runSupervisor({ ...f, invoke });
  assert.equal(recoveries, 1);
  f.advance(60);
  await runSupervisor({ ...f, invoke });
  assert.equal(recoveries, 2);
  f.advance(120);
  await runSupervisor({ ...f, invoke });
  assert.equal(recoveries, 2);
  const record = f.state().incidents[0];
  assert.equal(record.phase, 'exhausted');
  assert.equal(record.deadlineAt, original.deadlineAt);
  assert.equal(record.failureFingerprint, FINGERPRINT);
  assert.equal(record.fingerprint, 'b'.repeat(64));

  const late = fixture(t);
  let lateRecoveries = 0;
  let resolved = false;
  const lateInvoke = async (_target, request) => {
    if (request.operation === 'inspect') return late.inspect(late.item());
    if (request.operation === 'recover') { lateRecoveries++; return { status: 'running' }; }
    return resolved ? { status: 'complete', proof: PROOF } : { status: 'retryable' };
  };
  await runSupervisor({ ...late, invoke: lateInvoke });
  late.advance(2701);
  await runSupervisor({ ...late, invoke: lateInvoke });
  assert.equal(late.state().incidents[0].phase, 'expired');
  assert.equal(lateRecoveries, 1);
  resolved = true;
  await runSupervisor({ ...late, invoke: lateInvoke });
  assert.equal(late.state().incidents[0].phase, 'complete');
  assert.equal(lateRecoveries, 1);
});

test('a missing item is explicitly verified, and per-target recovery remains serialized', async (t) => {
  const f = fixture(t);
  const calls = [];
  let empty = false;
  let finish = false;
  const invoke = async (_target, request) => {
    calls.push([request.operation, request.id]);
    if (request.operation === 'inspect') return empty ? f.inspect() : f.inspect(f.item(), f.item({ id: 'job:2' }));
    if (request.operation === 'recover') return { status: 'running' };
    return finish ? { status: 'complete', proof: PROOF } : { status: 'running' };
  };
  await runSupervisor({ ...f, invoke });
  empty = true;
  f.advance(120);
  await runSupervisor({ ...f, invoke });
  assert.deepEqual(calls.slice(-2), [['inspect', undefined], ['verify', 'job:1']]);
  assert.equal(f.state().incidents.find((record) => record.id === 'job:2').attempts, 0);
  finish = true;
  await runSupervisor({ ...f, invoke });
  empty = false;
  await runSupervisor({ ...f, invoke });
  assert.deepEqual(calls.at(-1), ['recover', 'job:2']);
});

test('a queued incident disappearing before dispatch is verified instead of forgotten', async (t) => {
  const f = fixture(t);
  let round = 0;
  const calls = [];
  const invoke = async (_target, request) => {
    calls.push([request.operation, request.id]);
    if (request.operation === 'inspect') {
      round++;
      return round === 1 ? f.inspect(f.item(), f.item({ id: 'job:2' })) : f.inspect();
    }
    return { status: 'complete', proof: PROOF };
  };
  await runSupervisor({ ...f, invoke });
  await runSupervisor({ ...f, invoke });
  assert.deepEqual(calls, [['inspect', undefined], ['recover', 'job:1'], ['inspect', undefined], ['verify', 'job:2']]);
  assert.equal(f.state().incidents.find((record) => record.id === 'job:2').attempts, 0);
  assert.equal(f.state().incidents.find((record) => record.id === 'job:2').phase, 'complete');
});

test('deadline expiration is visible while a worker still runs and verification can close it later', async (t) => {
  const f = fixture(t);
  let recoveries = 0;
  const invoke = async (_target, request) => {
    if (request.operation === 'inspect') return f.inspect(f.item());
    if (request.operation === 'recover') recoveries++;
    return { status: 'running' };
  };
  await runSupervisor({ ...f, invoke });
  f.advance(2701);
  const status = await runSupervisor({ ...f, invoke });
  assert.equal(f.state().incidents[0].phase, 'expired');
  assert.equal(status.status, 'blocked');
  assert.equal(recoveries, 1);
});

test('only a verified blocked quiescent outcome releases the target slot without replaying the held item', async (t) => {
  const f = fixture(t);
  const calls = [];
  let safe = false;
  let staleRunning = false;
  const invoke = async (_target, request) => {
    calls.push([request.operation, request.id]);
    if (request.operation === 'inspect') return f.inspect(f.item({ status: staleRunning ? 'running' : 'failed' }), f.item({ id: 'job:2' }));
    if (request.operation === 'recover') return { status: 'blocked', quiescent: true, code: 'HUMAN_REQUIRED' };
    return safe ? { status: 'blocked', quiescent: true, code: 'HUMAN_REQUIRED' } : { status: 'uncertain', quiescent: false };
  };
  await runSupervisor({ ...f, invoke });
  assert.equal(f.state().incidents[0].quiescent, false);
  await runSupervisor({ ...f, invoke });
  assert.equal(calls.some(([operation, id]) => operation === 'recover' && id === 'job:2'), false);
  safe = true;
  await runSupervisor({ ...f, invoke });
  assert.equal(f.state().incidents[0].quiescent, true);
  await runSupervisor({ ...f, invoke });
  assert.deepEqual(calls.at(-1), ['recover', 'job:2']);
  assert.equal(calls.filter(([operation, id]) => operation === 'recover' && id === 'job:1').length, 1);
  const status = supervisorStatus(f.paths, { now: f.now });
  assert.equal(status.heldCount, 1);
  assert.equal(status.status, 'blocked');
  staleRunning = true;
  await runSupervisor({ ...f, invoke });
  assert.deepEqual(calls.at(-1), ['verify', 'job:2']);
  assert.equal(f.state().incidents[0].quiescent, true);
});

test('complete and superseded require bounded explicit proof; malformed output cannot authorize recovery', async (t) => {
  for (const response of [{ status: 'complete' }, { status: 'superseded', proof: {} }, { status: 'complete', proof: { huge: 'x'.repeat(9000) } }]) {
    const f = fixture(t);
    await runSupervisor({ ...f, invoke: async (_target, request) => request.operation === 'inspect' ? f.inspect(f.item()) : response });
    assert.equal(f.state().incidents[0].phase, 'uncertain');
    assert.equal(f.state().incidents[0].code, 'SUPERVISOR_RESPONSE_INVALID');
  }
  const f = fixture(t);
  let calls = 0;
  const result = await runSupervisor({ ...f, invoke: async () => { calls++; return f.inspect(f.item(), f.item()); } });
  assert.equal(calls, 1);
  assert.equal(result.healthy, false);
  assert.equal(result.targets[0].lastErrorCode, 'SUPERVISOR_RESPONSE_INVALID');
  assert.equal(f.state().incidents.length, 0);
  const injectedCode = await runSupervisor({ ...f, invoke: async () => f.inspect(f.item({ code: 'JOB_FAILED\n' })) });
  assert.equal(injectedCode.targets[0].lastErrorCode, 'SUPERVISOR_RESPONSE_INVALID');
});

test('source uncertainty reconciles before first dispatch and a retryable recover response never replays directly', async (t) => {
  const f = fixture(t);
  const calls = [];
  const invoke = async (_target, request) => {
    calls.push(request.operation);
    if (request.operation === 'inspect') return f.inspect(f.item({ status: 'uncertain' }));
    return { status: 'retryable' };
  };
  await runSupervisor({ ...f, invoke });
  assert.deepEqual(calls, ['inspect', 'verify', 'recover']);
  f.advance(60);
  await runSupervisor({ ...f, invoke });
  assert.deepEqual(calls.slice(-3), ['inspect', 'verify', 'recover']);
  assert.equal(f.state().incidents[0].attempts, 2);
});

test('command boundary uses bounded stdin, literal args, explicit JSON and finite child timeout', async (t) => {
  const f = fixture(t);
  const script = f.config.targets[0].command[1];
  const literal = '$(touch MUST_NOT_EXIST); source-text';
  writeFileSync(script, `let input='';for await(const part of process.stdin)input+=part;process.stdout.write(JSON.stringify({status:'complete',proof:{argument:process.argv[2],request:JSON.parse(input)}}));`);
  const target = { ...f.config.targets[0], command: [process.execPath, script, literal] };
  const result = await invokeTarget(target, { operation: 'verify', id: 'job:1', fingerprint: FINGERPRINT,
    deadlineAt: new Date(START + 2700000).toISOString() });
  assert.equal(result.proof.argument, literal);
  assert.equal(result.proof.request.operation, 'verify');
  assert.equal(result.proof.request.deadlineAt, new Date(START + 2700000).toISOString());
  await assert.rejects(invokeTarget(target, { operation: 'verify', id: 'job:1', fingerprint: FINGERPRINT }), { code: 'SUPERVISOR_REQUEST_INVALID' });
  assert.equal(existsSync(path.join(f.paths.appDir, 'MUST_NOT_EXIST')), false);
  writeFileSync(script, `process.stdout.write('x'.repeat(300000));`);
  await assert.rejects(invokeTarget(target, { operation: 'inspect' }), { code: 'SUPERVISOR_OUTPUT_LIMIT' });
  writeFileSync(script, `process.stderr.write('secret source text');process.exit(2);`);
  await assert.rejects(invokeTarget(target, { operation: 'inspect' }), (error) => error.code === 'SUPERVISOR_COMMAND_FAILED' && !error.message.includes('secret'));
  writeFileSync(script, `setInterval(()=>{},1000);`);
  await assert.rejects(invokeTarget({ ...target, timeoutSeconds: 1 }, { operation: 'inspect' }), { code: 'SUPERVISOR_COMMAND_TIMEOUT' });
  await assert.rejects(invokeTarget(target, { operation: 'verify', id: 'untrusted\ninput', fingerprint: FINGERPRINT,
    deadlineAt: new Date(START + 2700000).toISOString() }), { code: 'SUPERVISOR_REQUEST_INVALID' });
});

test('a real target that commits an effect then loses its reply is verified and never dispatched again', async (t) => {
  const f = fixture(t);
  const effectPath = path.join(f.paths.appDir, 'effect.json');
  writeFileSync(f.config.targets[0].command[1], `
    import {existsSync,readFileSync,writeFileSync} from 'node:fs';
    let input='';for await(const part of process.stdin)input+=part;
    const request=JSON.parse(input), file=${JSON.stringify(effectPath)};
    if(request.operation==='inspect'){
      process.stdout.write(JSON.stringify({schemaVersion:1,items:[${JSON.stringify(f.item())}]}));
    }else if(request.operation==='recover'){
      if(existsSync(file))process.exit(9);
      writeFileSync(file,JSON.stringify(request));
      process.exit(2);
    }else{
      const original=JSON.parse(readFileSync(file,'utf8'));
      if(original.attemptId!==request.attemptId||original.deadlineAt!==request.deadlineAt)process.exit(8);
      process.stdout.write(JSON.stringify({status:'complete',proof:{receipt:'actual-effect'}}));
    }
  `);
  await runSupervisor({ paths: f.paths, now: f.now });
  assert.equal(f.state().incidents[0].phase, 'uncertain');
  assert.equal(JSON.parse(readFileSync(effectPath)).deadlineAt, f.state().incidents[0].deadlineAt);
  await runSupervisor({ paths: f.paths, now: f.now });
  await runSupervisor({ paths: f.paths, now: f.now });
  assert.equal(f.state().incidents[0].phase, 'complete');
  assert.equal(f.state().incidents[0].attempts, 1);
});

test('configuration and private state fail closed on unsafe shapes and changed outstanding command bindings', async (t) => {
  const f = fixture(t);
  for (const change of [{ targets: [{ ...f.config.targets[0], command: 'node adapter' }] }, { maxAttempts: 3 },
    { targets: [{ ...f.config.targets[0], command: ['relative-node'] }] }, { targets: [f.config.targets[0], f.config.targets[0]] },
    { targets: [{ ...f.config.targets[0], id: 'project\n' }] }, { extra: true }]) {
    assert.throws(() => validateConfig({ ...f.config, ...change }), { code: 'SUPERVISOR_CONFIG_INVALID' });
  }
  await runSupervisor({ ...f, invoke: async (_target, request) => request.operation === 'inspect' ? f.inspect(f.item()) : { status: 'running' } });
  const changed = { ...f.config, targets: [{ ...f.config.targets[0], command: [process.execPath, '/different.mjs'] }] };
  await assert.rejects(runSupervisor({ ...f, config: changed, invoke: async () => assert.fail('changed command must not run') }), { code: 'SUPERVISOR_TARGET_CHANGED' });
});

test('state capacity uses the exact pretty JSON bytes and fails before dispatch without corrupting retained receipts', async (t) => {
  const f = fixture(t);
  const proof = { receipt: 'x'.repeat(7800) };
  await runSupervisor({ ...f, invoke: async () => f.inspect(f.item({ status: 'complete', proof })) });
  const initial = f.state(), original = initial.incidents[0];
  const record = (index) => {
    const id = `job:${String(index).padStart(4, '0')}`;
    return { ...original, id, key: createHash('sha256').update(`${original.targetId}\0${id}`).digest('hex') };
  };
  const state = (count) => ({ ...initial, incidents: Array.from({ length: count }, (_, i) => record(i)) });
  const bytes = (value) => Buffer.byteLength(`${JSON.stringify(value, null, 2)}\n`);
  const maximum = 8 * 1024 * 1024;
  const first = bytes(state(1)), increment = bytes(state(2)) - first;
  const count = 1 + Math.floor((maximum - first) / increment);
  const retained = state(count);
  assert(bytes(retained) <= maximum);
  assert(bytes(state(count + 1)) > maximum);
  assert(Buffer.byteLength(JSON.stringify(state(count + 1))) < maximum);
  writePrivateJson(f.paths.statePath, retained);
  let dispatches = 0;
  await assert.rejects(runSupervisor({ ...f, invoke: async (_target, request) => {
    if (request.operation === 'recover') { dispatches++; return { status: 'running' }; }
    return f.inspect(f.item({ id: 'new-completion', status: 'complete', proof }), f.item({ id: 'new-failure' }));
  } }), { code: 'SUPERVISOR_STATE_LIMIT' });
  assert.equal(dispatches, 0);
  assert.equal(statSync(f.paths.statePath).size, bytes(retained));
  assert.equal(supervisorStatus(f.paths, { now: f.now }).completedCount, count);
});

test('empty polling is healthy, has no AI dependency, and status/logs omit source identifiers and proof', async (t) => {
  const f = fixture(t);
  let calls = 0;
  const result = await runSupervisor({ ...f, invoke: async (_target, request) => { calls++; assert.equal(request.operation, 'inspect'); return f.inspect(); } });
  assert.equal(calls, 1);
  assert.equal(result.healthy, true);
  assert.equal(result.status, 'idle');
  assert.equal(result.incidentCount, 0);
  assert.equal(JSON.stringify(result).includes('job:1'), false);
  f.config.targets = [];
  const empty = await runSupervisor({ ...f, invoke: async () => assert.fail('empty config must invoke nothing') });
  assert.equal(empty.healthy, true);
});

test('adding a target cannot inherit an earlier healthy heartbeat', async (t) => {
  const f = fixture(t);
  await runSupervisor({ ...f, invoke: async () => f.inspect(f.item({ status: 'complete', recoverable: false,
    updatedAt: '2026-11-03T12:00:00+00:00', proof: PROOF })) });
  writePrivateJson(f.paths.configPath, { ...f.config, targets: [...f.config.targets, { ...f.config.targets[0], id: 'another-project' }] });
  assert.equal(supervisorStatus(f.paths, { now: f.now }).healthy, false);
});

test('CLI configure is private and explicit, doctor is read-only, watch stops and installation is static', async (t) => {
  const f = fixture(t);
  rmSync(f.paths.configPath);
  const output = [];
  const options = { paths: f.paths, readInput: () => f.config, write: (value) => output.push(value) };
  await supervisorMain(['configure'], options);
  assert.equal(statSync(f.paths.configPath).mode & 0o777, 0o600);
  await assert.rejects(supervisorMain(['configure'], options), { code: 'SUPERVISOR_ALREADY_CONFIGURED' });
  await supervisorMain(['doctor'], options);
  assert.equal(existsSync(f.paths.statePath), false);
  const controller = new AbortController();
  await watchSupervisor({ paths: f.paths, signal: controller.signal, write: (value) => output.push(value),
    sleep: async () => controller.abort() });
  assert.equal(existsSync(f.paths.healthPath), true);
  assert.equal(existsSync(f.paths.watchLockPath), false);
  const plist = renderSupervisorLaunchAgent({ nodePath: process.execPath, scriptPath: '/repo/bin/local-automation.mjs',
    repositoryRoot: '/repo', stdoutPath: '/private/stdout.log', stderrPath: '/private/stderr.log' });
  assert.match(plist, /org\.localautomation\.local-automation\.supervisor/);
  assert.match(plist, /<string>supervisor<\/string><string>watch<\/string>/);
  assert.equal(plist.includes('client-flows'), false);
  const launchCalls = [];
  const installed = await installSupervisorLaunchAgent(f.paths, { uid: 501, launchctl: (args) => {
    launchCalls.push(args);
    return { status: args[0] === 'print' && launchCalls.length === 1 ? 1 : 0 };
  }, pause() {} });
  assert.equal(installed.code, 'SUPERVISOR_INSTALLED');
  assert(launchCalls.some((args) => args[0] === 'bootstrap'));
  assert.equal(statSync(f.paths.stdoutPath).mode & 0o777, 0o600);
  assert.equal(statSync(f.paths.stderrPath).mode & 0o777, 0o600);
  assert(readFileSync(f.paths.plistPath, 'utf8').includes('<string>supervisor</string><string>watch</string>'));
  const defaultPaths = defaultSupervisorPaths();
  assert.equal(defaultPaths.appDir, path.join(os.userInfo().homedir, 'Library', 'Application Support', 'Local Automation', 'supervisor'));
  const cli = path.resolve('bin/local-automation.mjs');
  const unknown = spawnSync(process.execPath, [cli, 'supervisor', 'unknown'], { encoding: 'utf8' });
  assert.equal(unknown.status, 1);
  assert.equal(JSON.parse(unknown.stdout).code, 'SUPERVISOR_COMMAND_INVALID');
});

test('every checkpoint stays readable while replacing a full set of targets', async (t) => {
  const f = fixture(t);
  const target = f.config.targets[0];
  f.config.targets = Array.from({ length: 64 }, (_, i) => ({ ...target, id: 'old-' + i }));
  await runSupervisor({ ...f, invoke: async () => f.inspect() });
  f.config.targets = [target, { ...target, id: 'second' }];
  let checkpoint;
  await runSupervisor({ ...f, invoke: async ({ id }) => {
    if (id === 'second') checkpoint = f.state();
    return f.inspect();
  } });
  assert.deepEqual(checkpoint.targets.map(t => t.id), [target.id]);
});
