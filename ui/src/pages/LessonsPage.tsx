import { useEffect, useState } from 'react';
import { Check, CheckCircle2, FileText, Inbox, X } from 'lucide-react';
import { Alert } from '../components/ui/alert';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { fetchLessons, reviewLesson, type Lesson, type Decision, type Severity } from '../lib/api';
import type { UiConfig } from '../lib/types';
import { formatDateTime } from '../lib/format';

type Entry = Lesson & { route: string };
const statuses = ['pending', 'approved', 'rejected'] as const;
const selectClass = 'h-9 max-w-full rounded-md border bg-background px-2 text-sm focus-visible:ring-2 focus-visible:ring-ring';
const colors = {
  normal: 'bg-sky-50 text-sky-800',
  important: 'bg-amber-50 text-amber-900',
  critical: 'bg-red-50 text-red-800',
};

function destination(severity: Severity, id: string) {
  return severity === 'critical' ? '/data/pi-agent/AGENTS.md' : `/data/lessons/${severity}/${id}.md`;
}

function LessonCard({ entry, busy, onReview }: {
  entry: Entry;
  busy: boolean;
  onReview: (status: Decision, severity: Severity) => void;
}) {
  const [selected, setSelected] = useState(entry.severity);
  const pending = entry.status === 'pending';
  const severity = pending ? selected : entry.severity;
  const unpublished = entry.status === 'approved' && !entry.published_at;

  return (
    <Card className="overflow-hidden">
      <div className="space-y-3 p-5">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="break-all font-semibold">{entry.route}</span>
          <span className={`rounded px-2 py-1 font-medium capitalize ${colors[severity]}`}>{severity}</span>
          {severity !== entry.proposed_severity && <span>Proposed as {entry.proposed_severity}</span>}
          <span className="ml-auto text-muted-foreground">{formatDateTime(entry.created_at)}</span>
        </div>
        <div className="space-y-1 break-words">
          <h2 className="font-semibold">{entry.title}</h2>
          <p className="whitespace-pre-wrap text-sm leading-6">{entry.lesson}</p>
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span className="break-all">Task <code>{entry.task_id}</code></span>
          {entry.reviewed_at && <span>Reviewed {formatDateTime(entry.reviewed_at)}</span>}
        </div>
      </div>
      {entry.status !== 'rejected' && (
        <div className="flex flex-wrap items-center gap-3 border-t bg-muted/30 px-5 py-3">
          {pending && (
            <label className="flex items-center gap-2 text-sm font-medium">
              Severity
              <select className={selectClass} value={severity} disabled={busy}
                onChange={(event) => setSelected(event.target.value as Severity)}>
                <option value="normal">Normal</option>
                <option value="important">Important</option>
                <option value="critical">Critical</option>
              </select>
            </label>
          )}
          <div className="flex min-w-0 flex-1 basis-64 items-center gap-2 text-xs text-muted-foreground">
            <FileText className="h-4 w-4 shrink-0" aria-hidden />
            <div className="break-all">
              {unpublished ? 'Publication incomplete' : pending ? 'On approval' : 'Published'} ·{' '}
              <code>{destination(severity, entry.id)}</code>
              {pending && severity === 'critical' &&
                <p className="break-normal font-medium text-red-800">Applies to every new task for this member.</p>}
            </div>
          </div>
          {pending && (
            <div className="flex gap-2">
              <Button variant="outline" disabled={busy} onClick={() => onReview('rejected', severity)}>
                <X className="h-4 w-4" aria-hidden />Reject
              </Button>
              <Button disabled={busy} onClick={() => onReview('approved', severity)}>
                <Check className="h-4 w-4" aria-hidden />Approve
              </Button>
            </div>
          )}
          {unpublished && <Button disabled={busy} onClick={() => onReview('approved', severity)}>Retry publication</Button>}
        </div>
      )}
    </Card>
  );
}

