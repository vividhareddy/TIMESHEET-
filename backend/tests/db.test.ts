import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const clientQuery = vi.fn();
  const clientRelease = vi.fn();
  const client = { query: clientQuery, release: clientRelease };
  const poolQuery = vi.fn();
  const connect = vi.fn(async () => client);
  const on = vi.fn();
  return { clientQuery, clientRelease, client, poolQuery, connect, on, PoolCtor: vi.fn() };
});

vi.mock('pg', () => ({
  default: {
    Pool: mocks.PoolCtor.mockImplementation(function FakePool() {
      return { query: mocks.poolQuery, connect: mocks.connect, on: mocks.on };
    }),
  },
}));

vi.mock('../src/config.js', () => ({
  config: { db: { host: 'db.internal', port: 5432, database: 'timesheet', user: 'svc_user', password: 'super-secret-password' } },
}));

const {
  pool, withTransaction, describeDbError, getDbIdentity, checkDatabaseWrite, checkDatabaseConnection,
} = await import('../src/db.js');

// pool.on('error', ...) runs once at module load, before any beforeEach can run — captured here,
// right after import, since a later beforeEach's vi.clearAllMocks() would otherwise erase the record.
const poolErrorHandler = mocks.on.mock.calls.find(([event]) => event === 'error')?.[1] as ((err: Error) => void) | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.clientQuery.mockResolvedValue({ rows: [] });
});

afterEach(() => {
  vi.resetAllMocks();
});

describe('pool construction', () => {
  it('registers an error handler on the shared pool so an idle-client error never crashes the process', () => {
    expect(poolErrorHandler).toBeInstanceOf(Function);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => poolErrorHandler!(new Error('connection terminated'))).not.toThrow();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Unexpected error'), 'connection terminated');
  });

  it('exports the configured pool instance', () => {
    expect(pool).toBeDefined();
  });
});

describe('withTransaction', () => {
  it('runs BEGIN, the callback, then COMMIT, and releases the client', async () => {
    const fn = vi.fn().mockResolvedValue('result-value');
    const result = await withTransaction(fn);
    expect(result).toBe('result-value');
    expect(mocks.clientQuery).toHaveBeenNthCalledWith(1, 'BEGIN');
    expect(fn).toHaveBeenCalledWith(mocks.client);
    expect(mocks.clientQuery).toHaveBeenNthCalledWith(2, 'COMMIT');
    expect(mocks.clientRelease).toHaveBeenCalledTimes(1);
  });

  it('rolls back and releases the client, then rethrows, when the callback fails', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('business logic failed'));
    await expect(withTransaction(fn)).rejects.toThrow('business logic failed');
    expect(mocks.clientQuery).toHaveBeenCalledWith('ROLLBACK');
    expect(mocks.clientQuery).not.toHaveBeenCalledWith('COMMIT');
    expect(mocks.clientRelease).toHaveBeenCalledTimes(1);
  });

  it('still releases the client even when the ROLLBACK itself fails', async () => {
    mocks.clientQuery.mockImplementation(async (sql: string) => {
      if (sql === 'ROLLBACK') throw new Error('rollback failed');
      return { rows: [] };
    });
    const fn = vi.fn().mockRejectedValue(new Error('business logic failed'));
    await expect(withTransaction(fn)).rejects.toThrow('business logic failed');
    expect(mocks.clientRelease).toHaveBeenCalledTimes(1);
  });
});

