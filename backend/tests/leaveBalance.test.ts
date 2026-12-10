import type { ClientSession } from 'mongoose';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyLeaveBalanceChange, computeAvailable, daysByYear, ensureLeaveBalance } from '../src/lib/leaveBalance.js';

const db = vi.hoisted(() => ({
  findBalance: vi.fn(),
  findType: vi.fn(),
  createBalance: vi.fn(),
  updateBalance: vi.fn(),
  createAudit: vi.fn(),
}));

vi.mock('../src/models/leave.js', () => ({
  LeaveBalance: { findOne: db.findBalance, create: db.createBalance, updateOne: db.updateBalance },
  LeaveType: { findOne: db.findType },
  LeaveBalanceTransaction: { create: db.createAudit },
}));

const session = {} as ClientSession;
const scope = { organisationId: 'org-a', employeeId: 'employee-a', leaveTypeId: 'annual', year: 2027 };
const balance = { _id: 'balance-a', entitlement: 14, carriedForward: 0, used: 2, pending: 2, adjusted: 0 };
const leaveType = { annualEntitlement: 14, allowCarryForward: false, maxCarryForward: 3 };
const ensure = () => ensureLeaveBalance(scope.organisationId, scope.employeeId, scope.leaveTypeId, scope.year, session);
const change = {
  ...scope,
  session,
  field: 'pending',
  delta: 1.5,
  type: 'pending_hold',
  reason: 'Leave requested',
  performedBy: null,
} as const;

const read = (row: unknown) => ({ session: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue(row) }) });
const update = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  db.findBalance.mockImplementation(() => read(balance));
  db.findType.mockImplementation(() => read(leaveType));
  db.createBalance.mockImplementation(async ([fields]) => [
    { toObject: () => ({ ...fields, _id: 'new-balance' }) },
  ]);
  db.updateBalance.mockReturnValue({ session: update });
  update.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
  db.createAudit.mockResolvedValue([]);
});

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

