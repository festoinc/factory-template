import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { errorMessage, redactSecrets, type AppConfig, type Logger } from "./config.js";
import type { TaskRecord, TaskStore, TrainingSetting } from "./db.js";
import {
  LESSONS_END,
  LESSONS_START,
  MAX_DOCUMENT_BYTES,
  PROJECT_POINTER_LINE,
  TASKS_GUIDE_POINTER_LINE,
  documentRevision,
  getDocumentSpec,
  isValidUtf8Text,
  normalizeRoleText,
  readDocumentContent as defaultReadDocumentContent,
  renderEffectiveAgentsMd,
  writeDocumentAtomic as defaultWriteDocumentAtomic,
} from "./documents.js";
import { withDocumentLock as defaultWithDocumentLock } from "./document-service.js";
import type { LessonStore } from "./lessons.js";

export const TRAINING_DECISIONS = ["changed", "no_change"] as const;
export type TrainingDecision = (typeof TRAINING_DECISIONS)[number];

export const TRAINING_ACCEPTANCE = ["accepted", "rejected", "blocked"] as const;
export type TrainingAcceptance = (typeof TRAINING_ACCEPTANCE)[number];

export const TRAINING_ASSESSMENT_STATUSES = ["followed", "missed", "unverifiable"] as const;
export type TrainingAssessmentStatus = (typeof TRAINING_ASSESSMENT_STATUSES)[number];

export const MAX_TRAINING_EDITS = 20;
export const MAX_TRAINING_ASSESSMENTS = 10;
const MAX_EDIT_BYTES = 64 * 1024;
const MAX_OBSERVATION = 2000;
const MAX_RATIONALE = 2000;
const MAX_EVIDENCE = 4000;
const MAX_ACTOR = 120;
const RESERVED_MARKERS = [
  LESSONS_START,
  LESSONS_END,
  TASKS_GUIDE_POINTER_LINE,
  PROJECT_POINTER_LINE,
];

export interface TrainingErrorOptions {
  status?: number;
  code?: string;
  retryAfter?: number | null;
  state?: string | null;
  details?: Record<string, unknown>;
}

export class TrainingError extends Error {
  status: number;
  code: string;
  retryAfter: number | null;
  state: string | null;
  details: Record<string, unknown>;
  constructor(message: string, options: TrainingErrorOptions = {}) {
    super(message);
    this.name = "TrainingError";
    this.status = options.status ?? 409;
    this.code = options.code ?? "training_conflict";
    this.retryAfter = options.retryAfter ?? null;
    this.state = options.state ?? null;
    this.details = options.details ?? {};
  }
}

export function trainingErrorBody(error: TrainingError): Record<string, unknown> {
  return {
    error: error.message,
    code: error.code,
    ...(error.retryAfter !== null ? { retry_after: error.retryAfter } : {}),
    ...(error.state !== null ? { state: error.state } : {}),
    ...error.details,
  };
}

export interface TrainingEditInput {
  op?: "replace" | "insert_after" | "insert_before";
  old_text?: string;
  new_text?: string;
  anchor?: string;
  text?: string;
}

export interface TrainingEdit {
  op: "replace";
  old_text: string;
  new_text: string;
}

interface StoredEdit {
  old_text: string;
  new_text: string;
  prefix: string;
  suffix: string;
  line_boundary: boolean;
}

export interface TrainingAssessmentInput {
  review_id?: string;
  target_review_id?: string;
  status?: string;
  evidence?: string | null;
}

export interface SubmitReviewOptions {
  expectedRevision?: string | null;
}

export interface UndoReviewOptions {
  expectedRevision?: string | null;
}

export interface TrainingAssessment {
  id?: string;
  target_review_id: string;
  status: TrainingAssessmentStatus;
  evidence: string | null;
  created_at?: string;
}

interface NormalizedReview {
  actor: string;
  acceptance: TrainingAcceptance;
  observation: string;
  rationale: string;
  evidence: string | null;
  missing_evidence: string | null;
  decision: TrainingDecision;
  expected_revision: string | null;
  edits: TrainingEdit[];
  assessments: TrainingAssessment[];
}

interface ReviewRow {
  rowid: number;
  id: string;
  task_id: string;
  actor: string;
  acceptance: string;
  observation: string;
  rationale: string;
  evidence: string | null;
  missing_evidence: string | null;
  decision: string;
  request_hash: string;
  setting_revision: number;
  instruction_revision: string | null;
  before_revision: string | null;
  after_revision: string | null;
  publication_status: string;
  edits_json: string | null;
  created_at: string;
}

interface PublicationRow {
  id: string;
  kind: string;
  review_id: string;
  undo_id: string | null;
  status: string;
  before_revision: string;
  after_revision: string;
  target_content: string | null;
  observed_revision: string | null;
  conflict_reason: string | null;
  last_error: string | null;
  created_at: string;
  completed_at: string | null;
}

interface UndoRow {
  id: string;
  review_id: string;
  actor: string;
  status: string;
  before_revision: string;
  after_revision: string;
  created_at: string;
  completed_at: string | null;
  conflict_reason: string | null;
}

interface AssessmentRow {
  id: string;
  review_id: string;
  target_review_id: string;
  status: string;
  evidence: string | null;
  created_at: string;
}

export interface PublicationSummary {
  id: string;
  kind: string;
  review_id: string;
  undo_id: string | null;
  status: string;
  before_revision: string;
  after_revision: string;
  observed_revision: string | null;
  conflict_reason: string | null;
  last_error: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface UndoSummary {
  id: string;
  review_id: string;
  actor: string;
  status: string;
  before_revision: string;
  after_revision: string;
  created_at: string;
  completed_at: string | null;
  conflict_reason: string | null;
  publication: PublicationSummary | null;
}

export interface ReviewSummary {
  id: string;
  task_id: string;
  actor: string;
  created_at: string;
  acceptance: string;
  observation: string;
  rationale: string;
  evidence: string | null;
  missing_evidence: string | null;
  decision: string;
  instruction_revision: string | null;
  setting_revision: number;
  before_revision: string | null;
  after_revision: string | null;
  publication_status: string;
  edit_count: number;
  undone: boolean;
  undone_at: string | null;
}

export interface ReviewDetail extends ReviewSummary {
  edits: TrainingEdit[];
  publication: PublicationSummary | null;
  undos: UndoSummary[];
  undo: UndoSummary | null;
  assessments: TrainingAssessment[];
  follow_up_assessments: Array<TrainingAssessment & { review_id: string; task_id: string | null }>;
  can_undo: boolean;
}

export interface TrainingSummary {
  enabled: boolean;
  revision: number;
  updated_at: string;
  review_count: number;
  changed_count: number;
  no_change_count: number;
  reverted_count: number;
  last_improvement_at: string | null;
  pending_count: number;
  pending_reviews: PendingReview[];
  unresolved_publication_count: number;
  unresolved_publications: PublicationSummary[];
}

export interface PendingReview {
  task_id: string;
  awaiting_since: string;
  setting_revision: number;
  instruction_revision: string | null;
  task_created_at: string | null;
  task_finished_at: string | null;
}

export interface HistoryPage {
  items: ReviewSummary[];
  next_cursor: string | null;
  total: number;
}

export interface UndoResult {
  review: ReviewDetail;
  undo: UndoSummary;
  revision: string;
  publication_status: string;
  replayed: boolean;
}

export interface RecoveryResult {
  published: number;
  unapplied: number;
  conflicts: number;
  still_pending: number;
}

export interface TrainingServiceDeps {
  readDocumentContent?: typeof defaultReadDocumentContent;
  writeDocumentAtomic?: typeof defaultWriteDocumentAtomic;
  withDocumentLock?: typeof defaultWithDocumentLock;
}

const trainingLocks = new WeakMap<object, Promise<unknown>>();

async function withTrainingLock<T>(db: DatabaseSync, fn: () => Promise<T> | T): Promise<T> {
  const previous = trainingLocks.get(db) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(fn);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  const guard = settled.finally(() => {
    if (trainingLocks.get(db) === guard) trainingLocks.delete(db);
  });
  trainingLocks.set(db, guard);
  return run;
}

function nowIso(): string {
  return new Date().toISOString();
}

function newReviewId(): string {
  return `trv_${randomBytes(12).toString("hex")}`;
}

function newUndoId(): string {
  return `tun_${randomBytes(12).toString("hex")}`;
}

function newAssessmentId(): string {
  return `tas_${randomBytes(12).toString("hex")}`;
}

function newPublicationId(): string {
  return `tpub_${randomBytes(12).toString("hex")}`;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasControlCharacters(value: string, allowNewlines: boolean): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0) return true;
    if (code < 0x20) {
      if (allowNewlines && (code === 0x0a || code === 0x09 || code === 0x0d)) continue;
      return true;
    }
    if (code === 0x7f) return true;
  }
  return false;
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return haystack.length + 1;
  let count = 0;
  let index = 0;
  while (index <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, index);
    if (found < 0) break;
    count += 1;
    index = found + 1;
  }
  return count;
}

