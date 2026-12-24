import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  Clock,
  Loader2,
  RefreshCw,
} from 'lucide-react';

import { Alert, AlertDescription, AlertTitle } from './ui/alert';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './ui/collapsible';
import {
  ApiError,
  fetchMemberTaskSummary,
  fetchMemberTraining,
  fetchMemberTrainingHistory,
  fetchMemberTrainingReview,
  setMemberTraining,
  undoMemberTrainingReview,
} from '../lib/api';
import { formatDateTime } from '../lib/format';
import { refreshHistoryPages } from '../lib/trainingHistory';
import type {
  MemberTaskSummary,
  TrainingAssessment,
  TrainingDecision,
  TrainingEdit,
  TrainingHistoryPage,
  TrainingPublication,
  TrainingReviewDetail,
  TrainingReviewSummary,
  TrainingSummary,
  TrainingUndo,
} from '../lib/types';

interface TrainingSectionProps {
  route: string;
  refreshToken: number;
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const code = error.code;
    if (code === 'setting_revision_mismatch') {
      return 'Training was changed elsewhere. Showing the latest setting; review it before trying again.';
    }
    if (code === 'revision_mismatch') {
      return 'The live role changed. Refresh shows the current history and role; nothing was overwritten.';
    }
    if (code === 'undo_conflict') {
      return 'Later edits overlap this change, so it was not reversed. Refresh to inspect the current role; unrelated work was not overwritten.';
    }
    if (code === 'already_undone') {
      return 'This change was already reversed. The original decision remains in history.';
    }
    if (code === 'not_published') {
      return 'This change was not published, so there is no applied edit to undo.';
    }
    if (code === 'not_a_change') {
      return 'No-change reviews have no document edit to undo.';
    }
    if (code === 'task_not_found') {
      return 'Source task was not found for this member.';
    }
    if (code === 'invalid_member_response') {
      return 'The source task summary from this member was invalid or incomplete.';
    }
    if (code === 'member_held' || code === 'member_draining') {
      return 'The member is temporarily not accepting changes. Refresh and try again later.';
    }
    if (code === 'member_retired') {
      return 'The member is retired and no longer accepts changes.';
    }
    if (code === 'publication_failed' || code === 'publication_conflict') {
      return 'Publication was interrupted or conflicted. Inspect the saved state and history before retrying; nothing is overwritten automatically.';
    }
    if (code === 'member_unavailable' || code === 'timeout' || error.status === null) {
      return 'Training data is unavailable from this member. Refresh to try again.';
    }
    return error.message || 'Training request failed. Refresh to try again.';
  }
  if (error instanceof Error && error.message) return error.message;
  return 'Training request failed. Refresh to try again.';
}

function decisionLabel(decision: TrainingDecision | string): string {
  return decision === 'changed' ? 'Changed' : 'No change';
}

function acceptanceLabel(acceptance: string): string {
  if (acceptance === 'accepted') return 'Accepted';
  if (acceptance === 'rejected') return 'Rejected';
  if (acceptance === 'blocked') return 'Blocked';
  return acceptance;
}

function publicationLabel(status: string): string {
  if (status === 'published') return 'Published';
  if (status === 'pending') return 'Publication pending';
  if (status === 'unapplied') return 'Not applied';
  if (status === 'conflict') return 'Publication conflict';
  if (status === 'not_applicable') return 'Not applicable';
  return status || 'Unknown';
}

function assessmentLabel(status: string): string {
  if (status === 'followed') return 'Followed';
  if (status === 'missed') return 'Missed';
  if (status === 'unverifiable') return 'Unverifiable';
  return status;
}

function summaryFromDetail(detail: TrainingReviewDetail): TrainingReviewSummary {
  return {
    id: detail.id,
    task_id: detail.task_id,
    actor: detail.actor,
    created_at: detail.created_at,
    acceptance: detail.acceptance,
    observation: detail.observation,
    rationale: detail.rationale,
    evidence: detail.evidence,
    missing_evidence: detail.missing_evidence,
    decision: detail.decision,
    instruction_revision: detail.instruction_revision,
    setting_revision: detail.setting_revision,
    before_revision: detail.before_revision,
    after_revision: detail.after_revision,
    publication_status: detail.publication_status,
    edit_count: detail.edit_count,
    undone: detail.undone,
    undone_at: detail.undone_at,
  };
}

function decisionBadgeVariant(decision: string) {
  return decision === 'changed' ? ('info' as const) : ('muted' as const);
}

function publicationBadgeVariant(status: string) {
  if (status === 'published') return 'success' as const;
  if (status === 'pending' || status === 'unapplied') return 'warning' as const;
  if (status === 'conflict') return 'destructive' as const;
  return 'muted' as const;
}

