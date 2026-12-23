import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

import { writeFileAtomic } from './atomic.mjs';
import { ConfigError, InstallError } from './errors.mjs';
import { renderEffectiveAgentsMd } from './role.mjs';
import { redact } from './redact.mjs';

const FLOW_STAGE_FIELDS = [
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

export const MEMBER_PROJECT_FILE = '/var/project.md';
export const MEMBER_AGENT_POINTER_LINE = `Project details are available in ${MEMBER_PROJECT_FILE}`;
export const MEMBER_TASKS_GUIDE_FILE = '/var/how_to_work_with_tasks.md';
export const MEMBER_TASKS_POINTER_LINE = `Please read how to work with tasks here: ${MEMBER_TASKS_GUIDE_FILE}`;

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

export function sanitizeFlowForSnapshot(raw) {
  const source = isPlainObject(raw) ? raw : {};
  let rawStages = [];
  if (source.stages !== undefined && source.stages !== null) {
    if (!Array.isArray(source.stages)) {
      throw new ConfigError('flow.yaml: stages must be a list');
    }
    rawStages = source.stages;
  }

  const stages = [];
  for (let index = 0; index < rawStages.length; index += 1) {
    const stage = rawStages[index];
    if (!isPlainObject(stage)) {
      throw new ConfigError(`flow.yaml: stage ${index + 1} must be a mapping`);
    }
    const sanitized = {};
    for (const field of FLOW_STAGE_FIELDS) {
      if (stage[field] !== undefined) {
        sanitized[field] = cloneJson(stage[field]);
      }
    }
    stages.push(sanitized);
  }

  return {
    name: typeof source.name === 'string' ? source.name : null,
    description: typeof source.description === 'string' ? source.description : null,
    stages,
  };
}

export function loadFlowDefinition(repoRoot) {
  const flowPath = path.join(repoRoot, 'flow.yaml');
  let stat;
  try {
    stat = fs.statSync(flowPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {
        present: false,
        flowPath,
        flow: { name: null, description: null, stages: [] },
      };
    }
    throw new ConfigError(`Unable to inspect flow.yaml at ${flowPath}: ${err.code || err.message}`);
  }
  if (!stat.isFile()) {
    throw new ConfigError(`flow.yaml must be a regular file: ${flowPath}`);
  }
  let source;
  try {
    source = fs.readFileSync(flowPath, 'utf8');
  } catch (err) {
    throw new ConfigError(`Unable to read flow.yaml at ${flowPath}: ${err.code || err.message}`);
  }
  if (source.trim().length === 0) {
    return {
      present: true,
      flowPath,
      flow: { name: null, description: null, stages: [] },
    };
  }
  let doc;
  try {
    doc = YAML.parseDocument(source);
  } catch {
    throw new ConfigError('flow.yaml: invalid YAML');
  }
  if (doc.errors && doc.errors.length > 0) {
    const error = doc.errors[0];
    const pos = error.linePos && error.linePos[0];
    const where = pos ? ` at line ${pos.line}, column ${pos.col}` : '';
    throw new ConfigError(`flow.yaml: invalid YAML${where}`);
  }
  let raw;
  try {
    raw = doc.toJS();
  } catch {
    throw new ConfigError('flow.yaml: invalid YAML');
  }
  if (raw === null || raw === undefined) raw = {};
  if (!isPlainObject(raw)) {
    throw new ConfigError('flow.yaml: top level must be a mapping');
  }
  return {
    present: true,
    flowPath,
    flow: sanitizeFlowForSnapshot(raw),
  };
}

export function buildEffectiveAgentMd(roleContent) {
  const rendered = renderEffectiveAgentsMd(typeof roleContent === 'string' ? roleContent : '', [], true);
  if (!rendered.ok) throw new ConfigError(rendered.error);
  return rendered.content;
}

export function computeSnapshotHash(files) {
  const hash = crypto.createHash('sha256');
  const keys = [...files.keys()].sort();
  for (const key of keys) {
    hash.update(key);
    hash.update('\0');
    hash.update(files.get(key));
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function buildUiSnapshot(inputs, flowDefinition) {
  const files = new Map();
  const flow = flowDefinition.flow;
  const projectMarkdown = redact(inputs.projectContent);
  files.set('PROJECT.md', projectMarkdown);

  const yamlFlow = {};
  if (flow.name !== null) yamlFlow.name = flow.name;
  if (flow.description !== null) yamlFlow.description = flow.description;
  yamlFlow.stages = flow.stages;
  files.set('flow.yaml', redact(YAML.stringify(yamlFlow, { lineWidth: 0 })));

  const members = inputs.members.map((member) => ({
    route: member.route,
    docker_name: member.name,
    base_path: `/v1/${member.route}`,
    model: member.model,
    image: member.imageProfile ?? member.image ?? 'default',
    docker_access: member.dockerAccess ?? 'disabled',
    resources: member.resources ?? null,
    docker_resources: member.dockerResources ?? null,
    playwright: member.playwright,
    git_access: member.gitAccess,
    git_repo: member.gitRepo ?? null,
    instruction_file: member.instructionFile,
  }));

  const config = {
    schemaVersion: 1,
    provider: inputs.provider,
    flow,
    members,
  };
  files.set('config.json', redact(`${JSON.stringify(config, null, 2)}\n`));

  for (const member of inputs.members) {
    let roleContent;
    try {
      roleContent = fs.readFileSync(member.instructionAbs, 'utf8');
    } catch (err) {
      throw new InstallError(
        `Unable to read instruction file for member ${member.route}: ${err.code || err.message}`,
      );
    }
    const effective = buildEffectiveAgentMd(roleContent);
    files.set(`agents/${member.route}.md`, redact(effective));
  }

  const snapshotHash = computeSnapshotHash(files);
  files.set(
    'manifest.json',
    `${JSON.stringify({ schemaVersion: 1, snapshotHash }, null, 2)}\n`,
  );

  return { files, snapshotHash, members };
}

function pruneSnapshotDir(dir, targetDir, desired, relativeBase = '') {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = relativeBase ? `${relativeBase}/${entry.name}` : entry.name;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      pruneSnapshotDir(fullPath, targetDir, desired, relative);
      try {
        if (fs.readdirSync(fullPath).length === 0) fs.rmdirSync(fullPath);
      } catch {
        // Ignore non-empty/race failures.
      }
    } else if (!desired.has(relative)) {
      fs.rmSync(fullPath, { force: true });
    }
  }
}

function snapshotRelativeFiles(snapshot) {
  const desired = new Map();
  for (const [relative, content] of snapshot.files) {
    const normalized = String(relative).split(path.sep).join('/');
    if (
      normalized.length === 0 ||
      normalized.startsWith('/') ||
      normalized.split('/').some((part) => part === '..' || part === '.' || part === '')
    ) {
      throw new InstallError(`Invalid snapshot file path: ${relative}`);
    }
    desired.set(normalized, content);
  }
  return desired;
}

function ensureSnapshotDirSafe(targetDir) {
  const resolved = path.resolve(targetDir);
  const base = path.resolve(targetDir);
  if (resolved !== base) throw new InstallError(`Invalid snapshot directory: ${targetDir}`);
  return resolved;
}

function writeSnapshotFiles(dir, desired) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [relative, content] of desired) {
    const filePath = path.resolve(dir, ...relative.split('/'));
    const prefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
    if (!filePath.startsWith(prefix)) {
      throw new InstallError(`Refusing to write snapshot file outside ${dir}: ${relative}`);
    }
    let existing = null;
    try {
      existing = fs.readFileSync(filePath, 'utf8');
    } catch {
      existing = null;
    }
    if (existing === content) continue;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileAtomic(filePath, content, 0o644);
  }
}

