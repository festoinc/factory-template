import type {
  AgentResponse,
  MemberContainersResponse,
  MemberDocumentResponse,
  MemberEnvironment,
  MemberLogsResponse,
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

async function fetchJson<T>(url: string, decision?: object): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: decision ? 'POST' : 'GET',
      headers: decision
        ? { 'Content-Type': 'application/json', 'X-Lesson-Review': '1' }
        : { Accept: 'application/json' },
      body: decision ? JSON.stringify(decision) : undefined,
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

export function fetchMemberEnvironment(route: string): Promise<MemberEnvironment> {
  return fetchJson<MemberEnvironment>(
    `/api/ui/members/${encodeURIComponent(route)}/environment`,
  );
}

export function fetchMemberContainers(route: string): Promise<MemberContainersResponse> {
  return fetchJson<MemberContainersResponse>(
    `/api/ui/members/${encodeURIComponent(route)}/containers`,
  );
}

export function fetchMemberContainerLogs(
  route: string,
  containerId: string,
  tail = 100,
): Promise<MemberLogsResponse> {
  return fetchJson<MemberLogsResponse>(
    `/api/ui/members/${encodeURIComponent(route)}/containers/${encodeURIComponent(containerId)}/logs?tail=${encodeURIComponent(String(tail))}`,
  );
}

export type Severity = 'normal' | 'important' | 'critical';
export type Decision = 'approved' | 'rejected';
export interface Lesson {
  id: string;
  task_id: string;
  title: string;
  lesson: string;
  severity: Severity;
  proposed_severity: Severity;
  status: 'pending' | Decision;
  created_at: string;
  reviewed_at: string | null;
  published_at: string | null;
}

export function fetchLessons(route: string) {
  return fetchJson<Lesson[]>(`/api/ui/members/${encodeURIComponent(route)}/lessons`);
}

export function reviewLesson(route: string, id: string, status: Decision, severity: Severity) {
  return fetchJson<Lesson>(`/api/ui/members/${encodeURIComponent(route)}/lessons/${id}/review`, { status, severity });
}
