import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { loadConfig } from '../dist/config.js';
import { TaskStore } from '../dist/db.js';
import {
  documentRevision,
  normalizeRoleText,
  renderEffectiveAgentsMd,
  writeDocumentAtomic,
} from '../dist/documents.js';
import { LessonStore } from '../dist/lessons.js';
import { createMemberResourceLoader } from '../dist/pi-runner.js';
import { withDocumentLock, writeEffectiveDocument } from '../dist/document-service.js';
import { startServer } from '../dist/server.js';
import { TrainingError, TrainingService } from '../dist/training.js';

const DEFAULT_TOKEN = 'training-api-secret-token';
const silentLogger = { info() {}, warn() {}, error() {} };

function tempRoot(t, prefix = 'team-member-training-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return root;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function configFor(root, name, env = {}) {
  return loadConfig({
    DATA_DIR: path.join(root, name, 'data'),
    WORKSPACE: path.join(root, name, 'workspace'),
    API_TOKEN: DEFAULT_TOKEN,
    ...env,
  });
}

function openContext(t, config, deps) {
  const db = new TaskStore(config.dbPath);
  const lessons = new LessonStore(db.db, config);
  const training = new TrainingService({ db, config, lessons, deps });
  t.after(() => {
    try { db.close(); } catch { /* ignore */ }
  });
  return { config, db, lessons, training };
}

function makeContext(t, root, name, env = {}) {
  return openContext(t, configFor(root, name, env));
}

function roleFilePath(config) {
  return path.join(config.agentDir, 'AGENTS.md');
}

function readRole(config) {
  return fs.readFileSync(roleFilePath(config), 'utf8');
}

function liveRevision(config) {
  return documentRevision(readRole(config));
}

function writeRole(config, role, criticalRules = []) {
  const rendered = renderEffectiveAgentsMd(role, criticalRules, false);
  assert.equal(rendered.ok, true, rendered.error);
  writeDocumentAtomic(roleFilePath(config), rendered.content);
  return rendered;
}

function addDoneTask(ctx, options = {}) {
  const message = options.message ?? 'completed task';
  const { task } = ctx.db.createTask(message, null);
  const claimed = ctx.db.claimNextQueuedTask();
  assert.equal(claimed.id, task.id);
  const revision =
    options.instructionRevision ??
    documentRevision(fs.readFileSync(roleFilePath(ctx.config), 'utf8'));
  ctx.db.recordTaskInstructionRevision(task.id, revision);
  if (options.result !== undefined) {
    ctx.db.setTaskResult(task.id, options.result);
  }
  const done = ctx.db.markDone(task.id, options.finalText ?? 'final report');
  assert.equal(done.status, 'done');
  return done;
}

function taskInProgress(ctx, message) {
  const { task } = ctx.db.createTask(message, null);
  const claimed = ctx.db.claimNextQueuedTask();
  assert.equal(claimed.id, task.id);
  ctx.db.recordTaskInstructionRevision(
    task.id,
    documentRevision(fs.readFileSync(roleFilePath(ctx.config), 'utf8')),
  );
  return task;
}

async function expectTrainingError(promise, code, status) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof TrainingError, `expected TrainingError, got ${error}`);
    assert.equal(error.code, code);
    if (status !== undefined) assert.equal(error.status, status);
    return true;
  });
}

function noChangeBody(overrides = {}) {
  return {
    actor: 'manager',
    acceptance: 'accepted',
    observation: 'The report matches the requested work.',
    rationale: 'No reusable gap in the role instructions was identified.',
    evidence: 'verified task report',
    decision: 'no_change',
    ...overrides,
  };
}

function changeBody(expectedRevision, edits, overrides = {}) {
  return {
    actor: 'manager',
    acceptance: 'rejected',
    observation: 'The report omitted required executed and skipped test counts.',
    rationale: 'Future reports must state executed and skipped test counts.',
    evidence: 'task report shows zero executed browser tests',
    decision: 'changed',
    expected_revision: expectedRevision,
    edits,
    ...overrides,
  };
}

function createLegacyDatabase(dbPath, { tasks = [], meta = [] } = {}) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      message TEXT NOT NULL,
      status TEXT NOT NULL,
      result TEXT,
      final_text TEXT,
      error TEXT,
      idempotency_key TEXT UNIQUE,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT
    );
    CREATE INDEX idx_tasks_status_created_at ON tasks (status, created_at);
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE lesson_candidates (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id),
      title TEXT NOT NULL,
      lesson TEXT NOT NULL,
      proposed_severity TEXT NOT NULL CHECK(proposed_severity IN ('normal','important','critical')),
      severity TEXT NOT NULL CHECK(severity IN ('normal','important','critical')),
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
      created_at TEXT NOT NULL,
      reviewed_at TEXT,
      published_at TEXT,
      UNIQUE(task_id, lesson)
    );
    PRAGMA user_version = 2;
  `);
  for (const [key, value] of meta) {
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(key, value);
  }
  for (const task of tasks) {
    db.prepare(
      `INSERT INTO tasks (id, message, status, result, final_text, error, created_at, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      task.id,
      task.message,
      task.status,
      task.result ? JSON.stringify(task.result) : null,
      task.final_text ?? null,
      task.error ?? null,
      task.created_at,
      task.started_at ?? null,
      task.finished_at ?? null,
    );
  }
  db.close();
}

test('training migrations preserve fresh, legacy, reopened and independent member settings and history', async (t) => {
  const root = tempRoot(t);

  // Fresh member starts enabled at revision 1, while legacy (empty) schemas start off.
  const freshA = makeContext(t, root, 'fresh-a');
  assert.equal(freshA.db.db.prepare('PRAGMA user_version').get().user_version, 3);
  assert.deepEqual(
    { enabled: freshA.db.getTrainingSetting().enabled, revision: freshA.db.getTrainingSetting().revision },
    { enabled: true, revision: 1 },
  );
  const freshB = makeContext(t, root, 'fresh-b');
  assert.equal(freshB.db.getTrainingSetting().enabled, true);
  assert.equal(freshB.db.getTrainingSetting().revision, 1);

  const toggled = await freshA.training.setEnabled(false);
  assert.equal(toggled.enabled, false);
  assert.equal(toggled.revision, 2);
  assert.equal(toggled.changed, true);
  const sameAgain = await freshA.training.setEnabled(false);
  assert.equal(sameAgain.revision, 2);
  assert.equal(sameAgain.changed, false);
  assert.equal(freshB.db.getTrainingSetting().enabled, true, 'toggle is per-member');
  assert.equal(freshB.db.getTrainingSetting().revision, 1);
  await expectTrainingError(freshA.training.setEnabled(true, 1), 'setting_revision_mismatch', 412);
  assert.equal(freshA.db.getTrainingSetting().enabled, false);
  assert.equal(freshA.db.getTrainingSetting().revision, 2);

  freshA.db.close();
  const reopenedA = openContext(t, freshA.config);
  assert.equal(reopenedA.db.getTrainingSetting().enabled, false);
  assert.equal(reopenedA.db.getTrainingSetting().revision, 2);
  const toggledBack = await reopenedA.training.setEnabled(true);
  assert.equal(toggledBack.enabled, true);
  assert.equal(toggledBack.revision, 3);

  // Legacy schema with no rows still migrates to disabled.
  const legacyEmptyConfig = configFor(root, 'legacy-empty');
  createLegacyDatabase(legacyEmptyConfig.dbPath, { meta: [['preserved', 'yes']] });
  const legacyEmpty = openContext(t, legacyEmptyConfig);
  assert.equal(legacyEmpty.db.db.prepare('PRAGMA user_version').get().user_version, 3);
  assert.equal(legacyEmpty.db.getTrainingSetting().enabled, false);
  assert.equal(legacyEmpty.db.getTrainingSetting().revision, 1);
  assert.equal(legacyEmpty.db.getMeta('preserved'), 'yes');

  // Legacy completed tasks are preserved but never backfilled as pending reviews.
  const legacyDoneConfig = configFor(root, 'legacy-done');
  createLegacyDatabase(legacyDoneConfig.dbPath, {
    tasks: [
      {
        id: 'tsk_legacy_done',
        message: 'legacy task',
        status: 'done',
        result: { outcome: 'pass', summary: 'old work' },
        final_text: 'legacy report',
        created_at: '2024-01-01T00:00:00.000Z',
        started_at: '2024-01-01T00:00:01.000Z',
        finished_at: '2024-01-01T00:00:02.000Z',
      },
    ],
  });
  const legacyDone = openContext(t, legacyDoneConfig);
  const preservedTask = legacyDone.db.getTask('tsk_legacy_done');
  assert.equal(preservedTask.status, 'done');
  assert.equal(preservedTask.message, 'legacy task');
  assert.equal(preservedTask.training_eligible, false);
  assert.equal(legacyDone.db.getTrainingSetting().enabled, false);
  assert.deepEqual(legacyDone.training.listPendingReviews(), []);
  await expectTrainingError(
    legacyDone.training.submitReview('tsk_legacy_done', noChangeBody()),
    'training_disabled',
    409,
  );
  const enabledLegacy = await legacyDone.training.setEnabled(true);
  assert.equal(enabledLegacy.revision, 2);
  await expectTrainingError(
    legacyDone.training.submitReview('tsk_legacy_done', noChangeBody()),
    'task_not_eligible',
    409,
  );

  // History persists beyond ten reviews and paginates newest-first without duplicating content.
  const historyCtx = makeContext(t, root, 'history');
  writeRole(historyCtx.config, '# Role\nRun the checks.\nKeep reports concise.\n');
  const createdIds = [];
  for (let index = 0; index < 12; index += 1) {
    const task = addDoneTask(historyCtx, { message: `history task ${index}` });
    const review = await historyCtx.training.submitReview(
      task.id,
      noChangeBody({ observation: `Observation number ${index}.` }),
    );
    createdIds.push(review.id);
    await sleep(1);
  }
  const summary = historyCtx.training.getSummary();
  assert.equal(summary.review_count, 12);
  assert.equal(summary.no_change_count, 12);
  assert.equal(summary.changed_count, 0);
  assert.equal(summary.pending_count, 0);
  assert.equal(historyCtx.training.listPendingReviews().length, 0);

  const seen = [];
  let cursor = null;
  let pages = 0;
  do {
    const page = historyCtx.training.listHistory({ limit: 5, cursor });
    pages += 1;
    assert.ok(page.items.length <= 5);
    for (const item of page.items) {
      assert.ok(!('edits' in item), 'summaries must not include full edits');
      assert.ok(!('content' in item), 'summaries must not include document contents');
      assert.ok(!('publication' in item));
      seen.push(item.id);
    }
    cursor = page.next_cursor;
  } while (cursor !== null);
  assert.equal(pages, 3);
  assert.deepEqual(new Set(seen).size, 12);
  assert.deepEqual(seen, [...createdIds].reverse());
  const detail = historyCtx.training.getReview(createdIds[0]);
  assert.equal(detail.rationale.includes('No reusable gap'), true);
  assert.equal(detail.decision, 'no_change');
  assert.equal(detail.publication_status, 'not_applicable');
  assert.equal(detail.can_undo, false);
  await expectTrainingError(
    historyCtx.training.undoReview(createdIds[0], { actor: 'user' }, { expectedRevision: liveRevision(historyCtx.config) }),
    'not_a_change',
    409,
  );
});

