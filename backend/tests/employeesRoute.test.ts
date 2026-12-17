/**
 * Route tests for src/routes/employees.ts. The real router runs on an in-memory Express app; the
 * database models, transactions, document locks, authentication and bcrypt are mocked, so no MongoDB
 * connection or real password hashing is needed.
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express, { type NextFunction, type Request, type Response } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ------------------------------------------------------------------ fixtures

const ORG = 'org-1';
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const ADMIN2_ID = '00000000-0000-4000-8000-000000000002';
const MANAGER_ID = '00000000-0000-4000-8000-000000000003';
const EMP_ID = '00000000-0000-4000-8000-000000000011';
const NEW_ID = '00000000-0000-4000-8000-000000000099';
const MISSING_ID = '00000000-0000-4000-8000-0000000000ff';
const CAL_ID = '00000000-0000-4000-8000-0000000000c1';
const CAL_DEFAULT = '00000000-0000-4000-8000-0000000000c2';
const OTHER_ORG_EMP_ID = '00000000-0000-4000-8000-0000000000ee';
const SYNTHETIC_PHONE = '+1 202-555-0147';

const authUser = (id: string, systemRole: 'admin' | 'manager' | 'associate') =>
  ({ id, systemRole, organisationId: ORG, email: `${id}@acme.test`, name: id, status: 'active' });
const ADMIN = authUser(ADMIN_ID, 'admin');
const MANAGER = authUser(MANAGER_ID, 'manager');
const ASSOCIATE = authUser(EMP_ID, 'associate');

const row = (over: Record<string, unknown> = {}) => ({
  _id: EMP_ID, organisationId: ORG, employeeCode: 'EMP0011', name: 'Asha Rao', email: 'asha@acme.test',
  passwordHash: 'hashed:secret', sessionVersion: 3, phone: SYNTHETIC_PHONE, department: 'Engineering', designation: 'Engineer',
  workLocation: 'Bengaluru', country: 'IN', calendarId: CAL_DEFAULT, managerId: MANAGER_ID,
  systemRole: 'associate', status: 'active', weeklyCapacity: 40, joinDate: '2026-01-05', ...over,
});

const expectedEmployeeProfile = {
  id: EMP_ID, employeeCode: 'EMP0011', name: 'Asha Rao', email: 'asha@acme.test', phone: SYNTHETIC_PHONE,
  department: 'Engineering', designation: 'Engineer', workLocation: 'Bengaluru', country: 'IN',
  calendarId: CAL_DEFAULT, managerId: MANAGER_ID, systemRole: 'associate', status: 'active',
  weeklyCapacity: 40, joinDate: '2026-01-05',
};
const expectedManagerProfile = {
  ...expectedEmployeeProfile, id: MANAGER_ID, employeeCode: 'EMP0003', systemRole: 'manager', managerId: null,
};
const expectedAdminProfile = {
  ...expectedEmployeeProfile, id: ADMIN_ID, employeeCode: 'EMP0001', systemRole: 'admin', managerId: null,
};
const expectedDirectory = [expectedAdminProfile, expectedManagerProfile, expectedEmployeeProfile];

function expectedReadProfile(profile: typeof expectedEmployeeProfile, role: string) {
  if (role === 'admin') return profile;
  const { phone: _phone, joinDate: _joinDate, ...remainingFields } = profile;
  return remainingFields;
}

const directoryCallers = [
  { role: 'admin', user: ADMIN },
  { role: 'manager', user: MANAGER },
  { role: 'associate', user: ASSOCIATE },
];

const validBody = (over: Record<string, unknown> = {}) => ({
  employeeCode: 'emp0099', name: '  Ravi Kumar ', email: ' Ravi@Acme.TEST ', phone: '+91 98765 43210',
  department: 'Engineering', designation: 'Engineer', workLocation: 'Bengaluru', calendarId: '',
  managerId: MANAGER_ID, systemRole: 'associate', status: 'active', weeklyCapacity: 40,
  joinDate: '2026-12-01', password: 'temp-pass-1', ...over,
});

// ------------------------------------------------------------------ mocks

const m = vi.hoisted(() => ({
  user: null as null | Record<string, unknown>,
  session: { id: 'fake-session' },
  employees: {} as Record<string, Record<string, unknown>>,
  /** What lockDoc returns when the route asks for "another active admin". */
  otherAdmin: null as null | Record<string, unknown>,
  departments: ['Engineering', 'Sales'],
  locations: {} as Record<string, { country: string; defaultCalendarId?: string | null }>,
  calendars: [] as string[],
  managers: [] as string[],
  bcrypt: { hash: vi.fn(async (pw: string) => `hashed:${pw}`) },
  lockDoc: vi.fn(),
  EmployeeModel: { find: vi.fn(), findOne: vi.fn(), exists: vi.fn(), create: vi.fn(), findOneAndUpdate: vi.fn(), countDocuments: vi.fn() },
  Department: { exists: vi.fn() },
  WorkLocation: { findOne: vi.fn() },
  Calendar: { exists: vi.fn() },
}));

