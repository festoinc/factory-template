import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { parseCandidates } from "../dist/lessons.js";
import assert from "node:assert/strict";
import httpNode from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { format } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../dist/config.js";
import { TaskStore } from "../dist/db.js";
import { PiRunner, createMemberResourceLoader, createTaskBashTool } from "../dist/pi-runner.js";
import { startServer } from "../dist/server.js";
import {
  DOCKER_HOST_URL,
  DOCKER_SOCKET_PATH,
  DockerLifecycle,
  composeProjectNameForTask,
  parseDockerDaemonLabels,
  parseDockerInfoOutput,
} from "../dist/docker-lifecycle.js";
import { sanitizeTaskShellEnvironment } from "../dist/task-environment.js";
import {
  DEFAULT_LOG_TAIL,
  DockerEnvironmentError,
  MAX_LOG_BYTES,
  MAX_LOG_TAIL,
  MemberEnvironment,
  isValidContainerId,
  parseLogTailParam,
} from "../dist/docker-environment.js";
import { Worker } from "../dist/worker.js";

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeTempRoot(prefix = "team-member-smoke-") {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function cleanupRoot(root) {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors.
  }
}

function captureLogger() {
  const lines = [];
  const append = (level, args) => {
    lines.push(`${level} ${format(...args)}`);
  };
  return {
    lines,
    logger: {
      info: (...args) => append("INFO", args),
      warn: (...args) => append("WARN", args),
      error: (...args) => append("ERROR", args),
    },
  };
}

const silentLogger = { info() {}, warn() {}, error() {} };

function envFor(root, extra = {}) {
  return {
    DATA_DIR: path.join(root, "data"),
    WORKSPACE: path.join(root, "workspace"),
    ...extra,
  };
}

async function http(baseUrl, pathname, options = {}) {
  const headers = { ...(options.headers ?? {}) };
  if (options.token !== undefined && options.token !== null) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  let body;
  if (options.rawBody !== undefined) {
    body = options.rawBody;
    headers["Content-Type"] = "application/json";
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers["Content-Type"] = "application/json";
  }
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: options.method ?? "GET",
    headers,
    body,
    signal: options.signal ?? AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Keep text only.
  }
  return { status: response.status, headers: response.headers, text, json };
}

async function waitForTaskStatus(baseUrl, token, id, expected, timeoutMs = 5_000) {
  const target = Array.isArray(expected) ? expected : [expected];
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const response = await http(baseUrl, `/api/v1/tasks/${id}`, { token });
    if (response.status === 200 && response.json) {
      last = response.json;
      if (target.includes(response.json.status)) return response.json;
    }
    await sleep(25);
  }
  throw new Error(
    `Timed out waiting for task ${id} to reach ${target.join("/")}; last=${JSON.stringify(last)}`,
  );
}

class FakeRunner {
  constructor(db, logger = silentLogger) {
    this.db = db;
    this.logger = logger;
    this.handler = null;
  }

  async initialize() {}

  async isModelReady() {
    return true;
  }

  async getSessionId() {
    let id = this.db.getMeta("pi_session_id");
    if (!id) {
      id = `fake_session_${Math.random().toString(16).slice(2, 12)}`;
      this.db.setMeta("pi_session_id", id);
    }
    return id;
  }

  async resetSession() {
    const id = `fake_session_${Math.random().toString(16).slice(2, 12)}`;
    this.db.setMeta("pi_session_id", id);
    return id;
  }

  async runTask(context) {
    if (this.handler) return await this.handler(context);
    return { finalText: `completed: ${context.message}` };
  }

  async dispose() {}
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("config parsing and validation", async () => {
  const defaults = loadConfig({});
  assert.equal(defaults.port, 8080);
  assert.equal(defaults.workspace, "/workspace");
  assert.equal(defaults.dataDir, "/data");
  assert.equal(defaults.gitAccess, false);
  assert.equal(defaults.playwright, false);
  assert.equal(defaults.apiToken, null);
  assert.equal(defaults.provider, null);
  assert.equal(defaults.model, null);
  assert.equal(defaults.providerApiKey, null);

  const root = makeTempRoot();
  try {
    const config = loadConfig(
      envFor(root, {
        PORT: "9090",
        PROVIDER: "fake",
        MODEL: "fake-model",
        PROVIDER_API_KEY: "provider-secret-key",
        API_TOKEN: "api-secret-token",
        PLAYWRIGHT: "1",
        GIT_ACCESS: "1",
        GIT_REPO: "https://example.invalid/repo.git",
        GIT_SSH_KEY: "raw-key",
        GIT_SSH_KEY_FILE: "/tmp/key.pem",
        INSTRUCTION_FILE: "/var/role.md",
      }),
    );
    assert.equal(config.port, 9090);
    assert.equal(config.provider, "fake");
    assert.equal(config.model, "fake-model");
    assert.equal(config.providerApiKey, "provider-secret-key");
    assert.equal(config.apiToken, "api-secret-token");
    assert.equal(config.playwright, true);
    assert.equal(config.gitAccess, true);
    assert.equal(config.playwrightBrowsersPath, path.join(root, "data", "playwright"));
    assert.equal(config.agentDir, path.join(root, "data", "pi-agent"));
    assert.equal(config.dbPath, path.join(root, "data", "state.db"));
    assert.equal(config.workspace, path.join(root, "workspace"));

    assert.throws(() => loadConfig({ PLAYWRIGHT: "yes" }), /PLAYWRIGHT/);
    assert.throws(() => loadConfig({ GIT_ACCESS: "2" }), /GIT_ACCESS/);
    assert.throws(() => loadConfig({ PORT: "abc" }), /PORT/);
    assert.throws(() => loadConfig({ PORT: "0" }), /PORT/);
    assert.throws(() => loadConfig({ PORT: "70000" }), /PORT/);
  } finally {
    cleanupRoot(root);
  }
});

test("SQLite schema, migrations, queries, and restart recovery", async () => {
  const root = makeTempRoot();
  const dbPath = path.join(root, "data", "state.db");
  try {
    const store = new TaskStore(dbPath);
    const version = store.db.prepare("PRAGMA user_version").get();
    assert.equal(version.user_version, 3);
    const journal = store.db.prepare("PRAGMA journal_mode").get();
    assert.equal(String(journal.journal_mode).toLowerCase(), "wal");

    store.setMeta("k1", "v1");
    assert.equal(store.getMeta("k1"), "v1");
    store.setMeta("k1", "v2");
    assert.equal(store.getMeta("k1"), "v2");
    assert.equal(store.getMeta("missing"), null);

    const a = store.createTask("first task", "idem-1");
    assert.equal(a.created, true);
    assert.match(a.task.id, /^tsk_/);
    assert.equal(a.task.status, "queued");
    assert.equal(a.task.message, "first task");
    assert.equal(a.task.result, null);
    assert.equal(a.task.final_text, null);
    const duplicate = store.createTask("ignored different message", "idem-1");
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.task.id, a.task.id);
    assert.equal(duplicate.task.message, "first task");

    await sleep(5);
    const b = store.createTask("second task", null);
    await sleep(5);
    const c = store.createTask("third task", null);
    assert.equal(store.listTasks().length, 3);
    assert.equal(store.listTasks()[0].id, c.task.id);
    assert.equal(store.listTasks({ limit: 2 }).length, 2);
    assert.equal(store.listTasks({ status: "queued" }).length, 3);
    assert.equal(store.listTasks({ status: "done" }).length, 0);

    const claimed = store.claimNextQueuedTask();
    assert.equal(claimed.id, a.task.id);
    assert.equal(claimed.status, "running");
    assert.ok(claimed.started_at);
    store.setTaskResult(a.task.id, { outcome: "pass", summary: "done", artifacts: ["x"] });
    const done = store.markDone(a.task.id, "final answer");
    assert.equal(done.status, "done");
    assert.deepEqual(done.result, { outcome: "pass", summary: "done", artifacts: ["x"] });
    assert.equal(done.final_text, "final answer");
    assert.ok(done.finished_at);

    const claimedB = store.claimNextQueuedTask();
    assert.equal(claimedB.id, b.task.id);
    const failed = store.markFailed(b.task.id, "some failure", "partial");
    assert.equal(failed.status, "failed");
    assert.equal(failed.error, "some failure");
    assert.equal(failed.final_text, "partial");
    assert.ok(failed.finished_at);

    const cancelledQueued = store.markCancelledQueued(c.task.id);
    assert.equal(cancelledQueued.status, "cancelled");
    assert.ok(cancelledQueued.finished_at);

    const counts = store.countByStatus();
    assert.deepEqual(counts, {
      queued: 0,
      running: 0,
      done: 1,
      failed: 1,
      cancelled: 1,
      interrupted: 0,
    });

    const d = store.createTask("left running", "idem-running");
    const claimedD = store.claimNextQueuedTask();
    assert.equal(claimedD.id, d.task.id);
    assert.equal(claimedD.status, "running");
    store.close();

    const reopened = new TaskStore(dbPath);
    const persisted = reopened.getTask(a.task.id);
    assert.equal(persisted.status, "done");
    assert.deepEqual(persisted.result, { outcome: "pass", summary: "done", artifacts: ["x"] });
    const changed = reopened.recoverInterruptedTasks("interrupted by server restart");
    assert.equal(changed, 1);
    const interrupted = reopened.getTask(d.task.id);
    assert.equal(interrupted.status, "interrupted");
    assert.equal(interrupted.error, "interrupted by server restart");
    assert.ok(interrupted.finished_at);
    assert.equal(reopened.getTask("tsk_missing"), null);
    reopened.close();
  } finally {
    cleanupRoot(root);
  }
});

test("HTTP health and API_TOKEN-unset rejection", async () => {
  const root = makeTempRoot();
  try {
    const config = loadConfig(envFor(root, {}));
    const server = await startServer({ config, host: "127.0.0.1", port: 0, logger: silentLogger });
    try {
      const health = await http(server.url, "/health");
      assert.equal(health.status, 200);
      assert.deepEqual(health.json, { ok: true });

      for (const [method, pathname] of [
        ["GET", "/api/v1/status"],
        ["GET", "/api/v1/tasks"],
        ["POST", "/api/v1/tasks"],
        ["POST", "/api/v1/session/reset"],
        ["GET", "/api/v1/files/agents-md"],
        ["PUT", "/api/v1/files/project-md"],
      ]) {
        const response = await http(server.url, pathname, {
          method,
          body: method === "POST" ? { message: "x" } : method === "PUT" ? { content: "x" } : undefined,
        });
        assert.equal(response.status, 503);
        assert.deepEqual(response.json, { error: "API_TOKEN not configured" });
      }
    } finally {
      await server.close();
    }
  } finally {
    cleanupRoot(root);
  }
});

