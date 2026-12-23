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
    if (current >= 2) return;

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
        PRAGMA user_version = 2;
      `);
      this.db.exec("COMMIT;");
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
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

  createTask(message: string, idempotencyKey: string | null = null): { task: TaskRecord; created: boolean } {
    const id = `tsk_${randomBytes(12).toString("hex")}`;
    const createdAt = nowIso();
    const info = this.db
      .prepare(
        `INSERT INTO tasks (id, message, status, idempotency_key, created_at)
         VALUES (?, ?, 'queued', ?, ?)
         ON CONFLICT(idempotency_key) DO NOTHING`,
      )
      .run(id, message, idempotencyKey, createdAt);

    if (Number(info.changes) === 0) {
      if (idempotencyKey !== null) {
        const existing = this.getTaskByIdempotencyKey(idempotencyKey);
        if (existing) return { task: existing, created: false };
      }
      throw new Error("failed to create task");
    }

    const task = this.getTask(id);
    if (!task) throw new Error("failed to read created task");
    return { task, created: true };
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
    const row = this.db
      .prepare(
        "SELECT id FROM tasks WHERE status = 'queued' ORDER BY created_at ASC, rowid ASC LIMIT 1",
      )
      .get() as { id: string } | undefined;
    if (!row) return null;
    const startedAt = nowIso();
    const info = this.db
      .prepare("UPDATE tasks SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'")
      .run(startedAt, row.id);
    if (Number(info.changes) === 0) return null;
    return this.getTask(row.id);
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