describe('leave balance business requirements', () => {
  it('groups full and half days by calendar year, including leap day', () => {
    expect(daysByYear([
      { date: '2028-02-29', days: 1 },
      { date: '2027-01-01', days: 0.5 },
      { date: '2026-12-31', days: 0.5 },
      { date: '2027-01-04', days: 0.5 },
    ])).toEqual([[2026, 0.5], [2027, 1], [2028, 1]]);
  });

  it('preserves explicit zero days alongside legacy full-day defaults', () => {
    expect(daysByYear([
      { date: '2027-01-01', days: 0 },
      { date: '2027-01-02' },
      { date: '2027-01-03', days: null },
    ])).toEqual([[2027, 2]]);
  });

  it('returns no annual charges for an empty request', () => {
    expect(daysByYear([])).toEqual([]);
  });

  it('totals fractional days to two decimal places', () => {
    expect(daysByYear([
      { date: '2027-01-01', days: 0.1 },
      { date: '2027-01-02', days: 0.2 },
    ])).toEqual([[2027, 0.3]]);
  });

  it.each([[1.25, 12.75], [-1.25, 10.25]])('includes adjustment %s in availability', (adjusted, expected) => {
    expect(computeAvailable({ entitlement: 15, carriedForward: 3, used: 4, pending: 2.5, adjusted })).toBe(expected);
  });

  it.each([[0, 0, 0], [1, 1, 0], [1, 1.5, -0.5]])('handles entitlement %s and usage %s', (entitlement, used, expected) => {
    expect(computeAvailable({ ...balance, entitlement, used, pending: 0 })).toBe(expected);
  });

  it('rounds the calculated availability to hundredths', () => {
    expect(computeAvailable({ ...balance, entitlement: 10, used: 0, pending: 0, adjusted: 0.126 })).toBe(10.13);
  });

  describe('annual balance initialization', () => {
    it('reuses the existing entitlement snapshot after the leave type changes', async () => {
      db.findType.mockReturnValue(read({ ...leaveType, annualEntitlement: 20 }));

      await expect(ensure()).resolves.toBe(balance);
      expect(db.findBalance).toHaveBeenCalledExactlyOnceWith(scope);
      expect(db.findType).not.toHaveBeenCalled();
      expect(db.createBalance).not.toHaveBeenCalled();
    });

    it.each([0, 365])('snapshots entitlement %s with carry-forward disabled', async (entitlement) => {
      const current = read(null);
      const type = read({ ...leaveType, annualEntitlement: entitlement });
      db.findBalance.mockReturnValue(current);
      db.findType.mockReturnValue(type);

      const fields = { ...scope, entitlement, carriedForward: 0, used: 0, pending: 0, adjusted: 0 };
      await expect(ensure()).resolves.toEqual({ ...fields, _id: 'new-balance' });
      expect(db.findBalance).toHaveBeenCalledExactlyOnceWith(scope);
      expect(db.findType).toHaveBeenCalledExactlyOnceWith({ organisationId: scope.organisationId, _id: scope.leaveTypeId });
      expect(current.session).toHaveBeenCalledExactlyOnceWith(session);
      expect(type.session).toHaveBeenCalledExactlyOnceWith(session);
      expect(db.createBalance).toHaveBeenCalledExactlyOnceWith([fields], { session });
    });

    it('uses zero carry when the immediately preceding scoped year is missing', async () => {
      const prior = read(null);
      db.findBalance.mockReturnValueOnce(read(null)).mockReturnValueOnce(prior);
      db.findType.mockReturnValue(read({ ...leaveType, allowCarryForward: true }));

      await expect(ensure()).resolves.toMatchObject({ carriedForward: 0 });
      expect(db.findBalance.mock.calls).toEqual([[scope], [{ ...scope, year: 2026 }]]);
      expect(prior.session).toHaveBeenCalledExactlyOnceWith(session);
    });

    it.each([
      [-1, 3, 0], [0, 3, 0], [2.5, 3, 2.5], [3, 3, 3], [5, 3, 3], [5, 0, 0],
    ])('carries prior availability %s with cap %s as %s', async (available, cap, expected) => {
      db.findBalance.mockReturnValueOnce(read(null))
        .mockReturnValueOnce(read({ ...balance, entitlement: 5, used: 0, pending: 0, adjusted: available - 5 }));
      db.findType.mockReturnValue(read({ ...leaveType, allowCarryForward: true, maxCarryForward: cap }));

      await expect(ensure()).resolves.toMatchObject({ carriedForward: expected });
      expect(db.createBalance).toHaveBeenCalledWith([expect.objectContaining({ carriedForward: expected })], { session });
    });

    it('carries prior availability after usage, holds, and adjustments', async () => {
      db.findBalance.mockReturnValueOnce(read(null)).mockReturnValueOnce(read({
        ...balance, entitlement: 10, carriedForward: 1, used: 4, pending: 3, adjusted: -1,
      }));
      db.findType.mockReturnValue(read({ ...leaveType, allowCarryForward: true, maxCarryForward: 5 }));

      await expect(ensure()).resolves.toMatchObject({ carriedForward: 3 });
    });

    it('rejects a leave type missing from the employee organisation', async () => {
      db.findBalance.mockReturnValue(read(null));
      db.findType.mockReturnValue(read(null));

      await expect(ensure()).rejects.toThrow(/leave type annual not found/i);
      expect(db.findType).toHaveBeenCalledExactlyOnceWith({ organisationId: scope.organisationId, _id: scope.leaveTypeId });
      expect(db.findBalance).toHaveBeenCalledTimes(1);
      expect(db.createBalance).not.toHaveBeenCalled();
    });

    it.each(['current balance', 'leave type', 'prior balance'] as const)('propagates a %s lookup error without writing', async (lookup) => {
      const error = new Error('Leave balance lookup failed');
      const failingRead = { session: vi.fn().mockReturnValue({ lean: vi.fn().mockRejectedValue(error) }) };
      db.findBalance.mockReturnValueOnce(lookup === 'current balance' ? failingRead : read(null));
      db.findType.mockReturnValue(lookup === 'leave type' ? failingRead : read({ ...leaveType, allowCarryForward: true }));
      db.findBalance.mockReturnValueOnce(failingRead);

      await expect(ensure()).rejects.toBe(error);
      expect(db.createBalance).not.toHaveBeenCalled();
    });
  });

  describe('balance mutations and audit records', () => {
    it.each([
      ['pending', 1.5, 'pending_hold', 8.5],
      ['pending', -1.5, 'pending_release', 11.5],
      ['used', 1.5, 'debit', 8.5],
      ['used', -1.5, 'reversal', 11.5],
      ['adjusted', 1.5, 'adjustment', 11.5],
      ['adjusted', -1.5, 'adjustment', 8.5],
    ] as const)('applies %s delta %s and audits %s', async (field, delta, type, newBalance) => {
      const performedBy = type === 'pending_hold' ? null : 'reviewer-a';
      const leaveRequestGroupId = type === 'adjustment' ? undefined : 'request-a';
      const reason = 'Recorded reason';
      const result = { previousBalance: 10, newBalance };

      await expect(applyLeaveBalanceChange({ ...change, field, delta, type, performedBy, leaveRequestGroupId, reason }))
        .resolves.toEqual(result);
      expect(db.updateBalance).toHaveBeenCalledExactlyOnceWith({ _id: balance._id }, { $inc: { [field]: delta } });
      expect(update).toHaveBeenCalledExactlyOnceWith(session);
      expect(db.createAudit).toHaveBeenCalledExactlyOnceWith([{
        ...scope, ...result, type, amount: delta, reason, performedBy, leaveRequestGroupId: leaveRequestGroupId ?? null,
      }], { session });
    });

    it('moves an approved hold into used leave without deducting availability twice', async () => {
      const held = { ...balance, entitlement: 10, used: 0, pending: 2 };
      db.findBalance.mockReturnValueOnce(read(held)).mockReturnValueOnce(read({ ...held, pending: 0 }));

      await expect(applyLeaveBalanceChange({ ...change, delta: -2, type: 'pending_release' }))
        .resolves.toEqual({ previousBalance: 8, newBalance: 10 });
      await expect(applyLeaveBalanceChange({ ...change, field: 'used', delta: 2, type: 'debit' }))
        .resolves.toEqual({ previousBalance: 10, newBalance: 8 });
      expect(db.updateBalance.mock.calls).toEqual([
        [{ _id: balance._id }, { $inc: { pending: -2 } }],
        [{ _id: balance._id }, { $inc: { used: 2 } }],
      ]);
      expect(db.createAudit).toHaveBeenNthCalledWith(1, [expect.objectContaining({ type: 'pending_release', amount: -2 })], { session });
      expect(db.createAudit).toHaveBeenNthCalledWith(2, [expect.objectContaining({ type: 'debit', amount: 2 })], { session });
    });

    it.each([[0.5, 0], [1, -0.5]])('reports availability after a hold of %s days', async (delta, newBalance) => {
      db.findBalance.mockReturnValue(read({ ...balance, entitlement: 4.5 }));

      await expect(applyLeaveBalanceChange({ ...change, delta })).resolves.toEqual({ previousBalance: 0.5, newBalance });
    });

    it('initializes the balance before its first mutation and audits the carried entitlement', async () => {
      db.findBalance.mockReturnValueOnce(read(null)).mockReturnValueOnce(read({ ...balance, entitlement: 6 }));
      db.findType.mockReturnValue(read({ ...leaveType, allowCarryForward: true }));

      await expect(applyLeaveBalanceChange(change)).resolves.toEqual({ previousBalance: 16, newBalance: 14.5 });
      expect(db.createBalance).toHaveBeenCalledWith([expect.objectContaining({ entitlement: 14, carriedForward: 2 })], { session });
      expect(db.updateBalance).toHaveBeenCalledWith({ _id: 'new-balance' }, { $inc: { pending: 1.5 } });
      expect(db.createAudit).toHaveBeenCalledWith([expect.objectContaining({ previousBalance: 16, newBalance: 14.5 })], { session });
    });

    it('does not update or audit when the balance cannot be ensured', async () => {
      db.findBalance.mockReturnValue(read(null));
      db.findType.mockReturnValue(read(null));

      await expect(applyLeaveBalanceChange(change)).rejects.toThrow(/leave type annual not found/i);
      expect(db.updateBalance).not.toHaveBeenCalled();
      expect(db.createAudit).not.toHaveBeenCalled();
    });

    it('propagates balance update errors without auditing success', async () => {
      const error = new Error('Could not update balance');
      update.mockRejectedValue(error);

      await expect(applyLeaveBalanceChange(change)).rejects.toBe(error);
      expect(db.createAudit).not.toHaveBeenCalled();
    });

    it('propagates audit write errors to the caller', async () => {
      const error = new Error('Could not insert audit entry');
      db.createAudit.mockRejectedValue(error);

      await expect(applyLeaveBalanceChange(change)).rejects.toBe(error);
      expect(update).toHaveBeenCalledExactlyOnceWith(session);
    });
  });

  describe('regressions for established invariants', () => {
    it('rejects a mutation that matched no balance and never audits it as successful', async () => {
      update.mockResolvedValue({ matchedCount: 0, modifiedCount: 0 });

      await expect(applyLeaveBalanceChange(change)).rejects.toThrow();
      expect(db.createAudit).not.toHaveBeenCalled();
    });

    it.each([
      ['pending', 'pending_release'],
      ['used', 'reversal'],
    ] as const)('propagates database rejection when a release would make %s negative', async (field, type) => {
      const validationError = Object.assign(new Error('Balance counters must be nonnegative'), { code: 121 });
      update.mockRejectedValue(validationError);

      await expect(applyLeaveBalanceChange({ ...change, field, type, delta: -3 })).rejects.toBe(validationError);
      expect(db.createAudit).not.toHaveBeenCalled();
    });

    it('reports and audits the same available balance derived from the updated fields', async () => {
      db.findBalance.mockReturnValue(read({ ...balance, entitlement: 10.004, used: 0, pending: 0 }));

      await expect(applyLeaveBalanceChange({ ...change, field: 'adjusted', delta: 0.004, type: 'adjustment' }))
        .resolves.toEqual({ previousBalance: 10, newBalance: 10.01 });
      expect(db.createAudit).toHaveBeenCalledWith([expect.objectContaining({ newBalance: 10.01 })], { session });
    });

    it('preserves the cause of an unrecoverable balance insert failure', async () => {
      const error = new Error('Balance insert failed schema validation');
      db.findBalance.mockReturnValue(read(null));
      db.createBalance.mockRejectedValue(error);

      const failure: unknown = await ensure().catch((cause: unknown) => cause);
      expect(failure).toBeInstanceOf(Error);
      expect([failure, (failure as Error).cause]).toContain(error);
    });
  });
});

