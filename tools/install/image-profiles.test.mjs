import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MEMBER_IMAGE_PROFILES,
  computeMemberSpecHash,
  loadAndValidateInputs,
} from './config.mjs';
import { DockerClient } from './docker.mjs';
import { ConfigError } from './errors.mjs';
import { generateMembersMapYaml } from './generators.mjs';
import { reconcileMembers, resolveMemberImages } from './install.mjs';

function writeFile(root, relative, content) {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
  return target;
}

function createRepo(t, membersYaml) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-phase11-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFile(
    root,
    '.env',
    [
      'PROVIDER_API_KEY=provider-secret-value',
      'MEMBER_API_TOKEN=member-secret-token',
      'UI_USER=test-user',
      'UI_PASS=test-pass',
      '',
    ].join('\n'),
  );
  writeFile(root, 'PROJECT.md', '# Project\n\nProject description.\n');
  writeFile(root, 'how_to_work_with_tasks.md', '# Tasks\n\nTask guide.\n');
  writeFile(root, 'roles/dev.md', 'Developer role instructions.\n');
  writeFile(root, 'roles/qa.md', 'QA role instructions.\n');
  writeFile(root, 'global_config.yaml', `provider: anthropic\nmembers:\n${membersYaml}`);
  return root;
}

const MIXED_MEMBERS = `  dev-member:
    model: claude-sonnet-4-6
    instruction_file: roles/dev.md
  qa-member:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    image: debian-full
    playwright: true
`;

const DEFAULT_MEMBERS = `  dev-member:
    model: claude-sonnet-4-6
    instruction_file: roles/dev.md
  qa-member:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    image: default
    playwright: true
`;

test('omitted image and explicit default load the same effective member spec and manager map', (t) => {
  const root = createRepo(t, DEFAULT_MEMBERS);
  const explicit = loadAndValidateInputs(root);
  const explicitMap = generateMembersMapYaml(explicit);

  writeFile(
    root,
    'global_config.yaml',
    `provider: anthropic\nmembers:\n${MIXED_MEMBERS.replace('    image: debian-full\n', '')}`,
  );
  const omitted = loadAndValidateInputs(root);
  const omittedMap = generateMembersMapYaml(omitted);

  assert.deepEqual(omitted.members, explicit.members);
  assert.equal(omittedMap, explicitMap);
  const qa = explicit.members.find((member) => member.route === 'qa-member');
  assert.equal(qa.image, 'default');
  assert.equal(qa.imageProfile, 'default');
  assert.equal(qa.imageTag, 'team-member:local');
  assert.equal(qa.imageRuntimeBase, 'node:24-bookworm-slim');
  assert.equal(
    computeMemberSpecHash(qa, 'sha256:image'),
    computeMemberSpecHash(
      { ...qa, image: undefined, imageProfile: undefined, imageTag: undefined },
      'sha256:image',
    ),
  );
  const mapDoc = explicitMap;
  assert.match(mapDoc, /qa-member:/);
  assert.match(mapDoc, /image: default/);
});

test('debian-full profile selects the bookworm runtime base and local tag', (t) => {
  const root = createRepo(t, MIXED_MEMBERS);
  const inputs = loadAndValidateInputs(root);
  const qa = inputs.members.find((member) => member.route === 'qa-member');
  const dev = inputs.members.find((member) => member.route === 'dev-member');
  assert.equal(qa.image, 'debian-full');
  assert.equal(qa.imageProfile, 'debian-full');
  assert.equal(qa.imageTag, 'team-member:debian-full');
  assert.equal(qa.imageRuntimeBase, 'node:24-bookworm');
  assert.equal(dev.imageProfile, 'default');
  assert.equal(dev.imageTag, MEMBER_IMAGE_PROFILES.default.tag);
  assert.match(generateMembersMapYaml(inputs), /image: debian-full/);
});

test('invalid image profiles fail validation with the member path', (t) => {
  const root = createRepo(t, MIXED_MEMBERS);
  const original = fs.readFileSync(path.join(root, 'global_config.yaml'), 'utf8');
  for (const [value, pattern] of [
    ['alpine', /members\.qa-member\.image.*default, debian-full/],
    ['', /members\.qa-member\.image/],
    ['   ', /members\.qa-member\.image/],
    ['[1, 2]', /members\.qa-member\.image/],
    ['{name: default}', /members\.qa-member\.image/],
    ['constructor', /members\.qa-member\.image/],
    ['toString', /members\.qa-member\.image/],
    ['__proto__', /members\.qa-member\.image/],
    ['hasOwnProperty', /members\.qa-member\.image/],
  ]) {
    const config = original.replace('image: debian-full', `image: ${value}`);
    assert.notEqual(config, original, `fixture must change for ${value}`);
    fs.writeFileSync(path.join(root, 'global_config.yaml'), config, 'utf8');
    assert.throws(() => loadAndValidateInputs(root), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.match(err.message, pattern);
      return true;
    });
  }
});

