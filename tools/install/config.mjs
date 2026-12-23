import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

import { writeFileAtomic } from './atomic.mjs';
import { ConfigError } from './errors.mjs';
import { setSecrets } from './redact.mjs';

const ROUTE_RE = /^[a-z0-9][a-z0-9-]*$/;
const RESERVED_ROUTES = new Set(['nginx']);
const TOP_LEVEL_KEYS = new Set(['provider', 'members']);
const MEMBER_KEYS = new Set([
  'model',
  'instruction_file',
  'playwright',
  'git_access',
  'git_repo',
  'git_ssh_key',
  'git_ssh_key_file',
]);

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseDotenv(content, filePath) {
  const env = {};
  const lines = content.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index].trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice('export '.length).trim();
    const equals = line.indexOf('=');
    if (equals <= 0) {
      throw new ConfigError(`${filePath}:${index + 1}: invalid line (expected KEY=VALUE)`);
    }
    const key = line.slice(0, equals).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new ConfigError(`${filePath}:${index + 1}: invalid variable name`);
    }
    let value = line.slice(equals + 1).trim();
    if (value.startsWith('"') || value.startsWith("'")) {
      const quote = value[0];
      if (value.length < 2 || !value.endsWith(quote)) {
        throw new ConfigError(`${filePath}:${index + 1}: unterminated quoted value for ${key}`);
      }
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\r')
          .replace(/\\t/g, '\t')
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, '\\');
      }
    } else {
      const comment = value.search(/\s+#/);
      if (comment !== -1) value = value.slice(0, comment).trim();
    }
    env[key] = value;
  }
  return env;
}

function loadEnv(repoRoot) {
  const envPath = path.join(repoRoot, '.env');
  let stat;
  try {
    stat = fs.statSync(envPath);
  } catch {
    throw new ConfigError(`Missing .env at ${envPath} (copy .env.example and fill in the required values)`);
  }
  if (!stat.isFile()) {
    throw new ConfigError(`${envPath} must be a regular file`);
  }
  const parsed = parseDotenv(fs.readFileSync(envPath, 'utf8'), '.env');
  const providerApiKey = parsed.PROVIDER_API_KEY;
  const memberApiToken = parsed.MEMBER_API_TOKEN;
  const uiUserRaw = parsed.UI_USER;
  const uiPass = parsed.UI_PASS;
  const missing = [];
  if (typeof providerApiKey !== 'string' || providerApiKey.trim().length === 0) {
    missing.push('PROVIDER_API_KEY');
  }
  if (typeof memberApiToken !== 'string' || memberApiToken.trim().length === 0) {
    missing.push('MEMBER_API_TOKEN');
  }
  if (typeof uiUserRaw !== 'string' || uiUserRaw.trim().length === 0) {
    missing.push('UI_USER');
  }
  if (typeof uiPass !== 'string' || uiPass.trim().length === 0) {
    missing.push('UI_PASS');
  }
  if (missing.length > 0) {
    throw new ConfigError(`.env is missing required non-empty value(s): ${missing.join(', ')}`);
  }
  const uiUser = uiUserRaw.trim();
  if (uiUser.includes(':') || /[\r\n]/.test(uiUser)) {
    throw new ConfigError('.env: UI_USER must not contain ":" or newlines');
  }
  if (/[\r\n]/.test(uiPass)) {
    throw new ConfigError('.env: UI_PASS must not contain newlines');
  }
  setSecrets([providerApiKey, memberApiToken, uiPass]);
  return { providerApiKey, memberApiToken, uiUser, uiPass };
}

function parseGlobalConfig(repoRoot) {
  const configPath = path.join(repoRoot, 'global_config.yaml');
  let stat;
  try {
    stat = fs.statSync(configPath);
  } catch {
    throw new ConfigError(`Missing global_config.yaml at ${configPath} (copy global_config.example.yaml)`);
  }
  if (!stat.isFile()) {
    throw new ConfigError(`${configPath} must be a regular file`);
  }
  const source = fs.readFileSync(configPath, 'utf8');
  let doc;
  try {
    doc = YAML.parseDocument(source);
  } catch {
    throw new ConfigError('global_config.yaml: invalid YAML');
  }
  if (doc.errors && doc.errors.length > 0) {
    const error = doc.errors[0];
    const pos = error.linePos && error.linePos[0];
    const where = pos ? ` at line ${pos.line}, column ${pos.col}` : '';
    throw new ConfigError(`global_config.yaml: invalid YAML${where}`);
  }
  let raw;
  try {
    raw = doc.toJS();
  } catch {
    throw new ConfigError('global_config.yaml: invalid YAML');
  }
  if (!isPlainObject(raw)) {
    throw new ConfigError('global_config.yaml: top level must be a mapping');
  }
  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      throw new ConfigError(
        `global_config.yaml: unknown top-level key "${key}" (supported: provider, members)`,
      );
    }
  }
  return raw;
}

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ConfigError(`global_config.yaml: ${label} must be a non-empty string`);
  }
  return value.trim();
}

