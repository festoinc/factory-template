import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  computeMemberSpecHash,
  extractDockerfileParentProfiles,
  loadAndValidateInputs,
  resolveCustomMemberDockerfile,
} from './config.mjs';
import { DockerClient } from './docker.mjs';
import { ConfigError, DockerError, InstallError } from './errors.mjs';
import { generateMembersMapYaml } from './generators.mjs';
import {
  CUSTOM_IMAGE_PROBE_SCRIPT,
  preflightCustomImages,
  reconcileMembers,
  resolveMemberImages,
} from './install.mjs';
import { buildUiSnapshot } from './ui.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function writeFile(root, relative, content) {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
  return target;
}

function createRepo(t, membersYaml, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-phase12-'));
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
  for (const [relative, content] of Object.entries(files)) {
    writeFile(root, relative, content);
  }
  return root;
}

const CUSTOM_DEBIAN_MEMBERS = `  qa-member:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    image: custom
    dockerfile: images/qa/Dockerfile
    playwright: true
`;

const DOCKERFILE_DEBIAN = `FROM team-member:debian-full
RUN apt-get update && apt-get install -y --no-install-recommends python3 \\
    && rm -rf /var/lib/apt/lists/*
`;

function customRoot(t, dockerfile = DOCKERFILE_DEBIAN, extraFiles = {}) {
  return createRepo(t, CUSTOM_DEBIAN_MEMBERS, {
    'images/qa/Dockerfile': dockerfile,
    ...extraFiles,
  });
}

function expectConfigError(root, pattern) {
  assert.throws(() => loadAndValidateInputs(root), (err) => {
    assert.ok(err instanceof ConfigError, `expected ConfigError, got ${err && err.name}: ${err && err.message}`);
    assert.match(err.message, pattern);
    return true;
  });
}

test('custom image config resolves its recipe/context, manager profile and sanitized dashboard snapshot', (t) => {
  const secretRecipeMarker = 'CUSTOM_DOCKERFILE_SECRET_MARKER';
  const dockerfile = `${DOCKERFILE_DEBIAN}# ${secretRecipeMarker}\n`;
  const root = customRoot(t, dockerfile);
  const inputs = loadAndValidateInputs(root);
  const qa = inputs.members.find((member) => member.route === 'qa-member');
  assert.equal(qa.image, 'custom');
  assert.equal(qa.imageProfile, 'custom');
  assert.equal(qa.imageTag, `team-member:custom-${crypto.createHash('sha256').update(`images/qa\0${crypto.createHash('sha256').update(dockerfile).digest('hex')}`).digest('hex')}`);
  assert.equal(qa.dockerfile, 'images/qa/Dockerfile');
  assert.equal(qa.dockerfileAbs, path.join(root, 'images', 'qa', 'Dockerfile'));
  assert.equal(qa.contextDir, path.join(root, 'images', 'qa'));
  assert.deepEqual(qa.customParentProfiles, ['debian-full']);

  const map = generateMembersMapYaml(inputs);
  assert.match(map, /qa-member:/);
  assert.match(map, /image: custom/);
  assert.ok(!map.includes(secretRecipeMarker));

  const snapshot = buildUiSnapshot(inputs, { flow: { name: null, description: null, stages: [] } });
  const configText = snapshot.files.get('config.json');
  const config = JSON.parse(configText);
  const memberConfig = config.members.find((member) => member.route === 'qa-member');
  assert.equal(memberConfig.image, 'custom');
  assert.ok(!configText.includes(secretRecipeMarker));
  assert.ok(!configText.includes('images/qa'));
  assert.ok(!configText.includes('provider-secret-value'));
  assert.ok(!configText.includes('member-secret-token'));
  assert.ok(!configText.includes('test-pass'));
  assert.equal(snapshot.members.find((member) => member.route === 'qa-member').image, 'custom');
});

test('standard profiles remain usable without any images directory', (t) => {
  const root = createRepo(t, `  dev-member:
    model: claude-sonnet-4-6
    instruction_file: roles/dev.md
`);
  assert.equal(fs.existsSync(path.join(root, 'images')), false);
  const inputs = loadAndValidateInputs(root);
  const dev = inputs.members[0];
  assert.equal(dev.imageProfile, 'default');
  const builds = [];
  const images = resolveMemberImages(
    {
      buildImage(tag, contextDir, buildArgs) {
        builds.push({ tag, contextDir, buildArgs });
      },
      imageId() {
        return 'sha256:local';
      },
    },
    inputs,
    path.join(root, 'docker', 'team-member'),
  );
  assert.equal(builds.length, 1);
  assert.equal(builds[0].tag, 'team-member:local');
  assert.equal(images.get('default').imageId, 'sha256:local');
  assert.equal(fs.existsSync(path.join(root, 'images')), false);
});

