import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

import { writeFileAtomic } from './atomic.mjs';
import { renderEffectiveAgentsMd } from './role.mjs';
import { ConfigError } from './errors.mjs';
import { setSecrets } from './redact.mjs';

const ROUTE_RE = /^[a-z0-9][a-z0-9-]*$/;
const RESERVED_ROUTES = new Set(['nginx', 'ui']);
const TOP_LEVEL_KEYS = new Set(['provider', 'members']);
const MEMBER_KEYS = new Set([
  'model',
  'instruction_file',
  'image',
  'dockerfile',
  'docker_access',
  'resources',
  'docker_resources',
  'playwright',
  'git_access',
  'git_repo',
  'git_ssh_key',
  'git_ssh_key_file',
]);

export const MEMBER_DOCKER_ACCESS_MODES = Object.freeze(['disabled', 'isolated']);
export const DEFAULT_MEMBER_DOCKER_ACCESS = 'disabled';
export const MEMBER_DOCKER_SOCKET_DIR = '/run/factory-docker';
export const MEMBER_DOCKER_SOCKET_PATH = '/run/factory-docker/docker.sock';
export const MEMBER_DOCKER_HOST = `unix://${MEMBER_DOCKER_SOCKET_PATH}`;

const RESOURCE_LIMIT_KEYS = new Set(['cpus', 'memory']);
const MEMORY_LIMIT_RE = /^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)[bkmgt]?$/i;

function parseCpuLimit(value, label) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) {
      throw new ConfigError(`global_config.yaml: ${label} must be a positive number`);
    }
    return String(value);
  }
  if (typeof value === 'string' && /^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$/.test(value.trim())) {
    const trimmed = value.trim();
    if (Number(trimmed) > 0) return trimmed;
  }
  throw new ConfigError(`global_config.yaml: ${label} must be a positive number`);
}

function parseMemoryLimit(value, label) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0 || !Number.isInteger(value)) {
      throw new ConfigError(
        `global_config.yaml: ${label} must be a positive size such as "4g" or "512m"`,
      );
    }
    return String(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (MEMORY_LIMIT_RE.test(trimmed) && Number.parseFloat(trimmed) > 0) {
      return trimmed;
    }
  }
  throw new ConfigError(
    `global_config.yaml: ${label} must be a positive size such as "4g" or "512m"`,
  );
}

export function resolveResourceLimits(value, label) {
  if (value === undefined) return undefined;
  const where = label || 'resources';
  if (!isPlainObject(value)) {
    throw new ConfigError(
      `global_config.yaml: ${where} must be a mapping with optional positive cpus and memory`,
    );
  }
  for (const key of Object.keys(value)) {
    if (!RESOURCE_LIMIT_KEYS.has(key)) {
      throw new ConfigError(
        `global_config.yaml: ${where} has unknown key "${key}" (supported: cpus, memory)`,
      );
    }
  }
  const limits = {};
  if (Object.prototype.hasOwnProperty.call(value, 'cpus')) {
    limits.cpus = parseCpuLimit(value.cpus, `${where}.cpus`);
  }
  if (Object.prototype.hasOwnProperty.call(value, 'memory')) {
    limits.memory = parseMemoryLimit(value.memory, `${where}.memory`);
  }
  return Object.keys(limits).length > 0 ? limits : undefined;
}

export function dockerCompanionNameForRoute(route) {
  return `factory-docker_${route}`;
}

export function dockerRouteNetworkForRoute(route) {
  return `factory-docker-net_${route}`;
}

export function resolveMemberDockerAccess(value, label) {
  if (value === undefined) return DEFAULT_MEMBER_DOCKER_ACCESS;
  const where = label || 'docker_access';
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ConfigError(
      `global_config.yaml: ${where} must be one of: ${MEMBER_DOCKER_ACCESS_MODES.join(', ')}`,
    );
  }
  const mode = value.trim();
  if (!MEMBER_DOCKER_ACCESS_MODES.includes(mode)) {
    throw new ConfigError(
      `global_config.yaml: ${where} must be one of: ${MEMBER_DOCKER_ACCESS_MODES.join(', ')} (got "${value}")`,
    );
  }
  return mode;
}

