import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { recoverTeam } from './apply.mjs';
import { inspectBootstrap } from './bootstrap.mjs';
import { loadAndValidateInputs } from './config.mjs';
import { DockerClient } from './docker.mjs';
import { InstallError } from './errors.mjs';
import { runFreshInstallation, runInstallUpgrade } from './install.mjs';
import { MemberClient } from './member-client.mjs';
import { planInstallationMigration } from './migration.mjs';
import { parseTeamOptions, validateFlowForTeam, validateMemberPathSafety } from './plan.mjs';
import { redact } from './redact.mjs';
import {
  assertNoSymlinkComponents,
  isSafeRelativePath,
  readInstalledSourceManifest,
  sha256Buffer,
  sha256File,
  validateRevisionObject,
  verifyReleaseManifest,
  writeInstalledSourceManifest,
} from './source.mjs';
import {
  acquireLock,
  ensurePrivateDir,
  isValidOperationId,
  loadAppliedState,
  loadPendingState,
  newOperationId,
  readInstallationId,
  runtimeDir,
  runtimeFile,
  saveAppliedState,
  writePrivateFile,
} from './state.mjs';
import { loadFlowDefinition } from './ui.mjs';

const UPGRADE_SCHEMA_VERSION = 1;
const UPGRADE_PENDING_NAME = 'upgrade-pending.json';
const UPGRADE_DIR_NAME = 'upgrade';
const GATEWAY_URL = 'http://127.0.0.1:9000';
const INSTALLATION_ID_RE = /^[a-f0-9]{32}$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function lstatOrNull(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function errorMessage(error) {
  return redact(error && error.message ? error.message : String(error));
}

function revisionMatches(left, right) {
  if (!left || !right) return false;
  try {
    const a = validateRevisionObject(left);
    const b = validateRevisionObject(right);
    return (
      a.identifier === b.identifier &&
      a.releaseId === b.releaseId &&
      a.commit === b.commit &&
      a.contentDigest === b.contentDigest &&
      a.modified === b.modified
    );
  } catch {
    return false;
  }
}

function describeRevision(revision) {
  if (!revision) return 'not recorded';
  const parts = [revision.identifier];
  if (revision.releaseId && revision.releaseId !== revision.identifier) parts.push(`release=${revision.releaseId}`);
  if (revision.commit) parts.push(`commit=${revision.commit}`);
  parts.push(`digest=${revision.contentDigest.slice(0, 16)}`);
  parts.push(revision.modified ? 'modified=true' : 'modified=false');
  return parts.join(', ');
}

function timeoutFromEnv(env, name, fallback) {
  const raw = env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

function defaultTimeouts() {
  const env = process.env;
  const dockerHealth = timeoutFromEnv(env, 'FACTORY_INSTALL_DOCKER_HEALTH_TIMEOUT_MS', 300000);
  const httpHealth = timeoutFromEnv(env, 'FACTORY_INSTALL_HTTP_HEALTH_TIMEOUT_MS', 60000);
  const uiHealth = timeoutFromEnv(env, 'FACTORY_INSTALL_UI_HEALTH_TIMEOUT_MS', dockerHealth);
  const dockerReady = timeoutFromEnv(env, 'FACTORY_INSTALL_DOCKER_READY_TIMEOUT_MS', 60000);
  return { dockerHealth, httpHealth, uiHealth, dockerReady };
}

function normalizeTarget(target) {
  if (typeof target !== 'string' || target.trim().length === 0) {
    throw new InstallError('--target requires a factory home path');
  }
  const resolved = path.resolve(target);
  if (resolved === path.parse(resolved).root) {
    throw new InstallError(`Refusing to use filesystem root as the factory home: ${resolved}`);
  }
  const stat = lstatOrNull(resolved);
  if (!stat) throw new InstallError(`Target factory home does not exist: ${resolved}`);
  if (stat.isSymbolicLink()) throw new InstallError(`Refusing symbolic link target factory home: ${resolved}`);
  if (!stat.isDirectory()) throw new InstallError(`Target is not a directory: ${resolved}`);
  const marker = lstatOrNull(path.join(resolved, '.factory-home'));
  if (!marker || marker.isSymbolicLink() || !marker.isFile()) {
    throw new InstallError(`Refusing target: missing or invalid .factory-home marker in ${resolved}`);
  }
  return fs.realpathSync(resolved);
}

export function parseUpgradeArgs(args) {
  const input = Array.isArray(args) ? [...args] : [];
  const result = {
    mode: null,
    target: null,
    remaining: [],
    errors: [],
  };
  let targetSeen = false;
  for (let index = 0; index < input.length; index += 1) {
    const arg = input[index];
    if (arg === '--help' || arg === '-h') {
      result.help = true;
      continue;
    }
    if (arg === '--plan' || arg === '--apply') {
      const mode = arg.slice(2);
      if (result.mode) result.errors.push(`Choose exactly one of --plan or --apply (saw --${result.mode} and ${arg})`);
      else result.mode = mode;
      continue;
    }
    if (arg === '--target') {
      const value = input[index + 1];
      index += 1;
      if (!value) {
        result.errors.push('--target requires a factory home path');
        continue;
      }
      if (targetSeen) result.errors.push('--target may only be specified once');
      targetSeen = true;
      result.target = value;
      continue;
    }
    if (arg.startsWith('--target=')) {
      const value = arg.slice('--target='.length);
      if (!value) result.errors.push('--target requires a factory home path');
      if (targetSeen) result.errors.push('--target may only be specified once');
      targetSeen = true;
      result.target = value;
      continue;
    }
    result.remaining.push(arg);
  }
  if (result.help) return result;
  if (!result.mode) result.errors.push('Specify --plan or --apply');
  if (!result.target) result.errors.push('--target is required');
  const teamOptions = parseTeamOptions(result.remaining);
  if (teamOptions.errors?.length) result.errors.push(...teamOptions.errors);
  result.options = teamOptions;
  return result;
}

function readIdentityState(root) {
  const runtime = runtimeDir(root);
  const idFile = path.join(runtime, 'installation-id');
  const idStat = lstatOrNull(idFile);
  if (idStat && (idStat.isSymbolicLink() || !idStat.isFile())) {
    throw new InstallError('runtime/installation-id is not a regular file');
  }
  const installationId = readInstallationId(root, { create: false });
  const appliedFile = path.join(runtime, 'applied.json');
  const appliedStat = lstatOrNull(appliedFile);
  if (appliedStat && (appliedStat.isSymbolicLink() || !appliedStat.isFile())) {
    throw new InstallError('runtime/applied.json is not a regular file');
  }
  const applied = loadAppliedState(root, { required: false });
  if (applied && !installationId) {
    throw new InstallError('runtime/applied.json exists but runtime/installation-id is missing');
  }
  if (applied && installationId && applied.installationId !== installationId) {
    throw new InstallError('Installation identity does not match runtime/applied.json');
  }
  const bootstrapFile = path.join(runtime, 'bootstrap.json');
  const bootstrapStat = lstatOrNull(bootstrapFile);
  if (bootstrapStat && (bootstrapStat.isSymbolicLink() || !bootstrapStat.isFile())) {
    throw new InstallError('runtime/bootstrap.json is not a regular file');
  }
  return {
    installationId,
    applied,
    hasApplied: Boolean(applied),
    hasBootstrapFile: Boolean(bootstrapStat),
  };
}

function upgradeOperationDir(root, operationId) {
  if (!isValidOperationId(operationId)) throw new InstallError(`Invalid upgrade operation id: ${operationId}`);
  return path.join(runtimeDir(root), UPGRADE_DIR_NAME, operationId);
}

function readUpgradePending(root) {
  const file = runtimeFile(root, UPGRADE_PENDING_NAME);
  const stat = lstatOrNull(file);
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new InstallError('runtime/upgrade-pending.json is not a regular file');
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new InstallError(`Invalid upgrade journal JSON: ${error.message}`);
  }
  if (!isPlainObject(parsed) || parsed.schemaVersion !== UPGRADE_SCHEMA_VERSION) {
    throw new InstallError('Unsupported upgrade journal schema version');
  }
  if (!isValidOperationId(parsed.operationId)) throw new InstallError('Invalid upgrade journal operation id');
  if (typeof parsed.phase !== 'string' || parsed.phase.length === 0) {
    throw new InstallError('Invalid upgrade journal phase');
  }
  if (!isPlainObject(parsed.releaseRevision)) throw new InstallError('Invalid upgrade journal release revision');
  validateRevisionObject(parsed.releaseRevision, 'upgrade journal release revision');
  if (parsed.previousSourceRevision) validateRevisionObject(parsed.previousSourceRevision, 'upgrade journal previous source revision');
  if (parsed.previousAppliedRevision) validateRevisionObject(parsed.previousAppliedRevision, 'upgrade journal previous applied revision');
  if (!Array.isArray(parsed.files)) throw new InstallError('Invalid upgrade journal file backups');
  return parsed;
}

const UPGRADE_JOURNAL_PHASES = new Set([
  'prepared',
  'source-switched',
  'migration-started',
  'migration-verified',
  'committed',
]);
const UPGRADE_JOURNAL_STATE_MODES = new Set(['applied', 'legacy', 'bootstrap']);

function assertSymlinkFreeDirectory(root, relative) {
  if (!isSafeRelativePath(relative)) throw new InstallError(`Invalid upgrade journal directory: ${relative}`);
  let current = root;
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    const stat = lstatOrNull(current);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new InstallError(`Invalid upgrade journal: operation directory ${relative} is missing, not a directory, or a symbolic link`);
    }
  }
}

