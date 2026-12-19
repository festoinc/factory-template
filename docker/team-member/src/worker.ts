import { errorMessage, redactSecrets, type AppConfig, type Logger } from "./config.js";
import type { TaskRecord, TaskStore } from "./db.js";
import type { Runner } from "./pi-runner.js";

const CANCEL_WAIT_MS = 10_000;
const POLL_INTERVAL_MS = 200;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

interface ActiveTask {
  taskId: string;
  abortController: AbortController;
  cancelRequested: boolean;
  done: Promise<void>;
  resolveDone: () => void;
}

export class Worker {
  private readonly config: AppConfig;
  private readonly db: TaskStore;
  private readonly runner: Runner;
  private readonly logger: Logger;
  private readonly pollIntervalMs: number;

  private loopPromise: Promise<void> | null = null;
  private stopping = false;
  private current: ActiveTask | null = null;
  private wakeLoop: (() => void) | null = null;

  constructor(options: {
    config: AppConfig;
    db: TaskStore;
    runner: Runner;
    logger: Logger;
    pollIntervalMs?: number;
  }) {
    this.config = options.config;
    this.db = options.db;
    this.runner = options.runner;
    this.logger = options.logger;
    this.pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  }

  start(): void {
    if (this.loopPromise) return;
    this.stopping = false;
    this.loopPromise = this.loop();
  }

  notify(): void {
    const wake = this.wakeLoop;
    if (wake) wake();
  }

  private waitForWork(ms: number): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.wakeLoop === finish) this.wakeLoop = null;
        resolve();
      };
      const timer = setTimeout(finish, ms);
      timer.unref?.();
      this.wakeLoop = finish;
    });
  }

  private async loop(): Promise<void> {
    while (!this.stopping) {
      let task: TaskRecord | null = null;
      try {
        task = this.db.claimNextQueuedTask();
      } catch (error) {
        if (this.stopping) break;
        this.logger.error(`Failed to claim queued task: ${errorMessage(error)}`);
        await this.waitForWork(Math.max(this.pollIntervalMs, 500));
        continue;
      }

      if (!task) {
        await this.waitForWork(this.pollIntervalMs);
        continue;
      }

      await this.processTask(task);
    }
  }

  private async processTask(task: TaskRecord): Promise<void> {
    const abortController = new AbortController();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const active: ActiveTask = {
      taskId: task.id,
      abortController,
      cancelRequested: false,
      done,
      resolveDone,
    };
    this.current = active;

    try {
      const outcome = await this.runner.runTask({
        taskId: task.id,
        message: task.message,
        signal: abortController.signal,
        onResult: (result) => {
          try {
            this.db.setTaskResult(task.id, result);
          } catch (error) {
            this.logger.warn(`Failed to store result for ${task.id}: ${errorMessage(error)}`);
          }
        },
      });

      if (this.stopping) {
        this.db.markInterrupted(task.id, "interrupted by server shutdown");
      } else if (active.cancelRequested || abortController.signal.aborted) {
        this.db.markCancelledRunning(task.id);
      } else {
        this.db.markDone(task.id, outcome.finalText ?? null);
      }
    } catch (rawError) {
      const candidate = rawError as { finalText?: string | null } | null;
      const finalText = typeof candidate?.finalText === "string" ? candidate.finalText : null;
      if (this.stopping) {
        this.db.markInterrupted(task.id, "interrupted by server shutdown");
      } else if (active.cancelRequested || abortController.signal.aborted) {
        this.db.markCancelledRunning(task.id);
      } else {
        const error = redactSecrets(errorMessage(rawError), this.config);
        this.db.markFailed(task.id, error, finalText);
        this.logger.warn(`Task ${task.id} failed: ${error}`);
      }
    } finally {
      if (this.current === active) this.current = null;
      active.resolveDone();
    }
  }

  async requestCancel(id: string): Promise<TaskRecord | null> {
    const task = this.db.getTask(id);
    if (!task) return null;

    if (task.status === "queued") {
      return this.db.markCancelledQueued(id);
    }

    if (task.status === "running") {
      const current = this.current;
      if (current && current.taskId === id) {
        current.cancelRequested = true;
        current.abortController.abort();
        await Promise.race([current.done, delay(CANCEL_WAIT_MS)]);
        return this.db.getTask(id);
      }
      // A running row without an active in-memory runner should not normally
      // occur (startup recovery handles stale rows). Mark it cancelled rather
      // than leaving it stuck.
      return this.db.markCancelledRunning(id);
    }

    return task;
  }

  async shutdown(): Promise<void> {
    if (!this.stopping) {
      this.stopping = true;
      this.notify();
    }

    const active = this.current;
    if (active) {
      active.abortController.abort();
      await Promise.race([active.done, delay(CANCEL_WAIT_MS)]);
      if (this.current === active) {
        this.db.markInterrupted(active.taskId, "interrupted by server shutdown");
        this.current = null;
        active.resolveDone();
      }
    }

    if (this.loopPromise) {
      await Promise.race([this.loopPromise, delay(1000)]);
    }
  }
}
