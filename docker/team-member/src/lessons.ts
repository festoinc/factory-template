import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { redactSecrets, type AppConfig } from "./config.js";
import {
  MAX_DOCUMENT_BYTES, readDocumentContent, renderEffectiveAgentsMd, writeDocumentAtomic,
} from "./documents.js";
import { withDocumentLock } from "./document-service.js";

export const SEVERITIES = ["normal", "important", "critical"] as const;
type Severity = typeof SEVERITIES[number];
type Decision = "approved" | "rejected";

export interface Candidate {
  title: string;
  lesson: string;
  severity: Severity;
}

export interface Lesson extends Candidate {
  id: string;
  task_id: string;
  proposed_severity: Severity;
  status: "pending" | Decision;
  created_at: string;
  reviewed_at: string | null;
  published_at: string | null;
}

export function isSeverity(value: unknown): value is Severity {
  return SEVERITIES.some((severity) => value === severity);
}

export function parseCandidates(input: unknown, config?: AppConfig): Candidate[] {
  if (!Array.isArray(input) || input.length > 5) throw new Error("Provide up to five lesson candidates");
  return input.map((item) => {
    if (!item || !isSeverity(item.severity)) throw new Error("Invalid lesson severity");
    const clean = (value: unknown, max: number) => {
      if (typeof value !== "string" || !value.trim() || value.length > max ||
          /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|<!--|-->/u.test(value) || Buffer.from(value).toString() !== value) {
        throw new Error(`Lesson fields must be single lines of plain text (up to ${max} characters)`);
      }
      if (config && redactSecrets(value, config) !== value) throw new Error("Remove credentials from lessons");
      return value.trim();
    };
    return { title: clean(item.title, 120), lesson: clean(item.lesson, 600), severity: item.severity };
  });
}

// Called in the task completion transaction, once for the final report only.
export function enqueueCandidates(db: DatabaseSync, taskId: string, input: unknown, now: string): void {
  for (const item of parseCandidates(input)) {
    db.prepare(`INSERT INTO lesson_candidates
      (id, task_id, title, lesson, proposed_severity, severity, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(task_id, lesson) DO NOTHING`)
      .run(`lsn_${randomBytes(12).toString("hex")}`, taskId, item.title, item.lesson,
        item.severity, item.severity, now);
  }
}

export class LessonStore {
  constructor(private readonly db: DatabaseSync, private readonly config: AppConfig) {}

  private lifecycleState(): string {
    try {
      const row = this.db.prepare("SELECT value FROM meta WHERE key = 'lifecycle_state'").get() as { value?: string } | undefined;
      return typeof row?.value === "string" && row.value.length > 0 ? row.value : "ready";
    } catch {
      return "ready";
    }
  }

  private assertCriticalWritable(): void {
    const state = this.lifecycleState();
    if (state === "ready") return;
    const error = new Error(state === "draining" ? "member is draining; retry later" : "member is not accepting changes") as Error & { status?: number; code?: string; retryAfter?: number; state?: string };
    error.status = 409;
    error.code = state === "draining" ? "member_draining" : state === "held" ? "member_held" : "member_retired";
    error.retryAfter = 5;
    error.state = state;
    throw error;
  }

  list(): Lesson[] {
    return this.db.prepare("SELECT * FROM lesson_candidates ORDER BY created_at DESC, rowid DESC")
      .all() as unknown as Lesson[];
  }

  criticalRules(): string[] {
    const rows = this.db.prepare(`SELECT id, lesson FROM lesson_candidates
      WHERE status = 'approved' AND severity = 'critical' ORDER BY reviewed_at, rowid`).all();
    return rows.map(({ id, lesson }) => `- [${id}] ${lesson}`);
  }

  // Commit the decision before touching disk. An interrupted write is safe to replay.
  async review(id: string, status: Decision, severity: Severity): Promise<Lesson | "missing" | "conflict"> {
    if (status === "approved" && severity === "critical") this.assertCriticalWritable();
    const changed = this.db.prepare(`UPDATE lesson_candidates SET status = ?, severity = ?, reviewed_at = ?
      WHERE id = ? AND status = 'pending'`).run(status, severity, new Date().toISOString(), id);
    const row = this.db.prepare("SELECT * FROM lesson_candidates WHERE id = ?").get(id) as unknown as Lesson | undefined;
    if (!row) return "missing";
    if (!changed.changes && (row.status !== status || row.severity !== severity)) return "conflict";
    if (row.status === "approved" && !row.published_at) await this.publish(row);
    return row;
  }

  async retryUnpublished(onError: (id: string) => void): Promise<void> {
    const rows = this.db.prepare("SELECT * FROM lesson_candidates WHERE status = 'approved' AND published_at IS NULL").all();
    for (const row of rows) {
      try { await this.publish(row as unknown as Lesson); } catch { onError(String(row.id)); }
    }
  }

  private async publish(row: Lesson): Promise<void> {
    if (row.severity === "critical") {
      this.assertCriticalWritable();
      const file = path.join(this.config.agentDir, "AGENTS.md");
      await withDocumentLock(file, () => {
        this.assertCriticalWritable();
        const rendered = renderEffectiveAgentsMd(readDocumentContent(file) ?? "", this.criticalRules(), true);
        if (!rendered.ok || Buffer.byteLength(rendered.content) > MAX_DOCUMENT_BYTES) {
          throw new Error("Cannot update member instructions");
        }
        writeDocumentAtomic(file, rendered.content);
      });
    } else {
      const file = path.join(this.config.dataDir, "lessons", row.severity, `${row.id}.md`);
      writeDocumentAtomic(file, [
        `# ${row.title}`, "", row.lesson, "", `Source task: ${row.task_id}`,
        `Severity: ${row.severity}`, `Approved: ${row.reviewed_at}`, "",
      ].join("\n"));
    }
    const now = new Date().toISOString();
    this.db.prepare("UPDATE lesson_candidates SET published_at = ? WHERE id = ?").run(now, row.id);
    row.published_at = now;
  }
}
