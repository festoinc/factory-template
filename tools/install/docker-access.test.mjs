import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MEMBER_DOCKER_HOST,
  MEMBER_DOCKER_SOCKET_DIR,
  MEMBER_DOCKER_SOCKET_PATH,
  computeDockerCompanionSpecHash,
  computeMemberSpecHash,
  dockerCompanionNameForRoute,
  dockerRouteNetworkForRoute,
  loadAndValidateInputs,
  resolveMemberDockerAccess,
} from './config.mjs';
import { DockerClient } from './docker.mjs';
import { ConfigError, DockerError, InstallError } from './errors.mjs';
import { generateMembersMapYaml } from './generators.mjs';
import {
  DOCKER_COMPANION_IMAGE,
  buildDockerCompanionRunArgs,
  cleanupObsoleteDockerAccess,
  preflightDockerAccess,
  reconcileDockerAccess,
  reconcileMembers,
  resolveMemberImages,
  waitForDockerCompanion,
} from './install.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function writeFile(root, relative, content) {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
  return target;
}

function createRepo(t, membersYaml) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-phase13-'));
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

const DEBUG_MEMBERS = `  dev-member:
    model: claude-sonnet-4-6
    instruction_file: roles/dev.md
`;

const ISOLATED_QA_MEMBERS = `  dev-member:
    model: claude-sonnet-4-6
    instruction_file: roles/dev.md
  qa-member:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    image: debian-full
    docker_access: isolated
    playwright: true
`;

const DOCKER_IMAGE_IDS = {
  'team-member:local': 'sha256:local',
  'team-member:debian-full': 'sha256:debian',
  [DOCKER_COMPANION_IMAGE]: 'sha256:dind',
};

