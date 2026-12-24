import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { applyTeam, recoverTeam, resolveApplyTimeouts } from './apply.mjs';
import { formatPlan, parseTeamOptions, planTeam } from './plan.mjs';
import {
  createInstalledFixture,
  createMemberClientStub,
  defaultProbeOptions,
  updateMemberRole,
  writeFile,
} from './phase16-fixtures.mjs';
import { loadAppliedState, loadPendingState } from './state.mjs';

function readRole(fixture, route) {
  const container = fixture.docker.inspectContainer(`factory-${route}`);
  return container.memberData.docContent;
}

test('role-only change updates live instructions without replacing the member or reloading gateway', async (t) => {
  const fixture = createInstalledFixture(t);
  const qaBefore = fixture.docker.inspectContainer('factory-qa');
  const devBefore = fixture.docker.inspectContainer('factory-dev');
  const oldRole = readRole(fixture, 'qa');
  updateMemberRole(fixture.root, 'roles/qa.md', '# QA\n\nAutomate regression tests with evidence.\n');
  const plan = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: parseTeamOptions([]),
  });
  assert.equal(plan.ok, true, formatPlan(plan));
  const qaAction = plan.actions.find((entry) => entry.route === 'qa');
  assert.equal(qaAction.action, 'update-role');
  assert.equal(plan.actions.find((entry) => entry.route === 'dev').action, 'keep');
  assert.equal(plan.shared.gateway, undefined, 'text-only updates must not reload gateway');

  const result = await applyTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: defaultProbeOptions(),
  });
  assert.equal(result.exitCode, 0, result.lines.join('\n'));
  assert.equal(fixture.docker.inspectContainer('factory-qa').Id, qaBefore.Id);
  assert.equal(fixture.docker.inspectContainer('factory-dev').Id, devBefore.Id);
  assert.equal(fixture.docker.reloads.length, 0);
  const qaAfter = readRole(fixture, 'qa');
  assert.notEqual(qaAfter, oldRole);
  assert.match(qaAfter, /Automate regression tests/);
  assert.equal(fixture.docker.inspectContainer('factory-qa').memberData.state, 'ready');
  const applied = loadAppliedState(fixture.root);
  assert.equal(applied.generation, 2);
  assert.equal(applied.routes.qa.liveRoleDigest, applied.routes.qa.hostRoleDigest);

  const noop = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: parseTeamOptions([]),
  });
  assert.equal(noop.noChanges, true, formatPlan(noop));
});

test('combined role and Playwright change replaces only QA and preserves data', async (t) => {
  const fixture = createInstalledFixture(t);
  const qaBefore = fixture.docker.inspectContainer('factory-qa');
  const devBefore = fixture.docker.inspectContainer('factory-dev');
  writeFile(fixture.root, 'members/qa/workspace/history.txt', 'keep workspace\n');
  updateMemberRole(fixture.root, 'roles/qa.md', '# QA Automation\n\nUse Playwright and record evidence.\n');
  const configPath = path.join(fixture.root, 'global_config.yaml');
  fs.writeFileSync(
    configPath,
    fs.readFileSync(configPath, 'utf8').replace(
      /(  qa:\n    model: claude-sonnet-4-6\n    instruction_file: roles\/qa\.md\n)/,
      '$1    playwright: true\n',
    ),
  );
  const plan = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: parseTeamOptions([]),
  });
  assert.equal(plan.ok, true, formatPlan(plan));
  const qaAction = plan.actions.find((entry) => entry.route === 'qa');
  assert.equal(qaAction.action, 'replace');
  assert.match(qaAction.reason, /Playwright/);
  assert.match(qaAction.reason, /role:/);
  assert.equal(plan.actions.find((entry) => entry.route === 'dev').action, 'keep');
  assert.match(plan.shared.gateway.reason, /replace upstream \/v1\/qa\//);
  assert.equal(plan.shared.manager.action, 'refresh');

  const result = await applyTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: defaultProbeOptions(),
  });
  assert.equal(result.exitCode, 0, result.lines.join('\n'));
  const qaAfter = fixture.docker.inspectContainer('factory-qa');
  assert.notEqual(qaAfter.Id, qaBefore.Id);
  assert.equal(qaAfter.memberData.state, 'ready');
  assert.equal(qaAfter.memberData.member.playwright, true);
  assert.match(readRole(fixture, 'qa'), /Use Playwright/);
  assert.equal(fixture.docker.inspectContainer('factory-dev').Id, devBefore.Id);
  assert.equal(fs.readFileSync(path.join(fixture.root, 'members/qa/workspace/history.txt'), 'utf8'), 'keep workspace\n');
  // Old container was cleaned up; no duplicate worker remains.
  assert.equal([...fixture.docker.containers.values()].filter((entry) => entry.Config.Labels['factory.role'] === 'member' && entry.Config.Labels['factory.route'] === 'qa').length, 1);
  assert.equal(fixture.docker.reloads.length >= 2, true, 'maintenance and final gateway reload expected');
  // Follow-up plan must be a no-op.
  const noop = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: parseTeamOptions([]),
  });
  assert.equal(noop.noChanges, true, formatPlan(noop));
});

