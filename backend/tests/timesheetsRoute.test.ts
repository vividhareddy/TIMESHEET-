/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Route tests for src/routes/timesheets.ts (timesheetsRouter + approvalsRouter).
 *
 * The real routers run on an in-memory Express app. The Mongoose models are replaced by a tiny
 * in-memory document store (filters, positional `$` / `$[]` / `$[name]` updates, sort, transactions
 * that roll back on error), so the real data.ts helpers (fetchTimesheets, lockDoc, isEntryLocked …)
 * and the real rule libraries (workCalc, timesheetRules, dates) run unmocked. Only the loaders for
 * allocations / calendars / leave / employees, the scope helpers, settings/policy, the activity
 * rollout flag, config and authentication are stubbed.
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express, { type NextFunction, type Request, type Response } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ------------------------------------------------------------------ fixtures

const ORG = 'org-1';
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const E1 = uid(1); // associate (reports to M1)
const E2 = uid(2); // associate (reports to M2)
const M1 = uid(11); // manages P1, P3
const M2 = uid(12); // manages P2
const A1 = uid(21); // admin
const P1 = uid(101); // Apollo — accepts overtime
const P2 = uid(102); // Borealis — does not accept overtime
const P3 = uid(103); // Cygnus — accepts overtime
const TS = uid(501);
const MISSING = uid(999);
const WEEK = '2026-12-07'; // current week (today is Wed 2026-12-09)
const LAST_WEEK = '2026-11-30';
const W40 = [8, 8, 8, 8, 8, 0, 0];
const REG = Array(7).fill('regular');

const DEFAULT_SETTINGS = {
  defaultWeeklyTarget: 40, defaultHoursPerDay: 8, hourIncrement: 0.5, requireDescription: false,
  allowWeekendEntry: true, submissionDeadline: 'Monday 10:00', reminderEnabled: true,
};
const DEFAULT_POLICY = {
  enabled: true, dailyThreshold: 8, weeklyThreshold: 40, weekendApplicable: true, holidayApplicable: true,
  weekdayMultiplier: 1.5, weekendMultiplier: 2, maxWeeklyOvertime: 12, requirePreApproval: false,
  approver: 'project_manager', autoFlag: true,
};

const empDoc = (_id: string, name: string, systemRole: string, over: Record<string, unknown> = {}) => ({
  _id, organisationId: ORG, employeeCode: name.toUpperCase(), name, email: `${name.toLowerCase()}@acme.test`,
  systemRole, status: 'active', weeklyCapacity: 40, joinDate: '2026-01-01', calendarId: null, managerId: null,
  designation: 'Engineer', ...over,
});

// ------------------------------------------------------------------ in-memory store + mocks

const m = vi.hoisted(() => {
  const clone = <T>(v: T): T => structuredClone(v);
  const isOp = (c: any) => c !== null && typeof c === 'object' && !Array.isArray(c) && !(c instanceof Date)
    && Object.keys(c).length > 0 && Object.keys(c).every((k) => k.startsWith('$'));
  const eq = (a: any, b: any) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b);
  const resolve = (doc: any, path: string[]): any[] => {
    if (!path.length) return [doc];
    if (doc == null) return [undefined];
    const [head, ...rest] = path;
    const v = doc[head!];
    if (Array.isArray(v) && rest.length) return v.flatMap((el) => resolve(el, rest));
    return resolve(v, rest);
  };
  // eslint-disable-next-line prefer-const
  let matches: (doc: any, filter: any) => boolean;
  const test = (v: any, cond: any): boolean => {
    if (!isOp(cond)) return eq(v, cond);
    return Object.entries(cond).every(([op, arg]: [string, any]) => {
      switch (op) {
        case '$in': return arg.some((a: any) => eq(v, a));
        case '$nin': return !arg.some((a: any) => eq(v, a));
        case '$ne': return !eq(v, arg);
        case '$eq': return eq(v, arg);
        case '$gt': return v != null && v > arg;
        case '$gte': return v != null && v >= arg;
        case '$lt': return v != null && v < arg;
        case '$lte': return v != null && v <= arg;
        case '$elemMatch': return Array.isArray(v) && v.some((el) => matches(el, arg));
        default: throw new Error(`Unsupported operator ${op}`);
      }
    });
  };
  matches = (doc, filter) => Object.entries(filter ?? {}).every(([key, cond]: [string, any]) => {
    if (key === '$or') return cond.some((f: any) => matches(doc, f));
    const values = resolve(doc, key.split('.'));
    if (isOp(cond) && ('$ne' in cond || '$nin' in cond)) return values.every((v) => test(v, cond));
    return values.some((v) => test(v, cond));
  });
  const applyUpdate = (doc: any, update: any, filter: any = {}, opts: any = {}) => {
    for (const [op, fields] of Object.entries(update) as Array<[string, Record<string, any>]>) {
      if (op === '$inc') {
        for (const [k, v] of Object.entries(fields)) doc[k] = (doc[k] ?? 0) + v;
        continue;
      }
      if (op !== '$set') throw new Error(`Unsupported update ${op}`);
      for (const [path, value] of Object.entries(fields)) {
        const pos = /^entries\.\$(\[(\w*)\])?\.(.+)$/.exec(path);
        if (!pos) { doc[path] = clone(value); continue; }
        const [, bracket, name, field] = pos;
        let targets: any[];
        if (!bracket) {
          const sel = Object.entries(filter).filter(([k]) => k.startsWith('entries.')).map(([k, v]) => [k.slice(8), v] as const);
          const idx = doc.entries.findIndex((e: any) => sel.every(([k, v]) => test(e[k], v)));
          targets = idx >= 0 ? [doc.entries[idx]] : [];
        } else if (!name) targets = doc.entries;
        else {
          const af = (opts.arrayFilters ?? []).find((f: any) => Object.keys(f)[0]!.startsWith(`${name}.`));
          const cond = Object.fromEntries(Object.entries(af).map(([k, v]) => [k.slice(name.length + 1), v]));
          targets = doc.entries.filter((e: any) => matches(e, cond));
        }
        for (const t of targets) t[field!] = clone(value);
      }
    }
  };
  const compare = (spec: Record<string, number>) => (a: any, b: any) => {
    for (const [k, dir] of Object.entries(spec)) {
      const x = a[k] instanceof Date ? a[k].getTime() : a[k];
      const y = b[k] instanceof Date ? b[k].getTime() : b[k];
      if (x < y) return -dir;
      if (x > y) return dir;
    }
    return 0;
  };
  /** A chainable, awaitable stand-in for a Mongoose query; `compute` runs once, when awaited. */
  const query = (compute: () => any, single = false) => {
    let spec: Record<string, number> | undefined;
    let done: Promise<any> | undefined;
    const run = () => (done ??= Promise.resolve().then(() => {
      let v = compute();
      if (Array.isArray(v) && spec) v = [...v].sort(compare(spec));
      if (single) v = Array.isArray(v) ? (v[0] ?? null) : v;
      return v == null ? v : clone(v);
    }));
    const chain: any = {
      sort: (s: Record<string, number>) => { spec = s; return chain; },
      select: () => chain, session: () => chain, lean: () => chain,
      exec: () => run(),
      then: (res: any, rej: any) => run().then(res, rej),
    };
    return chain;
  };

  let seq = 0;
  const state: any = {
    db: { timesheets: [], events: [], overtime: [], projects: [], employees: [], reminders: [] },
    user: null, session: { id: 'fake-session' }, activities: false,
    settings: {}, policy: {}, allocations: [], leaves: [], calendars: new Map(),
    matches, query,
    loadAllocations: vi.fn(), loadApprovedLeaves: vi.fn(), loadCalendars: vi.fn(), loadEmployees: vi.fn(),
    visibleEmployeeIds: vi.fn(), managedProjectIds: vi.fn(), directReportIds: vi.fn(),
    readSettings: vi.fn(), readPolicy: vi.fn(),
    withTransaction: vi.fn(async (fn: (s: unknown) => Promise<unknown>) => {
      const snapshot = clone(state.db);
      try {
        return await fn(state.session);
      } catch (err) {
        state.db = snapshot; // all-or-nothing, like a real transaction
        throw err;
      }
    }),
  };
  const fakeModel = (key: string, defaults: () => Record<string, unknown> = () => ({})) => {
    const rows = (): any[] => state.db[key];
    const add = (d: any) => {
      const doc = { _id: `aaaaaaaa-0000-4000-8000-${(++seq).toString(16).padStart(12, '0')}`, ...defaults(), ...clone(d) };
      rows().push(doc);
      return doc;
    };
    const wrap = (d: any) => ({ ...clone(d), toObject: () => clone(d) });
    const updateWhere = (filter: any, update: any, opts: any, many: boolean) => query(() => {
      const hits = many ? rows().filter((d) => matches(d, filter)) : rows().filter((d) => matches(d, filter)).slice(0, 1);
      for (const d of hits) applyUpdate(d, update, filter, opts);
      return { modifiedCount: hits.length };
    });
    return {
      find: vi.fn((filter: any = {}) => query(() => rows().filter((d) => matches(d, filter)))),
      findOne: vi.fn((filter: any = {}) => query(() => rows().filter((d) => matches(d, filter)), true)),
      findById: vi.fn((id: string) => query(() => rows().filter((d) => d._id === id), true)),
      distinct: vi.fn((field: string, filter: any = {}) => query(() => [...new Set(rows().filter((d) => matches(d, filter)).map((d) => d[field]))])),
      create: vi.fn(async (input: any) => (Array.isArray(input) ? input.map((d) => wrap(add(d))) : wrap(add(input)))),
      insertMany: vi.fn(async (docs: any[]) => docs.map((d) => add(d))),
      updateOne: vi.fn((filter: any, update: any, opts?: any) => updateWhere(filter, update, opts, false)),
      updateMany: vi.fn((filter: any, update: any, opts?: any) => updateWhere(filter, update, opts, true)),
      deleteMany: vi.fn((filter: any) => query(() => {
        const keep = rows().filter((d) => !matches(d, filter));
        const n = rows().length - keep.length;
        state.db[key] = keep;
        return { deletedCount: n };
      })),
      findOneAndUpdate: vi.fn((filter: any, update: any, opts?: any) => query(() => {
        const d = rows().find((x) => matches(x, filter));
        if (!d) return null;
        applyUpdate(d, update, filter, opts);
        return d;
      })),
      bulkWrite: vi.fn(async (ops: any[]) => {
        for (const op of ops) {
          const { filter, update } = op.updateOne;
          const d = rows().find((x) => matches(x, filter));
          if (d) applyUpdate(d, update, filter);
        }
      }),
    };
  };
  state.Timesheet = fakeModel('timesheets', () => ({ updatedAt: new Date() }));
  state.Event = fakeModel('events', () => ({ at: new Date() }));
  state.Overtime = fakeModel('overtime', () => ({ status: 'pending', createdAt: new Date() }));
  state.Project = fakeModel('projects');
  state.Employee = fakeModel('employees');
  state.Reminder = fakeModel('reminders', () => ({ sentAt: new Date() }));
  return state;
});