test("HTTP auth, validation, task lifecycle, idempotency, DB truth, and redaction", async () => {
  const root = makeTempRoot();
  const capture = captureLogger();
  let server;
  try {
    const config = loadConfig(
      envFor(root, {
        API_TOKEN: "secret-api-token",
        PROVIDER: "fake",
        MODEL: "fake-model",
        PROVIDER_API_KEY: "provider-secret-key",
      }),
    );
    const db = new TaskStore(config.dbPath);
    const fake = new FakeRunner(db, capture.logger);
    fake.handler = async (ctx) => {
      if (ctx.message === "report") {
        ctx.onResult({ outcome: "pass", summary: "implemented feature", artifacts: ["out.txt"] });
        return { finalText: "all done" };
      }
      if (ctx.message === "fail") {
        const error = new Error("model failed using provider-secret-key");
        error.finalText = "partial answer";
        throw error;
      }
      if (ctx.message === "text-only") {
        return { finalText: "only final text" };
      }
      return { finalText: "completed" };
    };

    server = await startServer({
      config,
      db,
      runner: fake,
      host: "127.0.0.1",
      port: 0,
      logger: capture.logger,
    });
    const base = server.url;
    const token = "secret-api-token";

    const health = await http(base, "/health");
    assert.equal(health.status, 200);
    assert.deepEqual(health.json, { ok: true });

    const noAuth = await http(base, "/api/v1/status");
    assert.equal(noAuth.status, 401);
    assert.deepEqual(noAuth.json, { error: "unauthorized" });

    const wrongAuth = await http(base, "/api/v1/status", { token: "wrong-token" });
    assert.equal(wrongAuth.status, 401);
    assert.deepEqual(wrongAuth.json, { error: "unauthorized" });

    const basicAuth = await http(base, "/api/v1/status", {
      headers: { Authorization: "Basic abc" },
    });
    assert.equal(basicAuth.status, 401);

    const unknownApi = await http(base, "/api/v1/unknown", { token });
    assert.equal(unknownApi.status, 404);
    const unknownOutside = await http(base, "/not-api");
    assert.equal(unknownOutside.status, 404);

    const status = await http(base, "/api/v1/status", { token });
    assert.equal(status.status, 200);
    assert.equal(status.json.model_ready, true);
    assert.equal(status.json.provider, "fake");
    assert.equal(status.json.model, "fake-model");
    assert.equal(status.json.git_access, false);
    assert.equal(status.json.playwright_enabled, false);
    assert.equal(status.json.playwright_ready, false);
    assert.equal(status.json.busy, false);
    assert.equal(status.json.current_task_id, null);
    assert.equal(status.json.queued, 0);
    assert.equal(status.json.running, 0);
    assert.equal(status.json.queue_counts.queued, 0);
    assert.equal(status.json.queue_counts.done, 0);
    assert.notEqual(status.json.session_id, null);
    assert.equal(status.json.workspace, config.workspace);
    assert.equal(typeof status.json.uptime, "number");
    assert.ok(!status.text.includes("secret-api-token"));
    assert.ok(!status.text.includes("provider-secret-key"));

    // Validation.
    const badJson = await http(base, "/api/v1/tasks", {
      method: "POST",
      token,
      rawBody: "{not json",
    });
    assert.equal(badJson.status, 400);
    const arrayBody = await http(base, "/api/v1/tasks", {
      method: "POST",
      token,
      body: [],
    });
    assert.equal(arrayBody.status, 400);
    for (const invalid of [
      {},
      { message: "" },
      { message: "   " },
      { message: 123 },
      { message: "ok", idempotency_key: "" },
      { message: "ok", idempotency_key: 7 },
    ]) {
      const response = await http(base, "/api/v1/tasks", {
        method: "POST",
        token,
        body: invalid,
      });
      assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(invalid)}`);
    }

    // Create -> wait -> done, with result stored and read from SQLite.
    const created = await http(base, "/api/v1/tasks", {
      method: "POST",
      token,
      body: { message: "report" },
    });
    assert.equal(created.status, 201);
    assert.match(created.json.id, /^tsk_/);
    assert.equal(created.json.message, "report");
    assert.equal(created.json.status, "queued");
    assert.equal(created.json.result, null);
    assert.equal(created.json.final_text, null);
    assert.equal(created.json.error, null);
    assert.equal(created.json.started_at, null);
    assert.equal(created.json.finished_at, null);
    assert.ok(created.json.created_at);

    const waited = await http(base, `/api/v1/tasks/${created.json.id}/wait?timeout=5`, { token });
    assert.equal(waited.status, 200);
    assert.equal(waited.json.status, "done");
    assert.deepEqual(waited.json.result, {
      outcome: "pass",
      summary: "implemented feature",
      artifacts: ["out.txt"],
    });
    assert.equal(waited.json.final_text, "all done");
    assert.equal(waited.json.message, "report");
    assert.ok(waited.json.started_at);
    assert.ok(waited.json.finished_at);

    const reader = new DatabaseSync(config.dbPath);
    try {
      const row = reader
        .prepare(
          "SELECT message, status, result, final_text, error, created_at, started_at, finished_at FROM tasks WHERE id = ?",
        )
        .get(created.json.id);
      assert.equal(row.message, "report");
      assert.equal(row.status, "done");
      assert.deepEqual(JSON.parse(row.result), waited.json.result);
      assert.equal(row.final_text, "all done");
      assert.equal(row.error, null);
      assert.equal(row.created_at, waited.json.created_at);
      assert.equal(row.started_at, waited.json.started_at);
      assert.equal(row.finished_at, waited.json.finished_at);
    } finally {
      reader.close();
    }

    const fetched = await http(base, `/api/v1/tasks/${created.json.id}`, { token });
    assert.equal(fetched.status, 200);
    assert.deepEqual(fetched.json, waited.json);

    // Idempotency duplicate returns existing record with 200.
    const firstIdem = await http(base, "/api/v1/tasks", {
      method: "POST",
      token,
      body: { message: "idempotent one", idempotency_key: "idem-42" },
    });
    assert.equal(firstIdem.status, 201);
    const secondIdem = await http(base, "/api/v1/tasks", {
      method: "POST",
      token,
      body: { message: "idempotent two", idempotency_key: "idem-42" },
    });
    assert.equal(secondIdem.status, 200);
    assert.equal(secondIdem.json.id, firstIdem.json.id);
    assert.equal(secondIdem.json.message, "idempotent one");
    await http(base, `/api/v1/tasks/${firstIdem.json.id}/wait?timeout=5`, { token });

    // Failure path redacts secrets and preserves final_text.
    const failing = await http(base, "/api/v1/tasks", {
      method: "POST",
      token,
      body: { message: "fail" },
    });
    assert.equal(failing.status, 201);
    const failed = await http(base, `/api/v1/tasks/${failing.json.id}/wait?timeout=5`, { token });
    assert.equal(failed.json.status, "failed");
    assert.match(failed.json.error, /model failed/);
    assert.ok(!failed.json.error.includes("provider-secret-key"));
    assert.match(failed.json.error, /\[REDACTED\]/);
    assert.equal(failed.json.final_text, "partial answer");
    assert.equal(failed.json.result, null);

    // Done without report_result still succeeds with result null and final_text stored.
    const textOnly = await http(base, "/api/v1/tasks", {
      method: "POST",
      token,
      body: { message: "text-only" },
    });
    const textOnlyDone = await http(base, `/api/v1/tasks/${textOnly.json.id}/wait?timeout=5`, {
      token,
    });
    assert.equal(textOnlyDone.json.status, "done");
    assert.equal(textOnlyDone.json.result, null);
    assert.equal(textOnlyDone.json.final_text, "only final text");

    // List newest first, filtering, and limits.
    const listAll = await http(base, "/api/v1/tasks", { token });
    assert.equal(listAll.status, 200);
    assert.ok(Array.isArray(listAll.json));
    assert.equal(listAll.json.length, 4);
    assert.equal(listAll.json[0].id, textOnly.json.id);
    const listTwo = await http(base, "/api/v1/tasks?limit=2", { token });
    assert.equal(listTwo.json.length, 2);
    const listDone = await http(base, "/api/v1/tasks?status=done", { token });
    assert.ok(listDone.json.every((task) => task.status === "done"));
    assert.ok(listDone.json.some((task) => task.id === created.json.id));
    const badStatus = await http(base, "/api/v1/tasks?status=bogus", { token });
    assert.equal(badStatus.status, 400);
    const badLimit = await http(base, "/api/v1/tasks?limit=0", { token });
    assert.equal(badLimit.status, 400);

    const missingTask = await http(base, "/api/v1/tasks/tsk_missing", { token });
    assert.equal(missingTask.status, 404);
    const missingWait = await http(base, "/api/v1/tasks/tsk_missing/wait", { token });
    assert.equal(missingWait.status, 404);
    const missingCancel = await http(base, "/api/v1/tasks/tsk_missing/cancel", {
      method: "POST",
      token,
    });
    assert.equal(missingCancel.status, 404);
    const badTimeout = await http(base, `/api/v1/tasks/${created.json.id}/wait?timeout=-1`, {
      token,
    });
    assert.equal(badTimeout.status, 400);

    // GET on wait/cancel/task with wrong methods.
    const wrongMethod = await http(base, `/api/v1/tasks/${created.json.id}/cancel`, { token });
    assert.equal(wrongMethod.status, 405);

    // Cancel a terminal task returns it unchanged.
    const cancelDone = await http(base, `/api/v1/tasks/${created.json.id}/cancel`, {
      method: "POST",
      token,
    });
    assert.equal(cancelDone.status, 200);
    assert.equal(cancelDone.json.status, "done");

    assert.ok(capture.lines.every((line) => !line.includes("secret-api-token")));
    assert.ok(capture.lines.every((line) => !line.includes("provider-secret-key")));
  } finally {
    if (server) await server.close();
    cleanupRoot(root);
  }
});

test("cancel queued and running tasks, long-poll timeout, and session reset", async () => {
  const root = makeTempRoot();
  let server;
  try {
    const config = loadConfig(envFor(root, { API_TOKEN: "token-cancel-test" }));
    const db = new TaskStore(config.dbPath);
    const fake = new FakeRunner(db, silentLogger);
    fake.handler = async (ctx) => {
      if (ctx.message === "block") {
        await new Promise((resolve, reject) => {
          const onAbort = () => reject(new Error("aborted"));
          if (ctx.signal.aborted) {
            onAbort();
            return;
          }
          ctx.signal.addEventListener("abort", onAbort, { once: true });
        });
        return { finalText: "released" };
      }
      return { finalText: "ok" };
    };

    server = await startServer({
      config,
      db,
      runner: fake,
      host: "127.0.0.1",
      port: 0,
      logger: silentLogger,
    });
    const base = server.url;
    const token = "token-cancel-test";

    const initialStatus = await http(base, "/api/v1/status", { token });
    const initialSessionId = initialStatus.json.session_id;

    const blocking = await http(base, "/api/v1/tasks", {
      method: "POST",
      token,
      body: { message: "block" },
    });
    assert.equal(blocking.status, 201);
    await waitForTaskStatus(base, token, blocking.json.id, "running");

    const busyStatus = await http(base, "/api/v1/status", { token });
    assert.equal(busyStatus.json.busy, true);
    assert.equal(busyStatus.json.current_task_id, blocking.json.id);
    assert.equal(busyStatus.json.running, 1);

    const queued = await http(base, "/api/v1/tasks", {
      method: "POST",
      token,
      body: { message: "queued behind block" },
    });
    assert.equal(queued.status, 201);

    // Wait timeout returns current non-terminal record from DB.
    const start = Date.now();
    const timedOut = await http(base, `/api/v1/tasks/${blocking.json.id}/wait?timeout=0.25`, {
      token,
    });
    const elapsed = Date.now() - start;
    assert.equal(timedOut.status, 200);
    assert.equal(timedOut.json.status, "running");
    assert.ok(elapsed >= 180, `expected wait to block, elapsed=${elapsed}`);

    const resetBusy = await http(base, "/api/v1/session/reset", { method: "POST", token });
    assert.equal(resetBusy.status, 409);

    // Cancel queued task.
    const cancelQueued = await http(base, `/api/v1/tasks/${queued.json.id}/cancel`, {
      method: "POST",
      token,
    });
    assert.equal(cancelQueued.status, 200);
    assert.equal(cancelQueued.json.status, "cancelled");
    assert.ok(cancelQueued.json.finished_at);

    // Cancel running task aborts the runner and marks cancelled.
    const cancelRunning = await http(base, `/api/v1/tasks/${blocking.json.id}/cancel`, {
      method: "POST",
      token,
    });
    assert.equal(cancelRunning.status, 200);
    assert.equal(cancelRunning.json.status, "cancelled");
    assert.ok(cancelRunning.json.finished_at);

    const idleStatus = await http(base, "/api/v1/status", { token });
    assert.equal(idleStatus.json.busy, false);
    assert.equal(idleStatus.json.current_task_id, null);
    assert.equal(idleStatus.json.queue_counts.cancelled, 2);
    assert.equal(idleStatus.json.queued, 0);
    assert.equal(idleStatus.json.running, 0);

    const waitedCancelled = await http(
      base,
      `/api/v1/tasks/${blocking.json.id}/wait?timeout=5`,
      { token },
    );
    assert.equal(waitedCancelled.status, 200);
    assert.equal(waitedCancelled.json.status, "cancelled");

    // Reset session when idle creates a fresh id and stores it in meta.
    const reset = await http(base, "/api/v1/session/reset", { method: "POST", token });
    assert.equal(reset.status, 200);
    assert.notEqual(reset.json.session_id, initialSessionId);
    assert.equal(db.getMeta("pi_session_id"), reset.json.session_id);
    const afterReset = await http(base, "/api/v1/status", { token });
    assert.equal(afterReset.json.session_id, reset.json.session_id);
  } finally {
    if (server) await server.close();
    cleanupRoot(root);
  }
});

test("restart preserves tasks, resumes queued work, and interrupts running work", async () => {
  const root = makeTempRoot();
  let server1;
  let server2;
  try {
    const config = loadConfig(envFor(root, { API_TOKEN: "restart-token" }));
    const db1 = new TaskStore(config.dbPath);
    const fake1 = new FakeRunner(db1, silentLogger);
    fake1.handler = async (ctx) => {
      if (ctx.message === "block-on-restart") {
        await new Promise((resolve, reject) => {
          const onAbort = () => reject(new Error("aborted"));
          if (ctx.signal.aborted) {
            onAbort();
            return;
          }
          ctx.signal.addEventListener("abort", onAbort, { once: true });
        });
      }
      return { finalText: "ok" };
    };

    server1 = await startServer({
      config,
      db: db1,
      runner: fake1,
      host: "127.0.0.1",
      port: 0,
      logger: silentLogger,
    });
    const token = "restart-token";

    const runningTask = await http(server1.url, "/api/v1/tasks", {
      method: "POST",
      token,
      body: { message: "block-on-restart" },
    });
    assert.equal(runningTask.status, 201);
    await waitForTaskStatus(server1.url, token, runningTask.json.id, "running");

    const queuedTask = await http(server1.url, "/api/v1/tasks", {
      method: "POST",
      token,
      body: { message: "queued-after-restart" },
    });
    assert.equal(queuedTask.status, 201);

    const statusBefore = await http(server1.url, "/api/v1/status", { token });
    const sessionId = statusBefore.json.session_id;

    await server1.close();
    server1 = null;

    // Graceful shutdown aborts active task -> interrupted, queued task remains queued.
    const inspect = new TaskStore(config.dbPath);
    assert.equal(inspect.getTask(runningTask.json.id).status, "interrupted");
    assert.equal(inspect.getTask(queuedTask.json.id).status, "queued");

    // Simulate a task left running by a crash.
    const crashTask = inspect.createTask("left-running-after-crash", "crash-key");
    inspect.db
      .prepare("UPDATE tasks SET status = 'running', started_at = ? WHERE id = ?")
      .run(new Date().toISOString(), crashTask.task.id);
    assert.equal(inspect.getTask(crashTask.task.id).status, "running");
    assert.equal(inspect.getTask(queuedTask.json.id).status, "queued");
    inspect.close();

    const db2 = new TaskStore(config.dbPath);
    const fake2 = new FakeRunner(db2, silentLogger);
    fake2.handler = async (ctx) => {
      if (ctx.message === "queued-after-restart") {
        ctx.onResult({ outcome: "pass", summary: "resumed after restart" });
        return { finalText: "resumed final text" };
      }
      return { finalText: "unexpected" };
    };
    server2 = await startServer({
      config,
      db: db2,
      runner: fake2,
      host: "127.0.0.1",
      port: 0,
      logger: silentLogger,
    });

    const resumed = await http(
      server2.url,
      `/api/v1/tasks/${queuedTask.json.id}/wait?timeout=5`,
      { token },
    );
    assert.equal(resumed.status, 200);
    assert.equal(resumed.json.status, "done");
    assert.deepEqual(resumed.json.result, { outcome: "pass", summary: "resumed after restart" });
    assert.equal(resumed.json.final_text, "resumed final text");

    const oldRunning = await http(server2.url, `/api/v1/tasks/${runningTask.json.id}`, { token });
    assert.equal(oldRunning.json.status, "interrupted");
    assert.match(oldRunning.json.error, /shutdown|interrupted/i);

    const crashRecovered = await http(server2.url, `/api/v1/tasks/${crashTask.task.id}`, { token });
    assert.equal(crashRecovered.json.status, "interrupted");
    assert.equal(crashRecovered.json.error, "interrupted by server restart");

    const list = await http(server2.url, "/api/v1/tasks", { token });
    assert.ok(list.json.some((task) => task.id === runningTask.json.id));
    assert.ok(list.json.some((task) => task.id === queuedTask.json.id));
    assert.ok(list.json.some((task) => task.id === crashTask.task.id));

    const statusAfter = await http(server2.url, "/api/v1/status", { token });
    assert.equal(statusAfter.json.session_id, sessionId);
  } finally {
    if (server1) await server1.close();
    if (server2) await server2.close();
    cleanupRoot(root);
  }
});

test("real PiRunner startup without provider config fails tasks clearly", async () => {
  const root = makeTempRoot();
  const capture = captureLogger();
  let server;
  try {
    const config = loadConfig(envFor(root, { API_TOKEN: "no-model-token" }));
    server = await startServer({
      config,
      host: "127.0.0.1",
      port: 0,
      logger: capture.logger,
    });

    const health = await http(server.url, "/health");
    assert.equal(health.status, 200);
    const status = await http(server.url, "/api/v1/status", { token: "no-model-token" });
    assert.equal(status.status, 200);
    assert.equal(status.json.model_ready, false);
    assert.equal(status.json.provider, null);
    assert.equal(status.json.model, null);

    const created = await http(server.url, "/api/v1/tasks", {
      method: "POST",
      token: "no-model-token",
      body: { message: "should fail clearly" },
    });
    assert.equal(created.status, 201);
    const waited = await http(
      server.url,
      `/api/v1/tasks/${created.json.id}/wait?timeout=5`,
      { token: "no-model-token" },
    );
    assert.equal(waited.json.status, "failed");
    assert.match(waited.json.error, /Model not configured/);
    assert.match(waited.json.error, /PROVIDER/);
    assert.equal(waited.json.result, null);
  } finally {
    if (server) await server.close();
    cleanupRoot(root);
  }
});

test("PiRunner reports invalid model config as not ready without leaking keys", async () => {
  const root = makeTempRoot();
  const capture = captureLogger();
  try {
    const config = loadConfig(
      envFor(root, {
        PROVIDER: "definitely-not-a-real-provider",
        MODEL: "not-a-model",
        PROVIDER_API_KEY: "invalid-config-secret-key",
      }),
    );
    const db = new TaskStore(config.dbPath);
    const runner = new PiRunner({ config, db, logger: capture.logger });
    await runner.initialize();
    assert.equal(await runner.isModelReady(), false);
    const controller = new AbortController();
    await assert.rejects(
      runner.runTask({
        taskId: "tsk_test",
        message: "hi",
        signal: controller.signal,
        onResult() {},
      }),
      (error) => {
        assert.match(error.message, /Model configuration is invalid|Unknown model/);
        assert.ok(!error.message.includes("invalid-config-secret-key"));
        return true;
      },
    );
    await runner.dispose();
    db.close();
    assert.ok(capture.lines.every((line) => !line.includes("invalid-config-secret-key")));
  } finally {
    cleanupRoot(root);
  }
});

test("PiRunner persists current Pi session id in SQLite meta and keeps old sessions on reset", async () => {
  const root = makeTempRoot();
  try {
    const config = loadConfig(envFor(root, {}));
    mkdirSync(config.workspace, { recursive: true });
    mkdirSync(config.agentDir, { recursive: true });
    mkdirSync(config.sessionDir, { recursive: true });

    const db = new TaskStore(config.dbPath);
    const runner = new PiRunner({ config, db, logger: silentLogger });
    const sessionId = await runner.getSessionId();
    assert.ok(sessionId.length > 0);
    assert.equal(db.getMeta("pi_session_id"), sessionId);

    // Create a real persisted Pi session file with this id.
    const manager = SessionManager.create(config.workspace, config.sessionDir, { id: sessionId });
    manager.appendMessage({
      role: "user",
      content: [{ type: "text", text: "remember this context" }],
      timestamp: Date.now(),
    });
    const sessionFile = manager.getSessionFile();
    assert.ok(sessionFile);
    assert.ok(existsSync(sessionFile));
    await runner.dispose();
    db.close();

    const db2 = new TaskStore(config.dbPath);
    const runner2 = new PiRunner({ config, db: db2, logger: silentLogger });
    assert.equal(await runner2.getSessionId(), sessionId);
    assert.equal(db2.getMeta("pi_session_id"), sessionId);

    const newSessionId = await runner2.resetSession();
    assert.notEqual(newSessionId, sessionId);
    assert.equal(db2.getMeta("pi_session_id"), newSessionId);
    assert.ok(existsSync(sessionFile), "old session file must be kept");
    await runner2.dispose();
    db2.close();
  } finally {
    cleanupRoot(root);
  }
});

test("member resource loader injects only staged instructions and ignores workspace AGENTS.md", async () => {
  const root = makeTempRoot();
  try {
    const config = loadConfig(envFor(root, {}));
    mkdirSync(config.workspace, { recursive: true });
    mkdirSync(config.agentDir, { recursive: true });
    writeFileSync(
      path.join(config.workspace, "AGENTS.md"),
      "# MANAGER CONTEXT\nThis must not be loaded by the member.",
    );
    const instructions = "# Role Instructions\nROLE_STAGED_LINE_42\nBe thorough.";
    writeFileSync(path.join(config.agentDir, "AGENTS.md"), instructions);

    const loader = createMemberResourceLoader(config, SettingsManager.inMemory());
    await loader.reload();
    const agentsFiles = loader.getAgentsFiles().agentsFiles;
    assert.equal(agentsFiles.length, 1);
    assert.equal(agentsFiles[0].path, path.join(config.agentDir, "AGENTS.md"));
    assert.equal(agentsFiles[0].content, instructions);
    assert.ok(!agentsFiles[0].content.includes("MANAGER CONTEXT"));
    assert.ok(!agentsFiles.some((file) => file.path.includes(config.workspace)));

    const systemPrompt = loader.getSystemPrompt();
    assert.ok(systemPrompt);
    assert.match(systemPrompt, /team member/i);
    assert.match(systemPrompt, /report_result/);
    assert.ok(systemPrompt.includes(config.workspace));

    // Without staged instructions, no context files are loaded at all.
    const config2 = loadConfig(
      envFor(`${root}-other`, { WORKSPACE: path.join(root, "workspace2") }),
    );
    mkdirSync(config2.workspace, { recursive: true });
    mkdirSync(config2.agentDir, { recursive: true });
    writeFileSync(path.join(config2.workspace, "AGENTS.md"), "MANAGER ONLY");
    const loader2 = createMemberResourceLoader(config2, SettingsManager.inMemory());
    await loader2.reload();
    assert.deepEqual(loader2.getAgentsFiles().agentsFiles, []);
  } finally {
    cleanupRoot(root);
    cleanupRoot(`${root}-other`);
  }
});

const mockCandidate = { severity: "normal", title: "Test", lesson: "REVIEWED_RULE_SENTINEL" };
const reviewKey = "test-review-key";
const reviewHash = createHash("sha256").update(reviewKey).digest("hex");

test("lesson candidates validate, migrate, review once, and recover incomplete publication", async () => {
  const root = makeTempRoot();
  const token = "member-api-secret";
  const config = loadConfig(envFor(root, { API_TOKEN: token, LESSON_REVIEW_HASH: reviewHash }));
  const options = { config, host: "127.0.0.1", port: 0, logger: silentLogger };
  const agents = path.join(config.agentDir, "AGENTS.md");
  const folder = path.join(config.dataDir, "lessons");
  let server;
  try {
    for (const lesson of [token, "two\nlines", "a".repeat(601), "<!-- LESSONS:END -->", " "]) {
      assert.throws(() => parseCandidates([{ ...mockCandidate, lesson }], config));
    }
    assert.throws(() => parseCandidates([{ ...mockCandidate, severity: "other" }]));
    const old = new TaskStore(config.dbPath);
    old.setMeta("upgrade", "preserved");
    old.db.exec("DROP TABLE lesson_candidates; PRAGMA user_version=1;");
    old.close();
    server = await startServer(options);
    const { db } = server;
    assert.equal(db.getMeta("upgrade"), "preserved");
    writeFileSync(agents, "# Original role");
    const { task } = db.createTask("review");
    db.claimNextQueuedTask();
    const list = async () => (await http(server.url, "/api/v1/lessons", { token })).json;
    assert.equal((await http(server.url, "/api/v1/lessons")).status, 401);
    db.setTaskResult(task.id, { lesson_candidates: [{ ...mockCandidate, lesson: "old report" }] });
    const proposals = ["tip", "rule", "discard", "retry", "tip"].map((lesson) => ({ ...mockCandidate, lesson }));
    db.setTaskResult(task.id, { outcome: "fail", lesson_candidates: proposals });
    assert.deepEqual(await list(), []);
    db.markDone(task.id, null);
    const rows = await list();
    assert.equal(rows.length, 4);
    assert.ok(rows.every((row) => row.status === "pending" && !row.reviewed_at));
    const byName = (name) => rows.find((row) => row.lesson === name);
    const review = (name, severity, status = "approved", key = reviewKey) =>
      http(server.url, `/api/v1/lessons/${byName(name).id}/review`, {
        token, method: "POST", headers: { "X-Lesson-Review-Key": key }, body: { severity, status },
      });
    assert.equal((await review("rule", "critical", "approved", token)).status, 403);
    assert.equal((await review("rule", "../bad")).status, 400);
    assert.equal((await review("discard", "critical", "rejected")).status, 200);
    assert.equal((await review("discard", "normal")).status, 409);
    assert.equal(readFileSync(agents, "utf8"), "# Original role");
    assert.ok(!existsSync(folder));

    const approved = await review("tip", "important");
    assert.equal(approved.json.proposed_severity, "normal");
    assert.equal(approved.json.severity, "important");
    assert.ok(approved.json.published_at);
    assert.match(readFileSync(path.join(folder, "important", approved.json.id + ".md"), "utf8"), /tip/);
    assert.equal((await review("rule", "critical")).status, 200);
    assert.equal((await review("rule", "critical")).status, 200);
    const put = async (content) => http(server.url, "/api/v1/files/agents-md", {
      token, method: "PUT", body: { content },
    });
    const content = (await put("# New role")).json.content;
    assert.ok(content.startsWith("# New role"));
    assert.equal(content.split("] rule").length, 2);
    assert.ok(content.endsWith("Project details are available in /var/project.md\n"));
    assert.equal((await put(content)).json.content, content);
    assert.ok(!content.includes("discard"));

    const blocked = path.join(folder, "normal");
    writeFileSync(blocked, "block folder creation");
    assert.equal((await review("retry", "normal")).status, 500);
    const incomplete = (await list()).find((row) => row.lesson === "retry");
    assert.equal(incomplete.status, "approved");
    assert.equal(incomplete.published_at, null);
    rmSync(blocked);
    await server.close();
    server = await startServer(options);
    const recovered = await list();
    assert.ok(recovered.find((row) => row.id === incomplete.id).published_at);
    assert.equal(recovered.find((row) => row.lesson === "discard").status, "rejected");
    assert.deepEqual(readdirSync(blocked), [incomplete.id + ".md"]);
  } finally {
    if (server) await server.close();
    cleanupRoot(root);
  }
});

test("real PiRunner SDK loop with local mock provider: report_result, fresh per-task sessions, and session id persistence across restart", async () => {
  const root = makeTempRoot();
  let server;
  let mockServer;
  try {
    const requests = [];

    mockServer = httpNode.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}");
        requests.push(parsed);
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const send = (chunk) => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        const base = {
          id: "chatcmpl-mock",
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: "mock-model",
        };
        const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
        const last = messages[messages.length - 1];
        const contentText = (content) => {
          if (typeof content === "string") return content;
          if (Array.isArray(content)) {
            return content
              .map((part) => (typeof part?.text === "string" ? part.text : ""))
              .join("");
          }
          return JSON.stringify(content ?? "");
        };
        const lastUser = [...messages].reverse().find((message) => message.role === "user");
        const lastUserContent = contentText(lastUser?.content);

        if (last?.role === "user" && lastUserContent.includes("First mock task")) {
          send({
            ...base,
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_mock_1",
                      type: "function",
                      function: { name: "report_result", arguments: "" },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          });
          send({
            ...base,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      function: {
                        arguments: JSON.stringify({
                          outcome: "pass",
                          summary: "mock task complete",
                          artifacts: ["mock.txt"],
                          lesson_candidates: [mockCandidate],
                        }),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          });
          send({
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          });
        } else if (last?.role === "tool") {
          send({
            ...base,
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "Final mock answer" },
                finish_reason: null,
              },
            ],
          });
          send({
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          });
        } else {
          const answer = `Answer to: ${lastUserContent}`;
          send({
            ...base,
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: answer },
                finish_reason: null,
              },
            ],
          });
          send({
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          });
        }
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const mockPort = mockServer.address().port;

    const config = loadConfig(
      envFor(root, {
        API_TOKEN: "mock-api-token",
        LESSON_REVIEW_HASH: reviewHash,
        PROVIDER: "mock",
        MODEL: "mock-model",
        PROVIDER_API_KEY: "mock-provider-key",
      }),
    );
    mkdirSync(config.agentDir, { recursive: true });
    mkdirSync(config.workspace, { recursive: true });
    writeFileSync(
      path.join(config.agentDir, "models.json"),
      JSON.stringify({
        providers: {
          mock: {
            baseUrl: `http://127.0.0.1:${mockPort}/v1`,
            api: "openai-completions",
            apiKey: "mock-key",
            models: [
              {
                id: "mock-model",
                name: "Mock Model",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128000,
                maxTokens: 8192,
              },
            ],
          },
        },
      }),
    );
    writeFileSync(
      path.join(config.agentDir, "AGENTS.md"),
      "# Staged role\nROLE_STAGED_MOCK_SENTINEL\n",
    );
    writeFileSync(path.join(config.workspace, "AGENTS.md"), "MANAGER_ONLY_SENTINEL\n");

    server = await startServer({
      config,
      host: "127.0.0.1",
      port: 0,
      logger: silentLogger,
    });
    const token = "mock-api-token";

    const status = await http(server.url, "/api/v1/status", { token });
    assert.equal(status.json.model_ready, true);
    const sessionId = status.json.session_id;
    assert.ok(sessionId);

    const first = await http(server.url, "/api/v1/tasks", {
      method: "POST",
      token,
      body: { message: "First mock task please report" },
    });
    assert.equal(first.status, 201);
    const firstDone = await http(server.url, `/api/v1/tasks/${first.json.id}/wait?timeout=10`, {
      token,
    });
    assert.equal(firstDone.json.status, "done");
    assert.deepEqual(firstDone.json.result, {
      outcome: "pass",
      summary: "mock task complete",
      artifacts: ["mock.txt"],
      lesson_candidates: [mockCandidate],
    });
    assert.equal(firstDone.json.final_text, "Final mock answer");
    assert.equal(firstDone.json.error, null);

    assert.ok(requests.length >= 2);
    const firstRequest = requests[0];
    const systemText = JSON.stringify(
      firstRequest.messages.find((message) => message.role === "system")?.content ?? "",
    );
    assert.ok(systemText.includes("ROLE_STAGED_MOCK_SENTINEL"));
    assert.ok(!systemText.includes("MANAGER_ONLY_SENTINEL"));
    const toolNames = (firstRequest.tools ?? []).map(
      (tool) => tool.function?.name ?? tool.name,
    );
    assert.deepEqual(toolNames.sort(), ["bash", "edit", "read", "report_result", "write"]);

    const candidates = await http(server.url, "/api/v1/lessons", { token });
    assert.equal(candidates.json.length, 1);
    const candidate = candidates.json[0];
    assert.equal(candidate.status, "pending");
    assert.equal(candidate.task_id, first.json.id);
    assert.ok(!readFileSync(path.join(config.agentDir, "AGENTS.md"), "utf8").includes(mockCandidate.lesson));
    const decision = await http(server.url, `/api/v1/lessons/${candidate.id}/review`, {
      method: "POST", token, headers: { "X-Lesson-Review-Key": reviewKey },
      body: { status: "approved", severity: "critical" },
    });
    assert.equal(decision.status, 200);
    const second = await http(server.url, "/api/v1/tasks", {
      method: "POST",
      token,
      body: { message: "Second mock question" },
    });
    const secondDone = await http(server.url, `/api/v1/tasks/${second.json.id}/wait?timeout=10`, {
      token,
    });
    assert.equal(secondDone.json.status, "done");
    assert.equal(secondDone.json.result, null);
    assert.equal(secondDone.json.final_text, "Answer to: Second mock question");
    const secondRequest = requests[requests.length - 1];
    const secondHistory = JSON.stringify(secondRequest.messages);
    assert.ok(!secondHistory.includes("First mock task please report"));
    assert.ok(!secondHistory.includes("Final mock answer"));
    assert.ok(secondHistory.includes("Second mock question"));
    assert.ok(secondHistory.includes(mockCandidate.lesson));
    const secondStatus = await http(server.url, "/api/v1/status", { token });
    const secondSessionId = secondStatus.json.session_id;
    assert.notEqual(secondSessionId, sessionId);

    const sessionDirEntries = readdirSync(config.sessionDir);
    assert.ok(sessionDirEntries.some((entry) => entry.endsWith(".jsonl")));

    await server.close();
    server = null;

    // Restart with the same /data and verify the latest session id is persisted.
    server = await startServer({
      config,
      host: "127.0.0.1",
      port: 0,
      logger: silentLogger,
    });
    const statusAfter = await http(server.url, "/api/v1/status", { token });
    assert.equal(statusAfter.json.session_id, secondSessionId);

    const third = await http(server.url, "/api/v1/tasks", {
      method: "POST",
      token,
      body: { message: "Third question after restart" },
    });
    const thirdDone = await http(server.url, `/api/v1/tasks/${third.json.id}/wait?timeout=10`, {
      token,
    });
    assert.equal(thirdDone.json.status, "done");
    assert.equal(thirdDone.json.final_text, "Answer to: Third question after restart");
    const thirdRequest = requests[requests.length - 1];
    const thirdHistory = JSON.stringify(thirdRequest.messages);
    assert.ok(!thirdHistory.includes("Second mock question"));
    assert.ok(!thirdHistory.includes("Answer to: Second mock question"));
    assert.ok(thirdHistory.includes("Third question after restart"));
    const thirdStatus = await http(server.url, "/api/v1/status", { token });
    assert.notEqual(thirdStatus.json.session_id, secondSessionId);
  } finally {
    if (server) await server.close();
    if (mockServer) {
      await new Promise((resolve) => mockServer.close(resolve));
    }
    cleanupRoot(root);
  }
});

