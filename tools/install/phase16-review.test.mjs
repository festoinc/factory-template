import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import YAML from 'yaml';

import { applyTeam, parseLegacyStatus, recoverTeam } from './apply.mjs';
import { DOCKER_COMPANION_IMAGE } from './docker-constants.mjs';
import { runFreshInstallation, runInstallUpgrade, renderEmergencyLauncher } from './install.mjs';
import { planTeam, parseTeamOptions } from './plan.mjs';
import {
  FakeDocker,
  createInstalledFixture,
  createMemberClientStub,
  defaultProbeOptions,
  updateMemberRole,
  writeFile,
} from './phase16-fixtures.mjs';
import { loadAppliedState, loadPendingState } from './state.mjs';
import { loadAndValidateInputs, configureReview } from './config.mjs';
import { loadFlowDefinition } from './ui.mjs';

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

function legacyClient(fixture) {
  const base = createMemberClientStub(fixture.docker, fixture.readInputs());
  return { ...base, getLifecycle: async () => ({ ok: false, status: 404, json: { error: 'not found' } }) };
}

function setServiceSpecsStale(docker) {
  docker.inspectContainer('factory-nginx').Config.Labels['factory.spec-hash'] = 'stale-gateway';
  docker.inspectContainer('factory-ui').Config.Labels['factory.spec-hash'] = 'stale-ui';
}

test('parseLegacyStatus rejects failed, missing, malformed and contradictory counts', () => {
  const bad = [
    { ok: false, status: 503, json: { error: 'unavailable' } },
    { ok: false, status: 503, json: { queued: 0, running: 0 } },
    { ok: true, status: 503, json: { queued: 0, running: 0 } },
    { ok: true, status: 200, json: {} },
    { ok: true, status: 200, json: { queued: 0 } },
    { ok: true, status: 200, json: { running: 0 } },
    { ok: true, status: 200, json: { queued: 'nope', running: 0 } },
    { ok: true, status: 200, json: { queued: -1, running: 0 } },
    { ok: true, status: 200, json: { queued: 1.5, running: 0 } },
    { ok: true, status: 200, json: { queued: 0, running: 0, queue_counts: { queued: 1, running: 0 } } },
    { ok: true, status: 200, json: { queued: 0, running: 0, queue_counts: { queued: 0, running: 1 } } },
    { ok: true, status: 200, json: { queued: 0, running: 0, busy: false, current_task_id: 'active' } },
    { ok: true, status: 200, json: { queued: 1, running: 0, busy: false } },
    { ok: true, status: 200, json: { queued: 0, running: 0, busy: 'no' } },
    { ok: true, status: 200, json: { queued: 0, running: 0, current_task_id: 42 } },
    { status: null, json: null, error: 'network failed' },
  ];
  for (const response of bad) {
    assert.equal(parseLegacyStatus(response), null, JSON.stringify(response));
  }
  assert.deepEqual(
    parseLegacyStatus({ ok: true, status: 200, json: { queued: 0, running: 0, busy: false, queue_counts: { queued: 0, running: 0 } } }),
    { queued: 0, running: 0, busy: false, taskId: null },
  );
  assert.deepEqual(
    parseLegacyStatus({ ok: true, status: 200, json: { queued: 2, running: 1, current_task_id: 'tsk_1' } }),
    { queued: 2, running: 1, busy: true, taskId: 'tsk_1' },
  );
  assert.deepEqual(parseLegacyStatus({ queued: 0, running: 0 }), { queued: 0, running: 0, busy: false, taskId: null });
});

test('legacy quiescence rejects a 503 status and restores previous routes without stopping the busy worker', async (t) => {
  const fixture = createInstalledFixture(t);
  const { docker, root } = fixture;
  makeLegacy(docker, fixture);
  const qa = docker.inspectContainer('factory-qa');
  const oldNginx = docker.inspectContainer('factory-nginx');
  const oldUi = docker.inspectContainer('factory-ui');
  qa.memberData.running = 1;
  qa.memberData.currentTaskId = 'active';
  const stoppedBusy = [];
  const originalStop = docker.stopContainer.bind(docker);
  docker.stopContainer = (id, ...args) => {
    const info = docker.inspectContainer(id);
    if (info?.memberData?.running) stoppedBusy.push([info.Name, info.memberData.currentTaskId]);
    return originalStop(id, ...args);
  };
  const base = legacyClient(fixture);
  const client = {
    ...base,
    getStatus: async () => ({ ok: false, status: 503, json: { error: 'unavailable' } }),
  };
  const result = await runInstallUpgrade({
    repoRoot: root,
    docker,
    memberClient: client,
    inputs: fixture.readInputs(),
    flowDefinition: fixture.flowDefinition,
    options: defaultProbeOptions({ timeouts: { drainPollMs: 10 } }),
    existingApplied: null,
    installationId: null,
    operationId: 'op-review-503',
    lockAlreadyHeld: false,
    timeouts: { uiHealth: 500, dockerHealth: 500 },
    logger: () => {},
  });
  assert.equal(result.exitCode, 1, (result.lines || []).join('\n'));
  assert.deepEqual(stoppedBusy, []);
  assert.equal(qa.State.Running, true);
  assert.equal(docker.inspectContainer('factory-qa').Id, qa.Id);
  assert.equal(docker.inspectContainer('factory-nginx').Id, oldNginx.Id);
  assert.equal(docker.inspectContainer('factory-nginx').State.Running, true);
  assert.equal(docker.inspectContainer('factory-ui').Id, oldUi.Id);
  assert.equal(docker.inspectContainer('factory-ui').State.Running, true);
  assert.equal(loadPendingState(root), null);
  assert.equal(fs.existsSync(path.join(root, 'runtime', 'emergency-stop.json')), false);
});

