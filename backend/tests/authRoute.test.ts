/**
 * Route tests for src/routes/auth.ts. The real router runs on an in-memory Express app; the database
 * models, transactions, token helpers, Keka SSO calls, config and bcrypt are mocked, so no MongoDB
 * connection or real password hashing is needed.
 */
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import jwt from 'jsonwebtoken';
import express, { type NextFunction, type Request, type Response } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ------------------------------------------------------------------ fixtures

const EMP_ID = '00000000-0000-4000-8000-000000000011';
const ORG_ID = '00000000-0000-4000-8000-0000000000aa';
const APP_URL = 'http://app.test';

const employeeRow = (over: Record<string, unknown> = {}) => ({
  _id: EMP_ID,
  organisationId: ORG_ID,
  employeeCode: 'EMP0002',
  name: 'Asha Rao',
  email: 'asha@acme.test',
  passwordHash: 'hashed:correct-password',
  sessionVersion: 3,
  systemRole: 'associate',
  status: 'active',
  weeklyCapacity: 40,
  joinDate: '2026-01-05',
  ...over,
});

const publicUser = (over: Record<string, unknown> = {}) => ({
  id: EMP_ID, employeeCode: 'EMP0002', name: 'Asha Rao', email: 'asha@acme.test', phone: '', department: '',
  designation: '', workLocation: '', country: 'US', calendarId: '', managerId: null, systemRole: 'associate',
  status: 'active', weeklyCapacity: 40, joinDate: '2026-01-05', ...over,
});

const LMS_SECRET = 'lms-sso-secret-for-tests-0123456789abcdef';
const JWT_SECRET = 'timesheet-session-secret-for-auth-route-tests';
const handoffToken = (sessionVersion: number, subject = EMP_ID) => jwt.sign({ sessionVersion }, JWT_SECRET, {
  algorithm: 'HS256', issuer: 'timesheet-api', subject, jwtid: 'test-handoff', expiresIn: '8h',
});
const sha = (code: string) => createHash('sha256').update(code).digest('base64url');

// ------------------------------------------------------------------ mocks

const m = vi.hoisted(() => ({
  config: {
    publicUrls: { api: 'http://api.test', app: 'http://app.test' }, lms: { ssoSecret: '' },
    jwt: { secret: 'timesheet-session-secret-for-auth-route-tests' },
  },
  session: { id: 'fake-session' },
  user: null as null | Record<string, unknown>,
  bcrypt: {
    hashSync: vi.fn((pw: string) => `hashed:${pw}`),
    hash: vi.fn(async (pw: string) => `hashed:${pw}`),
    compare: vi.fn(async (pw: string, hash: string) => hash === `hashed:${pw}`),
  },
  signToken: vi.fn(),
  revokeToken: vi.fn(),
  kekaSsoReady: vi.fn(),
  kekaAuthorizeUrl: vi.fn(),
  kekaVerifiedEmail: vi.fn(),
  EmployeeModel: { findOne: vi.fn(), findById: vi.fn(), updateOne: vi.fn(), create: vi.fn() },
  Organisation: { exists: vi.fn(), create: vi.fn() },
  SystemFlag: { create: vi.fn() },
  KekaSignInCode: { create: vi.fn(), findOneAndDelete: vi.fn() },
}));

vi.mock('bcrypt', () => ({ default: m.bcrypt }));
vi.mock('../src/config.js', () => ({ config: m.config }));

vi.mock('../src/keka.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/keka.js')>()),
  kekaSsoReady: m.kekaSsoReady,
  kekaAuthorizeUrl: m.kekaAuthorizeUrl,
  kekaVerifiedEmail: m.kekaVerifiedEmail,
}));

vi.mock('../src/mongo.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/mongo.js')>()),
  withTransaction: (fn: (s: unknown) => Promise<unknown>) => fn(m.session),
}));

vi.mock('../src/auth.js', async (importOriginal) => {
  const { assertHandoffSession } = await importOriginal<typeof import('../src/auth.js')>();
  const { HttpError } = await import('../src/http.js');
  return {
    assertHandoffSession,
    requireAuth: (_req: Request, res: Response, next: NextFunction) => {
      if (!m.user) throw new HttpError(401, 'Please sign in to continue.');
      res.locals.user = m.user;
      next();
    },
    currentUser: (res: Response) => res.locals.user,
    signToken: m.signToken,
    revokeToken: m.revokeToken,
  };
});

