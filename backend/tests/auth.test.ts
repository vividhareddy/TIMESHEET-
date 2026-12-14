import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { currentUser, requireAuth, requireRole, revokeToken, signToken } from '../src/auth.js';
import { EMAIL_RE, passwordProblem } from '../src/http.js';

const stores = vi.hoisted(() => ({
  employees: { findById: vi.fn() },
  revoked: { exists: vi.fn(), updateOne: vi.fn() },
}));

vi.mock('../src/config.js', () => ({
  config: { jwt: { secret: 'synthetic-vitest-secret-for-auth-tests-only', expiresIn: '8h', rememberExpiresIn: '7d' } },
}));
vi.mock('../src/models/employee.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/models/employee.js')>(),
  EmployeeModel: stores.employees,
}));
vi.mock('../src/models/requests.js', () => ({ RevokedToken: stores.revoked }));

describe('signToken', () => {
  it('signs a token carrying the employee id as subject', () => {
    const employeeId = randomUUID();
    const { token } = signToken(employeeId, false, 3);
    const claims = jwt.verify(token, config.jwt.secret, { algorithms: ['HS256'], issuer: 'timesheet-api' }) as jwt.JwtPayload;
    expect(claims.sub).toBe(employeeId);
    expect(claims.sessionVersion).toBe(3);
    expect(typeof claims.jti).toBe('string');
    expect(claims.jti).not.toBe('');
  });

  it('gives each token a unique id', () => {
    const employeeId = randomUUID();
    const a = signToken(employeeId, false, 0);
    const b = signToken(employeeId, false, 0);
    expect(a.token).not.toBe(b.token);
  });

  it('rejects a token signed with the wrong secret', () => {
    const { token } = signToken(randomUUID(), false, 0);
    expect(() => jwt.verify(token, 'a-completely-different-secret')).toThrow();
  });

  it('rejects a token with the wrong issuer', () => {
    const { token } = signToken(randomUUID(), false, 0);
    expect(() => jwt.verify(token, config.jwt.secret, { issuer: 'someone-else' })).toThrow();
  });

  it('grants a longer expiry for "remember me" than a normal sign-in', () => {
    const normal = signToken(randomUUID(), false, 0);
    const remembered = signToken(randomUUID(), true, 0);
    expect(Date.parse(remembered.expiresAt)).toBeGreaterThan(Date.parse(normal.expiresAt));
  });
});

