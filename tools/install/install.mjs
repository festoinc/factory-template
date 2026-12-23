import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { writeFileAtomic } from './atomic.mjs';
import {
  configureReview,
  computeMemberSpecHash,
  computeNginxSpecHash,
  computeUiSpecHash,
  loadAndValidateInputs,
} from './config.mjs';
import { DockerClient } from './docker.mjs';
import { DockerError, InstallError } from './errors.mjs';
import { generateMembersMapYaml, generateNginxConfig } from './generators.mjs';
import {
  checkGatewayHealth,
  checkUiHealth,
  waitForContainerDockerHealth,
  waitForDockerHealth,
} from './health.mjs';
import { redact } from './redact.mjs';
import {
  buildUiSnapshot,
  loadFlowDefinition,
  writeUiSnapshot,
} from './ui.mjs';

const NGINX_IMAGE = 'nginx:1.27-alpine';
const NGINX_CONTAINER = 'factory-nginx';
const NGINX_PORT_BIND = '127.0.0.1:9000:80';
const GATEWAY_URL = 'http://127.0.0.1:9000';
const NETWORK = 'factory-net';
const MEMBER_IMAGE = 'team-member:local';
const UI_IMAGE = 'factory-ui:local';
const UI_CONTAINER = 'factory-ui';
const UI_PORT = 3000;
const UI_DATA_DIR = '/ui-data';
const UI_GATEWAY_URL = 'http://factory-nginx';

function log(message) {
  console.log(`[install] ${message}`);
}

function logError(message) {
  console.error(`[install] ${message}`);
}

function timeoutFromEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

function ensureMemberDirs(member) {
  try {
    fs.mkdirSync(member.workspaceDir, { recursive: true });
    fs.mkdirSync(member.dataDir, { recursive: true });
  } catch (err) {
    throw new InstallError(
      `Failed to create member directories for ${member.route}: ${err.message}`,
    );
  }
}

function createMember(docker, member, specHash, imageId) {
  const args = [
    '--name',
    member.name,
    '--network',
    NETWORK,
    '--restart',
    'unless-stopped',
    '--label',
    'factory.managed=true',
    '--label',
    'factory.role=member',
    '--label',
    `factory.route=${member.route}`,
    '--label',
    `factory.spec-hash=${specHash}`,
    '--label',
    `factory.image=${imageId}`,
  ];

  for (const mount of member.mounts) {
    args.push('-v', `${mount.source}:${mount.target}:${mount.mode}`);
  }
  for (const key of Object.keys(member.env).sort()) {
    args.push('-e', key);
  }
  args.push(MEMBER_IMAGE);

  docker.runDetached(args, member.env);
  log(`Member ${member.route}: created ${member.name}`);
}

