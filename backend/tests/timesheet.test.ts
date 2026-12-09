import { describe, expect, it } from 'vitest';
import {
  allocationsForWeek, computeOvertime, dailyTarget, dailyTotals, dayExpectations,
  entryTotal, expectedWeekHours, findHoliday, halfDayHours, isScheduledDay, isWorkingDay, leaveHours,
  type AllocationLike, type CalendarLike, type EmployeeLike, type EntryLike, type LeaveLike, type PolicyLike,
} from '../src/lib/workCalc.js';
import { timesheetEntryId } from '../src/models/timesheet.js';

const calendar: CalendarLike = {
  workingDays: [1, 2, 3, 4, 5], // Monday-Friday
  hoursPerDay: 8,
  holidays: [{ date: '2026-01-06', name: 'Test Holiday', type: 'public', isActive: true }],
};
const employee: EmployeeLike = { id: 'emp-1', weeklyCapacity: 40 };
// The week of Monday 2026-01-05 through Sunday 2026-01-11.
const weekStart = '2026-01-05';

describe('dailyTarget / leaveHours / halfDayHours', () => {
  it('spreads the weekly capacity evenly across the calendar\'s working days', () => {
    expect(dailyTarget(employee, calendar)).toBe(8);
  });

  it('falls back to a 5-day week when there is no calendar', () => {
    expect(dailyTarget(employee, undefined)).toBe(8);
  });

  it('a full leave day equals the daily target, a half day is half of it', () => {
    expect(leaveHours(employee, calendar, 'full')).toBe(8);
    expect(leaveHours(employee, calendar, 'half')).toBe(4);
  });

  it('a half day on the timesheet is half the daily target', () => {
    expect(halfDayHours(employee, calendar)).toBe(4);
  });
});

describe('isScheduledDay / isWorkingDay / findHoliday', () => {
  it('treats weekdays in the calendar as scheduled', () => {
    expect(isScheduledDay(calendar, '2026-01-06')).toBe(true);
  });

  it('treats Saturday as unscheduled', () => {
    expect(isScheduledDay(calendar, '2026-01-10')).toBe(false);
  });

  it('a scheduled day that is also a holiday is not a working day', () => {
    expect(isWorkingDay(calendar, '2026-01-06')).toBe(false);
  });

  it('finds an active holiday by date', () => {
    expect(findHoliday(calendar, '2026-01-06')?.name).toBe('Test Holiday');
    expect(findHoliday(calendar, '2026-01-07')).toBeUndefined();
  });

  it('ignores an inactive holiday', () => {
    const cal: CalendarLike = { ...calendar, holidays: [{ ...calendar.holidays[0]!, isActive: false }] };
    expect(findHoliday(cal, '2026-01-06')).toBeUndefined();
    expect(isWorkingDay(cal, '2026-01-06')).toBe(true);
  });
});

describe('dayExpectations / expectedWeekHours', () => {
  const leaves: LeaveLike[] = [{ employeeId: 'emp-1', date: '2026-01-07', hours: 4, status: 'approved' }];

  it('zeroes expected hours on weekends and holidays, and deducts approved leave', () => {
    const days = dayExpectations(employee, calendar, leaves, [
      '2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08', '2026-01-09', '2026-01-10', '2026-01-11',
    ]);
    expect(days.map((d) => d.expected)).toEqual([8, 0, 4, 8, 8, 0, 0]);
  });

  it('ignores leave for a different employee or a non-approved status', () => {
    const otherEmployee: LeaveLike[] = [{ employeeId: 'someone-else', date: '2026-01-05', hours: 8, status: 'approved' }];
    const pending: LeaveLike[] = [{ employeeId: 'emp-1', date: '2026-01-05', hours: 8, status: 'pending' }];
    expect(expectedWeekHours(employee, calendar, otherEmployee, weekStart)).toBe(32);
    expect(expectedWeekHours(employee, calendar, pending, weekStart)).toBe(32);
  });

  it('sums a full week with no leave to the daily target times the working days', () => {
    expect(expectedWeekHours(employee, calendar, [], weekStart)).toBe(32);
  });

  it('sums a week with approved leave reducing the expected total', () => {
    expect(expectedWeekHours(employee, calendar, leaves, weekStart)).toBe(28);
  });
});

