import { useState } from 'react';
import type { WorkProgressEmployeeRow } from '@/types/api';
import { useCurrentUser } from '@/hooks/useLookups';
import { useApiQuery } from '@/hooks/useApiQuery';
import { workProgressService } from '@/services';
import { addDays, formatDate, todayISO } from '@/utils/date';
import { formatHours } from '@/utils/format';
import { PageHeader } from '@/components/common/Misc';
import { Card } from '@/components/common/Card';
import { StatusBadge } from '@/components/common/Badge';
import { DataTable, type Column } from '@/components/tables/DataTable';
import { ErrorState, Spinner } from '@/components/common/StatusScreen';

/** Read-only: an associate's own task updates, as recorded by their manager. No upload UI here. */
export function MyWorkProgressPage() {
  const user = useCurrentUser();
  const [from] = useState(() => addDays(todayISO(), -29));
  const [to] = useState(() => todayISO());
  const query = useApiQuery(() => workProgressService.employeeProgress(user.id, { from, to }), [user.id, from, to]);

  const cols: Column<WorkProgressEmployeeRow>[] = [
    { key: 'project', header: 'Project', render: (r) => r.projectName },
    { key: 'task', header: 'Task', render: (r) => <span className="font-medium text-slate-800">{r.taskTitle}</span> },
    { key: 'date', header: 'Date', render: (r) => formatDate(r.workDate) },
    { key: 'hours', header: 'Hours', align: 'right', render: (r) => formatHours(r.hoursSpent) },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.workStatus} /> },
    { key: 'blockers', header: 'Blockers', render: (r) => r.blockers || '—' },
    { key: 'plan', header: 'Next-day plan', render: (r) => r.nextDayPlan || '—' },
  ];

  return (
    <div>
      <PageHeader title="My Work Progress" description="Task updates your manager has recorded for you." />
      <Card>
        {query.error ? (
          <ErrorState title="Unable to load your progress" message={query.error} onRetry={query.reload} />
        ) : !query.data ? (
          <div className="flex justify-center py-16">
            <Spinner label="Loading…" />
          </div>
        ) : (
          <DataTable
            columns={cols}
            rows={query.data}
            rowKey={(r) => r.id}
            emptyTitle="No work progress recorded yet"
            emptyDescription="Your manager hasn't uploaded any task updates for you."
          />
        )}
      </Card>
    </div>
  );
}
