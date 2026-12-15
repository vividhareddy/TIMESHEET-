import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientSession } from 'mongoose';

// ---------------------------------------------------------------------------------------------
// Mocked Mongoose models. `employee.js` and `timesheet.js` keep their real (pure) helper exports
// (`employeeFromDoc`, `timesheetEntryId`) — only the models themselves are replaced — so data.ts's
// own mapping logic is exercised for real; every other model module is fully stubbed since data.ts
// never imports any transform helper from them.
// ---------------------------------------------------------------------------------------------
const mocks = vi.hoisted(() => ({
  models: {
    EmployeeModel: { find: vi.fn() },
    Calendar: { find: vi.fn() },
    Holiday: { find: vi.fn() },
    AllocationModel: { find: vi.fn() },
    LeaveRequestModel: { find: vi.fn() },
    LeaveType: { find: vi.fn() },
    LeaveBalance: { find: vi.fn() },
    LeaveBalanceTransaction: { find: vi.fn() },
    TimesheetModel: { find: vi.fn(), aggregate: vi.fn() },
    TimesheetEvent: { find: vi.fn() },
  },
}));

vi.mock('../src/models/employee.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/models/employee.js')>();
  return { ...actual, EmployeeModel: mocks.models.EmployeeModel };
});
vi.mock('../src/models/calendar.js', () => ({ Calendar: mocks.models.Calendar, Holiday: mocks.models.Holiday }));
vi.mock('../src/models/project.js', () => ({ AllocationModel: mocks.models.AllocationModel, Project: {} }));
vi.mock('../src/models/requests.js', () => ({ LeaveRequestModel: mocks.models.LeaveRequestModel }));
vi.mock('../src/models/leave.js', () => ({
  LeaveType: mocks.models.LeaveType, LeaveBalance: mocks.models.LeaveBalance, LeaveBalanceTransaction: mocks.models.LeaveBalanceTransaction,
}));
vi.mock('../src/models/timesheet.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/models/timesheet.js')>();
  return { ...actual, TimesheetModel: mocks.models.TimesheetModel, TimesheetEvent: mocks.models.TimesheetEvent };
});

const {
  lockDoc, loadEmployees, loadCalendars, toAllocation, loadAllocations, toLeave, loadApprovedLeaves,
  toLeaveType, loadLeaveTypes, toLeaveBalance, loadLeaveBalances, toLeaveBalanceTransaction,
  loadLeaveBalanceTransactions, toOvertime, isProjectWorkEntry, toEntry, toWorkActivityEntry,
  fetchTimesheets, countEntriesByStatus,
} = await import('../src/data.js');
type DataModule = typeof import('../src/data.js');
type AllocationLean = DataModule extends { toAllocation: (d: infer A) => unknown } ? A : never;
type LeaveLean = Parameters<DataModule['toLeave']>[0];
type LeaveTypeLean = Parameters<DataModule['toLeaveType']>[0];
type LeaveBalanceLean = Parameters<DataModule['toLeaveBalance']>[0];
type LeaveBalanceTransactionLean = Parameters<DataModule['toLeaveBalanceTransaction']>[0];
type OvertimeLean = Parameters<DataModule['toOvertime']>[0];
type EntryLean = Parameters<DataModule['toEntry']>[0];
type WorkActivityEntryLean = Parameters<DataModule['toWorkActivityEntry']>[0];

// ------------------------------------------------------------------------------- query chain mock

/** A fake chainable Mongoose query: every chain method returns itself; `.lean()` resolves (and, for
 * lockDoc's `.lean().exec()` chain, still exposes `.exec()` on the resolved promise). */
type MockQuery = {
  [key: string]: unknown;
  lean: ReturnType<typeof vi.fn<() => unknown>>;
  exec: ReturnType<typeof vi.fn<() => Promise<unknown>>>;
};

function makeQuery(result: unknown): MockQuery {
  const query = {} as MockQuery;

  for (const method of [
    'find',
    'findOne',
    'findOneAndUpdate',
    'select',
    'sort',
    'session',
    'limit',
  ]) {
    query[method] = vi.fn(() => query);
  }

  query.lean = vi.fn(() =>
    Object.assign(Promise.resolve(result), {
      exec: vi.fn(() => Promise.resolve(result)),
    })
  );

  query.exec = vi.fn(() => Promise.resolve(result));

  return query;

}

const fakeSession = { id: 'session-1' } as unknown as ClientSession;

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.resetAllMocks();
});

// ----------------------------------------------------------------------------------- lockDoc

describe('lockDoc', () => {
  it('returns the document when one matches the filter', async () => {
    const doc = { _id: 'emp-1', __v: 2 };
    const findOneAndUpdate = vi.fn(() => makeQuery(doc));
    const model = { findOneAndUpdate } as unknown as Parameters<typeof lockDoc>[0];

    const result = await lockDoc(model, { _id: 'emp-1' }, fakeSession);
    expect(result).toEqual(doc);
  });

  it('returns null when nothing matches', async () => {
    const findOneAndUpdate = vi.fn(() => makeQuery(null));
    const model = { findOneAndUpdate } as unknown as Parameters<typeof lockDoc>[0];

    const result = await lockDoc(model, { _id: 'missing' }, fakeSession);
    expect(result).toBeNull();
  });

  it('passes the filter, an increment update and the locking options through', async () => {
    const query = makeQuery({ _id: 'emp-1' });
    const findOneAndUpdate = vi.fn(() => query);
    const model = { findOneAndUpdate } as unknown as Parameters<typeof lockDoc>[0];

    await lockDoc(model, { organisationId: 'org-1', _id: 'emp-1' }, fakeSession);

    expect(findOneAndUpdate).toHaveBeenCalledWith(
      { organisationId: 'org-1', _id: 'emp-1' },
      { $inc: { __v: 1 } },
      { session: fakeSession, returnDocument: 'after', timestamps: false },
    );
    expect(query.lean).toHaveBeenCalled();
    const leaned = query.lean() as { exec: () => Promise<unknown> };
    expect(leaned.exec).toBeInstanceOf(Function);
    expect(await leaned.exec()).toEqual({ _id: 'emp-1' });
  });
});

