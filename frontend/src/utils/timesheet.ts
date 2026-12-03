import type {
  Allocation,
  Employee,
  EntryStatus,
  EntryType,
  Holiday,
  ISODate,
  LeaveDuration,
  LeaveRequest,
  OvertimePolicy,
  Timesheet,
  TimesheetEntry,
  TimesheetStatus,
  WorkCalendar,
} from '@/types';
import { addDays, datesInMonth, rangesOverlap, weekDates, weekday } from './date';
import { sum } from './format';

// ------------------------------------------------------------- Calendar math

export function findHoliday(calendar: WorkCalendar | undefined, date: ISODate): Holiday | undefined {
  return calendar?.holidays.find((h) => h.date === date && h.isActive !== false);
}

export function isWorkingDay(calendar: WorkCalendar | undefined, date: ISODate): boolean {
  if (!calendar) return ![0, 6].includes(weekday(date));
  return calendar.workingDays.includes(weekday(date)) && !findHoliday(calendar, date);
}

/** Daily target derived from the employee's weekly target and calendar schedule. */
export function dailyTarget(employee: Employee, calendar: WorkCalendar | undefined): number {
  const days = calendar?.workingDays.length || 5;
  return Math.round((employee.weeklyCapacity / days) * 2) / 2;
}

/** Leave hours are computed from the calendar schedule — Full = 1 day, Half = ½ day. */
export function leaveHours(employee: Employee, calendar: WorkCalendar | undefined, duration: LeaveDuration): number {
  const daily = dailyTarget(employee, calendar);
  return duration === 'full' ? daily : daily / 2;
}

/** Preview only — the server recomputes this from the employee's own schedule on save. */
export function halfDayHours(employee: Employee, calendar: WorkCalendar | undefined): number {
  return dailyTarget(employee, calendar) / 2;
}

export const ENTRY_TYPE_LABEL: Record<EntryType, string> = {
  regular: 'Regular',
  half_day: 'Half day leave',
  overtime: 'Overtime',
  leave: 'Full day leave',
  holiday: 'Holiday',
};

export interface DayExpectation {
  date: ISODate;
  working: boolean;
  holiday?: Holiday;
  leaveHours: number;
  expected: number;
}

export function dayExpectations(
  employee: Employee,
  calendar: WorkCalendar | undefined,
  leaves: LeaveRequest[],
  dates: ISODate[],
): DayExpectation[] {
  const daily = dailyTarget(employee, calendar);
  return dates.map((date) => {
    const holiday = findHoliday(calendar, date);
    const scheduled = calendar ? calendar.workingDays.includes(weekday(date)) : ![0, 6].includes(weekday(date));
    const working = scheduled && !holiday;
    const leave = leaves
      .filter((l) => l.employeeId === employee.id && l.date === date && l.status === 'approved')
      .reduce((acc, l) => acc + l.hours, 0);
    const expected = working ? Math.max(0, daily - leave) : 0;
    return { date, working, holiday, leaveHours: working ? leave : 0, expected };
  });
}

export function weekExpectations(
  employee: Employee,
  calendar: WorkCalendar | undefined,
  leaves: LeaveRequest[],
  weekStart: ISODate,
): DayExpectation[] {
  return dayExpectations(employee, calendar, leaves, weekDates(weekStart));
}

/** Total expected hours over an arbitrary list of dates — the shared basis for both the weekly and
 * monthly figures, so they can never drift apart from each other or from the per-day breakdown. */
export function expectedHoursForRange(employee: Employee, calendar: WorkCalendar | undefined, leaves: LeaveRequest[], dates: ISODate[]): number {
  return sum(dayExpectations(employee, calendar, leaves, dates).map((d) => d.expected));
}

export function expectedWeekHours(
  employee: Employee,
  calendar: WorkCalendar | undefined,
  leaves: LeaveRequest[],
  weekStart: ISODate,
): number {
  return expectedHoursForRange(employee, calendar, leaves, weekDates(weekStart));
}

/** Same as expectedWeekHours but for the whole calendar month containing `monthStart` (any date in
 * that month works) — used by the monthly view of project allocation, never for timesheet submission. */
export function expectedMonthHours(employee: Employee, calendar: WorkCalendar | undefined, leaves: LeaveRequest[], monthStart: ISODate): number {
  return expectedHoursForRange(employee, calendar, leaves, datesInMonth(monthStart));
}

// ------------------------------------------------------------ Allocation math

export function allocationsForWeek(allocations: Allocation[], employeeId: string, weekStart: ISODate): Allocation[] {
  const end = addDays(weekStart, 6);
  return allocations.filter((a) => a.employeeId === employeeId && rangesOverlap(a.startDate, a.endDate, weekStart, end));
}

export function activeAllocationsOn(allocations: Allocation[], date: ISODate): Allocation[] {
  return allocations.filter((a) => a.startDate <= date && a.endDate >= date);
}

export type AllocationHealth = 'under' | 'optimal' | 'over';

export function allocationHealth(allocated: number, capacity: number): AllocationHealth {
  if (allocated > capacity) return 'over';
  if (allocated < capacity) return 'under';
  return 'optimal';
}

// ------------------------------------------------------------- Timesheet math

export function entryTotal(entry: Pick<TimesheetEntry, 'hours'>): number {
  return sum(entry.hours);
}

export function dailyTotals(entries: Pick<TimesheetEntry, 'hours'>[]): number[] {
  return Array.from({ length: 7 }, (_, i) => sum(entries.map((e) => e.hours[i] ?? 0)));
}