function normalizeEditLineEndings(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

function captureContext(text: string, start: number, length: number): { prefix: string; suffix: string } {
  const middle = text.slice(start, start + length);
  const lineStartAt = (index: number): number => text.lastIndexOf("\n", index - 1) + 1;
  const lineEndAt = (index: number): number => {
    const newline = text.indexOf("\n", index);
    return newline === -1 ? text.length : newline;
  };
  let contextStart = lineStartAt(start);
  const lastIncluded = length > 0 ? start + length - 1 : start;
  let contextEnd = lineEndAt(lastIncluded);
  if (contextEnd < start + length) contextEnd = start + length;

  const candidate = () => ({
    prefix: text.slice(contextStart, start),
    suffix: text.slice(start + length, contextEnd),
  });
  const unique = (value: { prefix: string; suffix: string }): boolean =>
    countOccurrences(text, value.prefix + middle + value.suffix) === 1;

  let result = candidate();
  if (unique(result)) return result;
  let expandPrevious = true;
  while (contextStart > 0 || contextEnd < text.length) {
    if ((expandPrevious && contextStart > 0) || contextEnd >= text.length) {
      contextStart = lineStartAt(contextStart - 1);
    } else {
      const nextStart = contextEnd + 1;
      const nextNewline = nextStart <= text.length ? text.indexOf("\n", nextStart) : -1;
      contextEnd = nextNewline === -1 ? text.length : nextNewline;
    }
    expandPrevious = !expandPrevious;
    result = candidate();
    if (unique(result)) return result;
  }
  return candidate();
}

function parseStoredEdits(raw: string | null): StoredEdit[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const edits: StoredEdit[] = [];
    for (const item of parsed) {
      if (!isPlainObject(item)) return [];
      const oldText = item.old_text;
      const newText = item.new_text;
      if (typeof oldText !== "string" || typeof newText !== "string") return [];
      edits.push({
        old_text: oldText,
        new_text: newText,
        prefix: typeof item.prefix === "string" ? item.prefix : "",
        suffix: typeof item.suffix === "string" ? item.suffix : "",
        line_boundary: item.line_boundary === true,
      });
    }
    return edits;
  } catch {
    return [];
  }
}

function publicEdits(stored: StoredEdit[]): TrainingEdit[] {
  return stored.map((edit) => ({
    op: "replace",
    old_text: edit.old_text,
    new_text: edit.new_text,
  }));
}

function encodeCursor(createdAt: string, rowid: number): string {
  return Buffer.from(JSON.stringify([createdAt, rowid]), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): { created_at: string; rowid: number } {
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 2 ||
      typeof parsed[0] !== "string" ||
      !Number.isSafeInteger(parsed[1])
    ) {
      throw new Error("invalid cursor");
    }
    return { created_at: parsed[0], rowid: parsed[1] };
  } catch {
    throw new TrainingError("invalid history cursor", { status: 400, code: "invalid_cursor" });
  }
}

export class TrainingService {
  private readonly store: TaskStore;
  private readonly db: DatabaseSync;
  private readonly config: AppConfig;
  private readonly lessons: LessonStore;
  private readonly logger: Logger | null;
  private readonly readDocumentContent: typeof defaultReadDocumentContent;
  private readonly writeDocumentAtomic: typeof defaultWriteDocumentAtomic;
  private readonly withDocumentLock: typeof defaultWithDocumentLock;

