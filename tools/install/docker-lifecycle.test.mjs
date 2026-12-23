import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MEMBER_DOCKER_HOST,
  computeDockerCompanionSpecHash,
  computeMemberSpecHash,
  loadAndValidateInputs,
  resolveResourceLimits,
} from './config.mjs';
import { DockerClient } from './docker.mjs';
import {
  parseDockerDaemonLabels,
  parseDockerDaemonLabelsJson,
  parseDockerInfoIdentity,
} from './docker-identity.mjs';
import { ConfigError, DockerError, InstallError } from './errors.mjs';
import {
  DOCKER_COMPANION_IMAGE,
  DOCKER_TOOLING_PROBE_SCRIPT,
  buildDockerCompanionRunArgs,
  cleanupObsoleteDockerAccess,
  preflightDockerAccess,
  preflightDockerTooling,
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-phase14-'));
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

const QA_RESOURCES = `  qa-member:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    image: debian-full
    docker_access: isolated
    resources:
      cpus: 2
      memory: 4g
    docker_resources:
      cpus: 4
      memory: 8g
`;

const DEV_ONLY = `  dev-member:
    model: claude-sonnet-4-6
    instruction_file: roles/dev.md
`;

const IMAGE_IDS = {
  'team-member:local': 'sha256:local',
  'team-member:debian-full': 'sha256:debian',
  [DOCKER_COMPANION_IMAGE]: 'sha256:dind',
};

function resolveImages(inputs, root) {
  const builds = [];
  const client = {
    buildImage(tag, contextDir, buildArgs) {
      builds.push({ tag, contextDir, buildArgs });
      return 'built';
    },
    imageId(tag) {
      if (!IMAGE_IDS[tag]) throw new Error(`unknown fake image tag ${tag}`);
      return IMAGE_IDS[tag];
    },
    probeImage(tag, script) {
      return { status: 0, stdout: `probed ${tag} ${script.length}\n`, stderr: '' };
    },
  };
  const images = resolveMemberImages(client, inputs, path.join(root, 'docker', 'team-member'));
  return { images, builds };
}

class FakeDocker {
  constructor(imageIds = IMAGE_IDS) {
    this.imageIds = imageIds;
    this.containers = new Map();
    this.networks = new Map();
    this.calls = [];
    this.events = [];
    this.removed = [];
    this.removedNetworks = [];
    this.connected = [];
    this.execCalls = [];
    this.inspectCalls = [];
    this.probeCalls = [];
    this.ensureImageCalls = [];
  }

  ensureImage(image) {
    this.calls.push(['ensureImage', image]);
    this.ensureImageCalls.push(image);
    if (!this.imageIds[image]) throw new DockerError(`required image missing: ${image}`);
    return this.imageIds[image];
  }

  listManagedContainers() {
    return [...this.containers.values()].filter(
      (container) => container.Config.Labels['factory.managed'] === 'true',
    );
  }

  inspectContainer(name, options = {}) {
    this.inspectCalls.push({ name, timeoutMs: options.timeoutMs });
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
    this.events.push(`remove:network:${nameOrId}`);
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
    if (entry.NetworkSettings && entry.NetworkSettings.Networks) {
      entry.NetworkSettings.Networks[network] = {
        aliases: alias ? [alias] : [],
      };
    }
  }

  removeContainer(nameOrId) {
    this.calls.push(['remove', nameOrId]);
    this.removed.push(nameOrId);
    this.events.push(`remove:container:${nameOrId}`);
    for (const [name, container] of this.containers) {
      if (name === nameOrId || container.Id === nameOrId) {
        this.containers.delete(name);
        break;
      }
    }
  }

  stopContainer(nameOrId, timeout) {
    this.calls.push(['stop', nameOrId, timeout]);
    this.events.push(`stop:container:${nameOrId}`);
    const container =
      this.containers.get(nameOrId) ||
      [...this.containers.values()].find((entry) => entry.Id === nameOrId);
    if (container) {
      container.State.Running = false;
      container.State.Status = 'exited';
    }
    return true;
  }

  startContainer(name) {
    this.calls.push(['start', name]);
    this.events.push(`start:container:${name}`);
    const container = this.containers.get(name);
    if (container) {
      container.State.Running = true;
      container.State.Status = 'running';
    }
  }

  probeImage(tag, script) {
    this.calls.push(['probeImage', tag, script]);
    this.probeCalls.push({ tag, script });
    return { status: 0, stdout: 'docker-tooling-ok\n', stderr: '' };
  }

  execResult(containerName, args, { allowFailure = false, timeoutMs } = {}) {
    this.calls.push(['exec', containerName, args, { timeoutMs }]);
    this.execCalls.push({ containerName, args, timeoutMs });
    const container = this.containers.get(containerName);
    if (!container || container.State.Running !== true) {
      const result = { status: 1, stdout: '', stderr: 'container is not running' };
      if (!allowFailure) throw new DockerError(result.stderr);
      return result;
    }
    if (this.probeHandler) return this.probeHandler(containerName, args, this.execCalls.length);
    return { status: 0, stdout: '27.5.1\n', stderr: '' };
  }

  runDetached(args, env = {}) {
    this.calls.push(['run', args]);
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
      '--cpus',
      '--memory',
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
    const rawOptions = {};
    let image = null;
    const commandArgs = [];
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
          rawOptions[arg] = value;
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
      rawOptions,
      privileged,
      entrypoint,
      image,
      commandArgs,
      network,
      networkAlias,
      networks: {},
      NetworkSettings: { Networks: {} },
    };
    if (network) {
      container.networks[network] = { aliases: networkAlias ? [networkAlias] : [] };
      container.NetworkSettings.Networks[network] = {
        aliases: networkAlias ? [networkAlias] : [],
      };
    }
    this.events.push(`run:container:${name}`);
    this.containers.set(name, container);
    return `container-${name}`;
  }
}

