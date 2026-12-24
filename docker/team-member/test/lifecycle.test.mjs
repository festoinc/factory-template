import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadConfig } from '../dist/config.js';
import { TaskStore } from '../dist/db.js';
import { startServer } from '../dist/server.js';
import { canonicalRoleDigest as workerCanonical } from '../dist/document-service.js';
import { renderEffectiveAgentsMd as workerRender } from '../dist/documents.js';
import {
  canonicalRoleDigest as installerCanonical,
  renderEffectiveAgentsMd as installerRender,
  roleDigest,
  documentRevision,
} from '../../../tools/install/role.mjs';
import { normalizeRoleText as workerNormalize } from '../dist/documents.js';
import { normalizeRoleText as installerNormalize } from '../../../tools/install/role.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST_CONTROL = path.join(HERE, '..', 'dist', 'control.js');
const TOKEN = 'lifecycle-test-token';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-member-lifecycle-'));
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return root;
}

function configFor(root, extra = {}) {
  return loadConfig({
    DATA_DIR: path.join(root, 'data'),
    WORKSPACE: path.join(root, 'workspace'),
    API_TOKEN: TOKEN,
    PROVIDER: 'anthropic',
    MODEL: 'claude-sonnet-4-6',
    PLAYWRIGHT: extra.PLAYWRIGHT || '0',
    ...extra,
  });
}

async function api(baseUrl, pathname, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.token !== false && options.token !== undefined) {
    headers.Authorization = `Bearer ${options.token}`;
  } else if (options.token === undefined) {
    headers.Authorization = `Bearer ${TOKEN}`;
  }
  let body;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: options.method || 'GET',
    headers,
    body,
    signal: AbortSignal.timeout(15000),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* text only */ }
  return { status: response.status, headers: response.headers, text, json };
}

async function waitFor(fn, timeoutMs = 5000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function controlSocket(socketPath, request) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const chunks = [];
    socket.on('connect', () => {
      socket.write(`${JSON.stringify(request)}\n`);
      socket.end();
    });
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(JSON.parse(text.split('\n').find((line) => line.length > 0)));
      } catch (error) {
        reject(error);
      }
    });
    socket.on('error', reject);
  });
}

class FakeRunner {
  constructor(db) {
    this.db = db;
    this.gates = new Map();
    this.started = [];
    this.sessionRequests = 0;
    this.rolesAtStart = new Map();
  }

  async initialize() {}
  async isModelReady() { return true; }
  async getSessionId() {
    this.sessionRequests += 1;
    let id = this.db.getMeta('pi_session_id');
    if (!id) {
      id = `session-${this.sessionRequests}`;
      this.db.setMeta('pi_session_id', id);
    }
    return id;
  }
  async resetSession() { return 'reset-session'; }
  async dispose() {}
  async runTask(context) {
    const agentPath = path.join(this.config.agentDir, 'AGENTS.md');
    const role = fs.existsSync(agentPath) ? fs.readFileSync(agentPath, 'utf8') : null;
    this.started.push({ taskId: context.taskId, message: context.message, role });
    this.rolesAtStart.set(context.taskId, role);
    const gate = this.gates.get(context.message) || this.gates.get('*');
    if (gate) await gate;
    return { finalText: `done:${context.message}` };
  }
}