vi.mock('../src/models/employee.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/employee.js')>()),
  EmployeeModel: m.EmployeeModel,
}));
vi.mock('../src/models/organisation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/organisation.js')>()),
  Organisation: m.Organisation,
  SystemFlag: m.SystemFlag,
}));
vi.mock('../src/models/requests.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/requests.js')>()),
  KekaSignInCode: m.KekaSignInCode,
}));

const { HttpError } = await import('../src/http.js');
const { KekaSignInError } = await import('../src/keka.js');
const { authRouter, BCRYPT_ROUNDS } = await import('../src/routes/auth.js');

/** A chainable, awaitable stand-in for a Mongoose query that resolves to `value`. */
function query<T>(value: T) {
  const chain = {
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
  app.use('/api/auth', authRouter);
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
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/auth`;
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterAll(async () => {
  vi.useRealTimers();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    method,
    redirect: 'manual',
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: unknown = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: json as any, headers: res.headers };
}

/** Query parameters of a redirect's Location header. */
const redirectQuery = (headers: Headers) => Object.fromEntries(new URL(headers.get('location')!).searchParams);

beforeEach(() => {
  vi.clearAllMocks();
  vi.setSystemTime(new Date('2026-12-10T09:00:00Z'));
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  m.config.publicUrls.api = 'http://api.test';
  m.config.lms.ssoSecret = LMS_SECRET;
  m.user = null;

  m.signToken.mockImplementation((id: string, remember: boolean) => ({ token: `token-${id}-${remember}`, expiresAt: '2026-12-11T09:00:00.000Z' }));
  m.revokeToken.mockResolvedValue(undefined);
  m.kekaSsoReady.mockReturnValue(true);
  m.kekaAuthorizeUrl.mockImplementation((state: string, nonce: string) => `https://keka.test/authorize?state=${state}&nonce=${nonce}`);
  m.kekaVerifiedEmail.mockResolvedValue('asha@acme.test');

  m.EmployeeModel.findOne.mockImplementation(() => query(employeeRow()));
  m.EmployeeModel.findById.mockImplementation(() => query(employeeRow()));
  m.EmployeeModel.updateOne.mockResolvedValue({ modifiedCount: 1 });
  m.EmployeeModel.create.mockImplementation(async ([doc]: Array<Record<string, unknown>>) => [
    { toObject: () => ({ _id: EMP_ID, status: 'active', weeklyCapacity: 40, joinDate: '2026-12-10', ...doc }) },
  ]);
  m.Organisation.exists.mockImplementation(() => query(null));
  m.Organisation.create.mockImplementation(async ([doc]: Array<Record<string, unknown>>) => [{ _id: ORG_ID, ...doc }]);
  m.SystemFlag.create.mockResolvedValue([{ _id: 'setup' }]);
  m.KekaSignInCode.create.mockResolvedValue({});
  m.KekaSignInCode.findOneAndDelete.mockImplementation(() =>
    query({ employeeId: EMP_ID, token: handoffToken(3), tokenExpiresAt: '2026-12-11T09:00:00.000Z' }));
});

// ============================================================ setup-status

describe('GET /api/auth/setup-status', () => {
  it('reports that setup is needed when no organisation exists', async () => {
    const res = await call('GET', '/setup-status');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ needsSetup: true, kekaSignIn: true });
    expect(m.Organisation.exists).toHaveBeenCalledWith({});
  });

  it('reports that setup is done and Keka is not configured', async () => {
    m.Organisation.exists.mockImplementation(() => query({ _id: ORG_ID }));
    m.kekaSsoReady.mockReturnValue(false);
    expect((await call('GET', '/setup-status')).body).toEqual({ needsSetup: false, kekaSignIn: false });
  });
});

// =================================================================== setup

