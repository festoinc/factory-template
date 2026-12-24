import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadConfig, redactSecrets } from '../dist/config.js';
import { documentRevision, writeDocumentAtomic } from '../dist/documents.js';
import { startServer } from '../dist/server.js';
import { sanitizeTaskShellEnvironment } from '../dist/task-environment.js';

const API_TOKEN = 'training-http-member-token';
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-member-training-api-'));
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return root;
}

function rolePath(config) {
  return path.join(config.agentDir, 'AGENTS.md');
}

function readRole(config) {
  return fs.readFileSync(rolePath(config), 'utf8');
}

function writeRole(config, content) {
  writeDocumentAtomic(rolePath(config), content);
}

function setup(t, root, name, options = {}) {
  const managerKey = options.managerKey ?? crypto.randomBytes(32).toString('hex');
  const uiKey = options.uiKey ?? crypto.randomBytes(32).toString('hex');
  const lessonCredential = options.lessonCredential ?? crypto.randomBytes(32).toString('hex');
  const route = options.route ?? ROUTE;
  const config = loadConfig({
    DATA_DIR: path.join(root, name, 'data'),
    WORKSPACE: path.join(root, name, 'workspace'),
    API_TOKEN,
    MEMBER_ROUTE: route,
    TRAINING_MANAGER_HASH: sha256(managerKey),
    TRAINING_UI_HASH: sha256(hmac(uiKey, route)),
    LESSON_REVIEW_HASH: sha256(lessonCredential),
  });
  fs.mkdirSync(config.agentDir, { recursive: true });
  writeRole(config, '# QA\nRun browser tests.\nAlways report test counts.\n');
  return {
    root,
    name,
    config,
    managerKey,
    uiKey,
    lessonCredential,
    uiCredential: hmac(uiKey, route),
    otherUiCredential: hmac(uiKey, route === 'qa' ? 'dev' : 'qa'),
  };
}

async function startFixture(t, ctx, observedRoles = null) {
  const runner = {
    async initialize() {},
    async isModelReady() { return true; },
    async getSessionId() { return 'training-api-session'; },
    async resetSession() { return 'training-api-session'; },
    async dispose() {},
    async runTask(context) {
      if (observedRoles) observedRoles.push(readRole(ctx.config));
      return { finalText: `completed:${context.message}` };
    },
  };
  const started = await startServer({
    config: ctx.config,
    runner,
    logger: silentLogger,
    host: '127.0.0.1',
    port: 0,
  });
  t.after(async () => {
    try { await started.close(); } catch { /* ignore */ }
  });
  return started;
}

async function request(base, method, pathname, { token = API_TOKEN, headers = {}, body } = {}) {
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
  try { json = JSON.parse(text); } catch { /* text only */ }
  return { status: response.status, headers: response.headers, text, json };
}

async function createDoneTask(base, message) {
  const created = await request(base, 'POST', '/api/v1/tasks', { body: { message } });
  assert.equal(created.status, 201);
  const id = created.json.id;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const current = await request(base, 'GET', `/api/v1/tasks/${id}`);
    if (current.json?.status === 'done') return current.json;
    await sleep(10);
  }
  throw new Error(`task ${id} did not complete`);
}

function noChangeBody(observation = 'Work is correct and complete.') {
  return {
    actor: 'manager',
    acceptance: 'accepted',
    observation,
    rationale: 'The role already states the required behavior clearly.',
    evidence: 'Verified task report and test output.',
    decision: 'no_change',
  };
}

function changeBody(expectedRevision, oldText, newText) {
  return {
    actor: 'manager',
    acceptance: 'rejected',
    observation: 'The report omitted executed and skipped test counts.',
    rationale: 'Future reports must include executed and skipped counts.',
    evidence: 'Task report claimed a pass with zero browser tests executed.',
    decision: 'changed',
    expected_revision: expectedRevision,
    edits: [{ old_text: oldText, new_text: newText }],
  };
}

