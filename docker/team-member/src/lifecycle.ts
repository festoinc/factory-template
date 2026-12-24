import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { AppConfig, Logger } from "./config.js";
import {
  LifecycleError,
  type LifecycleSnapshot,
  type TaskStore,
} from "./db.js";
import type { LessonStore } from "./lessons.js";
import type { TrainingService } from "./training.js";
import {
  canonicalRoleDigest,
  readEffectiveDocument,
  writeEffectiveDocument,
} from "./document-service.js";
import { documentRevision } from "./documents.js";
import type { Worker } from "./worker.js";
import type { Runner } from "./pi-runner.js";

export const DEFAULT_LIFECYCLE_SOCKET = "/run/factory-lifecycle.sock";

export interface LifecycleControlOptions {
  socketPath?: string;
  db: TaskStore;
  config: AppConfig;
  lessons: LessonStore;
  worker: Worker;
  runner?: Runner;
  training?: TrainingService;
  logger: Logger;
}

function errorPayload(error: unknown): { status: number; body: Record<string, unknown> } {
  if (error instanceof LifecycleError) {
    return {
      status: error.status,
      body: {
        error: error.message,
        code: error.code,
        ...(error.retryAfter !== null ? { retry_after: error.retryAfter } : {}),
        ...(error.state !== null ? { state: error.state } : {}),
      },
    };
  }
  const info = error as { status?: number; code?: string; retryAfter?: number; state?: string; message?: string };
  return {
    status: typeof info.status === "number" ? info.status : 500,
    body: {
      error: info.message || "lifecycle operation failed",
      ...(info.code ? { code: info.code } : {}),
      ...(typeof info.retryAfter === "number" ? { retry_after: info.retryAfter } : {}),
      ...(info.state ? { state: info.state } : {}),
    },
  };
}

function revisionFor(content: string): string {
  return documentRevision(content);
}

export function publicLifecycleSnapshot(snapshot: LifecycleSnapshot): Record<string, unknown> {
  return {
    protocol: snapshot.protocol,
    state: snapshot.state,
    queued: snapshot.queued,
    running: snapshot.running,
    current_task_id: snapshot.current_task_id,
    revision: snapshot.revision,
  };
}

