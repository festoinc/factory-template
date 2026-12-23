import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import type { AppConfig } from "./config.js";

export const MAX_DOCUMENT_BYTES = 256 * 1024;
export const TASKS_GUIDE_POINTER_LINE =
  "Please read how to work with tasks here: /var/how_to_work_with_tasks.md";
export const PROJECT_POINTER_LINE = "Project details are available in /var/project.md";
export const AGENTS_POINTER_BLOCK = `${TASKS_GUIDE_POINTER_LINE}\n\n${PROJECT_POINTER_LINE}\n`;
export const LESSONS_START = "<!-- LESSONS:START -->";
export const LESSONS_END = "<!-- LESSONS:END -->";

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

export function isValidUtf8Text(value: string): boolean {
  if (typeof value !== "string") return false;
  return Buffer.from(value, "utf8").toString("utf8") === value;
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

export function documentRevision(content: string | null): string {
  return createHash("sha256").update(content ?? "", "utf8").digest("hex");
}

export interface CanonicalRoleResult {
  ok: true;
  role: string;
  changed: boolean;
}

function splitLines(content: string): string[] {
  return content.replace(/\r\n?/g, "\n").split("\n");
}

function stripManagedLessonBlock(content: string): { ok: true; content: string } | { ok: false; error: string } {
  const starts = content.split(LESSONS_START).length - 1;
  const ends = content.split(LESSONS_END).length - 1;
  if (starts === 0 && ends === 0) return { ok: true, content };
  if (starts !== 1 || ends !== 1) return { ok: false, error: "invalid managed lessons block" };
  const start = content.indexOf(LESSONS_START);
  const end = content.indexOf(LESSONS_END);
  if (start < 0 || end < start) return { ok: false, error: "invalid managed lessons block" };
  const combined = content.slice(0, start) + content.slice(end + LESSONS_END.length);
  return { ok: true, content: combined };
}

export function normalizeRoleText(
  content: string,
  _criticalRules: string[] = [],
  allowEmptyRole = false,
): { ok: true; role: string } | { ok: false; error: string } {
  if (typeof content !== "string" || !isValidUtf8Text(content)) {
    return { ok: false, error: "content must be valid UTF-8 text" };
  }
  if (content.includes("\u0000")) {
    return { ok: false, error: "content must not contain NUL bytes" };
  }
  const normalized = content.replace(/\r\n?/g, "\n");
  const stripped = stripManagedLessonBlock(normalized);
  if (!stripped.ok) return stripped;
  const pointerLines = new Set([TASKS_GUIDE_POINTER_LINE, PROJECT_POINTER_LINE]);
  let role = stripped.content
    .split("\n")
    .filter((line) => !pointerLines.has(line))
    .join("\n")
    .replace(/\n+$/, "");
  if (!allowEmptyRole && role.trim() === "") {
    return { ok: false, error: "content must not be empty or contain only pointer lines" };
  }
  return { ok: true, role };
}

export function renderEffectiveAgentsMd(
  content: string,
  criticalRules: string[] = [],
  allowEmptyRole = false,
): { ok: true; content: string; role: string; revision: string } | { ok: false; error: string } {
  const normalized = normalizeRoleText(content, criticalRules, allowEmptyRole);
  if (!normalized.ok) return normalized;
  const block = criticalRules.length
    ? [LESSONS_START, "## Critical lessons learned", "", ...criticalRules, LESSONS_END].join("\n")
    : "";
  const effective = [normalized.role, block, AGENTS_POINTER_BLOCK].filter(Boolean).join("\n\n");
  if (!isValidUtf8Text(effective)) {
    return { ok: false, error: "content must be valid UTF-8 text" };
  }
  if (Buffer.byteLength(effective, "utf8") > MAX_DOCUMENT_BYTES) {
    return { ok: false, error: "effective instructions exceed 256 KiB limit" };
  }
  return {
    ok: true,
    content: effective,
    role: normalized.role,
    revision: documentRevision(effective),
  };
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
