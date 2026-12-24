import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const SOURCE_MANIFEST_SCHEMA_VERSION = 1;
export const RELEASE_MANIFEST_SCHEMA_VERSION = 1;

const SAFE_PATH_RE = /^(?:[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const SHA256_PREFIX_RE = /^sha256:[a-f0-9]{64}$/;
const RELEASE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,127}$/;
const COMMIT_RE = /^[a-f0-9]{7,64}$/i;
const INSTALLATION_ID_RE = /^[a-f0-9]{32}$/;

const ROOT_MANAGED_FILES = Object.freeze([
  '.env.example',
  '.gitignore',
  'API.md',
  'INSTALLATION.md',
  'LICENSE',
  'MANAGER.md',
  'OPERATOR.md',
  'README.md',
  'TECH_DETAILS.md',
  'TRAINING.md',
  'delete.sh',
  'global_config.example.yaml',
  'install.sh',
  'manager.sh',
  'stop.sh',
  'team.sh',
  'upgrade.sh',
]);

const MANAGED_DIRECTORIES = Object.freeze([
  'templates',
  'docker/team-member',
  'ui',
]);

const EXCLUDED_BASENAMES = new Set(['.DS_Store']);
const EXCLUDED_DIRS = new Set(['node_modules', 'dist', '.vite', 'coverage', 'test', 'tests']);

export function isSafeRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 240) return false;
  if (value.includes('\0') || value.includes('\\') || value.startsWith('/')) return false;
  if (!SAFE_PATH_RE.test(value)) return false;
  const parts = value.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return false;
  return true;
}

export function isManagedReleasePath(relative) {
  if (!isSafeRelativePath(relative)) return false;
  if (ROOT_MANAGED_FILES.includes(relative)) return true;
  if (relative === 'tools/install/package.json' || relative === 'tools/install/package-lock.json' ||
      relative === 'tools/install/emergency-stop.sh') return true;
  if (relative.startsWith('tools/install/')) {
    const rest = relative.slice('tools/install/'.length);
    if (!rest.includes('/') && rest.endsWith('.mjs')) {
      if (rest.endsWith('.test.mjs')) return false;
      if (rest === 'phase16-fixtures.mjs') return false;
      if (rest.startsWith('smoke-')) return false;
      if (rest === 'build-release-manifest.mjs') return false;
      if (rest === 'docker-smoke.mjs') return false;
      return true;
    }
    return false;
  }
  for (const prefix of MANAGED_DIRECTORIES) {
    if (relative === prefix) return false;
    if (!relative.startsWith(`${prefix}/`)) continue;
    const rest = relative.slice(prefix.length + 1);
    const parts = rest.split('/');
    if (parts.some((part) => EXCLUDED_DIRS.has(part))) return false;
    if (prefix === 'docker/team-member') {
      if (parts[0] === 'test') return false;
      if (parts.includes('node_modules')) return false;
      return true;
    }
    if (prefix === 'ui') {
      if (parts[0] === 'test') return false;
      if (parts.some((part) => part === 'node_modules' || part === 'dist' || part === '.vite' || part === 'coverage')) return false;
      return true;
    }
    // templates accepts regular files only (checked separately).
    return true;
  }
  return false;
}