export default function LessonsPage({ config, error, refreshToken }: {
  config: UiConfig | null;
  error: string | null;
  refreshToken: number;
}) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [failed, setFailed] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [reviewError, setReviewError] = useState('');
  const [route, setRoute] = useState('');
  const [status, setStatus] = useState<Lesson['status']>('pending');
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!config) return;
    const members = config.members;
    let active = true;
    async function load() {
      const results = await Promise.allSettled(members.map((member) => fetchLessons(member.route)));
      if (!active) return;
      const rows: Entry[] = [];
      const failures: string[] = [];
      results.forEach((result, index) => {
        const name = members[index].route;
        if (result.status === 'fulfilled') {
          for (const item of result.value) rows.push({ ...item, route: name });
        } else failures.push(name);
      });
      setEntries(rows.sort((a, b) => b.created_at.localeCompare(a.created_at)));
      setFailed(failures);
      setLoading(false);
    }
    void load();
    const timer = window.setInterval(load, 60000);
    return () => { active = false; window.clearInterval(timer); };
  }, [config, refreshToken, revision]);

  async function review(item: Entry, decision: Decision, severity: Severity) {
    setSaving(true);
    setNotice('');
    setReviewError('');
    try {
      const updated = await reviewLesson(item.route, item.id, decision, severity);
      setEntries((rows) => rows.map((row) => row.id === item.id && row.route === item.route
        ? { ...updated, route: item.route } : row));
      setNotice(`“${item.title}” ${decision} for ${item.route}.`);
    } catch (reason) {
      setReviewError(reason instanceof Error ? reason.message : 'Review failed. Refresh to check the status.');
    } finally {
      setRevision((value) => value + 1);
      setSaving(false);
    }
  }

  const filtered = entries.filter((entry) => !route || entry.route === route);
  const visible = filtered.filter((entry) => entry.status === status);
  const incomplete = filtered.some((entry) => entry.status === 'approved' && !entry.published_at);

  return (
    <section className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Lessons learned</h1>
          <p className="mt-1 text-sm text-muted-foreground">Review each candidate before it changes a member’s files.</p>
        </div>
        <select aria-label="Filter by member" className={selectClass} value={route} onChange={(event) => setRoute(event.target.value)}>
          <option value="">All members</option>
          {config?.members.map((member) => <option key={member.route}>{member.route}</option>)}
        </select>
      </div>
      <div className="flex flex-wrap gap-2 border-b pb-3">
        {statuses.map((tab) => (
          <Button key={tab} variant={tab === status ? 'secondary' : 'ghost'} size="sm"
            aria-pressed={tab === status} onClick={() => setStatus(tab)} className="capitalize">
            {tab} <span className="tabular-nums">{filtered.filter((item) => item.status === tab).length}</span>
          </Button>
        ))}
      </div>
      {error && <Alert variant="warning">{error}</Alert>}
      {failed.length > 0 && <Alert variant="warning">Lessons unavailable for {failed.join(', ')}. Refresh to retry.</Alert>}
      {reviewError && <Alert variant="destructive">{reviewError}</Alert>}
      {incomplete && <Alert variant="warning">Some approved lessons are unpublished. Retry them in Approved.</Alert>}
      {notice && <p role="status" className="flex items-center gap-2 break-words text-sm text-emerald-800">
        <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden /><span className="min-w-0">{notice}</span>
      </p>}
      {loading && !error && <p role="status">Loading lessons…</p>}
      {!loading && !visible.length && !failed.length && (
        <Card className="p-10 text-center text-sm text-muted-foreground">
          <Inbox className="mx-auto mb-2 h-6 w-6" aria-hidden />
          {status === 'pending' ? 'No lessons awaiting review.' : `No ${status} lessons yet.`}
        </Card>
      )}
      {visible.map((entry) => (
        <LessonCard key={entry.route + entry.id} entry={entry} busy={saving}
          onReview={(decision, severity) => void review(entry, decision, severity)} />
      ))}
    </section>
  );
}