test('resource limits validate independently, reject invalid/unknown fields and disabled engine limits', (t) => {
  const root = createRepo(t, QA_RESOURCES);
  const inputs = loadAndValidateInputs(root);
  const qa = inputs.members.find((member) => member.route === 'qa-member');
  assert.deepEqual(qa.resources, { cpus: '2', memory: '4g' });
  assert.deepEqual(qa.dockerResources, { cpus: '4', memory: '8g' });
  assert.equal(qa.memberRoute, 'qa-member');
  assert.equal(qa.env.MEMBER_ROUTE, 'qa-member');
  assert.deepEqual(resolveResourceLimits({ cpus: 0.5 }), { cpus: '0.5' });
  assert.deepEqual(resolveResourceLimits({ memory: '512m' }), { memory: '512m' });
  assert.equal(resolveResourceLimits(undefined), undefined);

  const base = `  qa-member:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    image: debian-full
`;
  const cases = [
    ['    docker_access: isolated\n    resources: {cpus: 0}\n', /resources\.cpus must be a positive number/],
    ['    docker_access: isolated\n    resources: {cpus: -1}\n', /resources\.cpus must be a positive number/],
    ['    docker_access: isolated\n    resources: {cpus: two}\n', /resources\.cpus must be a positive number/],
    ['    docker_access: isolated\n    resources: {memory: 0}\n', /resources\.memory must be a positive size/],
    ['    docker_access: isolated\n    resources: {memory: -2g}\n', /resources\.memory must be a positive size/],
    ['    docker_access: isolated\n    resources: {memory: 4gb}\n', /resources\.memory must be a positive size/],
    ['    docker_access: isolated\n    resources: []\n', /resources must be a mapping/],
    ['    docker_access: isolated\n    resources: {disk: 1}\n', /resources has unknown key "disk"/],
    ['    docker_access: isolated\n    resources: {cpus: 1, priority: 2}\n', /resources has unknown key "priority"/],
    ['    resources: {cpus: 2}\n    docker_resources: {cpus: 4}\n', /docker_resources is only allowed when members\.qa-member\.docker_access is isolated/],
    ['    docker_access: isolated\n    docker_resources: {cpus: 4, disk: 2}\n', /docker_resources has unknown key "disk"/],
    ['    docker_access: isolated\n    docker_resources: {memory: nope}\n', /docker_resources\.memory must be a positive size/],
  ];
  for (const [extra, pattern] of cases) {
    writeFile(root, 'global_config.yaml', `provider: anthropic\nmembers:\n${base}${extra}`);
    assert.throws(
      () => loadAndValidateInputs(root),
      (err) => {
        assert.ok(err instanceof ConfigError, extra);
        assert.match(err.message, pattern, extra);
        return true;
      },
      extra,
    );
  }
});

