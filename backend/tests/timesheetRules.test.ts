import { describe, expect, it } from 'vitest';
import {
  dailyRuleViolation, entryRuleViolation, hoursForEntryTypes, overtimeRuleViolation, preApprovedByProject,
  type DayEntryType, type EntryRuleContext, type OvertimeRulePolicy,
} from '../src/lib/timesheetRules.js';
import { weekDates } from '../src/lib/dates.js';

const WEEK = '2026-11-30'; // Monday
const dates = weekDates(WEEK);
const regular = Array(7).fill('regular') as DayEntryType[];
const mondayToFriday = { workingDays: [1, 2, 3, 4, 5], hoursPerDay: 8, holidays: [] };

const ctx = (over: Partial<EntryRuleContext> = {}): EntryRuleContext => ({
  dates,
  allocations: [{ projectId: 'p1', startDate: '2026-11-01', endDate: '2026-12-31' }],
  projectNames: new Map([['p1', 'Apollo']]),
  overtimeAccepted: new Map([['p1', false]]),
  allowWeekendEntry: false,
  ...over,
});

describe('hoursForEntryTypes', () => {
  it('forces half-day to the server value and zeroes leave/holiday days', () => {
    const types: DayEntryType[] = ['regular', 'half_day', 'leave', 'holiday', 'overtime', 'regular', 'regular'];
    expect(hoursForEntryTypes([8, 7, 8, 8, 10, 0, 0], types, 4)).toEqual([8, 4, 0, 0, 10, 0, 0]);
  });
});

describe('entryRuleViolation', () => {
  it('accepts hours inside the allocation on weekdays', () => {
    expect(entryRuleViolation({ projectId: 'p1', hours: [8, 8, 8, 8, 8, 0, 0], entryTypes: regular }, ctx())).toBeNull();
  });

  it('rejects overtime on a project that does not accept it', () => {
    const types = [...regular]; types[0] = 'overtime';
    expect(entryRuleViolation({ projectId: 'p1', hours: [10, 0, 0, 0, 0, 0, 0], entryTypes: types }, ctx())).toMatch(/not permitted to claim overtime/);
  });

  it('allows overtime once the project accepts it', () => {
    const types = [...regular]; types[0] = 'overtime';
    expect(entryRuleViolation({ projectId: 'p1', hours: [10, 0, 0, 0, 0, 0, 0], entryTypes: types }, ctx({ overtimeAccepted: new Map([['p1', true]]) }))).toBeNull();
  });

  it('rejects weekend hours when the organisation disallows them', () => {
    expect(entryRuleViolation({ projectId: 'p1', hours: [0, 0, 0, 0, 0, 4, 0], entryTypes: regular }, ctx())).toMatch(/Weekend/);
  });

  it('rejects hours on a day outside the allocation', () => {
    const c = ctx({ allocations: [{ projectId: 'p1', startDate: '2026-11-01', endDate: '2026-12-02' }] }); // ends Wednesday
    expect(entryRuleViolation({ projectId: 'p1', hours: [8, 8, 8, 8, 0, 0, 0], entryTypes: regular }, c)).toBe('Apollo: you are not allocated to it on 2026-12-03.');
  });
});

describe('dailyRuleViolation', () => {
  it('rejects a day over 24 hours', () => {
    expect(dailyRuleViolation([25, 0, 0, 0, 0, 0, 0], dates, [], 4)).toMatch(/24 hours/);
  });

  it('rejects any hours on an approved full-day leave', () => {
    expect(dailyRuleViolation([0, 1, 0, 0, 0, 0, 0], dates, [{ date: dates[1]!, duration: 'full' }], 4)).toMatch(/full-day leave on 2026-12-01/);
  });

  it('caps hours on an approved half-day leave', () => {
    const leaves = [{ date: dates[2]!, duration: 'half' as const }];
    expect(dailyRuleViolation([0, 0, 4, 0, 0, 0, 0], dates, leaves, 4)).toBeNull();
    expect(dailyRuleViolation([0, 0, 5, 0, 0, 0, 0], dates, leaves, 4)).toMatch(/at most 4h/);
  });
});

describe('overtimeRuleViolation', () => {
  const policy: OvertimeRulePolicy = {
    enabled: true, dailyThreshold: 8, weeklyThreshold: 40, weekendApplicable: true, holidayApplicable: true,
    maxWeeklyOvertime: 4, requirePreApproval: false,
  };
  const entry = (hours: number[]) => [{ projectId: 'p1', hours, entryTypes: regular }];
  const names = new Map([['p1', 'Apollo']]);

  it('passes within the weekly maximum', () => {
    expect(overtimeRuleViolation(entry([10, 10, 8, 8, 8, 0, 0]), WEEK, mondayToFriday, policy, new Set(['p1']), new Map(), names)).toBeNull();
  });

  it('rejects overtime above the weekly maximum', () => {
    expect(overtimeRuleViolation(entry([12, 10, 8, 8, 8, 0, 0]), WEEK, mondayToFriday, policy, new Set(['p1']), new Map(), names)).toMatch(/6 h of overtime/);
  });

  it('requires pre-approval covering each project when the policy says so', () => {
    const strict = { ...policy, requirePreApproval: true };
    const ot = entry([10, 8, 8, 8, 8, 0, 0]);
    expect(overtimeRuleViolation(ot, WEEK, mondayToFriday, strict, new Set(['p1']), new Map(), names)).toMatch(/requires an approved overtime request/);
    expect(overtimeRuleViolation(ot, WEEK, mondayToFriday, strict, new Set(['p1']), preApprovedByProject([{ projectId: 'p1', hours: 1 }, { projectId: 'p1', hours: 1 }]), names)).toBeNull();
  });

  it('is a no-op when the policy is disabled', () => {
    expect(overtimeRuleViolation(entry([20, 20, 20, 20, 20, 0, 0]), WEEK, mondayToFriday, { ...policy, enabled: false }, new Set(['p1']), new Map(), names)).toBeNull();
  });
});
