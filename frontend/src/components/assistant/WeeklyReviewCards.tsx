import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { Timesheet, TimesheetReviewNotification } from '@/types';
import { StatusBadge } from '@/components/common/Badge';
import { Button } from '@/components/common/Button';
import { activityKinds, activityStyles } from '@/components/timesheet/ActivityCategories';
import { formatDateTime, formatWeekRange } from '@/utils/date';
import { cn, formatHours } from '@/utils/format';
import { entryTotal, timesheetEntries } from '@/utils/timesheet';

const PAGE_SIZE = 3;
const byRecent = (a: TimesheetReviewNotification, b: TimesheetReviewNotification) => b.at.localeCompare(a.at);

export function WeeklyReviewCards({ reviews, timesheets, projectName, canOpenTimesheet, setRead }: {
  reviews: TimesheetReviewNotification[];
  timesheets: Timesheet[];
  projectName: (id: string) => string;
  canOpenTimesheet: boolean;
  setRead: (id: string, read: boolean) => Promise<void>;
}) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [updating, setUpdating] = useState<string>();
  const byWeek = new Map<string, TimesheetReviewNotification[]>();
  for (const review of [...reviews].sort(byRecent)) {
    const events = byWeek.get(review.weekStart) ?? [];
    events.push(review);
    byWeek.set(review.weekStart, events);
  }

  const updateRead = async (week: string, events: TimesheetReviewNotification[], read: boolean) => {
    setUpdating(week);
    try {
      for (const event of events) {
        if (event.read !== read) await setRead(event.id, read);
      }
    } finally {
      setUpdating(undefined);
    }
  };

  return (
    <div className="w-full max-w-sm space-y-3">
      {[...byWeek].slice(0, limit).map(([week, events]) => {
        const sheet = timesheets.find((item) => item.weekStart === week);
        const activities = timesheetEntries(sheet);
        const submitted = activities.filter((entry) => entry.status !== 'draft');
        const allApproved = submitted.length > 0 && submitted.every((entry) => entry.status === 'approved');
        const allRejected = submitted.length > 0 && submitted.every((entry) => entry.status === 'rejected');
        const needsCorrection = submitted.some((entry) => entry.status === 'rejected' || entry.status === 'returned');
        const partial = !allApproved && submitted.some((entry) => entry.status === 'approved');
        const title = allApproved ? 'Timesheet approved' : allRejected ? 'Timesheet rejected \u2014 correction required'
          : partial ? 'Timesheet partially approved' : needsCorrection ? 'Timesheet needs correction'
          : submitted.some((entry) => entry.status === 'pending') ? 'Timesheet pending review' : 'Timesheet review';
        const historyById = new Map(sheet?.history.map((event) => [event.id, event]));
        const decisions = events.map((event) => {
          const history = historyById.get(event.id);
          const entry = activities.find((row) => row.projectId !== undefined
            ? history?.projectId === row.projectId
            : history?.entryId === row.entryId);
          const name = entry?.projectId !== undefined ? projectName(entry.projectId) : entry?.name ?? event.projectName;
          const kind = history?.projectId ? 'project' : history?.activityKind;
          return { ...event, name, category: kind ? activityStyles[kind].label : undefined };
        });
        const comments = new Map<string, Set<string>>();
        for (const decision of decisions) {
          const comment = decision.comment?.trim();
          if (!comment) continue;
          const names = comments.get(comment) ?? new Set<string>();
          names.add(decision.category ? `${decision.name} (${decision.category})` : decision.name);
          comments.set(comment, names);
        }
        const unread = events.some((event) => !event.read);
        const href = `/associate/timesheet?week=${encodeURIComponent(week)}`;
        return (
          <article key={week} className="space-y-2.5 rounded-xl border border-slate-200 bg-white p-3 text-sm shadow-sm">
            <header>
              <h3 className="font-semibold text-slate-900">{title}</h3>
              <p className="text-xs text-slate-600">{formatWeekRange(week)}{unread && <span className="ml-2 font-medium text-brand-700">Unread</span>}</p>
            </header>
            {activities.length ? (
              <div className="space-y-2">
                <p className="text-xs font-medium text-slate-600">Current saved hours</p>
                {activityKinds.map((kind) => {
                  const rows = activities.filter((entry) => (entry.projectId !== undefined ? 'project' : entry.activityKind) === kind);
                  if (!rows.length) return null;
                  const { label, heading, icon: Icon } = activityStyles[kind];
                  return (
                    <section key={kind} className="overflow-hidden rounded-lg border border-slate-200">
                      <h4 data-activity-kind={kind} className={cn('timesheet-category-heading flex items-center gap-1.5 px-2 py-1 text-xs font-semibold', heading)}>
                        <Icon className="h-3.5 w-3.5" aria-hidden="true" />{label}
                      </h4>
                      <ul className="divide-y divide-slate-200">
                        {rows.map((entry) => (
                          <li key={entry.projectId ?? entry.entryId} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1.5">
                            <span className="min-w-0 flex-1 break-words text-xs font-medium text-slate-800">{entry.projectId !== undefined ? projectName(entry.projectId) : entry.name}</span>
                            <span className="text-xs tabular-nums text-slate-600">{formatHours(entryTotal(entry))}</span>
                            <StatusBadge status={entry.status} />
                          </li>
                        ))}
                      </ul>
                    </section>
                  );
                })}
              </div>
            ) : <p className="text-xs text-slate-600">Current timesheet details are unavailable. Review history is shown below.</p>}
            {comments.size > 0 && (
              <div className="space-y-2 rounded-lg bg-slate-50 p-2 text-xs text-slate-700">
                <h4 className="font-semibold">Reviewer comments</h4>
                {[...comments].map(([comment, names]) => (
                  <div key={comment}>
                    <p className="break-words font-medium">{[...names].join(', ')}</p>
                    <p className="whitespace-pre-wrap break-words">{comment}</p>
                  </div>
                ))}
              </div>
            )}
            <details className="text-xs text-slate-600" open={!activities.length ? true : undefined}>
              <summary className="cursor-pointer font-medium">Review history ({decisions.length})</summary>
              <ul className="mt-1 space-y-1">
                {decisions.map((decision) => (
                  <li key={decision.id} className="break-words">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {decision.name} <StatusBadge status={decision.status} />
                      <time dateTime={decision.at}>{formatDateTime(decision.at)}</time>
                    </div>
                    <Button size="sm" variant="ghost" disabled={!!updating}
                      onClick={() => void updateRead(week, [decision], !decision.read)}>
                      {decision.read ? 'Mark review as unread' : 'Mark review as read'}
                    </Button>
                  </li>
                ))}
              </ul>
            </details>
            <footer className="flex flex-wrap items-center gap-1.5">
              {canOpenTimesheet && (
                <Link to={href} onClick={() => { if (unread && !updating) void updateRead(week, events, true); }}
                  className="rounded-md bg-brand-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-brand-700 focus-visible:outline focus-visible:outline-2">
                  {needsCorrection || (!activities.length && events[0].status === 'rejected') ? 'Review & Correct Timesheet' : 'View Timesheet'}
                </Link>
              )}
              <Button size="sm" variant="ghost" loading={updating === week} disabled={!!updating}
                onClick={() => void updateRead(week, events, unread)}>
                {unread ? 'Mark as read' : 'Mark as unread'}
              </Button>
            </footer>
          </article>
        );
      })}
      {byWeek.size > limit && <Button variant="secondary" size="sm" onClick={() => setLimit((value) => value + PAGE_SIZE)}>Show More</Button>}
    </div>
  );
}
