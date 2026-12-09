import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const makeModel = () => {
    const collection = {
      documents: [] as Record<string, unknown>[],
      bulkWrite: vi.fn(async (operations: Array<Record<string, any>>) => {
        let upsertedCount = 0;
        let modifiedCount = 0;
        for (const operation of operations) {
          const replacement = operation.replaceOne as { filter: { _id: string }; replacement: Record<string, unknown> } | undefined;
          const update = operation.updateOne as { filter: { _id: string }; update: { $setOnInsert: Record<string, unknown> } } | undefined;
          const id = replacement?.filter._id ?? update!.filter._id;
          const index = collection.documents.findIndex((doc) => doc._id === id);
          if (replacement) {
            const doc = { ...replacement.replacement, _id: id };
            if (index < 0) {
              collection.documents.push(doc);
              upsertedCount++;
            } else {
              collection.documents[index] = doc;
              modifiedCount++;
            }
          } else if (index < 0) {
            collection.documents.push({ ...update!.update.$setOnInsert, _id: id });
            upsertedCount++;
          }
        }
        return { upsertedCount, modifiedCount };
      }),
      find: vi.fn(() => ({
        async *[Symbol.asyncIterator]() {
          yield* collection.documents;
        },
      })),
      updateOne: vi.fn().mockResolvedValue({}),
    };
    class FakeModel {
      static collection = collection;
      constructor(_doc: Record<string, unknown>) {}
      validate() {
        return Promise.resolve();
      }
    }
    return FakeModel;
  };

  return {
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
    models: {
      Organisation: makeModel(),
      Department: makeModel(),
      WorkLocation: makeModel(),
      SystemFlag: makeModel(),
      Calendar: makeModel(),
      Holiday: makeModel(),
      EmployeeModel: makeModel(),
      AllocationModel: makeModel(),
      Project: makeModel(),
      LeaveRequestModel: makeModel(),
      OvertimeRequestModel: makeModel(),
      RevokedToken: makeModel(),
      TimesheetEvent: makeModel(),
      TimesheetModel: makeModel(),
    },
  };
});

vi.mock('pg', () => ({ default: { Pool: mocks.Pool } }));
vi.mock('../src/config.js', () => ({ config: mocks.config }));
vi.mock('../src/mongo.js', () => ({
  connectMongo: mocks.connectMongo,
  describeMongoError: mocks.describeMongoError,
  disconnectMongo: mocks.disconnectMongo,
}));
vi.mock('../src/mongoSchema.js', () => ({ ensureMongoSchema: mocks.ensureMongoSchema }));
vi.mock('../src/models/calendar.js', () => ({ Calendar: mocks.models.Calendar, Holiday: mocks.models.Holiday }));
vi.mock('../src/models/employee.js', () => ({ EmployeeModel: mocks.models.EmployeeModel }));
vi.mock('../src/models/organisation.js', () => ({
  Department: mocks.models.Department,
  Organisation: mocks.models.Organisation,
  SystemFlag: mocks.models.SystemFlag,
  WorkLocation: mocks.models.WorkLocation,
}));
vi.mock('../src/models/project.js', () => ({
  AllocationModel: mocks.models.AllocationModel,
  Project: mocks.models.Project,
}));
vi.mock('../src/models/requests.js', () => ({
  LeaveRequestModel: mocks.models.LeaveRequestModel,
  OvertimeRequestModel: mocks.models.OvertimeRequestModel,
  RevokedToken: mocks.models.RevokedToken,
}));
vi.mock('../src/models/timesheet.js', () => ({
  TimesheetEvent: mocks.models.TimesheetEvent,
  TimesheetModel: mocks.models.TimesheetModel,
}));

const tableNames = [
  'organisations', 'departments', 'work_locations', 'calendars', 'holidays', 'employees', 'projects',
  'allocations', 'timesheets', 'timesheet_entries', 'timesheet_events', 'leave_requests',
  'overtime_requests', 'revoked_tokens',
];
const originalArgv = process.argv;

function installPgPool(options: {
  missingTables?: string[];
  rows?: Partial<Record<string, Record<string, unknown>[]>>;
  error?: Error;
}) {
  const client = {
    query: vi.fn(async (sql: string, values?: string[]) => {
      if (sql.startsWith('SELECT to_regclass($1)')) {
        const table = values![0]!.slice('public.'.length);
        return { rows: [{ t: options.missingTables?.includes(table) ? null : `public.${table}` }] };
      }
      if (sql.startsWith('BEGIN') || sql === 'COMMIT') return { rows: [] };
      const table = /\bfrom\s+([a-z_]+)/i.exec(sql)?.[1];
      return { rows: table ? options.rows?.[table] ?? [] : [] };
    }),
    release: vi.fn(),
  };
  const pool = {
    query: options.error
      ? vi.fn().mockRejectedValue(options.error)
      : vi.fn().mockResolvedValue({ rows: [{ db: 'legacy', usr: 'reader' }] }),
    connect: vi.fn().mockResolvedValue(client),
    end: vi.fn().mockResolvedValue(undefined),
  };
  mocks.Pool.mockImplementation(function () { return pool; });
  return { pool, client };
}

function resetFakeModels() {
  for (const model of Object.values(mocks.models)) {
    model.collection.documents.length = 0;
    model.collection.bulkWrite.mockClear();
    model.collection.find.mockClear();
    model.collection.updateOne.mockClear();
  }
}