test('installer CLI rejects an unknown profile before invoking Docker', (t) => {
  const root = createRepo(t, MIXED_MEMBERS);
  const configPath = path.join(root, 'global_config.yaml');
  fs.writeFileSync(
    configPath,
    fs.readFileSync(configPath, 'utf8').replace('image: debian-full', 'image: unknown-profile'),
    'utf8',
  );

  const installSource = path.dirname(fileURLToPath(import.meta.url));
  const toolDir = path.join(root, 'tools', 'install');
  fs.mkdirSync(toolDir, { recursive: true });
  for (const entry of fs.readdirSync(installSource)) {
    if (!entry.endsWith('.mjs') || entry.endsWith('.test.mjs')) continue;
    fs.copyFileSync(path.join(installSource, entry), path.join(toolDir, entry));
  }
  fs.symlinkSync(
    path.join(installSource, 'node_modules'),
    path.join(toolDir, 'node_modules'),
    'dir',
  );

  const fakeBin = path.join(root, 'fake-bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  const marker = path.join(root, 'docker-was-called');
  const dockerPath = path.join(fakeBin, 'docker');
  fs.writeFileSync(dockerPath, `#!/usr/bin/env bash\nprintf called > '${marker}'\nexit 0\n`, {
    mode: 0o755,
  });

  const result = spawnSync(process.execPath, [path.join(toolDir, 'install.mjs')], {
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH || ''}` },
    encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}${result.stdout}`, /members\.qa-member\.image/);
  assert.equal(fs.existsSync(marker), false);
});

test('DockerClient buildImage passes explicit build arguments', () => {
  class CaptureDocker extends DockerClient {
    constructor() {
      super();
      this.commands = [];
    }
    run(args, options) {
      this.commands.push({ args, options });
      return { status: 0, stdout: 'built', stderr: '' };
    }
  }
  const docker = new CaptureDocker();
  docker.buildImage('team-member:debian-full', '/ctx', {
    RUNTIME_IMAGE: 'node:24-bookworm',
  });
  assert.deepEqual(docker.commands[0].args, [
    'build',
    '--build-arg',
    'RUNTIME_IMAGE=node:24-bookworm',
    '-t',
    'team-member:debian-full',
    '/ctx',
  ]);
  docker.buildImage('tag', 'context', { buildArgs: { Z: '2', A: '1' } });
  assert.deepEqual(docker.commands[1].args, [
    'build',
    '--build-arg',
    'A=1',
    '--build-arg',
    'Z=2',
    '-t',
    'tag',
    'context',
  ]);
  docker.buildImage('plain', 'context');
  assert.deepEqual(docker.commands[2].args, ['build', '-t', 'plain', 'context']);
});

function buildFakeImages(ids) {
  const builds = [];
  return {
    builds,
    client: {
      buildImage(tag, contextDir, buildArgs) {
        builds.push({ tag, contextDir, buildArgs });
        return 'built';
      },
      imageId(tag) {
        if (!ids[tag]) throw new Error(`unknown fake tag ${tag}`);
        return ids[tag];
      },
    },
  };
}

class FakeDocker {
  constructor(imageIds) {
    this.imageIds = imageIds;
    this.containers = new Map();
    this.calls = [];
    this.runs = [];
    this.removed = [];
    this.started = [];
  }

  listManagedContainers() {
    return [...this.containers.values()].filter(
      (container) => container.Config.Labels['factory.managed'] === 'true',
    );
  }

  inspectContainer(name) {
    return this.containers.get(name) || null;
  }

  removeContainer(nameOrId) {
    this.calls.push(['remove', nameOrId]);
    this.removed.push(nameOrId);
    for (const [name, container] of this.containers) {
      if (name === nameOrId || container.Id === nameOrId) {
        this.containers.delete(name);
        break;
      }
    }
  }

  startContainer(name) {
    this.calls.push(['start', name]);
    this.started.push(name);
    const container = this.containers.get(name);
    if (container) container.State.Running = true;
  }

  runDetached(args, env) {
    this.calls.push(['run', args]);
    this.runs.push({ args, env });
    let name = null;
    const labels = {};
    const mounts = [];
    const envKeys = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === '--name') {
        name = args[i + 1];
        i += 1;
      } else if (arg === '--label') {
        const [key, ...rest] = args[i + 1].split('=');
        labels[key] = rest.join('=');
        i += 1;
      } else if (arg === '-v') {
        mounts.push(args[i + 1]);
        i += 1;
      } else if (arg === '-e') {
        envKeys.push(args[i + 1]);
        i += 1;
      } else if (arg === '--network' || arg === '--restart' || arg === '--workdir') {
        i += 1;
      }
    }
    const tag = args[args.length - 1];
    const image = this.imageIds[tag] || tag;
    this.containers.set(name, {
      Id: `container-${name}`,
      Name: `/${name}`,
      Image: image,
      Config: { Labels: labels },
      State: { Running: true, Status: 'running', Health: { Status: 'healthy' } },
      mounts,
      envKeys,
    });
    return `container-${name}`;
  }
}