test('custom dockerfile is required only with image: custom and reports member path', (t) => {
  const root = customRoot(t);
  const original = fs.readFileSync(path.join(root, 'global_config.yaml'), 'utf8');

  fs.writeFileSync(
    path.join(root, 'global_config.yaml'),
    original.replace('    dockerfile: images/qa/Dockerfile\n', ''),
    'utf8',
  );
  expectConfigError(root, /members\.qa-member\.dockerfile.*required when members\.qa-member\.image is custom/);

  for (const imageValue of ['default', 'debian-full']) {
    const config = original.replace('    image: custom', `    image: ${imageValue}`);
    assert.notEqual(config, original);
    fs.writeFileSync(path.join(root, 'global_config.yaml'), config, 'utf8');
    expectConfigError(root, /members\.qa-member\.dockerfile is only allowed when members\.qa-member\.image is custom/);
  }

  const omittedImage = original.replace('    image: custom\n', '');
  fs.writeFileSync(path.join(root, 'global_config.yaml'), omittedImage, 'utf8');
  expectConfigError(root, /members\.qa-member\.dockerfile is only allowed/);
});

test('custom dockerfile path validation rejects absolute, traversal, missing, nonregular and escaping paths', (t) => {
  const cases = [
    ['/tmp/Dockerfile', /must be relative to the factory home/],
    ['../outside/Dockerfile', /must not contain "\.\."/],
    ['images/../secret/Dockerfile', /must not contain "\.\."/],
    ['images/qa/../../Dockerfile', /must not contain "\.\."/],
    ['roles/Dockerfile', /dedicated subdirectory under images/],
    ['images/Dockerfile', /dedicated subdirectory under images/],
    ['images/qa/missing/Dockerfile', /does not exist/],
    ['images/qa', /dedicated subdirectory under images/],
    ['images/qa/NotAFile', /must be a regular file/],
  ];
  for (const [dockerfilePath, pattern] of cases) {
    const root = customRoot(t);
    if (dockerfilePath === 'images/qa/NotAFile') {
      fs.mkdirSync(path.join(root, 'images', 'qa', 'NotAFile'), { recursive: true });
    }
    const configPath = path.join(root, 'global_config.yaml');
    fs.writeFileSync(
      configPath,
      fs.readFileSync(configPath, 'utf8').replace('images/qa/Dockerfile', dockerfilePath),
      'utf8',
    );
    expectConfigError(root, pattern);
  }

  const symlinkRoot = customRoot(t);
  writeFile(symlinkRoot, 'outside-secret.txt', 'not a dockerfile');
  fs.symlinkSync(
    path.join(symlinkRoot, 'outside-secret.txt'),
    path.join(symlinkRoot, 'images', 'qa', 'EscapeDockerfile'),
  );
  const symlinkConfig = path.join(symlinkRoot, 'global_config.yaml');
  fs.writeFileSync(
    symlinkConfig,
    fs.readFileSync(symlinkConfig, 'utf8').replace('images/qa/Dockerfile', 'images/qa/EscapeDockerfile'),
    'utf8',
  );
  expectConfigError(symlinkRoot, /escapes its build context/);

  const contextRoot = customRoot(t);
  fs.mkdirSync(path.join(contextRoot, 'outside-context'), { recursive: true });
  writeFile(contextRoot, 'outside-context/Dockerfile', 'FROM team-member:local\n');
  fs.symlinkSync(
    path.join(contextRoot, 'outside-context'),
    path.join(contextRoot, 'images', 'escape'),
  );
  const contextConfig = path.join(contextRoot, 'global_config.yaml');
  fs.writeFileSync(
    contextConfig,
    fs.readFileSync(contextConfig, 'utf8').replace('images/qa/Dockerfile', 'images/escape/Dockerfile'),
    'utf8',
  );
  expectConfigError(contextRoot, /build context escapes images/);

  const leakRoot = customRoot(t);
  fs.symlinkSync(path.join(leakRoot, '.env'), path.join(leakRoot, 'images', 'qa', 'leak'));
  expectConfigError(leakRoot, /symbolic link that escapes the context/);
});

