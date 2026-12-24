import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { configureReview, loadAndValidateInputs } from './config.mjs';
import { runFreshInstallation, runInstallUpgrade } from './install.mjs';
import { inspectBootstrap } from './bootstrap.mjs';
import { waitForDockerHealth } from './health.mjs';
import { planTeam, parseTeamOptions } from './plan.mjs';
import {
  FakeDocker,
  IMAGE_IDS,
  createInstalledFixture,
  createMemberClientStub,
  defaultProbeOptions,
  writeFile,
} from './phase16-fixtures.mjs';
import { loadAppliedState, loadPendingState } from './state.mjs';
import { loadFlowDefinition } from './ui.mjs';

function createFreshRepo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-fresh-install-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFile(root, '.env', [
    'PROVIDER_API_KEY=provider-secret-value',
    'MEMBER_API_TOKEN=member-secret-token',
    'UI_USER=test-user',
    'UI_PASS=test-pass',
    '',
  ].join('\n'));
  writeFile(root, 'PROJECT.md', '# Project\n\nFresh project.\n');
  writeFile(root, 'how_to_work_with_tasks.md', '# Tasks\n\nTask guide.\n');
  writeFile(root, 'roles/dev.md', '# Developer\n\nBuild features.\n');
  writeFile(root, 'roles/qa.md', '# QA\n\nTest releases.\n');
  writeFile(root, 'global_config.yaml', `provider: anthropic
members:
  dev:
    model: claude-sonnet-4-6
    instruction_file: roles/dev.md
  qa:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
`);
  writeFile(root, 'flow.yaml', `name: fresh-flow
description: Fresh flow
stages:
  - id: build
    name: Build
    owner: member
    member: dev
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
  return root;
}

function installFetchStub(root) {
  return async (url, options = {}) => {
    const parsed = new URL(url);
    const headers = options.headers || {};
    const auth = headers.Authorization || headers.authorization;
    const json = (status, body) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (parsed.pathname.endsWith('/health')) return json(200, { ok: true });
    if (parsed.pathname.endsWith('/status')) return auth ? json(200, { model_ready: true, busy: false }) : json(401, { error: 'unauthorized' });
    if (parsed.pathname.endsWith('/files/agents-md')) {
      if (!auth) return json(401, { error: 'unauthorized' });
      const route = parsed.pathname.split('/')[2];
      const role = fs.readFileSync(path.join(root, 'roles', `${route}.md`), 'utf8');
      const content = `${role.trimEnd()}\n\nPlease read how to work with tasks here: /var/how_to_work_with_tasks.md\n\nProject details are available in /var/project.md\n`;
      return json(200, { file: 'agents-md', filename: 'AGENTS.md', content, revision: 'rev' });
    }
    if (parsed.pathname === '/ui/') {
      return auth ? new Response('<html>ui</html>', { status: 200 }) : new Response('Unauthorized', { status: 401 });
    }
    if (parsed.pathname === '/api/ui/config') {
      if (!auth) return json(401, { error: 'unauthorized' });
      const manifest = JSON.parse(fs.readFileSync(path.join(root, 'ui-data', 'manifest.json'), 'utf8'));
      const cfg = JSON.parse(fs.readFileSync(path.join(root, 'ui-data', manifest.directory, 'config.json'), 'utf8'));
      return json(200, {
        ...cfg,
        snapshot: {
          schemaVersion: 2,
          hash: manifest.snapshotHash,
          generation: manifest.generation,
          revision: manifest.revision,
        },
      });
    }
    throw new Error(`Unexpected fetch in fixture: ${url}`);
  };
}

function makeLegacy(docker, fixture) {
  fs.rmSync(path.join(fixture.root, 'runtime'), { recursive: true, force: true });
  for (const [name, container] of docker.containers) {
    delete container.Config.Labels['factory.installation'];
    if (name === 'factory-nginx') {
      container.Mounts = [{
        Source: path.join(fixture.root, 'nginx', 'members.conf'),
        Destination: '/etc/nginx/conf.d/default.conf',
        RW: false,
      }];
    }
  }
  for (const network of docker.networks.values()) network.Labels = {};
}

test('cold Playwright setup can outlast Docker health retries within the installer deadline', async () => {
  let time = 0;
  const member = { name: 'factory-qa', route: 'qa', playwright: true };
  const messages = [];
  const clock = { now: () => time, pause: ms => { time += ms; }, onProgress: msg => messages.push(msg) };
  const docker = {
    inspectContainer: () => ({
      State: { Running: true, Health: { Status: time < 100000 ? 'starting' : time < 180000 ? 'unhealthy' : 'healthy' } },
    }),
  };
  await waitForDockerHealth(docker, [member], 300000, clock);
  assert.equal(time, 180000);
  assert.equal(messages.length, 1);
  time = 0;
  await assert.rejects(waitForDockerHealth(docker, [member], 110123, clock), /110123 ms.*qa \(unhealthy\).*FACTORY_INSTALL_DOCKER_HEALTH_TIMEOUT_MS/);
  assert.equal(time, 110123);
  docker.inspectContainer = () => ({ State: { Running: false, Status: 'exited' } });
  await assert.rejects(waitForDockerHealth(docker, [member], 300000, clock), /not running.*exited/);
  assert.equal(time, 110123);
});

for (const legacy of [false, true]) {
  test(`retry after member startup timeout preserves identity, workspace and review key (${legacy ? 'c271d72' : 'checkpoint'})`, async t => {
    const root = createFreshRepo(t);
    writeFile(root, '.factory-home', '');
    fs.appendFileSync(path.join(root, 'global_config.yaml'), '    playwright: true\n');
    const docker = new FakeDocker();
    const run = () => runFreshInstallation({
      repoRoot: root, docker, inputs: loadAndValidateInputs(root), flowDefinition: loadFlowDefinition(root),
      timeouts: { dockerHealth: 20, uiHealth: 100, httpHealth: 100 },
    });
    const originalRun = docker.runDetached.bind(docker);
    docker.runDetached = (...args) => {
      const id = originalRun(...args);
      if (docker.inspectContainer(id).Name === '/factory-qa') docker.inspectContainer(id).State.Health.Status = 'unhealthy';
      return id;
    };
    await assert.rejects(run(), /Timed out.*qa \(unhealthy\)/);
    assert.equal(loadAppliedState(root, { required: false }), null);
    assert.equal(fs.existsSync(path.join(root, 'members-map.yaml')), false);
    const checkpoint = path.join(root, 'runtime/bootstrap.json');
    assert.equal(fs.statSync(checkpoint).mode & 0o777, 0o600);
    assert.doesNotMatch(fs.readFileSync(checkpoint, 'utf8'), /provider-secret-value|member-secret-token|test-pass/);
    if (legacy) fs.unlinkSync(checkpoint);
    const key = fs.readFileSync(path.join(root, 'members/.lesson-review-key'), 'utf8');
    const dev = docker.inspectContainer('factory-dev');
    const qa = docker.inspectContainer('factory-qa');
    const mount = qa.Mounts.find(m => m.Destination === '/data');
    const source = mount.Source;
    mount.Source = '/elsewhere';
    const events = [...docker.events];
    await assert.rejects(run(), /Cannot safely resume.*mount/);
    mount.Source = source;
    mount.RW = false;
    await assert.rejects(run(), /Cannot safely resume.*mount/);
    mount.RW = true;
    const labels = qa.Config.Labels;
    const installationId = labels['factory.installation'];
    labels['factory.installation'] = 'f'.repeat(32);
    await assert.rejects(run(), /Cannot safely resume.*factory.installation/);
    labels['factory.installation'] = installationId;
    if (!legacy) {
      qa.Id += '-foreign';
      await assert.rejects(run(), /container ID/);
      qa.Id = qa.Id.replace(/-foreign$/, '');
    }
    assert.deepEqual(docker.events, events);
    writeFile(root, 'members/qa/workspace/retained.txt', 'preserve');
    qa.State.Health.Status = 'healthy';
    const originalFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = originalFetch; });
    globalThis.fetch = installFetchStub(root);
    assert.ok(inspectBootstrap(root, docker, loadAndValidateInputs(root)));
    await run();
    assert.equal(docker.inspectContainer('factory-dev'), dev);
    assert.equal(docker.inspectContainer('factory-qa'), qa);
    assert.equal(loadAppliedState(root).installationId, installationId);
    assert.equal(fs.readFileSync(path.join(root, 'members/.lesson-review-key'), 'utf8'), key);
    assert.equal(fs.readFileSync(path.join(root, 'members/qa/workspace/retained.txt'), 'utf8'), 'preserve');
    assert.equal(fs.existsSync(checkpoint), false);
    assert.equal(inspectBootstrap(root, docker, loadAndValidateInputs(root)), null);
  });
}

test('retry after nginx validation failure verifies original inputs and reuses the UI', async t => {
  const root = createFreshRepo(t);
  writeFile(root, '.factory-home', '');
  const docker = new FakeDocker();
  const run = () => runFreshInstallation({
    repoRoot: root, docker, inputs: loadAndValidateInputs(root), flowDefinition: loadFlowDefinition(root),
    timeouts: { dockerHealth: 500, uiHealth: 500, httpHealth: 500 },
  });
  docker.failValidate = true;
  await assert.rejects(run(), /nginx -t failed/);
  const ui = docker.inspectContainer('factory-ui');
  assert.ok(ui);
  assert.ok(fs.existsSync(path.join(root, 'members-map.yaml')));
  const role = path.join(root, 'roles/qa.md');
  const original = fs.readFileSync(role, 'utf8');
  fs.appendFileSync(role, 'Changed role.\n');
  const events = [...docker.events];
  await assert.rejects(run(), /inputs changed/);
  assert.deepEqual(docker.events, events);
  fs.writeFileSync(role, original);
  docker.failValidate = false;
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = installFetchStub(root);
  await run();
  assert.equal(docker.inspectContainer('factory-ui'), ui);
  assert.equal(loadAppliedState(root).generation, 1);
  assert.equal(fs.existsSync(path.join(root, 'runtime/bootstrap.json')), false);
});

test('fresh setup commits generation 1 with immutable workflow and follow-up team plan is a no-op', async (t) => {
  const root = createFreshRepo(t);
  const inputs = loadAndValidateInputs(root);
  const flowDefinition = loadFlowDefinition(root);
  const docker = new FakeDocker();
  const realFetch = globalThis.fetch;
  globalThis.fetch = installFetchStub(root);
  t.after(() => { globalThis.fetch = realFetch; });
  const result = await runFreshInstallation({
    repoRoot: root,
    docker,
    inputs,
    flowDefinition,
    operationId: 'op-fresh-test',
    timeouts: { dockerReady: 100, dockerHealth: 500, uiHealth: 500, httpHealth: 500 },
  });
  assert.match(result.installationId, /^[a-f0-9]{32}$/);
  const applied = loadAppliedState(root);
  assert.equal(applied.generation, 1);
  assert.deepEqual(Object.keys(applied.routes).sort(), ['dev', 'qa']);
  assert.equal(applied.outputs.workflowFile, 'workflows/generation-1.yaml');
  assert.equal(fs.readFileSync(path.join(root, 'workflows/generation-1.yaml'), 'utf8'), fs.readFileSync(path.join(root, 'flow.yaml'), 'utf8'));
  assert.match(fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8'), /workflow_file: workflows\/generation-1\.yaml/);
  assert.ok(fs.existsSync(path.join(root, 'emergency-stop.sh')));
  assert.deepEqual(
    [...docker.containers.keys()].sort(),
    ['factory-dev', 'factory-nginx', 'factory-qa', 'factory-ui'],
  );
  for (const container of docker.containers.values()) {
    assert.equal(container.Config.Labels['factory.installation'], result.installationId);
    assert.equal(container.Config.Labels['factory.managed'], 'true');
  }
  const plan = await planTeam({
    repoRoot: root,
    docker,
    memberClient: createMemberClientStub(docker, loadAndValidateInputs(root)),
    options: parseTeamOptions([]),
  });
  assert.equal(plan.ok, true, plan.blockers?.join('\n'));
  assert.equal(plan.noChanges, true, `${plan.shared ? JSON.stringify(plan.shared) : ''}\n${plan.blocks || ''}`);
});

test('legacy install quiesces busy members, upgrades shared services, resolves role choices and keeps pending additions separate', async (t) => {
  const fixture = createInstalledFixture(t);
  const { docker, root } = fixture;
  makeLegacy(docker, fixture);
  // Pending team addition: must remain unapplied until team.sh.
  writeFile(root, 'roles/architect.md', '# Architect\n\nDesign systems.\n');
  fs.appendFileSync(path.join(root, 'global_config.yaml'), '  architect:\n    model: claude-sonnet-4-6\n    instruction_file: roles/architect.md\n');
  const oldQa = docker.inspectContainer('factory-qa');
  const oldDev = docker.inspectContainer('factory-dev');
  const oldNginx = docker.inspectContainer('factory-nginx');
  const oldUi = docker.inspectContainer('factory-ui');
  const oldMembersMap = fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8');
  // Task running in QA across the quiescence boundary.
  const qaData = oldQa.memberData;
  qaData.running = 1;
  qaData.currentTaskId = 'tsk_busy_legacy';
  let idleAt = null;
  let stopQaAt = null;
  const originalStop = docker.stopContainer.bind(docker);
  docker.stopContainer = (nameOrId, timeout) => {
    const info = docker.inspectContainer(nameOrId);
    if (info && info.Id === oldQa.Id) stopQaAt = Date.now();
    return originalStop(nameOrId, timeout);
  };
  const busyTimer = setTimeout(() => {
    qaData.running = 0;
    qaData.currentTaskId = null;
    idleAt = Date.now();
  }, 120);
  t.after(() => clearTimeout(busyTimer));
  const inputs = loadAndValidateInputs(root);
  const flowDefinition = loadFlowDefinition(root);
  const baseClient = createMemberClientStub(docker, inputs);
  const legacyClient = {
    ...baseClient,
    getLifecycle: async () => ({ ok: false, status: 404, json: { error: 'not found' } }),
  };
  const result = await runInstallUpgrade({
    repoRoot: root,
    docker,
    memberClient: legacyClient,
    inputs,
    flowDefinition,
    options: defaultProbeOptions({ timeouts: { drainPollMs: 20 } }),
    existingApplied: null,
    installationId: null,
    operationId: 'op-legacy-upgrade',
    lockAlreadyHeld: false,
    timeouts: { uiHealth: 500, dockerHealth: 500 },
  });
  assert.equal(result.exitCode, 0, result.lines?.join('\n'));
  assert.ok(idleAt !== null && stopQaAt !== null && stopQaAt >= idleAt, 'legacy worker must not be stopped before queued/running work reaches zero');
  assert.notEqual(docker.inspectContainer('factory-qa').Id, oldQa.Id);
  assert.notEqual(docker.inspectContainer('factory-dev').Id, oldDev.Id);
  assert.equal(docker.inspectContainer('factory-qa').memberData.running, 0);
  assert.notEqual(docker.inspectContainer('factory-nginx').Id, oldNginx.Id);
  assert.notEqual(docker.inspectContainer('factory-ui').Id, oldUi.Id);
  assert.equal(docker.inspectContainer('factory-nginx').Mounts[0].Destination, '/etc/nginx/conf.d');
  const applied = loadAppliedState(root);
  assert.equal(applied.generation, 1);
  assert.deepEqual(Object.keys(applied.routes).sort(), ['dev', 'qa']);
  assert.equal(applied.shared.network.legacy, true);
  assert.equal(applied.routes.qa.legacy, false);
  assert.match(fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8'), /workflow_file: workflows\/generation-1\.yaml/);
  assert.equal(fs.existsSync(path.join(root, 'workflows', 'generation-1.yaml')), true);
  assert.ok(!fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8').includes('architect:'));
  const nextPlan = await planTeam({
    repoRoot: root,
    docker,
    memberClient: createMemberClientStub(docker, inputs),
    options: parseTeamOptions([]),
  });
  assert.equal(nextPlan.ok, true, nextPlan.blockers?.join('\n'));
  const architect = nextPlan.actions.find((action) => action.route === 'architect');
  assert.equal(architect.action, 'create');
  assert.equal(nextPlan.actions.find((action) => action.route === 'qa').action, 'keep');
});

test('legacy migration blocks unresolved role conflicts without mutating Docker and honors --role-source', async (t) => {
  const fixture = createInstalledFixture(t);
  const { docker, root } = fixture;
  makeLegacy(docker, fixture);
  writeFile(root, 'roles/qa.md', '# QA Changed\n\nChanged host role instructions.\n');
  const qaData = docker.inspectContainer('factory-qa').memberData;
  qaData.docContent = qaData.docContent.replace('Test things.', 'Live API override.');
  const oldQaId = docker.inspectContainer('factory-qa').Id;
  const inputs = loadAndValidateInputs(root);
  const flowDefinition = loadFlowDefinition(root);
  const baseClient = createMemberClientStub(docker, inputs);
  const client = { ...baseClient, getLifecycle: async () => ({ ok: false, status: 404, json: { error: 'not found' } }) };
  const blocked = await runInstallUpgrade({
    repoRoot: root,
    docker,
    memberClient: client,
    inputs,
    flowDefinition,
    options: defaultProbeOptions(),
    existingApplied: null,
    installationId: null,
    operationId: 'op-legacy-conflict',
    lockAlreadyHeld: false,
    timeouts: { uiHealth: 500, dockerHealth: 500 },
  });
  assert.notEqual(blocked.exitCode, 0);
  assert.match(blocked.lines?.join('\n') || '', /--role-source qa=file or --role-source qa=live/);
  assert.equal(docker.inspectContainer('factory-qa').Id, oldQaId);
  assert.equal(loadAppliedState(root, { required: false }), null);
  assert.equal(loadPendingState(root), null);

  const applied = await runInstallUpgrade({
    repoRoot: root,
    docker,
    memberClient: client,
    inputs,
    flowDefinition,
    options: { ...defaultProbeOptions({ timeouts: { drainPollMs: 20 } }), roleSources: { qa: 'file' } },
    existingApplied: null,
    installationId: null,
    operationId: 'op-legacy-resolved',
    lockAlreadyHeld: false,
    timeouts: { uiHealth: 500, dockerHealth: 500 },
  });
  assert.equal(applied.exitCode, 0, applied.lines?.join('\n'));
  assert.equal(loadAppliedState(root).routes.qa.hostRoleDigest.includes('sha256:'), true);
  assert.match(docker.inspectContainer('factory-qa').memberData.docContent, /Changed host role instructions/);
});

test('failed legacy migration rolls back member and shared service containers and files; reinstall no-op keeps IDs', async (t) => {
  const fixture = createInstalledFixture(t);
  const { docker, root } = fixture;
  makeLegacy(docker, fixture);
  const oldContainers = Object.fromEntries(['factory-dev', 'factory-qa', 'factory-nginx', 'factory-ui'].map((name) => [name, docker.inspectContainer(name).Id]));
  const oldMap = fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8');
  const oldNginxFile = fs.existsSync(path.join(root, 'nginx', 'conf.d', 'members.conf'))
    ? fs.readFileSync(path.join(root, 'nginx', 'conf.d', 'members.conf'), 'utf8')
    : null;
  const inputs = loadAndValidateInputs(root);
  const flowDefinition = loadFlowDefinition(root);
  const baseClient = createMemberClientStub(docker, inputs);
  const client = { ...baseClient, getLifecycle: async () => ({ ok: false, status: 404, json: { error: 'not found' } }) };
  // Fail candidate readiness for QA; rollback should restore legacy QA and shared services/files.
  docker.memberDataByDataDir.get(path.join(root, 'members', 'qa', 'data')).probeOverrides.model_ready = false;
  const failed = await runInstallUpgrade({
    repoRoot: root,
    docker,
    memberClient: client,
    inputs,
    flowDefinition,
    options: defaultProbeOptions({ timeouts: { drainPollMs: 20 } }),
    existingApplied: null,
    installationId: null,
    operationId: 'op-legacy-rollback',
    lockAlreadyHeld: false,
    timeouts: { uiHealth: 500, dockerHealth: 500 },
  });
  assert.notEqual(failed.exitCode, 0);
  for (const [name, id] of Object.entries(oldContainers)) {
    assert.equal(docker.inspectContainer(name)?.Id, id, `${name} must be restored to original container`);
    assert.equal(docker.inspectContainer(name)?.State?.Running, true, `${name} must be running again`);
  }
  assert.equal(fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8'), oldMap);
  if (oldNginxFile !== null) {
    assert.equal(fs.readFileSync(path.join(root, 'nginx', 'conf.d', 'members.conf'), 'utf8'), oldNginxFile);
  }
  assert.equal(loadAppliedState(root, { required: false }), null);
  assert.equal(loadPendingState(root), null);

  // Now run a successful migration and verify a repeat install is a no-op with unchanged container IDs.
  docker.memberDataByDataDir.get(path.join(root, 'members', 'qa', 'data')).probeOverrides.model_ready = true;
  const migrated = await runInstallUpgrade({
    repoRoot: root,
    docker,
    memberClient: client,
    inputs,
    flowDefinition,
    options: defaultProbeOptions({ timeouts: { drainPollMs: 20 } }),
    existingApplied: null,
    installationId: null,
    operationId: 'op-legacy-ok',
    lockAlreadyHeld: false,
    timeouts: { uiHealth: 500, dockerHealth: 500 },
  });
  assert.equal(migrated.exitCode, 0, migrated.lines?.join('\n'));
  const applied = loadAppliedState(root);
  const idsAfter = Object.fromEntries(['factory-dev', 'factory-qa', 'factory-nginx', 'factory-ui'].map((name) => [name, docker.inspectContainer(name).Id]));
  const mapAfter = fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8');
  const workflowAfter = fs.readFileSync(path.join(root, 'workflows', 'generation-1.yaml'), 'utf8');
  const repeat = await runInstallUpgrade({
    repoRoot: root,
    docker,
    memberClient: createMemberClientStub(docker, inputs),
    inputs,
    flowDefinition,
    options: defaultProbeOptions(),
    existingApplied: applied,
    installationId: applied.installationId,
    operationId: 'op-reinstall-noop',
    lockAlreadyHeld: false,
    timeouts: { uiHealth: 500, dockerHealth: 500 },
  });
  assert.equal(repeat.exitCode, 0, repeat.lines?.join('\n'));
  for (const [name, id] of Object.entries(idsAfter)) {
    assert.equal(docker.inspectContainer(name).Id, id, `${name} must remain unchanged on repeat install`);
  }
  assert.equal(loadAppliedState(root).generation, applied.generation);
  assert.equal(fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8'), mapAfter);
  assert.equal(fs.readFileSync(path.join(root, 'workflows', 'generation-1.yaml'), 'utf8'), workflowAfter);
});
