import { createHmac } from 'node:crypto';

import { redactKnownSecrets } from './environment.mjs';

const REVIEW_ID_RE = /^trv_[a-f0-9]{24}$/;
const TASK_ID_RE = /^tsk_[a-f0-9]{24}$/;
const REVISION_RE = /^[A-Za-z0-9._~:+/=-]{1,256}$/;
const CURSOR_RE = /^[A-Za-z0-9_-]{1,512}$/;
const MAX_REQUEST_BYTES = 4096;
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_TEXT = 16 * 1024;
const MAX_EDIT_TEXT = 300 * 1024;
const TASK_STATUSES = new Set(['queued', 'running', 'done', 'failed', 'cancelled', 'interrupted']);

const DECISIONS = new Set(['changed', 'no_change']);
const ACCEPTANCES = new Set(['accepted', 'rejected', 'blocked']);
const ASSESSMENT_STATUSES = new Set(['followed', 'missed', 'unverifiable']);
const LIFECYCLE_STATES = new Set(['draining', 'held', 'retired']);

// Known Phase 20 error codes. Anything outside this list is not forwarded.
const SAFE_CODES = new Set([
  'invalid_request',
  'invalid_revision',
  'revision_required',
  'weak_revision',
  'invalid_limit',
  'invalid_cursor',
  'invalid_edit',
  'invalid_assessment',
  'no_op_edit',
  'input_too_large',
  'protected_content',
  'secret_detected',
  'evidence_required',
  'empty_role',
  'invalid_role',
  'review_not_found',
  'review_conflict',
  'task_not_found',
  'task_not_eligible',
  'training_disabled',
  'training_setting_stale',
  'setting_revision_mismatch',
  'revision_mismatch',
  'edit_context_missing',
  'edit_ambiguous',
  'edit_no_effect',
  'role_missing',
  'undo_conflict',
  'undo_no_effect',
  'already_undone',
  'not_published',
  'not_a_change',
  'publication_failed',
  'publication_conflict',
  'member_draining',
  'member_held',
  'member_retired',
  'stale_assessment',
]);

const SAFE_MESSAGES = new Map([
  ['invalid_request', 'Invalid training request.'],
  ['invalid_revision', 'Invalid revision value.'],
  ['revision_required', 'Refresh training state and try again.'],
  ['weak_revision', 'A strong current revision is required.'],
  ['invalid_limit', 'Invalid history limit.'],
  ['invalid_cursor', 'Invalid history cursor.'],
  ['invalid_edit', 'Invalid role edit.'],
  ['invalid_assessment', 'Invalid review assessment.'],
  ['no_op_edit', 'The edit did not change the role.'],
  ['input_too_large', 'The request is too large.'],
  ['protected_content', 'The edit would change protected role content.'],
  ['secret_detected', 'The request contains a secret.'],
  ['evidence_required', 'Evidence or an explanation is required.'],
  ['empty_role', 'The role would become empty.'],
  ['invalid_role', 'The role document is invalid.'],
  ['review_not_found', 'Review not found.'],
  ['review_conflict', 'A different review already exists for this task.'],
  ['task_not_found', 'Task not found.'],
  ['task_not_found', 'Task not found.'],
  ['task_not_eligible', 'Task is not eligible for training review.'],
  ['training_disabled', 'Training is off for this member.'],
  ['training_setting_stale', 'This task belongs to an earlier training setting.'],
  ['setting_revision_mismatch', 'Training changed elsewhere. Refresh and try again.'],
  ['revision_mismatch', 'The member role changed. Refresh and try again.'],
  ['edit_context_missing', 'The role changed before this edit could be applied.'],
  ['edit_ambiguous', 'The role edit is ambiguous.'],
  ['edit_no_effect', 'The edit did not change the role.'],
  ['role_missing', 'The member role document is missing.'],
  ['undo_conflict', 'This reversal conflicts with later edits to the role. Refresh to inspect the current role; nothing was overwritten.'],
  ['undo_no_effect', 'The reversal would not change the role.'],
  ['already_undone', 'This change was already reversed.'],
  ['not_published', 'This change was not published and cannot be undone.'],
  ['not_a_change', 'No-change reviews have no document edit to undo.'],
  ['publication_failed', 'Publication was interrupted. Review the saved state and recover before retrying.'],
  ['publication_conflict', 'Publication conflicted with a changed role. Inspect the history before retrying.'],
  ['member_draining', 'The member is draining. Try again later.'],
  ['member_held', 'The member is held for an apply. Try again later.'],
  ['member_retired', 'The member is retired and no longer accepts changes.'],
  ['stale_assessment', 'An assessment references a later task.'],
]);

class InvalidTrainingResponse extends Error {}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeString(value, max, { allowEmpty = true } = {}) {
  return (
    typeof value === 'string' &&
    value.length <= max &&
    (allowEmpty || value.length > 0) &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)
  );
}

