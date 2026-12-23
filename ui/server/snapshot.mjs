import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ROUTE_RE = /^[a-z0-9][a-z0-9-]*$/;
const MEMBER_FIELDS = [
  'route',
  'docker_name',
  'base_path',
  'model',
  'image',
  'docker_access',
  'resources',
  'docker_resources',
  'playwright',
  'git_access',
  'git_repo',
  'instruction_file',
];
const STAGE_FIELDS = [
  'id',
  'name',
  'owner',
  'member',
  'goal',
  'instructions',
  'inputs',
  'outputs',
  'acceptance',
  'gate',
  'next',
  'on_failure',
];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJson(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) return value.map((entry) => cloneJson(entry));
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue;
      out[key] = cloneJson(entry);
    }
    return out;
  }
  return String(value);
}

export function sanitizeStage(stage) {
  if (!isPlainObject(stage)) return null;
  const out = {};
  for (const field of STAGE_FIELDS) {
    if (stage[field] !== undefined) out[field] = cloneJson(stage[field]);
  }
  return out;
}

export function sanitizeFlow(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const stages = Array.isArray(source.stages)
    ? source.stages.map(sanitizeStage).filter(Boolean)
    : [];
  return {
    name: typeof source.name === 'string' ? source.name : null,
    description: typeof source.description === 'string' ? source.description : null,
    stages,
  };
}

function sanitizeResourceLimits(raw) {
  if (!isPlainObject(raw)) return null;
  const out = {};
  if (Object.prototype.hasOwnProperty.call(raw, 'cpus')) {
    const value = raw.cpus;
    const text =
      typeof value === 'number' && Number.isFinite(value)
        ? String(value)
        : typeof value === 'string'
          ? value.trim()
          : null;
    if (
      text !== null &&
      /^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$/.test(text) &&
      Number(text) > 0
    ) {
      out.cpus = text;
    }
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'memory')) {
    const value = raw.memory;
    const text =
      typeof value === 'number' && Number.isFinite(value)
        ? String(value)
        : typeof value === 'string'
          ? value.trim()
          : null;
    if (
      text !== null &&
      /^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)[bkmgt]?$/i.test(text) &&
      Number.parseFloat(text) > 0
    ) {
      out.memory = text;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function sanitizeMember(raw) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.route !== 'string' || !ROUTE_RE.test(raw.route)) return null;
  const out = {};
  for (const field of MEMBER_FIELDS) {
    if (raw[field] !== undefined) out[field] = cloneJson(raw[field]);
  }
  if (typeof out.docker_name !== 'string') out.docker_name = `factory-${raw.route}`;
  if (typeof out.base_path !== 'string') out.base_path = `/v1/${raw.route}`;
  if (out.git_repo === undefined) out.git_repo = null;
  if (typeof out.playwright !== 'boolean') out.playwright = false;
  if (typeof out.git_access !== 'boolean') out.git_access = false;
  if (
    out.image === undefined ||
    typeof out.image !== 'string' ||
    !['default', 'debian-full', 'custom'].includes(out.image)
  ) {
    out.image = 'default';
  }
  if (out.docker_access !== 'isolated') out.docker_access = 'disabled';
  out.resources = sanitizeResourceLimits(raw.resources);
  out.docker_resources =
    out.docker_access === 'isolated' ? sanitizeResourceLimits(raw.docker_resources) : null;
  return out;
}

