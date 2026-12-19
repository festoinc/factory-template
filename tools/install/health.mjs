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

export async function waitForDockerHealth(docker, members, timeoutMs = 300000) {
  const pending = new Map(members.map((member) => [member.route, member]));
  const deadline = Date.now() + timeoutMs;

  while (pending.size > 0) {
    for (const [route, member] of [...pending.entries()]) {
      const info = docker.inspectContainer(member.name);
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
      if (health === 'unhealthy') {
        throw new HealthError(
          `Member ${route}: container ${member.name} reported Docker health "unhealthy"`,
          { route, container: member.name },
        );
      }
    }

    if (pending.size === 0) break;
    if (Date.now() >= deadline) {
      const remaining = [...pending.keys()].join(', ');
      throw new HealthError(
        `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for Docker health of member(s): ${remaining}`,
        { route: [...pending.keys()][0], container: `factory-${[...pending.keys()][0]}` },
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

export async function checkGatewayHealth({
  members,
  baseUrl,
  token,
  timeoutMs = 60000,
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
  }
}