describe('describeDbError', () => {
  it('describes a refused connection, naming the configured host and port', () => {
    expect(describeDbError({ code: 'ECONNREFUSED' })).toBe('Connection refused at db.internal:5432. Is the PostgreSQL service running?');
  });

  it('describes an unresolvable host', () => {
    expect(describeDbError({ code: 'ENOTFOUND' })).toBe('Host "db.internal" could not be resolved. Check PGHOST.');
  });

  it('describes a failed password authentication, naming the configured user but never the password', () => {
    const message = describeDbError({ code: '28P01' });
    expect(message).toBe('Password authentication failed for user "svc_user". Check PGPASSWORD in backend/.env.');
    expect(message).not.toContain('super-secret-password');
  });

  it('describes a user not permitted to connect', () => {
    expect(describeDbError({ code: '28000' })).toBe('User "svc_user" is not allowed to connect. Check PGUSER and pg_hba.conf.');
  });

  it('describes a missing database', () => {
    expect(describeDbError({ code: '3D000' })).toBe('Database "timesheet" does not exist. Check PGDATABASE.');
  });

  it('falls back to the raw message for an unrecognized code', () => {
    expect(describeDbError({ code: '57P03', message: 'the database system is starting up' })).toBe('the database system is starting up');
  });

  it('falls back to "Unknown database error." when there is no code and no message', () => {
    expect(describeDbError({})).toBe('Unknown database error.');
  });
});

describe('getDbIdentity', () => {
  it('returns the database and user from the query result', async () => {
    mocks.poolQuery.mockResolvedValue({ rows: [{ database: 'timesheet', user: 'svc_user' }] });
    const result = await getDbIdentity();
    expect(result).toEqual({ database: 'timesheet', user: 'svc_user' });
    expect(mocks.poolQuery).toHaveBeenCalledWith('SELECT current_database() AS database, current_user AS "user"');
  });

  it('throws when the query returns no rows', async () => {
    mocks.poolQuery.mockResolvedValue({ rows: [] });
    await expect(getDbIdentity()).rejects.toThrow('Database returned no rows.');
  });
});

describe('checkDatabaseWrite', () => {
  it('inserts into a temp table, reads it back, then always rolls back and releases the client', async () => {
    mocks.clientQuery.mockImplementation(async (sql: string) => {
      if (sql.startsWith('SELECT value')) return { rows: [{ value: 'ok' }] };
      return { rows: [] };
    });
    await expect(checkDatabaseWrite()).resolves.toBeUndefined();
    const calls = mocks.clientQuery.mock.calls.map(([sql]) => sql as string);
    expect(calls[0]).toBe('BEGIN');
    expect(calls).toContain('ROLLBACK');
    expect(calls.some((sql) => sql.includes('CREATE TEMP TABLE'))).toBe(true);
    expect(calls.some((sql) => sql.includes('INSERT INTO connection_write_check'))).toBe(true);
    expect(mocks.clientRelease).toHaveBeenCalledTimes(1);
  });

  it('throws when the inserted row cannot be read back, but still rolls back and releases', async () => {
    mocks.clientQuery.mockImplementation(async (sql: string) => {
      if (sql.startsWith('SELECT value')) return { rows: [{ value: 'something-else' }] };
      return { rows: [] };
    });
    await expect(checkDatabaseWrite()).rejects.toThrow('Write check could not read back the inserted row.');
    expect(mocks.clientQuery).toHaveBeenCalledWith('ROLLBACK');
    expect(mocks.clientRelease).toHaveBeenCalledTimes(1);
  });

  it('swallows a ROLLBACK failure so it never masks the real outcome', async () => {
    mocks.clientQuery.mockImplementation(async (sql: string) => {
      if (sql === 'ROLLBACK') throw new Error('rollback failed');
      if (sql.startsWith('SELECT value')) return { rows: [{ value: 'ok' }] };
      return { rows: [] };
    });
    await expect(checkDatabaseWrite()).resolves.toBeUndefined();
    expect(mocks.clientRelease).toHaveBeenCalledTimes(1);
  });
});

describe('checkDatabaseConnection', () => {
  it('returns true and logs the database/user on success', async () => {
    mocks.poolQuery.mockResolvedValue({ rows: [{ database: 'timesheet', user: 'svc_user' }] });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await expect(checkDatabaseConnection()).resolves.toBe(true);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Connected to PostgreSQL database "timesheet" as "svc_user".'));
  });

  it('returns false and logs a safe (non-leaking) error message on failure', async () => {
    mocks.poolQuery.mockRejectedValue({ code: '28P01' });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(checkDatabaseConnection()).resolves.toBe(false);
    const logged = errorSpy.mock.calls.flat().join(' ');
    expect(logged).toContain('Password authentication failed');
    expect(logged).not.toContain('super-secret-password');
  });
});
