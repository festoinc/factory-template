import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MEMBER_IMAGE_PROFILES,
  configureReview,
  configureTrainingCredentials,
  computeDockerCompanionSpecHash,
  computeMemberSpecHash,
  computeUiSpecHash,
  loadAndValidateInputs,
} from './config.mjs';
import { DOCKER_COMPANION_IMAGE } from './docker-constants.mjs';
import {
  appliedWorkflowRelativePath,
  generateManagedWorkflowYaml,
  generateMembersMapYaml,
  generateNginxConfig,
} from './generators.mjs';
import {
  canonicalRoleDigest,
  documentRevision,
  renderEffectiveAgentsMd,
} from './role.mjs';
import {
  buildSharedFingerprints,
  formatPlan,
  runtimeSummary,
} from './plan.mjs';
import {
  installationLabels,
  readInstallationId,
  saveAppliedState,
} from './state.mjs';
import {
  buildUiSnapshot,
  loadFlowDefinition,
  writeVersionedUiSnapshot,
} from './ui.mjs';
import { redact } from './redact.mjs';

export const IMAGE_IDS = {
  'team-member:local': 'sha256:local',
  'team-member:debian-full': 'sha256:debian',
  'team-member:custom-abc': 'sha256:custom',
  [DOCKER_COMPANION_IMAGE]: 'sha256:dind',
  'factory-ui:local': 'sha256:ui',
  'nginx:1.27-alpine': 'sha256:nginx',
};

export function writeFile(root, relative, content) {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
  return target;
}

export function fakeControlResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, body };
}

export class FakeMemberData {
  constructor(route, member) {
    this.route = route;
    this.member = member;
    this.state = 'ready';
    this.operationId = null;
    this.revision = 1;
    this.queued = 0;
    this.running = 0;
    this.currentTaskId = null;
    this.docContent = null;
    this.docRevision = null;
    this.bootstrapOperation = null;
    this.bootstrapOperations = new Set();
    this.probeOverrides = {};
    if (member) this.seedRole(member);
  }

  seedRole(member) {
    if (!member?.instructionAbs || !fs.existsSync(member.instructionAbs)) return;
    const raw = fs.readFileSync(member.instructionAbs, 'utf8');
    const rendered = renderEffectiveAgentsMd(raw, [], false);
    if (rendered.ok) {
      this.docContent = rendered.content;
      this.docRevision = documentRevision(rendered.content);
    }
  }

  lifecycle() {
    return {
      protocol: 1,
      state: this.state,
      operation_id: this.operationId,
      queued: this.queued,
      running: this.running,
      current_task_id: this.currentTaskId,
      revision: this.revision,
      retired: this.state === 'retired',
    };
  }

  beginStartup(operationId) {
    if (!operationId) return false;
    if (this.bootstrapOperations.has(operationId)) return false;
    if (this.state === 'held') {
      if (this.operationId === operationId) {
        this.bootstrapOperations.add(operationId);
        this.bootstrapOperation = operationId;
      }
      return false;
    }
    if (this.state === 'draining') {
      if (this.operationId !== operationId) return false;
      this.state = 'held';
      this.revision += 1;
      this.bootstrapOperations.add(operationId);
      this.bootstrapOperation = operationId;
      return true;
    }
    // Ready and retired identities are staged held; queued/running work is preserved.
    this.state = 'held';
    this.operationId = operationId;
    this.revision += 1;
    this.bootstrapOperations.add(operationId);
    this.bootstrapOperation = operationId;
    return true;
  }