function EditDiff({ edits }: { edits: TrainingEdit[] }) {
  if (edits.length === 0) {
    return <p className="text-xs text-muted-foreground">No document edits recorded.</p>;
  }
  return (
    <div className="space-y-3" data-testid="training-diff">
      {edits.map((edit, index) => (
        <div key={index} className="rounded-md border bg-background p-3">
          <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Edit {index + 1} · {edit.op}
          </p>
          <div className="grid gap-3 md:grid-cols-2">
            <div className="min-w-0">
              <p className="mb-1 text-xs font-medium text-red-800">Removed text</p>
              <pre
                className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded border border-red-200 bg-red-50 p-2 font-mono text-xs text-red-950"
                aria-label={`Removed text for edit ${index + 1}`}
              >{edit.old_text}</pre>
            </div>
            <div className="min-w-0">
              <p className="mb-1 text-xs font-medium text-emerald-800">Added text</p>
              <pre
                className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded border border-emerald-200 bg-emerald-50 p-2 font-mono text-xs text-emerald-950"
                aria-label={`Added text for edit ${index + 1}`}
              >{edit.new_text}</pre>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

function TextBlock({ label, text, empty }: { label: string; text: string | null; empty?: string }) {
  return (
    <div className="min-w-0">
      <h5 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {label}
      </h5>
      {text && text.trim().length > 0 ? (
        <p className="whitespace-pre-wrap break-words text-sm leading-6">{text}</p>
      ) : (
        <p className="text-sm text-muted-foreground">{empty || 'None recorded.'}</p>
      )}
    </div>
  );
}

function AssessmentList({
  assessments,
  title,
  empty,
}: {
  assessments: TrainingAssessment[];
  title: string;
  empty: string;
}) {
  return (
    <div className="min-w-0">
      <h5 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {title}
      </h5>
      {assessments.length === 0 ? (
        <p className="text-sm text-muted-foreground">{empty}</p>
      ) : (
        <ul className="space-y-2">
          {assessments.map((assessment, index) => (
            <li key={`${assessment.target_review_id}-${assessment.created_at}-${index}`} className="rounded border bg-muted/20 p-2 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={assessment.status === 'missed' ? 'warning' : assessment.status === 'followed' ? 'success' : 'muted'}>
                  {assessmentLabel(assessment.status)}
                </Badge>
                <span className="text-xs text-muted-foreground">
                  {formatDateTime(assessment.created_at)}
                </span>
                <span className="break-all text-xs text-muted-foreground">
                  target <code>{assessment.target_review_id}</code>
                </span>
                {assessment.task_id ? (
                  <span className="break-all text-xs text-muted-foreground">
                    task <code>{assessment.task_id}</code>
                  </span>
                ) : null}
              </div>
              {assessment.evidence ? (
                <p className="mt-1 whitespace-pre-wrap break-words text-sm">{assessment.evidence}</p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function UndoHistoryList({ undos }: { undos: TrainingUndo[] }) {
  return (
    <div className="min-w-0">
      <h5 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        Reversal history
      </h5>
      {undos.length === 0 ? (
        <p className="text-sm text-muted-foreground">No reversals recorded for this change.</p>
      ) : (
        <ul className="space-y-2">
          {undos.map((undo) => (
            <li key={undo.id} className="rounded border bg-muted/20 p-2 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <Badge
                  variant={
                    undo.status === 'published'
                      ? 'success'
                      : undo.status === 'conflict'
                        ? 'destructive'
                        : 'warning'
                  }
                >
                  {publicationLabel(undo.status)}
                </Badge>
                <span className="break-words">by {undo.actor}</span>
                <span className="text-xs text-muted-foreground">
                  requested {formatDateTime(undo.created_at)}
                </span>
                {undo.completed_at ? (
                  <span className="text-xs text-muted-foreground">
                    completed {formatDateTime(undo.completed_at)}
                  </span>
                ) : null}
              </div>
              {undo.conflict_reason ? (
                <p className="mt-1 break-words text-xs text-amber-900">{undo.conflict_reason}</p>
              ) : null}
              {undo.publication?.last_error ? (
                <p className="mt-1 break-words text-xs text-amber-900">{undo.publication.last_error}</p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function PublicationNotice({
  publication,
  publicationStatus,
  decision,
}: {
  publication: TrainingPublication | null;
  publicationStatus: string;
  decision: TrainingDecision;
}) {
  if (decision === 'no_change' || publicationStatus === 'not_applicable') {
    return null;
  }
  if (publicationStatus === 'pending') {
    return (
      <Alert variant="warning">
        <AlertTriangle className="h-4 w-4" />
        <AlertTitle>Role edit publication is pending</AlertTitle>
        <AlertDescription className="space-y-1">
          <p>
            The edit was journaled but not confirmed on disk. Restart or lifecycle recovery reconciles
            pending publications, and the manager may replay the identical review. Inspect before
            submitting anything different; undo is unavailable until publication is confirmed.
          </p>
          {publication?.last_error ? (
            <p className="break-words text-xs">{publication.last_error}</p>
          ) : null}
        </AlertDescription>
      </Alert>
    );
  }
  if (publicationStatus === 'unapplied') {
    return (
      <Alert variant="warning">
        <AlertTriangle className="h-4 w-4" />
        <AlertTitle>Role edit was not applied</AlertTitle>
        <AlertDescription className="space-y-1">
          <p>
            Training was switched off or its revision changed before this edit was published. The
            original decision is kept for history, but the role was not changed and there is nothing
            to undo.
          </p>
          {publication?.conflict_reason ? (
            <p className="break-words text-xs">{publication.conflict_reason}</p>
          ) : null}
        </AlertDescription>
      </Alert>
    );
  }
  if (publicationStatus === 'conflict') {
    return (
      <Alert variant="destructive">
        <AlertTriangle className="h-4 w-4" />
        <AlertTitle>Role edit publication conflicted</AlertTitle>
        <AlertDescription className="space-y-1">
          <p>
            The live role changed while this edit was being published, so the member did not overwrite
            it. Operator or manager inspection is required; no automatic retry or undo will replace
            unrelated text.
          </p>
          {publication?.conflict_reason ? (
            <p className="break-words text-xs">{publication.conflict_reason}</p>
          ) : null}
        </AlertDescription>
      </Alert>
    );
  }
  return null;
}

function SourceTaskDisclosure({
  route,
  reviewId,
  taskId,
}: {
  route: string;
  reviewId: string;
  taskId: string;
}) {
  const [open, setOpen] = useState(false);
  const [summary, setSummary] = useState<MemberTaskSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestRef.current += 1;
    };
  }, []);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    setLoading(true);
    setError(null);
    try {
      const next = await fetchMemberTaskSummary(route, taskId);
      if (request !== requestRef.current || !mountedRef.current) return;
      if (next.id !== taskId) {
        throw new Error('Source task summary did not match this review.');
      }
      setSummary(next);
    } catch (reason) {
      if (request !== requestRef.current || !mountedRef.current) return;
      setSummary(null);
      setError(errorMessage(reason));
    } finally {
      if (request === requestRef.current && mountedRef.current) setLoading(false);
    }
  }, [route, taskId]);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (next && summary === null && !loading) void load();
  };

  return (
    <Collapsible open={open} onOpenChange={handleOpenChange}>
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="group inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-left font-mono text-xs text-primary underline-offset-4 hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={`View source task ${taskId} for review ${reviewId} on ${route}`}
        >
          <span className="break-all">{taskId}</span>
          <ChevronDown
            className="h-3.5 w-3.5 shrink-0 transition-transform group-data-[state=open]:rotate-180"
            aria-hidden="true"
          />
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="mt-2 rounded-md border bg-muted/10 p-2.5 text-xs">
          {loading && !summary ? (
            <p className="flex items-center gap-2 text-muted-foreground" role="status">
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              Loading source task summary…
            </p>
          ) : null}
          {error ? (
            <Alert variant="destructive" className="space-y-2">
              <AlertTriangle className="h-4 w-4" />
              <AlertTitle>Unable to load source task</AlertTitle>
              <AlertDescription className="space-y-2">
                <p className="break-words">{error}</p>
                <Button type="button" size="sm" variant="outline" onClick={() => void load()}>
                  Retry source task
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          {loading && summary ? (
            <p className="mb-1 flex items-center gap-2 text-muted-foreground" role="status">
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              Refreshing source task…
            </p>
          ) : null}
          {summary ? (
            <dl className="grid grid-cols-1 gap-x-3 gap-y-1 sm:grid-cols-2">
              <div className="min-w-0">
                <dt className="text-muted-foreground">Task ID</dt>
                <dd className="break-all font-mono">{summary.id}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-muted-foreground">Status</dt>
                <dd className="break-words font-medium">{summary.status}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-muted-foreground">Outcome</dt>
                <dd className="break-words">{summary.outcome || 'Not reported'}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-muted-foreground">Created</dt>
                <dd>{formatDateTime(summary.created_at)}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-muted-foreground">Started</dt>
                <dd>{summary.started_at ? formatDateTime(summary.started_at) : 'Not started'}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-muted-foreground">Finished</dt>
                <dd>{summary.finished_at ? formatDateTime(summary.finished_at) : 'Not finished'}</dd>
              </div>
              <div className="min-w-0 sm:col-span-2">
                <dt className="text-muted-foreground">Reported summary</dt>
                <dd className="whitespace-pre-wrap break-words">
                  {summary.summary || 'No task report summary recorded.'}
                </dd>
              </div>
            </dl>
          ) : null}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function ReviewDetailContent({
  route,
  entry,
  detail,
  loading,
  error,
  onRetry,
  confirmationOpen,
  undoBusy,
  undoError,
  onAskUndo,
  onCancelUndo,
  onConfirmUndo,
}: {
  route: string;
  entry: TrainingReviewSummary;
  detail: TrainingReviewDetail | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  confirmationOpen: boolean;
  undoBusy: boolean;
  undoError: string | null;
  onAskUndo: () => void;
  onCancelUndo: () => void;
  onConfirmUndo: () => void;
}) {
  if (loading && !detail) {
    return (
      <div className="flex items-center gap-2 p-3 text-sm text-muted-foreground" role="status">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        Loading review details for {entry.id}…
      </div>
    );
  }
  if (error && !detail) {
    return (
      <Alert variant="destructive" className="m-3">
        <AlertTriangle className="h-4 w-4" />
        <AlertTitle>Unable to load review detail</AlertTitle>
        <AlertDescription className="mt-2 space-y-2">
          <p className="break-words">{error}</p>
          <Button type="button" size="sm" variant="outline" onClick={onRetry}>
            Retry review detail
          </Button>
        </AlertDescription>
      </Alert>
    );
  }
  if (!detail) return null;

  const showUndoAction =
    detail.decision === 'changed' &&
    detail.publication_status === 'published' &&
    detail.can_undo &&
    !detail.undone;
  const alreadyUndone = detail.undone || detail.undos.length > 0;

  return (
    <div className="space-y-4 p-3" data-testid="training-review-detail">
      {error ? (
        <Alert variant="warning">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Review detail refresh failed</AlertTitle>
          <AlertDescription className="break-words">{error}</AlertDescription>
        </Alert>
      ) : null}

      {loading ? (
        <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          Refreshing review detail…
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={decisionBadgeVariant(detail.decision)}>
          {decisionLabel(detail.decision)}
        </Badge>
        <Badge variant="outline">Acceptance: {acceptanceLabel(detail.acceptance)}</Badge>
        <Badge variant={publicationBadgeVariant(detail.publication_status)}>
          {publicationLabel(detail.publication_status)}
        </Badge>
        {detail.undone ? <Badge variant="warning">Reversed</Badge> : null}
      </div>

      <PublicationNotice
        publication={detail.publication}
        publicationStatus={detail.publication_status}
        decision={detail.decision}
      />

      {detail.undone ? (
        <p className="break-words text-sm text-amber-900">
          This original change decision is retained and was reversed
          {detail.undone_at ? ` at ${formatDateTime(detail.undone_at)}` : ''}.
        </p>
      ) : null}

      <dl className="grid grid-cols-1 gap-x-4 gap-y-2 text-sm sm:grid-cols-2">
        <div className="min-w-0">
          <dt className="text-xs text-muted-foreground">Review date</dt>
          <dd>{formatDateTime(detail.created_at)}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-muted-foreground">Source task</dt>
          <dd className="min-w-0">
            <SourceTaskDisclosure
              key={`${detail.id}-${detail.task_id}`}
              route={route}
              reviewId={detail.id}
              taskId={detail.task_id}
            />
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-muted-foreground">Actor</dt>
          <dd className="break-words">{detail.actor}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-muted-foreground">Setting revision</dt>
          <dd className="tabular-nums">{detail.setting_revision}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-muted-foreground">Instruction revision read by task</dt>
          <dd className="break-all font-mono text-xs">{detail.instruction_revision || 'Not recorded'}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-muted-foreground">Role revision</dt>
          <dd className="break-all font-mono text-xs">
            {detail.before_revision ? detail.before_revision : '—'}
            {detail.after_revision ? ` → ${detail.after_revision}` : ''}
          </dd>
        </div>
      </dl>

      <div className="grid gap-4">
        <TextBlock label="Observation" text={detail.observation} />
        <TextBlock label="Rationale" text={detail.rationale} />
        <TextBlock
          label="Evidence"
          text={detail.evidence}
          empty={
            detail.missing_evidence
              ? 'No evidence reference was provided; missing evidence was explained below.'
              : 'No evidence reference recorded.'
          }
        />
        {detail.missing_evidence ? (
          <TextBlock label="Missing evidence explanation" text={detail.missing_evidence} />
        ) : null}
      </div>

      {detail.decision === 'changed' ? (
        <div>
          <h5 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Exact role edits ({detail.edit_count})
          </h5>
          <EditDiff edits={detail.edits} />
        </div>
      ) : null}

      <div className="grid gap-4 md:grid-cols-2">
        <UndoHistoryList undos={detail.undos} />
        <div className="space-y-4">
          <AssessmentList
            assessments={detail.follow_up_assessments}
            title="Subsequent checks"
            empty="No later checks recorded yet."
          />
          {detail.assessments.length > 0 ? (
            <AssessmentList
              assessments={detail.assessments}
              title="Earlier changes assessed by this review"
              empty="None."
            />
          ) : null}
        </div>
      </div>

      {undoError ? (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Undo was not completed</AlertTitle>
          <AlertDescription className="mt-2 space-y-2">
            <p className="break-words">{undoError}</p>
            <Button type="button" size="sm" variant="outline" onClick={onRetry}>
              Refresh review and role state
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      {detail.decision === 'changed' && detail.publication_status === 'published' && !alreadyUndone ? (
        <div className="rounded-md border bg-muted/20 p-3">
          {!showUndoAction && !confirmationOpen ? (
            <p className="text-sm text-muted-foreground">
              This change cannot currently be undone.
            </p>
          ) : null}
          {showUndoAction && !confirmationOpen ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={onAskUndo}
                aria-label={`Undo change from review ${detail.id} for ${route}`}
              >
                Undo this change
              </Button>
              <span className="text-xs text-muted-foreground">
                Undo remains available while Training is Off and restores only this change.
              </span>
            </div>
          ) : null}
          {confirmationOpen ? (
            <div
              role="group"
              aria-label={`Confirm undo for review ${detail.id}`}
              className="space-y-3"
            >
              <div>
                <h5 className="text-sm font-semibold">Confirm reversal of this specific change</h5>
                <p className="text-xs text-muted-foreground">
                  This preview shows the text currently applied and the exact text that will be
                  restored. Unrelated later edits and approved lessons stay intact. Training may be On
                  or Off.
                </p>
              </div>
              <div className="space-y-2" data-testid="undo-preview">
                {detail.edits.map((edit, index) => (
                  <div key={index} className="grid gap-2 md:grid-cols-2">
                    <div className="min-w-0">
                      <p className="mb-1 text-xs font-medium text-amber-900">Currently applied text</p>
                      <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border bg-background p-2 font-mono text-xs">{edit.new_text}</pre>
                    </div>
                    <div className="min-w-0">
                      <p className="mb-1 text-xs font-medium text-emerald-900">Restored on undo</p>
                      <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border bg-background p-2 font-mono text-xs">{edit.old_text}</pre>
                    </div>
                  </div>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  onClick={onConfirmUndo}
                  disabled={undoBusy}
                >
                  {undoBusy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : null}
                  {undoBusy ? 'Undoing…' : 'Confirm undo'}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={onCancelUndo}
                  disabled={undoBusy}
                >
                  Cancel
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {detail.decision === 'changed' && detail.publication_status === 'published' && alreadyUndone ? (
        <p className="text-sm text-muted-foreground">
          This change has been reversed; no further undo is available. The original decision stays
          visible above.
        </p>
      ) : null}
    </div>
  );
}

export default function TrainingSection({ route, refreshToken }: TrainingSectionProps) {
  const baseId = useId();
  const headingId = `${baseId}-heading`;
  const descriptionId = `${baseId}-description`;
  const switchId = `${baseId}-switch`;
  const summaryStateId = `${baseId}-summary-state`;

  const [summary, setSummary] = useState<TrainingSummary | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(true);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [toggleNotice, setToggleNotice] = useState<string | null>(null);
  const [undoNotice, setUndoNotice] = useState<string | null>(null);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyItems, setHistoryItems] = useState<TrainingReviewSummary[] | null>(null);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyNextCursor, setHistoryNextCursor] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyLoadingMore, setHistoryLoadingMore] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [details, setDetails] = useState<Record<string, TrainingReviewDetail>>({});
  const [detailLoading, setDetailLoading] = useState<Record<string, boolean>>({});
  const [detailErrors, setDetailErrors] = useState<Record<string, string | null>>({});

  const [confirmUndoId, setConfirmUndoId] = useState<string | null>(null);
  const [undoBusyId, setUndoBusyId] = useState<string | null>(null);
  const [undoErrors, setUndoErrors] = useState<Record<string, string | null>>({});

  const summaryReq = useRef(0);
  const historyReq = useRef(0);
  const detailReqs = useRef<Record<string, number>>({});
  const detailInFlight = useRef<Record<string, Promise<void>>>({});
  const loadMoreInFlight = useRef(false);
  const loadMoreSeq = useRef(0);
  const toggleInFlight = useRef(false);
  const undoInFlight = useRef(false);
  const refreshTokenRef = useRef(refreshToken);
  const expandedIdsRef = useRef(expandedIds);
  const historyItemsRef = useRef(historyItems);
  const historyOpenRef = useRef(historyOpen);

  useEffect(() => {
    expandedIdsRef.current = expandedIds;
  }, [expandedIds]);
  useEffect(() => {
    historyItemsRef.current = historyItems;
  }, [historyItems]);
  useEffect(() => {
    historyOpenRef.current = historyOpen;
  }, [historyOpen]);

  const loadSummary = useCallback(async () => {
    const request = ++summaryReq.current;
    setSummaryLoading(true);
    try {
      const next = await fetchMemberTraining(route);
      if (request !== summaryReq.current) return;
      setSummary(next);
      setSummaryError(null);
    } catch (error) {
      if (request !== summaryReq.current) return;
      setSummary(null);
      setSummaryError(errorMessage(error));
    } finally {
      if (request === summaryReq.current) setSummaryLoading(false);
    }
  }, [route]);

  const loadDetail = useCallback(
    (reviewId: string): Promise<void> => {
      const existing = detailInFlight.current[reviewId];
      if (existing) return existing;
      const request = (detailReqs.current[reviewId] || 0) + 1;
      detailReqs.current[reviewId] = request;
      setDetailLoading((previous) => ({ ...previous, [reviewId]: true }));
      const promise = (async () => {
        try {
          const detail = await fetchMemberTrainingReview(route, reviewId);
          if (detailReqs.current[reviewId] !== request) return;
          setDetails((previous) => ({ ...previous, [reviewId]: detail }));
          setDetailErrors((previous) => ({ ...previous, [reviewId]: null }));
          setHistoryItems((previous) =>
            previous
              ? previous.map((entry) =>
                  entry.id === reviewId ? summaryFromDetail(detail) : entry,
                )
              : previous,
          );
        } catch (error) {
          if (detailReqs.current[reviewId] !== request) return;
          setDetailErrors((previous) => ({ ...previous, [reviewId]: errorMessage(error) }));
        } finally {
          if (detailReqs.current[reviewId] === request) {
            setDetailLoading((previous) => ({ ...previous, [reviewId]: false }));
          }
        }
      })();
      detailInFlight.current[reviewId] = promise;
      void promise.then(
        () => {
          if (detailInFlight.current[reviewId] === promise) {
            delete detailInFlight.current[reviewId];
          }
        },
        () => {
          if (detailInFlight.current[reviewId] === promise) {
            delete detailInFlight.current[reviewId];
          }
        },
      );
      return promise;
    },
    [route],
  );

  const loadHistoryFirst = useCallback(
    async (preserve: boolean) => {
      const request = ++historyReq.current;
      loadMoreSeq.current += 1;
      loadMoreInFlight.current = false;
      setHistoryLoadingMore(false);
      if (preserve) {
        setHistoryLoading(false);
      } else {
        setHistoryLoading(true);
        setHistoryError(null);
      }
      try {
        let items: TrainingReviewSummary[];
        let total: number;
        let nextCursor: string | null;
        if (preserve) {
          const refreshed = await refreshHistoryPages({
            fetchPage: (cursor) => fetchMemberTrainingHistory(route, cursor),
            previousItems: historyItemsRef.current,
            previousNextCursor: historyNextCursor,
          });
          items = refreshed.items;
          total = refreshed.total;
          nextCursor = refreshed.nextCursor;
        } else {
          const page: TrainingHistoryPage = await fetchMemberTrainingHistory(route);
          items = page.items;
          total = page.total;
          nextCursor = page.next_cursor;
        }
        if (request !== historyReq.current) return;
        historyItemsRef.current = items;
        setHistoryItems(items);
        setHistoryTotal(total);
        setHistoryNextCursor(nextCursor);
        setHistoryError(null);
        if (preserve) {
          for (const id of expandedIdsRef.current) {
            void loadDetail(id);
          }
        }
      } catch (error) {
        if (request !== historyReq.current) return;
        setHistoryError(errorMessage(error));
        if (!preserve) setHistoryItems(null);
      } finally {
        if (request === historyReq.current) setHistoryLoading(false);
      }
    },
    [route, loadDetail, historyNextCursor],
  );

  const loadMoreHistory = useCallback(
    async (loadAll: boolean) => {
      if (historyLoading || loadMoreInFlight.current || !historyNextCursor) return;
      const request = ++historyReq.current;
      const loadMoreRequest = ++loadMoreSeq.current;
      loadMoreInFlight.current = true;
      setHistoryLoadingMore(true);
      setHistoryError(null);
      let cursor: string | null = historyNextCursor;
      const collected: TrainingReviewSummary[] = [];
      let total = historyTotal;
      const seenCursors = new Set<string>();
      let paginationError: string | null = null;
      let pageCount = 0;
      try {
        while (cursor) {
          if (seenCursors.has(cursor)) {
            paginationError = 'History pagination repeated a cursor; stopped loading older reviews.';
            break;
          }
          seenCursors.add(cursor);
          if (++pageCount > 1000) {
            paginationError = 'History pagination limit reached; stopped loading older reviews.';
            break;
          }
          const page = await fetchMemberTrainingHistory(route, cursor);
          if (request !== historyReq.current) return;
          collected.push(...page.items);
          total = page.total;
          const next = page.next_cursor;
          if (next !== null && (next === cursor || seenCursors.has(next))) {
            paginationError = 'History pagination repeated a cursor; stopped loading older reviews.';
            cursor = null;
            break;
          }
          cursor = next;
          if (!loadAll) break;
        }
        if (request !== historyReq.current) return;
        if (collected.length > 0) {
          setHistoryItems((previous) => {
            if (!previous) return collected;
            const updatedById = new Map(collected.map((entry) => [entry.id, entry]));
            const seenIds = new Set(previous.map((entry) => entry.id));
            return [
              ...previous.map((entry) => updatedById.get(entry.id) || entry),
              ...collected.filter((entry) => !seenIds.has(entry.id)),
            ];
          });
        }
        setHistoryTotal(total);
        setHistoryNextCursor(paginationError ? null : cursor);
        setHistoryError(paginationError);
      } catch (error) {
        if (request !== historyReq.current) return;
        setHistoryError(errorMessage(error));
      } finally {
        if (loadMoreRequest === loadMoreSeq.current) {
          loadMoreInFlight.current = false;
          setHistoryLoadingMore(false);
        }
      }
    },
    [route, historyLoading, historyNextCursor, historyTotal],
  );

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  useEffect(() => {
    if (refreshTokenRef.current === refreshToken) return;
    refreshTokenRef.current = refreshToken;
    void loadSummary();
    if (historyOpenRef.current) {
      void loadHistoryFirst(true);
    }
  }, [refreshToken, loadSummary, loadHistoryFirst]);

  const handleManualRefresh = useCallback(() => {
    setToggleError(null);
    setSummaryError(null);
    void loadSummary();
    if (historyOpenRef.current) {
      void loadHistoryFirst(true);
    }
  }, [loadSummary, loadHistoryFirst]);

  const handleHistoryOpenChange = (next: boolean) => {
    setHistoryOpen(next);
    if (next && historyItems === null && !historyLoading) {
      void loadHistoryFirst(false);
    }
  };

  const handleRowOpenChange = (reviewId: string, next: boolean) => {
    setExpandedIds((previous) => {
      const updated = new Set(previous);
      if (next) updated.add(reviewId);
      else updated.delete(reviewId);
      return updated;
    });
    if (next && !details[reviewId] && !detailLoading[reviewId]) {
      void loadDetail(reviewId);
    }
  };

  const toggleTraining = useCallback(async () => {
    if (!summary || toggleInFlight.current) return;
    toggleInFlight.current = true;
    const desired = !summary.enabled;
    summaryReq.current += 1;
    setToggleBusy(true);
    setToggleError(null);
    setToggleNotice(null);
    setUndoNotice(null);
    try {
      const result = await setMemberTraining(route, desired, summary.revision);
      summaryReq.current += 1;
      setSummaryLoading(false);
      setSummary(result);
      setToggleNotice(`Training is now ${result.enabled ? 'On' : 'Off'} for ${route}.`);
      if (historyOpenRef.current) void loadHistoryFirst(true);
    } catch (error) {
      setToggleError(errorMessage(error));
      await loadSummary();
      if (historyOpenRef.current) void loadHistoryFirst(true);
    } finally {
      toggleInFlight.current = false;
      setToggleBusy(false);
    }
  }, [route, summary, loadSummary, loadHistoryFirst]);

  const confirmUndo = useCallback(
    async (reviewId: string) => {
      if (undoInFlight.current) return;
      undoInFlight.current = true;
      summaryReq.current += 1;
      historyReq.current += 1;
      loadMoreSeq.current += 1;
      loadMoreInFlight.current = false;
      setHistoryLoadingMore(false);
      delete detailInFlight.current[reviewId];
      detailReqs.current[reviewId] = (detailReqs.current[reviewId] || 0) + 1;
      setSummaryLoading(false);
      setHistoryLoading(false);
      setDetailLoading((previous) => ({ ...previous, [reviewId]: false }));
      setUndoBusyId(reviewId);
      setUndoErrors((previous) => ({ ...previous, [reviewId]: null }));
      setUndoNotice(null);
      try {
        const result = await undoMemberTrainingReview(route, reviewId);
        summaryReq.current += 1;
        historyReq.current += 1;
        loadMoreSeq.current += 1;
        loadMoreInFlight.current = false;
        setHistoryLoadingMore(false);
        delete detailInFlight.current[reviewId];
        detailReqs.current[reviewId] = (detailReqs.current[reviewId] || 0) + 1;
        setSummaryLoading(false);
        setHistoryLoading(false);
        setDetailLoading((previous) => ({ ...previous, [reviewId]: false }));
        setDetails((previous) => ({ ...previous, [reviewId]: result.review }));
        setDetailErrors((previous) => ({ ...previous, [reviewId]: null }));
        setHistoryItems((previous) => {
          if (!previous) return previous;
          return previous.map((entry) =>
            entry.id === reviewId ? summaryFromDetail(result.review) : entry,
          );
        });
        setConfirmUndoId(null);
        setUndoNotice(`Reversal published for ${route}. The original decision remains visible in history.`);
        await loadSummary();
        if (historyOpenRef.current) void loadHistoryFirst(true);
      } catch (error) {
        summaryReq.current += 1;
        historyReq.current += 1;
        loadMoreSeq.current += 1;
        loadMoreInFlight.current = false;
        setHistoryLoadingMore(false);
        delete detailInFlight.current[reviewId];
        detailReqs.current[reviewId] = (detailReqs.current[reviewId] || 0) + 1;
        setSummaryLoading(false);
        setHistoryLoading(false);
        setDetailLoading((previous) => ({ ...previous, [reviewId]: false }));
        setUndoErrors((previous) => ({ ...previous, [reviewId]: errorMessage(error) }));
        setConfirmUndoId(null);
        await Promise.allSettled([
          loadSummary(),
          loadDetail(reviewId),
          historyOpenRef.current ? loadHistoryFirst(true) : Promise.resolve(),
        ]);
      } finally {
        undoInFlight.current = false;
        setUndoBusyId(null);
      }
    },
    [route, loadSummary, loadDetail, loadHistoryFirst],
  );

  const uniqueHistoryCount = historyItems
    ? new Set(historyItems.map((entry) => entry.id)).size
    : 0;
  const enabled = summary ? summary.enabled : null;
  const stateText = summary
    ? summary.enabled
      ? 'On'
      : 'Off'
    : summaryLoading
      ? 'Loading…'
      : summaryError
        ? 'Unavailable'
        : 'Unknown';

  return (
    <section
      className="rounded-md border p-3"
      aria-labelledby={headingId}
      data-testid="member-training"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h4
            id={headingId}
            className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground"
          >
            <BookOpen className="h-4 w-4" aria-hidden="true" />
            Training
          </h4>
          <p id={descriptionId} className="mt-1 break-words text-xs text-muted-foreground">
            Switching Training off stops future automatic role edits immediately. Past role changes,
            review history and human lesson decisions are kept. Only you can change this setting.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <span
            id={summaryStateId}
            className={`text-sm font-semibold ${enabled === true ? 'text-emerald-800' : enabled === false ? 'text-foreground' : 'text-muted-foreground'}`}
          >
            {stateText}
          </span>
          <button
            type="button"
            id={switchId}
            role="switch"
            aria-checked={summary ? summary.enabled : 'mixed'}
            aria-label={`Training for ${route}`}
            aria-describedby={`${descriptionId} ${summaryStateId}`}
            disabled={!summary || summaryLoading || toggleBusy}
            onClick={() => void toggleTraining()}
            data-testid="training-switch"
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 ${
              enabled === true ? 'bg-primary' : 'bg-muted'
            }`}
          >
            <span
              aria-hidden="true"
              className={`inline-block h-4 w-4 rounded-full bg-background shadow transition-transform ${
                enabled === true ? 'translate-x-6' : 'translate-x-1'
              }`}
            />
          </button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={handleManualRefresh}
            disabled={summaryLoading || historyLoading || toggleBusy || undoBusyId !== null}
            aria-label={`Refresh training for ${route}`}
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${summaryLoading ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            Refresh
          </Button>
        </div>
      </div>

      {toggleBusy ? (
        <p className="mt-2 flex items-center gap-2 text-xs text-muted-foreground" role="status">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          Saving Training setting for {route}…
        </p>
      ) : null}

      {summaryError ? (
        <Alert variant={summary ? 'warning' : 'destructive'} className="mt-3">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Training status unavailable</AlertTitle>
          <AlertDescription className="mt-2 space-y-2">
            <p className="break-words">{summaryError}</p>
            <Button type="button" size="sm" variant="outline" onClick={handleManualRefresh}>
              Retry training status
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      {toggleError ? (
        <Alert variant="warning" className="mt-3">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Training was not changed</AlertTitle>
          <AlertDescription className="mt-2 break-words">{toggleError}</AlertDescription>
        </Alert>
      ) : null}

      {toggleNotice ? (
        <p
          role="status"
          className="mt-2 flex items-center gap-2 break-words text-sm text-emerald-800"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{toggleNotice}</span>
        </p>
      ) : null}

      {undoNotice ? (
        <p
          role="status"
          className="mt-2 flex items-center gap-2 break-words text-sm text-emerald-800"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{undoNotice}</span>
        </p>
      ) : null}

      {summary ? (
        <>
          <dl className="mt-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-3 lg:grid-cols-5">
            <div className="rounded border bg-muted/20 px-2.5 py-2">
              <dt className="text-muted-foreground">Reviews</dt>
              <dd className="text-base font-semibold tabular-nums">{summary.review_count}</dd>
            </div>
            <div className="rounded border bg-muted/20 px-2.5 py-2">
              <dt className="text-muted-foreground">Changes</dt>
              <dd className="text-base font-semibold tabular-nums">{summary.changed_count}</dd>
            </div>
            <div className="rounded border bg-muted/20 px-2.5 py-2">
              <dt className="text-muted-foreground">Reversals</dt>
              <dd className="text-base font-semibold tabular-nums">{summary.reverted_count}</dd>
            </div>
            <div className="rounded border bg-muted/20 px-2.5 py-2">
              <dt className="text-muted-foreground">Last change</dt>
              <dd className="break-words font-medium">
                {summary.last_improvement_at
                  ? formatDateTime(summary.last_improvement_at)
                  : 'None yet'}
              </dd>
            </div>
            {summary.pending_count > 0 ? (
              <div className="rounded border border-sky-200 bg-sky-50 px-2.5 py-2 text-sky-900">
                <dt>Outstanding reviews</dt>
                <dd className="text-base font-semibold tabular-nums">{summary.pending_count}</dd>
              </div>
            ) : null}
          </dl>

          {summary.pending_count > 0 ? (
            <Alert variant="info" className="mt-3">
              <Clock className="h-4 w-4" />
              <AlertTitle>
                {summary.pending_count} completed assignment
                {summary.pending_count === 1 ? '' : 's'} awaiting review
              </AlertTitle>
              <AlertDescription className="mt-1 space-y-1">
                <p>
                  The manager reviews these on its next check. Turning Training off cancels pending
                  reviews without editing the role; past changes and history remain.
                </p>
                <ul className="space-y-0.5 text-xs">
                  {summary.pending_reviews.map((pending) => (
                    <li key={pending.task_id} className="break-all">
                      Task <code>{pending.task_id}</code> awaiting since{' '}
                      {formatDateTime(pending.awaiting_since)}
                    </li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : null}

          {summary.unresolved_publication_count > 0 ? (
            <Alert variant="warning" className="mt-3">
              <AlertTriangle className="h-4 w-4" />
              <AlertTitle>
                {summary.unresolved_publication_count} unresolved publication
                {summary.unresolved_publication_count === 1 ? '' : 's'}
              </AlertTitle>
              <AlertDescription className="mt-1 space-y-1">
                <p>
                  An earlier role edit or reversal was interrupted or conflicted with newer text. A
                  restart reconciles pending publications; unapplied or conflicting entries require
                  manager/operator inspection and are never overwritten automatically.
                </p>
                <ul className="space-y-1 text-xs">
                  {summary.unresolved_publications.map((publication) => (
                    <li key={publication.id} className="break-words">
                      Review <code>{publication.review_id}</code> ·{' '}
                      {publicationLabel(publication.status)}
                      {publication.conflict_reason ? `: ${publication.conflict_reason}` : ''}
                      {publication.last_error ? `: ${publication.last_error}` : ''}
                    </li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : null}
        </>
      ) : null}

      <div className="mt-4">
        <Collapsible open={historyOpen} onOpenChange={handleHistoryOpenChange}>
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="group flex w-full items-center justify-between gap-2 rounded-md border px-3 py-2 text-left text-sm font-medium transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={`Training history for ${route}`}
            >
              <span className="flex min-w-0 items-center gap-2">
                <BookOpen className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="break-words">
                  Training history
                  {historyItems !== null ? ` (${historyTotal})` : ''}
                </span>
              </span>
              <ChevronDown
                className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
                aria-hidden="true"
              />
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="mt-2 space-y-2 rounded-md border bg-muted/10 p-3">
              {historyLoading && historyItems === null ? (
                <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  Loading training history…
                </p>
              ) : null}

              {historyError ? (
                <Alert variant="destructive">
                  <AlertTriangle className="h-4 w-4" />
                  <AlertTitle>Unable to load training history</AlertTitle>
                  <AlertDescription className="mt-2 space-y-2">
                    <p className="break-words">{historyError}</p>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        void (historyItems === null
                          ? loadHistoryFirst(false)
                          : loadHistoryFirst(true))
                      }
                    >
                      Retry training history
                    </Button>
                  </AlertDescription>
                </Alert>
              ) : null}

              {historyItems !== null && historyItems.length === 0 && !historyError ? (
                <p className="text-sm text-muted-foreground">
                  No training reviews yet. Reviews appear after eligible completed assignments.
                </p>
              ) : null}

              {historyItems !== null && historyItems.length > 0 ? (
                <div className="space-y-2">
                  {historyItems.map((entry) => {
                    const isOpen = expandedIds.has(entry.id);
                    const detail = details[entry.id] || null;
                    return (
                      <Collapsible
                        key={entry.id}
                        open={isOpen}
                        onOpenChange={(next) => handleRowOpenChange(entry.id, next)}
                      >
                        <div className="rounded-md border bg-background">
                          <CollapsibleTrigger asChild>
                            <button
                              type="button"
                              className="group flex w-full flex-wrap items-start justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              aria-label={`Review ${entry.id} for ${route}: ${decisionLabel(entry.decision)}, ${formatDateTime(entry.created_at)}`}
                            >
                              <span className="min-w-0 flex-1 space-y-1">
                                <span className="flex flex-wrap items-center gap-2">
                                  <span className="text-xs text-muted-foreground">
                                    {formatDateTime(entry.created_at)}
                                  </span>
                                  <Badge variant={decisionBadgeVariant(entry.decision)}>
                                    {decisionLabel(entry.decision)}
                                  </Badge>
                                  <Badge variant="outline">
                                    {acceptanceLabel(entry.acceptance)}
                                  </Badge>
                                  <Badge variant={publicationBadgeVariant(entry.publication_status)}>
                                    {publicationLabel(entry.publication_status)}
                                  </Badge>
                                  {entry.undone ? <Badge variant="warning">Reversed</Badge> : null}
                                </span>
                                <span className="block break-all font-mono text-xs text-muted-foreground">
                                  Task {entry.task_id} · Review {entry.id}
                                </span>
                                <span className="block break-words text-sm">
                                  {entry.observation}
                                </span>
                                <span className="block break-words text-xs text-muted-foreground">
                                  Rationale: {entry.rationale}
                                </span>
                              </span>
                              <ChevronDown
                                className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
                                aria-hidden="true"
                              />
                            </button>
                          </CollapsibleTrigger>
                          <CollapsibleContent>
                            <div className="border-t">
                              <ReviewDetailContent
                                route={route}
                                entry={entry}
                                detail={detail}
                                loading={Boolean(detailLoading[entry.id])}
                                error={detailErrors[entry.id] || null}
                                onRetry={() => void loadDetail(entry.id)}
                                confirmationOpen={confirmUndoId === entry.id}
                                undoBusy={undoBusyId === entry.id}
                                undoError={undoErrors[entry.id] || null}
                                onAskUndo={() => {
                                  setUndoNotice(null);
                                  setUndoErrors((previous) => ({ ...previous, [entry.id]: null }));
                                  setConfirmUndoId(entry.id);
                                }}
                                onCancelUndo={() => setConfirmUndoId(null)}
                                onConfirmUndo={() => void confirmUndo(entry.id)}
                              />
                            </div>
                          </CollapsibleContent>
                        </div>
                      </Collapsible>
                    );
                  })}
                </div>
              ) : null}

              {historyItems !== null && historyNextCursor ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void loadMoreHistory(false)}
                    disabled={historyLoading || historyLoadingMore}
                  >
                    {historyLoadingMore ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : null}
                    {historyLoadingMore ? 'Loading older reviews…' : 'Load older reviews'}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => void loadMoreHistory(true)}
                    disabled={historyLoading || historyLoadingMore}
                  >
                    Load all older
                  </Button>
                  <span className="text-xs text-muted-foreground">
                    Showing {uniqueHistoryCount} of {historyTotal}
                  </span>
                </div>
              ) : historyItems !== null && historyItems.length > 0 ? (
                <p className="text-xs text-muted-foreground">
                  {historyNextCursor === null && uniqueHistoryCount === historyTotal
                    ? `Showing all ${historyTotal} review${historyTotal === 1 ? '' : 's'}.`
                    : `Showing ${uniqueHistoryCount} of ${historyTotal} reviews; pagination ended early.`}
                </p>
              ) : null}
            </div>
          </CollapsibleContent>
        </Collapsible>
      </div>
    </section>
  );
}