test('resource limits apply Docker flags and participate in reconciliation hashes and ordering', async (t) => {
  const root = createRepo(t, QA_RESOURCES);
  const inputs = loadAndValidateInputs(root);
  const qa = inputs.members.find((member) => member.route === 'qa-member');
  const { images } = resolveImages(inputs, root);
  const docker = new FakeDocker();
  const preflight = preflightDockerAccess(docker, inputs);
  docker.ensureNetwork('factory-net');

  const companionArgs = buildDockerCompanionRunArgs(qa, 'hash', {
    tag: DOCKER_COMPANION_IMAGE,
    imageId: 'sha256:dind',
  });
  assert.equal(companionArgs[companionArgs.indexOf('--cpus') + 1], '4');
  assert.equal(companionArgs[companionArgs.indexOf('--memory') + 1], '8g');
  assert.ok(companionArgs.includes('--label=factory.managed=true'));
  assert.ok(companionArgs.includes('--label=factory.role=docker'));
  assert.ok(companionArgs.includes('--label=factory.route=qa-member'));

  const baseMemberHash = computeMemberSpecHash(qa, 'sha256:debian');
  const baseCompanionHash = computeDockerCompanionSpecHash({
    member: qa,
    imageId: 'sha256:dind',
    imageTag: DOCKER_COMPANION_IMAGE,
  });
  assert.notEqual(
    baseMemberHash,
    computeMemberSpecHash({ ...qa, resources: { cpus: '3' } }, 'sha256:debian'),
  );
  assert.notEqual(
    baseCompanionHash,
    computeDockerCompanionSpecHash({
      member: { ...qa, dockerResources: { cpus: '8' } },
      imageId: 'sha256:dind',
      imageTag: DOCKER_COMPANION_IMAGE,
    }),
  );

  await reconcileDockerAccess(docker, inputs, {
    companionImage: preflight.companionImage,
    readinessTimeoutMs: 200,
    readinessIntervalMs: 5,
  });
  reconcileMembers(docker, inputs, images);
  cleanupObsoleteDockerAccess(docker, inputs);

  const memberContainer = docker.containers.get('factory-qa-member');
  const companionContainer = docker.containers.get('factory-docker_qa-member');
  assert.equal(memberContainer.rawOptions['--cpus'], '2');
  assert.equal(memberContainer.rawOptions['--memory'], '4g');
  assert.equal(companionContainer.rawOptions['--cpus'], '4');
  assert.equal(companionContainer.rawOptions['--memory'], '8g');
  assert.ok(companionContainer.commandArgs.includes('--label=factory.route=qa-member'));

  // Change member limits only: only the worker is replaced.
  writeFile(
    root,
    'global_config.yaml',
    `provider: anthropic\nmembers:\n${QA_RESOURCES.replace('      cpus: 2\n', '      cpus: 3\n')}`,
  );
  const memberChangedInputs = loadAndValidateInputs(root);
  const memberChangedImages = resolveImages(memberChangedInputs, root).images;
  const companionRemovedBefore = docker.removed.length;
  reconcileMembers(docker, memberChangedInputs, memberChangedImages);
  assert.equal(docker.containers.get('factory-docker_qa-member'), companionContainer);
  assert.notEqual(docker.containers.get('factory-qa-member'), memberContainer);
  assert.equal(docker.containers.get('factory-qa-member').rawOptions['--cpus'], '3');
  assert.equal(docker.removed.length, companionRemovedBefore + 1);

  // Change engine limits: stop/remove worker before stopping and replacing the engine.
  writeFile(
    root,
    'global_config.yaml',
    `provider: anthropic\nmembers:\n${QA_RESOURCES.replace('      cpus: 2\n', '      cpus: 3\n').replace(
      '      cpus: 4\n',
      '      cpus: 5\n',
    )}`,
  );
  const engineChangedInputs = loadAndValidateInputs(root);
  const engineChangedImages = resolveImages(engineChangedInputs, root).images;
  docker.events.length = 0;
  const enginePreflight = preflightDockerAccess(docker, engineChangedInputs);
  await reconcileDockerAccess(docker, engineChangedInputs, {
    companionImage: enginePreflight.companionImage,
    readinessTimeoutMs: 200,
    readinessIntervalMs: 5,
  });
  reconcileMembers(docker, engineChangedInputs, engineChangedImages);
  const stopMemberIndex = docker.events.indexOf('stop:container:factory-qa-member');
  const stopCompanionIndex = docker.events.indexOf('stop:container:factory-docker_qa-member');
  const removeCompanionIndex = docker.events.indexOf('remove:container:factory-docker_qa-member');
  const runCompanionIndex = docker.events.indexOf('run:container:factory-docker_qa-member');
  const startMemberIndex = docker.events.indexOf('start:container:factory-qa-member');
  assert.ok(stopMemberIndex >= 0, `worker must be stopped before engine: ${docker.events.join(', ')}`);
  assert.ok(stopCompanionIndex > stopMemberIndex);
  assert.ok(removeCompanionIndex > stopCompanionIndex);
  assert.ok(runCompanionIndex > removeCompanionIndex);
  assert.ok(startMemberIndex > runCompanionIndex);
  assert.equal(docker.containers.get('factory-docker_qa-member').rawOptions['--cpus'], '5');
  assert.equal(docker.containers.get('factory-qa-member').State.Running, true);
});