test('task eligibility, instruction revision capture, terminal states, toggles, lifecycle and lessons stay intact', async (t) => {
  const root = tempRoot(t);
  const ctx = makeContext(t, root, 'lifecycle');
  writeRole(ctx.config, '# Role\nRun the checks.\nKeep reports concise.\n');

  // Idempotent submission keeps original eligibility across a toggle.
  const first = ctx.db.createTask('idempotent eligible work', 'idem-eligibility');
  assert.equal(first.task.training_eligible, true);
  assert.equal(first.task.training_setting_revision, 1);
  await ctx.training.setEnabled(false);
  const duplicate = ctx.db.createTask('changed duplicate message', 'idem-eligibility');
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.task.id, first.task.id);
  assert.equal(duplicate.task.training_eligible, true);
  assert.equal(duplicate.task.training_setting_revision, 1);
  await ctx.training.setEnabled(true);
  const afterReenable = ctx.db.createTask('after re-enable', 'idem-after');
  assert.equal(afterReenable.task.training_eligible, true);
  assert.equal(afterReenable.task.training_setting_revision, 3);
  ctx.db.markCancelledQueued(first.task.id);
  ctx.db.markCancelledQueued(afterReenable.task.id);

  // Every terminal state: done (with or without a report, fail outcome) is pending;
  // failed, cancelled and interrupted are excluded and statuses are preserved.
  const doneMissingReport = addDoneTask(ctx, { message: 'done without report', result: undefined });
  const doneFail = addDoneTask(ctx, {
    message: 'done with fail outcome',
    result: { outcome: 'fail', summary: 'blocked' },
  });
  const failedTask = taskInProgress(ctx, 'failed task');
  assert.equal(ctx.db.markFailed(failedTask.id, 'runner failure', 'partial').status, 'failed');
  const cancelledQueued = ctx.db.createTask('cancelled queued', null).task;
  assert.equal(ctx.db.markCancelledQueued(cancelledQueued.id).status, 'cancelled');
  const cancelledRunning = taskInProgress(ctx, 'cancelled running');
  assert.equal(ctx.db.markCancelledRunning(cancelledRunning.id).status, 'cancelled');
  const interrupted = taskInProgress(ctx, 'interrupted task');
  assert.equal(ctx.db.markInterrupted(interrupted.id, 'restart').status, 'interrupted');
  const pendingIds = ctx.training.listPendingReviews().map((entry) => entry.task_id).sort();
  assert.deepEqual(pendingIds, [doneMissingReport.id, doneFail.id].sort());
  const missingEntry = ctx.training.listPendingReviews().find((entry) => entry.task_id === doneMissingReport.id);
  assert.equal(missingEntry.instruction_revision, doneMissingReport.training_instruction_revision);
  assert.equal(ctx.db.getTask(doneFail.id).result.outcome, 'fail');

  // Lesson proposals still enqueue on completion and remain human-controlled even after training off.
  const lessonTask = addDoneTask(ctx, {
    message: 'task with lesson candidate',
    result: {
      outcome: 'pass',
      summary: 'done',
      lesson_candidates: [{ title: 'Check output', lesson: 'Verify generated artifacts before reporting.', severity: 'important' }],
    },
  });
  const candidates = await ctx.lessons.list();
  const candidate = candidates.find((entry) => entry.task_id === lessonTask.id);
  assert.ok(candidate);
  await ctx.training.setEnabled(false);
  const lessonDecision = await ctx.lessons.review(candidate.id, 'approved', 'important');
  assert.equal(lessonDecision.status, 'approved');
  assert.ok(lessonDecision.published_at);
  assert.ok(ctx.training.listPendingReviews().every((entry) => entry.task_id !== doneFail.id));

  // Re-enabled member starts fresh at a new revision; old completed tasks stay stale.
  const reenabled = await ctx.training.setEnabled(true);
  assert.equal(reenabled.revision, 5);
  assert.deepEqual(ctx.training.listPendingReviews(), []);
  await expectTrainingError(
    ctx.training.submitReview(doneFail.id, noChangeBody()),
    'training_setting_stale',
    409,
  );
  const freshTask = addDoneTask(ctx, { message: 'fresh after re-enable' });
  const reviewed = await ctx.training.submitReview(freshTask.id, noChangeBody());
  assert.equal(reviewed.setting_revision, 5);
  assert.equal(reviewed.instruction_revision, freshTask.training_instruction_revision);

  // Off while a task is running prevents a pending review or automatic edit.
  const offWhileRunningCtx = makeContext(t, root, 'off-running');
  writeRole(offWhileRunningCtx.config, '# Role\nRun the checks.\n');
  const running = taskInProgress(offWhileRunningCtx, 'off while running');
  await offWhileRunningCtx.training.setEnabled(false);
  const doneWhileOff = offWhileRunningCtx.db.markDone(running.id, 'finished');
  assert.equal(doneWhileOff.status, 'done');
  assert.deepEqual(offWhileRunningCtx.training.listPendingReviews(), []);
  await expectTrainingError(
    offWhileRunningCtx.training.submitReview(running.id, noChangeBody()),
    'training_disabled',
    409,
  );

  // Off after completion removes outstanding work; off/on before a stale review never revives it.
  const offAfterCtx = makeContext(t, root, 'off-after');
  writeRole(offAfterCtx.config, '# Role\nRun the checks.\n');
  const completed = addDoneTask(offAfterCtx, { message: 'done before off' });
  assert.equal(offAfterCtx.training.listPendingReviews().length, 1);
  await offAfterCtx.training.setEnabled(false);
  assert.equal(offAfterCtx.training.listPendingReviews().length, 0);
  await expectTrainingError(
    offAfterCtx.training.submitReview(completed.id, noChangeBody()),
    'training_disabled',
    409,
  );
  await offAfterCtx.training.setEnabled(true);
  assert.equal(offAfterCtx.training.listPendingReviews().length, 0);
  await expectTrainingError(
    offAfterCtx.training.submitReview(completed.id, noChangeBody()),
    'training_setting_stale',
    409,
  );
  const newEligible = addDoneTask(offAfterCtx, { message: 'new after on' });
  const newReview = await offAfterCtx.training.submitReview(newEligible.id, noChangeBody());
  assert.equal(newReview.setting_revision, 3);

  // Lifecycle holds/draining block training mutations without harming queued tasks.
  const lifecycleCtx = makeContext(t, root, 'lifecycle-guard');
  writeRole(lifecycleCtx.config, '# Role\nRun the checks.\n');
  const lifecycleTask = addDoneTask(lifecycleCtx, { message: 'lifecycle task' });
  const drain = lifecycleCtx.db.beginDrain('op-training');
  assert.equal(drain.state, 'draining');
  await expectTrainingError(
    lifecycleCtx.training.submitReview(lifecycleTask.id, noChangeBody()),
    'member_draining',
    409,
  );
  await expectTrainingError(
    lifecycleCtx.training.setEnabled(false),
    'member_draining',
    409,
  );
  assert.equal(lifecycleCtx.db.resumeLifecycle('op-training').state, 'ready');
  const afterResume = await lifecycleCtx.training.submitReview(lifecycleTask.id, noChangeBody());
  assert.equal(afterResume.decision, 'no_change');

  // Held and retired states also block mutations, and outstanding reviews never deadlock lifecycle.
  const heldTask = addDoneTask(lifecycleCtx, { message: 'held lifecycle task' });
  assert.equal(lifecycleCtx.training.listPendingReviews().length, 1);
  lifecycleCtx.db.beginDrain('op-held-training');
  assert.equal(lifecycleCtx.db.hold('op-held-training').state, 'held');
  await expectTrainingError(
    lifecycleCtx.training.submitReview(heldTask.id, noChangeBody()),
    'member_held',
    409,
  );
  await expectTrainingError(
    lifecycleCtx.training.setEnabled(false),
    'member_held',
    409,
  );
  assert.equal(lifecycleCtx.db.resumeLifecycle('op-held-training').state, 'ready');
  lifecycleCtx.db.beginDrain('op-retire-training');
  assert.equal(lifecycleCtx.db.hold('op-retire-training').state, 'held');
  assert.equal(lifecycleCtx.db.retire('op-retire-training').state, 'retired');
  await expectTrainingError(
    lifecycleCtx.training.submitReview(heldTask.id, noChangeBody()),
    'member_retired',
    409,
  );
  await expectTrainingError(
    lifecycleCtx.training.setEnabled(false),
    'member_retired',
    409,
  );

  // Real server worker path captures the effective instruction revision read by the runner,
  // and a fresh runner on the next task sees a training edit immediately.
  const serverConfig = configFor(root, 'runner', { PROVIDER: 'fake', MODEL: 'fake-model' });
  writeRole(serverConfig, '# Role\nOLD_RUNNER_SENTINEL\nRun the checks.\n');
  const observedRoles = [];
  const fakeRunner = {
    async initialize() {},
    async isModelReady() { return true; },
    async getSessionId() { return 'training-session'; },
    async resetSession() { return 'training-session'; },
    async dispose() {},
    async runTask(context) {
      observedRoles.push({ message: context.message, role: readRole(serverConfig) });
      return { finalText: `done:${context.message}` };
    },
  };
  const started = await startServer({
    config: serverConfig,
    runner: fakeRunner,
    logger: silentLogger,
    host: '127.0.0.1',
    port: 0,
  });
  t.after(async () => { await started.close(); });
  const base = started.url;
  const authHeaders = { Authorization: `Bearer ${DEFAULT_TOKEN}`, 'Content-Type': 'application/json' };
  const createdFirst = await fetch(`${base}/api/v1/tasks`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ message: 'first runner task' }),
  });
  assert.equal(createdFirst.status, 201);
  const firstTask = await createdFirst.json();
  let firstDone = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await fetch(`${base}/api/v1/tasks/${firstTask.id}`, { headers: authHeaders });
    const body = await response.json();
    if (body.status === 'done') { firstDone = body; break; }
    await sleep(15);
  }
  assert.ok(firstDone);
  assert.equal(
    firstDone.training_instruction_revision,
    documentRevision(readRole(serverConfig)),
  );
  assert.ok(observedRoles[0].role.includes('OLD_RUNNER_SENTINEL'));
  const reviewBody = changeBody(liveRevision(serverConfig), [
    {
      old_text: 'OLD_RUNNER_SENTINEL',
      new_text: 'NEW_RUNNER_SENTINEL',
    },
  ]);
  const changed = await started.training.submitReview(firstTask.id, reviewBody);
  assert.equal(changed.publication_status, 'published');
  assert.ok(readRole(serverConfig).includes('NEW_RUNNER_SENTINEL'));
  const loader = createMemberResourceLoader(serverConfig);
  await loader.reload();
  assert.ok(loader.getAgentsFiles().agentsFiles[0].content.includes('NEW_RUNNER_SENTINEL'));

  const createdSecond = await fetch(`${base}/api/v1/tasks`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ message: 'second runner task' }),
  });
  assert.equal(createdSecond.status, 201);
  const secondTask = await createdSecond.json();
  let secondDone = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await fetch(`${base}/api/v1/tasks/${secondTask.id}`, { headers: authHeaders });
    const body = await response.json();
    if (body.status === 'done') { secondDone = body; break; }
    await sleep(15);
  }
  assert.ok(secondDone);
  assert.ok(observedRoles[1].role.includes('NEW_RUNNER_SENTINEL'));
  assert.ok(!observedRoles[1].role.includes('OLD_RUNNER_SENTINEL'));
  assert.equal(
    secondDone.training_instruction_revision,
    documentRevision(readRole(serverConfig)),
  );
});

