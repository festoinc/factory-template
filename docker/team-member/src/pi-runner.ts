import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createAgentSession, createBashTool } from "@earendil-works/pi-coding-agent";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { errorMessage, redactSecrets, type AppConfig, type Logger } from "./config.js";
import { documentRevision } from "./documents.js";
import { parseCandidates, SEVERITIES, type Candidate } from "./lessons.js";
import type { TaskStore } from "./db.js";
import { buildMemberSystemPrompt } from "./prompts.js";
import { composeProjectNameForTask } from "./docker-lifecycle.js";
import { sanitizeTaskShellEnvironment } from "./task-environment.js";

export interface TaskRunContext {
  taskId: string;
  message: string;
  composeProjectName?: string;
  signal: AbortSignal;
  onResult: (result: unknown) => void;
}

export interface TaskRunOutcome {
  finalText: string | null;
}

export interface Runner {
  initialize(): Promise<void>;
  isModelReady(): Promise<boolean>;
  getSessionId(): Promise<string>;
  resetSession(): Promise<string>;
  runTask(context: TaskRunContext): Promise<TaskRunOutcome>;
  dispose(): Promise<void> | void;
}

export const SESSION_META_KEY = "pi_session_id";

export function createTaskBashTool(config: AppConfig, composeProjectName: string) {
  return createBashTool(config.workspace, {
    spawnHook: (context) => ({
      ...context,
      env: sanitizeTaskShellEnvironment(context.env, config, composeProjectName),
    }),
  });
}

/**
 * Build the resource loader used for team-member sessions.
 *
 * Discovery of project context files is disabled, and only the explicitly
 * staged role instructions (`<agentDir>/AGENTS.md`) are injected. This keeps a
 * manager/project `AGENTS.md` in the workspace out of the member's context.
 */
interface LoadedInstructions {
  path: string;
  content: string | null;
  revision: string;
}

function loadMemberInstructions(config: AppConfig): LoadedInstructions {
  const instructionsPath = path.join(config.agentDir, "AGENTS.md");
  const content = existsSync(instructionsPath)
    ? readFileSync(instructionsPath, "utf8")
    : null;
  return {
    path: instructionsPath,
    content,
    revision: documentRevision(content ?? ""),
  };
}

export function createMemberResourceLoader(
  config: AppConfig,
  settingsManager: SettingsManager = SettingsManager.inMemory(),
  loaded: LoadedInstructions = loadMemberInstructions(config),
): DefaultResourceLoader {
  const instructionsPath = loaded.path;
  const instructions = loaded.content;

  return new DefaultResourceLoader({
    cwd: config.workspace,
    agentDir: config.agentDir,
    settingsManager,
    noContextFiles: true,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    systemPrompt: buildMemberSystemPrompt({
      workspace: config.workspace,
      lessonsDir: path.join(config.dataDir, "lessons"),
      dockerAccess: config.dockerAccess,
      dockerHost: config.dockerHost,
    }),
    agentsFilesOverride: () => ({
      agentsFiles: instructions === null ? [] : [{ path: instructionsPath, content: instructions }],
    }),
  });
}

function extractAssistantText(message: unknown): string | null {
  if (!message || typeof message !== "object") return null;
  const candidate = message as { role?: string; content?: unknown };
  if (candidate.role !== "assistant") return null;
  if (typeof candidate.content === "string") {
    const text = candidate.content.trim();
    return text === "" ? null : text;
  }
  if (!Array.isArray(candidate.content)) return null;
  const parts: string[] = [];
  for (const part of candidate.content) {
    if (part && typeof part === "object") {
      const block = part as { type?: string; text?: unknown };
      if (block.type === "text" && typeof block.text === "string") {
        parts.push(block.text);
      }
    }
  }
  const text = parts.join("").trim();
  return text === "" ? null : text;
}

interface CurrentRun {
  taskId: string;
  onResult: (result: unknown) => void;
}

export class PiRunner implements Runner {
  private readonly config: AppConfig;
  private readonly db: TaskStore;
  private readonly logger: Logger;

  private modelRuntime: ModelRuntime | null = null;
  private modelReady: boolean | null = null;
  private modelProbeError: string | null = null;

  private agentSession: AgentSession | null = null;
  private currentRun: CurrentRun | null = null;

