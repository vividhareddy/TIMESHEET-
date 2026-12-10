/**
 * Route tests for src/routes/workProgress.ts. The real router runs on an in-memory Express app; the
 * timesheet/employee loaders, the Project model, the scope helpers and authentication are mocked, so no
 * MongoDB connection is needed. The fetchTimesheets mock applies the same employee/weekStart filters
 * as the real query, so the route's own date filtering is exercised realistically.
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
const GONE_EMP = '00000000-0000-4000-8000-000000000019';
const P1 = '00000000-0000-4000-8000-0000000000a1';
const P2 = '00000000-0000-4000-8000-0000000000a2';
const GONE_PROJECT = '00000000-0000-4000-8000-0000000000a9';

const user = (id: string, systemRole: 'admin' | 'manager' | 'associate') => ({ id, systemRole, organisationId: ORG, name: id, status: 'active' });
const ADMIN = user(ADMIN_ID, 'admin');
const MANAGER = user(MANAGER_ID, 'manager');
const ASSOCIATE = user(ASSOC1, 'associate');

const task = (id: string, day: number, status: string, hoursSpent: number, extra: Record<string, unknown> = {}) =>
  ({ id, day, title: `Task ${id}`, description: `Did ${id}`, hoursSpent, status, blockers: '', ...extra });

/**
 * Work dates: t1 2026-11-30, t3 2026-12-01, t2 2026-12-02 (ASSOC1); t4 2026-12-07 (ASSOC2);
 * t7 2026-11-27 (MANAGER). t5 is on a deleted project and t6 belongs to a deleted employee — never shown.
 */
const TIMESHEETS = [
  {
    id: 'ts-a2', employeeId: ASSOC2, weekStart: '2026-12-07', updatedAt: '2026-12-08T09:00:00.000Z',
    entries: [
      { projectId: P2, tasks: [task('t4', 0, 'not_started', 0)] },
      { projectId: GONE_PROJECT, tasks: [task('t5', 1, 'completed', 4)] },
    ],
  },
  {
    id: 'ts-a1', employeeId: ASSOC1, weekStart: '2026-11-30', updatedAt: '2026-12-04T10:00:00.000Z',
    entries: [
      { projectId: P1, tasks: [task('t1', 0, 'completed', 2), task('t2', 2, 'in_progress', 3.333)] },
      { projectId: P2, tasks: [task('t3', 1, 'blocked', 1.5, { blockers: 'Waiting on API keys' })] },
    ],
  },
  {
    id: 'ts-gone', employeeId: GONE_EMP, weekStart: '2026-11-30', updatedAt: '2026-12-04T10:00:00.000Z',
    entries: [{ projectId: P1, tasks: [task('t6', 3, 'completed', 8)] }],
  },
  {
    id: 'ts-mgr', employeeId: MANAGER_ID, weekStart: '2026-11-23', updatedAt: '2026-11-28T10:00:00.000Z',
    entries: [{ projectId: P2, tasks: [task('t7', 4, 'completed', 1)] }, { projectId: P1, tasks: [] }],
  },
];

const employee = (id: string, code: string, name: string) => [id, { id, employeeCode: code, name }] as const;
const EMPLOYEES = new Map([
  employee(ASSOC1, 'EMP0011', 'Asha Rao'),
  employee(ASSOC2, 'EMP0012', 'Ben Ito'),
  employee(MANAGER_ID, 'EMP0002', 'Mira Shah'),
]);
const PROJECTS = [
  { _id: P1, code: 'ALPHA', name: 'Alpha' },
  { _id: P2, code: 'BETA', name: 'Beta' },
];

// ------------------------------------------------------------------ mocks

const m = vi.hoisted(() => ({
  user: null as null | Record<string, unknown>,
  timesheets: [] as Array<Record<string, unknown>>,
  projectDoc: null as null | Record<string, unknown>,
  fetchTimesheets: vi.fn(),
  loadEmployees: vi.fn(),
  Project: { find: vi.fn(), findOne: vi.fn() },
  managedProjectIds: vi.fn(),
  teamEmployeeIds: vi.fn(),
  visibleEmployeeIds: vi.fn(),
}));

