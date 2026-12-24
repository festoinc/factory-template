import { proxyLessons } from './lessons.mjs';
import { matchTrainingPath, proxyTraining, validateReviewId, validateTaskId } from './training.mjs';
import {
  isValidContainerId,
  normalizeContainersPayload,
  normalizeEnvironmentPayload,
  normalizeLogsPayload,
  parseLogTailParam,
  redactKnownSecrets,
} from './environment.mjs';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';

const MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.map', 'application/json; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
]);

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
  );
}
function sendJson(res, status, body, headOnly = false) {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload));
  res.setHeader('Cache-Control', 'no-store');
  if (headOnly) {
    res.end();
    return;
  }
  res.end(payload);
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8', headOnly = false) {
  if (res.writableEnded) return;
  const payload = Buffer.from(text);
  res.statusCode = status;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', payload.length);
  if (headOnly) {
    res.end();
    return;
  }
  res.end(payload);
}

function decodePathSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function serveStaticFile(res, filePath, method, cacheControl) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES.get(ext) || 'application/octet-stream';
  res.statusCode = 200;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', stat.size);
  res.setHeader('Cache-Control', cacheControl);
  if (method === 'HEAD') {
    res.end();
    return true;
  }
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) {
      sendText(res, 500, 'Internal server error');
    } else {
      res.end();
    }
  });
  stream.pipe(res);
  return true;
}

function safeEqualString(a, b) {
  const left = crypto.createHash('sha256').update(String(a), 'utf8').digest();
  const right = crypto.createHash('sha256').update(String(b), 'utf8').digest();
  return crypto.timingSafeEqual(left, right);
}

function parseBasicAuth(header) {
  if (typeof header !== 'string') return null;
  const match = /^Basic\s+(.+)$/i.exec(header.trim());
  if (!match) return null;
  let decoded;
  try {
    decoded = Buffer.from(match[1], 'base64').toString('utf8');
  } catch {
    return null;
  }
  const separator = decoded.indexOf(':');
  if (separator < 0) return null;
  return { user: decoded.slice(0, separator), pass: decoded.slice(separator + 1) };
}

function isAuthorized(req, uiUser, uiPass) {
  const credentials = parseBasicAuth(req.headers.authorization);
  if (!credentials) return false;
  return safeEqualString(credentials.user, uiUser) && safeEqualString(credentials.pass, uiPass);
}

function parseBearerToken(header) {
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

function isBearerAuthorized(req, expectedToken) {
  if (typeof expectedToken !== 'string' || expectedToken.length === 0) return false;
  const provided = parseBearerToken(req.headers.authorization);
  if (provided === null) return false;
  return safeEqualString(provided, expectedToken);
}

function readLiveGeneration(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new Error('live generation metadata is not configured');
  }
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('live generation metadata is not a regular file');
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schemaVersion !== 1) {
    throw new Error('live generation metadata has invalid schema');
  }
  if (!Number.isSafeInteger(parsed.generation) || parsed.generation < 1) {
    throw new Error('live generation metadata has invalid generation');
  }
  const safeRelative = (value) =>
    typeof value === 'string' &&
    value.length > 0 &&
    !value.startsWith('/') &&
    !value.includes('\\') &&
    !value.split('/').some((part) => part === '' || part === '.' || part === '..');
  if (!safeRelative(parsed.workflow_file)) {
    throw new Error('live generation metadata has invalid workflow_file');
  }
  for (const field of ['workflow_hash', 'members_map_hash']) {
    if (typeof parsed[field] !== 'string' || !/^[a-f0-9]{64}$/.test(parsed[field])) {
      throw new Error(`live generation metadata has invalid ${field}`);
    }
  }
  return {
    schemaVersion: 1,
    generation: parsed.generation,
    workflow_file: parsed.workflow_file,
    workflow_hash: parsed.workflow_hash,
    members_map_hash: parsed.members_map_hash,
  };
}

const MEMBER_DOCUMENT_ROUTES = new Map([
  ['agents', { memberPath: 'agents-md', filename: 'AGENTS.md' }],
  ['project', { memberPath: 'project-md', filename: 'PROJECT.md' }],
  ['tasks-guide', { memberPath: 'tasks-guide', filename: 'how_to_work_with_tasks.md' }],
]);

function resolveTimeoutMs(value, fallback = 5000) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

