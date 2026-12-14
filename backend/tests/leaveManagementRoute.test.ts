/**
 * Route tests for src/routes/leaveManagement.ts (leave types + leave balances). The real routers run on
 * an in-memory Express app; models, transactions, the balance bookkeeping helpers, data loaders, scope
 * helpers and authentication are mocked, so no MongoDB connection is needed.
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express, { type NextFunction, type Request, type Response } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ------------------------------------------------------------------ fixtures

const ORG = 'org-1';
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const MANAGER_ID = '00000000-0000-4000-8000-000000000002';
const ASSOC1 = '00000000-0000-4000-8000-000000000011';
const ASSOC2 = '00000000-0000-4000-8000-000000000012';
const TYPE_CL = '00000000-0000-4000-8000-0000000000c1';
const TYPE_SL = '00000000-0000-4000-8000-0000000000c2';
const TYPE_OLD = '00000000-0000-4000-8000-0000000000c3';
const MISSING_ID = '00000000-0000-4000-8000-0000000000ff';

const user = (id: string, systemRole: 'admin' | 'manager' | 'associate') => ({ id, systemRole, organisationId: ORG, name: id, status: 'active' });
const ADMIN = user(ADMIN_ID, 'admin');
const MANAGER = user(MANAGER_ID, 'manager');
const ASSOCIATE = user(ASSOC1, 'associate');

const typeDoc = (over: Record<string, unknown> = {}) => ({
  _id: TYPE_CL, organisationId: ORG, name: 'Casual Leave', code: 'CL', description: '', annualEntitlement: 12,
  allowHalfDay: true, requireDocument: false, allowNegativeBalance: false, allowCarryForward: false, maxCarryForward: 0,
  isActive: true, createdBy: ADMIN_ID, updatedBy: ADMIN_ID, ...over,
});

/** The API shape of a leave type (toLeaveType drops null/undefined fields). */
const apiType = (over: Record<string, unknown> = {}) => {
  const { _id, organisationId: _org, ...rest } = typeDoc(over);
  return { id: _id, ...rest };
};

const balance = (employeeId: string, leaveTypeId: string, over: Record<string, unknown> = {}) => ({
  id: `bal-${employeeId}-${leaveTypeId}`, employeeId, leaveTypeId, year: 2026,
  entitlement: 12, carriedForward: 0, used: 0, pending: 0, adjusted: 0, available: 12, ...over,
});

// ------------------------------------------------------------------ mocks

const m = vi.hoisted(() => ({
  user: null as null | Record<string, unknown>,
  session: { id: 'fake-session' },
  LeaveType: { create: vi.fn(), findById: vi.fn(), findOneAndUpdate: vi.fn(), exists: vi.fn() },
  EmployeeModel: { distinct: vi.fn(), exists: vi.fn() },
  loadLeaveTypes: vi.fn(),
  loadLeaveBalances: vi.fn(),
  loadLeaveBalanceTransactions: vi.fn(),
  directReportIds: vi.fn(),
  ensureLeaveBalance: vi.fn(),
  applyLeaveBalanceChange: vi.fn(),
  withTransaction: vi.fn(),
}));

vi.mock('../src/config.js', () => ({ config: {} }));

vi.mock('../src/mongo.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/mongo.js')>()),
  withTransaction: m.withTransaction,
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
  loadLeaveTypes: m.loadLeaveTypes,
  loadLeaveBalances: m.loadLeaveBalances,
  loadLeaveBalanceTransactions: m.loadLeaveBalanceTransactions,
}));

vi.mock('../src/models/leave.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/leave.js')>()),
  LeaveType: m.LeaveType,
}));

vi.mock('../src/models/employee.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/employee.js')>()),
  EmployeeModel: m.EmployeeModel,
}));

vi.mock('../src/scope.js', () => ({ directReportIds: m.directReportIds }));

vi.mock('../src/lib/leaveBalance.js', () => ({
  ensureLeaveBalance: m.ensureLeaveBalance,
  applyLeaveBalanceChange: m.applyLeaveBalanceChange,
}));

const { HttpError } = await import('../src/http.js');
const { leaveTypesRouter, leaveBalancesRouter } = await import('../src/routes/leaveManagement.js');