function requireString(value, max = MAX_TEXT, options) {
  if (!isSafeString(value, max, options)) throw new InvalidTrainingResponse();
  return value;
}

function optionalString(value, max = MAX_TEXT) {
  if (value === null || value === undefined) return null;
  return requireString(value, max);
}

function requireBoolean(value) {
  if (typeof value !== 'boolean') throw new InvalidTrainingResponse();
  return value;
}

function requireInteger(value, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new InvalidTrainingResponse();
  }
  return value;
}

function optionalRevision(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !REVISION_RE.test(value)) {
    throw new InvalidTrainingResponse();
  }
  return value;
}

function requireRevision(value) {
  if (typeof value !== 'string' || !REVISION_RE.test(value)) {
    throw new InvalidTrainingResponse();
  }
  return value;
}

function requireArray(value) {
  if (!Array.isArray(value)) throw new InvalidTrainingResponse();
  return value;
}

function requireObject(value) {
  if (!isPlainObject(value)) throw new InvalidTrainingResponse();
  return value;
}

function textValue(value, max = MAX_TEXT) {
  return requireString(value, max);
}

function makeRedactor(secrets) {
  return (text) => redactKnownSecrets(text, secrets);
}

function sanitizePublication(raw, redact) {
  const source = requireObject(raw);
  return {
    id: redact(textValue(source.id, 128)),
    kind: redact(textValue(source.kind, 64)),
    review_id: redact(textValue(source.review_id, 128)),
    undo_id: source.undo_id === null || source.undo_id === undefined
      ? null
      : redact(textValue(source.undo_id, 128)),
    status: redact(textValue(source.status, 64)),
    before_revision: redact(requireRevision(source.before_revision)),
    after_revision: redact(requireRevision(source.after_revision)),
    observed_revision: optionalString(source.observed_revision, 256) === null
      ? null
      : redact(optionalString(source.observed_revision, 256)),
    conflict_reason: optionalString(source.conflict_reason, MAX_TEXT) === null
      ? null
      : redact(optionalString(source.conflict_reason, MAX_TEXT)),
    last_error: optionalString(source.last_error, MAX_TEXT) === null
      ? null
      : redact(optionalString(source.last_error, MAX_TEXT)),
    created_at: redact(textValue(source.created_at, 128)),
    completed_at: optionalString(source.completed_at, 128) === null
      ? null
      : redact(optionalString(source.completed_at, 128)),
  };
}

function sanitizeUndo(raw, redact) {
  const source = requireObject(raw);
  return {
    id: redact(textValue(source.id, 128)),
    review_id: redact(textValue(source.review_id, 128)),
    actor: redact(textValue(source.actor, 256)),
    status: redact(textValue(source.status, 64)),
    before_revision: redact(requireRevision(source.before_revision)),
    after_revision: redact(requireRevision(source.after_revision)),
    created_at: redact(textValue(source.created_at, 128)),
    completed_at: optionalString(source.completed_at, 128) === null
      ? null
      : redact(optionalString(source.completed_at, 128)),
    conflict_reason: optionalString(source.conflict_reason, MAX_TEXT) === null
      ? null
      : redact(optionalString(source.conflict_reason, MAX_TEXT)),
    publication: source.publication === null || source.publication === undefined
      ? null
      : sanitizePublication(source.publication, redact),
  };
}

function sanitizeAssessment(raw, redact, { followUp = false } = {}) {
  const source = requireObject(raw);
  const status = requireString(source.status, 32);
  if (!ASSESSMENT_STATUSES.has(status)) throw new InvalidTrainingResponse();
  const evidence = optionalString(source.evidence, MAX_TEXT);
  const base = {
    target_review_id: redact(textValue(source.target_review_id, 128)),
    status,
    evidence: evidence === null ? null : redact(evidence),
    created_at: redact(textValue(source.created_at, 128)),
  };
  if (followUp) {
    base.review_id = redact(textValue(source.review_id, 128));
    base.task_id = source.task_id === null || source.task_id === undefined
      ? null
      : redact(textValue(source.task_id, 128));
  }
  return base;
}

function sanitizePending(raw, redact) {
  const source = requireObject(raw);
  return {
    task_id: redact(textValue(source.task_id, 128)),
    awaiting_since: redact(textValue(source.awaiting_since, 128)),
    setting_revision: requireInteger(source.setting_revision, { min: 1 }),
    instruction_revision: optionalRevision(source.instruction_revision),
    task_created_at: optionalString(source.task_created_at, 128) === null
      ? null
      : redact(optionalString(source.task_created_at, 128)),
    task_finished_at: optionalString(source.task_finished_at, 128) === null
      ? null
      : redact(optionalString(source.task_finished_at, 128)),
  };
}

