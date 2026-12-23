import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { errorMessage, redactSecrets, type AppConfig, type Logger } from "./config.js";
import {
  DOCKER_SOCKET_PATH,
  parseDockerInfoOutput,
  type DockerCommandResult,
} from "./docker-lifecycle.js";

export type EnvironmentState =
  | "disabled"
  | "starting"
  | "ready"
  | "unavailable"
  | "stale";

export interface MemberEnvironmentSnapshot {
  state: EnvironmentState;
  docker_access: "disabled" | "isolated";
  running_containers: number | null;
  containers_total: number | null;
  memory_usage_bytes: number | null;
  cpu_usage_cores: number | null;
  stale: boolean;
  updated_at: string | null;
  collected_at: string | null;
  error: string | null;
}

export interface MemberContainerSummary {
  id: string;
  name: string;
  state: string;
  status: string;
}

export interface MemberContainerList {
  state: EnvironmentState;
  docker_access: "disabled" | "isolated";
  containers: MemberContainerSummary[];
  truncated: boolean;
  collected_at: string | null;
  error: string | null;
}

export interface MemberContainerLogs {
  container_id: string;
  tail: number;
  content: string;
  truncated: boolean;
  collected_at: string;
}

export type DockerEnvironmentRunner = (
  args: string[],
  options?: { timeoutMs?: number },
) => DockerCommandResult | Promise<DockerCommandResult>;

export interface MemberEnvironmentOptions {
  config: AppConfig;
  logger: Logger;
  runDocker?: DockerEnvironmentRunner;
  socketIsSocket?: (socketPath: string) => boolean;
  expectedSocketPath?: string;
  now?: () => number;
}

export const DEFAULT_ENVIRONMENT_TIMEOUT_MS = 3000;
export const DEFAULT_ENVIRONMENT_REFRESH_MS = 10000;
export const MAX_CONTAINER_LIST = 100;
export const DEFAULT_LOG_TAIL = 100;
export const MAX_LOG_TAIL = 500;
export const MAX_LOG_BYTES = 64 * 1024;
const MAX_COMMAND_OUTPUT_BYTES = 2 * 1024 * 1024;
const CONTAINER_ID_RE = /^[a-f0-9]{12,64}$/;
const MEMORY_UNITS: Record<string, number> = {
  "": 1,
  b: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  mib: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
  gib: 1024 ** 3,
  t: 1024 ** 4,
  tb: 1024 ** 4,
  tib: 1024 ** 4,
};

export class DockerEnvironmentError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "DockerEnvironmentError";
    this.status = status;
    this.code = code;
  }
}

export function isValidContainerId(value: unknown): value is string {
  return typeof value === "string" && CONTAINER_ID_RE.test(value);
}

export function parseLogTailParam(raw: string | null | undefined):
  | { ok: true; value: number }
  | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, value: DEFAULT_LOG_TAIL };
  }
  if (!/^\d+$/.test(raw)) {
    return { ok: false, error: `tail must be an integer between 1 and ${MAX_LOG_TAIL}` };
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_LOG_TAIL) {
    return { ok: false, error: `tail must be an integer between 1 and ${MAX_LOG_TAIL}` };
  }
  return { ok: true, value };
}

function defaultSocketIsSocket(socketPath: string): boolean {
  try {
    return lstatSync(socketPath).isSocket();
  } catch {
    return false;
  }
}