async function start(root, options = {}) {
  const config = options.config || configFor(root, options.env || {});
  const db = new TaskStore(config.dbPath);
  const runner = new FakeRunner(db);
  runner.config = config;
  if (options.runnerSetup) options.runnerSetup(runner, db);
  const started = await startServer({
    config,
    db,
    runner,
    host: '127.0.0.1',
    port: 0,
    logger: { info() {}, warn() {}, error() {} },
  });
  return { config, db, runner, server: started };
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

test('lifecycle inspection is side-effect free and status exposes admission state', async (t) => {
  const root = tempRoot(t);
  let instance = await start(root);
  t.after(async () => { if (instance) await instance.server.close(); });
  const lifecycle = await api(instance.server.url, '/api/v1/lifecycle');
  assert.equal(lifecycle.status, 200);
  assert.deepEqual(Object.keys(lifecycle.json).sort(), ['current_task_id', 'protocol', 'queued', 'revision', 'running', 'state'].sort());
  assert.equal(lifecycle.json.protocol, 1);
  assert.equal(lifecycle.json.state, 'ready');
  assert.equal(instance.runner.sessionRequests, 0, 'lifecycle read must not create a Pi session');

  const safeStatus = await api(instance.server.url, '/api/v1/status?readonly=1');
  assert.equal(safeStatus.status, 200);
  assert.equal(safeStatus.json.admission_state, 'ready');
  assert.equal(safeStatus.json.lifecycle_protocol, 1);
  assert.equal(safeStatus.json.session_id, null);
  assert.equal(instance.runner.sessionRequests, 0);

  const normalStatus = await api(instance.server.url, '/api/v1/status');
  assert.equal(normalStatus.status, 200);
  assert.equal(normalStatus.json.admission_state, 'ready');
  assert.equal(typeof normalStatus.json.session_id, 'string');

  const unauth = await api(instance.server.url, '/api/v1/lifecycle', { token: false });
  assert.equal(unauth.status, 401);
  const post = await api(instance.server.url, '/api/v1/lifecycle', { method: 'POST', body: {} });
  assert.equal(post.status, 405);
  // Ordinary member token cannot mutate lifecycle over public HTTP.
  const beginDrainPublic = await api(instance.server.url, '/api/v1/lifecycle/drain', { method: 'POST', body: {} });
  assert.equal(beginDrainPublic.status, 404);
});

test('local control socket enforces operation scoping and one-time held startup', async (t) => {
  const root = tempRoot(t);
  let instance = await start(root);
  t.after(async () => { if (instance) await instance.server.close(); });
  const socketPath = instance.config.lifecycleSocket;
  const op1 = 'op-test-one';
  const op2 = 'op-test-two';

  const begin = await controlSocket(socketPath, { action: 'begin-drain', operation_id: op1 });
  assert.equal(begin.ok, true);
  assert.equal(begin.body.state, 'draining');
  const beginAgain = await controlSocket(socketPath, { action: 'begin-drain', operation_id: op1 });
  assert.equal(beginAgain.ok, true);
  assert.equal(beginAgain.body.revision, begin.body.revision);
  const other = await controlSocket(socketPath, { action: 'begin-drain', operation_id: op2 });
  assert.equal(other.ok, false);
  assert.equal(other.status, 409);
  assert.equal(other.body.code, 'lifecycle_operation_mismatch');
  const wrongResume = await controlSocket(socketPath, { action: 'resume', operation_id: op2 });
  assert.equal(wrongResume.ok, false);
  const hold = await controlSocket(socketPath, { action: 'hold', operation_id: op1 });
  assert.equal(hold.ok, true);
  assert.equal(hold.body.state, 'held');
  const wrongHold = await controlSocket(socketPath, { action: 'hold', operation_id: op2 });
  assert.equal(wrongHold.ok, false);
  const resume = await controlSocket(socketPath, { action: 'resume', operation_id: op1 });
  assert.equal(resume.ok, true);
  assert.equal(resume.body.state, 'ready');

  // Fixed control CLI works over the same local socket.
  const cli = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [DIST_CONTROL], {
      env: { ...process.env, FACTORY_LIFECYCLE_SOCKET: socketPath },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify({ action: 'status' }));
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout.trim()).body.state, 'ready');

  await instance.server.close();
  instance = null;
  // Re-start with a startup-held operation: state is held before worker work.
  const held = await start(root, { env: { FACTORY_START_HELD_OPERATION: op2 } });
  instance = held;
  const statusHeld = await api(held.server.url, '/api/v1/lifecycle');
  assert.equal(statusHeld.json.state, 'held');
  // A held member cannot be claimed by a different operation.
  const claimOther = await controlSocket(held.config.lifecycleSocket, { action: 'claim', operation_id: op1 });
  assert.equal(claimOther.ok, false);
  const resumeHeld = await controlSocket(held.config.lifecycleSocket, { action: 'resume', operation_id: op2 });
  assert.equal(resumeHeld.ok, true);
  assert.equal(resumeHeld.body.state, 'ready');
  await held.server.close();
  instance = null;
  // Normal restart with the same environment does not reapply the completed hold.
  const normal = await start(root, { env: { FACTORY_START_HELD_OPERATION: op2 } });
  instance = normal;
  const statusNormal = await api(normal.server.url, '/api/v1/lifecycle');
  assert.equal(statusNormal.json.state, 'ready');
});

