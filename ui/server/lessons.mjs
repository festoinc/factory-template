import { createHmac } from 'node:crypto';

const severities = ['normal', 'important', 'critical'];
const decisions = ['approved', 'rejected'];

async function readDecision(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1024) return null;
  }
  try {
    const data = JSON.parse(body);
    if (!decisions.includes(data?.status) || !severities.includes(data?.severity)) return null;
    return { status: data.status, severity: data.severity };
  } catch {
    return null;
  }
}

function validLesson(item) {
  return item && /^lsn_[a-f0-9]{24}$/.test(item.id) &&
    ['title', 'lesson', 'task_id', 'created_at'].every((key) => typeof item[key] === 'string') &&
    ['pending', ...decisions].includes(item.status) &&
    severities.includes(item.severity) && severities.includes(item.proposed_severity);
}

export async function proxyLessons(req, { route, id, gatewayUrl, token, reviewKey, fetchImpl, timeoutMs }) {
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  let body;
  let url = `${gatewayUrl.replace(/\/+$/, '')}/v1/${encodeURIComponent(route)}/lessons`;
  if (id) {
    // Basic credentials are ambient in browsers. Require a same-origin JSON fetch.
    if (req.headers['x-lesson-review'] !== '1' ||
        req.headers['content-type']?.split(';')[0] !== 'application/json' ||
        (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
      return [403, { error: 'Use the dashboard to review lessons.' }];
    }
    if (!reviewKey) return [503, { error: 'Lesson review is not configured.' }];
    const decision = await readDecision(req);
    if (!decision) return [400, { error: 'Invalid decision or severity.' }];
    url += `/${id}/review`;
    headers['X-Lesson-Review-Key'] = createHmac('sha256', reviewKey).update(route).digest('hex');
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(decision);
  }

  try {
    const response = await fetchImpl(url, {
      method: id ? 'POST' : 'GET', headers, body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 409) return [409, { error: 'This lesson has already been reviewed.' }];
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (id ? validLesson(data) && data.id === id : Array.isArray(data) && data.every(validLesson)) {
      return [200, data];
    }
  } catch {
    // Never forward member error text or credentials to the browser.
  }
  return [502, { error: id ? 'Could not confirm publication. Check the latest status and retry if needed.' : 'Lessons unavailable.' }];
}