function readTextFile(filePath, label) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    throw new Error(`UI snapshot is missing ${label}: ${filePath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`UI snapshot ${label} is not a regular file: ${filePath}`);
  }
  return fs.readFileSync(filePath, 'utf8');
}

function computeSnapshotHashFromDisk(root, relativeFiles) {
  const hash = crypto.createHash('sha256');
  const keys = [...relativeFiles].sort();
  for (const key of keys) {
    const content = fs.readFileSync(path.join(root, ...key.split('/')), 'utf8');
    hash.update(key);
    hash.update('\0');
    hash.update(content);
    hash.update('\0');
  }
  return hash.digest('hex');
}

function resolveVersionedRoot(dataDir) {
  const base = path.resolve(dataDir);
  const manifestPath = path.join(base, 'manifest.json');
  if (!fs.existsSync(manifestPath)) return null;
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    throw new Error('UI snapshot manifest.json is invalid JSON');
  }
  if (!isPlainObject(manifest)) {
    throw new Error('UI snapshot manifest.json must contain a JSON object');
  }
  if (manifest.schemaVersion !== 2 || typeof manifest.directory !== 'string') {
    return { legacy: true, manifest, manifestPath, root: base };
  }
  if (typeof manifest.generation !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(manifest.generation)) {
    throw new Error('UI snapshot manifest generation is invalid');
  }
  if (typeof manifest.snapshotHash !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.snapshotHash)) {
    throw new Error('UI snapshot manifest snapshotHash is invalid');
  }
  if (manifest.directory !== `generations/${manifest.generation}`) {
    throw new Error('UI snapshot manifest directory does not match its generation');
  }
  const root = path.resolve(base, ...manifest.directory.split('/'));
  const prefix = `${base}${path.sep}`;
  if (!root.startsWith(prefix)) {
    throw new Error('UI snapshot manifest directory escapes the snapshot root');
  }
  const files = Array.isArray(manifest.files)
    ? manifest.files.filter((entry) => typeof entry === 'string' && entry.length > 0)
    : [];
  if (files.length === 0 || !files.includes('config.json')) {
    throw new Error('UI snapshot manifest file list is invalid');
  }
  for (const relative of files) {
    if (relative.includes('\\') || relative.startsWith('/') || relative.split('/').some((part) => part === '' || part === '.' || part === '..')) {
      throw new Error('UI snapshot manifest contains an invalid file path');
    }
    const target = path.join(root, ...relative.split('/'));
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      throw new Error(`UI snapshot generation is missing ${relative}`);
    }
  }
  const expectedRevision = crypto
    .createHash('sha256')
    .update(JSON.stringify({
      schemaVersion: manifest.schemaVersion,
      generation: manifest.generation,
      snapshotHash: manifest.snapshotHash,
      directory: manifest.directory,
      files: [...manifest.files].sort(),
    }))
    .digest('hex');
  if (manifest.revision !== expectedRevision) {
    throw new Error('UI snapshot manifest revision mismatch');
  }
  const hashFiles = files.filter((entry) => entry !== 'manifest.json');
  const actualHash = computeSnapshotHashFromDisk(root, hashFiles);
  if (actualHash !== manifest.snapshotHash) {
    throw new Error('UI snapshot generation content does not match its expected revision');
  }
  return { legacy: false, manifest, manifestPath, root };
}

export function loadSnapshot(dataDir) {
  const resolved = resolveVersionedRoot(dataDir);
  const root = resolved ? resolved.root : path.resolve(dataDir);
  const manifest = resolved ? resolved.manifest : null;
  const manifestPath = resolved ? resolved.manifestPath : path.join(root, 'manifest.json');
  const configPath = path.join(root, 'config.json');
  let rawConfig;
  try {
    rawConfig = JSON.parse(readTextFile(configPath, 'config.json'));
  } catch (err) {
    if (err && err.message && err.message.startsWith('UI snapshot')) throw err;
    throw new Error(`UI snapshot config.json is invalid JSON: ${err.message}`);
  }
  if (!isPlainObject(rawConfig)) {
    throw new Error('UI snapshot config.json must contain a JSON object');
  }

  const provider = typeof rawConfig.provider === 'string' ? rawConfig.provider : null;
  const flow = sanitizeFlow(rawConfig.flow);
  const members = Array.isArray(rawConfig.members)
    ? rawConfig.members.map(sanitizeMember).filter(Boolean)
    : [];

  let projectMarkdown;
  try {
    projectMarkdown = readTextFile(path.join(root, 'PROJECT.md'), 'PROJECT.md');
  } catch {
    projectMarkdown = '';
  }

  let snapshotHash = null;
  let schemaVersion = 1;
  let generation = null;
  let manifestRevision = null;
  if (manifest) {
    if (typeof manifest.snapshotHash === 'string') snapshotHash = manifest.snapshotHash;
    if (Number.isInteger(manifest.schemaVersion) && manifest.schemaVersion !== 2) {
      schemaVersion = manifest.schemaVersion;
    }
    if (typeof manifest.generation === 'string') generation = manifest.generation;
    if (typeof manifest.revision === 'string') manifestRevision = manifest.revision;
  } else if (fs.existsSync(manifestPath)) {
    try {
      const legacy = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (isPlainObject(legacy)) {
        if (typeof legacy.snapshotHash === 'string') snapshotHash = legacy.snapshotHash;
        if (Number.isInteger(legacy.schemaVersion)) schemaVersion = legacy.schemaVersion;
      }
    } catch {
      // Manifest is informational; ignore malformed metadata.
    }
  }
  if (Number.isInteger(rawConfig.schemaVersion)) schemaVersion = rawConfig.schemaVersion;
  if (resolved && resolved.legacy && manifest && Number.isInteger(manifest.schemaVersion)) {
    schemaVersion = manifest.schemaVersion;
  }

  const agents = new Map();
  for (const member of members) {
    const agentPath = path.join(root, 'agents', `${member.route}.md`);
    if (!fs.existsSync(agentPath)) {
      agents.set(member.route, '');
      continue;
    }
    agents.set(member.route, fs.readFileSync(agentPath, 'utf8'));
  }

  const membersByRoute = new Map(members.map((member) => [member.route, member]));

  return {
    dataDir: root,
    provider,
    flow,
    members,
    projectMarkdown,
    snapshot: {
      schemaVersion,
      hash: snapshotHash,
      ...(generation ? { generation } : {}),
      ...(manifestRevision ? { revision: manifestRevision } : {}),
    },
    agents,
    getConfig() {
      return {
        provider,
        projectMarkdown,
        flow: cloneJson(flow),
        stages: cloneJson(flow.stages),
        members: cloneJson(members),
        snapshot: {
          schemaVersion,
          hash: snapshotHash,
          ...(generation ? { generation } : {}),
          ...(manifestRevision ? { revision: manifestRevision } : {}),
        },
      };
    },
    getAgent(route) {
      if (typeof route !== 'string' || !agents.has(route)) return null;
      return agents.get(route);
    },
    hasMember(route) {
      return membersByRoute.has(route);
    },
  };
}