export function sha256Buffer(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function sha256File(filePath) {
  return sha256Buffer(fs.readFileSync(filePath));
}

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

export function assertNoSymlinkComponents(root, relative, { allowMissing = false } = {}) {
  if (!isSafeRelativePath(relative)) throw new Error(`Unsafe release path: ${relative}`);
  let current = path.resolve(root);
  const parts = relative.split('/');
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    const stat = lstatOrNull(current);
    if (!stat) {
      if (allowMissing) return;
      throw new Error(`Missing path for ${relative} under ${root}`);
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link path component: ${relative}`);
    }
    const last = index === parts.length - 1;
    if (!last && !stat.isDirectory()) {
      throw new Error(`Path component is not a directory: ${relative}`);
    }
    if (last && stat.isDirectory()) {
      throw new Error(`Expected a regular file: ${relative}`);
    }
  }
}

function walkManagedFiles(root, relativeDir) {
  const dirPath = path.join(root, relativeDir);
  const stat = lstatOrNull(dirPath);
  if (!stat) return [];
  if (stat.isSymbolicLink()) throw new Error(`Refusing symbolic link in release tree: ${relativeDir}`);
  if (!stat.isDirectory()) return [];
  const result = [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (EXCLUDED_BASENAMES.has(entry.name)) continue;
    const relative = `${relativeDir}/${entry.name}`;
    const full = path.join(root, relative);
    const entryStat = fs.lstatSync(full);
    if (entryStat.isSymbolicLink()) throw new Error(`Refusing symbolic link in release tree: ${relative}`);
    if (entryStat.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      result.push(...walkManagedFiles(root, relative));
    } else if (entryStat.isFile()) {
      if (isManagedReleasePath(relative)) result.push(relative);
    }
  }
  return result;
}

export function collectManagedReleasePaths(releaseRoot) {
  const root = path.resolve(releaseRoot);
  const paths = [];
  for (const relative of ROOT_MANAGED_FILES) {
    const stat = lstatOrNull(path.join(root, relative));
    if (!stat) {
      if (relative === 'upgrade.sh') continue;
      throw new Error(`Release file is missing: ${relative}`);
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Release file must be a regular file: ${relative}`);
    }
    paths.push(relative);
  }
  const toolsDir = path.join(root, 'tools/install');
  if (lstatOrNull(toolsDir)?.isDirectory()) {
    for (const entry of fs.readdirSync(toolsDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.isSymbolicLink()) throw new Error(`Refusing symbolic link in release tree: tools/install/${entry.name}`);
      if (entry.isDirectory()) continue;
      if (!entry.isFile()) continue;
      const relative = `tools/install/${entry.name}`;
      if (isManagedReleasePath(relative)) paths.push(relative);
    }
  }
  for (const dir of MANAGED_DIRECTORIES) {
    paths.push(...walkManagedFiles(root, dir));
  }
  return [...new Set(paths)].sort();
}

export function computeFilesDigest(files) {
  const entries = Array.isArray(files)
    ? files.map((entry) => ({ path: entry.path, mode: entry.mode, sha256: entry.sha256 }))
    : Object.entries(files || {}).map(([filePath, entry]) => ({
        path: filePath,
        mode: entry.mode ?? 0o644,
        sha256: entry.sha256 ?? entry,
      }));
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hash = crypto.createHash('sha256');
  for (const entry of entries) {
    hash.update(`${entry.path}\0${Number(entry.mode ?? 0o644).toString(8)}\0${entry.sha256}\n`);
  }
  return hash.digest('hex');
}

export function validateRevisionObject(value, label = 'source revision') {
  if (!isPlainObject(value)) throw new Error(`Invalid ${label}: expected an object`);
  if (typeof value.identifier !== 'string' || !RELEASE_ID_RE.test(value.identifier)) {
    throw new Error(`Invalid ${label}.identifier`);
  }
  for (const key of ['releaseId', 'commit']) {
    const field = value[key];
    if (field !== null && field !== undefined && typeof field !== 'string') {
      throw new Error(`Invalid ${label}.${key}`);
    }
  }
  if (value.commit && !COMMIT_RE.test(value.commit)) throw new Error(`Invalid ${label}.commit`);
  if (value.releaseId && !RELEASE_ID_RE.test(value.releaseId)) throw new Error(`Invalid ${label}.releaseId`);
  if (typeof value.contentDigest !== 'string' || !SHA256_RE.test(value.contentDigest)) {
    throw new Error(`Invalid ${label}.contentDigest`);
  }
  if (typeof value.modified !== 'boolean') throw new Error(`Invalid ${label}.modified`);
  return {
    identifier: value.identifier,
    releaseId: value.releaseId ?? null,
    commit: value.commit ?? null,
    contentDigest: value.contentDigest,
    modified: value.modified,
  };
}

export function normalizeRevision(value) {
  return validateRevisionObject(value);
}

