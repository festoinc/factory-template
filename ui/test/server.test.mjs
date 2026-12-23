import { createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';

import { createUiServer } from '../server/app.mjs';
import { loadSnapshot } from '../server/snapshot.mjs';

const tempDirs = [];
const servers = [];
const upstreamServers = [];
const TEST_UI_USER = 'test-user';
const TEST_UI_PASS = 'test-pass';

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root, relativePath, content) {
  const filePath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

afterEach(async () => {
  while (servers.length > 0) {
    const item = servers.pop();
    await item.close();
  }
  while (upstreamServers.length > 0) {
    const server = upstreamServers.pop();
    await new Promise((resolve) => server.close(resolve));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

async function request(baseUrl, pathname, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.auth !== false) {
    headers.Authorization = `Basic ${Buffer.from(`${TEST_UI_USER}:${TEST_UI_PASS}`, 'utf8').toString('base64')}`;
  }
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: options.method || 'GET',
    body: options.body,
    headers,
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Keep text only.
  }
  return { status: response.status, headers: response.headers, text, json };
}

async function startMockMemberUpstream({ token, documents, state }) {
  const requests = [];
  state.environments = state.environments || new Map();
  state.containerLists = state.containerLists || new Map();
  state.logs = state.logs || new Map();
  state.failDocker = false;
  state.delayDockerMs = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    requests.push({
      method: req.method,
      path: url.pathname,
      search: url.search,
      auth: req.headers.authorization || null,
    });

    const sendJson = (status, body) => {
      if (res.writableEnded) return;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    const finish = () => {
      if (state.fail) {
        sendJson(500, { error: 'upstream internal failure' });
        return;
      }
      const dockerMatch =
        /^\/v1\/([^/]+)\/(environment|containers|containers\/([^/]+)\/logs)$/.exec(url.pathname);
      if (dockerMatch) {
        if (req.headers.authorization !== `Bearer ${token}`) {
          sendJson(401, { error: 'unauthorized' });
          return;
        }
        let route;
        let containerId = null;
        try {
          route = decodeURIComponent(dockerMatch[1]);
          if (dockerMatch[3] !== undefined) containerId = decodeURIComponent(dockerMatch[3]);
        } catch {
          sendJson(400, { error: 'invalid path' });
          return;
        }
        if (state.failDocker) {
          sendJson(503, { error: `DOCKER_FAILURE_SECRET ${token}` });
          return;
        }
        if (dockerMatch[2] === 'environment') {
          const value = state.environments.get(route) || {
            state: 'disabled',
            docker_access: 'disabled',
            running_containers: null,
            containers_total: null,
            memory_usage_bytes: null,
            cpu_usage_cores: null,
            stale: false,
            updated_at: null,
            collected_at: null,
            error: null,
          };
          sendJson(200, value);
          return;
        }
        if (dockerMatch[2] === 'containers') {
          const value = state.containerLists.get(route) || {
            state: 'ready',
            docker_access: 'isolated',
            containers: [],
            truncated: false,
            collected_at: '2025-01-02T03:04:05.000Z',
            error: null,
          };
          sendJson(200, value);
          return;
        }
        const logKey = `${route}:${containerId}`;
        const value = state.logs.get(logKey);
        if (!value) {
          sendJson(404, { error: 'container not found' });
          return;
        }
        const tailRaw = url.searchParams.get('tail');
        const tail = tailRaw && /^\d+$/.test(tailRaw) ? Number(tailRaw) : 100;
        sendJson(200, {
          container_id: containerId,
          tail,
          content: typeof value === 'string' ? value : value.content,
          truncated: typeof value === 'object' && value ? Boolean(value.truncated) : false,
          collected_at: '2025-01-02T03:04:05.000Z',
        });
        return;
      }

      const match = /^\/v1\/([^/]+)\/files\/([^/]+)$/.exec(url.pathname);
      if (!match) {
        sendJson(404, { error: 'not found' });
        return;
      }
      if (req.headers.authorization !== `Bearer ${token}`) {
        sendJson(401, { error: 'unauthorized' });
        return;
      }
      const route = decodeURIComponent(match[1]);
      const kind = match[2];
      const kindToField = {
        'agents-md': 'agents',
        'project-md': 'project',
        'tasks-guide': 'tasks-guide',
      };
      const field = kindToField[kind];
      const routeDocs = documents.get(route);
      if (!field || !routeDocs || typeof routeDocs[field] !== 'string') {
        sendJson(404, { error: 'not found' });
        return;
      }
      const filenames = {
        'agents-md': 'AGENTS.md',
        'project-md': 'PROJECT.md',
        'tasks-guide': 'how_to_work_with_tasks.md',
      };
      sendJson(200, { file: kind, filename: filenames[kind], content: routeDocs[field] });
    };

    const isDockerRoute = /^\/v1\/[^/]+\/(environment|containers)/.test(url.pathname);
    if (isDockerRoute && state.delayDockerMs > 0) {
      const timer = setTimeout(finish, state.delayDockerMs);
      req.on('close', () => clearTimeout(timer));
      return;
    }
    if (state.delayMs > 0) {
      const timer = setTimeout(finish, state.delayMs);
      req.on('close', () => clearTimeout(timer));
      return;
    }
    finish();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  upstreamServers.push(server);
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function createFixtureServer(options = {}) {
  const dataDir = makeTempDir('factory-ui-data-');
  const distDir = makeTempDir('factory-ui-dist-');
  const secretToken = 'super-secret-member-token';
  const providerKey = 'super-secret-provider-key';
  const gitKey = '-----BEGIN OPENSSH PRIVATE KEY-----secret';
  const logs = [];

  writeFile(
    dataDir,
    'config.json',
    JSON.stringify({
      schemaVersion: 1,
      provider: 'test-provider',
      flow: {
        name: 'demo-flow',
        description: 'Demo description',
        stages: [
          {
            id: 'discovery',
            name: 'Discovery',
            owner: 'member',
            member: 'alpha',
            goal: 'Find things',
            instructions: 'Do discovery',
            inputs: [],
            outputs: ['docs/brief.md'],
            acceptance: ['Brief exists'],
            gate: 'auto',
            next: 'review',
            on_failure: 'stop',
            git_ssh_key: 'SHOULD_BE_DROPPED',
          },
          {
            id: 'review',
            name: 'Review',
            owner: 'human',
            goal: 'Human review',
            gate: 'human',
            next: [{ when: "result.outcome == 'pass'", to: 'done' }],
            on_failure: 'stop',
          },
        ],
      },
      members: [
        {
          route: 'alpha',
          docker_name: 'factory-alpha',
          base_path: '/v1/alpha',
          model: 'model-alpha',
          playwright: false,
          git_access: false,
          git_repo: null,
          instruction_file: 'roles/alpha.md',
          git_ssh_key: gitKey,
          git_ssh_key_file: '/secret/key.pem',
          provider_api_key: providerKey,
          member_api_token: secretToken,
        },
        {
          route: 'beta',
          docker_name: 'factory-beta',
          base_path: '/v1/beta',
          model: 'model-beta',
          image: 'custom',
          docker_access: 'isolated',
          resources: { cpus: '2', memory: '4g', secret: 'DROP_ME' },
          docker_resources: { cpus: 4, memory: '8g' },
          docker_host: 'unix:///secret/host.sock',
          dockerfile: 'images/beta/Dockerfile',
          dockerfile_contents: 'SECRET_DOCKERFILE_BODY',
          playwright: true,
          git_access: true,
          git_repo: 'git@example.invalid/org/repo.git',
          instruction_file: 'roles/beta.md',
        },
      ],
    }),
  );
  writeFile(dataDir, 'PROJECT.md', '# Demo Project\n\nProject rules and description.\n');
  writeFile(
    dataDir,
    'agents/alpha.md',
    '# Alpha Role\n\nDo alpha work.\n\nPlease read how to work with tasks here: /var/how_to_work_with_tasks.md\n\nProject details are available in /var/project.md\n',
  );
  writeFile(
    dataDir,
    'agents/beta.md',
    '# Beta Role\n\nDo beta work.\n\nPlease read how to work with tasks here: /var/how_to_work_with_tasks.md\n\nProject details are available in /var/project.md\n',
  );
  writeFile(dataDir, 'manifest.json', JSON.stringify({ schemaVersion: 1, snapshotHash: 'abc123' }));
  writeFile(
    distDir,
    'index.html',
    '<!doctype html><html><body><div id="root">UI</div><script src="/assets/app.js"></script></body></html>',
  );
  writeFile(distDir, 'assets/app.js', 'console.log("ui");');
  writeFile(distDir, 'assets/app.css', 'body { color: black; }');

  const documents = new Map([
    [
      'alpha',
      {
        agents:
          '# Alpha Role\n\nDo alpha work.\n\nPlease read how to work with tasks here: /var/how_to_work_with_tasks.md\n\nProject details are available in /var/project.md\n',
        project: '# Alpha Project\n\nAlpha-specific project rules.\n',
        'tasks-guide': '# Alpha Tasks\n\nAlpha-specific tasks guide.\n',
      },
    ],
    [
      'beta',
      {
        agents:
          '# Beta Role\n\nDo beta work.\n\nPlease read how to work with tasks here: /var/how_to_work_with_tasks.md\n\nProject details are available in /var/project.md\n',
        project: '# Beta Project\n\nBeta-specific project rules.\n',
        'tasks-guide': '# Beta Tasks\n\nBeta-specific tasks guide.\n',
      },
    ],
  ]);
  const upstreamState = { fail: false, delayMs: 0 };
  const upstream = await startMockMemberUpstream({
    token: secretToken,
    documents,
    state: upstreamState,
  });

  const snapshot = loadSnapshot(dataDir);
  const fakePoller = {
    getStatusSnapshot() {
      return {
        lastUpdated: '2025-01-02T03:04:05.000Z',
        poll: {
          intervalMs: 60000,
          inFlight: false,
          lastStartedAt: '2025-01-02T03:04:00.000Z',
          lastCompletedAt: '2025-01-02T03:04:05.000Z',
          lastError: null,
        },
        members: [{ route: 'alpha', health: 'healthy', reachable: true }],
      };
    },
  };
  const app = createUiServer({
    snapshot,
    poller: fakePoller,
    distDir,
    uiUser: TEST_UI_USER,
    uiPass: TEST_UI_PASS,
    gatewayUrl: upstream.url,
    memberApiToken: secretToken,
    reviewKey: options.reviewKey,
    fetchImpl: options.fetchImpl,
    requestTimeoutMs: options.requestTimeoutMs ?? 500,
    host: '127.0.0.1',
    port: 0,
    logger: {
      error(message) {
        logs.push(String(message));
      },
      warn(message) {
        logs.push(String(message));
      },
    },
  });
  const listening = await app.listen();
  servers.push(app);
  return {
    baseUrl: listening.url,
    secretToken,
    providerKey,
    gitKey,
    snapshot,
    documents,
    upstream,
    upstreamState,
    logs,
  };
}

test('server requires HTTP Basic auth except for /health', async () => {
  const fixture = await createFixtureServer();
  const root = await request(fixture.baseUrl, '/', { auth: false });
  assert.equal(root.status, 401);
  assert.match(root.headers.get('www-authenticate'), /^Basic /);
  assert.equal(root.text.includes('id="root"'), false);
  const api = await request(fixture.baseUrl, '/api/ui/config', { auth: false });
  assert.equal(api.status, 401);
  assert.equal(api.json.error, 'unauthorized');
  const asset = await request(fixture.baseUrl, '/assets/app.js', { auth: false });
  assert.equal(asset.status, 401);
  const health = await request(fixture.baseUrl, '/health', { auth: false });
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  const wrongPass = await request(fixture.baseUrl, '/api/ui/config', {
    auth: false,
    headers: { Authorization: `Basic ${Buffer.from('test-user:wrong').toString('base64')}` },
  });
  assert.equal(wrongPass.status, 401);
  for (const docPath of [
    '/api/ui/members/alpha/agents',
    '/api/ui/members/alpha/project',
    '/api/ui/members/alpha/tasks-guide',
  ]) {
    const unauthDoc = await request(fixture.baseUrl, docPath, { auth: false });
    assert.equal(unauthDoc.status, 401);
    assert.equal(unauthDoc.json.error, 'unauthorized');
  }
});

test('snapshot loader serves sanitized configuration and live per-member documents', async () => {
  const fixture = await createFixtureServer();
  const configResponse = await request(fixture.baseUrl, '/api/ui/config');
  assert.equal(configResponse.status, 200);
  const config = configResponse.json;
  assert.equal(config.provider, 'test-provider');
  assert.match(config.projectMarkdown, /Project rules and description/);
  assert.equal(config.flow.stages.length, 2);
  assert.equal(config.flow.stages[0].owner, 'member');
  assert.equal(config.flow.stages[1].owner, 'human');
  assert.equal(config.flow.stages[0].git_ssh_key, undefined);
  assert.equal(config.members.length, 2);
  assert.deepEqual(
    Object.keys(config.members[0]).sort(),
    [
      'base_path',
      'docker_access',
      'docker_name',
      'docker_resources',
      'git_access',
      'git_repo',
      'image',
      'instruction_file',
      'model',
      'playwright',
      'resources',
      'route',
    ].sort(),
  );
  assert.equal(config.members[0].image, 'default');
  assert.equal(config.members[0].docker_access, 'disabled');
  assert.equal(config.members[0].resources, null);
  assert.equal(config.members[0].docker_resources, null);
  assert.equal(config.members[1].image, 'custom');
  assert.equal(config.members[1].docker_access, 'isolated');
  assert.deepEqual(config.members[1].resources, { cpus: '2', memory: '4g' });
  assert.deepEqual(config.members[1].docker_resources, { cpus: '4', memory: '8g' });
  assert.equal(config.members[1].dockerfile, undefined);
  assert.equal(config.members[1].dockerfile_contents, undefined);
  assert.equal(config.members[1].docker_host, undefined);

  const configText = JSON.stringify(config);
  assert.ok(!configText.includes(fixture.secretToken));
  assert.ok(!configText.includes(fixture.providerKey));
  assert.ok(!configText.includes(fixture.gitKey));
  assert.ok(!configText.includes('/secret/key.pem'));
  assert.ok(!configText.includes('SHOULD_BE_DROPPED'));
  assert.ok(!configText.includes('images/beta/Dockerfile'));
  assert.ok(!configText.includes('SECRET_DOCKERFILE_BODY'));
  assert.ok(!configText.includes('unix:///secret/host.sock'));
  assert.ok(!configText.includes('DROP_ME'));

  const health = await request(fixture.baseUrl, '/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.ok(!health.text.includes(fixture.secretToken));

  const status = await request(fixture.baseUrl, '/api/ui/status');
  assert.equal(status.status, 200);
  assert.equal(status.json.lastUpdated, '2025-01-02T03:04:05.000Z');
  assert.equal(status.json.members[0].route, 'alpha');

  const alphaAgents = await request(fixture.baseUrl, '/api/ui/members/alpha/agents');
  assert.equal(alphaAgents.status, 200);
  assert.equal(alphaAgents.json.route, 'alpha');
  assert.equal(alphaAgents.json.filename, 'AGENTS.md');
  assert.match(alphaAgents.json.content, /# Alpha Role/);
  assert.match(
    alphaAgents.json.content,
    /Please read how to work with tasks here: \/var\/how_to_work_with_tasks\.md/,
  );
  assert.match(alphaAgents.json.content, /Project details are available in \/var\/project\.md/);
  assert.ok(!alphaAgents.json.content.includes('Beta Role'));

  const betaAgents = await request(fixture.baseUrl, '/api/ui/members/beta/agents');
  assert.equal(betaAgents.status, 200);
  assert.match(betaAgents.json.content, /# Beta Role/);
  assert.ok(!betaAgents.json.content.includes('Alpha Role'));

  const alphaProject = await request(fixture.baseUrl, '/api/ui/members/alpha/project');
  assert.equal(alphaProject.status, 200);
  assert.equal(alphaProject.json.route, 'alpha');
  assert.equal(alphaProject.json.filename, 'PROJECT.md');
  assert.match(alphaProject.json.content, /Alpha-specific project rules/);
  const betaProject = await request(fixture.baseUrl, '/api/ui/members/beta/project');
  assert.equal(betaProject.status, 200);
  assert.match(betaProject.json.content, /Beta-specific project rules/);

  const alphaTasks = await request(fixture.baseUrl, '/api/ui/members/alpha/tasks-guide');
  assert.equal(alphaTasks.status, 200);
  assert.equal(alphaTasks.json.route, 'alpha');
  assert.equal(alphaTasks.json.filename, 'how_to_work_with_tasks.md');
  assert.match(alphaTasks.json.content, /Alpha-specific tasks guide/);

  // All live requests went upstream with the bearer token, never exposing it downstream.
  assert.ok(fixture.upstream.requests.length >= 5);
  assert.ok(
    fixture.upstream.requests.every(
      (entry) =>
        entry.auth === `Bearer ${fixture.secretToken}` && entry.path.includes('/files/'),
    ),
  );
  for (const response of [alphaAgents, betaAgents, alphaProject, alphaTasks]) {
    assert.ok(!response.text.includes(fixture.secretToken));
    assert.ok(!response.text.includes(fixture.providerKey));
  }

  // Edits upstream are visible immediately; snapshot PROJECT.md remains install-time.
  fixture.documents.get('alpha').project = '# Alpha Project\n\nUpdated live project rules.\n';
  fixture.documents.get('alpha').agents =
    '# Alpha Role Updated\n\nPlease read how to work with tasks here: /var/how_to_work_with_tasks.md\n\nProject details are available in /var/project.md\n';
  const updatedProject = await request(fixture.baseUrl, '/api/ui/members/alpha/project');
  assert.equal(updatedProject.status, 200);
  assert.match(updatedProject.json.content, /Updated live project rules/);
  const updatedAgents = await request(fixture.baseUrl, '/api/ui/members/alpha/agents');
  assert.equal(updatedAgents.status, 200);
  assert.match(updatedAgents.json.content, /# Alpha Role Updated/);
  const configAfter = await request(fixture.baseUrl, '/api/ui/config');
  assert.match(configAfter.json.projectMarkdown, /Project rules and description/);
  assert.ok(!configAfter.json.projectMarkdown.includes('Updated live project rules'));

  const unknownAgents = await request(fixture.baseUrl, '/api/ui/members/unknown/agents');
  assert.equal(unknownAgents.status, 404);
  const unknownProject = await request(fixture.baseUrl, '/api/ui/members/unknown/project');
  assert.equal(unknownProject.status, 404);
  const encodedSlash = await request(fixture.baseUrl, '/api/ui/members/alpha%2Fbeta/agents');
  assert.equal(encodedSlash.status, 404);

  // Missing upstream document maps to 404, not a snapshot fallback.
  fixture.documents.delete('beta');
  const missingBeta = await request(fixture.baseUrl, '/api/ui/members/beta/project');
  assert.equal(missingBeta.status, 404);
  assert.deepEqual(missingBeta.json, { error: 'not found' });
});

test('live document endpoints map upstream errors and timeouts without leaking secrets', async () => {
  const fixture = await createFixtureServer({ requestTimeoutMs: 50 });
  fixture.upstreamState.fail = true;
  const failed = await request(fixture.baseUrl, '/api/ui/members/alpha/project');
  assert.equal(failed.status, 502);
  assert.deepEqual(failed.json, { error: 'member document unavailable' });
  assert.ok(!failed.text.includes(fixture.secretToken));
  assert.ok(!failed.text.includes('upstream internal failure'));

  fixture.upstreamState.fail = false;
  fixture.upstreamState.delayMs = 250;
  const timedOut = await request(fixture.baseUrl, '/api/ui/members/alpha/agents');
  assert.equal(timedOut.status, 504);
  assert.deepEqual(timedOut.json, { error: 'member document request timed out' });
  assert.ok(!timedOut.text.includes(fixture.secretToken));

  const allLogs = fixture.logs.join('\n');
  assert.ok(!allLogs.includes(fixture.secretToken));
  assert.ok(!allLogs.includes(fixture.providerKey));
  assert.ok(!allLogs.includes('upstream internal failure'));
});

test('configuration and documents are read-only and server serves built static assets with SPA fallback', async () => {
  const fixture = await createFixtureServer();

  const root = await request(fixture.baseUrl, '/');
  assert.equal(root.status, 200);
  assert.match(root.text, /id="root"/);
  const membersRoute = await request(fixture.baseUrl, '/members');
  assert.equal(membersRoute.status, 200);
  assert.match(membersRoute.text, /id="root"/);
  const asset = await request(fixture.baseUrl, '/assets/app.js');
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-type'), /javascript/);
  assert.equal(asset.text, 'console.log("ui");');
  const missingAsset = await request(fixture.baseUrl, '/assets/missing.js');
  assert.equal(missingAsset.status, 404);

  const postConfig = await request(fixture.baseUrl, '/api/ui/config', { method: 'POST' });
  assert.equal(postConfig.status, 405);
  assert.equal(postConfig.headers.get('allow'), 'GET, HEAD');
  const deleteAgents = await request(fixture.baseUrl, '/api/ui/members/alpha/agents', {
    method: 'DELETE',
  });
  assert.equal(deleteAgents.status, 405);
  const putProject = await request(fixture.baseUrl, '/api/ui/members/alpha/project', {
    method: 'PUT',
  });
  assert.equal(putProject.status, 405);
  const postTasksGuide = await request(fixture.baseUrl, '/api/ui/members/alpha/tasks-guide', {
    method: 'POST',
  });
  assert.equal(postTasksGuide.status, 405);
  const putStatus = await request(fixture.baseUrl, '/api/ui/status', { method: 'PUT' });
  assert.equal(putStatus.status, 405);
  const unknownApi = await request(fixture.baseUrl, '/api/ui/unknown');
  assert.equal(unknownApi.status, 404);
  const unknownApiPost = await request(fixture.baseUrl, '/api/ui/unknown', { method: 'POST' });
  assert.equal(unknownApiPost.status, 405);
});

test('snapshot loader rejects missing snapshot config clearly', () => {
  const dir = makeTempDir('factory-ui-empty-');
  assert.throws(() => loadSnapshot(dir), /config\.json/);
});

test('only authenticated dashboard reviews can publish with a route-specific credential', async () => {
  const calls = [];
  const reviewKey = 'test-ui-review-key';
  const item = {
    id: 'lsn_' + 'a'.repeat(24), task_id: 'tsk_test', title: 'Review', lesson: 'Check the fixtures.',
    status: 'pending', proposed_severity: 'normal', severity: 'normal', created_at: new Date().toISOString(),
  };
  const fixture = await createFixtureServer({
    reviewKey,
    fetchImpl: async (url, options) => {
      calls.push({ url, ...options });
      if (options.method === 'GET') return Response.json([item]);
      if (calls.length > 2) return Response.json({ error: reviewKey }, { status: 409 });
      return Response.json({ ...item, ...JSON.parse(options.body) });
    },
  });
  const path = '/api/ui/members/alpha/lessons';
  const endpoint = path + '/' + item.id + '/review';
  const headers = { 'Content-Type': 'application/json', 'X-Lesson-Review': '1' };
  const options = { method: 'POST', headers, body: JSON.stringify({ status: 'approved', severity: 'critical' }) };
  const call = (overrides = {}) => request(fixture.baseUrl, endpoint, { ...options, ...overrides });
  assert.equal((await call({ auth: false })).status, 401);
  assert.equal((await call({ headers: {} })).status, 403);
  assert.equal((await call({ headers: { ...headers, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await call({ body: '{"status":"approved","severity":"other"}' })).status, 400);
  assert.equal((await request(fixture.baseUrl, endpoint.replace('alpha', 'unknown'), options)).status, 404);
  assert.equal(calls.length, 0);
  assert.deepEqual((await request(fixture.baseUrl, path)).json, [item]);
  assert.equal(calls[0].headers['X-Lesson-Review-Key'], undefined);
  const review = await call();
  assert.equal(review.status, 200);
  assert.equal(review.json.severity, 'critical');
  assert.equal(calls[1].url, fixture.upstream.url + '/v1/alpha/lessons/' + item.id + '/review');
  assert.equal(calls[1].headers.Authorization, 'Bearer ' + fixture.secretToken);
  assert.equal(calls[1].headers['X-Lesson-Review-Key'], createHmac('sha256', reviewKey).update('alpha').digest('hex'));
  const conflict = await call();
  assert.equal(conflict.status, 409);
  assert.ok(!conflict.text.includes(reviewKey));
  assert.ok(!review.text.includes(fixture.secretToken));
});

test('snapshot loader supports older snapshots and sanitizes environment fields', () => {
  const dataDir = makeTempDir('factory-ui-old-snapshot-');
  writeFile(
    dataDir,
    'config.json',
    JSON.stringify({
      schemaVersion: 1,
      provider: 'test-provider',
      flow: { name: null, description: null, stages: [] },
      members: [
        {
          route: 'legacy',
          docker_name: 'factory-legacy',
          base_path: '/v1/legacy',
          model: 'old-model',
          instruction_file: 'roles/legacy.md',
          provider_api_key: 'LEGACY_PROVIDER_SECRET',
          docker_host: 'unix:///legacy/private.sock',
        },
        {
          route: 'full',
          docker_name: 'factory-full',
          base_path: '/v1/full',
          model: 'new-model',
          image: 'debian-full',
          docker_access: 'isolated',
          resources: { cpus: '1.5', memory: '512m', secret: 'DROP_LIMIT_SECRET' },
          docker_resources: { cpus: 2, memory: '2g', path: '/private/engine' },
          playwright: true,
          git_access: true,
          git_repo: 'git@example.invalid/org/repo.git',
          instruction_file: 'roles/full.md',
          git_ssh_key: 'LEGACY_GIT_SECRET',
          dockerfile: 'images/secret/Dockerfile',
        },
        {
          route: 'invalid',
          docker_name: 'factory-invalid',
          base_path: '/v1/invalid',
          model: 'm',
          image: 'not-a-profile',
          docker_access: 'vm',
          resources: { cpus: 'nope', memory: -1, extra: true },
          docker_resources: { cpus: '2', memory: '1g' },
          playwright: false,
          git_access: false,
          instruction_file: 'roles/invalid.md',
        },
      ],
    }),
  );
  writeFile(dataDir, 'PROJECT.md', '# Project\n');
  const snapshot = loadSnapshot(dataDir);
  const config = snapshot.getConfig();
  const byRoute = new Map(config.members.map((member) => [member.route, member]));

  const legacy = byRoute.get('legacy');
  assert.equal(legacy.image, 'default');
  assert.equal(legacy.docker_access, 'disabled');
  assert.equal(legacy.resources, null);
  assert.equal(legacy.docker_resources, null);
  assert.equal(legacy.playwright, false);
  assert.equal(legacy.git_access, false);
  assert.equal(legacy.git_repo, null);

  const full = byRoute.get('full');
  assert.equal(full.image, 'debian-full');
  assert.equal(full.docker_access, 'isolated');
  assert.deepEqual(full.resources, { cpus: '1.5', memory: '512m' });
  assert.deepEqual(full.docker_resources, { cpus: '2', memory: '2g' });

  const invalid = byRoute.get('invalid');
  assert.equal(invalid.image, 'default');
  assert.equal(invalid.docker_access, 'disabled');
  assert.equal(invalid.resources, null);
  assert.equal(invalid.docker_resources, null);

  const configText = JSON.stringify(config);
  for (const leaked of [
    'LEGACY_PROVIDER_SECRET',
    'LEGACY_GIT_SECRET',
    'unix:///legacy/private.sock',
    'DROP_LIMIT_SECRET',
    '/private/engine',
    'images/secret/Dockerfile',
  ]) {
    assert.ok(!configText.includes(leaked), `snapshot leaked ${leaked}`);
  }
});

test('environment, containers and logs endpoints are authenticated, route-scoped, bounded and redacted', async () => {
  const reviewKey = 'ui-review-secret-key';
  const fixture = await createFixtureServer({ reviewKey, requestTimeoutMs: 80 });
  const betaContainerA = 'a'.repeat(64);
  const betaContainerB = 'c'.repeat(64);
  const alphaContainer = 'b'.repeat(64);
  fixture.upstreamState.environments.set('beta', {
    state: 'ready',
    docker_access: 'isolated',
    running_containers: 2,
    containers_total: 3,
    memory_usage_bytes: Math.round(3.2 * 1024 ** 3),
    cpu_usage_cores: 1.4,
    stale: false,
    updated_at: '2025-01-02T03:04:05.000Z',
    collected_at: '2025-01-02T03:04:05.000Z',
    error: null,
    docker_host: 'unix:///private/member.sock',
    environment: { SECRET_ENV: 'DROP_ENV_SECRET' },
    inspect: { raw: 'RAW_INSPECT_SENTINEL' },
  });
  fixture.upstreamState.containerLists.set('beta', {
    state: 'ready',
    docker_access: 'isolated',
    containers: [
      {
        id: betaContainerA,
        name: 'qa-web-1',
        state: 'running',
        status: 'Up 2 minutes',
        env: ['DROP_CONTAINER_ENV=secret'],
        inspect: 'RAW_INSPECT_SENTINEL',
      },
      {
        id: betaContainerB,
        name: 'qa-db-1',
        state: 'exited',
        status: 'Exited (0) 1 minute ago',
      },
    ],
    truncated: false,
    collected_at: '2025-01-02T03:04:05.000Z',
    error: null,
  });
  fixture.upstreamState.logs.set(
    `beta:${betaContainerA}`,
    `line-1 token=${fixture.secretToken}\nline-2 review=${reviewKey} ui=${TEST_UI_PASS}\nline-3 <script>window.__xss=1</script><img src=x onerror=alert(1)>\n`,
  );
  fixture.upstreamState.logs.set(`alpha:${alphaContainer}`, 'ALPHA_ONLY_LOG');

  for (const path of [
    '/api/ui/members/beta/environment',
    '/api/ui/members/beta/containers',
    `/api/ui/members/beta/containers/${betaContainerA}/logs`,
  ]) {
    const unauth = await request(fixture.baseUrl, path, { auth: false });
    assert.equal(unauth.status, 401, path);
  }

  assert.equal((await request(fixture.baseUrl, '/api/ui/members/unknown/environment')).status, 404);
  assert.equal((await request(fixture.baseUrl, '/api/ui/members/unknown/containers')).status, 404);
  assert.equal(
    (await request(fixture.baseUrl, `/api/ui/members/unknown/containers/${betaContainerA}/logs`)).status,
    404,
  );

  const environment = await request(fixture.baseUrl, '/api/ui/members/beta/environment');
  assert.equal(environment.status, 200);
  assert.deepEqual(environment.json, {
    state: 'ready',
    docker_access: 'isolated',
    running_containers: 2,
    containers_total: 3,
    memory_usage_bytes: Math.round(3.2 * 1024 ** 3),
    cpu_usage_cores: 1.4,
    stale: false,
    updated_at: '2025-01-02T03:04:05.000Z',
    collected_at: '2025-01-02T03:04:05.000Z',
    error: null,
  });
  assert.ok(!environment.text.includes('DROP_ENV_SECRET'));
  assert.ok(!environment.text.includes('RAW_INSPECT_SENTINEL'));
  assert.ok(!environment.text.includes('private/member.sock'));

  const alphaEnvironment = await request(fixture.baseUrl, '/api/ui/members/alpha/environment');
  assert.equal(alphaEnvironment.status, 200);
  assert.equal(alphaEnvironment.json.state, 'disabled');
  assert.equal(alphaEnvironment.json.docker_access, 'disabled');

  const containers = await request(fixture.baseUrl, '/api/ui/members/beta/containers');
  assert.equal(containers.status, 200);
  assert.equal(containers.json.containers.length, 2);
  assert.deepEqual(containers.json.containers[0], {
    id: betaContainerA,
    name: 'qa-web-1',
    state: 'running',
    status: 'Up 2 minutes',
  });
  assert.ok(!containers.text.includes('DROP_CONTAINER_ENV'));
  assert.ok(!containers.text.includes('RAW_INSPECT_SENTINEL'));

  const logs = await request(
    fixture.baseUrl,
    `/api/ui/members/beta/containers/${betaContainerA}/logs`,
  );
  assert.equal(logs.status, 200);
  assert.equal(logs.json.container_id, betaContainerA);
  assert.equal(logs.json.tail, 100);
  assert.match(logs.headers.get('content-type'), /application\/json/);
  assert.ok(logs.json.content.includes('[REDACTED]'));
  assert.ok(!logs.text.includes(fixture.secretToken));
  assert.ok(!logs.text.includes(reviewKey));
  assert.ok(!logs.text.includes(TEST_UI_PASS));
  assert.ok(logs.json.content.includes('<script>window.__xss=1</script><img src=x onerror=alert(1)>'));

  const maxTail = await request(
    fixture.baseUrl,
    `/api/ui/members/beta/containers/${betaContainerA}/logs?tail=500`,
  );
  assert.equal(maxTail.status, 200);
  assert.equal(maxTail.json.tail, 500);

  for (const tail of ['0', '501', 'abc', '-1', '1.5']) {
    const invalidTail = await request(
      fixture.baseUrl,
      `/api/ui/members/beta/containers/${betaContainerA}/logs?tail=${encodeURIComponent(tail)}`,
    );
    assert.equal(invalidTail.status, 400, `tail=${tail}`);
  }

  for (const badId of ['abc', 'a'.repeat(11), 'a'.repeat(65), 'g'.repeat(64), `${'a'.repeat(12)}%2Fbad`]) {
    const malformed = await request(
      fixture.baseUrl,
      `/api/ui/members/beta/containers/${badId}/logs`,
    );
    assert.equal(malformed.status, 400, `id=${badId}`);
  }

  const wrongRoute = await request(
    fixture.baseUrl,
    `/api/ui/members/beta/containers/${alphaContainer}/logs`,
  );
  assert.equal(wrongRoute.status, 404);
  const alphaOwnLogs = await request(
    fixture.baseUrl,
    `/api/ui/members/alpha/containers/${alphaContainer}/logs`,
  );
  assert.equal(alphaOwnLogs.status, 200);
  assert.match(alphaOwnLogs.json.content, /ALPHA_ONLY_LOG/);
  const alphaUsingBetaId = await request(
    fixture.baseUrl,
    `/api/ui/members/alpha/containers/${betaContainerA}/logs`,
  );
  assert.equal(alphaUsingBetaId.status, 404);

  fixture.upstreamState.failDocker = true;
  for (const path of [
    '/api/ui/members/beta/environment',
    '/api/ui/members/beta/containers',
    `/api/ui/members/beta/containers/${betaContainerA}/logs`,
  ]) {
    const failed = await request(fixture.baseUrl, path);
    assert.equal(failed.status, 503, path);
    assert.ok(!failed.text.includes('DOCKER_FAILURE_SECRET'));
    assert.ok(!failed.text.includes(fixture.secretToken));
  }
  const docsWhileDockerFails = await request(fixture.baseUrl, '/api/ui/members/alpha/project');
  assert.equal(docsWhileDockerFails.status, 200);
  assert.match(docsWhileDockerFails.json.content, /Alpha-specific project rules/);
  const statusWhileDockerFails = await request(fixture.baseUrl, '/api/ui/status');
  assert.equal(statusWhileDockerFails.status, 200);
  fixture.upstreamState.failDocker = false;

  fixture.upstreamState.delayDockerMs = 240;
  for (const path of [
    '/api/ui/members/beta/environment',
    '/api/ui/members/beta/containers',
    `/api/ui/members/beta/containers/${betaContainerA}/logs`,
  ]) {
    const timedOut = await request(fixture.baseUrl, path);
    assert.equal(timedOut.status, 504, path);
    assert.match(timedOut.json.error, /timed out/);
    assert.ok(!timedOut.text.includes(fixture.secretToken));
    assert.ok(!timedOut.text.includes(reviewKey));
  }
  fixture.upstreamState.delayDockerMs = 0;

  const dockerRequests = fixture.upstream.requests.filter((entry) =>
    /\/(environment|containers)/.test(entry.path),
  );
  assert.ok(dockerRequests.length > 0);
  assert.ok(dockerRequests.every((entry) => entry.auth === `Bearer ${fixture.secretToken}`));
});