test('Docker client layer is built only for profiles needed by isolated members, including shared profiles', (t) => {
  const mixed = `  dev-member:
    model: claude-sonnet-4-6
    instruction_file: roles/dev.md
  qa-member:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    docker_access: isolated
`;
  const root = createRepo(t, mixed);
  const inputs = loadAndValidateInputs(root);
  const { images, builds } = resolveImages(inputs, root);
  assert.equal(builds.length, 1, 'members sharing one profile share one enabled image build');
  assert.equal(builds[0].tag, 'team-member:local');
  assert.equal(builds[0].buildArgs.INSTALL_DOCKER, '1');
  assert.equal(builds[0].buildArgs.RUNTIME_IMAGE, 'node:24-bookworm-slim');
  const dev = inputs.members.find((member) => member.route === 'dev-member');
  const qa = inputs.members.find((member) => member.route === 'qa-member');
  assert.equal(images.get('default').imageId, 'sha256:local');
  assert.equal(computeMemberSpecHash(dev, 'sha256:local').includes('isolated'), false);
  assert.equal(qa.dockerEnabled, true);
  assert.equal(dev.dockerEnabled, false);

  const disabledRoot = createRepo(t, DEV_ONLY);
  const disabledInputs = loadAndValidateInputs(disabledRoot);
  const disabledResult = resolveImages(disabledInputs, disabledRoot);
  assert.equal(disabledResult.builds.length, 1);
  assert.equal(disabledResult.builds[0].buildArgs.INSTALL_DOCKER, undefined);

  const customIsolated = createRepo(t, `  qa-member:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    image: custom
    dockerfile: images/qa/Dockerfile
    docker_access: isolated
`);
  writeFile(
    customIsolated,
    'images/qa/Dockerfile',
    'FROM team-member:local\nRUN echo custom-qa\n',
  );
  const customInputs = loadAndValidateInputs(customIsolated);
  const customBuilder = {
    builds: [],
    buildImage(tag, contextDir, options) {
      this.builds.push({ tag, contextDir, options });
    },
    imageId(tag) {
      if (tag === 'team-member:local') return 'sha256:local';
      if (tag.startsWith('team-member:custom-')) return 'sha256:custom';
      throw new Error(`unexpected tag ${tag}`);
    },
  };
  const customImages = resolveMemberImages(
    customBuilder,
    customInputs,
    path.join(customIsolated, 'docker', 'team-member'),
  );
  assert.equal(customBuilder.builds.length, 2);
  assert.equal(customBuilder.builds[0].tag, 'team-member:local');
  assert.equal(customBuilder.builds[0].options.INSTALL_DOCKER, '1');
  assert.equal(customBuilder.builds[1].tag, `team-member:custom-${customInputs.members[0].imageTag.split('-').at(-1)}`);
  assert.ok(customImages.has(customInputs.members[0].imageKey));

  const dockerfile = fs.readFileSync(
    path.join(REPO_ROOT, 'docker', 'team-member', 'Dockerfile'),
    'utf8',
  );
  assert.match(dockerfile, /ARG INSTALL_DOCKER=0/);
  assert.match(dockerfile, /if \[ "\$\{INSTALL_DOCKER\}" != "1" \]/);
  assert.match(dockerfile, /Docker client tooling not installed/);
  const dockerLayerIndex = dockerfile.indexOf('ARG INSTALL_DOCKER=0');
  const pluginIndex = dockerfile.indexOf('docker/cli-plugins');
  assert.ok(pluginIndex > dockerLayerIndex);
  assert.ok(!/RUN[\s\S]*apt-get[\s\S]*docker\/cli-plugins/.test(dockerfile.slice(0, dockerLayerIndex)));
});