test('startup-held bootstrap is one-time across shared-data containers and rollback restarts', async (t) => {
  const root = tempRoot(t);
  let instance = null;
  t.after(async () => { if (instance) await instance.server.close(); });
  const opA = 'op-bootstrap-a';
  const opB = 'op-replacement-b';
  const opC = 'op-candidate-c';

  // Old bootstrap A starts held under opA and must close admission.
  instance = await start(root, { env: { FACTORY_START_HELD_OPERATION: opA } });
  assert.equal(instance.db.getLifecycle().state, 'held');
  assert.equal(instance.db.getLifecycle().operation_id, opA);
  const heldTask = await api(instance.server.url, '/api/v1/tasks', {
    method: 'POST',
    body: { message: 'rejected-while-held', idempotency_key: 'held-start' },
  });
  assert.equal(heldTask.status, 503);
  assert.equal(heldTask.json.code, 'member_held');
  const resumeA = await controlSocket(instance.config.lifecycleSocket, { action: 'resume', operation_id: opA });
  assert.equal(resumeA.ok, true);
  assert.equal(resumeA.body.state, 'ready');
  await instance.server.close();
  instance = null;

  // A queued task already in the shared SQLite database must survive replacement startup.
  const direct = new TaskStore(path.join(root, 'data', 'state.db'));
  direct.db.prepare("INSERT INTO tasks (id, message, status, created_at) VALUES (?, ?, 'queued', ?)")
    .run('tsk_preserved_bootstrap', 'preserved queued work', new Date().toISOString());
  direct.close();

  // Replacement B shares the data directory and starts held under opB.
  instance = await start(root, { env: { FACTORY_START_HELD_OPERATION: opB } });
  assert.equal(instance.db.getLifecycle().state, 'held');
  assert.equal(instance.db.getLifecycle().operation_id, opB);
  assert.equal(instance.db.getLifecycle().queued, 1);
  await sleep(250);
  assert.equal(instance.runner.started.length, 0, 'held replacement must not claim queued work');
  await instance.server.close();
  instance = null;

  // Rollback restarts old A while its stale env still names opA: it must boot,
  // keep opB's hold, and neither steal the hold nor process queued work.
  instance = await start(root, { env: { FACTORY_START_HELD_OPERATION: opA } });
  assert.equal(instance.db.getLifecycle().state, 'held');
  assert.equal(instance.db.getLifecycle().operation_id, opB);
  assert.equal(instance.db.getLifecycle().queued, 1);
  await sleep(250);
  assert.equal(instance.runner.started.length, 0, 'stale-env A must stay held under opB');
  const statusHeld = await controlSocket(instance.config.lifecycleSocket, { action: 'status' });
  assert.equal(statusHeld.body.state, 'held');
  assert.equal(statusHeld.body.operation_id, opB);
  const wrongClaim = await controlSocket(instance.config.lifecycleSocket, { action: 'claim', operation_id: opA });
  assert.equal(wrongClaim.ok, false);
  assert.equal(wrongClaim.body.code, 'lifecycle_operation_mismatch');
  const wrongDrain = await controlSocket(instance.config.lifecycleSocket, { action: 'begin-drain', operation_id: opA });
  assert.equal(wrongDrain.ok, false);
  assert.equal(wrongDrain.body.code, 'lifecycle_operation_mismatch');
  const wrongResume = await controlSocket(instance.config.lifecycleSocket, { action: 'resume', operation_id: opA });
  assert.equal(wrongResume.ok, false);
  assert.equal(wrongResume.body.code, 'lifecycle_operation_mismatch');
  assert.equal(instance.db.getTask('tsk_preserved_bootstrap').status, 'queued');

  // Operation B verifies ownership and resumes; the preserved queued task runs.
  const resumeB = await controlSocket(instance.config.lifecycleSocket, { action: 'resume', operation_id: opB });
  assert.equal(resumeB.ok, true);
  assert.equal(resumeB.body.state, 'ready');
  await waitFor(async () => {
    const response = await api(instance.server.url, '/api/v1/tasks/tsk_preserved_bootstrap');
    return response.json.status === 'done';
  }, 5000, 'preserved queued task after opB resume');
  await instance.server.close();
  instance = null;

  // A later normal restart of A with the same stale env does not reapply opA.
  instance = await start(root, { env: { FACTORY_START_HELD_OPERATION: opA } });
  assert.equal(instance.db.getLifecycle().state, 'ready');
  const accepted = await api(instance.server.url, '/api/v1/tasks', {
    method: 'POST',
    body: { message: 'normal-restart-work', idempotency_key: 'normal-restart' },
  });
  assert.equal(accepted.status, 201);
  await instance.server.close();
  instance = null;

  // A fresh candidate C can still stage held once under its own operation.
  instance = await start(root, { env: { FACTORY_START_HELD_OPERATION: opC } });
  assert.equal(instance.db.getLifecycle().state, 'held');
  assert.equal(instance.db.getLifecycle().operation_id, opC);
  const resumeC = await controlSocket(instance.config.lifecycleSocket, { action: 'resume', operation_id: opC });
  assert.equal(resumeC.ok, true);
  assert.equal(resumeC.body.state, 'ready');
});