  handle(action, payload = {}) {
    if (action === 'status') {
      return fakeControlResponse(200, this.lifecycle());
    }
    if (action === 'probe') {
      return fakeControlResponse(200, {
        model_ready: this.probeOverrides.model_ready ?? true,
        provider: this.probeOverrides.provider ?? this.member?.env?.PROVIDER ?? 'anthropic',
        model: this.probeOverrides.model ?? this.member?.model ?? 'model',
        playwright_enabled: this.probeOverrides.playwright_enabled ?? Boolean(this.member?.playwright),
        playwright_ready: this.probeOverrides.playwright_ready ?? Boolean(this.member?.playwright),
        git_access: this.probeOverrides.git_access ?? Boolean(this.member?.gitAccess),
        docker_access: this.probeOverrides.docker_access ?? (this.member?.dockerAccess || 'disabled'),
        lifecycle: this.lifecycle(),
      });
    }
    if (action === 'begin-drain') {
      const op = payload.operation_id;
      if (this.state === 'retired') return fakeControlResponse(409, { error: 'retired', code: 'member_retired' });
      if (this.state === 'draining' || this.state === 'held') {
        if (this.operationId !== op) return fakeControlResponse(409, { error: 'other operation', code: 'lifecycle_operation_mismatch' });
        return fakeControlResponse(200, this.lifecycle());
      }
      this.state = 'draining';
      this.operationId = op;
      this.revision += 1;
      return fakeControlResponse(200, this.lifecycle());
    }
    if (action === 'hold') {
      const op = payload.operation_id;
      if (this.state === 'held' && this.operationId === op) return fakeControlResponse(200, this.lifecycle());
      if ((this.state !== 'draining' && this.state !== 'held') || this.operationId !== op) {
        return fakeControlResponse(409, { error: 'not draining', code: 'lifecycle_operation_mismatch' });
      }
      if (this.queued > 0 || this.running > 0) {
        return fakeControlResponse(409, { error: 'busy', code: 'member_busy' });
      }
      this.state = 'held';
      this.revision += 1;
      return fakeControlResponse(200, this.lifecycle());
    }
    if (action === 'resume') {
      const op = payload.operation_id;
      if (this.state === 'ready') return fakeControlResponse(200, this.lifecycle());
      if ((this.state !== 'draining' && this.state !== 'held') || this.operationId !== op) {
        return fakeControlResponse(409, { error: 'not held by this operation', code: 'lifecycle_operation_mismatch' });
      }
      this.state = 'ready';
      this.operationId = null;
      this.revision += 1;
      return fakeControlResponse(200, this.lifecycle());
    }
    if (action === 'retire') {
      const op = payload.operation_id;
      if (this.state === 'retired') return fakeControlResponse(200, this.lifecycle());
      if (this.state !== 'held' || this.operationId !== op) {
        return fakeControlResponse(409, { error: 'not held', code: 'lifecycle_operation_mismatch' });
      }
      if (this.queued > 0 || this.running > 0) return fakeControlResponse(409, { error: 'busy', code: 'member_busy' });
      this.state = 'retired';
      this.operationId = null;
      this.revision += 1;
      return fakeControlResponse(200, this.lifecycle());
    }
    if (action === 'claim') {
      const op = payload.operation_id;
      if (this.state === 'held') {
        if (this.operationId === op) return fakeControlResponse(200, { ...this.lifecycle(), operation_id: op });
        return fakeControlResponse(409, { error: 'other operation', code: 'lifecycle_operation_mismatch' });
      }
      if (this.state === 'draining') {
        if (this.operationId !== op) return fakeControlResponse(409, { error: 'other operation', code: 'lifecycle_operation_mismatch' });
        this.state = 'held';
        this.revision += 1;
        return fakeControlResponse(200, { ...this.lifecycle(), operation_id: op });
      }
      if (this.queued > 0 || this.running > 0) return fakeControlResponse(409, { error: 'busy', code: 'member_busy' });
      this.state = 'held';
      this.operationId = op;
      this.revision += 1;
      return fakeControlResponse(200, { ...this.lifecycle(), operation_id: op });
    }
    if (action === 'get-document') {
      if (this.docContent === null) return fakeControlResponse(404, { error: 'not found' });
      const canonical = canonicalRoleDigest(this.docContent);
      return fakeControlResponse(200, {
        file: 'agents-md',
        filename: 'AGENTS.md',
        content: this.docContent,
        revision: this.docRevision,
        ...(canonical.ok ? { role_digest: canonical.digest } : {}),
      });
    }
    if (action === 'put-document') {
      if (payload.kind !== 'agents-md') return fakeControlResponse(404, { error: 'not found' });
      if (payload.if_match) {
        const supplied = String(payload.if_match).replace(/^W\//, '').replace(/^"|"$/g, '');
        if (supplied !== '*' && supplied !== this.docRevision) {
          return fakeControlResponse(412, { error: 'document revision changed', code: 'revision_mismatch', revision: this.docRevision });
        }
      }
      const rendered = renderEffectiveAgentsMd(String(payload.content ?? ''), [], payload.allow_empty_role === true);
      if (!rendered.ok) return fakeControlResponse(400, { error: rendered.error });
      this.docContent = rendered.content;
      this.docRevision = documentRevision(this.docContent);
      const canonical = canonicalRoleDigest(this.docContent);
      return fakeControlResponse(200, {
        file: 'agents-md',
        filename: 'AGENTS.md',
        content: this.docContent,
        revision: this.docRevision,
        ...(canonical.ok ? { role_digest: canonical.digest } : {}),
      });
    }
    return fakeControlResponse(400, { error: 'unknown lifecycle action' });
  }
}

export class FakeDocker {
  constructor() {
    this.imageIds = { ...IMAGE_IDS };
    this.containers = new Map();
    this.networks = new Map();
    this.memberDataByDataDir = new Map();
    this.calls = [];
    this.events = [];
    this.reloads = [];
    this.nextId = 1;
    this.failBuildTags = new Set();
    this.failValidate = false;
    this.failExec = false;
    this.failControl = null;
  }

  _id(prefix = 'id') {
    return `${prefix}-${this.nextId++}`;
  }

  inspectImage(ref) {
    if (this.imageIds[ref]) return { Id: this.imageIds[ref] };
    const byId = Object.values(this.imageIds).find((id) => id === ref);
    if (byId) return { Id: byId };
    throw new Error(`No such image: ${ref}`);
  }

