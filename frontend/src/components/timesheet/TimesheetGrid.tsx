import { Fragment, useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, Lock, MessageSquare, NotebookPen, Pencil, Plane, Plus, Trash2 } from 'lucide-react';
import type { EntryType, TimesheetEntry, TimesheetTask } from '@/types';
import type { ManualActivityEntry, ManualActivityKind } from '@/services/timesheetService';
import type { DayExpectation } from '@/utils/timesheet';
import { dailyTotals, ENTRY_TYPE_LABEL, entryTotal, isEntryLocked } from '@/utils/timesheet';
import { DAY_SHORT, formatDate, formatShort } from '@/utils/date';
import { cn, formatHours, roundToIncrement, sum } from '@/utils/format';
import { useLookups } from '@/hooks/useLookups';
import { useToast } from '@/context/ToastContext';
import { StatusBadge } from '@/components/common/Badge';
import { ProjectDot } from '@/components/common/Misc';
import { Button } from '@/components/common/Button';
import { activityStyles, type ActivityHours } from './ActivityCategories';
import { ProjectTaskPanel } from './ProjectTaskPanel';

const ENTRY_TYPE_ORDER: EntryType[] = ['regular', 'half_day', 'leave', 'holiday', 'overtime'];
const ENTRY_TYPE_OPTIONS: Array<{ value: EntryType; label: string }> = ENTRY_TYPE_ORDER.map((value) => ({ value, label: ENTRY_TYPE_LABEL[value] }));

const defaultEntryTypes = (): EntryType[] => Array(7).fill('regular');

interface TimesheetGridProps {
  entries: TimesheetEntry[];
  activities?: {
    hours: ActivityHours;
    entries: ManualActivityEntry[];
    onAdd: (kind: ManualActivityKind) => void;
    onEdit: (entry: ManualActivityEntry) => void;
    onRemove: (id: string) => void;
    onChange: (entry: ManualActivityEntry) => void;
  };
  activitiesReadOnly?: boolean;
  onChange: (entries: TimesheetEntry[]) => void;
  days: DayExpectation[];
  showWeekend: boolean;
  allowWeekendEntry: boolean;
  dailyThreshold: number;
  increment: number;
  /** Preview hours for a day marked "Half day" — the server recomputes the authoritative value on save. */
  halfDayHours: number;
  readOnly?: boolean;
  invalidDescriptions?: Set<string>;
  /** The week's authoritative per-day overtime hours (OvertimeBreakdown.byDay from computeOvertime) —
   * shown here so the daily-total highlight always matches the overtime warning shown elsewhere. */
  overtimeByDay?: number[];
}

