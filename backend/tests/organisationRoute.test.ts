/**
 * Route tests for src/routes/organisation.ts (lookups, organisation settings, overtime policy).
 * The real router runs on an in-memory Express app mounted at /api, like server.ts; models,
 * transactions, locks and authentication are mocked, so no MongoDB connection is needed.
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express, { type NextFunction, type Request, type Response } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ------------------------------------------------------------------ fixtures

const ORG = '00000000-0000-4000-8000-0000000000aa';
const DEPT_ID = '00000000-0000-4000-8000-0000000000d1';
const LOC_ID = '00000000-0000-4000-8000-0000000000e1';
const CAL_ID = '00000000-0000-4000-8000-0000000000c1';
const MISSING_ID = '00000000-0000-4000-8000-0000000000ff';

const user = (systemRole: 'admin' | 'manager' | 'associate') => ({ id: `${systemRole}-1`, systemRole, organisationId: ORG, status: 'active' });
const ADMIN = user('admin');
const MANAGER = user('manager');
const ASSOCIATE = user('associate');

const DEFAULT_SETTINGS = {
  defaultWeeklyTarget: 40, defaultHoursPerDay: 8, hourIncrement: 0.5, requireDescription: true,
  allowWeekendEntry: true, submissionDeadline: 'Monday 10:00', reminderEnabled: true,
};
const DEFAULT_POLICY = {
  enabled: true, dailyThreshold: 8, weeklyThreshold: 40, weekendApplicable: true, holidayApplicable: true,
  weekdayMultiplier: 1.5, weekendMultiplier: 2, maxWeeklyOvertime: 12, requirePreApproval: false,
  approver: 'project_manager', autoFlag: true,
};

const dup = (index: string) => Object.assign(new Error(`E11000 duplicate key error collection: x index: ${index} dup key`), { code: 11000 });

// ------------------------------------------------------------------ mocks

const m = vi.hoisted(() => ({
  user: null as null | Record<string, unknown>,
  session: { id: 'fake-session' },
  orgRow: null as null | Record<string, unknown>,
  calendars: new Set<string>(),
  Organisation: { findById: vi.fn(), updateOne: vi.fn() },
  Department: { find: vi.fn(), create: vi.fn(), findOne: vi.fn(), deleteOne: vi.fn() },
  WorkLocation: { find: vi.fn(), create: vi.fn(), findOne: vi.fn(), findOneAndUpdate: vi.fn(), deleteOne: vi.fn() },
  EmployeeModel: { countDocuments: vi.fn() },
  Calendar: { exists: vi.fn() },
  lockDoc: vi.fn(),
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
  lockDoc: m.lockDoc,
}));

vi.mock('../src/models/organisation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/organisation.js')>()),
  Organisation: m.Organisation,
  Department: m.Department,
  WorkLocation: m.WorkLocation,
}));
vi.mock('../src/models/employee.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/employee.js')>()),
  EmployeeModel: m.EmployeeModel,
}));
vi.mock('../src/models/calendar.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/calendar.js')>()),
  Calendar: m.Calendar,
}));

const { HttpError } = await import('../src/http.js');
const { CASE_INSENSITIVE } = await import('../src/models/common.js');
const { organisationRouter, readPolicy, readSettings } = await import('../src/routes/organisation.js');

/** A chainable, awaitable stand-in for a Mongoose query that resolves to `value`. */
function query<T>(value: T) {
  const chain = {
    collation: vi.fn(() => chain),
    sort: vi.fn(() => chain),
    select: vi.fn(() => chain),
    session: vi.fn(() => chain),
    lean: vi.fn(() => chain),
    exec: () => Promise.resolve(value),
    then: (resolve: (v: T) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(value).then(resolve, reject),
  };
  return chain;
}

// ------------------------------------------------------------------ server

let server: Server;
let root = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api', organisationRouter);
  app.get('/api/other', (_req, res) => { res.json({ ok: true }); }); // a route owned by another router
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
  root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T09:00:00Z'));
});

