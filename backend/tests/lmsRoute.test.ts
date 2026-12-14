/**
 * Route tests for src/routes/lms.ts. The real router runs on an in-memory Express app; config,
 * authentication, the Employee model and the raw MongoDB handle (mongoose.connection.db) are mocked,
 * so no database or LMS is needed. Tickets are signed with the real jsonwebtoken and verified here.
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express, { type NextFunction, type Request, type Response } from 'express';
import jwt from 'jsonwebtoken';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ------------------------------------------------------------------ fixtures

const SECRET = 'lms-sso-secret-at-least-32-characters-long';
const LMS_URL = 'https://lms.example.invalid/lms';
const USER_ID = '00000000-0000-4000-8000-000000000011';
const MANAGER_ID = '00000000-0000-4000-8000-000000000002';

const signedInUser = (over: Record<string, unknown> = {}) => ({
  id: USER_ID, organisationId: 'org-1', employeeCode: 'EMP0011', name: 'Asha Rao', email: 'asha@acme.test',
  phone: '', department: 'Engineering', designation: 'Developer', workLocation: '', country: 'IN', calendarId: '',
  managerId: MANAGER_ID, systemRole: 'associate', status: 'active', weeklyCapacity: 40, joinDate: '2026-01-05', ...over,
});

// ------------------------------------------------------------------ mocks

const m = vi.hoisted(() => ({
  config: { lms: { ssoSecret: '', url: '' } },
  user: null as null | Record<string, unknown>,
  connection: { db: undefined as unknown },
  EmployeeModel: { findById: vi.fn(), find: vi.fn() },
  manager: null as null | Record<string, unknown>,
  reports: [] as Array<Record<string, unknown>>,
  collections: {} as Record<string, { find: ReturnType<typeof vi.fn>; aggregate: ReturnType<typeof vi.fn> }>,
}));

vi.mock('mongoose', () => ({ default: { connection: m.connection } }));
vi.mock('../src/config.js', () => ({ config: m.config }));
vi.mock('../src/mongo.js', () => ({ isDbUnavailable: () => false, uniqueViolation: () => null }));
vi.mock('../src/models/employee.js', () => ({ EmployeeModel: m.EmployeeModel }));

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

const { HttpError } = await import('../src/http.js');
const { lmsRouter, LMS_TICKET_AUDIENCE, LMS_TICKET_ISSUER } = await import('../src/routes/lms.js');

/** A chainable, awaitable stand-in for a Mongoose query; records the select/limit calls. */
function query<T>(value: T) {
  const chain = {
    select: vi.fn(() => chain),
    limit: vi.fn(() => chain),
    lean: vi.fn(() => chain),
    then: (resolve: (v: T) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(value).then(resolve, reject),
  };
  return chain;
}

/** A fake native collection whose find/aggregate cursors resolve to the given rows. */
function collection(findRows: unknown[] = [], aggregateRows: unknown[] = []) {
  return {
    find: vi.fn(() => ({ toArray: () => Promise.resolve(findRows) })),
    aggregate: vi.fn(() => ({ toArray: () => Promise.resolve(aggregateRows) })),
  };
}

// ------------------------------------------------------------------ server

let server: Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/lms', lmsRouter);
  // Same response shape as the error handler in src/server.ts.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ message: err.message, ...(err.fieldErrors ? { fieldErrors: err.fieldErrors } : {}) });
      return;
    }
    res.status(500).json({ message: 'Something went wrong on the server. Please try again.' });
  });
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/lms`;
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterAll(async () => {
  vi.useRealTimers();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function call(method: string, path: string) {
  const res = await fetch(base + path, { method, redirect: 'error' });
  const text = await res.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (text ? JSON.parse(text) : null) as any, headers: res.headers };
}

const ORIGINAL_PREFIX = process.env.LMS_COLLECTION_PREFIX;

beforeEach(() => {
  vi.clearAllMocks();
  vi.setSystemTime(new Date('2026-12-10T09:00:00Z'));
  m.config.lms.ssoSecret = SECRET;
  m.config.lms.url = LMS_URL;
  m.user = signedInUser();
  m.manager = { name: 'Manager Mo', email: 'mo@acme.test', status: 'active' };
  m.reports = [];
  m.EmployeeModel.findById.mockImplementation(() => query(m.manager));
  m.EmployeeModel.find.mockImplementation(() => query(m.reports));
  m.collections = {};
  m.connection.db = { collection: vi.fn((name: string) => (m.collections[name] ??= collection())) };
  delete process.env.LMS_COLLECTION_PREFIX;
});

afterEach(() => {
  if (ORIGINAL_PREFIX === undefined) delete process.env.LMS_COLLECTION_PREFIX;
  else process.env.LMS_COLLECTION_PREFIX = ORIGINAL_PREFIX;
});

// =================================================================== launch

describe('POST /api/lms/launch', () => {
  /** Extracts and verifies the ticket from a launch URL exactly as the LMS would. */
  function ticketFrom(url: string) {
    const parsed = new URL(url);
    expect(`${parsed.origin}${parsed.pathname}`).toBe(`${LMS_URL}/api/auth/timesheet`);
    const ticket = parsed.searchParams.get('ticket')!;
    return jwt.verify(ticket, SECRET, { algorithms: ['HS256'], issuer: LMS_TICKET_ISSUER, audience: LMS_TICKET_AUDIENCE }) as jwt.JwtPayload;
  }

  it('requires authentication', async () => {
    m.user = null;
    const res = await call('POST', '/launch');
    expect(res.status).toBe(401);
    expect(m.EmployeeModel.find).not.toHaveBeenCalled();
  });

  it('returns 503 when the LMS SSO secret is not configured', async () => {
    m.config.lms.ssoSecret = '';
    const res = await call('POST', '/launch');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ message: 'The LMS is not connected yet. Ask your administrator to set LMS_SSO_SECRET.' });
    expect(m.EmployeeModel.findById).not.toHaveBeenCalled();
  });

  it('returns a signed, one-minute ticket with a unique ID and the person\'s details', async () => {
    m.reports = [{ email: 'r1@acme.test' }, { email: 'r2@acme.test' }];
    const res = await call('POST', '/launch');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(Object.keys(res.body)).toEqual(['url']);

    const claims = ticketFrom(res.body.url);
    expect(claims).toMatchObject({
      sub: USER_ID,
      iss: 'timesheet-api',
      aud: 'shimentox-lms',
      email: 'asha@acme.test',
      name: 'Asha Rao',
      role: 'associate',
      employeeCode: 'EMP0011',
      designation: 'Developer',
      department: 'Engineering',
      joinDate: '2026-01-05',
      managerEmail: 'mo@acme.test',
      reportEmails: ['r1@acme.test', 'r2@acme.test'],
    });
    const now = Math.floor(Date.now() / 1000);
    expect(claims.iat).toBe(now);
    expect(claims.exp).toBe(now + 60);
    expect(claims.jti).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('F02-T02 existing control: excludes password hash, organisation ID and phone', async () => {
    m.user = signedInUser({ passwordHash: 'dummy-hash', organisationId: 'org-1', phone: 'dummy-phone' });
    const claims = ticketFrom((await call('POST', '/launch')).body.url);
    expect(claims).not.toHaveProperty('passwordHash');
    expect(claims).not.toHaveProperty('organisationId');
    expect(claims).not.toHaveProperty('phone');
  });

  it('issues a fresh ticket id on every launch', async () => {
    const a = ticketFrom((await call('POST', '/launch')).body.url);
    const b = ticketFrom((await call('POST', '/launch')).body.url);
    expect(a.jti).not.toBe(b.jti);
  });

  it('the Node JWT verifier rejects expiry or a different signing key', async () => {
    const { url } = (await call('POST', '/launch')).body;
    const ticket = new URL(url).searchParams.get('ticket')!;
    vi.setSystemTime(new Date('2026-12-10T09:01:01Z'));
    expect(() => jwt.verify(ticket, SECRET, { audience: LMS_TICKET_AUDIENCE })).toThrow(jwt.TokenExpiredError);
    vi.setSystemTime(new Date('2026-12-10T09:00:00Z'));
    expect(() => jwt.verify(ticket, 'a-completely-different-secret-value-xx')).toThrow(jwt.JsonWebTokenError);
  });

  it('looks up the manager by id with only the fields it needs', async () => {
    await call('POST', '/launch');
    expect(m.EmployeeModel.findById).toHaveBeenCalledWith(MANAGER_ID);
    const chain = m.EmployeeModel.findById.mock.results[0]!.value;
    expect(chain.select).toHaveBeenCalledWith('name email status');
  });

  it('omits the manager email when the manager is inactive', async () => {
    m.manager = { ...m.manager, status: 'inactive' };
    expect(ticketFrom((await call('POST', '/launch')).body.url).managerEmail).toBeNull();
  });

  it('omits the manager email when the manager no longer exists', async () => {
    m.manager = null;
    expect(ticketFrom((await call('POST', '/launch')).body.url).managerEmail).toBeNull();
  });

  it('skips the manager lookup when the person has no manager', async () => {
    m.user = signedInUser({ managerId: null });
    const claims = ticketFrom((await call('POST', '/launch')).body.url);
    expect(claims.managerEmail).toBeNull();
    expect(m.EmployeeModel.findById).not.toHaveBeenCalled();
  });

  it('lists only active direct reports, capped at 500', async () => {
    m.user = signedInUser({ systemRole: 'manager' });
    const claims = ticketFrom((await call('POST', '/launch')).body.url);
    expect(claims.role).toBe('manager');
    expect(claims.reportEmails).toEqual([]);
    expect(m.EmployeeModel.find).toHaveBeenCalledWith({ managerId: USER_ID, status: 'active' });
    const chain = m.EmployeeModel.find.mock.results[0]!.value;
    expect(chain.select).toHaveBeenCalledWith('email');
    expect(chain.limit).toHaveBeenCalledWith(500);
  });

  it('F02-T01 current exposure: a signed credential is the sole launch query parameter', async () => {
    const { url } = (await call('POST', '/launch')).body;
    expect([...new URL(url).searchParams.keys()]).toEqual(['ticket']);
    expect(url).toMatch(new RegExp(`^${LMS_URL.replace(/[.]/g, '\\.')}/api/auth/timesheet\\?ticket=[A-Za-z0-9_.-]+$`));
  });

  it('F02-T02 current exposure: workforce claims can be read without the signing key', async () => {
    m.reports = [{ email: 'synthetic-report@example.invalid' }];
    const { url } = (await call('POST', '/launch')).body;
    const claims = jwt.decode(new URL(url).searchParams.get('ticket')!) as jwt.JwtPayload;
    expect(claims?.email === m.user?.email).toBe(true);
    expect(claims?.employeeCode === m.user?.employeeCode).toBe(true);
    expect(claims?.managerEmail === m.manager?.email).toBe(true);
    expect(claims?.reportEmails?.[0] === m.reports[0]?.email).toBe(true);
  });

  it.todo('F02-T01 pending: launch URLs carry no bearer authentication credential');
  it.todo('F02-T02 pending: the browser-visible handoff exposes no workforce claims');

  it('returns 500 (and no ticket) when the database lookup fails', async () => {
    m.EmployeeModel.find.mockImplementation(() => { throw new Error('db down'); });
    const res = await call('POST', '/launch');
    expect(res.status).toBe(500);
    expect(res.body).not.toHaveProperty('url');
  });
});

// ================================================================== courses

describe('GET /api/lms/courses', () => {
  const course = (over: Record<string, unknown> = {}) => ({
    id: 'c1', title: 'TypeScript Basics', category: 'Technical', description: 'Types and tooling',
    difficulty: 'beginner', duration_minutes: 90, ...over,
  });

  it('requires authentication', async () => {
    m.user = null;
    expect((await call('GET', '/courses')).status).toBe(401);
  });

  it('returns 503 when there is no database connection', async () => {
    m.connection.db = undefined;
    const res = await call('GET', '/courses');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ message: 'The database is unavailable. Please try again shortly.' });
  });

  it('lists published, open-to-everyone courses with lesson counts, sorted by title', async () => {
    m.collections.lms_courses = collection([
      course({ id: 'c2', title: 'Zero Trust Security', category: 'Security', duration_minutes: 45 }),
      course(),
      course({ id: 'c3', title: 'agile Ceremonies', category: 'Process', duration_minutes: 30 }),
    ]);
    m.collections.lms_course_lessons = collection([], [{ _id: 'c1', n: 4 }, { _id: 'c2', n: 2 }]);

    const res = await call('GET', '/courses');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body).toEqual({
      total: 3,
      courses: [
        { id: 'c3', title: 'agile Ceremonies', category: 'Process', description: 'Types and tooling', difficulty: 'beginner', durationMinutes: 30, lessonCount: 0 },
        { id: 'c1', title: 'TypeScript Basics', category: 'Technical', description: 'Types and tooling', difficulty: 'beginner', durationMinutes: 90, lessonCount: 4 },
        { id: 'c2', title: 'Zero Trust Security', category: 'Security', description: 'Types and tooling', difficulty: 'beginner', durationMinutes: 45, lessonCount: 2 },
      ],
    });
  });

  it('only asks for published courses that are not restricted to a department', async () => {
    await call('GET', '/courses');
    expect(m.collections.lms_courses!.find).toHaveBeenCalledWith(
      { status: 'published', $or: [{ visibility: { $ne: 'department' } }, { department_id: { $in: [null, ''] } }] },
      { projection: { _id: 0, id: 1, title: 1, category: 1, description: 1, difficulty: 1, duration_minutes: 1 } },
    );
  });

  it('counts lessons only for the listed courses', async () => {
    m.collections.lms_courses = collection([course({ id: 'c1' }), course({ id: 'c2', title: 'B' })]);
    await call('GET', '/courses');
    expect(m.collections.lms_course_lessons!.aggregate).toHaveBeenCalledWith([
      { $match: { course_id: { $in: ['c1', 'c2'] } } },
      { $group: { _id: '$course_id', n: { $sum: 1 } } },
    ]);
  });

  it('returns an empty catalogue without querying lessons', async () => {
    const res = await call('GET', '/courses');
    expect(res.body).toEqual({ total: 0, courses: [] });
    expect(m.collections.lms_course_lessons).toBeUndefined();
  });

  it('fills in defaults for missing or malformed fields', async () => {
    m.collections.lms_courses = collection([{ id: 7, title: null, duration_minutes: 'abc' }]);
    m.collections.lms_course_lessons = collection([], []);
    const res = await call('GET', '/courses');
    expect(res.body.courses).toEqual([
      { id: '7', title: '', category: 'Other', description: '', difficulty: '', durationMinutes: 0, lessonCount: 0 },
    ]);
  });

  it('reads from the collections named by LMS_COLLECTION_PREFIX', async () => {
    process.env.LMS_COLLECTION_PREFIX = 'learn_';
    m.collections.learn_courses = collection([course()]);
    m.collections.learn_course_lessons = collection([], [{ _id: 'c1', n: 3 }]);
    const res = await call('GET', '/courses');
    expect(res.body.courses[0].lessonCount).toBe(3);
    expect(m.collections.lms_courses).toBeUndefined();
  });

  it('never returns progress or other extra fields, even if the database sends them', async () => {
    m.collections.lms_courses = collection([course({ created_by: 'someone', progress: 80, department_id: null })]);
    const res = await call('GET', '/courses');
    expect(Object.keys(res.body.courses[0]).sort()).toEqual(['category', 'description', 'difficulty', 'durationMinutes', 'id', 'lessonCount', 'title']);
  });

  it('returns 500 when the database query fails', async () => {
    m.collections.lms_courses = { find: vi.fn(() => ({ toArray: () => Promise.reject(new Error('boom')) })), aggregate: vi.fn() };
    expect((await call('GET', '/courses')).status).toBe(500);
  });
});