function buildFakeImages(ids = DOCKER_IMAGE_IDS) {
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

function resolveImages(inputs, root) {
  const builder = buildFakeImages();
  const images = resolveMemberImages(
    builder.client,
    inputs,
    path.join(root, 'docker', 'team-member'),
  );
  return { images, builds: builder.builds };
}

class FakeDocker {
  constructor(imageIds = DOCKER_IMAGE_IDS) {
    this.imageIds = imageIds;
    this.containers = new Map();
    this.networks = new Map();
    this.calls = [];
    this.runs = [];
    this.removed = [];
    this.started = [];
    this.removedNetworks = [];
    this.connected = [];
    this.ensureImageCalls = [];
    this.execCalls = [];
    this.probeHandler = null;
  }

  ensureImage(image) {
    this.calls.push(['ensureImage', image]);
    this.ensureImageCalls.push(image);
    if (!this.imageIds[image]) {
      throw new DockerError(`required image missing: ${image}`);
    }
    return this.imageIds[image];
  }

  listManagedContainers() {
    return [...this.containers.values()].filter(
      (container) => container.Config.Labels['factory.managed'] === 'true',
    );
  }

  inspectContainer(name) {
    return this.containers.get(name) || null;
  }

  inspectNetwork(name) {
    return this.networks.get(name) || null;
  }

  ensureNetwork(network, { labels = {} } = {}) {
    this.calls.push(['ensureNetwork', network, labels]);
    if (this.networks.has(network)) return false;
    this.networks.set(network, {
      Id: `network-${network}`,
      Name: network,
      Labels: { ...labels },
    });
    return true;
  }

  listManagedNetworks() {
    return [...this.networks.values()].filter(
      (network) =>
        network.Labels['factory.managed'] === 'true' &&
        network.Labels['factory.role'] === 'docker-network',
    );
  }

  removeNetwork(nameOrId) {
    this.calls.push(['removeNetwork', nameOrId]);
    this.removedNetworks.push(nameOrId);
    for (const [name, network] of this.networks) {
      if (name === nameOrId || network.Id === nameOrId) {
        this.networks.delete(name);
        break;
      }
    }
  }

  networkConnect(network, container, { alias } = {}) {
    this.calls.push(['networkConnect', network, container, alias]);
    this.connected.push({ network, container, alias });
    const networkInfo = this.networks.get(network);
    if (!networkInfo) throw new DockerError(`unknown fake network ${network}`);
    const entry = this.containers.get(container);
    if (!entry) throw new DockerError(`unknown fake container ${container}`);
    entry.networks[network] = { aliases: alias ? [alias] : [] };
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

  execResult(containerName, args, { allowFailure = false } = {}) {
    this.calls.push(['exec', containerName, args]);
    this.execCalls.push({ containerName, args });
    if (this.probeHandler) {
      return this.probeHandler(containerName, args, this.execCalls.length);
    }
    const container = this.containers.get(containerName);
    if (!container || container.State.Running !== true) {
      const result = { status: 1, stdout: '', stderr: 'container is not running' };
      if (!allowFailure) throw new DockerError(result.stderr);
      return result;
    }
    return { status: 0, stdout: '27.5.1\n', stderr: '' };
  }

  runDetached(args, env = {}) {
    this.calls.push(['run', args]);
    this.runs.push({ args, env });
    const valueOptions = new Set([
      '--name',
      '--network',
      '--network-alias',
      '--restart',
      '--label',
      '-v',
      '--volume',
      '-e',
      '--env',
      '--entrypoint',
      '-p',
      '--publish',
      '--workdir',
    ]);
    let name = null;
    let network = null;
    let networkAlias = null;
    let privileged = false;
    let entrypoint = null;
    const labels = {};
    const mounts = [];
    const envKeys = [];
    const options = [];
    let image = null;
    let commandArgs = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (image !== null) {
        commandArgs.push(arg);
        continue;
      }
      if (arg.startsWith('-')) {
        options.push(arg);
        if (arg === '--privileged') {
          privileged = true;
          continue;
        }
        if (valueOptions.has(arg)) {
          const value = args[i + 1];
          i += 1;
          if (arg === '--name') name = value;
          else if (arg === '--network') network = value;
          else if (arg === '--network-alias') networkAlias = value;
          else if (arg === '--entrypoint') entrypoint = value;
          else if (arg === '--label') {
            const [key, ...rest] = value.split('=');
            labels[key] = rest.join('=');
          } else if (arg === '-v' || arg === '--volume') mounts.push(value);
          else if (arg === '-e' || arg === '--env') envKeys.push(value);
        }
        continue;
      }
      image = arg;
    }
    const imageId = this.imageIds[image] || image;
    const container = {
      Id: `container-${name}`,
      Name: `/${name}`,
      Image: imageId,
      Config: { Labels: labels },
      State: { Running: true, Status: 'running', Health: { Status: 'healthy' } },
      mounts,
      envKeys,
      env,
      options,
      network,
      networkAlias,
      privileged,
      entrypoint,
      image,
      commandArgs,
      networks: {},
    };
    if (network) {
      container.networks[network] = { aliases: networkAlias ? [networkAlias] : [] };
      if (this.networks.has(network)) {
        this.networks.get(network).containers = [
          ...(this.networks.get(network).containers || []),
          name,
        ];
      }
    }
    this.containers.set(name, container);
    return `container-${name}`;
  }
}

test('docker_access defaults to disabled, accepts isolated, rejects other modes with member path', (t) => {
  const root = createRepo(t, ISOLATED_QA_MEMBERS.replace('    docker_access: isolated\n', ''));
  const original = fs.readFileSync(path.join(root, 'global_config.yaml'), 'utf8');
  const defaults = loadAndValidateInputs(root);
  const defaultQa = defaults.members.find((member) => member.route === 'qa-member');
  assert.equal(defaultQa.dockerAccess, 'disabled');
  assert.equal(defaultQa.dockerEnabled, false);
  assert.equal(defaultQa.env.DOCKER_HOST, undefined);
  assert.equal(resolveMemberDockerAccess(undefined), 'disabled');
  assert.equal(resolveMemberDockerAccess('disabled'), 'disabled');
  assert.equal(resolveMemberDockerAccess('isolated'), 'isolated');

  for (const [value, pattern] of [
    ['vm', /members\.qa-member\.docker_access.*disabled, isolated.*got "vm"/],
    ['shared', /members\.qa-member\.docker_access/],
    ['', /members\.qa-member\.docker_access/],
    ['   ', /members\.qa-member\.docker_access/],
    ['[1, 2]', /members\.qa-member\.docker_access/],
    ['{mode: isolated}', /members\.qa-member\.docker_access/],
    ['constructor', /members\.qa-member\.docker_access/],
    ['toString', /members\.qa-member\.docker_access/],
    ['__proto__', /members\.qa-member\.docker_access/],
  ]) {
    const fixture = original.replace(
      '  qa-member:\n    model: claude-sonnet-4-6\n    instruction_file: roles/qa.md\n',
      `  qa-member:\n    model: claude-sonnet-4-6\n    instruction_file: roles/qa.md\n    docker_access: ${value}\n`,
    );
    assert.notEqual(fixture, original, `fixture must change for ${value}`);
    fs.writeFileSync(path.join(root, 'global_config.yaml'), fixture, 'utf8');
    assert.throws(() => loadAndValidateInputs(root), (err) => {
      assert.ok(err instanceof ConfigError, `expected ConfigError for ${value}`);
      assert.match(err.message, pattern);
      return true;
    });
  }
});

test('isolated docker access config adds only the socket mount, explicit DOCKER_HOST and manager map field', (t) => {
  const root = createRepo(t, ISOLATED_QA_MEMBERS);
  const inputs = loadAndValidateInputs(root);
  const qa = inputs.members.find((member) => member.route === 'qa-member');
  const dev = inputs.members.find((member) => member.route === 'dev-member');
  assert.equal(qa.dockerAccess, 'isolated');
  assert.equal(qa.dockerEnabled, true);
  assert.equal(qa.dockerHost, MEMBER_DOCKER_HOST);
  assert.equal(qa.env.DOCKER_ACCESS, 'isolated');
  assert.equal(qa.env.DOCKER_HOST, 'unix:///run/factory-docker/docker.sock');
  assert.equal(qa.dockerCompanionName, dockerCompanionNameForRoute('qa-member'));
  assert.equal(qa.dockerNetwork, dockerRouteNetworkForRoute('qa-member'));
  assert.equal(qa.dockerCompanionName, 'factory-docker_qa-member');
  assert.notEqual(
    qa.dockerCompanionName,
    `factory-${'qa-member'}`,
    'underscore makes companion names collision-safe against member route names',
  );
  assert.equal(
    qa.mounts.some(
      (mount) =>
        mount.source === path.join(root, 'members', 'qa-member', 'docker-socket') &&
        mount.target === MEMBER_DOCKER_SOCKET_DIR &&
        mount.mode === 'rw',
    ),
    true,
  );
  assert.equal(dev.dockerAccess, 'disabled');
  assert.equal(dev.env.DOCKER_HOST, undefined);
  assert.equal(
    dev.mounts.some((mount) => mount.target === MEMBER_DOCKER_SOCKET_DIR),
    false,
  );
  assert.notEqual(
    computeMemberSpecHash(qa, 'sha256:debian'),
    computeMemberSpecHash({ ...qa, dockerAccess: 'disabled' }, 'sha256:debian'),
  );

  const map = generateMembersMapYaml(inputs);
  assert.match(map, /qa-member:[\s\S]*docker_access: isolated/);
  assert.match(map, /dev-member:[\s\S]*docker_access: disabled/);
  assert.ok(!map.includes('provider-secret-value'));
  assert.ok(!map.includes('member-secret-token'));

  const companionHash = computeDockerCompanionSpecHash({
    member: qa,
    imageId: 'sha256:dind',
    imageTag: DOCKER_COMPANION_IMAGE,
  });
  assert.notEqual(
    companionHash,
    computeDockerCompanionSpecHash({
      member: qa,
      imageId: 'sha256:dind-other',
      imageTag: DOCKER_COMPANION_IMAGE,
    }),
  );
});

test('built-in member image installs Docker CLI, Buildx and Compose plugin for all profiles', () => {
  const dockerfile = fs.readFileSync(
    path.join(REPO_ROOT, 'docker', 'team-member', 'Dockerfile'),
    'utf8',
  );
  assert.match(dockerfile, /docker\/cli-plugins\/docker-buildx/);
  assert.match(dockerfile, /docker\/cli-plugins\/docker-compose/);
  assert.match(dockerfile, /\/usr\/local\/bin\/docker/);
  assert.match(dockerfile, /docker buildx version/);
  assert.match(dockerfile, /docker compose version/);
  assert.match(dockerfile, /FROM \$\{RUNTIME_IMAGE\} AS runtime/);
});

test('companion and member run arguments use dedicated resources and socket-only access', () => {
  const member = {
    route: 'qa-member',
    name: 'factory-qa-member',
    dockerCompanionName: 'factory-docker_qa-member',
    dockerNetwork: 'factory-docker-net_qa-member',
    workspaceDir: '/factory/members/qa-member/workspace',
    dockerEngineDir: '/factory/members/qa-member/docker-engine',
    dockerSocketDir: '/factory/members/qa-member/docker-socket',
  };
  const args = buildDockerCompanionRunArgs(member, 'spec-hash', {
    tag: DOCKER_COMPANION_IMAGE,
    imageId: 'sha256:dind',
  });
  assert.equal(args[args.indexOf('--name') + 1], 'factory-docker_qa-member');
  assert.equal(args[args.indexOf('--network') + 1], 'factory-docker-net_qa-member');
  assert.equal(args[args.indexOf('--network-alias') + 1], 'docker');
  assert.ok(args.includes('--privileged'));
  assert.equal(args[args.indexOf('--entrypoint') + 1], 'dockerd');
  assert.equal(args[args.indexOf('--label') + 1], 'factory.managed=true');
  assert.ok(args.includes('factory.role=docker'));
  assert.ok(args.includes('factory.route=qa-member'));
  assert.ok(args.includes('factory.spec-hash=spec-hash'));
  assert.ok(args.includes('factory.image=sha256:dind'));
  assert.ok(args.includes('factory.image-tag=docker:27.5.1-dind'));
  assert.ok(args.includes('/factory/members/qa-member/workspace:/workspace:rw'));
  assert.ok(args.includes('/factory/members/qa-member/docker-engine:/var/lib/docker:rw'));
  assert.ok(
    args.includes('/factory/members/qa-member/docker-socket:/run/factory-docker:rw'),
  );
  assert.ok(args.includes(DOCKER_COMPANION_IMAGE));
  assert.ok(args.includes(`--host=unix://${MEMBER_DOCKER_SOCKET_PATH}`));
  assert.ok(args.includes('--data-root=/var/lib/docker'));
  assert.ok(!args.some((arg) => /tcp:\/\/|2375|2376/.test(arg)));
  assert.ok(!args.includes('-p') && !args.includes('--publish'));
  assert.ok(!args.includes('factory-net'));
  assert.ok(!args.some((arg) => arg.includes('/var/run/docker.sock')));
  assert.ok(!args.includes('-e') && !args.includes('--env'));
  assert.ok(!args.some((arg) => /secrets|provider-secret|member-secret/.test(arg)));
  assert.ok(!JSON.stringify(args).includes('/data'));
  assert.ok(!JSON.stringify(args).includes('roles/qa.md'));
  assert.ok(!JSON.stringify(args).includes('/seed/'));
});

test('DockerClient fixture records companion image, route network labels, alias connection and readiness exec', () => {
  class CaptureDocker extends DockerClient {
    constructor() {
      super();
      this.commands = [];
      this.images = new Map();
    }
    run(args) {
      this.commands.push(args);
      if (args[0] === 'image') {
        if (this.images.has(args.at(-1))) {
          return { status: 0, stdout: `${this.images.get(args.at(-1))}\n`, stderr: '' };
        }
        return { status: 1, stdout: '', stderr: 'No such image' };
      }
      if (args[0] === 'pull') {
        this.images.set(args[1], 'sha256:pulled');
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'inspect') {
        return { status: 1, stdout: '', stderr: 'Error: No such network' };
      }
      if (args[0] === 'network' && args[1] === 'create') {
        return { status: 0, stdout: 'network-id', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'connect') {
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'exec') {
        return { status: 0, stdout: '27.5.1\n', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    }
  }
  const docker = new CaptureDocker();
  assert.equal(docker.ensureImage('docker:27.5.1-dind'), 'sha256:pulled');
  assert.deepEqual(
    docker.commands.slice(0, 2).map((args) => args.slice(0, 2)),
    [
      ['image', 'inspect'],
      ['pull', 'docker:27.5.1-dind'],
    ],
  );
  assert.equal(
    docker.ensureNetwork('factory-docker-net_qa-member', {
      labels: {
        'factory.managed': 'true',
        'factory.role': 'docker-network',
        'factory.route': 'qa-member',
      },
    }),
    true,
  );
  const createArgs = docker.commands.at(-1);
  assert.deepEqual(createArgs, [
    'network',
    'create',
    '--label',
    'factory.managed=true',
    '--label',
    'factory.role=docker-network',
    '--label',
    'factory.route=qa-member',
    'factory-docker-net_qa-member',
  ]);
  docker.networkConnect('factory-docker-net_qa-member', 'factory-qa-member');
  assert.deepEqual(docker.commands.at(-1), [
    'network',
    'connect',
    'factory-docker-net_qa-member',
    'factory-qa-member',
  ]);
  assert.deepEqual(
    docker.execResult('factory-docker_qa-member', ['docker', 'info'], { allowFailure: true }),
    { status: 0, stdout: '27.5.1\n', stderr: '' },
  );
  assert.deepEqual(docker.commands.at(-1), [
    'exec',
    'factory-docker_qa-member',
    'docker',
    'info',
  ]);
});

test('isolated member reconciliation provisions one companion, route network and socket, while ordinary members stay companion-free', async (t) => {
  const root = createRepo(t, ISOLATED_QA_MEMBERS);
  const inputs = loadAndValidateInputs(root);
  const { images } = resolveImages(inputs, root);
  const docker = new FakeDocker();
  const preflight = preflightDockerAccess(docker, inputs);
  assert.deepEqual(preflight.companionImage, {
    tag: DOCKER_COMPANION_IMAGE,
    imageId: 'sha256:dind',
  });
  assert.deepEqual(docker.ensureImageCalls, [DOCKER_COMPANION_IMAGE]);

  assert.equal(docker.ensureNetwork('factory-net'), true);
  const reconciled = await reconcileDockerAccess(docker, inputs, {
    companionImage: preflight.companionImage,
    readinessTimeoutMs: 500,
    readinessIntervalMs: 5,
  });
  reconcileMembers(docker, inputs, images);
  cleanupObsoleteDockerAccess(docker, inputs);

  assert.deepEqual([...reconciled.keys()], ['qa-member']);
  const companion = docker.containers.get('factory-docker_qa-member');
  assert.ok(companion);
  assert.equal(companion.Image, 'sha256:dind');
  assert.equal(companion.Config.Labels['factory.managed'], 'true');
  assert.equal(companion.Config.Labels['factory.role'], 'docker');
  assert.equal(companion.Config.Labels['factory.route'], 'qa-member');
  assert.equal(companion.Config.Labels['factory.image'], 'sha256:dind');
  assert.equal(companion.Config.Labels['factory.image-tag'], DOCKER_COMPANION_IMAGE);
  assert.equal(companion.Config.Labels['factory.docker-access'], undefined);
  assert.equal(companion.privileged, true);
  assert.equal(companion.entrypoint, 'dockerd');
  assert.deepEqual(Object.keys(companion.networks), ['factory-docker-net_qa-member']);
  assert.deepEqual(companion.networks['factory-docker-net_qa-member'].aliases, ['docker']);
  assert.equal(companion.mounts.length, 3);
  assert.ok(
    companion.mounts.includes(
      `${path.join(root, 'members', 'qa-member', 'workspace')}:/workspace:rw`,
    ),
  );
  assert.ok(
    companion.mounts.includes(
      `${path.join(root, 'members', 'qa-member', 'docker-engine')}:/var/lib/docker:rw`,
    ),
  );
  assert.ok(
    companion.mounts.includes(
      `${path.join(root, 'members', 'qa-member', 'docker-socket')}:${MEMBER_DOCKER_SOCKET_DIR}:rw`,
    ),
  );
  assert.ok(companion.options.includes('--privileged'));
  assert.ok(!companion.networks['factory-net']);
  assert.ok(!companion.options.includes('-p'));
  assert.ok(!companion.commandArgs.some((arg) => /tcp:\/\/|2375|2376/.test(arg)));
  assert.ok(companion.commandArgs.includes(`--host=unix://${MEMBER_DOCKER_SOCKET_PATH}`));
  assert.equal(companion.envKeys.length, 0);
  assert.deepEqual(companion.env, {});

  const routeNetwork = docker.networks.get('factory-docker-net_qa-member');
  assert.equal(routeNetwork.Labels['factory.managed'], 'true');
  assert.equal(routeNetwork.Labels['factory.role'], 'docker-network');
  assert.equal(routeNetwork.Labels['factory.route'], 'qa-member');
  assert.ok(!docker.networks.has('factory-docker-net_dev-member'));

  const qa = docker.containers.get('factory-qa-member');
  assert.ok(qa);
  assert.equal(qa.privileged, false);
  assert.equal(qa.network, 'factory-net');
  assert.ok(qa.networks['factory-docker-net_qa-member']);
  assert.ok(qa.mounts.includes(`${path.join(root, 'members', 'qa-member', 'docker-socket')}:${MEMBER_DOCKER_SOCKET_DIR}:rw`));
  assert.ok(!qa.mounts.some((mount) => mount.includes('/var/run/docker.sock')));
  assert.equal(qa.env.DOCKER_ACCESS, 'isolated');
  assert.equal(qa.env.DOCKER_HOST, MEMBER_DOCKER_HOST);
  assert.ok(qa.envKeys.includes('DOCKER_HOST'));
  assert.equal(qa.Config.Labels['factory.docker-access'], 'isolated');
  assert.equal(
    docker.connected.filter((entry) => entry.container === 'factory-qa-member').length,
    1,
  );

  const dev = docker.containers.get('factory-dev-member');
  assert.ok(dev);
  assert.equal(dev.privileged, false);
  assert.equal(dev.env.DOCKER_ACCESS, 'disabled');
  assert.equal(dev.env.DOCKER_HOST, undefined);
  assert.ok(!dev.envKeys.includes('DOCKER_HOST'));
  assert.ok(!dev.mounts.some((mount) => mount.includes('docker-socket')));
  assert.equal(
    docker.connected.some((entry) => entry.container === 'factory-dev-member'),
    false,
  );

  const probe = docker.execCalls.find((call) => call.containerName === 'factory-docker_qa-member');
  assert.ok(probe);
  assert.ok(probe.args.includes('docker'));
  assert.equal(probe.args[probe.args.indexOf('-H') + 1], MEMBER_DOCKER_HOST);
  assert.ok(fs.existsSync(path.join(root, 'members', 'qa-member', 'docker-engine')));
  assert.ok(fs.existsSync(path.join(root, 'members', 'qa-member', 'docker-socket')));
});

test('ordinary members still reconcile without any docker companion resources', async (t) => {
  const root = createRepo(t, DEBUG_MEMBERS);
  const inputs = loadAndValidateInputs(root);
  const { images } = resolveImages(inputs, root);
  const docker = new FakeDocker();
  const preflight = preflightDockerAccess(docker, inputs);
  assert.equal(preflight.companionImage, null);
  assert.deepEqual(docker.ensureImageCalls, []);
  await reconcileDockerAccess(docker, inputs, {
    companionImage: null,
    readinessTimeoutMs: 100,
    readinessIntervalMs: 5,
  });
  reconcileMembers(docker, inputs, images);
  cleanupObsoleteDockerAccess(docker, inputs);

  assert.equal(docker.containers.size, 1);
  assert.ok(docker.containers.has('factory-dev-member'));
  assert.ok(![...docker.containers.keys()].some((name) => name.startsWith('factory-docker_')));
  assert.ok(![...docker.networks.keys()].some((name) => name.startsWith('factory-docker-net_')));
  assert.equal(docker.connected.length, 0);
  assert.equal(docker.execCalls.length, 0);
  const dev = docker.containers.get('factory-dev-member');
  assert.equal(dev.env.DOCKER_ACCESS, 'disabled');
  assert.equal(dev.env.DOCKER_HOST, undefined);
  assert.equal(dev.privileged, false);
  assert.ok(!fs.existsSync(path.join(root, 'members', 'dev-member', 'docker-socket')));
  assert.ok(!fs.existsSync(path.join(root, 'members', 'dev-member', 'docker-engine')));
});

test('reconciliation is idempotent and leaves running members and engines untouched', async (t) => {
  const root = createRepo(t, ISOLATED_QA_MEMBERS);
  const inputs = loadAndValidateInputs(root);
  const { images } = resolveImages(inputs, root);
  const docker = new FakeDocker();
  const preflight = preflightDockerAccess(docker, inputs);
  docker.ensureNetwork('factory-net');
  await reconcileDockerAccess(docker, inputs, {
    companionImage: preflight.companionImage,
    readinessTimeoutMs: 500,
    readinessIntervalMs: 5,
  });
  reconcileMembers(docker, inputs, images);
  cleanupObsoleteDockerAccess(docker, inputs);
  const companion = docker.containers.get('factory-docker_qa-member');
  const qaMember = docker.containers.get('factory-qa-member');
  const devMember = docker.containers.get('factory-dev-member');
  const runsBefore = docker.runs.length;
  const removedBefore = docker.removed.length;
  const removedNetsBefore = docker.removedNetworks.length;
  const networksBefore = docker.networks.size;
  const callsBefore = docker.calls.length;

  const secondPreflight = preflightDockerAccess(docker, inputs);
  await reconcileDockerAccess(docker, inputs, {
    companionImage: secondPreflight.companionImage,
    readinessTimeoutMs: 500,
    readinessIntervalMs: 5,
  });
  reconcileMembers(docker, inputs, images);
  cleanupObsoleteDockerAccess(docker, inputs);

  assert.equal(docker.runs.length, runsBefore);
  assert.equal(docker.removed.length, removedBefore);
  assert.equal(docker.removedNetworks.length, removedNetsBefore);
  assert.equal(docker.networks.size, networksBefore);
  assert.equal(docker.containers.get('factory-docker_qa-member'), companion);
  assert.equal(docker.containers.get('factory-qa-member'), qaMember);
  assert.equal(docker.containers.get('factory-dev-member'), devMember);
  assert.ok(docker.calls.length > callsBefore, 'preflight/readiness checks still run');
  assert.equal(
    docker.execCalls.filter((call) => call.containerName === 'factory-docker_qa-member').length,
    2,
  );
});

test('disablement removes only that route companion, network and socket while keeping engine data and other routes', async (t) => {
  const root = createRepo(t, ISOLATED_QA_MEMBERS);
  const initialInputs = loadAndValidateInputs(root);
  const initialImages = resolveImages(initialInputs, root).images;
  const docker = new FakeDocker();
  let preflight = preflightDockerAccess(docker, initialInputs);
  docker.ensureNetwork('factory-net');
  await reconcileDockerAccess(docker, initialInputs, {
    companionImage: preflight.companionImage,
    readinessTimeoutMs: 500,
    readinessIntervalMs: 5,
  });
  reconcileMembers(docker, initialInputs, initialImages);
  cleanupObsoleteDockerAccess(docker, initialInputs);
  const engineDir = path.join(root, 'members', 'qa-member', 'docker-engine');
  writeFile(root, 'members/qa-member/docker-engine/cache-marker', 'keep engine cache\n');
  const qaMemberBefore = docker.containers.get('factory-qa-member');

  writeFile(
    root,
    'global_config.yaml',
    `provider: anthropic\nmembers:\n${ISOLATED_QA_MEMBERS.replace(
      '    docker_access: isolated\n',
      '    docker_access: disabled\n',
    )}`,
  );
  const disabledInputs = loadAndValidateInputs(root);
  const disabledImages = resolveImages(disabledInputs, root).images;
  preflight = preflightDockerAccess(docker, disabledInputs);
  assert.equal(preflight.companionImage, null);
  await reconcileDockerAccess(docker, disabledInputs, {
    companionImage: preflight.companionImage,
    readinessTimeoutMs: 500,
    readinessIntervalMs: 5,
  });
  reconcileMembers(docker, disabledInputs, disabledImages);
  cleanupObsoleteDockerAccess(docker, disabledInputs);

  assert.equal(docker.containers.has('factory-docker_qa-member'), false);
  assert.equal(docker.networks.has('factory-docker-net_qa-member'), false);
  assert.ok(!fs.existsSync(path.join(root, 'members', 'qa-member', 'docker-socket')));
  assert.ok(fs.existsSync(path.join(engineDir, 'cache-marker')));
  const qaAfter = docker.containers.get('factory-qa-member');
  assert.notEqual(qaAfter, qaMemberBefore);
  assert.equal(qaAfter.privileged, false);
  assert.equal(qaAfter.env.DOCKER_HOST, undefined);
  assert.ok(!qaAfter.mounts.some((mount) => mount.includes('docker-socket')));
  assert.equal(qaAfter.networks['factory-docker-net_qa-member'], undefined);
  assert.ok(docker.containers.has('factory-dev-member'));
});

test('removed routes clean up companion, network and socket without touching another QA route', async (t) => {
  const twoRoutes = `  qa-a:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    docker_access: isolated
  qa-b:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    docker_access: isolated
`;
  const root = createRepo(t, twoRoutes);
  const initialInputs = loadAndValidateInputs(root);
  const initialImages = resolveImages(initialInputs, root).images;
  const docker = new FakeDocker();
  let preflight = preflightDockerAccess(docker, initialInputs);
  docker.ensureNetwork('factory-net');
  await reconcileDockerAccess(docker, initialInputs, {
    companionImage: preflight.companionImage,
    readinessTimeoutMs: 500,
    readinessIntervalMs: 5,
  });
  reconcileMembers(docker, initialInputs, initialImages);
  cleanupObsoleteDockerAccess(docker, initialInputs);

  const aCompanion = docker.containers.get('factory-docker_qa-a');
  const bCompanion = docker.containers.get('factory-docker_qa-b');
  const aMember = docker.containers.get('factory-qa-a');
  const bMember = docker.containers.get('factory-qa-b');
  assert.ok(aCompanion && bCompanion && aMember && bMember);
  assert.notEqual(aCompanion, bCompanion);
  assert.deepEqual(Object.keys(aMember.networks), ['factory-net', 'factory-docker-net_qa-a']);
  assert.deepEqual(Object.keys(bMember.networks), ['factory-net', 'factory-docker-net_qa-b']);
  assert.ok(aCompanion.mounts.some((mount) => mount.includes(`${path.sep}qa-a${path.sep}workspace:/workspace:rw`)));
  assert.ok(bCompanion.mounts.some((mount) => mount.includes(`${path.sep}qa-b${path.sep}workspace:/workspace:rw`)));
  assert.equal(aCompanion.networks['factory-docker-net_qa-a'].aliases[0], 'docker');
  assert.equal(bCompanion.networks['factory-docker-net_qa-b'].aliases[0], 'docker');

  writeFile(
    root,
    'global_config.yaml',
    `provider: anthropic\nmembers:\n  qa-b:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    docker_access: isolated
`,
  );
  const removedInputs = loadAndValidateInputs(root);
  const removedImages = resolveImages(removedInputs, root).images;
  preflight = preflightDockerAccess(docker, removedInputs);
  await reconcileDockerAccess(docker, removedInputs, {
    companionImage: preflight.companionImage,
    readinessTimeoutMs: 500,
    readinessIntervalMs: 5,
  });
  reconcileMembers(docker, removedInputs, removedImages);
  cleanupObsoleteDockerAccess(docker, removedInputs);

  assert.equal(docker.containers.has('factory-docker_qa-a'), false);
  assert.equal(docker.containers.has('factory-qa-a'), false);
  assert.equal(docker.networks.has('factory-docker-net_qa-a'), false);
  assert.ok(!fs.existsSync(path.join(root, 'members', 'qa-a', 'docker-socket')));
  assert.ok(fs.existsSync(path.join(root, 'members', 'qa-a', 'docker-engine')));
  assert.equal(docker.containers.get('factory-docker_qa-b'), bCompanion);
  assert.equal(docker.containers.get('factory-qa-b'), bMember);
  assert.ok(docker.networks.has('factory-docker-net_qa-b'));
  assert.ok(fs.existsSync(path.join(root, 'members', 'qa-b', 'docker-socket')));
  assert.equal(docker.removed.includes('factory-docker_qa-b'), false);
  assert.equal(docker.removed.includes('factory-qa-b'), false);
  assert.equal(docker.removedNetworks.includes('factory-docker-net_qa-b'), false);
});

test('preflight checks companion/member/network name ownership and required image before mutations', (t) => {
  const root = createRepo(t, ISOLATED_QA_MEMBERS);
  const inputs = loadAndValidateInputs(root);

  {
    const docker = new FakeDocker();
    docker.containers.set('factory-docker_qa-member', {
      Id: 'foreign',
      Name: '/factory-docker_qa-member',
      Config: { Labels: { 'factory.managed': 'true', 'factory.role': 'member', 'factory.route': 'qa-member' } },
      State: { Running: true },
    });
    assert.throws(() => preflightDockerAccess(docker, inputs), /Container name conflict: factory-docker_qa-member/);
    assert.deepEqual(docker.ensureImageCalls, []);
    assert.equal(docker.runs.length, 0);
  }

  {
    const docker = new FakeDocker();
    docker.containers.set('factory-qa-member', {
      Id: 'foreign',
      Name: '/factory-qa-member',
      Config: { Labels: { 'factory.managed': 'false' } },
      State: { Running: true },
    });
    assert.throws(() => preflightDockerAccess(docker, inputs), /Container name conflict: factory-qa-member/);
    assert.deepEqual(docker.ensureImageCalls, []);
  }

  {
    const docker = new FakeDocker();
    docker.networks.set('factory-docker-net_qa-member', {
      Id: 'network-foreign',
      Name: 'factory-docker-net_qa-member',
      Labels: { 'factory.managed': 'true', 'factory.role': 'member', 'factory.route': 'qa-member' },
    });
    assert.throws(
      () => preflightDockerAccess(docker, inputs),
      /Docker network name conflict: factory-docker-net_qa-member/,
    );
    assert.deepEqual(docker.ensureImageCalls, []);
    assert.equal(docker.runs.length, 0);
  }

  {
    const docker = new FakeDocker({});
    assert.throws(
      () => preflightDockerAccess(docker, inputs),
      /Required Docker companion image docker:27\.5\.1-dind is not available: required image missing/,
    );
    assert.deepEqual(docker.ensureImageCalls, [DOCKER_COMPANION_IMAGE]);
    assert.equal(docker.runs.length, 0);
  }
});

test('companion readiness probe fails clearly for missing, stopped and timed-out engines and retries until ready', async (t) => {
  const root = createRepo(t, ISOLATED_QA_MEMBERS);
  const inputs = loadAndValidateInputs(root);
  const qa = inputs.members.find((member) => member.route === 'qa-member');
  const companion = {
    name: qa.dockerCompanionName,
    route: qa.route,
    host: MEMBER_DOCKER_HOST,
  };
  const noSleep = async () => {};

  await assert.rejects(
    () =>
      waitForDockerCompanion(new FakeDocker(), companion, {
        timeoutMs: 20,
        intervalMs: 1,
        sleep: noSleep,
      }),
    /disappeared while waiting for readiness/,
  );

  {
    const docker = new FakeDocker();
    docker.containers.set(companion.name, {
      Id: 'c',
      Name: `/${companion.name}`,
      Config: { Labels: {} },
      State: { Running: false, Status: 'exited' },
    });
    await assert.rejects(
      () =>
        waitForDockerCompanion(docker, companion, {
          timeoutMs: 20,
          intervalMs: 1,
          sleep: noSleep,
        }),
      /is not running \(status: exited\)/,
    );
  }

  {
    const docker = new FakeDocker();
    docker.containers.set(companion.name, {
      Id: 'c',
      Name: `/${companion.name}`,
      Config: { Labels: {} },
      State: { Running: true, Status: 'running' },
    });
    docker.probeHandler = () => ({ status: 1, stdout: '', stderr: 'daemon still starting' });
    await assert.rejects(
      () =>
        waitForDockerCompanion(docker, companion, {
          timeoutMs: 20,
          intervalMs: 1,
          sleep: noSleep,
        }),
      /Timed out after 20ms waiting for Docker companion factory-docker_qa-member to become ready: daemon still starting/,
    );
  }

  {
    const docker = new FakeDocker();
    docker.containers.set(companion.name, {
      Id: 'c',
      Name: `/${companion.name}`,
      Config: { Labels: {} },
      State: { Running: true, Status: 'running' },
    });
    let attempts = 0;
    docker.probeHandler = () => {
      attempts += 1;
      if (attempts < 3) return { status: 1, stdout: '', stderr: 'not ready yet' };
      return { status: 0, stdout: '27.5.1\n', stderr: '' };
    };
    const version = await waitForDockerCompanion(docker, companion, {
      timeoutMs: 100,
      intervalMs: 1,
      sleep: noSleep,
    });
    assert.equal(version, '27.5.1');
    assert.equal(attempts, 3);
  }
});

test('reconcile fails before creating members when companion readiness times out', async (t) => {
  const root = createRepo(t, ISOLATED_QA_MEMBERS);
  const inputs = loadAndValidateInputs(root);
  const docker = new FakeDocker();
  const preflight = preflightDockerAccess(docker, inputs);
  docker.probeHandler = () => ({ status: 1, stdout: '', stderr: 'daemon not ready' });
  await assert.rejects(
    () =>
      reconcileDockerAccess(docker, inputs, {
        companionImage: preflight.companionImage,
        readinessTimeoutMs: 15,
        readinessIntervalMs: 1,
        sleep: async () => {},
      }),
    (err) => {
      assert.ok(err instanceof InstallError);
      assert.match(err.message, /Timed out after 15ms/);
      assert.equal(err.route, 'qa-member');
      return true;
    },
  );
  assert.equal(docker.containers.has('factory-qa-member'), false);
  assert.equal(docker.containers.has('factory-dev-member'), false);
});
