import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';

import { createUiServer } from '../server/app.mjs';

const tempDirs = [];
const servers = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    const app = servers.pop();
    await app.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

const TOKEN = 'member-bearer-secret-token';
const UI_KEY = 'training-ui-secret-key';
const REVIEW_KEY = 'lesson-review-secret-key';
const PASS = 'basic-secret-pass';
const REVIEW_ID = `trv_${'a'.repeat(24)}`;
const REVIEW_ID_2 = `trv_${'b'.repeat(24)}`;
const TASK_ID = 'tsk_0123456789abcdef01234567';
const TASK_ID_2 = 'tsk_fedcba9876543210fedcba98';

const summaryBody = () => ({
  enabled: true,
  revision: 3,
  updated_at: '2025-01-02T03:04:05.000Z',
  review_count: 2,
  changed_count: 1,
  no_change_count: 1,
  reverted_count: 0,
  last_improvement_at: '2025-01-02T03:04:06.000Z',
  pending_count: 1,
  pending_reviews: [
    {
      task_id: TASK_ID_2,
      awaiting_since: '2025-01-02T03:04:07.000Z',
      setting_revision: 3,
      instruction_revision: 'b'.repeat(64),
      task_created_at: '2025-01-02T03:00:00.000Z',
      task_finished_at: '2025-01-02T03:04:00.000Z',
    },
  ],
  unresolved_publication_count: 1,
  unresolved_publications: [
    {
      id: 'tpub_0123456789abcdef01234567',
      kind: 'review_edit',
      review_id: REVIEW_ID,
      undo_id: null,
      status: 'pending',
      before_revision: 'a'.repeat(64),
      after_revision: 'b'.repeat(64),
      observed_revision: null,
      conflict_reason: null,
      last_error: 'interrupted',
      created_at: '2025-01-02T03:04:08.000Z',
      completed_at: null,
      target_content: `RAW_DOCUMENT ${TOKEN} ${UI_KEY}`,
      content: `FULL_DOCUMENT ${TOKEN}`,
    },
  ],
  hidden_manager_secret: UI_KEY,
  raw_error: `secret ${TOKEN}`,
});

const reviewSummary = (id, overrides = {}) => ({
  id,
  task_id: TASK_ID,
  actor: 'manager',
  created_at: '2025-01-02T03:04:05.000Z',
  acceptance: 'rejected',
  observation: 'The report claimed tests passed with zero executed.',
  rationale: 'Require executed and skipped counts.',
  evidence: 'Report artifact /workspace/report.txt',
  missing_evidence: null,
  decision: 'changed',
  instruction_revision: 'c'.repeat(64),
  setting_revision: 3,
  before_revision: 'd'.repeat(64),
  after_revision: 'e'.repeat(64),
  publication_status: 'published',
  edit_count: 1,
  undone: false,
  undone_at: null,
  target_content: `RAW_DOCUMENT ${TOKEN}`,
  hidden_secret: UI_KEY,
  ...overrides,
});

const publicationBody = () => ({
  id: 'tpub_0123456789abcdef01234567',
  kind: 'review_edit',
  review_id: REVIEW_ID,
  undo_id: null,
  status: 'published',
  before_revision: 'd'.repeat(64),
  after_revision: 'e'.repeat(64),
  observed_revision: null,
  conflict_reason: null,
  last_error: null,
  created_at: '2025-01-02T03:04:05.000Z',
  completed_at: '2025-01-02T03:04:05.000Z',
  target_content: `FULL_ROLE ${TOKEN}`,
});

const detailBody = (id = REVIEW_ID, overrides = {}) => ({
  ...reviewSummary(id),
  edits: [
    {
      op: 'replace',
      old_text: 'Always report test counts.',
      new_text: 'Always report executed and skipped counts.',
      hidden_diff_field: 'DROP',
    },
  ],
  publication: publicationBody(),
  undos: [],
  undo: null,
  assessments: [
    {
      id: 'tas_0123456789abcdef01234567',
      target_review_id: REVIEW_ID_2,
      status: 'followed',
      evidence: 'Next report listed 4 executed, 0 skipped.',
      created_at: '2025-01-02T04:00:00.000Z',
    },
  ],
  follow_up_assessments: [],
  can_undo: true,
  hidden_detail_secret: `DETAIL ${TOKEN}`,
  ...overrides,
});