afterAll(async () => {
  vi.useRealTimers();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(root + path, {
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
  m.orgRow = { name: 'Acme Ltd', settings: {}, overtimePolicy: {} };
  m.calendars = new Set([CAL_ID]);

  m.withTransaction.mockImplementation((fn: (s: unknown) => Promise<unknown>) => fn(m.session));
  m.lockDoc.mockImplementation(async (model: unknown, filter: { organisationId: string; _id: string }) => {
    if (model === m.Calendar) return filter.organisationId === ORG && m.calendars.has(filter._id) ? { _id: filter._id } : null;
    throw new Error('lockDoc called with an unexpected model');
  });

  m.Organisation.findById.mockImplementation(() => query(m.orgRow));
  m.Organisation.updateOne.mockResolvedValue({ modifiedCount: 1 });
  m.Department.find.mockImplementation(() => query([{ _id: DEPT_ID, name: 'Engineering' }]));
  m.Department.create.mockImplementation(async (doc: Record<string, unknown>) => ({ _id: DEPT_ID, ...doc }));
  m.Department.findOne.mockImplementation(() => query({ name: 'Engineering' }));
  m.Department.deleteOne.mockResolvedValue({ deletedCount: 1 });
  m.WorkLocation.find.mockImplementation(() => query([
    { _id: LOC_ID, name: 'Bengaluru', country: 'IN', defaultCalendarId: CAL_ID },
    { _id: MISSING_ID, name: 'Remote', country: 'US' },
  ]));
  m.WorkLocation.create.mockImplementation(async ([doc]: Array<Record<string, unknown>>) => [
    { toObject: () => ({ _id: LOC_ID, ...doc }) },
  ]);
  m.WorkLocation.findOne.mockImplementation(() => query({ name: 'Bengaluru' }));
  m.WorkLocation.findOneAndUpdate.mockImplementation((_f: unknown, update: { $set: Record<string, unknown> }) =>
    query({ _id: LOC_ID, name: 'Bengaluru', ...update.$set }));
  m.WorkLocation.deleteOne.mockResolvedValue({ deletedCount: 1 });
  m.EmployeeModel.countDocuments.mockResolvedValue(0);
});

// =================================================================== auth

describe('authentication scope', () => {
  it.each(['/lookups', '/settings', '/policies/overtime'])('requires sign-in for GET %s', async (path) => {
    m.user = null;
    const res = await call('GET', path);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ message: 'Please sign in to continue.' });
  });

  it('does not require sign-in for other /api routes it is mounted alongside', async () => {
    m.user = null;
    const res = await call('GET', '/other');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  it.each([
    ['POST', '/lookups/departments'],
    ['DELETE', `/lookups/departments/${DEPT_ID}`],
    ['POST', '/lookups/work-locations'],
    ['PUT', `/lookups/work-locations/${LOC_ID}`],
    ['DELETE', `/lookups/work-locations/${LOC_ID}`],
    ['PUT', '/settings'],
    ['PUT', '/policies/overtime'],
  ])('only admins may %s %s', async (method, path) => {
    for (const u of [MANAGER, ASSOCIATE]) {
      m.user = u;
      const res = await call(method, path, {});
      expect(res.status).toBe(403);
      expect(res.body.message).toBe('You do not have permission to perform this action.');
    }
    expect(m.Department.create).not.toHaveBeenCalled();
    expect(m.Department.deleteOne).not.toHaveBeenCalled();
    expect(m.WorkLocation.create).not.toHaveBeenCalled();
    expect(m.WorkLocation.findOneAndUpdate).not.toHaveBeenCalled();
    expect(m.WorkLocation.deleteOne).not.toHaveBeenCalled();
    expect(m.Organisation.updateOne).not.toHaveBeenCalled();
  });
});

// ================================================================ lookups

describe('GET /api/lookups', () => {
  it('returns departments, work locations and the system enumerations to any signed-in user', async () => {
    m.user = ASSOCIATE;
    const res = await call('GET', '/lookups');
    expect(res.status).toBe(200);
    expect(res.body.departments).toEqual([{ id: DEPT_ID, name: 'Engineering' }]);
    expect(res.body.workLocations).toEqual([
      { id: LOC_ID, name: 'Bengaluru', country: 'IN', defaultCalendarId: CAL_ID },
      { id: MISSING_ID, name: 'Remote', country: 'US', defaultCalendarId: null },
    ]);
    expect(res.body.countries).toEqual([{ value: 'US', label: 'United States' }, { value: 'IN', label: 'India' }]);
    expect(res.body.roles.map((r: { value: string }) => r.value)).toEqual(['associate', 'manager', 'admin']);
    expect(res.body.overtimeApprovers.map((r: { value: string }) => r.value)).toEqual(['project_manager', 'reporting_manager', 'admin']);
    for (const key of ['employeeStatuses', 'projectStatuses', 'entryStatuses', 'timesheetStatuses', 'requestStatuses', 'leaveDurations', 'holidayTypes']) {
      expect(Array.isArray(res.body[key]) && res.body[key].length > 0).toBe(true);
    }
  });

  it('scopes to the organisation and sorts names case-insensitively', async () => {
    await call('GET', '/lookups');
    expect(m.Department.find).toHaveBeenCalledWith({ organisationId: ORG });
    expect(m.WorkLocation.find).toHaveBeenCalledWith({ organisationId: ORG });
    const depQuery = m.Department.find.mock.results[0]!.value;
    expect(depQuery.collation).toHaveBeenCalledWith(CASE_INSENSITIVE);
    expect(depQuery.sort).toHaveBeenCalledWith({ name: 1 });
    const locQuery = m.WorkLocation.find.mock.results[0]!.value;
    expect(locQuery.collation).toHaveBeenCalledWith(CASE_INSENSITIVE);
    expect(locQuery.sort).toHaveBeenCalledWith({ name: 1 });
  });

  it('returns empty lists for a new organisation', async () => {
    m.Department.find.mockImplementation(() => query([]));
    m.WorkLocation.find.mockImplementation(() => query([]));
    const res = await call('GET', '/lookups');
    expect(res.body.departments).toEqual([]);
    expect(res.body.workLocations).toEqual([]);
  });
});

// ============================================================ departments

describe('POST /api/lookups/departments', () => {
  it('creates a department with a trimmed name', async () => {
    const res = await call('POST', '/lookups/departments', { name: '  Finance  ' });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ id: DEPT_ID, name: 'Finance' });
    expect(m.Department.create).toHaveBeenCalledWith({ organisationId: ORG, name: 'Finance' });
  });

  it.each([undefined, {}, { name: '   ' }, { name: 42 }])('requires a name (body %j)', async (body) => {
    const res = await call('POST', '/lookups/departments', body);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'Please correct the highlighted fields.', fieldErrors: { name: 'Department name is required.' } });
    expect(m.Department.create).not.toHaveBeenCalled();
  });

  it('limits the name to 100 characters', async () => {
    expect((await call('POST', '/lookups/departments', { name: 'x'.repeat(100) })).status).toBe(201);
    const res = await call('POST', '/lookups/departments', { name: 'x'.repeat(101) });
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({ name: 'Use at most 100 characters.' });
  });

  it('reports a duplicate name (any case) as 409', async () => {
    m.Department.create.mockRejectedValue(dup('departments_name_key'));
    const res = await call('POST', '/lookups/departments', { name: 'engineering' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ message: 'Duplicate department.', fieldErrors: { name: 'This department already exists.' } });
  });

  it('passes other database errors through as 500', async () => {
    m.Department.create.mockRejectedValue(new Error('boom'));
    expect((await call('POST', '/lookups/departments', { name: 'Finance' })).status).toBe(500);
  });
});