test('startup-held metadata is crash-safe, backwards compatible, and does not steal holds or drains', async (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'data', 'state.db');
  const store = new TaskStore(dbPath);
  t.after(() => { try { store.close(); } catch { /* ignore */ } });

  // Backwards compatibility: the legacy single-operation key counts as consumed.
  store.setMeta('lifecycle_bootstrap_operation', 'op-legacy');
  assert.equal(store.initializeStartupHeld('op-legacy'), false);
  assert.equal(store.getLifecycle().state, 'ready');

  // Crash safety: a failure while persisting consumed metadata rolls back the hold.
  const originalSetMeta = store.setMeta.bind(store);
  let failOnce = true;
  store.setMeta = (key, value) => {
    if (key === 'lifecycle_bootstrap_operations' && failOnce) {
      failOnce = false;
      throw new Error('simulated metadata write failure');
    }
    originalSetMeta(key, value);
  };
  assert.throws(() => store.initializeStartupHeld('op-crash-safe'), /simulated metadata write failure/);
  assert.equal(store.getLifecycle().state, 'ready');
  assert.equal(store.getMeta('lifecycle_bootstrap_operation'), 'op-legacy');
  assert.equal(store.getMeta('lifecycle_bootstrap_operations'), null);
  store.setMeta = originalSetMeta;

  assert.equal(store.initializeStartupHeld('op-crash-safe'), true);
  assert.equal(store.getLifecycle().state, 'held');
  assert.equal(store.getLifecycle().operation_id, 'op-crash-safe');
  assert.equal(store.initializeStartupHeld('op-crash-safe'), false);
  assert.throws(() => store.claimForOperation('op-other'), (error) => error.code === 'lifecycle_operation_mismatch');
  assert.throws(() => store.beginDrain('op-other'), /another lifecycle operation owns this member/);
  assert.equal(store.getLifecycle().state, 'held');
  assert.equal(store.getLifecycle().operation_id, 'op-crash-safe');
  store.resumeLifecycle('op-crash-safe');

  // A different operation cannot steal an active drain.
  store.beginDrain('op-drain');
  assert.equal(store.initializeStartupHeld('op-blocked-candidate'), false);
  assert.equal(store.getLifecycle().state, 'draining');
  assert.equal(store.getLifecycle().operation_id, 'op-drain');
  assert.throws(() => store.claimForOperation('op-blocked-candidate'), (error) => error.code === 'lifecycle_operation_mismatch');
  assert.equal(store.getLifecycle().state, 'draining');
  assert.equal(store.getLifecycle().operation_id, 'op-drain');

  // Same-operation startup hold closes admission but preserves queued work.
  store.db.prepare("INSERT INTO tasks (id, message, status, created_at) VALUES (?, ?, 'queued', ?)")
    .run('tsk_drain_preserved', 'preserve me', new Date().toISOString());
  assert.equal(store.initializeStartupHeld('op-drain'), true);
  assert.equal(store.getLifecycle().state, 'held');
  assert.equal(store.getLifecycle().queued, 1);
  assert.equal(store.initializeStartupHeld('op-drain'), false);
  assert.equal(store.getLifecycle().state, 'held');
  assert.equal(store.getLifecycle().queued, 1);
  store.resumeLifecycle('op-drain');
  assert.equal(store.getLifecycle().state, 'ready');
  assert.equal(store.getLifecycle().queued, 1);

  // Malformed new-format metadata falls back to the legacy key without stealing.
  store.setMeta('lifecycle_bootstrap_operations', '{not-json');
  store.setMeta('lifecycle_bootstrap_operation', 'op-drain');
  assert.equal(store.initializeStartupHeld('op-drain'), false);
  assert.equal(store.getLifecycle().state, 'ready');
});

