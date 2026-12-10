/**
 * Route tests for src/routes/reports.ts. The real router runs on an in-memory Express app; the data
 * loaders, models, scope helpers, overtime policy, activity rollout flag and authentication are
 * mocked, so no MongoDB connection is needed. Figures are asserted exactly.
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express, { type NextFunction, type Request, type Response } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ------------------------------------------------------------------ fixtures

const ORG = 'org-1';
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const MGR = '00000000-0000-4000-8000-000000000002';
const OTHER_MGR = '00000000-0000-4000-8000-000000000003';
const A1 = '00000000-0000-4000-8000-000000000011';
const A2 = '00000000-0000-4000-8000-000000000012';
const GONE = '00000000-0000-4000-8000-000000000019';
const P1 = '00000000-0000-4000-8000-0000000000a1';
const P2 = '00000000-0000-4000-8000-0000000000a2';
const P_GHOST = '00000000-0000-4000-8000-0000000000a9';

const authUser = (id: string, systemRole: string, over: Record<string, unknown> = {}) =>
  ({ id, systemRole, organisationId: ORG, name: id, status: 'active', weeklyCapacity: 40, calendarId: '', ...over });
const ADMIN = authUser(ADMIN_ID, 'admin');
const MANAGER = authUser(MGR, 'manager');
const ASSOCIATE = authUser(A1, 'associate');

const employee = (id: string, name: string, systemRole: string, over: Record<string, unknown> = {}) => ({
  id, name, systemRole, designation: `${name} role`, managerId: null as string | null, calendarId: '', weeklyCapacity: 40, status: 'active', ...over,
});

const entry = (projectId: string, hours: number[], status: string) => ({ projectId, hours: [...hours, 0, 0, 0, 0, 0, 0, 0].slice(0, 7), status });
const activity = (hours: number[], status: string, activityKind = 'training') => ({ activityKind, name: 'Course', hours: [...hours, 0, 0, 0, 0, 0, 0, 0].slice(0, 7), status });

// ------------------------------------------------------------------ mocks

const m = vi.hoisted(() => ({
  user: null as null | Record<string, unknown>,
  timesheets: [] as Array<Record<string, unknown>>,
  activities: true,
  policy: { weekdayMultiplier: 1.5 } as Record<string, unknown>,
  EmployeeModel: { countDocuments: vi.fn(), find: vi.fn() },
  Project: { countDocuments: vi.fn(), find: vi.fn() },
  AllocationModel: { find: vi.fn() },
  OvertimeRequestModel: { countDocuments: vi.fn(), find: vi.fn() },
  countEntriesByStatus: vi.fn(),
  fetchTimesheets: vi.fn(),
  loadAllocations: vi.fn(),
  loadApprovedLeaves: vi.fn(),
  loadCalendars: vi.fn(),
  loadEmployees: vi.fn(),
  managedProjectIds: vi.fn(),
  teamEmployeeIds: vi.fn(),
  directReportIds: vi.fn(),
  activitiesEnabled: vi.fn(),
  readPolicy: vi.fn(),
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

vi.mock('../src/mongo.js', () => ({ withTransaction: vi.fn(), isDbUnavailable: () => false, uniqueViolation: () => null }));

vi.mock('../src/data.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/data.js')>()),
  countEntriesByStatus: m.countEntriesByStatus,
  fetchTimesheets: m.fetchTimesheets,
  loadAllocations: m.loadAllocations,
  loadApprovedLeaves: m.loadApprovedLeaves,
  loadCalendars: m.loadCalendars,
  loadEmployees: m.loadEmployees,
}));

vi.mock('../src/models/employee.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/employee.js')>()),
  EmployeeModel: m.EmployeeModel,
}));
vi.mock('../src/models/project.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/project.js')>()),
  Project: m.Project,
  AllocationModel: m.AllocationModel,
}));
vi.mock('../src/models/requests.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/requests.js')>()),
  OvertimeRequestModel: m.OvertimeRequestModel,
}));
vi.mock('../src/scope.js', () => ({
  managedProjectIds: m.managedProjectIds,
  teamEmployeeIds: m.teamEmployeeIds,
  directReportIds: m.directReportIds,
}));
vi.mock('../src/lib/activityRollout.js', () => ({ activitiesEnabled: m.activitiesEnabled }));
vi.mock('../src/routes/organisation.js', () => ({ readPolicy: m.readPolicy }));

const { HttpError } = await import('../src/http.js');
const { reportsRouter } = await import('../src/routes/reports.js');

/** A chainable, awaitable stand-in for a Mongoose query that resolves to `value`. */
function query<T>(value: T) {
  const chain = {
    select: () => chain,
    sort: () => chain,
    collation: () => chain,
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
  app.use('/api/reports', reportsRouter);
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
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/reports`;

  // Wednesday 9 Dec 2026 → the current week starts Monday 7 Dec 2026.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 9, 10, 0, 0));
});

afterAll(async () => {
  vi.useRealTimers();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function get(path: string) {
  const res = await fetch(base + path);
  const text = await res.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (text ? JSON.parse(text) : null) as any, text };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.user = ADMIN;
  m.activities = true;
  m.policy = { weekdayMultiplier: 1.5 };
  m.timesheets = [];
  m.activitiesEnabled.mockImplementation(() => m.activities);
  m.readPolicy.mockImplementation(async () => m.policy);
  // Like the real loader: activities are only returned when asked for.
  m.fetchTimesheets.mockImplementation(async (_org: string, f: { includeActivities?: boolean }) =>
    m.timesheets.map((t) => (f.includeActivities ? t : { ...t, activities: undefined })));
  m.loadCalendars.mockResolvedValue(new Map());
  m.loadApprovedLeaves.mockResolvedValue([]);
  m.loadAllocations.mockResolvedValue([]);
  m.loadEmployees.mockResolvedValue(new Map());
  m.countEntriesByStatus.mockResolvedValue(new Map());
  m.managedProjectIds.mockResolvedValue(new Set());
  m.teamEmployeeIds.mockResolvedValue(new Set());
  m.directReportIds.mockResolvedValue(new Set());
  m.Project.find.mockImplementation(() => query([]));
  m.OvertimeRequestModel.find.mockImplementation(() => query([]));
});

// ===================================================== GET /dashboard/admin

describe('GET /api/reports/dashboard/admin', () => {
  beforeEach(() => {
    m.EmployeeModel.countDocuments.mockImplementation(async (f: { status: string }) => (f.status === 'active' ? 12 : 3));
    m.Project.countDocuments.mockImplementation(async (f: { status?: string }) => (f.status === 'active' ? 4 : 6));
    m.AllocationModel.find.mockImplementation(() => query([
      { employeeId: A1, weeklyHours: 20 },
      { employeeId: A1, weeklyHours: 10 },
      { employeeId: A2, weeklyHours: 15.5 },
      { employeeId: MGR, weeklyHours: 5 }, // legacy allocation of a non-associate: ignored
    ]));
    m.EmployeeModel.find.mockImplementation(() => query([{ _id: A1 }, { _id: A2 }]));
    m.countEntriesByStatus.mockResolvedValue(new Map([['pending', 7]]));
  });

  it('requires sign-in and the admin role', async () => {
    m.user = null;
    expect((await get('/dashboard/admin')).status).toBe(401);
    for (const u of [MANAGER, ASSOCIATE]) {
      m.user = u;
      expect((await get('/dashboard/admin')).status).toBe(403);
    }
  });

  it('returns organisation-wide counts and current allocations of associates only', async () => {
    const res = await get('/dashboard/admin');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      activeEmployees: 12, inactiveEmployees: 3, activeProjects: 4, totalProjects: 6,
      activeAllocations: 3, allocatedPeople: 2, pendingApprovals: 7, weeklyAllocatedHours: 45.5,
    });
    expect(m.EmployeeModel.countDocuments).toHaveBeenCalledWith({ organisationId: ORG, status: 'active' });
    expect(m.EmployeeModel.countDocuments).toHaveBeenCalledWith({ organisationId: ORG, status: 'inactive' });
    expect(m.Project.countDocuments).toHaveBeenCalledWith({ organisationId: ORG, status: 'active' });
    expect(m.Project.countDocuments).toHaveBeenCalledWith({ organisationId: ORG });
    expect(m.AllocationModel.find).toHaveBeenCalledWith({ organisationId: ORG, startDate: { $lte: '2026-12-09' }, endDate: { $gte: '2026-12-09' } });
    expect(m.EmployeeModel.find).toHaveBeenCalledWith({ organisationId: ORG, systemRole: 'associate' });
    expect(m.countEntriesByStatus).toHaveBeenCalledWith({ organisationId: ORG }, { status: 'pending' });
  });

  it('reports zeros for an empty organisation', async () => {
    m.EmployeeModel.countDocuments.mockResolvedValue(0);
    m.Project.countDocuments.mockResolvedValue(0);
    m.AllocationModel.find.mockImplementation(() => query([]));
    m.EmployeeModel.find.mockImplementation(() => query([]));
    m.countEntriesByStatus.mockResolvedValue(new Map());
    expect((await get('/dashboard/admin')).body).toEqual({
      activeEmployees: 0, inactiveEmployees: 0, activeProjects: 0, totalProjects: 0,
      activeAllocations: 0, allocatedPeople: 0, pendingApprovals: 0, weeklyAllocatedHours: 0,
    });
  });
});

// =================================================== GET /dashboard/manager

describe('GET /api/reports/dashboard/manager', () => {
  beforeEach(() => {
    m.user = MANAGER;
    m.managedProjectIds.mockResolvedValue(new Set([P1, P2]));
    m.teamEmployeeIds.mockResolvedValue(new Set([A1, A2, GONE]));
    m.directReportIds.mockResolvedValue(new Set([A1, MGR]));
    m.OvertimeRequestModel.countDocuments.mockResolvedValue(2);
    m.countEntriesByStatus.mockImplementation(async (_match: unknown, entryFilter: Record<string, unknown>) =>
      ('projectId' in entryFilter
        ? new Map([['pending', 3], ['approved', 5], ['returned', 1], ['rejected', 2], ['draft', 9]])
        : new Map([['pending', 1], ['approved', 2], ['rejected', 1]])));
  });

  it('is for managers and admins only', async () => {
    m.user = null;
    expect((await get('/dashboard/manager')).status).toBe(401);
    m.user = ASSOCIATE;
    expect((await get('/dashboard/manager')).status).toBe(403);
    m.user = ADMIN;
    expect((await get('/dashboard/manager')).status).toBe(200);
  });

  it("combines the manager's project entries with their direct reports' activities", async () => {
    const res = await get('/dashboard/manager');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      assignedProjects: 2, teamMembers: 3, pendingApprovals: 4, approvedEntries: 7, returnedEntries: 4, pendingOvertime: 2,
    });
    expect(m.countEntriesByStatus).toHaveBeenCalledWith({ organisationId: ORG }, { projectId: { $in: [P1, P2] } });
    // The manager's own id is never counted as their own report.
    expect(m.countEntriesByStatus).toHaveBeenCalledWith({ organisationId: ORG, employeeId: { $in: [A1] } }, { activityKind: { $in: ['training', 'event'] } });
    expect(m.OvertimeRequestModel.countDocuments).toHaveBeenCalledWith({ organisationId: ORG, projectId: { $in: [P1, P2] }, status: 'pending' });
  });

  it('skips the activity counts when activities are disabled', async () => {
    m.activities = false;
    const res = await get('/dashboard/manager');
    expect(res.body).toMatchObject({ pendingApprovals: 3, approvedEntries: 5, returnedEntries: 3 });
    expect(m.directReportIds).not.toHaveBeenCalled();
    expect(m.countEntriesByStatus).toHaveBeenCalledTimes(1);
  });

  it('skips the activity counts when the manager has no direct reports', async () => {
    m.directReportIds.mockResolvedValue(new Set());
    await get('/dashboard/manager');
    expect(m.countEntriesByStatus).toHaveBeenCalledTimes(1);
  });

  it('reports zeros for a manager with nothing assigned', async () => {
    m.managedProjectIds.mockResolvedValue(new Set());
    m.teamEmployeeIds.mockResolvedValue(new Set());
    m.directReportIds.mockResolvedValue(new Set());
    m.countEntriesByStatus.mockResolvedValue(new Map());
    m.OvertimeRequestModel.countDocuments.mockResolvedValue(0);
    expect((await get('/dashboard/manager')).body).toEqual({
      assignedProjects: 0, teamMembers: 0, pendingApprovals: 0, approvedEntries: 0, returnedEntries: 0, pendingOvertime: 0,
    });
  });
});

// ================================================= GET /dashboard/associate

describe('GET /api/reports/dashboard/associate', () => {
  const W = '2026-12-07';

  beforeEach(() => {
    m.user = ASSOCIATE;
    m.timesheets = [{
      id: 'ts1', employeeId: A1, weekStart: W,
      entries: [entry(P1, [8, 8, 8], 'pending'), entry(P2, [2], 'draft')],
      activities: [activity([4], 'approved')],
    }];
    m.loadApprovedLeaves.mockResolvedValue([
      { employeeId: A1, date: '2026-12-08', hours: 8, status: 'approved' },
      { employeeId: A2, date: '2026-12-09', hours: 8, status: 'approved' }, // someone else's leave
    ]);
    m.loadAllocations.mockResolvedValue([
      { employeeId: A1, projectId: P1, weeklyHours: 20, startDate: '2026-12-01', endDate: '2026-12-31' },
      { employeeId: A1, projectId: P2, weeklyHours: 5, startDate: W, endDate: W },
      { employeeId: A1, projectId: P_GHOST, weeklyHours: 5, startDate: '2026-11-01', endDate: '2026-12-06' }, // ended last week
    ]);
    m.countEntriesByStatus.mockResolvedValue(new Map([['pending', 2]]));
  });

  it('is for associates only', async () => {
    m.user = null;
    expect((await get('/dashboard/associate')).status).toBe(401);
    for (const u of [ADMIN, MANAGER]) {
      m.user = u;
      expect((await get('/dashboard/associate')).status).toBe(403);
    }
  });

  it("summarises the signed-in employee's current week", async () => {
    const res = await get('/dashboard/associate');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      assignedProjects: 2,
      weeklyTarget: 40,
      expectedHours: 32, // 40 h minus one approved leave day
      enteredHours: 30, // 24 + 2 (draft) + 4 (activity)
      remainingHours: 2,
      currentStatus: 'partially_approved',
      entriesAwaitingApproval: 2,
    });
    expect(m.fetchTimesheets).toHaveBeenCalledWith(ORG, { employeeIds: [A1], weekStart: W, includeActivities: true });
    expect(m.loadApprovedLeaves).toHaveBeenCalledWith(ORG, W, '2026-12-13');
    expect(m.loadAllocations).toHaveBeenCalledWith(ORG, { from: W, to: '2026-12-13', employeeIds: [A1] });
    expect(m.countEntriesByStatus).toHaveBeenCalledWith({ employeeId: A1 }, { status: 'pending' });
  });

  it("uses the employee's own calendar for holidays", async () => {
    m.user = { ...ASSOCIATE, calendarId: 'cal-1' };
    m.loadCalendars.mockResolvedValue(new Map([
      ['cal-1', { id: 'cal-1', workingDays: [1, 2, 3, 4, 5], hoursPerDay: 8, holidays: [{ date: '2026-12-10', name: 'Holiday', type: 'public' }] }],
    ]));
    expect((await get('/dashboard/associate')).body.expectedHours).toBe(24);
  });

  it('handles a week with no timesheet yet', async () => {
    m.timesheets = [];
    m.countEntriesByStatus.mockResolvedValue(new Map());
    const res = await get('/dashboard/associate');
    expect(res.body).toMatchObject({ enteredHours: 0, remainingHours: 32, currentStatus: 'not_started', entriesAwaitingApproval: 0 });
  });

  it('never reports negative remaining hours', async () => {
    m.timesheets = [{ id: 'ts1', employeeId: A1, weekStart: W, entries: [entry(P1, [10, 10, 10, 10], 'pending')] }];
    expect((await get('/dashboard/associate')).body).toMatchObject({ enteredHours: 40, remainingHours: 0 });
  });

  it('leaves activities out when the rollout is off', async () => {
    m.activities = false;
    const res = await get('/dashboard/associate');
    expect(res.body).toMatchObject({ enteredHours: 26, currentStatus: 'submitted' });
    expect(m.fetchTimesheets).toHaveBeenCalledWith(ORG, expect.objectContaining({ includeActivities: false }));
  });

  describe('current status', () => {
    it.each([
      [[], undefined, 'not_started'],
      [['draft', 'draft'], undefined, 'draft'],
      [['pending', 'returned'], undefined, 'returned'],
      [['pending', 'rejected'], undefined, 'rejected'],
      [['returned', 'rejected'], undefined, 'returned'],
      [['approved', 'approved'], undefined, 'approved'],
      [['approved', 'pending'], undefined, 'partially_approved'],
      [['pending', 'draft'], undefined, 'submitted'],
      [['pending', 'draft'], [], 'submitted'], // an empty activity list behaves like none
      [['draft'], ['draft'], 'draft'],
      [['draft'], ['approved'], 'approved'], // with activities, rows still in draft are ignored
      [['returned'], ['draft'], 'returned'],
    ])('entries %j + activities %j → %s', async (entryStatuses, activityStatuses, expected) => {
      m.timesheets = [{
        id: 'ts1', employeeId: A1, weekStart: W,
        entries: (entryStatuses as string[]).map((s) => entry(P1, [1], s)),
        ...(activityStatuses ? { activities: (activityStatuses as string[]).map((s) => activity([1], s)) } : {}),
      }];
      expect((await get('/dashboard/associate')).body.currentStatus).toBe(expected);
    });
  });
});

// ============================================================ GET /hours

describe('GET /api/reports/hours', () => {
  const RANGE = '?from=2026-12-02&to=2026-12-09'; // → weeks of 30 Nov and 7 Dec

  beforeEach(() => {
    m.Project.find.mockImplementation(() => query([
      { _id: P1, name: 'Alpha', color: '#111111', managerId: MGR },
      { _id: P2, name: 'beta', color: '#222222', managerId: OTHER_MGR },
    ]));
    m.loadEmployees.mockResolvedValue(new Map([
      [A1, employee(A1, 'Asha', 'associate', { managerId: MGR })],
      [A2, employee(A2, 'Bala', 'associate', { managerId: OTHER_MGR, weeklyCapacity: 20 })],
      [MGR, employee(MGR, 'Meera', 'manager')],
      [OTHER_MGR, employee(OTHER_MGR, 'Omar', 'manager')],
    ]));
    m.loadAllocations.mockResolvedValue([
      { employeeId: A1, projectId: P1, weeklyHours: 20, startDate: '2026-11-01', endDate: '2026-12-31' },
      { employeeId: A2, projectId: P2, weeklyHours: 10, startDate: '2026-12-07', endDate: '2026-12-31' },
      { employeeId: MGR, projectId: P1, weeklyHours: 5, startDate: '2026-11-01', endDate: '2026-12-31' }, // not an associate
    ]);
    m.loadApprovedLeaves.mockResolvedValue([{ employeeId: A1, date: '2026-12-08', hours: 8, status: 'approved' }]);
    m.timesheets = [
      { id: 't1', employeeId: A1, weekStart: '2026-11-30', entries: [entry(P1, [4, 4, 4, 4, 4], 'approved')], activities: [activity([2], 'pending')] },
      { id: 't2', employeeId: A1, weekStart: '2026-12-07', entries: [entry(P1, [8, 8], 'pending'), entry(P2, [1], 'draft')] },
      { id: 't3', employeeId: A2, weekStart: '2026-12-07', entries: [entry(P2, [5, 5], 'rejected')] },
      { id: 't4', employeeId: A2, weekStart: '2026-11-23', entries: [entry(P2, [8], 'approved')] }, // outside the range
    ];
    m.OvertimeRequestModel.find.mockImplementation(() => query([
      { _id: 'o1', employeeId: A1, projectId: P1, weekStart: '2026-11-30', hours: 3, reason: 'r', source: 'timesheet', status: 'approved', createdAt: new Date() },
      { _id: 'o2', employeeId: A1, projectId: P1, weekStart: '2026-12-07', hours: 2, reason: 'r', source: 'pre_approval', status: 'pending', createdAt: new Date() },
      { _id: 'o3', employeeId: A2, projectId: P2, weekStart: '2026-12-07', hours: 4, reason: 'r', source: 'timesheet', status: 'rejected', createdAt: new Date() },
      { _id: 'o4', employeeId: A2, projectId: P2, weekStart: '2026-11-23', hours: 5, reason: 'r', source: 'timesheet', status: 'approved', createdAt: new Date() },
    ]));
    m.managedProjectIds.mockResolvedValue(new Set([P1]));
  });

  describe('access and validation', () => {
    it('requires sign-in and an admin or manager', async () => {
      m.user = null;
      expect((await get(`/hours${RANGE}`)).status).toBe(401);
      m.user = ASSOCIATE;
      expect((await get(`/hours${RANGE}`)).status).toBe(403);
    });

    it.each([
      '',
      '?from=2026-12-02',
      '?to=2026-12-09',
      '?from=2026-02-30&to=2026-12-09',
      '?from=2026-12-02&to=tomorrow',
      '?from=2026-12-14&to=2026-12-02', // to before from
    ])('rejects the range %s', async (q) => {
      const res = await get(`/hours${q}`);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ message: 'Provide a valid from/to week range.' });
      expect(m.fetchTimesheets).not.toHaveBeenCalled();
    });

    it('accepts dates in the same week (both snap to Monday)', async () => {
      const res = await get('/hours?from=2026-12-11&to=2026-12-08');
      expect(res.status).toBe(200);
      expect(res.body.weeks).toEqual(['2026-12-07']);
    });

    it("rejects a project the manager doesn't manage, or a malformed project id", async () => {
      m.user = MANAGER;
      for (const projectId of [P2, 'not-a-uuid']) {
        const res = await get(`/hours${RANGE}&projectId=${projectId}`);
        expect(res.status).toBe(403);
        expect(res.body.message).toBe('You do not have permission to report on this project.');
      }
    });

    it('rejects a project outside the organisation, even for an admin', async () => {
      expect((await get(`/hours${RANGE}&projectId=${P_GHOST}`)).status).toBe(403);
    });
  });

  describe('range limits', () => {
    it('caps the report at 104 weeks', async () => {
      const res = await get('/hours?from=2020-01-06&to=2026-12-07');
      expect(res.body.weeks).toHaveLength(104);
      expect(res.body.weeks[0]).toBe('2020-01-06');
      expect(res.body.weeks[103]).toBe('2021-12-27');
    });

    it('bounds every query by the capped range, not the requested end date', async () => {
      await get('/hours?from=2020-01-06&to=9999-12-31');
      expect(m.fetchTimesheets).toHaveBeenCalledWith(ORG, { from: '2020-01-06', to: '2021-12-27', includeActivities: true });
      expect(m.loadAllocations).toHaveBeenCalledWith(ORG, { from: '2020-01-06', to: '2022-01-02' });
      expect(m.loadApprovedLeaves).toHaveBeenCalledWith(ORG, '2020-01-06', '2022-01-02');
      // Previously used the raw `to` (9999-12-31), loading the whole overtime history.
      expect(m.OvertimeRequestModel.find).toHaveBeenCalledWith({ organisationId: ORG, weekStart: { $gte: '2020-01-06', $lte: '2021-12-27' } });
    });
  });

  describe('admin, all projects', () => {
    it('computes exact totals, series, employee, project, allocation and overtime figures', async () => {
      const res = await get(`/hours${RANGE}`);
      expect(res.status).toBe(200);
      const b = res.body;
      expect(b.weeks).toEqual(['2026-11-30', '2026-12-07']);
      expect(b.totals).toEqual({ actual: 48, approved: 20, pending: 18, overtime: 5, entries: 4 });
      expect(b.statusCounts).toEqual({ approved: 1, pending: 2, rejected: 1 });
      expect(b.weekly).toEqual([
        { weekStart: '2026-11-30', actual: 22, allocated: 20, counts: { approved: 1, pending: 1 } },
        { weekStart: '2026-12-07', actual: 26, allocated: 30, counts: { pending: 1, rejected: 1 } },
      ]);
      expect(b.employees).toEqual([
        { employeeId: A1, name: 'Asha', designation: 'Asha role', projects: 1, expected: 72, allocated: 40, actual: 38, approved: 20, pending: 18 },
        { employeeId: A2, name: 'Bala', designation: 'Bala role', projects: 1, expected: 40, allocated: 10, actual: 10, approved: 0, pending: 0 },
      ]);
      expect(b.projects).toEqual([
        { projectId: P1, name: 'Alpha', color: '#111111', managerName: 'Meera', team: 1, allocated: 40, actual: 36, approved: 20, pending: 16 },
        { projectId: P2, name: 'beta', color: '#222222', managerName: 'Omar', team: 1, allocated: 10, actual: 10, approved: 0, pending: 0 },
      ]);
      expect(b.allocation).toEqual([
        { employeeId: A1, employeeName: 'Asha', projectId: P1, projectName: 'Alpha', color: '#111111', allocated: 40, actual: 36 },
        { employeeId: A2, employeeName: 'Bala', projectId: P2, projectName: 'beta', color: '#222222', allocated: 10, actual: 10 },
      ]);
      expect(b.overtime).toEqual([
        { employeeId: A1, name: 'Asha', approved: 3, pending: 2, rejected: 0, payable: 4.5 },
        { employeeId: A2, name: 'Bala', approved: 0, pending: 0, rejected: 4, payable: 0 },
      ]);
      expect(b.overtimeMultiplier).toBe(1.5);
      expect(m.managedProjectIds).not.toHaveBeenCalled();
      expect(m.readPolicy).toHaveBeenCalledWith(ORG);
    });

    it('never counts draft hours or allocations of non-associates', async () => {
      const { body } = await get(`/hours${RANGE}`);
      expect(body.employees.map((e: { employeeId: string }) => e.employeeId)).not.toContain(MGR);
      expect(body.weekly[0].allocated).toBe(20); // MGR's 5 h on P1 excluded
      expect(body.totals.actual).toBe(48); // A1's 1 h draft on P2 excluded
    });

    it('leaves manual activities out when the rollout is off', async () => {
      m.activities = false;
      const { body } = await get(`/hours${RANGE}`);
      expect(body.totals).toEqual({ actual: 46, approved: 20, pending: 16, overtime: 5, entries: 3 });
      expect(m.fetchTimesheets).toHaveBeenCalledWith(ORG, expect.objectContaining({ includeActivities: false }));
    });

    it('limits everything to one project when projectId is given', async () => {
      const { body } = await get(`/hours${RANGE}&projectId=${P2}`);
      expect(m.fetchTimesheets).toHaveBeenCalledWith(ORG, expect.objectContaining({ includeActivities: false }));
      expect(body.totals).toEqual({ actual: 10, approved: 0, pending: 0, overtime: 0, entries: 1 });
      expect(body.projects.map((p: { projectId: string }) => p.projectId)).toEqual([P2]);
      expect(body.employees.map((e: { employeeId: string }) => e.employeeId)).toEqual([A2]);
      expect(body.allocation).toHaveLength(1);
      expect(body.overtime).toEqual([{ employeeId: A2, name: 'Bala', approved: 0, pending: 0, rejected: 4, payable: 0 }]);
    });

    it('returns empty sections when there is no data', async () => {
      m.Project.find.mockImplementation(() => query([]));
      m.loadEmployees.mockResolvedValue(new Map());
      m.loadAllocations.mockResolvedValue([]);
      m.timesheets = [];
      m.OvertimeRequestModel.find.mockImplementation(() => query([]));
      const { status, body } = await get(`/hours${RANGE}`);
      expect(status).toBe(200);
      expect(body).toEqual({
        weeks: ['2026-11-30', '2026-12-07'],
        totals: { actual: 0, approved: 0, pending: 0, overtime: 0, entries: 0 },
        statusCounts: {},
        weekly: [
          { weekStart: '2026-11-30', actual: 0, allocated: 0, counts: {} },
          { weekStart: '2026-12-07', actual: 0, allocated: 0, counts: {} },
        ],
        employees: [], projects: [], allocation: [], overtime: [],
        overtimeMultiplier: 1.5,
      });
    });

    it('falls back to "—" for people and projects that no longer exist', async () => {
      m.Project.find.mockImplementation(() => query([{ _id: P1, name: 'Alpha', color: '#111111', managerId: GONE }]));
      m.timesheets = [{ id: 't9', employeeId: GONE, weekStart: '2026-12-07', entries: [entry(P1, [3], 'approved')] }];
      m.OvertimeRequestModel.find.mockImplementation(() => query([
        { _id: 'o9', employeeId: GONE, projectId: P1, weekStart: '2026-12-07', hours: 1, reason: 'r', source: 'timesheet', status: 'approved', createdAt: new Date() },
      ]));
      const { body } = await get(`/hours${RANGE}`);
      expect(body.projects[0].managerName).toBe('—');
      expect(body.overtime).toEqual([{ employeeId: GONE, name: '—', approved: 1, pending: 0, rejected: 0, payable: 1.5 }]);
      // Hours of a deleted employee still count in the totals, but they get no employee row.
      expect(body.totals.actual).toBe(3);
      expect(body.employees.map((e: { employeeId: string }) => e.employeeId)).not.toContain(GONE);
    });

    it('labels an allocation whose project is missing from the project list', async () => {
      m.user = MANAGER;
      m.managedProjectIds.mockResolvedValue(new Set([P_GHOST]));
      m.loadAllocations.mockResolvedValue([{ employeeId: A1, projectId: P_GHOST, weeklyHours: 8, startDate: '2026-12-07', endDate: '2026-12-31' }]);
      const { body } = await get(`/hours${RANGE}`);
      expect(body.allocation).toEqual([{ employeeId: A1, employeeName: 'Asha', projectId: P_GHOST, projectName: '—', color: '', allocated: 8, actual: 0 }]);
    });

    it("uses the organisation's weekday overtime multiplier for payable hours", async () => {
      m.policy = { weekdayMultiplier: 2 };
      const { body } = await get(`/hours${RANGE}`);
      expect(body.overtime[0].payable).toBe(6);
      expect(body.overtimeMultiplier).toBe(2);
    });
  });

  describe('manager scope', () => {
    beforeEach(() => {
      m.user = MANAGER;
    });

    it("shows only the manager's projects plus their direct reports' activities", async () => {
      const { status, body, text } = await get(`/hours${RANGE}`);
      expect(status).toBe(200);
      expect(body.totals).toEqual({ actual: 38, approved: 20, pending: 18, overtime: 5, entries: 3 });
      expect(body.projects.map((p: { projectId: string }) => p.projectId)).toEqual([P1]);
      expect(body.employees.map((e: { employeeId: string }) => e.employeeId)).toEqual([A1]);
      expect(body.allocation.map((a: { projectId: string }) => a.projectId)).toEqual([P1]);
      expect(body.overtime.map((o: { employeeId: string }) => o.employeeId)).toEqual([A1]);
      // Nothing about the other manager's project or its people leaks into the response.
      expect(text).not.toContain(P2);
      expect(text).not.toContain(A2);
      expect(text).not.toContain('beta');
    });

    it("excludes activities of employees who don't report to the manager", async () => {
      m.loadEmployees.mockResolvedValue(new Map([
        [A1, employee(A1, 'Asha', 'associate', { managerId: OTHER_MGR })],
        [MGR, employee(MGR, 'Meera', 'manager')],
      ]));
      const { body } = await get(`/hours${RANGE}`);
      expect(body.totals).toMatchObject({ actual: 36, entries: 2 });
    });

    it('can report on one of their own projects', async () => {
      const res = await get(`/hours${RANGE}&projectId=${P1}`);
      expect(res.status).toBe(200);
      expect(res.body.totals).toEqual({ actual: 36, approved: 20, pending: 16, overtime: 5, entries: 2 });
    });

    it('reports nothing for a manager without projects', async () => {
      m.managedProjectIds.mockResolvedValue(new Set());
      m.loadEmployees.mockResolvedValue(new Map([[A1, employee(A1, 'Asha', 'associate')]]));
      const { body } = await get(`/hours${RANGE}`);
      expect(body.totals).toEqual({ actual: 0, approved: 0, pending: 0, overtime: 0, entries: 0 });
      expect(body.projects).toEqual([]);
      expect(body.employees).toEqual([]);
    });
  });
});