test('Docker tooling preflight probes each isolated image before mutations and reports actionable errors', (t) => {
  const root = createRepo(t, QA_RESOURCES);
  const inputs = loadAndValidateInputs(root);
  const { images } = resolveImages(inputs, root);
  const docker = new FakeDocker();
  const groups = preflightDockerTooling(docker, inputs, images);
  assert.equal(groups.size, 1);
  assert.equal(docker.probeCalls.length, 1);
  assert.equal(docker.probeCalls[0].tag, 'team-member:debian-full');
  assert.ok(docker.probeCalls[0].script.includes('docker buildx version'));
  assert.ok(docker.probeCalls[0].script.includes('docker compose version'));
  assert.equal(DOCKER_TOOLING_PROBE_SCRIPT.includes('docker --version'), true);
  assert.ok(
    docker.calls.some(
      (call) => call[0] === 'probeImage' && call[1] === 'team-member:debian-full',
    ),
  );

  const failed = new FakeDocker();
  failed.probeImage = (tag) => ({
    status: 1,
    stdout: '',
    stderr: `docker buildx: command not found in ${tag}\n`,
  });
  assert.throws(
    () => preflightDockerTooling(failed, inputs, images),
    (err) => {
      assert.ok(err instanceof InstallError);
      assert.match(err.message, /does not have working Docker CLI, Buildx and Compose commands/);
      assert.match(err.message, /debian-full/);
      assert.match(err.message, /qa-member/);
      assert.equal(err.route, 'qa-member');
      return true;
    },
  );

  const disabledRoot = createRepo(t, DEV_ONLY);
  const disabledInputs = loadAndValidateInputs(disabledRoot);
  const disabledImages = resolveImages(disabledInputs, disabledRoot).images;
  const disabledDocker = new FakeDocker();
  const disabledGroups = preflightDockerTooling(disabledDocker, disabledInputs, disabledImages);
  assert.equal(disabledGroups.size, 0);
  assert.equal(disabledDocker.probeCalls.length, 0);
});