test('draining rejects new submissions at the commit boundary, preserves idempotency and finishes accepted work', async (t) => {
  const root = tempRoot(t);
  const firstGate = deferred();
  const secondGate = deferred();
  let instance = await start(root);
  t.after(async () => { if (instance) await instance.server.close(); });
  instance.runner.gates.set('task-one', firstGate.promise);
  instance.runner.gates.set('task-two', secondGate.promise);
  const first = await api(instance.server.url, '/api/v1/tasks', {
    method: 'POST',
    body: { message: 'task-one', idempotency_key: 'key-one' },
  });
  assert.equal(first.status, 201);
  await waitFor(async () => {
    const response = await api(instance.server.url, `/api/v1/tasks/${first.json.id}`);
    return response.json.status === 'running';
  }, 5000, 'first task running');
  const second = await api(instance.server.url, '/api/v1/tasks', {
    method: 'POST',
    body: { message: 'task-two', idempotency_key: 'key-two' },
  });
  assert.equal(second.status, 201);
  await waitFor(async () => {
    const response = await api(instance.server.url, '/api/v1/lifecycle');
    return response.json.queued === 1 && response.json.running === 1 ? response.json : null;
  }, 5000, 'queued and running counts');

  const op = 'op-drain-test';
  const socketPath = instance.config.lifecycleSocket;
  assert.equal((await controlSocket(socketPath, { action: 'begin-drain', operation_id: op })).ok, true);

  // New work is rejected with retryable details, but an existing idempotency key returns the original task.
  const rejected = await api(instance.server.url, '/api/v1/tasks', {
    method: 'POST',
    body: { message: 'task-three', idempotency_key: 'key-three' },
  });
  assert.equal(rejected.status, 503);
  assert.equal(rejected.json.code, 'member_draining');
  assert.ok(rejected.headers.get('retry-after'));
  const duplicate = await api(instance.server.url, '/api/v1/tasks', {
    method: 'POST',
    body: { message: 'task-one', idempotency_key: 'key-one' },
  });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.json.id, first.json.id);

  // Request body arriving across the drain boundary is checked after the body is read.
  const pendingBody = new Promise((resolve, reject) => {
    const payload = JSON.stringify({ message: 'late-body', idempotency_key: 'key-late' });
    const req = http.request(
      {
        host: '127.0.0.1',
        port: instance.server.port,
        path: '/api/v1/tasks',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      },
    );
    req.on('error', reject);
    req.write(payload.slice(0, 12));
    setTimeout(() => req.end(payload.slice(12)), 40);
  });
  const late = await pendingBody;
  assert.equal(late.status, 503);
  assert.equal(late.json.code, 'member_draining');

  // Hold cannot succeed while work remains.
  const busyHold = await controlSocket(socketPath, { action: 'hold', operation_id: op });
  assert.equal(busyHold.ok, false);
  assert.equal(busyHold.body.code, 'member_busy');

  // Worker continues draining accepted tasks; no new task is accepted.
  firstGate.resolve();
  await waitFor(async () => {
    const response = await api(instance.server.url, `/api/v1/tasks/${first.json.id}`);
    return response.json.status === 'done';
  }, 5000, 'first task done');
  await waitFor(async () => {
    const response = await api(instance.server.url, '/api/v1/lifecycle');
    return response.json.running === 1 && response.json.queued === 0 ? response.json : null;
  }, 5000, 'second task running while draining');
  secondGate.resolve();
  await waitFor(async () => {
    const response = await api(instance.server.url, `/api/v1/tasks/${second.json.id}`);
    return response.json.status === 'done';
  }, 5000, 'second task done');
  await waitFor(async () => {
    const response = await api(instance.server.url, '/api/v1/lifecycle');
    return response.json.queued === 0 && response.json.running === 0 ? response.json : null;
  }, 5000, 'member idle');
  const held = await controlSocket(socketPath, { action: 'hold', operation_id: op });
  assert.equal(held.ok, true);
  assert.equal(held.body.state, 'held');

  // A held worker does not claim newly inserted queued rows after restart.
  await instance.server.close();
  instance = null;
  const directDb = new TaskStore(path.join(root, 'data', 'state.db'));
  directDb.db.prepare(
    "INSERT INTO tasks (id, message, status, created_at) VALUES (?, ?, 'queued', ?)",
  ).run('tsk_held_direct', 'must-not-run', new Date().toISOString());
  directDb.close();
  const restarted = await start(root);
  instance = restarted;
  await sleep(400);
  assert.equal(restarted.runner.started.length, 0, 'held worker must not claim queued work');
  const dbTask = await api(restarted.server.url, '/api/v1/tasks/tsk_held_direct');
  assert.equal(dbTask.json.status, 'queued');
  const resumed = await controlSocket(restarted.config.lifecycleSocket, { action: 'resume', operation_id: op });
  assert.equal(resumed.ok, true);
});

