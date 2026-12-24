import { mkdirSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { enqueueCandidates } from "./lessons.js";
import { DatabaseSync } from "node:sqlite";

export const TASK_STATUSES = [
  "queued",
  "running",
  "done",
  "failed",
  "cancelled",
  "interrupted",
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "done",
  "failed",
  "cancelled",
  "interrupted",
]);

export const LIFECYCLE_STATES = ["ready", "draining", "held", "retired"] as const;
export type LifecycleState = (typeof LIFECYCLE_STATES)[number];
export const LIFECYCLE_PROTOCOL_VERSION = 1;

export interface LifecycleSnapshot {
  protocol: number;
  state: LifecycleState;
  operation_id: string | null;
  revision: number;
  queued: number;
  running: number;
  current_task_id: string | null;
  retired: boolean;
}

export class LifecycleError extends Error {
  status: number;
  code: string;
  retryAfter: number | null;
  state: LifecycleState | null;
  constructor(message: string, options: { status?: number; code?: string; retryAfter?: number | null; state?: LifecycleState | null } = {}) {
    super(message);
    this.name = "LifecycleError";
    this.status = options.status ?? 409;
    this.code = options.code ?? "lifecycle_conflict";
    this.retryAfter = options.retryAfter ?? null;
    this.state = options.state ?? null;
  }
}

const LIFECYCLE_STATE_KEY = "lifecycle_state";
const LIFECYCLE_OPERATION_KEY = "lifecycle_operation_id";
const LIFECYCLE_REVISION_KEY = "lifecycle_revision";
const LIFECYCLE_BOOTSTRAP_KEY = "lifecycle_bootstrap_operation";
const LIFECYCLE_BOOTSTRAP_OPERATIONS_KEY = "lifecycle_bootstrap_operations";

export interface TaskRecord {
  id: string;
  message: string;
  status: TaskStatus;
  result: unknown | null;
  final_text: string | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  training_eligible: boolean;
  training_setting_revision: number | null;
  training_instruction_revision: string | null;
}

export interface TrainingSetting {
  enabled: boolean;
  revision: number;
  updated_at: string;
}

export class TrainingSettingError extends Error {
  status: number;
  code: string;
  currentRevision: number;
  constructor(message: string, currentRevision: number) {
    super(message);
    this.name = "TrainingSettingError";
    this.status = 412;
    this.code = "setting_revision_mismatch";
    this.currentRevision = currentRevision;
  }
}