test('Dockerfile parent profile scan handles flags, aliases and simple ARG substitution', () => {
  assert.deepEqual(
    extractDockerfileParentProfiles(
      [
        'ARG BASE=team-member:debian-full',
        'FROM --platform=linux/amd64 team-member:local AS local-parent',
        'FROM ${BASE} AS final',
      ].join('\n'),
    ),
    ['debian-full', 'default'],
  );
  assert.deepEqual(extractDockerfileParentProfiles('FROM node:24-bookworm\n'), []);
});

function buildClient(ids) {
  const builds = [];
  const resolveId = (tag) => (typeof ids === 'function' ? ids(tag) : ids[tag]);
  return {
    builds,
    client: {
      buildImage(tag, contextDir, options) {
        builds.push({
          tag,
          contextDir,
          buildArgs: options && options.buildArgs ? options.buildArgs : options,
          dockerfile: options && options.dockerfile,
        });
        if (typeof ids === 'function' && ids.failTag === tag) {
          throw new DockerError(`fake build failure for ${tag}`);
        }
        return 'built';
      },
      imageId(tag) {
        const id = resolveId(tag);
        if (!id) throw new Error(`unknown fake image tag ${tag}`);
        return id;
      },
    },
  };
}

test('shared custom recipes build once while different contexts build separately after parents', (t) => {
  const sharedRoot = createRepo(
    t,
    `  a:
    model: claude-sonnet-4-6
    instruction_file: roles/dev.md
    image: custom
    dockerfile: images/shared/Dockerfile
  b:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    image: custom
    dockerfile: images/shared/Dockerfile
`,
    { 'images/shared/Dockerfile': 'FROM team-member:local\nRUN echo shared\n' },
  );
  const sharedInputs = loadAndValidateInputs(sharedRoot);
  const [a, b] = sharedInputs.members;
  assert.equal(a.imageTag, b.imageTag);
  const sharedTag = a.imageTag;
  const sharedBuilder = buildClient({
    'team-member:local': 'sha256:local',
    [sharedTag]: 'sha256:shared',
  });
  const sharedImages = resolveMemberImages(
    sharedBuilder.client,
    sharedInputs,
    path.join(sharedRoot, 'docker', 'team-member'),
  );
  assert.deepEqual(
    sharedBuilder.builds.map((entry) => entry.tag),
    ['team-member:local', sharedTag],
  );
  const customBuild = sharedBuilder.builds[1];
  assert.equal(customBuild.contextDir, path.join(sharedRoot, 'images', 'shared'));
  assert.equal(customBuild.dockerfile, path.join(sharedRoot, 'images', 'shared', 'Dockerfile'));
  assert.equal(sharedImages.get(a.imageKey).imageId, 'sha256:shared');

  const contextRoot = createRepo(
    t,
    `  a:
    model: claude-sonnet-4-6
    instruction_file: roles/dev.md
    image: custom
    dockerfile: images/a/Dockerfile
  b:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    image: custom
    dockerfile: images/b/Dockerfile
`,
    {
      'images/a/Dockerfile': DOCKERFILE_DEBIAN,
      'images/b/Dockerfile': DOCKERFILE_DEBIAN,
    },
  );
  const contextInputs = loadAndValidateInputs(contextRoot);
  const [ca, cb] = contextInputs.members;
  assert.notEqual(ca.imageTag, cb.imageTag);
  const contextIds = {
    'team-member:debian-full': 'sha256:debian',
    [ca.imageTag]: 'sha256:ca',
    [cb.imageTag]: 'sha256:cb',
  };
  const contextBuilder = buildClient(contextIds);
  const contextImages = resolveMemberImages(
    contextBuilder.client,
    contextInputs,
    path.join(contextRoot, 'docker', 'team-member'),
  );
  assert.equal(contextBuilder.builds.length, 3);
  assert.equal(contextBuilder.builds[0].tag, 'team-member:debian-full');
  assert.deepEqual(
    contextBuilder.builds.slice(1).map((entry) => entry.contextDir).sort(),
    [path.join(contextRoot, 'images', 'a'), path.join(contextRoot, 'images', 'b')].sort(),
  );
  assert.equal(contextImages.get(`custom:${ca.imageTag}`).imageId, 'sha256:ca');
  assert.equal(contextImages.get(`custom:${cb.imageTag}`).imageId, 'sha256:cb');
});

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
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--name') {
        name = args[i + 1];
        i += 1;
      } else if (args[i] === '--label') {
        const [key, ...rest] = args[i + 1].split('=');
        labels[key] = rest.join('=');
        i += 1;
      } else if (args[i] === '-v' || args[i] === '-e') {
        i += 1;
      } else if (args[i] === '--network' || args[i] === '--restart' || args[i] === '--workdir') {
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
    });
    return `container-${name}`;
  }
}

