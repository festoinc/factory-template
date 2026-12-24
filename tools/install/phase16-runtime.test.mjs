import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { planInstallationMigration } from './migration.mjs';
import { createInstalledFixture, writeFile } from './phase16-fixtures.mjs';
import { loadAndValidateInputs } from './config.mjs';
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
import {
  acquireLock,
  appliedStatePath,
  inspectLock,
  installationIdPath,
  loadAppliedState,
  loadPendingState,
  lockPath,
  newOperationId,
  readInstallationId,
  releaseLock,
  runtimeDir,
  saveAppliedState,
  savePendingState,
} from './state.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('installation identity and private runtime state enforce modes, schema versions and locking', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-state-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installationId = readInstallationId(root, { create: true });
  assert.match(installationId, /^[a-f0-9]{32}$/);
  assert.equal(fs.statSync(installationIdPath(root)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(runtimeDir(root)).mode & 0o777, 0o700);
  assert.equal(readInstallationId(root, { create: false }), installationId);

  const lock = acquireLock(root, { owner: 'test', operationId: newOperationId(), command: 'plan' });
  assert.equal(fs.statSync(lockPath(root)).mode & 0o777, 0o600);
  assert.equal(inspectLock(root).active, true);
  assert.throws(() => acquireLock(root, { owner: 'second', operationId: newOperationId() }), /Installation lock is held/);
  assert.equal(releaseLock(root, 'wrong-token'), false);
  lock.release();
  assert.equal(fs.existsSync(lockPath(root)), false);

  // A dead PID lock is detected as stale by ownership, not by age.
  fs.writeFileSync(lockPath(root), JSON.stringify({
    pid: 2147483646,
    hostname: os.hostname(),
    processStartTime: '1',
    owner: 'dead',
    operationId: 'op-dead',
    lockToken: 'x',
  }));
  assert.equal(inspectLock(root).stale, true);
  const reclaimed = acquireLock(root, { owner: 'reclaimer', operationId: newOperationId() });
  assert.equal(inspectLock(root).active, true);
  reclaimed.release();
  // Malformed locks are never guessed stale.
  fs.writeFileSync(lockPath(root), 'not-json');
  assert.equal(inspectLock(root).malformed, true);
  assert.throws(() => acquireLock(root, { owner: 'x', operationId: newOperationId() }), /unreadable installation lock/);
  fs.rmSync(lockPath(root), { force: true });

  assert.throws(
    () => saveAppliedState(root, { schemaVersion: 99, installationId, generation: 1, routes: {} }),
    /Unsupported applied state schemaVersion/,
  );
  const applied = loadAppliedState(root, { required: false });
  assert.equal(applied, null);
  assert.equal(loadPendingState(root), null);
  assert.throws(
    () => savePendingState(root, { schemaVersion: 99, operationId: 'op-abcdef', phase: 'preflight' }),
    /Invalid pending/,
  );
});

test('team.sh rejects missing installation state and team CLI rejects invalid options with exit 2', () => {
  const shell = spawnSync('bash', [path.join(REPO_ROOT, 'team.sh'), 'plan'], {
    cwd: path.dirname(REPO_ROOT),
    encoding: 'utf8',
  });
  assert.equal(shell.status, 2);
  assert.match(shell.stderr, /factory-home|team\.sh/);

  const cli = spawnSync(process.execPath, [path.join(REPO_ROOT, 'tools/install/team.mjs'), 'plan', '--drain-timeout', '0', '--bogus'], {
    encoding: 'utf8',
  });
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /positive integer|Unknown option/);
});

