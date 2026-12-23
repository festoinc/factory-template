import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { writeFileAtomic } from './atomic.mjs';
import {
  CUSTOM_MEMBER_IMAGE_PROFILE,
  MEMBER_DOCKER_HOST,
  MEMBER_DOCKER_SOCKET_DIR,
  MEMBER_DOCKER_SOCKET_PATH,
  MEMBER_IMAGE_PROFILES,
  configureReview,
  computeDockerCompanionSpecHash,
  computeMemberSpecHash,
  computeNginxSpecHash,
  computeUiSpecHash,
  isSupportedMemberImageName,
  loadAndValidateInputs,
} from './config.mjs';
import { DockerClient } from './docker.mjs';
import { DockerError, InstallError } from './errors.mjs';
import { generateMembersMapYaml, generateNginxConfig } from './generators.mjs';
import {
  checkGatewayHealth,
  checkUiHealth,
  waitForContainerDockerHealth,
  waitForDockerHealth,
} from './health.mjs';
import { redact } from './redact.mjs';
import {
  buildUiSnapshot,
  loadFlowDefinition,
  writeUiSnapshot,
} from './ui.mjs';

const NGINX_IMAGE = 'nginx:1.27-alpine';
const NGINX_CONTAINER = 'factory-nginx';
const NGINX_PORT_BIND = '127.0.0.1:9000:80';
const GATEWAY_URL = 'http://127.0.0.1:9000';
const NETWORK = 'factory-net';
const UI_IMAGE = 'factory-ui:local';
const UI_CONTAINER = 'factory-ui';
const UI_PORT = 3000;
const UI_DATA_DIR = '/ui-data';
const UI_GATEWAY_URL = 'http://factory-nginx';
export const DOCKER_COMPANION_IMAGE = 'docker:27.5.1-dind';
export const DOCKER_COMPANION_ROLE = 'docker';
export const DOCKER_NETWORK_ROLE = 'docker-network';

function log(message) {
  console.log(`[install] ${message}`);
}

function logError(message) {
  console.error(`[install] ${message}`);
}

function timeoutFromEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

function isDockerEnabled(member) {
  return (member.dockerAccess ?? 'disabled') === 'isolated' && Boolean(member.dockerCompanionName);
}

function ensureMemberDirs(member) {
  try {
    fs.mkdirSync(member.workspaceDir, { recursive: true });
    fs.mkdirSync(member.dataDir, { recursive: true });
    if (isDockerEnabled(member)) {
      fs.mkdirSync(member.dockerSocketDir, { recursive: true, mode: 0o700 });
    }
  } catch (err) {
    throw new InstallError(
      `Failed to create member directories for ${member.route}: ${err.message}`,
    );
  }
}

function ensureDockerCompanionDirs(member) {
  try {
    fs.mkdirSync(member.workspaceDir, { recursive: true });
    fs.mkdirSync(member.dockerEngineDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(member.dockerSocketDir, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw new InstallError(
      `Failed to create Docker companion directories for ${member.route}: ${err.message}`,
    );
  }
}

export function resolveMemberImages(docker, inputs, contextDir) {
  const builtInProfiles = new Set();
  const profilesNeedingDocker = new Set();
  const customRecipes = new Map();
  for (const member of inputs.members) {
    const profileName = member.imageProfile ?? member.image ?? 'default';
    const needsDocker = (member.dockerAccess ?? 'disabled') === 'isolated';
    if (profileName === CUSTOM_MEMBER_IMAGE_PROFILE) {
      if (
        typeof member.imageTag !== 'string' ||
        typeof member.dockerfileAbs !== 'string' ||
        typeof member.contextDir !== 'string'
      ) {
        throw new InstallError(
          `Member ${member.route} is missing resolved custom image recipe details`,
        );
      }
      const parents = Array.isArray(member.customParentProfiles)
        ? member.customParentProfiles
        : [];
      for (const parent of parents) {
        if (!isSupportedMemberImageName(parent) || parent === CUSTOM_MEMBER_IMAGE_PROFILE) {
          throw new InstallError(`Unknown custom image parent profile "${parent}"`);
        }
        builtInProfiles.add(parent);
        if (needsDocker) profilesNeedingDocker.add(parent);
      }
      const key = `${member.contextDir}\0${member.imageTag}`;
      let recipe = customRecipes.get(key);
      if (!recipe) {
        recipe = {
          key,
          tag: member.imageTag,
          dockerfile: member.dockerfile,
          dockerfileAbs: member.dockerfileAbs,
          contextDir: member.contextDir,
          recipeHash: member.dockerfileSha256,
          routes: [],
        };
        customRecipes.set(key, recipe);
      }
      recipe.routes.push(member.route);
      continue;
    }
    if (!isSupportedMemberImageName(profileName)) {
      throw new InstallError(`Unknown member image profile "${profileName}"`);
    }
    builtInProfiles.add(profileName);
    if (needsDocker) profilesNeedingDocker.add(profileName);
  }

  const images = new Map();
  for (const name of [...builtInProfiles].sort()) {
    if (!isSupportedMemberImageName(name) || name === CUSTOM_MEMBER_IMAGE_PROFILE) {
      throw new InstallError(`Unknown member image profile "${name}"`);
    }
    const profile = MEMBER_IMAGE_PROFILES[name];
    const installDocker = profilesNeedingDocker.has(name);
    const buildArgs = installDocker
      ? { ...profile.buildArgs, INSTALL_DOCKER: '1' }
      : { ...profile.buildArgs };
    log(
      `Building ${profile.tag} from docker/team-member (profile ${profile.name}, runtime ${profile.runtimeImage}, docker_client=${installDocker ? 'enabled' : 'disabled'})`,
    );
    docker.buildImage(profile.tag, contextDir, buildArgs);
    const imageId = docker.imageId(profile.tag);
    if (!imageId) {
      throw new InstallError(`Docker did not return an image ID for ${profile.tag}`);
    }
    images.set(profile.name, {
      name: profile.name,
      tag: profile.tag,
      imageId,
    });
    log(`Built ${profile.tag} (${imageId})`);
  }

  const recipes = [...customRecipes.values()].sort((a, b) => {
    if (a.tag !== b.tag) return a.tag < b.tag ? -1 : 1;
    return a.contextDir < b.contextDir ? -1 : a.contextDir > b.contextDir ? 1 : 0;
  });
  for (const recipe of recipes) {
    recipe.routes.sort();
    log(
      `Building custom member image ${recipe.tag} for ${recipe.routes.join(', ')} from ${recipe.dockerfile} (context ${recipe.contextDir})`,
    );
    docker.buildImage(recipe.tag, recipe.contextDir, {
      dockerfile: recipe.dockerfileAbs,
    });
    const imageId = docker.imageId(recipe.tag);
    if (!imageId) {
      throw new InstallError(`Docker did not return an image ID for ${recipe.tag}`);
    }
    const key = `custom:${recipe.tag}`;
    images.set(key, {
      name: CUSTOM_MEMBER_IMAGE_PROFILE,
      profile: CUSTOM_MEMBER_IMAGE_PROFILE,
      tag: recipe.tag,
      imageId,
      dockerfile: recipe.dockerfile,
      contextDir: recipe.contextDir,
      recipeHash: recipe.recipeHash,
      routes: [...recipe.routes],
    });
    log(`Built ${recipe.tag} (${imageId})`);
  }
  return images;
}

function resolveImageForMember(member, images) {
  const profileName = member.imageProfile ?? member.image ?? 'default';
  const keys = [];
  if (profileName === CUSTOM_MEMBER_IMAGE_PROFILE) {
    if (typeof member.imageKey === 'string') keys.push(member.imageKey);
    if (typeof member.imageTag === 'string') keys.push(`custom:${member.imageTag}`);
  } else {
    keys.push(profileName);
  }
  const fallback = {
    tag:
      member.imageTag ??
      MEMBER_IMAGE_PROFILES[profileName]?.tag ??
      MEMBER_IMAGE_PROFILES.default.tag,
    imageId: images,
  };
  if (images instanceof Map) {
    for (const key of keys) {
      if (images.has(key)) {
        const entry = images.get(key);
        if (typeof entry === 'string') {
          return {
            tag: member.imageTag ?? MEMBER_IMAGE_PROFILES[profileName]?.tag ?? entry,
            imageId: entry,
          };
        }
        return entry;
      }
    }
    throw new InstallError(
      `No resolved image for member ${member.route} (profile ${profileName})`,
    );
  }
  if (images && typeof images === 'object' && !Array.isArray(images)) {
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(images, key)) {
        const entry = images[key];
        if (typeof entry === 'string') {
          return {
            tag: member.imageTag ?? MEMBER_IMAGE_PROFILES[profileName]?.tag ?? entry,
            imageId: entry,
          };
        }
        return entry;
      }
    }
    throw new InstallError(
      `No resolved image for member ${member.route} (profile ${profileName})`,
    );
  }
  return fallback;
}

