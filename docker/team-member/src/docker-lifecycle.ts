import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { errorMessage, redactSecrets, type AppConfig, type Logger } from "./config.js";

export const DOCKER_SOCKET_PATH = "/run/factory-docker/docker.sock";
export const DOCKER_HOST_URL = `unix://${DOCKER_SOCKET_PATH}`;

const BUILTIN_NETWORKS = new Set(["bridge", "host", "none"]);
const COMMAND_TIMEOUT_MS = 10_000;
const READINESS_TIMEOUT_MS = 5_000;
const DIAGNOSTIC_MAX_CHARS = 6_000;
const DIAGNOSTIC_MAX_CONTAINERS = 10;
const DIAGNOSTIC_LOG_LINES = 40;
const COMMAND_CHUNK_SIZE = 50;

export class DockerLifecycleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DockerLifecycleError";
  }
}

export interface DockerCommandResult {
  status: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export type DockerCommandRunner = (
  args: string[],
  options?: { timeoutMs?: number },
) => DockerCommandResult;

export interface DockerLifecycleOptions {
  config: AppConfig;
  logger: Logger;
  runDocker?: DockerCommandRunner;
  socketIsSocket?: (socketPath: string) => boolean;
  expectedSocketPath?: string;
}

export interface DockerCleanupSummary {
  containers: string[];
  volumes: string[];
  networks: string[];
}

export interface DockerEngineIdentity {
  route: string;
  version: string;
}

export function composeProjectNameForTask(route: string | null | undefined, taskId: string): string {
  const raw = `factory-${route || "member"}-${taskId}`.toLowerCase();
  let name = raw.replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+/, "");
  if (!name) name = "factory-task";
  if (name.length > 63) {
    const digest = createHash("sha256").update(raw).digest("hex").slice(0, 12);
    name = `${name.slice(0, 50)}-${digest}`;
  }
  return name;
}

const REQUIRED_DAEMON_LABELS: Record<string, string> = {
  "factory.managed": "true",
  "factory.role": "docker",
};

export function parseDockerDaemonLabels(
  rawLabels: unknown,
  expectedRoute: string,
): Record<string, string> {
  if (!expectedRoute) {
    throw new DockerLifecycleError(
      "Dedicated Docker engine identity check failed: expected route is missing",
    );
  }
  if (!Array.isArray(rawLabels)) {
    throw new DockerLifecycleError(
      "Dedicated Docker engine identity check failed: .Labels must be a JSON string array, not an object or scalar",
    );
  }
  const labels = new Map<string, string>();
  for (const entry of rawLabels) {
    if (typeof entry !== "string") {
      throw new DockerLifecycleError(
        "Dedicated Docker engine identity check failed: .Labels contains a non-string entry",
      );
    }
    const equals = entry.indexOf("=");
    if (equals <= 0) {
      throw new DockerLifecycleError(
        `Dedicated Docker engine identity check failed: .Labels contains a malformed entry ${JSON.stringify(entry)}`,
      );
    }
    const key = entry.slice(0, equals);
    const value = entry.slice(equals + 1);
    if (labels.has(key) && labels.get(key) !== value) {
      throw new DockerLifecycleError(
        `Dedicated Docker engine identity check failed: conflicting values for ${key} (${JSON.stringify(labels.get(key))} and ${JSON.stringify(value)})`,
      );
    }
    labels.set(key, value);
  }
  const expected: Record<string, string> = {
    ...REQUIRED_DAEMON_LABELS,
    "factory.route": expectedRoute,
  };
  for (const [key, value] of Object.entries(expected)) {
    if (!labels.has(key)) {
      throw new DockerLifecycleError(
        `Dedicated Docker engine identity check failed: missing required label ${key}=${value}`,
      );
    }
    if (labels.get(key) !== value) {
      throw new DockerLifecycleError(
        `Dedicated Docker engine identity check failed: expected ${key}=${value}, got ${JSON.stringify(labels.get(key))}`,
      );
    }
  }
  return Object.fromEntries(labels.entries());
}

export function parseDockerInfoOutput(
  stdout: string,
  expectedRoute: string,
): DockerEngineIdentity {
  const text = String(stdout ?? "").trim();
  const separator = text.indexOf("|");
  if (separator <= 0) {
    throw new DockerLifecycleError(
      "Dedicated Docker engine readiness probe returned an unexpected response",
    );
  }
  const version = text.slice(0, separator).trim();
  if (!version) {
    throw new DockerLifecycleError(
      "Dedicated Docker engine did not report a server version",
    );
  }
  let parsedLabels: unknown;
  try {
    parsedLabels = JSON.parse(text.slice(separator + 1));
  } catch {
    throw new DockerLifecycleError(
      "Dedicated Docker engine identity check failed: .Labels is not valid JSON",
    );
  }
  parseDockerDaemonLabels(parsedLabels, expectedRoute);
  return { route: expectedRoute, version };
}