async function fetchMemberDocument({
  gatewayUrl,
  memberApiToken,
  route,
  kind,
  timeoutMs,
  fetchImpl,
}) {
  const spec = MEMBER_DOCUMENT_ROUTES.get(kind);
  if (!spec) return { ok: false, status: 404, error: 'not found' };
  const base = String(gatewayUrl || 'http://factory-nginx').replace(/\/+$/, '');
  const url = `${base}/v1/${encodeURIComponent(route)}/files/${spec.memberPath}`;
  const headers = { Accept: 'application/json' };
  if (typeof memberApiToken === 'string' && memberApiToken.length > 0) {
    headers.Authorization = `Bearer ${memberApiToken}`;
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: controller.signal,
    });
    const text = await response.text();
    if (response.status === 404) {
      return { ok: false, status: 404, error: 'not found' };
    }
    if (response.status !== 200) {
      return { ok: false, status: 502, error: 'member document unavailable' };
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, status: 502, error: 'invalid member document response' };
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      typeof parsed.content !== 'string'
    ) {
      return { ok: false, status: 502, error: 'invalid member document response' };
    }
    return { ok: true, content: parsed.content };
  } catch {
    if (timedOut) {
      return { ok: false, status: 504, error: 'member document request timed out' };
    }
    return { ok: false, status: 502, error: 'member document unavailable' };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchMemberApiJson({
  gatewayUrl,
  memberApiToken,
  route,
  suffix,
  timeoutMs,
  fetchImpl,
}) {
  const base = String(gatewayUrl || 'http://factory-nginx').replace(/\/+$/, '');
  const url = `${base}/v1/${encodeURIComponent(route)}${suffix}`;
  const headers = { Accept: 'application/json' };
  if (typeof memberApiToken === 'string' && memberApiToken.length > 0) {
    headers.Authorization = `Bearer ${memberApiToken}`;
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: controller.signal,
    });
    const text = await response.text();
    if (text.length > 512 * 1024) {
      return { status: 502, text: '', error: 'invalid member response' };
    }
    return { status: response.status, text };
  } catch {
    if (timedOut) {
      return { status: null, text: '', timedOut: true };
    }
    return { status: null, text: '', networkError: true };
  } finally {
    clearTimeout(timer);
  }
}

function parseJsonObject(text) {
  try {
    const parsed = JSON.parse(text);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Invalid JSON maps to a bounded upstream error below.
  }
  return null;
}

function sendMemberApiFailure(res, upstream, headOnly, logger, route, kind) {
  const status = upstream.status;
  if (status === 404) {
    sendJson(res, 404, { error: 'not found' }, headOnly);
    return;
  }
  if (status === 400) {
    sendJson(res, 400, { error: 'invalid request' }, headOnly);
    return;
  }
  if (status === 405) {
    res.setHeader('Allow', 'GET, HEAD');
    sendJson(res, 405, { error: 'method not allowed' }, headOnly);
    return;
  }
  if (status === 504 || upstream.timedOut) {
    if (typeof logger.warn === 'function') {
      logger.warn(`[factory-ui] member ${kind} timed out: route=${route}`);
    }
    sendJson(res, 504, { error: `member ${kind} request timed out` }, headOnly);
    return;
  }
  if (status === 503) {
    if (typeof logger.warn === 'function') {
      logger.warn(`[factory-ui] member ${kind} unavailable: route=${route}`);
    }
    sendJson(res, 503, { error: `member ${kind} unavailable` }, headOnly);
    return;
  }
  if (typeof logger.warn === 'function') {
    logger.warn(
      `[factory-ui] member ${kind} fetch failed: route=${route} status=${status ?? 'network'}`,
    );
  }
  sendJson(res, 502, { error: `member ${kind} unavailable` }, headOnly);
}