test('missing route network attachments are repaired when reconciling an unchanged member', async (t) => {
  const root = createRepo(t, QA_RESOURCES);
  const inputs = loadAndValidateInputs(root);
  const { images } = resolveImages(inputs, root);
  const docker = new FakeDocker();
  const preflight = preflightDockerAccess(docker, inputs);
  docker.ensureNetwork('factory-net');
  await reconcileDockerAccess(docker, inputs, {
    companionImage: preflight.companionImage,
    readinessTimeoutMs: 200,
    readinessIntervalMs: 5,
  });
  reconcileMembers(docker, inputs, images);
  const member = docker.containers.get('factory-qa-member');
  assert.ok(member.networks['factory-docker-net_qa-member']);
  assert.ok(member.NetworkSettings.Networks['factory-docker-net_qa-member']);
  // Simulate a connection interrupted before attaching the route network.
  delete member.networks['factory-docker-net_qa-member'];
  delete member.NetworkSettings.Networks['factory-docker-net_qa-member'];
  const connectedBefore = docker.connected.length;
  const removedBefore = docker.removed.length;
  reconcileMembers(docker, inputs, images);
  assert.equal(docker.connected.length, connectedBefore + 1);
  assert.equal(docker.removed.length, removedBefore);
  assert.ok(docker.containers.get('factory-qa-member').networks['factory-docker-net_qa-member']);
  assert.ok(
    docker.containers.get('factory-qa-member').NetworkSettings.Networks['factory-docker-net_qa-member'],
  );
});