/** A chainable, awaitable stand-in for a Mongoose query that resolves to `value` (or rejects with `error`). */
function query<T>(value: T, error?: unknown) {
  const result = () => (error === undefined ? Promise.resolve(value) : Promise.reject(error));
  const chain = {
    lean: () => chain,
    session: () => chain,
    exec: result,
    then: (resolve: (v: T) => unknown, reject?: (e: unknown) => unknown) => result().then(resolve, reject),
    catch: (reject: (e: unknown) => unknown) => result().catch(reject),
  };
  return chain;
}

const dupKey = () => Object.assign(new Error('E11000 duplicate key error collection: x index: leave_types_code_key dup key'), { code: 11000 });

// ------------------------------------------------------------------ server

let server: Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/leave-types', leaveTypesRouter);
  app.use('/api/leave-balances', leaveBalancesRouter);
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
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 10, 10, 0, 0));
});

afterAll(async () => {
  vi.useRealTimers();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (text ? JSON.parse(text) : null) as any };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.user = ADMIN;
  m.withTransaction.mockImplementation((fn: (s: unknown) => Promise<unknown>) => fn(m.session));

  m.LeaveType.create.mockImplementation(async (doc: Record<string, unknown>) => ({ _id: TYPE_CL, ...doc }));
  m.LeaveType.findById.mockImplementation(() => query(typeDoc()));
  m.LeaveType.findOneAndUpdate.mockImplementation((_f: unknown, update: { $set: Record<string, unknown> }) => query({ ...typeDoc(), ...update.$set }));
  m.LeaveType.exists.mockResolvedValue({ _id: TYPE_CL });
  m.EmployeeModel.distinct.mockResolvedValue([ADMIN_ID, MANAGER_ID, ASSOC1, ASSOC2]);
  m.EmployeeModel.exists.mockResolvedValue({ _id: ASSOC1 });

  m.loadLeaveTypes.mockResolvedValue([apiType(), apiType({ _id: TYPE_SL, name: 'Sick Leave', code: 'SL' }), apiType({ _id: TYPE_OLD, name: 'Old', code: 'OLD', isActive: false })]);
  m.loadLeaveBalances.mockImplementation(async (_org: string, year: number, ids: string[]) =>
    ids.flatMap((e) => [balance(e, TYPE_CL, { year }), balance(e, TYPE_SL, { year })]));
  m.loadLeaveBalanceTransactions.mockResolvedValue([{ id: 'tx-1', employeeId: ASSOC1, amount: 2 }]);
  m.directReportIds.mockResolvedValue(new Set([ASSOC1, ASSOC2]));
  m.ensureLeaveBalance.mockResolvedValue({});
  m.applyLeaveBalanceChange.mockResolvedValue({ previousBalance: 12, newBalance: 14 });
});

// =============================================================== leave types

describe('GET /api/leave-types', () => {
  it('requires authentication', async () => {
    m.user = null;
    expect((await call('GET', '/leave-types')).status).toBe(401);
  });

  it.each([['admin', ADMIN], ['manager', MANAGER], ['associate', ASSOCIATE]])('lists the organisation leave types to an %s', async (_r, u) => {
    m.user = u;
    const res = await call('GET', '/leave-types');
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(3);
    expect(m.loadLeaveTypes).toHaveBeenCalledWith(ORG);
  });
});