export function timesheetTotal(ts: Timesheet | undefined): number {
  if (!ts) return 0;
  return sum(timesheetEntries(ts).map(entryTotal));
}

export function isEntryLocked(status: EntryStatus): boolean {
  return status === 'pending' || status === 'approved';
}

export function timesheetEntries(ts: Timesheet | undefined) {
  return [...(ts?.entries ?? []), ...(ts?.activities ?? [])];
}

type StatusEntry = Pick<TimesheetEntry, 'status'> & { activityKind?: 'project' | 'training' | 'event' };

export function deriveTimesheetStatus(ts: { entries: StatusEntry[]; activities?: StatusEntry[] } | undefined): TimesheetStatus {
  const rows = [...(ts?.entries ?? []), ...(ts?.activities ?? [])];
  const mixed = !!ts?.activities?.length || rows.some((row) => row.activityKind === 'training' || row.activityKind === 'event');
  const submitted = mixed ? rows.filter((row) => row.status !== 'draft') : [];
  const statuses = (submitted.length ? submitted : rows).map((row) => row.status);
  if (!statuses.length) return 'not_started';
  if (statuses.every((s) => s === 'draft')) return 'draft';
  if (statuses.some((s) => s === 'returned')) return 'returned';
  if (statuses.some((s) => s === 'rejected')) return 'rejected';
  if (statuses.every((s) => s === 'approved')) return 'approved';
  if (statuses.some((s) => s === 'approved')) return 'partially_approved';
  return 'submitted';
}

export function approvalProgress(ts: Timesheet | undefined): { approved: number; total: number } {
  if (!ts) return { approved: 0, total: 0 };
  const entries = timesheetEntries(ts);
  const submittedEntries = entries.filter((e) => e.status !== 'draft');
  return { approved: submittedEntries.filter((e) => e.status === 'approved').length, total: entries.length };
}

// ------------------------------------------------------------------ Overtime

export interface OvertimeBreakdown {
  total: number;
  byDay: number[];
  byProject: Record<string, number>;
  /** Which project each day's overtime is attributed to (by override, or by default) — undefined on days with no overtime. */
  byDayProject: Array<string | undefined>;
}

/**
 * Overtime = hours above the daily threshold on working days,
 * plus (if the policy applies) all hours on weekends / holidays,
 * topped up by any weekly excess beyond the weekly threshold.
 * Each day's overtime is attributed to the project with the most hours that day, unless `overrides`
 * names a different project with hours > 0 that day — that is the employee's own choice, honored as-is.
 * The weekly-excess top-up is always attributed automatically to the busiest project; it is not choosable.
 * When `acceptingProjectIds` is given, a project outside it can never receive overtime (default pick,
 * override, or weekly-excess top-up alike) — if no eligible project is left for a day, that day's excess
 * hours still count toward `total`/`byDay`, they just are not attributed to any project.
 */
export function computeOvertime(
  entries: TimesheetEntry[],
  weekStart: ISODate,
  calendar: WorkCalendar | undefined,
  policy: OvertimePolicy,
  overrides?: Record<number, string>,
  acceptingProjectIds?: Set<string>,
): OvertimeBreakdown {
  const byDay = Array(7).fill(0) as number[];
  const byDayProject = Array(7).fill(undefined) as Array<string | undefined>;
  const byProject: Record<string, number> = {};
  if (!policy.enabled) return { total: 0, byDay, byProject, byDayProject };

  const accepts = (projectId: string) => !acceptingProjectIds || acceptingProjectIds.has(projectId);
  const dates = weekDates(weekStart);
  const totals = dailyTotals(entries);
  const topProject = (dayIndex: number): string | undefined => {
    const forced = overrides?.[dayIndex];
    if (forced && accepts(forced) && entries.some((e) => e.projectId === forced && (e.hours[dayIndex] ?? 0) > 0)) return forced;
    let best: TimesheetEntry | undefined;
    for (const e of entries) {
      if (!accepts(e.projectId)) continue;
      if (!best || (e.hours[dayIndex] ?? 0) > (best.hours[dayIndex] ?? 0)) best = e;
    }
    return best?.projectId;
  };

  dates.forEach((date, i) => {
    const scheduled = calendar ? calendar.workingDays.includes(weekday(date)) : i < 5;
    const holiday = findHoliday(calendar, date);
    let ot = 0;
    if (!scheduled) ot = policy.weekendApplicable ? totals[i] : 0;
    else if (holiday) ot = policy.holidayApplicable ? totals[i] : 0;
    else ot = Math.max(0, totals[i] - policy.dailyThreshold);
    if (ot > 0) {
      byDay[i] = ot;
      const pid = topProject(i);
      byDayProject[i] = pid;
      if (pid) byProject[pid] = (byProject[pid] ?? 0) + ot;
    }
  });

  let total = sum(byDay);
  const weeklyExcess = Math.max(0, sum(totals) - policy.weeklyThreshold);
  if (weeklyExcess > total) {
    const extra = weeklyExcess - total;
    const busiest = [...entries].filter((e) => accepts(e.projectId)).sort((a, b) => entryTotal(b) - entryTotal(a))[0];
    if (busiest) byProject[busiest.projectId] = (byProject[busiest.projectId] ?? 0) + extra;
    total = weeklyExcess;
  }
  return { total, byDay, byProject, byDayProject };
}
