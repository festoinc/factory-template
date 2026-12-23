import crypto from 'node:crypto';

export const MAX_DOCUMENT_BYTES = 256 * 1024;
export const MEMBER_PROJECT_FILE = '/var/project.md';
export const MEMBER_AGENT_POINTER_LINE = `Project details are available in ${MEMBER_PROJECT_FILE}`;
export const MEMBER_TASKS_GUIDE_FILE = '/var/how_to_work_with_tasks.md';
export const MEMBER_TASKS_POINTER_LINE = `Please read how to work with tasks here: ${MEMBER_TASKS_GUIDE_FILE}`;
export const AGENTS_POINTER_BLOCK = `${MEMBER_TASKS_POINTER_LINE}\n\n${MEMBER_AGENT_POINTER_LINE}\n`;
export const LESSONS_START = '<!-- LESSONS:START -->';
export const LESSONS_END = '<!-- LESSONS:END -->';

function isValidUtf8Text(value) {
  return typeof value === 'string' && Buffer.from(value, 'utf8').toString('utf8') === value;
}

function stripManagedLessonBlock(content) {
  const starts = content.split(LESSONS_START).length - 1;
  const ends = content.split(LESSONS_END).length - 1;
  if (starts === 0 && ends === 0) return { ok: true, content };
  if (starts !== 1 || ends !== 1) return { ok: false, error: 'invalid managed lessons block' };
  const start = content.indexOf(LESSONS_START);
  const end = content.indexOf(LESSONS_END);
  if (start < 0 || end < start) return { ok: false, error: 'invalid managed lessons block' };
  const combined = content.slice(0, start) + content.slice(end + LESSONS_END.length);
  return { ok: true, content: combined };
}

export function normalizeRoleText(content, criticalRules = [], allowEmptyRole = false) {
  if (typeof content !== 'string' || !isValidUtf8Text(content)) {
    return { ok: false, error: 'content must be valid UTF-8 text' };
  }
  if (content.includes('\u0000')) {
    return { ok: false, error: 'content must not contain NUL bytes' };
  }
  const normalized = content.replace(/\r\n?/g, '\n');
  const stripped = stripManagedLessonBlock(normalized);
  if (!stripped.ok) return stripped;
  const pointerLines = new Set([MEMBER_TASKS_POINTER_LINE, MEMBER_AGENT_POINTER_LINE]);
  let role = stripped.content
    .split('\n')
    .filter((line) => !pointerLines.has(line))
    .join('\n')
    .replace(/\n+$/, '');
  if (!allowEmptyRole && role.trim() === '') {
    return { ok: false, error: 'content must not be empty or contain only pointer lines' };
  }
  return { ok: true, role };
}

export function renderEffectiveAgentsMd(content, criticalRules = [], allowEmptyRole = false) {
  const normalized = normalizeRoleText(content, criticalRules, allowEmptyRole);
  if (!normalized.ok) return normalized;
  const block = criticalRules.length
    ? [LESSONS_START, '## Critical lessons learned', '', ...criticalRules, LESSONS_END].join('\n')
    : '';
  const effective = [normalized.role, block, AGENTS_POINTER_BLOCK].filter(Boolean).join('\n\n');
  if (!isValidUtf8Text(effective)) {
    return { ok: false, error: 'content must be valid UTF-8 text' };
  }
  if (Buffer.byteLength(effective, 'utf8') > MAX_DOCUMENT_BYTES) {
    return { ok: false, error: 'effective instructions exceed 256 KiB limit' };
  }
  return { ok: true, content: effective, role: normalized.role, revision: documentRevision(effective) };
}

export function documentRevision(content) {
  return crypto.createHash('sha256').update(content ?? '', 'utf8').digest('hex');
}

export function roleDigest(roleText) {
  return `sha256:${documentRevision(roleText)}`;
}

export function canonicalRoleDigest(content) {
  const normalized = normalizeRoleText(content);
  if (!normalized.ok) return normalized;
  return { ok: true, digest: roleDigest(normalized.role), role: normalized.role };
}