function validateUpgradeJournal(root, journal, verified) {
  if (!isPlainObject(journal)) throw new InstallError('Invalid upgrade journal');
  if (journal.schemaVersion !== UPGRADE_SCHEMA_VERSION) {
    throw new InstallError('Unsupported upgrade journal schema version');
  }
  if (!isValidOperationId(journal.operationId)) throw new InstallError('Invalid upgrade journal operation id');
  if (typeof journal.targetRoot !== 'string' || path.resolve(journal.targetRoot) !== root) {
    throw new InstallError('Upgrade journal target does not match this factory home');
  }
  if (!UPGRADE_JOURNAL_PHASES.has(journal.phase)) {
    throw new InstallError(`Invalid upgrade journal phase: ${JSON.stringify(journal.phase)}`);
  }
  if (!UPGRADE_JOURNAL_STATE_MODES.has(journal.stateMode)) {
    throw new InstallError('Invalid upgrade journal state mode');
  }
  const journalRevision = validateRevisionObject(journal.releaseRevision, 'upgrade journal release revision');
  if (!verified || !revisionMatches(journalRevision, verified.revision)) {
    throw new InstallError(
      `Upgrade journal was created for release ${journalRevision.identifier} (${journalRevision.contentDigest.slice(0, 16)}), not the retry release ${verified?.revision?.identifier || 'unknown'}; use the original external release to recover`,
    );
  }
  if (!Number.isSafeInteger(journal.previousGeneration) || journal.previousGeneration < 0) {
    throw new InstallError('Invalid upgrade journal previous generation');
  }
  if (journal.previousSourceRevision) validateRevisionObject(journal.previousSourceRevision, 'upgrade journal previous source revision');
  if (journal.previousAppliedRevision) validateRevisionObject(journal.previousAppliedRevision, 'upgrade journal previous applied revision');
  if (!Array.isArray(journal.files)) throw new InstallError('Invalid upgrade journal file backups');

  const runtimeRelative = 'runtime';
  assertSymlinkFreeDirectory(root, runtimeRelative);
  assertSymlinkFreeDirectory(root, 'runtime/upgrade');
  const operationRelative = `runtime/upgrade/${journal.operationId}`;
  assertSymlinkFreeDirectory(root, operationRelative);
  assertSymlinkFreeDirectory(root, `${operationRelative}/files`);

  const allowedPaths = new Set([
    ...(verified.files || []).map((entry) => entry.path),
    'release-manifest.json',
    'runtime/source-manifest.json',
  ]);
  const seenPaths = new Set();
  const seenBackups = new Set();
  const opDir = upgradeOperationDir(root, journal.operationId);
  for (const entry of journal.files) {
    if (!isPlainObject(entry)) throw new InstallError('Invalid upgrade journal file entry');
    if (!isSafeRelativePath(entry.path) || !allowedPaths.has(entry.path)) {
      throw new InstallError(`Upgrade journal contains a path outside this release's managed source/metadata files: ${JSON.stringify(entry.path)}`);
    }
    if (seenPaths.has(entry.path)) throw new InstallError(`Upgrade journal contains duplicate path: ${entry.path}`);
    seenPaths.add(entry.path);
    if (typeof entry.existed !== 'boolean') throw new InstallError(`Invalid upgrade journal existed flag for ${entry.path}`);
    // The target path must not currently escape via a symbolic link component.
    inspectTargetPathForWrite(root, entry.path);
    if (!entry.existed) {
      if (entry.backup !== undefined || entry.sha256 !== undefined || entry.mode !== undefined || entry.size !== undefined) {
        throw new InstallError(`Invalid upgrade journal backup fields for missing original ${entry.path}`);
      }
      continue;
    }
    if (typeof entry.backup !== 'string' || !/^files\/[0-9]{4}\.bin$/.test(entry.backup)) {
      throw new InstallError(`Invalid upgrade journal backup reference for ${entry.path}`);
    }
    if (seenBackups.has(entry.backup)) throw new InstallError(`Upgrade journal contains duplicate backup reference: ${entry.backup}`);
    seenBackups.add(entry.backup);
    if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
      throw new InstallError(`Invalid upgrade journal backup checksum for ${entry.path}`);
    }
    if (!Number.isSafeInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777) {
      throw new InstallError(`Invalid upgrade journal backup mode for ${entry.path}`);
    }
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
      throw new InstallError(`Invalid upgrade journal backup size for ${entry.path}`);
    }
    const backupRelative = `${operationRelative}/${entry.backup}`;
    assertNoSymlinkComponents(root, backupRelative);
    const backupPath = path.join(opDir, ...entry.backup.split('/'));
    const stat = lstatOrNull(backupPath);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      throw new InstallError(`Invalid upgrade journal backup file for ${entry.path}`);
    }
    const buffer = fs.readFileSync(backupPath);
    if (buffer.length !== entry.size || sha256Buffer(buffer) !== entry.sha256) {
      throw new InstallError(`Upgrade journal backup checksum mismatch for ${entry.path}`);
    }
  }
  return journal;
}

function journalPreviousGeneration(journal) {
  return Number.isSafeInteger(journal?.previousGeneration) && journal.previousGeneration >= 0
    ? journal.previousGeneration
    : 0;
}

function appliedGenerationCommitted(journal, applied) {
  return Boolean(
    applied &&
      Number.isSafeInteger(applied.generation) &&
      applied.generation > journalPreviousGeneration(journal),
  );
}

function writeUpgradePending(root, journal) {
  journal.schemaVersion = UPGRADE_SCHEMA_VERSION;
  journal.updatedAt = new Date().toISOString();
  writePrivateFile(runtimeFile(root, UPGRADE_PENDING_NAME), `${JSON.stringify(journal, null, 2)}\n`);
  return journal;
}

function removeUpgradeJournal(root, journal) {
  fs.rmSync(runtimeFile(root, UPGRADE_PENDING_NAME), { force: true });
  if (journal?.operationId) {
    fs.rmSync(upgradeOperationDir(root, journal.operationId), { recursive: true, force: true });
  }
  try {
    const parent = path.join(runtimeDir(root), UPGRADE_DIR_NAME);
    if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
  } catch {
    // Ignore empty-directory cleanup failures.
  }
}

function writeBufferPrivate(filePath, buffer) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, buffer);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch { /* best effort */ }
}

function writeBufferAtomic(filePath, buffer, mode = 0o644) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    fs.writeFileSync(fd, buffer);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(tmp, mode & 0o777);
    fs.renameSync(tmp, filePath);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

function targetFileState(root, relative) {
  if (!isSafeRelativePath(relative)) throw new InstallError(`Unsafe managed path: ${relative}`);
  try {
    assertNoSymlinkComponents(root, relative, { allowMissing: true });
  } catch (error) {
    return { unsafe: error.message };
  }
  const full = path.join(root, ...relative.split('/'));
  const stat = lstatOrNull(full);
  if (!stat) return { exists: false };
  if (stat.isSymbolicLink()) return { unsafe: `symbolic link at ${relative}` };
  if (!stat.isFile()) return { unsafe: `non-regular file at ${relative}` };
  return {
    exists: true,
    hash: sha256File(full),
    mode: stat.mode & 0o777,
    size: stat.size,
  };
}