test('held state persists across restart and blocks queued work until resumed', async (t) => {
  const root = tempRoot(t);
  let instance = await start(root);
  t.after(async () => { if (instance) await instance.server.close(); });
  const op = 'op-held-restart';
  await controlSocket(instance.config.lifecycleSocket, { action: 'begin-drain', operation_id: op });
  const held = await controlSocket(instance.config.lifecycleSocket, { action: 'hold', operation_id: op });
  assert.equal(held.ok, true);
  await instance.server.close();
  instance = null;
  const directDb = new TaskStore(path.join(root, 'data', 'state.db'));
  directDb.db.prepare("INSERT INTO tasks (id, message, status, created_at) VALUES (?, ?, 'queued', ?)").run('tsk_queued_held', 'wait', new Date().toISOString());
  directDb.close();
  const restarted = await start(root);
  instance = restarted;
  const lifecycle = await api(restarted.server.url, '/api/v1/lifecycle');
  assert.equal(lifecycle.json.state, 'held');
  await sleep(350);
  assert.equal(restarted.runner.started.length, 0);
  const resumed = await controlSocket(restarted.config.lifecycleSocket, { action: 'resume', operation_id: op });
  assert.equal(resumed.ok, true);
  await waitFor(async () => {
    const response = await api(restarted.server.url, '/api/v1/tasks/tsk_queued_held');
    return response.json.status === 'done';
  }, 5000, 'queued task after resume');
});

