import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

import { configureReview, loadAndValidateInputs } from './config.mjs';
import { recordBootstrap } from './bootstrap.mjs';
import { runFreshInstallation } from './install.mjs';
import { applyTeam } from './apply.mjs';
import { formatPlan, parseTeamOptions, planTeam } from './plan.mjs';
import {
  FakeDocker,
  createInstalledFixture,
  createMemberClientStub,
  defaultProbeOptions,
  writeFile,
} from './phase16-fixtures.mjs';
import {
  buildReleaseManifest,
  computeFilesDigest,
  isManagedReleasePath,
  readInstalledSourceManifest,
  serializeReleaseManifest,
  sha256Buffer,
  verifyReleaseManifest,
} from './source.mjs';
import {
  acquireLock,
  appliedStatePath,
  loadAppliedState,
  loadPendingState,
  runtimeFile,
  readInstallationId,
  saveAppliedState,
  savePendingState,
} from './state.mjs';
import { applyUpgrade, planUpgrade } from './upgrade.mjs';
import { loadFlowDefinition } from './ui.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CURRENT_RELEASE = verifyReleaseManifest(REPO_ROOT);

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function snapshotTree(root) {
  const out = {};
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full);
      if (entry.isDirectory()) walk(full);
      else if (entry.isSymbolicLink()) out[rel] = `link:${fs.readlinkSync(full)}`;
      else out[rel] = sha256File(full);
    }
  }
  walk(root);
  return out;
}

function isPreservedLegacyPath(relative) {
  return (
    relative === '.env' ||
    relative === 'PROJECT.md' ||
    relative === 'how_to_work_with_tasks.md' ||
    relative === 'global_config.yaml' ||
    relative === 'flow.yaml' ||
    relative === 'members-map.yaml' ||
    relative === 'AGENTS.md' ||
    relative === '.factory-home' ||
    relative.startsWith('roles/') ||
    relative.startsWith('members/') ||
    relative.startsWith('runtime/') ||
    relative.startsWith('images/') ||
    relative.startsWith('ui-data/') ||
    relative.startsWith('nginx/') ||
    relative.startsWith('workflows/')
  );
}

