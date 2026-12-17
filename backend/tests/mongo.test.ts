import { afterEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { config } from '../src/config.js';
import {
  checkDatabaseConnection,
  checkDatabaseWrite,
  connectMongo,
  describeMongoError,
  disconnectMongo,
  getDbIdentity,
  isDbUnavailable,
  isMongoConnected,
  pingDatabase,
  uniqueViolation,
  withTransaction,
} from '../src/mongo.js';

vi.mock('../src/config.js', () => ({
  config: {
    mongo: { uri: 'mongodb://127.0.0.1:1/f11_test', dbName: 'f11_test', maxPoolSize: 5 },
  },
}));

const originalDb = mongoose.connection.db;
const originalReadyState = mongoose.connection.readyState;

function setDb(db: unknown): void {
  (mongoose.connection as unknown as { db: unknown }).db = db;
}

function setReadyState(state: number): void {
  mongoose.connection.readyState = state as 0 | 1 | 2 | 3;
}

afterEach(() => {
  setDb(originalDb);
  setReadyState(originalReadyState);
  vi.restoreAllMocks();
});

/** A fake native-driver `Db` handle, supporting only what mongo.ts actually calls. */
function makeFakeDb(overrides: Record<string, unknown> = {}) {
  return {
    databaseName: 'testdb',
    command: vi.fn(),
    collection: vi.fn(),
    ...overrides,
  };
}

/** A fake collection, supporting only what checkDatabaseWrite actually calls. */
function makeFakeCollection(overrides: Record<string, unknown> = {}) {
  return {
    insertOne: vi.fn().mockResolvedValue({ acknowledged: true }),
    findOne: vi.fn(),
    updateOne: vi.fn().mockResolvedValue({ acknowledged: true }),
    deleteOne: vi.fn().mockResolvedValue({ acknowledged: true }),
    ...overrides,
  };
}

/** A fake ClientSession, supporting only what withTransaction actually calls. */
function makeFakeSession(overrides: Record<string, unknown> = {}) {
  return {
    withTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    endSession: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

const AUTH_MESSAGE = 'MongoDB rejected the username or password. Check MONGODB_URI in backend/.env (special characters in the password must be URL-encoded, e.g. "@" → "%40").';
const DNS_MESSAGE = 'The MongoDB host could not be resolved. Check the cluster address in MONGODB_URI and your internet connection.';
const CLUSTER_MESSAGE = 'Could not reach the MongoDB cluster. Check that your IP address is allowed in Atlas → Network Access and that the cluster is running.';
const NOT_CONNECTED_MESSAGE = 'Not connected to MongoDB.';

describe('describeMongoError — authentication errors', () => {
  it('recognizes code 18 (AuthenticationFailed) on its own, with no matching message', () => {
    expect(describeMongoError({ code: 18, message: 'something unrelated' })).toBe(AUTH_MESSAGE);
  });

  it('recognizes code 8000 (Atlas auth error) on its own, with no matching message', () => {
    expect(describeMongoError({ code: 8000, message: 'something unrelated' })).toBe(AUTH_MESSAGE);
  });

  it('recognizes a message containing "bad auth", with no matching code', () => {
    expect(describeMongoError({ message: 'bad auth : Authentication failed.' })).toBe(AUTH_MESSAGE);
  });

  it('recognizes a message containing "authentication failed", with no matching code', () => {
    expect(describeMongoError({ message: 'Authentication failed for user' })).toBe(AUTH_MESSAGE);
  });

  it('matches the authentication message case-insensitively', () => {
    expect(describeMongoError({ message: 'BAD AUTH' })).toBe(AUTH_MESSAGE);
    expect(describeMongoError({ message: 'AUTHENTICATION FAILED' })).toBe(AUTH_MESSAGE);
  });
});

describe('describeMongoError — MongoParseError', () => {
  it('builds a message naming the parse problem', () => {
    const result = describeMongoError({ name: 'MongoParseError', message: 'Invalid connection string' });
    expect(result).toBe('MONGODB_URI is not a valid connection string (Invalid connection string). Special characters in the password must be URL-encoded.');
  });

  it('includes the sanitized message rather than the raw one when it contains a connection string', () => {
    const result = describeMongoError({ name: 'MongoParseError', message: 'mongodb+srv://user:p%40ss@cluster0.mongodb.net/db is invalid' });
    expect(result).toContain('<connection string>');
    expect(result).not.toContain('user:p%40ss');
  });

  it('never exposes the original connection string (credentials included) in the output', () => {
    const credentialedUri = 'mongodb+srv://admin:SuperSecret123@cluster1.abcde.mongodb.net/project_timesheet?retryWrites=true';
    const result = describeMongoError({ name: 'MongoParseError', message: `bad auth : ${credentialedUri}` });
    // "bad auth" would normally win, but this test only cares that the raw URI never leaks regardless of branch.
    expect(result).not.toContain(credentialedUri);
    expect(result).not.toContain('SuperSecret123');
  });
});

describe('describeMongoError — DNS errors', () => {
  it('recognizes a message containing "ENOTFOUND"', () => {
    expect(describeMongoError({ message: 'getaddrinfo ENOTFOUND cluster0.mongodb.net' })).toBe(DNS_MESSAGE);
  });

  it('recognizes a message containing "querySrv"', () => {
    expect(describeMongoError({ message: 'querySrv ENODATA cluster0.mongodb.net' })).toBe(DNS_MESSAGE);
  });

  it('matches case-insensitively', () => {
    expect(describeMongoError({ message: 'enotfound cluster0.mongodb.net' })).toBe(DNS_MESSAGE);
  });
});

describe('describeMongoError — server selection errors', () => {
  it('recognizes name "MongoServerSelectionError"', () => {
    expect(describeMongoError({ name: 'MongoServerSelectionError', message: 'connection timed out' })).toBe(CLUSTER_MESSAGE);
  });

  it('recognizes name "MongooseServerSelectionError"', () => {
    expect(describeMongoError({ name: 'MongooseServerSelectionError', message: 'connection timed out' })).toBe(CLUSTER_MESSAGE);
  });
});

describe('describeMongoError — not-connected errors', () => {
  it('recognizes name "MongoNotConnectedError", with no matching message', () => {
    expect(describeMongoError({ name: 'MongoNotConnectedError', message: 'irrelevant' })).toBe(NOT_CONNECTED_MESSAGE);
  });

  it('recognizes a message containing "bufferCommands = false", with no matching name', () => {
    expect(describeMongoError({ message: 'Operation `employees.find()` buffering timed out after 10000ms (bufferCommands = false)' })).toBe(NOT_CONNECTED_MESSAGE);
  });
});

describe('describeMongoError — fallback', () => {
  it('returns the (sanitized) message when nothing else matches', () => {
    expect(describeMongoError({ name: 'SomeOtherError', message: 'disk is full' })).toBe('disk is full');
  });

  it('falls back to "Unknown database error." when the message is empty', () => {
    expect(describeMongoError({ name: 'SomeOtherError', message: '' })).toBe('Unknown database error.');
  });

  it('falls back to "Unknown database error." when there is no message at all', () => {
    expect(describeMongoError({ name: 'SomeOtherError' })).toBe('Unknown database error.');
  });

  it('handles a null input without throwing', () => {
    expect(describeMongoError(null)).toBe('Unknown database error.');
  });

  it('handles an undefined input without throwing', () => {
    expect(describeMongoError(undefined)).toBe('Unknown database error.');
  });
});

describe('describeMongoError — connection string sanitization', () => {
  it('redacts a mongodb:// connection string', () => {
    const result = describeMongoError({ message: 'mongodb://user:pass@localhost:27017/db failed' });
    expect(result).toBe('<connection string> failed');
    expect(result).not.toContain('user:pass');
  });

  it('redacts a mongodb+srv:// connection string', () => {
    const result = describeMongoError({ message: 'mongodb+srv://user:pass@cluster0.mongodb.net/db failed' });
    expect(result).toBe('<connection string> failed');
    expect(result).not.toContain('cluster0.mongodb.net');
  });

  it('redacts a connection string regardless of the prefix\'s letter case', () => {
    const result = describeMongoError({ message: 'MONGODB+SRV://user:pass@cluster0.mongodb.net/db failed' });
    expect(result).toBe('<connection string> failed');
  });

  it('never includes the original connection string in the final output', () => {
    const rawUri = 'mongodb+srv://hemareddy:shimento%40Cloud2026%21@cluster1.qqqyp3j.mongodb.net/?retryWrites=true';
    const result = describeMongoError({ message: `Could not connect to ${rawUri}` });
    expect(result).not.toContain(rawUri);
    expect(result).not.toContain('shimento%40Cloud2026%21');
    expect(result).toContain('<connection string>');
  });
});

describe('connectMongo', () => {
  it('calls mongoose.connect with the configured URI and connection options', async () => {
    const connectSpy = vi.spyOn(mongoose, 'connect').mockResolvedValue(mongoose);
    await connectMongo();
    expect(connectSpy).toHaveBeenCalledWith(config.mongo.uri, {
      dbName: config.mongo.dbName,
      maxPoolSize: config.mongo.maxPoolSize,
      serverSelectionTimeoutMS: 8_000,
      retryWrites: true,
      w: 'majority',
    });
  });

  it('propagates a connection failure to the caller', async () => {
    vi.spyOn(mongoose, 'connect').mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(connectMongo()).rejects.toThrow('ECONNREFUSED');
  });
});

describe('disconnectMongo', () => {
  it('calls mongoose.disconnect', async () => {
    const disconnectSpy = vi.spyOn(mongoose, 'disconnect').mockResolvedValue(undefined);
    await disconnectMongo();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
  });

  it('propagates a disconnect failure to the caller', async () => {
    vi.spyOn(mongoose, 'disconnect').mockRejectedValue(new Error('disconnect failed'));
    await expect(disconnectMongo()).rejects.toThrow('disconnect failed');
  });
});

describe('isMongoConnected', () => {
  it.each([
    [0, false], // disconnected
    [1, true], // connected
    [2, false], // connecting
    [3, false], // disconnecting
  ])('readyState %i -> %s', (state, expected) => {
    setReadyState(state);
    expect(isMongoConnected()).toBe(expected);
  });
});

describe('withTransaction', () => {
  it('opens a session, runs the callback inside it, and ends the session on success', async () => {
    const session = makeFakeSession();
    vi.spyOn(mongoose, 'startSession').mockResolvedValue(session as unknown as mongoose.ClientSession);
    const fn = vi.fn().mockResolvedValue('result-value');

    const result = await withTransaction(fn);

    expect(result).toBe('result-value');
    expect(fn).toHaveBeenCalledWith(session);
    expect(session.withTransaction).toHaveBeenCalledWith(expect.any(Function), {
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
    });
    expect(session.endSession).toHaveBeenCalledTimes(1);
  });

  it('ends the session even when the transaction callback rejects', async () => {
    const session = makeFakeSession({
      withTransaction: vi.fn(async () => {
        throw new Error('transaction aborted');
      }),
    });
    vi.spyOn(mongoose, 'startSession').mockResolvedValue(session as unknown as mongoose.ClientSession);

    await expect(withTransaction(vi.fn())).rejects.toThrow('transaction aborted');
    expect(session.endSession).toHaveBeenCalledTimes(1);
  });

  it('ends the session even when the callback itself throws synchronously inside withTransaction', async () => {
    const session = makeFakeSession({
      withTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    });
    vi.spyOn(mongoose, 'startSession').mockResolvedValue(session as unknown as mongoose.ClientSession);
    const fn = vi.fn(() => {
      throw new Error('callback exploded');
    });

    await expect(withTransaction(fn as never)).rejects.toThrow('callback exploded');
    expect(session.endSession).toHaveBeenCalledTimes(1);
  });

  it('propagates a failure from mongoose.startSession without trying to end a session', async () => {
    vi.spyOn(mongoose, 'startSession').mockRejectedValue(new Error('could not start session'));
    await expect(withTransaction(vi.fn())).rejects.toThrow('could not start session');
  });
});

describe('pingDatabase (F11)', () => {
  function mockConnection(readyState: number, hasHandle = true) {
    const collection = makeFakeCollection();
    const db = makeFakeDb();
    db.command.mockResolvedValue({ ok: 1 });
    db.collection.mockReturnValue(collection);
    setDb(hasHandle ? db : undefined);
    setReadyState(readyState);
    const connect = vi.spyOn(mongoose, 'connect').mockRejectedValue(new Error('Unexpected connection attempt'));
    return { db, collection, connect };
  }

  it('pings the existing connection with a two-second timeout and performs no collection operations', async () => {
    const { db, collection, connect } = mockConnection(1);

    await expect(pingDatabase()).resolves.toBeUndefined();

    expect(db.command).toHaveBeenCalledExactlyOnceWith({ ping: 1 }, { timeoutMS: 2_000 });
    expect(connect).not.toHaveBeenCalled();
    expect(db.collection).not.toHaveBeenCalled();
    expect(collection.insertOne).not.toHaveBeenCalled();
    expect(collection.findOne).not.toHaveBeenCalled();
    expect(collection.updateOne).not.toHaveBeenCalled();
    expect(collection.deleteOne).not.toHaveBeenCalled();
  });

  it.each([
    { state: 'disconnected with a stale handle', readyState: 0, hasHandle: true },
    { state: 'connected without a database handle', readyState: 1, hasHandle: false },
  ])('rejects when $state without issuing a command or reconnecting', async ({ readyState, hasHandle }) => {
    const { db, connect } = mockConnection(readyState, hasHandle);

    await expect(pingDatabase()).rejects.toMatchObject({ name: 'MongoNotConnectedError', message: NOT_CONNECTED_MESSAGE });
    expect(db.command).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it.each([
    ['command failure', new Error('Synthetic ping command failure')],
    ['timeout', Object.assign(new Error('Synthetic ping timeout'), { name: 'MongoOperationTimeoutError' })],
  ])('propagates the original %s without reconnecting', async (_scenario, error) => {
    const { db, connect } = mockConnection(1);
    db.command.mockRejectedValue(error);

    await expect(pingDatabase()).rejects.toBe(error);
    expect(db.command).toHaveBeenCalledExactlyOnceWith({ ping: 1 }, { timeoutMS: 2_000 });
    expect(connect).not.toHaveBeenCalled();
    expect(db.collection).not.toHaveBeenCalled();
  });
});

describe('isDbUnavailable', () => {
  it.each([
    { error: { name: 'MongoNetworkError' }, expected: true },
    { error: { code: 18 }, expected: true },
    { error: { code: 8000 }, expected: true },
    { error: { message: 'connect ECONNREFUSED' }, expected: true },
    { error: new Error('Synthetic validation failure'), expected: false },
    { error: null, expected: false },
  ])('classifies $error as unavailable: $expected', ({ error, expected }) => {
    expect(isDbUnavailable(error)).toBe(expected);
  });
});

describe('uniqueViolation', () => {
  it.each([
    { error: { code: 11000, message: 'index: synthetic_unique dup key' }, expected: 'synthetic_unique' },
    { error: { code: 11000, keyPattern: { organisationId: 1, email: 1 } }, expected: 'organisationId_email' },
    { error: { code: 11000 }, expected: '' },
    { error: { code: 121 }, expected: null },
    { error: null, expected: null },
  ])('identifies the duplicate-key index for $error', ({ error, expected }) => {
    expect(uniqueViolation(error)).toBe(expected);
  });
});

describe('getDbIdentity', () => {
  it('returns the database name and authenticated user', async () => {
    setReadyState(1);
    const command = vi
      .fn()
      .mockResolvedValueOnce({ ok: 1 })
      .mockResolvedValueOnce({ authInfo: { authenticatedUsers: [{ user: 'alice' }] } });
    setDb(makeFakeDb({ command, databaseName: 'mydb' }));

    const result = await getDbIdentity();

    expect(result).toEqual({ database: 'mydb', user: 'alice' });
    expect(command).toHaveBeenNthCalledWith(1, { ping: 1 });
    expect(command).toHaveBeenNthCalledWith(2, { connectionStatus: 1 });
  });

  it('returns an empty user string when there is no authenticated user', async () => {
    setReadyState(1);
    const command = vi
      .fn()
      .mockResolvedValueOnce({ ok: 1 })
      .mockResolvedValueOnce({ authInfo: { authenticatedUsers: [] } });
    setDb(makeFakeDb({ command }));

    const result = await getDbIdentity();

    expect(result.user).toBe('');
  });

  it('returns an empty user string when connectionStatus has no authInfo at all', async () => {
    setReadyState(1);
    const command = vi.fn().mockResolvedValueOnce({ ok: 1 }).mockResolvedValueOnce({});
    setDb(makeFakeDb({ command }));

    const result = await getDbIdentity();

    expect(result.user).toBe('');
  });

  it('throws "Not connected to MongoDB." when there is no db handle', async () => {
    setDb(undefined);
    await expect(getDbIdentity()).rejects.toThrow('Not connected to MongoDB.');
  });

  it('throws "Not connected to MongoDB." when readyState is not 1, even with a stale db handle', async () => {
    setReadyState(0);
    setDb(makeFakeDb());
    await expect(getDbIdentity()).rejects.toThrow('Not connected to MongoDB.');
  });
});

describe('checkDatabaseWrite', () => {
  it('inserts, verifies, updates, verifies again, and deletes the scratch document using the same _id throughout', async () => {
    setReadyState(1);
    const col = makeFakeCollection({
      findOne: vi.fn().mockResolvedValueOnce({ value: 'ok' }).mockResolvedValueOnce({ value: 'updated' }),
    });
    setDb(makeFakeDb({ collection: vi.fn(() => col) }));

    await expect(checkDatabaseWrite()).resolves.toBeUndefined();

    expect(col.insertOne).toHaveBeenCalledTimes(1);
    expect(col.findOne).toHaveBeenCalledTimes(2);
    expect(col.updateOne).toHaveBeenCalledTimes(1);
    expect(col.deleteOne).toHaveBeenCalledTimes(1);

    const insertedId = (col.insertOne.mock.calls[0][0] as { _id: string })._id;
    expect(col.findOne.mock.calls[0][0]).toEqual({ _id: insertedId });
    expect(col.updateOne.mock.calls[0][0]).toEqual({ _id: insertedId });
    expect(col.updateOne.mock.calls[0][1]).toEqual({ $set: { value: 'updated' } });
    expect(col.findOne.mock.calls[1][0]).toEqual({ _id: insertedId });
    expect(col.deleteOne.mock.calls[0][0]).toEqual({ _id: insertedId });
  });

  it('throws when the inserted document cannot be read back, and still deletes it', async () => {
    setReadyState(1);
    const col = makeFakeCollection({ findOne: vi.fn().mockResolvedValue({ value: 'something-else' }) });
    setDb(makeFakeDb({ collection: vi.fn(() => col) }));

    await expect(checkDatabaseWrite()).rejects.toThrow('Write check could not read back the document it inserted.');

    expect(col.updateOne).not.toHaveBeenCalled();
    expect(col.deleteOne).toHaveBeenCalledTimes(1);
  });

  it('throws when the updated document cannot be read back, and still deletes it', async () => {
    setReadyState(1);
    const col = makeFakeCollection({
      findOne: vi.fn().mockResolvedValueOnce({ value: 'ok' }).mockResolvedValueOnce({ value: 'stale' }),
    });
    setDb(makeFakeDb({ collection: vi.fn(() => col) }));

    await expect(checkDatabaseWrite()).rejects.toThrow('Write check could not read back the document it updated.');

    expect(col.deleteOne).toHaveBeenCalledTimes(1);
  });

  it('swallows a cleanup (deleteOne) failure so it never masks a successful write check', async () => {
    setReadyState(1);
    const col = makeFakeCollection({
      findOne: vi.fn().mockResolvedValueOnce({ value: 'ok' }).mockResolvedValueOnce({ value: 'updated' }),
      deleteOne: vi.fn().mockRejectedValue(new Error('cleanup failed')),
    });
    setDb(makeFakeDb({ collection: vi.fn(() => col) }));

    await expect(checkDatabaseWrite()).resolves.toBeUndefined();
  });

  it('throws "Not connected to MongoDB." without attempting any writes when there is no db handle', async () => {
    setDb(undefined);
    await expect(checkDatabaseWrite()).rejects.toThrow('Not connected to MongoDB.');
  });
});

describe('checkDatabaseConnection', () => {
  it('returns true without reconnecting when already connected', async () => {
    setReadyState(1);
    const command = vi
      .fn()
      .mockResolvedValueOnce({ ok: 1 })
      .mockResolvedValueOnce({ authInfo: { authenticatedUsers: [{ user: 'bob' }] } });
    setDb(makeFakeDb({ command }));
    const connectSpy = vi.spyOn(mongoose, 'connect');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(checkDatabaseConnection()).resolves.toBe(true);
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it('connects first when disconnected, then returns true', async () => {
    setReadyState(0);
    const command = vi
      .fn()
      .mockResolvedValueOnce({ ok: 1 })
      .mockResolvedValueOnce({ authInfo: { authenticatedUsers: [] } });
    const fakeDb = makeFakeDb({ command });
    const connectSpy = vi.spyOn(mongoose, 'connect').mockImplementation(async () => {
      setReadyState(1);
      setDb(fakeDb);
      return mongoose;
    });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(checkDatabaseConnection()).resolves.toBe(true);
    expect(connectSpy).toHaveBeenCalledTimes(1);
  });

  it('returns false and logs a safe (non-leaking) error message when connectMongo fails', async () => {
    setReadyState(0);
    vi.spyOn(mongoose, 'connect').mockRejectedValue(new Error('bad auth : Authentication failed.'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(checkDatabaseConnection()).resolves.toBe(false);

    expect(errorSpy).toHaveBeenCalled();
    const loggedText = errorSpy.mock.calls.flat().join(' ');
    expect(loggedText).not.toContain(config.mongo.uri);
    expect(loggedText).toContain('MongoDB rejected the username or password');
  });

  it('returns false when the identity check fails after already being connected', async () => {
    setReadyState(1);
    setDb(makeFakeDb({ command: vi.fn().mockRejectedValue(new Error('ping failed')) }));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(checkDatabaseConnection()).resolves.toBe(false);
    expect(errorSpy).toHaveBeenCalled();
  });
});

describe('module-level connection event logging', () => {
  it('logs a safe (non-leaking) message when the connection emits an "error" event', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    mongoose.connection.emit('error', new Error('bad auth : Authentication failed.'));

    expect(errorSpy).toHaveBeenCalled();
    const loggedText = errorSpy.mock.calls.flat().join(' ');
    expect(loggedText).toContain('MongoDB rejected the username or password');
    expect(loggedText).not.toContain(config.mongo.uri);
  });

  it('logs when the connection emits a "reconnected" event', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    mongoose.connection.emit('reconnected');

    expect(logSpy).toHaveBeenCalledWith('[db] MongoDB reconnected.');
  });
});
