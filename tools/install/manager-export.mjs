import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

import { InstallError } from './errors.mjs';
import { inspectPublishedOutputs } from './outputs.mjs';
import { assertNoSymlinkComponents, isSafeRelativePath, sha256Buffer } from './source.mjs';
import {
  acquireLock,
  listOperationArtifacts,
  loadAppliedState,
  loadPendingState,
  runtimeFile,
} from './state.mjs';
import { appliedWorkflowRelativePath } from './generators.mjs';

export const MANAGER_BUNDLE_SCHEMA_VERSION = 1;
export const DEFAULT_MANAGER_BASE_URL = 'http://127.0.0.1:9000';
export const MANAGER_BUNDLE_FILES = Object.freeze([
  'API.md',
  'MANAGER.md',
  'PROJECT.md',
  'how_to_work_with_tasks.md',
  'members-map.yaml',
]);

const HOST_TEXT_FILES = Object.freeze([
  'MANAGER.md',
  'API.md',
  'PROJECT.md',
  'how_to_work_with_tasks.md',
]);
const SHA256_RE = /^[a-f0-9]{64}$/;
const ROUTE_RE = /^[a-z0-9][a-z0-9-]*$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (relative.length > 0 && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function lstatOrNull(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function failure(message, details = {}) {
  return new InstallError(message, { exitCode: 2, ...details });
}

export function validateManagerBaseUrl(raw) {
  if (raw === undefined || raw === null) return DEFAULT_MANAGER_BASE_URL;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw failure('--base-url requires a non-empty URL');
  }
  const value = raw.trim();
  if (/[\s\u0000-\u001f\u007f]/.test(value)) {
    throw failure('--base-url must not contain whitespace or control characters');
  }
  if (value.includes('?')) throw failure('--base-url must not contain a query string');
  if (value.includes('#')) throw failure('--base-url must not contain a fragment');
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw failure(`Invalid --base-url: ${value}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw failure('--base-url must use https:// (or loopback http:// for local managers)');
  }
  if (parsed.protocol === 'http:' && !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw failure('Public --base-url values must use https://; http:// is allowed only for the loopback default');
  }
  if (parsed.username || parsed.password) {
    throw failure('--base-url must not contain credentials');
  }
  if (!parsed.hostname) throw failure('--base-url must include a hostname');
  if (parsed.search) throw failure('--base-url must not contain a query string');
  if (parsed.hash) throw failure('--base-url must not contain a fragment');
  let normalized = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  normalized = normalized.replace(/\/+$/, '');
  if (!normalized) normalized = `${parsed.protocol}//${parsed.host}`;
  return normalized;
}

function readRegularTextFile(repoRoot, relative, label) {
  if (!isSafeRelativePath(relative)) {
    throw failure(`Unsafe ${label} path: ${relative}`);
  }
  try {
    assertNoSymlinkComponents(repoRoot, relative);
  } catch (error) {
    throw failure(`${label} is not a safe regular file in the factory home: ${error.message}`);
  }
  const full = path.join(repoRoot, ...relative.split('/'));
  const stat = lstatOrNull(full);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    throw failure(`${label} must be a regular file: ${relative}`);
  }
  const buffer = fs.readFileSync(full);
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw failure(`${label} must be valid UTF-8 text: ${relative}`);
  }
  if (text.includes('\u0000')) throw failure(`${label} must not contain NUL bytes: ${relative}`);
  if (text.trim().length === 0) throw failure(`${label} must not be empty: ${relative}`);
  return { relative, text, buffer, sha256: sha256Buffer(buffer) };
}

