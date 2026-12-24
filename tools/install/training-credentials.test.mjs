import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  applyTrainingCredentials,
  computeMemberSpecHash,
  computeUiSpecHash,
  configureReview,
  configureTrainingCredentials,
  deriveTrainingCredentials,
  loadAndValidateInputs,
  readTrainingManagerKey,
  readTrainingUiKey,
} from './config.mjs';
import { runInstallUpgrade } from './install.mjs';
import { exportManagerBundle } from './manager-export.mjs';
import { createInstalledFixture, defaultProbeOptions, writeFile } from './phase16-fixtures.mjs';
import { loadAppliedState, saveAppliedState } from './state.mjs';
import { redact } from './redact.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const hmac = (key, value) => crypto.createHmac('sha256', key).update(value).digest('hex');

test('training manager and route-scoped UI credentials are generated once, preserved and protected', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-training-creds-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const members = ['dev', 'qa'].map((route) => ({ route, env: {} }));
  const inputs = { repoRoot: root, members, secrets: [] };

  const first = configureTrainingCredentials(inputs);
  assert.match(first.managerKey, /^[a-f0-9]{64}$/);
  assert.match(first.uiKey, /^[a-f0-9]{64}$/);
  assert.notEqual(first.managerKey, first.uiKey);
  assert.equal(fs.statSync(path.join(root, 'members')).mode & 0o777, 0o700);
  for (const file of ['members/.training-manager-key', 'members/.training-ui-key']) {
    const full = path.join(root, file);
    assert.equal(fs.statSync(full).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(full, 'utf8').trim().length, 64);
  }
  assert.equal(readTrainingManagerKey(root), first.managerKey);
  assert.equal(readTrainingUiKey(root), first.uiKey);
  assert.equal(inputs.secrets.includes(first.managerKey), true);
  assert.equal(inputs.secrets.includes(first.uiKey), true);

  // Members receive only verification material; UI authorization is distinct per route.
  for (const member of members) {
    assert.equal(member.env.TRAINING_MANAGER_HASH, sha256(first.managerKey));
    assert.equal(member.env.TRAINING_UI_HASH, sha256(hmac(first.uiKey, member.route)));
    assert.ok(!JSON.stringify(member.env).includes(first.managerKey));
    assert.ok(!JSON.stringify(member.env).includes(first.uiKey));
  }
  assert.notEqual(members[0].env.TRAINING_UI_HASH, members[1].env.TRAINING_UI_HASH);

  // Reinstall/restart reuses the persisted keys instead of rotating them.
  const again = configureTrainingCredentials(inputs);
  assert.deepEqual(again, first);
  assert.deepEqual(deriveTrainingCredentials(inputs), first);
  assert.equal(redact(`manager=${first.managerKey} ui=${first.uiKey}`, inputs.secrets).includes(first.managerKey), false);
  assert.equal(redact(`manager=${first.managerKey} ui=${first.uiKey}`, inputs.secrets).includes(first.uiKey), false);

  // Rotation changes member and UI specification hashes.
  const memberBefore = computeMemberSpecHash(members[0], 'image');
  const uiBefore = computeUiSpecHash({ reviewKey: 'r', trainingUiKey: first.uiKey });
  const rotatedManager = crypto.randomBytes(32).toString('hex');
  const rotatedUi = crypto.randomBytes(32).toString('hex');
  applyTrainingCredentials(inputs, { managerKey: rotatedManager, uiKey: rotatedUi });
  assert.notEqual(computeMemberSpecHash(members[0], 'image'), memberBefore);
  assert.notEqual(computeUiSpecHash({ reviewKey: 'r', trainingUiKey: rotatedUi }), uiBefore);

  // Distinct keys are required; symlinked key files are rejected.
  assert.throws(
    () => applyTrainingCredentials(inputs, { managerKey: rotatedManager, uiKey: rotatedManager }),
    /distinct/,
  );
  const keyFile = path.join(root, 'members', '.training-ui-key');
  const backup = path.join(root, 'members', '.training-ui-key.bak');
  fs.renameSync(keyFile, backup);
  fs.symlinkSync(backup, keyFile);
  assert.throws(() => readTrainingUiKey(root), /regular file/);
});