test('conditional document writes, draining conflict gates, critical lessons and live-only edits persist', async (t) => {
  const root = tempRoot(t);
  let instance = await start(root);
  t.after(async () => { if (instance) await instance.server.close(); });

  const put1 = await api(instance.server.url, '/api/v1/files/agents-md', {
    method: 'PUT',
    body: { content: '# Role\n\nInitial.' },
  });
  assert.equal(put1.status, 200);
  const get1 = await api(instance.server.url, '/api/v1/files/agents-md');
  assert.equal(get1.status, 200);
  assert.equal(typeof get1.json.revision, 'string');
  assert.equal(get1.headers.get('etag'), `"${get1.json.revision}"`);

  const stale = await api(instance.server.url, '/api/v1/files/agents-md', {
    method: 'PUT',
    headers: { 'If-Match': '"stale-revision"' },
    body: { content: '# Role\n\nStale update.' },
  });
  assert.equal(stale.status, 412);
  assert.equal(stale.json.code, 'revision_mismatch');
  const good = await api(instance.server.url, '/api/v1/files/agents-md', {
    method: 'PUT',
    headers: { 'If-Match': get1.headers.get('etag') },
    body: { content: '# Role\n\nSecond.' },
  });
  assert.equal(good.status, 200);

  // Two racing writes using the same revision: one succeeds, one is rejected.
  const current = await api(instance.server.url, '/api/v1/files/agents-md');
  const race = await Promise.all([
    api(instance.server.url, '/api/v1/files/agents-md', {
      method: 'PUT',
      headers: { 'If-Match': current.headers.get('etag') },
      body: { content: '# Race A' },
    }),
    api(instance.server.url, '/api/v1/files/agents-md', {
      method: 'PUT',
      headers: { 'If-Match': current.headers.get('etag') },
      body: { content: '# Race B' },
    }),
  ]);
  assert.deepEqual(race.map((entry) => entry.status).sort(), [200, 412]);

  // Malformed/oversized/empty role rejections.
  for (const [content, status] of [
    ['# Role\n<!-- LESSONS:START -->\nmissing end', 400],
    ['# Role\n<!-- LESSONS:START -->\n<!-- LESSONS:END -->\n<!-- LESSONS:START -->\n<!-- LESSONS:END -->', 400],
    ['Please read how to work with tasks here: /var/how_to_work_with_tasks.md\n', 400],
    ['', 400],
    ['a'.repeat(256 * 1024 + 1), 413],
    ['NUL\u0000', 400],
  ]) {
    const response = await api(instance.server.url, '/api/v1/files/agents-md', {
      method: 'PUT',
      body: { content },
    });
    assert.equal(response.status, status, `expected ${status} for fixture length ${content.length}`);
  }

  // Critical lessons render exactly once and PUT of an effective doc is idempotent.
  const db = instance.db.db;
  const now = new Date().toISOString();
  db.prepare("INSERT INTO tasks (id, message, status, created_at) VALUES (?, ?, 'done', ?)").run('tsk_lesson', 'lesson source', now);
  const lessonId = 'lsn_' + 'a'.repeat(24);
  db.prepare(`INSERT INTO lesson_candidates (id, task_id, title, lesson, proposed_severity, severity, status, created_at, reviewed_at, published_at)
    VALUES (?, ?, ?, ?, 'critical', 'critical', 'approved', ?, ?, ?)`).run(lessonId, 'tsk_lesson', 'Always test', 'Run the full test suite before reporting done.', now, now, now);
  const withLesson = await api(instance.server.url, '/api/v1/files/agents-md', {
    method: 'PUT',
    body: { content: '# Lesson Role\n\nDo work.' },
  });
  assert.equal(withLesson.status, 200);
  const effective = withLesson.json.content;
  assert.equal(effective.split('<!-- LESSONS:START -->').length - 1, 1);
  assert.equal(effective.split(`- [${lessonId}] Run the full test suite before reporting done.`).length - 1, 1);
  assert.equal(effective.split('Please read how to work with tasks here: /var/how_to_work_with_tasks.md').length - 1, 1);
  assert.equal(effective.split('Project details are available in /var/project.md').length - 1, 1);
  const roundTrip = await api(instance.server.url, '/api/v1/files/agents-md', {
    method: 'PUT',
    body: { content: effective },
  });
  assert.equal(roundTrip.status, 200);
  assert.equal(roundTrip.json.content, effective);

  // Live-only edit survives restart.
  const override = effective.replace('Do work.', 'Live override survives restart.');
  const putOverride = await api(instance.server.url, '/api/v1/files/agents-md', {
    method: 'PUT',
    body: { content: override },
  });
  assert.equal(putOverride.status, 200);
  await instance.server.close();
  instance = await start(root);
  const persisted = await api(instance.server.url, '/api/v1/files/agents-md');
  assert.equal(persisted.json.content, putOverride.json.content);

  // During draining, external role writes and critical publication are blocked at write time.
  const op = 'op-write-gate';
  await controlSocket(instance.config.lifecycleSocket, { action: 'begin-drain', operation_id: op });
  const blockedPut = await api(instance.server.url, '/api/v1/files/agents-md', {
    method: 'PUT',
    body: { content: '# Blocked while draining' },
  });
  assert.equal(blockedPut.status, 409);
  assert.equal(blockedPut.json.code, 'member_draining');
  assert.ok(blockedPut.headers.get('retry-after'));
  const pendingLessonId = 'lsn_' + 'b'.repeat(24);
  db.prepare(`INSERT INTO lesson_candidates (id, task_id, title, lesson, proposed_severity, severity, status, created_at)
    VALUES (?, ?, ?, ?, 'critical', 'critical', 'pending', ?)`).run(pendingLessonId, 'tsk_lesson', 'Pending critical', 'Blocked while draining', now);
  const blockedReview = await api(instance.server.url, `/api/v1/lessons/${pendingLessonId}/review`, {
    method: 'POST',
    headers: { 'x-lesson-review-key': 'wrong-key' },
    body: { status: 'approved', severity: 'critical' },
  });
  // wrong key still 403; configure a valid review hash dynamically via config env? Use config lessonReviewHash? skip wrong; test via internal LessonStore directly.
  assert.equal(blockedReview.status, 403);
});

