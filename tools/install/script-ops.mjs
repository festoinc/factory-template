#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const MODE = process.argv[2];
const HOME_ARG = process.argv[3];
const PREFIX = MODE === 'delete' ? 'delete' : 'stop';
const INSTALLATION_ID_RE = /^[a-f0-9]{32}$/;
const ROUTE_RE = /^[a-z0-9][a-z0-9-]*$/;
const OP_SUFFIX_RE = /^[a-z0-9][a-z0-9-]{5,63}$/;

function log(message) {
  process.stdout.write(`[${PREFIX}] ${message}\n`);
}
function err(message) {
  process.stderr.write(`[${PREFIX}] ERROR ${message}\n`);
}
function fail(message, code = 1) {
  const error = new Error(message);
  error.cliExitCode = code;
  throw error;
}
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function stable(value) {
  return String(value ?? '').trim();
}
function sleepSync(ms) {
  const buffer = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buffer, 0, 0, ms);
}

function docker(args, { allowFailure = false } = {}) {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) {
    if (!allowFailure) fail(`failed to run docker: ${result.error.message}`);
    return { status: 1, stdout: '', stderr: result.error.message };
  }
  const status = result.status === null ? 1 : result.status;
  const stdout = result.stdout || '';
  const stderr = result.stderr || '';
  if (!allowFailure && status !== 0) {
    const detail = `${stderr}${stdout}`.trim().replace(/\s+/g, ' ');
    fail(`docker ${args.slice(0, 2).join(' ')} failed (exit ${status})${detail ? `: ${detail}` : ''}`);
  }
  return { status, stdout, stderr };
}

function processStartTime(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = raw.lastIndexOf(')');
    if (close < 0) return null;
    const fields = raw.slice(close + 2).split(/\s+/);
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

function processExists(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (!(error && error.code === 'EPERM')) return false;
  }
  const state = processState(pid);
  if (state === 'Z' || state === 'X') return false;
  return true;
}

function processState(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = raw.lastIndexOf(')');
    if (close < 0) return null;
    return raw.slice(close + 2).trim().split(/\s+/)[0] || null;
  } catch {
    return null;
  }
}

function processAliveWithStart(pid, recordedStart) {
  if (!processExists(pid)) return false;
  const state = processState(pid);
  if (state === 'Z' || state === 'X') return false;
  const current = processStartTime(pid);
  if (!recordedStart || !current) return false;
  return String(current) === String(recordedStart);
}