test('training HTTP API enforces caller separation, validates requests, replays and supports review history and undo', async (t) => {
  const root = tempRoot(t);
  const ctx = setup(t, root, 'member');
  const started = await startFixture(t, ctx);
  const base = started.url;
  const managerHeaders = { 'X-Training-Manager-Key': ctx.managerKey };
  const uiHeaders = { 'X-Training-UI-Key': ctx.uiCredential };
  const lessonHeaders = { 'X-Lesson-Review-Key': ctx.lessonCredential };

  // Ordinary bearer authentication is required for reads and writes.
  assert.equal((await request(base, 'GET', '/api/v1/training', { token: null })).status, 401);
  assert.equal((await request(base, 'GET', '/api/v1/training', { token: 'wrong' })).status, 401);

  // First completed task creates outstanding review work discoverable through the summary.
  const firstTask = await createDoneTask(base, 'run browser tests');
  const summary = await request(base, 'GET', '/api/v1/training');
  assert.equal(summary.status, 200);
  assert.equal(summary.json.enabled, true);
  assert.equal(summary.json.revision, 1);
  assert.equal(summary.json.pending_count, 1);
  assert.equal(summary.json.pending_reviews[0].task_id, firstTask.id);
  assert.equal(summary.json.review_count, 0);

  const emptyHistory = await request(base, 'GET', '/api/v1/training/history?limit=1');
  assert.equal(emptyHistory.status, 200);
  assert.deepEqual(emptyHistory.json.items, []);
  assert.equal(emptyHistory.json.total, 0);
  assert.equal((await request(base, 'GET', '/api/v1/training/history?limit=0')).status, 400);
  assert.equal((await request(base, 'GET', '/api/v1/training/history?limit=abc')).status, 400);
  assert.equal((await request(base, 'GET', '/api/v1/training/history?cursor=not-a-cursor')).status, 400);
  assert.equal((await request(base, 'GET', '/api/v1/training/history/trv_missing')).status, 404);

  // No-change review with only the manager credential and bearer succeeds without If-Match.
  for (const rejected of [
    await request(base, 'POST', `/api/v1/tasks/${firstTask.id}/review`, { body: noChangeBody() }),
    await request(base, 'POST', `/api/v1/tasks/${firstTask.id}/review`, {
      headers: { 'X-Training-Manager-Key': 'wrong-key' },
      body: noChangeBody(),
    }),
    await request(base, 'POST', `/api/v1/tasks/${firstTask.id}/review`, {
      headers: { 'X-Training-UI-Key': ctx.uiCredential },
      body: noChangeBody(),
    }),
    await request(base, 'POST', `/api/v1/tasks/${firstTask.id}/review`, {
      headers: lessonHeaders,
      body: noChangeBody(),
    }),
  ]) {
    assert.equal(rejected.status, 403);
    assert.equal(rejected.json.code, 'manager_credential_required');
  }

  const noChange = await request(base, 'POST', `/api/v1/tasks/${firstTask.id}/review`, {
    headers: managerHeaders,
    body: noChangeBody(),
  });
  assert.equal(noChange.status, 200);
  assert.equal(noChange.json.decision, 'no_change');
  assert.equal(noChange.json.publication_status, 'not_applicable');
  assert.equal(noChange.json.revision, documentRevision(readRole(ctx.config)));
  const replay = await request(base, 'POST', `/api/v1/tasks/${firstTask.id}/review`, {
    headers: managerHeaders,
    body: noChangeBody(),
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.id, noChange.json.id);
  assert.equal((await request(base, 'GET', '/api/v1/training')).json.review_count, 1);
  const conflictReplay = await request(base, 'POST', `/api/v1/tasks/${firstTask.id}/review`, {
    headers: managerHeaders,
    body: noChangeBody('Different observation.'),
  });
  assert.equal(conflictReplay.status, 409);
  assert.equal(conflictReplay.json.code, 'review_conflict');

  // Changed review requires strong concrete If-Match and rejects stale revision with 412.
  const secondTask = await createDoneTask(base, 'run another browser test');
  const currentRevision = documentRevision(readRole(ctx.config));
  const missingIfMatch = await request(base, 'POST', `/api/v1/tasks/${secondTask.id}/review`, {
    headers: managerHeaders,
    body: changeBody(currentRevision, 'Always report test counts.', 'Always report executed and skipped counts.'),
  });
  assert.equal(missingIfMatch.status, 400);
  assert.equal(missingIfMatch.json.code, 'revision_required');
  const weakIfMatch = await request(base, 'POST', `/api/v1/tasks/${secondTask.id}/review`, {
    headers: { ...managerHeaders, 'If-Match': `W/"${currentRevision}"` },
    body: changeBody(currentRevision, 'Always report test counts.', 'Always report executed and skipped counts.'),
  });
  assert.equal(weakIfMatch.status, 400);
  assert.equal(weakIfMatch.json.code, 'weak_revision');
  const staleIfMatch = await request(base, 'POST', `/api/v1/tasks/${secondTask.id}/review`, {
    headers: { ...managerHeaders, 'If-Match': '"stale-revision"' },
    body: changeBody('stale-revision', 'Always report test counts.', 'Always report executed and skipped counts.'),
  });
  assert.equal(staleIfMatch.status, 412);
  assert.equal(staleIfMatch.json.code, 'revision_mismatch');
  assert.equal(staleIfMatch.json.current_revision, currentRevision);
  assert.equal((await request(base, 'GET', '/api/v1/training/history')).json.total, 1, 'failed review must not be stored');

  const changed = await request(base, 'POST', `/api/v1/tasks/${secondTask.id}/review`, {
    headers: { ...managerHeaders, 'If-Match': `"${currentRevision}"` },
    body: changeBody(currentRevision, 'Always report test counts.', 'Always report executed and skipped counts.'),
  });
  assert.equal(changed.status, 200);
  assert.equal(changed.json.decision, 'changed');
  assert.equal(changed.json.publication_status, 'published');
  assert.equal(changed.json.revision, documentRevision(readRole(ctx.config)));
  assert.equal(changed.json.after_revision, changed.json.revision);
  assert.equal(changed.json.before_revision, currentRevision);
  assert.ok(readRole(ctx.config).includes('executed and skipped counts'));
  assert.equal(changed.headers.get('etag'), `"${changed.json.revision}"`);

  // Identical replay returns the saved decision without applying a second edit.
  const bytesAfterChange = fs.readFileSync(rolePath(ctx.config));
  const changedReplay = await request(base, 'POST', `/api/v1/tasks/${secondTask.id}/review`, {
    headers: { ...managerHeaders, 'If-Match': `"${currentRevision}"` },
    body: changeBody(currentRevision, 'Always report test counts.', 'Always report executed and skipped counts.'),
  });
  assert.equal(changedReplay.status, 200);
  assert.equal(changedReplay.json.id, changed.json.id);
  assert.deepEqual(fs.readFileSync(rolePath(ctx.config)), bytesAfterChange);
  const wrongReplay = await request(base, 'POST', `/api/v1/tasks/${secondTask.id}/review`, {
    headers: { ...managerHeaders, 'If-Match': `"${currentRevision}"` },
    body: changeBody(currentRevision, 'Always report test counts.', 'Report something else.'),
  });
  assert.equal(wrongReplay.status, 409);
  assert.equal(wrongReplay.json.code, 'review_conflict');

  // History pagination is newest-first and detail exposes changes and evidence.
  const page1 = await request(base, 'GET', '/api/v1/training/history?limit=1');
  assert.equal(page1.status, 200);
  assert.equal(page1.json.total, 2);
  assert.equal(page1.json.items.length, 1);
  assert.equal(page1.json.items[0].id, changed.json.id);
  assert.equal(page1.json.next_cursor !== null, true);
  const page2 = await request(
    base,
    'GET',
    `/api/v1/training/history?limit=1&cursor=${encodeURIComponent(page1.json.next_cursor)}`,
  );
  assert.equal(page2.status, 200);
  assert.equal(page2.json.items[0].id, noChange.json.id);
  assert.equal(page2.json.next_cursor, null);
  const detail = await request(base, 'GET', `/api/v1/training/history/${changed.json.id}`);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.json.edits, [{
    op: 'replace',
    old_text: 'Always report test counts.',
    new_text: 'Always report executed and skipped counts.',
  }]);
  assert.equal(detail.json.publication.status, 'published');
  assert.equal(detail.json.can_undo, true);
  const noChangeDetail = await request(base, 'GET', `/api/v1/training/history/${noChange.json.id}`);
  assert.equal(noChangeDetail.status, 200);
  assert.equal(noChangeDetail.json.rationale, noChange.json.rationale);

  // Toggle requires the route-scoped UI credential, not the manager, lesson, or bearer-only caller.
  for (const rejected of [
    await request(base, 'PUT', '/api/v1/training', { body: { enabled: false, expected_revision: 1 } }),
    await request(base, 'PUT', '/api/v1/training', { headers: managerHeaders, body: { enabled: false, expected_revision: 1 } }),
    await request(base, 'PUT', '/api/v1/training', { headers: lessonHeaders, body: { enabled: false, expected_revision: 1 } }),
    await request(base, 'PUT', '/api/v1/training', {
      headers: { 'X-Training-UI-Key': ctx.otherUiCredential },
      body: { enabled: false, expected_revision: 1 },
    }),
  ]) {
    assert.equal(rejected.status, 403);
    assert.equal(rejected.json.code, 'ui_credential_required');
  }
  const invalidToggle = await request(base, 'PUT', '/api/v1/training', {
    headers: uiHeaders,
    body: { enabled: 'false', expected_revision: 1 },
  });
  assert.equal(invalidToggle.status, 400);
  assert.equal(invalidToggle.json.code, 'invalid_request');
  const missingToggleRevision = await request(base, 'PUT', '/api/v1/training', {
    headers: uiHeaders,
    body: { enabled: false },
  });
  assert.equal(missingToggleRevision.status, 400);
  assert.equal(missingToggleRevision.json.code, 'revision_required');
  assert.equal((await request(base, 'GET', '/api/v1/training')).json.enabled, true);
  assert.equal((await request(base, 'GET', '/api/v1/training')).json.revision, 1);
  const weakToggle = await request(base, 'PUT', '/api/v1/training', {
    headers: { ...uiHeaders, 'If-Match': 'W/"1"' },
    body: { enabled: false },
  });
  assert.equal(weakToggle.status, 400);
  assert.equal(weakToggle.json.code, 'weak_revision');
  const conflictToggle = await request(base, 'PUT', '/api/v1/training', {
    headers: { ...uiHeaders, 'If-Match': '"1"' },
    body: { enabled: false, expected_revision: 2 },
  });
  assert.equal(conflictToggle.status, 400);
  assert.equal(conflictToggle.json.code, 'invalid_revision');

  const off = await request(base, 'PUT', '/api/v1/training', {
    headers: uiHeaders,
    body: { enabled: false, expected_revision: 1 },
  });
  assert.equal(off.status, 200);
  assert.equal(off.json.enabled, false);
  assert.equal(off.json.revision, 2);
  assert.equal(off.json.changed, true);
  const sameOff = await request(base, 'PUT', '/api/v1/training', {
    headers: { ...uiHeaders, 'If-Match': '"2"' },
    body: { enabled: false },
  });
  assert.equal(sameOff.status, 200);
  assert.equal(sameOff.json.revision, 2);
  assert.equal(sameOff.json.changed, false);
  const staleOff = await request(base, 'PUT', '/api/v1/training', {
    headers: uiHeaders,
    body: { enabled: true, expected_revision: 1 },
  });
  assert.equal(staleOff.status, 412);
  assert.equal(staleOff.json.code, 'setting_revision_mismatch');
  assert.equal(staleOff.json.current_revision, 2);
  assert.equal((await request(base, 'GET', '/api/v1/training')).json.enabled, false);

  // Disabled training rejects review submissions and pending queue disappears until a fresh enabled interval.
  const thirdTask = await createDoneTask(base, 'task while disabled');
  assert.equal((await request(base, 'GET', '/api/v1/training')).json.pending_count, 0);
  const disabledReview = await request(base, 'POST', `/api/v1/tasks/${thirdTask.id}/review`, {
    headers: managerHeaders,
    body: noChangeBody(),
  });
  assert.equal(disabledReview.status, 409);
  assert.equal(disabledReview.json.code, 'training_disabled');
  const on = await request(base, 'PUT', '/api/v1/training', {
    headers: uiHeaders,
    body: { enabled: true, expected_revision: 2 },
  });
  assert.equal(on.status, 200);
  assert.equal(on.json.enabled, true);
  assert.equal(on.json.revision, 3);
  assert.equal((await request(base, 'GET', '/api/v1/training')).json.pending_count, 0);
  const notEligibleTask = await request(base, 'POST', `/api/v1/tasks/${thirdTask.id}/review`, {
    headers: managerHeaders,
    body: noChangeBody(),
  });
  assert.equal(notEligibleTask.status, 409);
  assert.equal(notEligibleTask.json.code, 'task_not_eligible');

  // A task completed in an earlier enabled interval is stale after off/on and must never be revived.
  const staleSettingTask = await createDoneTask(base, 'task eligible before off/on');
  const offAgain = await request(base, 'PUT', '/api/v1/training', {
    headers: uiHeaders,
    body: { enabled: false, expected_revision: 3 },
  });
  assert.equal(offAgain.status, 200);
  assert.equal(offAgain.json.revision, 4);
  const onAgain = await request(base, 'PUT', '/api/v1/training', {
    headers: uiHeaders,
    body: { enabled: true, expected_revision: 4 },
  });
  assert.equal(onAgain.status, 200);
  assert.equal(onAgain.json.revision, 5);
  const staleTask = await request(base, 'POST', `/api/v1/tasks/${staleSettingTask.id}/review`, {
    headers: managerHeaders,
    body: noChangeBody(),
  });
  assert.equal(staleTask.status, 409);
  assert.equal(staleTask.json.code, 'training_setting_stale');

  // Undo requires the UI credential and a current If-Match, works while training is off, and rejects repeats.
  const freshTask = await createDoneTask(base, 'task enabled again');
  const offForUndo = await request(base, 'PUT', '/api/v1/training', {
    headers: uiHeaders,
    body: { enabled: false, expected_revision: 5 },
  });
  assert.equal(offForUndo.status, 200);
  const liveRevision = documentRevision(readRole(ctx.config));
  for (const rejected of [
    await request(base, 'POST', `/api/v1/training/history/${changed.json.id}/undo`, {
      headers: { 'If-Match': `"${liveRevision}"` },
      body: { actor: 'user-operator' },
    }),
    await request(base, 'POST', `/api/v1/training/history/${changed.json.id}/undo`, {
      headers: { ...managerHeaders, 'If-Match': `"${liveRevision}"` },
      body: { actor: 'user-operator' },
    }),
    await request(base, 'POST', `/api/v1/training/history/${changed.json.id}/undo`, {
      headers: { ...uiHeaders, 'X-Training-UI-Key': ctx.otherUiCredential, 'If-Match': `"${liveRevision}"` },
      body: { actor: 'user-operator' },
    }),
  ]) {
    assert.equal(rejected.status, 403);
    assert.equal(rejected.json.code, 'ui_credential_required');
  }
  const missingUndoMatch = await request(base, 'POST', `/api/v1/training/history/${changed.json.id}/undo`, {
    headers: uiHeaders,
    body: { actor: 'user-operator' },
  });
  assert.equal(missingUndoMatch.status, 400);
  assert.equal(missingUndoMatch.json.code, 'revision_required');
  const staleUndo = await request(base, 'POST', `/api/v1/training/history/${changed.json.id}/undo`, {
    headers: { ...uiHeaders, 'If-Match': '"stale"' },
    body: { actor: 'user-operator' },
  });
  assert.equal(staleUndo.status, 412);
  assert.equal(staleUndo.json.code, 'revision_mismatch');
  const undone = await request(base, 'POST', `/api/v1/training/history/${changed.json.id}/undo`, {
    headers: { ...uiHeaders, 'If-Match': `"${liveRevision}"` },
    body: { actor: 'user-operator' },
  });
  assert.equal(undone.status, 200);
  assert.equal(undone.json.publication_status, 'published');
  assert.equal(undone.json.review.undone, true);
  assert.equal(undone.json.revision, documentRevision(readRole(ctx.config)));
  assert.ok(!readRole(ctx.config).includes('executed and skipped counts'));
  assert.ok(readRole(ctx.config).includes('Always report test counts.'));
  assert.equal(undone.headers.get('etag'), `"${undone.json.revision}"`);
  const duplicateUndo = await request(base, 'POST', `/api/v1/training/history/${changed.json.id}/undo`, {
    headers: { ...uiHeaders, 'If-Match': `"${undone.json.revision}"` },
    body: { actor: 'user-operator' },
  });
  assert.equal(duplicateUndo.status, 409);
  assert.equal(duplicateUndo.json.code, 'already_undone');

  // Human lesson review stays independent of training credentials and disabled training.
  const now = new Date().toISOString();
  started.db.db.prepare(
    `INSERT INTO lesson_candidates
       (id, task_id, title, lesson, proposed_severity, severity, status, created_at)
     VALUES (?, ?, ?, ?, 'normal', 'normal', 'pending', ?)`,
  ).run('lsn_aaaaaaaaaaaaaaaaaaaaaaaa', firstTask.id, 'Keep reports concise', 'Summarize results concisely.', now);
  assert.equal(
    (await request(base, 'POST', '/api/v1/lessons/lsn_aaaaaaaaaaaaaaaaaaaaaaaa/review', {
      headers: { ...lessonHeaders, 'X-Lesson-Review-Key': ctx.managerKey },
      body: { status: 'approved', severity: 'normal' },
    })).status,
    403,
  );
  assert.equal(
    (await request(base, 'POST', '/api/v1/lessons/lsn_aaaaaaaaaaaaaaaaaaaaaaaa/review', {
      headers: { 'X-Lesson-Review-Key': ctx.uiCredential },
      body: { status: 'approved', severity: 'normal' },
    })).status,
    403,
  );
  const lessonApproved = await request(base, 'POST', '/api/v1/lessons/lsn_aaaaaaaaaaaaaaaaaaaaaaaa/review', {
    headers: lessonHeaders,
    body: { status: 'approved', severity: 'normal' },
  });
  assert.equal(lessonApproved.status, 200);
  assert.equal(lessonApproved.json.status, 'approved');
  assert.equal((await request(base, 'GET', '/api/v1/training')).json.enabled, false);

  // Lifecycle holds block training mutations with retryable 409 while reads remain available.
  started.db.beginDrain('op-training-http');
  started.db.hold('op-training-http');
  const heldReview = await request(base, 'POST', `/api/v1/tasks/${freshTask.id}/review`, {
    headers: managerHeaders,
    body: noChangeBody(),
  });
  assert.equal(heldReview.status, 409);
  assert.equal(heldReview.json.code, 'member_held');
  assert.equal(heldReview.json.retry_after, 5);
  assert.equal(heldReview.headers.get('retry-after'), '5');
  const heldToggle = await request(base, 'PUT', '/api/v1/training', {
    headers: uiHeaders,
    body: { enabled: true, expected_revision: 6 },
  });
  assert.equal(heldToggle.status, 409);
  assert.equal(heldToggle.json.code, 'member_held');
  assert.equal((await request(base, 'GET', '/api/v1/training')).status, 200);
  started.db.resumeLifecycle('op-training-http');

  // Error responses never expose the configured credentials or hashes.
  const allText = [
    summary.text,
    noChange.text,
    changed.text,
    detail.text,
    off.text,
    disabledReview.text,
    heldReview.text,
  ].join('\n');
  for (const secret of [ctx.managerKey, ctx.uiKey, ctx.uiCredential, ctx.lessonCredential]) {
    assert.ok(!allText.includes(secret), 'response leaked credential material');
  }
});