export const CUSTOM_IMAGE_PROBE_SCRIPT = [
  'fail=0',
  'note() { printf "%s\\n" "$1"; fail=1; }',
  '[ "$(id -u)" = "0" ] || note "runtime user is not root (uid $(id -u)); the factory entrypoint requires a root-compatible user"',
  'command -v bash >/dev/null 2>&1 || note "bash is missing (required by the factory entrypoint)"',
  'command -v curl >/dev/null 2>&1 || note "curl is missing (required by the health check)"',
  'if command -v node >/dev/null 2>&1; then',
  '  node_version="$(node -p \'process.versions.node\' 2>/dev/null || true)"',
  '  case "${node_version}" in',
  '    24.*) ;;',
  '    *) note "Node 24 is required (found ${node_version:-none})" ;;',
  '  esac',
  'else',
  '  note "node is missing (Node 24 is required)"',
  'fi',
  'if [ -x /usr/local/bin/pi ] || command -v pi >/dev/null 2>&1; then :; else note "Pi CLI is missing"; fi',
  '[ -x /usr/local/bin/docker-entrypoint.sh ] || note "factory entrypoint /usr/local/bin/docker-entrypoint.sh is missing or not executable"',
  'for required_file in \\',
  '  /app/package.json \\',
  '  /app/dist/config.js \\',
  '  /app/dist/db.js \\',
  '  /app/dist/server.js \\',
  '  /app/dist/documents.js \\',
  '  /app/dist/lessons.js \\',
  '  /app/dist/prompts.js \\',
  '  /app/dist/worker.js \\',
  '  /app/dist/pi-runner.js \\',
  '  /app/node_modules/@earendil-works/pi-coding-agent/package.json \\',
  '  /app/node_modules/playwright/package.json',
  'do',
  '  [ -f "${required_file}" ] || note "required runtime file is missing: ${required_file}"',
  'done',
  'exit "${fail}"',
].join('\n');

function customImageMetadataProblems(imageInfo) {
  const problems = [];
  const config = imageInfo && typeof imageInfo === 'object' ? imageInfo.Config : null;
  if (!config || typeof config !== 'object') {
    return ['Docker image metadata is missing Config'];
  }

  const entrypointValue = config.Entrypoint;
  const entrypoint = Array.isArray(entrypointValue)
    ? entrypointValue.map((entry) => String(entry))
    : typeof entrypointValue === 'string' && entrypointValue.trim().length > 0
      ? [entrypointValue]
      : [];
  const entrypointExecutable = entrypoint.length > 0 ? entrypoint[0].trim() : '';
  if (entrypointExecutable !== '/usr/local/bin/docker-entrypoint.sh') {
    problems.push(
      `missing factory entrypoint executable /usr/local/bin/docker-entrypoint.sh in image ENTRYPOINT (found ${
        entrypointExecutable ? JSON.stringify(entrypointExecutable) : 'none'
      })`,
    );
  }

  const healthcheck = config.Healthcheck;
  const healthTest = healthcheck && Array.isArray(healthcheck.Test) ? healthcheck.Test : null;
  if (
    !healthTest ||
    healthTest.length === 0 ||
    String(healthTest[0]).toUpperCase() === 'NONE'
  ) {
    problems.push('missing Docker HEALTHCHECK for the member /health endpoint');
  } else if (!healthTest.map((entry) => String(entry)).join(' ').includes('/health')) {
    problems.push('Docker HEALTHCHECK does not probe the member /health endpoint');
  }

  const userValue =
    config.User === undefined || config.User === null ? '' : String(config.User).trim();
  const userPart = userValue.split(':')[0];
  const compatibleUser =
    userValue === '' || userPart === 'root' || userPart === '0';
  if (!compatibleUser) {
    problems.push(
      `incompatible USER "${userValue}" (the factory runtime requires root/uid 0)`,
    );
  }

  return problems;
}