test('installed fixture includes training credentials in members and keeps manager export secret-free', async (t) => {
  const fixture = createInstalledFixture(t);
  const root = fixture.root;
  assert.equal(fixture.trainingManagerKey.length, 64);
  assert.equal(fixture.trainingUiKey.length, 64);
  for (const member of fixture.inputs.members) {
    assert.equal(member.env.TRAINING_MANAGER_HASH, sha256(fixture.trainingManagerKey));
    assert.equal(member.env.TRAINING_UI_HASH, sha256(hmac(fixture.trainingUiKey, member.route)));
    assert.ok(!JSON.stringify(member.env).includes(fixture.trainingManagerKey));
    assert.ok(!JSON.stringify(member.env).includes(fixture.trainingUiKey));
    const container = fixture.docker.inspectContainer(member.name);
    assert.equal(container.env.TRAINING_MANAGER_HASH, member.env.TRAINING_MANAGER_HASH);
    assert.equal(container.env.TRAINING_UI_HASH, member.env.TRAINING_UI_HASH);
  }
  const ui = fixture.docker.inspectContainer('factory-ui');
  assert.equal(ui.env.TRAINING_UI_KEY, fixture.trainingUiKey);
  assert.equal(ui.env.TRAINING_MANAGER_KEY, undefined);
  assert.ok(!JSON.stringify(fixture.inputs.members).includes(fixture.trainingManagerKey));
  assert.ok(!JSON.stringify(fixture.inputs.members).includes(fixture.trainingUiKey));

  // Existing installations preserve the persisted credentials across reloads.
  configureReview(fixture.inputs);
  configureTrainingCredentials(fixture.inputs);
  assert.equal(readTrainingManagerKey(root), fixture.trainingManagerKey);
  assert.equal(readTrainingUiKey(root), fixture.trainingUiKey);
  assert.equal(loadAndValidateInputs(root).provider, fixture.inputs.provider);
  assert.equal(loadAppliedState(root).generation, 1);

  // Manager export contains only the explicit documentation/roster files, never keys or hashes.
  for (const file of ['MANAGER.md', 'API.md', 'OPERATOR.md', 'TRAINING.md']) {
    fs.copyFileSync(path.join(REPO_ROOT, file), path.join(root, file));
  }
  const output = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-training-bundle-')), 'bundle');
  t.after(() => fs.rmSync(path.dirname(output), { recursive: true, force: true }));
  const exported = await exportManagerBundle({ repoRoot: root, output });
  assert.equal(exported.ok, true);
  let combined = '';
  for (const relative of exported.files) {
    combined += fs.readFileSync(path.join(output, ...relative.split('/')), 'utf8');
  }
  combined += fs.readFileSync(path.join(output, 'manifest.json'), 'utf8');
  for (const secret of [
    fixture.trainingManagerKey,
    fixture.trainingUiKey,
    fixture.reviewKey,
    fixture.inputs.memberApiToken,
    `TRAINING_MANAGER_HASH=${sha256(fixture.trainingManagerKey)}`,
    `TRAINING_UI_HASH=${sha256(hmac(fixture.trainingUiKey, 'dev'))}`,
  ]) {
    assert.ok(!combined.includes(secret), `manager bundle leaked ${secret}`);
  }
  assert.deepEqual(exported.files, [
    'API.md',
    'MANAGER.md',
    'PROJECT.md',
    'TRAINING.md',
    'how_to_work_with_tasks.md',
    'members-map.yaml',
    'workflows/generation-1.yaml',
  ].sort());
});