export const CUSTOM_MEMBER_IMAGE_PROFILE = 'custom';
export const MEMBER_IMAGE_PROFILES = Object.freeze({
  default: Object.freeze({
    name: 'default',
    runtimeBase: 'node:24-bookworm-slim',
    runtimeImage: 'node:24-bookworm-slim',
    tag: 'team-member:local',
    localTag: 'team-member:local',
    buildArgs: Object.freeze({ RUNTIME_IMAGE: 'node:24-bookworm-slim' }),
  }),
  'debian-full': Object.freeze({
    name: 'debian-full',
    runtimeBase: 'node:24-bookworm',
    runtimeImage: 'node:24-bookworm',
    tag: 'team-member:debian-full',
    localTag: 'team-member:debian-full',
    buildArgs: Object.freeze({ RUNTIME_IMAGE: 'node:24-bookworm' }),
  }),
  custom: Object.freeze({
    name: CUSTOM_MEMBER_IMAGE_PROFILE,
    runtimeBase: null,
    runtimeImage: null,
    tag: null,
    localTag: null,
    buildArgs: Object.freeze({}),
    custom: true,
  }),
});
export const DEFAULT_MEMBER_IMAGE_PROFILE = 'default';
const MEMBER_IMAGE_NAMES = Object.freeze(Object.keys(MEMBER_IMAGE_PROFILES));
const BUILTIN_MEMBER_IMAGE_NAMES = Object.freeze(
  MEMBER_IMAGE_NAMES.filter((name) => name !== CUSTOM_MEMBER_IMAGE_PROFILE),
);

export function isSupportedMemberImageName(name) {
  return (
    typeof name === 'string' &&
    Object.prototype.hasOwnProperty.call(MEMBER_IMAGE_PROFILES, name)
  );
}

export function resolveMemberImageProfile(value, label) {
  if (value === undefined) return MEMBER_IMAGE_PROFILES[DEFAULT_MEMBER_IMAGE_PROFILE];
  const where = label || 'image';
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ConfigError(
      `global_config.yaml: ${where} must be one of: ${MEMBER_IMAGE_NAMES.join(', ')}`,
    );
  }
  const name = value.trim();
  if (!isSupportedMemberImageName(name)) {
    throw new ConfigError(
      `global_config.yaml: ${where} must be one of: ${MEMBER_IMAGE_NAMES.join(', ')} (got "${value}")`,
    );
  }
  return MEMBER_IMAGE_PROFILES[name];
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function isPathInside(parent, child) {
  const relative = path.relative(parent, child);
  return (
    relative.length > 0 &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function realpathOrConfigError(target, label, action) {
  try {
    return fs.realpathSync(target);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new ConfigError(`${label} ${action} does not exist: ${target}`);
    }
    throw new ConfigError(`${label} ${action} cannot be resolved: ${target} (${err.code || err.message})`);
  }
}

function assertContextNoEscapingSymlinks(dir, realContext, label) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    throw new ConfigError(
      `${label} build context cannot be read: ${dir} (${err.code || err.message})`,
    );
  }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    let stat;
    try {
      stat = fs.lstatSync(fullPath);
    } catch (err) {
      throw new ConfigError(
        `${label} build context entry cannot be inspected: ${fullPath} (${err.code || err.message})`,
      );
    }
    if (stat.isSymbolicLink()) {
      let target;
      try {
        target = fs.realpathSync(fullPath);
      } catch {
        throw new ConfigError(
          `${label} build context contains a broken symbolic link: ${fullPath}`,
        );
      }
      if (!isPathInside(realContext, target)) {
        throw new ConfigError(
          `${label} build context contains a symbolic link that escapes the context: ${fullPath}`,
        );
      }
    } else if (stat.isDirectory()) {
      assertContextNoEscapingSymlinks(fullPath, realContext, label);
    } else if (!stat.isFile()) {
      throw new ConfigError(
        `${label} build context contains a nonregular file: ${fullPath}`,
      );
    }
  }
}