describe('POST /api/auth/setup', () => {
  const body = (over: Record<string, unknown> = {}) => ({
    organisationName: 'Acme Ltd', name: 'Admin User', email: 'Admin@Acme.test', password: 'supersecret', ...over,
  });

  it('creates the organisation and first administrator, then signs them in', async () => {
    const res = await call('POST', '/setup', body({ organisationName: '  Acme Ltd  ' }));
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      token: `token-${EMP_ID}-false`,
      expiresAt: '2026-12-11T09:00:00.000Z',
      user: expect.objectContaining({ id: EMP_ID, name: 'Admin User', email: 'admin@acme.test', systemRole: 'admin', designation: 'Administrator' }),
      organisation: { id: ORG_ID, name: 'Acme Ltd' },
    });
    expect(res.body.user).not.toHaveProperty('passwordHash');
    expect(m.bcrypt.hash).toHaveBeenCalledWith('supersecret', BCRYPT_ROUNDS);
    expect(m.SystemFlag.create).toHaveBeenCalledWith([{ _id: 'setup' }], { session: m.session });
    expect(m.Organisation.create).toHaveBeenCalledWith([{ name: 'Acme Ltd' }], { session: m.session });
    expect(m.EmployeeModel.create).toHaveBeenCalledWith(
      [{
        organisationId: ORG_ID, employeeCode: 'EMP0001', name: 'Admin User', email: 'admin@acme.test',
        passwordHash: 'hashed:supersecret', designation: 'Administrator', systemRole: 'admin', lastLoginAt: expect.any(Date),
      }],
      { session: m.session },
    );
    expect(m.signToken).toHaveBeenCalledWith(EMP_ID, false, undefined);
  });

  it('refuses once an organisation already exists', async () => {
    m.Organisation.exists.mockImplementation(() => query({ _id: ORG_ID }));
    const res = await call('POST', '/setup', body());
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ message: 'Setup has already been completed. Please sign in.' });
    expect(m.SystemFlag.create).not.toHaveBeenCalled();
    expect(m.Organisation.create).not.toHaveBeenCalled();
    expect(m.EmployeeModel.create).not.toHaveBeenCalled();
    expect(m.signToken).not.toHaveBeenCalled();
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it.todo('F01: only an approved operator can initialize a fresh installation');

  describe('validation', () => {
    it('reports every missing field (no body)', async () => {
      const res = await call('POST', '/setup');
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        message: 'Please correct the highlighted fields.',
        fieldErrors: {
          organisationName: 'Organisation name is required.',
          name: 'Full name is required.',
          email: 'Work email is required.',
          password: 'Password is required.',
        },
      });
      expect(m.bcrypt.hash).not.toHaveBeenCalled();
    });

    it.each([
      ['organisationName', 'A', 'Use between 2 and 150 characters.'],
      ['organisationName', 'x'.repeat(151), 'Use between 2 and 150 characters.'],
      ['name', 'B', 'Use between 2 and 100 characters.'],
      ['name', 'x'.repeat(101), 'Use between 2 and 100 characters.'],
      ['email', 'not-an-email', 'Enter a valid email address.'],
      ['email', `${'a'.repeat(250)}@x.io`, 'Enter a valid email address.'],
      ['password', 'short', 'Use at least 8 characters.'],
      ['password', 'é'.repeat(37), 'Use at most 72 bytes.'],
      ['password', 12345678, 'Password is required.'],
    ])('rejects %s = %j', async (field, value, message) => {
      const res = await call('POST', '/setup', body({ [field]: value }));
      expect(res.status).toBe(400);
      expect(res.body.fieldErrors).toEqual({ [field]: message });
    });

    it('accepts the boundary lengths', async () => {
      expect((await call('POST', '/setup', body({ organisationName: 'AB', name: 'x'.repeat(100) }))).status).toBe(201);
      expect((await call('POST', '/setup', body({ organisationName: 'x'.repeat(150), name: 'Jo' }))).status).toBe(201);
    });
  });

  describe('duplicate keys (concurrent or repeated setup)', () => {
    const dup = (index: string) => Object.assign(new Error(`E11000 duplicate key error collection: x index: ${index} dup key`), { code: 11000 });

    it('maps a duplicate email to a field error', async () => {
      m.EmployeeModel.create.mockRejectedValue(dup('employees_email_key'));
      const res = await call('POST', '/setup', body());
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ message: 'An account with this email already exists.', fieldErrors: { email: 'This email is already registered.' } });
    });

    it('maps a duplicate organisation name to a field error', async () => {
      m.Organisation.create.mockRejectedValue(dup('organisations_name_key'));
      const res = await call('POST', '/setup', body());
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ message: 'This organisation is already registered.', fieldErrors: { organisationName: 'This organisation is already registered.' } });
    });

    it('treats a duplicate setup marker as "already completed"', async () => {
      m.SystemFlag.create.mockRejectedValue(dup('_id_'));
      const res = await call('POST', '/setup', body());
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ message: 'Setup has already been completed. Please sign in.' });
    });

    it('passes other errors through as a server error', async () => {
      m.SystemFlag.create.mockRejectedValue(new Error('boom'));
      expect((await call('POST', '/setup', body())).status).toBe(500);
    });
  });
});