function optionalString(value, label) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ConfigError(`global_config.yaml: ${label} must be a non-empty string when set`);
  }
  return value;
}

function optionalBoolean(value, label, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    throw new ConfigError(`global_config.yaml: ${label} must be a boolean`);
  }
  return value;
}

function fileDigest(absPath, label) {
  let stat;
  try {
    stat = fs.statSync(absPath);
  } catch {
    throw new ConfigError(`${label} does not exist: ${absPath}`);
  }
  if (!stat.isFile()) {
    throw new ConfigError(`${label} must be a regular file: ${absPath}`);
  }
  let content;
  try {
    content = fs.readFileSync(absPath);
  } catch (err) {
    throw new ConfigError(`Unable to read ${label} at ${absPath}: ${err.code || err.message}`);
  }
  return { digest: sha256(content), size: content.length };
}

function resolveRelativeFile(repoRoot, rawPath, label) {
  if (path.isAbsolute(rawPath)) {
    throw new ConfigError(`${label} must be a path relative to the repo root: ${rawPath}`);
  }
  const absPath = path.resolve(repoRoot, rawPath);
  return absPath;
}

function loadProjectDescription(repoRoot) {
  const projectPath = path.join(repoRoot, 'PROJECT.md');
  let stat;
  try {
    stat = fs.statSync(projectPath);
  } catch {
    throw new ConfigError(
      `Missing PROJECT.md at ${projectPath} (copy templates/PROJECT.md to PROJECT.md and fill it in before running install.sh)`,
    );
  }
  if (!stat.isFile()) {
    throw new ConfigError(`PROJECT.md must be a regular file: ${projectPath}`);
  }
  let content;
  try {
    content = fs.readFileSync(projectPath, 'utf8');
  } catch (err) {
    throw new ConfigError(
      `Unable to read PROJECT.md at ${projectPath}: ${err.code || err.message}`,
    );
  }
  if (content.trim().length === 0) {
    throw new ConfigError(
      `PROJECT.md at ${projectPath} must be a non-empty file (copy templates/PROJECT.md and fill it in before running install.sh)`,
    );
  }
  return { projectPath, content, digest: sha256(content) };
}

function loadTasksGuide(repoRoot) {
  const guidePath = path.join(repoRoot, 'how_to_work_with_tasks.md');
  let stat;
  try {
    stat = fs.statSync(guidePath);
  } catch {
    throw new ConfigError(
      `Missing how_to_work_with_tasks.md at ${guidePath} (this file should ship with the factory repo)`,
    );
  }
  if (!stat.isFile()) {
    throw new ConfigError(`how_to_work_with_tasks.md must be a regular file: ${guidePath}`);
  }
  let content;
  try {
    content = fs.readFileSync(guidePath, 'utf8');
  } catch (err) {
    throw new ConfigError(
      `Unable to read how_to_work_with_tasks.md at ${guidePath}: ${err.code || err.message}`,
    );
  }
  if (content.trim().length === 0) {
    throw new ConfigError(
      `how_to_work_with_tasks.md at ${guidePath} must be a non-empty file`,
    );
  }
  return { guidePath, content, digest: sha256(content) };
}