vi.mock('../src/config.js', () => ({
  config: { workProgress: { minHours: 0, maxHours: 12 }, mongo: { uri: 'mongodb://localhost/test' }, jwt: {}, publicUrls: {} },
}));
vi.mock('../src/lib/activityRollout.js', () => ({ activitiesEnabled: () => m.activities, markActivitySchemaVerified: () => undefined }));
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
vi.mock('../src/routes/organisation.js', () => ({ readSettings: m.readSettings, readPolicy: m.readPolicy }));
vi.mock('../src/data.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/data.js')>()),
  loadAllocations: m.loadAllocations,
  loadApprovedLeaves: m.loadApprovedLeaves,
  loadCalendars: m.loadCalendars,
  loadEmployees: m.loadEmployees,
}));
vi.mock('../src/scope.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/scope.js')>()),
  visibleEmployeeIds: m.visibleEmployeeIds,
  managedProjectIds: m.managedProjectIds,
  directReportIds: m.directReportIds,
}));
vi.mock('../src/models/timesheet.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/timesheet.js')>()),
  TimesheetModel: m.Timesheet,
  TimesheetEvent: m.Event,
}));
vi.mock('../src/models/requests.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/requests.js')>()),
  OvertimeRequestModel: m.Overtime,
}));
vi.mock('../src/models/project.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/project.js')>()),
  Project: m.Project,
}));
vi.mock('../src/models/employee.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/employee.js')>()),
  EmployeeModel: m.Employee,
}));
vi.mock('../src/models/timesheetReminder.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/timesheetReminder.js')>()),
  TimesheetReminderModel: m.Reminder,
}));

const { HttpError } = await import('../src/http.js');
const { employeeFromDoc } = await import('../src/models/employee.js');
const { timesheetsRouter, approvalsRouter } = await import('../src/routes/timesheets.js');

// ------------------------------------------------------------------ server

let server: Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/timesheets', timesheetsRouter);
  app.use('/api/approvals', approvalsRouter);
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
  return { status: res.status, body: (text ? JSON.parse(text) : null) as any, headers: res.headers };
}

const as = (id: string) => {
  const doc = m.db.employees.find((e: any) => e._id === id);
  m.user = { ...employeeFromDoc(doc), organisationId: ORG };
};

const draft = (entries: unknown[], extra: Record<string, unknown> = {}) => call('PUT', '/timesheets/me/draft', { weekStart: WEEK, entries, ...extra });
const submit = (entries: unknown[], extra: Record<string, unknown> = {}) => call('POST', '/timesheets/me/submit', { weekStart: WEEK, entries, ...extra });
const entry = (projectId: string, hours: unknown = W40, extra: Record<string, unknown> = {}) => ({ projectId, hours, ...extra });
const review = (action: string, items: unknown[], comment?: string) => call('POST', '/approvals/review', { action, items, ...(comment === undefined ? {} : { comment }) });

const stored = (projectId: string, status: string, hours = W40, extra: Record<string, unknown> = {}) => ({
  projectId, hours, entryTypes: REG, description: '', tasks: [], status,
  managerComment: null, reviewedBy: null, reviewedAt: null, updatedAt: new Date(), ...extra,
});
function seedSheet(over: Record<string, unknown> = {}) {
  const doc = { _id: TS, organisationId: ORG, employeeId: E1, weekStart: WEEK, entries: [], updatedAt: new Date(), ...over };
  m.db.timesheets.push(doc);
  return doc;
}
const sheet = (id = TS) => m.db.timesheets.find((t: any) => t._id === id);
const mySheet = () => m.db.timesheets.find((t: any) => t.employeeId === E1 && t.weekStart === WEEK);
const otRows = () => m.db.overtime as any[];

beforeEach(() => {
  vi.clearAllMocks();
  vi.setSystemTime(new Date(2026, 11, 9, 10, 0, 0));
  m.activities = false;
  m.settings = { ...DEFAULT_SETTINGS };
  m.policy = { ...DEFAULT_POLICY };
  m.leaves = [];
  m.calendars = new Map();
  m.db = {
    timesheets: [], events: [], overtime: [], reminders: [],
    projects: [
      { _id: P1, organisationId: ORG, name: 'Apollo', color: '#111', managerId: M1, overtimeAccepted: true },
      { _id: P2, organisationId: ORG, name: 'Borealis', color: '#222', managerId: M2, overtimeAccepted: false },
      { _id: P3, organisationId: ORG, name: 'Cygnus', color: '#333', managerId: M1, overtimeAccepted: true },
    ],
    employees: [
      empDoc(E1, 'Asha', 'associate', { managerId: M1 }),
      empDoc(E2, 'Ben', 'associate', { managerId: M2 }),
      empDoc(M1, 'Mira', 'manager'),
      empDoc(M2, 'Noel', 'manager'),
      empDoc(A1, 'Ada', 'admin'),
    ],
  };
  m.allocations = [
    { id: 'al1', employeeId: E1, projectId: P1, weeklyHours: 30, startDate: '2026-11-01', endDate: '2027-03-31' },
    { id: 'al2', employeeId: E1, projectId: P2, weeklyHours: 10, startDate: '2026-11-01', endDate: '2027-03-31' },
    { id: 'al3', employeeId: E1, projectId: P3, weeklyHours: 5, startDate: '2026-11-01', endDate: '2027-03-31' },
    { id: 'al4', employeeId: E2, projectId: P2, weeklyHours: 40, startDate: '2026-11-01', endDate: '2027-03-31' },
  ];

  m.readSettings.mockImplementation(async () => m.settings);
  m.readPolicy.mockImplementation(async () => m.policy);
  m.loadCalendars.mockImplementation(async () => m.calendars);
  m.loadEmployees.mockImplementation(async () => new Map(m.db.employees.map((d: any) => [d._id, employeeFromDoc(d)])));
  m.loadAllocations.mockImplementation(async (_org: string, range: any = {}) => m.allocations.filter((a: any) =>
    (!range.employeeIds || range.employeeIds.includes(a.employeeId)) && (!range.from || a.endDate >= range.from) && (!range.to || a.startDate <= range.to)));
  m.loadApprovedLeaves.mockImplementation(async (_org: string, from: string, to: string) => m.leaves.filter((l: any) => l.date >= from && l.date <= to));
  m.managedProjectIds.mockImplementation(async (u: any) => new Set(m.db.projects.filter((p: any) => p.managerId === u.id).map((p: any) => p._id)));
  m.directReportIds.mockImplementation(async (u: any) => new Set(m.db.employees.filter((e: any) => e.managerId === u.id).map((e: any) => e._id)));
  m.visibleEmployeeIds.mockImplementation(async (u: any) => {
    if (u.systemRole === 'admin') return 'all';
    if (u.systemRole === 'manager') {
      const projects = new Set(m.db.projects.filter((p: any) => p.managerId === u.id).map((p: any) => p._id));
      const team = m.allocations.filter((a: any) => projects.has(a.projectId)).map((a: any) => a.employeeId);
      const reports = m.db.employees.filter((e: any) => e.managerId === u.id).map((e: any) => e._id);
      return new Set([u.id, ...team, ...reports]);
    }
    return new Set([u.id]);
  });
  as(E1);
});

// ============================================================ activity access

describe('GET /api/timesheets/me/activity-access', () => {
  it('reports the rollout flag to associates, uncached', async () => {
    const res = await call('GET', '/timesheets/me/activity-access');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: false });
    expect(res.headers.get('cache-control')).toBe('no-store');
    m.activities = true;
    expect((await call('GET', '/timesheets/me/activity-access')).body).toEqual({ enabled: true });
  });

  it('is associate-only and requires sign-in', async () => {
    as(M1);
    expect((await call('GET', '/timesheets/me/activity-access')).status).toBe(403);
    m.user = null;
    expect((await call('GET', '/timesheets/me/activity-access')).status).toBe(401);
  });
});

// ============================================================ save a draft