export function TimesheetGrid({
  entries,
  onChange,
  activities,
  activitiesReadOnly,
  days,
  showWeekend,
  allowWeekendEntry,
  dailyThreshold,
  increment,
  halfDayHours,
  readOnly,
  invalidDescriptions,
  overtimeByDay,
}: TimesheetGridProps) {
  const { project } = useLookups();
  const toast = useToast();
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const dayIdx = showWeekend ? [0, 1, 2, 3, 4, 5, 6] : [0, 1, 2, 3, 4];
  const totals = dailyTotals([...entries, ...(activities?.entries ?? [])]);
  const leaveRow = days.map((d) => d.leaveHours);
  const hasLeave = leaveRow.some((h) => h > 0);

  const toggle = (pid: string) =>
    setExpanded((s) => {
      const next = new Set(s);
      if (next.has(pid)) next.delete(pid);
      else next.add(pid);
      return next;
    });

  const update = (pid: string, patch: (e: TimesheetEntry) => TimesheetEntry) => onChange(entries.map((e) => (e.projectId === pid ? patch(e) : e)));

  const setHour = (pid: string, i: number, raw: string, commit = false) => {
    let v = raw === '' ? 0 : Number(raw);
    if (!Number.isFinite(v) || v < 0) v = 0;
    if (v > 24) v = 24;
    if (commit) v = roundToIncrement(v, increment);
    update(pid, (e) => {
      const hours = [...e.hours];
      hours[i] = v;
      return { ...e, hours };
    });
  };

  const setTasks = (pid: string, tasks: TimesheetTask[]) => update(pid, (e) => ({ ...e, tasks }));

  const setType = (pid: string, i: number, type: EntryType) => {
    // Checked immediately, per project, before the selection is ever applied — the server re-checks
    // the same rule on save/submit, since this project's setting could change in the meantime.
    if (type === 'overtime' && !project(pid)?.overtimeAccepted) {
      toast.error('Overtime not permitted', 'You are not permitted to claim overtime for this project. Please select another work type or contact your Project Manager.');
      return; // state is left untouched, so the dropdown shows the previous value again
    }
    update(pid, (e) => {
      const entryTypes = [...(e.entryTypes?.length === 7 ? e.entryTypes : defaultEntryTypes())];
      entryTypes[i] = type;
      const hours = [...e.hours];
      if (type === 'half_day') hours[i] = halfDayHours; // preview only; server is authoritative
      else if (type === 'leave' || type === 'holiday') hours[i] = 0; // tracked separately; no project hours that day
      // Tasks only exist on regular/overtime days — switching a day away drops that day's tasks.
      const tasks = type === 'regular' || type === 'overtime' ? e.tasks : e.tasks.filter((t) => t.day !== i);
      return { ...e, entryTypes, hours, tasks };
    });
  };

  const dailyCells = (
    e: TimesheetEntry | ManualActivityEntry,
    label: string | undefined,
    locked: boolean,
    changeHour: (i: number, raw: string, commit?: boolean) => void,
    changeType: (i: number, type: EntryType) => void,
    manual = false,
  ) => dayIdx.map((i) => {
    const d = days[i];
    const weekend = i > 4;
    const disabled = locked || (weekend && !allowWeekendEntry);
    const value = e.hours[i] ?? 0;
    const type = e.entryTypes?.[i] ?? 'regular';
    const hoursDisabled = disabled || type === 'half_day' || type === 'leave' || type === 'holiday';
    return (
      <td key={i} className={cn('px-1.5 py-2.5 text-center', (weekend || d.holiday) && 'bg-slate-50')}>
        <input
          type="number"
          inputMode="decimal"
          min={0}
          max={24}
          step={increment}
          disabled={hoursDisabled}
          aria-label={`${label} ${DAY_SHORT[i]} hours`}
          value={value === 0 ? '' : value}
          placeholder="0"
          onChange={(ev) => changeHour(i, ev.target.value)}
          onBlur={(ev) => changeHour(i, ev.target.value, true)}
          className={cn(
            'no-spin h-9 w-full min-w-[52px] max-w-[68px] rounded-md border text-center text-sm tabular-nums transition-colors focus:outline-none focus:ring-2',
            hoursDisabled
              ? 'cursor-not-allowed border-transparent bg-transparent text-slate-600'
              : 'border-slate-300 bg-white text-slate-800 focus:border-brand-500 focus:ring-brand-500/20',
            !hoursDisabled && value % increment !== 0 && 'border-amber-400',
          )}
        />
        <select
          disabled={disabled}
          aria-label={`${label} ${DAY_SHORT[i]} entry type`}
          value={type}
          onChange={(ev) => changeType(i, ev.target.value as EntryType)}
          className={cn(
            'no-spin mt-1 h-6 w-full min-w-[52px] max-w-[68px] rounded border bg-white text-center text-[10px] text-slate-500 transition-colors focus:outline-none focus:ring-1 focus:ring-brand-500/20',
            disabled ? 'cursor-not-allowed border-transparent bg-transparent' : 'border-slate-200',
            type !== 'regular' && 'font-medium text-brand-700',
          )}
        >
          {ENTRY_TYPE_OPTIONS.filter((o) => !manual || o.value !== 'overtime').map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </td>
    );
  });

  const colCount = dayIdx.length + 3;

  const activityHeading = (kind: keyof ActivityHours) => {
    if (!activities) return null;
    const { label, icon: Icon, heading, button } = activityStyles[kind];
    return (
      <tr>
        <th colSpan={colCount} className={cn('timesheet-category-heading px-4 py-2.5 text-left', heading)} data-activity-kind={kind}>
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 font-semibold">
              <Icon className="h-4 w-4" aria-hidden="true" />
              {label}
              <span className="timesheet-category-hours rounded-full bg-white/80 px-2 py-0.5 text-xs tabular-nums">{formatHours(activities.hours[kind])}</span>
            </div>
            {kind !== 'project' && (
              <Button size="sm" variant="secondary" icon={Plus} className={cn("timesheet-category-add", button)} disabled={activitiesReadOnly} onClick={() => activities.onAdd(kind)}>
                {kind === 'training' ? 'Add Training' : 'Add Event'}
              </Button>
            )}
          </div>
        </th>
      </tr>
    );
  };

  return (
    <div className="relative overflow-x-auto">
      <table className="w-full min-w-[760px] text-sm">
        <thead>
          <tr className="border-b border-slate-200 bg-slate-50/80 text-xs text-slate-500">
            <th className="w-[230px] px-4 py-2.5 text-left font-semibold uppercase tracking-wide">{activities ? 'Work Activity' : 'Project'}</th>
            {dayIdx.map((i) => {
              const d = days[i];
              const weekend = i > 4;
              return (
                <th key={i} className={cn('px-1.5 py-2 text-center', (weekend || d.holiday) && 'bg-slate-100/80', d.leaveHours > 0 && 'bg-teal-50/70')}>
                  <div className="font-semibold uppercase tracking-wide text-slate-600">{DAY_SHORT[i]}</div>
                  <div className="text-[11px] font-normal text-slate-400">{formatShort(d.date)}</div>
                  {d.holiday && (
                    <div className="mx-auto mt-1 max-w-[84px] truncate rounded bg-amber-100 px-1 text-[10px] font-medium text-amber-800" title={d.holiday.name}>
                      {d.holiday.name}
                    </div>
                  )}
                  {d.leaveHours > 0 && (
                    <div className="mx-auto mt-1 w-fit rounded bg-teal-100 px-1 text-[10px] font-medium text-teal-800">Leave {formatHours(d.leaveHours)}</div>
                  )}
                </th>
              );
            })}
            <th className="px-3 py-2.5 text-right font-semibold uppercase tracking-wide">Total</th>
            <th className="px-3 py-2.5 text-left font-semibold uppercase tracking-wide">Status</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {activityHeading('project')}
          {entries.map((e) => {
            const p = project(e.projectId);
            const locked = readOnly || isEntryLocked(e.status);
            const isOpen = expanded.has(e.projectId) || invalidDescriptions?.has(e.projectId);
            const total = entryTotal(e);
            const taskCount = e.tasks.length;
            const blockedCount = e.tasks.filter((t) => t.status === 'blocked').length;
            return (
              <Fragment key={e.projectId}>
                <tr className={cn(locked && 'bg-slate-50/60')}>
                  <td className="px-4 py-3">
                    <button onClick={() => toggle(e.projectId)} className="flex w-full items-start gap-2 text-left" aria-expanded={!!isOpen}>
                      {isOpen ? <ChevronDown className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" /> : <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" />}
                      <span className="min-w-0">
                        <span className="flex items-center gap-2 font-medium text-slate-800">
                          <ProjectDot color={p?.color ?? '#94a3b8'} />
                          <span className="truncate">{p?.name ?? e.projectId}</span>
                          {locked && <Lock className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-label="Locked" />}
                        </span>
                        <span
                          className={cn(
                            'mt-1 inline-flex w-fit items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium',
                            taskCount > 0
                              ? 'bg-slate-100 text-slate-600'
                              : invalidDescriptions?.has(e.projectId)
                                ? 'bg-rose-50 text-rose-600'
                                : 'bg-brand-50 text-brand-700',
                          )}
                        >
                          <NotebookPen className="h-3 w-3" />
                          {taskCount > 0 ? `${taskCount} task${taskCount === 1 ? '' : 's'}${blockedCount ? ` · ${blockedCount} blocked` : ''}` : 'Add tasks'}
                          {e.managerComment && <MessageSquare className="ml-1 h-3 w-3 text-violet-500" aria-label="Manager comment" />}
                        </span>
                        {p && (
                          <span className="mt-1 block text-[11px] text-slate-400">
                            {formatDate(p.startDate)} – {formatDate(p.endDate)}
                          </span>
                        )}
                      </span>
                    </button>
                  </td>
                  {dailyCells(e, p?.name, locked, (i, value, commit) => setHour(e.projectId, i, value, commit), (i, type) => setType(e.projectId, i, type))}
                  <td className="px-3 py-2.5 text-right tabular-nums">
                    <div className="font-semibold text-slate-800">{formatHours(total)}</div>
                  </td>
                  <td className="px-3 py-2.5">
                    <StatusBadge status={e.status} />
                  </td>
                </tr>
                {isOpen && (
                  <tr className="bg-slate-50/60">
                    <td colSpan={colCount} className="px-4 pb-4 pt-1">
                      <div className="ml-6 grid gap-3 lg:grid-cols-[1fr_280px]">
                        <div>
                          <p className="mb-2 text-xs font-medium text-slate-600">Tasks for {p?.name}</p>
                          <ProjectTaskPanel
                            tasks={e.tasks}
                            entryTypes={e.entryTypes?.length === 7 ? e.entryTypes : defaultEntryTypes()}
                            dayIdx={dayIdx}
                            days={days}
                            locked={locked}
                            invalid={invalidDescriptions?.has(e.projectId)}
                            onChange={(tasks) => setTasks(e.projectId, tasks)}
                          />
                        </div>
                        {e.managerComment && (
                          <div className="h-fit rounded-md border border-violet-200 bg-violet-50 px-3 py-2 text-sm text-violet-800">
                            <p className="flex items-center gap-1.5 text-xs font-semibold">
                              <MessageSquare className="h-3.5 w-3.5" /> Manager comment
                            </p>
                            <p className="mt-1">{e.managerComment}</p>
                          </div>
                        )}
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}

          {activities && (['training', 'event'] as const).map((kind) => (
            <Fragment key={kind}>
              {activityHeading(kind)}
              {activities.entries.filter((entry) => entry.activityKind === kind).map((entry) => {
                const locked = !!activitiesReadOnly || isEntryLocked(entry.status);
                return (
                  <tr key={entry.entryId} className={cn(locked && 'bg-slate-50/60')}>
                    <td className="px-4 py-3">
                      <div className="font-medium text-slate-800">{entry.name}</div>
                      {entry.activityKind === 'training' && <div className="text-xs text-slate-500">{entry.trainingSource === 'company_lms' ? 'Company LMS' : 'Other Required Training'}</div>}
                      <div className="max-w-[210px] truncate text-xs text-slate-500" title={entry.description}>{entry.description}</div>
                      {!locked && (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          <Button size="sm" variant="ghost" icon={Pencil} className="h-7 px-2" onClick={() => activities.onEdit(entry)}>Edit</Button>
                          {entry.status === 'draft' && (
                            <Button size="sm" variant="ghost" icon={Trash2} className="h-7 px-2 text-rose-700 hover:bg-rose-50 hover:text-rose-800" onClick={() => activities.onRemove(entry.entryId)}>Remove</Button>
                          )}
                        </div>
                      )}
                    </td>
                    {dailyCells(entry, entry.name, locked, (i, raw, commit) => {
                      const hours = [...entry.hours];
                      const value = Math.max(0, Math.min(24, Number(raw) || 0));
                      hours[i] = commit ? roundToIncrement(value, increment) : value;
                      activities.onChange({ ...entry, hours });
                    }, (i, type) => {
                      const hours = [...entry.hours];
                      const entryTypes = [...entry.entryTypes];
                      entryTypes[i] = type;
                      if (type !== 'regular') hours[i] = type === 'half_day' ? halfDayHours : 0;
                      activities.onChange({ ...entry, hours, entryTypes });
                    }, true)}
                    <td className="px-3 py-2.5 text-right font-semibold tabular-nums text-slate-800">{formatHours(entryTotal(entry))}</td>
                    <td className="px-3 py-2.5"><StatusBadge status={entry.status} /></td>
                  </tr>
                );
              })}
            </Fragment>
          ))}
          {hasLeave && (
            <tr className="bg-teal-50/40 text-teal-800">
              <td className="px-4 py-2.5">
                <span className="flex items-center gap-2 pl-6 font-medium">
                  <Plane className="h-3.5 w-3.5" /> Approved leave
                </span>
              </td>
              {dayIdx.map((i) => (
                <td key={i} className="px-1.5 py-2.5 text-center tabular-nums">
                  {leaveRow[i] ? formatHours(leaveRow[i], false) : <span className="text-teal-300">–</span>}
                </td>
              ))}
              <td className="px-3 py-2.5 text-right font-semibold tabular-nums">{formatHours(sum(leaveRow))}</td>
              <td className="px-3 py-2.5 text-xs">From calendar</td>
            </tr>
          )}
        </tbody>
        <tfoot className="border-t-2 border-slate-200 bg-slate-50 text-sm">
          <tr>
            <td className="px-4 py-2.5 font-semibold text-slate-800">Daily total</td>
            {dayIdx.map((i) => {
              const ot = overtimeByDay ? overtimeByDay[i] ?? 0 : totals[i] > (days[i].working ? dailyThreshold : 0) ? totals[i] - dailyThreshold : 0;
              const over = ot > 0;
              return (
                <td key={i} className="px-1.5 py-2.5 text-center">
                  <span
                    className={cn('inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-semibold tabular-nums', over ? 'bg-amber-100 text-amber-800' : 'text-slate-800')}
                    title={over ? `${formatHours(ot)} flagged for overtime processing` : undefined}
                  >
                    {over && <AlertTriangle className="h-3 w-3" />}
                    {formatHours(totals[i], false)}
                  </span>
                  {over && <div className="mt-0.5 text-[10px] font-medium text-amber-700">+{formatHours(ot, false)} OT</div>}
                </td>
              );
            })}
            <td className="px-3 py-2.5 text-right text-base font-semibold tabular-nums text-slate-900">{formatHours(sum(totals))}</td>
            <td />
          </tr>
          <tr className="text-xs text-slate-500">
            <td className="px-4 pb-3">Expected (calendar)</td>
            {dayIdx.map((i) => (
              <td key={i} className="px-1.5 pb-3 text-center tabular-nums">
                {formatHours(days[i].expected, false)}
              </td>
            ))}
            <td className="px-3 pb-3 text-right tabular-nums">{formatHours(sum(days.map((d) => d.expected)))}</td>
            <td />
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
