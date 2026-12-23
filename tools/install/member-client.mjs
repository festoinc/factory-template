import { redact } from './redact.mjs';

const DEFAULT_TIMEOUT_MS = 5000;

function parseJsonSafely(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export class MemberClient {
  constructor({
    gatewayUrl = process.env.FACTORY_GATEWAY_URL || 'http://127.0.0.1:9000',
    token = '',
    fetchImpl = fetch,
    docker = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    controlCommand = ['node', '/app/dist/control.js'],
  } = {}) {
    this.gatewayUrl = String(gatewayUrl).replace(/\/+$/, '');
    this.token = typeof token === 'string' ? token : '';
    this.fetchImpl = fetchImpl;
    this.docker = docker;
    this.timeoutMs = timeoutMs;
    this.controlCommand = controlCommand;
  }

  async gatewayRequest(method, pathname, { body, headers = {}, timeoutMs } = {}) {
    const finalHeaders = { Accept: 'application/json', ...headers };
    if (this.token) finalHeaders.Authorization = `Bearer ${this.token}`;
    let payload;
    if (body !== undefined) {
      finalHeaders['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    try {
      const response = await this.fetchImpl(`${this.gatewayUrl}${pathname}`, {
        method,
        headers: finalHeaders,
        body: payload,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs ?? this.timeoutMs),
      });
      const text = await response.text();
      const json = parseJsonSafely(text);
      return {
        ok: response.status >= 200 && response.status < 300,
        status: response.status,
        headers: response.headers,
        text,
        json,
      };
    } catch (error) {
      return {
        ok: false,
        status: null,
        headers: null,
        text: '',
        json: null,
        error: redact(error && error.message ? error.message : String(error)),
      };
    }
  }

  async getLifecycle(route, options = {}) {
    const result = await this.gatewayRequest('GET', `/v1/${encodeURIComponent(route)}/lifecycle`, options);
    if (result.ok || (result.status !== null && result.status !== 404 && result.status !== 405 && result.status < 500)) {
      return result;
    }
    const fallback = await this.controlStatus(`factory-${route}`, { timeoutMs: options.timeoutMs || this.timeoutMs });
    if (fallback && (fallback.ok || fallback.status !== 0)) {
      return {
        ok: fallback.ok,
        status: fallback.ok ? 200 : fallback.status || result.status,
        headers: null,
        text: '',
        json: fallback.body || null,
        body: fallback.body || null,
      };
    }
    return result;
  }

  async getStatus(route, { readonly = true, ...options } = {}) {
    const suffix = readonly ? '?readonly=1' : '';
    return this.gatewayRequest('GET', `/v1/${encodeURIComponent(route)}/status${suffix}`, options);
  }

  async getRole(route, options = {}) {
    const result = await this.gatewayRequest(
      'GET',
      `/v1/${encodeURIComponent(route)}/files/agents-md`,
      options,
    );
    if (result.ok || (result.status !== null && result.status !== 404 && result.status < 500)) {
      return result;
    }
    const fallback = await this.getDocumentControl(`factory-${route}`, 'agents-md', {
      timeoutMs: options.timeoutMs || this.timeoutMs,
    });
    if (fallback && fallback.ok) {
      return {
        ok: true,
        status: 200,
        headers: null,
        text: '',
        json: fallback.body || null,
        body: fallback.body || null,
      };
    }
    return result;
  }

  async putRole(route, content, { ifMatch = null, options = {} } = {}) {
    const headers = {};
    if (ifMatch) headers['If-Match'] = ifMatch.startsWith('"') ? ifMatch : `"${ifMatch}"`;
    return this.gatewayRequest(
      'PUT',
      `/v1/${encodeURIComponent(route)}/files/agents-md`,
      { body: { content }, headers, ...options },
    );
  }

  async control(containerName, action, payload = {}, { timeoutMs = 10000 } = {}) {
    const docker = this.docker;
    if (!docker) return { ok: false, status: 0, body: { error: 'no Docker client available for lifecycle control' } };
    if (typeof docker.execInput !== 'function' && typeof docker.execResult !== 'function') {
      return { ok: false, status: 0, body: { error: 'Docker client does not support local member control' } };
    }
    const request = JSON.stringify({ action, ...payload });
    let result;
    try {
      if (typeof docker.execInput === 'function') {
        result = docker.execInput(containerName, this.controlCommand, `${request}\n`, {
          allowFailure: true,
          timeoutMs,
        });
      } else {
        result = docker.execResult(containerName, this.controlCommand, {
          allowFailure: true,
          timeoutMs,
          input: `${request}\n`,
        });
      }
    } catch (error) {
      return {
        ok: false,
        status: 0,
        body: { error: redact(error && error.message ? error.message : String(error)) },
      };
    }
    if (!result || typeof result !== 'object') {
      return { ok: false, status: 0, body: { error: 'empty lifecycle control response' } };
    }
    const stdout = String(result.stdout || '').trim();
    let parsed = null;
    for (const line of stdout.split(/\r?\n/).reverse()) {
      if (!line.trim()) continue;
      const candidate = parseJsonSafely(line);
      if (candidate && typeof candidate === 'object') {
        parsed = candidate;
        break;
      }
    }
    if (!parsed) {
      const detail = redact(String(result.stderr || stdout || '').trim());
      return {
        ok: false,
        status: typeof result.status === 'number' ? result.status : 0,
        body: { error: detail || 'lifecycle control returned an invalid response' },
      };
    }
    const status = typeof parsed.status === 'number' ? parsed.status : result.status === 0 ? 200 : 500;
    const body = parsed.body && typeof parsed.body === 'object' ? parsed.body : parsed;
    return {
      ok: parsed.ok === true || (parsed.ok === undefined && result.status === 0 && status < 400),
      status,
      body,
    };
  }

  controlStatus(containerName, options = {}) {
    return this.control(containerName, 'status', {}, options);
  }

  beginDrain(containerName, operationId, options = {}) {
    return this.control(containerName, 'begin-drain', { operation_id: operationId }, options);
  }

  hold(containerName, operationId, options = {}) {
    return this.control(containerName, 'hold', { operation_id: operationId }, options);
  }

  resume(containerName, operationId, options = {}) {
    return this.control(containerName, 'resume', { operation_id: operationId }, options);
  }

  retire(containerName, operationId, options = {}) {
    return this.control(containerName, 'retire', { operation_id: operationId }, options);
  }

  claim(containerName, operationId, options = {}) {
    return this.control(containerName, 'claim', { operation_id: operationId }, options);
  }

  probe(containerName, options = {}) {
    return this.control(containerName, 'probe', {}, options);
  }

  getDocumentControl(containerName, kind, options = {}) {
    return this.control(containerName, 'get-document', { kind }, options);
  }

  putDocumentControl(containerName, kind, content, { ifMatch = null, allowEmptyRole = false } = {}, options = {}) {
    return this.control(
      containerName,
      'put-document',
      {
        kind,
        content,
        ...(ifMatch ? { if_match: ifMatch } : {}),
        ...(allowEmptyRole ? { allow_empty_role: true } : {}),
      },
      options,
    );
  }
}

export function responseHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return headers[key];
  }
  return null;
}
