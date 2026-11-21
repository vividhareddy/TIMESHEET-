/**
 * Managers' day-to-day task/activity updates for their team, uploaded as CSV batches.
 * Entirely separate from Timesheet: these records are informational and never feed into
 * timesheet hours, approvals or overtime.
 */
import { Schema, model, type InferSchemaType } from 'mongoose';
import { isoDate, js, jsonSchema, uuidId } from './common.js';

export const WORK_STATUSES = ['not_started', 'in_progress', 'completed', 'blocked'] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];

export const UPLOAD_BATCH_STATUSES = ['pending_review', 'imported', 'partially_imported', 'failed', 'cancelled'] as const;
export type UploadBatchStatus = (typeof UPLOAD_BATCH_STATUSES)[number];

export const UPLOAD_ROW_STATUSES = ['valid', 'invalid', 'imported', 'failed'] as const;
export type UploadRowStatus = (typeof UPLOAD_ROW_STATUSES)[number];

// ------------------------------------------------------------ work progress

/** One row = one employee's reported progress on one project for one calendar day. */
const workProgressSchema = new Schema(
  {
    _id: uuidId,
    organisationId: { type: String, required: true, ref: 'Organisation' },
    employeeId: { type: String, required: true, ref: 'Employee' },
    // Snapshotted at import time so history reads correctly even if the employee/project record later changes.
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
    nextDayPlan: { type: String, default: '', maxlength: 2000 },
    uploadedBy: { type: String, required: true, ref: 'Employee' },
    uploadBatchId: { type: String, required: true, ref: 'WorkProgressUploadBatch' },
  },
  { collection: 'work_progress', timestamps: true },
);
// One update per employee/project/day — also the duplicate-record guard for CSV imports.
workProgressSchema.index({ organisationId: 1, employeeId: 1, projectId: 1, workDate: 1 }, { name: 'work_progress_natural_key', unique: true });
workProgressSchema.index({ organisationId: 1, projectId: 1, workDate: 1 }, { name: 'work_progress_project_idx' });
workProgressSchema.index({ organisationId: 1, employeeId: 1, workDate: 1 }, { name: 'work_progress_employee_idx' });
workProgressSchema.index({ uploadBatchId: 1 }, { name: 'work_progress_batch_idx' });

export type WorkProgressDoc = InferSchemaType<typeof workProgressSchema>;
export const WorkProgressModel = model('WorkProgress', workProgressSchema);
export const workProgressValidator = jsonSchema(
  [
    'organisationId', 'employeeId', 'employeeCodeSnapshot', 'employeeNameSnapshot', 'projectId', 'projectCodeSnapshot',
    'workDate', 'taskTitle', 'workDescription', 'hoursSpent', 'workStatus', 'uploadedBy', 'uploadBatchId',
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
    nextDayPlan: js.string,
    uploadedBy: js.string,
    uploadBatchId: js.string,
  },
);

// --------------------------------------------------------- upload batches

/** Metadata + audit trail for one CSV upload (history, idempotency, validation summary counts). */
const uploadBatchSchema = new Schema(
  {
    _id: uuidId,
    organisationId: { type: String, required: true, ref: 'Organisation' },
    fileName: { type: String, required: true, maxlength: 200 },
    /** sha256 of the raw uploaded bytes — the idempotency key for "don't import the same file twice". */
    fileHash: { type: String, required: true, maxlength: 64 },
    uploadedBy: { type: String, required: true, ref: 'Employee' },
    totalRows: { type: Number, required: true, min: 0, default: 0 },
    validRows: { type: Number, required: true, min: 0, default: 0 },
    invalidRows: { type: Number, required: true, min: 0, default: 0 },
    importedRows: { type: Number, required: true, min: 0, default: 0 },
    failedRows: { type: Number, required: true, min: 0, default: 0 },
    status: { type: String, required: true, enum: UPLOAD_BATCH_STATUSES, default: 'pending_review' },
  },
  { collection: 'work_progress_upload_batches', timestamps: true },
);
uploadBatchSchema.index({ organisationId: 1, uploadedBy: 1, createdAt: -1 }, { name: 'work_progress_batches_uploader_idx' });
uploadBatchSchema.index({ organisationId: 1, fileHash: 1 }, { name: 'work_progress_batches_hash_idx' });

export type UploadBatchDoc = InferSchemaType<typeof uploadBatchSchema>;
export const UploadBatchModel = model('WorkProgressUploadBatch', uploadBatchSchema);
export const uploadBatchValidator = jsonSchema(
  ['organisationId', 'fileName', 'fileHash', 'uploadedBy', 'totalRows', 'validRows', 'invalidRows', 'importedRows', 'failedRows', 'status'],
  {
    organisationId: js.string,
    fileName: { bsonType: 'string', minLength: 1, maxLength: 200 },
    fileHash: { bsonType: 'string', minLength: 1, maxLength: 64 },
    uploadedBy: js.string,
    totalRows: js.number(0),
    validRows: js.number(0),
    invalidRows: js.number(0),
    importedRows: js.number(0),
    failedRows: js.number(0),
    status: js.enum(UPLOAD_BATCH_STATUSES),
  },
);

// ------------------------------------------------------------ upload rows

/**
 * The parsed + validated preview for one CSV data row, persisted so "confirm" never has to re-trust
 * client-supplied data — it only ever re-reads what the server itself already validated.
 */
const uploadRowSchema = new Schema(
  {
    _id: uuidId,
    batchId: { type: String, required: true, ref: 'WorkProgressUploadBatch' },
    rowNumber: { type: Number, required: true, min: 1 },
    status: { type: String, required: true, enum: UPLOAD_ROW_STATUSES },
    data: { type: Schema.Types.Mixed, required: true },
    errors: { type: [String], default: [] },
  },
  { collection: 'work_progress_upload_rows', timestamps: true },
);
uploadRowSchema.index({ batchId: 1, rowNumber: 1 }, { name: 'work_progress_rows_batch_row_key', unique: true });
uploadRowSchema.index({ batchId: 1, status: 1 }, { name: 'work_progress_rows_status_idx' });

export type UploadRowDoc = InferSchemaType<typeof uploadRowSchema>;
export const UploadRowModel = model('WorkProgressUploadRow', uploadRowSchema);
export const uploadRowValidator = jsonSchema(['batchId', 'rowNumber', 'status'], {
  batchId: js.string,
  rowNumber: { bsonType: 'number', minimum: 1 },
  status: js.enum(UPLOAD_ROW_STATUSES),
  errors: { bsonType: 'array', items: js.string },
});