function reconcileMembers(docker, inputs, imageId) {
  const members = inputs.members;
  for (const member of members) ensureMemberDirs(member);

  const managed = docker.listManagedContainers();
  const existingByRoute = new Map();

  for (const member of members) {
    const existing = docker.inspectContainer(member.name);
    if (!existing) continue;
    const labels = (existing.Config && existing.Config.Labels) || {};
    if (
      labels['factory.managed'] !== 'true' ||
      labels['factory.role'] !== 'member' ||
      labels['factory.route'] !== member.route
    ) {
      throw new InstallError(
        `Container name conflict: ${member.name} already exists but is not a member container managed by this installer. Remove or rename it before running install.sh.`,
      );
    }
    existingByRoute.set(member.route, existing);
  }

  const desiredRoutes = new Set(members.map((member) => member.route));
  for (const container of managed) {
    const labels = (container.Config && container.Config.Labels) || {};
    if (labels['factory.role'] !== 'member') continue;
    const name = String(container.Name || '').replace(/^\//, '');
    const route = labels['factory.route'];
    if (!route || !desiredRoutes.has(route) || name !== `factory-${route}`) {
      log(
        `Removing stale member container ${name || container.Id}${route ? ` (route ${route})` : ''}`,
      );
      docker.removeContainer(container.Id || name);
    }
  }

  for (const member of members) {
    const specHash = computeMemberSpecHash(member, imageId);
    const existing = existingByRoute.get(member.route);

    if (!existing) {
      createMember(docker, member, specHash, imageId);
      continue;
    }

    const labels = (existing.Config && existing.Config.Labels) || {};
    const sameSpec =
      labels['factory.spec-hash'] === specHash && existing.Image === imageId;
    if (sameSpec) {
      if (existing.State && existing.State.Running === true) {
        log(`Member ${member.route}: unchanged (${member.name})`);
      } else {
        docker.startContainer(member.name);
        log(`Member ${member.route}: started existing container ${member.name}`);
      }
    } else {
      log(`Member ${member.route}: recreating ${member.name} (config, instruction, or image changed)`);
      docker.removeContainer(member.name);
      createMember(docker, member, specHash, imageId);
    }
  }
}

function runNginxContainer(docker, specHash, configPath) {
  const args = [
    '--name',
    NGINX_CONTAINER,
    '--network',
    NETWORK,
    '-p',
    NGINX_PORT_BIND,
    '--restart',
    'unless-stopped',
    '--label',
    'factory.managed=true',
    '--label',
    'factory.role=nginx',
    '--label',
    `factory.spec-hash=${specHash}`,
    '--label',
    `factory.image=${NGINX_IMAGE}`,
    '-v',
    `${configPath}:/etc/nginx/conf.d/default.conf:ro`,
    NGINX_IMAGE,
  ];
  docker.runDetached(args);
}

function reconcileNginx(docker, configPath, configContent) {
  const specHash = computeNginxSpecHash({
    image: NGINX_IMAGE,
    configContent,
    configPath,
    portBind: NGINX_PORT_BIND,
    network: NETWORK,
  });

  const existing = docker.inspectContainer(NGINX_CONTAINER);
  if (existing) {
    const labels = (existing.Config && existing.Config.Labels) || {};
    if (
      labels['factory.managed'] !== 'true' ||
      labels['factory.role'] !== 'nginx'
    ) {
      throw new InstallError(
        `Container name conflict: ${NGINX_CONTAINER} already exists but is not the nginx container managed by this installer. Remove or rename it before running install.sh.`,
      );
    }

    const sameSpec = labels['factory.spec-hash'] === specHash;
    if (!sameSpec) {
      log('Nginx config changed: recreating factory-nginx to load the new config');
      docker.removeContainer(NGINX_CONTAINER);
      runNginxContainer(docker, specHash, configPath);
      log(`Nginx: created ${NGINX_CONTAINER}`);
      return;
    }

    if (existing.State && existing.State.Running === true) {
      docker.exec(NGINX_CONTAINER, ['nginx', '-t']);
      docker.exec(NGINX_CONTAINER, ['nginx', '-s', 'reload']);
      log('Nginx: config validated and reloaded');
      return;
    }

    docker.startContainer(NGINX_CONTAINER);
    log(`Nginx: started existing container ${NGINX_CONTAINER}`);
    return;
  }

  runNginxContainer(docker, specHash, configPath);
  log(`Nginx: created ${NGINX_CONTAINER}`);
}

function createUiContainer(docker, { specHash, imageId, snapshotHash, snapshotDir, memberApiToken, reviewKey, uiUser, uiPass }) {
  const args = [
    '--name',
    UI_CONTAINER,
    '--network',
    NETWORK,
    '--restart',
    'unless-stopped',
    '--label',
    'factory.managed=true',
    '--label',
    'factory.role=ui',
    '--label',
    `factory.spec-hash=${specHash}`,
    '--label',
    `factory.image=${imageId}`,
    '--label',
    `factory.snapshot-hash=${snapshotHash}`,
    '-v',
    `${snapshotDir}:${UI_DATA_DIR}:ro`,
    '-e',
    'MEMBER_API_TOKEN',
    '-e',
    'LESSON_REVIEW_KEY',
    '-e',
    'UI_USER',
    '-e',
    'UI_PASS',
    '-e',
    `GATEWAY_URL=${UI_GATEWAY_URL}`,
    '-e',
    `UI_DATA_DIR=${UI_DATA_DIR}`,
    '-e',
    `PORT=${UI_PORT}`,
    UI_IMAGE,
  ];
  docker.runDetached(args, { MEMBER_API_TOKEN: memberApiToken, LESSON_REVIEW_KEY: reviewKey, UI_USER: uiUser, UI_PASS: uiPass });
  log(`UI: created ${UI_CONTAINER}`);
}

function reconcileUi(
  docker,
  { imageId, snapshotHash, snapshotDir, memberApiToken, reviewKey, uiUser, uiPass },
) {
  const specHash = computeUiSpecHash({
    imageId,
    snapshotHash,
    network: NETWORK,
    containerName: UI_CONTAINER,
    gatewayUrl: UI_GATEWAY_URL,
    dataDir: UI_DATA_DIR,
    mountSource: snapshotDir,
    mountTarget: UI_DATA_DIR,
    mountMode: 'ro',
    port: UI_PORT,
    token: memberApiToken,
    reviewKey,
    uiUser,
    uiPass,
  });

  const existing = docker.inspectContainer(UI_CONTAINER);
  if (existing) {
    const labels = (existing.Config && existing.Config.Labels) || {};
    if (
      labels['factory.managed'] !== 'true' ||
      labels['factory.role'] !== 'ui'
    ) {
      throw new InstallError(
        `Container name conflict: ${UI_CONTAINER} already exists but is not the UI container managed by this installer. Remove or rename it before running install.sh.`,
      );
    }

    const sameSpec =
      labels['factory.spec-hash'] === specHash &&
      existing.Image === imageId &&
      labels['factory.snapshot-hash'] === snapshotHash;
    if (sameSpec) {
      if (existing.State && existing.State.Running === true) {
        log(`UI: unchanged (${UI_CONTAINER})`);
      } else {
        docker.startContainer(UI_CONTAINER);
        log(`UI: started existing container ${UI_CONTAINER}`);
      }
    } else {
      log(`UI: recreating ${UI_CONTAINER} (snapshot, config, or image changed)`);
      docker.removeContainer(UI_CONTAINER);
      createUiContainer(docker, {
        specHash,
        imageId,
        snapshotHash,
        snapshotDir,
        memberApiToken,
        reviewKey,
        uiUser,
        uiPass,
      });
    }
  } else {
    createUiContainer(docker, {
      specHash,
      imageId,
      snapshotHash,
      snapshotDir,
      memberApiToken,
      reviewKey,
      uiUser,
      uiPass,
    });
  }
  return specHash;
}

function printDiagnostics(docker, inputs, nginxConfigPath, route, includeUi = false) {
  logError('--- diagnostics ---');
  const member = route
    ? inputs.members.find((entry) => entry.route === route)
    : null;
  if (member) {
    try {
      const info = docker.inspectContainer(member.name);
      if (!info) {
        logError(`member ${member.name}: container not found`);
      } else {
        const state = info.State || {};
        const health = state.Health || {};
        logError(
          `member ${member.name}: status=${state.Status || 'unknown'} running=${state.Running} health=${health.Status || 'none'}`,
        );
        if (health.Log && health.Log.length > 0) {
          const last = health.Log[health.Log.length - 1];
          if (last && last.Output) {
            logError(`member health check output: ${redact(last.Output.trim())}`);
          }
        }
      }
    } catch (err) {
      logError(`member ${member.name}: inspect failed: ${redact(err.message)}`);
    }
    try {
      const logs = docker.logsTail(member.name, 200);
      logError(`--- last logs: ${member.name} ---`);
      logError(logs === null ? '(no logs available)' : logs || '(empty)');
    } catch (err) {
      logError(`unable to read logs for ${member.name}: ${redact(err.message)}`);
    }
  }

  if (includeUi) {
    try {
      const info = docker.inspectContainer(UI_CONTAINER);
      if (!info) {
        logError(`ui ${UI_CONTAINER}: container not found`);
      } else {
        const state = info.State || {};
        const health = state.Health || {};
        logError(
          `ui ${UI_CONTAINER}: status=${state.Status || 'unknown'} running=${state.Running} health=${health.Status || 'none'}`,
        );
        if (health.Log && health.Log.length > 0) {
          const last = health.Log[health.Log.length - 1];
          if (last && last.Output) {
            logError(`ui health check output: ${redact(last.Output.trim())}`);
          }
        }
      }
      const uiLogs = docker.logsTail(UI_CONTAINER, 200);
      logError(`--- last logs: ${UI_CONTAINER} ---`);
      logError(uiLogs === null ? '(no logs available)' : uiLogs || '(empty)');
    } catch (err) {
      logError(`unable to read logs for ${UI_CONTAINER}: ${redact(err.message)}`);
    }
  }

  try {
    const nginxLogs = docker.logsTail(NGINX_CONTAINER, 200);
    logError(`--- last logs: ${NGINX_CONTAINER} ---`);
    logError(nginxLogs === null ? '(no logs available)' : nginxLogs || '(empty)');
  } catch (err) {
    logError(`unable to read logs for ${NGINX_CONTAINER}: ${redact(err.message)}`);
  }

  try {
    if (fs.existsSync(nginxConfigPath)) {
      logError(`--- generated ${nginxConfigPath} ---`);
      logError(fs.readFileSync(nginxConfigPath, 'utf8'));
    }
  } catch (err) {
    logError(`unable to read generated nginx config: ${redact(err.message)}`);
  }
}

function printSuccess(inputs, imageId, membersMapPath) {
  log('Install complete.');
  log(`Gateway base URL: ${GATEWAY_URL}`);
  log(`Image: ${MEMBER_IMAGE} (${imageId})`);
  log(`Members map: ${membersMapPath}`);
  log(`Nginx container: ${NGINX_CONTAINER} (${NGINX_IMAGE}, bound to ${NGINX_PORT_BIND})`);
  log(`UI: ${GATEWAY_URL}/ui/ (Flow, Members and Lessons pages with HTTP Basic auth UI_USER/UI_PASS from .env, container ${UI_CONTAINER}, image ${UI_IMAGE})`);
  log(`UI snapshot: ${path.join(inputs.repoRoot, 'ui-data')} (mounted read-only at ${UI_DATA_DIR}; rerun .factory/install.sh from the project root to refresh)`);
  log('Routes:');
  for (const member of inputs.members) {
    log(`  ${member.route} -> ${GATEWAY_URL}/v1/${member.route}/ -> ${member.name}`);
  }
  log('Authenticated calls require: Authorization: Bearer $MEMBER_API_TOKEN (token loaded from .env; value not printed).');
}

async function main() {
  const repoRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const membersMapPath = path.join(repoRoot, 'members-map.yaml');
  const nginxConfigPath = path.join(repoRoot, 'nginx', 'members.conf');
  const dockerHealthTimeoutMs = timeoutFromEnv(
    'FACTORY_INSTALL_DOCKER_HEALTH_TIMEOUT_MS',
    300000,
  );
  const httpHealthTimeoutMs = timeoutFromEnv(
    'FACTORY_INSTALL_HTTP_HEALTH_TIMEOUT_MS',
    60000,
  );
  const uiHealthTimeoutMs = timeoutFromEnv(
    'FACTORY_INSTALL_UI_HEALTH_TIMEOUT_MS',
    dockerHealthTimeoutMs,
  );

  let inputs = null;
  let docker = null;
  let filesWritten = false;
  let uiStarted = false;

  try {
    inputs = loadAndValidateInputs(repoRoot);
    const flowDefinition = loadFlowDefinition(repoRoot);
    log(
      `Validated .env and global_config.yaml: provider=${inputs.provider}, members=${inputs.members
        .map((member) => member.route)
        .join(', ')}`,
    );
    if (!flowDefinition.present) {
      log('No flow.yaml found; UI flow snapshot will contain no stages until it is created');
    }

    docker = new DockerClient();
    const dockerVersion = docker.info();
    log(`Docker daemon reachable (server ${dockerVersion})`);

    log(`Building ${MEMBER_IMAGE} from docker/team-member`);
    docker.buildImage(MEMBER_IMAGE, path.join(repoRoot, 'docker', 'team-member'));
    const imageId = docker.imageId(MEMBER_IMAGE);
    log(`Built ${MEMBER_IMAGE} (${imageId})`);

    if (docker.ensureNetwork(NETWORK)) {
      log(`Created Docker network ${NETWORK}`);
    } else {
      log(`Docker network ${NETWORK} already exists`);
    }

    const reviewKey = configureReview(inputs);
    reconcileMembers(docker, inputs, imageId);

    log('Waiting for member containers to become Docker-healthy');
    await waitForDockerHealth(docker, inputs.members, dockerHealthTimeoutMs);

    uiStarted = true;
    log(`Building ${UI_IMAGE} from ui`);
    docker.buildImage(UI_IMAGE, path.join(repoRoot, 'ui'));
    const uiImageId = docker.imageId(UI_IMAGE);
    log(`Built ${UI_IMAGE} (${uiImageId})`);

    const uiSnapshot = buildUiSnapshot(inputs, flowDefinition);
    const uiSnapshotDir = writeUiSnapshot(repoRoot, uiSnapshot);
    log(
      `Wrote UI snapshot at ${uiSnapshotDir} (${uiSnapshot.snapshotHash.slice(0, 12)})`,
    );

    reconcileUi(docker, {
      imageId: uiImageId,
      snapshotHash: uiSnapshot.snapshotHash,
      snapshotDir: uiSnapshotDir,
      memberApiToken: inputs.memberApiToken,
      reviewKey,
      uiUser: inputs.uiUser,
      uiPass: inputs.uiPass,
    });

    log('Waiting for UI container to become Docker-healthy');
    await waitForContainerDockerHealth(
      docker,
      { container: UI_CONTAINER, label: 'UI' },
      uiHealthTimeoutMs,
    );

    const membersMapContent = generateMembersMapYaml(inputs);
    const nginxConfigContent = generateNginxConfig(inputs.members);
    writeFileAtomic(membersMapPath, membersMapContent);
    writeFileAtomic(nginxConfigPath, nginxConfigContent);
    filesWritten = true;
    log(`Wrote ${membersMapPath}`);
    log(`Wrote ${nginxConfigPath}`);

    docker.validateNginxConfig({
      image: NGINX_IMAGE,
      configPath: nginxConfigPath,
      network: NETWORK,
    });
    log('Validated generated nginx config with nginx -t');

    reconcileNginx(docker, nginxConfigPath, nginxConfigContent);

    log('Checking member health and auth through nginx');
    await checkGatewayHealth({
      members: inputs.members,
      baseUrl: GATEWAY_URL,
      token: inputs.memberApiToken,
      timeoutMs: httpHealthTimeoutMs,
    });
    log('All members healthy through nginx; Authorization header pass-through verified');

    log('Checking UI health and snapshot through nginx');
    await checkUiHealth({
      baseUrl: GATEWAY_URL,
      timeoutMs: httpHealthTimeoutMs,
      forbiddenValues: inputs.secrets,
      uiUser: inputs.uiUser,
      uiPass: inputs.uiPass,
    });
    log('UI reachable through nginx (GET /ui/ and GET /api/ui/config returned 200 with Basic auth; unauthenticated rejected)');

    printSuccess(inputs, imageId, membersMapPath);
  } catch (err) {
    const message = redact(err && err.message ? err.message : String(err));
    logError(`ERROR ${message}`);
    if (!(err instanceof InstallError)) {
      const stack = redact(err && err.stack ? err.stack : '');
      if (stack) logError(stack);
    }
    if (docker && inputs && (err.route || filesWritten || uiStarted || err.uiFailure)) {
      printDiagnostics(
        docker,
        inputs,
        nginxConfigPath,
        err.route,
        uiStarted || err.uiFailure === true,
      );
    }
    process.exitCode = 1;
  }
}

await main();