function assertNoPendingOperation(repoRoot) {
  let pending;
  try {
    pending = loadPendingState(repoRoot);
  } catch (error) {
    throw failure(`Cannot inspect pending operation state: ${error.message}`);
  }
  if (pending) {
    throw failure(
      `Refusing to export while operation ${pending.operationId} is pending; finish or recover it with .factory/team.sh recover first`,
    );
  }
  const upgradePending = runtimeFile(repoRoot, 'upgrade-pending.json');
  const upgradeStat = lstatOrNull(upgradePending);
  if (upgradeStat) {
    if (upgradeStat.isSymbolicLink() || !upgradeStat.isFile()) {
      throw failure('runtime/upgrade-pending.json is not a regular file');
    }
    throw failure('Refusing to export while an interrupted source upgrade is pending; recover it with upgrade.sh --apply first');
  }
  const operations = listOperationArtifacts(repoRoot);
  if (operations.length > 0) {
    throw failure(
      `Refusing to export while operation artifacts are pending (${operations.join(', ')}); finish or recover the operation first`,
    );
  }
}

function assertNoSymlinkPathComponents(filePath, label) {
  const absolute = path.resolve(filePath);
  const rootPath = path.parse(absolute).root;
  const parts = absolute.slice(rootPath.length).split(path.sep).filter(Boolean);
  let current = rootPath;
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    const stat = lstatOrNull(current);
    if (!stat) break;
    if (stat.isSymbolicLink()) {
      throw failure(`Refusing symbolic link path component in ${label}: ${current}`);
    }
    if (index < parts.length - 1 && !stat.isDirectory()) {
      throw failure(`Path component in ${label} is not a directory: ${current}`);
    }
  }
}

function resolvedPathWithoutSymlinks(filePath) {
  let probe = path.resolve(filePath);
  const missing = [];
  while (!lstatOrNull(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    missing.unshift(path.basename(probe));
    probe = parent;
  }
  const realBase = fs.realpathSync(probe);
  return missing.length > 0 ? path.join(realBase, ...missing) : realBase;
}

function expectedPriorBundleFiles(manifest) {
  if (!isPlainObject(manifest) || manifest.schemaVersion !== MANAGER_BUNDLE_SCHEMA_VERSION) {
    throw new Error('manifest schemaVersion is invalid');
  }
  if (!Number.isSafeInteger(manifest.generation) || manifest.generation < 1) {
    throw new Error('manifest generation is invalid');
  }
  if (typeof manifest.workflow_file !== 'string' || !/^workflows\/generation-(\d+)\.yaml$/.test(manifest.workflow_file)) {
    throw new Error('manifest workflow_file is invalid');
  }
  if (Number(manifest.workflow_file.match(/generation-(\d+)\.yaml$/)[1]) !== manifest.generation) {
    throw new Error('manifest workflow_file does not match generation');
  }
  for (const field of ['workflow_hash', 'members_map_hash']) {
    if (typeof manifest[field] !== 'string' || !SHA256_RE.test(manifest[field])) {
      throw new Error(`manifest ${field} is invalid`);
    }
  }
  if (typeof manifest.base_url !== 'string' || manifest.base_url.length === 0) {
    throw new Error('manifest base_url is invalid');
  }
  if (!Array.isArray(manifest.files) || manifest.files.length !== 6) {
    throw new Error('manifest files list is invalid');
  }
  const expected = new Set([
    'API.md',
    'MANAGER.md',
    'PROJECT.md',
    'how_to_work_with_tasks.md',
    'members-map.yaml',
    manifest.workflow_file,
  ]);
  const entries = new Map();
  for (const entry of manifest.files) {
    if (!isPlainObject(entry) || !isSafeRelativePath(entry.path)) {
      throw new Error('manifest contains an invalid file entry');
    }
    if (entries.has(entry.path)) throw new Error(`manifest contains duplicate path ${entry.path}`);
    if (!expected.has(entry.path)) throw new Error(`manifest contains unexpected path ${entry.path}`);
    if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) {
      throw new Error(`manifest has invalid hash for ${entry.path}`);
    }
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0) {
      throw new Error(`manifest has invalid byte size for ${entry.path}`);
    }
    entries.set(entry.path, entry);
  }
  for (const pathEntry of expected) {
    if (!entries.has(pathEntry)) throw new Error(`manifest is missing ${pathEntry}`);
  }
  return { expectedPaths: expected, entries };
}