function sanitizeSummary(raw, redact, { requireChanged = false } = {}) {
  const source = requireObject(raw);
  const pending = requireArray(source.pending_reviews).map((entry) => sanitizePending(entry, redact));
  const unresolved = requireArray(source.unresolved_publications).map((entry) =>
    sanitizePublication(entry, redact),
  );
  const summary = {
    enabled: requireBoolean(source.enabled),
    revision: requireInteger(source.revision, { min: 1 }),
    updated_at: redact(textValue(source.updated_at, 128)),
    review_count: requireInteger(source.review_count),
    changed_count: requireInteger(source.changed_count),
    no_change_count: requireInteger(source.no_change_count),
    reverted_count: requireInteger(source.reverted_count),
    last_improvement_at: optionalString(source.last_improvement_at, 128) === null
      ? null
      : redact(optionalString(source.last_improvement_at, 128)),
    pending_count: requireInteger(source.pending_count),
    pending_reviews: pending,
    unresolved_publication_count: requireInteger(source.unresolved_publication_count),
    unresolved_publications: unresolved,
  };
  if (requireChanged || source.changed !== undefined) {
    summary.changed = requireBoolean(source.changed);
  }
  return summary;
}

function sanitizeReviewSummary(raw, redact) {
  const source = requireObject(raw);
  const id = textValue(source.id, 128);
  if (!REVIEW_ID_RE.test(id)) throw new InvalidTrainingResponse();
  const decision = requireString(source.decision, 32);
  const acceptance = requireString(source.acceptance, 32);
  if (!DECISIONS.has(decision) || !ACCEPTANCES.has(acceptance)) {
    throw new InvalidTrainingResponse();
  }
  const nullableText = (value, max = MAX_TEXT) => {
    const text = optionalString(value, max);
    return text === null ? null : redact(text);
  };
  return {
    id,
    task_id: redact(textValue(source.task_id, 128)),
    actor: redact(textValue(source.actor, 256)),
    created_at: redact(textValue(source.created_at, 128)),
    acceptance,
    observation: redact(textValue(source.observation)),
    rationale: redact(textValue(source.rationale)),
    evidence: nullableText(source.evidence),
    missing_evidence: nullableText(source.missing_evidence),
    decision,
    instruction_revision: optionalRevision(source.instruction_revision),
    setting_revision: requireInteger(source.setting_revision, { min: 1 }),
    before_revision: optionalRevision(source.before_revision),
    after_revision: optionalRevision(source.after_revision),
    publication_status: redact(textValue(source.publication_status, 64)),
    edit_count: requireInteger(source.edit_count),
    undone: requireBoolean(source.undone),
    undone_at: nullableText(source.undone_at, 128),
  };
}

function sanitizeHistoryPage(raw, redact) {
  const source = requireObject(raw);
  const items = requireArray(source.items).map((entry) => sanitizeReviewSummary(entry, redact));
  const nextCursor = source.next_cursor === null || source.next_cursor === undefined
    ? null
    : redact(textValue(source.next_cursor, 512));
  if (nextCursor !== null && !CURSOR_RE.test(nextCursor)) throw new InvalidTrainingResponse();
  return {
    items,
    next_cursor: nextCursor,
    total: requireInteger(source.total),
  };
}

function sanitizeEdit(raw, redact) {
  const source = requireObject(raw);
  if (source.op !== undefined && source.op !== 'replace') throw new InvalidTrainingResponse();
  return {
    op: 'replace',
    old_text: redact(textValue(source.old_text, MAX_EDIT_TEXT)),
    new_text: redact(textValue(source.new_text, MAX_EDIT_TEXT)),
  };
}

function sanitizeDetail(raw, redact) {
  const source = requireObject(raw);
  const summary = sanitizeReviewSummary(source, redact);
  return {
    ...summary,
    edits: requireArray(source.edits).map((entry) => sanitizeEdit(entry, redact)),
    publication: source.publication === null || source.publication === undefined
      ? null
      : sanitizePublication(source.publication, redact),
    undos: requireArray(source.undos).map((entry) => sanitizeUndo(entry, redact)),
    undo: source.undo === null || source.undo === undefined
      ? null
      : sanitizeUndo(source.undo, redact),
    assessments: requireArray(source.assessments).map((entry) =>
      sanitizeAssessment(entry, redact),
    ),
    follow_up_assessments: requireArray(source.follow_up_assessments).map((entry) =>
      sanitizeAssessment(entry, redact, { followUp: true }),
    ),
    can_undo: requireBoolean(source.can_undo),
  };
}

function sanitizeUndoResult(raw, redact) {
  const source = requireObject(raw);
  return {
    review: sanitizeDetail(source.review, redact),
    undo: sanitizeUndo(source.undo, redact),
    revision: redact(requireRevision(source.revision)),
    publication_status: redact(textValue(source.publication_status, 64)),
    replayed: source.replayed === undefined ? false : requireBoolean(source.replayed),
  };
}

function cleanTaskText(value, redact, max) {
  if (typeof value !== 'string') throw new InvalidTrainingResponse();
  const normalized = value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return null;
  const redacted = redact(normalized);
  return redacted.length > max ? redacted.slice(0, max) : redacted;
}

