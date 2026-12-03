import { ChevronDown, CircleAlert } from 'lucide-react';
import type { ManualActivityEntry, TimesheetEntry } from '@/types';
import { StatusBadge } from '@/components/common/Badge';
import { cn, formatHours } from '@/utils/format';
import { entryTotal } from '@/utils/timesheet';
import { activityKinds, activityStyles } from './ActivityCategories';

type CorrectionEntry = TimesheetEntry | ManualActivityEntry;

export function TimesheetCorrectionAlert({ entries, projectName }: {
  entries: CorrectionEntry[];
  projectName: (id: string) => string;
}) {
  const rows = entries
    .filter((entry) => entry.status === 'rejected' || entry.status === 'returned')
    .map((entry) => ({
      entry,
      kind: entry.projectId !== undefined ? 'project' as const : entry.activityKind,
      name: entry.projectId !== undefined ? projectName(entry.projectId) : entry.name,
    }));
  const rejected = rows.filter(({ entry }) => entry.status === 'rejected').length;
  if (!rejected) return null;

  const returned = rows.length - rejected;
  const comments = new Map<string, string[]>();
  for (const { entry, name, kind } of rows) {
    const comment = entry.managerComment?.trim();
    if (!comment) continue;
    const labels = comments.get(comment) ?? [];
    labels.push(`${name} (${activityStyles[kind].label})`);
    comments.set(comment, labels);
  }

  return (
    <details className="group rounded-lg border border-slate-200 bg-white text-sm">
      <summary className="flex cursor-pointer list-none items-start gap-2.5 rounded-lg px-4 py-3 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-600 [&::-webkit-details-marker]:hidden">
        <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" aria-hidden="true" />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-semibold text-slate-900">Timesheet requires correction</span>
            <StatusBadge status="rejected" label={`${rejected} rejected`} />
            {returned > 0 && <StatusBadge status="returned" label={`${returned} returned`} />}
          </span>
          <span className="mt-1 block text-xs text-slate-600">
            Correct and resubmit rejected entries. Approved entries remain locked.
          </span>
        </span>
        <ChevronDown className="mt-0.5 h-4 w-4 shrink-0 text-slate-500 transition-transform group-open:rotate-180" aria-hidden="true" />
      </summary>

      <div className="space-y-2.5 border-t border-slate-200 px-4 py-3">
        <p className="text-xs font-medium text-slate-600">Current saved hours</p>
        {activityKinds.map((kind) => {
          const group = rows.filter((row) => row.kind === kind);
          if (!group.length) return null;
          const { label, icon: Icon, heading } = activityStyles[kind];
          return (
            <section key={kind} className="overflow-hidden rounded-md border border-slate-200">
              <h3 data-activity-kind={kind} className={cn('timesheet-category-heading flex items-center gap-1.5 px-3 py-1 text-xs font-semibold', heading)}>
                <Icon className="h-3.5 w-3.5" aria-hidden="true" />{label}
              </h3>
              <ul className="divide-y divide-slate-200">
                {group.map(({ entry, name }) => (
                  <li key={entry.projectId ?? entry.entryId} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5">
                    <span className="min-w-0 flex-1 break-words text-slate-800">{name}</span>
                    <span className="text-xs tabular-nums text-slate-600">{formatHours(entryTotal(entry))}</span>
                    <StatusBadge status={entry.status} />
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
        {comments.size > 0 && (
          <section className="space-y-2 rounded-md bg-slate-50 px-3 py-2 text-xs text-slate-700">
            <h3 className="font-semibold">Reviewer comments</h3>
            {[...comments].map(([comment, labels]) => (
              <div key={comment}>
                <p className="break-words font-medium">{labels.join(', ')}</p>
                <p className="whitespace-pre-wrap break-words">{comment}</p>
              </div>
            ))}
          </section>
        )}
      </div>
    </details>
  );
}
