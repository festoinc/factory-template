import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

import { MEMBER_DOCKER_SOCKET_DIR } from './config.mjs';

const ROUTE_RE = /^[a-z0-9][a-z0-9-]*$/;
const INSTALLATION_ID_RE = /^[a-f0-9]{32}$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonicalPath(target) {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function parseContainerMounts(container) {
  if (!container) return null;
  const mounts = new Map();
  let found = false;
  if (Array.isArray(container.Mounts)) {
    found = true;
    for (const mount of container.Mounts) {
      if (!mount || typeof mount !== 'object') continue;
      const source = mount.Source || mount.source;
      const target = mount.Destination || mount.destination || mount.target;
      if (!source || !target) continue;
      const rw = !(mount.RW === false || mount.rw === false || mount.Mode === 'ro' || mount.Mode === 'ro,Z');
      mounts.set(String(target), { source: String(source), rw });
    }
  }
  if (!found && Array.isArray(container.mounts)) {
    found = true;
    for (const mount of container.mounts) {
      if (typeof mount === 'string') {
        const parts = mount.split(':');
        if (parts.length >= 2) mounts.set(parts[1], { source: parts[0], rw: parts[2] !== 'ro' });
      } else if (mount && typeof mount === 'object') {
        const source = mount.Source || mount.source;
        const target = mount.Destination || mount.target;
        if (source && target) mounts.set(String(target), { source: String(source), rw: mount.rw !== false && mount.RW !== false });
      }
    }
  }
  if (!found && container.HostConfig && Array.isArray(container.HostConfig.Binds)) {
    found = true;
    for (const bind of container.HostConfig.Binds) {
      if (typeof bind !== 'string') continue;
      const parts = bind.split(':');
      if (parts.length >= 2) mounts.set(parts[1], { source: parts[0], rw: parts[2] !== 'ro' });
    }
  }
  return found ? mounts : null;
}

function checkMount(errors, mounts, target, expectedSource, { rw = true } = {}) {
  const entry = mounts.get(target);
  if (!entry) {
    errors.push(`missing mount ${target}`);
    return;
  }
  if (canonicalPath(entry.source) !== canonicalPath(expectedSource)) {
    errors.push(`mount ${target} source ${entry.source} does not match ${expectedSource}`);
  }
  if (rw === false && entry.rw !== false) errors.push(`mount ${target} must be read-only`);
}

function checkInsideHome(errors, mounts, target, realHome) {
  const entry = mounts.get(target);
  if (!entry) {
    errors.push(`missing mount ${target}`);
    return;
  }
  const source = canonicalPath(entry.source);
  const relative = path.relative(realHome, source);
  if (relative !== '' && (relative.startsWith('..') || path.isAbsolute(relative))) {
    errors.push(`mount ${target} escapes the factory home`);
  }
  if (entry.rw !== false) errors.push(`mount ${target} must be read-only`);
}

export function validateContainerMounts({ repoRoot, container, role, route, errors, label }) {
  const where = label || `${role}${route ? ` ${route}` : ''}`;
  const mounts = parseContainerMounts(container);
  if (!mounts) {
    errors.push(`${where}: container has no verifiable mount metadata`);
    return;
  }
  let realHome;
  try {
    realHome = fs.realpathSync(repoRoot);
  } catch {
    realHome = path.resolve(repoRoot);
  }
  const memberRoot = path.join(repoRoot, 'members', route || '');
  if (role === 'nginx') {
    const allowed = new Set(['/etc/nginx/conf.d', '/etc/nginx/conf.d/default.conf']);
    for (const target of mounts.keys()) {
      if (!allowed.has(target)) errors.push(`${where}: unexpected mount ${target}`);
    }
    const dirMount = mounts.get('/etc/nginx/conf.d');
    const legacyMount = mounts.get('/etc/nginx/conf.d/default.conf');
    if (dirMount) {
      checkMount(errors, mounts, '/etc/nginx/conf.d', path.join(repoRoot, 'nginx', 'conf.d'), { rw: false });
    } else if (legacyMount) {
      const source = canonicalPath(legacyMount.source);
      const legacyFile = canonicalPath(path.join(repoRoot, 'nginx', 'members.conf'));
      if (source !== legacyFile || legacyMount.rw !== false) {
        errors.push(`${where}: legacy gateway config mount must map ${path.join(repoRoot, 'nginx', 'members.conf')} read-only`);
      }
    } else {
      errors.push(`${where}: gateway container has no nginx configuration mount`);
    }
    return;
  }
  if (role === 'ui') {
    for (const target of mounts.keys()) {
      if (target !== '/ui-data') errors.push(`${where}: unexpected mount ${target}`);
    }
    checkMount(errors, mounts, '/ui-data', path.join(repoRoot, 'ui-data'), { rw: false });
    return;
  }
  if (role === 'member') {
    const allowed = new Set([
      '/workspace', '/data', '/var/ok.md', '/seed/PROJECT.md',
      '/seed/how_to_work_with_tasks.md', '/var/git-ssh-key', '/run/factory-docker',
    ]);
    for (const target of mounts.keys()) {
      if (!allowed.has(target)) errors.push(`${where}: unexpected member mount ${target}`);
    }
    checkMount(errors, mounts, '/workspace', path.join(memberRoot, 'workspace'));
    checkMount(errors, mounts, '/data', path.join(memberRoot, 'data'));
    checkInsideHome(errors, mounts, '/var/ok.md', realHome);
    checkInsideHome(errors, mounts, '/seed/PROJECT.md', realHome);
    checkInsideHome(errors, mounts, '/seed/how_to_work_with_tasks.md', realHome);
    if (mounts.has('/run/factory-docker')) {
      checkMount(errors, mounts, '/run/factory-docker', path.join(memberRoot, 'docker-socket'));
    }
    return;
  }
  if (role === 'docker') {
    const allowed = new Set(['/workspace', '/var/lib/docker', '/run/factory-docker']);
    for (const target of mounts.keys()) {
      if (!allowed.has(target)) errors.push(`${where}: unexpected companion mount ${target}`);
    }
    checkMount(errors, mounts, '/workspace', path.join(memberRoot, 'workspace'));
    checkMount(errors, mounts, '/var/lib/docker', path.join(memberRoot, 'docker-engine'));
    checkMount(errors, mounts, '/run/factory-docker', path.join(memberRoot, 'docker-socket'));
    return;
  }
  errors.push(`${where}: unknown container role`);
}

function expectedNameFor(role, route) {
  if (role === 'nginx') return 'factory-nginx';
  if (role === 'ui') return 'factory-ui';
  if (role === 'member') return `factory-${route}`;
  if (role === 'docker') return `factory-docker_${route}`;
  return null;
}

export function validateContainerIdentity({
  repoRoot,
  container,
  role,
  route,
  name,
  expectedName = null,
  installationId = null,
  legacyAllowed = false,
  errors,
  label = null,
}) {
  const where = label || expectedName || name || `${role}${route ? ` ${route}` : ''}`;
  if (!container) {
    errors.push(`${where}: container is missing`);
    return null;
  }
  const labels = (container.Config && container.Config.Labels) || {};
  const actualName = String(container.Name || '').replace(/^\//, '');
  const wantedName = expectedName || expectedNameFor(role, route);
  if (actualName && wantedName && actualName !== wantedName) {
    errors.push(`${where}: container name ${actualName} does not match expected ${wantedName}`);
  }
  if (labels['factory.managed'] !== 'true') errors.push(`${where}: missing factory.managed=true label`);
  if (labels['factory.role'] !== role) errors.push(`${where}: role label ${JSON.stringify(labels['factory.role'])} does not match ${role}`);
  if (role === 'member' || role === 'docker') {
    if (labels['factory.route'] !== route) errors.push(`${where}: route label ${JSON.stringify(labels['factory.route'])} does not match ${route}`);
  } else if (labels['factory.route'] !== undefined) {
    errors.push(`${where}: service container must not have a route label`);
  }
  const actualInstallation = labels['factory.installation'];
  if (actualInstallation !== undefined && actualInstallation !== '') {
    if (!installationId) {
      errors.push(`${where}: carries unverified factory.installation=${actualInstallation}`);
    } else if (actualInstallation !== installationId) {
      errors.push(`${where}: factory.installation=${actualInstallation} does not match verified ${installationId}`);
    }
  } else if (!legacyAllowed) {
    errors.push(`${where}: has no factory.installation label and is not a verified legacy resource`);
  }
  const networks =
    (container.NetworkSettings && container.NetworkSettings.Networks) ||
    container.networks ||
    {};
  const networkNames = new Set(Object.keys(networks || {}));
  if (role === 'member' || role === 'nginx' || role === 'ui') {
    if (!networkNames.has('factory-net')) errors.push(`${where}: is not attached to factory-net`);
  }
  if (role === 'docker') {
    const expectedRouteNetwork = `factory-docker-net_${route}`;
    if (!networkNames.has(expectedRouteNetwork)) errors.push(`${where}: is not attached to ${expectedRouteNetwork}`);
    if (networkNames.has('factory-net')) errors.push(`${where}: must not be attached to factory-net`);
  }
  validateContainerMounts({ repoRoot, container, role, route, errors, label: where });
  return { labels, name: actualName, role, route, legacy: labels['factory.installation'] === undefined || labels['factory.installation'] === '' };
}

export function readPublishedMembersMap(repoRoot) {
  const mapPath = path.join(repoRoot, 'members-map.yaml');
  if (!fs.existsSync(mapPath)) {
    return { ok: false, error: 'members-map.yaml is missing', entries: null };
  }
  let doc;
  try {
    doc = YAML.parse(fs.readFileSync(mapPath, 'utf8'));
  } catch (error) {
    return { ok: false, error: `members-map.yaml is invalid: ${error.message}`, entries: null };
  }
  if (!isPlainObject(doc) || !isPlainObject(doc.members) || Object.keys(doc.members).length === 0) {
    return { ok: false, error: 'members-map.yaml has no members mapping', entries: null };
  }
  const entries = new Map();
  for (const [route, entry] of Object.entries(doc.members)) {
    if (!ROUTE_RE.test(route) || !isPlainObject(entry)) {
      return { ok: false, error: `members-map.yaml has an invalid member entry for ${route}`, entries: null };
    }
    entries.set(route, entry);
  }
  return { ok: true, entries };
}

export function verifyFactoryNetwork({
  docker,
  repoRoot,
  installationId,
  applied,
  legacyFoundation,
  errors,
}) {
  if (!docker || typeof docker.inspectNetwork !== 'function') {
    errors.push('Docker client cannot inspect factory-net ownership');
    return null;
  }
  const network = docker.inspectNetwork('factory-net');
  const appliedLegacy = applied?.shared?.network || null;
  if (!network) {
    errors.push('Docker network factory-net is missing');
    return null;
  }
  const name = network.Name || '';
  if (name !== 'factory-net') errors.push(`Docker network factory-net resolved unexpected name ${name}`);
  const labels = network.Labels || {};
  const actualInstallation = labels['factory.installation'];
  if (actualInstallation !== undefined && actualInstallation !== '') {
    if (!installationId) errors.push(`Docker network factory-net carries unverified factory.installation=${actualInstallation}`);
    else if (actualInstallation !== installationId) {
      errors.push(`Docker network factory-net belongs to installation ${actualInstallation} (expected ${installationId})`);
    }
    if (labels['factory.managed'] !== 'true') errors.push('Docker network factory-net is missing factory.managed=true');
    if (labels['factory.role'] !== undefined && labels['factory.role'] !== 'network') {
      errors.push(`Docker network factory-net has unexpected role ${labels['factory.role']}`);
    }
  } else if (applied) {
    if (
      !appliedLegacy ||
      appliedLegacy.legacy !== true ||
      appliedLegacy.id !== network.Id ||
      appliedLegacy.name !== 'factory-net'
    ) {
      errors.push('Docker network factory-net has no installation label and no matching recorded legacy network ID');
    }
  } else if (!legacyFoundation?.ok) {
    errors.push('Docker network factory-net is unlabeled and there is no verified legacy published map/network foundation');
  } else if (labels['factory.managed'] === 'true' && labels['factory.role'] !== undefined && labels['factory.role'] !== 'network') {
    errors.push(`Docker network factory-net has unexpected legacy role ${labels['factory.role']}`);
  }
  return network;
}

export function verifyLegacyFoundation({ repoRoot, docker, installationId, errors }) {
  if (!fs.existsSync(path.join(repoRoot, '.factory-home'))) {
    errors.push('legacy migration requires an installed .factory-home marker');
  }
  const map = readPublishedMembersMap(repoRoot);
  if (!map.ok) errors.push(map.error);
  const foundation = map.ok ? { ok: true, entries: map.entries } : { ok: false, entries: null };
  verifyFactoryNetwork({
    docker,
    repoRoot,
    installationId,
    applied: null,
    legacyFoundation: foundation,
    errors,
  });
  return foundation;
}

export function verifyRouteNetworkForCompanion({
  docker,
  route,
  installationId,
  legacyAllowed,
  errors,
}) {
  if (!docker || typeof docker.inspectNetwork !== 'function') return null;
  const name = `factory-docker-net_${route}`;
  const network = docker.inspectNetwork(name);
  if (!network) {
    errors.push(`route network ${name} is missing`);
    return null;
  }
  if ((network.Name || '') !== name) errors.push(`route network ${name} resolved unexpected name ${network.Name}`);
  const labels = network.Labels || {};
  if (labels['factory.installation'] !== undefined && labels['factory.installation'] !== '') {
    if (!installationId || labels['factory.installation'] !== installationId) {
      errors.push(`route network ${name} belongs to another or unverified installation`);
    }
    if (labels['factory.managed'] !== 'true' || labels['factory.role'] !== 'docker-network') {
      errors.push(`route network ${name} has invalid managed/role labels`);
    }
    if (labels['factory.route'] !== route) errors.push(`route network ${name} route label does not match ${route}`);
  } else if (!legacyAllowed) {
    errors.push(`route network ${name} has no verified installation label`);
  } else if (labels['factory.managed'] === 'true' && labels['factory.role'] !== 'docker-network') {
    errors.push(`route network ${name} has unexpected legacy role ${labels['factory.role']}`);
  }
  return network;
}

export function verifyExistingInstallationResources({
  repoRoot,
  docker,
  inputs,
  applied,
  installationId,
  expectedRoutes = null,
}) {
  const errors = [];
  const containers = { services: {}, members: {}, companions: {} };
  const derivedRoutes = expectedRoutes || new Set(inputs.members.map((member) => member.route));
  const expectedNames = new Set(['factory-nginx', 'factory-ui']);
  for (const route of derivedRoutes) {
    expectedNames.add(`factory-${route}`);
    expectedNames.add(`factory-docker_${route}`);
  }
  const anyExpectedContainer = [...expectedNames].some((name) =>
    typeof docker.inspectContainer === 'function' && docker.inspectContainer(name),
  );
  let anyFactoryNetwork = null;
  if (typeof docker.inspectNetwork === 'function') {
    try { anyFactoryNetwork = docker.inspectNetwork('factory-net'); } catch { anyFactoryNetwork = null; }
  }
  const freshTarget = !applied && !anyExpectedContainer && !anyFactoryNetwork;
  let legacyFoundation = null;
  if (!applied && !freshTarget) {
    legacyFoundation = verifyLegacyFoundation({ repoRoot, docker, installationId, errors });
  }
  if (applied) verifyFactoryNetwork({ docker, repoRoot, installationId, applied, errors });
  const appliedRoutes = applied?.routes || {};
  const publishedRoutes = legacyFoundation?.entries || null;

  if (!applied && publishedRoutes) {
    for (const route of publishedRoutes.keys()) derivedRoutes.add(route);
  }

  // Services.
  for (const [role, name, key] of [
    ['nginx', 'factory-nginx', 'gateway'],
    ['ui', 'factory-ui', 'dashboard'],
  ]) {
    const container = typeof docker.inspectContainer === 'function' ? docker.inspectContainer(name) : null;
    if (!container) continue;
    const labels = (container.Config && container.Config.Labels) || {};
    const actualInstallation = labels['factory.installation'];
    let legacyAllowed = false;
    if (!actualInstallation) {
      if (publishedRoutes && !applied) legacyAllowed = true;
      else if (applied?.services?.[key]?.legacy === true) legacyAllowed = true;
    }
    const before = errors.length;
    validateContainerIdentity({
      repoRoot,
      container,
      role,
      route: null,
      name,
      expectedName: name,
      installationId,
      legacyAllowed,
      errors,
      label: `service ${role}`,
    });
    const recordedId = applied?.services?.[key]?.containerId;
    if (recordedId && container.Id !== recordedId) {
      errors.push(`service ${role}: container ID ${container.Id} does not match recorded ${recordedId}`);
    }
    containers.services[role] = { container, id: container.Id, legacy: legacyAllowed };
    void before;
  }

  // Members and companions for configured or published routes.
  const memberInputs = new Map(inputs.members.map((member) => [member.route, member]));
  for (const route of [...derivedRoutes].sort()) {
    const member = memberInputs.get(route);
    const publishedEntry = publishedRoutes?.get(route);
    if (!member && !publishedEntry) continue;
    const memberName = `factory-${route}`;
    const container = typeof docker.inspectContainer === 'function' ? docker.inspectContainer(memberName) : null;
    if (container) {
      const labels = (container.Config && container.Config.Labels) || {};
      const appliedRoute = appliedRoutes[route] || null;
      let legacyAllowed = false;
      if (!labels['factory.installation']) {
        if (appliedRoute?.legacy === true && appliedRoute.containerId === container.Id) legacyAllowed = true;
        else if (!applied && publishedRoutes?.has(route)) legacyAllowed = true;
      }
      if (appliedRoute?.containerId && container.Id !== appliedRoute.containerId) {
        errors.push(`member ${route}: container ID ${container.Id} does not match recorded ${appliedRoute.containerId}`);
      }
      validateContainerIdentity({
        repoRoot,
        container,
        role: 'member',
        route,
        name: memberName,
        expectedName: memberName,
        installationId,
        legacyAllowed,
        errors,
        label: `member ${route}`,
      });
      containers.members[route] = {
        container,
        id: container.Id,
        legacy: legacyAllowed,
        dockerAccess: labels['factory.docker-access'] || member?.dockerAccess || publishedEntry?.docker_access || 'disabled',
      };
    }
    const companionName = `factory-docker_${route}`;
    const companion = typeof docker.inspectContainer === 'function' ? docker.inspectContainer(companionName) : null;
    if (companion) {
      const labels = (companion.Config && companion.Config.Labels) || {};
      const appliedCompanion = appliedRoutes[route]?.companion || null;
      let legacyAllowed = false;
      if (!labels['factory.installation']) {
        if (appliedCompanion?.legacy === true && appliedCompanion.containerId === companion.Id) legacyAllowed = true;
        else if (!applied && publishedRoutes?.has(route)) legacyAllowed = true;
      }
      if (appliedCompanion?.containerId && companion.Id !== appliedCompanion.containerId) {
        errors.push(`Docker companion ${route}: container ID ${companion.Id} does not match recorded ${appliedCompanion.containerId}`);
      }
      validateContainerIdentity({
        repoRoot,
        container: companion,
        role: 'docker',
        route,
        name: companionName,
        expectedName: companionName,
        installationId,
        legacyAllowed,
        errors,
        label: `Docker companion ${route}`,
      });
      verifyRouteNetworkForCompanion({
        docker,
        route,
        installationId,
        legacyAllowed,
        errors,
      });
      containers.companions[route] = { container: companion, id: companion.Id, legacy: legacyAllowed };
    }
  }
  return { errors, containers, legacyFoundation, publishedRoutes };
}

export function assertInstallationResourcesVerified(options) {
  const result = verifyExistingInstallationResources(options);
  if (result.errors.length > 0) {
    throw new Error(`unverified installation resources:\n- ${result.errors.join('\n- ')}`);
  }
  return result;
}

export function isValidInstallationId(value) {
  return typeof value === 'string' && INSTALLATION_ID_RE.test(value);
}
