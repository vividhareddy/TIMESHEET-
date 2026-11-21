/**
 * Parses and validates an uploaded Work Progress CSV. DB lookups (which employees/projects/allocations
 * exist, which natural keys are already imported) are resolved by the caller into plain Maps/Sets and
 * passed in as a ValidationContext, so this module itself never touches the database and is fully
 * unit-testable on its own.
 */
import { parse } from 'csv-parse/sync';
import { isISODateString } from '../models/common.js';

export const WORK_STATUSES = ['not_started', 'in_progress', 'completed', 'blocked'] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];

const STATUS_ALIASES: Record<string, WorkStatus> = {
  'not started': 'not_started',
  not_started: 'not_started',
  notstarted: 'not_started',
  'in progress': 'in_progress',
  in_progress: 'in_progress',
  inprogress: 'in_progress',
  completed: 'completed',
  complete: 'completed',
  done: 'completed',
  blocked: 'blocked',
  block: 'blocked',
};

export function normalizeStatus(raw: string): WorkStatus | null {
  return STATUS_ALIASES[raw.trim().toLowerCase()] ?? null;
}

export const REQUIRED_COLUMNS = [
  'employee_id', 'employee_name', 'project_code', 'work_date', 'task_title',
  'work_description', 'hours_spent', 'work_status', 'blockers', 'next_day_plan',
] as const;

export interface ParsedCsv {
  headers: string[];
  rows: Record<string, string>[];
}

/** Tokenizes with csv-parse (quotes, embedded commas, multiline fields, UTF-8) — never a plain string split. */
export function parseCsv(input: Buffer | string): ParsedCsv {
  const raw = parse(input, { bom: true, skip_empty_lines: true, relax_column_count: true, trim: false }) as string[][];
  if (raw.length === 0) return { headers: [], rows: [] };
  const headers = raw[0]!.map((h) => h.trim());
  const rows = raw.slice(1).map((line) => Object.fromEntries(headers.map((h, i) => [h, (line[i] ?? '').trim()])));
  return { headers, rows };
}

export function missingColumns(headers: string[]): string[] {
  const present = new Set(headers.map((h) => h.trim().toLowerCase()));
  return REQUIRED_COLUMNS.filter((c) => !present.has(c));
}

export interface EmployeeLookup {
  id: string;
  name: string;
  status: string;
}

export interface ProjectLookup {
  id: string;
  managerId: string;
  status: string;
}

export interface AllocationRange {
  startDate: string;
  endDate: string;
}

export interface ValidationContext {
  /** Keyed by employeeCode, upper-cased. */
  employeesByCode: Map<string, EmployeeLookup>;
  /** Keyed by projectCode, upper-cased. */
  projectsByCode: Map<string, ProjectLookup>;
  /** Keyed by `${employeeId}|${projectId}`. */
  allocations: Map<string, AllocationRange[]>;
  /** Natural keys (`${employeeId}|${projectId}|${workDate}`) already imported into work_progress. */
  existingKeys: Set<string>;
  /** Project ids the uploader may report progress for; 'all' for admins. */
  allowedProjectIds: Set<string> | 'all';
  minHours: number;
  maxHours: number;
  /** Today as an ISO date (YYYY-MM-DD); injectable so tests don't depend on the real clock. */
  today: string;
}

export interface ValidatedRowData {
  employeeCode: string;
  employeeName: string;
  projectCode: string;
  workDate: string;
  taskTitle: string;
  workDescription: string;
  hoursSpent: number | null;
  workStatus: WorkStatus | null;
  blockers: string;
  nextDayPlan: string;
  employeeId: string | null;
  projectId: string | null;
}

export interface ValidatedRow {
  rowNumber: number;
  status: 'valid' | 'invalid';
  errors: string[];
  data: ValidatedRowData;
}

export const naturalKey = (employeeId: string, projectId: string, workDate: string): string => `${employeeId}|${projectId}|${workDate}`;

