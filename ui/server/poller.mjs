import {
  disabledEnvironment,
  mergeEnvironmentStale,
  normalizeEnvironmentPayload,
  unavailableEnvironment,
} from './environment.mjs';

export const DEFAULT_POLL_INTERVAL_MS = 60000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
const TASK_MESSAGE_PREVIEW_MAX = 200;
export const LIFECYCLE_STATES = ['ready', 'draining', 'held', 'retired'];
export const QUEUE_STATUSES = [
  'queued',
  'running',
  'done',
  'failed',
  'cancelled',
  'interrupted',
];

export function parsePositiveIntEnv(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

export function resolvePollIntervalMs(env = process.env) {
  return parsePositiveIntEnv(env.UI_POLL_INTERVAL_MS, DEFAULT_POLL_INTERVAL_MS);
}

export function resolveRequestTimeoutMs(env = process.env) {
  return parsePositiveIntEnv(env.UI_REQUEST_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS);
}

function nowIso() {
  return new Date().toISOString();
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function oneLine(text, max = 160) {
  const normalized = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, max)}...`;
}

function previewMessage(message) {
  if (typeof message !== 'string') return '';
  return oneLine(message, TASK_MESSAGE_PREVIEW_MAX);
}

function errorMessage(error) {
  if (!error) return 'unknown error';
  if (typeof error === 'string') return error;
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return 'request timed out';
  const cause = error.cause;
  if (cause && typeof cause === 'object') {
    if (typeof cause.code === 'string') return `request failed (${cause.code})`;
    if (typeof cause.message === 'string') return `request failed (${oneLine(cause.message, 120)})`;
  }
  return oneLine(error.message || String(error), 160);
}

function authHeaders(token) {
  if (typeof token !== 'string' || token.length === 0) return {};
  return { Authorization: `Bearer ${token}` };
}

async function fetchEndpoint(url, headers, { timeoutMs, signal } = {}) {
  const controller = new AbortController();
  let timedOut = false;
  let externalAborted = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = () => {
    externalAborted = true;
    controller.abort();
  };
  if (signal) {
    if (signal.aborted) onExternalAbort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: controller.signal,
    });
    const text = await response.text();
    return { status: response.status, ok: response.status >= 200 && response.status < 300, text };
  } catch (error) {
    if (externalAborted) {
      return { status: null, ok: false, networkError: true, error: 'poll aborted' };
    }
    if (timedOut) {
      return {
        status: null,
        ok: false,
        networkError: true,
        error: `timed out after ${timeoutMs}ms`,
      };
    }
    return { status: null, ok: false, networkError: true, error: errorMessage(error) };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}

function normalizeQueueCounts(status) {
  const source = isPlainObject(status.queue_counts) ? status.queue_counts : {};
  const counts = {};
  for (const key of QUEUE_STATUSES) {
    let value = source[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      value =
        (key === 'queued' || key === 'running') && typeof status[key] === 'number'
          ? status[key]
          : 0;
    }
    counts[key] = Math.max(0, Math.floor(value));
  }
  return counts;
}

function summarizeTask(task) {
  const message = previewMessage(task.message);
  return {
    id: typeof task.id === 'string' ? task.id : null,
    status: typeof task.status === 'string' ? task.status : 'unknown',
    message,
    message_preview: message,
    started_at: typeof task.started_at === 'string' ? task.started_at : null,
    finished_at: typeof task.finished_at === 'string' ? task.finished_at : null,
    created_at: typeof task.created_at === 'string' ? task.created_at : null,
  };
}

export function classifyHealth({ healthOk, statusOk, status }) {
  if (!healthOk || !statusOk || !isPlainObject(status)) return 'unreachable';
  const modelReady = status.model_ready === true;
  const playwrightEnabled = status.playwright_enabled === true;
  const playwrightReady = status.playwright_ready === true;
  if (!modelReady) return 'degraded';
  if (playwrightEnabled && !playwrightReady) return 'degraded';
  return 'healthy';
}

export function initialMemberResult(member) {
  return {
    route: member.route,
    docker_name: member.docker_name ?? `factory-${member.route}`,
    model: member.model ?? null,
    health: 'unreachable',
    reachable: false,
    error: 'Status has not been polled yet',
    errors: { health: null, status: null, task: null, environment: null },
    health_ok: false,
    status_ok: false,
    busy: null,
    current_task_id: null,
    current_task: null,
    queue_counts: null,
    queued: null,
    running: null,
    admission_state: null,
    flags: {
      model_ready: null,
      git_access: null,
      playwright_enabled: null,
      playwright_ready: null,
    },
    model_ready: null,
    git_access: null,
    playwright_enabled: null,
    playwright_ready: null,
    session_id: null,
    uptime: null,
    lastChecked: null,
    lastSuccessAt: null,
    updatedAt: null,
    environment:
      member.docker_access === 'isolated'
        ? {
            ...unavailableEnvironment(null),
            state: 'starting',
            error: null,
          }
        : disabledEnvironment(),
  };
}

function resolveMemberDockerAccess(member) {
  return member && member.docker_access === 'isolated' ? 'isolated' : 'disabled';
}

function resolveEnvironmentFromResponse(dockerAccess, envRes) {
  if (dockerAccess === 'disabled') return disabledEnvironment();
  if (envRes && envRes.status === 200) {
    try {
      const parsed = JSON.parse(envRes.text);
      if (isPlainObject(parsed)) {
        return normalizeEnvironmentPayload(parsed);
      }
      return unavailableEnvironment('Invalid member environment response');
    } catch {
      return unavailableEnvironment('Invalid JSON from member environment endpoint');
    }
  }
  if (envRes && envRes.status !== null) {
    if (envRes.status === 404) {
      return unavailableEnvironment('Member environment endpoint unavailable');
    }
    if (envRes.status === 503) {
      return unavailableEnvironment('Dedicated Docker environment unavailable');
    }
    if (envRes.status === 504) {
      return unavailableEnvironment('Docker environment request timed out');
    }
    return unavailableEnvironment('Member environment endpoint unavailable');
  }
  if (envRes && /timed out/i.test(envRes.error || '')) {
    return unavailableEnvironment('Docker environment request timed out');
  }
  return unavailableEnvironment('Member environment unavailable');
}

export async function pollMember(member, options) {
  const {
    gatewayUrl,
    token,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    signal,
  } = options;
  const base = `${String(gatewayUrl).replace(/\/+$/, '')}/v1/${member.route}`;
  const auth = authHeaders(token);
  const checkedAt = nowIso();

  const dockerAccess = resolveMemberDockerAccess(member);
  const [healthRes, statusRes, envRes] = await Promise.all([
    fetchEndpoint(`${base}/health`, {}, { timeoutMs, signal }),
    fetchEndpoint(`${base}/status`, auth, { timeoutMs, signal }),
    dockerAccess === 'isolated'
      ? fetchEndpoint(`${base}/environment`, auth, { timeoutMs, signal })
      : Promise.resolve(null),
  ]);
  const environment = resolveEnvironmentFromResponse(dockerAccess, envRes);

  const gatewayResponded = healthRes.status !== null || statusRes.status !== null;
  const errors = { health: null, status: null, task: null, environment: null };
  if (environment.error) errors.environment = environment.error;

  const healthOk = healthRes.status === 200;
  if (!healthOk) {
    errors.health =
      healthRes.status !== null ? `HTTP ${healthRes.status}` : healthRes.error || 'request failed';
  }

  let statusOk = statusRes.status === 200;
  let status = null;
  if (!statusOk) {
    errors.status =
      statusRes.status !== null ? `HTTP ${statusRes.status}` : statusRes.error || 'request failed';
  } else {
    try {
      const parsed = JSON.parse(statusRes.text);
      if (!isPlainObject(parsed)) {
        statusOk = false;
        errors.status = 'invalid status payload';
      } else {
        status = parsed;
      }
    } catch {
      statusOk = false;
      errors.status = 'invalid JSON from /status';
    }
  }

  const baseResult = initialMemberResult(member);
  const result = {
    ...baseResult,
    lastChecked: checkedAt,
    errors,
    environment,
  };

  if (!healthOk || !statusOk || !status) {
    result.health = 'unreachable';
    result.reachable = false;
    result.error = [
      errors.health ? `health: ${errors.health}` : null,
      errors.status ? `status: ${errors.status}` : null,
    ]
      .filter(Boolean)
      .join('; ');
    return { snapshot: result, gatewayResponded };
  }

  const playwrightEnabled = status.playwright_enabled === true;
  const playwrightReady = status.playwright_ready === true;
  const modelReady = status.model_ready === true;
  const gitAccess = status.git_access === true;
  const busy = status.busy === true;
  const currentTaskId =
    typeof status.current_task_id === 'string' && status.current_task_id.length > 0
      ? status.current_task_id
      : null;
  const queueCounts = normalizeQueueCounts(status);
  const admissionState =
    typeof status.admission_state === 'string' && LIFECYCLE_STATES.includes(status.admission_state)
      ? status.admission_state
      : null;

  let currentTask = null;
  if (busy && currentTaskId) {
    const taskRes = await fetchEndpoint(
      `${base}/tasks/${encodeURIComponent(currentTaskId)}`,
      auth,
      { timeoutMs, signal },
    );
    if (taskRes.status === 200) {
      try {
        const parsedTask = JSON.parse(taskRes.text);
        if (isPlainObject(parsedTask)) currentTask = summarizeTask(parsedTask);
        else errors.task = 'invalid task payload';
      } catch {
        errors.task = 'invalid JSON from /tasks';
      }
    } else {
      errors.task =
        taskRes.status !== null ? `HTTP ${taskRes.status}` : taskRes.error || 'request failed';
    }
  }

  const health = classifyHealth({ healthOk, statusOk, status });
  result.health = health;
  result.reachable = true;
  result.health_ok = true;
  result.status_ok = true;
  result.busy = busy;
  result.admission_state = admissionState;
  result.current_task_id = currentTaskId;
  result.current_task = currentTask;
  result.queue_counts = queueCounts;
  result.queued = queueCounts.queued;
  result.running = queueCounts.running;
  result.flags = {
    model_ready: modelReady,
    git_access: gitAccess,
    playwright_enabled: playwrightEnabled,
    playwright_ready: playwrightReady,
  };
  result.model_ready = modelReady;
  result.git_access = gitAccess;
  result.playwright_enabled = playwrightEnabled;
  result.playwright_ready = playwrightReady;
  result.session_id = typeof status.session_id === 'string' ? status.session_id : null;
  result.uptime =
    typeof status.uptime === 'number' && Number.isFinite(status.uptime)
      ? Math.max(0, Math.floor(status.uptime))
      : null;
  result.lastSuccessAt = checkedAt;
  result.updatedAt = checkedAt;
  result.error = errors.task ? `task: ${errors.task}` : null;
  return { snapshot: result, gatewayResponded };
}

export class StatusPoller {
  constructor(options) {
    this.members = Array.isArray(options.members)
      ? options.members.map((member) => ({
          route: member.route,
          docker_name: member.docker_name ?? `factory-${member.route}`,
          model: member.model ?? null,
          docker_access: member.docker_access === 'isolated' ? 'isolated' : 'disabled',
        }))
      : [];
    this.gatewayUrl = options.gatewayUrl || 'http://factory-nginx';
    this.token = typeof options.token === 'string' ? options.token : '';
    this.intervalMs = parsePositiveIntEnv(
      options.intervalMs,
      DEFAULT_POLL_INTERVAL_MS,
    );
    this.requestTimeoutMs = parsePositiveIntEnv(
      options.requestTimeoutMs,
      DEFAULT_REQUEST_TIMEOUT_MS,
    );
    this.initialRetryBaseMs = parsePositiveIntEnv(options.initialRetryBaseMs, 500);
    this.initialRetryMaxMs = parsePositiveIntEnv(options.initialRetryMaxMs, 5000);

    this.results = new Map();
    for (const member of this.members) {
      this.results.set(member.route, initialMemberResult(member));
    }
    this.lastUpdated = null;
    this.hasSeenGatewayResponse = false;
    this.running = false;
    this.timer = null;
    this.inFlightPromise = null;
    this.currentPollController = null;
    this.pollState = {
      intervalMs: this.intervalMs,
      requestTimeoutMs: this.requestTimeoutMs,
      inFlight: false,
      lastStartedAt: null,
      lastCompletedAt: null,
      lastError: null,
      consecutiveFailures: 0,
      initialRetryCount: 0,
      nextPollAt: null,
      state: 'idle',
    };
  }

  async _doPoll() {
    const startedAt = nowIso();
    this.pollState.lastStartedAt = startedAt;
    this.pollState.state = 'polling';
    const controller = new AbortController();
    this.currentPollController = controller;

    try {
      const outcomes = await Promise.all(
        this.members.map((member) =>
          pollMember(member, {
            gatewayUrl: this.gatewayUrl,
            token: this.token,
            timeoutMs: this.requestTimeoutMs,
            signal: controller.signal,
          }),
        ),
      );

      let anyGatewayResponse = false;
      let firstGatewayError = null;
      for (const outcome of outcomes) {
        const snapshot = outcome.snapshot;
        if (outcome.gatewayResponded) anyGatewayResponse = true;
        if (!outcome.gatewayResponded && !firstGatewayError) {
          firstGatewayError = snapshot.error || 'no response from gateway';
        }
        const previous = this.results.get(snapshot.route);
        if (!snapshot.lastSuccessAt && previous && previous.lastSuccessAt) {
          snapshot.lastSuccessAt = previous.lastSuccessAt;
        }
        snapshot.environment = mergeEnvironmentStale(
          previous && previous.environment,
          snapshot.environment,
        );
        snapshot.updatedAt = snapshot.lastSuccessAt || snapshot.lastChecked;
        this.results.set(snapshot.route, snapshot);
      }

      const completedAt = nowIso();
      this.lastUpdated = completedAt;
      this.pollState.lastCompletedAt = completedAt;
      if (anyGatewayResponse) {
        this.hasSeenGatewayResponse = true;
        this.pollState.consecutiveFailures = 0;
        this.pollState.lastError = null;
        this.pollState.state = 'ok';
      } else {
        this.hasSeenGatewayResponse = this.hasSeenGatewayResponse === true;
        this.pollState.consecutiveFailures += 1;
        this.pollState.lastError = firstGatewayError || 'gateway unavailable';
        this.pollState.state = 'error';
      }
    } finally {
      if (this.currentPollController === controller) this.currentPollController = null;
    }
  }

  pollOnce() {
    if (this.inFlightPromise) return this.inFlightPromise;
    this.pollState.inFlight = true;
    this.pollState.state = 'polling';
    const run = (async () => {
      try {
        await this._doPoll();
      } catch (error) {
        this.pollState.lastError = errorMessage(error);
        this.pollState.consecutiveFailures += 1;
        this.pollState.state = 'error';
      } finally {
        this.pollState.inFlight = false;
        this.pollState.lastCompletedAt = this.pollState.lastCompletedAt || nowIso();
        this.inFlightPromise = null;
      }
      return this.getStatusSnapshot();
    })();
    this.inFlightPromise = run;
    return run;
  }

  start() {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      let delay = this.intervalMs;
      try {
        await this.pollOnce();
      } catch {
        // pollOnce reports internal failures through pollState.
      }
      if (!this.running) return;
      if (!this.hasSeenGatewayResponse) {
        const attempt = this.pollState.initialRetryCount;
        delay = Math.min(
          this.initialRetryMaxMs,
          this.initialRetryBaseMs * 2 ** Math.min(attempt, 10),
        );
        this.pollState.initialRetryCount = attempt + 1;
      } else {
        delay = this.intervalMs;
        this.pollState.initialRetryCount = 0;
      }
      this.pollState.nextPollAt = new Date(Date.now() + delay).toISOString();
      this.timer = setTimeout(() => {
        this.timer = null;
        void loop();
      }, delay);
    };
    void loop();
  }

  stop() {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.currentPollController) {
      this.currentPollController.abort();
      this.currentPollController = null;
    }
    this.pollState.nextPollAt = null;
  }

  getStatusSnapshot() {
    const members = this.members
      .map((member) => this.results.get(member.route))
      .filter(Boolean)
      .map((entry) => ({
        ...entry,
        errors: { ...entry.errors },
        flags: { ...entry.flags },
        queue_counts: entry.queue_counts ? { ...entry.queue_counts } : null,
        current_task: entry.current_task ? { ...entry.current_task } : null,
        environment: entry.environment ? { ...entry.environment } : disabledEnvironment(),
      }));
    return {
      lastUpdated: this.lastUpdated,
      poll: {
        ...this.pollState,
        intervalMs: this.intervalMs,
        requestTimeoutMs: this.requestTimeoutMs,
        inFlight: this.pollState.inFlight,
        gatewaySeen: this.hasSeenGatewayResponse,
      },
      members,
    };
  }
}
