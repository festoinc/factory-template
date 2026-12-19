import { useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  Bot,
  ChevronDown,
  FileText,
  User,
  Workflow,
} from 'lucide-react';

import { Markdown } from '../components/Markdown';
import { Alert, AlertDescription, AlertTitle } from '../components/ui/alert';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../components/ui/collapsible';
import { Separator } from '../components/ui/separator';
import { Skeleton } from '../components/ui/skeleton';
import {
  formatNextSummary,
  isEmptyValue,
  isPlainObject,
  shortHash,
  toDisplayText,
} from '../lib/format';
import type { FlowStage, MemberConfig, UiConfig } from '../lib/types';

interface FlowPageProps {
  config: UiConfig | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}

function ValueView({ value }: { value: unknown }) {
  if (isEmptyValue(value)) {
    return <span className="text-muted-foreground">—</span>;
  }
  if (Array.isArray(value)) {
    const simple = value.every(
      (entry) => typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean',
    );
    if (simple) {
      return (
        <ul className="list-disc space-y-1 pl-5">
          {value.map((entry, index) => (
            <li key={index} className="break-words">
              {String(entry)}
            </li>
          ))}
        </ul>
      );
    }
    return (
      <div className="space-y-2">
        {value.map((entry, index) => (
          <div key={index} className="rounded-md border bg-muted/40 px-3 py-2">
            <ValueView value={entry} />
          </div>
        ))}
      </div>
    );
  }
  if (isPlainObject(value)) {
    return (
      <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-md border bg-muted/40 p-3 text-xs">
        {toDisplayText(value)}
      </pre>
    );
  }
  return <span className="whitespace-pre-wrap break-words">{toDisplayText(value)}</span>;
}

function NextBranchesView({ next }: { next: unknown }) {
  if (isEmptyValue(next)) {
    return <span className="text-muted-foreground">—</span>;
  }
  if (Array.isArray(next) && next.some((entry) => isPlainObject(entry))) {
    return (
      <div className="space-y-2">
        {next.map((branch, index) => {
          if (!isPlainObject(branch)) {
            return (
              <div key={index} className="rounded-md border bg-muted/40 px-3 py-2 text-sm">
                {toDisplayText(branch)}
              </div>
            );
          }
          const when = branch.when !== undefined ? toDisplayText(branch.when) : null;
          const to = branch.to !== undefined ? toDisplayText(branch.to) : null;
          return (
            <div
              key={index}
              className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm"
            >
              {when ? (
                <>
                  <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    when
                  </span>
                  <code className="rounded bg-background px-1.5 py-0.5 text-xs">{when}</code>
                  <span aria-hidden="true" className="text-muted-foreground">
                    →
                  </span>
                </>
              ) : null}
              <Badge variant="outline">{to ?? '—'}</Badge>
            </div>
          );
        })}
      </div>
    );
  }
  return <ValueView value={next} />;
}

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 border-b border-border/70 py-3 last:border-b-0 sm:grid-cols-[9.5rem_1fr] sm:gap-4">
      <dt className="text-xs font-semibold uppercase tracking-wide text-muted-foreground sm:pt-0.5">
        {label}
      </dt>
      <dd className="min-w-0 text-sm">{children}</dd>
    </div>
  );
}

function ownerBadge(owner: string | undefined) {
  if (owner === 'human') {
    return (
      <Badge variant="warning">
        <User className="h-3 w-3" aria-hidden="true" /> human
      </Badge>
    );
  }
  if (owner === 'member') {
    return (
      <Badge variant="info">
        <Bot className="h-3 w-3" aria-hidden="true" /> member
      </Badge>
    );
  }
  return <Badge variant="destructive">owner: {owner || 'missing'}</Badge>;
}