function overlayLegacySource(root, commit) {
  const manifest = verifyReleaseManifest(REPO_ROOT);
  for (const entry of manifest.files) {
    if (entry.path === 'release-manifest.json') continue;
    fs.rmSync(path.join(root, ...entry.path.split('/')), { force: true });
  }
  fs.rmSync(path.join(root, 'release-manifest.json'), { force: true });
  const listing = spawnSync('git', ['-C', REPO_ROOT, 'ls-tree', '-r', commit], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.equal(listing.status, 0, listing.stderr);
  for (const line of listing.stdout.split('\n').filter(Boolean)) {
    const tab = line.indexOf('\t');
    const [mode, type] = line.slice(0, tab).split(/\s+/);
    const relative = line.slice(tab + 1);
    if (type !== 'blob' || isPreservedLegacyPath(relative)) continue;
    const content = spawnSync('git', ['-C', REPO_ROOT, 'show', `${commit}:${relative}`], {
      encoding: 'buffer',
      maxBuffer: 64 * 1024 * 1024,
    });
    assert.equal(content.status, 0, String(content.stderr));
    const target = path.join(root, ...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content.stdout);
    if (mode === '100755') fs.chmodSync(target, 0o755);
  }
}

function makeLegacyInstall(root, docker) {
  fs.rmSync(path.join(root, 'runtime'), { recursive: true, force: true });
  for (const container of docker.containers.values()) {
    delete container.Config.Labels['factory.installation'];
    if (String(container.Name).replace(/^\//, '') === 'factory-nginx') {
      container.Mounts = [{
        Source: path.join(root, 'nginx', 'members.conf'),
        Destination: '/etc/nginx/conf.d/default.conf',
        RW: false,
      }];
    }
  }
  for (const network of docker.networks.values()) network.Labels = {};
  if (fs.existsSync(path.join(root, 'nginx', 'conf.d', 'members.conf'))) {
    writeFile(root, 'nginx/members.conf', fs.readFileSync(path.join(root, 'nginx', 'conf.d', 'members.conf'), 'utf8'));
  }
}

function legacyClient(docker, inputs) {
  const base = createMemberClientStub(docker, inputs);
  return {
    ...base,
    getLifecycle: async () => ({ ok: false, status: 404, json: { error: 'not found' } }),
  };
}

function createProjectFixture(t, {
  commit = null,
  legacy = false,
  retired = false,
  customRoleOverride = true,
} = {}) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-upgrade-project-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const root = path.join(project, '.factory');
  const customDevRole = '# Developer\n\nBuild the product.\n\nCustom developer instructions.\n';
  const fixture = createInstalledFixture(t, {
    repoRoot: root,
    roleFiles: { 'roles/dev.md': customDevRole },
  });
  // Customized project-root manager instructions live outside the target home.
  writeFile(project, 'AGENTS.md', '# Custom manager instructions\n\nKeep this manager wording.\n');
  const preserved = {
    customManager: fs.readFileSync(path.join(project, 'AGENTS.md'), 'utf8'),
    env: fs.readFileSync(path.join(root, '.env'), 'utf8'),
    projectMd: fs.readFileSync(path.join(root, 'PROJECT.md'), 'utf8'),
    tasksGuide: fs.readFileSync(path.join(root, 'how_to_work_with_tasks.md'), 'utf8'),
    flow: fs.readFileSync(path.join(root, 'flow.yaml'), 'utf8'),
    globalConfig: fs.readFileSync(path.join(root, 'global_config.yaml'), 'utf8'),
    roleDev: fs.readFileSync(path.join(root, 'roles', 'dev.md'), 'utf8'),
    reviewKey: fs.readFileSync(path.join(root, 'members', '.lesson-review-key'), 'utf8'),
  };
  writeFile(root, 'images/custom-app/Dockerfile', 'FROM team-member:local\nRUN echo custom-kept\n');
  writeFile(root, 'members/dev/workspace/retained.txt', 'dev workspace preserved\n');
  writeFile(root, 'members/qa/data/pending-lessons.json', JSON.stringify([{ id: 'lesson-1', status: 'pending' }]));
  writeFile(root, 'members/qa/workspace/project.txt', 'qa workspace preserved\n');
  if (customRoleOverride) {
    const qa = fixture.docker.inspectContainer('factory-qa');
    qa.memberData.docContent = qa.memberData.docContent.replace('Test things.', 'Live API edited QA instructions.');
    qa.memberData.docRevision = 'rev-api-edit';
  }
  if (retired) {
    const applied = loadAppliedState(root);
    applied.retired = {
      old: {
        route: 'old',
        roleFile: 'roles/old.md',
        hostRoleDigest: 'a'.repeat(64),
        liveRoleDigest: 'a'.repeat(64),
        retiredAtGeneration: 1,
        retiredAt: new Date().toISOString(),
        retained: { workspace: 'members/old/workspace', data: 'members/old/data' },
        previousCompanion: null,
      },
    };
    saveAppliedState(root, applied);
    writeFile(root, 'members/old/workspace/retired.txt', 'retired workspace preserved\n');
    writeFile(root, 'members/old/data/retired.db', 'retired data preserved\n');
  }
  if (commit) {
    overlayLegacySource(root, commit);
  }
  if (legacy) makeLegacyInstall(root, fixture.docker);
  const inputs = loadAndValidateInputs(root);
  const client = legacy ? legacyClient(fixture.docker, inputs) : createMemberClientStub(fixture.docker, inputs);
  return { ...fixture, project, root, inputs, client, preserved };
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

function upgradeTimeouts() {
  return { dockerReady: 2000, dockerHealth: 2000, httpHealth: 1000, uiHealth: 2000 };
}

function upgradeRuntimeOptions(extra = {}) {
  return defaultProbeOptions({
    ...extra,
    timeouts: {
      healthMs: 1000,
      controlMs: 1000,
      drainPollMs: 10,
      gatewayProbeMs: 500,
      uiProbeMs: 500,
      stopTimeoutSeconds: 1,
      ...(extra.timeouts || {}),
    },
  });
}

function assertManagedSourceMatches(root, manifest) {
  for (const entry of manifest.files) {
    const target = path.join(root, ...entry.path.split('/'));
    assert.equal(sha256File(target), entry.sha256, `managed source ${entry.path}`);
  }
  assert.equal(
    sha256File(path.join(root, 'release-manifest.json')),
    sha256Buffer(manifest.raw),
    'release metadata manifest',
  );
}

function assertPreserved(fixture) {
  const { project, root, preserved } = fixture;
  assert.equal(fs.readFileSync(path.join(project, 'AGENTS.md'), 'utf8'), preserved.customManager);
  assert.equal(fs.readFileSync(path.join(root, '.env'), 'utf8'), preserved.env);
  assert.equal(fs.readFileSync(path.join(root, 'PROJECT.md'), 'utf8'), preserved.projectMd);
  assert.equal(fs.readFileSync(path.join(root, 'how_to_work_with_tasks.md'), 'utf8'), preserved.tasksGuide);
  assert.equal(fs.readFileSync(path.join(root, 'flow.yaml'), 'utf8'), preserved.flow);
  assert.equal(fs.readFileSync(path.join(root, 'global_config.yaml'), 'utf8'), preserved.globalConfig);
  assert.equal(fs.readFileSync(path.join(root, 'roles', 'dev.md'), 'utf8'), preserved.roleDev);
  assert.equal(fs.readFileSync(path.join(root, 'members', '.lesson-review-key'), 'utf8'), preserved.reviewKey);
  assert.equal(fs.readFileSync(path.join(root, 'images/custom-app/Dockerfile'), 'utf8'), 'FROM team-member:local\nRUN echo custom-kept\n');
  assert.equal(fs.readFileSync(path.join(root, 'members/dev/workspace/retained.txt'), 'utf8'), 'dev workspace preserved\n');
  assert.equal(fs.readFileSync(path.join(root, 'members/qa/workspace/project.txt'), 'utf8'), 'qa workspace preserved\n');
  assert.equal(
    fs.readFileSync(path.join(root, 'members/qa/data/pending-lessons.json'), 'utf8'),
    JSON.stringify([{ id: 'lesson-1', status: 'pending' }]),
  );
}

function assertPublishedWorkflow(root) {
  const map = YAML.parse(fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8'));
  assert.ok(map.generation >= 1);
  assert.match(map.workflow_file, /^workflows\/generation-\d+\.yaml$/);
  const workflowPath = path.join(root, ...map.workflow_file.split('/'));
  assert.equal(fs.existsSync(workflowPath), true);
  const workflow = YAML.parse(fs.readFileSync(workflowPath, 'utf8'));
  assert.equal(workflow.name, 'test-flow');
  assert.ok(Array.isArray(workflow.stages));
}

test('release manifest rejects unsafe paths, path escapes and altered files', (t) => {
  assert.equal(isManagedReleasePath('../outside'), false);
  assert.equal(isManagedReleasePath('/etc/passwd'), false);
  assert.equal(isManagedReleasePath('.env'), false);
  assert.equal(isManagedReleasePath('roles/dev.md'), false);
  assert.equal(isManagedReleasePath('members/qa/data/db'), false);
  assert.equal(isManagedReleasePath('upgrade.sh'), true);
  assert.equal(isManagedReleasePath('tools/install/upgrade.mjs'), true);

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-release-manifest-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  writeFile(temp, 'install.sh', '#!/usr/bin/env bash\nexit 0\n');
  fs.chmodSync(path.join(temp, 'install.sh'), 0o755);
  const files = [{ path: 'install.sh', sha256: sha256File(path.join(temp, 'install.sh')), mode: 0o755 }];
  const manifest = {
    schemaVersion: 1,
    releaseId: 'test-release',
    commit: null,
    sourceModified: false,
    contentDigest: computeFilesDigest(files),
    files,
    knownReleases: [],
  };
  writeFile(temp, 'release-manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
  assert.equal(verifyReleaseManifest(temp).manifest.releaseId, 'test-release');

  writeFile(temp, 'release-manifest.json', `${JSON.stringify({
    ...manifest,
    files: [{ path: '../escape.sh', sha256: 'a'.repeat(64), mode: 0o644 }],
  }, null, 2)}\n`);
  assert.throws(() => verifyReleaseManifest(temp), /Unsafe path/);

  // A manifest file replaced by a symlink escaping the release tree is rejected.
  fs.rmSync(path.join(temp, 'install.sh'));
  const outside = path.join(temp, '..', `factory-release-outside-${process.pid}`);
  fs.writeFileSync(outside, '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  t.after(() => fs.rmSync(outside, { force: true }));
  fs.symlinkSync(outside, path.join(temp, 'install.sh'));
  writeFile(temp, 'release-manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
  assert.throws(() => verifyReleaseManifest(temp), /symbolic link/);

  fs.rmSync(path.join(temp, 'install.sh'));
  writeFile(temp, 'install.sh', '#!/usr/bin/env bash\nexit 1\n');
  fs.chmodSync(path.join(temp, 'install.sh'), 0o755);
  assert.throws(() => verifyReleaseManifest(temp), /hash mismatch/);
});

test('upgrade preview rejects target symlink escapes without writing', async (t) => {
  const fixture = createProjectFixture(t, { commit: 'c271d72' });
  const { root, docker, client } = fixture;
  fs.rmSync(path.join(root, 'install.sh'));
  fs.symlinkSync('/etc/hosts', path.join(root, 'install.sh'));
  const before = snapshotTree(root);
  const plan = await planUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: client,
  });
  assert.equal(plan.ok, false);
  assert.match(plan.text, /Unsafe target path for install\.sh|symbolic link/);
  assert.deepEqual(snapshotTree(root), before);
});

test('pre-team.sh legacy install upgrades in place, preserves data and overrides, and second preview is a no-change', async (t) => {
  const fixture = createProjectFixture(t, { commit: '72b5876', legacy: true });
  const { project, root, docker, preserved } = fixture;
  const localReadme = `${fs.readFileSync(path.join(root, 'README.md'), 'utf8')}\nLocal operator note.\n`;
  writeFile(root, 'README.md', localReadme);
  const beforePlan = snapshotTree(root);
  const conflictPlan = await planUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
  });
  assert.equal(conflictPlan.ok, false);
  assert.match(conflictPlan.text, /role-source qa=live|role-source qa=file/);
  assert.deepEqual(snapshotTree(root), beforePlan, 'blocked preview must leave target untouched');
  const plan = await planUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions(['--role-source', 'qa=live']),
    docker,
    memberClient: fixture.client,
  });
  assert.equal(plan.ok, true, plan.text);
  assert.equal(plan.noChanges, false);
  assert.equal(plan.stateMode, 'legacy');
  assert.match(plan.text, /Installed source revision: unknown/);
  assert.match(plan.text, /pre-team\.sh/);
  assert.match(plan.text, /LOCAL-MODIFIED\/UPDATE  README\.md: locally modified or unknown pre-manifest source/);
  assert.match(plan.text, /Last applied revision: not recorded/);
  assert.match(plan.text, /Potential downtime:/);
  assert.deepEqual(snapshotTree(root), beforePlan, 'preview must leave target untouched');
  assert.equal(fs.existsSync(path.join(root, 'runtime')), false);
  assert.equal(fs.existsSync(path.join(root, 'upgrade.sh')), false);

  const result = await applyUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions(['--role-source', 'qa=live']),
    docker,
    memberClient: fixture.client,
    runtimeOptions: upgradeRuntimeOptions(),
    timeouts: upgradeTimeouts(),
  });
  assert.equal(result.exitCode, 0, result.lines.join('\n'));
  assertManagedSourceMatches(root, CURRENT_RELEASE);
  const manifest = readInstalledSourceManifest(root);
  assert.equal(manifest.revision.identifier, CURRENT_RELEASE.revision.identifier);
  assert.equal(manifest.revision.contentDigest, CURRENT_RELEASE.revision.contentDigest);
  const applied = loadAppliedState(root);
  assert.equal(applied.appliedRevision.identifier, CURRENT_RELEASE.revision.identifier);
  assert.equal(applied.appliedRevision.contentDigest, CURRENT_RELEASE.revision.contentDigest);
  assert.equal(loadPendingState(root), null);
  assert.equal(fs.existsSync(path.join(root, 'runtime/upgrade-pending.json')), false);
  assertPreserved(fixture);
  assert.equal(fs.readFileSync(path.join(project, 'AGENTS.md'), 'utf8'), preserved.customManager);
  assertPublishedWorkflow(root);
  const qa = docker.inspectContainer('factory-qa');
  assert.ok(qa);
  const qaDoc = qa.memberData?.docContent || '';
  const roleText = await createMemberClientStub(docker, loadAndValidateInputs(root)).getRole('qa');
  assert.equal(roleText.ok, true);
  assert.match(roleText.json.content, /Live API edited QA instructions/);
  assert.ok(qaDoc.includes('Live API edited QA instructions'));
  const dev = docker.inspectContainer('factory-dev');
  assert.ok(dev.State.Running);

  const second = await planUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: createMemberClientStub(docker, loadAndValidateInputs(root)),
  });
  assert.equal(second.ok, true, second.text);
  assert.equal(second.noChanges, true, second.text);
  assert.match(second.text, /No upgrade changes required\./);
  assert.match(second.text, /Installed source revision: factory-/);
  assert.match(second.text, /Last applied revision: factory-/);
});