describe('DELETE /api/lookups/departments/:id', () => {
  it('deletes an unused department', async () => {
    const res = await call('DELETE', `/lookups/departments/${DEPT_ID}`);
    expect(res.status).toBe(204);
    expect(m.Department.findOne).toHaveBeenCalledWith({ organisationId: ORG, _id: DEPT_ID });
    expect(m.EmployeeModel.countDocuments).toHaveBeenCalledWith({ organisationId: ORG, department: 'Engineering' });
    expect(m.Department.deleteOne).toHaveBeenCalledWith({ _id: DEPT_ID });
  });

  it('refuses while employees are assigned to it', async () => {
    m.EmployeeModel.countDocuments.mockResolvedValue(3);
    const res = await call('DELETE', `/lookups/departments/${DEPT_ID}`);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ message: 'Engineering is assigned to 3 employee(s) and cannot be removed.' });
    expect(m.Department.deleteOne).not.toHaveBeenCalled();
  });

  it('returns 404 for a malformed id without querying', async () => {
    const res = await call('DELETE', '/lookups/departments/not-a-uuid');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Department not found.' });
    expect(m.Department.findOne).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown department (or one in another organisation)', async () => {
    m.Department.findOne.mockImplementation(() => query(null));
    const res = await call('DELETE', `/lookups/departments/${MISSING_ID}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Department not found.' });
    expect(m.Department.deleteOne).not.toHaveBeenCalled();
  });
});

// ========================================================= work locations

describe('POST /api/lookups/work-locations', () => {
  it('creates a location inside a transaction, locking its default calendar', async () => {
    const res = await call('POST', '/lookups/work-locations', { name: ' Pune ', country: 'IN', defaultCalendarId: CAL_ID });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ id: LOC_ID, name: 'Pune', country: 'IN', defaultCalendarId: CAL_ID });
    expect(m.lockDoc).toHaveBeenCalledWith(m.Calendar, { organisationId: ORG, _id: CAL_ID }, m.session);
    expect(m.WorkLocation.create).toHaveBeenCalledWith(
      [{ organisationId: ORG, name: 'Pune', country: 'IN', defaultCalendarId: CAL_ID }],
      { session: m.session },
    );
    expect(m.withTransaction).toHaveBeenCalledTimes(1);
  });

  it('allows a location without a default calendar', async () => {
    const res = await call('POST', '/lookups/work-locations', { name: 'Austin', country: 'US', defaultCalendarId: '' });
    expect(res.status).toBe(201);
    expect(res.body.defaultCalendarId).toBeNull();
    expect(m.lockDoc).not.toHaveBeenCalled();
  });

  it('reports every invalid field (no body)', async () => {
    const res = await call('POST', '/lookups/work-locations');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      message: 'Please correct the highlighted fields.',
      fieldErrors: { name: 'Location name is required.', country: 'Select a country.' },
    });
    expect(m.WorkLocation.create).not.toHaveBeenCalled();
  });

  it('limits the name to 100 characters', async () => {
    expect((await call('POST', '/lookups/work-locations', { name: 'x'.repeat(100), country: 'US' })).status).toBe(201);
    const res = await call('POST', '/lookups/work-locations', { name: 'x'.repeat(101), country: 'US' });
    expect(res.body.fieldErrors).toEqual({ name: 'Use at most 100 characters.' });
  });

  it.each(['GB', 'us', '', 1])('rejects country %j', async (country) => {
    const res = await call('POST', '/lookups/work-locations', { name: 'Pune', country });
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({ country: 'Select a country.' });
  });

  it('rejects a malformed calendar id without a lookup', async () => {
    const res = await call('POST', '/lookups/work-locations', { name: 'Pune', country: 'IN', defaultCalendarId: 'cal-1' });
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({ defaultCalendarId: 'Unknown calendar.' });
    expect(m.lockDoc).not.toHaveBeenCalled();
  });

  it('rejects an unknown (or deleted, or other-organisation) calendar', async () => {
    const res = await call('POST', '/lookups/work-locations', { name: 'Pune', country: 'IN', defaultCalendarId: MISSING_ID });
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({ defaultCalendarId: 'Unknown calendar.' });
    expect(m.WorkLocation.create).not.toHaveBeenCalled();
  });

  it('checks the calendar inside the same transaction as the insert (no race with calendar delete)', async () => {
    const order: string[] = [];
    m.withTransaction.mockImplementation(async (fn: (s: unknown) => Promise<unknown>) => {
      order.push('begin');
      const result = await fn(m.session);
      order.push('commit');
      return result;
    });
    m.lockDoc.mockImplementation(async () => { order.push('lock-calendar'); return { _id: CAL_ID }; });
    m.WorkLocation.create.mockImplementation(async ([doc]: Array<Record<string, unknown>>) => {
      order.push('insert');
      return [{ toObject: () => ({ _id: LOC_ID, ...doc }) }];
    });
    await call('POST', '/lookups/work-locations', { name: 'Pune', country: 'IN', defaultCalendarId: CAL_ID });
    expect(order).toEqual(['begin', 'lock-calendar', 'insert', 'commit']);
  });

  it('reports a duplicate name as 409', async () => {
    m.WorkLocation.create.mockRejectedValue(dup('work_locations_name_key'));
    const res = await call('POST', '/lookups/work-locations', { name: 'bengaluru', country: 'IN' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ message: 'Duplicate location.', fieldErrors: { name: 'This location already exists.' } });
  });

  it('passes other database errors through as 500', async () => {
    m.WorkLocation.create.mockRejectedValue(new Error('boom'));
    expect((await call('POST', '/lookups/work-locations', { name: 'Pune', country: 'IN' })).status).toBe(500);
  });
});

describe('PUT /api/lookups/work-locations/:id', () => {
  it('updates country and default calendar but never the name', async () => {
    const res = await call('PUT', `/lookups/work-locations/${LOC_ID}`, { name: 'Renamed', country: 'US', defaultCalendarId: CAL_ID });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: LOC_ID, name: 'Bengaluru', country: 'US', defaultCalendarId: CAL_ID });
    expect(m.WorkLocation.findOneAndUpdate).toHaveBeenCalledWith(
      { organisationId: ORG, _id: LOC_ID },
      { $set: { country: 'US', defaultCalendarId: CAL_ID } },
      { session: m.session, returnDocument: 'after', runValidators: true },
    );
    expect(m.lockDoc).toHaveBeenCalledWith(m.Calendar, { organisationId: ORG, _id: CAL_ID }, m.session);
  });

  it('does not require a name and can clear the default calendar', async () => {
    const res = await call('PUT', `/lookups/work-locations/${LOC_ID}`, { country: 'IN', defaultCalendarId: null });
    expect(res.status).toBe(200);
    expect(res.body.defaultCalendarId).toBeNull();
  });

  it('validates country and calendar', async () => {
    const res = await call('PUT', `/lookups/work-locations/${LOC_ID}`, { country: 'XX', defaultCalendarId: MISSING_ID });
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({ country: 'Select a country.', defaultCalendarId: 'Unknown calendar.' });
    expect(m.WorkLocation.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('still rejects an over-long name even though it is ignored', async () => {
    const res = await call('PUT', `/lookups/work-locations/${LOC_ID}`, { name: 'x'.repeat(101), country: 'IN' });
    expect(res.body.fieldErrors).toEqual({ name: 'Use at most 100 characters.' });
  });

  it('returns 404 for a malformed id', async () => {
    const res = await call('PUT', '/lookups/work-locations/bad', { country: 'IN' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Work location not found.' });
    expect(m.withTransaction).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown location', async () => {
    m.WorkLocation.findOneAndUpdate.mockImplementation(() => query(null));
    const res = await call('PUT', `/lookups/work-locations/${MISSING_ID}`, { country: 'IN' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Work location not found.' });
  });
});

describe('DELETE /api/lookups/work-locations/:id', () => {
  it('deletes an unused location', async () => {
    const res = await call('DELETE', `/lookups/work-locations/${LOC_ID}`);
    expect(res.status).toBe(204);
    expect(m.WorkLocation.findOne).toHaveBeenCalledWith({ organisationId: ORG, _id: LOC_ID });
    expect(m.EmployeeModel.countDocuments).toHaveBeenCalledWith({ organisationId: ORG, workLocation: 'Bengaluru' });
    expect(m.WorkLocation.deleteOne).toHaveBeenCalledWith({ _id: LOC_ID });
  });

  it('refuses while employees are assigned to it', async () => {
    m.EmployeeModel.countDocuments.mockResolvedValue(1);
    const res = await call('DELETE', `/lookups/work-locations/${LOC_ID}`);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ message: 'Bengaluru is assigned to 1 employee(s) and cannot be removed.' });
    expect(m.WorkLocation.deleteOne).not.toHaveBeenCalled();
  });

  it('returns 404 for malformed and unknown ids', async () => {
    expect((await call('DELETE', '/lookups/work-locations/zzz')).status).toBe(404);
    m.WorkLocation.findOne.mockImplementation(() => query(null));
    const res = await call('DELETE', `/lookups/work-locations/${MISSING_ID}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Work location not found.' });
    expect(m.WorkLocation.deleteOne).not.toHaveBeenCalled();
  });
});

