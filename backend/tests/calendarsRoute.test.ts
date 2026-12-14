/**
 * Route tests for src/routes/calendars.ts. The real router runs on an in-memory Express app; the
 * database models, transactions, document locks and authentication are mocked, so no MongoDB
 * connection is needed.
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express, { type NextFunction, type Request, type Response } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ------------------------------------------------------------------ fixtures

const ORG = 'org-1';
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const MANAGER_ID = '00000000-0000-4000-8000-000000000002';
const ASSOC_ID = '00000000-0000-4000-8000-000000000003';
const CAL_US = '00000000-0000-4000-8000-0000000000c1';
const CAL_IN = '00000000-0000-4000-8000-0000000000c2';
const CAL_OTHER_ORG = '00000000-0000-4000-8000-0000000000c3';
const NEW_CAL = '00000000-0000-4000-8000-0000000000c9';
const HOL_1 = '00000000-0000-4000-8000-0000000000d1';
const HOL_2 = '00000000-0000-4000-8000-0000000000d2';
const HOL_IN = '00000000-0000-4000-8000-0000000000d3';
const MISSING = '00000000-0000-4000-8000-0000000000ff';

const user = (id: string, systemRole: 'admin' | 'manager' | 'associate') => ({ id, systemRole, organisationId: ORG, name: id, status: 'active' });
const ADMIN = user(ADMIN_ID, 'admin');
const MANAGER = user(MANAGER_ID, 'manager');
const ASSOCIATE = user(ASSOC_ID, 'associate');

type Row = Record<string, unknown>;

// ------------------------------------------------------------------ mocks

const m = vi.hoisted(() => ({
  user: null as null | Record<string, unknown>,
  session: { id: 'fake-session' },
  calendars: [] as Array<Record<string, unknown>>,
  holidays: [] as Array<Record<string, unknown>>,
  lockDoc: vi.fn(),
  Calendar: { find: vi.fn(), findOne: vi.fn(), create: vi.fn(), updateOne: vi.fn(), deleteOne: vi.fn() },
  Holiday: { find: vi.fn(), create: vi.fn(), updateOne: vi.fn(), deleteOne: vi.fn(), deleteMany: vi.fn() },
  EmployeeModel: { exists: vi.fn() },
  WorkLocation: { exists: vi.fn() },
}));

vi.mock('../src/config.js', () => ({ config: {} }));

vi.mock('../src/mongo.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/mongo.js')>()),
  withTransaction: (fn: (s: unknown) => Promise<unknown>) => fn(m.session),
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
vi.mock('../src/models/calendar.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/calendar.js')>()),
  Calendar: m.Calendar,
  Holiday: m.Holiday,
}));
vi.mock('../src/models/employee.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/employee.js')>()),
  EmployeeModel: m.EmployeeModel,
}));
vi.mock('../src/models/organisation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/organisation.js')>()),
  WorkLocation: m.WorkLocation,
}));

const { HttpError } = await import('../src/http.js');
const { calendarsRouter } = await import('../src/routes/calendars.js');

/** A chainable, awaitable stand-in for a Mongoose query that resolves to `value`. */
function query<T>(value: T) {
  const chain = {
    collation: vi.fn(() => chain),
    sort: vi.fn(() => chain),
    session: vi.fn(() => chain),
    lean: () => chain,
    exec: () => Promise.resolve(value),
    then: (resolve: (v: T) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(value).then(resolve, reject),
  };
  return chain;
}

const dup = (index: string) => Object.assign(new Error(`E11000 duplicate key error collection: x index: ${index} dup key`), { code: 11000 });

// ------------------------------------------------------------------ server

let server: Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/calendars', calendarsRouter);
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
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/calendars`;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T09:00:00Z'));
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

const calendarRow = (over: Row = {}): Row => ({
  _id: CAL_US, organisationId: ORG, name: 'US Calendar', country: 'US', timezone: 'America/New_York',
  workingDays: [1, 2, 3, 4, 5], hoursPerDay: 8, ...over,
});
const holidayRow = (over: Row = {}): Row => ({
  _id: HOL_1, calendarId: CAL_US, date: '2026-12-25', name: 'Christmas', type: 'public', isOptional: false,
  isActive: true, description: '', createdBy: ADMIN_ID, updatedBy: ADMIN_ID, ...over,
});
/** The API shape of a holiday row. */
const apiHoliday = (h: Row) => ({
  id: h._id, date: h.date, name: h.name, type: h.type, isOptional: h.isOptional, isActive: h.isActive,
  description: h.description, createdBy: h.createdBy, updatedBy: h.updatedBy,
});

const calendarBody = (over: Row = {}) => ({
  name: 'UK Calendar', country: 'US', timezone: 'Europe/London', workingDays: [1, 2, 3, 4, 5], hoursPerDay: 8, ...over,
});
const holidayBody = (over: Row = {}) => ({ date: '2026-12-31', name: "New Year's Eve", type: 'company', ...over });

beforeEach(() => {
  vi.clearAllMocks();
  m.user = ADMIN;
  m.calendars = [
    calendarRow(),
    calendarRow({ _id: CAL_IN, name: 'India Calendar', country: 'IN', timezone: 'Asia/Kolkata', workingDays: [1, 2, 3, 4, 5, 6], hoursPerDay: 9 }),
    calendarRow({ _id: CAL_OTHER_ORG, organisationId: 'org-2', name: 'Other org' }),
  ];
  m.holidays = [
    holidayRow({ _id: HOL_2, date: '2026-11-26', name: 'Thanksgiving' }),
    holidayRow(),
    holidayRow({ _id: HOL_IN, calendarId: CAL_IN, date: '2026-10-02', name: 'Gandhi Jayanti' }),
  ];

  m.Calendar.find.mockImplementation((f: { organisationId: string }) =>
    query(m.calendars.filter((c) => c.organisationId === f.organisationId).filter((c) => c._id !== CAL_OTHER_ORG)
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))));
  m.Calendar.findOne.mockImplementation((f: { organisationId: string; _id: string }) =>
    query(m.calendars.find((c) => c.organisationId === f.organisationId && c._id === f._id) ?? null));
  m.Calendar.create.mockImplementation(async (doc: Row) => {
    const row = { _id: NEW_CAL, ...doc };
    m.calendars.push(row);
    return row;
  });
  m.Calendar.updateOne.mockImplementation(async (f: { organisationId: string; _id: string }, u: { $set: Row }) => {
    const row = m.calendars.find((c) => c.organisationId === f.organisationId && c._id === f._id);
    if (row) Object.assign(row, u.$set);
    return { matchedCount: row ? 1 : 0 };
  });
  m.Calendar.deleteOne.mockImplementation(() => query({ deletedCount: 1 }));

  m.Holiday.find.mockImplementation((f: { calendarId: string | { $in: string[] } }) => {
    const ids = typeof f.calendarId === 'string' ? [f.calendarId] : f.calendarId.$in;
    return query(m.holidays.filter((h) => ids.includes(h.calendarId as string)).sort((a, b) => String(a.date).localeCompare(String(b.date))));
  });
  m.Holiday.create.mockImplementation(async ([doc]: Row[]) => {
    const row = { _id: 'new-holiday', ...doc };
    m.holidays.push(row);
    return [row];
  });
  m.Holiday.updateOne.mockImplementation(async (f: { calendarId: string; _id: string }, u: { $set: Row }) => {
    const row = m.holidays.find((h) => h.calendarId === f.calendarId && h._id === f._id);
    if (row) Object.assign(row, u.$set);
    return { matchedCount: row ? 1 : 0 };
  });
  m.Holiday.deleteOne.mockImplementation(async (f: { calendarId: string; _id: string }) => {
    const before = m.holidays.length;
    m.holidays = m.holidays.filter((h) => !(h.calendarId === f.calendarId && h._id === f._id));
    return { deletedCount: before - m.holidays.length };
  });
  m.Holiday.deleteMany.mockImplementation(() => query({ deletedCount: 2 }));

  m.EmployeeModel.exists.mockImplementation(() => query(null));
  m.WorkLocation.exists.mockImplementation(() => query(null));
  m.lockDoc.mockImplementation(async (model: unknown, f: { organisationId: string; _id: string }) =>
    model === m.Calendar ? (m.calendars.find((c) => c.organisationId === f.organisationId && c._id === f._id) ?? null) : null);
});

// ======================================================================= GET

describe('GET /api/calendars', () => {
  it('requires authentication', async () => {
    m.user = null;
    const res = await call('GET');
    expect(res.status).toBe(401);
  });

  it.each([['admin', ADMIN], ['manager', MANAGER], ['associate', ASSOCIATE]])('is readable by a(n) %s', async (_role, u) => {
    m.user = u;
    expect((await call('GET')).status).toBe(200);
  });

  it("lists the organisation's calendars, each with only its own holidays sorted by date", async () => {
    const res = await call('GET');
    expect(res.body).toEqual([
      {
        id: CAL_IN, name: 'India Calendar', country: 'IN', timezone: 'Asia/Kolkata', workingDays: [1, 2, 3, 4, 5, 6], hoursPerDay: 9,
        holidays: [apiHoliday(m.holidays.find((h) => h._id === HOL_IN)!)],
      },
      {
        id: CAL_US, name: 'US Calendar', country: 'US', timezone: 'America/New_York', workingDays: [1, 2, 3, 4, 5], hoursPerDay: 8,
        holidays: [apiHoliday(holidayRow({ _id: HOL_2, date: '2026-11-26', name: 'Thanksgiving' })), apiHoliday(holidayRow())],
      },
    ]);
    expect(m.Calendar.find).toHaveBeenCalledWith({ organisationId: ORG });
    const chain = m.Calendar.find.mock.results[0]!.value;
    expect(chain.collation).toHaveBeenCalledWith({ locale: 'en', strength: 2 });
    expect(chain.sort).toHaveBeenCalledWith({ name: 1 });
    expect(m.Holiday.find).toHaveBeenCalledWith({ calendarId: { $in: [CAL_IN, CAL_US] } });
  });

  it('returns an empty list when the organisation has no calendars', async () => {
    m.calendars = [];
    expect((await call('GET')).body).toEqual([]);
  });
});

// ===================================================================== POST /

describe('POST /api/calendars', () => {
  it.each([['manager', MANAGER], ['associate', ASSOCIATE]])('is forbidden for a %s', async (_role, u) => {
    m.user = u;
    const res = await call('POST', '', calendarBody());
    expect(res.status).toBe(403);
    expect(m.Calendar.create).not.toHaveBeenCalled();
  });

  it('creates a calendar and returns it with an empty holiday list', async () => {
    const res = await call('POST', '', calendarBody({ name: '  UK Calendar ', timezone: ' Europe/London ', workingDays: [5, 1, 3, 3 - 1, 4] }));
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: NEW_CAL, name: 'UK Calendar', country: 'US', timezone: 'Europe/London', workingDays: [1, 2, 3, 4, 5], hoursPerDay: 8, holidays: [],
    });
    expect(m.Calendar.create).toHaveBeenCalledWith({
      organisationId: ORG, name: 'UK Calendar', country: 'US', timezone: 'Europe/London', workingDays: [1, 2, 3, 4, 5], hoursPerDay: 8,
    });
  });

  it('accepts numeric strings for hours and the 1 / 12 bounds', async () => {
    expect((await call('POST', '', calendarBody({ hoursPerDay: '7.5' }))).body.hoursPerDay).toBe(7.5);
    expect((await call('POST', '', calendarBody({ hoursPerDay: 1 }))).status).toBe(201);
    expect((await call('POST', '', calendarBody({ hoursPerDay: 12 }))).status).toBe(201);
  });

  it('accepts a 7-day week including Sunday (0)', async () => {
    expect((await call('POST', '', calendarBody({ workingDays: [0, 1, 2, 3, 4, 5, 6] }))).body.workingDays).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it('reports every missing field (no body)', async () => {
    const res = await call('POST');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      message: 'Please correct the highlighted fields.',
      fieldErrors: {
        name: 'Calendar name is required.',
        country: 'Country is required.',
        timezone: 'Time zone is required.',
        workingDays: 'Select at least one working day.',
        hoursPerDay: 'Enter between 1 and 12 hours.',
      },
    });
    expect(m.Calendar.create).not.toHaveBeenCalled();
  });

  it.each([
    ['name', '   ', 'Calendar name is required.'],
    ['name', 'x'.repeat(101), 'Use at most 100 characters.'],
    ['country', 'GB', 'Country is required.'],
    ['country', 'us', 'Country is required.'],
    ['timezone', 'x'.repeat(65), 'Use at most 64 characters.'],
    ['workingDays', [], 'Select at least one working day.'],
    ['workingDays', 'mon-fri', 'Select at least one working day.'],
    ['workingDays', [1, 7], 'Select at least one working day.'],
    ['workingDays', [-1, 2], 'Select at least one working day.'],
    ['workingDays', [1.5, 2], 'Select at least one working day.'],
    ['workingDays', ['1', 2], 'Select at least one working day.'],
    ['workingDays', [1, 1, 2], 'Select at least one working day.'],
    ['hoursPerDay', 0, 'Enter between 1 and 12 hours.'],
    // Used to be accepted: anything above 0 passed, although the message and the UI say 1–12.
    ['hoursPerDay', 0.5, 'Enter between 1 and 12 hours.'],
    ['hoursPerDay', 12.5, 'Enter between 1 and 12 hours.'],
    ['hoursPerDay', 'eight', 'Enter between 1 and 12 hours.'],
    ['hoursPerDay', null, 'Enter between 1 and 12 hours.'],
  ])('rejects %s = %j', async (field, value, message) => {
    const res = await call('POST', '', calendarBody({ [field]: value }));
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({ [field]: message });
  });

  it('accepts the boundary lengths for name (100) and time zone (64)', async () => {
    expect((await call('POST', '', calendarBody({ name: 'x'.repeat(100), timezone: 'y'.repeat(64) }))).status).toBe(201);
  });

  it('maps a duplicate name to a 409 field error', async () => {
    m.Calendar.create.mockRejectedValue(dup('calendars_name_key'));
    const res = await call('POST', '', calendarBody({ name: 'us calendar' }));
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ message: 'Duplicate calendar.', fieldErrors: { name: 'A calendar with this name already exists.' } });
  });

  it('passes other database errors through as a server error', async () => {
    m.Calendar.create.mockRejectedValue(new Error('boom'));
    expect((await call('POST', '', calendarBody())).status).toBe(500);
  });
});

// ================================================================== PUT /:id

describe('PUT /api/calendars/:id', () => {
  it('is forbidden for non-admins', async () => {
    m.user = MANAGER;
    expect((await call('PUT', `/${CAL_US}`, calendarBody())).status).toBe(403);
    expect(m.Calendar.updateOne).not.toHaveBeenCalled();
  });

  it('updates the schedule and returns the calendar with its holidays', async () => {
    const res = await call('PUT', `/${CAL_US}`, calendarBody({ name: 'US East', workingDays: [1, 2, 3, 4], hoursPerDay: 10 }));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: CAL_US, name: 'US East', workingDays: [1, 2, 3, 4], hoursPerDay: 10 });
    expect(res.body.holidays.map((h: { id: string }) => h.id)).toEqual([HOL_2, HOL_1]);
    expect(m.Calendar.updateOne).toHaveBeenCalledWith(
      { organisationId: ORG, _id: CAL_US },
      { $set: { name: 'US East', country: 'US', timezone: 'Europe/London', workingDays: [1, 2, 3, 4], hoursPerDay: 10 } },
      { runValidators: true },
    );
  });

  it('returns 404 for a malformed id without validating or writing', async () => {
    const res = await call('PUT', '/not-a-uuid', {});
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Calendar not found.');
    expect(m.Calendar.updateOne).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown calendar', async () => {
    const res = await call('PUT', `/${MISSING}`, calendarBody());
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Calendar not found.');
  });

  it("cannot update another organisation's calendar", async () => {
    expect((await call('PUT', `/${CAL_OTHER_ORG}`, calendarBody())).status).toBe(404);
  });

  it('validates the body', async () => {
    const res = await call('PUT', `/${CAL_US}`, calendarBody({ hoursPerDay: 13 }));
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({ hoursPerDay: 'Enter between 1 and 12 hours.' });
    expect(m.Calendar.updateOne).not.toHaveBeenCalled();
  });

  it('maps a duplicate name to a 409 field error', async () => {
    m.Calendar.updateOne.mockRejectedValue(dup('calendars_name_key'));
    const res = await call('PUT', `/${CAL_US}`, calendarBody({ name: 'India Calendar' }));
    expect(res.status).toBe(409);
    expect(res.body.fieldErrors).toEqual({ name: 'A calendar with this name already exists.' });
  });

  it('passes other database errors through as a server error', async () => {
    m.Calendar.updateOne.mockRejectedValue(new Error('boom'));
    expect((await call('PUT', `/${CAL_US}`, calendarBody())).status).toBe(500);
  });
});

// =============================================================== DELETE /:id

describe('DELETE /api/calendars/:id', () => {
  it('is forbidden for non-admins', async () => {
    m.user = ASSOCIATE;
    expect((await call('DELETE', `/${CAL_US}`)).status).toBe(403);
    expect(m.lockDoc).not.toHaveBeenCalled();
  });

  it('deletes an unused calendar and its holidays in one transaction', async () => {
    const res = await call('DELETE', `/${CAL_US}`);
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
    expect(m.lockDoc).toHaveBeenCalledWith(m.Calendar, { organisationId: ORG, _id: CAL_US }, m.session);
    expect(m.EmployeeModel.exists).toHaveBeenCalledWith({ organisationId: ORG, calendarId: CAL_US });
    expect(m.WorkLocation.exists).toHaveBeenCalledWith({ organisationId: ORG, defaultCalendarId: CAL_US });
    expect(m.Holiday.deleteMany).toHaveBeenCalledWith({ calendarId: CAL_US });
    expect(m.Holiday.deleteMany.mock.results[0]!.value.session).toHaveBeenCalledWith(m.session);
    expect(m.Calendar.deleteOne).toHaveBeenCalledWith({ _id: CAL_US });
    expect(m.Calendar.deleteOne.mock.results[0]!.value.session).toHaveBeenCalledWith(m.session);
  });

  it('returns 404 for a malformed id', async () => {
    expect((await call('DELETE', '/xyz')).status).toBe(404);
    expect(m.lockDoc).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown calendar or one in another organisation', async () => {
    for (const id of [MISSING, CAL_OTHER_ORG]) {
      const res = await call('DELETE', `/${id}`);
      expect(res.status).toBe(404);
      expect(res.body.message).toBe('Calendar not found.');
    }
    expect(m.Holiday.deleteMany).not.toHaveBeenCalled();
  });

  it('refuses while employees use the calendar', async () => {
    m.EmployeeModel.exists.mockImplementation(() => query({ _id: ASSOC_ID }));
    const res = await call('DELETE', `/${CAL_US}`);
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('This calendar is assigned to employees or a work location and cannot be deleted. Reassign them first.');
    expect(m.WorkLocation.exists).not.toHaveBeenCalled();
    expect(m.Holiday.deleteMany).not.toHaveBeenCalled();
    expect(m.Calendar.deleteOne).not.toHaveBeenCalled();
  });

  it('refuses while a work location defaults to the calendar', async () => {
    m.WorkLocation.exists.mockImplementation(() => query({ _id: 'loc-1' }));
    expect((await call('DELETE', `/${CAL_US}`)).status).toBe(409);
    expect(m.Calendar.deleteOne).not.toHaveBeenCalled();
  });
});

// ====================================================== POST /:id/holidays

describe('POST /api/calendars/:id/holidays', () => {
  it('is forbidden for non-admins', async () => {
    m.user = MANAGER;
    expect((await call('POST', `/${CAL_US}/holidays`, holidayBody())).status).toBe(403);
    expect(m.Holiday.create).not.toHaveBeenCalled();
  });

  it('adds a holiday and returns the updated calendar', async () => {
    const res = await call('POST', `/${CAL_US}/holidays`, holidayBody({ name: "  New Year's Eve ", description: '  Office closed  ' }));
    expect(res.status).toBe(201);
    expect(res.body.id).toBe(CAL_US);
    expect(res.body.holidays.map((h: { date: string }) => h.date)).toEqual(['2026-11-26', '2026-12-25', '2026-12-31']);
    expect(res.body.holidays[2]).toEqual({
      id: 'new-holiday', date: '2026-12-31', name: "New Year's Eve", type: 'company', isOptional: false, isActive: true,
      description: 'Office closed', createdBy: ADMIN_ID, updatedBy: ADMIN_ID,
    });
  });

  it('creates the holiday inside a transaction that locks the calendar', async () => {
    await call('POST', `/${CAL_US}/holidays`, holidayBody());
    expect(m.lockDoc).toHaveBeenCalledWith(m.Calendar, { organisationId: ORG, _id: CAL_US }, m.session);
    expect(m.Holiday.create).toHaveBeenCalledWith(
      [{ calendarId: CAL_US, date: '2026-12-31', name: "New Year's Eve", type: 'company', description: '', isOptional: false, isActive: true, createdBy: ADMIN_ID, updatedBy: ADMIN_ID }],
      { session: m.session },
    );
  });

  it('does not create a holiday when the calendar is deleted concurrently (lock finds nothing)', async () => {
    // The calendar is visible to the read but gone by the time the lock is taken — previously the
    // holiday was still created, leaving it orphaned with no calendar.
    m.lockDoc.mockResolvedValue(null);
    const res = await call('POST', `/${CAL_US}/holidays`, holidayBody());
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Calendar not found.');
    expect(m.Holiday.create).not.toHaveBeenCalled();
  });

  it('only treats exactly true / false as the optional and active flags', async () => {
    await call('POST', `/${CAL_US}/holidays`, holidayBody({ isOptional: 'yes', isActive: 0 }));
    expect(m.Holiday.create.mock.calls[0]![0][0]).toMatchObject({ isOptional: false, isActive: true });
    await call('POST', `/${CAL_US}/holidays`, holidayBody({ date: '2026-12-30', isOptional: true, isActive: false }));
    expect(m.Holiday.create.mock.calls[1]![0][0]).toMatchObject({ isOptional: true, isActive: false });
  });

  it('returns 404 for a malformed or unknown calendar id', async () => {
    expect((await call('POST', '/bad/holidays', holidayBody())).status).toBe(404);
    const res = await call('POST', `/${MISSING}/holidays`, holidayBody());
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Calendar not found.');
    expect((await call('POST', `/${CAL_OTHER_ORG}/holidays`, holidayBody())).status).toBe(404);
    expect(m.Holiday.create).not.toHaveBeenCalled();
  });

  it('reports every missing field (no body)', async () => {
    const res = await call('POST', `/${CAL_US}/holidays`);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      message: 'Please correct the highlighted fields.',
      fieldErrors: { date: 'Date is required.', name: 'Holiday name is required.', type: 'Type is required.' },
    });
    expect(m.Holiday.create).not.toHaveBeenCalled();
  });

  it.each([
    ['date', '2026-02-30', 'Date is required.'],
    ['date', '25/12/2026', 'Date is required.'],
    ['name', 'x'.repeat(101), 'Use at most 100 characters.'],
    ['type', 'national', 'Type is required.'],
    ['description', 'x'.repeat(501), 'Use at most 500 characters.'],
  ])('rejects %s = %j', async (field, value, message) => {
    const res = await call('POST', `/${CAL_US}/holidays`, holidayBody({ [field]: value }));
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({ [field]: message });
  });

  it.each(['public', 'state', 'company'])('accepts type %s', async (type) => {
    expect((await call('POST', `/${CAL_US}/holidays`, holidayBody({ type }))).status).toBe(201);
  });

  it('accepts the boundary lengths for name (100) and description (500)', async () => {
    expect((await call('POST', `/${CAL_US}/holidays`, holidayBody({ name: 'x'.repeat(100), description: 'y'.repeat(500) }))).status).toBe(201);
  });

  it('maps a second holiday on the same date to a 409 field error', async () => {
    m.Holiday.create.mockRejectedValue(dup('holidays_calendar_id_date_key'));
    const res = await call('POST', `/${CAL_US}/holidays`, holidayBody({ date: '2026-12-25' }));
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ message: 'Duplicate holiday.', fieldErrors: { date: 'A holiday already exists on this date.' } });
  });

  it('passes other database errors through as a server error', async () => {
    m.Holiday.create.mockRejectedValue(new Error('boom'));
    expect((await call('POST', `/${CAL_US}/holidays`, holidayBody())).status).toBe(500);
  });
});

// =========================================== PUT /:id/holidays/:holidayId

describe('PUT /api/calendars/:id/holidays/:holidayId', () => {
  it('is forbidden for non-admins', async () => {
    m.user = ASSOCIATE;
    expect((await call('PUT', `/${CAL_US}/holidays/${HOL_1}`, holidayBody())).status).toBe(403);
  });

  it('updates the holiday, records who changed it, and returns the calendar', async () => {
    const res = await call('PUT', `/${CAL_US}/holidays/${HOL_1}`, holidayBody({ date: '2026-12-24', name: 'Christmas Eve', isActive: false }));
    expect(res.status).toBe(200);
    expect(m.Holiday.updateOne).toHaveBeenCalledWith(
      { calendarId: CAL_US, _id: HOL_1 },
      { $set: { date: '2026-12-24', name: 'Christmas Eve', type: 'company', description: '', isOptional: false, isActive: false, updatedBy: ADMIN_ID } },
      { runValidators: true },
    );
    expect(res.body.holidays.find((h: { id: string }) => h.id === HOL_1)).toMatchObject({ date: '2026-12-24', name: 'Christmas Eve', isActive: false });
  });

  it('returns 404 for malformed ids', async () => {
    expect((await call('PUT', `/bad/holidays/${HOL_1}`, holidayBody())).body.message).toBe('Calendar not found.');
    expect((await call('PUT', `/${CAL_US}/holidays/bad`, holidayBody())).body.message).toBe('Holiday not found.');
    expect(m.Holiday.updateOne).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown calendar', async () => {
    const res = await call('PUT', `/${MISSING}/holidays/${HOL_1}`, holidayBody());
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Calendar not found.');
  });

  it('returns 404 for an unknown holiday, or one that belongs to another calendar', async () => {
    for (const path of [`/${CAL_US}/holidays/${MISSING}`, `/${CAL_US}/holidays/${HOL_IN}`]) {
      const res = await call('PUT', path, holidayBody());
      expect(res.status).toBe(404);
      expect(res.body.message).toBe('Holiday not found.');
    }
  });

  it('validates the body', async () => {
    const res = await call('PUT', `/${CAL_US}/holidays/${HOL_1}`, holidayBody({ type: '' }));
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({ type: 'Type is required.' });
    expect(m.Holiday.updateOne).not.toHaveBeenCalled();
  });

  it('maps moving onto a date that already has a holiday to a 409', async () => {
    m.Holiday.updateOne.mockRejectedValue(dup('holidays_calendar_id_date_key'));
    const res = await call('PUT', `/${CAL_US}/holidays/${HOL_1}`, holidayBody({ date: '2026-11-26' }));
    expect(res.status).toBe(409);
    expect(res.body.fieldErrors).toEqual({ date: 'A holiday already exists on this date.' });
  });

  it('passes other database errors through as a server error', async () => {
    m.Holiday.updateOne.mockRejectedValue(new Error('boom'));
    expect((await call('PUT', `/${CAL_US}/holidays/${HOL_1}`, holidayBody())).status).toBe(500);
  });
});

// ======================================== DELETE /:id/holidays/:holidayId

describe('DELETE /api/calendars/:id/holidays/:holidayId', () => {
  it('is forbidden for non-admins', async () => {
    m.user = MANAGER;
    expect((await call('DELETE', `/${CAL_US}/holidays/${HOL_1}`)).status).toBe(403);
    expect(m.Holiday.deleteOne).not.toHaveBeenCalled();
  });

  it('removes the holiday and returns the updated calendar', async () => {
    const res = await call('DELETE', `/${CAL_US}/holidays/${HOL_1}`);
    expect(res.status).toBe(200);
    expect(m.Holiday.deleteOne).toHaveBeenCalledWith({ calendarId: CAL_US, _id: HOL_1 });
    expect(res.body.holidays.map((h: { id: string }) => h.id)).toEqual([HOL_2]);
  });

  it('returns 404 for malformed ids or an unknown calendar', async () => {
    expect((await call('DELETE', `/bad/holidays/${HOL_1}`)).status).toBe(404);
    expect((await call('DELETE', `/${CAL_US}/holidays/bad`)).body.message).toBe('Holiday not found.');
    expect((await call('DELETE', `/${MISSING}/holidays/${HOL_1}`)).body.message).toBe('Calendar not found.');
    expect(m.Holiday.deleteOne).not.toHaveBeenCalled();
  });

  it("cannot delete another calendar's holiday through this calendar", async () => {
    const res = await call('DELETE', `/${CAL_US}/holidays/${HOL_IN}`);
    expect(res.status).toBe(200);
    expect(m.holidays.some((h) => h._id === HOL_IN)).toBe(true);
  });
});