function inspectTargetPathForWrite(root, relative) {
  if (!isSafeRelativePath(relative)) throw new InstallError(`Unsafe managed target path: ${relative}`);
  assertNoSymlinkComponents(root, relative, { allowMissing: true });
  const parent = path.dirname(path.join(root, ...relative.split('/')));
  let current = root;
  for (const part of path.relative(root, parent).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = lstatOrNull(current);
    if (!stat) break;
    if (stat.isSymbolicLink()) throw new InstallError(`Refusing symbolic link directory for ${relative}`);
    if (!stat.isDirectory()) throw new InstallError(`Refusing non-directory parent for ${relative}`);
  }
}

function readTargetReleaseManifestRaw(root) {
  const relative = 'release-manifest.json';
  const state = targetFileState(root, relative);
  if (state.unsafe) return { unsafe: state.unsafe };
  if (!state.exists) return { exists: false };
  return { exists: true, hash: state.hash, raw: fs.readFileSync(path.join(root, relative)) };
}

function inspectSourcePlan({ root, verified, installedManifest }) {
  const blockers = [];
  const actions = [];
  let unchanged = 0;
  let localModified = 0;
  const localModifications = [];
  const knownMatches = installedManifest ? [] : [];

  let closestKnown = null;
  if (!installedManifest) {
    for (const known of verified.manifest.knownReleases || []) {
      const entries = Object.entries(known.files || {});
      if (entries.length === 0) continue;
      let matched = 0;
      for (const [relative, expectedHash] of entries) {
        const state = targetFileState(root, relative);
        if (!state.unsafe && state.exists && state.hash === expectedHash) matched += 1;
      }
      if (matched === entries.length) knownMatches.push(known);
      if (!closestKnown || matched > closestKnown.matched) {
        closestKnown = { id: known.id, label: known.label || known.id, matched, total: entries.length };
      }
    }
    if (knownMatches.length > 0) closestKnown = null;
    else if (closestKnown && closestKnown.matched < Math.ceil(closestKnown.total * 0.8)) closestKnown = null;
  }

  for (const entry of verified.files) {
    const state = targetFileState(root, entry.path);
    if (state.unsafe) {
      blockers.push(`Unsafe target path for ${entry.path}: ${state.unsafe}`);
      actions.push({ path: entry.path, action: 'blocked', reason: state.unsafe, blocked: true });
      continue;
    }
    if (!state.exists) {
      actions.push({
        path: entry.path,
        action: 'add',
        reason: 'new managed release file',
        sha256: entry.sha256,
        mode: entry.mode,
      });
      continue;
    }
    if (state.hash === entry.sha256) {
      unchanged += 1;
      actions.push({ path: entry.path, action: 'keep', reason: 'matches release', sha256: entry.sha256, mode: entry.mode });
      continue;
    }
    let reason;
    let modifiedLocally = false;
    if (installedManifest) {
      const previous = installedManifest.filesByPath.get(entry.path);
      if (previous && previous.sha256 === state.hash) {
        reason = `upgrade from ${describeRevision(installedManifest.revision)}`;
      } else if (previous) {
        modifiedLocally = true;
        reason = `locally modified (installed manifest ${previous.sha256.slice(0, 12)}, found ${state.hash.slice(0, 12)})`;
      } else {
        modifiedLocally = true;
        reason = 'local file is not recorded in the installed source manifest';
      }
    } else {
      const matchingKnown = (verified.manifest.knownReleases || []).filter(
        (known) => known.files?.[entry.path] === state.hash,
      );
      if (matchingKnown.length > 0) {
        reason = `upgrade from known release ${matchingKnown.map((known) => known.label || known.id).join(' / ')}`;
      } else {
        modifiedLocally = true;
        reason = 'locally modified or unknown pre-manifest source';
      }
    }
    if (modifiedLocally) {
      localModified += 1;
      localModifications.push(entry.path);
    }
    actions.push({
      path: entry.path,
      action: 'update',
      reason,
      localModified: modifiedLocally,
      sha256: entry.sha256,
      oldSha256: state.hash,
      mode: entry.mode,
    });
  }

  const metadataRelative = 'release-manifest.json';
  const metadataState = readTargetReleaseManifestRaw(root);
  let metadataAction;
  const releaseManifestRaw = Buffer.from(verified.raw, 'utf8');
  if (metadataState.unsafe) {
    blockers.push(`Unsafe target path for ${metadataRelative}: ${metadataState.unsafe}`);
    metadataAction = { path: metadataRelative, action: 'blocked', reason: metadataState.unsafe, blocked: true, kind: 'metadata' };
  } else if (!metadataState.exists) {
    metadataAction = { path: metadataRelative, action: 'add', reason: 'release metadata', kind: 'metadata', content: releaseManifestRaw, mode: 0o644 };
  } else if (metadataState.hash !== sha256Buffer(releaseManifestRaw)) {
    metadataAction = { path: metadataRelative, action: 'update', reason: 'release metadata updated', kind: 'metadata', content: releaseManifestRaw, mode: 0o644 };
  } else {
    metadataAction = { path: metadataRelative, action: 'keep', reason: 'matches release metadata', kind: 'metadata', content: releaseManifestRaw, mode: 0o644 };
  }

  const changes = actions.filter((action) => action.action !== 'keep');
  if (metadataAction.action !== 'keep') changes.push({ ...metadataAction, kind: 'metadata' });
  const changedPaths = changes.map((action) => action.path);
  const imageImpact = {
    memberRuntime: changedPaths.some((relative) => relative.startsWith('docker/team-member/')),
    uiSource: changedPaths.some((relative) => relative.startsWith('ui/')),
    templates: changedPaths.some((relative) => relative.startsWith('templates/')),
    installer: changedPaths.some((relative) => relative.startsWith('tools/install/') || /^(install|upgrade|team|stop|delete)\.sh$/.test(relative)),
  };
  return {
    actions,
    metadataAction,
    changes,
    changedPaths,
    unchanged,
    localModified,
    localModifications,
    knownMatches,
    closestKnown,
    imageImpact,
    blockers,
    noSourceChanges: changes.length === 0,
  };
}

function migrationHasChanges(migration) {
  if (!migration) return true;
  if (!migration.ok) return true;
  return !(migration.actions || []).every((entry) => entry.action === 'keep');
}