  constructor(options: { config: AppConfig; db: TaskStore; logger: Logger }) {
    this.config = options.config;
    this.db = options.db;
    this.logger = options.logger;
  }

  async initialize(): Promise<void> {
    await this.probeModel();
  }

  private async probeModel(): Promise<boolean> {
    if (this.modelReady !== null) return this.modelReady;

    const { provider, model: modelId, providerApiKey } = this.config;
    if (!provider || !modelId || !providerApiKey) {
      this.modelReady = false;
      this.modelProbeError =
        "Model not configured: PROVIDER, MODEL, and PROVIDER_API_KEY are required to execute tasks";
      return false;
    }

    try {
      mkdirSync(this.config.agentDir, { recursive: true });
      const runtime = await ModelRuntime.create({
        authPath: path.join(this.config.agentDir, "auth.json"),
        modelsPath: path.join(this.config.agentDir, "models.json"),
        refreshOnCreate: false,
      });
      const model = runtime.getModel(provider, modelId);
      if (!model) {
        throw new Error(`Unknown model "${provider}/${modelId}" for provider "${provider}"`);
      }
      await runtime.setRuntimeApiKey(provider, providerApiKey);
      this.modelRuntime = runtime;
      this.modelReady = true;
      this.modelProbeError = null;
      return true;
    } catch (error) {
      this.modelRuntime = null;
      this.modelReady = false;
      this.modelProbeError = redactSecrets(
        `Model configuration is invalid: ${errorMessage(error)}`,
        this.config,
      );
      this.logger.warn(this.modelProbeError);
      return false;
    }
  }

  async isModelReady(): Promise<boolean> {
    return this.probeModel();
  }

  async getSessionId(): Promise<string> {
    const storedId = this.db.getMeta(SESSION_META_KEY);
    if (storedId) return storedId;
    mkdirSync(this.config.workspace, { recursive: true });
    mkdirSync(this.config.sessionDir, { recursive: true });
    const manager = SessionManager.create(this.config.workspace, this.config.sessionDir);
    const sessionId = manager.getSessionId();
    this.db.setMeta(SESSION_META_KEY, sessionId);
    return sessionId;
  }

  async resetSession(): Promise<string> {
    this.disposeAgentSession();
    mkdirSync(this.config.workspace, { recursive: true });
    mkdirSync(this.config.sessionDir, { recursive: true });
    const manager = SessionManager.create(this.config.workspace, this.config.sessionDir);
    const sessionId = manager.getSessionId();
    this.db.setMeta(SESSION_META_KEY, sessionId);
    return sessionId;
  }

  private disposeAgentSession(): void {
    const session = this.agentSession;
    this.agentSession = null;
    this.currentRun = null;
    if (session) {
      try {
        session.dispose();
      } catch (error) {
        this.logger.warn(`Error disposing Pi session: ${errorMessage(error)}`);
      }
    }
  }

  private createReportResultTool(): ToolDefinition {
    return {
      name: "report_result",
      label: "Report Result",
      description:
        "Record the final result of the currently assigned task. Call this when the task is complete.",
      promptSnippet:
        "report_result: record the task outcome, summary, and optional artifact paths when the task is complete",
      promptGuidelines: [
        "Call report_result when the assigned task is complete, with { outcome, summary, artifacts?, lesson_candidates? }.",
      ],
      parameters: {
        type: "object",
        properties: {
          outcome: {
            type: "string",
            description: 'Task outcome, for example "pass" or "fail".',
          },
          summary: {
            type: "string",
            description: "Concise summary of what was done and any important findings.",
          },
          lesson_candidates: {
            type: "array",
            description: "Optional reusable lessons for human review. Omit for routine tasks.",
            maxItems: 5,
            items: {
              type: "object",
              properties: {
                title: { type: "string", minLength: 1, maxLength: 120 },
                lesson: { type: "string", minLength: 1, maxLength: 600, description: "One plain-text line stating when and what to do next time." },
                severity: { type: "string", enum: SEVERITIES },
              },
              required: ["title", "lesson", "severity"],
              additionalProperties: false,
            },
          },
          artifacts: {
            type: "array",
            description: "Optional list of artifact paths or references.",
          },
        },
        required: ["outcome", "summary"],
        additionalProperties: false,
      },
      execute: async (_toolCallId: string, params: unknown) => {
        const run = this.currentRun;
        if (!run) {
          throw new Error("No active task is available for report_result");
        }
        const input = (params ?? {}) as Record<string, unknown>;
        if (typeof input.outcome !== "string" || typeof input.summary !== "string") {
          throw new Error("report_result requires string outcome and summary");
        }
        const result: { outcome: string; summary: string; artifacts?: unknown; lesson_candidates?: Candidate[] } = {
          outcome: input.outcome,
          summary: input.summary,
        };
        if (input.artifacts !== undefined) {
          result.artifacts = input.artifacts;
        }
        if (input.lesson_candidates !== undefined) {
          result.lesson_candidates = parseCandidates(input.lesson_candidates, this.config);
        }
        run.onResult(result);
        return {
          content: [{ type: "text", text: `Result recorded for task ${run.taskId}.` }],
          details: result,
        };
      },
    } as unknown as ToolDefinition;
  }