// ------------------------------------------------------------------------------- loadEmployees

describe('loadEmployees', () => {
  function leanEmployee(overrides: Record<string, unknown> = {}) {
    return {
      _id: 'emp-1', organisationId: 'org-1', employeeCode: 'EMP0001', name: 'Jordan Rivers',
      email: 'jordan@example.com', systemRole: 'associate', status: 'active', weeklyCapacity: 40,
      joinDate: '2026-01-01', ...overrides,
    };
  }

  it('returns a map of employees keyed by id, mapped through employeeFromDoc', async () => {
    mocks.models.EmployeeModel.find.mockReturnValue(makeQuery([leanEmployee(), leanEmployee({ _id: 'emp-2', employeeCode: 'EMP0002', name: 'Alex Kim' })]));

    const result = await loadEmployees('org-1');

    expect(result.size).toBe(2);
    expect(result.get('emp-1')).toMatchObject({ id: 'emp-1', employeeCode: 'EMP0001', name: 'Jordan Rivers' });
    expect(result.get('emp-2')).toMatchObject({ id: 'emp-2', name: 'Alex Kim' });
    // employeeFromDoc never exposes the password hash.
    expect(result.get('emp-1')).not.toHaveProperty('passwordHash');
  });

  it('returns an empty map when there are no employees', async () => {
    mocks.models.EmployeeModel.find.mockReturnValue(makeQuery([]));
    const result = await loadEmployees('org-1');
    expect(result.size).toBe(0);
  });

  it('filters by organisation and selects the public fields', async () => {
    const query = makeQuery([]);
    mocks.models.EmployeeModel.find.mockReturnValue(query);

    await loadEmployees('org-42');

    expect(mocks.models.EmployeeModel.find).toHaveBeenCalledWith({ organisationId: 'org-42' });
    expect(query.select).toHaveBeenCalledWith('-passwordHash');
  });

  it('runs outside a transaction by default, and inside one when a session is given', async () => {
    const query = makeQuery([]);
    mocks.models.EmployeeModel.find.mockReturnValue(query);

    await loadEmployees('org-1');
    expect(query.session).toHaveBeenCalledWith(null);

    await loadEmployees('org-1', fakeSession);
    expect(query.session).toHaveBeenCalledWith(fakeSession);
  });
});

// ------------------------------------------------------------------------------- loadCalendars

describe('loadCalendars', () => {
  it('groups active holidays under their own calendar', async () => {
    mocks.models.Calendar.find.mockReturnValue(makeQuery([{ _id: 'cal-1', workingDays: [1, 2, 3, 4, 5], hoursPerDay: 8 }]));
    mocks.models.Holiday.find.mockReturnValue(makeQuery([
      { _id: 'hol-1', calendarId: 'cal-1', date: '2026-01-26', name: 'Republic Day', type: 'public', isActive: true },
      { _id: 'hol-2', calendarId: 'cal-1', date: '2026-08-15', name: 'Independence Day', type: 'public', isActive: true },
    ]));

    const result = await loadCalendars('org-1');

    const cal = result.get('cal-1');
    expect(cal).toMatchObject({ id: 'cal-1', workingDays: [1, 2, 3, 4, 5], hoursPerDay: 8 });
    expect(cal?.holidays).toEqual([
      { date: '2026-01-26', name: 'Republic Day', type: 'public' },
      { date: '2026-08-15', name: 'Independence Day', type: 'public' },
    ]);
  });

  it('gives a calendar with no holidays an empty holidays array', async () => {
    mocks.models.Calendar.find.mockReturnValue(makeQuery([{ _id: 'cal-1', workingDays: [1, 2, 3, 4, 5], hoursPerDay: 8 }]));
    mocks.models.Holiday.find.mockReturnValue(makeQuery([]));

    const result = await loadCalendars('org-1');
    expect(result.get('cal-1')?.holidays).toEqual([]);
  });

  it('keeps each calendar\'s holidays separate when there are several calendars', async () => {
    mocks.models.Calendar.find.mockReturnValue(makeQuery([
      { _id: 'cal-1', workingDays: [1, 2, 3, 4, 5], hoursPerDay: 8 },
      { _id: 'cal-2', workingDays: [0, 1, 2, 3, 4], hoursPerDay: 7 },
    ]));
    mocks.models.Holiday.find.mockReturnValue(makeQuery([
      { _id: 'hol-1', calendarId: 'cal-1', date: '2026-01-26', name: 'Republic Day', type: 'public', isActive: true },
      { _id: 'hol-2', calendarId: 'cal-2', date: '2026-01-01', name: 'New Year', type: 'public', isActive: true },
    ]));

    const result = await loadCalendars('org-1');
    expect(result.get('cal-1')?.holidays).toEqual([{ date: '2026-01-26', name: 'Republic Day', type: 'public' }]);
    expect(result.get('cal-2')?.holidays).toEqual([{ date: '2026-01-01', name: 'New Year', type: 'public' }]);
  });

  it('returns an empty map, and queries holidays with an empty $in, when there are no calendars', async () => {
    mocks.models.Calendar.find.mockReturnValue(makeQuery([]));
    mocks.models.Holiday.find.mockReturnValue(makeQuery([]));

    const result = await loadCalendars('org-1');

    expect(result.size).toBe(0);
    expect(mocks.models.Holiday.find).toHaveBeenCalledWith({ calendarId: { $in: [] } });
  });

  it('runs both queries inside the given transaction', async () => {
    const calendarQuery = makeQuery([]);
    const holidayQuery = makeQuery([]);
    mocks.models.Calendar.find.mockReturnValue(calendarQuery);
    mocks.models.Holiday.find.mockReturnValue(holidayQuery);

    await loadCalendars('org-1', fakeSession);

    expect(calendarQuery.session).toHaveBeenCalledWith(fakeSession);
    expect(holidayQuery.session).toHaveBeenCalledWith(fakeSession);
  });
});

