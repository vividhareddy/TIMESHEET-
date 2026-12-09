/**
 * Weekly capacity check for resource allocations. An allocation spans many weeks, and each of those
 * weeks has its own mix of other project commitments, holidays and approved leave — so every week
 * the allocation is active in must be checked, not just the first one.
 */
import { addDays, rangesOverlap, sum } from './dates.js';

export interface CapacityAllocation {
  weeklyHours: number;
  startDate: string;
  endDate: string;
}

export interface OverAllocation {
  weekStart: string;
  total: number;
  expected: number;
}

/**
 * The first week (of `weeks`, Mondays in order) where the candidate allocation plus the employee's
 * other allocations active that week exceed that week's expected hours, or null when every week fits.
 */
export function firstOverAllocatedWeek(
  weeks: string[],
  candidate: CapacityAllocation,
  others: CapacityAllocation[],
  expectedHours: (weekStart: string) => number,
): OverAllocation | null {
  for (const weekStart of weeks) {
    const weekEnd = addDays(weekStart, 6);
    if (!rangesOverlap(candidate.startDate, candidate.endDate, weekStart, weekEnd)) continue;
    const active = others.filter((a) => rangesOverlap(a.startDate, a.endDate, weekStart, weekEnd));
    const total = sum([...active.map((a) => a.weeklyHours), candidate.weeklyHours]);
    const expected = expectedHours(weekStart);
    if (total > expected) return { weekStart, total, expected };
  }
  return null;
}