  imageId(tag) {
    return this.imageIds[tag];
  }

  buildImage(tag, contextDir, options) {
    this.calls.push(['buildImage', tag, contextDir, options]);
    if (this.failBuildTags.has(tag)) throw new Error(`fake build failure for ${tag}`);
    if (!this.imageIds[tag]) this.imageIds[tag] = `sha256:built-${this.nextId++}`;
    return 'built';
  }

  ensureImage(tag) {
    if (!this.imageIds[tag]) this.imageIds[tag] = `sha256:pulled-${this.nextId++}`;
    return this.imageIds[tag];
  }

  probeImage() {
    return { status: 0, stdout: 'ok\n', stderr: '' };
  }

  info() {
    return '27.5.1';
  }

  inspectContainer(nameOrId) {
    if (this.containers.has(nameOrId)) return this.containers.get(nameOrId);
    return [...this.containers.values()].find((entry) => entry.Id === nameOrId) || null;
  }

  listManagedContainers() {
    return [...this.containers.values()].filter(
      (entry) => entry.Config.Labels['factory.managed'] === 'true',
    );
  }

  inspectNetwork(name) {
    return this.networks.get(name) || null;
  }

  ensureNetwork(name, { labels = {} } = {}) {
    if (this.networks.has(name)) return false;
    this.networks.set(name, { Id: this._id('net'), Name: name, Labels: { ...labels } });
    this.events.push(`network:create:${name}`);
    return true;
  }

  removeNetwork(nameOrId) {
    for (const [name, net] of this.networks) {
      if (name === nameOrId || net.Id === nameOrId) {
        this.networks.delete(name);
        this.events.push(`network:remove:${name}`);
        return;
      }
    }
    throw new Error(`No such network: ${nameOrId}`);
  }

  networkConnect(network, container) {
    const info = this.inspectContainer(container);
    if (!info) throw new Error('missing container');
    info.NetworkSettings.Networks[network] = info.NetworkSettings.Networks[network] || {};
    info.networks[network] = info.networks[network] || {};
  }

  runDetached(args, env = {}) {
    this.calls.push(['runDetached', args, env]);
    const parsed = { labels: {}, mounts: [], envKeys: [], rawOptions: {} };
    let name = null;
    let network = null;
    let image = null;
    const valueOptions = new Set(['--name', '--network', '--network-alias', '--restart', '--label', '-v', '--volume', '-e', '--env', '--entrypoint', '-p', '--publish', '--cpus', '--memory']);
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (image !== null) continue;
      if (arg.startsWith('-')) {
        if (arg === '--privileged') continue;
        if (valueOptions.has(arg)) {
          const value = args[i + 1];
          i += 1;
          parsed.rawOptions[arg] = value;
          if (arg === '--name') name = value;
          else if (arg === '--network') network = value;
          else if (arg === '--label') {
            const [key, ...rest] = value.split('=');
            parsed.labels[key] = rest.join('=');
          } else if (arg === '-v' || arg === '--volume') parsed.mounts.push(value);
          else if (arg === '-e' || arg === '--env') parsed.envKeys.push(value);
        }
        continue;
      }
      image = arg;
    }
    const imageId = this.imageIds[image] || image;
    const id = this._id('container');
    const mounts = {};
    let dataSource = null;
    let roleSource = null;
    for (const mount of parsed.mounts) {
      const [source, target, mode] = mount.split(':');
      mounts[target] = { Source: source, Destination: target, RW: mode !== 'ro' };
      if (target === '/data') dataSource = source;
      if (target === '/var/ok.md') roleSource = source;
    }
    const container = {
      Id: id,
      Name: `/${name}`,
      Image: imageId,
      Config: { Labels: { ...parsed.labels }, Env: parsed.envKeys.map((key) => `${key}=${env[key] ?? ''}`) },
      State: { Running: true, Status: 'running', Health: { Status: 'healthy' } },
      NetworkSettings: { Networks: { [network]: {} } },
      networks: { [network]: {} },
      Mounts: Object.values(mounts),
      mounts: parsed.mounts,
      env: { ...env },
      image,
      rawOptions: parsed.rawOptions,
    };
    const role = parsed.labels['factory.role'];
    if (role === 'member') {
      const route = parsed.labels['factory.route'];
      let memberData = dataSource ? this.memberDataByDataDir.get(dataSource) : null;
      if (!memberData) {
        let member = null;
        if (dataSource && roleSource) {
          // Build a minimal member descriptor for seeding/probe.
          const workspace = mounts['/workspace']?.Source;
          member = {
            route,
            instructionAbs: roleSource,
            model: env.MODEL || 'model',
            playwright: env.PLAYWRIGHT === '1',
            gitAccess: env.GIT_ACCESS === '1',
            dockerAccess: env.DOCKER_ACCESS || 'disabled',
            env: { ...env },
          };
        }
        memberData = new FakeMemberData(route, member);
        if (dataSource) this.memberDataByDataDir.set(dataSource, memberData);
      }
      if (memberData.member) {
        memberData.member.model = env.MODEL || memberData.member.model;
        memberData.member.playwright = env.PLAYWRIGHT === '1';
        memberData.member.gitAccess = env.GIT_ACCESS === '1';
        memberData.member.dockerAccess = env.DOCKER_ACCESS || 'disabled';
        memberData.member.env = { ...env };
      }
      const startupOp = env.FACTORY_START_HELD_OPERATION;
      if (startupOp) memberData.beginStartup(startupOp);
      container.memberData = memberData;
    }
    this.containers.set(name, container);
    this.events.push(`run:${name}`);
    return id;
  }