interface TaskRow {
  id: string;
  message: string;
  status: string;
  result: string | null;
  final_text: string | null;
  error: string | null;
  idempotency_key: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  training_eligible: number | null;
  training_setting_revision: number | null;
  training_instruction_revision: string | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function parseResult(raw: string | null): unknown | null {
  if (raw === null || raw === undefined) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function rowToTask(row: TaskRow | undefined): TaskRecord | null {
  if (!row) return null;
  const settingRevision = row.training_setting_revision === null || row.training_setting_revision === undefined
    ? null
    : Number(row.training_setting_revision);
  return {
    id: row.id,
    message: row.message,
    status: row.status as TaskStatus,
    result: parseResult(row.result),
    final_text: row.final_text ?? null,
    error: row.error ?? null,
    created_at: row.created_at,
    started_at: row.started_at ?? null,
    finished_at: row.finished_at ?? null,
    training_eligible: Number(row.training_eligible ?? 0) === 1,
    training_setting_revision:
      settingRevision !== null && Number.isSafeInteger(settingRevision) ? settingRevision : null,
    training_instruction_revision: row.training_instruction_revision ?? null,
  };
}

export class TaskStore {
  readonly db: DatabaseSync;
  private readonly dbPath: string;
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.migrate();
  }

  private migrate(): void {
    const row = this.db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
    const current = Number(row?.user_version ?? 0);
    if (current >= 3) return;

    // Detect an existing pre-training schema before creating any new tables.
    // Brand-new member databases start with training enabled; migrated ones
    // (including legacy databases with no tasks) start disabled.
    const existingTable = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1")
      .get() as { name?: string } | undefined;
    const legacySchema = current > 0 || Boolean(existingTable?.name);

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS tasks (
          id               TEXT PRIMARY KEY,
          message          TEXT NOT NULL,
          status           TEXT NOT NULL,
          result           TEXT,
          final_text       TEXT,
          error            TEXT,
          idempotency_key  TEXT UNIQUE,
          created_at       TEXT NOT NULL,
          started_at       TEXT,
          finished_at      TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_tasks_status_created_at
          ON tasks (status, created_at);
        CREATE TABLE IF NOT EXISTS meta (
          key   TEXT PRIMARY KEY,
          value TEXT
        );
        CREATE TABLE IF NOT EXISTS lesson_candidates (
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
      `);

      const taskColumns = new Set(
        (this.db.prepare("PRAGMA table_info(tasks)").all() as unknown as Array<{ name: string }>).map((column) => column.name),
      );
      if (!taskColumns.has("training_eligible")) {
        this.db.exec("ALTER TABLE tasks ADD COLUMN training_eligible INTEGER NOT NULL DEFAULT 0");
      }
      if (!taskColumns.has("training_setting_revision")) {
        this.db.exec("ALTER TABLE tasks ADD COLUMN training_setting_revision INTEGER");
      }
      if (!taskColumns.has("training_instruction_revision")) {
        this.db.exec("ALTER TABLE tasks ADD COLUMN training_instruction_revision TEXT");
      }

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS training_settings (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
          revision INTEGER NOT NULL CHECK (revision >= 1),
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS training_pending (
          task_id TEXT PRIMARY KEY REFERENCES tasks(id),
          setting_revision INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_training_pending_created_at
          ON training_pending (created_at);
        CREATE TABLE IF NOT EXISTS training_reviews (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id),
          actor TEXT NOT NULL,
          acceptance TEXT NOT NULL CHECK (acceptance IN ('accepted', 'rejected', 'blocked')),
          observation TEXT NOT NULL,
          rationale TEXT NOT NULL,
          evidence TEXT,
          missing_evidence TEXT,
          decision TEXT NOT NULL CHECK (decision IN ('changed', 'no_change')),
          request_hash TEXT NOT NULL,
          setting_revision INTEGER NOT NULL,
          instruction_revision TEXT,
          before_revision TEXT,
          after_revision TEXT,
          publication_status TEXT NOT NULL CHECK (publication_status IN ('not_applicable', 'pending', 'published', 'unapplied', 'conflict')),
          edits_json TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_training_reviews_created_at
          ON training_reviews (created_at DESC);
        CREATE TABLE IF NOT EXISTS training_undo_events (
          id TEXT PRIMARY KEY,
          review_id TEXT NOT NULL UNIQUE REFERENCES training_reviews(id),
          actor TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'published', 'conflict')),
          before_revision TEXT NOT NULL,
          after_revision TEXT NOT NULL,
          created_at TEXT NOT NULL,
          completed_at TEXT,
          conflict_reason TEXT
        );
        CREATE TABLE IF NOT EXISTS training_assessments (
          id TEXT PRIMARY KEY,
          review_id TEXT NOT NULL REFERENCES training_reviews(id),
          target_review_id TEXT NOT NULL REFERENCES training_reviews(id),
          status TEXT NOT NULL CHECK (status IN ('followed', 'missed', 'unverifiable')),
          evidence TEXT,
          created_at TEXT NOT NULL,
          UNIQUE (review_id, target_review_id)
        );
        CREATE TABLE IF NOT EXISTS training_publications (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('review_edit', 'undo')),
          review_id TEXT NOT NULL REFERENCES training_reviews(id),
          undo_id TEXT REFERENCES training_undo_events(id),
          status TEXT NOT NULL CHECK (status IN ('pending', 'published', 'unapplied', 'conflict')),
          before_revision TEXT NOT NULL,
          after_revision TEXT NOT NULL,
          target_content TEXT,
          observed_revision TEXT,
          conflict_reason TEXT,
          last_error TEXT,
          created_at TEXT NOT NULL,
          completed_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_training_publications_status
          ON training_publications (status, created_at);
      `);

      const settingExists = this.db.prepare("SELECT 1 AS present FROM training_settings WHERE id = 1").get();
      if (!settingExists) {
        this.db.prepare(
          "INSERT INTO training_settings (id, enabled, revision, updated_at) VALUES (1, ?, 1, ?)",
        ).run(legacySchema ? 0 : 1, nowIso());
      }
      this.db.exec("PRAGMA user_version = 3;");
      this.db.exec("COMMIT;");
    } catch (error) {
      try { this.db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw error;
    }
  }

  getTrainingSetting(): TrainingSetting {
    const row = this.db
      .prepare("SELECT enabled, revision, updated_at FROM training_settings WHERE id = 1")
      .get() as { enabled?: number; revision?: number; updated_at?: string } | undefined;
    if (!row) throw new Error("training settings are missing");
    return {
      enabled: Number(row.enabled) === 1,
      revision: Number(row.revision),
      updated_at: row.updated_at ?? nowIso(),
    };
  }

  updateTrainingEnabled(
    enabled: boolean,
    expectedRevision: number | null = null,
  ): { setting: TrainingSetting; changed: boolean } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.getTrainingSetting();
      if (expectedRevision !== null && expectedRevision !== current.revision) {
        throw new TrainingSettingError("training setting revision changed", current.revision);
      }
      if (current.enabled === enabled) {
        this.db.exec("COMMIT");
        return { setting: current, changed: false };
      }
      const revision = current.revision + 1;
      const updatedAt = nowIso();
      this.db.prepare(
        "UPDATE training_settings SET enabled = ?, revision = ?, updated_at = ? WHERE id = 1",
      ).run(enabled ? 1 : 0, revision, updatedAt);
      // Pending work from an earlier enabled interval can never be revived.
      this.db.prepare("DELETE FROM training_pending WHERE setting_revision <> ?").run(revision);
      const setting = this.getTrainingSetting();
      this.db.exec("COMMIT");
      return { setting, changed: true };
    } catch (error) {
      try { this.db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw error;
    }
  }

  recordTaskInstructionRevision(id: string, revision: string): boolean {
    const info = this.db
      .prepare("UPDATE tasks SET training_instruction_revision = ? WHERE id = ? AND status = 'running'")
      .run(revision, id);
    return Number(info.changes) > 0;
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
      | { value?: string | null }
      | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  private parseLifecycleState(raw: string | null): LifecycleState {
    return (LIFECYCLE_STATES as readonly string[]).includes(raw ?? "") ? (raw as LifecycleState) : "ready";
  }

  private readLifecycle(): { state: LifecycleState; operationId: string | null; revision: number } {
    const state = this.parseLifecycleState(this.getMeta(LIFECYCLE_STATE_KEY));
    const operationRaw = this.getMeta(LIFECYCLE_OPERATION_KEY);
    const operationId = operationRaw && operationRaw.length > 0 ? operationRaw : null;
    const revisionRaw = this.getMeta(LIFECYCLE_REVISION_KEY);
    const parsedRevision = revisionRaw && /^\d+$/.test(revisionRaw) ? Number(revisionRaw) : 1;
    return { state, operationId, revision: Number.isSafeInteger(parsedRevision) && parsedRevision >= 1 ? parsedRevision : 1 };
  }

  private writeLifecycle(state: LifecycleState, operationId: string | null, revision: number): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(LIFECYCLE_STATE_KEY, state);
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(LIFECYCLE_OPERATION_KEY, operationId ?? "");
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(LIFECYCLE_REVISION_KEY, String(revision));
  }

  getLifecycle(): LifecycleSnapshot {
    const lifecycle = this.readLifecycle();
    const counts = this.countByStatus();
    const runningTask = this.getRunningTask();
    return {
      protocol: LIFECYCLE_PROTOCOL_VERSION,
      state: lifecycle.state,
      operation_id: lifecycle.operationId,
      revision: lifecycle.revision,
      queued: counts.queued,
      running: counts.running,
      current_task_id: runningTask?.id ?? null,
      retired: lifecycle.state === "retired",
    };
  }

  getAdmissionState(): LifecycleState {
    return this.readLifecycle().state;
  }

  isAcceptingTasks(): boolean {
    return this.getAdmissionState() === "ready";
  }

  isClaimingTasks(): boolean {
    const state = this.getAdmissionState();
    return state === "ready" || state === "draining";
  }

  beginDrain(operationId: string): LifecycleSnapshot {
    if (typeof operationId !== "string" || operationId.trim().length === 0) {
      throw new LifecycleError("operation_id is required", { status: 400, code: "invalid_operation" });
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const lifecycle = this.readLifecycle();
      if (lifecycle.state === "retired") {
        throw new LifecycleError("retired member cannot begin drain", { status: 409, code: "member_retired", state: lifecycle.state });
      }
      if (lifecycle.state === "draining" || lifecycle.state === "held") {
        if (lifecycle.operationId !== operationId) {
          throw new LifecycleError("another lifecycle operation owns this member", { status: 409, code: "lifecycle_operation_mismatch", state: lifecycle.state });
        }
        this.db.exec("COMMIT");
        return this.getLifecycle();
      }
      this.writeLifecycle("draining", operationId, lifecycle.revision + 1);
      this.db.exec("COMMIT");
      return this.getLifecycle();
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  hold(operationId: string): LifecycleSnapshot {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const lifecycle = this.readLifecycle();
      if (lifecycle.state === "held" && lifecycle.operationId === operationId) {
        this.db.exec("COMMIT");
        return this.getLifecycle();
      }
      if ((lifecycle.state !== "draining" && lifecycle.state !== "held") || lifecycle.operationId !== operationId) {
        throw new LifecycleError("member is not draining under this operation", { status: 409, code: "lifecycle_operation_mismatch", state: lifecycle.state });
      }
      const counts = this.countByStatus();
      if (counts.queued > 0 || counts.running > 0) {
        throw new LifecycleError(`member still has queued=${counts.queued} running=${counts.running}`, { status: 409, code: "member_busy", state: lifecycle.state });
      }
      this.writeLifecycle("held", operationId, lifecycle.revision + 1);
      this.db.exec("COMMIT");
      return this.getLifecycle();
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  resumeLifecycle(operationId: string): LifecycleSnapshot {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const lifecycle = this.readLifecycle();
      if (lifecycle.state === "ready") {
        if (lifecycle.operationId === null || lifecycle.operationId === operationId) {
          if (lifecycle.operationId !== null) this.writeLifecycle("ready", null, lifecycle.revision + 1);
          this.db.exec("COMMIT");
          return this.getLifecycle();
        }
        throw new LifecycleError("another lifecycle operation owns this member", { status: 409, code: "lifecycle_operation_mismatch", state: lifecycle.state });
      }
      if ((lifecycle.state !== "draining" && lifecycle.state !== "held") || lifecycle.operationId !== operationId) {
        throw new LifecycleError("member is not held or draining under this operation", { status: 409, code: "lifecycle_operation_mismatch", state: lifecycle.state });
      }
      this.writeLifecycle("ready", null, lifecycle.revision + 1);
      this.db.exec("COMMIT");
      return this.getLifecycle();
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  retire(operationId: string): LifecycleSnapshot {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const lifecycle = this.readLifecycle();
      if (lifecycle.state === "retired") {
        this.db.exec("COMMIT");
        return this.getLifecycle();
      }
      if (lifecycle.state !== "held" || lifecycle.operationId !== operationId) {
        throw new LifecycleError("member must be held by this operation before retirement", { status: 409, code: "lifecycle_operation_mismatch", state: lifecycle.state });
      }
      const counts = this.countByStatus();
      if (counts.queued > 0 || counts.running > 0) {
        throw new LifecycleError(`member still has queued=${counts.queued} running=${counts.running}`, { status: 409, code: "member_busy", state: lifecycle.state });
      }
      this.writeLifecycle("retired", null, lifecycle.revision + 1);
      this.db.exec("COMMIT");
      return this.getLifecycle();
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private readBootstrapOperations(): Set<string> {
    const operations = new Set<string>();
    const raw = this.getMeta(LIFECYCLE_BOOTSTRAP_OPERATIONS_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const value of parsed) {
            if (typeof value === "string" && value.trim().length > 0) operations.add(value);
          }
        }
      } catch {
        // Fall back to the legacy single-operation key below.
      }
    }
    const legacy = this.getMeta(LIFECYCLE_BOOTSTRAP_KEY);
    if (typeof legacy === "string" && legacy.trim().length > 0) operations.add(legacy);
    return operations;
  }

  private writeBootstrapOperations(operations: Set<string>, latest: string): void {
    this.setMeta(LIFECYCLE_BOOTSTRAP_OPERATIONS_KEY, JSON.stringify([...operations]));
    this.setMeta(LIFECYCLE_BOOTSTRAP_KEY, latest);
  }

  claimForOperation(operationId: string): LifecycleSnapshot {
    if (typeof operationId !== "string" || operationId.trim().length === 0) {
      throw new LifecycleError("operation_id is required", { status: 400, code: "invalid_operation" });
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const lifecycle = this.readLifecycle();
      if (lifecycle.state === "held") {
        if (lifecycle.operationId === operationId) {
          this.db.exec("COMMIT");
          return this.getLifecycle();
        }
        throw new LifecycleError("another lifecycle operation owns this member", { status: 409, code: "lifecycle_operation_mismatch", state: lifecycle.state });
      }
      if (lifecycle.state === "draining") {
        if (lifecycle.operationId !== operationId) {
          throw new LifecycleError("another lifecycle operation owns this member", { status: 409, code: "lifecycle_operation_mismatch", state: lifecycle.state });
        }
        this.writeLifecycle("held", operationId, lifecycle.revision + 1);
      } else {
        const counts = this.countByStatus();
        if (counts.queued > 0 || counts.running > 0) {
          throw new LifecycleError("cannot claim a member with pending work", { status: 409, code: "member_busy", state: lifecycle.state });
        }
        this.writeLifecycle("held", operationId, lifecycle.revision + 1);
      }
      this.db.exec("COMMIT");
      return this.getLifecycle();
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  initializeStartupHeld(operationId: string): boolean {
    if (typeof operationId !== "string" || operationId.trim().length === 0) return false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const consumed = this.readBootstrapOperations();
      if (consumed.has(operationId)) {
        this.db.exec("COMMIT");
        return false;
      }
      const lifecycle = this.readLifecycle();
      if (lifecycle.state === "held") {
        if (lifecycle.operationId === operationId) {
          consumed.add(operationId);
          this.writeBootstrapOperations(consumed, operationId);
        }
        this.db.exec("COMMIT");
        return false;
      }
      if (lifecycle.state === "draining") {
        if (lifecycle.operationId !== operationId) {
          this.db.exec("COMMIT");
          return false;
        }
        this.writeLifecycle("held", operationId, lifecycle.revision + 1);
        consumed.add(operationId);
        this.writeBootstrapOperations(consumed, operationId);
        this.db.exec("COMMIT");
        return true;
      }
      // Ready and retired identities can be staged held; queued/running tasks are
      // preserved untouched and remain blocked until an explicit resume.
      this.writeLifecycle("held", operationId, lifecycle.revision + 1);
      consumed.add(operationId);
      this.writeBootstrapOperations(consumed, operationId);
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  createTask(message: string, idempotencyKey: string | null = null): { task: TaskRecord; created: boolean } {
    const id = `tsk_${randomBytes(12).toString("hex")}`;
    const createdAt = nowIso();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (idempotencyKey !== null) {
        const existing = this.getTaskByIdempotencyKey(idempotencyKey);
        if (existing) {
          this.db.exec("COMMIT");
          return { task: existing, created: false };
        }
      }
      const lifecycle = this.readLifecycle();
      if (lifecycle.state !== "ready") {
        const code = lifecycle.state === "draining" ? "member_draining" : lifecycle.state === "held" ? "member_held" : "member_retired";
        throw new LifecycleError(
          lifecycle.state === "draining" ? "member is draining; retry later" : "member is not accepting new work",
          { status: 503, code, retryAfter: 5, state: lifecycle.state },
        );
      }
      const trainingSetting = this.getTrainingSetting();
      const info = this.db
        .prepare(
          `INSERT INTO tasks
             (id, message, status, idempotency_key, created_at,
              training_eligible, training_setting_revision)
           VALUES (?, ?, 'queued', ?, ?, ?, ?)
           ON CONFLICT(idempotency_key) DO NOTHING`,
        )
        .run(
          id,
          message,
          idempotencyKey,
          createdAt,
          trainingSetting.enabled ? 1 : 0,
          trainingSetting.revision,
        );

      if (Number(info.changes) === 0) {
        if (idempotencyKey !== null) {
          const existing = this.getTaskByIdempotencyKey(idempotencyKey);
          if (existing) {
            this.db.exec("COMMIT");
            return { task: existing, created: false };
          }
        }
        throw new Error("failed to create task");
      }

      const task = this.getTask(id);
      if (!task) throw new Error("failed to read created task");
      this.db.exec("COMMIT");
      return { task, created: true };
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    }
  }

  getTask(id: string): TaskRecord | null {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined;
    return rowToTask(row);
  }

  getTaskByIdempotencyKey(key: string): TaskRecord | null {
    const row = this.db.prepare("SELECT * FROM tasks WHERE idempotency_key = ?").get(key) as
      | TaskRow
      | undefined;
    return rowToTask(row);
  }

  listTasks(options: { status?: TaskStatus | null; limit?: number } = {}): TaskRecord[] {
    const limit = options.limit ?? 50;
    let rows: TaskRow[];
    if (options.status) {
      rows = this.db
        .prepare(
          "SELECT * FROM tasks WHERE status = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
        )
        .all(options.status, limit) as unknown as TaskRow[];
    } else {
      rows = this.db
        .prepare("SELECT * FROM tasks ORDER BY created_at DESC, rowid DESC LIMIT ?")
        .all(limit) as unknown as TaskRow[];
    }
    return rows.map((row) => rowToTask(row)!).filter(Boolean);
  }

  getRunningTask(): TaskRecord | null {
    const row = this.db
      .prepare("SELECT * FROM tasks WHERE status = 'running' ORDER BY started_at ASC, rowid ASC LIMIT 1")
      .get() as TaskRow | undefined;
    return rowToTask(row);
  }

  countByStatus(): Record<TaskStatus, number> {
    const counts = Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as Record<
      TaskStatus,
      number
    >;
    const rows = this.db
      .prepare("SELECT status, COUNT(*) AS count FROM tasks GROUP BY status")
      .all() as unknown as Array<{ status: string; count: number }>;
    for (const row of rows) {
      if ((TASK_STATUSES as readonly string[]).includes(row.status)) {
        counts[row.status as TaskStatus] = Number(row.count);
      }
    }
    return counts;
  }

  hasQueuedTask(): boolean {
    const row = this.db
      .prepare("SELECT 1 AS present FROM tasks WHERE status = 'queued' LIMIT 1")
      .get() as { present?: number } | undefined;
    return Boolean(row);
  }

  claimNextQueuedTask(): TaskRecord | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.isClaimingTasks()) {
        this.db.exec("COMMIT");
        return null;
      }
      const row = this.db
        .prepare(
          "SELECT id FROM tasks WHERE status = 'queued' ORDER BY created_at ASC, rowid ASC LIMIT 1",
        )
        .get() as { id: string } | undefined;
      if (!row) {
        this.db.exec("COMMIT");
        return null;
      }
      const startedAt = nowIso();
      const info = this.db
        .prepare("UPDATE tasks SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'")
        .run(startedAt, row.id);
      if (Number(info.changes) === 0) {
        this.db.exec("COMMIT");
        return null;
      }
      const task = this.getTask(row.id);
      this.db.exec("COMMIT");
      return task;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    }
  }

  setTaskResult(id: string, result: unknown): void {
    this.db
      .prepare("UPDATE tasks SET result = ? WHERE id = ? AND status = 'running'")
      .run(JSON.stringify(result ?? null), id);
  }

  markDone(id: string, finalText: string | null): TaskRecord | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const now = nowIso();
      const changed = this.db.prepare(
        `UPDATE tasks SET status = 'done', final_text = ?, error = NULL, finished_at = ?
         WHERE id = ? AND status = 'running'`,
      ).run(finalText, now, id);
      const task = this.getTask(id);
      const result = task?.result as { lesson_candidates?: unknown } | null;
      if (changed.changes && result?.lesson_candidates !== undefined) {
        enqueueCandidates(this.db, id, result.lesson_candidates, now);
      }
      if (changed.changes && task) {
        const setting = this.getTrainingSetting();
        if (
          task.training_eligible &&
          task.training_setting_revision === setting.revision &&
          setting.enabled
        ) {
          this.db.prepare(
            `INSERT INTO training_pending (task_id, setting_revision, created_at)
             VALUES (?, ?, ?) ON CONFLICT(task_id) DO NOTHING`,
          ).run(id, setting.revision, now);
        }
      }
      this.db.exec("COMMIT");
      return task;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  markFailed(id: string, error: string, finalText: string | null = null): TaskRecord | null {
    this.db
      .prepare(
        `UPDATE tasks
         SET status = 'failed',
             error = ?,
             final_text = COALESCE(?, final_text),
             finished_at = ?
         WHERE id = ? AND status = 'running'`,
      )
      .run(error, finalText, nowIso(), id);
    return this.getTask(id);
  }

  markCancelledQueued(id: string): TaskRecord | null {
    this.db
      .prepare(
        `UPDATE tasks
         SET status = 'cancelled', finished_at = ?
         WHERE id = ? AND status = 'queued'`,
      )
      .run(nowIso(), id);
    return this.getTask(id);
  }

  markCancelledRunning(id: string, cleanupError: string | null = null): TaskRecord | null {
    this.db
      .prepare(
        `UPDATE tasks
         SET status = 'cancelled', error = ?, finished_at = ?
         WHERE id = ? AND status IN ('queued', 'running')`,
      )
      .run(
        cleanupError ? `Docker cleanup failed: ${cleanupError}` : null,
        nowIso(),
        id,
      );
    return this.getTask(id);
  }

  markInterrupted(id: string, reason: string, cleanupError: string | null = null): TaskRecord | null {
    const error = cleanupError
      ? `${reason}; Docker cleanup failed: ${cleanupError}`
      : reason;
    this.db
      .prepare(
        `UPDATE tasks
         SET status = 'interrupted', error = ?, finished_at = ?
         WHERE id = ? AND status = 'running'`,
      )
      .run(error, nowIso(), id);
    return this.getTask(id);
  }

  recoverInterruptedTasks(reason: string): number {
    const info = this.db
      .prepare(
        `UPDATE tasks
         SET status = 'interrupted', error = ?, finished_at = ?
         WHERE status = 'running'`,
      )
      .run(reason, nowIso());
    return Number(info.changes);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // Ignore close errors during shutdown.
    }
  }
}
