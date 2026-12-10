import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  readyState: vi.fn<() => number>(),
  uri: vi.fn<() => string>(),
}));

vi.mock('mongoose', () => ({
  default: {
    connection: {
      get readyState() { return mocks.readyState(); },
    },
  },
}));

vi.mock('../src/config.js', () => ({
  config: {
    mongo: {
      get uri() { return mocks.uri(); },
    },
  },
}));

const loadRollout = () => import('../src/lib/activityRollout.js');

beforeEach(() => {
  vi.resetModules();
  mocks.readyState.mockReset().mockReturnValue(0);
  mocks.uri.mockReset().mockReturnValue('mongodb://localhost/');
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('TIMESHEET_ACTIVITIES_ENABLED', undefined);
  vi.stubEnv('TIMESHEET_ACTIVITY_PREVIEW', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('standard activity rollout', () => {
  it('starts unverified and can be marked verified repeatedly', async () => {
    mocks.readyState.mockReturnValue(1);
    const { activitiesEnabled, markActivitySchemaVerified } = await loadRollout();

    expect(activitiesEnabled()).toBe(false);
    expect(markActivitySchemaVerified()).toBeUndefined();
    expect(activitiesEnabled()).toBe(true);
    expect(markActivitySchemaVerified()).toBeUndefined();
    expect(activitiesEnabled()).toBe(true);
  });

  it('can verify the schema while disconnected and enable activities once connected', async () => {
    const { activitiesEnabled, markActivitySchemaVerified } = await loadRollout();
    markActivitySchemaVerified();

    expect(activitiesEnabled()).toBe(false);
    mocks.readyState.mockReturnValue(1);
    expect(activitiesEnabled()).toBe(true);
  });

  it('retains schema verification through disconnect and reconnect', async () => {
    const { activitiesEnabled, markActivitySchemaVerified } = await loadRollout();
    mocks.readyState.mockReturnValue(1);
    markActivitySchemaVerified();

    const states = [1, 3, 0, 2, 1];
    expect(states.map((state) => {
      mocks.readyState.mockReturnValue(state);
      return activitiesEnabled();
    })).toEqual([true, false, false, false, true]);
  });

  it('reads changes to the rollout flag on each call', async () => {
    mocks.readyState.mockReturnValue(1);
    const { activitiesEnabled, markActivitySchemaVerified } = await loadRollout();
    markActivitySchemaVerified();

    vi.stubEnv('TIMESHEET_ACTIVITIES_ENABLED', '0');
    expect(activitiesEnabled()).toBe(false);
    vi.stubEnv('TIMESHEET_ACTIVITIES_ENABLED', undefined);
    expect(activitiesEnabled()).toBe(true);
  });

  it.each(['1', '', 'false', '00', ' 0 '])('allows rollout with flag %j', async (flag) => {
    vi.stubEnv('TIMESHEET_ACTIVITIES_ENABLED', flag);
    mocks.readyState.mockReturnValue(1);
    const { activitiesEnabled, markActivitySchemaVerified } = await loadRollout();
    markActivitySchemaVerified();

    expect(activitiesEnabled()).toBe(true);
  });

  it('resets schema verification on a fresh module import', async () => {
    mocks.readyState.mockReturnValue(1);
    const first = await loadRollout();
    first.markActivitySchemaVerified();
    expect(first.activitiesEnabled()).toBe(true);

    vi.resetModules();

    const fresh = await loadRollout();
    expect(fresh.activitiesEnabled()).toBe(false);
  });

  it('skips preview URI evaluation when the standard rollout is active', async () => {
    vi.stubEnv('TIMESHEET_ACTIVITY_PREVIEW', '1');
    mocks.readyState.mockReturnValue(1);
    const { activitiesEnabled, markActivitySchemaVerified } = await loadRollout();
    markActivitySchemaVerified();

    expect(activitiesEnabled()).toBe(true);
    expect(mocks.uri).not.toHaveBeenCalled();
  });

  it('skips connection state when the rollout flag disables a verified schema', async () => {
    vi.stubEnv('TIMESHEET_ACTIVITIES_ENABLED', '0');
    mocks.readyState.mockReturnValue(1);
    const { activitiesEnabled, markActivitySchemaVerified } = await loadRollout();
    markActivitySchemaVerified();

    expect(activitiesEnabled()).toBe(false);
    expect(mocks.readyState).not.toHaveBeenCalled();
  });

  it('skips connection state when the schema is unverified', async () => {
    mocks.readyState.mockReturnValue(1);
    const { activitiesEnabled } = await loadRollout();

    expect(activitiesEnabled()).toBe(false);
    expect(mocks.readyState).not.toHaveBeenCalled();
  });
});

describe('activity preview', () => {
  it.each([undefined, '0'])('allows disconnected and unverified preview with rollout flag %j', async (flag) => {
    vi.stubEnv('TIMESHEET_ACTIVITY_PREVIEW', '1');
    vi.stubEnv('TIMESHEET_ACTIVITIES_ENABLED', flag);
    const { activitiesEnabled } = await loadRollout();

    expect(activitiesEnabled()).toBe(true);
  });

  it.each(['production', 'development', 'TEST', undefined])('skips the preview URI with NODE_ENV=%j', async (environment) => {
    vi.stubEnv('NODE_ENV', environment);
    vi.stubEnv('TIMESHEET_ACTIVITY_PREVIEW', '1');
    const { activitiesEnabled } = await loadRollout();

    expect(activitiesEnabled()).toBe(false);
    expect(mocks.uri).not.toHaveBeenCalled();
  });

  it.each(['0', 'true', '01', ' 1 ', '', undefined])('skips the preview URI with preview flag %j', async (flag) => {
    vi.stubEnv('TIMESHEET_ACTIVITY_PREVIEW', flag);
    const { activitiesEnabled } = await loadRollout();

    expect(activitiesEnabled()).toBe(false);
    expect(mocks.uri).not.toHaveBeenCalled();
  });

  const uriCases = [
    ['mongodb://localhost/', true],
    ['mongodb://127.0.0.1/db', true],
    ['mongodb://localhost:27017/db', true],
    ['mongodb://127.0.0.1:27017/', true],
    ['mongodb://localhost:99999/', true],
    ['mongodb://example.com/db', false],
    ['mongodb://localhost', false],
    ['mongodb://localhost:27017', false],
    ['mongodb://localhost?x=1', false],
    ['mongodb://localhost:/', false],
    ['mongodb://localhost:abc/', false],
    ['mongodb://localhost:-1/', false],
    ['mongodb://localhost.example.com/', false],
    ['mongodb://127.0.0.10/', false],
    ['mongodb://127.0.0.2/', false],
    ['mongodb://[::1]/', false],
    ['mongodb+srv://localhost/', false],
    ['mongodb://LOCALHOST/', false],
    ['mongodb://user:pass@localhost/', false],
    [' mongodb://localhost/', false],
    ['', false],
  ] as const;

  it.each(uriCases)('evaluates preview URI %j as %s', async (uri, expected) => {
    vi.stubEnv('TIMESHEET_ACTIVITY_PREVIEW', '1');
    mocks.uri.mockReturnValue(uri);
    const { activitiesEnabled } = await loadRollout();

    expect(activitiesEnabled()).toBe(expected);
    expect(mocks.uri).toHaveBeenCalledTimes(1);
  });
});
