/**
 * Route tests for src/routes/allocations.ts. The real router runs on an in-memory Express app;
 * the database layer (models, transactions, locks, calendars/leave loaders, scope helpers) and
 * authentication are mocked, so no MongoDB connection is needed.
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
const ASSOC1 = '00000000-0000-4000-8000-000000000011';
const ASSOC2 = '00000000-0000-4000-8000-000000000012';
const ASSOC3 = '00000000-0000-4000-8000-000000000013';
const INACTIVE_ASSOC = '00000000-0000-4000-8000-000000000014';
const P1 = '00000000-0000-4000-8000-0000000000a1';
const P2 = '00000000-0000-4000-8000-0000000000a2';
const ALLOC_ID = '00000000-0000-4000-8000-0000000000f1';
const MISSING_ID = '00000000-0000-4000-8000-0000000000ff';

const user = (id: string, systemRole: 'admin' | 'manager' | 'associate') => ({ id, systemRole, organisationId: ORG, name: id, status: 'active' });
const ADMIN = user(ADMIN_ID, 'admin');
const MANAGER = user(MANAGER_ID, 'manager');
const ASSOCIATE = user(ASSOC3, 'associate');

// ------------------------------------------------------------------ mocks

const m = vi.hoisted(() => ({
  user: null as null | Record<string, unknown>,
  project: null as null | Record<string, unknown>,
  employees: {} as Record<string, Record<string, unknown>>,
  existing: null as null | Record<string, unknown>,
  allDocs: [] as Array<Record<string, unknown>>,
  associateIds: [] as string[],
  others: [] as Array<Record<string, unknown>>,
  session: { id: 'fake-session' },
  AllocationModel: { find: vi.fn(), exists: vi.fn(), create: vi.fn(), findOneAndUpdate: vi.fn(), deleteOne: vi.fn() },
  Project: { findOne: vi.fn() },
  EmployeeModel: { find: vi.fn() },
  TimesheetModel: { distinct: vi.fn() },
  lockDoc: vi.fn(),
  loadCalendars: vi.fn(),
  loadApprovedLeaves: vi.fn(),
  managedProjectIds: vi.fn(),
  teamEmployeeIds: vi.fn(),
}));

vi.mock('../src/mongo.js', () => ({
  withTransaction: (fn: (s: unknown) => Promise<unknown>) => fn(m.session),
  isDbUnavailable: () => false,
  uniqueViolation: () => null,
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
  loadApprovedLeaves: m.loadApprovedLeaves,
}));

vi.mock('../src/models/project.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/project.js')>()),
  AllocationModel: m.AllocationModel,
  Project: m.Project,
}));

vi.mock('../src/models/employee.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/employee.js')>()),
  EmployeeModel: m.EmployeeModel,
}));

vi.mock('../src/models/timesheet.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/timesheet.js')>()),
  TimesheetModel: m.TimesheetModel,
}));

vi.mock('../src/scope.js', () => ({
  managedProjectIds: m.managedProjectIds,
  teamEmployeeIds: m.teamEmployeeIds,
}));

const { HttpError } = await import('../src/http.js');
const { allocationsRouter } = await import('../src/routes/allocations.js');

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

// ------------------------------------------------------------------ server

let server: Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/allocations', allocationsRouter);
  // Same response shape as the error handler in src/server.ts.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ message: err.message, ...(err.fieldErrors ? { fieldErrors: err.fieldErrors } : {}) });
      return;
    }
    res.status(500).json({ message: String(err) });
  });
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/allocations`;

  // Wednesday 9 Dec 2026 → the current week starts Monday 7 Dec 2026.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 9, 10, 0, 0));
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
  return { status: res.status, body: (text ? JSON.parse(text) : null) as any };
}

const validBody = (over: Record<string, unknown> = {}) => ({
  employeeId: ASSOC1,
  projectId: P1,
  projectRole: 'Developer',
  weeklyHours: 20,
  startDate: '2026-12-14',
  endDate: '2026-12-31',
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  m.user = ADMIN;
  m.project = { _id: P1, managerId: MANAGER_ID, status: 'active', startDate: '2026-01-01', endDate: '2027-06-30' };
  m.employees = {
    [ASSOC1]: { _id: ASSOC1, status: 'active', systemRole: 'associate', weeklyCapacity: 40, calendarId: null },
    [INACTIVE_ASSOC]: { _id: INACTIVE_ASSOC, status: 'inactive', systemRole: 'associate', weeklyCapacity: 40, calendarId: null },
    [MANAGER_ID]: { _id: MANAGER_ID, status: 'active', systemRole: 'manager', weeklyCapacity: 40, calendarId: null },
  };
  m.existing = {
    _id: ALLOC_ID, organisationId: ORG, employeeId: ASSOC1, projectId: P1, projectRole: 'Developer',
    weeklyHours: 20, startDate: '2026-12-14', endDate: '2026-12-31',
  };
  m.allDocs = [];
  m.associateIds = [];
  m.others = [];

  m.lockDoc.mockImplementation(async (model: unknown, filter: { _id: string }) => {
    if (model === m.Project) return m.project;
    if (model === m.EmployeeModel) return m.employees[filter._id] ?? null;
    if (model === m.AllocationModel) return m.existing && m.existing._id === filter._id ? m.existing : null;
    throw new Error('lockDoc called with an unexpected model');
  });
  m.loadCalendars.mockResolvedValue(new Map());
  m.loadApprovedLeaves.mockResolvedValue([]);
  m.AllocationModel.find.mockImplementation((filter: Record<string, unknown>) =>
    query('organisationId' in filter ? m.allDocs : m.others));
  m.AllocationModel.exists.mockImplementation(() => query(null));
  m.AllocationModel.create.mockImplementation(async ([doc]: Array<Record<string, unknown>>) => [
    { toObject: () => ({ _id: ALLOC_ID, ...doc, createdAt: new Date('2026-12-09T10:00:00Z'), updatedAt: new Date('2026-12-09T10:00:00Z') }) },
  ]);
  m.AllocationModel.findOneAndUpdate.mockImplementation((_f: unknown, update: { $set: Record<string, unknown> }) =>
    query({ ...m.existing, ...update.$set }));
  m.AllocationModel.deleteOne.mockImplementation(() => query({ deletedCount: 1 }));
  m.Project.findOne.mockImplementation(() => query(m.project));
  m.EmployeeModel.find.mockImplementation(() => query(m.associateIds.map((_id) => ({ _id }))));
  m.TimesheetModel.distinct.mockImplementation(() => query([]));
  m.managedProjectIds.mockResolvedValue(new Set<string>());
  m.teamEmployeeIds.mockResolvedValue(new Set<string>());
});

// ======================================================================= GET

describe('GET /api/allocations', () => {
  const doc = (id: string, employeeId: string, projectId: string) =>
    ({ _id: id, employeeId, projectId, projectRole: 'Dev', weeklyHours: 10, startDate: '2026-12-01', endDate: '2026-12-31' });

  beforeEach(() => {
    m.allDocs = [
      doc('a1', ASSOC1, P1),
      doc('a2', ASSOC2, P2),
      doc('a3', ASSOC3, P2),
      doc('a4', MANAGER_ID, P1), // legacy allocation of a non-associate: never returned
    ];
    m.associateIds = [ASSOC1, ASSOC2, ASSOC3];
  });

  const ids = (list: Array<{ id: string }>) => list.map((a) => a.id);

  it('requires authentication', async () => {
    m.user = null;
    const res = await call('GET');
    expect(res.status).toBe(401);
  });

  it('returns every associate allocation in the organisation to an admin, in the API shape', async () => {
    const res = await call('GET');
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual(['a1', 'a2', 'a3']);
    expect(res.body[0]).toEqual({
      id: 'a1', employeeId: ASSOC1, projectId: P1, projectRole: 'Dev', weeklyHours: 10,
      startDate: '2026-12-01', endDate: '2026-12-31', createdBy: null, updatedBy: null,
      createdAt: '1970-01-01T00:00:00.000Z', updatedAt: '1970-01-01T00:00:00.000Z',
    });
    expect(m.AllocationModel.find).toHaveBeenCalledWith({ organisationId: ORG });
    expect(m.EmployeeModel.find).toHaveBeenCalledWith({ organisationId: ORG, systemRole: 'associate' });
    expect(m.managedProjectIds).not.toHaveBeenCalled();
  });

  it('excludes allocations of non-associates', async () => {
    const res = await call('GET', `?employeeId=${MANAGER_ID}`);
    expect(res.body).toEqual([]);
  });

  it('shows a manager their projects and their team', async () => {
    m.user = MANAGER;
    m.managedProjectIds.mockResolvedValue(new Set([P1]));
    m.teamEmployeeIds.mockResolvedValue(new Set([ASSOC2]));
    const res = await call('GET');
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual(['a1', 'a2']);
  });

  it('shows an associate only their own allocations', async () => {
    m.user = ASSOCIATE;
    const res = await call('GET');
    expect(ids(res.body)).toEqual(['a3']);
    expect(m.managedProjectIds).not.toHaveBeenCalled();
  });

  it('filters by employeeId and projectId', async () => {
    expect(ids((await call('GET', `?employeeId=${ASSOC2}`)).body)).toEqual(['a2']);
    expect(ids((await call('GET', `?projectId=${P2}`)).body)).toEqual(['a2', 'a3']);
    expect(ids((await call('GET', `?employeeId=${ASSOC3}&projectId=${P2}`)).body)).toEqual(['a3']);
    expect(ids((await call('GET', `?employeeId=${ASSOC1}&projectId=${P2}`)).body)).toEqual([]);
  });

  it('applies the role scope before query filters', async () => {
    m.user = ASSOCIATE;
    expect((await call('GET', `?employeeId=${ASSOC1}`)).body).toEqual([]);
  });
});

// ====================================================================== POST

describe('POST /api/allocations', () => {
  describe('access', () => {
    it('requires authentication', async () => {
      m.user = null;
      expect((await call('POST', '', validBody())).status).toBe(401);
    });

    it('rejects associates', async () => {
      m.user = ASSOCIATE;
      const res = await call('POST', '', validBody());
      expect(res.status).toBe(403);
      expect(res.body.message).toBe('You do not have permission to perform this action.');
    });

    it('rejects a manager allocating to a project they do not manage', async () => {
      m.user = MANAGER;
      m.project = { ...m.project, managerId: OTHER_MANAGER_ID };
      const res = await call('POST', '', validBody());
      expect(res.status).toBe(403);
      expect(res.body.message).toBe('You can only allocate resources to projects you manage.');
      expect(m.AllocationModel.create).not.toHaveBeenCalled();
    });

    it('rejects a manager when the project does not exist', async () => {
      m.user = MANAGER;
      m.project = null;
      expect((await call('POST', '', validBody())).status).toBe(403);
    });

    it('lets a manager allocate to their own project', async () => {
      m.user = MANAGER;
      const res = await call('POST', '', validBody());
      expect(res.status).toBe(201);
      expect(res.body.createdBy).toBe(MANAGER_ID);
    });

    it('lets an admin allocate to any project', async () => {
      m.project = { ...m.project, managerId: OTHER_MANAGER_ID };
      expect((await call('POST', '', validBody())).status).toBe(201);
    });
  });

  describe('success', () => {
    it('creates the allocation inside the transaction and returns 201', async () => {
      const res = await call('POST', '', validBody());
      expect(res.status).toBe(201);
      expect(res.body).toEqual({
        id: ALLOC_ID, employeeId: ASSOC1, projectId: P1, projectRole: 'Developer', weeklyHours: 20,
        startDate: '2026-12-14', endDate: '2026-12-31', createdBy: ADMIN_ID, updatedBy: null,
        createdAt: '2026-12-09T10:00:00.000Z', updatedAt: '2026-12-09T10:00:00.000Z',
      });
      expect(m.AllocationModel.create).toHaveBeenCalledWith(
        [{ employeeId: ASSOC1, projectId: P1, projectRole: 'Developer', weeklyHours: 20, startDate: '2026-12-14', endDate: '2026-12-31', organisationId: ORG, createdBy: ADMIN_ID }],
        { session: m.session },
      );
      expect(m.lockDoc).toHaveBeenCalledWith(m.Project, { organisationId: ORG, _id: P1 }, m.session);
      expect(m.lockDoc).toHaveBeenCalledWith(m.EmployeeModel, { organisationId: ORG, _id: ASSOC1 }, m.session);
    });

    it('defaults the project role and trims text fields', async () => {
      const res = await call('POST', '', validBody({ projectRole: '   ', employeeId: ` ${ASSOC1} ` }));
      expect(res.status).toBe(201);
      expect(res.body.projectRole).toBe('Team member');
      expect(res.body.employeeId).toBe(ASSOC1);
    });

    it('accepts numeric strings and the 0.5 / 60 hour bounds', async () => {
      expect((await call('POST', '', validBody({ weeklyHours: '8' }))).body.weeklyHours).toBe(8);
      expect((await call('POST', '', validBody({ weeklyHours: 0.5 }))).status).toBe(201);
      m.employees[ASSOC1] = { ...m.employees[ASSOC1], weeklyCapacity: 60 };
      expect((await call('POST', '', validBody({ weeklyHours: 60 }))).status).toBe(201);
    });

    it('accepts a project role of exactly 100 characters', async () => {
      expect((await call('POST', '', validBody({ projectRole: 'x'.repeat(100) }))).status).toBe(201);
    });

    it('accepts an allocation spanning the full project dates', async () => {
      m.project = { ...m.project, startDate: '2026-12-14', endDate: '2026-12-31' };
      expect((await call('POST', '', validBody())).status).toBe(201);
    });
  });

  describe('validation', () => {
    it('rejects a missing body with a project error', async () => {
      const res = await call('POST');
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ message: 'Please correct the highlighted fields.', fieldErrors: { projectId: 'Select a project.' } });
      expect(m.lockDoc).not.toHaveBeenCalled();
    });

    it('rejects a malformed project id before touching the database', async () => {
      const res = await call('POST', '', validBody({ projectId: 'not-a-uuid' }));
      expect(res.status).toBe(400);
      expect(res.body.fieldErrors).toEqual({ projectId: 'Select a project.' });
      expect(m.lockDoc).not.toHaveBeenCalled();
    });

    it('rejects an unknown project (admin)', async () => {
      m.project = null;
      const res = await call('POST', '', validBody());
      expect(res.status).toBe(400);
      expect(res.body.fieldErrors).toEqual({ projectId: 'Select a project.' });
    });

    it('rejects a project that is not active', async () => {
      m.project = { ...m.project, status: 'on_hold' };
      const res = await call('POST', '', validBody());
      expect(res.status).toBe(400);
      expect(res.body.fieldErrors).toEqual({ projectId: 'Allocations can only be added to active projects.' });
    });

    it('rejects a malformed employee id without looking it up', async () => {
      const res = await call('POST', '', validBody({ employeeId: 'abc' }));
      expect(res.status).toBe(400);
      expect(res.body.fieldErrors).toEqual({ employeeId: 'Select an active employee.' });
      expect(m.lockDoc).toHaveBeenCalledTimes(1); // project only
    });

    it('rejects an unknown employee', async () => {
      const res = await call('POST', '', validBody({ employeeId: MISSING_ID }));
      expect(res.body.fieldErrors).toEqual({ employeeId: 'Select an active employee.' });
    });

    it('rejects an inactive employee', async () => {
      const res = await call('POST', '', validBody({ employeeId: INACTIVE_ASSOC }));
      expect(res.body.fieldErrors).toEqual({ employeeId: 'Select an active employee.' });
    });

    it('rejects allocating a non-associate', async () => {
      const res = await call('POST', '', validBody({ employeeId: MANAGER_ID }));
      expect(res.status).toBe(400);
      expect(res.body.fieldErrors).toEqual({ employeeId: 'Only associates can be allocated to a project.' });
    });

    it('rejects a project role longer than 100 characters', async () => {
      const res = await call('POST', '', validBody({ projectRole: 'x'.repeat(101) }));
      expect(res.body.fieldErrors).toEqual({ projectRole: 'Use at most 100 characters.' });
    });

    it.each([0, -5, 60.5, 'abc', null])('rejects weeklyHours = %s', async (weeklyHours) => {
      const res = await call('POST', '', validBody({ weeklyHours }));
      expect(res.status).toBe(400);
      expect(res.body.fieldErrors).toEqual({ weeklyHours: 'Enter between 0.5 and 60 hours.' });
    });

    it('rejects hours that are not in 0.5-hour increments', async () => {
      const res = await call('POST', '', validBody({ weeklyHours: 7.25 }));
      expect(res.body.fieldErrors).toEqual({ weeklyHours: 'Use 0.5-hour increments.' });
    });

    it('rejects an invalid start date (and skips the end-date range checks)', async () => {
      const res = await call('POST', '', validBody({ startDate: '2026-02-30' }));
      expect(res.body.fieldErrors).toEqual({ startDate: 'Enter a valid start date.' });
    });

    it('rejects an invalid end date', async () => {
      const res = await call('POST', '', validBody({ endDate: '31/12/2026' }));
      expect(res.body.fieldErrors).toEqual({ endDate: 'Enter a valid end date.' });
    });

    it('rejects an end date before the start date', async () => {
      const res = await call('POST', '', validBody({ startDate: '2026-12-20', endDate: '2026-12-14' }));
      expect(res.body.fieldErrors).toEqual({ endDate: 'End date must be after the start date.' });
    });

    it('rejects a start date before the project starts', async () => {
      const res = await call('POST', '', validBody({ startDate: '2025-12-01' }));
      expect(res.body.fieldErrors).toEqual({ endDate: 'Must fall within the project dates (2026-01-01 to 2027-06-30).' });
    });

    it('rejects an end date after the project ends', async () => {
      const res = await call('POST', '', validBody({ endDate: '2027-07-01' }));
      expect(res.body.fieldErrors).toEqual({ endDate: 'Must fall within the project dates (2026-01-01 to 2027-06-30).' });
    });

    it('reports every invalid field at once', async () => {
      const res = await call('POST', '', { projectId: P1, employeeId: INACTIVE_ASSOC, projectRole: 'x'.repeat(101), weeklyHours: 0, startDate: '', endDate: '' });
      expect(res.status).toBe(400);
      expect(res.body.fieldErrors).toEqual({
        employeeId: 'Select an active employee.',
        projectRole: 'Use at most 100 characters.',
        weeklyHours: 'Enter between 0.5 and 60 hours.',
        startDate: 'Enter a valid start date.',
        endDate: 'Enter a valid end date.',
      });
      expect(m.AllocationModel.exists).not.toHaveBeenCalled();
      expect(m.AllocationModel.create).not.toHaveBeenCalled();
    });
  });

  describe('overlap', () => {
    it('rejects an overlapping allocation to the same project with 409', async () => {
      m.AllocationModel.exists.mockImplementation(() => query({ _id: 'other' }));
      const res = await call('POST', '', validBody());
      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        message: 'Overlapping allocation.',
        fieldErrors: { projectId: 'This employee already has an overlapping allocation to this project.' },
      });
      expect(m.AllocationModel.create).not.toHaveBeenCalled();
    });

    it('queries overlap by employee, project and date range (no id exclusion on create)', async () => {
      await call('POST', '', validBody());
      expect(m.AllocationModel.exists).toHaveBeenCalledWith({
        employeeId: ASSOC1, projectId: P1,
        startDate: { $lte: '2026-12-31' }, endDate: { $gte: '2026-12-14' },
      });
    });
  });

  describe('weekly capacity', () => {
    it('loads calendars, leave and other allocations for the checked weeks', async () => {
      await call('POST', '', validBody());
      expect(m.loadCalendars).toHaveBeenCalledWith(ORG, m.session);
      // Weeks 14, 21 and 28 Dec → range ends Sunday 3 Jan 2027.
      expect(m.loadApprovedLeaves).toHaveBeenCalledWith(ORG, '2026-12-14', '2027-01-03', m.session);
      expect(m.AllocationModel.find).toHaveBeenCalledWith({
        employeeId: ASSOC1, startDate: { $lte: '2027-01-03' }, endDate: { $gte: '2026-12-14' },
      });
    });

    it('rejects when another project pushes a later week over capacity', async () => {
      m.others = [{ weeklyHours: 25, startDate: '2026-12-21', endDate: '2026-12-27' }];
      const res = await call('POST', '', validBody());
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('This would allocate 45h against 40h expected for the week of 2026-12-21 — reduce hours on this or another project first.');
      expect(res.body.fieldErrors).toBeUndefined();
      expect(m.AllocationModel.create).not.toHaveBeenCalled();
    });

    it('allows filling exactly to capacity', async () => {
      m.others = [{ weeklyHours: 20, startDate: '2026-12-01', endDate: '2026-12-31' }];
      expect((await call('POST', '', validBody())).status).toBe(201);
    });

    it("reduces a week's capacity by holidays in the employee's calendar", async () => {
      m.employees[ASSOC1] = { ...m.employees[ASSOC1], calendarId: 'cal-1' };
      m.loadCalendars.mockResolvedValue(new Map([
        ['cal-1', { id: 'cal-1', workingDays: [1, 2, 3, 4, 5], hoursPerDay: 8, holidays: [{ date: '2026-12-25', name: 'Christmas', type: 'public' }] }],
      ]));
      m.others = [{ weeklyHours: 20, startDate: '2026-12-01', endDate: '2026-12-31' }];
      const res = await call('POST', '', validBody());
      expect(res.status).toBe(400);
      expect(res.body.message).toContain('40h against 32h expected for the week of 2026-12-21');
    });

    it("reduces a week's capacity by the employee's approved leave", async () => {
      m.loadApprovedLeaves.mockResolvedValue([{ employeeId: ASSOC1, date: '2026-12-15', hours: 8, status: 'approved' }]);
      m.others = [{ weeklyHours: 20, startDate: '2026-12-01', endDate: '2026-12-31' }];
      const res = await call('POST', '', validBody());
      expect(res.status).toBe(400);
      expect(res.body.message).toContain('40h against 32h expected for the week of 2026-12-14');
    });

    it("ignores other employees' leave", async () => {
      m.loadApprovedLeaves.mockResolvedValue([{ employeeId: ASSOC2, date: '2026-12-15', hours: 8, status: 'approved' }]);
      m.others = [{ weeklyHours: 20, startDate: '2026-12-01', endDate: '2026-12-31' }];
      expect((await call('POST', '', validBody())).status).toBe(201);
    });

    it('starts checking from the current week for allocations that began in the past', async () => {
      m.others = [{ weeklyHours: 40, startDate: '2026-11-02', endDate: '2026-11-08' }]; // past week: not re-checked
      const res = await call('POST', '', validBody({ startDate: '2026-11-02' }));
      expect(res.status).toBe(201);
      expect(m.loadApprovedLeaves).toHaveBeenCalledWith(ORG, '2026-12-07', '2027-01-03', m.session);
    });

    it('skips the capacity check entirely for an allocation wholly in the past', async () => {
      const res = await call('POST', '', validBody({ startDate: '2026-11-02', endDate: '2026-11-20' }));
      expect(res.status).toBe(201);
      expect(m.loadCalendars).not.toHaveBeenCalled();
      expect(m.loadApprovedLeaves).not.toHaveBeenCalled();
    });
  });
});

// ======================================================================= PUT

describe('PUT /api/allocations/:id', () => {
  const update = (over: Record<string, unknown> = {}) => ({ projectRole: 'Lead', weeklyHours: 24, startDate: '2026-12-14', endDate: '2026-12-31', ...over });

  it('rejects associates', async () => {
    m.user = ASSOCIATE;
    expect((await call('PUT', `/${ALLOC_ID}`, update())).status).toBe(403);
  });

  it('returns 404 for a malformed id', async () => {
    const res = await call('PUT', '/not-a-uuid', update());
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Allocation not found.');
    expect(m.lockDoc).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown allocation', async () => {
    const res = await call('PUT', `/${MISSING_ID}`, update());
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Allocation not found.');
  });

  it('updates role, hours and dates and returns the saved allocation', async () => {
    const res = await call('PUT', `/${ALLOC_ID}`, update());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: ALLOC_ID, employeeId: ASSOC1, projectId: P1, projectRole: 'Lead', weeklyHours: 24, updatedBy: ADMIN_ID });
    expect(m.AllocationModel.findOneAndUpdate).toHaveBeenCalledWith(
      { organisationId: ORG, _id: ALLOC_ID },
      { $set: { projectRole: 'Lead', weeklyHours: 24, startDate: '2026-12-14', endDate: '2026-12-31', updatedBy: ADMIN_ID } },
      { session: m.session, returnDocument: 'after', runValidators: true },
    );
  });

  it('keeps the employee and project fixed even if the body tries to change them', async () => {
    const res = await call('PUT', `/${ALLOC_ID}`, update({ employeeId: MANAGER_ID, projectId: P2 }));
    expect(res.status).toBe(200);
    expect(m.lockDoc).toHaveBeenCalledWith(m.Project, { organisationId: ORG, _id: P1 }, m.session);
    expect(m.lockDoc).toHaveBeenCalledWith(m.EmployeeModel, { organisationId: ORG, _id: ASSOC1 }, m.session);
    expect(res.body.employeeId).toBe(ASSOC1);
    expect(res.body.projectId).toBe(P1);
  });

  it('allows editing an allocation on a project that is no longer active', async () => {
    m.project = { ...m.project, status: 'completed' };
    expect((await call('PUT', `/${ALLOC_ID}`, update())).status).toBe(200);
  });

  it('excludes the allocation itself from overlap and capacity checks', async () => {
    await call('PUT', `/${ALLOC_ID}`, update());
    expect(m.AllocationModel.exists).toHaveBeenCalledWith(expect.objectContaining({ _id: { $ne: ALLOC_ID } }));
    expect(m.AllocationModel.find).toHaveBeenCalledWith(expect.objectContaining({ _id: { $ne: ALLOC_ID } }));
  });

  it('rejects a manager editing an allocation on a project they do not manage', async () => {
    m.user = MANAGER;
    m.project = { ...m.project, managerId: OTHER_MANAGER_ID };
    const res = await call('PUT', `/${ALLOC_ID}`, update());
    expect(res.status).toBe(403);
    expect(m.AllocationModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('validates the new values (no body → field errors)', async () => {
    const res = await call('PUT', `/${ALLOC_ID}`);
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({
      weeklyHours: 'Enter between 0.5 and 60 hours.',
      startDate: 'Enter a valid start date.',
      endDate: 'Enter a valid end date.',
    });
  });

  describe('recorded time', () => {
    beforeEach(() => {
      // Deliberately unsorted: the route must sort the weeks itself.
      m.TimesheetModel.distinct.mockImplementation(() => query(['2026-12-21', '2026-12-14']));
    });

    it('looks up logged weeks across the existing allocation range', async () => {
      await call('PUT', `/${ALLOC_ID}`, update());
      expect(m.TimesheetModel.distinct).toHaveBeenCalledWith('weekStart', {
        employeeId: ASSOC1,
        weekStart: { $gte: '2026-12-08', $lte: '2026-12-31' },
        entries: { $elemMatch: { projectId: P1, hours: { $gt: 0 } } },
      });
    });

    it('rejects moving the end date before the last logged week', async () => {
      const res = await call('PUT', `/${ALLOC_ID}`, update({ endDate: '2026-12-20' }));
      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        message: 'Time is already recorded on this allocation in the week of 2026-12-21.',
        fieldErrors: { endDate: 'Must be on or after 2026-12-21.' },
      });
      expect(m.AllocationModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('rejects moving the start date after the first logged week', async () => {
      const res = await call('PUT', `/${ALLOC_ID}`, update({ startDate: '2026-12-21' }));
      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        message: 'Time is already recorded on this allocation in the week of 2026-12-14.',
        fieldErrors: { startDate: 'Must be on or before 2026-12-20.' },
      });
    });

    it('allows changes that keep all logged weeks inside the allocation', async () => {
      expect((await call('PUT', `/${ALLOC_ID}`, update({ startDate: '2026-12-20', endDate: '2026-12-21' }))).status).toBe(200);
    });
  });
});

// ==================================================================== DELETE

describe('DELETE /api/allocations/:id', () => {
  it('rejects associates', async () => {
    m.user = ASSOCIATE;
    expect((await call('DELETE', `/${ALLOC_ID}`)).status).toBe(403);
  });

  it('returns 404 for a malformed id', async () => {
    expect((await call('DELETE', '/xyz')).status).toBe(404);
  });

  it('returns 404 for an unknown allocation', async () => {
    const res = await call('DELETE', `/${MISSING_ID}`);
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Allocation not found.');
  });

  it('deletes an allocation with no recorded time', async () => {
    const res = await call('DELETE', `/${ALLOC_ID}`);
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
    expect(m.AllocationModel.deleteOne).toHaveBeenCalledWith({ _id: ALLOC_ID });
    expect(m.Project.findOne).toHaveBeenCalledWith({ organisationId: ORG, _id: P1 });
  });

  it('lets a manager delete on their own project', async () => {
    m.user = MANAGER;
    expect((await call('DELETE', `/${ALLOC_ID}`)).status).toBe(204);
  });

  it('rejects a manager deleting on a project they do not manage', async () => {
    m.user = MANAGER;
    m.project = { ...m.project, managerId: OTHER_MANAGER_ID };
    const res = await call('DELETE', `/${ALLOC_ID}`);
    expect(res.status).toBe(403);
    expect(m.AllocationModel.deleteOne).not.toHaveBeenCalled();
  });

  it('rejects a manager when the project no longer exists, but lets an admin delete', async () => {
    m.project = null;
    m.user = MANAGER;
    expect((await call('DELETE', `/${ALLOC_ID}`)).status).toBe(403);
    m.user = ADMIN;
    expect((await call('DELETE', `/${ALLOC_ID}`)).status).toBe(204);
  });

  it('keeps an allocation that has recorded time (409)', async () => {
    m.TimesheetModel.distinct.mockImplementation(() => query(['2026-12-14']));
    const res = await call('DELETE', `/${ALLOC_ID}`);
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('Time has already been recorded on this allocation, so it is kept for history. Change its end date instead.');
    expect(m.AllocationModel.deleteOne).not.toHaveBeenCalled();
  });
});
