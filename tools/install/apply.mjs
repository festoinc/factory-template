import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { writeFileAtomic } from './atomic.mjs';
import {
  MEMBER_DOCKER_HOST,
  MEMBER_DOCKER_SOCKET_DIR,
  MEMBER_DOCKER_SOCKET_PATH,
  MEMBER_IMAGE_PROFILES,
  CUSTOM_MEMBER_IMAGE_PROFILE,
  computeDockerCompanionSpecHash,
  computeMemberSpecHash,
  dockerCompanionNameForRoute,
  dockerRouteNetworkForRoute,
  loadAndValidateInputs,
} from './config.mjs';
import { DOCKER_COMPANION_IMAGE } from './docker-constants.mjs';
import { InstallError } from './errors.mjs';
import {
  appliedWorkflowRelativePath,
  generateManagedWorkflowYaml,
  generateMembersMapYaml,
  generateNginxConfig,
} from './generators.mjs';
import {
  canonicalRoleDigest,
  roleDigest,
} from './role.mjs';
import {
  MemberClient,
  responseHeader,
} from './member-client.mjs';
import {
  buildSharedFingerprints,
  computeInputFingerprint,
  containerLabels,
  formatPlan,
  imageForMemberInPlan,
  planTeam,
  runtimeSummary,
} from './plan.mjs';
import { redact } from './redact.mjs';
import {
  invalidateLiveGenerationInfo,
  restoreLiveGenerationInfo,
  verifyCommittedOutputs,
  writeLiveGenerationInfo,
} from './outputs.mjs';
import { validateContainerIdentity } from './ownership.mjs';
import {
  acquireLock,
  clearPendingState,
  createOperationJournal,
  installationLabels,
  loadAppliedState,
  loadPendingState,
  newOperationId,
  operationDir,
  readJournalFile,
  releaseLock,
  removeOperationDir,
  runtimeDir,
  saveAppliedState,
  savePendingState,
  updatePendingState,
  writeJournalFile,
} from './state.mjs';
import {
  buildUiSnapshot,
  loadFlowDefinition as loadFlowForSnapshot,
  readUiSnapshotManifest,
  writeVersionedUiSnapshot,
} from './ui.mjs';

export class TeamCommandError extends InstallError {
  constructor(message, exitCode = 1, details = {}) {
    super(message, details);
    this.name = 'TeamCommandError';
    this.exitCode = exitCode;
  }
}

const NGINX_IMAGE = 'nginx:1.27-alpine';
const NETWORK = 'factory-net';
const GATEWAY_URL = 'http://127.0.0.1:9000';
const UI_CONTAINER = 'factory-ui';
const NGINX_CONTAINER = 'factory-nginx';
const UI_BASE = 'http://factory-ui:3000';
const DEFAULT_TIMEOUTS = {
  healthMs: 300000,
  controlMs: 60000,
  drainPollMs: 200,
  gatewayProbeMs: 10000,
  uiProbeMs: 10000,
  stopTimeoutSeconds: 30,
};