test('explicit installer upgrade migrates an older install to new training credentials without resetting state', async (t) => {
  const fixture = createInstalledFixture(t);
  const { root, docker } = fixture;
  const managerFile = path.join(root, 'members', '.training-manager-key');
  const uiFile = path.join(root, 'members', '.training-ui-key');
  fs.rmSync(managerFile);
  fs.rmSync(uiFile);
  const appliedBefore = loadAppliedState(root);
  delete appliedBefore.shared.trainingManagerKeyHash;
  delete appliedBefore.shared.trainingUiKeyHash;
  saveAppliedState(root, appliedBefore);
  writeFile(root, 'members/qa/workspace/kept-before-upgrade.txt', 'preserve me');

  const inputs = loadAndValidateInputs(root);
  assert.equal(inputs.members.some((member) => 'TRAINING_MANAGER_HASH' in member.env), false);
  const result = await runInstallUpgrade({
    repoRoot: root,
    docker,
    memberClient: fixture.memberClient,
    inputs,
    flowDefinition: fixture.flowDefinition,
    options: defaultProbeOptions(),
    existingApplied: appliedBefore,
    installationId: fixture.installationId,
    operationId: 'op-training-upgrade',
    lockAlreadyHeld: false,
    timeouts: { uiHealth: 500, dockerHealth: 500 },
  });
  assert.equal(result.exitCode, 0, result.lines?.join('\n'));
  assert.equal(fs.statSync(managerFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(uiFile).mode & 0o777, 0o600);
  const managerKey = readTrainingManagerKey(root);
  const uiKey = readTrainingUiKey(root);
  assert.ok(managerKey && uiKey && managerKey !== uiKey);
  for (const route of ['dev', 'qa']) {
    const container = docker.inspectContainer(`factory-${route}`);
    assert.equal(container.env.TRAINING_MANAGER_HASH, sha256(managerKey));
    assert.equal(container.env.TRAINING_UI_HASH, sha256(hmac(uiKey, route)));
    assert.ok(!JSON.stringify(container.env).includes(managerKey));
    assert.ok(!JSON.stringify(container.env).includes(uiKey));
  }
  assert.equal(docker.inspectContainer('factory-ui').env.TRAINING_UI_KEY, uiKey);
  const appliedAfter = loadAppliedState(root);
  assert.equal(appliedAfter.shared.trainingManagerKeyHash, sha256(managerKey));
  assert.equal(appliedAfter.shared.trainingUiKeyHash, sha256(uiKey));
  assert.equal(fs.readFileSync(path.join(root, 'members/qa/workspace/kept-before-upgrade.txt'), 'utf8'), 'preserve me');
  assert.equal(fs.existsSync(path.join(root, 'members/.lesson-review-key')), true);
});


test('unsafe training key paths and permission failures are rejected before mutation', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-training-unsafe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const membersDir = path.join(root, 'members');
  const managerFile = path.join(membersDir, '.training-manager-key');
  const uiFile = path.join(membersDir, '.training-ui-key');
  fs.mkdirSync(membersDir, { mode: 0o755 });
  fs.chmodSync(membersDir, 0o755);
  const victim = path.join(root, 'victim.txt');
  fs.writeFileSync(victim, 'do not touch this target\n', { mode: 0o644 });
  fs.chmodSync(victim, 0o644);
  fs.symlinkSync(victim, managerFile);
  const inputs = { repoRoot: root, members: [{ route: 'dev', env: {} }], secrets: [] };

  assert.throws(() => configureTrainingCredentials(inputs), /must be a regular file/);
  assert.equal(fs.lstatSync(managerFile).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'do not touch this target\n');
  assert.equal(fs.statSync(victim).mode & 0o777, 0o644);
  assert.equal(fs.statSync(membersDir).mode & 0o777, 0o755);
  assert.equal(fs.existsSync(uiFile), false);

  // A symlinked members directory is rejected without chmodding or writing its target.
  const linkRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-training-members-link-'));
  t.after(() => fs.rmSync(linkRoot, { recursive: true, force: true }));
  const targetDir = path.join(linkRoot, 'outside-members');
  fs.mkdirSync(targetDir, { mode: 0o755 });
  fs.chmodSync(targetDir, 0o755);
  fs.symlinkSync(targetDir, path.join(linkRoot, 'members'));
  const linkInputs = { repoRoot: linkRoot, members: [{ route: 'dev', env: {} }], secrets: [] };
  assert.throws(() => configureTrainingCredentials(linkInputs), /real directory/);
  assert.equal(fs.statSync(targetDir).mode & 0o777, 0o755);
  assert.deepEqual(fs.readdirSync(targetDir), []);

  // A normal existing key with loose mode is tightened to 0600; operator-managed
  // directory modes (0755 and 0750 including group traversal) are preserved.
  for (const existingDirMode of [0o755, 0o750]) {
    const tightenRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-training-tighten-'));
    t.after(() => fs.rmSync(tightenRoot, { recursive: true, force: true }));
    const tightenMembers = path.join(tightenRoot, 'members');
    fs.mkdirSync(tightenMembers, { mode: existingDirMode });
    fs.chmodSync(tightenMembers, existingDirMode);
    const existingManager = crypto.randomBytes(32).toString('hex');
    const existingUi = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(tightenMembers, '.training-manager-key'), existingManager, { mode: 0o644 });
    fs.writeFileSync(path.join(tightenMembers, '.training-ui-key'), existingUi, { mode: 0o644 });
    fs.chmodSync(path.join(tightenMembers, '.training-manager-key'), 0o644);
    fs.chmodSync(path.join(tightenMembers, '.training-ui-key'), 0o644);
    const tightened = configureTrainingCredentials({
      repoRoot: tightenRoot,
      members: [{ route: 'dev', env: {} }],
      secrets: [],
    });
    assert.deepEqual(tightened, { managerKey: existingManager, uiKey: existingUi });
    assert.equal(fs.statSync(path.join(tightenMembers, '.training-manager-key')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(tightenMembers, '.training-ui-key')).mode & 0o777, 0o600);
    assert.equal(
      fs.statSync(tightenMembers).mode & 0o777,
      existingDirMode,
      `existing members directory mode ${existingDirMode.toString(8)} must be preserved`,
    );
  }

  // A truly unsafe preexisting directory is rejected with actionable guidance
  // and no mutation instead of having its mode silently rewritten.
  const unsafeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-training-unsafe-dir-'));
  t.after(() => fs.rmSync(unsafeRoot, { recursive: true, force: true }));
  const unsafeMembers = path.join(unsafeRoot, 'members');
  fs.mkdirSync(unsafeMembers, { mode: 0o777 });
  fs.chmodSync(unsafeMembers, 0o777);
  assert.throws(
    () => configureTrainingCredentials({
      repoRoot: unsafeRoot,
      members: [{ route: 'dev', env: {} }],
      secrets: [],
    }),
    /Unsafe members directory permissions.*chmod 0750.*retry/,
  );
  assert.equal(fs.statSync(unsafeMembers).mode & 0o777, 0o777);
  assert.deepEqual(fs.readdirSync(unsafeMembers), []);

  // Permission errors while protecting directories or keys are surfaced, not swallowed.
  const chmodOriginal = fs.chmodSync;
  const dirRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-training-dir-perm-'));
  t.after(() => fs.rmSync(dirRoot, { recursive: true, force: true }));
  try {
    fs.chmodSync = () => {
      const error = new Error('operation not permitted');
      error.code = 'EPERM';
      throw error;
    };
    assert.throws(
      () => configureTrainingCredentials({
        repoRoot: dirRoot,
        members: [{ route: 'dev', env: {} }],
        secrets: [],
      }),
      /Unable to protect members directory.*EPERM/,
    );
  } finally {
    fs.chmodSync = chmodOriginal;
  }
  assert.equal(fs.existsSync(path.join(dirRoot, 'members', '.training-manager-key')), false);
  assert.equal(fs.existsSync(path.join(dirRoot, 'members', '.training-ui-key')), false);

  const keyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-training-key-perm-'));
  t.after(() => fs.rmSync(keyRoot, { recursive: true, force: true }));
  fs.mkdirSync(path.join(keyRoot, 'members'), { mode: 0o700 });
  chmodOriginal(path.join(keyRoot, 'members'), 0o700);
  try {
    fs.chmodSync = (filePath, mode) => {
      if (String(filePath).endsWith('.training-manager-key')) {
        const error = new Error('operation not permitted');
        error.code = 'EPERM';
        throw error;
      }
      return chmodOriginal(filePath, mode);
    };
    assert.throws(
      () => configureTrainingCredentials({
        repoRoot: keyRoot,
        members: [{ route: 'dev', env: {} }],
        secrets: [],
      }),
      /Unable to protect training manager key.*EPERM/,
    );
  } finally {
    fs.chmodSync = chmodOriginal;
  }
  assert.equal(fs.existsSync(path.join(keyRoot, 'members', '.training-manager-key')), false);
  assert.equal(fs.existsSync(path.join(keyRoot, 'members', '.training-ui-key')), false);
});