// =============================================================== settings

describe('GET /api/settings', () => {
  it('returns the defaults merged with stored values, to any signed-in user', async () => {
    m.user = ASSOCIATE;
    m.orgRow = { name: 'Acme Ltd', settings: { hourIncrement: 0.25, reminderEnabled: false } };
    const res = await call('GET', '/settings');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ organisationName: 'Acme Ltd', ...DEFAULT_SETTINGS, hourIncrement: 0.25, reminderEnabled: false });
    expect(m.Organisation.findById).toHaveBeenCalledWith(ORG);
  });

  it('uses every default when no settings are stored', async () => {
    m.orgRow = { name: 'Acme Ltd' };
    expect((await call('GET', '/settings')).body).toEqual({ organisationName: 'Acme Ltd', ...DEFAULT_SETTINGS });
  });

  it('returns 404 when the organisation is missing', async () => {
    m.orgRow = null;
    const res = await call('GET', '/settings');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Organisation not found.' });
  });
});

describe('PUT /api/settings', () => {
  const body = (over: Record<string, unknown> = {}) => ({ organisationName: 'Acme Ltd', ...DEFAULT_SETTINGS, ...over });

  it('saves the name and settings, then returns the stored result', async () => {
    m.Organisation.updateOne.mockImplementation(async (_f: unknown, update: { $set: { name: string; settings: Record<string, unknown> } }) => {
      m.orgRow = { name: update.$set.name, settings: update.$set.settings };
      return { modifiedCount: 1 };
    });
    const res = await call('PUT', '/settings', body({ organisationName: '  Acme Global ', submissionDeadline: ' Friday 18:00 ', hourIncrement: 1 }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ organisationName: 'Acme Global', ...DEFAULT_SETTINGS, submissionDeadline: 'Friday 18:00', hourIncrement: 1 });
    expect(m.Organisation.updateOne).toHaveBeenCalledWith(
      { _id: ORG },
      { $set: { name: 'Acme Global', settings: { ...DEFAULT_SETTINGS, submissionDeadline: 'Friday 18:00', hourIncrement: 1 } } },
      { runValidators: true },
    );
  });

  it('never stores unknown keys sent by the client', async () => {
    await call('PUT', '/settings', body({ evil: true, organisationId: 'x' }));
    const stored = m.Organisation.updateOne.mock.calls[0]![1].$set.settings;
    expect(Object.keys(stored).sort()).toEqual(Object.keys(DEFAULT_SETTINGS).sort());
  });

  it('reports every invalid field (no body)', async () => {
    const res = await call('PUT', '/settings');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      message: 'Please correct the highlighted fields.',
      fieldErrors: {
        organisationName: 'Organisation name is required.',
        defaultWeeklyTarget: 'Enter between 1 and 60 hours.',
        defaultHoursPerDay: 'Enter between 1 and 12 hours.',
        hourIncrement: 'Use 0.25, 0.5 or 1 hour.',
        requireDescription: 'Must be true or false.',
        allowWeekendEntry: 'Must be true or false.',
        reminderEnabled: 'Must be true or false.',
      },
    });
    expect(m.Organisation.updateOne).not.toHaveBeenCalled();
  });

  it.each([
    ['organisationName', 'A', 'Use between 2 and 150 characters.'],
    ['organisationName', 'x'.repeat(151), 'Use between 2 and 150 characters.'],
    ['defaultWeeklyTarget', 0, 'Enter between 1 and 60 hours.'],
    ['defaultWeeklyTarget', 0.5, 'Enter between 1 and 60 hours.'], // below the documented minimum of 1
    ['defaultWeeklyTarget', 61, 'Enter between 1 and 60 hours.'],
    ['defaultWeeklyTarget', '40', 'Enter between 1 and 60 hours.'], // numbers only, no strings
    ['defaultHoursPerDay', 0.01, 'Enter between 1 and 12 hours.'],
    ['defaultHoursPerDay', 12.5, 'Enter between 1 and 12 hours.'],
    ['defaultHoursPerDay', null, 'Enter between 1 and 12 hours.'],
    ['hourIncrement', 0.1, 'Use 0.25, 0.5 or 1 hour.'],
    ['hourIncrement', '0.5', 'Use 0.25, 0.5 or 1 hour.'],
    ['requireDescription', 'true', 'Must be true or false.'],
    ['allowWeekendEntry', 1, 'Must be true or false.'],
    ['reminderEnabled', null, 'Must be true or false.'],
    ['submissionDeadline', 'x'.repeat(51), 'Use at most 50 characters.'],
  ])('rejects %s = %j', async (field, value, message) => {
    const res = await call('PUT', '/settings', body({ [field]: value }));
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({ [field]: message });
  });

  it('accepts the boundary values', async () => {
    for (const over of [
      { organisationName: 'AB', defaultWeeklyTarget: 1, defaultHoursPerDay: 1, hourIncrement: 0.25, submissionDeadline: '' },
      { organisationName: 'x'.repeat(150), defaultWeeklyTarget: 60, defaultHoursPerDay: 12, submissionDeadline: 'x'.repeat(50) },
    ]) {
      expect((await call('PUT', '/settings', body(over))).status).toBe(200);
    }
  });

  it('reports a name already used by another organisation as 409', async () => {
    m.Organisation.updateOne.mockRejectedValue(dup('organisations_name_key'));
    const res = await call('PUT', '/settings', body());
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      message: 'This organisation name is already in use.',
      fieldErrors: { organisationName: 'This organisation name is already in use.' },
    });
  });

  it('passes other database errors through as 500', async () => {
    m.Organisation.updateOne.mockRejectedValue(new Error('boom'));
    expect((await call('PUT', '/settings', body())).status).toBe(500);
  });
});