describe('PUT /api/timesheets/me/draft', () => {
  it('creates the week on first save and records a single "saved" event', async () => {
    const res = await draft([entry(P1, [8, 8, 8, 0, 0, 0, 0])]);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ employeeId: E1, weekStart: WEEK, entries: [{ projectId: P1, hours: [8, 8, 8, 0, 0, 0, 0], status: 'draft', entryTypes: REG }] });
    expect(m.db.timesheets).toHaveLength(1);
    expect(mySheet().organisationId).toBe(ORG);
    await draft([entry(P1, [8, 8, 8, 8, 0, 0, 0])]);
    expect(m.db.timesheets).toHaveLength(1);
    expect(mySheet().entries[0].hours).toEqual([8, 8, 8, 8, 0, 0, 0]);
    expect(m.db.events.filter((e: any) => e.action === 'saved')).toHaveLength(1);
    expect(mySheet().submittedAt).toBeUndefined();
  });

  it('normalises any date of the week to its Monday and accepts the two previous weeks', async () => {
    expect((await call('PUT', '/timesheets/me/draft', { weekStart: '2026-12-11', entries: [] })).body.weekStart).toBe(WEEK);
    expect((await call('PUT', '/timesheets/me/draft', { weekStart: '2026-11-23', entries: [] })).status).toBe(200);
  });

  it('is only for associates', async () => {
    as(M1);
    expect((await draft([])).status).toBe(403);
    as(A1);
    expect((await draft([])).status).toBe(403);
  });

  describe('request validation', () => {
    it.each([
      [{ entries: [] }, 'Week is required.'],
      [{ weekStart: '2026-13-01' }, 'Week is required.'],
      [{ weekStart: WEEK, entries: 'x' }, 'Entries must be a list.'],
      [{ weekStart: '2026-12-14', entries: [] }, 'Timesheets can only be saved for the current week or the two weeks before it.'],
      [{ weekStart: '2026-11-16', entries: [] }, 'Timesheets can only be saved for the current week or the two weeks before it.'],
      [{ weekStart: WEEK, entries: [null] }, 'Each timesheet entry must be an object.'],
      [{ weekStart: WEEK, entries: [[1]] }, 'Each timesheet entry must be an object.'],
      [{ weekStart: WEEK, entries: [{ activityKind: 'training' }] }, 'Only project entries can currently be saved or submitted.'],
      [{ weekStart: WEEK, entries: [{ activityKind: 'other', projectId: P1 }] }, 'Only project entries can currently be saved or submitted.'],
      [{ weekStart: WEEK, entries: [], activities: true }, 'Only project entries can currently be saved or submitted.'],
      [{ weekStart: WEEK, entries: [], removedEntryIds: [] }, 'Only project entries can currently be saved or submitted.'],
    ])('rejects %j', async (body, message) => {
      const res = await call('PUT', '/timesheets/me/draft', body);
      expect(res.status).toBe(400);
      expect(res.body.message).toBe(message);
      expect(m.db.timesheets).toHaveLength(0);
    });

    it('returns a field error for a missing week', async () => {
      expect((await call('PUT', '/timesheets/me/draft')).body).toEqual({ message: 'Week is required.', fieldErrors: { weekStart: 'Week is required.' } });
    });
  });

  describe('entry rules', () => {
    it('rejects a project twice and projects the employee is not allocated to', async () => {
      expect((await draft([entry(P1), entry(P1)])).body.message).toBe('Each project can appear only once on a timesheet.');
      m.allocations = m.allocations.filter((a: any) => a.projectId !== P3);
      const res = await draft([entry(P3)]);
      expect(res.status).toBe(403);
      expect(res.body.message).toBe('You can only record time on projects you are allocated to for this week.');
    });

    it.each([
      [[8, 8, 8], 'Each entry needs 7 daily values (Monday–Sunday).'],
      ['8', 'Each entry needs 7 daily values (Monday–Sunday).'],
      [[25, 0, 0, 0, 0, 0, 0], 'Daily hours must be between 0 and 24.'],
      [[-1, 0, 0, 0, 0, 0, 0], 'Daily hours must be between 0 and 24.'],
      [['abc', 0, 0, 0, 0, 0, 0], 'Daily hours must be between 0 and 24.'],
      [[7.25, 0, 0, 0, 0, 0, 0], 'Hours must be in 0.5-hour increments.'],
    ])('validates hours %j', async (hours, message) => {
      const res = await draft([entry(P1, hours)]);
      expect(res.status).toBe(400);
      expect(res.body.message).toBe(message);
    });

    it('uses the organisation hour increment', async () => {
      m.settings = { ...DEFAULT_SETTINGS, hourIncrement: 0.25 };
      expect((await draft([entry(P1, [7.25, 0, 0, 0, 0, 0, 0])])).status).toBe(200);
    });

    it.each([
      [['regular'], 'Each entry needs 7 daily entry types (Monday–Sunday).'],
      ['regular', 'Each entry needs 7 daily entry types (Monday–Sunday).'],
      [['regular', 'regular', 'nap', 'regular', 'regular', 'regular', 'regular'], 'Unknown entry type "nap".'],
    ])('validates entry types %j', async (entryTypes, message) => {
      expect((await draft([entry(P1, W40, { entryTypes })])).body.message).toBe(message);
    });

    it('computes Half Day hours on the server and zeroes Leave / Holiday days', async () => {
      const entryTypes = ['half_day', 'leave', 'holiday', 'regular', 'regular', 'regular', 'regular'];
      const res = await draft([entry(P1, [1, 8, 8, 8, 8, 0, 0], { entryTypes })]);
      expect(res.body.entries[0].hours).toEqual([4, 0, 0, 8, 8, 0, 0]);
    });

    it('refuses overtime-typed hours on a project that does not accept overtime', async () => {
      const entryTypes = ['overtime', ...REG.slice(1)];
      const res = await draft([entry(P2, W40, { entryTypes })]);
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('You are not permitted to claim overtime for this project. Please select another work type or contact your Project Manager.');
      expect((await draft([entry(P1, W40, { entryTypes })])).status).toBe(200);
    });

    it('refuses weekend hours when the organisation does not allow them', async () => {
      m.settings = { ...DEFAULT_SETTINGS, allowWeekendEntry: false };
      expect((await draft([entry(P1, [8, 8, 8, 8, 8, 2, 0])])).body.message).toBe('Weekend entries are not allowed by your organisation.');
    });

    it('refuses hours outside the allocation dates', async () => {
      m.allocations = [{ id: 'x', employeeId: E1, projectId: P1, weeklyHours: 40, startDate: '2026-11-01', endDate: '2026-12-08' }];
      expect((await draft([entry(P1, [8, 8, 8, 0, 0, 0, 0])])).body.message).toBe('Apollo: you are not allocated to it on 2026-12-09.');
    });

    it('refuses a day above 24 hours across projects', async () => {
      expect((await draft([entry(P1, [20, 0, 0, 0, 0, 0, 0]), entry(P3, [5, 0, 0, 0, 0, 0, 0])])).body.message).toBe('A day cannot exceed 24 hours in total.');
    });

    it('refuses hours on approved full-day leave and caps half-day leave', async () => {
      m.leaves = [{ employeeId: E1, date: '2026-12-07', duration: 'full', hours: 8, status: 'approved' }];
      expect((await draft([entry(P1, [1, 0, 0, 0, 0, 0, 0])])).body.message).toBe('You are on approved full-day leave on 2026-12-07, so no hours can be recorded that day.');
      m.leaves = [{ employeeId: E1, date: '2026-12-08', duration: 'half', hours: 4, status: 'approved' }];
      expect((await draft([entry(P1, [0, 5, 0, 0, 0, 0, 0])])).body.message).toBe('You are on approved half-day leave on 2026-12-08, so at most 4h can be recorded that day.');
      expect((await draft([entry(P1, [0, 4, 0, 0, 0, 0, 0])])).status).toBe(200);
    });

    it("ignores other employees' leave", async () => {
      m.leaves = [{ employeeId: E2, date: '2026-12-07', duration: 'full', hours: 8, status: 'approved' }];
      expect((await draft([entry(P1)])).status).toBe(200);
    });
  });

  describe('tasks', () => {
    const task = (over: Record<string, unknown> = {}) => ({ day: 0, title: 'Build', description: 'Did it', hoursSpent: 2, status: 'in_progress', ...over });

    it('stores valid tasks, assigning ids and defaulting unknown statuses', async () => {
      const res = await draft([entry(P1, W40, { tasks: [task(), task({ id: 'keep-me', status: 'weird', blockers: ' none ' })] })]);
      const [t1, t2] = res.body.entries[0].tasks;
      expect(t1).toMatchObject({ day: 0, title: 'Build', description: 'Did it', hoursSpent: 2, status: 'in_progress', blockers: '' });
      expect(t1.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(t2).toMatchObject({ id: 'keep-me', status: 'not_started', blockers: 'none' });
    });

    it('drops tasks on days that are not regular or overtime', async () => {
      const entryTypes = ['leave', ...REG.slice(1)];
      const res = await draft([entry(P1, [0, 8, 8, 8, 8, 0, 0], { entryTypes, tasks: [task({ day: 0 }), task({ day: 1 })] })]);
      expect(res.body.entries[0].tasks.map((t: any) => t.day)).toEqual([1]);
    });

    it.each([
      ['x', 'Tasks must be a list.'],
      [[task({ day: 7 })], 'Each task needs a valid day (Monday–Sunday).'],
      [[task({ day: 1.5 })], 'Each task needs a valid day (Monday–Sunday).'],
      [[null], 'Each task needs a valid day (Monday–Sunday).'],
      [[task({ title: ' ' })], 'Each task needs a title.'],
      [[task({ title: 'x'.repeat(201) })], 'Task titles can be at most 200 characters.'],
      [[task({ description: 'x'.repeat(2001) })], 'Task descriptions can be at most 2000 characters.'],
      [[task({ hoursSpent: 0 })], "A task's hours must be between 0.01 and 12."],
      [[task({ hoursSpent: 12.5 })], "A task's hours must be between 0.01 and 12."],
      [[task({ hoursSpent: 'abc' })], "A task's hours must be between 0.01 and 12."],
      [[task({ blockers: 'x'.repeat(2001) })], 'Blocker details can be at most 2000 characters.'],
    ])('rejects tasks %#', async (tasks, message) => {
      const res = await draft([entry(P1, W40, { tasks })]);
      expect(res.status).toBe(400);
      expect(res.body.message).toBe(message);
    });

    it('does not require task descriptions for a draft, only on submit when the setting is on', async () => {
      m.settings = { ...DEFAULT_SETTINGS, requireDescription: true };
      expect((await draft([entry(P1, W40, { tasks: [task({ description: '' })] })])).status).toBe(200);
      const res = await submit([entry(P1, W40, { tasks: [task({ description: '' })] })]);
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('Add a description for the task "Build".');
    });
  });

  describe('locked and reviewed entries', () => {
    it('never changes pending/approved entries and keeps them when omitted', async () => {
      seedSheet({ entries: [stored(P1, 'approved'), stored(P2, 'pending', [0, 0, 0, 0, 0, 0, 0]), stored(P3, 'draft', [1, 0, 0, 0, 0, 0, 0])] });
      const res = await draft([entry(P1, [1, 1, 1, 1, 1, 0, 0])]);
      expect(res.status).toBe(200);
      const byProject = Object.fromEntries(sheet().entries.map((e: any) => [e.projectId, e]));
      expect(byProject[P1].hours).toEqual(W40);
      expect(byProject[P1].status).toBe('approved');
      expect(byProject[P2].status).toBe('pending');
      expect(byProject[P3]).toBeUndefined(); // a draft left out of the payload is removed
    });

    it('keeps review details on a returned entry while the employee edits it', async () => {
      const reviewedAt = new Date('2026-12-08T09:00:00Z');
      seedSheet({ entries: [stored(P1, 'returned', W40, { managerComment: 'Split Monday', reviewedBy: M1, reviewedAt, originalHours: [9, 8, 8, 8, 8, 0, 0], description: 'legacy' })] });
      const res = await draft([entry(P1, [7, 9, 8, 8, 8, 0, 0])]);
      expect(res.body.entries[0]).toMatchObject({
        hours: [7, 9, 8, 8, 8, 0, 0], status: 'returned', managerComment: 'Split Monday', reviewedBy: M1,
        reviewedAt: reviewedAt.toISOString(), originalHours: [9, 8, 8, 8, 8, 0, 0], description: 'legacy',
      });
    });

    it('lets the employee keep editing a project whose allocation is gone if it is already on the sheet', async () => {
      seedSheet({ entries: [stored(P3, 'returned')] });
      m.allocations = m.allocations.filter((a: any) => a.projectId !== P3);
      expect((await draft([entry(P3, [8, 8, 8, 8, 7, 0, 0])])).status).toBe(200);
    });

    it('refuses to overwrite a sheet holding Training/Event rows while activities are off', async () => {
      seedSheet({ entries: [{ entryId: uid(700), activityKind: 'event', name: 'Offsite', description: 'x', hours: W40, status: 'draft' }] });
      const res = await draft([entry(P1)]);
      expect(res.status).toBe(409);
      expect(res.body.message).toBe('Timesheets with non-project activities cannot currently be edited.');
    });
  });

  describe('first-save race', () => {
    const dup = (index: string) => Object.assign(new Error(`E11000 duplicate key error collection: x index: ${index} dup key`), { code: 11000 });

    it('retries once when another request created the week first', async () => {
      m.Timesheet.create.mockImplementationOnce(async () => { throw dup('timesheets_employee_week_key'); });
      const res = await draft([entry(P1)]);
      expect(res.status).toBe(200);
      expect(m.withTransaction).toHaveBeenCalledTimes(2);
      expect(m.db.timesheets).toHaveLength(1);
    });

    it('does not retry other errors', async () => {
      m.Timesheet.create.mockImplementationOnce(async () => { throw dup('some_other_key'); });
      expect((await draft([entry(P1)])).status).toBe(500);
      expect(m.withTransaction).toHaveBeenCalledTimes(1);
    });
  });
});