  private async createTaskAgentSession(composeProjectName: string, taskId: string): Promise<AgentSession> {
    const ready = await this.probeModel();
    if (!ready || !this.modelRuntime || !this.modelRuntime.getModel(this.config.provider!, this.config.model!)) {
      throw new Error(this.modelProbeError ?? "Model is not ready");
    }

    mkdirSync(this.config.workspace, { recursive: true });
    mkdirSync(this.config.sessionDir, { recursive: true });
    const sessionManager = SessionManager.create(this.config.workspace, this.config.sessionDir);
    this.db.setMeta(SESSION_META_KEY, sessionManager.getSessionId());

    const settingsManager = SettingsManager.inMemory();
    const loadedInstructions = loadMemberInstructions(this.config);
    this.db.recordTaskInstructionRevision(taskId, loadedInstructions.revision);
    const resourceLoader = createMemberResourceLoader(
      this.config,
      settingsManager,
      loadedInstructions,
    );
    await resourceLoader.reload();

    const model = this.modelRuntime.getModel(this.config.provider!, this.config.model!);
    if (!model) {
      throw new Error(`Unknown model "${this.config.provider}/${this.config.model}"`);
    }

    const taskBashTool = createTaskBashTool(this.config, composeProjectName);
    const { session } = await createAgentSession({
      cwd: this.config.workspace,
      agentDir: this.config.agentDir,
      modelRuntime: this.modelRuntime,
      model,
      sessionManager,
      settingsManager,
      resourceLoader,
      tools: ["read", "bash", "edit", "write", "report_result"],
      customTools: [
        taskBashTool as unknown as ToolDefinition,
        this.createReportResultTool(),
      ],
    });
    this.agentSession = session;
    return session;
  }

  async runTask(context: TaskRunContext): Promise<TaskRunOutcome> {
    if (context.signal.aborted) {
      throw new Error("Task cancelled");
    }

    this.disposeAgentSession();
    const composeProjectName =
      context.composeProjectName ??
      composeProjectNameForTask(this.config.memberRoute, context.taskId);
    const session = await this.createTaskAgentSession(composeProjectName, context.taskId);
    this.currentRun = { taskId: context.taskId, onResult: context.onResult };

    let lastAssistantText: string | null = null;
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "message_end") {
        const text = extractAssistantText(event.message);
        if (text !== null) lastAssistantText = text;
      }
    });

    const onAbort = () => {
      void session.abort().catch((error) => {
        this.logger.warn(`Error aborting Pi session: ${errorMessage(error)}`);
      });
    };
    context.signal.addEventListener("abort", onAbort, { once: true });

    try {
      await session.prompt(context.message);
      if (context.signal.aborted) {
        throw new Error("Task cancelled");
      }
      return { finalText: lastAssistantText };
    } catch (error) {
      const message = redactSecrets(errorMessage(error), this.config);
      const failure = new Error(message) as Error & { finalText?: string | null };
      failure.finalText = lastAssistantText;
      throw failure;
    } finally {
      context.signal.removeEventListener("abort", onAbort);
      unsubscribe();
      this.disposeAgentSession();
    }
  }

  async dispose(): Promise<void> {
    this.disposeAgentSession();
    if (this.modelRuntime) {
      try {
        await this.modelRuntime.settleCredentialWrites();
      } catch {
        // Best effort on shutdown.
      }
    }
  }
}
