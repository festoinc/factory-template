import fs from 'node:fs';
import path from 'node:path';

import { loadAndValidateInputs, readReviewKey, readTrainingManagerKey, readTrainingUiKey } from './config.mjs';
import { DOCKER_COMPANION_IMAGE } from './docker-constants.mjs';
import { ConfigError, InstallError } from './errors.mjs';
import { canonicalRoleDigest } from './role.mjs';
import { MemberClient } from './member-client.mjs';
import { inspectLock, loadAppliedState, loadPendingState } from './state.mjs';
import { containerLabels, validateFlowForTeam } from './plan.mjs';
import { verifyExistingInstallationResources } from './ownership.mjs';
import { loadFlowDefinition } from './ui.mjs';

function sha256(value) {
  // Kept local to avoid importing node:crypto twice in this small planner.
  return value;
}

function normalizeMounts(container) {
  if (!container) return null;
  const result = new Map();
  let found = false;
  if (Array.isArray(container.Mounts)) {
    found = true;
    for (const mount of container.Mounts) {
      if (mount && mount.Source && mount.Destination) {
        result.set(mount.Destination, {
          source: path.resolve(mount.Source),
          mode: mount.RW === false ? 'ro' : 'rw',
        });
      }
    }
  }
  if (!found && Array.isArray(container.mounts)) {
    found = true;
    for (const mount of container.mounts) {
      if (typeof mount !== 'string') continue;
      const parts = mount.split(':');
      if (parts.length >= 2) result.set(parts[1], { source: path.resolve(parts[0]), mode: parts[2] || 'rw' });
    }
  }
  if (!found && container.HostConfig && Array.isArray(container.HostConfig.Binds)) {
    found = true;
    for (const bind of container.HostConfig.Binds) {
      if (typeof bind !== 'string') continue;
      const parts = bind.split(':');
      if (parts.length >= 2) result.set(parts[1], { source: path.resolve(parts[0]), mode: parts[2] || 'rw' });
    }
  }
  return found ? result : null;
}

function mountsMatch(container, expected) {
  const actual = normalizeMounts(container);
  if (actual === null) return true;
  if (actual.size !== expected.length) return false;
  for (const mount of expected) {
    const found = actual.get(mount.target);
    if (!found) return false;
    if (found.source !== path.resolve(mount.source)) return false;
    if (found.mode !== (mount.mode || 'rw')) return false;
  }
  return true;
}

function inspectImageReadOnly(docker, ref) {
  if (!docker) return null;
  if (typeof docker.inspectImage === 'function') {
    try {
      const info = docker.inspectImage(ref);
      return typeof info === 'string' ? info.trim() : info && (info.Id || info.id) || null;
    } catch {
      return null;
    }
  }
  if (typeof docker.imageId === 'function') {
    try {
      return docker.imageId(ref) || null;
    } catch {
      return null;
    }
  }
  return null;
}