test('retiring a route blocks on workflow reference, drains busy work, retains data, and restores explicitly', async (t) => {
  const fixture = createInstalledFixture(t, {
    roleFiles: { 'roles/architect.md': '# Architect\n\nOwn the architecture.\n' },
    membersYaml: `  dev:
    model: claude-sonnet-4-6
    instruction_file: roles/dev.md
  qa:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
  architect:
    model: claude-sonnet-4-6
    instruction_file: roles/architect.md
`,
    flowYaml: `name: test-flow\ndescription: Test flow\nstages:\n  - id: build\n    name: Build\n    owner: member\n    member: dev\n    gate: auto\n    next: design\n    on_failure: stop\n  - id: design\n    name: Design\n    owner: member\n    member: architect\n    gate: auto\n    next: verify\n    on_failure: stop\n  - id: verify\n    name: Verify\n    owner: member\n    member: qa\n    gate: auto\n    next: done\n    on_failure: stop\n`,
  });
  writeFile(fixture.root, 'members/architect/workspace/design.md', 'retained design\n');
  // Remove architect from config but leave the flow reference: plan must block.
  const configPath = path.join(fixture.root, 'global_config.yaml');
  const originalConfig = fs.readFileSync(configPath, 'utf8');
  fs.writeFileSync(
    configPath,
    originalConfig.replace(/  architect:\n    model: claude-sonnet-4-6\n    instruction_file: roles\/architect\.md\n/, ''),
  );
  const blocked = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: parseTeamOptions([]),
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.exitCode, 2);
  assert.match(blocked.blockers.join('\n'), /stage "design".*architect/);
  const architectId = fixture.docker.inspectContainer('factory-architect').Id;
  const blockedApply = await applyTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: defaultProbeOptions(),
  });
  assert.equal(blockedApply.exitCode, 2);
  assert.equal(fixture.docker.inspectContainer('factory-architect').Id, architectId);
  assert.equal(loadAppliedState(fixture.root).generation, 1);

  // Fix the workflow reference and retire while work is finishing.
  fs.writeFileSync(
    path.join(fixture.root, 'flow.yaml'),
    `name: test-flow\ndescription: Test flow\nstages:\n  - id: build\n    name: Build\n    owner: member\n    member: dev\n    gate: auto\n    next: verify\n    on_failure: stop\n  - id: verify\n    name: Verify\n    owner: member\n    member: qa\n    gate: auto\n    next: done\n    on_failure: stop\n`,
  );
  const architectData = fixture.docker.inspectContainer('factory-architect').memberData;
  architectData.running = 1;
  architectData.queued = 1;
  architectData.currentTaskId = 'tsk_architect_busy';
  const timer = setTimeout(() => {
    architectData.running = 0;
    architectData.queued = 0;
    architectData.currentTaskId = null;
  }, 80);
  t.after(() => clearTimeout(timer));

  const plan = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: parseTeamOptions([]),
  });
  assert.equal(plan.ok, true, formatPlan(plan));
  const retireAction = plan.actions.find((entry) => entry.route === 'architect');
  assert.equal(retireAction.action, 'retire');
  assert.match(retireAction.reason, /retain members\/architect/);

  const result = await applyTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: { ...defaultProbeOptions(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) },
  });
  assert.equal(result.exitCode, 0, result.lines.join('\n'));
  assert.equal(fixture.docker.inspectContainer('factory-architect'), null);
  assert.equal(architectData.state, 'retired');
  assert.equal(architectData.queued, 0);
  assert.equal(architectData.running, 0);
  assert.equal(fs.readFileSync(path.join(fixture.root, 'members/architect/workspace/design.md'), 'utf8'), 'retained design\n');
  assert.ok(fs.existsSync(path.join(fixture.root, 'members/architect/data')));
  const applied = loadAppliedState(fixture.root);
  assert.equal(applied.routes.architect, undefined);
  assert.ok(applied.retired.architect);
  assert.ok(applied.retired.architect.liveRoleDigest);
  assert.doesNotMatch(fs.readFileSync(path.join(fixture.root, 'members-map.yaml'), 'utf8'), /architect:/);
  const manifest = JSON.parse(fs.readFileSync(path.join(fixture.root, 'ui-data', 'manifest.json'), 'utf8'));
  const config = JSON.parse(fs.readFileSync(path.join(fixture.root, 'ui-data', manifest.directory, 'config.json'), 'utf8'));
  assert.deepEqual(config.members.map((member) => member.route).sort(), ['dev', 'qa']);

  // Plan without --restore blocks reuse of retained identity.
  fs.writeFileSync(configPath, originalConfig);
  const restoreBlocked = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: parseTeamOptions([]),
  });
  assert.equal(restoreBlocked.ok, false);
  assert.match(restoreBlocked.blockers.join('\n'), /--restore architect/);

  const restorePlan = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: parseTeamOptions(['--restore', 'architect']),
  });
  assert.equal(restorePlan.ok, true, formatPlan(restorePlan));
  assert.equal(restorePlan.actions.find((entry) => entry.route === 'architect').action, 'restore');
  assert.equal(restorePlan.actions.find((entry) => entry.route === 'architect').liveVerificationPending, true);
  const restored = await applyTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: { ...defaultProbeOptions(), ...parseTeamOptions(['--restore', 'architect']) },
  });
  assert.equal(restored.exitCode, 0, restored.lines.join('\n'));
  const architectAfter = fixture.docker.inspectContainer('factory-architect');
  assert.ok(architectAfter);
  assert.equal(architectAfter.memberData.state, 'ready');
  assert.equal(fs.readFileSync(path.join(fixture.root, 'members/architect/workspace/design.md'), 'utf8'), 'retained design\n');
  const after = loadAppliedState(fixture.root);
  assert.ok(after.routes.architect);
  assert.equal(after.retired.architect, undefined);
});

