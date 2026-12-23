import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { applyTeam } from './apply.mjs';
import { parseTeamOptions, planTeam, formatPlan } from './plan.mjs';
import {
  createInstalledFixture,
  createMemberClientStub,
  defaultProbeOptions,
  updateMemberRole,
  writeFile,
} from './phase16-fixtures.mjs';
import { loadAppliedState } from './state.mjs';

test('no-op plan and apply are explicit and leave state/containers unchanged', async (t) => {
  const fixture = createInstalledFixture(t);
  const beforeContainers = fixture.docker.captureState();
  const appliedBefore = fs.readFileSync(path.join(fixture.root, 'runtime', 'applied.json'), 'utf8');
  const plan = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: parseTeamOptions([]),
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.blockers));
  assert.equal(plan.noChanges, true, formatPlan(plan));
  assert.match(formatPlan(plan), /No changes\./);
  assert.equal(fixture.docker.captureState().ids['factory-dev'], beforeContainers.ids['factory-dev']);
  assert.equal(fs.readFileSync(path.join(fixture.root, 'runtime', 'applied.json'), 'utf8'), appliedBefore);
  // Preview must not write any runtime files.
  assert.equal(fs.existsSync(path.join(fixture.root, 'runtime', 'pending.json')), false);
  assert.equal(fs.existsSync(path.join(fixture.root, 'runtime', 'install.lock')), false);

  const result = await applyTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: defaultProbeOptions(),
  });
  assert.equal(result.exitCode, 0, result.lines.join('\n'));
  assert.equal(result.noChanges, true);
  assert.equal(fixture.docker.captureState().reloads, beforeContainers.reloads);
  assert.equal(fs.readFileSync(path.join(fixture.root, 'runtime', 'applied.json'), 'utf8'), appliedBefore);
});

test('adding a route creates only the new member and refreshes gateway, manager and dashboard', async (t) => {
  const fixture = createInstalledFixture(t, {
    roleFiles: { 'roles/architect.md': '# Architect\n\nDesign systems.\n' },
    membersYaml: `  dev:
    model: claude-sonnet-4-6
    instruction_file: roles/dev.md
  qa:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
`,
  });
  // Start with only dev and qa in the fixture by removing architect from the config,
  // then add it after installation (the fixture helper uses the final config for both).
  const baseFixture = createInstalledFixture(t);
  const beforeDev = fixture.docker.captureState();
  // Add architect to the sub-fixture by starting from a clean fixture with a config edit.
  // Use baseFixture (dev + qa) and write the architect config/role.
  updateMemberRole(baseFixture.root, 'roles/architect.md', '# Architect\n\nDesign systems.\n');
  fs.appendFileSync(
    path.join(baseFixture.root, 'global_config.yaml'),
    `  architect:\n    model: claude-sonnet-4-6\n    instruction_file: roles/architect.md\n`,
  );
  const plan = await planTeam({
    repoRoot: baseFixture.root,
    docker: baseFixture.docker,
    memberClient: createMemberClientStub(baseFixture.docker, baseFixture.readInputs()),
    options: parseTeamOptions([]),
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.blockers) + '\n' + formatPlan(plan));
  const architectAction = plan.actions.find((entry) => entry.route === 'architect');
  assert.equal(architectAction.action, 'create');
  assert.match(architectAction.reason, /default image already installed/);
  assert.equal(plan.actions.find((entry) => entry.route === 'dev').action, 'keep');
  assert.equal(plan.actions.find((entry) => entry.route === 'qa').action, 'keep');
  assert.equal(plan.shared.gateway.action, 'reload');
  assert.match(plan.shared.gateway.reason, /add \/v1\/architect\//);
  assert.equal(plan.shared.manager.action, 'refresh');
  assert.match(plan.shared.manager.reason, /add architect/);
  assert.equal(plan.shared.dashboard.action, 'refresh');
  assert.match(plan.shared.dashboard.reason, /add architect to Members and Lessons/);
  assert.equal(baseFixture.docker.inspectContainer('factory-architect'), null);

  const options = defaultProbeOptions();
  const result = await applyTeam({
    repoRoot: baseFixture.root,
    docker: baseFixture.docker,
    memberClient: createMemberClientStub(baseFixture.docker, baseFixture.readInputs()),
    options,
  });
  assert.equal(result.exitCode, 0, result.lines.join('\n'));
  const after = baseFixture.docker.captureState();
  assert.equal(after.ids['factory-dev'], beforeDev.ids['factory-dev']);
  assert.equal(after.ids['factory-qa'], beforeDev.ids['factory-qa']);
  assert.ok(after.ids['factory-architect']);
  assert.equal(baseFixture.docker.inspectContainer('factory-architect').memberData.state, 'ready');
  assert.equal(baseFixture.docker.reloads.length, 1);
  assert.match(fs.readFileSync(path.join(baseFixture.root, 'members-map.yaml'), 'utf8'), /generation: 2/);
  assert.match(fs.readFileSync(path.join(baseFixture.root, 'members-map.yaml'), 'utf8'), /architect:/);
  const applied = loadAppliedState(baseFixture.root);
  assert.equal(applied.generation, 2);
  assert.ok(applied.routes.architect);
  assert.equal(applied.routes.architect.liveRoleDigest, applied.routes.architect.hostRoleDigest);
  const manifest = JSON.parse(fs.readFileSync(path.join(baseFixture.root, 'ui-data', 'manifest.json'), 'utf8'));
  assert.equal(manifest.schemaVersion, 2);
  const config = JSON.parse(
    fs.readFileSync(path.join(baseFixture.root, 'ui-data', manifest.directory, 'config.json'), 'utf8'),
  );
  assert.deepEqual(config.members.map((member) => member.route).sort(), ['architect', 'dev', 'qa']);
  // Follow-up plan is a no-op.
  const followUp = await planTeam({
    repoRoot: baseFixture.root,
    docker: baseFixture.docker,
    memberClient: createMemberClientStub(baseFixture.docker, baseFixture.readInputs()),
    options: parseTeamOptions([]),
  });
  assert.equal(followUp.ok, true, formatPlan(followUp));
  assert.equal(followUp.noChanges, true, formatPlan(followUp));
});

test('planner rejects malformed options and never prints secrets or config values', async (t) => {
  const fixture = createInstalledFixture(t);
  const bad = parseTeamOptions(['--drain-timeout', '0', '--role-source', 'qa=nope', '--unknown']);
  assert.ok(bad.errors.length >= 3);
  const plan = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: { ...bad, options: bad },
  });
  assert.equal(plan.ok, false);
  assert.equal(plan.exitCode, 2);
  const text = formatPlan(plan);
  for (const secret of ['provider-secret-value', 'member-secret-token', 'test-pass']) {
    assert.ok(!text.includes(secret), `plan output leaked ${secret}`);
  }
  assert.match(text, /BLOCKED:/);
  const contradictory = parseTeamOptions(['--role-source', 'qa=file', '--role-source', 'qa=live']);
  assert.ok(contradictory.errors.some((entry) => /Contradictory/.test(entry)));
  const missingValue = parseTeamOptions(['--role-source']);
  assert.ok(missingValue.errors.length > 0);
});

