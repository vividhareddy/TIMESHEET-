/**
 * Route tests for src/routes/projects.ts. The real router runs on an in-memory Express app; the
 * database models, transactions, locks and authentication are mocked, so no MongoDB is needed.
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
const ASSOC_ID = '00000000-0000-4000-8000-000000000011';
const P1 = '00000000-0000-4000-8000-0000000000a1';
const MISSING_ID = '00000000-0000-4000-8000-0000000000ff';

const user = (id: string, systemRole: 'admin' | 'manager' | 'associate') => ({ id, systemRole, organisationId: ORG, name: id, status: 'active' });
const ADMIN = user(ADMIN_ID, 'admin');
const MANAGER = user(MANAGER_ID, 'manager');
const ASSOCIATE = user(ASSOC_ID, 'associate');

const CREATED = new Date('2026-11-01T08:00:00Z');

const projectDoc = (over: Record<string, unknown> = {}) => ({
  _id: P1, organisationId: ORG, code: 'ACME-01', name: 'Acme Portal', client: 'Acme', description: 'Web portal',
  managerId: MANAGER_ID, startDate: '2026-01-01', endDate: '2026-12-31', status: 'active',
  billable: true, overtimeAccepted: false, color: '#1a2b3c', createdAt: CREATED, ...over,
});

const apiProject = (over: Record<string, unknown> = {}) => ({
  id: P1, code: 'ACME-01', name: 'Acme Portal', client: 'Acme', description: 'Web portal',
  managerId: MANAGER_ID, startDate: '2026-01-01', endDate: '2026-12-31', status: 'active',
  billable: true, overtimeAccepted: false, color: '#1a2b3c', createdAt: CREATED.toISOString(), ...over,
});

const validBody = (over: Record<string, unknown> = {}) => ({
  code: 'ACME-01', name: 'Acme Portal', client: 'Acme', description: 'Web portal', managerId: MANAGER_ID,
  startDate: '2026-01-01', endDate: '2026-12-31', status: 'active', billable: true, overtimeAccepted: false, color: '#1a2b3c', ...over,
});

// ------------------------------------------------------------------ mocks

const m = vi.hoisted(() => ({
  user: null as null | Record<string, unknown>,
  session: { id: 'fake-session' },
  projects: [] as Array<Record<string, unknown>>,
  project: null as null | Record<string, unknown>,
  activeManagers: new Set<string>(),
  used: { allocation: false, timesheet: false, event: false, overtime: false },
  allocationOutside: false,
  Project: { find: vi.fn(), findOne: vi.fn(), create: vi.fn(), findOneAndUpdate: vi.fn(), deleteOne: vi.fn() },
  AllocationModel: { exists: vi.fn() },
  EmployeeModel: { exists: vi.fn() },
  OvertimeRequestModel: { exists: vi.fn() },
  TimesheetModel: { exists: vi.fn() },
  TimesheetEvent: { exists: vi.fn() },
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

vi.mock('../src/models/project.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/project.js')>()),
  Project: m.Project,
  AllocationModel: m.AllocationModel,
}));
vi.mock('../src/models/employee.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/employee.js')>()),
  EmployeeModel: m.EmployeeModel,
}));
vi.mock('../src/models/requests.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/requests.js')>()),
  OvertimeRequestModel: m.OvertimeRequestModel,
}));
vi.mock('../src/models/timesheet.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/timesheet.js')>()),
  TimesheetModel: m.TimesheetModel,
  TimesheetEvent: m.TimesheetEvent,
}));

const { HttpError } = await import('../src/http.js');
const { CASE_INSENSITIVE } = await import('../src/models/common.js');
const { projectsRouter } = await import('../src/routes/projects.js');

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

/** A query whose promise rejects with `err`. */
function failingQuery(err: unknown) {
  const chain = {
    session: () => chain,
    lean: () => chain,
    then: (resolve: (v: never) => unknown, reject?: (e: unknown) => unknown) => Promise.reject(err).then(resolve, reject),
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
  app.use('/api/projects', projectsRouter);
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
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects`;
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
  return { status: res.status, body: (text ? JSON.parse(text) : null) as any };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.user = ADMIN;
  m.project = projectDoc();
  m.projects = [projectDoc()];
  m.activeManagers = new Set([MANAGER_ID, OTHER_MANAGER_ID, ADMIN_ID]);
  m.used = { allocation: false, timesheet: false, event: false, overtime: false };
  m.allocationOutside = false;

  m.withTransaction.mockImplementation((fn: (s: unknown) => Promise<unknown>) => fn(m.session));
  m.lockDoc.mockImplementation(async (model: unknown, filter: { _id: string }) => {
    if (model !== m.Project) throw new Error('unexpected lockDoc model');
    return m.project && m.project._id === filter._id ? m.project : null;
  });
  m.Project.find.mockImplementation(() => query(m.projects));
  m.Project.findOne.mockImplementation((filter: { _id: string }) => query(m.project && m.project._id === filter._id ? m.project : null));
  m.Project.create.mockImplementation(async (doc: Record<string, unknown>) => ({ toObject: () => ({ _id: P1, createdAt: CREATED, ...doc }) }));
  m.Project.findOneAndUpdate.mockImplementation((filter: { _id: string }, update: { $set: Record<string, unknown> }) =>
    query(m.project && m.project._id === filter._id ? { ...m.project, ...update.$set } : null));
  m.Project.deleteOne.mockImplementation(() => query({ deletedCount: 1 }));
  m.EmployeeModel.exists.mockImplementation((filter: { _id: string }) => query(m.activeManagers.has(filter._id) ? { _id: filter._id } : null));
  m.AllocationModel.exists.mockImplementation((filter: Record<string, unknown>) =>
    query(('$or' in filter ? m.allocationOutside : m.used.allocation) ? { _id: 'a' } : null));
  m.TimesheetModel.exists.mockImplementation(() => query(m.used.timesheet ? { _id: 't' } : null));
  m.TimesheetEvent.exists.mockImplementation(() => query(m.used.event ? { _id: 'e' } : null));
  m.OvertimeRequestModel.exists.mockImplementation(() => query(m.used.overtime ? { _id: 'o' } : null));
});

// ======================================================================= GET

describe('GET /api/projects', () => {
  it('requires authentication', async () => {
    m.user = null;
    expect((await call('GET')).status).toBe(401);
  });

  it.each([['admin', ADMIN], ['manager', MANAGER], ['associate', ASSOCIATE]])('lists the organisation projects for an %s', async (_role, u) => {
    m.user = u;
    const res = await call('GET');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([apiProject()]);
    expect(m.Project.find).toHaveBeenCalledWith({ organisationId: ORG });
  });

  it('sorts by name case-insensitively', async () => {
    await call('GET');
    const chain = m.Project.find.mock.results[0]!.value;
    expect(chain.collation).toHaveBeenCalledWith(CASE_INSENSITIVE);
    expect(chain.sort).toHaveBeenCalledWith({ name: 1 });
  });

  it('defaults a missing description to an empty string', async () => {
    m.projects = [projectDoc({ description: undefined })];
    expect((await call('GET')).body[0].description).toBe('');
  });

  it('returns an empty list', async () => {
    m.projects = [];
    expect((await call('GET')).body).toEqual([]);
  });
});

describe('GET /api/projects/:id', () => {
  it('returns one project', async () => {
    m.user = ASSOCIATE;
    const res = await call('GET', `/${P1}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(apiProject());
    expect(m.Project.findOne).toHaveBeenCalledWith({ organisationId: ORG, _id: P1 });
  });

  it('returns 404 for a malformed id without querying', async () => {
    const res = await call('GET', '/not-a-uuid');
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Project not found.');
    expect(m.Project.findOne).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown project', async () => {
    const res = await call('GET', `/${MISSING_ID}`);
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Project not found.');
  });
});

