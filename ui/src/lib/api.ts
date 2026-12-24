import type {
  AgentResponse,
  MemberContainersResponse,
  MemberDocumentResponse,
  MemberEnvironment,
  MemberLogsResponse,
  MemberTaskSummary,
  ProjectResponse,
  StatusSnapshot,
  TasksGuideResponse,
  TrainingHistoryPage,
  TrainingReviewDetail,
  TrainingSummary,
  TrainingToggleResponse,
  TrainingUndoResponse,
  UiConfig,
} from './types';

export class ApiError extends Error {
  status: number | null;
  code: string | null;
  details: Record<string, unknown> | null;

  constructor(
    message: string,
    status: number | null = null,
    code: string | null = null,
    details: Record<string, unknown> | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function requestJson<T>(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: options.method || 'GET',
      headers: { Accept: 'application/json', ...(options.headers || {}) },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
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
    const record = body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
    const errorMessage =
      record && typeof record.error === 'string' ? record.error : `HTTP ${response.status}`;
    const code = record && typeof record.code === 'string' ? record.code : null;
    throw new ApiError(errorMessage, response.status, code, record);
  }
  return body as T;
}

async function fetchJson<T>(url: string, decision?: object): Promise<T> {
  return requestJson<T>(
    url,
    decision
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Lesson-Review': '1' },
          body: decision,
        }
      : {},
  );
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


export function fetchMemberTraining(route: string): Promise<TrainingSummary> {
  return requestJson<TrainingSummary>(
    `/api/ui/members/${encodeURIComponent(route)}/training`,
  );
}

export function fetchMemberTrainingHistory(
  route: string,
  cursor: string | null = null,
  limit = 20,
): Promise<TrainingHistoryPage> {
  const params = new URLSearchParams();
  if (limit !== 20) params.set('limit', String(limit));
  if (cursor) params.set('cursor', cursor);
  const query = params.toString();
  return requestJson<TrainingHistoryPage>(
    `/api/ui/members/${encodeURIComponent(route)}/training/history${query ? `?${query}` : ''}`,
  );
}

export function fetchMemberTrainingReview(
  route: string,
  reviewId: string,
): Promise<TrainingReviewDetail> {
  return requestJson<TrainingReviewDetail>(
    `/api/ui/members/${encodeURIComponent(route)}/training/history/${encodeURIComponent(reviewId)}`,
  );
}

export function setMemberTraining(
  route: string,
  enabled: boolean,
  expectedRevision: number,
): Promise<TrainingToggleResponse> {
  return requestJson<TrainingToggleResponse>(
    `/api/ui/members/${encodeURIComponent(route)}/training`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Training-UI': '1' },
      body: { enabled, expected_revision: expectedRevision },
    },
  );
}

export function undoMemberTrainingReview(
  route: string,
  reviewId: string,
  expectedRevision?: string,
): Promise<TrainingUndoResponse> {
  return requestJson<TrainingUndoResponse>(
    `/api/ui/members/${encodeURIComponent(route)}/training/history/${encodeURIComponent(reviewId)}/undo`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Training-UI': '1' },
      body: expectedRevision ? { expected_revision: expectedRevision } : {},
    },
  );
}


export function fetchMemberTaskSummary(
  route: string,
  taskId: string,
): Promise<MemberTaskSummary> {
  return requestJson<MemberTaskSummary>(
    `/api/ui/members/${encodeURIComponent(route)}/tasks/${encodeURIComponent(taskId)}`,
  );
}