function defaultSocketIsSocket(socketPath: string): boolean {
  try {
    return lstatSync(socketPath).isSocket();
  } catch {
    return false;
  }
}

function createDefaultDockerRunner(host: string | null): DockerCommandRunner {
  return (args, options = {}) => {
    const timeoutMs = options.timeoutMs ?? COMMAND_TIMEOUT_MS;
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.DOCKER_CONTEXT;
    if (host) {
      env.DOCKER_HOST = host;
    } else {
      delete env.DOCKER_HOST;
    }
    const result = spawnSync("docker", args, {
      encoding: "utf8",
      env,
      timeout: Math.max(1, Math.floor(timeoutMs)),
      maxBuffer: 16 * 1024 * 1024,
    });
    const errorCode = result.error && (result.error as NodeJS.ErrnoException).code;
    const timedOut = errorCode === "ETIMEDOUT";
    const status = result.status === null ? 1 : result.status;
    return {
      status,
      stdout: result.stdout || "",
      stderr:
        result.stderr ||
        (result.error
          ? timedOut
            ? `command timed out after ${Math.max(1, Math.floor(timeoutMs))}ms`
            : result.error.message
          : ""),
      timedOut,
    };
  };
}

function splitLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 32))}\n[diagnostics truncated]`;
}

export class DockerLifecycle {
  private readonly config: AppConfig;
  private readonly logger: Logger;
  private readonly runDocker: DockerCommandRunner;
  private readonly socketIsSocket: (socketPath: string) => boolean;
  private readonly socketPath: string;
  private readonly expectedHost: string;

  constructor(options: DockerLifecycleOptions) {
    this.config = options.config;
    this.logger = options.logger;
    this.socketPath = options.expectedSocketPath ?? DOCKER_SOCKET_PATH;
    this.expectedHost = `unix://${this.socketPath}`;
    this.runDocker = options.runDocker ?? createDefaultDockerRunner(this.expectedHost);
    this.socketIsSocket = options.socketIsSocket ?? defaultSocketIsSocket;
  }

  get enabled(): boolean {
    return this.config.dockerAccess === "isolated";
  }

  private redact(text: string): string {
    return redactSecrets(String(text ?? ""), this.config);
  }

  private run(args: string[], timeoutMs: number = COMMAND_TIMEOUT_MS): DockerCommandResult {
    try {
      return this.runDocker(args, { timeoutMs });
    } catch (error) {
      return { status: 1, stdout: "", stderr: errorMessage(error) };
    }
  }

  private describeFailure(action: string, result: DockerCommandResult): string {
    const detail = this.redact(`${result.stderr}${result.stdout}`.trim());
    const timedOut = result.timedOut ? " (timed out)" : "";
    return `${action} failed${timedOut} (exit ${result.status})${detail ? `: ${truncate(detail, 1000)}` : ""}`;
  }

  private requireSuccess(action: string, result: DockerCommandResult): DockerCommandResult {
    if (result.timedOut || result.status !== 0) {
      throw new DockerLifecycleError(this.describeFailure(action, result));
    }
    return result;
  }

  verifyIdentity(): DockerEngineIdentity {
    if (!this.enabled) {
      throw new DockerLifecycleError("Dedicated Docker lifecycle is disabled for this member");
    }
    const host = this.config.dockerHost;
    if (!host || host !== this.expectedHost) {
      throw new DockerLifecycleError(
        `Dedicated Docker engine must use the expected Unix socket ${this.expectedHost} (got ${host ?? "unset"})`,
      );
    }
    const route = this.config.memberRoute;
    if (!route) {
      throw new DockerLifecycleError(
        "Cannot verify dedicated Docker engine identity: MEMBER_ROUTE is not configured",
      );
    }
    if (!this.socketIsSocket(this.socketPath)) {
      throw new DockerLifecycleError(
        `Dedicated Docker engine socket ${this.socketPath} is missing or not a Unix socket`,
      );
    }
    const result = this.run(
      ["info", "--format", "{{.ServerVersion}}|{{json .Labels}}"],
      READINESS_TIMEOUT_MS,
    );
    if (result.timedOut || result.status !== 0) {
      throw new DockerLifecycleError(
        `Dedicated Docker engine is not ready on ${this.socketPath}: ${this.describeFailure(
          "docker info",
          result,
        )}`,
      );
    }
    try {
      return parseDockerInfoOutput(result.stdout, route);
    } catch (error) {
      const message = errorMessage(error);
      throw new DockerLifecycleError(message.replace(/^Dedicated Docker engine /, `Dedicated Docker engine on ${this.socketPath} `));
    }
  }
  private listContainers(): string[] {
    const listed = this.requireSuccess(
      "list dedicated-engine containers",
      this.run(["ps", "-aq", "--no-trunc"]),
    );
    return splitLines(listed.stdout);
  }

  private listVolumes(): string[] {
    const listed = this.requireSuccess(
      "list dedicated-engine volumes",
      this.run(["volume", "ls", "-q"]),
    );
    return splitLines(listed.stdout);
  }

  private listNetworks(): string[] {
    const listed = this.requireSuccess(
      "list dedicated-engine networks",
      this.run(["network", "ls", "--format", "{{.Name}}"]),
    );
    return splitLines(listed.stdout).filter((name) => !BUILTIN_NETWORKS.has(name));
  }

  private removeInChunks(action: string, verb: string[], names: string[]): void {
    for (let index = 0; index < names.length; index += COMMAND_CHUNK_SIZE) {
      const chunk = names.slice(index, index + COMMAND_CHUNK_SIZE);
      const result = this.run([...verb, ...chunk]);
      if (result.timedOut || result.status !== 0) {
        const detail = this.redact(`${result.stderr}${result.stdout}`.trim());
        if (/no such (container|volume|network)|not found/i.test(detail)) {
          // Retry individually so one already-absent name cannot hide leftovers.
          for (const name of chunk) {
            const single = this.run([...verb, name]);
            if (single.timedOut || single.status !== 0) {
              const singleDetail = this.redact(`${single.stderr}${single.stdout}`.trim());
              if (/no such (container|volume|network)|not found/i.test(singleDetail)) {
                continue;
              }
              throw new DockerLifecycleError(this.describeFailure(action, single));
            }
          }
          continue;
        }
        throw new DockerLifecycleError(this.describeFailure(action, result));
      }
    }
  }

  cleanupWorkloads(): DockerCleanupSummary {
    if (!this.enabled) return { containers: [], volumes: [], networks: [] };
    this.verifyIdentity();
    const containers = this.listContainers();
    this.removeInChunks("remove dedicated-engine containers", ["rm", "-f", "-v"], containers);
    const volumes = this.listVolumes();
    this.removeInChunks("remove dedicated-engine volumes", ["volume", "rm"], volumes);
    const networks = this.listNetworks();
    this.removeInChunks("remove dedicated-engine networks", ["network", "rm"], networks);
    return { containers, volumes, networks };
  }

  prepareForWork(): DockerCleanupSummary {
    if (!this.enabled) return { containers: [], volumes: [], networks: [] };
    const identity = this.verifyIdentity();
    const existingContainers = this.listContainers();
    if (existingContainers.length > 0) {
      const diagnostics = this.collectFailureDiagnostics();
      if (diagnostics) this.logger.warn(diagnostics);
    }
    const summary = this.cleanupWorkloads();
    const total = summary.containers.length + summary.volumes.length + summary.networks.length;
    if (total > 0) {
      this.logger.warn(
        `Cleaned ${summary.containers.length} abandoned container(s), ${summary.volumes.length} volume(s), and ${summary.networks.length} network(s) from dedicated Docker engine for route ${identity.route}`,
      );
    }
    return summary;
  }

  collectFailureDiagnostics(): string {
    if (!this.enabled) return "";
    try {
      this.verifyIdentity();
      const containers = this.listContainers();
      const lines: string[] = [
        `Dedicated Docker diagnostics (route ${this.config.memberRoute ?? "unknown"}): ${containers.length} container(s) present before cleanup.`,
      ];
      const bounded = containers.slice(0, DIAGNOSTIC_MAX_CONTAINERS);
      for (const container of bounded) {
        let summary = container.slice(0, 12);
        const inspected = this.run([
          "inspect",
          "--format",
          "{{.Name}}|{{.State.Status}}|{{.Config.Image}}",
          container,
        ]);
        if (inspected.status === 0 && inspected.stdout.trim()) {
          summary = inspected.stdout.trim().replace(/^\//, "");
        }
        lines.push(`container ${summary}`);
        const logs = this.run(["logs", "--tail", String(DIAGNOSTIC_LOG_LINES), container]);
        if (logs.status === 0 || logs.stdout || logs.stderr) {
          const output = this.redact(`${logs.stdout}${logs.stderr}`.trim());
          if (output) lines.push(truncate(output, 1200));
        }
      }
      if (containers.length > bounded.length) {
        lines.push(`... ${containers.length - bounded.length} additional container(s) omitted`);
      }
      const volumes = this.listVolumes();
      const networks = this.listNetworks();
      lines.push(
        `volumes: ${volumes.slice(0, DIAGNOSTIC_MAX_CONTAINERS).join(", ") || "(none)"}${
          volumes.length > DIAGNOSTIC_MAX_CONTAINERS ? ", ..." : ""
        }`,
      );
      lines.push(
        `networks: ${networks.slice(0, DIAGNOSTIC_MAX_CONTAINERS).join(", ") || "(none)"}${
          networks.length > DIAGNOSTIC_MAX_CONTAINERS ? ", ..." : ""
        }`,
      );
      return truncate(this.redact(lines.join("\n")), DIAGNOSTIC_MAX_CHARS);
    } catch (error) {
      return truncate(
        this.redact(`Dedicated Docker diagnostics unavailable: ${errorMessage(error)}`),
        DIAGNOSTIC_MAX_CHARS,
      );
    }
  }
}