// ====================================================================== POST

describe('POST /api/projects', () => {
  it.each([['manager', MANAGER], ['associate', ASSOCIATE]])('rejects a %s', async (_role, u) => {
    m.user = u;
    const res = await call('POST', '', validBody());
    expect(res.status).toBe(403);
    expect(m.Project.create).not.toHaveBeenCalled();
  });

  it('creates a project and returns 201', async () => {
    const res = await call('POST', '', validBody());
    expect(res.status).toBe(201);
    expect(res.body).toEqual(apiProject());
    expect(m.Project.create).toHaveBeenCalledWith({
      organisationId: ORG, code: 'ACME-01', name: 'Acme Portal', client: 'Acme', description: 'Web portal', managerId: MANAGER_ID,
      startDate: '2026-01-01', endDate: '2026-12-31', status: 'active', billable: true, overtimeAccepted: false, color: '#1a2b3c',
    });
    expect(m.EmployeeModel.exists).toHaveBeenCalledWith({ organisationId: ORG, _id: MANAGER_ID, status: 'active', systemRole: { $in: ['manager', 'admin'] } });
  });

  it('trims text, uppercases the code and applies defaults', async () => {
    const body = validBody({ code: '  acme_02 ', name: '  Portal  ', client: ' Acme ', description: undefined, billable: undefined, overtimeAccepted: undefined });
    delete (body as Record<string, unknown>).status;
    const res = await call('POST', '', body);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ code: 'ACME_02', name: 'Portal', client: 'Acme', description: '', status: 'active', billable: true, overtimeAccepted: false });
  });

  it('only switches billable off for exactly false and overtime on for exactly true', async () => {
    expect((await call('POST', '', validBody({ billable: false, overtimeAccepted: true }))).body).toMatchObject({ billable: false, overtimeAccepted: true });
    expect((await call('POST', '', validBody({ billable: 'false', overtimeAccepted: 'true' }))).body).toMatchObject({ billable: true, overtimeAccepted: false });
  });

  it.each(['active', 'on_hold', 'completed', 'inactive'])('accepts status %s', async (status) => {
    expect((await call('POST', '', validBody({ status }))).body.status).toBe(status);
  });

  it('accepts an admin as project manager, a one-day project and the length limits', async () => {
    const res = await call('POST', '', validBody({
      managerId: ADMIN_ID, startDate: '2026-12-10', endDate: '2026-12-10',
      code: 'A'.repeat(20), name: 'n'.repeat(150), client: 'c'.repeat(150), description: 'd'.repeat(2000), color: '#ABCDEF',
    }));
    expect(res.status).toBe(201);
  });

  describe('validation', () => {
    it('reports every missing field (no body)', async () => {
      const res = await call('POST');
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        message: 'Please correct the highlighted fields.',
        fieldErrors: {
          name: 'Project name is required.',
          code: 'Project code is required.',
          client: 'Client is required.',
          color: 'Select a colour.',
          startDate: 'Enter a valid start date.',
          endDate: 'Enter a valid end date.',
          managerId: 'Project manager is required.',
        },
      });
      expect(m.EmployeeModel.exists).not.toHaveBeenCalled();
    });

    it.each([
      ['name', 'n'.repeat(151), 'Use at most 150 characters.'],
      ['code', 'A'.repeat(21), 'Use up to 20 letters, digits, "-" or "_".'],
      ['code', '-ACME', 'Use up to 20 letters, digits, "-" or "_".'],
      ['code', 'AC ME', 'Use up to 20 letters, digits, "-" or "_".'],
      ['code', 'ACMÉ', 'Use up to 20 letters, digits, "-" or "_".'],
      ['client', 'c'.repeat(151), 'Use at most 150 characters.'],
      ['description', 'd'.repeat(2001), 'Use at most 2000 characters.'],
      ['status', 'archived', 'Select a valid status.'],
      ['status', '', 'Select a valid status.'],
      ['color', 'red', 'Select a colour.'],
      ['color', '#abc', 'Select a colour.'],
      ['color', '#12345g', 'Select a colour.'],
      ['startDate', '2026-02-30', 'Enter a valid start date.'],
      ['endDate', '31/12/2026', 'Enter a valid end date.'],
      ['managerId', 'not-a-uuid', 'Select an active project manager.'],
      ['managerId', MISSING_ID, 'Select an active project manager.'],
    ])('rejects %s = %j', async (field, value, message) => {
      const res = await call('POST', '', validBody({ [field]: value }));
      expect(res.status).toBe(400);
      expect(res.body.fieldErrors).toEqual({ [field]: message });
      expect(m.Project.create).not.toHaveBeenCalled();
    });

    it('does not look up a malformed manager id', async () => {
      await call('POST', '', validBody({ managerId: 'abc' }));
      expect(m.EmployeeModel.exists).not.toHaveBeenCalled();
    });

    it('rejects an end date before the start date', async () => {
      const res = await call('POST', '', validBody({ startDate: '2026-12-10', endDate: '2026-12-09' }));
      expect(res.body.fieldErrors).toEqual({ endDate: 'End date must be on or after the start date.' });
    });

    it('skips the date-order check when the start date is invalid', async () => {
      const res = await call('POST', '', validBody({ startDate: 'x', endDate: '2026-01-01' }));
      expect(res.body.fieldErrors).toEqual({ startDate: 'Enter a valid start date.' });
    });

    it('rejects invalid JSON', async () => {
      const res = await call('POST', '', undefined, '{bad json');
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('The request body is not valid JSON.');
    });
  });

  describe('duplicates', () => {
    it('maps a duplicate code to a field error', async () => {
      m.Project.create.mockRejectedValue(dup('projects_code_key'));
      const res = await call('POST', '', validBody());
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ message: 'Duplicate project.', fieldErrors: { code: 'This project code is already used.' } });
    });

    it('maps a duplicate name to a field error', async () => {
      m.Project.create.mockRejectedValue(dup('projects_name_key'));
      const res = await call('POST', '', validBody());
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ message: 'Duplicate project.', fieldErrors: { name: 'A project with this name already exists.' } });
    });

    it('passes other errors through as 500', async () => {
      m.Project.create.mockRejectedValue(dup('some_other_key'));
      expect((await call('POST', '', validBody())).status).toBe(500);
      m.Project.create.mockRejectedValue(new Error('boom'));
      expect((await call('POST', '', validBody())).status).toBe(500);
    });
  });
});