vi.mock('bcrypt', () => ({ default: m.bcrypt }));
vi.mock('../src/config.js', () => ({ config: {} }));
// Only BCRYPT_ROUNDS is used from the auth routes; avoid loading Keka/config there.
vi.mock('../src/routes/auth.js', () => ({ BCRYPT_ROUNDS: 12 }));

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

vi.mock('../src/data.js', () => ({ lockDoc: m.lockDoc }));

vi.mock('../src/models/employee.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/employee.js')>()),
  EmployeeModel: m.EmployeeModel,
}));
vi.mock('../src/models/organisation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/organisation.js')>()),
  Department: m.Department,
  WorkLocation: m.WorkLocation,
}));
vi.mock('../src/models/calendar.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/calendar.js')>()),
  Calendar: m.Calendar,
}));

const { HttpError } = await import('../src/http.js');
const { employeesRouter } = await import('../src/routes/employees.js');

/** A chainable, awaitable stand-in for a Mongoose query that resolves to `value`. */
function query<T>(value: T) {
  const chain = {
    select: vi.fn(() => chain),
    sort: vi.fn(() => chain),
    session: vi.fn(() => chain),
    lean: vi.fn(() => chain),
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
  app.use('/api/employees', employeesRouter);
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
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/employees`;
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

const dupError = (index: string) => Object.assign(new Error(`E11000 duplicate key error collection: x index: ${index} dup key`), { code: 11000 });

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  m.user = ADMIN;
  m.employees = {
    [ADMIN_ID]: row({ _id: ADMIN_ID, systemRole: 'admin', employeeCode: 'EMP0001', managerId: null }),
    [MANAGER_ID]: row({ _id: MANAGER_ID, systemRole: 'manager', employeeCode: 'EMP0003', managerId: null }),
    [EMP_ID]: row(),
  };
  m.otherAdmin = row({ _id: ADMIN2_ID, systemRole: 'admin' });
  m.locations = {
    Bengaluru: { country: 'IN', defaultCalendarId: CAL_DEFAULT },
    Austin: { country: 'US' },
  };
  m.calendars = [CAL_ID, CAL_DEFAULT];
  m.managers = [ADMIN_ID, MANAGER_ID];

  m.lockDoc.mockImplementation(async (model: unknown, filter: { _id: unknown; systemRole?: string }) => {
    if (model !== m.EmployeeModel) throw new Error('lockDoc called with an unexpected model');
    if (typeof filter._id === 'string') return m.employees[filter._id] ?? null;
    if (filter.systemRole === 'admin') return m.otherAdmin;
    throw new Error('lockDoc called with an unexpected filter');
  });
  m.EmployeeModel.find.mockImplementation((f: { organisationId: string }) =>
    query(Object.values(m.employees).filter((employee) => employee.organisationId === f.organisationId)));
  m.EmployeeModel.findOne.mockImplementation((f: { _id: string; organisationId: string }) => {
    const employee = m.employees[f._id];
    return query(employee?.organisationId === f.organisationId ? employee : null);
  });
  m.EmployeeModel.exists.mockImplementation((f: { _id: string }) => query(m.managers.includes(f._id) ? { _id: f._id } : null));
  m.EmployeeModel.create.mockImplementation(async ([doc]: Array<Record<string, unknown>>) => [{ toObject: () => ({ _id: NEW_ID, ...doc }) }]);
  m.EmployeeModel.findOneAndUpdate.mockImplementation((f: { _id: string }, update: { $set: Record<string, unknown> }) =>
    query({ ...m.employees[f._id], ...update.$set }));
  m.Department.exists.mockImplementation((f: { name: string }) => query(m.departments.includes(f.name) ? { _id: 'd' } : null));
  m.WorkLocation.findOne.mockImplementation((f: { name: string }) => query(m.locations[f.name] ?? null));
  m.Calendar.exists.mockImplementation((f: { _id: string }) => query(m.calendars.includes(f._id) ? { _id: f._id } : null));
});

// ======================================================================= GET

describe('GET /api/employees — role-specific directory fields (F07)', () => {
  it('requires authentication', async () => {
    m.user = null;
    expect((await call('GET')).status).toBe(401);
    expect(m.EmployeeModel.find).not.toHaveBeenCalled();
  });

  it.each(directoryCallers)('returns the exact directory fields allowed for $role', async ({ role, user }) => {
    m.user = user;
    const res = await call('GET');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(expectedDirectory.map((profile) => expectedReadProfile(profile, role)));
    expect(m.EmployeeModel.find).toHaveBeenCalledWith({ organisationId: ORG });
    const q = m.EmployeeModel.find.mock.results[0]!.value;
    expect(q.select).toHaveBeenCalledWith('-passwordHash');
    expect(q.sort).toHaveBeenCalledWith({ name: 1 });
  });

  it.each(directoryCallers)('keeps another organisation out of the list for $role', async ({ user }) => {
    m.user = user;
    m.employees[NEW_ID] = row({ _id: NEW_ID, status: 'inactive' });
    m.employees[OTHER_ORG_EMP_ID] = row({ _id: OTHER_ORG_EMP_ID, organisationId: 'org-2' });
    const res = await call('GET');
    expect(res.status).toBe(200);
    expect(res.body.map((employee: { id: string }) => employee.id)).toEqual([ADMIN_ID, MANAGER_ID, EMP_ID, NEW_ID]);
    expect(m.EmployeeModel.find).toHaveBeenCalledWith({ organisationId: ORG });
  });
});

describe('GET /api/employees/:id — role-specific profile fields (F07)', () => {
  it('requires authentication before looking up an employee', async () => {
    m.user = null;
    expect((await call('GET', `/${EMP_ID}`)).status).toBe(401);
    expect(m.EmployeeModel.findOne).not.toHaveBeenCalled();
  });

  it.each([
    { role: 'admin', user: ADMIN, expected: expectedEmployeeProfile },
    { role: 'manager', user: MANAGER, expected: expectedEmployeeProfile },
    { role: 'associate', user: ASSOCIATE, expected: expectedManagerProfile },
  ])('returns the exact profile fields allowed for $role', async ({ role, user, expected }) => {
    m.user = user;
    const res = await call('GET', `/${expected.id}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(expectedReadProfile(expected, role));
    expect(m.EmployeeModel.findOne).toHaveBeenCalledWith({ organisationId: ORG, _id: expected.id });
  });

  it.each(directoryCallers)('returns 404 for another organisation’s employee for $role', async ({ user }) => {
    m.user = user;
    m.employees[OTHER_ORG_EMP_ID] = row({ _id: OTHER_ORG_EMP_ID, organisationId: 'org-2' });
    const res = await call('GET', `/${OTHER_ORG_EMP_ID}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Employee not found.' });
    expect(m.EmployeeModel.findOne).toHaveBeenCalledWith({ organisationId: ORG, _id: OTHER_ORG_EMP_ID });
  });

  it('returns 404 for a malformed id without querying', async () => {
    const res = await call('GET', '/not-a-uuid');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Employee not found.' });
    expect(m.EmployeeModel.findOne).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown employee', async () => {
    const res = await call('GET', `/${MISSING_ID}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Employee not found.' });
  });
});

