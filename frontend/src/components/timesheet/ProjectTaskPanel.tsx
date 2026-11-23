import { useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, Plus, Trash2 } from 'lucide-react';
import type { EntryType, TimesheetTask, WorkStatus } from '@/types';
import type { DayExpectation } from '@/utils/timesheet';
import { DAY_SHORT, formatShort } from '@/utils/date';
import { cn, formatHours, sum } from '@/utils/format';

const STATUS_OPTIONS: Array<{ value: WorkStatus; label: string }> = [
  { value: 'not_started', label: 'Not Started' },
  { value: 'in_progress', label: 'In Progress' },
  { value: 'completed', label: 'Completed' },
  { value: 'blocked', label: 'Blocked' },
];

const MAX_DESCRIPTION = 2000;

const newTask = (day: number): TimesheetTask => ({
  id: crypto.randomUUID(),
  day,
  title: '',
  description: '',
  hoursSpent: 0,
  status: 'not_started',
  blockers: '',
});

interface ProjectTaskPanelProps {
  tasks: TimesheetTask[];
  /** This project's 7-day entry types — only regular/overtime days accept tasks. */
  entryTypes: EntryType[];
  dayIdx: number[];
  days: DayExpectation[];
  locked: boolean;
  /** Highlights missing task descriptions (set when the week failed submission validation). */
  invalid?: boolean;
  onChange: (tasks: TimesheetTask[]) => void;
}

/**
 * Numbered, per-day task editor for one project: a day tab selector, add/edit/delete/expand-collapse
 * task cards, and a daily total. Tasks are the sole source of a day's hours and of progress reporting.
 */