function verifyPriorBundle(target) {
  const { files, dirs } = collectBundleTree(target);
  if (!files.has('manifest.json')) {
    throw new Error('manifest.json is missing');
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(files.get('manifest.json'), 'utf8'));
  } catch (error) {
    throw new Error(`manifest.json is invalid JSON: ${error.message}`);
  }
  const { expectedPaths, entries } = expectedPriorBundleFiles(manifest);
  const allowedPaths = new Set([...expectedPaths, 'manifest.json']);
  for (const relative of files.keys()) {
    if (!allowedPaths.has(relative)) throw new Error(`unexpected file ${relative}`);
  }
  for (const relative of allowedPaths) {
    if (!files.has(relative)) throw new Error(`missing file ${relative}`);
  }
  const allowedDirs = new Set();
  for (const relative of allowedPaths) {
    const parts = relative.split('/');
    for (let index = 1; index < parts.length; index += 1) {
      allowedDirs.add(parts.slice(0, index).join('/'));
    }
  }
  for (const relative of dirs) {
    if (!allowedDirs.has(relative)) throw new Error(`unexpected directory ${relative}`);
  }
  for (const [relative, entry] of entries) {
    const buffer = fs.readFileSync(files.get(relative));
    if (buffer.length !== entry.bytes) {
      throw new Error(`byte size mismatch for ${relative}`);
    }
    if (sha256Buffer(buffer) !== entry.sha256) {
      throw new Error(`hash mismatch for ${relative}`);
    }
  }
  return manifest;
}

function collectBundleTree(root) {
  const files = new Map();
  const dirs = new Set();
  const walk = (relativeDir) => {
    const dirPath = relativeDir ? path.join(root, ...relativeDir.split('/')) : root;
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      const full = path.join(dirPath, entry.name);
      const stat = lstatOrNull(full);
      if (!stat || stat.isSymbolicLink()) {
        throw failure(`Refusing symlink in existing manager bundle output: ${relative}`);
      }
      if (stat.isDirectory()) {
        dirs.add(relative);
        walk(relative);
      } else if (stat.isFile()) {
        files.set(relative, full);
      } else {
        throw failure(`Refusing non-regular file in existing manager bundle output: ${relative}`);
      }
    }
  };
  walk('');
  return { files, dirs };
}

function inspectExistingOutputTarget(target) {
  const existing = lstatOrNull(target);
  if (!existing) return { state: 'new' };
  if (existing.isSymbolicLink()) {
    throw failure(`Refusing symbolic link manager bundle output: ${target}`);
  }
  if (!existing.isDirectory()) {
    throw failure(`Manager bundle output exists and is not a directory: ${target}`);
  }
  const agentsPath = path.join(target, 'AGENTS.md');
  if (lstatOrNull(agentsPath)) {
    throw failure(
      'Refusing to replace a manager bundle directory containing AGENTS.md; keep the customized manager AGENTS.md outside the refreshable bundle directory',
    );
  }
  const rootEntries = fs.readdirSync(target);
  if (rootEntries.length === 0) return { state: 'empty' };
  try {
    const manifest = verifyPriorBundle(target);
    return { state: 'bundle', manifest };
  } catch (error) {
    if (error instanceof InstallError) throw error;
    throw failure(`Refusing to replace non-empty output directory that is not a verified prior manager bundle: ${error.message}`);
  }
}

function assertSafeOutputTarget(repoRoot, output, cwd) {
  if (typeof output !== 'string' || output.trim().length === 0) {
    throw failure('--output requires a directory path');
  }
  if (output.includes('\0')) throw failure('--output must not contain NUL bytes');
  const resolved = path.resolve(cwd || process.cwd(), output);
  if (resolved === path.parse(resolved).root) {
    throw failure(`Refusing to use filesystem root as the manager bundle output: ${resolved}`);
  }
  assertNoSymlinkPathComponents(resolved, '--output path');
  const realRoot = fs.realpathSync(repoRoot);
  const realResolved = resolvedPathWithoutSymlinks(resolved);
  if (isInside(realRoot, realResolved)) {
    throw failure(`--output must be outside the factory home (${realRoot})`);
  }
  if (isInside(realResolved, realRoot)) {
    throw failure(`--output must not contain the factory home (${realRoot})`);
  }
  const parent = path.dirname(resolved);
  const parentStat = lstatOrNull(parent);
  if (parentStat && !parentStat.isDirectory()) {
    throw failure(`Manager bundle parent is not a directory: ${parent}`);
  }
  const existing = inspectExistingOutputTarget(resolved);
  return {
    target: resolved,
    parent,
    base: path.basename(resolved),
    initialState: existing.state,
    priorManifest: existing.manifest || null,
  };
}

