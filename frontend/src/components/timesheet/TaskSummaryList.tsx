import { AlertTriangle } from 'lucide-react';
import type { WorkStatus } from '@/types';
import { formatHours, sum } from '@/utils/format';
import { StatusBadge } from '@/components/common/Badge';
import { ProjectDot } from '@/components/common/Misc';

export interface TaskSummaryRow {
  id: string;
  /** Shown only when provided, so the same list serves both "my own tasks" and "a team's tasks". */
  employeeName?: string;
  projectName: string;
  projectColor?: string;
  taskTitle: string;
  description: string;
  hoursSpent: number;
  status: WorkStatus;
  blockers: string;
}

/**
 * Read-only, pure renderer for task rows — the single shared display for task data everywhere it
 * appears (weekly summary, approval review, timesheet detail, manager/admin dashboard).
 */
export function TaskSummaryList({ rows, emptyMessage }: { rows: TaskSummaryRow[]; emptyMessage?: string }) {
  if (rows.length === 0) {
    return <p className="text-sm text-slate-500">{emptyMessage ?? 'No tasks recorded.'}</p>;
  }

  const byProject = new Map<string, TaskSummaryRow[]>();
  for (const r of rows) byProject.set(r.projectName, [...(byProject.get(r.projectName) ?? []), r]);

  return (
    <div className="space-y-4">
      {[...byProject.entries()].map(([projectName, items]) => (
        <div key={projectName}>
          <p className="mb-1.5 flex flex-wrap items-baseline gap-x-2 text-sm font-medium text-slate-800">
            <span className="flex items-center gap-2">
              <ProjectDot color={items[0]!.projectColor ?? '#94a3b8'} />
              {projectName}
            </span>
            <span className="text-xs font-normal tabular-nums text-slate-500">{formatHours(sum(items.map((i) => i.hoursSpent)))}</span>
          </p>
          <ul className="space-y-2">
            {items.map((t) => (
              <li key={t.id} className="rounded-md border border-slate-200 bg-white px-3 py-2">
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <span className="text-sm font-medium text-slate-800">
                    {t.employeeName && <span className="font-normal text-slate-500">{t.employeeName} · </span>}
                    {t.taskTitle}
                  </span>
                  <span className="flex items-center gap-2">
                    <StatusBadge status={t.status} />
                    <span className="text-xs tabular-nums text-slate-500">{formatHours(t.hoursSpent)}</span>
                  </span>
                </div>
                {t.description && <p className="mt-1 whitespace-pre-line text-sm text-slate-600">{t.description}</p>}
                {t.status === 'blocked' && t.blockers && (
                  <p className="mt-1.5 flex items-start gap-1.5 rounded bg-rose-50 px-2 py-1.5 text-xs text-rose-700">
                    <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                    {t.blockers}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