export function extractDockerfileParentProfiles(content) {
  const args = new Map();
  const logicalLines = [];
  let current = '';
  for (const rawLine of String(content ?? '').split(/\r?\n/)) {
    if (current.length === 0) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
    }
    const withoutNewline = rawLine.replace(/\r$/, '');
    if (withoutNewline.trimEnd().endsWith('\\')) {
      current += `${withoutNewline.trimEnd().slice(0, -1)} `;
      continue;
    }
    current += withoutNewline;
    logicalLines.push(current);
    current = '';
  }
  if (current.length > 0) logicalLines.push(current);

  const profiles = new Set();
  for (const line of logicalLines) {
    const tokens = line.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const instruction = tokens[0].toUpperCase();
    if (instruction === 'ARG') {
      for (const token of tokens.slice(1)) {
        const equals = token.indexOf('=');
        if (equals > 0) {
          args.set(
            token.slice(0, equals),
            token.slice(equals + 1).replace(/^['"]|['"]$/g, ''),
          );
        } else if (!args.has(token)) {
          args.set(token, '');
        }
      }
      continue;
    }
    if (instruction !== 'FROM') continue;
    let imageToken = tokens.slice(1).find((token) => !token.startsWith('--'));
    if (!imageToken) continue;
    imageToken = imageToken.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
      (match, braced, bare) => {
        const key = braced || bare;
        return args.has(key) ? args.get(key) : match;
      },
    );
    const lower = imageToken.toLowerCase();
    for (const name of BUILTIN_MEMBER_IMAGE_NAMES) {
      const tag = MEMBER_IMAGE_PROFILES[name].tag.toLowerCase();
      if (lower === tag || lower.startsWith(`${tag}@`)) profiles.add(name);
    }
  }
  return [...profiles].sort();
}

export function customMemberImageTag(contextRelative, contentSha256) {
  const digest = sha256(`${contextRelative}\0${contentSha256}`);
  return `team-member:custom-${digest}`;
}

