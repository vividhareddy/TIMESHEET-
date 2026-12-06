

import { describe, expect, it } from 'vitest';
import { addDays } from '../src/lib/dates.js';

describe('addDays', () => {
  it('adds one day to a date', () => {
    expect(addDays('2026-12-01', 1)).toBe('2026-12-02');
  });

  it('adds five days to a date', () => {
    expect(addDays('2026-12-01', 5)).toBe('2026-12-06');
  });

  it('subtracts one day from a date', () => {
    expect(addDays('2026-12-01', -1)).toBe('2026-11-30');
  });

  it('handles zero days', () => {
    expect(addDays('2026-12-01', 0)).toBe('2026-12-01');
  });

  it('handles month changes', () => {
    expect(addDays('2026-01-31', 1)).toBe('2026-02-01');
  });

  it('handles year changes', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});

