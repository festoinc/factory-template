export const ENVIRONMENT_STATES = new Set([
  'disabled',
  'starting',
  'ready',
  'unavailable',
  'stale',
]);
export const MAX_CONTAINER_LIST = 100;
export const DEFAULT_LOG_TAIL = 100;
export const MAX_LOG_TAIL = 500;
export const MAX_LOG_BYTES = 64 * 1024;
export const CONTAINER_ID_RE = /^[a-f0-9]{12,64}$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function oneLine(value, max = 200) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > max ? `${cleaned.slice(0, max - 3)}...` : cleaned;
}

function nonNegativeFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function nonNegativeInteger(value) {
  const number = nonNegativeFinite(value);
  return number === null ? null : Math.floor(number);
}

function safeTimestamp(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64 || /[\r\n\u0000]/.test(trimmed)) return null;
  return trimmed;
}

function normalizeState(value, fallback = 'unavailable') {
  return typeof value === 'string' && ENVIRONMENT_STATES.has(value) ? value : fallback;
}

export function parseLogTailParam(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: DEFAULT_LOG_TAIL };
  }
  if (!/^\d+$/.test(raw)) {
    return { ok: false, error: `tail must be an integer between 1 and ${MAX_LOG_TAIL}` };
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_LOG_TAIL) {
    return { ok: false, error: `tail must be an integer between 1 and ${MAX_LOG_TAIL}` };
  }
  return { ok: true, value };
}

export function isValidContainerId(value) {
  return typeof value === 'string' && CONTAINER_ID_RE.test(value);
}

export function normalizeEnvironmentPayload(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const dockerAccess = source.docker_access === 'isolated' ? 'isolated' : 'disabled';
  let state = normalizeState(source.state, dockerAccess === 'disabled' ? 'disabled' : 'unavailable');
  if (dockerAccess === 'disabled') state = 'disabled';
  return {
    state,
    docker_access: dockerAccess,
    running_containers: nonNegativeInteger(source.running_containers),
    containers_total: nonNegativeInteger(source.containers_total),
    memory_usage_bytes: nonNegativeFinite(source.memory_usage_bytes),
    cpu_usage_cores: nonNegativeFinite(source.cpu_usage_cores),
    stale: source.stale === true || state === 'stale',
    updated_at: safeTimestamp(source.updated_at),
    collected_at: safeTimestamp(source.collected_at),
    error: oneLine(source.error),
  };
}

export function disabledEnvironment() {
  return {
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
}

export function unavailableEnvironment(error = 'Docker environment unavailable') {
  return {
    state: 'unavailable',
    docker_access: 'isolated',
    running_containers: null,
    containers_total: null,
    memory_usage_bytes: null,
    cpu_usage_cores: null,
    stale: false,
    updated_at: null,
    collected_at: null,
    error: oneLine(error) || 'Docker environment unavailable',
  };
}

export function mergeEnvironmentStale(previous, next) {
  if (!next) return previous || disabledEnvironment();
  if (next.state === 'disabled' || next.state === 'ready') return next;
  if (
    previous &&
    (previous.state === 'ready' || previous.state === 'stale') &&
    previous.collected_at
  ) {
    return {
      ...previous,
      state: 'stale',
      stale: true,
      error: next.error || previous.error || 'Docker environment data is stale',
    };
  }
  return next;
}

export function normalizeContainersPayload(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const dockerAccess = source.docker_access === 'isolated' ? 'isolated' : 'disabled';
  let state = normalizeState(source.state, dockerAccess === 'disabled' ? 'disabled' : 'unavailable');
  if (dockerAccess === 'disabled') state = 'disabled';
  const containers = [];
  if (Array.isArray(source.containers)) {
    for (const entry of source.containers) {
      if (!isPlainObject(entry)) continue;
      const id = typeof entry.id === 'string' ? entry.id.toLowerCase() : '';
      if (!CONTAINER_ID_RE.test(id)) continue;
      const name = oneLine(entry.name, 128);
      if (!name) continue;
      containers.push({
        id,
        name,
        state: oneLine(entry.state, 32) || 'unknown',
        status: oneLine(entry.status, 160) || '',
      });
      if (containers.length >= MAX_CONTAINER_LIST) break;
    }
  }
  return {
    state,
    docker_access: dockerAccess,
    containers,
    truncated: source.truncated === true,
    collected_at: safeTimestamp(source.collected_at),
    error: oneLine(source.error),
  };
}

export function normalizeLogsPayload(raw, expectedId, expectedTail) {
  const source = isPlainObject(raw) ? raw : {};
  const requestedId = typeof expectedId === 'string' ? expectedId.toLowerCase() : '';
  let containerId = typeof source.container_id === 'string' ? source.container_id.toLowerCase() : '';
  if (!CONTAINER_ID_RE.test(containerId)) containerId = requestedId;
  const tailValue =
    typeof source.tail === 'number' && Number.isInteger(source.tail) && source.tail >= 1 && source.tail <= MAX_LOG_TAIL
      ? source.tail
      : expectedTail;
  const rawContent = typeof source.content === 'string' ? source.content : '';
  let content = rawContent
    .replace(/\u0000/g, '')
    .replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  let truncated = source.truncated === true;
  const buffer = Buffer.from(content, 'utf8');
  if (buffer.length > MAX_LOG_BYTES) {
    content = buffer.subarray(buffer.length - MAX_LOG_BYTES).toString('utf8');
    truncated = true;
  }
  return {
    container_id: containerId,
    tail: tailValue,
    content,
    truncated,
    collected_at: safeTimestamp(source.collected_at),
  };
}

export function redactKnownSecrets(text, secrets) {
  if (typeof text !== 'string' || text.length === 0) return typeof text === 'string' ? text : '';
  let output = text;
  for (const secret of secrets || []) {
    if (typeof secret === 'string' && secret.length > 0) {
      output = output.split(secret).join('[REDACTED]');
    }
  }
  return output;
}
