import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

import { writeFileAtomic } from './atomic.mjs';
import { inspectBootstrap, recordBootstrap } from './bootstrap.mjs';
import {
  CUSTOM_MEMBER_IMAGE_PROFILE,
  MEMBER_DOCKER_HOST,
  MEMBER_DOCKER_SOCKET_DIR,
  MEMBER_DOCKER_SOCKET_PATH,
  MEMBER_IMAGE_PROFILES,
  configureReview,
  configureTrainingCredentials,
  computeDockerCompanionSpecHash,
  computeMemberSpecHash,
  computeNginxSpecHash,
  computeUiSpecHash,
  isSupportedMemberImageName,
  loadAndValidateInputs,
  readReviewKey,
} from './config.mjs';
import { DockerClient } from './docker.mjs';
import { ConfigError, DockerError, InstallError } from './errors.mjs';
import {
  appliedWorkflowRelativePath,
  generateManagedWorkflowYaml,
  generateMembersMapYaml,
  generateNginxConfig,
} from './generators.mjs';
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
  writeVersionedUiSnapshot,
  readUiSnapshotManifest,
} from './ui.mjs';
import {
  acquireLock,
  clearPendingState,
  createOperationJournal,
  installationLabels,
  loadAppliedState,
  loadPendingState,
  newOperationId,
  readInstallationId,
  removeOperationDir,
  runtimeDir,
  saveAppliedState,
  releaseLock,
  updatePendingState,
  writeJournalFile,
} from './state.mjs';
import { writeLiveGenerationInfo } from './outputs.mjs';
import { canonicalRoleDigest, renderEffectiveAgentsMd } from './role.mjs';
import { resolveInstallSourceSnapshot, writeInstalledSourceManifest } from './source.mjs';
import {
  buildSharedFingerprints as buildSharedFingerprintsFromPlan,
  parseTeamOptions,
  validateFlowForTeam,
  validateMemberPathSafety,
} from './plan.mjs';
import { MemberClient } from './member-client.mjs';
import { planInstallationMigration } from './migration.mjs';
import {
  parseContainerMounts,
  validateContainerIdentity,
  verifyExistingInstallationResources,
} from './ownership.mjs';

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
      info = docker.inspectImage(image.probeRef || image.tag);
      problems.push(...customImageMetadataProblems(info));
    } catch (err) {
      problems.push(
        `unable to inspect image: ${redact(err && err.message ? err.message : String(err))}`,
      );
    }
    if (info) {
      try {
        const probe = docker.probeImage(image.probeRef || image.tag, CUSTOM_IMAGE_PROBE_SCRIPT);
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
      probe = docker.probeImage(image.probeRef || image.tag, DOCKER_TOOLING_PROBE_SCRIPT);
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

function labelsOwnedBy(labels, role, route, { installationId = null, allowLegacy = true } = {}) {
  if (!labels || typeof labels !== 'object') return false;
  if (labels['factory.managed'] !== 'true') return false;
  if (labels['factory.role'] !== role) return false;
  if (route !== undefined && labels['factory.route'] !== route) return false;
  if (installationId) {
    const actual = labels['factory.installation'];
    if (actual && actual !== installationId) return false;
    if (!actual && !allowLegacy) return false;
  }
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

export function preflightDockerAccess(docker, inputs, { installationId = null, allowLegacy = true } = {}) {
  for (const member of inputs.members) {
    const existingMember = docker.inspectContainer(member.name);
    if (existingMember) {
      const labels = (existingMember.Config && existingMember.Config.Labels) || {};
      if (!labelsOwnedBy(labels, 'member', member.route, { installationId, allowLegacy })) {
        throw ownedResourceConflict('Container', member.name, 'member container');
      }
    }
  }

  const enabledMembers = inputs.members.filter(isDockerEnabled);
  for (const member of enabledMembers) {
    const existingCompanion = docker.inspectContainer(member.dockerCompanionName);
    if (existingCompanion) {
      const labels = (existingCompanion.Config && existingCompanion.Config.Labels) || {};
      if (!labelsOwnedBy(labels, DOCKER_COMPANION_ROLE, member.route, { installationId, allowLegacy })) {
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
        if (!labelsOwnedBy(labels, DOCKER_NETWORK_ROLE, member.route, { installationId, allowLegacy })) {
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

export function buildDockerCompanionRunArgs(member, specHash, image, { installationId = null } = {}) {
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
    ...(installationId ? ['--label', `factory.installation=${installationId}`] : []),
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

function createDockerCompanion(docker, member, specHash, image, { installationId = null } = {}) {
  const args = buildDockerCompanionRunArgs(member, specHash, image, { installationId });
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
    installationId = null,
    allowLegacy = true,
    createOnly = false,
  } = {},
) {
  const enabledMembers = inputs.members.filter(isDockerEnabled);
  const enabledByRoute = new Map(enabledMembers.map((member) => [member.route, member]));
  const managed = createOnly ? [] : docker.listManagedContainers();

  for (const container of managed) {
    const labels = (container.Config && container.Config.Labels) || {};
    if (labels['factory.role'] !== DOCKER_COMPANION_ROLE) continue;
    const name = String(container.Name || '').replace(/^\//, '');
    const route = labels['factory.route'];
    if (installationId && labels['factory.installation'] !== installationId) continue;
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
      ...(installationId ? { 'factory.installation': installationId } : {}),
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
      if (!createOnly) stopOwnedMemberBeforeEngine(docker, member.route);
      createDockerCompanion(docker, member, specHash, companionImage, { installationId });
    } else {
      const labels = (existing.Config && existing.Config.Labels) || {};
      if (createOnly && !labelsOwnedBy(labels, DOCKER_COMPANION_ROLE, member.route, { installationId, allowLegacy: false })) {
        throw new InstallError(`Cannot resume with an unverified engine for ${member.route}`);
      }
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
        if (createOnly) throw new InstallError(`Refusing to replace an existing engine for ${member.route} during first install`);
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
        createDockerCompanion(docker, member, specHash, companionImage, { installationId });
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

export function cleanupObsoleteDockerAccess(docker, inputs, { installationId = null } = {}) {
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
      if (installationId && labels['factory.installation'] && labels['factory.installation'] !== installationId) continue;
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

function createMember(docker, member, specHash, image, { installationId = null } = {}) {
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
    ...(installationId ? ['--label', `factory.installation=${installationId}`] : []),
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
  args.push(image.imageId || image.tag);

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

function legacyMemberConfigMatches(existing, member) {
  const labels = (existing.Config && existing.Config.Labels) || {};
  if (labels['factory.managed'] !== 'true') return false;
  if (labels['factory.role'] !== 'member') return false;
  if (labels['factory.route'] !== member.route) return false;
  const profileName = member.imageProfile ?? member.image ?? 'default';
  if (labels['factory.image-profile'] && labels['factory.image-profile'] !== profileName) return false;
  if (labels['factory.image-tag'] && labels['factory.image-tag'] !== (member.imageTag || labels['factory.image-tag'])) return false;
  if (labels['factory.docker-access'] && labels['factory.docker-access'] !== (member.dockerAccess ?? 'disabled')) return false;
  // Compare bind mounts when the inspect fixture provides them.
  const mounts = Array.isArray(existing.Mounts)
    ? existing.Mounts
    : Array.isArray(existing.mounts)
      ? existing.mounts
      : null;
  if (mounts) {
    const actual = new Map();
    for (const mount of mounts) {
      if (typeof mount === 'string') {
        const parts = mount.split(':');
        if (parts.length >= 2) actual.set(parts[1], { source: path.resolve(parts[0]), mode: parts[2] || 'rw' });
      } else if (mount && typeof mount === 'object') {
        const src = mount.Source || mount.source;
        const dst = mount.Destination || mount.target || mount.destination;
        if (src && dst) actual.set(dst, { source: path.resolve(String(src)), mode: mount.RW === false || mount.rw === false ? 'ro' : mount.mode || 'rw' });
      }
    }
    if (actual.size > 0) {
      for (const expected of member.mounts) {
        const found = actual.get(expected.target);
        if (!found) return false;
        if (found.source !== path.resolve(expected.source)) return false;
        if (found.mode !== (expected.mode || 'rw')) return false;
      }
    }
  }
  return true;
}

export function reconcileMembers(docker, inputs, images, { installationId = null, allowLegacy = true, createOnly = false } = {}) {
  const members = inputs.members;
  for (const member of members) ensureMemberDirs(member);

  const managed = createOnly ? [] : docker.listManagedContainers();
  const existingByRoute = new Map();

  for (const member of members) {
    const existing = docker.inspectContainer(member.name);
    if (!existing) continue;
    const labels = (existing.Config && existing.Config.Labels) || {};
    if (
      !labelsOwnedBy(labels, 'member', member.route, { installationId, allowLegacy })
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
    if (installationId && labels['factory.installation'] !== installationId) continue;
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
      createMember(docker, member, specHash, image, { installationId });
      ensureMemberRouteNetwork(docker, member);
      continue;
    }

    const labels = (existing.Config && existing.Config.Labels) || {};
    const sameSpec =
      labels['factory.spec-hash'] === specHash && existing.Image === image.imageId;
    const adoptLegacy =
      !sameSpec &&
      allowLegacy &&
      installationId !== null &&
      !labels['factory.installation'] &&
      existing.Image === image.imageId &&
      legacyMemberConfigMatches(existing, member);
    if (sameSpec || adoptLegacy) {
      if (adoptLegacy) {
        log(`Member ${member.route}: adopted verified legacy container ${member.name} without recreation`);
      }
      if (existing.State && existing.State.Running === true) {
        log(`Member ${member.route}: unchanged (${member.name})`);
      } else {
        docker.startContainer(member.name);
        log(`Member ${member.route}: started existing container ${member.name}`);
      }
    } else {
      if (createOnly) throw new InstallError(`Refusing to replace ${member.name} during first install`);
      log(
        `Member ${member.route}: recreating ${member.name} (config, instruction, image profile, or image changed)`,
      );
      stopContainerIfRunning(docker, member.name, existing, `Member ${member.route}`);
      docker.removeContainer(member.name);
      createMember(docker, member, specHash, image, { installationId });
    }
    ensureMemberRouteNetwork(docker, member);
  }
}

function runNginxContainer(docker, specHash, configPath, { installationId = null } = {}) {
  const configDir = path.dirname(configPath);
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
    ...(installationId ? ['--label', `factory.installation=${installationId}`] : []),
    '--label',
    'factory.role=nginx',
    '--label',
    `factory.spec-hash=${specHash}`,
    '--label',
    `factory.image=${NGINX_IMAGE}`,
    '-v',
    `${configDir}:/etc/nginx/conf.d:ro`,
    NGINX_IMAGE,
  ];
  docker.runDetached(args);
}

function reconcileNginx(docker, configPath, configContent, { installationId = null, createOnly = false } = {}) {
  const specHash = computeNginxSpecHash({
    image: NGINX_IMAGE,
    configContent,
    configPath: path.dirname(configPath),
    portBind: NGINX_PORT_BIND,
    network: NETWORK,
    installationId,
  });

  const existing = docker.inspectContainer(NGINX_CONTAINER);
  if (existing) {
    const labels = (existing.Config && existing.Config.Labels) || {};
    if (
      !labelsOwnedBy(labels, 'nginx', undefined, { installationId, allowLegacy: true })
    ) {
      throw new InstallError(
        `Container name conflict: ${NGINX_CONTAINER} already exists but is not the nginx container managed by this installer. Remove or rename it before running install.sh.`,
      );
    }

    const installationLabelCurrent = !installationId || labels['factory.installation'] === installationId;
    const sameSpec = labels['factory.spec-hash'] === specHash && installationLabelCurrent;
    if (!sameSpec) {
      if (createOnly) throw new InstallError('Refusing to replace factory-nginx during first install');
      log('Nginx config changed: recreating factory-nginx to load the new config');
      docker.removeContainer(NGINX_CONTAINER);
      runNginxContainer(docker, specHash, configPath, { installationId });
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

  runNginxContainer(docker, specHash, configPath, { installationId });
  log(`Nginx: created ${NGINX_CONTAINER}`);
}

function createUiContainer(docker, { specHash, imageId, snapshotHash, snapshotDir, memberApiToken, reviewKey, trainingUiKey, uiUser, uiPass, installationId = null }) {
  const args = [
    '--name',
    UI_CONTAINER,
    '--network',
    NETWORK,
    '--restart',
    'unless-stopped',
    '--label',
    'factory.managed=true',
    ...(installationId ? ['--label', `factory.installation=${installationId}`] : []),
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
    'TRAINING_UI_KEY',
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
  docker.runDetached(args, {
    MEMBER_API_TOKEN: memberApiToken,
    LESSON_REVIEW_KEY: reviewKey,
    TRAINING_UI_KEY: trainingUiKey,
    UI_USER: uiUser,
    UI_PASS: uiPass,
  });
  log(`UI: created ${UI_CONTAINER}`);
}

function reconcileUi(
  docker,
  { imageId, snapshotHash, snapshotDir, memberApiToken, reviewKey, trainingUiKey, uiUser, uiPass, installationId = null, createOnly = false },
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
    trainingUiKey,
    uiUser,
    uiPass,
  });

  const existing = docker.inspectContainer(UI_CONTAINER);
  if (existing) {
    const labels = (existing.Config && existing.Config.Labels) || {};
    if (
      !labelsOwnedBy(labels, 'ui', undefined, { installationId, allowLegacy: true })
    ) {
      throw new InstallError(
        `Container name conflict: ${UI_CONTAINER} already exists but is not the UI container managed by this installer. Remove or rename it before running install.sh.`,
      );
    }

    const installationLabelCurrent = !installationId || labels['factory.installation'] === installationId;
    const sameSpec =
      labels['factory.spec-hash'] === specHash &&
      existing.Image === imageId &&
      labels['factory.snapshot-hash'] === snapshotHash &&
      installationLabelCurrent;
    if (sameSpec) {
      if (existing.State && existing.State.Running === true) {
        log(`UI: unchanged (${UI_CONTAINER})`);
      } else {
        docker.startContainer(UI_CONTAINER);
        log(`UI: started existing container ${UI_CONTAINER}`);
      }
    } else {
      if (createOnly) throw new InstallError('Refusing to replace factory-ui during first install');
      log(`UI: recreating ${UI_CONTAINER} (snapshot, config, or image changed)`);
      docker.removeContainer(UI_CONTAINER);
      createUiContainer(docker, {
        specHash,
        imageId,
        snapshotHash,
        snapshotDir,
        memberApiToken,
        reviewKey,
        trainingUiKey,
        uiUser,
        uiPass,
        installationId,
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
      trainingUiKey,
      uiUser,
      uiPass,
      installationId,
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
    if (docker.inspectContainer(NGINX_CONTAINER)) {
      const nginxLogs = docker.logsTail(NGINX_CONTAINER, 200);
      logError(`--- last logs: ${NGINX_CONTAINER} ---`);
      logError(nginxLogs === null ? '(no logs available)' : nginxLogs || '(empty)');
    }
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
  log(`UI snapshot: ${path.join(inputs.repoRoot, 'ui-data')} (versioned generations mounted read-only at ${UI_DATA_DIR}; routine updates publish through .factory/team.sh apply)`);
  log('Routes:');
  for (const member of inputs.members) {
    log(`  ${member.route} -> ${GATEWAY_URL}/v1/${member.route}/ -> ${member.name}`);
  }
  log('Authenticated calls require: Authorization: Bearer $MEMBER_API_TOKEN (token loaded from .env; value not printed).');
  log('Manager training decisions require TRAINING_MANAGER_KEY separately (protected host file members/.training-manager-key; value not printed and never bundled).');
}

function buildImagePinsFromResolved(inputs, images) {
  const profiles = {};
  const recipes = {};
  for (const member of inputs.members) {
    const image = resolveImageForMember(member, images);
    if (member.imageProfile === CUSTOM_MEMBER_IMAGE_PROFILE) {
      const key = `custom:${image.tag}`;
      if (!recipes[key]) {
        recipes[key] = {
          tag: image.tag,
          imageId: image.imageId,
          dockerfile: image.dockerfile || member.dockerfile,
          recipeHash: image.recipeHash || member.dockerfileSha256,
          routes: [],
        };
      }
      if (!recipes[key].routes.includes(member.route)) recipes[key].routes.push(member.route);
    } else {
      const name = member.imageProfile ?? member.image ?? 'default';
      if (!profiles[name]) {
        profiles[name] = {
          name,
          tag: image.tag,
          imageId: image.imageId,
          docker: false,
          routes: [],
        };
      }
      if (member.dockerEnabled) profiles[name].docker = true;
      if (!profiles[name].routes.includes(member.route)) profiles[name].routes.push(member.route);
    }
  }
  for (const value of Object.values(profiles)) value.routes.sort();
  for (const value of Object.values(recipes)) value.routes.sort();
  return { profiles, recipes };
}

function writeImmutableWorkflowGeneration(repoRoot, generation, content) {
  const relative = appliedWorkflowRelativePath(generation);
  const target = path.join(repoRoot, ...relative.split('/'));
  if (fs.existsSync(target)) {
    const existing = fs.readFileSync(target, 'utf8');
    if (existing !== content) {
      throw new InstallError(`Immutable workflow generation file already exists with different content: ${relative}`);
    }
    return { relative, target, created: false };
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  writeFileAtomic(target, content, 0o644);
  return { relative, target, created: true };
}

function snapshotFile(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return { existed: false };
    return { existed: true, content: fs.readFileSync(filePath, 'utf8'), mode: stat.mode & 0o777 };
  } catch {
    return { existed: false };
  }
}

function restoreSnapshotFile(filePath, backup) {
  if (!backup || !backup.existed) {
    fs.rmSync(filePath, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath)) {
    // Preserve inode for legacy single-file bind mounts where possible.
    try {
      fs.writeFileSync(filePath, backup.content, { encoding: 'utf8' });
      fs.chmodSync(filePath, backup.mode || 0o644);
      return;
    } catch {
      // Fall through to atomic replace.
    }
  }
  writeFileAtomic(filePath, backup.content, backup.mode || 0o644);
}

function readMembersMapEntries(repoRoot) {
  const mapPath = path.join(repoRoot, 'members-map.yaml');
  if (!fs.existsSync(mapPath)) return null;
  try {
    const doc = YAML.parse(fs.readFileSync(mapPath, 'utf8'));
    if (!doc || typeof doc !== 'object' || !doc.members || typeof doc.members !== 'object') return null;
    const entries = new Map();
    for (const [route, entry] of Object.entries(doc.members)) {
      if (/^[a-z0-9][a-z0-9-]*$/.test(route) && entry && typeof entry === 'object') entries.set(route, entry);
    }
    return entries.size > 0 ? entries : null;
  } catch {
    return null;
  }
}

function readMembersMapRoutes(repoRoot) {
  const entries = readMembersMapEntries(repoRoot);
  return entries ? new Set(entries.keys()) : null;
}

function buildSyntheticLegacyMember({ repoRoot, inputs, route, mapEntry, reviewKey, trainingManagerKey, trainingUiKey }) {
  const template = inputs.members[0];
  if (!template) return null;
  const instructionFile = typeof mapEntry.instruction_file === 'string' && mapEntry.instruction_file.trim()
    ? mapEntry.instruction_file.trim()
    : `roles/${route}.md`;
  const instructionAbs = path.resolve(repoRoot, instructionFile);
  if (!fs.existsSync(instructionAbs)) return null;
  const profileName = typeof mapEntry.image === 'string' ? mapEntry.image.trim() : 'default';
  if (!isSupportedMemberImageName(profileName) || profileName === CUSTOM_MEMBER_IMAGE_PROFILE) return null;
  const profile = MEMBER_IMAGE_PROFILES[profileName];
  const model = typeof mapEntry.model === 'string' && mapEntry.model.trim() ? mapEntry.model.trim() : template.model;
  const dockerAccess = mapEntry.docker_access === 'isolated' ? 'isolated' : 'disabled';
  const playwright = mapEntry.playwright === true;
  const dockerEnabled = dockerAccess === 'isolated';
  const ls = fs.readFileSync(instructionAbs);
  const instructionSha256 = crypto.createHash('sha256').update(ls).digest('hex');
  const credential = crypto.createHmac('sha256', reviewKey).update(route).digest('hex');
  const uiTrainingCredential = crypto.createHmac('sha256', trainingUiKey).update(route).digest('hex');
  const env = {
    PROVIDER: inputs.provider,
    MODEL: model,
    MEMBER_ROUTE: route,
    PROVIDER_API_KEY: inputs.providerApiKey,
    API_TOKEN: inputs.memberApiToken,
    PLAYWRIGHT: playwright ? '1' : '0',
    DOCKER_ACCESS: dockerAccess,
    INSTRUCTION_FILE: '/var/ok.md',
    PROJECT_FILE: '/var/project.md',
    TASKS_GUIDE_FILE: '/var/how_to_work_with_tasks.md',
    PROJECT_SEED_FILE: '/seed/PROJECT.md',
    TASKS_GUIDE_SEED_FILE: '/seed/how_to_work_with_tasks.md',
    GIT_ACCESS: '0',
    LESSON_REVIEW_HASH: crypto.createHash('sha256').update(credential).digest('hex'),
    TRAINING_MANAGER_HASH: crypto.createHash('sha256').update(trainingManagerKey).digest('hex'),
    TRAINING_UI_HASH: crypto.createHash('sha256').update(uiTrainingCredential).digest('hex'),
  };
  if (dockerEnabled) env.DOCKER_HOST = MEMBER_DOCKER_HOST;
  const workspaceDir = path.join(repoRoot, 'members', route, 'workspace');
  const dataDir = path.join(repoRoot, 'members', route, 'data');
  const dockerEngineDir = path.join(repoRoot, 'members', route, 'docker-engine');
  const dockerSocketDir = path.join(repoRoot, 'members', route, 'docker-socket');
  const mounts = [
    { type: 'bind', source: workspaceDir, target: '/workspace', mode: 'rw' },
    { type: 'bind', source: dataDir, target: '/data', mode: 'rw' },
    { type: 'bind', source: instructionAbs, target: '/var/ok.md', mode: 'ro', contentSha256: instructionSha256 },
    { type: 'bind', source: template.projectPath, target: '/seed/PROJECT.md', mode: 'ro', contentSha256: template.projectSha256 },
    { type: 'bind', source: template.tasksGuidePath, target: '/seed/how_to_work_with_tasks.md', mode: 'ro', contentSha256: template.tasksGuideSha256 },
  ];
  if (dockerEnabled) {
    mounts.push({ type: 'bind', source: dockerSocketDir, target: MEMBER_DOCKER_SOCKET_DIR, mode: 'rw' });
  }
  return {
    route,
    name: `factory-${route}`,
    model,
    memberRoute: route,
    resources: undefined,
    dockerResources: undefined,
    image: profileName,
    imageProfile: profileName,
    imageTag: profile.tag,
    imageRuntimeBase: profile.runtimeImage,
    imageKey: profileName,
    instructionFile,
    instructionAbs,
    instructionSha256,
    projectPath: template.projectPath,
    projectSha256: template.projectSha256,
    tasksGuidePath: template.tasksGuidePath,
    tasksGuideSha256: template.tasksGuideSha256,
    playwright,
    dockerAccess,
    dockerEnabled,
    dockerHost: dockerEnabled ? MEMBER_DOCKER_HOST : null,
    dockerCompanionName: dockerEnabled ? `factory-docker_${route}` : null,
    dockerNetwork: dockerEnabled ? `factory-docker-net_${route}` : null,
    dockerEngineDir,
    dockerSocketDir,
    gitAccess: false,
    gitRepo: undefined,
    gitSshKey: undefined,
    gitKeyFileRaw: undefined,
    gitKeyFileAbs: undefined,
    gitKeyFileSha256: undefined,
    env,
    workspaceDir,
    dataDir,
    mounts,
  };
}

function canonicalPathCompare(source, expected) {
  const canonical = (value) => {
    const resolved = path.resolve(value);
    try { return fs.realpathSync(resolved); } catch { return resolved; }
  };
  return canonical(source) === canonical(expected);
}

function containerMountMap(info) {
  const mounts = new Map();
  if (!info) return mounts;
  if (Array.isArray(info.Mounts)) {
    for (const mount of info.Mounts) {
      if (mount && mount.Source && mount.Destination) {
        mounts.set(mount.Destination, {
          source: path.resolve(mount.Source),
          rw: mount.RW !== false,
        });
      }
    }
  }
  if (mounts.size === 0 && Array.isArray(info.mounts)) {
    for (const mount of info.mounts) {
      if (typeof mount !== 'string') continue;
      const parts = mount.split(':');
      if (parts.length >= 2) mounts.set(parts[1], { source: path.resolve(parts[0]), rw: parts[2] !== 'ro' });
    }
  }
  if (mounts.size === 0 && info.HostConfig && Array.isArray(info.HostConfig.Binds)) {
    for (const bind of info.HostConfig.Binds) {
      if (typeof bind !== 'string') continue;
      const parts = bind.split(':');
      if (parts.length >= 2) mounts.set(parts[1], { source: path.resolve(parts[0]), rw: parts[2] !== 'ro' });
    }
  }
  return mounts;
}

async function backupAndPrepareServiceSwap({
  docker,
  containers,
  rollbackNameFor,
  errors,
  repoRoot = null,
  installationId = null,
  verifiedRecords = {},
}) {
  const records = {};
  for (const [key, name, expectedRole] of containers) {
    const info = docker.inspectContainer(name);
    if (!info) {
      records[key] = { existed: false, name };
      continue;
    }
    const verified = verifiedRecords[key] || null;
    if (verified && info.Id !== verified.id) {
      throw new InstallError(`Refusing to replace ${name}: container ID changed from verified ${verified.id} to ${info.Id}`);
    }
    if (repoRoot) {
      const validationErrors = [];
      validateContainerIdentity({
        repoRoot,
        container: info,
        role: expectedRole,
        route: null,
        expectedName: name,
        installationId,
        legacyAllowed: verified?.legacy === true,
        errors: validationErrors,
        label: `service ${expectedRole}`,
      });
      if (validationErrors.length > 0) {
        throw new InstallError(`Refusing to replace ${name}: ${validationErrors.join('; ')}`);
      }
    } else {
      const labels = (info.Config && info.Config.Labels) || {};
      if (
        labels['factory.managed'] !== 'true' ||
        labels['factory.role'] !== expectedRole
      ) {
        throw new InstallError(`Refusing to replace ${name}: container ownership labels do not match this factory`);
      }
    }
    const rollbackName = rollbackNameFor(key);
    if (docker.inspectContainer(rollbackName)) {
      throw new InstallError(`Rollback service name ${rollbackName} already exists`);
    }
    const wasRunning = Boolean(info.State && info.State.Running === true);
    if (wasRunning) docker.stopContainer(info.Id || name, 30);
    docker.renameContainer(info.Id || name, rollbackName);
    const renamed = docker.inspectContainer(rollbackName);
    if (!renamed || renamed.Id !== info.Id) {
      throw new InstallError(`Unable to verify rollback rename for ${name}`);
    }
    records[key] = { existed: true, name, rollbackName, containerId: info.Id, wasRunning };
  }
  return records;
}

function restoreServiceSwaps({docker, records, newNames}) {
  const failures = [];
  for (const [key, record] of Object.entries(records || {})) {
    const newName = newNames[key];
    try {
      const current = docker.inspectContainer(newName);
      if (current) {
        if (current.State && current.State.Running === true) docker.stopContainer(current.Id || newName, 30);
        docker.removeContainer(current.Id || newName);
      }
      if (record.existed) {
        const oldInfo = docker.inspectContainer(record.containerId || record.rollbackName);
        if (!oldInfo) {
          failures.push(`${key}: rollback container ${record.rollbackName} is missing`);
          continue;
        }
        const oldName = String(oldInfo.Name || '').replace(/^\//, '');
        if (oldName === record.rollbackName) {
          docker.renameContainer(oldInfo.Id || record.rollbackName, record.name);
        }
        if (record.wasRunning) docker.startContainer(record.name);
      }
    } catch (error) {
      failures.push(`${key}: ${error.message}`);
    }
  }
  return failures;
}

function cleanupServiceRollbackContainers({docker, records, log}) {
  for (const [key, record] of Object.entries(records || {})) {
    if (!record.existed) continue;
    const info = docker.inspectContainer(record.containerId || record.rollbackName);
    if (!info) continue;
    try {
      if (info.State && info.State.Running === true) docker.stopContainer(info.Id || record.rollbackName, 30);
      docker.removeContainer(info.Id || record.rollbackName);
      log(`Removed replaced ${key} rollback container ${record.rollbackName}`);
    } catch (error) {
      throw new InstallError(`Failed to remove old ${key} rollback container ${record.rollbackName}: ${error.message}`);
    }
  }
}

function containerRunningState(container) {
  return Boolean(container && container.State && container.State.Running === true);
}

async function waitForContainerRunning(docker, name, timeoutMs, sleep) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const info = docker.inspectContainer(name);
    if (info && containerRunningState(info)) return info;
    if (Date.now() >= deadline) throw new InstallError(`Timed out waiting for container ${name} to be running`);
    await sleep(100);
  }
}

async function waitForGatewayRestartReady({ baseUrl, routes, timeoutMs, fetchImpl = fetch, probeGateway }) {
  if (typeof probeGateway === 'function') {
    await probeGateway({
      phase: 'restart',
      baseUrl,
      members: routes.map((route) => ({ route })),
      retiredRoutes: [],
      maintenanceRoutes: [],
    });
    return;
  }
  const deadline = Date.now() + timeoutMs;
  let lastProblem = 'not probed yet';
  while (true) {
    try {
      for (const route of routes) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), Math.min(3000, Math.max(100, deadline - Date.now())));
        try {
          const response = await fetchImpl(`${baseUrl}/v1/${route}/health`, {
            signal: controller.signal,
            redirect: 'manual',
          });
          if (response.status !== 200) throw new Error(`/v1/${route}/health returned HTTP ${response.status}`);
        } finally {
          clearTimeout(timer);
        }
      }
      return;
    } catch (error) {
      lastProblem = error && error.message ? error.message : String(error);
      if (Date.now() >= deadline) {
        throw new InstallError(`Timed out waiting for restarted gateway readiness: ${lastProblem}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

async function restartVerifiedExistingFactory({
  repoRoot,
  docker,
  ownership,
  inputsForApply,
  memberClient,
  options,
  timeouts,
  sleep,
  log,
}) {
  const started = { engines: [], workers: [], ui: [], gateway: [] };
  const companionEntries = Object.entries(ownership.containers.companions || {});
  for (const [route, entry] of companionEntries) {
    if (containerRunningState(entry.container)) continue;
    const current = docker.inspectContainer(entry.id || entry.container.Id);
    if (!current || !containerRunningState(current)) {
      docker.startContainer(entry.container.Name.replace(/^\//, ''));
      started.engines.push(route);
    }
  }
  // Re-inspect/verify companion IDs before waiting.
  for (const [route, entry] of companionEntries) {
    const name = entry.container.Name.replace(/^\//, '');
    const info = await waitForContainerRunning(docker, name, timeouts.dockerHealth, sleep);
    if (info.Id !== entry.id) {
      throw new InstallError(`Docker companion for ${route} changed identity during restart`);
    }
    if (started.engines.includes(route)) {
      await waitForDockerCompanion(
        docker,
        { name, route, host: MEMBER_DOCKER_HOST },
        { timeoutMs: timeouts.dockerHealth, intervalMs: 100, sleep },
      );
    }
  }

  const memberEntries = Object.entries(ownership.containers.members || {});
  for (const [route, entry] of memberEntries) {
    if (containerRunningState(entry.container)) continue;
    const current = docker.inspectContainer(entry.id || entry.container.Id);
    if (current && !containerRunningState(current)) {
      docker.startContainer(entry.container.Name.replace(/^\//, ''));
      started.workers.push(route);
    }
  }
  if (started.workers.length > 0) {
    const workers = memberEntries
      .filter(([route]) => started.workers.includes(route))
      .map(([route, entry]) => ({
        route,
        name: entry.container.Name.replace(/^\//, ''),
        containerId: entry.id,
      }));
    for (const [route, entry] of memberEntries) {
      if (!started.workers.includes(route)) continue;
      const info = await waitForContainerRunning(docker, entry.container.Name.replace(/^\//, ''), timeouts.dockerHealth, sleep);
      if (info.Id !== entry.id) throw new InstallError(`Member ${route} changed identity during restart`);
    }
    await waitForDockerHealth(docker, workers, timeouts.dockerHealth);
  }

  const uiEntry = ownership.containers.services?.ui;
  if (uiEntry && !containerRunningState(uiEntry.container)) {
    const current = docker.inspectContainer(uiEntry.id || uiEntry.container.Id);
    if (current && !containerRunningState(current)) {
      docker.startContainer('factory-ui');
      started.ui.push('factory-ui');
    }
  }
  if (started.ui.length > 0) {
    const info = await waitForContainerRunning(docker, 'factory-ui', timeouts.uiHealth, sleep);
    if (info.Id !== uiEntry.id) throw new InstallError('UI container changed identity during restart');
    await waitForContainerDockerHealth(docker, { container: 'factory-ui', label: 'UI' }, timeouts.uiHealth);
  }

  const gwEntry = ownership.containers.services?.nginx;
  if (gwEntry && !containerRunningState(gwEntry.container)) {
    const current = docker.inspectContainer(gwEntry.id || gwEntry.container.Id);
    if (current && !containerRunningState(current)) {
      docker.startContainer('factory-nginx');
      started.gateway.push('factory-nginx');
    }
  }
  if (started.gateway.length > 0) {
    const info = await waitForContainerRunning(docker, 'factory-nginx', timeouts.dockerHealth, sleep);
    if (info.Id !== gwEntry.id) throw new InstallError('Gateway container changed identity during restart');
    await waitForGatewayRestartReady({
      baseUrl: GATEWAY_URL,
      routes: inputsForApply.members.map((member) => member.route),
      timeoutMs: timeouts.httpHealth,
      fetchImpl: options.fetchImpl || fetch,
      probeGateway: options.probeGateway,
    });
  }
  if (started.engines.length + started.workers.length + started.ui.length + started.gateway.length > 0) {
    log(
      `Restarted verified factory resources in dependency order: engines=[${started.engines.join(', ')}] workers=[${started.workers.join(', ')}] ui=[${started.ui.join(', ')}] gateway=[${started.gateway.join(', ')}]`,
    );
  }
  return started;
}

async function verifyServicesBeforeClearingEmergency({ repoRoot, options, inputsForApply, timeouts, expectedUiGeneration }) {
  if (typeof options.probeGateway === 'function') {
    await options.probeGateway({
      baseUrl: GATEWAY_URL,
      token: inputsForApply.memberApiToken,
      members: inputsForApply.members,
      retiredRoutes: [],
      maintenanceRoutes: [],
      expectedUiGeneration,
    });
  } else {
    await checkGatewayHealth({
      members: inputsForApply.members,
      baseUrl: GATEWAY_URL,
      token: inputsForApply.memberApiToken,
      timeoutMs: timeouts.httpHealth || 60000,
    });
  }
  if (typeof options.probeUi === 'function') {
    await options.probeUi({
      baseUrl: GATEWAY_URL,
      uiUser: inputsForApply.uiUser,
      uiPass: inputsForApply.uiPass,
      expectedRoutes: inputsForApply.members.map((member) => member.route),
      expectedGeneration: expectedUiGeneration,
    });
  } else {
    const manifest = readUiSnapshotManifest(repoRoot);
    await checkUiHealth({
      baseUrl: GATEWAY_URL,
      timeoutMs: timeouts.httpHealth || 60000,
      forbiddenValues: inputsForApply.secrets || [],
      uiUser: inputsForApply.uiUser,
      uiPass: inputsForApply.uiPass,
      expectedGeneration: manifest?.manifest?.generation || null,
      expectedRoutes: inputsForApply.members.map((member) => member.route),
    });
  }
}

export async function runInstallUpgrade({
  repoRoot,
  docker,
  memberClient,
  inputs,
  flowDefinition,
  options = {},
  existingApplied = null,
  installationId = null,
  operationId = null,
  lockAlreadyHeld = false,
  timeouts = {},
  hooks = null,
  logger = null,
  sourceRevision = null,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const log = (message) => {
    const safe = redact(message);
    if (typeof logger === 'function') logger(safe);
    else logInfoInstall(safe);
  };
  if (!operationId) operationId = newOperationId();
  if (!memberClient) {
    memberClient = new MemberClient({
      gatewayUrl: GATEWAY_URL,
      token: inputs.memberApiToken,
      docker,
    });
  }
  const upgradeTimeouts = {
    dockerHealth: 60000,
    uiHealth: 60000,
    ...timeouts,
  };
  const emergencyMarker = path.join(runtimeDir(repoRoot), 'emergency-stop.json');
  let lock = null;
  let success = false;
  try {
    if (!lockAlreadyHeld) {
      lock = acquireLock(repoRoot, { owner: 'install.sh', operationId, command: 'install' });
    }
    const pendingOperation = loadPendingState(repoRoot);
    if (pendingOperation) {
      if (!fs.existsSync(emergencyMarker)) {
        throw new InstallError('A pending operation journal exists; run .factory/team.sh recover before installing');
      }
      log(`Recovering interrupted operation ${pendingOperation.operationId} left by emergency stop before explicit restart`);
      const { recoverTeam } = await import('./apply.mjs');
      const recovered = await recoverTeam({
        repoRoot,
        docker,
        memberClient,
        options: {
          ...options,
          fromInstaller: true,
          lockAlreadyHeld: true,
          operationId,
          timeouts: { ...upgradeTimeouts, ...(options.timeouts || {}) },
        },
        timeouts: { ...upgradeTimeouts, ...(options.timeouts || {}) },
        logger: () => {},
      });
      if (recovered.exitCode !== 0) {
        const recoveryError = new InstallError(`Unable to recover interrupted operation before restart: ${recovered.lines.join(' ')}`);
        recoveryError.exitCode = recovered.exitCode || 3;
        throw recoveryError;
      }
    }
    const legacyMigration = existingApplied === null;
    if (installationId === null && existingApplied?.installationId) installationId = existingApplied.installationId;
    if (existingApplied && installationId && existingApplied.installationId !== installationId) {
      throw new InstallError('Installation identity does not match applied state');
    }
    const reviewKey = configureReview(inputs);
    const trainingKeys = configureTrainingCredentials(inputs);
    const trainingManagerKey = trainingKeys.managerKey;
    const trainingUiKey = trainingKeys.uiKey;

    // Keep pending membership edits separate from a legacy migration: migrate only the published roster.
    const publishedEntries = readMembersMapEntries(repoRoot);
    const publishedRoutes = publishedEntries ? new Set(publishedEntries.keys()) : null;
    let pendingAdditions = [];
    let pendingRemovals = [];
    let baseMembers = inputs.members;
    if (legacyMigration && publishedRoutes) {
      pendingAdditions = inputs.members.filter((member) => !publishedRoutes.has(member.route));
      pendingRemovals = [...publishedRoutes].filter(
        (route) => !inputs.members.some((member) => member.route === route),
      );
      if (pendingAdditions.length > 0) {
        log(
          `Keeping pending member addition(s) separate from legacy migration: ${pendingAdditions.map((m) => m.route).join(', ')}`,
        );
      }
      if (pendingRemovals.length > 0) {
        log(
          `Keeping pending member removal(s) separate from legacy migration: ${pendingRemovals.join(', ')} (migrate existing identity so team.sh can retire it)`,
        );
      }
      baseMembers = inputs.members.filter((member) => publishedRoutes.has(member.route));
      if (baseMembers.length === 0 && pendingRemovals.length === 0) baseMembers = inputs.members;
    }
    const preRestartInputs = { ...inputs, members: baseMembers };

    // Verify installation identity, canonical mounts, network, and recorded IDs before mutating anything.
    const ownership = verifyExistingInstallationResources({
      repoRoot,
      docker,
      inputs: preRestartInputs,
      applied: existingApplied,
      installationId,
      expectedRoutes: publishedRoutes,
    });
    if (ownership.errors.length > 0) {
      const ownershipError = new InstallError(`Refusing install with unverified resources:\n- ${ownership.errors.join('\n- ')}`);
      ownershipError.exitCode = 2;
      throw ownershipError;
    }

    // Explicit installer restarts bring up verified stopped resources in dependency order before querying clients.
    await restartVerifiedExistingFactory({
      repoRoot,
      docker,
      ownership,
      inputsForApply: preRestartInputs,
      memberClient,
      options,
      timeouts: upgradeTimeouts,
      sleep,
      log,
    });

    let inputsForApply = preRestartInputs;
    if (legacyMigration && publishedRoutes) {
      const filteredMembers = [...baseMembers];
      for (const route of pendingRemovals) {
        const synthetic = buildSyntheticLegacyMember({
          repoRoot,
          inputs,
          route,
          mapEntry: publishedEntries.get(route) || {},
          reviewKey,
          trainingManagerKey,
          trainingUiKey,
        });
        if (synthetic) filteredMembers.push(synthetic);
        else {
          log(`Pending removed route ${route} could not be reconstructed for migration; it remains untouched and requires manual review`);
        }
      }
      inputsForApply = { ...inputs, members: filteredMembers };
    }

    // Verify ownership and role conflicts before any Docker/file mutation.
    const migration = await planInstallationMigration({
      repoRoot,
      docker,
      options: { ...options, errors: options.errors || [], lockHeld: true },
      memberClient,
      inputs: inputsForApply,
    });
    if (!migration.ok) {
      throw new InstallError(`Install migration preflight blocked: ${migration.blockers.join('; ')}`);
    }
    log(migration.text.trim());
    if (!installationId) {
      installationId = existingApplied?.installationId || readInstallationId(repoRoot, { create: true });
    }
    if (existingApplied && existingApplied.installationId !== installationId) {
      throw new InstallError('Installation identity does not match applied state');
    }

    // Build/resolve member and companion images under the lock (before draining).
    const images = resolveMemberImages(
      docker,
      inputsForApply,
      path.join(repoRoot, 'docker', 'team-member'),
    );
    preflightCustomImages(docker, inputsForApply, images);
    preflightDockerTooling(docker, inputsForApply, images);
    const dockerAccessPreflight = preflightDockerAccess(docker, inputsForApply, {
      installationId,
      allowLegacy: true,
    });
    const pins = buildImagePinsFromResolved(inputsForApply, images);

    // Ensure factory-net exists; record verified legacy network ID if it lacks the new label.
    let legacyNetworkRecord = existingApplied?.shared?.network || null;
    const existingNetwork = typeof docker.inspectNetwork === 'function' ? docker.inspectNetwork(NETWORK) : null;
    if (!existingNetwork) {
      if (typeof docker.ensureNetwork === 'function') {
        docker.ensureNetwork(NETWORK, { labels: installationLabels(installationId, 'network') });
        log(`Created Docker network ${NETWORK}`);
      }
    } else {
      const labels = existingNetwork.Labels || {};
      if (labels['factory.installation'] && labels['factory.installation'] !== installationId) {
        throw new InstallError(`Docker network ${NETWORK} belongs to another installation`);
      }
      if (labels['factory.installation'] !== installationId && !legacyNetworkRecord) {
        legacyNetworkRecord = {
          id: existingNetwork.Id || existingNetwork.Name || NETWORK,
          name: NETWORK,
          legacy: true,
        };
        log(`Adopting verified legacy Docker network ${NETWORK} (${legacyNetworkRecord.id}) without recreation`);
      }
    }

    // Build synthetic applied state for the shared planner/executor.
    let appliedForPlan;
    if (existingApplied) {
      appliedForPlan = {
        ...existingApplied,
        profiles: pins.profiles,
        recipes: pins.recipes,
        shared: {
          ...(existingApplied.shared || {}),
          ...(legacyNetworkRecord ? { network: legacyNetworkRecord } : {}),
          ...(dockerAccessPreflight.companionImage
            ? {
                dockerCompanionImage: {
                  tag: dockerAccessPreflight.companionImage.tag,
                  imageId: dockerAccessPreflight.companionImage.imageId,
                },
              }
            : {}),
        },
      };
    } else {
      const routes = {};
      for (const member of inputsForApply.members) {
        const container = docker.inspectContainer(member.name);
        if (!container) continue;
        const labels = (container.Config && container.Config.Labels) || {};
        const hostCanonical = canonicalRoleDigest(fs.readFileSync(member.instructionAbs, 'utf8'));
        let liveDigest = hostCanonical.ok ? hostCanonical.digest : null;
        let liveRevision = null;
        const roleResponse = await memberClient.getRole(member.route);
        if (roleResponse && roleResponse.ok && roleResponse.json && typeof roleResponse.json.content === 'string') {
          const liveCanonical = canonicalRoleDigest(roleResponse.json.content);
          if (liveCanonical.ok) liveDigest = liveCanonical.digest;
          liveRevision = roleResponse.json.revision || null;
        }
        const sameRole = hostCanonical.ok && liveDigest === hostCanonical.digest;
        let companion = null;
        if (member.dockerEnabled) {
          const companionInfo = docker.inspectContainer(member.dockerCompanionName);
          if (companionInfo) {
            const companionLabels = (companionInfo.Config && companionInfo.Config.Labels) || {};
            companion = {
              name: member.dockerCompanionName,
              containerId: companionInfo.Id,
              specHash: companionLabels['factory.spec-hash'] || null,
              imageId: companionInfo.Image || null,
              tag: companionLabels['factory.image-tag'] || DOCKER_COMPANION_IMAGE,
              route: member.route,
              legacy: true,
            };
          }
        }
        const oldImageTag = labels['factory.image-tag'] || member.imageTag;
        const oldImageId = container.Image || null;
        routes[member.route] = {
          route: member.route,
          containerId: container.Id,
          name: member.name,
          runtimeFingerprint: `legacy:${container.Id}`,
          specHash: labels['factory.spec-hash'] || 'legacy',
          legacySpecHash: labels['factory.spec-hash'] || null,
          imageId: oldImageId,
          imageTag: oldImageTag,
          imageProfile: labels['factory.image-profile'] || member.imageProfile,
          runtimeSummary: computeRuntimeSummaryForInstall(member, {
            tag: oldImageTag,
            imageId: oldImageId,
            profile: labels['factory.image-profile'] || member.imageProfile,
          }),
          hostRoleDigest: sameRole ? hostCanonical.digest : null,
          liveRoleDigest: sameRole ? liveDigest : null,
          liveRevision,
          roleFile: member.instructionFile,
          legacy: true,
          companion,
          updatedGeneration: 0,
        };
      }
      appliedForPlan = {
        schemaVersion: 1,
        installationId,
        generation: 0,
        shared: {
          ...(legacyNetworkRecord ? { network: legacyNetworkRecord } : {}),
          ...(dockerAccessPreflight.companionImage
            ? {
                dockerCompanionImage: {
                  tag: dockerAccessPreflight.companionImage.tag,
                  imageId: dockerAccessPreflight.companionImage.imageId,
                },
              }
            : {}),
        },
        profiles: pins.profiles,
        recipes: pins.recipes,
        routes,
        retired: {},
        outputs: {},
      };
    }

    // Build UI image and determine whether shared gateway/UI containers need upgrade.
    log(`Building ${UI_IMAGE} from ui`);
    docker.buildImage(UI_IMAGE, path.join(repoRoot, 'ui'));
    const uiImageId = docker.imageId(UI_IMAGE);
    log(`Built ${UI_IMAGE} (${uiImageId})`);

    const nextGeneration = (appliedForPlan.generation || 0) + 1;
    const publishedRouteNames = Object.keys(appliedForPlan.routes || {});
    const gatewayMembers = (publishedRouteNames.length > 0 ? publishedRouteNames : inputsForApply.members.map((m) => m.route))
      .sort()
      .map((route) => inputsForApply.members.find((m) => m.route === route) || { route });
    const preUpgradeGeneration = existingApplied?.generation || nextGeneration;
    const preUpgradeNginxContent = generateNginxConfig(gatewayMembers, { generation: preUpgradeGeneration });
    const nginxPaths = {
      activeDir: path.join(repoRoot, 'nginx', 'conf.d'),
      activeFile: path.join(repoRoot, 'nginx', 'conf.d', 'members.conf'),
      legacyFile: path.join(repoRoot, 'nginx', 'members.conf'),
    };
    const gatewayInfo = docker.inspectContainer(NGINX_CONTAINER);
    const verifiedGateway = ownership.containers.services?.nginx || null;
    if (verifiedGateway) {
      if (!gatewayInfo || gatewayInfo.Id !== verifiedGateway.id) {
        throw new InstallError(`Gateway container factory-nginx changed identity before upgrade (verified ${verifiedGateway.id}, found ${gatewayInfo?.Id || 'missing'})`);
      }
    }
    let gatewayNeedsUpgrade = !gatewayInfo;
    if (gatewayInfo) {
      const labels = (gatewayInfo.Config && gatewayInfo.Config.Labels) || {};
      const mounts = containerMountMap(gatewayInfo);
      const dirMount = mounts.get('/etc/nginx/conf.d');
      const legacyFileMount = mounts.get('/etc/nginx/conf.d/default.conf');
      const expectedSpec = computeNginxSpecHash({
        image: NGINX_IMAGE,
        configContent: preUpgradeNginxContent,
        configPath: nginxPaths.activeDir,
        portBind: NGINX_PORT_BIND,
        network: NETWORK,
        installationId,
      });
      const owned =
        labels['factory.managed'] === 'true' &&
        labels['factory.role'] === 'nginx' &&
        labels['factory.installation'] === installationId;
      const specLabel = labels['factory.spec-hash'];
      const specCurrent = specLabel === undefined || specLabel === expectedSpec;
      const mountCurrent =
        dirMount &&
        canonicalPathCompare(dirMount.source, path.resolve(nginxPaths.activeDir)) &&
        dirMount.rw === false;
      void legacyFileMount;
      gatewayNeedsUpgrade = !(owned && specCurrent && mountCurrent);
    }

    const uiSnapshot = buildUiSnapshot(inputsForApply, flowDefinition);
    const existingManifest = readUiSnapshotManifest(repoRoot);
    const uiGeneration =
      existingManifest?.manifest?.schemaVersion === 2 &&
      existingManifest.manifest.snapshotHash === uiSnapshot.snapshotHash
        ? existingManifest.manifest.generation
        : `gen-${nextGeneration}-${uiSnapshot.snapshotHash.slice(0, 12)}`;
    const uiSpec = computeUiSpecHash({
      imageId: uiImageId,
      snapshotHash: uiSnapshot.snapshotHash,
      network: NETWORK,
      containerName: UI_CONTAINER,
      gatewayUrl: UI_GATEWAY_URL,
      dataDir: UI_DATA_DIR,
      mountSource: path.join(repoRoot, 'ui-data'),
      mountTarget: UI_DATA_DIR,
      mountMode: 'ro',
      port: UI_PORT,
      token: inputsForApply.memberApiToken,
      reviewKey,
      trainingUiKey,
      uiUser: inputsForApply.uiUser,
      uiPass: inputsForApply.uiPass,
    });
    const uiInfo = docker.inspectContainer(UI_CONTAINER);
    const verifiedUi = ownership.containers.services?.ui || null;
    if (verifiedUi) {
      if (!uiInfo || uiInfo.Id !== verifiedUi.id) {
        throw new InstallError(`UI container factory-ui changed identity before upgrade (verified ${verifiedUi.id}, found ${uiInfo?.Id || 'missing'})`);
      }
    }
    let uiNeedsUpgrade = !uiInfo;
    if (uiInfo) {
      const labels = (uiInfo.Config && uiInfo.Config.Labels) || {};
      const owned =
        labels['factory.managed'] === 'true' &&
        labels['factory.role'] === 'ui' &&
        labels['factory.installation'] === installationId;
      const imageCurrent = uiInfo.Image === uiImageId;
      const snapshotLabel = labels['factory.snapshot-hash'];
      const snapshotCurrent = snapshotLabel === undefined || snapshotLabel === uiSnapshot.snapshotHash;
      const specLabel = labels['factory.spec-hash'];
      const specCurrent = specLabel === undefined || specLabel === uiSpec;
      uiNeedsUpgrade = !(owned && imageCurrent && snapshotCurrent && specCurrent);
    }

    const fileBackups = {
      nginxActive: snapshotFile(nginxPaths.activeFile),
      nginxLegacy: snapshotFile(nginxPaths.legacyFile),
      uiManifest: snapshotFile(path.join(repoRoot, 'ui-data', 'manifest.json')),
    };
    let writtenUi = null;
    const uiGenerationDirExisted = fs.existsSync(path.join(repoRoot, 'ui-data', 'generations', uiGeneration));
    const serviceRollbackNames = {
      gateway: `${NGINX_CONTAINER}--rollback-${operationId}`,
      dashboard: `${UI_CONTAINER}--rollback-${operationId}`,
    };
    const serviceUpgrades = [];
    // Dependency order: UI before gateway so nginx resolves the new UI address.
    if (uiNeedsUpgrade) serviceUpgrades.push(['dashboard', UI_CONTAINER, 'ui']);
    if (gatewayNeedsUpgrade) serviceUpgrades.push(['gateway', NGINX_CONTAINER, 'nginx']);
    const verifiedServiceRecords = {};
    if (verifiedGateway) verifiedServiceRecords.gateway = verifiedGateway;
    if (verifiedUi) verifiedServiceRecords.dashboard = verifiedUi;

    let serviceJournalCreated = false;
    let servicePending = null;
    let applyResult = null;
    try {
      if (serviceUpgrades.length > 0) {
        const existingPendingNow = loadPendingState(repoRoot);
        if (existingPendingNow) throw new InstallError('A pending operation journal already exists before service upgrade');
        servicePending = createOperationJournal(repoRoot, operationId, {
          phase: 'installer-services',
          expected: { installationId, nextGeneration },
          affectedRoutes: [],
          rollback: {
            serviceSwaps: {},
            serviceFileBackups: {},
            previousOutputs: null,
            renamed: {},
            renamedCompanions: {},
            candidates: {},
            newCompanions: {},
            roleWrites: {},
            drainedRoutes: [],
            retiredLifecycle: {},
            gatewayModified: false,
            legacyRoutes: [],
            createdWorkflowFiles: [],
          },
        });
        const backupMeta = {};
        for (const [key, backup, fileName] of [
          ['nginxActive', fileBackups.nginxActive, 'outputs/pre-service-nginx-active.conf'],
          ['nginxLegacy', fileBackups.nginxLegacy, 'outputs/pre-service-nginx-legacy.conf'],
          ['uiManifest', fileBackups.uiManifest, 'outputs/pre-service-ui-manifest.json'],
        ]) {
          if (backup.existed) {
            writeJournalFile(repoRoot, operationId, fileName, backup.content);
            backupMeta[key] = { existed: true, file: fileName };
          } else {
            backupMeta[key] = { existed: false, file: null };
          }
        }
        backupMeta.uiGenerationPath = `ui-data/generations/${uiGeneration}`;
        backupMeta.uiGenerationExisted = uiGenerationDirExisted;
        servicePending = updatePendingState(repoRoot, servicePending, {
          rollback: { ...servicePending.rollback, serviceFileBackups: backupMeta },
        });
        serviceJournalCreated = true;
        log(`Upgrading shared service container(s): ${serviceUpgrades.map((entry) => entry[1]).join(', ')}`);
        for (const [key, canonicalName, role] of serviceUpgrades) {
          const info = docker.inspectContainer(canonicalName);
          let previous = { existed: false };
          const verified = verifiedServiceRecords[key] || null;
          if (info) {
            if (verified && info.Id !== verified.id) {
              throw new InstallError(`Refusing to replace ${canonicalName}: container ID changed from verified ${verified.id} to ${info.Id}`);
            }
            const verificationErrors = [];
            validateContainerIdentity({
              repoRoot,
              container: info,
              role,
              route: null,
              expectedName: canonicalName,
              installationId,
              legacyAllowed: verified?.legacy === true,
              errors: verificationErrors,
              label: `service ${role}`,
            });
            if (verificationErrors.length > 0) {
              throw new InstallError(`Refusing to replace ${canonicalName}: ${verificationErrors.join('; ')}`);
            }
            previous = {
              existed: true,
              containerId: info.Id,
              wasRunning: containerRunningState(info),
              legacy: verified?.legacy === true,
            };
          }
          const rollbackName = serviceRollbackNames[key];
          if (docker.inspectContainer(rollbackName)) {
            throw new InstallError(`Rollback service name ${rollbackName} already exists`);
          }
          const updateSwap = async (patch) => {
            servicePending = updatePendingState(repoRoot, servicePending, {
              rollback: {
                ...servicePending.rollback,
                serviceSwaps: {
                  ...servicePending.rollback.serviceSwaps,
                  [key]: {
                    name: canonicalName,
                    rollbackName,
                    previous,
                    new: { containerId: null, name: canonicalName },
                    ...(servicePending.rollback.serviceSwaps?.[key] || {}),
                    ...patch,
                    previous,
                  },
                },
              },
            });
          };
          const callServiceHook = async (stage) => {
            if (typeof options.serviceSwapHook === 'function') {
              await options.serviceSwapHook({
                key,
                stage,
                pending: servicePending,
                repoRoot,
                docker,
                installationId,
              });
            }
          };
          // Journal intent and IDs BEFORE the first mutation.
          await updateSwap({ stage: 'intent' });
          await callServiceHook('intent');
          if (previous.existed && previous.wasRunning) {
            docker.stopContainer(previous.containerId, 30);
            const stopped = docker.inspectContainer(previous.containerId);
            if (!stopped || containerRunningState(stopped)) {
              throw new InstallError(`Old ${key} container did not stop before replacement`);
            }
            await updateSwap({ stage: 'stopped' });
            await callServiceHook('stopped');
          }
          if (previous.existed) {
            docker.renameContainer(previous.containerId, rollbackName);
            const renamed = docker.inspectContainer(rollbackName);
            if (!renamed || renamed.Id !== previous.containerId) {
              throw new InstallError(`Old ${key} container rename to ${rollbackName} could not be verified`);
            }
            await updateSwap({ stage: 'renamed' });
            await callServiceHook('renamed');
          }
          if (key === 'dashboard') {
            writtenUi = writeVersionedUiSnapshot(repoRoot, uiSnapshot, { generation: uiGeneration });
            reconcileUi(docker, {
              imageId: uiImageId,
              snapshotHash: uiSnapshot.snapshotHash,
              snapshotDir: writtenUi.dir,
              memberApiToken: inputsForApply.memberApiToken,
              reviewKey,
              trainingUiKey,
              uiUser: inputsForApply.uiUser,
              uiPass: inputsForApply.uiPass,
              installationId,
            });
            await waitForContainerDockerHealth(
              docker,
              { container: UI_CONTAINER, label: 'UI' },
              upgradeTimeouts.uiHealth,
            );
          } else if (key === 'gateway') {
            fs.mkdirSync(nginxPaths.activeDir, { recursive: true });
            writeFileAtomic(nginxPaths.activeFile, preUpgradeNginxContent, 0o644);
            reconcileNginx(docker, nginxPaths.activeFile, preUpgradeNginxContent, { installationId });
          }
          const created = docker.inspectContainer(canonicalName);
          if (!created) throw new InstallError(`Replacement ${canonicalName} was not created`);
          const createdLabels = (created.Config && created.Config.Labels) || {};
          if (
            createdLabels['factory.managed'] !== 'true' ||
            createdLabels['factory.role'] !== role ||
            createdLabels['factory.installation'] !== installationId
          ) {
            throw new InstallError(`Replacement ${canonicalName} failed ownership verification`);
          }
          await updateSwap({ new: { containerId: created.Id, name: canonicalName }, stage: 'replaced' });
          await callServiceHook('replaced');
          if (key === 'dashboard' && !gatewayNeedsUpgrade) {
            const nginxNow = docker.inspectContainer(NGINX_CONTAINER);
            if (nginxNow && nginxNow.State && nginxNow.State.Running === true) {
              docker.exec(NGINX_CONTAINER, ['nginx', '-s', 'reload']);
            }
          }
        }
      }

      const { applyTeam } = await import('./apply.mjs');
      applyResult = await applyTeam({
        repoRoot,
        docker,
        memberClient,
        options: {
          ...options,
          installerMode: true,
          allowSharedChanges: true,
          allowLegacyQuiescence: true,
          lockAlreadyHeld: true,
          operationId,
          fromInstaller: true,
          ...(sourceRevision ? { appliedRevision: sourceRevision } : {}),
          timeouts: { ...upgradeTimeouts, ...(options.timeouts || {}) },
          ...(serviceJournalCreated ? { adoptedOperationId: operationId } : {}),
          appliedOverride: appliedForPlan,
          installationIdOverride: installationId,
          inputsOverride: inputsForApply,
          flowDefinitionOverride: flowDefinition,
        },
        timeouts: { ...upgradeTimeouts, ...(options.timeouts || {}) },
        now,
        sleep,
        hooks,
        logger: typeof logger === 'function' ? logger : null,
      });
    } catch (error) {
      if (error && error.simulateCrash === true && serviceJournalCreated) {
        return {
          ok: false,
          exitCode: 3,
          lines: [...(error.message ? [`INTERRUPTED: ${redact(error.message)}`] : []), 'Journal preserved; run .factory/install.sh or .factory/team.sh recover'],
          images,
          inputsForApply,
          recovered: false,
          interrupted: true,
          error,
        };
      }
      if (serviceJournalCreated) {
        const { recoverTeam } = await import('./apply.mjs');
        const recoveryOptions = {
          ...options,
          fromInstaller: true,
          lockAlreadyHeld: true,
          operationId,
          timeouts: options.timeouts || upgradeTimeouts,
        };
        const recovered = await recoverTeam({
          repoRoot,
          docker,
          memberClient,
          options: recoveryOptions,
          timeouts: options.timeouts || upgradeTimeouts,
          logger: () => {},
        });
        if (recovered.exitCode !== 0) {
          return {
            ok: false,
            exitCode: 3,
            lines: [...(recovered.lines || []), `ERROR: ${redact(error && error.message ? error.message : String(error))}`],
            images,
            inputsForApply,
            recovered: false,
            error,
          };
        }
        return {
          ok: false,
          exitCode: 1,
          lines: [`ERROR: ${redact(error && error.message ? error.message : String(error))}`],
          images,
          inputsForApply,
          recovered: true,
          error,
        };
      }
      return {
        ok: false,
        exitCode: Number.isInteger(error?.exitCode) ? error.exitCode : 1,
        lines: [`ERROR: ${redact(error && error.message ? error.message : String(error))}`],
        images,
        inputsForApply,
        recovered: true,
        error,
      };
    }

    if (applyResult.exitCode !== 0) {
      return { ...applyResult, images, inputsForApply };
    }
    const committedState = loadAppliedState(repoRoot, { required: false });
    const committed = Boolean(
      committedState &&
      committedState.generation >= nextGeneration &&
      committedState.generation > (existingApplied?.generation || 0),
    );
    if (!committed && !applyResult.noChanges) {
      return {
        ...applyResult,
        exitCode: 3,
        lines: [...(applyResult.lines || []), 'ERROR: apply completed without committing or explicit no-op'],
        images,
        inputsForApply,
      };
    }
    const markerExisted = fs.existsSync(emergencyMarker);
    if (markerExisted || serviceUpgrades.length > 0) {
      try {
        const manifest = readUiSnapshotManifest(repoRoot);
        await verifyServicesBeforeClearingEmergency({
          repoRoot,
          options,
          inputsForApply,
          timeouts: { ...upgradeTimeouts, httpHealth: timeouts.httpHealth || 60000 },
          expectedUiGeneration: manifest?.manifest?.generation || null,
        });
      } catch (error) {
        return {
          ...applyResult,
          ok: false,
          exitCode: committed ? 3 : 1,
          lines: [
            ...(applyResult.lines || []),
            `ERROR: service verification before clearing emergency state failed: ${redact(error && error.message ? error.message : String(error))}`,
          ],
          images,
          inputsForApply,
        };
      }
    }
    fs.rmSync(emergencyMarker, { force: true });
    const launcherPath = path.join(repoRoot, 'emergency-stop.sh');
    writeFileAtomic(launcherPath, renderEmergencyLauncher(repoRoot), 0o755);
    const appliedState = committed ? committedState : existingApplied;
    if (appliedState) writeLiveGenerationInfo(repoRoot, appliedState);
    if (committed && typeof options.afterUpgradeCommit === 'function') {
      await options.afterUpgradeCommit({
        appliedState,
        inputs: inputsForApply,
        images,
        reviewKey,
        trainingManagerKey,
        trainingUiKey,
        trainingKeys,
      });
    }
    success = true;
    return {
      ok: true,
      exitCode: 0,
      plan: applyResult.plan,
      applied: appliedState,
      inputsForApply,
      images,
      reviewKey,
      trainingManagerKey,
      trainingUiKey,
      trainingKeys,
      writtenUi: writtenUi || readUiSnapshotManifest(repoRoot),
      lines: applyResult.lines || [],
    };
  } catch (error) {
    return {
      ok: false,
      exitCode: Number.isInteger(error?.exitCode) ? error.exitCode : 2,
      lines: [`ERROR: ${redact(error && error.message ? error.message : String(error))}`],
      error,
    };
  } finally {
    if (lock) lock.release();
  }
}

function logInfoInstall(message) {
  log(message);
}

export function renderEmergencyLauncher(repoRoot) {
  const escapedRoot = String(repoRoot).replace(/'/g, `'\\''`);
  return [
    '#!/usr/bin/env bash',
    '# Installation-specific emergency stop launcher generated by install.sh.',
    '# Copying this file elsewhere still stops only this installed factory.',
    'set -euo pipefail',
    `FACTORY_HOME='${escapedRoot}'`,
    'if [[ ! -f "${FACTORY_HOME}/.factory-home" ]]; then',
    '  printf "[emergency-stop] ERROR original factory home is unavailable: %s\n" "${FACTORY_HOME}" >&2',
    '  exit 1',
    'fi',
    'export FACTORY_HOME',
    'exec bash "${FACTORY_HOME}/stop.sh" "$@"',
    '',
  ].join('\n');
}

function sha256Text(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function assertFreshInstallationTargetsFree({ repoRoot, docker, inputs }) {
  const errors = [];
  const names = ['factory-nginx', 'factory-ui'];
  const networkNames = new Set(['factory-net']);
  for (const member of inputs.members) {
    names.push(member.name);
    if (member.dockerEnabled) {
      names.push(member.dockerCompanionName);
      networkNames.add(member.dockerNetwork);
    }
  }
  for (const name of names) {
    const existing = typeof docker.inspectContainer === 'function' ? docker.inspectContainer(name) : null;
    if (existing) {
      errors.push(`container name ${name} already exists (id ${existing.Id}); refusing fresh install over existing or foreign resource`);
    }
  }
  for (const networkName of networkNames) {
    const network = typeof docker.inspectNetwork === 'function' ? docker.inspectNetwork(networkName) : null;
    if (network) {
      errors.push(`Docker network ${networkName} already exists (id ${network.Id || 'unknown'}); refusing fresh install over an unverified/misidentified network`);
    }
  }
  if (errors.length > 0) {
    throw new InstallError(`Refusing fresh installation before any mutation:\n- ${errors.join('\n- ')}`);
  }
}

export async function runFreshInstallation({
  repoRoot,
  docker,
  inputs,
  flowDefinition,
  installationId: providedInstallationId = null,
  operationId = null,
  timeouts = {},
  logger = null,
  sourceRevision = null,
}) {
  const logLine = (message) => {
    if (typeof logger === 'function') logger(message);
    else log(message);
  };
  const membersMapPath = path.join(repoRoot, 'members-map.yaml');
  const nginxConfDir = path.join(repoRoot, 'nginx', 'conf.d');
  const nginxConfigPath = path.join(nginxConfDir, 'members.conf');
  const dockerHealthTimeoutMs = timeouts.dockerHealth ?? 300000;
  const httpHealthTimeoutMs = timeouts.httpHealth ?? 60000;
  const uiHealthTimeoutMs = timeouts.uiHealth ?? dockerHealthTimeoutMs;
  const dockerReadyTimeoutMs = timeouts.dockerReady ?? 60000;
  let installationId = providedInstallationId;
  const bootstrap = inspectBootstrap(repoRoot, docker, inputs);
  if (bootstrap) {
    installationId = bootstrap.installationId;
    logLine('Resuming first install with verified resources and preserved member data');
  } else {
    assertFreshInstallationTargetsFree({ repoRoot, docker, inputs });
  }
  if (!installationId) installationId = readInstallationId(repoRoot, { create: true });

    // Keep an already running member on its verified image even if a local
    // tag moved since the interrupted build.
    const remaining = inputs.members.filter(member => !bootstrap?.pins.has(member.imageKey));
    const images = resolveMemberImages(docker, { ...inputs, members: remaining }, path.join(repoRoot, 'docker', 'team-member'));
    for (const member of inputs.members) {
      const imageId = bootstrap?.pins.get(member.imageKey);
      if (!imageId) continue;
      images.set(member.imageKey, {
        name: member.imageProfile, profile: member.imageProfile, tag: member.imageTag,
        imageId, probeRef: imageId, dockerfile: member.dockerfile, contextDir: member.contextDir,
      });
    }
    preflightCustomImages(docker, inputs, images);
    preflightDockerTooling(docker, inputs, images);
    const dockerAccessPreflight = preflightDockerAccess(docker, inputs, {
      installationId,
      allowLegacy: false,
    });

    const reviewKey = configureReview(inputs);
    const trainingKeys = configureTrainingCredentials(inputs);
    const trainingUiKey = trainingKeys.uiKey;
    const checkpoint = () => recordBootstrap(repoRoot, docker, inputs, installationId);
    checkpoint();
    if (
      docker.ensureNetwork(NETWORK, {
        labels: installationLabels(installationId, 'network'),
      })
    ) {
      logLine(`Created Docker network ${NETWORK}`);
    } else {
      logLine(`Docker network ${NETWORK} already exists`);
    }

    await reconcileDockerAccess(docker, inputs, {
      companionImage: dockerAccessPreflight.companionImage,
      readinessTimeoutMs: dockerReadyTimeoutMs,
      installationId,
      allowLegacy: false,
      createOnly: true,
    });
    reconcileMembers(docker, inputs, images, { installationId, allowLegacy: false, createOnly: true });
    checkpoint();

    logLine('Waiting for member containers to become Docker-healthy');
    await waitForDockerHealth(docker, inputs.members, dockerHealthTimeoutMs, { onProgress: logLine });

    const existingUi = bootstrap?.containers.services.ui?.container;
    if (!existingUi) {
      logLine(`Building ${UI_IMAGE} from ui`);
      docker.buildImage(UI_IMAGE, path.join(repoRoot, 'ui'));
    }
    const uiImageId = existingUi?.Image || docker.imageId(UI_IMAGE);

    const nextGeneration = 1;
    const uiSnapshot = buildUiSnapshot(inputs, flowDefinition);
    const existingManifest = readUiSnapshotManifest(repoRoot);
    const uiGeneration =
      existingManifest?.manifest?.schemaVersion === 2 &&
      existingManifest.manifest.snapshotHash === uiSnapshot.snapshotHash
        ? existingManifest.manifest.generation
        : `gen-${nextGeneration}-${uiSnapshot.snapshotHash.slice(0, 12)}`;
    const writtenUi = writeVersionedUiSnapshot(repoRoot, uiSnapshot, {
      generation: uiGeneration,
    });
    logLine(
      `Wrote UI snapshot generation ${writtenUi.generation} at ${writtenUi.dir} (${uiSnapshot.snapshotHash.slice(0, 12)})`,
    );

    reconcileUi(docker, {
      imageId: uiImageId,
      snapshotHash: uiSnapshot.snapshotHash,
      snapshotDir: writtenUi.dir,
      memberApiToken: inputs.memberApiToken,
      reviewKey,
      trainingUiKey,
      uiUser: inputs.uiUser,
      uiPass: inputs.uiPass,
      installationId,
      createOnly: true,
    });
    checkpoint();

    logLine('Waiting for UI container to become Docker-healthy');
    await waitForContainerDockerHealth(
      docker,
      { container: UI_CONTAINER, label: 'UI' },
      uiHealthTimeoutMs,
    );

    const workflowContent = generateManagedWorkflowYaml(repoRoot, flowDefinition);
    const workflowRelativePath = appliedWorkflowRelativePath(nextGeneration);
    const membersMapContent = generateMembersMapYaml(inputs, {
      generation: nextGeneration,
      workflowFile: workflowRelativePath,
    });
    const nginxConfigContent = generateNginxConfig(inputs.members, {
      generation: nextGeneration,
    });
    fs.mkdirSync(nginxConfDir, { recursive: true });
    writeImmutableWorkflowGeneration(repoRoot, nextGeneration, workflowContent);
    writeFileAtomic(membersMapPath, membersMapContent);
    writeFileAtomic(nginxConfigPath, nginxConfigContent);
    const legacyNginxPath = path.join(repoRoot, 'nginx', 'members.conf');
    if (fs.existsSync(legacyNginxPath)) fs.rmSync(legacyNginxPath, { force: true });
    logLine(`Wrote ${membersMapPath}`);
    logLine(`Wrote ${nginxConfigPath}`);

    docker.validateNginxConfig({
      image: NGINX_IMAGE,
      configDir: nginxConfDir,
      network: NETWORK,
    });
    logLine('Validated generated nginx config with nginx -t');

    reconcileNginx(docker, nginxConfigPath, nginxConfigContent, { installationId, createOnly: true });
    checkpoint();

    logLine('Checking member health and auth through nginx');
    await checkGatewayHealth({
      members: inputs.members,
      baseUrl: GATEWAY_URL,
      token: inputs.memberApiToken,
      timeoutMs: httpHealthTimeoutMs,
      retiredRoutes: [],
    });
    logLine('All members healthy through nginx; Authorization header pass-through verified');

    logLine('Checking UI health and snapshot through nginx');
    await checkUiHealth({
      baseUrl: GATEWAY_URL,
      timeoutMs: httpHealthTimeoutMs,
      forbiddenValues: inputs.secrets,
      uiUser: inputs.uiUser,
      uiPass: inputs.uiPass,
      expectedGeneration: writtenUi.generation,
      expectedRoutes: inputs.members.map((member) => member.route),
    });
    logLine('UI reachable through nginx (GET /ui/ and GET /api/ui/config returned 200 with Basic auth; unauthenticated rejected)');

    const memberClient = new MemberClient({
      gatewayUrl: GATEWAY_URL,
      token: inputs.memberApiToken,
      docker,
    });
    const routes = {};
    const profiles = {};
    const recipes = {};
    for (const member of inputs.members) {
      const image = resolveImageForMember(member, images);
      const info = docker.inspectContainer(member.name);
      if (!info) throw new InstallError(`Member ${member.name} missing after reconciliation`);
      const labels = (info.Config && info.Config.Labels) || {};
      const hostCanonical = canonicalRoleDigest(fs.readFileSync(member.instructionAbs, 'utf8'));
      if (!hostCanonical.ok) throw new ConfigError(`Invalid role for ${member.route}: ${hostCanonical.error}`);
      let liveDigest = hostCanonical.digest;
      let liveRevision = null;
      const roleResponse = await memberClient.getRole(member.route);
      if (
        roleResponse &&
        roleResponse.ok &&
        roleResponse.json &&
        typeof roleResponse.json.content === 'string'
      ) {
        const liveCanonical = canonicalRoleDigest(roleResponse.json.content);
        if (liveCanonical.ok) liveDigest = liveCanonical.digest;
        liveRevision = roleResponse.json.revision || null;
      }
      let companion = null;
      if (member.dockerEnabled) {
        const companionInfo = docker.inspectContainer(member.dockerCompanionName);
        const companionImage = dockerAccessPreflight.companionImage;
        const companionSpecHash = computeDockerCompanionSpecHash({
          member,
          imageId: companionImage.imageId,
          imageTag: companionImage.tag,
        });
        const companionLabels = (companionInfo?.Config && companionInfo.Config.Labels) || {};
        companion = {
          name: member.dockerCompanionName,
          containerId: companionInfo?.Id || null,
          specHash: companionSpecHash,
          imageId: companionImage.imageId,
          tag: companionImage.tag,
          route: member.route,
          legacy: !companionLabels['factory.installation'],
        };
      }
      const adoptedLegacy =
        !labels['factory.installation'] || labels['factory.installation'] !== installationId;
      routes[member.route] = {
        route: member.route,
        containerId: info.Id,
        name: member.name,
        runtimeFingerprint: computeMemberSpecHash(member, image.imageId),
        specHash: computeMemberSpecHash(member, image.imageId),
        legacySpecHash: labels['factory.spec-hash'] || null,
        imageId: image.imageId,
        imageTag: image.tag,
        imageProfile: image.profile || member.imageProfile,
        runtimeSummary: computeRuntimeSummaryForInstall(member, image),
        hostRoleDigest: hostCanonical.digest,
        liveRoleDigest: liveDigest,
        liveRevision,
        roleFile: member.instructionFile,
        legacy: adoptedLegacy,
        companion,
        updatedGeneration: nextGeneration,
      };
      if (member.imageProfile === CUSTOM_MEMBER_IMAGE_PROFILE) {
        recipes[`custom:${image.tag}`] = {
          tag: image.tag,
          imageId: image.imageId,
          dockerfile: image.dockerfile || member.dockerfile,
          recipeHash: image.recipeHash || member.dockerfileSha256,
          routes: [member.route],
        };
      } else {
        const name = member.imageProfile ?? member.image ?? 'default';
        if (!profiles[name]) {
          profiles[name] = {
            name,
            tag: image.tag,
            imageId: image.imageId,
            docker: false,
          };
        }
        if (member.dockerEnabled) profiles[name].docker = true;
        if (!profiles[name].routes) profiles[name].routes = [];
        profiles[name].routes.push(member.route);
      }
    }
    for (const recipe of Object.values(recipes)) recipe.routes.sort();
    for (const profile of Object.values(profiles)) profile.routes.sort();

    const shared = buildSharedFingerprintsFromPlan(inputs, reviewKey, repoRoot);
    if (dockerAccessPreflight.companionImage) {
      shared.dockerCompanionImage = {
        tag: dockerAccessPreflight.companionImage.tag,
        imageId: dockerAccessPreflight.companionImage.imageId,
      };
    }
    const sourceSnapshot = (() => {
      if (sourceRevision) {
        return {
          revision: sourceRevision,
          files: (() => {
            try {
              return resolveInstallSourceSnapshot(repoRoot).files;
            } catch {
              return [];
            }
          })(),
        };
      }
      return resolveInstallSourceSnapshot(repoRoot);
    })();
    const appliedState = {
      schemaVersion: 1,
      installationId,
      generation: nextGeneration,
      committedAt: new Date().toISOString(),
      ...(sourceSnapshot?.revision ? { appliedRevision: sourceSnapshot.revision } : {}),
      shared,
      profiles,
      recipes,
      routes,
      retired: {},
      outputs: {
        workflowHash: sha256Text(workflowContent),
        workflowFile: workflowRelativePath,
        membersMapHash: sha256Text(membersMapContent),
        nginxConfigHash: sha256Text(nginxConfigContent),
        uiSnapshotHash: uiSnapshot.snapshotHash,
        uiGeneration: writtenUi.generation,
        uiManifestRevision: writtenUi.manifest.revision,
      },
    };
    if (sourceSnapshot?.revision) {
      writeInstalledSourceManifest(repoRoot, sourceSnapshot);
    }
    saveAppliedState(repoRoot, appliedState);
    writeLiveGenerationInfo(repoRoot, appliedState);
    fs.rmSync(path.join(runtimeDir(repoRoot), 'bootstrap.json'), { force: true });
    const emergencyLauncherPath = path.join(repoRoot, 'emergency-stop.sh');
    writeFileAtomic(emergencyLauncherPath, renderEmergencyLauncher(repoRoot), 0o755);
    fs.rmSync(path.join(runtimeDir(repoRoot), 'emergency-stop.json'), { force: true });
    logLine(`Committed applied state generation ${nextGeneration}`);
    logLine(`Emergency stop launcher: ${emergencyLauncherPath}`);
  return { installationId, images };
}

async function main() {
  const repoRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const membersMapPath = path.join(repoRoot, 'members-map.yaml');
  const nginxConfDir = path.join(repoRoot, 'nginx', 'conf.d');
  const nginxConfigPath = path.join(nginxConfDir, 'members.conf');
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

  const rawArgs = process.argv.slice(2);
  const planOnly = rawArgs.includes('--plan');
  const optionArgs = rawArgs.filter((arg) => arg !== '--plan');
  const options = parseTeamOptions(optionArgs);
  if (options.errors.length > 0) {
    for (const error of options.errors) logError(`ERROR ${error}`);
    process.exitCode = 2;
    return;
  }

  let inputs = null;
  let docker = null;
  let filesWritten = false;
  let uiStarted = false;
  let lock = null;
  let operationId = null;

  try {
    inputs = loadAndValidateInputs(repoRoot);
    const flowDefinition = loadFlowDefinition(repoRoot);
    const flowBlockers = validateFlowForTeam(
      flowDefinition,
      inputs.members.map((member) => member.route),
    );
    if (flowBlockers.length > 0) {
      throw new ConfigError(flowBlockers.join('; '));
    }
    const pathBlockers = validateMemberPathSafety(repoRoot, inputs);
    if (pathBlockers.length > 0) {
      throw new ConfigError(pathBlockers.join('; '));
    }
    for (const member of inputs.members) {
      const role = renderEffectiveAgentsMd(fs.readFileSync(member.instructionAbs, 'utf8'));
      if (!role.ok) throw new ConfigError(`Invalid role for ${member.route}: ${role.error}`);
    }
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

    // The source checkout invokes this module once before relocation. All
    // installation writes run from the marked home after reloading the inputs.
    if (!planOnly && !fs.existsSync(path.join(repoRoot, '.factory-home'))) {
      assertFreshInstallationTargetsFree({ repoRoot, docker, inputs });
      log('First-install preflight passed');
      return;
    }

    if (planOnly) {
      const resume = inspectBootstrap(repoRoot, docker, inputs);
      if (resume) {
        log('First install is incomplete. Retry .factory/install.sh to reuse verified resources and finish setup.');
        return;
      }
      const memberClient = new MemberClient({
        gatewayUrl: GATEWAY_URL,
        token: inputs.memberApiToken,
        docker,
      });
      const migration = await planInstallationMigration({
        repoRoot,
        docker,
        options,
        memberClient,
      });
      process.stdout.write(migration.text);
      process.exitCode = migration.exitCode;
      return;
    }

    const emergencyMarker = path.join(runtimeDir(repoRoot), 'emergency-stop.json');
    const pendingBeforeLock = loadPendingState(repoRoot);
    if (pendingBeforeLock && fs.existsSync(emergencyMarker)) {
      log(`Recovering interrupted operation ${pendingBeforeLock.operationId} left by emergency stop before explicit restart`);
      const { recoverTeam } = await import('./apply.mjs');
      const recoveryClient = new MemberClient({
        gatewayUrl: GATEWAY_URL,
        token: inputs.memberApiToken,
        docker,
      });
      const recovered = await recoverTeam({
        repoRoot,
        docker,
        memberClient: recoveryClient,
        options: { fromInstaller: true },
        logger: () => {},
      });
      if (recovered.exitCode !== 0) {
        throw new InstallError(
          `Unable to recover interrupted operation before restart: ${recovered.lines.join(' ')}`,
        );
      }
    }
    operationId = newOperationId();
    lock = acquireLock(repoRoot, {
      owner: 'install.sh',
      operationId,
      command: planOnly ? 'install --plan' : 'install',
    });
    const existingApplied = loadAppliedState(repoRoot, { required: false });
    const expectedNames = ['factory-nginx', 'factory-ui'];
    for (const member of inputs.members) {
      expectedNames.push(member.name);
      if (member.dockerEnabled) expectedNames.push(member.dockerCompanionName);
    }
    const legacyResourcesPresent = expectedNames.some((name) => docker.inspectContainer(name));
    const installationIdBefore = existingApplied?.installationId || readInstallationId(repoRoot, { create: false });
    const managedForInstallationPresent =
      typeof docker.listManagedContainers === 'function' &&
      docker.listManagedContainers().some((container) => {
        const labels = (container.Config && container.Config.Labels) || {};
        if (labels['factory.managed'] !== 'true') return false;
        const role = labels['factory.role'];
        const name = String(container.Name || '').replace(/^\//, '');
        if (role === 'nginx' || role === 'ui') return name === 'factory-nginx' || name === 'factory-ui';
        return Boolean(installationIdBefore && labels['factory.installation'] === installationIdBefore);
      });
    const resuming = !existingApplied && inspectBootstrap(repoRoot, docker, inputs);
    const isUpgrade = !resuming && (
      existingApplied !== null ||
      legacyResourcesPresent ||
      managedForInstallationPresent);
    if (isUpgrade) {
      const upgradeClient = new MemberClient({
        gatewayUrl: GATEWAY_URL,
        token: inputs.memberApiToken,
        docker,
      });
      const result = await runInstallUpgrade({
        repoRoot,
        docker,
        memberClient: upgradeClient,
        inputs,
        flowDefinition,
        options,
        existingApplied,
        installationId: existingApplied?.installationId || installationIdBefore || null,
        operationId,
        lockAlreadyHeld: true,
        timeouts: {
          dockerHealth: dockerHealthTimeoutMs,
          httpHealth: httpHealthTimeoutMs,
          uiHealth: uiHealthTimeoutMs,
        },
      });
      if (result.exitCode !== 0) {
        for (const line of result.lines || []) logError(line);
        process.exitCode = result.exitCode;
        return;
      }
      for (const line of result.lines || []) log(line);
      printSuccess(result.inputsForApply, result.images, membersMapPath);
      return;
    }
    const pendingBefore = loadPendingState(repoRoot);
    if (pendingBefore) {
      throw new InstallError(
        `An interrupted operation (${pendingBefore.operationId}, phase ${pendingBefore.phase}) is pending; run .factory/team.sh recover before installing`,
      );
    }
    const freshResult = await runFreshInstallation({
      repoRoot,
      docker,
      inputs,
      flowDefinition,
      installationId: readInstallationId(repoRoot, { create: false }),
      operationId,
      timeouts: {
        dockerReady: dockerReadyTimeoutMs,
        dockerHealth: dockerHealthTimeoutMs,
        httpHealth: httpHealthTimeoutMs,
        uiHealth: uiHealthTimeoutMs,
      },
    });
    printSuccess(inputs, freshResult.images, membersMapPath);
  } catch (err) {
    const message = redact(err && err.message ? err.message : String(err));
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
    if (lock && fs.existsSync(path.join(runtimeDir(repoRoot), 'bootstrap.json')) &&
        !fs.existsSync(path.join(runtimeDir(repoRoot), 'applied.json'))) {
      logError('First install is incomplete. Keep the existing files and retry .factory/install.sh from the project root.');
    }
    logError(`ERROR ${message}`);
    process.exitCode = err && err.lockActive ? 2 : 1;
  } finally {
    if (lock) lock.release();
  }
}

function computeRuntimeSummaryForInstall(member, image) {
  return {
    model: member.model,
    imageProfile: member.imageProfile ?? member.image ?? 'default',
    imageTag: image?.tag ?? member.imageTag,
    imageKey: member.imageKey ?? member.imageProfile,
    dockerAccess: member.dockerAccess ?? 'disabled',
    dockerResources: member.dockerResources ?? null,
    resources: member.resources ?? null,
    playwright: member.playwright === true,
    gitAccess: member.gitAccess === true,
    gitRepo: member.gitRepo ?? null,
    projectSha256: member.projectSha256,
    tasksGuideSha256: member.tasksGuideSha256,
    gitKeyFileSha256: member.gitKeyFileSha256 ?? null,
    envHash: sha256Text(JSON.stringify(Object.keys(member.env || {}).sort().map((key) => [key, member.env[key]]))),
    mounts: (member.mounts || []).map((mount) => ({
      type: mount.type,
      target: mount.target,
      mode: mount.mode,
      sourceHash: sha256Text(String(mount.source || '')),
      contentSha256: mount.target === '/var/ok.md' ? null : mount.contentSha256 ?? null,
    })),
  };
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