async function inspectUpgrade({
  target,
  releaseRoot,
  options = null,
  docker = null,
  memberClient = null,
  lockHeld = false,
  skipPendingUpgrade = false,
  now = Date.now,
} = {}) {
  const teamOptions = options || {
    drainTimeout: 300,
    drainTimeoutExplicit: false,
    restores: [],
    roleSources: {},
    errors: [],
  };
  const blockers = [];
  const warnings = [];
  let root;
  let verified;
  try {
    root = normalizeTarget(target);
  } catch (error) {
    return {
      ok: false,
      exitCode: 2,
      noChanges: false,
      blockers: [errorMessage(error)],
      warnings,
      text: `Upgrade plan blocked:\n- ${errorMessage(error)}\n`,
      target: target || null,
    };
  }
  try {
    verified = verifyReleaseManifest(releaseRoot);
  } catch (error) {
    return {
      ok: false,
      exitCode: 2,
      noChanges: false,
      blockers: [errorMessage(error)],
      warnings,
      text: `Upgrade plan blocked:\n- ${errorMessage(error)}\n`,
      target: root,
    };
  }
  if (teamOptions.errors?.length) blockers.push(...teamOptions.errors);

  let identity;
  let installedManifest = null;
  let pendingUpgrade = null;
  let pendingInstaller = null;
  try {
    identity = readIdentityState(root);
  } catch (error) {
    blockers.push(errorMessage(error));
    identity = { installationId: null, applied: null, hasApplied: false, hasBootstrapFile: false };
  }
  try {
    installedManifest = readInstalledSourceManifest(root);
  } catch (error) {
    blockers.push(errorMessage(error));
  }
  try {
    pendingUpgrade = readUpgradePending(root);
    if (pendingUpgrade) validateUpgradeJournal(root, pendingUpgrade, verified);
  } catch (error) {
    blockers.push(errorMessage(error));
  }
  try {
    pendingInstaller = loadPendingState(root);
  } catch (error) {
    blockers.push(errorMessage(error));
  }
  if (pendingUpgrade && !skipPendingUpgrade) {
    blockers.push(
      `Interrupted upgrade ${pendingUpgrade.operationId} (phase ${pendingUpgrade.phase}) is pending; run ./upgrade.sh --target ${root} --apply from the external release to recover`,
    );
  }
  if (pendingInstaller && !pendingUpgrade) {
    blockers.push(
      `An interrupted operation (${pendingInstaller.operationId}, phase ${pendingInstaller.phase}) is pending; run .factory/team.sh recover before upgrading`,
    );
  }
  if (lstatOrNull(runtimeFile(root, 'emergency-stop.json'))) {
    blockers.push('Factory was emergency-stopped; run .factory/install.sh for an explicit restart before upgrading');
  }

  const sourcePlan = inspectSourcePlan({ root, verified, installedManifest });
  blockers.push(...sourcePlan.blockers);

  let inputs = null;
  let flowDefinition = null;
  let stateMode = 'unknown';
  let bootstrapInfo = null;
  let migration = null;
  const mapStat = lstatOrNull(path.join(root, 'members-map.yaml'));
  if (identity.hasApplied) {
    stateMode = 'applied';
  } else if (mapStat && !mapStat.isSymbolicLink() && mapStat.isFile()) {
    stateMode = 'legacy';
  } else if (identity.hasBootstrapFile || identity.installationId) {
    stateMode = 'bootstrap-candidate';
  }

  try {
    inputs = loadAndValidateInputs(root);
    flowDefinition = loadFlowDefinition(root);
    const flowBlockers = validateFlowForTeam(flowDefinition, inputs.members.map((member) => member.route));
    blockers.push(...flowBlockers);
    blockers.push(...validateMemberPathSafety(root, inputs));
  } catch (error) {
    blockers.push(errorMessage(error));
  }

  let activeDocker = docker;
  let activeMemberClient = memberClient;
  if (inputs && stateMode !== 'unknown' && !activeDocker) {
    activeDocker = new DockerClient();
  }
  if (inputs && activeDocker && !activeMemberClient) {
    activeMemberClient = new MemberClient({
      gatewayUrl: GATEWAY_URL,
      token: inputs.memberApiToken,
      docker: activeDocker,
    });
  }

  if (stateMode === 'bootstrap-candidate') {
    if (!inputs) {
      stateMode = 'bootstrap-unverified';
    } else if (!activeDocker) {
      blockers.push('Docker client is required to verify an interrupted first install');
    } else {
      try {
        bootstrapInfo = inspectBootstrap(root, activeDocker, inputs);
        if (bootstrapInfo) stateMode = 'bootstrap';
        else {
          stateMode = 'unverified';
          blockers.push('No applied generation or published members-map exists and first-install resources could not be verified');
        }
      } catch (error) {
        stateMode = 'bootstrap-unverified';
        blockers.push(`Cannot verify interrupted first install: ${errorMessage(error)}`);
      }
    }
  }

  if (stateMode === 'applied' || stateMode === 'legacy') {
    if (inputs && flowDefinition && activeDocker) {
      try {
        migration = await planInstallationMigration({
          repoRoot: root,
          docker: activeDocker,
          options: { ...teamOptions, errors: [], lockHeld: lockHeld || false },
          memberClient: activeMemberClient,
          inputs,
        });
        if (!migration.ok) {
          for (const blocker of migration.blockers || []) blockers.push(blocker);
        }
      } catch (error) {
        blockers.push(`Migration preview failed: ${errorMessage(error)}`);
      }
    } else if (!activeDocker) {
      blockers.push('Docker client is required to preview the existing installation migration');
    }
  } else if (stateMode === 'unverified') {
    // Blocker already recorded above.
  } else if (stateMode === 'unknown') {
    if (mapStat && (mapStat.isSymbolicLink() || !mapStat.isFile())) {
      blockers.push('members-map.yaml is not a regular file');
    } else {
      blockers.push('Target has no applied generation and no published members-map; refusing to guess how to upgrade it');
    }
  }

  const releaseRevision = verified.revision;
  const installedRevision = installedManifest?.revision || null;
  const appliedRevision = identity.applied?.appliedRevision || null;
  const selectedKnown = sourcePlan.knownMatches.length > 0 ? sourcePlan.knownMatches : [];
  const partialKnown = !installedManifest && selectedKnown.length === 0 ? sourcePlan.closestKnown : null;
  const migrationNoChanges = stateMode === 'applied' && migration && migration.ok && !migrationHasChanges(migration);
  const appliedRevisionMatches = stateMode === 'applied' && revisionMatches(appliedRevision, releaseRevision);
  const noChanges =
    blockers.length === 0 &&
    !pendingUpgrade &&
    sourcePlan.noSourceChanges &&
    stateMode === 'applied' &&
    migrationNoChanges &&
    appliedRevisionMatches;
  const downgrade = stateMode === 'unknown' || stateMode === 'unverified';

  let downtime = false;
  if (sourcePlan.imageImpact.memberRuntime || sourcePlan.imageImpact.uiSource) downtime = true;
  if (migration?.downtime) downtime = true;
  if (migration?.actions?.some((action) => ['replace', 'restart', 'create', 'start'].includes(action.action))) downtime = true;
  if (stateMode === 'bootstrap') downtime = true;

  const lines = [];
  lines.push(`Upgrade plan for ${root}`);
  if (identity.installationId) {
    lines.push(`Installation identity: ${identity.installationId}`);
  } else if (stateMode === 'legacy') {
    lines.push('Installation identity: missing (pre-Phase 16 legacy install; migration will verify and establish identity)');
  } else {
    lines.push('Installation identity: missing or unverified');
  }
  if (stateMode === 'applied') {
    lines.push(`Applied generation: ${identity.applied?.generation ?? 'unknown'}`);
  } else if (stateMode === 'legacy') {
    lines.push('Applied generation: none (legacy published members-map)');
  } else if (stateMode === 'bootstrap' || stateMode === 'bootstrap-candidate' || stateMode === 'bootstrap-unverified') {
    lines.push('Applied generation: none (interrupted first install; verified bootstrap retry required)');
  }
  if (installedRevision) {
    lines.push(`Installed source revision: ${describeRevision(installedRevision)}`);
  } else if (selectedKnown.length > 0) {
    lines.push(
      `Installed source revision: unknown (no source manifest; managed files match known release ${selectedKnown
        .map((known) => known.id)
        .join(', ')})`,
    );
  } else if (partialKnown) {
    lines.push(
      `Installed source revision: unknown (no source manifest; ${partialKnown.matched}/${partialKnown.total} managed files match known release ${partialKnown.id}; differences are flagged)`,
    );
  } else {
    lines.push('Installed source revision: unknown (no source manifest; no complete known release match)');
  }
  if (appliedRevision) {
    lines.push(`Last applied revision: ${describeRevision(appliedRevision)}`);
  } else {
    lines.push('Last applied revision: not recorded (pre-Phase 17 applied state)');
  }
  lines.push(`Release: ${describeRevision(releaseRevision)}`);
  if (sourcePlan.knownMatches.length === 0 && !installedManifest && verified.manifest.knownReleases?.length > 0) {
    warnings.push(
      partialKnown
        ? `Pre-manifest source partially matches known release ${partialKnown.id}; differing files are reported as local modifications`
        : 'Pre-manifest source does not match any bundled known release; differences are reported as local modifications',
    );
  }

  lines.push('Managed source files:');
  const sourceChangeLines = sourcePlan.actions.filter((action) => action.action !== 'keep');
  if (sourcePlan.metadataAction.action !== 'keep') {
    sourceChangeLines.push(sourcePlan.metadataAction);
  }
  if (sourceChangeLines.length === 0) {
    lines.push('  no changes');
  } else {
    for (const action of sourceChangeLines.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
      if (action.action === 'blocked') lines.push(`  BLOCKED  ${action.path}: ${action.reason}`);
      else lines.push(`  ${action.action === 'add' ? 'ADD ' : action.action === 'update' && action.localModified ? 'LOCAL-MODIFIED/UPDATE' : action.action === 'update' ? 'UPDATE' : 'INFO'}  ${action.path}: ${action.reason}`);
    }
  }
  lines.push(
    `Managed source summary: ${sourcePlan.changes.length} change(s), ${sourcePlan.unchanged} unchanged, ${sourcePlan.localModified} locally modified`,
  );
  if (sourcePlan.localModifications.length > 0) {
    lines.push(`Local modifications in managed files: ${sourcePlan.localModifications.join(', ')}`);
  }

  lines.push('Images and services:');
  if (sourcePlan.imageImpact.memberRuntime) {
    lines.push('  member runtime image source changed: docker/team-member images will be rebuilt/resolved during apply; affected members follow the migration drain/replace path');
  }
  if (sourcePlan.imageImpact.uiSource) {
    lines.push('  dashboard image source changed: ui image will be rebuilt and the dashboard may restart during apply');
  }
  if (!sourcePlan.imageImpact.memberRuntime && !sourcePlan.imageImpact.uiSource) {
    lines.push('  no member runtime or dashboard image source changes detected; existing pinned images are reused where possible');
  }
  if (stateMode === 'bootstrap') {
    lines.push('  first-install retry: verified existing resources will be reused; missing services/members may need creation/startup');
  } else if (migration) {
    for (const line of migration.text.split('\n')) {
      if (line.trim().length > 0) lines.push(`  ${line}`);
    }
  } else if (stateMode === 'legacy' || stateMode === 'applied') {
    lines.push('  migration preview unavailable due to blockers');
  }
  lines.push(`Potential downtime: ${downtime ? 'yes (one-time drain/restart window or bootstrap retry)' : 'no'}`);
  if (sourcePlan.imageImpact.memberRuntime || sourcePlan.imageImpact.uiSource) {
    lines.push('Image changes may cause member/UI restarts under the existing migration drain and verification rules.');
  }
  for (const warning of warnings) lines.push(`WARN: ${warning}`);
  for (const blocker of blockers) lines.push(`BLOCKED: ${blocker}`);
  if (noChanges) {
    lines.push('No upgrade changes required.');
  } else if (blockers.length === 0) {
    lines.push(`Run ./upgrade.sh --target ${root} --apply from this release to apply.`);
  }
  const text = `${lines.join('\n')}\n`;
  return {
    ok: blockers.length === 0,
    exitCode: blockers.length === 0 ? 0 : 2,
    noChanges,
    blockers,
    warnings,
    lines,
    text,
    target: root,
    stateMode,
    identity,
    applied: identity.applied,
    installedManifest,
    installedRevision,
    appliedRevision,
    releaseRevision,
    sourcePlan,
    migration,
    bootstrapInfo,
    pendingUpgrade,
    pendingInstaller,
    downtime,
    releaseRoot,
    verified,
    root,
    now,
  };
}