test('reviews validate, edit precisely, consolidate, replay and reject stale or cross-bot requests', async (t) => {
  const root = tempRoot(t);
  const ctx = makeContext(t, root, 'reviews');
  writeRole(ctx.config, '# Role\nRun the checks.\nAlways report test counts.\nKeep logs concise.\n');

  const noChangeTask = addDoneTask(ctx, { message: 'no change task' });
  const bytesBefore = fs.readFileSync(roleFilePath(ctx.config));
  const revisionBefore = documentRevision(bytesBefore.toString('utf8'));
  const noChange = await ctx.training.submitReview(
    noChangeTask.id,
    noChangeBody({ observation: 'Work is correct and complete.' }),
  );
  assert.equal(noChange.decision, 'no_change');
  assert.equal(noChange.publication_status, 'not_applicable');
  assert.deepEqual(noChange.edits, []);
  assert.equal(noChange.before_revision, null);
  assert.equal(noChange.after_revision, null);
  assert.deepEqual(fs.readFileSync(roleFilePath(ctx.config)), bytesBefore);
  assert.equal(liveRevision(ctx.config), revisionBefore);

  // Identical replay returns the saved decision without creating another review or touching bytes.
  const replay = await ctx.training.submitReview(
    noChangeTask.id,
    noChangeBody({ observation: 'Work is correct and complete.' }),
  );
  assert.equal(replay.id, noChange.id);
  assert.equal(ctx.training.getSummary().review_count, 1);
  assert.deepEqual(fs.readFileSync(roleFilePath(ctx.config)), bytesBefore);
  await expectTrainingError(
    ctx.training.submitReview(noChangeTask.id, noChangeBody({ observation: 'A different observation.' })),
    'review_conflict',
    409,
  );
  assert.equal(ctx.training.getSummary().review_count, 1);

  // Precise edit changes the live role, preserves canonical pointers and verifies revisions.
  const changeTask = addDoneTask(ctx, { message: 'change task' });
  const beforeEditRevision = liveRevision(ctx.config);
  const changeRequest = changeBody(beforeEditRevision, [
    {
      old_text: 'Run the checks.',
      new_text: 'Run the checks and report executed, failed and skipped counts.',
    },
  ]);
  const changed = await ctx.training.submitReview(changeTask.id, changeRequest);
  assert.equal(changed.decision, 'changed');
  assert.equal(changed.publication_status, 'published');
  assert.equal(changed.before_revision, beforeEditRevision);
  assert.equal(changed.after_revision, liveRevision(ctx.config));
  assert.notEqual(changed.after_revision, beforeEditRevision);
  assert.deepEqual(changed.edits, [{ op: 'replace', old_text: 'Run the checks.', new_text: 'Run the checks and report executed, failed and skipped counts.' }]);
  assert.equal(changed.publication.status, 'published');
  assert.equal(changed.can_undo, true);
  const changedContent = readRole(ctx.config);
  assert.ok(changedContent.includes('Run the checks and report executed, failed and skipped counts.'));
  assert.equal(changedContent.split('Please read how to work with tasks here: /var/how_to_work_with_tasks.md').length - 1, 1);
  assert.equal(changedContent.split('Project details are available in /var/project.md').length - 1, 1);
  assert.equal(changedContent.indexOf('Please read how to work with tasks here:') < changedContent.indexOf('Project details are available in /var/project.md'), true);
  assert.ok(ctx.training.getSummary().last_improvement_at);

  // Identical replay of a published change returns the saved review without editing twice.
  const changedBytes = fs.readFileSync(roleFilePath(ctx.config));
  const changedReplay = await ctx.training.submitReview(changeTask.id, changeRequest);
  assert.equal(changedReplay.id, changed.id);
  assert.equal(changedReplay.publication_status, 'published');
  assert.deepEqual(fs.readFileSync(roleFilePath(ctx.config)), changedBytes);
  await expectTrainingError(
    ctx.training.submitReview(
      changeTask.id,
      changeBody(beforeEditRevision, [
        { old_text: 'Run the checks.', new_text: 'Run the checks differently.' },
      ]),
    ),
    'review_conflict',
    409,
  );
  const historyPage = ctx.training.listHistory({ limit: 10 });
  assert.equal(historyPage.items[0].id, changed.id);
  assert.ok(!('edits' in historyPage.items[0]));
  assert.ok(!('content' in historyPage.items[0]));

  // Fresh runner resource loader reads the edited role immediately.
  const loader = createMemberResourceLoader(ctx.config);
  await loader.reload();
  assert.ok(loader.getAgentsFiles().agentsFiles[0].content.includes('report executed, failed and skipped counts'));

  // Stale document revision is rejected before any review row or file mutation.
  const staleTask = addDoneTask(ctx, { message: 'stale task' });
  const currentRevision = liveRevision(ctx.config);
  const fileBeforeStale = fs.readFileSync(roleFilePath(ctx.config));
  await expectTrainingError(
    ctx.training.submitReview(
      staleTask.id,
      changeBody(beforeEditRevision, [{ old_text: 'Keep logs concise.', new_text: 'Keep logs concise and redacted.' }]),
    ),
    'revision_mismatch',
    412,
  );
  assert.deepEqual(fs.readFileSync(roleFilePath(ctx.config)), fileBeforeStale);
  assert.equal(ctx.training.getReview(staleTask.id), null);

  // Wrong task states and missing tasks.
  const queued = ctx.db.createTask('queued task', null).task;
  await expectTrainingError(
    ctx.training.submitReview(queued.id, noChangeBody()),
    'task_not_eligible',
    409,
  );
  await expectTrainingError(
    ctx.training.submitReview('tsk_missing', noChangeBody()),
    'task_not_found',
    404,
  );
  ctx.db.markCancelledQueued(queued.id);

  // Assessments link follow-up evidence to an earlier correction.
  const followTask = addDoneTask(ctx, { message: 'follow-up task' });
  const follow = await ctx.training.submitReview(
    followTask.id,
    noChangeBody({
      observation: 'The next report now includes executed and skipped counts.',
      assessments: [
        {
          review_id: changed.id,
          status: 'followed',
          evidence: 'report lists 4 executed and 0 skipped browser tests',
        },
      ],
    }),
  );
  assert.equal(follow.assessments.length, 1);
  assert.equal(follow.assessments[0].target_review_id, changed.id);
  assert.equal(follow.assessments[0].status, 'followed');
  const changedDetail = ctx.training.getReview(changed.id);
  assert.equal(changedDetail.follow_up_assessments.length, 1);
  assert.equal(changedDetail.follow_up_assessments[0].review_id, follow.id);
  await expectTrainingError(
    ctx.training.submitReview(
      addDoneTask(ctx, { message: 'bad assessment task' }).id,
      noChangeBody({ assessments: [{ review_id: 'trv_unknown', status: 'missed' }] }),
    ),
    'invalid_assessment',
    400,
  );
  await expectTrainingError(
    ctx.training.submitReview(
      addDoneTask(ctx, { message: 'no-change assessment task' }).id,
      noChangeBody({ assessments: [{ review_id: noChange.id, status: 'missed' }] }),
    ),
    'invalid_assessment',
    400,
  );
  const otherBot = makeContext(t, root, 'other-bot');
  writeRole(otherBot.config, '# Other\nDo other work.\n');
  const otherTask = addDoneTask(otherBot, { message: 'other bot task' });
  const otherReview = await otherBot.training.submitReview(otherTask.id, noChangeBody());
  await expectTrainingError(
    ctx.training.submitReview(
      addDoneTask(ctx, { message: 'cross bot assessment task' }).id,
      noChangeBody({ assessments: [{ review_id: otherReview.id, status: 'unverifiable' }] }),
    ),
    'invalid_assessment',
    400,
  );

  // Adds, removals and consolidation all use unambiguous original context.
  const consolidateCtx = makeContext(t, root, 'consolidate');
  writeRole(consolidateCtx.config, '# Role\n- Remove me.\n- Alpha rule.\n- Beta rule.\n- Gamma rule.\n');
  const consolidateTask = addDoneTask(consolidateCtx, { message: 'consolidate task' });
  const consolidated = await consolidateCtx.training.submitReview(
    consolidateTask.id,
    changeBody(
      liveRevision(consolidateCtx.config),
      [
        { old_text: '- Remove me.\n', new_text: '' },
        { old_text: '- Alpha rule.\n- Beta rule.', new_text: '- Alpha and Beta are one consolidated rule.' },
        { op: 'insert_after', anchor: '- Gamma rule.', text: '\n- Delta rule added.' },
      ],
      { observation: 'Overlapping rules and stale removable line.', rationale: 'Consolidate overlapping guidance.' },
    ),
  );
  assert.equal(consolidated.publication_status, 'published');
  const consolidatedContent = readRole(consolidateCtx.config);
  assert.ok(!consolidatedContent.includes('Remove me'));
  assert.ok(consolidatedContent.includes('- Alpha and Beta are one consolidated rule.'));
  assert.ok(consolidatedContent.includes('- Gamma rule.\n- Delta rule added.'));
  assert.equal(consolidatedContent.split('\n\nPlease read how to work with tasks here:').length - 1, 1);
  const consolidatedUndo = await consolidateCtx.training.undoReview(
    consolidated.id,
    { actor: 'user-operator' },
    { expectedRevision: liveRevision(consolidateCtx.config) },
  );
  assert.equal(consolidatedUndo.review.undone, true);
  const restoredNormalized = normalizeRoleText(readRole(consolidateCtx.config), [], true);
  assert.equal(restoredNormalized.ok, true);
  assert.equal(
    restoredNormalized.role,
    '# Role\n- Remove me.\n- Alpha rule.\n- Beta rule.\n- Gamma rule.',
  );

  // Validation: ambiguity, empty roles, reserved markers, secrets, bounds and bad decisions.
  const validationCtx = makeContext(t, root, 'validation', { API_TOKEN: 'training-secret-value-42' });
  writeRole(validationCtx.config, '# Role\nRepeat this.\nRepeat this.\n');
  const duplicateTask = addDoneTask(validationCtx, { message: 'duplicate context task' });
  const duplicateRevision = liveRevision(validationCtx.config);
  const duplicateBytes = fs.readFileSync(roleFilePath(validationCtx.config));
  await expectTrainingError(
    validationCtx.training.submitReview(
      duplicateTask.id,
      changeBody(duplicateRevision, [{ old_text: 'Repeat this.', new_text: 'Changed.' }]),
    ),
    'edit_ambiguous',
    409,
  );
  assert.deepEqual(fs.readFileSync(roleFilePath(validationCtx.config)), duplicateBytes);
  assert.equal(validationCtx.training.getReview(duplicateTask.id), null);

  const validTask = addDoneTask(validationCtx, { message: 'validation task' });
  const rev = liveRevision(validationCtx.config);
  await expectTrainingError(
    validationCtx.training.submitReview(
      validTask.id,
      changeBody(rev, [{ old_text: '# Role\nRepeat this.\nRepeat this.', new_text: '' }]),
    ),
    'invalid_role',
    400,
  );
  await expectTrainingError(
    validationCtx.training.submitReview(
      validTask.id,
      changeBody(rev, [{ old_text: 'Repeat this.', new_text: '<!-- LESSONS:START --> bad' }]),
    ),
    'protected_content',
    400,
  );
  await expectTrainingError(
    validationCtx.training.submitReview(
      validTask.id,
      changeBody(rev, [{ old_text: 'Repeat this.', new_text: 'training-secret-value-42' }]),
    ),
    'secret_detected',
    400,
  );
  await expectTrainingError(
    validationCtx.training.submitReview(
      validTask.id,
      changeBody(rev, [{ old_text: 'Repeat this.', new_text: 'NUL\u0000byte' }]),
    ),
    'invalid_edit',
    400,
  );
  await expectTrainingError(
    validationCtx.training.submitReview(
      validTask.id,
      changeBody(rev, [{ old_text: 'Missing context.', new_text: 'Changed.' }]),
    ),
    'edit_context_missing',
    409,
  );
  await expectTrainingError(
    validationCtx.training.submitReview(
      validTask.id,
      changeBody(rev, [{ old_text: 'Repeat this.', new_text: 'Repeat this.' }]),
    ),
    'no_op_edit',
    400,
  );
  await expectTrainingError(
    validationCtx.training.submitReview(
      validTask.id,
      changeBody(rev, [{ old_text: 'Repeat this.', new_text: 'Changed.' }], { evidence: undefined }),
    ),
    'evidence_required',
    400,
  );
  await expectTrainingError(
    validationCtx.training.submitReview(
      validTask.id,
      { ...changeBody(rev, [{ old_text: 'Repeat this.', new_text: 'Changed.' }]), observation: 'x'.repeat(2001) },
    ),
    'input_too_large',
    400,
  );
  await expectTrainingError(
    validationCtx.training.submitReview(
      validTask.id,
      changeBody(rev, [{ old_text: 'Repeat this.', new_text: 'Changed.' }], { rationale: 'Contains training-secret-value-42' }),
    ),
    'secret_detected',
    400,
  );
  await expectTrainingError(
    validationCtx.training.submitReview(
      validTask.id,
      changeBody(rev, [{ old_text: 'Repeat this.', new_text: 'Changed.' }], { acceptance: 'maybe' }),
    ),
    'invalid_request',
    400,
  );
  await expectTrainingError(
    validationCtx.training.submitReview(
      validTask.id,
      { ...changeBody(rev, [{ old_text: 'Repeat this.', new_text: 'Changed.' }]), decision: 'no_change', edits: [{ old_text: 'a', new_text: 'b' }] },
    ),
    'invalid_request',
    400,
  );
  await expectTrainingError(
    validationCtx.training.submitReview(
      validTask.id,
      { ...changeBody(rev, [{ old_text: 'Repeat this.', new_text: 'Changed.' }]), expected_revision: `W/"${rev}"` },
    ),
    'weak_revision',
    400,
  );
  await expectTrainingError(
    validationCtx.training.submitReview(
      validTask.id,
      { ...changeBody(rev, [{ old_text: 'Repeat this.', new_text: 'Changed.' }]), expected_revision: undefined },
    ),
    'revision_required',
    400,
  );
  assert.equal(validationCtx.training.getReview(validTask.id), null);
});

