import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));

// Every env var config.ts reads. Cleared before each test so no value leaks in from the real
// backend/.env (loaded for every other test file) or from a previous test in this file.
const CONFIG_ENV_KEYS = [
  'MONGODB_URI', 'MONGODB_DB_NAME', 'JWT_SECRET', 'PORT', 'CORS_ORIGIN', 'APP_PUBLIC_URL', 'API_PUBLIC_URL',
  'LMS_URL', 'LMS_INTERNAL_PORT', 'LMS_UPSTREAM_URL', 'LMS_AUTOSTART', 'LMS_PYTHON', 'LMS_SSO_SECRET',
  'WORK_PROGRESS_MIN_HOURS', 'WORK_PROGRESS_MAX_HOURS', 'JWT_EXPIRES_IN', 'JWT_REMEMBER_EXPIRES_IN',
  'MONGODB_MAX_POOL_SIZE', 'PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD',
] as const;

const REQUIRED_ENV = {
  MONGODB_URI: 'mongodb://localhost:27017',
  MONGODB_DB_NAME: 'testdb',
  JWT_SECRET: 'a'.repeat(32),
};

class FakeExit extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

const originalEnv = { ...process.env };

/** Loads a fresh copy of config.ts under the given (exclusive) set of env vars. */
async function loadConfig(env: Record<string, string | undefined>) {
  for (const key of CONFIG_ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.resetModules();
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new FakeExit(code);
  }) as never);
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const mod = await import('../src/config.js');
    return { config: mod.config, exitSpy, errorSpy, exited: false as const };
  } catch (err) {
    if (err instanceof FakeExit) return { config: undefined, exitSpy, errorSpy, exited: true as const, exitCode: err.code };
    throw err;
  }
}

afterEach(() => {
  process.env = { ...originalEnv };
  vi.restoreAllMocks();
});

describe('required environment variables', () => {
  it('exits with code 1 and names every missing variable', async () => {
    const result = await loadConfig({});
    expect(result.exited).toBe(true);
    expect(result.exitCode).toBe(1);
    expect(result.errorSpy).toHaveBeenCalledWith(expect.stringContaining('MONGODB_URI, MONGODB_DB_NAME, JWT_SECRET'));
  });

  it('exits when only some required variables are missing', async () => {
    const result = await loadConfig({ MONGODB_URI: REQUIRED_ENV.MONGODB_URI });
    expect(result.exited).toBe(true);
    expect(result.errorSpy).toHaveBeenCalledWith(expect.stringContaining('MONGODB_DB_NAME, JWT_SECRET'));
  });

  it('does not exit once every required variable is present and valid', async () => {
    const result = await loadConfig(REQUIRED_ENV);
    expect(result.exited).toBe(false);
    expect(result.config).toBeDefined();
  });
});

describe('MONGODB_URI validation', () => {
  it('exits when the URI has neither the mongodb:// nor mongodb+srv:// prefix', async () => {
    const result = await loadConfig({ ...REQUIRED_ENV, MONGODB_URI: 'postgres://localhost/db' });
    expect(result.exited).toBe(true);
    expect(result.errorSpy).toHaveBeenCalledWith(expect.stringContaining('must start with'));
  });

  it('accepts a plain mongodb:// URI', async () => {
    const result = await loadConfig({ ...REQUIRED_ENV, MONGODB_URI: 'mongodb://localhost:27017' });
    expect(result.exited).toBe(false);
  });

  it('accepts a mongodb+srv:// URI', async () => {
    const result = await loadConfig({ ...REQUIRED_ENV, MONGODB_URI: 'mongodb+srv://cluster0.mongodb.net' });
    expect(result.exited).toBe(false);
  });
});

describe('JWT_SECRET validation', () => {
  it('exits when shorter than 32 characters', async () => {
    const result = await loadConfig({ ...REQUIRED_ENV, JWT_SECRET: 'too-short' });
    expect(result.exited).toBe(true);
    expect(result.errorSpy).toHaveBeenCalledWith(expect.stringContaining('JWT_SECRET must be at least 32 characters'));
  });

  it('accepts exactly 32 characters', async () => {
    const result = await loadConfig({ ...REQUIRED_ENV, JWT_SECRET: 'x'.repeat(32) });
    expect(result.exited).toBe(false);
    expect(result.config?.jwt.secret).toBe('x'.repeat(32));
  });
});