function journalBackupFiles(root, operationId, journal, paths) {
  const upgradeDir = path.join(runtimeDir(root), UPGRADE_DIR_NAME);
  ensurePrivateDir(upgradeDir);
  const opDir = upgradeOperationDir(root, operationId);
  ensurePrivateDir(opDir);
  const filesDir = path.join(opDir, 'files');
  ensurePrivateDir(filesDir);
  const entries = [];
  const sorted = [...new Set(paths)].sort();
  for (let index = 0; index < sorted.length; index += 1) {
    const relative = sorted[index];
    if (!isSafeRelativePath(relative)) throw new InstallError(`Unsafe path for source journal: ${relative}`);
    const full = path.join(root, ...relative.split('/'));
    const stat = lstatOrNull(full);
    if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
      throw new InstallError(`Refusing to journal non-regular source path: ${relative}`);
    }
    if (!stat) {
      entries.push({ path: relative, existed: false });
      continue;
    }
    const buffer = fs.readFileSync(full);
    const backupName = `files/${String(index).padStart(4, '0')}.bin`;
    writeBufferPrivate(path.join(opDir, ...backupName.split('/')), buffer);
    entries.push({
      path: relative,
      existed: true,
      backup: backupName,
      sha256: sha256Buffer(buffer),
      mode: stat.mode & 0o777,
      size: buffer.length,
    });
  }
  journal.files = entries;
  return journal;
}

function restoreSourceFromJournal(root, journal, verified) {
  validateUpgradeJournal(root, journal, verified);
  const opDir = upgradeOperationDir(root, journal.operationId);
  for (const entry of [...journal.files].reverse()) {
    inspectTargetPathForWrite(root, entry.path);
    const full = path.join(root, ...entry.path.split('/'));
    if (!entry.existed) {
      fs.rmSync(full, { force: true });
      continue;
    }
    const backupPath = path.join(opDir, ...entry.backup.split('/'));
    const buffer = fs.readFileSync(backupPath);
    writeBufferAtomic(full, buffer, entry.mode);
  }
}

function collectSourceWritePlan(plan) {
  const writes = [];
  for (const action of plan.sourcePlan.actions) {
    if (action.action === 'keep' || action.action === 'blocked') continue;
    writes.push({ path: action.path, action: action.action, mode: action.mode ?? 0o644, kind: 'source' });
  }
  const metadata = plan.sourcePlan.metadataAction;
  if (metadata.action !== 'keep' && metadata.action !== 'blocked') {
    writes.push({ path: metadata.path, action: metadata.action, mode: metadata.mode ?? 0o644, kind: 'metadata' });
  }
  return writes;
}

function shouldWriteSourceManifest(plan, writes) {
  if (writes.some((entry) => entry.kind === 'source')) return true;
  if (!plan.installedManifest) return true;
  return !revisionMatches(plan.installedManifest.revision, plan.releaseRevision);
}

function revisionSummaryLines(root) {
  const lines = [];
  try {
    const manifest = readInstalledSourceManifest(root);
    lines.push(`Installed source revision: ${manifest ? describeRevision(manifest.revision) : 'unknown (no installed source manifest)'}`);
  } catch (error) {
    lines.push(`Installed source revision: unreadable (${errorMessage(error)})`);
  }
  try {
    const applied = loadAppliedState(root, { required: false });
    lines.push(`Last applied revision: ${applied?.appliedRevision ? describeRevision(applied.appliedRevision) : 'not recorded'}`);
  } catch (error) {
    lines.push(`Last applied revision: unreadable (${errorMessage(error)})`);
  }
  return lines;
}

async function callHook(hooks, name, context) {
  if (typeof hooks?.[name] !== 'function') return;
  await hooks[name](context);
}

function errorIsSimulatedCrash(error) {
  return Boolean(error && (error.simulateCrash === true || error.crash === true || error.code === 'SIMULATE_CRASH'));
}

async function recoverInstallerOperation({ root, docker, memberClient, timeouts, runtimeOptions, operationId }) {
  const recoveryClient = memberClient || new MemberClient({ gatewayUrl: GATEWAY_URL, token: '', docker });
  const result = await recoverTeam({
    repoRoot: root,
    docker,
    memberClient: recoveryClient,
    options: {
      ...(runtimeOptions || {}),
      fromInstaller: true,
      lockAlreadyHeld: true,
      operationId,
      timeouts: { ...(timeouts || {}) },
    },
    timeouts: { ...(timeouts || {}) },
    logger: () => {},
  });
  return result;
}

async function ensureAppliedRevision(root, revision, hooks) {
  const applied = loadAppliedState(root, { required: true });
  if (revisionMatches(applied.appliedRevision, revision)) return applied;
  await callHook(hooks, 'beforeAppliedRevisionWrite', { root, applied, revision });
  const updated = { ...applied, appliedRevision: revision };
  saveAppliedState(root, updated);
  return updated;
}

async function finishCommittedUpgrade({ root, journal, verified, hooks, lines }) {
  validateUpgradeJournal(root, journal, verified);
  const revision = validateRevisionObject(journal.releaseRevision, 'upgrade journal release revision');
  const applied = await ensureAppliedRevision(root, revision, hooks);
  journal.phase = 'committed';
  writeUpgradePending(root, journal);
  await callHook(hooks, 'afterCommit', { root, journal, applied });
  await callHook(hooks, 'beforeCleanup', { root, journal, applied });
  removeUpgradeJournal(root, journal);
  lines.push(`Applied revision: ${describeRevision(revision)}`);
  lines.push(...revisionSummaryLines(root));
  return {
    ok: true,
    exitCode: 0,
    applied,
    lines,
  };
}