test('reinstalling after a recipe or copied-input change updates only members using the changed image', (t) => {
  const root = createRepo(
    t,
    `  dev-member:
    model: claude-sonnet-4-6
    instruction_file: roles/dev.md
  a-member:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    image: custom
    dockerfile: images/a/Dockerfile
  b-member:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    image: custom
    dockerfile: images/b/Dockerfile
`,
    {
      'images/a/Dockerfile': 'FROM team-member:local\nCOPY tool-a /usr/local/bin/tool-a\n',
      'images/a/tool-a': '#!/bin/sh\necho a1\n',
      'images/b/Dockerfile': 'FROM team-member:local\nCOPY tool-b /usr/local/bin/tool-b\n',
      'images/b/tool-b': '#!/bin/sh\necho b1\n',
    },
  );
  const initialInputs = loadAndValidateInputs(root);
  const a = initialInputs.members.find((member) => member.route === 'a-member');
  const b = initialInputs.members.find((member) => member.route === 'b-member');
  const ids = {
    'team-member:local': 'sha256:local',
    'team-member:debian-full': 'sha256:debian',
    [a.imageTag]: 'sha256:a1',
    [b.imageTag]: 'sha256:b1',
  };
  const initialBuilder = buildClient(ids);
  const initialImages = resolveMemberImages(initialBuilder.client, initialInputs, '/ctx');
  const docker = new FakeDocker(ids);
  reconcileMembers(docker, initialInputs, initialImages);
  assert.equal(docker.containers.size, 3);
  const devId = docker.containers.get('factory-dev-member').Id;
  const bId = docker.containers.get('factory-b-member').Id;
  const initialRemoved = docker.removed.length;

  // Change only a copied build-context input: tag stays stable, image ID changes.
  writeFile(root, 'images/a/tool-a', '#!/bin/sh\necho a2\n');
  ids[a.imageTag] = 'sha256:a2';
  const inputChangedInputs = loadAndValidateInputs(root);
  const inputChangedBuilder = buildClient(ids);
  const inputChangedImages = resolveMemberImages(inputChangedBuilder.client, inputChangedInputs, '/ctx');
  reconcileMembers(docker, inputChangedInputs, inputChangedImages);
  assert.deepEqual(docker.removed.slice(initialRemoved), ['factory-a-member']);
  assert.equal(docker.containers.get('factory-dev-member').Id, devId);
  assert.equal(docker.containers.get('factory-b-member').Id, bId);
  assert.equal(docker.containers.get('factory-a-member').Image, 'sha256:a2');

  // Change b's Dockerfile recipe: only b is recreated; dev and a stay running.
  writeFile(
    root,
    'images/b/Dockerfile',
    'FROM team-member:local\nCOPY tool-b /usr/local/bin/tool-b\nRUN echo recipe-v2\n',
  );
  const recipeChangedInputs = loadAndValidateInputs(root);
  const updatedB = recipeChangedInputs.members.find((member) => member.route === 'b-member');
  assert.notEqual(updatedB.imageTag, b.imageTag);
  ids[updatedB.imageTag] = 'sha256:b2';
  const recipeChangedBuilder = buildClient(ids);
  const recipeChangedImages = resolveMemberImages(recipeChangedBuilder.client, recipeChangedInputs, '/ctx');
  const devBefore = docker.containers.get('factory-dev-member').Id;
  const aBefore = docker.containers.get('factory-a-member').Id;
  const removedBefore = docker.removed.length;
  reconcileMembers(docker, recipeChangedInputs, recipeChangedImages);
  assert.deepEqual(docker.removed.slice(removedBefore), ['factory-b-member']);
  assert.equal(docker.containers.get('factory-dev-member').Id, devBefore);
  assert.equal(docker.containers.get('factory-a-member').Id, aBefore);
  assert.equal(docker.containers.get('factory-b-member').Image, 'sha256:b2');
});

