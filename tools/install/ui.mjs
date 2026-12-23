import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

import { writeFileAtomic } from './atomic.mjs';
import { ConfigError, InstallError } from './errors.mjs';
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
  const role = typeof roleContent === 'string' ? roleContent : '';
  const pointerLines = new Set([MEMBER_TASKS_POINTER_LINE, MEMBER_AGENT_POINTER_LINE]);
  const filtered = role
    .split(/\r?\n/)
    .filter((line) => !pointerLines.has(line))
    .join('\n');
  const pointerBlock = `${MEMBER_TASKS_POINTER_LINE}\n\n${MEMBER_AGENT_POINTER_LINE}\n`;
  if (filtered.trim().length === 0) {
    return pointerBlock;
  }
  const base = filtered.endsWith('\n') ? filtered : `${filtered}\n`;
  return `${base}\n${pointerBlock}`;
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

export function writeUiSnapshot(repoRoot, snapshot) {
  const targetDir = path.join(repoRoot, 'ui-data');
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    const desired = new Map();
    for (const [relative, content] of snapshot.files) {
      const normalized = relative.split(path.sep).join('/');
      desired.set(normalized, content);
    }
    pruneSnapshotDir(targetDir, targetDir, desired);
    for (const [relative, content] of desired) {
      const filePath = path.resolve(targetDir, ...relative.split('/'));
      const targetPrefix = targetDir.endsWith(path.sep) ? targetDir : `${targetDir}${path.sep}`;
      if (!filePath.startsWith(targetPrefix)) {
        throw new InstallError(`Refusing to write snapshot file outside ${targetDir}: ${relative}`);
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
    return targetDir;
  } catch (err) {
    if (err instanceof InstallError) throw err;
    throw new InstallError(`Failed to write UI snapshot at ${targetDir}: ${err.message}`);
  }
}