function gitMetadata(root) {
  try {
    const commit = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!COMMIT_RE.test(commit)) return { commit: null, dirty: true };
    const status = execFileSync('git', ['-C', root, 'status', '--porcelain', '--untracked-files=all'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 16 * 1024 * 1024,
    });
    return { commit, dirty: status.trim().length > 0 };
  } catch {
    return { commit: null, dirty: false };
  }
}

function buildFileEntries(root, paths) {
  const files = [];
  for (const relative of [...paths].sort()) {
    assertNoSymlinkComponents(root, relative);
    const full = path.join(root, relative);
    const stat = fs.statSync(full);
    if (!stat.isFile()) throw new Error(`Not a regular file: ${relative}`);
    files.push({
      path: relative,
      sha256: sha256File(full),
      mode: stat.mode & 0o777,
    });
  }
  return files;
}

function revisionFromParts({ files, releaseId = null, commit = null, modified = false }) {
  const contentDigest = computeFilesDigest(files);
  const identifier = releaseId || commit || `sha256-${contentDigest.slice(0, 16)}`;
  const revision = validateRevisionObject({
    identifier,
    releaseId,
    commit,
    contentDigest,
    modified: Boolean(modified),
  });
  return revision;
}

export function buildReleaseManifest(releaseRoot, { releaseId = null, commit = null, sourceModified = false, knownReleases = [] } = {}) {
  const root = path.resolve(releaseRoot);
  const paths = collectManagedReleasePaths(root);
  const files = buildFileEntries(root, paths);
  const digest = computeFilesDigest(files);
  const git = commit || sourceModified ? { commit, dirty: sourceModified } : gitMetadata(root);
  const finalReleaseId = releaseId || `factory-${digest.slice(0, 16)}`;
  const manifest = {
    schemaVersion: RELEASE_MANIFEST_SCHEMA_VERSION,
    releaseId: finalReleaseId,
    commit: git.commit || null,
    sourceModified: Boolean(git.dirty),
    contentDigest: digest,
    files,
    knownReleases: Array.isArray(knownReleases) ? knownReleases : [],
  };
  return manifest;
}