export async function processLifecycleRequest(
  request: Record<string, unknown>,
  options: LifecycleControlOptions,
): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  const { db, config, lessons, worker } = options;
  const action = typeof request.action === "string" ? request.action : "";
  const operationId = typeof request.operation_id === "string" ? request.operation_id : "";
  try {
    if (action === "status") {
      const snapshot = db.getLifecycle();
      return {
        ok: true,
        status: 200,
        body: { ...publicLifecycleSnapshot(snapshot), operation_id: snapshot.operation_id },
      };
    }
    if (action === "begin-drain") {
      return { ok: true, status: 200, body: { ...publicLifecycleSnapshot(db.beginDrain(operationId)), operation_id: operationId } };
    }
    if (action === "hold") {
      if (!worker.isIdle()) {
        throw new LifecycleError("member worker is not idle", { status: 409, code: "member_busy", state: db.getAdmissionState() });
      }
      const snapshot = db.hold(operationId);
      return { ok: true, status: 200, body: { ...publicLifecycleSnapshot(snapshot), operation_id: operationId } };
    }
    if (action === "resume") {
      const snapshot = db.resumeLifecycle(operationId);
      if (snapshot.state === "ready") {
        try {
          await options.training?.recoverPublications();
        } catch {
          // Training publication recovery is best-effort and must not block admission resume.
        }
        try {
          await lessons.retryUnpublished((id) => options.logger.warn(`Could not publish approved lesson ${id}`));
        } catch {
          // Publication retries are best-effort and must not block admission resume.
        }
      }
      return { ok: true, status: 200, body: publicLifecycleSnapshot(snapshot) };
    }
    if (action === "retire") {
      if (!worker.isIdle()) {
        throw new LifecycleError("member worker is not idle", { status: 409, code: "member_busy", state: db.getAdmissionState() });
      }
      const snapshot = db.retire(operationId);
      return { ok: true, status: 200, body: publicLifecycleSnapshot(snapshot) };
    }
    if (action === "claim") {
      const snapshot = db.claimForOperation(operationId);
      return { ok: true, status: 200, body: { ...publicLifecycleSnapshot(snapshot), operation_id: operationId } };
    }
    if (action === "probe") {
      let modelReady = false;
      if (options.runner) {
        try {
          modelReady = await options.runner.isModelReady();
        } catch {
          modelReady = false;
        }
      }
      let playwrightReady = false;
      if (config.playwright) {
        try {
          playwrightReady = fs.existsSync(path.join(config.playwrightBrowsersPath, ".ready"));
        } catch {
          playwrightReady = false;
        }
      }
      return {
        ok: true,
        status: 200,
        body: {
          model_ready: modelReady,
          provider: config.provider,
          model: config.model,
          playwright_enabled: config.playwright,
          playwright_ready: playwrightReady,
          git_access: config.gitAccess,
          docker_access: config.dockerAccess,
          lifecycle: publicLifecycleSnapshot(db.getLifecycle()),
        },
      };
    }
    if (action === "get-document") {
      const kind = typeof request.kind === "string" ? request.kind : "";
      const result = readEffectiveDocument(config, kind);
      if (result.status !== 200) return { ok: false, status: result.status, body: result.body };
      const content = String(result.body.content ?? "");
      const role = canonicalRoleDigest(content);
      return {
        ok: true,
        status: 200,
        body: {
          ...result.body,
          ...(role.ok ? { role_digest: role.digest } : {}),
        },
      };
    }
    if (action === "put-document") {
      const kind = typeof request.kind === "string" ? request.kind : "";
      const result = await writeEffectiveDocument(
        config,
        lessons,
        kind,
        { content: request.content },
        {
          ifMatch: typeof request.if_match === "string" ? request.if_match : null,
          allowEmptyRole: request.allow_empty_role === true,
        },
      );
      if (result.status !== 200) return { ok: false, status: result.status, body: result.body };
      const content = String(result.body.content ?? "");
      const role = canonicalRoleDigest(content);
      const revision = revisionFor(content);
      return {
        ok: true,
        status: 200,
        body: {
          ...result.body,
          revision,
          ...(role.ok ? { role_digest: role.digest } : {}),
        },
      };
    }
    return { ok: false, status: 400, body: { error: "unknown lifecycle action" } };
  } catch (error) {
    const failure = errorPayload(error);
    return { ok: false, status: failure.status, body: failure.body };
  }
}

export async function startLifecycleControl(options: LifecycleControlOptions): Promise<{
  socketPath: string;
  close(): Promise<void>;
}> {
  const socketPath = options.socketPath || options.config.lifecycleSocket || DEFAULT_LIFECYCLE_SOCKET;
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  try {
    fs.unlinkSync(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = async () => {
      if (settled) return;
      settled = true;
      let request: Record<string, unknown> = {};
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        if (raw.length > 512 * 1024) throw new Error("request too large");
        const parsed = raw ? JSON.parse(raw) : {};
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid request");
        request = parsed as Record<string, unknown>;
      } catch {
        if (!socket.destroyed) socket.end(`${JSON.stringify({ ok: false, status: 400, body: { error: "invalid lifecycle request" } })}\n`);
        return;
      }
      const response = await processLifecycleRequest(request, { ...options, socketPath });
      if (!socket.destroyed) socket.end(`${JSON.stringify(response)}\n`);
    };
    socket.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 512 * 1024) {
        socket.destroy();
        return;
      }
      chunks.push(chunk);
    });
    socket.on("end", () => { void finish(); });
    socket.on("error", () => { /* ignore client socket errors */ });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  try {
    fs.chmodSync(socketPath, 0o600);
  } catch {
    // Best effort; /run inside the member is private.
  }
  return {
    socketPath,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        if (typeof (server as net.Server & { closeAllConnections?: () => void }).closeAllConnections === "function") {
          (server as net.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
        }
      }),
  };
}
