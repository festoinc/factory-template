import { HealthError } from './errors.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shortBody(text, max = 300) {
  const oneLine = String(text || '').replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}...` : oneLine;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal, redirect: 'manual' });
  } finally {
    clearTimeout(timer);
  }
}

export async function waitForDockerHealth(docker, members, timeoutMs = 300000, {
  now = Date.now, pause = sleep, onProgress = () => {},
} = {}) {
  const pending = new Map(members.map((member) => [member.route, member]));
  const deadline = now() + timeoutMs;
  const lastHealth = new Map();

  while (pending.size > 0) {
    for (const [route, member] of [...pending.entries()]) {
      const remainingMs = deadline - now();
      if (remainingMs <= 0) break;
      let info;
      try {
        info = docker.inspectContainer(member.name, { timeoutMs: remainingMs });
      } catch (error) {
        if (now() >= deadline) break;
        throw error;
      }
      if (!info) {
        throw new HealthError(
          `Member ${route}: container ${member.name} disappeared while waiting for health`,
          { route, container: member.name },
        );
      }
      const running = info.State && info.State.Running === true;
      const status = (info.State && info.State.Status) || 'unknown';
      const health =
        (info.State && info.State.Health && info.State.Health.Status) || 'none';

      if (!running) {
        throw new HealthError(
          `Member ${route}: container ${member.name} is not running (status: ${status})`,
          { route, container: member.name },
        );
      }
      if (health === 'healthy') {
        pending.delete(route);
        continue;
      }
      // The entrypoint installs Chromium before starting the HTTP server. Docker
      // can exhaust its health retries while that setup is still making progress.
      if (health === 'unhealthy' && lastHealth.get(route) !== health) {
        onProgress(`Member ${route}: still running but unhealthy. Waiting for startup within the ${timeoutMs} ms Docker health deadline.`);
      }
      lastHealth.set(route, health);
    }

    if (pending.size === 0) break;
    if (now() >= deadline) {
      const [first] = pending.values();
      const remaining = [...pending.keys()].map(route => `${route} (${lastHealth.get(route) ?? 'unknown'})`).join(', ');
      throw new HealthError(
        `Timed out after ${timeoutMs} ms waiting for Docker health of ${remaining}. Check docker logs ${first.name}. For slow startup increase FACTORY_INSTALL_DOCKER_HEALTH_TIMEOUT_MS.`,
        { route: first.route, container: first.name },
      );
    }
    await pause(Math.min(1000, Math.max(1, deadline - now())));
  }
}

export async function waitForContainerDockerHealth(
  docker,
  { container, label = 'Container' },
  timeoutMs = 300000,
) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const info = docker.inspectContainer(container);
    if (!info) {
      throw new HealthError(
        `${label}: container ${container} disappeared while waiting for health`,
        { uiFailure: label === 'UI' },
      );
    }
    const state = info.State || {};
    const running = state.Running === true;
    const status = state.Status || 'unknown';
    const health = (state.Health && state.Health.Status) || 'none';
    if (!running) {
      throw new HealthError(
        `${label}: container ${container} is not running (status: ${status})`,
        { uiFailure: label === 'UI' },
      );
    }
    if (health === 'healthy') return;
    if (health === 'unhealthy') {
      throw new HealthError(
        `${label}: container ${container} reported Docker health "unhealthy"`,
        { uiFailure: label === 'UI' },
      );
    }
    if (Date.now() >= deadline) {
      throw new HealthError(
        `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for Docker health of ${label.toLowerCase()} container ${container}`,
        { uiFailure: label === 'UI' },
      );
    }
    await sleep(1000);
  }
}

async function waitForExpectedResponse({
  url,
  options,
  expectedStatus,
  label,
  timeoutMs,
  validateBody,
  details = {},
}) {
  const deadline = Date.now() + timeoutMs;
  let lastProblem = 'no response';
  while (true) {
    try {
      const response = await fetchWithTimeout(url, options, 5000);
      const body = await response.text();
      if (response.status === expectedStatus) {
        if (!validateBody) return body;
        const bodyProblem = validateBody(body);
        if (!bodyProblem) return body;
        lastProblem = bodyProblem;
      } else {
        lastProblem = `expected HTTP ${expectedStatus}, got HTTP ${response.status} (${shortBody(body)})`;
      }
    } catch (err) {
      lastProblem = err && err.message ? err.message : String(err);
    }
    if (Date.now() >= deadline) {
      throw new HealthError(
        `${label}: ${lastProblem}`,
        { gatewayHealthFailure: true, ...details },
      );
    }
    await sleep(500);
  }
}

function validateHealthBody(body) {
  try {
    const parsed = JSON.parse(body);
    if (parsed && parsed.ok === true) return null;
    return `expected JSON {"ok":true}, got ${shortBody(body)}`;
  } catch {
    return `expected JSON {"ok":true}, got ${shortBody(body)}`;
  }
}

function validateDocumentBody(forbiddenValues = []) {
  return (body) => {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      return `expected JSON document response, got ${shortBody(body)}`;
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      typeof parsed.file !== 'string' ||
      typeof parsed.filename !== 'string' ||
      typeof parsed.content !== 'string'
    ) {
      return 'document response is missing file, filename, or content';
    }
    for (const value of forbiddenValues) {
      if (typeof value === 'string' && value.length > 0 && body.includes(value)) {
        return 'document response contains a forbidden secret value';
      }
    }
    return null;
  };
}

function makeUiRootValidator(forbiddenValues = []) {
  return (body) => {
    if (!body || body.trim().length === 0) return 'expected non-empty UI HTML body';
    for (const value of forbiddenValues) {
      if (typeof value === 'string' && value.length > 0 && body.includes(value)) {
        return 'UI root response contains a forbidden secret value';
      }
    }
    return null;
  };
}

function makeUiConfigValidator(forbiddenValues = [], { expectedGeneration = null, expectedRoutes = null } = {}) {
  return (body) => {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      return `expected JSON config response, got ${shortBody(body)}`;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return 'expected JSON object from /api/ui/config';
    }
    if (!('provider' in parsed) || !Array.isArray(parsed.members)) {
      return 'config response is missing provider or members';
    }
    if (expectedGeneration !== null) {
      const generation = parsed.snapshot && typeof parsed.snapshot.generation === 'string'
        ? parsed.snapshot.generation
        : null;
      if (generation !== expectedGeneration) {
        return `UI config generation ${generation ?? 'missing'} does not match expected ${expectedGeneration}`;
      }
    }
    if (Array.isArray(expectedRoutes)) {
      const actual = parsed.members
        .map((member) => (member && typeof member.route === 'string' ? member.route : ''))
        .sort();
      const expected = [...expectedRoutes].sort();
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        return `UI roster ${actual.join(', ')} does not match expected ${expected.join(', ')}`;
      }
    }
    for (const value of forbiddenValues) {
      if (typeof value === 'string' && value.length > 0 && body.includes(value)) {
        return 'config response contains a forbidden secret value';
      }
    }
    return null;
  };
}

function basicAuthHeader(uiUser, uiPass) {
  return `Basic ${Buffer.from(`${uiUser}:${uiPass}`, 'utf8').toString('base64')}`;
}

export async function checkUiHealth({
  baseUrl,
  timeoutMs = 60000,
  forbiddenValues = [],
  uiUser,
  uiPass,
  expectedGeneration = null,
  expectedRoutes = null,
}) {
  const authHeaders = { Authorization: basicAuthHeader(uiUser, uiPass) };

  await waitForExpectedResponse({
    url: `${baseUrl}/ui/`,
    options: { method: 'GET' },
    expectedStatus: 401,
    label: 'GET /ui/ without auth (expected 401)',
    timeoutMs: Math.min(timeoutMs, 10000),
    details: { uiFailure: true },
  });
  await waitForExpectedResponse({
    url: `${baseUrl}/ui/`,
    options: { method: 'GET', headers: authHeaders },
    expectedStatus: 200,
    label: 'GET /ui/ through nginx with Basic auth (UI)',
    timeoutMs,
    validateBody: makeUiRootValidator(forbiddenValues),
    details: { uiFailure: true },
  });
  await waitForExpectedResponse({
    url: `${baseUrl}/api/ui/config`,
    options: { method: 'GET' },
    expectedStatus: 401,
    label: 'GET /api/ui/config without auth (expected 401)',
    timeoutMs: Math.min(timeoutMs, 10000),
    details: { uiFailure: true },
  });
  await waitForExpectedResponse({
    url: `${baseUrl}/api/ui/config`,
    options: { method: 'GET', headers: authHeaders },
    expectedStatus: 200,
    label: 'GET /api/ui/config through nginx with Basic auth (UI)',
    timeoutMs,
    validateBody: makeUiConfigValidator(forbiddenValues, { expectedGeneration, expectedRoutes }),
    details: { uiFailure: true },
  });
}

export async function checkGatewayHealth({
  members,
  baseUrl,
  token,
  timeoutMs = 60000,
  retiredRoutes = [],
}) {
  for (const member of members) {
    const route = member.route;
    const healthUrl = `${baseUrl}/v1/${route}/health`;
    await waitForExpectedResponse({
      url: healthUrl,
      options: { method: 'GET' },
      expectedStatus: 200,
      label: `GET /v1/${route}/health through nginx`,
      timeoutMs,
      validateBody: validateHealthBody,
      details: { route, container: member.name },
    });

    const statusUrl = `${baseUrl}/v1/${route}/status`;
    await waitForExpectedResponse({
      url: statusUrl,
      options: { method: 'GET' },
      expectedStatus: 401,
      label: `GET /v1/${route}/status without Authorization (expected 401)`,
      timeoutMs: Math.min(timeoutMs, 10000),
      details: { route, container: member.name },
    });

    await waitForExpectedResponse({
      url: statusUrl,
      options: {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      },
      expectedStatus: 200,
      label: `GET /v1/${route}/status with Authorization Bearer token (expected 200)`,
      timeoutMs: Math.min(timeoutMs, 10000),
      details: { route, container: member.name },
    });

    const documentUrl = `${baseUrl}/v1/${route}/files/agents-md`;
    await waitForExpectedResponse({
      url: documentUrl,
      options: { method: 'GET' },
      expectedStatus: 401,
      label: `GET /v1/${route}/files/agents-md without Authorization (expected 401)`,
      timeoutMs: Math.min(timeoutMs, 10000),
      details: { route, container: member.name },
    });
    await waitForExpectedResponse({
      url: documentUrl,
      options: {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      },
      expectedStatus: 200,
      label: `GET /v1/${route}/files/agents-md with Authorization Bearer token (expected 200)`,
      timeoutMs: Math.min(timeoutMs, 10000),
      validateBody: validateDocumentBody([token]),
      details: { route, container: member.name },
    });
  }
  for (const route of retiredRoutes) {
    await waitForExpectedResponse({
      url: `${baseUrl}/v1/${route}/health`,
      options: { method: 'GET' },
      expectedStatus: 404,
      label: `retired route /v1/${route}/health (expected 404)`,
      timeoutMs: Math.min(timeoutMs, 10000),
    });
  }
}
