import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

export function safetyProblems(env = process.env, { existsSync = fs.existsSync, realpathSync = fs.realpathSync } = {}) {
  const problems = [];
  const host = env.DOCKER_HOST || '';
  const defaultSocketAliases = new Set(['/var/run/docker.sock', '/run/docker.sock']);
  const canonicalDefaultSockets = new Set();
  for (const candidate of defaultSocketAliases) {
    canonicalDefaultSockets.add(candidate);
    try {
      if (existsSync(candidate)) canonicalDefaultSockets.add(realpathSync(candidate));
    } catch {
      // Keep lexical alias.
    }
  }
  if (!host) {
    problems.push('set DOCKER_HOST to a genuinely separate disposable Docker socket/endpoint');
  } else {
    const unixMatch = /^unix:\/\/(.+)$/.exec(host);
    if (unixMatch) {
      let rawPath = unixMatch[1];
      rawPath = rawPath.replace(/^\/+/, '/');
      let resolved = path.resolve(rawPath);
      if (defaultSocketAliases.has(resolved) || [...canonicalDefaultSockets].some((entry) => resolved === entry || resolved === path.resolve(entry))) {
        problems.push('DOCKER_HOST must not point at the default/shared Docker socket (/var/run/docker.sock or /run/docker.sock)');
      } else {
        try {
          if (existsSync(resolved)) {
            const real = realpathSync(resolved);
            if (canonicalDefaultSockets.has(real) || defaultSocketAliases.has(real)) {
              problems.push('DOCKER_HOST resolves to the default/shared Docker socket');
            }
          }
        } catch {
          // Nonexistent disposable socket paths are acceptable; actual run will fail safely if absent.
        }
      }
    }
  }
  if (env.FACTORY_SMOKE_DISPOSABLE !== '1') {
    problems.push('set FACTORY_SMOKE_DISPOSABLE=1 only for a disposable Docker environment and disposable copy');
  }
  if (env.DOCKER_CONTEXT && String(env.DOCKER_CONTEXT).trim().length > 0) {
    problems.push('DOCKER_CONTEXT overrides are rejected; unset DOCKER_CONTEXT and use only the explicit disposable DOCKER_HOST');
  }
  for (const name of [
    'PROVIDER_API_KEY',
    'MEMBER_API_TOKEN',
    'UI_PASS',
    'LESSON_REVIEW_KEY',
    'FACTORY_SMOKE_PROVIDER_API_KEY',
  ]) {
    if (env[name] && !String(env[name]).startsWith('smoke-')) {
      problems.push(`refusing to use live-looking ${name} in the disposable smoke test`);
    }
  }
  return problems;
}

export const MOCK_MODELS_JSON = `${JSON.stringify({
  providers: {
    mock: {
      baseUrl: 'http://smoke-mock:8080/v1',
      api: 'openai-completions',
      apiKey: 'smoke-key',
      models: [
        {
          id: 'mock-model',
          name: 'Mock Model',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128000,
          maxTokens: 8192,
        },
      ],
    },
  },
}, null, 2)}\n`;

export function injectMockProviderIntoEntrypoint(entrypointContent, modelsJson = MOCK_MODELS_JSON) {
  const marker = 'export PI_CODING_AGENT_DIR="${DATA_DIR}/pi-agent"';
  if (!entrypointContent.includes(marker)) {
    throw new Error('entrypoint marker for mock model injection is missing');
  }
  const injection = [
    'mkdir -p "${DATA_DIR}/pi-agent"',
    "cat > \"${DATA_DIR}/pi-agent/models.json\" <<'FACTORY_SMOKE_MODELS_JSON'",
    modelsJson.trimEnd(),
    'FACTORY_SMOKE_MODELS_JSON',
    'chmod 0600 "${DATA_DIR}/pi-agent/models.json"',
    '',
    marker,
  ].join('\n');
  return entrypointContent.replace(marker, injection);
}

export function buildDisposableMockEntrypoint(repoRoot, modelsJson = MOCK_MODELS_JSON) {
  const entrypointPath = path.join(repoRoot, 'docker', 'team-member', 'docker-entrypoint.sh');
  const content = fs.readFileSync(entrypointPath, 'utf8');
  const injected = injectMockProviderIntoEntrypoint(content, modelsJson);
  fs.writeFileSync(entrypointPath, injected, 'utf8');
  return injected;
}

