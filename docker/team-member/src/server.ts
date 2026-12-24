import { existsSync, mkdirSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { LessonStore, isSeverity } from "./lessons.js";
import { TrainingError, TrainingService, trainingErrorBody } from "./training.js";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  createLogger,
  errorMessage,
  loadConfig,
  redactSecrets,
  type AppConfig,
  type Logger,
} from "./config.js";
import {
  TaskStore,
  TASK_STATUSES,
  TERMINAL_STATUSES,
  LifecycleError,
  type TaskRecord,
  type TaskStatus,
} from "./db.js";
import { documentRevision, getDocumentSpec, readDocumentContent } from "./documents.js";
import { readEffectiveDocument, writeEffectiveDocument } from "./document-service.js";
import { publicLifecycleSnapshot, startLifecycleControl } from "./lifecycle.js";
import { PiRunner, type Runner } from "./pi-runner.js";
import { Worker } from "./worker.js";
import type { DockerLifecycle } from "./docker-lifecycle.js";
import {
  DockerEnvironmentError,
  MemberEnvironment,
  isValidContainerId,
  parseLogTailParam,
} from "./docker-environment.js";

const MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_LIST_LIMIT = 50;

export interface StartServerOptions {
  config?: AppConfig;
  db?: TaskStore;
  runner?: Runner;
  worker?: Worker;
  dockerLifecycle?: DockerLifecycle;
  memberEnvironment?: MemberEnvironment;
  training?: TrainingService;
  logger?: Logger;
  host?: string;
  port?: number;
}

export interface StartedServer {
  config: AppConfig;
  db: TaskStore;
  runner: Runner;
  worker: Worker;
  training: TrainingService;
  server: http.Server;
  port: number;
  url: string;
  close(): Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function sleepOrAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    signal.addEventListener("abort", finish, { once: true });
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Content-Length", Buffer.byteLength(payload));
  res.setHeader("Cache-Control", "no-store");
  res.end(payload);
}

function safeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) {
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
}

function headerString(req: IncomingMessage, name: string): string | null {
  const value = req.headers[name];
  return typeof value === "string" ? value : null;
}

function credentialDigestMatches(provided: string | null, expectedHash: string | null): boolean {
  if (typeof provided !== "string" || provided.length === 0) return false;
  if (typeof expectedHash !== "string" || !/^[a-f0-9]{64}$/.test(expectedHash)) return false;
  const digest = createHash("sha256").update(provided, "utf8").digest("hex");
  return safeTokenEqual(digest, expectedHash);
}

function requireTrainingManagerCredential(
  req: IncomingMessage,
  res: ServerResponse,
  config: AppConfig,
): boolean {
  if (credentialDigestMatches(headerString(req, "x-training-manager-key"), config.trainingManagerHash)) {
    return true;
  }
  sendJson(res, 403, {
    error: "training manager credentials required",
    code: "manager_credential_required",
  });
  return false;
}

function requireTrainingUiCredential(
  req: IncomingMessage,
  res: ServerResponse,
  config: AppConfig,
): boolean {
  if (credentialDigestMatches(headerString(req, "x-training-ui-key"), config.trainingUiHash)) {
    return true;
  }
  sendJson(res, 403, {
    error: "UI training credentials required",
    code: "ui_credential_required",
  });
  return false;
}

function sendTrainingFailure(
  res: ServerResponse,
  error: unknown,
  config: AppConfig,
  logger: Logger,
): void {
  if (error instanceof TrainingError) {
    if (error.retryAfter !== null) res.setHeader("Retry-After", String(error.retryAfter));
    sendJson(res, error.status, trainingErrorBody(error));
    return;
  }
  if (error instanceof LifecycleError) {
    if (error.retryAfter !== null) res.setHeader("Retry-After", String(error.retryAfter));
    sendJson(res, error.status, {
      error: error.message,
      code: error.code,
      ...(error.retryAfter !== null ? { retry_after: error.retryAfter } : {}),
      ...(error.state !== null ? { state: error.state } : {}),
    });
    return;
  }
  logger.warn(`Training request failed: ${redactSecrets(errorMessage(error), config)}`);
  sendJson(res, 500, { error: "training request failed", code: "training_failed" });
}