test('concurrent critical lesson approval and undo preserve unrelated edits, lessons and decide conflicts', async (t) => {
  const root = tempRoot(t);
  const ctx = makeContext(t, root, 'undo');
  writeRole(ctx.config, '# Role\nLine A original.\nLine B original.\n');

  const firstTask = addDoneTask(ctx, { message: 'first edit task' });
  const firstReview = await ctx.training.submitReview(
    firstTask.id,
    changeBody(liveRevision(ctx.config), [
      { old_text: 'Line A original.', new_text: 'Line A refined.' },
    ]),
  );
  assert.equal(firstReview.publication_status, 'published');

  // Approve a critical lesson and run a training edit concurrently against the same document.
  const criticalTask = addDoneTask(ctx, { message: 'critical lesson task' });
  const now = new Date().toISOString();
  ctx.db.db.prepare(
    `INSERT INTO lesson_candidates
       (id, task_id, title, lesson, proposed_severity, severity, status, created_at)
     VALUES (?, ?, ?, ?, 'critical', 'critical', 'pending', ?)`,
  ).run('lsn_concurrentcrit', criticalTask.id, 'Critical rule', 'Always preserve critical rule.', now);
  const secondTask = addDoneTask(ctx, { message: 'concurrent edit task' });
  const concurrentEdit = () =>
    changeBody(liveRevision(ctx.config), [
      { old_text: 'Line B original.', new_text: 'Line B refined.' },
    ]);
  const [reviewOutcome, lessonOutcome] = await Promise.allSettled([
    ctx.training.submitReview(secondTask.id, concurrentEdit()),
    ctx.lessons.review('lsn_concurrentcrit', 'approved', 'critical'),
  ]);
  assert.equal(lessonOutcome.status, 'fulfilled');
  const lessonDecision = lessonOutcome.value;
  let secondReview;
  if (reviewOutcome.status === 'fulfilled') {
    secondReview = reviewOutcome.value;
  } else {
    assert.ok(reviewOutcome.reason instanceof TrainingError);
    assert.equal(reviewOutcome.reason.code, 'revision_mismatch');
    secondReview = await ctx.training.submitReview(secondTask.id, concurrentEdit());
  }
  assert.equal(lessonDecision.status, 'approved');
  assert.ok(lessonDecision.published_at);
  assert.equal(secondReview.publication_status, 'published');
  const afterConcurrent = readRole(ctx.config);
  assert.ok(afterConcurrent.includes('Line A refined.'));
  assert.ok(afterConcurrent.includes('Line B refined.'));
  assert.ok(afterConcurrent.includes('Always preserve critical rule.'));
  assert.equal(afterConcurrent.split('<!-- LESSONS:START -->').length - 1, 1);
  assert.equal(afterConcurrent.split('<!-- LESSONS:END -->').length - 1, 1);

  // Unrelated manual live edit after the training change.
  const normalizedLive = normalizeRoleText(readRole(ctx.config), [], true);
  assert.equal(normalizedLive.ok, true);
  const unrelatedRole = `${normalizedLive.role}\nUnrelated live line.`;
  writeRole(ctx.config, unrelatedRole, ctx.lessons.criticalRules());

  // Undo only the selected first change, preserving the later edit, live edit, lesson and pointers.
  const beforeUndoRevision = liveRevision(ctx.config);
  const undoResult = await ctx.training.undoReview(
    firstReview.id,
    { actor: 'user-operator' },
    { expectedRevision: beforeUndoRevision },
  );
  assert.equal(undoResult.publication_status, 'published');
  assert.equal(undoResult.revision, liveRevision(ctx.config));
  assert.equal(undoResult.review.undone, true);
  assert.equal(undoResult.review.decision, 'changed');
  assert.equal(undoResult.review.undo.actor, 'user-operator');
  assert.equal(undoResult.undo.status, 'published');
  assert.equal(undoResult.review.can_undo, false);
  const afterUndo = readRole(ctx.config);
  assert.ok(afterUndo.includes('Line A original.'));
  assert.ok(!afterUndo.includes('Line A refined.'));
  assert.ok(afterUndo.includes('Line B refined.'));
  assert.ok(afterUndo.includes('Unrelated live line.'));
  assert.ok(afterUndo.includes('Always preserve critical rule.'));
  assert.equal(afterUndo.split('\n\nPlease read how to work with tasks here:').length - 1, 1);
  assert.equal(afterUndo.split('Project details are available in /var/project.md').length - 1, 1);
  assert.equal(ctx.training.getSummary().reverted_count, 1);
  assert.equal(ctx.training.getSummary().changed_count, 2);

  // Duplicate undo is rejected without mutating bytes.
  const bytesAfterUndo = fs.readFileSync(roleFilePath(ctx.config));
  await expectTrainingError(
    ctx.training.undoReview(
      firstReview.id,
      { actor: 'user-operator' },
      { expectedRevision: liveRevision(ctx.config) },
    ),
    'already_undone',
    409,
  );
  assert.deepEqual(fs.readFileSync(roleFilePath(ctx.config)), bytesAfterUndo);

  // Overlapping later change makes an earlier undo conflict with no mutation.
  const thirdTask = addDoneTask(ctx, { message: 'third edit task' });
  const thirdReview = await ctx.training.submitReview(
    thirdTask.id,
    changeBody(liveRevision(ctx.config), [
      { old_text: 'Line B refined.', new_text: 'Line B further refined.' },
    ]),
  );
  assert.equal(thirdReview.publication_status, 'published');
  // Second review changed Line B original -> Line B refined; now that text was overlapped.
  const bytesBeforeConflict = fs.readFileSync(roleFilePath(ctx.config));
  await expectTrainingError(
    ctx.training.undoReview(
      secondReview.id,
      { actor: 'user-operator' },
      { expectedRevision: liveRevision(ctx.config) },
    ),
    'undo_conflict',
    409,
  );
  assert.deepEqual(fs.readFileSync(roleFilePath(ctx.config)), bytesBeforeConflict);
  assert.equal(ctx.training.getReview(secondReview.id).undone, false);

  // Undoing the later change succeeds and preserves everything else.
  await ctx.training.undoReview(
    thirdReview.id,
    { actor: 'user-operator' },
    { expectedRevision: liveRevision(ctx.config) },
  );
  const afterThirdUndo = readRole(ctx.config);
  assert.ok(afterThirdUndo.includes('Line B refined.'));
  assert.ok(!afterThirdUndo.includes('Line B further refined.'));
  assert.ok(afterThirdUndo.includes('Line A original.'));
  assert.ok(afterThirdUndo.includes('Unrelated live line.'));
  assert.ok(afterThirdUndo.includes('Always preserve critical rule.'));

  // Stale revision on undo is rejected.
  await expectTrainingError(
    ctx.training.undoReview(
      secondReview.id,
      { actor: 'user-operator' },
      { expectedRevision: beforeUndoRevision },
    ),
    'revision_mismatch',
    412,
  );

  // History, undo state and document bytes survive restart.
  const persistedBytes = fs.readFileSync(roleFilePath(ctx.config));
  const persistedRevisions = ctx.training.getSummary();
  ctx.db.close();
  const reopened = openContext(t, ctx.config);
  assert.equal(reopened.training.getReview(firstReview.id).undone, true);
  assert.equal(reopened.training.getReview(firstReview.id).undo.actor, 'user-operator');
  assert.equal(reopened.training.getReview(thirdReview.id).undone, true);
  assert.equal(reopened.training.getSummary().reverted_count, persistedRevisions.reverted_count);
  assert.equal(reopened.training.getReview(secondReview.id).rationale, secondReview.rationale);
  assert.deepEqual(fs.readFileSync(roleFilePath(ctx.config)), persistedBytes);
});

