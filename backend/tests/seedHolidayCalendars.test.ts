import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  connectMongo: vi.fn(),
  disconnectMongo: vi.fn(),
  ensureMongoSchema: vi.fn(),
  organisationFind: vi.fn(),
  organisationFindOne: vi.fn(),
  calendarFindOne: vi.fn(),
  calendarCreate: vi.fn(),
  holidayExists: vi.fn(),
  holidayCreate: vi.fn(),
  organisations: [] as Array<{ _id: string; name: string }>,
  targetOrganisation: null as { _id: string; name: string } | null,
  calendarResults: [] as Array<{ _id: string } | null>,
  existingHolidayDates: new Set<string>(),
  nextCalendarId: 1,
}));

vi.mock('../src/mongo.js', () => ({
  connectMongo: mocks.connectMongo,
  disconnectMongo: mocks.disconnectMongo,
}));
vi.mock('../src/mongoSchema.js', () => ({ ensureMongoSchema: mocks.ensureMongoSchema }));
vi.mock('../src/models/calendar.js', () => ({
  Calendar: {
    findOne: mocks.calendarFindOne,
    create: mocks.calendarCreate,
  },
  Holiday: {
    exists: mocks.holidayExists,
    create: mocks.holidayCreate,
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
  process.argv = ['node', 'C:\\backend\\src\\scripts\\seedHolidayCalendars.ts', ...args];

  await import('../src/scripts/seedHolidayCalendars.js');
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
  mocks.calendarFindOne.mockReset().mockImplementation(() => ({
    lean: () => Promise.resolve(mocks.calendarResults.shift() ?? null),
  }));
  mocks.calendarCreate.mockReset().mockImplementation(async () => ({ _id: `calendar-${mocks.nextCalendarId++}` }));
  mocks.holidayExists.mockReset().mockImplementation(async ({ date }: { date: string }) =>
    mocks.existingHolidayDates.has(date) ? { _id: `existing-${date}` } : null);
  mocks.holidayCreate.mockReset().mockResolvedValue(undefined);
  mocks.organisations = [];
  mocks.targetOrganisation = null;
  mocks.calendarResults = [];
  mocks.existingHolidayDates = new Set();
  mocks.nextCalendarId = 1;
  process.exitCode = 0;
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
});

describe('seedHolidayCalendars', () => {
  it('connects and exits without writes when there are no organisations', async () => {
    await runSeed();

    expect(mocks.connectMongo).toHaveBeenCalledOnce();
    expect(mocks.ensureMongoSchema).toHaveBeenCalledOnce();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('No organisations found'));
    expect(mocks.calendarCreate).not.toHaveBeenCalled();
    expect(mocks.holidayCreate).not.toHaveBeenCalled();
    expect(mocks.disconnectMongo).toHaveBeenCalledOnce();
  });

  it('creates both sample calendars and their holidays for every organisation', async () => {
    mocks.organisations = [
      { _id: 'org-1', name: 'Acme' },
      { _id: 'org-2', name: 'Globex' },
    ];

    await runSeed();

    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Seeding India and USA 2026 holiday calendars into every one'));
    expect(mocks.calendarCreate).toHaveBeenCalledTimes(4);
    expect(mocks.calendarCreate).toHaveBeenNthCalledWith(1, {
      organisationId: 'org-1',
      name: 'India',
      country: 'IN',
      timezone: 'Asia/Kolkata',
      workingDays: [1, 2, 3, 4, 5],
      hoursPerDay: 8,
    });
    expect(mocks.calendarCreate).toHaveBeenNthCalledWith(2, {
      organisationId: 'org-1',
      name: 'USA',
      country: 'US',
      timezone: 'America/New_York',
      workingDays: [1, 2, 3, 4, 5],
      hoursPerDay: 8,
    });
    expect(mocks.holidayCreate).toHaveBeenCalledTimes(40);
    expect(mocks.holidayCreate).toHaveBeenCalledWith({
      calendarId: 'calendar-1',
      date: '2026-01-01',
      name: "New Year's Day",
      type: 'public',
      isOptional: false,
      isActive: true,
      description: '',
    });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Done. Assign employees'));
  });

  it('does not replace existing calendars or holidays on repeat runs', async () => {
    mocks.organisations = [{ _id: 'org-1', name: 'Acme' }];
    mocks.calendarResults = [{ _id: 'calendar-in' }, { _id: 'calendar-us' }];
    mocks.existingHolidayDates = new Set([
      '2026-01-01', '2026-01-14', '2026-01-26', '2026-03-04', '2026-04-03',
      '2026-08-15', '2026-10-02', '2026-10-20', '2026-11-08', '2026-12-25',
      '2026-01-19', '2026-02-16', '2026-05-25', '2026-06-19', '2026-07-03',
      '2026-09-07', '2026-10-12', '2026-11-26',
    ]);

    await runSeed();

    expect(mocks.calendarCreate).not.toHaveBeenCalled();
    expect(mocks.holidayCreate).not.toHaveBeenCalled();
    expect(mocks.holidayExists).toHaveBeenCalledTimes(20);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('all already present'));
  });

  it('escapes special characters in --org and reports an unknown organisation', async () => {
    await runSeed(['--org=Acme+(West)']);

    expect(mocks.organisationFind).not.toHaveBeenCalled();
    expect(mocks.organisationFindOne).toHaveBeenCalledWith({ name: /^Acme\+\(West\)$/i });
    expect(console.error).toHaveBeenCalledWith('[seed:holidays] Failed:', 'No organisation named "Acme+(West)" was found.');
    expect(process.exitCode).toBe(1);
    expect(mocks.disconnectMongo).toHaveBeenCalledOnce();
  });

  it('seeds only the organisation selected by --org', async () => {
    mocks.targetOrganisation = { _id: 'org-2', name: 'Globex' };

    await runSeed(['--org=Globex']);

    expect(mocks.organisationFindOne).toHaveBeenCalledWith({ name: /^Globex$/i });
    expect(mocks.organisationFind).not.toHaveBeenCalled();
    expect(mocks.calendarCreate).toHaveBeenCalledTimes(2);
    expect(mocks.holidayCreate).toHaveBeenCalledTimes(20);
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('Seeding India and USA'));
  });

  it('sets a failing exit code and disconnects when a seed write fails', async () => {
    mocks.organisations = [{ _id: 'org-1', name: 'Acme' }];
    mocks.calendarCreate.mockRejectedValueOnce(new Error('calendar write failed'));

    await runSeed();

    expect(console.error).toHaveBeenCalledWith('[seed:holidays] Failed:', 'calendar write failed');
    expect(process.exitCode).toBe(1);
    expect(mocks.disconnectMongo).toHaveBeenCalledOnce();
  });
});
