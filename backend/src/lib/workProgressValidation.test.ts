import { describe, expect, it } from 'vitest';
import {
  type AllocationRange, type EmployeeLookup, type ProjectLookup, type ValidationContext,
  missingColumns, naturalKey, parseCsv, validateRows,
} from './workProgressValidation.js';

const EMPLOYEES: [string, EmployeeLookup][] = [
  ['STX001', { id: 'emp-1', name: 'Rahul', status: 'active' }],
  ['STX002', { id: 'emp-2', name: 'Priya', status: 'active' }],
  ['STX003', { id: 'emp-3', name: 'Kiran', status: 'active' }],
  ['STX004', { id: 'emp-4', name: 'Inactive Ivan', status: 'inactive' }],
];

const PROJECTS: [string, ProjectLookup][] = [
  ['STX-LMS-001', { id: 'proj-lms', managerId: 'mgr-1', status: 'active' }],
  ['STX-TS-001', { id: 'proj-ts', managerId: 'mgr-1', status: 'active' }],
  ['STX-AI-001', { id: 'proj-ai', managerId: 'mgr-2', status: 'active' }],
];

const ALLOCATIONS: [string, AllocationRange[]][] = [
  ['emp-1|proj-lms', [{ startDate: '2026-01-01', endDate: '2026-12-31' }]],
  ['emp-2|proj-ts', [{ startDate: '2026-01-01', endDate: '2026-12-31' }]],
  ['emp-3|proj-ai', [{ startDate: '2026-01-01', endDate: '2026-12-31' }]],
];

function baseContext(overrides: Partial<ValidationContext> = {}): ValidationContext {
  return {
    employeesByCode: new Map(EMPLOYEES),
    projectsByCode: new Map(PROJECTS),
    allocations: new Map(ALLOCATIONS),
    existingKeys: new Set(),
    allowedProjectIds: 'all',
    minHours: 0,
    maxHours: 12,
    today: '2026-11-20',
    ...overrides,
  };
}

const SAMPLE_CSV = [
  'employee_id,employee_name,project_code,work_date,task_title,work_description,hours_spent,work_status,blockers,next_day_plan',
  'STX001,Rahul,STX-LMS-001,2026-11-20,Course Dashboard,Completed dashboard API integration,5,Completed,None,Begin testing',
  'STX002,Priya,STX-TS-001,2026-11-20,Timesheet UI,Working on dashboard responsiveness,4,In Progress,None,Complete responsive layout',
  'STX003,Kiran,STX-AI-001,2026-11-20,AI Integration,Integration testing delayed,3,Blocked,API credentials pending,Resume integration testing',
].join('\n');

describe('parseCsv', () => {
  it('parses the spec sample (scenario 1: multiple employees)', () => {
    const { headers, rows } = parseCsv(SAMPLE_CSV);
    expect(missingColumns(headers)).toEqual([]);
    expect(rows).toHaveLength(3);
    const result = validateRows(rows, baseContext());
    expect(result.validCount).toBe(3);
    expect(result.invalidCount).toBe(0);
  });

  it('accepts multiple projects in one file (scenario 2)', () => {
    const { rows } = parseCsv(SAMPLE_CSV);
    const projectCodes = new Set(rows.map((r) => r.project_code));
    expect(projectCodes.size).toBe(3);
  });

  it('scenario 11: an empty CSV parses to zero rows', () => {
    const { headers, rows } = parseCsv('');
    expect(headers).toEqual([]);
    expect(rows).toEqual([]);
  });

  it('scenario 12: quoted, comma-containing and multiline fields are tokenized, not string-split', () => {
    const csv = [
      'employee_id,employee_name,project_code,work_date,task_title,work_description,hours_spent,work_status,blockers,next_day_plan',
      'STX001,Rahul,STX-LMS-001,2026-11-20,"Dashboard, v2","Line one\nLine two, with a comma",5,Completed,None,"Next, steps"',
    ].join('\n');
    const { rows } = parseCsv(csv);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.task_title).toBe('Dashboard, v2');
    expect(rows[0]!.work_description).toBe('Line one\nLine two, with a comma');
    expect(rows[0]!.next_day_plan).toBe('Next, steps');
    const result = validateRows(rows, baseContext());
    expect(result.rows[0]!.status).toBe('valid');
  });
});

describe('missingColumns', () => {
  it('scenario 8: reports every missing required column', () => {
    const headers = ['employee_id', 'employee_name', 'project_code', 'work_date'];
    expect(missingColumns(headers)).toEqual(['task_title', 'work_description', 'hours_spent', 'work_status', 'blockers', 'next_day_plan']);
  });

  it('is case-insensitive and order-independent', () => {
    const headers = [...parseCsv(SAMPLE_CSV).headers].reverse().map((h) => h.toUpperCase());
    expect(missingColumns(headers)).toEqual([]);
  });
});