test('training HTTP state, history and runner-visible role changes survive restart and live races', async (t) => {
  const root = tempRoot(t);
  const ctx = setup(t, root, 'restart', { route: 'dev' });
  const managerHeaders = { 'X-Training-Manager-Key': ctx.managerKey };
  const uiHeaders = { 'X-Training-UI-Key': ctx.uiCredential };
  const observedRoles = [];
  let started = await startFixture(t, ctx, observedRoles);
  const base = started.url;

  const firstTask = await createDoneTask(base, 'first task');
  const revision = documentRevision(readRole(ctx.config));
  const changed = await request(base, 'POST', `/api/v1/tasks/${firstTask.id}/review`, {
    headers: { ...managerHeaders, 'If-Match': `"${revision}"` },
    body: {
      actor: 'manager',
      acceptance: 'rejected',
      observation: 'The report skipped the required evidence.',
      rationale: 'Future reports must include concrete verification evidence.',
      evidence: 'Task report lacked test output.',
      decision: 'changed',
      expected_revision: revision,
      edits: [{ old_text: 'Always report test counts.', new_text: 'Always report test counts and attach evidence.' }],
    },
  });
  assert.equal(changed.status, 200);
  assert.equal(changed.json.publication_status, 'published');
  assert.ok(observedRoles[0].includes('Always report test counts.'));

  // Next task reads the updated role immediately through the member HTTP path.
  const secondTask = await createDoneTask(base, 'second task');
  assert.equal(observedRoles.length, 2);
  assert.ok(observedRoles[1].includes('Always report test counts and attach evidence.'));

  // Live toggle race: off while a task that was created under the enabled revision is complete.
  const racingTask = await createDoneTask(base, 'racing task');
  const off = await request(base, 'PUT', '/api/v1/training', {
    headers: uiHeaders,
    body: { enabled: false, expected_revision: changed.json.setting_revision },
  });
  assert.equal(off.status, 200);
  assert.equal(off.json.revision, changed.json.setting_revision + 1);
  const racingReview = await request(base, 'POST', `/api/v1/tasks/${racingTask.id}/review`, {
    headers: managerHeaders,
    body: noChangeBody('A late review after the user turned training off.'),
  });
  assert.equal(racingReview.status, 409);
  assert.equal(racingReview.json.code, 'training_disabled');
  assert.equal((await request(base, 'GET', '/api/v1/training')).json.pending_count, 0);

  // Restart preserves the off setting, revision, review history and document bytes.
  const persistedBytes = fs.readFileSync(rolePath(ctx.config));
  const historyBefore = await request(base, 'GET', '/api/v1/training/history');
  await started.close();
  started = await startFixture(t, ctx, observedRoles);
  const reopenedBase = started.url;
  const summary = await request(reopenedBase, 'GET', '/api/v1/training');
  assert.equal(summary.status, 200);
  assert.equal(summary.json.enabled, false);
  assert.equal(summary.json.revision, off.json.revision);
  assert.equal(summary.json.review_count, historyBefore.json.total);
  assert.equal(summary.json.changed_count, 1);
  const detail = await request(reopenedBase, 'GET', `/api/v1/training/history/${changed.json.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.decision, 'changed');
  assert.deepEqual(fs.readFileSync(rolePath(ctx.config)), persistedBytes);
  assert.ok(!readRole(ctx.config).includes('late review'));
});


test('training verification hashes are stripped from task shells and redacted from logs', (t) => {
  const root = tempRoot(t);
  const managerHash = 'a'.repeat(64);
  const uiHash = 'b'.repeat(64);
  const config = loadConfig({
    DATA_DIR: path.join(root, 'data'),
    WORKSPACE: path.join(root, 'workspace'),
    API_TOKEN: 'shell-api-token',
    PROVIDER_API_KEY: 'provider-secret-value',
    TRAINING_MANAGER_HASH: managerHash,
    TRAINING_UI_HASH: uiHash,
  });
  const shellEnv = sanitizeTaskShellEnvironment({
    PATH: '/usr/bin',
    TRAINING_MANAGER_HASH: managerHash,
    TRAINING_MANAGER_KEY: 'raw-manager-key-value',
    TRAINING_UI_HASH: uiHash,
    TRAINING_UI_KEY: 'raw-ui-key-value',
    LESSON_REVIEW_HASH: 'lesson-review-hash',
    LESSON_REVIEW_KEY: 'lesson-review-key',
    API_TOKEN: 'shell-api-token',
    PROVIDER_API_KEY: 'provider-secret-value',
  }, config, 'factory-qa-tsk_abc');
  assert.equal(shellEnv.PATH, '/usr/bin');
  assert.equal(shellEnv.COMPOSE_PROJECT_NAME, 'factory-qa-tsk_abc');
  for (const key of [
    'TRAINING_MANAGER_HASH',
    'TRAINING_MANAGER_KEY',
    'TRAINING_UI_HASH',
    'TRAINING_UI_KEY',
    'LESSON_REVIEW_HASH',
    'LESSON_REVIEW_KEY',
    'API_TOKEN',
    'PROVIDER_API_KEY',
  ]) {
    assert.equal(shellEnv[key], undefined, `${key} must be stripped from task shells`);
  }
  const rendered = redactSecrets(`hash=${managerHash} ui=${uiHash}`, config);
  assert.equal(rendered.includes(managerHash), false);
  assert.equal(rendered.includes(uiHash), false);
});