// ------------------------------------------------------------------------------- toAllocation

describe('toAllocation', () => {
  function lean(overrides: Partial<AllocationLean> = {}): AllocationLean {
    return {
      _id: 'alloc-1', employeeId: 'emp-1', projectId: 'proj-1', projectRole: 'Developer',
      weeklyHours: 20, startDate: '2026-01-01', endDate: '2026-06-30',
      ...overrides,
    } as AllocationLean;
  }

  it('maps every field, including timestamps as ISO strings', () => {
    const result = toAllocation(lean({ createdBy: 'mgr-1', updatedBy: 'mgr-2', createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-02T00:00:00Z') }));
    expect(result).toEqual({
      id: 'alloc-1', employeeId: 'emp-1', projectId: 'proj-1', projectRole: 'Developer', weeklyHours: 20,
      startDate: '2026-01-01', endDate: '2026-06-30', createdBy: 'mgr-1', updatedBy: 'mgr-2',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
    });
  });

  it('defaults missing creator/updater fields to null', () => {
    const result = toAllocation(lean());
    expect(result.createdBy).toBeNull();
    expect(result.updatedBy).toBeNull();
  });

  it('defaults missing timestamps to the epoch', () => {
    const result = toAllocation(lean());
    expect(result.createdAt).toBe(new Date(0).toISOString());
    expect(result.updatedAt).toBe(new Date(0).toISOString());
  });
});

// ------------------------------------------------------------------------------- loadAllocations

describe('loadAllocations', () => {
  function leanDoc(overrides: Partial<AllocationLean> = {}): AllocationLean {
    return { _id: 'alloc-1', employeeId: 'emp-1', projectId: 'proj-1', projectRole: 'Developer', weeklyHours: 20, startDate: '2026-01-01', endDate: '2026-06-30', ...overrides } as AllocationLean;
  }

  it('filters by organisation only when no range is given', async () => {
    mocks.models.AllocationModel.find.mockReturnValue(makeQuery([]));
    await loadAllocations('org-1');
    expect(mocks.models.AllocationModel.find).toHaveBeenCalledWith({ organisationId: 'org-1' });
  });

  it('adds an endDate lower bound when "from" is given', async () => {
    mocks.models.AllocationModel.find.mockReturnValue(makeQuery([]));
    await loadAllocations('org-1', { from: '2026-01-01' });
    expect(mocks.models.AllocationModel.find).toHaveBeenCalledWith({ organisationId: 'org-1', endDate: { $gte: '2026-01-01' } });
  });

  it('adds a startDate upper bound when "to" is given', async () => {
    mocks.models.AllocationModel.find.mockReturnValue(makeQuery([]));
    await loadAllocations('org-1', { to: '2026-12-31' });
    expect(mocks.models.AllocationModel.find).toHaveBeenCalledWith({ organisationId: 'org-1', startDate: { $lte: '2026-12-31' } });
  });

  it('combines both bounds when "from" and "to" are both given', async () => {
    mocks.models.AllocationModel.find.mockReturnValue(makeQuery([]));
    await loadAllocations('org-1', { from: '2026-01-01', to: '2026-12-31' });
    expect(mocks.models.AllocationModel.find).toHaveBeenCalledWith({
      organisationId: 'org-1', endDate: { $gte: '2026-01-01' }, startDate: { $lte: '2026-12-31' },
    });
  });

  it('filters by employee id when given', async () => {
    mocks.models.AllocationModel.find.mockReturnValue(makeQuery([]));
    await loadAllocations('org-1', { employeeIds: ['emp-1', 'emp-2'] });
    expect(mocks.models.AllocationModel.find).toHaveBeenCalledWith({ organisationId: 'org-1', employeeId: { $in: ['emp-1', 'emp-2'] } });
  });

  it('sorts by startDate then id, and maps results through toAllocation', async () => {
    const query = makeQuery([leanDoc()]);
    mocks.models.AllocationModel.find.mockReturnValue(query);

    const result = await loadAllocations('org-1');

    expect(query.sort).toHaveBeenCalledWith({ startDate: 1, _id: 1 });
    expect(result).toEqual([toAllocation(leanDoc())]);
  });

  it('returns an empty array when nothing matches', async () => {
    mocks.models.AllocationModel.find.mockReturnValue(makeQuery([]));
    expect(await loadAllocations('org-1')).toEqual([]);
  });

  it('runs inside the given transaction', async () => {
    const query = makeQuery([]);
    mocks.models.AllocationModel.find.mockReturnValue(query);
    await loadAllocations('org-1', undefined, fakeSession);
    expect(query.session).toHaveBeenCalledWith(fakeSession);
  });
});

// ------------------------------------------------------------------------------------- toLeave

describe('toLeave', () => {
  function lean(overrides: Partial<LeaveLean> = {}): LeaveLean {
    return {
      _id: 'leave-1', employeeId: 'emp-1', date: '2026-01-07', duration: 'full', hours: 8, days: 1,
      reason: 'Personal', status: 'approved', appliedOn: new Date('2026-01-01T00:00:00Z'),
      ...overrides,
    } as LeaveLean;
  }

  it('maps the core fields', () => {
    expect(toLeave(lean())).toMatchObject({ id: 'leave-1', employeeId: 'emp-1', date: '2026-01-07', duration: 'full', hours: 8, status: 'approved' });
  });

  it('carries optional leaveTypeId/groupId/halfSession through when present', () => {
    const leave = toLeave(lean({ leaveTypeId: 'type-1', groupId: 'group-1', duration: 'half', halfSession: 'morning' }));
    expect(leave).toMatchObject({ leaveTypeId: 'type-1', groupId: 'group-1', halfSession: 'morning' });
  });

  it('defaults a missing days count to 1', () => {
    const { days, ...rest } = lean();
    expect(toLeave(rest as LeaveLean).days).toBe(1);
  });

  it('surfaces the legacy "withdrawn" status as "cancelled"', () => {
    expect(toLeave(lean({ status: 'withdrawn' })).status).toBe('cancelled');
  });

  it('converts a set reviewedAt to an ISO string, alongside the reviewer', () => {
    const leave = toLeave(lean({ status: 'rejected', reviewerId: 'mgr-1', reviewerComment: 'Not enough notice', reviewedAt: new Date('2026-01-03T00:00:00Z') }));
    expect(leave.reviewerId).toBe('mgr-1');
    expect(leave.reviewerComment).toBe('Not enough notice');
    expect(leave.reviewedAt).toBe('2026-01-03T00:00:00.000Z');
  });

  it('omits reviewer and optional fields that were never set, rather than including them as null', () => {
    const leave = toLeave(lean());
    expect(leave).not.toHaveProperty('reviewerId');
    expect(leave).not.toHaveProperty('reviewerComment');
    expect(leave).not.toHaveProperty('reviewedAt');
    expect(leave).not.toHaveProperty('leaveTypeId');
    expect(leave).not.toHaveProperty('groupId');
  });
});

// ------------------------------------------------------------------------------ loadApprovedLeaves

describe('loadApprovedLeaves', () => {
  it('filters by organisation, approved status and the date range', async () => {
    mocks.models.LeaveRequestModel.find.mockReturnValue(makeQuery([]));
    await loadApprovedLeaves('org-1', '2026-01-05', '2026-01-11');
    expect(mocks.models.LeaveRequestModel.find).toHaveBeenCalledWith({
      organisationId: 'org-1', status: 'approved', date: { $gte: '2026-01-05', $lte: '2026-01-11' },
    });
  });

  it('returns an empty array when nothing matches', async () => {
    mocks.models.LeaveRequestModel.find.mockReturnValue(makeQuery([]));
    expect(await loadApprovedLeaves('org-1', '2026-01-05', '2026-01-11')).toEqual([]);
  });

  it('runs inside the given transaction', async () => {
    const query = makeQuery([]);
    mocks.models.LeaveRequestModel.find.mockReturnValue(query);
    await loadApprovedLeaves('org-1', '2026-01-05', '2026-01-11', fakeSession);
    expect(query.session).toHaveBeenCalledWith(fakeSession);
  });
});

// ---------------------------------------------------------------------------------- toLeaveType

describe('toLeaveType', () => {
  function lean(overrides: Partial<LeaveTypeLean> = {}): LeaveTypeLean {
    return {
      _id: 'type-1', name: 'Casual Leave', code: 'CL', description: 'Short personal leave',
      annualEntitlement: 12, allowHalfDay: true, requireDocument: false,
      allowNegativeBalance: false, allowCarryForward: true, maxCarryForward: 5, isActive: true,
      ...overrides,
    } as LeaveTypeLean;
  }

  it('maps the core fields', () => {
    expect(toLeaveType(lean())).toMatchObject({ id: 'type-1', name: 'Casual Leave', code: 'CL', annualEntitlement: 12 });
  });

  it('defaults a missing description to an empty string', () => {
    const { description, ...rest } = lean();
    expect(toLeaveType(rest as LeaveTypeLean).description).toBe('');
  });

  it('includes createdBy/updatedBy when set, and omits them when not', () => {
    expect(toLeaveType(lean({ createdBy: 'admin-1', updatedBy: 'admin-2' }))).toMatchObject({ createdBy: 'admin-1', updatedBy: 'admin-2' });
    const withoutAudit = toLeaveType(lean());
    expect(withoutAudit).not.toHaveProperty('createdBy');
    expect(withoutAudit).not.toHaveProperty('updatedBy');
  });
});

describe('loadLeaveTypes', () => {
  it('sorts by name', async () => {
    const query = makeQuery([]);
    mocks.models.LeaveType.find.mockReturnValue(query);
    await loadLeaveTypes('org-1');
    expect(query.sort).toHaveBeenCalledWith({ name: 1 });
  });

  it('returns an empty array when there are none', async () => {
    mocks.models.LeaveType.find.mockReturnValue(makeQuery([]));
    expect(await loadLeaveTypes('org-1')).toEqual([]);
  });

  it('runs inside the given transaction', async () => {
    const query = makeQuery([]);
    mocks.models.LeaveType.find.mockReturnValue(query);
    await loadLeaveTypes('org-1', fakeSession);
    expect(query.session).toHaveBeenCalledWith(fakeSession);
  });
});

// ------------------------------------------------------------------------------- toLeaveBalance

describe('toLeaveBalance', () => {
  function lean(overrides: Partial<LeaveBalanceLean> = {}): LeaveBalanceLean {
    return { _id: 'bal-1', employeeId: 'emp-1', leaveTypeId: 'type-1', year: 2026, entitlement: 18, carriedForward: 2, used: 5, pending: 1, adjusted: 0, ...overrides } as LeaveBalanceLean;
  }

  it('computes the available balance from entitlement, carry-forward, usage and adjustments', () => {
    expect(toLeaveBalance(lean()).available).toBe(14); // 18 + 2 + 0 - 5 - 1
  });

  it('rounds the available balance to two decimal places', () => {
    expect(toLeaveBalance(lean({ entitlement: 18.126 })).available).toBe(14.13);
  });

  it('allows the available balance to go to zero or negative', () => {
    expect(toLeaveBalance(lean({ used: 19 })).available).toBe(0); // 18 + 2 + 0 - 19 - 1
    expect(toLeaveBalance(lean({ used: 25 })).available).toBe(-6); // 18 + 2 + 0 - 25 - 1
  });
});

describe('loadLeaveBalances', () => {
  it('filters by organisation and year only when no employee ids are given', async () => {
    mocks.models.LeaveBalance.find.mockReturnValue(makeQuery([]));
    await loadLeaveBalances('org-1', 2026);
    expect(mocks.models.LeaveBalance.find).toHaveBeenCalledWith({ organisationId: 'org-1', year: 2026 });
  });

  it('adds an employee id filter when given', async () => {
    mocks.models.LeaveBalance.find.mockReturnValue(makeQuery([]));
    await loadLeaveBalances('org-1', 2026, ['emp-1', 'emp-2']);
    expect(mocks.models.LeaveBalance.find).toHaveBeenCalledWith({ organisationId: 'org-1', year: 2026, employeeId: { $in: ['emp-1', 'emp-2'] } });
  });

  it('returns an empty array when there are none', async () => {
    mocks.models.LeaveBalance.find.mockReturnValue(makeQuery([]));
    expect(await loadLeaveBalances('org-1', 2026)).toEqual([]);
  });

  it('runs inside the given transaction', async () => {
    const query = makeQuery([]);
    mocks.models.LeaveBalance.find.mockReturnValue(query);
    await loadLeaveBalances('org-1', 2026, undefined, fakeSession);
    expect(query.session).toHaveBeenCalledWith(fakeSession);
  });
});

// ------------------------------------------------------------------------ toLeaveBalanceTransaction

describe('toLeaveBalanceTransaction', () => {
  function lean(overrides: Partial<LeaveBalanceTransactionLean> = {}): LeaveBalanceTransactionLean {
    return {
      _id: 'txn-1', employeeId: 'emp-1', leaveTypeId: 'type-1', year: 2026, type: 'accrual',
      amount: 1, previousBalance: 10, newBalance: 11, reason: 'Monthly accrual', createdAt: new Date('2026-01-01T00:00:00Z'),
      ...overrides,
    } as LeaveBalanceTransactionLean;
  }

  it('maps the core fields and converts the timestamp to an ISO string', () => {
    const txn = toLeaveBalanceTransaction(lean());
    expect(txn).toMatchObject({ id: 'txn-1', amount: 1, previousBalance: 10, newBalance: 11 });
    expect(txn.createdAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('includes performedBy/leaveRequestGroupId when set, and omits them when not', () => {
    expect(toLeaveBalanceTransaction(lean({ performedBy: 'admin-1', leaveRequestGroupId: 'group-1' }))).toMatchObject({ performedBy: 'admin-1', leaveRequestGroupId: 'group-1' });
    const withoutThem = toLeaveBalanceTransaction(lean());
    expect(withoutThem).not.toHaveProperty('performedBy');
    expect(withoutThem).not.toHaveProperty('leaveRequestGroupId');
  });
});

describe('loadLeaveBalanceTransactions', () => {
  it('filters by organisation only when no employee is given', async () => {
    mocks.models.LeaveBalanceTransaction.find.mockReturnValue(makeQuery([]));
    await loadLeaveBalanceTransactions('org-1');
    expect(mocks.models.LeaveBalanceTransaction.find).toHaveBeenCalledWith({ organisationId: 'org-1' });
  });

  it('adds the employee filter when given', async () => {
    mocks.models.LeaveBalanceTransaction.find.mockReturnValue(makeQuery([]));
    await loadLeaveBalanceTransactions('org-1', 'emp-1');
    expect(mocks.models.LeaveBalanceTransaction.find).toHaveBeenCalledWith({ organisationId: 'org-1', employeeId: 'emp-1' });
  });

  it('sorts newest first and caps the result at 200 records', async () => {
    const query = makeQuery([]);
    mocks.models.LeaveBalanceTransaction.find.mockReturnValue(query);
    await loadLeaveBalanceTransactions('org-1');
    expect(query.sort).toHaveBeenCalledWith({ createdAt: -1 });
    expect(query.limit).toHaveBeenCalledWith(200);
  });

  it('runs inside the given transaction', async () => {
    const query = makeQuery([]);
    mocks.models.LeaveBalanceTransaction.find.mockReturnValue(query);
    await loadLeaveBalanceTransactions('org-1', undefined, fakeSession);
    expect(query.session).toHaveBeenCalledWith(fakeSession);
  });
});

// ------------------------------------------------------------------------------------ toOvertime

describe('toOvertime', () => {
  function lean(overrides: Partial<OvertimeLean> = {}): OvertimeLean {
    return {
      _id: 'ot-1', employeeId: 'emp-1', projectId: 'proj-1', weekStart: '2026-01-05',
      hours: 4, reason: 'Release crunch', source: 'timesheet', status: 'approved', createdAt: new Date('2026-01-10T00:00:00Z'),
      ...overrides,
    } as OvertimeLean;
  }

  it('maps the core fields and converts createdAt to an ISO string', () => {
    const ot = toOvertime(lean());
    expect(ot).toMatchObject({ id: 'ot-1', hours: 4, status: 'approved', source: 'timesheet' });
    expect(ot.createdAt).toBe('2026-01-10T00:00:00.000Z');
  });

  it('includes date, reviewer fields and timesheetId when set, converting reviewedAt to an ISO string', () => {
    const ot = toOvertime(lean({ date: '2026-01-06', reviewerId: 'mgr-1', reviewerComment: 'Approved', reviewedAt: new Date('2026-01-11T00:00:00Z'), timesheetId: 'ts-1' }));
    expect(ot).toMatchObject({ date: '2026-01-06', reviewerId: 'mgr-1', reviewerComment: 'Approved', timesheetId: 'ts-1' });
    expect(ot.reviewedAt).toBe('2026-01-11T00:00:00.000Z');
  });

  it('omits date, reviewer fields, reviewedAt and timesheetId when never set', () => {
    const ot = toOvertime(lean());
    for (const key of ['date', 'reviewerId', 'reviewerComment', 'reviewedAt', 'timesheetId']) expect(ot).not.toHaveProperty(key);
  });
});

// ------------------------------------------------------------------------------ isProjectWorkEntry

describe('isProjectWorkEntry', () => {
  it('is true when activityKind is missing (legacy project row)', () => {
    expect(isProjectWorkEntry({ projectId: 'proj-1', hours: [], status: 'draft' } as unknown as WorkActivityEntryLean)).toBe(true);
  });

  it('is true when activityKind is "project"', () => {
    expect(isProjectWorkEntry({ projectId: 'proj-1', activityKind: 'project', hours: [], status: 'draft' } as unknown as WorkActivityEntryLean)).toBe(true);
  });

  it('is false for a manual (training/event) activity', () => {
    expect(isProjectWorkEntry({ activityKind: 'training', hours: [], status: 'draft' } as unknown as WorkActivityEntryLean)).toBe(false);
    expect(isProjectWorkEntry({ activityKind: 'event', hours: [], status: 'draft' } as unknown as WorkActivityEntryLean)).toBe(false);
  });
});

// ------------------------------------------------------------------------------------- toEntry

describe('toEntry', () => {
  function lean(overrides: Partial<EntryLean> = {}): EntryLean {
    return { projectId: 'proj-1', hours: [8, 8, 8, 8, 8, 0, 0], status: 'draft', ...overrides } as EntryLean;
  }

  it('keeps a well-formed, 7-day entryTypes array as-is', () => {
    const types = ['regular', 'half_day', 'overtime', 'leave', 'holiday', 'regular', 'regular'];
    expect(toEntry(lean({ entryTypes: types as EntryLean['entryTypes'] })).entryTypes).toEqual(types);
  });

  it('defaults entryTypes to seven "regular" days when missing', () => {
    expect(toEntry(lean()).entryTypes).toEqual(Array(7).fill('regular'));
  });

  it('defaults entryTypes to seven "regular" days when the stored array has the wrong length', () => {
    expect(toEntry(lean({ entryTypes: ['regular', 'leave'] as EntryLean['entryTypes'] })).entryTypes).toEqual(Array(7).fill('regular'));
  });

  it('defaults description to "" and tasks to []', () => {
    const entry = toEntry(lean());
    expect(entry.description).toBe('');
    expect(entry.tasks).toEqual([]);
  });

  it('includes managerComment when set', () => {
    expect(toEntry(lean({ managerComment: 'Please add detail' })).managerComment).toBe('Please add detail');
  });

  it('omits originalHours when never set or empty, and keeps it when present', () => {
    expect(toEntry(lean())).not.toHaveProperty('originalHours');
    expect(toEntry(lean({ originalHours: [] }))).not.toHaveProperty('originalHours');
    const original = [7, 8, 8, 8, 8, 0, 0];
    expect(toEntry(lean({ originalHours: original })).originalHours).toEqual(original);
  });

  it('includes reviewedBy and a converted reviewedAt when the entry was reviewed', () => {
    const entry = toEntry(lean({ status: 'approved', reviewedBy: 'mgr-1', reviewedAt: new Date('2026-01-10T00:00:00Z') }));
    expect(entry.reviewedBy).toBe('mgr-1');
    expect(entry.reviewedAt).toBe('2026-01-10T00:00:00.000Z');
  });
});

// ------------------------------------------------------------------------------ toWorkActivityEntry

describe('toWorkActivityEntry', () => {
  const hours = [8, 0, 0, 0, 0, 0, 0];

  it('uses the project id as the entry id for a legacy project row (no activityKind/entryId)', () => {
    const entry = toWorkActivityEntry({ projectId: 'proj-1', hours, status: 'approved' } as unknown as WorkActivityEntryLean);
    expect(entry).toMatchObject({ activityKind: 'project', entryId: 'proj-1', projectId: 'proj-1' });
  });

  it('keeps the stored entryId for a project row that already has one', () => {
    const entry = toWorkActivityEntry({ activityKind: 'project', entryId: 'entry-1', projectId: 'proj-1', hours, status: 'approved' } as unknown as WorkActivityEntryLean);
    expect(entry).toMatchObject({ activityKind: 'project', entryId: 'entry-1', projectId: 'proj-1' });
  });

  it('maps a training activity, including its training source and LMS course id', () => {
    const entry = toWorkActivityEntry({
      activityKind: 'training', entryId: 'training-1', name: 'Safety', description: 'Workshop',
      trainingSource: 'company_lms', lmsCourseId: 'safety-101', hours, status: 'draft',
    } as unknown as WorkActivityEntryLean);
    expect(entry).toMatchObject({ activityKind: 'training', entryId: 'training-1', name: 'Safety', trainingSource: 'company_lms', lmsCourseId: 'safety-101' });
  });

  it('omits lmsCourseId from a training activity when it was never set', () => {
    const entry = toWorkActivityEntry({
      activityKind: 'training', entryId: 'training-2', name: 'Compliance', description: 'External course',
      trainingSource: 'other_required', hours, status: 'draft',
    } as unknown as WorkActivityEntryLean);
    expect(entry).not.toHaveProperty('lmsCourseId');
  });

  it('maps an event activity with no training fields at all', () => {
    const entry = toWorkActivityEntry({ activityKind: 'event', entryId: 'event-1', name: 'All hands', description: 'Quarterly session', hours, status: 'draft' } as unknown as WorkActivityEntryLean);
    expect(entry).toMatchObject({ activityKind: 'event', entryId: 'event-1', name: 'All hands' });
    expect(entry).not.toHaveProperty('trainingSource');
    expect(entry).not.toHaveProperty('lmsCourseId');
  });
});

// ------------------------------------------------------------------------------- fetchTimesheets

describe('fetchTimesheets', () => {
  function sheet(overrides: Record<string, unknown> = {}) {
    return {
      _id: 'ts-1', organisationId: 'org-1', employeeId: 'emp-1', weekStart: '2026-01-05',
      updatedAt: new Date('2026-01-10T00:00:00Z'),
      entries: [{ projectId: 'proj-1', hours: [8, 8, 8, 8, 8, 0, 0], status: 'approved' }],
      ...overrides,
    };
  }

  function event(overrides: Record<string, unknown> = {}) {
    return { _id: 'evt-1', timesheetId: 'ts-1', at: new Date('2026-01-09T00:00:00Z'), actorId: 'emp-1', action: 'submitted', ...overrides };
  }

  function mockSheetsAndEvents(sheets: unknown[], events: unknown[] = []) {
    mocks.models.TimesheetModel.find.mockReturnValue(makeQuery(sheets));
    mocks.models.TimesheetEvent.find.mockReturnValue(makeQuery(events));
  }

  it('filters by organisation only with no filter object', async () => {
    mockSheetsAndEvents([]);
    await fetchTimesheets('org-1');
    expect(mocks.models.TimesheetModel.find).toHaveBeenCalledWith({ organisationId: 'org-1' });
  });

  it('filters by timesheet ids', async () => {
    mockSheetsAndEvents([]);
    await fetchTimesheets('org-1', { ids: ['ts-1', 'ts-2'] });
    expect(mocks.models.TimesheetModel.find).toHaveBeenCalledWith({ organisationId: 'org-1', _id: { $in: ['ts-1', 'ts-2'] } });
  });

  it('filters by employee ids', async () => {
    mockSheetsAndEvents([]);
    await fetchTimesheets('org-1', { employeeIds: ['emp-1'] });
    expect(mocks.models.TimesheetModel.find).toHaveBeenCalledWith({ organisationId: 'org-1', employeeId: { $in: ['emp-1'] } });
  });

  it('filters by an exact week when weekStart is given', async () => {
    mockSheetsAndEvents([]);
    await fetchTimesheets('org-1', { weekStart: '2026-01-05' });
    expect(mocks.models.TimesheetModel.find).toHaveBeenCalledWith({ organisationId: 'org-1', weekStart: '2026-01-05' });
  });

  it('builds a from/to weekStart range, and prefers an exact weekStart over it when both are given', async () => {
    mockSheetsAndEvents([]);
    await fetchTimesheets('org-1', { from: '2026-01-01' });
    expect(mocks.models.TimesheetModel.find).toHaveBeenCalledWith({ organisationId: 'org-1', weekStart: { $gte: '2026-01-01' } });

    await fetchTimesheets('org-1', { to: '2026-01-31' });
    expect(mocks.models.TimesheetModel.find).toHaveBeenCalledWith({ organisationId: 'org-1', weekStart: { $lte: '2026-01-31' } });

    await fetchTimesheets('org-1', { from: '2026-01-01', to: '2026-01-31' });
    expect(mocks.models.TimesheetModel.find).toHaveBeenCalledWith({ organisationId: 'org-1', weekStart: { $gte: '2026-01-01', $lte: '2026-01-31' } });

    await fetchTimesheets('org-1', { weekStart: '2026-01-05', from: '2026-01-01', to: '2026-01-31' });
    expect(mocks.models.TimesheetModel.find).toHaveBeenCalledWith({ organisationId: 'org-1', weekStart: '2026-01-05' });
  });

  it('returns [] and never queries events when there are no timesheets', async () => {
    mockSheetsAndEvents([]);
    const result = await fetchTimesheets('org-1');
    expect(result).toEqual([]);
    expect(mocks.models.TimesheetEvent.find).not.toHaveBeenCalled();
  });

  it('runs both queries inside the given transaction', async () => {
    const sheetsQuery = makeQuery([sheet()]);
    const eventsQuery = makeQuery([]);
    mocks.models.TimesheetModel.find.mockReturnValue(sheetsQuery);
    mocks.models.TimesheetEvent.find.mockReturnValue(eventsQuery);

    await fetchTimesheets('org-1', {}, fakeSession);

    expect(sheetsQuery.session).toHaveBeenCalledWith(fakeSession);
    expect(eventsQuery.session).toHaveBeenCalledWith(fakeSession);
    expect(mocks.models.TimesheetEvent.find).toHaveBeenCalledWith({ timesheetId: { $in: ['ts-1'] } });
  });

  it('maps history events, converting timestamps and omitting fields that were never set', async () => {
    mockSheetsAndEvents([sheet()], [event()]);
    const [ts] = await fetchTimesheets('org-1');
    expect(ts!.history).toEqual([{ id: 'evt-1', at: '2026-01-09T00:00:00.000Z', actorId: 'emp-1', action: 'submitted' }]);
  });

  it('preserves the order of several events for the same timesheet', async () => {
    mockSheetsAndEvents([sheet()], [
      event({ _id: 'evt-1', action: 'saved', at: new Date('2026-01-08T00:00:00Z') }),
      event({ _id: 'evt-2', action: 'submitted', at: new Date('2026-01-09T00:00:00Z') }),
      event({ _id: 'evt-3', action: 'approved', at: new Date('2026-01-10T00:00:00Z'), projectId: 'proj-1', activityKind: 'project' }),
    ]);
    const [ts] = await fetchTimesheets('org-1');
    expect(ts!.history.map((h) => h.action)).toEqual(['saved', 'submitted', 'approved']);
  });

  it('sorts both timesheets and events', async () => {
    const sheetsQuery = makeQuery([]);
    mocks.models.TimesheetModel.find.mockReturnValue(sheetsQuery);
    mocks.models.TimesheetEvent.find.mockReturnValue(makeQuery([]));
    await fetchTimesheets('org-1');
    expect(sheetsQuery.sort).toHaveBeenCalledWith({ weekStart: -1, employeeId: 1 });
  });

  it('returns only project entries, mapped via toEntry, when activities are not requested', async () => {
    mockSheetsAndEvents([sheet({ entries: [
      { projectId: 'proj-1', hours: [8, 8, 8, 8, 8, 0, 0], status: 'approved' },
      { activityKind: 'training', entryId: 'training-1', name: 'Safety', description: 'Workshop', trainingSource: 'company_lms', hours: [1, 0, 0, 0, 0, 0, 0], status: 'draft' },
    ] })]);

    const [ts] = await fetchTimesheets('org-1');
    expect(ts!.entries).toEqual([toEntry({ projectId: 'proj-1', hours: [8, 8, 8, 8, 8, 0, 0], status: 'approved' } as EntryLean)]);
    expect(ts).not.toHaveProperty('activities');
  });

  it('excludes manual-activity-only events from history when activities were not requested', async () => {
    mockSheetsAndEvents([sheet()], [
      event({ _id: 'evt-1', action: 'approved', entryId: 'proj-1', activityKind: 'project', projectId: 'proj-1' }),
      event({ _id: 'evt-2', action: 'modified', entryId: 'training-1', activityKind: 'training', activityName: 'Safety' }),
    ]);
    const [ts] = await fetchTimesheets('org-1');
    expect(ts!.history.map((h) => h.id)).toEqual(['evt-1']);
  });

  it('adds manual activities to .activities, and includes their events in history, when includeActivities is set', async () => {
    mockSheetsAndEvents(
      [sheet({ entries: [
        { projectId: 'proj-1', hours: [8, 8, 8, 8, 8, 0, 0], status: 'approved' },
        { activityKind: 'event', entryId: 'event-1', name: 'All hands', description: 'Quarterly session', hours: [1, 0, 0, 0, 0, 0, 0], status: 'draft' },
      ] })],
      [event({ _id: 'evt-1', action: 'modified', entryId: 'event-1', activityKind: 'event', activityName: 'All hands' })],
    );

    const [ts] = await fetchTimesheets('org-1', { includeActivities: true });
    expect(ts!.activities).toHaveLength(1);
    expect(ts!.activities![0]).toMatchObject({ activityKind: 'event', entryId: 'event-1', name: 'All hands' });
    expect(ts!.history.map((h) => h.id)).toEqual(['evt-1']);
  });

  it('does not add .activities at all when there are no manual rows', async () => {
    mockSheetsAndEvents([sheet()]);
    const [ts] = await fetchTimesheets('org-1', { includeActivities: true });
    expect(ts).not.toHaveProperty('activities');
  });

  it('only includes manual activities for employees in activityEmployeeIds, when given', async () => {
    mockSheetsAndEvents([
      sheet({ _id: 'ts-1', employeeId: 'emp-1', entries: [{ activityKind: 'event', entryId: 'event-1', name: 'Included', description: 'd', hours: [1, 0, 0, 0, 0, 0, 0], status: 'draft' }] }),
      sheet({ _id: 'ts-2', employeeId: 'emp-2', entries: [{ activityKind: 'event', entryId: 'event-2', name: 'Excluded', description: 'd', hours: [1, 0, 0, 0, 0, 0, 0], status: 'draft' }] }),
    ]);

    const result = await fetchTimesheets('org-1', { includeActivities: true, activityEmployeeIds: new Set(['emp-1']) });

    expect(result.find((t) => t.id === 'ts-1')).toHaveProperty('activities');
    expect(result.find((t) => t.id === 'ts-2')).not.toHaveProperty('activities');
  });

  it('(activities overload) maps every entry through toWorkActivityEntry and never adds a separate .activities key', async () => {
    mockSheetsAndEvents([sheet({ entries: [
      { projectId: 'proj-1', hours: [8, 8, 8, 8, 8, 0, 0], status: 'approved' },
      { activityKind: 'event', entryId: 'event-1', name: 'All hands', description: 'Quarterly session', hours: [1, 0, 0, 0, 0, 0, 0], status: 'draft' },
    ] })]);

    const [ts] = await fetchTimesheets('org-1', {}, undefined, true);
    expect(ts!.entries).toHaveLength(2);
    expect(ts!.entries.find((e) => 'projectId' in e && e.projectId === 'proj-1')).toMatchObject({ activityKind: 'project' });
    expect(ts).not.toHaveProperty('activities');
  });

  it('(activities overload) includes every event in history regardless of entryId/activityKind', async () => {
    mockSheetsAndEvents([sheet()], [event({ _id: 'evt-1', action: 'modified', entryId: 'training-1', activityKind: 'training', activityName: 'Safety' })]);
    const [ts] = await fetchTimesheets('org-1', {}, undefined, true);
    expect(ts!.history.map((h) => h.id)).toEqual(['evt-1']);
  });

  it('omits submittedAt when never set, and includes it (as an ISO string) when it was', async () => {
    mockSheetsAndEvents([sheet()]);
    const [draft] = await fetchTimesheets('org-1');
    expect(draft).not.toHaveProperty('submittedAt');

    mockSheetsAndEvents([sheet({ submittedAt: new Date('2026-01-09T12:00:00Z') })]);
    const [submitted] = await fetchTimesheets('org-1');
    expect(submitted!.submittedAt).toBe('2026-01-09T12:00:00.000Z');
  });
});

// --------------------------------------------------------------------------- countEntriesByStatus

describe('countEntriesByStatus', () => {
  it('builds a minimal pipeline with no entry filter and no match filter', async () => {
    mocks.models.TimesheetModel.aggregate.mockResolvedValue([]);
    await countEntriesByStatus({});
    expect(mocks.models.TimesheetModel.aggregate).toHaveBeenCalledWith([
      { $match: {} },
      { $unwind: '$entries' },
      { $group: { _id: '$entries.status', n: { $sum: 1 } } },
    ]);
  });

  it('adds an $elemMatch and a prefixed second $match when an entry filter is given', async () => {
    mocks.models.TimesheetModel.aggregate.mockResolvedValue([]);
    await countEntriesByStatus({ organisationId: 'org-1' }, { status: 'pending' });
    expect(mocks.models.TimesheetModel.aggregate).toHaveBeenCalledWith([
      { $match: { organisationId: 'org-1', entries: { $elemMatch: { status: 'pending' } } } },
      { $unwind: '$entries' },
      { $match: { 'entries.status': 'pending' } },
      { $group: { _id: '$entries.status', n: { $sum: 1 } } },
    ]);
  });

  it('returns a map with one entry per status', async () => {
    mocks.models.TimesheetModel.aggregate.mockResolvedValue([
      { _id: 'pending', n: 3 }, { _id: 'approved', n: 5 }, { _id: 'draft', n: 1 },
    ]);
    const result = await countEntriesByStatus({});
    expect(result).toEqual(new Map([['pending', 3], ['approved', 5], ['draft', 1]]));
  });

  it('returns an empty map when the aggregation finds nothing', async () => {
    mocks.models.TimesheetModel.aggregate.mockResolvedValue([]);
    expect((await countEntriesByStatus({})).size).toBe(0);
  });
});
