/**
 * Leave management configuration and balances. `LeaveRequestModel` (models/requests.ts) remains the
 * one record of who is on leave which day — these collections add the type/policy/balance layer on
 * top of it; nothing here duplicates the day-level working/holiday calculation already in lib/workCalc.ts.
 */
import { Schema, model, type InferSchemaType } from 'mongoose';
import { COUNTRIES, js, jsonSchema, uuidId } from './common.js';

// -------------------------------------------------------------- leave types

/** The catalogue of leave categories an organisation offers (e.g. Casual, Sick, Earned, Loss of Pay). */
const leaveTypeSchema = new Schema(
  {
    _id: uuidId,
    organisationId: { type: String, required: true, ref: 'Organisation' },
    name: { type: String, required: true, trim: true, maxlength: 100 },
    /** Short code shown on balance cards, e.g. "CL", "SL". Unique per organisation. */
    code: { type: String, required: true, trim: true, uppercase: true, maxlength: 10 },
    description: { type: String, trim: true, maxlength: 500, default: '' },
    /** Default annual entitlement in days; a LeavePolicy may override this for a given country. */
    annualEntitlement: { type: Number, required: true, min: 0, max: 365 },
    allowHalfDay: { type: Boolean, required: true, default: true },
    requireDocument: { type: Boolean, required: true, default: false },
    allowNegativeBalance: { type: Boolean, required: true, default: false },
    allowCarryForward: { type: Boolean, required: true, default: false },
    maxCarryForward: { type: Number, required: true, default: 0, min: 0, max: 365 },
    isActive: { type: Boolean, required: true, default: true },
    createdBy: { type: String, ref: 'Employee', default: null },
    updatedBy: { type: String, ref: 'Employee', default: null },
  },
  { collection: 'leave_types', timestamps: true },
);
leaveTypeSchema.index({ organisationId: 1, code: 1 }, { name: 'leave_types_code_key', unique: true });

export type LeaveTypeDoc = InferSchemaType<typeof leaveTypeSchema>;
export const LeaveType = model('LeaveType', leaveTypeSchema);
export const leaveTypeValidator = jsonSchema(['organisationId', 'name', 'code', 'annualEntitlement', 'allowHalfDay', 'requireDocument', 'allowNegativeBalance', 'allowCarryForward', 'maxCarryForward', 'isActive'], {
  organisationId: js.string,
  name: { bsonType: 'string', minLength: 1, maxLength: 100 },
  code: { bsonType: 'string', minLength: 1, maxLength: 10 },
  description: { bsonType: 'string', maxLength: 500 },
  annualEntitlement: js.number(0, 365),
  allowHalfDay: js.bool,
  requireDocument: js.bool,
  allowNegativeBalance: js.bool,
  allowCarryForward: js.bool,
  maxCarryForward: js.number(0, 365),
  isActive: js.bool,
  createdBy: js.nullableString,
  updatedBy: js.nullableString,
});

// ------------------------------------------------------------ leave policies

export const CREDIT_FREQUENCIES = ['monthly', 'annual'] as const;

/** How a leave type is granted to a given country: entitlement, crediting and carry-forward, from an effective date. */
const leavePolicySchema = new Schema(
  {
    _id: uuidId,
    organisationId: { type: String, required: true, ref: 'Organisation' },
    leaveTypeId: { type: String, required: true, ref: 'LeaveType' },
    country: { type: String, required: true, enum: COUNTRIES },
    entitlement: { type: Number, required: true, min: 0, max: 365 },
    creditFrequency: { type: String, required: true, enum: CREDIT_FREQUENCIES, default: 'annual' },
    maxBalance: { type: Number, default: null, min: 0, max: 365 },
    allowCarryForward: { type: Boolean, required: true, default: false },
    maxCarryForward: { type: Number, required: true, default: 0, min: 0, max: 365 },
    effectiveDate: { type: String, required: true },
    isActive: { type: Boolean, required: true, default: true },
    createdBy: { type: String, ref: 'Employee', default: null },
    updatedBy: { type: String, ref: 'Employee', default: null },
  },
  { collection: 'leave_policies', timestamps: true },
);
leavePolicySchema.index({ organisationId: 1, leaveTypeId: 1, country: 1, effectiveDate: -1 }, { name: 'leave_policies_lookup_idx' });

export type LeavePolicyDoc = InferSchemaType<typeof leavePolicySchema>;
export const LeavePolicy = model('LeavePolicy', leavePolicySchema);
export const leavePolicyValidator = jsonSchema(['organisationId', 'leaveTypeId', 'country', 'entitlement', 'creditFrequency', 'allowCarryForward', 'maxCarryForward', 'effectiveDate', 'isActive'], {
  organisationId: js.string,
  leaveTypeId: js.string,
  country: js.enum(COUNTRIES),
  entitlement: js.number(0, 365),
  creditFrequency: js.enum(CREDIT_FREQUENCIES),
  maxBalance: { bsonType: ['number', 'null'], minimum: 0, maximum: 365 },
  allowCarryForward: js.bool,
  maxCarryForward: js.number(0, 365),
  effectiveDate: js.isoDate,
  isActive: js.bool,
  createdBy: js.nullableString,
  updatedBy: js.nullableString,
});