test('migration rejects foreign/misidentified services, mounts and networks before mutation, including fresh setup', async (t) => {
  const fixture = createInstalledFixture(t);
  makeLegacy(fixture.docker, fixture);
  const ui = fixture.docker.inspectContainer('factory-ui');
  ui.Config.Labels['factory.installation'] = 'f'.repeat(32);
  ui.Mounts = [{ Source: '/other/ui-data', Destination: '/ui-data', RW: false }];
  const uiId = ui.Id;
  const result = await runInstallUpgrade({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: legacyClient(fixture),
    inputs: fixture.readInputs(),
    flowDefinition: fixture.flowDefinition,
    options: defaultProbeOptions(),
    existingApplied: null,
    installationId: null,
    operationId: 'op-review-foreign',
    lockAlreadyHeld: false,
    timeouts: { uiHealth: 500, dockerHealth: 500 },
    logger: () => {},
  });
  assert.notEqual(result.exitCode, 0);
  assert.match((result.lines || []).join('\n'), /unverified factory\.installation|does not match/);
  assert.match((result.lines || []).join('\n'), /mount \/ui-data source \/other\/ui-data/);
  assert.equal(fixture.docker.inspectContainer(uiId).State.Running, true);
  assert.equal(loadPendingState(fixture.root), null);
  assert.equal(loadAppliedState(fixture.root, { required: false }), null);

  // Applied installation also rejects mismatched network labels and service IDs/mounts.
  const appliedFixture = createInstalledFixture(t);
  appliedFixture.docker.networks.get('factory-net').Labels = {
    'factory.managed': 'true',
    'factory.installation': 'e'.repeat(32),
  };
  const beforeIds = Object.fromEntries([...appliedFixture.docker.containers].map(([name, c]) => [name, c.Id]));
  const netResult = await runInstallUpgrade({
    repoRoot: appliedFixture.root,
    docker: appliedFixture.docker,
    memberClient: appliedFixture.memberClient,
    inputs: appliedFixture.readInputs(),
    flowDefinition: appliedFixture.flowDefinition,
    options: defaultProbeOptions(),
    existingApplied: appliedFixture.applied,
    installationId: appliedFixture.installationId,
    operationId: 'op-review-net',
    lockAlreadyHeld: false,
    timeouts: { uiHealth: 500, dockerHealth: 500 },
    logger: () => {},
  });
  assert.equal(netResult.exitCode, 2);
  assert.match((netResult.lines || []).join('\n'), /factory-net belongs to installation/);
  for (const [name, id] of Object.entries(beforeIds)) {
    assert.equal(appliedFixture.docker.inspectContainer(name).Id, id);
    assert.equal(appliedFixture.docker.inspectContainer(name).State.Running, true);
  }

  // Fresh setup must reject an existing expected container or unverified factory-net before creating state.
  const freshRoot = fs.mkdtempSync(path.join(path.dirname(fixture.root), 'factory-fresh-foreign-'));
  t.after(() => fs.rmSync(freshRoot, { recursive: true, force: true }));
  writeFile(freshRoot, '.env', [
    'PROVIDER_API_KEY=provider-secret-value',
    'MEMBER_API_TOKEN=member-secret-token',
    'UI_USER=test-user',
    'UI_PASS=test-pass',
    '',
  ].join('\n'));
  writeFile(freshRoot, 'PROJECT.md', '# Project\n\nFresh project.\n');
  writeFile(freshRoot, 'how_to_work_with_tasks.md', '# Tasks\n\nGuide.\n');
  writeFile(freshRoot, 'roles/dev.md', '# Developer\n\nBuild.\n');
  writeFile(freshRoot, 'global_config.yaml', `provider: anthropic
members:
  dev:
    model: claude-sonnet-4-6
    instruction_file: roles/dev.md
`);
  writeFile(freshRoot, 'flow.yaml', 'name: fresh\nstages: []\n');
  const freshInputs = loadAndValidateInputs(freshRoot);
  const freshFlow = loadFlowDefinition(freshRoot);
  const freshDocker = new FakeDocker();
  freshDocker.containers.set('factory-ui', {
    Id: 'foreign-ui',
    Name: '/factory-ui',
    Image: 'sha256:ui',
    Config: { Labels: { owner: 'foreign' } },
    State: { Running: true, Status: 'running' },
    Mounts: [],
    NetworkSettings: { Networks: { 'factory-net': {} } },
  });
  const freshResult = await runFreshInstallation({
    repoRoot: freshRoot,
    docker: freshDocker,
    inputs: freshInputs,
    flowDefinition: freshFlow,
    operationId: 'op-review-fresh-foreign',
    timeouts: { dockerReady: 100, dockerHealth: 200, uiHealth: 200, httpHealth: 200 },
  }).catch((error) => ({ ok: false, error }));
  assert.equal(freshResult.ok, false);
  assert.match(String(freshResult.error?.message || ''), /already exists|Refusing fresh installation/);
  assert.equal(freshDocker.inspectContainer('foreign-ui').State.Running, true);
  assert.equal(fs.existsSync(path.join(freshRoot, 'runtime', 'installation-id')), false);

  const freshNetDocker = new FakeDocker();
  freshNetDocker.networks.set('factory-net', { Id: 'foreign-net', Name: 'factory-net', Labels: {} });
  const freshNetResult = await runFreshInstallation({
    repoRoot: freshRoot,
    docker: freshNetDocker,
    inputs: freshInputs,
    flowDefinition: freshFlow,
    operationId: 'op-review-fresh-net',
    timeouts: { dockerReady: 100, dockerHealth: 200, uiHealth: 200, httpHealth: 200 },
  }).catch((error) => ({ ok: false, error }));
  assert.equal(freshNetResult.ok, false);
  assert.match(String(freshNetResult.error?.message || ''), /network factory-net already exists/);
  assert.equal(fs.existsSync(path.join(freshRoot, 'runtime', 'installation-id')), false);
});

test('explicit install restart brings stopped engines/workers/UI/gateway up in order and clears marker only on verified success', async (t) => {
  const fixture = createInstalledFixture(t);
  const { docker, root } = fixture;
  const oldIds = Object.fromEntries([...docker.containers].map(([name, c]) => [name, c.Id]));
  for (const container of docker.containers.values()) docker.stopContainer(container.Id);
  fs.writeFileSync(path.join(root, 'runtime', 'emergency-stop.json'), '{}');
  writeFile(root, 'emergency-stop.sh', '#!/usr/bin/env bash\necho stale launcher\n', 0o755);
  const events = [];
  const originalStart = docker.startContainer.bind(docker);
  docker.startContainer = (nameOrId) => {
    events.push(String(nameOrId));
    return originalStart(nameOrId);
  };
  for (const method of ['getRole', 'getLifecycle', 'getStatus']) {
    const real = fixture.memberClient[method];
    fixture.memberClient[method] = async (route, ...args) =>
      docker.inspectContainer(`factory-${route}`)?.State?.Running ? real(route, ...args) : { ok: false, status: 502, json: null };
  }
  const result = await runInstallUpgrade({
    repoRoot: root,
    docker,
    memberClient: fixture.memberClient,
    inputs: fixture.readInputs(),
    flowDefinition: fixture.flowDefinition,
    options: defaultProbeOptions(),
    existingApplied: fixture.applied,
    installationId: fixture.installationId,
    operationId: 'op-review-stopped',
    lockAlreadyHeld: false,
    timeouts: { uiHealth: 500, dockerHealth: 500 },
    logger: () => {},
  });
  assert.equal(result.exitCode, 0, (result.lines || []).join('\n'));
  for (const [name, id] of Object.entries(oldIds)) {
    assert.equal(docker.inspectContainer(name).Id, id, `${name} must be preserved on restart`);
    assert.equal(docker.inspectContainer(name).State.Running, true, `${name} must be running`);
  }
  assert.ok(events.indexOf('factory-dev') < events.indexOf('factory-ui'), `worker before UI: ${events.join(',')}`);
  assert.ok(events.indexOf('factory-ui') < events.indexOf('factory-nginx'), `UI before gateway: ${events.join(',')}`);
  assert.equal(fs.existsSync(path.join(root, 'runtime', 'emergency-stop.json')), false);
  assert.equal(fs.readFileSync(path.join(root, 'emergency-stop.sh'), 'utf8'), renderEmergencyLauncher(root));

  // Marker must NOT be cleared when no-op verification fails.
  for (const container of docker.containers.values()) docker.stopContainer(container.Id);
  fs.writeFileSync(path.join(root, 'runtime', 'emergency-stop.json'), '{}');
  const failedVerify = await runInstallUpgrade({
    repoRoot: root,
    docker,
    memberClient: fixture.memberClient,
    inputs: fixture.readInputs(),
    flowDefinition: fixture.flowDefinition,
    options: defaultProbeOptions({ failUiProbe: true }),
    existingApplied: fixture.applied,
    installationId: fixture.installationId,
    operationId: 'op-review-restart-verify-fail',
    lockAlreadyHeld: false,
    timeouts: { uiHealth: 500, dockerHealth: 500 },
    logger: () => {},
  });
  assert.notEqual(failedVerify.exitCode, 0);
  assert.equal(fs.existsSync(path.join(root, 'runtime', 'emergency-stop.json')), true);
});