function pruneUnusedFiles(dir, desired, relativeBase = '') {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = relativeBase ? `${relativeBase}/${entry.name}` : entry.name;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      pruneUnusedFiles(fullPath, desired, relative);
      try {
        if (fs.readdirSync(fullPath).length === 0) fs.rmdirSync(fullPath);
      } catch {
        // Ignore races.
      }
    } else if (!desired.has(relative)) {
      fs.rmSync(fullPath, { force: true });
    }
  }
}

export function validateGeneratedSnapshot(snapshot) {
  const desired = snapshotRelativeFiles(snapshot);
  if (!desired.has('config.json')) throw new InstallError('UI snapshot is missing config.json');
  let parsedConfig;
  try {
    parsedConfig = JSON.parse(desired.get('config.json'));
  } catch {
    throw new InstallError('UI snapshot config.json is invalid JSON');
  }
  if (!parsedConfig || typeof parsedConfig !== 'object' || !Array.isArray(parsedConfig.members)) {
    throw new InstallError('UI snapshot config.json is missing members');
  }
  for (const [relative, content] of desired) {
    if (typeof content !== 'string') {
      throw new InstallError(`UI snapshot file ${relative} is not text`);
    }
    if (Buffer.byteLength(content, 'utf8') > 2 * 1024 * 1024) {
      throw new InstallError(`UI snapshot file ${relative} exceeds size limit`);
    }
  }
  return desired;
}