function currentRoleRevision(config: AppConfig): string | null {
  const spec = getDocumentSpec(config, "agents-md");
  if (!spec) return null;
  try {
    const content = readDocumentContent(spec.filePath);
    return content === null ? null : documentRevision(content);
  } catch {
    return null;
  }
}

function parseSettingRevisionValue(value: unknown, label: string): number {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new TrainingError(`${label} must be a positive integer`, {
        status: 400,
        code: "invalid_revision",
      });
    }
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed;
  }
  throw new TrainingError(`${label} must be a positive integer`, {
    status: 400,
    code: "invalid_revision",
  });
}

function expectedSettingRevision(
  req: IncomingMessage,
  record: Record<string, unknown>,
): number | null {
  const candidates: number[] = [];
  if (record.expected_revision !== undefined) {
    candidates.push(parseSettingRevisionValue(record.expected_revision, "expected_revision"));
  }
  if (record.revision !== undefined) {
    candidates.push(parseSettingRevisionValue(record.revision, "revision"));
  }
  const ifMatch = headerString(req, "if-match");
  if (ifMatch !== null && ifMatch.trim().length > 0) {
    let text = ifMatch.trim();
    if (text.startsWith("W/")) {
      throw new TrainingError("weak revisions are not accepted for training changes", {
        status: 400,
        code: "weak_revision",
      });
    }
    if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
      text = text.slice(1, -1);
    }
    candidates.push(parseSettingRevisionValue(text, "If-Match"));
  }
  if (candidates.length === 0) return null;
  if (candidates.some((value) => value !== candidates[0])) {
    throw new TrainingError("conflicting training setting revisions in request", {
      status: 400,
      code: "invalid_revision",
    });
  }
  return candidates[0];
}

function requireWritableLifecycle(db: TaskStore): void {
  const snapshot = db.getLifecycle();
  if (snapshot.state === "ready") return;
  throw new LifecycleError(
    snapshot.state === "draining"
      ? "member is draining; retry role update later"
      : "member is not accepting external role changes",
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

type BodyResult =
  | { ok: true; value: unknown }
  | { ok: false; status: number; error: string };

function readJsonBody(req: IncomingMessage): Promise<BodyResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    let done = false;
    const finish = (result: BodyResult) => {
      if (done) return;
      done = true;
      resolve(result);
    };

    req.on("data", (chunk: Buffer | string) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buffer.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
      } else {
        chunks.push(buffer);
      }
    });
    req.on("end", () => {
      if (tooLarge) {
        finish({ ok: false, status: 413, error: "request body too large" });
        return;
      }
      let raw: string;
      try {
        raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
      } catch {
        finish({ ok: false, status: 400, error: "request body must be valid UTF-8" });
        return;
      }
      if (raw.trim() === "") {
        finish({ ok: false, status: 400, error: "request body must be JSON" });
        return;
      }
      try {
        finish({ ok: true, value: JSON.parse(raw) });
      } catch {
        finish({ ok: false, status: 400, error: "invalid JSON body" });
      }
    });
    req.on("error", () => {
      finish({ ok: false, status: 400, error: "failed to read request body" });
    });
  });
}

function decodeId(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function valueIsPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function waitForTerminalTask(
  db: TaskStore,
  id: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<TaskRecord | null> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    let task: TaskRecord | null;
    try {
      task = db.getTask(id);
    } catch {
      return null;
    }
    if (!task) return null;
    if (TERMINAL_STATUSES.has(task.status)) return task;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return task;
    await sleepOrAbort(Math.min(100, remaining), signal);
    if (signal.aborted) {
      try {
        return db.getTask(id);
      } catch {
        return task;
      }
    }
  }
}

