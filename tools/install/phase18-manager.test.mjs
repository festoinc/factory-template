import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

import { createUiServer } from '../../ui/server/app.mjs';
import { loadSnapshot } from '../../ui/server/snapshot.mjs';
import { applyTeam, recoverTeam } from './apply.mjs';
import { parseTeamOptions, planTeam } from './plan.mjs';
import {
  createInstalledFixture,
  createMemberClientStub,
  defaultProbeOptions,
  updateMemberRole,
  writeFile,
} from './phase16-fixtures.mjs';
import {
  compareManagerGeneration,
  exportManagerBundle,
  validateManagerBaseUrl,
} from './manager-export.mjs';
import {
  acquireLock,
  loadAppliedState,
  loadPendingState,
  saveAppliedState,
  savePendingState,
} from './state.mjs';
import {
  isManagedReleasePath,
  verifyReleaseManifest,
} from './source.mjs';
import { writeLiveGenerationInfo } from './outputs.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MANAGER_TOKEN = 'member-secret-token';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function copyGuideDocs(root) {
  for (const file of ['MANAGER.md', 'API.md', 'OPERATOR.md', 'TRAINING.md']) {
    fs.copyFileSync(path.join(REPO_ROOT, file), path.join(root, file));
  }
}

function installFixtureRuntime(root) {
  fs.copyFileSync(path.join(REPO_ROOT, 'manager.sh'), path.join(root, 'manager.sh'));
  fs.chmodSync(path.join(root, 'manager.sh'), 0o755);
  const installDir = path.join(root, 'tools', 'install');
  fs.mkdirSync(installDir, { recursive: true });
  for (const entry of fs.readdirSync(path.join(REPO_ROOT, 'tools', 'install'), { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith('.mjs') && entry.name !== 'package.json' && entry.name !== 'package-lock.json') continue;
    if (entry.name.endsWith('.test.mjs')) continue;
    fs.copyFileSync(path.join(REPO_ROOT, 'tools', 'install', entry.name), path.join(installDir, entry.name));
  }
  fs.symlinkSync(
    path.join(REPO_ROOT, 'tools', 'install', 'node_modules'),
    path.join(installDir, 'node_modules'),
    'dir',
  );
}

function createProjectFixture(t, options = {}) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-phase18-project-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const root = path.join(project, '.factory');
  const fixture = createInstalledFixture(t, { ...options, repoRoot: root });
  installFixtureRuntime(root);
  copyGuideDocs(root);
  writeFile(project, 'AGENTS.md', '# Custom host manager instructions\n\nKeep this host wording.\n');
  writeFile(root, 'keys/ssh_id_rsa', '-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET-SSH\n');
  writeFile(root, 'members/dev/workspace/private.txt', 'member private workspace\n');
  writeFile(root, 'members/dev/data/private.db', 'member private data\n');
  writeFile(root, 'runtime/private-note.txt', 'runtime private state\n');
  return { project, root, ...fixture };
}

function treeSnapshot(root) {
  const out = {};
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full);
      if (entry.isDirectory()) walk(full);
      else if (entry.isSymbolicLink()) out[rel] = `link:${fs.readlinkSync(full)}`;
      else out[rel] = fs.readFileSync(full, 'utf8');
    }
  }
  walk(root);
  return out;
}

function bundleTexts(dir) {
  const out = {};
  function walk(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(dir, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8');
    }
  }
  walk(dir);
  return out;
}

function runManagerCli(root, args, { cwd, env = {} } = {}) {
  return spawnSync('bash', [path.join(root, 'manager.sh'), ...args], {
    cwd: cwd || path.dirname(root),
    encoding: 'utf8',
    env: { ...process.env, DOCKER_HOST: 'unix:///definitely/not/available', ...env },
  });
}