function validateHome(homeArg) {
  if (!homeArg) fail('factory home argument is missing');
  const home = path.resolve(homeArg);
  if (home === '/' || home === path.dirname(home)) fail(`refusing invalid factory home: ${home}`);
  let marker;
  try {
    marker = fs.lstatSync(path.join(home, '.factory-home'));
  } catch {
    fail(`refusing to run: ${home} has no .factory-home marker`);
  }
  if (!marker.isFile() || marker.isSymbolicLink()) fail(`refusing to run: invalid .factory-home marker in ${home}`);
  let realHome;
  try {
    realHome = fs.realpathSync(home);
  } catch (error) {
    fail(`factory home cannot be resolved: ${error.message}`);
  }
  const runtimeDir = path.join(home, 'runtime');
  const idPath = path.join(runtimeDir, 'installation-id');
  let installationId;
  try {
    const stat = fs.lstatSync(idPath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('not a regular file');
    installationId = fs.readFileSync(idPath, 'utf8').trim();
  } catch {
    fail('refusing to run: runtime/installation-id is missing or unreadable');
  }
  if (!INSTALLATION_ID_RE.test(installationId)) fail('refusing to run: runtime/installation-id is malformed');
  const appliedPath = path.join(runtimeDir, 'applied.json');
  let applied;
  try {
    const stat = fs.lstatSync(appliedPath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('not a regular file');
    applied = JSON.parse(fs.readFileSync(appliedPath, 'utf8'));
  } catch (error) {
    fail(`refusing to run: runtime/applied.json is missing or invalid (${error.message})`);
  }
  if (!isPlainObject(applied) || applied.schemaVersion !== 1) fail('refusing to run: unsupported applied state version');
  if (applied.installationId !== installationId) fail('refusing to run: installation identity does not match applied state');
  if (!Number.isSafeInteger(applied.generation) || applied.generation < 0) fail('refusing to run: invalid applied state generation');
  if (!isPlainObject(applied.routes)) fail('refusing to run: invalid applied state routes');
  return { home, realHome, runtimeDir, installationId, applied };
}

function insideOrEqual(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function canonicalPath(target) {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function parseMounts(container) {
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
      mounts.set(target, { source: String(source), rw });
    }
  }
  if (!found && Array.isArray(container.mounts)) {
    found = true;
    for (const mount of container.mounts) {
      if (typeof mount !== 'string') continue;
      const parts = mount.split(':');
      if (parts.length >= 2) mounts.set(parts[1], { source: parts[0], rw: parts[2] !== 'ro' });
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

function validateExpectedMount(errors, mounts, target, expectedSource, { rw = true } = {}) {
  const entry = mounts.get(target);
  if (!entry) {
    errors.push(`missing mount ${target}`);
    return;
  }
  if (canonicalPath(entry.source) !== canonicalPath(expectedSource)) {
    errors.push(`mount ${target} source ${entry.source} is not ${expectedSource}`);
  }
  if (rw === false && entry.rw !== false) {
    errors.push(`mount ${target} must be read-only`);
  }
}

function validateMountsForContainer(state, container, role, route, labels, errors) {
  const mounts = parseMounts(container);
  if (!mounts) {
    errors.push('container has no verifiable mount metadata');
    return;
  }
  const memberRoot = path.join(state.home, 'members', route || '');
  if (role === 'member') {
    const allowed = new Set([
      '/workspace', '/data', '/var/ok.md', '/seed/PROJECT.md',
      '/seed/how_to_work_with_tasks.md', '/var/git-ssh-key', '/run/factory-docker',
    ]);
    for (const target of mounts.keys()) {
      if (!allowed.has(target)) errors.push(`unexpected member mount ${target}`);
    }
    validateExpectedMount(errors, mounts, '/workspace', path.join(memberRoot, 'workspace'));
    validateExpectedMount(errors, mounts, '/data', path.join(memberRoot, 'data'));
    for (const [target, rootGroup] of [
      ['/var/ok.md', path.join(state.home, 'roles')],
      ['/seed/PROJECT.md', state.home],
      ['/seed/how_to_work_with_tasks.md', state.home],
    ]) {
      const entry = mounts.get(target);
      if (!entry) {
        errors.push(`missing mount ${target}`);
        continue;
      }
      const source = canonicalPath(entry.source);
      if (!insideOrEqual(state.realHome, source)) {
        errors.push(`mount ${target} escapes the factory home`);
      }
    }
    if (labels['factory.docker-access'] === 'isolated' || mounts.has('/run/factory-docker')) {
      validateExpectedMount(errors, mounts, '/run/factory-docker', path.join(memberRoot, 'docker-socket'));
    }
    return;
  }
  if (role === 'docker') {
    const allowed = new Set(['/workspace', '/var/lib/docker', '/run/factory-docker']);
    for (const target of mounts.keys()) {
      if (!allowed.has(target)) errors.push(`unexpected companion mount ${target}`);
    }
    validateExpectedMount(errors, mounts, '/workspace', path.join(memberRoot, 'workspace'));
    validateExpectedMount(errors, mounts, '/var/lib/docker', path.join(memberRoot, 'docker-engine'));
    validateExpectedMount(errors, mounts, '/run/factory-docker', path.join(memberRoot, 'docker-socket'));
    return;
  }
  if (role === 'nginx') {
    const allowed = new Set(['/etc/nginx/conf.d', '/etc/nginx/conf.d/default.conf']);
    for (const target of mounts.keys()) {
      if (!allowed.has(target)) errors.push(`unexpected gateway mount ${target}`);
    }
    const dirMount = mounts.get('/etc/nginx/conf.d');
    const legacyMount = mounts.get('/etc/nginx/conf.d/default.conf');
    if (dirMount) {
      validateExpectedMount(errors, mounts, '/etc/nginx/conf.d', path.join(state.home, 'nginx', 'conf.d'), { rw: false });
    } else if (legacyMount) {
      const source = canonicalPath(legacyMount.source);
      const legacyFile = canonicalPath(path.join(state.home, 'nginx', 'members.conf'));
      if (source !== legacyFile || legacyMount.rw !== false) {
        errors.push('legacy gateway config mount does not match factory nginx/members.conf read-only');
      }
    } else {
      errors.push('gateway container has no nginx configuration mount');
    }
    return;
  }
  if (role === 'ui') {
    const allowed = new Set(['/ui-data']);
    for (const target of mounts.keys()) {
      if (!allowed.has(target)) errors.push(`unexpected UI mount ${target}`);
    }
    validateExpectedMount(errors, mounts, '/ui-data', path.join(state.home, 'ui-data'), { rw: false });
  }
}

function legacyRecordFor(state, containerId, role, route) {
  for (const record of Object.values(state.applied.routes || {})) {
    if (!record || typeof record !== 'object') continue;
    if (role === 'member' && record.legacy === true && record.containerId === containerId) return record;
    if (
      role === 'docker' &&
      record.companion &&
      record.companion.legacy === true &&
      record.companion.containerId === containerId
    ) {
      return record.companion;
    }
  }
  return null;
}

function expectedNameMatches(role, route, name) {
  if (role === 'nginx') return name === 'factory-nginx';
  if (role === 'ui') return name === 'factory-ui';
  if (!route || !ROUTE_RE.test(route)) return false;
  if (role === 'member') {
    if (name === `factory-${route}`) return true;
    const prefix = `factory-${route}--rollback-`;
    return name.startsWith(prefix) && OP_SUFFIX_RE.test(name.slice(prefix.length));
  }
  if (role === 'docker') {
    const base = `factory-docker_${route}`;
    if (name === base) return true;
    const prefix = `${base}--rollback-`;
    return name.startsWith(prefix) && OP_SUFFIX_RE.test(name.slice(prefix.length));
  }
  return false;
}

function validateContainer(state, container, errors) {
  const labels = (container.Config && container.Config.Labels) || {};
  const name = String(container.Name || '').replace(/^\//, '');
  const role = labels['factory.role'];
  const route = labels['factory.route'];
  if (!container.Id || typeof container.Id !== 'string') errors.push(`container ${name || '?'} has no id`);
  if (labels['factory.managed'] !== 'true') errors.push(`container ${name || '?'} is not factory.managed=true`);
  if (!['nginx', 'ui', 'member', 'docker'].includes(role)) errors.push(`container ${name || '?'} has invalid role ${JSON.stringify(role)}`);
  const legacyRecord = legacyRecordFor(state, container.Id, role, route);
  if (labels['factory.installation'] !== state.installationId) {
    if (!legacyRecord) errors.push(`container ${name || '?'} has no matching installation identity`);
    else if (legacyRecord.legacy !== true) errors.push(`container ${name || '?'} is not a recorded legacy resource`);
  } else if (legacyRecord && legacyRecord.legacy === true) {
    // A previously recorded legacy container that was later relabeled is still owned.
  }
  if (!expectedNameMatches(role, route, name)) {
    errors.push(`container ${name || '?'} name/route/role combination is not owned (${role}/${route || ''})`);
  }
  if (role === 'nginx' || role === 'ui') {
    if (route !== undefined && route !== null && route !== '') {
      errors.push(`container ${name} should not carry a route label`);
    }
  }
  const networks =
    (container.NetworkSettings && container.NetworkSettings.Networks) ||
    container.networks ||
    {};
  const networkNames = new Set(Object.keys(networks));
  if (role === 'member' || role === 'nginx' || role === 'ui') {
    if (!networkNames.has('factory-net')) errors.push(`container ${name || '?'} is not attached to factory-net`);
  }
  if (role === 'docker') {
    const expectedRouteNetwork = `factory-docker-net_${route}`;
    if (!networkNames.has(expectedRouteNetwork)) {
      errors.push(`Docker companion ${name || '?'} is not attached to ${expectedRouteNetwork}`);
    }
    if (networkNames.has('factory-net')) errors.push(`Docker companion ${name || '?'} must not be attached to factory-net`);
  }
  if (role === 'member' || role === 'docker' || role === 'nginx' || role === 'ui') {
    validateMountsForContainer(state, container, role, route, labels, errors);
  }
  return { labels, name, role, route, legacy: Boolean(legacyRecord) };
}

function parseInspectList(stdout, label) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    fail(`${label}: Docker inspect returned invalid JSON`);
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  if (!Array.isArray(list) || list.some((entry) => !isPlainObject(entry))) {
    fail(`${label}: Docker inspect returned an unexpected shape`);
  }
  return list;
}

function discoverOwnedContainers(state) {
  const result = docker(['ps', '-aq', '--filter', 'label=factory.managed=true', '--no-trunc']);
  const ids = result.stdout.split(/\s+/).map((v) => v.trim()).filter(Boolean);
  if (ids.length === 0) return [];
  const inspected = parseInspectList(
    docker(['inspect', ...ids]).stdout,
    'list owned containers',
  );
  const legacyIds = new Set();
  for (const record of Object.values(state.applied.routes || {})) {
    if (record && record.legacy && record.containerId) legacyIds.add(record.containerId);
    if (record && record.companion && record.companion.legacy && record.companion.containerId) {
      legacyIds.add(record.companion.containerId);
    }
  }
  const selected = [];
  for (const container of inspected) {
    const labels = (container.Config && container.Config.Labels) || {};
    if (labels['factory.managed'] !== 'true') continue;
    if (labels['factory.installation'] === state.installationId || legacyIds.has(container.Id)) {
      selected.push(container);
    }
  }
  return selected;
}

function validateOwnedContainers(state) {
  const candidates = discoverOwnedContainers(state);
  const errors = [];
  const validated = [];
  const seen = new Set();
  for (const container of candidates) {
    if (seen.has(container.Id)) continue;
    seen.add(container.Id);
    const before = errors.length;
    const info = validateContainer(state, container, errors);
    if (errors.length === before) validated.push({ container, ...info });
  }
  if (errors.length > 0) fail(`refusing to mutate unverified resources:\n- ${errors.join('\n- ')}`);
  return validated;
}

function inspectNetworkFull(nameOrId) {
  const result = docker(['network', 'inspect', nameOrId], { allowFailure: true });
  if (result.status !== 0) {
    const detail = `${result.stderr}${result.stdout}`;
    if (/no such network|not found/i.test(detail)) return null;
    fail(`unable to inspect Docker network ${nameOrId}: ${detail.trim()}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    fail(`Docker network inspect returned invalid JSON for ${nameOrId}`);
  }
  const network = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!isPlainObject(network)) fail(`Docker network inspect returned an unexpected shape for ${nameOrId}`);
  return network;
}

function discoverOwnedNetworks(state) {
  const listing = docker([
    'network', 'ls', '-q',
    '--filter', 'label=factory.managed=true',
    '--filter', 'label=factory.role=docker-network',
    '--no-trunc',
  ]);
  const ids = listing.stdout.split(/\s+/).map((v) => v.trim()).filter(Boolean);
  const networks = [];
  for (const id of ids) {
    const network = inspectNetworkFull(id);
    if (!network) continue;
    const labels = network.Labels || {};
    if (labels['factory.managed'] !== 'true' || labels['factory.role'] !== 'docker-network') continue;
    if (labels['factory.installation'] === state.installationId) {
      networks.push(network);
      continue;
    }
    if (!labels['factory.installation']) {
      const route = labels['factory.route'];
      const record = route && state.applied.routes?.[route];
      if (record && record.companion && record.companion.legacy === true) {
        networks.push(network);
      }
    }
  }
  // Also check exact expected route network names for recorded legacy routes if unlabeled.
  for (const [route, record] of Object.entries(state.applied.routes || {})) {
    if (!record?.companion?.legacy) continue;
    const expectedName = `factory-docker-net_${route}`;
    if (networks.some((network) => network.Name === expectedName)) continue;
    const candidate = inspectNetworkFull(expectedName);
    if (!candidate) continue;
    const labels = candidate.Labels || {};
    if (
      labels['factory.managed'] === 'true' &&
      labels['factory.role'] === 'docker-network' &&
      labels['factory.route'] === route &&
      !labels['factory.installation']
    ) {
      networks.push(candidate);
    }
  }
  return networks;
}

function validateOwnedNetworks(state) {
  const errors = [];
  const networks = discoverOwnedNetworks(state);
  const validated = [];
  const seen = new Set();
  for (const network of networks) {
    if (!network.Id && !network.Name) continue;
    const key = network.Id || network.Name;
    if (seen.has(key)) continue;
    seen.add(key);
    const labels = network.Labels || {};
    const name = network.Name || '';
    const route = labels['factory.route'];
    if (!/^factory-docker-net_[a-z0-9][a-z0-9-]*$/.test(name)) {
      errors.push(`route network ${name || key} has an unexpected name`);
      continue;
    }
    if (!route || !ROUTE_RE.test(route) || name !== `factory-docker-net_${route}`) {
      errors.push(`route network ${name || key} route label ${JSON.stringify(route)} does not match its name`);
      continue;
    }
    if (labels['factory.installation'] && labels['factory.installation'] !== state.installationId) {
      errors.push(`route network ${name} belongs to another installation`);
      continue;
    }
    if (!labels['factory.installation'] && !state.applied.routes?.[route]?.companion?.legacy) {
      errors.push(`route network ${name} has no verified installation identity`);
      continue;
    }
    validated.push(network);
  }
  const factoryNet = inspectNetworkFull('factory-net');
  let ownedFactoryNet = null;
  if (factoryNet) {
    const labels = factoryNet.Labels || {};
    const labelsOwned =
      labels['factory.managed'] === 'true' &&
      labels['factory.installation'] === state.installationId &&
      (labels['factory.role'] === 'network' || labels['factory.role'] === undefined);
    const recordedLegacyNetwork = state.applied.shared?.network;
    const legacyOwned =
      labels['factory.installation'] === undefined &&
      recordedLegacyNetwork &&
      recordedLegacyNetwork.legacy === true &&
      recordedLegacyNetwork.id === factoryNet.Id &&
      factoryNet.Name === 'factory-net';
    const owned = labelsOwned || legacyOwned;
    if (!owned) {
      errors.push('Docker network factory-net exists but is not verified as owned by this installation');
    } else {
      ownedFactoryNet = factoryNet;
    }
  }
  if (errors.length > 0) fail(`refusing to delete with unverified networks:\n- ${errors.join('\n- ')}`);
  return { networks: validated, factoryNet: ownedFactoryNet };
}

function readLockInfo(file) {
  if (!fs.existsSync(file)) return { present: false };
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { present: true, malformed: true, error: error.message };
  }
  let info;
  try {
    info = JSON.parse(raw);
  } catch {
    return { present: true, malformed: true };
  }
  if (!isPlainObject(info) || !Number.isSafeInteger(info.pid) || info.pid <= 0) {
    return { present: true, malformed: true };
  }
  return { present: true, malformed: false, info };
}

function writeEmergencyMarker(state) {
  const markerPath = path.join(state.runtimeDir, 'emergency-stop.json');
  const temp = path.join(state.runtimeDir, `.emergency-stop.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const payload = `${JSON.stringify({
    stoppedAt: new Date().toISOString(),
    installationId: state.installationId,
  }, null, 2)}\n`;
  fs.writeFileSync(temp, payload, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(temp, 0o600);
  fs.renameSync(temp, markerPath);
  fs.chmodSync(markerPath, 0o600);
}

function fenceWriter(state) {
  const lockFile = path.join(state.runtimeDir, 'install.lock');
  const lock = readLockInfo(lockFile);
  if (!lock.present) return;
  if (lock.malformed) {
    fail('refusing to stop with an unreadable installation lock; inspect runtime/install.lock and recover before stopping');
  }
  const info = lock.info;
  if (info.pid === process.pid) return;
  if (info.hostname && info.hostname !== os.hostname()) {
    fail(`refusing to stop: installation lock belongs to host ${info.hostname} (pid ${info.pid}); cannot safely fence it from ${os.hostname()}`);
  }
  if (!processExists(info.pid)) {
    log(`Install lock references absent PID ${info.pid}; not signaling.`);
    return;
  }
  if (!info.processStartTime) {
    fail(`refusing to stop: live PID ${info.pid} in the installation lock has no recorded process start time, so it cannot be safely fenced or ignored`);
  }
  if (!processAliveWithStart(info.pid, info.processStartTime)) {
    log(`Install lock PID ${info.pid} was reused by a different process; not signaling.`);
    return;
  }
  try {
    process.kill(info.pid, 'SIGTERM');
    log(`Signaled active factory writer pid ${info.pid}; recovery point preserved.`);
  } catch (error) {
    fail(`unable to signal active factory writer pid ${info.pid}: ${error.message}`);
  }
  const deadline = Date.now() + Number(process.env.FACTORY_STOP_FENCE_TIMEOUT_MS || 10000);
  while (Date.now() < deadline) {
    if (!processAliveWithStart(info.pid, info.processStartTime)) return;
    sleepSync(50);
  }
  if (processAliveWithStart(info.pid, info.processStartTime)) {
    try {
      process.kill(info.pid, 'SIGKILL');
      log(`Forcefully fenced factory writer pid ${info.pid} after grace period.`);
    } catch (error) {
      fail(`unable to fence active factory writer pid ${info.pid}: ${error.message}`);
    }
    const killDeadline = Date.now() + 2000;
    while (Date.now() < killDeadline && processAliveWithStart(info.pid, info.processStartTime)) {
      sleepSync(50);
    }
    if (processAliveWithStart(info.pid, info.processStartTime)) {
      fail(`active factory writer pid ${info.pid} could not be fenced`);
    }
  }
}

function stopContainers(list, prefix = '') {
  const order = ['nginx', 'ui', 'member', 'docker'];
  let stopped = 0;
  let already = 0;
  let failed = 0;
  for (const role of order) {
    const roleEntries = list.filter((entry) => entry.role === role);
    for (const entry of roleEntries) {
      const container = entry.container;
      const name = entry.name || String(container.Name || '').replace(/^\//, '') || container.Id;
      const running = Boolean(container.State && container.State.Running === true);
      if (!running) {
        log(`${prefix}${name}: already stopped`);
        already += 1;
        continue;
      }
      const result = docker(['stop', '--time', '30', container.Id], { allowFailure: true });
      if (result.status === 0) {
        log(`${prefix}${name}: stopped`);
        stopped += 1;
      } else {
        const detail = `${result.stderr}${result.stdout}`.trim().replace(/\s+/g, ' ');
        err(`${prefix}${name}: failed (${detail || `docker stop exited ${result.status}`})`);
        failed += 1;
      }
    }
  }
  return { stopped, already, failed };
}

function acquireDeleteLock(state) {
  const lockFile = path.join(state.runtimeDir, 'install.lock');
  const token = crypto.randomBytes(12).toString('hex');
  const payload = {
    pid: process.pid,
    hostname: os.hostname(),
    processStartTime: processStartTime(process.pid),
    owner: 'delete.sh',
    operationId: null,
    command: 'delete',
    lockToken: token,
    acquiredAt: new Date().toISOString(),
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return { token, release() {
        try {
          const current = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
          if (current && current.lockToken === token) fs.rmSync(lockFile, { force: true });
        } catch {
          // Never remove a lock not proven to be ours.
        }
      } };
    } catch (error) {
      if (!error || error.code !== 'EEXIST') fail(`unable to acquire installation lock: ${error.message}`);
      const lock = readLockInfo(lockFile);
      if (lock.present && !lock.malformed) {
        const info = lock.info;
        if (info.hostname && info.hostname !== os.hostname()) {
          fail(`refusing to delete: installation lock belongs to another host (${info.hostname})`);
        }
        if (processExists(info.pid)) {
          if (!info.processStartTime || processAliveWithStart(info.pid, info.processStartTime)) {
            fail(`refusing to delete while writer ${info.owner || 'unknown'} (pid ${info.pid}) holds the installation lock`);
          }
          // PID reused by an unrelated process: the lock is stale and can be reclaimed.
          fs.rmSync(lockFile, { force: true });
          continue;
        }
        fs.rmSync(lockFile, { force: true });
        continue;
      }
      fail('refusing to delete while an unreadable installation lock exists');
    }
  }
  fail('unable to acquire installation lock');
}

function doStop() {
  const state = validateHome(HOME_ARG);
  const info = docker(['info'], { allowFailure: true });
  if (info.status !== 0) fail('Docker daemon is not reachable; cannot stop managed containers.');
  writeEmergencyMarker(state);
  fenceWriter(state);
  const validated = validateOwnedContainers(state);
  const summary = stopContainers(validated);
  if (validated.length === 0) log('No owned factory containers found.');
  log(`Summary: ${summary.stopped} stopped, ${summary.already} already stopped, ${summary.failed} failed`);
  if (summary.failed > 0) process.exit(1);
}

function doDelete() {
  const state = validateHome(HOME_ARG);
  const lock = acquireDeleteLock(state);
  let success = false;
  try {
    const pendingFile = path.join(state.runtimeDir, 'pending.json');
    if (fs.existsSync(pendingFile)) {
      fail('refusing to delete during an unresolved apply (runtime/pending.json exists); run .factory/team.sh recover first');
    }
    if (fs.existsSync(path.join(state.runtimeDir, 'upgrade-pending.json'))) {
      fail('refusing to delete during an interrupted source upgrade (runtime/upgrade-pending.json exists); finish or recover it with upgrade.sh --apply from the external release first');
    }
    const opsDir = path.join(state.runtimeDir, 'operations');
    if (fs.existsSync(opsDir) && fs.readdirSync(opsDir).length > 0) {
      fail('refusing to delete while operation artifacts exist under runtime/operations');
    }
    const info = docker(['info'], { allowFailure: true });
    if (info.status !== 0) fail('Docker daemon is not reachable; refusing to delete any files.');

    const validatedContainers = validateOwnedContainers(state);
    const { networks, factoryNet } = validateOwnedNetworks(state);

    const stopSummary = stopContainers(validatedContainers, '');
    let removed = 0;
    let removeFailed = 0;
    for (const entry of validatedContainers) {
      const id = entry.container.Id;
      const name = entry.name || String(entry.container.Name || '').replace(/^\//, '') || id;
      const result = docker(['rm', '-f', '-v', id], { allowFailure: true });
      if (result.status === 0) {
        log(`${name}: removed`);
        removed += 1;
      } else {
        const detail = `${result.stderr}${result.stdout}`.trim().replace(/\s+/g, ' ');
        if (/no such container|no such object|no such id/i.test(detail)) {
          log(`${name}: already absent`);
        } else {
          err(`${name}: failed to remove (${detail || `docker rm exited ${result.status}`})`);
          removeFailed += 1;
        }
      }
    }
    if (removeFailed > 0) fail('one or more verified containers could not be removed; aborting before deleting factory data');

    let networksRemoved = 0;
    for (const network of networks) {
      const id = network.Id || network.Name;
      const name = network.Name || id;
      const result = docker(['network', 'rm', id], { allowFailure: true });
      if (result.status === 0) {
        log(`Docker route network ${name}: removed`);
        networksRemoved += 1;
      } else {
        const detail = `${result.stderr}${result.stdout}`.trim().replace(/\s+/g, ' ');
        if (/no such network|not found/i.test(detail)) {
          log(`Docker route network ${name}: not present (already clean)`);
        } else {
          fail(`failed to remove Docker route network ${name}: ${detail || `exit ${result.status}`}; aborting before deleting factory data`);
        }
      }
    }

    let factoryNetStatus = 'not present';
    if (factoryNet) {
      const id = factoryNet.Id || factoryNet.Name;
      const result = docker(['network', 'rm', id], { allowFailure: true });
      if (result.status === 0) {
        log(`Docker network factory-net: removed`);
        factoryNetStatus = 'removed';
      } else {
        const detail = `${result.stderr}${result.stdout}`.trim().replace(/\s+/g, ' ');
        if (/no such network|not found/i.test(detail)) {
          log(`Docker network factory-net: not present (already clean)`);
          factoryNetStatus = 'not present';
        } else {
          fail(`failed to remove Docker network factory-net: ${detail || `exit ${result.status}`}; aborting before deleting factory data`);
        }
      }
    } else {
      log('Docker network factory-net: not present (already clean)');
    }

    const deletePaths = [
      path.join(state.home, 'members'),
      path.join(state.home, 'nginx'),
      path.join(state.home, 'ui-data'),
      path.join(state.home, 'members-map.yaml'),
      path.join(state.home, 'applied-workflow.yaml'),
      path.join(state.home, 'workflows'),
    ];
    let deletedCount = 0;
    let deleteFailed = 0;
    for (const target of deletePaths) {
      if (fs.existsSync(target) || fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink?.()) {
        try {
          fs.rmSync(target, { recursive: true, force: true });
          log(`Deleted: ${target}`);
          deletedCount += 1;
        } catch (error) {
          err(`Failed to delete ${target}: ${error.message}`);
          deleteFailed += 1;
        }
      } else {
        log(`Not present (already clean): ${target}`);
      }
    }
    log('Summary:');
    log(`  Stopped containers: ${stopSummary.stopped} (already stopped: ${stopSummary.already}, failures: ${stopSummary.failed})`);
    log(`  Removed containers: ${removed} (failures: ${removeFailed})`);
    log(`  Docker network factory-net: ${factoryNetStatus}`);
    log(`  Docker route networks removed: ${networksRemoved}`);
    log(`  Deleted paths: ${deletedCount}`);
    log(`  Preserved inputs/source: factory files/config/instructions under ${state.home}, project root AGENTS.md, and Docker images`);
    if (deleteFailed > 0 || stopSummary.failed > 0) fail('delete completed with failures', 1);

    lock.release();
    try {
      fs.rmSync(state.runtimeDir, { recursive: true, force: true });
    } catch (error) {
      fail(`Failed to delete runtime state ${state.runtimeDir}: ${error.message}`);
    }
    log('Delete complete.');
    success = true;
  } finally {
    if (!success) {
      // Release our own lock; never disturb a different lock.
      lock.release();
    }
  }
}

try {
  if (MODE === 'stop') {
    doStop();
  } else if (MODE === 'delete') {
    doDelete();
  } else {
    err('usage: script-ops.mjs stop|delete <factory-home>');
    process.exitCode = 2;
  }
} catch (error) {
  if (error && Number.isInteger(error.cliExitCode)) {
    err(error.message);
    process.exitCode = error.cliExitCode;
  } else {
    err(error && error.message ? error.message : String(error));
    process.exitCode = 1;
  }
}