async function recoverPendingUpgrade({ root, journal, verified, docker, memberClient, timeouts, runtimeOptions, hooks, lines, lockHeld = true }) {
  try {
    validateUpgradeJournal(root, journal, verified);
  } catch (error) {
    return { ok: false, exitCode: 2, lines: [...lines, `ERROR: ${errorMessage(error)}`], journal };
  }
  lines.push(`Recovering interrupted upgrade ${journal.operationId} (phase ${journal.phase})`);
  let applied = loadAppliedState(root, { required: false });
  let pendingInstaller = null;
  try {
    pendingInstaller = loadPendingState(root);
  } catch (error) {
    return { ok: false, exitCode: 3, lines: [...lines, `ERROR: ${errorMessage(error)}`], journal };
  }
  if (pendingInstaller && pendingInstaller.operationId !== journal.operationId) {
    return {
      ok: false,
      exitCode: 2,
      lines: [
        ...lines,
        `ERROR: Pending installer operation ${pendingInstaller.operationId} does not belong to upgrade operation ${journal.operationId}; refusing recovery`,
      ],
      journal,
    };
  }
  const committedBefore =
    journal.phase === 'committed' ||
    journal.phase === 'migration-verified' ||
    appliedGenerationCommitted(journal, applied);

  if (journal.phase === 'migration-verified' || journal.phase === 'committed') {
    try {
      const done = await finishCommittedUpgrade({ root, journal, verified, hooks, lines });
      return { ok: true, exitCode: 0, committed: true, ...done, lines: done.lines };
    } catch (error) {
      if (errorIsSimulatedCrash(error)) {
        lines.push(`INTERRUPTED: upgrade journal ${journal.operationId} preserved; retry --apply from the external release`);
      } else {
        lines.push(`ERROR: unable to finish committed upgrade cleanup: ${errorMessage(error)}`);
      }
      return { ok: false, exitCode: 3, committed: true, lines };
    }
  }

  if (pendingInstaller) {
    const recovery = await recoverInstallerOperation({
      root,
      docker,
      memberClient,
      timeouts,
      runtimeOptions,
      operationId: journal.operationId,
    });
    if (recovery.exitCode !== 0) {
      return {
        ok: false,
        exitCode: 3,
        lines: [...lines, ...(recovery.lines || []), `ERROR: installer recovery still incomplete for ${journal.operationId}`],
        journal,
      };
    }
    lines.push(...(recovery.lines || []));
    applied = loadAppliedState(root, { required: false });
  }

  const committed = committedBefore || appliedGenerationCommitted(journal, applied);
  if (committed) {
    if (!applied) {
      return {
        ok: false,
        exitCode: 3,
        lines: [...lines, 'ERROR: committed upgrade is missing runtime/applied.json'],
        journal,
      };
    }
    try {
      const done = await finishCommittedUpgrade({ root, journal, verified, hooks, lines });
      return { ok: true, exitCode: 0, committed: true, lines: done.lines, applied: done.applied };
    } catch (error) {
      if (errorIsSimulatedCrash(error)) {
        lines.push(`INTERRUPTED: upgrade journal ${journal.operationId} preserved; retry --apply from the external release`);
      } else {
        lines.push(`ERROR: unable to finish committed upgrade cleanup: ${errorMessage(error)}`);
      }
      return { ok: false, exitCode: 3, committed: true, lines };
    }
  }

  // Pre-commit: restore the previous source before retrying the upgrade.
  try {
    restoreSourceFromJournal(root, journal, verified);
  } catch (error) {
    return {
      ok: false,
      exitCode: 3,
      lines: [...lines, `ERROR: failed to restore previous source: ${errorMessage(error)}`],
      journal,
    };
  }
  removeUpgradeJournal(root, journal);
  lines.push('Previous source files restored; continuing with a fresh upgrade plan.');
  lines.push(...revisionSummaryLines(root));
  return { ok: true, exitCode: 0, recovered: true, committed: false, lines };
}

export async function planUpgrade({
  target,
  releaseRoot,
  options = null,
  docker = null,
  memberClient = null,
  logger = null,
  now = Date.now,
} = {}) {
  const result = await inspectUpgrade({ target, releaseRoot, options, docker, memberClient, now });
  if (typeof logger === 'function') {
    for (const line of result.lines || String(result.text).trimEnd().split('\n')) logger(line);
  }
  return result;
}