export function loadAndValidateInputs(repoRoot) {
  const env = loadEnv(repoRoot);
  const raw = parseGlobalConfig(repoRoot);
  const project = loadProjectDescription(repoRoot);
  const tasksGuide = loadTasksGuide(repoRoot);
  const provider = requireNonEmptyString(raw.provider, 'provider');

  if (!isPlainObject(raw.members)) {
    throw new ConfigError('global_config.yaml: members must be a mapping of route names to member specs');
  }
  const routeNames = Object.keys(raw.members);
  if (routeNames.length === 0) {
    throw new ConfigError('global_config.yaml: members must contain at least one member');
  }

  const secrets = [env.providerApiKey, env.memberApiToken, env.uiPass];
  const members = [];

  for (const route of routeNames) {
    if (!ROUTE_RE.test(route)) {
      throw new ConfigError(
        `global_config.yaml: invalid route name "${route}" (must match ^[a-z0-9][a-z0-9-]*$)`,
      );
    }
    if (RESERVED_ROUTES.has(route)) {
      throw new ConfigError(
        `global_config.yaml: route name "${route}" is reserved (collides with factory-nginx)`,
      );
    }
    const spec = raw.members[route];
    const prefix = `members.${route}`;
    if (!isPlainObject(spec)) {
      throw new ConfigError(`global_config.yaml: ${prefix} must be a mapping`);
    }
    for (const key of Object.keys(spec)) {
      if (!MEMBER_KEYS.has(key)) {
        throw new ConfigError(
          `global_config.yaml: ${prefix} has unknown key "${key}" (supported: ${[...MEMBER_KEYS].join(', ')})`,
        );
      }
    }

    const model = requireNonEmptyString(spec.model, `${prefix}.model`);
    const instructionFile = requireNonEmptyString(
      spec.instruction_file,
      `${prefix}.instruction_file`,
    );
    const instructionAbs = resolveRelativeFile(
      repoRoot,
      instructionFile,
      `${prefix}.instruction_file`,
    );
    const instruction = fileDigest(instructionAbs, `${prefix}.instruction_file`);

    const playwright = optionalBoolean(spec.playwright, `${prefix}.playwright`, false);
    const gitAccess = optionalBoolean(spec.git_access, `${prefix}.git_access`, false);
    const gitRepo = optionalString(spec.git_repo, `${prefix}.git_repo`);

    const gitSshKeyRaw = optionalString(spec.git_ssh_key, `${prefix}.git_ssh_key`);
    let gitSshKey;
    if (gitSshKeyRaw !== undefined) {
      if (gitSshKeyRaw.trim().length === 0) {
        throw new ConfigError(
          `global_config.yaml: ${prefix}.git_ssh_key must be a non-empty string when set`,
        );
      }
      gitSshKey = gitSshKeyRaw;
      secrets.push(gitSshKeyRaw);
    }

    const gitKeyFileRaw = optionalString(spec.git_ssh_key_file, `${prefix}.git_ssh_key_file`);
    let gitKeyFileAbs;
    let gitKeyFileDigest;
    if (gitKeyFileRaw !== undefined) {
      const trimmed = gitKeyFileRaw.trim();
      gitKeyFileAbs = path.isAbsolute(trimmed)
        ? path.normalize(trimmed)
        : path.resolve(repoRoot, trimmed);
      const digestInfo = fileDigest(gitKeyFileAbs, `${prefix}.git_ssh_key_file`);
      gitKeyFileDigest = digestInfo.digest;
      try {
        const keyContent = fs.readFileSync(gitKeyFileAbs, 'utf8');
        if (keyContent.trim().length > 0) secrets.push(keyContent);
      } catch {
        // Content was already read for its digest; ignore for redaction if unreadable as text.
      }
    }

    const envMap = {
      PROVIDER: provider,
      MODEL: model,
      PROVIDER_API_KEY: env.providerApiKey,
      API_TOKEN: env.memberApiToken,
      PLAYWRIGHT: playwright ? '1' : '0',
      INSTRUCTION_FILE: '/var/ok.md',
      PROJECT_FILE: '/var/project.md',
      TASKS_GUIDE_FILE: '/var/how_to_work_with_tasks.md',
      PROJECT_SEED_FILE: '/seed/PROJECT.md',
      TASKS_GUIDE_SEED_FILE: '/seed/how_to_work_with_tasks.md',
      GIT_ACCESS: gitAccess ? '1' : '0',
    };
    if (gitRepo !== undefined) envMap.GIT_REPO = gitRepo;
    if (gitSshKey !== undefined) envMap.GIT_SSH_KEY = gitSshKey;
    if (gitKeyFileAbs !== undefined) envMap.GIT_SSH_KEY_FILE = '/var/git-ssh-key';

    const name = `factory-${route}`;
    const workspaceDir = path.join(repoRoot, 'members', route, 'workspace');
    const dataDir = path.join(repoRoot, 'members', route, 'data');

    const mounts = [
      { type: 'bind', source: workspaceDir, target: '/workspace', mode: 'rw' },
      { type: 'bind', source: dataDir, target: '/data', mode: 'rw' },
      {
        type: 'bind',
        source: instructionAbs,
        target: '/var/ok.md',
        mode: 'ro',
        contentSha256: instruction.digest,
      },
      {
        type: 'bind',
        source: project.projectPath,
        target: '/seed/PROJECT.md',
        mode: 'ro',
        contentSha256: project.digest,
      },
      {
        type: 'bind',
        source: tasksGuide.guidePath,
        target: '/seed/how_to_work_with_tasks.md',
        mode: 'ro',
        contentSha256: tasksGuide.digest,
      },
    ];
    if (gitKeyFileAbs !== undefined) {
      mounts.push({
        type: 'bind',
        source: gitKeyFileAbs,
        target: '/var/git-ssh-key',
        mode: 'ro',
        contentSha256: gitKeyFileDigest,
      });
    }

    members.push({
      route,
      name,
      model,
      instructionFile,
      instructionAbs,
      instructionSha256: instruction.digest,
      projectPath: project.projectPath,
      projectSha256: project.digest,
      tasksGuidePath: tasksGuide.guidePath,
      tasksGuideSha256: tasksGuide.digest,
      playwright,
      gitAccess,
      gitRepo,
      gitSshKey,
      gitKeyFileRaw,
      gitKeyFileAbs,
      gitKeyFileSha256: gitKeyFileDigest,
      env: envMap,
      workspaceDir,
      dataDir,
      mounts,
    });
  }

  members.sort((a, b) => (a.route < b.route ? -1 : a.route > b.route ? 1 : 0));
  setSecrets(secrets);

  return {
    repoRoot,
    provider,
    providerApiKey: env.providerApiKey,
    memberApiToken: env.memberApiToken,
    uiUser: env.uiUser,
    uiPass: env.uiPass,
    projectPath: project.projectPath,
    projectContent: project.content,
    projectSha256: project.digest,
    members,
    secrets,
  };
}