test('stopped factory with pending pre-commit journal recovers and restarts via installer', async (t) => {
  const fixture = createInstalledFixture(t);
  const { docker, root } = fixture;
  const originalConfig = fs.readFileSync(path.join(root, 'global_config.yaml'), 'utf8');
  const originalRole = fs.readFileSync(path.join(root, 'roles', 'qa.md'), 'utf8');
  const qaBefore = docker.inspectContainer('factory-qa');
  updateMemberRole(root, 'roles/qa.md', '# QA\n\nStopped pending precommit role.\n');
  fs.writeFileSync(
    path.join(root, 'global_config.yaml'),
    originalConfig.replace(/(  qa:\n    model: claude-sonnet-4-6\n    instruction_file: roles\/qa\.md\n)/, '$1    playwright: true\n'),
  );
  const crashed = await applyTeam({
    repoRoot: root,
    docker,
    memberClient: createMemberClientStub(docker, loadAndValidateInputs(root)),
    options: {
      ...defaultProbeOptions(),
      hooks: {
        beforeCommit: async () => {
          const error = new Error('simulated crash before commit');
          error.simulateCrash = true;
          throw error;
        },
      },
    },
  });
  assert.equal(crashed.exitCode, 3, crashed.lines.join('\n'));
  assert.ok(loadPendingState(root));
  // Restore host inputs to the old applied baseline and simulate emergency stop of every container.
  fs.writeFileSync(path.join(root, 'global_config.yaml'), originalConfig);
  fs.writeFileSync(path.join(root, 'roles', 'qa.md'), originalRole);
  for (const container of docker.containers.values()) docker.stopContainer(container.Id);
  fs.writeFileSync(path.join(root, 'runtime', 'emergency-stop.json'), '{}');
  for (const method of ['getRole', 'getLifecycle', 'getStatus']) {
    const real = fixture.memberClient[method];
    fixture.memberClient[method] = async (route, ...args) =>
      docker.inspectContainer(`factory-${route}`)?.State?.Running ? real(route, ...args) : { ok: false, status: 502, json: null };
  }
  const result = await runInstallUpgrade({
    repoRoot: root,
    docker,
    memberClient: fixture.memberClient,
    inputs: fixture.readInputs(),
    flowDefinition: fixture.flowDefinition,
    options: defaultProbeOptions(),
    existingApplied: fixture.applied,
    installationId: fixture.installationId,
    operationId: 'op-review-stopped-pending',
    lockAlreadyHeld: false,
    timeouts: { uiHealth: 500, dockerHealth: 500 },
    logger: () => {},
  });
  assert.equal(result.exitCode, 0, (result.lines || []).join('\n'));
  assert.equal(loadPendingState(root), null);
  assert.equal(fs.existsSync(path.join(root, 'runtime', 'emergency-stop.json')), false);
  assert.equal(docker.inspectContainer('factory-qa').Id, qaBefore.Id);
  assert.equal(docker.inspectContainer('factory-qa').State.Running, true);
  assert.equal(docker.inspectContainer('factory-qa').memberData.state, 'ready');
  for (const name of ['factory-nginx', 'factory-ui', 'factory-dev']) {
    assert.equal(docker.inspectContainer(name).State.Running, true, `${name} running after recovery`);
  }
});

test('stopped factory with pending post-commit journal finishes cleanup and clears marker', async (t) => {
  const fixture = createInstalledFixture(t);
  const { docker, root } = fixture;
  const originalConfig = fs.readFileSync(path.join(root, 'global_config.yaml'), 'utf8');
  updateMemberRole(root, 'roles/qa.md', '# QA\n\nStopped pending postcommit role.\n');
  fs.writeFileSync(
    path.join(root, 'global_config.yaml'),
    originalConfig.replace(/(  qa:\n    model: claude-sonnet-4-6\n    instruction_file: roles\/qa\.md\n)/, '$1    playwright: true\n'),
  );
  const originalRemove = docker.removeContainer.bind(docker);
  let injected = false;
  docker.removeContainer = (...args) => {
    const info = docker.inspectContainer(args[0]);
    if (!injected && info && String(info.Name).includes('--rollback-')) {
      injected = true;
      throw new Error('simulated cleanup failure');
    }
    return originalRemove(...args);
  };
  const result = await applyTeam({
    repoRoot: root,
    docker,
    memberClient: createMemberClientStub(docker, loadAndValidateInputs(root)),
    options: defaultProbeOptions(),
  });
  assert.equal(result.exitCode, 3, result.lines.join('\n'));
  assert.ok(loadPendingState(root));
  const appliedBefore = loadAppliedState(root);
  for (const container of docker.containers.values()) docker.stopContainer(container.Id);
  fs.writeFileSync(path.join(root, 'runtime', 'emergency-stop.json'), '{}');
  const inputs = loadAndValidateInputs(root);
  for (const method of ['getRole', 'getLifecycle', 'getStatus']) {
    const real = fixture.memberClient[method];
    fixture.memberClient[method] = async (route, ...args) =>
      docker.inspectContainer(`factory-${route}`)?.State?.Running ? real(route, ...args) : { ok: false, status: 502, json: null };
  }
  const recovered = await runInstallUpgrade({
    repoRoot: root,
    docker,
    memberClient: fixture.memberClient,
    inputs,
    flowDefinition: fixture.flowDefinition,
    options: defaultProbeOptions(),
    existingApplied: appliedBefore,
    installationId: fixture.installationId,
    operationId: 'op-review-stopped-postcommit',
    lockAlreadyHeld: false,
    timeouts: { uiHealth: 500, dockerHealth: 500 },
    logger: () => {},
  });
  assert.equal(recovered.exitCode, 0, (recovered.lines || []).join('\n'));
  assert.equal(loadPendingState(root), null);
  assert.equal(fs.existsSync(path.join(root, 'runtime', 'emergency-stop.json')), false);
  assert.equal(docker.inspectContainer('factory-qa').State.Running, true);
  assert.equal(docker.inspectContainer('factory-qa').memberData.state, 'ready');
  assert.equal([...docker.containers.values()].some((entry) => String(entry.Name).includes('--rollback-')), false);
});

