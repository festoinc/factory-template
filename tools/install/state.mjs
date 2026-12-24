import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { writeFileAtomic } from './atomic.mjs';
import { InstallError } from './errors.mjs';
import { validateRevisionObject } from './source.mjs';

export const STATE_SCHEMA_VERSION = 1;
const INSTALLATION_ID_RE = /^[a-f0-9]{32}$/;
const OPERATION_ID_RE = /^[a-z0-9][a-z0-9-]{5,63}$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function runtimeDir(repoRoot) {
  return path.join(repoRoot, 'runtime');
}

export function runtimeFile(repoRoot, name) {
  return path.join(runtimeDir(repoRoot), name);
}

export function installationIdPath(repoRoot) {
  return runtimeFile(repoRoot, 'installation-id');
}

export function appliedStatePath(repoRoot) {
  return runtimeFile(repoRoot, 'applied.json');
}

export function pendingStatePath(repoRoot) {
  return runtimeFile(repoRoot, 'pending.json');
}

export function lockPath(repoRoot) {
  return runtimeFile(repoRoot, 'install.lock');
}

export function operationsDir(repoRoot) {
  return path.join(runtimeDir(repoRoot), 'operations');
}

export function operationDir(repoRoot, operationId) {
  if (!OPERATION_ID_RE.test(String(operationId ?? ''))) {
    throw new InstallError(`Invalid operation id: ${operationId}`);
  }
  return path.join(operationsDir(repoRoot), operationId);
}

export function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best effort; operator-owned directory.
  }
}

export function writePrivateFile(filePath, content) {
  ensurePrivateDir(path.dirname(filePath));
  writeFileAtomic(filePath, content, 0o600);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Best effort.
  }
}

export function newOperationId() {
  return `op-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
}

export function isValidOperationId(value) {
  return typeof value === 'string' && OPERATION_ID_RE.test(value);
}

export function readInstallationId(repoRoot, { create = false } = {}) {
  const file = installationIdPath(repoRoot);
  if (fs.existsSync(file)) {
    let content;
    try {
      content = fs.readFileSync(file, 'utf8').trim();
    } catch (err) {
      throw new InstallError(`Unable to read installation identity: ${err.message}`);
    }
    if (!INSTALLATION_ID_RE.test(content)) {
      throw new InstallError('Invalid installation identity in runtime/installation-id');
    }
    return content;
  }
  if (!create) return null;
  ensurePrivateDir(runtimeDir(repoRoot));
  const id = crypto.randomBytes(16).toString('hex');
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, `${id}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return id;
}

function validateAppliedShape(state) {
  if (!isPlainObject(state)) throw new InstallError('Invalid applied state: expected an object');
  if (state.schemaVersion !== STATE_SCHEMA_VERSION) {
    throw new InstallError(
      `Unsupported applied state schemaVersion ${JSON.stringify(state.schemaVersion)} (supported: ${STATE_SCHEMA_VERSION})`,
    );
  }
  if (typeof state.installationId !== 'string' || !INSTALLATION_ID_RE.test(state.installationId)) {
    throw new InstallError('Invalid applied state installationId');
  }
  if (!Number.isSafeInteger(state.generation) || state.generation < 0) {
    throw new InstallError('Invalid applied state generation');
  }
  if (!isPlainObject(state.routes)) throw new InstallError('Invalid applied state routes');
  if (state.retired !== undefined && !isPlainObject(state.retired)) {
    throw new InstallError('Invalid applied state retired routes');
  }
  if (state.profiles !== undefined && !isPlainObject(state.profiles)) {
    throw new InstallError('Invalid applied state profiles');
  }
  if (state.recipes !== undefined && !isPlainObject(state.recipes)) {
    throw new InstallError('Invalid applied state recipes');
  }
  if (state.appliedRevision !== undefined) {
    try {
      validateRevisionObject(state.appliedRevision, 'appliedRevision');
    } catch (error) {
      throw new InstallError(`Invalid applied state appliedRevision: ${error.message}`);
    }
  }
  return state;
}

export function loadAppliedState(repoRoot, { required = true } = {}) {
  const file = appliedStatePath(repoRoot);
  if (!fs.existsSync(file)) {
    if (required) {
      throw new InstallError(
        'This installation has no runtime/applied.json state; run .factory/install.sh to migrate it before using team.sh',
      );
    }
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new InstallError(`Invalid applied state JSON: ${err.message}`);
  }
  return validateAppliedShape(parsed);
}

