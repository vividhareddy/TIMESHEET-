import { describe, expect, it } from 'vitest';
import { firstOverAllocatedWeek } from '../src/lib/allocationCapacity.js';
import { weekStartsInRange } from '../src/lib/dates.js';

describe('weekStartsInRange', () => {
  it('lists the Monday of every week touching the range', () => {
    expect(weekStartsInRange('2026-12-02', '2026-12-21')).toEqual(['2026-11-30', '2026-12-07', '2026-12-14', '2026-12-21']);
  });

  it('is empty when the range ends before it starts', () => {
    expect(weekStartsInRange('2026-12-14', '2026-12-01')).toEqual([]);
  });
});

describe('firstOverAllocatedWeek', () => {
  const candidate = { weeklyHours: 20, startDate: '2026-12-01', endDate: '2026-12-31' };
  const weeks = weekStartsInRange(candidate.startDate, candidate.endDate);
  const flat40 = () => 40;

  it('passes when every week has room', () => {
    expect(firstOverAllocatedWeek(weeks, candidate, [{ weeklyHours: 20, startDate: '2026-11-01', endDate: '2027-01-31' }], flat40)).toBeNull();
  });

  it('catches a clash with another project in a later week, not just the first', () => {
    const later = { weeklyHours: 30, startDate: '2026-12-14', endDate: '2026-12-20' };
    expect(firstOverAllocatedWeek(weeks, candidate, [later], flat40)).toEqual({ weekStart: '2026-12-14', total: 50, expected: 40 });
  });

  it('catches a week whose capacity is reduced by leave or holidays', () => {
    const expected = (w: string) => (w === '2026-12-28' ? 16 : 40); // e.g. holidays + approved leave that week
    expect(firstOverAllocatedWeek(weeks, candidate, [], expected)).toEqual({ weekStart: '2026-12-28', total: 20, expected: 16 });
  });

  it('ignores weeks the candidate is not active in', () => {
    const short = { weeklyHours: 20, startDate: '2026-12-01', endDate: '2026-12-04' };
    const clashAfter = { weeklyHours: 40, startDate: '2026-12-07', endDate: '2026-12-31' };
    expect(firstOverAllocatedWeek(weeks, short, [clashAfter], flat40)).toBeNull();
  });
});
