export type FlowValue = unknown;

export interface FlowStage {
  id?: string;
  name?: string;
  owner?: string;
  member?: string;
  goal?: string;
  instructions?: string;
  inputs?: FlowValue;
  outputs?: FlowValue;
  acceptance?: FlowValue;
  gate?: string;
  next?: FlowValue;
  on_failure?: FlowValue;
  [key: string]: unknown;
}

export interface FlowDefinition {
  name: string | null;
  description: string | null;
  stages: FlowStage[];
}

export interface MemberConfig {
  route: string;
  docker_name: string;
  base_path: string;
  model: string | null;
  playwright: boolean;
  git_access: boolean;
  git_repo: string | null;
  instruction_file: string | null;
}

export interface UiConfig {
  provider: string | null;
  projectMarkdown: string;
  flow: FlowDefinition;
  stages?: FlowStage[];
  members: MemberConfig[];
  snapshot?: {
    schemaVersion: number;
    hash: string | null;
  };
}

export type HealthState = 'healthy' | 'degraded' | 'unreachable' | string;

export type QueueCounts = {
  queued: number;
  running: number;
  done: number;
  failed: number;
  cancelled: number;
  interrupted: number;
};

export interface CurrentTask {
  id: string | null;
  status: string;
  message: string;
  message_preview: string;
  started_at: string | null;
  finished_at?: string | null;
  created_at?: string | null;
}

export interface MemberFlags {
  model_ready: boolean | null;
  git_access: boolean | null;
  playwright_enabled: boolean | null;
  playwright_ready: boolean | null;
}

export interface MemberStatus {
  route: string;
  docker_name?: string;
  model?: string | null;
  health: HealthState;
  reachable: boolean;
  error: string | null;
  errors?: {
    health?: string | null;
    status?: string | null;
    task?: string | null;
  };
  health_ok?: boolean;
  status_ok?: boolean;
  busy: boolean | null;
  current_task_id: string | null;
  current_task: CurrentTask | null;
  queue_counts: QueueCounts | null;
  queued: number | null;
  running: number | null;
  flags?: MemberFlags;
  model_ready: boolean | null;
  git_access: boolean | null;
  playwright_enabled: boolean | null;
  playwright_ready: boolean | null;
  session_id: string | null;
  uptime: number | null;
  lastChecked: string | null;
  lastSuccessAt: string | null;
  updatedAt: string | null;
}

export interface PollState {
  intervalMs: number;
  requestTimeoutMs?: number;
  inFlight: boolean;
  lastStartedAt: string | null;
  lastCompletedAt: string | null;
  lastError: string | null;
  consecutiveFailures?: number;
  initialRetryCount?: number;
  nextPollAt?: string | null;
  state?: string;
  gatewaySeen?: boolean;
}

export interface StatusSnapshot {
  lastUpdated: string | null;
  poll: PollState;
  members: MemberStatus[];
}

export interface MemberDocumentResponse {
  route: string;
  filename: string;
  content: string;
}

export type AgentResponse = MemberDocumentResponse;
export type ProjectResponse = MemberDocumentResponse;
export type TasksGuideResponse = MemberDocumentResponse;