test('c271d72 install upgrades in place, preserves retired routes and overrides, and second preview is a no-change', async (t) => {
  const fixture = createProjectFixture(t, { commit: 'c271d72', retired: true });
  const { root, docker } = fixture;
  const plan = await planUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
  });
  assert.equal(plan.ok, true, plan.text);
  assert.equal(plan.stateMode, 'applied');
  assert.match(plan.text, /Installed source revision: unknown/);
  assert.match(plan.text, /c271d72/);
  assert.match(plan.text, /LOCAL-MODIFIED|UPDATE/);
  assert.match(plan.text, /Last applied revision: not recorded/);
  const result = await applyUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
    runtimeOptions: upgradeRuntimeOptions(),
    timeouts: upgradeTimeouts(),
  });
  assert.equal(result.exitCode, 0, result.lines.join('\n'));
  assertManagedSourceMatches(root, CURRENT_RELEASE);
  const applied = loadAppliedState(root);
  assert.equal(applied.appliedRevision.identifier, CURRENT_RELEASE.revision.identifier);
  assert.deepEqual(Object.keys(applied.retired), ['old']);
  assert.equal(fs.readFileSync(path.join(root, 'members/old/workspace/retired.txt'), 'utf8'), 'retired workspace preserved\n');
  assert.equal(fs.readFileSync(path.join(root, 'members/old/data/retired.db'), 'utf8'), 'retired data preserved\n');
  assertPreserved(fixture);
  const qaRole = await createMemberClientStub(docker, loadAndValidateInputs(root)).getRole('qa');
  assert.equal(qaRole.ok, true);
  assert.match(qaRole.json.content, /Live API edited QA instructions/);
  assertPublishedWorkflow(root);
  const second = await planUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: createMemberClientStub(docker, loadAndValidateInputs(root)),
  });
  assert.equal(second.ok, true, second.text);
  assert.equal(second.noChanges, true, second.text);
  assert.match(second.text, /No upgrade changes required\./);
});