test('failed UI rename rolls back journaled service swaps; crash before/after commit recovers repeatedly', async (t) => {
  // Immediate failure on UI rename: gateway untouched, UI restored, journal cleared.
  {
    const fixture = createInstalledFixture(t);
    const { docker, root } = fixture;
    setServiceSpecsStale(docker);
    const oldUi = docker.inspectContainer('factory-ui');
    const oldGateway = docker.inspectContainer('factory-nginx');
    const oldMap = fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8');
    const oldNginx = fs.readFileSync(path.join(root, 'nginx', 'conf.d', 'members.conf'), 'utf8');
    const oldManifest = fs.readFileSync(path.join(root, 'ui-data', 'manifest.json'), 'utf8');
    const rename = docker.renameContainer.bind(docker);
    docker.renameContainer = (id, name) => {
      if (id === oldUi.Id) throw new Error('simulated rename failure');
      return rename(id, name);
    };
    const result = await runInstallUpgrade({
      repoRoot: root,
      docker,
      memberClient: fixture.memberClient,
      inputs: fixture.readInputs(),
      flowDefinition: fixture.flowDefinition,
      options: defaultProbeOptions(),
      existingApplied: fixture.applied,
      installationId: fixture.installationId,
      operationId: 'op-review-rename-fail',
      lockAlreadyHeld: false,
      timeouts: { uiHealth: 500, dockerHealth: 500 },
      logger: () => {},
    });
    assert.equal(result.exitCode, 1, (result.lines || []).join('\n'));
    assert.equal(docker.inspectContainer('factory-ui').Id, oldUi.Id);
    assert.equal(docker.inspectContainer('factory-ui').State.Running, true);
    assert.equal(docker.inspectContainer('factory-nginx').Id, oldGateway.Id);
    assert.equal(docker.inspectContainer('factory-nginx').State.Running, true);
    assert.equal(loadPendingState(root), null);
    assert.equal(fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8'), oldMap);
    assert.equal(fs.readFileSync(path.join(root, 'nginx', 'conf.d', 'members.conf'), 'utf8'), oldNginx);
    assert.equal(fs.readFileSync(path.join(root, 'ui-data', 'manifest.json'), 'utf8'), oldManifest);
  }

  // Crash after UI replacement and gateway stop: journal exists and recovery restores both services.
  {
    const fixture = createInstalledFixture(t);
    const { docker, root } = fixture;
    setServiceSpecsStale(docker);
    const oldUi = docker.inspectContainer('factory-ui');
    const oldGateway = docker.inspectContainer('factory-nginx');
    let sawJournalBeforeMutation = false;
    const crashed = await runInstallUpgrade({
      repoRoot: root,
      docker,
      memberClient: fixture.memberClient,
      inputs: fixture.readInputs(),
      flowDefinition: fixture.flowDefinition,
      options: {
        ...defaultProbeOptions(),
        serviceSwapHook: async ({ key, stage, pending }) => {
          if (key === 'dashboard' && stage === 'intent') {
            const onDisk = loadPendingState(root);
            assert.ok(onDisk && onDisk.rollback.serviceSwaps.dashboard.previous.containerId === oldUi.Id);
            sawJournalBeforeMutation = true;
          }
          if (key === 'gateway' && stage === 'stopped') {
            assert.equal(pending.rollback.serviceSwaps.dashboard.stage, 'replaced');
            const error = new Error('simulated service crash');
            error.simulateCrash = true;
            throw error;
          }
        },
      },
      existingApplied: fixture.applied,
      installationId: fixture.installationId,
      operationId: 'op-review-service-crash',
      lockAlreadyHeld: false,
      timeouts: { uiHealth: 500, dockerHealth: 500 },
      logger: () => {},
    });
    assert.equal(crashed.exitCode, 3, (crashed.lines || []).join('\n'));
    assert.equal(sawJournalBeforeMutation, true);
    assert.ok(loadPendingState(root), 'service crash must leave a journal');
    const recovered = await recoverTeam({
      repoRoot: root,
      docker,
      memberClient: fixture.memberClient,
      options: defaultProbeOptions(),
    });
    assert.equal(recovered.exitCode, 0, (recovered.lines || []).join('\n'));
    assert.equal(loadPendingState(root), null);
    assert.equal(docker.inspectContainer('factory-ui').Id, oldUi.Id);
    assert.equal(docker.inspectContainer('factory-ui').State.Running, true);
    assert.equal(docker.inspectContainer('factory-nginx').Id, oldGateway.Id);
    assert.equal(docker.inspectContainer('factory-nginx').State.Running, true);
    assert.equal([...docker.containers.values()].some((entry) => String(entry.Name).includes('--rollback-')), false);
    const second = await recoverTeam({
      repoRoot: root,
      docker,
      memberClient: fixture.memberClient,
      options: defaultProbeOptions(),
    });
    assert.equal(second.exitCode, 0);
    assert.equal(second.noop, true);
  }

  // Crash after commit during cleanup: recovery removes only verified old service rollback containers.
  {
    const fixture = createInstalledFixture(t);
    const { docker, root } = fixture;
    setServiceSpecsStale(docker);
    updateMemberRole(root, 'roles/qa.md', '# QA\n\nService crash after commit.\n');
    const oldGateway = docker.inspectContainer('factory-nginx');
    const oldUi = docker.inspectContainer('factory-ui');
    const crashed = await runInstallUpgrade({
      repoRoot: root,
      docker,
      memberClient: fixture.memberClient,
      inputs: fixture.readInputs(),
      flowDefinition: fixture.flowDefinition,
      options: defaultProbeOptions(),
      hooks: {
        afterJournal: async ({ phase }) => {
          if (phase === 'committed') {
            const error = new Error('simulated post-commit service cleanup crash');
            error.simulateCrash = true;
            throw error;
          }
        },
      },
      existingApplied: fixture.applied,
      installationId: fixture.installationId,
      operationId: 'op-review-service-postcommit',
      lockAlreadyHeld: false,
      timeouts: { uiHealth: 500, dockerHealth: 500 },
      logger: () => {},
    });
    assert.equal(crashed.exitCode, 3, (crashed.lines || []).join('\n'));
    assert.ok(loadPendingState(root));
    assert.equal(loadAppliedState(root).generation, 2);
    const recovered = await recoverTeam({
      repoRoot: root,
      docker,
      memberClient: fixture.memberClient,
      options: defaultProbeOptions(),
    });
    assert.equal(recovered.exitCode, 0, (recovered.lines || []).join('\n'));
    assert.equal(loadPendingState(root), null);
    assert.equal(docker.inspectContainer('factory-nginx').Id === oldGateway.Id, false);
    assert.equal(docker.inspectContainer('factory-ui').Id === oldUi.Id, false);
    assert.equal([...docker.containers.values()].some((entry) => String(entry.Name).includes('--rollback-')), false);
    assert.equal(docker.inspectContainer('factory-qa').memberData.state, 'ready');
    const second = await recoverTeam({
      repoRoot: root,
      docker,
      memberClient: fixture.memberClient,
      options: defaultProbeOptions(),
    });
    assert.equal(second.exitCode, 0);
    assert.equal(second.noop, true);
  }
});

test('recovery refuses to remove an unverified replacement service and retries after correction', async (t) => {
  const fixture = createInstalledFixture(t);
  const { docker, root } = fixture;
  setServiceSpecsStale(docker);
  const oldUi = docker.inspectContainer('factory-ui');
  const crashed = await runInstallUpgrade({
    repoRoot: root,
    docker,
    memberClient: fixture.memberClient,
    inputs: fixture.readInputs(),
    flowDefinition: fixture.flowDefinition,
    options: {
      ...defaultProbeOptions(),
      serviceSwapHook: async ({ key, stage }) => {
        if (key === 'gateway' && stage === 'intent') {
          const error = new Error('simulated crash with replaced UI');
          error.simulateCrash = true;
          throw error;
        }
      },
    },
    existingApplied: fixture.applied,
    installationId: fixture.installationId,
    operationId: 'op-review-unverified-service',
    lockAlreadyHeld: false,
    timeouts: { uiHealth: 500, dockerHealth: 500 },
    logger: () => {},
  });
  assert.equal(crashed.exitCode, 3, (crashed.lines || []).join('\n'));
  const newUi = docker.inspectContainer('factory-ui');
  assert.notEqual(newUi.Id, oldUi.Id);
  // Tamper with the replacement identity; recovery must not remove it or overwrite evidence.
  newUi.Config.Labels['factory.installation'] = 'd'.repeat(32);
  const failed = await recoverTeam({
    repoRoot: root,
    docker,
    memberClient: fixture.memberClient,
    options: defaultProbeOptions(),
  });
  assert.equal(failed.exitCode, 3, (failed.lines || []).join('\n'));
  assert.ok(loadPendingState(root));
  assert.equal(docker.inspectContainer('factory-ui').Id, newUi.Id, 'unverified replacement must remain');
  assert.ok(docker.inspectContainer(oldUi.Id), 'old rollback container must remain preserved');

  newUi.Config.Labels['factory.installation'] = fixture.installationId;
  const retried = await recoverTeam({
    repoRoot: root,
    docker,
    memberClient: fixture.memberClient,
    options: defaultProbeOptions(),
  });
  assert.equal(retried.exitCode, 0, (retried.lines || []).join('\n'));
  assert.equal(loadPendingState(root), null);
  assert.equal(docker.inspectContainer('factory-ui').Id, oldUi.Id);
  assert.equal(docker.inspectContainer('factory-ui').State.Running, true);
});


function fileHash(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function assertPublishedOutputsConsistent(root) {
  const applied = loadAppliedState(root);
  assert.ok(Number.isInteger(applied.generation) && applied.generation >= 1);
  const mapPath = path.join(root, 'members-map.yaml');
  const mapText = fs.readFileSync(mapPath, 'utf8');
  const map = YAML.parse(mapText);
  assert.equal(map.generation, applied.generation);
  assert.equal(map.workflow_file, applied.outputs.workflowFile);
  assert.equal(fileHash(mapPath), applied.outputs.membersMapHash);
  const workflowPath = path.join(root, ...applied.outputs.workflowFile.split('/'));
  assert.equal(fs.existsSync(workflowPath), true, `missing ${applied.outputs.workflowFile}`);
  assert.equal(fileHash(workflowPath), applied.outputs.workflowHash);
  const nginxPath = path.join(root, 'nginx', 'conf.d', 'members.conf');
  assert.equal(fileHash(nginxPath), applied.outputs.nginxConfigHash);
  const manifestPath = path.join(root, 'ui-data', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.generation, applied.outputs.uiGeneration);
  assert.equal(manifest.revision, applied.outputs.uiManifestRevision);
  assert.equal(manifest.snapshotHash, applied.outputs.uiSnapshotHash);
  return applied;
}

function appendQaOption(root, lines) {
  const configPath = path.join(root, 'global_config.yaml');
  fs.appendFileSync(configPath, lines);
}

function removeQaOptions(root, block) {
  const configPath = path.join(root, 'global_config.yaml');
  const current = fs.readFileSync(configPath, 'utf8');
  assert.ok(current.includes(block));
  fs.writeFileSync(configPath, current.replace(block, ''));
}

function makeClient(fixture) {
  return createMemberClientStub(fixture.docker, fixture.readInputs());
}

test('planner validates applied mounts/companions when enabling isolated Debian QA, rolls back failure, then follows with no-op', async (t) => {
  const fixture = createInstalledFixture(t);
  const { root, docker } = fixture;
  const qaBefore = docker.inspectContainer('factory-qa');
  const devBefore = docker.inspectContainer('factory-dev');
  const oldMap = fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8');
  const oldNginx = fs.readFileSync(path.join(root, 'nginx/conf.d/members.conf'), 'utf8');
  fs.mkdirSync(path.join(root, 'members/qa/workspace'), { recursive: true });
  fs.writeFileSync(path.join(root, 'members/qa/workspace/data.txt'), 'keep qa data\n');
  appendQaOption(root, '    image: debian-full\n    docker_access: isolated\n');

  const plan = await planTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: parseTeamOptions([]),
  });
  assert.equal(plan.ok, true, plan.blockers.join('\n'));
  assert.equal(plan.actions.find((entry) => entry.route === 'dev').action, 'keep');
  const qaAction = plan.actions.find((entry) => entry.route === 'qa');
  assert.equal(qaAction.action, 'replace');
  assert.match(qaAction.reason, /image profile changed to debian-full/);
  assert.match(qaAction.reason, /Docker access setting changed/);
  assert.equal(plan.requiresBuild.some((entry) => entry.key === 'debian-full:docker'), true);

  // Roll back the first enabling attempt at the UI probe: old member stays, staged engine/network are cleaned.
  const failed = await applyTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: defaultProbeOptions({ failUiProbe: true }),
  });
  assert.equal(failed.exitCode, 1, failed.lines.join('\n'));
  assert.equal(docker.inspectContainer('factory-qa').Id, qaBefore.Id);
  assert.equal(docker.inspectContainer('factory-qa').State.Running, true);
  assert.equal(docker.inspectContainer('factory-dev').Id, devBefore.Id);
  assert.equal(docker.inspectContainer('factory-docker_qa'), null);
  assert.equal(docker.inspectNetwork('factory-docker-net_qa'), null);
  assert.equal(fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8'), oldMap);
  assert.equal(fs.readFileSync(path.join(root, 'nginx/conf.d/members.conf'), 'utf8'), oldNginx);
  assert.equal(loadAppliedState(root).generation, 1);
  assert.equal(loadPendingState(root), null);

  const applied = await applyTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: defaultProbeOptions(),
  });
  assert.equal(applied.exitCode, 0, applied.lines.join('\n'));
  const qaAfter = docker.inspectContainer('factory-qa');
  const companion = docker.inspectContainer('factory-docker_qa');
  assert.notEqual(qaAfter.Id, qaBefore.Id);
  assert.equal(qaAfter.Image, docker.imageIds['team-member:debian-full']);
  assert.equal(docker.inspectContainer('factory-dev').Id, devBefore.Id);
  assert.equal(docker.inspectContainer('factory-dev').Image, devBefore.Image);
  assert.ok(companion && companion.State.Running === true);
  assert.ok(qaAfter.Mounts.some((mount) => mount.Destination === '/run/factory-docker'));
  assert.ok(docker.inspectNetwork('factory-docker-net_qa'));
  assert.equal(fs.readFileSync(path.join(root, 'members/qa/workspace/data.txt'), 'utf8'), 'keep qa data\n');
  const state = assertPublishedOutputsConsistent(root);
  assert.equal(state.routes.qa.imageTag, 'team-member:debian-full');
  assert.equal(state.routes.dev.imageId, devBefore.Image);
  assert.equal(state.routes.dev.imageId, state.profiles.default.imageId);
  assert.equal(state.routes.qa.companion.imageId, docker.imageIds[DOCKER_COMPANION_IMAGE]);

  const repeatPlan = await planTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: parseTeamOptions([]),
  });
  assert.equal(repeatPlan.ok, true, repeatPlan.blockers.join('\n'));
  assert.equal(repeatPlan.noChanges, true);
  const repeatApply = await applyTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: defaultProbeOptions(),
  });
  assert.equal(repeatApply.exitCode, 0, repeatApply.lines.join('\n'));
  assert.equal(repeatApply.noChanges, true);
  assert.equal(docker.inspectContainer('factory-qa').Id, qaAfter.Id);
  assert.equal(loadAppliedState(root).generation, 2);

  // Retiring and restoring isolated QA must treat the recorded old companion as ours, not foreign drift.
  const configPath = path.join(root, 'global_config.yaml');
  const savedConfig = fs.readFileSync(configPath, 'utf8');
  const flowPath = path.join(root, 'flow.yaml');
  const savedFlow = fs.readFileSync(flowPath, 'utf8');
  fs.writeFileSync(flowPath, `name: smoke-flow
description: retiring qa
stages:
  - id: build
    name: Build
    owner: member
    member: dev
    gate: auto
    next: done
    on_failure: stop
`);
  const qaBlock = `  qa:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    image: debian-full
    docker_access: isolated
`;
  assert.ok(savedConfig.includes(qaBlock));
  fs.writeFileSync(configPath, savedConfig.replace(qaBlock, ''));
  const retirePlan = await planTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: parseTeamOptions([]),
  });
  assert.equal(retirePlan.ok, true, retirePlan.blockers.join('\n'));
  assert.equal(retirePlan.actions.find((entry) => entry.route === 'qa').action, 'retire');
  const retired = await applyTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: defaultProbeOptions(),
  });
  assert.equal(retired.exitCode, 0, retired.lines.join('\n'));
  assert.equal(docker.inspectContainer('factory-qa'), null);
  assert.equal(docker.inspectContainer('factory-docker_qa'), null);
  assert.equal(docker.inspectNetwork('factory-docker-net_qa'), null);
  assert.equal(fs.existsSync(path.join(root, 'members/qa/workspace/data.txt')), true);
  assert.equal(docker.inspectContainer('factory-dev').Id, devBefore.Id);
  assertPublishedOutputsConsistent(root);

  fs.writeFileSync(configPath, savedConfig);
  fs.writeFileSync(flowPath, savedFlow);
  const restoreOptions = { ...defaultProbeOptions(), ...parseTeamOptions(['--restore', 'qa']) };
  const restorePlan = await planTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: parseTeamOptions(['--restore', 'qa']),
  });
  assert.equal(restorePlan.ok, true, restorePlan.blockers.join('\n'));
  assert.equal(restorePlan.actions.find((entry) => entry.route === 'qa').action, 'restore');
  const restored = await applyTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: restoreOptions,
  });
  assert.equal(restored.exitCode, 0, restored.lines.join('\n'));
  assert.ok(docker.inspectContainer('factory-qa'));
  assert.ok(docker.inspectContainer('factory-docker_qa'));
  assert.equal(fs.readFileSync(path.join(root, 'members/qa/workspace/data.txt'), 'utf8'), 'keep qa data\n');
  assert.equal(docker.inspectContainer('factory-dev').Id, devBefore.Id);
  assertPublishedOutputsConsistent(root);
  const restoredNoop = await planTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: parseTeamOptions([]),
  });
  assert.equal(restoredNoop.ok, true, restoredNoop.blockers.join('\n'));
  assert.equal(restoredNoop.noChanges, true);
});

