import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import mongoose from 'mongoose';

// Disable automatic startup. HTTP tests listen on an ephemeral loopback port.
process.env.TIMESHEET_NO_LISTEN = '1';

const mocks = vi.hoisted(() => ({
  isMongoConnected: vi.fn(() => true),
  connectMongo: vi.fn(async () => undefined),
  checkDatabaseConnection: vi.fn(async () => true),
  checkDatabaseWrite: vi.fn(async () => undefined),
  pingDatabase: vi.fn(async () => undefined),
  getDbIdentity: vi.fn(async () => ({ database: 'f11_example_db', user: 'f11_example_service' })),
  disconnectMongo: vi.fn(async () => undefined),
  ensureMongoSchema: vi.fn(async () => undefined),
  verifyActivityValidators: vi.fn(async () => undefined),
  markActivitySchemaVerified: vi.fn(),
}));

vi.mock('../src/config.js', () => ({
  config: {
    port: 0,
    corsOrigins: [],
    mongo: { uri: 'mongodb://127.0.0.1:1/f11_test' },
    lms: { upstreamUrl: 'http://127.0.0.1:1', autostart: false },
  },
}));

vi.mock('../src/mongo.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/mongo.js')>()),
  isMongoConnected: mocks.isMongoConnected,
  connectMongo: mocks.connectMongo,
  checkDatabaseConnection: mocks.checkDatabaseConnection,
  checkDatabaseWrite: mocks.checkDatabaseWrite,
  pingDatabase: mocks.pingDatabase,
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
  vi.stubEnv('TIMESHEET_VERIFY_SCHEMA_ONLY', undefined);
  mocks.isMongoConnected.mockReset().mockReturnValue(true);
  mocks.connectMongo.mockReset().mockResolvedValue(undefined);
  mocks.checkDatabaseConnection.mockReset().mockResolvedValue(true);
  mocks.checkDatabaseWrite.mockReset().mockResolvedValue(undefined);
  mocks.pingDatabase.mockReset().mockResolvedValue(undefined);
  mocks.getDbIdentity.mockReset().mockResolvedValue({ database: 'f11_example_db', user: 'f11_example_service' });
  mocks.disconnectMongo.mockReset().mockResolvedValue(undefined);
  mocks.ensureMongoSchema.mockReset().mockResolvedValue(undefined);
  mocks.verifyActivityValidators.mockReset().mockResolvedValue(undefined);
  mocks.markActivitySchemaVerified.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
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
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it.each([true, false])('GET /api/health reports ok without touching the database (connected: %s)', async (connected) => {
    mocks.isMongoConnected.mockReturnValue(connected);
    const res = await fetch(`${base}/api/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: 'ok', service: 'timesheet-api' });
    expect(typeof body.timestamp).toBe('string');
    expect(mocks.isMongoConnected).not.toHaveBeenCalled();
    expect(mocks.connectMongo).not.toHaveBeenCalled();
    expect(mocks.checkDatabaseConnection).not.toHaveBeenCalled();
    expect(mocks.getDbIdentity).not.toHaveBeenCalled();
    expect(mocks.checkDatabaseWrite).not.toHaveBeenCalled();
    expect(mocks.pingDatabase).not.toHaveBeenCalled();
    expect(mocks.ensureMongoSchema).not.toHaveBeenCalled();
    expect(mocks.verifyActivityValidators).not.toHaveBeenCalled();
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

  it('returns a generic client error for an unsupported JSON charset', async () => {
    const res = await fetch(`${base}/api/health`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=iso-8859-1' },
      body: '{}',
    });
    expect(res.status).toBe(415);
    expect(await res.json()).toEqual({ message: 'Bad request.' });
  });

  it('preserves field errors from an ordinary validation failure', async () => {
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      message: 'Please correct the highlighted fields.',
      fieldErrors: { email: expect.any(String), password: expect.any(String) },
    });
  });

  it.each([
    {
      error: Object.assign(new Error('Synthetic network error at db.internal.invalid'), { name: 'MongoNetworkError' }),
      status: 503,
      message: 'The database is unavailable. Please try again shortly.',
    },
    {
      error: new Error('Synthetic unexpected database operation error'),
      status: 500,
      message: 'Something went wrong on the server. Please try again.',
    },
  ])('keeps the response generic for an ordinary API failure ($status)', async ({ error, status, message }) => {
    const { Organisation } = await import('../src/models/organisation.js');
    vi.spyOn(Organisation, 'exists').mockImplementationOnce(() => { throw error; });

    const res = await fetch(`${base}/api/auth/setup-status`);

    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ message });
  });

  describe('GET /api/db-test — availability and disclosure (F11)', () => {
    it.each([
      { scenario: 'ping succeeds', connected: true, error: undefined, status: 200, availability: 'available' },
      {
        scenario: 'ping fails with internal details',
        connected: true,
        error: new Error('Synthetic failure at db.internal.invalid for f11_example_service on f11_example_db'),
        status: 503,
        availability: 'unavailable',
      },
      {
        scenario: 'MongoDB is disconnected',
        connected: false,
        error: Object.assign(new Error('Not connected to MongoDB.'), { name: 'MongoNotConnectedError' }),
        status: 503,
        availability: 'unavailable',
      },
    ])('returns only the availability status when $scenario', async ({ connected, error, status, availability }) => {
      mocks.isMongoConnected.mockReturnValue(connected);
      if (error) mocks.pingDatabase.mockRejectedValue(error);
      const schedule = vi.spyOn(globalThis, 'setTimeout');

      const res = await fetch(`${base}/api/db-test`);

      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ status: availability });
      expect(mocks.pingDatabase).toHaveBeenCalledExactlyOnceWith();
      expect(mocks.connectMongo).not.toHaveBeenCalled();
      expect(mocks.checkDatabaseConnection).not.toHaveBeenCalled();
      expect(mocks.ensureMongoSchema).not.toHaveBeenCalled();
      expect(mocks.verifyActivityValidators).not.toHaveBeenCalled();
      expect(mocks.markActivitySchemaVerified).not.toHaveBeenCalled();
      expect(mocks.getDbIdentity).not.toHaveBeenCalled();
      expect(mocks.checkDatabaseWrite).not.toHaveBeenCalled();
      expect(schedule).not.toHaveBeenCalledWith(expect.any(Function), 15_000);
      expect(console.error).not.toHaveBeenCalled();
      if (error) {
        expect(console.warn).toHaveBeenCalledExactlyOnceWith('[db] /api/db-test availability check failed.');
      } else {
        expect(console.warn).not.toHaveBeenCalled();
      }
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
    expect(mocks.checkDatabaseWrite).not.toHaveBeenCalled();
  });

  it('only verifies the existing validators, without changing the schema, when TIMESHEET_VERIFY_SCHEMA_ONLY=1', async () => {
    vi.stubEnv('TIMESHEET_VERIFY_SCHEMA_ONLY', '1');
    const { startDatabase } = await loadServer();
    await startDatabase();
    expect(mocks.verifyActivityValidators).toHaveBeenCalledTimes(1);
    expect(mocks.ensureMongoSchema).not.toHaveBeenCalled();
    expect(mocks.checkDatabaseWrite).not.toHaveBeenCalled();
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
      expect(mocks.checkDatabaseWrite).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a queued retry when another startup call succeeds first', async () => {
    vi.useFakeTimers();
    try {
      mocks.isMongoConnected.mockReturnValue(false);
      mocks.checkDatabaseConnection.mockResolvedValue(false);
      const { startDatabase } = await loadServer();
      await startDatabase();
      expect(vi.getTimerCount()).toBe(1);

      mocks.isMongoConnected.mockReturnValue(true);
      await startDatabase();

      expect(mocks.ensureMongoSchema).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(mocks.checkDatabaseConnection).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});