function sanitizeTaskSummary(raw, expectedId, redact) {
  const source = requireObject(raw);
  const id = textValue(source.id, 128);
  if (id !== expectedId || !TASK_ID_RE.test(id)) throw new InvalidTrainingResponse();
  const status = textValue(source.status, 32);
  if (!TASK_STATUSES.has(status)) throw new InvalidTrainingResponse();
  const created_at = redact(textValue(source.created_at, 128));
  const started_at = source.started_at === null || source.started_at === undefined
    ? null
    : redact(textValue(source.started_at, 128));
  const finished_at = source.finished_at === null || source.finished_at === undefined
    ? null
    : redact(textValue(source.finished_at, 128));
  let outcome = null;
  let summary = null;
  if (source.result !== null && source.result !== undefined) {
    if (!isPlainObject(source.result)) throw new InvalidTrainingResponse();
    if (source.result.outcome !== null && source.result.outcome !== undefined) {
      outcome = cleanTaskText(source.result.outcome, redact, 64);
    }
    if (source.result.summary !== null && source.result.summary !== undefined) {
      summary = cleanTaskText(source.result.summary, redact, 400);
    }
  }
  return { id, status, created_at, started_at, finished_at, outcome, summary };
}

export function matchTrainingPath(pathname) {
  let match = /^\/api\/ui\/members\/([^/]+)\/training\/?$/.exec(pathname);
  if (match) return { action: 'summary', routeRaw: match[1] };
  match = /^\/api\/ui\/members\/([^/]+)\/training\/history\/?$/.exec(pathname);
  if (match) return { action: 'history', routeRaw: match[1] };
  match = /^\/api\/ui\/members\/([^/]+)\/training\/history\/([^/]+)\/undo\/?$/.exec(pathname);
  if (match) return { action: 'undo', routeRaw: match[1], reviewIdRaw: match[2] };
  match = /^\/api\/ui\/members\/([^/]+)\/training\/history\/([^/]+)\/?$/.exec(pathname);
  if (match) return { action: 'detail', routeRaw: match[1], reviewIdRaw: match[2] };
  match = /^\/api\/ui\/members\/([^/]+)\/tasks\/([^/]+)\/?$/.exec(pathname);
  if (match) return { action: 'task', routeRaw: match[1], taskIdRaw: match[2] };
  return null;
}

export function validateReviewId(raw) {
  return typeof raw === 'string' && REVIEW_ID_RE.test(raw) ? raw : null;
}

export function validateTaskId(raw) {
  return typeof raw === 'string' && TASK_ID_RE.test(raw) ? raw : null;
}

async function readBoundedJson(req) {
  const chunks = [];
  let size = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    size += buffer.length;
    if (size > MAX_REQUEST_BYTES) {
      tooLarge = true;
      continue;
    }
    if (!tooLarge) chunks.push(buffer);
  }
  if (tooLarge) return { ok: false, status: 413, code: 'input_too_large', error: 'Request body is too large.' };
  let raw;
  try {
    raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    return { ok: false, status: 400, code: 'invalid_request', error: 'Request body must be valid UTF-8 JSON.' };
  }
  if (raw.trim().length === 0) {
    return { ok: false, status: 400, code: 'invalid_request', error: 'Request body must be JSON.' };
  }
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, status: 400, code: 'invalid_request', error: 'Request body must be valid JSON.' };
  }
  if (!isPlainObject(value)) {
    return { ok: false, status: 400, code: 'invalid_request', error: 'Request body must be a JSON object.' };
  }
  return { ok: true, value };
}

function sameOriginJsonRequest(req) {
  const fetchSite = req.headers['sec-fetch-site'];
  const contentType = req.headers['content-type'];
  return (
    req.headers['x-training-ui'] === '1' &&
    typeof contentType === 'string' &&
    contentType.split(';')[0].trim().toLowerCase() === 'application/json' &&
    (typeof fetchSite !== 'string' || fetchSite === 'same-origin')
  );
}

function headerStringValue(req, name) {
  const value = req.headers[name];
  return typeof value === 'string' ? value : null;
}

function parseStrongIfMatch(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return { ok: true, value: null };
  }
  let text = value.trim();
  if (text.startsWith('W/') || text.startsWith('w/')) {
    return { ok: false, error: 'Weak revisions are not accepted.', code: 'weak_revision' };
  }
  if (text === '*') {
    return { ok: false, error: 'A concrete revision is required.', code: 'invalid_revision' };
  }
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    text = text.slice(1, -1);
  }
  if (text.length === 0 || text.length > 256 || /\s/.test(text)) {
    return { ok: false, error: 'Invalid revision.', code: 'invalid_revision' };
  }
  return { ok: true, value: text };
}