async function request(baseUrl, pathname, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.auth !== false) {
    headers.Authorization = `Basic ${Buffer.from(`ui-user:${PASS}`, 'utf8').toString('base64')}`;
  }
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: options.method || 'GET',
    headers,
    body: options.body,
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Plain text response.
  }
  return { status: response.status, headers: response.headers, text, json };
}

async function createFixture({ fetchImpl, trainingUiKey = UI_KEY } = {}) {
  const distDir = makeTempDir('factory-ui-training-dist-');
  fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><div id="root">UI</div>');
  const snapshot = {
    hasMember(route) {
      return route === 'alpha' || route === 'beta';
    },
    getConfig() {
      return { members: [{ route: 'alpha' }, { route: 'beta' }] };
    },
  };
  const poller = {
    getStatusSnapshot() {
      return { lastUpdated: null, poll: {}, members: [] };
    },
  };
  const logs = [];
  const app = createUiServer({
    snapshot,
    poller,
    distDir,
    uiUser: 'ui-user',
    uiPass: PASS,
    gatewayUrl: 'http://member-gateway.test',
    memberApiToken: TOKEN,
    reviewKey: REVIEW_KEY,
    trainingUiKey,
    requestTimeoutMs: 250,
    fetchImpl,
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
  const listening = await app.listen();
  servers.push(app);
  return { baseUrl: listening.url, logs };
}

function mediaHeaders(extra = {}) {
  return {
    'Content-Type': 'application/json',
    'X-Training-UI': '1',
    'Sec-Fetch-Site': 'same-origin',
    ...extra,
  };
}

test('training proxy reads summaries, history and detail with validation, redaction and auth', async () => {
  const calls = [];
  let mode = 'normal';
  const fixture = await createFixture({
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const parsed = new URL(url);
      if (mode === 'invalid-summary') return Response.json({ enabled: 'yes' });
      if (mode === 'malformed-history') {
        return Response.json({ items: [], next_cursor: 'bad cursor!', total: 0 });
      }
      if (mode === 'upstream-error') {
        return Response.json({ error: `UPSTREAM ${TOKEN} ${UI_KEY}`, code: 'hidden_secret_code' }, { status: 500 });
      }
      if (parsed.pathname === '/v1/alpha/training') return Response.json(summaryBody());
      if (parsed.pathname === '/v1/alpha/training/history') {
        return Response.json({
          items: [reviewSummary(REVIEW_ID, { observation: `echo ${TOKEN}` })],
          next_cursor: 'eyJjdXJzb3IiOjF9',
          total: 1,
          hidden_page_secret: UI_KEY,
        });
      }
      if (parsed.pathname === `/v1/alpha/training/history/${REVIEW_ID}`) {
        return Response.json(
          detailBody(REVIEW_ID, {
            rationale: `echo ${UI_KEY} ${createHmac('sha256', UI_KEY).update('alpha').digest('hex')}`,
          }),
        );
      }
      if (parsed.pathname === `/v1/alpha/tasks/${TASK_ID}`) {
        return Response.json({
          id: TASK_ID,
          message: `RAW MESSAGE ${TOKEN} ${UI_KEY}`,
          status: 'done',
          result: {
            outcome: 'pass',
            summary: `Ran tests with ${TOKEN}, ${UI_KEY} and ${createHmac('sha256', UI_KEY).update('alpha').digest('hex')}.`,
            artifacts: [`/workspace/${TOKEN}`],
            lesson_candidates: [{ title: 'secret lesson' }],
          },
          final_text: `RAW FINAL ${TOKEN}`,
          error: `RAW ERROR ${TOKEN}`,
          created_at: '2025-01-02T03:00:00.000Z',
          started_at: '2025-01-02T03:00:05.000Z',
          finished_at: '2025-01-02T03:00:10.000Z',
          training_eligible: true,
          training_setting_revision: 3,
          training_instruction_revision: 'c'.repeat(64),
          hidden_task_secret: `HIDDEN ${UI_KEY}`,
        });
      }
      if (parsed.pathname === `/v1/alpha/tasks/${TASK_ID_2}`) {
        return Response.json({
          id: TASK_ID,
          status: 'done',
          created_at: '2025-01-02T03:00:00.000Z',
          started_at: null,
          finished_at: null,
          result: null,
        });
      }
      if (parsed.pathname === `/v1/alpha/training/history/${REVIEW_ID_2}`) {
        return Response.json(detailBody(REVIEW_ID));
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    },
  });

  assert.equal((await request(fixture.baseUrl, '/api/ui/members/alpha/training', { auth: false })).status, 401);
  assert.equal((await request(fixture.baseUrl, '/api/ui/members/unknown/training')).status, 404);
  assert.equal((await request(fixture.baseUrl, '/api/ui/members/alpha/training/history/trv_bad')).status, 400);
  assert.equal((await request(fixture.baseUrl, '/api/ui/members/alpha/training/history?limit=0')).status, 400);
  assert.equal((await request(fixture.baseUrl, '/api/ui/members/alpha/training/history?cursor=bad%20cursor')).status, 400);
  assert.equal((await request(fixture.baseUrl, '/api/ui/members/alpha/training/history?unknown=1')).status, 400);
  assert.equal(calls.length, 0);

  const summary = await request(fixture.baseUrl, '/api/ui/members/alpha/training');
  assert.equal(summary.status, 200);
  assert.equal(summary.json.enabled, true);
  assert.equal(summary.json.revision, 3);
  assert.equal(summary.json.pending_count, 1);
  assert.equal(summary.json.unresolved_publications[0].status, 'pending');
  assert.equal(summary.json.hidden_manager_secret, undefined);
  assert.equal(summary.json.raw_error, undefined);
  assert.equal(summary.json.unresolved_publications[0].target_content, undefined);
  assert.equal(summary.json.unresolved_publications[0].content, undefined);
  assert.ok(!summary.text.includes(TOKEN));
  assert.ok(!summary.text.includes(UI_KEY));
  assert.equal(calls[0].url, 'http://member-gateway.test/v1/alpha/training');
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0].options.headers['X-Training-UI-Key'], undefined);

  const history = await request(fixture.baseUrl, '/api/ui/members/alpha/training/history?limit=2&cursor=eyJhIjoxfQ');
  assert.equal(history.status, 200);
  assert.equal(history.json.items.length, 1);
  assert.equal(history.json.items[0].hidden_secret, undefined);
  assert.equal(history.json.items[0].target_content, undefined);
  assert.equal(history.json.hidden_page_secret, undefined);
  assert.ok(!history.text.includes(TOKEN));
  assert.ok(history.text.includes('[REDACTED]'));
  assert.equal(calls[1].url, 'http://member-gateway.test/v1/alpha/training/history?limit=2&cursor=eyJhIjoxfQ');
  assert.equal(calls[1].options.headers['X-Training-UI-Key'], undefined);

  const detail = await request(fixture.baseUrl, `/api/ui/members/alpha/training/history/${REVIEW_ID}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.id, REVIEW_ID);
  assert.equal(detail.json.edits.length, 1);
  assert.equal(detail.json.edits[0].hidden_diff_field, undefined);
  assert.equal(detail.json.publication.target_content, undefined);
  assert.equal(detail.json.hidden_detail_secret, undefined);
  assert.equal(detail.json.assessments[0].id, undefined);
  assert.ok(!detail.text.includes(TOKEN));
  assert.ok(!detail.text.includes(UI_KEY));
  assert.ok(
    !detail.text.includes(createHmac('sha256', UI_KEY).update('alpha').digest('hex')),
  );
  assert.ok(detail.text.includes('[REDACTED]'));

  const taskSummary = await request(fixture.baseUrl, `/api/ui/members/alpha/tasks/${TASK_ID}`);
  assert.equal(taskSummary.status, 200);
  assert.deepEqual(
    Object.keys(taskSummary.json).sort(),
    ['created_at', 'finished_at', 'id', 'outcome', 'started_at', 'status', 'summary'].sort(),
  );
  assert.equal(taskSummary.json.id, TASK_ID);
  assert.equal(taskSummary.json.status, 'done');
  assert.equal(taskSummary.json.outcome, 'pass');
  assert.match(taskSummary.json.summary, /Ran tests with/);
  assert.ok(taskSummary.json.summary.includes('[REDACTED]'));
  assert.ok(!taskSummary.text.includes(TOKEN));
  assert.ok(!taskSummary.text.includes(UI_KEY));
  assert.ok(
    !taskSummary.text.includes(createHmac('sha256', UI_KEY).update('alpha').digest('hex')),
  );
  assert.ok(!taskSummary.text.includes('RAW MESSAGE'));
  assert.ok(!taskSummary.text.includes('RAW FINAL'));
  assert.ok(!taskSummary.text.includes('RAW ERROR'));
  assert.ok(!taskSummary.text.includes('artifacts'));
  assert.ok(!taskSummary.text.includes('lesson_candidates'));
  assert.equal(calls[calls.length - 1].options.headers['X-Training-UI-Key'], undefined);

  assert.equal(
    (await request(fixture.baseUrl, '/api/ui/members/alpha/tasks/tsk_bad')).status,
    400,
  );
  assert.equal(
    (await request(fixture.baseUrl, `/api/ui/members/alpha/tasks/${TASK_ID_2}`)).status,
    502,
  );
  assert.equal(
    (await request(fixture.baseUrl, `/api/ui/members/alpha/tasks/${TASK_ID_2}`, { method: 'POST' })).status,
    405,
  );
  assert.equal(
    (await request(fixture.baseUrl, `/api/ui/members/beta/tasks/${TASK_ID}`)).status,
    404,
  );
  const missingTaskCallIndex = calls.length;
  assert.equal(
    (await request(fixture.baseUrl, '/api/ui/members/alpha/tasks/tsk_aaaaaaaaaaaaaaaaaaaaaaaa')).status,
    404,
  );
  assert.equal(calls.length, missingTaskCallIndex + 1);
  assert.equal(
    (await request(fixture.baseUrl, `/api/ui/members/alpha/tasks/${TASK_ID}`, { auth: false })).status,
    401,
  );

  const mismatchedDetail = await request(
    fixture.baseUrl,
    `/api/ui/members/alpha/training/history/${REVIEW_ID_2}`,
  );
  assert.equal(mismatchedDetail.status, 502);
  assert.equal(mismatchedDetail.json.code, 'invalid_member_response');

  mode = 'invalid-summary';
  const invalid = await request(fixture.baseUrl, '/api/ui/members/alpha/training');
  assert.equal(invalid.status, 502);
  assert.equal(invalid.json.code, 'invalid_member_response');

  mode = 'malformed-history';
  const malformed = await request(fixture.baseUrl, '/api/ui/members/alpha/training/history');
  assert.equal(malformed.status, 502);
  assert.equal(malformed.json.code, 'invalid_member_response');

  mode = 'upstream-error';
  const upstreamError = await request(fixture.baseUrl, '/api/ui/members/alpha/training');
  assert.equal(upstreamError.status, 502);
  assert.ok(!upstreamError.text.includes(TOKEN));
  assert.ok(!upstreamError.text.includes(UI_KEY));
  assert.ok(!upstreamError.text.includes('hidden_secret_code'));
  assert.equal(upstreamError.json.code, 'member_unavailable');
});

test('training proxy validates toggle and undo requests, derives route credentials and maps conflicts', async () => {
  const calls = [];
  let toggleMode = 'ok';
  let undoMode = 'ok';
  const fixture = await createFixture({
    fetchImpl: async (url, options) => {
      calls.push({ url, options, body: options.body ? JSON.parse(options.body) : null });
      const parsed = new URL(url);
      if (options.method === 'PUT' && parsed.pathname === '/v1/alpha/training') {
        if (toggleMode === 'conflict') {
          return Response.json(
            { error: `STALE ${TOKEN} ${UI_KEY}`, code: 'setting_revision_mismatch', current_revision: 4 },
            { status: 412 },
          );
        }
        if (toggleMode === 'held') {
          return Response.json(
            { error: `HELD ${TOKEN}`, code: 'member_held', retry_after: 5, state: 'held' },
            { status: 409 },
          );
        }
        return Response.json({
          ...summaryBody(),
          enabled: false,
          revision: 4,
          pending_count: 0,
          pending_reviews: [],
          unresolved_publication_count: 0,
          unresolved_publications: [],
          changed: true,
          hidden_secret: `HIDDEN ${UI_KEY}`,
        });
      }
      if (options.method === 'PUT' && parsed.pathname === '/v1/beta/training') {
        return Response.json({
          ...summaryBody(),
          enabled: false,
          revision: 9,
          pending_count: 0,
          pending_reviews: [],
          unresolved_publication_count: 0,
          unresolved_publications: [],
          changed: true,
        });
      }
      if (options.method === 'GET' && parsed.pathname === '/v1/alpha/files/agents-md') {
        return Response.json({
          file: 'agents-md',
          filename: 'AGENTS.md',
          content: 'live role',
          revision: 'f'.repeat(64),
          extra_secret: TOKEN,
        });
      }
      if (options.method === 'POST' && parsed.pathname.startsWith('/v1/alpha/training/history/')) {
        if (undoMode === 'conflict') {
          return Response.json(
            { error: `CONFLICT ${TOKEN}`, code: 'undo_conflict' },
            { status: 409 },
          );
        }
        if (undoMode === 'stale') {
          return Response.json(
            { error: `STALE ${TOKEN}`, code: 'revision_mismatch', current_revision: '1'.repeat(64) },
            { status: 412 },
          );
        }
        const undo = {
          id: 'tun_0123456789abcdef01234567',
          review_id: REVIEW_ID,
          actor: 'dashboard-user',
          status: 'published',
          before_revision: 'e'.repeat(64),
          after_revision: 'f'.repeat(64),
          created_at: '2025-01-02T05:00:00.000Z',
          completed_at: '2025-01-02T05:00:00.000Z',
          conflict_reason: null,
          publication: { ...publicationBody(), status: 'published', after_revision: 'f'.repeat(64) },
          hidden_undo_secret: TOKEN,
        };
        const review = detailBody(REVIEW_ID, {
          undone: true,
          undone_at: '2025-01-02T05:00:00.000Z',
          undos: [undo],
          undo,
          can_undo: false,
        });
        return Response.json({
          review,
          undo,
          revision: 'f'.repeat(64),
          publication_status: 'published',
          replayed: false,
          extra_result_secret: UI_KEY,
        });
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    },
  });

  // Same-origin JSON mutation guard and route-scoped configuration.
  const togglePath = '/api/ui/members/alpha/training';
  const toggleBody = JSON.stringify({ enabled: false, expected_revision: 3 });
  assert.equal(
    (await request(fixture.baseUrl, togglePath, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: toggleBody,
    })).status,
    403,
  );
  assert.equal(
    (await request(fixture.baseUrl, togglePath, {
      method: 'PUT',
      headers: mediaHeaders({ 'Sec-Fetch-Site': 'cross-site' }),
      body: toggleBody,
    })).status,
    403,
  );
  assert.equal(
    (await request(fixture.baseUrl, togglePath, {
      method: 'PUT',
      headers: mediaHeaders({ 'Content-Type': 'text/plain' }),
      body: toggleBody,
    })).status,
    403,
  );
  for (const badBody of [
    { enabled: 'false', expected_revision: 3 },
    { enabled: false },
    { enabled: false, expected_revision: 0 },
    { enabled: false, expected_revision: 3, extra: true },
    { enabled: false, expected_revision: 3, revision: 4 },
    { enabled: false, expected_revision: 3.5 },
  ]) {
    const response = await request(fixture.baseUrl, togglePath, {
      method: 'PUT',
      headers: mediaHeaders(),
      body: JSON.stringify(badBody),
    });
    assert.equal(response.status, 400, JSON.stringify(badBody));
  }
  assert.equal(calls.length, 0);

  const toggled = await request(fixture.baseUrl, togglePath, {
    method: 'PUT',
    headers: mediaHeaders(),
    body: toggleBody,
  });
  assert.equal(toggled.status, 200);
  assert.equal(toggled.json.enabled, false);
  assert.equal(toggled.json.revision, 4);
  assert.equal(toggled.json.changed, true);
  assert.equal(toggled.json.hidden_secret, undefined);
  assert.ok(!toggled.text.includes(UI_KEY));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://member-gateway.test/v1/alpha/training');
  assert.equal(calls[0].options.method, 'PUT');
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(
    calls[0].options.headers['X-Training-UI-Key'],
    createHmac('sha256', UI_KEY).update('alpha').digest('hex'),
  );
  assert.equal(calls[0].options.headers['If-Match'], '"3"');
  assert.deepEqual(calls[0].body, { enabled: false, expected_revision: 3 });

  // Each route gets its own derived credential.
  const betaToggle = await request(fixture.baseUrl, '/api/ui/members/beta/training', {
    method: 'PUT',
    headers: mediaHeaders(),
    body: JSON.stringify({ enabled: false, revision: 3 }),
  });
  assert.equal(betaToggle.status, 200);
  assert.equal(
    calls[1].options.headers['X-Training-UI-Key'],
    createHmac('sha256', UI_KEY).update('beta').digest('hex'),
  );
  assert.notEqual(
    calls[1].options.headers['X-Training-UI-Key'],
    calls[0].options.headers['X-Training-UI-Key'],
  );

  toggleMode = 'conflict';
  const conflict = await request(fixture.baseUrl, togglePath, {
    method: 'PUT',
    headers: mediaHeaders(),
    body: toggleBody,
  });
  assert.equal(conflict.status, 412);
  assert.equal(conflict.json.code, 'setting_revision_mismatch');
  assert.equal(conflict.json.current_revision, 4);
  assert.ok(!conflict.text.includes(TOKEN));
  assert.ok(!conflict.text.includes(UI_KEY));
  assert.ok(!conflict.text.includes('STALE'));

  toggleMode = 'held';
  const held = await request(fixture.baseUrl, togglePath, {
    method: 'PUT',
    headers: mediaHeaders(),
    body: toggleBody,
  });
  assert.equal(held.status, 409);
  assert.equal(held.json.code, 'member_held');
  assert.equal(held.json.retry_after, 5);
  assert.equal(held.json.state, 'held');
  assert.ok(!held.text.includes(TOKEN));

  // Undo: guards, explicit live revision, server-resolved live revision, conflicts.
  const undoPath = `/api/ui/members/alpha/training/history/${REVIEW_ID}/undo`;
  assert.equal(
    (await request(fixture.baseUrl, undoPath, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status,
    403,
  );
  assert.equal(
    (await request(fixture.baseUrl, `/api/ui/members/alpha/training/history/trv_bad/undo`, {
      method: 'POST',
      headers: mediaHeaders(),
      body: '{}',
    })).status,
    400,
  );
  assert.equal(
    (await request(fixture.baseUrl, undoPath, {
      method: 'POST',
      headers: mediaHeaders(),
      body: JSON.stringify({ unexpected: true }),
    })).status,
    400,
  );
  const callsBeforeUndo = calls.length;
  const undone = await request(fixture.baseUrl, undoPath, {
    method: 'POST',
    headers: mediaHeaders(),
    body: JSON.stringify({ expected_revision: 'e'.repeat(64), actor: 'user-operator' }),
  });
  assert.equal(undone.status, 200);
  assert.equal(undone.json.review.id, REVIEW_ID);
  assert.equal(undone.json.review.undone, true);
  assert.equal(undone.json.review.can_undo, false);
  assert.equal(undone.json.undo.hidden_undo_secret, undefined);
  assert.equal(undone.json.extra_result_secret, undefined);
  assert.equal(calls.length, callsBeforeUndo + 1);
  assert.equal(
    calls[calls.length - 1].url,
    `http://member-gateway.test/v1/alpha/training/history/${REVIEW_ID}/undo`,
  );
  assert.equal(calls[calls.length - 1].options.headers['If-Match'], `"${'e'.repeat(64)}"`);
  assert.equal(calls[calls.length - 1].options.headers['X-Training-UI-Key'], createHmac('sha256', UI_KEY).update('alpha').digest('hex'));
  assert.deepEqual(calls[calls.length - 1].body, { actor: 'user-operator' });

  // Without an explicit revision, the proxy reads the live role revision first so unrelated later edits survive.
  const resolved = await request(fixture.baseUrl, undoPath, {
    method: 'POST',
    headers: mediaHeaders(),
    body: '{}',
  });
  assert.equal(resolved.status, 200);
  const documentCall = calls[calls.length - 2];
  const undoCall = calls[calls.length - 1];
  assert.equal(documentCall.url, 'http://member-gateway.test/v1/alpha/files/agents-md');
  assert.equal(documentCall.options.method, 'GET');
  assert.equal(undoCall.options.headers['If-Match'], `"${'f'.repeat(64)}"`);
  assert.deepEqual(undoCall.body, { actor: 'dashboard-user' });

  undoMode = 'conflict';
  const undoConflict = await request(fixture.baseUrl, undoPath, {
    method: 'POST',
    headers: mediaHeaders(),
    body: JSON.stringify({ expected_revision: 'f'.repeat(64) }),
  });
  assert.equal(undoConflict.status, 409);
  assert.equal(undoConflict.json.code, 'undo_conflict');
  assert.ok(!undoConflict.text.includes(TOKEN));
  assert.ok(!undoConflict.text.includes('CONFLICT'));

  undoMode = 'stale';
  const undoStale = await request(fixture.baseUrl, undoPath, {
    method: 'POST',
    headers: mediaHeaders(),
    body: JSON.stringify({ expected_revision: 'f'.repeat(64) }),
  });
  assert.equal(undoStale.status, 412);
  assert.equal(undoStale.json.code, 'revision_mismatch');
  assert.equal(undoStale.json.current_revision, '1'.repeat(64));

  // Method restrictions and no manager review submission endpoint in the UI.
  const beforeMethodChecks = calls.length;
  assert.equal((await request(fixture.baseUrl, togglePath, { method: 'POST', headers: mediaHeaders(), body: '{}' })).status, 405);
  assert.equal((await request(fixture.baseUrl, undoPath)).status, 405);
  assert.equal((await request(fixture.baseUrl, `/api/ui/members/alpha/training/history/${REVIEW_ID}`, { method: 'POST', headers: mediaHeaders(), body: '{}' })).status, 405);
  assert.equal((await request(fixture.baseUrl, '/api/ui/members/alpha/tasks/tsk_0123456789abcdef01234567/review', { method: 'POST', headers: mediaHeaders(), body: '{}' })).status, 405);
  assert.equal(calls.length, beforeMethodChecks);
});