function MemberSettings({
  memberRoute,
  members,
}: {
  memberRoute: string | undefined;
  members: MemberConfig[];
}) {
  if (!memberRoute) {
    return (
      <Alert variant="warning">
        <AlertTriangle className="h-4 w-4" />
        <AlertTitle>Missing member route</AlertTitle>
        <AlertDescription>
          This stage is marked <code>owner: member</code> but has no member route configured in the
          snapshot.
        </AlertDescription>
      </Alert>
    );
  }
  const member = members.find((entry) => entry.route === memberRoute);
  if (!member) {
    return (
      <Alert variant="warning">
        <AlertTriangle className="h-4 w-4" />
        <AlertTitle>Unknown member route: {memberRoute}</AlertTitle>
        <AlertDescription>
          No member with this route exists in the current configuration snapshot. SSH key values and
          paths are never included in this view.
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <div className="rounded-lg border bg-muted/20 p-4">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h4 className="text-sm font-semibold">Member settings</h4>
        <Badge variant="secondary">{member.route}</Badge>
      </div>
      <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            docker_name
          </dt>
          <dd className="mt-0.5 break-all font-mono text-xs">{member.docker_name}</dd>
        </div>
        <div>
          <dt className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            base_path
          </dt>
          <dd className="mt-0.5 break-all font-mono text-xs">{member.base_path}</dd>
        </div>
        <div>
          <dt className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            model
          </dt>
          <dd className="mt-0.5 break-all">{member.model ?? '—'}</dd>
        </div>
        <div>
          <dt className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            playwright
          </dt>
          <dd className="mt-0.5">
            <Badge variant={member.playwright ? 'info' : 'muted'}>
              {member.playwright ? 'enabled' : 'disabled'}
            </Badge>
          </dd>
        </div>
        <div>
          <dt className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            git_access
          </dt>
          <dd className="mt-0.5">
            <Badge variant={member.git_access ? 'info' : 'muted'}>
              {member.git_access ? 'enabled' : 'disabled'}
            </Badge>
          </dd>
        </div>
        <div>
          <dt className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            git_repo
          </dt>
          <dd className="mt-0.5 break-all font-mono text-xs">{member.git_repo || '—'}</dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            instruction_file
          </dt>
          <dd className="mt-0.5 break-all font-mono text-xs">{member.instruction_file || '—'}</dd>
        </div>
      </dl>
      <p className="mt-3 text-xs text-muted-foreground">
        SSH key values and key paths are intentionally omitted from the UI snapshot.
      </p>
    </div>
  );
}

function StageCard({
  stage,
  index,
  total,
  members,
}: {
  stage: FlowStage;
  index: number;
  total: number;
  members: MemberConfig[];
}) {
  const [open, setOpen] = useState(index === 0);
  const owner = typeof stage.owner === 'string' ? stage.owner : undefined;
  const memberRoute = typeof stage.member === 'string' ? stage.member : undefined;
  const title = typeof stage.name === 'string' && stage.name ? stage.name : stage.id || `Stage ${index + 1}`;
  const stageId = typeof stage.id === 'string' ? stage.id : `stage-${index + 1}`;
  const gate = typeof stage.gate === 'string' ? stage.gate : 'auto';

  return (
    <div className="relative flex gap-3 sm:gap-5">
      <div className="flex w-8 shrink-0 flex-col items-center">
        <div
          className="flex h-8 w-8 items-center justify-center rounded-full border-2 border-primary bg-background text-xs font-bold text-primary"
          aria-hidden="true"
        >
          {index + 1}
        </div>
        {index < total - 1 ? (
          <div className="my-1 w-px flex-1 bg-border" aria-hidden="true" />
        ) : null}
      </div>

      <div className="min-w-0 flex-1 pb-6">
        <Collapsible open={open} onOpenChange={setOpen}>
          <Card className="overflow-hidden">
            <CollapsibleTrigger asChild>
              <button
                type="button"
                className="group flex w-full items-start gap-3 p-4 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:p-5"
                aria-label={`Toggle details for stage ${title}`}
              >
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-base font-semibold leading-tight sm:text-lg">{title}</h3>
                    <Badge variant="outline" className="font-mono">
                      {stageId}
                    </Badge>
                    {ownerBadge(owner)}
                    {owner === 'member' && memberRoute ? (
                      <Badge variant="secondary">
                        <Bot className="h-3 w-3" aria-hidden="true" /> {memberRoute}
                      </Badge>
                    ) : null}
                    {gate === 'human' ? <Badge variant="warning">gate: human</Badge> : null}
                  </div>
                  {typeof stage.goal === 'string' && stage.goal.trim() ? (
                    <p className="line-clamp-2 text-sm text-muted-foreground">{stage.goal.trim()}</p>
                  ) : null}
                </div>
                <ChevronDown
                  className="mt-1 h-5 w-5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
                  aria-hidden="true"
                />
              </button>
            </CollapsibleTrigger>

            <CollapsibleContent>
              <Separator />
              <CardContent className="p-4 pt-2 sm:p-5 sm:pt-2">
                <dl>
                  <DetailRow label="id">
                    <span className="font-mono text-xs">{stageId}</span>
                  </DetailRow>
                  <DetailRow label="name">{typeof stage.name === 'string' ? stage.name : '—'}</DetailRow>
                  <DetailRow label="owner">
                    <div className="flex flex-wrap items-center gap-2">
                      {ownerBadge(owner)}
                      <span className="text-muted-foreground">{owner || 'missing'}</span>
                    </div>
                  </DetailRow>
                  <DetailRow label="member route">
                    {owner === 'human' ? (
                      <span className="text-muted-foreground">human — no member</span>
                    ) : stage.member ? (
                      <code className="rounded bg-muted px-1.5 py-0.5 text-xs">{String(stage.member)}</code>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </DetailRow>
                  <DetailRow label="goal">
                    <ValueView value={stage.goal} />
                  </DetailRow>
                  <DetailRow label="instructions">
                    <ValueView value={stage.instructions} />
                  </DetailRow>
                  <DetailRow label="inputs">
                    <ValueView value={stage.inputs} />
                  </DetailRow>
                  <DetailRow label="outputs">
                    <ValueView value={stage.outputs} />
                  </DetailRow>
                  <DetailRow label="acceptance">
                    <ValueView value={stage.acceptance} />
                  </DetailRow>
                  <DetailRow label="gate">
                    <Badge variant={gate === 'human' ? 'warning' : 'muted'}>{gate}</Badge>
                  </DetailRow>
                  <DetailRow label="next">
                    <NextBranchesView next={stage.next} />
                  </DetailRow>
                  <DetailRow label="on_failure">
                    <ValueView value={stage.on_failure} />
                  </DetailRow>
                </dl>

                <div className="mt-5">
                  {owner === 'human' ? (
                    <Alert variant="info">
                      <User className="h-4 w-4" />
                      <AlertTitle>Human-owned — not delegated</AlertTitle>
                      <AlertDescription>
                        This stage is handled by the user. The manager must not assign it to a team
                        member, and no member settings apply.
                      </AlertDescription>
                    </Alert>
                  ) : owner === 'member' ? (
                    <MemberSettings memberRoute={memberRoute} members={members} />
                  ) : null}
                </div>
              </CardContent>
            </CollapsibleContent>
          </Card>
        </Collapsible>

        {index < total - 1 ? (
          <div className="mt-2 flex items-start gap-2 pl-1 text-xs text-muted-foreground">
            <ArrowDown className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words">
              <span className="font-semibold uppercase tracking-wide">Next:</span>{' '}
              {formatNextSummary(stage.next)}
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ProjectContext({ config }: { config: UiConfig }) {
  const [projectOpen, setProjectOpen] = useState(true);

  return (
    <section aria-labelledby="project-context-heading" className="space-y-4">
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <CardTitle id="project-context-heading" className="flex items-center gap-2">
                <FileText className="h-5 w-5 text-primary" aria-hidden="true" />
                Global project context
              </CardTitle>
              <CardDescription>
                Snapshot of provider, configured members, and the project description.
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="default">provider: {config.provider ?? 'not set'}</Badge>
              {config.snapshot?.hash ? (
                <Badge variant="outline" title={`Snapshot hash ${config.snapshot.hash}`}>
                  snapshot: {shortHash(config.snapshot.hash)}
                </Badge>
              ) : null}
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Configured members ({config.members.length})
            </h3>
            {config.members.length === 0 ? (
              <p className="text-sm text-muted-foreground">No members configured in this snapshot.</p>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {config.members.map((member) => (
                  <div key={member.route} className="rounded-md border bg-muted/20 px-3 py-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{member.route}</span>
                      {member.playwright ? <Badge variant="info">playwright</Badge> : null}
                      {member.git_access ? <Badge variant="secondary">git</Badge> : null}
                    </div>
                    <p className="mt-1 break-all font-mono text-xs text-muted-foreground">
                      {member.docker_name} · {member.model ?? 'model not set'}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>

          <Separator />

          <Collapsible open={projectOpen} onOpenChange={setProjectOpen}>
            <CollapsibleTrigger asChild>
              <button
                type="button"
                className="group flex w-full items-center justify-between gap-2 rounded-md border px-3 py-2 text-left text-sm font-semibold transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span>Project description (PROJECT.md)</span>
                <ChevronDown
                  className="h-4 w-4 text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
                  aria-hidden="true"
                />
              </button>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <div className="mt-3 rounded-lg border bg-muted/10 p-4">
                {config.projectMarkdown.trim() ? (
                  <Markdown content={config.projectMarkdown} />
                ) : (
                  <p className="text-sm text-muted-foreground">PROJECT.md content is empty.</p>
                )}
              </div>
            </CollapsibleContent>
          </Collapsible>
        </CardContent>
      </Card>
    </section>
  );
}

export default function FlowPage({ config, loading, error, onRetry }: FlowPageProps) {
  if (loading && !config) {
    return (
      <div className="space-y-6">
        <Card>
          <CardHeader>
            <Skeleton className="h-6 w-56" />
            <Skeleton className="h-4 w-72" />
          </CardHeader>
          <CardContent className="space-y-3">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </CardContent>
        </Card>
        <div className="space-y-3">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      </div>
    );
  }

  if (error && !config) {
    return (
      <Alert variant="destructive">
        <AlertTriangle className="h-4 w-4" />
        <AlertTitle>Unable to load configuration snapshot</AlertTitle>
        <AlertDescription className="mt-2 space-y-3">
          <p>{error}</p>
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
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

  const stages = Array.isArray(config.flow?.stages)
    ? config.flow.stages
    : Array.isArray(config.stages)
      ? config.stages
      : [];

  return (
    <div className="space-y-8">
      {error ? (
        <Alert variant="warning">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Refresh failed</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <ProjectContext config={config} />

      <section aria-labelledby="workflow-heading" className="space-y-4">
        <div className="space-y-1">
          <h2 id="workflow-heading" className="flex items-center gap-2 text-xl font-semibold tracking-tight">
            <Workflow className="h-5 w-5 text-primary" aria-hidden="true" />
            Workflow
          </h2>
          {config.flow?.name ? (
            <p className="text-sm text-muted-foreground">
              {config.flow.name}
              {config.flow.description ? ` — ${config.flow.description.trim()}` : ''}
            </p>
          ) : null}
          <p className="text-sm text-muted-foreground">
            Vertical stage outline from flow.yaml. Expand a stage to view all settings.
          </p>
        </div>

        {stages.length === 0 ? (
          <Card>
            <CardContent className="flex flex-col items-center justify-center gap-2 py-10 text-center">
              <Workflow className="h-8 w-8 text-muted-foreground" aria-hidden="true" />
              <p className="font-medium">No flow stages in this snapshot</p>
              <p className="max-w-md text-sm text-muted-foreground">
                Create or update flow.yaml at the runtime repo root, then rerun ./install.sh to
                regenerate the UI snapshot.
              </p>
            </CardContent>
          </Card>
        ) : (
          <div>
            {stages.map((stage, index) => (
              <StageCard
                key={typeof stage.id === 'string' ? `${stage.id}-${index}` : `stage-${index}`}
                stage={stage}
                index={index}
                total={stages.length}
                members={config.members}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
