import { describe, expect, it } from 'vitest';
import { daysByYear } from '../src/lib/leaveBalance.js';

describe('daysByYear', () => {
  it('keeps a single-year request in one year', () => {
    expect(daysByYear([{ date: '2026-03-02', days: 1 }, { date: '2026-03-03', days: 1 }])).toEqual([[2026, 2]]);
  });

  it('splits a request crossing New Year between both years', () => {
    // Dec 29 – Jan 2 working days: 29, 30, 31 Dec 2026 and 1, 2 Jan 2027 (holidays already excluded upstream).
    const rows = ['2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-04'].map((date) => ({ date, days: 1 }));
    expect(daysByYear(rows)).toEqual([[2026, 3], [2027, 2]]);
  });

  it('counts half days and treats legacy rows without `days` as a full day', () => {
    expect(daysByYear([{ date: '2026-12-31', days: 0.5 }, { date: '2027-01-04' }, { date: '2027-01-05', days: null }])).toEqual([[2026, 0.5], [2027, 2]]);
  });

  it('returns years in ascending order regardless of row order', () => {
    expect(daysByYear([{ date: '2027-01-04', days: 1 }, { date: '2026-12-31', days: 1 }]).map(([y]) => y)).toEqual([2026, 2027]);
  });
});