test('lifecycle mutation through control remains unavailable with public token and critical review uses lifecycle gate', async (t) => {
  const root = tempRoot(t);
  const reviewKey = 'a'.repeat(64);
  const reviewHash = crypto.createHash('sha256').update(crypto.createHmac('sha256', reviewKey).update('qa').digest('hex')).digest('hex');
  const config = configFor(root, { MEMBER_ROUTE: 'qa', LESSON_REVIEW_HASH: reviewHash });
  const db = new TaskStore(config.dbPath);
  const runner = new FakeRunner(db);
  runner.config = config;
  const server = await startServer({ config, db, runner, host: '127.0.0.1', port: 0, logger: { info() {}, warn() {}, error() {} } });
  t.after(async () => { await server.close(); });
  const now = new Date().toISOString();
  db.db.prepare("INSERT INTO tasks (id, message, status, created_at) VALUES (?, ?, 'done', ?)").run('tsk_review', 'x', now);
  db.db.prepare("INSERT INTO lesson_candidates (id, task_id, title, lesson, proposed_severity, severity, status, created_at) VALUES (?, ?, ?, ?, 'critical','critical','pending', ?)").run('lsn_' + 'c'.repeat(24), 'tsk_review', 't', 'lesson', now);
  const reviewHeaders = { 'x-lesson-review-key': crypto.createHmac('sha256', reviewKey).update('qa').digest('hex') };
  await controlSocket(config.lifecycleSocket, { action: 'begin-drain', operation_id: 'op-review' });
  const blocked = await api(server.url, '/api/v1/lessons/lsn_' + 'c'.repeat(24) + '/review', {
    method: 'POST',
    headers: reviewHeaders,
    body: { status: 'approved', severity: 'critical' },
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.code, 'member_draining');
  const rowAfterBlocked = db.db.prepare("SELECT status FROM lesson_candidates WHERE id = ?").get('lsn_' + 'c'.repeat(24));
  assert.equal(rowAfterBlocked.status, 'pending', 'blocked critical publication must not commit approval');
  await controlSocket(config.lifecycleSocket, { action: 'resume', operation_id: 'op-review' });
  const allowed = await api(server.url, '/api/v1/lessons/lsn_' + 'c'.repeat(24) + '/review', {
    method: 'POST',
    headers: reviewHeaders,
    body: { status: 'approved', severity: 'critical' },
  });
  assert.equal(allowed.status, 200);
});

test('shared canonical role fixtures match between installer and worker', () => {
  const fixtures = [
    { input: '# Role\r\n\r\nDo work.\r\n', rules: [], expectedRole: '# Role\n\nDo work.' },
    {
      input: `# Role\n\nDo work.\n\n<!-- LESSONS:START -->\n## Critical lessons learned\n\n- old\n<!-- LESSONS:END -->\n\nPlease read how to work with tasks here: /var/how_to_work_with_tasks.md\n\nProject details are available in /var/project.md\n`,
      rules: ['- [lsn_1] keep this'],
      expectedRole: '# Role\n\nDo work.',
    },
    {
      input: '# Role\n\n  indented code\n\n\nend\n\n\n',
      rules: [],
      expectedRole: '# Role\n\n  indented code\n\n\nend',
    },
    { input: '# Role\n<!-- LESSONS:START -->\nonly start', rules: [], error: /invalid managed lessons block/ },
    { input: '# Role\n<!-- LESSONS:END -->\n<!-- LESSONS:START -->', rules: [], error: /invalid managed lessons block/ },
    { input: 'Please read how to work with tasks here: /var/how_to_work_with_tasks.md\n', rules: [], error: /must not be empty/ },
  ];
  for (const fixture of fixtures) {
    const worker = workerRender(fixture.input, fixture.rules, false);
    const installer = installerRender(fixture.input, fixture.rules, false);
    if (fixture.error) {
      assert.equal(worker.ok, false);
      assert.equal(installer.ok, false);
      assert.match(worker.error, fixture.error);
      assert.match(installer.error, fixture.error);
      continue;
    }
    assert.equal(worker.ok, true, worker.error);
    assert.equal(installer.ok, true, installer.error);
    assert.equal(worker.role, fixture.expectedRole);
    assert.equal(installer.role, fixture.expectedRole);
    assert.equal(worker.content, installer.content);
    assert.equal(worker.revision, installer.revision);
    assert.equal(workerCanonical(fixture.input).digest, installerCanonical(fixture.input).digest);
    assert.equal(roleDigest(worker.role), `sha256:${documentRevision(worker.role)}`);
    assert.equal(JSON.stringify(workerNormalize(fixture.input, fixture.rules, false)), JSON.stringify(installerNormalize(fixture.input, fixture.rules, false)));
  }
});
