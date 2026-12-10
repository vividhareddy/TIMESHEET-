import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  connectMongo: vi.fn(),
  disconnectMongo: vi.fn(),
  ensureMongoSchema: vi.fn(),
  organisationFind: vi.fn(),
  organisationFindOne: vi.fn(),
  leaveTypeFindOne: vi.fn(),
  leaveTypeCreate: vi.fn(),
  organisations: [] as Array<{ _id: string; name: string }>,
  targetOrganisation: null as { _id: string; name: string } | null,
  leaveTypeResults: [] as Array<{ _id: string } | null>,
}));

vi.mock('../src/mongo.js', () => ({
  connectMongo: mocks.connectMongo,
  disconnectMongo: mocks.disconnectMongo,
}));
vi.mock('../src/mongoSchema.js', () => ({ ensureMongoSchema: mocks.ensureMongoSchema }));
vi.mock('../src/models/leave.js', () => ({
  LeaveType: {
    findOne: mocks.leaveTypeFindOne,
    create: mocks.leaveTypeCreate,
  },
}));
vi.mock('../src/models/organisation.js', () => ({
  Organisation: {
    find: mocks.organisationFind,
    findOne: mocks.organisationFindOne,
  },
}));

const originalArgv = process.argv;
const originalExitCode = process.exitCode;

async function runSeed(args: string[] = []) {
  vi.resetModules();
  process.argv = ['node', 'C:\\backend\\src\\scripts\\seedLeaveTypes.ts', ...args];

  await import('../src/scripts/seedLeaveTypes.js');
  await vi.waitFor(() => expect(mocks.disconnectMongo).toHaveBeenCalledOnce());
}

beforeEach(() => {
  mocks.connectMongo.mockReset().mockResolvedValue(undefined);
  mocks.disconnectMongo.mockReset().mockResolvedValue(undefined);
  mocks.ensureMongoSchema.mockReset().mockResolvedValue(undefined);
  mocks.organisationFind.mockReset().mockImplementation(() => ({
    lean: () => Promise.resolve(mocks.organisations),
  }));
  mocks.organisationFindOne.mockReset().mockImplementation(() => ({
    lean: () => Promise.resolve(mocks.targetOrganisation),
  }));
  mocks.leaveTypeFindOne.mockReset().mockImplementation(() => ({
    lean: () => Promise.resolve(mocks.leaveTypeResults.shift() ?? null),
  }));
  mocks.leaveTypeCreate.mockReset().mockResolvedValue(undefined);
  mocks.organisations = [];
  mocks.targetOrganisation = null;
  mocks.leaveTypeResults = [];
  process.exitCode = 0;
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
});