function ensureSafeParentDirectory(targetParent) {
  const absolute = path.resolve(targetParent);
  const rootPath = path.parse(absolute).root;
  const parts = absolute.slice(rootPath.length).split(path.sep).filter(Boolean);
  let current = rootPath;
  for (const part of parts) {
    current = path.join(current, part);
    const before = lstatOrNull(current);
    if (!before) {
      try {
        fs.mkdirSync(current, { mode: 0o700 });
        try { fs.chmodSync(current, 0o700); } catch { /* best effort */ }
      } catch (error) {
        if (!error || error.code !== 'EEXIST') {
          throw failure(`Unable to create manager bundle parent directory ${current}: ${error.message}`);
        }
      }
    }
    const after = lstatOrNull(current);
    if (!after || after.isSymbolicLink() || !after.isDirectory()) {
      throw failure(`Manager bundle parent path is not a safe directory: ${current}`);
    }
  }
  assertNoSymlinkPathComponents(absolute, '--output parent path');
}

function fsyncDirectory(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Directory fsync is best-effort.
  }
}

function restrictTreePermissions(root) {
  const dirs = [root];
  const files = [];
  const walk = (dirPath) => {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      const stat = lstatOrNull(full);
      if (!stat || stat.isSymbolicLink()) throw failure(`Refusing symlink in manager staging directory: ${full}`);
      if (stat.isDirectory()) {
        dirs.push(full);
        walk(full);
      } else if (stat.isFile()) {
        files.push(full);
      } else {
        throw failure(`Refusing non-regular file in manager staging directory: ${full}`);
      }
    }
  };
  walk(root);
  for (const file of files) fs.chmodSync(file, 0o600);
  for (const dir of dirs.reverse()) fs.chmodSync(dir, 0o700);
}

function writeStageFile(stageDir, relative, content) {
  if (!isSafeRelativePath(relative)) throw new Error(`Unsafe bundle path: ${relative}`);
  const target = path.resolve(stageDir, ...relative.split('/'));
  const prefix = stageDir.endsWith(path.sep) ? stageDir : `${stageDir}${path.sep}`;
  if (!target.startsWith(prefix)) throw new Error(`Bundle path escapes staging directory: ${relative}`);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  const fd = fs.openSync(target, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, buffer);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(target, 0o600);
  } catch {
    // Best effort.
  }
}

function atomicExchangeDirectories(stageDir, target) {
  try {
    execFileSync('mv', ['--exchange', '--no-target-directory', '--', stageDir, target], {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    });
  } catch (error) {
    const detail = error && error.stderr ? String(error.stderr).trim() : error?.message || String(error);
    throw failure(`Atomic directory exchange failed; previous bundle left intact at ${target}: ${detail}`, {
      atomicExchangeUnsupported: true,
    });
  }
}

function verifyPublishedBundleMatches(target, manifestText) {
  const stat = lstatOrNull(target);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw failure(`Manager bundle output missing or invalid after publish: ${target}`);
  }
  let actual;
  try {
    actual = fs.readFileSync(path.join(target, 'manifest.json'), 'utf8');
  } catch (error) {
    throw failure(`Manager bundle manifest missing after publish: ${error.message}`);
  }
  if (actual !== manifestText) {
    throw failure('Manager bundle manifest does not match published content');
  }
}