test('failed replacement rolls back containers, role documents, gateway, manager and dashboard', async (t) => {
  const fixture = createInstalledFixture(t);
  const qaBefore = fixture.docker.inspectContainer('factory-qa');
  const oldRole = readRole(fixture, 'qa');
  const oldMap = fs.readFileSync(path.join(fixture.root, 'members-map.yaml'), 'utf8');
  const oldNginx = fs.readFileSync(path.join(fixture.root, 'nginx/conf.d/members.conf'), 'utf8');
  const oldManifest = fs.readFileSync(path.join(fixture.root, 'ui-data/manifest.json'), 'utf8');
  updateMemberRole(fixture.root, 'roles/qa.md', '# QA New\n\nNew replacement role.\n');
  const configPath = path.join(fixture.root, 'global_config.yaml');
  fs.writeFileSync(
    configPath,
    fs.readFileSync(configPath, 'utf8').replace(
      /(  qa:\n    model: claude-sonnet-4-6\n    instruction_file: roles\/qa\.md\n)/,
      '$1    playwright: true\n',
    ),
  );
  const result = await applyTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: defaultProbeOptions({ failUiProbe: true }),
  });
  assert.equal(result.exitCode, 1, result.lines.join('\n'));
  assert.equal(fixture.docker.inspectContainer('factory-qa').Id, qaBefore.Id);
  assert.equal(fixture.docker.inspectContainer('factory-qa').State.Running, true);
  assert.equal(fixture.docker.inspectContainer('factory-qa').memberData.state, 'ready');
  assert.equal(readRole(fixture, 'qa'), oldRole);
  assert.equal(fs.readFileSync(path.join(fixture.root, 'members-map.yaml'), 'utf8'), oldMap);
  assert.equal(fs.readFileSync(path.join(fixture.root, 'nginx/conf.d/members.conf'), 'utf8'), oldNginx);
  assert.equal(fs.readFileSync(path.join(fixture.root, 'ui-data/manifest.json'), 'utf8'), oldManifest);
  assert.equal(loadAppliedState(fixture.root).generation, 1);
  assert.equal(loadPendingState(fixture.root), null);
  assert.equal([...fixture.docker.containers.values()].filter((entry) => entry.Config.Labels['factory.role'] === 'member' && entry.Config.Labels['factory.route'] === 'qa').length, 1);
});