function startSimpleMockProvider(requests) {
  const server = httpNode.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}");
      requests.push(parsed);
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const send = (chunk) => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      const base = {
        id: "chatcmpl-mock-reload",
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "mock-model",
      };
      const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
      const contentText = (content) => {
        if (typeof content === "string") return content;
        if (Array.isArray(content)) {
          return content
            .map((part) => (typeof part?.text === "string" ? part.text : ""))
            .join("");
        }
        return JSON.stringify(content ?? "");
      };
      const lastUser = [...messages].reverse().find((message) => message.role === "user");
      const lastUserContent = contentText(lastUser?.content);
      send({
        ...base,
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: `Answer to: ${lastUserContent}` },
            finish_reason: null,
          },
        ],
      });
      send({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  return server;
}

test("member document API auth, methods, validation, limits, pointer handling, missing docs, and redaction", async () => {
  const root = makeTempRoot();
  const capture = captureLogger();
  let server;
  try {
    const config = loadConfig(envFor(root, { API_TOKEN: "doc-secret-token" }));
    const db = new TaskStore(config.dbPath);
    const fake = new FakeRunner(db, capture.logger);
    server = await startServer({
      config,
      db,
      runner: fake,
      host: "127.0.0.1",
      port: 0,
      logger: capture.logger,
    });
    const base = server.url;
    const token = "doc-secret-token";

    const noAuth = await http(base, "/api/v1/files/project-md");
    assert.equal(noAuth.status, 401);
    assert.deepEqual(noAuth.json, { error: "unauthorized" });
    const wrongAuth = await http(base, "/api/v1/files/project-md", { token: "wrong" });
    assert.equal(wrongAuth.status, 401);
    const basicAuth = await http(base, "/api/v1/files/project-md", {
      headers: { Authorization: "Basic abc" },
    });
    assert.equal(basicAuth.status, 401);

    for (const kind of ["agents-md", "project-md", "tasks-guide"]) {
      const missing = await http(base, `/api/v1/files/${kind}`, { token });
      assert.equal(missing.status, 404);
      assert.deepEqual(missing.json, { error: "not found" });
    }
    for (const method of ["POST", "DELETE", "PATCH"]) {
      const wrongMethod = await http(base, "/api/v1/files/project-md", {
        method,
        token,
        body: method === "POST" ? { content: "x" } : undefined,
      });
      assert.equal(wrongMethod.status, 405);
    }
    const unknownKind = await http(base, "/api/v1/files/unknown-kind", { token });
    assert.equal(unknownKind.status, 404);
    const unknownKindPut = await http(base, "/api/v1/files/unknown-kind", {
      method: "PUT",
      token,
      body: { content: "x" },
    });
    assert.equal(unknownKindPut.status, 404);

    const invalidJson = await http(base, "/api/v1/files/project-md", {
      method: "PUT",
      token,
      rawBody: "{not json",
    });
    assert.equal(invalidJson.status, 400);
    const invalidUtf8 = await http(base, "/api/v1/files/project-md", {
      method: "PUT",
      token,
      rawBody: Buffer.concat([
        Buffer.from('{"content":"'),
        Buffer.from([0xff]),
        Buffer.from('"}'),
      ]),
    });
    assert.equal(invalidUtf8.status, 400);
    for (const invalid of [
      [],
      {},
      { content: 123 },
      { content: null },
      { content: "" },
      { content: "   \n\t " },
      { content: "NUL\u0000BYTE" },
    ]) {
      const response = await http(base, "/api/v1/files/project-md", {
        method: "PUT",
        token,
        body: invalid,
      });
      assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(invalid)}`);
    }
    const pointerOnly = await http(base, "/api/v1/files/agents-md", {
      method: "PUT",
      token,
      body: {
        content:
          "Please read how to work with tasks here: /var/how_to_work_with_tasks.md\n\nProject details are available in /var/project.md\n",
      },
    });
    assert.equal(pointerOnly.status, 400);
    const tooLarge = await http(base, "/api/v1/files/project-md", {
      method: "PUT",
      token,
      body: { content: "a".repeat(256 * 1024 + 1) },
    });
    assert.equal(tooLarge.status, 413);
    const tooLargeAgents = await http(base, "/api/v1/files/agents-md", {
      method: "PUT",
      token,
      body: { content: "a".repeat(256 * 1024 + 1) },
    });
    assert.equal(tooLargeAgents.status, 413);

    const projectContent = "# Project\nSENSITIVE_DOC_CONTENT_SENTINEL\n";
    const putProject = await http(base, "/api/v1/files/project-md", {
      method: "PUT",
      token,
      body: { content: projectContent },
    });
    assert.equal(putProject.status, 200);
    assert.deepEqual(putProject.json, {
      file: "project-md",
      filename: "PROJECT.md",
      content: projectContent,
    });
    const getProject = await http(base, "/api/v1/files/project-md", { token });
    assert.equal(getProject.status, 200);
    assert.equal(getProject.json.content, projectContent);
    const projectPath = path.join(config.dataDir, "docs", "project.md");
    assert.equal(readFileSync(projectPath, "utf8"), projectContent);
    assert.equal(statSync(projectPath).mode & 0o777, 0o644);
    assert.deepEqual(readdirSync(path.join(config.dataDir, "docs")), ["project.md"]);

    const tasksContent = "# Tasks guide\nCustom tasks guide.\n";
    const putTasks = await http(base, "/api/v1/files/tasks-guide", {
      method: "PUT",
      token,
      body: { content: tasksContent },
    });
    assert.equal(putTasks.status, 200);
    assert.equal(putTasks.json.filename, "how_to_work_with_tasks.md");
    assert.equal(putTasks.json.content, tasksContent);
    const getTasks = await http(base, "/api/v1/files/tasks-guide", { token });
    assert.equal(getTasks.status, 200);
    assert.equal(getTasks.json.content, tasksContent);

    const pointerBlock =
      "Please read how to work with tasks here: /var/how_to_work_with_tasks.md\n\nProject details are available in /var/project.md\n";
    const role = "# Role Instructions\nDo the work.";
    const expectedAgents = `${role}\n\n${pointerBlock}`;
    const putAgents = await http(base, "/api/v1/files/agents-md", {
      method: "PUT",
      token,
      body: { content: role },
    });
    assert.equal(putAgents.status, 200);
    assert.deepEqual(putAgents.json, {
      file: "agents-md",
      filename: "AGENTS.md",
      content: expectedAgents,
    });
    assert.ok(putAgents.json.content.endsWith("\n"));
    assert.equal(
      putAgents.json.content.split("Please read how to work with tasks here: /var/how_to_work_with_tasks.md").length - 1,
      1,
    );
    assert.equal(
      putAgents.json.content.split("Project details are available in /var/project.md").length - 1,
      1,
    );
    assert.ok(
      putAgents.json.content.indexOf("Please read how to work with tasks here:") <
        putAgents.json.content.indexOf("Project details are available in /var/project.md"),
    );

    // Submitting the full effective file is idempotent.
    const idempotent = await http(base, "/api/v1/files/agents-md", {
      method: "PUT",
      token,
      body: { content: expectedAgents },
    });
    assert.equal(idempotent.status, 200);
    assert.equal(idempotent.json.content, expectedAgents);

    // Existing/duplicate pointer lines are stripped and re-appended once in canonical order.
    const messy = await http(base, "/api/v1/files/agents-md", {
      method: "PUT",
      token,
      body: {
        content: [
          "# Role",
          "Please read how to work with tasks here: /var/how_to_work_with_tasks.md",
          "Middle line",
          "Project details are available in /var/project.md",
          "Please read how to work with tasks here: /var/how_to_work_with_tasks.md",
          "",
        ].join("\n"),
      },
    });
    assert.equal(messy.status, 200);
    assert.equal(messy.json.content, `# Role\nMiddle line\n\n${pointerBlock}`);
    const getAgents = await http(base, "/api/v1/files/agents-md", { token });
    assert.equal(getAgents.status, 200);
    assert.equal(getAgents.json.content, messy.json.content);
    assert.equal(
      readFileSync(path.join(config.agentDir, "AGENTS.md"), "utf8"),
      messy.json.content,
    );

    assert.ok(!putProject.text.includes(token));
    assert.ok(!putAgents.text.includes(token));
    assert.ok(!getAgents.text.includes(token));
    assert.ok(capture.lines.every((line) => !line.includes(token)));
    assert.ok(capture.lines.every((line) => !line.includes("SENSITIVE_DOC_CONTENT_SENTINEL")));
    assert.ok(capture.lines.every((line) => !line.includes("Custom tasks guide")));
  } finally {
    if (server) await server.close();
    cleanupRoot(root);
  }
});

test("member document API is per-container and never touches host factory files", async () => {
  const root = makeTempRoot();
  let serverA;
  let serverB;
  try {
    const hostProject = path.join(root, "host", "PROJECT.md");
    const hostTasks = path.join(root, "host", "how_to_work_with_tasks.md");
    const hostRole = path.join(root, "host", "role.md");
    mkdirSync(path.dirname(hostProject), { recursive: true });
    writeFileSync(hostProject, "HOST_PROJECT_SENTINEL\n");
    writeFileSync(hostTasks, "HOST_TASKS_SENTINEL\n");
    writeFileSync(hostRole, "HOST_ROLE_SENTINEL\n");

    const configA = loadConfig({
      DATA_DIR: path.join(root, "a", "data"),
      WORKSPACE: path.join(root, "a", "workspace"),
      API_TOKEN: "isolation-token",
    });
    const configB = loadConfig({
      DATA_DIR: path.join(root, "b", "data"),
      WORKSPACE: path.join(root, "b", "workspace"),
      API_TOKEN: "isolation-token",
    });
    const dbA = new TaskStore(configA.dbPath);
    const dbB = new TaskStore(configB.dbPath);
    serverA = await startServer({
      config: configA,
      db: dbA,
      runner: new FakeRunner(dbA, silentLogger),
      host: "127.0.0.1",
      port: 0,
      logger: silentLogger,
    });
    serverB = await startServer({
      config: configB,
      db: dbB,
      runner: new FakeRunner(dbB, silentLogger),
      host: "127.0.0.1",
      port: 0,
      logger: silentLogger,
    });
    const token = "isolation-token";

    const putAProject = await http(serverA.url, "/api/v1/files/project-md", {
      method: "PUT",
      token,
      body: { content: "A_PROJECT_SENTINEL\n" },
    });
    assert.equal(putAProject.status, 200);
    await http(serverA.url, "/api/v1/files/tasks-guide", {
      method: "PUT",
      token,
      body: { content: "A_TASKS_SENTINEL\n" },
    });
    await http(serverA.url, "/api/v1/files/agents-md", {
      method: "PUT",
      token,
      body: { content: "A_ROLE_SENTINEL" },
    });

    for (const kind of ["project-md", "tasks-guide", "agents-md"]) {
      const responseB = await http(serverB.url, `/api/v1/files/${kind}`, { token });
      assert.equal(responseB.status, 404, `member B ${kind} should remain unset`);
    }
    await http(serverB.url, "/api/v1/files/project-md", {
      method: "PUT",
      token,
      body: { content: "B_PROJECT_SENTINEL\n" },
    });
    const getAProject = await http(serverA.url, "/api/v1/files/project-md", { token });
    assert.equal(getAProject.json.content, "A_PROJECT_SENTINEL\n");
    const getBProject = await http(serverB.url, "/api/v1/files/project-md", { token });
    assert.equal(getBProject.json.content, "B_PROJECT_SENTINEL\n");

    assert.equal(readFileSync(hostProject, "utf8"), "HOST_PROJECT_SENTINEL\n");
    assert.equal(readFileSync(hostTasks, "utf8"), "HOST_TASKS_SENTINEL\n");
    assert.equal(readFileSync(hostRole, "utf8"), "HOST_ROLE_SENTINEL\n");
    assert.equal(
      readFileSync(path.join(configA.dataDir, "docs", "project.md"), "utf8"),
      "A_PROJECT_SENTINEL\n",
    );
    assert.equal(
      readFileSync(path.join(configB.dataDir, "docs", "project.md"), "utf8"),
      "B_PROJECT_SENTINEL\n",
    );
  } finally {
    if (serverA) await serverA.close();
    if (serverB) await serverB.close();
    cleanupRoot(root);
  }
});

test("real PiRunner reloads updated AGENTS.md on the next task without session reset or restart", async () => {
  const root = makeTempRoot();
  let server;
  let mockServer;
  try {
    const requests = [];
    mockServer = startSimpleMockProvider(requests);
    await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const mockPort = mockServer.address().port;

    const config = loadConfig(
      envFor(root, {
        API_TOKEN: "reload-api-token",
        PROVIDER: "mock",
        MODEL: "mock-model",
        PROVIDER_API_KEY: "reload-provider-key",
      }),
    );
    mkdirSync(config.agentDir, { recursive: true });
    mkdirSync(config.workspace, { recursive: true });
    writeFileSync(
      path.join(config.agentDir, "models.json"),
      JSON.stringify({
        providers: {
          mock: {
            baseUrl: `http://127.0.0.1:${mockPort}/v1`,
            api: "openai-completions",
            apiKey: "mock-key",
            models: [
              {
                id: "mock-model",
                name: "Mock Model",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128000,
                maxTokens: 8192,
              },
            ],
          },
        },
      }),
    );
    writeFileSync(
      path.join(config.agentDir, "AGENTS.md"),
      "# Initial Role\nOLD_INSTRUCTION_SENTINEL\n\nPlease read how to work with tasks here: /var/how_to_work_with_tasks.md\n\nProject details are available in /var/project.md\n",
    );
    writeFileSync(path.join(config.workspace, "AGENTS.md"), "MANAGER_ONLY_RELOAD_SENTINEL\n");

    server = await startServer({
      config,
      host: "127.0.0.1",
      port: 0,
      logger: silentLogger,
    });
    const token = "reload-api-token";

    const initialStatus = await http(server.url, "/api/v1/status", { token });
    const initialSessionId = initialStatus.json.session_id;
    assert.ok(initialSessionId);

    const first = await http(server.url, "/api/v1/tasks", {
      method: "POST",
      token,
      body: { message: "First reload task" },
    });
    assert.equal(first.status, 201);
    const firstDone = await http(server.url, `/api/v1/tasks/${first.json.id}/wait?timeout=10`, {
      token,
    });
    assert.equal(firstDone.json.status, "done");
    assert.equal(firstDone.json.final_text, "Answer to: First reload task");
    assert.ok(requests.length >= 1);
    const firstSystem = JSON.stringify(
      requests[0].messages.find((message) => message.role === "system")?.content ?? "",
    );
    assert.ok(firstSystem.includes("OLD_INSTRUCTION_SENTINEL"));
    assert.ok(!firstSystem.includes("MANAGER_ONLY_RELOAD_SENTINEL"));

    const put = await http(server.url, "/api/v1/files/agents-md", {
      method: "PUT",
      token,
      body: { content: "# Updated Role\nNEW_INSTRUCTION_SENTINEL\n" },
    });
    assert.equal(put.status, 200);
    assert.ok(put.json.content.includes("NEW_INSTRUCTION_SENTINEL"));
    assert.ok(put.json.content.includes("Project details are available in /var/project.md"));

    // No /session/reset and no container restart: next task must use new instructions.
    const second = await http(server.url, "/api/v1/tasks", {
      method: "POST",
      token,
      body: { message: "Second reload task" },
    });
    assert.equal(second.status, 201);
    const secondDone = await http(server.url, `/api/v1/tasks/${second.json.id}/wait?timeout=10`, {
      token,
    });
    assert.equal(secondDone.json.status, "done");
    assert.equal(secondDone.json.final_text, "Answer to: Second reload task");

    const secondRequest = requests[requests.length - 1];
    const secondSystem = JSON.stringify(
      secondRequest.messages.find((message) => message.role === "system")?.content ?? "",
    );
    assert.ok(secondSystem.includes("NEW_INSTRUCTION_SENTINEL"));
    assert.ok(!secondSystem.includes("OLD_INSTRUCTION_SENTINEL"));
    assert.ok(
      secondSystem.includes(
        "Please read how to work with tasks here: /var/how_to_work_with_tasks.md",
      ),
    );
    assert.ok(secondSystem.includes("Project details are available in /var/project.md"));
    const secondHistory = JSON.stringify(secondRequest.messages);
    assert.ok(!secondHistory.includes("First reload task"));
    assert.ok(!secondHistory.includes("Answer to: First reload task"));
    assert.ok(secondHistory.includes("Second reload task"));

    const afterStatus = await http(server.url, "/api/v1/status", { token });
    assert.notEqual(afterStatus.json.session_id, initialSessionId);
  } finally {
    if (server) await server.close();
    if (mockServer) await new Promise((resolve) => mockServer.close(resolve));
    cleanupRoot(root);
  }
});

async function waitForCondition(predicate, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function waitForTaskRecord(db, id, timeoutMs = 4000) {
  let last = null;
  await waitForCondition(() => {
    last = db.getTask(id);
    return last && ["done", "failed", "cancelled", "interrupted"].includes(last.status);
  }, `task ${id} terminal (last=${JSON.stringify(last)})`, timeoutMs);
  return last;
}

function makeFakeLifecycle() {
  const state = {
    enabled: true,
    events: [],
    prepareError: null,
    cleanupError: null,
    diagnostics: "DEDICATED_DIAGNOSTICS_BOUNDED",
  };
  const lifecycle = {
    get enabled() {
      return state.enabled;
    },
    prepareForWork() {
      state.events.push("prepare");
      if (state.prepareError) throw state.prepareError;
      return { containers: [], volumes: [], networks: [] };
    },
    verifyIdentity() {
      state.events.push("verify");
      if (state.prepareError) throw state.prepareError;
      return { route: "qa", version: "test" };
    },
    cleanupWorkloads() {
      state.events.push("cleanup");
      if (state.cleanupError) throw state.cleanupError;
      return { containers: [], volumes: [], networks: [] };
    },
    collectFailureDiagnostics() {
      state.events.push("diagnostics");
      return state.diagnostics;
    },
  };
  return { lifecycle, state };
}

async function startMockDockerServer(root, { mode = "good", route = "qa" } = {}) {
  const suffix = Math.random().toString(16).slice(2, 10);
  const socketPath = path.join(root, `mock-docker-${suffix}.sock`);
  const logPath = path.join(root, `mock-docker-${suffix}.log`);
  const scriptPath = path.join(root, `mock-docker-server-${suffix}.mjs`);
  const source = `
import http from "node:http";
import fs from "node:fs";
const socketPath = process.env.MOCK_SOCKET;
const logPath = process.env.MOCK_LOG;
const mode = process.env.MOCK_MODE;
const route = process.env.MOCK_ROUTE;
const labels =
  mode === "conflict"
    ? ["factory.managed=true", "factory.role=docker", "factory.route=" + route, "factory.route=other"]
    : mode === "missing"
      ? ["factory.managed=true", "factory.role=docker"]
      : mode === "wrong-role"
        ? ["factory.managed=true", "factory.role=docker-alt", "factory.route=" + route]
        : ["factory.managed=true", "factory.role=docker", "factory.route=" + route];
const info = {
  ID: "mock",
  ServerVersion: "27.5.1",
  Labels: labels,
  Name: "mock",
  Containers: 0,
  Images: 0,
  Driver: "overlay2",
  DockerRootDir: "/var/lib/docker",
  OperatingSystem: "Mock",
  OSType: "linux",
  Architecture: "x86_64",
  NCPU: 1,
  MemTotal: 1024,
  IndexServerAddress: "https://index.docker.io/v1/",
  SecurityOptions: [],
  Warnings: null,
};
const server = http.createServer((req, res) => {
  fs.appendFileSync(logPath, req.method + " " + req.url + String.fromCharCode(10));
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Api-Version", "1.47");
  if (req.url.endsWith("/_ping")) {
    res.end("OK");
    return;
  }
  if (req.url.endsWith("/version")) {
    res.end(JSON.stringify({ Version: "27.5.1", ApiVersion: "1.47", MinAPIVersion: "1.24", Os: "linux", Arch: "amd64", Components: [{ Name: "Engine", Version: "27.5.1" }] }));
    return;
  }
  if (req.url.endsWith("/info")) {
    res.end(JSON.stringify(info));
    return;
  }
  res.statusCode = 404;
  res.end(JSON.stringify({ message: "not found " + req.url }));
});
server.listen(socketPath, () => {
  console.log("MOCK_READY");
});
const stop = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
`;
  writeFileSync(scriptPath, source, "utf8");
  writeFileSync(logPath, "", "utf8");
  const child = spawn(process.execPath, [scriptPath], {
    env: {
      ...process.env,
      MOCK_SOCKET: socketPath,
      MOCK_LOG: logPath,
      MOCK_MODE: mode,
      MOCK_ROUTE: route,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out starting mock Docker server: ${stderr}`));
    }, 5000);
    const onData = (chunk) => {
      if (chunk.toString().includes("MOCK_READY")) {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        resolve();
      }
    };
    child.stdout.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Mock Docker server exited early (${code}): ${stderr}`));
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  const stop = async () => {
    if (child.exitCode !== null) return;
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 1000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };
  return { socketPath, logPath, stop };
}

function scriptedRunner(db, handler) {
  return {
    contexts: [],
    async initialize() {},
    async isModelReady() {
      return true;
    },
    async getSessionId() {
      const id = db.getMeta("pi_session_id") || "scripted-session";
      db.setMeta("pi_session_id", id);
      return id;
    },
    async resetSession() {
      const id = `scripted-${Math.random().toString(16).slice(2)}`;
      db.setMeta("pi_session_id", id);
      return id;
    },
    async runTask(context) {
      this.contexts.push(context);
      if (handler) return await handler(context);
      return { finalText: `done: ${context.message}` };
    },
    async dispose() {},
  };
}

test("task shell environment strips factory credentials while keeping socket, Compose name and Git access", async () => {
  const root = makeTempRoot();
  const keys = [
    "PROVIDER_API_KEY",
    "API_TOKEN",
    "MEMBER_API_TOKEN",
    "LESSON_REVIEW_HASH",
    "GIT_SSH_KEY",
    "GIT_SSH_KEY_FILE",
    "GIT_REPO",
    "GIT_ACCESS",
    "GIT_SSH_COMMAND",
    "DOCKER_ACCESS",
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    mkdirSync(path.join(root, "workspace"), { recursive: true });
    Object.assign(process.env, {
      PROVIDER: "openai",
      MODEL: "model-x",
      PROVIDER_API_KEY: "shell-provider-secret",
      API_TOKEN: "shell-api-secret",
      MEMBER_API_TOKEN: "shell-member-secret",
      LESSON_REVIEW_HASH: "shell-review-secret",
      GIT_SSH_KEY: "shell-git-key-secret",
      GIT_SSH_KEY_FILE: "/data/ssh/id_key",
      GIT_REPO: "git@example.invalid:private/repo.git",
      GIT_ACCESS: "1",
      GIT_SSH_COMMAND: "ssh -i /data/ssh/id_key",
      DOCKER_ACCESS: "isolated",
      DOCKER_HOST: DOCKER_HOST_URL,
      DOCKER_CONTEXT: "foreign-context",
    });
    const config = loadConfig(
      envFor(root, {
        PROVIDER: "openai",
        MODEL: "model-x",
        PROVIDER_API_KEY: "shell-provider-secret",
        API_TOKEN: "shell-api-secret",
        LESSON_REVIEW_HASH: "shell-review-secret",
        GIT_SSH_KEY: "shell-git-key-secret",
        GIT_SSH_KEY_FILE: "/data/ssh/id_key",
        GIT_REPO: "git@example.invalid:private/repo.git",
        GIT_ACCESS: "1",
        GIT_SSH_COMMAND: "ssh -i /data/ssh/id_key",
        DOCKER_ACCESS: "isolated",
        DOCKER_HOST: DOCKER_HOST_URL,
        DOCKER_CONTEXT: "foreign-context",
        MEMBER_ROUTE: "qa-route",
      }),
    );
    const projectName = composeProjectNameForTask("qa-route", "tsk_1234567890abcdef12345678");
    assert.match(projectName, /^[a-z0-9][a-z0-9_-]*$/);
    assert.notEqual(
      projectName,
      composeProjectNameForTask("qa-route", "tsk_ffffffffffffffffffffffff"),
    );
    assert.equal(
      composeProjectNameForTask("QA Route!" + "x".repeat(80), "tsk_BAD ID"),
      composeProjectNameForTask("QA Route!" + "x".repeat(80), "tsk_BAD ID"),
    );
    assert.match(
      composeProjectNameForTask("QA Route!" + "x".repeat(80), "tsk_BAD ID"),
      /^[a-z0-9][a-z0-9_-]*$/,
    );

    const bashTool = createTaskBashTool(config, projectName);
    const result = await bashTool.execute(
      "task-env",
      { command: "env | sort; git --version" },
      new AbortController().signal,
      undefined,
      undefined,
    );
    const output = result.content.map((part) => part.text ?? "").join("");
    assert.match(output, new RegExp(`COMPOSE_PROJECT_NAME=${projectName}`));
    assert.match(output, /DOCKER_ACCESS=isolated/);
    assert.match(output, new RegExp(`DOCKER_HOST=${DOCKER_HOST_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.match(output, /GIT_ACCESS=1/);
    assert.match(output, /GIT_SSH_COMMAND=ssh -i \/data\/ssh\/id_key/);
    assert.match(output, /git version/);
    assert.ok(!output.includes("DOCKER_CONTEXT="), "shell environment must strip DOCKER_CONTEXT");
    for (const secret of [
      "shell-provider-secret",
      "shell-api-secret",
      "shell-member-secret",
      "shell-review-secret",
      "shell-git-key-secret",
      "git@example.invalid:private/repo.git",
    ]) {
      assert.ok(!output.includes(secret), `shell environment leaked ${secret}`);
    }
    for (const name of [
      "PROVIDER_API_KEY=",
      "API_TOKEN=",
      "MEMBER_API_TOKEN=",
      "LESSON_REVIEW_HASH=",
      "GIT_SSH_KEY=",
      "GIT_SSH_KEY_FILE=",
      "GIT_REPO=",
      "PROVIDER=",
      "MODEL=",
      "DOCKER_CONTEXT=",
    ]) {
      assert.ok(!output.includes(name), `shell environment leaked ${name}`);
    }

    // Server-side config and process environment keep their own credentials for model/Git functions.
    assert.equal(config.providerApiKey, "shell-provider-secret");
    assert.equal(config.apiToken, "shell-api-secret");
    assert.equal(config.gitSshKey, "shell-git-key-secret");
    assert.equal(process.env.PROVIDER_API_KEY, "shell-provider-secret");
    assert.equal(process.env.GIT_SSH_KEY, "shell-git-key-secret");

    const disabled = sanitizeTaskShellEnvironment(
      {
        DOCKER_HOST: DOCKER_HOST_URL,
        DOCKER_CONTEXT: "foreign-context",
        PROVIDER_API_KEY: "x",
        PATH: "/bin",
      },
      loadConfig(envFor(root, { WORKSPACE: path.join(root, "workspace") })),
      "factory-member-tsk_1",
    );
    assert.equal(disabled.DOCKER_HOST, undefined);
    assert.equal(disabled.DOCKER_CONTEXT, undefined);
    assert.equal(disabled.DOCKER_ACCESS, "disabled");
    assert.equal(disabled.PROVIDER_API_KEY, undefined);
    assert.equal(disabled.COMPOSE_PROJECT_NAME, "factory-member-tsk_1");
  } finally {
    for (const key of Object.keys(previous)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    cleanupRoot(root);
  }
});

test("DockerLifecycle verifies route daemon identity and removes containers, volumes and networks in order without image prune", () => {
  const root = makeTempRoot();
  try {
    const config = loadConfig(
      envFor(root, {
        DOCKER_ACCESS: "isolated",
        DOCKER_HOST: DOCKER_HOST_URL,
        MEMBER_ROUTE: "qa",
        API_TOKEN: "diagnostic-secret-token",
      }),
    );
    const commands = [];
    const labels = JSON.stringify([
      "factory.managed=true",
      "factory.role=docker",
      "factory.route=qa",
    ]);
    const runDocker = (args) => {
      commands.push([...args]);
      if (args[0] === "info") return { status: 0, stdout: `27.5.1|${labels}\n`, stderr: "" };
      if (args[0] === "ps") return { status: 0, stdout: "c1\nc2\n", stderr: "" };
      if (args[0] === "volume" && args[1] === "ls") return { status: 0, stdout: "v1\nv2\n", stderr: "" };
      if (args[0] === "network" && args[1] === "ls") {
        return { status: 0, stdout: "bridge\nhost\nnone\nnet1\nnet2\n", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    const lifecycle = new DockerLifecycle({
      config,
      logger: silentLogger,
      runDocker,
      socketIsSocket: (socketPath) => socketPath === DOCKER_SOCKET_PATH,
    });
    const summary = lifecycle.cleanupWorkloads();
    assert.deepEqual(summary.containers, ["c1", "c2"]);
    assert.deepEqual(summary.volumes, ["v1", "v2"]);
    assert.deepEqual(summary.networks, ["net1", "net2"]);
    assert.deepEqual(
      commands.map((args) => args.slice(0, 2)),
      [
        ["info", "--format"],
        ["ps", "-aq"],
        ["rm", "-f"],
        ["volume", "ls"],
        ["volume", "rm"],
        ["network", "ls"],
        ["network", "rm"],
      ],
    );
    assert.ok(commands.some((args) => args[0] === "rm" && args[2] === "-v"));
    assert.ok(commands.some((args) => args.includes("net1") && args.includes("net2")));
    assert.ok(!commands.flat().some((arg) => /prune|image.*rm|builder.*prune/.test(arg)));
    assert.equal(commands[0][0], "info");
    assert.equal(commands[0][1], "--format");
    assert.equal(commands[0][2], "{{.ServerVersion}}|{{json .Labels}}");

    const infoWithLabels = (value) => ({
      status: 0,
      stdout: `27.5.1|${JSON.stringify(value)}`,
      stderr: "",
    });
    const identityRun = (value) =>
      new DockerLifecycle({
        config,
        logger: silentLogger,
        runDocker: () => infoWithLabels(value),
        socketIsSocket: () => true,
      });
    assert.throws(
      () => identityRun({ "factory.managed": "true", "factory.role": "docker", "factory.route": "qa" }).verifyIdentity(),
      /must be a JSON string array/,
    );
    assert.throws(
      () => identityRun(["factory.managed=true", "factory.role=docker", "factory.route=other"]).verifyIdentity(),
      /identity check failed.*expected factory\.route=qa, got "other"/,
    );
    assert.throws(
      () => identityRun(["factory.managed=true", "factory.role=docker", "factory.route=qa-other"]).verifyIdentity(),
      /identity check failed.*expected factory\.route=qa, got "qa-other"/,
    );
    assert.throws(
      () => identityRun(["factory.managed=true", "factory.role=docker-other", "factory.route=qa"]).verifyIdentity(),
      /identity check failed.*expected factory\.role=docker, got "docker-other"/,
    );
    assert.throws(
      () => identityRun(["factory.managed=true", "factory.role=docker"]).verifyIdentity(),
      /missing required label factory\.route=qa/,
    );
    assert.throws(
      () => identityRun(["factory.managed=true", "factory.role=docker", "factory.route=qa", "factory.route=other"]).verifyIdentity(),
      /conflicting values for factory\.route/,
    );
    assert.throws(
      () => identityRun(["factory.managed=true", "factory.role=docker", "factory.route=qa", "bad-entry"]).verifyIdentity(),
      /malformed entry/,
    );
    assert.throws(
      () => identityRun(["factory.managed=true", "factory.role=docker", 42]).verifyIdentity(),
      /non-string entry/,
    );
    assert.throws(
      () => parseDockerDaemonLabels({ "factory.managed": "true", "factory.role": "docker", "factory.route": "qa" }, "qa"),
      /must be a JSON string array/,
    );
    assert.equal(parseDockerInfoOutput(`27.5.1|${labels}`, "qa").version, "27.5.1");

    const destructiveCommands = [];
    const conflictingCleanup = new DockerLifecycle({
      config,
      logger: silentLogger,
      runDocker: (args) => {
        destructiveCommands.push([...args]);
        if (args[0] === "info") {
          return infoWithLabels([
            "factory.managed=true",
            "factory.role=docker",
            "factory.route=qa",
            "factory.route=other",
          ]);
        }
        return { status: 0, stdout: "c1\n", stderr: "" };
      },
      socketIsSocket: () => true,
    });
    assert.throws(() => conflictingCleanup.cleanupWorkloads(), /conflicting values for factory\.route/);
    assert.deepEqual(
      destructiveCommands.map((args) => args[0]),
      ["info"],
      "identity rejection must happen before any destructive command",
    );
    const missingCleanupCommands = [];
    const missingCleanup = new DockerLifecycle({
      config,
      logger: silentLogger,
      runDocker: (args) => {
        missingCleanupCommands.push([...args]);
        if (args[0] === "info") {
          return infoWithLabels(["factory.managed=true", "factory.role=docker"]);
        }
        return { status: 0, stdout: "", stderr: "" };
      },
      socketIsSocket: () => true,
    });
    assert.throws(() => missingCleanup.cleanupWorkloads(), /missing required label factory\.route=qa/);
    assert.deepEqual(missingCleanupCommands.map((args) => args[0]), ["info"]);

    const missingSocket = new DockerLifecycle({
      config,
      logger: silentLogger,
      runDocker: () => ({ status: 1, stdout: "", stderr: "unused" }),
      socketIsSocket: () => false,
    });
    assert.throws(() => missingSocket.verifyIdentity(), /missing or not a Unix socket/);

    const wrongHost = new DockerLifecycle({
      config: { ...config, dockerHost: "unix:///tmp/other.sock" },
      logger: silentLogger,
      runDocker: () => ({ status: 0, stdout: "", stderr: "" }),
      socketIsSocket: () => true,
    });
    assert.throws(() => wrongHost.verifyIdentity(), /expected Unix socket/);

    const timedOut = new DockerLifecycle({
      config,
      logger: silentLogger,
      runDocker: () => ({ status: 1, stdout: "", stderr: "hung", timedOut: true }),
      socketIsSocket: () => true,
    });
    assert.throws(() => timedOut.verifyIdentity(), /not ready.*timed out/);

    const diagnosticsCommands = [];
    const secretDiagnostic = new DockerLifecycle({
      config,
      logger: silentLogger,
      runDocker: (args) => {
        diagnosticsCommands.push([...args]);
        if (args[0] === "info") return { status: 0, stdout: `27.5.1|${labels}\n`, stderr: "" };
        if (args[0] === "ps") return { status: 0, stdout: "c1\nc2\nc3\n", stderr: "" };
        if (args[0] === "inspect") return { status: 0, stdout: "/worker|exited|app:latest\n", stderr: "" };
        if (args[0] === "logs") {
          return {
            status: 0,
            stdout: `diagnostic-secret-token ${"x".repeat(3000)}\n`,
            stderr: "",
          };
        }
        if (args[0] === "volume" && args[1] === "ls") return { status: 0, stdout: "v1\n", stderr: "" };
        if (args[0] === "network" && args[1] === "ls") return { status: 0, stdout: "bridge\nnet1\n", stderr: "" };
        return { status: 0, stdout: "", stderr: "" };
      },
      socketIsSocket: () => true,
    });
    const diagnostics = secretDiagnostic.collectFailureDiagnostics();
    assert.ok(diagnostics.length <= 6000);
    assert.ok(!diagnostics.includes("diagnostic-secret-token"));
    assert.match(diagnostics, /\[REDACTED\]/);
    assert.match(diagnostics, /3 container\(s\)/);
    assert.match(diagnostics, /worker\|exited\|app:latest/);
    assert.ok(diagnosticsCommands.some((args) => args[0] === "logs"));
  } finally {
    cleanupRoot(root);
  }
});

test("DockerLifecycle default runner strips DOCKER_CONTEXT and forces the private Unix socket", () => {
  const root = makeTempRoot();
  const previousPath = process.env.PATH;
  const previousContext = process.env.DOCKER_CONTEXT;
  const previousHost = process.env.DOCKER_HOST;
  try {
    const socketPath = path.join(root, "factory-docker.sock");
    const fakeBin = path.join(root, "fake-bin");
    mkdirSync(fakeBin, { recursive: true });
    const fakeDocker = path.join(fakeBin, "docker");
    writeFileSync(
      fakeDocker,
      [
        "#!/bin/sh",
        'if [ -n "${DOCKER_CONTEXT:-}" ]; then echo "DOCKER_CONTEXT leaked: $DOCKER_CONTEXT" >&2; exit 9; fi',
        `if [ "$DOCKER_HOST" != "unix://${socketPath}" ]; then echo "wrong DOCKER_HOST: $DOCKER_HOST" >&2; exit 9; fi`,
        `if [ "$1" != "info" ] || [ "$2" != "--format" ] || [ "$3" != "{{.ServerVersion}}|{{json .Labels}}" ]; then echo "unexpected args: $*" >&2; exit 9; fi`,
        `printf '%s\\n' '27.5.1|["factory.managed=true","factory.role=docker","factory.route=qa"]'`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    process.env.PATH = `${fakeBin}:${previousPath || ""}`;
    process.env.DOCKER_CONTEXT = "foreign-context";
    process.env.DOCKER_HOST = "unix:///wrong.sock";
    const config = loadConfig(
      envFor(root, {
        DOCKER_ACCESS: "isolated",
        DOCKER_HOST: `unix://${socketPath}`,
        MEMBER_ROUTE: "qa",
      }),
    );
    const lifecycle = new DockerLifecycle({
      config,
      logger: silentLogger,
      expectedSocketPath: socketPath,
      socketIsSocket: () => true,
    });
    assert.equal(lifecycle.verifyIdentity().version, "27.5.1");
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousContext === undefined) delete process.env.DOCKER_CONTEXT;
    else process.env.DOCKER_CONTEXT = previousContext;
    if (previousHost === undefined) delete process.env.DOCKER_HOST;
    else process.env.DOCKER_HOST = previousHost;
    cleanupRoot(root);
  }
});

test("real Docker CLI integration against temporary mock Unix sockets verifies templates, label arrays, DOCKER_CONTEXT stripping and fail-closed cleanup", async () => {
  const root = makeTempRoot();
  const keys = ["DOCKER_CONTEXT", "DOCKER_HOST", "DOCKER_CONFIG"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  let servers = [];
  try {
    const probe = spawnSync("docker", ["--version"], { encoding: "utf8" });
    if (probe.error || probe.status !== 0) {
      console.log("SKIP real Docker CLI integration test: docker CLI is not installed");
      return;
    }
    const dockerConfig = path.join(root, "docker-config");
    mkdirSync(dockerConfig, { recursive: true });
    process.env.DOCKER_CONTEXT = "foreign-context-does-not-exist";
    process.env.DOCKER_HOST = "unix:///wrong-docker.sock";
    process.env.DOCKER_CONFIG = dockerConfig;

    const good = await startMockDockerServer(root, { mode: "good", route: "qa" });
    servers.push(good);
    const goodConfig = loadConfig(
      envFor(root, {
        DOCKER_ACCESS: "isolated",
        DOCKER_HOST: `unix://${good.socketPath}`,
        MEMBER_ROUTE: "qa",
      }),
    );
    const goodLifecycle = new DockerLifecycle({
      config: goodConfig,
      logger: silentLogger,
      expectedSocketPath: good.socketPath,
    });
    // Verify uses the actual docker CLI, info {{.ServerVersion}}, labels array shape,
    // and strips any inherited DOCKER_CONTEXT while forcing the private socket.
    const identity = goodLifecycle.verifyIdentity();
    assert.equal(identity.version, "27.5.1");
    assert.equal(identity.route, "qa");
    const goodRequests = readFileSync(good.logPath, "utf8");
    assert.match(goodRequests, /\/info/);

    const conflict = await startMockDockerServer(root, { mode: "conflict", route: "qa" });
    servers.push(conflict);
    const conflictConfig = loadConfig(
      envFor(root, {
        DOCKER_ACCESS: "isolated",
        DOCKER_HOST: `unix://${conflict.socketPath}`,
        MEMBER_ROUTE: "qa",
      }),
    );
    const conflictLifecycle = new DockerLifecycle({
      config: conflictConfig,
      logger: silentLogger,
      expectedSocketPath: conflict.socketPath,
    });
    assert.throws(
      () => conflictLifecycle.cleanupWorkloads(),
      /conflicting values for factory\.route/,
    );
    const conflictRequests = readFileSync(conflict.logPath, "utf8")
      .split(/\r?\n/)
      .filter(Boolean);
    assert.ok(conflictRequests.some((line) => /\/info$/.test(line)));
    assert.ok(
      conflictRequests.every((line) => /\/_ping$/.test(line) || /\/info$/.test(line)),
      `cleanup must not send destructive requests on identity mismatch: ${conflictRequests.join(", ")}`,
    );
  } finally {
    for (const server of servers) {
      await server.stop();
    }
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    cleanupRoot(root);
  }
});

test("Worker cleans per task outcome, surfaces diagnostics and cleanup failures, and preserves cancellation semantics", async () => {
  const root = makeTempRoot();
  const config = loadConfig(
    envFor(root, {
      API_TOKEN: "worker-secret-token",
      PROVIDER_API_KEY: "worker-provider-secret",
      LESSON_REVIEW_HASH: "worker-review-secret",
      GIT_SSH_KEY: "worker-git-secret",
      DOCKER_ACCESS: "isolated",
      DOCKER_HOST: DOCKER_HOST_URL,
      MEMBER_ROUTE: "qa",
    }),
  );
  const db = new TaskStore(config.dbPath);
  const { lifecycle, state } = makeFakeLifecycle();
  const capture = captureLogger();
  let handler = async (context) => ({ finalText: `ok:${context.message}` });
  const runner = scriptedRunner(db, (context) => handler(context));
  const worker = new Worker({
    config,
    db,
    runner,
    logger: capture.logger,
    pollIntervalMs: 5,
    dockerLifecycle: lifecycle,
  });
  try {
    worker.start();

    const success = db.createTask("success task", null).task;
    worker.notify();
    const successDone = await waitForTaskRecord(db, success.id);
    assert.equal(successDone.status, "done");
    assert.equal(runner.contexts[0].composeProjectName, composeProjectNameForTask("qa", success.id));
    assert.match(runner.contexts[0].composeProjectName, /^[a-z0-9][a-z0-9_-]*$/);
    assert.deepEqual(state.events, ["prepare", "cleanup"]);

    state.events.length = 0;
    handler = async () => {
      const error = new Error("runner failed with worker-secret-token and worker-provider-secret");
      error.finalText = "partial final";
      throw error;
    };
    const failure = db.createTask("failure task", null).task;
    worker.notify();
    const failureDone = await waitForTaskRecord(db, failure.id);
    assert.equal(failureDone.status, "failed");
    assert.equal(failureDone.final_text, "partial final");
    assert.match(failureDone.error, /runner failed with \[REDACTED\]/);
    assert.match(failureDone.error, /DEDICATED_DIAGNOSTICS_BOUNDED/);
    assert.ok(!failureDone.error.includes("worker-secret-token"));
    assert.ok(!failureDone.error.includes("worker-provider-secret"));
    assert.deepEqual(state.events, ["prepare", "diagnostics", "cleanup"]);

    state.events.length = 0;
    state.cleanupError = new Error("cleanup failed for worker-provider-secret");
    handler = async () => ({ finalText: "would have succeeded" });
    const cleanupFailed = db.createTask("cleanup failure task", null).task;
    worker.notify();
    const cleanupFailedDone = await waitForTaskRecord(db, cleanupFailed.id);
    assert.equal(cleanupFailedDone.status, "failed");
    assert.match(cleanupFailedDone.error, /Docker cleanup failed: cleanup failed for \[REDACTED\]/);
    assert.ok(
      capture.lines.some((line) => line.includes("Docker cleanup failed")),
      "cleanup failure should be logged clearly",
    );

    // Next task wait for recovery before being accepted and cleaned.
    state.events.length = 0;
    state.cleanupError = null;
    let prepareAttempts = 0;
    const originalPrepare = lifecycle.prepareForWork.bind(lifecycle);
    lifecycle.prepareForWork = () => {
      prepareAttempts += 1;
      if (prepareAttempts < 2) {
        state.events.push("prepare-failed");
        throw new Error("dedicated engine unavailable");
      }
      return originalPrepare();
    };
    const recovered = db.createTask("recovered task", null).task;
    worker.notify();
    const recoveredDone = await waitForTaskRecord(db, recovered.id);
    assert.equal(recoveredDone.status, "done");
    assert.ok(prepareAttempts >= 2);
    assert.ok(
      state.events.indexOf("prepare") <
        state.events.indexOf("cleanup"),
    );
    lifecycle.prepareForWork = originalPrepare;

    // Cancellation remains cancelled; cleanup failure is still surfaced in error.
    state.events.length = 0;
    state.cleanupError = new Error("cancel cleanup failed");
    handler = async (context) => {
      await new Promise((resolve, reject) => {
        if (context.signal.aborted) {
          reject(new Error("aborted"));
          return;
        }
        context.signal.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
      });
      return { finalText: "unreachable" };
    };
    const cancelled = db.createTask("cancel task", null).task;
    worker.notify();
    await waitForCondition(
      () => db.getTask(cancelled.id)?.status === "running",
      "cancel task running",
    );
    const cancelResult = await worker.requestCancel(cancelled.id);
    assert.equal(cancelResult.status, "cancelled");
    assert.match(cancelResult.error, /Docker cleanup failed: cancel cleanup failed/);
    assert.ok(state.events.includes("diagnostics"));
    assert.ok(state.events.includes("cleanup"));

    // Shutdown interrupts the active task after aborting and cleaning it up.
    state.events.length = 0;
    state.cleanupError = null;
    const interrupted = db.createTask("shutdown task", null).task;
    worker.notify();
    await waitForCondition(
      () => db.getTask(interrupted.id)?.status === "running",
      "shutdown task running",
    );
    await worker.shutdown();
    const interruptedDone = db.getTask(interrupted.id);
    assert.equal(interruptedDone.status, "interrupted");
    assert.match(interruptedDone.error, /shutdown|interrupted/i);
    assert.ok(state.events.includes("cleanup"));
  } finally {
    await worker.shutdown();
    db.close();
    cleanupRoot(root);
  }
});

test("Worker startup recovery cleans abandoned workloads before accepting work and fails closed when engine is unavailable", async () => {
  const root = makeTempRoot();
  const config = loadConfig(
    envFor(root, {
      DOCKER_ACCESS: "isolated",
      DOCKER_HOST: DOCKER_HOST_URL,
      MEMBER_ROUTE: "qa",
    }),
  );
  const db = new TaskStore(config.dbPath);
  const { lifecycle, state } = makeFakeLifecycle();
  const capture = captureLogger();
  const events = [];
  const runner = scriptedRunner(db, async (context) => {
    events.push(`run:${context.taskId}`);
    return { finalText: "resumed" };
  });
  const worker = new Worker({
    config,
    db,
    runner,
    logger: capture.logger,
    pollIntervalMs: 5,
    dockerLifecycle: lifecycle,
  });
  try {
    // Simulate a crashed task leftover being cleaned before a queued task is claimed.
    const queued = db.createTask("queued after crash", null).task;
    state.prepareError = new Error(
      `Dedicated Docker engine socket ${DOCKER_SOCKET_PATH} is missing or not a Unix socket`,
    );
    const originalPrepare = lifecycle.prepareForWork.bind(lifecycle);
    lifecycle.prepareForWork = () => {
      events.push("prepare");
      originalPrepare();
      if (state.prepareError) throw state.prepareError;
      return { containers: ["stale"], volumes: [], networks: [] };
    };
    worker.start();
    worker.notify();
    await waitForCondition(
      () => events.includes("prepare"),
      "startup prepare attempt",
    );
    await sleep(60);
    assert.equal(db.getTask(queued.id).status, "queued");
    assert.equal(runner.contexts.length, 0);
    assert.ok(
      capture.lines.some((line) => line.includes("not accepting new work")),
      "missing engine should be logged clearly",
    );

    state.prepareError = null;
    worker.notify();
    const done = await waitForTaskRecord(db, queued.id);
    assert.equal(done.status, "done");
    assert.equal(runner.contexts.length, 1);
    assert.ok(events.indexOf("prepare") < events.indexOf(`run:${queued.id}`));
    assert.ok(state.events.includes("cleanup"));
  } finally {
    await worker.shutdown();
    db.close();
    cleanupRoot(root);
  }
});

test("Worker disabled Docker mode never invokes engine checks or cleanup", async () => {
  const root = makeTempRoot();
  const config = loadConfig(envFor(root, { API_TOKEN: "disabled-token" }));
  const db = new TaskStore(config.dbPath);
  let called = 0;
  const lifecycle = {
    enabled: false,
    prepareForWork() {
      called += 1;
    },
    verifyIdentity() {
      called += 1;
    },
    cleanupWorkloads() {
      called += 1;
    },
    collectFailureDiagnostics() {
      called += 1;
      return "";
    },
  };
  const runner = scriptedRunner(db, async () => ({ finalText: "disabled ok" }));
  const worker = new Worker({
    config,
    db,
    runner,
    logger: silentLogger,
    pollIntervalMs: 5,
    dockerLifecycle: lifecycle,
  });
  try {
    worker.start();
    const task = db.createTask("disabled mode task", null).task;
    worker.notify();
    const done = await waitForTaskRecord(db, task.id);
    assert.equal(done.status, "done");
    assert.equal(runner.contexts[0].composeProjectName, composeProjectNameForTask(null, task.id));
    assert.equal(called, 0);
  } finally {
    await worker.shutdown();
    db.close();
    cleanupRoot(root);
  }
});

test("MemberEnvironment disabled mode makes no Docker queries and exposes disabled state", async () => {
  const root = makeTempRoot();
  try {
    const config = loadConfig(envFor(root, { API_TOKEN: "disabled-env-token" }));
    let calls = 0;
    const environment = new MemberEnvironment({
      config,
      logger: silentLogger,
      runDocker: () => {
        calls += 1;
        return { status: 0, stdout: "", stderr: "" };
      },
      socketIsSocket: () => true,
    });
    assert.equal(environment.enabled, false);
    const snapshot = await environment.getEnvironment();
    assert.equal(snapshot.state, "disabled");
    assert.equal(snapshot.docker_access, "disabled");
    assert.equal(snapshot.running_containers, null);
    assert.equal(snapshot.memory_usage_bytes, null);
    assert.equal(snapshot.error, null);
    const list = await environment.listContainers();
    assert.equal(list.state, "disabled");
    assert.deepEqual(list.containers, []);
    await assert.rejects(
      () => environment.getContainerLogs("a".repeat(64), DEFAULT_LOG_TAIL),
      (error) => error instanceof DockerEnvironmentError && error.status === 503,
    );
    assert.equal(calls, 0);
  } finally {
    cleanupRoot(root);
  }
});

test("MemberEnvironment collects bounded engine status, containers and redacted logs with timeouts and stale fallback", async () => {
  const root = makeTempRoot();
  try {
    const idA = "a".repeat(64);
    const idB = "b".repeat(64);
    const idC = "c".repeat(64);
    const config = loadConfig(
      envFor(root, {
        API_TOKEN: "env-secret-token",
        PROVIDER_API_KEY: "env-provider-secret",
        GIT_SSH_KEY: "env-git-secret",
        LESSON_REVIEW_HASH: "env-review-secret",
        DOCKER_ACCESS: "isolated",
        DOCKER_HOST: DOCKER_HOST_URL,
        MEMBER_ROUTE: "qa",
        DOCKER_ENVIRONMENT_TIMEOUT_MS: "1000",
        DOCKER_ENVIRONMENT_REFRESH_MS: "15000",
      }),
    );
    let fakeNow = 1_000_000;
    let infoCalls = 0;
    let psCalls = 0;
    let statsCalls = 0;
    let logsPayload = `hello env-secret-token env-provider-secret env-git-secret env-review-secret\u0000<script>alert(1)</script>\n`;
    let psFailure = false;
    const commands = [];
    const runDocker = (args, options = {}) => {
      commands.push({ args: [...args], timeoutMs: options.timeoutMs });
      assert.ok(options.timeoutMs > 0 && options.timeoutMs <= 1000);
      if (args[0] === "info") {
        infoCalls += 1;
        return {
          status: 0,
          stdout: '27.5.1|["factory.managed=true","factory.role=docker","factory.route=qa"]',
          stderr: "",
        };
      }
      if (args[0] === "ps") {
        psCalls += 1;
        if (psFailure) {
          return {
            status: 1,
            stdout: "",
            stderr: "ps failed env-provider-secret /run/factory-docker/docker.sock",
          };
        }
        return {
          status: 0,
          stdout: [
            `${idA}\tqa-web-1\trunning\tUp 2 minutes`,
            `${idB}\tqa-db-1\trunning\tUp 1 minute`,
            `${idC}\tqa-old-1\texited\tExited (0) 3 minutes ago`,
          ].join("\n"),
          stderr: "",
        };
      }
      if (args[0] === "stats") {
        statsCalls += 1;
        return {
          status: 0,
          stdout: [
            `${idA}\t140.00%\t3.2GiB / 8GiB`,
            `${idB}\t10.00%\t200MiB / 8GiB`,
          ].join("\n"),
          stderr: "",
        };
      }
      if (args[0] === "logs") {
        return { status: 0, stdout: logsPayload, stderr: "" };
      }
      throw new Error(`unexpected docker command ${args.join(" ")}`);
    };
    const environment = new MemberEnvironment({
      config,
      logger: silentLogger,
      runDocker,
      socketIsSocket: () => true,
      expectedSocketPath: DOCKER_SOCKET_PATH,
      now: () => fakeNow,
    });

    const first = await environment.getEnvironment();
    assert.equal(first.state, "ready");
    assert.equal(first.docker_access, "isolated");
    assert.equal(first.running_containers, 2);
    assert.equal(first.containers_total, 3);
    assert.equal(first.cpu_usage_cores, 1.5);
    assert.equal(
      first.memory_usage_bytes,
      Math.round(3.2 * 1024 ** 3) + 200 * 1024 ** 2,
    );
    assert.equal(first.stale, false);
    assert.equal(first.error, null);
    assert.equal(infoCalls, 1);
    assert.equal(psCalls, 1);
    assert.equal(statsCalls, 1);

    const cached = await environment.getEnvironment();
    assert.equal(cached.state, "ready");
    assert.equal(infoCalls, 1);
    fakeNow += 20000;
    const refreshed = await environment.getEnvironment();
    assert.equal(refreshed.state, "ready");
    assert.equal(infoCalls, 2);

    const list = await environment.listContainers();
    assert.equal(list.state, "ready");
    assert.equal(list.containers.length, 3);
    assert.deepEqual(Object.keys(list.containers[0]).sort(), ["id", "name", "state", "status"]);
    assert.deepEqual(list.containers[0], {
      id: idA,
      name: "qa-web-1",
      state: "running",
      status: "Up 2 minutes",
    });

    const logs = await environment.getContainerLogs(idA.slice(0, 12), 50);
    assert.equal(logs.container_id, idA);
    assert.equal(logs.tail, 50);
    assert.match(logs.content, /\[REDACTED\]/);
    assert.ok(logs.content.includes("<script>alert(1)</script>"));
    for (const secret of [
      "env-secret-token",
      "env-provider-secret",
      "env-git-secret",
      "env-review-secret",
    ]) {
      assert.ok(!logs.content.includes(secret), `logs leaked ${secret}`);
    }
    assert.ok(!logs.content.includes("\u0000"));
    const logsCommand = commands.filter((entry) => entry.args[0] === "logs").at(-1);
    assert.deepEqual(logsCommand.args, ["logs", "--tail", "50", idA]);

    logsPayload = `START_${"x".repeat(MAX_LOG_BYTES + 1000)}_END_MARKER`;
    const truncated = await environment.getContainerLogs(idA, MAX_LOG_TAIL);
    assert.equal(truncated.truncated, true);
    assert.ok(Buffer.byteLength(truncated.content, "utf8") <= MAX_LOG_BYTES);
    assert.ok(truncated.content.endsWith("_END_MARKER"));
    assert.ok(!truncated.content.includes("START_"));

    for (const badId of ["bad", "a".repeat(11), "g".repeat(64), "../etc"]) {
      assert.equal(isValidContainerId(badId), false);
      await assert.rejects(
        () => environment.getContainerLogs(badId, 10),
        (error) => error instanceof DockerEnvironmentError && error.status === 400,
      );
    }
    await assert.rejects(
      () => environment.getContainerLogs("d".repeat(64), 10),
      (error) => error instanceof DockerEnvironmentError && error.status === 404,
    );
    assert.equal(parseLogTailParam(null).value, DEFAULT_LOG_TAIL);
    assert.equal(parseLogTailParam("").value, DEFAULT_LOG_TAIL);
    assert.equal(parseLogTailParam("500").value, 500);
    for (const invalid of ["0", "501", "-1", "abc", "1.5"]) {
      assert.equal(parseLogTailParam(invalid).ok, false);
    }
    await assert.rejects(
      () => environment.getContainerLogs(idA, MAX_LOG_TAIL + 1),
      (error) => error instanceof DockerEnvironmentError && error.status === 400,
    );

    psFailure = true;
    const stale = await environment.getEnvironment({ force: true });
    assert.equal(stale.state, "stale");
    assert.equal(stale.stale, true);
    assert.equal(stale.running_containers, 2);
    assert.equal(stale.cpu_usage_cores, 1.5);
    assert.ok(stale.error);
    assert.ok(!stale.error.includes("env-provider-secret"));
    assert.ok(!stale.error.includes("/run/factory-docker"));
    await assert.rejects(
      () => environment.listContainers(),
      (error) =>
        error instanceof DockerEnvironmentError &&
        error.status === 503 &&
        !error.message.includes("env-provider-secret") &&
        !error.message.includes("/run/factory-docker"),
    );

    assert.ok(
      commands.every((entry) =>
        ["info", "ps", "stats", "logs"].includes(entry.args[0]),
      ),
      "environment reads must never issue destructive or arbitrary Docker commands",
    );

    const startingEnv = new MemberEnvironment({
      config,
      logger: silentLogger,
      runDocker: () => ({ status: 0, stdout: "", stderr: "" }),
      socketIsSocket: () => false,
      expectedSocketPath: DOCKER_SOCKET_PATH,
    });
    const starting = await startingEnv.getEnvironment();
    assert.equal(starting.state, "starting");
    assert.ok(!starting.error.includes("/run/factory-docker"));
    await assert.rejects(
      () => startingEnv.listContainers(),
      (error) => error instanceof DockerEnvironmentError && error.status === 503,
    );

    const wrongRouteEnv = new MemberEnvironment({
      config,
      logger: silentLogger,
      runDocker: () => ({
        status: 0,
        stdout: '27.5.1|["factory.managed=true","factory.role=docker","factory.route=other"]',
        stderr: "",
      }),
      socketIsSocket: () => true,
      expectedSocketPath: DOCKER_SOCKET_PATH,
    });
    const wrongRoute = await wrongRouteEnv.getEnvironment();
    assert.equal(wrongRoute.state, "unavailable");
    assert.ok(!wrongRoute.error.includes("/run/factory-docker"));
    await assert.rejects(
      () => wrongRouteEnv.listContainers(),
      (error) => error instanceof DockerEnvironmentError && error.status === 503,
    );

    const hangingConfig = loadConfig(
      envFor(root, {
        DOCKER_ACCESS: "isolated",
        DOCKER_HOST: DOCKER_HOST_URL,
        MEMBER_ROUTE: "qa",
        DOCKER_ENVIRONMENT_TIMEOUT_MS: "30",
      }),
    );
    const hangingEnv = new MemberEnvironment({
      config: hangingConfig,
      logger: silentLogger,
      runDocker: () => new Promise(() => {}),
      socketIsSocket: () => true,
      expectedSocketPath: DOCKER_SOCKET_PATH,
    });
    const started = Date.now();
    const timedOut = await hangingEnv.getEnvironment();
    assert.ok(Date.now() - started < 500);
    assert.equal(timedOut.state, "unavailable");
    assert.match(timedOut.error, /timed out/);
    await assert.rejects(
      () => hangingEnv.listContainers(),
      (error) => error instanceof DockerEnvironmentError && error.status === 504,
    );
  } finally {
    cleanupRoot(root);
  }
});

test("Member HTTP environment, container and log endpoints stay bounded and do not break health, tasks, docs or lessons", async () => {
  const root = makeTempRoot();
  let server;
  try {
    const idA = "a".repeat(64);
    const idB = "b".repeat(64);
    const token = "http-env-api-token";
    const config = loadConfig(
      envFor(root, {
        API_TOKEN: token,
        PROVIDER_API_KEY: "http-provider-secret",
        GIT_SSH_KEY: "http-git-secret",
        DOCKER_ACCESS: "isolated",
        DOCKER_HOST: DOCKER_HOST_URL,
        MEMBER_ROUTE: "qa",
        DOCKER_ENVIRONMENT_REFRESH_MS: "1",
        DOCKER_ENVIRONMENT_TIMEOUT_MS: "1000",
      }),
    );
    const db = new TaskStore(config.dbPath);
    let psFailure = false;
    let lastLogsArgs = null;
    const runDocker = (args) => {
      if (args[0] === "info") {
        return {
          status: 0,
          stdout: '27.5.1|["factory.managed=true","factory.role=docker","factory.route=qa"]',
          stderr: "",
        };
      }
      if (args[0] === "ps") {
        if (psFailure) {
          return { status: 1, stdout: "", stderr: "docker ps failed http-provider-secret" };
        }
        return {
          status: 0,
          stdout: `${idA}\tweb\trunning\tUp 1 minute\n${idB}\tdb\texited\tExited (1) 2 minutes ago`,
          stderr: "",
        };
      }
      if (args[0] === "stats") {
        return { status: 0, stdout: `${idA}\t75.00%\t512MiB / 1GiB`, stderr: "" };
      }
      if (args[0] === "logs") {
        lastLogsArgs = [...args];
        return {
          status: 0,
          stdout: `web log token=${token} provider=http-provider-secret git=http-git-secret <b>UNSAFE</b>\n`,
          stderr: "",
        };
      }
      throw new Error(`unexpected docker ${args.join(" ")}`);
    };
    const memberEnvironment = new MemberEnvironment({
      config,
      logger: silentLogger,
      runDocker,
      socketIsSocket: () => true,
      expectedSocketPath: DOCKER_SOCKET_PATH,
    });
    const fakeLifecycle = {
      enabled: false,
      prepareForWork() {
        return { containers: [], volumes: [], networks: [] };
      },
      verifyIdentity() {
        return { route: "qa", version: "test" };
      },
      cleanupWorkloads() {
        return { containers: [], volumes: [], networks: [] };
      },
      collectFailureDiagnostics() {
        return "";
      },
    };
    server = await startServer({
      config,
      db,
      runner: new FakeRunner(db, silentLogger),
      memberEnvironment,
      dockerLifecycle: fakeLifecycle,
      host: "127.0.0.1",
      port: 0,
      logger: silentLogger,
    });

    const noAuthEnv = await http(server.url, "/api/v1/environment");
    assert.equal(noAuthEnv.status, 401);
    const noAuthContainers = await http(server.url, "/api/v1/containers");
    assert.equal(noAuthContainers.status, 401);
    const noAuthLogs = await http(server.url, `/api/v1/containers/${idA}/logs`);
    assert.equal(noAuthLogs.status, 401);
    assert.equal(
      (await http(server.url, "/api/v1/environment", { method: "POST", token })).status,
      405,
    );
    assert.equal(
      (await http(server.url, "/api/v1/containers", { method: "DELETE", token })).status,
      405,
    );

    const environment = await http(server.url, "/api/v1/environment", { token });
    assert.equal(environment.status, 200);
    assert.equal(environment.json.state, "ready");
    assert.equal(environment.json.running_containers, 1);
    assert.equal(environment.json.containers_total, 2);
    assert.equal(environment.json.memory_usage_bytes, 512 * 1024 ** 2);
    assert.equal(environment.json.cpu_usage_cores, 0.75);

    const containers = await http(server.url, "/api/v1/containers", { token });
    assert.equal(containers.status, 200);
    assert.equal(containers.json.containers.length, 2);
    assert.deepEqual(Object.keys(containers.json.containers[0]).sort(), [
      "id",
      "name",
      "state",
      "status",
    ]);

    const logs = await http(server.url, `/api/v1/containers/${idA.slice(0, 12)}/logs?tail=50`, {
      token,
    });
    assert.equal(logs.status, 200);
    assert.equal(logs.json.container_id, idA);
    assert.equal(logs.json.tail, 50);
    assert.deepEqual(lastLogsArgs, ["logs", "--tail", "50", idA]);
    assert.match(logs.json.content, /\[REDACTED\]/);
    assert.ok(logs.json.content.includes("<b>UNSAFE</b>"));
    for (const secret of [token, "http-provider-secret", "http-git-secret"]) {
      assert.ok(!logs.text.includes(secret), `HTTP logs leaked ${secret}`);
    }

    const malformed = await http(server.url, "/api/v1/containers/not-an-id/logs", { token });
    assert.equal(malformed.status, 400);
    const missing = await http(server.url, `/api/v1/containers/${"d".repeat(64)}/logs`, { token });
    assert.equal(missing.status, 404);
    for (const invalidTail of ["0", "501", "abc"]) {
      const response = await http(
        server.url,
        `/api/v1/containers/${idA}/logs?tail=${invalidTail}`,
        { token },
      );
      assert.equal(response.status, 400, `tail=${invalidTail}`);
    }
    const maxTail = await http(
      server.url,
      `/api/v1/containers/${idA}/logs?tail=${MAX_LOG_TAIL}`,
      { token },
    );
    assert.equal(maxTail.status, 200);
    assert.deepEqual(lastLogsArgs.slice(0, 2), ["logs", "--tail"]);
    assert.equal(lastLogsArgs[2], String(MAX_LOG_TAIL));

    psFailure = true;
    await sleep(5);
    const failedEnvironment = await http(server.url, "/api/v1/environment", { token });
    assert.equal(failedEnvironment.status, 200);
    assert.equal(failedEnvironment.json.state, "stale");
    assert.equal(failedEnvironment.json.running_containers, 1);
    assert.ok(failedEnvironment.json.error);
    assert.ok(!failedEnvironment.text.includes("http-provider-secret"));
    const failedContainers = await http(server.url, "/api/v1/containers", { token });
    assert.equal(failedContainers.status, 503);
    assert.ok(!failedContainers.text.includes("http-provider-secret"));

    assert.equal((await http(server.url, "/health")).status, 200);
    const status = await http(server.url, "/api/v1/status", { token });
    assert.equal(status.status, 200);
    assert.equal(status.json.model_ready, true);
    const tasks = await http(server.url, "/api/v1/tasks", { token });
    assert.equal(tasks.status, 200);
    assert.ok(Array.isArray(tasks.json));
    const putProject = await http(server.url, "/api/v1/files/project-md", {
      method: "PUT",
      token,
      body: { content: "# Project\nStill usable during Docker failure.\n" },
    });
    assert.equal(putProject.status, 200);
    const getProject = await http(server.url, "/api/v1/files/project-md", { token });
    assert.equal(getProject.status, 200);
    assert.match(getProject.json.content, /Still usable during Docker failure/);
    const lessons = await http(server.url, "/api/v1/lessons", { token });
    assert.equal(lessons.status, 200);
    assert.ok(Array.isArray(lessons.json));
  } finally {
    if (server) await server.close();
    cleanupRoot(root);
  }
});

test("Member HTTP environment endpoints report disabled Docker access without invoking Docker", async () => {
  const root = makeTempRoot();
  let server;
  try {
    const token = "disabled-http-token";
    const config = loadConfig(
      envFor(root, {
        API_TOKEN: token,
        DOCKER_ENVIRONMENT_TIMEOUT_MS: "1000",
      }),
    );
    const db = new TaskStore(config.dbPath);
    let calls = 0;
    const memberEnvironment = new MemberEnvironment({
      config,
      logger: silentLogger,
      runDocker: () => {
        calls += 1;
        return { status: 0, stdout: "", stderr: "" };
      },
      socketIsSocket: () => true,
    });
    server = await startServer({
      config,
      db,
      runner: new FakeRunner(db, silentLogger),
      memberEnvironment,
      host: "127.0.0.1",
      port: 0,
      logger: silentLogger,
    });
    const env = await http(server.url, "/api/v1/environment", { token });
    assert.equal(env.status, 200);
    assert.equal(env.json.state, "disabled");
    assert.equal(env.json.docker_access, "disabled");
    const containers = await http(server.url, "/api/v1/containers", { token });
    assert.equal(containers.status, 200);
    assert.equal(containers.json.state, "disabled");
    assert.deepEqual(containers.json.containers, []);
    const logs = await http(server.url, `/api/v1/containers/${"a".repeat(64)}/logs`, { token });
    assert.equal(logs.status, 503);
    assert.match(logs.json.error, /disabled/i);
    assert.equal(calls, 0);
  } finally {
    if (server) await server.close();
    cleanupRoot(root);
  }
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

let failed = 0;
for (const { name, fn } of tests) {
  const started = Date.now();
  try {
    await fn();
    console.log(`PASS ${name} (${Date.now() - started}ms)`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}`);
    console.error(error?.stack ?? error);
  }
}

if (failed > 0) {
  console.error(`\n${failed} test(s) failed`);
  process.exit(1);
}
console.log(`\nAll ${tests.length} smoke tests passed`);