// =================================================================== login

describe('POST /api/auth/login', () => {
  let n = 0;
  /** A unique email per test, so the in-memory lockout counters never leak between tests. */
  const freshEmail = () => `user${++n}@acme.test`;
  const login = (email: string, password = 'correct-password', extra: Record<string, unknown> = {}) =>
    call('POST', '/login', { email, password, ...extra });

  it('signs in with the correct password', async () => {
    const res = await login('asha@acme.test');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ token: `token-${EMP_ID}-false`, expiresAt: '2026-12-11T09:00:00.000Z', user: publicUser() });
    expect(m.EmployeeModel.updateOne).toHaveBeenCalledWith({ _id: EMP_ID }, { $set: { lastLoginAt: expect.any(Date) } }, { timestamps: false });
  });

  it('matches the email case-insensitively and trims it', async () => {
    await login('  ASHA@Acme.TEST ');
    expect(m.EmployeeModel.findOne).toHaveBeenCalledWith({ email: 'asha@acme.test' });
  });

  it('issues a long-lived token only when rememberMe is exactly true', async () => {
    await login(freshEmail(), 'correct-password', { rememberMe: true });
    expect(m.signToken).toHaveBeenLastCalledWith(EMP_ID, true, 3);
    await login(freshEmail(), 'correct-password', { rememberMe: 'true' });
    expect(m.signToken).toHaveBeenLastCalledWith(EMP_ID, false, 3);
  });

  it('signs with the same employee snapshot that supplied the password hash', async () => {
    const authenticatedRow = employeeRow();
    m.EmployeeModel.findOne.mockImplementationOnce(() => query(authenticatedRow));
    m.EmployeeModel.updateOne.mockImplementationOnce(async () => {
      // A concurrent reset changes subsequent reads, but the old password was checked against version 3.
      m.EmployeeModel.findOne.mockImplementation(() => query(employeeRow({ sessionVersion: 4 })));
      return { modifiedCount: 1 };
    });

    const res = await call('POST', '/login', { email: authenticatedRow.email, password: 'correct-password' });
    expect(res.status).toBe(200);
    expect(m.EmployeeModel.findOne).toHaveBeenCalledOnce();
    expect(m.signToken).toHaveBeenCalledWith(EMP_ID, false, 3);
  });

  it('validates the email and password', async () => {
    expect((await call('POST', '/login')).body.fieldErrors).toEqual({ email: 'Work email is required.', password: 'Password is required.' });
    expect((await call('POST', '/login', { email: 'nope', password: 12345678 })).body.fieldErrors)
      .toEqual({ email: 'Enter a valid email address.', password: 'Password is required.' });
    expect(m.EmployeeModel.findOne).not.toHaveBeenCalled();
  });

  it('rejects a wrong password with a generic message', async () => {
    const res = await login(freshEmail(), 'wrong-password');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ message: 'Invalid email or password.' });
    expect(m.signToken).not.toHaveBeenCalled();
  });

  it('rejects an unknown email the same way, still running bcrypt against a dummy hash', async () => {
    m.EmployeeModel.findOne.mockImplementation(() => query(null));
    const res = await login(freshEmail());
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ message: 'Invalid email or password.' });
    expect(m.bcrypt.compare).toHaveBeenCalledWith('correct-password', 'hashed:timing-equaliser-not-a-password');
  });

  it('reveals an inactive account only after the correct password', async () => {
    m.EmployeeModel.findOne.mockImplementation(() => query(employeeRow({ status: 'inactive' })));
    expect((await login(freshEmail(), 'wrong-password')).status).toBe(401);
    const res = await login(freshEmail());
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('Your account is inactive. Contact your administrator.');
    expect(m.EmployeeModel.updateOne).not.toHaveBeenCalled();
  });

  describe('lockout after repeated failures', () => {
    it('locks the account for 15 minutes after 5 failed attempts', async () => {
      const email = freshEmail();
      for (let i = 0; i < 5; i++) expect((await login(email, 'wrong')).status).toBe(401);
      const res = await login(email); // even the correct password is refused while locked
      expect(res.status).toBe(429);
      expect(res.body.message).toBe('Too many failed sign-in attempts. Try again in 15 minutes.');
      expect(m.EmployeeModel.findOne).toHaveBeenCalledTimes(5);
    });

    it('counts down the remaining minutes, using the singular for one minute', async () => {
      const email = freshEmail();
      for (let i = 0; i < 5; i++) await login(email, 'wrong');
      vi.setSystemTime(new Date(Date.now() + 10 * 60_000));
      expect((await login(email)).body.message).toBe('Too many failed sign-in attempts. Try again in 5 minutes.');
      vi.setSystemTime(new Date(Date.now() + 4 * 60_000 + 30_000));
      expect((await login(email)).body.message).toBe('Too many failed sign-in attempts. Try again in 1 minute.');
    });

    it('unlocks once the lockout window has passed', async () => {
      const email = freshEmail();
      for (let i = 0; i < 5; i++) await login(email, 'wrong');
      vi.setSystemTime(new Date(Date.now() + 15 * 60_000 + 1));
      expect((await login(email)).status).toBe(200);
    });

    it('starts a fresh window after the old one expires', async () => {
      const email = freshEmail();
      for (let i = 0; i < 4; i++) await login(email, 'wrong');
      vi.setSystemTime(new Date(Date.now() + 16 * 60_000));
      for (let i = 0; i < 4; i++) expect((await login(email, 'wrong')).status).toBe(401);
      expect((await login(email, 'wrong')).status).toBe(401); // 5th failure of the new window
      expect((await login(email)).status).toBe(429);
    });

    it('resets the count after a successful sign-in', async () => {
      const email = freshEmail();
      for (let i = 0; i < 4; i++) await login(email, 'wrong');
      expect((await login(email)).status).toBe(200);
      for (let i = 0; i < 5; i++) expect((await login(email, 'wrong')).status).toBe(401);
      expect((await login(email)).status).toBe(429);
    });

    it('tracks each email separately', async () => {
      const locked = freshEmail();
      for (let i = 0; i < 5; i++) await login(locked, 'wrong');
      expect((await login(locked)).status).toBe(429);
      expect((await login(freshEmail())).status).toBe(200);
    });

    it('cannot be bypassed by sending many attempts in parallel', async () => {
      const email = freshEmail();
      const results = await Promise.all(Array.from({ length: 12 }, () => login(email, 'wrong')));
      const statuses = results.map((r) => r.status);
      expect(statuses.filter((s) => s === 401)).toHaveLength(5);
      expect(statuses.filter((s) => s === 429)).toHaveLength(7);
      expect(m.bcrypt.compare).toHaveBeenCalledTimes(5);
    });
  });
});

