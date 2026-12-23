import path from "node:path";
import { format } from "node:util";

export interface AppConfig {
  provider: string | null;
  model: string | null;
  providerApiKey: string | null;
  playwright: boolean;
  playwrightBrowsersPath: string;
  gitAccess: boolean;
  gitSshKey: string | null;
  gitSshKeyFile: string | null;
  gitRepo: string | null;
  lessonReviewHash: string | null;
  apiToken: string | null;
  instructionFile: string | null;
  port: number;
  workspace: string;
  dataDir: string;
  agentDir: string;
  sessionDir: string;
  dbPath: string;
}

export interface Logger {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

type Env = Record<string, string | undefined>;

function envValue(env: Env, name: string): string | null {
  const raw = env[name];
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed === "" ? null : raw;
}

function parseFlag(env: Env, name: string, defaultValue: boolean): boolean {
  const raw = envValue(env, name);
  if (raw === null) return defaultValue;
  const value = raw.trim();
  if (value === "1") return true;
  if (value === "0") return false;
  throw new Error(`${name} must be "0" or "1" (got ${JSON.stringify(value)})`);
}

function parsePort(env: Env): number {
  const raw = envValue(env, "PORT");
  if (raw === null) return 8080;
  const value = raw.trim();
  if (!/^\d+$/.test(value)) {
    throw new Error(`PORT must be an integer between 1 and 65535 (got ${JSON.stringify(value)})`);
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be an integer between 1 and 65535 (got ${JSON.stringify(value)})`);
  }
  return port;
}

export function loadConfig(env: Env = process.env): AppConfig {
  const dataDir = path.resolve(envValue(env, "DATA_DIR")?.trim() || "/data");
  const workspace = path.resolve(envValue(env, "WORKSPACE")?.trim() || "/workspace");
  const agentDir = path.join(dataDir, "pi-agent");
  const playwrightBrowsersPath =
    envValue(env, "PLAYWRIGHT_BROWSERS_PATH")?.trim() || path.join(dataDir, "playwright");

  const playwright = parseFlag(env, "PLAYWRIGHT", false);
  const gitAccess = parseFlag(env, "GIT_ACCESS", false);

  const provider = envValue(env, "PROVIDER")?.trim() || null;
  const model = envValue(env, "MODEL")?.trim() || null;
  const providerApiKey = envValue(env, "PROVIDER_API_KEY");
  const apiTokenRaw = envValue(env, "API_TOKEN");
  const apiToken = apiTokenRaw !== null && apiTokenRaw.trim() !== "" ? apiTokenRaw : null;

  return {
    provider,
    model,
    providerApiKey: providerApiKey !== null && providerApiKey.trim() !== "" ? providerApiKey : null,
    playwright,
    playwrightBrowsersPath,
    gitAccess,
    gitSshKey: envValue(env, "GIT_SSH_KEY"),
    gitSshKeyFile: envValue(env, "GIT_SSH_KEY_FILE")?.trim() || null,
    gitRepo: envValue(env, "GIT_REPO")?.trim() || null,
    apiToken,
    lessonReviewHash: envValue(env, "LESSON_REVIEW_HASH"),
    instructionFile: envValue(env, "INSTRUCTION_FILE")?.trim() || null,
    port: parsePort(env),
    workspace,
    dataDir,
    agentDir,
    sessionDir: path.join(agentDir, "sessions"),
    dbPath: path.join(dataDir, "state.db"),
  };
}

export function redactSecrets(input: string, config?: Partial<AppConfig>): string {
  if (!input) return input;
  let output = input;
  const secrets = [
    config?.apiToken,
    config?.providerApiKey,
    config?.gitSshKey,
    process.env.API_TOKEN,
    process.env.PROVIDER_API_KEY,
    process.env.GIT_SSH_KEY,
  ];
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) {
      output = output.split(secret).join("[REDACTED]");
    }
  }
  return output;
}

export function createLogger(config?: Partial<AppConfig>): Logger {
  const write = (level: string, message: string, args: unknown[]) => {
    const rendered = format(message, ...args);
    const safe = redactSecrets(rendered, config);
    const line = `[team-member] ${new Date().toISOString()} ${level} ${safe}`;
    if (level === "ERROR" || level === "WARN") {
      console.error(line);
    } else {
      console.log(line);
    }
  };
  return {
    info: (message, ...args) => write("INFO", message, args),
    warn: (message, ...args) => write("WARN", message, args),
    error: (message, ...args) => write("ERROR", message, args),
  };
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