test('readiness probes get bounded timeouts and DockerClient run enforces subprocess timeouts', async (t) => {
  const root = createRepo(t, QA_RESOURCES);
  const inputs = loadAndValidateInputs(root);
  const qa = inputs.members.find((member) => member.route === 'qa-member');
  const companion = { name: qa.dockerCompanionName, route: qa.route, host: MEMBER_DOCKER_HOST };
  const docker = new FakeDocker();
  docker.containers.set(companion.name, {
    Id: 'companion-id',
    Name: `/${companion.name}`,
    Config: { Labels: {} },
    State: { Running: true, Status: 'running' },
  });
  docker.probeHandler = () => ({ status: 1, stdout: '', stderr: 'still starting' });
  await assert.rejects(
    () =>
      waitForDockerCompanion(docker, companion, {
        timeoutMs: 30,
        intervalMs: 1,
        sleep: async () => {},
      }),
    /Timed out after 30ms/,
  );
  assert.ok(docker.execCalls.length >= 1);
  assert.ok(docker.inspectCalls.length >= 1);
  for (const call of docker.inspectCalls) {
    assert.equal(typeof call.timeoutMs, 'number');
    assert.ok(call.timeoutMs >= 1 && call.timeoutMs <= 30, `inspect timeout ${call.timeoutMs}`);
  }
  for (const call of docker.execCalls) {
    assert.equal(typeof call.timeoutMs, 'number');
    assert.ok(call.timeoutMs >= 1 && call.timeoutMs <= 30, `timeout ${call.timeoutMs}`);
    assert.deepEqual(call.args, [
      'docker',
      '-H',
      MEMBER_DOCKER_HOST,
      'info',
      '--format',
      '{{.ServerVersion}}',
    ]);
  }

  const hungInspect = new FakeDocker();
  const inspectTimeouts = [];
  hungInspect.inspectContainer = (name, options = {}) => {
    inspectTimeouts.push(options.timeoutMs);
    throw new DockerError(`Command timed out after ${options.timeoutMs}ms: docker container inspect ${name}`);
  };
  await assert.rejects(
    () =>
      waitForDockerCompanion(hungInspect, companion, {
        timeoutMs: 25,
        intervalMs: 1,
        sleep: async () => {},
      }),
    /Timed out after 25ms.*inspect failed: Command timed out/is,
  );
  assert.ok(inspectTimeouts.length >= 1);
  for (const timeout of inspectTimeouts) {
    assert.equal(typeof timeout, 'number');
    assert.ok(timeout >= 1 && timeout <= 25, `hung inspect timeout ${timeout}`);
  }

  // Simulate a hung outer docker exec probe and verify it is reported as a timeout.
  const timedOutDocker = new FakeDocker();
  timedOutDocker.containers.set(companion.name, {
    Id: 'companion-id',
    Name: `/${companion.name}`,
    Config: { Labels: {} },
    State: { Running: true, Status: 'running' },
  });
  timedOutDocker.execResult = (containerName, args, options) => {
    timedOutDocker.execCalls.push({ containerName, args, timeoutMs: options.timeoutMs });
    throw new DockerError(`Command timed out after ${options.timeoutMs}ms: docker exec`);
  };
  await assert.rejects(
    () =>
      waitForDockerCompanion(timedOutDocker, companion, {
        timeoutMs: 20,
        intervalMs: 1,
        sleep: async () => {},
      }),
    /Timed out after 20ms.*timed out/is,
  );

  const fakeBin = path.join(root, 'fake-bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  const fakeDocker = path.join(fakeBin, 'docker');
  fs.writeFileSync(fakeDocker, '#!/bin/sh\nwhile :; do :; done\n', { mode: 0o755 });
  const originalPath = process.env.PATH;
  process.env.PATH = `${fakeBin}:${originalPath || ''}`;
  try {
    const started = Date.now();
    assert.throws(
      () => new DockerClient().run(['version'], { timeoutMs: 60, allowFailure: true }),
      /Command timed out after 60ms/,
    );
    assert.ok(Date.now() - started < 1500, 'hung docker subprocess must be terminated promptly');
  } finally {
    process.env.PATH = originalPath;
  }
});

test('docker identity parser accepts realistic label arrays and rejects wrong shapes, conflicts and missing values', () => {
  const good = [
    'factory.managed=true',
    'factory.role=docker',
    'factory.route=qa',
    'com.example.extra=keep',
  ];
  const parsed = parseDockerDaemonLabels(good, { route: 'qa' });
  assert.equal(parsed['factory.managed'], 'true');
  assert.equal(parsed['factory.role'], 'docker');
  assert.equal(parsed['factory.route'], 'qa');
  assert.deepEqual(
    parseDockerDaemonLabelsJson(JSON.stringify(good), { route: 'qa' }),
    parsed,
  );
  assert.deepEqual(
    parseDockerInfoIdentity(`27.5.1|${JSON.stringify(good)}`, { route: 'qa' }),
    { version: '27.5.1', route: 'qa', labels: parsed },
  );
  assert.deepEqual(parseDockerDaemonLabels([...good, 'factory.route=qa'], { route: 'qa' }), parsed);

  const cases = [
    [{ 'factory.managed': 'true', 'factory.role': 'docker', 'factory.route': 'qa' }, /JSON string array/],
    [[...good.slice(0, 3), 'factory.route=other'], /conflicting values for factory\.route/],
    [['factory.managed=true', 'factory.role=docker'], /missing required label factory\.route=qa/],
    [['factory.managed=true', 'factory.role=docker-alt', 'factory.route=qa'], /factory\.role: expected "docker"/],
    [['factory.managed=true', 'factory.role=docker', 'factory.route=qa-other'], /factory\.route: expected "qa"/],
    [['factory.managed=false', 'factory.role=docker', 'factory.route=qa'], /factory\.managed: expected "true"/],
    [['factory.managed=true', 'factory.role=docker', 'factory.route=qa', 'malformed'], /malformed entry/],
    [['factory.managed=true', 'factory.role=docker', 12], /non-string entry/],
    [null, /JSON string array/],
  ];
  for (const [labels, pattern] of cases) {
    assert.throws(() => parseDockerDaemonLabels(labels, { route: 'qa' }), pattern);
  }
  assert.throws(() => parseDockerDaemonLabelsJson('not-json', { route: 'qa' }), /not valid JSON/);
  assert.throws(
    () => parseDockerInfoIdentity('27.5.1|null', { route: 'qa' }),
    /JSON string array/,
  );
  assert.throws(
    () => parseDockerInfoIdentity('|[]', { route: 'qa' }),
    /unexpected response/,
  );
});

test('real Docker CLI integration against a temporary mock Unix socket verifies info template and label array shape', async (t) => {
  const root = mkdtempRoot(t);
  const probe = spawnSync('docker', ['--version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    t.skip('docker CLI is not installed');
    return;
  }
  const socketPath = path.join(root, 'mock-docker.sock');
  const dockerConfig = path.join(root, 'docker-config');
  fs.mkdirSync(dockerConfig, { recursive: true });
  const requests = [];
  const labels = ['factory.managed=true', 'factory.role=docker', 'factory.route=qa'];
  const info = {
    ID: 'mock-engine',
    ServerVersion: '27.5.1',
    Labels: labels,
    Name: 'mock',
    Containers: 0,
    Images: 0,
    Driver: 'overlay2',
    DockerRootDir: '/var/lib/docker',
    OperatingSystem: 'Mock',
    OSType: 'linux',
    Architecture: 'x86_64',
    NCPU: 1,
    MemTotal: 1024,
    IndexServerAddress: 'https://index.docker.io/v1/',
    SecurityOptions: [],
    Warnings: null,
  };
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Api-Version', '1.47');
    if (req.url.endsWith('/_ping')) {
      res.end('OK');
      return;
    }
    if (req.url.endsWith('/version')) {
      res.end(
        JSON.stringify({
          Version: '27.5.1',
          ApiVersion: '1.47',
          MinAPIVersion: '1.24',
          Os: 'linux',
          Arch: 'amd64',
          Components: [{ Name: 'Engine', Version: '27.5.1' }],
        }),
      );
      return;
    }
    if (req.url.endsWith('/info')) {
      res.end(JSON.stringify(info));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ message: `not found ${req.url}` }));
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  );

  const baseEnv = {
    ...process.env,
    DOCKER_HOST: `unix://${socketPath}`,
    DOCKER_CONFIG: dockerConfig,
  };
  delete baseEnv.DOCKER_CONTEXT;
  const runDockerCli = (args, env = baseEnv) =>
    new Promise((resolve, reject) => {
      const child = spawn('docker', args, { env });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      child.once('error', reject);
      child.once('close', (status) => resolve({ status, stdout, stderr }));
    });

  const infoVersion = await runDockerCli(['info', '--format', '{{.ServerVersion}}']);
  assert.equal(infoVersion.status, 0, infoVersion.stderr);
  assert.equal(infoVersion.stdout.trim(), '27.5.1');

  const wrongInfoTemplate = await runDockerCli([
    'info',
    '--format',
    '{{.Server.Version}}',
  ]);
  assert.notEqual(wrongInfoTemplate.status, 0);
  assert.match(wrongInfoTemplate.stderr, /can't evaluate field Server|Server\.Version/i);

  const fetchedLabels = await runDockerCli(['info', '--format', '{{json .Labels}}']);
  assert.equal(fetchedLabels.status, 0, fetchedLabels.stderr);
  assert.ok(fetchedLabels.stdout.trim().startsWith('['));
  assert.equal(
    parseDockerDaemonLabelsJson(fetchedLabels.stdout, { route: 'qa' })['factory.route'],
    'qa',
  );
  assert.throws(
    () => parseDockerDaemonLabelsJson(fetchedLabels.stdout, { route: 'other' }),
    /factory\.route: expected "other"/,
  );

  const versionTemplate = await runDockerCli(['version', '--format', '{{.Server.Version}}']);
  assert.equal(versionTemplate.status, 0, versionTemplate.stderr);
  assert.equal(versionTemplate.stdout.trim(), '27.5.1');
  assert.ok(requests.some((line) => line.endsWith('/info')));
  assert.ok(requests.some((line) => line.endsWith('/version')));
});

function mkdtempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-phase14-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
