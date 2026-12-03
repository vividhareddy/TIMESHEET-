import { useState } from 'react';
import { ChevronDown, ChevronRight, NotebookText } from 'lucide-react';
import type { TimesheetEntry } from '@/types';
import { useLookups } from '@/hooks/useLookups';
import { CategoryLegend, type ActivityHours } from './ActivityCategories';
import { Card } from '@/components/common/Card';
import { TaskSummaryList, type TaskSummaryRow } from './TaskSummaryList';

/**
 * Read-only weekly progress overview, generated entirely from the project-wise tasks the employee
 * already entered — never a second place to type the same information, and never invents content: it
 * only ever echoes what is already in `entries`.
 */
export function WeeklyProgressSummary({ entries, categories }: { entries: TimesheetEntry[]; categories?: ActivityHours }) {
  const { project } = useLookups();
  const [open, setOpen] = useState(true);
  const rows: TaskSummaryRow[] = entries.flatMap((e) => {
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
    <Card className="mt-5">
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex w-full items-center justify-between gap-2 px-5 py-4 text-left" aria-expanded={open}>
        <span>
          <span className="flex items-center gap-2 text-sm font-semibold text-slate-800">
            <NotebookText className="h-4 w-4 text-slate-400" />
            Weekly progress summary
          </span>
          <span className="mt-0.5 block text-xs text-slate-500">{categories ? 'Category hours and project tasks for this week.' : 'Automatically built from your project-wise tasks.'}</span>
        </span>
        {open ? <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" /> : <ChevronRight className="h-4 w-4 shrink-0 text-slate-400" />}
      </button>
      {open && (
        <div className="border-t border-slate-200 px-5 py-4">
          {categories && <CategoryLegend hours={categories} className="mb-4" />}
          <TaskSummaryList rows={rows} emptyMessage="Add a task for at least one project to see your weekly progress summary here." />
        </div>
      )}
    </Card>
  );
}