export function preflightCustomImages(docker, inputs, images) {
  const groups = new Map();
  for (const member of inputs.members) {
    const profileName = member.imageProfile ?? member.image ?? 'default';
    if (profileName !== CUSTOM_MEMBER_IMAGE_PROFILE) continue;
    const image = resolveImageForMember(member, images);
    const key = image.tag || member.imageTag;
    let group = groups.get(key);
    if (!group) {
      group = { image, routes: [] };
      groups.set(key, group);
    }
    group.routes.push(member.route);
  }

  const ordered = [...groups.values()].sort((a, b) => {
    const tagA = a.image.tag || '';
    const tagB = b.image.tag || '';
    return tagA < tagB ? -1 : tagA > tagB ? 1 : 0;
  });
  for (const group of ordered) {
    group.routes.sort();
    const { image, routes } = group;
    const problems = [];
    let info = null;
    try {
      info = docker.inspectImage(image.tag);
      problems.push(...customImageMetadataProblems(info));
    } catch (err) {
      problems.push(
        `unable to inspect image: ${redact(err && err.message ? err.message : String(err))}`,
      );
    }
    if (info) {
      try {
        const probe = docker.probeImage(image.tag, CUSTOM_IMAGE_PROBE_SCRIPT);
        if (!probe || probe.status !== 0) {
          const output = redact(
            `${(probe && probe.stdout) || ''}${(probe && probe.stderr) || ''}`.trim(),
          );
          problems.push(
            `runtime compatibility probe failed${
              output ? `: ${output}` : ` (exit ${probe ? probe.status : 'unknown'})`
            }`,
          );
        }
      } catch (err) {
        problems.push(
          `runtime compatibility probe could not run: ${redact(
            err && err.message ? err.message : String(err),
          )}`,
        );
      }
    }
    if (problems.length > 0) {
      throw new InstallError(
        `Custom member image ${image.tag} (${image.imageId}) for ${routes.join(', ')} is incompatible:\n- ${problems.join('\n- ')}\nUse a Dockerfile that extends team-member:local or team-member:debian-full and keeps the factory entrypoint, health check, root-compatible user, Node 24, Pi and /app runtime files.`,
        { route: routes[0], image: image.tag },
      );
    }
    log(`Custom member image ${image.tag} passed compatibility preflight (${routes.join(', ')})`);
  }
  return groups;
}

export const DOCKER_TOOLING_PROBE_SCRIPT = [
  'set -eu',
  'docker --version >/dev/null',
  'docker buildx version >/dev/null',
  'docker compose version >/dev/null',
  'echo docker-tooling-ok',
].join('\n');

export function preflightDockerTooling(docker, inputs, images) {
  const groups = new Map();
  for (const member of inputs.members) {
    if (!isDockerEnabled(member)) continue;
    const image = resolveImageForMember(member, images);
    const key = image.tag || member.imageTag || member.image;
    let group = groups.get(key);
    if (!group) {
      group = { image, routes: [] };
      groups.set(key, group);
    }
    group.routes.push(member.route);
  }
  const ordered = [...groups.values()].sort((a, b) => {
    const tagA = a.image.tag || '';
    const tagB = b.image.tag || '';
    return tagA < tagB ? -1 : tagA > tagB ? 1 : 0;
  });
  for (const group of ordered) {
    group.routes.sort();
    const { image, routes } = group;
    if (typeof docker.probeImage !== 'function') {
      throw new InstallError(
        `Cannot verify Docker CLI, Buildx and Compose in image ${image.tag} for docker_access: isolated member(s) ${routes.join(', ')}: Docker client has no image probe method`,
        { route: routes[0], image: image.tag },
      );
    }
    let probe;
    try {
      probe = docker.probeImage(image.tag, DOCKER_TOOLING_PROBE_SCRIPT);
    } catch (err) {
      throw new InstallError(
        `Unable to probe Docker CLI, Buildx and Compose in image ${image.tag} for docker_access: isolated member(s) ${routes.join(', ')}: ${redact(
          err && err.message ? err.message : String(err),
        )}`,
        { route: routes[0], image: image.tag },
      );
    }
    if (!probe || probe.status !== 0) {
      const output = redact(
        `${(probe && probe.stdout) || ''}${(probe && probe.stderr) || ''}`.trim(),
      );
      throw new InstallError(
        `Image ${image.tag} for docker_access: isolated member(s) ${routes.join(', ')} does not have working Docker CLI, Buildx and Compose commands. Build the profile with INSTALL_DOCKER=1 or extend an enabled team-member image.${
          output ? `\n${output}` : ''
        }`,
        { route: routes[0], image: image.tag },
      );
    }
    log(`Docker tooling verified in image ${image.tag} (${routes.join(', ')})`);
  }
  return groups;
}

function ownedResourceConflict(kind, name, detail) {
  return new InstallError(
    `${kind} name conflict: ${name} already exists but is not a factory-managed ${detail}. Remove or rename it before running install.sh.`,
  );
}

function labelsOwnedBy(labels, role, route) {
  if (!labels || typeof labels !== 'object') return false;
  if (labels['factory.managed'] !== 'true') return false;
  if (labels['factory.role'] !== role) return false;
  if (route !== undefined && labels['factory.route'] !== route) return false;
  return true;
}

function resolveDockerCompanionImage(docker) {
  const tag = DOCKER_COMPANION_IMAGE;
  let imageId;
  try {
    if (typeof docker.ensureImage === 'function') {
      imageId = docker.ensureImage(tag);
    } else if (typeof docker.imageId === 'function') {
      imageId = docker.imageId(tag);
    } else {
      throw new InstallError(`Docker client cannot resolve required image ${tag}`);
    }
  } catch (err) {
    throw new InstallError(
      `Required Docker companion image ${tag} is not available: ${redact(
        err && err.message ? err.message : String(err),
      )}`,
    );
  }
  if (typeof imageId !== 'string' || imageId.trim().length === 0) {
    throw new InstallError(`Docker did not return an image ID for required companion image ${tag}`);
  }
  return { tag, imageId: imageId.trim() };
}

