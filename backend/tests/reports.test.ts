import { describe, expect, it } from 'vitest';
import {
  isEntryLocked, toAllocation, toLeave, toLeaveBalance, toOvertime,
  type AllocationLean, type LeaveBalanceLean, type LeaveLean, type OvertimeLean,
} from '../src/data.js';
import { computeAvailable } from '../src/lib/leaveBalance.js';

describe('toAllocation', () => {
  it('maps a lean allocation to the API shape, formatting timestamps as ISO strings', () => {
    const lean: AllocationLean = {
      _id: 'alloc-1', employeeId: 'emp-1', projectId: 'proj-1', projectRole: 'Developer',
      weeklyHours: 20, startDate: '2026-01-01', endDate: '2026-06-30',
      createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-02T00:00:00Z'),
    };
    expect(toAllocation(lean)).toEqual({
      id: 'alloc-1', employeeId: 'emp-1', projectId: 'proj-1', projectRole: 'Developer',
      weeklyHours: 20, startDate: '2026-01-01', endDate: '2026-06-30',
      createdBy: null, updatedBy: null,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
    });
  });
});

describe('toLeave', () => {
  function lean(overrides: Partial<LeaveLean> = {}): LeaveLean {
    return {
      _id: 'leave-1', employeeId: 'emp-1', date: '2026-01-07', duration: 'full',
      hours: 8, days: 1, reason: 'Personal', status: 'approved', appliedOn: new Date('2026-01-01T00:00:00Z'),
      ...overrides,
    };
  }

  it('maps a lean leave request to the API shape', () => {
    expect(toLeave(lean())).toMatchObject({ id: 'leave-1', status: 'approved', hours: 8, days: 1 });
  });

  it('surfaces the legacy "withdrawn" status as "cancelled"', () => {
    expect(toLeave(lean({ status: 'withdrawn' })).status).toBe('cancelled');
  });

  it('omits reviewer fields that were never set', () => {
    const leave = toLeave(lean());
    expect(leave).not.toHaveProperty('reviewerId');
    expect(leave).not.toHaveProperty('reviewedAt');
  });
});

describe('toLeaveBalance / computeAvailable', () => {
  function lean(overrides: Partial<LeaveBalanceLean> = {}): LeaveBalanceLean {
    return { _id: 'bal-1', employeeId: 'emp-1', leaveTypeId: 'type-1', year: 2026, entitlement: 18, carriedForward: 2, used: 5, pending: 1, adjusted: 0, ...overrides };
  }

  it('derives the available balance from entitlement, carry-forward, usage and adjustments', () => {
    expect(toLeaveBalance(lean()).available).toBe(14); // 18 + 2 - 5 - 1 + 0
  });

  it('lets a positive adjustment increase the available balance', () => {
    expect(toLeaveBalance(lean({ adjusted: 3 })).available).toBe(17);
  });

  it('rounds to two decimal places', () => {
    expect(toLeaveBalance(lean({ entitlement: 18.125 })).available).toBe(14.13);
  });

  it('computeAvailable (used directly while updating a balance) agrees with toLeaveBalance', () => {
    const balance = lean();
    expect(computeAvailable(balance)).toBe(toLeaveBalance(balance).available);
  });
});

describe('toOvertime', () => {
  it('maps a lean overtime request to the API shape', () => {
    const lean: OvertimeLean = {
      _id: 'ot-1', employeeId: 'emp-1', projectId: 'proj-1', weekStart: '2026-01-05',
      hours: 4, reason: 'Release crunch', source: 'timesheet', status: 'approved',
      createdAt: new Date('2026-01-10T00:00:00Z'), timesheetId: 'ts-1',
    };
    expect(toOvertime(lean)).toMatchObject({ id: 'ot-1', hours: 4, status: 'approved', timesheetId: 'ts-1' });
    expect(toOvertime(lean).createdAt).toBe('2026-01-10T00:00:00.000Z');
  });

  it('omits a null reviewedAt rather than including it as null', () => {
    const lean: OvertimeLean = {
      _id: 'ot-2', employeeId: 'emp-1', projectId: 'proj-1', weekStart: '2026-01-05',
      hours: 2, reason: 'Pre-approved', source: 'pre_approval', status: 'pending',
      createdAt: new Date('2026-01-01T00:00:00Z'), reviewedAt: null,
    };
    expect(toOvertime(lean)).not.toHaveProperty('reviewedAt');
  });
});

describe('isEntryLocked', () => {
  it('locks pending and approved entries', () => {
    expect(isEntryLocked('pending')).toBe(true);
    expect(isEntryLocked('approved')).toBe(true);
  });

  it('leaves draft, rejected and returned entries unlocked', () => {
    expect(isEntryLocked('draft')).toBe(false);
    expect(isEntryLocked('rejected')).toBe(false);
    expect(isEntryLocked('returned')).toBe(false);
  });
});