  constructor(options: {
    db: TaskStore;
    config: AppConfig;
    lessons: LessonStore;
    logger?: Logger;
    deps?: TrainingServiceDeps;
  }) {
    this.store = options.db;
    this.db = options.db.db;
    this.config = options.config;
    this.lessons = options.lessons;
    this.logger = options.logger ?? null;
    this.readDocumentContent = options.deps?.readDocumentContent ?? defaultReadDocumentContent;
    this.writeDocumentAtomic = options.deps?.writeDocumentAtomic ?? defaultWriteDocumentAtomic;
    this.withDocumentLock = options.deps?.withDocumentLock ?? defaultWithDocumentLock;
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    }
  }

  private agentFilePath(): string {
    const spec = getDocumentSpec(this.config, "agents-md");
    if (!spec) throw new Error("agents-md document spec is missing");
    return spec.filePath;
  }

  private liveRevision(content: string | null): string {
    return documentRevision(content ?? "");
  }

  private assertLifecycleWritable(): void {
    const snapshot = this.store.getLifecycle();
    if (snapshot.state === "ready") return;
    throw new TrainingError(
      snapshot.state === "draining"
        ? "member is draining; retry later"
        : "member is not accepting training changes",
      {
        status: 409,
        code:
          snapshot.state === "draining"
            ? "member_draining"
            : snapshot.state === "held"
              ? "member_held"
              : "member_retired",
        retryAfter: 5,
        state: snapshot.state,
      },
    );
  }

  private checkSecrets(value: string, field: string): void {
    if (redactSecrets(value, this.config) !== value) {
      throw new TrainingError(`Remove credentials from ${field}`, {
        status: 400,
        code: "secret_detected",
      });
    }
  }

  private cleanText(
    value: unknown,
    field: string,
    max: number,
    options: { required?: boolean; singleLine?: boolean } = {},
  ): string | null {
    if (value === undefined || value === null) {
      if (options.required) {
        throw new TrainingError(`${field} is required`, { status: 400, code: "invalid_request" });
      }
      return null;
    }
    if (typeof value !== "string" || !isValidUtf8Text(value)) {
      throw new TrainingError(`${field} must be valid UTF-8 text`, { status: 400, code: "invalid_request" });
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      if (options.required) {
        throw new TrainingError(`${field} is required`, { status: 400, code: "invalid_request" });
      }
      return null;
    }
    if (hasControlCharacters(trimmed, !options.singleLine)) {
      throw new TrainingError(`${field} contains unsupported control characters`, {
        status: 400,
        code: "invalid_request",
      });
    }
    if (trimmed.length > max) {
      throw new TrainingError(`${field} exceeds ${max} characters`, {
        status: 400,
        code: "input_too_large",
      });
    }
    this.checkSecrets(trimmed, field);
    return trimmed;
  }

  private cleanEditText(value: unknown, field: string, allowEmpty: boolean): string {
    if (typeof value !== "string" || !isValidUtf8Text(value)) {
      throw new TrainingError(`${field} must be valid UTF-8 text`, { status: 400, code: "invalid_edit" });
    }
    if (value.includes("\u0000")) {
      throw new TrainingError(`${field} must not contain NUL bytes`, { status: 400, code: "invalid_edit" });
    }
    if (!allowEmpty && value.length === 0) {
      throw new TrainingError(`${field} must not be empty`, { status: 400, code: "invalid_edit" });
    }
    if (Buffer.byteLength(value, "utf8") > MAX_EDIT_BYTES) {
      throw new TrainingError(`${field} exceeds 64 KiB edit bound`, {
        status: 413,
        code: "input_too_large",
      });
    }
    if (RESERVED_MARKERS.some((marker) => value.includes(marker))) {
      throw new TrainingError("edits must not modify protected pointer lines or lesson markers", {
        status: 400,
        code: "protected_content",
      });
    }
    this.checkSecrets(value, field);
    return value;
  }

  private normalizeEdits(raw: unknown): TrainingEdit[] {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_TRAINING_EDITS) {
      throw new TrainingError(`edits must contain between 1 and ${MAX_TRAINING_EDITS} precise edits`, {
        status: 400,
        code: "invalid_edit",
      });
    }
    const edits: TrainingEdit[] = [];
    let totalBytes = 0;
    for (const item of raw) {
      if (!isPlainObject(item)) {
        throw new TrainingError("each edit must be an object", { status: 400, code: "invalid_edit" });
      }
      const rawOp = item.op === undefined ? "replace" : item.op;
      if (rawOp !== "replace" && rawOp !== "insert_after" && rawOp !== "insert_before") {
        throw new TrainingError("edit op must be replace, insert_after, or insert_before", {
          status: 400,
          code: "invalid_edit",
        });
      }
      let oldText: string;
      let newText: string;
      if (rawOp === "replace") {
        oldText = this.cleanEditText(item.old_text, "old_text", false);
        newText = this.cleanEditText(item.new_text, "new_text", true);
        if (oldText.trim().length === 0) {
          throw new TrainingError("old_text must contain non-whitespace context", {
            status: 400,
            code: "invalid_edit",
          });
        }
        if (oldText === newText) {
          throw new TrainingError("edit must change the role text", {
            status: 400,
            code: "no_op_edit",
          });
        }
      } else {
        const anchor = this.cleanEditText(item.anchor, "anchor", false);
        const text = this.cleanEditText(item.text, "text", false);
        oldText = anchor;
        newText = rawOp === "insert_after" ? anchor + text : text + anchor;
      }
      totalBytes += Buffer.byteLength(oldText, "utf8") + Buffer.byteLength(newText, "utf8");
      if (totalBytes > MAX_DOCUMENT_BYTES) {
        throw new TrainingError("edits exceed document size bound", {
          status: 413,
          code: "input_too_large",
        });
      }
      edits.push({ op: "replace", old_text: oldText, new_text: newText });
    }
    return edits;
  }

  private normalizeAssessments(raw: unknown): TrainingAssessment[] {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.length > MAX_TRAINING_ASSESSMENTS) {
      throw new TrainingError(`assessments must be an array of up to ${MAX_TRAINING_ASSESSMENTS} entries`, {
        status: 400,
        code: "invalid_assessment",
      });
    }
    const assessments: TrainingAssessment[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (!isPlainObject(item)) {
        throw new TrainingError("each assessment must be an object", {
          status: 400,
          code: "invalid_assessment",
        });
      }
      const rawId = item.review_id ?? item.target_review_id;
      if (typeof rawId !== "string" || rawId.trim().length === 0 || rawId.length > 128) {
        throw new TrainingError("assessment review_id is required", {
          status: 400,
          code: "invalid_assessment",
        });
      }
      const targetId = rawId.trim();
      if (seen.has(targetId)) {
        throw new TrainingError("duplicate assessment target", {
          status: 400,
          code: "invalid_assessment",
        });
      }
      seen.add(targetId);
      if (
        typeof item.status !== "string" ||
        !(TRAINING_ASSESSMENT_STATUSES as readonly string[]).includes(item.status)
      ) {
        throw new TrainingError("assessment status must be followed, missed, or unverifiable", {
          status: 400,
          code: "invalid_assessment",
        });
      }
      const evidence = this.cleanText(item.evidence, "assessment evidence", MAX_EVIDENCE, {
        required: false,
      });
      assessments.push({
        target_review_id: targetId,
        status: item.status as TrainingAssessmentStatus,
        evidence,
      });
    }
    return assessments;
  }

  private normalizeExpectedRevision(raw: unknown, required: boolean): string | null {
    if (raw === undefined || raw === null) {
      if (required) {
        throw new TrainingError("an exact current revision is required", {
          status: 400,
          code: "revision_required",
        });
      }
      return null;
    }
    if (typeof raw !== "string") {
      throw new TrainingError("revision must be a string", {
        status: 400,
        code: "invalid_revision",
      });
    }
    let text = raw.trim();
    if (text.length === 0 || text === "*") {
      if (required) {
        throw new TrainingError("a concrete current revision is required", {
          status: 400,
          code: "revision_required",
        });
      }
      return null;
    }
    if (text.startsWith("W/")) {
      throw new TrainingError("weak revisions are not accepted for training mutations", {
        status: 400,
        code: "weak_revision",
      });
    }
    if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
      text = text.slice(1, -1);
    }
    if (text.length === 0 || text.length > 256 || /\s/.test(text)) {
      throw new TrainingError("revision must be a concrete entity tag", {
        status: 400,
        code: "invalid_revision",
      });
    }
    return text;
  }

  private normalizeReviewRequest(
    input: unknown,
    options: SubmitReviewOptions,
  ): NormalizedReview {
    if (!isPlainObject(input)) {
      throw new TrainingError("request body must be a JSON object", {
        status: 400,
        code: "invalid_request",
      });
    }
    const actor = this.cleanText(input.actor, "actor", MAX_ACTOR, {
      required: true,
      singleLine: true,
    }) as string;
    if (
      typeof input.acceptance !== "string" ||
      !(TRAINING_ACCEPTANCE as readonly string[]).includes(input.acceptance)
    ) {
      throw new TrainingError("acceptance must be accepted, rejected, or blocked", {
        status: 400,
        code: "invalid_request",
      });
    }
    const acceptance = input.acceptance as TrainingAcceptance;
    const observation = this.cleanText(input.observation, "observation", MAX_OBSERVATION, {
      required: true,
    }) as string;
    const rationale = this.cleanText(input.rationale, "rationale", MAX_RATIONALE, {
      required: true,
    }) as string;
    const evidence = this.cleanText(input.evidence, "evidence", MAX_EVIDENCE, {
      required: false,
    });
    const missingEvidence = this.cleanText(
      input.missing_evidence,
      "missing_evidence",
      MAX_OBSERVATION,
      { required: false },
    );
    if (evidence === null && missingEvidence === null) {
      throw new TrainingError("evidence or an explicit missing_evidence explanation is required", {
        status: 400,
        code: "evidence_required",
      });
    }
    if (input.decision !== "changed" && input.decision !== "no_change") {
      throw new TrainingError("decision must be changed or no_change", {
        status: 400,
        code: "invalid_request",
      });
    }
    const decision = input.decision as TrainingDecision;
    let edits: TrainingEdit[] = [];
    let expectedRevision: string | null = null;
    if (decision === "changed") {
      edits = this.normalizeEdits(input.edits);
      expectedRevision = this.normalizeExpectedRevision(
        options.expectedRevision ?? input.expected_revision,
        true,
      );
    } else if (input.edits !== undefined && input.edits !== null) {
      if (!Array.isArray(input.edits) || input.edits.length > 0) {
        throw new TrainingError("no_change reviews must not include edits", {
          status: 400,
          code: "invalid_request",
        });
      }
    }
    const assessments = this.normalizeAssessments(input.assessments);
    return {
      actor,
      acceptance,
      observation,
      rationale,
      evidence,
      missing_evidence: missingEvidence,
      decision,
      expected_revision: expectedRevision,
      edits,
      assessments,
    };
  }

  private requestHash(taskId: string, request: NormalizedReview): string {
    const payload = {
      task_id: taskId,
      actor: request.actor,
      acceptance: request.acceptance,
      observation: request.observation,
      rationale: request.rationale,
      evidence: request.evidence,
      missing_evidence: request.missing_evidence,
      decision: request.decision,
      expected_revision: request.expected_revision,
      edits: request.edits,
      assessments: request.assessments.map((assessment) => ({
        target_review_id: assessment.target_review_id,
        status: assessment.status,
        evidence: assessment.evidence,
      })),
    };
    return createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex");
  }

  private getReviewRow(id: string): ReviewRow | null {
    const row = this.db
      .prepare("SELECT rowid, * FROM training_reviews WHERE id = ?")
      .get(id) as unknown as ReviewRow | undefined;
    return row ?? null;
  }

  private getReviewByTask(taskId: string): ReviewRow | null {
    const row = this.db
      .prepare("SELECT rowid, * FROM training_reviews WHERE task_id = ?")
      .get(taskId) as unknown as ReviewRow | undefined;
    return row ?? null;
  }

  private getPublicationRow(id: string): PublicationRow | null {
    const row = this.db
      .prepare("SELECT * FROM training_publications WHERE id = ?")
      .get(id) as unknown as PublicationRow | undefined;
    return row ?? null;
  }

  private getUndoRow(id: string): UndoRow | null {
    const row = this.db
      .prepare("SELECT * FROM training_undo_events WHERE id = ?")
      .get(id) as unknown as UndoRow | undefined;
    return row ?? null;
  }

  private getUndoByReview(reviewId: string): UndoRow | null {
    const row = this.db
      .prepare("SELECT * FROM training_undo_events WHERE review_id = ?")
      .get(reviewId) as unknown as UndoRow | undefined;
    return row ?? null;
  }

  private publicationSummary(row: PublicationRow): PublicationSummary {
    return {
      id: row.id,
      kind: row.kind,
      review_id: row.review_id,
      undo_id: row.undo_id,
      status: row.status,
      before_revision: row.before_revision,
      after_revision: row.after_revision,
      observed_revision: row.observed_revision,
      conflict_reason: row.conflict_reason,
      last_error: row.last_error,
      created_at: row.created_at,
      completed_at: row.completed_at,
    };
  }

  private undoSummary(row: UndoRow): UndoSummary {
    const publication = this.db
      .prepare(
        "SELECT * FROM training_publications WHERE undo_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
      .get(row.id) as unknown as PublicationRow | undefined;
    return {
      id: row.id,
      review_id: row.review_id,
      actor: row.actor,
      status: row.status,
      before_revision: row.before_revision,
      after_revision: row.after_revision,
      created_at: row.created_at,
      completed_at: row.completed_at,
      conflict_reason: row.conflict_reason,
      publication: publication ? this.publicationSummary(publication) : null,
    };
  }

  private publishedUndoForReview(reviewId: string): UndoRow | null {
    const row = this.db
      .prepare(
        "SELECT * FROM training_undo_events WHERE review_id = ? AND status = 'published' ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
      .get(reviewId) as unknown as UndoRow | undefined;
    return row ?? null;
  }

  private reviewSummary(row: ReviewRow): ReviewSummary {
    const stored = parseStoredEdits(row.edits_json);
    const undo = this.publishedUndoForReview(row.id);
    return {
      id: row.id,
      task_id: row.task_id,
      actor: row.actor,
      created_at: row.created_at,
      acceptance: row.acceptance,
      observation: row.observation,
      rationale: row.rationale,
      evidence: row.evidence,
      missing_evidence: row.missing_evidence,
      decision: row.decision,
      instruction_revision: row.instruction_revision,
      setting_revision: Number(row.setting_revision),
      before_revision: row.before_revision,
      after_revision: row.after_revision,
      publication_status: row.publication_status,
      edit_count: stored.length,
      undone: undo !== null,
      undone_at: undo?.completed_at ?? undo?.created_at ?? null,
    };
  }

  private buildDetail(row: ReviewRow): ReviewDetail {
    const summary = this.reviewSummary(row);
    const stored = parseStoredEdits(row.edits_json);
    const publication = this.db
      .prepare(
        "SELECT * FROM training_publications WHERE review_id = ? AND kind = 'review_edit' ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
      .get(row.id) as unknown as PublicationRow | undefined;
    const undoRows = this.db
      .prepare("SELECT * FROM training_undo_events WHERE review_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(row.id) as unknown as UndoRow[];
    const undos = undoRows.map((undo) => this.undoSummary(undo));
    const assessments = this.db
      .prepare("SELECT * FROM training_assessments WHERE review_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(row.id) as unknown as AssessmentRow[];
    const followUps = this.db
      .prepare(
        `SELECT a.*, r.task_id AS task_id
         FROM training_assessments a
         LEFT JOIN training_reviews r ON r.id = a.review_id
         WHERE a.target_review_id = ?
         ORDER BY a.created_at ASC, a.rowid ASC`,
      )
      .all(row.id) as unknown as Array<AssessmentRow & { task_id: string | null }>;
    const mapAssessment = (row: AssessmentRow): TrainingAssessment => ({
      id: row.id,
      target_review_id: row.target_review_id,
      status: row.status as TrainingAssessmentStatus,
      evidence: row.evidence,
      created_at: row.created_at,
    });
    return {
      ...summary,
      edits: publicEdits(stored),
      publication: publication ? this.publicationSummary(publication) : null,
      undos,
      undo: undos.length > 0 ? undos[undos.length - 1] : null,
      assessments: assessments.map(mapAssessment),
      follow_up_assessments: followUps.map((row) => ({
        ...mapAssessment(row),
        review_id: row.review_id,
        task_id: row.task_id ?? null,
      })),
      can_undo:
        row.decision === "changed" &&
        row.publication_status === "published" &&
        undos.length === 0,
    };
  }

  private assertExpectedRevision(expected: string | null, actual: string): void {
    if (expected === null) {
      throw new TrainingError("an exact current revision is required", {
        status: 400,
        code: "revision_required",
      });
    }
    if (expected !== actual) {
      throw new TrainingError("document revision changed", {
        status: 412,
        code: "revision_mismatch",
        details: { current_revision: actual, revision: actual },
      });
    }
  }

  private assertTaskEligible(task: TaskRecord, setting: TrainingSetting): void {
    if (!setting.enabled) {
      throw new TrainingError("training is disabled for this member", {
        status: 409,
        code: "training_disabled",
      });
    }
    if (task.status !== "done") {
      throw new TrainingError("task is not completed", {
        status: 409,
        code: "task_not_eligible",
      });
    }
    if (!task.training_eligible) {
      throw new TrainingError("task is not eligible for training review", {
        status: 409,
        code: "task_not_eligible",
      });
    }
    if (task.training_setting_revision !== setting.revision) {
      throw new TrainingError("task belongs to an earlier training setting revision", {
        status: 409,
        code: "training_setting_stale",
        details: { current_revision: setting.revision, task_revision: task.training_setting_revision },
      });
    }
  }

  private validateAssessments(assessments: TrainingAssessment[], currentTask: TaskRecord): void {
    for (const assessment of assessments) {
      const target = this.getReviewRow(assessment.target_review_id);
      if (!target) {
        throw new TrainingError("assessment references an unknown or cross-bot review", {
          status: 400,
          code: "invalid_assessment",
        });
      }
      if (target.task_id === currentTask.id) {
        throw new TrainingError("assessment must reference an earlier task's correction", {
          status: 400,
          code: "invalid_assessment",
        });
      }
      if (target.decision !== "changed") {
        throw new TrainingError("only changed reviews can be assessed", {
          status: 400,
          code: "invalid_assessment",
        });
      }
      if (target.publication_status !== "published") {
        throw new TrainingError("assessment reference has no published correction", {
          status: 400,
          code: "invalid_assessment",
        });
      }
      if (this.getUndoByReview(target.id)) {
        throw new TrainingError("assessment reference was reversed", {
          status: 400,
          code: "invalid_assessment",
        });
      }
      const targetTask = this.store.getTask(target.task_id);
      if (targetTask && targetTask.created_at > currentTask.created_at) {
        throw new TrainingError("assessment references a later task", {
          status: 400,
          code: "stale_assessment",
        });
      }
    }
  }

  private applyStoredEdits(
    role: string,
    edits: Array<{ old_text: string; new_text: string }>,
  ): { role: string; stored: StoredEdit[] } {
    let current = role;
    const stored: StoredEdit[] = [];
    for (const edit of edits) {
      let oldText = normalizeEditLineEndings(edit.old_text);
      let replacement = normalizeEditLineEndings(edit.new_text);
      let matches = countOccurrences(current, oldText);
      if (matches === 0 && oldText.endsWith("\n")) {
        const trimmed = oldText.replace(/\n+$/, "");
        if (trimmed.length > 0 && countOccurrences(current, trimmed) === 1) {
          oldText = trimmed;
          matches = 1;
        }
      }
      if (matches === 0) {
        throw new TrainingError("edit context was not found in the live role", {
          status: 409,
          code: "edit_context_missing",
        });
      }
      if (matches > 1) {
        throw new TrainingError("edit context is ambiguous in the live role", {
          status: 409,
          code: "edit_ambiguous",
        });
      }
      let first = current.indexOf(oldText);
      const tailLength = oldText.length;
      let updated =
        current.slice(0, first) + replacement + current.slice(first + tailLength);
      const canonicalNext = updated.replace(/\n+$/, "");
      if (updated !== canonicalNext) {
        const trimmedReplacement = replacement.replace(/\n+$/, "");
        if (trimmedReplacement !== replacement) {
          const candidate =
            current.slice(0, first) + trimmedReplacement + current.slice(first + tailLength);
          if (candidate === canonicalNext) {
            replacement = trimmedReplacement;
            updated = candidate;
          }
        }
        if (updated !== canonicalNext) {
          let extendedFirst = first;
          let extendedOld = oldText;
          while (extendedFirst > 0 && current[extendedFirst - 1] === "\n") {
            extendedFirst -= 1;
            extendedOld = `\n${extendedOld}`;
            const candidate =
              current.slice(0, extendedFirst) +
              replacement +
              current.slice(extendedFirst + extendedOld.length);
            if (candidate === canonicalNext) {
              first = extendedFirst;
              oldText = extendedOld;
              updated = candidate;
              break;
            }
          }
        }
        if (updated !== canonicalNext) {
          throw new TrainingError("edit does not survive canonical role normalization", {
            status: 400,
            code: "unsafe_edit",
          });
        }
      }
      const context = captureContext(canonicalNext, first, replacement.length);
      stored.push({
        old_text: oldText,
        new_text: replacement,
        prefix: context.prefix,
        suffix: context.suffix,
        line_boundary: true,
      });
      current = canonicalNext;
    }
    return { role: current, stored };
  }

  private reverseStoredEdits(role: string, edits: StoredEdit[]): string {
    let current = role;
    for (let index = edits.length - 1; index >= 0; index -= 1) {
      const edit = edits[index];
      const needle = edit.prefix + edit.new_text + edit.suffix;
      if (needle.length === 0 || countOccurrences(current, needle) !== 1) {
        throw new TrainingError("undo conflicts with later edits to the role", {
          status: 409,
          code: "undo_conflict",
        });
      }
      const found = current.indexOf(needle);
      const needleEnd = found + needle.length;
      if (edit.line_boundary) {
        const startOk = found === 0 || current[found - 1] === "\n" || needle.startsWith("\n");
        const endOk =
          needleEnd === current.length ||
          current[needleEnd] === "\n" ||
          needle.endsWith("\n");
        if (!startOk || !endOk) {
          throw new TrainingError("undo conflicts with later edits to the role", {
            status: 409,
            code: "undo_conflict",
          });
        }
      }
      const middleStart = found + edit.prefix.length;
      const middleEnd = middleStart + edit.new_text.length;
      if (current.slice(middleStart, middleEnd) !== edit.new_text) {
        throw new TrainingError("undo conflicts with later edits to the role", {
          status: 409,
          code: "undo_conflict",
        });
      }
      current = current.slice(0, middleStart) + edit.old_text + current.slice(middleEnd);
    }
    return current;
  }

  private computeReviewTarget(
    liveContent: string,
    review: ReviewRow,
  ): { ok: true; content: string; revision: string } | { ok: false; reason: string } {
    const normalized = normalizeRoleText(liveContent, [], true);
    if (!normalized.ok) return { ok: false, reason: normalized.error };
    if (normalized.role.trim().length === 0) return { ok: false, reason: "role is empty" };
    const stored = parseStoredEdits(review.edits_json);
    if (stored.length === 0) return { ok: false, reason: "review edits are missing" };
    try {
      const applied = this.applyStoredEdits(normalized.role, stored);
      const rendered = renderEffectiveAgentsMd(applied.role, this.lessons.criticalRules(), false);
      if (!rendered.ok) return { ok: false, reason: rendered.error };
      return { ok: true, content: rendered.content, revision: rendered.revision };
    } catch (error) {
      return { ok: false, reason: errorMessage(error) };
    }
  }

  private computeUndoTarget(
    liveContent: string,
    review: ReviewRow,
  ): { ok: true; content: string; revision: string } | { ok: false; reason: string } {
    const normalized = normalizeRoleText(liveContent, [], true);
    if (!normalized.ok) return { ok: false, reason: normalized.error };
    const stored = parseStoredEdits(review.edits_json);
    if (stored.length === 0) return { ok: false, reason: "review edits are missing" };
    try {
      const reversed = this.reverseStoredEdits(normalized.role, stored);
      const rendered = renderEffectiveAgentsMd(reversed, this.lessons.criticalRules(), false);
      if (!rendered.ok) return { ok: false, reason: rendered.error };
      return { ok: true, content: rendered.content, revision: rendered.revision };
    } catch (error) {
      return { ok: false, reason: errorMessage(error) };
    }
  }

  private markPublicationPublished(publicationId: string, actualRevision: string): void {
    this.transaction(() => {
      const publication = this.getPublicationRow(publicationId);
      if (!publication) throw new Error("publication journal entry is missing");
      const now = nowIso();
      this.db
        .prepare(
          `UPDATE training_publications
           SET status = 'published', after_revision = ?, target_content = NULL,
               observed_revision = NULL, conflict_reason = NULL, last_error = NULL,
               completed_at = COALESCE(completed_at, ?, ?)
           WHERE id = ?`,
        )
        .run(actualRevision, publication.completed_at, now, publicationId);
      if (publication.kind === "review_edit") {
        this.db
          .prepare(
            `UPDATE training_reviews
             SET publication_status = 'published', after_revision = ?
             WHERE id = ?`,
          )
          .run(actualRevision, publication.review_id);
      } else if (publication.undo_id) {
        this.db
          .prepare(
            `UPDATE training_undo_events
             SET status = 'published', after_revision = ?,
                 completed_at = COALESCE(completed_at, ?), conflict_reason = NULL
             WHERE id = ?`,
          )
          .run(actualRevision, now, publication.undo_id);
      }
    });
  }

  private markPublicationUnapplied(publicationId: string, reason: string): void {
    this.transaction(() => {
      const publication = this.getPublicationRow(publicationId);
      if (!publication) throw new Error("publication journal entry is missing");
      const now = nowIso();
      this.db
        .prepare(
          `UPDATE training_publications
           SET status = 'unapplied', conflict_reason = ?, target_content = NULL,
               last_error = NULL, completed_at = COALESCE(completed_at, ?)
           WHERE id = ?`,
        )
        .run(reason, now, publicationId);
      if (publication.kind === "review_edit") {
        this.db
          .prepare("UPDATE training_reviews SET publication_status = 'unapplied' WHERE id = ?")
          .run(publication.review_id);
      }
    });
  }

  private markPublicationConflict(publicationId: string, observedRevision: string, reason: string): void {
    this.transaction(() => {
      const publication = this.getPublicationRow(publicationId);
      if (!publication) throw new Error("publication journal entry is missing");
      const now = nowIso();
      this.db
        .prepare(
          `UPDATE training_publications
           SET status = 'conflict', observed_revision = ?, conflict_reason = ?,
               last_error = NULL, completed_at = COALESCE(completed_at, ?)
           WHERE id = ?`,
        )
        .run(observedRevision, reason, now, publicationId);
      if (publication.kind === "review_edit") {
        this.db
          .prepare("UPDATE training_reviews SET publication_status = 'conflict' WHERE id = ?")
          .run(publication.review_id);
      } else if (publication.undo_id) {
        this.db
          .prepare(
            `UPDATE training_undo_events
             SET status = 'conflict', conflict_reason = ?,
                 completed_at = COALESCE(completed_at, ?)
             WHERE id = ?`,
          )
          .run(reason, now, publication.undo_id);
      }
    });
  }

  private updatePendingTarget(publicationId: string, content: string, revision: string): void {
    this.db
      .prepare(
        `UPDATE training_publications
         SET target_content = ?, after_revision = ?, last_error = NULL
         WHERE id = ? AND status = 'pending'`,
      )
      .run(content, revision, publicationId);
  }

  private completePublication(
    publication: PublicationRow,
    filePath: string,
    targetContent: string,
    expectedBefore: string,
    expectedAfter: string,
  ): void {
    const beforeContent = this.readDocumentContent(filePath);
    const beforeRevision = this.liveRevision(beforeContent);
    if (beforeRevision !== expectedBefore) {
      this.markPublicationConflict(
        publication.id,
        beforeRevision,
        "live document revision changed before publication",
      );
      throw new TrainingError("document revision changed before publication", {
        status: 412,
        code: "revision_mismatch",
        details: { current_revision: beforeRevision, revision: beforeRevision },
      });
    }
    try {
      this.writeDocumentAtomic(filePath, targetContent);
    } catch (error) {
      const message = redactSecrets(errorMessage(error), this.config);
      this.db
        .prepare("UPDATE training_publications SET last_error = ? WHERE id = ? AND status = 'pending'")
        .run(message, publication.id);
      throw new TrainingError("failed to publish role update", {
        status: 500,
        code: "publication_failed",
        details: { publication_status: "pending", review_id: publication.review_id },
      });
    }
    const afterContent = this.readDocumentContent(filePath);
    const actualRevision = this.liveRevision(afterContent);
    if (actualRevision !== expectedAfter) {
      this.markPublicationConflict(
        publication.id,
        actualRevision,
        "published document revision could not be verified",
      );
      throw new TrainingError("published document revision could not be verified", {
        status: 409,
        code: "publication_conflict",
        details: { observed_revision: actualRevision },
      });
    }
    this.markPublicationPublished(publication.id, actualRevision);
  }

  getSummary(): TrainingSummary {
    const setting = this.store.getTrainingSetting();
    const totals = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN decision = 'changed' THEN 1 ELSE 0 END) AS changed,
                SUM(CASE WHEN decision = 'no_change' THEN 1 ELSE 0 END) AS no_change
         FROM training_reviews`,
      )
      .get() as { total?: number; changed?: number; no_change?: number } | undefined;
    const reverted = this.db
      .prepare("SELECT COUNT(*) AS count FROM training_undo_events WHERE status = 'published'")
      .get() as { count?: number } | undefined;
    const lastImprovement = this.db
      .prepare(
        `SELECT MAX(created_at) AS at FROM training_reviews
         WHERE decision = 'changed' AND publication_status = 'published'`,
      )
      .get() as { at?: string | null } | undefined;
    const pending = this.listPendingReviews();
    const unresolved = this.listUnresolvedPublications();
    return {
      enabled: setting.enabled,
      revision: setting.revision,
      updated_at: setting.updated_at,
      review_count: Number(totals?.total ?? 0),
      changed_count: Number(totals?.changed ?? 0),
      no_change_count: Number(totals?.no_change ?? 0),
      reverted_count: Number(reverted?.count ?? 0),
      last_improvement_at: lastImprovement?.at ?? null,
      pending_count: pending.length,
      pending_reviews: pending,
      unresolved_publication_count: unresolved.length,
      unresolved_publications: unresolved,
    };
  }

  listPendingReviews(): PendingReview[] {
    const rows = this.db
      .prepare(
        `SELECT p.task_id AS task_id,
                p.created_at AS awaiting_since,
                p.setting_revision AS setting_revision,
                t.training_instruction_revision AS instruction_revision,
                t.created_at AS task_created_at,
                t.finished_at AS task_finished_at
         FROM training_pending p
         JOIN tasks t ON t.id = p.task_id
         CROSS JOIN training_settings s
         WHERE s.id = 1
           AND s.enabled = 1
           AND p.setting_revision = s.revision
           AND t.status = 'done'
           AND t.training_eligible = 1
           AND t.training_setting_revision = s.revision
         ORDER BY p.created_at ASC, p.rowid ASC`,
      )
      .all() as unknown as Array<{
        task_id: string;
        awaiting_since: string;
        setting_revision: number;
        instruction_revision: string | null;
        task_created_at: string | null;
        task_finished_at: string | null;
      }>;
    return rows.map((row) => ({
      task_id: row.task_id,
      awaiting_since: row.awaiting_since,
      setting_revision: Number(row.setting_revision),
      instruction_revision: row.instruction_revision,
      task_created_at: row.task_created_at,
      task_finished_at: row.task_finished_at,
    }));
  }

  listUnresolvedPublications(): PublicationSummary[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM training_publications
         WHERE status <> 'published'
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all() as unknown as PublicationRow[];
    return rows.map((row) => this.publicationSummary(row));
  }

  listHistory(options: { limit?: number; cursor?: string | null } = {}): HistoryPage {
    const limit = options.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new TrainingError("limit must be an integer between 1 and 100", {
        status: 400,
        code: "invalid_limit",
      });
    }
    const cursor = options.cursor
      ? decodeCursor(options.cursor)
      : null;
    const rows = cursor
      ? (this.db
          .prepare(
            `SELECT rowid, * FROM training_reviews
             WHERE created_at < ? OR (created_at = ? AND rowid < ?)
             ORDER BY created_at DESC, rowid DESC LIMIT ?`,
          )
          .all(cursor.created_at, cursor.created_at, cursor.rowid, limit + 1) as unknown as ReviewRow[])
      : (this.db
          .prepare("SELECT rowid, * FROM training_reviews ORDER BY created_at DESC, rowid DESC LIMIT ?")
          .all(limit + 1) as unknown as ReviewRow[]);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const totalRow = this.db
      .prepare("SELECT COUNT(*) AS count FROM training_reviews")
      .get() as { count?: number } | undefined;
    const last = page.length > 0 ? page[page.length - 1] : null;
    return {
      items: page.map((row) => this.reviewSummary(row)),
      next_cursor: hasMore && last ? encodeCursor(last.created_at, Number(last.rowid)) : null,
      total: Number(totalRow?.count ?? 0),
    };
  }

  getReview(id: string): ReviewDetail | null {
    if (typeof id !== "string" || id.length === 0) return null;
    const row = this.getReviewRow(id);
    return row ? this.buildDetail(row) : null;
  }

  async setEnabled(
    enabled: unknown,
    expectedRevision: number | null = null,
  ): Promise<TrainingSetting & { changed: boolean }> {
    if (typeof enabled !== "boolean") {
      throw new TrainingError("enabled must be a boolean", {
        status: 400,
        code: "invalid_request",
      });
    }
    if (
      expectedRevision !== null &&
      (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)
    ) {
      throw new TrainingError("expected revision must be a positive integer", {
        status: 400,
        code: "invalid_revision",
      });
    }
    return withTrainingLock(this.db, () => {
      this.assertLifecycleWritable();
      try {
        const result = this.store.updateTrainingEnabled(enabled, expectedRevision);
        return { ...result.setting, changed: result.changed };
      } catch (error) {
        const info = error as { code?: string; currentRevision?: number };
        if (info.code === "setting_revision_mismatch") {
          throw new TrainingError("training setting revision changed", {
            status: 412,
            code: "setting_revision_mismatch",
            details: { current_revision: info.currentRevision ?? null },
          });
        }
        throw error;
      }
    });
  }

  async submitReview(
    taskId: string,
    input: unknown,
    options: SubmitReviewOptions = {},
  ): Promise<ReviewDetail> {
    if (typeof taskId !== "string" || taskId.trim().length === 0 || taskId.length > 128) {
      throw new TrainingError("task id is required", { status: 400, code: "invalid_request" });
    }
    const request = this.normalizeReviewRequest(input, options);
    const hash = this.requestHash(taskId, request);
    return withTrainingLock(this.db, async () => {
      const existing = this.getReviewByTask(taskId);
      if (existing) {
        if (existing.request_hash !== hash) {
          throw new TrainingError("a different review already exists for this task", {
            status: 409,
            code: "review_conflict",
          });
        }
        return this.buildDetail(existing);
      }
      const task = this.store.getTask(taskId);
      if (!task) {
        throw new TrainingError("task not found", { status: 404, code: "task_not_found" });
      }
      this.assertLifecycleWritable();
      let setting = this.store.getTrainingSetting();
      this.assertTaskEligible(task, setting);
      this.validateAssessments(request.assessments, task);
      const filePath = this.agentFilePath();

      if (request.decision === "no_change") {
        return this.withDocumentLock(filePath, () => {
          const freshTask = this.store.getTask(taskId);
          if (!freshTask) {
            throw new TrainingError("task not found", { status: 404, code: "task_not_found" });
          }
          this.assertLifecycleWritable();
          setting = this.store.getTrainingSetting();
          this.assertTaskEligible(freshTask, setting);
          this.validateAssessments(request.assessments, freshTask);
          const reviewId = newReviewId();
          const createdAt = nowIso();
          this.transaction(() => {
            this.db
              .prepare(
                `INSERT INTO training_reviews
                   (id, task_id, actor, acceptance, observation, rationale, evidence,
                    missing_evidence, decision, request_hash, setting_revision,
                    instruction_revision, before_revision, after_revision,
                    publication_status, edits_json, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'no_change', ?, ?, ?, NULL, NULL,
                         'not_applicable', NULL, ?)`,
              )
              .run(
                reviewId,
                taskId,
                request.actor,
                request.acceptance,
                request.observation,
                request.rationale,
                request.evidence,
                request.missing_evidence,
                hash,
                setting.revision,
                freshTask.training_instruction_revision,
                createdAt,
              );
            this.insertAssessments(reviewId, request.assessments, createdAt);
            this.db.prepare("DELETE FROM training_pending WHERE task_id = ?").run(taskId);
          });
          return this.buildDetail(this.getReviewRow(reviewId)!);
        });
      }

      return this.withDocumentLock(filePath, async () => {
        const freshTask = this.store.getTask(taskId);
        if (!freshTask) {
          throw new TrainingError("task not found", { status: 404, code: "task_not_found" });
        }
        this.assertLifecycleWritable();
        setting = this.store.getTrainingSetting();
        this.assertTaskEligible(freshTask, setting);
        this.validateAssessments(request.assessments, freshTask);
        const liveContent = this.readDocumentContent(filePath);
        if (liveContent === null) {
          throw new TrainingError("member role document is missing", {
            status: 409,
            code: "role_missing",
          });
        }
        const beforeRevision = documentRevision(liveContent);
        this.assertExpectedRevision(request.expected_revision, beforeRevision);
        const normalized = normalizeRoleText(liveContent, [], true);
        if (!normalized.ok) {
          throw new TrainingError(normalized.error, { status: 400, code: "invalid_role" });
        }
        if (normalized.role.trim().length === 0) {
          throw new TrainingError("content must not be empty or contain only pointer lines", {
            status: 400,
            code: "empty_role",
          });
        }
        const applied = this.applyStoredEdits(normalized.role, request.edits);
        const rendered = renderEffectiveAgentsMd(
          applied.role,
          this.lessons.criticalRules(),
          false,
        );
        if (!rendered.ok) {
          throw new TrainingError(rendered.error, { status: 400, code: "invalid_role" });
        }
        if (rendered.content === liveContent || rendered.revision === beforeRevision) {
          throw new TrainingError("edit did not change the role", {
            status: 409,
            code: "edit_no_effect",
          });
        }
        const reviewId = newReviewId();
        const publicationId = newPublicationId();
        const createdAt = nowIso();
        this.transaction(() => {
          this.db
            .prepare(
              `INSERT INTO training_reviews
                 (id, task_id, actor, acceptance, observation, rationale, evidence,
                  missing_evidence, decision, request_hash, setting_revision,
                  instruction_revision, before_revision, after_revision,
                  publication_status, edits_json, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'changed', ?, ?, ?, ?, ?,
                       'pending', ?, ?)`,
            )
            .run(
              reviewId,
              taskId,
              request.actor,
              request.acceptance,
              request.observation,
              request.rationale,
              request.evidence,
              request.missing_evidence,
              hash,
              setting.revision,
              freshTask.training_instruction_revision,
              beforeRevision,
              rendered.revision,
              JSON.stringify(applied.stored),
              createdAt,
            );
          this.insertPublication(
            publicationId,
            "review_edit",
            reviewId,
            null,
            beforeRevision,
            rendered.revision,
            rendered.content,
            createdAt,
          );
          this.insertAssessments(reviewId, request.assessments, createdAt);
          this.db.prepare("DELETE FROM training_pending WHERE task_id = ?").run(taskId);
        });
        const publication = this.getPublicationRow(publicationId)!;
        await this.completePublication(
          publication,
          filePath,
          rendered.content,
          beforeRevision,
          rendered.revision,
        );
        return this.buildDetail(this.getReviewRow(reviewId)!);
      });
    });
  }

  private insertAssessments(
    reviewId: string,
    assessments: TrainingAssessment[],
    createdAt: string,
  ): void {
    for (const assessment of assessments) {
      this.db
        .prepare(
          `INSERT INTO training_assessments
             (id, review_id, target_review_id, status, evidence, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          newAssessmentId(),
          reviewId,
          assessment.target_review_id,
          assessment.status,
          assessment.evidence,
          createdAt,
        );
    }
  }

  private insertPublication(
    id: string,
    kind: "review_edit" | "undo",
    reviewId: string,
    undoId: string | null,
    beforeRevision: string,
    afterRevision: string,
    targetContent: string,
    createdAt: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO training_publications
           (id, kind, review_id, undo_id, status, before_revision, after_revision,
            target_content, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
      )
      .run(id, kind, reviewId, undoId, beforeRevision, afterRevision, targetContent, createdAt);
  }

  async undoReview(
    reviewId: string,
    input: unknown,
    options: UndoReviewOptions = {},
  ): Promise<UndoResult> {
    if (typeof reviewId !== "string" || reviewId.trim().length === 0 || reviewId.length > 128) {
      throw new TrainingError("review id is required", { status: 400, code: "invalid_request" });
    }
    if (!isPlainObject(input)) {
      throw new TrainingError("request body must be a JSON object", {
        status: 400,
        code: "invalid_request",
      });
    }
    const actor = this.cleanText(input.actor, "actor", MAX_ACTOR, {
      required: true,
      singleLine: true,
    }) as string;
    const expectedRevision = this.normalizeExpectedRevision(
      options.expectedRevision ?? input.expected_revision,
      true,
    );
    return withTrainingLock(this.db, async () => {
      const review = this.getReviewRow(reviewId);
      if (!review) {
        throw new TrainingError("review not found", { status: 404, code: "review_not_found" });
      }
      this.assertLifecycleWritable();
      if (review.decision !== "changed") {
        throw new TrainingError("no-change reviews have no document edit to undo", {
          status: 409,
          code: "not_a_change",
        });
      }
      if (review.publication_status !== "published") {
        throw new TrainingError("review change is not published", {
          status: 409,
          code: "not_published",
          details: { publication_status: review.publication_status },
        });
      }
      const existingUndo = this.getUndoByReview(reviewId);
      if (existingUndo) {
        throw new TrainingError("this change has already been undone or has a pending undo", {
          status: 409,
          code: "already_undone",
          details: { undo_status: existingUndo.status },
        });
      }
      const stored = parseStoredEdits(review.edits_json);
      if (stored.length === 0) {
        throw new TrainingError("review edits are missing", { status: 500, code: "review_corrupt" });
      }
      const filePath = this.agentFilePath();
      return this.withDocumentLock(filePath, async () => {
        const freshReview = this.getReviewRow(reviewId);
        if (!freshReview || freshReview.publication_status !== "published") {
          throw new TrainingError("review change is not published", {
            status: 409,
            code: "not_published",
          });
        }
        this.assertLifecycleWritable();
        if (this.getUndoByReview(reviewId)) {
          throw new TrainingError("this change has already been undone or has a pending undo", {
            status: 409,
            code: "already_undone",
          });
        }
        const liveContent = this.readDocumentContent(filePath);
        if (liveContent === null) {
          throw new TrainingError("member role document is missing", {
            status: 409,
            code: "role_missing",
          });
        }
        const beforeRevision = documentRevision(liveContent);
        this.assertExpectedRevision(expectedRevision, beforeRevision);
        const normalized = normalizeRoleText(liveContent, [], true);
        if (!normalized.ok) {
          throw new TrainingError(normalized.error, { status: 400, code: "invalid_role" });
        }
        let reversedRole: string;
        try {
          reversedRole = this.reverseStoredEdits(normalized.role, stored);
        } catch (error) {
          if (error instanceof TrainingError) throw error;
          throw new TrainingError("undo conflicts with later edits to the role", {
            status: 409,
            code: "undo_conflict",
          });
        }
        const rendered = renderEffectiveAgentsMd(
          reversedRole,
          this.lessons.criticalRules(),
          false,
        );
        if (!rendered.ok) {
          throw new TrainingError(rendered.error, { status: 400, code: "invalid_role" });
        }
        if (rendered.content === liveContent || rendered.revision === beforeRevision) {
          throw new TrainingError("undo did not change the role", {
            status: 409,
            code: "undo_no_effect",
          });
        }
        const undoId = newUndoId();
        const publicationId = newPublicationId();
        const createdAt = nowIso();
        this.transaction(() => {
          this.db
            .prepare(
              `INSERT INTO training_undo_events
                 (id, review_id, actor, status, before_revision, after_revision, created_at)
               VALUES (?, ?, ?, 'pending', ?, ?, ?)`,
            )
            .run(undoId, reviewId, actor, beforeRevision, rendered.revision, createdAt);
          this.insertPublication(
            publicationId,
            "undo",
            reviewId,
            undoId,
            beforeRevision,
            rendered.revision,
            rendered.content,
            createdAt,
          );
        });
        const publication = this.getPublicationRow(publicationId)!;
        await this.completePublication(
          publication,
          filePath,
          rendered.content,
          beforeRevision,
          rendered.revision,
        );
        const updatedReview = this.buildDetail(this.getReviewRow(reviewId)!);
        return {
          review: updatedReview,
          undo: this.undoSummary(this.getUndoRow(undoId)!),
          revision: rendered.revision,
          publication_status: "published",
          replayed: false,
        };
      });
    });
  }

  async recoverPublications(): Promise<RecoveryResult> {
    return withTrainingLock(this.db, async () => {
      const result: RecoveryResult = {
        published: 0,
        unapplied: 0,
        conflicts: 0,
        still_pending: 0,
      };
      const pendingRows = this.db
        .prepare(
          `SELECT * FROM training_publications
           WHERE status = 'pending'
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all() as unknown as PublicationRow[];
      const filePath = this.agentFilePath();
      for (const row of pendingRows) {
        await this.withDocumentLock(filePath, () => {
          const liveContent = this.readDocumentContent(filePath);
          const liveRevision = this.liveRevision(liveContent);
          if (liveRevision === row.after_revision) {
            this.markPublicationPublished(row.id, liveRevision);
            result.published += 1;
            return;
          }
          if (liveRevision !== row.before_revision) {
            this.markPublicationConflict(
              row.id,
              liveRevision,
              "live document revision changed before interrupted publication was recovered",
            );
            result.conflicts += 1;
            return;
          }
          if (row.kind === "review_edit") {
            const review = this.getReviewRow(row.review_id);
            if (!review) {
              this.markPublicationConflict(row.id, liveRevision, "source review is missing");
              result.conflicts += 1;
              return;
            }
            const setting = this.store.getTrainingSetting();
            if (!setting.enabled) {
              this.markPublicationUnapplied(row.id, "training was disabled before publication");
              result.unapplied += 1;
              return;
            }
            if (review.setting_revision !== setting.revision) {
              this.markPublicationUnapplied(
                row.id,
                "training setting revision changed before publication",
              );
              result.unapplied += 1;
              return;
            }
            const lifecycle = this.store.getLifecycle().state;
            if (lifecycle !== "ready") {
              this.recordDeferred(row.id, `lifecycle state is ${lifecycle}`);
              result.still_pending += 1;
              return;
            }
            const recomputed = this.computeReviewTarget(liveContent ?? "", review);
            if (!recomputed.ok) {
              this.markPublicationConflict(row.id, liveRevision, recomputed.reason);
              result.conflicts += 1;
              return;
            }
            this.updatePendingTarget(row.id, recomputed.content, recomputed.revision);
            try {
              this.completePublication(
                { ...row, after_revision: recomputed.revision, target_content: recomputed.content },
                filePath,
                recomputed.content,
                row.before_revision,
                recomputed.revision,
              );
            } catch {
              // Status below distinguishes conflicts from still-pending failures.
            }
            const status = this.getPublicationRow(row.id)?.status ?? "pending";
            if (status === "published") result.published += 1;
            else if (status === "conflict") result.conflicts += 1;
            else result.still_pending += 1;
            return;
          }

          if (row.kind === "undo") {
            const review = this.getReviewRow(row.review_id);
            if (!review) {
              this.markPublicationConflict(row.id, liveRevision, "source review is missing");
              result.conflicts += 1;
              return;
            }
            const lifecycle = this.store.getLifecycle().state;
            if (lifecycle !== "ready") {
              this.recordDeferred(row.id, `lifecycle state is ${lifecycle}`);
              result.still_pending += 1;
              return;
            }
            const recomputed = this.computeUndoTarget(liveContent ?? "", review);
            if (!recomputed.ok) {
              this.markPublicationConflict(row.id, liveRevision, recomputed.reason);
              result.conflicts += 1;
              return;
            }
            this.updatePendingTarget(row.id, recomputed.content, recomputed.revision);
            try {
              this.completePublication(
                { ...row, after_revision: recomputed.revision, target_content: recomputed.content },
                filePath,
                recomputed.content,
                row.before_revision,
                recomputed.revision,
              );
            } catch {
              // Status below distinguishes conflicts from still-pending failures.
            }
            const status = this.getPublicationRow(row.id)?.status ?? "pending";
            if (status === "published") result.published += 1;
            else if (status === "conflict") result.conflicts += 1;
            else result.still_pending += 1;
            return;
          }
          this.markPublicationConflict(row.id, liveRevision, "unknown publication kind");
          result.conflicts += 1;
        });
      }
      if (result.published > 0 || result.unapplied > 0 || result.conflicts > 0) {
        this.logger?.info(
          `Recovered training publications: published=${result.published} unapplied=${result.unapplied} conflicts=${result.conflicts} pending=${result.still_pending}`,
        );
      }
      return result;
    });
  }

  private recordDeferred(publicationId: string, reason: string): void {
    this.db
      .prepare("UPDATE training_publications SET last_error = ? WHERE id = ? AND status = 'pending'")
      .run(reason, publicationId);
  }
}