test('install migration preview reports required upgrades, conflicts and no-change without writing state', async (t) => {
  const fixture = createInstalledFixture(t);
  const appliedBefore = fs.readFileSync(appliedStatePath(fixture.root), 'utf8');
  const manifestPath = path.join(fixture.root, 'ui-data', 'manifest.json');
  const manifestBefore = fs.readFileSync(manifestPath, 'utf8');
  // Current fixture represents an up-to-date installation.
  const current = await planInstallationMigration({
    repoRoot: fixture.root,
    docker: fixture.docker,
    options: { errors: [], restores: [], roleSources: {} },
    memberClient: fixture.memberClient,
  });
  assert.equal(current.ok, true, current.text);
  assert.match(current.text, /No migration changes required|dashboard\s+restart/);
  assert.equal(fs.readFileSync(appliedStatePath(fixture.root), 'utf8'), appliedBefore);
  assert.equal(fs.readFileSync(manifestPath, 'utf8'), manifestBefore);

  // Legacy member without lifecycle support and a live/host role conflict requires explicit choice.
  const qaData = fixture.docker.inspectContainer('factory-qa').memberData;
  qaData.docContent = qaData.docContent.replace('Test things.', 'API override.');
  const configPath = path.join(fixture.root, 'global_config.yaml');
  fs.writeFileSync(configPath, fs.readFileSync(configPath, 'utf8').replace('Test things.', 'Test things.'));
  writeFile(fixture.root, 'roles/qa.md', '# QA\n\nChanged host file.\n');
  const migration = await planInstallationMigration({
    repoRoot: fixture.root,
    docker: fixture.docker,
    options: { errors: [], restores: [], roleSources: {} },
    memberClient: fixture.memberClient,
  });
  assert.equal(migration.ok, false);
  assert.match(migration.blockers.join('\n'), /--role-source qa=file or --role-source qa=live/);
  assert.match(migration.text, /Potential downtime:/);
});

test('delete.sh refuses unresolved or actively locked installs before touching data', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-delete-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.copyFileSync(path.join(REPO_ROOT, 'delete.sh'), path.join(root, 'delete.sh'));
  fs.chmodSync(path.join(root, 'delete.sh'), 0o755);
  fs.mkdirSync(path.join(root, 'tools', 'install'), { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, 'tools', 'install', 'script-ops.mjs'),
    path.join(root, 'tools', 'install', 'script-ops.mjs'),
  );
  const installationId = 'b'.repeat(32);
  writeFile(root, '.factory-home', 'installed\n');
  writeFile(root, 'members-map.yaml', 'members: {}\n');
  writeFile(root, 'runtime/installation-id', `${installationId}\n`);
  writeFile(root, 'runtime/applied.json', JSON.stringify({
    schemaVersion: 1,
    installationId,
    generation: 1,
    routes: {},
    retired: {},
    shared: {},
  }));
  writeFile(root, 'runtime/pending.json', JSON.stringify({
    schemaVersion: 1,
    operationId: 'op-pending-test',
    phase: 'drain',
  }));
  const pendingResult = spawnSync('bash', [path.join(root, 'delete.sh')], { encoding: 'utf8' });
  assert.equal(pendingResult.status, 1);
  assert.match(pendingResult.stderr, /unresolved apply|pending\.json/);
  assert.equal(fs.existsSync(path.join(root, 'members-map.yaml')), true);
  assert.equal(fs.existsSync(path.join(root, 'runtime', 'installation-id')), true);

  fs.rmSync(path.join(root, 'runtime/pending.json'), { force: true });
  const stat = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8');
  const close = stat.lastIndexOf(')');
  const startTime = stat.slice(close + 2).split(/\s+/)[19];
  // Use a lock whose PID/start time are alive (this test process).
  fs.writeFileSync(path.join(root, 'runtime/install.lock'), JSON.stringify({
    pid: process.pid,
    hostname: os.hostname(),
    processStartTime: startTime,
    owner: 'test',
    operationId: 'op-lock-test',
    lockToken: 'token',
  }));
  const lockedResult = spawnSync('bash', [path.join(root, 'delete.sh')], { encoding: 'utf8' });
  assert.equal(lockedResult.status, 1);
  assert.match(lockedResult.stderr, /writer|lock/i);
  assert.equal(fs.existsSync(path.join(root, 'members-map.yaml')), true);
  assert.equal(fs.existsSync(path.join(root, 'runtime', 'installation-id')), true);
});