export function preflightDockerAccess(docker, inputs) {
  for (const member of inputs.members) {
    const existingMember = docker.inspectContainer(member.name);
    if (existingMember) {
      const labels = (existingMember.Config && existingMember.Config.Labels) || {};
      if (!labelsOwnedBy(labels, 'member', member.route)) {
        throw ownedResourceConflict('Container', member.name, 'member container');
      }
    }
  }

  const enabledMembers = inputs.members.filter(isDockerEnabled);
  for (const member of enabledMembers) {
    const existingCompanion = docker.inspectContainer(member.dockerCompanionName);
    if (existingCompanion) {
      const labels = (existingCompanion.Config && existingCompanion.Config.Labels) || {};
      if (!labelsOwnedBy(labels, DOCKER_COMPANION_ROLE, member.route)) {
        throw ownedResourceConflict(
          'Container',
          member.dockerCompanionName,
          `Docker companion for route ${member.route}`,
        );
      }
    }
    if (typeof docker.inspectNetwork === 'function') {
      const existingNetwork = docker.inspectNetwork(member.dockerNetwork);
      if (existingNetwork) {
        const labels = existingNetwork.Labels || {};
        if (!labelsOwnedBy(labels, DOCKER_NETWORK_ROLE, member.route)) {
          throw ownedResourceConflict(
            'Docker network',
            member.dockerNetwork,
            `route network for ${member.route}`,
          );
        }
      }
    }
  }

  const companionImage =
    enabledMembers.length > 0 ? resolveDockerCompanionImage(docker) : null;
  return { companionImage };
}

function appendResourceLimitArgs(args, limits) {
  if (!limits || typeof limits !== 'object') return;
  if (limits.cpus !== undefined) args.push('--cpus', String(limits.cpus));
  if (limits.memory !== undefined) args.push('--memory', String(limits.memory));
}

export function buildDockerCompanionRunArgs(member, specHash, image) {
  const args = [
    '--name',
    member.dockerCompanionName,
    '--network',
    member.dockerNetwork,
    '--network-alias',
    'docker',
    '--restart',
    'unless-stopped',
    '--label',
    'factory.managed=true',
    '--label',
    `factory.role=${DOCKER_COMPANION_ROLE}`,
    '--label',
    `factory.route=${member.route}`,
    '--label',
    `factory.spec-hash=${specHash}`,
    '--label',
    `factory.image=${image.imageId}`,
    '--label',
    `factory.image-tag=${image.tag}`,
  ];
  appendResourceLimitArgs(args, member.dockerResources);
  args.push(
    '--privileged',
    '--entrypoint',
    'dockerd',
    '-v',
    `${member.workspaceDir}:/workspace:rw`,
    '-v',
    `${member.dockerEngineDir}:/var/lib/docker:rw`,
    '-v',
    `${member.dockerSocketDir}:${MEMBER_DOCKER_SOCKET_DIR}:rw`,
    image.tag,
    `--host=unix://${MEMBER_DOCKER_SOCKET_PATH}`,
    '--data-root=/var/lib/docker',
    '--pidfile=/var/run/docker.pid',
    '--label=factory.managed=true',
    '--label=factory.role=docker',
    `--label=factory.route=${member.route}`,
  );
  return args;
}

function createDockerCompanion(docker, member, specHash, image) {
  const args = buildDockerCompanionRunArgs(member, specHash, image);
  docker.runDetached(args);
  log(
    `Docker companion for ${member.route}: created ${member.dockerCompanionName} (${image.tag}, ${image.imageId})`,
  );
}

function companionSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitForDockerCompanion(
  docker,
  companion,
  { timeoutMs = 60000, intervalMs = 500, sleep = companionSleep } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let lastProblem = 'no readiness response';
  const timeoutError = () =>
    new InstallError(
      `Timed out after ${timeoutMs}ms waiting for Docker companion ${companion.name} to become ready: ${lastProblem}`,
      { route: companion.route },
    );
  while (true) {
    const remainingBeforeInspect = Math.max(1, deadline - Date.now());
    let info = null;
    try {
      info = docker.inspectContainer(companion.name, { timeoutMs: remainingBeforeInspect });
    } catch (err) {
      const detail = redact(err && err.message ? err.message : String(err));
      lastProblem = `inspect failed: ${detail}`;
      if (/timed out/i.test(detail) || Date.now() >= deadline) {
        throw timeoutError();
      }
      await sleep(Math.min(intervalMs, Math.max(1, deadline - Date.now())));
      continue;
    }
    if (!info) {
      throw new InstallError(
        `Docker companion ${companion.name} disappeared while waiting for readiness`,
        { route: companion.route },
      );
    }
    const state = info.State || {};
    if (state.Running !== true) {
      throw new InstallError(
        `Docker companion ${companion.name} is not running (status: ${state.Status || 'unknown'})`,
        { route: companion.route },
      );
    }
    let probe = null;
    const remainingMs = Math.max(1, deadline - Date.now());
    try {
      if (typeof docker.execResult === 'function') {
        probe = docker.execResult(
          companion.name,
          [
            'docker',
            '-H',
            companion.host,
            'info',
            '--format',
            '{{.ServerVersion}}',
          ],
          { allowFailure: true, timeoutMs: remainingMs },
        );
      } else if (typeof docker.exec === 'function') {
        probe = {
          status: 0,
          stdout: docker.exec(companion.name, [
            'docker',
            '-H',
            companion.host,
            'info',
            '--format',
            '{{.ServerVersion}}',
          ]),
          stderr: '',
        };
      } else {
        probe = { status: 1, stdout: '', stderr: 'Docker client has no exec method' };
      }
    } catch (err) {
      probe = {
        status: 1,
        stdout: '',
        stderr: err && err.message ? err.message : String(err),
      };
    }
    const version = String((probe && probe.stdout) || '').trim();
    if (probe && probe.status === 0 && version) return version;
    const detail = redact(
      `${(probe && probe.stderr) || ''}${(probe && probe.stdout) || ''}`.trim(),
    );
    lastProblem = detail || `exit ${probe ? probe.status : 'unknown'}`;
    if (Date.now() >= deadline) {
      throw timeoutError();
    }
    await sleep(Math.min(intervalMs, Math.max(1, deadline - Date.now())));
  }
}

function containerNetworkNames(container) {
  const networks =
    (container && container.NetworkSettings && container.NetworkSettings.Networks) ||
    (container && container.networks) ||
    {};
  return new Set(Object.keys(networks || {}));
}

function stopContainerIfRunning(docker, nameOrId, containerInfo, label) {
  if (!containerInfo || !containerInfo.State || containerInfo.State.Running !== true) return false;
  if (typeof docker.stopContainer !== 'function') return false;
  docker.stopContainer(nameOrId, 30);
  log(`${label}: stopped`);
  return true;
}