describe('POST /api/leave-types', () => {
  const body = (over: Record<string, unknown> = {}) => ({ name: 'Casual Leave', code: 'cl', annualEntitlement: 12, ...over });

  it.each([['manager', MANAGER], ['associate', ASSOCIATE]])('is admin-only (%s gets 403)', async (_r, u) => {
    m.user = u;
    expect((await call('POST', '/leave-types', body())).status).toBe(403);
    expect(m.LeaveType.create).not.toHaveBeenCalled();
  });

  it('creates a leave type with defaults and returns it', async () => {
    const res = await call('POST', '/leave-types', body({ name: '  Casual Leave  ', code: ' cl ' }));
    expect(res.status).toBe(201);
    expect(res.body).toEqual(apiType());
    expect(m.LeaveType.create).toHaveBeenCalledWith({
      organisationId: ORG, name: 'Casual Leave', code: 'CL', description: '', annualEntitlement: 12,
      allowHalfDay: true, requireDocument: false, allowNegativeBalance: false, allowCarryForward: false, maxCarryForward: 0,
      isActive: true, createdBy: ADMIN_ID, updatedBy: ADMIN_ID,
    });
    expect(m.LeaveType.findById).toHaveBeenCalledWith(TYPE_CL);
  });

  it('only flips the boolean flags for exact booleans', async () => {
    await call('POST', '/leave-types', body({
      allowHalfDay: false, requireDocument: true, allowNegativeBalance: true, allowCarryForward: true, maxCarryForward: '5', isActive: false, description: ' Paid ',
    }));
    expect(m.LeaveType.create).toHaveBeenCalledWith(expect.objectContaining({
      allowHalfDay: false, requireDocument: true, allowNegativeBalance: true, allowCarryForward: true, maxCarryForward: 5, isActive: false, description: 'Paid',
    }));
    await call('POST', '/leave-types', body({ allowHalfDay: 'false', requireDocument: 'true', allowNegativeBalance: 1, allowCarryForward: 'yes', isActive: 0 }));
    expect(m.LeaveType.create).toHaveBeenLastCalledWith(expect.objectContaining({
      allowHalfDay: true, requireDocument: false, allowNegativeBalance: false, allowCarryForward: false, isActive: true,
    }));
  });

  it('accepts the boundary values', async () => {
    const res = await call('POST', '/leave-types', body({ name: 'x'.repeat(100), code: 'ABCDEFGHIJ', annualEntitlement: 365, maxCarryForward: 365, description: 'd'.repeat(500) }));
    expect(res.status).toBe(201);
    expect((await call('POST', '/leave-types', body({ annualEntitlement: 0 }))).status).toBe(201); // e.g. Loss of Pay
  });

  it('reports every missing field (no body)', async () => {
    const res = await call('POST', '/leave-types');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      message: 'Please correct the highlighted fields.',
      fieldErrors: {
        name: 'Leave type name is required.',
        code: 'A short code is required (e.g. CL).',
        annualEntitlement: 'Enter a number of days between 0 and 365.',
      },
    });
  });

  it.each([
    ['name', 'x'.repeat(101), 'Use at most 100 characters.'],
    ['code', 'ABCDEFGHIJK', 'Use at most 10 characters.'],
    ['annualEntitlement', -1, 'Enter a number of days between 0 and 365.'],
    ['annualEntitlement', 366, 'Enter a number of days between 0 and 365.'],
    ['annualEntitlement', 'abc', 'Enter a number of days between 0 and 365.'],
    ['maxCarryForward', -1, 'Enter a number of days between 0 and 365.'],
    ['maxCarryForward', 366, 'Enter a number of days between 0 and 365.'],
    ['maxCarryForward', 'abc', 'Enter a number of days between 0 and 365.'],
    ['description', 'd'.repeat(501), 'Use at most 500 characters.'],
  ])('rejects %s = %j', async (field, value, message) => {
    const res = await call('POST', '/leave-types', body({ [field]: value }));
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({ [field]: message });
    expect(m.LeaveType.create).not.toHaveBeenCalled();
  });

  it('maps a duplicate code to 409', async () => {
    m.LeaveType.create.mockRejectedValue(dupKey());
    const res = await call('POST', '/leave-types', body());
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ message: 'Duplicate leave type.', fieldErrors: { code: 'A leave type with this code already exists.' } });
  });

  it('passes other database errors through as 500', async () => {
    m.LeaveType.create.mockRejectedValue(new Error('boom'));
    expect((await call('POST', '/leave-types', body())).status).toBe(500);
  });
});