function parseToggleBody(record, ifMatchHeader) {
  for (const key of Object.keys(record)) {
    if (key !== 'enabled' && key !== 'expected_revision' && key !== 'revision') {
      return { ok: false, error: 'Invalid training toggle request.', code: 'invalid_request' };
    }
  }
  if (typeof record.enabled !== 'boolean') {
    return { ok: false, error: 'enabled must be a boolean.', code: 'invalid_request' };
  }
  const header = parseStrongIfMatch(ifMatchHeader);
  if (!header.ok) return { ok: false, error: header.error, code: header.code };
  let headerRevision = null;
  if (header.value !== null) {
    if (!/^\d+$/.test(header.value)) {
      return { ok: false, error: 'Revision must be a positive integer.', code: 'invalid_revision' };
    }
    headerRevision = Number(header.value);
    if (!Number.isSafeInteger(headerRevision) || headerRevision < 1) {
      return { ok: false, error: 'Revision must be a positive integer.', code: 'invalid_revision' };
    }
  }
  const rawRevision = record.expected_revision ?? record.revision ?? headerRevision;
  if (rawRevision === undefined || rawRevision === null) {
    return { ok: false, error: 'A current training revision is required.', code: 'revision_required' };
  }
  if (!Number.isSafeInteger(rawRevision) || rawRevision < 1) {
    return { ok: false, error: 'Revision must be a positive integer.', code: 'invalid_revision' };
  }
  if (
    record.expected_revision !== undefined &&
    record.revision !== undefined &&
    record.expected_revision !== record.revision
  ) {
    return { ok: false, error: 'Conflicting training revisions in request.', code: 'invalid_revision' };
  }
  if (headerRevision !== null && rawRevision !== headerRevision) {
    return { ok: false, error: 'Conflicting training revisions in request.', code: 'invalid_revision' };
  }
  return {
    ok: true,
    enabled: record.enabled,
    expected_revision: rawRevision,
  };
}

function parseUndoBody(record, ifMatchHeader) {
  for (const key of Object.keys(record)) {
    if (key !== 'actor' && key !== 'expected_revision' && key !== 'revision') {
      return { ok: false, error: 'Invalid undo request.', code: 'invalid_request' };
    }
  }
  let actor = 'dashboard-user';
  if (record.actor !== undefined && record.actor !== null) {
    if (
      typeof record.actor !== 'string' ||
      record.actor.trim().length === 0 ||
      record.actor.length > 120 ||
      /[\u0000-\u001f\u007f]/.test(record.actor)
    ) {
      return { ok: false, error: 'Invalid undo actor.', code: 'invalid_request' };
    }
    actor = record.actor.trim();
  }
  let expectedRevision = null;
  const rawBodyRevision = record.expected_revision ?? record.revision;
  if (rawBodyRevision !== undefined && rawBodyRevision !== null) {
    if (
      typeof rawBodyRevision !== 'string' ||
      !REVISION_RE.test(rawBodyRevision)
    ) {
      return { ok: false, error: 'Invalid document revision.', code: 'invalid_revision' };
    }
    expectedRevision = rawBodyRevision;
  }
  if (
    record.expected_revision !== undefined &&
    record.revision !== undefined &&
    record.expected_revision !== record.revision
  ) {
    return { ok: false, error: 'Conflicting document revisions in request.', code: 'invalid_revision' };
  }
  const header = parseStrongIfMatch(ifMatchHeader);
  if (!header.ok) return { ok: false, error: header.error, code: header.code };
  if (header.value !== null) {
    if (!REVISION_RE.test(header.value)) {
      return { ok: false, error: 'Invalid document revision.', code: 'invalid_revision' };
    }
    if (expectedRevision !== null && expectedRevision !== header.value) {
      return { ok: false, error: 'Conflicting document revisions in request.', code: 'invalid_revision' };
    }
    expectedRevision = header.value;
  }
  return { ok: true, actor, expectedRevision };
}

function parseHistoryQuery(url) {
  let limit = null;
  let cursor = null;
  for (const [key, value] of url.searchParams.entries()) {
    if (key === 'limit') {
      if (limit !== null) {
        return { ok: false, error: 'Duplicate limit parameter.', code: 'invalid_limit' };
      }
      if (!/^\d+$/.test(value)) {
        return { ok: false, error: 'limit must be an integer between 1 and 100.', code: 'invalid_limit' };
      }
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
        return { ok: false, error: 'limit must be an integer between 1 and 100.', code: 'invalid_limit' };
      }
      limit = parsed;
    } else if (key === 'cursor') {
      if (cursor !== null) {
        return { ok: false, error: 'Duplicate cursor parameter.', code: 'invalid_cursor' };
      }
      if (value.length === 0) continue;
      if (!CURSOR_RE.test(value)) {
        return { ok: false, error: 'Invalid history cursor.', code: 'invalid_cursor' };
      }
      cursor = value;
    } else {
      return { ok: false, error: 'Unknown history query parameter.', code: 'invalid_request' };
    }
  }
  return { ok: true, limit, cursor };
}