test('custom build failure occurs before any member is replaced', (t) => {
  const root = createRepo(t, `  dev-member:
    model: claude-sonnet-4-6
    instruction_file: roles/dev.md
  qa-member:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    image: custom
    dockerfile: images/qa/Dockerfile
`, { 'images/qa/Dockerfile': DOCKERFILE_DEBIAN });
  const inputs = loadAndValidateInputs(root);
  const qa = inputs.members.find((member) => member.route === 'qa-member');
  const ids = {
    'team-member:local': 'sha256:local',
    'team-member:debian-full': 'sha256:debian',
    [qa.imageTag]: 'sha256:qa',
  };
  const docker = new FakeDocker(ids);
  const existing = {
    Id: 'existing-qa',
    Name: '/factory-qa-member',
    Image: 'sha256:old-qa',
    Config: {
      Labels: {
        'factory.managed': 'true',
        'factory.role': 'member',
        'factory.route': 'qa-member',
        'factory.spec-hash': 'old',
      },
    },
    State: { Running: true, Status: 'running', Health: { Status: 'healthy' } },
  };
  docker.containers.set('factory-qa-member', existing);
  const failedBuilder = buildClient({
    ...ids,
    [qa.imageTag]: 'sha256:qa-new',
  });
  failedBuilder.client.buildImage = ((original) => (tag, contextDir, options) => {
    if (tag === qa.imageTag) throw new DockerError('fake custom build failed');
    return original(tag, contextDir, options);
  })(failedBuilder.client.buildImage);
  assert.throws(
    () => resolveMemberImages(failedBuilder.client, inputs, '/ctx'),
    /fake custom build failed/,
  );
  assert.equal(docker.containers.get('factory-qa-member'), existing);
  assert.equal(docker.calls.length, 0);
});

function goodImageInfo() {
  return {
    Config: {
      Entrypoint: ['/usr/local/bin/docker-entrypoint.sh'],
      Healthcheck: {
        Test: ['CMD-SHELL', 'curl -fsS "http://127.0.0.1:${PORT:-8080}/health" || exit 1'],
      },
      User: '',
    },
  };
}

function preflightSetup(t) {
  const root = customRoot(t);
  const inputs = loadAndValidateInputs(root);
  const qa = inputs.members.find((member) => member.route === 'qa-member');
  const images = new Map([
    [
      `custom:${qa.imageTag}`,
      {
        name: 'custom',
        profile: 'custom',
        tag: qa.imageTag,
        imageId: 'sha256:custom',
      },
    ],
  ]);
  return { inputs, qa, images };
}