describe('additional leave balance coverage paths', () => {
  it('returns the scoped balance when a duplicate insert is followed by a visible record', async () => {
    const reread = read(balance);
    db.findBalance.mockReturnValueOnce(read(null)).mockReturnValueOnce(reread);
    db.createBalance.mockRejectedValue(Object.assign(new Error('Duplicate balance'), { code: 11000 }));

    await expect(ensure()).resolves.toBe(balance);
    expect(db.findBalance.mock.calls).toEqual([[scope], [scope]]);
    expect(reread.session).toHaveBeenCalledExactlyOnceWith(session);
  });

  it.each(['duplicate insert', 'empty insert result'] as const)('fails when a %s yields no balance on reread', async (result) => {
    db.findBalance.mockReturnValue(read(null));
    if (result === 'duplicate insert') {
      db.createBalance.mockRejectedValue(Object.assign(new Error('Duplicate balance'), { code: 11000 }));
    } else {
      db.createBalance.mockResolvedValue([]);
    }

    await expect(ensure()).rejects.toThrow();
    expect(db.findBalance.mock.calls).toEqual([[scope], [scope]]);
  });

  it('fails when the recovery lookup itself rejects', async () => {
    const error = new Error('Balance recovery read failed');
    db.findBalance.mockReturnValueOnce(read(null)).mockReturnValueOnce({
      session: vi.fn().mockReturnValue({ lean: vi.fn().mockRejectedValue(error) }),
    });
    db.createBalance.mockRejectedValue(Object.assign(new Error('Duplicate balance'), { code: 11000 }));

    await expect(ensure()).rejects.toBe(error);
  });
});

// Open policy decisions:
// - When carry-forward is finalized and whether later prior-year changes recalculate it.
// - Whether initial entitlement and carry-forward require separate audit entries.
// - Which layer validates malformed dates, duplicate rows, and non-finite or zero deltas.
// - Whether to reject amounts finer than hundredths and when to round grouped request days.
//
// Integration scenarios:
// - Rollback after an audit insert error and atomic cross-year holds and approvals.
// - Concurrent initialization, competing holds, and repeat approval or cancellation.
// - Route overdraft policy, actor permissions, and comment limits at the audit boundary.