describe('PUT /api/leave-types/:id', () => {
  const body = (over: Record<string, unknown> = {}) => ({ name: 'Casual', code: 'cl', annualEntitlement: 10, ...over });

  it('is admin-only', async () => {
    m.user = MANAGER;
    expect((await call('PUT', `/leave-types/${TYPE_CL}`, body())).status).toBe(403);
  });

  it('updates the leave type within the organisation', async () => {
    const res = await call('PUT', `/leave-types/${TYPE_CL}`, body({ isActive: false }));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: TYPE_CL, name: 'Casual', code: 'CL', annualEntitlement: 10, isActive: false, updatedBy: ADMIN_ID });
    expect(m.LeaveType.findOneAndUpdate).toHaveBeenCalledWith(
      { organisationId: ORG, _id: TYPE_CL },
      { $set: expect.objectContaining({ name: 'Casual', code: 'CL', annualEntitlement: 10, isActive: false, updatedBy: ADMIN_ID }) },
      { returnDocument: 'after', runValidators: true },
    );
  });

  it('returns 404 for a malformed id without querying', async () => {
    const res = await call('PUT', '/leave-types/nope', body());
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Leave type not found.');
    expect(m.LeaveType.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown (or other organisation) leave type', async () => {
    m.LeaveType.findOneAndUpdate.mockImplementation(() => query(null));
    const res = await call('PUT', `/leave-types/${MISSING_ID}`, body());
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Leave type not found.');
  });

  it('validates the body', async () => {
    const res = await call('PUT', `/leave-types/${TYPE_CL}`, body({ annualEntitlement: 400 }));
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({ annualEntitlement: 'Enter a number of days between 0 and 365.' });
    expect(m.LeaveType.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('maps a duplicate code to 409', async () => {
    m.LeaveType.findOneAndUpdate.mockImplementation(() => query(null, dupKey()));
    const res = await call('PUT', `/leave-types/${TYPE_CL}`, body());
    expect(res.status).toBe(409);
    expect(res.body.fieldErrors).toEqual({ code: 'A leave type with this code already exists.' });
  });

  it('passes other database errors through as 500', async () => {
    m.LeaveType.findOneAndUpdate.mockImplementation(() => query(null, new Error('boom')));
    expect((await call('PUT', `/leave-types/${TYPE_CL}`, body())).status).toBe(500);
  });
});

// ============================================================ leave balances

describe('GET /api/leave-balances', () => {
  it('requires authentication', async () => {
    m.user = null;
    expect((await call('GET', '/leave-balances')).status).toBe(401);
  });

  it('gives an admin every employee, creating missing balances for active types only', async () => {
    const res = await call('GET', '/leave-balances');
    expect(res.status).toBe(200);
    expect(m.EmployeeModel.distinct).toHaveBeenCalledWith('_id', { organisationId: ORG });
    // 4 employees × 2 active types (the inactive "OLD" type gets no balance).
    expect(m.ensureLeaveBalance).toHaveBeenCalledTimes(8);
    expect(m.ensureLeaveBalance).toHaveBeenCalledWith(ORG, ASSOC2, TYPE_SL, 2026, m.session);
    expect(m.ensureLeaveBalance).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), TYPE_OLD, expect.anything(), expect.anything());
    expect(m.withTransaction).toHaveBeenCalledTimes(1);
    expect(m.loadLeaveBalances).toHaveBeenCalledWith(ORG, 2026, [ADMIN_ID, MANAGER_ID, ASSOC1, ASSOC2]);
    expect(res.body).toHaveLength(8);
  });

  it('gives a manager themselves plus their direct reports', async () => {
    m.user = MANAGER;
    await call('GET', '/leave-balances');
    expect(m.directReportIds).toHaveBeenCalledWith(MANAGER);
    expect(m.EmployeeModel.distinct).not.toHaveBeenCalled();
    expect(m.loadLeaveBalances).toHaveBeenCalledWith(ORG, 2026, [MANAGER_ID, ASSOC1, ASSOC2]);
  });

  it('gives an associate only their own balances', async () => {
    m.user = ASSOCIATE;
    const res = await call('GET', '/leave-balances');
    expect(m.directReportIds).not.toHaveBeenCalled();
    expect(m.ensureLeaveBalance).toHaveBeenCalledTimes(2);
    expect(m.loadLeaveBalances).toHaveBeenCalledWith(ORG, 2026, [ASSOC1]);
    expect(res.body.every((b: { employeeId: string }) => b.employeeId === ASSOC1)).toBe(true);
  });

  it('uses the requested year', async () => {
    await call('GET', '/leave-balances?year=2025');
    expect(m.ensureLeaveBalance).toHaveBeenCalledWith(ORG, ASSOC1, TYPE_CL, 2025, m.session);
    expect(m.loadLeaveBalances).toHaveBeenCalledWith(ORG, 2025, expect.any(Array));
  });

  it('defaults to the current year when the year is empty', async () => {
    await call('GET', '/leave-balances?year=');
    expect(m.loadLeaveBalances).toHaveBeenCalledWith(ORG, 2026, expect.any(Array));
  });

  it('accepts the year range boundaries', async () => {
    expect((await call('GET', '/leave-balances?year=2000')).status).toBe(200);
    expect((await call('GET', '/leave-balances?year=2100')).status).toBe(200);
  });

  // Balances are created lazily for the requested year, so a junk year used to create junk documents.
  it.each(['99999999', '2026.5', '1999', '2101', 'abc', '-2026'])('rejects year=%s without creating any balance', async (year) => {
    m.user = ASSOCIATE;
    const res = await call('GET', `/leave-balances?year=${year}`);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'Please correct the highlighted fields.', fieldErrors: { year: 'Enter a year between 2000 and 2100.' } });
    expect(m.ensureLeaveBalance).not.toHaveBeenCalled();
    expect(m.withTransaction).not.toHaveBeenCalled();
  });

  it('returns no balances when there are no active leave types', async () => {
    m.loadLeaveTypes.mockResolvedValue([apiType({ isActive: false })]);
    m.loadLeaveBalances.mockResolvedValue([]);
    const res = await call('GET', '/leave-balances');
    expect(res.body).toEqual([]);
    expect(m.ensureLeaveBalance).not.toHaveBeenCalled();
  });

  it('fails with 500 if a balance cannot be created', async () => {
    m.ensureLeaveBalance.mockRejectedValue(new Error('Leave type not found while creating a balance.'));
    expect((await call('GET', '/leave-balances')).status).toBe(500);
    expect(m.loadLeaveBalances).not.toHaveBeenCalled();
  });
});