test('c271d72 upgrade refreshes old nginx config to route the generation endpoint', async (t) => {
  const fixture = createProjectFixture(t, { commit: 'c271d72' });
  const { root, docker } = fixture;
  const nginxPath = path.join(root, 'nginx/conf.d/members.conf');
  const newConfig = fs.readFileSync(nginxPath, 'utf8');
  const generationLocation = `    location = /api/manager/generation {\n        proxy_pass http://factory-ui:3000;\n    }\n\n`;
  assert.ok(newConfig.includes(generationLocation), 'fixture generator must include the generation endpoint');
  const oldConfig = newConfig.replace(generationLocation, '');
  assert.notEqual(oldConfig, newConfig);
  writeFile(root, 'nginx/conf.d/members.conf', oldConfig);
  const appliedBefore = loadAppliedState(root);
  appliedBefore.outputs.nginxConfigHash = sha256File(nginxPath);
  saveAppliedState(root, appliedBefore);

  const plan = await planUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
  });
  assert.equal(plan.ok, true, plan.text);
  const result = await applyUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
    runtimeOptions: upgradeRuntimeOptions(),
    timeouts: upgradeTimeouts(),
  });
  assert.equal(result.exitCode, 0, result.lines.join('\n'));
  const updatedConfig = fs.readFileSync(nginxPath, 'utf8');
  assert.ok(updatedConfig.includes(generationLocation), updatedConfig);
  const appliedAfter = loadAppliedState(root);
  assert.equal(appliedAfter.outputs.nginxConfigHash, sha256File(nginxPath));
  const nginx = docker.inspectContainer('factory-nginx');
  assert.ok(nginx && nginx.State && nginx.State.Running === true);
});