// ======================================================================= PUT

describe('PUT /api/projects/:id', () => {
  it.each([['manager', MANAGER], ['associate', ASSOCIATE]])('rejects a %s', async (_role, u) => {
    m.user = u;
    expect((await call('PUT', `/${P1}`, validBody())).status).toBe(403);
  });

  it('returns 404 for a malformed id before validating', async () => {
    const res = await call('PUT', '/bad', {});
    expect(res.status).toBe(404);
    expect(m.EmployeeModel.exists).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown project', async () => {
    const res = await call('PUT', `/${MISSING_ID}`, validBody());
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Project not found.');
    expect(m.Project.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('validates the body', async () => {
    const res = await call('PUT', `/${P1}`, validBody({ name: '' }));
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({ name: 'Project name is required.' });
    expect(m.withTransaction).not.toHaveBeenCalled();
  });

  it('updates the project under a lock inside a transaction', async () => {
    const res = await call('PUT', `/${P1}`, validBody({ name: 'Acme Portal v2', managerId: OTHER_MANAGER_ID, status: 'on_hold' }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual(apiProject({ name: 'Acme Portal v2', managerId: OTHER_MANAGER_ID, status: 'on_hold' }));
    expect(m.lockDoc).toHaveBeenCalledWith(m.Project, { organisationId: ORG, _id: P1 }, m.session);
    expect(m.Project.findOneAndUpdate).toHaveBeenCalledWith(
      { organisationId: ORG, _id: P1 },
      { $set: expect.objectContaining({ name: 'Acme Portal v2', managerId: OTHER_MANAGER_ID, status: 'on_hold' }) },
      { session: m.session, returnDocument: 'after', runValidators: true },
    );
  });

  it('resets omitted optional fields (full replacement)', async () => {
    m.project = projectDoc({ status: 'on_hold', overtimeAccepted: true, billable: false });
    const body = validBody();
    delete (body as Record<string, unknown>).status;
    delete (body as Record<string, unknown>).overtimeAccepted;
    delete (body as Record<string, unknown>).billable;
    expect((await call('PUT', `/${P1}`, body)).body).toMatchObject({ status: 'active', overtimeAccepted: false, billable: true });
  });

  describe('dates vs existing allocations', () => {
    it('checks for allocations outside the new dates', async () => {
      await call('PUT', `/${P1}`, validBody({ startDate: '2026-03-01', endDate: '2026-10-31' }));
      expect(m.AllocationModel.exists).toHaveBeenCalledWith({
        projectId: P1,
        $or: [{ startDate: { $lt: '2026-03-01' } }, { endDate: { $gt: '2026-10-31' } }],
      });
    });

    it('refuses to shrink the project around existing allocations', async () => {
      m.allocationOutside = true;
      const res = await call('PUT', `/${P1}`, validBody({ endDate: '2026-06-30' }));
      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        message: 'Some allocations fall outside these dates. Shorten or remove them first.',
        fieldErrors: { endDate: 'Allocations to this project fall outside these dates.' },
      });
      expect(m.Project.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('allows extending the dates', async () => {
      expect((await call('PUT', `/${P1}`, validBody({ startDate: '2025-06-01', endDate: '2027-12-31' }))).status).toBe(200);
    });
  });

  describe('duplicates', () => {
    it('maps a duplicate code to 409', async () => {
      m.Project.findOneAndUpdate.mockImplementation(() => failingQuery(dup('projects_code_key')));
      const res = await call('PUT', `/${P1}`, validBody());
      expect(res.status).toBe(409);
      expect(res.body.fieldErrors).toEqual({ code: 'This project code is already used.' });
    });

    it('maps a duplicate name to 409', async () => {
      m.Project.findOneAndUpdate.mockImplementation(() => failingQuery(dup('projects_name_key')));
      const res = await call('PUT', `/${P1}`, validBody());
      expect(res.status).toBe(409);
      expect(res.body.fieldErrors).toEqual({ name: 'A project with this name already exists.' });
    });

    it('passes other errors through as 500', async () => {
      m.Project.findOneAndUpdate.mockImplementation(() => failingQuery(new Error('boom')));
      expect((await call('PUT', `/${P1}`, validBody())).status).toBe(500);
    });
  });
});

// ============================================================ PATCH status

describe('PATCH /api/projects/:id/status', () => {
  it.each([['manager', MANAGER], ['associate', ASSOCIATE]])('rejects a %s', async (_role, u) => {
    m.user = u;
    expect((await call('PATCH', `/${P1}/status`, { status: 'inactive' })).status).toBe(403);
  });

  it.each(['active', 'on_hold', 'completed', 'inactive'])('sets status %s and changes nothing else', async (status) => {
    const res = await call('PATCH', `/${P1}/status`, { status: `  ${status} ` });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(apiProject({ status }));
    expect(m.Project.findOneAndUpdate).toHaveBeenCalledWith({ organisationId: ORG, _id: P1 }, { $set: { status } }, { returnDocument: 'after' });
  });

  it.each([[{ status: 'archived' }], [{ status: 5 }], [{}], [undefined]])('rejects an invalid status %j', async (body) => {
    const res = await call('PATCH', `/${P1}/status`, body);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'Select a valid status.', fieldErrors: { status: 'Select a valid status.' } });
    expect(m.Project.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('returns 404 for a malformed or unknown id', async () => {
    expect((await call('PATCH', '/bad/status', { status: 'active' })).status).toBe(404);
    expect((await call('PATCH', `/${MISSING_ID}/status`, { status: 'active' })).status).toBe(404);
  });
});

// ================================================ PATCH overtime-acceptance

describe('PATCH /api/projects/:id/overtime-acceptance', () => {
  const path = `/${P1}/overtime-acceptance`;

  it('requires authentication', async () => {
    m.user = null;
    expect((await call('PATCH', path, { overtimeAccepted: true })).status).toBe(401);
  });

  it('lets an admin change it on any project', async () => {
    m.project = projectDoc({ managerId: OTHER_MANAGER_ID });
    const res = await call('PATCH', path, { overtimeAccepted: true });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(apiProject({ managerId: OTHER_MANAGER_ID, overtimeAccepted: true }));
    expect(m.Project.findOneAndUpdate).toHaveBeenCalledWith({ organisationId: ORG, _id: P1 }, { $set: { overtimeAccepted: true } }, { returnDocument: 'after' });
  });

  it("lets the project's own manager change it", async () => {
    m.user = MANAGER;
    expect((await call('PATCH', path, { overtimeAccepted: true })).body.overtimeAccepted).toBe(true);
  });

  it('rejects another manager and associates', async () => {
    m.project = projectDoc({ managerId: OTHER_MANAGER_ID });
    for (const u of [MANAGER, ASSOCIATE]) {
      m.user = u;
      const res = await call('PATCH', path, { overtimeAccepted: true });
      expect(res.status).toBe(403);
      expect(res.body.message).toBe("Only this project's manager or an administrator can change this.");
    }
    expect(m.Project.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('treats anything other than exactly true as false', async () => {
    m.project = projectDoc({ overtimeAccepted: true });
    for (const body of [{ overtimeAccepted: 'true' }, { overtimeAccepted: 1 }, {}, undefined]) {
      expect((await call('PATCH', path, body)).body.overtimeAccepted).toBe(false);
    }
  });

  it('returns 404 for a malformed or unknown id', async () => {
    expect((await call('PATCH', '/bad/overtime-acceptance', { overtimeAccepted: true })).status).toBe(404);
    const res = await call('PATCH', `/${MISSING_ID}/overtime-acceptance`, { overtimeAccepted: true });
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Project not found.');
  });

  it('returns 404 (not a crash) when the project is deleted between the check and the update', async () => {
    m.Project.findOneAndUpdate.mockImplementation(() => query(null));
    const res = await call('PATCH', path, { overtimeAccepted: true });
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Project not found.');
  });
});

// ==================================================================== DELETE

describe('DELETE /api/projects/:id', () => {
  it.each([['manager', MANAGER], ['associate', ASSOCIATE]])('rejects a %s', async (_role, u) => {
    m.user = u;
    expect((await call('DELETE', `/${P1}`)).status).toBe(403);
  });

  it('deletes an unused project under a lock', async () => {
    const res = await call('DELETE', `/${P1}`);
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
    expect(m.lockDoc).toHaveBeenCalledWith(m.Project, { organisationId: ORG, _id: P1 }, m.session);
    expect(m.AllocationModel.exists).toHaveBeenCalledWith({ projectId: P1 });
    expect(m.TimesheetModel.exists).toHaveBeenCalledWith({ 'entries.projectId': P1 });
    expect(m.TimesheetEvent.exists).toHaveBeenCalledWith({ projectId: P1 });
    expect(m.OvertimeRequestModel.exists).toHaveBeenCalledWith({ projectId: P1 });
    expect(m.Project.deleteOne).toHaveBeenCalledWith({ _id: P1 });
  });

  it('returns 404 for a malformed or unknown id', async () => {
    expect((await call('DELETE', '/bad')).status).toBe(404);
    const res = await call('DELETE', `/${MISSING_ID}`);
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Project not found.');
    expect(m.Project.deleteOne).not.toHaveBeenCalled();
  });

  it.each(['allocation', 'timesheet', 'event', 'overtime'] as const)('keeps a project referenced by a %s', async (kind) => {
    m.used[kind] = true;
    const res = await call('DELETE', `/${P1}`);
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('This project has allocations or timesheet records and cannot be deleted. Deactivate it instead.');
    expect(m.Project.deleteOne).not.toHaveBeenCalled();
  });

  it('stops checking at the first reference found', async () => {
    m.used.allocation = true;
    await call('DELETE', `/${P1}`);
    expect(m.TimesheetModel.exists).not.toHaveBeenCalled();
    expect(m.OvertimeRequestModel.exists).not.toHaveBeenCalled();
  });
});