test('drain timeout resumes held routes and preserves staged additions on retry', async (t) => {
  const fixture = createInstalledFixture(t);
  writeFile(fixture.root, 'roles/architect.md', '# Architect\n\nDesign.\n');
  fs.appendFileSync(
    path.join(fixture.root, 'global_config.yaml'),
    `  architect:\n    model: claude-sonnet-4-6\n    instruction_file: roles/architect.md\n`,
  );
  // Make QA busy forever so drain times out after the staged architect is created.
  const qaData = fixture.docker.inspectContainer('factory-qa').memberData;
  qaData.queued = 1;
  const options = {
    ...defaultProbeOptions(),
    ...parseTeamOptions(['--drain-timeout', '1']),
  };
  // Change QA role too so it is in the drain set.
  updateMemberRole(fixture.root, 'roles/qa.md', '# QA\n\nChanged role.\n');
  const result = await applyTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options,
  });
  assert.equal(result.exitCode, 1, result.lines.join('\n'));
  assert.match(result.lines.join('\n'), /Drain timeout after 1s: blocking route qa, task none, queued 1/);
  assert.equal(fixture.docker.inspectContainer('factory-architect'), null);
  assert.ok(fs.existsSync(path.join(fixture.root, 'members/architect/data/.factory-staged-route')));
  assert.equal(qaData.state, 'ready');
  assert.equal(qaData.queued, 1, 'drain timeout must never cancel tasks');
  assert.equal(loadPendingState(fixture.root), null);

  // Retry the same addition after the queued task finishes: no manual directory removal needed.
  qaData.queued = 0;
  const retry = await applyTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: { ...defaultProbeOptions(), ...parseTeamOptions(['--drain-timeout', '1']) },
  });
  assert.equal(retry.exitCode, 0, retry.lines.join('\n'));
  assert.ok(fixture.docker.inspectContainer('factory-architect'));
  assert.equal(fs.existsSync(path.join(fixture.root, 'members/architect/data/.factory-staged-route')), false);
});

test('interrupted apply recovers to previous roster and repeat recovery is a no-op', async (t) => {
  const fixture = createInstalledFixture(t);
  const qaBefore = fixture.docker.inspectContainer('factory-qa');
  const oldRole = readRole(fixture, 'qa');
  updateMemberRole(fixture.root, 'roles/qa.md', '# QA New\n\nChanged role.\n');
  const configPath = path.join(fixture.root, 'global_config.yaml');
  fs.writeFileSync(
    configPath,
    fs.readFileSync(configPath, 'utf8').replace(
      /(  qa:\n    model: claude-sonnet-4-6\n    instruction_file: roles\/qa\.md\n)/,
      '$1    playwright: true\n',
    ),
  );
  const result = await applyTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: {
      ...defaultProbeOptions(),
      hooks: {
        beforeCommit: async () => {
          const error = new Error('simulated crash');
          error.simulateCrash = true;
          throw error;
        },
      },
    },
  });
  assert.equal(result.exitCode, 3, result.lines.join('\n'));
  assert.ok(loadPendingState(fixture.root), 'journal must remain after interruption');
  assert.equal(loadAppliedState(fixture.root).generation, 1);

  const recovered = await recoverTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: defaultProbeOptions(),
  });
  assert.equal(recovered.exitCode, 0, recovered.lines.join('\n'));
  assert.equal(loadPendingState(fixture.root), null);
  assert.equal(fixture.docker.inspectContainer('factory-qa').Id, qaBefore.Id);
  assert.equal(fixture.docker.inspectContainer('factory-qa').memberData.state, 'ready');
  assert.equal(readRole(fixture, 'qa'), oldRole);
  assert.equal(loadAppliedState(fixture.root).generation, 1);

  const second = await recoverTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: defaultProbeOptions(),
  });
  assert.equal(second.exitCode, 0, second.lines.join('\n'));
  assert.equal(second.noop, true);
});

test('post-commit cleanup failure keeps committed generation and recovery finishes cleanup idempotently', async (t) => {
  const fixture = createInstalledFixture(t);
  updateMemberRole(fixture.root, 'roles/qa.md', '# QA New\n\nCommitted replacement role.\n');
  const configPath = path.join(fixture.root, 'global_config.yaml');
  fs.writeFileSync(
    configPath,
    fs.readFileSync(configPath, 'utf8').replace(
      /(  qa:\n    model: claude-sonnet-4-6\n    instruction_file: roles\/qa\.md\n)/,
      '$1    playwright: true\n',
    ),
  );
  const originalRemove = fixture.docker.removeContainer.bind(fixture.docker);
  let injected = false;
  fixture.docker.removeContainer = (...args) => {
    const info = fixture.docker.inspectContainer(args[0]);
    if (!injected && info && String(info.Name).includes('--rollback-')) {
      injected = true;
      throw new Error('simulated cleanup failure');
    }
    return originalRemove(...args);
  };
  const result = await applyTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: defaultProbeOptions(),
  });
  assert.equal(result.exitCode, 3, result.lines.join('\n'));
  assert.ok(loadPendingState(fixture.root));
  const committedApplied = loadAppliedState(fixture.root);
  assert.equal(committedApplied.generation, 2, 'generation must remain committed');
  const newQa = fixture.docker.inspectContainer('factory-qa');
  assert.equal(newQa.memberData.state, 'ready');
  assert.match(readRole(fixture, 'qa'), /Committed replacement role/);
  assert.ok([...fixture.docker.containers.values()].some((entry) => String(entry.Name).includes('--rollback-')));

  const recovered = await recoverTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: defaultProbeOptions(),
  });
  assert.equal(recovered.exitCode, 0, recovered.lines.join('\n'));
  assert.equal(loadPendingState(fixture.root), null);
  assert.equal(fixture.docker.inspectContainer('factory-qa').Id, newQa.Id, 'recovery after commit must not revert the new member');
  assert.equal([...fixture.docker.containers.values()].some((entry) => String(entry.Name).includes('--rollback-')), false);
  const second = await recoverTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: defaultProbeOptions(),
  });
  assert.equal(second.exitCode, 0);
  assert.equal(second.noop, true);
});