function renderManagerRoster(mapDoc, applied, baseUrl, workflowFile) {
  if (!isPlainObject(mapDoc)) throw failure('members-map.yaml is not a YAML mapping');
  if (!isPlainObject(mapDoc.members)) throw failure('members-map.yaml has no members mapping');
  const gateway = isPlainObject(mapDoc.gateway) ? mapDoc.gateway : {};
  const authEnv = typeof gateway.auth_env === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(gateway.auth_env)
    ? gateway.auth_env
    : 'MEMBER_API_TOKEN';
  const members = {};
  for (const [route, entry] of Object.entries(mapDoc.members).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!ROUTE_RE.test(route) || !isPlainObject(entry)) {
      throw failure(`members-map.yaml has an invalid member entry: ${route}`);
    }
    const exported = {
      base_path: typeof entry.base_path === 'string' ? entry.base_path : `/v1/${route}`,
      model: typeof entry.model === 'string' ? entry.model : '',
      image: typeof entry.image === 'string' ? entry.image : 'default',
      docker_access: entry.docker_access === 'isolated' ? 'isolated' : 'disabled',
      playwright: entry.playwright === true,
    };
    if (!exported.model) throw failure(`members-map.yaml member ${route} has no model`);
    members[route] = exported;
  }
  const doc = {
    generation: applied.generation,
    workflow_file: workflowFile,
    gateway: {
      base_url: baseUrl,
      auth_env: authEnv,
    },
    members,
  };
  const body = YAML.stringify(doc, { lineWidth: 0 });
  return `# Exported by .factory/manager.sh export. Refresh this file from a committed generation; do not edit by hand.\n${body}`;
}