test('publication journal recovery distinguishes published, unapplied and conflicting edits and undo', async (t) => {
  const root = tempRoot(t);
  const baseWrite = writeDocumentAtomic;

  function injectedService(ctx, getMode) {
    let calls = 0;
    const writeDocumentAtomicSpy = (filePath, content) => {
      calls += 1;
      const mode = getMode();
      if (mode === 'before') throw new Error('injected write failure before rename');
      baseWrite(filePath, content);
      if (mode === 'after') throw new Error('injected crash response after rename');
    };
    const training = new TrainingService({
      db: ctx.db,
      config: ctx.config,
      lessons: ctx.lessons,
      deps: { writeDocumentAtomic: writeDocumentAtomicSpy },
    });
    return { training, calls: () => calls };
  }

  // Crash before rename: pending edit is applied only by startup recovery.
  {
    const ctx = makeContext(t, root, 'recover-before');
    writeRole(ctx.config, '# Role\nBefore line.\n');
    let mode = 'before';
    const injected = injectedService(ctx, () => mode);
    const task = addDoneTask(ctx, { message: 'recover before' });
    const request = changeBody(liveRevision(ctx.config), [
      { old_text: 'Before line.', new_text: 'Recovered line.' },
    ]);
    await expectTrainingError(injected.training.submitReview(task.id, request), 'publication_failed', 500);
    assert.ok(!readRole(ctx.config).includes('Recovered line.'));
    assert.equal(injected.training.getReview(task.id), null);
    const pendingDetail = injected.training.listHistory().items[0];
    assert.equal(pendingDetail.publication_status, 'pending');
    assert.equal(injected.training.getReview(pendingDetail.id).publication.status, 'pending');
    assert.equal(injected.training.listUnresolvedPublications().length, 1);
    // Identical replay returns the saved pending decision without creating another edit.
    const replay = await injected.training.submitReview(task.id, request);
    assert.equal(replay.id, pendingDetail.id);
    assert.equal(replay.publication_status, 'pending');
    assert.equal(injected.calls(), 1);

    ctx.db.close();
    const reopened = openContext(t, ctx.config);
    const recovered = await reopened.training.recoverPublications();
    assert.equal(recovered.published, 1);
    assert.equal(recovered.conflicts, 0);
    const detail = reopened.training.getReview(pendingDetail.id);
    assert.equal(detail.publication_status, 'published');
    assert.equal(detail.after_revision, liveRevision(ctx.config));
    assert.ok(readRole(ctx.config).includes('Recovered line.'));
    assert.equal(reopened.training.listUnresolvedPublications().length, 0);
    const secondRecovery = await reopened.training.recoverPublications();
    assert.deepEqual(secondRecovery, { published: 0, unapplied: 0, conflicts: 0, still_pending: 0 });
  }

  // Crash after rename: recovery recognizes the already-published edit without rewriting.
  {
    const ctx = makeContext(t, root, 'recover-after');
    writeRole(ctx.config, '# Role\nAfter line.\n');
    let mode = 'after';
    const injected = injectedService(ctx, () => mode);
    const task = addDoneTask(ctx, { message: 'recover after' });
    const request = changeBody(liveRevision(ctx.config), [
      { old_text: 'After line.', new_text: 'Published before crash line.' },
    ]);
    await expectTrainingError(injected.training.submitReview(task.id, request), 'publication_failed', 500);
    const bytesAfterCrash = fs.readFileSync(roleFilePath(ctx.config));
    assert.ok(bytesAfterCrash.toString('utf8').includes('Published before crash line.'));
    const detailPending = injected.training.listHistory().items[0];
    assert.equal(detailPending.publication_status, 'pending');
    ctx.db.close();
    const reopened = openContext(t, ctx.config);
    const recovered = await reopened.training.recoverPublications();
    assert.equal(recovered.published, 1);
    const detail = reopened.training.getReview(detailPending.id);
    assert.equal(detail.publication_status, 'published');
    assert.deepEqual(fs.readFileSync(roleFilePath(ctx.config)), bytesAfterCrash);
  }

  // Disabled training before recovery leaves the change unapplied and is never revived by off/on.
  {
    const ctx = makeContext(t, root, 'recover-disabled');
    writeRole(ctx.config, '# Role\nDisabled line.\n');
    let mode = 'before';
    const injected = injectedService(ctx, () => mode);
    const task = addDoneTask(ctx, { message: 'recover disabled' });
    const request = changeBody(liveRevision(ctx.config), [
      { old_text: 'Disabled line.', new_text: 'Should not apply line.' },
    ]);
    await expectTrainingError(injected.training.submitReview(task.id, request), 'publication_failed', 500);
    const bytesBefore = fs.readFileSync(roleFilePath(ctx.config));
    const off = await injected.training.setEnabled(false);
    assert.equal(off.revision, 2);
    ctx.db.close();
    const reopened = openContext(t, ctx.config);
    const recovered = await reopened.training.recoverPublications();
    assert.equal(recovered.unapplied, 1);
    const pendingDetail = reopened.training.listHistory().items[0];
    const detail = reopened.training.getReview(pendingDetail.id);
    assert.equal(detail.publication_status, 'unapplied');
    assert.equal(detail.publication.status, 'unapplied');
    assert.deepEqual(fs.readFileSync(roleFilePath(ctx.config)), bytesBefore);
    assert.equal(reopened.training.listUnresolvedPublications().length, 1);
    const replay = await reopened.training.submitReview(task.id, request);
    assert.equal(replay.publication_status, 'unapplied');
    assert.deepEqual(fs.readFileSync(roleFilePath(ctx.config)), bytesBefore);
    await reopened.training.setEnabled(true);
    const afterOn = await reopened.training.recoverPublications();
    assert.equal(afterOn.published, 0);
    assert.deepEqual(fs.readFileSync(roleFilePath(ctx.config)), bytesBefore);
    assert.equal(reopened.training.getReview(pendingDetail.id).publication_status, 'unapplied');
  }

  // Re-enabling before recovery still cannot revive a pending edit from an earlier interval.
  {
    const ctx = makeContext(t, root, 'recover-old-interval');
    writeRole(ctx.config, '# Role\nOld interval line.\n');
    let mode = 'before';
    const injected = injectedService(ctx, () => mode);
    const task = addDoneTask(ctx, { message: 'old interval task' });
    const request = changeBody(liveRevision(ctx.config), [
      { old_text: 'Old interval line.', new_text: 'Revived line.' },
    ]);
    await expectTrainingError(injected.training.submitReview(task.id, request), 'publication_failed', 500);
    const bytesBefore = fs.readFileSync(roleFilePath(ctx.config));
    await injected.training.setEnabled(false);
    await injected.training.setEnabled(true);
    ctx.db.close();
    const reopened = openContext(t, ctx.config);
    const recovered = await reopened.training.recoverPublications();
    assert.equal(recovered.unapplied, 1);
    const detail = reopened.training.listHistory().items[0];
    assert.equal(detail.publication_status, 'unapplied');
    assert.deepEqual(fs.readFileSync(roleFilePath(ctx.config)), bytesBefore);
  }

  // Unexpected live revision before recovery is a conflict and never overwritten.
  {
    const ctx = makeContext(t, root, 'recover-conflict');
    writeRole(ctx.config, '# Role\nConflict line.\n');
    let mode = 'before';
    const injected = injectedService(ctx, () => mode);
    const task = addDoneTask(ctx, { message: 'recover conflict' });
    const request = changeBody(liveRevision(ctx.config), [
      { old_text: 'Conflict line.', new_text: 'Automatic line.' },
    ]);
    await expectTrainingError(injected.training.submitReview(task.id, request), 'publication_failed', 500);
    writeRole(ctx.config, '# Role\nManual unrelated role line.\n');
    const manualBytes = fs.readFileSync(roleFilePath(ctx.config));
    ctx.db.close();
    const reopened = openContext(t, ctx.config);
    const recovered = await reopened.training.recoverPublications();
    assert.equal(recovered.conflicts, 1);
    const pendingDetail = reopened.training.listHistory().items[0];
    const detail = reopened.training.getReview(pendingDetail.id);
    assert.equal(detail.publication_status, 'conflict');
    assert.equal(detail.publication.status, 'conflict');
    assert.equal(detail.publication.observed_revision, documentRevision(manualBytes.toString('utf8')));
    assert.ok(detail.publication.conflict_reason);
    assert.deepEqual(fs.readFileSync(roleFilePath(ctx.config)), manualBytes);
    assert.equal(reopened.training.listUnresolvedPublications().length, 1);
    const replay = await reopened.training.submitReview(task.id, request);
    assert.equal(replay.publication_status, 'conflict');
    assert.deepEqual(fs.readFileSync(roleFilePath(ctx.config)), manualBytes);
  }

  // Lifecycle held defers recovery until ready; resume then publishes.
  {
    const ctx = makeContext(t, root, 'recover-held');
    writeRole(ctx.config, '# Role\nHeld line.\n');
    let mode = 'before';
    const injected = injectedService(ctx, () => mode);
    const task = addDoneTask(ctx, { message: 'recover held' });
    const request = changeBody(liveRevision(ctx.config), [
      { old_text: 'Held line.', new_text: 'Resumed line.' },
    ]);
    await expectTrainingError(injected.training.submitReview(task.id, request), 'publication_failed', 500);
    ctx.db.close();
    const db2 = new TaskStore(ctx.config.dbPath);
    t.after(() => { try { db2.close(); } catch { /* ignore */ } });
    db2.initializeStartupHeld('op-recovery-held');
    const lessons2 = new LessonStore(db2.db, ctx.config);
    const training2 = new TrainingService({ db: db2, config: ctx.config, lessons: lessons2 });
    const deferred = await training2.recoverPublications();
    assert.equal(deferred.still_pending, 1);
    assert.ok(!readRole(ctx.config).includes('Resumed line.'));
    const pendingDetail = training2.listHistory().items[0];
    assert.equal(training2.getReview(pendingDetail.id).publication_status, 'pending');
    assert.match(training2.getReview(pendingDetail.id).publication.last_error, /held/);
    assert.equal(db2.resumeLifecycle('op-recovery-held').state, 'ready');
    const recovered = await training2.recoverPublications();
    assert.equal(recovered.published, 1);
    assert.ok(readRole(ctx.config).includes('Resumed line.'));
    assert.equal(training2.getReview(pendingDetail.id).publication_status, 'published');
  }

  // Undo publication interruption recovers as well.
  {
    const ctx = makeContext(t, root, 'recover-undo');
    writeRole(ctx.config, '# Role\nUndo original.\n');
    const task = addDoneTask(ctx, { message: 'undo recovery task' });
    const review = await ctx.training.submitReview(
      task.id,
      changeBody(liveRevision(ctx.config), [
        { old_text: 'Undo original.', new_text: 'Undo changed.' },
      ]),
    );
    let mode = 'before';
    const injected = injectedService(ctx, () => mode);
    await expectTrainingError(
      injected.training.undoReview(
        review.id,
        { actor: 'user-operator' },
        { expectedRevision: liveRevision(ctx.config) },
      ),
      'publication_failed',
      500,
    );
    assert.ok(readRole(ctx.config).includes('Undo changed.'));
    assert.equal(injected.training.getReview(review.id).undone, false);
    assert.equal(injected.training.getReview(review.id).undo.status, 'pending');
    ctx.db.close();
    const reopened = openContext(t, ctx.config);
    const recovered = await reopened.training.recoverPublications();
    assert.equal(recovered.published, 1);
    const detail = reopened.training.getReview(review.id);
    assert.equal(detail.undone, true);
    assert.equal(detail.undo.status, 'published');
    assert.ok(readRole(ctx.config).includes('Undo original.'));
    assert.ok(!readRole(ctx.config).includes('Undo changed.'));
    await expectTrainingError(
      reopened.training.undoReview(
        review.id,
        { actor: 'user-operator' },
        { expectedRevision: liveRevision(ctx.config) },
      ),
      'already_undone',
      409,
    );
  }
});