test('live role override is preserved, conflicts require explicit role-source, and unrelated options are rejected', async (t) => {
  const fixture = createInstalledFixture(t);
  const qaData = fixture.docker.inspectContainer('factory-qa').memberData;
  const originalContent = qaData.docContent;
  const override = originalContent.replace('Test things.', 'Test things differently via API.');
  qaData.docContent = override;
  qaData.docRevision = (await import('node:crypto')).createHash('sha256').update(override).digest('hex');

  const preservePlan = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: parseTeamOptions([]),
  });
  assert.equal(preservePlan.ok, true, formatPlan(preservePlan));
  const preserveAction = preservePlan.actions.find((entry) => entry.route === 'qa');
  assert.equal(preserveAction.action, 'keep');
  assert.match(preserveAction.reason, /preserve live role override/);
  const preserveApply = await applyTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: defaultProbeOptions(),
  });
  assert.equal(preserveApply.exitCode, 0, preserveApply.lines.join('\n'));
  assert.equal(qaData.docContent, override, 'live override must not be overwritten');
  assert.equal(fixture.docker.reloads.length, 0);

  // Now change the host role while a distinct live override exists: conflict.
  updateMemberRole(fixture.root, 'roles/qa.md', '# QA Host Change\n\nChanged host file.\n');
  const conflictPlan = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: parseTeamOptions([]),
  });
  assert.equal(conflictPlan.ok, false);
  assert.match(conflictPlan.blockers.join('\n'), /--role-source qa=file or --role-source qa=live/);

  const filePlan = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: parseTeamOptions(['--role-source', 'qa=file']),
  });
  assert.equal(filePlan.ok, true, formatPlan(filePlan));
  assert.equal(filePlan.actions.find((entry) => entry.route === 'qa').action, 'update-role');
  const fileApply = await applyTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: { ...defaultProbeOptions(), ...parseTeamOptions(['--role-source', 'qa=file']) },
  });
  assert.equal(fileApply.exitCode, 0, fileApply.lines.join('\n'));
  assert.match(qaData.docContent, /Changed host file/);
  const fileFollowUp = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: parseTeamOptions([]),
  });
  assert.equal(fileFollowUp.noChanges, true, formatPlan(fileFollowUp));

  // Accept live override path records the current host digest so the next plan is stable.
  const override2 = qaData.docContent.replace('Changed host file.', 'Live override kept after host change.');
  qaData.docContent = override2;
  qaData.docRevision = (await import('node:crypto')).createHash('sha256').update(override2).digest('hex');
  updateMemberRole(fixture.root, 'roles/qa.md', '# QA Host Change 2\n\nAnother host edit.\n');
  const liveApply = await applyTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: { ...defaultProbeOptions(), ...parseTeamOptions(['--role-source', 'qa=live']) },
  });
  assert.equal(liveApply.exitCode, 0, liveApply.lines.join('\n'));
  assert.equal(qaData.docContent, override2);
  const applied = loadAppliedState(fixture.root);
  assert.equal(applied.routes.qa.hostRoleDigest, (await import('./role.mjs')).canonicalRoleDigest(fs.readFileSync(path.join(fixture.root, 'roles/qa.md'), 'utf8')).digest);
  assert.equal(applied.routes.qa.liveRoleDigest, (await import('./role.mjs')).canonicalRoleDigest(override2).digest);
  const stable = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: parseTeamOptions([]),
  });
  assert.equal(stable.noChanges, true, formatPlan(stable));

  const unrelated = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: parseTeamOptions(['--role-source', 'dev=file']),
  });
  assert.equal(unrelated.ok, false);
  assert.match(unrelated.blockers.join('\n'), /no role conflict or override/);
  const badOption = parseTeamOptions(['--role-source', 'qa=bogus']);
  assert.ok(badOption.errors.length > 0);
  const badRestore = parseTeamOptions(['--restore', 'qa']);
  const restorePlan = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: badRestore,
  });
  assert.equal(restorePlan.ok, false);
  assert.match(restorePlan.blockers.join('\n'), /not a retired member/);
});

