/** Leave requests, overtime requests and revoked (signed-out) JWTs. */
import { Schema, model, type InferSchemaType } from 'mongoose';
import { isoDate, js, jsonSchema, mondayDate, uuidId } from './common.js';

// ----------------------------------------------------------- leave requests

/**
 * 'withdrawn' is frozen: it is never written by new code (kept only so historical documents keep
 * validating) — an employee cancelling a pending request now gets 'cancelled', same as a manager/admin
 * cancelling an approved one, so both are visible to the employee with one consistent status.
 */
export const LEAVE_STATUSES = ['pending', 'approved', 'rejected', 'withdrawn', 'cancelled'] as const;
export const LEAVE_DURATIONS = ['full', 'half'] as const;
export const HALF_SESSIONS = ['morning', 'afternoon'] as const;

/**
 * One row per calendar day of leave. A multi-day request is several rows sharing `groupId`, reviewed
 * and cancelled together — this keeps every per-day working-day/holiday rule in lib/workCalc.ts, and
 * the one-live-request-per-day unique index below, completely unchanged for a date range.
 */
const leaveRequestSchema = new Schema(
  {
    _id: uuidId,
    organisationId: { type: String, required: true, ref: 'Organisation' },
    employeeId: { type: String, required: true, ref: 'Employee' },
    /** Null for a leave request predating leave types; shown as "Leave" with no category in that case. */
    leaveTypeId: { type: String, default: null, ref: 'LeaveType' },
    /** Shares one id with every other day of the same Apply Leave submission (including single-day ones). */
    groupId: { type: String, default: null },
    date: isoDate(),
    duration: { type: String, required: true, enum: LEAVE_DURATIONS },
    halfSession: { type: String, default: null, enum: [...HALF_SESSIONS, null] },
    /** Hours deducted from expected timesheet hours for this day (see lib/workCalc.ts). */
    hours: { type: Number, required: true, min: [0.01, 'hours must be above 0.'] },
    /** Days deducted from the leave balance for this one day: 1 (full) or 0.5 (half). Independent of `hours`. */
    days: { type: Number, required: true, default: 1, min: 0.5, max: 1 },
    reason: { type: String, required: true },
    status: { type: String, required: true, enum: LEAVE_STATUSES, default: 'pending' },
    appliedOn: { type: Date, required: true, default: () => new Date() },
    reviewerId: { type: String, default: null, ref: 'Employee' },
    reviewerComment: { type: String, default: null },
    reviewedAt: { type: Date, default: null },
  },
  { collection: 'leave_requests' },
);
// At most one live (pending or approved) request per employee per day.
leaveRequestSchema.index(
  { employeeId: 1, date: 1 },
  { name: 'leave_requests_active_day_key', unique: true, partialFilterExpression: { status: { $in: ['pending', 'approved'] } } },
);
leaveRequestSchema.index({ organisationId: 1, status: 1, date: -1 }, { name: 'leave_requests_organisation_idx' });
leaveRequestSchema.index({ groupId: 1 }, { name: 'leave_requests_group_idx' });

export type LeaveRequestDoc = InferSchemaType<typeof leaveRequestSchema>;
export const LeaveRequestModel = model('LeaveRequest', leaveRequestSchema);
export const leaveRequestValidator = jsonSchema(['organisationId', 'employeeId', 'date', 'duration', 'hours', 'days', 'reason', 'status', 'appliedOn'], {
  organisationId: js.string,
  employeeId: js.string,
  leaveTypeId: js.nullableString,
  groupId: js.nullableString,
  date: js.isoDate,
  duration: js.enum(LEAVE_DURATIONS),
  halfSession: { bsonType: ['string', 'null'], enum: [...HALF_SESSIONS, null] },
  hours: { bsonType: 'number', minimum: 0, exclusiveMinimum: true },
  days: { bsonType: 'number', minimum: 0.5, maximum: 1 },
  reason: js.string,
  status: js.enum(LEAVE_STATUSES),
  appliedOn: js.date,
  reviewerId: js.nullableString,
  reviewerComment: js.nullableString,
  reviewedAt: js.nullableDate,
});

// -------------------------------------------------------- overtime requests

export const OVERTIME_SOURCES = ['timesheet', 'pre_approval'] as const;
export const OVERTIME_STATUSES = ['pending', 'approved', 'rejected'] as const;