  stopContainer(nameOrId, timeout) {
    this.calls.push(['stop', nameOrId, timeout]);
    const info = this.inspectContainer(nameOrId);
    if (!info) throw new Error(`No such container: ${nameOrId}`);
    info.State.Running = false;
    info.State.Status = 'exited';
    this.events.push(`stop:${info.Name.replace(/^\//, '')}`);
    return true;
  }

  startContainer(nameOrId) {
    this.calls.push(['start', nameOrId]);
    const info = this.inspectContainer(nameOrId);
    if (!info) throw new Error(`No such container: ${nameOrId}`);
    if (info.Config.Labels['factory.role'] === 'member' && info.memberData) {
      const startupOp = info.env && info.env.FACTORY_START_HELD_OPERATION;
      if (startupOp) info.memberData.beginStartup(startupOp);
    }
    info.State.Running = true;
    info.State.Status = 'running';
    this.events.push(`start:${info.Name.replace(/^\//, '')}`);
    return true;
  }

  renameContainer(nameOrId, newName) {
    this.calls.push(['rename', nameOrId, newName]);
    const info = this.inspectContainer(nameOrId);
    if (!info) throw new Error(`No such container: ${nameOrId}`);
    if (this.containers.has(newName)) throw new Error(`name already in use: ${newName}`);
    for (const [key, value] of this.containers) {
      if (value === info && key === String(info.Name).replace(/^\//, '')) this.containers.delete(key);
    }
    info.Name = `/${newName}`;
    this.containers.set(newName, info);
    this.events.push(`rename:${String(info.Name).replace(/^\//, '')}`);
    return true;
  }

  removeContainer(nameOrId) {
    this.calls.push(['remove', nameOrId]);
    const info = this.inspectContainer(nameOrId);
    if (!info) throw new Error(`No such container: ${nameOrId}`);
    for (const [key, value] of this.containers) {
      if (value === info) this.containers.delete(key);
    }
    this.events.push(`remove:${info.Name.replace(/^\//, '')}`);
    return true;
  }

  exec(containerName, args) {
    this.calls.push(['exec', containerName, args]);
    if (this.failExec) throw new Error('fake exec failure');
    if (args[0] === 'nginx' && args[1] === '-s' && args[2] === 'reload') {
      const info = this.inspectContainer(containerName);
      if (!info || !info.State.Running) throw new Error('nginx not running');
      this.reloads.push(containerName);
      this.events.push('nginx:reload');
      return '';
    }
    return '';
  }

  execResult(containerName, args, options = {}) {
    return this.execInput(containerName, args, options.input || '', options);
  }

  execInput(containerName, args, input, { allowFailure = false } = {}) {
    this.calls.push(['execInput', containerName, args, input]);
    if (this.failControl) throw new Error(this.failControl);
    const info = this.inspectContainer(containerName);
    if (!info || !info.State.Running) {
      const result = { status: 1, stdout: '', stderr: 'container is not running' };
      if (!allowFailure) throw new Error(result.stderr);
      return result;
    }
    if (args[0] === 'node' && args[1] === '/app/dist/control.js') {
      const request = JSON.parse(String(input).trim());
      let parsed;
      if (info.Config.Labels['factory.role'] === 'member' && info.memberData) {
        if (request.action === 'status') {
          info.memberData.advance = (info.memberData.advance || 0) + 1;
        }
        const response = info.memberData.handle(request.action, request);
        parsed = response;
      } else {
        parsed = fakeControlResponse(400, { error: 'unsupported control target' });
      }
      const stdout = `${JSON.stringify(parsed)}\n`;
      const status = parsed.ok ? 0 : 1;
      return { status, stdout, stderr: '' };
    }
    const result = { status: 0, stdout: '', stderr: '' };
    if (info.Config.Labels['factory.role'] === 'docker' && args.includes('info')) {
      result.stdout = '27.5.1\n';
    }
    if (!allowFailure && result.status !== 0) throw new Error(result.stderr);
    return result;
  }

  validateNginxConfig({ image, configPath, configDir, network }) {
    this.calls.push(['validateNginxConfig', { image, configPath, configDir, network }]);
    if (this.failValidate) throw new Error('nginx -t failed: fake syntax error');
    const candidate = configDir ? path.join(configDir, 'members.conf') : configPath;
    const content = fs.readFileSync(candidate, 'utf8');
    if (content.includes('INVALID_NGINX')) throw new Error('nginx -t failed: INVALID_NGINX');
    return 'syntax ok';
  }

  captureState() {
    return {
      containers: [...this.containers.keys()].sort(),
      ids: Object.fromEntries([...this.containers.entries()].map(([name, info]) => [name, info.Id])),
      reloads: this.reloads.length,
    };
  }
}

export function createMemberClientStub(docker, inputs, options = {}) {
  const byRoute = new Map(inputs.members.map((member) => [member.route, member]));
  const stateForRoute = (route) => {
    const container = docker.inspectContainer(`factory-${route}`);
    return container?.memberData || null;
  };
  const token = inputs.memberApiToken;
  const client = {
    gatewayUrl: options.gatewayUrl || 'http://127.0.0.1:9000',
    async getLifecycle(route) {
      const state = stateForRoute(route);
      if (!state) return { ok: false, status: null, json: null, error: 'unreachable' };
      return { ok: true, status: 200, json: state.lifecycle() };
    },
    async getRole(route) {
      const state = stateForRoute(route);
      if (!state) return { ok: false, status: null, json: null, error: 'unreachable' };
      if (state.docContent === null) return { ok: false, status: 404, json: { error: 'not found' }, text: '' };
      const canonical = canonicalRoleDigest(state.docContent);
      return {
        ok: true,
        status: 200,
        json: {
          file: 'agents-md',
          filename: 'AGENTS.md',
          content: state.docContent,
          revision: state.docRevision,
          ...(canonical.ok ? { role_digest: canonical.digest } : {}),
        },
      };
    },
    async getStatus(route) {
      const state = stateForRoute(route);
      if (!state) return { ok: false, status: null, json: null, error: 'unreachable' };
      return {
        ok: true,
        status: 200,
        json: {
          admission_state: state.state,
          lifecycle_revision: state.revision,
          busy: state.running > 0,
          current_task_id: state.currentTaskId,
          queued: state.queued,
          running: state.running,
        },
      };
    },
    async control(containerName, action, payload = {}, { timeoutMs = 10000 } = {}) {
      const result = docker.execInput(containerName, ['node', '/app/dist/control.js'], `${JSON.stringify({ action, ...payload })}\n`, { allowFailure: true, timeoutMs });
      if (!result || !result.stdout.trim()) {
        return { ok: false, status: result?.status ?? 0, body: { error: result?.stderr || 'no control response' } };
      }
      const parsed = JSON.parse(result.stdout.trim().split('\n').at(-1));
      return parsed;
    },
    controlStatus(containerName, options = {}) { return this.control(containerName, 'status', {}, options); },
    beginDrain(containerName, operationId, options = {}) { return this.control(containerName, 'begin-drain', { operation_id: operationId }, options); },
    hold(containerName, operationId, options = {}) { return this.control(containerName, 'hold', { operation_id: operationId }, options); },
    resume(containerName, operationId, options = {}) { return this.control(containerName, 'resume', { operation_id: operationId }, options); },
    retire(containerName, operationId, options = {}) { return this.control(containerName, 'retire', { operation_id: operationId }, options); },
    claim(containerName, operationId, options = {}) { return this.control(containerName, 'claim', { operation_id: operationId }, options); },
    probe(containerName, options = {}) { return this.control(containerName, 'probe', {}, options); },
    getDocumentControl(containerName, kind, options = {}) { return this.control(containerName, 'get-document', { kind }, options); },
    putDocumentControl(containerName, kind, content, { ifMatch = null, allowEmptyRole = false } = {}, options = {}) {
      return this.control(containerName, 'put-document', { kind, content, ...(ifMatch ? { if_match: ifMatch } : {}), ...(allowEmptyRole ? { allow_empty_role: true } : {}) }, options);
    },
  };
  return client;
}

export function createInstalledFixture(t, {
  membersYaml = '',
  roleFiles = {},
  flowYaml = null,
  provider = 'anthropic',
  docker = new FakeDocker(),
  repoRoot = null,
} = {}) {
  const root = repoRoot
    ? (fs.mkdirSync(repoRoot, { recursive: true }), path.resolve(repoRoot))
    : fs.mkdtempSync(path.join(os.tmpdir(), 'factory-phase16-'));
  if (!repoRoot) {
    t.after(() => {
      try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
    });
  }
  writeFile(root, '.factory-home', 'installed\n');
  writeFile(
    root,
    '.env',
    [
      'PROVIDER_API_KEY=provider-secret-value',
      'MEMBER_API_TOKEN=member-secret-token',
      'UI_USER=test-user',
      'UI_PASS=test-pass',
      '',
    ].join('\n'),
  );
  writeFile(root, 'PROJECT.md', '# Project\n\nProject description.\n');
  writeFile(root, 'how_to_work_with_tasks.md', '# Tasks\n\nTask guide.\n');
  writeFile(root, 'roles/dev.md', '# Developer\n\nBuild the product.\n');
  writeFile(root, 'roles/qa.md', '# QA\n\nTest things.\n');
  for (const [relative, content] of Object.entries(roleFiles)) writeFile(root, relative, content);
  writeFile(root, 'global_config.yaml', `provider: ${provider}\nmembers:\n${membersYaml || `  dev:\n    model: claude-sonnet-4-6\n    instruction_file: roles/dev.md\n  qa:\n    model: claude-sonnet-4-6\n    instruction_file: roles/qa.md\n`}`);
  if (flowYaml !== null) writeFile(root, 'flow.yaml', flowYaml);
  else {
    writeFile(
      root,
      'flow.yaml',
      `name: test-flow\ndescription: Test flow\nstages:\n  - id: build\n    name: Build\n    owner: member\n    member: dev\n    goal: Build\n    gate: auto\n    next: verify\n    on_failure: stop\n  - id: verify\n    name: Verify\n    owner: member\n    member: qa\n    goal: Verify\n    gate: auto\n    next: done\n    on_failure: stop\n`,
    );
  }
  const inputs = loadAndValidateInputs(root);
  const flowDefinition = loadFlowDefinition(root);
  const reviewKey = configureReview(inputs);
  const trainingKeys = configureTrainingCredentials(inputs);
  const installationId = readInstallationId(root, { create: true });

  // Build fake images and initial containers for each configured member.
  for (const member of inputs.members) {
    const profile = member.imageProfile ?? member.image ?? 'default';
    if (profile !== 'custom') {
      const profileEntry = MEMBER_IMAGE_PROFILES[profile];
      if (!docker.imageIds[profileEntry.tag]) {
        docker.imageIds[profileEntry.tag] = profile === 'default' ? 'sha256:local' : 'sha256:debian';
      }
    } else if (!docker.imageIds[member.imageTag]) {
      docker.imageIds[member.imageTag] = `sha256:custom-${member.route}`;
    }
  }
  if (inputs.members.some((member) => member.dockerEnabled)) {
    docker.imageIds[DOCKER_COMPANION_IMAGE] = IMAGE_IDS[DOCKER_COMPANION_IMAGE];
  }

  const generation = 1;
  const workflowContent = generateManagedWorkflowYaml(root, flowDefinition);
  const workflowFile = appliedWorkflowRelativePath(generation);
  const membersMapContent = generateMembersMapYaml(inputs, { generation, workflowFile });
  const nginxContent = generateNginxConfig(inputs.members, { generation });
  writeFile(root, workflowFile, workflowContent);
  writeFile(root, 'members-map.yaml', membersMapContent);
  writeFile(root, 'nginx/conf.d/members.conf', nginxContent);
  const uiSnapshot = buildUiSnapshot(inputs, flowDefinition);
  const writtenUi = writeVersionedUiSnapshot(root, uiSnapshot, { generation: `gen-${generation}-${uiSnapshot.snapshotHash.slice(0, 12)}` });

  // Shared gateway and UI containers.
  const gatewayId = docker._id('container');
  docker.containers.set('factory-nginx', {
    Id: gatewayId,
    Name: '/factory-nginx',
    Image: IMAGE_IDS['nginx:1.27-alpine'],
    Config: { Labels: { ...installationLabels(installationId, 'nginx') } },
    State: { Running: true, Status: 'running', Health: { Status: 'healthy' } },
    NetworkSettings: { Networks: { 'factory-net': {} } },
    networks: { 'factory-net': {} },
    Mounts: [{ Source: path.join(root, 'nginx/conf.d'), Destination: '/etc/nginx/conf.d', RW: false }],
  });
  const uiId = docker._id('container');
  const fixtureUiImage = docker.imageIds['factory-ui:local'] || 'sha256:ui';
  const fixtureUiSpec = computeUiSpecHash({
    imageId: fixtureUiImage,
    snapshotHash: uiSnapshot.snapshotHash,
    network: 'factory-net',
    containerName: 'factory-ui',
    gatewayUrl: 'http://factory-nginx',
    dataDir: '/ui-data',
    mountSource: path.join(root, 'ui-data'),
    mountTarget: '/ui-data',
    mountMode: 'ro',
    port: 3000,
    token: inputs.memberApiToken,
    reviewKey,
    trainingUiKey: trainingKeys.uiKey,
    uiUser: inputs.uiUser,
    uiPass: inputs.uiPass,
  });
  docker.containers.set('factory-ui', {
    Id: uiId,
    Name: '/factory-ui',
    Image: fixtureUiImage,
    Config: {
      Labels: {
        ...installationLabels(installationId, 'ui'),
        'factory.spec-hash': fixtureUiSpec,
        'factory.image': fixtureUiImage,
        'factory.snapshot-hash': uiSnapshot.snapshotHash,
      },
      Env: [
        `MEMBER_API_TOKEN=${inputs.memberApiToken}`,
        `LESSON_REVIEW_KEY=${reviewKey}`,
        `TRAINING_UI_KEY=${trainingKeys.uiKey}`,
        `UI_USER=${inputs.uiUser}`,
        `UI_PASS=${inputs.uiPass}`,
      ],
    },
    env: {
      MEMBER_API_TOKEN: inputs.memberApiToken,
      LESSON_REVIEW_KEY: reviewKey,
      TRAINING_UI_KEY: trainingKeys.uiKey,
      UI_USER: inputs.uiUser,
      UI_PASS: inputs.uiPass,
    },
    State: { Running: true, Status: 'running', Health: { Status: 'healthy' } },
    Mounts: [{ Source: path.join(root, 'ui-data'), Destination: '/ui-data', RW: false }],
    NetworkSettings: { Networks: { 'factory-net': {} } },
    networks: { 'factory-net': {} },
  });
  docker.ensureNetwork('factory-net', { labels: { ...installationLabels(installationId, 'network') } });

  const routes = {};
  const profiles = {};
  const recipes = {};
  for (const member of inputs.members) {
    const profile = member.imageProfile ?? member.image ?? 'default';
    const imageTag = member.imageTag;
    const imageId = docker.imageIds[imageTag] || (profile === 'custom' ? `sha256:custom-${member.route}` : IMAGE_IDS['team-member:local']);
    docker.imageIds[imageTag] = imageId;
    const specHash = computeMemberSpecHash(member, imageId);
    const containerId = docker._id('container');
    const hostCanonical = canonicalRoleDigest(fs.readFileSync(member.instructionAbs, 'utf8'));
    const state = new FakeMemberData(member.route, member);
    docker.memberDataByDataDir.set(member.dataDir, state);
    const container = {
      Id: containerId,
      Name: `/${member.name}`,
      Image: imageId,
      Config: {
        Labels: {
          ...installationLabels(installationId, 'member', member.route),
          'factory.spec-hash': specHash,
          'factory.image': imageId,
          'factory.image-profile': profile,
          'factory.image-tag': imageTag,
          'factory.docker-access': member.dockerAccess ?? 'disabled',
        },
      },
      State: { Running: true, Status: 'running', Health: { Status: 'healthy' } },
      NetworkSettings: { Networks: { 'factory-net': {}, ...(member.dockerEnabled ? { [member.dockerNetwork]: {} } : {}) } },
      networks: { 'factory-net': {}, ...(member.dockerEnabled ? { [member.dockerNetwork]: {} } : {}) },
      Mounts: member.mounts.map((mount) => ({ Source: mount.source, Destination: mount.target, RW: mount.mode !== 'ro' })),
      mounts: member.mounts.map((mount) => `${mount.source}:${mount.target}:${mount.mode || 'rw'}`),
      env: { ...member.env },
      memberData: state,
    };
    docker.containers.set(member.name, container);
    for (const dir of [member.workspaceDir, member.dataDir]) fs.mkdirSync(dir, { recursive: true });
    if (member.dockerEnabled) {
      fs.mkdirSync(member.dockerEngineDir, { recursive: true });
      fs.mkdirSync(member.dockerSocketDir, { recursive: true });
      docker.ensureNetwork(member.dockerNetwork, {
        labels: { ...installationLabels(installationId, 'docker-network', member.route) },
      });
      const companionSpec = computeDockerCompanionSpecHash({
        member,
        imageId: IMAGE_IDS[DOCKER_COMPANION_IMAGE],
        imageTag: DOCKER_COMPANION_IMAGE,
      });
      const companionId = docker._id('container');
      docker.containers.set(member.dockerCompanionName, {
        Id: companionId,
        Name: `/${member.dockerCompanionName}`,
        Image: IMAGE_IDS[DOCKER_COMPANION_IMAGE],
        Config: {
          Labels: {
            ...installationLabels(installationId, 'docker', member.route),
            'factory.spec-hash': companionSpec,
            'factory.image': IMAGE_IDS[DOCKER_COMPANION_IMAGE],
            'factory.image-tag': DOCKER_COMPANION_IMAGE,
          },
        },
        State: { Running: true, Status: 'running', Health: { Status: 'healthy' } },
        NetworkSettings: { Networks: { [member.dockerNetwork]: {} } },
        networks: { [member.dockerNetwork]: {} },
        Mounts: [
          { Source: member.workspaceDir, Destination: '/workspace', RW: true },
          { Source: member.dockerEngineDir, Destination: '/var/lib/docker', RW: true },
          { Source: member.dockerSocketDir, Destination: '/run/factory-docker', RW: true },
        ],
      });
      routes[member.route] = {
        route: member.route,
        containerId,
        name: member.name,
        runtimeFingerprint: specHash,
        specHash,
        imageId,
        imageTag,
        imageProfile: profile,
        runtimeSummary: runtimeSummary(member, { tag: imageTag, imageId, profile }),
        hostRoleDigest: hostCanonical.digest,
        liveRoleDigest: hostCanonical.digest,
        liveRevision: state.docRevision,
        roleFile: member.instructionFile,
        legacy: false,
        companion: {
          name: member.dockerCompanionName,
          containerId: companionId,
          specHash: companionSpec,
          imageId: IMAGE_IDS[DOCKER_COMPANION_IMAGE],
          tag: DOCKER_COMPANION_IMAGE,
          route: member.route,
          legacy: false,
        },
        updatedGeneration: generation,
      };
    } else {
      routes[member.route] = {
        route: member.route,
        containerId,
        name: member.name,
        runtimeFingerprint: specHash,
        specHash,
        imageId,
        imageTag,
        imageProfile: profile,
        runtimeSummary: runtimeSummary(member, { tag: imageTag, imageId, profile }),
        hostRoleDigest: hostCanonical.digest,
        liveRoleDigest: hostCanonical.digest,
        liveRevision: state.docRevision,
        roleFile: member.instructionFile,
        legacy: false,
        companion: null,
        updatedGeneration: generation,
      };
    }
    if (profile === 'custom') {
      recipes[`custom:${imageTag}`] = {
        tag: imageTag,
        imageId,
        dockerfile: member.dockerfile,
        recipeHash: member.dockerfileSha256,
        routes: [member.route],
      };
    } else {
      if (!profiles[profile]) {
        profiles[profile] = {
          name: profile,
          tag: imageTag,
          imageId,
          docker: false,
          routes: [],
        };
      }
      if (member.dockerEnabled) profiles[profile].docker = true;
      profiles[profile].routes.push(member.route);
    }
  }
  for (const profile of Object.values(profiles)) profile.routes.sort();
  for (const recipe of Object.values(recipes)) recipe.routes.sort();

  const shared = buildSharedFingerprints(inputs, reviewKey, root);
  if (inputs.members.some((member) => member.dockerEnabled)) {
    shared.dockerCompanionImage = { tag: DOCKER_COMPANION_IMAGE, imageId: IMAGE_IDS[DOCKER_COMPANION_IMAGE] };
  }
  const applied = {
    schemaVersion: 1,
    installationId,
    generation,
    committedAt: new Date().toISOString(),
    shared,
    profiles,
    recipes,
    routes,
    retired: {},
    outputs: {
      workflowFile,
      workflowHash: crypto.createHash('sha256').update(workflowContent).digest('hex'),
      membersMapHash: crypto.createHash('sha256').update(membersMapContent).digest('hex'),
      nginxConfigHash: crypto.createHash('sha256').update(nginxContent).digest('hex'),
      uiSnapshotHash: uiSnapshot.snapshotHash,
      uiGeneration: writtenUi.generation,
      uiManifestRevision: writtenUi.manifest.revision,
    },
  };
  saveAppliedState(root, applied);
  writeFile(
    root,
    'ui-data/generation.json',
    `${JSON.stringify({
      schemaVersion: 1,
      generation: applied.generation,
      workflow_file: applied.outputs.workflowFile,
      workflow_hash: applied.outputs.workflowHash,
      members_map_hash: applied.outputs.membersMapHash,
    }, null, 2)}\n`,
  );

  return {
    root,
    docker,
    inputs,
    flowDefinition,
    reviewKey,
    trainingKeys,
    trainingManagerKey: trainingKeys.managerKey,
    trainingUiKey: trainingKeys.uiKey,
    installationId,
    applied,
    uiSnapshot,
    uiGeneration: writtenUi.generation,
    memberClient: createMemberClientStub(docker, inputs),
    readInputs: () => loadAndValidateInputs(root),
  };
}

export function updateMemberRole(root, relative, content) {
  writeFile(root, relative, content);
}

export function defaultProbeOptions(extra = {}) {
  const events = [];
  return {
    events,
    probeGateway: async (info) => {
      events.push({ type: 'gateway-probe', ...info });
      if (extra.failGatewayProbe) {
        if (typeof extra.failGatewayProbe === 'function' && extra.failGatewayProbe(info)) throw new Error('fake gateway probe failure');
        if (extra.failGatewayProbe === true) throw new Error('fake gateway probe failure');
      }
    },
    probeUi: async (info) => {
      events.push({ type: 'ui-probe', ...info });
      if (extra.failUiProbe) {
        if (typeof extra.failUiProbe === 'function' && extra.failUiProbe(info)) throw new Error('fake UI probe failure');
        if (extra.failUiProbe === true) throw new Error('fake UI probe failure');
      }
    },
    timeouts: {
      healthMs: 250,
      controlMs: 250,
      drainPollMs: 5,
      gatewayProbeMs: 100,
      uiProbeMs: 100,
      stopTimeoutSeconds: 1,
      ...(extra.timeouts || {}),
    },
    ...extra,
  };
}

export function roleText(root, relative) {
  return fs.readFileSync(path.join(root, relative), 'utf8');
}