function readManagerMap(root) {
  return YAML.parse(fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8'));
}

async function startMemberMock() {
  const tasks = new Map();
  const byIdempotency = new Map();
  const docs = new Map();
  let nextTask = 1;
  let revisionCounter = 1;
  const seedDoc = (route, kind, filename) => {
    const key = `${route}:${kind}`;
    if (!docs.has(key)) {
      docs.set(key, {
        content: `# ${route} ${kind}\n\nSeeded ${filename}.\n`,
        revision: `r${revisionCounter++}`,
      });
    }
  };
  const send = (res, status, body, headers = {}) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(text);
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const method = (req.method || 'GET').toUpperCase();
    if (url.pathname === '/health') return send(res, 200, { ok: true });
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${MANAGER_TOKEN}`) return send(res, 401, { error: 'unauthorized' });
    if (url.pathname === '/api/v1/tasks' && method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return send(res, 400, { error: 'invalid JSON body' });
      }
      if (!body || typeof body.message !== 'string' || !body.message.trim()) {
        return send(res, 400, { error: 'message is required and must be a non-empty string' });
      }
      const key = body.idempotency_key ?? null;
      if (key && byIdempotency.has(key)) return send(res, 200, tasks.get(byIdempotency.get(key)));
      const id = `tsk_${nextTask++}`;
      const now = new Date().toISOString();
      const task = {
        id,
        message: body.message,
        status: 'queued',
        result: null,
        final_text: null,
        error: null,
        created_at: now,
        started_at: null,
        finished_at: null,
      };
      tasks.set(id, task);
      if (key) byIdempotency.set(key, id);
      setTimeout(() => {
        task.status = 'done';
        task.started_at = new Date().toISOString();
        task.finished_at = new Date().toISOString();
        task.result = { outcome: 'pass', summary: `Done: ${body.message}`, artifacts: ['/workspace/out.txt'] };
        task.final_text = `Completed: ${body.message}`;
      }, 15);
      return send(res, 201, task);
    }
    const waitMatch = /^\/api\/v1\/tasks\/([^/]+)\/wait$/.exec(url.pathname);
    if (waitMatch && method === 'GET') {
      const task = tasks.get(waitMatch[1]);
      if (!task) return send(res, 404, { error: 'task not found' });
      const timeout = Math.min(2, Math.max(0, Number(url.searchParams.get('timeout') || 0.2))) * 1000;
      const deadline = Date.now() + timeout;
      while (!['done', 'failed', 'cancelled', 'interrupted'].includes(task.status) && Date.now() < deadline) {
        await sleep(10);
      }
      return send(res, 200, task);
    }
    const taskMatch = /^\/api\/v1\/tasks\/([^/]+)$/.exec(url.pathname);
    if (taskMatch && method === 'GET') {
      const task = tasks.get(taskMatch[1]);
      return task ? send(res, 200, task) : send(res, 404, { error: 'task not found' });
    }
    const fileMatch = /^\/api\/v1\/files\/(agents-md|project-md|tasks-guide)$/.exec(url.pathname);
    if (fileMatch) {
      const kind = fileMatch[1];
      const route = url.searchParams.get('route') || 'builder';
      const filename = kind === 'agents-md' ? 'AGENTS.md' : kind === 'project-md' ? 'PROJECT.md' : 'how_to_work_with_tasks.md';
      seedDoc(route, kind, filename);
      const entry = docs.get(`${route}:${kind}`);
      if (method === 'GET') {
        res.setHeader('ETag', `"${entry.revision}"`);
        return send(res, 200, { file: kind, filename, content: entry.content, revision: entry.revision }, { ETag: `"${entry.revision}"` });
      }
      if (method === 'PUT') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        let body;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          return send(res, 400, { error: 'invalid JSON body' });
        }
        if (!body || typeof body.content !== 'string' || !body.content.trim()) {
          return send(res, 400, { error: 'content is required and must be a non-empty string' });
        }
        const ifMatch = typeof req.headers['if-match'] === 'string' ? req.headers['if-match'].replace(/^W\//, '').replace(/^"|"$/g, '') : null;
        if (ifMatch && ifMatch !== '*' && ifMatch !== entry.revision) {
          return send(res, 412, { error: 'document revision changed', code: 'revision_mismatch', revision: entry.revision });
        }
        entry.content = body.content;
        entry.revision = `r${revisionCounter++}`;
        res.setHeader('ETag', `"${entry.revision}"`);
        return send(res, 200, { file: kind, filename, content: entry.content, revision: entry.revision }, { ETag: `"${entry.revision}"` });
      }
      return send(res, 405, { error: 'method not allowed' }, { Allow: 'GET, PUT' });
    }
    return send(res, 404, { error: 'not found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function createUiFixtureServer(root, memberUrl) {
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-phase18-ui-dist-'));
  fs.writeFileSync(path.join(distDir, 'index.html'), '<html>ui</html>');
  const snapshot = loadSnapshot(path.join(root, 'ui-data'));
  const poller = {
    getStatusSnapshot() {
      return { lastUpdated: new Date().toISOString(), poll: { intervalMs: 1000 }, members: [] };
    },
  };
  const app = createUiServer({
    snapshot,
    poller,
    distDir,
    uiUser: 'ui-user',
    uiPass: 'ui-pass',
    gatewayUrl: memberUrl,
    memberApiToken: MANAGER_TOKEN,
    generationFile: path.join(root, 'ui-data', 'generation.json'),
    host: '127.0.0.1',
    port: 0,
    logger: { warn() {}, error() {}, info() {} },
  });
  const listening = await app.listen();
  return {
    url: listening.url,
    close: async () => {
      await app.close();
      fs.rmSync(distDir, { recursive: true, force: true });
    },
    distDir,
  };
}

async function proxyRequest(req, res, targetUrl) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const headers = {};
  for (const name of ['authorization', 'content-type', 'if-match', 'accept']) {
    if (req.headers[name] !== undefined) headers[name] = req.headers[name];
  }
  const body = chunks.length > 0 && !['GET', 'HEAD'].includes((req.method || 'GET').toUpperCase())
    ? Buffer.concat(chunks)
    : undefined;
  const upstream = await fetch(targetUrl, {
    method: req.method,
    headers,
    body,
    redirect: 'manual',
  });
  const text = await upstream.text();
  const responseHeaders = { 'Content-Type': upstream.headers.get('content-type') || 'application/json' };
  const etag = upstream.headers.get('etag');
  if (etag) responseHeaders.ETag = etag;
  res.writeHead(upstream.status, responseHeaders);
  res.end(text);
}

async function startGateway(root, { uiUrl, memberUrl, port = 0 }) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/api/manager/generation') {
        await proxyRequest(req, res, `${uiUrl}${url.pathname}`);
        return;
      }
      const routeMatch = /^\/v1\/([a-z0-9-]+)(\/.*)?$/.exec(url.pathname);
      if (routeMatch) {
        const route = routeMatch[1];
        const map = readManagerMap(root);
        if (!map.members || !map.members[route]) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        const suffix = routeMatch[2] || '/';
        const targetPath = suffix === '/health' ? '/health' : suffix === '/' ? '/api/v1' : `/api/v1${suffix}`;
        const target = `${memberUrl}${targetPath}${url.search}`;
        const headers = {};
        for (const name of ['authorization', 'content-type', 'if-match']) {
          if (req.headers[name]) headers[name] = req.headers[name];
        }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = chunks.length > 0 && !['GET', 'HEAD'].includes((req.method || 'GET').toUpperCase())
          ? Buffer.concat(chunks)
          : undefined;
        const upstream = await fetch(target, { method: req.method, headers, body });
        const text = await upstream.text();
        const responseHeaders = { 'Content-Type': upstream.headers.get('content-type') || 'application/json' };
        const etag = upstream.headers.get('etag');
        if (etag) responseHeaders.ETag = etag;
        res.writeHead(upstream.status, responseHeaders);
        res.end(text);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(error.message || error) }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const MANAGER_CHILD_SCRIPT = `
const fs = require('node:fs');
const path = require('node:path');
(async () => {
  const bundle = process.env.MANAGER_BUNDLE;
  const token = process.env.MEMBER_API_TOKEN;
  const manifest = JSON.parse(fs.readFileSync(path.join(bundle, 'manifest.json'), 'utf8'));
  const mapText = fs.readFileSync(path.join(bundle, 'members-map.yaml'), 'utf8');
  const routeMatch = mapText.match(/base_path: \\/v1\\/([a-z0-9-]+)/);
  if (!routeMatch) throw new Error('route not found in manager roster');
  const route = routeMatch[1];
  const base = manifest.base_url;
  const headers = (auth) => ({
    Accept: 'application/json',
    ...(auth === undefined ? { Authorization: 'Bearer ' + token } : auth ? { Authorization: 'Bearer ' + auth } : {}),
  });
  const unauth = await fetch(base + '/api/manager/generation', { headers: headers(null) });
  if (unauth.status !== 401) throw new Error('expected unauthenticated generation 401, got ' + unauth.status);
  const wrong = await fetch(base + '/api/manager/generation', { headers: headers('wrong') });
  if (wrong.status !== 401) throw new Error('expected wrong-token generation 401, got ' + wrong.status);
  const liveResponse = await fetch(base + '/api/manager/generation', { headers: headers() });
  if (!liveResponse.ok) throw new Error('generation request failed: ' + liveResponse.status);
  const live = await liveResponse.json();
  const matches = ['generation', 'workflow_file', 'workflow_hash', 'members_map_hash'].every((key) => live[key] === manifest[key]);
  if (!matches) throw new Error('stale generation: local=' + JSON.stringify(manifest) + ' live=' + JSON.stringify(live));
  const health = await fetch(base + '/v1/' + route + '/health');
  if (health.status !== 200) throw new Error('route health failed: ' + health.status);
  const taskResponse = await fetch(base + '/v1/' + route + '/tasks', {
    method: 'POST',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'Implement the requested change and report evidence.', idempotency_key: 'phase18-child-task' }),
  });
  if (taskResponse.status !== 201 && taskResponse.status !== 200) throw new Error('task create failed: ' + taskResponse.status);
  let task = await taskResponse.json();
  while (!['done', 'failed', 'cancelled', 'interrupted'].includes(task.status)) {
    const waited = await fetch(base + '/v1/' + route + '/tasks/' + task.id + '/wait?timeout=2', { headers: headers() });
    if (!waited.ok) throw new Error('task wait failed: ' + waited.status);
    task = await waited.json();
  }
  const docResponse = await fetch(base + '/v1/' + route + '/files/agents-md', { headers: headers() });
  if (!docResponse.ok) throw new Error('document read failed: ' + docResponse.status);
  const doc = await docResponse.json();
  if (!doc.revision) throw new Error('document read missing revision');
  const staleResponse = await fetch(base + '/v1/' + route + '/files/agents-md', {
    method: 'PUT',
    headers: { ...headers(), 'Content-Type': 'application/json', 'If-Match': '"stale-revision"' },
    body: JSON.stringify({ content: '# Stale write should fail' }),
  });
  if (staleResponse.status !== 412) throw new Error('expected stale revision 412, got ' + staleResponse.status);
  const updatedResponse = await fetch(base + '/v1/' + route + '/files/agents-md', {
    method: 'PUT',
    headers: { ...headers(), 'Content-Type': 'application/json', 'If-Match': '"' + doc.revision + '"' },
    body: JSON.stringify({ content: '# Updated by manager\\n\\nVerified evidence.\\n' }),
  });
  if (!updatedResponse.ok) throw new Error('document update failed: ' + updatedResponse.status);
  const updated = await updatedResponse.json();
  const reread = await fetch(base + '/v1/' + route + '/files/agents-md', { headers: headers() });
  const rereadDoc = await reread.json();
  if (!rereadDoc.content.includes('Updated by manager')) throw new Error('document update did not persist');
  const workflowText = fs.readFileSync(path.join(bundle, manifest.workflow_file), 'utf8');
  process.stdout.write(JSON.stringify({
    generation: live.generation,
    route,
    taskStatus: task.status,
    outcome: task.result && task.result.outcome,
    taskId: task.id,
    docConflict: staleResponse.status,
    docUpdated: updated.revision,
    workflowHasHumanOwner: /owner:\\s*human/.test(workflowText),
    workflowHasHumanGate: /gate:\\s*human/.test(workflowText),
  }));
})().catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error) + '\\n');
  process.exit(1);
});
`;

function runManagerChild({ bundle, cwd, token = MANAGER_TOKEN }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', MANAGER_CHILD_SCRIPT], {
      cwd,
      env: {
        ...process.env,
        FACTORY_HOME: '',
        MANAGER_BUNDLE: bundle,
        MEMBER_API_TOKEN: token,
        DOCKER_HOST: 'unix:///definitely/not/available',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
}

function expectedBundleFiles(workflowFile) {
  return ['API.md', 'MANAGER.md', 'PROJECT.md', 'TRAINING.md', 'how_to_work_with_tasks.md', 'manifest.json', 'members-map.yaml', workflowFile].sort();
}

test('release manifest ships Phase 18 manager export files and docs', () => {
  const release = verifyReleaseManifest(REPO_ROOT);
  const paths = new Set(release.files.map((entry) => entry.path));
  for (const required of [
    'manager.sh',
    'MANAGER.md',
    'TRAINING.md',
    'OPERATOR.md',
    'API.md',
    'tools/install/manager.mjs',
    'tools/install/manager-export.mjs',
  ]) {
    assert.equal(paths.has(required), true, `release manifest missing ${required}`);
    assert.equal(isManagedReleasePath(required), true, `${required} must be managed`);
  }
  assert.equal(isManagedReleasePath('.env'), false);
  assert.equal(isManagedReleasePath('AGENTS.md'), false);
  assert.equal(isManagedReleasePath('members/dev/data/private.db'), false);
});

test('manager prompts check the current route before loading the separate training workflow', () => {
  for (const file of ['MANAGER.md', 'templates/manager-AGENTS.md']) {
    const prompt = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    assert.match(prompt, /GET \/v1\/<route>\/training/);
    assert.match(prompt, /Only if `enabled: true`.*TRAINING\.md/);
    assert.match(prompt, /If disabled, verify the task normally without loading the guide/);
    assert.doesNotMatch(prompt, /TRAINING_MANAGER_KEY|X-Training-Manager-Key|\/tasks\/<task_id>\/review|no_change/);
  }
  const guide = fs.readFileSync(path.join(REPO_ROOT, 'TRAINING.md'), 'utf8');
  assert.match(guide, /POST \/v1\/<route>\/tasks\/<task_id>\/review/);
  assert.match(guide, /no_change/);
  assert.match(guide, /X-Training-Manager-Key/);
});

test('export upgrades a verified v1 bundle and refuses a v2 bundle missing the training guide', async (t) => {
  const { root } = createProjectFixture(t);
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-training-export-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const output = path.join(parent, 'bundle');
  const refresh = () => exportManagerBundle({ repoRoot: root, output });
  await refresh();
  const manifestPath = path.join(output, 'manifest.json');
  const guidePath = path.join(output, 'TRAINING.md');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.schemaVersion, 2);
  fs.rmSync(guidePath);
  manifest.files = manifest.files.filter(entry => entry.path !== 'TRAINING.md');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  await assert.rejects(refresh(), /invalid|verified prior manager bundle/);
  assert.equal(fs.existsSync(guidePath), false);
  manifest.schemaVersion = 1;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  await refresh();
  const updated = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(updated.schemaVersion, 2);
  assert.equal(fs.readFileSync(guidePath, 'utf8'), fs.readFileSync(path.join(root, 'TRAINING.md'), 'utf8'));
  fs.appendFileSync(guidePath, 'local edit');
  await assert.rejects(refresh(), /verified prior manager bundle|hash|size/);
  assert.ok(fs.readFileSync(guidePath, 'utf8').endsWith('local edit'));
});

test('separate manager directory authenticates through gateway, submits a task, inspects result and edits a document; local default URL flow repeats', async (t) => {
  const fixture = createProjectFixture(t);
  const { root, project } = fixture;
  const hostMapBefore = fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8');
  const hostInstructionsBefore = fs.readFileSync(path.join(project, 'AGENTS.md'), 'utf8');
  const hostWorkflowBefore = fs.readFileSync(path.join(root, 'workflows/generation-1.yaml'), 'utf8');
  const managerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-phase18-manager-'));
  const localManagerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-phase18-local-manager-'));
  t.after(() => {
    fs.rmSync(managerDir, { recursive: true, force: true });
    fs.rmSync(localManagerDir, { recursive: true, force: true });
  });
  writeFile(managerDir, 'AGENTS.md', '# Custom separate manager instructions\n\nDo not overwrite.\n');
  writeFile(localManagerDir, 'AGENTS.md', '# Local custom manager instructions\n\nKeep.\n');

  const member = await startMemberMock();
  const ui = await createUiFixtureServer(root, member.url);
  const gateway = await startGateway(root, { uiUrl: ui.url, memberUrl: member.url });
  t.after(async () => {
    await gateway.close();
    await ui.close();
    await member.close();
  });

  const remoteBundle = path.join(managerDir, 'manager-bundle');
  const remoteExport = runManagerCli(root, [
    'export',
    '--base-url', gateway.url,
    '--output', remoteBundle,
  ], { cwd: managerDir });
  assert.equal(remoteExport.status, 0, `${remoteExport.stdout}${remoteExport.stderr}`);
  assert.match(remoteExport.stdout, /Exported generation 1/);
  assert.match(remoteExport.stdout, /Keep the customized manager AGENTS\.md outside/);
  assert.match(remoteExport.stdout, /api\/manager\/generation/);

  const remoteFiles = Object.keys(bundleTexts(remoteBundle)).sort();
  assert.deepEqual(remoteFiles, expectedBundleFiles('workflows/generation-1.yaml'));
  const manifest = JSON.parse(fs.readFileSync(path.join(remoteBundle, 'manifest.json'), 'utf8'));
  assert.equal(manifest.generation, 1);
  assert.equal(manifest.base_url, gateway.url);
  assert.equal(manifest.workflow_file, 'workflows/generation-1.yaml');
  assert.equal(manifest.files.length, 7);
  const managerMap = YAML.parse(fs.readFileSync(path.join(remoteBundle, 'members-map.yaml'), 'utf8'));
  assert.equal(managerMap.gateway.base_url, gateway.url);
  assert.equal(managerMap.workflow_file, 'workflows/generation-1.yaml');
  assert.deepEqual(Object.keys(managerMap.members).sort(), ['dev', 'qa']);
  assert.equal(managerMap.members.dev.instruction_file, undefined);
  assert.equal(managerMap.members.dev.docker_name, undefined);

  // Secret/path exclusion and host/manager instruction preservation.
  const bundleBlob = Object.values(bundleTexts(remoteBundle)).join('\n');
  for (const forbidden of [
    'provider-secret-value',
    'member-secret-token',
    'test-pass',
    fixture.reviewKey,
    'SECRET-SSH',
    'member private workspace',
    'member private data',
    'runtime private state',
    'roles/dev.md',
    '/etc/',
  ]) {
    assert.ok(!bundleBlob.includes(forbidden), `manager bundle leaked ${forbidden}`);
  }
  assert.equal(fs.readFileSync(path.join(root, 'members-map.yaml'), 'utf8'), hostMapBefore);
  assert.equal(fs.readFileSync(path.join(project, 'AGENTS.md'), 'utf8'), hostInstructionsBefore);
  assert.equal(fs.readFileSync(path.join(root, 'workflows/generation-1.yaml'), 'utf8'), hostWorkflowBefore);
  assert.equal(fs.readFileSync(path.join(managerDir, 'AGENTS.md'), 'utf8'), '# Custom separate manager instructions\n\nDo not overwrite.\n');

  // Authenticated interaction from a separate directory with no factory home/Docker.
  const child = await runManagerChild({ bundle: remoteBundle, cwd: managerDir });
  assert.equal(child.status, 0, `${child.stdout}${child.stderr}`);
  const childResult = JSON.parse(child.stdout);
  assert.equal(childResult.generation, 1);
  assert.equal(childResult.taskStatus, 'done');
  assert.equal(childResult.outcome, 'pass');
  assert.equal(childResult.docConflict, 412);
  assert.ok(childResult.docUpdated);
  assert.equal(fs.existsSync(path.join(managerDir, '.factory-home')), false);

  // Manager endpoint rejects wrong methods and accepts only the shared bearer token.
  const postGeneration = await fetch(`${gateway.url}/api/manager/generation`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${MANAGER_TOKEN}` },
  });
  assert.equal(postGeneration.status, 405);
  const basicGeneration = await fetch(`${gateway.url}/api/manager/generation`, {
    headers: { Authorization: `Basic ${Buffer.from('ui-user:ui-pass').toString('base64')}` },
  });
  assert.equal(basicGeneration.status, 401);

  // Repeat with the default loopback URL (no --base-url) on port 9000.
  await gateway.close();
  const localGateway = await startGateway(root, { uiUrl: ui.url, memberUrl: member.url, port: 9000 });
  t.after(() => localGateway.close());
  const localBundle = path.join(localManagerDir, 'manager-bundle');
  const localExport = runManagerCli(root, ['export', '--output', localBundle], { cwd: localManagerDir });
  assert.equal(localExport.status, 0, `${localExport.stdout}${localExport.stderr}`);
  const localManifest = JSON.parse(fs.readFileSync(path.join(localBundle, 'manifest.json'), 'utf8'));
  assert.equal(localManifest.base_url, 'http://127.0.0.1:9000');
  const localMap = YAML.parse(fs.readFileSync(path.join(localBundle, 'members-map.yaml'), 'utf8'));
  assert.equal(localMap.gateway.base_url, 'http://127.0.0.1:9000');
  const localChild = await runManagerChild({ bundle: localBundle, cwd: localManagerDir });
  assert.equal(localChild.status, 0, `${localChild.stdout}${localChild.stderr}`);
  const localResult = JSON.parse(localChild.stdout);
  assert.equal(localResult.generation, 1);
  assert.equal(localResult.taskStatus, 'done');
  assert.equal(localResult.docConflict, 412);
  assert.equal(fs.readFileSync(path.join(localManagerDir, 'AGENTS.md'), 'utf8'), '# Local custom manager instructions\n\nKeep.\n');
});