// ======================================================== overtime policy

describe('GET /api/policies/overtime', () => {
  it('returns the defaults merged with stored values, to any signed-in user', async () => {
    m.user = MANAGER;
    m.orgRow = { overtimePolicy: { enabled: false, approver: 'admin' } };
    const res = await call('GET', '/policies/overtime');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ...DEFAULT_POLICY, enabled: false, approver: 'admin' });
  });

  it('uses every default when no policy is stored', async () => {
    m.orgRow = {};
    expect((await call('GET', '/policies/overtime')).body).toEqual(DEFAULT_POLICY);
  });

  it('returns 404 when the organisation is missing', async () => {
    m.orgRow = null;
    expect((await call('GET', '/policies/overtime')).status).toBe(404);
  });
});

describe('PUT /api/policies/overtime', () => {
  const body = (over: Record<string, unknown> = {}) => ({ ...DEFAULT_POLICY, ...over });

  it('saves the policy and returns the stored result', async () => {
    m.Organisation.updateOne.mockImplementation(async (_f: unknown, update: { $set: { overtimePolicy: Record<string, unknown> } }) => {
      m.orgRow = { overtimePolicy: update.$set.overtimePolicy };
      return { modifiedCount: 1 };
    });
    const policy = body({ enabled: false, approver: ' reporting_manager ', weekendMultiplier: 3, extra: 'ignored' });
    const res = await call('PUT', '/policies/overtime', policy);
    expect(res.status).toBe(200);
    const expected = { ...DEFAULT_POLICY, enabled: false, approver: 'reporting_manager', weekendMultiplier: 3 };
    expect(res.body).toEqual(expected);
    expect(m.Organisation.updateOne).toHaveBeenCalledWith({ _id: ORG }, { $set: { overtimePolicy: expected } });
  });

  it('reports every invalid field (no body)', async () => {
    const res = await call('PUT', '/policies/overtime');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      message: 'Please correct the highlighted policy values.',
      fieldErrors: {
        enabled: 'Must be true or false.',
        weekendApplicable: 'Must be true or false.',
        holidayApplicable: 'Must be true or false.',
        requirePreApproval: 'Must be true or false.',
        autoFlag: 'Must be true or false.',
        dailyThreshold: 'Enter between 1 and 24 hours.',
        weeklyThreshold: 'Enter between 1 and 168 hours.',
        weekdayMultiplier: 'Enter between 1 and 5.',
        weekendMultiplier: 'Enter between 1 and 5.',
        maxWeeklyOvertime: 'Enter between 0 and 60 hours.',
        approver: 'Select an approver.',
      },
    });
    expect(m.Organisation.updateOne).not.toHaveBeenCalled();
  });

  it.each([
    ['dailyThreshold', 0, 'Enter between 1 and 24 hours.'],
    ['dailyThreshold', 0.01, 'Enter between 1 and 24 hours.'], // would flag nearly every hour as overtime
    ['dailyThreshold', 24.5, 'Enter between 1 and 24 hours.'],
    ['weeklyThreshold', 0.5, 'Enter between 1 and 168 hours.'],
    ['weeklyThreshold', 169, 'Enter between 1 and 168 hours.'],
    ['weekdayMultiplier', 0.99, 'Enter between 1 and 5.'],
    ['weekdayMultiplier', 5.01, 'Enter between 1 and 5.'],
    ['weekendMultiplier', '2', 'Enter between 1 and 5.'],
    ['maxWeeklyOvertime', -1, 'Enter between 0 and 60 hours.'],
    ['maxWeeklyOvertime', 61, 'Enter between 0 and 60 hours.'],
    ['approver', 'hr', 'Select an approver.'],
    ['approver', '', 'Select an approver.'],
    ['enabled', 'yes', 'Must be true or false.'],
    ['autoFlag', 0, 'Must be true or false.'],
  ])('rejects %s = %j', async (field, value, message) => {
    const res = await call('PUT', '/policies/overtime', body({ [field]: value }));
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({ [field]: message });
  });

  it('accepts the boundary values and every approver', async () => {
    for (const over of [
      { dailyThreshold: 1, weeklyThreshold: 1, weekdayMultiplier: 1, weekendMultiplier: 1, maxWeeklyOvertime: 0, approver: 'admin' },
      { dailyThreshold: 24, weeklyThreshold: 168, weekdayMultiplier: 5, weekendMultiplier: 5, maxWeeklyOvertime: 60, approver: 'project_manager' },
      { approver: 'reporting_manager' },
    ]) {
      expect((await call('PUT', '/policies/overtime', body(over))).status).toBe(200);
    }
  });
});

// ================================================== exported read helpers

describe('readSettings / readPolicy (used by other routes)', () => {
  it('merge stored values over the defaults', async () => {
    m.orgRow = { name: 'Acme Ltd', settings: { defaultWeeklyTarget: 37.5 }, overtimePolicy: { maxWeeklyOvertime: 0 } };
    expect(await readSettings(ORG)).toEqual({ organisationName: 'Acme Ltd', ...DEFAULT_SETTINGS, defaultWeeklyTarget: 37.5 });
    expect(await readPolicy(ORG)).toEqual({ ...DEFAULT_POLICY, maxWeeklyOvertime: 0 });
  });

  it('throw 404 for an unknown organisation', async () => {
    m.orgRow = null;
    await expect(readSettings(ORG)).rejects.toMatchObject({ status: 404, message: 'Organisation not found.' });
    await expect(readPolicy(ORG)).rejects.toMatchObject({ status: 404, message: 'Organisation not found.' });
  });
});
