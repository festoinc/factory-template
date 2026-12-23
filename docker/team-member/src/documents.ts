import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { AppConfig } from "./config.js";

export const MAX_DOCUMENT_BYTES = 256 * 1024;
export const TASKS_GUIDE_POINTER_LINE =
  "Please read how to work with tasks here: /var/how_to_work_with_tasks.md";
export const PROJECT_POINTER_LINE = "Project details are available in /var/project.md";
export const AGENTS_POINTER_BLOCK = `${TASKS_GUIDE_POINTER_LINE}\n\n${PROJECT_POINTER_LINE}\n`;

export type DocumentKind = "agents-md" | "project-md" | "tasks-guide";

export interface DocumentSpec {
  kind: DocumentKind;
  filename: string;
  filePath: string;
  isAgents: boolean;
}

export function getDocumentSpec(config: AppConfig, kind: string): DocumentSpec | null {
  switch (kind) {
    case "agents-md":
      return {
        kind,
        filename: "AGENTS.md",
        filePath: path.join(config.agentDir, "AGENTS.md"),
        isAgents: true,
      };
    case "project-md":
      return {
        kind,
        filename: "PROJECT.md",
        filePath: path.join(config.dataDir, "docs", "project.md"),
        isAgents: false,
      };
    case "tasks-guide":
      return {
        kind,
        filename: "how_to_work_with_tasks.md",
        filePath: path.join(config.dataDir, "docs", "how_to_work_with_tasks.md"),
        isAgents: false,
      };
    default:
      return null;
  }
}

export function readDocumentContent(filePath: string): string | null {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return null;
    return readFileSync(filePath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

const START = "<!-- LESSONS:START -->";
const END = "<!-- LESSONS:END -->";

export function renderEffectiveAgentsMd(
  content: string,
  criticalRules: string[] = [],
  allowEmptyRole = false,
): { ok: true; content: string } | { ok: false; error: string } {
  const pointerLines = new Set([TASKS_GUIDE_POINTER_LINE, PROJECT_POINTER_LINE]);
  // A GET followed by PUT must preserve the server-owned block exactly once.
  const start = content.indexOf(START);
  const end = content.indexOf(END);
  if (start >= 0 || end >= 0) {
    if (start < 0 || end < start || start !== content.lastIndexOf(START) || end !== content.lastIndexOf(END)) {
      return { ok: false, error: "invalid managed lessons block" };
    }
    content = content.slice(0, start) + content.slice(end + END.length);
  }
  const role = content
    .split(/\r?\n/)
    .filter((line) => !pointerLines.has(line))
    .join("\n")
    .replace(/\n+$/, "");
  if (!allowEmptyRole && role.trim() === "") {
    return { ok: false, error: "content must not be empty or contain only pointer lines" };
  }
  const block = criticalRules.length ? [START, "## Critical lessons learned", "", ...criticalRules, END].join("\n") : "";
  return { ok: true, content: [role, block, AGENTS_POINTER_BLOCK].filter(Boolean).join("\n\n") };
}

export function writeDocumentAtomic(filePath: string, content: string): void {
  const directory = path.dirname(filePath);
  mkdirSync(directory, { recursive: true });
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tempPath, content, { encoding: "utf8", mode: 0o644 });
    chmodSync(tempPath, 0o644);
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Best effort cleanup; the original file remains untouched.
    }
    throw error;
  }
}