test('mixed profiles build each distinct image once and reconciliation updates only the changed member', (t) => {
  const root = createRepo(t, MIXED_MEMBERS);
  const initialInputs = loadAndValidateInputs(root);
  const imageIds = {
    'team-member:local': `sha256:${crypto.createHash('sha256').update('local').digest('hex')}`,
    'team-member:debian-full': `sha256:${crypto.createHash('sha256').update('debian').digest('hex')}`,
  };
  const { builds, client: buildClient } = buildFakeImages(imageIds);

  const initialImages = resolveMemberImages(
    buildClient,
    initialInputs,
    path.join(root, 'docker', 'team-member'),
  );
  assert.equal(builds.length, 2);
  assert.deepEqual(
    builds.map((entry) => entry.tag).sort(),
    ['team-member:debian-full', 'team-member:local'],
  );
  for (const build of builds) {
    assert.equal(build.contextDir, path.join(root, 'docker', 'team-member'));
    if (build.tag === 'team-member:local') {
      assert.deepEqual(build.buildArgs, { RUNTIME_IMAGE: 'node:24-bookworm-slim' });
    } else {
      assert.deepEqual(build.buildArgs, { RUNTIME_IMAGE: 'node:24-bookworm' });
    }
  }
  assert.deepEqual([...initialImages.keys()].sort(), ['debian-full', 'default']);
  assert.equal(initialImages.get('default').imageId, imageIds['team-member:local']);
  assert.equal(initialImages.get('debian-full').imageId, imageIds['team-member:debian-full']);

  const workspaceFile = writePersistentMemberFiles(root, 'qa-member');

  const docker = new FakeDocker(imageIds);
  reconcileMembers(docker, initialInputs, initialImages);
  assert.equal(docker.runs.length, 2);
  assert.equal(docker.containers.size, 2);
  const devContainer = docker.containers.get('factory-dev-member');
  const qaContainer = docker.containers.get('factory-qa-member');
  assert.equal(devContainer.Image, imageIds['team-member:local']);
  assert.equal(devContainer.Config.Labels['factory.image-profile'], 'default');
  assert.equal(devContainer.Config.Labels['factory.image-tag'], 'team-member:local');
  assert.equal(qaContainer.Image, imageIds['team-member:debian-full']);
  assert.equal(qaContainer.Config.Labels['factory.image-profile'], 'debian-full');
  assert.equal(qaContainer.Config.Labels['factory.image-tag'], 'team-member:debian-full');
  assert.equal(qaContainer.Config.Labels['factory.image'], imageIds['team-member:debian-full']);
  assert.ok(qaContainer.mounts.some((mount) => mount.endsWith(`${path.join(root, 'members', 'qa-member', 'workspace')}:/workspace:rw`)));
  assert.ok(qaContainer.mounts.some((mount) => mount.endsWith(`${path.join(root, 'members', 'qa-member', 'data')}:/data:rw`)));
  assert.ok(qaContainer.envKeys.includes('PLAYWRIGHT'));
  assert.ok(qaContainer.envKeys.includes('INSTRUCTION_FILE'));

  // Re-running with the same inputs and images keeps both running containers.
  const callsBeforeUnchanged = docker.calls.length;
  reconcileMembers(docker, initialInputs, initialImages);
  assert.equal(docker.calls.length, callsBeforeUnchanged);
  assert.equal(docker.removed.length, 0);
  assert.equal(docker.started.length, 0);
  assert.equal(docker.runs.length, 2);

  // Change only QA's profile. The developer stays running; QA is recreated with the
  // default tag/ID while its workspace, data, roles and lessons survive on disk.
  writeFile(root, 'global_config.yaml', `provider: anthropic\nmembers:\n${DEFAULT_MEMBERS}`);
  const updatedInputs = loadAndValidateInputs(root);
  const updatedBuilder = buildFakeImages(imageIds);
  const updatedImages = resolveMemberImages(updatedBuilder.client, updatedInputs, '/ctx');
  assert.equal(updatedBuilder.builds.length, 1);
  assert.equal(updatedBuilder.builds[0].tag, 'team-member:local');
  assert.equal(updatedInputs.members.find((m) => m.route === 'qa-member').imageProfile, 'default');

  const runsBeforeChange = docker.runs.length;
  reconcileMembers(docker, updatedInputs, updatedImages);
  assert.equal(docker.removed.length, 1);
  assert.equal(docker.removed[0], 'factory-qa-member');
  assert.equal(docker.runs.length, runsBeforeChange + 1);
  const newQa = docker.containers.get('factory-qa-member');
  assert.equal(newQa.Image, imageIds['team-member:local']);
  assert.equal(newQa.Config.Labels['factory.image-profile'], 'default');
  assert.equal(newQa.Config.Labels['factory.image-tag'], 'team-member:local');
  assert.equal(
    docker.containers.get('factory-dev-member').Id,
    devContainer.Id,
    'unchanged developer container identity must be preserved',
  );
  assert.equal(docker.containers.get('factory-dev-member').State.Running, true);
  assert.equal(
    docker.containers.get('factory-dev-member').Config.Labels['factory.spec-hash'],
    devContainer.Config.Labels['factory.spec-hash'],
  );
  assertPersistentMemberFilesUnchanged(workspaceFile);
});