export function createRequestHandler({
  snapshot,
  poller,
  runtime = null,
  distDir,
  uiUser,
  uiPass,
  gatewayUrl = 'http://factory-nginx',
  memberApiToken = '',
  reviewKey = '',
  trainingUiKey = '',
  token = '',
  generationFile = null,
  requestTimeoutMs = 5000,
  fetchImpl = fetch,
  logger = console,
}) {
  if (typeof uiUser !== 'string' || uiUser.length === 0 || typeof uiPass !== 'string' || uiPass.length === 0) {
    throw new Error('UI_USER and UI_PASS must be configured for the UI server');
  }
  const resolvedDistDir = path.resolve(distDir);
  const indexPath = path.join(resolvedDistDir, 'index.html');
  const documentTimeoutMs = resolveTimeoutMs(requestTimeoutMs);
  const resolvedMemberApiToken =
    typeof memberApiToken === 'string' && memberApiToken.length > 0 ? memberApiToken : token;

  const activeRuntime = runtime || { snapshot, poller };

  return async function handleRequest(req, res) {
    try {
      if (typeof activeRuntime.reload === 'function') {
        try {
          await activeRuntime.reload();
        } catch (error) {
          if (typeof logger.warn === 'function') {
            logger.warn(`[factory-ui] snapshot refresh check failed: ${error.message}`);
          }
        }
      }
      const snapshot = activeRuntime.snapshot;
      const poller = activeRuntime.poller;
      setSecurityHeaders(res);
      const method = (req.method || 'GET').toUpperCase();
      let url;
      try {
        url = new URL(req.url || '/', 'http://localhost');
      } catch {
        sendJson(res, 400, { error: 'bad request' });
        return;
      }
      const pathname = url.pathname;
      const headOnly = method === 'HEAD';

      if (pathname === '/api/manager/generation') {
        if (method !== 'GET' && !headOnly) {
          res.setHeader('Allow', 'GET, HEAD');
          sendJson(res, 405, { error: 'method not allowed' });
          return;
        }
        if (!isBearerAuthorized(req, resolvedMemberApiToken)) {
          sendJson(res, 401, { error: 'unauthorized' }, headOnly);
          return;
        }
        try {
          const live = readLiveGeneration(generationFile);
          sendJson(res, 200, live, headOnly);
        } catch {
          if (typeof logger.warn === 'function') {
            logger.warn('[factory-ui] live generation metadata is unavailable');
          }
          sendJson(res, 503, { error: 'live generation unavailable' }, headOnly);
        }
        return;
      }

      if (pathname !== '/health' && !isAuthorized(req, uiUser, uiPass)) {
        res.setHeader('WWW-Authenticate', 'Basic realm="Local Agent Factory", charset="UTF-8"');
        if (pathname === '/api' || pathname.startsWith('/api/')) {
          sendJson(res, 401, { error: 'unauthorized' }, headOnly);
        } else {
          sendText(res, 401, 'Unauthorized', 'text/plain; charset=utf-8', headOnly);
        }
        return;
      }

      const lessons = /^\/api\/ui\/members\/([a-z0-9-]+)\/lessons(?:\/(lsn_[a-f0-9]{24})\/review)?$/.exec(pathname);
      if (lessons) {
        const [, route, id] = lessons;
        if (!snapshot.hasMember(route)) return sendJson(res, 404, { error: 'Unknown member.' }, headOnly);
        if (id ? method !== 'POST' : method !== 'GET' && !headOnly) {
          return sendJson(res, 405, { error: 'Method not allowed.' }, headOnly);
        }
        const [status, payload] = await proxyLessons(req, {
          route, id, gatewayUrl, token: resolvedMemberApiToken, reviewKey, fetchImpl, timeoutMs: documentTimeoutMs,
        });
        return sendJson(res, status, payload, headOnly);
      }

      const trainingMatch = matchTrainingPath(pathname);
      if (trainingMatch) {
        const route = decodePathSegment(trainingMatch.routeRaw);
        if (route === null || !snapshot.hasMember(route)) {
          return sendJson(res, 404, { error: 'not found' }, headOnly);
        }
        let reviewId = null;
        if (trainingMatch.reviewIdRaw !== undefined) {
          const decodedId = decodePathSegment(trainingMatch.reviewIdRaw);
          reviewId = validateReviewId(decodedId);
          if (reviewId === null) {
            return sendJson(res, 400, { error: 'Invalid review id.', code: 'invalid_request' }, headOnly);
          }
        }
        let taskId = null;
        if (trainingMatch.taskIdRaw !== undefined) {
          const decodedTaskId = decodePathSegment(trainingMatch.taskIdRaw);
          taskId = validateTaskId(decodedTaskId);
          if (taskId === null) {
            return sendJson(res, 400, { error: 'Invalid task id.', code: 'invalid_request' }, headOnly);
          }
        }
        const secrets = [resolvedMemberApiToken, reviewKey, trainingUiKey, uiPass, token].filter(Boolean);
        const [status, payload] = await proxyTraining(req, {
          action: trainingMatch.action,
          route,
          reviewId,
          taskId,
          url,
          gatewayUrl,
          token: resolvedMemberApiToken,
          trainingUiKey,
          fetchImpl,
          timeoutMs: documentTimeoutMs,
          secrets,
          logger,
        });
        if (status === 405) {
          const allow =
            trainingMatch.action === 'undo'
              ? 'POST'
              : trainingMatch.action === 'summary'
                ? 'GET, HEAD, PUT'
                : 'GET, HEAD';
          res.setHeader('Allow', allow);
        }
        if (payload && typeof payload.retry_after === 'number') {
          res.setHeader('Retry-After', String(payload.retry_after));
        }
        return sendJson(res, status, payload, headOnly);
      }

      if (method !== 'GET' && !headOnly) {
        if (pathname === '/health' || pathname.startsWith('/api/') || pathname === '/api') {
          res.setHeader('Allow', 'GET, HEAD');
          sendJson(res, 405, { error: 'method not allowed' });
          return;
        }
        res.setHeader('Allow', 'GET, HEAD');
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }

      if (pathname === '/health') {
        sendJson(res, 200, { ok: true, service: 'factory-ui' }, headOnly);
        return;
      }

      if (pathname === '/api/ui/config') {
        sendJson(res, 200, snapshot.getConfig(), headOnly);
        return;
      }

      if (pathname === '/api/ui/status') {
        sendJson(res, 200, poller.getStatusSnapshot(), headOnly);
        return;
      }

      const environmentMatch =
        /^\/api\/ui\/members\/([^/]+)\/environment\/?$/.exec(pathname);
      if (environmentMatch) {
        const route = decodePathSegment(environmentMatch[1]);
        if (route === null || !snapshot.hasMember(route)) {
          sendJson(res, 404, { error: 'not found' }, headOnly);
          return;
        }
        const upstream = await fetchMemberApiJson({
          gatewayUrl,
          memberApiToken: resolvedMemberApiToken,
          route,
          suffix: '/environment',
          timeoutMs: documentTimeoutMs,
          fetchImpl,
        });
        if (upstream.status !== 200) {
          sendMemberApiFailure(res, upstream, headOnly, logger, route, 'environment');
          return;
        }
        const parsed = parseJsonObject(upstream.text);
        if (!parsed) {
          sendJson(res, 502, { error: 'invalid member environment response' }, headOnly);
          return;
        }
        const body = normalizeEnvironmentPayload(parsed);
        const secrets = [resolvedMemberApiToken, reviewKey, uiPass, token].filter(Boolean);
        if (body.error) body.error = redactKnownSecrets(body.error, secrets);
        sendJson(res, 200, body, headOnly);
        return;
      }

      const containersMatch =
        /^\/api\/ui\/members\/([^/]+)\/containers\/?$/.exec(pathname);
      if (containersMatch) {
        const route = decodePathSegment(containersMatch[1]);
        if (route === null || !snapshot.hasMember(route)) {
          sendJson(res, 404, { error: 'not found' }, headOnly);
          return;
        }
        const upstream = await fetchMemberApiJson({
          gatewayUrl,
          memberApiToken: resolvedMemberApiToken,
          route,
          suffix: '/containers',
          timeoutMs: documentTimeoutMs,
          fetchImpl,
        });
        if (upstream.status !== 200) {
          sendMemberApiFailure(res, upstream, headOnly, logger, route, 'containers');
          return;
        }
        const parsed = parseJsonObject(upstream.text);
        if (!parsed) {
          sendJson(res, 502, { error: 'invalid member containers response' }, headOnly);
          return;
        }
        const body = normalizeContainersPayload(parsed);
        const secrets = [resolvedMemberApiToken, reviewKey, uiPass, token].filter(Boolean);
        if (body.error) body.error = redactKnownSecrets(body.error, secrets);
        sendJson(res, 200, body, headOnly);
        return;
      }

      const containerLogsMatch =
        /^\/api\/ui\/members\/([^/]+)\/containers\/([^/]+)\/logs\/?$/.exec(pathname);
      if (containerLogsMatch) {
        const route = decodePathSegment(containerLogsMatch[1]);
        if (route === null || !snapshot.hasMember(route)) {
          sendJson(res, 404, { error: 'not found' }, headOnly);
          return;
        }
        const id = decodePathSegment(containerLogsMatch[2]);
        if (id === null || !isValidContainerId(id)) {
          sendJson(res, 400, { error: 'invalid container id' }, headOnly);
          return;
        }
        const tailResult = parseLogTailParam(url.searchParams.get('tail'));
        if (!tailResult.ok) {
          sendJson(res, 400, { error: tailResult.error }, headOnly);
          return;
        }
        const upstream = await fetchMemberApiJson({
          gatewayUrl,
          memberApiToken: resolvedMemberApiToken,
          route,
          suffix: `/containers/${id}/logs?tail=${tailResult.value}`,
          timeoutMs: documentTimeoutMs,
          fetchImpl,
        });
        if (upstream.status !== 200) {
          sendMemberApiFailure(res, upstream, headOnly, logger, route, 'container logs');
          return;
        }
        const parsed = parseJsonObject(upstream.text);
        if (!parsed) {
          sendJson(res, 502, { error: 'invalid member log response' }, headOnly);
          return;
        }
        const secrets = [resolvedMemberApiToken, reviewKey, uiPass, token].filter(Boolean);
        const normalized = normalizeLogsPayload(parsed, id, tailResult.value);
        const redactedContent = redactKnownSecrets(normalized.content, secrets);
        const body = normalizeLogsPayload(
          { ...normalized, content: redactedContent },
          id,
          tailResult.value,
        );
        sendJson(res, 200, body, headOnly);
        return;
      }

      const documentMatch =
        /^\/api\/ui\/members\/([^/]+)\/(agents|project|tasks-guide)\/?$/.exec(pathname);
      if (documentMatch) {
        const route = decodePathSegment(documentMatch[1]);
        if (route === null || !snapshot.hasMember(route)) {
          sendJson(res, 404, { error: 'not found' }, headOnly);
          return;
        }
        const kind = documentMatch[2];
        const spec = MEMBER_DOCUMENT_ROUTES.get(kind);
        const result = await fetchMemberDocument({
          gatewayUrl,
          memberApiToken: resolvedMemberApiToken,
          route,
          kind,
          timeoutMs: documentTimeoutMs,
          fetchImpl,
        });
        if (!result.ok) {
          if (result.status !== 404 && typeof logger.warn === 'function') {
            logger.warn(
              `[factory-ui] member document fetch failed: route=${route} kind=${kind} status=${result.status}`,
            );
          }
          sendJson(res, result.status, { error: result.error }, headOnly);
          return;
        }
        sendJson(
          res,
          200,
          { route, filename: spec.filename, content: result.content },
          headOnly,
        );
        return;
      }

      if (pathname === '/api' || pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'not found' }, headOnly);
        return;
      }

      if (method !== 'GET' && !headOnly) {
        sendText(res, 405, 'Method Not Allowed');
        return;
      }

      let decoded;
      try {
        decoded = decodeURIComponent(pathname);
      } catch {
        sendText(res, 400, 'Bad Request');
        return;
      }
      if (decoded.includes('\0')) {
        sendText(res, 400, 'Bad Request');
        return;
      }

      const relative = decoded.replace(/^\/+/, '');
      const candidate = path.resolve(resolvedDistDir, relative || 'index.html');
      const distPrefix = resolvedDistDir.endsWith(path.sep)
        ? resolvedDistDir
        : `${resolvedDistDir}${path.sep}`;
      if (candidate !== resolvedDistDir && !candidate.startsWith(distPrefix)) {
        sendText(res, 400, 'Bad Request');
        return;
      }

      if (relative === '' || relative === 'index.html') {
        if (serveStaticFile(res, indexPath, method, 'no-cache')) return;
        sendText(res, 500, 'UI build missing');
        return;
      }

      if (!decoded.endsWith('/') && serveStaticFile(res, candidate, method, decoded.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache')) {
        return;
      }

      if (decoded.startsWith('/assets/') || path.extname(decoded)) {
        sendText(res, 404, 'Not Found');
        return;
      }

      // SPA fallback for client-side routes such as /members.
      if (serveStaticFile(res, indexPath, method, 'no-cache')) return;
      sendText(res, 500, 'UI build missing');
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      logger.error(`[factory-ui] request error: ${message}`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal server error' });
      } else {
        res.end();
      }
    }
  };
}

export function createUiServer({
  snapshot,
  poller,
  runtime = null,
  distDir,
  uiUser,
  uiPass,
  gatewayUrl = 'http://factory-nginx',
  memberApiToken = '',
  reviewKey = '',
  trainingUiKey = '',
  token = '',
  generationFile = null,
  requestTimeoutMs = 5000,
  fetchImpl = fetch,
  host = '0.0.0.0',
  port = 3000,
  logger = console,
}) {
  const handler = createRequestHandler({
    snapshot,
    poller,
    runtime,
    distDir,
    uiUser,
    uiPass,
    gatewayUrl,
    memberApiToken,
    reviewKey,
    trainingUiKey,
    token,
    generationFile,
    requestTimeoutMs,
    fetchImpl,
    logger,
  });
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  return {
    server,
    listen() {
      return new Promise((resolve, reject) => {
        const onError = (error) => {
          server.removeListener('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          const address = server.address();
          const actualPort =
            address && typeof address === 'object' ? address.port : port;
          resolve({ port: actualPort, url: `http://127.0.0.1:${actualPort}` });
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      });
    },
  };
}