export function saveAppliedState(repoRoot, state) {
  validateAppliedShape(state);
  writePrivateFile(appliedStatePath(repoRoot), `${JSON.stringify(state, null, 2)}\n`);
  return state;
}

export function loadPendingState(repoRoot) {
  const file = pendingStatePath(repoRoot);
  if (!fs.existsSync(file)) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new InstallError(`Invalid pending operation journal: ${err.message}`);
  }
  if (!isPlainObject(parsed) || parsed.schemaVersion !== STATE_SCHEMA_VERSION) {
    throw new InstallError('Unsupported pending operation journal version');
  }
  if (!isValidOperationId(parsed.operationId)) {
    throw new InstallError('Invalid pending operation id');
  }
  if (typeof parsed.phase !== 'string' || parsed.phase.length === 0) {
    throw new InstallError('Invalid pending operation phase');
  }
  return parsed;
}

export function savePendingState(repoRoot, pending) {
  if (!isPlainObject(pending) || pending.schemaVersion !== STATE_SCHEMA_VERSION) {
    throw new InstallError('Invalid pending operation state');
  }
  writePrivateFile(pendingStatePath(repoRoot), `${JSON.stringify(pending, null, 2)}\n`);
  return pending;
}

export function clearPendingState(repoRoot, operationId = null) {
  const file = pendingStatePath(repoRoot);
  if (!fs.existsSync(file)) return;
  if (operationId) {
    try {
      const current = loadPendingState(repoRoot);
      if (current && current.operationId !== operationId) return;
    } catch {
      // A corrupt journal still belongs to an interrupted operation; caller decides.
    }
  }
  fs.rmSync(file, { force: true });
}

export function createOperationJournal(repoRoot, operationId, initial = {}) {
  const dir = operationDir(repoRoot, operationId);
  ensurePrivateDir(operationsDir(repoRoot));
  ensurePrivateDir(dir);
  ensurePrivateDir(path.join(dir, 'roles'));
  ensurePrivateDir(path.join(dir, 'outputs'));
  const pending = {
    schemaVersion: STATE_SCHEMA_VERSION,
    operationId,
    phase: initial.phase ?? 'preflight',
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    expected: initial.expected ?? {},
    affectedRoutes: initial.affectedRoutes ?? [],
    actions: [],
    rollback: {},
    ...initial,
  };
  pending.schemaVersion = STATE_SCHEMA_VERSION;
  pending.operationId = operationId;
  return savePendingState(repoRoot, pending);
}

export function updatePendingState(repoRoot, pending, patch = {}) {
  const next = {
    ...pending,
    ...patch,
    expected: { ...(pending.expected ?? {}), ...(patch.expected ?? {}) },
    rollback: { ...(pending.rollback ?? {}), ...(patch.rollback ?? {}) },
    actions: patch.actions ? patch.actions : pending.actions ?? [],
    updatedAt: new Date().toISOString(),
  };
  return savePendingState(repoRoot, next);
}

export function writeJournalFile(repoRoot, operationId, relative, content) {
  const dir = operationDir(repoRoot, operationId);
  const safeRelative = String(relative).split('/').filter((part) => part && part !== '.' && part !== '..');
  const target = path.resolve(dir, ...safeRelative);
  const prefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
  if (!target.startsWith(prefix)) {
    throw new InstallError(`Refusing to write journal file outside operation directory: ${relative}`);
  }
  writePrivateFile(target, content);
  return target;
}

export function readJournalFile(repoRoot, operationId, relative) {
  const dir = operationDir(repoRoot, operationId);
  const safeRelative = String(relative).split('/').filter((part) => part && part !== '.' && part !== '..');
  const target = path.resolve(dir, ...safeRelative);
  const prefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
  if (!target.startsWith(prefix)) {
    throw new InstallError(`Refusing to read journal file outside operation directory: ${relative}`);
  }
  if (!fs.existsSync(target)) return null;
  return fs.readFileSync(target, 'utf8');
}

export function removeOperationDir(repoRoot, operationId) {
  const dir = operationDir(repoRoot, operationId);
  fs.rmSync(dir, { recursive: true, force: true });
}

function processStartTime(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = raw.lastIndexOf(')');
    if (close < 0) return null;
    const fields = raw.slice(close + 2).split(/\s+/);
    // Field 22 in /proc/<pid>/stat is starttime; fields after comm start at field 3.
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

function processAlive(pid, recordedStartTime = null, recordedHost = null) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  const host = recordedHost || os.hostname();
  if (host !== os.hostname()) return true; // Cannot verify a remote host; never guess stale.
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err && err.code === 'ESRCH') return false;
    if (err && err.code === 'EPERM') return true;
    return true;
  }
  if (recordedStartTime) {
    const current = processStartTime(pid);
    if (current && current !== recordedStartTime) return false;
  }
  return true;
}

