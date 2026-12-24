import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createUiServer } from '../../../ui/server/app.mjs';
import { loadConfig } from '../dist/config.js';
import { documentRevision } from '../dist/documents.js';
import { startServer } from '../dist/server.js';

const API_TOKEN = 'e2e-training-member-token';
const ROUTE = 'qa';
const silentLogger = { info() {}, warn() {}, error() {} };

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function hmac(key, value) {
  return crypto.createHmac('sha256', key).update(value).digest('hex');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-member-training-e2e-'));
  t.after(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });
  return root;
}

function rolePath(config) {
  return path.join(config.agentDir, 'AGENTS.md');
}

function readRole(config) {
  return fs.readFileSync(rolePath(config), 'utf8');
}

async function memberRequest(base, method, pathname, { token = API_TOKEN, headers = {}, body } = {}) {
  const finalHeaders = { Accept: 'application/json', ...headers };
  if (token !== null) finalHeaders.Authorization = `Bearer ${token}`;
  if (body !== undefined) finalHeaders['Content-Type'] = 'application/json';
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: finalHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // text only
  }
  return { status: response.status, headers: response.headers, text, json };
}

async function createDoneTask(base, message) {
  const created = await memberRequest(base, 'POST', '/api/v1/tasks', { body: { message } });
  assert.equal(created.status, 201);
  const id = created.json.id;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const current = await memberRequest(base, 'GET', `/api/v1/tasks/${id}`);
    if (current.json?.status === 'done') return current.json;
    await sleep(10);
  }
  throw new Error(`task ${id} did not complete`);
}

async function startMember(t, config, observedRoles) {
  const runner = {
    async initialize() {},
    async isModelReady() {
      return true;
    },
    async getSessionId() {
      return 'e2e-session';
    },
    async resetSession() {
      return 'e2e-session';
    },
    async dispose() {},
    async runTask(context) {
      observedRoles.push(readRole(config));
      return { finalText: `completed:${context.message}` };
    },
  };
  return startServer({
    config,
    runner,
    logger: silentLogger,
    host: '127.0.0.1',
    port: 0,
  });
}