// ----------------------------------------------------------- leave balances

/** One employee's running balance for one leave type in one calendar year. */
const leaveBalanceSchema = new Schema(
  {
    _id: uuidId,
    organisationId: { type: String, required: true, ref: 'Organisation' },
    employeeId: { type: String, required: true, ref: 'Employee' },
    leaveTypeId: { type: String, required: true, ref: 'LeaveType' },
    year: { type: Number, required: true },
    /** Snapshot of the resolved entitlement for this employee/year (policy or type default). */
    entitlement: { type: Number, required: true, default: 0, min: 0 },
    carriedForward: { type: Number, required: true, default: 0, min: 0 },
    /** Days used by approved requests. */
    used: { type: Number, required: true, default: 0, min: 0 },
    /** Days held by requests still awaiting a decision (not yet deducted from availability twice). */
    pending: { type: Number, required: true, default: 0, min: 0 },
    /** Net total of manual HR adjustments (can be negative). */
    adjusted: { type: Number, required: true, default: 0 },
  },
  { collection: 'leave_balances', timestamps: true },
);
leaveBalanceSchema.index({ organisationId: 1, employeeId: 1, leaveTypeId: 1, year: 1 }, { name: 'leave_balances_key', unique: true });

export type LeaveBalanceDoc = InferSchemaType<typeof leaveBalanceSchema>;
export const LeaveBalance = model('LeaveBalance', leaveBalanceSchema);
export const leaveBalanceValidator = jsonSchema(['organisationId', 'employeeId', 'leaveTypeId', 'year', 'entitlement', 'carriedForward', 'used', 'pending', 'adjusted'], {
  organisationId: js.string,
  employeeId: js.string,
  leaveTypeId: js.string,
  year: { bsonType: 'number' },
  entitlement: js.number(0),
  carriedForward: js.number(0),
  used: js.number(0),
  pending: js.number(0),
  adjusted: { bsonType: 'number' },
});

// ------------------------------------------------- leave balance transactions

export const LEAVE_TRANSACTION_TYPES = ['credit', 'debit', 'pending_hold', 'pending_release', 'adjustment', 'carry_forward', 'reversal'] as const;

/** Append-only audit trail: every change to a leave balance, however it happened. Never updated, only inserted. */
const leaveBalanceTransactionSchema = new Schema(
  {
    _id: uuidId,
    organisationId: { type: String, required: true, ref: 'Organisation' },
    employeeId: { type: String, required: true, ref: 'Employee' },
    leaveTypeId: { type: String, required: true, ref: 'LeaveType' },
    year: { type: Number, required: true },
    type: { type: String, required: true, enum: LEAVE_TRANSACTION_TYPES },
    /** Signed change in days. */
    amount: { type: Number, required: true },
    previousBalance: { type: Number, required: true },
    newBalance: { type: Number, required: true },
    reason: { type: String, required: true, trim: true, maxlength: 500 },
    /** Null for a system-driven entry (e.g. a submission's own pending hold). */
    performedBy: { type: String, ref: 'Employee', default: null },
    leaveRequestGroupId: { type: String, default: null },
  },
  { collection: 'leave_balance_transactions', timestamps: { createdAt: true, updatedAt: false } },
);
leaveBalanceTransactionSchema.index({ organisationId: 1, employeeId: 1, leaveTypeId: 1, createdAt: -1 }, { name: 'leave_balance_transactions_idx' });

export type LeaveBalanceTransactionDoc = InferSchemaType<typeof leaveBalanceTransactionSchema>;
export const LeaveBalanceTransaction = model('LeaveBalanceTransaction', leaveBalanceTransactionSchema);
export const leaveBalanceTransactionValidator = jsonSchema(
  ['organisationId', 'employeeId', 'leaveTypeId', 'year', 'type', 'amount', 'previousBalance', 'newBalance', 'reason', 'createdAt'],
  {
    organisationId: js.string,
    employeeId: js.string,
    leaveTypeId: js.string,
    year: { bsonType: 'number' },
    type: js.enum(LEAVE_TRANSACTION_TYPES),
    amount: { bsonType: 'number' },
    previousBalance: { bsonType: 'number' },
    newBalance: { bsonType: 'number' },
    reason: { bsonType: 'string', minLength: 1, maxLength: 500 },
    performedBy: js.nullableString,
    leaveRequestGroupId: js.nullableString,
    createdAt: js.date,
  },
);
