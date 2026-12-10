/**
 * Route tests for src/routes/leave.ts. The real router runs on an in-memory Express app. Leave requests
 * live in a small in-memory store (a fake LeaveRequestModel that understands the filters the route uses),
 * so review / cancel / withdraw really change row status; balances, scope helpers, calendars, locks,
 * transactions and auth are mocked. No MongoDB connection is needed.
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express, { type NextFunction, type Request, type Response } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ------------------------------------------------------------------ fixtures

const ORG = 'org-1';
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const MANAGER_ID = '00000000-0000-4000-8000-000000000002';
const OTHER_MANAGER_ID = '00000000-0000-4000-8000-000000000003';
const EMP1 = '00000000-0000-4000-8000-000000000011'; // reports to MANAGER
const EMP2 = '00000000-0000-4000-8000-000000000012'; // reports to OTHER_MANAGER
const EMP3 = '00000000-0000-4000-8000-000000000013'; // on MANAGER's team (project), reports elsewhere
const TYPE_ID = 'type-annual';
const MISSING_ID = '00000000-0000-4000-8000-0000000000ff';
const rid = (n: number) => `00000000-0000-4000-8000-00000000${String(n).padStart(4, '0')}`;

const mkUser = (id: string, systemRole: 'admin' | 'manager' | 'associate') =>
  ({ id, systemRole, organisationId: ORG, name: id, status: 'active', calendarId: 'cal-1', weeklyCapacity: 40 });
const ADMIN = mkUser(ADMIN_ID, 'admin');
const MANAGER = mkUser(MANAGER_ID, 'manager');
const ASSOC1 = mkUser(EMP1, 'associate');

const CALENDAR = { id: 'cal-1', workingDays: [1, 2, 3, 4, 5], hoursPerDay: 8, holidays: [{ date: '2026-12-25', name: 'Christmas', type: 'public' }] };

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// ------------------------------------------------------------------ mocks

const m = vi.hoisted(() => ({
  user: null as null | Record<string, unknown>,
  rows: [] as Array<Record<string, any>>, // eslint-disable-line @typescript-eslint/no-explicit-any
  employees: {} as Record<string, { _id: string; name: string; managerId: string | null }>,
  leaveType: null as null | Record<string, unknown>,
  balances: {} as Record<number, { entitlement: number; carriedForward: number; used: number; pending: number; adjusted: number }>,
  insertError: null as unknown,
  session: { id: 'fake-session' },
  LeaveRequestModel: { find: vi.fn(), findOne: vi.fn(), insertMany: vi.fn(), updateMany: vi.fn() },
  EmployeeModel: { find: vi.fn(), findById: vi.fn() },
  LeaveType: { findOne: vi.fn() },
  lockDoc: vi.fn(),
  loadCalendars: vi.fn(),
  directReportIds: vi.fn(),
  visibleEmployeeIds: vi.fn(),
  leaveTeammateIds: vi.fn(),
  ensureLeaveBalance: vi.fn(),
  applyLeaveBalanceChange: vi.fn(),
}));

vi.mock('../src/mongo.js', () => ({
  withTransaction: (fn: (s: unknown) => Promise<unknown>) => fn(m.session),
  isDbUnavailable: () => false,
  uniqueViolation: (err: { code?: number }) => (err?.code === 11000 ? 'leave_requests_active_day_key' : null),
}));

vi.mock('../src/auth.js', async () => {
  const { HttpError } = await import('../src/http.js');
  return {
    requireAuth: (_req: Request, res: Response, next: NextFunction) => {
      if (!m.user) throw new HttpError(401, 'Please sign in to continue.');
      res.locals.user = m.user;
      next();
    },
    requireRole: (...roles: string[]) => (_req: Request, res: Response, next: NextFunction) => {
      if (!roles.includes(res.locals.user.systemRole)) throw new HttpError(403, 'You do not have permission to perform this action.');
      next();
    },
    currentUser: (res: Response) => res.locals.user,
  };
});

vi.mock('../src/data.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/data.js')>()),
  lockDoc: m.lockDoc,
  loadCalendars: m.loadCalendars,
}));
vi.mock('../src/models/requests.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/requests.js')>()),
  LeaveRequestModel: m.LeaveRequestModel,
}));
vi.mock('../src/models/employee.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/employee.js')>()),
  EmployeeModel: m.EmployeeModel,
}));
vi.mock('../src/models/leave.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/leave.js')>()),
  LeaveType: m.LeaveType,
}));
vi.mock('../src/scope.js', () => ({
  directReportIds: m.directReportIds,
  visibleEmployeeIds: m.visibleEmployeeIds,
  leaveTeammateIds: m.leaveTeammateIds,
}));
vi.mock('../src/lib/leaveBalance.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/leaveBalance.js')>()),
  ensureLeaveBalance: m.ensureLeaveBalance,
  applyLeaveBalanceChange: m.applyLeaveBalanceChange,
}));

const { HttpError } = await import('../src/http.js');
const { leaveRouter } = await import('../src/routes/leave.js');

/** A chainable, awaitable stand-in for a Mongoose query that resolves to `value`. */
function query<T>(value: T) {
  const chain = {
    sort: () => chain,
    select: () => chain,
    session: () => chain,
    lean: () => chain,
    exec: () => Promise.resolve(value),
    then: (resolve: (v: T) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(value).then(resolve, reject),
  };
  return chain;
}

/** Minimal MongoDB filter matching: equality, $ne, $in, $gte, $lte. */
function matches(doc: Row, filter: Row): boolean {
  return Object.entries(filter).every(([key, cond]) => {
    const v = doc[key];
    if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
      return Object.entries(cond).every(([op, x]) =>
        op === '$ne' ? v !== x : op === '$in' ? (x as unknown[]).includes(v) : op === '$gte' ? v >= x : op === '$lte' ? v <= x : false);
    }
    return v === cond;
  });
}
const clone = (r: Row) => ({ ...r });

