const REQUIRED_DAEMON_LABELS = Object.freeze({
  'factory.managed': 'true',
  'factory.role': 'docker',
});

export function parseDockerDaemonLabels(rawLabels, { route } = {}) {
  if (typeof route !== 'string' || route.length === 0) {
    throw new Error('expected Docker daemon route is missing for identity verification');
  }
  if (!Array.isArray(rawLabels)) {
    throw new Error('Docker daemon .Labels must be a JSON string array, not an object or scalar');
  }
  const labels = new Map();
  for (const entry of rawLabels) {
    if (typeof entry !== 'string') {
      throw new Error('Docker daemon .Labels contains a non-string entry');
    }
    const equals = entry.indexOf('=');
    if (equals <= 0) {
      throw new Error(`Docker daemon .Labels contains a malformed entry: ${JSON.stringify(entry)}`);
    }
    const key = entry.slice(0, equals);
    const value = entry.slice(equals + 1);
    if (labels.has(key) && labels.get(key) !== value) {
      throw new Error(
        `Docker daemon .Labels has conflicting values for ${key}: ${JSON.stringify(labels.get(key))} and ${JSON.stringify(value)}`,
      );
    }
    labels.set(key, value);
  }
  const expected = { ...REQUIRED_DAEMON_LABELS, 'factory.route': route };
  for (const [key, value] of Object.entries(expected)) {
    if (!labels.has(key)) {
      throw new Error(`Docker daemon identity is missing required label ${key}=${value}`);
    }
    if (labels.get(key) !== value) {
      throw new Error(
        `Docker daemon identity mismatch for ${key}: expected ${JSON.stringify(value)}, got ${JSON.stringify(labels.get(key))}`,
      );
    }
  }
  return Object.fromEntries(labels.entries());
}

export function parseDockerDaemonLabelsJson(rawText, expected) {
  let parsed;
  try {
    parsed = JSON.parse(String(rawText ?? '').trim());
  } catch {
    throw new Error('Docker daemon .Labels is not valid JSON');
  }
  return parseDockerDaemonLabels(parsed, expected);
}

export function parseDockerInfoIdentity(stdout, expected) {
  const text = String(stdout ?? '').trim();
  const separator = text.indexOf('|');
  if (separator <= 0) {
    throw new Error('Docker info identity probe returned an unexpected response');
  }
  const version = text.slice(0, separator).trim();
  if (!version) {
    throw new Error('Docker info identity probe did not report ServerVersion');
  }
  const labels = parseDockerDaemonLabelsJson(text.slice(separator + 1), expected);
  return { version, route: expected.route, labels };
}
