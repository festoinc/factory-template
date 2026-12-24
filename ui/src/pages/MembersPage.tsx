import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  Clock,
  Container,
  Cpu,
  FileCode2,
  HardDrive,
  Image,
  List,
  Loader2,
  MemoryStick,
  RefreshCw,
  Server,
  Terminal,
  XCircle,
} from 'lucide-react';

import { Markdown } from '../components/Markdown';
import TrainingSection from '../components/TrainingSection';
import { Alert, AlertDescription, AlertTitle } from '../components/ui/alert';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../components/ui/collapsible';
import { Separator } from '../components/ui/separator';
import { Skeleton } from '../components/ui/skeleton';
import {
  fetchMemberContainerLogs,
  fetchMemberContainers,
  fetchMemberDocument,
  type MemberDocumentKind,
} from '../lib/api';
import {
  dockerStateLabel,
  formatCpuLimit,
  formatDateTime,
  formatMemoryLimit,
  formatUptime,
  formatWorkloadCpu,
  formatWorkloadMemory,
  imageProfileLabel,
  shortContainerId,
} from '../lib/format';
import type {
  EnvironmentState,
  HealthState,
  MemberConfig,
  MemberContainer,
  MemberEnvironment,
  MemberLogsResponse,
  MemberStatus,
  QueueCounts,
  StatusSnapshot,
  UiConfig,
} from '../lib/types';

interface MembersPageProps {
  config: UiConfig | null;
  status: StatusSnapshot | null;
  configLoading: boolean;
  statusLoading: boolean;
  configError: string | null;
  statusError: string | null;
  refreshToken: number;
  onRefresh: () => void;
}

const QUEUE_KEYS: Array<keyof QueueCounts> = [
  'queued',
  'running',
  'done',
  'failed',
  'cancelled',
  'interrupted',
];

function healthBadge(health: HealthState) {
  if (health === 'healthy') {
    return (
      <Badge variant="success">
        <CheckCircle2 className="h-3 w-3" aria-hidden="true" /> Healthy
      </Badge>
    );
  }
  if (health === 'degraded') {
    return (
      <Badge variant="warning">
        <AlertTriangle className="h-3 w-3" aria-hidden="true" /> Degraded
      </Badge>
    );
  }
  if (health === 'unreachable') {
    return (
      <Badge variant="destructive">
        <XCircle className="h-3 w-3" aria-hidden="true" /> Unreachable
      </Badge>
    );
  }
  return <Badge variant="muted">{health}</Badge>;
}

function busyBadge(busy: boolean | null | undefined) {
  if (busy === true) {
    return (
      <Badge variant="info">
        <Loader2 className="h-3 w-3" aria-hidden="true" /> Busy
      </Badge>
    );
  }
  if (busy === false) {
    return <Badge variant="success">Idle</Badge>;
  }
  return <Badge variant="muted">Unknown</Badge>;
}

function lifecycleBadge(state: string | null | undefined) {
  if (!state || state === 'ready') return null;
  if (state === 'draining') {
    return <Badge variant="warning">Draining</Badge>;
  }
  if (state === 'held') {
    return <Badge variant="warning">Held for apply</Badge>;
  }
  if (state === 'retired') {
    return <Badge variant="muted">Retired</Badge>;
  }
  return <Badge variant="muted">{state}</Badge>;
}

function FlagBadge({ label, value }: { label: string; value: boolean | null | undefined }) {
  const variant = value === true ? 'success' : value === false ? 'muted' : 'outline';
  const text = value === true ? 'true' : value === false ? 'false' : 'unknown';
  return (
    <Badge variant={variant} className="font-mono font-medium">
      {label}: {text}
    </Badge>
  );
}

interface DocumentViewerProps {
  route: string;
  kind: MemberDocumentKind;
  title: string;
  filename: string;
  description: string;
  refreshToken: number;
}