function safeCodeFrom(raw) {
  if (!isPlainObject(raw)) return null;
  const code = raw.code;
  return typeof code === 'string' && SAFE_CODES.has(code) ? code : null;
}

function sendFailurePayload(upstream, kind) {
  if (upstream.oversized) {
    return [502, { error: 'Invalid training response from member.', code: 'invalid_member_response' }];
  }
  const status = upstream.status;
  let body = null;
  if (upstream.text) {
    try {
      const parsed = JSON.parse(upstream.text);
      if (isPlainObject(parsed)) body = parsed;
    } catch {
      body = null;
    }
  }
  const code = safeCodeFrom(body);
  const mapStatus = () => {
    if (upstream.timedOut) return [504, 'Member training request timed out.', 'timeout'];
    if (upstream.networkError) return [502, 'Member training service is unavailable.', 'member_unavailable'];
    if (status === 400) return [400, null, code || 'invalid_request'];
    if (status === 404) return [404, null, code || 'not_found'];
    if (status === 409) return [409, null, code || 'training_conflict'];
    if (status === 412) return [412, null, code || 'revision_mismatch'];
    if (status === 413) return [413, 'Request is too large.', code || 'input_too_large'];
    if (status === 405) return [405, 'Method not allowed.', 'method_not_allowed'];
    if (status === 503) return [503, 'Member training service is unavailable.', code || 'member_unavailable'];
    if (status === 504) return [504, 'Member training request timed out.', 'timeout'];
    if (status === 500 && (code === 'publication_failed' || code === 'publication_conflict')) {
      return [502, null, code];
    }
    if (typeof status === 'number' && status >= 500) {
      return [502, 'Member training service is unavailable.', 'member_unavailable'];
    }
    return [502, 'Member training request failed.', 'training_failed'];
  };
  const [outStatus, fallbackMessage, outCode] = mapStatus();
  const payload = {
    error: (code && SAFE_MESSAGES.get(code)) || fallbackMessage || 'Training request failed.',
    code: outCode,
  };
  if (!code && kind === 'read') payload.error = 'Training data is unavailable.';
  if (status === 412 && body) {
    const currentRevision = body.current_revision;
    if (
      (typeof currentRevision === 'number' && Number.isSafeInteger(currentRevision) && currentRevision >= 1) ||
      (typeof currentRevision === 'string' && REVISION_RE.test(currentRevision))
    ) {
      payload.current_revision = currentRevision;
    }
    if (body.revision !== undefined) {
      const revision = body.revision;
      if (typeof revision === 'string' && REVISION_RE.test(revision)) {
        payload.revision = revision;
      }
    }
  }
  if (status === 409 && body) {
    if (typeof body.undo_status === 'string' && /^[a-z_]{1,32}$/.test(body.undo_status)) {
      payload.undo_status = body.undo_status;
    }
    if (
      typeof body.retry_after === 'number' &&
      Number.isSafeInteger(body.retry_after) &&
      body.retry_after >= 0
    ) {
      payload.retry_after = body.retry_after;
    }
    if (typeof body.state === 'string' && LIFECYCLE_STATES.has(body.state)) {
      payload.state = body.state;
    }
  }
  if (
    typeof body === 'object' && body !== null &&
    (outCode === 'member_draining' || outCode === 'member_held' || outCode === 'member_retired')
  ) {
    if (
      typeof body.retry_after === 'number' &&
      Number.isSafeInteger(body.retry_after) &&
      body.retry_after >= 0
    ) {
      payload.retry_after = body.retry_after;
    }
    if (typeof body.state === 'string' && LIFECYCLE_STATES.has(body.state)) {
      payload.state = body.state;
    }
  }
  return [outStatus, payload];
}

async function fetchJsonBounded({
  url,
  method = 'GET',
  token,
  headers = {},
  body,
  fetchImpl,
  timeoutMs,
}) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(url, {
      method,
      headers: {
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body,
      redirect: 'manual',
      signal: controller.signal,
    });
    let text;
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = Buffer.from(value);
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            try {
              await reader.cancel();
            } catch {
              // Best-effort cancellation of the oversized body.
            }
            controller.abort();
            return { status: null, text: '', oversized: true };
          }
          chunks.push(chunk);
        }
        text = new TextDecoder('utf-8').decode(Buffer.concat(chunks));
      } catch {
        if (timedOut) return { status: null, text: '', timedOut: true };
        return { status: null, text: '', networkError: true };
      }
    } else {
      try {
        text = await response.text();
      } catch {
        return { status: null, text: '', networkError: true };
      }
      if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
        return { status: null, text: '', oversized: true };
      }
    }
    return { status: response.status, text };
  } catch {
    if (timedOut) return { status: null, text: '', timedOut: true };
    return { status: null, text: '', networkError: true };
  } finally {
    clearTimeout(timer);
  }
}