// ====================================================================== POST

describe('POST /api/employees', () => {
  it.each([['manager', MANAGER], ['associate', ASSOCIATE]])('rejects a %s', async (_role, u) => {
    m.user = u;
    const res = await call('POST', '', validBody());
    expect(res.status).toBe(403);
    expect(m.EmployeeModel.create).not.toHaveBeenCalled();
  });

  it('creates the account with a hashed password, normalised fields and location defaults', async () => {
    const res = await call('POST', '', validBody());
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: NEW_ID, employeeCode: 'EMP0099', name: 'Ravi Kumar', email: 'ravi@acme.test', phone: '+91 98765 43210',
      department: 'Engineering', designation: 'Engineer', workLocation: 'Bengaluru', country: 'IN', calendarId: CAL_DEFAULT,
      managerId: MANAGER_ID, systemRole: 'associate', status: 'active', weeklyCapacity: 40, joinDate: '2026-12-01',
    });
    expect(m.bcrypt.hash).toHaveBeenCalledWith('temp-pass-1', 12);
    expect(m.EmployeeModel.create).toHaveBeenCalledWith([{
      employeeCode: 'EMP0099', name: 'Ravi Kumar', email: 'ravi@acme.test', phone: '+91 98765 43210', department: 'Engineering',
      designation: 'Engineer', workLocation: 'Bengaluru', country: 'IN', calendarId: CAL_DEFAULT, managerId: MANAGER_ID,
      systemRole: 'associate', status: 'active', weeklyCapacity: 40, joinDate: '2026-12-01',
      organisationId: ORG, passwordHash: 'hashed:temp-pass-1',
    }], { session: m.session });
    expect(console.log).toHaveBeenCalledWith(`[employees] ${ADMIN.email} created ravi@acme.test (associate).`);
  });

  it('scopes every reference lookup to the organisation', async () => {
    await call('POST', '', validBody({ calendarId: CAL_ID }));
    expect(m.Department.exists).toHaveBeenCalledWith({ organisationId: ORG, name: 'Engineering' });
    expect(m.WorkLocation.findOne).toHaveBeenCalledWith({ organisationId: ORG, name: 'Bengaluru' });
    expect(m.Calendar.exists).toHaveBeenCalledWith({ organisationId: ORG, _id: CAL_ID });
    expect(m.EmployeeModel.exists).toHaveBeenCalledWith({ organisationId: ORG, _id: MANAGER_ID, status: 'active', systemRole: { $in: ['manager', 'admin'] } });
  });

  it('keeps an explicitly chosen calendar over the location default', async () => {
    expect((await call('POST', '', validBody({ calendarId: CAL_ID }))).body.calendarId).toBe(CAL_ID);
  });

  it('uses no calendar and US when the location has no default calendar', async () => {
    const res = await call('POST', '', validBody({ workLocation: 'Austin' }));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ country: 'US', calendarId: '' });
    expect(m.EmployeeModel.create.mock.calls[0]![0][0]).toMatchObject({ country: 'US', calendarId: null });
  });

  it('allows no manager', async () => {
    const res = await call('POST', '', validBody({ managerId: '' }));
    expect(res.status).toBe(201);
    expect(res.body.managerId).toBeNull();
    expect(m.EmployeeModel.exists).not.toHaveBeenCalled();
  });

  it('accepts an inactive status and treats anything else as active', async () => {
    expect((await call('POST', '', validBody({ status: 'inactive' }))).body.status).toBe('inactive');
    expect((await call('POST', '', validBody({ status: 'banana' }))).body.status).toBe('active');
  });

  it.each(['admin', 'manager', 'associate'])('accepts role %s', async (systemRole) => {
    expect((await call('POST', '', validBody({ systemRole }))).body.systemRole).toBe(systemRole);
  });

  it('accepts boundary values', async () => {
    const res = await call('POST', '', validBody({
      employeeCode: 'A'.repeat(20), name: 'x'.repeat(100), phone: '1'.repeat(30), designation: 'd'.repeat(100), weeklyCapacity: 60,
    }));
    expect(res.status).toBe(201);
    expect((await call('POST', '', validBody({ employeeCode: 'a_b-1', weeklyCapacity: '37.5' }))).body).toMatchObject({ employeeCode: 'A_B-1', weeklyCapacity: 37.5 });
  });

  describe('validation', () => {
    it('reports every required field when the body is missing', async () => {
      const res = await call('POST');
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        message: 'Please correct the highlighted fields.',
        fieldErrors: {
          employeeCode: 'Employee ID is required.',
          name: 'Full name is required.',
          email: 'Work email is required.',
          department: 'Department is required.',
          designation: 'Designation is required.',
          workLocation: 'Work location is required.',
          systemRole: 'Select a valid role.',
          weeklyCapacity: 'Enter between 1 and 60 hours.',
          joinDate: 'Enter a valid date.',
          password: 'Set a temporary password for the new account.',
        },
      });
      expect(m.Department.exists).not.toHaveBeenCalled();
      expect(m.WorkLocation.findOne).not.toHaveBeenCalled();
      expect(m.EmployeeModel.create).not.toHaveBeenCalled();
    });

    it.each([
      ['employeeCode', '-AB', 'Use up to 20 letters, digits, "-" or "_".'],
      ['employeeCode', 'A'.repeat(21), 'Use up to 20 letters, digits, "-" or "_".'],
      ['employeeCode', 'EMP 01', 'Use up to 20 letters, digits, "-" or "_".'],
      ['name', 'x'.repeat(101), 'Use at most 100 characters.'],
      ['email', 'not-an-email', 'Enter a valid email address.'],
      ['email', `${'a'.repeat(250)}@x.io`, 'Enter a valid email address.'],
      ['phone', '1'.repeat(31), 'Use at most 30 characters.'],
      ['designation', 'd'.repeat(101), 'Use at most 100 characters.'],
      ['systemRole', 'superuser', 'Select a valid role.'],
      ['systemRole', ['admin'], 'Select a valid role.'],
      ['weeklyCapacity', 0, 'Enter between 1 and 60 hours.'],
      ['weeklyCapacity', 61, 'Enter between 1 and 60 hours.'],
      ['weeklyCapacity', 'abc', 'Enter between 1 and 60 hours.'],
      ['joinDate', '2026-02-30', 'Enter a valid date.'],
      ['joinDate', '01/12/2026', 'Enter a valid date.'],
      ['password', 'short', 'Use at least 8 characters.'],
      ['password', 'é'.repeat(37), 'Use at most 72 bytes.'],
      ['password', 12345678, 'Set a temporary password for the new account.'],
      ['password', '', 'Set a temporary password for the new account.'],
      ['department', 'Marketing', 'Select a department from the list.'],
      ['workLocation', 'Mars', 'Select a work location from the list.'],
      ['calendarId', 'not-a-uuid', 'Unknown calendar.'],
      ['calendarId', MISSING_ID, 'Unknown calendar.'],
      ['managerId', 'not-a-uuid', 'Select an active manager or administrator.'],
      ['managerId', EMP_ID, 'Select an active manager or administrator.'], // an associate (or inactive / other org)
    ])('rejects %s = %j', async (field, value, message) => {
      const res = await call('POST', '', validBody({ [field]: value }));
      expect(res.status).toBe(400);
      expect(res.body.fieldErrors).toEqual({ [field]: message });
      expect(m.EmployeeModel.create).not.toHaveBeenCalled();
    });

    it('does not query malformed calendar or manager ids', async () => {
      await call('POST', '', validBody({ calendarId: 'x', managerId: 'y' }));
      expect(m.Calendar.exists).not.toHaveBeenCalled();
      expect(m.EmployeeModel.exists).not.toHaveBeenCalled();
    });
  });

  describe('duplicates', () => {
    it('maps a duplicate email to a field error', async () => {
      m.EmployeeModel.create.mockRejectedValue(dupError('employees_email_key'));
      const res = await call('POST', '', validBody());
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ message: 'An employee with these details already exists.', fieldErrors: { email: 'This email address is already in use.' } });
    });

    it('maps a duplicate employee ID to a field error', async () => {
      m.EmployeeModel.create.mockRejectedValue(dupError('employees_employee_code_key'));
      const res = await call('POST', '', validBody());
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ message: 'An employee with these details already exists.', fieldErrors: { employeeCode: 'This employee ID already exists.' } });
    });

    it('passes other database errors through', async () => {
      m.EmployeeModel.create.mockRejectedValue(dupError('some_other_key'));
      expect((await call('POST', '', validBody())).status).toBe(500);
      m.EmployeeModel.create.mockRejectedValue(new Error('boom'));
      expect((await call('POST', '', validBody())).status).toBe(500);
    });
  });
});

