import { DOCKER_HOST_URL } from "./docker-lifecycle.js";
import type { AppConfig } from "./config.js";

const STRIPPED_TASK_ENV_KEYS = new Set([
  "PROVIDER",
  "MODEL",
  "PROVIDER_API_KEY",
  "API_TOKEN",
  "MEMBER_API_TOKEN",
  "UI_USER",
  "UI_PASS",
  "LESSON_REVIEW_HASH",
  "LESSON_REVIEW_KEY",
  "TRAINING_MANAGER_HASH",
  "TRAINING_MANAGER_KEY",
  "TRAINING_UI_HASH",
  "TRAINING_UI_KEY",
  "GIT_SSH_KEY",
  "GIT_SSH_KEY_FILE",
  "GIT_REPO",
  "GIT_ASKPASS",
  "DOCKER_CONTEXT",
]);

const STRIPPED_TASK_ENV_PATTERN = /(?:^|_)(?:API_KEY|TOKEN|SECRET|PASSWORD|PASS|PRIVATE_KEY|SSH_KEY|SSH_KEY_FILE)$/i;

export function sanitizeTaskShellEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  config: AppConfig,
  composeProjectName: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (STRIPPED_TASK_ENV_KEYS.has(key) || STRIPPED_TASK_ENV_PATTERN.test(key)) {
      delete env[key];
    }
  }
  env.COMPOSE_PROJECT_NAME = composeProjectName;
  if (config.dockerAccess === "isolated") {
    env.DOCKER_ACCESS = "isolated";
    env.DOCKER_HOST = config.dockerHost || DOCKER_HOST_URL;
  } else {
    env.DOCKER_ACCESS = "disabled";
    delete env.DOCKER_HOST;
    delete env.DOCKER_CONTEXT;
  }
  return env;
}