async function runCli(
  args: string[],
  pgOptions: Parameters<typeof installPgPool>[0] = {},
  prepareState: () => void = () => undefined,
) {
  vi.resetModules();
  resetFakeModels();
  Object.assign(mocks.config.db, {
    host: 'postgres.test',
    port: 5432,
    database: 'legacy',
    user: 'reader',
    password: 'secret',
  });
  mocks.Pool.mockReset();
  mocks.connectMongo.mockReset().mockResolvedValue(undefined);
  mocks.describeMongoError.mockReset().mockImplementation((error: Error) => error.message);
  mocks.disconnectMongo.mockReset().mockResolvedValue(undefined);
  mocks.ensureMongoSchema.mockReset().mockResolvedValue(undefined);
  prepareState();

  const { pool, client } = installPgPool(pgOptions);
  const mongoose = await import('mongoose');
  Object.defineProperty(mongoose.default.connection, 'db', {
    configurable: true,
    writable: true,
    value: { databaseName: 'migrated' },
  });
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  process.argv = ['node', 'C:\\backend\\src\\scripts\\migratePgToMongo.ts', ...args];

  await import('../src/scripts/migratePgToMongo.js');
  await vi.waitFor(() => expect(exit).toHaveBeenCalledOnce());

  return { code: exit.mock.calls[0]![0], pool, client };
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  process.argv = originalArgv;
  vi.restoreAllMocks();
});

describe('migration CLI PostgreSQL handling', () => {
  it('rejects missing PostgreSQL settings before creating a pool', async () => {
    await runCli(['--dry-run'], {}, () => { mocks.config.db.host = ''; });

    expect(mocks.Pool).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Missing PostgreSQL settings'));
    expect(mocks.disconnectMongo).toHaveBeenCalledOnce();
  });

  it.each([
    ['ECONNREFUSED', 'PostgreSQL refused the connection'],
    ['28P01', 'PostgreSQL rejected the password'],
    ['3D000', 'PostgreSQL database "legacy" does not exist'],
  ])('translates PostgreSQL error %s and closes the pool', async (code, message) => {
    const error = Object.assign(new Error('query failed'), { code });

    const { pool } = await runCli(['--dry-run'], { error });

    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it('reads tables in a read-only transaction and warns for missing tables', async () => {
    const { pool, client, code } = await runCli(['--dry-run'], { missingTables: ['holidays'] });

    expect(code).toBe(0);
    expect(mocks.Pool).toHaveBeenCalledWith(expect.objectContaining({
      options: '-c default_transaction_read_only=on',
      max: 2,
    }));
    expect(client.query).toHaveBeenCalledWith('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    expect(client.query).toHaveBeenCalledWith('COMMIT');
    expect(client.release).toHaveBeenCalledOnce();
    expect(pool.end).toHaveBeenCalledOnce();
    expect(console.warn).toHaveBeenCalledWith('[pg] Table "holidays" does not exist; treating it as empty.');
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Dry run complete'));
    expect(mocks.connectMongo).not.toHaveBeenCalled();
  });

  it('halts before MongoDB writes when validation finds an unresolved reference', async () => {
    await runCli(['--dry-run'], {
      rows: {
        holidays: [{
          id: 'holiday-1',
          calendar_id: 'missing-calendar',
          date: '2026-12-25',
          name: 'Holiday',
          type: 'public',
        }],
      },
    });

    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('problem(s) found in the source data'));
    expect(mocks.connectMongo).not.toHaveBeenCalled();
  });
});

describe('migration CLI MongoDB flows', () => {
  const organisationRows = [{
    id: 'org-1',
    name: 'Acme',
    settings: {},
    overtime_policy: {},
    created_at: new Date('2026-12-01T00:00:00Z'),
  }];

  it('migrates records, marks initial setup, and verifies the inserted documents', async () => {
    const { code } = await runCli([], { rows: { organisations: organisationRows } });

    expect(code).toBe(0);
    expect(mocks.connectMongo).toHaveBeenCalledOnce();
    expect(mocks.ensureMongoSchema).toHaveBeenCalledOnce();
    expect(mocks.models.Organisation.collection.bulkWrite).toHaveBeenCalledOnce();
    expect(mocks.models.SystemFlag.collection.updateOne).toHaveBeenCalledWith(
      { _id: 'setup' },
      expect.objectContaining({ $setOnInsert: expect.any(Object) }),
      { upsert: true },
    );
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Verification passed'));
  });

  it('uses replacements when --overwrite is supplied', async () => {
    const { code } = await runCli(
      ['--overwrite'],
      { rows: { organisations: organisationRows } },
      () => mocks.models.Organisation.collection.documents.push({ _id: 'org-1', name: 'Old name' }),
    );

    expect(code).toBe(0);
    expect(mocks.models.Organisation.collection.bulkWrite.mock.calls[0]![0]).toEqual([
      {
        replaceOne: {
          filter: { _id: 'org-1' },
          replacement: expect.objectContaining({ name: 'Acme' }),
          upsert: true,
        },
      },
    ]);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('replaced'));
  });

  it('returns a failed status when verification finds missing source records', async () => {
    const { code } = await runCli(['--verify'], { rows: { organisations: organisationRows } });

    expect(code).toBe(1);
    expect(mocks.connectMongo).toHaveBeenCalledOnce();
    expect(mocks.ensureMongoSchema).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Verification FAILED'));
  });

  it('does not fail verification for missing revoked tokens', async () => {
    const { code } = await runCli(['--verify'], {
      rows: {
        revoked_tokens: [{ jti: 'token-1', expires_at: new Date('2026-12-31T00:00:00Z') }],
      },
    });

    expect(code).toBe(0);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Verification passed'));
  });
});
