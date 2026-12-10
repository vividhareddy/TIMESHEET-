import { describe, expect, it, vi } from 'vitest';
vi.mock('../src/config.js', () => ({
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

import {
  buildDatasets,
  validateDatasets,
  verifyDataset,
  writeDataset,
  type Dataset,
  type Tables,
} from '../src/scripts/migratePgToMongo.js';

const emptyRows = (): Tables => ({
  organisations: [],
  departments: [],
  work_locations: [],
  calendars: [],
  holidays: [],
  employees: [],
  projects: [],
  allocations: [],
  timesheets: [],
  timesheet_entries: [],
  timesheet_events: [],
  leave_requests: [],
  overtime_requests: [],
  revoked_tokens: [],
});

const validDataset = (name: string, docs: Dataset['docs']): Dataset => ({
  name,
  docs,
  sourceRows: docs.length,
  model: class {
    validate() {
      return Promise.resolve();
    }
  } as unknown as Dataset['model'],
});

describe('buildDatasets', () => {
  it('embeds timesheet entries in position order and counts the source rows', () => {
    const rows = emptyRows();
    rows.timesheets.push({
      id: 'timesheet-1',
      organisation_id: 'organisation-1',
      employee_id: 'employee-1',
      week_start: '2026-11-30',
      submitted_at: null,
      created_at: new Date('2026-12-01T00:00:00Z'),
      updated_at: new Date('2026-12-01T00:00:00Z'),
    });
    rows.timesheet_entries.push(
      { timesheet_id: 'timesheet-1', project_id: 'project-later', position: 2, hours: ['1', '0', '0', '0', '0', '0', '0'], status: 'draft' },
      { timesheet_id: 'timesheet-1', project_id: 'project-first', position: 1, hours: ['2', '0', '0', '0', '0', '0', '0'], status: 'draft' },
    );

    const timesheets = buildDatasets(rows).find(({ name }) => name === 'timesheets')!;

    expect(timesheets.sourceRows).toBe(3);
    expect(timesheets.docs[0]!.entries).toMatchObject([
      { projectId: 'project-first', hours: [2, 0, 0, 0, 0, 0, 0] },
      { projectId: 'project-later', hours: [1, 0, 0, 0, 0, 0, 0] },
    ]);
  });
});

describe('validateDatasets', () => {
  it('accepts valid documents and resolved references across every collection', async () => {
    const datasets = [
      validDataset('organisations', [{ _id: 'org-1' }]),
      validDataset('departments', [{ _id: 'dept-1', organisationId: 'org-1' }]),
      validDataset('work_locations', [{ _id: 'location-1', organisationId: 'org-1', defaultCalendarId: 'calendar-1' }]),
      validDataset('calendars', [{ _id: 'calendar-1', organisationId: 'org-1' }]),
      validDataset('holidays', [{ _id: 'holiday-1', calendarId: 'calendar-1' }]),
      validDataset('employees', [{ _id: 'employee-1', organisationId: 'org-1', calendarId: 'calendar-1', managerId: null }]),
      validDataset('projects', [{ _id: 'project-1', organisationId: 'org-1', managerId: 'employee-1' }]),
      validDataset('allocations', [{
        _id: 'allocation-1', organisationId: 'org-1', employeeId: 'employee-1', projectId: 'project-1', createdBy: null,
      }]),
      validDataset('timesheets', [{
        _id: 'timesheet-1', organisationId: 'org-1', employeeId: 'employee-1',
        entries: [{ projectId: 'project-1', reviewedBy: 'employee-1' }],
      }]),
      validDataset('timesheet_events', [{
        _id: 'event-1', timesheetId: 'timesheet-1', actorId: 'employee-1', projectId: null,
      }]),
      validDataset('leave_requests', [{
        _id: 'leave-1', organisationId: 'org-1', employeeId: 'employee-1', reviewerId: null,
      }]),
      validDataset('overtime_requests', [{
        _id: 'overtime-1', organisationId: 'org-1', employeeId: 'employee-1', projectId: 'project-1',
        timesheetId: 'timesheet-1', reviewerId: 'employee-1',
      }]),
      validDataset('revoked_tokens', [{ _id: 'token-1' }]),
    ];

    await expect(validateDatasets(datasets)).resolves.toEqual([]);
  });

  it('reports references to collections without a matching document', async () => {
    const rows = emptyRows();
    rows.holidays.push({
      id: 'holiday-1',
      calendar_id: 'missing-calendar',
      date: '2026-12-25',
      name: 'Holiday',
      type: 'public',
    });

    const problems = await validateDatasets(buildDatasets(rows), rows);

    expect(problems).toContain('holidays holiday-1: calendarId → missing calendars missing-calendar');
  });

  it('reports Mongoose schema validation errors', async () => {
    const rows = emptyRows();
    rows.holidays.push({
      id: 'invalid-holiday',
      calendar_id: 'calendar-1',
      date: '2026-12-25',
      name: 'Holiday',
      type: 'invalid',
    });

    const problems = await validateDatasets(buildDatasets(rows));

    expect(problems.some((problem) => problem.includes('not a valid enum value for path `type`'))).toBe(true);
  });

  it('reports source timesheet entries that were not embedded in a timesheet', async () => {
    const rows = emptyRows();
    rows.timesheet_entries.push({
      timesheet_id: 'missing-timesheet',
      project_id: 'project-1',
      position: 1,
      hours: [1, 0, 0, 0, 0, 0, 0],
      status: 'draft',
    });

    const problems = await validateDatasets(buildDatasets(rows), rows);

    expect(problems).toContain('timesheet_entries: 1 rows in PostgreSQL but 0 embedded entries');
  });
});

describe('writeDataset', () => {
  it('uses insert-only upserts by default and counts documents already present', async () => {
    const bulkWrite = vi.fn().mockResolvedValue({ upsertedCount: 1, modifiedCount: 0 });
    const dataset = {
      name: 'sample',
      docs: [{ _id: 'doc-1', value: 'new' }, { _id: 'doc-2', value: 'existing' }],
      sourceRows: 2,
      model: { collection: { bulkWrite } },
    } as unknown as Dataset;

    await expect(writeDataset(dataset, false)).resolves.toEqual({ inserted: 1, replaced: 0, kept: 1 });
    expect(bulkWrite).toHaveBeenCalledWith([
      { updateOne: { filter: { _id: 'doc-1' }, update: { $setOnInsert: { value: 'new' } }, upsert: true } },
      { updateOne: { filter: { _id: 'doc-2' }, update: { $setOnInsert: { value: 'existing' } }, upsert: true } },
    ], { ordered: false });
  });

  it('replaces documents when overwrite is enabled', async () => {
    const bulkWrite = vi.fn().mockResolvedValue({ upsertedCount: 0, modifiedCount: 1 });
    const dataset = {
      name: 'sample',
      docs: [{ _id: 'doc-1', value: 'replacement' }],
      sourceRows: 1,
      model: { collection: { bulkWrite } },
    } as unknown as Dataset;

    await expect(writeDataset(dataset, true)).resolves.toEqual({ inserted: 0, replaced: 1, kept: 0 });
    expect(bulkWrite).toHaveBeenCalledWith([
      { replaceOne: { filter: { _id: 'doc-1' }, replacement: { value: 'replacement' }, upsert: true } },
    ], { ordered: false });
  });
});

describe('verifyDataset', () => {
  it('reports missing, different, and extra records while ignoring volatile fields', async () => {
    const date = new Date('2026-12-01T00:00:00Z');
    const docs = [
      { _id: 'same', value: 'unchanged', createdAt: date, __v: 0, lastLoginAt: null },
      { _id: 'different', value: 'source value' },
      { _id: 'missing', value: 'not stored' },
    ];
    const storedDocs = [
      { _id: 'same', value: 'unchanged', createdAt: new Date(date.getTime()), __v: 3, lastLoginAt: new Date() },
      { _id: 'different', value: 'changed' },
      { _id: 'extra', value: 'not in source' },
    ];
    const model = {
      collection: {
        find: () => ({
          async *[Symbol.asyncIterator]() {
            yield* storedDocs;
          },
        }),
      },
    };
    const dataset = { name: 'sample', docs, sourceRows: docs.length, model } as unknown as Dataset;

    await expect(verifyDataset(dataset)).resolves.toEqual({
      name: 'sample',
      source: 3,
      found: 2,
      missing: ['missing'],
      different: ['different'],
      extra: 1,
    });
  });
});
