import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

import { writeFileAtomic } from './atomic.mjs';
import { InstallError } from './errors.mjs';
import {
  appliedWorkflowRelativePath,
  generateManagedWorkflowYaml,
  generateMembersMapYaml,
  generateNginxConfig,
} from './generators.mjs';

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function fileSha256(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    return sha256(fs.readFileSync(filePath));
  } catch {
    return null;
  }
}

export const LIVE_GENERATION_FILE = 'ui-data/generation.json';

export function buildLiveGenerationInfo(applied) {
  if (!applied || typeof applied !== 'object' || !applied.outputs || typeof applied.outputs !== 'object') {
    throw new InstallError('Cannot build live generation metadata without applied output hashes');
  }
  const { workflowFile, workflowHash, membersMapHash } = applied.outputs;
  if (typeof workflowFile !== 'string' || !isSafeRelativeFile(workflowFile)) {
    throw new InstallError('Applied state has an invalid workflow_file for live generation metadata');
  }
  if (typeof workflowHash !== 'string' || !/^[a-f0-9]{64}$/.test(workflowHash)) {
    throw new InstallError('Applied state has an invalid workflowHash for live generation metadata');
  }
  if (typeof membersMapHash !== 'string' || !/^[a-f0-9]{64}$/.test(membersMapHash)) {
    throw new InstallError('Applied state has an invalid membersMapHash for live generation metadata');
  }
  if (!Number.isSafeInteger(applied.generation) || applied.generation < 1) {
    throw new InstallError('Applied state has an invalid generation for live generation metadata');
  }
  return {
    schemaVersion: 1,
    generation: applied.generation,
    workflow_file: workflowFile,
    workflow_hash: workflowHash,
    members_map_hash: membersMapHash,
  };
}

