#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseDockerDaemonLabelsJson } from './docker-identity.mjs';

const APPROVAL_ENV = 'FACTORY_DOCKER_SMOKE_APPROVE';
const DIND_IMAGE = 'docker:27.5.1-dind';
const MEMBER_IMAGE = 'team-member:local';
const BUILTIN_NETWORKS = new Set(['bridge', 'host', 'none']);

if (process.env[APPROVAL_ENV] !== '1') {
  console.error(
    `Opt-in Docker smoke test is disabled. It starts a privileged Docker-in-Docker companion and needs operator approval.\n` +
      `Review the script and run with ${APPROVAL_ENV}=1 after building an enabled ${MEMBER_IMAGE} image (for example: docker build --build-arg INSTALL_DOCKER=1 -t ${MEMBER_IMAGE} docker/team-member).`,
  );
  process.exit(2);
}

function runDocker(args, { allowFailure = false } = {}) {
  const result = spawnSync('docker', args, { encoding: 'utf8' });
  if (result.error) {
    throw new Error(`Failed to run docker: ${result.error.message}`);
  }
  const status = result.status === null ? 1 : result.status;
  if (!allowFailure && status !== 0) {
    const output = `${result.stderr || ''}${result.stdout || ''}`.trim();
    throw new Error(`docker ${args.join(' ')} failed (exit ${status})${output ? `: ${output}` : ''}`);
  }
  return {
    status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function lines(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function chunks(values, size = 50) {
  const result = [];
  for (let i = 0; i < values.length; i += size) result.push(values.slice(i, i + size));
  return result;
}

const suffix = `${process.pid}-${Date.now().toString(36)}`;
const prefix = `factory-docker-smoke-${suffix}`;
const network = `${prefix}-net`;
const companion = `${prefix}-engine`;
const client = `${prefix}-client`;
const firstProject = `factory-docker-smoke-a-${suffix}`.replace(/[^a-z0-9_-]/g, '-');
const secondProject = `factory-docker-smoke-b-${suffix}`.replace(/[^a-z0-9_-]/g, '-');
const cacheTag = `factory-docker-smoke-cache-${suffix}`;
const standaloneName = `${prefix}-standalone`;
const limitedName = `${prefix}-limited`;
const namedVolume = `${prefix}-volume`;
const extraNetwork = `${prefix}-extra-net`;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-docker-smoke-'));
const workspace = path.join(root, 'workspace');
const engineDir = path.join(root, 'docker-engine');
const socketDir = path.join(root, 'docker-socket');
const projectDir = path.join(workspace, 'project');
const siteDir = path.join(projectDir, 'site');
const docsDir = path.join(projectDir, 'docs');
const socketPath = '/run/factory-docker/docker.sock';

let innerClientReady = false;
let innerEngineVerified = false;

function innerDocker(args, { allowFailure = false } = {}) {
  return runDocker(['exec', client, 'docker', ...args], { allowFailure });
}

function cleanupInnerWorkloads() {
  if (!innerClientReady || !innerEngineVerified) return;
  const containerResult = innerDocker(['ps', '-aq', '--no-trunc'], { allowFailure: true });
  if (containerResult.status === 0) {
    const containers = lines(containerResult.stdout);
    for (const batch of chunks(containers)) {
      innerDocker(['rm', '-f', '-v', ...batch], { allowFailure: true });
    }
  }
  const volumeResult = innerDocker(['volume', 'ls', '-q'], { allowFailure: true });
  if (volumeResult.status === 0) {
    const volumes = lines(volumeResult.stdout);
    for (const batch of chunks(volumes)) {
      innerDocker(['volume', 'rm', ...batch], { allowFailure: true });
    }
  }
  const networkResult = innerDocker(['network', 'ls', '--format', '{{.Name}}'], {
    allowFailure: true,
  });
  if (networkResult.status === 0) {
    const networks = lines(networkResult.stdout).filter((name) => !BUILTIN_NETWORKS.has(name));
    for (const batch of chunks(networks)) {
      innerDocker(['network', 'rm', ...batch], { allowFailure: true });
    }
  }
}

function cleanup() {
  try {
    cleanupInnerWorkloads();
  } catch {
    // Best effort while unwinding.
  }
  runDocker(['rm', '-f', '-v', client], { allowFailure: true });
  runDocker(['rm', '-f', '-v', companion], { allowFailure: true });
  runDocker(['network', 'rm', network], { allowFailure: true });
  fs.rmSync(root, { recursive: true, force: true });
}

async function waitForHttp(marker) {
  let body = '';
  let lastHttpError = '';
  const httpDeadline = Date.now() + 30000;
  while (Date.now() < httpDeadline) {
    const execResponse = runDocker(
      ['exec', client, 'curl', '-fsS', 'http://docker:3000/'],
      { allowFailure: true },
    );
    if (execResponse.status === 0) {
      body = execResponse.stdout;
      break;
    }
    lastHttpError = `${execResponse.stderr}${execResponse.stdout}`.trim();
    await sleep(500);
  }
  if (!body.includes(marker)) {
    throw new Error(
      `HTTP request through http://docker:3000/ did not return marker ${marker}${
        lastHttpError ? `: ${lastHttpError}` : ''
      }`,
    );
  }
}

async function runComposeTask(projectName, marker) {
  fs.writeFileSync(
    path.join(siteDir, 'index.html'),
    `<!doctype html><title>smoke</title><p>${marker}</p>\n`,
  );
  innerDocker([
    'compose',
    '-f',
    '/workspace/project/compose.yaml',
    '-p',
    projectName,
    'up',
    '-d',
  ]);
  const services = innerDocker([
    'compose',
    '-f',
    '/workspace/project/compose.yaml',
    '-p',
    projectName,
    'ps',
    '--status',
    'running',
    '--services',
  ]);
  const runningServices = services.stdout.split(/\s+/).filter(Boolean).sort();
  if (!runningServices.includes('web') || !runningServices.includes('docs')) {
    throw new Error(
      `Expected both Compose services running, got: ${runningServices.join(', ') || 'none'}`,
    );
  }
  await waitForHttp(marker);
}

try {
  const imageCheck = runDocker(['image', 'inspect', '--format', '{{.Id}}', MEMBER_IMAGE], {
    allowFailure: true,
  });
  if (imageCheck.status !== 0 || !imageCheck.stdout.trim()) {
    throw new Error(
      `Required member image ${MEMBER_IMAGE} is not present. Build an enabled image first: docker build --build-arg INSTALL_DOCKER=1 -t ${MEMBER_IMAGE} docker/team-member.`,
    );
  }

  fs.mkdirSync(siteDir, { recursive: true });
  fs.mkdirSync(docsDir, { recursive: true });
  fs.mkdirSync(engineDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  const markerA = `factory-docker-smoke-${suffix}-a`;
  const markerB = `factory-docker-smoke-${suffix}-b`;
  fs.writeFileSync(path.join(docsDir, 'index.html'), `<!doctype html><title>docs</title><p>${markerA}-docs</p>\n`);
  fs.writeFileSync(
    path.join(projectDir, 'compose.yaml'),
    [
      'services:',
      '  web:',
      '    image: nginx:1.27-alpine',
      '    ports:',
      '      - "3000:80"',
      '    volumes:',
      '      - ./site:/usr/share/nginx/html:ro',
      '  docs:',
      '    image: nginx:1.27-alpine',
      '    volumes:',
      '      - ./docs:/usr/share/nginx/html:ro',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(projectDir, 'Dockerfile.cache'),
    `FROM nginx:1.27-alpine\nRUN echo ${markerA} > /cache-marker\n`,
  );

  runDocker([
    'network',
    'create',
    '--label',
    'factory.managed=true',
    '--label',
    'factory.role=docker-network',
    '--label',
    `factory.route=${firstProject}`,
    network,
  ]);
  runDocker([
    'run',
    '-d',
    '--name',
    companion,
    '--network',
    network,
    '--network-alias',
    'docker',
    '--restart',
    'unless-stopped',
    '--cpus',
    '2',
    '--memory',
    '2g',
    '--label',
    'factory.managed=true',
    '--label',
    'factory.role=docker',
    '--label',
    `factory.route=${firstProject}`,
    '--privileged',
    '--entrypoint',
    'dockerd',
    '-v',
    `${workspace}:/workspace:rw`,
    '-v',
    `${engineDir}:/var/lib/docker:rw`,
    '-v',
    `${socketDir}:/run/factory-docker:rw`,
    DIND_IMAGE,
    `--host=unix://${socketPath}`,
    '--data-root=/var/lib/docker',
    '--pidfile=/var/run/docker.pid',
    '--label=factory.managed=true',
    '--label=factory.role=docker',
    `--label=factory.route=${firstProject}`,
  ]);
  const companionLimits = runDocker([
    'inspect',
    '--format',
    '{{.HostConfig.NanoCpus}}|{{.HostConfig.Memory}}',
    companion,
  ]);
  if (companionLimits.stdout.trim() !== '2000000000|2147483648') {
    throw new Error(
      `Expected companion CPU/memory limits 2 CPUs and 2g, got ${companionLimits.stdout.trim()}`,
    );
  }

  const deadline = Date.now() + 60000;
  let ready = false;
  while (Date.now() < deadline) {
    const probe = runDocker(
      ['exec', companion, 'docker', '-H', `unix://${socketPath}`, 'info', '--format', '{{.ServerVersion}}'],
      { allowFailure: true },
    );
    if (probe.status === 0 && probe.stdout.trim()) {
      ready = true;
      break;
    }
    await sleep(500);
  }
  if (!ready) {
    const logs = runDocker(['logs', '--tail', '50', companion], { allowFailure: true });
    throw new Error(`Timed out waiting for disposable Docker companion readiness.\n${logs.stdout}${logs.stderr}`);
  }

  runDocker([
    'run',
    '-d',
    '--name',
    client,
    '--network',
    network,
    '--label',
    'factory.managed=true',
    '--label',
    'factory.role=smoke-client',
    '-v',
    `${workspace}:/workspace:rw`,
    '-v',
    `${socketDir}:/run/factory-docker:rw`,
    '-e',
    'DOCKER_ACCESS=isolated',
    '-e',
    `DOCKER_HOST=unix://${socketPath}`,
    '--entrypoint',
    'sleep',
    MEMBER_IMAGE,
    '3600',
  ]);
  innerClientReady = true;

  runDocker(['exec', client, 'docker', 'version', '--format', '{{.Server.Version}}']);
  runDocker(['exec', client, 'docker', 'buildx', 'version']);
  runDocker(['exec', client, 'docker', 'compose', 'version']);

  // Verify the route-specific daemon identity before any destructive inner command.
  // The inner CLI returns .Labels as a string array, not an object.
  const labelsResult = innerDocker(['info', '--format', '{{json .Labels}}']);
  try {
    parseDockerDaemonLabelsJson(labelsResult.stdout, { route: firstProject });
  } catch (err) {
    throw new Error(
      `Companion daemon identity verification failed; refusing inner cleanup: ${err.message}`,
    );
  }
  innerEngineVerified = true;

  // Build cache image inside the first task; cleanup must preserve it.
  innerDocker([
    'build',
    '-f',
    '/workspace/project/Dockerfile.cache',
    '-t',
    cacheTag,
    '/workspace/project',
  ]);

  // First task publishes port 3000.
  await runComposeTask(firstProject, markerA);

  // Stale/standalone workloads, named volume/network, and nested resource limits.
  innerDocker(['run', '-d', '--name', standaloneName, 'nginx:1.27-alpine']);
  innerDocker(['volume', 'create', namedVolume]);
  innerDocker(['network', 'create', extraNetwork]);
  innerDocker([
    'run',
    '-d',
    '--name',
    limitedName,
    '--cpus',
    '0.5',
    '--memory',
    '128m',
    'nginx:1.27-alpine',
  ]);
  const nestedLimits = innerDocker([
    'inspect',
    '--format',
    '{{.HostConfig.NanoCpus}}|{{.HostConfig.Memory}}',
    limitedName,
  ]);
  if (nestedLimits.stdout.trim() !== '500000000|134217728') {
    throw new Error(
      `Expected nested workload limits 0.5 CPU and 128m, got ${nestedLimits.stdout.trim()}`,
    );
  }

  // Task cleanup removes every workload regardless of Compose override/standalone name,
  // while preserving images/build cache.
  cleanupInnerWorkloads();
  if (lines(innerDocker(['ps', '-aq']).stdout).length !== 0) {
    throw new Error('Task cleanup left containers behind in the dedicated engine');
  }
  if (lines(innerDocker(['volume', 'ls', '-q']).stdout).length !== 0) {
    throw new Error('Task cleanup left volumes behind in the dedicated engine');
  }
  const leftoverNetworks = lines(innerDocker(['network', 'ls', '--format', '{{.Name}}']).stdout)
    .filter((name) => !BUILTIN_NETWORKS.has(name));
  if (leftoverNetworks.length !== 0) {
    throw new Error(`Task cleanup left networks behind: ${leftoverNetworks.join(', ')}`);
  }
  innerDocker(['image', 'inspect', '--format', '{{.Id}}', cacheTag]);

  // Second consecutive task publishes the same application port without collisions.
  await runComposeTask(secondProject, markerB);
  cleanupInnerWorkloads();
  innerDocker(['image', 'inspect', '--format', '{{.Id}}', cacheTag]);

  const finalContainers = lines(innerDocker(['ps', '-aq']).stdout);
  if (finalContainers.length !== 0) {
    throw new Error('Second task cleanup left containers behind in the dedicated engine');
  }
  console.log(
    `Docker smoke test passed with isolated resources, route daemon identity, resource limits, stale-resource cleanup, cache retention, and two consecutive tasks reusing port 3000 (${prefix}).`,
  );
} catch (err) {
  console.error(err && err.message ? err.message : String(err));
  process.exitCode = 1;
} finally {
  cleanup();
}