test('route replacement and new workflow halt stale delegation, refreshed bundle uses new route and human gates', async (t) => {
  const fixture = createProjectFixture(t, {
    flowYaml: `name: initial-flow\ndescription: Initial\nstages:\n  - id: build\n    name: Build\n    owner: member\n    member: dev\n    gate: auto\n    next: review\n    on_failure: stop\n  - id: review\n    name: Review\n    owner: member\n    member: qa\n    gate: human\n    next: done\n    on_failure: stop\n`,
  });
  const { root } = fixture;
  const member = await startMemberMock();
  const ui = await createUiFixtureServer(root, member.url);
  const gateway = await startGateway(root, { uiUrl: ui.url, memberUrl: member.url });
  t.after(async () => {
    await gateway.close();
    await ui.close();
    await member.close();
  });
  const managerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-phase18-flow-manager-'));
  t.after(() => fs.rmSync(managerDir, { recursive: true, force: true }));
  const bundle = path.join(managerDir, 'manager-bundle');
  writeFile(managerDir, 'AGENTS.md', '# Custom flow manager instructions\n');
  const first = runManagerCli(root, ['export', '--base-url', gateway.url, '--output', bundle], { cwd: managerDir });
  assert.equal(first.status, 0, `${first.stdout}${first.stderr}`);
  const oldManifest = JSON.parse(fs.readFileSync(path.join(bundle, 'manifest.json'), 'utf8'));

  // Replace dev with builder and update the workflow to include a human-owned stage.
  updateMemberRole(root, 'roles/builder.md', '# Builder\n\nBuild carefully.\n');
  const configPath = path.join(root, 'global_config.yaml');
  const oldConfig = fs.readFileSync(configPath, 'utf8');
  fs.writeFileSync(
    configPath,
    oldConfig.replace(
      /  dev:\n    model: claude-sonnet-4-6\n    instruction_file: roles\/dev\.md\n/,
      '  builder:\n    model: claude-sonnet-4-6\n    instruction_file: roles/builder.md\n',
    ),
  );
  fs.writeFileSync(
    path.join(root, 'flow.yaml'),
    `name: new-workflow\ndescription: New route workflow\nstages:\n  - id: build\n    name: Build\n    owner: member\n    member: builder\n    gate: auto\n    next: approval\n    on_failure: stop\n  - id: approval\n    name: Human approval\n    owner: human\n    gate: human\n    next: done\n    on_failure: stop\n`,
  );
  const client = createMemberClientStub(fixture.docker, fixture.readInputs());
  const plan = await planTeam({ repoRoot: root, docker: fixture.docker, memberClient: client, options: parseTeamOptions([]) });
  assert.equal(plan.ok, true, JSON.stringify(plan.blockers));
  const applied = await applyTeam({
    repoRoot: root,
    docker: fixture.docker,
    memberClient: client,
    options: defaultProbeOptions(),
  });
  assert.equal(applied.exitCode, 0, applied.lines.join('\n'));
  assert.match(applied.lines.join('\n'), /refresh any exported bundle/);
  assert.match(applied.lines.join('\n'), /api\/manager\/generation/);
  assert.equal(loadAppliedState(root).generation, 2);

  const liveResponse = await fetch(`${gateway.url}/api/manager/generation`, {
    headers: { Authorization: `Bearer ${MANAGER_TOKEN}` },
  });
  assert.equal(liveResponse.status, 200);
  const live = await liveResponse.json();
  assert.equal(live.generation, 2);
  const compareStale = compareManagerGeneration(oldManifest, live);
  assert.equal(compareStale.ok, false);
  assert.ok(compareStale.mismatches.includes('generation'));
  assert.ok(compareStale.mismatches.includes('workflow_hash') || compareStale.mismatches.includes('workflow_file'));
  assert.ok(compareStale.mismatches.includes('members_map_hash'));
  // Old delegated route is gone; stale manager must not delegate from old bundle.
  const oldRoute = await fetch(`${gateway.url}/v1/dev/health`);
  assert.equal(oldRoute.status, 404);
  const newRoute = await fetch(`${gateway.url}/v1/builder/health`);
  assert.equal(newRoute.status, 200);
  const staleChild = await runManagerChild({ bundle, cwd: managerDir });
  assert.notEqual(staleChild.status, 0);
  assert.match(staleChild.stderr, /stale generation/);

  // Refresh bundle into the existing output; customized AGENTS.md remains outside.
  const refresh = runManagerCli(root, ['export', '--base-url', gateway.url, '--output', bundle], { cwd: managerDir });
  assert.equal(refresh.status, 0, `${refresh.stdout}${refresh.stderr}`);
  const freshManifest = JSON.parse(fs.readFileSync(path.join(bundle, 'manifest.json'), 'utf8'));
  assert.equal(freshManifest.generation, 2);
  assert.equal(freshManifest.workflow_file, 'workflows/generation-2.yaml');
  const freshMap = YAML.parse(fs.readFileSync(path.join(bundle, 'members-map.yaml'), 'utf8'));
  assert.deepEqual(Object.keys(freshMap.members).sort(), ['builder', 'qa']);
  assert.equal(freshMap.members.dev, undefined);
  const freshWorkflow = YAML.parse(fs.readFileSync(path.join(bundle, freshManifest.workflow_file), 'utf8'));
  assert.equal(freshWorkflow.name, 'new-workflow');
  const approval = freshWorkflow.stages.find((stage) => stage.id === 'approval');
  assert.equal(approval.owner, 'human');
  assert.equal(approval.gate, 'human');
  assert.equal(approval.member, undefined);
  assert.equal(compareManagerGeneration(freshManifest, live).ok, true);
  assert.equal(fs.readFileSync(path.join(managerDir, 'AGENTS.md'), 'utf8'), '# Custom flow manager instructions\n');
  const refreshedChild = await runManagerChild({ bundle, cwd: managerDir });
  assert.equal(refreshedChild.status, 0, `${refreshedChild.stdout}${refreshedChild.stderr}`);
  const refreshedResult = JSON.parse(refreshedChild.stdout);
  assert.equal(refreshedResult.generation, 2);
  assert.equal(refreshedResult.route, 'builder');
  assert.equal(refreshedResult.workflowHasHumanOwner, true);
  assert.equal(refreshedResult.workflowHasHumanGate, true);
});

