import type { ReactNode } from 'react';
import { MessageSquare } from 'lucide-react';
import type { Timesheet } from '@/types';
import { Modal } from '@/components/common/Modal';
import { StatusBadge } from '@/components/common/Badge';
import { useAppData } from '@/context/AppDataContext';
import { useLookups } from '@/hooks/useLookups';
import { formatWeekRange } from '@/utils/date';
import { formatHours } from '@/utils/format';
import { allocationsForWeek, deriveTimesheetStatus, expectedWeekHours, timesheetEntries, timesheetTotal } from '@/utils/timesheet';
import { HoursTable } from './HoursTable';
import { ApprovalHistory } from './ApprovalHistory';
import { TaskSummaryList, type TaskSummaryRow } from './TaskSummaryList';

interface Props {
  timesheet: Timesheet | null;
  onClose: () => void;
  actions?: ReactNode;
}

export function TimesheetDetailModal({ timesheet, onClose, actions }: Props) {
  const { allocations, leaves, policy } = useAppData();
  const { employee, calendarOf, project } = useLookups();
  if (!timesheet) return null;
  const emp = employee(timesheet.employeeId);
  const cal = calendarOf(emp);
  const expected = emp ? expectedWeekHours(emp, cal, leaves, timesheet.weekStart) : 0;
  const total = timesheetTotal(timesheet);
  const allocs = allocationsForWeek(allocations, timesheet.employeeId, timesheet.weekStart);
  const taskRows: TaskSummaryRow[] = timesheet.entries.flatMap((e) => {
    const p = project(e.projectId);
    return e.tasks.map((t) => ({
      id: t.id,
      projectName: p?.name ?? e.projectId,
      projectColor: p?.color,
      taskTitle: t.title,
      description: t.description,
      hoursSpent: t.hoursSpent,
      status: t.status,
      blockers: t.blockers,
    }));
  });

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      title={`${emp?.name ?? 'Employee'} — ${formatWeekRange(timesheet.weekStart)}`}
      description={`${emp?.designation ?? ''} · ${cal?.name ?? ''}`}
      footer={actions}
    >
      <div className="grid gap-4 sm:grid-cols-4">
        {[
          ['Status', <StatusBadge key="s" status={deriveTimesheetStatus(timesheet)} />],
          ['Actual hours', formatHours(total)],
          ['Expected hours', formatHours(expected)],
          ['Variance', <span key="v" className={total > expected ? 'text-amber-700' : total < expected ? 'text-rose-600' : 'text-emerald-700'}>{total - expected > 0 ? '+' : ''}{formatHours(total - expected)}</span>],
        ].map(([label, value]) => (
          <div key={label as string} className="rounded-md border border-slate-200 px-4 py-3">
            <p className="text-xs text-slate-500">{label}</p>
            <div className="mt-1 text-base font-semibold text-slate-900">{value}</div>
          </div>
        ))}
      </div>

      <div className="mt-5">
        <HoursTable entries={timesheet.entries} weekStart={timesheet.weekStart} calendar={cal} allocations={allocs} dailyThreshold={policy.dailyThreshold} />
      </div>
      {(['training', 'event'] as const).map((kind) => {
        const rows = timesheet.activities?.filter((entry) => entry.activityKind === kind) ?? [];
        if (!rows.length) return null;
        return (
          <div key={kind} className="mt-5 space-y-2">
            <h4 className="text-sm font-semibold">{kind === 'training' ? 'Training' : 'Events'}</h4>
            <HoursTable entries={rows} weekStart={timesheet.weekStart} calendar={cal} dailyThreshold={policy.dailyThreshold} />
          </div>
        );
      })}

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <div>
          <h4 className="mb-3 text-sm font-semibold text-slate-800">Tasks & comments</h4>
          <TaskSummaryList rows={taskRows} emptyMessage="No tasks recorded for this week." />
          <div className="mt-3 space-y-2">
            {timesheetEntries(timesheet)
              .filter((e) => e.managerComment)
              .map((e) => (
                <p key={e.projectId ?? e.entryId} className="flex gap-2 rounded bg-slate-50 px-2.5 py-2 text-xs text-slate-600">
                  <MessageSquare className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" />
                  <span>
                    <span className="font-medium text-slate-700">{e.projectId !== undefined ? project(e.projectId)?.name : e.name}:</span> {e.managerComment}
                  </span>
                </p>
              ))}
          </div>
        </div>
        <div>
          <h4 className="mb-3 text-sm font-semibold text-slate-800">Approval history</h4>
          <ApprovalHistory events={timesheet.history} />
        </div>
      </div>
    </Modal>
  );
}