// Keep the master key outside every member mount. Each member receives only
// the digest of its route-specific UI credential.
export function configureReview(inputs) {
  const file = path.join(inputs.repoRoot, 'members', '.lesson-review-key');
  if (!fs.existsSync(file)) writeFileAtomic(file, crypto.randomBytes(32).toString('hex'), 0o600);
  const reviewKey = fs.readFileSync(file, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(reviewKey)) throw new ConfigError('Invalid lesson review key');
  inputs.secrets.push(reviewKey);
  setSecrets(inputs.secrets);
  for (const member of inputs.members) {
    const credential = crypto.createHmac('sha256', reviewKey).update(member.route).digest('hex');
    member.env.LESSON_REVIEW_HASH = crypto.createHash('sha256').update(credential).digest('hex');
  }
  return reviewKey;
}

export function computeMemberSpecHash(member, imageId) {
  const payload = {
    kind: 'member',
    name: member.name,
    route: member.route,
    imageId,
    projectSha256: member.projectSha256,
    env: member.env,
    mounts: member.mounts,
  };
  return sha256(stableStringify(payload));
}

export function computeNginxSpecHash({ image, configContent, configPath, portBind, network }) {
  const payload = {
    kind: 'nginx',
    image,
    configSha256: sha256(configContent),
    configPath,
    portBind,
    network,
  };
  return sha256(stableStringify(payload));
}

export function computeUiSpecHash({
  imageId,
  snapshotHash,
  network,
  containerName,
  gatewayUrl,
  dataDir,
  mountSource,
  mountTarget,
  mountMode,
  port,
  token,
  reviewKey,
  uiUser,
  uiPass,
}) {
  const payload = {
    kind: 'ui',
    imageId,
    snapshotHash,
    network,
    containerName,
    gatewayUrl,
    dataDir,
    mountSource,
    mountTarget,
    mountMode,
    port,
    reviewKeySha256: sha256(reviewKey ?? ''),
    tokenSha256: sha256(typeof token === 'string' ? token : ''),
    uiUser: typeof uiUser === 'string' ? uiUser : '',
    uiPassSha256: sha256(typeof uiPass === 'string' ? uiPass : ''),
  };
  return sha256(stableStringify(payload));
}
