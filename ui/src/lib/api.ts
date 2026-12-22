import type {
  AgentResponse,
  MemberDocumentResponse,
  ProjectResponse,
  StatusSnapshot,
  TasksGuideResponse,
  UiConfig,
} from './types';

export class ApiError extends Error {
  status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function fetchJson<T>(url: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ApiError(`Request failed: ${message}`);
  }
  const text = await response.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  if (!response.ok) {
    const errorMessage =
      body && typeof body === 'object' && 'error' in body && typeof (body as { error?: unknown }).error === 'string'
        ? String((body as { error: string }).error)
        : `HTTP ${response.status}`;
    throw new ApiError(errorMessage, response.status);
  }
  return body as T;
}

export function fetchConfig(): Promise<UiConfig> {
  return fetchJson<UiConfig>('/api/ui/config');
}

export function fetchStatus(): Promise<StatusSnapshot> {
  return fetchJson<StatusSnapshot>('/api/ui/status');
}

export type MemberDocumentKind = 'agents' | 'project' | 'tasks-guide';

export function fetchMemberDocument(
  route: string,
  kind: MemberDocumentKind,
): Promise<MemberDocumentResponse> {
  return fetchJson<MemberDocumentResponse>(
    `/api/ui/members/${encodeURIComponent(route)}/${kind}`,
  );
}

export function fetchMemberAgents(route: string): Promise<AgentResponse> {
  return fetchMemberDocument(route, 'agents');
}

export function fetchMemberProject(route: string): Promise<ProjectResponse> {
  return fetchMemberDocument(route, 'project');
}

export function fetchMemberTasksGuide(route: string): Promise<TasksGuideResponse> {
  return fetchMemberDocument(route, 'tasks-guide');
}
