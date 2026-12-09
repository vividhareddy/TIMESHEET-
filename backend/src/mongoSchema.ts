import { isDeepStrictEqual } from 'node:util';
import mongoose, { type Model } from 'mongoose';
import { Organisation, Department, WorkLocation, SystemFlag, organisationValidator, departmentValidator, workLocationValidator } from './models/organisation.js';
import { Calendar, Holiday, calendarValidator, holidayValidator } from './models/calendar.js';
import { EmployeeModel, employeeValidator } from './models/employee.js';
import { Project, AllocationModel, projectValidator, allocationValidator } from './models/project.js';
import { TimesheetModel, TimesheetEvent, timesheetValidator, timesheetEventValidator } from './models/timesheet.js';
import {
  LeaveRequestModel, OvertimeRequestModel, RevokedToken, KekaSignInCode,
  leaveRequestValidator, overtimeRequestValidator, revokedTokenValidator, kekaSignInCodeValidator,
} from './models/requests.js';
import { WorkProgressModel, workProgressValidator } from './models/workProgress.js';
import { TimesheetNotificationRead, timesheetNotificationReadValidator } from './models/timesheetNotificationRead.js';
import { TimesheetReminderModel, timesheetReminderValidator } from './models/timesheetReminder.js';
import {
  LeaveType, LeaveBalance, LeaveBalanceTransaction,
  leaveTypeValidator, leaveBalanceValidator, leaveBalanceTransactionValidator,
} from './models/leave.js';

/** Every collection the API owns, with the server-side ($jsonSchema) validator MongoDB enforces on writes. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const COLLECTIONS: Array<{ model: Model<any>; validator?: Record<string, unknown> }> = [
  { model: Organisation, validator: organisationValidator },
  { model: Department, validator: departmentValidator },
  { model: WorkLocation, validator: workLocationValidator },
  { model: Calendar, validator: calendarValidator },
  { model: Holiday, validator: holidayValidator },
  { model: EmployeeModel, validator: employeeValidator },
  { model: Project, validator: projectValidator },
  { model: AllocationModel, validator: allocationValidator },
  { model: TimesheetModel, validator: timesheetValidator },
  { model: TimesheetEvent, validator: timesheetEventValidator },
  { model: TimesheetNotificationRead, validator: timesheetNotificationReadValidator },
  { model: TimesheetReminderModel, validator: timesheetReminderValidator },
  { model: LeaveRequestModel, validator: leaveRequestValidator },
  { model: OvertimeRequestModel, validator: overtimeRequestValidator },
  { model: RevokedToken, validator: revokedTokenValidator },
  { model: KekaSignInCode, validator: kekaSignInCodeValidator },
  { model: WorkProgressModel, validator: workProgressValidator },
  { model: LeaveType, validator: leaveTypeValidator },
  { model: LeaveBalance, validator: leaveBalanceValidator },
  { model: LeaveBalanceTransaction, validator: leaveBalanceTransactionValidator },
  { model: SystemFlag },
];

/**
 * Creates the collections, validators and indexes this API needs if they do not exist yet.
 * Idempotent: safe to run on every start; existing documents are never modified or dropped.
 * Collections are created up front because they must exist before being used in a transaction.
 */
export async function ensureMongoSchema(): Promise<void> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('Not connected to MongoDB.');
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));

  for (const { model, validator } of COLLECTIONS) {
    const name = model.collection.collectionName;
    if (!existing.has(name)) {
      await db.createCollection(name, validator ? { validator, validationLevel: 'strict', validationAction: 'error' } : {});
    } else if (validator) {
      await db.command({ collMod: name, validator, validationLevel: 'strict', validationAction: 'error' });
    }
    await model.createIndexes();
  }
}

/** In externally managed deployments, confirm the activity validators without issuing DDL. */
export async function verifyActivityValidators(): Promise<void> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('Not connected to MongoDB.');
  const validators = [
    [TimesheetModel.collection.collectionName, timesheetValidator],
    [TimesheetEvent.collection.collectionName, timesheetEventValidator],
  ] as const;
  for (const [name, expected] of validators) {
    const collection = await db.listCollections({ name }).next();
    const options = collection && 'options' in collection ? collection.options : undefined;
    if (!isDeepStrictEqual(options?.validator, expected)
      || (options?.validationLevel ?? 'strict') !== 'strict'
      || (options?.validationAction ?? 'error') !== 'error') {
      throw new Error(`The required validator is not active on ${name}.`);
    }
  }
}