describe('validateRows', () => {
  const validRow = () => ({
    employee_id: 'STX001',
    employee_name: 'Rahul',
    project_code: 'STX-LMS-001',
    work_date: '2026-11-20',
    task_title: 'Course Dashboard',
    work_description: 'Completed dashboard API integration',
    hours_spent: '5',
    work_status: 'Completed',
    blockers: 'None',
    next_day_plan: 'Begin testing',
  });

  it('scenario 3: rejects an unknown employee_id', () => {
    const row = { ...validRow(), employee_id: 'STX999' };
    const result = validateRows([row], baseContext());
    expect(result.rows[0]!.status).toBe('invalid');
    expect(result.rows[0]!.errors.some((e) => e.includes('was not found'))).toBe(true);
  });

  it('rejects an inactive employee', () => {
    const row = { ...validRow(), employee_id: 'STX004', employee_name: 'Inactive Ivan' };
    const result = validateRows([row], baseContext());
    expect(result.rows[0]!.status).toBe('invalid');
    expect(result.rows[0]!.errors.some((e) => e.includes('not an active employee'))).toBe(true);
  });

  it('flags an employee_name mismatch', () => {
    const row = { ...validRow(), employee_name: 'Someone Else' };
    const result = validateRows([row], baseContext());
    expect(result.rows[0]!.errors.some((e) => e.includes('does not match'))).toBe(true);
  });

  it('scenario 4: rejects an unknown project_code', () => {
    const row = { ...validRow(), project_code: 'STX-NOPE-001' };
    const result = validateRows([row], baseContext());
    expect(result.rows[0]!.status).toBe('invalid');
    expect(result.rows[0]!.errors.some((e) => e.includes('was not found'))).toBe(true);
  });

  it('scenario 5: rejects an employee not allocated to the project', () => {
    const row = { ...validRow(), project_code: 'STX-AI-001' };
    const result = validateRows([row], baseContext());
    expect(result.rows[0]!.status).toBe('invalid');
    expect(result.rows[0]!.errors.some((e) => e.includes('is not allocated'))).toBe(true);
  });

  it('manager scope (defense in depth): rejects a project outside the uploader\'s managed projects', () => {
    const row = validRow();
    const result = validateRows([row], baseContext({ allowedProjectIds: new Set(['proj-ts']) }));
    expect(result.rows[0]!.errors.some((e) => e.includes('not authorized'))).toBe(true);
  });

  it('scenario 6: rejects a malformed and a future work_date', () => {
    const malformed = validateRows([{ ...validRow(), work_date: '20-11-2026' }], baseContext());
    expect(malformed.rows[0]!.errors.some((e) => e.includes('valid date'))).toBe(true);

    const future = validateRows([{ ...validRow(), work_date: '2099-01-01' }], baseContext());
    expect(future.rows[0]!.errors.some((e) => e.includes('cannot be in the future'))).toBe(true);
  });

  it('scenario 7: rejects non-numeric and out-of-range hours_spent', () => {
    const nonNumeric = validateRows([{ ...validRow(), hours_spent: 'five' }], baseContext());
    expect(nonNumeric.rows[0]!.errors.some((e) => e.includes('must be a number'))).toBe(true);

    const tooHigh = validateRows([{ ...validRow(), hours_spent: '99' }], baseContext());
    expect(tooHigh.rows[0]!.errors.some((e) => e.includes('between'))).toBe(true);

    const negative = validateRows([{ ...validRow(), hours_spent: '-1' }], baseContext());
    expect(negative.rows[0]!.errors.some((e) => e.includes('between'))).toBe(true);
  });

  it('rejects an unrecognised work_status', () => {
    const result = validateRows([{ ...validRow(), work_status: 'Cancelled' }], baseContext());
    expect(result.rows[0]!.errors.some((e) => e.includes('must be one of'))).toBe(true);
  });

  it('scenario 9: flags an intra-file duplicate (same employee+project+date twice)', () => {
    const row = validRow();
    const result = validateRows([row, { ...row }], baseContext());
    expect(result.rows[0]!.status).toBe('valid');
    expect(result.rows[1]!.status).toBe('invalid');
    expect(result.rows[1]!.errors.some((e) => e.includes('Duplicate row'))).toBe(true);
  });

  it('scenario 10: flags a row that was already imported in a previous upload', () => {
    const row = validRow();
    const existingKeys = new Set([naturalKey('emp-1', 'proj-lms', '2026-11-20')]);
    const result = validateRows([row], baseContext({ existingKeys }));
    expect(result.rows[0]!.status).toBe('invalid');
    expect(result.rows[0]!.errors.some((e) => e.includes('already been imported'))).toBe(true);
  });

  it('collects every applicable error on one row, not just the first', () => {
    const row = { ...validRow(), employee_id: 'STX999', hours_spent: 'nope', work_status: 'Cancelled' };
    const result = validateRows([row], baseContext());
    expect(result.rows[0]!.errors.length).toBeGreaterThanOrEqual(3);
  });

  it('never silently skips a row with missing required fields', () => {
    const result = validateRows([{}], baseContext());
    expect(result.rows[0]!.status).toBe('invalid');
    expect(result.rows[0]!.errors.length).toBeGreaterThan(0);
  });
});
