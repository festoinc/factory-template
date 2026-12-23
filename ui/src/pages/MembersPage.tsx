import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  Clock,
  FileCode2,
  Loader2,
  RefreshCw,
  Server,
  XCircle,
} from 'lucide-react';

import { Markdown } from '../components/Markdown';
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
import { fetchMemberDocument, type MemberDocumentKind } from '../lib/api';
import { formatDateTime, formatUptime } from '../lib/format';
import type {
  HealthState,
  MemberConfig,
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