async function startGateway(getMemberBase) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const match = /^\/v1\/qa(\/.*)?$/.exec(url.pathname);
      if (!match) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const memberBase = getMemberBase();
      if (!memberBase) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `gateway down ${API_TOKEN}` }));
        return;
      }
      const target = `${memberBase}/api/v1${match[1] || ''}${url.search}`;
      const headers = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (key.toLowerCase() === 'host' || key.toLowerCase() === 'content-length') continue;
        if (typeof value === 'string') headers[key] = value;
      }
      const response = await fetch(target, {
        method: req.method,
        headers,
        body: chunks.length ? Buffer.concat(chunks) : undefined,
        redirect: 'manual',
      });
      const text = await response.text();
      res.writeHead(response.status, {
        'Content-Type': response.headers.get('content-type') || 'application/json',
        ...(response.headers.get('etag') ? { ETag: response.headers.get('etag') } : {}),
      });
      res.end(text);
    } catch {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `gateway failure ${API_TOKEN}` }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function uiRequest(base, pathname, options = {}) {
  const headers = { ...(options.headers || {}) };
  headers.Authorization = `Basic ${Buffer.from('ui-user:ui-pass', 'utf8').toString('base64')}`;
  const response = await fetch(`${base}${pathname}`, {
    method: options.method || 'GET',
    headers,
    body: options.body,
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // text only
  }
  return { status: response.status, headers: response.headers, text, json };
}

function mutationHeaders() {
  return {
    'Content-Type': 'application/json',
    'X-Training-UI': '1',
    'Sec-Fetch-Site': 'same-origin',
  };
}

test('Phase 19 QA scenario runs through member and UI handlers with toggle, undo, lessons and restart', async (t) => {
  const root = tempRoot(t);
  const managerKey = crypto.randomBytes(32).toString('hex');
  const uiKey = crypto.randomBytes(32).toString('hex');
  const lessonCredential = crypto.randomBytes(32).toString('hex');
  const config = loadConfig({
    DATA_DIR: path.join(root, 'member', 'data'),
    WORKSPACE: path.join(root, 'member', 'workspace'),
    API_TOKEN,
    MEMBER_ROUTE: ROUTE,
    TRAINING_MANAGER_HASH: sha256(managerKey),
    TRAINING_UI_HASH: sha256(hmac(uiKey, ROUTE)),
    LESSON_REVIEW_HASH: sha256(lessonCredential),
  });
  fs.mkdirSync(config.agentDir, { recursive: true });
  fs.writeFileSync(
    rolePath(config),
    '# QA\nRun browser tests.\nAlways report test counts.\n\nPlease read how to work with tasks here: /var/how_to_work_with_tasks.md\n\nProject details are available in /var/project.md\n',
  );

  const observedRoles = [];
  let started = await startMember(t, config, observedRoles);
  t.after(async () => {
    try {
      await started.close();
    } catch {
      // ignore
    }
  });
  let memberBase = started.url;
  const gateway = await startGateway(() => memberBase);
  t.after(() => gateway.close());

  const distDir = path.join(root, 'ui-dist');
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><div id="root">UI</div>');
  const snapshot = {
    hasMember(route) {
      return route === ROUTE;
    },
    getConfig() {
      return { members: [{ route: ROUTE }] };
    },
  };
  const poller = {
    getStatusSnapshot() {
      return { lastUpdated: null, poll: {}, members: [] };
    },
  };
  const logs = [];
  const uiApp = createUiServer({
    snapshot,
    poller,
    distDir,
    uiUser: 'ui-user',
    uiPass: 'ui-pass',
    gatewayUrl: gateway.url,
    memberApiToken: API_TOKEN,
    trainingUiKey: uiKey,
    reviewKey: 'lesson-review-key',
    requestTimeoutMs: 1000,
    host: '127.0.0.1',
    port: 0,
    logger: {
      warn(message) {
        logs.push(String(message));
      },
      error(message) {
        logs.push(String(message));
      },
    },
  });
  const listening = await uiApp.listen();
  t.after(() => uiApp.close());
  const uiBase = listening.url;

  // Fresh member starts on; 1. show state and pending first assignment.
  const initial = await uiRequest(uiBase, `/api/ui/members/${ROUTE}/training`);
  assert.equal(initial.status, 200);
  assert.equal(initial.json.enabled, true);
  assert.equal(initial.json.revision, 1);

  const firstTask = await createDoneTask(memberBase, 'run browser tests');
  const pendingSummary = await uiRequest(uiBase, `/api/ui/members/${ROUTE}/training`);
  assert.equal(pendingSummary.json.pending_count, 1);
  assert.equal(pendingSummary.json.pending_reviews[0].task_id, firstTask.id);
  const historyEmpty = await uiRequest(uiBase, `/api/ui/members/${ROUTE}/training/history`);
  assert.equal(historyEmpty.status, 200);
  assert.equal(historyEmpty.json.items.length, 0);

  const sourceTaskSummary = await uiRequest(
    uiBase,
    `/api/ui/members/${ROUTE}/tasks/${firstTask.id}`,
  );
  assert.equal(sourceTaskSummary.status, 200);
  assert.equal(sourceTaskSummary.json.id, firstTask.id);
  assert.equal(sourceTaskSummary.json.status, 'done');
  assert.equal(sourceTaskSummary.json.outcome, null);
  assert.equal(sourceTaskSummary.json.summary, null);
  assert.ok(!sourceTaskSummary.text.includes('run browser tests'));
  assert.ok(!sourceTaskSummary.text.includes(API_TOKEN));
  assert.ok(!sourceTaskSummary.text.includes(uiKey));
  assert.equal(
    (await uiRequest(uiBase, `/api/ui/members/${ROUTE}/tasks/tsk_bad`)).status,
    400,
  );

  // 2. Manager saves the QA correction with the manager credential.
  const roleBeforeChange = readRole(config);
  const revisionBeforeChange = documentRevision(roleBeforeChange);
  const changedReview = await memberRequest(
    memberBase,
    'POST',
    `/api/v1/tasks/${firstTask.id}/review`,
    {
      headers: {
        'X-Training-Manager-Key': managerKey,
        'If-Match': `"${revisionBeforeChange}"`,
      },
      body: {
        actor: 'manager',
        acceptance: 'rejected',
        observation: 'The report claimed a pass while every browser test was skipped (zero executed).',
        rationale: 'Future reports must state executed and skipped counts and not claim a pass when zero tests ran.',
        evidence: 'Task report: browser suite skipped, 0 executed.',
        decision: 'changed',
        expected_revision: revisionBeforeChange,
        edits: [
          {
            old_text: 'Always report test counts.',
            new_text:
              'Always report the browser suite, executed and skipped counts, failures and skips. If zero tests ran, report the blocker and never claim a pass.',
          },
        ],
      },
    },
  );
  assert.equal(changedReview.status, 200);
  assert.equal(changedReview.json.publication_status, 'published');
  assert.ok(!changedReview.text.includes(managerKey));

  // Next task reads the new role immediately through the member runner.
  await createDoneTask(memberBase, 'second task after correction');
  assert.equal(observedRoles.length, 2);
  assert.match(observedRoles[1], /If zero tests ran, report the blocker/);

  // 3. UI detail exposes rationale, exact diff, source task and can undo.
  const historyOne = await uiRequest(uiBase, `/api/ui/members/${ROUTE}/training/history`);
  assert.equal(historyOne.status, 200);
  assert.equal(historyOne.json.total, 1);
  assert.equal(historyOne.json.items[0].id, changedReview.json.id);
  const detailOne = await uiRequest(
    uiBase,
    `/api/ui/members/${ROUTE}/training/history/${changedReview.json.id}`,
  );
  assert.equal(detailOne.status, 200);
  assert.equal(detailOne.json.task_id, firstTask.id);
  assert.match(detailOne.json.rationale, /not claim a pass/);
  assert.equal(detailOne.json.edits[0].old_text, 'Always report test counts.');
  assert.equal(detailOne.json.can_undo, true);
  assert.ok(!detailOne.text.includes(API_TOKEN));
  assert.ok(!detailOne.text.includes(uiKey));

  // 4. Live unrelated edit then undo through UI preserves it; next session reads restored role.
  const liveDoc = await memberRequest(memberBase, 'GET', '/api/v1/files/agents-md');
  assert.equal(liveDoc.status, 200);
  const liveContent = `${liveDoc.json.content}\nUnrelated live edit that must survive undo.\n`;
  const manualEdit = await memberRequest(memberBase, 'PUT', '/api/v1/files/agents-md', {
    headers: { 'If-Match': `"${liveDoc.json.revision}"` },
    body: { content: liveContent },
  });
  assert.equal(manualEdit.status, 200);
  assert.match(readRole(config), /Unrelated live edit that must survive undo/);

  const undoOne = await uiRequest(
    uiBase,
    `/api/ui/members/${ROUTE}/training/history/${changedReview.json.id}/undo`,
    {
      method: 'POST',
      headers: mutationHeaders(),
      body: '{}',
    },
  );
  assert.equal(undoOne.status, 200);
  assert.equal(undoOne.json.review.undone, true);
  assert.equal(undoOne.json.review.can_undo, false);
  assert.equal(undoOne.json.review.decision, 'changed');
  assert.match(readRole(config), /Always report test counts\./);
  assert.ok(!readRole(config).includes('If zero tests ran, report the blocker'));
  assert.match(readRole(config), /Unrelated live edit that must survive undo/);
  await createDoneTask(memberBase, 'third task after undo');
  assert.match(observedRoles[2], /Always report test counts\./);
  assert.match(observedRoles[2], /Unrelated live edit that must survive undo/);

  // 5. Second applied change, then toggle off through the UI proxy.
  const secondTask = await createDoneTask(memberBase, 'task for second review');
  const liveRevisionTwo = documentRevision(readRole(config));
  const secondChange = await memberRequest(memberBase, 'POST', `/api/v1/tasks/${secondTask.id}/review`, {
    headers: {
      'X-Training-Manager-Key': managerKey,
      'If-Match': `"${liveRevisionTwo}"`,
    },
    body: {
      actor: 'manager',
      acceptance: 'rejected',
      observation: 'The report omitted the command it ran.',
      rationale: 'Reports should include the exact verification command.',
      evidence: 'Task report had no command line.',
      decision: 'changed',
      expected_revision: liveRevisionTwo,
      edits: [
        {
          old_text: 'Run browser tests.',
          new_text: 'Run browser tests and include the exact command in the report.',
        },
      ],
    },
  });
  assert.equal(secondChange.status, 200);
  const summaryBeforeOff = await uiRequest(uiBase, `/api/ui/members/${ROUTE}/training`);
  const off = await uiRequest(uiBase, `/api/ui/members/${ROUTE}/training`, {
    method: 'PUT',
    headers: mutationHeaders(),
    body: JSON.stringify({ enabled: false, expected_revision: summaryBeforeOff.json.revision }),
  });
  assert.equal(off.status, 200);
  assert.equal(off.json.enabled, false);
  assert.equal(off.json.revision, summaryBeforeOff.json.revision + 1);
  assert.equal(off.json.changed, true);

  // A stale toggle conflicts and refreshes state without changing the setting.
  const staleToggle = await uiRequest(uiBase, `/api/ui/members/${ROUTE}/training`, {
    method: 'PUT',
    headers: mutationHeaders(),
    body: JSON.stringify({ enabled: true, expected_revision: summaryBeforeOff.json.revision }),
  });
  assert.equal(staleToggle.status, 412);
  assert.equal(staleToggle.json.code, 'setting_revision_mismatch');
  assert.equal((await uiRequest(uiBase, `/api/ui/members/${ROUTE}/training`)).json.enabled, false);

  // Assignment while off creates no pending review and manager review is rejected.
  const offTask = await createDoneTask(memberBase, 'task while training off');
  const offSummary = await uiRequest(uiBase, `/api/ui/members/${ROUTE}/training`);
  assert.equal(offSummary.json.pending_count, 0);
  const rejectedWhileOff = await memberRequest(memberBase, 'POST', `/api/v1/tasks/${offTask.id}/review`, {
    headers: { 'X-Training-Manager-Key': managerKey },
    body: {
      actor: 'manager',
      acceptance: 'accepted',
      observation: 'Task completed while training was off.',
      rationale: 'No training review while off.',
      evidence: 'task output',
      decision: 'no_change',
    },
  });
  assert.equal(rejectedWhileOff.status, 409);
  assert.equal(rejectedWhileOff.json.code, 'training_disabled');

  // Human lesson approval still works while training is off and survives undo.
  const lessonId = `lsn_${'c'.repeat(24)}`;
  const now = new Date().toISOString();
  started.db.db
    .prepare(
      `INSERT INTO lesson_candidates
         (id, task_id, title, lesson, proposed_severity, severity, status, created_at)
       VALUES (?, ?, ?, ?, 'critical', 'critical', 'pending', ?)`,
    )
    .run(lessonId, firstTask.id, 'Keep reports concise', 'Always summarize executed tests plainly.', now);
  const lessonApproved = await memberRequest(memberBase, 'POST', `/api/v1/lessons/${lessonId}/review`, {
    headers: { 'X-Lesson-Review-Key': lessonCredential },
    body: { status: 'approved', severity: 'critical' },
  });
  assert.equal(lessonApproved.status, 200);
  assert.equal(lessonApproved.json.status, 'approved');
  assert.match(readRole(config), /Always summarize executed tests plainly\./);

  // Undo works while training is off, preserves unrelated edit and approved critical lesson.
  const undoTwo = await uiRequest(
    uiBase,
    `/api/ui/members/${ROUTE}/training/history/${secondChange.json.id}/undo`,
    {
      method: 'POST',
      headers: mutationHeaders(),
      body: '{}',
    },
  );
  assert.equal(undoTwo.status, 200);
  assert.equal(undoTwo.json.review.undone, true);
  const roleAfterUndoTwo = readRole(config);
  assert.match(roleAfterUndoTwo, /Run browser tests\./);
  assert.ok(!roleAfterUndoTwo.includes('include the exact command'));
  assert.match(roleAfterUndoTwo, /Unrelated live edit that must survive undo/);
  assert.match(roleAfterUndoTwo, /Always summarize executed tests plainly\./);
  const summaryAfterUndo = await uiRequest(uiBase, `/api/ui/members/${ROUTE}/training`);
  assert.equal(summaryAfterUndo.json.reverted_count, 2);
  assert.equal(summaryAfterUndo.json.enabled, false);

  // Turn back on, save a no-change review, verify history and replay persistence across restart.
  const on = await uiRequest(uiBase, `/api/ui/members/${ROUTE}/training`, {
    method: 'PUT',
    headers: mutationHeaders(),
    body: JSON.stringify({ enabled: true, expected_revision: summaryAfterUndo.json.revision }),
  });
  assert.equal(on.status, 200);
  assert.equal(on.json.enabled, true);
  await createDoneTask(memberBase, 'task for no-change review');
  const pendingForNoChange = await memberRequest(memberBase, 'GET', '/api/v1/training');
  assert.equal(pendingForNoChange.json.pending_count, 1);
  const noChange = await memberRequest(memberBase, 'POST', `/api/v1/tasks/${pendingForNoChange.json.pending_reviews[0].task_id}/review`, {
    headers: { 'X-Training-Manager-Key': managerKey },
    body: {
      actor: 'manager',
      acceptance: 'accepted',
      observation: 'Report included executed counts and evidence.',
      rationale: 'The role correction worked and no further change is needed.',
      evidence: 'Verified report and artifacts.',
      decision: 'no_change',
    },
  });
  assert.equal(noChange.status, 200);
  const finalHistory = await uiRequest(uiBase, `/api/ui/members/${ROUTE}/training/history?limit=1`);
  assert.equal(finalHistory.status, 200);
  assert.equal(finalHistory.json.total, 3);
  assert.equal(finalHistory.json.items[0].decision, 'no_change');
  assert.equal(finalHistory.json.items[0].rationale, 'The role correction worked and no further change is needed.');
  assert.ok(finalHistory.json.next_cursor);
  const pageTwo = await uiRequest(
    uiBase,
    `/api/ui/members/${ROUTE}/training/history?limit=1&cursor=${encodeURIComponent(finalHistory.json.next_cursor)}`,
  );
  assert.equal(pageTwo.status, 200);
  assert.equal(pageTwo.json.items.length, 1);
  const noChangeDetail = await uiRequest(
    uiBase,
    `/api/ui/members/${ROUTE}/training/history/${noChange.json.id}`,
  );
  assert.equal(noChangeDetail.json.decision, 'no_change');
  assert.equal(noChangeDetail.json.can_undo, false);
  assert.deepEqual(noChangeDetail.json.edits, []);

  // Restart member: setting, history and role persist.
  await started.close();
  memberBase = null;
  const down = await uiRequest(uiBase, `/api/ui/members/${ROUTE}/training`);
  assert.ok([502, 503].includes(down.status));
  assert.ok(!down.text.includes(API_TOKEN));
  assert.ok(!down.text.includes(uiKey));
  started = await startMember(t, config, observedRoles);
  memberBase = started.url;
  const afterRestart = await uiRequest(uiBase, `/api/ui/members/${ROUTE}/training`);
  assert.equal(afterRestart.status, 200);
  assert.equal(afterRestart.json.enabled, true);
  assert.equal(afterRestart.json.review_count, 3);
  assert.equal(afterRestart.json.reverted_count, 2);
  const afterRestartHistory = await uiRequest(uiBase, `/api/ui/members/${ROUTE}/training/history`);
  assert.equal(afterRestartHistory.json.total, 3);
  assert.match(readRole(config), /Always summarize executed tests plainly\./);
  assert.match(readRole(config), /Unrelated live edit that must survive undo/);
  assert.ok(!readRole(config).includes('include the exact command'));
  const afterRestartDetail = await uiRequest(
    uiBase,
    `/api/ui/members/${ROUTE}/training/history/${changedReview.json.id}`,
  );
  assert.equal(afterRestartDetail.json.undone, true);
  assert.equal(afterRestartDetail.json.decision, 'changed');
  assert.ok(!logs.join('\n').includes(API_TOKEN));
  assert.ok(!logs.join('\n').includes(uiKey));
});