test('export rejects invalid URLs, symlinks, mixed generations, pending operations and concurrent apply', async (t) => {
  const fixture = createProjectFixture(t);
  const { root } = fixture;
  const managerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-phase18-invalid-'));
  t.after(() => fs.rmSync(managerDir, { recursive: true, force: true }));
  const output = path.join(managerDir, 'bundle');

  // Invalid base URLs.
  assert.equal(validateManagerBaseUrl(undefined), 'http://127.0.0.1:9000');
  assert.equal(validateManagerBaseUrl('https://factory.example.org/'), 'https://factory.example.org');
  assert.equal(validateManagerBaseUrl('http://127.0.0.1:9000/'), 'http://127.0.0.1:9000');
  for (const bad of [
    'http://factory.example.org',
    'https://user:pass@factory.example.org',
    'https://user@factory.example.org',
    'https://factory.example.org/path?query=1',
    'https://factory.example.org/path#fragment',
    'https://factory.example.org?x=1',
    'https://factory.example.org#frag',
    'ftp://factory.example.org',
    'not-a-url',
    '',
  ]) {
    assert.throws(() => validateManagerBaseUrl(bad), /base-url|URL/i, bad);
  }
  const invalidCli = runManagerCli(root, ['export', '--base-url', 'http://factory.example.org', '--output', output], { cwd: managerDir });
  assert.equal(invalidCli.status, 2);
  assert.equal(fs.existsSync(output), false);

  // Export a baseline bundle first.
  const ok = runManagerCli(root, ['export', '--base-url', 'https://factory.example.org', '--output', output], { cwd: managerDir });
  assert.equal(ok.status, 0, `${ok.stdout}${ok.stderr}`);
  const before = treeSnapshot(output);

  // Source symlink (pointing at secrets) is refused and old output is untouched.
  const apiPath = path.join(root, 'API.md');
  const apiOriginal = fs.readFileSync(apiPath, 'utf8');
  fs.rmSync(apiPath);
  fs.symlinkSync(path.join(root, '.env'), apiPath);
  const symlinkSource = runManagerCli(root, ['export', '--base-url', 'https://factory.example.org', '--output', output], { cwd: managerDir });
  assert.equal(symlinkSource.status, 2);
  assert.match(symlinkSource.stderr, /symbolic link|safe regular file/i);
  assert.deepEqual(treeSnapshot(output), before);
  fs.rmSync(apiPath);
  fs.writeFileSync(apiPath, apiOriginal);

  // Output symlink and output directory containing customized AGENTS.md are refused.
  const symlinkOut = path.join(managerDir, 'symlink-output');
  fs.symlinkSync(managerDir, symlinkOut);
  const symlinkResult = runManagerCli(root, ['export', '--base-url', 'https://factory.example.org', '--output', symlinkOut], { cwd: managerDir });
  assert.equal(symlinkResult.status, 2);
  assert.match(symlinkResult.stderr, /symbolic link/i);
  const agentsOut = path.join(managerDir, 'agents-bundle');
  fs.mkdirSync(agentsOut);
  fs.writeFileSync(path.join(agentsOut, 'AGENTS.md'), '# Keep me\n');
  const agentsResult = runManagerCli(root, ['export', '--base-url', 'https://factory.example.org', '--output', agentsOut], { cwd: managerDir });
  assert.equal(agentsResult.status, 2);
  assert.match(agentsResult.stderr, /AGENTS\.md/);
  assert.equal(fs.readFileSync(path.join(agentsOut, 'AGENTS.md'), 'utf8'), '# Keep me\n');

  // Mixed generation: map changed without applied state update.
  const mapPath = path.join(root, 'members-map.yaml');
  const mapOriginal = fs.readFileSync(mapPath, 'utf8');
  fs.writeFileSync(mapPath, `${mapOriginal}\n# tampered\n`);
  const mixed = runManagerCli(root, ['export', '--base-url', 'https://factory.example.org', '--output', output], { cwd: managerDir });
  assert.equal(mixed.status, 2);
  assert.match(mixed.stderr, /hash does not match|mixed|generation/i);
  assert.deepEqual(treeSnapshot(output), before);
  fs.writeFileSync(mapPath, mapOriginal);

  // Pending operation journal blocks export.
  savePendingState(root, {
    schemaVersion: 1,
    operationId: 'op-phase18-pending',
    phase: 'preflight',
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    expected: {},
    affectedRoutes: [],
    actions: [],
    rollback: {},
  });
  const pendingResult = runManagerCli(root, ['export', '--base-url', 'https://factory.example.org', '--output', output], { cwd: managerDir });
  assert.equal(pendingResult.status, 2);
  assert.match(pendingResult.stderr, /pending/i);
  assert.deepEqual(treeSnapshot(output), before);
  fs.rmSync(path.join(root, 'runtime/pending.json'), { force: true });

  // Interrupted export (failing before atomic exchange) leaves old bundle and no staging dirs.
  await assert.rejects(
    () => exportManagerBundle({
      repoRoot: root,
      baseUrl: 'https://factory.example.org',
      output,
      cwd: managerDir,
      hooks: {
        async beforePublish({ stageDir }) {
          assert.ok(fs.existsSync(path.join(stageDir, 'manifest.json')));
          throw new Error('simulated interruption during export');
        },
      },
    }),
    /simulated interruption/,
  );
  assert.deepEqual(treeSnapshot(output), before);
  assert.equal(
    fs.readdirSync(managerDir).filter((name) => name.startsWith('.bundle.stage-') || name.startsWith('.bundle.backup-')).length,
    0,
  );
  assert.equal(fs.existsSync(path.join(root, 'runtime/install.lock')), false);
  // Unrelated sibling directories that merely share a prefix must never be
  // renamed, removed or treated as stale staging/backup artifacts.
  writeFile(managerDir, '.bundle.stage-user/keep.txt', 'unrelated stage sibling\n');
  writeFile(managerDir, '.bundle.backup-user/keep.txt', 'unrelated backup sibling\n');
  const afterInterrupt = runManagerCli(root, ['export', '--base-url', 'https://factory.example.org', '--output', output], { cwd: managerDir });
  assert.equal(afterInterrupt.status, 0, `${afterInterrupt.stdout}${afterInterrupt.stderr}`);
  assert.equal(fs.readFileSync(path.join(managerDir, '.bundle.stage-user/keep.txt'), 'utf8'), 'unrelated stage sibling\n');
  assert.equal(fs.readFileSync(path.join(managerDir, '.bundle.backup-user/keep.txt'), 'utf8'), 'unrelated backup sibling\n');
  // Interruption after the atomic exchange leaves the complete new bundle (never
  // a missing output window) and cleans up only this invocation's exact stage dir.
  const afterExchangeError = await (async () => {
    try {
      await exportManagerBundle({
        repoRoot: root,
        baseUrl: 'https://factory.example.org',
        output,
        cwd: managerDir,
        hooks: {
          async afterExchange({ target, stageDir }) {
            assert.ok(fs.existsSync(path.join(target, 'manifest.json')));
            assert.ok(stageDir && fs.existsSync(stageDir));
            throw new Error('simulated interruption after atomic exchange');
          },
        },
      });
    } catch (error) {
      return error;
    }
    return null;
  })();
  assert.match(afterExchangeError?.message || '', /after atomic exchange/);
  assert.equal(fs.existsSync(path.join(output, 'manifest.json')), true);
  assert.equal(
    fs.readdirSync(managerDir).filter((name) => name.startsWith('.bundle.stage-') && name !== '.bundle.stage-user').length,
    0,
  );
  const refreshedBaseline = treeSnapshot(output);

  // Held writer lock (simulating a concurrent operation) blocks export.
  const lock = acquireLock(root, { owner: 'team.sh apply', operationId: 'op-phase18-concurrent', command: 'apply' });
  const lockedResult = runManagerCli(root, ['export', '--base-url', 'https://factory.example.org', '--output', output], { cwd: managerDir });
  assert.equal(lockedResult.status, 2);
  assert.match(lockedResult.stderr, /lock/i);
  assert.deepEqual(treeSnapshot(output), refreshedBaseline);
  lock.release();

  // Real concurrent apply: export sees the apply writer lock, then apply completes.
  const concurrentFixture = createProjectFixture(t);
  const concurrentOutput = path.join(managerDir, 'concurrent-bundle');
  updateMemberRole(concurrentFixture.root, 'roles/qa.md', '# QA\n\nConcurrent change.\n');
  let releaseHook;
  let hookReached;
  const reached = new Promise((resolve) => { hookReached = resolve; });
  const gate = new Promise((resolve) => { releaseHook = resolve; });
  const applyPromise = applyTeam({
    repoRoot: concurrentFixture.root,
    docker: concurrentFixture.docker,
    memberClient: createMemberClientStub(concurrentFixture.docker, concurrentFixture.readInputs()),
    options: defaultProbeOptions(),
    hooks: {
      async afterJournal({ phase }) {
        if (phase === 'preflight') {
          hookReached();
          await gate;
        }
      },
    },
  });
  await reached;
  assert.equal(fs.existsSync(path.join(concurrentFixture.root, 'runtime/install.lock')), true);
  const duringApply = runManagerCli(concurrentFixture.root, ['export', '--base-url', 'https://factory.example.org', '--output', concurrentOutput], { cwd: managerDir });
  assert.equal(duringApply.status, 2);
  assert.match(duringApply.stderr, /lock|pending/i);
  assert.equal(fs.existsSync(concurrentOutput), false);
  releaseHook();
  const applyResult = await applyPromise;
  assert.equal(applyResult.exitCode, 0, applyResult.lines.join('\n'));
  assert.equal(loadPendingState(concurrentFixture.root), null);
  const afterApply = runManagerCli(concurrentFixture.root, ['export', '--base-url', 'https://factory.example.org', '--output', concurrentOutput], { cwd: managerDir });
  assert.equal(afterApply.status, 0, `${afterApply.stdout}${afterApply.stderr}`);
  const afterApplyManifest = JSON.parse(fs.readFileSync(path.join(concurrentOutput, 'manifest.json'), 'utf8'));
  assert.equal(afterApplyManifest.generation, 2);
});