// ====================================================================== me

describe('GET /api/auth/me', () => {
  it('requires authentication', async () => {
    expect((await call('GET', '/me')).status).toBe(401);
  });

  it.each(['admin', 'manager', 'associate'])(
    'preserves the signed-in %s profile, including phone and join date, without the organisation id',
    async (systemRole) => {
      const self = publicUser({ systemRole, phone: '+1 202-555-0147', joinDate: '2026-01-05' });
      m.user = { ...self, organisationId: ORG_ID };
      const res = await call('GET', '/me');
      expect(res.status).toBe(200);
      expect(res.body).toEqual(self);
    },
  );
});

// ================================================================== logout

describe('POST /api/auth/logout', () => {
  it('revokes the token and returns 204', async () => {
    const res = await call('POST', '/logout', undefined, { authorization: 'Bearer abc' });
    expect(res.status).toBe(204);
    expect(m.revokeToken).toHaveBeenCalledTimes(1);
    expect((m.revokeToken.mock.calls[0]![0] as Request).headers.authorization).toBe('Bearer abc');
  });
});

// ============================================================ Keka: start

describe('GET /api/auth/keka/start', () => {
  it('sends the user back to the login page when Keka is not configured', async () => {
    m.kekaSsoReady.mockReturnValue(false);
    const res = await call('GET', '/keka/start');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`${APP_URL}/?signin_error=keka-not-configured`);
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('sets a state cookie and redirects to Keka with the same state', async () => {
    const res = await call('GET', '/keka/start');
    expect(res.status).toBe(302);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const cookie = res.headers.get('set-cookie')!;
    const state = /^ts_keka_state=([^;]+);/.exec(cookie)![1]!;
    expect(state).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(cookie).toBe(`ts_keka_state=${state}; Path=/api/auth/keka; HttpOnly; SameSite=Lax; Max-Age=600`);
    expect(m.kekaAuthorizeUrl).toHaveBeenCalledWith(state, expect.stringMatching(/^[A-Za-z0-9_-]{32}$/));
    expect(res.headers.get('location')).toBe(`https://keka.test/authorize?state=${state}&nonce=${m.kekaAuthorizeUrl.mock.calls[0]![1]}`);
  });

  it('marks the cookie Secure when the API is served over https', async () => {
    m.config.publicUrls.api = 'https://api.test';
    expect((await call('GET', '/keka/start')).headers.get('set-cookie')).toMatch(/; Secure$/);
  });
});

// ========================================================= Keka: callback

describe('GET /api/auth/keka/callback', () => {
  const STATE = 'abcdefghijklmnopqrstuvwxyz012345';
  const callback = (q: string, cookie: string | null = `ts_keka_state=${STATE}`) =>
    call('GET', `/keka/callback?${q}`, undefined, cookie ? { cookie } : {});

  it('signs the employee in and redirects with a one-time code', async () => {
    const res = await callback(`state=${STATE}&code=keka-auth-code`);
    expect(res.status).toBe(302);
    expect(res.headers.get('set-cookie')).toBe('ts_keka_state=; Path=/api/auth/keka; HttpOnly; SameSite=Lax; Max-Age=0');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const { keka_code: code } = redirectQuery(res.headers);
    expect(res.headers.get('location')!.startsWith(`${APP_URL}/?keka_code=`)).toBe(true);
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);

    expect(m.kekaVerifiedEmail).toHaveBeenCalledWith('keka-auth-code');
    expect(m.EmployeeModel.findOne).toHaveBeenCalledWith({ email: 'asha@acme.test' });
    expect(m.EmployeeModel.updateOne).toHaveBeenCalledWith({ _id: EMP_ID }, { $set: { lastLoginAt: expect.any(Date) } }, { timestamps: false });
    expect(m.signToken).toHaveBeenCalledWith(EMP_ID, false, 3);
    // Only a hash of the code is stored, and it expires after one minute.
    expect(m.KekaSignInCode.create).toHaveBeenCalledWith({
      _id: sha(code!), employeeId: EMP_ID, token: `token-${EMP_ID}-false`,
      tokenExpiresAt: '2026-12-11T09:00:00.000Z', expiresAt: new Date('2026-12-10T09:01:00Z'),
    });
  });

  it('finds the state cookie among other cookies, even with "=" in its value', async () => {
    const res = await callback('state=a%3Db&code=c', 'theme=dark; ts_keka_state=a=b; other=1');
    expect(redirectQuery(res.headers)).toHaveProperty('keka_code');
  });

  it('passes an empty code to Keka when none is given', async () => {
    await callback(`state=${STATE}`);
    expect(m.kekaVerifiedEmail).toHaveBeenCalledWith('');
  });

  it.each([
    ['the user cancelled at Keka', `error=access_denied&state=${STATE}`, `ts_keka_state=${STATE}`, 'keka-cancelled'],
    ['there is no state cookie', `state=${STATE}&code=c`, null, 'keka-expired'],
    ['the state cookie is empty', 'state=&code=c', 'ts_keka_state=', 'keka-expired'],
    ['the state is missing', 'code=c', `ts_keka_state=${STATE}`, 'keka-expired'],
    ['the state differs (same length)', `state=${STATE.replace('a', 'z')}&code=c`, `ts_keka_state=${STATE}`, 'keka-expired'],
    ['the state differs (other length)', 'state=short&code=c', `ts_keka_state=${STATE}`, 'keka-expired'],
    // Same character count as the cookie but more bytes: used to crash timingSafeEqual → "keka-failed".
    ['the state has non-ASCII characters', `state=${encodeURIComponent('é'.repeat(STATE.length))}&code=c`, `ts_keka_state=${STATE}`, 'keka-expired'],
  ])('redirects with an error when %s', async (_why, q, cookie, error) => {
    const res = await callback(q, cookie);
    expect(res.status).toBe(302);
    expect(redirectQuery(res.headers)).toEqual({ signin_error: error });
    expect(m.signToken).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it('passes through Keka sign-in errors from the token exchange', async () => {
    m.kekaVerifiedEmail.mockRejectedValue(new KekaSignInError('keka-other-company'));
    expect(redirectQuery((await callback(`state=${STATE}&code=c`)).headers)).toEqual({ signin_error: 'keka-other-company' });
    expect(console.error).not.toHaveBeenCalled();
  });

  it('rejects an email with no timesheet account', async () => {
    m.EmployeeModel.findOne.mockImplementation(() => query(null));
    expect(redirectQuery((await callback(`state=${STATE}&code=c`)).headers)).toEqual({ signin_error: 'keka-not-employee' });
  });

  it('rejects an inactive employee', async () => {
    m.EmployeeModel.findOne.mockImplementation(() => query(employeeRow({ status: 'inactive' })));
    expect(redirectQuery((await callback(`state=${STATE}&code=c`)).headers)).toEqual({ signin_error: 'keka-inactive' });
    expect(m.EmployeeModel.updateOne).not.toHaveBeenCalled();
  });

  it('logs unexpected errors and reports a generic failure', async () => {
    m.KekaSignInCode.create.mockRejectedValue(new Error('db down'));
    expect(redirectQuery((await callback(`state=${STATE}&code=c`)).headers)).toEqual({ signin_error: 'keka-failed' });
    expect(console.error).toHaveBeenCalledWith('[auth] Keka sign-in failed:', expect.any(Error));
  });
});

// ========================================================= Keka: exchange

describe('POST /api/auth/keka/exchange', () => {
  const EXPIRED = { message: 'Your Keka sign-in has expired. Please sign in again.' };

  it('exchanges a valid code for the token and user (consuming it)', async () => {
    const res = await call('POST', '/keka/exchange', { code: '  one-time-code ' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ token: handoffToken(3), expiresAt: '2026-12-11T09:00:00.000Z', user: publicUser() });
    expect(m.KekaSignInCode.findOneAndDelete).toHaveBeenCalledWith({ _id: sha('one-time-code'), expiresAt: { $gt: new Date('2026-12-10T09:00:00Z') } });
    expect(m.EmployeeModel.findById).toHaveBeenCalledWith(EMP_ID);
  });

  it('rejects a missing code without querying', async () => {
    for (const body of [undefined, {}, { code: '   ' }, { code: 123 }]) {
      const res = await call('POST', '/keka/exchange', body);
      expect(res.status).toBe(401);
      expect(res.body).toEqual(EXPIRED);
    }
    expect(m.KekaSignInCode.findOneAndDelete).not.toHaveBeenCalled();
  });

  it('rejects an unknown, used or expired code', async () => {
    m.KekaSignInCode.findOneAndDelete.mockImplementation(() => query(null));
    const res = await call('POST', '/keka/exchange', { code: 'used' });
    expect(res.status).toBe(401);
    expect(res.body).toEqual(EXPIRED);
  });

  it('rejects a code whose employee no longer exists', async () => {
    m.EmployeeModel.findById.mockImplementation(() => query(null));
    const res = await call('POST', '/keka/exchange', { code: 'c' });
    expect(res.status).toBe(401);
    expect(res.body).toEqual(EXPIRED);
  });

  it('rejects an employee deactivated since the callback', async () => {
    m.EmployeeModel.findById.mockImplementation(() => query(employeeRow({ status: 'inactive' })));
    const res = await call('POST', '/keka/exchange', { code: 'c' });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ message: 'Your account is inactive. Contact your administrator.' });
  });

  it('rejects a pending handoff after the employee session version advances', async () => {
    m.EmployeeModel.findById.mockImplementation(() => query(employeeRow({ sessionVersion: 4 })));
    const res = await call('POST', '/keka/exchange', { code: 'one-time-code' });
    expect(res.status).toBe(401);
    expect(res.body).not.toHaveProperty('token');
    expect(m.KekaSignInCode.findOneAndDelete).toHaveBeenCalledOnce();
  });

  it('rejects a stored handoff token for another employee', async () => {
    m.KekaSignInCode.findOneAndDelete.mockImplementation(() =>
      query({ employeeId: EMP_ID, token: handoffToken(3, 'different-employee') }));
    const res = await call('POST', '/keka/exchange', { code: 'one-time-code' });
    expect(res.status).toBe(401);
    expect(res.body).not.toHaveProperty('token');
  });
});