export async function applyUpgrade({
  target,
  releaseRoot,
  options = null,
  docker = null,
  memberClient = null,
  timeouts = null,
  runtimeOptions = {},
  hooks = null,
  logger = null,
  now = Date.now,
  sleep = undefined,
} = {}) {
  const lines = [];
  const emit = (message) => {
    const safe = redact(String(message));
    lines.push(safe);
    if (typeof logger === 'function') logger(safe);
  };
  let root;
  let verified;
  try {
    root = normalizeTarget(target);
    verified = verifyReleaseManifest(releaseRoot);
  } catch (error) {
    return {
      ok: false,
      exitCode: 2,
      lines: [`ERROR: ${errorMessage(error)}`],
      error,
    };
  }
  const teamOptions = options || {
    drainTimeout: 300,
    drainTimeoutExplicit: false,
    restores: [],
    roleSources: {},
    errors: [],
  };
  if (teamOptions.errors?.length) {
    return {
      ok: false,
      exitCode: 2,
      lines: teamOptions.errors.map((error) => `ERROR: ${redact(error)}`),
    };
  }
  const effectiveTimeouts = { ...defaultTimeouts(), ...(timeouts || {}), ...((runtimeOptions?.timeouts) || {}) };
  const operationId = newOperationId();
  // Validate any existing journal before taking the lock or touching target state.
  try {
    const existingJournal = readUpgradePending(root);
    if (existingJournal) validateUpgradeJournal(root, existingJournal, verified);
  } catch (error) {
    return { ok: false, exitCode: 2, lines: [`ERROR: ${errorMessage(error)}`] };
  }
  let lock = null;
  let journal = null;
  try {
    lock = acquireLock(root, {
      owner: 'upgrade.sh',
      operationId,
      command: 'upgrade apply',
    });
    let activeDocker = docker;
    if (!activeDocker) activeDocker = new DockerClient();
    let activeMemberClient = memberClient;
    if (!activeMemberClient) {
      try {
        const inputsForClient = loadAndValidateInputs(root);
        activeMemberClient = new MemberClient({
          gatewayUrl: GATEWAY_URL,
          token: inputsForMember(inputsForClient),
          docker: activeDocker,
        });
      } catch {
        activeMemberClient = new MemberClient({ gatewayUrl: GATEWAY_URL, token: '', docker: activeDocker });
      }
    }

    // Recover any interrupted external upgrade before planning the retry.
    try {
      journal = readUpgradePending(root);
      if (journal) validateUpgradeJournal(root, journal, verified);
    } catch (error) {
      return { ok: false, exitCode: 2, lines: [`ERROR: ${errorMessage(error)}`] };
    }
    if (journal) {
      const recovery = await recoverPendingUpgrade({
        root,
        journal,
        verified,
        docker: activeDocker,
        memberClient: activeMemberClient,
        timeouts: effectiveTimeouts,
        runtimeOptions,
        hooks,
        lines: [],
        lockHeld: true,
      });
      for (const line of recovery.lines || []) emit(line);
      if (!recovery.ok) {
        return { ok: false, exitCode: recovery.exitCode || 3, lines, recovered: false, committed: recovery.committed };
      }
      journal = null;
      if (recovery.committed) {
        // ensure revision summary already emitted; verify no remaining changes next.
      }
    } else {
      let pendingInstaller = null;
      try {
        pendingInstaller = loadPendingState(root);
      } catch (error) {
        return { ok: false, exitCode: 2, lines: [...lines, `ERROR: ${errorMessage(error)}`] };
      }
      if (pendingInstaller) {
        return {
          ok: false,
          exitCode: 2,
          lines: [
            ...lines,
            `ERROR: An interrupted operation (${pendingInstaller.operationId}, phase ${pendingInstaller.phase}) is pending; run .factory/team.sh recover before upgrading`,
          ],
        };
      }
    }

    const plan = await inspectUpgrade({
      target: root,
      releaseRoot,
      options: teamOptions,
      docker: activeDocker,
      memberClient: activeMemberClient,
      lockHeld: true,
      now,
    });
    for (const line of plan.lines || []) emit(line);
    if (!plan.ok) {
      return { ok: false, exitCode: plan.exitCode || 2, plan, lines };
    }
    if (plan.noChanges) {
      return { ok: true, exitCode: 0, noChanges: true, plan, lines };
    }

    const writePlan = collectSourceWritePlan(plan);
    const writeSourceManifest = shouldWriteSourceManifest(plan, writePlan);
    const mutationPaths = writePlan.map((entry) => entry.path);
    if (writeSourceManifest) mutationPaths.push('runtime/source-manifest.json');

    journal = {
      schemaVersion: UPGRADE_SCHEMA_VERSION,
      operationId,
      phase: 'prepared',
      targetRoot: root,
      stateMode: plan.stateMode,
      releaseRevision: verified.revision,
      previousSourceRevision: plan.installedRevision || null,
      previousAppliedRevision: plan.appliedRevision || null,
      previousGeneration: plan.identity.applied?.generation ?? 0,
      files: [],
      createdAt: new Date().toISOString(),
    };
    journal = journalBackupFiles(root, operationId, journal, mutationPaths);
    writeUpgradePending(root, journal);
    await callHook(hooks, 'afterJournal', { root, journal, plan });

    // Replace managed source files from the verified release manifest.
    try {
      let index = 0;
      for (const write of writePlan) {
        inspectTargetPathForWrite(root, write.path);
        const sourcePath = path.join(releaseRoot, ...write.path.split('/'));
        const buffer = fs.readFileSync(sourcePath);
        if (write.kind === 'source') {
          const expected = verified.filesByPath.get(write.path);
          if (expected && sha256Buffer(buffer) !== expected.sha256) {
            throw new InstallError(`Release file changed during upgrade: ${write.path}`);
          }
        }
        inspectTargetPathForWrite(root, write.path);
        writeBufferAtomic(path.join(root, ...write.path.split('/')), buffer, write.mode);
        await callHook(hooks, 'afterSourceWrite', { root, journal, plan, write, index });
        index += 1;
      }
      if (writeSourceManifest) {
        inspectTargetPathForWrite(root, 'runtime/source-manifest.json');
        writeInstalledSourceManifest(root, {
          revision: verified.revision,
          files: verified.files,
        });
        await callHook(hooks, 'afterSourceManifest', { root, journal, plan });
      }
      journal.phase = 'source-switched';
      writeUpgradePending(root, journal);
      await callHook(hooks, 'afterSourceSwitch', { root, journal, plan });
    } catch (error) {
      if (errorIsSimulatedCrash(error)) {
        emit(`INTERRUPTED: upgrade journal ${operationId} preserved (phase ${journal.phase}); retry --apply from the external release`);
        return { ok: false, exitCode: 3, lines, interrupted: true, journal, error };
      }
      try {
        restoreSourceFromJournal(root, journal, verified);
        removeUpgradeJournal(root, journal);
        journal = null;
        emit('Upgrade failed during source switch; previous source files restored.');
      } catch (restoreError) {
        emit(`ERROR: source switch failed and restore is incomplete: ${errorMessage(restoreError)}`);
        emit(`RECOVERY REQUIRED: retry ./upgrade.sh --target ${root} --apply from the external release`);
        return { ok: false, exitCode: 3, lines, journal };
      }
      emit(`ERROR: ${errorMessage(error)}`);
      return { ok: false, exitCode: 1, lines, error };
    }

    // Run the existing installer migration/bootstrap retry under the held lock.
    let inputs;
    let flowDefinition;
    try {
      inputs = loadAndValidateInputs(root);
      flowDefinition = loadFlowDefinition(root);
    } catch (error) {
      try {
        restoreSourceFromJournal(root, journal, verified);
        removeUpgradeJournal(root, journal);
        journal = null;
      } catch { /* preserve journal on restore failure */ }
      return { ok: false, exitCode: 2, lines: [...lines, `ERROR: ${errorMessage(error)}`] };
    }

    journal.phase = 'migration-started';
    writeUpgradePending(root, journal);
    await callHook(hooks, 'beforeMigration', { root, journal, plan });

    const migrationRuntimeOptions = {
      ...(runtimeOptions || {}),
      ...teamOptions,
      lockAlreadyHeld: true,
      allowUpgradePending: true,
      operationId,
      errors: [],
    };
    let migrationResult;
    try {
      if (plan.stateMode === 'bootstrap') {
        try {
          await runFreshInstallation({
            repoRoot: root,
            docker: activeDocker,
            inputs,
            flowDefinition,
            installationId: plan.identity.installationId || null,
            operationId,
            timeouts: effectiveTimeouts,
            logger: (line) => emit(line),
            sourceRevision: verified.revision,
          });
          migrationResult = { ok: true, exitCode: 0, lines: [] };
        } catch (error) {
          migrationResult = {
            ok: false,
            exitCode: Number.isInteger(error?.exitCode) ? error.exitCode : 1,
            lines: [`ERROR: ${errorMessage(error)}`],
            error,
          };
        }
      } else {
        migrationResult = await runInstallUpgrade({
          repoRoot: root,
          docker: activeDocker,
          memberClient: activeMemberClient,
          inputs,
          flowDefinition,
          options: migrationRuntimeOptions,
          existingApplied: plan.applied,
          installationId: plan.identity.installationId || plan.applied?.installationId || null,
          operationId,
          lockAlreadyHeld: true,
          timeouts: effectiveTimeouts,
          hooks: runtimeOptions?.hooks || null,
          logger: (line) => emit(line),
          sourceRevision: verified.revision,
          now,
          ...(sleep !== undefined ? { sleep } : {}),
        });
      }
    } catch (error) {
      if (errorIsSimulatedCrash(error)) {
        emit(`INTERRUPTED: upgrade journal ${operationId} preserved during migration; retry --apply from the external release`);
        return { ok: false, exitCode: 3, lines, interrupted: true, journal, error };
      }
      migrationResult = {
        ok: false,
        exitCode: Number.isInteger(error?.exitCode) ? error.exitCode : 1,
        lines: [`ERROR: ${errorMessage(error)}`],
        error,
      };
    }

    if (migrationResult.lines) {
      for (const line of migrationResult.lines) {
        // runInstallUpgrade logger already emitted live lines; avoid duplicates from returned lines.
        if (!lines.includes(redact(String(line)))) emit(line);
      }
    }

    let appliedAfter = null;
    try {
      appliedAfter = loadAppliedState(root, { required: false });
    } catch (error) {
      emit(`ERROR: unable to read applied state after migration: ${errorMessage(error)}`);
    }
    const pendingInstallerAfter = (() => {
      try { return loadPendingState(root); } catch { return null; }
    })();
    const committed = appliedGenerationCommitted(journal, appliedAfter);

    if (migrationResult.ok) {
      try {
        journal.phase = 'migration-verified';
        writeUpgradePending(root, journal);
        await callHook(hooks, 'afterMigration', { root, journal, plan, result: migrationResult });
        if (!appliedAfter) {
          throw new InstallError('Migration reported success without a committed runtime/applied.json');
        }
        if (!revisionMatches(appliedAfter.appliedRevision, verified.revision)) {
          appliedAfter = await ensureAppliedRevision(root, verified.revision, hooks);
        }
        journal.phase = 'committed';
        writeUpgradePending(root, journal);
        await callHook(hooks, 'afterCommit', { root, journal, plan, applied: appliedAfter });
        await callHook(hooks, 'beforeCleanup', { root, journal, plan, applied: appliedAfter });
        removeUpgradeJournal(root, journal);
        journal = null;
        emit(`Applied revision: ${describeRevision(verified.revision)}`);
        for (const line of revisionSummaryLines(root)) emit(line);
        return { ok: true, exitCode: 0, plan, lines, applied: appliedAfter };
      } catch (error) {
        if (errorIsSimulatedCrash(error)) {
          emit(`INTERRUPTED: upgrade journal ${operationId} preserved (phase ${journal?.phase || 'migration-verified'}); retry --apply from the external release`);
          return { ok: false, exitCode: 3, lines, interrupted: true, journal, error };
        }
        emit(`ERROR: commit/cleanup failed after migration verification: ${errorMessage(error)}`);
        emit(`RECOVERY REQUIRED: retry ./upgrade.sh --target ${root} --apply from the external release`);
        return { ok: false, exitCode: 3, lines, journal, error };
      }
    }

    if (committed) {
      // Migration committed but reported incomplete cleanup; finish cleanup/commit.
      try {
        if (pendingInstallerAfter) {
          const recovery = await recoverInstallerOperation({
            root,
            docker: activeDocker,
            memberClient: activeMemberClient,
            timeouts: effectiveTimeouts,
            runtimeOptions,
            operationId: pendingInstallerAfter.operationId || operationId,
          });
          for (const line of recovery.lines || []) {
            if (!lines.includes(redact(String(line)))) emit(line);
          }
          if (recovery.exitCode !== 0) {
            emit(`RECOVERY REQUIRED: committed generation ${appliedAfter?.generation} cleanup incomplete; retry --apply from the external release`);
            return { ok: false, exitCode: 3, lines, journal };
          }
          appliedAfter = loadAppliedState(root, { required: false });
        }
        if (!appliedAfter) throw new InstallError('Committed migration is missing runtime/applied.json');
        if (!revisionMatches(appliedAfter.appliedRevision, verified.revision)) {
          appliedAfter = await ensureAppliedRevision(root, verified.revision, hooks);
        }
        journal.phase = 'committed';
        writeUpgradePending(root, journal);
        await callHook(hooks, 'afterCommit', { root, journal, plan, applied: appliedAfter });
        await callHook(hooks, 'beforeCleanup', { root, journal, plan, applied: appliedAfter });
        removeUpgradeJournal(root, journal);
        journal = null;
        emit(`Applied revision: ${describeRevision(verified.revision)}`);
        for (const line of revisionSummaryLines(root)) emit(line);
        return { ok: true, exitCode: 0, plan, lines, applied: appliedAfter };
      } catch (error) {
        if (errorIsSimulatedCrash(error)) {
          emit(`INTERRUPTED: upgrade journal ${operationId} preserved; retry --apply from the external release`);
        } else {
          emit(`ERROR: unable to finish committed migration cleanup: ${errorMessage(error)}`);
          emit(`RECOVERY REQUIRED: retry ./upgrade.sh --target ${root} --apply from the external release`);
        }
        return { ok: false, exitCode: 3, lines, journal, error };
      }
    }

    // Pre-commit migration failure. Leave crashes/interrupted operations in their journal;
    // recover a completed pre-commit rollback and restore the previous source.
    const interrupted = Boolean(
      migrationResult.interrupted ||
        migrationResult.recovered === false && migrationResult.exitCode === 3 ||
        (migrationResult.lines || []).some((line) => /INTERRUPTED:|Simulated interruption|pending; run .* recover/i.test(String(line))),
    );
    if (interrupted) {
      emit(`INTERRUPTED: upgrade journal ${operationId} preserved (phase ${journal.phase}); retry --apply from the external release`);
      return { ok: false, exitCode: 3, lines, journal, interrupted: true };
    }
    if (pendingInstallerAfter) {
      const recovery = await recoverInstallerOperation({
        root,
        docker: activeDocker,
        memberClient: activeMemberClient,
        timeouts: effectiveTimeouts,
        runtimeOptions,
        operationId: pendingInstallerAfter.operationId || operationId,
      });
      for (const line of recovery.lines || []) {
        if (!lines.includes(redact(String(line)))) emit(line);
      }
      if (recovery.exitCode !== 0) {
        emit(`RECOVERY REQUIRED: pre-commit migration rollback incomplete; retry --apply from the external release`);
        return { ok: false, exitCode: 3, lines, journal };
      }
      appliedAfter = loadAppliedState(root, { required: false });
      const nowCommitted = appliedGenerationCommitted(journal, appliedAfter);
      if (nowCommitted) {
        try {
          const appliedDone = await ensureAppliedRevision(root, verified.revision, hooks);
          journal.phase = 'committed';
          writeUpgradePending(root, journal);
          removeUpgradeJournal(root, journal);
          journal = null;
          emit(`Applied revision: ${describeRevision(verified.revision)}`);
          for (const line of revisionSummaryLines(root)) emit(line);
          return { ok: true, exitCode: 0, plan, lines, applied: appliedDone };
        } catch (error) {
          emit(`ERROR: committed migration cleanup failed: ${errorMessage(error)}`);
          return { ok: false, exitCode: 3, lines, journal };
        }
      }
    }
    try {
      restoreSourceFromJournal(root, journal, verified);
      removeUpgradeJournal(root, journal);
      journal = null;
      emit('Upgrade failed before commit; previous source files restored.');
      for (const line of revisionSummaryLines(root)) emit(line);
    } catch (error) {
      emit(`ERROR: pre-commit source restore failed: ${errorMessage(error)}`);
      emit(`RECOVERY REQUIRED: retry ./upgrade.sh --target ${root} --apply from the external release`);
      return { ok: false, exitCode: 3, lines, journal };
    }
    emit(`ERROR: ${redact(migrationResult.error?.message || migrationResult.lines?.[0] || 'Migration failed')}`);
    return {
      ok: false,
      exitCode: Number.isInteger(migrationResult.exitCode) && migrationResult.exitCode !== 0 ? migrationResult.exitCode : 1,
      lines,
      plan,
      error: migrationResult.error,
    };
  } catch (error) {
    if (journal) {
      if (errorIsSimulatedCrash(error)) {
        emit(`INTERRUPTED: upgrade journal ${journal.operationId} preserved (phase ${journal.phase}); retry --apply from the external release`);
        return { ok: false, exitCode: 3, lines, journal, interrupted: true, error };
      }
      // Best-effort rollback for failures before a migration journal was created.
      try {
        const pending = loadPendingState(root);
        if (!pending && ['prepared', 'source-switched'].includes(journal.phase)) {
          restoreSourceFromJournal(root, journal, verified);
          removeUpgradeJournal(root, journal);
          journal = null;
          emit('Upgrade failed; previous source files restored.');
        } else {
          emit(`ERROR: ${errorMessage(error)}`);
          emit(`RECOVERY REQUIRED: retry ./upgrade.sh --target ${root} --apply from the external release`);
          return { ok: false, exitCode: 3, lines, journal, error };
        }
      } catch (restoreError) {
        emit(`ERROR: restore failed after ${errorMessage(error)}: ${errorMessage(restoreError)}`);
        return { ok: false, exitCode: 3, lines, journal, error };
      }
    }
    emit(`ERROR: ${errorMessage(error)}`);
    return {
      ok: false,
      exitCode: error?.lockActive
        ? 2
        : Number.isInteger(error?.exitCode)
          ? error.exitCode
          : 1,
      lines,
      error,
    };
  } finally {
    if (lock) lock.release();
  }
}