test('pinned images stay pinned when mutable tags move and missing pins block repair', async (t) => {
  const fixture = createInstalledFixture(t);
  // Add an alias so the pinned ID still exists while the mutable tag moves.
  fixture.docker.imageIds['pinned-alias'] = 'sha256:local';
  fixture.docker.imageIds['team-member:local'] = 'sha256:moved-tag';
  writeFile(fixture.root, 'roles/architect.md', '# Architect\n\nDesign.\n');
  fs.appendFileSync(path.join(fixture.root, 'global_config.yaml'), '  architect:\n    model: claude-sonnet-4-6\n    instruction_file: roles/architect.md\n');
  const plan = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: parseTeamOptions([]),
  });
  assert.equal(plan.ok, true, formatPlan(plan));
  const architect = plan.actions.find((entry) => entry.route === 'architect');
  assert.equal(architect.image.imageId, 'sha256:local', 'new members must use the pinned installed image ID');
  assert.equal(plan.actions.find((entry) => entry.route === 'dev').action, 'keep');
  const applied = await applyTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
    options: defaultProbeOptions(),
  });
  assert.equal(applied.exitCode, 0, applied.lines.join('\n'));
  assert.equal(fixture.docker.inspectContainer('factory-architect').Image, 'sha256:local');

  // Missing pinned image blocks with a repair instruction.
  const missing = createInstalledFixture(t);
  delete missing.docker.imageIds['team-member:local'];
  const blocked = await planTeam({
    repoRoot: missing.root,
    docker: missing.docker,
    memberClient: missing.memberClient,
    options: parseTeamOptions([]),
  });
  assert.equal(blocked.ok, false);
  assert.match(blocked.blockers.join('\n'), /Pinned image .*missing; run \.factory\/install\.sh/);
});