function buildManifest({ applied, baseUrl, workflowFile, membersMapHash, fileEntries, exportedAt }) {
  const files = [...fileEntries.entries()]
    .map(([relative, entry]) => ({
      path: relative,
      sha256: entry.sha256,
      bytes: entry.bytes,
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const sourceRevision = applied.appliedRevision
    ? {
        identifier: applied.appliedRevision.identifier,
        releaseId: applied.appliedRevision.releaseId ?? null,
        commit: applied.appliedRevision.commit ?? null,
        contentDigest: applied.appliedRevision.contentDigest,
        modified: applied.appliedRevision.modified === true,
      }
    : null;
  return {
    schemaVersion: MANAGER_BUNDLE_SCHEMA_VERSION,
    generation: applied.generation,
    base_url: baseUrl,
    gateway: {
      base_url: baseUrl,
      auth_env: 'MEMBER_API_TOKEN',
    },
    workflow_file: workflowFile,
    workflow_hash: applied.outputs.workflowHash,
    members_map_hash: membersMapHash,
    exported_at: exportedAt,
    source_revision: sourceRevision,
    files,
  };
}

export async function exportManagerBundle({
  repoRoot,
  baseUrl = null,
  output,
  cwd = process.cwd(),
  now = () => new Date(),
  hooks = {},
} = {}) {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) {
    throw failure('Manager export requires the factory home');
  }
  const root = path.resolve(repoRoot);
  const rootStat = lstatOrNull(root);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw failure(`Factory home is not a directory: ${root}`);
  }
  if (!lstatOrNull(path.join(root, '.factory-home'))?.isFile()) {
    throw failure(`Refusing to export: ${root} is not an installed factory home (.factory-home is missing)`);
  }
  const normalizedBaseUrl = validateManagerBaseUrl(baseUrl);
  const outputTarget = assertSafeOutputTarget(root, output, cwd);
  assertNoPendingOperation(root);

  let lock = null;
  let stageDir = null;
  try {
    try {
      lock = acquireLock(root, {
        owner: 'manager.sh export',
        operationId: 'manager-export',
        command: 'export',
      });
    } catch (error) {
      throw failure(error.message, { lockActive: error.lockActive === true });
    }
    assertNoPendingOperation(root);

    const applied = loadAppliedState(root, { required: true });
    if (!isPlainObject(applied.outputs)) {
      throw failure('Applied state has no published output hashes; run .factory/install.sh first');
    }
    const issues = inspectPublishedOutputs(root, applied);
    if (issues.manager.length > 0) {
      throw failure(`Refusing mixed or unverified generation: ${issues.manager.join('; ')}`);
    }
    const expectedWorkflowFile = appliedWorkflowRelativePath(applied.generation);
    if (!isSafeRelativePath(expectedWorkflowFile)) {
      throw failure(`Applied state has invalid workflow_file: ${applied.outputs.workflowFile}`);
    }
    if (applied.outputs.workflowFile !== expectedWorkflowFile) {
      throw failure(
        `Applied workflow_file ${JSON.stringify(applied.outputs.workflowFile)} does not match committed generation ${applied.generation}`,
      );
    }

    const mapFile = readRegularTextFile(root, 'members-map.yaml', 'members-map.yaml');
    let mapDoc;
    try {
      mapDoc = YAML.parse(mapFile.text);
    } catch {
      throw failure('members-map.yaml is invalid YAML');
    }
    if (!isPlainObject(mapDoc)) throw failure('members-map.yaml must contain a mapping');
    if (mapDoc.generation !== applied.generation) {
      throw failure(`members-map.yaml generation ${JSON.stringify(mapDoc.generation)} does not match committed generation ${applied.generation}`);
    }
    if (mapDoc.workflow_file !== applied.outputs.workflowFile) {
      throw failure('members-map.yaml workflow_file does not match the committed generation');
    }
    if (mapFile.sha256 !== applied.outputs.membersMapHash) {
      throw failure('members-map.yaml hash does not match the committed applied state');
    }
    if (typeof applied.outputs.workflowHash !== 'string' || !SHA256_RE.test(applied.outputs.workflowHash)) {
      throw failure('Applied state has no valid workflow hash');
    }
    const workflowFile = readRegularTextFile(root, applied.outputs.workflowFile, 'published workflow');
    if (workflowFile.sha256 !== applied.outputs.workflowHash) {
      throw failure(`published workflow ${applied.outputs.workflowFile} hash does not match the committed applied state`);
    }
    try {
      const parsedWorkflow = YAML.parse(workflowFile.text);
      if (!isPlainObject(parsedWorkflow) || !Array.isArray(parsedWorkflow.stages)) {
        throw new Error('workflow must contain a stages list');
      }
    } catch (error) {
      throw failure(`Published workflow is invalid: ${error.message}`);
    }

    const docs = {};
    for (const relative of HOST_TEXT_FILES) {
      docs[relative] = readRegularTextFile(root, relative, relative);
    }

    const rosterText = renderManagerRoster(mapDoc, applied, normalizedBaseUrl, applied.outputs.workflowFile);
    const rosterEntry = {
      buffer: Buffer.from(rosterText, 'utf8'),
      sha256: sha256Buffer(rosterText),
      bytes: Buffer.byteLength(rosterText, 'utf8'),
    };

    const fileEntries = new Map();
    for (const [relative, entry] of Object.entries({
      'members-map.yaml': rosterEntry,
      [applied.outputs.workflowFile]: {
        buffer: workflowFile.buffer,
        sha256: workflowFile.sha256,
        bytes: workflowFile.buffer.length,
      },
      'PROJECT.md': {
        buffer: docs['PROJECT.md'].buffer,
        sha256: docs['PROJECT.md'].sha256,
        bytes: docs['PROJECT.md'].buffer.length,
      },
      'how_to_work_with_tasks.md': {
        buffer: docs['how_to_work_with_tasks.md'].buffer,
        sha256: docs['how_to_work_with_tasks.md'].sha256,
        bytes: docs['how_to_work_with_tasks.md'].buffer.length,
      },
      'MANAGER.md': {
        buffer: docs['MANAGER.md'].buffer,
        sha256: docs['MANAGER.md'].sha256,
        bytes: docs['MANAGER.md'].buffer.length,
      },
      'API.md': {
        buffer: docs['API.md'].buffer,
        sha256: docs['API.md'].sha256,
        bytes: docs['API.md'].buffer.length,
      },
    })) {
      if (!isSafeRelativePath(relative)) throw failure(`Unsafe bundle file path: ${relative}`);
      fileEntries.set(relative, entry);
    }

    const exportedAt = now().toISOString();
    const manifest = buildManifest({
      applied,
      baseUrl: normalizedBaseUrl,
      workflowFile: applied.outputs.workflowFile,
      membersMapHash: applied.outputs.membersMapHash,
      fileEntries,
      exportedAt,
    });
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;

    ensureSafeParentDirectory(outputTarget.parent);
    assertSafeOutputTarget(root, outputTarget.target, outputTarget.parent);
    stageDir = fs.mkdtempSync(path.join(outputTarget.parent, `.${outputTarget.base}.stage-`));
    fs.chmodSync(stageDir, 0o700);
    for (const [relative, entry] of fileEntries) {
      writeStageFile(stageDir, relative, entry.buffer);
    }
    writeStageFile(stageDir, 'manifest.json', manifestText);
    restrictTreePermissions(stageDir);
    fsyncDirectory(stageDir);
    if (typeof hooks?.beforePublish === 'function') {
      await hooks.beforePublish({
        stageDir,
        target: outputTarget.target,
        manifest,
        files: [...fileEntries.keys()].sort(),
      });
    }
    // Recheck the output path, containment and prior bundle identity immediately
    // before publishing so a concurrent external change cannot be replaced.
    let currentTarget = assertSafeOutputTarget(root, outputTarget.target, outputTarget.parent);
    if (typeof hooks?.beforeExchange === 'function') {
      await hooks.beforeExchange({
        stageDir,
        target: outputTarget.target,
        manifest,
        files: [...fileEntries.keys()].sort(),
        existingState: currentTarget.initialState,
      });
      currentTarget = assertSafeOutputTarget(root, outputTarget.target, outputTarget.parent);
    }
    const targetStat = lstatOrNull(currentTarget.target);
    if (targetStat) {
      if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
        throw failure(`Manager bundle output changed while exporting: ${currentTarget.target}`);
      }
      if (currentTarget.initialState !== 'empty' && currentTarget.initialState !== 'bundle') {
        throw failure(`Manager bundle output changed while exporting: ${currentTarget.target}`);
      }
      atomicExchangeDirectories(stageDir, currentTarget.target);
      // The exchange swaps directories atomically: target now has the new bundle
      // and stageDir holds the previous verified/empty directory. stageDir is
      // removed in finally only when it is still the exact directory created above.
      verifyPublishedBundleMatches(currentTarget.target, manifestText);
      if (typeof hooks?.afterExchange === 'function') {
        await hooks.afterExchange({
          stageDir,
          target: currentTarget.target,
          manifest,
          files: [...fileEntries.keys()].sort(),
        });
      }
      fsyncDirectory(currentTarget.parent);
    } else {
      fs.renameSync(stageDir, currentTarget.target);
      stageDir = null;
      verifyPublishedBundleMatches(currentTarget.target, manifestText);
      if (typeof hooks?.afterExchange === 'function') {
        await hooks.afterExchange({
          stageDir: null,
          target: currentTarget.target,
          manifest,
          files: [...fileEntries.keys()].sort(),
        });
      }
      fsyncDirectory(currentTarget.parent);
    }

    return {
      ok: true,
      output: outputTarget.target,
      manifest,
      manifestPath: path.join(outputTarget.target, 'manifest.json'),
      files: [...fileEntries.keys()].sort(),
      routes: Object.keys(manifest ? mapDoc.members : {}).sort(),
    };
  } finally {
    if (stageDir) {
      try {
        fs.rmSync(stageDir, { recursive: true, force: true });
      } catch {
        // Best effort cleanup.
      }
    }
    if (lock) {
      try {
        lock.release();
      } catch {
        // Best effort unlock.
      }
    }
  }
}

export function compareManagerGeneration(manifest, live) {
  if (!isPlainObject(manifest) || !isPlainObject(live)) {
    throw failure('Both the local manifest and live generation response must be JSON objects');
  }
  const mismatches = [];
  if (live.generation !== manifest.generation) mismatches.push('generation');
  if (live.workflow_file !== manifest.workflow_file) mismatches.push('workflow_file');
  if (live.workflow_hash !== manifest.workflow_hash) mismatches.push('workflow_hash');
  if (live.members_map_hash !== manifest.members_map_hash) mismatches.push('members_map_hash');
  return { ok: mismatches.length === 0, mismatches };
}