test('observed role change between preview and apply stops before changing Docker', async (t) => {
  const fixture = createInstalledFixture(t);
  const qaData = fixture.docker.inspectContainer('factory-qa').memberData;
  const containerBefore = fixture.docker.inspectContainer('factory-qa').Id;
  updateMemberRole(fixture.root, 'roles/qa.md', '# QA\n\nChanged role.\n');
  const plan = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: parseTeamOptions([]),
  });
  assert.equal(plan.ok, true, formatPlan(plan));
  const competing = qaData.docContent.replace('Test things.', 'Competing API edit.');
  qaData.docContent = competing;
  qaData.docRevision = (await import('node:crypto')).createHash('sha256').update(competing).digest('hex');
  const result = await applyTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: defaultProbeOptions(),
  });
  assert.notEqual(result.exitCode, 0);
  assert.equal(fixture.docker.inspectContainer('factory-qa').Id, containerBefore);
  assert.equal(qaData.docContent, competing, 'must not overwrite observed concurrent edit');
  assert.equal(loadAppliedState(fixture.root).generation, 1);
});

test('engine-only limit change replaces only the Docker companion and keeps the member container', async (t) => {
  const fixture = createInstalledFixture(t, {
    membersYaml: `  dev:
    model: claude-sonnet-4-6
    instruction_file: roles/dev.md
  qa:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    docker_access: isolated
    docker_resources:
      cpus: 2
      memory: 2g
`,
  });
  const qaBefore = fixture.docker.inspectContainer('factory-qa');
  const devBefore = fixture.docker.inspectContainer('factory-dev');
  const companionBefore = fixture.docker.inspectContainer('factory-docker_qa');
  const configPath = path.join(fixture.root, 'global_config.yaml');
  fs.writeFileSync(configPath, fs.readFileSync(configPath, 'utf8').replace('      cpus: 2\n', '      cpus: 3\n'));
  const inputs = fixture.readInputs();
  const plan = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, inputs),
    options: parseTeamOptions([]),
  });
  assert.equal(plan.ok, true, formatPlan(plan));
  const action = plan.actions.find((entry) => entry.route === 'qa');
  assert.equal(action.action, 'replace-engine');
  assert.match(action.reason, /Docker engine limits changed/);
  assert.equal(plan.actions.find((entry) => entry.route === 'dev').action, 'keep');
  assert.match(plan.shared.gateway.reason, /maintenance \/v1\/qa\//);

  const result = await applyTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, inputs),
    options: defaultProbeOptions(),
  });
  assert.equal(result.exitCode, 0, result.lines.join('\n'));
  const qaAfter = fixture.docker.inspectContainer('factory-qa');
  assert.equal(qaAfter.Id, qaBefore.Id, 'member container must be preserved for an engine-only change');
  assert.equal(qaAfter.memberData.state, 'ready');
  const companionAfter = fixture.docker.inspectContainer('factory-docker_qa');
  assert.notEqual(companionAfter.Id, companionBefore.Id);
  assert.equal(companionAfter.rawOptions['--cpus'], '3');
  assert.equal(fixture.docker.inspectContainer('factory-dev').Id, devBefore.Id);
  assert.equal(
    [...fixture.docker.containers.values()].filter((entry) => entry.Config.Labels['factory.role'] === 'docker' && String(entry.Name).includes('rollback')).length,
    0,
  );
  const followUp = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: parseTeamOptions([]),
  });
  assert.equal(followUp.noChanges, true, formatPlan(followUp));
});


test('failed rollback gateway probe preserves journal and holds, and retry recovery completes', async (t) => {
  const fixture = createInstalledFixture(t);
  const qaBefore = fixture.docker.inspectContainer('factory-qa');
  const oldRole = readRole(fixture, 'qa');
  updateMemberRole(fixture.root, 'roles/qa.md', '# QA New\n\nRollback probe test.\n');
  const configPath = path.join(fixture.root, 'global_config.yaml');
  fs.writeFileSync(
    configPath,
    fs.readFileSync(configPath, 'utf8').replace(
      /(  qa:\n    model: claude-sonnet-4-6\n    instruction_file: roles\/qa\.md\n)/,
      '$1    playwright: true\n',
    ),
  );
  const interrupted = await applyTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: {
      ...defaultProbeOptions(),
      hooks: {
        beforeCommit: async () => {
          const error = new Error('simulated crash');
          error.simulateCrash = true;
          throw error;
        },
      },
    },
  });
  assert.equal(interrupted.exitCode, 3, interrupted.lines.join('\n'));
  assert.ok(loadPendingState(fixture.root));

  const failedProbeRecovery = await recoverTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: defaultProbeOptions({ failGatewayProbe: true }),
  });
  assert.equal(failedProbeRecovery.exitCode, 3, failedProbeRecovery.lines.join('\n'));
  assert.match(failedProbeRecovery.lines.join('\n'), /failed to restore gateway|Rollback incomplete/);
  const pendingAfterFailure = loadPendingState(fixture.root);
  assert.ok(pendingAfterFailure, 'journal must remain after failed rollback probe');
  assert.equal(loadAppliedState(fixture.root).generation, 1);
  // Old container is back under canonical name but remains held until revalidation/resume.
  assert.equal(fixture.docker.inspectContainer('factory-qa').Id, qaBefore.Id);
  assert.notEqual(fixture.docker.inspectContainer('factory-qa').memberData.state, 'ready');

  const retried = await recoverTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: defaultProbeOptions(),
  });
  assert.equal(retried.exitCode, 0, retried.lines.join('\n'));
  assert.equal(loadPendingState(fixture.root), null);
  assert.equal(fixture.docker.inspectContainer('factory-qa').memberData.state, 'ready');
  assert.equal(readRole(fixture, 'qa'), oldRole);
});