function timeoutFromEnv(name, fallback, env = process.env) {
  const raw = env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

export function resolveApplyTimeouts(overrides = {}, env = process.env) {
  const mapped = { ...(overrides || {}) };
  if (mapped.healthMs === undefined && mapped.dockerHealth !== undefined) mapped.healthMs = mapped.dockerHealth;
  if (mapped.gatewayProbeMs === undefined && mapped.httpHealth !== undefined) mapped.gatewayProbeMs = mapped.httpHealth;
  if (mapped.uiProbeMs === undefined && mapped.httpHealth !== undefined) mapped.uiProbeMs = mapped.httpHealth;
  const fromEnv = {
    healthMs: timeoutFromEnv('FACTORY_INSTALL_DOCKER_HEALTH_TIMEOUT_MS', DEFAULT_TIMEOUTS.healthMs, env),
    gatewayProbeMs: timeoutFromEnv('FACTORY_INSTALL_HTTP_HEALTH_TIMEOUT_MS', DEFAULT_TIMEOUTS.gatewayProbeMs, env),
    uiProbeMs: timeoutFromEnv('FACTORY_INSTALL_HTTP_HEALTH_TIMEOUT_MS', DEFAULT_TIMEOUTS.uiProbeMs, env),
  };
  return { ...DEFAULT_TIMEOUTS, ...fromEnv, ...mapped };
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function containerRunning(container) {
  return Boolean(container && container.State && container.State.Running === true);
}

function containerHealth(container) {
  return (container && container.State && container.State.Health && container.State.Health.Status) || 'none';
}

async function ensureRecoveryContainerRunning(docker, nameOrId, ownership, { sleep, timeoutMs = 10000 }) {
  let info = inspect(docker, nameOrId);
  if (!info) return null;
  if (!containerOwnedBy(info, ownership)) {
    throw new InstallError(`Refusing to start unverified recovery container ${nameOrId}`);
  }
  if (!containerRunning(info)) {
    docker.startContainer(info.Id || info.Name.replace(/^\//, ''));
    const deadline = Date.now() + timeoutMs;
    while (true) {
      info = inspect(docker, info.Id || nameOrId);
      if (!info) throw new InstallError(`Recovery container ${nameOrId} disappeared after start`);
      if (containerRunning(info)) break;
      if (Date.now() >= deadline) throw new InstallError(`Timed out starting recovery container ${nameOrId}`);
      await sleep(50);
    }
  }
  return info;
}

async function waitForRecoveryControl(memberClient, containerName, { sleep, timeoutMs = 10000 }) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const remaining = Math.max(1, Math.min(timeoutMs, deadline - Date.now()));
    const response = await memberClient.controlStatus(containerName, { timeoutMs: remaining });
    if (response && response.ok && isPlainObject(response.body)) return response;
    if (Date.now() >= deadline) {
      throw new InstallError(`Timed out waiting for local lifecycle control on recovery container ${containerName}`);
    }
    await sleep(50);
  }
}

function dockerExec(docker, container, args, options = {}) {
  if (typeof docker.exec === 'function') {
    return { status: 0, stdout: docker.exec(container, args), stderr: '' };
  }
  if (typeof docker.execResult === 'function') {
    return docker.execResult(container, args, { allowFailure: true, ...options });
  }
  throw new InstallError('Docker client cannot execute commands in containers');
}

function inspect(docker, name, options) {
  if (typeof docker.inspectContainer !== 'function') return null;
  return (options ? docker.inspectContainer(name, options) : docker.inspectContainer(name)) || null;
}

function imageIdFor(member, image) {
  if (typeof image?.imageId === 'string' && image.imageId.length > 0) return image.imageId;
  throw new InstallError(`No resolved image ID for route ${member.route}`);
}

function appendResourceLimits(args, limits) {
  if (!limits || typeof limits !== 'object') return;
  if (limits.cpus !== undefined) args.push('--cpus', String(limits.cpus));
  if (limits.memory !== undefined) args.push('--memory', String(limits.memory));
}

export function buildMemberRunArgs(member, specHash, image, installationId, { startHeldOperation = null } = {}) {
  const profileName = member.imageProfile ?? member.image ?? 'default';
  const imageIdOrTag = image.imageId || member.imageTag;
  const args = [
    '--name', member.name,
    '--network', NETWORK,
    '--restart', 'unless-stopped',
    '--label', 'factory.managed=true',
    '--label', `factory.installation=${installationId}`,
    '--label', 'factory.role=member',
    '--label', `factory.route=${member.route}`,
    '--label', `factory.spec-hash=${specHash}`,
    '--label', `factory.image=${image.imageId || imageIdOrTag}`,
    '--label', `factory.image-profile=${profileName}`,
    '--label', `factory.image-tag=${image.tag}`,
    '--label', `factory.docker-access=${member.dockerAccess ?? 'disabled'}`,
  ];
  if (startHeldOperation) {
    args.push('--label', `factory.staged-operation=${startHeldOperation}`);
  }
  appendResourceLimits(args, member.resources);
  for (const mount of member.mounts || []) {
    args.push('-v', `${mount.source}:${mount.target}:${mount.mode || 'rw'}`);
  }
  for (const key of Object.keys(member.env || {}).sort()) {
    args.push('-e', key);
  }
  if (startHeldOperation) args.push('-e', 'FACTORY_START_HELD_OPERATION');
  args.push(image.imageId || image.tag);
  return args;
}

export function buildCompanionRunArgs(member, specHash, image, installationId, { stagedOperation = null } = {}) {
  const args = [
    '--name', member.dockerCompanionName,
    '--network', member.dockerNetwork,
    '--network-alias', 'docker',
    '--restart', 'unless-stopped',
    '--label', 'factory.managed=true',
    '--label', `factory.installation=${installationId}`,
    '--label', 'factory.role=docker',
    '--label', `factory.route=${member.route}`,
    '--label', `factory.spec-hash=${specHash}`,
    '--label', `factory.image=${image.imageId}`,
    '--label', `factory.image-tag=${image.tag}`,
  ];
  if (stagedOperation) args.push('--label', `factory.staged-operation=${stagedOperation}`);
  appendResourceLimits(args, member.dockerResources);
  args.push(
    '--privileged',
    '--entrypoint', 'dockerd',
    '-v', `${member.workspaceDir}:/workspace:rw`,
    '-v', `${member.dockerEngineDir}:/var/lib/docker:rw`,
    '-v', `${member.dockerSocketDir}:${MEMBER_DOCKER_SOCKET_DIR}:rw`,
    image.imageId || image.tag,
    `--host=unix://${MEMBER_DOCKER_SOCKET_PATH}`,
    '--data-root=/var/lib/docker',
    '--pidfile=/var/run/docker.pid',
    '--label=factory.managed=true',
    '--label=factory.role=docker',
    `--label=factory.route=${member.route}`,
  );
  return args;
}

function dockerRunEnv(member, startHeldOperation = null) {
  const env = { ...(member.env || {}) };
  if (startHeldOperation) env.FACTORY_START_HELD_OPERATION = startHeldOperation;
  return env;
}

function gatewayPaths(repoRoot) {
  return {
    activeDir: path.join(repoRoot, 'nginx', 'conf.d'),
    activeFile: path.join(repoRoot, 'nginx', 'conf.d', 'members.conf'),
    stagedRoot: path.join(repoRoot, 'nginx', 'staged'),
    backupRoot: path.join(repoRoot, 'nginx', 'backups'),
  };
}

async function runHook(hooks, name, phase, context) {
  if (!hooks) return;
  const fn = hooks[name];
  if (typeof fn !== 'function') return;
  await fn({ name, phase, ...context });
}

function classifyHookError(error) {
  if (error && error.simulateCrash === true) {
    return { crash: true, error };
  }
  return { crash: false, error };
}

function requiredRoleTextRaw(member) {
  return fs.readFileSync(member.instructionAbs, 'utf8');
}

function verifyEffectiveRole(content, expectedDigest) {
  if (typeof content !== 'string') return 'member document is missing content';
  const canonical = canonicalRoleDigest(content);
  if (!canonical.ok) return canonical.error;
  if (canonical.digest !== expectedDigest) {
    return `live role digest ${canonical.digest} does not match expected ${expectedDigest}`;
  }
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const tasksPointers = lines.filter((line) => line === 'Please read how to work with tasks here: /var/how_to_work_with_tasks.md').length;
  const projectPointers = lines.filter((line) => line === 'Project details are available in /var/project.md').length;
  if (tasksPointers !== 1 || projectPointers !== 1) {
    return 'effective role document must contain each canonical pointer exactly once';
  }
  const starts = content.split('<!-- LESSONS:START -->').length - 1;
  const ends = content.split('<!-- LESSONS:END -->').length - 1;
  if (starts !== ends || starts > 1) return 'effective role document has malformed managed lesson markers';
  if (starts === 1) {
    const start = content.indexOf('<!-- LESSONS:START -->');
    const end = content.indexOf('<!-- LESSONS:END -->');
    if (end < start) return 'effective role document has reversed managed lesson markers';
  }
  return null;
}

function buildAppliedToolingImageMap(plan) {
  const map = new Map();
  for (const [key, image] of plan.images.entries()) {
    if (!image.imageId) continue;
    const entry = {
      name: image.name,
      profile: image.profile,
      tag: image.tag,
      imageId: image.imageId,
      dockerfile: image.dockerfile,
      contextDir: image.contextDir,
      recipeHash: image.recipeHash,
      routes: image.routes,
    };
    if (image.profile === CUSTOM_MEMBER_IMAGE_PROFILE) {
      map.set(`custom:${image.tag}`, entry);
      map.set(key, entry);
    } else {
      map.set(image.name, entry);
      map.set(key, entry);
    }
  }
  return map;
}

async function resolvePendingBuilds(docker, plan, flowDefinition, inputs, options, log) {
  for (const job of plan.requiresBuild) {
    if (job.kind === 'profile') {
      const profile = MEMBER_IMAGE_PROFILES[job.name];
      const buildArgs = job.docker
        ? { ...profile.buildArgs, INSTALL_DOCKER: '1' }
        : { ...profile.buildArgs };
      log(`Building ${profile.tag} (profile ${profile.name}${job.docker ? ', docker enabled' : ''}) before draining`);
      docker.buildImage(profile.tag, path.join(plan.repoRoot, 'docker', 'team-member'), buildArgs);
      const imageId = docker.imageId(profile.tag);
      if (!imageId) throw new InstallError(`Docker did not return an image ID for ${profile.tag}`);
      const entry = plan.images.get(job.key);
      entry.imageId = imageId;
      entry.pendingBuild = false;
      entry.justBuilt = true;
    } else if (job.kind === 'custom') {
      log(`Building custom member image ${job.tag} for ${job.routes.join(', ')} before draining`);
      docker.buildImage(job.tag, job.contextDir, { dockerfile: job.dockerfileAbs });
      const imageId = docker.imageId(job.tag);
      if (!imageId) throw new InstallError(`Docker did not return an image ID for ${job.tag}`);
      const entry = plan.images.get(job.key);
      entry.imageId = imageId;
      entry.pendingBuild = false;
      entry.justBuilt = true;
    }
  }
  if (plan.requiresBuild.length > 0) {
    const compatImages = buildAppliedToolingImageMap(plan);
    // Custom metadata compatibility checks use the same probe as the installer.
    const installModule = await import('./install.mjs');
    installModule.preflightCustomImages(docker, inputs, compatImages);
    installModule.preflightDockerTooling(docker, inputs, compatImages);
  }
  if (plan.companionImage && !plan.companionImage.imageId) {
    if (typeof docker.ensureImage !== 'function') {
      throw new InstallError(`Docker client cannot resolve required companion image ${DOCKER_COMPANION_IMAGE}`);
    }
    const imageId = docker.ensureImage(DOCKER_COMPANION_IMAGE);
    if (!imageId) throw new InstallError(`Docker did not return an image ID for ${DOCKER_COMPANION_IMAGE}`);
    plan.companionImage.imageId = String(imageId).trim();
    plan.companionImage.requiresResolve = false;
  }
  // Refresh derived per-route runtime hashes now that image IDs are resolved.
  for (const action of plan.actions) {
    if (!action.member) continue;
    const image = imageForMemberInPlan(action.member, plan.imagePlan);
    action.image = image;
    if (image.imageId) {
      action.desiredRuntimeHash = computeMemberSpecHash(action.member, image.imageId);
      action.desiredSummary = runtimeSummary(action.member, image);
    }
  }
}

async function waitUntil({ timeoutMs, intervalMs = 100, sleep = defaultSleep, now = Date.now }, fn, label) {
  const deadline = now() + timeoutMs;
  let lastError = null;
  while (true) {
    try {
      const result = await fn(deadline);
      if (result) return result;
      lastError = null;
    } catch (error) {
      lastError = error;
    }
    if (now() >= deadline) {
      const detail = lastError && lastError.message ? `: ${lastError.message}` : '';
      throw new InstallError(`Timed out waiting for ${label}${detail}`);
    }
    await sleep(Math.min(intervalMs, Math.max(1, deadline - now())));
  }
}

async function waitForMemberHealth(docker, member, containerName, timeouts, sleep, now) {
  return waitUntil(
    { timeoutMs: timeouts.healthMs, intervalMs: timeouts.drainPollMs, sleep, now },
    async (deadline) => {
      const remaining = Math.max(1, Math.min(timeouts.healthMs, deadline - now()));
      const info = inspect(docker, containerName, { timeoutMs: remaining });
      if (!info) throw new InstallError(`container ${containerName} disappeared`);
      if (!containerRunning(info)) throw new InstallError(`container ${containerName} is not running`);
      const health = containerHealth(info);
      if (health === 'unhealthy') throw new InstallError(`container ${containerName} is unhealthy`);
      if (health === 'healthy' || health === 'none') return info;
      return null;
    },
    `member ${member.route} health`,
  );
}

async function waitForCompanionHealth(docker, companionName, timeouts, sleep, now) {
  return waitUntil(
    { timeoutMs: timeouts.healthMs, intervalMs: timeouts.drainPollMs, sleep, now },
    async (deadline) => {
      const remaining = Math.max(1, Math.min(timeouts.healthMs, deadline - now()));
      const info = inspect(docker, companionName, { timeoutMs: remaining });
      if (!info) throw new InstallError(`companion ${companionName} disappeared`);
      if (!containerRunning(info)) throw new InstallError(`companion ${companionName} is not running`);
      return info;
    },
    `Docker companion ${companionName}`,
  );
}

async function waitForControl(memberClient, containerName, timeouts, sleep, now, predicate = () => true, label = 'local member control') {
  return waitUntil(
    { timeoutMs: timeouts.controlMs, intervalMs: timeouts.drainPollMs, sleep, now },
    async (deadline) => {
      const remaining = Math.max(1, Math.min(timeouts.controlMs, deadline - now()));
      const response = await memberClient.controlStatus(containerName, { timeoutMs: remaining });
      if (!response || !response.ok || !isPlainObject(response.body)) return null;
      return predicate(response.body) ? response.body : null;
    },
    `${label} on ${containerName}`,
  );
}

function sleepSync(ms) {
  const buffer = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buffer, 0, 0, ms);
}

function parsePids(text) {
  return String(text || '')
    .split(/\s+/)
    .map((value) => value.trim())
    .filter((value) => /^[0-9]+$/.test(value));
}

async function nginxWorkerPids(docker) {
  if (typeof docker.exec !== 'function' && typeof docker.execResult !== 'function') return [];
  try {
    const script = 'for d in /proc/[0-9]*; do c=$(tr "\\000" " " < "$d/cmdline" 2>/dev/null || true); case "$c" in *"nginx: worker process"*) basename "$d";; esac; done';
    const result = dockerExec(docker, NGINX_CONTAINER, ['sh', '-c', script]);
    if (!result || (typeof result.status === 'number' && result.status !== 0)) return [];
    return parsePids(result.stdout);
  } catch {
    return [];
  }
}

async function reloadGatewayGracefully({ docker, log, sleep = defaultSleep }) {
  const previousWorkers = new Set(await nginxWorkerPids(docker));
  dockerExec(docker, NGINX_CONTAINER, ['nginx', '-s', 'reload']);
  if (previousWorkers.size === 0) return;
  const timeoutMs = Number(process.env.FACTORY_NGINX_WORKER_WAIT_MS || 30000);
  const deadline = Date.now() + (Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30000);
  while (Date.now() < deadline) {
    const current = new Set(await nginxWorkerPids(docker));
    const remaining = [...previousWorkers].filter((pid) => current.has(pid));
    if (remaining.length === 0) {
      log('Gateway: previous nginx workers finished outstanding requests');
      return;
    }
    await sleep(50);
  }
  throw new InstallError('Timed out waiting for previous nginx workers to finish outstanding requests before releasing upstream addresses');
}

async function stageAndActivateGateway({
  repoRoot,
  docker,
  content,
  operationId,
  network = NETWORK,
  log,
}) {
  const paths = gatewayPaths(repoRoot);
  const stageDir = path.join(paths.stagedRoot, operationId);
  fs.mkdirSync(stageDir, { recursive: true });
  writeFileAtomic(path.join(stageDir, 'members.conf'), content, 0o644);
  if (typeof docker.validateNginxConfig !== 'function') {
    throw new InstallError('Docker client cannot validate nginx configuration');
  }
  docker.validateNginxConfig({
    image: NGINX_IMAGE,
    configDir: stageDir,
    network,
  });
  fs.mkdirSync(paths.activeDir, { recursive: true });
  writeFileAtomic(paths.activeFile, content, 0o644);
  log('Gateway: validated and activated nginx configuration');
  const container = inspect(docker, NGINX_CONTAINER);
  if (!container) throw new InstallError('Gateway container factory-nginx is missing');
  if (!containerRunning(container)) throw new InstallError('Gateway container factory-nginx is not running');
  await reloadGatewayGracefully({ docker, log });
  log('Gateway: reloaded nginx');
}

async function probeGatewayHttp({
  baseUrl,
  token,
  members,
  retiredRoutes = [],
  maintenanceRoutes = [],
  timeoutMs,
  fetchImpl = fetch,
  fetchTimeoutMs = 4000,
}) {
  const base = String(baseUrl).replace(/\/+$/, '');
  const authHeaders = token ? { Authorization: `Bearer ${token}` } : {};
  async function request(pathname, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), fetchTimeoutMs);
    try {
      return await fetchImpl(`${base}${pathname}`, {
        method: 'GET',
        redirect: 'manual',
        ...options,
        headers: { Connection: 'close', ...(options.headers || {}) },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (true) {
    try {
      for (const member of members) {
        const route = member.route;
        if (maintenanceRoutes.includes(route)) {
          const response = await request(`/v1/${route}/health`);
          if (response.status !== 503) throw new Error(`maintenance route /v1/${route}/health returned HTTP ${response.status}`);
          const retryAfter = response.headers.get('retry-after');
          if (!retryAfter) throw new Error(`maintenance route /v1/${route}/health is missing Retry-After`);
          const authResponse = await request(`/v1/${route}/status`, { headers: authHeaders });
          if (authResponse.status !== 503) throw new Error(`maintenance route /v1/${route}/status returned HTTP ${authResponse.status}`);
          continue;
        }
        const health = await request(`/v1/${route}/health`);
        if (health.status !== 200) throw new Error(`/v1/${route}/health returned HTTP ${health.status}`);
        const healthBody = await health.json().catch(() => null);
        if (!healthBody || healthBody.ok !== true) throw new Error(`/v1/${route}/health did not return ok:true`);
        const unauth = await request(`/v1/${route}/status`);
        if (unauth.status !== 401) throw new Error(`/v1/${route}/status without auth returned HTTP ${unauth.status}`);
        const authorized = await request(`/v1/${route}/status`, { headers: authHeaders });
        if (authorized.status !== 200) throw new Error(`/v1/${route}/status with auth returned HTTP ${authorized.status}`);
        const doc = await request(`/v1/${route}/files/agents-md`, { headers: authHeaders });
        if (doc.status !== 200) throw new Error(`/v1/${route}/files/agents-md returned HTTP ${doc.status}`);
      }
      for (const route of retiredRoutes) {
        const response = await request(`/v1/${route}/health`);
        if (response.status !== 404) throw new Error(`retired route /v1/${route}/health still returned HTTP ${response.status}`);
      }
      return true;
    } catch (error) {
      lastError = error;
      if (Date.now() >= deadline) {
        throw new InstallError(`Gateway verification failed: ${lastError.message}`);
      }
      await defaultSleep(150);
    }
  }
}

function basicAuthHeader(user, pass) {
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

async function probeUiConfig({
  baseUrl,
  uiUser,
  uiPass,
  expectedRoutes,
  expectedGeneration = null,
  timeoutMs,
  fetchImpl = fetch,
  fetchTimeoutMs = 4000,
}) {
  const base = String(baseUrl).replace(/\/+$/, '');
  const auth = basicAuthHeader(uiUser, uiPass);
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (true) {
    try {
      const unauth = await fetchImpl(`${base}/api/ui/config`, {
        headers: { Connection: 'close' },
        redirect: 'manual',
        signal: AbortSignal.timeout(fetchTimeoutMs),
      });
      if (unauth.status !== 401) throw new Error(`unauthenticated /api/ui/config returned HTTP ${unauth.status}`);
      const response = await fetchImpl(`${base}/api/ui/config`, {
        headers: { Authorization: auth, Connection: 'close' },
        redirect: 'manual',
        signal: AbortSignal.timeout(fetchTimeoutMs),
      });
      if (response.status !== 200) throw new Error(`authenticated /api/ui/config returned HTTP ${response.status}`);
      const body = await response.json().catch(() => null);
      if (!body || !Array.isArray(body.members)) throw new Error('UI config response is missing members');
      const routes = body.members.map((member) => member.route).sort();
      const expected = [...expectedRoutes].sort();
      if (JSON.stringify(routes) !== JSON.stringify(expected)) {
        throw new Error(`UI config routes ${routes.join(',')} do not match expected ${expected.join(',')}`);
      }
      if (expectedGeneration !== null) {
        const generation = body.snapshot && typeof body.snapshot.generation === 'string' ? body.snapshot.generation : null;
        if (generation !== expectedGeneration) {
          throw new Error(`UI config generation ${generation ?? 'missing'} does not match expected ${expectedGeneration}`);
        }
      }
      return body;
    } catch (error) {
      lastError = error;
      if (Date.now() >= deadline) {
        throw new InstallError(`UI verification failed: ${lastError.message}`);
      }
      await defaultSleep(150);
    }
  }
}

async function verifyPublishedServices({
  plan,
  repoRoot,
  docker,
  memberClient,
  options,
  expectedUiGeneration,
  membersForProbe = null,
  retiredRoutes = [],
  maintenanceRoutes = [],
  expectedRoutes = null,
  skipUi = false,
}) {
  const baseUrl = memberClient?.gatewayUrl || GATEWAY_URL;
  const token = plan.inputs?.memberApiToken || plan.memberApiToken || '';
  const mergedTimeouts = { ...DEFAULT_TIMEOUTS, ...(options.timeouts || {}) };
  const probe = options.probeGateway;
  if (typeof probe === 'function') {
    await probe({
      baseUrl,
      token,
      members: membersForProbe || plan.plannedRoutes,
      retiredRoutes,
      maintenanceRoutes,
      expectedUiGeneration,
    });
  } else {
    await probeGatewayHttp({
      baseUrl,
      token,
      members: membersForProbe || plan.plannedRoutes,
      retiredRoutes,
      maintenanceRoutes,
      timeoutMs: mergedTimeouts.gatewayProbeMs,
      fetchImpl: options.fetchImpl || fetch,
    });
  }
  if (!skipUi) {
    const uiProbe = options.probeUi;
    const routes = expectedRoutes || plan.plannedRoutes.map((member) => member.route);
    if (typeof uiProbe === 'function') {
      await uiProbe({ baseUrl, uiUser: plan.inputs.uiUser, uiPass: plan.inputs.uiPass, expectedRoutes: routes, expectedGeneration: expectedUiGeneration });
    } else {
      await probeUiConfig({
        baseUrl,
        uiUser: plan.inputs.uiUser,
        uiPass: plan.inputs.uiPass,
        expectedRoutes: routes,
        expectedGeneration: expectedUiGeneration,
        timeoutMs: mergedTimeouts.uiProbeMs,
        fetchImpl: options.fetchImpl || fetch,
      });
    }
  }
}

function backupPreviousOutputs(repoRoot, pending) {
  const paths = gatewayPaths(repoRoot);
  const files = {
    membersMap: path.join(repoRoot, 'members-map.yaml'),
    workflow: path.join(repoRoot, 'applied-workflow.yaml'),
    nginx: paths.activeFile,
    uiManifest: path.join(repoRoot, 'ui-data', 'manifest.json'),
    generationInfo: path.join(repoRoot, 'ui-data', 'generation.json'),
  };
  const previous = {};
  const journalFiles = {
    membersMap: 'outputs/members-map.yaml',
    workflow: 'outputs/applied-workflow.yaml',
    nginx: 'outputs/nginx-members.conf',
    uiManifest: 'outputs/ui-manifest.json',
    generationInfo: 'outputs/live-generation.json',
  };
  for (const [key, file] of Object.entries(files)) {
    if (fs.existsSync(file)) {
      const content = fs.readFileSync(file, 'utf8');
      writeJournalFile(repoRoot, pending.operationId, journalFiles[key], content);
      previous[key] = { existed: true, file: journalFiles[key], hash: sha256(content) };
    } else {
      previous[key] = { existed: false, file: journalFiles[key], hash: null };
    }
  }
  return previous;
}

function restorePreviousOutputs(repoRoot, pending) {
  const previous = pending.rollback?.previousOutputs;
  if (!previous) return;
  const paths = gatewayPaths(repoRoot);
  const targets = {
    membersMap: path.join(repoRoot, 'members-map.yaml'),
    workflow: path.join(repoRoot, 'applied-workflow.yaml'),
    nginx: paths.activeFile,
    uiManifest: path.join(repoRoot, 'ui-data', 'manifest.json'),
    generationInfo: path.join(repoRoot, 'ui-data', 'generation.json'),
  };
  for (const [key, meta] of Object.entries(previous)) {
    const target = targets[key];
    if (!target) continue;
    if (!meta.existed) {
      if (fs.existsSync(target)) fs.rmSync(target, { force: true });
      continue;
    }
    const content = readJournalFile(repoRoot, pending.operationId, meta.file);
    if (content === null) throw new InstallError(`Rollback backup for ${key} is missing`);
    let current = null;
    try { current = fs.readFileSync(target, 'utf8'); } catch { current = null; }
    if (current === content) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    writeFileAtomic(target, content, 0o644);
  }
}

function clearStagedMarker(repoRoot, route) {
  fs.rmSync(path.join(repoRoot, 'members', route, 'data', '.factory-staged-route'), { force: true });
}

function writeStagedMarker(repoRoot, route) {
  const dir = path.join(repoRoot, 'members', route, 'data');
  fs.mkdirSync(dir, { recursive: true });
  writeFileAtomic(path.join(dir, '.factory-staged-route'), 'staged by team.sh apply\n', 0o600);
}

function ensureMemberDirs(repoRoot, member) {
  fs.mkdirSync(member.workspaceDir, { recursive: true });
  fs.mkdirSync(member.dataDir, { recursive: true });
  if (member.dockerEnabled) {
    fs.mkdirSync(member.dockerEngineDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(member.dockerSocketDir, { recursive: true, mode: 0o700 });
  }
}

function companionSpecFor(member, plan) {
  if (!member.dockerEnabled) return null;
  const image = plan.companionImage;
  if (!image || !image.imageId) throw new InstallError(`No resolved Docker companion image for route ${member.route}`);
  const specHash = computeDockerCompanionSpecHash({
    member,
    imageId: image.imageId,
    imageTag: image.tag,
  });
  return { specHash, imageId: image.imageId, imageTag: image.tag };
}

async function cutoverCompanionReplace({
  pending,
  repoRoot,
  docker,
  member,
  plan,
  route,
  operationId,
  installationId,
  timeouts,
  sleep,
  now,
  log,
  oldDockerEnabled,
  companionNeedsReplace,
  allowLegacy = false,
}) {
  const desiredDockerEnabled = member.dockerEnabled;
  if (!companionNeedsReplace) {
    if (desiredDockerEnabled) {
      const existingCompanion = inspect(docker, member.dockerCompanionName);
      if (!existingCompanion || !containerRunning(existingCompanion)) {
        throw new InstallError(`Route ${route}: existing Docker companion is not running`);
      }
    }
    return pending;
  }
  const oldCompanionName = member.dockerCompanionName;
  const oldCompanion = oldDockerEnabled ? inspect(docker, oldCompanionName) : null;
  if (oldCompanion) {
    if (!containerOwnedBy(oldCompanion, { installationId, role: 'docker', route, name: oldCompanionName, allowMissingInstallation: allowLegacy })) {
      throw new InstallError(`Route ${route}: Docker companion ownership validation failed before cutover`);
    }
    const oldRollbackName = `${oldCompanionName}--rollback-${operationId}`;
    pending = updatePendingState(repoRoot, pending, {
      rollback: {
        ...(pending.rollback || {}),
        renamedCompanions: {
          ...(pending.rollback?.renamedCompanions || {}),
          [route]: {
            name: oldCompanionName,
            rollbackName: oldRollbackName,
            containerId: oldCompanion.Id,
            wasRunning: containerRunning(oldCompanion),
            legacy: allowLegacy,
          },
        },
      },
    });
    if (containerRunning(oldCompanion)) {
      docker.stopContainer(oldCompanion.Id || oldCompanionName, timeouts.stopTimeoutSeconds);
      const stoppedCompanion = inspect(docker, oldCompanion.Id || oldCompanionName);
      if (!stoppedCompanion || containerRunning(stoppedCompanion)) {
        throw new InstallError(`Route ${route}: old Docker companion did not stop`);
      }
    }
    docker.renameContainer(oldCompanion.Id || oldCompanionName, oldRollbackName);
    const renamedCompanion = inspect(docker, oldRollbackName);
    if (!renamedCompanion || renamedCompanion.Id !== oldCompanion.Id) {
      throw new InstallError(`Route ${route}: old Docker companion rename could not be verified`);
    }
  }
  if (desiredDockerEnabled) {
    pending = updatePendingState(repoRoot, pending, {
      rollback: {
        ...(pending.rollback || {}),
        newCompanions: {
          ...(pending.rollback?.newCompanions || {}),
          [route]: { name: member.dockerCompanionName, route, kind: 'engine' },
        },
      },
    });
    const activeCompanion = createCompanionContainer({
      repoRoot,
      docker,
      member,
      plan,
      operationId,
      installationId,
      log,
    });
    pending = updatePendingState(repoRoot, pending, {
      rollback: {
        ...(pending.rollback || {}),
        newCompanions: {
          ...(pending.rollback?.newCompanions || {}),
          [route]: { ...activeCompanion, kind: 'engine' },
        },
      },
    });
    await waitForCompanionHealth(docker, member.dockerCompanionName, timeouts, sleep, now);
  }
  return pending;
}

function createCompanionContainer({ repoRoot, docker, member, plan, operationId, installationId, log }) {
  const spec = companionSpecFor(member, plan);
  if (!spec) return null;
  const companion = inspect(docker, member.dockerCompanionName);
  if (companion) throw new InstallError(`Docker companion ${member.dockerCompanionName} already exists unexpectedly`);
  const networkInfo = typeof docker.inspectNetwork === 'function' ? docker.inspectNetwork(member.dockerNetwork) : null;
  if (!networkInfo) {
    if (typeof docker.ensureNetwork !== 'function') throw new InstallError('Docker client cannot create route networks');
    docker.ensureNetwork(member.dockerNetwork, {
      labels: installationLabels(installationId, 'docker-network', member.route),
    });
  }
  const args = buildCompanionRunArgs(member, spec.specHash, plan.companionImage, installationId, {
    stagedOperation: operationId,
  });
  docker.runDetached(args, {});
  const created = inspect(docker, member.dockerCompanionName);
  if (!created) throw new InstallError(`Failed to create Docker companion ${member.dockerCompanionName}`);
  log(`Docker companion for ${member.route}: started ${member.dockerCompanionName}`);
  return { ...spec, containerId: created.Id, name: member.dockerCompanionName, route: member.route };
}

function createMemberContainer({
  docker,
  member,
  plan,
  installationId,
  operationId,
  log,
}) {
  const image = imageForMemberInPlan(member, plan.imagePlan);
  const imageId = imageIdFor(member, image);
  const specHash = computeMemberSpecHash(member, imageId);
  const args = buildMemberRunArgs(member, specHash, image, installationId, { startHeldOperation: operationId });
  docker.runDetached(args, dockerRunEnv(member, operationId));
  const created = inspect(docker, member.name);
  if (!created) throw new InstallError(`Failed to create member container ${member.name}`);
  log(`Member ${member.route}: started staged held container ${member.name}`);
  return { containerId: created.Id, specHash, imageId, imageTag: image.tag, imageProfile: image.profile };
}

function containerOwnedBy(container, { installationId, role, route, name, allowMissingInstallation = false }) {
  if (!container) return false;
  const labels = containerLabels(container);
  const actualName = String(container.Name || '').replace(/^\//, '');
  if (name && actualName && actualName !== name) return false;
  if (labels['factory.managed'] !== 'true') return false;
  if (labels['factory.role'] !== role) return false;
  if (route !== undefined && labels['factory.route'] !== route) return false;
  if (labels['factory.installation'] !== installationId) {
    if (!(allowMissingInstallation && !labels['factory.installation'])) return false;
  }
  return true;
}

function stopAndRemoveContainer(docker, containerName, expectedId, ownership, log, label) {
  let info = inspect(docker, expectedId || containerName);
  if (!info && containerName !== expectedId) info = inspect(docker, containerName);
  if (!info) return false;
  if (ownership && !containerOwnedBy(info, ownership)) {
    throw new InstallError(`Refusing to remove ${label}: container ownership does not match installation record`);
  }
  if (containerRunning(info)) {
    if (typeof docker.stopContainer !== 'function') throw new InstallError('Docker client cannot stop containers');
    docker.stopContainer(info.Id || containerName, 30);
  }
  const afterStop = inspect(docker, info.Id || containerName);
  if (afterStop && containerRunning(afterStop)) {
    throw new InstallError(`Container ${label} is still running after graceful stop`);
  }
  if (typeof docker.removeContainer !== 'function') throw new InstallError('Docker client cannot remove containers');
  docker.removeContainer(info.Id || containerName);
  const afterRemove = inspect(docker, info.Id || containerName);
  if (afterRemove) throw new InstallError(`Container ${label} still exists after removal`);
  if (log) log(`Removed ${label}`);
  return true;
}

function cleanupRouteNetwork(docker, memberOrRoute, installationId, log) {
  const route = typeof memberOrRoute === 'string' ? memberOrRoute : memberOrRoute?.route;
  if (!route) return;
  if (typeof docker.inspectNetwork !== 'function' || typeof docker.removeNetwork !== 'function') return;
  const dockerNetwork =
    (typeof memberOrRoute === 'object' && memberOrRoute?.dockerNetwork) ||
    dockerRouteNetworkForRoute(route);
  const network = docker.inspectNetwork(dockerNetwork);
  if (!network) return;
  const labels = network.Labels || {};
  if (
    labels['factory.managed'] !== 'true' ||
    labels['factory.role'] !== 'docker-network' ||
    labels['factory.route'] !== route ||
    (labels['factory.installation'] && labels['factory.installation'] !== installationId)
  ) {
    return;
  }
  try {
    docker.removeNetwork(network.Id || dockerNetwork);
    if (log) log(`Removed Docker route network ${dockerNetwork}`);
  } catch (error) {
    if (log) log(`Could not remove Docker route network ${dockerNetwork}: ${error.message}`);
    throw error;
  }
}

function cleanupRouteSocketDir(repoRoot, route, log) {
  const socketDir = path.join(repoRoot, 'members', route, 'docker-socket');
  if (!fs.existsSync(socketDir)) return;
  try {
    fs.rmSync(socketDir, { recursive: true, force: true });
    if (log) log(`Removed Docker socket directory for ${route}`);
  } catch (error) {
    throw new InstallError(`Failed to remove Docker socket directory for ${route}: ${error.message}`);
  }
}

function routeMemberFromInput(plan, route) {
  return plan.inputs.members.find((member) => member.route === route) || null;
}

function appliedRouteIsLegacy(plan, route) {
  return plan.applied?.routes?.[route]?.legacy === true;
}

function serviceRoleForKey(key) {
  return key === 'gateway' ? 'nginx' : 'ui';
}

function serviceCanonicalName(key) {
  return key === 'gateway' ? NGINX_CONTAINER : UI_CONTAINER;
}

function serviceRollbackOwnershipMatches(container, { role, name, installationId, legacy }) {
  if (!container) return false;
  const labels = containerLabels(container);
  const actualName = String(container.Name || '').replace(/^\//, '');
  if (name && actualName !== name) return false;
  if (labels['factory.managed'] !== 'true') return false;
  if (labels['factory.role'] !== role) return false;
  if (labels['factory.route'] !== undefined) return false;
  if (legacy) {
    if (labels['factory.installation'] && labels['factory.installation'] !== installationId) return false;
  } else if (labels['factory.installation'] !== installationId) {
    return false;
  }
  return true;
}

function validateServiceRollbackContainer({ repoRoot, container, role, name, installationId, legacy, errors }) {
  validateContainerIdentity({
    repoRoot,
    container,
    role,
    route: null,
    expectedName: name,
    installationId,
    legacyAllowed: legacy === true,
    errors,
    label: `service ${role}`,
  });
}

function restoreServiceFileBackups(repoRoot, pending) {
  const backups = pending.rollback?.serviceFileBackups;
  if (!backups) return;
  const targets = {
    nginxActive: path.join(repoRoot, 'nginx', 'conf.d', 'members.conf'),
    nginxLegacy: path.join(repoRoot, 'nginx', 'members.conf'),
    uiManifest: path.join(repoRoot, 'ui-data', 'manifest.json'),
  };
  for (const [key, target] of Object.entries(targets)) {
    const meta = backups[key];
    if (!meta) continue;
    if (!meta.existed) {
      fs.rmSync(target, { force: true });
      continue;
    }
    const content = readJournalFile(repoRoot, pending.operationId, meta.file);
    if (content === null) throw new InstallError(`Service rollback backup ${key} is missing`);
    let current = null;
    try { current = fs.readFileSync(target, 'utf8'); } catch { current = null; }
    if (current === content) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      fs.writeFileSync(target, content, { encoding: 'utf8' });
    } catch {
      writeFileAtomic(target, content, 0o644);
    }
  }
  if (backups.uiGenerationPath && backups.uiGenerationExisted === false) {
    const genDir = path.join(repoRoot, ...backups.uiGenerationPath.split('/'));
    if (/^ui-data\/generations\/[a-zA-Z0-9._-]+$/.test(backups.uiGenerationPath)) {
      fs.rmSync(genDir, { recursive: true, force: true });
    }
  }
}

async function restoreServiceSwapsBeforeCommit({
  repoRoot,
  docker,
  pending,
  installationId,
  log,
  sleep,
}) {
  const ambiguous = [];
  const swaps = pending.rollback?.serviceSwaps || {};
  const keys = Object.keys(swaps).reverse();
  for (const key of keys) {
    const record = swaps[key];
    const role = serviceRoleForKey(key);
    const canonicalName = record.name || serviceCanonicalName(key);
    const previous = record.previous || { existed: false };
    const newRecord = record.new || {};
    const rollbackName = record.rollbackName;
    // Remove a verified replacement if it occupies the canonical name.
    let canonical = inspect(docker, canonicalName);
    if (canonical && (!previous.existed || canonical.Id !== previous.containerId)) {
      const replacementErrors = [];
      validateServiceRollbackContainer({
        repoRoot,
        container: canonical,
        role,
        name: canonicalName,
        installationId,
        legacy: false,
        errors: replacementErrors,
      });
      const verifiedReplacement =
        replacementErrors.length === 0 &&
        serviceRollbackOwnershipMatches(canonical, {
          role,
          name: canonicalName,
          installationId,
          legacy: false,
        }) &&
        (!newRecord.containerId || canonical.Id === newRecord.containerId);
      if (!verifiedReplacement) {
        ambiguous.push(`service ${key}: canonical ${canonicalName} (${canonical.Id}) is not a verified replacement (${replacementErrors.join('; ') || 'ID/ownership mismatch'}); refusing to remove it`);
        continue;
      }
      try {
        if (containerRunning(canonical)) docker.stopContainer(canonical.Id, 30);
        docker.removeContainer(canonical.Id);
        if (inspect(docker, canonical.Id)) {
          throw new InstallError(`replacement ${canonical.Id} still exists after removal`);
        }
        log(`Service ${key}: removed verified replacement ${canonical.Id}`);
      } catch (error) {
        ambiguous.push(`service ${key}: failed to remove replacement: ${error.message}`);
        continue;
      }
    }
    if (!previous.existed) continue;
    let old = inspect(docker, previous.containerId || rollbackName);
    if (!old && rollbackName) old = inspect(docker, rollbackName);
    if (!old) {
      const stillCanonical = inspect(docker, canonicalName);
      if (stillCanonical && stillCanonical.Id === previous.containerId) old = stillCanonical;
    }
    if (!old || old.Id !== previous.containerId) {
      ambiguous.push(`service ${key}: original container ${previous.containerId} is missing or changed during rollback`);
      continue;
    }
    const currentName = String(old.Name || '').replace(/^\//, '');
    const oldErrors = [];
    validateServiceRollbackContainer({
      repoRoot,
      container: old,
      role,
      name: currentName === canonicalName ? canonicalName : rollbackName,
      installationId,
      legacy: previous.legacy === true,
      errors: oldErrors,
    });
    if (
      oldErrors.length > 0 ||
      !serviceRollbackOwnershipMatches(old, {
        role,
        name: currentName === canonicalName ? canonicalName : rollbackName,
        installationId,
        legacy: previous.legacy === true,
      })
    ) {
      ambiguous.push(`service ${key}: original container ${old.Id} failed ownership verification during rollback${oldErrors.length ? ` (${oldErrors.join('; ')})` : ''}`);
      continue;
    }
    if (currentName === rollbackName) {
      if (inspect(docker, canonicalName)) {
        ambiguous.push(`service ${key}: canonical name ${canonicalName} is occupied during rollback`);
        continue;
      }
      try {
        docker.renameContainer(old.Id, canonicalName);
        const renamed = inspect(docker, canonicalName);
        if (!renamed || renamed.Id !== old.Id) throw new InstallError('rename verification failed');
      } catch (error) {
        ambiguous.push(`service ${key}: failed to rename original container back: ${error.message}`);
        continue;
      }
    } else if (currentName !== canonicalName) {
      ambiguous.push(`service ${key}: original container has unexpected name ${currentName}`);
      continue;
    }
    if (previous.wasRunning) {
      const restored = inspect(docker, canonicalName);
      if (restored && !containerRunning(restored)) {
        try {
          docker.startContainer(restored.Id || canonicalName);
          let waited = inspect(docker, canonicalName);
          const deadline = Date.now() + 10000;
          while (waited && !containerRunning(waited) && Date.now() < deadline) {
            await sleep(50);
            waited = inspect(docker, canonicalName);
          }
          if (!waited || !containerRunning(waited)) throw new InstallError('container did not start');
          log(`Service ${key}: restored original container ${restored.Id}`);
        } catch (error) {
          ambiguous.push(`service ${key}: failed to restart original container: ${error.message}`);
        }
      }
    }
  }
  try {
    restoreServiceFileBackups(repoRoot, pending);
  } catch (error) {
    ambiguous.push(`failed to restore service configuration files: ${error.message}`);
  }
  return ambiguous;
}

function cleanupServiceRollbacksAfterCommit({ repoRoot, docker, pending, installationId, log }) {
  const errors = [];
  const swaps = pending.rollback?.serviceSwaps || {};
  for (const [key, record] of Object.entries(swaps)) {
    const role = serviceRoleForKey(key);
    const canonicalName = record.name || serviceCanonicalName(key);
    const previous = record.previous || { existed: false };
    const newRecord = record.new || {};
    const canonical = inspect(docker, canonicalName);
    if (!canonical) {
      errors.push(`service ${key}: committed canonical container ${canonicalName} is missing; preserving rollback container`);
      continue;
    }
    const canonicalErrors = [];
    validateServiceRollbackContainer({
      repoRoot,
      container: canonical,
      role,
      name: canonicalName,
      installationId,
      legacy: false,
      errors: canonicalErrors,
    });
    if (
      canonicalErrors.length > 0 ||
      !serviceRollbackOwnershipMatches(canonical, {
        role,
        name: canonicalName,
        installationId,
        legacy: false,
      }) ||
      (newRecord.containerId && canonical.Id !== newRecord.containerId)
    ) {
      errors.push(`service ${key}: canonical container ${canonicalName} (${canonical.Id}) is not the verified committed replacement${canonicalErrors.length ? ` (${canonicalErrors.join('; ')})` : ''}`);
      continue;
    }
    if (!previous.existed) continue;
    const old = inspect(docker, previous.containerId || record.rollbackName);
    if (!old) continue;
    if (old.Id !== previous.containerId) {
      errors.push(`service ${key}: rollback container ID changed; refusing removal`);
      continue;
    }
    const actualName = String(old.Name || '').replace(/^\//, '');
    const rollbackErrors = [];
    validateServiceRollbackContainer({
      repoRoot,
      container: old,
      role,
      name: record.rollbackName,
      installationId,
      legacy: previous.legacy === true,
      errors: rollbackErrors,
    });
    if (
      actualName !== record.rollbackName ||
      rollbackErrors.length > 0 ||
      !serviceRollbackOwnershipMatches(old, {
        role,
        name: record.rollbackName,
        installationId,
        legacy: previous.legacy === true,
      })
    ) {
      errors.push(`service ${key}: rollback container ${record.rollbackName} failed ownership verification; refusing removal${rollbackErrors.length ? ` (${rollbackErrors.join('; ')})` : ''}`);
      continue;
    }
    try {
      if (containerRunning(old)) docker.stopContainer(old.Id, 30);
      docker.removeContainer(old.Id);
      if (inspect(docker, old.Id)) throw new InstallError('container still exists after removal');
      log(`Removed replaced ${key} rollback container ${record.rollbackName}`);
    } catch (error) {
      errors.push(`service ${key}: failed to remove rollback container: ${error.message}`);
    }
  }
  return errors;
}

async function inspectContainerForRoute(plan, docker, route) {
  const info = inspect(docker, `factory-${route}`);
  if (!info) return null;
  return info;
}

async function drainAffectedRoutes({
  plan,
  docker,
  memberClient,
  operationId,
  pending,
  repoRoot,
  options,
  timeouts,
  sleep,
  now,
  log,
  hooks,
  legacyRoutes = new Set(),
}) {
  const affected = plan.actions.filter(
    (action) =>
      ['replace', 'replace-engine', 'update-role', 'retire'].includes(action.action) &&
      !legacyRoutes.has(action.route),
  );
  if (affected.length === 0) return { pending, affected: [] };
  pending = updatePendingState(repoRoot, pending, { phase: 'drain' });
  await runHook(hooks, 'afterJournal', 'drain', { pending, plan });
  const deadline = now() + plan.options.drainTimeout * 1000;
  log(`Draining ${affected.map((action) => action.route).join(', ')} (timeout ${plan.options.drainTimeout}s, deadline ${new Date(deadline).toISOString()})`);
  const attempted = [];
  const drainState = new Map();
  try {
    for (const action of affected) {
      const route = action.route;
      const member = action.member;
      const containerName = `factory-${route}`;
      const expectedId = action.containerId;
      const info = inspect(docker, containerName);
      if (!info || (expectedId && info.Id !== expectedId)) {
        throw new TeamCommandError(`Route ${route}: container identity changed before drain; replan before applying`, 1, { replan: true });
      }
      const currentRole = await memberClient.getRole(route);
      if (!currentRole || !currentRole.ok || !currentRole.json || typeof currentRole.json.content !== 'string') {
        throw new InstallError(`Route ${route}: cannot verify live role before drain`);
      }
      const currentCanonical = canonicalRoleDigest(currentRole.json.content);
      if (action.liveRoleDigest && currentCanonical.ok && currentCanonical.digest !== action.liveRoleDigest) {
        throw new TeamCommandError(`Route ${route}: live role changed since preview; replan before applying`, 1, { replan: true });
      }
      // Journal the drain intent before mutating lifecycle state so recovery can resume it.
      const pendingDrained = new Set(pending.rollback?.drainedRoutes || []);
      pendingDrained.add(route);
      pending = updatePendingState(repoRoot, pending, {
        phase: 'drain',
        rollback: {
          ...(pending.rollback || {}),
          drainedRoutes: [...pendingDrained],
        },
      });
      const drainResult = await memberClient.beginDrain(containerName, operationId);
      if (!drainResult || !drainResult.ok) {
        throw new InstallError(`Route ${route}: unable to begin drain (${drainResult?.body?.error || 'unknown error'})`);
      }
      attempted.push(route);
      drainState.set(route, 'draining');
    }

    const holdRoutes = async () => {
      for (const action of affected) {
        const route = action.route;
        if (drainState.get(route) === 'held') continue;
        const hold = await memberClient.hold(`factory-${route}`, operationId);
        if (hold && hold.ok) {
          drainState.set(route, 'held');
          pending = updatePendingState(repoRoot, pending, {
            rollback: { ...(pending.rollback || {}), heldRoutes: [...drainState.entries()].filter(([, state]) => state === 'held').map(([r]) => r) },
          });
        }
      }
    };

    let timeoutDetails = null;
    while (true) {
      let allZero = true;
      let firstBusy = null;
      let unreachable = null;
      for (const action of affected) {
        const route = action.route;
        const response = await memberClient.controlStatus(`factory-${route}`);
        if (!response || !response.ok || !isPlainObject(response.body)) {
          unreachable = { route, detail: response?.body?.error || 'member unreachable' };
          break;
        }
        const body = response.body;
        const queued = parseCountValue(body.queued);
        const running = parseCountValue(body.running);
        if (queued === null || running === null || !['ready', 'draining', 'held', 'retired'].includes(body.state)) {
          throw new InstallError(`Route ${route}: lifecycle status returned missing or malformed counts`);
        }
        if (body.busy === false && (queued > 0 || running > 0)) {
          throw new InstallError(`Route ${route}: lifecycle status returned contradictory busy/count values`);
        }
        if (queued > 0 || running > 0) {
          allZero = false;
          if (!firstBusy || queued + running > firstBusy.queued + firstBusy.running) {
            firstBusy = { route, queued, running, taskId: body.current_task_id || null };
          }
        }
      }
      if (unreachable) {
        pending = updatePendingState(repoRoot, pending, {
          phase: 'drain',
          rollback: {
            ...(pending.rollback || {}),
            drainUnreachable: unreachable,
          },
        });
        throw new TeamCommandError(
          `Route ${unreachable.route} became unreachable during drain (${unreachable.detail}); recovery is incomplete. Run .factory/team.sh recover`,
          3,
          { recoveryIncomplete: true },
        );
      }
      if (allZero) {
        await holdRoutes();
        if ([...drainState.values()].every((state) => state === 'held')) {
          await runHook(hooks, 'beforeAction', 'drain-complete', { pending, plan });
          return { pending, affected, deadline };
        }
      } else if (now() >= deadline) {
        timeoutDetails = firstBusy || { route: affected[0].route, queued: 0, running: 0, taskId: null };
        break;
      } else if (now() >= deadline) {
        break;
      }
      if (now() >= deadline) {
        if (firstBusy) timeoutDetails = firstBusy;
        if (timeoutDetails) break;
        // Even when zero, hold may still be racing the worker; check deadline.
        if (drainState && [...drainState.values()].every((state) => state === 'held')) continue;
        timeoutDetails = { route: affected[0].route, queued: 0, running: 0, taskId: null };
        break;
      }
      await sleep(timeouts.drainPollMs);
    }

    // Timeout: resume every route held/draining under this operation.
    log(
      `Drain timed out for route ${timeoutDetails.route} (task ${timeoutDetails.taskId || 'none'}, queued ${timeoutDetails.queued}, running ${timeoutDetails.running}); resuming routes`,
    );
    const resumeFailures = [];
    for (const route of attempted) {
      const result = await memberClient.resume(`factory-${route}`, operationId);
      if (!result || !result.ok) resumeFailures.push(`${route}: ${result?.body?.error || 'resume failed'}`);
    }
    if (resumeFailures.length > 0) {
      pending = updatePendingState(repoRoot, pending, { phase: 'drain', rollback: { ...(pending.rollback || {}), timeoutResumeFailures: resumeFailures } });
      throw new TeamCommandError(
        `Drain timed out for route ${timeoutDetails.route} and recovery could not resume: ${resumeFailures.join('; ')}. Run .factory/team.sh recover`,
        3,
        { recoveryIncomplete: true },
      );
    }
    throw new TeamCommandError(
      `Drain timeout after ${plan.options.drainTimeout}s: blocking route ${timeoutDetails.route}, task ${timeoutDetails.taskId || 'none'}, queued ${timeoutDetails.queued}, running ${timeoutDetails.running}`,
      1,
      { drainTimeout: true, timeoutDetails },
    );
  } catch (error) {
    if (error instanceof TeamCommandError) throw error;
    // Unexpected drain error: attempt resuming routes already started.
    for (const route of attempted) {
      try {
        await memberClient.resume(`factory-${route}`, operationId);
      } catch {
        // Recovery will inspect held routes.
      }
    }
    throw error;
  }
}

function parseCountValue(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

export function parseLegacyStatus(response) {
  if (!response || typeof response !== 'object') return null;
  if (response.ok === false) return null;
  if ('status' in response && (!Number.isSafeInteger(response.status) || response.status < 200 || response.status >= 300)) {
    return null;
  }
  if (response.error) return null;
  const body =
    response.json && typeof response.json === 'object'
      ? response.json
      : response.body && typeof response.body === 'object'
        ? response.body
        : !('ok' in response) && !('status' in response)
          ? response
          : null;
  if (!isPlainObject(body)) return null;
  if (body.error !== undefined) return null;
  const hasTopQueued = Object.prototype.hasOwnProperty.call(body, 'queued');
  const hasTopRunning = Object.prototype.hasOwnProperty.call(body, 'running');
  let topQueued = null;
  let topRunning = null;
  if (hasTopQueued) {
    topQueued = parseCountValue(body.queued);
    if (topQueued === null) return null;
  }
  if (hasTopRunning) {
    topRunning = parseCountValue(body.running);
    if (topRunning === null) return null;
  }
  let queueQueued = null;
  let queueRunning = null;
  if (body.queue_counts !== undefined) {
    if (!isPlainObject(body.queue_counts)) return null;
    if (Object.prototype.hasOwnProperty.call(body.queue_counts, 'queued')) {
      queueQueued = parseCountValue(body.queue_counts.queued);
      if (queueQueued === null) return null;
    }
    if (Object.prototype.hasOwnProperty.call(body.queue_counts, 'running')) {
      queueRunning = parseCountValue(body.queue_counts.running);
      if (queueRunning === null) return null;
    }
  }
  if (topQueued === null && queueQueued === null) return null;
  if (topRunning === null && queueRunning === null) return null;
  if (topQueued !== null && queueQueued !== null && topQueued !== queueQueued) return null;
  if (topRunning !== null && queueRunning !== null && topRunning !== queueRunning) return null;
  const queued = topQueued ?? queueQueued;
  const running = topRunning ?? queueRunning;
  let busyFlag = null;
  if (body.busy !== undefined) {
    if (typeof body.busy !== 'boolean') return null;
    busyFlag = body.busy;
  }
  if (body.current_task_id !== undefined && body.current_task_id !== null && typeof body.current_task_id !== 'string') {
    return null;
  }
  const taskId = typeof body.current_task_id === 'string' ? body.current_task_id : null;
  if (busyFlag === false && (queued > 0 || running > 0 || taskId !== null)) return null;
  const busy = busyFlag === true || queued > 0 || running > 0;
  return { queued, running, busy, taskId };
}

async function quiesceLegacyRoutes({
  plan,
  docker,
  memberClient,
  operationId,
  pending,
  repoRoot,
  timeouts,
  sleep,
  now,
  log,
  hooks,
}) {
  const legacyActions = plan.actions.filter(
    (action) => action.legacyNeedsQuiescence && ['replace', 'update-role', 'retire'].includes(action.action),
  );
  if (legacyActions.length === 0) return { pending, legacyRoutes: new Set() };
  const legacyRoutes = new Set(legacyActions.map((action) => action.route));
  const publishedRoutes = Object.keys(plan.applied.routes || {});
  const membersForConfig = (publishedRoutes.length > 0 ? publishedRoutes : legacyActions.map((a) => a.route))
    .sort()
    .map((route) => ({ route }));
  const quiesceConfig = generateNginxConfig(membersForConfig, {
    generation: plan.generation.next,
    blockSubmissionRoutes: [...legacyRoutes],
  });
  pending = updatePendingState(repoRoot, pending, {
    phase: 'legacy-quiesce',
    rollback: { ...(pending.rollback || {}), gatewayModified: true },
  });
  await runHook(hooks, 'afterJournal', 'legacy-quiesce', { pending, plan });
  log(`Legacy quiescence: pausing new submissions for ${[...legacyRoutes].join(', ')} at the gateway`);
  await stageAndActivateGateway({
    repoRoot,
    docker,
    content: quiesceConfig,
    operationId,
    log,
  });
  const deadline = now() + plan.options.drainTimeout * 1000;
  let zeroStreak = 0;
  while (true) {
    let firstBusy = null;
    let unreachable = null;
    let anyBusy = false;
    for (const action of legacyActions) {
      const route = action.route;
      const response = await memberClient.getStatus(route, { readonly: true });
      const status = parseLegacyStatus(response);
      if (!status) {
        unreachable = { route, detail: response?.body?.error || response?.error || 'legacy status unavailable' };
        break;
      }
      if (status.busy || status.queued > 0 || status.running > 0) {
        anyBusy = true;
        if (
          !firstBusy ||
          status.queued + status.running > firstBusy.queued + firstBusy.running
        ) {
          firstBusy = { route, ...status };
        }
      }
    }
    if (unreachable) {
      pending = updatePendingState(repoRoot, pending, {
        phase: 'legacy-quiesce',
        rollback: { ...(pending.rollback || {}), legacyQuiesceUnreachable: unreachable },
      });
      throw new TeamCommandError(
        `Legacy route ${unreachable.route} could not be verified idle during quiescence (${unreachable.detail}); restoring previous routes without stopping the member`,
        1,
      );
    }
    if (!anyBusy) {
      zeroStreak += 1;
      if (zeroStreak >= 2) {
        log('Legacy quiescence: affected members are idle');
        pending = updatePendingState(repoRoot, pending, {
          rollback: {
            ...(pending.rollback || {}),
            legacyQuiescedRoutes: [...legacyRoutes],
          },
        });
        return { pending, legacyRoutes };
      }
    } else {
      zeroStreak = 0;
    }
    if (now() >= deadline) {
      const detail = firstBusy || { route: legacyActions[0].route, queued: 0, running: 0, taskId: null };
      throw new TeamCommandError(
        `Legacy migration timeout after ${plan.options.drainTimeout}s: blocking route ${detail.route}, task ${detail.taskId || 'none'}, queued ${detail.queued}, running ${detail.running}`,
        1,
        { drainTimeout: true, timeoutDetails: detail },
      );
    }
    await sleep(timeouts.drainPollMs);
  }
}

function journalBackupRole(repoRoot, pending, route, content, revision, digests = {}) {
  const relative = `roles/${route}.previous.md`;
  if (content !== null && content !== undefined) {
    writeJournalFile(repoRoot, pending.operationId, relative, content);
  }
  const roleWrites = { ...(pending.rollback?.roleWrites || {}) };
  roleWrites[route] = {
    previousFile: content !== null && content !== undefined ? relative : null,
    previousRevision: revision ?? null,
    ...digests,
  };
  return updatePendingState(repoRoot, pending, {
    rollback: { ...(pending.rollback || {}), roleWrites },
  });
}

async function backupPreviousRole(repoRoot, pending, memberClient, route, containerName) {
  const existing = pending.rollback?.roleWrites?.[route];
  if (existing) return { pending, previous: existing };
  const doc = await memberClient.getDocumentControl(containerName, 'agents-md');
  if (doc && doc.ok && isPlainObject(doc.body)) {
    const content = typeof doc.body.content === 'string' ? doc.body.content : null;
    const revision = doc.body.revision || doc.headers?.etag || null;
    const digest = doc.body.role_digest || (content ? canonicalRoleDigest(content) : null);
    const next = journalBackupRole(repoRoot, pending, route, content, revision, {
      previousDigest: digest && digest.ok ? digest.digest : digest && digest.digest !== undefined ? digest.digest : null,
    });
    return { pending: next, previous: next.rollback.roleWrites[route] };
  }
  if (doc && doc.status === 404) {
    const next = journalBackupRole(repoRoot, pending, route, null, null, { previousDigest: null });
    return { pending: next, previous: next.rollback.roleWrites[route] };
  }
  throw new InstallError(`Route ${route}: unable to read current role document before changing it`);
}

async function applyRoleDecision({
  plan,
  action,
  memberClient,
  containerName,
  repoRoot,
  pending,
  log,
}) {
  const member = action.member;
  const route = action.route;
  const decision = action.roleDecision || { action: 'none', writeFile: false };
  const desiredHostRaw = requiredRoleTextRaw(member);
  const desiredHostCanonical = canonicalRoleDigest(desiredHostRaw);
  if (!desiredHostCanonical.ok) throw new InstallError(`Invalid host role for ${route}: ${desiredHostCanonical.error}`);
  const doc = await memberClient.getDocumentControl(containerName, 'agents-md');
  let currentContent = null;
  let currentRevision = null;
  let currentDigest = null;
  if (doc && doc.ok && isPlainObject(doc.body)) {
    currentContent = typeof doc.body.content === 'string' ? doc.body.content : null;
    currentRevision = doc.body.revision || null;
    const canonical = currentContent !== null ? canonicalRoleDigest(currentContent) : null;
    currentDigest = canonical && canonical.ok ? canonical.digest : null;
  } else if (!doc || doc.status !== 404) {
    throw new InstallError(`Route ${route}: unable to read live role before applying document change`);
  }

  if (action.previousApplied && action.liveRoleDigest && currentDigest && currentDigest !== action.liveRoleDigest) {
    throw new TeamCommandError(`Route ${route}: live role changed after preview; replan before applying`, 1, { replan: true });
  }

  let expectedLiveDigest = decision.expectedLiveDigest || action.liveRoleDigest || null;
  let wrote = false;
  const shouldWrite =
    decision.writeFile === true ||
    (action.action === 'create' && decision.seedNew === true && currentDigest !== desiredHostCanonical.digest);
  if (shouldWrite) {
    const backup = await backupPreviousRole(repoRoot, pending, memberClient, route, containerName);
    pending = backup.pending;
    if (action.previousApplied && action.liveRoleDigest && currentDigest && currentDigest !== action.liveRoleDigest) {
      throw new TeamCommandError(`Route ${route}: live role changed while preparing update; replan before applying`, 1, { replan: true });
    }
    const put = await memberClient.putDocumentControl(containerName, 'agents-md', desiredHostRaw, {
      ifMatch: currentRevision,
    });
    if (!put || !put.ok) {
      const detail = put?.body?.error || 'document write failed';
      if (put && put.status === 412) {
        throw new TeamCommandError(`Route ${route}: conditional role update was rejected because the document changed; replan`, 1, { replan: true });
      }
      throw new InstallError(`Route ${route}: role update failed (${detail})`);
    }
    wrote = true;
    const writtenContent = put.body && typeof put.body.content === 'string' ? put.body.content : null;
    expectedLiveDigest = desiredHostCanonical.digest;
    const verifyProblem = verifyEffectiveRole(writtenContent, expectedLiveDigest);
    if (verifyProblem) throw new InstallError(`Route ${route}: ${verifyProblem}`);
    const writtenRevision = put.body?.revision || null;
    const roleWrites = { ...(pending.rollback?.roleWrites || {}) };
    roleWrites[route] = {
      ...(roleWrites[route] || {}),
      writtenRevision,
      writtenDigest: expectedLiveDigest,
    };
    pending = updatePendingState(repoRoot, pending, {
      rollback: { ...(pending.rollback || {}), roleWrites },
    });
    log(`Member ${route}: updated live role instructions`);
  } else if (!expectedLiveDigest) {
    expectedLiveDigest = desiredHostCanonical.digest;
  }

  // Read back and verify even when no write occurred.
  const readBack = await memberClient.getDocumentControl(containerName, 'agents-md');
  if (!readBack || !readBack.ok || !isPlainObject(readBack.body)) {
    throw new InstallError(`Route ${route}: unable to verify live role document`);
  }
  const verifyProblem = verifyEffectiveRole(readBack.body.content, expectedLiveDigest);
  if (verifyProblem) throw new InstallError(`Route ${route}: ${verifyProblem}`);
  return {
    pending,
    hostRoleDigest: desiredHostCanonical.digest,
    liveRoleDigest: expectedLiveDigest,
    liveRevision: readBack.body.revision || null,
    wrote,
  };
}

async function probeAndVerifyCandidate({
  plan,
  action,
  docker,
  memberClient,
  containerName,
  expectedLifecycleState = 'held',
  timeouts = null,
}) {
  const member = action.member;
  const probeTimeoutMs = Math.max(1, timeouts?.controlMs ?? DEFAULT_TIMEOUTS.controlMs);
  const probe = await memberClient.probe(containerName, { timeoutMs: probeTimeoutMs });
  if (!probe || !probe.ok || !isPlainObject(probe.body)) {
    throw new InstallError(`Route ${action.route}: local readiness probe failed (${probe?.body?.error || 'no response'})`);
  }
  const body = probe.body;
  if (body.model_ready !== true) throw new InstallError(`Route ${action.route}: model is not ready`);
  if (body.model !== member.model) throw new InstallError(`Route ${action.route}: model mismatch (expected ${member.model})`);
  if (plan.inputs.provider && body.provider && body.provider !== plan.inputs.provider) {
    throw new InstallError(`Route ${action.route}: provider mismatch`);
  }
  if (body.playwright_enabled !== (member.playwright === true)) {
    throw new InstallError(`Route ${action.route}: playwright flag mismatch`);
  }
  if (member.playwright === true && body.playwright_ready !== true) {
    throw new InstallError(`Route ${action.route}: Playwright Chromium is not ready`);
  }
  if (Boolean(body.git_access) !== (member.gitAccess === true)) {
    throw new InstallError(`Route ${action.route}: Git access flag mismatch`);
  }
  if (body.docker_access !== (member.dockerAccess || 'disabled')) {
    throw new InstallError(`Route ${action.route}: Docker access configuration mismatch`);
  }
  const status = await memberClient.controlStatus(containerName, { timeoutMs: probeTimeoutMs });
  if (!status || !status.ok || !isPlainObject(status.body)) {
    throw new InstallError(`Route ${action.route}: lifecycle status unavailable after startup`);
  }
  if (expectedLifecycleState && status.body.state !== expectedLifecycleState) {
    throw new InstallError(`Route ${action.route}: candidate lifecycle state is ${status.body.state} (expected ${expectedLifecycleState})`);
  }
  if ((Number(status.body.queued) || 0) > 0 || (Number(status.body.running) || 0) > 0) {
    throw new InstallError(`Route ${action.route}: staged candidate is not empty (queued ${status.body.queued}, running ${status.body.running})`);
  }
  const info = inspect(docker, containerName);
  if (!info) throw new InstallError(`Route ${action.route}: container ${containerName} missing during verification`);
  const image = imageForMemberInPlan(member, plan.imagePlan);
  const expectedImageId = imageIdFor(member, image);
  if (info.Image && info.Image !== expectedImageId) {
    throw new InstallError(`Route ${action.route}: container image ID ${info.Image} does not match resolved image ${expectedImageId}`);
  }
  const labels = containerLabels(info);
  if (labels['factory.spec-hash'] !== action.desiredRuntimeHash) {
    throw new InstallError(`Route ${action.route}: container runtime fingerprint does not match desired configuration`);
  }
  if (member.dockerEnabled) {
    const companion = inspect(docker, member.dockerCompanionName);
    if (!companion || !containerRunning(companion)) {
      throw new InstallError(`Route ${action.route}: dedicated Docker engine is not running`);
    }
  }
  return { probe: body, status: status.body };
}

async function rollbackContainerRole(repoRoot, pending, memberClient, route, containerName) {
  const write = pending.rollback?.roleWrites?.[route];
  if (!write) return { pending, ambiguous: null };
  const doc = await memberClient.getDocumentControl(containerName, 'agents-md');
  if (!doc || (!doc.ok && doc.status !== 404)) {
    return { pending, ambiguous: `route ${route}: cannot inspect role document during rollback` };
  }
  const currentContent = doc.ok && isPlainObject(doc.body) && typeof doc.body.content === 'string' ? doc.body.content : null;
  const currentRevision = doc.ok && isPlainObject(doc.body) ? doc.body.revision || null : null;
  if (write.writtenRevision && currentRevision && currentRevision !== write.writtenRevision) {
    return { pending, ambiguous: `route ${route}: role document changed after apply; refusing to overwrite later edit` };
  }
  if (write.writtenDigest) {
    const currentDigestResult = currentContent ? canonicalRoleDigest(currentContent) : null;
    if (!currentDigestResult || !currentDigestResult.ok || currentDigestResult.digest !== write.writtenDigest) {
      return { pending, ambiguous: `route ${route}: role document changed after apply; refusing to overwrite later edit` };
    }
  }
  if (!write.previousFile) {
    if (currentContent !== null) {
      const error = new Error('cannot remove brand-new document automatically');
      error.rollbackAmbiguous = true;
      return { pending, ambiguous: `route ${route}: no previous role backup available` };
    }
    return { pending, ambiguous: null };
  }
  const previousContent = readJournalFile(repoRoot, pending.operationId, write.previousFile);
  if (previousContent === null) return { pending, ambiguous: `route ${route}: previous role backup is missing` };
  const restore = await memberClient.putDocumentControl(containerName, 'agents-md', previousContent, {
    ifMatch: currentRevision,
  });
  if (!restore || !restore.ok) {
    return { pending, ambiguous: `route ${route}: conditional role rollback failed (${restore?.body?.error || 'unknown'})` };
  }
  const roleWrites = { ...(pending.rollback?.roleWrites || {}) };
  delete roleWrites[route];
  pending = updatePendingState(repoRoot, pending, {
    rollback: { ...(pending.rollback || {}), roleWrites },
  });
  return { pending, ambiguous: null };
}

async function restorePreviousGateway({ repoRoot, docker, plan, pending, options, log }) {
  const paths = gatewayPaths(repoRoot);
  const previous = pending.rollback?.previousOutputs?.nginx;
  if (!previous) return { restored: false };
  if (!previous.existed) {
    fs.rmSync(paths.activeFile, { force: true });
  } else {
    const content = readJournalFile(repoRoot, pending.operationId, previous.file);
    if (content === null) throw new InstallError('Previous nginx configuration backup is missing');
    fs.mkdirSync(paths.activeDir, { recursive: true });
    writeFileAtomic(paths.activeFile, content, 0o644);
  }
  if (typeof docker.validateNginxConfig === 'function') {
    docker.validateNginxConfig({
      image: NGINX_IMAGE,
      configDir: paths.activeDir,
      network: NETWORK,
    });
  }
  let nginx = inspect(docker, NGINX_CONTAINER);
  if (!nginx) throw new InstallError('Cannot reload gateway during rollback: factory-nginx missing');
  if (!containerRunning(nginx)) {
    const installId = plan.installationId || plan.applied?.installationId || plan.installationId;
    const legacyAllowed = !containerLabels(nginx)['factory.installation'];
    if (!containerOwnedBy(nginx, { installationId: installId, role: 'nginx', name: NGINX_CONTAINER, allowMissingInstallation: legacyAllowed })) {
      throw new InstallError('Cannot start gateway during rollback: container ownership validation failed');
    }
    docker.startContainer(nginx.Id || NGINX_CONTAINER);
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      nginx = inspect(docker, nginx.Id || NGINX_CONTAINER);
      if (nginx && containerRunning(nginx)) break;
      await defaultSleep(50);
    }
    if (!nginx || !containerRunning(nginx)) throw new InstallError('Cannot reload gateway during rollback: factory-nginx did not start');
  }
  await reloadGatewayGracefully({ docker, log });
  const previousPlan = plan.previousAppliedState || null;
  const applied = previousPlan || plan.applied;
  const previousMembers = Object.keys(applied?.routes || {}).map((route) => ({ route }));
  await verifyPublishedServices({
    plan: {
      ...plan,
      plannedRoutes: previousMembers,
    },
    repoRoot,
    docker,
    memberClient: plan.memberClient,
    options,
    expectedUiGeneration: pending.rollback?.previousOutputs?.uiManifest?.generation || null,
    membersForProbe: previousMembers,
    retiredRoutes: [],
    expectedRoutes: previousMembers.map((member) => member.route),
    skipUi: true,
  });
  log('Gateway: restored previous nginx configuration');
  return { restored: true };
}

async function rollbackBeforeCommit({
  repoRoot,
  docker,
  memberClient,
  plan,
  pending,
  operationId,
  installationId,
  options,
  timeouts,
  sleep,
  now,
  log,
  hooks,
}) {
  const ambiguous = [];
  const rollback = pending.rollback || {};
  const newCandidates = rollback.candidates || {};
  const renamed = rollback.renamed || {};
  const newCompanions = rollback.newCompanions || {};
  const renamedCompanions = rollback.renamedCompanions || {};
  const retiredFinalized = rollback.retiredLifecycle || {};

  await runHook(hooks, 'beforeRollback', 'rollback', { pending, plan });

  // 1. Restore previous roles while candidate/new containers still run.
  for (const route of Object.keys(rollback.roleWrites || {})) {
    const candidateName = newCandidates[route]?.name || `factory-${route}`;
    const legacyRoute = (pending.rollback?.legacyRoutes || []).includes(route);
    let info = inspect(docker, candidateName);
    let targetName = info ? (info.Id || candidateName) : null;
    if (info) {
      try {
        info = await ensureRecoveryContainerRunning(
          docker,
          info.Id || candidateName,
          { installationId, role: 'member', route, name: candidateName, allowMissingInstallation: legacyRoute },
          { sleep, timeoutMs: timeouts.healthMs },
        );
        targetName = info.Id || candidateName;
      } catch (error) {
        ambiguous.push(`route ${route}: ${error.message}`);
        continue;
      }
    }
    if (!info) {
      // Try old rollback container if candidate is absent.
      const oldName = renamed[route]?.rollbackName;
      const oldInfo = oldName ? inspect(docker, oldName) : null;
      if (oldInfo) {
        try {
          const started = await ensureRecoveryContainerRunning(
            docker,
            oldInfo.Id || oldName,
            { installationId, role: 'member', route, name: oldName, allowMissingInstallation: Boolean(renamed[route].legacy) },
            { sleep, timeoutMs: timeouts.healthMs },
          );
          info = started;
          targetName = started.Id || oldName;
        } catch (error) {
          ambiguous.push(`route ${route}: ${error.message}`);
          continue;
        }
      }
    }
    if (!info) {
      ambiguous.push(`route ${route}: no container available to restore role`);
      continue;
    }
    const result = await rollbackContainerRole(repoRoot, pending, memberClient, route, targetName);
    pending = result.pending;
    if (result.ambiguous) ambiguous.push(result.ambiguous);
  }

  // 2. Remove new candidate member containers (create/replace/restore).
  for (const [route, candidate] of Object.entries(newCandidates)) {
    const info = inspect(docker, candidate.containerId || candidate.name);
    if (!info) continue;
    if (!containerOwnedBy(info, { installationId, role: 'member', route, name: candidate.name })) {
      ambiguous.push(`route ${route}: staged candidate ${candidate.name} ownership mismatch during rollback`);
      continue;
    }
    const legacyCandidate = (pending.rollback?.legacyRoutes || []).includes(route);
    if (!containerRunning(info) && (candidate.kind === 'restore' || candidate.kind === 'create' || legacyCandidate)) {
      try {
        info = await ensureRecoveryContainerRunning(
          docker,
          info.Id || candidate.name,
          { installationId, role: 'member', route, name: candidate.name, allowMissingInstallation: legacyCandidate },
          { sleep, timeoutMs: timeouts.healthMs },
        );
      } catch (error) {
        ambiguous.push(`route ${route}: ${error.message}`);
        continue;
      }
    }
    if (candidate.kind === 'restore') {
      if (containerRunning(info)) {
        try {
          await waitForRecoveryControl(memberClient, info.Id || candidate.name, { sleep, timeoutMs: timeouts.controlMs });
        } catch (error) {
          ambiguous.push(`route ${route}: ${error.message}`);
          continue;
        }
        const retire = await memberClient.retire(info.Id || candidate.name, operationId);
        if (!retire || !retire.ok) ambiguous.push(`route ${route}: unable to finalize retired state for failed restore`);
      }
    } else if (candidate.kind === 'create') {
      if (containerRunning(info)) {
        try {
          await waitForRecoveryControl(memberClient, info.Id || candidate.name, { sleep, timeoutMs: timeouts.controlMs });
        } catch (error) {
          ambiguous.push(`route ${route}: ${error.message}`);
          continue;
        }
        const resume = await memberClient.resume(info.Id || candidate.name, operationId);
        if (!resume || !resume.ok) {
          const status = await memberClient.controlStatus(info.Id || candidate.name);
          if (!(status && status.ok && status.body?.state === 'ready')) {
            ambiguous.push(`route ${route}: unable to release staged hold before removing failed creation`);
          }
        }
      }
    } else if (candidate.kind === 'replace' && legacyCandidate && containerRunning(info)) {
      // Restored legacy containers ignore lifecycle metadata; reset shared DB state to ready.
      try {
        await waitForRecoveryControl(memberClient, info.Id || candidate.name, { sleep, timeoutMs: timeouts.controlMs });
      } catch (error) {
        ambiguous.push(`route ${route}: ${error.message}`);
        continue;
      }
      const resume = await memberClient.resume(info.Id || candidate.name, operationId);
      if (!resume || !resume.ok) {
        const status = await memberClient.controlStatus(info.Id || candidate.name);
        if (!(status && status.ok && status.body?.state === 'ready')) {
          ambiguous.push(`route ${route}: unable to release staged hold before restoring legacy container`);
        }
      }
    }
    try {
      stopAndRemoveContainer(docker, candidate.name, candidate.containerId, { installationId, role: 'member', route, name: candidate.name }, log, `staged member ${candidate.name}`);
    } catch (error) {
      ambiguous.push(error.message);
    }
  }

  // 3. Stop/remove new companion engines created by this operation.
  for (const [route, companion] of Object.entries(newCompanions)) {
    const info = inspect(docker, companion.containerId || companion.name);
    if (!info) continue;
    if (!containerOwnedBy(info, { installationId, role: 'docker', route, name: companion.name })) {
      ambiguous.push(`route ${route}: new Docker companion ownership mismatch during rollback`);
      continue;
    }
    try {
      stopAndRemoveContainer(docker, companion.name, companion.containerId, { installationId, role: 'docker', route, name: companion.name }, log, `staged Docker companion ${companion.name}`);
    } catch (error) {
      ambiguous.push(error.message);
    }
  }

  // 4. Restore renamed old companion engines and start them if needed.
  for (const [route, record] of Object.entries(renamedCompanions)) {
    const oldInfo = inspect(docker, record.containerId || record.rollbackName);
    if (!oldInfo) {
      ambiguous.push(`route ${route}: old Docker companion ${record.rollbackName} is missing during rollback`);
      continue;
    }
    if (String(oldInfo.Name || '').replace(/^\//, '') === record.rollbackName) {
      try {
        docker.renameContainer(oldInfo.Id || record.rollbackName, record.name);
      } catch (error) {
        ambiguous.push(`route ${route}: failed to rename old Docker companion back: ${error.message}`);
        continue;
      }
    }
    if (record.wasRunning) {
      const restored = inspect(docker, record.name);
      if (restored && !containerRunning(restored)) {
        try { docker.startContainer(record.name); } catch (error) { ambiguous.push(`route ${route}: failed to start old Docker companion: ${error.message}`); }
      }
    }
  }

  // 4b. Restart official member containers stopped only for a companion swap.
  for (const [route, record] of Object.entries(rollback.stoppedForEngine || {})) {
    const info = inspect(docker, record.containerId || record.name);
    if (!info) {
      ambiguous.push(`route ${route}: member container ${record.name} is missing during rollback`);
      continue;
    }
    if (record.wasRunning && !containerRunning(info)) {
      try {
        docker.startContainer(record.name);
      } catch (error) {
        ambiguous.push(`route ${route}: failed to restart member after engine rollback: ${error.message}`);
      }
    }
  }

  // 5. Rename old member containers back to canonical names and restart if originally running.
  const restoredRoutes = [];
  for (const [route, record] of Object.entries(renamed)) {
    let oldInfo = inspect(docker, record.containerId || record.rollbackName);
    if (!oldInfo) {
      ambiguous.push(`route ${route}: original container ${record.rollbackName} is missing during rollback`);
      continue;
    }
    let currentName = String(oldInfo.Name || '').replace(/^\//, '');
    if (currentName === record.rollbackName) {
      const existingCanonical = inspect(docker, record.name);
      if (existingCanonical && existingCanonical.Id !== oldInfo.Id) {
        // Candidate removal failed or unknown container occupies the name.
        ambiguous.push(`route ${route}: canonical name ${record.name} is occupied during rollback`);
        continue;
      }
      try {
        docker.renameContainer(oldInfo.Id || record.rollbackName, record.name);
      } catch (error) {
        ambiguous.push(`route ${route}: failed to rename original container back: ${error.message}`);
        continue;
      }
      oldInfo = inspect(docker, record.containerId || record.name) || oldInfo;
    }
    if (record.retiredFinalized || retiredFinalized[route]) {
      if (!containerRunning(oldInfo)) {
        try { docker.startContainer(record.name); } catch (error) { ambiguous.push(`route ${route}: failed to restart original container: ${error.message}`); continue; }
      }
      const claim = await memberClient.claim(record.name, operationId);
      if (!claim || !claim.ok) {
        ambiguous.push(`route ${route}: failed to reclaim retired identity during rollback (${claim?.body?.error || 'unknown'})`);
        continue;
      }
    } else if (record.wasRunning) {
      if (!containerRunning(oldInfo)) {
        try { docker.startContainer(record.name); } catch (error) { ambiguous.push(`route ${route}: failed to restart original container: ${error.message}`); continue; }
      }
    }
    restoredRoutes.push(route);
  }

  // 7. Remove stale route networks/sockets for staged new routes, failed restores,
  // and replacements that introduced isolated Docker access for the first time.
  for (const [route, candidate] of Object.entries(newCandidates)) {
    const action = (plan.actions || []).find((entry) => entry.route === route) || null;
    const previousDockerEnabled =
      action?.previousApplied?.runtimeSummary?.dockerAccess === 'isolated' ||
      Boolean(action?.previousApplied?.companion);
    const member = routeMemberFromInput(plan, route);
    const introducedDockerAccess =
      candidate.kind === 'replace' && Boolean(member?.dockerEnabled) && !previousDockerEnabled;
    if (candidate.kind === 'create' || candidate.kind === 'restore' || introducedDockerAccess) {
      if (member) {
        try { cleanupRouteNetwork(docker, member, installationId, log); } catch (error) { ambiguous.push(error.message); }
        try { cleanupRouteSocketDir(repoRoot, route, log); } catch (error) { ambiguous.push(error.message); }
      }
    }
  }

  // 8. Restore previous generated outputs and gateway config.
  try {
    restorePreviousOutputs(repoRoot, pending);
    for (const relative of pending.rollback?.createdWorkflowFiles || []) {
      if (/^workflows\/generation-[0-9]+\.yaml$/.test(relative)) {
        const target = path.join(repoRoot, ...relative.split('/'));
        if (fs.existsSync(target)) fs.rmSync(target, { force: true });
      }
    }
  } catch (error) {
    ambiguous.push(`failed to restore generated outputs: ${error.message}`);
  }
  if (pending.rollback?.gatewayModified && !pending.rollback?.serviceSwaps?.gateway) {
    try {
      await restorePreviousGateway({ repoRoot, docker, plan, pending, options, log });
    } catch (error) {
      ambiguous.push(`failed to restore gateway: ${error.message}`);
    }
  }
  if (Object.keys(pending.rollback?.serviceSwaps || {}).length > 0) {
    const serviceAmbiguous = await restoreServiceSwapsBeforeCommit({
      repoRoot,
      docker,
      pending,
      installationId,
      log,
      sleep,
    });
    ambiguous.push(...serviceAmbiguous);
    if (serviceAmbiguous.length === 0) {
      const gatewaySwap = pending.rollback.serviceSwaps.gateway;
      if (gatewaySwap?.previous?.existed && gatewaySwap?.previous?.wasRunning) {
        const previousPlan = plan.previousAppliedState || plan.applied;
        const previousMembers = Object.keys(previousPlan?.routes || {}).map((route) => ({ route }));
        try {
          await verifyPublishedServices({
            plan: { ...plan, plannedRoutes: previousMembers },
            repoRoot,
            docker,
            memberClient: plan.memberClient,
            options,
            expectedUiGeneration: null,
            membersForProbe: previousMembers,
            retiredRoutes: [],
            expectedRoutes: previousMembers.map((member) => member.route),
            skipUi: true,
          });
        } catch (error) {
          ambiguous.push(`failed to revalidate restarted original gateway: ${error.message}`);
        }
      }
    }
  }

  // Resume only after generated files/gateway are restored and revalidated.
  if (ambiguous.length === 0) {
    const drainedRoutes = new Set(pending.rollback?.drainedRoutes || []);
    const legacyRoutes = new Set(pending.rollback?.legacyRoutes || []);
    for (const route of [...drainedRoutes, ...restoredRoutes, ...Object.keys(retiredFinalized)]) {
      if (legacyRoutes.has(route)) continue;
      const canonical = `factory-${route}`;
      const info = inspect(docker, canonical);
      if (!info) {
        if (restoredRoutes.includes(route) || drainedRoutes.has(route)) {
          ambiguous.push(`route ${route}: cannot resume because original container is missing`);
        }
        continue;
      }
      let resumeInfo = info;
      if (!containerRunning(resumeInfo)) {
        try {
          resumeInfo = await ensureRecoveryContainerRunning(
            docker,
            resumeInfo.Id || canonical,
            {
              installationId,
              role: 'member',
              route,
              name: canonical,
              allowMissingInstallation: Boolean(renamed[route]?.legacy) || legacyRoutes.has(route),
            },
            { sleep, timeoutMs: timeouts.healthMs },
          );
        } catch (error) {
          ambiguous.push(`route ${route}: ${error.message}`);
          continue;
        }
      }
      try {
        await waitForRecoveryControl(memberClient, resumeInfo.Id || canonical, { sleep, timeoutMs: timeouts.controlMs });
      } catch (error) {
        ambiguous.push(`route ${route}: ${error.message}`);
        continue;
      }
      const status = await memberClient.controlStatus(canonical);
      if (status && status.ok && isPlainObject(status.body) && status.body.state === 'retired') {
        const claim = await memberClient.claim(canonical, operationId);
        if (!claim || !claim.ok) {
          ambiguous.push(`route ${route}: failed to claim retired identity during rollback`);
          continue;
        }
      }
      const resumed = await memberClient.resume(canonical, operationId);
      if (!resumed || !resumed.ok) {
        const current = await memberClient.controlStatus(canonical);
        if (!(current && current.ok && current.body?.state === 'ready')) {
          ambiguous.push(`route ${route}: failed to resume member after rollback (${resumed?.body?.error || 'unknown'})`);
        }
      }
    }
  }

  if (ambiguous.length > 0) {
    pending = updatePendingState(repoRoot, pending, {
      phase: 'rollback-incomplete',
      rollback: { ...(pending.rollback || {}), ambiguities: ambiguous },
    });
    throw new TeamCommandError(
      `Rollback incomplete:\n- ${ambiguous.join('\n- ')}\nRun .factory/team.sh recover after resolving these issues`,
      3,
      { recoveryIncomplete: true },
    );
  }
  return { pending, restoredRoutes };
}

async function cleanupCommittedResources({
  repoRoot,
  docker,
  plan,
  pending,
  operationId,
  installationId,
  memberClient,
  log,
}) {
  const errors = [];
  // Resume held routes committed in this generation.
  const resumeRoutes = new Set([
    ...(pending.candidateRoutes || []),
    ...(pending.rollback?.candidates ? Object.keys(pending.rollback.candidates) : []),
  ]);
  for (const route of [...resumeRoutes].sort()) {
    const canonical = `factory-${route}`;
    const memberInput = routeMemberFromInput(plan, route);
    if (!memberInput) continue;
    if (memberInput.dockerEnabled) {
      const companionName = memberInput.dockerCompanionName;
      try {
        await ensureRecoveryContainerRunning(
          docker,
          companionName,
          { installationId, role: 'docker', route, name: companionName, allowMissingInstallation: false },
          { sleep: defaultSleep, timeoutMs: 10000 },
        );
      } catch (error) {
        errors.push(`route ${route}: failed to start committed Docker companion: ${error.message}`);
        continue;
      }
    }
    const info = inspect(docker, canonical);
    if (!info) continue;
    try {
      await ensureRecoveryContainerRunning(
        docker,
        info.Id || canonical,
        { installationId, role: 'member', route, name: canonical, allowMissingInstallation: false },
        { sleep: defaultSleep, timeoutMs: 10000 },
      );
      await waitForRecoveryControl(memberClient, canonical, { sleep: defaultSleep, timeoutMs: 10000 });
    } catch (error) {
      errors.push(`route ${route}: ${error.message}`);
      continue;
    }
    const resume = await memberClient.resume(canonical, operationId);
    if (!resume || !resume.ok) {
      const status = await memberClient.controlStatus(canonical);
      if (!(status && status.ok && status.body?.state === 'ready')) {
        errors.push(`route ${route}: failed to resume committed member (${resume?.body?.error || 'unknown'})`);
      }
    }
  }

  // Remove old rollback container(s) by verified ID.
  for (const [route, record] of Object.entries(pending.rollback?.renamed || {})) {
    const info = inspect(docker, record.containerId || record.rollbackName);
    if (!info) continue;
    const ownership = {
      installationId,
      role: 'member',
      route,
      name: record.rollbackName,
      allowMissingInstallation: record.legacy === true,
    };
    if (!containerOwnedBy(info, ownership)) {
      // Container may already have been renamed back unexpectedly; do not remove.
      errors.push(`route ${route}: rollback container ownership mismatch during cleanup`);
      continue;
    }
    try {
      stopAndRemoveContainer(docker, record.rollbackName, record.containerId, ownership, log, `old member container ${record.rollbackName}`);
    } catch (error) {
      errors.push(error.message);
    }
  }
  for (const [route, record] of Object.entries(pending.rollback?.renamedCompanions || {})) {
    const info = inspect(docker, record.containerId || record.rollbackName);
    if (!info) continue;
    const ownership = {
      installationId,
      role: 'docker',
      route,
      name: record.rollbackName,
      allowMissingInstallation: record.legacy === true,
    };
    if (!containerOwnedBy(info, ownership)) {
      errors.push(`route ${route}: old Docker companion ownership mismatch during cleanup`);
      continue;
    }
    try {
      stopAndRemoveContainer(docker, record.rollbackName, record.containerId, ownership, log, `old Docker companion ${record.rollbackName}`);
    } catch (error) {
      errors.push(error.message);
    }
  }

  // Clean up retired/disabled route companions, networks and socket dirs.
  for (const route of pending.retirementRoutes || []) {
    const member = routeMemberFromInput(plan, route);
    const companionName = member?.dockerCompanionName || dockerCompanionNameForRoute(route);
    const companion = inspect(docker, companionName);
    if (companion) {
      const ownership = { installationId, role: 'docker', route, name: companionName };
      if (containerOwnedBy(companion, ownership)) {
        try {
          stopAndRemoveContainer(docker, companionName, companion.Id, ownership, log, `retired Docker companion ${companionName}`);
        } catch (error) {
          errors.push(error.message);
        }
      }
    }
    try { cleanupRouteNetwork(docker, member || route, installationId, log); } catch (error) { errors.push(error.message); }
    try { cleanupRouteSocketDir(repoRoot, route, log); } catch (error) { errors.push(error.message); }
  }
  for (const route of pending.disabledCompanionRoutes || []) {
    const member = routeMemberFromInput(plan, route);
    const companionName = member?.dockerCompanionName || dockerCompanionNameForRoute(route);
    const companion = inspect(docker, companionName);
    if (companion) {
      const ownership = { installationId, role: 'docker', route, name: companionName };
      if (containerOwnedBy(companion, ownership)) {
        try {
          stopAndRemoveContainer(docker, companionName, companion.Id, ownership, log, `disabled Docker companion ${companionName}`);
        } catch (error) { errors.push(error.message); }
      }
    }
    try { cleanupRouteNetwork(docker, member || route, installationId, log); } catch (error) { errors.push(error.message); }
    try { cleanupRouteSocketDir(repoRoot, route, log); } catch (error) { errors.push(error.message); }
  }

  const serviceErrors = cleanupServiceRollbacksAfterCommit({
    repoRoot,
    docker,
    pending,
    installationId,
    log,
  });
  errors.push(...serviceErrors);

  // Remove staged markers only after commit so retries remain possible on failure.
  for (const route of pending.createdRoutes || []) {
    clearStagedMarker(repoRoot, route);
  }

  // Clean transient staging dirs.
  const paths = gatewayPaths(repoRoot);
  fs.rmSync(path.join(paths.stagedRoot, operationId), { recursive: true, force: true });
  fs.rmSync(path.join(repoRoot, 'runtime', 'operations', operationId), { recursive: true, force: true });
  try {
    fs.rmSync(path.join(repoRoot, 'nginx', 'staged', operationId), { recursive: true, force: true });
  } catch {
    // Ignore staging cleanup races.
  }

  if (errors.length > 0) {
    pending = updatePendingState(repoRoot, pending, {
      phase: 'postcommit-incomplete',
      rollback: { ...(pending.rollback || {}), cleanupErrors: errors },
    });
    throw new TeamCommandError(
      `Apply committed generation ${plan.generation.next}, but cleanup/resume is incomplete:\n- ${errors.join('\n- ')}\nRun .factory/team.sh recover`,
      3,
      { recoveryIncomplete: true },
    );
  }
  return true;
}

export async function applyTeam({
  repoRoot,
  docker,
  memberClient,
  options = {},
  timeouts: timeoutsOption = null,
  now = Date.now,
  sleep = defaultSleep,
  hooks = null,
  logger = null,
} = {}) {
  hooks = hooks || options.hooks || null;
  const lines = [];
  const log = (message) => {
    const safe = redact(message);
    lines.push(safe);
    if (typeof logger === 'function') logger(safe);
  };
  const timeouts = resolveApplyTimeouts({ ...(timeoutsOption || {}), ...(options.timeouts || {}) });
  if (!memberClient) {
    memberClient = new MemberClient({ docker });
  }
  const emergencyMarker = path.join(runtimeDir(repoRoot), 'emergency-stop.json');
  if (fs.existsSync(emergencyMarker) && !options.fromInstaller) {
    return {
      ok: false,
      exitCode: 2,
      plan: null,
      lines: [...lines, 'ERROR: Factory was emergency-stopped; run .factory/install.sh for an explicit restart before applying.'],
      recovered: true,
    };
  }
  let lock = null;
  const externallyLocked = options.lockAlreadyHeld === true;
  const operationId = options.operationId || newOperationId();
  try {
    if (!externallyLocked) {
      lock = acquireLock(repoRoot, {
        owner: 'team.sh apply',
        operationId,
        command: 'apply',
      });
    }
    const existingPending = loadPendingState(repoRoot);
    let adoptedPending = null;
    if (options.adoptedOperationId && options.adoptedOperationId === operationId) {
      if (!existingPending || existingPending.operationId !== operationId) {
        throw new TeamCommandError(
          `Adopted operation ${operationId} journal is missing or does not match`,
          2,
          { recoveryRequired: true },
        );
      }
      adoptedPending = existingPending;
    } else if (existingPending) {
      throw new TeamCommandError(
        `An interrupted operation (${existingPending.operationId}, phase ${existingPending.phase}) is pending; run .factory/team.sh recover`,
        2,
        { recoveryRequired: true },
      );
    }
    let plan = await planTeam({
      repoRoot,
      docker,
      memberClient,
      options: { ...options, lockHeld: true },
      ...(options.appliedOverride ? { applied: options.appliedOverride } : {}),
      ...(options.installationIdOverride ? { installationId: options.installationIdOverride } : {}),
      ...(options.flowDefinitionOverride ? { flowDefinition: options.flowDefinitionOverride } : {}),
      ...(options.inputsOverride ? { inputs: options.inputsOverride } : {}),
    });
    plan.memberClient = memberClient;
    plan.memberApiToken = plan.inputs?.memberApiToken || '';
    log(`Drain timeout: ${plan.options.drainTimeout}s`);
    if (!plan.ok) {
      if (adoptedPending) {
        try {
          await rollbackBeforeCommit({
            repoRoot,
            docker,
            memberClient,
            plan,
            pending: adoptedPending,
            operationId,
            installationId: plan.installationId,
            options,
            timeouts,
            sleep,
            now,
            log,
            hooks,
          });
          clearPendingState(repoRoot, operationId);
          removeOperationDir(repoRoot, operationId);
        } catch (error) {
          return {
            ok: false,
            exitCode: 3,
            plan,
            lines: [...lines, ...planWarnings(plan), `ERROR: adopted rollback failed: ${redact(error.message)}`],
            recovered: false,
            error,
          };
        }
      }
      return {
        ok: false,
        exitCode: 2,
        plan,
        lines: [...lines, ...planWarnings(plan)],
        recovered: true,
      };
    }
    if (plan.noChanges) {
      if (adoptedPending) {
        const cleanupErrors = cleanupServiceRollbacksAfterCommit({
          repoRoot,
          docker,
          pending: adoptedPending,
          installationId: plan.installationId,
          log,
        });
        if (cleanupErrors.length > 0) {
          updatePendingState(repoRoot, adoptedPending, {
            phase: 'postcommit-incomplete',
            rollback: { ...(adoptedPending.rollback || {}), cleanupErrors },
          });
          return {
            ok: false,
            exitCode: 3,
            plan,
            lines: [...lines, `ERROR: no-op service cleanup incomplete: ${cleanupErrors.join('; ')}`],
            recovered: false,
          };
        }
        clearPendingState(repoRoot, operationId);
        removeOperationDir(repoRoot, operationId);
      }
      log('No changes.');
      return { ok: true, exitCode: 0, plan, noChanges: true, lines, recovered: true };
    }

    const planText = formatPlan({ ...plan, ok: true, noChanges: false });
    for (const line of planText.split('\n')) {
      if (line.trim().length > 0) log(line);
    }
    log(`Applying generation ${plan.generation.current} -> ${plan.generation.next} with operation ${operationId}`);
    await resolvePendingBuilds(docker, plan, plan.flowDefinition, plan.inputs, options, log);
    const postBuildFingerprint = computeInputFingerprint(repoRoot, plan.inputs, plan.flowDefinition, plan.options);
    if (postBuildFingerprint !== plan.inputFingerprint) {
      throw new TeamCommandError('Inputs changed during image preflight; replan before applying', 1, { replan: true });
    }

    const previousOutputs = backupPreviousOutputs(repoRoot, { operationId });
    const journalExpected = {
      generation: plan.generation.current,
      nextGeneration: plan.generation.next,
      installationId: plan.installationId,
      containerIds: Object.fromEntries(plan.actions.filter((action) => action.containerId).map((action) => [action.route, action.containerId])),
      routes: plan.actions.map((action) => ({ route: action.route, action: action.action, expectedRuntimeHash: action.desiredRuntimeHash || null })),
    };
    const journalMemberFields = {
      affectedRoutes: plan.actions.filter((action) => action.action !== 'keep').map((action) => action.route),
      candidateRoutes: plan.actions
        .filter((action) => ['create', 'restore', 'replace', 'replace-engine', 'update-role'].includes(action.action) || action.combined)
        .map((action) => action.route),
      retirementRoutes: plan.retirementRoutes,
      disabledCompanionRoutes: plan.actions
        .filter((action) => action.action === 'replace' && action.member && !action.member.dockerEnabled && action.previousApplied?.runtimeSummary?.dockerAccess === 'isolated')
        .map((action) => action.route),
      createdRoutes: plan.creationRoutes,
    };
    let pending;
    if (adoptedPending) {
      pending = updatePendingState(repoRoot, adoptedPending, {
        phase: 'preflight',
        expected: { ...(adoptedPending.expected || {}), ...journalExpected },
        ...journalMemberFields,
        rollback: {
          ...(adoptedPending.rollback || {}),
          previousOutputs,
          renamed: {},
          renamedCompanions: {},
          candidates: {},
          newCompanions: {},
          roleWrites: {},
          drainedRoutes: [],
          retiredLifecycle: {},
          gatewayModified: adoptedPending.rollback?.gatewayModified === true,
          legacyRoutes: plan.actions.filter((action) => action.legacyNeedsQuiescence).map((action) => action.route),
        },
      });
    } else {
      pending = createOperationJournal(repoRoot, operationId, {
        phase: 'preflight',
        expected: journalExpected,
        ...journalMemberFields,
        rollback: {
          previousOutputs,
          renamed: {},
          renamedCompanions: {},
          candidates: {},
          newCompanions: {},
          roleWrites: {},
          drainedRoutes: [],
          retiredLifecycle: {},
          gatewayModified: false,
          legacyRoutes: plan.actions.filter((action) => action.legacyNeedsQuiescence).map((action) => action.route),
        },
      });
      pending = updatePendingState(repoRoot, { ...pending, operationId }, { phase: 'preflight' });
    }
    // Once the rollback journal/backups are durable, stop advertising the old
    // committed generation before any published route/workflow change begins.
    invalidateLiveGenerationInfo(repoRoot);
    await runHook(hooks, 'afterJournal', 'preflight', { pending, plan });

    const failAndRollback = async (error) => {
      const classified = classifyHookError(error);
      if (classified.crash) {
        throw new TeamCommandError(
          `Simulated interruption after journal update; run .factory/team.sh recover`,
          3,
          { recoveryIncomplete: true, crash: true },
        );
      }
      if (error instanceof TeamCommandError && error.recoveryIncomplete) throw error;
      const shouldStructured =
        error instanceof TeamCommandError || error instanceof InstallError || error?.replan;
      log(`Apply failed: ${error && error.message ? error.message : String(error)}`);
      // Drain timeout already resumed routes in drainAffectedRoutes; still undo staged additions.
      if (error?.drainTimeout || error?.replan) {
        try {
          pending = updatePendingState(repoRoot, pending, { rollback: { ...(pending.rollback || {}), drainRoutesToResume: Object.keys(pending.rollback?.renamed || {}) } });
        } catch {
          // Ignore journal update failure; rollback inspects actual state.
        }
      }
      try {
        const rollbackResult = await rollbackBeforeCommit({
          repoRoot,
          docker,
          memberClient,
          plan,
          pending,
          operationId,
          installationId: plan.installationId,
          options,
          timeouts,
          sleep,
          now,
          log,
          hooks,
        });
        pending = rollbackResult.pending;
      } catch (rollbackError) {
        if (rollbackError instanceof TeamCommandError && rollbackError.exitCode === 3) throw rollbackError;
        throw new TeamCommandError(
          `Apply failed and rollback is incomplete: ${rollbackError.message}. Run .factory/team.sh recover`,
          3,
          { recoveryIncomplete: true },
        );
      }
      try {
        restoreLiveGenerationInfo(repoRoot, plan.applied);
      } catch (metadataError) {
        throw new TeamCommandError(
          `Apply failed and rollback restored files, but live generation metadata restoration failed: ${metadataError.message}. Run .factory/team.sh recover`,
          3,
          { recoveryIncomplete: true },
        );
      }
      try {
        clearPendingState(repoRoot, operationId);
        removeOperationDir(repoRoot, operationId);
      } catch {
        // Preserve evidence if cleanup fails; recovery handles it.
      }
      return {
        ok: false,
        exitCode: 1,
        plan,
        lines: [...lines, `ERROR: ${redact(error && error.message ? error.message : String(error))}`],
        recovered: true,
        error: shouldStructured ? error : new InstallError(String(error)),
      };
    };

    try {
      // Stage additions (create/restore) and their engines before draining.
      const stageActions = plan.actions.filter(
        (action) => action.action === 'create' || action.action === 'restore',
      );
      if (stageActions.length > 0) {
        pending = updatePendingState(repoRoot, pending, { phase: 'stage' });
        await runHook(hooks, 'afterJournal', 'stage', { pending, plan });
      }
      for (const action of stageActions) {
        const member = action.member;
        ensureMemberDirs(repoRoot, member);
        if (action.action === 'create' && !action.repairExisting) writeStagedMarker(repoRoot, member.route);
        if (member.dockerEnabled) {
          const existingCompanion = inspect(docker, member.dockerCompanionName);
          if (
            existingCompanion &&
            containerOwnedBy(existingCompanion, {
              installationId: plan.installationId,
              role: 'docker',
              route: member.route,
              name: member.dockerCompanionName,
              allowMissingInstallation: appliedRouteIsLegacy(plan, member.route),
            })
          ) {
            await waitForCompanionHealth(docker, member.dockerCompanionName, timeouts, sleep, now);
          } else {
            pending = updatePendingState(repoRoot, pending, {
              rollback: {
                ...(pending.rollback || {}),
                newCompanions: {
                  ...(pending.rollback?.newCompanions || {}),
                  [member.route]: { name: member.dockerCompanionName, route: member.route, kind: action.action },
                },
              },
            });
            const companion = createCompanionContainer({
              repoRoot,
              docker,
              member,
              plan,
              operationId,
              installationId: plan.installationId,
              log,
            });
            pending = updatePendingState(repoRoot, pending, {
              rollback: {
                ...(pending.rollback || {}),
                newCompanions: {
                  ...(pending.rollback?.newCompanions || {}),
                  [member.route]: companion,
                },
              },
            });
            await waitForCompanionHealth(docker, member.dockerCompanionName, timeouts, sleep, now);
          }
        }
        pending = updatePendingState(repoRoot, pending, {
          rollback: {
            ...(pending.rollback || {}),
            candidates: {
              ...(pending.rollback?.candidates || {}),
              [member.route]: { name: member.name, route: member.route, kind: action.action },
            },
          },
        });
        const created = createMemberContainer({
          docker,
          member,
          plan,
          installationId: plan.installationId,
          operationId,
          log,
        });
        pending = updatePendingState(repoRoot, pending, {
          rollback: {
            ...(pending.rollback || {}),
            candidates: {
              ...(pending.rollback?.candidates || {}),
              [member.route]: { name: member.name, route: member.route, kind: action.action, ...created },
            },
          },
        });
        await waitForMemberHealth(docker, member, member.name, timeouts, sleep, now);
        await waitForControl(memberClient, member.name, timeouts, sleep, now, (body) => body.state === 'held', 'held member control');
        await runHook(hooks, 'afterAction', `stage-${member.route}`, { pending, plan, action });
      }

      // Legacy members cannot enforce admission: quiesce at gateway and wait for idle before draining/replacing.
      let legacyQuiesced = new Set(pending.rollback?.legacyRoutes || []);
      if (legacyQuiesced.size > 0) {
        const quiesced = await quiesceLegacyRoutes({
          plan,
          docker,
          memberClient,
          operationId,
          pending,
          repoRoot,
          timeouts,
          sleep,
          now,
          log,
          hooks,
        });
        pending = quiesced.pending;
        legacyQuiesced = quiesced.legacyRoutes;
      }

      // Drain affected active routes after staging succeeds.
      let affected = plan.actions.filter(
        (action) => ['replace', 'replace-engine', 'update-role', 'retire'].includes(action.action),
      );
      if (affected.length > 0) {
        if (plan.actions.some((action) => action.action === 'replace' || action.action === 'update-role')) {
          // Recheck container identities and inputs right before drain.
          const fingerprint = computeInputFingerprint(repoRoot, plan.inputs, plan.flowDefinition, plan.options);
          if (fingerprint !== plan.inputFingerprint) {
            throw new TeamCommandError('Inputs changed before drain; replan before applying', 1, { replan: true });
          }
        }
        // Save previous roles before draining any role-changing routes.
        for (const action of affected) {
          if (action.roleDecision?.writeFile) {
            const backup = await backupPreviousRole(repoRoot, pending, memberClient, action.route, `factory-${action.route}`);
            pending = backup.pending;
          }
        }
        const drainResult = await drainAffectedRoutes({
          plan,
          docker,
          memberClient,
          operationId,
          pending,
          repoRoot,
          options,
          timeouts,
          sleep,
          now,
          log,
          hooks,
          legacyRoutes: legacyQuiesced,
        });
        pending = drainResult.pending;
        pending = updatePendingState(repoRoot, pending, {
          rollback: {
            ...(pending.rollback || {}),
            drainedRoutes: affected.map((action) => action.route),
          },
        });
      }

      // Cutover replacements and retirements.
      const cutoverActions = plan.actions.filter(
        (action) => ['replace', 'replace-engine', 'retire'].includes(action.action),
      );
      const replacementActions = cutoverActions.filter((action) => action.action === 'replace');
      const engineActions = cutoverActions.filter((action) => action.action === 'replace-engine');
      const retirementActions = cutoverActions.filter((action) => action.action === 'retire');
      if (cutoverActions.length > 0) {
        pending = updatePendingState(repoRoot, pending, { phase: 'cutover' });
        await runHook(hooks, 'afterJournal', 'cutover', { pending, plan });

        // Maintenance/withdrawal gateway config before stopping old containers.
        let maintenanceMembers = [];
        if (replacementActions.length > 0 || engineActions.length > 0 || retirementActions.length > 0) {
          const stagedRoutes = new Set([
            ...plan.actions.filter((action) => action.action === 'create' || action.action === 'restore').map((action) => action.route),
            ...replacementActions.map((action) => action.route),
            ...engineActions.map((action) => action.route),
            ...retirementActions.map((action) => action.route),
          ]);
          const maintenanceRoutes = [
            ...replacementActions.map((action) => action.route),
            ...engineActions.map((action) => action.route),
          ];
          const activeMembers = plan.plannedRoutes.filter((member) => {
            if (stagedRoutes.has(member.route)) return false;
            return true;
          });
          // Include replaced/maintenance routes as maintenance entries.
          const maintenanceMembersForConfig = [
            ...activeMembers,
            ...replacementActions.map((action) => ({ route: action.route })),
            ...engineActions.map((action) => ({ route: action.route })),
          ];
          const maintenanceConfig = generateNginxConfig(maintenanceMembersForConfig, {
            generation: plan.generation.next,
            maintenanceRoutes,
          });
          pending = updatePendingState(repoRoot, pending, {
            rollback: { ...(pending.rollback || {}), gatewayModified: true },
          });
          await stageAndActivateGateway({
            repoRoot,
            docker,
            content: maintenanceConfig,
            operationId,
            log,
          });
          await runHook(hooks, 'afterAction', 'gateway-maintenance', { pending, plan });
          await verifyPublishedServices({
            plan,
            repoRoot,
            docker,
            memberClient,
            options,
            expectedUiGeneration: null,
            membersForProbe: maintenanceMembersForConfig,
            maintenanceRoutes,
            retiredRoutes: retirementActions.map((action) => action.route),
            expectedRoutes: plan.plannedRoutes.map((member) => member.route),
            skipUi: true,
          });
        }

        for (const action of [...retirementActions, ...replacementActions, ...engineActions]) {
          const route = action.route;
          const member = action.member;
          const oldName = `factory-${route}`;
          const oldInfo = inspect(docker, oldName);
          const expectedOldId = action.previousApplied?.containerId || action.containerId;
          if (!oldInfo || (expectedOldId && oldInfo.Id !== expectedOldId)) {
            throw new InstallError(`Route ${route}: original container identity changed before cutover`);
          }
          if (!containerOwnedBy(oldInfo, { installationId: plan.installationId, role: 'member', route, name: oldName, allowMissingInstallation: action.legacyNeedsQuiescence === true })) {
            throw new InstallError(`Route ${route}: original container ownership validation failed before cutover`);
          }
          const rollbackName = `factory-${route}--rollback-${operationId}`;
          if (action.action !== 'replace-engine' && inspect(docker, rollbackName)) {
            throw new InstallError(`Route ${route}: rollback container name ${rollbackName} already exists`);
          }

          // Read retirement role digest before retiring/finalization.
          let retireDigest = action.previousApplied?.liveRoleDigest || null;
          if (action.action === 'retire') {
            const doc = await memberClient.getDocumentControl(oldName, 'agents-md');
            if (doc && doc.ok && isPlainObject(doc.body)) {
              const digest = doc.body.role_digest || canonicalRoleDigest(doc.body.content);
              if (digest && digest.ok) retireDigest = digest.digest;
              else if (typeof digest === 'string') retireDigest = digest;
            }
          }

          if (action.action === 'replace-engine') {
            // Official member container is stopped only while its companion is swapped,
            // then restarted under the same name/data directory and held state.
            pending = updatePendingState(repoRoot, pending, {
              rollback: {
                ...(pending.rollback || {}),
                stoppedForEngine: {
                  ...(pending.rollback?.stoppedForEngine || {}),
                  [route]: {
                    name: oldName,
                    containerId: oldInfo.Id,
                    wasRunning: containerRunning(oldInfo),
                    legacy: action.legacyNeedsQuiescence === true,
                  },
                },
              },
            });
            if (containerRunning(oldInfo)) {
              docker.stopContainer(oldInfo.Id || oldName, timeouts.stopTimeoutSeconds);
            }
            const stopped = inspect(docker, oldInfo.Id || oldName);
            if (!stopped || containerRunning(stopped)) {
              throw new InstallError(`Route ${route}: member did not stop before Docker engine replacement`);
            }
            pending = await cutoverCompanionReplace({
              pending,
              repoRoot,
              docker,
              member,
              plan,
              route,
              operationId,
              installationId: plan.installationId,
              timeouts,
              sleep,
              now,
              log,
              oldDockerEnabled: true,
              companionNeedsReplace: true,
              allowLegacy: action.legacyNeedsQuiescence === true,
            });
            docker.startContainer(oldInfo.Id || oldName);
            const restarted = inspect(docker, oldName);
            if (!restarted || restarted.Id !== oldInfo.Id || !containerRunning(restarted)) {
              throw new InstallError(`Route ${route}: member did not restart after Docker engine replacement`);
            }
            await waitForMemberHealth(docker, member, oldName, timeouts, sleep, now);
            await waitForControl(memberClient, oldName, timeouts, sleep, now, (body) => body.state === 'held', 'engine-updated member control');
            log(`Member ${route}: replaced Docker companion and restarted worker under the same container`);
            await runHook(hooks, 'afterAction', `replace-engine-${route}`, { pending, plan, action });
            continue;
          }

          pending = updatePendingState(repoRoot, pending, {
            rollback: {
              ...(pending.rollback || {}),
              renamed: {
                ...(pending.rollback?.renamed || {}),
                [route]: {
                  name: oldName,
                  rollbackName,
                  containerId: oldInfo.Id,
                  wasRunning: containerRunning(oldInfo),
                  action: action.action,
                  retireDigest,
                  legacy: action.legacyNeedsQuiescence === true,
                },
              },
            },
          });

          if (action.action === 'retire') {
            const retire = await memberClient.retire(oldName, operationId);
            if (!retire || !retire.ok) {
              throw new InstallError(`Route ${route}: unable to finalize retired lifecycle state (${retire?.body?.error || 'unknown'})`);
            }
            pending = updatePendingState(repoRoot, pending, {
              rollback: {
                ...(pending.rollback || {}),
                retiredLifecycle: { ...(pending.rollback?.retiredLifecycle || {}), [route]: true },
              },
            });
          }

          // Stop old member gracefully, verify stopped, then rename to rollback name.
          docker.stopContainer(oldInfo.Id || oldName, timeouts.stopTimeoutSeconds);
          const stopped = inspect(docker, oldInfo.Id || oldName);
          if (!stopped || containerRunning(stopped)) {
            throw new InstallError(`Route ${route}: old container did not stop before cutover`);
          }
          docker.renameContainer(oldInfo.Id || oldName, rollbackName);
          const renamedInfo = inspect(docker, rollbackName);
          if (!renamedInfo || renamedInfo.Id !== oldInfo.Id) {
            throw new InstallError(`Route ${route}: old container rename to ${rollbackName} could not be verified`);
          }
          if (inspect(docker, oldName)) {
            throw new InstallError(`Route ${route}: canonical name ${oldName} still exists after rename`);
          }
          log(`Member ${route}: stopped and renamed old container to ${rollbackName}`);
          await runHook(hooks, 'afterAction', `rename-old-${route}`, { pending, plan, action });

          if (action.action === 'replace') {
            const oldDockerEnabled = action.previousApplied?.runtimeSummary?.dockerAccess === 'isolated';
            const desiredDockerEnabled = member.dockerEnabled;
            const oldCompanionSpec = action.previousApplied?.companion?.specHash || null;
            const desiredCompanionSpec = desiredDockerEnabled ? companionSpecFor(member, plan) : null;
            const companionNeedsReplace =
              oldDockerEnabled !== desiredDockerEnabled ||
              (desiredDockerEnabled &&
                (oldCompanionSpec !== desiredCompanionSpec.specHash ||
                  easyReadCompanionImage(action.previousApplied) !== plan.companionImage.imageId));
            pending = await cutoverCompanionReplace({
              pending,
              repoRoot,
              docker,
              member,
              plan,
              route,
              operationId,
              installationId: plan.installationId,
              timeouts,
              sleep,
              now,
              log,
              oldDockerEnabled,
              companionNeedsReplace,
              allowLegacy: action.legacyNeedsQuiescence === true,
            });

            // Start new member under canonical name, held.
            pending = updatePendingState(repoRoot, pending, {
              rollback: {
                ...(pending.rollback || {}),
                candidates: {
                  ...(pending.rollback?.candidates || {}),
                  [route]: { name: member.name, route, kind: 'replace' },
                },
              },
            });
            const created = createMemberContainer({
              docker,
              member,
              plan,
              installationId: plan.installationId,
              operationId,
              log,
            });
            pending = updatePendingState(repoRoot, pending, {
              rollback: {
                ...(pending.rollback || {}),
                candidates: {
                  ...(pending.rollback?.candidates || {}),
                  [route]: { name: member.name, route, kind: 'replace', ...created },
                },
              },
            });
            await waitForMemberHealth(docker, member, member.name, timeouts, sleep, now);
            await waitForControl(memberClient, member.name, timeouts, sleep, now, (body) => body.state === 'held', 'replacement member control');
            await runHook(hooks, 'afterAction', `replace-${route}`, { pending, plan, action });
          } else {
            await runHook(hooks, 'afterAction', `retire-${route}`, { pending, plan, action });
          }
        }
      }

      // Verify candidates and apply role changes once.
      const candidatesForRole = plan.actions.filter(
        (action) =>
          action.member &&
          ['create', 'restore', 'replace', 'replace-engine', 'update-role'].includes(action.action),
      );
      const roleResults = new Map();
      if (candidatesForRole.length > 0) {
        pending = updatePendingState(repoRoot, pending, { phase: 'verify' });
        await runHook(hooks, 'afterJournal', 'verify', { pending, plan });
      }
      for (const action of candidatesForRole) {
        const member = action.member;
        const containerName = member.name;
        await waitForMemberHealth(docker, member, containerName, timeouts, sleep, now);
        const heldState = action.action === 'update-role' ? 'held' : 'held';
        const predicate = (body) => body.state === heldState;
        if (action.action !== 'update-role') {
          await waitForControl(memberClient, containerName, timeouts, sleep, now, predicate, 'held candidate control');
        }
        const roleResult = await applyRoleDecision({
          plan,
          action,
          memberClient,
          containerName,
          repoRoot,
          pending,
          log,
        });
        pending = roleResult.pending;
        roleResults.set(action.route, roleResult);
        await probeAndVerifyCandidate({
          plan,
          action,
          docker,
          memberClient,
          containerName: action.action === 'update-role' ? containerName : containerName,
          expectedLifecycleState: 'held',
          timeouts,
        });
        await runHook(hooks, 'afterAction', `verify-${action.route}`, { pending, plan, action, roleResult });
      }

      // Publish gateway, manager and dashboard outputs.
      pending = updatePendingState(repoRoot, pending, { phase: 'publish' });
      await runHook(hooks, 'afterJournal', 'publish', { pending, plan });

      let uiGeneration = null;
      let uiManifest = null;
      if (plan.gatewayNeedsReload || pending.rollback?.gatewayModified || (cutoverActions.length > 0)) {
        const finalConfig = generateNginxConfig(plan.plannedRoutes, { generation: plan.generation.next });
        pending = updatePendingState(repoRoot, pending, {
          rollback: { ...(pending.rollback || {}), gatewayModified: true },
        });
        await stageAndActivateGateway({
          repoRoot,
          docker,
          content: finalConfig,
          operationId,
          log,
        });
        await runHook(hooks, 'afterAction', 'gateway-final', { pending, plan });
        await verifyPublishedServices({
          plan,
          repoRoot,
          docker,
          memberClient,
          options,
          expectedUiGeneration: null,
          membersForProbe: plan.plannedRoutes,
          retiredRoutes: plan.retirementRoutes,
          expectedRoutes: plan.plannedRoutes.map((member) => member.route),
          skipUi: true,
        });
      }

      // Every committed apply advances the generation. Publish the immutable
      // matching workflow generation and map even when only role text changed.
      {
        const workflowContent = generateManagedWorkflowYaml(repoRoot, plan.flowDefinition);
        const workflowRelativePath = appliedWorkflowRelativePath(plan.generation.next);
        const workflowPath = path.join(repoRoot, ...workflowRelativePath.split('/'));
        const mapContent = generateMembersMapYaml(plan.inputs, {
          generation: plan.generation.next,
          workflowFile: workflowRelativePath,
        });
        // Immutable generation workflow is staged first; never overwrite an existing generation file.
        const workflowExisted = fs.existsSync(workflowPath);
        if (workflowExisted) {
          const existing = fs.readFileSync(workflowPath, 'utf8');
          if (existing !== workflowContent) {
            throw new InstallError(`Immutable workflow generation file already exists with different content: ${workflowRelativePath}`);
          }
        } else {
          fs.mkdirSync(path.dirname(workflowPath), { recursive: true });
          writeFileAtomic(workflowPath, workflowContent, 0o644);
          pending = updatePendingState(repoRoot, pending, {
            rollback: {
              ...(pending.rollback || {}),
              createdWorkflowFiles: [...new Set([...(pending.rollback?.createdWorkflowFiles || []), workflowRelativePath])],
            },
          });
        }
        writeFileAtomic(path.join(repoRoot, 'members-map.yaml'), mapContent, 0o644);
        log(`Manager: published ${workflowRelativePath} and members-map.yaml`);
        await runHook(hooks, 'afterAction', 'manager-final', { pending, plan });
      }

      const currentManifest = readUiSnapshotManifest(repoRoot);
      if (plan.dashboardNeedsRefresh) {
        const snapshot = plan.desiredOutputs?.uiSnapshot || buildUiSnapshot(plan.inputs, plan.flowDefinition);
        const written = writeVersionedUiSnapshot(repoRoot, snapshot, {
          generation: `gen-${plan.generation.next}-${snapshot.snapshotHash.slice(0, 12)}`,
        });
        uiGeneration = written.generation;
        uiManifest = written.manifest;
        log(`Dashboard: published UI snapshot generation ${uiGeneration}`);
        await runHook(hooks, 'afterAction', 'dashboard-final', { pending, plan, uiGeneration });
      } else if (currentManifest?.manifest?.generation) {
        uiGeneration = currentManifest.manifest.generation;
      }

      await verifyPublishedServices({
        plan,
        repoRoot,
        docker,
        memberClient,
        options,
        expectedUiGeneration: uiGeneration,
        membersForProbe: plan.plannedRoutes,
        retiredRoutes: plan.retirementRoutes,
        expectedRoutes: plan.plannedRoutes.map((member) => member.route),
        skipUi: false,
      });

      // Re-verify actual published bytes before recording them as applied state.
      const actualOutputs = verifyCommittedOutputs({ repoRoot, plan, uiGeneration, uiManifest });
      // Commit generation atomically. Write journal intent first.
      const newApplied = await buildNextAppliedState({
        plan,
        pending,
        docker,
        memberClient,
        roleResults,
        uiGeneration,
        uiManifest,
        actualOutputs,
        appliedRevision:
          options.appliedRevision ??
          plan.options?.appliedRevision ??
          plan.applied?.appliedRevision ??
          null,
      });
      pending = updatePendingState(repoRoot, pending, {
        phase: 'commit',
        candidate: {
          generation: plan.generation.next,
          routes: Object.keys(newApplied.routes).sort(),
        },
      });
      await runHook(hooks, 'beforeCommit', 'commit', { pending, plan, newApplied });
      const preCommitOutputs = verifyCommittedOutputs({ repoRoot, plan, uiGeneration, uiManifest });
      for (const key of Object.keys(newApplied.outputs)) {
        if (preCommitOutputs[key] !== newApplied.outputs[key]) {
          throw new InstallError(`Published output ${key} changed before commit`);
        }
      }
      saveAppliedState(repoRoot, newApplied);
      let savedApplied;
      try {
        savedApplied = loadAppliedState(repoRoot, { required: true });
        if (savedApplied.generation !== plan.generation.next) {
          throw new InstallError('Applied state generation verification failed after commit');
        }
        writeLiveGenerationInfo(repoRoot, savedApplied);
      } catch (error) {
        throw new TeamCommandError(
          `Committed generation ${plan.generation.next}, but live generation metadata publication failed: ${error.message}. Run .factory/team.sh recover`,
          3,
          { recoveryIncomplete: true },
        );
      }
      log(`Committed generation ${savedApplied.generation}`);
      log('Manager: refresh any exported bundle with .factory/manager.sh export --base-url https://<gateway> --output <bundle> and compare GET /api/manager/generation before delegating new work');
      pending = updatePendingState(repoRoot, pending, { phase: 'committed' });
      await runHook(hooks, 'afterJournal', 'committed', { pending, plan });

      try {
        await cleanupCommittedResources({
          repoRoot,
          docker,
          plan,
          pending,
          operationId,
          installationId: plan.installationId,
          memberClient,
          log,
        });
      } catch (error) {
        if (error instanceof TeamCommandError && error.exitCode === 3) throw error;
        throw new TeamCommandError(
          `Committed generation ${plan.generation.next}, but post-commit cleanup failed: ${error.message}. Run .factory/team.sh recover`,
          3,
          { recoveryIncomplete: true },
        );
      }
      clearPendingState(repoRoot, operationId);
      removeOperationDir(repoRoot, operationId);
      try {
        fs.rmSync(path.join(repoRoot, 'nginx', 'staged', operationId), { recursive: true, force: true });
      } catch {
        // Ignore staging cleanup.
      }
      const summary = [];
      for (const action of plan.actions) {
        if (action.action !== 'keep') summary.push(`${action.action} ${action.route}`);
      }
      if (summary.length > 0) log(`Applied: ${summary.join(', ')}`);
      return {
        ok: true,
        exitCode: 0,
        plan,
        applied: savedApplied,
        lines,
        recovered: true,
      };
    } catch (error) {
      const classified = classifyHookError(error);
      if (classified.crash) {
        // Simulate a hard crash: leave journal and pending; release lock so recover can run.
        if (lock) {
          lock.release();
          lock = null;
        }
        return {
          ok: false,
          exitCode: 3,
          plan,
          lines: [...lines, 'INTERRUPTED: journal preserved; run .factory/team.sh recover'],
          recovered: false,
          interrupted: true,
        };
      }
      if (error instanceof TeamCommandError && error.recoveryIncomplete) {
        return {
          ok: false,
          exitCode: 3,
          plan,
          lines: [...lines, `ERROR: ${redact(error.message)}`],
          recovered: false,
          error,
        };
      }
      return await failAndRollback(error);
    }
  } catch (error) {
    if (error instanceof TeamCommandError) {
      return {
        ok: false,
        exitCode: error.exitCode,
        plan: null,
        lines: [...lines, `ERROR: ${redact(error.message)}`],
        recovered: true,
        error,
      };
    }
    return {
      ok: false,
      exitCode: error && error.lockActive ? 2 : 1,
      plan: null,
      lines: [...lines, `ERROR: ${redact(error && error.message ? error.message : String(error))}`],
      recovered: true,
      error,
    };
  } finally {
    if (lock) lock.release();
  }
}

function easyReadCompanionImage(appliedRoute) {
  const companion = appliedRoute?.companion;
  if (!companion) return null;
  return companion.imageId || companion.image || null;
}

function planWarnings(plan) {
  const lines = [];
  for (const warning of plan.warnings || []) lines.push(`WARN: ${warning}`);
  for (const blocker of plan.blockers || []) lines.push(`BLOCKED: ${blocker}`);
  return lines;
}

async function buildNextAppliedState({
  plan,
  pending,
  docker,
  memberClient,
  roleResults,
  uiGeneration,
  uiManifest,
  actualOutputs,
  appliedRevision = null,
}) {
  const applied = plan.applied;
  const next = {
    schemaVersion: 1,
    installationId: plan.installationId,
    generation: plan.generation.next,
    committedAt: new Date().toISOString(),
    ...(appliedRevision ? { appliedRevision } : applied.appliedRevision ? { appliedRevision: applied.appliedRevision } : {}),
    shared: {
      ...plan.desiredShared,
      ...(applied.shared?.network ? { network: applied.shared.network } : {}),
      ...(plan.companionImage
        ? { dockerCompanionImage: { tag: plan.companionImage.tag, imageId: plan.companionImage.imageId } }
        : {}),
    },
    profiles: { ...(applied.profiles || {}) },
    recipes: { ...(applied.recipes || {}) },
    routes: {},
    retired: { ...(applied.retired || {}) },
    outputs: {
      workflowHash: actualOutputs.workflowHash,
      workflowFile: actualOutputs.workflowFile,
      membersMapHash: actualOutputs.membersMapHash,
      nginxConfigHash: actualOutputs.nginxConfigHash,
      uiSnapshotHash: actualOutputs.uiSnapshotHash,
      uiGeneration: actualOutputs.uiGeneration,
      uiManifestRevision: actualOutputs.uiManifestRevision,
    },
  };

  // Update pinned image state for newly built/resolved images.
  for (const [key, image] of plan.images.entries()) {
    if (!image.imageId) continue;
    if (image.profile === CUSTOM_MEMBER_IMAGE_PROFILE) {
      next.recipes[`custom:${image.tag}`] = {
        tag: image.tag,
        imageId: image.imageId,
        dockerfile: image.dockerfile,
        contextDir: image.contextDir,
        recipeHash: image.recipeHash,
        routes: image.routes,
      };
    } else {
      next.profiles[key] = {
        name: image.profile,
        tag: image.tag,
        imageId: image.imageId,
        docker: key.endsWith(':docker') || image.routes?.some((route) => routeMemberFromInput(plan, route)?.dockerEnabled),
      };
    }
  }
  // Drop recipes/profiles no longer referenced by any desired member only if not pinned users;
  // preserving pins is intentional so mutable tags cannot move under running members.

  for (const route of Object.keys(next.routes)) delete next.routes[route];

  for (const action of plan.actions) {
    if (!action.member) continue;
    const route = action.route;
    const member = action.member;
    const image = imageForMemberInPlan(member, plan.imagePlan);
    const roleResult = roleResults?.get(route);
    const previous = applied.routes?.[route] || null;
    const containerInfo = inspect(docker, member.name);
    if (!containerInfo) throw new InstallError(`Route ${route}: container missing while building applied state`);
    let companion = previous?.companion || null;
    if (member.dockerEnabled) {
      const companionInfo = inspect(docker, member.dockerCompanionName);
      if (!companionInfo) throw new InstallError(`Route ${route}: Docker companion missing while building applied state`);
      const spec = companionSpecFor(member, plan);
      companion = {
        name: member.dockerCompanionName,
        containerId: companionInfo.Id,
        specHash: spec.specHash,
        imageId: spec.imageId,
        tag: spec.imageTag,
        route,
      };
    } else {
      companion = null;
    }
    const hostRoleDigest = action.hostRoleDigest;
    let liveRoleDigest;
    if (roleResult) liveRoleDigest = roleResult.liveRoleDigest;
    else if (action.action === 'keep') {
      liveRoleDigest = action.liveRoleDigest || action.roleDecision?.expectedLiveDigest || hostRoleDigest;
    } else {
      liveRoleDigest = action.roleDecision?.expectedLiveDigest || hostRoleDigest;
    }
    next.routes[route] = {
      route,
      containerId: containerInfo.Id,
      name: member.name,
      runtimeFingerprint: action.desiredRuntimeHash,
      specHash: action.desiredRuntimeHash,
      imageId: image.imageId,
      imageTag: image.tag,
      imageProfile: image.profile,
      runtimeSummary: action.desiredSummary || runtimeSummary(member, image),
      hostRoleDigest,
      liveRoleDigest,
      liveRevision: roleResult?.liveRevision || action.liveRoleRevision || null,
      roleFile: member.instructionFile,
      legacy: false,
      companion,
      updatedGeneration: plan.generation.next,
    };
    if (next.retired[route]) delete next.retired[route];
  }

  const serviceRecord = (name, role) => {
    const container = inspect(docker, name);
    if (!container) return null;
    const labels = containerLabels(container);
    return {
      containerId: container.Id,
      name,
      role,
      installationId: labels['factory.installation'] || null,
      legacy: !labels['factory.installation'],
      specHash: labels['factory.spec-hash'] || null,
      snapshotHash: labels['factory.snapshot-hash'] || null,
    };
  };
  next.services = {
    gateway: serviceRecord(NGINX_CONTAINER, 'nginx'),
    dashboard: serviceRecord(UI_CONTAINER, 'ui'),
  };

  for (const route of plan.retirementRoutes) {
    const previous = applied.routes?.[route] || null;
    const rollbackRecord = pending.rollback?.renamed?.[route] || null;
    const previousMember = plan.inputs.members.find((entry) => entry.route === route) || null;
    next.retired[route] = {
      route,
      roleFile: previous?.roleFile || null,
      hostRoleDigest: previous?.hostRoleDigest || rollbackRecord?.retireDigest || null,
      liveRoleDigest: rollbackRecord?.retireDigest || previous?.liveRoleDigest || null,
      retiredAtGeneration: plan.generation.next,
      retiredAt: new Date().toISOString(),
      retained: {
        workspace: `members/${route}/workspace`,
        data: `members/${route}/data`,
      },
      previousCompanion: previous?.companion || null,
    };
  }
  // Restored routes are active and removed above; keep all other retired records.
  return next;
}

export async function recoverTeam({
  repoRoot,
  docker,
  memberClient,
  options = {},
  timeouts: timeoutsOption = null,
  now = Date.now,
  sleep = defaultSleep,
  logger = null,
} = {}) {
  const lines = [];
  const log = (message) => {
    const safe = redact(message);
    lines.push(safe);
    if (typeof logger === 'function') logger(safe);
  };
  const timeouts = resolveApplyTimeouts({ ...(timeoutsOption || {}), ...(options.timeouts || {}) });
  if (!memberClient) memberClient = new MemberClient({ docker });
  const emergencyMarker = path.join(runtimeDir(repoRoot), 'emergency-stop.json');
  if (fs.existsSync(emergencyMarker) && !options.fromInstaller) {
    return {
      ok: false,
      exitCode: 2,
      lines: [...lines, 'ERROR: Factory was emergency-stopped; run .factory/install.sh for an explicit restart before recovery.'],
      recovered: false,
    };
  }
  if (!options.fromInstaller && fs.existsSync(path.join(runtimeDir(repoRoot), 'upgrade-pending.json'))) {
    return {
      ok: false,
      exitCode: 2,
      lines: [...lines, 'ERROR: An interrupted external source upgrade is pending; recover it with upgrade.sh --target <factory-home> --apply from the external release.'],
      recovered: false,
    };
  }
  let lock = null;
  const operationId = options.operationId || newOperationId();
  try {
    if (!(options.lockAlreadyHeld === true)) {
      lock = acquireLock(repoRoot, { owner: 'team.sh recover', operationId, command: 'recover' });
    }
    let pending = loadPendingState(repoRoot);
    if (!pending) {
      // Remove abandoned operation directories only if no journal exists.
      try {
        const root = path.join(runtimeDir(repoRoot), 'operations');
        if (fs.existsSync(root) && fs.readdirSync(root).length === 0) fs.rmdirSync(root);
      } catch {
        // Ignore.
      }
      log('No pending operation; nothing to recover.');
      return { ok: true, exitCode: 0, lines, noop: true };
    }
    const effectiveOp = pending.operationId;
    const applied = loadAppliedState(repoRoot, { required: false });
    const committed =
      (applied && applied.generation >= (pending.expected?.nextGeneration || 0)) ||
      pending.phase === 'committed' ||
      pending.phase === 'postcommit-incomplete';

    if (committed) {
      log(`Recovering committed generation ${applied?.generation ?? pending.expected?.nextGeneration}`);
      if (applied) writeLiveGenerationInfo(repoRoot, applied);
      // Reconstruct minimal plan/input context from current desired inputs for cleanup.
      const inputs = loadAndValidateInputs(repoRoot);
      const flowDefinition = loadFlowForSnapshot(repoRoot);
      const planStub = {
        inputs,
        flowDefinition,
        repoRoot,
        root: repoRoot,
        plannedRoutes: inputs.members,
        retirementRoutes: pending.retirementRoutes || [],
        disabledCompanionRoutes: pending.disabledCompanionRoutes || [],
        createdRoutes: pending.createdRoutes || [],
        generation: { next: applied?.generation ?? pending.expected?.nextGeneration },
        installationId: applied?.installationId || pending.expected?.installationId,
      };
      const result = await cleanupCommittedResources({
        repoRoot,
        docker,
        plan: planStub,
        pending,
        operationId: effectiveOp,
        installationId: applied?.installationId || planStub.installationId,
        memberClient,
        log,
      });
      if (result) {
        clearPendingState(repoRoot, effectiveOp);
        removeOperationDir(repoRoot, effectiveOp);
        log('Recovery complete; committed generation is active.');
        return { ok: true, exitCode: 0, lines, recovered: true };
      }
    }

    // Not committed: roll back using journal and actual Docker state.
    const inputs = loadAndValidateInputs(repoRoot);
    const flowDefinition = loadFlowForSnapshot(repoRoot);
    const planStub = {
      inputs,
      flowDefinition,
      repoRoot,
      plannedRoutes: inputs.members,
      applied: applied || { routes: {} },
      generation: { current: applied?.generation || 0, next: pending.expected?.nextGeneration || 1 },
      installationId: applied?.installationId || pending.expected?.installationId,
      retirementRoutes: pending.retirementRoutes || [],
      disabledCompanionRoutes: pending.disabledCompanionRoutes || [],
      createdRoutes: pending.createdRoutes || [],
      memberClient,
    };
    // Build previous-applied view for gateway restore.
    planStub.previousAppliedState = applied;
    const installationId = planStub.installationId;
    log(`Rolling back interrupted operation ${effectiveOp} (phase ${pending.phase})`);
    const rollbackResult = await rollbackBeforeCommit({
      repoRoot,
      docker,
      memberClient,
      plan: planStub,
      pending,
      operationId: effectiveOp,
      installationId,
      options,
      timeouts,
      sleep,
      now,
      log,
      hooks: null,
    });
    pending = rollbackResult.pending;
    restoreLiveGenerationInfo(repoRoot, applied);
    clearPendingState(repoRoot, effectiveOp);
    removeOperationDir(repoRoot, effectiveOp);
    try {
      fs.rmSync(path.join(repoRoot, 'nginx', 'staged', effectiveOp), { recursive: true, force: true });
    } catch {
      // Ignore.
    }
    log('Recovery complete; previous roster restored.');
    return { ok: true, exitCode: 0, lines, recovered: true };
  } catch (error) {
    if (error instanceof TeamCommandError && error.exitCode === 3) {
      return { ok: false, exitCode: 3, lines: [...lines, `ERROR: ${redact(error.message)}`], recovered: false, error };
    }
    return {
      ok: false,
      exitCode: 3,
      lines: [...lines, `ERROR: ${redact(error && error.message ? error.message : String(error))}`, 'Run .factory/team.sh recover again after resolving the issue.'],
      recovered: false,
      error,
    };
  } finally {
    if (lock) lock.release();
  }
}
