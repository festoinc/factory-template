import fs from 'node:fs';
import path from 'node:path';

import { computeMemberSpecHash, deriveReviewCredentials, deriveTrainingCredentials } from './config.mjs';
import { InstallError } from './errors.mjs';
import { parseContainerMounts, verifyExistingInstallationResources, verifyRouteNetworkForCompanion } from './ownership.mjs';
import { readInstallationId, runtimeFile, stableHash, writePrivateFile } from './state.mjs';

function fingerprint(inputs) {
  const flow = path.join(inputs.repoRoot, 'flow.yaml');
  return stableHash([
    inputs.members.map(m => [computeMemberSpecHash(m, ''), m.instructionSha256, m.dockerResources]),
    inputs.uiUser, inputs.uiPass, fs.existsSync(flow) ? fs.readFileSync(flow, 'utf8') : null,
  ]);
}

// Pre-training first-install checkpoints did not include the training
// verification hashes in their fingerprint. Accept those legacy checkpoints so
// an explicit install/upgrade can add the new keys and finish the retry,
// while still rejecting real input changes.
function legacyTrainingFingerprint(inputs) {
  const legacyInputs = {
    ...inputs,
    members: inputs.members.map((member) => {
      const env = { ...(member.env || {}) };
      delete env.TRAINING_MANAGER_HASH;
      delete env.TRAINING_UI_HASH;
      return { ...member, env };
    }),
  };
  return fingerprint(legacyInputs);
}

// Only a first install can have an incomplete bootstrap. A legacy installation
// has a published map instead. Never infer ownership from a container name.
export function inspectBootstrap(repoRoot, docker, inputs) {
  const file = runtimeFile(repoRoot, 'bootstrap.json');
  if (fs.existsSync(runtimeFile(repoRoot, 'applied.json')) ||
      fs.existsSync(runtimeFile(repoRoot, 'pending.json'))) return null;
  const installationId = readInstallationId(repoRoot);
  const hasCheckpoint = fs.existsSync(file);
  const saved = hasCheckpoint ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  if (hasCheckpoint && (!installationId || saved?.installationId !== installationId || saved.schemaVersion !== 1)) {
    throw new InstallError('Cannot resume first install. Bootstrap identity or version does not match.');
  }
  if (!installationId) return null;
  const network = docker.inspectNetwork('factory-net');
  if (!saved) {
    // c271d72 could exit at the member health gate before writing the map.
    if (fs.existsSync(path.join(repoRoot, 'members-map.yaml')) ||
        docker.inspectContainer('factory-nginx') || docker.inspectContainer('factory-ui') ||
        network?.Labels?.['factory.installation'] !== installationId) return null;
  }
  if (!deriveReviewCredentials(inputs)) {
    throw new InstallError('Cannot resume first install without the original lesson review key.');
  }
  // Training keys may be absent in a pre-training checkpoint; the installer
  // creates them during the resumed run.
  deriveTrainingCredentials(inputs);
  if (
    saved &&
    saved.fingerprint !== fingerprint(inputs) &&
    saved.fingerprint !== legacyTrainingFingerprint(inputs)
  ) {
    throw new InstallError('First-install inputs changed. Restore the original inputs, retry .factory/install.sh and then use team.sh for changes.');
  }
  if (!network && !saved?.networkId) return null;
  const { errors, containers } = verifyExistingInstallationResources({
    repoRoot, docker, inputs, installationId, applied: { routes: saved?.routes, services: saved?.services },
  });
  for (const group of Object.values(containers)) {
    for (const { container, legacy } of Object.values(group)) {
      if (legacy) errors.push(`${container.Name} has no installation label`);
    }
  }
  if (saved?.networkId && saved.networkId !== network?.Id) errors.push('factory-net identity changed');
  const expected = new Set(['factory-nginx', 'factory-ui']);
  const pins = new Map();
  for (const member of inputs.members) {
    expected.add(member.name);
    if (member.dockerEnabled) {
      expected.add(member.dockerCompanionName);
      if (docker.inspectNetwork(member.dockerNetwork)) {
        verifyRouteNetworkForCompanion({ docker, route: member.route, installationId, legacyAllowed: false, errors });
      }
    }
    const container = containers.members[member.route]?.container;
    if (!container) continue;
    const mounts = parseContainerMounts(container);
    if (mounts?.size !== member.mounts.length || member.mounts.some(({ target, source, mode }) => {
      const actual = mounts.get(target);
      return !actual || path.resolve(actual.source) !== path.resolve(source) || actual.rw !== (mode === 'rw');
    })) errors.push(`${member.name} mounts do not match the first-install configuration`);
    const labels = container.Config?.Labels || {};
    if (!container.Image || labels['factory.image'] !== container.Image ||
        labels['factory.spec-hash'] !== computeMemberSpecHash(member, container.Image)) {
      errors.push(`${member.name} no longer matches the original runtime`);
    }
    const pinned = pins.get(member.imageKey);
    if (pinned && pinned !== container.Image) errors.push(`inconsistent images for ${member.imageKey}`);
    pins.set(member.imageKey, container.Image);
  }
  for (const container of docker.listManagedContainers({ installationId })) {
    if (container.Config?.Labels?.['factory.installation'] === installationId &&
        !expected.has(String(container.Name).replace(/^\//, ''))) {
      errors.push(`unexpected container ${container.Name}`);
    }
  }
  if (errors.length) throw new InstallError(`Cannot safely resume first install. ${errors.join('. ')}`);
  return { installationId, pins, containers };
}

export function recordBootstrap(repoRoot, docker, inputs, installationId) {
  const id = name => docker.inspectContainer(name)?.Id;
  const routes = Object.fromEntries(inputs.members.map(m => [m.route, {
    containerId: id(m.name),
    companion: m.dockerEnabled ? { containerId: id(m.dockerCompanionName) } : null,
  }]));
  const state = {
    schemaVersion: 1, installationId, fingerprint: fingerprint(inputs), routes,
    networkId: docker.inspectNetwork('factory-net')?.Id,
    services: {
      gateway: { containerId: id('factory-nginx') },
      dashboard: { containerId: id('factory-ui') },
    },
  };
  writePrivateFile(runtimeFile(repoRoot, 'bootstrap.json'), JSON.stringify(state));
}
