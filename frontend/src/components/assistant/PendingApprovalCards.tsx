import { useState } from 'react';
import type { ApprovalItem } from '@/types/api';
import { Button } from '@/components/common/Button';
import { CategoryLegend } from '@/components/timesheet/ActivityCategories';
import { pendingWeeksLabel, weeklyReviewPath } from '@/utils/approvalWeeks';
import { formatWeekRange } from '@/utils/date';
import { formatHours } from '@/utils/format';

const PAGE_SIZE = 3;

export function PendingApprovalCards({ weeks, onReview }: { weeks: ApprovalItem[][] | undefined; onReview: (path: string) => void }) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  if (!weeks) return <p className="text-sm text-slate-600">Pending approval counts are not available yet.</p>;
  if (!weeks.length) return <p className="text-sm text-slate-600">No weekly timesheets are awaiting your approval.</p>;

  return (
    <div className="w-full max-w-sm space-y-2.5">
      <p className="text-sm font-medium text-slate-800">{pendingWeeksLabel(weeks.length)}</p>
      {weeks.slice(0, limit).map(([item]) => (
        <article key={item.timesheetId} className="space-y-2 rounded-lg border border-slate-200 bg-white px-3 py-2.5">
          <header>
            <h3 className="text-sm font-semibold text-slate-900">{item.employee.name}</h3>
            <p className="text-xs text-slate-600">{formatWeekRange(item.weekStart)}</p>
          </header>
          <div>
            <p className="mb-1 text-xs font-medium text-slate-600">Whole-week submitted hours: {formatHours(item.timesheetTotal)}</p>
            <CategoryLegend hours={item.categoryHours ?? { project: item.timesheetTotal, training: 0, event: 0 }} className="gap-x-3 gap-y-1 text-xs" />
          </div>
          <Button size="sm" onClick={() => onReview(weeklyReviewPath(item))}>Review Timesheet</Button>
        </article>
      ))}
      {weeks.length > limit && <Button size="sm" variant="secondary" onClick={() => setLimit((value) => value + PAGE_SIZE)}>Show More</Button>}
    </div>
  );
}