export async function planInstallationMigration({
  repoRoot,
  docker,
  options = {},
  memberClient = null,
  inputs: inputsOverride = null,
}) {
  const blockers = [];
  const warnings = [];
  const actions = [];
  let inputs;
  let flowDefinition;
  try {
    inputs = inputsOverride || loadAndValidateInputs(repoRoot);
    flowDefinition = loadFlowDefinition(repoRoot);
    const flowBlockers = validateFlowForTeam(flowDefinition, inputs.members.map((m) => m.route));
    blockers.push(...flowBlockers);
  } catch (error) {
    return {
      ok: false,
      exitCode: 2,
      blockers: [error.message],
      warnings,
      actions,
      text: `Install migration plan blocked:\n${error.message}\n`,
    };
  }
  for (const error of options.errors || []) blockers.push(error);
  const pending = (() => {
    try { return loadPendingState(repoRoot); } catch (error) { blockers.push(error.message); return null; }
  })();
  if (pending) blockers.push(`Pending operation ${pending.operationId}; run .factory/team.sh recover first`);
  const lock = inspectLock(repoRoot);
  if (lock.active && !options.lockHeld) blockers.push(`Another factory writer is active (${lock.info?.owner || 'unknown'}); wait for it to finish`);

  let applied = null;
  try {
    applied = loadAppliedState(repoRoot, { required: false });
  } catch (error) {
    blockers.push(error.message);
  }
  const installationId = applied?.installationId || null;
  const ownership = verifyExistingInstallationResources({
    repoRoot,
    docker,
    inputs,
    applied,
    installationId,
  });
  blockers.push(...ownership.errors);
  const reviewKey = readReviewKey(repoRoot);
  if (!reviewKey) warnings.push('Lesson review key will be created during installation');
  if (!readTrainingManagerKey(repoRoot)) warnings.push('Training manager key will be created during installation');
  if (!readTrainingUiKey(repoRoot)) warnings.push('Training UI key will be created during installation');

  if (!memberClient) memberClient = new MemberClient({ token: inputs.memberApiToken, docker });
  const roleSources = options.roleSources || {};
  const desiredRoutes = new Set(inputs.members.map((member) => member.route));
  let memberRestarts = 0;
  let roleConflicts = 0;

  for (const member of inputs.members) {
    const container = typeof docker.inspectContainer === 'function' ? docker.inspectContainer(member.name) : null;
    const hostRaw = fs.readFileSync(member.instructionAbs, 'utf8');
    const hostCanonical = canonicalRoleDigest(hostRaw);
    if (!hostCanonical.ok) {
      blockers.push(`Route ${member.route}: ${hostCanonical.error}`);
      continue;
    }
    if (!container) {
      actions.push({
        route: member.route,
        action: 'create',
        reason: 'member container missing; install will create it',
        restart: true,
      });
      memberRestarts += 1;
      continue;
    }
    const labels = containerLabels(container);
    const owned =
      labels['factory.managed'] === 'true' &&
      labels['factory.role'] === 'member' &&
      labels['factory.route'] === member.route &&
      (!installationId || !labels['factory.installation'] || labels['factory.installation'] === installationId);
    if (!owned) {
      blockers.push(`Route ${member.route}: container ${member.name} is foreign or owned by another installation`);
      actions.push({ route: member.route, action: 'blocked', reason: 'foreign container', restart: false });
      continue;
    }
    const reasons = [];
    if (labels['factory.image-profile'] && labels['factory.image-profile'] !== member.imageProfile) reasons.push('image profile changed');
    if (!mountsMatch(container, member.mounts)) reasons.push('bind mounts changed');
    if (labels['factory.docker-access'] && labels['factory.docker-access'] !== (member.dockerAccess || 'disabled')) {
      reasons.push('Docker access changed');
    }
    const running = Boolean(container.State && container.State.Running === true);
    if (!running) reasons.push('container stopped');
    // A container without the lifecycle protocol needs the new member image and must restart.
    const lifecycleResponse = await memberClient.getLifecycle(member.route);
    if (!lifecycleResponse || !lifecycleResponse.ok) {
      reasons.push('member lifecycle protocol image upgrade required');
    }
    // Role conflict baseline from applied state or live document.
    let liveContent = null;
    const roleResponse = await memberClient.getRole(member.route);
    if (roleResponse && roleResponse.ok && roleResponse.json && typeof roleResponse.json.content === 'string') {
      liveContent = roleResponse.json.content;
    }
    if (liveContent !== null) {
      const liveCanonical = canonicalRoleDigest(liveContent);
      const previous = applied?.routes?.[member.route];
      const baselineHost = previous?.hostRoleDigest || null;
      const baselineLive = previous?.liveRoleDigest || null;
      const hasBaseline = typeof baselineHost === 'string' && typeof baselineLive === 'string';
      const differs = liveCanonical.ok && liveCanonical.digest !== hostCanonical.digest;
      const override = liveCanonical.ok && (hasBaseline ? liveCanonical.digest !== baselineHost : differs);
      const hostChanged = !hasBaseline || hostCanonical.digest !== baselineHost;
      if (differs && (!hasBaseline || (hostChanged && override))) {
        if (!roleSources[member.route]) {
          roleConflicts += 1;
          reasons.push(`role conflict: pass --role-source ${member.route}=file or --role-source ${member.route}=live`);
          blockers.push(`Route ${member.route}: host and live roles differ; pass --role-source ${member.route}=file or --role-source ${member.route}=live`);
        }
      }
    }
    // Legacy identity: keep the container if effective configuration matches and image is current.
    if (labels['factory.installation'] !== installationId && reasons.length === 0) {
      warnings.push(`Route ${member.route}: legacy container ${container.Id} will be adopted and recorded without recreation`);
    }
    if (reasons.length > 0) {
      memberRestarts += 1;
      actions.push({ route: member.route, action: 'replace', reason: reasons.join('; '), restart: true, legacy: !labels['factory.installation'] });
    } else {
      actions.push({ route: member.route, action: 'keep', reason: running ? 'verified legacy/current container' : 'stopped (will start)', restart: false });
    }
  }

  for (const route of Object.keys(roleSources)) {
    if (!desiredRoutes.has(route)) blockers.push(`--role-source ${route}: route not in desired team`);
  }
  const retired = applied?.retired || {};
  for (const route of options.restores || []) {
    if (!retired[route]) blockers.push(`--restore ${route}: route is not recorded as retired`);
    if (!desiredRoutes.has(route)) blockers.push(`--restore ${route}: route is not in global_config.yaml`);
  }

  // Gateway and UI migration status.
  const nginx = typeof docker.inspectContainer === 'function' ? docker.inspectContainer('factory-nginx') : null;
  if (!nginx) {
    actions.push({ service: 'gateway', action: 'create', reason: 'gateway container missing', downtime: true });
  } else {
    const labels = containerLabels(nginx);
    const owned = labels['factory.managed'] === 'true' && labels['factory.role'] === 'nginx' && (!installationId || !labels['factory.installation'] || labels['factory.installation'] === installationId);
    if (!owned) blockers.push('Shared gateway container is foreign or owned by another installation');
    const mounts = normalizeMounts(nginx);
    const expectedDir = path.resolve(repoRoot, 'nginx', 'conf.d');
    const actual = mounts ? mounts.get('/etc/nginx/conf.d') : null;
    const dirMountReady = !mounts || (actual && actual.source === expectedDir && actual.mode === 'ro');
    const installationLabelCurrent = !installationId || labels['factory.installation'] === installationId;
    if (!dirMountReady) {
      actions.push({
        service: 'gateway',
        action: 'restart',
        reason: 'switch gateway to read-only nginx/conf.d directory mount (one-time maintenance)',
        downtime: true,
      });
    } else if (!installationLabelCurrent) {
      actions.push({
        service: 'gateway',
        action: 'restart',
        reason: 'adopt gateway container with installation identity label',
        downtime: true,
      });
    } else if (!(nginx.State && nginx.State.Running === true)) {
      actions.push({ service: 'gateway', action: 'start', reason: 'gateway stopped', downtime: true });
    } else {
      actions.push({ service: 'gateway', action: 'keep', reason: 'directory config mount ready' });
    }
  }
  const ui = typeof docker.inspectContainer === 'function' ? docker.inspectContainer('factory-ui') : null;
  if (!ui) {
    actions.push({ service: 'dashboard', action: 'create', reason: 'UI container missing', restart: true });
  } else {
    const labels = containerLabels(ui);
    const owned = labels['factory.managed'] === 'true' && labels['factory.role'] === 'ui' && (!installationId || !labels['factory.installation'] || labels['factory.installation'] === installationId);
    if (!owned) blockers.push('Shared UI container is foreign or owned by another installation');
    const currentUiImageId = inspectImageReadOnly(docker, 'factory-ui:local');
    const uiCurrent =
      owned &&
      labels['factory.installation'] === installationId &&
      currentUiImageId &&
      ui.Image === currentUiImageId &&
      ui.State &&
      ui.State.Running === true;
    if (uiCurrent) {
      actions.push({ service: 'dashboard', action: 'keep', reason: 'UI container matches local image' });
    } else {
      actions.push({ service: 'dashboard', action: 'restart', reason: 'upgrade UI for live snapshot generations', restart: true });
    }
  }

  const downtime = actions.some((entry) => entry.downtime) || memberRestarts > 0;
  if (memberRestarts > 0) {
    warnings.push(
      `One-time migration maintenance window required: pause gateway submissions, let in-flight member work finish (queued and running must reach zero), then upgrade ${memberRestarts} member container(s). Never force-remove an active legacy worker.`,
    );
  }
  if (options.roleSources && (options.restores || []).length > 0) {
    // validated above
  }
  const lines = ['Install migration plan:'];
  for (const action of actions) {
    const name = action.route || action.service;
    lines.push(`  ${String(name).padEnd(14)} ${String(action.action).padEnd(8)} ${action.reason}`);
  }
  for (const warning of warnings) lines.push(`WARN: ${warning}`);
  for (const blocker of blockers) lines.push(`BLOCKED: ${blocker}`);
  lines.push(`Potential downtime: ${downtime ? 'yes (one-time maintenance window)' : 'no'}`);
  if (blockers.length === 0 && actions.every((entry) => entry.action === 'keep')) {
    lines.push('No migration changes required.');
  } else if (blockers.length === 0) {
    lines.push('Run .factory/install.sh to apply this migration.');
  }
  const text = `${lines.join('\n')}\n`;
  return {
    ok: blockers.length === 0,
    exitCode: blockers.length === 0 ? 0 : 2,
    actions,
    blockers,
    warnings,
    downtime,
    text,
  };
}