function createAsyncDockerRunner(
  host: string | null,
  maxOutputBytes: number = MAX_COMMAND_OUTPUT_BYTES,
): DockerEnvironmentRunner {
  return (args, options = {}) => {
    const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? DEFAULT_ENVIRONMENT_TIMEOUT_MS));
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.DOCKER_CONTEXT;
    if (host) env.DOCKER_HOST = host;
    else delete env.DOCKER_HOST;
    return new Promise<DockerCommandResult>((resolve) => {
      let settled = false;
      let timedOut = false;
      let stdout = "";
      let stderr = "";
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const child = spawn("docker", args, {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const finish = (result: DockerCommandResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // Best effort; the promise still settles below.
        }
        finish({
          status: 1,
          stdout,
          stderr: `${stderr}${stderr ? "\n" : ""}command timed out after ${timeoutMs}ms`,
          timedOut: true,
        });
      }, timeoutMs);
      timer.unref?.();
      const appendBounded = (stream: "stdout" | "stderr", chunk: Buffer) => {
        if (settled) return;
        const currentBytes = stream === "stdout" ? stdoutBytes : stderrBytes;
        if (currentBytes + chunk.length > maxOutputBytes) {
          const remaining = Math.max(0, maxOutputBytes - currentBytes);
          const text = chunk.subarray(0, remaining).toString("utf8");
          if (stream === "stdout") {
            stdout += text;
            stdoutBytes += remaining;
          } else {
            stderr += text;
            stderrBytes += remaining;
          }
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore.
          }
          finish({
            status: 1,
            stdout,
            stderr: `${stderr}${stderr ? "\n" : ""}command output exceeded ${maxOutputBytes} bytes`,
          });
          return;
        }
        const text = chunk.toString("utf8");
        if (stream === "stdout") {
          stdout += text;
          stdoutBytes += chunk.length;
        } else {
          stderr += text;
          stderrBytes += chunk.length;
        }
      };
      child.stdout?.on("data", (chunk: Buffer) => appendBounded("stdout", chunk));
      child.stderr?.on("data", (chunk: Buffer) => appendBounded("stderr", chunk));
      child.on("error", (error) => {
        finish({
          status: 1,
          stdout,
          stderr: `${stderr}${stderr ? "\n" : ""}${errorMessage(error)}`,
        });
      });
      child.on("close", (code) => {
        finish({
          status: code === null ? 1 : code,
          stdout,
          stderr,
          timedOut,
        });
      });
    });
  };
}

function parseMemoryBytes(value: string): number | null {
  const match = /^([0-9]+(?:\.[0-9]+)?)\s*([A-Za-z]*)$/.exec(value.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = MEMORY_UNITS[match[2].toLowerCase()];
  if (!Number.isFinite(amount) || amount < 0 || unit === undefined) return null;
  return Math.round(amount * unit);
}

function parseStatsOutput(stdout: string, expectedRunningIds: Set<string>): {
  memoryBytes: number | null;
  cpuCores: number | null;
} {
  const seen = new Set<string>();
  let memoryTotal = 0;
  let cpuPercentTotal = 0;
  let parsed = 0;
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const fields = line.split("\t");
    if (fields.length < 3) continue;
    const id = fields[0].trim().toLowerCase();
    if (!/^[a-f0-9]{12,64}$/.test(id)) continue;
    let matchedId = id;
    if (expectedRunningIds.size > 0) {
      if (expectedRunningIds.has(id)) {
        matchedId = id;
      } else {
        const matches = [...expectedRunningIds].filter((expected) => expected.startsWith(id));
        if (matches.length !== 1) continue;
        matchedId = matches[0];
      }
    }
    const cpuRaw = fields[1].trim().replace(/%$/, "");
    const cpu = Number(cpuRaw);
    const memoryRaw = fields[2].split("/")[0]?.trim() ?? "";
    const memory = parseMemoryBytes(memoryRaw);
    if (!Number.isFinite(cpu) || cpu < 0 || memory === null) continue;
    if (seen.has(matchedId)) continue;
    seen.add(matchedId);
    memoryTotal += memory;
    cpuPercentTotal += cpu;
    parsed += 1;
  }
  if (expectedRunningIds.size > 0) {
    for (const id of expectedRunningIds) {
      if (!seen.has(id)) return { memoryBytes: null, cpuCores: null };
    }
  } else if (parsed === 0) {
    return { memoryBytes: 0, cpuCores: 0 };
  }
  return {
    memoryBytes: memoryTotal,
    cpuCores: Math.round((cpuPercentTotal / 100) * 1000) / 1000,
  };
}