export async function startServer(options: StartServerOptions = {}): Promise<StartedServer> {
  const config = options.config ?? loadConfig(process.env);
  const logger = options.logger ?? createLogger(config);

  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(config.workspace, { recursive: true });
  mkdirSync(config.agentDir, { recursive: true });

  const db = options.db ?? new TaskStore(config.dbPath);
  const lessons = new LessonStore(db.db, config);
  const training =
    options.training ??
    new TrainingService({ db, config, lessons, logger });
  const ownsDb = !options.db;
  const ownsRunner = !options.runner;
  const startedAt = Date.now();
  const shutdownController = new AbortController();
  const memberEnvironment =
    options.memberEnvironment ??
    new MemberEnvironment({ config, logger });

  let runner: Runner;
  let worker: Worker;
  let lifecycleControl: { socketPath: string; close(): Promise<void> } | null = null;
  try {
    if (config.startHeldOperation) {
      try {
        const transitioned = db.initializeStartupHeld(config.startHeldOperation);
        if (transitioned) {
          logger.info("Member started in held lifecycle state for staged publication");
        }
      } catch (error) {
        logger.error(`Unable to initialize held lifecycle state: ${errorMessage(error)}`);
        throw error;
      }
    }
    try {
      await training.recoverPublications();
    } catch (error) {
      logger.warn(`Training publication recovery failed: ${errorMessage(error)}`);
    }
    await lessons.retryUnpublished((id) => logger.warn(`Could not publish approved lesson ${id}`));
    const recovered = db.recoverInterruptedTasks("interrupted by server restart");
    if (recovered > 0) {
      logger.warn(`Marked ${recovered} task(s) as interrupted after restart`);
    }

    runner = options.runner ?? new PiRunner({ config, db, logger });
    try {
      await runner.initialize();
    } catch (error) {
      logger.warn(`Runner initialization failed: ${errorMessage(error)}`);
    }

    worker =
      options.worker ??
      new Worker({
        config,
        db,
        runner,
        logger,
        ...(options.dockerLifecycle ? { dockerLifecycle: options.dockerLifecycle } : {}),
      });
  } catch (error) {
    if (ownsDb) db.close();
    throw error;
  }

  try {
    lifecycleControl = await startLifecycleControl({
      db,
      config,
      lessons,
      worker,
      runner,
      training,
      logger,
    });
  } catch (error) {
    if (ownsRunner) {
      try {
        await runner.dispose();
      } catch {
        // Ignore cleanup failures.
      }
    }
    if (ownsDb) db.close();
    throw error;
  }

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((error) => {
      logger.error(`Unhandled request error: ${errorMessage(error)}`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal server error" });
      } else {
        res.end();
      }
    });
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      sendJson(res, 400, { error: "bad request" });
      return;
    }

    let pathname = url.pathname;
    if (pathname.length > 1 && pathname.endsWith("/")) {
      pathname = pathname.slice(0, -1);
    }
    const method = (req.method ?? "GET").toUpperCase();

    if (pathname === "/health") {
      if (method !== "GET") {
        sendJson(res, 405, { error: "method not allowed" });
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === "/api/v1" || pathname.startsWith("/api/v1/")) {
      if (config.apiToken === null) {
        sendJson(res, 503, { error: "API_TOKEN not configured" });
        return;
      }
      const header = req.headers.authorization;
      let provided: string | null = null;
      if (typeof header === "string") {
        const match = /^Bearer\s+(.+)$/i.exec(header.trim());
        if (match) provided = match[1];
      }
      if (provided === null || !safeTokenEqual(provided, config.apiToken)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      if (pathname === "/api/v1/lessons" && method === "GET") {
        sendJson(res, 200, lessons.list());
        return;
      }

      const review = /^\/api\/v1\/lessons\/(lsn_[a-f0-9]{24})\/review$/.exec(pathname);
      if (review && method === "POST") {
        const key = req.headers["x-lesson-review-key"];
        if (!config.lessonReviewHash || typeof key !== "string" ||
            !safeTokenEqual(createHash("sha256").update(key).digest("hex"), config.lessonReviewHash)) {
          sendJson(res, 403, { error: "UI review credentials required" });
          return;
        }
        const body = await readJsonBody(req);
        if (!body.ok) {
          sendJson(res, body.status, { error: body.error });
          return;
        }
        const data = body.value as Record<string, unknown> | null;
        if (!data || !isSeverity(data.severity) || (data.status !== "approved" && data.status !== "rejected")) {
          sendJson(res, 400, { error: "invalid lesson decision or severity" });
          return;
        }
        try {
          const result = await lessons.review(review[1], data.status, data.severity);
          if (result === "missing") sendJson(res, 404, { error: "unknown lesson" });
          else if (result === "conflict") sendJson(res, 409, { error: "lesson already reviewed" });
          else sendJson(res, 200, result);
        } catch (error) {
          const info = error as { status?: number; code?: string; retryAfter?: number; state?: string };
          if (typeof info.status === "number" && info.status >= 400 && info.status < 500) {
            if (typeof info.retryAfter === "number") res.setHeader("Retry-After", String(info.retryAfter));
            sendJson(res, info.status, {
              error: error instanceof Error ? error.message : "review blocked",
              ...(info.code ? { code: info.code } : {}),
              ...(typeof info.retryAfter === "number" ? { retry_after: info.retryAfter } : {}),
              ...(info.state ? { state: info.state } : {}),
            });
            return;
          }
          logger.warn(`Unable to save or publish review for ${review[1]}`);
          sendJson(res, 500, { error: "review or publication failed" });
        }
        return;
      }

      if (pathname === "/api/v1/training" || pathname.startsWith("/api/v1/training/")) {
        if (pathname === "/api/v1/training") {
          if (method === "GET") {
            sendJson(res, 200, training.getSummary());
            return;
          }
          if (method === "PUT") {
            if (!requireTrainingUiCredential(req, res, config)) return;
            const body = await readJsonBody(req);
            if (!body.ok) {
              sendJson(res, body.status, { error: body.error, code: "invalid_request" });
              return;
            }
            if (valueIsPlainObject(body.value) === false) {
              sendJson(res, 400, { error: "request body must be a JSON object", code: "invalid_request" });
              return;
            }
            const record = body.value as Record<string, unknown>;
            try {
              if (typeof record.enabled !== "boolean") {
                throw new TrainingError("enabled must be a boolean", {
                  status: 400,
                  code: "invalid_request",
                });
              }
              const expectedRevision = expectedSettingRevision(req, record);
              if (expectedRevision === null) {
                throw new TrainingError(
                  "an expected_revision or strong concrete If-Match revision is required",
                  { status: 400, code: "revision_required" },
                );
              }
              const result = await training.setEnabled(record.enabled, expectedRevision);
              const summary = training.getSummary();
              sendJson(res, 200, { ...summary, changed: result.changed });
            } catch (error) {
              sendTrainingFailure(res, error, config, logger);
            }
            return;
          }
          res.setHeader("Allow", "GET, PUT");
          sendJson(res, 405, { error: "method not allowed" });
          return;
        }

        if (pathname === "/api/v1/training/history") {
          if (method !== "GET") {
            res.setHeader("Allow", "GET");
            sendJson(res, 405, { error: "method not allowed" });
            return;
          }
          try {
            const limitParam = url.searchParams.get("limit");
            let limit = 20;
            if (limitParam !== null && limitParam !== "") {
              if (!/^\d+$/.test(limitParam)) {
                throw new TrainingError("limit must be an integer between 1 and 100", {
                  status: 400,
                  code: "invalid_limit",
                });
              }
              limit = Number(limitParam);
            }
            const cursorParam = url.searchParams.get("cursor");
            const cursor = cursorParam === null || cursorParam === "" ? null : cursorParam;
            sendJson(res, 200, training.listHistory({ limit, cursor }));
          } catch (error) {
            sendTrainingFailure(res, error, config, logger);
          }
          return;
        }

        const trainingUndo = /^\/api\/v1\/training\/history\/([^/]+)\/undo$/.exec(pathname);
        if (trainingUndo) {
          if (method !== "POST") {
            res.setHeader("Allow", "POST");
            sendJson(res, 405, { error: "method not allowed" });
            return;
          }
          if (!requireTrainingUiCredential(req, res, config)) return;
          const reviewId = decodeId(trainingUndo[1]);
          if (reviewId === null || reviewId.length === 0 || reviewId.length > 128) {
            sendJson(res, 400, { error: "invalid review id", code: "invalid_request" });
            return;
          }
          const body = await readJsonBody(req);
          if (!body.ok) {
            sendJson(res, body.status, { error: body.error, code: "invalid_request" });
            return;
          }
          if (!valueIsPlainObject(body.value)) {
            sendJson(res, 400, { error: "request body must be a JSON object", code: "invalid_request" });
            return;
          }
          const ifMatch = headerString(req, "if-match");
          if (ifMatch === null || ifMatch.trim().length === 0) {
            sendJson(res, 400, {
              error: "an exact current If-Match revision is required for undo",
              code: "revision_required",
            });
            return;
          }
          try {
            const result = await training.undoReview(reviewId, body.value, {
              expectedRevision: ifMatch,
            });
            if (typeof result.revision === "string" && result.revision.length > 0) {
              res.setHeader("ETag", `"${result.revision}"`);
            }
            sendJson(res, 200, result);
          } catch (error) {
            sendTrainingFailure(res, error, config, logger);
          }
          return;
        }

        const trainingDetail = /^\/api\/v1\/training\/history\/([^/]+)$/.exec(pathname);
        if (trainingDetail) {
          if (method !== "GET") {
            res.setHeader("Allow", "GET");
            sendJson(res, 405, { error: "method not allowed" });
            return;
          }
          const reviewId = decodeId(trainingDetail[1]);
          if (reviewId === null || reviewId.length === 0 || reviewId.length > 128) {
            sendJson(res, 400, { error: "invalid review id", code: "invalid_request" });
            return;
          }
          const detail = training.getReview(reviewId);
          if (detail === null) {
            sendJson(res, 404, { error: "review not found", code: "review_not_found" });
            return;
          }
          sendJson(res, 200, detail);
          return;
        }

        sendJson(res, 404, { error: "not found" });
        return;
      }

      const trainingReview = /^\/api\/v1\/tasks\/([^/]+)\/review$/.exec(pathname);
      if (trainingReview) {
        if (method !== "POST") {
          res.setHeader("Allow", "POST");
          sendJson(res, 405, { error: "method not allowed" });
          return;
        }
        if (!requireTrainingManagerCredential(req, res, config)) return;
        const taskId = decodeId(trainingReview[1]);
        if (taskId === null || taskId.length === 0 || taskId.length > 128) {
          sendJson(res, 400, { error: "invalid task id", code: "invalid_request" });
          return;
        }
        const body = await readJsonBody(req);
        if (!body.ok) {
          sendJson(res, body.status, { error: body.error, code: "invalid_request" });
          return;
        }
        if (!valueIsPlainObject(body.value)) {
          sendJson(res, 400, { error: "request body must be a JSON object", code: "invalid_request" });
          return;
        }
        const record = body.value as Record<string, unknown>;
        const ifMatch = headerString(req, "if-match");
        if (
          record.decision === "changed" &&
          (ifMatch === null || ifMatch.trim().length === 0)
        ) {
          sendJson(res, 400, {
            error: "an exact current If-Match revision is required for changed reviews",
            code: "revision_required",
          });
          return;
        }
        try {
          const detail = await training.submitReview(taskId, record, {
            expectedRevision: ifMatch,
          });
          let revision: string | null = null;
          if (detail.publication_status === "published" && detail.after_revision) {
            revision = detail.after_revision;
          } else if (detail.decision === "no_change") {
            revision = currentRoleRevision(config);
          } else {
            revision = currentRoleRevision(config);
          }
          if (revision) res.setHeader("ETag", `"${revision}"`);
          sendJson(res, 200, {
            ...detail,
            revision,
            publication_status: detail.publication_status,
          });
        } catch (error) {
          sendTrainingFailure(res, error, config, logger);
        }
        return;
      }

      if (pathname === "/api/v1/tasks") {
        if (method === "POST") {
          const body = await readJsonBody(req);
          if (!body.ok) {
            sendJson(res, body.status, { error: body.error });
            return;
          }
          const value = body.value;
          if (value === null || typeof value !== "object" || Array.isArray(value)) {
            sendJson(res, 400, { error: "request body must be a JSON object" });
            return;
          }
          const record = value as Record<string, unknown>;
          if (typeof record.message !== "string" || record.message.trim() === "") {
            sendJson(res, 400, { error: "message is required and must be a non-empty string" });
            return;
          }
          let idempotencyKey: string | null = null;
          if (record.idempotency_key !== undefined && record.idempotency_key !== null) {
            if (
              typeof record.idempotency_key !== "string" ||
              record.idempotency_key.trim() === ""
            ) {
              sendJson(res, 400, { error: "idempotency_key must be a non-empty string" });
              return;
            }
            idempotencyKey = record.idempotency_key;
          }

          try {
            const { task, created } = db.createTask(record.message, idempotencyKey);
            if (created) worker.notify();
            sendJson(res, created ? 201 : 200, task);
          } catch (error) {
            if (error instanceof LifecycleError) {
              if (error.retryAfter !== null) res.setHeader("Retry-After", String(error.retryAfter));
              sendJson(res, error.status, {
                error: error.message,
                code: error.code,
                ...(error.retryAfter !== null ? { retry_after: error.retryAfter } : {}),
                ...(error.state !== null ? { state: error.state } : {}),
              });
              return;
            }
            throw error;
          }
          return;
        }
        if (method === "GET") {
          const statusParam = url.searchParams.get("status");
          let status: TaskStatus | null = null;
          if (statusParam !== null && statusParam !== "") {
            if (!(TASK_STATUSES as readonly string[]).includes(statusParam)) {
              sendJson(res, 400, { error: "invalid status filter" });
              return;
            }
            status = statusParam as TaskStatus;
          }
          let limit = DEFAULT_LIST_LIMIT;
          const limitParam = url.searchParams.get("limit");
          if (limitParam !== null && limitParam !== "") {
            if (!/^\d+$/.test(limitParam)) {
              sendJson(res, 400, { error: "limit must be a positive integer" });
              return;
            }
            limit = Number(limitParam);
            if (!Number.isSafeInteger(limit) || limit < 1) {
              sendJson(res, 400, { error: "limit must be a positive integer" });
              return;
            }
          }
          const tasks = db.listTasks({ status, limit });
          sendJson(res, 200, tasks);
          return;
        }
        sendJson(res, 405, { error: "method not allowed" });
        return;
      }

      if (pathname === "/api/v1/lifecycle") {
        if (method !== "GET") {
          sendJson(res, 405, { error: "method not allowed" });
          return;
        }
        sendJson(res, 200, publicLifecycleSnapshot(db.getLifecycle()));
        return;
      }

      if (pathname === "/api/v1/status") {
        if (method !== "GET") {
          sendJson(res, 405, { error: "method not allowed" });
          return;
        }
        const counts = db.countByStatus();
        const runningTask = db.getRunningTask();
        const lifecycleSnapshot = db.getLifecycle();
        const readonly =
          url.searchParams.get("readonly") === "1" || url.searchParams.get("safe") === "1";
        let modelReady = false;
        try {
          modelReady = await runner.isModelReady();
        } catch {
          modelReady = false;
        }
        let sessionId: string | null = null;
        if (!readonly) {
          try {
            sessionId = await runner.getSessionId();
          } catch (error) {
            logger.warn(`Unable to resolve Pi session id: ${errorMessage(error)}`);
          }
        }
        const playwrightReady =
          config.playwright &&
          existsSync(path.join(config.playwrightBrowsersPath, ".ready"));

        sendJson(res, 200, {
          model_ready: modelReady,
          provider: config.provider,
          model: config.model,
          git_access: config.gitAccess,
          playwright_enabled: config.playwright,
          playwright_ready: playwrightReady,
          busy: runningTask !== null,
          current_task_id: runningTask?.id ?? null,
          queue_counts: counts,
          queued: counts.queued,
          running: counts.running,
          session_id: sessionId,
          admission_state: lifecycleSnapshot.state,
          lifecycle_protocol: lifecycleSnapshot.protocol,
          lifecycle_revision: lifecycleSnapshot.revision,
          workspace: config.workspace,
          uptime: Math.floor((Date.now() - startedAt) / 1000),
        });
        return;
      }

      if (pathname === "/api/v1/session/reset") {
        if (method !== "POST") {
          sendJson(res, 405, { error: "method not allowed" });
          return;
        }
        if (db.getRunningTask()) {
          sendJson(res, 409, { error: "cannot reset session while a task is running" });
          return;
        }
        const sessionId = await runner.resetSession();
        sendJson(res, 200, { session_id: sessionId });
        return;
      }

      if (pathname === "/api/v1/environment") {
        if (method !== "GET") {
          sendJson(res, 405, { error: "method not allowed" });
          return;
        }
        const environment = await memberEnvironment.getEnvironment();
        sendJson(res, 200, environment);
        return;
      }

      if (pathname === "/api/v1/containers") {
        if (method !== "GET") {
          sendJson(res, 405, { error: "method not allowed" });
          return;
        }
        try {
          const containers = await memberEnvironment.listContainers();
          sendJson(res, 200, containers);
        } catch (error) {
          if (error instanceof DockerEnvironmentError) {
            logger.warn(`Docker container list unavailable: ${error.message}`);
            sendJson(res, error.status, { error: error.message });
            return;
          }
          logger.warn(`Docker container list unavailable: ${errorMessage(error)}`);
          sendJson(res, 503, { error: "Docker environment unavailable" });
        }
        return;
      }

      const containerLogsMatch = /^\/api\/v1\/containers\/([^/]+)\/logs$/.exec(pathname);
      if (containerLogsMatch) {
        if (method !== "GET") {
          sendJson(res, 405, { error: "method not allowed" });
          return;
        }
        const id = decodeId(containerLogsMatch[1]);
        if (id === null || !isValidContainerId(id)) {
          sendJson(res, 400, { error: "invalid container id" });
          return;
        }
        const tailResult = parseLogTailParam(url.searchParams.get("tail"));
        if (!tailResult.ok) {
          sendJson(res, 400, { error: tailResult.error });
          return;
        }
        try {
          const logs = await memberEnvironment.getContainerLogs(id, tailResult.value);
          sendJson(res, 200, logs);
        } catch (error) {
          if (error instanceof DockerEnvironmentError) {
            logger.warn(`Docker container logs unavailable: ${error.message}`);
            sendJson(res, error.status, { error: error.message });
            return;
          }
          logger.warn(`Docker container logs unavailable: ${errorMessage(error)}`);
          sendJson(res, 503, { error: "Docker container logs unavailable" });
        }
        return;
      }

      const fileMatch = /^\/api\/v1\/files\/([^/]+)$/.exec(pathname);
      if (fileMatch) {
        if (method !== "GET" && method !== "PUT") {
          sendJson(res, 405, { error: "method not allowed" });
          return;
        }
        const kind = decodeId(fileMatch[1]);
        const spec = kind === null ? null : getDocumentSpec(config, kind);
        if (spec === null) {
          sendJson(res, 404, { error: "not found" });
          return;
        }
        if (method === "GET") {
          const result = readEffectiveDocument(config, kind as string);
          if (result.headers) {
            for (const [key, value] of Object.entries(result.headers)) res.setHeader(key, value);
          }
          sendJson(res, result.status, result.body);
          return;
        }

        const body = await readJsonBody(req);
        if (!body.ok) {
          sendJson(res, body.status, { error: body.error });
          return;
        }
        const value = body.value;
        if (value === null || typeof value !== "object" || Array.isArray(value)) {
          sendJson(res, 400, { error: "request body must be a JSON object" });
          return;
        }
        const record = value as Record<string, unknown>;
        if (typeof record.content !== "string") {
          sendJson(res, 400, { error: "content is required and must be a string" });
          return;
        }
        const ifMatchHeader = req.headers["if-match"];
        const ifMatch =
          typeof ifMatchHeader === "string"
            ? ifMatchHeader
            : Array.isArray(ifMatchHeader)
              ? ifMatchHeader[0]
              : null;
        const result = await writeEffectiveDocument(config, lessons, kind as string, record, {
          ifMatch,
          checkWriteAllowed: spec.isAgents ? () => requireWritableLifecycle(db) : undefined,
        });
        if (result.headers) {
          for (const [key, headerValue] of Object.entries(result.headers)) res.setHeader(key, headerValue);
        }
        sendJson(res, result.status, result.body);
        return;
      }

      const waitMatch = /^\/api\/v1\/tasks\/([^/]+)\/wait$/.exec(pathname);
      if (waitMatch) {
        if (method !== "GET") {
          sendJson(res, 405, { error: "method not allowed" });
          return;
        }
        const id = decodeId(waitMatch[1]);
        if (id === null) {
          sendJson(res, 400, { error: "invalid task id" });
          return;
        }
        const timeoutParam = url.searchParams.get("timeout");
        let timeoutSeconds = 30;
        if (timeoutParam !== null && timeoutParam !== "") {
          const parsed = Number(timeoutParam);
          if (!Number.isFinite(parsed) || parsed < 0) {
            sendJson(res, 400, { error: "timeout must be a non-negative number of seconds" });
            return;
          }
          timeoutSeconds = Math.min(60, parsed);
        }
        const task = await waitForTerminalTask(
          db,
          id,
          timeoutSeconds * 1000,
          shutdownController.signal,
        );
        if (!task) {
          sendJson(res, 404, { error: "task not found" });
          return;
        }
        sendJson(res, 200, task);
        return;
      }

      const cancelMatch = /^\/api\/v1\/tasks\/([^/]+)\/cancel$/.exec(pathname);
      if (cancelMatch) {
        if (method !== "POST") {
          sendJson(res, 405, { error: "method not allowed" });
          return;
        }
        const id = decodeId(cancelMatch[1]);
        if (id === null) {
          sendJson(res, 400, { error: "invalid task id" });
          return;
        }
        const task = await worker.requestCancel(id);
        if (!task) {
          sendJson(res, 404, { error: "task not found" });
          return;
        }
        sendJson(res, 200, task);
        return;
      }

      const taskMatch = /^\/api\/v1\/tasks\/([^/]+)$/.exec(pathname);
      if (taskMatch) {
        if (method !== "GET") {
          sendJson(res, 405, { error: "method not allowed" });
          return;
        }
        const id = decodeId(taskMatch[1]);
        if (id === null) {
          sendJson(res, 400, { error: "invalid task id" });
          return;
        }
        const task = db.getTask(id);
        if (!task) {
          sendJson(res, 404, { error: "task not found" });
          return;
        }
        sendJson(res, 200, task);
        return;
      }

      sendJson(res, 404, { error: "not found" });
      return;
    }

    sendJson(res, 404, { error: "not found" });
  }

  const host = options.host ?? "0.0.0.0";
  const requestedPort = options.port ?? config.port;
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.removeListener("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(requestedPort, host);
    });
  } catch (error) {
    if (lifecycleControl) {
      try {
        await lifecycleControl.close();
      } catch {
        // Ignore cleanup failures.
      }
      lifecycleControl = null;
    }
    if (ownsRunner) {
      try {
        await runner.dispose();
      } catch {
        // Ignore cleanup failures.
      }
    }
    if (ownsDb) db.close();
    throw error;
  }

  const address = server.address();
  const actualPort = address && typeof address === "object" ? address.port : requestedPort;
  worker.start();
  logger.info(
    `Listening on ${host}:${actualPort} (workspace=${config.workspace}, data=${config.dataDir})`,
  );

  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      shutdownController.abort();
      const serverClosed = new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
      try {
        await worker.shutdown();
      } catch (error) {
        logger.warn(`Worker shutdown error: ${errorMessage(error)}`);
      }
      if (lifecycleControl) {
        try {
          await lifecycleControl.close();
        } catch (error) {
          logger.warn(`Lifecycle control shutdown error: ${errorMessage(error)}`);
        }
        lifecycleControl = null;
      }
      server.closeAllConnections?.();
      await Promise.race([serverClosed, sleep(2000)]);
      if (ownsRunner) {
        try {
          await runner.dispose();
        } catch (error) {
          logger.warn(`Runner dispose error: ${errorMessage(error)}`);
        }
      }
      if (ownsDb) db.close();
    })();
    return closePromise;
  };

  return {
    config,
    db,
    runner,
    worker,
    training,
    server,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    close,
  };
}

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const logger = createLogger(config);
  const started = await startServer({ config, logger });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signal}, shutting down`);
    try {
      await started.close();
    } catch (error) {
      logger.error(`Shutdown error: ${errorMessage(error)}`);
    }
    process.exit(0);
  };

  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
}

const entryPath = process.argv[1];
if (entryPath && import.meta.url === pathToFileURL(entryPath).href) {
  main().catch((error) => {
    const logger = createLogger();
    logger.error(`Fatal startup error: ${redactSecrets(errorMessage(error), {})}`);
    process.exit(1);
  });
}