test('enabling isolated access on the same profile pins the rebuilt image, and disabling cleans engine resources', async (t) => {
  const fixture = createInstalledFixture(t);
  const { root, docker } = fixture;
  const devBefore = docker.inspectContainer('factory-dev');
  const oldDefaultImage = devBefore.Image;
  // FakeDocker indexes images by tag only; keep the old image ID inspectable as a real daemon keeps it pinned.
  docker.imageIds[oldDefaultImage] = oldDefaultImage;
  let rebuilds = 0;
  const originalBuild = docker.buildImage.bind(docker);
  docker.buildImage = (tag, contextDir, buildOptions) => {
    const result = originalBuild(tag, contextDir, buildOptions);
    if (tag === 'team-member:local') {
      rebuilds += 1;
      docker.imageIds[tag] = `sha256:rebuilt-${rebuilds}`;
    }
    return result;
  };
  appendQaOption(root, '    docker_access: isolated\n');
  const enablePlan = await planTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: parseTeamOptions([]),
  });
  assert.equal(enablePlan.ok, true, enablePlan.blockers.join('\n'));
  assert.equal(enablePlan.actions.find((entry) => entry.route === 'dev').action, 'keep');
  assert.equal(enablePlan.actions.find((entry) => entry.route === 'qa').action, 'replace');
  assert.equal(enablePlan.images.get('default').imageId, oldDefaultImage);

  const enabled = await applyTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: defaultProbeOptions(),
  });
  assert.equal(enabled.exitCode, 0, enabled.lines.join('\n'));
  assert.equal(rebuilds, 1);
  const rebuiltImage = docker.imageIds['team-member:local'];
  assert.notEqual(rebuiltImage, oldDefaultImage);
  assert.equal(docker.inspectContainer('factory-dev').Id, devBefore.Id);
  assert.equal(docker.inspectContainer('factory-dev').Image, oldDefaultImage);
  assert.equal(docker.inspectContainer('factory-qa').Image, rebuiltImage);
  assert.equal(docker.inspectContainer('factory-docker_qa').State.Running, true);
  const afterEnable = assertPublishedOutputsConsistent(root);
  assert.equal(afterEnable.routes.qa.imageId, rebuiltImage);
  assert.equal(afterEnable.routes.dev.imageId, oldDefaultImage);
  assert.equal(afterEnable.profiles.default.imageId, oldDefaultImage, 'old profile pin must stay pinned');
  assert.equal(afterEnable.profiles['default:docker'].imageId, rebuiltImage);
  const enableNoop = await planTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: parseTeamOptions([]),
  });
  assert.equal(enableNoop.ok, true, enableNoop.blockers.join('\n'));
  assert.equal(enableNoop.noChanges, true);

  removeQaOptions(root, '    docker_access: isolated\n');
  const disablePlan = await planTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: parseTeamOptions([]),
  });
  assert.equal(disablePlan.ok, true, disablePlan.blockers.join('\n'));
  assert.equal(disablePlan.actions.find((entry) => entry.route === 'qa').action, 'replace');
  assert.equal(disablePlan.actions.find((entry) => entry.route === 'dev').action, 'keep');
  const disabled = await applyTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: defaultProbeOptions(),
  });
  assert.equal(disabled.exitCode, 0, disabled.lines.join('\n'));
  const qaAfter = docker.inspectContainer('factory-qa');
  assert.equal(qaAfter.Image, oldDefaultImage, 'disabled QA returns to the pinned default image');
  assert.equal(qaAfter.Mounts.some((mount) => mount.Destination === '/run/factory-docker'), false);
  assert.equal(docker.inspectContainer('factory-docker_qa'), null);
  assert.equal(docker.inspectNetwork('factory-docker-net_qa'), null);
  assert.equal(fs.existsSync(path.join(root, 'members/qa/docker-engine')), false);
  assert.equal(fs.existsSync(path.join(root, 'members/qa/docker-socket')), false);
  assert.equal(docker.inspectContainer('factory-dev').Id, devBefore.Id);
  assert.equal(docker.inspectContainer('factory-dev').Image, oldDefaultImage);
  assertPublishedOutputsConsistent(root);
  const disableNoop = await planTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: parseTeamOptions([]),
  });
  assert.equal(disableNoop.ok, true, disableNoop.blockers.join('\n'));
  assert.equal(disableNoop.noChanges, true);
});