// ======================================================================= PUT

describe('PUT /api/employees/:id', () => {
  const edit = (over: Record<string, unknown> = {}) => validBody({ employeeCode: 'EMP0011', name: 'Asha R', email: 'asha@acme.test', password: '', ...over });

  it.each([['manager', MANAGER], ['associate', ASSOCIATE]])('rejects a %s', async (_role, u) => {
    m.user = u;
    expect((await call('PUT', `/${EMP_ID}`, edit())).status).toBe(403);
  });

  it('returns 404 for a malformed id', async () => {
    expect((await call('PUT', '/nope', edit())).status).toBe(404);
    expect(m.lockDoc).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown employee', async () => {
    const res = await call('PUT', `/${MISSING_ID}`, edit());
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Employee not found.' });
  });

  it.each([{}, { password: '' }])('keeps the password and version during a profile edit with %j', async (passwordInput) => {
    const res = await call('PUT', `/${EMP_ID}`, edit({ ...passwordInput, sessionVersion: 42 }));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: EMP_ID, name: 'Asha R', employeeCode: 'EMP0011' });
    expect(res.body).not.toHaveProperty('passwordHash');
    expect(m.bcrypt.hash).not.toHaveBeenCalled();
    const [filter, update, options] = m.EmployeeModel.findOneAndUpdate.mock.calls[0]!;
    expect(filter).toEqual({ organisationId: ORG, _id: EMP_ID });
    expect(update.$set).not.toHaveProperty('passwordHash');
    expect(update.$set).not.toHaveProperty('password');
    expect(update.$set).not.toHaveProperty('sessionVersion');
    expect(update).not.toHaveProperty('$inc');
    expect(update.$set).toMatchObject({ name: 'Asha R', country: 'IN', calendarId: CAL_DEFAULT });
    expect(options).toEqual({ session: m.session, returnDocument: 'after', runValidators: true });
    expect(m.EmployeeModel.findOneAndUpdate.mock.results[0]!.value.select).toHaveBeenCalledWith('-passwordHash');
  });

  it('resets the password when a new one is given', async () => {
    const res = await call('PUT', `/${EMP_ID}`, edit({ password: 'new-password', sessionVersion: 42 }));
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty('passwordHash');
    expect(m.bcrypt.hash).toHaveBeenCalledWith('new-password', 12);
    expect(res.body).not.toHaveProperty('sessionVersion');
    expect(m.EmployeeModel.findOneAndUpdate).toHaveBeenCalledOnce();
    const [filter, update, options] = m.EmployeeModel.findOneAndUpdate.mock.calls[0]!;
    expect(filter).toEqual({ organisationId: ORG, _id: EMP_ID });
    expect(update.$set.passwordHash).toBe('hashed:new-password');
    expect(update.$set).not.toHaveProperty('sessionVersion');
    expect(update.$inc).toEqual({ sessionVersion: 1 });
    expect(options.session).toBe(m.session);
  });

  it('still validates a new password', async () => {
    const res = await call('PUT', `/${EMP_ID}`, edit({ password: 'short' }));
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({ password: 'Use at least 8 characters.' });
    expect(m.bcrypt.hash).not.toHaveBeenCalled();
    expect(m.EmployeeModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('returns an error when the atomic password reset write fails', async () => {
    const previous = m.employees[EMP_ID];
    m.EmployeeModel.findOneAndUpdate.mockImplementationOnce(() => { throw new Error('synthetic write failure'); });

    const res = await call('PUT', `/${EMP_ID}`, edit({ password: 'new-password' }));

    expect(res.status).toBe(500);
    expect(m.EmployeeModel.findOneAndUpdate).toHaveBeenCalledOnce();
    expect(m.employees[EMP_ID]).toBe(previous);
  });

  it('rejects making an employee their own manager', async () => {
    m.managers.push(MANAGER_ID);
    const res = await call('PUT', `/${MANAGER_ID}`, edit({ managerId: MANAGER_ID, systemRole: 'manager' }));
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toEqual({ managerId: 'An employee cannot report to themselves.' });
  });

  it('validates the body (no body → field errors, no password required)', async () => {
    const res = await call('PUT', `/${EMP_ID}`);
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).not.toHaveProperty('password');
    expect(res.body.fieldErrors).toHaveProperty('employeeCode', 'Employee ID is required.');
  });

  it('maps duplicate keys to field errors', async () => {
    m.EmployeeModel.findOneAndUpdate.mockImplementation(() => { throw dupError('employees_email_key'); });
    const res = await call('PUT', `/${EMP_ID}`, edit());
    expect(res.status).toBe(409);
    expect(res.body.fieldErrors).toEqual({ email: 'This email address is already in use.' });
  });

  describe('administrator safeguards', () => {
    const editAdmin = (over: Record<string, unknown> = {}) => edit({ employeeCode: 'EMP0001', managerId: '', systemRole: 'admin', ...over });

    it('stops an admin removing their own admin role', async () => {
      const res = await call('PUT', `/${ADMIN_ID}`, editAdmin({ systemRole: 'manager' }));
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ message: 'You cannot remove your own administrator role.', fieldErrors: { systemRole: 'You cannot remove your own administrator role.' } });
      expect(m.EmployeeModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('stops an admin deactivating their own account', async () => {
      const res = await call('PUT', `/${ADMIN_ID}`, editAdmin({ status: 'inactive' }));
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ message: 'You cannot deactivate your own account.', fieldErrors: { status: 'You cannot deactivate your own account.' } });
    });

    it('lets an admin edit their own details', async () => {
      expect((await call('PUT', `/${ADMIN_ID}`, editAdmin())).status).toBe(200);
      expect(m.lockDoc).toHaveBeenCalledTimes(1); // no "other admin" check: they stay an active admin
    });

    it.each([
      ['demoting', { systemRole: 'manager' }],
      ['deactivating', { status: 'inactive' }],
    ])('refuses %s the last active administrator', async (_what, over) => {
      m.employees[ADMIN2_ID] = row({ _id: ADMIN2_ID, systemRole: 'admin' });
      m.otherAdmin = null;
      const res = await call('PUT', `/${ADMIN2_ID}`, editAdmin(over));
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ message: 'The organisation must keep at least one active administrator.' });
      expect(m.EmployeeModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('allows demoting an admin while another active admin exists, locking that admin', async () => {
      m.employees[ADMIN2_ID] = row({ _id: ADMIN2_ID, systemRole: 'admin' });
      m.otherAdmin = row({ _id: ADMIN_ID, systemRole: 'admin' });
      const res = await call('PUT', `/${ADMIN2_ID}`, editAdmin({ systemRole: 'manager' }));
      expect(res.status).toBe(200);
      // The other admin is locked (written) inside the transaction, so two concurrent demotions of the
      // last two admins conflict instead of both committing (write skew).
      expect(m.lockDoc).toHaveBeenCalledWith(
        m.EmployeeModel,
        { organisationId: ORG, systemRole: 'admin', status: 'active', _id: { $ne: ADMIN2_ID } },
        m.session,
      );
      expect(m.EmployeeModel.countDocuments).not.toHaveBeenCalled();
    });

    it('does not run the admin check for an inactive admin or a non-admin', async () => {
      m.employees[ADMIN2_ID] = row({ _id: ADMIN2_ID, systemRole: 'admin', status: 'inactive' });
      m.otherAdmin = null;
      expect((await call('PUT', `/${ADMIN2_ID}`, editAdmin({ systemRole: 'manager', status: 'inactive' }))).status).toBe(200);
      expect((await call('PUT', `/${EMP_ID}`, edit({ status: 'inactive' }))).status).toBe(200);
      expect(m.lockDoc).toHaveBeenCalledTimes(2); // only the target documents
    });

    it('lets an admin promote someone to admin', async () => {
      const res = await call('PUT', `/${EMP_ID}`, edit({ systemRole: 'admin' }));
      expect(res.status).toBe(200);
      expect(res.body.systemRole).toBe('admin');
    });
  });
});

