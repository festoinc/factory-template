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

export interface ResourceLimits {
  cpus?: string;
  memory?: string;
}

export type DockerAccessMode = 'disabled' | 'isolated';

export interface MemberConfig {
  route: string;
  docker_name: string;
  base_path: string;
  model: string | null;
  image: string;
  docker_access?: DockerAccessMode;
  resources?: ResourceLimits | null;
  docker_resources?: ResourceLimits | null;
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
    generation?: string;
    revision?: string;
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

export type EnvironmentState =
  | 'disabled'
  | 'starting'
  | 'ready'
  | 'unavailable'
  | 'stale'
  | string;

export interface MemberEnvironment {
  state: EnvironmentState;
  docker_access: DockerAccessMode;
  running_containers: number | null;
  containers_total: number | null;
  memory_usage_bytes: number | null;
  cpu_usage_cores: number | null;
  stale: boolean;
  updated_at: string | null;
  collected_at: string | null;
  error: string | null;
}

export interface MemberContainer {
  id: string;
  name: string;
  state: string;
  status: string;
}

export interface MemberContainersResponse {
  state: EnvironmentState;
  docker_access: DockerAccessMode;
  containers: MemberContainer[];
  truncated: boolean;
  collected_at: string | null;
  error: string | null;
}

export interface MemberLogsResponse {
  container_id: string;
  tail: number;
  content: string;
  truncated: boolean;
  collected_at: string | null;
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
    environment?: string | null;
  };
  health_ok?: boolean;
  status_ok?: boolean;
  busy: boolean | null;
  admission_state?: string | null;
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
  environment?: MemberEnvironment | null;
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