describe('authenticated session controls', () => {
  const employee = {
    _id: '00000000-0000-4000-8000-000000000011',
    organisationId: 'synthetic-org',
    employeeCode: 'SYN001',
    name: 'Synthetic Employee',
    email: 'employee@example.test',
    systemRole: 'associate',
    status: 'active',
    weeklyCapacity: 40,
    joinDate: '2026-01-01',
  };
  const revokedIds = new Set<string>();
  const request = (authorization?: string) => ({ headers: { authorization } }) as Request;
  const bearer = (rememberMe = false, version?: number, id = employee._id) =>
    request(`Bearer ${signToken(id, rememberMe, version).token}`);
  const signedClaims = (claims: Record<string, unknown>) => request(`Bearer ${jwt.sign(claims, config.jwt.secret, {
    algorithm: 'HS256', issuer: 'timesheet-api', subject: employee._id, jwtid: randomUUID(), expiresIn: '8h',
  })}`);
  const authenticate = async (req: Request) => {
    const res = { locals: {} } as Response;
    const next = vi.fn();
    await requireAuth(req, res, next);
    expect(next).toHaveBeenCalledOnce();
    return res;
  };

  function storeEmployee(row: (typeof employee & { sessionVersion?: number }) | null) {
    stores.employees.findById.mockImplementation((id: string) => ({
      select: () => ({ lean: async () => row?._id === id ? row : null }),
    }));
  }

  beforeEach(() => {
    vi.resetAllMocks();
    revokedIds.clear();
    storeEmployee(employee);
    stores.revoked.exists.mockImplementation(async ({ _id }: { _id: string }) => revokedIds.has(_id) ? { _id } : null);
    stores.revoked.updateOne.mockImplementation(async ({ _id }: { _id: string }) => { revokedIds.add(_id); });
  });

  it.each([undefined, 'Basic abc', 'Bearer   ', 'Bearer invalid'])(
    'rejects an absent or invalid bearer credential (%s) before querying the employee store',
    async (authorization) => {
      await expect(authenticate(request(authorization))).rejects.toMatchObject({ status: 401 });
      expect(stores.employees.findById).not.toHaveBeenCalled();
    },
  );

  it('rejects an expired token and ignores it at logout', async () => {
    const token = jwt.sign({}, config.jwt.secret, {
      algorithm: 'HS256', issuer: 'timesheet-api', subject: employee._id, jwtid: randomUUID(), expiresIn: -60,
    });
    const req = request(`Bearer ${token}`);
    await expect(authenticate(req)).rejects.toMatchObject({ status: 401, message: expect.stringContaining('expired') });
    await revokeToken(req);
    expect(stores.employees.findById).not.toHaveBeenCalled();
    expect(stores.revoked.updateOne).not.toHaveBeenCalled();
  });

  it('rejects a signed token missing its token ID', async () => {
    const token = jwt.sign({}, config.jwt.secret, {
      algorithm: 'HS256', issuer: 'timesheet-api', subject: employee._id, expiresIn: '8h',
    });
    await expect(authenticate(request(`Bearer ${token}`))).rejects.toMatchObject({ status: 401 });
    expect(stores.employees.findById).not.toHaveBeenCalled();
  });

  it('revokes only the signed-out session while a separate Remember me session stays usable', async () => {
    const ordinary = bearer();
    const remembered = bearer(true);
    const { locals } = await authenticate(ordinary);
    const { jti, exp } = locals.token;
    await authenticate(remembered);
    await revokeToken(ordinary);
    expect(stores.revoked.updateOne).toHaveBeenCalledWith(
      { _id: jti }, { $setOnInsert: { expiresAt: new Date(exp * 1000) } }, { upsert: true },
    );
    await expect(authenticate(ordinary)).rejects.toMatchObject({ status: 401 });
    await authenticate(remembered);
  });

  it('ignores logout without a bearer token', async () => {
    await revokeToken(request());
    expect(stores.revoked.updateOne).not.toHaveBeenCalled();
  });

  it('requires the current version for every session while preserving another employee’s session', async () => {
    const ordinary = bearer();
    const remembered = bearer(true);
    const legacy = signedClaims({});
    const other = { ...employee, _id: randomUUID(), email: 'other@example.test' };
    const otherSession = bearer(false, 0, other._id);
    const records = new Map([ [employee._id, { ...employee, sessionVersion: 0 }], [other._id, { ...other, sessionVersion: 0 }] ]);
    stores.employees.findById.mockImplementation((id: string) => ({
      select: () => ({ lean: async () => records.get(id) ?? null }),
    }));
    for (const req of [ordinary, remembered, legacy, otherSession]) await authenticate(req);
    records.set(employee._id, { ...employee, sessionVersion: 1 });

    for (const req of [ordinary, remembered, legacy, bearer(false, 2)]) {
      await expect(authenticate(req)).rejects.toMatchObject({ status: 401 });
    }
    expect(currentUser(await authenticate(bearer(false, 1)))).not.toHaveProperty('sessionVersion');
    await authenticate(otherSession);
  });

  it.each([null, '0', -1, 0.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects a signed token with malformed version %s',
    async (sessionVersion) => {
      await expect(authenticate(signedClaims({ sessionVersion }))).rejects.toMatchObject({ status: 401 });
    },
  );

  it('accepts a legacy token for a legacy employee record', async () => {
    await authenticate(signedClaims({}));
  });

  it('uses the current account status and role on each request', async () => {
    const req = bearer();
    const next = vi.fn();
    const active = await authenticate(req);
    requireRole('associate')(req, active, next);
    expect(next).toHaveBeenCalledOnce();

    storeEmployee({ ...employee, systemRole: 'manager' });
    const changedRole = await authenticate(req);
    expect(() => requireRole('associate')(req, changedRole, next)).toThrow(expect.objectContaining({ status: 403 }));

    storeEmployee({ ...employee, status: 'inactive' });
    await expect(authenticate(req)).rejects.toMatchObject({ status: 403 });
    storeEmployee(null);
    await expect(authenticate(req)).rejects.toMatchObject({ status: 401 });
  });

  it('requires a user before applying role checks', () => {
    expect(() => requireRole('admin')(request(), { locals: {} } as Response, vi.fn()))
      .toThrow(expect.objectContaining({ status: 401 }));
  });
});

describe('EMAIL_RE', () => {
  it('accepts well-formed email addresses', () => {
    expect(EMAIL_RE.test('person@example.com')).toBe(true);
    expect(EMAIL_RE.test('first.last@sub.example.co')).toBe(true);
  });

  it('rejects addresses without an @ or a domain dot', () => {
    expect(EMAIL_RE.test('not-an-email')).toBe(false);
    expect(EMAIL_RE.test('person@example')).toBe(false);
    expect(EMAIL_RE.test('@example.com')).toBe(false);
    expect(EMAIL_RE.test('person @example.com')).toBe(false);
  });
});

describe('passwordProblem', () => {
  it('requires a password', () => {
    expect(passwordProblem('')).toBe('Password is required.');
  });

  it('rejects passwords shorter than 8 characters', () => {
    expect(passwordProblem('short1')).toBe('Use at least 8 characters.');
  });

  it('rejects passwords longer than 72 bytes', () => {
    expect(passwordProblem('a'.repeat(73))).toBe('Use at most 72 bytes.');
  });

  it('accepts a password within the allowed range', () => {
    expect(passwordProblem('a-valid-password')).toBeNull();
  });

  it('counts bytes rather than characters for multi-byte passwords', () => {
    // '€' is 3 bytes in UTF-8, so 25 of them are 75 bytes, over the 72-byte limit.
    expect(passwordProblem('€'.repeat(25))).toBe('Use at most 72 bytes.');
  });
});