// ============================================================ PATCH status

describe('PATCH /api/employees/:id/status', () => {
  it('rejects non-admins', async () => {
    m.user = MANAGER;
    expect((await call('PATCH', `/${EMP_ID}/status`, { status: 'inactive' })).status).toBe(403);
  });

  it.each([undefined, {}, { status: 'deleted' }, { status: true }])('rejects an invalid status (%j)', async (body) => {
    const res = await call('PATCH', `/${EMP_ID}/status`, body);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'Status must be "active" or "inactive".' });
  });

  it('returns 404 for a malformed id', async () => {
    expect((await call('PATCH', '/nope/status', { status: 'inactive' })).status).toBe(404);
  });

  it('returns 404 for an unknown employee', async () => {
    const res = await call('PATCH', `/${MISSING_ID}/status`, { status: 'inactive' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Employee not found.' });
  });

  it('stops an admin deactivating themselves (before any lookup)', async () => {
    const res = await call('PATCH', `/${ADMIN_ID}/status`, { status: 'inactive' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'You cannot deactivate your own account.' });
    expect(m.lockDoc).not.toHaveBeenCalled();
  });

  it('lets an admin re-confirm their own active status', async () => {
    expect((await call('PATCH', `/${ADMIN_ID}/status`, { status: 'active' })).status).toBe(200);
  });

  it('deactivates and reactivates an employee', async () => {
    const off = await call('PATCH', `/${EMP_ID}/status`, { status: 'inactive' });
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ id: EMP_ID, status: 'inactive' });
    expect(off.body).not.toHaveProperty('passwordHash');
    expect(m.EmployeeModel.findOneAndUpdate).toHaveBeenCalledWith(
      { organisationId: ORG, _id: EMP_ID }, { $set: { status: 'inactive' } }, { session: m.session, returnDocument: 'after' },
    );
    expect(m.EmployeeModel.findOneAndUpdate.mock.results[0]!.value.select).toHaveBeenCalledWith('-passwordHash');
    expect((await call('PATCH', `/${EMP_ID}/status`, { status: 'active' })).body.status).toBe('active');
    expect(m.lockDoc).toHaveBeenCalledTimes(2); // no admin check for an associate
  });

  it('refuses to deactivate the last active administrator', async () => {
    m.employees[ADMIN2_ID] = row({ _id: ADMIN2_ID, systemRole: 'admin' });
    m.otherAdmin = null;
    const res = await call('PATCH', `/${ADMIN2_ID}/status`, { status: 'inactive' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ message: 'The organisation must keep at least one active administrator.' });
    expect(m.EmployeeModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('deactivates an admin when another active admin exists, locking that admin', async () => {
    m.employees[ADMIN2_ID] = row({ _id: ADMIN2_ID, systemRole: 'admin' });
    const res = await call('PATCH', `/${ADMIN2_ID}/status`, { status: 'inactive' });
    expect(res.status).toBe(200);
    expect(m.lockDoc).toHaveBeenCalledWith(
      m.EmployeeModel,
      { organisationId: ORG, systemRole: 'admin', status: 'active', _id: { $ne: ADMIN2_ID } },
      m.session,
    );
  });

  it('skips the admin check when reactivating or for an already inactive admin', async () => {
    m.employees[ADMIN2_ID] = row({ _id: ADMIN2_ID, systemRole: 'admin', status: 'inactive' });
    m.otherAdmin = null;
    expect((await call('PATCH', `/${ADMIN2_ID}/status`, { status: 'active' })).status).toBe(200);
    expect((await call('PATCH', `/${ADMIN2_ID}/status`, { status: 'inactive' })).status).toBe(200);
    expect(m.lockDoc).toHaveBeenCalledTimes(2);
  });
});