export function resolveCustomMemberDockerfile(repoRoot, rawPath, label = 'dockerfile') {
  const where = label || 'dockerfile';
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new ConfigError(
      `global_config.yaml: ${where} must be a non-empty string when image: custom`,
    );
  }
  const raw = rawPath.trim();
  if (raw.includes('\0')) {
    throw new ConfigError(`global_config.yaml: ${where} contains a NUL byte`);
  }
  if (path.isAbsolute(raw) || raw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(raw)) {
    throw new ConfigError(
      `global_config.yaml: ${where} must be relative to the factory home: ${rawPath}`,
    );
  }
  const segments = raw.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment === '..')) {
    throw new ConfigError(
      `global_config.yaml: ${where} must not contain "..": ${rawPath}`,
    );
  }
  const cleaned = segments.filter((segment) => segment !== '.');
  if (cleaned.length < 3 || cleaned[0] !== 'images') {
    throw new ConfigError(
      `global_config.yaml: ${where} must be a file in a dedicated subdirectory under images/: ${rawPath}`,
    );
  }
  const contextName = cleaned[1];
  if (!contextName || contextName === '.' || contextName === '..') {
    throw new ConfigError(
      `global_config.yaml: ${where} must be a file in a dedicated subdirectory under images/: ${rawPath}`,
    );
  }

  const relDockerfile = cleaned.join('/');
  const relContext = ['images', contextName].join('/');
  const absPath = path.resolve(repoRoot, ...cleaned);
  const imagesRoot = path.join(repoRoot, 'images');
  const contextDir = path.join(imagesRoot, contextName);
  if (!isPathInside(contextDir, absPath)) {
    throw new ConfigError(
      `global_config.yaml: ${where} escapes its build context: ${rawPath}`,
    );
  }

  let imagesStat;
  try {
    imagesStat = fs.statSync(imagesRoot);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new ConfigError(`global_config.yaml: ${where} does not exist: ${absPath}`);
    }
    throw new ConfigError(
      `global_config.yaml: ${where} cannot access images directory: ${imagesRoot} (${err.code || err.message})`,
    );
  }
  if (!imagesStat.isDirectory()) {
    throw new ConfigError(`global_config.yaml: ${where} images path is not a directory: ${imagesRoot}`);
  }

  let contextStat;
  try {
    contextStat = fs.statSync(contextDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new ConfigError(`global_config.yaml: ${where} does not exist: ${absPath}`);
    }
    throw new ConfigError(
      `global_config.yaml: ${where} build context cannot be accessed: ${contextDir} (${err.code || err.message})`,
    );
  }
  if (!contextStat.isDirectory()) {
    throw new ConfigError(
      `global_config.yaml: ${where} build context is not a directory: ${contextDir}`,
    );
  }

  const realRepoRoot = realpathOrConfigError(repoRoot, `global_config.yaml: ${where}`, 'factory home');
  const realImagesRoot = realpathOrConfigError(imagesRoot, `global_config.yaml: ${where}`, 'images directory');
  if (realImagesRoot !== path.join(realRepoRoot, 'images')) {
    throw new ConfigError(
      `global_config.yaml: ${where} images directory escapes the factory home: ${imagesRoot}`,
    );
  }
  const realContext = realpathOrConfigError(contextDir, `global_config.yaml: ${where}`, 'build context');
  if (!isPathInside(realImagesRoot, realContext)) {
    throw new ConfigError(
      `global_config.yaml: ${where} build context escapes images/: ${contextDir}`,
    );
  }

  let dockerfileLstat;
  try {
    dockerfileLstat = fs.lstatSync(absPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new ConfigError(`global_config.yaml: ${where} does not exist: ${absPath}`);
    }
    throw new ConfigError(
      `global_config.yaml: ${where} cannot be inspected: ${absPath} (${err.code || err.message})`,
    );
  }
  if (dockerfileLstat.isDirectory()) {
    throw new ConfigError(`global_config.yaml: ${where} must be a regular file: ${absPath}`);
  }
  const realDockerfile = realpathOrConfigError(absPath, `global_config.yaml: ${where}`, 'dockerfile');
  if (!isPathInside(realContext, realDockerfile)) {
    throw new ConfigError(
      `global_config.yaml: ${where} escapes its build context after resolving symbolic links: ${rawPath}`,
    );
  }
  let dockerfileStat;
  try {
    dockerfileStat = fs.statSync(absPath);
  } catch (err) {
    throw new ConfigError(
      `global_config.yaml: ${where} cannot be inspected: ${absPath} (${err.code || err.message})`,
    );
  }
  if (!dockerfileStat.isFile()) {
    throw new ConfigError(`global_config.yaml: ${where} must be a regular file: ${absPath}`);
  }

  assertContextNoEscapingSymlinks(contextDir, realContext, `global_config.yaml: ${where}`);

  let content;
  try {
    content = fs.readFileSync(absPath, 'utf8');
  } catch (err) {
    throw new ConfigError(
      `global_config.yaml: ${where} cannot be read: ${absPath} (${err.code || err.message})`,
    );
  }
  const contentSha256 = sha256(content);
  return {
    dockerfile: relDockerfile,
    dockerfileAbs: absPath,
    contextDir,
    contextRelative: relContext,
    contentSha256,
    tag: customMemberImageTag(relContext, contentSha256),
    parentProfiles: extractDockerfileParentProfiles(content),
  };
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
  if (rawPath.includes('\0')) {
    throw new ConfigError(`${label} contains a NUL byte`);
  }
  const absPath = path.resolve(repoRoot, rawPath);
  let realRoot;
  let realAbs;
  try {
    realRoot = fs.realpathSync(repoRoot);
    realAbs = fs.realpathSync(absPath);
  } catch (err) {
    throw new ConfigError(`${label} cannot be resolved: ${absPath} (${err.code || err.message})`);
  }
  if (realAbs !== path.join(realRoot, path.relative(repoRoot, absPath)) && !isPathInside(realRoot, realAbs)) {
    throw new ConfigError(`${label} escapes the factory home: ${rawPath}`);
  }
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
        `global_config.yaml: route name "${route}" is reserved (collides with factory-${route})`,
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
    const imageProfile = resolveMemberImageProfile(spec.image, `${prefix}.image`);
    const hasDockerfile = spec.dockerfile !== undefined;
    if (imageProfile.name === CUSTOM_MEMBER_IMAGE_PROFILE) {
      if (!hasDockerfile) {
        throw new ConfigError(
          `global_config.yaml: ${prefix}.dockerfile is required when ${prefix}.image is custom`,
        );
      }
    } else if (hasDockerfile) {
      throw new ConfigError(
        `global_config.yaml: ${prefix}.dockerfile is only allowed when ${prefix}.image is custom`,
      );
    }
    const customImage =
      imageProfile.name === CUSTOM_MEMBER_IMAGE_PROFILE
        ? resolveCustomMemberDockerfile(repoRoot, spec.dockerfile, `${prefix}.dockerfile`)
        : null;
    const dockerAccess = resolveMemberDockerAccess(
      spec.docker_access,
      `${prefix}.docker_access`,
    );
    const resources = resolveResourceLimits(spec.resources, `${prefix}.resources`);
    const dockerResources = resolveResourceLimits(
      spec.docker_resources,
      `${prefix}.docker_resources`,
    );
    if (dockerAccess !== 'isolated' && spec.docker_resources !== undefined) {
      throw new ConfigError(
        `global_config.yaml: ${prefix}.docker_resources is only allowed when ${prefix}.docker_access is isolated`,
      );
    }
    const instructionAbs = resolveRelativeFile(
      repoRoot,
      instructionFile,
      `${prefix}.instruction_file`,
    );
    const instruction = fileDigest(instructionAbs, `${prefix}.instruction_file`);
    if (instruction.size > 256 * 1024) {
      throw new ConfigError(
        `global_config.yaml: ${prefix}.instruction_file exceeds the 256 KiB role size limit`,
      );
    }
    let instructionText;
    try {
      instructionText = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(instructionAbs));
    } catch {
      throw new ConfigError(
        `global_config.yaml: ${prefix}.instruction_file must be valid UTF-8 text`,
      );
    }
    if (instructionText.includes('\u0000')) {
      throw new ConfigError(`global_config.yaml: ${prefix}.instruction_file must not contain NUL bytes`);
    }
    if (instructionText.trim().length === 0) {
      throw new ConfigError(`global_config.yaml: ${prefix}.instruction_file must not be empty`);
    }
    const renderedRole = renderEffectiveAgentsMd(instructionText, [], false);
    if (!renderedRole.ok) {
      throw new ConfigError(
        `global_config.yaml: ${prefix}.instruction_file is invalid: ${renderedRole.error}`,
      );
    }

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
      MEMBER_ROUTE: route,
      PROVIDER_API_KEY: env.providerApiKey,
      API_TOKEN: env.memberApiToken,
      PLAYWRIGHT: playwright ? '1' : '0',
      DOCKER_ACCESS: dockerAccess,
      INSTRUCTION_FILE: '/var/ok.md',
      PROJECT_FILE: '/var/project.md',
      TASKS_GUIDE_FILE: '/var/how_to_work_with_tasks.md',
      PROJECT_SEED_FILE: '/seed/PROJECT.md',
      TASKS_GUIDE_SEED_FILE: '/seed/how_to_work_with_tasks.md',
      GIT_ACCESS: gitAccess ? '1' : '0',
    };
    if (dockerAccess === 'isolated') envMap.DOCKER_HOST = MEMBER_DOCKER_HOST;
    if (gitRepo !== undefined) envMap.GIT_REPO = gitRepo;
    if (gitSshKey !== undefined) envMap.GIT_SSH_KEY = gitSshKey;
    if (gitKeyFileAbs !== undefined) envMap.GIT_SSH_KEY_FILE = '/var/git-ssh-key';

    const name = `factory-${route}`;
    const workspaceDir = path.join(repoRoot, 'members', route, 'workspace');
    const dataDir = path.join(repoRoot, 'members', route, 'data');
    const dockerEngineDir = path.join(repoRoot, 'members', route, 'docker-engine');
    const dockerSocketDir = path.join(repoRoot, 'members', route, 'docker-socket');
    const dockerEnabled = dockerAccess === 'isolated';
    const dockerCompanionName = dockerEnabled ? dockerCompanionNameForRoute(route) : null;
    const dockerNetwork = dockerEnabled ? dockerRouteNetworkForRoute(route) : null;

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
    if (dockerEnabled) {
      mounts.push({
        type: 'bind',
        source: dockerSocketDir,
        target: MEMBER_DOCKER_SOCKET_DIR,
        mode: 'rw',
      });
    }

    members.push({
      route,
      name,
      model,
      memberRoute: route,
      resources,
      dockerResources,
      image: imageProfile.name,
      imageProfile: imageProfile.name,
      imageTag: customImage ? customImage.tag : imageProfile.tag,
      imageRuntimeBase: customImage ? null : imageProfile.runtimeImage,
      imageKey: customImage ? `custom:${customImage.tag}` : imageProfile.name,
      ...(customImage
        ? {
            dockerfile: customImage.dockerfile,
            dockerfileAbs: customImage.dockerfileAbs,
            contextDir: customImage.contextDir,
            dockerfileSha256: customImage.contentSha256,
            customParentProfiles: customImage.parentProfiles,
          }
        : {}),
      instructionFile,
      instructionAbs,
      instructionSha256: instruction.digest,
      projectPath: project.projectPath,
      projectSha256: project.digest,
      tasksGuidePath: tasksGuide.guidePath,
      tasksGuideSha256: tasksGuide.digest,
      playwright,
      dockerAccess,
      dockerEnabled,
      dockerHost: dockerEnabled ? MEMBER_DOCKER_HOST : null,
      dockerCompanionName,
      dockerNetwork,
      dockerEngineDir,
      dockerSocketDir,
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
export function readReviewKey(repoRoot) {
  const file = path.join(repoRoot, 'members', '.lesson-review-key');
  if (!fs.existsSync(file)) return null;
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new ConfigError('Unable to inspect lesson review key');
  }
  if (!stat.isFile()) throw new ConfigError('Invalid lesson review key');
  const reviewKey = fs.readFileSync(file, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(reviewKey)) throw new ConfigError('Invalid lesson review key');
  return reviewKey;
}

export function applyReviewCredentials(inputs, reviewKey) {
  if (typeof reviewKey !== 'string' || !/^[a-f0-9]{64}$/.test(reviewKey)) {
    throw new ConfigError('Invalid lesson review key');
  }
  if (!inputs.secrets.includes(reviewKey)) inputs.secrets.push(reviewKey);
  setSecrets(inputs.secrets);
  for (const member of inputs.members) {
    const credential = crypto.createHmac('sha256', reviewKey).update(member.route).digest('hex');
    member.env.LESSON_REVIEW_HASH = crypto.createHash('sha256').update(credential).digest('hex');
  }
  inputs.reviewKey = reviewKey;
  inputs.reviewKeySha256 = sha256(reviewKey);
  return reviewKey;
}

export function deriveReviewCredentials(inputs) {
  const reviewKey = readReviewKey(inputs.repoRoot);
  if (reviewKey === null) return null;
  applyReviewCredentials(inputs, reviewKey);
  return reviewKey;
}

export function configureReview(inputs) {
  const file = path.join(inputs.repoRoot, 'members', '.lesson-review-key');
  if (!fs.existsSync(file)) writeFileAtomic(file, crypto.randomBytes(32).toString('hex'), 0o600);
  const reviewKey = readReviewKey(inputs.repoRoot);
  return applyReviewCredentials(inputs, reviewKey);
}

const TRAINING_KEY_RE = /^[a-f0-9]{64}$/;

function requireExistingFactoryHome(repoRoot) {
  let stat;
  try {
    stat = fs.lstatSync(repoRoot);
  } catch (error) {
    throw new ConfigError(`Unable to inspect factory home: ${error?.code || error?.message || 'unavailable'}`);
  }
  if (!stat.isDirectory()) {
    throw new ConfigError('Invalid factory home: must be a directory');
  }
}

function assertSafeMembersDirectoryMode(membersDir, stat) {
  const mode = stat.mode & 0o777;
  const ownerReady = (mode & 0o700) === 0o700;
  const groupOtherWritable = (mode & 0o022) !== 0;
  if (!ownerReady || groupOtherWritable) {
    const rendered = mode.toString(8).padStart(4, '0');
    throw new ConfigError(
      `Unsafe members directory permissions at ${membersDir} (mode ${rendered}): ` +
      `owner needs rwx and group/other must not be writable; ` +
      `run chmod 0750 ${membersDir} (or chmod 0700 ${membersDir}) and retry`,
    );
  }
  return mode;
}

function inspectProtectedMembersDirectory(repoRoot) {
  requireExistingFactoryHome(repoRoot);
  const membersDir = path.join(repoRoot, 'members');
  let stat;
  try {
    stat = fs.lstatSync(membersDir);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { membersDir, exists: false };
    throw new ConfigError(`Unable to inspect members directory: ${error?.code || error?.message || 'unavailable'}`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new ConfigError('Invalid members directory: must be a real directory');
  }
  const mode = assertSafeMembersDirectoryMode(membersDir, stat);
  return { membersDir, exists: true, mode };
}

function ensureProtectedMembersDirectory(repoRoot, label) {
  const state = inspectProtectedMembersDirectory(repoRoot);
  if (state.exists) {
    // Operator-managed modes such as 0755/0750 stay untouched; only a newly
    // created directory is made private.
    return state.membersDir;
  }
  let created = false;
  try {
    fs.mkdirSync(state.membersDir, { mode: 0o700 });
    created = true;
    fs.chmodSync(state.membersDir, 0o700);
    const stat = fs.lstatSync(state.membersDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new ConfigError('Invalid members directory: must be a real directory');
    }
    if ((stat.mode & 0o777) !== 0o700) {
      throw new ConfigError(`Unable to protect members directory while creating ${label}`);
    }
  } catch (error) {
    if (created) {
      try {
        fs.rmSync(state.membersDir, { recursive: false, force: false });
      } catch {
        // Preserve the original creation/permission failure.
      }
    }
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(`Unable to protect members directory: ${error?.code || error?.message || 'unavailable'}`);
  }
  return state.membersDir;
}

function readProtectedKeyFile(repoRoot, fileName, label) {
  const membersDir = path.join(repoRoot, 'members');
  let dirStat;
  try {
    dirStat = fs.lstatSync(membersDir);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw new ConfigError(`Unable to inspect members directory: ${error?.code || error?.message || 'unavailable'}`);
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new ConfigError('Invalid members directory: must be a real directory');
  }
  assertSafeMembersDirectoryMode(membersDir, dirStat);
  const file = path.join(membersDir, fileName);
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw new ConfigError(`Unable to inspect ${label}: ${error?.code || error?.message || 'unavailable'}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new ConfigError(`Invalid ${label}: must be a regular file`);
  }
  if (stat.size > 256) throw new ConfigError(`Invalid ${label}: file is too large`);
  let key;
  let fd;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(file, flags);
    const opened = fs.fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.dev !== stat.dev ||
      opened.ino !== stat.ino ||
      opened.size > 256
    ) {
      throw new ConfigError(`Invalid ${label}: must be a regular file`);
    }
    const buffer = Buffer.alloc(257);
    let total = 0;
    while (total < buffer.length) {
      const count = fs.readSync(fd, buffer, total, buffer.length - total, null);
      if (count === 0) break;
      total += count;
    }
    if (total > 256) throw new ConfigError(`Invalid ${label}: file is too large`);
    key = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, total)).trim();
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(`Unable to read ${label}: ${error?.code || error?.message || 'unavailable'}`);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best effort close after the validation/read error has been surfaced.
      }
    }
  }
  if (!TRAINING_KEY_RE.test(key)) throw new ConfigError(`Invalid ${label}`);
  return key;
}

function restrictProtectedKeyFile(file, label) {
  let before;
  try {
    before = fs.lstatSync(file);
  } catch (error) {
    throw new ConfigError(`Unable to inspect ${label}: ${error?.code || error?.message || 'unavailable'}`);
  }
  if (before.isSymbolicLink() || !before.isFile()) {
    throw new ConfigError(`Invalid ${label}: must be a regular file`);
  }
  try {
    fs.chmodSync(file, 0o600);
    const after = fs.lstatSync(file);
    if (
      after.isSymbolicLink() ||
      !after.isFile() ||
      after.dev !== before.dev ||
      after.ino !== before.ino
    ) {
      throw new ConfigError(`Invalid ${label}: must be a regular file`);
    }
    if ((after.mode & 0o777) !== 0o600) {
      throw new ConfigError(`Unable to protect ${label}: mode verification failed`);
    }
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(`Unable to protect ${label}: ${error?.code || error?.message || 'unavailable'}`);
  }
}

function createProtectedKeyFile(file, label) {
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  let fd;
  let created = false;
  try {
    fd = fs.openSync(file, flags, 0o600);
    created = true;
    fs.writeFileSync(fd, crypto.randomBytes(32).toString('hex'), 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    restrictProtectedKeyFile(file, label);
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best effort close after creation error.
      }
    }
    if (created) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // Preserve the original creation/permission failure.
      }
    }
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(`Unable to create ${label}: ${error?.code || error?.message || 'unavailable'}`);
  }
}

// Training credentials are generated once in host-only protected state and
// never mounted into members. Members receive only verification digests; the
// UI receives a separate route-scoped derivation key. The manager secret is
// provisioned to managers separately from the bundle.
export function readTrainingManagerKey(repoRoot) {
  return readProtectedKeyFile(repoRoot, '.training-manager-key', 'training manager key');
}

export function readTrainingUiKey(repoRoot) {
  return readProtectedKeyFile(repoRoot, '.training-ui-key', 'training UI key');
}

export function applyTrainingCredentials(inputs, { managerKey, uiKey } = {}) {
  if (typeof managerKey !== 'string' || !TRAINING_KEY_RE.test(managerKey)) {
    throw new ConfigError('Invalid training manager key');
  }
  if (typeof uiKey !== 'string' || !TRAINING_KEY_RE.test(uiKey)) {
    throw new ConfigError('Invalid training UI key');
  }
  if (managerKey === uiKey) {
    throw new ConfigError('Training manager and UI keys must be distinct');
  }
  if (!Array.isArray(inputs.secrets)) inputs.secrets = [];
  for (const key of [managerKey, uiKey]) {
    if (!inputs.secrets.includes(key)) inputs.secrets.push(key);
  }
  setSecrets(inputs.secrets);
  for (const member of inputs.members) {
    if (!member.env || typeof member.env !== 'object') member.env = {};
    member.env.TRAINING_MANAGER_HASH = sha256(managerKey);
    const uiCredential = crypto.createHmac('sha256', uiKey).update(member.route).digest('hex');
    member.env.TRAINING_UI_HASH = sha256(uiCredential);
  }
  inputs.trainingManagerKey = managerKey;
  inputs.trainingUiKey = uiKey;
  inputs.trainingManagerKeySha256 = sha256(managerKey);
  inputs.trainingUiKeySha256 = sha256(uiKey);
  return { managerKey, uiKey };
}

export function deriveTrainingCredentials(inputs) {
  const managerKey = readTrainingManagerKey(inputs.repoRoot);
  const uiKey = readTrainingUiKey(inputs.repoRoot);
  if (managerKey === null || uiKey === null) return null;
  return applyTrainingCredentials(inputs, { managerKey, uiKey });
}

function ensureProtectedTrainingKey(repoRoot, fileName, label) {
  // Validate the factory home, members directory and any existing key file
  // before changing modes or creating files. A symlinked directory or key
  // must be rejected without touching its target.
  const dirState = inspectProtectedMembersDirectory(repoRoot);
  const existingKey = dirState.exists ? readProtectedKeyFile(repoRoot, fileName, label) : null;
  ensureProtectedMembersDirectory(repoRoot, label);
  const file = path.join(repoRoot, 'members', fileName);
  if (existingKey !== null) {
    restrictProtectedKeyFile(file, label);
    const refreshed = readProtectedKeyFile(repoRoot, fileName, label);
    if (refreshed === null) throw new ConfigError(`Unable to read ${label}`);
    return refreshed;
  }
  createProtectedKeyFile(file, label);
  const created = readProtectedKeyFile(repoRoot, fileName, label);
  if (created === null) throw new ConfigError(`Unable to create ${label}`);
  return created;
}

export function configureTrainingCredentials(inputs) {
  const managerKey = ensureProtectedTrainingKey(
    inputs.repoRoot,
    '.training-manager-key',
    'training manager key',
  );
  const uiKey = ensureProtectedTrainingKey(
    inputs.repoRoot,
    '.training-ui-key',
    'training UI key',
  );
  return applyTrainingCredentials(inputs, { managerKey, uiKey });
}

export function computeMemberSpecHash(member, imageId) {
  const requestedProfile =
    member.imageProfile ?? member.image ?? DEFAULT_MEMBER_IMAGE_PROFILE;
  const profile = isSupportedMemberImageName(requestedProfile)
    ? MEMBER_IMAGE_PROFILES[requestedProfile]
    : MEMBER_IMAGE_PROFILES[DEFAULT_MEMBER_IMAGE_PROFILE];
  const payload = {
    kind: 'member',
    name: member.name,
    route: member.route,
    imageId,
    imageProfile: profile.name,
    imageTag:
      member.imageTag ??
      profile.tag ??
      (profile.name === CUSTOM_MEMBER_IMAGE_PROFILE ? member.imageTag : null),
    projectSha256: member.projectSha256,
    dockerAccess: member.dockerAccess ?? DEFAULT_MEMBER_DOCKER_ACCESS,
    resources: member.resources ?? null,
    dockerNetwork: member.dockerNetwork ?? null,
    env: member.env,
    mounts: (member.mounts ?? []).map((mount) => {
      if (mount && mount.target === '/var/ok.md') {
        return {
          type: mount.type,
          source: mount.source,
          target: mount.target,
          mode: mount.mode,
        };
      }
      return mount;
    }),
  };
  return sha256(stableStringify(payload));
}

export function computeDockerCompanionSpecHash({ member, imageId, imageTag }) {
  const payload = {
    kind: 'docker-companion',
    name: member.dockerCompanionName,
    route: member.route,
    network: member.dockerNetwork,
    networkAlias: 'docker',
    imageId,
    imageTag,
    workspaceDir: member.workspaceDir,
    engineDir: member.dockerEngineDir,
    socketDir: member.dockerSocketDir,
    socketPath: MEMBER_DOCKER_SOCKET_PATH,
    daemonLabels: {
      'factory.managed': 'true',
      'factory.role': 'docker',
      'factory.route': member.route,
    },
    dockerResources: member.dockerResources ?? null,
    privileged: true,
    tcpListener: false,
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
  trainingUiKey,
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
    trainingUiKeySha256: sha256(trainingUiKey ?? ''),
    tokenSha256: sha256(typeof token === 'string' ? token : ''),
    uiUser: typeof uiUser === 'string' ? uiUser : '',
    uiPassSha256: sha256(typeof uiPass === 'string' ? uiPass : ''),
  };
  return sha256(stableStringify(payload));
}