test('changing a role source path replaces from applied mounts, rolls back actual files, and still blocks foreign drift', async (t) => {
  const fixture = createInstalledFixture(t);
  const { root, docker } = fixture;
  const devBefore = docker.inspectContainer('factory-dev');
  const qaBefore = docker.inspectContainer('factory-qa');
  const oldMap = fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8');
  const oldNginx = fs.readFileSync(path.join(root, 'nginx/conf.d/members.conf'), 'utf8');
  const oldManifest = fs.readFileSync(path.join(root, 'ui-data/manifest.json'), 'utf8');
  writeFile(root, 'roles/qa-new.md', '# QA New Path\n\nUpdated QA role.\n');
  const configPath = path.join(root, 'global_config.yaml');
  fs.writeFileSync(
    configPath,
    fs.readFileSync(configPath, 'utf8').replace('    instruction_file: roles/qa.md\n', '    instruction_file: roles/qa-new.md\n'),
  );
  const plan = await planTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: parseTeamOptions([]),
  });
  assert.equal(plan.ok, true, plan.blockers.join('\n'));
  assert.equal(plan.actions.find((entry) => entry.route === 'dev').action, 'keep');
  const qaAction = plan.actions.find((entry) => entry.route === 'qa');
  assert.equal(qaAction.action, 'replace');
  assert.match(qaAction.reason, /mount or role source path changed/);
  assert.equal(plan.actions.some((entry) => /mount \/var\/ok\.md differs/.test(entry.reason || '')), false);

  // Apply, then force a rollback on a second path change and verify files/mounts return byte-for-byte.
  const appliedNew = await applyTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: defaultProbeOptions(),
  });
  assert.equal(appliedNew.exitCode, 0, appliedNew.lines.join('\n'));
  const qaNewPath = docker.inspectContainer('factory-qa');
  assert.notEqual(qaNewPath.Id, qaBefore.Id);
  assert.ok(qaNewPath.Mounts.some((mount) => mount.Destination === '/var/ok.md' && mount.Source === path.join(root, 'roles/qa-new.md')));
  assert.equal(docker.inspectContainer('factory-dev').Id, devBefore.Id);
  const appliedAfterPath = assertPublishedOutputsConsistent(root);
  const mapAfterPath = fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8');
  const nginxAfterPath = fs.readFileSync(path.join(root, 'nginx/conf.d/members.conf'), 'utf8');
  const manifestAfterPath = fs.readFileSync(path.join(root, 'ui-data/manifest.json'), 'utf8');

  writeFile(root, 'roles/qa-v3.md', '# QA V3 Path\n\nAnother QA role.\n');
  fs.writeFileSync(configPath, fs.readFileSync(configPath, 'utf8').replace('roles/qa-new.md', 'roles/qa-v3.md'));
  const failed = await applyTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: defaultProbeOptions({ failUiProbe: true }),
  });
  assert.equal(failed.exitCode, 1, failed.lines.join('\n'));
  assert.equal(docker.inspectContainer('factory-qa').Id, qaNewPath.Id);
  assert.equal(docker.inspectContainer('factory-qa').State.Running, true);
  assert.equal(docker.inspectContainer('factory-dev').Id, devBefore.Id);
  assert.equal(fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8'), mapAfterPath);
  assert.equal(fs.readFileSync(path.join(root, 'nginx/conf.d/members.conf'), 'utf8'), nginxAfterPath);
  assert.equal(fs.readFileSync(path.join(root, 'ui-data/manifest.json'), 'utf8'), manifestAfterPath);
  assert.equal(loadAppliedState(root).generation, appliedAfterPath.generation);
  assert.equal(fs.existsSync(path.join(root, `workflows/generation-${appliedAfterPath.generation + 1}.yaml`)), false);
  assert.equal(loadPendingState(root), null);
  // Reverting the desired path means the rolled-back state is a clean no-op.
  fs.writeFileSync(configPath, fs.readFileSync(configPath, 'utf8').replace('roles/qa-v3.md', 'roles/qa-new.md'));
  const rollbackNoop = await planTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: parseTeamOptions([]),
  });
  assert.equal(rollbackNoop.ok, true, rollbackNoop.blockers.join('\n'));
  assert.equal(rollbackNoop.noChanges, true);

  // Genuine foreign mount drift remains blocked instead of being treated as a desired difference.
  const qaInfo = docker.inspectContainer('factory-qa');
  qaInfo.Mounts.push({ Source: root, Destination: '/foreign-mount', RW: false });
  const foreignPlan = await planTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: parseTeamOptions([]),
  });
  assert.equal(foreignPlan.ok, false);
  assert.match(foreignPlan.blockers.join('\n'), /mount .* differs from last applied state|unexpected mount \/foreign-mount/);
});