export function serializeReleaseManifest(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

function validateFileEntries(entries, label) {
  if (!Array.isArray(entries)) throw new Error(`Invalid ${label} files list`);
  const seen = new Set();
  const files = [];
  for (const entry of entries) {
    if (!isPlainObject(entry)) throw new Error(`Invalid ${label} file entry`);
    if (!isSafeRelativePath(entry.path)) throw new Error(`Unsafe path in ${label}: ${JSON.stringify(entry.path)}`);
    if (seen.has(entry.path)) throw new Error(`Duplicate path in ${label}: ${entry.path}`);
    seen.add(entry.path);
    if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) {
      throw new Error(`Invalid hash for ${entry.path} in ${label}`);
    }
    const mode = entry.mode === undefined ? 0o644 : entry.mode;
    if (!Number.isSafeInteger(mode) || mode < 0 || mode > 0o777) {
      throw new Error(`Invalid mode for ${entry.path} in ${label}`);
    }
    files.push({ path: entry.path, sha256: entry.sha256, mode });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files;
}

function validateKnownReleases(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('Invalid knownReleases in release manifest');
  const result = [];
  const seen = new Set();
  for (const entry of value) {
    if (!isPlainObject(entry)) throw new Error('Invalid known release entry');
    if (typeof entry.id !== 'string' || !RELEASE_ID_RE.test(entry.id)) throw new Error('Invalid known release id');
    if (seen.has(entry.id)) throw new Error(`Duplicate known release id: ${entry.id}`);
    seen.add(entry.id);
    if (!isPlainObject(entry.files)) throw new Error(`Invalid known release files for ${entry.id}`);
    const files = {};
    for (const [filePath, hash] of Object.entries(entry.files)) {
      if (!isSafeRelativePath(filePath) || !isManagedReleasePath(filePath)) {
        throw new Error(`Unsafe or unmanaged path in known release ${entry.id}: ${filePath}`);
      }
      if (typeof hash !== 'string' || !SHA256_RE.test(hash)) {
        throw new Error(`Invalid hash for ${filePath} in known release ${entry.id}`);
      }
      files[filePath] = hash;
    }
    result.push({
      id: entry.id,
      label: typeof entry.label === 'string' ? entry.label : entry.id,
      files,
    });
  }
  return result;
}

export function verifyReleaseManifest(releaseRoot, { manifestPath = null } = {}) {
  const root = path.resolve(releaseRoot);
  const rootStat = lstatOrNull(root);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Release root is not a directory: ${releaseRoot}`);
  }
  const manifestFile = manifestPath || path.join(root, 'release-manifest.json');
  let raw;
  try {
    const stat = fs.lstatSync(manifestFile);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('not a regular file');
    raw = fs.readFileSync(manifestFile, 'utf8');
  } catch (error) {
    throw new Error(`Release manifest is missing or unreadable: ${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Release manifest is invalid JSON: ${error.message}`);
  }
  if (!isPlainObject(parsed) || parsed.schemaVersion !== RELEASE_MANIFEST_SCHEMA_VERSION) {
    throw new Error(`Unsupported release manifest schemaVersion ${JSON.stringify(parsed?.schemaVersion)}`);
  }
  if (typeof parsed.releaseId !== 'string' || !RELEASE_ID_RE.test(parsed.releaseId)) {
    throw new Error('Invalid release manifest releaseId');
  }
  if (parsed.commit !== null && parsed.commit !== undefined && (typeof parsed.commit !== 'string' || !COMMIT_RE.test(parsed.commit))) {
    throw new Error('Invalid release manifest commit');
  }
  if (parsed.sourceModified !== undefined && typeof parsed.sourceModified !== 'boolean') {
    throw new Error('Invalid release manifest sourceModified');
  }
  const files = validateFileEntries(parsed.files, 'release manifest');
  if (files.length === 0) throw new Error('Release manifest file list is empty');
  for (const entry of files) {
    if (!isManagedReleasePath(entry.path)) {
      throw new Error(`Release manifest contains a path outside the managed release list: ${entry.path}`);
    }
    assertNoSymlinkComponents(root, entry.path);
    const full = path.join(root, entry.path);
    const stat = fs.statSync(full);
    if (!stat.isFile()) throw new Error(`Release file is not regular: ${entry.path}`);
    const actual = sha256File(full);
    if (actual !== entry.sha256) {
      throw new Error(`Release file hash mismatch for ${entry.path} (manifest ${entry.sha256}, actual ${actual})`);
    }
    const actualMode = stat.mode & 0o777;
    if ((actualMode & 0o111) !== (entry.mode & 0o111)) {
      throw new Error(`Release file mode mismatch for ${entry.path} (manifest ${entry.mode.toString(8)}, actual ${actualMode.toString(8)})`);
    }
  }
  const digest = computeFilesDigest(files);
  if (typeof parsed.contentDigest !== 'string' || parsed.contentDigest !== digest) {
    throw new Error('Release manifest contentDigest does not match its file list');
  }
  const knownReleases = validateKnownReleases(parsed.knownReleases);
  const revision = validateRevisionObject({
    identifier: parsed.releaseId,
    releaseId: parsed.releaseId,
    commit: parsed.commit || null,
    contentDigest: digest,
    modified: parsed.sourceModified === true,
  });
  return {
    manifest: {
      schemaVersion: parsed.schemaVersion,
      releaseId: parsed.releaseId,
      commit: parsed.commit || null,
      sourceModified: Boolean(parsed.sourceModified),
      contentDigest: digest,
      files,
      knownReleases,
    },
    files,
    filesByPath: new Map(files.map((entry) => [entry.path, entry])),
    revision,
    raw,
  };
}

export function writeInstalledSourceManifest(repoRoot, { revision, files }) {
  const root = path.resolve(repoRoot);
  const normalizedRevision = validateRevisionObject(revision);
  const normalizedFiles = validateFileEntries(files, 'installed source manifest');
  const payload = {
    schemaVersion: SOURCE_MANIFEST_SCHEMA_VERSION,
    revision: normalizedRevision,
    files: normalizedFiles,
    capturedAt: new Date().toISOString(),
  };
  const runtime = path.join(root, 'runtime');
  fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(runtime, 0o700); } catch { /* best effort */ }
  const target = path.join(runtime, 'source-manifest.json');
  const tmp = path.join(runtime, `.source-manifest.json.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, target);
    fs.chmodSync(target, 0o600);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
  return payload;
}

export function readInstalledSourceManifest(repoRoot) {
  const root = path.resolve(repoRoot);
  const file = path.join(root, 'runtime', 'source-manifest.json');
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw new Error(`Unable to inspect installed source manifest: ${error.message}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('Installed source manifest is not a regular file');
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`Installed source manifest is invalid JSON: ${error.message}`);
  }
  if (!isPlainObject(parsed) || parsed.schemaVersion !== SOURCE_MANIFEST_SCHEMA_VERSION) {
    throw new Error(`Unsupported installed source manifest schemaVersion ${JSON.stringify(parsed?.schemaVersion)}`);
  }
  const revision = validateRevisionObject(parsed.revision, 'installed source manifest revision');
  const files = validateFileEntries(parsed.files, 'installed source manifest');
  return {
    schemaVersion: SOURCE_MANIFEST_SCHEMA_VERSION,
    revision,
    files,
    filesByPath: new Map(files.map((entry) => [entry.path, entry])),
    capturedAt: typeof parsed.capturedAt === 'string' ? parsed.capturedAt : null,
  };
}

export function captureSourceSnapshot(releaseRoot) {
  const root = path.resolve(releaseRoot);
  const manifestPath = path.join(root, 'release-manifest.json');
  const hasManifest = lstatOrNull(manifestPath)?.isFile();
  if (hasManifest) {
    try {
      const verified = verifyReleaseManifest(root);
      return {
        revision: verified.revision,
        files: verified.files,
      };
    } catch {
      // Fall through to a content digest for a modified tree.
    }
  }
  const paths = collectManagedReleasePaths(root);
  const files = buildFileEntries(root, paths);
  const git = gitMetadata(root);
  const revision = revisionFromParts({
    files,
    releaseId: null,
    commit: git.commit,
    modified: true,
  });
  return { revision, files };
}

export function resolveInstallSourceSnapshot(repoRoot) {
  const env = process.env.FACTORY_SOURCE_CAPTURE;
  if (typeof env === 'string' && env.trim().length > 0) {
    try {
      const parsed = JSON.parse(env);
      const revision = validateRevisionObject(parsed.revision, 'captured source revision');
      const files = validateFileEntries(parsed.files, 'captured source files');
      return { revision, files };
    } catch (error) {
      throw new Error(`Invalid FACTORY_SOURCE_CAPTURE: ${error.message}`);
    }
  }
  const root = path.resolve(repoRoot);
  if (lstatOrNull(path.join(root, 'release-manifest.json'))?.isFile()) {
    try {
      const verified = verifyReleaseManifest(root);
      return { revision: verified.revision, files: verified.files };
    } catch {
      // Use the capture path for locally modified/manifestless source trees.
    }
  }
  if (lstatOrNull(path.join(root, 'tools/install/source.mjs'))?.isFile()) {
    return captureSourceSnapshot(root);
  }
  const revision = validateRevisionObject({
    identifier: 'unknown',
    releaseId: null,
    commit: null,
    contentDigest: sha256Buffer(''),
    modified: false,
  });
  return { revision, files: [] };
}

export function captureSourceRevisionForInstall(releaseRoot) {
  return captureSourceSnapshot(releaseRoot);
}

function main() {
  const command = process.argv[2];
  if (command !== 'capture') {
    process.stderr.write('Usage: source.mjs capture <release-root>\n');
    process.exitCode = 2;
    return;
  }
  const root = process.argv[3];
  if (!root) {
    process.stderr.write('source.mjs capture requires a release root\n');
    process.exitCode = 2;
    return;
  }
  try {
    const snapshot = captureSourceRevisionForInstall(root);
    process.stdout.write(`${JSON.stringify(snapshot)}\n`);
  } catch (error) {
    process.stderr.write(`Unable to capture source revision: ${error.message}\n`);
    process.exitCode = 1;
  }
}

const modulePath = fileURLToPath(import.meta.url);
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath && modulePath === invokedPath) main();