test('apply timeouts follow installer health timeout semantics and remain overridable', () => {
  const defaults = resolveApplyTimeouts({}, {});
  assert.equal(defaults.healthMs, 300000);
  assert.equal(defaults.controlMs, 60000);

  const configured = resolveApplyTimeouts({}, {
    FACTORY_INSTALL_DOCKER_HEALTH_TIMEOUT_MS: '240000',
    FACTORY_INSTALL_HTTP_HEALTH_TIMEOUT_MS: '45000',
  });
  assert.equal(configured.healthMs, 240000);
  assert.equal(configured.gatewayProbeMs, 45000);
  assert.equal(configured.uiProbeMs, 45000);
  assert.equal(configured.controlMs, 60000);

  for (const invalid of ['', '0', '-10', 'not-a-number', 'Infinity']) {
    const resolved = resolveApplyTimeouts({}, {
      FACTORY_INSTALL_DOCKER_HEALTH_TIMEOUT_MS: invalid,
      FACTORY_INSTALL_HTTP_HEALTH_TIMEOUT_MS: invalid,
    });
    assert.equal(resolved.healthMs, 300000, `invalid env ${invalid}`);
    assert.equal(resolved.gatewayProbeMs, 10000, `invalid env ${invalid}`);
  }
  assert.equal(resolveApplyTimeouts({}, { FACTORY_INSTALL_DOCKER_HEALTH_TIMEOUT_MS: '1234.9' }).healthMs, 1234);
  assert.equal(resolveApplyTimeouts({ healthMs: 777 }, { FACTORY_INSTALL_DOCKER_HEALTH_TIMEOUT_MS: '240000' }).healthMs, 777);
  assert.equal(resolveApplyTimeouts({ dockerHealth: 888 }, { FACTORY_INSTALL_DOCKER_HEALTH_TIMEOUT_MS: '240000' }).healthMs, 888);
});

test('workflow publishing uses immutable generation files with full raw flow and rollback keeps previous generation', async (t) => {
  const fixture = createInstalledFixture(t);
  const flowPath = path.join(fixture.root, 'flow.yaml');
  const rawFlow = `# CUSTOM_FULL_FLOW_MARKER\n${fs.readFileSync(flowPath, 'utf8')}\ncustom_metadata:\n  preserve: true\n`;
  fs.writeFileSync(flowPath, rawFlow);
  writeFile(fixture.root, 'roles/architect.md', '# Architect\n\nDesign.\n');
  fs.appendFileSync(path.join(fixture.root, 'global_config.yaml'), '  architect:\n    model: claude-sonnet-4-6\n    instruction_file: roles/architect.md\n');
  const oldMap = fs.readFileSync(path.join(fixture.root, 'members-map.yaml'), 'utf8');
  const result = await applyTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: defaultProbeOptions(),
  });
  assert.equal(result.exitCode, 0, result.lines.join('\n'));
  const generation2Path = path.join(fixture.root, 'workflows', 'generation-2.yaml');
  assert.equal(fs.readFileSync(generation2Path, 'utf8'), rawFlow);
  assert.equal(fs.existsSync(path.join(fixture.root, 'workflows', 'generation-1.yaml')), true);
  assert.match(fs.readFileSync(path.join(fixture.root, 'members-map.yaml'), 'utf8'), /workflow_file: workflows\/generation-2\.yaml/);
  assert.match(fs.readFileSync(path.join(fixture.root, 'members-map.yaml'), 'utf8'), /generation: 2/);

  // New generation file is never overwritten by a different flow for the same generation.
  const rollbackFixture = createInstalledFixture(t);
  updateMemberRole(rollbackFixture.root, 'roles/qa.md', '# QA\n\nRollback workflow.\n');
  fs.writeFileSync(path.join(rollbackFixture.root, 'flow.yaml'), `${fs.readFileSync(path.join(rollbackFixture.root, 'flow.yaml'), 'utf8')}# ROLLBACK_MARKER\n`);
  const failed = await applyTeam({
    repoRoot: rollbackFixture.root,
    docker: rollbackFixture.docker,
    memberClient: createMemberClientStub(rollbackFixture.docker, rollbackFixture.readInputs()),
    options: defaultProbeOptions({ failUiProbe: true }),
  });
  assert.equal(failed.exitCode, 1, failed.lines.join('\n'));
  assert.equal(fs.readFileSync(path.join(rollbackFixture.root, 'members-map.yaml'), 'utf8'), oldMap);
  assert.equal(fs.existsSync(path.join(rollbackFixture.root, 'workflows', 'generation-2.yaml')), false);
  assert.equal(fs.existsSync(path.join(rollbackFixture.root, 'workflows', 'generation-1.yaml')), true);
});