test('training mutations are unavailable without a UI key and timeouts map cleanly', async () => {
  const noKey = await createFixture({ trainingUiKey: '', fetchImpl: async () => Response.json(summaryBody()) });
  const response = await request(noKey.baseUrl, '/api/ui/members/alpha/training', {
    method: 'PUT',
    headers: mediaHeaders(),
    body: JSON.stringify({ enabled: false, expected_revision: 3 }),
  });
  assert.equal(response.status, 503);
  assert.match(response.json.error, /not configured|unavailable/i);

  const timeoutFixture = await createFixture({
    fetchImpl: (url, options) =>
      new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
  });
  const timedOut = await request(timeoutFixture.baseUrl, '/api/ui/members/alpha/training');
  assert.equal(timedOut.status, 504);
  assert.equal(timedOut.json.code, 'timeout');
  assert.ok(!timedOut.text.includes(TOKEN));
});


test('streaming upstream responses enforce the byte cap, cancel oversized bodies and never leak credentials', async () => {
  let pulls = 0;
  let cancelled = false;
  const hugeStream = () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(64 * 1024));
        },
        cancel() {
          cancelled = true;
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  const fixture = await createFixture({
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/v1/alpha/training') return hugeStream();
      return Response.json(summaryBody());
    },
  });
  const response = await request(fixture.baseUrl, '/api/ui/members/alpha/training');
  assert.equal(response.status, 502);
  assert.equal(response.json.code, 'invalid_member_response');
  assert.equal(cancelled, true);
  assert.ok(pulls < 40, `oversized body kept streaming (${pulls} pulls)`);
  assert.ok(!response.text.includes(TOKEN));
  assert.ok(!response.text.includes(UI_KEY));
});