function parseContainersOutput(stdout: string): {
  all: MemberContainerSummary[];
  returned: MemberContainerSummary[];
  truncated: boolean;
} {
  const all: MemberContainerSummary[] = [];
  const seen = new Set<string>();
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const fields = line.split("\t");
    if (fields.length < 4) continue;
    const id = fields[0].trim().toLowerCase();
    const name = fields[1].trim().replace(/^\//, "");
    const state = fields[2].trim().toLowerCase() || fields[3].trim().split(/\s+/)[0]?.toLowerCase() || "unknown";
    const status = fields.slice(3).join("\t").trim();
    if (!/^[a-f0-9]{12,64}$/.test(id) || !name || seen.has(id)) continue;
    seen.add(id);
    all.push({ id, name, state, status });
  }
  return {
    all,
    returned: all.slice(0, MAX_CONTAINER_LIST),
    truncated: all.length > MAX_CONTAINER_LIST,
  };
}

function sanitizeLogText(text: string): string {
  return String(text ?? "")
    .replace(/\u0000/g, "")
    .replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

function boundLogBytes(text: string, maxBytes: number): { content: string; truncated: boolean } {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) return { content: text, truncated: false };
  return {
    content: buffer.subarray(buffer.length - maxBytes).toString("utf8"),
    truncated: true,
  };
}

function disabledSnapshot(): MemberEnvironmentSnapshot {
  return {
    state: "disabled",
    docker_access: "disabled",
    running_containers: null,
    containers_total: null,
    memory_usage_bytes: null,
    cpu_usage_cores: null,
    stale: false,
    updated_at: null,
    collected_at: null,
    error: null,
  };
}

export class MemberEnvironment {
  private readonly config: AppConfig;
  private readonly logger: Logger;
  private readonly runDocker: DockerEnvironmentRunner;
  private readonly socketIsSocket: (socketPath: string) => boolean;
  private readonly socketPath: string;
  private readonly expectedHost: string;
  private readonly timeoutMs: number;
  private readonly refreshIntervalMs: number;
  private readonly now: () => number;
  private lastSuccess: MemberEnvironmentSnapshot | null = null;
  private cached: { at: number; snapshot: MemberEnvironmentSnapshot } | null = null;
  private lastFailureSignature: string | null = null;

  constructor(options: MemberEnvironmentOptions) {
    this.config = options.config;
    this.logger = options.logger;
    this.socketPath = options.expectedSocketPath ?? DOCKER_SOCKET_PATH;
    this.expectedHost = `unix://${this.socketPath}`;
    this.runDocker =
      options.runDocker ?? createAsyncDockerRunner(this.expectedHost);
    this.socketIsSocket = options.socketIsSocket ?? defaultSocketIsSocket;
    this.timeoutMs =
      this.config.dockerEnvironmentTimeoutMs ?? DEFAULT_ENVIRONMENT_TIMEOUT_MS;
    this.refreshIntervalMs =
      this.config.dockerEnvironmentRefreshMs ?? DEFAULT_ENVIRONMENT_REFRESH_MS;
    this.now = options.now ?? (() => Date.now());
  }

  get enabled(): boolean {
    return this.config.dockerAccess === "isolated";
  }

  private clone(snapshot: MemberEnvironmentSnapshot): MemberEnvironmentSnapshot {
    return { ...snapshot };
  }

  private redact(text: string): string {
    return redactSecrets(String(text ?? ""), this.config);
  }

  private logFailure(message: string): void {
    if (this.lastFailureSignature === message) return;
    this.lastFailureSignature = message;
    try {
      this.logger.warn(this.redact(message));
    } catch {
      // Logging must not break the read-only status endpoint.
    }
  }

