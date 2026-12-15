import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import mongoose from 'mongoose';

// Tests import the real app themselves and never listen on a real port (see server.ts's `shouldListen`).
process.env.TIMESHEET_NO_LISTEN = '1';

const mocks = vi.hoisted(() => ({
  isMongoConnected: vi.fn(() => true),
  connectMongo: vi.fn(async () => undefined),
  checkDatabaseConnection: vi.fn(async () => true),
  checkDatabaseWrite: vi.fn(async () => undefined),
  getDbIdentity: vi.fn(async () => ({ database: 'testdb', user: 'svc_user' })),
  disconnectMongo: vi.fn(async () => undefined),
  ensureMongoSchema: vi.fn(async () => undefined),
  verifyActivityValidators: vi.fn(async () => undefined),
  markActivitySchemaVerified: vi.fn(),
}));

vi.mock('../src/mongo.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/mongo.js')>()),
  isMongoConnected: mocks.isMongoConnected,
  connectMongo: mocks.connectMongo,
  checkDatabaseConnection: mocks.checkDatabaseConnection,
  checkDatabaseWrite: mocks.checkDatabaseWrite,
  getDbIdentity: mocks.getDbIdentity,
  disconnectMongo: mocks.disconnectMongo,
}));

vi.mock('../src/mongoSchema.js', () => ({
  ensureMongoSchema: mocks.ensureMongoSchema,
  verifyActivityValidators: mocks.verifyActivityValidators,
}));

vi.mock('../src/lib/activityRollout.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/activityRollout.js')>()),
  markActivitySchemaVerified: mocks.markActivitySchemaVerified,
}));