test('install.sh --plan is read-only on a fresh checkout: no relocation, Git removal, dependency install or state writes', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-fresh-plan-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFile(root, '.env', [
    'PROVIDER_API_KEY=provider-secret-value',
    'MEMBER_API_TOKEN=member-secret-token',
    'UI_USER=test-user',
    'UI_PASS=test-pass',
    '',
  ].join('\n'));
  writeFile(root, 'PROJECT.md', '# Project\n\nPlan project.\n');
  writeFile(root, 'how_to_work_with_tasks.md', '# Tasks\n\nGuide.\n');
  writeFile(root, 'roles/dev.md', '# Developer\n\nBuild.\n');
  writeFile(root, 'global_config.yaml', `provider: anthropic
members:
  dev:
    model: claude-sonnet-4-6
    instruction_file: roles/dev.md
`);
  writeFile(root, 'flow.yaml', `name: plan-flow
stages:
  - id: build
    name: Build
    owner: member
    member: dev
    gate: auto
    next: done
    on_failure: stop
`);
  fs.copyFileSync(path.join(REPO_ROOT, 'install.sh'), path.join(root, 'install.sh'));
  fs.chmodSync(path.join(root, 'install.sh'), 0o755);
  const targetTools = path.join(root, 'tools', 'install');
  fs.mkdirSync(targetTools, { recursive: true });
  for (const entry of fs.readdirSync(path.join(REPO_ROOT, 'tools', 'install'))) {
    if (!entry.endsWith('.mjs') || entry.endsWith('.test.mjs')) continue;
    fs.copyFileSync(path.join(REPO_ROOT, 'tools', 'install', entry), path.join(targetTools, entry));
  }
  for (const file of ['package.json', 'package-lock.json']) {
    fs.copyFileSync(path.join(REPO_ROOT, 'tools', 'install', file), path.join(targetTools, file));
  }
  fs.symlinkSync(
    path.join(REPO_ROOT, 'tools', 'install', 'node_modules'),
    path.join(targetTools, 'node_modules'),
    'dir',
  );
  const bin = path.join(root, 'fake-bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'docker'), `#!/usr/bin/env bash
if [[ "$1" == "version" ]]; then printf '27.5.1\n'; exit 0; fi
if [[ "$1" == "container" && "$2" == "inspect" ]]; then echo "Error response from daemon: No such container: $3" >&2; exit 1; fi
if [[ "$1" == "inspect" ]]; then echo "Error response from daemon: No such container: $2" >&2; exit 1; fi
if [[ "$1" == "network" && "$2" == "inspect" ]]; then echo "Error response from daemon: No such network: $3" >&2; exit 1; fi
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'npm'), `#!/usr/bin/env bash
echo called > "${path.join(root, 'npm-was-called')}"
exit 1
`, { mode: 0o755 });
  const result = spawnSync('bash', [path.join(root, 'install.sh'), '--plan'], {
    cwd: root,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH || ''}` },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /Install migration plan/);
  assert.equal(fs.existsSync(path.join(root, '.git', 'HEAD')), true, 'Git metadata must remain untouched');
  assert.equal(fs.existsSync(path.join(root, '.factory')), false, 'plan must not relocate files');
  assert.equal(fs.existsSync(path.join(root, 'global_config.yaml')), true, 'inputs stay at source root');
  assert.equal(fs.existsSync(path.join(root, 'npm-was-called')), false, 'plan must not run npm');

  // The write path also validates the checkout before relocating or removing Git.
  for (const file of ['package.json', 'package-lock.json']) {
    fs.utimesSync(path.join(targetTools, file), new Date(0), new Date(0));
  }
  const flow = path.join(root, 'flow.yaml');
  fs.writeFileSync(flow, fs.readFileSync(flow, 'utf8').replace('member: dev', 'member: absent-route'));
  const invalid = spawnSync('bash', [path.join(root, 'install.sh')], {
    cwd: root,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH || ''}` },
    encoding: 'utf8',
  });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /absent-route/);
  assert.equal(fs.existsSync(path.join(root, '.factory')), false);
  assert.equal(fs.existsSync(path.join(root, '.git', 'HEAD')), true);
  assert.equal(fs.existsSync(path.join(root, 'global_config.yaml')), true);

  // Missing dependencies must fail without invoking npm ci.
  fs.rmSync(path.join(targetTools, 'node_modules'));
  fs.rmSync(path.join(root, 'npm-was-called'), { force: true });
  const missing = spawnSync('bash', [path.join(root, 'install.sh'), '--plan'], {
    cwd: root,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH || ''}` },
    encoding: 'utf8',
  });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /never installs dependencies|dependencies are missing/);
  assert.equal(fs.existsSync(path.join(root, 'npm-was-called')), false);
  assert.equal(fs.existsSync(path.join(root, '.factory')), false);
  assert.equal(fs.existsSync(path.join(root, '.git', 'HEAD')), true);
});

test('smoke nginx worker PID baseline observation handles 1, 2, 4 and 8 workers offline', () => {
  const dockerTop = (pids, masterPid = '999') => [
    'UID PID PPID C STIME TTY TIME CMD',
    `root ${masterPid} 1 0 00:00 ? 00:00:00 nginx: master process nginx -g daemon off;`,
    ...pids.map((pid) => `nginx ${pid} ${masterPid} 0 00:00 ? 00:00:00 nginx: worker process`),
  ].join('\n');

  for (const count of [1, 2, 4, 8]) {
    const baselinePids = Array.from({ length: count }, (_, index) => String(10000 + index));
    const parsedBaseline = parseNginxWorkerPids(dockerTop(baselinePids));
    assert.deepEqual(parsedBaseline, baselinePids);
    const validatedBaseline = validateNginxWorkerBaseline(parsedBaseline);
    assert.deepEqual(validatedBaseline, baselinePids);
    assert.deepEqual(newNginxWorkerPids(validatedBaseline, parsedBaseline), []);

    // During reload, new workers overlap at least one still-active baseline worker.
    const newPids = Array.from({ length: count }, (_, index) => String(30000 + index));
    const overlappingOld = count === 1 ? [baselinePids[0]] : [baselinePids[count - 1]];
    const observed = parseNginxWorkerPids(dockerTop([...newPids, ...overlappingOld]));
    assert.deepEqual(newNginxWorkerPids(validatedBaseline, observed), newPids);
    assert.ok(observed.some((pid) => validatedBaseline.includes(pid)), `${count} workers: baseline overlap expected`);

    // After old workers exit, the same new PIDs remain relative to the baseline.
    const afterOldExit = parseNginxWorkerPids(dockerTop(newPids));
    assert.deepEqual(newNginxWorkerPids(validatedBaseline, afterOldExit), newPids);
    assert.deepEqual(afterOldExit.filter((pid) => validatedBaseline.includes(pid)), []);
  }

  assert.deepEqual(parseNginxWorkerPids(''), []);
  assert.deepEqual(
    parseNginxWorkerPids('UID PID PPID CMD\nroot 55 1 nginx: worker process\nroot 55 1 nginx: worker process'),
    ['55'],
  );
  assert.throws(() => validateNginxWorkerBaseline([]), /baseline is empty/);
  assert.throws(() => newNginxWorkerPids([], ['42']), /baseline is empty/);
  assert.throws(
    () => parseNginxWorkerPids('UID PID PPID CMD\nroot bad 1 nginx: worker process'),
    /Unable to parse nginx worker PID/,
  );
});

test('disposable smoke harness contracts fail closed and mock provider entrypoint/SSE are valid offline', async (t) => {
  const smoke = path.join(REPO_ROOT, 'tools/install/smoke-phase16.mjs');
  const baseEnv = { ...process.env, DOCKER_CONTEXT: '', PROVIDER_API_KEY: '', MEMBER_API_TOKEN: '', UI_PASS: '', LESSON_REVIEW_KEY: '' };
  const emptyProblems = safetyProblems({ ...baseEnv, DOCKER_HOST: '', FACTORY_SMOKE_DISPOSABLE: '' });
  assert.ok(emptyProblems.some((line) => /DOCKER_HOST/.test(line)));
  assert.ok(emptyProblems.some((line) => /FACTORY_SMOKE_DISPOSABLE=1/.test(line)));

  for (const host of ['unix:///var/run/docker.sock', 'unix:///run/docker.sock', 'unix:////var/run/docker.sock']) {
    const problems = safetyProblems({ ...baseEnv, DOCKER_HOST: host, FACTORY_SMOKE_DISPOSABLE: '1' });
    assert.ok(problems.some((line) => /default\/shared Docker socket/.test(line)), `${host}: ${problems.join('; ')}`);
  }
  // Alias path resolving by realpath to the shared default socket must be rejected.
  const aliasProblems = safetyProblems(
    { ...baseEnv, DOCKER_HOST: 'unix:///tmp/factory-smoke-socket-alias', FACTORY_SMOKE_DISPOSABLE: '1' },
    {
      existsSync: (candidate) => candidate === '/tmp/factory-smoke-socket-alias' || candidate === '/var/run/docker.sock',
      realpathSync: (candidate) => (candidate === '/tmp/factory-smoke-socket-alias' ? '/var/run/docker.sock' : candidate),
    },
  );
  assert.ok(aliasProblems.some((line) => /resolves to the default\/shared Docker socket/.test(line)));
  const contextProblems = safetyProblems({ ...baseEnv, DOCKER_HOST: 'unix:///tmp/smoke.sock', FACTORY_SMOKE_DISPOSABLE: '1', DOCKER_CONTEXT: 'desktop-linux', FACTORY_SMOKE_DISPOSABLE_CONTEXT: '1' });
  assert.ok(contextProblems.some((line) => /DOCKER_CONTEXT overrides are rejected/.test(line)));
  assert.ok(safetyProblems({ ...baseEnv, DOCKER_HOST: 'unix:///tmp/smoke.sock', FACTORY_SMOKE_DISPOSABLE: '1', UI_PASS: 'live-secret' }).some((line) => /live-looking UI_PASS/.test(line)));
  assert.deepEqual(safetyProblems({ ...baseEnv, DOCKER_HOST: 'unix:///tmp/factory-disposable-smoke.sock', FACTORY_SMOKE_DISPOSABLE: '1' }), []);

  const armed = spawnSync(process.execPath, [smoke, '--check'], {
    encoding: 'utf8',
    env: {
      ...baseEnv,
      DOCKER_HOST: 'unix:///tmp/factory-disposable-smoke.sock',
      FACTORY_SMOKE_DISPOSABLE: '1',
    },
  });
  assert.equal(armed.status, 0, `${armed.stdout}${armed.stderr}`);
  assert.match(armed.stdout, /Safety check passed/);

  // Entrypoint injection contract: mock models are created before Pi startup marker; bash syntax remains valid.
  const sourceEntrypoint = fs.readFileSync(path.join(REPO_ROOT, 'docker/team-member/docker-entrypoint.sh'), 'utf8');
  const injected = injectMockProviderIntoEntrypoint(sourceEntrypoint, MOCK_MODELS_JSON);
  assert.ok(injected.indexOf('models.json') < injected.indexOf('export PI_CODING_AGENT_DIR'));
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-mock-entrypoint-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const tempEntrypoint = path.join(tempRoot, 'docker-entrypoint.sh');
  fs.writeFileSync(tempEntrypoint, injected, { mode: 0o755 });
  const syntax = spawnSync('bash', ['-n', tempEntrypoint], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
  const synthetic = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'DATA_DIR="$1"',
    'export PI_CODING_AGENT_DIR="${DATA_DIR}/pi-agent"',
    'printf "%s|%s\n" "$(test -f "${DATA_DIR}/pi-agent/models.json" && echo seeded)" "$(cat "${DATA_DIR}/pi-agent/models.json")"',
    '',
  ].join('\n');
  const injectedSynthetic = injectMockProviderIntoEntrypoint(synthetic, MOCK_MODELS_JSON);
  const runDir = path.join(tempRoot, 'data');
  const syntheticRun = spawnSync('bash', ['-c', injectedSynthetic, 'bash', runDir], { encoding: 'utf8' });
  assert.equal(syntheticRun.status, 0, syntheticRun.stderr);
  assert.ok(syntheticRun.stdout.startsWith('seeded|'));
  assert.deepEqual(JSON.parse(syntheticRun.stdout.slice('seeded|'.length)), JSON.parse(MOCK_MODELS_JSON));

  // Mock provider SSE contract (normal roles and report_result tool call continuation).
  const mockPath = path.join(tempRoot, 'mock-provider.mjs');
  fs.writeFileSync(mockPath, MOCK_SERVER);
  const child = spawn(process.execPath, [mockPath], {
    env: { ...process.env, SMOKE_MOCK_HOST: '127.0.0.1', SMOKE_MOCK_PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } });
  const port = await new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    const timer = setTimeout(() => reject(new Error(`mock provider did not start: ${err}`)), 5000);
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const match = /MOCK_READY=(\d+)/.exec(out);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`mock provider exited ${code}: ${err}`));
    });
  });
  const post = async (payload) => {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return response.text();
  };
  const normalSse = await post({
    model: 'mock-model',
    messages: [
      { role: 'system', content: 'role QA_ROLE_V2 instructions' },
      { role: 'user', content: 'hello role check' },
    ],
  });
  assert.match(normalSse, /MOCK_ROLES=QA_ROLE_V2/);
  assert.match(normalSse, /\[DONE\]/);
  const toolSse = await post({
    model: 'mock-model',
    tools: [{ type: 'function', function: { name: 'report_result' } }],
    messages: [{ role: 'user', content: 'SMOKE_REPORT_LESSON report it' }],
  });
  const dataLines = toolSse.split('\n').filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]');
  const chunks = dataLines.map((line) => JSON.parse(line.slice(6)));
  const toolCall = chunks.flatMap((chunk) => chunk.choices?.[0]?.delta?.tool_calls || [])[0];
  assert.equal(toolCall.function.name, 'report_result');
  const args = JSON.parse(toolCall.function.arguments);
  assert.equal(args.lesson_candidates[0].severity, 'critical');
  const toolDoneSse = await post({ model: 'mock-model', messages: [{ role: 'tool', content: '{}' }] });
  assert.match(toolDoneSse, /MOCK_REPORT_COMPLETE/);
  assert.equal(fs.existsSync(path.join(tempRoot, '..', 'members')), false);

  // Dashboard review keeps Basic auth instead of replacing it with the member bearer token.
  const basic = `Basic ${Buffer.from('smoke-user:smoke-pass').toString('base64')}`;
  const reviewHeaders = buildSmokeHttpHeaders({
    token: 'smoke-member-token',
    body: { status: 'approved', severity: 'critical' },
    headers: { Authorization: basic, 'x-lesson-review': '1' },
  });
  assert.equal(reviewHeaders.Authorization, basic);
  assert.equal(reviewHeaders['x-lesson-review'], '1');
  assert.equal(reviewHeaders['Content-Type'], 'application/json');
  const harnessSource = fs.readFileSync(smoke, 'utf8');
  const reviewCallStart = harnessSource.indexOf('members/qa/lessons/${pendingLesson.id}/review`');
  assert.ok(reviewCallStart > 0);
  const reviewCallWindow = harnessSource.slice(reviewCallStart, reviewCallStart + 260);
  assert.doesNotMatch(reviewCallWindow, /\btoken\s*,/);

  // Smoke no-op checks read the actual published workflow referenced by members-map.yaml,
  // and the child exit listeners are installed immediately after spawn.
  assert.match(harnessSource, /readPublishedWorkflowFiles\(home\)/);
  assert.doesNotMatch(harnessSource, /workflowFile.*applied\.json|generation-\$\{JSON\.parse\(fs\.readFileSync\(path\.join\(home, 'runtime', 'applied\.json'\)/);
  assert.match(harnessSource, /const roleExitPromise = new Promise\(\(resolve\) => roleApply\.once\('exit'/);
  assert.match(harnessSource, /const killedExitPromise = new Promise\(\(resolve\) => killedChild\.once\('exit'/);

  const publishedRoot = path.join(tempRoot, 'published');
  fs.mkdirSync(path.join(publishedRoot, 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(publishedRoot, 'workflows/generation-4.yaml'), 'name: published\nstages: []\n');
  fs.writeFileSync(path.join(publishedRoot, 'members-map.yaml'), 'generation: 4\nworkflow_file: workflows/generation-4.yaml\nmembers: []\n');
  const published = readPublishedWorkflowFiles(publishedRoot);
  assert.equal(published.generation, 4);
  assert.equal(published.workflowFile, 'workflows/generation-4.yaml');
  assert.equal(published.workflowText, 'name: published\nstages: []\n');
  assert.match(published.workflowHash, /^[a-f0-9]{64}$/);
  fs.writeFileSync(path.join(publishedRoot, 'members-map.yaml'), 'generation: 4\nworkflow_file: ../escape.yaml\nmembers: []\n');
  assert.throws(() => readPublishedWorkflowFiles(publishedRoot), /invalid workflow_file/);
});