describe('LMS_SSO_SECRET validation', () => {
  it('exits when present but shorter than 32 characters', async () => {
    const result = await loadConfig({ ...REQUIRED_ENV, LMS_SSO_SECRET: 'short' });
    expect(result.exited).toBe(true);
    expect(result.errorSpy).toHaveBeenCalledWith(expect.stringContaining('LMS_SSO_SECRET must be at least 32 characters'));
  });

  it('does not exit when absent (optional)', async () => {
    const result = await loadConfig(REQUIRED_ENV);
    expect(result.exited).toBe(false);
    expect(result.config?.lms.ssoSecret).toBe('');
  });

  it('does not exit when present and long enough', async () => {
    const result = await loadConfig({ ...REQUIRED_ENV, LMS_SSO_SECRET: 'y'.repeat(32) });
    expect(result.exited).toBe(false);
    expect(result.config?.lms.ssoSecret).toBe('y'.repeat(32));
  });
});

describe('derived configuration values', () => {
  it('defaults the port to 5032 when PORT is unset or not a number', async () => {
    expect((await loadConfig(REQUIRED_ENV)).config?.port).toBe(5032);
    expect((await loadConfig({ ...REQUIRED_ENV, PORT: 'not-a-number' })).config?.port).toBe(5032);
  });

  it('uses PORT when it is a valid number', async () => {
    const result = await loadConfig({ ...REQUIRED_ENV, PORT: '4000' });
    expect(result.config?.port).toBe(4000);
  });

  it('defaults corsOrigin(s) to http://localhost:5032 when CORS_ORIGIN is unset', async () => {
    const result = await loadConfig(REQUIRED_ENV);
    expect(result.config?.corsOrigin).toBe('http://localhost:5032');
    expect(result.config?.corsOrigins).toEqual(['http://localhost:5032']);
  });

  it('splits a comma-separated CORS_ORIGIN into a trimmed allow-list, using the first as corsOrigin', async () => {
    const result = await loadConfig({ ...REQUIRED_ENV, CORS_ORIGIN: 'https://a.example.com, https://b.example.com ,, ' });
    expect(result.config?.corsOrigins).toEqual(['https://a.example.com', 'https://b.example.com']);
    expect(result.config?.corsOrigin).toBe('https://a.example.com');
  });

  it('trims a trailing slash from publicUrls.app and defaults it to corsOrigin', async () => {
    const result = await loadConfig({ ...REQUIRED_ENV, APP_PUBLIC_URL: 'https://app.example.com/' });
    expect(result.config?.publicUrls.app).toBe('https://app.example.com');
  });

  it('defaults publicUrls.api to http://localhost:<port> when API_PUBLIC_URL is unset', async () => {
    const result = await loadConfig({ ...REQUIRED_ENV, PORT: '4000' });
    expect(result.config?.publicUrls.api).toBe('http://localhost:4000');
  });

  it('defaults lms.url to <app public url>/lms when LMS_URL is unset', async () => {
    const result = await loadConfig({ ...REQUIRED_ENV, APP_PUBLIC_URL: 'https://app.example.com/' });
    expect(result.config?.lms.url).toBe('https://app.example.com/lms');
  });

  it('uses LMS_URL when explicitly set, trimming a trailing slash', async () => {
    const result = await loadConfig({ ...REQUIRED_ENV, LMS_URL: 'https://lms.example.com/' });
    expect(result.config?.lms.url).toBe('https://lms.example.com');
  });

  it('defaults lms.internalPort to 5007 and lms.upstreamUrl to the loopback address on that port', async () => {
    const result = await loadConfig(REQUIRED_ENV);
    expect(result.config?.lms.internalPort).toBe(5007);
    expect(result.config?.lms.upstreamUrl).toBe('http://127.0.0.1:5007');
  });

  it('uses LMS_UPSTREAM_URL when explicitly set, overriding the loopback default', async () => {
    const result = await loadConfig({ ...REQUIRED_ENV, LMS_UPSTREAM_URL: 'https://lms.example.com' });
    expect(result.config?.lms.upstreamUrl).toBe('https://lms.example.com');
  });

  it('defaults lms.autostart to true, false only when LMS_AUTOSTART is exactly "0"', async () => {
    expect((await loadConfig(REQUIRED_ENV)).config?.lms.autostart).toBe(true);
    expect((await loadConfig({ ...REQUIRED_ENV, LMS_AUTOSTART: '0' })).config?.lms.autostart).toBe(false);
    expect((await loadConfig({ ...REQUIRED_ENV, LMS_AUTOSTART: 'false' })).config?.lms.autostart).toBe(true);
  });

  it('defaults lms.python by platform, and honors LMS_PYTHON when set', async () => {
    const result = await loadConfig(REQUIRED_ENV);
    expect(result.config?.lms.python).toBe(process.platform === 'win32' ? 'python' : 'python3');
    expect((await loadConfig({ ...REQUIRED_ENV, LMS_PYTHON: 'python3.11' })).config?.lms.python).toBe('python3.11');
  });

  it('defaults workProgress bounds to 0/12 and parses valid overrides', async () => {
    expect((await loadConfig(REQUIRED_ENV)).config?.workProgress).toEqual({ minHours: 0, maxHours: 12 });
    const result = await loadConfig({ ...REQUIRED_ENV, WORK_PROGRESS_MIN_HOURS: '0.25', WORK_PROGRESS_MAX_HOURS: '10' });
    expect(result.config?.workProgress).toEqual({ minHours: 0.25, maxHours: 10 });
  });

  it('defaults jwt.expiresIn to 1h and jwt.rememberExpiresIn to 7d, honoring overrides', async () => {
    expect((await loadConfig(REQUIRED_ENV)).config?.jwt).toMatchObject({ expiresIn: '1h', rememberExpiresIn: '7d' });
    const result = await loadConfig({ ...REQUIRED_ENV, JWT_EXPIRES_IN: '8h', JWT_REMEMBER_EXPIRES_IN: '30d' });
    expect(result.config?.jwt).toMatchObject({ expiresIn: '8h', rememberExpiresIn: '30d' });
  });

  it('defaults mongo.maxPoolSize to 10 and clamps it to [1, 100]', async () => {
    expect((await loadConfig(REQUIRED_ENV)).config?.mongo.maxPoolSize).toBe(10);
    // 0 is falsy, so it falls through to the `|| 10` default rather than being clamped up to 1.
    expect((await loadConfig({ ...REQUIRED_ENV, MONGODB_MAX_POOL_SIZE: '0' })).config?.mongo.maxPoolSize).toBe(10);
    expect((await loadConfig({ ...REQUIRED_ENV, MONGODB_MAX_POOL_SIZE: '-5' })).config?.mongo.maxPoolSize).toBe(1);
    expect((await loadConfig({ ...REQUIRED_ENV, MONGODB_MAX_POOL_SIZE: '500' })).config?.mongo.maxPoolSize).toBe(100);
    expect((await loadConfig({ ...REQUIRED_ENV, MONGODB_MAX_POOL_SIZE: '25.9' })).config?.mongo.maxPoolSize).toBe(25);
  });

  it('carries the full MONGODB_URI (including credentials) through to config.mongo.uri, and the db name', async () => {
    const uri = 'mongodb+srv://user:p%40ss@cluster0.mongodb.net/?retryWrites=true';
    const result = await loadConfig({ ...REQUIRED_ENV, MONGODB_URI: uri, MONGODB_DB_NAME: 'prod_db' });
    expect(result.config?.mongo.uri).toBe(uri);
    expect(result.config?.mongo.dbName).toBe('prod_db');
  });

  it('defaults the legacy Postgres settings to empty/standard values when unset', async () => {
    const result = await loadConfig(REQUIRED_ENV);
    expect(result.config?.db).toEqual({ host: '', port: 5432, database: '', user: '', password: '' });
  });

  it('reads the legacy Postgres settings when set', async () => {
    const result = await loadConfig({
      ...REQUIRED_ENV, PGHOST: 'db.internal', PGPORT: '6543', PGDATABASE: 'legacy', PGUSER: 'svc', PGPASSWORD: 'secret',
    });
    expect(result.config?.db).toEqual({ host: 'db.internal', port: 6543, database: 'legacy', user: 'svc', password: 'secret' });
  });
});