test('planner reports ownership, shared-change, flow, role-size and orphaned-data blockers', async (t) => {
  const foreign = createInstalledFixture(t);
  const dev = foreign.docker.inspectContainer('factory-dev');
  dev.Config.Labels['factory.installation'] = 'f'.repeat(32);
  const ownershipPlan = await planTeam({
    repoRoot: foreign.root,
    docker: foreign.docker,
    memberClient: foreign.memberClient,
    options: parseTeamOptions([]),
  });
  assert.equal(ownershipPlan.ok, false);
  assert.match(ownershipPlan.blockers.join('\n'), /belongs to installation|ownership|foreign/i);

  const shared = createInstalledFixture(t);
  fs.writeFileSync(path.join(shared.root, 'PROJECT.md'), '# Project\n\nChanged shared seed.\n');
  const sharedPlan = await planTeam({
    repoRoot: shared.root,
    docker: shared.docker,
    memberClient: createMemberClientStub(shared.docker, shared.readInputs()),
    options: parseTeamOptions([]),
  });
  assert.equal(sharedPlan.ok, false);
  assert.match(sharedPlan.blockers.join('\n'), /Shared configuration changed.*PROJECT\.md.*affects all routes \(dev, qa\)/);

  const flowFixture = createInstalledFixture(t, {
    flowYaml: `name: bad\nstages:\n  - id: one\n    owner: member\n    member: dev\n    gate: auto\n    next: missing\n  - id: one\n    owner: human\n    member: dev\n    next: done\n`,
  });
  const flowPlan = await planTeam({
    repoRoot: flowFixture.root,
    docker: flowFixture.docker,
    memberClient: flowFixture.memberClient,
    options: parseTeamOptions([]),
  });
  assert.equal(flowPlan.ok, false);
  const flowText = flowPlan.blockers.join('\n');
  assert.match(flowText, /duplicate stage id "one"/);
  assert.match(flowText, /target "missing" does not exist/);
  assert.match(flowText, /human stage "one" must not declare a member/);

  const big = createInstalledFixture(t);
  fs.writeFileSync(path.join(big.root, 'roles/qa.md'), `# Huge\n\n${'a'.repeat(256 * 1024)}\n`);
  const bigPlan = await planTeam({
    repoRoot: big.root,
    docker: big.docker,
    memberClient: big.memberClient,
    options: parseTeamOptions([]),
  });
  assert.equal(bigPlan.ok, false);
  assert.match(bigPlan.blockers.join('\n'), /256 KiB role size limit/);

  const orphan = createInstalledFixture(t);
  writeFile(orphan.root, 'roles/new.md', '# New\n\nNew role.\n');
  writeFile(orphan.root, 'members/new/workspace/existing.txt', 'user data\n');
  fs.appendFileSync(path.join(orphan.root, 'global_config.yaml'), '  new:\n    model: claude-sonnet-4-6\n    instruction_file: roles/new.md\n');
  const orphanPlan = await planTeam({
    repoRoot: orphan.root,
    docker: orphan.docker,
    memberClient: createMemberClientStub(orphan.docker, orphan.readInputs()),
    options: parseTeamOptions([]),
  });
  assert.equal(orphanPlan.ok, false);
  assert.match(orphanPlan.blockers.join('\n'), /existing unmanaged data.*different unused route/);
});

test('formatPlan preserves stable route ordering and action keywords', async (t) => {
  const fixture = createInstalledFixture(t, {
    roleFiles: { 'roles/architect.md': '# Architect\n\nDesign.\n' },
    membersYaml: `  qa:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
  architect:
    model: claude-sonnet-4-6
    instruction_file: roles/architect.md
  dev:
    model: claude-sonnet-4-6
    instruction_file: roles/dev.md
`,
  });
  const plan = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: parseTeamOptions([]),
  });
  assert.equal(plan.ok, true, formatPlan(plan));
  const text = formatPlan(plan);
  const routeLines = text.split('\n').filter((line) => /^[ +*-] [a-z]/.test(line));
  assert.deepEqual(
    routeLines.map((line) => line.slice(2).split(/\s+/)[0]),
    ['architect', 'dev', 'qa'],
  );
  assert.match(text, /architect\s+keep/);
  assert.match(text, /qa\s+keep/);
});

test('symlink escapes in member data paths are rejected', async (t) => {
  const fixture = createInstalledFixture(t);
  const outside = fs.mkdtempSync(path.join(fixture.root, '..', 'factory-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.rmSync(path.join(fixture.root, 'members/dev/workspace'), { recursive: true, force: true });
  fs.symlinkSync(outside, path.join(fixture.root, 'members/dev/workspace'));
  const plan = await planTeam({
    repoRoot: fixture.root,
    docker: fixture.docker,
    memberClient: fixture.memberClient,
    options: parseTeamOptions([]),
  });
  assert.equal(plan.ok, false);
  assert.match(plan.blockers.join('\n'), /route dev workspace directory escapes the factory home/);
});