function inputsForMember(inputs) {
  return inputs?.memberApiToken || '';
}

function printUsage() {
  return 'Usage: ./upgrade.sh --target <factory-home> --plan|--apply [--drain-timeout SECONDS] [--restore ROUTE] [--role-source ROUTE=file|live]\n';
}

export async function runUpgradeCli({ releaseRoot, args = [] } = {}) {
  const parsed = parseUpgradeArgs(args);
  if (parsed.help) {
    process.stdout.write(printUsage());
    return { ok: true, exitCode: 0, lines: [printUsage().trimEnd()] };
  }
  if (parsed.errors.length > 0) {
    for (const error of parsed.errors) process.stderr.write(`[upgrade] ERROR ${redact(error)}\n`);
    return { ok: false, exitCode: 2, lines: parsed.errors };
  }
  const common = {
    target: parsed.target,
    releaseRoot,
    options: parsed.options,
  };
  let result;
  if (parsed.mode === 'plan') {
    result = await planUpgrade(common);
  } else {
    result = await applyUpgrade(common);
  }
  const lines = result.lines || (result.text ? result.text.trimEnd().split('\n') : []);
  for (const line of lines) process.stdout.write(`${redact(String(line))}\n`);
  return result;
}

const modulePath = fileURLToPath(import.meta.url);
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const isMain = invokedPath === modulePath;
if (isMain) {
  const releaseRoot = path.resolve(path.dirname(modulePath), '..', '..');
  let exitCode = 0;
  const parsed = parseUpgradeArgs(process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write(printUsage());
  } else if (parsed.errors.length > 0) {
    for (const error of parsed.errors) process.stderr.write(`[upgrade] ERROR ${redact(error)}\n`);
    exitCode = 2;
  } else {
    const fn = parsed.mode === 'plan' ? planUpgrade : applyUpgrade;
    const result = await fn({ target: parsed.target, releaseRoot, options: parsed.options });
    for (const line of result.lines || (result.text ? result.text.trimEnd().split('\n') : [])) {
      process.stdout.write(`${redact(String(line))}\n`);
    }
    exitCode = Number.isInteger(result.exitCode) ? result.exitCode : 0;
  }
  process.exitCode = exitCode;
}