test('role-only apply publishes matching generation files and hashes, detects corrupt outputs before no-op, and keeps nginx unchanged', async (t) => {
  const fixture = createInstalledFixture(t);
  const { root, docker } = fixture;
  const nginxBefore = fs.readFileSync(path.join(root, 'nginx/conf.d/members.conf'), 'utf8');
  const reloadsBefore = docker.reloads.length;
  fs.appendFileSync(path.join(root, 'roles/qa.md'), '\nRole text only update.\n');
  const result = await applyTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: defaultProbeOptions(),
  });
  assert.equal(result.exitCode, 0, result.lines.join('\n'));
  const applied = assertPublishedOutputsConsistent(root);
  assert.equal(applied.generation, 2);
  assert.equal(applied.outputs.workflowFile, 'workflows/generation-2.yaml');
  const map = YAML.parse(fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8'));
  assert.equal(map.generation, 2);
  assert.equal(map.workflow_file, 'workflows/generation-2.yaml');
  assert.equal(fs.readFileSync(path.join(root, 'nginx/conf.d/members.conf'), 'utf8'), nginxBefore);
  assert.equal(docker.reloads.length, reloadsBefore, 'role-only update must not reload nginx');
  assert.equal(JSON.stringify(result.lines).includes('Gateway: reloaded'), false);

  const repeatPlan = await planTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: parseTeamOptions([]),
  });
  assert.equal(repeatPlan.ok, true, repeatPlan.blockers.join('\n'));
  assert.equal(repeatPlan.noChanges, true);
  const mapBeforeRepeat = fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8');
  const workflowBeforeRepeat = fs.readFileSync(path.join(root, 'workflows/generation-2.yaml'), 'utf8');
  const repeatApply = await applyTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: defaultProbeOptions(),
  });
  assert.equal(repeatApply.exitCode, 0, repeatApply.lines.join('\n'));
  assert.equal(repeatApply.noChanges, true);
  assert.equal(fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8'), mapBeforeRepeat);
  assert.equal(fs.readFileSync(path.join(root, 'workflows/generation-2.yaml'), 'utf8'), workflowBeforeRepeat);

  // Replaced empty roster is detected before no-op and repaired without touching containers.
  const containersBeforeRepair = docker.captureState();
  fs.writeFileSync(path.join(root, 'members-map.yaml'), 'members: []\n');
  const corruptMapPlan = await planTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: parseTeamOptions([]),
  });
  assert.equal(corruptMapPlan.ok, true, corruptMapPlan.blockers.join('\n'));
  assert.equal(corruptMapPlan.noChanges, false);
  assert.equal(corruptMapPlan.shared.manager?.action, 'refresh');
  assert.deepEqual(corruptMapPlan.actions.map((entry) => entry.action), ['keep', 'keep']);
  const mapRepair = await applyTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: defaultProbeOptions(),
  });
  assert.equal(mapRepair.exitCode, 0, mapRepair.lines.join('\n'));
  const afterMapRepair = assertPublishedOutputsConsistent(root);
  assert.equal(afterMapRepair.generation, 3);
  assert.deepEqual(docker.captureState().ids, containersBeforeRepair.ids);
  assert.equal(docker.reloads.length, reloadsBefore);

  // Missing referenced workflow file is detected and repaired.
  fs.rmSync(path.join(root, 'workflows/generation-3.yaml'));
  const missingWorkflowPlan = await planTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: parseTeamOptions([]),
  });
  assert.equal(missingWorkflowPlan.ok, true, missingWorkflowPlan.blockers.join('\n'));
  assert.equal(missingWorkflowPlan.noChanges, false);
  assert.equal(missingWorkflowPlan.shared.manager?.action, 'refresh');
  assert.match(missingWorkflowPlan.shared.manager.reason, /published workflow file is missing/);
  const workflowRepair = await applyTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: defaultProbeOptions(),
  });
  assert.equal(workflowRepair.exitCode, 0, workflowRepair.lines.join('\n'));
  const afterWorkflowRepair = assertPublishedOutputsConsistent(root);
  assert.equal(afterWorkflowRepair.generation, 4);

  // Corrupt nginx config is detected and repaired with a gateway reload.
  fs.appendFileSync(path.join(root, 'nginx/conf.d/members.conf'), '\n# corruption\n');
  const corruptNginxPlan = await planTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: parseTeamOptions([]),
  });
  assert.equal(corruptNginxPlan.ok, true, corruptNginxPlan.blockers.join('\n'));
  assert.equal(corruptNginxPlan.noChanges, false);
  assert.equal(corruptNginxPlan.gatewayNeedsReload, true);
  assert.equal(corruptNginxPlan.shared.gateway?.action, 'reload');
  const nginxRepair = await applyTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: defaultProbeOptions(),
  });
  assert.equal(nginxRepair.exitCode, 0, nginxRepair.lines.join('\n'));
  assert.equal(fs.readFileSync(path.join(root, 'nginx/conf.d/members.conf'), 'utf8'), nginxBefore);
  assert.equal(assertPublishedOutputsConsistent(root).generation, 5);

  // Corrupt UI generation content is detected and repaired.
  const appliedBeforeUi = loadAppliedState(root);
  const uiFile = path.join(root, 'ui-data/generations', appliedBeforeUi.outputs.uiGeneration, 'agents/qa.md');
  fs.appendFileSync(uiFile, '\nUI corruption\n');
  const corruptUiPlan = await planTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: parseTeamOptions([]),
  });
  assert.equal(corruptUiPlan.ok, true, corruptUiPlan.blockers.join('\n'));
  assert.equal(corruptUiPlan.noChanges, false);
  assert.equal(corruptUiPlan.dashboardNeedsRefresh, true);
  assert.equal(corruptUiPlan.shared.dashboard?.action, 'refresh');
  const uiRepair = await applyTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: defaultProbeOptions(),
  });
  assert.equal(uiRepair.exitCode, 0, uiRepair.lines.join('\n'));
  assert.equal(assertPublishedOutputsConsistent(root).generation, 6);
  const finalNoop = await planTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: parseTeamOptions([]),
  });
  assert.equal(finalNoop.ok, true, finalNoop.blockers.join('\n'));
  assert.equal(finalNoop.noChanges, true);
});


