/**
 * Domain rules for a timesheet's project entries, shared by every path that writes hours: the
 * employee's own save/submit and the approver's hour correction (routes/timesheets.ts). Keeping them
 * in one place means an approver can never persist hours an employee would have been refused —
 * hours on approved leave, outside the allocation, on a non-accepting project's overtime, etc.
 *
 * Pure functions with no database or config access, so they can be unit-tested directly. Each check
 * returns the first violation's message (or null); the caller turns it into an HTTP 400.
 */
import { sum } from './dates.js';
import { computeOvertime, type AllocationLike, type CalendarLike, type PolicyLike } from './workCalc.js';

export type DayEntryType = 'regular' | 'half_day' | 'overtime' | 'leave' | 'holiday';

export interface RuleEntry {
  projectId: string;
  hours: number[];
  entryTypes: DayEntryType[];
}

export interface RuleLeave {
  date: string;
  duration: 'full' | 'half';
}

/**
 * The hours a day may hold given its entry type: Half Day days carry the employee's server-computed
 * half-day value, Leave / Holiday days carry no project hours, Regular / Overtime days keep `hours`.
 */
export function hoursForEntryTypes(hours: number[], entryTypes: DayEntryType[], halfDay: number): number[] {
  return hours.map((h, i) => {
    if (entryTypes[i] === 'half_day') return halfDay;
    if (entryTypes[i] === 'leave' || entryTypes[i] === 'holiday') return 0;
    return h;
  });
}

export interface EntryRuleContext {
  /** Monday..Sunday of the timesheet's week. */
  dates: string[];
  /** The employee's allocations overlapping the week (any project). */
  allocations: Pick<AllocationLike, 'projectId' | 'startDate' | 'endDate'>[];
  projectNames: Map<string, string>;
  overtimeAccepted: Map<string, boolean>;
  allowWeekendEntry: boolean;
}

/** Per-entry rules: overtime acceptance, weekend policy, and hours only on allocated days. */
export function entryRuleViolation(entry: RuleEntry, ctx: EntryRuleContext): string | null {
  const { projectId, hours, entryTypes } = entry;
  // Re-checked on every write — a project may have stopped accepting overtime since the entry was saved.
  if (entryTypes.some((t, i) => t === 'overtime' && (hours[i] ?? 0) > 0) && !ctx.overtimeAccepted.get(projectId)) {
    return 'You are not permitted to claim overtime for this project. Please select another work type or contact your Project Manager.';
  }
  if (!ctx.allowWeekendEntry && ((hours[5] ?? 0) > 0 || (hours[6] ?? 0) > 0)) return 'Weekend entries are not allowed by your organisation.';
  const ranges = ctx.allocations.filter((a) => a.projectId === projectId);
  if (ranges.length) {
    const outside = ctx.dates.findIndex((d, i) => (hours[i] ?? 0) > 0 && !ranges.some((a) => a.startDate <= d && a.endDate >= d));
    if (outside >= 0) return `${ctx.projectNames.get(projectId) ?? 'This project'}: you are not allocated to it on ${ctx.dates[outside]}.`;
  }
  return null;
}

/** Whole-day rules over the combined daily totals: 24 h ceiling, and approved full / half-day leave. */
export function dailyRuleViolation(daily: number[], dates: string[], leaves: RuleLeave[], halfDayLeaveCap: number): string | null {
  if (daily.some((d) => d > 24)) return 'A day cannot exceed 24 hours in total.';
  const fullLeaveDay = dates.findIndex((d, i) => (daily[i] ?? 0) > 0 && leaves.some((l) => l.date === d && l.duration === 'full'));
  if (fullLeaveDay >= 0) return `You are on approved full-day leave on ${dates[fullLeaveDay]}, so no hours can be recorded that day.`;
  const halfLeaveDay = dates.findIndex((d, i) => (daily[i] ?? 0) > halfDayLeaveCap && leaves.some((l) => l.date === d && l.duration === 'half'));
  if (halfLeaveDay >= 0) return `You are on approved half-day leave on ${dates[halfLeaveDay]}, so at most ${halfDayLeaveCap}h can be recorded that day.`;
  return null;
}

export interface OvertimeRulePolicy extends PolicyLike {
  maxWeeklyOvertime: number;
  requirePreApproval: boolean;
}

/**
 * Overtime policy over the week's submitted project entries: the weekly maximum and, when required,
 * an approved pre-approval request covering each project's overtime. `preApproved` is projectId -> hours.
 */
export function overtimeRuleViolation(
  submitted: RuleEntry[],
  weekStart: string,
  calendar: CalendarLike | undefined,
  policy: OvertimeRulePolicy,
  acceptingProjectIds: Set<string>,
  preApproved: Map<string, number>,
  projectNames: Map<string, string>,
  overrides?: Record<number, string>,
): string | null {
  if (!policy.enabled) return null;
  const ot = computeOvertime(submitted, weekStart, calendar, policy, overrides, acceptingProjectIds);
  if (ot.total > policy.maxWeeklyOvertime) {
    return `This week has ${ot.total} h of overtime, above your organisation's weekly maximum of ${policy.maxWeeklyOvertime} h.`;
  }
  if (policy.requirePreApproval) {
    for (const [projectId, hours] of Object.entries(ot.byProject)) {
      if (hours > (preApproved.get(projectId) ?? 0)) {
        return `${projectNames.get(projectId) ?? 'A project'} has ${hours} h of overtime this week. Your organisation requires an approved overtime request before submitting it.`;
      }
    }
  }
  return null;
}

/** Sums approved pre-approval rows per project. */
export function preApprovedByProject(rows: Array<{ projectId: string; hours: number }>): Map<string, number> {
  const approved = new Map<string, number>();
  for (const r of rows) approved.set(r.projectId, sum([approved.get(r.projectId) ?? 0, r.hours]));
  return approved;
}