function invalidMemberResponse() {
  return [502, { error: 'Invalid training response from member.', code: 'invalid_member_response' }];
}

export async function proxyTraining(req, {
  action,
  route,
  reviewId = null,
  taskId = null,
  url,
  gatewayUrl,
  token,
  trainingUiKey = '',
  fetchImpl = fetch,
  timeoutMs = 5000,
  secrets = [],
  logger = console,
}) {
  const base = String(gatewayUrl || '').replace(/\/+$/, '');
  const encodedRoute = encodeURIComponent(route);
  const uiRouteKey = trainingUiKey
    ? createHmac('sha256', trainingUiKey).update(route).digest('hex')
    : null;
  const redact = makeRedactor(uiRouteKey ? [...secrets, uiRouteKey] : secrets);
  const method = (req.method || 'GET').toUpperCase();
  const headOnly = method === 'HEAD';

  if (action === 'summary') {
    if (method !== 'GET' && method !== 'PUT' && !headOnly) {
      return [405, { error: 'Method not allowed.', code: 'method_not_allowed' }];
    }
  } else if (action === 'history' || action === 'detail' || action === 'task') {
    if (method !== 'GET' && !headOnly) {
      return [405, { error: 'Method not allowed.', code: 'method_not_allowed' }];
    }
  } else if (action === 'undo') {
    if (method !== 'POST') {
      return [405, { error: 'Method not allowed.', code: 'method_not_allowed' }];
    }
  } else {
    return [404, { error: 'not found' }];
  }

  const isToggle = action === 'summary' && method === 'PUT';
  if (isToggle) {
    if (!sameOriginJsonRequest(req)) {
      return [403, { error: 'Use the dashboard to change training.' }];
    }
    if (!trainingUiKey) {
      return [503, { error: 'Training controls are not configured.' }];
    }
    const bodyResult = await readBoundedJson(req);
    if (!bodyResult.ok) {
      return [bodyResult.status, { error: bodyResult.error, code: bodyResult.code }];
    }
    const parsed = parseToggleBody(bodyResult.value, headerStringValue(req, 'if-match'));
    if (!parsed.ok) return [400, { error: parsed.error, code: parsed.code }];
    const routeKey = uiRouteKey;
    const upstream = await fetchJsonBounded({
      url: `${base}/v1/${encodedRoute}/training`,
      method: 'PUT',
      token,
      headers: {
        'Content-Type': 'application/json',
        'X-Training-UI-Key': routeKey,
        'If-Match': `"${parsed.expected_revision}"`,
      },
      body: JSON.stringify({
        enabled: parsed.enabled,
        expected_revision: parsed.expected_revision,
      }),
      fetchImpl,
      timeoutMs,
    });
    if (upstream.status !== 200) {
      const result = sendFailurePayload(upstream, 'write');
      if (result[0] >= 500) {
        logger?.warn?.(`[factory-ui] training toggle failed: route=${route} status=${upstream.status ?? 'network'}`);
      }
      return result;
    }
    try {
      const data = JSON.parse(upstream.text);
      return [200, sanitizeSummary(data, redact, { requireChanged: true })];
    } catch (error) {
      if (error instanceof InvalidTrainingResponse || error instanceof SyntaxError) {
        return invalidMemberResponse();
      }
      return invalidMemberResponse();
    }
  }

  if (action === 'undo') {
    if (reviewId === null) return [400, { error: 'Invalid review id.', code: 'invalid_request' }];
    if (!sameOriginJsonRequest(req)) {
      return [403, { error: 'Use the dashboard to reverse training changes.' }];
    }
    if (!trainingUiKey) {
      return [503, { error: 'Training controls are not configured.' }];
    }
    const bodyResult = await readBoundedJson(req);
    if (!bodyResult.ok) {
      return [bodyResult.status, { error: bodyResult.error, code: bodyResult.code }];
    }
    const parsed = parseUndoBody(bodyResult.value, headerStringValue(req, 'if-match'));
    if (!parsed.ok) return [400, { error: parsed.error, code: parsed.code }];

    let expectedRevision = parsed.expectedRevision;
    if (expectedRevision === null) {
      // Resolve the current live role revision so unrelated later edits survive.
      const document = await fetchJsonBounded({
        url: `${base}/v1/${encodedRoute}/files/agents-md`,
        token,
        fetchImpl,
        timeoutMs,
      });
      if (document.status !== 200) {
        const [status, payload] = sendFailurePayload(document, 'read');
        return [status, payload];
      }
      try {
        const parsedDocument = JSON.parse(document.text);
        if (!isPlainObject(parsedDocument)) throw new InvalidTrainingResponse();
        if (typeof parsedDocument.revision === 'string' && REVISION_RE.test(parsedDocument.revision)) {
          expectedRevision = parsedDocument.revision;
        } else if (typeof parsedDocument.content === 'string') {
          const { createHash } = await import('node:crypto');
          expectedRevision = createHash('sha256').update(parsedDocument.content, 'utf8').digest('hex');
        } else {
          throw new InvalidTrainingResponse();
        }
      } catch {
        return invalidMemberResponse();
      }
    }

    const routeKey = uiRouteKey;
    const upstream = await fetchJsonBounded({
      url: `${base}/v1/${encodedRoute}/training/history/${encodeURIComponent(reviewId)}/undo`,
      method: 'POST',
      token,
      headers: {
        'Content-Type': 'application/json',
        'X-Training-UI-Key': routeKey,
        'If-Match': `"${expectedRevision}"`,
      },
      body: JSON.stringify({ actor: parsed.actor }),
      fetchImpl,
      timeoutMs,
    });
    if (upstream.status !== 200) {
      const result = sendFailurePayload(upstream, 'write');
      if (result[0] >= 500) {
        logger?.warn?.(`[factory-ui] training undo failed: route=${route} status=${upstream.status ?? 'network'}`);
      }
      return result;
    }
    try {
      const data = JSON.parse(upstream.text);
      const sanitized = sanitizeUndoResult(data, redact);
      if (sanitized.review.id !== reviewId) return invalidMemberResponse();
      return [200, sanitized];
    } catch {
      return invalidMemberResponse();
    }
  }

  if (action === 'history') {
    const query = parseHistoryQuery(url);
    if (!query.ok) return [400, { error: query.error, code: query.code }];
    const params = new URLSearchParams();
    if (query.limit !== null) params.set('limit', String(query.limit));
    if (query.cursor !== null) params.set('cursor', query.cursor);
    const suffix = params.toString() ? `?${params.toString()}` : '';
    const upstream = await fetchJsonBounded({
      url: `${base}/v1/${encodedRoute}/training/history${suffix}`,
      token,
      fetchImpl,
      timeoutMs,
    });
    if (upstream.status !== 200) {
      const [status, payload] = sendFailurePayload(upstream, 'read');
      if (status >= 500) {
        logger?.warn?.(`[factory-ui] training history failed: route=${route} status=${upstream.status ?? 'network'}`);
      }
      return [status, payload];
    }
    try {
      const data = JSON.parse(upstream.text);
      return [200, sanitizeHistoryPage(data, redact)];
    } catch {
      return invalidMemberResponse();
    }
  }

  if (action === 'detail') {
    if (reviewId === null) return [400, { error: 'Invalid review id.', code: 'invalid_request' }];
    const upstream = await fetchJsonBounded({
      url: `${base}/v1/${encodedRoute}/training/history/${encodeURIComponent(reviewId)}`,
      token,
      fetchImpl,
      timeoutMs,
    });
    if (upstream.status !== 200) {
      const [status, payload] = sendFailurePayload(upstream, 'read');
      if (status >= 500) {
        logger?.warn?.(`[factory-ui] training detail failed: route=${route} status=${upstream.status ?? 'network'}`);
      }
      return [status, payload];
    }
    try {
      const data = JSON.parse(upstream.text);
      const sanitized = sanitizeDetail(data, redact);
      if (sanitized.id !== reviewId) return invalidMemberResponse();
      return [200, sanitized];
    } catch {
      return invalidMemberResponse();
    }
  }

  if (action === 'task') {
    if (taskId === null) return [400, { error: 'Invalid task id.', code: 'invalid_request' }];
    const upstream = await fetchJsonBounded({
      url: `${base}/v1/${encodedRoute}/tasks/${encodeURIComponent(taskId)}`,
      token,
      fetchImpl,
      timeoutMs,
    });
    if (upstream.status === 404) {
      return [404, { error: 'Task not found.', code: 'task_not_found' }];
    }
    if (upstream.status !== 200) {
      const [status, payload] = sendFailurePayload(upstream, 'read');
      if (status >= 500) {
        logger?.warn?.(`[factory-ui] source task summary failed: route=${route} status=${upstream.status ?? 'network'}`);
      }
      return [status, payload];
    }
    try {
      const data = JSON.parse(upstream.text);
      return [200, sanitizeTaskSummary(data, taskId, redact)];
    } catch {
      return invalidMemberResponse();
    }
  }

  if (action === 'summary' || isToggle) {
    // GET summary (PUT toggle was handled above).
    const upstream = await fetchJsonBounded({
      url: `${base}/v1/${encodedRoute}/training`,
      token,
      fetchImpl,
      timeoutMs,
    });
    if (upstream.status !== 200) {
      const [status, payload] = sendFailurePayload(upstream, 'read');
      if (status >= 500) {
        logger?.warn?.(`[factory-ui] training summary failed: route=${route} status=${upstream.status ?? 'network'}`);
      }
      return [status, payload];
    }
    try {
      const data = JSON.parse(upstream.text);
      return [200, sanitizeSummary(data, redact)];
    } catch {
      return invalidMemberResponse();
    }
  }

  return [404, { error: 'not found' }];
}
