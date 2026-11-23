/**
 * Employees' day-to-day task/activity updates for their own projects, entered directly (one record per
 * submission). Entirely separate from Timesheet: these records are informational and never feed into
 * timesheet hours, approvals or overtime.
 */
import { Schema, model, type InferSchemaType } from 'mongoose';
import { isoDate, js, jsonSchema, uuidId } from './common.js';

export const WORK_STATUSES = ['not_started', 'in_progress', 'completed', 'blocked'] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];

/** One row = one employee's reported progress on one project for one calendar day. */
const workProgressSchema = new Schema(
  {
    _id: uuidId,
    organisationId: { type: String, required: true, ref: 'Organisation' },
    employeeId: { type: String, required: true, ref: 'Employee' },
    // Snapshotted at submission time so history reads correctly even if the employee/project record later changes.
    employeeCodeSnapshot: { type: String, required: true, maxlength: 20 },
    employeeNameSnapshot: { type: String, required: true, maxlength: 100 },
    projectId: { type: String, required: true, ref: 'Project' },
    projectCodeSnapshot: { type: String, required: true, maxlength: 20 },
    workDate: isoDate(),
    taskTitle: { type: String, required: true, trim: true, maxlength: 200 },
    workDescription: { type: String, required: true, trim: true, maxlength: 4000 },
    hoursSpent: { type: Number, required: true, min: 0, max: 24 },
    workStatus: { type: String, required: true, enum: WORK_STATUSES },
    blockers: { type: String, default: '', maxlength: 2000 },
  },
  { collection: 'work_progress', timestamps: true },
);
// One update per employee/project/day — also the duplicate-record guard.
workProgressSchema.index({ organisationId: 1, employeeId: 1, projectId: 1, workDate: 1 }, { name: 'work_progress_natural_key', unique: true });
workProgressSchema.index({ organisationId: 1, projectId: 1, workDate: 1 }, { name: 'work_progress_project_idx' });
workProgressSchema.index({ organisationId: 1, employeeId: 1, workDate: 1 }, { name: 'work_progress_employee_idx' });

export type WorkProgressDoc = InferSchemaType<typeof workProgressSchema>;
export const WorkProgressModel = model('WorkProgress', workProgressSchema);
export const workProgressValidator = jsonSchema(
  [
    'organisationId', 'employeeId', 'employeeCodeSnapshot', 'employeeNameSnapshot', 'projectId', 'projectCodeSnapshot',
    'workDate', 'taskTitle', 'workDescription', 'hoursSpent', 'workStatus',
  ],
  {
    organisationId: js.string,
    employeeId: js.string,
    employeeCodeSnapshot: { bsonType: 'string', minLength: 1, maxLength: 20 },
    employeeNameSnapshot: { bsonType: 'string', minLength: 1, maxLength: 100 },
    projectId: js.string,
    projectCodeSnapshot: { bsonType: 'string', minLength: 1, maxLength: 20 },
    workDate: js.isoDate,
    taskTitle: { bsonType: 'string', minLength: 1, maxLength: 200 },
    workDescription: { bsonType: 'string', minLength: 1, maxLength: 4000 },
    hoursSpent: js.number(0, 24),
    workStatus: js.enum(WORK_STATUSES),
    blockers: js.string,
  },
);