// http.js re-exports helpers from mongo.js; mock it so config/connection code never loads.
vi.mock('../src/mongo.js', () => ({
  withTransaction: vi.fn(),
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
  fetchTimesheets: m.fetchTimesheets,
  loadEmployees: m.loadEmployees,
}));

vi.mock('../src/models/project.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/project.js')>()),
  Project: m.Project,
}));

vi.mock('../src/scope.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/scope.js')>()), // keeps the real canSee
  managedProjectIds: m.managedProjectIds,
  teamEmployeeIds: m.teamEmployeeIds,
  visibleEmployeeIds: m.visibleEmployeeIds,
}));

const { HttpError } = await import('../src/http.js');
const { workProgressRouter } = await import('../src/routes/workProgress.js');

/** A chainable, awaitable stand-in for a Mongoose query that resolves to `value`. */
function query<T>(value: T) {
  const chain = {
    select: () => chain,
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
  app.use('/api/work-progress', workProgressRouter);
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
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/work-progress`;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T09:00:00Z'));
});

afterAll(async () => {
  vi.useRealTimers();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function get(path: string) {
  const res = await fetch(base + path);
  const text = await res.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (text ? JSON.parse(text) : null) as any };
}

const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id);

beforeEach(() => {
  vi.clearAllMocks();
  m.user = ADMIN;
  m.timesheets = TIMESHEETS;
  m.projectDoc = { managerId: MANAGER_ID };

  // Mirrors the real query: organisation, employeeIds ($in) and weekStart range ($gte from / $lte to).
  m.fetchTimesheets.mockImplementation(async (org: string, f: { employeeIds?: string[]; from?: string; to?: string } = {}) =>
    org !== ORG ? [] : m.timesheets.filter((t) =>
      (!f.employeeIds || f.employeeIds.includes(t.employeeId as string))
      && (!f.from || (t.weekStart as string) >= f.from)
      && (!f.to || (t.weekStart as string) <= f.to)));
  m.loadEmployees.mockResolvedValue(EMPLOYEES);
  m.Project.find.mockImplementation(() => query(PROJECTS));
  m.Project.findOne.mockImplementation(() => query(m.projectDoc));
  m.managedProjectIds.mockResolvedValue(new Set([P1]));
  m.teamEmployeeIds.mockResolvedValue(new Set([ASSOC2]));
  m.visibleEmployeeIds.mockResolvedValue('all');
});

// ============================================================ authentication

describe('authentication', () => {
  it.each(['/team', `/employee/${ASSOC1}`, `/project/${P1}`, '/summary'])('GET %s requires sign-in', async (path) => {
    m.user = null;
    const res = await get(path);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ message: 'Please sign in to continue.' });
    expect(m.fetchTimesheets).not.toHaveBeenCalled();
  });
});

// ====================================================================== team

describe('GET /api/work-progress/team', () => {
  it('is not available to associates', async () => {
    m.user = ASSOCIATE;
    const res = await get('/team');
    expect(res.status).toBe(403);
    expect(m.fetchTimesheets).not.toHaveBeenCalled();
  });

  it('flattens every task for an admin, newest work date first', async () => {
    const res = await get('/team');
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual(['t4', 't2', 't3', 't1', 't7']);
    expect(m.fetchTimesheets).toHaveBeenCalledWith(ORG, {});
    expect(m.loadEmployees).toHaveBeenCalledWith(ORG);
    expect(m.Project.find).toHaveBeenCalledWith({ organisationId: ORG });
    expect(m.managedProjectIds).not.toHaveBeenCalled();
  });

  it('returns rows in the API shape, with the date derived from the week start and task day', async () => {
    const res = await get('/team');
    expect(res.body.find((r: { id: string }) => r.id === 't3')).toEqual({
      id: 't3', employeeId: ASSOC1, employeeCode: 'EMP0011', employeeName: 'Asha Rao',
      projectId: P2, projectCode: 'BETA', projectName: 'Beta', workDate: '2026-12-01',
      taskTitle: 'Task t3', workDescription: 'Did t3', hoursSpent: 1.5, workStatus: 'blocked',
      blockers: 'Waiting on API keys', createdAt: '2026-12-04T10:00:00.000Z',
    });
  });

  it('skips tasks on deleted projects and of deleted employees', async () => {
    const rows = (await get('/team')).body;
    expect(ids(rows)).not.toContain('t5');
    expect(ids(rows)).not.toContain('t6');
  });

  it('returns an empty list without further queries when there are no timesheets', async () => {
    m.timesheets = [];
    const res = await get('/team');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
    expect(m.loadEmployees).not.toHaveBeenCalled();
    expect(m.Project.find).not.toHaveBeenCalled();
  });

  it("scopes a manager to their projects, their team and their own tasks", async () => {
    m.user = MANAGER;
    const res = await get('/team');
    expect(res.status).toBe(200);
    // t1/t2: managed project P1; t4: team member ASSOC2; t7: own. t3 (ASSOC1 on P2) is hidden.
    expect(ids(res.body)).toEqual(['t4', 't2', 't1', 't7']);
    expect(m.managedProjectIds).toHaveBeenCalledWith(MANAGER);
    expect(m.teamEmployeeIds).toHaveBeenCalledWith(MANAGER);
  });

  it("does not let a manager widen their scope with an employeeId filter", async () => {
    m.user = MANAGER;
    m.managedProjectIds.mockResolvedValue(new Set());
    m.teamEmployeeIds.mockResolvedValue(new Set());
    expect((await get(`/team?employeeId=${ASSOC1}`)).body).toEqual([]);
  });

  describe('filters', () => {
    it('from: fetches weeks that may contain the date, then filters per task date', async () => {
      const res = await get('/team?from=2026-12-01');
      expect(m.fetchTimesheets).toHaveBeenCalledWith(ORG, { from: '2026-11-25' });
      expect(ids(res.body)).toEqual(['t4', 't2', 't3']);
    });

    it('to: includes tasks up to and including the date', async () => {
      const res = await get('/team?to=2026-12-01');
      expect(m.fetchTimesheets).toHaveBeenCalledWith(ORG, { to: '2026-12-01' });
      expect(ids(res.body)).toEqual(['t3', 't1', 't7']);
    });

    it('from and to on the same day return that day only', async () => {
      expect(ids((await get('/team?from=2026-12-01&to=2026-12-01')).body)).toEqual(['t3']);
    });

    it('employeeId narrows the timesheet query', async () => {
      const res = await get(`/team?employeeId=${ASSOC2}`);
      expect(m.fetchTimesheets).toHaveBeenCalledWith(ORG, { employeeIds: [ASSOC2] });
      expect(ids(res.body)).toEqual(['t4']);
    });

    it('projectId keeps only that project', async () => {
      expect(ids((await get(`/team?projectId=${P2}`)).body)).toEqual(['t4', 't3', 't7']);
    });

    it.each([
      ['not_started', ['t4']],
      ['in_progress', ['t2']],
      ['completed', ['t1', 't7']],
      ['blocked', ['t3']],
    ])('status=%s keeps only that status', async (status, expected) => {
      expect(ids((await get(`/team?status=${status}`)).body)).toEqual(expected);
    });

    it('trims filter values and ignores empty ones', async () => {
      const res = await get(`/team?from=&to=&employeeId=&projectId=&status=&projectId=`);
      expect(res.status).toBe(200);
      expect(m.fetchTimesheets).toHaveBeenCalledWith(ORG, {});
      expect(ids((await get(`/team?status=%20blocked%20`)).body)).toEqual(['t3']);
    });

    it.each([
      ['from=2026-13-01', 'from must be a date (YYYY-MM-DD).'],
      ['from=01/12/2026', 'from must be a date (YYYY-MM-DD).'],
      ['to=2026-02-30', 'to must be a date (YYYY-MM-DD).'],
      ['to=tomorrow', 'to must be a date (YYYY-MM-DD).'],
    ])('rejects %s', async (q, message) => {
      const res = await get(`/team?${q}`);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ message });
      expect(m.fetchTimesheets).not.toHaveBeenCalled();
    });

    it('rejects a range whose start is after its end', async () => {
      const res = await get('/team?from=2026-12-07&to=2026-12-01');
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ message: 'from must be on or before to.' });
      expect(m.fetchTimesheets).not.toHaveBeenCalled();
    });

    it('rejects an unknown status instead of silently returning nothing', async () => {
      const res = await get('/team?status=done');
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ message: 'status must be one of: not_started, in_progress, completed, blocked.' });
      expect(m.fetchTimesheets).not.toHaveBeenCalled();
    });
  });

  it('returns 500 when loading fails', async () => {
    m.fetchTimesheets.mockRejectedValue(new Error('db down'));
    expect((await get('/team')).status).toBe(500);
  });
});

// ================================================================== employee

describe('GET /api/work-progress/employee/:employeeId', () => {
  it('returns 404 for a malformed id without checking scope', async () => {
    const res = await get('/employee/not-a-uuid');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Employee not found.' });
    expect(m.visibleEmployeeIds).not.toHaveBeenCalled();
  });

  it("lets an associate read their own progress", async () => {
    m.user = ASSOCIATE;
    m.visibleEmployeeIds.mockResolvedValue(new Set([ASSOC1]));
    const res = await get(`/employee/${ASSOC1}`);
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual(['t2', 't3', 't1']);
    expect(m.visibleEmployeeIds).toHaveBeenCalledWith(ASSOCIATE);
    expect(m.fetchTimesheets).toHaveBeenCalledWith(ORG, { employeeIds: [ASSOC1] });
  });

  it("refuses an associate another employee's progress", async () => {
    m.user = ASSOCIATE;
    m.visibleEmployeeIds.mockResolvedValue(new Set([ASSOC1]));
    const res = await get(`/employee/${ASSOC2}`);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ message: "You cannot view this employee's work progress." });
    expect(m.fetchTimesheets).not.toHaveBeenCalled();
  });

  it('lets a manager read a visible teammate, across all their projects', async () => {
    m.user = MANAGER;
    m.visibleEmployeeIds.mockResolvedValue(new Set([MANAGER_ID, ASSOC1]));
    expect(ids((await get(`/employee/${ASSOC1}`)).body)).toEqual(['t2', 't3', 't1']);
  });

  it('refuses a manager an employee outside their team', async () => {
    m.user = MANAGER;
    m.visibleEmployeeIds.mockResolvedValue(new Set([MANAGER_ID, ASSOC2]));
    expect((await get(`/employee/${ASSOC1}`)).status).toBe(403);
  });

  it('lets an admin read anyone', async () => {
    expect(ids((await get(`/employee/${ASSOC2}`)).body)).toEqual(['t4']);
  });

  it('ignores an employeeId query parameter that differs from the path', async () => {
    m.user = ASSOCIATE;
    m.visibleEmployeeIds.mockResolvedValue(new Set([ASSOC1]));
    const res = await get(`/employee/${ASSOC1}?employeeId=${ASSOC2}`);
    expect(ids(res.body)).toEqual(['t2', 't3', 't1']);
    expect(m.fetchTimesheets).toHaveBeenCalledWith(ORG, { employeeIds: [ASSOC1] });
  });

  it('applies the other filters', async () => {
    const res = await get(`/employee/${ASSOC1}?from=2026-12-01&projectId=${P2}`);
    expect(ids(res.body)).toEqual(['t3']);
  });

  it('validates the filters', async () => {
    expect((await get(`/employee/${ASSOC1}?from=nope`)).status).toBe(400);
  });

  it('returns an empty list for an employee with no timesheets', async () => {
    expect((await get(`/employee/${ADMIN_ID}`)).body).toEqual([]);
  });
});

// =================================================================== project

describe('GET /api/work-progress/project/:projectId', () => {
  it('is not available to associates', async () => {
    m.user = ASSOCIATE;
    expect((await get(`/project/${P1}`)).status).toBe(403);
  });

  it('returns 404 for a malformed id', async () => {
    const res = await get('/project/xyz');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Project not found.' });
  });

  it("lets an admin read any project's progress without a manager check", async () => {
    const res = await get(`/project/${P1}`);
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual(['t2', 't1']);
    expect(m.Project.findOne).not.toHaveBeenCalled();
  });

  it("lets a manager read their own project's progress, for every member", async () => {
    m.user = MANAGER;
    const res = await get(`/project/${P1}`);
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual(['t2', 't1']);
    expect(m.Project.findOne).toHaveBeenCalledWith({ organisationId: ORG, _id: P1 });
  });

  it("refuses a manager a project they do not manage", async () => {
    m.user = MANAGER;
    m.projectDoc = { managerId: OTHER_MANAGER_ID };
    const res = await get(`/project/${P1}`);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ message: 'You can only view progress for projects you manage.' });
    expect(m.fetchTimesheets).not.toHaveBeenCalled();
  });

  it('refuses a manager when the project does not exist', async () => {
    m.user = MANAGER;
    m.projectDoc = null;
    expect((await get(`/project/${P1}`)).status).toBe(403);
  });

  it('ignores a projectId query parameter that differs from the path', async () => {
    expect(ids((await get(`/project/${P1}?projectId=${P2}`)).body)).toEqual(['t2', 't1']);
  });

  it('applies the other filters', async () => {
    expect(ids((await get(`/project/${P2}?employeeId=${ASSOC1}`)).body)).toEqual(['t3']);
    expect(ids((await get(`/project/${P2}?status=completed`)).body)).toEqual(['t7']);
  });
});

// =================================================================== summary

describe('GET /api/work-progress/summary', () => {
  it('is not available to associates', async () => {
    m.user = ASSOCIATE;
    expect((await get('/summary')).status).toBe(403);
  });

  it('counts tasks by status, distinct people and total hours for an admin', async () => {
    const res = await get('/summary');
    expect(res.status).toBe(200);
    // t4 not_started 0h, t2 in_progress 3.333h, t3 blocked 1.5h, t1 completed 2h, t7 completed 1h.
    expect(res.body).toEqual({ teamMembers: 3, completed: 2, inProgress: 1, blocked: 1, notStarted: 1, totalHours: 7.83 });
  });

  it("only counts what the manager may see", async () => {
    m.user = MANAGER;
    // t4 (ASSOC2), t2 + t1 (P1), t7 (own).
    expect((await get('/summary')).body).toEqual({ teamMembers: 3, completed: 2, inProgress: 1, blocked: 0, notStarted: 1, totalHours: 6.33 });
  });

  it('respects the filters', async () => {
    expect((await get('/summary?status=blocked')).body).toEqual({ teamMembers: 1, completed: 0, inProgress: 0, blocked: 1, notStarted: 0, totalHours: 1.5 });
    expect((await get('/summary?from=2026-12-07')).body).toEqual({ teamMembers: 1, completed: 0, inProgress: 0, blocked: 0, notStarted: 1, totalHours: 0 });
  });

  it('returns zeros when there is nothing to count', async () => {
    m.timesheets = [];
    expect((await get('/summary')).body).toEqual({ teamMembers: 0, completed: 0, inProgress: 0, blocked: 0, notStarted: 0, totalHours: 0 });
  });

  it('validates the filters', async () => {
    expect((await get('/summary?to=bad')).status).toBe(400);
    expect((await get('/summary?status=bogus')).status).toBe(400);
  });
});