export function inspectLock(repoRoot, { pid = process.pid, hostname = os.hostname() } = {}) {
  const file = lockPath(repoRoot);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { present: false, active: false, file };
    return { present: true, active: true, file, error: `Unable to read install lock: ${err.message}` };
  }
  let info = null;
  try {
    info = JSON.parse(raw);
  } catch {
    info = null;
  }
  if (!isPlainObject(info) || !Number.isSafeInteger(info.pid) || info.pid <= 0) {
    return { present: true, active: true, file, malformed: true, info: null };
  }
  const active = info.pid === pid || processAlive(info.pid, info.processStartTime ?? null, info.hostname ?? null);
  return {
    present: true,
    active,
    stale: !active,
    file,
    info,
  };
}

function lockFailureMessage(lock) {
  const info = lock.info || {};
  const operation = info.operationId || info.operation || 'unknown operation';
  const owner = info.owner || 'unknown writer';
  const pid = info.pid ? `pid ${info.pid}` : 'unknown pid';
  if (lock.malformed) {
    return `An unreadable installation lock exists at ${lock.file}; inspect and remove it only after confirming no writer is active.`;
  }
  if (lock.active) {
    return `Installation lock is held by ${owner} (${pid}, operation ${operation}). Wait for it to finish, then run .factory/team.sh recover if an apply was interrupted.`;
  }
  return `A stale installation lock from ${owner} (${pid}, operation ${operation}) was detected; retry to reclaim it.`;
}

export function acquireLock(repoRoot, {
  owner = 'team.sh',
  operationId = null,
  command = null,
  staleRecovery = true,
} = {}) {
  const file = lockPath(repoRoot);
  ensurePrivateDir(runtimeDir(repoRoot));
  const token = crypto.randomBytes(12).toString('hex');
  const payload = {
    pid: process.pid,
    hostname: os.hostname(),
    processStartTime: processStartTime(process.pid),
    owner,
    operationId,
    command,
    lockToken: token,
    acquiredAt: new Date().toISOString(),
  };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return { ...payload, file, release() { releaseLock(repoRoot, token); } };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        throw new InstallError(`Unable to acquire installation lock: ${err.message}`);
      }
      const lock = inspectLock(repoRoot);
      if (lock.present && lock.stale && staleRecovery) {
        try {
          fs.rmSync(file, { force: true });
        } catch {
          // Another writer may have replaced it; retry inspection.
        }
        continue;
      }
      throw new InstallError(lockFailureMessage(lock), { lockActive: true, lock: lock.info ?? null });
    }
  }
  throw new InstallError('Unable to acquire installation lock: concurrent writer activity');
}

export function releaseLock(repoRoot, token = null) {
  const file = lockPath(repoRoot);
  if (!fs.existsSync(file)) return false;
  if (token === null) {
    fs.rmSync(file, { force: true });
    return true;
  }
  try {
    const info = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (info && info.lockToken === token) {
      fs.rmSync(file, { force: true });
      return true;
    }
  } catch {
    // Never remove a lock whose ownership cannot be verified.
  }
  return false;
}

export function listOperationArtifacts(repoRoot) {
  const root = operationsDir(repoRoot);
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && isValidOperationId(entry.name))
    .map((entry) => entry.name)
    .sort();
}

export function hasPendingRecovery(repoRoot) {
  if (fs.existsSync(pendingStatePath(repoRoot))) return true;
  return listOperationArtifacts(repoRoot).length > 0;
}

export function installationLabels(installationId, role, route) {
  const labels = {
    'factory.managed': 'true',
    'factory.installation': installationId,
    'factory.role': role,
  };
  if (route !== undefined) labels['factory.route'] = route;
  return labels;
}

export function stableHash(value) {
  const seen = new WeakSet();
  const normalize = (input) => {
    if (input === null || typeof input !== 'object') return input;
    if (seen.has(input)) return null;
    seen.add(input);
    if (Array.isArray(input)) return input.map(normalize);
    const out = {};
    for (const key of Object.keys(input).sort()) out[key] = normalize(input[key]);
    return out;
  };
  return crypto.createHash('sha256').update(JSON.stringify(normalize(value))).digest('hex');
}