test('custom image preflight rejects incompatible metadata and runtime probes with actionable errors', (t) => {
  const { inputs, qa, images } = preflightSetup(t);
  const cases = [
    [
      'missing entrypoint',
      { ...goodImageInfo(), Config: { ...goodImageInfo().Config, Entrypoint: ['/bin/sh'] } },
      { status: 0, stdout: '', stderr: '' },
      /entrypoint/,
    ],
    [
      'missing healthcheck',
      { ...goodImageInfo(), Config: { ...goodImageInfo().Config, Healthcheck: { Test: ['NONE'] } } },
      { status: 0, stdout: '', stderr: '' },
      /HEALTHCHECK/,
    ],
    [
      'healthcheck wrong endpoint',
      {
        ...goodImageInfo(),
        Config: {
          ...goodImageInfo().Config,
          Healthcheck: { Test: ['CMD-SHELL', 'curl -fsS http://127.0.0.1:8080/status'] },
        },
      },
      { status: 0, stdout: '', stderr: '' },
      /health endpoint/,
    ],
    [
      'incompatible user',
      { ...goodImageInfo(), Config: { ...goodImageInfo().Config, User: 'node' } },
      { status: 0, stdout: '', stderr: '' },
      /incompatible USER "node"/,
    ],
    [
      'wrong execution path with factory entrypoint as argument',
      {
        ...goodImageInfo(),
        Config: {
          ...goodImageInfo().Config,
          Entrypoint: ['/bin/echo', '/usr/local/bin/docker-entrypoint.sh'],
        },
      },
      { status: 0, stdout: '', stderr: '' },
      /entrypoint/,
    ],
    [
      'unrelated entrypoint sharing the basename',
      {
        ...goodImageInfo(),
        Config: {
          ...goodImageInfo().Config,
          Entrypoint: ['/opt/docker-entrypoint.sh'],
        },
      },
      { status: 0, stdout: '', stderr: '' },
      /entrypoint/,
    ],
    [
      'probe Node version',
      goodImageInfo(),
      { status: 1, stdout: '', stderr: 'Node 24 is required (found 22.0.0)\n' },
      /Node 24 is required/,
    ],
    [
      'probe missing runtime file',
      goodImageInfo(),
      { status: 1, stdout: '', stderr: 'required runtime file is missing: /app/dist/worker.js\n' },
      /required runtime file is missing: \/app\/dist\/worker\.js/,
    ],
  ];

  for (const [label, info, probe, pattern] of cases) {
    const docker = {
      inspectImage() {
        return info;
      },
      probeImage() {
        return probe;
      },
    };
    assert.throws(
      () => preflightCustomImages(docker, inputs, images),
      (err) => {
        assert.ok(err instanceof InstallError, label);
        assert.match(err.message, pattern, label);
        assert.match(err.message, new RegExp(qa.imageTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        assert.match(err.message, /team-member:local or team-member:debian-full/);
        return true;
      },
      label,
    );
  }

  assert.throws(
    () =>
      preflightCustomImages(
        {
          inspectImage() {
            throw new DockerError('inspect failed');
          },
          probeImage() {
            return { status: 0, stdout: '', stderr: '' };
          },
        },
        inputs,
        images,
      ),
    /unable to inspect image: inspect failed/,
  );
});

test('failed custom preflight leaves existing running members untouched', (t) => {
  const { inputs, images } = preflightSetup(t);
  const docker = new FakeDocker({});
  const existing = {
    Id: 'existing-qa',
    Name: '/factory-qa-member',
    Image: 'sha256:old',
    Config: {
      Labels: {
        'factory.managed': 'true',
        'factory.role': 'member',
        'factory.route': 'qa-member',
        'factory.spec-hash': 'old',
      },
    },
    State: { Running: true, Status: 'running', Health: { Status: 'healthy' } },
  };
  docker.containers.set('factory-qa-member', existing);
  const callsBefore = docker.calls.length;
  const inspectDocker = {
    ...docker,
    inspectImage() {
      return { ...goodImageInfo(), Config: { ...goodImageInfo().Config, User: 'node' } };
    },
    probeImage() {
      return { status: 0, stdout: '', stderr: '' };
    },
  };
  assert.throws(() => preflightCustomImages(inspectDocker, inputs, images), /incompatible USER/);
  assert.equal(docker.containers.get('factory-qa-member'), existing);
  assert.equal(docker.containers.get('factory-qa-member').State.Running, true);
  assert.equal(docker.calls.length, callsBefore);
});

test('wrong entrypoint startup command is rejected before replacing any running member', (t) => {
  for (const entrypoint of [
    ['/bin/echo', '/usr/local/bin/docker-entrypoint.sh'],
    ['/opt/docker-entrypoint.sh'],
  ]) {
    const { inputs, images } = preflightSetup(t);
    const docker = new FakeDocker({});
    const existing = {
      Id: 'existing-qa',
      Name: '/factory-qa-member',
      Image: 'sha256:old',
      Config: {
        Labels: {
          'factory.managed': 'true',
          'factory.role': 'member',
          'factory.route': 'qa-member',
          'factory.spec-hash': 'old',
        },
      },
      State: { Running: true, Status: 'running', Health: { Status: 'healthy' } },
    };
    docker.containers.set('factory-qa-member', existing);
    const inspectDocker = {
      ...docker,
      inspectImage() {
        return {
          ...goodImageInfo(),
          Config: { ...goodImageInfo().Config, Entrypoint: entrypoint },
        };
      },
      probeImage() {
        return { status: 0, stdout: '', stderr: '' };
      },
    };
    assert.throws(
      () => preflightCustomImages(inspectDocker, inputs, images),
      /factory entrypoint executable \/usr\/local\/bin\/docker-entrypoint\.sh/,
    );
    assert.equal(docker.containers.get('factory-qa-member'), existing);
    assert.equal(docker.containers.get('factory-qa-member').State.Running, true);
    assert.equal(docker.calls.length, 0);
  }
});

test('custom preflight passes a compatible image and Docker probe avoids credentials, mounts and network', (t) => {
  const { inputs, qa, images } = preflightSetup(t);
  const probed = [];
  const groups = preflightCustomImages(
    {
      inspectImage(tag) {
        assert.equal(tag, qa.imageTag);
        return goodImageInfo();
      },
      probeImage(tag, script) {
        probed.push({ tag, script });
        return { status: 0, stdout: '', stderr: '' };
      },
    },
    inputs,
    images,
  );
  assert.equal(groups.size, 1);
  assert.equal(probed.length, 1);
  assert.equal(probed[0].tag, qa.imageTag);
  assert.match(probed[0].script, /process\.versions\.node/);
  assert.match(probed[0].script, /\/app\/dist\/server\.js/);

  class CaptureDocker extends DockerClient {
    constructor() {
      super();
      this.commands = [];
    }
    run(args) {
      this.commands.push(args);
      if (args[0] === 'image') {
        return { status: 0, stdout: JSON.stringify([goodImageInfo()]), stderr: '' };
      }
      if (args[0] === 'run') {
        return { status: 0, stdout: 'ok', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    }
  }
  const client = new CaptureDocker();
  const imageInfo = client.inspectImage(qa.imageTag);
  assert.equal(imageInfo.Config.User, '');
  const probe = client.probeImage(qa.imageTag, CUSTOM_IMAGE_PROBE_SCRIPT);
  assert.equal(probe.status, 0);
  const runArgs = client.commands.find((args) => args[0] === 'run');
  assert.ok(runArgs.includes('--rm'));
  assert.equal(runArgs[runArgs.indexOf('--network') + 1], 'none');
  assert.equal(runArgs[runArgs.indexOf('--entrypoint') + 1], '/bin/sh');
  assert.ok(!runArgs.includes('-v'));
  assert.ok(!runArgs.includes('--volume'));
  assert.ok(!runArgs.includes('-e'));
  assert.ok(!runArgs.includes('--env'));
  assert.ok(!runArgs.includes('--env-file'));
  assert.ok(!runArgs.includes('--privileged'));
  assert.ok(!runArgs.some((arg) => arg.includes('provider-secret') || arg.includes('member-secret')));
});

test('DockerClient buildImage passes custom dockerfile with context and keeps legacy build args stable', () => {
  class CaptureDocker extends DockerClient {
    constructor() {
      super();
      this.commands = [];
    }
    run(args) {
      this.commands.push(args);
      return { status: 0, stdout: 'built', stderr: '' };
    }
  }
  const docker = new CaptureDocker();
  docker.buildImage('team-member:custom-abc', '/ctx/images/qa', {
    dockerfile: '/ctx/images/qa/Dockerfile',
  });
  assert.deepEqual(docker.commands[0], [
    'build',
    '-f',
    '/ctx/images/qa/Dockerfile',
    '-t',
    'team-member:custom-abc',
    '/ctx/images/qa',
  ]);
  docker.buildImage('team-member:local', '/ctx/docker/team-member', {
    RUNTIME_IMAGE: 'node:24-bookworm-slim',
  });
  assert.deepEqual(docker.commands[1], [
    'build',
    '--build-arg',
    'RUNTIME_IMAGE=node:24-bookworm-slim',
    '-t',
    'team-member:local',
    '/ctx/docker/team-member',
  ]);
});

test('built-in image stays lightweight and Playwright dependencies remain conditional', () => {
  const dockerfile = fs.readFileSync(
    path.join(REPO_ROOT, 'docker', 'team-member', 'Dockerfile'),
    'utf8',
  );
  assert.doesNotMatch(dockerfile, /playwright\s+install(?:-deps|\s+--with-deps)/);
  assert.doesNotMatch(dockerfile, /playwright-deps\.ready/);
  const entrypoint = fs.readFileSync(
    path.join(REPO_ROOT, 'docker', 'team-member', 'docker-entrypoint.sh'),
    'utf8',
  );
  assert.match(entrypoint, /if \[\[ "\$\{PLAYWRIGHT\}" == "1" \]\]; then/);
  assert.match(entrypoint, /install --with-deps chromium/);
  assert.match(entrypoint, /install-deps chromium/);
  assert.match(entrypoint, /if \[\[ ! -f "\$\{PLAYWRIGHT_BROWSERS_PATH\}\/\.ready" \]\]; then/);
  assert.match(entrypoint, /if \[\[ ! -f "\$\{PLAYWRIGHT_DEPS_MARKER\}" \]\]; then/);
  assert.match(entrypoint, /else\n  unset PLAYWRIGHT_BROWSERS_PATH/);
});
