import {
  MAX_DOCUMENT_BYTES,
  documentRevision,
  getDocumentSpec,
  isValidUtf8Text,
  normalizeRoleText,
  readDocumentContent,
  renderEffectiveAgentsMd,
  writeDocumentAtomic,
} from "./documents.js";
import type { AppConfig } from "./config.js";
import type { LessonStore } from "./lessons.js";

export interface DocumentWriteOptions {
  ifMatch?: string | null;
  checkWriteAllowed?: () => void;
  allowEmptyRole?: boolean;
}

export interface DocumentResult {
  status: number;
  headers?: Record<string, string>;
  body: Record<string, unknown>;
}

const locks = new Map<string, Promise<unknown>>();

export function withDocumentLock<T>(filePath: string, fn: () => T | Promise<T>): Promise<T> {
  const previous = locks.get(filePath) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(fn);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  const guard = settled.finally(() => {
    if (locks.get(filePath) === guard) locks.delete(filePath);
  });
  locks.set(filePath, guard);
  return run;
}

function normalizeIfMatch(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  let text = String(value).trim();
  if (text === "*") return "*";
  if (text.length === 0) return "";
  if (text.startsWith("W/")) text = text.slice(2).trim();
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) text = text.slice(1, -1);
  return text;
}

export function readEffectiveDocument(
  config: AppConfig,
  kind: string,
): DocumentResult {
  const spec = getDocumentSpec(config, kind);
  if (spec === null) return { status: 404, body: { error: "not found" } };
  const content = readDocumentContent(spec.filePath);
  if (content === null) return { status: 404, body: { error: "not found" } };
  const revision = documentRevision(content);
  return {
    status: 200,
    headers: { ETag: `"${revision}"` },
    body: { file: spec.kind, filename: spec.filename, content, revision },
  };
}

export async function writeEffectiveDocument(
  config: AppConfig,
  lessons: LessonStore,
  kind: string,
  record: Record<string, unknown>,
  options: DocumentWriteOptions = {},
): Promise<DocumentResult> {
  const spec = getDocumentSpec(config, kind);
  if (spec === null) return { status: 404, body: { error: "not found" } };
  if (typeof record.content !== "string") {
    return { status: 400, body: { error: "content is required and must be a string" } };
  }
  const submitted = record.content;
  if (!isValidUtf8Text(submitted) || submitted.includes("\u0000")) {
    return { status: 400, body: { error: "content must be valid UTF-8 text without NUL bytes" } };
  }
  if (Buffer.byteLength(submitted, "utf8") > MAX_DOCUMENT_BYTES) {
    return { status: 413, body: { error: "content exceeds 256 KiB limit" } };
  }
  if (!spec.isAgents && submitted.trim() === "") {
    return { status: 400, body: { error: "content must not be empty or whitespace-only" } };
  }

  return withDocumentLock<DocumentResult>(spec.filePath, (): DocumentResult => {
    if (options.checkWriteAllowed) {
      try {
        options.checkWriteAllowed();
      } catch (error) {
        const info = error as { status?: number; code?: string; retryAfter?: number; state?: string; message?: string };
        return {
          status: typeof info.status === "number" ? info.status : 409,
          headers: typeof info.retryAfter === "number" ? { "Retry-After": String(info.retryAfter) } : undefined,
          body: {
            error: info.message || "member is not accepting changes",
            ...(info.code ? { code: info.code } : {}),
            ...(info.state ? { state: info.state } : {}),
          },
        };
      }
    }
    let stored: string;
    if (spec.isAgents) {
      let rendered: ReturnType<typeof renderEffectiveAgentsMd>;
      try {
        rendered = renderEffectiveAgentsMd(
          submitted,
          lessons.criticalRules(),
          options.allowEmptyRole === true,
        );
      } catch {
        return { status: 500, body: { error: "unable to render member instructions" } };
      }
      if (!rendered.ok) return { status: 400, body: { error: rendered.error } };
      if (Buffer.byteLength(rendered.content, "utf8") > MAX_DOCUMENT_BYTES) {
        return { status: 413, body: { error: "effective instructions exceed 256 KiB limit" } };
      }
      stored = rendered.content;
    } else {
      stored = submitted;
    }
    const current = readDocumentContent(spec.filePath);
    const currentRevision = current === null ? null : documentRevision(current);
    const ifMatch = normalizeIfMatch(options.ifMatch);
    if (ifMatch !== null && ifMatch !== "*" && ifMatch !== currentRevision) {
      return {
        status: 412,
        headers: { ETag: currentRevision ? `"${currentRevision}"` : "*" },
        body: {
          error: "document revision changed",
          code: "revision_mismatch",
          revision: currentRevision,
        },
      };
    }
    if (current === stored) {
      const revision = currentRevision as string;
      return {
        status: 200,
        headers: { ETag: `"${revision}"` },
        body: { file: spec.kind, filename: spec.filename, content: stored },
      };
    }
    writeDocumentAtomic(spec.filePath, stored);
    const revision = documentRevision(stored);
    return {
      status: 200,
      headers: { ETag: `"${revision}"` },
      body: { file: spec.kind, filename: spec.filename, content: stored },
    };
  });
}

export function canonicalRoleDigest(content: string): { ok: true; digest: string; role: string } | { ok: false; error: string } {
  const normalized = normalizeRoleText(content);
  if (!normalized.ok) return normalized;
  return {
    ok: true,
    digest: `sha256:${documentRevision(normalized.role)}`,
    role: normalized.role,
  };
}