describe('GET /api/leave-balances/transactions', () => {
  it('requires authentication', async () => {
    m.user = null;
    expect((await call('GET', '/leave-balances/transactions')).status).toBe(401);
  });

  it("returns the user's own history by default", async () => {
    m.user = ASSOCIATE;
    const res = await call('GET', '/leave-balances/transactions');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ id: 'tx-1', employeeId: ASSOC1, amount: 2 }]);
    expect(m.loadLeaveBalanceTransactions).toHaveBeenCalledWith(ORG, ASSOC1);
  });

  it('lets a user ask for their own history explicitly', async () => {
    m.user = ASSOCIATE;
    expect((await call('GET', `/leave-balances/transactions?employeeId=${ASSOC1}`)).status).toBe(200);
  });

  it.each([['associate', ASSOCIATE], ['manager', MANAGER]])("forbids an %s from reading someone else's history", async (_r, u) => {
    m.user = u;
    const res = await call('GET', `/leave-balances/transactions?employeeId=${ASSOC2}`);
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('You can only view your own leave balance history.');
    expect(m.loadLeaveBalanceTransactions).not.toHaveBeenCalled();
  });

  it("lets an admin read any employee's history", async () => {
    const res = await call('GET', `/leave-balances/transactions?employeeId=${ASSOC2}`);
    expect(res.status).toBe(200);
    expect(m.loadLeaveBalanceTransactions).toHaveBeenCalledWith(ORG, ASSOC2);
  });
});