function writePersistentMemberFiles(root, route) {
  const workspace = path.join(root, 'members', route, 'workspace', 'notes.txt');
  const dataDocs = path.join(root, 'members', route, 'data', 'docs', 'project.md');
  const dataAgents = path.join(root, 'members', route, 'data', 'pi-agent', 'AGENTS.md');
  const dataLessons = path.join(root, 'members', route, 'data', 'lessons.json');
  writeFile(root, path.relative(root, workspace), 'workspace work stays\n');
  writeFile(root, path.relative(root, dataDocs), 'custom per-member project copy\n');
  writeFile(root, path.relative(root, dataAgents), 'custom per-member role instructions\n');
  writeFile(root, path.relative(root, dataLessons), '["lesson one"]\n');
  return {
    workspace,
    dataDocs,
    dataAgents,
    dataLessons,
    contents: {
      workspace: 'workspace work stays\n',
      dataDocs: 'custom per-member project copy\n',
      dataAgents: 'custom per-member role instructions\n',
      dataLessons: '["lesson one"]\n',
    },
  };
}

function assertPersistentMemberFilesUnchanged(files) {
  assert.equal(fs.readFileSync(files.workspace, 'utf8'), files.contents.workspace);
  assert.equal(fs.readFileSync(files.dataDocs, 'utf8'), files.contents.dataDocs);
  assert.equal(fs.readFileSync(files.dataAgents, 'utf8'), files.contents.dataAgents);
  assert.equal(fs.readFileSync(files.dataLessons, 'utf8'), files.contents.dataLessons);
}

test('two members sharing one profile trigger one build and create with that profile', (t) => {
  const root = createRepo(t, DEFAULT_MEMBERS);
  const inputs = loadAndValidateInputs(root);
  const imageIds = { 'team-member:local': 'sha256:shared-local' };
  const { builds, client: buildClient } = buildFakeImages(imageIds);
  const images = resolveMemberImages(buildClient, inputs, '/ctx');
  assert.equal(builds.length, 1);
  assert.equal(builds[0].tag, 'team-member:local');
  const docker = new FakeDocker(imageIds);
  reconcileMembers(docker, inputs, images);
  assert.equal(docker.runs.length, 2);
  assert.equal(docker.containers.size, 2);
  for (const container of docker.containers.values()) {
    assert.equal(container.Image, 'sha256:shared-local');
    assert.equal(container.Config.Labels['factory.image-tag'], 'team-member:local');
  }
});
