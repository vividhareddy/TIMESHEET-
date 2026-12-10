/**
 * Route tests for src/routes/notifications.ts. The real router runs on an in-memory Express app;
 * models, authentication and the activity-rollout flag are mocked, so no MongoDB connection is needed.
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express, { type NextFunction, type Request, type Response } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ------------------------------------------------------------------ fixtures

const ORG = 'org-1';
const EMP = '00000000-0000-4000-8000-000000000011';
const SHEET1 = '00000000-0000-4000-8000-0000000000b1';
const SHEET2 = '00000000-0000-4000-8000-0000000000b2';
const P1 = '00000000-0000-4000-8000-0000000000a1';
const P2 = '00000000-0000-4000-8000-0000000000a2';
const EV1 = '00000000-0000-4000-8000-0000000000e1';
const REM1 = '00000000-0000-4000-8000-0000000000c1';
const MISSING = '00000000-0000-4000-8000-0000000000ff';

const USER = { id: EMP, organisationId: ORG, systemRole: 'associate', status: 'active' };

type Ev = { _id: string; timesheetId: string; action: string; at: Date; projectId?: string | null; entryId?: string; activityName?: string; comment?: string | null };
let evSeq = 0;
const ev = (timesheetId: string, action: string, at: string, extra: Partial<Ev> = {}): Ev =>
  ({ _id: `ev-${++evSeq}`, timesheetId, action, at: new Date(at), projectId: P1, ...extra });

// ------------------------------------------------------------------ mocks

const m = vi.hoisted(() => ({
  user: null as null | Record<string, unknown>,
  activities: false,
  sheets: [] as Array<{ _id: string; weekStart: string; entries: Array<{ status: string }> }>,
  history: [] as Array<Record<string, unknown>>,
  reminders: [] as Array<Record<string, unknown>>,
  projects: [] as Array<{ _id: string; name: string }>,
  receipts: [] as Array<{ _id: string }>,
  TimesheetModel: { find: vi.fn(), exists: vi.fn() },
  TimesheetEvent: { find: vi.fn(), findOne: vi.fn() },
  TimesheetReminderModel: { find: vi.fn(), findOne: vi.fn() },
  TimesheetNotificationRead: { find: vi.fn(), updateOne: vi.fn() },
  Project: { find: vi.fn() },
}));

vi.mock('../src/config.js', () => ({ config: { mongo: { uri: 'mongodb+srv://example' } } }));
vi.mock('../src/lib/activityRollout.js', () => ({ activitiesEnabled: () => m.activities }));

vi.mock('../src/mongo.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/mongo.js')>()),
}));

vi.mock('../src/auth.js', async () => {
  const { HttpError } = await import('../src/http.js');
  return {
    requireAuth: (_req: Request, res: Response, next: NextFunction) => {
      if (!m.user) throw new HttpError(401, 'Please sign in to continue.');
      res.locals.user = m.user;
      next();
    },
    currentUser: (res: Response) => res.locals.user,
  };
});

vi.mock('../src/models/project.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/project.js')>()),
  Project: m.Project,
}));
vi.mock('../src/models/timesheet.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/timesheet.js')>()),
  TimesheetModel: m.TimesheetModel,
  TimesheetEvent: m.TimesheetEvent,
}));
vi.mock('../src/models/timesheetNotificationRead.js', () => ({ TimesheetNotificationRead: m.TimesheetNotificationRead }));
vi.mock('../src/models/timesheetReminder.js', () => ({ TimesheetReminderModel: m.TimesheetReminderModel }));

const { HttpError } = await import('../src/http.js');
const { notificationsRouter } = await import('../src/routes/notifications.js');

/** A chainable, awaitable stand-in for a Mongoose query that resolves to `value`. */
function query<T>(value: T) {
  const chain = {
    sort: () => chain,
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
  app.use('/api/notifications', notificationsRouter);
  // Same response shape as the error handler in src/server.ts.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ message: err.message, ...(err.fieldErrors ? { fieldErrors: err.fieldErrors } : {}) });
      return;
    }
    const status = (err as { status?: unknown })?.status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      res.status(status).json({ message: status === 400 ? 'The request body is not valid JSON.' : 'Bad request.' });
      return;
    }
    res.status(500).json({ message: 'Something went wrong on the server. Please try again.' });
  });
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/notifications`;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T09:00:00Z'));
});

afterAll(async () => {
  vi.useRealTimers();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function call(method: string, path = '', body?: unknown, raw?: string) {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined && raw === undefined ? {} : { 'content-type': 'application/json' },
    ...(raw !== undefined ? { body: raw } : body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (text ? JSON.parse(text) : null) as any, headers: res.headers };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.user = USER;
  m.activities = false;
  m.sheets = [
    { _id: SHEET1, weekStart: '2026-11-30', entries: [{ status: 'approved' }] },
    { _id: SHEET2, weekStart: '2026-12-07', entries: [{ status: 'pending' }] },
  ];
  m.history = [];
  m.reminders = [];
  m.projects = [{ _id: P1, name: 'Apollo' }, { _id: P2, name: 'Zephyr' }];
  m.receipts = [];

  m.TimesheetModel.find.mockImplementation(() => query(m.sheets));
  m.TimesheetModel.exists.mockImplementation(() => query({ _id: SHEET1 }));
  m.TimesheetEvent.find.mockImplementation(() => query(m.history));
  m.TimesheetEvent.findOne.mockImplementation(() => query(null));
  m.TimesheetReminderModel.find.mockImplementation(() => query(m.reminders));
  m.TimesheetReminderModel.findOne.mockImplementation(() => query(null));
  m.TimesheetNotificationRead.find.mockImplementation(() => query(m.receipts));
  m.TimesheetNotificationRead.updateOne.mockResolvedValue({ acknowledged: true });
  m.Project.find.mockImplementation(() => query(m.projects));
});

// ======================================================================= GET

describe('GET /api/notifications', () => {
  it('requires authentication', async () => {
    m.user = null;
    expect((await call('GET')).status).toBe(401);
  });

  it('returns an empty list when there is nothing to report', async () => {
    m.sheets = [];
    const res = await call('GET');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it("only reads the signed-in employee's own data", async () => {
    m.history = [ev(SHEET1, 'approved', '2026-12-01T10:00:00Z')];
    await call('GET');
    expect(m.TimesheetModel.find).toHaveBeenCalledWith({ organisationId: ORG, employeeId: EMP });
    expect(m.TimesheetEvent.find).toHaveBeenCalledWith({
      timesheetId: { $in: [SHEET1, SHEET2] },
      action: { $in: ['approved', 'rejected', 'submitted', 'resubmitted', 'reopened', 'returned'] },
    });
    expect(m.TimesheetReminderModel.find).toHaveBeenCalledWith({ organisationId: ORG, employeeId: EMP });
    expect(m.TimesheetNotificationRead.find).toHaveBeenCalledWith({ organisationId: ORG, employeeId: EMP, read: true });
    expect(m.Project.find).toHaveBeenCalledWith({ organisationId: ORG, _id: { $in: [P1] } });
  });

  it('lists approvals and rejections newest first, with project names, comments and read state', async () => {
    const a = ev(SHEET1, 'approved', '2026-12-01T10:00:00Z');
    const r = ev(SHEET2, 'rejected', '2026-12-08T10:00:00Z', { projectId: P2, comment: 'Fix Tuesday' });
    m.history = [a, r];
    m.receipts = [{ _id: a._id }];
    const res = await call('GET');
    expect(res.body).toEqual([
      { id: r._id, projectName: 'Zephyr', weekStart: '2026-12-07', status: 'rejected', at: '2026-12-08T10:00:00.000Z', comment: 'Fix Tuesday', read: false },
      { id: a._id, projectName: 'Apollo', weekStart: '2026-11-30', status: 'approved', at: '2026-12-01T10:00:00.000Z', comment: null, read: true },
    ]);
  });

  it('falls back when the project no longer exists, and prefers an activity name', async () => {
    m.projects = [];
    m.history = [
      ev(SHEET1, 'approved', '2026-12-01T10:00:00Z'),
      ev(SHEET2, 'approved', '2026-12-08T10:00:00Z', { projectId: P2, activityName: 'Kick-off workshop' }),
    ];
    const names = (await call('GET')).body.map((n: { projectName: string }) => n.projectName);
    expect(names).toEqual(['Kick-off workshop', 'Project no longer available']);
  });

  it('ignores whole-timesheet events without a project', async () => {
    m.history = [ev(SHEET1, 'approved', '2026-12-01T10:00:00Z', { projectId: null })];
    expect((await call('GET')).body).toEqual([]);
    expect(m.Project.find).toHaveBeenCalledWith({ organisationId: ORG, _id: { $in: [] } });
  });

  describe('de-duplicating review events', () => {
    const ids = async () => (await call('GET')).body.map((n: { id: string }) => n.id);

    it('keeps only the first decision per project within one review cycle', async () => {
      const first = ev(SHEET1, 'approved', '2026-12-01T10:00:00Z');
      const dup = ev(SHEET1, 'approved', '2026-12-01T10:00:01Z');
      const other = ev(SHEET1, 'approved', '2026-12-01T10:00:02Z', { projectId: P2 });
      m.history = [first, dup, other];
      expect(await ids()).toEqual([other._id, first._id]);
    });

    it('treats the same project on another timesheet separately', async () => {
      const a = ev(SHEET1, 'approved', '2026-12-01T10:00:00Z');
      const b = ev(SHEET2, 'approved', '2026-12-08T10:00:00Z');
      m.history = [a, b];
      expect(await ids()).toEqual([b._id, a._id]);
    });

    it.each(['submitted', 'resubmitted', 'reopened'])('starts a new review cycle after "%s"', async (action) => {
      const first = ev(SHEET1, 'rejected', '2026-12-01T10:00:00Z');
      const reset = ev(SHEET1, action, '2026-12-02T10:00:00Z', { projectId: null });
      const second = ev(SHEET1, 'approved', '2026-12-03T10:00:00Z');
      m.history = [first, reset, second];
      expect(await ids()).toEqual([second._id, first._id]);
    });

    it('allows a new decision on a project after it was returned', async () => {
      const first = ev(SHEET1, 'approved', '2026-12-01T10:00:00Z');
      const returned = ev(SHEET1, 'returned', '2026-12-02T10:00:00Z');
      const second = ev(SHEET1, 'rejected', '2026-12-03T10:00:00Z');
      m.history = [first, returned, second];
      expect(await ids()).toEqual([second._id, first._id]);
    });

    it('ignores a return that has no project, or one for a project never reviewed', async () => {
      const returnedAll = ev(SHEET1, 'returned', '2026-12-01T09:00:00Z', { projectId: null });
      const returnedP2 = ev(SHEET1, 'returned', '2026-12-01T09:30:00Z', { projectId: P2 });
      const a = ev(SHEET1, 'approved', '2026-12-01T10:00:00Z');
      m.history = [returnedAll, returnedP2, a];
      expect(await ids()).toEqual([a._id]);
    });
  });

  describe('training and event activities', () => {
    const activity = (at: string, extra: Partial<Ev> = {}) =>
      ev(SHEET1, 'approved', at, { projectId: null, entryId: 'entry-1', activityName: 'Security training', ...extra });

    it('are hidden while the activity rollout is off', async () => {
      m.history = [activity('2026-12-01T10:00:00Z')];
      expect((await call('GET')).body).toEqual([]);
    });

    it('are shown (and de-duplicated by entry) when the rollout is on', async () => {
      m.activities = true;
      const a = activity('2026-12-01T10:00:00Z');
      m.history = [a, activity('2026-12-01T10:00:01Z')];
      const res = await call('GET');
      expect(res.body).toEqual([
        { id: a._id, projectName: 'Security training', weekStart: '2026-11-30', status: 'approved', at: '2026-12-01T10:00:00.000Z', comment: null, read: false },
      ]);
    });

    it('fall back to the generic name when an activity has no name', async () => {
      m.activities = true;
      m.history = [activity('2026-12-01T10:00:00Z', { activityName: undefined })];
      expect((await call('GET')).body[0].projectName).toBe('Project no longer available');
    });
  });

  describe('reminders', () => {
    const rem = (id: string, weekStart: string, sentAt: string) => ({ _id: id, weekStart, sentAt: new Date(sentAt) });

    it('shows only the latest reminder per week (reminders arrive newest first)', async () => {
      m.sheets = [];
      m.reminders = [rem('r2', '2026-12-07', '2026-12-09T08:00:00Z'), rem('r1', '2026-12-07', '2026-12-08T08:00:00Z')];
      m.receipts = [{ _id: 'r2' }];
      expect((await call('GET')).body).toEqual([
        { id: 'r2', projectName: '', weekStart: '2026-12-07', status: 'reminder', at: '2026-12-09T08:00:00.000Z', comment: null, read: true },
      ]);
    });

    it('hides reminders for weeks that have since been submitted', async () => {
      m.reminders = [rem('r1', '2026-12-07', '2026-12-08T08:00:00Z'), rem('r0', '2026-11-30', '2026-12-01T08:00:00Z')];
      expect((await call('GET')).body).toEqual([]);
    });

    it('keeps reminders for weeks that are still only drafts', async () => {
      m.sheets = [{ _id: SHEET2, weekStart: '2026-12-07', entries: [{ status: 'draft' }] }];
      m.reminders = [rem('r1', '2026-12-07', '2026-12-08T08:00:00Z')];
      expect((await call('GET')).body.map((n: { id: string }) => n.id)).toEqual(['r1']);
    });

    it('mixes reminders and reviews in one newest-first list', async () => {
      m.sheets = [
        { _id: SHEET1, weekStart: '2026-11-30', entries: [{ status: 'approved' }] },
        { _id: SHEET2, weekStart: '2026-12-07', entries: [] },
      ];
      const a = ev(SHEET1, 'approved', '2026-12-01T10:00:00Z');
      m.history = [a];
      m.reminders = [rem('r1', '2026-12-07', '2026-12-08T08:00:00Z')];
      expect((await call('GET')).body.map((n: { id: string }) => n.id)).toEqual(['r1', a._id]);
    });
  });
});

// ===================================================================== PATCH

describe('PATCH /api/notifications/:id', () => {
  const OWNER = { organisationId: ORG, employeeId: EMP };

  it('requires authentication', async () => {
    m.user = null;
    expect((await call('PATCH', `/${EV1}`, { read: true })).status).toBe(401);
  });

  it('returns 404 for a malformed id', async () => {
    const res = await call('PATCH', '/not-a-uuid', { read: true });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Notification not found.' });
    expect(m.TimesheetEvent.findOne).not.toHaveBeenCalled();
  });

  it.each([
    ['no body', undefined],
    ['missing read', {}],
    ['read as a string', { read: 'true' }],
    ['read as a number', { read: 1 }],
    ['read as null', { read: null }],
    ['an array body', [true]],
  ])('rejects %s with 400', async (_why, body) => {
    const res = await call('PATCH', `/${EV1}`, body);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'Provide a read status.' });
    expect(m.TimesheetNotificationRead.updateOne).not.toHaveBeenCalled();
  });

  it('marks an own reminder as read', async () => {
    m.TimesheetReminderModel.findOne.mockImplementation(() => query({ _id: REM1 }));
    const res = await call('PATCH', `/${REM1}`, { read: true });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: REM1, read: true });
    expect(m.TimesheetReminderModel.findOne).toHaveBeenCalledWith({ _id: REM1, ...OWNER });
    expect(m.TimesheetModel.exists).not.toHaveBeenCalled();
    expect(m.TimesheetNotificationRead.updateOne).toHaveBeenCalledWith({ _id: REM1, ...OWNER }, { $set: { read: true } }, { upsert: true });
  });

  it('marks an own review event as unread', async () => {
    m.TimesheetEvent.findOne.mockImplementation(() => query({ timesheetId: SHEET1 }));
    const res = await call('PATCH', `/${EV1}`, { read: false });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: EV1, read: false });
    expect(m.TimesheetModel.exists).toHaveBeenCalledWith({ _id: SHEET1, ...OWNER });
    expect(m.TimesheetNotificationRead.updateOne).toHaveBeenCalledWith({ _id: EV1, ...OWNER }, { $set: { read: false } }, { upsert: true });
  });

  it('only matches approve/reject events for projects while the activity rollout is off', async () => {
    await call('PATCH', `/${EV1}`, { read: true });
    expect(m.TimesheetEvent.findOne).toHaveBeenCalledWith({
      _id: EV1,
      action: { $in: ['approved', 'rejected'] },
      $or: [{ projectId: { $type: 'string' } }],
    });
  });

  it('also matches training/event activity reviews when the rollout is on', async () => {
    m.activities = true;
    await call('PATCH', `/${EV1}`, { read: true });
    expect(m.TimesheetEvent.findOne).toHaveBeenCalledWith({
      _id: EV1,
      action: { $in: ['approved', 'rejected'] },
      $or: [{ projectId: { $type: 'string' } }, { entryId: { $type: 'string' }, activityKind: { $in: ['training', 'event'] } }],
    });
  });

  it("refuses another employee's review event", async () => {
    m.TimesheetEvent.findOne.mockImplementation(() => query({ timesheetId: SHEET1 }));
    m.TimesheetModel.exists.mockImplementation(() => query(null));
    const res = await call('PATCH', `/${EV1}`, { read: true });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Notification not found.' });
    expect(m.TimesheetNotificationRead.updateOne).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown id', async () => {
    const res = await call('PATCH', `/${MISSING}`, { read: true });
    expect(res.status).toBe(404);
    expect(m.TimesheetModel.exists).not.toHaveBeenCalled();
    expect(m.TimesheetNotificationRead.updateOne).not.toHaveBeenCalled();
  });

  describe('concurrent first marks (duplicate-key race on the upsert)', () => {
    beforeEach(() => {
      m.TimesheetReminderModel.findOne.mockImplementation(() => query({ _id: REM1 }));
    });

    it('retries as a plain update when the upsert hits a duplicate key', async () => {
      m.TimesheetNotificationRead.updateOne
        .mockRejectedValueOnce(Object.assign(new Error('E11000 duplicate key error collection: x index: _id_ dup key'), { code: 11000 }));
      const res = await call('PATCH', `/${REM1}`, { read: true });
      expect(res.status).toBe(200);
      expect(m.TimesheetNotificationRead.updateOne).toHaveBeenCalledTimes(2);
      expect(m.TimesheetNotificationRead.updateOne).toHaveBeenLastCalledWith({ _id: REM1, ...OWNER }, { $set: { read: true } });
    });

    it('also retries when the duplicate-key error names no index', async () => {
      // uniqueViolation() returns '' (not null) for an E11000 without index details; '' is still a duplicate.
      m.TimesheetNotificationRead.updateOne.mockRejectedValueOnce(Object.assign(new Error('E11000 duplicate key error'), { code: 11000 }));
      const res = await call('PATCH', `/${REM1}`, { read: true });
      expect(res.status).toBe(200);
      expect(m.TimesheetNotificationRead.updateOne).toHaveBeenCalledTimes(2);
    });

    it('does not retry other database errors', async () => {
      m.TimesheetNotificationRead.updateOne.mockRejectedValueOnce(new Error('connection reset'));
      const res = await call('PATCH', `/${REM1}`, { read: true });
      expect(res.status).toBe(500);
      expect(m.TimesheetNotificationRead.updateOne).toHaveBeenCalledTimes(1);
    });
  });
});