// ------------------------------------------------------------------ server

let server: Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/leave-requests', leaveRouter);
  // Same response shape as the error handler in src/server.ts.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ message: err.message, ...(err.fieldErrors ? { fieldErrors: err.fieldErrors } : {}) });
      return;
    }
    res.status(500).json({ message: 'Something went wrong on the server. Please try again.' });
  });
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/leave-requests`;
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterAll(async () => {
  vi.useRealTimers();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function call(method: string, path = '', body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (text ? JSON.parse(text) : null) as any, headers: res.headers };
}

let nextId = 1;
/** Adds a stored leave row (one calendar day). */
function row(over: Row = {}): Row {
  const r = {
    _id: rid(nextId++), organisationId: ORG, employeeId: EMP1, leaveTypeId: TYPE_ID, groupId: 'g-1',
    date: '2026-12-14', duration: 'full', halfSession: null, hours: 8, days: 1, reason: 'Family trip',
    status: 'pending', appliedOn: new Date('2026-12-01T10:00:00Z'), reviewerId: null, reviewerComment: null, reviewedAt: null,
    ...over,
  };
  m.rows.push(r);
  return r;
}
const balanceCalls = () => m.applyLeaveBalanceChange.mock.calls.map(([p]) => {
  const { session: _s, ...rest } = p as Row;
  return rest;
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.setSystemTime(new Date('2026-12-10T09:00:00Z'));
  nextId = 1;
  m.user = ASSOC1;
  m.rows = [];
  m.insertError = null;
  m.employees = {
    [EMP1]: { _id: EMP1, name: 'Asha', managerId: MANAGER_ID },
    [EMP2]: { _id: EMP2, name: 'Ben', managerId: OTHER_MANAGER_ID },
    [EMP3]: { _id: EMP3, name: 'Chen', managerId: OTHER_MANAGER_ID },
    [MANAGER_ID]: { _id: MANAGER_ID, name: 'Maya', managerId: ADMIN_ID },
  };
  m.leaveType = { _id: TYPE_ID, isActive: true, allowHalfDay: true, allowNegativeBalance: false };
  m.balances = {};

  m.LeaveRequestModel.find.mockImplementation((filter: Row) => query(m.rows.filter((r) => matches(r, filter)).map(clone)));
  m.LeaveRequestModel.findOne.mockImplementation((filter: Row) => query(m.rows.find((r) => matches(r, filter)) ?? null));
  m.LeaveRequestModel.insertMany.mockImplementation(async (docs: Row[]) => {
    if (m.insertError) throw m.insertError;
    for (const d of docs) {
      if (m.rows.some((r) => r.employeeId === d.employeeId && r.date === d.date && ['pending', 'approved'].includes(r.status))) {
        throw Object.assign(new Error('E11000 duplicate key error index: leave_requests_active_day_key'), { code: 11000 });
      }
    }
    const created = docs.map((d) => row({ ...d, status: 'pending', appliedOn: new Date(), reviewerId: null, reviewerComment: null, reviewedAt: null }));
    return created.map((r) => ({ toObject: () => clone(r) }));
  });
  m.LeaveRequestModel.updateMany.mockImplementation((filter: Row, update: { $set: Row }) => {
    const hit = m.rows.filter((r) => matches(r, filter));
    for (const r of hit) Object.assign(r, update.$set);
    return query({ modifiedCount: hit.length });
  });
  m.EmployeeModel.findById.mockImplementation((id: string) => query(m.employees[id] ?? null));
  m.EmployeeModel.find.mockImplementation((filter: Row) => query(Object.values(m.employees).filter((e) => matches(e, { _id: filter._id }))));
  m.LeaveType.findOne.mockImplementation(() => query(m.leaveType));
  m.lockDoc.mockImplementation(async (_model: unknown, filter: Row) => m.rows.find((r) => matches(r, filter)) ?? null);
  m.loadCalendars.mockResolvedValue(new Map([['cal-1', CALENDAR]]));
  m.directReportIds.mockResolvedValue(new Set([EMP1]));
  m.visibleEmployeeIds.mockResolvedValue(new Set([MANAGER_ID, EMP1, EMP3]));
  m.leaveTeammateIds.mockResolvedValue(new Set([EMP2, EMP3]));
  m.ensureLeaveBalance.mockImplementation(async (_o: string, _e: string, _t: string, year: number) =>
    m.balances[year] ?? { entitlement: 12, carriedForward: 0, used: 0, pending: 0, adjusted: 0 });
  m.applyLeaveBalanceChange.mockResolvedValue({ previousBalance: 0, newBalance: 0 });
});

// ======================================================================= GET

describe('GET /api/leave-requests', () => {
  beforeEach(() => {
    row({ employeeId: EMP1 });
    row({ employeeId: EMP2 });
    row({ employeeId: EMP3 });
    row({ employeeId: MANAGER_ID });
    row({ employeeId: EMP1, status: 'withdrawn', date: '2026-11-02' }); // legacy, never listed
  });
  const owners = (list: Row[]) => list.map((l) => l.employeeId).sort();

  it('requires authentication', async () => {
    m.user = null;
    expect((await call('GET')).status).toBe(401);
  });

  it('shows an admin every request in the organisation (except withdrawn)', async () => {
    m.user = ADMIN;
    const res = await call('GET');
    expect(res.status).toBe(200);
    expect(owners(res.body)).toEqual([EMP1, EMP2, EMP3, MANAGER_ID].sort());
    expect(m.LeaveRequestModel.find).toHaveBeenCalledWith({ organisationId: ORG, status: { $ne: 'withdrawn' } });
  });

  it('returns rows in the API shape', async () => {
    m.user = ADMIN;
    const res = await call('GET');
    expect(res.body[0]).toEqual({
      id: rid(1), employeeId: EMP1, leaveTypeId: TYPE_ID, groupId: 'g-1', date: '2026-12-14', duration: 'full',
      hours: 8, days: 1, reason: 'Family trip', status: 'pending', appliedOn: '2026-12-01T10:00:00.000Z',
    });
  });

  it('shows a manager their own, their direct reports and their team', async () => {
    m.user = MANAGER;
    const res = await call('GET');
    expect(owners(res.body)).toEqual([EMP1, EMP3, MANAGER_ID].sort());
    expect(m.directReportIds).toHaveBeenCalled();
  });

  it('includes direct reports even when they are outside the visible scope', async () => {
    m.user = MANAGER;
    m.visibleEmployeeIds.mockResolvedValue(new Set([MANAGER_ID]));
    m.directReportIds.mockResolvedValue(new Set([EMP2]));
    expect(owners((await call('GET')).body)).toEqual([EMP2, MANAGER_ID].sort());
  });

  it('shows an associate only their own requests', async () => {
    const res = await call('GET');
    expect(owners(res.body)).toEqual([EMP1]);
    expect(m.directReportIds).not.toHaveBeenCalled();
  });
});

// ========================================================= team-availability

describe('GET /api/leave-requests/team-availability', () => {
  it.each(['', '2026', '2026-1', '2026-13', '2026-00', 'Dec-2026', '2026-12-01'])('rejects month=%j', async (month) => {
    const res = await call('GET', `/team-availability?month=${month}`);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'month must be in the form YYYY-MM.', fieldErrors: { month: 'Use YYYY-MM.' } });
  });

  it.each([
    ['2026-02', '2026-02-28'],
    ['2028-02', '2028-02-29'],
    ['2026-04', '2026-04-30'],
    ['2026-12', '2026-12-31'],
  ])('covers the whole of %s', async (month, last) => {
    await call('GET', `/team-availability?month=${month}`);
    expect(m.leaveTeammateIds).toHaveBeenCalledWith(expect.objectContaining({ id: EMP1 }), `${month}-01`, last);
  });

  it('lists who is away on each day, by date, without reasons', async () => {
    row({ employeeId: EMP3, date: '2026-12-18', status: 'approved' });
    row({ employeeId: EMP2, date: '2026-12-15', duration: 'half', halfSession: 'morning' });
    row({ employeeId: EMP3, date: '2026-12-15', status: 'approved' });
    row({ employeeId: EMP2, date: '2026-12-16', status: 'rejected' }); // not pending/approved
    row({ employeeId: EMP2, date: '2026-11-30' }); // other month
    row({ employeeId: EMP1, date: '2026-12-15' }); // not a teammate (the user)
    const res = await call('GET', '/team-availability?month=2026-12');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body).toEqual({
      month: '2026-12',
      teamSize: 2,
      days: [
        { date: '2026-12-15', people: [{ name: 'Ben', duration: 'half', status: 'pending' }, { name: 'Chen', duration: 'full', status: 'approved' }] },
        { date: '2026-12-18', people: [{ name: 'Chen', duration: 'full', status: 'approved' }] },
      ],
    });
  });

  it('falls back to "A teammate" when a name is missing', async () => {
    delete (m.employees as Row)[EMP2];
    row({ employeeId: EMP2, date: '2026-12-15' });
    const res = await call('GET', '/team-availability?month=2026-12');
    expect(res.body.teamSize).toBe(1);
    expect(res.body.days).toEqual([{ date: '2026-12-15', people: [{ name: 'A teammate', duration: 'full', status: 'pending' }] }]);
  });

  it('returns an empty month when the user has no teammates', async () => {
    m.leaveTeammateIds.mockResolvedValue(new Set());
    expect((await call('GET', '/team-availability?month=2026-12')).body).toEqual({ month: '2026-12', teamSize: 0, days: [] });
  });
});

// ====================================================================== POST

describe('POST /api/leave-requests', () => {
  const body = (over: Row = {}) => ({ leaveTypeId: TYPE_ID, startDate: '2026-12-14', endDate: '2026-12-16', duration: 'full', reason: 'Family trip', ...over });

  describe('success', () => {
    it('creates one row per working day, skipping weekends and holidays, sharing a group id', async () => {
      // Thu 24 Dec → Mon 28 Dec: 25th is a holiday, 26/27 a weekend.
      const res = await call('POST', '', body({ startDate: '2026-12-24', endDate: '2026-12-28' }));
      expect(res.status).toBe(201);
      expect(res.body.map((r: Row) => r.date)).toEqual(['2026-12-24', '2026-12-28']);
      const groupId = res.body[0].groupId;
      expect(groupId).toMatch(/^[0-9a-f-]{36}$/);
      for (const r of res.body) {
        expect(r).toMatchObject({ employeeId: EMP1, leaveTypeId: TYPE_ID, groupId, duration: 'full', hours: 8, days: 1, reason: 'Family trip', status: 'pending' });
        expect(r).not.toHaveProperty('halfSession');
      }
      expect(m.LeaveRequestModel.insertMany).toHaveBeenCalledWith(expect.any(Array), { session: m.session, ordered: true });
      expect(balanceCalls()).toEqual([{
        organisationId: ORG, employeeId: EMP1, leaveTypeId: TYPE_ID, year: 2026, field: 'pending', delta: 2,
        type: 'pending_hold', reason: 'Leave requested 2026-12-24 to 2026-12-28.', performedBy: EMP1, leaveRequestGroupId: groupId,
      }]);
    });

    it('defaults the end date to the start date (single day)', async () => {
      const res = await call('POST', '', body({ endDate: undefined }));
      expect(res.status).toBe(201);
      expect(res.body).toHaveLength(1);
      expect(balanceCalls()[0]).toMatchObject({ delta: 1, reason: 'Leave requested 2026-12-14.' });
    });

    it('creates a half day with half the hours, 0.5 days and the session', async () => {
      const res = await call('POST', '', body({ endDate: '2026-12-14', duration: 'half', halfSession: 'afternoon' }));
      expect(res.status).toBe(201);
      expect(res.body).toEqual([expect.objectContaining({ duration: 'half', halfSession: 'afternoon', hours: 4, days: 0.5 })]);
      expect(balanceCalls()[0]).toMatchObject({ delta: 0.5 });
    });

    it('ignores a half-day session on a full-day request', async () => {
      await call('POST', '', body({ halfSession: 'morning' }));
      expect(m.LeaveRequestModel.insertMany.mock.calls[0]![0][0].halfSession).toBeNull();
    });

    it("derives hours from the employee's own weekly capacity", async () => {
      m.user = { ...ASSOC1, weeklyCapacity: 30 };
      const res = await call('POST', '', body({ endDate: '2026-12-14' }));
      expect(res.body[0].hours).toBe(6);
    });

    it('charges a request crossing New Year to each year separately', async () => {
      // Thu 31 Dec 2026, Fri 1 Jan 2027, Mon 4 Jan 2027.
      const res = await call('POST', '', body({ startDate: '2026-12-31', endDate: '2027-01-04' }));
      expect(res.status).toBe(201);
      expect(m.ensureLeaveBalance).toHaveBeenCalledWith(ORG, EMP1, TYPE_ID, 2026, m.session);
      expect(m.ensureLeaveBalance).toHaveBeenCalledWith(ORG, EMP1, TYPE_ID, 2027, m.session);
      expect(balanceCalls().map((c) => [c.year, c.delta])).toEqual([[2026, 1], [2027, 2]]);
    });

    it('allows using exactly the remaining balance', async () => {
      m.balances[2026] = { entitlement: 12, carriedForward: 1, used: 8, pending: 2.5, adjusted: 0.5 }; // 3 available
      expect((await call('POST', '', body())).status).toBe(201);
    });

    it('skips the balance check for leave types that allow a negative balance', async () => {
      m.leaveType = { ...m.leaveType, allowNegativeBalance: true };
      m.balances[2026] = { entitlement: 0, carriedForward: 0, used: 0, pending: 0, adjusted: 0 };
      expect((await call('POST', '', body())).status).toBe(201);
      expect(m.ensureLeaveBalance).not.toHaveBeenCalled();
    });

    it('accepts a range of exactly 366 days', async () => {
      m.leaveType = { ...m.leaveType, allowNegativeBalance: true };
      const res = await call('POST', '', body({ startDate: '2027-01-01', endDate: '2028-01-01' }));
      expect(res.status).toBe(201);
    });
  });

  describe('validation', () => {
    it('reports every missing field (no body)', async () => {
      const res = await call('POST');
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        message: 'Please correct the highlighted fields.',
        fieldErrors: {
          leaveTypeId: 'Leave type is required.',
          startDate: 'Start date is required.',
          endDate: 'End date is required.',
          duration: 'Leave duration must be Full Day or Half Day.',
          reason: 'Reason is required.',
        },
      });
      expect(m.LeaveType.findOne).not.toHaveBeenCalled();
    });

    it.each([
      [{ startDate: '2026-02-30' }, { startDate: 'Start date is required.' }],
      [{ endDate: '16/12/2026' }, { endDate: 'End date is required.' }],
      [{ startDate: '2026-12-16', endDate: '2026-12-14' }, { endDate: 'End date cannot be before the start date.' }],
      [{ duration: 'quarter' }, { duration: 'Leave duration must be Full Day or Half Day.' }],
      [{ duration: 'half', halfSession: 'morning' }, { duration: 'Half-day leave can only be requested for a single date.' }],
      [{ duration: 'half', endDate: '2026-12-14' }, { halfSession: 'Select morning or afternoon.' }],
      [{ duration: 'half', endDate: '2026-12-14', halfSession: 'evening' }, { halfSession: 'Select morning or afternoon.' }],
      [{ reason: '   ' }, { reason: 'Reason is required.' }],
      [{ reason: 'x'.repeat(1001) }, { reason: 'Use at most 1000 characters.' }],
    ])('rejects %j', async (over, fieldErrors) => {
      const res = await call('POST', '', body(over));
      expect(res.status).toBe(400);
      expect(res.body.fieldErrors).toEqual(fieldErrors);
      expect(m.LeaveRequestModel.insertMany).not.toHaveBeenCalled();
    });

    it('accepts a reason of exactly 1000 characters', async () => {
      expect((await call('POST', '', body({ reason: 'x'.repeat(1000) }))).status).toBe(201);
    });

    // Bug fix: an open-ended range used to loop over (and try to insert) millions of days.
    it('rejects a range longer than 366 days without expanding it', async () => {
      const res = await call('POST', '', body({ startDate: '2026-12-14', endDate: '9999-12-31' }));
      expect(res.status).toBe(400);
      expect(res.body.fieldErrors).toEqual({ endDate: 'A single request can cover at most 366 days.' });
      expect(m.loadCalendars).not.toHaveBeenCalled();
      expect((await call('POST', '', body({ startDate: '2027-01-01', endDate: '2028-01-02' }))).status).toBe(400);
    });

    it('rejects an unknown leave type', async () => {
      m.leaveType = null;
      const res = await call('POST', '', body());
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ message: 'Select a valid leave type.', fieldErrors: { leaveTypeId: 'Unknown or inactive leave type.' } });
      expect(m.LeaveType.findOne).toHaveBeenCalledWith({ organisationId: ORG, _id: TYPE_ID });
    });

    it('rejects an inactive leave type', async () => {
      m.leaveType = { ...m.leaveType, isActive: false };
      expect((await call('POST', '', body())).body.fieldErrors).toEqual({ leaveTypeId: 'Unknown or inactive leave type.' });
    });

    it('rejects a half day when the leave type does not allow it', async () => {
      m.leaveType = { ...m.leaveType, allowHalfDay: false };
      const res = await call('POST', '', body({ endDate: '2026-12-14', duration: 'half', halfSession: 'morning' }));
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ message: 'Half-day leave is not allowed for this leave type.', fieldErrors: { duration: 'Not allowed for this leave type.' } });
    });

    it('rejects an employee without a calendar', async () => {
      m.user = { ...ASSOC1, calendarId: '' };
      const res = await call('POST', '', body());
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ message: 'No holiday calendar is assigned to you yet. Contact your administrator.' });
    });

    it('rejects a range with no working days', async () => {
      const res = await call('POST', '', body({ startDate: '2026-12-25', endDate: '2026-12-27' })); // holiday + weekend
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        message: 'Every date in the selected range is a weekend or holiday on your calendar — no leave is required.',
        fieldErrors: { endDate: 'No working days in this range.' },
      });
    });
  });

  describe('balance and conflicts', () => {
    it('rejects when the balance is insufficient', async () => {
      m.balances[2026] = { entitlement: 2, carriedForward: 0, used: 0, pending: 0.5, adjusted: 0 };
      const res = await call('POST', '', body());
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ message: 'Insufficient leave balance. Available: 1.5 day(s), requested: 3 day(s).', fieldErrors: { leaveTypeId: 'Insufficient balance.' } });
      expect(m.LeaveRequestModel.insertMany).not.toHaveBeenCalled();
      expect(m.applyLeaveBalanceChange).not.toHaveBeenCalled();
    });

    it('names the year when a cross-year request is short in one of them', async () => {
      m.balances[2027] = { entitlement: 1, carriedForward: 0, used: 0, pending: 0, adjusted: 0 };
      const res = await call('POST', '', body({ startDate: '2026-12-31', endDate: '2027-01-04' }));
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('Insufficient leave balance for 2027. Available: 1 day(s), requested: 2 day(s).');
    });

    it('rejects a request overlapping an existing live request (409)', async () => {
      row({ date: '2026-12-15', status: 'approved' });
      const res = await call('POST', '', body());
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ message: 'You already have a leave request overlapping one or more of these dates.', fieldErrors: { endDate: 'Overlaps an existing request.' } });
      expect(m.applyLeaveBalanceChange).not.toHaveBeenCalled();
    });

    it('allows re-applying for a day whose earlier request was cancelled or rejected', async () => {
      row({ date: '2026-12-15', status: 'cancelled' });
      row({ date: '2026-12-16', status: 'rejected' });
      expect((await call('POST', '', body())).status).toBe(201);
    });

    it('passes other insert errors through as a server error', async () => {
      m.insertError = new Error('boom');
      expect((await call('POST', '', body())).status).toBe(500);
    });
  });
});

// ==================================================================== review

describe('POST /api/leave-requests/:id/review', () => {
  let lead: Row;
  let second: Row;
  beforeEach(() => {
    m.user = MANAGER;
    lead = row({ groupId: 'g-1', date: '2026-12-14' });
    second = row({ groupId: 'g-1', date: '2026-12-15' });
    row({ groupId: 'g-other', date: '2026-12-21' }); // a different request: untouched
  });

  it('rejects associates', async () => {
    m.user = ASSOC1;
    expect((await call('POST', `/${lead._id}/review`, { status: 'approved' })).status).toBe(403);
  });

  it('returns 404 for a malformed id', async () => {
    const res = await call('POST', '/abc/review', { status: 'approved' });
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Leave request not found.');
  });

  it.each([undefined, '', 'pending', 'cancelled', 'APPROVED'])('rejects status=%j', async (status) => {
    const res = await call('POST', `/${lead._id}/review`, { status });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'Invalid status.' });
  });

  it('requires a comment when rejecting', async () => {
    const res = await call('POST', `/${lead._id}/review`, { status: 'rejected', comment: '  ' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'Add a comment when rejecting leave.', fieldErrors: { comment: 'Required.' } });
  });

  // Bug fix: review comments had no length limit (the reason is capped at 1000).
  it('rejects a comment longer than 1000 characters', async () => {
    const res = await call('POST', `/${lead._id}/review`, { status: 'approved', comment: 'x'.repeat(1001) });
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({ comment: 'Use at most 1000 characters.' });
    expect(lead.status).toBe('pending');
  });

  it('returns 404 for an unknown or withdrawn request', async () => {
    expect((await call('POST', `/${MISSING_ID}/review`, { status: 'approved' })).status).toBe(404);
    const withdrawn = row({ status: 'withdrawn', groupId: null });
    expect((await call('POST', `/${withdrawn._id}/review`, { status: 'approved' })).status).toBe(404);
  });

  it("rejects a manager who is not the employee's reporting manager", async () => {
    m.user = mkUser(OTHER_MANAGER_ID, 'manager');
    const res = await call('POST', `/${lead._id}/review`, { status: 'approved' });
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('Only the reporting manager or an administrator can review this request.');
    expect(lead.status).toBe('pending');
  });

  it('stops a manager from approving their own leave', async () => {
    const own = row({ employeeId: MANAGER_ID, groupId: 'g-own' });
    expect((await call('POST', `/${own._id}/review`, { status: 'approved' })).status).toBe(403);
  });

  it('rejects a manager when the employee no longer exists', async () => {
    const orphan = row({ employeeId: MISSING_ID, groupId: 'g-orphan' });
    expect((await call('POST', `/${orphan._id}/review`, { status: 'approved' })).status).toBe(403);
  });

  it('approves the whole group and moves the days from pending to used', async () => {
    const res = await call('POST', `/${lead._id}/review`, { status: 'approved', comment: ' Enjoy ' });
    expect(res.status).toBe(200);
    expect(res.body.map((r: Row) => r.id).sort()).toEqual([lead._id, second._id].sort());
    for (const r of res.body) {
      expect(r).toMatchObject({ status: 'approved', reviewerId: MANAGER_ID, reviewerComment: 'Enjoy', reviewedAt: '2026-12-10T09:00:00.000Z' });
    }
    expect(m.rows.find((r) => r.groupId === 'g-other')!.status).toBe('pending');
    const base = { organisationId: ORG, employeeId: EMP1, leaveTypeId: TYPE_ID, year: 2026, performedBy: MANAGER_ID, leaveRequestGroupId: 'g-1' };
    expect(balanceCalls()).toEqual([
      { ...base, field: 'pending', delta: -2, type: 'pending_release', reason: 'Leave approved — hold released.' },
      { ...base, field: 'used', delta: 2, type: 'debit', reason: 'Leave approved.' },
    ]);
  });

  it('approves the group when addressed through any of its days', async () => {
    const res = await call('POST', `/${second._id}/review`, { status: 'approved' });
    expect(res.status).toBe(200);
    expect(lead.status).toBe('approved');
    expect(lead.reviewerComment).toBeNull();
  });

  it('rejects the whole group and releases the hold', async () => {
    const res = await call('POST', `/${lead._id}/review`, { status: 'rejected', comment: 'Release week' });
    expect(res.status).toBe(200);
    expect([lead.status, second.status]).toEqual(['rejected', 'rejected']);
    expect(balanceCalls()).toEqual([{
      organisationId: ORG, employeeId: EMP1, leaveTypeId: TYPE_ID, year: 2026, performedBy: MANAGER_ID, leaveRequestGroupId: 'g-1',
      field: 'pending', delta: -2, type: 'pending_release', reason: 'Leave rejected: Release week',
    }]);
  });

  it('splits balance changes by year for a group crossing New Year', async () => {
    row({ groupId: 'g-ny', date: '2026-12-31' });
    const ny = row({ groupId: 'g-ny', date: '2027-01-04', duration: 'half', days: 0.5 });
    await call('POST', `/${ny._id}/review`, { status: 'approved' });
    expect(balanceCalls().map((c) => [c.year, c.field, c.delta])).toEqual([
      [2026, 'pending', -1], [2026, 'used', 1], [2027, 'pending', -0.5], [2027, 'used', 0.5],
    ]);
  });

  it('lets an admin review anyone', async () => {
    m.user = ADMIN;
    const other = row({ employeeId: EMP2, groupId: 'g-emp2' });
    expect((await call('POST', `/${other._id}/review`, { status: 'approved' })).status).toBe(200);
  });

  it('refuses to review a request twice', async () => {
    lead.status = 'approved';
    const res = await call('POST', `/${lead._id}/review`, { status: 'rejected', comment: 'no' });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('This request has already been reviewed.');
  });

  it('refuses when another day of the group has already changed status', async () => {
    second.status = 'cancelled';
    const res = await call('POST', `/${lead._id}/review`, { status: 'approved' });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('This request has already been reviewed.');
    expect(m.applyLeaveBalanceChange).not.toHaveBeenCalled();
  });

  it('reviews a legacy request (no group, no leave type) without touching balances', async () => {
    const legacy = row({ groupId: null, leaveTypeId: null, date: '2026-10-05' });
    const res = await call('POST', `/${legacy._id}/review`, { status: 'approved' });
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(lead.status).toBe('pending');
    expect(m.applyLeaveBalanceChange).not.toHaveBeenCalled();
  });
});

// ==================================================================== cancel

describe('POST /api/leave-requests/:id/cancel', () => {
  let lead: Row;
  let second: Row;
  beforeEach(() => {
    m.user = MANAGER;
    lead = row({ groupId: 'g-1', date: '2026-12-14', status: 'approved' });
    second = row({ groupId: 'g-1', date: '2026-12-15', status: 'approved' });
  });

  it('rejects associates (they withdraw pending requests instead)', async () => {
    m.user = ASSOC1;
    expect((await call('POST', `/${lead._id}/cancel`, { comment: 'x' })).status).toBe(403);
  });

  it('returns 404 for a malformed id', async () => {
    expect((await call('POST', '/abc/cancel', { comment: 'x' })).status).toBe(404);
  });

  it('requires a comment', async () => {
    const res = await call('POST', `/${lead._id}/cancel`, {});
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'Add a comment explaining the cancellation.', fieldErrors: { comment: 'Required.' } });
  });

  // Bug fix: cancellation comments had no length limit.
  it('rejects a comment longer than 1000 characters', async () => {
    const res = await call('POST', `/${lead._id}/cancel`, { comment: 'x'.repeat(1001) });
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({ comment: 'Use at most 1000 characters.' });
  });

  it('returns 404 for an unknown request', async () => {
    expect((await call('POST', `/${MISSING_ID}/cancel`, { comment: 'x' })).status).toBe(404);
  });

  it("rejects a manager who is not the employee's reporting manager", async () => {
    m.user = mkUser(OTHER_MANAGER_ID, 'manager');
    const res = await call('POST', `/${lead._id}/cancel`, { comment: 'x' });
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('Only the reporting manager or an administrator can cancel this request.');
  });

  it.each(['pending', 'rejected', 'cancelled'])('only cancels approved requests (not %s)', async (status) => {
    lead.status = status;
    const res = await call('POST', `/${lead._id}/cancel`, { comment: 'x' });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('Only an approved request can be cancelled this way.');
  });

  it('cancels the whole group and gives the used days back', async () => {
    const res = await call('POST', `/${lead._id}/cancel`, { comment: ' Project emergency ' });
    expect(res.status).toBe(200);
    for (const r of res.body) expect(r).toMatchObject({ status: 'cancelled', reviewerId: MANAGER_ID, reviewerComment: 'Project emergency' });
    expect(second.status).toBe('cancelled');
    expect(balanceCalls()).toEqual([{
      organisationId: ORG, employeeId: EMP1, leaveTypeId: TYPE_ID, year: 2026, field: 'used', delta: -2, type: 'reversal',
      reason: 'Project emergency', performedBy: MANAGER_ID, leaveRequestGroupId: 'g-1',
    }]);
  });

  it('lets an admin cancel anyone', async () => {
    m.user = ADMIN;
    expect((await call('POST', `/${lead._id}/cancel`, { comment: 'x' })).status).toBe(200);
  });

  it('refuses when another day of the group has already changed status', async () => {
    second.status = 'cancelled';
    const res = await call('POST', `/${lead._id}/cancel`, { comment: 'x' });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('This request has already changed status.');
    expect(m.applyLeaveBalanceChange).not.toHaveBeenCalled();
  });

  it('cancels a legacy request without touching balances', async () => {
    const legacy = row({ groupId: null, leaveTypeId: null, status: 'approved', date: '2026-10-05' });
    expect((await call('POST', `/${legacy._id}/cancel`, { comment: 'x' })).status).toBe(200);
    expect(m.applyLeaveBalanceChange).not.toHaveBeenCalled();
  });
});

// ==================================================================== DELETE

describe('DELETE /api/leave-requests/:id', () => {
  let lead: Row;
  let second: Row;
  beforeEach(() => {
    lead = row({ groupId: 'g-1', date: '2026-12-14' });
    second = row({ groupId: 'g-1', date: '2026-12-15', duration: 'half', days: 0.5 });
  });

  it('returns 404 for a malformed or unknown id', async () => {
    expect((await call('DELETE', '/abc')).status).toBe(404);
    expect((await call('DELETE', `/${MISSING_ID}`)).status).toBe(404);
  });

  it("refuses to withdraw someone else's request, even for an admin", async () => {
    m.user = ADMIN;
    const res = await call('DELETE', `/${lead._id}`);
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('You can only cancel your own leave requests.');
  });

  it.each(['approved', 'rejected', 'cancelled'])('only withdraws pending requests (not %s)', async (status) => {
    lead.status = status;
    const res = await call('DELETE', `/${lead._id}`);
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('Only pending requests can be cancelled.');
  });

  it('withdraws the whole group, keeping it as cancelled, and releases the hold', async () => {
    const res = await call('DELETE', `/${second._id}`);
    expect(res.status).toBe(204);
    expect([lead.status, second.status]).toEqual(['cancelled', 'cancelled']);
    expect(lead.reviewedAt).toEqual(new Date('2026-12-10T09:00:00Z'));
    expect(balanceCalls()).toEqual([{
      organisationId: ORG, employeeId: EMP1, leaveTypeId: TYPE_ID, year: 2026, field: 'pending', delta: -1.5,
      type: 'pending_release', reason: 'Withdrawn by employee.', performedBy: EMP1, leaveRequestGroupId: 'g-1',
    }]);
  });

  // Bug fix: the withdraw update had no status filter, so a group with an already-approved day was
  // cancelled wholesale while its days were released from `pending` (never from `used`).
  it('refuses when another day of the group is no longer pending, changing nothing', async () => {
    second.status = 'approved';
    const res = await call('DELETE', `/${lead._id}`);
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('This request has already changed status.');
    expect(second.status).toBe('approved');
    expect(m.applyLeaveBalanceChange).not.toHaveBeenCalled();
  });

  it('withdraws a legacy request without touching balances', async () => {
    const legacy = row({ groupId: null, leaveTypeId: null, date: '2026-10-05' });
    expect((await call('DELETE', `/${legacy._id}`)).status).toBe(204);
    expect(legacy.status).toBe('cancelled');
    expect(lead.status).toBe('pending');
    expect(m.applyLeaveBalanceChange).not.toHaveBeenCalled();
  });
});

// ===================================== group-less rows that do have a leave type

describe('requests with a leave type but no group id', () => {
  it.each([
    ['review', 'POST', 'review', { status: 'approved' }, 'pending', MANAGER],
    ['cancel', 'POST', 'cancel', { comment: 'x' }, 'approved', MANAGER],
    ['withdraw', 'DELETE', '', undefined, 'pending', ASSOC1],
  ] as const)('%s charges the balance without a group id', async (_name, method, action, payload, status, actor) => {
    m.user = actor;
    const single = row({ groupId: null, status });
    const res = await call(method, `/${single._id}${action ? `/${action}` : ''}`, payload);
    expect(res.status).toBeLessThan(300);
    expect(balanceCalls().length).toBeGreaterThan(0);
    for (const c of balanceCalls()) expect(c.leaveRequestGroupId).toBeUndefined();
  });
});
