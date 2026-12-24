import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  MEMBER_IMAGE_PROFILES,
  CUSTOM_MEMBER_IMAGE_PROFILE,
  computeDockerCompanionSpecHash,
  computeMemberSpecHash,
  deriveReviewCredentials,
  deriveTrainingCredentials,
  readTrainingManagerKey,
  readTrainingUiKey,
  dockerCompanionNameForRoute,
  isSupportedMemberImageName,
  loadAndValidateInputs,
} from './config.mjs';
import { DOCKER_COMPANION_IMAGE } from './docker-constants.mjs';
import { ConfigError, InstallError } from './errors.mjs';
import {
  appliedWorkflowRelativePath,
  generateManagedWorkflowYaml,
  generateMembersMapYaml,
  generateNginxConfig,
} from './generators.mjs';
import { canonicalRoleDigest, roleDigest } from './role.mjs';
import {
  installationIdPath,
  loadAppliedState,
  loadPendingState,
  inspectLock,
  runtimeDir,
  stableHash,
} from './state.mjs';
import { inspectPublishedOutputs } from './outputs.mjs';
import { buildUiSnapshot, loadFlowDefinition } from './ui.mjs';

export const DEFAULT_DRAIN_TIMEOUT = 300;
const ROUTE_RE = /^[a-z0-9][a-z0-9-]*$/;
const OPERATION_ROLLBACK_MARKER = '--rollback-';

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeStat(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function readTextIfExists(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

export function parseTeamOptions(args) {
  const options = {
    drainTimeout: DEFAULT_DRAIN_TIMEOUT,
    drainTimeoutExplicit: false,
    restores: [],
    roleSources: {},
    errors: [],
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--drain-timeout') {
      const value = args[index + 1];
      index += 1;
      if (value === undefined || !/^\d+$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value))) {
        options.errors.push('--drain-timeout requires a positive integer number of seconds');
        continue;
      }
      options.drainTimeout = Number(value);
      options.drainTimeoutExplicit = true;
      continue;
    }
    if (arg.startsWith('--drain-timeout=')) {
      const value = arg.slice('--drain-timeout='.length);
      if (!/^\d+$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value))) {
        options.errors.push('--drain-timeout requires a positive integer number of seconds');
      } else {
        options.drainTimeout = Number(value);
        options.drainTimeoutExplicit = true;
      }
      continue;
    }
    if (arg === '--restore') {
      const value = args[index + 1];
      index += 1;
      if (!value || !ROUTE_RE.test(value)) {
        options.errors.push('--restore requires a valid route name');
        continue;
      }
      if (options.restores.includes(value)) {
        options.errors.push(`--restore was specified more than once for route "${value}"`);
        continue;
      }
      options.restores.push(value);
      continue;
    }
    if (arg.startsWith('--restore=')) {
      const value = arg.slice('--restore='.length);
      if (!ROUTE_RE.test(value)) options.errors.push('--restore requires a valid route name');
      else if (options.restores.includes(value)) options.errors.push(`--restore was specified more than once for route "${value}"`);
      else options.restores.push(value);
      continue;
    }
    if (arg === '--role-source') {
      const value = args[index + 1];
      index += 1;
      if (!value) {
        options.errors.push('--role-source requires ROUTE=file or ROUTE=live');
        continue;
      }
      parseRoleSourceValue(value, options);
      continue;
    }
    if (arg.startsWith('--role-source=')) {
      parseRoleSourceValue(arg.slice('--role-source='.length), options);
      continue;
    }
    options.errors.push(`Unknown option: ${arg}`);
  }
  return options;
}

function parseRoleSourceValue(value, options) {
  const match = /^([a-z0-9][a-z0-9-]*)=(file|live)$/.exec(value);
  if (!match) {
    options.errors.push(`Invalid --role-source value "${value}" (expected ROUTE=file or ROUTE=live)`);
    return;
  }
  const [, route, source] = match;
  if (options.roleSources[route] && options.roleSources[route] !== source) {
    options.errors.push(`Contradictory --role-source choices for route "${route}"`);
    return;
  }
  options.roleSources[route] = source;
}