export function ProjectTaskPanel({ tasks, entryTypes, dayIdx, days, locked, invalid, onChange }: ProjectTaskPanelProps) {
  const allowedDays = dayIdx.filter((i) => entryTypes[i] === 'regular' || entryTypes[i] === 'overtime');
  const [selectedDay, setSelectedDay] = useState(() => allowedDays[0] ?? dayIdx[0] ?? 0);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(tasks.map((t) => t.id)));
  const day = allowedDays.includes(selectedDay) ? selectedDay : (allowedDays[0] ?? dayIdx[0] ?? 0);

  if (allowedDays.length === 0) {
    return <p className="text-sm text-slate-500">No regular or overtime days this week — tasks aren&rsquo;t recorded on half-day, leave or holiday days.</p>;
  }

  const dayTasks = tasks.filter((t) => t.day === day);
  const dayTotal = sum(dayTasks.map((t) => t.hoursSpent));

  const update = (id: string, patch: Partial<TimesheetTask>) => onChange(tasks.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  const remove = (id: string) => onChange(tasks.filter((t) => t.id !== id));
  const add = () => {
    const t = newTask(day);
    setExpanded((s) => new Set(s).add(t.id));
    onChange([...tasks, t]);
  };
  const toggle = (id: string) =>
    setExpanded((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div>
      <div className="mb-3 flex flex-wrap gap-1.5">
        {allowedDays.map((i) => {
          const count = tasks.filter((t) => t.day === i).length;
          return (
            <button
              key={i}
              type="button"
              onClick={() => setSelectedDay(i)}
              className={cn(
                'rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
                day === i ? 'border-brand-500 bg-brand-50 text-brand-700' : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50',
              )}
            >
              {DAY_SHORT[i]} {formatShort(days[i]!.date)}
              {count > 0 && <span className="ml-1 tabular-nums text-slate-400">({count})</span>}
            </button>
          );
        })}
      </div>

      {dayTasks.length === 0 ? (
        <p className="mb-3 text-sm text-slate-500">No tasks logged for {DAY_SHORT[day]} yet.</p>
      ) : (
        <ul className="mb-3 space-y-2">
          {dayTasks.map((t, idx) => {
            const isOpen = expanded.has(t.id);
            return (
              <li key={t.id} className="rounded-md border border-slate-200 bg-white">
                <button type="button" onClick={() => toggle(t.id)} className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left">
                  <span className="flex min-w-0 items-center gap-2">
                    {isOpen ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />}
                    <span className="shrink-0 text-xs tabular-nums text-slate-400">{idx + 1}.</span>
                    <span className="truncate text-sm font-medium text-slate-800">{t.title || 'Untitled task'}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2 text-xs text-slate-500">
                    {t.status === 'blocked' && <AlertTriangle className="h-3.5 w-3.5 text-rose-500" aria-label="Blocked" />}
                    <span className="hidden sm:inline">{STATUS_OPTIONS.find((o) => o.value === t.status)?.label}</span>
                    <span className="tabular-nums">{formatHours(t.hoursSpent)}</span>
                  </span>
                </button>
                {isOpen && (
                  <div className="space-y-2.5 border-t border-slate-100 px-3 py-3">
                    <div>
                      <label className="mb-1 block text-xs font-medium text-slate-600">
                        Task / activity
                        <span className="ml-0.5 text-rose-500">*</span>
                      </label>
                      <input
                        type="text"
                        disabled={locked}
                        value={t.title}
                        maxLength={200}
                        placeholder="e.g. Sprint planning, API integration, bug fixes…"
                        onChange={(ev) => update(t.id, { title: ev.target.value })}
                        className="block w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-800 placeholder:text-slate-400 focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500/20 disabled:bg-slate-100 disabled:text-slate-600"
                      />
                    </div>
                    <div>
                      <div className="mb-1 flex items-center justify-between">
                        <label className="block text-xs font-medium text-slate-600">
                          Work description
                          {invalid && <span className="ml-0.5 text-rose-500">*</span>}
                        </label>
                        <span className="text-[11px] text-slate-400">
                          {t.description.length}/{MAX_DESCRIPTION}
                        </span>
                      </div>
                      <textarea
                        rows={2}
                        disabled={locked}
                        value={t.description}
                        maxLength={MAX_DESCRIPTION}
                        placeholder="Describe the work done, deliverables or progress for this task…"
                        onChange={(ev) => update(t.id, { description: ev.target.value })}
                        className={cn(
                          'block w-full rounded-md border bg-white px-3 py-1.5 text-sm text-slate-800 placeholder:text-slate-400 focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500/20 disabled:bg-slate-100 disabled:text-slate-600',
                          invalid && !t.description.trim() ? 'border-rose-400' : 'border-slate-300',
                        )}
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-2.5">
                      <div>
                        <label className="mb-1 block text-xs font-medium text-slate-600">Hours spent</label>
                        <input
                          type="number"
                          inputMode="decimal"
                          min={0}
                          max={24}
                          step={0.25}
                          disabled={locked}
                          value={t.hoursSpent || ''}
                          placeholder="0"
                          onChange={(ev) => {
                            let v = Number(ev.target.value);
                            if (!Number.isFinite(v) || v < 0) v = 0;
                            if (v > 24) v = 24;
                            update(t.id, { hoursSpent: v });
                          }}
                          className="no-spin block w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm tabular-nums text-slate-800 focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500/20 disabled:bg-slate-100 disabled:text-slate-600"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-xs font-medium text-slate-600">Status</label>
                        <select
                          disabled={locked}
                          value={t.status}
                          onChange={(ev) => update(t.id, { status: ev.target.value as WorkStatus })}
                          className="block w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-800 focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500/20 disabled:bg-slate-100 disabled:text-slate-600"
                        >
                          {STATUS_OPTIONS.map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                    {t.status === 'blocked' && (
                      <div>
                        <label className="mb-1 flex items-center gap-1 text-xs font-medium text-rose-600">
                          <AlertTriangle className="h-3 w-3" /> Blocker details
                        </label>
                        <textarea
                          rows={2}
                          disabled={locked}
                          value={t.blockers}
                          maxLength={2000}
                          placeholder="What is blocking this task?"
                          onChange={(ev) => update(t.id, { blockers: ev.target.value })}
                          className="block w-full rounded-md border border-rose-300 bg-rose-50/40 px-3 py-1.5 text-sm text-slate-800 placeholder:text-slate-400 focus:border-rose-500 focus:outline-none focus:ring-2 focus:ring-rose-500/20 disabled:bg-slate-100 disabled:text-slate-600"
                        />
                      </div>
                    )}
                    {!locked && (
                      <div className="flex justify-end">
                        <button type="button" onClick={() => remove(t.id)} className="flex items-center gap-1 text-xs font-medium text-rose-600 hover:text-rose-700">
                          <Trash2 className="h-3.5 w-3.5" /> Delete task
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {!locked && (
        <button
          type="button"
          onClick={add}
          className="flex items-center gap-1.5 rounded-md border border-dashed border-slate-300 px-3 py-1.5 text-xs font-medium text-brand-700 hover:border-brand-400 hover:bg-brand-50"
        >
          <Plus className="h-3.5 w-3.5" /> Add another task
        </button>
      )}

      <p className="mt-2.5 text-xs text-slate-500">
        Total for {DAY_SHORT[day]} {formatShort(days[day]!.date)}: <span className="font-semibold text-slate-700">{formatHours(dayTotal)}</span>
      </p>
    </div>
  );
}