test('failed staged dependency installation leaves target untouched', (t) => {
  const fixture = createProjectFixture(t, { commit: 'c271d72' });
  const { root } = fixture;
  const release = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-upgrade-release-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-upgrade-bin-'));
  t.after(() => {
    fs.rmSync(release, { recursive: true, force: true });
    fs.rmSync(bin, { recursive: true, force: true });
  });
  for (const entry of CURRENT_RELEASE.files) {
    const target = path.join(release, ...entry.path.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, ...entry.path.split('/')), target);
    fs.chmodSync(target, entry.mode);
  }
  fs.copyFileSync(path.join(REPO_ROOT, 'release-manifest.json'), path.join(release, 'release-manifest.json'));
  const npmCalled = path.join(bin, 'npm-was-called');
  fs.writeFileSync(path.join(bin, 'npm'), `#!/usr/bin/env bash\ntouch "${npmCalled}"\necho "simulated npm failure" >&2\nexit 7\n`, { mode: 0o755 });
  const before = snapshotTree(root);
  const result = spawnSync('bash', [path.join(release, 'upgrade.sh'), '--target', root, '--plan'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH || ''}` },
  });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /Dependency installation failed/);
  assert.equal(fs.existsSync(npmCalled), true);
  assert.deepEqual(snapshotTree(root), before);
});

test('failed candidate health check restores previous source and services and reports old revisions', async (t) => {
  const fixture = createProjectFixture(t, { commit: '72b5876', legacy: true });
  const { root, docker } = fixture;
  const localReadme = `${fs.readFileSync(path.join(root, 'README.md'), 'utf8')}\nKeep this local note.\n`;
  writeFile(root, 'README.md', localReadme);
  const oldIds = Object.fromEntries(['factory-dev', 'factory-qa', 'factory-nginx', 'factory-ui'].map((name) => [name, docker.inspectContainer(name).Id]));
  let failed = false;
  const hooks = {
    async afterAction({ phase }) {
      if (!failed && phase === 'replace-dev') {
        failed = true;
        throw new Error('simulated candidate health check failure');
      }
    },
  };
  const result = await applyUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions(['--role-source', 'qa=live']),
    docker,
    memberClient: fixture.client,
    runtimeOptions: upgradeRuntimeOptions({ hooks }),
    timeouts: upgradeTimeouts(),
  });
  assert.notEqual(result.exitCode, 0);
  assert.equal(failed, true);
  assert.equal(result.exitCode, 1, result.lines.join('\n'));
  assert.match(result.lines.join('\n'), /previous source files restored/);
  assert.match(result.lines.join('\n'), /Installed source revision: unknown|not recorded/);
  assert.match(result.lines.join('\n'), /Last applied revision: not recorded/);
  assert.equal(fs.existsSync(path.join(root, 'runtime/source-manifest.json')), false);
  assert.equal(fs.existsSync(path.join(root, 'runtime/applied.json')), false);
  assert.equal(fs.existsSync(path.join(root, 'runtime/upgrade-pending.json')), false);
  assert.equal(fs.existsSync(path.join(root, 'upgrade.sh')), false);
  assert.equal(sha256File(path.join(root, 'install.sh')), sha256Buffer(spawnSync('git', ['-C', REPO_ROOT, 'show', '72b5876:install.sh'], { encoding: 'buffer' }).stdout));
  assert.equal(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), localReadme);
  assert.equal(fs.existsSync(path.join(root, 'release-manifest.json')), false);
  for (const [name, id] of Object.entries(oldIds)) {
    assert.equal(docker.inspectContainer(name).Id, id, `${name} restored`);
  }
  assertPreserved(fixture);
});

test('interrupted source switch leaves a recovery journal and external retry recovers and completes', async (t) => {
  const fixture = createProjectFixture(t, { commit: 'c271d72' });
  const { root, docker } = fixture;
  let crashed = false;
  const hooks = {
    async afterSourceWrite({ index }) {
      if (!crashed && index === 4) {
        crashed = true;
        const error = new Error('simulated source switch interruption');
        error.simulateCrash = true;
        throw error;
      }
    },
  };
  const first = await applyUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
    runtimeOptions: upgradeRuntimeOptions(),
    hooks,
    timeouts: upgradeTimeouts(),
  });
  assert.equal(first.exitCode, 3, first.lines.join('\n'));
  assert.match(first.lines.join('\n'), /INTERRUPTED/);
  assert.equal(fs.existsSync(path.join(root, 'runtime/upgrade-pending.json')), true);
  assert.equal(fs.existsSync(path.join(root, 'runtime/source-manifest.json')), false);
  const pending = JSON.parse(fs.readFileSync(path.join(root, 'runtime/upgrade-pending.json'), 'utf8'));
  assert.equal(pending.phase, 'prepared');
  assert.ok(pending.files.length > 0);
  assert.equal(loadAppliedState(root).appliedRevision, undefined);

  const blockedPlan = await planUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
  });
  assert.equal(blockedPlan.ok, false);
  assert.match(blockedPlan.text, /Interrupted upgrade .* is pending/);
  assert.match(blockedPlan.text, /Installed source revision: unknown/);
  assert.match(blockedPlan.text, /Last applied revision: not recorded/);
  const teamBlocked = await planTeam({
    repoRoot: root,
    docker,
    memberClient: fixture.client,
    options: parseTeamOptions([]),
  });
  assert.equal(teamBlocked.ok, false);
  assert.match(teamBlocked.blockers.join('\n'), /external source upgrade is pending/);

  const retry = await applyUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
    runtimeOptions: upgradeRuntimeOptions(),
    timeouts: upgradeTimeouts(),
  });
  assert.equal(retry.exitCode, 0, retry.lines.join('\n'));
  assert.match(retry.lines.join('\n'), /Previous source files restored/);
  assertManagedSourceMatches(root, CURRENT_RELEASE);
  assert.equal(readInstalledSourceManifest(root).revision.identifier, CURRENT_RELEASE.revision.identifier);
  assert.equal(loadAppliedState(root).appliedRevision.identifier, CURRENT_RELEASE.revision.identifier);
  assert.equal(fs.existsSync(path.join(root, 'runtime/upgrade-pending.json')), false);
  assertPreserved(fixture);
  assertPublishedWorkflow(root);
});

test('interrupted after full source switch reports installed vs applied revisions separately and retry completes', async (t) => {
  const fixture = createProjectFixture(t, { commit: 'c271d72' });
  const { root, docker } = fixture;
  let crashed = false;
  const hooks = {
    async afterSourceSwitch() {
      if (!crashed) {
        crashed = true;
        const error = new Error('simulated interruption before migration');
        error.simulateCrash = true;
        throw error;
      }
    },
  };
  const first = await applyUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
    runtimeOptions: upgradeRuntimeOptions(),
    hooks,
    timeouts: upgradeTimeouts(),
  });
  assert.equal(first.exitCode, 3, first.lines.join('\n'));
  assert.equal(readInstalledSourceManifest(root).revision.identifier, CURRENT_RELEASE.revision.identifier);
  assert.equal(loadAppliedState(root).appliedRevision, undefined);

  const plan = await planUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
  });
  assert.equal(plan.ok, false);
  assert.match(plan.text, /Installed source revision: factory-/);
  assert.match(plan.text, /Last applied revision: not recorded/);
  assert.match(plan.text, /Interrupted upgrade .* \(phase source-switched\)/);

  const retry = await applyUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
    runtimeOptions: upgradeRuntimeOptions(),
    timeouts: upgradeTimeouts(),
  });
  assert.equal(retry.exitCode, 0, retry.lines.join('\n'));
  assertManagedSourceMatches(root, CURRENT_RELEASE);
  assert.equal(loadAppliedState(root).appliedRevision.identifier, CURRENT_RELEASE.revision.identifier);
  assert.equal(fs.existsSync(path.join(root, 'runtime/upgrade-pending.json')), false);
});

test('post-commit interruption keeps committed source and retry finishes cleanup without Docker changes', async (t) => {
  const fixture = createProjectFixture(t, { commit: 'c271d72' });
  const { root, docker } = fixture;
  let crashed = false;
  const hooks = {
    async afterCommit() {
      if (!crashed) {
        crashed = true;
        const error = new Error('simulated crash after commit');
        error.simulateCrash = true;
        throw error;
      }
    },
  };
  const first = await applyUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
    runtimeOptions: upgradeRuntimeOptions(),
    hooks,
    timeouts: upgradeTimeouts(),
  });
  assert.equal(first.exitCode, 3, first.lines.join('\n'));
  assert.equal(readInstalledSourceManifest(root).revision.identifier, CURRENT_RELEASE.revision.identifier);
  assert.equal(loadAppliedState(root).appliedRevision.identifier, CURRENT_RELEASE.revision.identifier);
  const pending = JSON.parse(fs.readFileSync(path.join(root, 'runtime/upgrade-pending.json'), 'utf8'));
  assert.equal(pending.phase, 'committed');
  const ids = Object.fromEntries([...docker.containers.keys()].map((name) => [name, docker.inspectContainer(name).Id]));

  const retry = await applyUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
    runtimeOptions: upgradeRuntimeOptions(),
    timeouts: upgradeTimeouts(),
  });
  assert.equal(retry.exitCode, 0, retry.lines.join('\n'));
  assert.equal(fs.existsSync(path.join(root, 'runtime/upgrade-pending.json')), false);
  assertManagedSourceMatches(root, CURRENT_RELEASE);
  for (const [name, id] of Object.entries(ids)) {
    assert.equal(docker.inspectContainer(name).Id, id, `${name} unchanged on cleanup retry`);
  }
  const second = await planUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: createMemberClientStub(docker, loadAndValidateInputs(root)),
  });
  assert.equal(second.ok, true, second.text);
  assert.equal(second.noChanges, true, second.text);
});

test('verified source repair enables bootstrap retry for an interrupted first install', async (t) => {
  const fixture = createProjectFixture(t, { commit: 'c271d72' });
  const { root, docker } = fixture;
  const installationId = readInstallationId(root, { create: false });
  // Convert the installed fixture into a verified incomplete first-install state
  // (members exist, but the shared services were never created before the health gate).
  fs.rmSync(appliedStatePath(root), { force: true });
  fs.rmSync(path.join(root, 'members-map.yaml'), { force: true });
  docker.removeContainer('factory-ui');
  docker.removeContainer('factory-nginx');
  writeFile(root, 'members/dev/workspace/retained.txt', 'first install workspace kept\n');
  const inputs = loadAndValidateInputs(root);
  configureReview(inputs);
  recordBootstrap(root, docker, inputs, installationId);
  // Install source is old; source repair should replace it before the bootstrap retry.
  overlayLegacySource(root, 'c271d72');

  const plan = await planUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: createMemberClientStub(docker, inputs),
  });
  assert.equal(plan.ok, true, plan.text);
  assert.equal(plan.stateMode, 'bootstrap');
  assert.match(plan.text, /interrupted first install/i);
  assert.match(plan.text, /Installed source revision: unknown/);

  const oldFetch = globalThis.fetch;
  globalThis.fetch = installFetchStub(root);
  t.after(() => { globalThis.fetch = oldFetch; });
  const result = await applyUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: createMemberClientStub(docker, inputs),
    runtimeOptions: upgradeRuntimeOptions(),
    timeouts: upgradeTimeouts(),
  });
  assert.equal(result.exitCode, 0, result.lines.join('\n'));
  assertManagedSourceMatches(root, CURRENT_RELEASE);
  assert.equal(fs.existsSync(path.join(root, 'runtime/bootstrap.json')), false);
  assert.equal(loadAppliedState(root).generation, 1);
  assert.equal(loadAppliedState(root).appliedRevision.identifier, CURRENT_RELEASE.revision.identifier);
  assert.equal(fs.readFileSync(path.join(root, 'members/dev/workspace/retained.txt'), 'utf8'), 'first install workspace kept\n');
  assert.equal(docker.inspectContainer('factory-dev').State.Running, true);
  assert.equal(docker.inspectContainer('factory-qa').State.Running, true);
  assertPublishedWorkflow(root);
});

test('routine team apply preserves the applied source revision recorded by upgrade', async (t) => {
  const fixture = createProjectFixture(t, { commit: 'c271d72', customRoleOverride: false });
  const { root, docker } = fixture;
  const upgraded = await applyUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
    runtimeOptions: upgradeRuntimeOptions(),
    timeouts: upgradeTimeouts(),
  });
  assert.equal(upgraded.exitCode, 0, upgraded.lines.join('\n'));
  const before = loadAppliedState(root);
  assert.equal(before.appliedRevision.identifier, CURRENT_RELEASE.revision.identifier);
  assert.ok(before.generation >= 1);

  writeFile(root, 'roles/dev.md', '# Developer\n\nBuild and verify the product.\n');
  const options = parseTeamOptions([]);
  const plan = await planTeam({
    repoRoot: root,
    docker,
    memberClient: createMemberClientStub(docker, loadAndValidateInputs(root)),
    options,
  });
  assert.equal(plan.ok, true, formatPlan(plan));
  const result = await applyTeam({
    repoRoot: root,
    docker,
    memberClient: createMemberClientStub(docker, loadAndValidateInputs(root)),
    options: defaultProbeOptions({ timeouts: { drainPollMs: 10, healthMs: 1000, controlMs: 1000, gatewayProbeMs: 500, uiProbeMs: 500, stopTimeoutSeconds: 1 } }),
    timeouts: upgradeTimeouts(),
  });
  assert.equal(result.exitCode, 0, result.lines.join('\n'));
  const after = loadAppliedState(root);
  assert.equal(after.generation, before.generation + 1);
  assert.deepEqual(after.appliedRevision, before.appliedRevision);
  assert.equal(after.appliedRevision.identifier, CURRENT_RELEASE.revision.identifier);
});

test('active writer lock and conflicting pending operations block upgrade without source writes', async (t) => {
  const fixture = createProjectFixture(t, { commit: 'c271d72' });
  const { root, docker } = fixture;
  const lock = acquireLock(root, {
    owner: 'another-writer',
    operationId: 'op-lock-conflict',
    command: 'apply',
  });
  const before = snapshotTree(root);
  const lockedPlan = await planUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
  });
  assert.equal(lockedPlan.ok, false);
  assert.match(lockedPlan.text, /Another operation is in progress|lock is held|writer is active/i);
  const lockedApply = await applyUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
    runtimeOptions: upgradeRuntimeOptions(),
    timeouts: upgradeTimeouts(),
  });
  assert.equal(lockedApply.exitCode, 2, lockedApply.lines.join('\n'));
  assert.match(lockedApply.lines.join('\n'), /lock/i);
  assert.deepEqual(snapshotTree(root), before);
  lock.release();

  savePendingState(root, {
    schemaVersion: 1,
    operationId: 'op-pending-conflict',
    phase: 'preflight',
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    expected: {},
    affectedRoutes: [],
    actions: [],
    rollback: {},
  });
  const pendingPlan = await planUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
  });
  assert.equal(pendingPlan.ok, false);
  assert.match(pendingPlan.text, /interrupted operation|pending/i);
  const pendingApply = await applyUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
    runtimeOptions: upgradeRuntimeOptions(),
    timeouts: upgradeTimeouts(),
  });
  assert.equal(pendingApply.exitCode, 2, pendingApply.lines.join('\n'));
  assert.match(pendingApply.lines.join('\n'), /team\.sh recover|pending/i);
  assert.equal(fs.existsSync(path.join(root, 'runtime/source-manifest.json')), false);
  assert.equal(fs.existsSync(path.join(root, 'upgrade.sh')), false);
  assert.equal(fs.existsSync(path.join(root, 'runtime/upgrade-pending.json')), false);
});

test('upgrade.sh CLI validates options and staged release help path', (t) => {
  const help = spawnSync('bash', [path.join(REPO_ROOT, 'upgrade.sh'), '--help'], {
    cwd: path.dirname(REPO_ROOT),
    encoding: 'utf8',
  });
  assert.equal(help.status, 0, `${help.stdout}${help.stderr}`);
  assert.match(help.stdout, /Usage: \.\/upgrade\.sh --target/);

  const invalid = spawnSync(
    'bash',
    [path.join(REPO_ROOT, 'upgrade.sh'), '--target', '/tmp/not-used', '--plan', '--apply', '--drain-timeout', '0'],
    { cwd: path.dirname(REPO_ROOT), encoding: 'utf8' },
  );
  assert.equal(invalid.status, 2, `${invalid.stdout}${invalid.stderr}`);
  assert.match(`${invalid.stdout}${invalid.stderr}`, /exactly one of --plan or --apply|positive integer/);
});

function copyReleaseWithChange(t, relative = 'README.md', suffix = '\nNew release source.\n') {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-upgrade-alt-release-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  for (const entry of CURRENT_RELEASE.files) {
    const target = path.join(tempRoot, ...entry.path.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, ...entry.path.split('/')), target);
    fs.chmodSync(target, entry.mode);
  }
  const changed = path.join(tempRoot, ...relative.split('/'));
  fs.appendFileSync(changed, suffix);
  const manifest = buildReleaseManifest(tempRoot, {
    releaseId: null,
    commit: null,
    sourceModified: false,
    knownReleases: CURRENT_RELEASE.manifest.knownReleases,
  });
  fs.writeFileSync(path.join(tempRoot, 'release-manifest.json'), serializeReleaseManifest(manifest));
  return tempRoot;
}

function writeCorruptedProtectedJournal(root) {
  const pendingFile = path.join(root, 'runtime/upgrade-pending.json');
  const journal = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));
  journal.files.push(
    { path: '.env', existed: false },
    { path: 'members/qa/workspace/project.txt', existed: false },
    { path: 'roles/dev.md', existed: false },
  );
  fs.writeFileSync(pendingFile, `${JSON.stringify(journal, null, 2)}\n`, { mode: 0o600 });
  return journal;
}

test('wrong retry release is refused on an interrupted committed upgrade without mutations', async (t) => {
  const fixture = createProjectFixture(t, { commit: 'c271d72' });
  const { root, docker } = fixture;
  let crashed = false;
  const hooks = {
    async afterCommit() {
      if (!crashed) {
        crashed = true;
        const error = new Error('simulated committed crash');
        error.simulateCrash = true;
        throw error;
      }
    },
  };
  const first = await applyUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
    runtimeOptions: upgradeRuntimeOptions(),
    hooks,
    timeouts: upgradeTimeouts(),
  });
  assert.equal(first.exitCode, 3, first.lines.join('\n'));
  assert.equal(readInstalledSourceManifest(root).revision.identifier, CURRENT_RELEASE.revision.identifier);
  assert.equal(loadAppliedState(root).appliedRevision.identifier, CURRENT_RELEASE.revision.identifier);
  const before = snapshotTree(root);
  const journalBefore = fs.readFileSync(path.join(root, 'runtime/upgrade-pending.json'), 'utf8');
  const wrongRelease = copyReleaseWithChange(t);

  const retry = await applyUpgrade({
    target: root,
    releaseRoot: wrongRelease,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
    runtimeOptions: upgradeRuntimeOptions(),
    timeouts: upgradeTimeouts(),
  });
  assert.equal(retry.exitCode, 2, retry.lines.join('\n'));
  assert.match(retry.lines.join('\n'), /journal was created for release .* not the retry release/);
  assert.deepEqual(snapshotTree(root), before);
  assert.equal(fs.readFileSync(path.join(root, 'runtime/upgrade-pending.json'), 'utf8'), journalBefore);
  assert.equal(loadAppliedState(root).appliedRevision.identifier, CURRENT_RELEASE.revision.identifier);
  assert.equal(readInstalledSourceManifest(root).revision.identifier, CURRENT_RELEASE.revision.identifier);
});

test('pending installer operation from another operation blocks upgrade recovery without mutations', async (t) => {
  const fixture = createProjectFixture(t, { commit: 'c271d72' });
  const { root, docker } = fixture;
  let crashed = false;
  const hooks = {
    async afterSourceSwitch() {
      if (!crashed) {
        crashed = true;
        const error = new Error('simulated pre-migration crash');
        error.simulateCrash = true;
        throw error;
      }
    },
  };
  const first = await applyUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
    runtimeOptions: upgradeRuntimeOptions(),
    hooks,
    timeouts: upgradeTimeouts(),
  });
  assert.equal(first.exitCode, 3, first.lines.join('\n'));
  assert.equal(readInstalledSourceManifest(root).revision.identifier, CURRENT_RELEASE.revision.identifier);
  savePendingState(root, {
    schemaVersion: 1,
    operationId: 'op-other-operation',
    phase: 'preflight',
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    expected: {},
    affectedRoutes: [],
    actions: [],
    rollback: {},
  });
  const before = snapshotTree(root);
  const retry = await applyUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
    runtimeOptions: upgradeRuntimeOptions(),
    timeouts: upgradeTimeouts(),
  });
  assert.equal(retry.exitCode, 2, retry.lines.join('\n'));
  assert.match(retry.lines.join('\n'), /does not belong to upgrade operation/);
  assert.deepEqual(snapshotTree(root), before);
  assert.equal(fs.existsSync(path.join(root, 'runtime/pending.json')), true);
  assert.equal(fs.existsSync(path.join(root, 'runtime/upgrade-pending.json')), true);
  assert.equal(readInstalledSourceManifest(root).revision.identifier, CURRENT_RELEASE.revision.identifier);
});

test('corrupted journal with protected paths is rejected before any restore or cleanup', async (t) => {
  const fixture = createProjectFixture(t, { commit: 'c271d72' });
  const { root, docker } = fixture;
  let crashed = false;
  const hooks = {
    async afterSourceSwitch() {
      if (!crashed) {
        crashed = true;
        const error = new Error('simulated pre-migration crash');
        error.simulateCrash = true;
        throw error;
      }
    },
  };
  const first = await applyUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
    runtimeOptions: upgradeRuntimeOptions(),
    hooks,
    timeouts: upgradeTimeouts(),
  });
  assert.equal(first.exitCode, 3, first.lines.join('\n'));
  writeCorruptedProtectedJournal(root);
  const before = snapshotTree(root);
  const envBefore = fs.readFileSync(path.join(root, '.env'), 'utf8');
  const lessonBefore = fs.readFileSync(path.join(root, 'members/qa/workspace/project.txt'), 'utf8');
  const journalBefore = fs.readFileSync(path.join(root, 'runtime/upgrade-pending.json'), 'utf8');

  const retry = await applyUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
    runtimeOptions: upgradeRuntimeOptions(),
    timeouts: upgradeTimeouts(),
  });
  assert.equal(retry.exitCode, 2, retry.lines.join('\n'));
  assert.match(retry.lines.join('\n'), /outside this release's managed source\/metadata files/);
  assert.deepEqual(snapshotTree(root), before);
  assert.equal(fs.readFileSync(path.join(root, '.env'), 'utf8'), envBefore);
  assert.equal(fs.readFileSync(path.join(root, 'members/qa/workspace/project.txt'), 'utf8'), lessonBefore);
  assert.equal(fs.readFileSync(path.join(root, 'runtime/upgrade-pending.json'), 'utf8'), journalBefore);
  assert.equal(readInstalledSourceManifest(root).revision.identifier, CURRENT_RELEASE.revision.identifier);
});

test('symlinked backup parent and corrupted backups or phases reject journal before recovery', async (t) => {
  const makeCrashedFixture = async () => {
    const fixture = createProjectFixture(t, { commit: 'c271d72' });
    let crashed = false;
    const hooks = {
      async afterSourceSwitch() {
        if (!crashed) {
          crashed = true;
          const error = new Error('simulated pre-migration crash');
          error.simulateCrash = true;
          throw error;
        }
      },
    };
    const first = await applyUpgrade({
      target: fixture.root,
      releaseRoot: REPO_ROOT,
      options: parseTeamOptions([]),
      docker: fixture.docker,
      memberClient: fixture.client,
      runtimeOptions: upgradeRuntimeOptions(),
      hooks,
      timeouts: upgradeTimeouts(),
    });
    assert.equal(first.exitCode, 3, first.lines.join('\n'));
    return fixture;
  };

  // Symlinked operation backup directory must be rejected without reading backups.
  {
    const fixture = await makeCrashedFixture();
    const { root, docker } = fixture;
    const pending = JSON.parse(fs.readFileSync(path.join(root, 'runtime/upgrade-pending.json'), 'utf8'));
    const opDir = path.join(root, 'runtime/upgrade', pending.operationId);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-upgrade-backup-link-'));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    fs.cpSync(path.join(opDir, 'files'), path.join(outside, 'files'), { recursive: true });
    fs.rmSync(path.join(opDir, 'files'), { recursive: true, force: true });
    fs.symlinkSync(path.join(outside, 'files'), path.join(opDir, 'files'));
    const before = snapshotTree(root);
    const sourceBefore = fs.readFileSync(path.join(root, 'runtime/source-manifest.json'), 'utf8');
    const retry = await applyUpgrade({
      target: root,
      releaseRoot: REPO_ROOT,
      options: parseTeamOptions([]),
      docker,
      memberClient: fixture.client,
      runtimeOptions: upgradeRuntimeOptions(),
      timeouts: upgradeTimeouts(),
    });
    assert.equal(retry.exitCode, 2, retry.lines.join('\n'));
    assert.match(retry.lines.join('\n'), /operation directory .* symbolic link/);
    assert.deepEqual(snapshotTree(root), before);
    assert.equal(fs.readFileSync(path.join(root, 'runtime/source-manifest.json'), 'utf8'), sourceBefore);
    assert.equal(fs.existsSync(path.join(root, 'runtime/upgrade-pending.json')), true);
  }

  // Corrupted backup checksum and phase are rejected before restore.
  for (const kind of ['checksum', 'phase']) {
    const fixture = await makeCrashedFixture();
    const { root, docker } = fixture;
    const pendingFile = path.join(root, 'runtime/upgrade-pending.json');
    const journal = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));
    if (kind === 'phase') {
      journal.phase = 'invented-phase';
    } else {
      const backed = journal.files.find((entry) => entry.existed === true);
      const backupPath = path.join(root, 'runtime/upgrade', journal.operationId, ...backed.backup.split('/'));
      fs.appendFileSync(backupPath, 'corruption');
    }
    fs.writeFileSync(pendingFile, `${JSON.stringify(journal, null, 2)}\n`, { mode: 0o600 });
    const before = snapshotTree(root);
    const retry = await applyUpgrade({
      target: root,
      releaseRoot: REPO_ROOT,
      options: parseTeamOptions([]),
      docker,
      memberClient: fixture.client,
      runtimeOptions: upgradeRuntimeOptions(),
      timeouts: upgradeTimeouts(),
    });
    assert.equal(retry.exitCode, 2, retry.lines.join('\n'));
    assert.match(retry.lines.join('\n'), kind === 'phase' ? /Invalid upgrade journal phase/ : /backup checksum mismatch|Invalid upgrade journal backup/);
    assert.deepEqual(snapshotTree(root), before);
    assert.equal(fs.existsSync(pendingFile), true);
    assert.equal(readInstalledSourceManifest(root).revision.identifier, CURRENT_RELEASE.revision.identifier);
  }
});

test('preexisting matching appliedRevision is not proof that a crashed upgrade committed', async (t) => {
  const fixture = createProjectFixture(t, { commit: 'c271d72' });
  const { root, docker } = fixture;
  let crashed = false;
  const hooks = {
    async afterSourceSwitch() {
      if (!crashed) {
        crashed = true;
        const error = new Error('simulated pre-migration crash');
        error.simulateCrash = true;
        throw error;
      }
    },
  };
  const first = await applyUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
    runtimeOptions: upgradeRuntimeOptions(),
    hooks,
    timeouts: upgradeTimeouts(),
  });
  assert.equal(first.exitCode, 3, first.lines.join('\n'));
  // Simulate a target that already recorded this exact release revision before
  // this operation began; only generation advancement can prove this op committed.
  const appliedBefore = loadAppliedState(root);
  const journalBefore = JSON.parse(fs.readFileSync(path.join(root, 'runtime/upgrade-pending.json'), 'utf8'));
  assert.equal(journalBefore.phase, 'source-switched');
  assert.equal(appliedBefore.generation, journalBefore.previousGeneration);
  saveAppliedState(root, { ...appliedBefore, appliedRevision: CURRENT_RELEASE.revision });

  const retry = await applyUpgrade({
    target: root,
    releaseRoot: REPO_ROOT,
    options: parseTeamOptions([]),
    docker,
    memberClient: fixture.client,
    runtimeOptions: upgradeRuntimeOptions(),
    timeouts: upgradeTimeouts(),
  });
  assert.equal(retry.exitCode, 0, retry.lines.join('\n'));
  assert.match(retry.lines.join('\n'), /Previous source files restored; continuing with a fresh upgrade plan\./);
  assert.equal(fs.existsSync(path.join(root, 'runtime/upgrade-pending.json')), false);
  assertManagedSourceMatches(root, CURRENT_RELEASE);
  assert.equal(readInstalledSourceManifest(root).revision.identifier, CURRENT_RELEASE.revision.identifier);
  assert.equal(loadAppliedState(root).appliedRevision.identifier, CURRENT_RELEASE.revision.identifier);
});
