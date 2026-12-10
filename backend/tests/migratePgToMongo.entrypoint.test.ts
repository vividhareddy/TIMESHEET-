import { afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  Pool: vi.fn(),
  connectMongo: vi.fn(),
  describeMongoError: vi.fn(),
  disconnectMongo: vi.fn(),
  ensureMongoSchema: vi.fn(),
  config: {
    db: {
      host: 'postgres.test',
      port: 5432,
      database: 'legacy',
      user: 'reader',
      password: 'secret',
    },
  },
}));

vi.mock('pg', () => ({ default: { Pool: mocks.Pool } }));
vi.mock('../src/config.js', () => ({ config: mocks.config }));
vi.mock('../src/mongo.js', () => ({
  connectMongo: mocks.connectMongo,
  describeMongoError: mocks.describeMongoError,
  disconnectMongo: mocks.disconnectMongo,
}));
vi.mock('../src/mongoSchema.js', () => ({ ensureMongoSchema: mocks.ensureMongoSchema }));

const originalArgv = process.argv;

afterEach(() => {
  process.argv = originalArgv;
  vi.restoreAllMocks();
});

it('runs the CLI error handler and disconnect cleanup when executed directly', async () => {
  const error = Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
  const pool = {
    query: vi.fn().mockRejectedValue(error),
    connect: vi.fn(),
    end: vi.fn().mockResolvedValue(undefined),
  };
  mocks.Pool.mockImplementation(function () { return pool; });
  mocks.describeMongoError.mockReturnValue('translated PostgreSQL error');
  mocks.disconnectMongo.mockResolvedValue(undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  process.argv = ['node', 'C:\\backend\\src\\scripts\\migratePgToMongo.ts'];

  await import('../src/scripts/migratePgToMongo.js');
  await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));

  expect(console.error).toHaveBeenCalledWith('\nMigration failed: translated PostgreSQL error');
  expect(mocks.disconnectMongo).toHaveBeenCalledOnce();
});
