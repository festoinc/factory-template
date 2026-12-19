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

export function createRequestHandler({
  snapshot,
  poller,
  distDir,
  uiUser,
  uiPass,
  logger = console,
}) {
  if (typeof uiUser !== 'string' || uiUser.length === 0 || typeof uiPass !== 'string' || uiPass.length === 0) {
    throw new Error('UI_USER and UI_PASS must be configured for the UI server');
  }
  const resolvedDistDir = path.resolve(distDir);
  const indexPath = path.join(resolvedDistDir, 'index.html');

  return async function handleRequest(req, res) {
    try {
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

      if (pathname !== '/health' && !isAuthorized(req, uiUser, uiPass)) {
        res.setHeader('WWW-Authenticate', 'Basic realm="Local Agent Factory", charset="UTF-8"');
        if (pathname === '/api' || pathname.startsWith('/api/')) {
          sendJson(res, 401, { error: 'unauthorized' }, headOnly);
        } else {
          sendText(res, 401, 'Unauthorized', 'text/plain; charset=utf-8', headOnly);
        }
        return;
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

      const agentMatch = /^\/api\/ui\/members\/([^/]+)\/agents\/?$/.exec(pathname);
      if (agentMatch) {
        const route = decodePathSegment(agentMatch[1]);
        if (route === null || !snapshot.hasMember(route)) {
          sendJson(res, 404, { error: 'not found' }, headOnly);
          return;
        }
        const content = snapshot.getAgent(route);
        if (content === null) {
          sendJson(res, 404, { error: 'not found' }, headOnly);
          return;
        }
        sendJson(
          res,
          200,
          { route, filename: 'AGENTS.md', content },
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

export function createUiServer({ snapshot, poller, distDir, uiUser, uiPass, host = '0.0.0.0', port = 3000, logger = console }) {
  const handler = createRequestHandler({ snapshot, poller, distDir, uiUser, uiPass, logger });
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
