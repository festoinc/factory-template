import assert from 'node:assert/strict';
import http from 'node:http';
import { afterEach, test } from 'node:test';

import {
  DEFAULT_POLL_INTERVAL_MS,
  StatusPoller,
  classifyHealth,
  initialMemberResult,
  pollMember,
  resolvePollIntervalMs,
  resolveRequestTimeoutMs,
} from '../server/poller.mjs';

const servers = [];

async function startMockGateway(handler) {
  const server = http.createServer((req, res) => {
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

function writeJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

test('poll interval defaults to 60s and supports test env override', () => {
  assert.equal(DEFAULT_POLL_INTERVAL_MS, 60000);
  assert.equal(resolvePollIntervalMs({}), 60000);
  assert.equal(resolvePollIntervalMs({ UI_POLL_INTERVAL_MS: '1234' }), 1234);
  assert.equal(resolvePollIntervalMs({ UI_POLL_INTERVAL_MS: '0' }), 60000);
  assert.equal(resolvePollIntervalMs({ UI_POLL_INTERVAL_MS: 'nope' }), 60000);
  assert.equal(resolveRequestTimeoutMs({}), 5000);
  assert.equal(resolveRequestTimeoutMs({ UI_REQUEST_TIMEOUT_MS: '250' }), 250);
});

test('classifyHealth implements healthy, degraded, unreachable rules', () => {
  assert.equal(
    classifyHealth({
      healthOk: true,
      statusOk: true,
      status: { model_ready: true, playwright_enabled: false, playwright_ready: false },
    }),
    'healthy',
  );
  assert.equal(
    classifyHealth({
      healthOk: true,
      statusOk: true,
      status: { model_ready: true, playwright_enabled: true, playwright_ready: true },
    }),
    'healthy',
  );
  assert.equal(
    classifyHealth({
      healthOk: true,
      statusOk: true,
      status: { model_ready: false, playwright_enabled: false, playwright_ready: false },
    }),
    'degraded',
  );
  assert.equal(
    classifyHealth({
      healthOk: true,
      statusOk: true,
      status: { model_ready: true, playwright_enabled: true, playwright_ready: false },
    }),
    'degraded',
  );
  assert.equal(
    classifyHealth({
      healthOk: false,
      statusOk: true,
      status: { model_ready: true },
    }),
    'unreachable',
  );
  assert.equal(
    classifyHealth({
      healthOk: true,
      statusOk: false,
      status: null,
    }),
    'unreachable',
  );
});

test('status poller calls members through gateway, classifies states, and fetches busy task', async () => {
  const token = 'test-member-token-secret';
  const requests = [];
  const mock = await startMockGateway((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    requests.push({ path: url.pathname, auth: req.headers.authorization || null });
    const route = url.pathname.split('/')[2];

    if (url.pathname === `/v1/${route}/health`) {
      if (route === 'delta') {
        writeJson(res, 200, { ok: true });
        return;
      }
      writeJson(res, 200, { ok: true });
      return;
    }

    if (url.pathname === `/v1/${route}/status`) {
      if (req.headers.authorization !== `Bearer ${token}`) {
        writeJson(res, 401, { error: 'unauthorized' });
        return;
      }
      if (route === 'alpha') {
        writeJson(res, 200, {
          model_ready: true,
          playwright_enabled: false,
          playwright_ready: false,
          git_access: true,
          busy: false,
          current_task_id: null,
          queue_counts: { queued: 1, running: 0, done: 2, failed: 0, cancelled: 1, interrupted: 0 },
          queued: 1,
          running: 0,
          session_id: 'session-alpha',
          uptime: 42,
        });
        return;
      }
      if (route === 'beta') {
        writeJson(res, 200, {
          model_ready: false,
          playwright_enabled: true,
          playwright_ready: true,
          git_access: false,
          busy: false,
          current_task_id: null,
          queue_counts: { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0, interrupted: 0 },
          queued: 0,
          running: 0,
          session_id: 'session-beta',
          uptime: 10,
        });
        return;
      }
      if (route === 'gamma') {
        writeJson(res, 200, {
          model_ready: true,
          playwright_enabled: true,
          playwright_ready: true,
          git_access: false,
          busy: true,
          current_task_id: 'tsk_busy_1',
          queue_counts: { queued: 2, running: 1, done: 0, failed: 0, cancelled: 0, interrupted: 0 },
          queued: 2,
          running: 1,
          session_id: 'session-gamma',
          uptime: 100,
        });
        return;
      }
      if (route === 'delta') {
        writeJson(res, 503, { error: 'unavailable' });
        return;
      }
      writeJson(res, 404, { error: 'missing' });
      return;
    }

    if (url.pathname === '/v1/gamma/tasks/tsk_busy_1') {
      if (req.headers.authorization !== `Bearer ${token}`) {
        writeJson(res, 401, { error: 'unauthorized' });
        return;
      }
      writeJson(res, 200, {
        id: 'tsk_busy_1',
        status: 'running',
        message: `  ${'x'.repeat(300)}  `,
        result: { secret: 'not-returned' },
        final_text: 'not returned',
        started_at: '2025-01-02T03:04:05.000Z',
        created_at: '2025-01-02T03:00:00.000Z',
        finished_at: null,
      });
      return;
    }

    writeJson(res, 404, { error: 'not found' });
  });

  const poller = new StatusPoller({
    members: [
      { route: 'alpha', docker_name: 'factory-alpha', model: 'model-a' },
      { route: 'beta', docker_name: 'factory-beta', model: 'model-b' },
      { route: 'gamma', docker_name: 'factory-gamma', model: 'model-g' },
      { route: 'delta', docker_name: 'factory-delta', model: 'model-d' },
    ],
    gatewayUrl: mock.url,
    token,
    requestTimeoutMs: 1000,
  });

  const before = poller.getStatusSnapshot();
  assert.equal(before.lastUpdated, null);
  assert.equal(before.members.length, 4);
  assert.ok(before.members.every((m) => m.health === 'unreachable'));
  assert.equal(before.poll.intervalMs, 60000);

  const snapshot = await poller.pollOnce();
  assert.ok(snapshot.lastUpdated);
  assert.equal(snapshot.poll.inFlight, false);
  assert.equal(snapshot.poll.lastError, null);
  assert.ok(snapshot.poll.gatewaySeen);

  const byRoute = new Map(snapshot.members.map((member) => [member.route, member]));
  const alpha = byRoute.get('alpha');
  assert.equal(alpha.health, 'healthy');
  assert.equal(alpha.reachable, true);
  assert.equal(alpha.busy, false);
  assert.equal(alpha.current_task_id, null);
  assert.equal(alpha.model_ready, true);
  assert.equal(alpha.playwright_enabled, false);
  assert.equal(alpha.playwright_ready, false);
  assert.equal(alpha.git_access, true);
  assert.deepEqual(alpha.queue_counts, {
    queued: 1,
    running: 0,
    done: 2,
    failed: 0,
    cancelled: 1,
    interrupted: 0,
  });
  assert.equal(alpha.queued, 1);
  assert.equal(alpha.running, 0);
  assert.equal(alpha.session_id, 'session-alpha');
  assert.equal(alpha.uptime, 42);
  assert.ok(alpha.lastChecked);
  assert.ok(alpha.lastSuccessAt);

  const beta = byRoute.get('beta');
  assert.equal(beta.health, 'degraded');
  assert.equal(beta.reachable, true);
  assert.equal(beta.model_ready, false);

  const gamma = byRoute.get('gamma');
  assert.equal(gamma.health, 'healthy');
  assert.equal(gamma.busy, true);
  assert.equal(gamma.current_task_id, 'tsk_busy_1');
  assert.equal(gamma.current_task.id, 'tsk_busy_1');
  assert.equal(gamma.current_task.status, 'running');
  assert.equal(gamma.current_task.started_at, '2025-01-02T03:04:05.000Z');
  assert.ok(gamma.current_task.message_preview.length <= 203);
  assert.equal('result' in gamma.current_task, false);
  assert.equal('final_text' in gamma.current_task, false);

  const delta = byRoute.get('delta');
  assert.equal(delta.health, 'unreachable');
  assert.equal(delta.reachable, false);
  assert.equal(delta.errors.status, 'HTTP 503');
  assert.match(delta.error, /status: HTTP 503/);
  assert.equal(delta.queue_counts, null);

  assert.ok(requests.every((entry) => entry.path.startsWith('/v1/')));
  const statusRequests = requests.filter((entry) => entry.path.endsWith('/status'));
  assert.ok(statusRequests.length === 4);
  assert.ok(statusRequests.every((entry) => entry.auth === `Bearer ${token}`));
  const taskRequests = requests.filter((entry) => entry.path.includes('/tasks/'));
  assert.equal(taskRequests.length, 1);
  assert.equal(taskRequests[0].auth, `Bearer ${token}`);
  assert.ok(!JSON.stringify(snapshot).includes(token));
});

test('timeout-bounded requests mark unreachable members without hanging', async () => {
  const mock = await startMockGateway((req, res) => {
    setTimeout(() => {
      if (!res.writableEnded) writeJson(res, 200, { ok: true });
    }, 300);
  });
  const timeoutMs = 40;
  const result = await pollMember(
    { route: 'slow', docker_name: 'factory-slow', model: 'm' },
    { gatewayUrl: mock.url, token: 'tok', timeoutMs },
  );
  assert.equal(result.snapshot.health, 'unreachable');
  assert.match(result.snapshot.error, /timed out/);
});

test('pollOnce does not overlap concurrent polls and start() polls immediately', async () => {
  let healthRequests = 0;
  let activeHandlers = 0;
  let maxActiveHandlers = 0;
  const mock = await startMockGateway((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    activeHandlers += 1;
    maxActiveHandlers = Math.max(maxActiveHandlers, activeHandlers);
    if (url.pathname.endsWith('/health')) healthRequests += 1;
    setTimeout(() => {
      activeHandlers -= 1;
      if (url.pathname.endsWith('/health')) {
        writeJson(res, 200, { ok: true });
      } else if (url.pathname.endsWith('/status')) {
        writeJson(res, 200, {
          model_ready: true,
          playwright_enabled: false,
          playwright_ready: false,
          git_access: false,
          busy: false,
          current_task_id: null,
          queue_counts: { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0, interrupted: 0 },
          queued: 0,
          running: 0,
        });
      } else {
        writeJson(res, 404, { error: 'not found' });
      }
    }, 80);
  });

  const poller = new StatusPoller({
    members: [{ route: 'one', docker_name: 'factory-one', model: 'm' }],
    gatewayUrl: mock.url,
    token: 'tok',
    requestTimeoutMs: 1000,
    initialRetryBaseMs: 20,
    initialRetryMaxMs: 50,
  });

  const p1 = poller.pollOnce();
  const p2 = poller.pollOnce();
  assert.equal(p1, p2);
  await Promise.all([p1, p2]);
  assert.equal(healthRequests, 1);
  assert.equal(maxActiveHandlers, 2);

  const started = poller.start();
  assert.equal(started, undefined);
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline && healthRequests < 2) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  poller.stop();
  assert.ok(healthRequests >= 2);
});

test('status poller retries quickly with backoff while gateway is starting', async () => {
  const poller = new StatusPoller({
    members: [{ route: 'one', docker_name: 'factory-one', model: 'm' }],
    gatewayUrl: 'http://127.0.0.1:1',
    token: 'tok',
    intervalMs: 60000,
    requestTimeoutMs: 100,
    initialRetryBaseMs: 10,
    initialRetryMaxMs: 30,
  });
  poller.start();
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline && poller.getStatusSnapshot().poll.initialRetryCount < 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const snapshot = poller.getStatusSnapshot();
  poller.stop();
  assert.ok(snapshot.poll.initialRetryCount >= 1);
  assert.equal(snapshot.poll.intervalMs, 60000);
  assert.ok(snapshot.poll.lastError);
  assert.equal(snapshot.members[0].health, 'unreachable');
});

test('status poller includes isolated member environments, skips disabled engines and keeps health on failure', async () => {
  const token = 'poll-env-secret-token';
  const requests = [];
  let failEnvironment = false;
  let environmentDelayMs = 0;
  const mock = await startMockGateway((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    requests.push({ path: url.pathname, auth: req.headers.authorization || null });
    const route = url.pathname.split('/')[2];
    if (url.pathname === `/v1/${route}/health`) {
      writeJson(res, 200, { ok: true });
      return;
    }
    if (url.pathname === `/v1/${route}/status`) {
      if (req.headers.authorization !== `Bearer ${token}`) {
        writeJson(res, 401, { error: 'unauthorized' });
        return;
      }
      writeJson(res, 200, {
        model_ready: true,
        playwright_enabled: false,
        playwright_ready: false,
        git_access: false,
        busy: false,
        current_task_id: null,
        queue_counts: { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0, interrupted: 0 },
        queued: 0,
        running: 0,
      });
      return;
    }
    if (url.pathname === `/v1/${route}/environment`) {
      if (req.headers.authorization !== `Bearer ${token}`) {
        writeJson(res, 401, { error: 'unauthorized' });
        return;
      }
      const respond = () => {
        if (failEnvironment) {
          writeJson(res, 503, { error: `ENV_FAILURE_SECRET ${token}` });
          return;
        }
        writeJson(res, 200, {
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
          docker_host: 'unix:///private/poll.sock',
          environment: { SECRET: 'DROP_POLL_ENV' },
        });
      };
      if (environmentDelayMs > 0) {
        const timer = setTimeout(respond, environmentDelayMs);
        req.on('close', () => clearTimeout(timer));
        return;
      }
      respond();
      return;
    }
    writeJson(res, 404, { error: 'not found' });
  });

  const poller = new StatusPoller({
    members: [
      { route: 'qa', docker_name: 'factory-qa', model: 'm', docker_access: 'isolated' },
      { route: 'dev', docker_name: 'factory-dev', model: 'm' },
    ],
    gatewayUrl: mock.url,
    token,
    requestTimeoutMs: 1000,
  });

  const first = await poller.pollOnce();
  const qa = first.members.find((entry) => entry.route === 'qa');
  const dev = first.members.find((entry) => entry.route === 'dev');
  assert.equal(qa.health, 'healthy');
  assert.equal(qa.environment.state, 'ready');
  assert.equal(qa.environment.docker_access, 'isolated');
  assert.equal(qa.environment.running_containers, 2);
  assert.equal(qa.environment.containers_total, 3);
  assert.equal(qa.environment.cpu_usage_cores, 1.4);
  assert.equal(qa.environment.memory_usage_bytes, Math.round(3.2 * 1024 ** 3));
  assert.ok(!JSON.stringify(qa.environment).includes('DROP_POLL_ENV'));
  assert.ok(!JSON.stringify(qa.environment).includes('private/poll.sock'));
  assert.equal(dev.environment.state, 'disabled');
  assert.equal(dev.environment.docker_access, 'disabled');
  const envPaths = requests.filter((entry) => entry.path.endsWith('/environment'));
  assert.deepEqual(envPaths.map((entry) => entry.path), ['/v1/qa/environment']);
  assert.ok(envPaths.every((entry) => entry.auth === `Bearer ${token}`));

  failEnvironment = true;
  const second = await poller.pollOnce();
  const qaStale = second.members.find((entry) => entry.route === 'qa');
  assert.equal(qaStale.health, 'healthy');
  assert.equal(qaStale.reachable, true);
  assert.equal(qaStale.environment.state, 'stale');
  assert.equal(qaStale.environment.stale, true);
  assert.equal(qaStale.environment.running_containers, 2);
  assert.equal(qaStale.environment.memory_usage_bytes, Math.round(3.2 * 1024 ** 3));
  assert.ok(qaStale.environment.error);
  assert.ok(!JSON.stringify(second).includes(token));
  assert.ok(!JSON.stringify(second).includes('ENV_FAILURE_SECRET'));

  failEnvironment = false;
  const third = await poller.pollOnce();
  assert.equal(third.members.find((entry) => entry.route === 'qa').environment.state, 'ready');
});

test('environment fetch timeout is bounded and does not break member health', async () => {
  const mock = await startMockGateway((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.endsWith('/health')) {
      writeJson(res, 200, { ok: true });
      return;
    }
    if (url.pathname.endsWith('/status')) {
      writeJson(res, 200, {
        model_ready: true,
        playwright_enabled: false,
        playwright_ready: false,
        git_access: false,
        busy: false,
        current_task_id: null,
        queue_counts: { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0, interrupted: 0 },
        queued: 0,
        running: 0,
      });
      return;
    }
    if (url.pathname.endsWith('/environment')) {
      const timer = setTimeout(() => {
        if (!res.writableEnded) writeJson(res, 200, { state: 'ready', docker_access: 'isolated' });
      }, 300);
      req.on('close', () => clearTimeout(timer));
      return;
    }
    writeJson(res, 404, { error: 'not found' });
  });
  const started = Date.now();
  const result = await pollMember(
    { route: 'qa', docker_name: 'factory-qa', model: 'm', docker_access: 'isolated' },
    { gatewayUrl: mock.url, token: 'tok', timeoutMs: 50 },
  );
  assert.ok(Date.now() - started < 250);
  assert.equal(result.snapshot.health, 'healthy');
  assert.equal(result.snapshot.environment.state, 'unavailable');
  assert.match(result.snapshot.environment.error, /timed out/);
});