test('pre-commit output reverify detects file mutation and rolls back generation, workflow and member state', async (t) => {
  const fixture = createInstalledFixture(t);
  const { root, docker } = fixture;
  const oldMap = fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8');
  const oldNginx = fs.readFileSync(path.join(root, 'nginx/conf.d/members.conf'), 'utf8');
  const oldManifest = fs.readFileSync(path.join(root, 'ui-data/manifest.json'), 'utf8');
  const oldRole = fs.readFileSync(path.join(root, 'roles/qa.md'), 'utf8');
  const qaBefore = docker.inspectContainer('factory-qa');
  fs.appendFileSync(path.join(root, 'roles/qa.md'), '\nReverify role change.\n');
  let mutated = false;
  const failed = await applyTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: {
      ...defaultProbeOptions(),
      hooks: {
        beforeCommit: async () => {
          fs.writeFileSync(path.join(root, 'members-map.yaml'), 'members: []\n');
          mutated = true;
        },
      },
    },
  });
  assert.equal(mutated, true);
  assert.equal(failed.exitCode, 1, failed.lines.join('\n'));
  assert.match(failed.lines.join('\n'), /Published members-map\.yaml does not match generation 2/);
  assert.equal(docker.inspectContainer('factory-qa').Id, qaBefore.Id);
  assert.equal(docker.inspectContainer('factory-qa').State.Running, true);
  assert.equal(fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8'), oldMap);
  assert.equal(fs.readFileSync(path.join(root, 'nginx/conf.d/members.conf'), 'utf8'), oldNginx);
  assert.equal(fs.readFileSync(path.join(root, 'ui-data/manifest.json'), 'utf8'), oldManifest);
  assert.equal(fs.existsSync(path.join(root, 'workflows/generation-2.yaml')), false);
  assert.equal(loadAppliedState(root).generation, 1);
  assert.equal(loadPendingState(root), null);
  assertPublishedOutputsConsistent(root);
  fs.writeFileSync(path.join(root, 'roles/qa.md'), oldRole);
  const after = await planTeam({
    repoRoot: root,
    docker,
    memberClient: makeClient(fixture),
    options: parseTeamOptions([]),
  });
  assert.equal(after.ok, true, after.blockers.join('\n'));
  assert.equal(after.noChanges, true);
});