test('overlapping edit matches are ambiguous and undo keeps line context across moved text', async (t) => {
  const root = tempRoot(t);
  const overlapCtx = makeContext(t, root, 'overlap');
  writeRole(overlapCtx.config, '# Role\naaa\n');
  const overlapTask = addDoneTask(overlapCtx, { message: 'overlap task' });
  const overlapBytes = fs.readFileSync(roleFilePath(overlapCtx.config));
  await expectTrainingError(
    overlapCtx.training.submitReview(
      overlapTask.id,
      changeBody(liveRevision(overlapCtx.config), [
        { old_text: 'aa', new_text: 'b' },
      ]),
    ),
    'edit_ambiguous',
    409,
  );
  assert.deepEqual(fs.readFileSync(roleFilePath(overlapCtx.config)), overlapBytes);
  assert.equal(overlapCtx.training.getReview(overlapTask.id), null);

  // A short replacement moved to another line must not be mistaken for its original line on undo.
  const movedCtx = makeContext(t, root, 'moved');
  writeRole(movedCtx.config, '# Role\ntimeout 30\nkeep line\n');
  const movedTask = addDoneTask(movedCtx, { message: 'moved replacement task' });
  const movedReview = await movedCtx.training.submitReview(
    movedTask.id,
    changeBody(liveRevision(movedCtx.config), [
      { old_text: '30', new_text: '60' },
    ]),
  );
  assert.equal(movedReview.publication_status, 'published');
  writeRole(movedCtx.config, '# Role\ntimeout 90\nretries 60\n');
  const movedBytes = fs.readFileSync(roleFilePath(movedCtx.config));
  await expectTrainingError(
    movedCtx.training.undoReview(
      movedReview.id,
      { actor: 'user-operator' },
      { expectedRevision: liveRevision(movedCtx.config) },
    ),
    'undo_conflict',
    409,
  );
  assert.deepEqual(fs.readFileSync(roleFilePath(movedCtx.config)), movedBytes);
  assert.ok(readRole(movedCtx.config).includes('timeout 90'));
  assert.ok(readRole(movedCtx.config).includes('retries 60'));
  assert.equal(movedCtx.training.getReview(movedReview.id).undone, false);

  // Line context still permits unrelated edits to other lines.
  const unrelatedCtx = makeContext(t, root, 'unrelated-line-context');
  writeRole(unrelatedCtx.config, '# Role\ntimeout 30\nkeep line\n');
  const unrelatedTask = addDoneTask(unrelatedCtx, { message: 'unrelated line task' });
  const unrelatedReview = await unrelatedCtx.training.submitReview(
    unrelatedTask.id,
    changeBody(liveRevision(unrelatedCtx.config), [
      { old_text: '30', new_text: '60' },
    ]),
  );
  writeRole(unrelatedCtx.config, '# Role\ntimeout 60\nkeep updated line\n');
  await unrelatedCtx.training.undoReview(
    unrelatedReview.id,
    { actor: 'user-operator' },
    { expectedRevision: liveRevision(unrelatedCtx.config) },
  );
  const unrelatedNormalized = normalizeRoleText(readRole(unrelatedCtx.config), [], true);
  assert.equal(unrelatedNormalized.ok, true);
  assert.equal(unrelatedNormalized.role, '# Role\ntimeout 30\nkeep updated line');

  // Modifying the original line itself is an overlap even when the old replacement text survives.
  const sameLineCtx = makeContext(t, root, 'same-line-context');
  writeRole(sameLineCtx.config, '# Role\ntimeout 30\nkeep line\n');
  const sameLineTask = addDoneTask(sameLineCtx, { message: 'same line task' });
  const sameLineReview = await sameLineCtx.training.submitReview(
    sameLineTask.id,
    changeBody(liveRevision(sameLineCtx.config), [
      { old_text: '30', new_text: '60' },
    ]),
  );
  writeRole(sameLineCtx.config, '# Role\nPrefix timeout 60\nkeep line\n');
  const sameLineBytes = fs.readFileSync(roleFilePath(sameLineCtx.config));
  await expectTrainingError(
    sameLineCtx.training.undoReview(
      sameLineReview.id,
      { actor: 'user-operator' },
      { expectedRevision: liveRevision(sameLineCtx.config) },
    ),
    'undo_conflict',
    409,
  );
  assert.deepEqual(fs.readFileSync(roleFilePath(sameLineCtx.config)), sameLineBytes);
});