beforeEach(() => {
  mocks.isMongoConnected.mockReset().mockReturnValue(true);
  mocks.connectMongo.mockReset().mockResolvedValue(undefined);
  mocks.checkDatabaseConnection.mockReset().mockResolvedValue(true);
  mocks.checkDatabaseWrite.mockReset().mockResolvedValue(undefined);
  mocks.getDbIdentity.mockReset().mockResolvedValue({ database: 'testdb', user: 'svc_user' });
  mocks.disconnectMongo.mockReset().mockResolvedValue(undefined);
  mocks.ensureMongoSchema.mockReset().mockResolvedValue(undefined);
  mocks.verifyActivityValidators.mockReset().mockResolvedValue(undefined);
  mocks.markActivitySchemaVerified.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the running app (http)', () => {
  let server: Server;
  let base = '';

  beforeAll(async () => {
    vi.resetModules();
    mongoose.deleteModel(/.+/);
    const { app } = await import('../src/server.js');
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('GET /api/health reports ok without touching the database', async () => {
    const res = await fetch(`${base}/api/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: 'ok', service: 'timesheet-api' });
    expect(typeof body.timestamp).toBe('string');
    expect(mocks.isMongoConnected).not.toHaveBeenCalled();
  });

  it('responds 404 with a clear message for an unknown /api/* route', async () => {
    const res = await fetch(`${base}/api/does-not-exist`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ message: 'Not found' });
  });

  it('returns the HttpError (401) shape from the real error handler for a protected route with no Authorization header', async () => {
    const res = await fetch(`${base}/api/employees`);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ message: 'Please sign in to continue.' });
  });

  it('returns 400 with a clear message for a malformed JSON request body', async () => {
    const res = await fetch(`${base}/api/health`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-valid-json',
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ message: 'The request body is not valid JSON.' });
  });

  describe('GET /api/db-test', () => {
    it('reports success when the database is connected and writable', async () => {
      mocks.isMongoConnected.mockReturnValue(true);
      mocks.getDbIdentity.mockResolvedValue({ database: 'timesheet', user: 'svc_user' });
      mocks.checkDatabaseWrite.mockResolvedValue(undefined);

      const res = await fetch(`${base}/api/db-test`);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        status: 'connected', engine: 'mongodb', database: 'timesheet', user: 'svc_user', read: 'ok', write: 'ok',
      });
    });

    it('reports a safe 503 error, without a stack trace, when the database check fails', async () => {
      mocks.isMongoConnected.mockReturnValue(true);
      mocks.getDbIdentity.mockRejectedValue(Object.assign(new Error('bad auth'), { code: 18 }));

      const res = await fetch(`${base}/api/db-test`);

      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.status).toBe('error');
      expect(body.message).toContain('rejected the username or password');
    });

    it('starts the database first (connects, ensures the schema) when not already connected', async () => {
      mocks.isMongoConnected.mockReturnValue(false);
      mocks.connectMongo.mockResolvedValue(undefined);
      mocks.getDbIdentity.mockResolvedValue({ database: 'timesheet', user: 'svc_user' });
      mocks.checkDatabaseWrite.mockResolvedValue(undefined);

      const res = await fetch(`${base}/api/db-test`);

      expect(mocks.connectMongo).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(200);
    });
  });
});

describe('startDatabase()', () => {
  /** Loads a fresh copy of server.ts so its module-level schemaReady/retryTimer state resets too. */
  async function loadServer() {
    vi.resetModules();
    mongoose.deleteModel(/.+/);
    return import('../src/server.js');
  }

  it('creates missing collections/validators/indexes via ensureMongoSchema, and only does so once', async () => {
    mocks.isMongoConnected.mockReturnValue(true);
    const { startDatabase } = await loadServer();

    await startDatabase();
    expect(mocks.ensureMongoSchema).toHaveBeenCalledTimes(1);
    expect(mocks.verifyActivityValidators).not.toHaveBeenCalled();
    expect(mocks.markActivitySchemaVerified).toHaveBeenCalledTimes(1);

    await startDatabase(); // schema is already ready: must not repeat schema setup
    expect(mocks.ensureMongoSchema).toHaveBeenCalledTimes(1);
  });

  it('only verifies the existing validators, without changing the schema, when TIMESHEET_VERIFY_SCHEMA_ONLY=1', async () => {
    process.env.TIMESHEET_VERIFY_SCHEMA_ONLY = '1';
    try {
      mocks.isMongoConnected.mockReturnValue(true);
      const { startDatabase } = await loadServer();
      await startDatabase();
      expect(mocks.verifyActivityValidators).toHaveBeenCalledTimes(1);
      expect(mocks.ensureMongoSchema).not.toHaveBeenCalled();
    } finally {
      delete process.env.TIMESHEET_VERIFY_SCHEMA_ONLY;
    }
  });

  it('reconnects via checkDatabaseConnection (not connectMongo) when not throwing on failure and not yet connected', async () => {
    mocks.isMongoConnected.mockReturnValue(false);
    mocks.checkDatabaseConnection.mockResolvedValue(true);
    const { startDatabase } = await loadServer();

    await startDatabase(false);

    expect(mocks.checkDatabaseConnection).toHaveBeenCalledTimes(1);
    expect(mocks.connectMongo).not.toHaveBeenCalled();
    expect(mocks.ensureMongoSchema).toHaveBeenCalledTimes(1);
  });

  it('connects via connectMongo (not checkDatabaseConnection) when throwOnFailure is true and not yet connected', async () => {
    mocks.isMongoConnected.mockReturnValue(false);
    mocks.connectMongo.mockResolvedValue(undefined);
    const { startDatabase } = await loadServer();

    await startDatabase(true);

    expect(mocks.connectMongo).toHaveBeenCalledTimes(1);
    expect(mocks.checkDatabaseConnection).not.toHaveBeenCalled();
  });

  it('resolves without throwing, and schedules a retry, when not connected, throwOnFailure=false, and the check fails', async () => {
    vi.useFakeTimers();
    try {
      mocks.isMongoConnected.mockReturnValue(false);
      mocks.checkDatabaseConnection.mockResolvedValue(false);
      const { startDatabase } = await loadServer();

      await expect(startDatabase(false)).resolves.toBeUndefined();

      expect(mocks.ensureMongoSchema).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects, but still schedules a retry, when throwOnFailure=true and connectMongo fails', async () => {
    vi.useFakeTimers();
    try {
      mocks.isMongoConnected.mockReturnValue(false);
      mocks.connectMongo.mockRejectedValue(new Error('ECONNREFUSED'));
      const { startDatabase } = await loadServer();

      await expect(startDatabase(true)).rejects.toThrow('ECONNREFUSED');

      expect(vi.getTimerCount()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not schedule a second retry timer while one is already pending', async () => {
    vi.useFakeTimers();
    try {
      mocks.isMongoConnected.mockReturnValue(false);
      mocks.checkDatabaseConnection.mockResolvedValue(false);
      const { startDatabase } = await loadServer();

      await startDatabase(false);
      await startDatabase(false);

      expect(vi.getTimerCount()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs the formatted database error only when still connected but schema setup itself fails', async () => {
    mocks.isMongoConnected.mockReturnValue(true);
    mocks.ensureMongoSchema.mockRejectedValue(Object.assign(new Error('bad auth'), { code: 18 }));
    const { startDatabase } = await loadServer();

    await startDatabase(false);

    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('rejected the username or password'));
  });

  it('does not log a database error for a simple disconnection (isMongoConnected false)', async () => {
    mocks.isMongoConnected.mockReturnValue(false);
    mocks.checkDatabaseConnection.mockResolvedValue(false);
    const { startDatabase } = await loadServer();

    await startDatabase(false);

    expect(console.error).not.toHaveBeenCalled();
  });

  it('clears the pending retry and completes once the database becomes reachable again on the scheduled retry', async () => {
    vi.useFakeTimers();
    try {
      mocks.isMongoConnected.mockReturnValue(false);
      mocks.checkDatabaseConnection.mockResolvedValue(false);
      const { startDatabase } = await loadServer();

      await startDatabase(false);
      expect(vi.getTimerCount()).toBe(1);

      mocks.isMongoConnected.mockReturnValue(true);
      mocks.checkDatabaseConnection.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(15_000);

      expect(mocks.ensureMongoSchema).toHaveBeenCalledTimes(1);
      expect(mocks.markActivitySchemaVerified).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