  private async runBounded(
    args: string[],
    deadline: number,
  ): Promise<DockerCommandResult> {
    const remaining = Math.max(0, Math.floor(deadline - Date.now()));
    if (remaining <= 0) {
      return { status: 1, stdout: "", stderr: "command timed out", timedOut: true };
    }
    const timeoutMs = Math.max(1, remaining);
    let timer: NodeJS.Timeout | null = null;
    try {
      const invocation = Promise.resolve()
        .then(() => this.runDocker(args, { timeoutMs }))
        .catch((error): DockerCommandResult => ({
          status: 1,
          stdout: "",
          stderr: errorMessage(error),
        }));
      const timeout = new Promise<DockerCommandResult>((resolve) => {
        timer = setTimeout(() => {
          resolve({
            status: 1,
            stdout: "",
            stderr: `command timed out after ${timeoutMs}ms`,
            timedOut: true,
          });
        }, timeoutMs);
      });
      return await Promise.race([invocation, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async verifyIdentity(deadline: number): Promise<{ route: string; version: string }> {
    if (!this.enabled) {
      throw new DockerEnvironmentError(503, "docker_disabled", "Docker access is disabled for this member");
    }
    const host = this.config.dockerHost;
    if (!host || host !== this.expectedHost) {
      throw new DockerEnvironmentError(
        503,
        "docker_identity_unavailable",
        "Dedicated Docker engine must use the expected route socket",
      );
    }
    const route = this.config.memberRoute;
    if (!route) {
      throw new DockerEnvironmentError(
        503,
        "docker_identity_unavailable",
        "Cannot verify dedicated Docker engine identity without a member route",
      );
    }
    if (!this.socketIsSocket(this.socketPath)) {
      throw new DockerEnvironmentError(
        503,
        "docker_starting",
        `Dedicated Docker engine socket ${this.socketPath} is missing or not a Unix socket`,
      );
    }
    const result = await this.runBounded(
      ["info", "--format", "{{.ServerVersion}}|{{json .Labels}}"],
      deadline,
    );
    if (result.timedOut || result.status !== 0) {
      const detail = this.redact(`${result.stderr}${result.stdout}`.trim());
      if (result.timedOut) {
        throw new DockerEnvironmentError(
          504,
          "docker_timeout",
          `Dedicated Docker engine query timed out${detail ? `: ${detail}` : ""}`,
        );
      }
      throw new DockerEnvironmentError(
        503,
        "docker_starting",
        `Dedicated Docker engine is not ready: ${detail || `exit ${result.status}`}`,
      );
    }
    try {
      return parseDockerInfoOutput(result.stdout, route);
    } catch (error) {
      throw new DockerEnvironmentError(
        503,
        "docker_identity_mismatch",
        errorMessage(error),
      );
    }
  }

  private classifyFailure(error: unknown): {
    state: EnvironmentState;
    status: number;
    error: string;
  } {
    const message = errorMessage(error);
    if (error instanceof DockerEnvironmentError) {
      if (error.code === "docker_timeout") {
        return { state: "unavailable", status: 504, error: "Docker environment query timed out" };
      }
      if (error.code === "docker_identity_mismatch") {
        return {
          state: "unavailable",
          status: 503,
          error: "Dedicated Docker engine identity could not be verified",
        };
      }
      if (error.code === "docker_starting") {
        if (/timed out/i.test(message)) {
          return { state: "unavailable", status: 504, error: "Docker environment query timed out" };
        }
        return {
          state: "starting",
          status: 503,
          error: "Dedicated Docker engine is starting or not reachable",
        };
      }
      return { state: "unavailable", status: 503, error: "Dedicated Docker engine is unavailable" };
    }
    if (/timed out/i.test(message)) {
      return { state: "unavailable", status: 504, error: "Docker environment query timed out" };
    }
    if (/missing or not a Unix socket|Cannot connect|connection refused|no such file|not ready/i.test(message)) {
      return {
        state: "starting",
        status: 503,
        error: "Dedicated Docker engine is starting or not reachable",
      };
    }
    return { state: "unavailable", status: 503, error: "Dedicated Docker engine is unavailable" };
  }

  private failureSnapshot(
    state: EnvironmentState,
    error: string,
  ): MemberEnvironmentSnapshot {
    const base = this.lastSuccess ? { ...this.lastSuccess } : null;
    if (base) {
      return {
        ...base,
        state: "stale",
        stale: true,
        error,
      };
    }
    return {
      state,
      docker_access: "isolated",
      running_containers: null,
      containers_total: null,
      memory_usage_bytes: null,
      cpu_usage_cores: null,
      stale: false,
      updated_at: null,
      collected_at: null,
      error,
    };
  }

  async getEnvironment(options: { force?: boolean } = {}): Promise<MemberEnvironmentSnapshot> {
    if (!this.enabled) {
      return disabledSnapshot();
    }
    const nowMs = this.now();
    if (
      !options.force &&
      this.cached &&
      nowMs - this.cached.at >= 0 &&
      nowMs - this.cached.at < this.refreshIntervalMs
    ) {
      return this.clone(this.cached.snapshot);
    }
    const deadline = Date.now() + this.timeoutMs;
    try {
      await this.verifyIdentity(deadline);
      this.lastFailureSignature = null;
      const ps = await this.runBounded(
        ["ps", "-a", "--no-trunc", "--format", "{{.ID}}\t{{.Names}}\t{{.State}}\t{{.Status}}"],
        deadline,
      );
      if (ps.timedOut || ps.status !== 0) {
        throw new DockerEnvironmentError(
          ps.timedOut ? 504 : 503,
          ps.timedOut ? "docker_timeout" : "docker_query_failed",
          ps.timedOut ? "docker ps timed out" : `docker ps failed: ${this.redact(`${ps.stderr}${ps.stdout}`.trim())}`,
        );
      }
      const parsed = parseContainersOutput(ps.stdout);
      const running = parsed.all.filter((entry) => entry.state === "running");
      const runningIds = new Set(running.map((entry) => entry.id));
      let memoryBytes: number | null = 0;
      let cpuCores: number | null = 0;
      let usageError: string | null = null;
      if (running.length > 0) {
        const stats = await this.runBounded(
          [
            "stats",
            "--no-stream",
            "--no-trunc",
            "--format",
            "{{.ID}}\t{{.CPUPerc}}\t{{.MemUsage}}",
          ],
          deadline,
        );
        if (stats.timedOut) {
          memoryBytes = null;
          cpuCores = null;
          usageError = "Resource usage query timed out";
        } else if (stats.status !== 0) {
          memoryBytes = null;
          cpuCores = null;
          usageError = "Resource usage unavailable";
          this.logFailure(`Docker stats failed: ${stats.stderr}${stats.stdout}`);
        } else {
          const usage = parseStatsOutput(stats.stdout, runningIds);
          memoryBytes = usage.memoryBytes;
          cpuCores = usage.cpuCores;
          if (memoryBytes === null || cpuCores === null) {
            usageError = "Resource usage unavailable";
          }
        }
      }
      const collectedAt = new Date(this.now()).toISOString();
      const snapshot: MemberEnvironmentSnapshot = {
        state: "ready",
        docker_access: "isolated",
        running_containers: running.length,
        containers_total: parsed.all.length,
        memory_usage_bytes: memoryBytes,
        cpu_usage_cores: cpuCores,
        stale: false,
        updated_at: collectedAt,
        collected_at: collectedAt,
        error: usageError,
      };
      this.lastSuccess = this.clone(snapshot);
      this.cached = { at: this.now(), snapshot: this.clone(snapshot) };
      return this.clone(snapshot);
    } catch (error) {
      const classified = this.classifyFailure(error);
      this.logFailure(`Docker environment refresh failed: ${errorMessage(error)}`);
      return this.clone(
        this.failureSnapshot(classified.state, classified.error),
      );
    }
  }

  async listContainers(): Promise<MemberContainerList> {
    if (!this.enabled) {
      return {
        state: "disabled",
        docker_access: "disabled",
        containers: [],
        truncated: false,
        collected_at: null,
        error: null,
      };
    }
    const deadline = Date.now() + this.timeoutMs;
    try {
      await this.verifyIdentity(deadline);
      const ps = await this.runBounded(
        ["ps", "-a", "--no-trunc", "--format", "{{.ID}}\t{{.Names}}\t{{.State}}\t{{.Status}}"],
        deadline,
      );
      if (ps.timedOut || ps.status !== 0) {
        const classified = this.classifyFailure(
          new DockerEnvironmentError(
            ps.timedOut ? 504 : 503,
            ps.timedOut ? "docker_timeout" : "docker_query_failed",
            ps.timedOut ? "docker ps timed out" : `docker ps failed: ${this.redact(`${ps.stderr}${ps.stdout}`.trim())}`,
          ),
        );
        throw new DockerEnvironmentError(
          classified.status,
          ps.timedOut ? "docker_timeout" : "docker_query_failed",
          classified.error,
        );
      }
      const parsed = parseContainersOutput(ps.stdout);
      return {
        state: "ready",
        docker_access: "isolated",
        containers: parsed.returned,
        truncated: parsed.truncated,
        collected_at: new Date(this.now()).toISOString(),
        error: null,
      };
    } catch (error) {
      this.logFailure(`Docker container list failed: ${errorMessage(error)}`);
      const classified = this.classifyFailure(error);
      throw new DockerEnvironmentError(
        classified.status,
        error instanceof DockerEnvironmentError ? error.code : "docker_query_failed",
        classified.error,
      );
    }
  }

  async getContainerLogs(
    containerId: string,
    tail: number,
  ): Promise<MemberContainerLogs> {
    if (!isValidContainerId(containerId)) {
      throw new DockerEnvironmentError(400, "invalid_container_id", "invalid container id");
    }
    if (!Number.isInteger(tail) || tail < 1 || tail > MAX_LOG_TAIL) {
      throw new DockerEnvironmentError(
        400,
        "invalid_tail",
        `tail must be an integer between 1 and ${MAX_LOG_TAIL}`,
      );
    }
    if (!this.enabled) {
      throw new DockerEnvironmentError(503, "docker_disabled", "Docker access is disabled for this member");
    }
    const deadline = Date.now() + this.timeoutMs;
    try {
      await this.verifyIdentity(deadline);
      const ps = await this.runBounded(
        ["ps", "-a", "--no-trunc", "--format", "{{.ID}}\t{{.Names}}\t{{.State}}\t{{.Status}}"],
        deadline,
      );
      if (ps.timedOut || ps.status !== 0) {
        const classified = this.classifyFailure(
          new DockerEnvironmentError(
            ps.timedOut ? 504 : 503,
            ps.timedOut ? "docker_timeout" : "docker_query_failed",
            ps.timedOut ? "docker ps timed out" : `docker ps failed: ${this.redact(`${ps.stderr}${ps.stdout}`.trim())}`,
          ),
        );
        throw new DockerEnvironmentError(
          classified.status,
          ps.timedOut ? "docker_timeout" : "docker_query_failed",
          classified.error,
        );
      }
      const parsed = parseContainersOutput(ps.stdout);
      const matches = parsed.all.filter((entry) =>
        containerId.length >= 64
          ? entry.id === containerId
          : entry.id === containerId || entry.id.startsWith(containerId),
      );
      if (matches.length === 0) {
        throw new DockerEnvironmentError(404, "container_not_found", "container not found");
      }
      if (matches.length > 1) {
        throw new DockerEnvironmentError(400, "ambiguous_container_id", "container id is ambiguous");
      }
      const matchedId = matches[0].id;
      const logs = await this.runBounded(
        ["logs", "--tail", String(tail), matchedId],
        deadline,
      );
      if (logs.timedOut) {
        throw new DockerEnvironmentError(504, "docker_timeout", "Docker log request timed out");
      }
      if (logs.status !== 0) {
        this.logFailure(`Docker logs failed: ${logs.stderr}${logs.stdout}`);
        throw new DockerEnvironmentError(503, "docker_query_failed", "Container logs unavailable");
      }
      const raw = this.redact(`${logs.stdout}${logs.stderr}`);
      const bounded = boundLogBytes(sanitizeLogText(raw), MAX_LOG_BYTES);
      return {
        container_id: matchedId,
        tail,
        content: bounded.content,
        truncated: bounded.truncated,
        collected_at: new Date(this.now()).toISOString(),
      };
    } catch (error) {
      if (
        error instanceof DockerEnvironmentError &&
        (error.status === 404 || error.status === 400)
      ) {
        throw error;
      }
      const classified = this.classifyFailure(error);
      const mapped =
        classified.error === "Docker environment query timed out"
          ? "Docker log request timed out"
          : error instanceof DockerEnvironmentError &&
              error.status === 503 &&
              error.message === "Container logs unavailable"
            ? "Container logs unavailable"
            : classified.error;
      throw new DockerEnvironmentError(
        classified.status,
        error instanceof DockerEnvironmentError ? error.code : "docker_query_failed",
        mapped,
      );
    }
  }
}