test('gateway reload waits for previous nginx workers before stopping old upstream', async (t) => {
  const fixture = createInstalledFixture(t);
  const qaBefore = fixture.docker.inspectContainer('factory-qa');
  updateMemberRole(fixture.root, 'roles/qa.md', '# QA New\n\nWorker wait replacement.\n');
  const configPath = path.join(fixture.root, 'global_config.yaml');
  fs.writeFileSync(configPath, fs.readFileSync(configPath, 'utf8').replace(/(  qa:\n    model: claude-sonnet-4-6\n    instruction_file: roles\/qa\.md\n)/, '$1    playwright: true\n'));
  let workerGoneAt = null;
  let reloadIssuedAt = null;
  let stopOldAt = null;
  const originalExec = fixture.docker.exec.bind(fixture.docker);
  const originalStop = fixture.docker.stopContainer.bind(fixture.docker);
  let workerPollsAfterReload = 0;
  fixture.docker.exec = (container, args) => {
    if (args[0] === 'sh' && typeof args[2] === 'string' && args[2].includes('nginx: worker process')) {
      if (reloadIssuedAt !== null) {
        workerPollsAfterReload += 1;
        if (workerPollsAfterReload >= 2 && workerGoneAt === null) workerGoneAt = Date.now();
        if (workerPollsAfterReload >= 2) return '';
      }
      return '4242\n';
    }
    if (args[0] === 'nginx' && args[1] === '-s' && args[2] === 'reload') {
      if (reloadIssuedAt === null) reloadIssuedAt = Date.now();
      return originalExec(container, args);
    }
    return originalExec(container, args);
  };
  fixture.docker.stopContainer = (nameOrId, timeout) => {
    const info = fixture.docker.inspectContainer(nameOrId);
    if (info && info.Id === qaBefore.Id && stopOldAt === null) stopOldAt = Date.now();
    return originalStop(nameOrId, timeout);
  };
  const result = await applyTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: defaultProbeOptions({ timeouts: { drainPollMs: 5 } }),
  });
  assert.equal(result.exitCode, 0, result.lines.join('\n'));
  assert.ok(reloadIssuedAt !== null && workerGoneAt !== null && stopOldAt !== null);
  assert.ok(workerGoneAt >= reloadIssuedAt, 'old nginx worker probe must occur after reload');
  assert.ok(stopOldAt >= workerGoneAt, 'old member must not be stopped until old nginx workers finish');
});

test('emergency-stop marker blocks ordinary recovery and installer-attributed recovery resumes a pending journal', async (t) => {
  const fixture = createInstalledFixture(t);
  const qaBefore = fixture.docker.inspectContainer('factory-qa');
  updateMemberRole(fixture.root, 'roles/qa.md', '# QA\n\nEmergency recovery test.\n');
  const interrupted = await applyTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: {
      ...defaultProbeOptions(),
      hooks: {
        beforeCommit: async () => {
          const error = new Error('simulated emergency interruption');
          error.simulateCrash = true;
          throw error;
        },
      },
    },
  });
  assert.equal(interrupted.exitCode, 3, interrupted.lines.join('\n'));
  const marker = path.join(fixture.root, 'runtime', 'emergency-stop.json');
  fs.writeFileSync(marker, JSON.stringify({ stoppedAt: new Date().toISOString(), installationId: fixture.installationId }));
  const blocked = await recoverTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: defaultProbeOptions(),
  });
  assert.equal(blocked.exitCode, 2, blocked.lines.join('\n'));
  assert.match(blocked.lines.join('\n'), /emergency-stopped.*install\.sh/);
  assert.ok(loadPendingState(fixture.root));
  assert.equal(fixture.docker.inspectContainer('factory-qa').Id, qaBefore.Id);

  const unblocked = await recoverTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: { ...defaultProbeOptions(), fromInstaller: true },
  });
  assert.equal(unblocked.exitCode, 0, unblocked.lines.join('\n'));
  assert.equal(loadPendingState(fixture.root), null);
  assert.equal(fixture.docker.inspectContainer('factory-qa').Id, qaBefore.Id);
  assert.equal(fixture.docker.inspectContainer('factory-qa').memberData.state, 'ready');
});