export function fingerprintUiSource(repoRoot) {
  const uiRoot = path.join(repoRoot, 'ui');
  const files = [];
  const visit = (relative) => {
    const absolute = path.join(uiRoot, relative);
    let entries;
    try {
      entries = fs.readdirSync(absolute, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      const next = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(next);
      else if (entry.isFile()) {
        try {
          files.push([next, sha256(fs.readFileSync(path.join(uiRoot, ...next.split('/'))))]);
        } catch {
          // Ignore unreadable transient file.
        }
      }
    }
  };
  for (const entry of ['package.json', 'package-lock.json', 'index.html', 'vite.config.ts', 'tsconfig.json', 'Dockerfile', 'postcss.config.js', 'tailwind.config.js', 'server', 'src']) {
    const absolute = path.join(uiRoot, entry);
    const stat = safeStat(absolute);
    if (!stat) continue;
    if (stat.isDirectory()) visit(entry);
    else files.push([entry, sha256(fs.readFileSync(absolute))]);
  }
  files.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return stableHash(files);
}

export function buildSharedFingerprints(inputs, reviewKey, repoRoot) {
  const trainingManagerKey = inputs.trainingManagerKey ?? readTrainingManagerKey(repoRoot);
  const trainingUiKey = inputs.trainingUiKey ?? readTrainingUiKey(repoRoot);
  return {
    provider: inputs.provider,
    providerApiKeyHash: sha256(inputs.providerApiKey ?? ''),
    apiTokenHash: sha256(inputs.memberApiToken ?? ''),
    uiUserHash: sha256(inputs.uiUser ?? ''),
    uiPassHash: sha256(inputs.uiPass ?? ''),
    reviewKeyHash: sha256(reviewKey ?? ''),
    trainingManagerKeyHash: sha256(trainingManagerKey ?? ''),
    trainingUiKeyHash: sha256(trainingUiKey ?? ''),
    projectSha256: inputs.projectSha256,
    tasksGuideSha256: sha256(inputs.tasksGuideSha256 ?? ''),
    uiSourceFingerprint: fingerprintUiSource(repoRoot),
  };
}

export function sharedChanges(previous, desired) {
  const prev = previous || {};
  const labels = [
    ['provider', 'provider'],
    ['providerApiKeyHash', 'provider credentials'],
    ['apiTokenHash', 'member API token'],
    ['uiUserHash', 'UI credentials'],
    ['uiPassHash', 'UI credentials'],
    ['reviewKeyHash', 'lesson review key'],
    ['trainingManagerKeyHash', 'training manager key'],
    ['trainingUiKeyHash', 'training UI key'],
    ['projectSha256', 'shared PROJECT.md seed'],
    ['tasksGuideSha256', 'shared task guide seed'],
    ['uiSourceFingerprint', 'UI image/source'],
  ];
  const changes = [];
  for (const [key, label] of labels) {
    if (prev[key] !== desired[key]) {
      changes.push({ key, label, previous: prev[key] ?? null, desired: desired[key] ?? null });
    }
  }
  return changes;
}

export function validateFlowForTeam(flowDefinition, desiredRoutes) {
  const blockers = [];
  if (!flowDefinition || !flowDefinition.present) return blockers;
  const flow = flowDefinition.flow || {};
  const stages = Array.isArray(flow.stages) ? flow.stages : [];
  const ids = new Set();
  const routes = new Set(desiredRoutes || []);
  for (let index = 0; index < stages.length; index += 1) {
    const stage = stages[index];
    const id = typeof stage.id === 'string' && stage.id.trim().length > 0 ? stage.id.trim() : null;
    if (!id) {
      blockers.push(`flow.yaml: stage ${index + 1} is missing a non-empty id`);
      continue;
    }
    if (ids.has(id)) blockers.push(`flow.yaml: duplicate stage id "${id}"`);
    ids.add(id);
  }
  for (const stage of stages) {
    const id = typeof stage.id === 'string' && stage.id.trim().length > 0 ? stage.id.trim() : `stage ${stages.indexOf(stage) + 1}`;
    if (stage.owner !== 'member' && stage.owner !== 'human') {
      blockers.push(`flow.yaml: stage "${id}" must declare owner: member or owner: human`);
    }
    if (stage.owner === 'member') {
      if (typeof stage.member !== 'string' || stage.member.trim().length === 0) {
        blockers.push(`flow.yaml: stage "${id}" has owner: member but is missing a member route`);
      } else if (!routes.has(stage.member)) {
        blockers.push(`flow.yaml: stage "${id}" references member route "${stage.member}" which is not in the desired team`);
      }
    }
    if (stage.owner === 'human' && stage.member !== undefined && stage.member !== null && stage.member !== '') {
      blockers.push(`flow.yaml: human stage "${id}" must not declare a member`);
    }
    if (stage.gate !== undefined && stage.gate !== null && stage.gate !== 'auto' && stage.gate !== 'human') {
      blockers.push(`flow.yaml: stage "${id}" has invalid gate "${stage.gate}" (supported: auto, human)`);
    }
    const checkTarget = (target, label) => {
      if (typeof target !== 'string' || target.trim().length === 0) {
        blockers.push(`flow.yaml: stage "${id}" has an invalid ${label} target`);
        return;
      }
      if (target !== 'done' && !ids.has(target)) {
        blockers.push(`flow.yaml: stage "${id}" ${label} target "${target}" does not exist`);
      }
    };
    if (stage.next !== undefined && stage.next !== null) {
      if (typeof stage.next === 'string') {
        checkTarget(stage.next, 'next');
      } else if (Array.isArray(stage.next)) {
        for (const branch of stage.next) {
          if (!isPlainObject(branch) || typeof branch.when !== 'string' || branch.when.trim().length === 0) {
            blockers.push(`flow.yaml: stage "${id}" has an invalid transition branch`);
            continue;
          }
          checkTarget(branch.to, 'next');
        }
      } else {
        blockers.push(`flow.yaml: stage "${id}" next must be a stage id or a list of { when, to } branches`);
      }
    }
    if (stage.on_failure !== undefined && stage.on_failure !== null && stage.on_failure !== '') {
      if (typeof stage.on_failure !== 'string') {
        blockers.push(`flow.yaml: stage "${id}" on_failure must be a stage id, retry, or stop`);
      } else if (!['retry', 'stop'].includes(stage.on_failure) && !ids.has(stage.on_failure)) {
        blockers.push(`flow.yaml: stage "${id}" on_failure target "${stage.on_failure}" does not exist`);
      }
    }
  }
  return blockers;
}

function isInsideOrEqual(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function validateMemberPathSafety(repoRoot, inputs) {
  const blockers = [];
  let realRoot;
  try {
    realRoot = fs.realpathSync(repoRoot);
  } catch (error) {
    return [`Factory home cannot be resolved: ${error.message}`];
  }
  const checkPath = (target, label) => {
    if (!fs.existsSync(target)) return;
    let real;
    try {
      real = fs.realpathSync(target);
    } catch (error) {
      blockers.push(`${label} cannot be resolved: ${error.code || error.message}`);
      return;
    }
    if (!isInsideOrEqual(realRoot, real)) {
      blockers.push(`${label} escapes the factory home: ${path.relative(repoRoot, target)}`);
    }
  };
  const membersRoot = path.join(repoRoot, 'members');
  checkPath(membersRoot, 'members directory');
  const routes = new Set((inputs?.members || []).map((member) => member.route));
  if (fs.existsSync(membersRoot)) {
    try {
      for (const entry of fs.readdirSync(membersRoot, { withFileTypes: true })) {
        if (ROUTE_RE.test(entry.name)) routes.add(entry.name);
      }
    } catch {
      // Directory resolution failure is reported by checkPath above.
    }
  }
  for (const route of [...routes].sort()) {
    const base = path.join(membersRoot, route);
    checkPath(base, `route ${route} directory`);
    for (const name of ['workspace', 'data', 'docker-engine', 'docker-socket']) {
      checkPath(path.join(base, name), `route ${route} ${name} directory`);
    }
  }
  const runtime = path.join(repoRoot, 'runtime');
  checkPath(runtime, 'runtime state directory');
  return blockers;
}

export function containerLabels(container) {
  return (container && container.Config && container.Config.Labels) || {};
}

function normalizeMounts(container) {
  if (!container) return null;
  const result = new Map();
  let foundMetadata = false;
  if (Array.isArray(container.Mounts)) {
    foundMetadata = true;
    for (const mount of container.Mounts) {
      if (!mount || typeof mount !== 'object') continue;
      const source = mount.Source || mount.source;
      const target = mount.Destination || mount.destination || mount.target;
      if (!source || !target) continue;
      const mode = mount.RW === false || mount.rw === false || mount.Mode === 'ro' ? 'ro' : 'rw';
      result.set(target, { source: path.resolve(String(source)), mode });
    }
  }
  if (Array.isArray(container.mounts) && !foundMetadata) {
    foundMetadata = true;
    for (const mount of container.mounts) {
      if (typeof mount === 'string') {
        const parts = mount.split(':');
        if (parts.length >= 2) result.set(parts[1], { source: path.resolve(parts[0]), mode: parts[2] || 'rw' });
      } else if (mount && typeof mount === 'object') {
        const source = mount.Source || mount.source;
        const target = mount.Destination || mount.target;
        if (source && target) result.set(target, { source: path.resolve(String(source)), mode: mount.mode || (mount.RW === false ? 'ro' : 'rw') });
      }
    }
  }
  if (Array.isArray(container.HostConfig && container.HostConfig.Binds)) {
    foundMetadata = true;
    for (const bind of container.HostConfig.Binds) {
      if (typeof bind !== 'string') continue;
      const parts = bind.split(':');
      if (parts.length >= 2) result.set(parts[1], { source: path.resolve(parts[0]), mode: parts[2] || 'rw' });
    }
  }
  return foundMetadata ? result : null;
}

function mountMismatch(member, container) {
  const actual = normalizeMounts(container);
  if (actual === null) return null;
  const desired = new Map();
  for (const mount of member.mounts || []) {
    desired.set(mount.target, { source: path.resolve(mount.source), mode: mount.mode || 'rw' });
  }
  for (const [target, expected] of desired) {
    const found = actual.get(target);
    if (!found || found.source !== expected.source || found.mode !== expected.mode) return `mount ${target} differs`;
  }
  for (const target of actual.keys()) {
    if (!desired.has(target)) return `unexpected mount ${target}`;
  }
  return null;
}

function recordedMountMismatch(appliedRoute, container) {
  const recorded = appliedRoute?.runtimeSummary?.mounts;
  const actual = normalizeMounts(container);
  if (!Array.isArray(recorded) || actual === null) return null;
  const recordedByTarget = new Map();
  for (const mount of recorded) {
    if (!mount || typeof mount.target !== 'string') return 'recorded mount metadata is invalid';
    recordedByTarget.set(mount.target, mount);
  }
  if (actual.size !== recordedByTarget.size) {
    return 'container mount set differs from last applied state';
  }
  for (const [target, mount] of actual) {
    const expected = recordedByTarget.get(target);
    if (!expected) return `unexpected mount ${target}`;
    if (expected.mode !== mount.mode) return `mount ${target} mode differs from last applied state`;
    if (expected.sourceHash !== sha256(String(mount.source))) {
      return `mount ${target} source differs from last applied state`;
    }
  }
  return null;
}

function companionMountMismatch(member, companion) {
  const actual = normalizeMounts(companion);
  if (actual === null) return null;
  const desired = new Map([
    ['/workspace', { source: path.resolve(member.workspaceDir), mode: 'rw' }],
    ['/var/lib/docker', { source: path.resolve(member.dockerEngineDir), mode: 'rw' }],
    ['/run/factory-docker', { source: path.resolve(member.dockerSocketDir), mode: 'rw' }],
  ]);
  for (const [target, expected] of desired) {
    const found = actual.get(target);
    if (!found || found.source !== expected.source || found.mode !== expected.mode) {
      return `companion mount ${target} differs`;
    }
  }
  for (const target of actual.keys()) {
    if (!desired.has(target)) return `unexpected companion mount ${target}`;
  }
  return null;
}

function inspectImageReadOnly(docker, ref) {
  if (!docker) return null;
  if (typeof docker.inspectImage === 'function') {
    try {
      const info = docker.inspectImage(ref);
      if (typeof info === 'string') return info.trim() || null;
      return (info && (info.Id || info.id)) || null;
    } catch {
      // Fall back to imageId where available.
    }
  }
  if (typeof docker.imageId === 'function') {
    try {
      const id = docker.imageId(ref);
      return typeof id === 'string' && id.trim() ? id.trim() : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function runtimeSummary(member, image) {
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
    envHash: sha256(JSON.stringify(Object.keys(member.env || {}).sort().map((key) => [key, member.env[key]]))),
    mounts: (member.mounts || []).map((mount) => ({
      type: mount.type,
      target: mount.target,
      mode: mount.mode,
      sourceHash: sha256(String(mount.source || '')),
      contentSha256: mount.target === '/var/ok.md' ? null : mount.contentSha256 ?? null,
    })),
  };
}

function runtimeDiffReasons(previous, desired) {
  const prev = previous || {};
  const reasons = [];
  if (prev.model !== desired.model) reasons.push('model changed');
  if (prev.imageProfile !== desired.imageProfile || prev.imageKey !== desired.imageKey) {
    reasons.push(`image profile changed to ${desired.imageProfile}`);
  } else if (prev.imageTag !== desired.imageTag) {
    reasons.push('image recipe changed');
  }
  if (prev.playwright !== desired.playwright) reasons.push('Playwright setting changed');
  if (prev.gitAccess !== desired.gitAccess) reasons.push('Git access setting changed');
  if (prev.gitRepo !== desired.gitRepo) reasons.push('Git repository setting changed');
  if (prev.gitKeyFileSha256 !== desired.gitKeyFileSha256) reasons.push('Git credentials changed');
  if (prev.dockerAccess !== desired.dockerAccess) reasons.push('Docker access setting changed');
  if (stableHash(prev.resources ?? null) !== stableHash(desired.resources ?? null)) reasons.push('resource limits changed');
  if (stableHash(prev.dockerResources ?? null) !== stableHash(desired.dockerResources ?? null)) reasons.push('engine limits changed');
  if (prev.projectSha256 !== desired.projectSha256 || prev.tasksGuideSha256 !== desired.tasksGuideSha256) {
    reasons.push('shared seed content changed');
  }
  if (stableHash(prev.mounts ?? null) !== stableHash(desired.mounts ?? null)) {
    reasons.push('mount or role source path changed');
  }
  if (prev.envHash !== desired.envHash && reasons.length === 0) reasons.push('runtime environment changed');
  return reasons.length > 0 ? reasons.join(', ') : 'runtime configuration changed';
}

function profileImageKey(member) {
  const profile = member.imageProfile ?? member.image ?? 'default';
  if (profile === CUSTOM_MEMBER_IMAGE_PROFILE) return null;
  return member.dockerEnabled ? `${profile}:docker` : profile;
}

function customRecipeKey(member) {
  return `custom:${member.imageTag}`;
}

export function planImages({ docker, inputs, applied }) {
  const images = new Map();
  const requiresBuild = [];
  const blockers = [];
  const warnings = [];
  const profileUsers = new Map();
  const customUsers = new Map();
  for (const member of inputs.members) {
    const profile = member.imageProfile ?? member.image ?? 'default';
    if (profile === CUSTOM_MEMBER_IMAGE_PROFILE) {
      const key = customRecipeKey(member);
      if (!customUsers.has(key)) customUsers.set(key, { member, routes: [] });
      customUsers.get(key).routes.push(member.route);
    } else {
      const key = profileImageKey(member);
      if (!profileUsers.has(key)) profileUsers.set(key, { member, name: profile, docker: member.dockerEnabled === true, routes: [] });
      profileUsers.get(key).routes.push(member.route);
    }
  }

  const appliedProfiles = applied?.profiles || {};
  for (const [key, group] of [...profileUsers.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (!isSupportedMemberImageName(group.name) || group.name === CUSTOM_MEMBER_IMAGE_PROFILE) {
      blockers.push(`Unknown member image profile "${group.name}" for route(s) ${group.routes.sort().join(', ')}`);
      continue;
    }
    const profile = MEMBER_IMAGE_PROFILES[group.name];
    const candidates = [appliedProfiles[key], appliedProfiles[group.name]].filter(Boolean);
    const pinned = candidates.find((entry) =>
      typeof entry.imageId === 'string' && (!group.docker || entry.docker === true),
    );
    if (pinned) {
      const exists = inspectImageReadOnly(docker, pinned.imageId);
      if (!exists) {
        blockers.push(
          `Pinned image ${pinned.tag || profile.tag} (${pinned.imageId}) for profile ${group.name} is missing; run .factory/install.sh to repair`,
        );
      }
      images.set(key, {
        name: group.name,
        profile: group.name,
        tag: pinned.tag || profile.tag,
        imageId: pinned.imageId,
        pinned: true,
        exists: Boolean(exists),
        routes: [...group.routes].sort(),
      });
      continue;
    }
    requiresBuild.push({
      kind: 'profile',
      key,
      name: group.name,
      tag: profile.tag,
      docker: group.docker,
      routes: [...group.routes].sort(),
    });
    images.set(key, {
      name: group.name,
      profile: group.name,
      tag: profile.tag,
      imageId: null,
      pinned: false,
      pendingBuild: true,
      routes: [...group.routes].sort(),
    });
  }

  const appliedRecipes = applied?.recipes || {};
  for (const [key, group] of [...customUsers.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const member = group.member;
    const pinned = appliedRecipes[key] || appliedRecipes[member.imageTag];
    if (pinned && typeof pinned.imageId === 'string') {
      const exists = inspectImageReadOnly(docker, pinned.imageId);
      if (!exists) {
        blockers.push(
          `Pinned custom image ${member.imageTag} (${pinned.imageId}) for route(s) ${group.routes.sort().join(', ')} is missing; run .factory/install.sh to repair`,
        );
      }
      images.set(key, {
        name: CUSTOM_MEMBER_IMAGE_PROFILE,
        profile: CUSTOM_MEMBER_IMAGE_PROFILE,
        tag: member.imageTag,
        imageId: pinned.imageId,
        pinned: true,
        exists: Boolean(exists),
        dockerfile: member.dockerfile,
        contextDir: member.contextDir,
        recipeHash: member.dockerfileSha256,
        routes: [...group.routes].sort(),
      });
      continue;
    }
    requiresBuild.push({
      kind: 'custom',
      key,
      tag: member.imageTag,
      dockerfile: member.dockerfile,
      dockerfileAbs: member.dockerfileAbs,
      contextDir: member.contextDir,
      recipeHash: member.dockerfileSha256,
      routes: [...group.routes].sort(),
    });
    images.set(key, {
      name: CUSTOM_MEMBER_IMAGE_PROFILE,
      profile: CUSTOM_MEMBER_IMAGE_PROFILE,
      tag: member.imageTag,
      imageId: null,
      pinned: false,
      pendingBuild: true,
      dockerfile: member.dockerfile,
      contextDir: member.contextDir,
      recipeHash: member.dockerfileSha256,
      routes: [...group.routes].sort(),
    });
  }

  let companionImage = null;
  const isolated = inputs.members.filter((member) => member.dockerEnabled);
  if (isolated.length > 0) {
    const pinned = applied?.shared?.dockerCompanionImage;
    if (pinned && typeof pinned.imageId === 'string') {
      const exists = inspectImageReadOnly(docker, pinned.imageId);
      if (!exists) blockers.push(`Pinned Docker companion image ${DOCKER_COMPANION_IMAGE} (${pinned.imageId}) is missing; run .factory/install.sh to repair`);
      companionImage = { tag: pinned.tag || DOCKER_COMPANION_IMAGE, imageId: pinned.imageId, pinned: true, exists: Boolean(exists) };
    } else {
      const existingId = inspectImageReadOnly(docker, DOCKER_COMPANION_IMAGE);
      companionImage = {
        tag: DOCKER_COMPANION_IMAGE,
        imageId: existingId,
        pinned: false,
        exists: Boolean(existingId),
        requiresResolve: !existingId,
      };
      if (!existingId) {
        warnings.push(`Docker companion image ${DOCKER_COMPANION_IMAGE} is not present and will be resolved before draining`);
      }
    }
  }

  return { images, requiresBuild, blockers, warnings, companionImage };
}

export function imageForMemberInPlan(member, imagePlan) {
  const profile = member.imageProfile ?? member.image ?? 'default';
  const key = profile === CUSTOM_MEMBER_IMAGE_PROFILE ? customRecipeKey(member) : profileImageKey(member);
  const image = imagePlan.images.get(key);
  if (!image) throw new InstallError(`No image plan entry for route ${member.route}`);
  return { ...image, key };
}

function isStagedNewRoute(repoRoot, route) {
  return fs.existsSync(path.join(repoRoot, 'members', route, 'data', '.factory-staged-route'));
}

function routeDirectories(root, route) {
  return {
    dir: path.join(root, 'members', route),
    workspace: path.join(root, 'members', route, 'workspace'),
    data: path.join(root, 'members', route, 'data'),
  };
}

function retainedDataState(repoRoot, route) {
  const dirs = routeDirectories(repoRoot, route);
  const exists = fs.existsSync(dirs.dir);
  const files = [];
  const walk = (dir, base = '') => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relative = base ? `${base}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), relative);
      else files.push(relative);
    }
  };
  if (exists) walk(dirs.dir);
  return { exists, files, ...dirs, stagedNew: isStagedNewRoute(repoRoot, route) };
}

async function retainedTasksState(repoRoot, route) {
  const dbPath = path.join(repoRoot, 'members', route, 'data', 'state.db');
  if (!fs.existsSync(dbPath)) return { available: true, queued: 0, running: 0 };
  try {
    const sqlite = await import('node:sqlite');
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare("SELECT status, COUNT(*) AS count FROM tasks WHERE status IN ('queued','running') GROUP BY status").all();
      const counts = { queued: 0, running: 0 };
      for (const row of rows) {
        if (row.status === 'queued') counts.queued = Number(row.count);
        if (row.status === 'running') counts.running = Number(row.count);
      }
      return { available: true, ...counts };
    } finally {
      try { db.close(); } catch { /* ignore */ }
    }
  } catch (error) {
    return { available: false, queued: null, running: null, error: String(error && error.message ? error.message : error) };
  }
}

function parseLifecyclePayload(response) {
  if (!response || typeof response !== 'object') return null;
  const source =
    response.json && typeof response.json === 'object'
      ? response.json
      : response.body && typeof response.body === 'object'
        ? response.body
        : response;
  if (!source || typeof source.state !== 'string') return null;
  return {
    protocol: Number(source.protocol) || null,
    state: source.state,
    queued: Number(source.queued) || 0,
    running: Number(source.running) || 0,
    current_task_id: typeof source.current_task_id === 'string' ? source.current_task_id : null,
    revision: Number(source.revision) || null,
  };
}

function workloadLabel(lifecycle, container) {
  const running = container && container.State && container.State.Running === true;
  if (!running) return 'stopped';
  if (lifecycle) {
    if (lifecycle.state === 'draining') return `draining (queued ${lifecycle.queued}, running ${lifecycle.running})`;
    if (lifecycle.state === 'held') return `held (queued ${lifecycle.queued}, running ${lifecycle.running})`;
    if (lifecycle.queued > 0 || lifecycle.running > 0) {
      return `running (queued ${lifecycle.queued}, running ${lifecycle.running})`;
    }
  }
  return 'running';
}

function ownershipProblem({ container, expectedRole, expectedRoute, expectedName, installationId, appliedRoute, allowUnlabelledLegacy = false }) {
  if (!container) return null;
  const labels = containerLabels(container);
  const name = String(container.Name || '').replace(/^\//, '');
  if (expectedName && name && name !== expectedName) {
    return `unexpected container name ${name} (expected ${expectedName})`;
  }
  if (labels['factory.managed'] !== 'true') {
    return `container ${expectedName || name} is not managed by this factory`;
  }
  if (expectedRole && labels['factory.role'] !== expectedRole) {
    return `container ${expectedName || name} has role ${JSON.stringify(labels['factory.role'] || 'unset')} (expected ${expectedRole})`;
  }
  if (expectedRoute && labels['factory.route'] !== expectedRoute) {
    return `container ${expectedName || name} belongs to route ${JSON.stringify(labels['factory.route'] || 'unset')} (expected ${expectedRoute})`;
  }
  const actualInstallation = labels['factory.installation'];
  if (actualInstallation === installationId) return null;
  if (!actualInstallation) {
    if (appliedRoute && appliedRoute.legacy && appliedRoute.containerId && container.Id === appliedRoute.containerId) {
      return null;
    }
    if (allowUnlabelledLegacy) return null;
    return `container ${expectedName || name} has no factory.installation label and is not a recorded legacy resource; run .factory/install.sh to adopt or remove it`;
  }
  return `container ${expectedName || name} belongs to installation ${actualInstallation} (expected ${installationId})`;
}

function describeRoleDecision({
  route,
  desiredHost,
  liveContent,
  liveRevision,
  appliedRoute,
  retiredRecord,
  roleSource,
  restoring,
}) {
  const desiredDigest = desiredHost.digest;
  if (restoring) {
    if (!retiredRecord) {
      return { conflict: `route ${route} has no retirement record for restore`, action: 'none' };
    }
    const recordHost = retiredRecord.hostRoleDigest || retiredRecord.roleDigest || null;
    const recordLive = retiredRecord.liveRoleDigest || recordHost;
    if (roleSource === 'file') {
      const needsWrite = recordLive !== desiredDigest || recordHost !== desiredDigest;
      return {
        action: needsWrite ? 'write' : 'none',
        reason: needsWrite ? 'apply host role during held restore' : 'role matches retained state',
        liveVerificationPending: true,
        expectedLiveDigest: desiredDigest,
        writeFile: needsWrite,
      };
    }
    if (roleSource === 'live') {
      return {
        action: 'none',
        reason: 'accept retained live role override',
        liveVerificationPending: true,
        expectedLiveDigest: recordLive,
        writeFile: false,
      };
    }
    if (recordLive !== recordHost) {
      if (recordLive === desiredDigest) {
        return {
          action: 'none',
          reason: 'desired role matches retained live override',
          liveVerificationPending: true,
          expectedLiveDigest: recordLive,
          writeFile: false,
        };
      }
      return {
        conflict: `route ${route} retained live role differs from both its previous host role and the desired file; pass --role-source ${route}=file or --role-source ${route}=live`,
        action: 'conflict',
        liveVerificationPending: true,
        recordHost,
        recordLive,
        desiredDigest,
      };
    }
    if (desiredDigest === recordLive) {
      return {
        action: 'none',
        reason: 'role matches retained state',
        liveVerificationPending: true,
        expectedLiveDigest: recordLive,
        writeFile: false,
      };
    }
    return {
      action: 'write',
      reason: 'apply changed host role during held restore',
      liveVerificationPending: true,
      expectedLiveDigest: desiredDigest,
      writeFile: true,
    };
  }

  if (!liveContent || liveContent.ok !== true) {
    return { conflict: `unable to read live role for route ${route}`, action: 'conflict' };
  }
  const liveDigest = liveContent.digest;
  const baselineHost = appliedRoute?.hostRoleDigest ?? null;
  const baselineLive = appliedRoute?.liveRoleDigest ?? null;
  const hasBaseline = typeof baselineHost === 'string' && typeof baselineLive === 'string';
  const overrideExists = hasBaseline ? liveDigest !== baselineHost : desiredDigest !== liveDigest;
  if (roleSource === 'file') {
    if (desiredDigest === liveDigest) {
      return { action: 'none', reason: 'role already matches host file', liveRevision, expectedLiveDigest: liveDigest, writeFile: false, explicitRoleSource: true };
    }
    return { action: 'write', reason: 'push host role from file', liveRevision, expectedLiveDigest: desiredDigest, writeFile: true, explicitRoleSource: true };
  }
  if (roleSource === 'live') {
    if (liveDigest === desiredDigest) {
      return { action: 'none', reason: 'role already matches host file', liveRevision, expectedLiveDigest: liveDigest, writeFile: false, explicitRoleSource: true };
    }
    return { action: 'none', reason: 'accept live role override', liveRevision, expectedLiveDigest: liveDigest, writeFile: false, explicitRoleSource: true };
  }
  if (desiredDigest === liveDigest) {
    return { action: 'none', reason: 'role unchanged', liveRevision, expectedLiveDigest: liveDigest, writeFile: false };
  }
  if (!hasBaseline) {
    return {
      conflict: `route ${route} has different host and live roles without a recorded baseline; pass --role-source ${route}=file or --role-source ${route}=live`,
      action: 'conflict',
      liveRevision,
      hostDigest: desiredDigest,
      liveDigest,
    };
  }
  if (desiredDigest === baselineHost) {
    return {
      action: 'none',
      reason: 'preserve live role override',
      liveRevision,
      expectedLiveDigest: liveDigest,
      writeFile: false,
      override: true,
    };
  }
  if (liveDigest === baselineHost) {
    return {
      action: 'write',
      reason: 'update live role from host file',
      liveRevision,
      expectedLiveDigest: desiredDigest,
      writeFile: true,
    };
  }
  return {
    conflict: `route ${route} host role changed while a distinct live override exists; pass --role-source ${route}=file or --role-source ${route}=live`,
    action: 'conflict',
    liveRevision,
    hostDigest: desiredDigest,
    liveDigest,
  };
}

export function computeInputFingerprint(repoRoot, inputs, flowDefinition, options) {
  const files = {};
  for (const relative of ['global_config.yaml', '.env', 'PROJECT.md', 'flow.yaml', 'how_to_work_with_tasks.md']) {
    const content = readTextIfExists(path.join(repoRoot, relative));
    files[relative] = content === null ? null : sha256(content);
  }
  const roles = {};
  for (const member of inputs.members) {
    const content = readTextIfExists(member.instructionAbs);
    roles[member.route] = content === null ? null : sha256(content);
  }
  return stableHash({
    files,
    roles,
    flow: flowDefinition ? sha256(JSON.stringify(flowDefinition.flow)) : null,
    options: {
      drainTimeout: options.drainTimeout,
      restores: [...(options.restores || [])].sort(),
      roleSources: options.roleSources || {},
    },
  });
}

export async function planTeam({
  repoRoot,
  docker,
  memberClient,
  options = {},
  applied: appliedOverride,
  installationId: installationIdOverride,
  flowDefinition: flowOverride,
  inputs: inputsOverride,
} = {}) {
  const parsedOptions = {
    drainTimeout: DEFAULT_DRAIN_TIMEOUT,
    drainTimeoutExplicit: false,
    restores: [],
    roleSources: {},
    errors: [],
    ...options,
  };
  if (!parsedOptions.rolesSources && options.roleSources && !(options.roleSources instanceof Map)) {
    parsedOptions.roleSources = options.roleSources;
  }
  if (options.roleSources instanceof Map) parsedOptions.roleSources = Object.fromEntries(options.roleSources);

  const blockers = [];
  const warnings = [];
  for (const error of parsedOptions.errors || []) blockers.push(error);
  if (!Number.isSafeInteger(parsedOptions.drainTimeout) || parsedOptions.drainTimeout < 1) {
    blockers.push('--drain-timeout must be a positive integer number of seconds');
  }

  let applied;
  let installationId;
  let inputs;
  let flowDefinition;
  let reviewKey = null;
  let trainingKeys = null;
  try {
    inputs = inputsOverride ?? loadAndValidateInputs(repoRoot);
    flowDefinition = flowOverride ?? loadFlowDefinition(repoRoot);
    applied = appliedOverride ?? loadAppliedState(repoRoot, { required: true });
    installationId = installationIdOverride ?? readInstallationIdRequired(repoRoot);
    reviewKey = deriveReviewCredentials(inputs);
    if (reviewKey === null) {
      blockers.push('Lesson review key is missing from members/.lesson-review-key; run .factory/install.sh to repair');
    }
    trainingKeys = deriveTrainingCredentials(inputs);
    if (trainingKeys === null) {
      blockers.push('Training manager/UI keys are missing from members/.training-manager-key and members/.training-ui-key; run .factory/install.sh to repair');
    }
  } catch (error) {
    blockers.push(error.message);
    return {
      ok: false,
      exitCode: 2,
      noChanges: false,
      blockers,
      warnings,
      actions: [],
      shared: {},
      options: parsedOptions,
      generation: { current: 0, next: 1 },
      retained: [],
      requiresBuild: [],
      images: new Map(),
    };
  }

  try {
    blockers.push(...validateMemberPathSafety(repoRoot, inputs));
  } catch (error) {
    blockers.push(`Unable to validate member paths: ${error.message}`);
  }

  const pending = (() => {
    try { return loadPendingState(repoRoot); } catch (error) { blockers.push(error.message); return null; }
  })();
  const upgradePendingFile = path.join(runtimeDir(repoRoot), 'upgrade-pending.json');
  if (fs.existsSync(upgradePendingFile) && parsedOptions.allowUpgradePending !== true) {
    blockers.push(
      'An interrupted external source upgrade is pending; recover it with upgrade.sh --target <factory-home> --apply from the external release before planning or applying team changes',
    );
  }
  const lock = inspectLock(repoRoot);
  if (pending && parsedOptions.adoptedOperationId !== pending.operationId) {
    blockers.push(
      `An interrupted operation (${pending.operationId}, phase ${pending.phase}) is pending; run .factory/team.sh recover before planning or applying`,
    );
  }
  if (lock.active && !parsedOptions.lockHeld) {
    blockers.push(
      `Another operation is in progress (operation ${lock.info?.operationId || 'unknown'}); wait for it to finish`,
    );
  }

  const desiredRoutes = inputs.members.map((member) => member.route);
  const blockerList = validateFlowForTeam(flowDefinition, desiredRoutes);
  blockers.push(...blockerList);

  const desiredShared = buildSharedFingerprints(inputs, reviewKey, repoRoot);
  const sharedDiff = sharedChanges(applied.shared, desiredShared);
  if (sharedDiff.length > 0 && !parsedOptions.allowSharedChanges) {
    const labels = sharedDiff.map((entry) => entry.label).join(', ');
    blockers.push(
      `Shared configuration changed (${labels}); this affects all routes (${desiredRoutes.join(', ')}) and requires an explicit .factory/install.sh run`,
    );
  }

  const imagePlan = planImages({ docker, inputs, applied });
  blockers.push(...imagePlan.blockers);
  warnings.push(...imagePlan.warnings);

  const appliedRoutes = applied.routes || {};
  const retired = applied.retired || {};
  const desiredSet = new Set(desiredRoutes);
  const appliedSet = new Set(Object.keys(appliedRoutes));
  const retiredSet = new Set(Object.keys(retired));

  const restores = new Set(parsedOptions.restores || []);
  const roleSources = parsedOptions.roleSources || {};
  for (const route of restores) {
    if (!retiredSet.has(route)) {
      blockers.push(`--restore ${route}: route "${route}" is not a retired member`);
    } else if (!desiredSet.has(route)) {
      blockers.push(`--restore ${route}: route "${route}" is not present in global_config.yaml`);
    }
  }
  for (const route of Object.keys(roleSources)) {
    if (!desiredSet.has(route)) {
      blockers.push(`--role-source ${route}: route "${route}" is not in the desired team`);
    } else if (!appliedSet.has(route) && !retiredSet.has(route)) {
      blockers.push(`--role-source ${route}: route "${route}" has no role conflict`);
    }
  }

  const routes = [...new Set([...desiredSet, ...appliedSet, ...retiredSet])].sort();
  const membersByRoute = new Map(inputs.members.map((member) => [member.route, member]));
  const actions = [];
  const retained = [];
  const actionByRoute = new Map();

  const roleSourceUsed = new Set();

  for (const route of routes) {
    const member = membersByRoute.get(route);
    const appliedRoute = appliedRoutes[route] || null;
    const retiredRecord = retired[route] || null;
    if (member) {
      const image = imageForMemberInPlan(member, imagePlan);
      const hostRaw = readTextIfExists(member.instructionAbs);
      const hostDigestResult = hostRaw === null ? { ok: false, error: 'role file is missing' } : canonicalRoleDigest(hostRaw);
      if (!hostDigestResult.ok) {
        blockers.push(`role file for route ${route} is invalid: ${hostDigestResult.error}`);
        continue;
      }
      const host = { digest: hostDigestResult.digest, role: hostDigestResult.role };
      const desiredSummary = runtimeSummary(member, image);
      const desiredRuntimeHash = computeMemberSpecHash(member, image.imageId ?? `pending:${image.tag}`);

      if (!appliedRoute && retiredRecord) {
        const retainedInfo = retainedDataState(repoRoot, route);
        retained.push({
          route,
          reason: 'retired identity',
          paths: [`members/${route}/workspace`, `members/${route}/data`],
          exists: retainedInfo.exists,
          workspaceExists: fs.existsSync(retainedInfo.workspace),
          dataExists: fs.existsSync(retainedInfo.data),
          hostRoleDigest: retiredRecord.hostRoleDigest ?? null,
          liveRoleDigest: retiredRecord.liveRoleDigest ?? null,
        });
        if (!restores.has(route)) {
          blockers.push(
            `Route ${route} has retained retired state under members/${route}/{{workspace,data}}; add --restore ${route} to reuse this identity or choose a different unused route`,
          );
          actions.push({
            route,
            action: 'restore',
            symbol: '+',
            reason: 'retained data requires --restore',
            retained: true,
            blocked: true,
            needsRestore: true,
          });
          continue;
        }
        if (!retainedInfo.exists || !fs.existsSync(retainedInfo.workspace) || !fs.existsSync(retainedInfo.data)) {
          blockers.push(`--restore ${route}: retained workspace/data directories are incomplete`);
          actions.push({ route, action: 'restore', symbol: '+', reason: 'retained data missing', retained: true, blocked: true });
          continue;
        }
        const taskState = await retainedTasksState(repoRoot, route);
        if (taskState.available && (taskState.queued > 0 || taskState.running > 0)) {
          blockers.push(
            `--restore ${route}: retained state has unfinished tasks (queued ${taskState.queued}, running ${taskState.running})`,
          );
        }
        const roleDecision = describeRoleDecision({
          route,
          desiredHost: host,
          appliedRoute: null,
          retiredRecord,
          roleSource: roleSources[route] || null,
          restoring: true,
        });
        if (
          roleSources[route] &&
          (roleDecision.writeFile || roleDecision.conflict || /override/.test(roleDecision.reason || ''))
        ) {
          roleSourceUsed.add(route);
        }
        if (roleDecision.conflict) blockers.push(roleDecision.conflict);
        const action = {
          route,
          action: 'restore',
          symbol: '+',
          previousApplied: null,
          reason: `restore retained members/${route}/{workspace,data}; role: ${roleDecision.reason}`,
          retained: true,
          retainedData: {
            paths: [`members/${route}/workspace`, `members/${route}/data`],
            liveVerificationPending: true,
          },
          roleDecision,
          hostRoleDigest: host.digest,
          desiredRuntimeHash,
          desiredSummary,
          image,
          member,
          liveVerificationPending: true,
        };
        actionByRoute.set(route, action);
        actions.push(action);
        continue;
      }

      if (!appliedRoute && !retiredRecord) {
        const retainedInfo = retainedDataState(repoRoot, route);
        if (retainedInfo.exists && !retainedInfo.stagedNew) {
          const isEmpty = retainedInfo.files.length === 0;
          if (!isEmpty) {
            blockers.push(
              `Route ${route} has existing unmanaged data under members/${route}; choose a different unused route for a fresh identity`,
            );
            actions.push({ route, action: 'create', symbol: '+', reason: 'existing unmanaged data blocks fresh identity', blocked: true });
            continue;
          }
        }
        const createReasonParts = [];
        if (image.pendingBuild) {
          createReasonParts.push(`build ${image.tag} before apply`);
        } else if (image.pinned) {
          createReasonParts.push(`${image.profile} image already installed`);
        } else {
          createReasonParts.push('resolved image available');
        }
        if (member.dockerEnabled) createReasonParts.push('dedicated engine required');
        if (retainedInfo.exists && retainedInfo.stagedNew) createReasonParts.push('retry preserving staged data');
        const action = {
          route,
          action: 'create',
          symbol: '+',
          previousApplied: null,
          reason: createReasonParts.join('; '),
          hostRoleDigest: host.digest,
          desiredRuntimeHash,
          desiredSummary,
          image,
          member,
          roleDecision: { action: 'none', reason: 'seed from designated role file', expectedLiveDigest: host.digest, writeFile: false, seedNew: true },
        };
        actionByRoute.set(route, action);
        actions.push(action);
        continue;
      }

      if (appliedRoute) {
        const canonicalName = `factory-${route}`;
        const container = typeof docker?.inspectContainer === 'function' ? docker.inspectContainer(canonicalName) : null;
        const allowLegacyUnlabelled = parsedOptions.installerMode === true;
        const ownership = ownershipProblem({
          container,
          expectedRole: 'member',
          expectedRoute: route,
          expectedName: canonicalName,
          installationId,
          appliedRoute,
          allowUnlabelledLegacy: allowLegacyUnlabelled,
        });
        let lifecycle = null;
        let legacyNeedsQuiescence = false;
        let liveRole = null;
        let liveRoleError = null;
        const missingContainerRepair =
          parsedOptions.installerMode === true && !container && appliedRoute !== null;
        if (missingContainerRepair) {
          const baselineLive = appliedRoute.liveRoleDigest || null;
          const baselineHost = appliedRoute.hostRoleDigest || baselineLive || host.digest;
          const syntheticLive = baselineLive
            ? { ok: true, digest: baselineLive, role: null, revision: appliedRoute.liveRevision || null }
            : null;
          const roleDecision = describeRoleDecision({
            route,
            desiredHost: host,
            liveContent: syntheticLive,
            liveRevision: appliedRoute.liveRevision || null,
            appliedRoute: { ...appliedRoute, hostRoleDigest: baselineHost, liveRoleDigest: baselineLive },
            retiredRecord: null,
            roleSource: roleSources[route] || null,
            restoring: false,
          });
          if (roleSources[route] && (roleDecision.writeFile || roleDecision.conflict || /override/.test(roleDecision.reason || ''))) {
            roleSourceUsed.add(route);
          }
          if (roleDecision.conflict) blockers.push(roleDecision.conflict);
          const action = {
            route,
            action: 'create',
            symbol: '+',
            previousApplied: appliedRoute,
            repairExisting: true,
            reason: `recreate missing active container from installer repair${roleDecision.writeFile ? `; role: ${roleDecision.reason}` : ''}`,
            workload: 'missing',
            lifecycle: null,
            roleDecision,
            hostRoleDigest: host.digest,
            liveRoleDigest: baselineLive || host.digest,
            liveRoleRevision: appliedRoute.liveRevision || null,
            desiredRuntimeHash,
            desiredSummary,
            image,
            member,
            containerId: null,
            runtimeChanged: true,
            engineChanged: false,
            legacyNeedsQuiescence: false,
            roleChanged: roleDecision.writeFile === true,
            combined: false,
            blocked: Boolean(roleDecision.conflict),
          };
          actionByRoute.set(route, action);
          actions.push(action);
          continue;
        }
        if (container && !ownership) {
          const response = memberClient ? await memberClient.getLifecycle(route) : null;
          lifecycle = parseLifecyclePayload(response);
          if (!lifecycle && !parsedOptions.allowLegacyQuiescence) {
            liveRoleError = `member route ${route} does not expose the lifecycle protocol; run .factory/install.sh migration`;
          }
          const roleResponse = memberClient ? await memberClient.getRole(route) : null;
          if (roleResponse && roleResponse.ok && roleResponse.json && typeof roleResponse.json.content === 'string') {
            const liveCanonical = canonicalRoleDigest(roleResponse.json.content);
            if (!liveCanonical.ok) {
              liveRoleError = liveCanonical.error;
            } else {
              liveRole = {
                ok: true,
                digest: liveCanonical.digest,
                role: liveCanonical.role,
                revision: roleResponse.json.revision || null,
              };
            }
          } else if (!liveRoleError) {
            liveRoleError = roleResponse && roleResponse.status
              ? `HTTP ${roleResponse.status}`
              : roleResponse?.error || 'member role unavailable';
          }
          if (!lifecycle && parsedOptions.allowLegacyQuiescence && container) {
            const labelsForLegacy = containerLabels(container);
            if (
              labelsForLegacy['factory.managed'] === 'true' &&
              labelsForLegacy['factory.role'] === 'member' &&
              labelsForLegacy['factory.route'] === route
            ) {
              legacyNeedsQuiescence = true;
              liveRoleError = null;
            }
          }
        }
        const runtimeChanged =
          appliedRoute.runtimeFingerprint !== desiredRuntimeHash ||
          appliedRoute.runtimeSummary?.imageTag !== image.tag ||
          (image.imageId && appliedRoute.imageId && appliedRoute.imageId !== image.imageId);
        const previouslyDockerEnabled =
          appliedRoute.runtimeSummary?.dockerAccess === 'isolated' || Boolean(appliedRoute.companion);
        const companionName = member.dockerCompanionName || dockerCompanionNameForRoute(route);
        const companion = typeof docker?.inspectContainer === 'function' ? docker.inspectContainer(companionName) : null;
        let engineChanged = false;
        let desiredCompanionSpecHash = null;
        let engineReason = '';
        if (member.dockerEnabled) {
          const companionImage = imagePlan.companionImage;
          if (companionImage && companionImage.imageId) {
            desiredCompanionSpecHash = computeDockerCompanionSpecHash({
              member,
              imageId: companionImage.imageId,
              imageTag: companionImage.tag,
            });
            const appliedCompanion = appliedRoute.companion || null;
            if (
              !appliedCompanion ||
              appliedCompanion.specHash !== desiredCompanionSpecHash ||
              appliedCompanion.imageId !== companionImage.imageId
            ) {
              engineChanged = true;
              engineReason =
                stableHash(appliedRoute.runtimeSummary?.dockerResources ?? null) !==
                stableHash(desiredSummary.dockerResources ?? null)
                  ? 'Docker engine limits changed'
                  : 'Docker companion image or configuration changed';
            }
          }
        }
        const actualSpec = container ? containerLabels(container)['factory.spec-hash'] : null;
        const actualImage = container ? container.Image : null;
        const mounting = container ? recordedMountMismatch(appliedRoute, container) : null;
        const networkNames = container
          ? new Set(Object.keys((container.NetworkSettings && container.NetworkSettings.Networks) || container.networks || {}))
          : new Set();
        const hasNetworkMetadata = Boolean(
          container &&
            ((container.NetworkSettings && container.NetworkSettings.Networks) || container.networks),
        );
        const running = Boolean(container && container.State && container.State.Running === true);
        const unhealthy = Boolean(container && container.State && container.State.Health && container.State.Health.Status === 'unhealthy');
        let runtimeDiff = [];
        if (runtimeChanged) {
          runtimeDiff = runtimeDiffReasons(appliedRoute.runtimeSummary, desiredSummary);
        }
        const roleDecision = describeRoleDecision({
          route,
          desiredHost: host,
          liveContent: liveRole,
          liveRevision: liveRole ? liveRole.revision : null,
          appliedRoute,
          retiredRecord: null,
          roleSource: roleSources[route] || null,
          restoring: false,
        });
        if (
          roleSources[route] &&
          (roleDecision.writeFile || roleDecision.conflict || /override/.test(roleDecision.reason || ''))
        ) {
          roleSourceUsed.add(route);
        }
        const isAffected = runtimeChanged || roleDecision.writeFile === true || roleDecision.conflict || lifecycle?.state !== 'ready';
        if (ownership) {
          blockers.push(`Route ${route}: ${ownership}`);
        }
        if (!container) {
          blockers.push(`Route ${route}: active container ${canonicalName} is missing; run .factory/install.sh to repair before routine changes`);
        }
        if (container && !ownership) {
          if (appliedRoute.containerId && container.Id !== appliedRoute.containerId && !appliedRoute.legacy) {
            blockers.push(`Route ${route}: container identity differs from last applied state; run .factory/install.sh to repair`);
          }
          if (
            !appliedRoute.legacy &&
            appliedRoute.runtimeFingerprint &&
            actualSpec &&
            actualSpec !== appliedRoute.runtimeFingerprint
          ) {
            blockers.push(`Route ${route}: container runtime labels differ from last applied state; run .factory/install.sh to repair`);
          }
          if (
            !appliedRoute.legacy &&
            appliedRoute.imageId &&
            actualImage &&
            actualImage !== appliedRoute.imageId
          ) {
            blockers.push(`Route ${route}: container image differs from last applied state; run .factory/install.sh to repair`);
          }
          if (mounting) blockers.push(`Route ${route}: ${mounting}; run .factory/install.sh to repair`);
          if (hasNetworkMetadata && !networkNames.has('factory-net')) {
            blockers.push(`Route ${route}: container is not attached to factory-net; run .factory/install.sh to repair`);
          }
          if (member.dockerEnabled) {
            if (previouslyDockerEnabled) {
              const companionOwnership = ownershipProblem({
                container: companion,
                expectedRole: 'docker',
                expectedRoute: route,
                expectedName: companionName,
                installationId,
                appliedRoute: appliedRoute.companion || null,
                allowUnlabelledLegacy: allowLegacyUnlabelled,
              });
              if (companionOwnership) blockers.push(`Route ${route} Docker companion: ${companionOwnership}`);
              if (!companion) {
                blockers.push(`Route ${route}: Docker companion ${companionName} is missing; run .factory/install.sh to repair`);
              } else if (!companionOwnership) {
                if (
                  appliedRoute.companion?.containerId &&
                  companion.Id &&
                  companion.Id !== appliedRoute.companion.containerId
                ) {
                  blockers.push(`Route ${route}: Docker companion identity differs from last applied state; run .factory/install.sh to repair`);
                }
                const companionMount = companionMountMismatch(member, companion);
                if (companionMount) {
                  blockers.push(`Route ${route}: ${companionMount}; run .factory/install.sh to repair`);
                }
                const companionSpec = containerLabels(companion)['factory.spec-hash'];
                if (
                  appliedRoute.companion?.specHash &&
                  companionSpec &&
                  companionSpec !== appliedRoute.companion.specHash
                ) {
                  blockers.push(`Route ${route}: Docker companion configuration differs from last applied state; run .factory/install.sh to repair`);
                }
                if (
                  appliedRoute.companion?.imageId &&
                  companion.Image &&
                  companion.Image !== appliedRoute.companion.imageId
                ) {
                  blockers.push(`Route ${route}: Docker companion image differs from last applied state; run .factory/install.sh to repair`);
                }
                if (hasNetworkMetadata) {
                  const companionNetworks = new Set(Object.keys((companion.NetworkSettings && companion.NetworkSettings.Networks) || companion.networks || {}));
                  if (!companionNetworks.has(member.dockerNetwork)) {
                    blockers.push(`Route ${route}: Docker companion is not attached to ${member.dockerNetwork}; run .factory/install.sh to repair`);
                  }
                }
              }
            } else if (companion) {
              blockers.push(`Route ${route}: Docker companion ${companionName} exists but is not recorded in applied state; run .factory/install.sh to repair`);
            }
          } else if (previouslyDockerEnabled) {
            // Disabling Docker access or changing profiles leaves the old
            // companion in place until replacement cutover cleans it up.
            if (companion) {
              const companionOwnership = ownershipProblem({
                container: companion,
                expectedRole: 'docker',
                expectedRoute: route,
                expectedName: companionName,
                installationId,
                appliedRoute: appliedRoute.companion || null,
                allowUnlabelledLegacy: allowLegacyUnlabelled,
              });
              if (companionOwnership) blockers.push(`Route ${route} Docker companion: ${companionOwnership}`);
              else if (
                appliedRoute.companion?.containerId &&
                companion.Id &&
                companion.Id !== appliedRoute.companion.containerId
              ) {
                blockers.push(`Route ${route}: Docker companion identity differs from last applied state; run .factory/install.sh to repair`);
              } else {
                const companionSpec = containerLabels(companion)['factory.spec-hash'];
                if (
                  appliedRoute.companion?.specHash &&
                  companionSpec &&
                  companionSpec !== appliedRoute.companion.specHash
                ) {
                  blockers.push(`Route ${route}: Docker companion configuration differs from last applied state; run .factory/install.sh to repair`);
                } else if (
                  appliedRoute.companion?.imageId &&
                  companion.Image &&
                  companion.Image !== appliedRoute.companion.imageId
                ) {
                  blockers.push(`Route ${route}: Docker companion image differs from last applied state; run .factory/install.sh to repair`);
                } else {
                  const companionMount = companionMountMismatch(member, companion);
                  if (companionMount) blockers.push(`Route ${route}: ${companionMount}; run .factory/install.sh to repair`);
                }
              }
            } else {
              warnings.push(`Route ${route}: recorded Docker companion ${companionName} is missing and will be cleaned up during replacement`);
            }
          }
          if (!running) {
            if (isAffected) blockers.push(`Route ${route}: container is stopped; run .factory/install.sh to repair before changing it`);
            else warnings.push(`Route ${route}: container is stopped and will be left untouched`);
          }
          if (unhealthy) {
            if (isAffected) blockers.push(`Route ${route}: container health is unhealthy; run .factory/install.sh to repair before changing it`);
            else warnings.push(`Route ${route}: container health is unhealthy and will be left untouched`);
          }
          if (lifecycle && lifecycle.state !== 'ready') {
            if (lifecycle.state === 'draining' || lifecycle.state === 'held') {
              blockers.push(`Route ${route}: member lifecycle is ${lifecycle.state} outside this operation; run .factory/team.sh recover or wait`);
            }
          }
          if (!liveRole && runtimeChanged && !legacyNeedsQuiescence) {
            blockers.push(`Route ${route}: unable to inspect live role before replacing (${liveRoleError || 'unreachable'})`);
          } else if (!lifecycle && isAffected && !legacyNeedsQuiescence) {
            blockers.push(`Route ${route}: ${liveRoleError || 'lifecycle protocol unavailable'}`);
          } else if (!lifecycle && !isAffected && !legacyNeedsQuiescence) {
            warnings.push(`Route ${route}: lifecycle protocol unavailable; run .factory/install.sh migration`);
          } else if (legacyNeedsQuiescence) {
            warnings.push(`Route ${route}: legacy member requires one-time maintenance quiescence before replacement`);
          }
          if (roleDecision.conflict) blockers.push(roleDecision.conflict);
          if (runtimeChanged && (lifecycle?.state === 'draining' || lifecycle?.state === 'held')) {
            // Already blocked above.
          }
          if (runtimeChanged && appliedRoute.legacy) {
            warnings.push(`Route ${route}: legacy container will be recreated to add installation labels`);
          }
        }
        if (roleDecision.action === 'write' && container && !liveRole) {
          blockers.push(`Route ${route}: cannot update role because live role could not be read`);
        }
        const actionName = runtimeChanged || legacyNeedsQuiescence
          ? 'replace'
          : engineChanged
            ? 'replace-engine'
            : roleDecision.writeFile
              ? 'update-role'
              : 'keep';
        const reasonParts = [];
        if (actionName === 'replace') {
          if (legacyNeedsQuiescence) {
            reasonParts.push('legacy member requires maintenance quiescence and lifecycle upgrade');
            if (runtimeDiff && runtimeDiff !== 'runtime configuration changed') reasonParts.push(runtimeDiff);
          } else {
            reasonParts.push(runtimeDiff);
          }
        }
        if (actionName === 'replace' && roleDecision.writeFile) reasonParts.push(`role: ${roleDecision.reason}`);
        if (actionName === 'replace-engine') {
          reasonParts.push(engineReason || 'Docker engine configuration changed');
          if (roleDecision.writeFile) reasonParts.push(`role: ${roleDecision.reason}`);
        }
        if (actionName === 'update-role') reasonParts.push(roleDecision.reason);
        if (actionName === 'keep') {
          reasonParts.push(workloadLabel(lifecycle, container));
          if (roleDecision.reason && roleDecision.reason !== 'role unchanged') {
            reasonParts.push(roleDecision.reason);
          }
        }
        const action = {
          route,
          action: actionName,
          symbol: actionName === 'keep' ? ' ' : '*',
          previousApplied: appliedRoute,
          reason: reasonParts.join('; '),
          workload: workloadLabel(lifecycle, container),
          lifecycle,
          roleDecision,
          hostRoleDigest: host.digest,
          liveRoleDigest: liveRole ? liveRole.digest : null,
          liveRoleRevision: liveRole ? liveRole.revision : null,
          expectedRoleDecision: roleDecision,
          desiredRuntimeHash,
          desiredSummary,
          image,
          member,
          containerId: container?.Id ?? null,
          runtimeChanged,
          engineChanged,
          legacyNeedsQuiescence,
          desiredCompanionSpecHash,
          companionImage: imagePlan.companionImage || null,
          roleChanged: roleDecision.writeFile === true,
          combined: runtimeChanged && roleDecision.writeFile === true,
          blocked: Boolean(ownership) || blockers.some((line) => line.startsWith(`Route ${route}`)),
        };
        actionByRoute.set(route, action);
        actions.push(action);
        continue;
      }
    } else if (appliedRoute) {
      const canonicalName = `factory-${route}`;
      const container = typeof docker?.inspectContainer === 'function' ? docker.inspectContainer(canonicalName) : null;
      const ownership = ownershipProblem({
        container,
        expectedRole: 'member',
        expectedRoute: route,
        expectedName: canonicalName,
        installationId,
        appliedRoute,
      });
      if (ownership) blockers.push(`Route ${route}: ${ownership}`);
      if (!container) {
        blockers.push(`Route ${route}: active container ${canonicalName} is missing; run .factory/install.sh to repair before retiring it`);
        actions.push({ route, action: 'retire', symbol: '-', reason: 'missing container blocks retirement', blocked: true, member: null });
        continue;
      }
      let lifecycle = null;
      if (!ownership && memberClient) {
        const response = await memberClient.getLifecycle(route);
        lifecycle = parseLifecyclePayload(response);
      }
      if (!lifecycle) {
        blockers.push(`Route ${route}: cannot verify lifecycle/drain before retirement; member unreachable or incompatible`);
      } else if (lifecycle.state !== 'ready' && lifecycle.state !== 'draining' && lifecycle.state !== 'held') {
        blockers.push(`Route ${route}: member lifecycle state ${lifecycle.state} cannot be retired directly`);
      }
      if (container && container.State && container.State.Running !== true) {
        blockers.push(`Route ${route}: container is stopped; run .factory/install.sh repair before retiring it`);
      }
      const previousDockerEnabled =
        appliedRoute.runtimeSummary?.dockerAccess === 'isolated' || Boolean(appliedRoute.companion);
      if (previousDockerEnabled) {
        const companionName = dockerCompanionNameForRoute(route);
        const companion = typeof docker?.inspectContainer === 'function' ? docker.inspectContainer(companionName) : null;
        if (companion) {
          const companionOwnership = ownershipProblem({
            container: companion,
            expectedRole: 'docker',
            expectedRoute: route,
            expectedName: companionName,
            installationId,
            appliedRoute: appliedRoute.companion || null,
          });
          if (companionOwnership) blockers.push(`Route ${route} Docker companion: ${companionOwnership}`);
          else if (
            appliedRoute.companion?.containerId &&
            companion.Id &&
            companion.Id !== appliedRoute.companion.containerId
          ) {
            blockers.push(`Route ${route}: Docker companion identity differs from last applied state; run .factory/install.sh to repair`);
          } else {
            const companionSpec = containerLabels(companion)['factory.spec-hash'];
            if (
              appliedRoute.companion?.specHash &&
              companionSpec &&
              companionSpec !== appliedRoute.companion.specHash
            ) {
              blockers.push(`Route ${route}: Docker companion configuration differs from last applied state; run .factory/install.sh to repair`);
            } else if (
              appliedRoute.companion?.imageId &&
              companion.Image &&
              companion.Image !== appliedRoute.companion.imageId
            ) {
              blockers.push(`Route ${route}: Docker companion image differs from last applied state; run .factory/install.sh to repair`);
            }
          }
        } else {
          warnings.push(`Route ${route}: recorded Docker companion ${companionName} is missing and will be cleaned up during retirement`);
        }
      }
      retained.push({
        route,
        reason: 'will retain data after retirement',
        paths: [`members/${route}/workspace`, `members/${route}/data`],
        exists: retainedDataState(repoRoot, route).exists,
      });
      const action = {
        route,
        action: 'retire',
        symbol: '-',
        reason: `retire route; retain members/${route}/{{workspace,data}}`,
        workload: workloadLabel(lifecycle, container),
        lifecycle,
        member: null,
        containerId: container.Id,
        desiredRuntimeHash: null,
        desiredSummary: null,
        blocked: !lifecycle,
      };
      actionByRoute.set(route, action);
      actions.push(action);
      continue;
    } else if (retiredRecord && !restores.has(route)) {
      // Existing retired route not desired: retained data preview only.
      retained.push({
        route,
        reason: 'retired identity retained',
        paths: [`members/${route}/workspace`, `members/${route}/data`],
        exists: retainedDataState(repoRoot, route).exists,
      });
    }
  }

  for (const route of Object.keys(roleSources)) {
    if (!roleSourceUsed.has(route)) {
      blockers.push(`--role-source ${route}: route "${route}" has no role conflict or override to resolve`);
    }
  }

  // Detect unexpected managed resources owned by this installation.
  if (typeof docker?.listManagedContainers === 'function') {
    let managed = [];
    try {
      managed = docker.listManagedContainers() || [];
    } catch (error) {
      warnings.push(`Unable to list managed containers: ${error.message}`);
    }
    const expectedNames = new Set(['factory-nginx', 'factory-ui']);
    for (const member of inputs.members) {
      expectedNames.add(member.name);
      if (member.dockerEnabled) expectedNames.add(member.dockerCompanionName);
    }
    for (const container of managed) {
      const labels = containerLabels(container);
      if (labels['factory.installation'] && labels['factory.installation'] !== installationId) continue;
      const name = String(container.Name || '').replace(/^\//, '');
      if (!name) continue;
      if (name.includes(OPERATION_ROLLBACK_MARKER)) {
        if (
          parsedOptions.installerMode === true &&
          (labels['factory.role'] === 'nginx' || labels['factory.role'] === 'ui') &&
          (labels['factory.installation'] === installationId || labels['factory.installation'] === undefined) &&
          (name.startsWith('factory-nginx--rollback-') || name.startsWith('factory-ui--rollback-'))
        ) {
          continue;
        }
        blockers.push(`Unexpected rollback container ${name}; run .factory/team.sh recover or inspect before applying`);
        continue;
      }
      if (labels['factory.installation'] !== installationId) continue;
      if (labels['factory.role'] === 'member' && !expectedNames.has(name)) {
        const route = labels['factory.route'];
        const validRetireTarget =
          route && appliedRoutes[route] && name === `factory-${route}`;
        if (!validRetireTarget && (!route || !desiredSet.has(route))) {
          blockers.push(`Unexpected managed member container ${name}${route ? ` for route ${route}` : ''}; run .factory/install.sh repair or recover`);
        }
      }
      if (labels['factory.role'] === 'docker') {
        const route = labels['factory.route'];
        const desiredCompanion = route && membersByRoute.get(route)?.dockerEnabled ? membersByRoute.get(route).dockerCompanionName : null;
        const appliedCompanion =
          route && appliedRoutes[route] && (appliedRoutes[route].companion || appliedRoutes[route].runtimeSummary?.dockerAccess === 'isolated')
            ? dockerCompanionNameForRoute(route)
            : null;
        const expectedCompanion = desiredCompanion || appliedCompanion;
        if (!expectedCompanion || name !== expectedCompanion) {
          blockers.push(`Unexpected managed Docker companion ${name}${route ? ` for route ${route}` : ''}`);
        }
      }
    }
  }

  // Shared services inspection.
  const shared = {};
  if (docker) {
    for (const [service, containerName, role] of [
      ['gateway', 'factory-nginx', 'nginx'],
      ['dashboard', 'factory-ui', 'ui'],
    ]) {
      let info = null;
      try {
        info = docker.inspectContainer(containerName);
      } catch (error) {
        warnings.push(`Unable to inspect ${service} container: ${error.message}`);
      }
      if (!info) {
        blockers.push(`Shared ${service} container ${containerName} is missing; run .factory/install.sh to repair`);
      } else {
        const problem = ownershipProblem({
          container: info,
          expectedRole: role,
          expectedName: containerName,
          installationId,
          allowUnlabelledLegacy: parsedOptions.installerMode === true,
        });
        if (problem) blockers.push(`Shared ${service}: ${problem}`);
        if (info.State && info.State.Running !== true) {
          blockers.push(`Shared ${service} container ${containerName} is stopped; run .factory/install.sh to repair`);
        }
        if (service === 'gateway') {
          const mounts = normalizeMounts(info);
          if (mounts) {
            const expectedSource = path.resolve(repoRoot, 'nginx', 'conf.d');
            const actual = mounts.get('/etc/nginx/conf.d');
            if (!actual || actual.source !== expectedSource || actual.mode !== 'ro') {
              blockers.push(
                `Shared gateway container ${containerName} does not mount nginx/conf.d as read-only /etc/nginx/conf.d; run .factory/install.sh migration`,
              );
            }
          }
        }
      }
    }
  }

  const activeDesiredBefore = new Set(Object.keys(appliedRoutes));
  const desiredSetFinal = desiredSet;
  const routeSetChanged =
    [...desiredSetFinal].some((route) => !activeDesiredBefore.has(route)) ||
    [...activeDesiredBefore].some((route) => !desiredSetFinal.has(route));
  const replacementRoutes = actions.filter((action) => action.action === 'replace' || action.action === 'restore').map((action) => action.route);
  const repairRoutes = actions.filter((action) => action.repairExisting === true).map((action) => action.route);
  const engineRoutes = actions.filter((action) => action.action === 'replace-engine').map((action) => action.route);
  const retirementRoutes = actions.filter((action) => action.action === 'retire').map((action) => action.route);
  const creationRoutes = actions.filter((action) => action.action === 'create').map((action) => action.route);
  const roleUpdateRoutes = actions.filter((action) => action.action === 'update-role' || action.combined || (action.action === 'replace-engine' && action.roleChanged)).map((action) => action.route);

  const currentGeneration = applied.generation || 0;
  const nextGeneration = currentGeneration + 1;
  const desiredWorkflowYaml = generateManagedWorkflowYaml(repoRoot, flowDefinition);
  // Compare generated outputs using the committed generation so a no-op plan
  // produces byte-identical files. The next generation is written only on apply.
  const comparisonMembersMap = generateMembersMapYaml(inputs, {
    generation: currentGeneration,
    workflowFile: appliedWorkflowRelativePath(Math.max(1, currentGeneration)),
  });
  const comparisonNginxConfig = generateNginxConfig(inputs.members, { generation: currentGeneration });
  const uiSnapshot = buildUiSnapshot(inputs, flowDefinition);
  const comparisonHashes = {
    workflowYaml: sha256(desiredWorkflowYaml),
    membersMap: sha256(comparisonMembersMap),
    nginxConfig: sha256(comparisonNginxConfig),
    uiSnapshotHash: uiSnapshot.snapshotHash,
  };
  const desiredMembersMap = generateMembersMapYaml(inputs, {
    generation: nextGeneration,
    workflowFile: appliedWorkflowRelativePath(nextGeneration),
  });
  const desiredNginxConfig = generateNginxConfig(inputs.members, { generation: nextGeneration });
  const desiredOutputs = {
    workflowYaml: desiredWorkflowYaml,
    workflowRelativePath: appliedWorkflowRelativePath(nextGeneration),
    membersMap: desiredMembersMap,
    nginxConfig: desiredNginxConfig,
    uiSnapshot,
    hashes: comparisonHashes,
  };

  const appliedOutputs = applied.outputs || {};
  const actualOutputIssues = inspectPublishedOutputs(repoRoot, applied);
  const actualManagerIssue = actualOutputIssues.manager.length > 0 ? actualOutputIssues.manager.join('; ') : null;
  const actualGatewayIssue = actualOutputIssues.gateway.length > 0 ? actualOutputIssues.gateway.join('; ') : null;
  const actualDashboardIssue = actualOutputIssues.dashboard.length > 0 ? actualOutputIssues.dashboard.join('; ') : null;
  const gatewayNeedsReload =
    routeSetChanged ||
    replacementRoutes.length > 0 ||
    repairRoutes.length > 0 ||
    engineRoutes.length > 0 ||
    retirementRoutes.length > 0 ||
    appliedOutputs.nginxConfigHash !== comparisonHashes.nginxConfig ||
    Boolean(actualGatewayIssue);
  const managerNeedsRefresh =
    routeSetChanged ||
    replacementRoutes.length > 0 ||
    repairRoutes.length > 0 ||
    engineRoutes.length > 0 ||
    retirementRoutes.length > 0 ||
    creationRoutes.length > 0 ||
    roleUpdateRoutes.length > 0 ||
    sharedDiff.length > 0 ||
    appliedOutputs.membersMapHash !== comparisonHashes.membersMap ||
    appliedOutputs.workflowHash !== comparisonHashes.workflowYaml ||
    Boolean(actualManagerIssue);
  const sharedChangesDashboard = sharedDiff.some((entry) =>
    ['uiSourceFingerprint', 'uiUserHash', 'uiPassHash', 'apiTokenHash', 'reviewKeyHash', 'trainingUiKeyHash'].includes(entry.key),
  );
  const dashboardNeedsRefresh =
    routeSetChanged ||
    sharedChangesDashboard ||
    appliedOutputs.uiSnapshotHash !== comparisonHashes.uiSnapshotHash ||
    appliedOutputs.workflowHash !== comparisonHashes.workflowYaml ||
    replacementRoutes.length > 0 ||
    repairRoutes.length > 0 ||
    engineRoutes.length > 0 ||
    retirementRoutes.length > 0 ||
    creationRoutes.length > 0 ||
    roleUpdateRoutes.length > 0 ||
    Boolean(actualDashboardIssue);

  if (gatewayNeedsReload) {
    const reasons = [];
    const added = [...desiredSetFinal].filter((route) => !activeDesiredBefore.has(route)).sort();
    const removed = [...activeDesiredBefore].filter((route) => !desiredSetFinal.has(route)).sort();
    const replacedSet = new Set(replacementRoutes);
    if (added.length > 0) reasons.push(`add ${added.map((route) => `/v1/${route}/`).join(', ')}`);
    if (removed.length > 0) reasons.push(`remove ${removed.map((route) => `/v1/${route}/`).join(', ')}`);
    const reloaded = [...replacedSet].sort();
    if (reloaded.length > 0) reasons.push(`replace upstream ${reloaded.map((route) => `/v1/${route}/`).join(', ')}`);
    if (repairRoutes.length > 0) reasons.push(`restore upstream ${repairRoutes.map((route) => `/v1/${route}/`).join(', ')}`);
    if (engineRoutes.length > 0) reasons.push(`maintenance ${engineRoutes.map((route) => `/v1/${route}/`).join(', ')}`);
    if (actualGatewayIssue) reasons.push(`repair published gateway config (${actualGatewayIssue})`);
    if (reasons.length === 0) reasons.push('reload generated gateway configuration');
    shared.gateway = { action: 'reload', reason: reasons.join('; ') };
  }
  if (managerNeedsRefresh) {
    const reasons = [];
    const added = [...desiredSetFinal].filter((route) => !activeDesiredBefore.has(route)).sort();
    const removed = [...activeDesiredBefore].filter((route) => !desiredSetFinal.has(route)).sort();
    for (const route of added) reasons.push(`add ${route} to members-map.yaml`);
    for (const route of removed) reasons.push(`remove ${route} from members-map.yaml`);
    const changed = [...desiredSetFinal]
      .filter((route) => activeDesiredBefore.has(route))
      .filter((route) => {
        const action = actionByRoute.get(route);
        return action && (action.runtimeChanged || action.action === 'restore');
      })
      .sort();
    for (const route of changed) reasons.push(`update ${route} in members-map.yaml`);
    if (appliedOutputs.workflowHash !== comparisonHashes.workflowYaml) {
      reasons.push(`publish ${appliedWorkflowRelativePath(nextGeneration)}`);
    }
    if (actualManagerIssue) reasons.push(`repair published manager files (${actualManagerIssue})`);
    if (reasons.length === 0) reasons.push(`publish generation ${nextGeneration} manager files`);
    else if (!reasons.some((line) => line.includes('members-map.yaml'))) {
      reasons.push(`publish generation ${nextGeneration} members-map.yaml and ${appliedWorkflowRelativePath(nextGeneration)}`);
    }
    shared.manager = { action: 'refresh', reason: reasons.join('; ') };
  }
  if (dashboardNeedsRefresh) {
    const reasons = [];
    const added = [...desiredSetFinal].filter((route) => !activeDesiredBefore.has(route)).sort();
    const removed = [...activeDesiredBefore].filter((route) => !desiredSetFinal.has(route)).sort();
    if (added.length > 0) reasons.push(`add ${added.join(', ')} to Members and Lessons`);
    if (removed.length > 0) reasons.push(`remove ${removed.join(', ')} from Members and Lessons`);
    const changed = [...desiredSetFinal]
      .filter((route) => activeDesiredBefore.has(route))
      .filter((route) => {
        const action = actionByRoute.get(route);
        return action && (action.runtimeChanged || action.engineChanged || action.roleChanged || action.action === 'restore');
      })
      .sort();
    for (const route of changed) reasons.push(`refresh ${route} in Members and Lessons`);
    if (appliedOutputs.workflowHash !== comparisonHashes.workflowYaml) reasons.push('refresh flow snapshot');
    if (actualDashboardIssue) reasons.push(`repair published UI snapshot (${actualDashboardIssue})`);
    if (reasons.length === 0) reasons.push('refresh UI snapshot generation');
    shared.dashboard = { action: 'refresh', reason: reasons.join('; ') };
  }

  const changingActions = actions.filter((action) => action.action !== 'keep' || action.roleChanged || action.liveVerificationPending);
  const noChanges =
    blockers.length === 0 &&
    sharedDiff.length === 0 &&
    changingActions.length === 0 &&
    !gatewayNeedsReload &&
    !managerNeedsRefresh &&
    !dashboardNeedsRefresh &&
    comparisonHashes.workflowYaml === appliedOutputs.workflowHash &&
    comparisonHashes.membersMap === appliedOutputs.membersMapHash &&
    comparisonHashes.nginxConfig === appliedOutputs.nginxConfigHash &&
    comparisonHashes.uiSnapshotHash === appliedOutputs.uiSnapshotHash &&
    !actualManagerIssue &&
    !actualGatewayIssue &&
    !actualDashboardIssue;

  const sortedActions = [...actions].sort((a, b) => (a.route < b.route ? -1 : a.route > b.route ? 1 : 0));
  const ok = blockers.length === 0;
  const priorGeneration = applied.generation || 0;
  return {
    ok,
    exitCode: ok ? 0 : 2,
    noChanges,
    blockers,
    warnings,
    actions: sortedActions,
    actionByRoute,
    shared,
    retained,
    options: parsedOptions,
    drainTimeoutLine: parsedOptions.drainTimeoutExplicit ? `Drain timeout: ${parsedOptions.drainTimeout}s` : null,
    applied,
    inputs,
    flowDefinition,
    installationId,
    reviewKey,
    trainingKeys,
    desiredShared,
    sharedDiff,
    imagePlan,
    images: imagePlan.images,
    requiresBuild: imagePlan.requiresBuild,
    companionImage: imagePlan.companionImage,
    desiredOutputs,
    desiredRoutes: [...desiredRootRoutes(inputs)],
    plannedRoutes: inputs.members,
    replacementRoutes,
    repairRoutes,
    engineRoutes,
    retirementRoutes,
    creationRoutes,
    roleUpdateRoutes,
    gatewayNeedsReload,
    managerNeedsRefresh,
    dashboardNeedsRefresh,
    generation: { current: priorGeneration, next: nextGeneration },
    inputFingerprint: computeInputFingerprint(repoRoot, inputs, flowDefinition, parsedOptions),
    repoRoot,
  };
}

function desiredRootRoutes(inputs) {
  return inputs.members.map((member) => member.route);
}

function readInstallationIdRequired(repoRoot) {
  const file = installationIdPath(repoRoot);
  if (!fs.existsSync(file)) {
    throw new InstallError('Installation identity is missing; run .factory/install.sh to migrate this installation');
  }
  const raw = fs.readFileSync(file, 'utf8').trim();
  if (!/^[a-f0-9]{32}$/.test(raw)) throw new InstallError('Invalid installation identity');
  return raw;
}

export function formatPlan(plan) {
  const lines = [];
  if (plan.generation) {
    lines.push(`Team plan (generation ${plan.generation.current} -> ${plan.generation.next}):`);
  }
  const rows = Array.isArray(plan.actions) ? plan.actions : [];
  const width = rows.reduce((max, row) => Math.max(max, row.route.length), 0);
  for (const row of rows) {
    const actionLabel = row.action.padEnd(12);
    lines.push(`${row.symbol || ' '} ${row.route.padEnd(width)}  ${actionLabel} ${row.reason || ''}`.trimEnd());
  }
  for (const [service, info] of Object.entries(plan.shared || {})) {
    const label = service === 'gateway' ? 'gateway' : service === 'manager' ? 'manager' : 'dashboard';
    lines.push(`  ${label.padEnd(width)}  ${String(info.action).padEnd(12)} ${info.reason || ''}`.trimEnd());
  }
  for (const entry of plan.retained || []) {
    const paths = (entry.paths || []).join(', ');
    if (
      entry.reason === 'retired identity retained' ||
      entry.reason === 'retired identity' ||
      entry.reason === 'will retain data after retirement'
    ) {
      lines.push(`  retained ${entry.route}: ${paths}${entry.exists === false ? ' (missing)' : ''}`);
    }
  }
  if (plan.drainTimeoutLine) lines.push(plan.drainTimeoutLine);
  for (const warning of plan.warnings || []) lines.push(`WARN: ${warning}`);
  for (const blocker of plan.blockers || []) lines.push(`BLOCKED: ${blocker}`);
  if (plan.ok && plan.noChanges) lines.push('No changes.');
  else if (plan.ok) {
    lines.push(`Plan ready: generation ${plan.generation.next}. Run .factory/team.sh apply to execute.`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatRetainedSections(plan) {
  const lines = [];
  for (const entry of plan.retained || []) {
    lines.push(`${entry.route}: ${entry.reason} (${(entry.paths || []).join(', ')})`);
  }
  return lines;
}
