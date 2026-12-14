/**
 * Route tests for src/routes/overtime.ts. The real router runs on an in-memory Express app; models,
 * transactions, locks, allocation/calendar loaders, scope helpers, the organisation policy/settings
 * readers and auth are mocked, so no MongoDB connection is needed.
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
const EMP1 = '00000000-0000-4000-8000-000000000011';
const EMP2 = '00000000-0000-4000-8000-000000000012';
const EMP3 = '00000000-0000-4000-8000-000000000013';
const P1 = '00000000-0000-4000-8000-0000000000a1';
const P2 = '00000000-0000-4000-8000-0000000000a2';
const OT_ID = '00000000-0000-4000-8000-0000000000f1';
const MISSING_ID = '00000000-0000-4000-8000-0000000000ff';

const mkUser = (id: string, systemRole: 'admin' | 'manager' | 'associate', calendarId = 'cal-1') =>
  ({ id, systemRole, organisationId: ORG, name: id, status: 'active', calendarId });
const ADMIN = mkUser(ADMIN_ID, 'admin');
const MANAGER = mkUser(MANAGER_ID, 'manager');
const ASSOC1 = mkUser(EMP1, 'associate');

const CALENDAR = { id: 'cal-1', workingDays: [1, 2, 3, 4, 5], hoursPerDay: 8, holidays: [{ date: '2026-12-25', name: 'Christmas', type: 'public' }] };

const DEFAULT_POLICY = {
  enabled: true, dailyThreshold: 8, weeklyThreshold: 40, weekendApplicable: true, holidayApplicable: true,
  weekdayMultiplier: 1.5, weekendMultiplier: 2, maxWeeklyOvertime: 12, requirePreApproval: false,
  approver: 'project_manager', autoFlag: true,
};
const DEFAULT_SETTINGS = {
  organisationName: 'Acme', defaultWeeklyTarget: 40, defaultHoursPerDay: 8, hourIncrement: 0.5,
  requireDescription: true, allowWeekendEntry: true, submissionDeadline: 'Monday 10:00', reminderEnabled: true,
};

// ------------------------------------------------------------------ mocks

const m = vi.hoisted(() => ({
  user: null as null | Record<string, unknown>,
  policy: {} as Record<string, unknown>,
  settings: {} as Record<string, unknown>,
  docs: [] as Array<Record<string, unknown>>,
  used: [] as Array<{ hours: number }>,
  ot: null as null | Record<string, unknown>,
  project: null as null | Record<string, unknown>,
  employee: null as null | Record<string, unknown>,
  allocations: [] as Array<Record<string, unknown>>,
  session: { id: 'fake-session' },
  OvertimeRequestModel: { find: vi.fn(), create: vi.fn(), findOneAndUpdate: vi.fn() },
  Project: { findOne: vi.fn(), findById: vi.fn() },
  EmployeeModel: { findById: vi.fn() },
  lockDoc: vi.fn(),
  loadAllocations: vi.fn(),
  loadCalendars: vi.fn(),
  managedProjectIds: vi.fn(),
  directReportIds: vi.fn(),
  readPolicy: vi.fn(),
  readSettings: vi.fn(),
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
  loadAllocations: m.loadAllocations,
  loadCalendars: m.loadCalendars,
}));

vi.mock('../src/models/employee.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/employee.js')>()),
  EmployeeModel: m.EmployeeModel,
}));
vi.mock('../src/models/project.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/project.js')>()),
  Project: m.Project,
}));
vi.mock('../src/models/requests.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/requests.js')>()),
  OvertimeRequestModel: m.OvertimeRequestModel,
}));

vi.mock('../src/scope.js', () => ({ managedProjectIds: m.managedProjectIds, directReportIds: m.directReportIds }));
vi.mock('../src/routes/organisation.js', () => ({ readPolicy: m.readPolicy, readSettings: m.readSettings }));

const { HttpError } = await import('../src/http.js');
const { overtimeRouter } = await import('../src/routes/overtime.js');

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
  app.use('/api/overtime-requests', overtimeRouter);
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
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/overtime-requests`;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-09T10:00:00Z'));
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

const CREATED_AT = new Date('2026-12-09T10:00:00Z');

beforeEach(() => {
  vi.clearAllMocks();
  m.user = ASSOC1;
  m.policy = { ...DEFAULT_POLICY };
  m.settings = { ...DEFAULT_SETTINGS };
  m.docs = [];
  m.used = [];
  m.allocations = [{ employeeId: EMP1, projectId: P1, startDate: '2026-12-01', endDate: '2026-12-31' }];
  m.ot = {
    _id: OT_ID, organisationId: ORG, employeeId: EMP1, projectId: P1, weekStart: '2026-12-14', date: '2026-12-15',
    hours: 3, reason: 'Release', source: 'pre_approval', status: 'pending', createdAt: CREATED_AT,
  };
  m.project = { _id: P1, managerId: MANAGER_ID, overtimeAccepted: true };
  m.employee = { _id: EMP1, managerId: OTHER_MANAGER_ID };

  m.readPolicy.mockImplementation(async () => m.policy);
  m.readSettings.mockImplementation(async () => m.settings);
  m.withTransaction.mockImplementation((fn: (s: unknown) => Promise<unknown>) => fn(m.session));
  m.loadCalendars.mockResolvedValue(new Map([['cal-1', CALENDAR]]));
  m.loadAllocations.mockImplementation(async () => m.allocations);
  m.lockDoc.mockImplementation(async (model: unknown, filter: { _id: string }) => {
    if (model === m.EmployeeModel) return { _id: filter._id };
    if (model === m.OvertimeRequestModel) return m.ot && m.ot._id === filter._id ? m.ot : null;
    throw new Error('lockDoc called with an unexpected model');
  });
  m.OvertimeRequestModel.find.mockImplementation((filter: Record<string, unknown>) =>
    query('organisationId' in filter ? m.docs : m.used));
  m.OvertimeRequestModel.create.mockImplementation(async ([doc]: Array<Record<string, unknown>>) => [
    { toObject: () => ({ _id: OT_ID, status: 'pending', createdAt: CREATED_AT, ...doc }) },
  ]);
  m.OvertimeRequestModel.findOneAndUpdate.mockImplementation((_f: unknown, update: { $set: Record<string, unknown> }) =>
    query({ ...m.ot, ...update.$set }));
  m.Project.findOne.mockImplementation(() => query(m.project));
  m.Project.findById.mockImplementation(() => query(m.project));
  m.EmployeeModel.findById.mockImplementation(() => query(m.employee));
  m.managedProjectIds.mockResolvedValue(new Set<string>());
  m.directReportIds.mockResolvedValue(new Set<string>());
});

// ======================================================================= GET

describe('GET /api/overtime-requests', () => {
  const doc = (id: string, employeeId: string, projectId: string) =>
    ({ _id: id, employeeId, projectId, weekStart: '2026-12-14', hours: 2, reason: 'r', source: 'timesheet', status: 'pending', createdAt: CREATED_AT });
  const ids = (list: Array<{ id: string }>) => list.map((o) => o.id);

  beforeEach(() => {
    m.docs = [doc('o1', EMP1, P1), doc('o2', EMP2, P2), doc('o3', EMP3, P2), doc('o4', MANAGER_ID, P2)];
  });

  it('requires authentication', async () => {
    m.user = null;
    expect((await call('GET')).status).toBe(401);
  });

  it('returns everything in the organisation to an admin, in the API shape', async () => {
    m.user = ADMIN;
    const res = await call('GET');
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual(['o1', 'o2', 'o3', 'o4']);
    expect(res.body[0]).toEqual({
      id: 'o1', employeeId: EMP1, projectId: P1, weekStart: '2026-12-14', hours: 2, reason: 'r',
      source: 'timesheet', status: 'pending', createdAt: '2026-12-09T10:00:00.000Z',
    });
    expect(m.OvertimeRequestModel.find).toHaveBeenCalledWith({ organisationId: ORG });
    expect(m.managedProjectIds).not.toHaveBeenCalled();
  });

  it('shows a manager their own, their projects and their direct reports', async () => {
    m.user = MANAGER;
    m.managedProjectIds.mockResolvedValue(new Set([P1]));
    m.directReportIds.mockResolvedValue(new Set([EMP2]));
    expect(ids((await call('GET')).body)).toEqual(['o1', 'o2', 'o4']);
  });

  it('shows an associate only their own requests', async () => {
    expect(ids((await call('GET')).body)).toEqual(['o1']);
  });
});

// ====================================================================== POST

describe('POST /api/overtime-requests', () => {
  const body = (over: Record<string, unknown> = {}) => ({ projectId: P1, date: '2026-12-15', hours: 3, reason: '  Release night  ', ...over });

  it('requires authentication', async () => {
    m.user = null;
    expect((await call('POST', '', body())).status).toBe(401);
  });

  it('creates a pending pre-approval request', async () => {
    const res = await call('POST', '', body());
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: OT_ID, employeeId: EMP1, projectId: P1, weekStart: '2026-12-14', date: '2026-12-15', hours: 3,
      reason: 'Release night', source: 'pre_approval', status: 'pending', createdAt: '2026-12-09T10:00:00.000Z',
    });
    expect(m.OvertimeRequestModel.create).toHaveBeenCalledWith(
      [{ organisationId: ORG, employeeId: EMP1, projectId: P1, weekStart: '2026-12-14', date: '2026-12-15', hours: 3, reason: 'Release night', source: 'pre_approval' }],
      { session: m.session },
    );
    expect(m.lockDoc).toHaveBeenCalledWith(m.EmployeeModel, { _id: EMP1 }, m.session);
    expect(m.loadAllocations).toHaveBeenCalledWith(ORG, { from: '2026-12-15', to: '2026-12-15', employeeIds: [EMP1] });
    expect(m.Project.findOne).toHaveBeenCalledWith({ organisationId: ORG, _id: P1 });
    expect(m.OvertimeRequestModel.find).toHaveBeenCalledWith({ employeeId: EMP1, weekStart: '2026-12-14', source: 'pre_approval', status: { $ne: 'rejected' } });
  });

  it('lets managers and admins request overtime for themselves too', async () => {
    m.user = MANAGER;
    m.allocations = [{ employeeId: MANAGER_ID, projectId: P1 }];
    expect((await call('POST', '', body())).status).toBe(201);
  });

  describe('validation', () => {
    it('reports every invalid field (no body)', async () => {
      const res = await call('POST');
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        message: 'Please correct the highlighted fields.',
        fieldErrors: {
          projectId: 'Project is required.',
          date: 'Date is required.',
          reason: 'Business reason is required.',
          hours: 'Enter between 0.5 and 12 hours in 0.5-hour increments.',
        },
      });
      expect(m.OvertimeRequestModel.create).not.toHaveBeenCalled();
    });

    it('uses the hours message as the headline when it is the only error', async () => {
      const res = await call('POST', '', body({ hours: 0 }));
      expect(res.body).toEqual({
        message: 'Enter between 0.5 and 12 hours in 0.5-hour increments.',
        fieldErrors: { hours: 'Enter between 0.5 and 12 hours in 0.5-hour increments.' },
      });
    });

    it.each([0, 0.25, 12.5, 1.25, -1, 'abc', null])('rejects hours = %j', async (hours) => {
      const res = await call('POST', '', body({ hours }));
      expect(res.status).toBe(400);
      expect(res.body.fieldErrors).toEqual({ hours: 'Enter between 0.5 and 12 hours in 0.5-hour increments.' });
    });

    it('accepts the hour bounds and numeric strings', async () => {
      expect((await call('POST', '', body({ hours: 0.5 }))).status).toBe(201);
      expect((await call('POST', '', body({ hours: 12 }))).status).toBe(201);
      expect((await call('POST', '', body({ hours: '2.5' }))).body.hours).toBe(2.5);
    });

    it("uses the policy's weekly maximum in the hours limit", async () => {
      m.policy = { ...DEFAULT_POLICY, maxWeeklyOvertime: 4 };
      expect((await call('POST', '', body({ hours: 4.5 }))).body.fieldErrors).toEqual({ hours: 'Enter between 0.5 and 4 hours in 0.5-hour increments.' });
    });

    it('explains a weekly maximum of 0 instead of "between 0.5 and 0 hours"', async () => {
      m.policy = { ...DEFAULT_POLICY, maxWeeklyOvertime: 0 };
      const res = await call('POST', '', body({ hours: 1 }));
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        message: 'The overtime policy allows no overtime hours per week.',
        fieldErrors: { hours: 'The overtime policy allows no overtime hours per week.' },
      });
    });

    it('rejects a malformed project id and date', async () => {
      const res = await call('POST', '', body({ projectId: 'p1', date: '2026-02-30' }));
      expect(res.body.fieldErrors).toEqual({ projectId: 'Project is required.', date: 'Date is required.' });
    });

    it('limits the reason to 1000 characters', async () => {
      expect((await call('POST', '', body({ reason: 'x'.repeat(1001) }))).body.fieldErrors).toEqual({ reason: 'Use at most 1000 characters.' });
      expect((await call('POST', '', body({ reason: 'x'.repeat(1000) }))).status).toBe(201);
    });

    it('rejects a whitespace-only reason', async () => {
      expect((await call('POST', '', body({ reason: '   ' }))).body.fieldErrors).toEqual({ reason: 'Business reason is required.' });
    });
  });

  describe('policy and eligibility', () => {
    it('refuses when overtime is disabled in the policy', async () => {
      m.policy = { ...DEFAULT_POLICY, enabled: false };
      const res = await call('POST', '', body());
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ message: 'Overtime is not enabled in your organisation’s overtime policy.' });
    });

    it('refuses weekend work when the organisation does not allow it', async () => {
      m.settings = { ...DEFAULT_SETTINGS, allowWeekendEntry: false };
      const res = await call('POST', '', body({ date: '2026-12-19' }));
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ message: 'Weekend work is not allowed by your organisation.', fieldErrors: { date: 'Weekend work is not allowed.' } });
    });

    it('refuses non-working days when the policy excludes them', async () => {
      m.policy = { ...DEFAULT_POLICY, weekendApplicable: false };
      const res = await call('POST', '', body({ date: '2026-12-20' }));
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        message: 'Under the overtime policy, hours on non-working days are not eligible for overtime.',
        fieldErrors: { date: 'Not eligible under the overtime policy.' },
      });
    });

    it("uses the employee's calendar for non-working days", async () => {
      m.policy = { ...DEFAULT_POLICY, weekendApplicable: false };
      m.loadCalendars.mockResolvedValue(new Map([['cal-1', { ...CALENDAR, workingDays: [2, 3, 4, 5, 6] }]]));
      expect((await call('POST', '', body({ date: '2026-12-14' }))).status).toBe(400); // Monday is off in this calendar
      expect((await call('POST', '', body({ date: '2026-12-19' }))).status).toBe(201); // Saturday is a working day
    });

    it('falls back to Monday–Friday when the employee has no calendar', async () => {
      m.user = mkUser(EMP1, 'associate', 'missing-cal');
      m.policy = { ...DEFAULT_POLICY, weekendApplicable: false };
      expect((await call('POST', '', body({ date: '2026-12-20' }))).status).toBe(400);
      expect((await call('POST', '', body({ date: '2026-12-25' }))).status).toBe(201); // no calendar → no holidays
    });

    it('allows weekend overtime when both settings and policy allow it', async () => {
      expect((await call('POST', '', body({ date: '2026-12-19' }))).status).toBe(201);
    });

    it('refuses public holidays when the policy excludes them', async () => {
      m.policy = { ...DEFAULT_POLICY, holidayApplicable: false };
      const res = await call('POST', '', body({ date: '2026-12-25' }));
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        message: 'Under the overtime policy, hours on public holidays are not eligible for overtime.',
        fieldErrors: { date: 'Not eligible under the overtime policy.' },
      });
    });

    it('allows public holidays when the policy includes them', async () => {
      expect((await call('POST', '', body({ date: '2026-12-25' }))).status).toBe(201);
    });

    it('requires an allocation to the project on that date', async () => {
      m.allocations = [{ employeeId: EMP1, projectId: P2 }];
      const res = await call('POST', '', body());
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ message: 'You are not allocated to this project on that date.', fieldErrors: { projectId: 'Select a project you are allocated to.' } });
      expect(m.Project.findOne).not.toHaveBeenCalled();
    });

    it.each([
      ['does not accept overtime', { _id: P1, overtimeAccepted: false }],
      ['no longer exists', null],
    ])('refuses a project that %s', async (_why, project) => {
      m.project = project;
      const res = await call('POST', '', body());
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ message: 'This project does not accept overtime requests.', fieldErrors: { projectId: 'This project does not accept overtime requests.' } });
      expect(m.withTransaction).not.toHaveBeenCalled();
    });
  });

  describe('weekly maximum', () => {
    it('counts earlier pending/approved pre-approvals in the same week', async () => {
      m.used = [{ hours: 6 }, { hours: 4 }];
      const res = await call('POST', '', body({ hours: 3 }));
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        message: 'You have already requested 10 h of overtime for this week; the weekly maximum is 12 h.',
        fieldErrors: { hours: 'At most 2 h more this week.' },
      });
      expect(m.OvertimeRequestModel.create).not.toHaveBeenCalled();
    });

    it('allows filling exactly to the maximum', async () => {
      m.used = [{ hours: 6 }, { hours: 4 }];
      expect((await call('POST', '', body({ hours: 2 }))).status).toBe(201);
    });

    it('never reports negative hours left when the maximum was lowered after earlier requests', async () => {
      m.policy = { ...DEFAULT_POLICY, maxWeeklyOvertime: 8 };
      m.used = [{ hours: 6 }, { hours: 4 }]; // 10 h requested while the maximum was still 12
      const res = await call('POST', '', body({ hours: 1 }));
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        message: 'You have already requested 10 h of overtime for this week; the weekly maximum is 8 h.',
        fieldErrors: { hours: 'No overtime hours are left this week.' },
      });
    });

    it('says no hours are left when the week is exactly full', async () => {
      m.used = [{ hours: 12 }];
      expect((await call('POST', '', body({ hours: 0.5 }))).body.fieldErrors).toEqual({ hours: 'No overtime hours are left this week.' });
    });

    it('runs the check inside the transaction, after locking the employee', async () => {
      const order: string[] = [];
      m.lockDoc.mockImplementation(async () => { order.push('lock'); return {}; });
      m.OvertimeRequestModel.find.mockImplementation(() => { order.push('find'); return query([]); });
      m.OvertimeRequestModel.create.mockImplementation(async ([doc]: Array<Record<string, unknown>>) => {
        order.push('create');
        return [{ toObject: () => ({ _id: OT_ID, status: 'pending', createdAt: CREATED_AT, ...doc }) }];
      });
      await call('POST', '', body());
      expect(order).toEqual(['lock', 'find', 'create']);
    });
  });
});

// ==================================================================== REVIEW

describe('POST /api/overtime-requests/:id/review', () => {
  const review = (b: unknown, id = OT_ID) => call('POST', `/${id}/review`, b);

  beforeEach(() => {
    m.user = MANAGER; // project manager of P1 (default approver: project_manager)
  });

  describe('access', () => {
    it('rejects associates', async () => {
      m.user = ASSOC1;
      const res = await review({ status: 'approved' });
      expect(res.status).toBe(403);
      expect(res.body.message).toBe('You do not have permission to perform this action.');
    });

    it('lets the project manager approve when the approver is the project manager', async () => {
      const res = await review({ status: 'approved', comment: '  ok  ' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: OT_ID, status: 'approved', reviewerId: MANAGER_ID, reviewerComment: 'ok', reviewedAt: '2026-12-09T10:00:00.000Z' });
      expect(m.OvertimeRequestModel.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: OT_ID },
        { $set: { status: 'approved', reviewerId: MANAGER_ID, reviewerComment: 'ok', reviewedAt: new Date('2026-12-09T10:00:00Z') } },
        { session: m.session, returnDocument: 'after' },
      );
    });

    it('refuses the reporting manager when the approver is the project manager', async () => {
      m.user = mkUser(OTHER_MANAGER_ID, 'manager');
      const res = await review({ status: 'approved' });
      expect(res.status).toBe(403);
      expect(res.body.message).toBe('You are not the configured approver for this overtime.');
      expect(m.OvertimeRequestModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('lets the reporting manager approve when the approver is the reporting manager', async () => {
      m.policy = { ...DEFAULT_POLICY, approver: 'reporting_manager' };
      m.user = mkUser(OTHER_MANAGER_ID, 'manager');
      expect((await review({ status: 'approved' })).status).toBe(200);
      m.user = MANAGER;
      expect((await review({ status: 'approved' })).status).toBe(403);
    });

    it('refuses managers when the project or employee record is gone', async () => {
      m.project = null;
      expect((await review({ status: 'approved' })).status).toBe(403);
      m.policy = { ...DEFAULT_POLICY, approver: 'reporting_manager' };
      m.employee = null;
      m.user = mkUser(OTHER_MANAGER_ID, 'manager');
      expect((await review({ status: 'approved' })).status).toBe(403);
    });

    it('refuses managers for an unknown approver setting', async () => {
      m.policy = { ...DEFAULT_POLICY, approver: 'nobody' };
      expect((await review({ status: 'approved' })).status).toBe(403);
    });

    it('never lets a manager review their own request', async () => {
      m.ot = { ...m.ot, employeeId: MANAGER_ID }; // manager is also the project manager
      const res = await review({ status: 'approved' });
      expect(res.status).toBe(403);
      expect(res.body.message).toBe('You are not the configured approver for this overtime.');
    });

    it('lets an admin review anyone else’s request, whatever the approver setting', async () => {
      m.user = ADMIN;
      m.policy = { ...DEFAULT_POLICY, approver: 'reporting_manager' };
      expect((await review({ status: 'approved' })).status).toBe(200);
    });

    it('never lets an admin review their own request', async () => {
      m.user = ADMIN;
      m.ot = { ...m.ot, employeeId: ADMIN_ID };
      const res = await review({ status: 'approved' });
      expect(res.status).toBe(403);
      expect(res.body.message).toBe('You are not the configured approver for this overtime.');
      expect(m.OvertimeRequestModel.findOneAndUpdate).not.toHaveBeenCalled();
    });
  });

  describe('validation and state', () => {
    it('returns 404 for a malformed id without opening a transaction', async () => {
      const res = await review({ status: 'approved' }, 'nope');
      expect(res.status).toBe(404);
      expect(res.body.message).toBe('Overtime request not found.');
      expect(m.withTransaction).not.toHaveBeenCalled();
    });

    it('returns 404 for an unknown request', async () => {
      const res = await review({ status: 'approved' }, MISSING_ID);
      expect(res.status).toBe(404);
      expect(res.body.message).toBe('Overtime request not found.');
    });

    it.each([undefined, {}, { status: 'pending' }, { status: 'APPROVED' }, { status: 1 }])('rejects an invalid status (%j)', async (b) => {
      const res = await review(b);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ message: 'Invalid status.' });
    });

    it('requires a comment when rejecting', async () => {
      for (const comment of [undefined, '', '   ', 42]) {
        const res = await review({ status: 'rejected', comment });
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ message: 'Add a comment when rejecting overtime.', fieldErrors: { comment: 'Required.' } });
      }
    });

    it('rejects with a comment', async () => {
      const res = await review({ status: 'rejected', comment: 'Not needed' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: 'rejected', reviewerComment: 'Not needed' });
    });

    it('stores no comment when approving without one', async () => {
      await review({ status: 'approved' });
      expect(m.OvertimeRequestModel.findOneAndUpdate.mock.calls[0]![1].$set.reviewerComment).toBeNull();
    });

    it('limits the comment to 1000 characters', async () => {
      const res = await review({ status: 'approved', comment: 'x'.repeat(1001) });
      expect(res.status).toBe(400);
      expect(res.body.fieldErrors).toEqual({ comment: 'Use at most 1000 characters.' });
      expect((await review({ status: 'rejected', comment: 'x'.repeat(1000) })).status).toBe(200);
    });

    it.each(['approved', 'rejected'])('refuses to review a request that is already %s', async (status) => {
      m.ot = { ...m.ot, status };
      const res = await review({ status: 'approved' });
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ message: 'This request has already been reviewed.' });
      expect(m.OvertimeRequestModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('locks the request inside the transaction before checking its status', async () => {
      await review({ status: 'approved' });
      expect(m.lockDoc).toHaveBeenCalledWith(m.OvertimeRequestModel, { organisationId: ORG, _id: OT_ID }, m.session);
    });

    it('reviews timesheet-flagged overtime the same way', async () => {
      m.ot = { ...m.ot, source: 'timesheet', date: null, timesheetId: 'ts-1' };
      const res = await review({ status: 'approved' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ source: 'timesheet', timesheetId: 'ts-1' });
      expect(res.body).not.toHaveProperty('date');
    });
  });
});
