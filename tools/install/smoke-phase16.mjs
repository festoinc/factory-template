#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  MOCK_MODELS_JSON,
  MOCK_SERVER,
  buildDisposableMockEntrypoint,
  buildSmokeHttpHeaders,
  injectMockProviderIntoEntrypoint,
  newNginxWorkerPids,
  parseNginxWorkerPids,
  readPublishedWorkflowFiles,
  safetyProblems,
  validateNginxWorkerBaseline,
} from './smoke-phase16-lib.mjs';

const SOURCE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHECK_ONLY = process.argv.includes('--check');
const log = (message) => process.stdout.write(`[smoke16] ${message}\n`);
const GATEWAY = 'http://127.0.0.1:9000';

function fail(message) {
  const error = new Error(message);
  error.smokeFailure = true;
  throw error;
}

function assertSafety() {
  const problems = safetyProblems();
  if (problems.length > 0) {
    fail(`Refusing to run end-to-end: ${problems.join('; ')}`);
  }
  if (!fs.existsSync(path.join(SOURCE_ROOT, 'install.sh')) || !fs.existsSync(path.join(SOURCE_ROOT, 'team.sh'))) {
    fail(`Source checkout is incomplete: ${SOURCE_ROOT}`);
  }
  if (path.resolve(process.cwd()) === '/' || path.resolve(SOURCE_ROOT) === '/') {
    fail('Refusing to run with an invalid source/current directory');
  }
  return { host: process.env.DOCKER_HOST };
}

function writeFile(root, relative, content, mode) {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, mode ? { encoding: 'utf8', mode } : 'utf8');
  return target;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    ...options,
    env: { ...process.env, ...(options.env || {}) },
  });
  if (result.error) throw result.error;
  return result;
}

function runChecked(command, args, options = {}) {
  const result = run(command, args, options);
  if (result.status !== 0) {
    fail(`${command} ${args.join(' ')} failed (${result.status})\n${result.stdout}\n${result.stderr}`);
  }
  return result;
}

function startCommand(command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: { ...process.env, ...(options.env || {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const state = { stdout: '', stderr: '', code: null, signal: null };
  child.stdout.on('data', (chunk) => { state.stdout += chunk; });
  child.stderr.on('data', (chunk) => { state.stderr += chunk; });
  const exit = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => {
      state.code = code;
      state.signal = signal;
      resolve({ status: code === null ? 1 : code, code, signal, stdout: state.stdout, stderr: state.stderr });
    });
  });
  return { child, state, exit };
}

function runAsync(command, args, options = {}) {
  return startCommand(command, args, options).exit;
}

async function runCheckedAsync(command, args, options = {}) {
  const result = await runAsync(command, args, options);
  if (result.status !== 0) {
    fail(`${command} ${args.join(' ')} failed (${result.status})\n${result.stdout}\n${result.stderr}`);
  }
  return result;
}

function copySource(tempRoot) {
  const target = path.join(tempRoot, 'project');
  fs.mkdirSync(target, { recursive: true });
  const skip = new Set(['.git', 'node_modules', 'dist']);
  const copyDir = (from, to) => {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const src = path.join(from, entry.name);
      const dst = path.join(to, entry.name);
      if (entry.isSymbolicLink()) {
        fs.symlinkSync(fs.readlinkSync(src), dst);
      } else if (entry.isDirectory()) {
        copyDir(src, dst);
      } else if (entry.isFile()) {
        fs.copyFileSync(src, dst);
        try { fs.chmodSync(dst, fs.statSync(src).mode); } catch { /* ignore */ }
      }
    }
  };
  copyDir(SOURCE_ROOT, target);
  const installerDeps = path.join(SOURCE_ROOT, 'tools', 'install', 'node_modules');
  if (fs.existsSync(installerDeps)) {
    fs.cpSync(installerDeps, path.join(target, 'tools', 'install', 'node_modules'), { recursive: true });
  }
  // The disposable copy must not retain Git metadata or a copied launcher.
  fs.rmSync(path.join(target, '.git'), { recursive: true, force: true });
  fs.rmSync(path.join(target, 'emergency-stop.sh'), { force: true });
  // Supply the mock provider model via the disposable image entrypoint before any worker initializes.
  buildDisposableMockEntrypoint(target, MOCK_MODELS_JSON);
  return target;
}

function parseEnvFile(text) {
  const env = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return env;
}

async function httpJson(url, { method = 'GET', token, body, headers = {}, timeoutMs = 30000 } = {}) {
  const finalHeaders = buildSmokeHttpHeaders({ token, body, headers });
  const response = await fetch(url, {
    method,
    headers: finalHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* text */ }
  return { status: response.status, headers: response.headers, text, json };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch {
      // retry
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function stopStarted(started) {
  if (started.state.code === null && started.state.signal === null) {
    try { started.child.kill('SIGKILL'); } catch { /* ignore */ }
  }
  await started.exit.catch(() => { /* ignore */ });
}

function redactedId(value) {
  const text = String(value || '').replace(/^sha256:/, '');
  return text.length > 0 ? text.slice(0, 12) : 'missing';
}

function startDeveloperStatusMonitor({ baseUrl, token, intervalMs = 150 }) {
  const failures = [];
  let requests = 0;
  let stopped = false;
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });

  const requestOnce = () => new Promise((resolve) => {
    let settled = false;
    const complete = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const req = http.request(`${baseUrl}/v1/developer/status?readonly=1`, {
      method: 'GET',
      agent: false,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        Connection: 'close',
      },
      timeout: 5000,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        requests += 1;
        const body = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode !== 200) {
          failures.push({ at: new Date().toISOString(), status: res.statusCode, body: body.slice(0, 300) });
        }
        complete();
      });
      res.on('error', (error) => {
        requests += 1;
        failures.push({ at: new Date().toISOString(), error: error.message || String(error) });
        complete();
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error('developer status request timed out'));
    });
    req.on('error', (error) => {
      requests += 1;
      failures.push({ at: new Date().toISOString(), error: error.message || String(error) });
      complete();
    });
    req.end();
  });

  void (async () => {
    while (!stopped) {
      await requestOnce();
      if (stopped) break;
      await sleep(intervalMs);
    }
    finish();
  })();

  return {
    async stop() {
      stopped = true;
      await done;
    },
    summary() {
      return { requests, failures: failures.map((entry) => ({ ...entry })) };
    },
  };
}