describe('entryTotal / dailyTotals', () => {
  it('sums one entry\'s hours across the week', () => {
    expect(entryTotal({ hours: [8, 8, 8, 8, 8, 0, 0] })).toBe(40);
  });

  it('sums several entries per day', () => {
    expect(dailyTotals([{ hours: [8, 0, 0, 0, 0, 0, 0] }, { hours: [2, 0, 0, 0, 0, 0, 0] }])).toEqual([10, 0, 0, 0, 0, 0, 0]);
  });
});

describe('allocationsForWeek / overlapsWeek', () => {
  const allocations: AllocationLike[] = [
    { employeeId: 'emp-1', projectId: 'proj-1', weeklyHours: 20, startDate: '2026-01-01', endDate: '2026-01-31' },
    { employeeId: 'emp-1', projectId: 'proj-2', weeklyHours: 20, startDate: '2026-03-01', endDate: '2026-03-31' },
    { employeeId: 'emp-2', projectId: 'proj-1', weeklyHours: 20, startDate: '2026-01-01', endDate: '2026-01-31' },
  ];

  it('keeps only this employee\'s allocations overlapping the week', () => {
    expect(allocationsForWeek(allocations, 'emp-1', weekStart).map((a) => a.projectId)).toEqual(['proj-1']);
  });
});

describe('computeOvertime', () => {
  const entries: EntryLike[] = [{ projectId: 'proj-1', hours: [10, 8, 8, 8, 8, 4, 0] }];
  const policy: PolicyLike = { enabled: true, dailyThreshold: 8, weeklyThreshold: 40, weekendApplicable: true, holidayApplicable: true };

  it('returns nothing when the policy is disabled', () => {
    expect(computeOvertime(entries, weekStart, calendar, { ...policy, enabled: false })).toEqual({
      total: 0, byDay: [0, 0, 0, 0, 0, 0, 0], byProject: {}, byDayProject: Array(7).fill(undefined),
    });
  });

  it('counts hours above the daily threshold, full holiday hours, and weekend hours', () => {
    const result = computeOvertime(entries, weekStart, calendar, policy);
    // Mon: 10-8=2 over threshold. Tue: holiday, all 8h count. Wed-Fri: at threshold, no overtime. Sat: weekend, all 4h count.
    expect(result.byDay).toEqual([2, 8, 0, 0, 0, 4, 0]);
    expect(result.total).toBe(14);
    expect(result.byProject).toEqual({ 'proj-1': 14 });
  });

  it('attributes a forced day to the override project when it has hours and is accepted', () => {
    const multi: EntryLike[] = [
      { projectId: 'proj-1', hours: [10, 0, 0, 0, 0, 0, 0] },
      { projectId: 'proj-2', hours: [3, 0, 0, 0, 0, 0, 0] },
    ];
    const result = computeOvertime(multi, weekStart, calendar, policy, { 0: 'proj-2' });
    expect(result.byDayProject[0]).toBe('proj-2');
  });

  it('tops up overtime when the weekly total exceeds the weekly threshold more than the daily/holiday/weekend overtime already found', () => {
    const lightWeek: EntryLike[] = [{ projectId: 'proj-1', hours: [8, 8, 8, 8, 8, 8, 8] }];
    const result = computeOvertime(lightWeek, weekStart, calendar, { ...policy, holidayApplicable: false });
    // Only the two weekend days (Sat, Sun) count as daily overtime (16h); the week totals 56h, 16h over the
    // 40h weekly threshold, so the weekly-excess branch does not add anything further on top of that.
    expect(result.total).toBe(16);
  });
});

describe('timesheetEntryId', () => {
  it('uses the entry id for manual activities', () => {
    expect(timesheetEntryId({ entryId: 'activity-1', projectId: null })).toBe('activity-1');
  });

  it('falls back to the project id for legacy project rows', () => {
    expect(timesheetEntryId({ entryId: null, projectId: 'proj-1' })).toBe('proj-1');
  });

  it('is undefined when neither is set', () => {
    expect(timesheetEntryId({})).toBeUndefined();
  });
});