// ============================================================ submit

describe('POST /api/timesheets/me/submit', () => {
  it('submits the week: entries pending, submittedAt set, "submitted" event', async () => {
    const res = await submit([entry(P1, [6, 6, 6, 6, 6, 0, 0]), entry(P3, [2, 2, 2, 2, 2, 0, 0])]);
    expect(res.status).toBe(200);
    expect(res.body.entries.map((e: any) => e.status)).toEqual(['pending', 'pending']);
    expect(res.body.submittedAt).toBe(new Date(2026, 11, 9, 10).toISOString());
    expect(res.body.history.map((h: any) => [h.action, h.comment])).toEqual([['submitted', 'Weekly timesheet submitted.']]);
  });

  it('marks a later submission as a resubmission', async () => {
    seedSheet({ entries: [stored(P1, 'returned')] });
    const res = await submit([entry(P1)]);
    expect(res.body.history.at(-1)).toMatchObject({ action: 'resubmitted', comment: 'Corrections made and timesheet resubmitted.', actorId: E1 });
  });

  it('refuses when every entry is already submitted', async () => {
    seedSheet({ entries: [stored(P1, 'pending')] });
    const res = await submit([entry(P1)]);
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('All entries for this week are already submitted.');
  });

  it('refuses a week with no hours', async () => {
    expect((await submit([entry(P1, [0, 0, 0, 0, 0, 0, 0])])).body.message).toBe('Enter your project hours before submitting.');
    expect((await submit([])).body.message).toBe('All entries for this week are already submitted.');
  });

  it('enforces the weekly target, and rolls the whole save back when it fails', async () => {
    const res = await submit([entry(P1, [8, 8, 8, 8, 7, 0, 0])]);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('You have logged 39h this week, below your expected 40h (adjusted for approved leave and holidays). Enter at least 40h before submitting.');
    expect(m.db.timesheets).toHaveLength(0);
    expect(m.db.events).toHaveLength(0);
  });

  it('lowers the target for approved leave and holidays', async () => {
    m.leaves = [{ employeeId: E1, date: '2026-12-07', duration: 'full', hours: 8, status: 'approved' }];
    expect((await submit([entry(P1, [0, 8, 8, 8, 8, 0, 0])])).status).toBe(200);

    m.db.timesheets = [];
    m.leaves = [];
    m.db.employees[0].calendarId = 'cal-1';
    as(E1);
    m.calendars = new Map([['cal-1', { id: 'cal-1', workingDays: [1, 2, 3, 4, 5], hoursPerDay: 8, holidays: [{ date: '2026-12-08', name: 'Founders', type: 'public' }] }]]);
    expect((await submit([entry(P1, [8, 0, 8, 8, 8, 0, 0])])).status).toBe(200);
  });

  it('counts already approved entries toward the target', async () => {
    seedSheet({ entries: [stored(P1, 'approved', [6, 6, 6, 6, 6, 0, 0]), stored(P3, 'returned', [2, 2, 2, 2, 2, 0, 0])] });
    const res = await submit([entry(P3, [2, 2, 2, 2, 2, 0, 0])]);
    expect(res.status).toBe(200);
    expect(res.body.entries.find((e: any) => e.projectId === P3).status).toBe('pending');
  });

  it('requires at least one task per project with hours when descriptions are required', async () => {
    m.settings = { ...DEFAULT_SETTINGS, requireDescription: true };
    const res = await submit([entry(P1, [6, 6, 6, 6, 6, 0, 0], { tasks: [{ day: 0, title: 'T', description: 'D', hoursSpent: 1 }] }), entry(P3, [2, 2, 2, 2, 2, 0, 0])]);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'Add at least one task for Cygnus before submitting.', fieldErrors: { [P3]: 'At least one task is required.' } });
  });

  describe('overtime', () => {
    it('auto-flags overtime per project for review', async () => {
      const res = await submit([entry(P1, [9, 9, 9, 9, 9, 0, 0])]);
      expect(res.status).toBe(200);
      expect(otRows()).toEqual([expect.objectContaining({
        organisationId: ORG, employeeId: E1, projectId: P1, weekStart: WEEK, hours: 5, source: 'timesheet', timesheetId: mySheet()._id, status: 'pending',
        reason: 'Additional hours flagged automatically from the submitted timesheet.',
      })]);
    });

    it('enforces the weekly overtime maximum', async () => {
      const res = await submit([entry(P1, [11, 11, 11, 11, 11, 0, 0])]);
      expect(res.status).toBe(400);
      expect(res.body.message).toBe("This week has 15 h of overtime, above your organisation's weekly maximum of 12 h.");
      expect(otRows()).toHaveLength(0);
    });

    it('requires an approved pre-approval when the policy says so', async () => {
      m.policy = { ...DEFAULT_POLICY, requirePreApproval: true };
      expect((await submit([entry(P1, [9, 9, 9, 9, 9, 0, 0])])).body.message)
        .toBe('Apollo has 5 h of overtime this week. Your organisation requires an approved overtime request before submitting it.');
      m.db.overtime.push({ _id: uid(800), organisationId: ORG, employeeId: E1, projectId: P1, weekStart: WEEK, hours: 5, source: 'pre_approval', status: 'approved' });
      expect((await submit([entry(P1, [9, 9, 9, 9, 9, 0, 0])])).status).toBe(200);
    });

    it('never flags overtime to a project that does not accept it', async () => {
      expect((await submit([entry(P2, [9, 9, 9, 9, 9, 0, 0])])).status).toBe(200);
      expect(otRows()).toHaveLength(0);
    });

    it("honours the employee's choice of project for a day's overtime", async () => {
      await submit([entry(P1, [6, 8, 8, 8, 8, 0, 0]), entry(P3, [4, 0, 0, 0, 0, 0, 0])]);
      expect(otRows().map((o) => [o.projectId, o.hours])).toEqual([[P1, 2]]);

      m.db = { ...m.db, timesheets: [], overtime: [], events: [] };
      await submit([entry(P1, [6, 8, 8, 8, 8, 0, 0]), entry(P3, [4, 0, 0, 0, 0, 0, 0])], { overtimeProjectChoice: { 0: P3, 9: P1, x: P1, 1: P3, 2: 'nope' } });
      expect(otRows().map((o) => [o.projectId, o.hours])).toEqual([[P3, 2]]);
    });

    it('ignores an overtime choice that is not an object', async () => {
      expect((await submit([entry(P1, [9, 9, 9, 9, 9, 0, 0])], { overtimeProjectChoice: 'P3' })).status).toBe(200);
      expect(otRows()[0].projectId).toBe(P1);
    });

    it('keeps pending overtime in step through return and resubmission', async () => {
      await submit([entry(P1, [9, 9, 9, 9, 9, 0, 0])]);
      const id = mySheet()._id;
      as(M1);
      expect((await review('returned', [{ timesheetId: id, projectId: P1 }], 'Too much')).status).toBe(200);
      expect(otRows()[0].status).toBe('pending');

      as(E1);
      await submit([entry(P1, [10, 8, 8, 8, 8, 0, 0])]);
      expect(otRows().map((o) => [o.hours, o.status])).toEqual([[2, 'pending']]);

      as(M1);
      await review('returned', [{ timesheetId: id, projectId: P1 }], 'Still too much');
      as(E1);
      await submit([entry(P1)]);
      expect(otRows()).toHaveLength(0);
    });

    it('leaves reviewed overtime records alone on resubmission', async () => {
      await submit([entry(P1, [9, 9, 9, 9, 9, 0, 0])]);
      otRows()[0].status = 'approved';
      mySheet().entries[0].status = 'returned';
      await submit([entry(P1, [10, 8, 8, 8, 8, 0, 0])]);
      expect(otRows().map((o) => [o.hours, o.status])).toEqual([[5, 'approved']]);
    });

    it('does not flag overtime when auto-flagging or the policy is off', async () => {
      m.policy = { ...DEFAULT_POLICY, autoFlag: false };
      await submit([entry(P1, [9, 9, 9, 9, 9, 0, 0])]);
      expect(otRows()).toHaveLength(0);

      m.db.timesheets = [];
      m.policy = { ...DEFAULT_POLICY, enabled: false };
      expect((await submit([entry(P1, [12, 12, 12, 12, 12, 0, 0])])).status).toBe(200);
      expect(otRows()).toHaveLength(0);
    });
  });
});