test('edits normalizing CRLF or final newlines round-trip through the canonical role', async (t) => {
  const root = tempRoot(t);
  const ctx = makeContext(t, root, 'canonical-roundtrip');
  const originalRole = '# Role\nFirst line\nLast line';
  writeRole(ctx.config, `${originalRole}\n`);

  const insertTask = addDoneTask(ctx, { message: 'insert after last line' });
  const insertReview = await ctx.training.submitReview(
    insertTask.id,
    changeBody(liveRevision(ctx.config), [
      { op: 'insert_after', anchor: 'Last line', text: '\r\nInserted line\r\n' },
    ]),
  );
  assert.equal(insertReview.publication_status, 'published');
  assert.deepEqual(
    insertReview.edits,
    [{ op: 'replace', old_text: 'Last line', new_text: 'Last line\nInserted line' }],
  );
  assert.ok(!readRole(ctx.config).includes('\r'));
  let normalized = normalizeRoleText(readRole(ctx.config), [], true);
  assert.equal(normalized.role, `${originalRole}\nInserted line`);
  await ctx.training.undoReview(
    insertReview.id,
    { actor: 'user-operator' },
    { expectedRevision: liveRevision(ctx.config) },
  );
  normalized = normalizeRoleText(readRole(ctx.config), [], true);
  assert.equal(normalized.role, originalRole);

  const deleteTask = addDoneTask(ctx, { message: 'delete last line' });
  const deleteReview = await ctx.training.submitReview(
    deleteTask.id,
    changeBody(liveRevision(ctx.config), [
      { old_text: 'Last line\r\n', new_text: '' },
    ]),
  );
  assert.equal(deleteReview.publication_status, 'published');
  assert.deepEqual(
    deleteReview.edits,
    [{ op: 'replace', old_text: '\nLast line', new_text: '' }],
  );
  normalized = normalizeRoleText(readRole(ctx.config), [], true);
  assert.equal(normalized.role, '# Role\nFirst line');
  await ctx.training.undoReview(
    deleteReview.id,
    { actor: 'user-operator' },
    { expectedRevision: liveRevision(ctx.config) },
  );
  normalized = normalizeRoleText(readRole(ctx.config), [], true);
  assert.equal(normalized.role, originalRole);

  const replaceTask = addDoneTask(ctx, { message: 'replace last line with CRLF' });
  const replaceReview = await ctx.training.submitReview(
    replaceTask.id,
    changeBody(liveRevision(ctx.config), [
      { old_text: 'Last line', new_text: 'Final line\r\n' },
    ]),
  );
  assert.equal(replaceReview.publication_status, 'published');
  normalized = normalizeRoleText(readRole(ctx.config), [], true);
  assert.equal(normalized.role, '# Role\nFirst line\nFinal line');
  await ctx.training.undoReview(
    replaceReview.id,
    { actor: 'user-operator' },
    { expectedRevision: liveRevision(ctx.config) },
  );
  normalized = normalizeRoleText(readRole(ctx.config), [], true);
  assert.equal(normalized.role, originalRole);
  const finalContent = readRole(ctx.config);
  assert.equal(finalContent.split('Please read how to work with tasks here: /var/how_to_work_with_tasks.md').length - 1, 1);
  assert.equal(finalContent.split('Project details are available in /var/project.md').length - 1, 1);
});

