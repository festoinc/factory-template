let secrets = [];

export function setSecrets(values) {
  const seen = new Set();
  const list = [];
  for (const raw of values || []) {
    if (typeof raw !== 'string') continue;
    for (const value of [raw, raw.trim()]) {
      if (!value || seen.has(value)) continue;
      seen.add(value);
      list.push(value);
    }
  }
  list.sort((a, b) => b.length - a.length);
  secrets = list;
}

export function redact(text) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join('[REDACTED]');
  }
  return out;
}