// ============================================================ reading

describe('GET /api/timesheets', () => {
  beforeEach(() => {
    seedSheet({ entries: [stored(P1, 'pending')] });
    seedSheet({ _id: uid(502), employeeId: E2, entries: [stored(P2, 'pending')] });
    seedSheet({ _id: uid(503), weekStart: LAST_WEEK, entries: [stored(P1, 'approved')] });
  });

  it('shows associates only their own timesheets', async () => {
    const res = await call('GET', '/timesheets');
    expect(res.status).toBe(200);
    expect(res.body.map((t: any) => [t.employeeId, t.weekStart])).toEqual([[E1, WEEK], [E1, LAST_WEEK]]);
    expect((await call('GET', `/timesheets?employeeId=${E2}`)).status).toBe(403);
  });

  it('filters by week and validates it', async () => {
    expect((await call('GET', `/timesheets?weekStart=${LAST_WEEK}`)).body.map((t: any) => t._id ?? t.id)).toEqual([uid(503)]);
    expect((await call('GET', '/timesheets?weekStart=2026-12-99')).status).toBe(400);
  });

  it("scopes managers to their team and lets admins read anyone's", async () => {
    as(M2);
    // M2 manages Borealis, which both associates are allocated to → both are on the team.
    expect((await call('GET', '/timesheets')).body.map((t: any) => t.id).sort()).toEqual([TS, uid(502), uid(503)].sort());
    expect((await call('GET', `/timesheets?employeeId=${E2}`)).body.map((t: any) => t.id)).toEqual([uid(502)]);
    as(M1);
    expect((await call('GET', `/timesheets?employeeId=${E2}`)).status).toBe(403);
    as(A1);
    expect((await call('GET', '/timesheets')).body).toHaveLength(3);
    expect((await call('GET', `/timesheets?employeeId=${E2}`)).body).toHaveLength(1);
  });

  it('reads one timesheet with the same scope rules', async () => {
    expect((await call('GET', `/timesheets/${TS}`)).body).toMatchObject({ id: TS, employeeId: E1 });
    expect((await call('GET', `/timesheets/${uid(502)}`)).status).toBe(403);
    expect((await call('GET', `/timesheets/${MISSING}`)).status).toBe(404);
    expect((await call('GET', '/timesheets/not-an-id')).status).toBe(404);
    as(M1);
    expect((await call('GET', `/timesheets/${TS}`)).status).toBe(200);
  });

  it('serves the activity view only to associates while activities are enabled', async () => {
    expect((await call('GET', `/timesheets?activities=1&weekStart=${WEEK}`)).status).toBe(403);
    m.activities = true;
    const res = await call('GET', `/timesheets?activities=1&weekStart=${WEEK}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([expect.objectContaining({ id: TS, entries: [expect.objectContaining({ activityKind: 'project', entryId: P1 })] })]);
    expect((await call('GET', '/timesheets?activities=1&weekStart=bad')).status).toBe(400);
    as(M1);
    expect((await call('GET', `/timesheets?activities=1&weekStart=${WEEK}`)).status).toBe(403);
  });

  it("includes Training/Events for managers only for their direct reports when enabled", async () => {
    m.activities = true;
    sheet(uid(502)).entries.push({ entryId: uid(701), activityKind: 'event', name: 'Offsite', description: 'x', hours: W40, status: 'pending', entryTypes: REG });
    sheet().entries.push({ entryId: uid(702), activityKind: 'event', name: 'Summit', description: 'x', hours: W40, status: 'pending', entryTypes: REG });
    as(M2);
    const list = (await call('GET', '/timesheets')).body;
    expect(list.find((t: any) => t.id === uid(502)).activities).toHaveLength(1);
    expect(list.find((t: any) => t.id === TS).activities).toBeUndefined();
    as(E1);
    expect((await call('GET', `/timesheets/${TS}`)).body.activities).toHaveLength(1);
  });
});

// ============================================================ reminders

describe('reminders', () => {
  describe('POST /api/timesheets/remind', () => {
    const remind = (body: unknown) => call('POST', '/timesheets/remind', body);
    beforeEach(() => as(M1));

    it('records a reminder and returns it', async () => {
      const res = await remind({ employeeId: E1, weekStart: '2026-12-10' });
      expect(res.status).toBe(201);
      expect(res.body).toEqual({ employeeId: E1, weekStart: WEEK, sentAt: new Date(2026, 11, 9, 10).toISOString(), sentBy: M1 });
      expect(m.db.reminders).toHaveLength(1);
    });

    it.each([
      [{ weekStart: WEEK }, 400, 'Select an employee.'],
      [{ employeeId: E1, weekStart: 'nope' }, 400, 'Provide a valid week.'],
      [{ employeeId: E2, weekStart: WEEK }, 403, 'You do not have permission to remind this employee.'],
    ])('rejects %j', async (body, status, message) => {
      const res = await remind(body);
      expect(res.status).toBe(status);
      expect(res.body.message).toBe(message);
    });

    it('checks the employee', async () => {
      as(A1);
      expect((await remind({ employeeId: MISSING, weekStart: WEEK })).status).toBe(404);
      expect((await remind({ employeeId: M1, weekStart: WEEK })).body.message).toBe('Only associates submit personal timesheets.');
      m.db.employees[0].status = 'inactive';
      expect((await remind({ employeeId: E1, weekStart: WEEK })).body.message).toBe('This employee is inactive.');
    });

    it('refuses once the week is submitted, but not for a draft week', async () => {
      seedSheet({ entries: [stored(P1, 'draft')] });
      expect((await remind({ employeeId: E1, weekStart: WEEK })).status).toBe(201);
      m.db.reminders = [];
      sheet().entries[0].status = 'pending';
      const res = await remind({ employeeId: E1, weekStart: WEEK });
      expect(res.status).toBe(409);
      expect(res.body.message).toBe('This employee has already submitted this week’s timesheet.');
    });

    it('sends at most one reminder per 24 hours', async () => {
      m.db.reminders.push({ _id: uid(900), organisationId: ORG, employeeId: E1, weekStart: WEEK, sentBy: M1, sentAt: new Date(Date.now() - 23 * 3600_000) });
      expect((await remind({ employeeId: E1, weekStart: WEEK })).body.message).toBe('A reminder was already sent to this employee today.');
      m.db.reminders[0].sentAt = new Date(Date.now() - 25 * 3600_000);
      expect((await remind({ employeeId: E1, weekStart: WEEK })).status).toBe(201);
    });

    it('is for admins and managers only', async () => {
      as(E1);
      expect((await remind({ employeeId: E1, weekStart: WEEK })).status).toBe(403);
    });
  });

  describe('GET /api/timesheets/reminders', () => {
    beforeEach(() => {
      const r = (_id: number, employeeId: string, hoursAgo: number) => ({ _id: uid(_id), organisationId: ORG, employeeId, weekStart: WEEK, sentBy: M1, sentAt: new Date(Date.now() - hoursAgo * 3600_000) });
      m.db.reminders.push(r(901, E1, 50), r(902, E1, 2), r(903, E2, 30), { ...r(904, E1, 1), weekStart: LAST_WEEK });
    });

    it('returns the latest reminder per visible employee for the week', async () => {
      as(A1);
      const res = await call('GET', '/timesheets/reminders?weekStart=2026-12-09');
      expect(res.body).toEqual([
        { employeeId: E1, weekStart: WEEK, sentAt: new Date(Date.now() - 2 * 3600_000).toISOString(), sentBy: M1 },
        { employeeId: E2, weekStart: WEEK, sentAt: new Date(Date.now() - 30 * 3600_000).toISOString(), sentBy: M1 },
      ]);
      as(E1);
      expect((await call('GET', `/timesheets/reminders?weekStart=${WEEK}`)).body.map((r: any) => r.employeeId)).toEqual([E1]);
    });

    it('validates the week', async () => {
      expect((await call('GET', '/timesheets/reminders')).status).toBe(400);
    });
  });
});

// ============================================================ reopen

describe('POST /api/timesheets/:id/reopen', () => {
  const reopen = (id: string, body: unknown = { reason: 'Wrong week' }) => call('POST', `/timesheets/${id}/reopen`, body);
  beforeEach(() => as(A1));

  it('returns every entry with the reason and logs the event', async () => {
    seedSheet({ entries: [stored(P1, 'approved'), stored(P3, 'pending', [0, 0, 0, 0, 0, 0, 0])] });
    const res = await reopen(TS);
    expect(res.status).toBe(200);
    expect(res.body.entries.map((e: any) => [e.status, e.managerComment])).toEqual([['returned', 'Wrong week'], ['returned', 'Wrong week']]);
    expect(res.body.history.at(-1)).toMatchObject({ action: 'reopened', comment: 'Wrong week', actorId: A1 });
  });

  it('validates and authorises', async () => {
    seedSheet({ entries: [stored(P1, 'draft')] });
    expect((await reopen(TS, {})).body).toEqual({ message: 'Reason is required.', fieldErrors: { reason: 'Reason is required.' } });
    expect((await reopen(TS)).status).toBe(409);
    expect((await reopen(MISSING)).status).toBe(404);
    expect((await reopen('bad')).status).toBe(404);
    as(M1);
    expect((await reopen(TS)).status).toBe(403);
  });

  it('caps the reason at 2000 characters, like review comments', async () => {
    seedSheet({ entries: [stored(P1, 'approved')] });
    const res = await reopen(TS, { reason: 'x'.repeat(2001) });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'The reason is too long.', fieldErrors: { reason: 'Use at most 2000 characters.' } });
    expect(sheet().entries[0].status).toBe('approved');
    expect((await reopen(TS, { reason: 'x'.repeat(2000) })).status).toBe(200);
  });

  it('refuses sheets with activities while activities are off, and keeps their drafts as drafts when on', async () => {
    seedSheet({ entries: [stored(P1, 'approved'), { entryId: uid(703), activityKind: 'event', name: 'E', description: 'd', hours: W40, status: 'draft', entryTypes: REG }] });
    expect((await reopen(TS)).status).toBe(403);
    m.activities = true;
    const res = await reopen(TS);
    expect(res.status).toBe(200);
    expect(sheet().entries.map((e: any) => e.status)).toEqual(['returned', 'draft']);
  });
});

// ============================================================ approvals list

describe('GET /api/approvals', () => {
  beforeEach(() => {
    seedSheet({ entries: [stored(P1, 'pending'), stored(P2, 'approved'), stored(P3, 'draft', [1, 0, 0, 0, 0, 0, 0])] });
    m.db.events.push({ _id: uid(601), timesheetId: TS, at: new Date(), actorId: E1, action: 'submitted', projectId: null, comment: 'Weekly timesheet submitted.' });
    m.db.events.push({ _id: uid(602), timesheetId: TS, at: new Date(), actorId: M2, action: 'approved', projectId: P2, comment: null });
    as(M1);
  });

  it('lists pending entries on projects the manager approves', async () => {
    const res = await call('GET', '/approvals');
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({
      id: `${TS}|${P1}`, timesheetId: TS, weekStart: WEEK,
      employee: { id: E1, name: 'Asha', designation: 'Engineer', weeklyCapacity: 40, calendarId: '' },
      project: { id: P1, name: 'Apollo', color: '#111' },
      entry: { projectId: P1, status: 'pending' },
      total: 40, weekStatus: 'partially_approved', timesheetTotal: 81, expectedHours: 40,
      categoryHours: { project: 80, training: 0, event: 0 },
      weekAllocatedHours: 45, weekAllocationCount: 3,
      allocation: expect.objectContaining({ projectId: P1, weeklyHours: 30 }),
    });
    expect(res.body[0].history.map((h: any) => h.action)).toEqual(['submitted']);
  });

  it('filters by status, project and week', async () => {
    as(A1);
    expect((await call('GET', '/approvals?status=all')).body.map((i: any) => i.project.id)).toEqual([P1, P2]);
    expect((await call('GET', '/approvals?status=approved')).body.map((i: any) => i.project.id)).toEqual([P2]);
    expect((await call('GET', `/approvals?status=all&projectId=${P2}`)).body.map((i: any) => i.project.id)).toEqual([P2]);
    expect((await call('GET', `/approvals?weekStart=${LAST_WEEK}`)).body).toEqual([]);
    expect((await call('GET', '/approvals?projectId=nope')).body).toEqual([]);
    expect((await call('GET', '/approvals?status=draft')).status).toBe(400);
    expect((await call('GET', '/approvals?weekStart=2026-1-1')).status).toBe(400);
  });

  it("never shows a manager other projects' entries", async () => {
    expect((await call('GET', `/approvals?status=all&projectId=${P2}`)).body).toEqual([]);
    as(M2);
    expect((await call('GET', '/approvals?status=approved')).body.map((i: any) => i.project.id)).toEqual([P2]);
  });

  it('works out the week status', async () => {
    as(A1);
    const statusOf = async () => (await call('GET', '/approvals?status=all')).body[0].weekStatus;
    sheet().entries[1].status = 'pending';
    expect(await statusOf()).toBe('submitted');
    sheet().entries[0].status = 'approved';
    sheet().entries[1].status = 'approved';
    expect(await statusOf()).toBe('approved');
    sheet().entries[1].status = 'rejected';
    expect(await statusOf()).toBe('rejected');
    sheet().entries[0].status = 'returned';
    expect(await statusOf()).toBe('returned');
  });

  it('skips entries of deleted projects or employees and sorts newest week first', async () => {
    as(A1);
    m.db.projects = m.db.projects.filter((p: any) => p._id !== P2);
    expect((await call('GET', '/approvals?status=all')).body.map((i: any) => i.project.id)).toEqual([P1]);
    seedSheet({ _id: uid(504), employeeId: E2, weekStart: LAST_WEEK, entries: [stored(P1, 'pending')] });
    seedSheet({ _id: uid(505), employeeId: MISSING, entries: [stored(P1, 'pending')] });
    expect((await call('GET', '/approvals')).body.map((i: any) => [i.weekStart, i.employee.id])).toEqual([[WEEK, E1], [LAST_WEEK, E2]]);
  });

  it('is for admins and managers only', async () => {
    as(E1);
    expect((await call('GET', '/approvals')).status).toBe(403);
  });

  it('lists Training/Events for the reporting manager when activities are enabled', async () => {
    m.activities = true;
    sheet().entries.push({ entryId: uid(704), activityKind: 'training', trainingSource: 'other_required', name: 'Security', description: 'd', hours: [1, 0, 0, 0, 0, 0, 0], status: 'pending', entryTypes: REG });
    const items = (await call('GET', '/approvals')).body;
    expect(items.map((i: any) => i.id)).toEqual([`${TS}|${P1}`, `${TS}|${uid(704)}`]);
    expect(items[1]).toMatchObject({ activity: { name: 'Security', activityKind: 'training' }, total: 1, categoryHours: { project: 80, training: 1, event: 0 }, timesheetTotal: 81 });
    as(M2);
    expect((await call('GET', '/approvals?status=all')).body.map((i: any) => i.id)).toEqual([`${TS}|${P2}`]);
  });
});

// ============================================================ review

describe('POST /api/approvals/review', () => {
  beforeEach(() => {
    seedSheet({ entries: [stored(P1, 'pending'), stored(P3, 'pending', [0, 0, 0, 0, 0, 0, 0]), stored(P2, 'pending', [0, 0, 0, 0, 0, 0, 0])] });
    as(M1);
  });
  const item = (projectId: string, timesheetId = TS) => ({ timesheetId, projectId });

  it('approves entries in one batch and logs an event per entry', async () => {
    const res = await review('approved', [item(P1), item(P3)]);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ updated: 2 });
    expect(sheet().entries.slice(0, 2).map((e: any) => [e.status, e.reviewedBy, e.managerComment])).toEqual([['approved', M1, null], ['approved', M1, null]]);
    expect(sheet().entries[0].reviewedAt).toEqual(new Date());
    expect(m.db.events.map((e: any) => [e.action, e.projectId])).toEqual([['approved', P1], ['approved', P3]]);
  });

  it('stores the comment on return / reject and rejects the pending overtime of rejected entries', async () => {
    m.db.overtime.push(
      { _id: uid(801), organisationId: ORG, employeeId: E1, projectId: P1, weekStart: WEEK, hours: 3, source: 'timesheet', timesheetId: TS, status: 'pending' },
      { _id: uid(802), organisationId: ORG, employeeId: E1, projectId: P3, weekStart: WEEK, hours: 1, source: 'timesheet', timesheetId: TS, status: 'pending' },
    );
    await review('returned', [item(P3)], 'Fix Friday');
    expect(sheet().entries[1]).toMatchObject({ status: 'returned', managerComment: 'Fix Friday' });
    expect(otRows()[1].status).toBe('pending');
    await review('rejected', [item(P1)], 'Not ours');
    expect(sheet().entries[0]).toMatchObject({ status: 'rejected', managerComment: 'Not ours' });
    expect(otRows()[0]).toMatchObject({ status: 'rejected', reviewerId: M1, reviewerComment: 'Underlying timesheet hours were rejected.' });
    expect(otRows()[1].status).toBe('pending');
  });

  it.each([
    [{ action: 'maybe', items: [{}] }, 400, 'Unknown review action.'],
    [{ action: 'approved', items: [] }, 400, 'Select at least one entry.'],
    [{ action: 'approved', items: 'x' }, 400, 'Select at least one entry.'],
    [{ action: 'approved', items: Array(501).fill({}) }, 400, 'Review at most 500 entries at a time.'],
    [{ action: 'rejected', items: [{}] }, 400, 'A comment is required.'],
    [{ action: 'returned', items: [{}], comment: '  ' }, 400, 'A comment is required.'],
    [{ action: 'approved', items: [{}], comment: 'x'.repeat(2001) }, 400, 'The comment is too long.'],
  ])('validates %#', async (body, status, message) => {
    const res = await call('POST', '/approvals/review', body);
    expect(res.status).toBe(status);
    expect(res.body.message).toBe(message);
  });

  it.each([
    [[null]],
    [[{ timesheetId: 'x', projectId: P1 }]],
    [[{ timesheetId: TS, projectId: 'x' }]],
    [[{ timesheetId: TS, projectId: P1, entryId: uid(1) }]],
    [[{ timesheetId: TS }]],
    [[{ timesheetId: MISSING, projectId: P1 }]],
    [[{ timesheetId: TS, projectId: MISSING }]],
  ])('returns 404 for unknown or malformed items %#', async (items) => {
    const res = await review('approved', items);
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Timesheet entry not found.');
  });

  it('refuses the same entry twice', async () => {
    expect((await review('approved', [item(P1), item(P1)])).body.message).toBe('Select each entry only once.');
  });

  it("refuses entries on another manager's project, all-or-nothing", async () => {
    const res = await review('approved', [item(P1), item(P2)]);
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('Only the assigned reviewer can review these hours.');
    expect(sheet().entries.map((e: any) => e.status)).toEqual(['pending', 'pending', 'pending']);
    expect(m.db.events).toHaveLength(0);
    as(A1);
    expect((await review('approved', [item(P1), item(P2)])).status).toBe(200);
  });

  it('refuses entries of a deleted project', async () => {
    as(A1);
    m.db.projects = m.db.projects.filter((p: any) => p._id !== P2);
    expect((await review('approved', [item(P2)])).status).toBe(404);
  });

  it('never lets anyone review their own entries', async () => {
    as(A1);
    seedSheet({ _id: uid(510), employeeId: A1, entries: [stored(P1, 'pending')] });
    const res = await review('approved', [item(P1, uid(510))]);
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('You cannot review your own timesheet entries.');
  });

  it('refuses entries that are no longer pending (no double approval), all-or-nothing', async () => {
    await review('approved', [item(P1)]);
    const res = await review('approved', [item(P3), item(P1)]);
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('One or more entries are no longer pending. Refresh and try again.');
    expect(sheet().entries[1].status).toBe('pending');
  });

  it('is unavailable to associates', async () => {
    as(E1);
    expect((await review('approved', [item(P1)])).status).toBe(403);
  });

  describe('Training / Events', () => {
    const ACT = uid(705);
    beforeEach(() => {
      sheet().entries.push({ entryId: ACT, activityKind: 'event', name: 'Offsite', description: 'd', hours: [2, 0, 0, 0, 0, 0, 0], status: 'pending', entryTypes: REG });
    });

    it('are reviewable only while activities are enabled, by the reporting manager or an admin', async () => {
      expect((await review('approved', [{ timesheetId: TS, entryId: ACT }])).body.message).toBe('Activity review is unavailable.');
      m.activities = true;
      as(M2);
      expect((await review('approved', [{ timesheetId: TS, entryId: ACT }])).status).toBe(403);
      as(M1);
      expect((await review('returned', [{ timesheetId: TS, entryId: ACT }], 'Which offsite?')).status).toBe(200);
      expect(sheet().entries[3]).toMatchObject({ status: 'returned', managerComment: 'Which offsite?' });
      expect(m.db.events[0]).toMatchObject({ action: 'returned', projectId: null, entryId: ACT, activityKind: 'event', activityName: 'Offsite' });
    });

    it('rejecting an activity touches no overtime', async () => {
      m.activities = true;
      m.db.overtime.push({ _id: uid(803), organisationId: ORG, employeeId: E1, projectId: P1, weekStart: WEEK, hours: 3, source: 'timesheet', timesheetId: TS, status: 'pending' });
      await review('rejected', [{ timesheetId: TS, entryId: ACT }], 'No');
      expect(otRows()[0].status).toBe('pending');
      expect(m.Overtime.updateMany).not.toHaveBeenCalled();
    });
  });
});

// ============================================================ modify

describe('POST /api/approvals/modify', () => {
  const modify = (over: Record<string, unknown> = {}) => call('POST', '/approvals/modify', { timesheetId: TS, projectId: P1, hours: [8, 8, 8, 8, 6, 0, 0], reason: 'Friday was a half day', ...over });
  beforeEach(() => {
    seedSheet({ entries: [stored(P1, 'pending', [9, 9, 9, 9, 9, 0, 0]), stored(P3, 'draft', [0, 0, 0, 0, 0, 0, 0])] });
    m.db.overtime.push({ _id: uid(804), organisationId: ORG, employeeId: E1, projectId: P1, weekStart: WEEK, hours: 5, source: 'timesheet', timesheetId: TS, status: 'pending' });
    as(M1);
  });

  it("corrects the hours, keeps the employee's originals and re-syncs overtime", async () => {
    const res = await modify({ hours: [9, 8, 8, 8, 8, 0, 0] });
    expect(res.status).toBe(200);
    expect(res.body.entries[0]).toMatchObject({ hours: [9, 8, 8, 8, 8, 0, 0], originalHours: [9, 9, 9, 9, 9, 0, 0], managerComment: 'Friday was a half day', status: 'pending' });
    expect(res.body.history.at(-1)).toMatchObject({ action: 'modified', projectId: P1, actorId: M1 });
    expect(otRows().map((o) => [o.hours, o.status])).toEqual([[1, 'pending']]);
    await modify({ hours: [8, 8, 8, 8, 8, 0, 0] });
    expect(sheet().entries[0].originalHours).toEqual([9, 9, 9, 9, 9, 0, 0]);
    expect(otRows()).toHaveLength(0);
  });

  it('may lower the week below the expected hours', async () => {
    expect((await modify({ hours: [4, 4, 4, 4, 4, 0, 0] })).status).toBe(200);
  });

  it('validates the reason and hours', async () => {
    expect((await modify({ reason: ' ' })).body).toEqual({ message: 'A reason is required to modify hours.', fieldErrors: { reason: 'A reason is required to modify hours.' } });
    expect((await modify({ hours: [8, 8] })).body.message).toBe('Each entry needs 7 daily values (Monday–Sunday).');
    expect((await modify({ hours: [8.3, 8, 8, 8, 8, 0, 0] })).body.message).toBe('Hours must be in 0.5-hour increments.');
  });

  it('caps the reason at 2000 characters, like review comments', async () => {
    const res = await modify({ reason: 'x'.repeat(2001) });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'The reason is too long.', fieldErrors: { reason: 'Use at most 2000 characters.' } });
    expect(sheet().entries[0].hours).toEqual([9, 9, 9, 9, 9, 0, 0]);
    expect((await modify({ reason: 'x'.repeat(2000) })).status).toBe(200);
  });

  it('only the project manager or an admin may modify, never their own, and only pending entries', async () => {
    as(M2);
    expect((await modify()).status).toBe(403);
    as(A1);
    expect((await modify()).status).toBe(200);
    expect((await modify({ projectId: P3 })).status).toBe(409);
    expect((await modify({ projectId: P3 })).body.message).toBe('Only pending entries can be modified.');
    expect((await modify({ projectId: undefined })).status).toBe(404);
    seedSheet({ _id: uid(511), employeeId: A1, entries: [stored(P1, 'pending')] });
    expect((await modify({ timesheetId: uid(511) })).status).toBe(403);
  });

  it("keeps the employee's day types fixed", async () => {
    sheet().entries[0].entryTypes = ['half_day', 'leave', 'holiday', 'regular', 'regular', 'regular', 'regular'];
    sheet().entries[0].hours = [4, 0, 0, 8, 8, 0, 0];
    expect((await modify({ hours: [4, 1, 0, 8, 8, 0, 0] })).body.message).toBe('2026-12-08 is marked as leave by the employee, so its hours cannot be changed. Return the entry if the day type is wrong.');
    expect((await modify({ hours: [4, 0, 2, 8, 8, 0, 0] })).body.message).toContain('2026-12-09 is marked as holiday');
    expect((await modify({ hours: [5, 0, 0, 8, 8, 0, 0] })).body.message).toContain('2026-12-07 is marked as half day');
    expect((await modify({ hours: [4, 0, 0, 7, 8, 0, 0] })).status).toBe(200);
  });

  it('applies the same entry, daily and overtime rules as the employee', async () => {
    m.allocations = [{ id: 'x', employeeId: E1, projectId: P1, weeklyHours: 40, startDate: '2026-12-08', endDate: '2027-01-31' }];
    expect((await modify()).body.message).toBe('Apollo: you are not allocated to it on 2026-12-07.');
    m.allocations = [{ id: 'x', employeeId: E1, projectId: P1, weeklyHours: 40, startDate: '2026-11-01', endDate: '2027-01-31' }];
    m.leaves = [{ employeeId: E1, date: '2026-12-07', duration: 'full', hours: 8, status: 'approved' }];
    expect((await modify()).body.message).toBe('You are on approved full-day leave on 2026-12-07, so no hours can be recorded that day.');
    m.leaves = [];
    expect((await modify({ hours: [12, 12, 12, 12, 12, 0, 0] })).body.message).toBe("This week has 20 h of overtime, above your organisation's weekly maximum of 12 h.");
    sheet().entries[1] = stored(P3, 'approved', [13, 0, 0, 0, 0, 0, 0]);
    expect((await modify({ hours: [12, 8, 8, 8, 8, 0, 0] })).body.message).toBe('A day cannot exceed 24 hours in total.');
  });

  it("counts the week's other submitted entries (including legacy rows without day types) toward overtime", async () => {
    sheet().entries[1] = stored(P3, 'pending', [4, 0, 0, 0, 0, 0, 0], { entryTypes: null });
    const res = await modify({ hours: [8, 8, 8, 8, 8, 0, 0] });
    expect(res.status).toBe(200);
    // Monday: 8 (Apollo) + 4 (Cygnus) = 12 → 4 h overtime, attributed to the project with most hours that day.
    expect(otRows().map((o) => [o.projectId, o.hours])).toEqual([[P1, 4]]);
    expect((await modify({ hours: [12, 12, 12, 8, 8, 0, 0] })).body.message).toBe("This week has 16 h of overtime, above your organisation's weekly maximum of 12 h.");
  });

  it('returns 404 when the employee record is gone', async () => {
    m.db.employees = m.db.employees.filter((e: any) => e._id !== E1);
    expect((await modify()).status).toBe(404);
  });

  it('refuses sheets holding activities while activities are off', async () => {
    sheet().entries.push({ entryId: uid(706), activityKind: 'event', name: 'E', description: 'd', hours: [0, 0, 0, 0, 0, 0, 0], status: 'draft', entryTypes: REG });
    expect((await modify()).body.message).toBe('Activity review is unavailable.');
    m.activities = true;
    expect((await modify()).status).toBe(200);
  });
});

// ============================================================ Training / Events (activities enabled)

describe('mixed saves with Training and Events', () => {
  const T1 = uid(710);
  const T2 = uid(711);
  const training = (over: Record<string, unknown> = {}) => ({
    entryId: T1, activityKind: 'training', trainingSource: 'other_required', name: 'Security', description: 'Annual course', hours: [0, 0, 0, 0, 0, 0, 0], ...over,
  });
  const event = (over: Record<string, unknown> = {}) => ({ entryId: T2, activityKind: 'event', name: 'Town hall', description: 'Quarterly', hours: [0, 0, 0, 0, 0, 0, 0], ...over });
  const mixed = (entries: unknown[], extra: Record<string, unknown> = {}) => draft(entries, { activities: true, ...extra });
  const mixedSubmit = (entries: unknown[], extra: Record<string, unknown> = {}) => submit(entries, { activities: true, ...extra });

  beforeEach(() => { m.activities = true; });

  it('saves project, training and event rows together', async () => {
    const res = await mixed([entry(P1, [6, 6, 6, 6, 6, 0, 0]), training({ hours: [2, 2, 0, 0, 0, 0, 0] }), event({ hours: [0, 0, 2, 0, 0, 0, 0] })]);
    expect(res.status).toBe(200);
    expect(res.body.entries.map((e: any) => [e.activityKind, e.status])).toEqual([['project', 'draft'], ['training', 'draft'], ['event', 'draft']]);
  });

  it('submits all categories against the weekly target', async () => {
    const res = await mixedSubmit([entry(P1, [6, 6, 6, 6, 6, 0, 0]), training({ hours: [2, 2, 2, 2, 0, 0, 0] }), event({ hours: [0, 0, 0, 0, 2, 0, 0] })]);
    expect(res.status).toBe(200);
    expect(res.body.entries.map((e: any) => e.status)).toEqual(['pending', 'pending', 'pending']);
  });

  it('asks for working hours (not just project hours) on an empty mixed submit', async () => {
    expect((await mixedSubmit([entry(P1, [0, 0, 0, 0, 0, 0, 0]), training()])).body.message).toBe('Enter your working hours before submitting.');
    // A zero-hour activity on its own is not submittable at all.
    expect((await mixedSubmit([training()])).body.message).toBe('All entries for this week are already submitted.');
  });

  it('removes draft activities and refuses to remove submitted or unknown ones', async () => {
    await mixed([entry(P1), training({ hours: [1, 0, 0, 0, 0, 0, 0] })]);
    expect((await mixed([entry(P1)], { removedEntryIds: 'x' })).body.message).toBe('Removed activity IDs must be a list of valid IDs.');
    expect((await mixed([entry(P1)], { removedEntryIds: [uid(799)] })).body.message).toBe('This activity no longer exists. Reload the timesheet.');
    const res = await mixed([entry(P1)], { removedEntryIds: [T1] });
    expect(res.body.entries.map((e: any) => e.activityKind)).toEqual(['project']);
    mySheet().entries.push({ entryId: T2, activityKind: 'event', name: 'E', description: 'd', hours: W40, status: 'pending', entryTypes: REG });
    expect((await mixed([entry(P1)], { removedEntryIds: [T2] })).body.message).toBe('Only draft activities can be removed.');
  });

  it.each([
    [{ entryId: 'nope' }, 'Each activity must have a unique, stable ID.'],
    [{ entryId: 'ABCDEF00-AAAA-4BBB-8CCC-DDDDDDDDDDDD' }, 'Each activity must have a unique, stable ID.'],
    [{ projectId: P1 }, 'Manual activities cannot specify a project or LMS course ID.'],
    [{ lmsCourseId: 'c1' }, 'Manual activities cannot specify a project or LMS course ID.'],
    [{ name: '' }, 'Enter an activity name (up to 200 characters) and description (up to 2000 characters).'],
    [{ description: 'x'.repeat(2001) }, 'Enter an activity name (up to 200 characters) and description (up to 2000 characters).'],
    [{ entryTypes: ['overtime', ...REG.slice(1)] }, 'Overtime cannot be assigned to Training or Events.'],
    [{ trainingSource: 'youtube' }, 'Choose a valid activity category and training source where applicable.'],
  ])('validates a training row %#', async (over, message) => {
    const res = await mixed([training(over)]);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
  });

  it('refuses events with a training source, duplicate ids and ids that clash with projects', async () => {
    expect((await mixed([event({ trainingSource: 'other_required' })])).body.message).toBe('Choose a valid activity category and training source where applicable.');
    expect((await mixed([training(), training()])).body.message).toBe('Each activity must have a unique, stable ID.');
    expect((await mixed([training()], { removedEntryIds: [T1] })).status).toBe(409);
    expect((await mixed([entry(P1), training({ entryId: P1 })])).body.message).toBe('Activity IDs cannot match project entry IDs.');
  });

  it('applies half-day / leave hours and the weekend rule to activities', async () => {
    const res = await mixed([training({ hours: [1, 8, 3, 0, 0, 0, 0], entryTypes: ['half_day', 'leave', 'regular', 'regular', 'regular', 'regular', 'regular'] })]);
    expect(res.body.entries[0].hours).toEqual([4, 0, 3, 0, 0, 0, 0]);
    m.settings = { ...DEFAULT_SETTINGS, allowWeekendEntry: false };
    expect((await mixed([training({ hours: [0, 0, 0, 0, 0, 1, 0] })])).body.message).toBe('Weekend entries are not allowed by your organisation.');
  });

  it('keeps a submitted activity unchanged and refuses to change its category', async () => {
    await mixedSubmit([entry(P1, [6, 6, 6, 6, 6, 0, 0]), training({ hours: [2, 2, 2, 2, 2, 0, 0] })]);
    mySheet().entries[1].status = 'returned';
    mySheet().entries[0].status = 'returned';
    expect((await mixed([entry(P1), { ...event(), entryId: T1 }])).body.message).toBe('An activity cannot change category.');
    mySheet().entries[1].status = 'pending';
    const res = await mixed([entry(P1), training({ name: 'Changed', hours: W40 })]);
    expect(res.body.entries[1]).toMatchObject({ name: 'Security', status: 'pending', hours: [2, 2, 2, 2, 2, 0, 0] });
  });

  it('keeps the LMS course link of a company LMS training', async () => {
    seedSheet({ entries: [{ entryId: T1, activityKind: 'training', trainingSource: 'company_lms', lmsCourseId: 'course-9', name: 'LMS', description: 'd', hours: [0, 0, 0, 0, 0, 0, 0], status: 'draft', entryTypes: REG, managerComment: 'Prior note' }] });
    const res = await mixed([training({ trainingSource: 'company_lms', hours: [1, 0, 0, 0, 0, 0, 0] })]);
    expect(res.body.entries[0]).toMatchObject({ trainingSource: 'company_lms', lmsCourseId: 'course-9', managerComment: 'Prior note' });
  });

  it('locks Training and Events once the whole week is approved', async () => {
    seedSheet({ entries: [stored(P1, 'approved')] });
    const res = await mixed([training({ hours: [1, 0, 0, 0, 0, 0, 0] })]);
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('This timesheet is fully approved. Training and Events are locked until an administrator reopens the week.');
    expect((await mixed([entry(P1)], { removedEntryIds: [] })).status).toBe(200);
  });

  it('refuses a submit that changes nothing', async () => {
    seedSheet({ entries: [stored(P1, 'pending'), { entryId: T1, activityKind: 'event', name: 'E', description: 'd', hours: W40, status: 'pending', entryTypes: REG }] });
    expect((await mixedSubmit([entry(P1), event({ entryId: T1, hours: W40 })])).body.message).toBe('All entries for this week are already submitted.');
  });
});