test('export refuses unsafe output locations, tampered prior bundles, symlink ancestors and preserves unrelated directories', async (t) => {
  const fixture = createProjectFixture(t);
  const { project, root } = fixture;
  const managerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-phase18-safety-'));
  t.after(() => fs.rmSync(managerDir, { recursive: true, force: true }));
  const baseBundle = path.join(managerDir, 'base-bundle');
  const first = runManagerCli(root, ['export', '--base-url', 'https://factory.example.org', '--output', baseBundle], { cwd: managerDir });
  assert.equal(first.status, 0, `${first.stdout}${first.stderr}`);

  // Unrelated non-empty directories are refused and preserved byte-for-byte.
  const unrelated = path.join(managerDir, 'unrelated');
  fs.mkdirSync(unrelated);
  fs.writeFileSync(path.join(unrelated, 'keep.txt'), 'do not delete\\n');
  const unrelatedResult = runManagerCli(root, ['export', '--base-url', 'https://factory.example.org', '--output', unrelated], { cwd: managerDir });
  assert.equal(unrelatedResult.status, 2);
  assert.match(unrelatedResult.stderr, /not a verified prior manager bundle|Refusing to replace/i);
  assert.equal(fs.readFileSync(path.join(unrelated, 'keep.txt'), 'utf8'), 'do not delete\\n');

  // Outputs containing the factory home (ancestors) are refused.
  const ancestorResult = runManagerCli(root, ['export', '--base-url', 'https://factory.example.org', '--output', project], { cwd: managerDir });
  assert.equal(ancestorResult.status, 2);
  assert.match(ancestorResult.stderr, /contain the factory home|outside the factory home/i);
  assert.equal(fs.existsSync(path.join(project, '.factory', 'members-map.yaml')), true);
  assert.equal(fs.readFileSync(path.join(project, 'AGENTS.md'), 'utf8'), '# Custom host manager instructions\n\nKeep this host wording.\n');

  // Symlinked ancestors are refused even when the remaining nested output path is missing.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-phase18-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const linkAncestor = path.join(managerDir, 'linked-parent');
  fs.symlinkSync(outside, linkAncestor);
  const nestedLinked = path.join(linkAncestor, 'missing', 'deeper', 'bundle');
  const linkedResult = runManagerCli(root, ['export', '--base-url', 'https://factory.example.org', '--output', nestedLinked], { cwd: managerDir });
  assert.equal(linkedResult.status, 2);
  assert.match(linkedResult.stderr, /symbolic link path component/i);
  assert.equal(fs.existsSync(path.join(outside, 'missing')), false);

  // Prior bundle verification: extra, edited, missing, symlinked or manifest-tampered bundles are refused untouched.
  const cases = [
    {
      name: 'extra-file',
      mutate(dir) { fs.writeFileSync(path.join(dir, 'extra.txt'), 'unexpected\\n'); },
      check(dir) { assert.equal(fs.readFileSync(path.join(dir, 'extra.txt'), 'utf8'), 'unexpected\\n'); },
    },
    {
      name: 'edited-file',
      mutate(dir) { fs.writeFileSync(path.join(dir, 'PROJECT.md'), '# Tampered project\\n'); },
      check(dir) { assert.equal(fs.readFileSync(path.join(dir, 'PROJECT.md'), 'utf8'), '# Tampered project\\n'); },
    },
    {
      name: 'missing-file',
      mutate(dir) { fs.rmSync(path.join(dir, 'API.md')); },
      check(dir) { assert.equal(fs.existsSync(path.join(dir, 'API.md')), false); },
    },
    {
      name: 'symlink-file',
      mutate(dir) {
        fs.rmSync(path.join(dir, 'API.md'));
        fs.symlinkSync(path.join(root, 'API.md'), path.join(dir, 'API.md'));
      },
      check(dir) { assert.equal(fs.lstatSync(path.join(dir, 'API.md')).isSymbolicLink(), true); },
    },
    {
      name: 'manifest-tampered',
      mutate(dir) {
        const manifestPath = path.join(dir, 'manifest.json');
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        manifest.files[0].sha256 = 'f'.repeat(64);
        fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      },
      check(dir) { assert.match(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'), /f{64}/); },
    },
  ];
  for (const entry of cases) {
    const target = path.join(managerDir, `tampered-${entry.name}`);
    fs.cpSync(baseBundle, target, { recursive: true });
    entry.mutate(target);
    const beforeTampered = treeSnapshot(target);
    const result = runManagerCli(root, ['export', '--base-url', 'https://factory.example.org', '--output', target], { cwd: managerDir });
    assert.equal(result.status, 2, `${entry.name}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /verified prior manager bundle|symlink|hash|missing|unexpected|invalid/i, entry.name);
    assert.deepEqual(treeSnapshot(target), beforeTampered, `${entry.name} must remain untouched`);
    entry.check(target);
  }

  // Existing empty directory is a permitted target; new output and refreshed
  // bundles use private directory/file permissions.
  const emptyTarget = path.join(managerDir, 'empty-target');
  fs.mkdirSync(emptyTarget);
  const emptyExport = runManagerCli(root, ['export', '--base-url', 'https://factory.example.org', '--output', emptyTarget], { cwd: managerDir });
  assert.equal(emptyExport.status, 0, `${emptyExport.stdout}${emptyExport.stderr}`);
  for (const dir of [emptyTarget, path.join(emptyTarget, 'workflows')]) {
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700, `${dir} mode`);
  }
  for (const file of expectedBundleFiles('workflows/generation-1.yaml')) {
    assert.equal(fs.statSync(path.join(emptyTarget, file)).mode & 0o777, 0o600, `${file} mode`);
  }
  // Files are intact and match every manifest hash.
  const manifest = JSON.parse(fs.readFileSync(path.join(emptyTarget, 'manifest.json'), 'utf8'));
  for (const entry of manifest.files) {
    const buffer = fs.readFileSync(path.join(emptyTarget, ...entry.path.split('/')));
    assert.equal(buffer.length, entry.bytes);
    assert.equal(crypto.createHash('sha256').update(buffer).digest('hex'), entry.sha256);
  }
});


async function fetchGeneration(uiUrl) {
  const response = await fetch(`${uiUrl}/api/manager/generation`, {
    headers: { Authorization: `Bearer ${MANAGER_TOKEN}` },
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: response.status, json, text };
}

test('authenticated generation endpoint is 503 during cutover, advertises only committed state, and restores on rollback/recovery', async (t) => {
  // Normal cutover: old metadata is invalidated once the rollback journal exists, then gen 2 is advertised only after commit.
  {
    const fixture = createProjectFixture(t);
    const ui = await createUiFixtureServer(fixture.root, 'http://127.0.0.1:1');
    t.after(() => ui.close());
    assert.equal((await fetchGeneration(ui.url)).status, 200);
    assert.equal((await fetchGeneration(ui.url)).json.generation, 1);
    updateMemberRole(fixture.root, 'roles/qa.md', '# QA\n\nCutover verification role.\n');
    let publishStatus = null;
    let preflightStatus = null;
    const result = await applyTeam({
      repoRoot: fixture.root,
      docker: fixture.docker,
      memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
      options: defaultProbeOptions(),
      hooks: {
        async afterJournal({ phase }) {
          if (phase === 'preflight') preflightStatus = (await fetchGeneration(ui.url)).status;
          if (phase === 'publish') publishStatus = (await fetchGeneration(ui.url)).status;
        },
      },
    });
    assert.equal(result.exitCode, 0, result.lines.join('\n'));
    assert.equal(preflightStatus, 503);
    assert.equal(publishStatus, 503);
    const committed = await fetchGeneration(ui.url);
    assert.equal(committed.status, 200);
    assert.equal(committed.json.generation, 2);
    assert.equal(committed.json.workflow_file, 'workflows/generation-2.yaml');
  }

  // Pre-commit failure rolls back both published outputs and live generation metadata.
  {
    const fixture = createProjectFixture(t);
    const ui = await createUiFixtureServer(fixture.root, 'http://127.0.0.1:1');
    t.after(() => ui.close());
    updateMemberRole(fixture.root, 'roles/qa.md', '# QA\n\nPrecommit failure role.\n');
    let publishStatus = null;
    const result = await applyTeam({
      repoRoot: fixture.root,
      docker: fixture.docker,
      memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
      options: defaultProbeOptions(),
      hooks: {
        async afterJournal({ phase }) {
          if (phase === 'publish') {
            publishStatus = (await fetchGeneration(ui.url)).status;
            throw new Error('simulated pre-commit metadata failure');
          }
        },
      },
    });
    assert.equal(result.exitCode, 1, result.lines.join('\n'));
    assert.equal(publishStatus, 503);
    assert.equal(loadAppliedState(fixture.root).generation, 1);
    assert.equal(loadPendingState(fixture.root), null);
    const restored = await fetchGeneration(ui.url);
    assert.equal(restored.status, 200);
    assert.equal(restored.json.generation, 1);
  }

  // Pre-commit interruption leaves pending state and 503; recovery restores old metadata.
  {
    const fixture = createProjectFixture(t);
    const ui = await createUiFixtureServer(fixture.root, 'http://127.0.0.1:1');
    t.after(() => ui.close());
    updateMemberRole(fixture.root, 'roles/qa.md', '# QA\n\nPrecommit interruption role.\n');
    const result = await applyTeam({
      repoRoot: fixture.root,
      docker: fixture.docker,
      memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
      options: defaultProbeOptions(),
      hooks: {
        async afterJournal({ phase }) {
          if (phase === 'publish') {
            const error = new Error('simulated pre-commit crash');
            error.simulateCrash = true;
            throw error;
          }
        },
      },
    });
    assert.equal(result.exitCode, 3, result.lines.join('\n'));
    assert.ok(loadPendingState(fixture.root));
    assert.equal((await fetchGeneration(ui.url)).status, 503);
    const recovered = await recoverTeam({
      repoRoot: fixture.root,
      docker: fixture.docker,
      memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
      options: defaultProbeOptions(),
    });
    assert.equal(recovered.exitCode, 0, recovered.lines.join('\n'));
    assert.equal(loadPendingState(fixture.root), null);
    const restored = await fetchGeneration(ui.url);
    assert.equal(restored.status, 200);
    assert.equal(restored.json.generation, 1);
  }

  // Post-commit interruption keeps the committed generation advertised; recovery finishes cleanup.
  {
    const fixture = createProjectFixture(t);
    const ui = await createUiFixtureServer(fixture.root, 'http://127.0.0.1:1');
    t.after(() => ui.close());
    updateMemberRole(fixture.root, 'roles/qa.md', '# QA\n\nPostcommit interruption role.\n');
    const result = await applyTeam({
      repoRoot: fixture.root,
      docker: fixture.docker,
      memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
      options: defaultProbeOptions(),
      hooks: {
        async afterJournal({ phase }) {
          if (phase === 'committed') {
            const error = new Error('simulated post-commit crash');
            error.simulateCrash = true;
            throw error;
          }
        },
      },
    });
    assert.equal(result.exitCode, 3, result.lines.join('\n'));
    assert.ok(loadPendingState(fixture.root));
    assert.equal(loadAppliedState(fixture.root).generation, 2);
    const committed = await fetchGeneration(ui.url);
    assert.equal(committed.status, 200);
    assert.equal(committed.json.generation, 2);
    const recovered = await recoverTeam({
      repoRoot: fixture.root,
      docker: fixture.docker,
      memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
      options: defaultProbeOptions(),
    });
    assert.equal(recovered.exitCode, 0, recovered.lines.join('\n'));
    assert.equal(loadPendingState(fixture.root), null);
    assert.equal((await fetchGeneration(ui.url)).json.generation, 2);
  }

  // Post-commit metadata write failure is recoverable committed state, never rolled back.
  {
    const fixture = createProjectFixture(t);
    const ui = await createUiFixtureServer(fixture.root, 'http://127.0.0.1:1');
    t.after(() => ui.close());
    updateMemberRole(fixture.root, 'roles/qa.md', '# QA\n\nPostcommit metadata failure role.\n');
    const generationPath = path.join(fixture.root, 'ui-data', 'generation.json');
    const result = await applyTeam({
      repoRoot: fixture.root,
      docker: fixture.docker,
      memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
      options: defaultProbeOptions(),
      hooks: {
        async beforeCommit() {
          fs.rmSync(generationPath, { recursive: true, force: true });
          fs.mkdirSync(generationPath);
        },
      },
    });
    assert.equal(result.exitCode, 3, result.lines.join('\n'));
    assert.match(result.lines.join('\n'), /live generation metadata publication failed|recover/i);
    assert.equal(loadAppliedState(fixture.root).generation, 2);
    assert.ok(loadPendingState(fixture.root));
    assert.equal((await fetchGeneration(ui.url)).status, 503);
    fs.rmSync(generationPath, { recursive: true, force: true });
    const recovered = await recoverTeam({
      repoRoot: fixture.root,
      docker: fixture.docker,
      memberClient: createMemberClientStub(fixture.docker, fixture.readInputs()),
      options: defaultProbeOptions(),
    });
    assert.equal(recovered.exitCode, 0, recovered.lines.join('\n'));
    assert.equal(loadPendingState(fixture.root), null);
    const restored = await fetchGeneration(ui.url);
    assert.equal(restored.status, 200);
    assert.equal(restored.json.generation, 2);
  }
});

test('concurrent exports are serialized by the installation lock', async (t) => {
  const fixture = createProjectFixture(t);
  const { root } = fixture;
  const managerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-phase18-parallel-'));
  t.after(() => fs.rmSync(managerDir, { recursive: true, force: true }));
  const output = path.join(managerDir, 'bundle');
  let release;
  let reached;
  const ready = new Promise((resolve) => { reached = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const first = exportManagerBundle({
    repoRoot: root,
    baseUrl: 'https://factory.example.org',
    output,
    cwd: managerDir,
    hooks: {
      async beforePublish() {
        reached();
        await gate;
      },
    },
  });
  await ready;
  await assert.rejects(
    () => exportManagerBundle({
      repoRoot: root,
      baseUrl: 'https://factory.example.org',
      output: path.join(managerDir, 'bundle-2'),
      cwd: managerDir,
    }),
    /lock/i,
  );
  assert.equal(fs.existsSync(path.join(managerDir, 'bundle-2')), false);
  release();
  const result = await first;
  assert.equal(result.ok, true);
  assert.equal(result.manifest.generation, 1);
  assert.equal(loadPendingState(root), null);
  assert.equal(fs.existsSync(path.join(root, 'runtime/install.lock')), false);
});