function validateOneRow(raw: Record<string, string>, rowNumber: number, ctx: ValidationContext, seen: Set<string>): ValidatedRow {
  const errors: string[] = [];
  const employeeCode = (raw.employee_id ?? '').trim();
  const employeeName = (raw.employee_name ?? '').trim();
  const projectCode = (raw.project_code ?? '').trim();
  const workDateRaw = (raw.work_date ?? '').trim();
  const taskTitle = (raw.task_title ?? '').trim();
  const workDescription = (raw.work_description ?? '').trim();
  const hoursRaw = (raw.hours_spent ?? '').trim();
  const statusRaw = (raw.work_status ?? '').trim();
  const blockers = (raw.blockers ?? '').trim();
  const nextDayPlan = (raw.next_day_plan ?? '').trim();

  if (!employeeCode) errors.push('employee_id is required.');
  if (!employeeName) errors.push('employee_name is required.');
  if (!projectCode) errors.push('project_code is required.');
  if (!workDateRaw) errors.push('work_date is required.');
  if (!taskTitle) errors.push('task_title is required.');
  if (!workDescription) errors.push('work_description is required.');
  if (!hoursRaw) errors.push('hours_spent is required.');
  if (!statusRaw) errors.push('work_status is required.');

  const employee = employeeCode ? ctx.employeesByCode.get(employeeCode.toUpperCase()) : undefined;
  if (employeeCode && !employee) errors.push(`employee_id "${employeeCode}" was not found.`);
  else if (employee && employee.status !== 'active') errors.push(`employee_id "${employeeCode}" is not an active employee.`);
  else if (employee && employeeName && employee.name.trim().toLowerCase() !== employeeName.toLowerCase()) {
    errors.push(`employee_name "${employeeName}" does not match the record for ${employeeCode} ("${employee.name}").`);
  }

  const project = projectCode ? ctx.projectsByCode.get(projectCode.toUpperCase()) : undefined;
  if (projectCode && !project) errors.push(`project_code "${projectCode}" was not found.`);
  if (project && ctx.allowedProjectIds !== 'all' && !ctx.allowedProjectIds.has(project.id)) {
    errors.push(`You are not authorized to upload progress for project "${projectCode}".`);
  }

  let workDate = '';
  if (workDateRaw) {
    if (!isISODateString(workDateRaw)) errors.push('work_date must be a valid date (YYYY-MM-DD).');
    else if (workDateRaw > ctx.today) errors.push('work_date cannot be in the future.');
    else workDate = workDateRaw;
  }

  if (employee && project && workDate) {
    const ranges = ctx.allocations.get(`${employee.id}|${project.id}`) ?? [];
    const allocated = ranges.some((r) => workDate >= r.startDate && workDate <= r.endDate);
    if (!allocated) errors.push(`${employeeCode} is not allocated to project "${projectCode}" on ${workDate}.`);
  }

  let hoursSpent: number | null = null;
  if (hoursRaw) {
    const n = Number(hoursRaw);
    if (!Number.isFinite(n)) errors.push('hours_spent must be a number.');
    else if (n < ctx.minHours || n > ctx.maxHours) errors.push(`hours_spent must be between ${ctx.minHours} and ${ctx.maxHours}.`);
    else hoursSpent = n;
  }

  const workStatus = statusRaw ? normalizeStatus(statusRaw) : null;
  if (statusRaw && !workStatus) errors.push(`work_status "${statusRaw}" must be one of Not Started, In Progress, Completed, Blocked.`);

  if (taskTitle.length > 200) errors.push('task_title must be at most 200 characters.');
  if (workDescription.length > 4000) errors.push('work_description must be at most 4000 characters.');

  if (employee && project && workDate) {
    const key = naturalKey(employee.id, project.id, workDate);
    if (seen.has(key)) errors.push('Duplicate row: the same employee, project and date appear more than once in this file.');
    else seen.add(key);
    if (ctx.existingKeys.has(key)) errors.push('A work progress record for this employee, project and date has already been imported.');
  }

  return {
    rowNumber,
    status: errors.length ? 'invalid' : 'valid',
    errors,
    data: {
      employeeCode,
      employeeName,
      projectCode,
      workDate: workDate || workDateRaw,
      taskTitle,
      workDescription,
      hoursSpent,
      workStatus,
      blockers,
      nextDayPlan,
      employeeId: employee?.id ?? null,
      projectId: project?.id ?? null,
    },
  };
}

export interface ValidationResult {
  rows: ValidatedRow[];
  validCount: number;
  invalidCount: number;
}

export function validateRows(rawRows: Record<string, string>[], ctx: ValidationContext): ValidationResult {
  const seen = new Set<string>();
  const rows = rawRows.map((raw, i) => validateOneRow(raw, i + 1, ctx, seen));
  return {
    rows,
    validCount: rows.filter((r) => r.status === 'valid').length,
    invalidCount: rows.filter((r) => r.status === 'invalid').length,
  };
}