function DocumentViewer({
  route,
  kind,
  title,
  filename,
  description,
  refreshToken,
}: DocumentViewerProps) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [content, setContent] = useState<string | null>(null);
  const [mode, setMode] = useState<'rendered' | 'raw'>('rendered');
  const loadedToken = useRef<number | null>(null);
  const requestId = useRef(0);

  const load = useCallback(
    async (token: number) => {
      const currentRequest = ++requestId.current;
      setLoading(true);
      setError(null);
      try {
        const response = await fetchMemberDocument(route, kind);
        if (currentRequest !== requestId.current) return;
        setContent(response.content ?? '');
        loadedToken.current = token;
      } catch (err) {
        if (currentRequest !== requestId.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (currentRequest === requestId.current) setLoading(false);
      }
    },
    [route, kind],
  );

  useEffect(() => {
    if (!open) return;
    if (content === null || loadedToken.current !== refreshToken) {
      void load(refreshToken);
    }
  }, [open, refreshToken, content, load]);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
  };

  return (
    <Collapsible open={open} onOpenChange={handleOpenChange}>
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="group flex w-full items-center justify-between gap-2 rounded-md border px-3 py-2 text-left text-sm font-medium transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={`Toggle ${filename} for ${route}`}
        >
          <span className="flex items-center gap-2">
            <FileCode2 className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            View {title} ({filename})
          </span>
          <ChevronDown
            className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
            aria-hidden="true"
          />
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="mt-2 rounded-md border bg-muted/10 p-3">
          <p className="mb-2 text-xs text-muted-foreground">{description}</p>
          {loading ? (
            <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground" role="status">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              Loading {filename}…
            </div>
          ) : null}
          {error ? (
            <Alert variant="destructive">
              <AlertTriangle className="h-4 w-4" />
              <AlertTitle>Unable to load {filename}</AlertTitle>
              <AlertDescription className="mt-2 space-y-2">
                <p>{error}</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void load(refreshToken)}
                >
                  Retry load
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          {!loading && !error && content !== null ? (
            <>
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant={mode === 'rendered' ? 'default' : 'outline'}
                  onClick={() => setMode('rendered')}
                  aria-pressed={mode === 'rendered'}
                >
                  Rendered
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={mode === 'raw' ? 'default' : 'outline'}
                  onClick={() => setMode('raw')}
                  aria-pressed={mode === 'raw'}
                >
                  Raw
                </Button>
              </div>
              {content.trim().length === 0 ? (
                <p className="text-sm text-muted-foreground">{filename} is empty.</p>
              ) : mode === 'rendered' ? (
                <div className="rounded-md border bg-background p-4">
                  <Markdown content={content} />
                </div>
              ) : (
                <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-background p-4 font-mono text-xs">
                  {content}
                </pre>
              )}
            </>
          ) : null}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function environmentBadgeVariant(state: EnvironmentState) {
  if (state === 'ready') return 'success' as const;
  if (state === 'starting') return 'info' as const;
  if (state === 'stale') return 'warning' as const;
  if (state === 'unavailable') return 'destructive' as const;
  return 'muted' as const;
}

function fallbackEnvironment(member: MemberConfig): MemberEnvironment {
  const isolated = member.docker_access === 'isolated';
  return {
    state: isolated ? 'unavailable' : 'disabled',
    docker_access: isolated ? 'isolated' : 'disabled',
    running_containers: null,
    containers_total: null,
    memory_usage_bytes: null,
    cpu_usage_cores: null,
    stale: false,
    updated_at: null,
    collected_at: null,
    error: isolated ? 'Docker environment status is not available yet.' : null,
  };
}

function DockerEnvironmentSection({
  member,
  environment,
  refreshToken,
}: {
  member: MemberConfig;
  environment: MemberEnvironment;
  refreshToken: number;
}) {
  const isolated = member.docker_access === 'isolated';
  const state: EnvironmentState = isolated ? environment.state : 'disabled';
  const [panel, setPanel] = useState<'containers' | 'logs' | null>(null);
  const [containers, setContainers] = useState<MemberContainer[] | null>(null);
  const [containersTruncated, setContainersTruncated] = useState(false);
  const [containersLoading, setContainersLoading] = useState(false);
  const [containersError, setContainersError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [tail, setTail] = useState(100);
  const [logs, setLogs] = useState<MemberLogsResponse | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const containersRequest = useRef(0);
  const logsRequest = useRef(0);
  const initialRefreshToken = useRef(refreshToken);

  const loadContainers = useCallback(async (): Promise<MemberContainer[] | null> => {
    const requestId = ++containersRequest.current;
    setContainersLoading(true);
    setContainersError(null);
    try {
      const response = await fetchMemberContainers(member.route);
      if (requestId !== containersRequest.current) return null;
      setContainers(response.containers);
      setContainersTruncated(response.truncated);
      if (response.error) setContainersError(response.error);
      setSelectedId((current) => {
        if (current && response.containers.some((entry) => entry.id === current)) return current;
        return response.containers[0]?.id ?? '';
      });
      return response.containers;
    } catch (error) {
      if (requestId !== containersRequest.current) return null;
      setContainers(null);
      setContainersError(error instanceof Error ? error.message : String(error));
      return null;
    } finally {
      if (requestId === containersRequest.current) setContainersLoading(false);
    }
  }, [member.route]);

  const loadLogs = useCallback(
    async (containerId: string, tailValue: number) => {
      if (!containerId) return;
      const requestId = ++logsRequest.current;
      setLogsLoading(true);
      setLogsError(null);
      try {
        const response = await fetchMemberContainerLogs(member.route, containerId, tailValue);
        if (requestId !== logsRequest.current) return;
        setLogs(response);
      } catch (error) {
        if (requestId !== logsRequest.current) return;
        setLogs(null);
        setLogsError(error instanceof Error ? error.message : String(error));
      } finally {
        if (requestId === logsRequest.current) setLogsLoading(false);
      }
    },
    [member.route],
  );

  useEffect(() => {
    if (initialRefreshToken.current === refreshToken) return;
    initialRefreshToken.current = refreshToken;
    if (panel === 'containers') void loadContainers();
    else if (panel === 'logs' && selectedId) void loadLogs(selectedId, tail);
  }, [refreshToken, panel, selectedId, tail, loadContainers, loadLogs]);

  const showContainers = () => {
    setPanel('containers');
    void loadContainers();
  };

  const showLogsFor = async (containerId?: string) => {
    setPanel('logs');
    let list = containers;
    if (!list || containerId) {
      const loaded = await loadContainers();
      if (loaded) list = loaded;
    }
    const requested = containerId || selectedId;
    const chosen =
      requested && list?.some((entry) => entry.id === requested)
        ? requested
        : list?.[0]?.id ?? '';
    if (chosen) {
      setSelectedId(chosen);
      await loadLogs(chosen, tail);
    }
  };

  const refreshEnvironment = () => {
    if (panel === 'containers') void loadContainers();
    else if (panel === 'logs') void showLogsFor(selectedId || undefined);
  };

  const runningText =
    !isolated
      ? '—'
      : environment.running_containers === null
        ? 'Unknown'
        : String(environment.running_containers);

  return (
    <div className="rounded-md border p-3" data-testid="member-environment">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h4 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <Container className="h-4 w-4" aria-hidden="true" />
            Member environment
          </h4>
          <p className="mt-1 text-xs text-muted-foreground">
            Image profile, Docker access and limits are static deployment config. Engine status,
            container counts and aggregate workload usage refresh live.
          </p>
        </div>
        <Badge variant={environmentBadgeVariant(state)} data-testid="docker-state">
          {isolated ? `Isolated · ${dockerStateLabel(state)}` : 'Docker disabled'}
        </Badge>
      </div>

      <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2">
          <dt className="flex items-center gap-1.5 text-muted-foreground">
            <Image className="h-3.5 w-3.5" aria-hidden="true" />
            Image profile
          </dt>
          <dd className="font-medium">{imageProfileLabel(member.image)}</dd>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2">
          <dt className="flex items-center gap-1.5 text-muted-foreground">
            <Container className="h-3.5 w-3.5" aria-hidden="true" />
            Docker
          </dt>
          <dd className="font-medium">
            {isolated ? `Isolated · ${dockerStateLabel(state)}` : 'Disabled'}
          </dd>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2">
          <dt className="text-muted-foreground">Running containers</dt>
          <dd className="font-medium tabular-nums">{runningText}</dd>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2">
          <dt className="text-muted-foreground">Container total</dt>
          <dd className="font-medium tabular-nums">
            {isolated
              ? environment.containers_total === null
                ? 'Unknown'
                : String(environment.containers_total)
              : '—'}
          </dd>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2 sm:border-b-0 sm:pb-0">
          <dt className="flex items-center gap-1.5 text-muted-foreground">
            <MemoryStick className="h-3.5 w-3.5" aria-hidden="true" />
            Workload memory (aggregate)
          </dt>
          <dd className="font-medium tabular-nums">
            {isolated
              ? formatWorkloadMemory(environment.memory_usage_bytes, member.docker_resources?.memory)
              : '—'}
            {isolated && member.docker_resources?.memory && environment.memory_usage_bytes === null
              ? ` (limit ${formatMemoryLimit(member.docker_resources.memory) ?? member.docker_resources.memory})`
              : null}
          </dd>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <dt className="flex items-center gap-1.5 text-muted-foreground">
            <Cpu className="h-3.5 w-3.5" aria-hidden="true" />
            Workload CPU (aggregate)
          </dt>
          <dd className="font-medium tabular-nums">
            {isolated
              ? formatWorkloadCpu(environment.cpu_usage_cores, member.docker_resources?.cpus)
              : '—'}
            {isolated && member.docker_resources?.cpus && environment.cpu_usage_cores === null
              ? ` (limit ${formatCpuLimit(member.docker_resources.cpus)})`
              : null}
          </dd>
        </div>
      </dl>

      <p className="mt-2 text-xs text-muted-foreground">
        Workload memory and CPU are the aggregate across running containers in this member&apos;s
        dedicated Docker engine{environment.collected_at
          ? `, collected ${formatDateTime(environment.collected_at)}`
          : ''}
        . Limits are shown only when configured.
      </p>

      {isolated && environment.error ? (
        <Alert variant={state === 'stale' || state === 'starting' ? 'warning' : 'destructive'} className="mt-3">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Docker environment notice</AlertTitle>
          <AlertDescription className="break-words">{environment.error}</AlertDescription>
        </Alert>
      ) : null}
      {isolated && state === 'stale' && environment.collected_at ? (
        <p className="mt-2 text-xs text-amber-800">
          Showing previously collected environment data from {formatDateTime(environment.collected_at)}.
        </p>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant={panel === 'containers' ? 'default' : 'outline'}
          onClick={showContainers}
          disabled={!isolated}
          aria-label={`View containers for ${member.route}`}
        >
          <List className="h-3.5 w-3.5" aria-hidden="true" />
          View containers
        </Button>
        <Button
          type="button"
          size="sm"
          variant={panel === 'logs' ? 'default' : 'outline'}
          onClick={() => void showLogsFor()}
          disabled={!isolated}
          aria-label={`View logs for ${member.route}`}
        >
          <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
          View logs
        </Button>
        {panel ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={refreshEnvironment}
            aria-label={`Refresh Docker details for ${member.route}`}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            Refresh details
          </Button>
        ) : null}
        {!isolated ? (
          <span className="text-xs text-muted-foreground">
            Enable docker_access: isolated and rerun the installer to use engine views.
          </span>
        ) : null}
      </div>

      {panel === 'containers' ? (
        <div className="mt-3 rounded-md border bg-muted/10 p-3" data-testid="containers-panel">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h5 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Dedicated engine containers
            </h5>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void loadContainers()}
              disabled={containersLoading}
            >
              {containersLoading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              Refresh list
            </Button>
          </div>
          {containersLoading && containers === null ? (
            <div className="flex items-center gap-2 py-3 text-sm text-muted-foreground" role="status">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              Loading containers…
            </div>
          ) : containersError ? (
            <Alert variant="destructive">
              <AlertTriangle className="h-4 w-4" />
              <AlertTitle>Unable to load containers</AlertTitle>
              <AlertDescription className="mt-2 space-y-2">
                <p className="break-words">{containersError}</p>
                <Button type="button" size="sm" variant="outline" onClick={() => void loadContainers()}>
                  Retry container list
                </Button>
              </AlertDescription>
            </Alert>
          ) : containers !== null && containers.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No containers in this member&apos;s dedicated engine.
            </p>
          ) : containers !== null ? (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <caption className="sr-only">
                  Containers in the dedicated Docker engine for {member.route}
                </caption>
                <thead>
                  <tr className="border-b text-muted-foreground">
                    <th scope="col" className="py-1.5 pr-3 font-medium">Container</th>
                    <th scope="col" className="py-1.5 pr-3 font-medium">State</th>
                    <th scope="col" className="py-1.5 pr-3 font-medium">Status</th>
                    <th scope="col" className="py-1.5 font-medium">Logs</th>
                  </tr>
                </thead>
                <tbody>
                  {containers.map((entry) => (
                    <tr key={entry.id} className="border-b last:border-b-0">
                      <td className="py-1.5 pr-3 align-top">
                        <div className="break-all font-medium">{entry.name}</div>
                        <code className="break-all text-[11px] text-muted-foreground">
                          {shortContainerId(entry.id)}
                        </code>
                      </td>
                      <td className="py-1.5 pr-3 align-top">{entry.state}</td>
                      <td className="py-1.5 pr-3 align-top break-words">{entry.status || '—'}</td>
                      <td className="py-1.5 align-top">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => void showLogsFor(entry.id)}
                          aria-label={`View logs for container ${entry.name}`}
                        >
                          Logs
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {containersTruncated ? (
                <p className="mt-2 text-xs text-muted-foreground">
                  Showing the first 100 containers.
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {panel === 'logs' ? (
        <div className="mt-3 rounded-md border bg-muted/10 p-3" data-testid="logs-panel">
          <Alert variant="warning" className="mb-3">
            <AlertTriangle className="h-4 w-4" />
            <AlertTitle>Project logs may contain sensitive application data</AlertTitle>
            <AlertDescription>
              Log output is bounded, known factory secrets are redacted, and text is displayed as
              plain text. Treat project logs as untrusted and do not share them publicly.
            </AlertDescription>
          </Alert>
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex min-w-[12rem] flex-1 flex-col gap-1 text-xs font-medium">
              Container
              <select
                className="h-9 max-w-full rounded-md border bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                value={selectedId}
                onChange={(event) => {
                  const nextId = event.target.value;
                  setSelectedId(nextId);
                  void loadLogs(nextId, tail);
                }}
                disabled={!containers || containers.length === 0 || containersLoading}
                aria-label={`Container to view logs for ${member.route}`}
              >
                {!containers || containers.length === 0 ? (
                  <option value="">No containers available</option>
                ) : null}
                {(containers || []).map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.name} ({shortContainerId(entry.id)})
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-xs font-medium">
              Tail lines
              <select
                className="h-9 rounded-md border bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                value={tail}
                onChange={(event) => setTail(Number(event.target.value))}
                disabled={logsLoading}
                aria-label="Log tail line limit"
              >
                {[50, 100, 200, 500].map((value) => (
                  <option key={value} value={value}>{value}</option>
                ))}
              </select>
            </label>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void loadLogs(selectedId, tail)}
              disabled={!selectedId || logsLoading}
            >
              {logsLoading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              Load logs
            </Button>
          </div>

          {containersLoading && !containers ? (
            <div className="mt-3 flex items-center gap-2 text-sm text-muted-foreground" role="status">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              Loading containers…
            </div>
          ) : containersError ? (
            <Alert variant="destructive" className="mt-3">
              <AlertTriangle className="h-4 w-4" />
              <AlertTitle>Unable to load containers for logs</AlertTitle>
              <AlertDescription className="mt-2 space-y-2">
                <p className="break-words">{containersError}</p>
                <Button type="button" size="sm" variant="outline" onClick={() => void showLogsFor()}>
                  Retry
                </Button>
              </AlertDescription>
            </Alert>
          ) : containers !== null && containers.length === 0 ? (
            <p className="mt-3 text-sm text-muted-foreground">
              No containers are available in this member&apos;s dedicated engine.
            </p>
          ) : null}

          {logsLoading ? (
            <div className="mt-3 flex items-center gap-2 text-sm text-muted-foreground" role="status">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              Loading redacted log tail…
            </div>
          ) : null}
          {logsError ? (
            <Alert variant="destructive" className="mt-3">
              <AlertTriangle className="h-4 w-4" />
              <AlertTitle>Unable to load container logs</AlertTitle>
              <AlertDescription className="mt-2 space-y-2">
                <p className="break-words">{logsError}</p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void loadLogs(selectedId, tail)}
                >
                  Retry logs
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          {!logsLoading && !logsError && logs ? (
            <div className="mt-3">
              <p className="mb-1 text-xs text-muted-foreground">
                Container {shortContainerId(logs.container_id)} · last {logs.tail} lines
                {logs.truncated ? ' (output truncated to 64 KiB)' : ''}
                {logs.collected_at ? ` · collected ${formatDateTime(logs.collected_at)}` : ''}
              </p>
              {logs.content.length === 0 ? (
                <p className="text-sm text-muted-foreground">No log output.</p>
              ) : (
                <pre
                  className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-background p-3 font-mono text-xs"
                  data-testid="container-logs"
                  aria-label={`Log tail for container ${shortContainerId(logs.container_id)}`}
                >{logs.content}</pre>
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function fallbackStatus(member: MemberConfig): MemberStatus {
  return {
    route: member.route,
    docker_name: member.docker_name,
    model: member.model,
    health: 'unreachable',
    reachable: false,
    error: 'Status data is not available yet',
    busy: null,
    current_task_id: null,
    current_task: null,
    queue_counts: null,
    queued: null,
    running: null,
    model_ready: null,
    git_access: null,
    playwright_enabled: null,
    playwright_ready: null,
    session_id: null,
    uptime: null,
    lastChecked: null,
    lastSuccessAt: null,
    updatedAt: null,
    environment: fallbackEnvironment(member),
  };
}

function MemberCard({
  member,
  status,
  refreshToken,
}: {
  member: MemberConfig;
  status: MemberStatus;
  refreshToken: number;
}) {
  const queueCounts = status.queue_counts;
  const flags = {
    model_ready: status.flags?.model_ready ?? status.model_ready,
    git_access: status.flags?.git_access ?? status.git_access,
    playwright_enabled: status.flags?.playwright_enabled ?? status.playwright_enabled,
    playwright_ready: status.flags?.playwright_ready ?? status.playwright_ready,
  };

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <CardTitle className="flex flex-wrap items-center gap-2">
              <Bot className="h-5 w-5 text-primary" aria-hidden="true" />
              <span className="break-all">{member.route}</span>
              {healthBadge(status.health)}
              {lifecycleBadge(status.admission_state)}
              {busyBadge(status.busy)}
            </CardTitle>
            <p className="break-all font-mono text-xs text-muted-foreground">
              {status.docker_name || member.docker_name} · {status.model || member.model || 'model not set'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className="font-mono">
              {member.base_path}
            </Badge>
            <Badge variant="secondary">image: {imageProfileLabel(member.image)}</Badge>
            <Badge variant="secondary">{member.playwright ? 'playwright enabled' : 'playwright disabled'}</Badge>
            <Badge variant="secondary">{member.git_access ? 'git enabled' : 'git disabled'}</Badge>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {status.error ? (
          <Alert variant={status.health === 'unreachable' ? 'destructive' : 'warning'}>
            <AlertTriangle className="h-4 w-4" />
            <AlertTitle>
              {status.health === 'unreachable' ? 'Member unreachable' : 'Polling notice'}
            </AlertTitle>
            <AlertDescription className="break-words">{status.error}</AlertDescription>
          </Alert>
        ) : null}

        <div className="grid gap-4 md:grid-cols-2">
          <div className="rounded-md border p-3">
            <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Health &amp; timing
            </h4>
            <dl className="space-y-1.5 text-sm">
              <div className="flex flex-wrap justify-between gap-2">
                <dt className="text-muted-foreground">Health state</dt>
                <dd>{healthBadge(status.health)}</dd>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <dt className="text-muted-foreground">Last checked</dt>
                <dd>{formatDateTime(status.lastChecked)}</dd>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <dt className="text-muted-foreground">Last updated</dt>
                <dd>{formatDateTime(status.updatedAt || status.lastChecked)}</dd>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <dt className="text-muted-foreground">Last success</dt>
                <dd>{formatDateTime(status.lastSuccessAt)}</dd>
              </div>
              {status.session_id ? (
                <div className="flex flex-wrap justify-between gap-2">
                  <dt className="text-muted-foreground">Session id</dt>
                  <dd className="break-all font-mono text-xs">{status.session_id}</dd>
                </div>
              ) : null}
              {typeof status.uptime === 'number' ? (
                <div className="flex flex-wrap justify-between gap-2">
                  <dt className="text-muted-foreground">Uptime</dt>
                  <dd>{formatUptime(status.uptime)}</dd>
                </div>
              ) : null}
            </dl>
          </div>

          <div className="rounded-md border p-3">
            <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Current work
            </h4>
            <div className="space-y-2 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                {busyBadge(status.busy)}
                {status.current_task_id ? (
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
                    {status.current_task_id}
                  </code>
                ) : (
                  <span className="text-muted-foreground">No current task</span>
                )}
              </div>
              {status.current_task ? (
                <div className="space-y-1 rounded-md border bg-muted/20 p-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="outline">{status.current_task.status}</Badge>
                    <span className="flex items-center gap-1 text-xs text-muted-foreground">
                      <Clock className="h-3 w-3" aria-hidden="true" />
                      started {formatDateTime(status.current_task.started_at)}
                    </span>
                  </div>
                  <p className="break-words text-sm">
                    {status.current_task.message_preview || status.current_task.message || '—'}
                  </p>
                </div>
              ) : status.busy ? (
                <p className="text-xs text-muted-foreground">
                  Task details are not available yet.
                </p>
              ) : null}
              {status.errors?.task ? (
                <p className="break-words text-xs text-amber-700">
                  Task lookup error: {status.errors.task}
                </p>
              ) : null}
            </div>
          </div>
        </div>

        <div>
          <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Queue counts
          </h4>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
            {QUEUE_KEYS.map((key) => (
              <div key={key} className="rounded-md border bg-muted/20 px-3 py-2">
                <div className="text-xs capitalize text-muted-foreground">{key}</div>
                <div className="text-lg font-semibold tabular-nums">
                  {queueCounts ? queueCounts[key] : '—'}
                </div>
              </div>
            ))}
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            Top-level queued: {status.queued ?? '—'} · running: {status.running ?? '—'}
          </p>
        </div>

        <div>
          <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Flags
          </h4>
          <div className="flex flex-wrap gap-2">
            <FlagBadge label="model_ready" value={flags.model_ready} />
            <FlagBadge label="playwright_enabled" value={flags.playwright_enabled} />
            <FlagBadge label="playwright_ready" value={flags.playwright_ready} />
            <FlagBadge label="git_access" value={flags.git_access} />
          </div>
        </div>

        <DockerEnvironmentSection
          member={member}
          environment={status.environment || fallbackEnvironment(member)}
          refreshToken={refreshToken}
        />

        <TrainingSection route={member.route} refreshToken={refreshToken} />

        <Separator />
        <div className="space-y-2">
          <div>
            <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Member documents (live)
            </h4>
            <p className="text-xs text-muted-foreground">
              Read-only view of this container&apos;s persistent /data copies. API edits apply to
              this member only; press Refresh to reload open viewers, or open a viewer to load its
              latest content.
            </p>
          </div>
          <DocumentViewer
            route={member.route}
            kind="agents"
            title="agent markdown"
            filename="AGENTS.md"
            description="Effective AGENTS.md for this member container (role instructions, approved critical lessons and required pointers). Loaded live from this container's /data volume."
            refreshToken={refreshToken}
          />
          <DocumentViewer
            route={member.route}
            kind="project"
            title="project description"
            filename="PROJECT.md"
            description="Per-member PROJECT.md copy stored at /data/docs/project.md in this container. Loaded live; edits apply to this member only."
            refreshToken={refreshToken}
          />
          <DocumentViewer
            route={member.route}
            kind="tasks-guide"
            title="tasks guide"
            filename="how_to_work_with_tasks.md"
            description="Per-member how_to_work_with_tasks.md copy stored at /data/docs/how_to_work_with_tasks.md in this container. Loaded live; edits apply to this member only."
            refreshToken={refreshToken}
          />
        </div>
      </CardContent>
    </Card>
  );
}

export default function MembersPage({
  config,
  status,
  configLoading,
  statusLoading,
  configError,
  statusError,
  refreshToken,
  onRefresh,
}: MembersPageProps) {
  if (configLoading && !config) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-80 w-full" />
        <Skeleton className="h-80 w-full" />
      </div>
    );
  }

  if (configError && !config) {
    return (
      <Alert variant="destructive">
        <AlertTriangle className="h-4 w-4" />
        <AlertTitle>Unable to load member configuration</AlertTitle>
        <AlertDescription className="mt-2 space-y-3">
          <p>{configError}</p>
          <Button type="button" variant="outline" size="sm" onClick={onRefresh}>
            Retry
          </Button>
        </AlertDescription>
      </Alert>
    );
  }

  if (!config) {
    return (
      <Alert variant="warning">
        <AlertTriangle className="h-4 w-4" />
        <AlertTitle>No configuration snapshot available</AlertTitle>
        <AlertDescription>Run ./install.sh to generate the UI snapshot.</AlertDescription>
      </Alert>
    );
  }

  const statusByRoute = new Map((status?.members || []).map((entry) => [entry.route, entry]));
  const configuredMembers = config.members || [];
  const counts = { healthy: 0, degraded: 0, unreachable: 0 };
  for (const member of configuredMembers) {
    const entry = statusByRoute.get(member.route);
    if (!entry) {
      counts.unreachable += 1;
    } else if (entry.health === 'healthy') {
      counts.healthy += 1;
    } else if (entry.health === 'degraded') {
      counts.degraded += 1;
    } else {
      counts.unreachable += 1;
    }
  }

  return (
    <div className="space-y-6">
      {configError ? (
        <Alert variant="warning">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Configuration refresh failed</AlertTitle>
          <AlertDescription>{configError}</AlertDescription>
        </Alert>
      ) : null}
      {statusError ? (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Unable to fetch status snapshot</AlertTitle>
          <AlertDescription className="mt-2 space-y-2">
            <p>{statusError}</p>
            <Button type="button" variant="outline" size="sm" onClick={onRefresh}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Retry
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      {status?.poll?.lastError ? (
        <Alert variant="warning">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Background polling error</AlertTitle>
          <AlertDescription>{status.poll.lastError}</AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2">
            <Server className="h-5 w-5 text-primary" aria-hidden="true" />
            Team members
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center justify-between gap-3 text-sm">
          <div className="flex flex-wrap gap-2">
            <Badge variant="secondary">configured: {configuredMembers.length}</Badge>
            <Badge variant="success">healthy: {counts.healthy}</Badge>
            <Badge variant="warning">degraded: {counts.degraded}</Badge>
            <Badge variant="destructive">unreachable: {counts.unreachable}</Badge>
          </div>
          <div className="text-muted-foreground">
            Last updated: <span className="font-medium text-foreground">{formatDateTime(status?.lastUpdated)}</span>
            {status?.poll?.inFlight ? (
              <span className="ml-2 inline-flex items-center gap-1 text-xs">
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /> polling
              </span>
            ) : null}
          </div>
        </CardContent>
      </Card>

      {configuredMembers.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center gap-2 py-10 text-center">
            <Bot className="h-8 w-8 text-muted-foreground" aria-hidden="true" />
            <p className="font-medium">No members configured</p>
            <p className="text-sm text-muted-foreground">
              Add members to global_config.yaml and rerun ./install.sh.
            </p>
          </CardContent>
        </Card>
      ) : statusLoading && !status ? (
        <div className="space-y-4" role="status" aria-label="Loading member status">
          {configuredMembers.map((member) => (
            <Skeleton key={member.route} className="h-80 w-full" />
          ))}
        </div>
      ) : (
        <div className="space-y-4">
          {configuredMembers.map((member) => {
            const memberStatus = statusByRoute.get(member.route) || fallbackStatus(member);
            return (
              <MemberCard
                key={member.route}
                member={member}
                status={memberStatus}
                refreshToken={refreshToken}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