test('manual role PUT renders with fresh critical lessons under the document lock', async (t) => {
  const root = tempRoot(t);
  const ctx = makeContext(t, root, 'manual-lock');
  writeRole(ctx.config, '# Role\nManual base.\n');
  const task = addDoneTask(ctx, { message: 'critical approval task' });
  const now = new Date().toISOString();
  ctx.db.db.prepare(
    `INSERT INTO lesson_candidates
       (id, task_id, title, lesson, proposed_severity, severity, status, created_at)
     VALUES (?, ?, ?, ?, 'critical', 'critical', 'pending', ?)`,
  ).run(
    'lsn_manualcritical',
    task.id,
    'Manual lock rule',
    'Always keep this critical lesson.',
    now,
  );

  let releaseHold;
  let signalAcquired;
  const acquired = new Promise((resolve) => { signalAcquired = resolve; });
  const gate = new Promise((resolve) => { releaseHold = resolve; });
  const holding = withDocumentLock(roleFilePath(ctx.config), async () => {
    signalAcquired();
    await gate;
  });
  await acquired;
  const beforeRevision = liveRevision(ctx.config);
  const manualPromise = writeEffectiveDocument(
    ctx.config,
    ctx.lessons,
    'agents-md',
    { content: '# Role\nManual changed.\n' },
    { ifMatch: beforeRevision },
  );
  const lessonPromise = ctx.lessons.review(
    'lsn_manualcritical',
    'approved',
    'critical',
  );
  releaseHold();
  await holding;
  const [manualResult, lessonDecision] = await Promise.all([manualPromise, lessonPromise]);
  assert.equal(manualResult.status, 200);
  assert.ok(String(manualResult.body.content).includes('Manual changed.'));
  assert.ok(
    String(manualResult.body.content).includes('Always keep this critical lesson.'),
    'manual PUT must render with approved critical lessons inside the write lock',
  );
  assert.equal(lessonDecision.status, 'approved');
  const finalContent = readRole(ctx.config);
  assert.ok(finalContent.includes('Manual changed.'));
  assert.ok(finalContent.includes('Always keep this critical lesson.'));
  assert.equal(finalContent.split('<!-- LESSONS:START -->').length - 1, 1);
  assert.equal(finalContent.split('<!-- LESSONS:END -->').length - 1, 1);
});