export function writeLiveGenerationInfo(repoRoot, applied) {
  const info = buildLiveGenerationInfo(applied);
  const target = path.join(repoRoot, ...LIVE_GENERATION_FILE.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  writeFileAtomic(target, `${JSON.stringify(info, null, 2)}\n`, 0o644);
  return info;
}

export function invalidateLiveGenerationInfo(repoRoot) {
  const target = path.join(repoRoot, ...LIVE_GENERATION_FILE.split('/'));
  try {
    fs.rmSync(target, { force: true });
  } catch (error) {
    throw new InstallError(`Unable to invalidate live generation metadata: ${error.message}`);
  }
  return true;
}

export function restoreLiveGenerationInfo(repoRoot, applied) {
  let valid = false;
  try {
    buildLiveGenerationInfo(applied);
    valid = true;
  } catch {
    valid = false;
  }
  if (valid) {
    writeLiveGenerationInfo(repoRoot, applied);
    return true;
  }
  const target = path.join(repoRoot, ...LIVE_GENERATION_FILE.split('/'));
  if (!fs.existsSync(target)) {
    invalidateLiveGenerationInfo(repoRoot);
  }
  return false;
}

export function readLiveGenerationInfo(repoRoot) {
  const target = path.join(repoRoot, ...LIVE_GENERATION_FILE.split('/'));
  const raw = fs.readFileSync(target, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new InstallError(`Live generation metadata is invalid JSON: ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schemaVersion !== 1) {
    throw new InstallError('Live generation metadata has an unsupported schema');
  }
  if (!Number.isSafeInteger(parsed.generation) || parsed.generation < 1) {
    throw new InstallError('Live generation metadata has an invalid generation');
  }
  if (typeof parsed.workflow_file !== 'string' || !isSafeRelativeFile(parsed.workflow_file)) {
    throw new InstallError('Live generation metadata has an invalid workflow_file');
  }
  if (typeof parsed.workflow_hash !== 'string' || !/^[a-f0-9]{64}$/.test(parsed.workflow_hash)) {
    throw new InstallError('Live generation metadata has an invalid workflow_hash');
  }
  if (typeof parsed.members_map_hash !== 'string' || !/^[a-f0-9]{64}$/.test(parsed.members_map_hash)) {
    throw new InstallError('Live generation metadata has an invalid members_map_hash');
  }
  return {
    schemaVersion: 1,
    generation: parsed.generation,
    workflow_file: parsed.workflow_file,
    workflow_hash: parsed.workflow_hash,
    members_map_hash: parsed.members_map_hash,
  };
}

export function uiManifestRevision(manifest) {
  return sha256(JSON.stringify({
    schemaVersion: manifest.schemaVersion,
    generation: manifest.generation,
    snapshotHash: manifest.snapshotHash,
    directory: manifest.directory,
    files: [...manifest.files].sort(),
  }));
}

function isSafeRelativeFile(relative) {
  return (
    typeof relative === 'string' &&
    relative.length > 0 &&
    !relative.startsWith('/') &&
    !relative.includes('\\\\') &&
    !relative.split('/').some((part) => part === '' || part === '.' || part === '..')
  );
}

export function verifyUiOutputFiles(repoRoot) {
  const targetRoot = path.join(repoRoot, 'ui-data');
  const manifestPath = path.join(targetRoot, 'manifest.json');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    return { ok: false, problem: `ui manifest is missing or invalid JSON (${error.code || error.message})` };
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, problem: 'ui manifest is not an object' };
  }
  if (manifest.schemaVersion !== 2 || typeof manifest.generation !== 'string' || typeof manifest.directory !== 'string') {
    return { ok: false, problem: 'ui manifest has invalid schema/generation/directory' };
  }
  if (manifest.directory !== `generations/${manifest.generation}` || !/^[a-zA-Z0-9._-]+$/.test(manifest.generation)) {
    return { ok: false, problem: 'ui manifest directory does not match generation' };
  }
  if (typeof manifest.snapshotHash !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.snapshotHash)) {
    return { ok: false, problem: 'ui manifest snapshotHash is invalid' };
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0 || !manifest.files.includes('config.json')) {
    return { ok: false, problem: 'ui manifest file list is invalid' };
  }
  for (const relative of manifest.files) {
    if (!isSafeRelativeFile(relative)) {
      return { ok: false, problem: `ui manifest contains invalid path ${relative}` };
    }
  }
  try {
    if (manifest.revision !== uiManifestRevision(manifest)) {
      return { ok: false, problem: 'ui manifest revision mismatch' };
    }
  } catch {
    return { ok: false, problem: 'ui manifest revision cannot be computed' };
  }
  const generationRoot = path.join(targetRoot, 'generations', manifest.generation);
  const prefix = path.join(targetRoot, 'generations') + path.sep;
  if (!path.resolve(generationRoot).startsWith(prefix)) {
    return { ok: false, problem: 'ui manifest generation path escapes ui-data' };
  }
  try {
    if (!fs.statSync(generationRoot).isDirectory()) {
      return { ok: false, problem: 'ui generation directory is not a directory' };
    }
  } catch {
    return { ok: false, problem: 'ui generation directory is missing' };
  }
  const hash = crypto.createHash('sha256');
  const hashFiles = manifest.files.filter((entry) => entry !== 'manifest.json').sort();
  for (const relative of manifest.files) {
    const filePath = path.join(generationRoot, ...relative.split('/'));
    try {
      if (!fs.statSync(filePath).isFile()) {
        return { ok: false, problem: `ui generation file is not regular: ${relative}` };
      }
    } catch {
      return { ok: false, problem: `ui generation file is missing: ${relative}` };
    }
  }
  for (const relative of hashFiles) {
    const content = fs.readFileSync(path.join(generationRoot, ...relative.split('/')), 'utf8');
    hash.update(relative);
    hash.update('\0');
    hash.update(content);
    hash.update('\0');
  }
  if (hash.digest('hex') !== manifest.snapshotHash) {
    return { ok: false, problem: 'ui generation content does not match manifest snapshotHash' };
  }
  try {
    const config = JSON.parse(fs.readFileSync(path.join(generationRoot, 'config.json'), 'utf8'));
    if (!config || typeof config !== 'object' || !Array.isArray(config.members)) {
      return { ok: false, problem: 'ui generation config.json is missing members' };
    }
  } catch {
    return { ok: false, problem: 'ui generation config.json is invalid JSON' };
  }
  try {
    const generationMeta = JSON.parse(fs.readFileSync(path.join(generationRoot, 'manifest.json'), 'utf8'));
    if (
      !generationMeta ||
      generationMeta.generation !== manifest.generation ||
      generationMeta.snapshotHash !== manifest.snapshotHash
    ) {
      return { ok: false, problem: 'ui generation manifest.json does not match root manifest' };
    }
  } catch {
    return { ok: false, problem: 'ui generation manifest.json is invalid JSON' };
  }
  return { ok: true, manifest, generationRoot, manifestPath };
}

export function inspectPublishedOutputs(repoRoot, applied) {
  const issues = { manager: [], gateway: [], dashboard: [] };
  const outputs = applied?.outputs;
  if (!outputs || typeof outputs !== 'object') {
    issues.manager.push('applied state has no recorded generated output hashes');
    return issues;
  }
  const mapPath = path.join(repoRoot, 'members-map.yaml');
  let mapText = null;
  try {
    mapText = fs.readFileSync(mapPath, 'utf8');
  } catch {
    issues.manager.push('members-map.yaml is missing');
  }
  if (mapText !== null) {
    const mapHash = sha256(mapText);
    if (mapHash !== outputs.membersMapHash) {
      issues.manager.push(`members-map.yaml hash ${mapHash} does not match applied state ${outputs.membersMapHash}`);
    }
    let mapDoc = null;
    try {
      mapDoc = YAML.parse(mapText);
    } catch {
      issues.manager.push('members-map.yaml is invalid YAML');
    }
    if (mapDoc && typeof mapDoc === 'object') {
      if (mapDoc.generation !== applied.generation) {
        issues.manager.push(`members-map.yaml generation ${JSON.stringify(mapDoc.generation)} does not match applied generation ${applied.generation}`);
      }
      const workflowFile = mapDoc.workflow_file;
      if (typeof workflowFile !== 'string' || workflowFile.length === 0) {
        issues.manager.push('members-map.yaml has no workflow_file reference');
      } else {
        if (workflowFile !== outputs.workflowFile) {
          issues.manager.push(`members-map.yaml workflow_file ${workflowFile} does not match applied state ${outputs.workflowFile}`);
        }
        const workflowPath = path.resolve(repoRoot, ...workflowFile.split('/'));
        if (!workflowPath.startsWith(path.resolve(repoRoot) + path.sep)) {
          issues.manager.push(`members-map.yaml workflow_file escapes factory home: ${workflowFile}`);
        } else {
          const workflowHash = fileSha256(workflowPath);
          if (workflowHash === null) {
            issues.manager.push(`published workflow file is missing: ${workflowFile}`);
          } else if (workflowHash !== outputs.workflowHash) {
            issues.manager.push(`published workflow file ${workflowFile} hash does not match applied state`);
          }
        }
      }
    }
  }
  const nginxPath = path.join(repoRoot, 'nginx', 'conf.d', 'members.conf');
  const nginxHash = fileSha256(nginxPath);
  if (nginxHash === null) {
    issues.gateway.push('nginx/conf.d/members.conf is missing');
  } else if (nginxHash !== outputs.nginxConfigHash) {
    issues.gateway.push(`nginx/conf.d/members.conf hash ${nginxHash} does not match applied state ${outputs.nginxConfigHash}`);
  }
  const uiCheck = verifyUiOutputFiles(repoRoot);
  if (!uiCheck.ok) {
    issues.dashboard.push(uiCheck.problem);
  } else {
    const manifest = uiCheck.manifest;
    if (outputs.uiGeneration && manifest.generation !== outputs.uiGeneration) {
      issues.dashboard.push(`ui manifest generation ${manifest.generation} does not match applied state ${outputs.uiGeneration}`);
    }
    if (outputs.uiSnapshotHash && manifest.snapshotHash !== outputs.uiSnapshotHash) {
      issues.dashboard.push(`ui manifest snapshotHash does not match applied state`);
    }
    if (outputs.uiManifestRevision && manifest.revision !== outputs.uiManifestRevision) {
      issues.dashboard.push(`ui manifest revision does not match applied state`);
    }
  }
  return issues;
}

export function verifyCommittedOutputs({ repoRoot, plan, uiGeneration = null, uiManifest = null }) {
  const generation = plan.generation.next;
  const workflowRelative = appliedWorkflowRelativePath(generation);
  const workflowPath = path.join(repoRoot, ...workflowRelative.split('/'));
  const expectedWorkflow = generateManagedWorkflowYaml(repoRoot, plan.flowDefinition);
  const workflowHash = fileSha256(workflowPath);
  if (workflowHash === null) throw new InstallError(`Published workflow file is missing before commit: ${workflowRelative}`);
  const actualWorkflow = fs.readFileSync(workflowPath, 'utf8');
  if (actualWorkflow !== expectedWorkflow) {
    throw new InstallError(`Published workflow file ${workflowRelative} does not match the current validated workflow`);
  }

  const mapPath = path.join(repoRoot, 'members-map.yaml');
  const expectedMap = generateMembersMapYaml(plan.inputs, {
    generation,
    workflowFile: workflowRelative,
  });
  let actualMap;
  try {
    actualMap = fs.readFileSync(mapPath, 'utf8');
  } catch {
    throw new InstallError('Published members-map.yaml is missing before commit');
  }
  if (actualMap !== expectedMap) {
    throw new InstallError(`Published members-map.yaml does not match generation ${generation} expected bytes`);
  }
  const mapHash = sha256(actualMap);

  const nginxPath = path.join(repoRoot, 'nginx', 'conf.d', 'members.conf');
  const expectedNginx = generateNginxConfig(plan.plannedRoutes);
  let actualNginx;
  try {
    actualNginx = fs.readFileSync(nginxPath, 'utf8');
  } catch {
    throw new InstallError('Published nginx/conf.d/members.conf is missing before commit');
  }
  if (actualNginx !== expectedNginx) {
    throw new InstallError('Published nginx/conf.d/members.conf does not match the active roster configuration');
  }
  const nginxHash = sha256(actualNginx);

  const uiCheck = verifyUiOutputFiles(repoRoot);
  if (!uiCheck.ok) throw new InstallError(`Published UI snapshot is invalid before commit: ${uiCheck.problem}`);
  const manifest = uiCheck.manifest;
  const expectedSnapshot = plan.desiredOutputs?.uiSnapshot || null;
  if (expectedSnapshot && manifest.snapshotHash !== expectedSnapshot.snapshotHash) {
    throw new InstallError('Published UI snapshot hash does not match the expected roster snapshot');
  }
  if (uiGeneration && manifest.generation !== uiGeneration) {
    throw new InstallError(`Published UI manifest generation ${manifest.generation} does not match expected ${uiGeneration}`);
  }
  if (uiManifest && (manifest.revision !== uiManifest.revision || manifest.generation !== uiManifest.generation)) {
    throw new InstallError('Published UI manifest does not match the manifest written during publication');
  }
  return {
    workflowHash,
    workflowFile: workflowRelative,
    membersMapHash: mapHash,
    nginxConfigHash: nginxHash,
    uiSnapshotHash: manifest.snapshotHash,
    uiGeneration: manifest.generation,
    uiManifestRevision: manifest.revision,
  };
}
