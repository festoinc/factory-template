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
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    requests.push({
      method: req.method,
      path: url.pathname,
      auth: req.headers.authorization || null,
    });

    const finish = () => {
      if (state.fail) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'upstream internal failure' }));
        return;
      }
      const match = /^\/v1\/([^/]+)\/files\/([^/]+)$/.exec(url.pathname);
      if (!match) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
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
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      const filenames = {
        'agents-md': 'AGENTS.md',
        'project-md': 'PROJECT.md',
        'tasks-guide': 'how_to_work_with_tasks.md',
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ file: kind, filename: filenames[kind], content: routeDocs[field] }),
      );
    };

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
      'docker_name',
      'git_access',
      'git_repo',
      'instruction_file',
      'model',
      'playwright',
      'route',
    ].sort(),
  );

  const configText = JSON.stringify(config);
  assert.ok(!configText.includes(fixture.secretToken));
  assert.ok(!configText.includes(fixture.providerKey));
  assert.ok(!configText.includes(fixture.gitKey));
  assert.ok(!configText.includes('/secret/key.pem'));
  assert.ok(!configText.includes('SHOULD_BE_DROPPED'));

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