export const MOCK_SERVER = `import http from "node:http";
const gates = new Set();
let gatedActive = 0;
const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => { raw += chunk; });
  req.on("end", () => {
    if (req.method === "GET" && req.url === "/__smoke/stats") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ gated_active: gatedActive }));
      return;
    }
    if (req.method === "POST" && req.url === "/__smoke/release") {
      const waiting = gatedActive;
      for (const release of [...gates]) release();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ released: waiting }));
      return;
    }
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch {}
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const text = JSON.stringify(messages);
    const last = messages[messages.length - 1];
    const lastUser = [...messages].reverse().find((message) => message.role === "user");
    const contentText = (content) => typeof content === "string" ? content : JSON.stringify(content || "");
    const userText = contentText(lastUser?.content);
    const tools = Array.isArray(body.tools) ? body.tools.map((tool) => tool?.function?.name || tool?.name).filter(Boolean) : [];
    const gated = /SMOKE_GATED/.test(userText) || /SMOKE_GATED/.test(text);
    const delay = /SMOKE_LONG/.test(userText) || /SMOKE_LONG/.test(text) ? 12000 : 20;
    let released = false;
    let releaseGate = null;
    const respond = () => {
      if (released) return;
      released = true;
      if (gated) {
        gatedActive -= 1;
        if (releaseGate) gates.delete(releaseGate);
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      const base = { id: "chatcmpl-smoke", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "mock-model" };
      const send = (chunk) => res.write("data: " + JSON.stringify(chunk) + "\\n\\n");
      const finish = (finishReason = "stop") => {
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
        res.write("data: [DONE]\\n\\n");
        res.end();
      };
      if (last && last.role === "tool") {
        send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "MOCK_REPORT_COMPLETE" }, finish_reason: null }] });
        finish("stop");
        return;
      }
      if (/SMOKE_REPORT_LESSON/.test(userText) && tools.includes("report_result")) {
        const args = JSON.stringify({
          outcome: "pass",
          summary: "Mock task reported a critical lesson",
          lesson_candidates: [{ title: "Mock critical lesson", lesson: "Always verify the mock lesson path end-to-end.", severity: "critical" }],
        });
        send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: null, tool_calls: [{ index: 0, id: "call_smoke_lesson", type: "function", function: { name: "report_result", arguments: args } }] }, finish_reason: null }] });
        finish("tool_calls");
        return;
      }
      const roles = ["DEVELOPER_ROLE_V1", "QA_ROLE_V1", "QA_ROLE_V2", "QA_ROLE_V3", "QA_ROLE_V4", "ARCHITECT_ROLE_V1"].filter((marker) => text.includes(marker));
      send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "MOCK_ROLES=" + roles.join(",") + " MESSAGE=" + userText }, finish_reason: null }] });
      finish("stop");
    };
    if (gated) {
      gatedActive += 1;
      releaseGate = () => respond();
      gates.add(releaseGate);
    } else {
      setTimeout(respond, delay);
    }
  });
});
server.listen(Number(process.env.SMOKE_MOCK_PORT || 8080), process.env.SMOKE_MOCK_HOST || "0.0.0.0", () => {
  process.stdout.write("MOCK_READY=" + server.address().port + "\\n");
});
`;

function normalizeNginxWorkerPids(pids) {
  if (!Array.isArray(pids)) throw new Error('nginx worker PID list must be an array');
  const unique = new Set();
  for (const value of pids) {
    const pid = String(value).trim();
    if (!/^[1-9][0-9]*$/.test(pid)) throw new Error(`Invalid nginx worker PID: ${JSON.stringify(value)}`);
    unique.add(pid);
  }
  return [...unique].sort((a, b) => Number(a) - Number(b));
}

export function parseNginxWorkerPids(dockerTopOutput) {
  const lines = String(dockerTopOutput || '').split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => /(^|\s)PID(\s|$)/.test(line) && /\bCMD\b/.test(line));
  const headerTokens = headerIndex >= 0 ? lines[headerIndex].trim().split(/\s+/) : [];
  const declaredPidIndex = headerTokens.indexOf('PID');
  const pidIndex = declaredPidIndex >= 0 ? declaredPidIndex : 1;
  const pids = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (index === headerIndex) continue;
    const line = lines[index].trim();
    if (!line || !line.includes('nginx: worker process')) continue;
    const tokens = line.split(/\s+/);
    const pid = tokens[pidIndex];
    if (!pid || !/^[1-9][0-9]*$/.test(pid)) {
      throw new Error(`Unable to parse nginx worker PID from docker top line: ${line}`);
    }
    pids.push(pid);
  }
  return normalizeNginxWorkerPids(pids);
}

export function validateNginxWorkerBaseline(pids) {
  const normalized = normalizeNginxWorkerPids(pids);
  if (normalized.length === 0) throw new Error('Nginx worker baseline is empty');
  return normalized;
}

export function newNginxWorkerPids(baseline, current) {
  const baselinePids = validateNginxWorkerBaseline(baseline);
  const baselineSet = new Set(baselinePids);
  return normalizeNginxWorkerPids(current).filter((pid) => !baselineSet.has(pid));
}

export function buildSmokeHttpHeaders({ token = '', body = undefined, headers = {} } = {}) {
  const finalHeaders = { ...headers };
  if (token && !finalHeaders.Authorization && !finalHeaders.authorization) {
    finalHeaders.Authorization = `Bearer ${token}`;
  }
  if (body !== undefined) finalHeaders['Content-Type'] = 'application/json';
  return finalHeaders;
}


export function readPublishedWorkflowFiles(repoRoot) {
  const mapPath = path.join(repoRoot, 'members-map.yaml');
  const mapText = fs.readFileSync(mapPath, 'utf8');
  let mapDocument;
  try {
    mapDocument = YAML.parse(mapText);
  } catch (error) {
    throw new Error(`members-map.yaml is invalid YAML: ${error.message}`);
  }
  if (!mapDocument || typeof mapDocument !== 'object') {
    throw new Error('members-map.yaml is not a YAML mapping');
  }
  if (!Number.isInteger(mapDocument.generation) || mapDocument.generation < 1) {
    throw new Error(`members-map.yaml has invalid generation: ${JSON.stringify(mapDocument.generation)}`);
  }
  const workflowFile = mapDocument.workflow_file;
  if (
    typeof workflowFile !== 'string' ||
    workflowFile.length === 0 ||
    workflowFile.startsWith('/') ||
    workflowFile.split('/').some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new Error(`members-map.yaml has invalid workflow_file: ${JSON.stringify(workflowFile)}`);
  }
  const workflowPath = path.resolve(repoRoot, ...workflowFile.split('/'));
  if (!workflowPath.startsWith(path.resolve(repoRoot) + path.sep)) {
    throw new Error('members-map.yaml workflow_file escapes the factory home');
  }
  const workflowText = fs.readFileSync(workflowPath, 'utf8');
  return {
    mapPath,
    mapText,
    mapDocument,
    generation: mapDocument.generation,
    workflowFile,
    workflowPath,
    workflowText,
    workflowHash: crypto.createHash('sha256').update(workflowText).digest('hex'),
  };
}