function stopOwnedMemberBeforeEngine(docker, route) {
  if (!route) return;
  const memberName = `factory-${route}`;
  let info = null;
  try {
    info = docker.inspectContainer(memberName);
  } catch {
    return;
  }
  if (!info) return;
  const labels = (info.Config && info.Config.Labels) || {};
  if (
    labels['factory.managed'] !== 'true' ||
    labels['factory.role'] !== 'member' ||
    labels['factory.route'] !== route
  ) {
    return;
  }
  stopContainerIfRunning(docker, memberName, info, `Member ${route} before engine change`);
}

export async function reconcileDockerAccess(
  docker,
  inputs,
  {
    companionImage = null,
    readinessTimeoutMs = 60000,
    readinessIntervalMs = 500,
    sleep = companionSleep,
  } = {},
) {
  const enabledMembers = inputs.members.filter(isDockerEnabled);
  const enabledByRoute = new Map(enabledMembers.map((member) => [member.route, member]));
  const managed = docker.listManagedContainers();

  for (const container of managed) {
    const labels = (container.Config && container.Config.Labels) || {};
    if (labels['factory.role'] !== DOCKER_COMPANION_ROLE) continue;
    const name = String(container.Name || '').replace(/^\//, '');
    const route = labels['factory.route'];
    const desired = route ? enabledByRoute.get(route) : null;
    const expectedName = desired ? desired.dockerCompanionName : null;
    if (!route || !expectedName || name !== expectedName) {
      if (route) stopOwnedMemberBeforeEngine(docker, route);
      log(
        `Removing stale Docker companion container ${name || container.Id}${
          route ? ` (route ${route})` : ''
        }`,
      );
      stopContainerIfRunning(
        docker,
        container.Id || name,
        container,
        `Docker companion ${name || container.Id}`,
      );
      docker.removeContainer(container.Id || name);
    }
  }

  if (enabledMembers.length > 0 && !companionImage) {
    companionImage = resolveDockerCompanionImage(docker);
  }
  const reconciled = new Map();
  for (const member of enabledMembers) {
    ensureDockerCompanionDirs(member);
    const label = {
      'factory.managed': 'true',
      'factory.role': DOCKER_NETWORK_ROLE,
      'factory.route': member.route,
    };
    if (docker.ensureNetwork(member.dockerNetwork, { labels: label })) {
      log(`Created Docker route network ${member.dockerNetwork}`);
    }
    const specHash = computeDockerCompanionSpecHash({
      member,
      imageId: companionImage.imageId,
      imageTag: companionImage.tag,
    });
    const existing = docker.inspectContainer(member.dockerCompanionName);
    if (!existing) {
      stopOwnedMemberBeforeEngine(docker, member.route);
      createDockerCompanion(docker, member, specHash, companionImage);
    } else {
      const labels = (existing.Config && existing.Config.Labels) || {};
      const sameSpec =
        labels['factory.spec-hash'] === specHash &&
        existing.Image === companionImage.imageId;
      if (sameSpec) {
        if (existing.State && existing.State.Running === true) {
          log(`Docker companion for ${member.route}: unchanged (${member.dockerCompanionName})`);
        } else {
          docker.startContainer(member.dockerCompanionName);
          log(
            `Docker companion for ${member.route}: started existing container ${member.dockerCompanionName}`,
          );
        }
      } else {
        stopOwnedMemberBeforeEngine(docker, member.route);
        log(
          `Docker companion for ${member.route}: recreating ${member.dockerCompanionName} (image or configuration changed)`,
        );
        stopContainerIfRunning(
          docker,
          member.dockerCompanionName,
          existing,
          `Docker companion ${member.dockerCompanionName}`,
        );
        docker.removeContainer(member.dockerCompanionName);
        createDockerCompanion(docker, member, specHash, companionImage);
      }
    }
    const companion = {
      name: member.dockerCompanionName,
      route: member.route,
      host: MEMBER_DOCKER_HOST,
    };
    const version = await waitForDockerCompanion(docker, companion, {
      timeoutMs: readinessTimeoutMs,
      intervalMs: readinessIntervalMs,
      sleep,
    });
    log(`Docker companion for ${member.route}: ready (server ${version})`);
    reconciled.set(member.route, {
      ...companion,
      network: member.dockerNetwork,
      specHash,
      imageId: companionImage.imageId,
    });
  }
  return reconciled;
}

export function cleanupObsoleteDockerAccess(docker, inputs) {
  const enabledRoutes = new Set(
    inputs.members.filter(isDockerEnabled).map((member) => member.route),
  );
  const desiredNetworks = new Set(
    inputs.members
      .filter(isDockerEnabled)
      .map((member) => member.dockerNetwork),
  );

  if (typeof docker.listManagedNetworks === 'function') {
    for (const network of docker.listManagedNetworks()) {
      const labels = network.Labels || {};
      if (labels['factory.role'] !== DOCKER_NETWORK_ROLE) continue;
      const name = network.Name || network.Id;
      const route = labels['factory.route'];
      if (!desiredNetworks.has(name) || !enabledRoutes.has(route)) {
        log(`Removing obsolete Docker route network ${name}`);
        docker.removeNetwork(network.Id || name);
      }
    }
  }

  const membersRoot = path.join(inputs.repoRoot, 'members');
  if (!fs.existsSync(membersRoot)) return;
  for (const entry of fs.readdirSync(membersRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (enabledRoutes.has(entry.name)) continue;
    const socketDir = path.join(membersRoot, entry.name, 'docker-socket');
    if (fs.existsSync(socketDir)) {
      try {
        fs.rmSync(socketDir, { recursive: true, force: true });
        log(`Removed obsolete Docker socket directory for ${entry.name}`);
      } catch (err) {
        throw new InstallError(
          `Failed to remove obsolete Docker socket directory ${socketDir}: ${err.message}`,
        );
      }
    }
  }
}

function createMember(docker, member, specHash, image) {
  const profileName = member.imageProfile ?? member.image ?? 'default';
  const args = [
    '--name',
    member.name,
    '--network',
    NETWORK,
    '--restart',
    'unless-stopped',
    '--label',
    'factory.managed=true',
    '--label',
    'factory.role=member',
    '--label',
    `factory.route=${member.route}`,
    '--label',
    `factory.spec-hash=${specHash}`,
    '--label',
    `factory.image=${image.imageId}`,
    '--label',
    `factory.image-profile=${profileName}`,
    '--label',
    `factory.image-tag=${image.tag}`,
    '--label',
    `factory.docker-access=${member.dockerAccess ?? 'disabled'}`,
  ];
  appendResourceLimitArgs(args, member.resources);

  for (const mount of member.mounts) {
    args.push('-v', `${mount.source}:${mount.target}:${mount.mode}`);
  }
  for (const key of Object.keys(member.env).sort()) {
    args.push('-e', key);
  }
  args.push(image.tag);

  docker.runDetached(args, member.env);
  log(`Member ${member.route}: created ${member.name} (${image.tag}, ${image.imageId})`);
}

function ensureMemberRouteNetwork(docker, member) {
  if (!isDockerEnabled(member)) return;
  const info = docker.inspectContainer(member.name);
  if (!info) return;
  const attached = containerNetworkNames(info);
  if (!attached.has(member.dockerNetwork)) {
    docker.networkConnect(member.dockerNetwork, member.name);
    log(`Member ${member.route}: attached to route network ${member.dockerNetwork}`);
  }
}

export function reconcileMembers(docker, inputs, images) {
  const members = inputs.members;
  for (const member of members) ensureMemberDirs(member);

  const managed = docker.listManagedContainers();
  const existingByRoute = new Map();

  for (const member of members) {
    const existing = docker.inspectContainer(member.name);
    if (!existing) continue;
    const labels = (existing.Config && existing.Config.Labels) || {};
    if (
      labels['factory.managed'] !== 'true' ||
      labels['factory.role'] !== 'member' ||
      labels['factory.route'] !== member.route
    ) {
      throw new InstallError(
        `Container name conflict: ${member.name} already exists but is not a member container managed by this installer. Remove or rename it before running install.sh.`,
      );
    }
    existingByRoute.set(member.route, existing);
  }

  const desiredRoutes = new Set(members.map((member) => member.route));
  for (const container of managed) {
    const labels = (container.Config && container.Config.Labels) || {};
    if (labels['factory.role'] !== 'member') continue;
    const name = String(container.Name || '').replace(/^\//, '');
    const route = labels['factory.route'];
    if (!route || !desiredRoutes.has(route) || name !== `factory-${route}`) {
      log(
        `Removing stale member container ${name || container.Id}${route ? ` (route ${route})` : ''}`,
      );
      stopContainerIfRunning(
        docker,
        container.Id || name,
        container,
        `Stale member ${name || container.Id}`,
      );
      docker.removeContainer(container.Id || name);
    }
  }

  for (const member of members) {
    const image = resolveImageForMember(member, images);
    const specHash = computeMemberSpecHash(member, image.imageId);
    const existing = existingByRoute.get(member.route);

    if (!existing) {
      createMember(docker, member, specHash, image);
      ensureMemberRouteNetwork(docker, member);
      continue;
    }

    const labels = (existing.Config && existing.Config.Labels) || {};
    const sameSpec =
      labels['factory.spec-hash'] === specHash && existing.Image === image.imageId;
    if (sameSpec) {
      if (existing.State && existing.State.Running === true) {
        log(`Member ${member.route}: unchanged (${member.name})`);
      } else {
        docker.startContainer(member.name);
        log(`Member ${member.route}: started existing container ${member.name}`);
      }
    } else {
      log(
        `Member ${member.route}: recreating ${member.name} (config, instruction, image profile, or image changed)`,
      );
      stopContainerIfRunning(docker, member.name, existing, `Member ${member.route}`);
      docker.removeContainer(member.name);
      createMember(docker, member, specHash, image);
    }
    ensureMemberRouteNetwork(docker, member);
  }
}

function runNginxContainer(docker, specHash, configPath) {
  const args = [
    '--name',
    NGINX_CONTAINER,
    '--network',
    NETWORK,
    '-p',
    NGINX_PORT_BIND,
    '--restart',
    'unless-stopped',
    '--label',
    'factory.managed=true',
    '--label',
    'factory.role=nginx',
    '--label',
    `factory.spec-hash=${specHash}`,
    '--label',
    `factory.image=${NGINX_IMAGE}`,
    '-v',
    `${configPath}:/etc/nginx/conf.d/default.conf:ro`,
    NGINX_IMAGE,
  ];
  docker.runDetached(args);
}

function reconcileNginx(docker, configPath, configContent) {
  const specHash = computeNginxSpecHash({
    image: NGINX_IMAGE,
    configContent,
    configPath,
    portBind: NGINX_PORT_BIND,
    network: NETWORK,
  });

  const existing = docker.inspectContainer(NGINX_CONTAINER);
  if (existing) {
    const labels = (existing.Config && existing.Config.Labels) || {};
    if (
      labels['factory.managed'] !== 'true' ||
      labels['factory.role'] !== 'nginx'
    ) {
      throw new InstallError(
        `Container name conflict: ${NGINX_CONTAINER} already exists but is not the nginx container managed by this installer. Remove or rename it before running install.sh.`,
      );
    }

    const sameSpec = labels['factory.spec-hash'] === specHash;
    if (!sameSpec) {
      log('Nginx config changed: recreating factory-nginx to load the new config');
      docker.removeContainer(NGINX_CONTAINER);
      runNginxContainer(docker, specHash, configPath);
      log(`Nginx: created ${NGINX_CONTAINER}`);
      return;
    }

    if (existing.State && existing.State.Running === true) {
      docker.exec(NGINX_CONTAINER, ['nginx', '-t']);
      docker.exec(NGINX_CONTAINER, ['nginx', '-s', 'reload']);
      log('Nginx: config validated and reloaded');
      return;
    }

    docker.startContainer(NGINX_CONTAINER);
    log(`Nginx: started existing container ${NGINX_CONTAINER}`);
    return;
  }

  runNginxContainer(docker, specHash, configPath);
  log(`Nginx: created ${NGINX_CONTAINER}`);
}

function createUiContainer(docker, { specHash, imageId, snapshotHash, snapshotDir, memberApiToken, reviewKey, uiUser, uiPass }) {
  const args = [
    '--name',
    UI_CONTAINER,
    '--network',
    NETWORK,
    '--restart',
    'unless-stopped',
    '--label',
    'factory.managed=true',
    '--label',
    'factory.role=ui',
    '--label',
    `factory.spec-hash=${specHash}`,
    '--label',
    `factory.image=${imageId}`,
    '--label',
    `factory.snapshot-hash=${snapshotHash}`,
    '-v',
    `${snapshotDir}:${UI_DATA_DIR}:ro`,
    '-e',
    'MEMBER_API_TOKEN',
    '-e',
    'LESSON_REVIEW_KEY',
    '-e',
    'UI_USER',
    '-e',
    'UI_PASS',
    '-e',
    `GATEWAY_URL=${UI_GATEWAY_URL}`,
    '-e',
    `UI_DATA_DIR=${UI_DATA_DIR}`,
    '-e',
    `PORT=${UI_PORT}`,
    UI_IMAGE,
  ];
  docker.runDetached(args, { MEMBER_API_TOKEN: memberApiToken, LESSON_REVIEW_KEY: reviewKey, UI_USER: uiUser, UI_PASS: uiPass });
  log(`UI: created ${UI_CONTAINER}`);
}

function reconcileUi(
  docker,
  { imageId, snapshotHash, snapshotDir, memberApiToken, reviewKey, uiUser, uiPass },
) {
  const specHash = computeUiSpecHash({
    imageId,
    snapshotHash,
    network: NETWORK,
    containerName: UI_CONTAINER,
    gatewayUrl: UI_GATEWAY_URL,
    dataDir: UI_DATA_DIR,
    mountSource: snapshotDir,
    mountTarget: UI_DATA_DIR,
    mountMode: 'ro',
    port: UI_PORT,
    token: memberApiToken,
    reviewKey,
    uiUser,
    uiPass,
  });

  const existing = docker.inspectContainer(UI_CONTAINER);
  if (existing) {
    const labels = (existing.Config && existing.Config.Labels) || {};
    if (
      labels['factory.managed'] !== 'true' ||
      labels['factory.role'] !== 'ui'
    ) {
      throw new InstallError(
        `Container name conflict: ${UI_CONTAINER} already exists but is not the UI container managed by this installer. Remove or rename it before running install.sh.`,
      );
    }

    const sameSpec =
      labels['factory.spec-hash'] === specHash &&
      existing.Image === imageId &&
      labels['factory.snapshot-hash'] === snapshotHash;
    if (sameSpec) {
      if (existing.State && existing.State.Running === true) {
        log(`UI: unchanged (${UI_CONTAINER})`);
      } else {
        docker.startContainer(UI_CONTAINER);
        log(`UI: started existing container ${UI_CONTAINER}`);
      }
    } else {
      log(`UI: recreating ${UI_CONTAINER} (snapshot, config, or image changed)`);
      docker.removeContainer(UI_CONTAINER);
      createUiContainer(docker, {
        specHash,
        imageId,
        snapshotHash,
        snapshotDir,
        memberApiToken,
        reviewKey,
        uiUser,
        uiPass,
      });
    }
  } else {
    createUiContainer(docker, {
      specHash,
      imageId,
      snapshotHash,
      snapshotDir,
      memberApiToken,
      reviewKey,
      uiUser,
      uiPass,
    });
  }
  return specHash;
}

function printDiagnostics(docker, inputs, nginxConfigPath, route, includeUi = false) {
  logError('--- diagnostics ---');
  const member = route
    ? inputs.members.find((entry) => entry.route === route)
    : null;
  if (member) {
    try {
      const info = docker.inspectContainer(member.name);
      if (!info) {
        logError(`member ${member.name}: container not found`);
      } else {
        const state = info.State || {};
        const health = state.Health || {};
        logError(
          `member ${member.name}: status=${state.Status || 'unknown'} running=${state.Running} health=${health.Status || 'none'}`,
        );
        if (health.Log && health.Log.length > 0) {
          const last = health.Log[health.Log.length - 1];
          if (last && last.Output) {
            logError(`member health check output: ${redact(last.Output.trim())}`);
          }
        }
      }
    } catch (err) {
      logError(`member ${member.name}: inspect failed: ${redact(err.message)}`);
    }
    try {
      const logs = docker.logsTail(member.name, 200);
      logError(`--- last logs: ${member.name} ---`);
      logError(logs === null ? '(no logs available)' : logs || '(empty)');
    } catch (err) {
      logError(`unable to read logs for ${member.name}: ${redact(err.message)}`);
    }
  }

  if (includeUi) {
    try {
      const info = docker.inspectContainer(UI_CONTAINER);
      if (!info) {
        logError(`ui ${UI_CONTAINER}: container not found`);
      } else {
        const state = info.State || {};
        const health = state.Health || {};
        logError(
          `ui ${UI_CONTAINER}: status=${state.Status || 'unknown'} running=${state.Running} health=${health.Status || 'none'}`,
        );
        if (health.Log && health.Log.length > 0) {
          const last = health.Log[health.Log.length - 1];
          if (last && last.Output) {
            logError(`ui health check output: ${redact(last.Output.trim())}`);
          }
        }
      }
      const uiLogs = docker.logsTail(UI_CONTAINER, 200);
      logError(`--- last logs: ${UI_CONTAINER} ---`);
      logError(uiLogs === null ? '(no logs available)' : uiLogs || '(empty)');
    } catch (err) {
      logError(`unable to read logs for ${UI_CONTAINER}: ${redact(err.message)}`);
    }
  }

  try {
    const nginxLogs = docker.logsTail(NGINX_CONTAINER, 200);
    logError(`--- last logs: ${NGINX_CONTAINER} ---`);
    logError(nginxLogs === null ? '(no logs available)' : nginxLogs || '(empty)');
  } catch (err) {
    logError(`unable to read logs for ${NGINX_CONTAINER}: ${redact(err.message)}`);
  }

  try {
    if (fs.existsSync(nginxConfigPath)) {
      logError(`--- generated ${nginxConfigPath} ---`);
      logError(fs.readFileSync(nginxConfigPath, 'utf8'));
    }
  } catch (err) {
    logError(`unable to read generated nginx config: ${redact(err.message)}`);
  }
}

function printSuccess(inputs, images, membersMapPath) {
  log('Install complete.');
  log(`Gateway base URL: ${GATEWAY_URL}`);
  for (const image of images.values()) {
    log(`Image (${image.name}): ${image.tag} (${image.imageId})`);
  }
  log(`Members map: ${membersMapPath}`);
  log(`Nginx container: ${NGINX_CONTAINER} (${NGINX_IMAGE}, bound to ${NGINX_PORT_BIND})`);
  log(`UI: ${GATEWAY_URL}/ui/ (Flow, Members and Lessons pages with HTTP Basic auth UI_USER/UI_PASS from .env, container ${UI_CONTAINER}, image ${UI_IMAGE})`);
  log(`UI snapshot: ${path.join(inputs.repoRoot, 'ui-data')} (mounted read-only at ${UI_DATA_DIR}; rerun .factory/install.sh from the project root to refresh)`);
  log('Routes:');
  for (const member of inputs.members) {
    log(`  ${member.route} -> ${GATEWAY_URL}/v1/${member.route}/ -> ${member.name}`);
  }
  log('Authenticated calls require: Authorization: Bearer $MEMBER_API_TOKEN (token loaded from .env; value not printed).');
}

async function main() {
  const repoRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const membersMapPath = path.join(repoRoot, 'members-map.yaml');
  const nginxConfigPath = path.join(repoRoot, 'nginx', 'members.conf');
  const dockerHealthTimeoutMs = timeoutFromEnv(
    'FACTORY_INSTALL_DOCKER_HEALTH_TIMEOUT_MS',
    300000,
  );
  const httpHealthTimeoutMs = timeoutFromEnv(
    'FACTORY_INSTALL_HTTP_HEALTH_TIMEOUT_MS',
    60000,
  );
  const uiHealthTimeoutMs = timeoutFromEnv(
    'FACTORY_INSTALL_UI_HEALTH_TIMEOUT_MS',
    dockerHealthTimeoutMs,
  );
  const dockerReadyTimeoutMs = timeoutFromEnv(
    'FACTORY_INSTALL_DOCKER_READY_TIMEOUT_MS',
    60000,
  );

  let inputs = null;
  let docker = null;
  let filesWritten = false;
  let uiStarted = false;

  try {
    inputs = loadAndValidateInputs(repoRoot);
    const flowDefinition = loadFlowDefinition(repoRoot);
    log(
      `Validated .env and global_config.yaml: provider=${inputs.provider}, members=${inputs.members
        .map((member) => member.route)
        .join(', ')}`,
    );
    if (!flowDefinition.present) {
      log('No flow.yaml found; UI flow snapshot will contain no stages until it is created');
    }

    docker = new DockerClient();
    const dockerVersion = docker.info();
    log(`Docker daemon reachable (server ${dockerVersion})`);

    const images = resolveMemberImages(
      docker,
      inputs,
      path.join(repoRoot, 'docker', 'team-member'),
    );
    preflightCustomImages(docker, inputs, images);
    preflightDockerTooling(docker, inputs, images);
    const dockerAccessPreflight = preflightDockerAccess(docker, inputs);

    if (docker.ensureNetwork(NETWORK)) {
      log(`Created Docker network ${NETWORK}`);
    } else {
      log(`Docker network ${NETWORK} already exists`);
    }

    const reviewKey = configureReview(inputs);
    await reconcileDockerAccess(docker, inputs, {
      companionImage: dockerAccessPreflight.companionImage,
      readinessTimeoutMs: dockerReadyTimeoutMs,
    });
    reconcileMembers(docker, inputs, images);
    cleanupObsoleteDockerAccess(docker, inputs);

    log('Waiting for member containers to become Docker-healthy');
    await waitForDockerHealth(docker, inputs.members, dockerHealthTimeoutMs);

    uiStarted = true;
    log(`Building ${UI_IMAGE} from ui`);
    docker.buildImage(UI_IMAGE, path.join(repoRoot, 'ui'));
    const uiImageId = docker.imageId(UI_IMAGE);
    log(`Built ${UI_IMAGE} (${uiImageId})`);

    const uiSnapshot = buildUiSnapshot(inputs, flowDefinition);
    const uiSnapshotDir = writeUiSnapshot(repoRoot, uiSnapshot);
    log(
      `Wrote UI snapshot at ${uiSnapshotDir} (${uiSnapshot.snapshotHash.slice(0, 12)})`,
    );

    reconcileUi(docker, {
      imageId: uiImageId,
      snapshotHash: uiSnapshot.snapshotHash,
      snapshotDir: uiSnapshotDir,
      memberApiToken: inputs.memberApiToken,
      reviewKey,
      uiUser: inputs.uiUser,
      uiPass: inputs.uiPass,
    });

    log('Waiting for UI container to become Docker-healthy');
    await waitForContainerDockerHealth(
      docker,
      { container: UI_CONTAINER, label: 'UI' },
      uiHealthTimeoutMs,
    );

    const membersMapContent = generateMembersMapYaml(inputs);
    const nginxConfigContent = generateNginxConfig(inputs.members);
    writeFileAtomic(membersMapPath, membersMapContent);
    writeFileAtomic(nginxConfigPath, nginxConfigContent);
    filesWritten = true;
    log(`Wrote ${membersMapPath}`);
    log(`Wrote ${nginxConfigPath}`);

    docker.validateNginxConfig({
      image: NGINX_IMAGE,
      configPath: nginxConfigPath,
      network: NETWORK,
    });
    log('Validated generated nginx config with nginx -t');

    reconcileNginx(docker, nginxConfigPath, nginxConfigContent);

    log('Checking member health and auth through nginx');
    await checkGatewayHealth({
      members: inputs.members,
      baseUrl: GATEWAY_URL,
      token: inputs.memberApiToken,
      timeoutMs: httpHealthTimeoutMs,
    });
    log('All members healthy through nginx; Authorization header pass-through verified');

    log('Checking UI health and snapshot through nginx');
    await checkUiHealth({
      baseUrl: GATEWAY_URL,
      timeoutMs: httpHealthTimeoutMs,
      forbiddenValues: inputs.secrets,
      uiUser: inputs.uiUser,
      uiPass: inputs.uiPass,
    });
    log('UI reachable through nginx (GET /ui/ and GET /api/ui/config returned 200 with Basic auth; unauthenticated rejected)');

    printSuccess(inputs, images, membersMapPath);
  } catch (err) {
    const message = redact(err && err.message ? err.message : String(err));
    logError(`ERROR ${message}`);
    if (!(err instanceof InstallError)) {
      const stack = redact(err && err.stack ? err.stack : '');
      if (stack) logError(stack);
    }
    if (docker && inputs && (err.route || filesWritten || uiStarted || err.uiFailure)) {
      printDiagnostics(
        docker,
        inputs,
        nginxConfigPath,
        err.route,
        uiStarted || err.uiFailure === true,
      );
    }
    process.exitCode = 1;
  }
}

const modulePath = fileURLToPath(import.meta.url);
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
let isMain = invokedPath === modulePath;
if (!isMain && invokedPath) {
  try {
    isMain = fs.realpathSync(invokedPath) === fs.realpathSync(modulePath);
  } catch {
    isMain = false;
  }
}
if (isMain) {
  await main();
}