describe('GET /api/auth/lms/callback', () => {
  const ticket = (claims: Record<string, unknown> = {}, opts: jwt.SignOptions = {}, secret = LMS_SECRET) =>
    jwt.sign({ email: 'Asha@Acme.test', ...claims }, secret, {
      algorithm: 'HS256', issuer: 'shimentox-lms', audience: 'timesheet-api', jwtid: 'ticket-1', expiresIn: 60, ...opts,
    });
  const callback = (t: string) => call('GET', `/lms/callback?ticket=${encodeURIComponent(t)}`);

  it('signs the LMS user in to the timesheet with a one-time code', async () => {
    const res = await callback(ticket());
    expect(res.status).toBe(302);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const { keka_code: code } = redirectQuery(res.headers);
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(m.EmployeeModel.findOne).toHaveBeenCalledWith({ email: 'asha@acme.test' });
    expect(m.signToken).toHaveBeenCalledWith(EMP_ID, false, 3);
    // The ticket is recorded (single use) under a key /keka/exchange can never look up, then the code is stored.
    expect(m.KekaSignInCode.create).toHaveBeenNthCalledWith(1, expect.objectContaining({ _id: `lms-ticket:${sha('ticket-1')}`, token: 'used' }));
    expect(m.KekaSignInCode.create).toHaveBeenNthCalledWith(2, {
      _id: sha(code!), employeeId: EMP_ID, token: `token-${EMP_ID}-false`,
      tokenExpiresAt: '2026-12-11T09:00:00.000Z', expiresAt: new Date('2026-12-10T09:01:00Z'),
    });
  });

  it('refuses a ticket that was already used', async () => {
    m.KekaSignInCode.create.mockRejectedValueOnce(Object.assign(new Error('E11000 duplicate key error index: _id_'), { code: 11000 }));
    const res = await callback(ticket());
    expect(redirectQuery(res.headers)).toEqual({ signin_error: 'lms-expired' });
    expect(m.KekaSignInCode.create).toHaveBeenCalledTimes(1);
  });

  it('reports an unexpected ticket-store failure without issuing a handoff code', async () => {
    m.KekaSignInCode.create.mockRejectedValueOnce(new Error('synthetic write failure'));
    const res = await callback(ticket());
    expect(redirectQuery(res.headers)).toEqual({ signin_error: 'lms-failed' });
    expect(m.KekaSignInCode.create).toHaveBeenCalledOnce();
  });

  it('requires a ticket in the callback URL', async () => {
    const res = await call('GET', '/lms/callback');
    expect(redirectQuery(res.headers)).toEqual({ signin_error: 'lms-expired' });
    expect(m.signToken).not.toHaveBeenCalled();
  });

  it.each([
    ['the signature is wrong', () => ticket({}, {}, 'another-secret-another-secret-another'), 'lms-expired'],
    ['it has expired', () => ticket({}, { expiresIn: -120 }), 'lms-expired'],
    ['it is for another audience', () => ticket({}, { audience: 'shimentox-lms' }), 'lms-expired'],
    ['it is from another issuer', () => ticket({}, { issuer: 'timesheet-api' }), 'lms-expired'],
    ['it has no email', () => ticket({ email: '' }), 'lms-expired'],
    ['its email claim is not a string', () => ticket({ email: 123 }), 'lms-expired'],
    ['it is not a JWT', () => 'nonsense', 'lms-expired'],
  ])('redirects with an error when %s', async (_why, make, error) => {
    const res = await callback(make());
    expect(redirectQuery(res.headers)).toEqual({ signin_error: error });
    expect(m.signToken).not.toHaveBeenCalled();
  });

  it('refuses an LMS user with no timesheet account, and an inactive employee', async () => {
    m.EmployeeModel.findOne.mockImplementationOnce(() => query(null));
    expect(redirectQuery((await callback(ticket())).headers)).toEqual({ signin_error: 'lms-not-employee' });
    m.EmployeeModel.findOne.mockImplementationOnce(() => query(employeeRow({ status: 'inactive' })));
    expect(redirectQuery((await callback(ticket({}, { jwtid: 'ticket-2' }))).headers)).toEqual({ signin_error: 'keka-inactive' });
    expect(m.signToken).not.toHaveBeenCalled();
  });

  it('reports single sign-on as not set up without LMS_SSO_SECRET', async () => {
    m.config.lms.ssoSecret = '';
    expect(redirectQuery((await callback(ticket())).headers)).toEqual({ signin_error: 'lms-not-configured' });
  });
});