describe('POST /api/leave-balances/adjust', () => {
  const body = (over: Record<string, unknown> = {}) => ({ employeeId: ASSOC1, leaveTypeId: TYPE_CL, year: 2026, amount: 2, reason: 'Comp-off for weekend release', ...over });

  it.each([['manager', MANAGER], ['associate', ASSOCIATE]])('is admin-only (%s gets 403)', async (_r, u) => {
    m.user = u;
    expect((await call('POST', '/leave-balances/adjust', body())).status).toBe(403);
    expect(m.applyLeaveBalanceChange).not.toHaveBeenCalled();
  });

  it('credits days in a transaction with an audit reason and returns the updated balance', async () => {
    m.loadLeaveBalances.mockResolvedValue([balance(ASSOC1, TYPE_SL), balance(ASSOC1, TYPE_CL, { adjusted: 2, available: 14 })]);
    const res = await call('POST', '/leave-balances/adjust', body({ reason: '  Comp-off for weekend release  ' }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual(balance(ASSOC1, TYPE_CL, { adjusted: 2, available: 14 }));
    expect(m.EmployeeModel.exists).toHaveBeenCalledWith({ organisationId: ORG, _id: ASSOC1 });
    expect(m.LeaveType.exists).toHaveBeenCalledWith({ organisationId: ORG, _id: TYPE_CL });
    expect(m.applyLeaveBalanceChange).toHaveBeenCalledWith({
      organisationId: ORG, employeeId: ASSOC1, leaveTypeId: TYPE_CL, year: 2026, field: 'adjusted', delta: 2,
      type: 'adjustment', reason: 'Comp-off for weekend release', performedBy: ADMIN_ID, session: m.session,
    });
    expect(m.loadLeaveBalances).toHaveBeenCalledWith(ORG, 2026, [ASSOC1]);
  });

  it('deducts days with a negative amount and accepts numeric strings', async () => {
    await call('POST', '/leave-balances/adjust', body({ amount: '-1.5' }));
    expect(m.applyLeaveBalanceChange).toHaveBeenCalledWith(expect.objectContaining({ delta: -1.5 }));
  });

  it('defaults to the current year', async () => {
    await call('POST', '/leave-balances/adjust', body({ year: undefined }));
    expect(m.applyLeaveBalanceChange).toHaveBeenCalledWith(expect.objectContaining({ year: 2026 }));
    await call('POST', '/leave-balances/adjust', body({ year: '' }));
    expect(m.applyLeaveBalanceChange).toHaveBeenLastCalledWith(expect.objectContaining({ year: 2026 }));
  });

  it('adjusts a past year', async () => {
    await call('POST', '/leave-balances/adjust', body({ year: '2025' }));
    expect(m.applyLeaveBalanceChange).toHaveBeenCalledWith(expect.objectContaining({ year: 2025 }));
  });

  it('accepts adjustments of exactly ±365 days and a 500-character reason', async () => {
    expect((await call('POST', '/leave-balances/adjust', body({ amount: 365 }))).status).toBe(200);
    expect((await call('POST', '/leave-balances/adjust', body({ amount: -365, reason: 'r'.repeat(500) }))).status).toBe(200);
  });

  it('reports every missing field (no body)', async () => {
    const res = await call('POST', '/leave-balances/adjust');
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({
      employeeId: 'Select an employee.',
      leaveTypeId: 'Select a leave type.',
      amount: 'Enter a non-zero number of days (positive to credit, negative to deduct).',
      reason: 'A reason is required for every balance adjustment.',
    });
    expect(m.EmployeeModel.exists).not.toHaveBeenCalled();
  });

  it.each([0, 'abc', null, '   '])('rejects amount = %j', async (amount) => {
    const res = await call('POST', '/leave-balances/adjust', body({ amount }));
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({ amount: 'Enter a non-zero number of days (positive to credit, negative to deduct).' });
  });

  // Unbounded amounts used to be accepted (e.g. 1e12 days), corrupting the balance for good.
  it.each([366, -366, 1e12])('rejects an implausibly large adjustment (%s days)', async (amount) => {
    const res = await call('POST', '/leave-balances/adjust', body({ amount }));
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({ amount: 'Adjust by at most 365 days at a time.' });
    expect(m.applyLeaveBalanceChange).not.toHaveBeenCalled();
  });

  it('rejects a blank or over-long reason', async () => {
    expect((await call('POST', '/leave-balances/adjust', body({ reason: '   ' }))).body.fieldErrors)
      .toEqual({ reason: 'A reason is required for every balance adjustment.' });
    expect((await call('POST', '/leave-balances/adjust', body({ reason: 'r'.repeat(501) }))).body.fieldErrors)
      .toEqual({ reason: 'Use at most 500 characters.' });
  });

  it.each([1999, 2101, 2026.5, 'next'])('rejects year = %j without touching balances', async (year) => {
    const res = await call('POST', '/leave-balances/adjust', body({ year }));
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({ year: 'Enter a year between 2000 and 2100.' });
    expect(m.applyLeaveBalanceChange).not.toHaveBeenCalled();
  });

  it('returns 404 for an employee outside the organisation', async () => {
    m.EmployeeModel.exists.mockResolvedValue(null);
    const res = await call('POST', '/leave-balances/adjust', body({ employeeId: MISSING_ID }));
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Employee not found.');
    expect(m.applyLeaveBalanceChange).not.toHaveBeenCalled();
  });

  it('returns 404 for a leave type outside the organisation', async () => {
    m.LeaveType.exists.mockResolvedValue(null);
    const res = await call('POST', '/leave-balances/adjust', body({ leaveTypeId: MISSING_ID }));
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Leave type not found.');
    expect(m.applyLeaveBalanceChange).not.toHaveBeenCalled();
  });

  it('fails with 500 when the balance change fails (transaction aborted)', async () => {
    m.applyLeaveBalanceChange.mockRejectedValue(new Error('write conflict'));
    expect((await call('POST', '/leave-balances/adjust', body())).status).toBe(500);
    expect(m.loadLeaveBalances).not.toHaveBeenCalled();
  });
});