export function buildSnapshotManifest(snapshot, { generation } = {}) {
  const gen = generation || `gen-${snapshot.snapshotHash.slice(0, 20)}`;
  if (!/^[a-zA-Z0-9._-]+$/.test(gen)) {
    throw new InstallError(`Invalid UI snapshot generation: ${gen}`);
  }
  const manifest = {
    schemaVersion: 2,
    generation: gen,
    snapshotHash: snapshot.snapshotHash,
    directory: `generations/${gen}`,
    files: [...snapshot.files.keys()].map((key) => key.split(path.sep).join('/')).sort(),
  };
  manifest.revision = crypto
    .createHash('sha256')
    .update(JSON.stringify({
      schemaVersion: manifest.schemaVersion,
      generation: manifest.generation,
      snapshotHash: manifest.snapshotHash,
      directory: manifest.directory,
      files: manifest.files,
    }))
    .digest('hex');
  return manifest;
}

export function readUiSnapshotManifest(repoRoot) {
  const manifestPath = path.join(repoRoot, 'ui-data', 'manifest.json');
  if (!fs.existsSync(manifestPath)) return null;
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return manifest && typeof manifest === 'object' ? { manifest, manifestPath } : null;
  } catch {
    return null;
  }
}

export function writeVersionedUiSnapshot(repoRoot, snapshot, { generation } = {}) {
  const targetDir = path.join(repoRoot, 'ui-data');
  const desired = validateGeneratedSnapshot(snapshot);
  const manifest = buildSnapshotManifest(snapshot, { generation });
  const generationDir = path.join(targetDir, 'generations', manifest.generation);
  try {
    fs.mkdirSync(path.join(targetDir, 'generations'), { recursive: true });
    // Stage files under a temporary directory, then move into place so the
    // manifest can never reference a partially written generation.
    const tempDir = path.join(
      targetDir,
      'generations',
      `.stage-${manifest.generation}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
    );
    fs.mkdirSync(tempDir, { recursive: true });
    try {
      writeSnapshotFiles(tempDir, desired);
      let existing = null;
      try {
        existing = fs.readFileSync(path.join(generationDir, 'manifest.json'), 'utf8');
      } catch {
        existing = null;
      }
      const generationMeta = `${JSON.stringify({ generation: manifest.generation, snapshotHash: manifest.snapshotHash }, null, 2)}\n`;
      if (existing !== generationMeta) {
        fs.mkdirSync(generationDir, { recursive: true });
        for (const [relative] of desired) {
          const source = path.join(tempDir, ...relative.split('/'));
          const dest = path.join(generationDir, ...relative.split('/'));
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          if (fs.existsSync(dest)) {
            let same = false;
            try {
              same = fs.readFileSync(source, 'utf8') === fs.readFileSync(dest, 'utf8');
            } catch {
              same = false;
            }
            if (same) continue;
          }
          fs.copyFileSync(source, dest);
        }
        writeFileAtomic(path.join(generationDir, 'manifest.json'), generationMeta, 0o644);
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    const previous = readUiSnapshotManifest(repoRoot);
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    const manifestPath = path.join(targetDir, 'manifest.json');
    let currentText = null;
    try {
      currentText = fs.readFileSync(manifestPath, 'utf8');
    } catch {
      currentText = null;
    }
    if (currentText !== manifestText) {
      writeFileAtomic(manifestPath, manifestText, 0o644);
    }
    // Keep the current and previous generation directories for rollback; prune older ones.
    const keep = new Set([manifest.generation]);
    if (previous && previous.manifest && typeof previous.manifest.generation === 'string') {
      keep.add(previous.manifest.generation);
    }
    const gensRoot = path.join(targetDir, 'generations');
    if (fs.existsSync(gensRoot)) {
      for (const entry of fs.readdirSync(gensRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith('.stage-')) continue;
        if (!keep.has(entry.name)) {
          fs.rmSync(path.join(gensRoot, entry.name), { recursive: true, force: true });
        }
      }
    }
    return {
      dir: targetDir,
      generationDir,
      generation: manifest.generation,
      manifestPath,
      manifest,
      snapshotHash: snapshot.snapshotHash,
    };
  } catch (err) {
    if (err instanceof InstallError) throw err;
    throw new InstallError(`Failed to write UI snapshot at ${targetDir}: ${err.message}`);
  }
}

export function writeUiSnapshot(repoRoot, snapshot, options = {}) {
  return writeVersionedUiSnapshot(repoRoot, snapshot, options).dir;
}