describe('seedLeaveTypes', () => {
  it('connects and exits without writes when there are no organisations', async () => {
    await runSeed();

    expect(mocks.connectMongo).toHaveBeenCalledOnce();
    expect(mocks.ensureMongoSchema).toHaveBeenCalledOnce();
    expect(console.log).toHaveBeenCalledWith('No organisations found — nothing to seed.');
    expect(mocks.leaveTypeFindOne).not.toHaveBeenCalled();
    expect(mocks.leaveTypeCreate).not.toHaveBeenCalled();
    expect(mocks.disconnectMongo).toHaveBeenCalledOnce();
  });

  it('creates all four sample leave types for each organisation', async () => {
    mocks.organisations = [
      { _id: 'org-1', name: 'Acme' },
      { _id: 'org-2', name: 'Globex' },
    ];

    await runSeed();

    expect(mocks.leaveTypeCreate).toHaveBeenCalledTimes(8);
    expect(mocks.leaveTypeCreate).toHaveBeenNthCalledWith(1, {
      organisationId: 'org-1',
      name: 'Casual Leave',
      code: 'CL',
      description: 'Short-notice personal leave.',
      annualEntitlement: 12,
      allowHalfDay: true,
      requireDocument: false,
      allowNegativeBalance: false,
      allowCarryForward: false,
      maxCarryForward: 0,
      isActive: true,
    });
    expect(mocks.leaveTypeCreate).toHaveBeenNthCalledWith(2, {
      organisationId: 'org-1',
      name: 'Sick Leave',
      code: 'SL',
      description: 'Leave for illness or medical appointments.',
      annualEntitlement: 10,
      allowHalfDay: true,
      requireDocument: true,
      allowNegativeBalance: true,
      allowCarryForward: false,
      maxCarryForward: 0,
      isActive: true,
    });
    expect(mocks.leaveTypeCreate).toHaveBeenNthCalledWith(3, expect.objectContaining({
      organisationId: 'org-1',
      code: 'EL',
      annualEntitlement: 18,
      allowCarryForward: true,
      maxCarryForward: 10,
    }));
    expect(mocks.leaveTypeCreate).toHaveBeenNthCalledWith(4, expect.objectContaining({
      organisationId: 'org-1',
      code: 'LOP',
      annualEntitlement: 0,
      allowNegativeBalance: true,
    }));
    expect(mocks.leaveTypeCreate).toHaveBeenNthCalledWith(5, expect.objectContaining({
      organisationId: 'org-2',
      code: 'CL',
    }));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Done. Review and adjust entitlements'));
    expect(mocks.disconnectMongo).toHaveBeenCalledOnce();
  });

  it('leaves existing leave types unchanged on repeat runs', async () => {
    mocks.organisations = [{ _id: 'org-1', name: 'Acme' }];
    mocks.leaveTypeResults = Array.from({ length: 4 }, (_, index) => ({ _id: `leave-type-${index}` }));

    await runSeed();

    expect(mocks.leaveTypeFindOne).toHaveBeenCalledTimes(4);
    expect(mocks.leaveTypeCreate).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('CL: already exists, left untouched.'));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('LOP: already exists, left untouched.'));
  });

  it('creates only missing leave types while preserving existing ones', async () => {
    mocks.organisations = [{ _id: 'org-1', name: 'Acme' }];
    mocks.leaveTypeResults = [
      { _id: 'existing-cl' },
      null,
      { _id: 'existing-el' },
      { _id: 'existing-lop' },
    ];

    await runSeed();

    expect(mocks.leaveTypeCreate).toHaveBeenCalledOnce();
    expect(mocks.leaveTypeCreate).toHaveBeenCalledWith(expect.objectContaining({
      organisationId: 'org-1',
      code: 'SL',
      isActive: true,
    }));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('SL (Sick Leave): created'));
  });

  it('escapes special characters in --org and reports an unknown organisation', async () => {
    await runSeed(['--org=Acme+(West)']);

    expect(mocks.organisationFind).not.toHaveBeenCalled();
    expect(mocks.organisationFindOne).toHaveBeenCalledWith({ name: /^Acme\+\(West\)$/i });
    expect(console.error).toHaveBeenCalledWith('[seed:leave-types] Failed:', 'No organisation named "Acme+(West)" was found.');
    expect(process.exitCode).toBe(1);
    expect(mocks.disconnectMongo).toHaveBeenCalledOnce();
  });

  it('seeds only the organisation selected by --org', async () => {
    mocks.targetOrganisation = { _id: 'org-2', name: 'Globex' };

    await runSeed(['--org=Globex']);

    expect(mocks.organisationFindOne).toHaveBeenCalledWith({ name: /^Globex$/i });
    expect(mocks.organisationFind).not.toHaveBeenCalled();
    expect(mocks.leaveTypeCreate).toHaveBeenCalledTimes(4);
    expect(mocks.leaveTypeCreate).toHaveBeenCalledWith(expect.objectContaining({ organisationId: 'org-2' }));
  });

  it('sets a failing exit code and disconnects when a seed write fails', async () => {
    mocks.organisations = [{ _id: 'org-1', name: 'Acme' }];
    mocks.leaveTypeCreate.mockRejectedValueOnce(new Error('leave type write failed'));

    await runSeed();

    expect(console.error).toHaveBeenCalledWith('[seed:leave-types] Failed:', 'leave type write failed');
    expect(process.exitCode).toBe(1);
    expect(mocks.disconnectMongo).toHaveBeenCalledOnce();
  });
});