async function taskStatus(route, id, token) {
  return httpJson(`${GATEWAY}/v1/${route}/tasks/${encodeURIComponent(id)}`, { token });
}

async function waitTask(route, id, token, timeoutMs = 40000) {
  return waitFor(async () => {
    const response = await taskStatus(route, id, token);
    if (response.status === 200 && ['done', 'failed', 'cancelled', 'interrupted'].includes(response.json?.status)) {
      return response.json;
    }
    return null;
  }, timeoutMs, `task ${route}/${id}`);
}

async function main() {
  const safety = assertSafety();
  const offlineProblems = [];
  if (!MOCK_SERVER.includes('report_result')) offlineProblems.push('mock provider lacks report_result tool contract');
  if (!MOCK_SERVER.includes('SMOKE_LONG')) offlineProblems.push('mock provider lacks long-task support');
  if (!MOCK_SERVER.includes('SMOKE_GATED') || !MOCK_SERVER.includes('/__smoke/release')) offlineProblems.push('mock provider lacks gated wait control');
  if (offlineProblems.length > 0) fail(`Harness offline self-check failed: ${offlineProblems.join('; ')}`);
  if (CHECK_ONLY) {
    log(`Safety check passed (source=${SOURCE_ROOT}, disposableDockerHost=${safety.host})`);
    log('Scenarios covered: install developer+QA with lesson/document override, add architect while tasks run, role-only drain/update with draining submission race and wait continuity, combined role+Playwright replacement, blocked/busy retirement with retained data and restore, no-op repeat, failed readiness, document conflict, drain timeout, killed apply + recovery, cleanup.');
    return;
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-phase16-smoke-'));
  let project = null;
  let home = null;
  let mockContainer = null;
  let developerMonitor = null;
  let failure = null;
  let token = '';
  const containerPrefix = `smoke-${crypto.randomBytes(4).toString('hex')}`;
  mockContainer = `${containerPrefix}-mock`;

  const smokeEnv = {
    FACTORY_INSTALL_DOCKER_HEALTH_TIMEOUT_MS: '240000',
    FACTORY_INSTALL_HTTP_HEALTH_TIMEOUT_MS: '60000',
  };
  const teamStart = (args, options = {}) => startCommand('bash', [path.join(home, 'team.sh'), ...args], { cwd: tempRoot, env: smokeEnv, ...options });
  const runTeam = (args, options = {}) => runAsync('bash', [path.join(home, 'team.sh'), ...args], { cwd: tempRoot, env: smokeEnv, ...options });
  const teamCheckedAsync = async (args, options = {}) => {
    const result = await runTeam(args, options);
    if (result.status !== 0) fail(`team.sh ${args.join(' ')} failed (${result.status})\n${result.stdout}\n${result.stderr}`);
    return result;
  };
  const dockerInspect = (format, ...names) =>
    runChecked('docker', ['inspect', '--format', format, ...names]).stdout.trim();
  const mockStats = async () => {
    const result = await runAsync('docker', ['exec', mockContainer, 'node', '-e', 'fetch("http://127.0.0.1:8080/__smoke/stats").then(r=>r.text()).then(t=>process.stdout.write(t))']);
    if (result.status !== 0) fail(`Mock stats query failed:\n${result.stderr || result.stdout}`);
    try { return JSON.parse(result.stdout.trim()); } catch { fail(`Mock stats returned invalid JSON: ${result.stdout}`); }
  };
  const releaseMock = async () => {
    const result = await runAsync('docker', ['exec', mockContainer, 'node', '-e', 'fetch("http://127.0.0.1:8080/__smoke/release",{method:"POST"}).then(r=>r.text()).then(t=>process.stdout.write(t))']);
    if (result.status !== 0) fail(`Mock release failed:\n${result.stderr || result.stdout}`);
    return result.stdout.trim();
  };
  const nginxWorkerPids = async () => {
    const result = await runAsync('docker', ['top', 'factory-nginx']);
    if (result.status !== 0) {
      fail(`docker top factory-nginx failed:\n${result.stderr || result.stdout}`);
    }
    return parseNginxWorkerPids(result.stdout);
  };
  const trackWait = (promise) => {
    const state = { settled: false };
    const wrapped = promise.finally(() => { state.settled = true; });
    return { promise: wrapped, state };
  };
  const apiConfig = () => ({
    headers: { Authorization: `Basic ${Buffer.from('smoke-user:smoke-pass').toString('base64')}` },
  });
  const assertTaskHistory = async (route, records, context) => {
    for (const record of records) {
      const response = await taskStatus(route, record.id, token);
      if (response.status !== 200 || response.json?.id !== record.id) {
        fail(`Task history missing after ${context}: ${route}/${record.id} status=${response.status} body=${response.text}`);
      }
      if (response.json?.status !== (record.status || 'done')) {
        fail(`Task history status changed after ${context}: ${route}/${record.id} expected=${record.status || 'done'} actual=${response.json?.status}`);
      }
      if (record.message !== undefined && response.json?.message !== record.message) {
        fail(`Task history message changed after ${context}: ${route}/${record.id} expected=${record.message} actual=${response.json?.message}`);
      }
      if (record.includes !== undefined && !String(response.json?.final_text || '').includes(record.includes)) {
        fail(`Task history lost expected output after ${context}: ${route}/${record.id} missing=${record.includes} final_text=${response.json?.final_text}`);
      }
    }
  };

  try {
    log(`Preparing disposable copy at ${tempRoot}`);
    project = copySource(tempRoot);
    const inputsDir = project;
    writeFile(inputsDir, '.env', [
      'PROVIDER_API_KEY=smoke-provider-key',
      'MEMBER_API_TOKEN=smoke-member-token',
      'UI_USER=smoke-user',
      'UI_PASS=smoke-pass',
      '',
    ].join('\n'));
    writeFile(inputsDir, 'PROJECT.md', '# Smoke Project\n\nDisposable Phase 16 smoke project.\n');
    writeFile(inputsDir, 'how_to_work_with_tasks.md', '# Tasks\n\nUse report_result when asked.\n');
    writeFile(inputsDir, 'roles/developer.md', '# DEVELOPER_ROLE_V1\n\nImplement features and tests.\n');
    writeFile(inputsDir, 'roles/qa.md', '# QA_ROLE_V1\n\nTest releases and record evidence.\n');
    writeFile(inputsDir, 'roles/architect.md', '# ARCHITECT_ROLE_V1\n\nDesign architecture and handoff notes.\n');
    writeFile(inputsDir, 'global_config.yaml', `provider: mock
members:
  developer:
    model: mock-model
    instruction_file: roles/developer.md
  qa:
    model: mock-model
    instruction_file: roles/qa.md
`);
    writeFile(inputsDir, 'flow.yaml', `name: smoke-flow
description: Disposable smoke flow
stages:
  - id: build
    name: Build
    owner: member
    member: developer
    gate: auto
    next: verify
    on_failure: stop
  - id: verify
    name: Verify
    owner: member
    member: qa
    gate: auto
    next: done
    on_failure: stop
`);
    writeFile(inputsDir, 'mock-provider.mjs', MOCK_SERVER);

    runChecked('bash', ['install.sh'], { cwd: project, env: smokeEnv });
    home = path.join(project, '.factory');
    token = parseEnvFile(fs.readFileSync(path.join(home, '.env'), 'utf8')).MEMBER_API_TOKEN;
    runChecked('docker', [
      'run', '-d', '--name', mockContainer, '--network', 'factory-net', '--network-alias', 'smoke-mock',
      '--entrypoint', 'node', '-v', `${path.join(home, 'mock-provider.mjs')}:/mock.mjs:ro`,
      'team-member:local', '/mock.mjs',
    ]);
    await waitFor(async () => {
      const result = await runAsync('docker', ['exec', mockContainer, 'node', '-e', 'fetch("http://127.0.0.1:8080/v1/models").then(r=>process.exit(0)).catch(()=>process.exit(1))']);
      return result.status === 0;
    }, 15000, 'mock provider container');

    developerMonitor = startDeveloperStatusMonitor({ baseUrl: GATEWAY, token });
    await waitFor(async () => developerMonitor.summary().requests >= 1, 5000, 'developer status monitor first request');

    const ids0 = {
      developer: dockerInspect('{{.Id}}', 'factory-developer'),
      qa: dockerInspect('{{.Id}}', 'factory-qa'),
    };
    log(`Initial container IDs: developer=${redactedId(ids0.developer)} qa=${redactedId(ids0.qa)}`);
    const starts0 = dockerInspect('{{.Name}}={{.State.StartedAt}}', 'factory-developer', 'factory-qa');
    writeFile(home, 'members/qa/workspace/smoke-history.txt', 'retain me\n');
    writeFile(home, 'members/developer/workspace/dev-history.txt', 'developer work\n');
    const docOverride = await httpJson(`${GATEWAY}/v1/qa/files/agents-md`, {
      token,
      method: 'PUT',
      body: { content: '# QA_ROLE_V1\n\nLive override with lesson and pointer checks.\n' },
    });
    if (docOverride.status !== 200) fail(`QA document override failed: ${docOverride.status}`);

    // Add architect while existing members run long tasks; verify IDs/start times and uninterrupted waits.
    writeFile(home, 'global_config.yaml', fs.readFileSync(path.join(home, 'global_config.yaml'), 'utf8') + `  architect:
    model: mock-model
    instruction_file: roles/architect.md
`);
    const longQa = await httpJson(`${GATEWAY}/v1/qa/tasks`, {
      token, method: 'POST', body: { message: 'SMOKE_GATED QA while adding architect', idempotency_key: 'smoke-long-add-qa' },
    });
    const longDev = await httpJson(`${GATEWAY}/v1/developer/tasks`, {
      token, method: 'POST', body: { message: 'SMOKE_GATED developer while adding architect', idempotency_key: 'smoke-long-add-dev' },
    });
    if (longQa.status !== 201 || longDev.status !== 201) fail('Long task submission failed before add-architect apply');
    await waitFor(async () => {
      const stats = await mockStats();
      if (Number(stats.gated_active) < 2) return null;
      const [qaStatus, devStatus] = await Promise.all([
        taskStatus('qa', longQa.json.id, token),
        taskStatus('developer', longDev.json.id, token),
      ]);
      return qaStatus.json?.status === 'running' && devStatus.json?.status === 'running';
    }, 30000, 'gated QA and developer tasks running');
    const waitQaBefore = trackWait(httpJson(`${GATEWAY}/v1/qa/tasks/${longQa.json.id}/wait?timeout=60`, { token, timeoutMs: 70000 })
      .catch((error) => ({ waitError: error })));
    const waitDevBefore = trackWait(httpJson(`${GATEWAY}/v1/developer/tasks/${longDev.json.id}/wait?timeout=60`, { token, timeoutMs: 70000 })
      .catch((error) => ({ waitError: error })));
    const addPlan = await teamCheckedAsync(['plan']);
    if (!/architect\s+create/.test(addPlan.stdout)) fail(`Add-architect preview missing create row:\n${addPlan.stdout}`);
    if (waitQaBefore.state.settled || waitDevBefore.state.settled) {
      fail('Long task waits settled before the add-architect apply baseline');
    }
    const baselineWorkerPids = validateNginxWorkerBaseline(await nginxWorkerPids());
    log(`Nginx worker baseline before add-architect apply: ${baselineWorkerPids.length} PID(s) [${baselineWorkerPids.join(',')}]`);
    const addApply = teamStart(['apply']);
    let addReloadObservation = null;
    try {
      await waitFor(async () => {
        const currentPids = await nginxWorkerPids();
        const freshPids = newNginxWorkerPids(baselineWorkerPids, currentPids);
        if (freshPids.length === 0) return null;
        addReloadObservation = {
          currentPids,
          freshPids,
          overlapPids: baselineWorkerPids.filter((pid) => currentPids.includes(pid)),
        };
        return addReloadObservation;
      }, 60000, 'new nginx worker PIDs while waits in flight');
      if (addReloadObservation.overlapPids.length === 0) {
        fail(`No baseline nginx worker PID overlapped the reloaded workers while waits were pending: baseline=${baselineWorkerPids.join(',')} current=${addReloadObservation.currentPids.join(',')}`);
      }
      if (waitQaBefore.state.settled || waitDevBefore.state.settled) {
        fail('Long task waits settled before the gateway reload completed');
      }
      const inFlightStats = await mockStats();
      if (Number(inFlightStats.gated_active) < 2) {
        fail(`Gated tasks were no longer in flight across gateway reload: ${JSON.stringify(inFlightStats)}`);
      }
      log(`Nginx reload observed: new PIDs [${addReloadObservation.freshPids.join(',')}] overlapping baseline [${addReloadObservation.overlapPids.join(',')}] with both waits pending`);
    } catch (error) {
      await stopStarted(addApply);
      fail(`${error.message}\n${addApply.state.stdout}\n${addApply.state.stderr}`);
    }
    await releaseMock();
    const longQaDone = await waitQaBefore.promise;
    const longDevDone = await waitDevBefore.promise;
    const addApplyExit = await addApply.exit;
    if (addApplyExit.status !== 0) {
      fail(`Add-architect apply failed (${addApplyExit.status}):\n${addApplyExit.stdout}\n${addApplyExit.stderr}`);
    }
    if (longQaDone.waitError || longDevDone.waitError) {
      fail(`Long task wait failed: qa=${longQaDone.waitError?.message || 'ok'} dev=${longDevDone.waitError?.message || 'ok'}`);
    }
    if (longQaDone.json?.status !== 'done' || longDevDone.json?.status !== 'done') {
      fail(`Long tasks were interrupted while adding architect: qa=${JSON.stringify(longQaDone.json)} dev=${JSON.stringify(longDevDone.json)}`);
    }
    if (dockerInspect('{{.Id}}', 'factory-developer') !== ids0.developer || dockerInspect('{{.Id}}', 'factory-qa') !== ids0.qa) {
      fail('Existing member containers changed when only architect was added');
    }
    if (dockerInspect('{{.Name}}={{.State.StartedAt}}', 'factory-developer', 'factory-qa') !== starts0) {
      fail('Existing member start times changed when only architect was added');
    }
    const architectHealth = await httpJson(`${GATEWAY}/v1/architect/health`);
    if (architectHealth.status !== 200) fail('New architect route is not reachable through gateway');
    const architectIdAdded = dockerInspect('{{.Id}}', 'factory-architect');
    log(`Added architect container ID: ${redactedId(architectIdAdded)}`);
    if (!fs.readFileSync(path.join(home, 'members-map.yaml'), 'utf8').includes('architect:')) fail('Manager map missing architect');
    const uiConfig1 = await httpJson(`${GATEWAY}/api/ui/config`, apiConfig());
    if (!uiConfig1.json?.members?.some((member) => member.route === 'architect')) fail('UI config missing architect');

    // Critical lesson through a real task result, review via authenticated dashboard proxy, verify document pointers and lesson exactly once.
    const lessonTask = await httpJson(`${GATEWAY}/v1/qa/tasks`, {
      token, method: 'POST', body: { message: 'SMOKE_REPORT_LESSON report this critical lesson', idempotency_key: 'smoke-lesson-task' },
    });
    if (lessonTask.status !== 201) fail('Lesson task submission failed');
    const lessonTaskDone = await waitTask('qa', lessonTask.json.id, token);
    if (lessonTaskDone.status !== 'done') fail(`Lesson task failed: ${JSON.stringify(lessonTaskDone)}`);
    const lessonsList = await httpJson(`${GATEWAY}/v1/qa/lessons`, { token });
    const pendingLesson = (lessonsList.json || []).find((lesson) => lesson.status === 'pending');
    if (!pendingLesson) fail('Lesson candidate was not created by task result');
    const reviewResponse = await httpJson(`${GATEWAY}/api/ui/members/qa/lessons/${pendingLesson.id}/review`, {
      method: 'POST',
      headers: {
        ...apiConfig().headers,
        'x-lesson-review': '1',
        'Content-Type': 'application/json',
      },
      body: { status: 'approved', severity: 'critical' },
    });
    if (reviewResponse.status !== 200) fail(`Critical lesson approval failed: ${reviewResponse.status} ${reviewResponse.text}`);
    const lessonDoc = await httpJson(`${GATEWAY}/v1/qa/files/agents-md`, { token });
    if (!lessonDoc.json?.content?.includes(pendingLesson.lesson) ||
        lessonDoc.json.content.split('<!-- LESSONS:START -->').length - 1 !== 1 ||
        lessonDoc.json.content.split('Please read how to work with tasks here: /var/how_to_work_with_tasks.md').length - 1 !== 1) {
      fail('Critical lesson or canonical pointers were not rendered exactly once');
    }

    // Role-only QA update: busy old task finishes with old role, racing submission sees draining response, next task uses new role.
    writeFile(home, 'roles/qa.md', '# QA_ROLE_V2\n\nAutomate regression tests and record evidence.\n');
    const oldRoleTask = await httpJson(`${GATEWAY}/v1/qa/tasks`, {
      token, method: 'POST', body: { message: 'SMOKE_LONG old-role QA task', idempotency_key: 'smoke-old-role' },
    });
    if (oldRoleTask.status !== 201) fail('Old-role QA task submission failed');
    await waitFor(async () => {
      const response = await taskStatus('qa', oldRoleTask.json.id, token);
      return response.json?.status === 'running';
    }, 15000, 'old-role QA task running');
    const oldRoleQueuedTask = await httpJson(`${GATEWAY}/v1/qa/tasks`, {
      token, method: 'POST', body: { message: 'SMOKE_LONG old-role queued QA task', idempotency_key: 'smoke-old-role-queued' },
    });
    if (oldRoleQueuedTask.status !== 201) fail('Queued old-role QA task submission failed');
    await waitFor(async () => {
      const [queuedStatus, lifecycle] = await Promise.all([
        taskStatus('qa', oldRoleQueuedTask.json.id, token),
        httpJson(`${GATEWAY}/v1/qa/lifecycle`, { token }),
      ]);
      return queuedStatus.json?.status === 'queued' && lifecycle.json?.queued === 1 && lifecycle.json?.running === 1;
    }, 15000, 'queued second QA task before role update');
    const waitOldRole = httpJson(`${GATEWAY}/v1/qa/tasks/${oldRoleTask.json.id}/wait?timeout=60`, { token, timeoutMs: 70000 })
      .catch((error) => ({ waitError: error }));
    const waitOldQueued = httpJson(`${GATEWAY}/v1/qa/tasks/${oldRoleQueuedTask.json.id}/wait?timeout=60`, { token, timeoutMs: 70000 })
      .catch((error) => ({ waitError: error }));
    const roleApply = spawn('bash', [path.join(home, 'team.sh'), 'apply', '--role-source', 'qa=file'], { cwd: tempRoot, stdio: 'pipe', env: { ...process.env, ...smokeEnv } });
    // Install the exit listener immediately after spawn so a fast exit cannot race the wait.
    const roleExitPromise = new Promise((resolve) => roleApply.once('exit', (code, signal) => resolve({ code, signal })));
    let roleApplyOut = '';
    roleApply.stdout.on('data', (chunk) => { roleApplyOut += chunk; });
    roleApply.stderr.on('data', (chunk) => { roleApplyOut += chunk; });
    try {
      await waitFor(async () => {
        const lifecycle = await httpJson(`${GATEWAY}/v1/qa/lifecycle`, { token });
        return lifecycle.status === 200 && lifecycle.json?.state === 'draining';
      }, 20000, 'QA draining during role update');
    } catch (error) {
      roleApply.kill('SIGKILL');
      await roleExitPromise;
      throw error;
    }
    const racing = await httpJson(`${GATEWAY}/v1/qa/tasks`, {
      token, method: 'POST', body: { message: 'racing submission during drain', idempotency_key: 'smoke-racing-submit' },
    });
    if (racing.status !== 503 || racing.json?.code !== 'member_draining' || !racing.headers.get('retry-after')) {
      fail(`Racing submission did not receive documented member_draining response: ${racing.status} ${racing.text}`);
    }
    const waitOldDone = await waitOldRole;
    if (waitOldDone.waitError) fail(`Old-role task wait failed: ${waitOldDone.waitError.message}`);
    if (waitOldDone.json?.status !== 'done' || !String(waitOldDone.json?.final_text || '').includes('QA_ROLE_V1')) {
      fail(`Accepted old-role task did not finish with previous instructions: ${JSON.stringify(waitOldDone.json)}`);
    }
    const waitOldQueuedDone = await waitOldQueued;
    if (waitOldQueuedDone.waitError) fail(`Queued old-role task wait failed: ${waitOldQueuedDone.waitError.message}`);
    if (waitOldQueuedDone.json?.status !== 'done' || !String(waitOldQueuedDone.json?.final_text || '').includes('QA_ROLE_V1')) {
      fail(`Queued old-role task did not finish with previous instructions: ${JSON.stringify(waitOldQueuedDone.json)}`);
    }
    const roleExit = await roleExitPromise;
    if (roleExit.code !== 0) fail(`Role-only apply failed (${roleExit.code ?? roleExit.signal}):\n${roleApplyOut}`);
    if (dockerInspect('{{.Id}}', 'factory-qa') !== ids0.qa) fail('Role-only apply replaced QA container');
    log(`Role-only QA update kept container ID: ${redactedId(ids0.qa)} (both accepted old-role tasks finished as QA_ROLE_V1)`);
    const newRoleTask = await httpJson(`${GATEWAY}/v1/qa/tasks`, {
      token, method: 'POST', body: { message: 'new-role QA task', idempotency_key: 'smoke-new-role' },
    });
    const newRoleDone = await waitTask('qa', newRoleTask.json.id, token);
    if (!String(newRoleDone.final_text || '').includes('QA_ROLE_V2')) fail('New task did not use updated QA role instructions');
    if (fs.readFileSync(path.join(home, 'members/qa/workspace/smoke-history.txt'), 'utf8') !== 'retain me\n') fail('QA workspace lost during role update');
    const lessonAfterRole = await httpJson(`${GATEWAY}/v1/qa/files/agents-md`, { token });
    if (!lessonAfterRole.json?.content?.includes(pendingLesson.lesson)) fail('Critical lesson lost during role update');

    // Combined role + Playwright replacement.
    writeFile(home, 'roles/qa.md', '# QA_ROLE_V3\n\nUse Playwright and record browser evidence.\n');
    const configPath = path.join(home, 'global_config.yaml');
    fs.writeFileSync(configPath, fs.readFileSync(configPath, 'utf8').replace(/(  qa:\n    model: mock-model\n    instruction_file: roles\/qa\.md\n)/, '$1    playwright: true\n'));
    await teamCheckedAsync(['apply', '--role-source', 'qa=file']);
    const qaIdAfterPlaywright = dockerInspect('{{.Id}}', 'factory-qa');
    if (qaIdAfterPlaywright === ids0.qa) fail('Combined role+Playwright apply did not replace QA');
    if (dockerInspect('{{.Id}}', 'factory-developer') !== ids0.developer) fail('Developer changed during QA replacement');
    if (fs.readFileSync(path.join(home, 'members/qa/workspace/smoke-history.txt'), 'utf8') !== 'retain me\n') fail('QA workspace history lost after replacement');
    const qaStatus = await httpJson(`${GATEWAY}/v1/qa/status`, { token });
    if (!qaStatus.json?.playwright_ready) fail('Playwright was not ready after replacement');
    const combinedTask = await httpJson(`${GATEWAY}/v1/qa/tasks`, {
      token, method: 'POST', body: { message: 'combined replacement check', idempotency_key: 'smoke-combined' },
    });
    const combinedDone = await waitTask('qa', combinedTask.json.id, token);
    if (!String(combinedDone.final_text || '').includes('QA_ROLE_V3')) fail('Combined replacement did not activate new role');
    log(`QA replacement IDs: before=${redactedId(ids0.qa)} after=${redactedId(qaIdAfterPlaywright)}; developer unchanged=${redactedId(ids0.developer)}`);
    const qaHistory = [
      { id: lessonTask.json.id, message: 'SMOKE_REPORT_LESSON report this critical lesson' },
      { id: oldRoleTask.json.id, message: 'SMOKE_LONG old-role QA task', includes: 'QA_ROLE_V1' },
      { id: oldRoleQueuedTask.json.id, message: 'SMOKE_LONG old-role queued QA task', includes: 'QA_ROLE_V1' },
      { id: newRoleTask.json.id, message: 'new-role QA task', includes: 'QA_ROLE_V2' },
      { id: combinedTask.json.id, message: 'combined replacement check', includes: 'QA_ROLE_V3' },
    ];
    await assertTaskHistory('qa', qaHistory, 'combined QA replacement');
    writeFile(home, 'members/architect/workspace/design.md', 'retained design\n');

    // Workflow-blocked retirement, then busy retirement with wait continuity, retained data and explicit restore.
    const configWithArchitect = fs.readFileSync(configPath, 'utf8');
    fs.writeFileSync(configPath, configWithArchitect.replace(/  architect:\n    model: mock-model\n    instruction_file: roles\/architect\.md\n/, ''));
    writeFile(home, 'flow.yaml', `name: smoke-flow
description: Disposable smoke flow
stages:
  - id: build
    name: Build
    owner: member
    member: developer
    gate: auto
    next: design
    on_failure: stop
  - id: design
    name: Design
    owner: member
    member: architect
    gate: auto
    next: verify
    on_failure: stop
  - id: verify
    name: Verify
    owner: member
    member: qa
    gate: auto
    next: done
    on_failure: stop
`);
    const architectIdBeforeBlockedRetire = dockerInspect('{{.Id}}', 'factory-architect');
    const blockedRetire = await runTeam(['apply']);
    if (blockedRetire.status !== 2 || !/design.*architect/.test(`${blockedRetire.stdout}${blockedRetire.stderr}`)) {
      fail('Workflow-blocked retirement was not blocked with the stage ID');
    }
    if (dockerInspect('{{.Id}}', 'factory-architect') !== architectIdBeforeBlockedRetire) {
      fail('Blocked retirement changed the architect container');
    }
    writeFile(home, 'flow.yaml', `name: smoke-flow
description: Disposable smoke flow
stages:
  - id: build
    name: Build
    owner: member
    member: developer
    gate: auto
    next: verify
    on_failure: stop
  - id: verify
    name: Verify
    owner: member
    member: qa
    gate: auto
    next: done
    on_failure: stop
`);
    const architectIdBeforeRetire = dockerInspect('{{.Id}}', 'factory-architect');
    const busyTask = await httpJson(`${GATEWAY}/v1/architect/tasks`, {
      token, method: 'POST', body: { message: 'SMOKE_GATED architect busy retirement task', idempotency_key: 'smoke-busy-architect' },
    });
    if (busyTask.status !== 201) fail('Architect busy task submission failed');
    await waitFor(async () => {
      const stats = await mockStats();
      if (Number(stats.gated_active) < 1) return null;
      const response = await taskStatus('architect', busyTask.json.id, token);
      return response.json?.status === 'running';
    }, 30000, 'gated architect task running');
    const waitBusy = trackWait(httpJson(`${GATEWAY}/v1/architect/tasks/${busyTask.json.id}/wait?timeout=60`, { token, timeoutMs: 70000 })
      .catch((error) => ({ waitError: error })));
    const retireApply = teamStart(['apply']);
    try {
      await waitFor(async () => {
        const lifecycle = await httpJson(`${GATEWAY}/v1/architect/lifecycle`, { token });
        return lifecycle.status === 200 && lifecycle.json?.state === 'draining' ? true : null;
      }, 30000, 'architect retirement drain');
      if (waitBusy.state.settled) fail('Busy architect wait settled before retirement drain completed');
      const retireInFlight = await mockStats();
      if (Number(retireInFlight.gated_active) < 1) fail(`Busy architect task was no longer in flight during retirement: ${JSON.stringify(retireInFlight)}`);
      if ((await runAsync('docker', ['inspect', 'factory-architect'])).status !== 0) fail('Architect container removed before its busy task completed');
    } catch (error) {
      await stopStarted(retireApply);
      fail(`${error.message}\n${retireApply.state.stdout}\n${retireApply.state.stderr}`);
    }
    await releaseMock();
    const busyDone = await waitBusy.promise;
    const retireApplyExit = await retireApply.exit;
    if (retireApplyExit.status !== 0) fail(`Architect retirement apply failed (${retireApplyExit.status}):\n${retireApplyExit.stdout}\n${retireApplyExit.stderr}`);
    if (busyDone.waitError) fail(`Busy architect task wait failed: ${busyDone.waitError.message}`);
    if (busyDone.json?.status !== 'done') fail(`Busy architect task did not finish before retirement/withdrawal: ${JSON.stringify(busyDone.json)}`);
    if (run('docker', ['inspect', 'factory-architect']).status === 0) fail('Architect container still present after retirement');
    log(`Architect retirement removed container ID: ${redactedId(architectIdBeforeRetire)}`);
    if (dockerInspect('{{.Id}}', 'factory-developer') !== ids0.developer) fail('Developer changed during architect retirement');
    if (!fs.existsSync(path.join(home, 'members/architect/workspace/design.md'))) fail('Retained architect workspace missing');
    if ((await httpJson(`${GATEWAY}/v1/architect/health`)).status !== 404) fail('Retired architect route still reachable');
    if (fs.readFileSync(path.join(home, 'members-map.yaml'), 'utf8').includes('architect:')) fail('Manager map still lists retired architect');
    const uiConfig2 = await httpJson(`${GATEWAY}/api/ui/config`, apiConfig());
    if (uiConfig2.json?.members?.some((member) => member.route === 'architect')) fail('UI still lists retired architect');
    fs.writeFileSync(configPath, configWithArchitect);
    const restorePlan = await teamCheckedAsync(['plan', '--restore', 'architect']);
    if (!/architect\s+restore/.test(restorePlan.stdout)) fail('Restore preview missing restore row');
    await teamCheckedAsync(['apply', '--restore', 'architect']);
    await waitFor(async () => (await httpJson(`${GATEWAY}/v1/architect/health`)).status === 200, 30000, 'restored architect route');
    const architectIdAfterRestore = dockerInspect('{{.Id}}', 'factory-architect');
    if (architectIdAfterRestore === architectIdBeforeRetire) fail('Restore did not create a fresh container for retained identity');
    if (fs.readFileSync(path.join(home, 'members/architect/workspace/design.md'), 'utf8') !== 'retained design\n') fail('Restored architect lost retained workspace data');
    log(`Architect restore IDs: before=${redactedId(architectIdBeforeRetire)} after=${redactedId(architectIdAfterRestore)}`);
    await assertTaskHistory('architect', [
      { id: busyTask.json.id, message: 'SMOKE_GATED architect busy retirement task' },
    ], 'architect restore');
    await assertTaskHistory('qa', qaHistory, 'architect restore');

    // Failed readiness rolls back the attempted replacement without changing the running member.
    const qaBeforeFailed = dockerInspect('{{.Id}}', 'factory-qa');
    writeFile(home, 'roles/qa.md', '# QA_ROLE_V4\n\nReadiness failure role.\n');
    fs.writeFileSync(configPath, fs.readFileSync(configPath, 'utf8').replace(/(  qa:\n    model: )mock-model(\n    instruction_file: roles\/qa\.md)/, '$1not-a-configured-model$2'));
    const readinessFailure = await runTeam(['apply', '--role-source', 'qa=file']);
    if (readinessFailure.status !== 1) fail(`Failed readiness apply returned ${readinessFailure.status}, expected 1:\n${readinessFailure.stdout}\n${readinessFailure.stderr}`);
    if (dockerInspect('{{.Id}}', 'factory-qa') !== qaBeforeFailed) fail('Failed readiness changed QA container');
    fs.writeFileSync(configPath, fs.readFileSync(configPath, 'utf8').replace(/(  qa:\n    model: )not-a-configured-model(\n    instruction_file: roles\/qa\.md)/, '$1mock-model$2'));

    // Document conflict requires explicit resolution and apply is blocked without it.
    const overridePut = await httpJson(`${GATEWAY}/v1/qa/files/agents-md`, {
      token, method: 'PUT', body: { content: '# QA_ROLE_V3\n\nLive override conflict.\n' },
    });
    if (overridePut.status !== 200) fail(`Could not create QA override: ${overridePut.status}`);
    writeFile(home, 'roles/qa.md', '# QA_ROLE_V4\n\nHost changed conflict.\n');
    const conflictPlan = await runTeam(['plan']);
    if (conflictPlan.status !== 2) fail(`Expected document conflict plan exit 2, got ${conflictPlan.status}`);
    const conflictApply = await runTeam(['apply']);
    if (conflictApply.status !== 2) fail(`Expected document conflict apply exit 2, got ${conflictApply.status}`);
    await teamCheckedAsync(['apply', '--role-source', 'qa=file']);

    // Drain timeout preserves accepted work, reports blocking route/task/queued, and does not replace QA.
    const qaBeforeTimeout = dockerInspect('{{.Id}}', 'factory-qa');
    writeFile(home, 'roles/qa.md', '# QA_ROLE_V4\n\nDrain timeout role.\n');
    const timeoutTask = await httpJson(`${GATEWAY}/v1/qa/tasks`, {
      token, method: 'POST', body: { message: 'SMOKE_LONG drain timeout task', idempotency_key: 'smoke-timeout-task' },
    });
    const timeoutApply = await runTeam(['apply', '--role-source', 'qa=file', '--drain-timeout', '1']);
    if (timeoutApply.status !== 1 || !/Drain timeout after 1s: blocking route qa/.test(`${timeoutApply.stdout}${timeoutApply.stderr}`)) {
      fail(`Drain timeout did not report expected failure:\n${timeoutApply.stdout}\n${timeoutApply.stderr}`);
    }
    const timeoutDone = await waitTask('qa', timeoutTask.json.id, token);
    if (timeoutDone.status !== 'done') fail('Drain timeout cancelled or lost accepted task');
    if (dockerInspect('{{.Id}}', 'factory-qa') !== qaBeforeTimeout) fail('Drain timeout replaced QA unexpectedly');
    await teamCheckedAsync(['apply', '--role-source', 'qa=file']);

    // Killed apply during drain leaves a journal; recover resumes idempotently and leaves QA ready.
    writeFile(home, 'roles/qa.md', '# QA_ROLE_V4\n\nKilled apply role.\n');
    const killedTask = await httpJson(`${GATEWAY}/v1/qa/tasks`, {
      token, method: 'POST', body: { message: 'SMOKE_LONG killed apply task', idempotency_key: 'smoke-killed-task' },
    });
    const killedChild = spawn('bash', [path.join(home, 'team.sh'), 'apply', '--role-source', 'qa=file'], { cwd: tempRoot, stdio: 'ignore', env: { ...process.env, ...smokeEnv } });
    // Install exit handler before racing the child against the pending journal wait.
    const killedExitPromise = new Promise((resolve) => killedChild.once('exit', (code, signal) => resolve({ code, signal })));
    try {
      await waitFor(async () => fs.existsSync(path.join(home, 'runtime', 'pending.json')), 15000, 'pending journal for killed apply');
      await sleep(300);
      killedChild.kill('SIGKILL');
    } catch (error) {
      killedChild.kill('SIGKILL');
      await killedExitPromise;
      throw error;
    }
    await killedExitPromise;
    const killedDone = await waitTask('qa', killedTask.json.id, token);
    if (killedDone.status !== 'done') fail('Killed-apply task was cancelled or lost');
    const recovered = await runTeam(['recover']);
    if (recovered.status !== 0) fail(`Recovery after killed apply failed:\n${recovered.stdout}\n${recovered.stderr}`);
    const recoveredAgain = await runTeam(['recover']);
    if (recoveredAgain.status !== 0 || !/nothing to recover/i.test(recoveredAgain.stdout)) {
      fail(`Second recovery was not a no-op:\n${recoveredAgain.stdout}\n${recoveredAgain.stderr}`);
    }
    const qaAfterRecover = await httpJson(`${GATEWAY}/v1/qa/status`, { token });
    if (qaAfterRecover.json?.admission_state !== 'ready') fail('QA was not resumed after recovery');
    await teamCheckedAsync(['apply', '--role-source', 'qa=file']);

    // Repeat apply without edits is a no-op and does not restart or rewrite containers/outputs.
    const beforeNoop = dockerInspect('{{.Name}}={{.Id}}={{.State.StartedAt}}', 'factory-developer', 'factory-qa', 'factory-architect');
    const publishedBeforeNoop = readPublishedWorkflowFiles(home);
    const manifestBeforeNoop = fs.readFileSync(path.join(home, 'ui-data', 'manifest.json'), 'utf8');
    const noop = await teamCheckedAsync(['apply']);
    if (!/No changes\./.test(noop.stdout)) fail(`Repeat apply was not a no-op:\n${noop.stdout}\n${noop.stderr}`);
    if (dockerInspect('{{.Name}}={{.Id}}={{.State.StartedAt}}', 'factory-developer', 'factory-qa', 'factory-architect') !== beforeNoop) {
      fail('Repeat apply restarted containers');
    }
    const publishedAfterNoop = readPublishedWorkflowFiles(home);
    if (publishedAfterNoop.mapText !== publishedBeforeNoop.mapText ||
        publishedAfterNoop.workflowFile !== publishedBeforeNoop.workflowFile ||
        publishedAfterNoop.workflowText !== publishedBeforeNoop.workflowText ||
        publishedAfterNoop.generation !== publishedBeforeNoop.generation ||
        fs.readFileSync(path.join(home, 'ui-data', 'manifest.json'), 'utf8') !== manifestBeforeNoop) {
      fail('Repeat apply rewrote generated outputs');
    }

    await developerMonitor.stop();
    const developerSummary = developerMonitor.summary();
    developerMonitor = null;
    if (developerSummary.failures.length > 0) {
      fail(`Unaffected developer status requests had unexpected failures: ${JSON.stringify(developerSummary.failures.slice(0, 5))}`);
    }
    log(`Developer status continuity: requests=${developerSummary.requests} failures=0`);
    log('Disposable end-to-end smoke scenarios completed successfully.');
  } catch (error) {
    failure = error;
    process.exitCode = 1;
    console.error(`[smoke16] FAILED: ${error.message}`);
    if (developerMonitor) {
      await developerMonitor.stop();
      const summary = developerMonitor.summary();
      developerMonitor = null;
      if (summary.failures.length > 0) {
        console.error(`[smoke16] Developer status failures observed: requests=${summary.requests} failures=${JSON.stringify(summary.failures.slice(0, 5))}`);
      }
    }
  } finally {
    if (developerMonitor) {
      await developerMonitor.stop();
      developerMonitor = null;
    }
    // Cleanup always includes removing the disposable mock and calling delete.sh for this installation.
    if (mockContainer) run('docker', ['rm', '-f', mockContainer]);
    if (home && fs.existsSync(path.join(home, 'delete.sh'))) {
      const deleted = run('bash', [path.join(home, 'delete.sh')], {
        cwd: project || tempRoot,
        env: { FACTORY_HOME: home },
      });
      if (deleted.status !== 0) log(`Cleanup delete.sh returned ${deleted.status}: ${deleted.stderr || deleted.stdout}`);
    }
    if (fs.existsSync(tempRoot)) {
      try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  if (failure) process.exit(1);
}

await main();
