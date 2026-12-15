import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ query: vi.fn() }));

vi.mock('../src/db.js', () => ({ pool: { query: mocks.query } }));

const { ensureSchema } = await import('../src/schema.js');

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.resetAllMocks();
});

describe('ensureSchema', () => {
  it('runs the schema SQL against the pool exactly once', async () => {
    mocks.query.mockResolvedValue(undefined);
    await ensureSchema();
    expect(mocks.query).toHaveBeenCalledTimes(1);
    expect(typeof mocks.query.mock.calls[0]![0]).toBe('string');
  });

  it('includes the core tables this API depends on', async () => {
    mocks.query.mockResolvedValue(undefined);
    await ensureSchema();
    const sql = mocks.query.mock.calls[0]![0] as string;
    for (const table of ['organisations', 'employees', 'projects', 'allocations', 'timesheets', 'timesheet_events', 'leave_requests', 'overtime_requests', 'revoked_tokens']) {
      expect(sql).toContain(table);
    }
  });

  it('uses idempotent, non-destructive DDL (CREATE ... IF NOT EXISTS, never DROP a business table)', async () => {
    mocks.query.mockResolvedValue(undefined);
    await ensureSchema();
    const sql = mocks.query.mock.calls[0]![0] as string;
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS organisations/);
    expect(sql).not.toMatch(/DROP TABLE (?!IF EXISTS sessions)/);
  });

  it('propagates a query failure to the caller', async () => {
    mocks.query.mockRejectedValue(new Error('connection refused'));
    await expect(ensureSchema()).rejects.toThrow('connection refused');
  });
});