/** Kept separate from ordinary timesheet hours: auto-flagged from timesheets or requested in advance. */
const overtimeRequestSchema = new Schema(
  {
    _id: uuidId,
    organisationId: { type: String, required: true, ref: 'Organisation' },
    employeeId: { type: String, required: true, ref: 'Employee' },
    projectId: { type: String, required: true, ref: 'Project' },
    weekStart: mondayDate,
    /** The specific day, for pre-approval requests; null for records flagged from a whole timesheet. */
    date: { ...isoDate(false), default: null },
    hours: { type: Number, required: true, min: [0.01, 'hours must be above 0.'] },
    reason: { type: String, required: true },
    source: { type: String, required: true, enum: OVERTIME_SOURCES },
    status: { type: String, required: true, enum: OVERTIME_STATUSES, default: 'pending' },
    /** Set exactly when source is 'timesheet'. */
    timesheetId: {
      type: String,
      default: null,
      ref: 'Timesheet',
      validate: {
        validator(this: { source?: string }, timesheetId: string | null) {
          return this?.source === undefined || (this.source === 'timesheet') === (timesheetId != null);
        },
        message: 'timesheetId must be set for timesheet overtime and empty for pre-approval requests.',
      },
    },
    reviewerId: { type: String, default: null, ref: 'Employee' },
    reviewerComment: { type: String, default: null },
    reviewedAt: { type: Date, default: null },
  },
  { collection: 'overtime_requests', timestamps: { createdAt: true, updatedAt: false } },
);
// One auto-flagged record per timesheet per project.
overtimeRequestSchema.index(
  { timesheetId: 1, projectId: 1 },
  { name: 'overtime_timesheet_project_key', unique: true, partialFilterExpression: { source: 'timesheet' } },
);
overtimeRequestSchema.index({ employeeId: 1, weekStart: 1 }, { name: 'overtime_requests_employee_idx' });
overtimeRequestSchema.index({ organisationId: 1, weekStart: -1 }, { name: 'overtime_requests_organisation_idx' });
overtimeRequestSchema.index({ projectId: 1, status: 1 }, { name: 'overtime_requests_project_idx' });

export type OvertimeRequestDoc = InferSchemaType<typeof overtimeRequestSchema>;
export const OvertimeRequestModel = model('OvertimeRequest', overtimeRequestSchema);
export const overtimeRequestValidator = jsonSchema(['organisationId', 'employeeId', 'projectId', 'weekStart', 'hours', 'reason', 'source', 'status', 'createdAt'], {
  organisationId: js.string,
  employeeId: js.string,
  projectId: js.string,
  weekStart: js.isoDate,
  date: js.nullableIsoDate,
  hours: { bsonType: 'number', minimum: 0, exclusiveMinimum: true },
  reason: js.string,
  source: js.enum(OVERTIME_SOURCES),
  status: js.enum(OVERTIME_STATUSES),
  timesheetId: js.nullableString,
  createdAt: js.date,
  reviewerId: js.nullableString,
  reviewerComment: js.nullableString,
  reviewedAt: js.nullableDate,
});

// ----------------------------------------------------------- revoked tokens

/** Signed-out JWTs by token id. MongoDB deletes each one automatically once it would have expired anyway. */
const revokedTokenSchema = new Schema(
  {
    /** The token's jti claim. */
    _id: { type: String, required: true },
    expiresAt: { type: Date, required: true },
  },
  { collection: 'revoked_tokens' },
);
revokedTokenSchema.index({ expiresAt: 1 }, { name: 'revoked_tokens_expiry_ttl', expireAfterSeconds: 0 });

export const RevokedToken = model('RevokedToken', revokedTokenSchema);
export const revokedTokenValidator = jsonSchema(['expiresAt'], { expiresAt: js.date });

// ------------------------------------------------------- Keka sign-in codes

/**
 * One-time codes handed to the browser after a Keka sign-in and exchanged for the JWT within a minute.
 * Stored in MongoDB (not process memory) so the exchange works on any API instance and survives a
 * restart mid-login. `_id` is the SHA-256 of the code, never the code itself. The exchange consumes a
 * code atomically with findOneAndDelete; the TTL index only cleans up codes that were never used.
 */
const kekaSignInCodeSchema = new Schema(
  {
    _id: { type: String, required: true },
    employeeId: { type: String, required: true },
    token: { type: String, required: true },
    tokenExpiresAt: { type: String, required: true },
    expiresAt: { type: Date, required: true },
  },
  { collection: 'keka_signin_codes' },
);
kekaSignInCodeSchema.index({ expiresAt: 1 }, { name: 'keka_signin_codes_expiry_ttl', expireAfterSeconds: 0 });

export const KekaSignInCode = model('KekaSignInCode', kekaSignInCodeSchema);
export const kekaSignInCodeValidator = jsonSchema(['employeeId', 'token', 'tokenExpiresAt', 'expiresAt'], {
  employeeId: js.string, token: js.string, tokenExpiresAt: js.string, expiresAt: js.date,
});
